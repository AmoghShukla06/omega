import { describe, expect, it } from "vitest";
import { toOtelSpans } from "./otel-export.js";
import { runCostAttributes } from "./otel-genai-cost.js";
import { toOpenTelemetryGenAISpans, traceEventSpanId, traceRunSpanId } from "./otel-genai-spans.js";
import { closesToolCall, findModelCallEnd, indexCallEnds } from "./trace-call-lifecycle.js";
import type { JsonObject, TraceEvent } from "./types.js";

const TRACE = "trace_call_pairing";
const CALL_KINDS = new Set<TraceEvent["kind"]>([
  "model.requested",
  "tool.started",
  "retriever.started",
]);
// The events a run's root span and its trace parent come from.
const ROOT_KINDS = new Set<TraceEvent["kind"]>([
  "run.started",
  "workflow.started",
  "eval.suite.started",
]);
// A listed price, so the run roots carry a cost the run's model calls add up to.
const PRICED = "openai:gpt-4.1";
const USAGE = { inputTokens: 1_000, outputTokens: 250, totalTokens: 1_250 };

function at(ms: number): string {
  return new Date(Date.UTC(2026, 5, 14) + ms).toISOString();
}

function evt(
  id: string,
  runId: string,
  kind: TraceEvent["kind"],
  ms: number,
  data: JsonObject = {},
): TraceEvent {
  return { id, traceId: TRACE, runId, kind, timestamp: at(ms), data };
}

/** An event with no `data`, as a malformed import can carry. */
function withoutData(id: string, runId: string, kind: TraceEvent["kind"], ms: number): TraceEvent {
  return { ...evt(id, runId, kind, ms), data: undefined as unknown as JsonObject };
}

