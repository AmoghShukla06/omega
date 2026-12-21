import { describe, expect, it } from "vitest";
import { OtelEgressSink, type OtelEgressStats } from "./otel-egress.js";
import type { TraceEvent } from "./types.js";

// `exported` counts spans while `recorded`/`dropped` count events, so loss could not be read
// from stats(). `exportedEvents` and `droppedEvents` share the unit of `recorded`.

interface WireSpan { readonly traceId: string; readonly spanId: string; readonly parentSpanId?: string }

function collector(status = 200): { fetch: typeof globalThis.fetch; spans: WireSpan[] } {
  const spans: WireSpan[] = [];
  const fetch = (async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      resourceSpans?: Array<{ scopeSpans?: Array<{ spans?: WireSpan[] }> }>;
    };
    if (status === 200) {
      for (const rs of body.resourceSpans ?? []) for (const ss of rs.scopeSpans ?? []) spans.push(...(ss.spans ?? []));
    }
    return new Response("{}", { status });
  }) as typeof globalThis.fetch;
  return { fetch, spans };
}

const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
const ts = (offset: number): string => new Date(baseMs + offset).toISOString();

/** One run with one model call and one tool call: 6 events, 3 spans. */
function runEvents(i: number): { open: TraceEvent[]; close: TraceEvent[] } {
  const traceId = `trace-units-${i}`;
  const runId = `run-units-${i}`;
  const e = (n: number, kind: TraceEvent["kind"], data: Record<string, unknown>): TraceEvent =>
    ({ id: `u${n}_${i}`, traceId, runId, kind, timestamp: ts(n), data } as TraceEvent);
  return {
    open: [
      e(0, "run.started", { agentId: "a" }),
      e(1, "model.requested", { model: "m" }),
      e(2, "model.responded", { model: "m" }),
      e(3, "tool.started", { tool: "add" })
    ],
    close: [e(4, "tool.finished", { tool: "add" }), e(5, "run.finished", {})]
  };
}

function driveConcurrent(sink: OtelEgressSink, n: number): void {
  const runs = Array.from({ length: n }, (_, i) => runEvents(i));
  for (const run of runs) for (const event of run.open) sink.record(event);
  for (const run of runs) for (const event of run.close) sink.record(event);
}

/** Every recorded event is exported, dropped (queue_full / post_failed / closed) or still queued. */
function accounted(stats: OtelEgressStats): number {
  return stats.exportedEvents + stats.droppedEvents.queue_full + stats.droppedEvents.post_failed +
    stats.droppedEvents.closed + stats.queued;
}

function orphans(spans: readonly WireSpan[]): WireSpan[] {
  const ids = new Set(spans.map((span) => span.spanId));
  return spans.filter((span) => span.parentSpanId !== undefined && span.parentSpanId !== "" && !ids.has(span.parentSpanId));
}

describe("OtelEgressSink stats report export and loss in one unit", () => {
  it("default queue: 1,000 concurrent runs export every event and every span, with no orphans", async () => {
    const { fetch, spans } = collector();
    const sink = new OtelEgressSink({ flushOnExit: false, endpoint: "http://collector.test:4318", fetch });
    driveConcurrent(sink, 1_000);
    await sink.flush();
    const stats = sink.stats();
    expect(stats.recorded).toBe(6_000);
    expect(stats.exportedEvents).toBe(6_000);
    expect(stats.droppedEvents).toEqual({ queue_full: 0, post_failed: 0, sampled_out: 0, kind_excluded: 0, closed: 0 });
    expect(stats.exported).toBe(3_000);
    expect(spans).toHaveLength(3_000);
    expect(orphans(spans)).toHaveLength(0);
    sink.close();
  });

  it("past the queue bound: shed traces are counted exactly in events and nothing exported is an orphan", async () => {
    const { fetch, spans } = collector();
    const sink = new OtelEgressSink({ flushOnExit: false, endpoint: "http://collector.test:4318", fetch, maxQueue: 50 });
    const warn = console.warn;
    console.warn = () => {};
    try {
      driveConcurrent(sink, 40); // 160 open events against a 50-event bound
      await sink.flush();
    } finally {
      console.warn = warn;
    }
    const stats = sink.stats();
    expect(stats.droppedEvents.queue_full).toBeGreaterThan(0);
    expect(stats.droppedEvents.queue_full).toBe(stats.dropped.queue_full);
    expect(stats.queued).toBe(0);
    expect(accounted(stats)).toBe(stats.recorded);
    expect(stats.recorded - stats.exportedEvents).toBe(stats.droppedEvents.queue_full);
    // Every delivered trace is whole: 3 spans per exported run (6 events), and no orphan parents.
    expect(stats.exportedEvents % 6).toBe(0);
    expect(spans).toHaveLength((stats.exportedEvents / 6) * 3);
    expect(orphans(spans)).toHaveLength(0);
    sink.close();
  });

  it("a failing collector: post_failed counts events in droppedEvents and spans in dropped", async () => {
    const { fetch } = collector(503);
    const sink = new OtelEgressSink({
      flushOnExit: false,
      endpoint: "http://collector.test:4318",
      fetch,
      retry: { maxAttempts: 1, backoffMs: 0, retryOn: "any" }
    });
    driveConcurrent(sink, 5);
    await sink.flush();
    const stats = sink.stats();
    expect(stats.recorded).toBe(30);
    expect(stats.exportedEvents).toBe(0);
    expect(stats.exported).toBe(0);
    expect(stats.droppedEvents.post_failed).toBe(30);
    expect(stats.dropped.post_failed).toBe(15);
    expect(accounted(stats)).toBe(stats.recorded);
    sink.close();
  });
});
