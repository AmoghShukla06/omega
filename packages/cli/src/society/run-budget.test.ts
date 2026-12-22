/**
 * The society run's budget (society/run-budget.ts), on its own: what a call counts, when the budget is spent, and
 * what a spent budget does to a call still running and to a later call, for `generate` and `stream`. Every model is
 * scripted; `omega society run`'s rows on each route are in society-run-budget.test.ts.
 */
import { describe, expect, it } from "vitest";
import { EchoModelProvider, estimateRequestTokens, modelListPrice, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent, type ModelUsage } from "@omega/core";
import { formatSessionUsd } from "../chat/turn-cost.js";
import { declareRouteBilling } from "../providers/resolve-selection.js";
import {
  createSocietyRunBudget,
  societyRunBudgetFromFlags,
  societyRunBudgetStopText,
  societyRunModelPriced,
  societyRunModelReportsNoUsage,
  SocietyRunBudgetSpentError
} from "./run-budget.js";
import { createUsageCountingProvider } from "./usage-counter.js";

const AGENT = { id: "member", name: "Member", instructions: "", model: "scripted-model", tools: [] } as unknown as ModelRequest["agent"];
const request = (text: string): ModelRequest => ({ agent: AGENT, messages: [{ role: "user", content: text }], tools: [], modalities: ["text"] });

/** Answers each call with `usage` at once, or after `afterMs` (rejecting when its call is aborted). */
function model(usage: ModelUsage | undefined, extra: Partial<ModelProvider> = {}) {
  const calls: ModelRequest[] = [];
  const answered: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "scripted-model",
    supports: ["text"],
    async generate(call: ModelRequest): Promise<ModelResponse> {
      calls.push(call);
      const answer = (): ModelResponse => { answered.push(call); return { content: "an answer", ...(usage !== undefined ? { usage } : {}) }; };
      const afterMs = (call.metadata?.["afterMs"] as number | undefined) ?? 0;
      if (afterMs === 0) return answer();
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(answer()), afterMs);
        call.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(call.signal?.reason); }, { once: true });
      });
    },
    ...extra
  };
  return { provider, calls, answered };
}

const held = (text: string, afterMs: number): ModelRequest => ({ ...request(text), metadata: { afterMs } });

describe("society run budget flags", () => {
  it("normalizes the two cap flags into one limit, and none into no limit", () => {
    expect(societyRunBudgetFromFlags({ costBudgetUsd: 0.5 })).toEqual({ costUsd: 0.5 });
    expect(societyRunBudgetFromFlags({ tokenBudget: 20_000, costBudgetUsd: 0.5 })).toEqual({ tokens: 20_000, costUsd: 0.5 });
    expect(societyRunBudgetFromFlags({})).toBeUndefined();
  });
});

/** A scripted model on `vendor`'s route, as `--backend <vendor>` builds one: the bare model id and the route it declares. */
const routed = (vendor: string, id: string, usage: ModelUsage | undefined, endpointId = "chat-completions") =>
  model(usage, { id, route: { providerId: vendor, endpointId, modelId: id } });