function sortedLikeTheMapping(events: readonly TraceEvent[]): TraceEvent[] {
  return [...events].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

/** Each call's end by a scan over every sorted event: the pairing rule with no index. */
function scannedEnd(started: TraceEvent, sorted: readonly TraceEvent[]): TraceEvent | undefined {
  if (started.kind === "model.requested") return findModelCallEnd(started, sorted);
  if (started.kind === "tool.started")
    return sorted.find((event) => closesToolCall(started, event));
  return sorted.find(
    (event) =>
      event.runId === started.runId &&
      (event.kind === "retriever.finished" || event.kind === "retriever.failed") &&
      event.data.startedEventId === started.id,
  );
}

function scannedStatus(started: TraceEvent, end: TraceEvent | undefined): string {
  if (end === undefined) return "UNSET";
  if (started.kind === "model.requested") return end.kind === "model.responded" ? "OK" : "ERROR";
  if (started.kind === "tool.started")
    return end.kind !== "tool.finished" || end.data.ok === false ? "ERROR" : "OK";
  return end.kind === "retriever.failed" ? "ERROR" : "OK";
}

/** Root spans in first-seen run order, then one span per call start in sorted order. */
function expectSameSpans(events: readonly TraceEvent[]): void {
  const sorted = sortedLikeTheMapping(events);
  const runs = [...new Set(sorted.map((event) => event.runId))].filter((runId) =>
    sorted.some((event) => event.runId === runId && event.kind === "run.started"),
  );
  const starts = sorted.filter((event) => CALL_KINDS.has(event.kind));
  const spans = toOpenTelemetryGenAISpans(events);

  expect(spans.map((span) => span.spanId)).toEqual([
    ...runs.map(traceRunSpanId),
    ...starts.map(traceEventSpanId),
  ]);
  expect(toOtelSpans(events).map((span) => span.spanId)).toEqual(spans.map((span) => span.spanId));

  runs.forEach((runId, index) => {
    const runEvents = sorted.filter((event) => event.runId === runId);
    expect(spans[index]!.events?.map((entry) => [entry.name, entry.timestamp])).toEqual(
      runEvents.map((event) => [`omega.${event.kind}`, event.timestamp]),
    );
  });

  starts.forEach((started, index) => {
    const span = spans[runs.length + index]!;
    const end = scannedEnd(started, sorted);
    expect(span.attributes["omega.run.id"]).toBe(started.runId);
    expect([span.startTime, span.endTime, span.status.code]).toEqual([
      started.timestamp,
      end?.timestamp ?? started.timestamp,
      scannedStatus(started, end),
    ]);
    if (started.kind === "tool.started") {
      expect(span.events?.map((entry) => [entry.name, entry.timestamp])).toEqual([
        ["omega.tool.started", started.timestamp],
        ...(end === undefined ? [] : [[`omega.${end.kind}`, end.timestamp]]),
      ]);
    }
  });
}

/**
 * Whole spans, not only their times: each root's timeline and cost, and each call span (attributes,
 * events, parent, trace state, OTLP encoding) equal to the span the mapping gives that call when its
 * end by the full scans is the only candidate in the batch, beside its run's root events.
 */
function expectWholeSpansAsScanned(events: readonly TraceEvent[]): void {
  const sorted = sortedLikeTheMapping(events);
  const runs = [...new Set(sorted.map((event) => event.runId))].filter((runId) =>
    sorted.some((event) => event.runId === runId && event.kind === "run.started"),
  );
  const starts = sorted.filter((event) => CALL_KINDS.has(event.kind));
  const spans = toOpenTelemetryGenAISpans(events);
  const encoded = toOtelSpans(events);

  runs.forEach((runId, index) => {
    const runEvents = sorted.filter((event) => event.runId === runId);
    expect(spans[index]!.events).toEqual(
      runEvents.map((event) => ({
        name: `omega.${event.kind}`,
        timestamp: event.timestamp,
        attributes: event.data,
      })),
    );
    expect(spans[index]!.attributes).toMatchObject(runCostAttributes(runEvents));
  });

  starts.forEach((started, index) => {
    const end = scannedEnd(started, sorted);
    const alone = sorted.filter(
      (event) =>
        event === started ||
        event === end ||
        (event.runId === started.runId && ROOT_KINDS.has(event.kind)),
    );
    const spanId = traceEventSpanId(started);
    const pairedAlone = toOpenTelemetryGenAISpans(alone).find((span) => span.spanId === spanId);
    expect(pairedAlone).toBeDefined();
    expect(spans[runs.length + index]).toEqual(pairedAlone);
    expect(encoded[runs.length + index]).toEqual(
      toOtelSpans(alone).find((span) => span.spanId === spanId),
    );
  });
}

/** Two interleaved runs, listed out of order; a10 shares a9's timestamp and is listed before it. */
function smallTrace(): TraceEvent[] {
  const a = "run_a",
    b = "run_b";
  return [
    evt("b6", b, "model.responded", 75, { turn: 0, usage: USAGE, responseId: "resp_b1" }),
    evt("a12", a, "retriever.finished", 110, { startedEventId: "a11", resultCount: 2 }),
    evt("a0", a, "run.started", 0, {
      agentId: "agent_a",
      sessionId: "session_a",
      traceParent: { spanId: "00f067aa0ba902b7", traceState: "vendor=a" },
    }),
    evt("a8", a, "tool.finished", 80, { name: "search", callId: "c1", ok: false }),
    evt("b3", b, "tool.started", 45, { name: "search", callId: "c1" }),
    evt("a2", a, "model.stream.failed", 20, { turn: 0 }),
    evt("a10", a, "tool.finished", 90, { name: "lookup", callId: "c9", ok: true }),
    evt("a9", a, "tool.started", 90, { name: "lookup" }),
    evt("b0", b, "run.started", 5, { agentId: "agent_b" }),
    evt("a16", a, "run.failed", 130, { error: "boom" }),
    evt("a1", a, "model.requested", 10, { model: "m", turn: 0, providerId: PRICED }),
    evt("b12", b, "tool.finished", 89, { name: "fetch", ok: false }),
    evt("a5", a, "tool.started", 50, {
      name: "search",
      callId: "c1",
      annotations: { readOnly: true, provenance: { kind: "mcp", source: "docs" } },
    }),
    evt("b2", b, "tool.finished", 35, { name: "search", callId: "c1", ok: true }),
    evt("a14", a, "retriever.started", 125, {}),
    evt("a3", a, "model.stream.retracted", 30, { turn: 0 }),
    evt("b9", b, "tool.finished", 86, { name: "fetch", callId: "c5", ok: false }),
    evt("a7", a, "tool.finished", 70, { name: "search", callId: "c2", ok: true }),
    evt("b1", b, "model.requested", 15, { turn: 0, providerId: PRICED }),
    evt("a13", a, "tool.started", 120, { name: "slow", callId: "c3" }),
    evt("b8", b, "tool.finished", 85, { name: "fetch", ok: true }),
    evt("a4", a, "model.responded", 40, { turn: 0, usage: USAGE, responseId: "resp_a1" }),
    evt("b5", b, "model.requested", 65, { turn: 1 }),
    evt("a11", a, "retriever.started", 100, { retriever: "docs" }),
    evt("b7", b, "tool.started", 80, { name: "fetch", callId: "c5" }),
    evt("a6", a, "tool.started", 60, { name: "search", callId: "c2" }),
    evt("b4", b, "tool.finished", 55, { name: "search", callId: "c1", ok: true }),
    evt("a15", a, "retriever.failed", 126, { startedEventId: "a14" }),
    evt("b11", b, "tool.finished", 88, { name: "fetch", callId: "c6", ok: true }),
    evt("b10", b, "tool.started", 87, { name: "fetch", callId: "c6" }),
  ];
}

/** Deterministic shuffle (LCG), so the large trace is not given in order. */
function shuffled<T>(items: readonly T[]): T[] {
  const out = [...items];
  let seed = 0x5eed;
  for (let index = out.length - 1; index > 0; index -= 1) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    const swap = seed % (index + 1);
    [out[index], out[swap]] = [out[swap]!, out[index]!];
  }
  return out;
}

