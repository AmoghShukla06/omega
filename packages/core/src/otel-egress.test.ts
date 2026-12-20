/**
 * OTLP egress regression — the four invariants, and the two rules that keep an observability feature
 * from becoming a data-exfiltration feature.
 *
 * The invariants are inherited from the managed observation spine and are not negotiable: never throw
 * into a drive, stay bounded, count every drop, never make the drive wait. The PII rules are the ones
 * a security reviewer asks about first — the collector auth header must never appear in a payload,
 * and the sink must not be reachable by a path that skips redaction.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_OTEL_EXCLUDED_KINDS,
  DEFAULT_OTEL_SERVICE_NAME,
  OTEL_SPAN_ATTRIBUTE_ALLOWLIST,
  OtelEgressSink,
  parseOtlpHeaders,
  resolveOtelEgressFromEnv,
  resolveTracesUrl,
  traceIsSampled
} from "./otel-egress.js";
import { OTEL_SESSION_ALIAS_KEYS } from "./otel-attribute-allowlist.js";
import { resolveDefaultTraceSinkDetail, teeWithDefaultTraceEgress } from "./default-trace-sink.js";
import { InMemoryTraceSink, toOpenTelemetryGenAIExport } from "./tracing.js";
import type { OtlpSpan } from "./otel-export.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { defineTool, ToolRegistry } from "./tools.js";
import type { TraceEvent } from "./types.js";

let seq = 0;

/**
 * A trace event that actually maps to an OTLP span. `run.started` alone does not: the mapping pairs
 * started/finished for runs and tools, and emits a point span for the memory/agent/eval families.
 * `memory.recalled` is used as the default because it is the one kind the recall observer adds an emitter for,
 * and it maps to a single point span with no pairing.
 */
function event(overrides: Partial<TraceEvent> = {}): TraceEvent {
  seq += 1;
  return {
    id: `evt_${String(seq)}`,
    traceId: "trace-1",
    runId: "run-1",
    kind: "memory.recalled",
    timestamp: new Date(Date.UTC(2026, 8, 2, 0, 0, seq)).toISOString(),
    data: {},
    ...overrides
  } as TraceEvent;
}

function okFetch(): { fetch: typeof globalThis.fetch; bodies: string[] } {
  const bodies: string[] = [];
  const fetch = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
    bodies.push(String(init?.body ?? ""));
    return { ok: true, status: 200 } as Response;
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, bodies };
}

describe("endpoint and header parsing", () => {
  it("appends the standard traces path only when the operator did not already give one", () => {
    expect(resolveTracesUrl("http://collector:4318")).toBe("http://collector:4318/v1/traces");
    expect(resolveTracesUrl("http://collector:4318/")).toBe("http://collector:4318/v1/traces");
    expect(resolveTracesUrl("http://collector:4318/v1/traces")).toBe("http://collector:4318/v1/traces");
  });

  it("parses OTel's key=value header form and ignores malformed pairs", () => {
    expect(parseOtlpHeaders("authorization=Bearer abc,x-tenant=t1")).toEqual({
      authorization: "Bearer abc",
      "x-tenant": "t1"
    });
    expect(parseOtlpHeaders(undefined)).toEqual({});
    expect(parseOtlpHeaders("=novalue,alsobad")).toEqual({});
  });

  it("percent-decodes keys and values, as the OpenTelemetry environment spec encodes them (W-040)", () => {
    // OTEL_EXPORTER_OTLP_HEADERS carries W3C-baggage-style pairs: a space in a value arrives as %20.
    // Sending the literal `Basic%20abc` fails authentication at the collector.
    expect(parseOtlpHeaders("Authorization=Basic%20abc,x-k=v")).toEqual({ Authorization: "Basic abc", "x-k": "v" });
    expect(parseOtlpHeaders("x%2Dtenant=a%3Db%2Cc")).toEqual({ "x-tenant": "a=b,c" });
    // A value that is not valid percent-encoding is kept exactly as written rather than dropped.
    expect(parseOtlpHeaders("x-quota=100%,x-ok=1")).toEqual({ "x-quota": "100%", "x-ok": "1" });
  });
});

describe("head sampling is per trace, not per span", () => {
  it("decides identically for every span of one trace, so a sampled trace is complete", () => {
    for (const ratio of [0.1, 0.35, 0.9]) {
      const first = traceIsSampled("trace-abc", ratio);
      for (let i = 0; i < 50; i += 1) {
        expect(traceIsSampled("trace-abc", ratio)).toBe(first);
      }
    }
  });

  it("keeps everything at 1 and nothing at 0", () => {
    expect(traceIsSampled("any", 1)).toBe(true);
    expect(traceIsSampled("any", 0)).toBe(false);
  });
});

describe("invariant 1 — a drive never fails because telemetry failed", () => {
  it("swallows a fetch that throws, and counts the loss", async () => {
    const sink = new OtelEgressSink({
      flushOnExit: false,
      endpoint: "http://collector:4318",
      batchSize: 1,
      fetch: (async () => {
        throw new Error("collector unreachable");
      }) as unknown as typeof globalThis.fetch
    });
    expect(() => sink.record(event())).not.toThrow();
    await sink.flush();
    const stats = sink.stats();
    expect(stats.dropped.post_failed).toBeGreaterThan(0);
    expect(stats.failedPosts).toBe(2); // one attempt, one retry, then drop
    sink.close();
  });

  it("retries exactly once on a non-ok response and then drops rather than looping", async () => {
    let calls = 0;
    const sink = new OtelEgressSink({
      flushOnExit: false,
      endpoint: "http://collector:4318",
      batchSize: 1,
      fetch: (async () => {
        calls += 1;
        return { ok: false, status: 503 } as Response;
      }) as unknown as typeof globalThis.fetch
    });
    sink.record(event());
    await sink.flush();
    expect(calls).toBe(2);
    expect(sink.stats().exported).toBe(0);
    sink.close();
  });
});