describe("what a call counts", () => {
  it("tokens: totalTokens, else input + output + reasoning; cost: the reported USD, else the chat's price for the call", async () => {
    const reported = createSocietyRunBudget({ tokens: 10_000, costUsd: 10 }, "gemini-3.5-flash");
    await reported.wrap(model({ inputTokens: 100, outputTokens: 50, totalTokens: 175, costUsd: 0.25 }).provider).generate(request("a"));
    const parts = createSocietyRunBudget({ tokens: 160 }, "gemini-3.5-flash");
    await parts.wrap(model({ inputTokens: 100, outputTokens: 50, reasoningTokens: 10 }).provider).generate(request("a"));
    expect(parts.stopped()).toEqual({ flag: "--token-budget", used: 160, limit: 160 });
    // Vertex AI's list price for gemini-3.5-flash (@omega/core OMEGA_MODEL_LIST_PRICES): $1.50 input, $0.15 cached
    // input, $9.00 output per million tokens; reasoning at the output price: 100 * 1.5 + 60 * 9 = 690 per million.
    expect(modelListPrice("vertex:gemini-3.5-flash")).toMatchObject({ inputPerMillionUsd: 1.5, outputPerMillionUsd: 9, cacheReadPerMillionUsd: 0.15 });
    const priced = createSocietyRunBudget({ costUsd: 0.00005 }, "gemini-3.5-flash");
    await priced.wrap(routed("vertex", "gemini-3.5-flash", { inputTokens: 100, outputTokens: 50, reasoningTokens: 10 }).provider).generate(request("a"));
    expect(priced.stopped()).toMatchObject({ flag: "--cost-budget-usd", limit: 0.00005 });
    expect(priced.stopped()!.used).toBeCloseTo(0.00069, 15);
    expect(reported.stopped()).toBeUndefined();
    await reported.wrap(model({ inputTokens: 100, outputTokens: 50, totalTokens: 175, costUsd: 9.75 }).provider).generate(request("b"));
    expect(reported.stopped()).toEqual({ flag: "--cost-budget-usd", used: 10, limit: 10 });
  });

  it("a call that reports no usage is estimated at about four characters a token, and a free model's call counts 0", async () => {
    const paid = createSocietyRunBudget({ tokens: 1 }, "gemini-3.5-flash");
    await paid.wrap(model(undefined).provider).generate(request("x".repeat(40)));
    expect(paid.stopped()?.used).toBeGreaterThan(10);
    const free = createSocietyRunBudget({ tokens: 1, costUsd: 0.000001 }, "echo");
    await free.wrap(model(undefined, { billing: "free" }).provider).generate(request("x".repeat(40)));
    expect(free.stopped()).toBeUndefined();
  });

  it("a call is priced by its provider's route and its whole usage, as omega chat prices a turn: cached input at the cache rate, a regional route at its rate", async () => {
    // 100,000 input tokens, 70,000 of them read from the cache, and 2,000 output: 30,000 * 1.5 + 70,000 * 0.15 + 2,000 * 9.
    const cached = createSocietyRunBudget({ costUsd: 0.05 }, "gemini-3.5-flash");
    await cached.wrap(routed("vertex", "gemini-3.5-flash", { inputTokens: 100_000, outputTokens: 2_000, cacheReadInputTokens: 70_000 }).provider)
      .generate(request("a"));
    expect(cached.stopped()?.used).toBeCloseTo(0.0735, 15);
    // A regional Vertex AI route, by its provider id ($1.65 / $9.90 per million): 100,000 * 1.65 + 2,000 * 9.9.
    expect(modelListPrice("vertex:gemini-3.5-flash@us-central1")).toMatchObject({ inputPerMillionUsd: 1.65, outputPerMillionUsd: 9.9 });
    const regional = createSocietyRunBudget({ costUsd: 0.05 }, "gemini-3.5-flash");
    await regional.wrap(model({ inputTokens: 100_000, outputTokens: 2_000 }, { id: "vertex:gemini-3.5-flash@us-central1" }).provider).generate(request("a"));
    expect(regional.stopped()?.used).toBeCloseTo(0.1848, 15);
  });

  it("a cost budget prices a free model or a call omega chat prices on its route, and nothing else", () => {
    const { provider } = model(undefined);
    // A provider that declares no route is priced by the --model name, from the one list row naming that model.
    expect(societyRunModelPriced(provider, "gemini-3.5-flash")).toBe(true);
    expect(societyRunModelPriced(provider, "claude-sonnet-4-6")).toBe(true);
    expect(societyRunModelPriced(provider, "acme/unpriced-1")).toBe(false);
    expect(societyRunModelPriced({ ...provider, billing: "free" }, "echo")).toBe(true);
    // A provider that declares its route takes that vendor's row only, never another vendor's (lead rulings 341, 378).
    expect(societyRunModelPriced(routed("vertex", "gemini-3.5-flash", undefined).provider, "gemini-3.5-flash")).toBe(true);
    expect(societyRunModelPriced(routed("openrouter", "google/gemini-3.5-flash", undefined).provider, "google/gemini-3.5-flash")).toBe(true);
    expect(societyRunModelPriced(routed("google", "gemini-3.5-flash", undefined).provider, "gemini-3.5-flash")).toBe(false);
    expect(societyRunModelPriced(routed("ollama", "google/gemini-3.5-flash", undefined).provider, "google/gemini-3.5-flash")).toBe(false);
  });

  it("a route that is not billed per token gives a call no price, so a cost budget cannot be priced there: a subscription login, the gateway", () => {
    // The ChatGPT-account (Codex) endpoint is billed by the plan, by its endpoint, even for a model the list prices.
    expect(societyRunModelPriced(routed("openai", "gpt-4o", undefined, "codex").provider, "gpt-4o")).toBe(false);
    expect(societyRunModelPriced(routed("openai", "gpt-4o", undefined).provider, "gpt-4o")).toBe(true);
    // --backend gateway: the gateway bills each call itself, and a society call carries no record of what it billed.
    const gateway = routed("gateway", "gemini-3.5-flash", undefined);
    declareRouteBilling(gateway.provider.route!, "gateway");
    expect(societyRunModelPriced(gateway.provider, "gemini-3.5-flash")).toBe(false);
  });

  it("a model name is priced only by a list row that names it: no vendor/ prefix is dropped (lead rulings 341, 378)", async () => {
    const { provider } = model(undefined);
    // OpenRouter's own rows name google/gemini-3.5-flash and anthropic/claude-sonnet-4-6; no row names unlisted-vendor/claude-sonnet-4-6.
    expect(societyRunModelPriced(provider, "google/gemini-3.5-flash")).toBe(true);
    expect(societyRunModelPriced(provider, "anthropic/claude-sonnet-4-6")).toBe(true);
    expect(societyRunModelPriced(provider, "unlisted-vendor/claude-sonnet-4-6")).toBe(false);
    expect(societyRunModelPriced(provider, "google/unpriced-1")).toBe(false);
    for (const name of ["toString", "google/toString", "google/constructor", "google/__proto__", "google/hasOwnProperty"]) {
      expect(societyRunModelPriced(provider, name), name).toBe(false);
    }
    // OpenRouter's list price for google/gemini-3.5-flash, $1.50 / $9.00 per million: 100 * 1.5 + 50 * 9 = 600 per million.
    expect(modelListPrice("openrouter:google/gemini-3.5-flash")).toMatchObject({ inputPerMillionUsd: 1.5, outputPerMillionUsd: 9 });
    const openrouter = createSocietyRunBudget({ costUsd: 0.0001 }, "google/gemini-3.5-flash");
    await openrouter.wrap(routed("openrouter", "google/gemini-3.5-flash", { inputTokens: 100, outputTokens: 50 }).provider).generate(request("a"));
    expect(openrouter.stopped()).toMatchObject({ flag: "--cost-budget-usd", limit: 0.0001 });
    expect(openrouter.stopped()!.used).toBeCloseTo(0.0006, 15);
  });

  it("a token budget counts the tokens a free model reports, whatever the price, and its cost budget is honoured at $0", async () => {
    const free = createSocietyRunBudget({ tokens: 300, costUsd: 0.000001 }, "free-model");
    const wrapped = free.wrap(model({ inputTokens: 100, outputTokens: 50, totalTokens: 150 }, { id: "free-model", billing: "free" }).provider);
    await wrapped.generate(request("a"));
    expect(free.stopped()).toBeUndefined();
    await wrapped.generate(request("b"));
    expect(free.stopped()).toEqual({ flag: "--token-budget", used: 300, limit: 300 });
    const costOnly = createSocietyRunBudget({ costUsd: 0.000001 }, "free-model");
    const costWrapped = costOnly.wrap(model({ inputTokens: 100_000, outputTokens: 50_000 }, { id: "free-model", billing: "free" }).provider);
    for (const text of ["a", "b", "c"]) await costWrapped.generate(request(text));
    expect(costOnly.stopped()).toBeUndefined();
  });

  it("the echo model reports no token usage, so a token budget can never be measured on it; a model that bills, or a free one that reports usage, can", () => {
    expect(societyRunModelReportsNoUsage(new EchoModelProvider())).toBe(true);
    expect(societyRunModelReportsNoUsage(model(undefined).provider)).toBe(false);
    expect(societyRunModelReportsNoUsage(model({ inputTokens: 1, outputTokens: 1 }, { id: "free-model", billing: "free" }).provider)).toBe(false);
  });
});

