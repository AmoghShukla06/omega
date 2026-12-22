import { describe, expect, it, vi } from "vitest";
import { buildContextPack, InMemoryMemoryStore } from "@omega/memory/stores";
import { createOmega } from "./framework.js";
import {
  InMemoryContextRepairPolicyStore, InMemoryContextVersionRegistry,
  applyContextVersionRepairPolicy, compareContextVersionRepair,
  createContextVersionRepairOptimizationPlan, planContextRepairPolicyPromotion,
  rehearseContextVersionRepairOptimizationPlan
} from "./contexts.js";
import { toFutureAgiTraceRequest } from "./futureagi-spans.js";
import { JSON_TEXT_REDACTION_MAX_CHARS } from "./json-text-redaction.js";
import { ownField } from "./own-fields.js";
import { OTEL_SPAN_ATTRIBUTE_ALLOWLIST } from "./otel-attribute-allowlist.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { InMemoryTraceSink, toOpenTelemetryGenAIExport, toOpenTelemetryGenAISpans } from "./tracing.js";
import type { AgentSpec, JsonObject, TraceEvent } from "./types.js";

const DOCUMENT = "PRIVATE-DOCUMENT copper ledger plan";
const QUERY = "PRIVATE-QUERY copper ledger";
const VECTOR = [0.12591234567, 0.59123456789, 0.89123456789];
const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();

async function runFixture(options: {
  memory?: boolean;
  seed?: boolean;
  upstream?: boolean;
  failSearch?: boolean;
} = {}) {
  const embedder = { embed: () => [...VECTOR] };
  const memory = new InMemoryMemoryStore({ embedder, lexical: false, selector: null });
  if (options.seed !== false) {
    await memory.put({ scope: "session", sessionId: "session-retrieval", agentId: "reader",
      content: DOCUMENT, tags: [], importance: 0.5 });
  }
  const search = vi.spyOn(memory, "search");
  if (options.failSearch) search.mockRejectedValue(new Error("PRIVATE-SEARCH-FAILURE"));
  const trace = new InMemoryTraceSink();
  const host = scriptedModel({ id: "scripted", turns: ["answer"] });
  const agent: AgentSpec = {
    id: "reader", name: "Reader", model: host.id, instructions: "Answer from memory.",
    memory: { enabled: options.memory !== false, scopes: ["session"], topK: 2,
      retrieval: { mode: "hybrid", answerTimeSelection: false },
      writeUserMessages: false, writeAssistantMessages: false }
  };
  const app = createOmega({ providers: [host], agents: [agent], defaultAgent: agent.id,
    memory, trace, contextCapture: "off" });
  const output = await app.run(QUERY, { sessionId: "session-retrieval",
    ...(options.upstream ? { metadata: { handoffFrom: ["previous-reader"] } } : {}) });
  return { trace, host, output, search };
}

function event(kind: TraceEvent["kind"], second: number, data: JsonObject): TraceEvent {
  return { id: `event-${second}`, traceId: "trace-retrieval", runId: "run-retrieval",
    kind, timestamp: at(second), data };
}

function measuredRecall(data: JsonObject = {}): TraceEvent[] {
  return [
    event("run.started", 0, { agentId: "reader" }),
    event("memory.recalled", 4, {
      storeId: "omega.memory.in-memory", queryCount: 2, resultCount: 3, count: 1,
      entryCount: 1, omitted: 2, recallStartedAt: at(1), recallEndedAt: at(3), ...data
    }),
    event("run.finished", 5, {})
  ];
}

function expectNoContent(value: unknown): void {
  const text = JSON.stringify(value);
  for (const forbidden of [DOCUMENT, QUERY, ...VECTOR.map(String), "PRIVATE-SEARCH-FAILURE"]) {
    expect(text).not.toContain(forbidden);
  }
}