describe("invariant 2 and 3 — bounded, and every drop is counted", () => {
  it("evicts the OLDEST TRACE whole past the ceiling, and counts every event it cost", () => {
    const sink = new OtelEgressSink({
      flushOnExit: false,
      endpoint: "http://collector:4318",
      maxQueue: 10,
      flushIntervalMs: 1_000_000,
      fetch: okFetch().fetch
    });
    // Twenty traces of one event each. Eviction is per TRACE, because half a trace cannot pair its
    // spans and shipping it would be worse than shipping nothing.
    for (let i = 0; i < 20; i += 1) sink.record(event({ traceId: `trace-${String(i)}` }));
    const stats = sink.stats();
    expect(stats.queued).toBe(10);
    expect(stats.dropped.queue_full).toBe(10);
    expect(stats.recorded).toBe(20);
    sink.close();
  });

  it("delivers a trace the moment it completes, so a finished run does not wait on a timer", async () => {
    const { fetch, bodies } = okFetch();
    const sink = new OtelEgressSink({
      flushOnExit: false,
      endpoint: "http://collector:4318",
      flushIntervalMs: 1_000_000,
      fetch
    });
    sink.record(event({ traceId: "trace-live", kind: "run.started", data: { agentId: "a" } }));
    expect(bodies).toHaveLength(0);
    sink.record(event({ traceId: "trace-live", kind: "run.finished", data: {} }));
    await sink.flush();
    expect(bodies).toHaveLength(1);
    sink.close();
  });

  it("keeps a run's started/finished pair in ONE post, so its span carries a real duration", async () => {
    const { fetch, bodies } = okFetch();
    const sink = new OtelEgressSink({
      flushOnExit: false,
      endpoint: "http://collector:4318",
      flushIntervalMs: 1_000_000,
      fetch
    });
    // A tool call whose start and finish are 250 ms apart. Under a size-triggered batch these landed
    // in different POSTs and the span came out with endTime === startTime.
    sink.record({
      id: "evt_a", traceId: "trace-pair", runId: "run-pair", kind: "tool.started",
      timestamp: "2026-09-02T00:00:00.000Z", data: { name: "search_docs", callId: "c1" }
    } as TraceEvent);
    sink.record({
      id: "evt_b", traceId: "trace-pair", runId: "run-pair", kind: "tool.finished",
      timestamp: "2026-09-02T00:00:00.250Z", data: { name: "search_docs", callId: "c1", ok: true }
    } as TraceEvent);
    sink.record({
      id: "evt_c", traceId: "trace-pair", runId: "run-pair", kind: "run.finished",
      timestamp: "2026-09-02T00:00:00.300Z", data: {}
    } as TraceEvent);
    await sink.flush();

    expect(bodies).toHaveLength(1);
    const spans = JSON.parse(bodies[0]!).resourceSpans[0].scopeSpans[0].spans;
    const tool = spans.find((s: { name: string }) => s.name.startsWith("execute_tool"));
    expect(tool).toBeDefined();
    expect(BigInt(tool.endTimeUnixNano) - BigInt(tool.startTimeUnixNano)).toBe(250_000_000n);
    sink.close();
  });

  it("an awaited flush() delivers traces that completed while an earlier delivery was still posting (W-041)", async () => {
    // A collector that holds every POST until the test releases it, so the overlap is deterministic.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const posts: string[] = [];
    const fetch = (async (_url: unknown, init?: { body?: unknown }) => {
      await gate;
      posts.push(String(init?.body ?? ""));
      return { ok: true, status: 200 } as Response;
    }) as unknown as typeof globalThis.fetch;
    const sink = new OtelEgressSink({ flushOnExit: false, endpoint: "http://collector:4318", flushIntervalMs: 1_000_000, fetch });

    sink.record(event({ traceId: "trace-A", runId: "run-A", kind: "run.started", data: { agentId: "a" } }));
    sink.record(event({ traceId: "trace-A", runId: "run-A", kind: "run.finished", data: { agentId: "a" } }));
    // Trace A's POST is now in flight. Trace B completes while it is.
    sink.record(event({ traceId: "trace-B", runId: "run-B", kind: "run.started", data: { agentId: "b" } }));
    sink.record(event({ traceId: "trace-B", runId: "run-B", kind: "run.finished", data: { agentId: "b" } }));
    // And trace C is still running, so no terminal event ships it: only flush() can.
    sink.record(event({ traceId: "trace-C", runId: "run-C", kind: "run.started", data: { agentId: "c" } }));

    const flushed = sink.flush();
    release();
    await flushed;

    expect(posts).toHaveLength(3);
    expect(sink.stats().queued).toBe(0);
    sink.close();
  });

  it("a terminal event ships only its own trace, so an interleaved run is still posted whole (W-041)", async () => {
    const { fetch, bodies } = okFetch();
    const sink = new OtelEgressSink({ flushOnExit: false, endpoint: "http://collector:4318", flushIntervalMs: 1_000_000, fetch });
    const at = (ms: number): string => new Date(Date.UTC(2026, 8, 2, 0, 0, 0, ms)).toISOString();
    const record = (traceId: string, kind: string, ms: number, data: Record<string, unknown>): void => {
      sink.record({ id: `evt_${traceId}_${String(ms)}`, traceId, runId: `run_${traceId}`, kind, timestamp: at(ms), data } as TraceEvent);
    };

    record("trace_A", "run.started", 0, { agentId: "a" });
    record("trace_B", "run.started", 10, { agentId: "b" });
    record("trace_B", "model.requested", 20, { model: "m", turn: 1 });
    record("trace_A", "run.finished", 30, { agentId: "a" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    record("trace_B", "model.responded", 120, { model: "m", turn: 1 });
    record("trace_B", "run.finished", 130, { agentId: "b" });
    await sink.flush();

    // One POST per run. Before the fix, A's terminal event also shipped B's first two events, so B's
    // spans went out with endTime === startTime, and B's later events had no starts left to pair with.
    expect(bodies).toHaveLength(2);
    const spansOf = (body: string): { name: string; startTimeUnixNano: string; endTimeUnixNano: string }[] =>
      JSON.parse(body).resourceSpans[0].scopeSpans[0].spans;
    expect(spansOf(bodies[0]!).map((span) => span.name)).toEqual(["invoke_agent a"]);
    const runB = spansOf(bodies[1]!);
    expect(runB.map((span) => span.name).sort()).toEqual(["chat m", "invoke_agent b"]);
    const chat = runB.find((span) => span.name === "chat m")!;
    expect(BigInt(chat.endTimeUnixNano) - BigInt(chat.startTimeUnixNano)).toBe(100_000_000n);
    const invoke = runB.find((span) => span.name === "invoke_agent b")!;
    expect(BigInt(invoke.endTimeUnixNano) - BigInt(invoke.startTimeUnixNano)).toBe(120_000_000n);
    sink.close();
  });

  it("counts a sampled-out event rather than losing it silently", () => {
    const sink = new OtelEgressSink({ flushOnExit: false, endpoint: "http://c:4318", sampleRatio: 0, fetch: okFetch().fetch });
    sink.record(event());
    expect(sink.stats().dropped.sampled_out).toBe(1);
    expect(sink.stats().recorded).toBe(0);
    sink.close();
  });
});

describe("cardinality — the bulk kinds cost money and are off by default", () => {
  it("excludes token-level streaming without being told to", () => {
    const sink = new OtelEgressSink({ flushOnExit: false, endpoint: "http://c:4318", fetch: okFetch().fetch });
    for (const kind of DEFAULT_OTEL_EXCLUDED_KINDS) {
      sink.record(event({ kind: kind as TraceEvent["kind"] }));
    }
    expect(sink.stats().dropped.kind_excluded).toBe(DEFAULT_OTEL_EXCLUDED_KINDS.length);
    expect(sink.stats().recorded).toBe(0);
    sink.close();
  });
});

describe("PII — the collector credential never travels in the payload", () => {
  it("sends the auth header as a header and never inside the body", async () => {
    const { fetch, bodies } = okFetch();
    const sink = new OtelEgressSink({
      flushOnExit: false,
      endpoint: "http://collector:4318",
      headers: { authorization: "Bearer super-secret-token" },
      batchSize: 1,
      fetch
    });
    sink.record(event());
    await sink.flush();
    expect(bodies).toHaveLength(1);
    // The exact negative the S3 receipt greps for, asserted here so it cannot regress silently.
    expect(bodies[0]).not.toContain("super-secret-token");
    expect(bodies[0]).not.toContain("authorization");
    sink.close();
  });

  it("carries the service resource attributes and nothing the caller did not put on the event", async () => {
    const { fetch, bodies } = okFetch();
    const sink = new OtelEgressSink({
      flushOnExit: false,
      endpoint: "http://collector:4318",
      serviceName: "omega-os",
      batchSize: 1,
      fetch
    });
    sink.record(event());
    await sink.flush();
    const payload = JSON.parse(bodies[0]!);
    const attrs = payload.resourceSpans[0].resource.attributes.map((a: { key: string }) => a.key);
    expect(attrs.sort()).toEqual(["service.name", "service.version", "telemetry.sdk.name"]);
    sink.close();
  });
});

describe("the attribute allowlist — the control that keeps prompts and tool arguments off the wire", () => {
  it("strips the recalled context pack, which carries the user's projected goal", async () => {
    const { fetch, bodies } = okFetch();
    const sink = new OtelEgressSink({ flushOnExit: false, endpoint: "http://collector:4318", batchSize: 1, fetch });
    // The exact shape `runtime.ts` emits: measurement fields the operator needs, plus a contextPack
    // summary whose `query` is the user's own words. `pointSpan` spreads `event.data` verbatim, so
    // without the allowlist this would ship the question to the collector.
    sink.record(
      event({
        kind: "memory.recalled",
        data: {
          resultCount: 3,
          entryCount: 2,
          scopes: ["agent"],
          latencyMs: 12,
          mode: "keyword",
          contextPack: { query: "what is the customer's home address", totalEstimatedTokens: 40 }
        }
      })
    );
    await sink.flush();

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toContain("what is the customer");
    expect(bodies[0]).not.toContain("contextPack");
    // The measurement survives — stripping must not cost the signal the row exists to add.
    expect(bodies[0]).toContain("resultCount");
    expect(bodies[0]).toContain("latencyMs");
    expect(sink.stats().attributesDropped).toBeGreaterThan(0);
    sink.close();
  });

  it("strips a tool call's arguments and result body, which ride as span EVENT attributes", async () => {
    const { fetch, bodies } = okFetch();
    const sink = new OtelEgressSink({ flushOnExit: false, endpoint: "http://collector:4318", batchSize: 4, fetch });
    sink.record(
      event({
        kind: "tool.started",
        data: { name: "shell", callId: "call-1", args: { command: "cat /etc/shadow" } }
      })
    );
    sink.record(
      event({
        kind: "tool.finished",
        data: { name: "shell", callId: "call-1", ok: true, output: "root:$6$SECRETHASH" }
      })
    );
    await sink.flush();

    const body = bodies.join("");
    expect(body).not.toContain("cat /etc/shadow");
    expect(body).not.toContain("SECRETHASH");
    // The tool's identity and outcome DO survive: that is what makes a slow or failing turn readable.
    expect(body).toContain("shell");
    expect(body).toContain("omega.tool.call_id");
    sink.close();
  });

  it("keeps every allowlisted key it is given, so the allowlist is a filter and not a black hole", async () => {
    const { fetch, bodies } = okFetch();
    const sink = new OtelEgressSink({ flushOnExit: false, endpoint: "http://c:4318", batchSize: 1, fetch });
    sink.record(event({ kind: "memory.recalled", data: { count: 1, mode: "hybrid" } }));
    await sink.flush();
    const payload = JSON.parse(bodies[0]!);
    const keys: string[] = payload.resourceSpans[0].scopeSpans[0].spans[0].attributes.map(
      (a: { key: string }) => a.key
    );
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      expect(OTEL_SPAN_ATTRIBUTE_ALLOWLIST.has(key)).toBe(true);
    }
    sink.close();
  });
});

describe("narrowing session.id keeps the session id off the wire under its other name too", () => {
  const SESSION = "customer-8812-session";
  const run = async (attributeAllowlist?: ReadonlySet<string>) => {
    const { fetch, bodies } = okFetch();
    const sink = new OtelEgressSink({ flushOnExit: false, endpoint: "http://collector:4318", batchSize: 1, fetch, ...(attributeAllowlist === undefined ? {} : { attributeAllowlist }) });
    sink.record(event({ kind: "run.started", runId: "run-sess", data: { agentId: "helper", sessionId: SESSION, input: "q" } }));
    sink.record(event({ kind: "run.finished", runId: "run-sess", data: { agentId: "helper", status: "succeeded" } }));
    await sink.flush();
    sink.close();
    return { raw: bodies.join("\n"), dropped: sink.stats().attributesDropped };
  };

  it("the default allowlist sends the session id as session.id and gen_ai.conversation.id", async () => {
    const { raw } = await run();
    expect(raw).toContain(SESSION);
    expect(raw).toContain("session.id");
    expect(raw).toContain("gen_ai.conversation.id");
  });

  it("an allowlist without session.id withholds the session id everywhere, gen_ai.conversation.id included", async () => {
    const baseline = await run();
    const narrowed = await run(new Set([...OTEL_SPAN_ATTRIBUTE_ALLOWLIST].filter((key) => key !== "session.id")));
    expect(narrowed.raw).not.toContain(SESSION);
    expect(narrowed.raw).not.toContain("session.id");
    expect(narrowed.raw).not.toContain("gen_ai.conversation.id");
    expect(narrowed.dropped).toBeGreaterThan(baseline.dropped);
  });

  it("an allowlist without session.id withholds every session alias key, even one the allowlist lists", async () => {
    expect([...OTEL_SESSION_ALIAS_KEYS]).toEqual(["gen_ai.conversation.id"]);
    const baseline = await run();
    const narrowed = await run(new Set([...OTEL_SPAN_ATTRIBUTE_ALLOWLIST, ...OTEL_SESSION_ALIAS_KEYS].filter((key) => key !== "session.id")));
    expect(narrowed.raw).not.toContain(SESSION);
    expect(narrowed.raw).not.toContain("session.id");
    for (const key of OTEL_SESSION_ALIAS_KEYS) expect(narrowed.raw).not.toContain(key);
    expect(narrowed.dropped).toBeGreaterThan(baseline.dropped);
  });

  it("keeps gen_ai.conversation.id when the operator keeps session.id", async () => {
    const { raw } = await run(new Set(OTEL_SPAN_ATTRIBUTE_ALLOWLIST));
    expect(raw).toContain("gen_ai.conversation.id");
  });
});

describe("resolveOtelEgressFromEnv", () => {
  it("returns undefined when the operator configured nothing — the whole opt-in is one variable", () => {
    expect(resolveOtelEgressFromEnv({})).toBeUndefined();
    expect(resolveOtelEgressFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: "   " })).toBeUndefined();
  });

  it("builds a sink from the standard OpenTelemetry variables", () => {
    const sink = resolveOtelEgressFromEnv({
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318",
      OTEL_SERVICE_NAME: "omega-os"
    });
    expect(sink).toBeInstanceOf(OtelEgressSink);
    sink?.close();
  });

  it("prefers the traces-specific endpoint when both are set", () => {
    const sink = resolveOtelEgressFromEnv({
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://general:4318",
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://traces:4318"
    });
    expect(sink).toBeDefined();
    sink?.close();
  });
});