/** Two interleaved runs with many turns: stream deltas, retried streams, parallel tools, retrievers. */
function largeTrace(): TraceEvent[] {
  const events: TraceEvent[] = [];
  ["run_x", "run_y"].forEach((runId, runIndex) => {
    // Unique timestamps: run_x on even milliseconds, run_y on odd ones.
    let ms = runIndex;
    const add = (id: string, kind: TraceEvent["kind"], data: JsonObject = {}) => {
      ms += 2;
      events.push(evt(`${runId}_${id}`, runId, kind, ms, data));
    };
    add("start", "run.started", { agentId: runId });
    for (let turn = 0; turn < 200; turn += 1) {
      add(`req${turn}`, "model.requested", { model: "m", turn, providerId: PRICED });
      for (let delta = 0; delta < 10; delta += 1)
        add(`d${turn}_${delta}`, "model.stream.delta", { turn });
      if (turn % 7 === 3) {
        add(`fail${turn}`, "model.stream.failed", { turn });
        if (turn % 2 === 1) add(`retract${turn}`, "model.stream.retracted", { turn });
      }
      if (turn % 11 !== 5) add(`resp${turn}`, "model.responded", { turn, usage: USAGE });
      add(`ta${turn}`, "tool.started", { name: "search", callId: `${runId}_a${turn}` });
      add(`tb${turn}`, "tool.started", { name: "search", callId: `${runId}_b${turn}` });
      add(`fb${turn}`, "tool.finished", { name: "search", callId: `${runId}_b${turn}`, ok: true });
      add(`fa${turn}`, "tool.finished", {
        name: "search",
        callId: `${runId}_a${turn}`,
        ok: turn % 5 !== 0,
      });
      if (turn % 13 === 0) {
        add(`tl${turn}`, "tool.started", { name: "legacy" });
        add(`fl${turn}`, "tool.finished", {
          name: "legacy",
          callId: `${runId}_l${turn}`,
          ok: true,
        });
      }
      if (turn % 9 === 0) {
        add(`rs${turn}`, "retriever.started", { retriever: "docs" });
        add(`re${turn}`, turn % 2 === 0 ? "retriever.finished" : "retriever.failed", {
          startedEventId: `${runId}_rs${turn}`,
        });
      }
    }
    add("hang", "tool.started", { name: "hang", callId: `${runId}_hang` });
    add("end", runIndex === 0 ? "run.finished" : "run.failed", {});
  });
  return shuffled(events);
}

/** A retriever end whose `startedEventId` counts its reads. */
function countedRetrieverEnd(
  id: string,
  runId: string,
  ms: number,
  startedEventId: string,
  reads: { count: number },
): TraceEvent {
  const event = evt(id, runId, "retriever.finished", ms);
  Object.defineProperty(event.data, "startedEventId", {
    enumerable: true,
    get() {
      reads.count += 1;
      return startedEventId;
    },
  });
  return event;
}