describe("GenAI retrieval operations", () => {
  it("exports a runtime recall with the store, query count, returned documents and run parent", async () => {
    const { trace, output, search } = await runFixture();
    const spans = toOpenTelemetryGenAIExport(trace.events).spans;
    const root = spans.find((span) => span.name === "invoke_agent reader")!;
    const recall = spans.find((span) => span.attributes["gen_ai.operation.name"] === "retrieval");
    expect(output.memoriesRecalled).toHaveLength(1);
    expect(search).toHaveBeenCalledTimes(1);
    expect(recall).toMatchObject({ name: "retrieval omega.memory.in-memory", kind: "INTERNAL",
      parentSpanId: root.spanId, traceId: root.traceId, status: { code: "OK" },
      attributes: { "gen_ai.data_source.id": "omega.memory.in-memory", "omega.retrieval.query_count": 1,
        "omega.retrieval.document_count": 1, "omega.event.kind": "memory.recalled" } });
    const recorded = trace.events.find((entry) => entry.kind === "memory.recalled")!;
    expect(recall?.startTime).toBe(ownField(recorded.data, "recallStartedAt"));
    expect(recall?.endTime).toBe(ownField(recorded.data, "recallEndedAt"));
    expectNoContent(toOpenTelemetryGenAIExport(trace.events));
  });

  it("counts only actual searches: a caller-supplied handoffFrom is dropped, so no upstream search is counted", async () => {
    // app.run drops a caller's own metadata.handoffFrom (framework.ts withoutHandoffFrom); only the routing loop stamps it.
    const { trace, search } = await runFixture({ upstream: true });
    expect(search).toHaveBeenCalledTimes(1);
    const recall = toOpenTelemetryGenAIExport(trace.events).spans
      .find((span) => span.attributes["gen_ai.operation.name"] === "retrieval");
    expect(recall?.attributes["omega.retrieval.query_count"]).toBe(1);
  });

  it("exports an empty recall as zero returned documents rather than omitting it", async () => {
    const { trace } = await runFixture({ seed: false });
    const recall = toOpenTelemetryGenAIExport(trace.events).spans
      .find((span) => span.attributes["gen_ai.operation.name"] === "retrieval");
    expect(recall).toMatchObject({ status: { code: "OK" }, attributes: {
      "omega.retrieval.query_count": 1, "omega.retrieval.document_count": 0
    } });
  });

  it("marks a failed recall as ERROR without exporting the store error text", async () => {
    const { trace, output } = await runFixture({ failSearch: true });
    expect(output.content).toBe("answer");
    const exported = toOpenTelemetryGenAIExport(trace.events);
    const recall = exported.spans.find((span) => span.attributes["gen_ai.operation.name"] === "retrieval");
    expect(recall).toMatchObject({ status: { code: "ERROR" }, attributes: {
      "error.type": "retrieval_error", "omega.retrieval.document_count": 0
    } });
    expectNoContent(exported);
  });

  it("maps measured retrieval timing and pre-budget document counts rather than point timing or packed counts", () => {
    const spans = toOpenTelemetryGenAISpans(measuredRecall());
    const root = spans.find((span) => span.name === "invoke_agent reader")!;
    const recall = spans.find((span) => span.name === "retrieval omega.memory.in-memory");
    expect(recall).toMatchObject({ startTime: at(1), endTime: at(3), parentSpanId: root.spanId,
      attributes: { "omega.retrieval.query_count": 2, "omega.retrieval.document_count": 3,
        count: 1, entryCount: 1, omitted: 2 } });
    for (const key of ["gen_ai.data_source.id", "omega.retrieval.query_count", "omega.retrieval.document_count"]) {
      expect(OTEL_SPAN_ATTRIBUTE_ALLOWLIST.has(key)).toBe(true);
    }
  });

  it("never exports measured recall content or vectors, including root timelines and explicit all event data", () => {
    const events = measuredRecall({ query: QUERY, documents: [{ content: DOCUMENT }], vectors: VECTOR,
      contextPack: { query: QUERY, entries: [{ content: DOCUMENT, vector: VECTOR }] } });
    expectNoContent(toOpenTelemetryGenAISpans(events));
    expectNoContent(toOpenTelemetryGenAIExport(events));
    expectNoContent(toOpenTelemetryGenAIExport(events, { eventDataAllowlist: "all" }));
    expectNoContent(toOpenTelemetryGenAIExport(events, { eventDataAllowlist: new Set(["contextPack", "query", "vectors"]) }));
  });

  it.each([true, false])("exports measured recall to Future AGI as a sanitized RETRIEVER with captureContent=%s", (captureContent) => {
    const rawScope = "PRIVATE-SCOPE copper ledger";
    const request = toFutureAgiTraceRequest(measuredRecall({
      query: QUERY, documents: [{ content: DOCUMENT }], vectors: VECTOR,
      scopes: ["session", rawScope], mode: "hybrid", latencyMs: 2000,
      contextPack: { query: QUERY, entries: [{ content: DOCUMENT, vector: VECTOR }], scopes: [rawScope] }
    }), { captureContent });
    const spans = ownField(request, "resourceSpans")!.flatMap((resource) =>
      ownField(resource, "scopeSpans")!.flatMap((scope) => ownField(scope, "spans")!));
    const root = spans.find((span) => ownField(span, "name") === "invoke_agent reader")!;
    const recall = spans.find((span) => ownField(span, "name") === "retrieval omega.memory.in-memory")!;
    expect(recall).toMatchObject({ parentSpanId: ownField(root, "spanId"),
      startTimeUnixNano: String(BigInt(Date.parse(at(1))) * 1_000_000n),
      endTimeUnixNano: String(BigInt(Date.parse(at(3))) * 1_000_000n) });
    const attributes = Object.fromEntries(ownField(recall, "attributes")!
      .map((entry) => [ownField(entry, "key")!, ownField(entry, "value")]));
    expect(attributes).toMatchObject({
      "fi.span.kind": { stringValue: "RETRIEVER" },
      "gen_ai.operation.name": { stringValue: "retrieval" },
      "gen_ai.data_source.id": { stringValue: "omega.memory.in-memory" },
      "omega.run.id": { stringValue: "run-retrieval" },
      "omega.event.kind": { stringValue: "memory.recalled" },
      "omega.retrieval.query_count": { intValue: "2" },
      "omega.retrieval.document_count": { intValue: "3" },
      resultCount: { intValue: "3" }, entryCount: { intValue: "1" },
      count: { intValue: "1" }, omitted: { intValue: "2" }, latencyMs: { intValue: "2000" },
      scopes: { arrayValue: { values: [{ stringValue: "session" }] } }, mode: { stringValue: "hybrid" }
    });
    for (const key of ["input.value", "output.value", "query", "documents", "vectors", "contextPack"]) {
      expect(ownField(attributes, key)).toBeUndefined();
    }
    expectNoContent(request);
    expect(JSON.stringify(request)).not.toContain(rawScope);
  });

  it("CONTROL preserves legacy unmeasured Future AGI recall attributes and captured output", () => {
    const data = { count: 2, scopes: ["session"] };
    const request = toFutureAgiTraceRequest([
      event("run.started", 0, { agentId: "reader" }),
      event("memory.recalled", 1, data), event("run.finished", 2, {})
    ], { captureContent: true });
    const spans = ownField(request, "resourceSpans")!.flatMap((resource) =>
      ownField(resource, "scopeSpans")!.flatMap((scope) => ownField(scope, "spans")!));
    const recall = spans.find((span) => ownField(span, "name") === "memory.recalled")!;
    const attributes = Object.fromEntries(ownField(recall, "attributes")!
      .map((entry) => [ownField(entry, "key")!, ownField(entry, "value")]));
    expect(attributes).toMatchObject({
      "fi.span.kind": { stringValue: "RETRIEVER" },
      "gen_ai.operation.name": { stringValue: "memory" },
      "omega.event.kind": { stringValue: "memory.recalled" },
      "output.value": { stringValue: JSON.stringify(data) }
    });
    expect(ownField(attributes, "gen_ai.data_source.id")).toBeUndefined();
    expect(ownField(attributes, "omega.retrieval.query_count")).toBeUndefined();
  });

  it("does not export invalid retrieval counts or synthesize a negative duration", () => {
    const recall = toOpenTelemetryGenAISpans(measuredRecall({
      resultCount: -1, queryCount: 1.5, recallStartedAt: at(3), recallEndedAt: at(1)
    })).find((span) => span.name === "retrieval omega.memory.in-memory");
    expect(recall).toMatchObject({ startTime: at(4), endTime: at(4) });
    expect(recall?.attributes).not.toHaveProperty("omega.retrieval.query_count");
    expect(recall?.attributes).not.toHaveProperty("omega.retrieval.document_count");
  });

  it("CONTROL ignores polluted retrieval metadata, status and timing values", () => {
    const events = [event("run.started", 0, { agentId: "reader" }),
      event("memory.recalled", 4, { queryCount: 1 }), event("run.finished", 5, {})];
    const baseline = JSON.stringify(toOpenTelemetryGenAIExport(events, { eventDataAllowlist: "all" }));
    const pollution = { storeId: "inherited-store", queryCount: 99, resultCount: 99,
      entryCount: 99, omitted: 99, count: 99, blockCount: 99, latencyMs: 99,
      scopes: ["inherited"], mode: "inherited", recallError: "inherited-error",
      recallStartedAt: at(1), recallEndedAt: at(3) };
    const saved = Object.keys(pollution).map((key) => [key, Object.getOwnPropertyDescriptor(Object.prototype, key)] as const);
    let actual: string;
    try {
      for (const [key, value] of Object.entries(pollution)) {
        Object.defineProperty(Object.prototype, key, { configurable: true, enumerable: true, writable: true, value });
      }
      actual = JSON.stringify(toOpenTelemetryGenAIExport(events, { eventDataAllowlist: "all" }));
    } finally {
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(Object.prototype, key, descriptor);
        else Reflect.deleteProperty(Object.prototype, key);
      }
    }
    expect(actual).toBe(baseline);
    expect(toOpenTelemetryGenAISpans(events).find((span) => span.name === "retrieval memory"))
      .toMatchObject({ startTime: at(4), endTime: at(4), status: { code: "OK" },
        attributes: { "omega.retrieval.query_count": 1 } });
  });

  it("CONTROL never invokes inherited retrieval metadata, status or timing getters", () => {
    const events = [event("run.started", 0, { agentId: "reader" }),
      event("memory.recalled", 4, { queryCount: 1 }), event("run.finished", 5, {})];
    const baseline = JSON.stringify(toOpenTelemetryGenAIExport(events, { eventDataAllowlist: "all" }));
    for (const key of ["storeId", "queryCount", "resultCount", "entryCount", "omitted", "count", "blockCount",
      "latencyMs", "scopes", "mode", "recallError", "recallStartedAt", "recallEndedAt"]) {
      const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, key);
      let actual: string;
      try {
        Object.defineProperty(Object.prototype, key, { configurable: true,
          get() { throw new Error(`inherited ${key} must not be read`); } });
        actual = JSON.stringify(toOpenTelemetryGenAIExport(events, { eventDataAllowlist: "all" }));
      } finally {
        if (descriptor) Object.defineProperty(Object.prototype, key, descriptor);
        else Reflect.deleteProperty(Object.prototype, key);
      }
      expect(actual).toBe(baseline);
    }
    expect(toOpenTelemetryGenAISpans(events).some((span) => span.name === "retrieval memory")).toBe(true);
  });

  it("CONTROL omits oversized and secret-shaped retrieval metadata and timing", () => {
    const secret = ["sk", "x".repeat(32)].join("-");
    const oversized = "x".repeat(JSON_TEXT_REDACTION_MAX_CHARS + 1);
    for (const invalid of [secret, oversized]) {
      const events = measuredRecall({ storeId: invalid, mode: invalid, scopes: [invalid, "session"],
        recallStartedAt: invalid, recallEndedAt: invalid, recallError: invalid,
        query: invalid, documents: [{ content: invalid }] });
      for (const spans of [toOpenTelemetryGenAISpans(events),
        toOpenTelemetryGenAIExport(events, { eventDataAllowlist: "all" }).spans]) {
        const recall = spans.find((span) => span.name === "retrieval memory");
        expect(recall).toMatchObject({ startTime: at(4), endTime: at(4), status: { code: "ERROR" },
          attributes: { "error.type": "retrieval_error", scopes: ["session"] } });
        expect(recall?.attributes).not.toHaveProperty("gen_ai.data_source.id");
        expect(recall?.attributes).not.toHaveProperty("mode");
        expect(JSON.stringify(spans)).not.toContain(invalid);
      }
    }
  });

  it.each(["successful", "failed"] as const)("measures %s bounded repair-policy recall instead of a zero-length span", async (outcome) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(at(0)));
    const memory = new InMemoryMemoryStore();
    const contextVersions = new InMemoryContextVersionRegistry();
    const contextRepairPolicies = new InMemoryContextRepairPolicyStore();
    const host = scriptedModel({ id: "scripted", turns: ["answer"] });
    const agent: AgentSpec = { id: "reader", name: "Reader", model: host.id, instructions: "Answer from memory.",
      memory: { enabled: true, scopes: ["agent"], topK: 2, writeUserMessages: false, writeAssistantMessages: false } };
    const findLiveKey = Symbol.for("omega.memory.findLive");
    const findLiveDescriptor = Object.getOwnPropertyDescriptor(memory, findLiveKey);
    try {
      const first = await memory.put({ scope: "agent", agentId: "reader", content: DOCUMENT, tags: [], importance: 0.5 });
      const second = await memory.put({ scope: "agent", agentId: "reader", content: "A second pinned record.", tags: [], importance: 0.5 });
      const capture = (records: typeof first[]) => contextVersions.capture({
        pack: buildContextPack(records.map((record) => ({ record, score: 1 })), { query: QUERY }),
        agent, source: "manual"
      });
      const before = await capture([first]);
      const after = await capture([first, second]);
      const comparison = compareContextVersionRepair(before, after, { maxOmitted: 0, minAddedRefs: 1, generatedAt: at(0) });
      const plan = createContextVersionRepairOptimizationPlan(comparison, { minScoreToPromote: 0.5, generatedAt: at(0) });
      const rehearsal = rehearseContextVersionRepairOptimizationPlan(plan, { generatedAt: at(0),
        reviewedActionIds: plan.actions.filter((action) => action.status === "review_required").map((action) => action.id),
        completedActionIds: plan.actions.filter((action) => action.kind === "rehearse_repair").map((action) => action.id),
        rehearsalEvidenceRefs: ["retrieval-fixture"] });
      const application = applyContextVersionRepairPolicy(rehearsal, { generatedAt: at(0), actorId: "ops",
        applicationEvidenceRefs: ["retrieval-fixture"] });
      const promotion = planContextRepairPolicyPromotion({ application, status: "promoted", reviewerId: "ops", capture: after });
      expect(promotion.ready).toBe(true);
      await contextRepairPolicies.save(promotion.createInput!);
      const originalFindLive = findLiveDescriptor?.value as ((query: unknown) => Promise<unknown>) | undefined;
      expect(typeof originalFindLive).toBe("function");
      let recallReadStartedAt = "";
      let recallReadEndedAt = "";
      const boundedRead = vi.fn(async (query: unknown) => {
        recallReadStartedAt = new Date().toISOString();
        vi.setSystemTime(Date.now() + 250);
        recallReadEndedAt = new Date().toISOString();
        if (outcome === "failed") throw new Error("PRIVATE-SEARCH-FAILURE");
        return originalFindLive!.call(memory, query);
      });
      Object.defineProperty(memory, findLiveKey, { value: boundedRead, configurable: true });
      const listed = vi.spyOn(memory, "list");
      const search = vi.spyOn(memory, "search");
      const trace = new InMemoryTraceSink();
      const app = createOmega({ providers: [host], agents: [agent], defaultAgent: agent.id, memory, trace,
        contextVersions, contextRepairPolicies, contextCapture: "off", memoryMaintenance: false }); // the sweep lists the store too; this test counts the bounded repair-policy recall read
      await app.run(QUERY, { sessionId: "session-retrieval" });
      expect(boundedRead).toHaveBeenCalledTimes(1);
      expect(boundedRead).toHaveBeenCalledWith(expect.objectContaining({
        ids: expect.arrayContaining([first.id, second.id])
      }));
      expect(listed).not.toHaveBeenCalled();
      expect(search).not.toHaveBeenCalled();
      const recorded = trace.events.find((entry) => entry.kind === "memory.recalled")!;
      expect(recorded.data).toMatchObject({ mode: "repair_policy", recallStartedAt: recallReadStartedAt, recallEndedAt: recallReadEndedAt });
      const exported = toOpenTelemetryGenAIExport(trace.events);
      const root = exported.spans.find((span) => span.name === "invoke_agent reader")!;
      const recall = exported.spans.find((span) => ownField(span.attributes, "gen_ai.operation.name") === "retrieval");
      expect(recall).toMatchObject({ parentSpanId: root.spanId, startTime: recallReadStartedAt, endTime: recallReadEndedAt,
        status: { code: outcome === "failed" ? "ERROR" : "OK" },
        attributes: { mode: "repair_policy", "omega.retrieval.query_count": 0,
          "omega.retrieval.document_count": outcome === "failed" ? 0 : 2 } });
      expect(Date.parse(recall!.endTime) - Date.parse(recall!.startTime)).toBe(250);
      expectNoContent(exported);
    } finally {
      if (findLiveDescriptor !== undefined) {
        Object.defineProperty(memory, findLiveKey, findLiveDescriptor);
      }
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("CONTROL never copies the reserved retrieval keys from arbitrary event data", () => {
    const raw = { "gen_ai.data_source.id": `PRIVATE-STORE ${"x".repeat(4096)}`, "omega.retrieval.query_count": QUERY,
      "omega.retrieval.document_count": "PRIVATE-QUERY" };
    const events = [
      event("run.started", 0, { agentId: "reader" }),
      event("memory.recalled", 1, { count: 2, ...raw }),
      event("memory.written", 2, { ...raw }),
      event("run.finished", 3, {})
    ];
    for (const spans of [toOpenTelemetryGenAISpans(events), toOpenTelemetryGenAIExport(events)]) {
      const text = JSON.stringify(spans);
      expect(text).not.toContain("PRIVATE-STORE");
      expect(text).not.toContain("PRIVATE-QUERY");
    }
    const legacy = toOpenTelemetryGenAISpans(events).find((span) => span.name === "memory.recalled")!;
    expect(legacy.attributes).toMatchObject({ count: 2 });
    for (const key of Object.keys(raw)) expect(Object.hasOwn(legacy.attributes, key)).toBe(false);
  });

  it("keeps legacy unmeasured recall events backward compatible", () => {
    const spans = toOpenTelemetryGenAISpans([
      event("run.started", 0, { agentId: "reader" }),
      event("memory.recalled", 1, { count: 2 }),
      event("run.finished", 2, {})
    ]);
    expect(spans.find((span) => span.name === "memory.recalled")).toMatchObject({
      startTime: at(1), endTime: at(1), attributes: { count: 2, "gen_ai.operation.name": "memory" }
    });
  });

  it("leaves memory-disabled agent runs without retrieval work", async () => {
    const { trace, output, search, host } = await runFixture({ memory: false });
    expect(output.content).toBe("answer");
    expect(search).not.toHaveBeenCalled();
    expect(host.calls).toBe(1);
    expect(trace.events.some((entry) => entry.kind === "memory.recalled")).toBe(false);
    const spans = toOpenTelemetryGenAIExport(trace.events).spans;
    expect(spans.some((span) => span.name === "invoke_agent reader")).toBe(true);
    expect(spans.some((span) => span.name === "chat scripted")).toBe(true);
    expect(spans.some((span) => ownField(span.attributes, "gen_ai.operation.name") === "retrieval")).toBe(false);
  });
});
