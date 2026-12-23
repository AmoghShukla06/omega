import {
  createProviderFromModel,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { describe, expect, it } from "vitest";
import { createSocietyRunBudget } from "../society/run-budget.js";
import { ChatHardBudgetExceededError, createChatHardBudgetController } from "./hard-budget.js";
import { ModelCallAccount, type ModelCallRecord } from "./model-call-account.js";
import { priceModelCalls } from "./model-call-cost.js";
import { createModelCallMeter, modelCallPricing } from "./model-call-meter.js";
import { requestLedgerFromCalls } from "./request-ledger.js";
import {
  addUnsettledTurn,
  CHAT_PLAN_BILLED_REASON,
  type ChatSessionCost,
  createChatSessionSpend,
  priceChatTurn,
} from "./turn-cost.js";

const request: ModelRequest = {
  agent: { id: "chat", name: "Chat", model: "fixture", instructions: "Answer." },
  messages: [{ role: "user", content: "hello" }],
  tools: [],
  modalities: ["text"],
};

interface Vendor {
  /** The tier the answer names; the one the request asked for when absent, `null` to name none. */
  readonly served?: string | null;
  readonly inputTokens?: number;
  readonly cachedTokens?: number;
  readonly baseUrl?: string;
  /** Cut the stream after the first event that carries usage. */
  readonly cut?: boolean;
}

/** `openai:<model>` against a local stand-in for the Responses API: 1,000 output tokens a call. */
function vendor(model: string, answer: Vendor = {}): ModelProvider {
  const inputTokens = answer.inputTokens ?? 100_000;
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    const sent = JSON.parse(String(init?.body)) as { stream?: boolean; service_tier?: string };
    const tier = answer.served === undefined ? (sent.service_tier ?? "default") : answer.served;
    const text = { type: "output_text", text: "ok", annotations: [] };
    const response = {
      id: "r",
      object: "response",
      status: "completed",
      model,
      ...(tier !== null ? { service_tier: tier } : {}),
      output: [
        { id: "m", type: "message", status: "completed", role: "assistant", content: [text] },
      ],
      usage: {
        input_tokens: inputTokens,
        input_tokens_details: { cached_tokens: answer.cachedTokens ?? 0 },
        output_tokens: 1000,
        total_tokens: inputTokens + 1000,
      },
    };
    if (sent.stream !== true) return Response.json(response);
    const events =
      answer.cut === true
        ? [{ type: "response.in_progress", response: { ...response, status: "in_progress" } }]
        : [{ type: "response.completed", response }];
    const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    return new Response(body.join(""), { headers: { "content-type": "text/event-stream" } });
  };
  const env = answer.baseUrl === undefined ? {} : { OPENAI_BASE_URL: answer.baseUrl };
  return createProviderFromModel(`openai:${model}`, { apiKey: "test-key", env, fetch });
}

async function send(provider: ModelProvider, how: "generate" | "stream", sent = request) {
  if (how === "generate") await provider.generate(sent);
  else
    for await (const event of provider.stream!(sent) as AsyncIterable<ModelStreamEvent>) void event;
}

/** Sends calls until the cap refuses one: how many went out, and what the cap counted. */
async function spendUntilStopped(provider: ModelProvider, budgetUsd: number, how = "generate") {
  const cap = createChatHardBudgetController({
    budgetUsd,
    getContext: () => ({ providerId: provider.id, model: provider.id }),
  });
  const capped = cap.wrapProvider(provider);
  for (let calls = 0; calls < 50; calls += 1) {
    try {
      await send(capped, how as "generate" | "stream");
    } catch (error) {
      expect(error).toBeInstanceOf(ChatHardBudgetExceededError);
      return { calls, usd: Number(cap.spentUsd().toFixed(6)) };
    }
  }
  throw new Error("the cap never stopped");
}

async function metered(provider: ModelProvider, sends: number, sent = request) {
  const calls: ModelCallRecord[] = [];
  const meter = createModelCallMeter({
    getContext: () => ({ providerId: provider.id, model: provider.id }),
    onCall: (call) => call !== undefined && calls.push(call),
  });
  const account = new ModelCallAccount();
  const wrapped = meter.wrapProvider(provider);
  for (let i = 0; i < sends; i += 1)
    await account.run(() => send(wrapped, "stream", sent)).catch(() => undefined);
  return { calls, account };
}

