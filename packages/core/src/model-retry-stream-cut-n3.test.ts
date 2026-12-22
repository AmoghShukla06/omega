// fi-security's relaxed condition 3 for the stream-cut resend grant (`resendStreamCutBeforeOutput`):
// - up to 3 resends per call chain, inside `maxRetries` and `totalRetryBudgetMs` (the lower limit wins), and only while
//   the call has produced no model output: once any output arrives, the call gets no more resends;
// - each resend waits the retry wrapper's backoff for that attempt, with jitter;
// - a per-run budget (`resendStreamCutRunBudget`, default 10) across every call of one run: past it the grant stops for
//   the run, the call fails as it does without the grant, and one `stream_cut_resend_budget_exhausted` event names it.
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCompletionsModel, modelRouter, runAgent, tool } from "./framework.js";
import { createProviderFailover } from "./harness-os/device/failover.js";
import { createRetryingModelProvider, isModelTransportFinal, type ModelRetryOptions } from "./model-retry.js";
import { ModelStreamInterruptedError } from "./model-stream-integrity.js";
import { createSpendBudgetedModelProvider, createSpendBudgetLedger, type OmegaSpendLedgerEvent } from "./spend-budget.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "./types.js";

const request = { messages: [{ role: "user", content: "hi" }], tools: [] } as unknown as ModelRequest;

const frame = (delta: Record<string, unknown>, finish: string | null = null): string =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const okStream = `${frame({ role: "assistant", content: "ok" }, "stop")}data: [DONE]\n\n`;
const stepCallStream = `${frame({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "step", arguments: "{}" } }] })}` +
  `${frame({}, "tool_calls")}data: [DONE]\n\n`;
const heartbeat = ": keep-alive\n\n";

type Step = () => Promise<Response>;

function scripted(...steps: Step[]): { fetch: typeof fetch; sent: () => number } {
  let sent = 0;
  const fetchImpl = (async () => {
    const step = steps[Math.min(sent, steps.length - 1)]!;
    sent += 1;
    return step();
  }) as unknown as typeof fetch;
  return { fetch: fetchImpl, sent: () => sent };
}

const sse = (body: string): Step => async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });

/** undici's body error when the socket closes mid-body: `terminated`, cause a SocketError. */
function terminated(code = "UND_ERR_SOCKET", message = "other side closed", name = "SocketError"): TypeError {
  return new TypeError("terminated", { cause: Object.assign(new Error(message), { name, code }) });
}
const reset = (): TypeError => terminated("ECONNRESET", "read ECONNRESET", "Error");

/** A 200 SSE answer that sends `first` (maybe nothing) and then fails its body with `error`. */
function cut(first: string, error: () => unknown = () => terminated()): Step {
  return async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        if (first !== "") controller.enqueue(new TextEncoder().encode(first));
      },
      pull(controller) {
        controller.error(error());
      }
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
}

function chat(fetchImpl: typeof fetch, id = "ab-model"): ModelProvider {
  return chatCompletionsModel({ id, baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKey: "k", fetch: fetchImpl });
}

interface RetryLog { attempts: number[]; delays: number[]; cuts: number }

const newLog = (): RetryLog => ({ attempts: [], delays: [], cuts: 0 });

function retrying(provider: ModelProvider, log: RetryLog, extra: Partial<ModelRetryOptions> = {}): ModelProvider {
  return createRetryingModelProvider(provider, {
    maxRetries: 8, totalRetryBudgetMs: 600_000, jitter: "full", random: () => 0, sleep: async () => {}, resendStreamCutBeforeOutput: true,
    onRetry: (info) => {
      log.attempts.push(info.attempt);
      log.delays.push(info.delayMs);
      if ((info as { resentAfterCut?: unknown }).resentAfterCut === true) log.cuts += 1;
    },
    ...extra
  } as ModelRetryOptions);
}

async function drain(stream: AsyncIterable<ModelStreamEvent>): Promise<{ events: ModelStreamEvent[]; error: unknown }> {
  const events: ModelStreamEvent[] = [];
  try {
    for await (const event of stream) events.push(event);
    return { events, error: undefined };
  } catch (error) {
    return { events, error };
  }
}