describe("a spent budget", () => {
  it("stops at the call that reaches it, which finishes; a later call is refused before it reaches the model", async () => {
    const budget = createSocietyRunBudget({ tokens: 300 }, "gemini-3.5-flash");
    const scripted = model({ inputTokens: 100, outputTokens: 50, totalTokens: 150 });
    const wrapped = budget.wrap(scripted.provider);
    await wrapped.generate(request("1"));
    expect(budget.blockReason()).toBeUndefined();
    await expect(wrapped.generate(request("2"))).resolves.toMatchObject({ content: "an answer" });
    expect(budget.stopped()).toEqual({ flag: "--token-budget", used: 300, limit: 300 });
    expect(budget.blockReason()).toBe("stopped at the token budget: 300 of 300 tokens used (--token-budget)");
    const refused = wrapped.generate(request("3"));
    await expect(refused).rejects.toBeInstanceOf(SocietyRunBudgetSpentError);
    await expect(refused).rejects.toThrow(/^Society run stopped at the token budget: 300 of 300 tokens used \(--token-budget\)\. No further model call starts\.$/u);
    expect(scripted.calls.length).toBe(2);
  });

  it("aborts a call still running with the stop, and its later answer is neither used nor counted", async () => {
    const budget = createSocietyRunBudget({ costUsd: 0.01 }, "gemini-3.5-flash");
    const scripted = model({ inputTokens: 100, outputTokens: 50, costUsd: 0.01 });
    const wrapped = budget.wrap(scripted.provider);
    const caller = new AbortController();
    const running = wrapped.generate({ ...held("slow", 2_000), signal: caller.signal });
    await wrapped.generate(request("spends it"));
    await expect(running).rejects.toBeInstanceOf(SocietyRunBudgetSpentError);
    const slow = scripted.calls[0]!;
    expect(slow.signal?.aborted).toBe(true);
    expect((slow.signal?.reason as Error).message).toBe("Society run stopped at the cost budget: $0.01 of $0.01 used (--cost-budget-usd). No further model call starts.");
    expect(caller.signal.aborted).toBe(false);
    expect(budget.stopped()?.used).toBe(0.01);
    expect(scripted.answered.length).toBe(1);
  });

  it("an answer that settles after the stop is not counted even when the model ignores the abort", async () => {
    const budget = createSocietyRunBudget({ tokens: 150 }, "gemini-3.5-flash");
    let release!: () => void;
    const late = new Promise<void>((resolve) => { release = resolve; });
    let first = true;
    const deaf: ModelProvider = {
      id: "deaf-model",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        if (first) { first = false; await late; }
        return { content: "late", usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 } };
      }
    };
    const wrapped = budget.wrap(deaf);
    const running = wrapped.generate(request("ignores the abort"));
    await wrapped.generate(request("spends it"));
    release();
    await expect(running).rejects.toBeInstanceOf(SocietyRunBudgetSpentError);
    expect(budget.stopped()?.used).toBe(150);
  });

  it("the token budget is named first when one call spends both", async () => {
    const budget = createSocietyRunBudget({ tokens: 10, costUsd: 0.000001 }, "gemini-3.5-flash");
    await budget.wrap(model({ inputTokens: 100, outputTokens: 50, costUsd: 1 }).provider).generate(request("a"));
    expect(budget.stopped()?.flag).toBe("--token-budget");
  });

  it("stream: counted when it completes, a stream still running is stopped, and a later stream is refused", async () => {
    const budget = createSocietyRunBudget({ tokens: 150 }, "gemini-3.5-flash");
    const opened: ModelRequest[] = [];
    const streaming: ModelProvider = {
      id: "streaming-model",
      supports: ["text"],
      async generate(): Promise<ModelResponse> { throw new Error("not used"); },
      async *stream(call: ModelRequest): AsyncIterable<ModelStreamEvent> {
        opened.push(call);
        yield { kind: "model.stream.delta", content: "part" } as ModelStreamEvent;
        if (call.metadata?.["slow"] === true) await new Promise((resolve) => setTimeout(resolve, 2_000));
        yield { kind: "model.stream.completed", response: { content: "part", usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 } } } as ModelStreamEvent;
      }
    };
    const wrapped = budget.wrap(streaming);
    const slowEvents: string[] = [];
    const slow = (async () => { for await (const event of wrapped.stream!({ ...request("slow"), metadata: { slow: true } })) slowEvents.push(event.kind); })();
    const events: string[] = [];
    for await (const event of wrapped.stream!(request("fast"))) events.push(event.kind);
    expect(events).toEqual(["model.stream.delta", "model.stream.completed"]);
    expect(budget.stopped()).toEqual({ flag: "--token-budget", used: 150, limit: 150 });
    await expect(slow).rejects.toBeInstanceOf(SocietyRunBudgetSpentError);
    expect(slowEvents).toEqual(["model.stream.delta"]);
    expect(opened[0]!.signal?.aborted).toBe(true);
    const refused = (async () => { for await (const _event of wrapped.stream!(request("later"))) { /* drain */ } })();
    await expect(refused).rejects.toBeInstanceOf(SocietyRunBudgetSpentError);
    expect(opened.length).toBe(2);
    expect(budget.stopped()?.used).toBe(150);
  });
});

