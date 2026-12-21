import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_TRACE_SINK_MAX_EVENTS,
  closeDefaultTraceEgress,
  resolveDefaultTraceSinkDetail,
  teeWithDefaultTraceEgress
} from "./default-trace-sink.js";
import { CompositeTraceSink, ConsoleTraceSink, FileTraceSink, InMemoryTraceSink, traceEvent, type TraceStore } from "./tracing.js";
import type { TraceEvent, TraceSink } from "./types.js";

/**
 * F-014 — a configured transport must never make the trace unreadable.
 *
 * The evals, workflow-evals and simulation readers score whatever `list(traceId)` returns and fall
 * back to an EMPTY trace when the sink has no `list`. So a sink the resolver builds for
 * `OMEGA_TRACE_FILE` or `OTEL_EXPORTER_OTLP_ENDPOINT` that cannot be listed silently turns every
 * trace judge into a judgement of nothing: `trace.includes` fails, and `trace.excludes` and
 * `trace.max_turns` pass whatever the agent did.
 */

function isTraceStore(value: TraceSink): value is TraceStore {
  return typeof (value as { readonly list?: unknown }).list === "function";
}

async function listOf(sink: TraceSink, traceId: string): Promise<TraceEvent[]> {
  expect(isTraceStore(sink)).toBe(true);
  return isTraceStore(sink) ? sink.list(traceId) : [];
}

function sample(traceId: string): TraceEvent[] {
  return [
    traceEvent(traceId, "run_sink", "run.started", { agentId: "agent_sink", sessionId: "session_sink" }),
    traceEvent(traceId, "run_sink", "model.requested", { turn: 1 }),
    traceEvent(traceId, "run_sink", "run.finished", { toolResults: 0, learningItems: 0, memoriesWritten: 0 })
  ];
}

let endpointSeq = 0;
function uniqueEndpoint(): string {
  // The egress sink is memoized per configuration; a unique endpoint keeps each test's sink its own.
  endpointSeq += 1;
  return `http://default-trace-sink-test-${String(endpointSeq)}:4318`;
}