describe("OTLP structured logs", () => {
  it("exports redacted event records with severity and run/trace/session correlation", async () => {
    const { fetch, urls, inits } = recordingFetch();
    const sink = resolveOtelEgressFromEnv({
      OTEL_LOGS_EXPORTER: "otlp",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318",
      OTEL_SERVICE_NAME: "omega-test"
    }, { fetch, flushOnExit: false });
    expect(sink).toBeDefined();
    sink?.record(event({
      traceId: "trace-log", runId: "run-log", kind: "run.failed",
      data: { sessionId: "session-log", error: "request failed", message: "Authorization: Bearer sk-test-secret" }
    }));
    await sink?.flush();
    const index = urls.indexOf("http://collector:4318/v1/logs");
    expect(index).toBeGreaterThanOrEqual(0);
    const body = JSON.parse(String(inits[index]?.body)) as {
      resourceLogs: Array<{ scopeLogs: Array<{ logRecords: Array<{ body: { stringValue: string }; severityText: string; attributes: Array<{ key: string; value: { stringValue?: string } }> }> }> }>;
    };
    const record = body.resourceLogs[0]!.scopeLogs[0]!.logRecords[0]!;
    const attributes = Object.fromEntries(record.attributes.map((attribute) => [attribute.key, attribute.value.stringValue]));
    expect(record.severityText).toBe("ERROR");
    expect(record.body.stringValue).toContain("Authorization");
    expect(attributes).toMatchObject({ "omega.run.id": "run-log", "omega.trace.id": "trace-log", "omega.event.kind": "run.failed", "session.id": "session-log" });
    expect(JSON.stringify(body)).not.toContain("sk-test-secret");
    expect(sink?.stats().logsExported).toBe(1);
    sink?.close();
  });

  it("keeps logs enabled when trace sampling is off", async () => {
    const { fetch, urls } = recordingFetch();
    const sink = resolveOtelEgressFromEnv({
      OTEL_LOGS_EXPORTER: "otlp", OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318",
      OTEL_TRACES_SAMPLER: "always_off"
    }, { fetch, flushOnExit: false });
    sink?.record(event({ traceId: "trace-log-off", runId: "run-log-off", kind: "run.finished" }));
    await sink?.flush();
    expect(urls).toEqual(["http://collector:4318/v1/logs"]);
    sink?.close();
  });

  it("counts records dropped when the logs collector fails", async () => {
    const fetch = (async () => ({ ok: false, status: 503 }) as Response) as typeof globalThis.fetch;
    const sink = resolveOtelEgressFromEnv({
      OTEL_LOGS_EXPORTER: "otlp", OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318"
    }, { fetch, flushOnExit: false, retry: { maxAttempts: 1, backoffMs: 0, retryOn: "any" } });
    sink?.record(event({ traceId: "trace-log-fail", runId: "run-log-fail", kind: "run.finished" }));
    await sink?.flush();
    expect(sink?.stats().logsDropped).toBe(1);
    sink?.close();
  });
});