describe("the calls still running at the stop: already sent, so a provider may bill them", () => {
  it("are named apart with their prompts' estimated input tokens, and add nothing to the stop", async () => {
    const budget = createSocietyRunBudget({ tokens: 150 }, "gemini-3.5-flash");
    const scripted = model({ inputTokens: 100, outputTokens: 50, totalTokens: 150 });
    const wrapped = budget.wrap(scripted.provider);
    const first = wrapped.generate(held("x".repeat(400), 2_000));
    const second = wrapped.generate(held("y".repeat(800), 2_000));
    expect(budget.inFlightAtStop()).toBeUndefined();
    await wrapped.generate(request("spends it"));
    await expect(first).rejects.toBeInstanceOf(SocietyRunBudgetSpentError);
    await expect(second).rejects.toBeInstanceOf(SocietyRunBudgetSpentError);
    const expected = [scripted.calls[0]!, scripted.calls[1]!]
      .reduce((sum, call) => sum + estimateRequestTokens(call.messages, 0, call.tools).inputTokens, 0);
    expect(budget.inFlightAtStop()).toEqual({ calls: 2, estimatedInputTokens: expected });
    expect(expected).toBeGreaterThan(200);
    expect(budget.stopped()).toEqual({ flag: "--token-budget", used: 150, limit: 150 });
  });

  it("leave out a call that settled before the stop, failed or answered, and a stream that was abandoned", async () => {
    const budget = createSocietyRunBudget({ tokens: 300 }, "gemini-3.5-flash");
    const scripted = model({ inputTokens: 100, outputTokens: 50, totalTokens: 150 });
    const failing: ModelProvider = { id: "failing-model", supports: ["text"], async generate(): Promise<ModelResponse> { throw new Error("provider down"); } };
    const streaming: ModelProvider = {
      id: "streaming-model", supports: ["text"],
      async generate(): Promise<ModelResponse> { throw new Error("not used"); },
      async *stream(): AsyncIterable<ModelStreamEvent> { yield { kind: "model.stream.delta", content: "part" } as ModelStreamEvent; }
    };
    await expect(budget.wrap(failing).generate(request("fails"))).rejects.toThrow("provider down");
    const iterator = budget.wrap(streaming).stream!(request("abandoned"))[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.return?.();
    const wrapped = budget.wrap(scripted.provider);
    await wrapped.generate(request("1"));
    await wrapped.generate(request("2"));
    expect(budget.inFlightAtStop()).toEqual({ calls: 0, estimatedInputTokens: 0 });
  });

  it("a free model's call in flight counts no tokens", async () => {
    const budget = createSocietyRunBudget({ tokens: 150 }, "free-model");
    const free = model({ inputTokens: 100, outputTokens: 50, totalTokens: 150 }, { billing: "free" });
    const wrapped = budget.wrap(free.provider);
    const running = wrapped.generate(held("z".repeat(400), 2_000));
    await wrapped.generate(request("spends it"));
    await expect(running).rejects.toBeInstanceOf(SocietyRunBudgetSpentError);
    expect(budget.inFlightAtStop()).toEqual({ calls: 1, estimatedInputTokens: 0 });
  });
});

describe("two calls that settle in the same macrotask, one of them spending the budget", () => {
  // Both calls are in flight; one timer releases A's last event and then B's, in the same macrotask. A spends the
  // budget. The route's usage counter (usage-counter.ts) wraps the budget, as every route's does.
  const SPENDS: ModelUsage = { inputTokens: 4_000, outputTokens: 1_000, totalTokens: 5_000 };
  const SMALL: ModelUsage = { inputTokens: 100, outputTokens: 50, totalTokens: 150 };
  const textOf = (call: ModelRequest): string => String(call.messages[0]?.content ?? "");

  function gated() {
    const gates = new Map<string, () => void>();
    const arrived = (): Promise<void> => new Promise((resolve) => {
      const check = (): void => { if (gates.size === 2) resolve(); else setTimeout(check, 1); };
      check();
    });
    const wait = (text: string): Promise<void> => new Promise((resolve) => { gates.set(text, resolve); });
    const releaseInOneMacrotask = (): void => { setTimeout(() => { gates.get("A")!(); gates.get("B")!(); }, 0); };
    const provider: ModelProvider = {
      id: "same-tick-model",
      supports: ["text"],
      async generate(call: ModelRequest): Promise<ModelResponse> {
        const text = textOf(call);
        await wait(text);
        return { content: `answer ${text}`, usage: text === "A" ? SPENDS : SMALL };
      },
      async *stream(call: ModelRequest): AsyncIterable<ModelStreamEvent> {
        const text = textOf(call);
        yield { kind: "model.stream.delta", content: `answer ${text}` } as ModelStreamEvent;
        await wait(text);
        yield { kind: "model.stream.completed", response: { content: `answer ${text}`, usage: text === "A" ? SPENDS : SMALL } } as ModelStreamEvent;
      }
    };
    return { provider, arrived, releaseInOneMacrotask };
  }

  for (const mode of ["stream", "generate"] as const) {
    it(`${mode}: the call that settles with it is counted before the stop or refused, and the route's counter equals the stop`, async () => {
      const budget = createSocietyRunBudget({ tokens: 1_000 }, "gemini-3.5-flash");
      const scripted = gated();
      const counted = createUsageCountingProvider(budget.wrap(scripted.provider));
      const call = async (text: string): Promise<string> => {
        if (mode === "generate") return String((await counted.generate(request(text))).content);
        let answer = "";
        for await (const event of counted.stream!(request(text))) {
          if (event.kind === "model.stream.completed") answer = String(event.response?.content ?? "");
        }
        return answer;
      };
      const a = call("A");
      const b = call("B").then((answer) => ({ answer }), (error: unknown) => ({ error }));
      await scripted.arrived();
      scripted.releaseInOneMacrotask();
      await expect(a).resolves.toBe("answer A");
      const outcome = await b;
      const totals = counted.totals();
      expect(budget.stopped()).toEqual({ flag: "--token-budget", used: 5_000, limit: 1_000 });
      // B settled with the call that spent the budget, after the stop: it is refused, and its answer is not passed on.
      expect("error" in outcome ? outcome.error : outcome).toBeInstanceOf(SocietyRunBudgetSpentError);
      expect(totals.inputTokens + totals.outputTokens, `${mode}: the route counted what the stop says was used`).toBe(budget.stopped()!.used);
    });
  }
});

describe("the stop text", () => {
  it("names the budget, the amount used and the limit; USD from one cent up with 2 decimals, under one cent with 2 significant digits", () => {
    expect(societyRunBudgetStopText({ flag: "--token-budget", used: 5_450, limit: 2_000 })).toBe("stopped at the token budget: 5450 of 2000 tokens used (--token-budget)");
    expect(societyRunBudgetStopText({ flag: "--cost-budget-usd", used: 0.052000000000000005, limit: 0.02 })).toBe("stopped at the cost budget: $0.05 of $0.02 used (--cost-budget-usd)");
    expect([1, 0.42, 0.5, 0.01, 12.3456789].map(formatSessionUsd)).toEqual(["$1.00", "$0.42", "$0.50", "$0.01", "$12.35"]);
  });

  it("never prints a real amount under one cent as $0.00: 2 significant digits (the chat's formatSessionUsd), and exactly zero is $0.00", () => {
    expect([0.0000001, 0.00001, 0.000045, 0.00129, 0.0042, 0.001, 0.000999, 0].map(formatSessionUsd))
      .toEqual(["$0.0000001", "$0.00001", "$0.000045", "$0.0013", "$0.0042", "$0.001", "$0.001", "$0.00"]);
    expect(societyRunBudgetStopText({ flag: "--cost-budget-usd", used: 0.000045, limit: 0.0000001 }))
      .toBe("stopped at the cost budget: $0.000045 of $0.0000001 used (--cost-budget-usd)");
  });
});
