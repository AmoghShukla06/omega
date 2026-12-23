// The keyless demo's cost (release walk omega-studio#1: "cost reads $— on the keyless demo"). A model the project's own
// code answers on this machine (a function model from @omega/core/testing) sends no request to any provider, so none
// bills, but with no price set for it its calls are recorded unpriced (no-price), as any model's are: the run's totals,
// its step rows and its Timing tree count none of them as a priced call at $0. Which models those are is read from the provider the entry
// registered (as the worker finds it in the entry's app), never from the model id's spelling. A provider's model with no
// price on this machine keeps `$—` and its reason; a price you set for a function model still wins; and every recorded
// call keeps the protocol's shape exactly.

import { describe, expect, it } from "vitest";
import {
  createOmega, echoModel, InMemoryTraceSink, ProviderRegistry, type JsonObject, type ModelProvider, type ModelUsage, type WorkflowAgentStepHookContext
} from "@omega/core";
import { functionModel, scriptedModel } from "@omega/core/testing";
import { STUDIO_COMPONENT_SCHEMAS, validateStudioJsonSchema, type StudioModelCall } from "@omega/studio-protocol";
import { modelCallRunOptions } from "../calls/model-calls.js";
import { callCost } from "../calls/trace-tree.js";
import { runsOnThisMachine, studioProviderLookup } from "../prices/local-model.js";
import { StudioPriceBook } from "../prices/price-book.js";
import { pricedCallEvent } from "../prices/priced-event.js";
import { studioRunTotals } from "./run-totals.js";