describe("default trace sink — a configured transport stays listable (F-014)", () => {
  let dir: string;
  const posted: string[] = [];

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-default-trace-sink-"));
    posted.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown) => {
        posted.push(String(url));
        return new Response("{}", { status: 200 });
      })
    );
  });

  afterEach(async () => {
    await closeDefaultTraceEgress();
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  });

  it("a tee of the caller's InMemory sink and OMEGA_TRACE_FILE lists what it recorded", async () => {
    const local = new InMemoryTraceSink();
    const teed = teeWithDefaultTraceEgress(local, { OMEGA_TRACE_FILE: path.join(dir, "trace.json") });
    expect(teed).not.toBe(local);
    for (const event of sample("trace_tee_file")) await teed.record(event);

    const listed = await listOf(teed, "trace_tee_file");
    expect(listed.map((event) => event.kind)).toEqual(["run.started", "model.requested", "run.finished"]);
    // The file transport still received every event, so persistence is unchanged.
    expect((await new FileTraceSink(path.join(dir, "trace.json")).list("trace_tee_file")).length).toBe(3);
  });

  it("OMEGA_LOCAL_ONLY keeps OTLP trace and log export off, and only a falsy value turns it back on", async () => {
    const endpoint = uniqueEndpoint();
    for (const value of ["1", "true", "yes"]) {
      const env = { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, OTEL_LOGS_EXPORTER: "otlp", OMEGA_LOCAL_ONLY: value };
      expect(resolveDefaultTraceSinkDetail(env)).toMatchObject({ otlp: false, egress: undefined });
      const local = new InMemoryTraceSink();
      expect(teeWithDefaultTraceEgress(local, env)).toBe(local);
    }
    expect(resolveDefaultTraceSinkDetail({ OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, OMEGA_LOCAL_ONLY: "0" }).otlp).toBe(true);
    expect(posted).toEqual([]);
  });

  it("the OTLP-only resolution lists what it recorded (the SDK runtime default)", async () => {
    const resolution = resolveDefaultTraceSinkDetail({ OTEL_EXPORTER_OTLP_ENDPOINT: uniqueEndpoint() });
    expect(resolution.otlp).toBe(true);
    expect(resolution.egress).toBeDefined();
    for (const event of sample("trace_otlp_only")) await resolution.sink.record(event);

    const listed = await listOf(resolution.sink, "trace_otlp_only");
    expect(listed.map((event) => event.kind)).toEqual(["run.started", "model.requested", "run.finished"]);
    // Egress is still in the path: a flush posts the batch to the collector.
    await resolution.egress?.flush();
    expect(posted.length).toBeGreaterThan(0);
  });

  it("the OTLP + OMEGA_TRACE_FILE resolution lists what it recorded", async () => {
    const resolution = resolveDefaultTraceSinkDetail({
      OTEL_EXPORTER_OTLP_ENDPOINT: uniqueEndpoint(),
      OMEGA_TRACE_FILE: path.join(dir, "both.json")
    });
    for (const event of sample("trace_both")) await resolution.sink.record(event);

    const listed = await listOf(resolution.sink, "trace_both");
    expect(listed.map((event) => event.kind)).toEqual(["run.started", "model.requested", "run.finished"]);
  });

  it("a tee of the caller's sink with OTLP only lists from the caller's sink", async () => {
    const local = new InMemoryTraceSink();
    const teed = teeWithDefaultTraceEgress(local, { OTEL_EXPORTER_OTLP_ENDPOINT: uniqueEndpoint() });
    for (const event of sample("trace_tee_otlp")) await teed.record(event);

    expect(local.events).toHaveLength(3);
    const listed = await listOf(teed, "trace_tee_otlp");
    expect(listed.map((event) => event.id)).toEqual(local.events.map((event) => event.id));
  });

  it("list filters by trace id", async () => {
    const teed = teeWithDefaultTraceEgress(new InMemoryTraceSink(), { OMEGA_TRACE_FILE: path.join(dir, "filter.json") });
    for (const event of [...sample("trace_a"), ...sample("trace_b")]) await teed.record(event);

    expect((await listOf(teed, "trace_a")).every((event) => event.traceId === "trace_a")).toBe(true);
    expect(await listOf(teed, "trace_a")).toHaveLength(3);
  });

  it("resolutions for one OMEGA_TRACE_FILE share one sink, so alternating runtimes append instead of rewriting", async () => {
    const file = path.join(dir, "shared.json");
    const first = resolveDefaultTraceSinkDetail({ OMEGA_TRACE_FILE: file }).sink;
    const second = resolveDefaultTraceSinkDetail({ OMEGA_TRACE_FILE: path.join(dir, ".", "shared.json") }).sink;
    expect(second).toBe(first);
    const events = [...sample("trace_shared_a"), ...sample("trace_shared_b")];
    await first.record(events[0]!);
    const inode = (await stat(file)).ino;
    for (const [index, event] of events.slice(1).entries()) await (index % 2 === 0 ? second : first).record(event);
    // A rewrite goes through a temporary file and a rename, which gives the path a new inode.
    expect((await stat(file)).ino).toBe(inode);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(events);
  });

  it("a composite with no listable child still reports no list, so a caller that requires one keeps refusing", () => {
    const composite = new CompositeTraceSink([new ConsoleTraceSink()]);
    expect(isTraceStore(composite)).toBe(false);
  });
});

describe("default trace sink — the in-memory default is bounded", () => {
  it("the unconfigured default is an InMemoryTraceSink bounded at DEFAULT_TRACE_SINK_MAX_EVENTS", () => {
    const { sink } = resolveDefaultTraceSinkDetail({});
    expect(sink).toBeInstanceOf(InMemoryTraceSink);
    expect((sink as InMemoryTraceSink).maxEvents).toBe(DEFAULT_TRACE_SINK_MAX_EVENTS);
    expect(DEFAULT_TRACE_SINK_MAX_EVENTS).toBeGreaterThanOrEqual(100_000);
  });

  it("the in-memory copy kept beside OTLP egress is bounded the same way", async () => {
    const { sink } = resolveDefaultTraceSinkDetail({ OTEL_EXPORTER_OTLP_ENDPOINT: uniqueEndpoint() });
    try {
      const store = (sink as unknown as { readonly sinks: readonly TraceSink[] }).sinks.find(
        (child): child is InMemoryTraceSink => child instanceof InMemoryTraceSink
      );
      expect(store?.maxEvents).toBe(DEFAULT_TRACE_SINK_MAX_EVENTS);
    } finally {
      await closeDefaultTraceEgress();
    }
  });
});
