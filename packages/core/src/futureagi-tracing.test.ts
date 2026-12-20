/**
 * TRACE-FI — configuration, the background sink, and attaching it.
 *
 * Keyless: every POST goes to an injected `fetch`. The end-to-end run against a recording HTTP
 * server is in `futureagi-tracing-e2e.test.ts`.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachFutureAgiTracing,
  closeFutureAgiTracing,
  createFutureAgiTraceSinkFromEnv,
  FutureAgiTraceSink,
  futureAgiTracesUrl,
  resolveFutureAgiTraceSink,
  resolveFutureAgiTracingConfig
} from "./futureagi-tracing.js";
import { traceEventDetail, traceEventDetailWanted, withTraceEventDetail } from "./trace-detail.js";
import { CompositeTraceSink, InMemoryTraceSink } from "./tracing.js";
import type { JsonObject, TraceEvent, TraceEventKind } from "./types.js";

const KEYS = { FI_API_KEY: "fi-api-key-123", FI_SECRET_KEY: "fi-secret-key-456" } as const;

afterEach(async () => {
  await closeFutureAgiTracing();
});

let seq = 0;
function event(kind: TraceEventKind, data: JsonObject, traceId = "trace-1", runId = "run-1"): TraceEvent {
  seq += 1;
  return { id: `evt_${String(seq)}`, traceId, runId, kind, timestamp: new Date(Date.UTC(2026, 9, 2, 0, 0, seq)).toISOString(), data };
}

function recordingFetch(status = 200): {
  fetch: typeof globalThis.fetch;
  posts: Array<{ url: string; headers: Headers; body: string }>;
} {
  const posts: Array<{ url: string; headers: Headers; body: string }> = [];
  const fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    posts.push({ url: String(url), headers: new Headers(init?.headers), body: String(init?.body ?? "") });
    return new Response("{}", { status });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, posts };
}

function resourceOf(body: string): Record<string, unknown> {
  const parsed = JSON.parse(body) as { resourceSpans: Array<{ resource: { attributes: Array<{ key: string; value: { stringValue?: string } }> } }> };
  return Object.fromEntries(parsed.resourceSpans[0]!.resource.attributes.map((entry) => [entry.key, entry.value.stringValue]));
}

describe("resolveFutureAgiTracingConfig", () => {
  it("disables trace export in local-only mode even when both keys are present", () => {
    expect(resolveFutureAgiTracingConfig({ ...KEYS, OMEGA_LOCAL_ONLY: "1" })).toBeUndefined();
  });

  it("is off unless BOTH keys are set and not blank", () => {
    expect(resolveFutureAgiTracingConfig({})).toBeUndefined();
    expect(resolveFutureAgiTracingConfig({ FI_API_KEY: "a" })).toBeUndefined();
    expect(resolveFutureAgiTracingConfig({ FI_SECRET_KEY: "b" })).toBeUndefined();
    expect(resolveFutureAgiTracingConfig({ FI_API_KEY: " ", FI_SECRET_KEY: "b" })).toBeUndefined();
    expect(resolveFutureAgiTracingConfig({ ...KEYS })).toBeDefined();
  });

  it("is off when OMEGA_FI_TRACING says so, in any of its spellings", () => {
    for (const value of ["off", "OFF", "false", "0", "no", "disabled"]) {
      expect(resolveFutureAgiTracingConfig({ ...KEYS, OMEGA_FI_TRACING: value })).toBeUndefined();
    }
    expect(resolveFutureAgiTracingConfig({ ...KEYS, OMEGA_FI_TRACING: "on" })).toBeDefined();
  });

  it("defaults to api.futureagi.com and appends the traces path to FI_BASE_URL", () => {
    expect(resolveFutureAgiTracingConfig({ ...KEYS })?.url).toBe("https://api.futureagi.com/tracer/v1/traces");
    expect(resolveFutureAgiTracingConfig({ ...KEYS, FI_BASE_URL: "http://127.0.0.1:8000/" })?.url).toBe("http://127.0.0.1:8000/tracer/v1/traces");
    expect(futureAgiTracesUrl("https://eu.example.test/tracer/v1/traces")).toBe("https://eu.example.test/tracer/v1/traces");
  });

  it("defaults captureContent to false (opt-in via OMEGA_FI_CAPTURE_CONTENT=true), and reads FI_PROJECT_NAME", () => {
    expect(resolveFutureAgiTracingConfig({ ...KEYS })?.captureContent).toBe(false);
    expect(resolveFutureAgiTracingConfig({ ...KEYS, OMEGA_FI_CAPTURE_CONTENT: "false" })?.captureContent).toBe(false);
    expect(resolveFutureAgiTracingConfig({ ...KEYS, OMEGA_FI_CAPTURE_CONTENT: "true" })?.captureContent).toBe(true);
    expect(resolveFutureAgiTracingConfig({ ...KEYS, OMEGA_FI_CAPTURE_CONTENT: "1" })?.captureContent).toBe(true);
    expect(resolveFutureAgiTracingConfig({ ...KEYS, FI_PROJECT_NAME: " support " })?.projectName).toBe("support");
    expect(resolveFutureAgiTracingConfig({ ...KEYS, FI_PROJECT_NAME: "" })?.projectName).toBeUndefined();
  });
});

describe("FutureAgiTraceSink", () => {
  it("POSTs a finished run once, to the traces URL, with both key headers and the project resource", async () => {
    const { fetch, posts } = recordingFetch();
    const sink = new FutureAgiTraceSink({ ...{ apiKey: KEYS.FI_API_KEY, secretKey: KEYS.FI_SECRET_KEY }, url: "http://fi.test/tracer/v1/traces", fetch, flushOnExit: false });
    sink.record(event("run.started", { agentId: "triage" }));
    expect(posts).toHaveLength(0);
    sink.record(event("run.finished", {}));
    await sink.flush();
    expect(posts).toHaveLength(1);
    const post = posts[0]!;
    expect(post.url).toBe("http://fi.test/tracer/v1/traces");
    expect(post.headers.get("x-api-key")).toBe(KEYS.FI_API_KEY);
    expect(post.headers.get("x-secret-key")).toBe(KEYS.FI_SECRET_KEY);
    expect(post.headers.get("content-type")).toBe("application/json");
    expect(resourceOf(post.body)).toMatchObject({ project_name: "triage", project_type: "observe" });
    expect(post.body).not.toContain(KEYS.FI_SECRET_KEY);
    expect(sink.stats().exported).toBe(1);
    sink.close();
  });

  it("asks the runtime for run content only while it is open", () => {
    expect(traceEventDetailWanted()).toBe(false);
    const sink = new FutureAgiTraceSink({ apiKey: "a", secretKey: "b", fetch: recordingFetch().fetch, flushOnExit: false });
    expect(traceEventDetailWanted()).toBe(true);
    sink.close();
    sink.close();
    expect(traceEventDetailWanted()).toBe(false);
  });

  it("sends nothing after close(): a runtime that still holds the closed sink posts no more traces", async () => {
    const { fetch, posts } = recordingFetch();
    const sink = new FutureAgiTraceSink({ apiKey: "a", secretKey: "b", fetch, flushOnExit: false });
    sink.close();
    sink.record(event("run.started", { agentId: "late" }, "trace-late"));
    sink.record(event("run.finished", {}, "trace-late"));
    await sink.flush();
    await new Promise((resolve) => setImmediate(resolve));
    expect(posts).toHaveLength(0);
    expect(sink.stats().dropped.closed).toBe(2);
  });

  it("lets go of the run content of a trace it drops unsent", () => {
    const sink = new FutureAgiTraceSink({ apiKey: "a", secretKey: "b", fetch: recordingFetch().fetch, flushOnExit: false, maxQueue: 2 });
    const evicted = withTraceEventDetail(event("run.started", { agentId: "a" }, "trace-old"), () => ({ input: "old prompt" }));
    const buffered = withTraceEventDetail(event("run.started", { agentId: "b" }, "trace-new"), () => ({ input: "new prompt" }));
    sink.record(evicted);
    sink.record(buffered);
    sink.record(event("model.requested", { turn: 1 }, "trace-new")); // past maxQueue: trace-old is dropped
    expect(sink.stats().dropped.queue_full).toBe(1);
    expect(traceEventDetail(evicted)).toBeUndefined();
    expect(traceEventDetail(buffered)).toBeDefined();
    sink.close(); // what is still buffered is dropped too
    expect(sink.stats().dropped.closed).toBe(2);
    expect(traceEventDetail(buffered)).toBeUndefined();
  });

  it("sends an event recorded twice only once", async () => {
    const { fetch, posts } = recordingFetch();
    const sink = new FutureAgiTraceSink({ apiKey: "a", secretKey: "b", fetch, flushOnExit: false });
    const started = event("run.started", { agentId: "triage" });
    sink.record(started);
    sink.record(started);
    sink.record(event("run.finished", {}));
    await sink.flush();
    const spans = (JSON.parse(posts[0]!.body) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: unknown[] }> }> }).resourceSpans[0]!.scopeSpans[0]!.spans;
    expect(spans).toHaveLength(1);
    sink.close();
  });

  it("keeps a trace's project when the trace is sent in two parts", async () => {
    const { fetch, posts } = recordingFetch();
    const sink = new FutureAgiTraceSink({ apiKey: "a", secretKey: "b", fetch, flushOnExit: false });
    sink.record(withTraceEventDetail(event("run.started", { agentId: "parent" }, "trace-x", "run-p"), () => ({ agentName: "Parent desk" })));
    sink.record(event("run.started", { agentId: "child" }, "trace-x", "run-c"));
    sink.record(event("run.finished", {}, "trace-x", "run-c"));
    await sink.flush();
    sink.record(event("memory.recalled", {}, "trace-x", "run-p"));
    sink.record(event("run.finished", {}, "trace-x", "run-p"));
    await sink.flush();
    // The child's spans when it ends, the parent's still-open span at the first flush, then the rest.
    expect(posts.map((post) => resourceOf(post.body).project_name)).toEqual(["Parent desk", "Parent desk", "Parent desk"]);
    sink.close();
  });

  it("never throws into the run when every POST fails, and counts the loss", async () => {
    const sink = new FutureAgiTraceSink({
      apiKey: "a",
      secretKey: "b",
      flushOnExit: false,
      sleep: async () => undefined,
      fetch: (async () => {
        throw new Error("connection refused");
      }) as unknown as typeof globalThis.fetch
    });
    expect(() => sink.record(event("run.started", { agentId: "a" }))).not.toThrow();
    expect(() => sink.record(event("run.finished", {}))).not.toThrow();
    await sink.flush();
    expect(sink.stats().failedPosts).toBe(3);
    expect(sink.stats().dropped.post_failed).toBe(1);
    sink.close();
  });

  it("redacts the values of credential variables when built from the environment", async () => {
    const { fetch, posts } = recordingFetch();
    const sink = createFutureAgiTraceSinkFromEnv({ ...KEYS, OPENAI_API_KEY: "openai-value-0001" }, { fetch, flushOnExit: false });
    sink!.record(withTraceEventDetail(event("run.started", { agentId: "a" }), () => ({ input: "use openai-value-0001 and fi-api-key-123" })));
    sink!.record(event("run.finished", {}));
    await sink!.flush();
    expect(posts[0]!.body).not.toContain("openai-value-0001");
    expect(posts[0]!.body).not.toContain(KEYS.FI_API_KEY);
    sink!.close();
  });
});

interface WireSpan {
  readonly spanId: string;
  readonly name: string;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly status: { readonly code: number };
  readonly attributes: Array<{ key: string; value: { stringValue?: string; intValue?: string } }>;
}

function spansOf(body: string): WireSpan[] {
  const parsed = JSON.parse(body) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: WireSpan[] }> }> };
  return parsed.resourceSpans.flatMap((entry) => entry.scopeSpans.flatMap((scope) => scope.spans));
}

function attributesOf(span: WireSpan): Record<string, string | undefined> {
  return Object.fromEntries(span.attributes.map((entry) => [entry.key, entry.value.stringValue ?? entry.value.intValue]));
}

function kindOf(span: WireSpan): string | undefined {
  return attributesOf(span)["fi.span.kind"];
}

describe("a run that outlives the idle flush", () => {
  const slowCall = {
    started: () => withTraceEventDetail(event("run.started", { agentId: "slow" }), () => ({ agentName: "Slow desk", input: "Where is A-1042?" })),
    requested: () =>
      withTraceEventDetail(event("model.requested", { model: "openai:gpt-4o", providerId: "openai", turn: 1 }), () => ({
        messages: [{ role: "user", content: "Where is A-1042?" }]
      })),
    responded: () =>
      withTraceEventDetail(
        event("model.responded", { model: "openai:gpt-4o", providerId: "openai", turn: 1, usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 } }),
        () => ({ response: { content: "It has shipped." } })
      ),
    finished: () => withTraceEventDetail(event("run.finished", { agentId: "slow" }), () => ({ output: "It has shipped." }))
  };

  it("sends the agent and model spans once, whole, when a model call is slower than flushIntervalMs", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { fetch, posts } = recordingFetch();
    const sink = new FutureAgiTraceSink({ apiKey: "a", secretKey: "b", captureContent: true, fetch, flushOnExit: false, flushIntervalMs: 20 });
    try {
      sink.record(slowCall.started());
      sink.record(slowCall.requested());
      // Finish before the idle sweep's deferred delivery could settle. The encoder must
      // retain the original starts before the terminal delivery takes its own snapshot.
      vi.advanceTimersByTime(150);
      sink.record(slowCall.responded());
      sink.record(slowCall.finished());
      await sink.flush();
      const spans = posts.flatMap((post) => spansOf(post.body));
      const ids = spans.map((span) => span.spanId);
      expect(new Set(ids).size).toBe(ids.length);
      const agent = spans.find((span) => kindOf(span) === "AGENT");
      const llm = spans.find((span) => kindOf(span) === "LLM");
      expect(agent && attributesOf(agent)).toMatchObject({ "input.value": "Where is A-1042?", "output.value": "It has shipped." });
      expect(llm && attributesOf(llm)).toMatchObject({
        "llm.token_count.total": "7",
        "llm.input_messages.0.message.content": "Where is A-1042?",
        "output.value": "It has shipped."
      });
      expect(BigInt(llm!.endTimeUnixNano) > BigInt(llm!.startTimeUnixNano)).toBe(true);
      expect(posts.map((post) => resourceOf(post.body).project_name)).toEqual(posts.map(() => "Slow desk"));
    } finally {
      await sink.flush();
      sink.close();
      vi.useRealTimers();
    }
  });

  it("sends the spans that have ended when a running trace goes idle, and holds the open ones", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { fetch, posts } = recordingFetch();
    const sink = new FutureAgiTraceSink({ apiKey: "a", secretKey: "b", captureContent: true, fetch, flushOnExit: false, flushIntervalMs: 20 });
    try {
      sink.record(slowCall.started());
      sink.record(slowCall.requested());
      sink.record(slowCall.responded());
      sink.record(event("tool.started", { name: "lookup_order", callId: "call_1" }));
      await vi.advanceTimersByTimeAsync(21);
      // Repeated sweeps keep the open starts queued before another runtime event can arrive.
      vi.advanceTimersByTime(20);
      expect(posts).toHaveLength(1);
      expect(posts.flatMap((post) => spansOf(post.body)).map(kindOf)).toEqual(["LLM"]);
      expect(sink.stats().queued).toBe(2);
      sink.record(event("tool.finished", { name: "lookup_order", callId: "call_1", ok: true }));
      sink.record(slowCall.finished());
      await sink.flush();
      const later = posts.slice(1).flatMap((post) => spansOf(post.body));
      expect(later.map(kindOf).sort()).toEqual(["AGENT", "TOOL"]);
      const tool = later.find((span) => kindOf(span) === "TOOL")!;
      expect(BigInt(tool.endTimeUnixNano) > BigInt(tool.startTimeUnixNano)).toBe(true);
    } finally {
      await sink.flush();
      sink.close();
      vi.useRealTimers();
    }
  });

  it("flush() sends open spans as they are: it is the last chance before exit", async () => {
    const { fetch, posts } = recordingFetch();
    const sink = new FutureAgiTraceSink({ apiKey: "a", secretKey: "b", fetch, flushOnExit: false, flushIntervalMs: 60_000 });
    sink.record(slowCall.started());
    sink.record(slowCall.requested());
    await sink.flush();
    expect(posts.flatMap((post) => spansOf(post.body)).map(kindOf)).toEqual(["AGENT", "LLM"]);
    expect(sink.stats().queued).toBe(0);
    sink.close();
  });

  it("ships a model span that never got its response once the run has failed", async () => {
    const { fetch, posts } = recordingFetch();
    const sink = new FutureAgiTraceSink({ apiKey: "a", secretKey: "b", fetch, flushOnExit: false, flushIntervalMs: 60_000 });
    sink.record(slowCall.started());
    sink.record(slowCall.requested());
    sink.record(event("run.failed", { agentId: "slow", error: "runtime execution failed" }));
    await vi.waitFor(() => expect(posts).toHaveLength(1), { timeout: 5_000 });
    expect(posts.flatMap((post) => spansOf(post.body)).map(kindOf)).toEqual(["AGENT", "LLM"]);
    expect(sink.stats().queued).toBe(0);
    sink.close();
  });
});

describe("attachFutureAgiTracing", () => {
  it("returns the caller's own sink, untouched, when the keys are absent", () => {
    const local = new InMemoryTraceSink();
    expect(attachFutureAgiTracing(local, {})).toBe(local);
    expect(attachFutureAgiTracing(local, { ...KEYS, OMEGA_FI_TRACING: "off" })).toBe(local);
    expect(resolveFutureAgiTraceSink({})).toBeUndefined();
  });

  it("tees one process-wide sink beside the caller's sink, once", async () => {
    // The process-wide sink posts with the global fetch; keep it off the network.
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 200 }));
    const local = new InMemoryTraceSink();
    const env = { ...KEYS, FI_BASE_URL: "http://fi.test" };
    const attached = attachFutureAgiTracing(local, env);
    expect(attached).toBeInstanceOf(CompositeTraceSink);
    expect(attachFutureAgiTracing(attached, env)).toBe(attached);
    expect(resolveFutureAgiTraceSink(env)).toBe(resolveFutureAgiTraceSink(env));
    const recorded = event("run.started", { agentId: "a" });
    await attached.record(recorded);
    expect(local.events).toEqual([recorded]);
    expect(await (attached as CompositeTraceSink).list?.("trace-1")).toEqual([recorded]);
    await closeFutureAgiTracing();
    expect(fetchSpy.mock.calls.map((call) => String(call[0]))).toEqual(["http://fi.test/tracer/v1/traces"]);
    fetchSpy.mockRestore();
  });
});

describe("closeDefaultTraceEgress", () => {
  it("also flushes and closes the process-wide Future AGI sink, so a deliberate shutdown loses nothing", async () => {
    const { closeDefaultTraceEgress } = await import("./default-trace-sink.js");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 200 }));
    const env = { ...KEYS, FI_BASE_URL: "http://fi-close.test" };
    const sink = resolveFutureAgiTraceSink(env)!;
    sink.record(event("run.started", { agentId: "a" }, "trace-close"));
    await closeDefaultTraceEgress();
    expect(fetchSpy.mock.calls.map((call) => String(call[0]))).toEqual(["http://fi-close.test/tracer/v1/traces"]);
    expect(resolveFutureAgiTraceSink(env)).not.toBe(sink);
    expect(traceEventDetailWanted()).toBe(true);
    await closeFutureAgiTracing();
    expect(traceEventDetailWanted()).toBe(false);
    fetchSpy.mockRestore();
  });
});