const resendEvents = (events: readonly ModelStreamEvent[]): ModelStreamEvent[] =>
  events.filter((event) => event.metadata?.resent_after_cut === true);

describe("stream-cut resend: up to 3 resends per call chain (fi-sec condition 3)", () => {
  it("three resends, then a fourth cut gives up with the original error", async () => {
    const transport = scripted(cut(heartbeat, reset), cut(""), cut(heartbeat, reset), cut("", reset), sse(okStream));
    const log = newLog();
    const { events, error } = await drain(retrying(chat(transport.fetch), log).stream!(request));
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe("terminated");
    expect(((error as Error).cause as { code?: string }).code).toBe("ECONNRESET");
    expect(isModelTransportFinal(error)).toBe(true);
    expect(transport.sent()).toBe(4);
    expect(log.cuts).toBe(3);
    expect(log.attempts).toEqual([1, 2, 3]);
    expect(resendEvents(events)).toHaveLength(3);
  });

  it("three cuts, then an answer: the call succeeds on its fourth send", async () => {
    const transport = scripted(cut(heartbeat, reset), cut(""), cut(frame({ role: "assistant" })), sse(okStream));
    const log = newLog();
    const { events, error } = await drain(retrying(chat(transport.fetch), log).stream!(request));
    expect(error).toBeUndefined();
    expect(transport.sent()).toBe(4);
    expect(log.cuts).toBe(3);
    const resent = resendEvents(events);
    expect(resent.map((event) => event.metadata?.cut_resend)).toEqual([1, 2, 3]);
    expect(resent.every((event) => event.metadata?.cut_resend_cap === 3)).toBe(true);
  });

  it.each([[0, 1], [1, 2], [2, 3], [3, 4], [8, 4]] as const)("maxRetries %i: min(3, maxRetries) resends, %i sends", async (maxRetries, sends) => {
    const transport = scripted(cut(""));
    const log = newLog();
    const { error } = await drain(retrying(chat(transport.fetch), log, { maxRetries }).stream!(request));
    expect(error).toBeInstanceOf(TypeError);
    expect(isModelTransportFinal(error)).toBe(true);
    expect(transport.sent()).toBe(sends);
    expect(log.cuts).toBe(Math.min(3, maxRetries));
  });

  it("the total retry budget is the lower limit: a resend whose wait does not fit is not sent", async () => {
    const transport = scripted(cut(""));
    const log = newLog();
    const { error } = await drain(retrying(chat(transport.fetch), log, { baseDelayMs: 1_000, maxDelayMs: 1_000, totalRetryBudgetMs: 1_200, random: () => 0.5 }).stream!(request));
    expect(error).toBeInstanceOf(TypeError);
    expect(transport.sent()).toBe(2);
    expect(log.cuts).toBe(1);
  });

  it("each of the 3 cut attempts and the answer settle as separate spend attempts", async () => {
    const transport = scripted(cut(heartbeat, reset), cut(""), cut(heartbeat, reset), sse(okStream));
    const log = newLog();
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 1_000_000,
      priceTable: { m: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 }, "ab-model": { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } } });
    const settled: OmegaSpendLedgerEvent[] = [];
    ledger.subscribe((event) => { if (event.kind === "settled") settled.push(event); });
    const agentRequest = { agent: { name: "cut", instructions: "", model: "ab-model" }, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] } as unknown as ModelRequest;
    const { error } = await drain(createSpendBudgetedModelProvider(retrying(chat(transport.fetch), log), ledger).stream!(agentRequest));
    expect(error).toBeUndefined();
    expect(transport.sent()).toBe(4);
    expect(log.cuts).toBe(3);
    const outcomes = settled.map((event) => (event as { settlement: { outcome: string } }).settlement.outcome);
    expect(outcomes).toHaveLength(4);
    expect(outcomes[3]).toBe("completed");
    expect(outcomes.slice(0, 3).every((outcome) => outcome !== "not_dispatched")).toBe(true);
  });

  it("a cut after one content delta on the 2nd attempt is not sent again", async () => {
    const transport = scripted(cut(heartbeat, reset), cut(frame({ role: "assistant", content: "par" }), reset), sse(okStream));
    const log = newLog();
    const { error } = await drain(retrying(chat(transport.fetch), log).stream!(request));
    expect(error).toBeInstanceOf(ModelStreamInterruptedError);
    expect((error as Error).cause).toBeInstanceOf(TypeError);
    expect(isModelTransportFinal(error)).toBe(true);
    expect(transport.sent()).toBe(2);
    expect(log.cuts).toBe(1);
  });

  it("a cut after one content delta on the 3rd attempt is not sent again", async () => {
    const transport = scripted(cut(heartbeat, reset), cut(""), cut(frame({ role: "assistant", content: "par" }), reset), sse(okStream));
    const log = newLog();
    const { error } = await drain(retrying(chat(transport.fetch), log).stream!(request));
    expect(error).toBeInstanceOf(ModelStreamInterruptedError);
    expect((error as Error).cause).toBeInstanceOf(TypeError);
    expect(isModelTransportFinal(error)).toBe(true);
    expect(transport.sent()).toBe(3);
    expect(log.cuts).toBe(2);
  });

  it("once a route of the call produced output, a later route's cut is not sent again", async () => {
    const first = scripted(cut(frame({ role: "assistant", content: "par" }), reset));
    const second = scripted(cut(heartbeat, reset), sse(okStream));
    const firstLog = newLog();
    const secondLog = newLog();
    const outer = newLog();
    const router = modelRouter({ id: "router", providers: [retrying(chat(first.fetch, "route-a"), firstLog), retrying(chat(second.fetch, "route-b"), secondLog)],
      fallbackOnError: true });
    const { error } = await drain(retrying(router, outer).stream!(request));
    expect(error).toBeDefined();
    expect(second.sent()).toBe(1);
    expect(firstLog.cuts + secondLog.cuts + outer.cuts).toBe(0);
  });
});