describe("GenAI span call pairing", () => {
  it("pairs each call of a small two-run trace with its end, in sorted order", () => {
    const spans = toOpenTelemetryGenAISpans(smallTrace());
    expect(
      spans.map((span) => [span.name, span.startTime, span.endTime, span.status.code]),
    ).toEqual([
      ["invoke_agent agent_a", at(0), at(130), "ERROR"],
      ["invoke_agent agent_b", at(5), at(89), "UNSET"],
      // Failed, then retracted, then answered: the answer ends the call.
      ["chat m", at(10), at(40), "OK"],
      ["chat model", at(15), at(75), "OK"],
      // c1 finished in run_a and earlier in run_b: only run_b's later finish counts.
      ["execute_tool search", at(45), at(55), "OK"],
      ["execute_tool search", at(50), at(80), "ERROR"],
      ["execute_tool search", at(60), at(70), "OK"],
      ["chat model", at(65), at(65), "UNSET"],
      // A finish with no call id and the same name comes first, so it ends the call.
      ["execute_tool fetch", at(80), at(85), "OK"],
      ["execute_tool fetch", at(87), at(88), "OK"],
      // Its finish has the same timestamp and sorts before it.
      ["execute_tool lookup", at(90), at(90), "OK"],
      ["retrieval docs", at(100), at(110), "OK"],
      // Ended by run.failed.
      ["execute_tool slow", at(120), at(130), "ERROR"],
      ["retrieval retriever", at(125), at(126), "ERROR"],
    ]);
    expect(
      spans.find((span) => span.name === "execute_tool lookup")?.events?.map((entry) => entry.name),
    ).toEqual(["omega.tool.started", "omega.tool.finished"]);
    expect(
      spans.find((span) => span.name === "execute_tool slow")?.events?.map((entry) => entry.name),
    ).toEqual(["omega.tool.started", "omega.run.failed"]);
    // The enriched fields reach the output, so the whole-span comparison below has them to compare.
    expect(spans[0]).toMatchObject({
      parentSpanId: "00f067aa0ba902b7",
      traceState: "vendor=a",
      attributes: { "gen_ai.conversation.id": "session_a" },
    });
    expect(spans[0]!.attributes["omega.usage.cost_usd"]).toBeGreaterThan(0);
    expect(spans[1]!.attributes["omega.usage.cost_usd"]).toBeGreaterThan(0);
    expectSameSpans(smallTrace());
    expectWholeSpansAsScanned(smallTrace());
  });

  it("matches the full scans for every call of a trace with thousands of events", () => {
    const events = largeTrace();
    expect(events.length).toBeGreaterThan(5000);
    expectSameSpans(events);
    expectWholeSpansAsScanned(events);
  });

  it("indexes the same end event the scans find", () => {
    for (const events of [smallTrace(), largeTrace()]) {
      const sorted = sortedLikeTheMapping(events);
      const index = indexCallEnds(sorted);
      for (const started of sorted) {
        if (started.kind === "model.requested")
          expect(index.modelCallEnd(started)).toBe(findModelCallEnd(started, sorted));
        if (started.kind === "tool.started") {
          expect(index.toolCallEnd(started)).toBe(
            sorted.find((event) => closesToolCall(started, event)),
          );
        }
      }
      // The run roots' cost reads each run's own index; the scans over the run's events agree.
      for (const runId of new Set(sorted.map((event) => event.runId))) {
        const runEvents = sorted.filter((event) => event.runId === runId);
        const runIndex = indexCallEnds(runEvents);
        for (const started of runEvents) {
          if (started.kind === "model.requested")
            expect(runIndex.modelCallEnd(started)).toBe(findModelCallEnd(started, runEvents));
        }
        expect(runCostAttributes(runEvents, runIndex.modelCallEnd)).toEqual(
          runCostAttributes(runEvents),
        );
      }
    }
  });

  it("finds the same end for an event listed twice and for one the index never saw", () => {
    const request = evt("q0", "run_q", "model.requested", 10, { model: "m", turn: 0 });
    const answer = evt("q1", "run_q", "model.responded", 20, { turn: 0 });
    const tool = evt("q2", "run_q", "tool.started", 30, { name: "t", callId: "k" });
    const done = evt("q3", "run_q", "tool.finished", 40, { name: "t", callId: "k", ok: true });
    const sorted = [request, answer, request, tool, done, done];
    const index = indexCallEnds(sorted);
    expect(index.modelCallEnd(request)).toBe(findModelCallEnd(request, sorted));
    expect(index.toolCallEnd(tool)).toBe(sorted.find((event) => closesToolCall(tool, event)));
    const unseen = evt("q9", "run_q", "model.requested", 15, { model: "m", turn: 0 });
    expect(index.modelCallEnd(unseen)).toBe(findModelCallEnd(unseen, sorted));
  });

  it("stops at a tool call's first end, without reading the events after it", () => {
    const started = evt("m0", "run_m", "tool.started", 10, { name: "t", callId: "s" });
    const ended = evt("m1", "run_m", "tool.finished", 20, { name: "t", callId: "s", ok: true });
    // No run.started, so no root timeline reads this event's data either.
    const events = [started, ended, withoutData("m2", "run_m", "tool.finished", 30)];
    const sorted = sortedLikeTheMapping(events);
    expect(sorted.find((event) => closesToolCall(started, event))).toBe(ended);
    expect(indexCallEnds(sorted).toolCallEnd(started)).toBe(ended);
    expect(
      toOpenTelemetryGenAISpans(events).map((span) => [span.name, span.endTime, span.status.code]),
    ).toEqual([["execute_tool t", at(20), "OK"]]);
  });

  it("throws on a tool.finished without data exactly where the scan throws", () => {
    // A finish with another call id is skipped by the index; the scan reads it without throwing.
    const other = evt("n1", "run_n", "tool.finished", 15, { name: "u", callId: "other", ok: true });
    const bare = withoutData("n2", "run_n", "tool.finished", 20);
    const ended = evt("n3", "run_n", "tool.finished", 30, { name: "t", callId: "s", ok: true });
    for (const started of [
      evt("n0", "run_n", "tool.started", 10, { name: "t", callId: "s" }),
      evt("n4", "run_n", "tool.started", 12, { name: "t" }),
    ]) {
      const sorted = sortedLikeTheMapping([started, other, bare, ended]);
      expect(() => sorted.find((event) => closesToolCall(started, event))).toThrow(TypeError);
      expect(() => indexCallEnds(sorted).toolCallEnd(started)).toThrow(TypeError);
      expect(() => toOpenTelemetryGenAISpans(sorted)).toThrow(TypeError);
    }
    // In another run, or after a terminal that ends the call first, the scan never reads it: neither throws.
    const late = evt("p0", "run_p", "tool.started", 10, { name: "t", callId: "s" });
    const terminal = evt("p1", "run_p", "run.failed", 15, { error: "stop" });
    const sorted = sortedLikeTheMapping([
      late,
      terminal,
      bare,
      withoutData("p2", "run_p", "tool.finished", 25),
    ]);
    expect(sorted.find((event) => closesToolCall(late, event))).toBe(terminal);
    expect(indexCallEnds(sorted).toolCallEnd(late)).toBe(terminal);
  });

  it("reads a retriever end's data only where the scan reads it", () => {
    const started = evt("r0", "run_r", "retriever.started", 10, { retriever: "docs" });
    const ended = evt("r2", "run_r", "retriever.finished", 20, { startedEventId: "r0" });
    // Another run's end without data: the scan never reads it.
    expect(
      toOpenTelemetryGenAISpans([
        started,
        withoutData("o1", "run_o", "retriever.finished", 15),
        ended,
      ]).map((span) => [span.name, span.endTime, span.status.code]),
    ).toEqual([["retrieval docs", at(20), "OK"]]);
    // This run's, before the end: the scan reads its data and throws, and the mapping still does.
    expect(() =>
      toOpenTelemetryGenAISpans([
        started,
        withoutData("r1", "run_r", "retriever.finished", 15),
        ended,
      ]),
    ).toThrow(TypeError);
  });

  it("reads no retriever end of a run it is not asked about, and pairs the same ends after other lookups", () => {
    const reads = { count: 0 };
    // No retriever step anywhere: nothing reads the stray end in run_o.
    const stray = countedRetrieverEnd("o1", "run_o", 15, "nothing", reads);
    const calls = [
      evt("c0", "run_c", "model.requested", 1, { model: "m", turn: 0 }),
      evt("c1", "run_c", "model.responded", 2, { turn: 0 }),
      evt("c2", "run_c", "tool.started", 3, { name: "t", callId: "x" }),
      evt("c3", "run_c", "tool.finished", 4, { name: "t", callId: "x", ok: true }),
    ];
    expect(toOpenTelemetryGenAISpans([...calls, stray]).map((span) => span.name)).toEqual([
      "chat m",
      "execute_tool t",
    ]);
    expect(reads.count).toBe(0);
    // Retriever steps in run_r, looked up after the model and tool calls: run_o's end is still not read.
    const steps = [
      evt("r0", "run_r", "retriever.started", 10, { retriever: "docs" }),
      evt("r1", "run_r", "retriever.started", 11, { retriever: "web" }),
      evt("r2", "run_r", "retriever.failed", 12, { startedEventId: "r1" }),
      evt("r3", "run_r", "retriever.finished", 13, { startedEventId: "r0" }),
      evt("r4", "run_r", "retriever.finished", 14, { startedEventId: "r0" }),
    ];
    const events = [...calls, stray, ...steps];
    expect(
      toOpenTelemetryGenAISpans(events).map((span) => [span.name, span.endTime, span.status.code]),
    ).toEqual([
      ["chat m", at(2), "OK"],
      ["execute_tool t", at(4), "OK"],
      ["retrieval docs", at(13), "OK"],
      ["retrieval web", at(12), "ERROR"],
    ]);
    expect(reads.count).toBe(0);
    expectSameSpans(events);
  });
});