describe("the spend cap counts what each OpenAI call is billed", () => {
  // [case, model, answer, cap, calls sent, dollars counted]
  it.each([
    ["served at the priority tier", "gpt-5.4", {}, 3, 6, 3.18],
    ["served at the priority tier", "gpt-6.3-astra", {}, 9, 6, 10.08],
    ["asked for priority, served standard", "gpt-5.4", { served: "default" }, 3, 12, 3.18],
    ["asked for priority, the answer names no tier", "gpt-5.4", { served: null }, 3, 6, 3.18],
    [
      "a long prompt served standard",
      "gpt-5.4",
      { served: "default", inputTokens: 300_000 },
      9,
      6,
      9.135,
    ],
    [
      "a long prompt at the priority tier",
      "gpt-6.3-astra",
      { inputTokens: 300_000 },
      30,
      4,
      38.88,
    ],
    ["no Fast price listed: twice the standard price", "gpt-5.4-nano", {}, 0.25, 6, 0.255],
    [
      "another server, no tier asked or named",
      "gpt-5.4",
      { baseUrl: "https://proxy.example/v1", served: null },
      3,
      12,
      3.18,
    ],
    [
      "another server that says priority",
      "gpt-5.4",
      { baseUrl: "https://proxy.example/v1", served: "priority" },
      3,
      6,
      3.18,
    ],
  ] as [string, string, Vendor, number, number, number][])(
    "%s (%s)",
    async (_name, model, answer, cap, calls, usd) => {
      expect(await spendUntilStopped(vendor(model, answer), cap)).toEqual({ calls, usd });
      expect(await spendUntilStopped(vendor(model, answer), cap, "stream")).toEqual({ calls, usd });
    },
  );

  it("counts standard speed at the standard price", async () => {
    const { calls } = await metered(vendor("gpt-5.4"), 1, { ...request, speed: "standard" });
    expect(priceModelCalls(calls).usd).toBeCloseTo(0.265, 9);
  });

  it("counts a call that was cut after it reported usage at the tier it asked for", async () => {
    const { calls } = await metered(vendor("gpt-5.4", { cut: true, served: null }), 1);
    expect(calls).toMatchObject([{ completed: false }]);
    expect(priceModelCalls(calls).usd).toBeCloseTo(0.53, 9);
  });
});

describe("every other reader of a call's cost", () => {
  it("prices each call by its own prompt, never the sum's", async () => {
    // Three calls of 100,000 input tokens are 300,000 together, and none is a long prompt.
    const short = await metered(vendor("gpt-5.4", { served: "default" }), 3);
    expect(priceModelCalls(short.calls).usd).toBeCloseTo(3 * 0.265, 9);
    const usage = short.account.usage();
    expect(priceChatTurn({ providerId: "openai:gpt-5.4", usage })?.usd).toBeCloseTo(3 * 0.265, 9);

    const long = await metered(vendor("gpt-5.4", { served: "default", inputTokens: 300_000 }), 1);
    const both = [...short.calls, ...long.calls];
    expect(priceModelCalls(both).usd).toBeCloseTo(3 * 0.265 + 1.5225, 9);
    expect(requestLedgerFromCalls(both.map((call) => ({ call }))).map((row) => row.costUsd)).toEqual(
      [0.265, 0.265, 0.265, 1.5225].map((usd) => expect.closeTo(usd, 9)),
    );
  });

  it("adds a side call to the session at its tier, on the surface's own price function too", async () => {
    const { account } = await metered(vendor("gpt-5.4", { cachedTokens: 40_000 }), 2);
    const cost: ChatSessionCost = { inputTokens: 0, outputTokens: 0, usd: 0, priced: false };
    const spend = createChatSessionSpend({
      cost,
      getModel: () => "openai:gpt-5.4",
      priceUsage: (usage, attribution) =>
        priceChatTurn({
          providerId: attribution?.providerId ?? "openai:gpt-5.4",
          usage,
          ...(attribution?.model !== undefined ? { model: attribution.model } : {}),
        }),
    });
    addUnsettledTurn(spend, account);
    // Each: 60,000 at $5, 40,000 cached at $0.50, 1,000 out at $30.
    expect(cost.usd).toBeCloseTo(2 * (0.3 + 0.02 + 0.03), 9);
    expect(cost.cacheSavingsUsd).toBeCloseTo(2 * 0.18, 9);
  });

  it("stops a society run with a cost budget at what its calls are billed", async () => {
    const budget = createSocietyRunBudget({ costUsd: 3 }, "openai:gpt-5.4");
    const member = budget.wrap(vendor("gpt-5.4"));
    for (let i = 0; i < 5; i += 1) await send(member, i % 2 === 0 ? "generate" : "stream");
    expect(budget.stopped()).toBeUndefined();
    await send(member, "generate").catch(() => undefined);
    expect(budget.stopped()?.used).toBeCloseTo(6 * 0.53, 9);
  });

  it("prices an estimate at the tier the call will ask for, and a plan-billed route not at all", () => {
    const provider = vendor("gpt-5.4");
    const context = { providerId: provider.id, model: provider.id };
    const usage = { inputTokens: 100_000, outputTokens: 1000 };
    const asks = (sent: ModelRequest) =>
      priceChatTurn({ ...modelCallPricing(provider, context, sent), usage })?.usd;
    expect(asks(request)).toBeCloseTo(0.53, 9);
    expect(asks({ ...request, speed: "standard" })).toBeCloseTo(0.265, 9);
    const route = { providerId: "openai", endpointId: "codex" } as ModelProvider["route"];
    expect(
      priceChatTurn({ providerId: "gpt-5.4", route, usage, call: { serviceTier: "priority" } }),
    ).toEqual({ unpricedReason: CHAT_PLAN_BILLED_REASON });
  });
});