describe("stream-cut resend: backoff with jitter between resends", () => {
  afterEach(() => { vi.useRealTimers(); });

  async function delaysFor(random: () => number, jitter: "none" | "full"): Promise<{ delays: number[]; sendsAt: number[] }> {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const transport = scripted(cut(""), cut(""), cut(""), sse(okStream));
    const log = newLog();
    const provider = createRetryingModelProvider(chat(transport.fetch), {
      maxRetries: 8, baseDelayMs: 1_000, maxDelayMs: 60_000, totalRetryBudgetMs: 600_000, jitter, random, resendStreamCutBeforeOutput: true,
      onRetry: (info) => { log.delays.push(info.delayMs); }
    });
    const done = drain(provider.stream!(request));
    const sendsAt: number[] = [];
    let elapsed = 0;
    for (let step = 0; step < 400 && transport.sent() < 4; step += 1) {
      await vi.advanceTimersByTimeAsync(25);
      elapsed += 25;
      while (sendsAt.length < transport.sent()) sendsAt.push(elapsed);
    }
    const { error } = await done;
    expect(error).toBeUndefined();
    return { delays: log.delays, sendsAt };
  }

  it.each(["none", "full"] as const)("jitter %s: each resend waits between half and all of the wrapper's backoff for that attempt", async (jitter) => {
    const low = await delaysFor(() => 0, jitter);
    expect(low.delays).toEqual([500, 1_000, 2_000]);
    const high = await delaysFor(() => 0.999, jitter);
    expect(high.delays.map((delay) => Math.round(delay))).toEqual([1_000, 1_999, 3_998]);
    // The second, third and fourth sends go out only once the wait before them has passed: no resend loop without a wait.
    for (const [index, delay] of high.delays.entries()) expect(high.sendsAt[index + 1]! - high.sendsAt[index]!).toBeGreaterThanOrEqual(delay - 50);
    for (const [index, delay] of low.delays.entries()) expect(low.sendsAt[index + 1]! - low.sendsAt[index]!).toBeGreaterThanOrEqual(delay - 50);
  });

  it("two calls with different random draws wait different times", async () => {
    const a = await delaysFor(() => 0.1, "none");
    const b = await delaysFor(() => 0.9, "none");
    expect(a.delays).not.toEqual(b.delays);
  });
});