describe("resolveDefaultTraceSinkDetail — the unconfigured path is unchanged", () => {
  it("is an InMemoryTraceSink with no transports when nothing is set", () => {
    const resolution = resolveDefaultTraceSinkDetail({});
    expect(resolution.sink).toBeInstanceOf(InMemoryTraceSink);
    expect(resolution.otlp).toBe(false);
    expect(resolution.file).toBeUndefined();
    expect(resolution.egress).toBeUndefined();
  });

  it("reports which transports are live so a daemon can say so rather than imply it", () => {
    const resolution = resolveDefaultTraceSinkDetail({
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318",
      OMEGA_TRACE_FILE: "/tmp/omega-trace.json"
    });
    expect(resolution.otlp).toBe(true);
    expect(resolution.file).toBe("/tmp/omega-trace.json");
    resolution.egress?.close();
  });
});

describe("teeWithDefaultTraceEgress — a caller's own sink survives", () => {
  it("returns the caller's exact sink when nothing is configured", () => {
    const local = new InMemoryTraceSink();
    expect(teeWithDefaultTraceEgress(local, {})).toBe(local);
  });

  it("still records into the caller's sink when egress is on, so /why keeps working", async () => {
    const local = new InMemoryTraceSink();
    const teed = teeWithDefaultTraceEgress(local, { OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318" });
    expect(teed).not.toBe(local);
    await teed.record(event());
    expect(local.events).toHaveLength(1);
  });
});

describe("a trace shipped before its run ends", () => {
  it("carries omega.trace.partial on its root span through the allowlist", async () => {
    const { fetch, bodies } = okFetch();
    const sink = new OtelEgressSink({ flushOnExit: false, endpoint: "http://collector:4318", flushIntervalMs: 1_000_000, fetch });
    sink.record(event({ traceId: "trace-open", runId: "run-open", kind: "run.started", data: { agentId: "a" } }));
    sink.record(event({ traceId: "trace-open", runId: "run-open" }));
    // flush() ships what is buffered, as the idle and age sweeps do: the run has not ended.
    await sink.flush();
    const spans = JSON.parse(bodies[0]!).resourceSpans[0].scopeSpans[0].spans;
    const root = spans.find((s: { name: string }) => s.name.startsWith("invoke_agent"));
    expect(OTEL_SPAN_ATTRIBUTE_ALLOWLIST.has("omega.trace.partial")).toBe(true);
    expect(root.attributes).toContainEqual({ key: "omega.trace.partial", value: { boolValue: true } });
    sink.close();
  });
});

function recordingFetch(): { fetch: typeof globalThis.fetch; urls: string[]; inits: RequestInit[] } {
  const urls: string[] = [];
  const inits: RequestInit[] = [];
  const fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    urls.push(String(url));
    inits.push(init ?? {});
    return { ok: true, status: 200 } as Response;
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, urls, inits };
}

function hangingFetch(): ReturnType<typeof vi.fn> {
  return vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
  }));
}