/** The keyless demo's model (the Studio fixture's `support` entry): a function model, no key, never leaves the machine. */
const DEMO = "support-function-deterministic";
/** A provider's model Studio has no built-in price for. */
const PROVIDER = "openrouter:google/gemini-99-unpriced-fixture";
const USAGE: ModelUsage = { inputTokens: 12, outputTokens: 3, totalTokens: 15 };
const T0 = Date.parse("2026-11-11T10:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();
const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const CALL_FIELDS = ["callId", "content", "costUsd", "durationMs", "model", "startedAt", "toolCalls", "turn", "usage"];

const demo = () => functionModel({ id: DEMO, respond: (request) => `Reply 1 to: ${String(request.messages.at(-1)?.content ?? "")}` });
/** A provider's model as core builds it: for a route (provider, endpoint, model). It is never called here. */
const remote: ModelProvider = {
  id: PROVIDER, supports: ["text"], route: { providerId: "openrouter", endpointId: "chat-completions", modelId: "google/gemini-99-unpriced-fixture" },
  generate: async () => { throw new Error("not called: the test hands the worker the response directly"); }
};
/** The entry's providers, as the worker reads them from its app: by the id an agent names. */
const providersOf = (...providers: ModelProvider[]) => {
  const registry = new ProviderRegistry();
  for (const provider of providers) registry.register(provider);
  return (model: string) => (registry.has(model) ? registry.get(model) : undefined);
};

const ctx = {
  workflowRunId: "wr_1", workflow: { id: "support" }, traceId: "t_1", node: { id: "assist", kind: "agent" }, runInput: { input: "hello" }
} as unknown as WorkflowAgentStepHookContext;

interface Answer { readonly model: string; readonly usage?: ModelUsage }

/** Each answer as the worker records it (model-calls.ts, with the entry's providers), then as the server prices it (priced-event.ts). */
async function record(
  answers: readonly Answer[], providerOf: (model: string) => ModelProvider | undefined, prices = StudioPriceBook.forStore(":memory:")
): Promise<JsonObject[]> {
  const calls: StudioModelCall[] = [];
  const hooks = modelCallRunOptions(ctx, { called: async (call) => { calls.push(call); }, delta: async () => {} }, () => T0, providerOf);
  for (const [turn, answer] of answers.entries()) {
    await hooks.onModelResponse({ content: "answer", ...(answer.usage === undefined ? {} : { usage: answer.usage }) },
      { runId: "runtime_1", turn, model: answer.model, agent: { instructions: "Answer the customer." } } as never);
  }
  return calls.map((modelCall, index) => {
    const event = {
      kind: "studio.model.called", timestamp: at(200 + index * 100), workflowId: "support", workflowRunId: "wr_1", traceId: "t_1",
      nodeId: "assist", nodeKind: "agent", metadata: { modelCall }
    };
    return pricedCallEvent(event as never, prices) as unknown as JsonObject;
  });
}

const recorded = (event: JsonObject) => (event.metadata as unknown as { modelCall: StudioModelCall }).modelCall;

/** The run's totals over one agent step that made the recorded calls. */
function totalsOf(calls: readonly JsonObject[], prices = StudioPriceBook.forStore(":memory:")) {
  let seq = 0;
  const ev = (ms: number, kind: string, fields: JsonObject = {}) => ({
    seq: ++seq, event: { kind, timestamp: at(ms), workflowId: "support", workflowRunId: "wr_1", traceId: "t_1", ...fields }
  });
  const events = [
    ev(0, "workflow.started"), ev(10, "workflow.step.started", { nodeId: "assist" }), ...calls.map((event) => ({ seq: ++seq, event })),
    ev(900, "workflow.step.finished", { nodeId: "assist" }), ev(1000, "workflow.finished")
  ];
  return studioRunTotals({ runId: "run_1", status: "succeeded", events, waits: [], now: T0 + 2000, pricedNow: (model) => prices.priceOf(model) !== undefined });
}

function expectProtocolShape(call: StudioModelCall): void {
  expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioModelCall" }, call, document)).toEqual([]);
}

describe("the keyless demo's cost", () => {
  it("a turn whose calls all ran on a function model with no price reads as unpriced with reason no-price", async () => {
    const events = await record([{ model: DEMO, usage: USAGE }, { model: DEMO, usage: USAGE }], providersOf(demo()));
    const calls = events.map(recorded);
    // Unpriced as recorded, with no rates: no price was used. The page says why from exactly this.
    expect(calls.map((call) => [call.costUsd, call.price])).toEqual([[null, undefined], [null, undefined]]);
    // Nothing Studio used to decide it is stored, streamed or shown: the call has the protocol's fields and no others.
    for (const call of calls) {
      expectProtocolShape(call);
      expect(Object.keys(call).sort()).toEqual(CALL_FIELDS);
    }
    // The run line, the step's row and each Timing row say the same: no call priced, both without a price.
    const totals = totalsOf(events), none = { usd: null, pricedCalls: 0, unpriced: [{ model: DEMO, calls: 2, reason: "no-price", pricedNow: false }] };
    expect(totals.cost).toEqual(none);
    expect(totals.steps.map((row) => row.cost)).toEqual([none]);
    expect(calls.map((call) => callCost(call, () => false))).toEqual([
      { usd: null, pricedCalls: 0, unpriced: [{ model: DEMO, calls: 1, reason: "no-price", pricedNow: false }] }, { usd: null, pricedCalls: 0, unpriced: [{ model: DEMO, calls: 1, reason: "no-price", pricedNow: false }] }
    ]);
  });

  it("a provider model without a price still reads $— with its reason", async () => {
    // A provider's model (built for a route), the project's own provider that says nothing of its billing, and a function
    // model that says it is billed (it may stand in front of a real provider): none is assumed free.
    const own: ModelProvider = { id: "my-gateway-model", supports: ["text"], generate: async () => ({ content: "" }) };
    const billed = functionModel({ id: "proxied-function", billing: "paid", respond: () => "proxied" });
    const events = await record(
      [{ model: PROVIDER, usage: USAGE }, { model: own.id, usage: USAGE }, { model: billed.id, usage: USAGE }], providersOf(remote, own, billed)
    );
    expect(events.map(recorded).map((call) => call.costUsd)).toEqual([null, null, null]);
    for (const call of events.map(recorded)) expectProtocolShape(call);
    expect(totalsOf(events).cost).toEqual({
      usd: null, pricedCalls: 0, unpriced: [
        { model: PROVIDER, calls: 1, reason: "no-price", pricedNow: false },
        { model: own.id, calls: 1, reason: "no-price", pricedNow: false },
        { model: billed.id, calls: 1, reason: "no-price", pricedNow: false }
      ]
    });
    // An id spelled like a test double's is only a name: with no provider behind it, its call is not priced either.
    const named = await record([{ model: "function" }, { model: "scripted", usage: USAGE }], () => undefined);
    expect(named.map(recorded).map((call) => call.costUsd)).toEqual([null, null]);
    expect(totalsOf(named).cost.unpriced.map((item) => [item.model, item.reason])).toEqual([["function", "no-usage"], ["scripted", "no-price"]]);
  });

  it("a turn mixing a function model and a provider model, neither with a price, counts both as unpriced", async () => {
    const events = await record([{ model: DEMO, usage: USAGE }, { model: PROVIDER, usage: USAGE }], providersOf(demo(), remote));
    expect(events.map(recorded).map((call) => call.costUsd)).toEqual([null, null]);
    const totals = totalsOf(events), unpriced = (model: string) => ({ model, calls: 1, reason: "no-price", pricedNow: false });
    expect(totals.cost).toEqual({ usd: null, pricedCalls: 0, unpriced: [unpriced(DEMO), unpriced(PROVIDER)] });
    expect(totals.steps[0]!.cost).toEqual(totals.cost);
    expect(totals.tokens).toMatchObject({ total: 30, reportedCalls: 2 });
  });

  it("a price you set for a function model still wins: its tokens × your price, and a call that reported no counts stays unpriced", async () => {
    const prices = StudioPriceBook.forStore(":memory:");
    prices.set(DEMO, { inputPerMillionUsd: 3, outputPerMillionUsd: 15 });
    const events = await record([{ model: DEMO, usage: { inputTokens: 32, outputTokens: 9, totalTokens: 41 } }, { model: DEMO }], providersOf(demo()), prices);
    const calls = events.map(recorded);
    expect(calls[0]).toMatchObject({ costUsd: (32 * 3 + 9 * 15) / 1e6, price: { inputPerMillionUsd: 3, outputPerMillionUsd: 15 } });
    expect(calls[1]!.costUsd).toBeNull();
    for (const call of calls) expectProtocolShape(call);
    expect(totalsOf(events, prices).cost).toEqual({
      usd: 0.000231, pricedCalls: 1, unpriced: [{ model: DEMO, calls: 1, reason: "no-usage", pricedNow: true }]
    });
  });

  it("reads which models run on this machine from what their providers say about themselves, never from the id", () => {
    // Core's test doubles answer from the project's own code, here, whatever their id says.
    expect(runsOnThisMachine(functionModel({ id: "openai:gpt-x", respond: () => "hi" }))).toBe(true);
    expect(runsOnThisMachine(scriptedModel({ id: "vertex:gemini-3.5-flash", turns: ["hi"] }))).toBe(true);
    // Core's offline model says it is not billed and names no route.
    expect(runsOnThisMachine(echoModel())).toBe(true);
    // A route, a billed declaration, or a provider that says nothing: not assumed free.
    expect(runsOnThisMachine(remote)).toBe(false);
    expect(runsOnThisMachine(functionModel({ id: "routed", route: remote.route!, respond: () => "hi" }))).toBe(false);
    expect(runsOnThisMachine(functionModel({ id: "billed", billing: "paid", respond: () => "hi" }))).toBe(false);
    expect(runsOnThisMachine({ id: DEMO, supports: ["text"], generate: async () => ({ content: "" }) })).toBe(false);
    expect(runsOnThisMachine(undefined)).toBe(false);
    // The worker finds the provider where the entry's app keeps it: the app's providers, or its runtime's.
    const model = demo();
    const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
    expect(studioProviderLookup({ app })(DEMO)).toBe(model);
    expect(studioProviderLookup({ app: { runtime: { providers: app.providers } } })(DEMO)).toBe(model);
    expect(studioProviderLookup({ app })("not-registered")).toBeUndefined();
    expect(studioProviderLookup(undefined)(DEMO)).toBeUndefined();
  });
});