describe("stream-cut resend: a per-run budget across every call of one run", () => {
  const step = tool({ name: "step", description: "one step", inputSchema: { type: "object", properties: {}, additionalProperties: true } as unknown as Parameters<typeof tool>[0]["inputSchema"], execute: async () => "ok" });

  async function run(provider: ModelProvider): Promise<{ trace: InMemoryTraceSink; error: unknown }> {
    const trace = new InMemoryTraceSink();
    try {
      await runAgent({ name: "budget", instructions: "Call step, then answer.", model: provider.id, tools: [step] }, "go",
        { providers: [provider], trace, autoTracing: false, journal: false, streaming: "required", modelRetry: false } as Parameters<typeof runAgent>[2]);
      return { trace, error: undefined };
    } catch (error) {
      return { trace, error };
    }
  }

  const budgetEvents = (trace: InMemoryTraceSink) =>
    trace.events.filter((event) => JSON.stringify(event.data).includes("\"stream_cut_resend_budget_exhausted\""));
  const resentEvents = (trace: InMemoryTraceSink) =>
    trace.events.filter((event) => JSON.stringify(event.data).includes("\"resent_after_cut\":true"));

  it("the default budget of 10 stops resends at the limit across several calls and emits one budget event", async () => {
    const perCall = [cut(""), cut(heartbeat, reset), cut(""), sse(stepCallStream)];
    // Calls 1-3: three resends each (9). Call 4: one resend (10), then its next cut finds the run budget spent.
    const transport = scripted(...perCall, ...perCall, ...perCall, cut(""), cut(heartbeat, reset), sse(okStream));
    const log = newLog();
    const { trace, error } = await run(retrying(chat(transport.fetch), log));
    expect(error).toBeInstanceOf(TypeError);
    expect(isModelTransportFinal(error)).toBe(true);
    expect(transport.sent()).toBe(14);
    expect(log.cuts).toBe(10);
    expect(resentEvents(trace)).toHaveLength(10);
    const exhausted = budgetEvents(trace);
    expect(exhausted).toHaveLength(1);
    expect(JSON.stringify(exhausted[0]!.data)).toContain("\"stream_cut_resend_run_budget\":10");
  });

  it("resendStreamCutRunBudget sets the budget; later cuts in the run add no second budget event", async () => {
    const first = scripted(cut(""), cut(""), sse(okStream));
    const second = scripted(cut(""), sse(okStream));
    const firstLog = newLog();
    const secondLog = newLog();
    const router = modelRouter({ id: "router", providers: [
      retrying(chat(first.fetch, "route-a"), firstLog, { resendStreamCutRunBudget: 1 }),
      retrying(chat(second.fetch, "route-b"), secondLog, { resendStreamCutRunBudget: 1 })
    ], fallbackOnError: true, streamLive: true });
    const { trace, error } = await run(router);
    expect(error).toBeDefined();
    expect(firstLog.cuts + secondLog.cuts).toBe(1);
    expect(first.sent()).toBe(2);
    expect(second.sent()).toBe(1);
    expect(budgetEvents(trace)).toHaveLength(1);
  });

  it("a budget of 0 sends no stream-cut resend and names the budget once", async () => {
    const transport = scripted(cut(""), sse(okStream));
    const log = newLog();
    const { trace, error } = await run(retrying(chat(transport.fetch), log, { resendStreamCutRunBudget: 0 }));
    expect(error).toBeInstanceOf(TypeError);
    expect(transport.sent()).toBe(1);
    expect(log.cuts).toBe(0);
    expect(budgetEvents(trace)).toHaveLength(1);
  });

  it("each run gets its own budget", async () => {
    const transport = scripted(cut(""), sse(okStream), cut(""), sse(okStream));
    const log = newLog();
    const provider = retrying(chat(transport.fetch), log, { resendStreamCutRunBudget: 1 });
    expect((await run(provider)).error).toBeUndefined();
    expect((await run(provider)).error).toBeUndefined();
    expect(transport.sent()).toBe(4);
    expect(log.cuts).toBe(2);
  });

  it.each([-1, 1.5, Number.NaN])("rejects an invalid resendStreamCutRunBudget %s", (budget) => {
    expect(() => createRetryingModelProvider(chat(scripted(sse(okStream)).fetch), { resendStreamCutBeforeOutput: true, resendStreamCutRunBudget: budget } as ModelRetryOptions))
      .toThrow(TypeError);
  });
});