async function postOneRun(sink: OtelEgressSink | undefined): Promise<void> {
  sink?.record(event({ traceId: "trace-url", kind: "run.started", data: { agentId: "a" } }));
  sink?.record(event({ traceId: "trace-url", kind: "run.finished", data: {} }));
  await sink?.flush();
  sink?.close();
}

describe("the traces endpoint follows the OpenTelemetry specification (cap:609)", () => {
  it("uses OTEL_EXPORTER_OTLP_TRACES_ENDPOINT exactly as given", async () => {
    const { fetch, urls } = recordingFetch();
    await postOneRun(resolveOtelEgressFromEnv(
      { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://c:4318/custom" },
      { fetch, flushOnExit: false }
    ));
    expect(urls).toEqual(["http://c:4318/custom"]);
  });

  it("keeps a trailing slash on OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", async () => {
    const { fetch, urls } = recordingFetch();
    await postOneRun(resolveOtelEgressFromEnv(
      { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://c:4318/custom/" },
      { fetch, flushOnExit: false }
    ));
    expect(urls).toEqual(["http://c:4318/custom/"]);
  });

  it("appends /v1/traces to OTEL_EXPORTER_OTLP_ENDPOINT", async () => {
    const { fetch, urls } = recordingFetch();
    await postOneRun(resolveOtelEgressFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://c:4318" }, { fetch, flushOnExit: false }));
    expect(urls).toEqual(["http://c:4318/v1/traces"]);
  });

  it("prefers the traces endpoint, verbatim, when both are set", async () => {
    const { fetch, urls } = recordingFetch();
    await postOneRun(resolveOtelEgressFromEnv(
      { OTEL_EXPORTER_OTLP_ENDPOINT: "http://general:4318", OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://traces:4318" },
      { fetch, flushOnExit: false }
    ));
    expect(urls).toEqual(["http://traces:4318"]);
  });

  it("keeps a sink built for the traces URL apart from one built for the same base URL", () => {
    const traces = resolveDefaultTraceSinkDetail({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://same:4318" });
    const base = resolveDefaultTraceSinkDetail({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://same:4318" });
    expect(traces.egress).toBeDefined();
    expect(traces.egress).not.toBe(base.egress);
    traces.egress?.close();
    base.egress?.close();
  });
});

describe("batchSize bounds the spans in one POST (cap:610)", () => {
  it("splits a trace of five spans into POSTs of at most two", async () => {
    const { fetch, bodies } = okFetch();
    const sink = new OtelEgressSink({ flushOnExit: false, endpoint: "http://c:4318", batchSize: 2, fetch });
    for (let index = 0; index < 5; index += 1) sink.record(event({ traceId: "trace-batch" }));
    await sink.flush();
    const counts = bodies.map((body) => JSON.parse(body).resourceSpans[0].scopeSpans[0].spans.length);
    expect(counts).toEqual([2, 2, 1]);
    expect(sink.stats().exported).toBe(5);
    sink.close();
  });

  it("reads OMEGA_OTEL_BATCH_SIZE", async () => {
    const { fetch, bodies } = okFetch();
    const sink = resolveOtelEgressFromEnv(
      { OTEL_EXPORTER_OTLP_ENDPOINT: "http://c:4318", OMEGA_OTEL_BATCH_SIZE: "3" },
      { fetch, flushOnExit: false }
    );
    for (let index = 0; index < 4; index += 1) sink?.record(event({ traceId: "trace-batch-env" }));
    await sink?.flush();
    expect(bodies).toHaveLength(2);
    sink?.close();
  });
});

describe("every POST carries a timeout (cap:611)", () => {
  it("aborts a collector that never answers, so flush() returns and the loss is counted", async () => {
    const hanging = hangingFetch();
    const sink = new OtelEgressSink({
      flushOnExit: false,
      endpoint: "http://c:4318",
      requestTimeoutMs: 20,
      fetch: hanging as unknown as typeof globalThis.fetch
    });
    sink.record(event({ traceId: "trace-hang" }));
    await sink.flush();
    expect(hanging).toHaveBeenCalledTimes(2);
    expect(sink.stats().failedPosts).toBe(2);
    expect(sink.stats().dropped.post_failed).toBe(1);
    sink.close();
  });

  it("falls back to the default timeout for a zero, negative or non-finite requestTimeoutMs", async () => {
    // Answers after 20 ms unless the signal aborts first.
    const slow = vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(new Response("{}", { status: 200 })), 20);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(init.signal?.reason);
      });
    }));
    for (const requestTimeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const sink = new OtelEgressSink({
        flushOnExit: false,
        endpoint: "http://c:4318",
        requestTimeoutMs,
        fetch: slow as unknown as typeof globalThis.fetch
      });
      sink.record(event({ traceId: `trace-timeout-${requestTimeoutMs}` }));
      await sink.flush();
      expect(sink.stats().failedPosts, String(requestTimeoutMs)).toBe(0);
      expect(sink.stats().exported, String(requestTimeoutMs)).toBe(1);
      sink.close();
    }
  });

  it("passes a signal by default", async () => {
    const { fetch, inits } = recordingFetch();
    await postOneRun(new OtelEgressSink({ flushOnExit: false, endpoint: "http://c:4318", fetch }));
    expect(inits[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("reads OTEL_EXPORTER_OTLP_TRACES_TIMEOUT, then OTEL_EXPORTER_OTLP_TIMEOUT", async () => {
    const envs = [
      { OTEL_EXPORTER_OTLP_TIMEOUT: "1" },
      { OTEL_EXPORTER_OTLP_TRACES_TIMEOUT: "1", OTEL_EXPORTER_OTLP_TIMEOUT: "60000" }
    ];
    for (const env of envs) {
      const sink = resolveOtelEgressFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://c:4318", ...env }, {
        fetch: hangingFetch() as unknown as typeof globalThis.fetch,
        flushOnExit: false
      });
      sink?.record(event({ traceId: "trace-env-timeout" }));
      await sink?.flush();
      expect(sink?.stats().dropped.post_failed).toBe(1);
      sink?.close();
    }
  });
});

describe("one default service.name across exporters (cap:614)", () => {
  it("names the service omega when nothing is set, as the GenAI export does", async () => {
    const { fetch, bodies } = okFetch();
    await postOneRun(new OtelEgressSink({ flushOnExit: false, endpoint: "http://c:4318", fetch }));
    const resource = JSON.parse(bodies[0]!).resourceSpans[0].resource.attributes;
    expect(resource[0]).toEqual({ key: "service.name", value: { stringValue: DEFAULT_OTEL_SERVICE_NAME } });
    expect(DEFAULT_OTEL_SERVICE_NAME).toBe("omega");
    expect(toOpenTelemetryGenAIExport([]).resource.attributes["service.name"]).toBe(DEFAULT_OTEL_SERVICE_NAME);
  });

  it("uses the same default from the environment path", async () => {
    const { fetch, bodies } = okFetch();
    await postOneRun(resolveOtelEgressFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://c:4318" }, { fetch, flushOnExit: false }));
    expect(JSON.parse(bodies[0]!).resourceSpans[0].resource.attributes[0].value.stringValue).toBe("omega");
  });
});

describe("an idle trace with a call still open is held (doc:588)", () => {
  it("does not split a model call slower than flushIntervalMs; it arrives as one complete span", async () => {
    let clock = 0;
    const { fetch, bodies } = okFetch();
    const sink = new OtelEgressSink({
      flushOnExit: false, endpoint: "http://c:4318", flushIntervalMs: 10, fetch, now: () => clock
    });
    const base = { traceId: "trace-slow", runId: "run-slow" };
    sink.record({ ...base, id: "e1", kind: "run.started", timestamp: "2026-09-02T00:00:00.000Z", data: { agentId: "a" } } as TraceEvent);
    sink.record({ ...base, id: "e2", kind: "model.requested", timestamp: "2026-09-02T00:00:00.100Z", data: { turn: 1, model: "m" } } as TraceEvent);
    clock = 10_000;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(bodies).toHaveLength(0);
    sink.record({ ...base, id: "e3", kind: "model.responded", timestamp: "2026-09-02T00:00:10.100Z", data: { turn: 1 } } as TraceEvent);
    sink.record({ ...base, id: "e4", kind: "run.finished", timestamp: "2026-09-02T00:00:10.200Z", data: {} } as TraceEvent);
    await sink.flush();
    expect(bodies).toHaveLength(1);
    const spans = JSON.parse(bodies[0]!).resourceSpans[0].scopeSpans[0].spans;
    const model = spans.find((span: { name: string }) => span.name.startsWith("chat"));
    expect(BigInt(model.endTimeUnixNano) - BigInt(model.startTimeUnixNano)).toBe(10_000_000_000n);
    sink.close();
  });

  it("still ships an idle trace with nothing open, and an open one at the age cap", async () => {
    let clock = 0;
    const { fetch, bodies } = okFetch();
    const sink = new OtelEgressSink({
      flushOnExit: false, endpoint: "http://c:4318", flushIntervalMs: 10, maxTraceAgeMs: 1_000, fetch, now: () => clock
    });
    sink.record(event({ traceId: "trace-quiet", runId: "run-quiet", kind: "run.started", data: { agentId: "q" } }));
    sink.record(event({ traceId: "trace-open", runId: "run-open", kind: "tool.started", data: { name: "t", callId: "c" } }));
    clock = 50;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(bodies).toHaveLength(1);
    clock = 1_000;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(bodies).toHaveLength(2);
    sink.close();
  });
});

describe("failed and abandoned calls release idle traces (doc:588)", () => {
  let clock = 0;
  let sink: OtelEgressSink;
  let bodies: string[];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    clock = 0;
    const collector = okFetch();
    bodies = collector.bodies;
    sink = new OtelEgressSink({
      flushOnExit: false, endpoint: "http://127.0.0.1:4318", flushIntervalMs: 10,
      maxTraceAgeMs: 1_000, fetch: collector.fetch, now: () => clock
    });
  });

  afterEach(() => {
    sink.close();
    vi.useRealTimers();
  });

  function record(kind: TraceEvent["kind"], data: TraceEvent["data"] = {}, runId = "run-failed"): void {
    sink.record(event({
      traceId: "trace-failed", runId, kind, data,
      timestamp: new Date(Date.UTC(2026, 8, 2) + clock).toISOString()
    }));
  }

  async function idle(): Promise<void> {
    clock += 11;
    await vi.advanceTimersByTimeAsync(10);
    // Delivery yields to the event loop; do not flush explicitly and mask a leaked open call.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  function spans(): OtlpSpan[] {
    return bodies.flatMap((body) => JSON.parse(body).resourceSpans[0].scopeSpans[0].spans);
  }

  function expectComplete(name: string, durationMs = 250): void {
    const calls = spans().filter((span) => span.name === name);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.status.code).toBe(2);
    expect(BigInt(calls[0]!.endTimeUnixNano) - BigInt(calls[0]!.startTimeUnixNano))
      .toBe(BigInt(durationMs) * 1_000_000n);
  }

  it.each(["provider threw", "request aborted", "request timed out", "provider refused"])(
    "exports a failed model call on idle: %s", async (error) => {
      record("run.started", { agentId: "a" });
      record("model.requested", { turn: 1, model: "m" });
      clock = 250;
      record("model.stream.failed", { turn: 1, error });
      await idle();
      expect(bodies).toHaveLength(1);
      expectComplete("chat m");
      expect(sink.stats().queued).toBe(0);
    }
  );

  it("keeps stream failure details behind the egress attribute allowlist", async () => {
    record("run.started", { agentId: "a" });
    record("model.requested", { turn: 1, model: "m" });
    clock = 250;
    record("model.stream.failed", { turn: 1, error: "private provider request details" });
    await idle();
    expect(bodies).toHaveLength(1);
    expectComplete("chat m");
    expect(bodies[0]).not.toContain("private provider request details");
  });

  it("holds a recovering model stream through an idle gap and exports its successful span whole", async () => {
    const observed: TraceEvent["kind"][] = [];
    const runtime = new OmegaRuntime({
      streaming: "required",
      trace: { record(event) { observed.push(event.kind); record(event.kind, event.data, event.runId); } },
      providers: new ProviderRegistry().register({
        id: "recovering", supports: ["text"],
        async generate() { throw new Error("stream only"); },
        async *stream() {
          clock = 250;
          yield { kind: "model.stream.failed" as const, error: "superseded failure" };
          yield { kind: "model.stream.retracted" as const };
          await idle();
          expect(bodies).toHaveLength(0);
          clock = 500;
          yield { kind: "model.stream.completed" as const, response: { content: "recovered" } };
        }
      })
    });
    const result = await runtime.run(
      { id: "a", name: "a", instructions: "Answer", model: "recovering" }, { input: "go" }
    );
    expect(result.content).toBe("recovered");
    expect(observed).toEqual(expect.arrayContaining(["model.stream.failed", "model.stream.retracted", "model.responded"]));
    await idle();
    const calls = spans().filter((span) => span.name === "chat recovering");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.status.code).toBe(1);
    expect(BigInt(calls[0]!.endTimeUnixNano) - BigInt(calls[0]!.startTimeUnixNano)).toBe(500_000_000n);
    expect(sink.stats().queued).toBe(0);
  });

  it.each(["model.responded", "model.stream.failed", "run.cancelled"] as const)(
    "pairs a retracted failure with the eventual %s", async (kind) => {
      record("model.requested", { turn: 1, model: "m" });
      clock = 250;
      record("model.stream.failed", { turn: 1, error: "superseded failure" });
      record("model.stream.retracted", { turn: 1 });
      clock = 500;
      record(kind, { turn: 1, usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 } });
      await idle();
      const calls = spans().filter((span) => span.name === "chat m");
      expect(calls).toHaveLength(1);
      expect(calls[0]!.status.code).toBe(kind === "model.responded" ? 1 : 2);
      expect(BigInt(calls[0]!.endTimeUnixNano) - BigInt(calls[0]!.startTimeUnixNano)).toBe(500_000_000n);
      if (kind === "model.responded") {
        expect(calls[0]!.attributes).toContainEqual({ key: "gen_ai.usage.total_tokens", value: { intValue: "5" } });
      }
      expect(sink.stats().queued).toBe(0);
    }
  );

  it("still exports a recovering open call at the hard age bound", async () => {
    record("model.requested", { turn: 1, model: "m" });
    clock = 250;
    record("model.stream.failed", { turn: 1, error: "superseded failure" });
    record("model.stream.retracted", { turn: 1 });
    clock = 1_000;
    await idle();
    const calls = spans().filter((span) => span.name === "chat m");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.status.code).toBe(0);
    expect(calls[0]!.endTimeUnixNano).toBe(calls[0]!.startTimeUnixNano);
    expect(sink.stats().queued).toBe(0);
  });

  it("keeps repeated retractions as one open request without reopening unrelated failures", async () => {
    record("model.requested", { turn: 1, model: "m" });
    record("model.requested", { turn: 1, model: "other" }, "run-other");
    record("model.requested", { turn: 2, model: "later" });
    clock = 250;
    record("model.stream.failed", { turn: 1 }, "run-other");
    record("model.stream.failed", { turn: 2 });
    record("model.stream.failed", { turn: 1 });
    record("model.stream.retracted", { turn: 1 });
    record("model.stream.retracted", { turn: 1 });
    await idle();
    expect(bodies).toHaveLength(0);
    clock = 500;
    record("model.stream.failed", { turn: 1 });
    record("model.stream.retracted", { turn: 1 });
    await idle();
    expect(bodies).toHaveLength(0);
    clock = 750;
    record("model.responded", { turn: 1 });
    await idle();
    expect(bodies).toHaveLength(1);
    const call = spans().filter((span) => span.name === "chat m");
    expect(call).toHaveLength(1);
    expect(call[0]!.status.code).toBe(1);
    expect(BigInt(call[0]!.endTimeUnixNano) - BigInt(call[0]!.startTimeUnixNano)).toBe(750_000_000n);
    expectComplete("chat other");
    expectComplete("chat later");
    expect(sink.stats().queued).toBe(0);
  });

  it.each(["model.responded", "run.finished", "run.failed", "run.cancelled"] as const)(
    "does not reopen a call after %s", async (kind) => {
      record("model.requested", { turn: 1, model: "m" });
      // Keep the buffer available when this run ends, so a delayed retraction can still find it.
      record("tool.started", { name: "lookup", callId: "live" }, "run-live");
      clock = 250;
      record(kind, { turn: 1 });
      record("model.stream.retracted", { turn: 1 });
      record("model.stream.retracted", { turn: 2 });
      record("model.stream.retracted", { turn: 1 }, "run-other");
      clock = 500;
      record("tool.finished", { name: "lookup", callId: "live", ok: true }, "run-live");
      await idle();
      expect(bodies).toHaveLength(1);
      const call = spans().filter((span) => span.name === "chat m");
      expect(call).toHaveLength(1);
      expect(call[0]!.status.code).toBe(kind === "model.responded" ? 1 : 2);
      expect(BigInt(call[0]!.endTimeUnixNano) - BigInt(call[0]!.startTimeUnixNano)).toBe(250_000_000n);
      expect(sink.stats().queued).toBe(0);
    }
  );

  it("exports a failed tool whole on idle after a model failure in the same trace", async () => {
    // ToolRegistry records a thrown tool body as tool.finished with ok:false. A failed model
    // in another run must not keep that completed tool span pinned in the shared trace.
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      trace,
      providers: new ProviderRegistry().register({
        id: "scripted", supports: ["text"],
        async generate(request) {
          return request.messages.some((message) => message.role === "tool")
            ? { content: "The lookup failed." }
            : { content: "", toolCalls: [{ id: "c1", name: "lookup", arguments: {} }] };
        }
      }),
      tools: new ToolRegistry().register(defineTool({
        name: "lookup", description: "Always fails", inputSchema: { type: "object", properties: {} },
        execute() { throw new Error("tool threw"); }
      }))
    });
    await runtime.run({ id: "a", name: "a", instructions: "Call lookup", model: "scripted", tools: ["lookup"] }, { input: "go" });
    const started = trace.events.find((event) => event.kind === "tool.started")!;
    const finished = trace.events.find((event) => event.kind === "tool.finished")!;
    expect(finished.data).toMatchObject({ callId: "c1", ok: false, error: "tool threw" });
    record("model.requested", { turn: 1, model: "m" }, "run-model");
    record(started.kind, started.data);
    clock = 250;
    record("model.stream.failed", { turn: 1, error: "provider threw" }, "run-model");
    record(finished.kind, finished.data);
    await idle();
    expect(bodies).toHaveLength(1);
    expectComplete("execute_tool lookup");
    expect(sink.stats().queued).toBe(0);
  });

  it.each(["run.finished", "run.failed", "run.cancelled"] as const)(
    "%s closes every abandoned call of its run", async (kind) => {
      record("run.started", { agentId: "a" });
      record("model.requested", { turn: 1, model: "m" });
      record("tool.started", { name: "lookup", callId: "c1" });
      record("tool.started", { name: "lookup", callId: "c2" });
      clock = 250;
      record(kind, { error: "execution failed", reason: "cancelled" });
      await idle();
      expect(bodies).toHaveLength(1);
      expectComplete("chat m");
      const tools = spans().filter((span) => span.name === "execute_tool lookup");
      expect(tools).toHaveLength(2);
      expect(tools.every((span) => span.status.code === 2 &&
        BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano) === 250_000_000n)).toBe(true);
      expect(sink.stats().queued).toBe(0);
    }
  );

  it.each(["run.finished", "run.failed", "run.cancelled"] as const)(
    "%s releases its calls while preserving another run's live call", async (kind) => {
      record("model.requested", { turn: 1, model: "m" });
      record("tool.started", { name: "lookup", callId: "c1" });
      record("model.requested", { turn: 1, model: "live" }, "run-live");
      clock = 250;
      record(kind);
      await idle();
      expect(bodies).toHaveLength(0);
      clock = 500;
      record("model.responded", { turn: 1 }, "run-live");
      await idle();
      expect(bodies).toHaveLength(1);
      expectComplete("chat m");
      expectComplete("execute_tool lookup");
      const live = spans().filter((span) => span.name === "chat live");
      expect(live).toHaveLength(1);
      expect(live[0]!.status.code).toBe(1);
      expect(BigInt(live[0]!.endTimeUnixNano) - BigInt(live[0]!.startTimeUnixNano)).toBe(500_000_000n);
    }
  );

  it("does not let an unmatched denied tool or duplicate model failure close a live tool", async () => {
    record("model.requested", { turn: 1, model: "m" });
    record("tool.started", { name: "lookup", callId: "live" });
    clock = 250;
    record("model.stream.failed", { turn: 1, error: "failed" });
    record("model.stream.failed", { turn: 1, error: "failed again" });
    record("tool.finished", { name: "lookup", callId: "denied", ok: false, approvalDenied: true });
    await idle();
    expect(bodies).toHaveLength(0);
    clock = 500;
    record("tool.finished", { name: "lookup", callId: "live", ok: false, error: "timeout" });
    await idle();
    expect(bodies).toHaveLength(1);
    expectComplete("execute_tool lookup", 500);
  });

  it("does not let a response in another run or turn close a live model call", async () => {
    record("model.requested", { turn: 1, model: "m" });
    record("model.responded", { turn: 1 }, "run-other");
    record("model.stream.failed", { turn: 2, error: "unrelated" });
    await idle();
    expect(bodies).toHaveLength(0);
    clock = 250;
    record("model.stream.failed", { turn: 1, error: "failed" });
    await idle();
    expect(bodies).toHaveLength(1);
    expectComplete("chat m");
  });
});
