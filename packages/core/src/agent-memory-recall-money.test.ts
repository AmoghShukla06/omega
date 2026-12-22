import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { createOmega } from "./framework.js";
import { InMemoryTraceSink } from "./tracing.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { createAgentMemoryRecall } from "./agent-memory-recall.js";
import * as providerMask from "./provider-secret-mask.js";
import * as providerMedia from "./model-provider-media.js";
import {
  createSpendBudgetLedger, createSpendBudgetedModelProvider, createRunCappedModelProvider,
  generateModelWithFailureProvenance, OmegaSpendBudgetLedger, OmegaSpendBudgetExceededError,
  type OmegaSpendAttemptSettlement
} from "./spend-budget.js";
import type { AgentSpec, ModelProvider, ModelRequest } from "./types.js";

const agent: AgentSpec = { id: "recall", name: "Recall", model: "host", instructions: "Answer.",
  memory: { enabled: true, scopes: ["workspace"], topK: 2 } };
const selection = (request: ModelRequest) => request.agent.id === "omega-memory-selector";
const request: ModelRequest = { agent, messages: [{ role: "user", content: "orbit ledger" }], tools: [], modalities: ["text"], maxOutputTokens: 2048 };
afterEach(() => { vi.restoreAllMocks(); vi.clearAllTimers(); vi.useRealTimers(); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function physical(generate: ModelProvider["generate"]): ModelProvider {
  return { id: "host", supports: ["text"], billing: "free", billingSource: "caller", honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: (given) => selection(given) ? 1000 : 10 }, generate };
}

describe("selector failure provenance on Route B", () => {
  it("MONEY-01: an inner preflight refusal charges the run zero and still sends the answer", async () => {
    const memory = new InMemoryMemoryStore({ embedder: null, lexical: false });
    for (let i = 0; i < 12; i += 1) await memory.put({ scope: "workspace", workspaceId: "w",
      content: `orbit ledger note ${i}`, tags: [], importance: 0.5 });
    const generate = vi.fn(async (_request: ModelRequest) => ({ content: "answer", usage: { inputTokens: 10, outputTokens: 1 } }));
    const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 100000, reserveOutputTokens: 2048 },
      initialSpend: { inputTokens: 99900, outputTokens: 0, totalTokens: 99900, usd: 0 } });
    const provider = createSpendBudgetedModelProvider(physical(generate), shared);
    expect(provider.billingSource).toBe("caller");
    const settle = vi.spyOn(OmegaSpendBudgetLedger.prototype, "settle");
    const trace = new InMemoryTraceSink();
    const app = createOmega({ providers: [provider], memory, trace, agents: [agent], defaultAgent: agent.id,
      spendBudget: { mode: "block", maxRunTokens: 3000, reserveOutputTokens: 2048 } });
    const output = await app.run("orbit ledger", { workspaceId: "w" });
    expect(output.content).toBe("answer");
    expect(generate).toHaveBeenCalledTimes(1);
    expect(selection(generate.mock.calls[0]![0] as ModelRequest)).toBe(false);
    expect(shared.snapshot().totalTokens).toBe(99911);
    expect(shared.reservedSnapshot().totalTokens).toBe(0);
    const outer = [...new Set(settle.mock.contexts)].find((ledger) => ledger !== shared) as OmegaSpendBudgetLedger;
    expect(outer).toBeDefined();
    expect(outer.snapshot().totalTokens).toBe(11);
    expect(outer.reservedSnapshot().totalTokens).toBe(0);
    const outerCalls = settle.mock.calls.filter((_, index) => settle.mock.contexts[index] === outer);
    expect(outerCalls.map((call) => call[1])).toEqual(["not_dispatched", "completed"]);
    expect(trace.events.filter((event) => event.kind === "memory.selection.fallback").map((event) => event.data))
      .toEqual([{ reason: "provider_error", attempts: 1 }]);
  });

  it("SECURITY-01: releases a cancelled inner reservation before admitting the fallback answer", async () => {
    const memory = new InMemoryMemoryStore({ embedder: null, lexical: false });
    for (let i = 0; i < 12; i += 1) await memory.put({ scope: "workspace", workspaceId: "w",
      content: `orbit ledger note ${i}`, tags: [], importance: 0.5 });
    const releaseReservation = deferred<void>();
    const allowAnswer = deferred<void>();
    const generate = vi.fn(async (_given: ModelRequest) => ({ content: "answer", usage: { inputTokens: 10, outputTokens: 1 } }));
    let reserved = false;
    const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 100000, reserveOutputTokens: 2048 },
      onReserve: async (reservation) => {
        if (reservation.estimate.inputTokens === 1000) { reserved = true; await releaseReservation.promise; }
      } });
    const provider = createSpendBudgetedModelProvider(physical(generate), shared);
    const settle = vi.spyOn(OmegaSpendBudgetLedger.prototype, "settle");
    const trace = new InMemoryTraceSink();
    const app = createOmega({ providers: [provider], memory, trace, agents: [agent], defaultAgent: agent.id, streaming: "off",
      spendBudget: { mode: "block", maxRunTokens: 3000, reserveOutputTokens: 2048 },
      middleware: [{ name: "drain-selector-cleanup", beforeModel: async (given) => {
        // An unresolved durable reservation still holds budget. Admit the answer only after cleanup.
        if (!selection(given)) await allowAnswer.promise;
      } }] });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = app.run("orbit ledger", { workspaceId: "w" });
    await vi.advanceTimersByTimeAsync(0);
    expect(reserved).toBe(true); expect(shared.reservedSnapshot().totalTokens).toBe(1256); // selector hold: 1000 estimated input + the default 256-token output cap
    await vi.advanceTimersByTimeAsync(19999);
    expect(generate).not.toHaveBeenCalled(); expect(settle).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(trace.events.filter((event) => event.kind === "memory.selection.fallback").map((event) => event.data))
      .toEqual([{ reason: "selection_timeout", attempts: 1 }]);
    releaseReservation.resolve(); await vi.advanceTimersByTimeAsync(0);
    const ledgers = [...new Set(settle.mock.contexts)] as OmegaSpendBudgetLedger[];
    expect(ledgers).toHaveLength(2);
    for (const ledger of ledgers) {
      expect(ledger.snapshot().totalTokens).toBe(0); expect(ledger.reservedSnapshot().totalTokens).toBe(0);
      expect(settle.mock.calls.filter((_, index) => settle.mock.contexts[index] === ledger).map((call) => call[1]))
        .toEqual(["not_dispatched"]);
    }
    expect(generate).not.toHaveBeenCalled();
    allowAnswer.resolve();
    const output = await pending;
    expect(output.content).toBe("answer"); expect(generate).toHaveBeenCalledTimes(1);
    expect(selection(generate.mock.calls[0]![0])).toBe(false);
    for (const ledger of ledgers) {
      expect(ledger.snapshot().totalTokens).toBe(11); expect(ledger.reservedSnapshot().totalTokens).toBe(0);
      expect(settle.mock.calls.filter((_, index) => settle.mock.contexts[index] === ledger).map((call) => call[1]))
        .toEqual(["not_dispatched", "completed"]);
    }
    expect(trace.events.filter((event) => event.kind === "memory.selection.fallback")).toHaveLength(1);
  });

  it.each([false, true])("propagates a trusted pre-aborted inner boundary only in a selector scope (%s)", async (scoped) => {
    const controller = new AbortController(); const reason = new Error("synthetic local cancellation"); controller.abort(reason);
    const generate = vi.fn(async () => ({ content: "unreachable" }));
    const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 100000 } });
    const outer = createSpendBudgetLedger({ policy: { maxRunTokens: 10000 } });
    const provider = createRunCappedModelProvider(createSpendBudgetedModelProvider(physical(generate), shared, { signal: controller.signal }), outer);
    await expect(scoped ? generateModelWithFailureProvenance(provider, request) : provider.generate(request)).rejects.toBe(reason);
    expect(generate).not.toHaveBeenCalled(); expect(shared.snapshot().totalTokens).toBe(0);
    expect(outer.snapshot().totalTokens).toBe(scoped ? 0 : 2058);
    expect(shared.reservedSnapshot().totalTokens).toBe(0); expect(outer.reservedSnapshot().totalTokens).toBe(0);
  });

  it("keeps dispatched-then-cancelled selector attempts conservatively charged on both ledgers", async () => {
    const controller = new AbortController(); const reason = new Error("synthetic dispatched cancellation");
    const generate = vi.fn(async () => { controller.abort(reason); throw reason; });
    const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 100000 } });
    const outer = createSpendBudgetLedger({ policy: { maxRunTokens: 10000 } });
    const provider = createRunCappedModelProvider(createSpendBudgetedModelProvider(physical(generate), shared), outer);
    const settle = vi.spyOn(OmegaSpendBudgetLedger.prototype, "settle");
    await expect(generateModelWithFailureProvenance(provider, { ...request, agent: { ...agent, id: "omega-memory-selector" }, signal: controller.signal })).rejects.toBe(reason);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(settle.mock.calls.map((call) => call[1])).toEqual(["failed", "failed"]);
    for (const ledger of [shared, outer]) { expect(ledger.snapshot().totalTokens).toBe(3048); expect(ledger.reservedSnapshot().totalTokens).toBe(0); }
  });

  it.each([false, true, "unknown"] as const)("retains Route B dispatch-state settlement for %s", async (dispatched) => {
    const error = new ModelProviderHttpError("synthetic refusal", 429, undefined, undefined, undefined, undefined, { dispatched });
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 10000, reserveOutputTokens: 2048 } });
    const provider = createSpendBudgetedModelProvider(physical(async () => { throw error; }), ledger);
    const settle = vi.spyOn(ledger, "settle");
    await expect(generateModelWithFailureProvenance(provider, request)).rejects.toBe(error);
    expect(settle.mock.calls[0]?.[1]).toBe(dispatched === false ? "not_dispatched" : "outcome_unknown");
    expect(ledger.snapshot().totalTokens).toBe(dispatched === false ? 0 : 2058);
  });

  it("does not trust a provider-thrown preflight label or refund ordinary calls", async () => {
    const error = Object.assign(new Error("synthetic provider failure"), { phase: "preflight", code: "MEMORY_SELECTOR_BUDGET_CAP_REACHED" });
    for (const scoped of [false, true]) {
      const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 10000 } });
      const provider = createSpendBudgetedModelProvider(physical(async () => { throw error; }), ledger);
      await expect(scoped ? generateModelWithFailureProvenance(provider, request) : provider.generate(request)).rejects.toBe(error);
      expect(ledger.snapshot().totalTokens).toBe(2058);
    }
  });

  it.each(["FAKE-reserve-refusal", 1, null, undefined])("MONEY-03: primitive reserve rejection %s leaves the answer budget intact", async (rejection) => {
    const memory = new InMemoryMemoryStore({ embedder: null, lexical: false });
    for (let i = 0; i < 12; i += 1) await memory.put({ scope: "workspace", workspaceId: "w",
      content: `orbit ledger note ${i}`, tags: [], importance: 0.5 });
    const generate = vi.fn(async (_given: ModelRequest) => ({ content: "answer", usage: { inputTokens: 10, outputTokens: 1 } }));
    let selectorReservations = 0;
    const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 100000, reserveOutputTokens: 2048 },
      onReserve: (reservation) => {
        if (reservation.estimate.inputTokens === 1000) { selectorReservations += 1; throw rejection; }
      } });
    const provider = createSpendBudgetedModelProvider(physical(generate), shared);
    const settle = vi.spyOn(OmegaSpendBudgetLedger.prototype, "settle");
    const trace = new InMemoryTraceSink();
    const app = createOmega({ providers: [provider], memory, trace, agents: [agent], defaultAgent: agent.id, streaming: "off",
      spendBudget: { mode: "block", maxRunTokens: 3000, reserveOutputTokens: 2048 } });
    const output = await app.run("orbit ledger", { workspaceId: "w" });
    expect(selectorReservations).toBe(1); expect(output.content).toBe("answer");
    expect(generate).toHaveBeenCalledTimes(1); expect(selection(generate.mock.calls[0]![0])).toBe(false);
    const outer = [...new Set(settle.mock.contexts)].find((ledger) => ledger !== shared) as OmegaSpendBudgetLedger;
    expect(outer).toBeDefined();
    for (const ledger of [shared, outer]) {
      expect(ledger.snapshot().totalTokens).toBe(11); expect(ledger.reservedSnapshot().totalTokens).toBe(0);
    }
    expect(settle.mock.calls.filter((_, index) => settle.mock.contexts[index] === shared).map((call) => call[1]))
      .toEqual(["completed"]); // Rejected onReserve removed its hold; it never committed selector spend.
    expect(settle.mock.calls.filter((_, index) => settle.mock.contexts[index] === outer).map((call) => call[1]))
      .toEqual(["not_dispatched", "completed"]);
    expect(trace.events.filter((event) => event.kind === "memory.selection.fallback").map((event) => event.data))
      .toEqual([{ reason: "provider_error", attempts: 1 }]);
  });

  it.each(["FAKE-reserve-refusal", 1, null, undefined])("MONEY-03 control: physical rejection %s is still charged", async (rejection) => {
    const generate = vi.fn(async (_given: ModelRequest) => { throw rejection; });
    const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 100000, reserveOutputTokens: 2048 } });
    const outer = createSpendBudgetLedger({ policy: { maxRunTokens: 3000, reserveOutputTokens: 2048 } });
    const provider = createRunCappedModelProvider(createSpendBudgetedModelProvider(physical(generate), shared), outer);
    const settle = vi.spyOn(OmegaSpendBudgetLedger.prototype, "settle");
    await expect(generateModelWithFailureProvenance(provider, { ...request, agent: { ...agent, id: "omega-memory-selector" } })).rejects.toBe(rejection);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(settle.mock.calls.map((call) => call[1])).toEqual(["failed", "failed"]);
    for (const ledger of [shared, outer]) {
      expect(ledger.snapshot().totalTokens).toBe(3000); expect(ledger.reservedSnapshot().totalTokens).toBe(0);
    }
  });

  it.each([2, 3])("SECURITY-03: deadline zero settlement survives a shared overrun across %s adjacent ledgers", async (depth) => {
    const memory = new InMemoryMemoryStore({ embedder: null, lexical: false });
    for (let i = 0; i < 12; i += 1) await memory.put({ scope: "workspace", workspaceId: "w",
      content: `orbit ledger note ${i}`, tags: [], importance: 0.5 });
    const release = deferred<void>(); let reserved = false;
    const committed: OmegaSpendAttemptSettlement[] = [];
    const generate = vi.fn(async (_given: ModelRequest) => ({ content: "sibling", usage: { inputTokens: 100001, outputTokens: 1 } }));
    const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 100000, reserveOutputTokens: 2048 },
      onReserve: async (reservation) => {
        if (reservation.estimate.inputTokens === 1000) { reserved = true; await release.promise; }
      }, onSettle: (settlement) => { committed.push(settlement); } });
    const sharedProvider = createSpendBudgetedModelProvider(physical(generate), shared);
    const middle = createSpendBudgetLedger({ policy: { maxRunTokens: 10000, reserveOutputTokens: 2048 } });
    const outer = createSpendBudgetLedger({ policy: { maxRunTokens: 3000, reserveOutputTokens: 2048 } });
    const provider = createRunCappedModelProvider(depth === 3 ? createRunCappedModelProvider(sharedProvider, middle) : sharedProvider, outer);
    const settle = vi.spyOn(OmegaSpendBudgetLedger.prototype, "settle");
    const events: unknown[] = [];
    const recall = createAgentMemoryRecall({ agent, provider, onEvent: (event) => { events.push(event); } })!;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = recall(memory, { text: "orbit ledger", scopes: ["workspace"], workspaceId: "w", limit: 2 });
    await vi.advanceTimersByTimeAsync(0);
    expect(reserved).toBe(true); expect(shared.reservedSnapshot().totalTokens).toBe(1256);
    // This is genuine physical work outside the selector's run. Its reported overrun must survive.
    await expect(sharedProvider.generate(request)).rejects.toBeInstanceOf(OmegaSpendBudgetExceededError);
    expect(shared.snapshot().totalTokens).toBe(100002); expect(generate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(19999); expect(events).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toHaveLength(2); expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ reason: "selection_timeout", attempts: 1 });
    release.resolve(); await vi.advanceTimersByTimeAsync(0);
    const selectorSettlements = committed.filter((item) => item.reservation.estimate.inputTokens === 1000);
    expect(selectorSettlements).toHaveLength(1);
    expect(selectorSettlements[0]).toMatchObject({ outcome: "not_dispatched", chargedSpend: { totalTokens: 0 } });
    for (const ledger of depth === 3 ? [shared, middle, outer] : [shared, outer]) {
      expect(ledger.snapshot().totalTokens).toBe(ledger === shared ? 100002 : 0);
      expect(ledger.reservedSnapshot().totalTokens).toBe(0);
      expect(settle.mock.calls.filter((call, index) => settle.mock.contexts[index] === ledger && call[0].estimate.inputTokens === 1000)
        .map((call) => call[1])).toEqual(["not_dispatched"]);
    }
    expect(generate.mock.calls.some(([given]) => selection(given))).toBe(false);
    await expect(sharedProvider.generate(request)).rejects.toBeInstanceOf(OmegaSpendBudgetExceededError);
    expect(generate).toHaveBeenCalledTimes(1); expect(shared.snapshot().totalTokens).toBe(100002);
    expect(events).toHaveLength(1);
  });

  it.each(["cap", "projection"] as const)("SECURITY-03: %s exit records non-dispatch before a refusing zero settlement", async (exit) => {
    const release = deferred<void>(); const entered = deferred<void>();
    const committed: OmegaSpendAttemptSettlement[] = [];
    const generate = vi.fn(async (_given: ModelRequest) => ({ content: "sibling", usage: { inputTokens: 100001, outputTokens: 1 } }));
    const base = physical(generate);
    const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 100000, reserveOutputTokens: 2048 },
      onReserve: async (reservation) => {
        if (reservation.estimate.inputTokens === 1000) { entered.resolve(); await release.promise; }
      }, onSettle: (settlement) => { committed.push(settlement); } });
    const sharedProvider = createSpendBudgetedModelProvider(base, shared);
    const outer = createSpendBudgetLedger({ policy: { maxRunTokens: 3000, reserveOutputTokens: 2048 } });
    const provider = createRunCappedModelProvider(sharedProvider, outer);
    const pending = generateModelWithFailureProvenance(provider, { ...request, agent: { ...agent, id: "omega-memory-selector" } })
      .then(() => ({ status: "fulfilled" as const }), (error: unknown) => ({ status: "rejected" as const, error }));
    await entered.promise;
    await expect(sharedProvider.generate(request)).rejects.toBeInstanceOf(OmegaSpendBudgetExceededError);
    const failure = new Error("FAKE-local-preparation-refusal");
    if (exit === "cap") {
      const carry = providerMask.carryProviderRequestMask;
      vi.spyOn(providerMask, "carryProviderRequestMask").mockImplementation((origin, next) => {
        if (selection(next) && next.maxOutputTokens === 2000) throw failure;
        return carry(origin, next);
      });
    } else {
      const project = providerMedia.projectModelRequestForProviderToolResultMedia;
      vi.spyOn(providerMedia, "projectModelRequestForProviderToolResultMedia").mockImplementation((given, next) => {
        if (given === base && selection(next)) throw failure;
        return project(given, next);
      });
    }
    release.resolve();
    const result = await pending;
    expect(result.status).toBe("rejected");
    if (result.status === "rejected") expect(result.error).toBeInstanceOf(OmegaSpendBudgetExceededError);
    expect(committed.filter((item) => item.reservation.estimate.inputTokens === 1000))
      .toMatchObject([{ outcome: "not_dispatched", chargedSpend: { totalTokens: 0 } }]);
    expect(shared.snapshot().totalTokens).toBe(100002); expect(outer.snapshot().totalTokens).toBe(0);
    for (const ledger of [shared, outer]) expect(ledger.reservedSnapshot().totalTokens).toBe(0);
    expect(generate).toHaveBeenCalledTimes(1); expect(selection(generate.mock.calls[0]![0])).toBe(false);
    await expect(sharedProvider.generate(request)).rejects.toBeInstanceOf(OmegaSpendBudgetExceededError);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("does not reuse a consumed handoff for a reentrant call from a durable hook", async () => {
    const rejection = "FAKE-reentrant-refusal";
    const generate = vi.fn(async (_given: ModelRequest) => { throw rejection; });
    let inner!: ModelProvider; let reentered = false;
    const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 100000 }, onReserve: async () => {
      if (!reentered) {
        reentered = true;
        await expect(inner.generate(request)).rejects.toBe(rejection);
        throw rejection;
      }
    } });
    inner = createSpendBudgetedModelProvider(physical(generate), shared);
    const outer = createSpendBudgetLedger({ policy: { maxRunTokens: 10000 } });
    await expect(generateModelWithFailureProvenance(createRunCappedModelProvider(inner, outer), request)).rejects.toBe(rejection);
    expect(generate).toHaveBeenCalledTimes(1); expect(shared.snapshot().totalTokens).toBe(2058);
    expect(outer.snapshot().totalTokens).toBe(0);
    expect(shared.reservedSnapshot().totalTokens).toBe(0); expect(outer.reservedSnapshot().totalTokens).toBe(0);
  });

  it("keeps concurrent refusal and dispatched failure receipts isolated", async () => {
    const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 1 } });
    const outer = createSpendBudgetLedger({ policy: { maxRunTokens: 10000 } });
    const refusing = createRunCappedModelProvider(createSpendBudgetedModelProvider(physical(async () => ({ content: "unreachable" })), shared), outer);
    const failedLedger = createSpendBudgetLedger({ policy: { maxRunTokens: 10000 } });
    const failing = createSpendBudgetedModelProvider(physical(async () => { await Promise.resolve(); throw new Error("synthetic failure"); }), failedLedger);
    const results = await Promise.allSettled([
      generateModelWithFailureProvenance(refusing, request), generateModelWithFailureProvenance(failing, request)
    ]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(outer.snapshot().totalTokens).toBe(0);
    expect(failedLedger.snapshot().totalTokens).toBe(2058);
    expect(outer.reservedSnapshot().totalTokens).toBe(0);
  });
});