describe("stream-cut resend: the count is per call chain through composites", () => {
  it("through a router with a retrying provider on each route, the call chain gets 3 resends in total", async () => {
    const first = scripted(cut(heartbeat, reset), cut(""), cut(""));
    const second = scripted(cut(heartbeat, reset), cut(""), sse(okStream));
    const firstLog = newLog();
    const secondLog = newLog();
    const router = modelRouter({ id: "router", providers: [retrying(chat(first.fetch, "route-a"), firstLog), retrying(chat(second.fetch, "route-b"), secondLog)],
      fallbackOnError: true, streamLive: true });
    const { events, error } = await drain(router.stream!(request));
    expect(error).toBeDefined();
    expect(firstLog.cuts + secondLog.cuts).toBe(3);
    expect(first.sent() + second.sent()).toBe(5);
    expect(resendEvents(events)).toHaveLength(3);
  });

  it("through a buffered router (streamLive off), the call chain gets 3 resends in total", async () => {
    const first = scripted(cut(heartbeat, reset), cut(""), cut(""));
    const second = scripted(cut(heartbeat, reset), cut(""), sse(okStream));
    const firstLog = newLog();
    const secondLog = newLog();
    const router = modelRouter({ id: "router", providers: [retrying(chat(first.fetch, "route-a"), firstLog), retrying(chat(second.fetch, "route-b"), secondLog)],
      fallbackOnError: true });
    await drain(router.stream!(request));
    expect(firstLog.cuts + secondLog.cuts).toBe(3);
    expect(first.sent() + second.sent()).toBe(5);
  });

  it("through a provider failover with a retrying provider on each leg, the call chain gets 3 resends at most", async () => {
    const first = scripted(cut(heartbeat, reset));
    const second = scripted(cut(heartbeat, reset));
    const firstLog = newLog();
    const secondLog = newLog();
    const failover = createProviderFailover({ providers: [retrying(chat(first.fetch, "leg-a"), firstLog), retrying(chat(second.fetch, "leg-b"), secondLog)],
      isHardFailure: () => true });
    const { error } = await drain(failover.stream!(request));
    expect(error).toBeDefined();
    expect(firstLog.cuts + secondLog.cuts).toBe(3);
    expect(first.sent() + second.sent()).toBeLessThanOrEqual(5);
  });

  it("a retrying provider wrapped around a router with retrying routes shares the 3 resends", async () => {
    const first = scripted(cut(heartbeat, reset));
    const firstLog = newLog();
    const outerLog = newLog();
    const router = modelRouter({ id: "router", providers: [retrying(chat(first.fetch, "route-a"), firstLog)], fallbackOnError: true, streamLive: true });
    const { error } = await drain(retrying(router, outerLog).stream!(request));
    expect(error).toBeDefined();
    expect(firstLog.cuts + outerLog.cuts).toBe(3);
    expect(first.sent()).toBe(4);
  });

  it("two separate calls each get their own 3 resends", async () => {
    const transport = scripted(cut(""), cut(""), cut(""), sse(okStream), cut(""), cut(""), cut(""), sse(okStream));
    const log = newLog();
    const provider = retrying(chat(transport.fetch), log);
    expect((await drain(provider.stream!(request))).error).toBeUndefined();
    expect((await drain(provider.stream!(request))).error).toBeUndefined();
    expect(transport.sent()).toBe(8);
    expect(log.cuts).toBe(6);
  });
});
