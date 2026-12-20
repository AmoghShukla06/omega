/**
 * OTLP egress — the transport that posts trace events to a collector.
 *
 * `toOtelSpans` (`otel-export.ts`) and `toOpenTelemetryGenAIExport` (`tracing.ts`) are pure
 * transforms: they turn Omega trace events into OTLP spans and stop there. Nothing ever posted the
 * result anywhere. An operator's only way to see what a turn did was to `kubectl exec` into the
 * container and `tail` a JSONL file. This module is the missing half — a batching OTLP/HTTP poster
 * that is also a `TraceSink`, so any surface that already takes a sink can ship its trace off the box
 * by configuration alone.
 *
 * FOUR INVARIANTS, inherited verbatim from the managed observation spine, because a telemetry path
 * that breaks any of them is worse than no telemetry path:
 *
 *   1. NEVER THROW INTO THE CALLER. A drive must not fail because its telemetry failed. `record` is
 *      synchronous-safe and swallows everything; the only report of trouble is a counter.
 *   2. BOUNDED. The queue has a hard ceiling. An unbounded retry queue behind a dead collector is how
 *      a telemetry feature becomes an out-of-memory kill.
 *   3. A DROP IS COUNTED. A span discarded silently is a new lie. {@link OtelEgressSink.stats} reports
 *      every drop with its reason, and the drop count is itself exported as a metric.
 *   4. THE DRIVE NEVER WAITS. Flushing is deferred; `record` returns immediately.
 *
 * IT IS NOT A GENERAL REDACTOR, and it does not try to be. It applies exactly one control, at the
 * last moment before serialization: {@link OTEL_SPAN_ATTRIBUTE_ALLOWLIST}, a CLOSED list of span and
 * span-event attribute keys. Everything else is stripped and counted. That control is load-bearing
 * rather than belt-and-braces, because the upstream mapping deliberately carries payload that is
 * correct for an in-process sink and must never cross a network boundary: `pointSpan` spreads the
 * whole `event.data` (so `memory.recalled` carries `contextPack.query`, the projected user goal), and
 * `toolSpan` attaches `started.data` and `finished.data` as span events (the full tool arguments and
 * results). A denylist would fail open the first time someone added a field upstream; this fails
 * closed.
 *
 * The Future AGI sink (`futureagi-tracing.ts`) reuses this transport through `encodeTrace`, `retry`
 * and `requestTimeoutMs`: same buffering and exit flush, its own request shape. The encoding contract
 * and the POST with its retry policy are in `otel-egress-delivery.ts`.
 */

import { createHash } from "node:crypto"; import { omegaVersion } from "./omega-version.js";
import { DEFAULT_OTEL_SERVICE_NAME, OTEL_SPAN_ATTRIBUTE_ALLOWLIST, withoutSessionAliases } from "./otel-attribute-allowlist.js";
import {
  DEFAULT_RETRY_POLICY,
  postWithRetry,
  type OtelEgressEncodeContext,
  type OtelEgressEncodedRequest,
  type OtelEgressEncodedTrace,
  type OtelEgressRetryPolicy
} from "./otel-egress-delivery.js";
import { toOtelSpans } from "./otel-export.js";
import { encodeOtlpProtobuf } from "./otel-protobuf.js";
import { genAiTextAttr } from "./otel-genai-spans.js";
import type { OtlpAnyValue, OtlpKeyValue, OtlpSpan } from "./otel-export.js";
import type { TraceEvent, TraceSink } from "./types.js";
import { updateOpenCalls } from "./trace-call-lifecycle.js";
import { continuationBatch, continuationSpan, forgetContinuations } from "./otel-egress-continuation.js";
import { genAiContentBySpan, genAiEvaluationEventsBySpan } from "./otel-genai-content.js";
import { registerTraceEventDetailConsumer, releaseTraceEventDetail } from "./trace-detail.js";
import { startOtelGenAiMetrics } from "./otel-genai-metrics.js";
import { recordOtelLogsDropped, recordOtelLogsExported } from "./otel-egress-stats.js";

export type { OtelEgressEncodeContext, OtelEgressEncodedRequest, OtelEgressEncodedTrace, OtelEgressRetryPolicy };
// Keep the custom encoder/retry JSON contract; only default OTLP requests carry binary bodies.
type OtelTransportRequest = OtelEgressEncodedRequest & { readonly protobufBody?: Uint8Array<ArrayBuffer> };

/** The wire envelope a standard OTLP/HTTP collector accepts at `/v1/traces`. */
export interface OtlpTraceExportRequest {
  /**
   * One entry per resource. `OtelEgressSink` sends exactly one, holding the `service.name`,
   * `service.version` and `telemetry.sdk.name` attributes and a single `@omega/core` scope.
   */
  readonly resourceSpans: readonly {
    readonly resource: { readonly attributes: readonly OtlpKeyValue[] };
    readonly scopeSpans: readonly {
      readonly scope: { readonly name: string; readonly version: string };
      readonly spans: readonly OtlpSpan[];
    }[];
  }[];
}

/** The wire envelope a standard OTLP/HTTP collector accepts at `/v1/logs`. */
export interface OtlpLogsExportRequest {
  readonly resourceLogs: readonly {
    readonly resource: { readonly attributes: readonly OtlpKeyValue[] };
    readonly scopeLogs: readonly {
      readonly scope: { readonly name: string; readonly version: string };
      readonly logRecords: readonly OtlpLogRecord[];
    }[];
  }[];
}

/** One structured OTLP log record derived from one safe Omega trace event. */
export interface OtlpLogRecord {
  readonly timeUnixNano: string;
  readonly observedTimeUnixNano: string;
  readonly severityNumber: number;
  readonly severityText: "INFO" | "WARN" | "ERROR";
  readonly body: OtlpAnyValue;
  readonly attributes: readonly OtlpKeyValue[];
  readonly traceId: string;
  readonly spanId: string;
}

/**
 * Why a span never reached the collector. Every drop lands in exactly one bucket. `closed` counts the
 * events still buffered when the sink was closed and every event recorded after.
 */
export type OtelEgressDropReason = "queue_full" | "post_failed" | "sampled_out" | "kind_excluded" | "closed";

export { DEFAULT_OTEL_SERVICE_NAME, OTEL_SPAN_ATTRIBUTE_ALLOWLIST } from "./otel-attribute-allowlist.js";

/**
 * Counters returned by `OtelEgressSink.stats()`. Each call returns a fresh snapshot; the counters only
 * grow, except `queued`.
 */
export interface OtelEgressStats {
  /** Events accepted into the queue. */ readonly recorded: number;
  /** SPANS the collector acknowledged: not the unit of `recorded`, so read loss from `exportedEvents` and `droppedEvents`. */
  readonly exported: number;
  /** Drops by reason, in events except `post_failed`, which counts the spans of failed POSTs. Prefer `droppedEvents`. */
  readonly dropped: Readonly<Record<OtelEgressDropReason, number>>;
  /** Recorded events whose whole delivery the collector acknowledged (or that map to no span): the unit of `recorded`. */
  readonly exportedEvents: number;
  /** Drops by reason, all in events; a batch with any failed POST counts all its events as `post_failed`. After `flush()`, `recorded` = `exportedEvents` + `queue_full` + `post_failed` + `closed` + `queued`. */
  readonly droppedEvents: Readonly<Record<OtelEgressDropReason, number>>;
  /** Failed HTTP post attempts, including ones a later retry recovered; a delivered trace can still add to it. */
  readonly failedPosts: number;
  /** Events waiting in the queue right now. */
  readonly queued: number;
  /** Span attributes withheld because they were not on {@link OTEL_SPAN_ATTRIBUTE_ALLOWLIST}; non-zero is normal: it counts what did NOT leave. */
  readonly attributesDropped: number;
  /** Structured log records acknowledged by the collector. */
  readonly logsExported: number;
  /** Structured log records dropped after a failed log POST. */
  readonly logsDropped: number;
}

/**
 * Options for `OtelEgressSink`. Only `endpoint` is required.
 *
 * `resolveOtelEgressFromEnv` builds these from the standard OpenTelemetry variables:
 * `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` (or `OTEL_EXPORTER_OTLP_ENDPOINT`),
 * `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME`, `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG`, and the Omega-only
 * `OMEGA_OTEL_MAX_QUEUE`, `OMEGA_OTEL_BATCH_SIZE`, `OMEGA_OTEL_FLUSH_MS` and `OMEGA_OTEL_MAX_TRACE_AGE_MS`, and the request timeout from
 * `OTEL_EXPORTER_OTLP_TRACES_TIMEOUT` (or `OTEL_EXPORTER_OTLP_TIMEOUT`).
 */
export interface OtelEgressOptions {
  /** Opt in to redacted message/tool content (16 KiB UTF-8 per attribute). Default false; ignored with encodeTrace. */
  readonly captureMessageContent?: boolean;
  /**
   * Collector base endpoint or full traces URL. `/v1/traces` is appended when absent, unless
   * {@link OtelEgressOptions.appendTracesPath} is false.
   */
  readonly endpoint: string;
  /** A signal-specific OTLP/HTTP logs URL. When set, `logsEnabled` is true unless explicitly disabled. */
  readonly logsEndpoint?: string;
  /** Whether to emit OTLP log records for the buffered trace events. */
  readonly logsEnabled?: boolean;
  /** Headers for the logs signal; defaults to `headers` when omitted. */
  readonly logsHeaders?: Readonly<Record<string, string>>;
  /** Whether `logsEndpoint` is a complete URL rather than a collector base URL. */
  readonly appendLogsPath?: boolean;
  /**
   * Default OTLP encoding only; custom `encodeTrace` requests stay JSON.
   * @default "http/json"
   */
  readonly protocol?: "http/json" | "http/protobuf";
  /**
   * Whether to append `/v1/traces` to `endpoint` when it does not already end with it. Pass false to
   * post to `endpoint` exactly as given, which is what `resolveOtelEgressFromEnv` does for
   * `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, as the OpenTelemetry specification requires.
   *
   * @default true
   */
  readonly appendTracesPath?: boolean;
  /** Collector authentication headers supplied to the HTTP transport. Review span attributes separately for sensitive values. */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * The `service.name` resource attribute on every export.
   *
   * @default DEFAULT_OTEL_SERVICE_NAME ("omega")
   */
  readonly serviceName?: string;
  /**
   * The `service.version` resource attribute, also used as the instrumentation scope version.
   *
   * @default this Omega release
   */
  readonly serviceVersion?: string;
  /**
   * The most spans one POST carries. A trace with more spans is sent as several POSTs, each retried
   * once on its own.
   *
   * It bounds the request size only; it never triggers a flush. Spans are paired from the whole
   * trace before they are split, so a split trace still carries real durations. (A size-triggered
   * flush is what once broke pairing: delivery is driven by trace COMPLETION, with
   * {@link OtelEgressOptions.maxQueue} as the bound.) Values below 1 count as 1.
   *
   * @default 128
   */
  readonly batchSize?: number;
  /**
   * How long one POST attempt may take, in milliseconds, before it is aborted and counted as a failed
   * post. Each POST is tried up to {@link OtelEgressOptions.retry}'s `maxAttempts` times (twice by
   * default), so a collector that accepts the connection and never answers holds one POST for up to
   * that many times this, plus any backoff. The POSTs of a trace larger than
   * {@link OtelEgressOptions.batchSize} are sent one after another, so such a trace can hold
   * {@link OtelEgressSink.flush} for up to that many POSTs times that. A value that is not a positive
   * finite number falls back to the default. The Future AGI sink passes 5000.
   *
   * @default 10000
   */
  readonly requestTimeoutMs?: number;
  /**
   * How long a trace may sit IDLE — no new events — before it is shipped without waiting for a
   * terminal event. Not a wall-clock ticker over live traces.
   *
   * With the default encoding, only a trace with no model or tool call still open counts as idle: a
   * `model.requested` or `tool.started` still waiting for its response, failure or finish keeps the
   * trace held, so a model call slower than this interval is not split mid-call. A run-terminal event
   * releases every open call of that run. An open trace is still sent at
   * {@link OtelEgressOptions.maxTraceAgeMs}, by {@link OtelEgressSink.flush},
   * or at process exit. With {@link OtelEgressOptions.encodeTrace} set, an idle trace is offered to
   * the encoder, which may hold the start of an open call back instead.
   *
   * MEASURED: a plain interval flush shipped a partial trace mid-turn and the second model span came
   * back `Status: Unset` with `endTime === startTime`, because its `model.responded` had not happened
   * yet. Almost every real turn outlives a five-second interval, so a naive ticker would have made
   * zero-duration spans the normal case — the exact defect the row exists to close.
   *
   * @default 5000
   */
  readonly flushIntervalMs?: number;
  /**
   * Absolute ceiling on how long a trace may be held even while it is still active. The backstop for
   * a genuinely stuck run, and the reason a long-lived chat session cannot pin memory forever. `resolveOtelEgressFromEnv` reads it from `OMEGA_OTEL_MAX_TRACE_AGE_MS`. With the default encoding, the batch that carries the run's end re-sends its root span, finished, marked `omega.trace.continuation`.
   *
   * @default 300000
   */
  readonly maxTraceAgeMs?: number;
  /**
   * Hard ceiling on buffered events. Beyond it, the oldest buffered trace (by first-seen time) is
   * dropped whole, never single events, and every event it held counts as a `queue_full` drop.
   *
   * @default 100000
   */
  readonly maxQueue?: number;
  /**
   * Head sampling ratio in [0,1], applied PER TRACE so a sampled trace keeps all of its spans.
   *
   * A value of 1 or more keeps every trace; 0 or less keeps none. Dropped events count as
   * `sampled_out`.
   *
   * @default 1
   */
  readonly sampleRatio?: number;
  /**
   * Event kinds never exported. Token-level streaming draws from its own budget and is excluded by
   * default: streaming a span per token is how a $50/month observability bill becomes $5,000.
   *
   * A list you pass replaces the defaults rather than adding to them. Excluded events count as
   * `kind_excluded`.
   *
   * @default DEFAULT_OTEL_EXCLUDED_KINDS
   */
  readonly excludeKinds?: readonly string[];
  /**
   * Span attributes permitted on the wire. Defaults to {@link OTEL_SPAN_ATTRIBUTE_ALLOWLIST}. An
   * override is for tests and for a deployment that has reviewed its own additions; widening it is a
   * decision about what leaves the box, so it is explicit rather than a config string.
   *
   * @default OTEL_SPAN_ATTRIBUTE_ALLOWLIST
   */
  readonly attributeAllowlist?: ReadonlySet<string>;
  /**
   * Flush whatever is still queued when the process is about to exit. Default true.
   *
   * MEASURED, not assumed: without this a real `omega run` answered its question and exited with the
   * spans still in the queue, and the collector received NOTHING. A CLI turn is a short-lived process
   * whose whole trace is produced in the last second of its life, so a purely deferred flush is the
   * same as no egress at all for every non-daemon surface — which is most of the row.
   *
   * Tests pass false so a suite does not accumulate exit handlers.
   *
   * @default true
   */
  readonly flushOnExit?: boolean;
  /**
   * Replaces the request encoding for one trace. It receives every buffered event of the trace and
   * returns the POST bodies to send, each with the number of spans it carries (for the `exported`
   * counter). When it is set, the default OTLP mapping and {@link attributeAllowlist} are NOT applied:
   * the encoder owns what leaves the process. An encoder that throws counts every event of the trace
   * as a `post_failed` drop. The Future AGI sink uses it to send its own span shape.
   *
   * The second argument says whether this is the last chance to send (`final`, from {@link
   * OtelEgressSink.flush} and so the exit flush). When it is not, the encoder may return
   * `{ requests, hold }`: the `hold` events go back into the trace's buffer unsent, so a span whose
   * end has not arrived yet (a slow model or tool call that outlived `flushIntervalMs`) is sent once,
   * whole, instead of split in two.
   *
   * @default the OTLP GenAI mapping, filtered by the allowlist, in one body
   */
  readonly encodeTrace?: (
    events: readonly TraceEvent[],
    context: OtelEgressEncodeContext
  ) => readonly OtelEgressEncodedRequest[] | OtelEgressEncodedTrace;
  /**
   * Called with the events the sink drops before any encoding has seen them: a trace evicted by
   * {@link maxQueue} (`queue_full`), an excluded kind or a sampled-out trace, and the events still
   * buffered at, or recorded after, {@link OtelEgressSink.close} (`closed`). An error it throws is
   * ignored. The Future AGI sink uses it to let go of the run content attached to those events.
   */
  readonly onDrop?: (events: readonly TraceEvent[], reason: OtelEgressDropReason) => void;
  /**
   * How a failed POST is retried. The default is today's behaviour: two attempts, no delay, any
   * failure retried.
   *
   * @default { maxAttempts: 2, backoffMs: 0, retryOn: "any" }
   */
  readonly retry?: OtelEgressRetryPolicy;
  /**
   * Waits between retry attempts, injected for tests.
   *
   * @default a `setTimeout` promise
   */
  readonly sleep?: (ms: number) => Promise<void>;
  /**
   * Injected for tests.
   *
   * When absent, the global `fetch`, read once when the sink is constructed.
   */
  readonly fetch?: typeof globalThis.fetch;
  /**
   * Clock in epoch milliseconds, injected for tests. It stamps when a trace was first and last seen,
   * which the idle (`flushIntervalMs`) and age (`maxTraceAgeMs`) checks compare against.
   *
   * @default Date.now
   */
  readonly now?: () => number;
}

/**
 * The kinds that END a run and release all its open calls.
 *
 * A trace is held until one of these arrives, because the span transform pairs started/finished
 * events WITHIN whatever list it is handed. Splitting a run across two POSTs was measured to emit a
 * model span and a tool span with `endTime === startTime` — every duration zero — which is precisely
 * the "structurally 0" class of defect this program exists to remove, reintroduced by the transport.
 */
export const OTEL_RUN_TERMINAL_KINDS: ReadonlySet<string> = new Set([
  "run.finished",
  "run.failed",
  "run.cancelled"
]);

/** Kinds excluded unless a caller deliberately overrides. Token-granular streaming, by name. */
export const DEFAULT_OTEL_EXCLUDED_KINDS: readonly string[] = [
  "model.stream.delta",
  "model.stream.token",
  "model.stream.chunk"
];

const DEFAULT_BATCH_SIZE = 128;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_FLUSH_INTERVAL_MS = 5_000;
const DEFAULT_MAX_QUEUE = 100_000;
const DEFAULT_MAX_TRACE_AGE_MS = 300_000;

// Environment-only policy: explicit sinks (including custom encoders) keep their options contract.
const parentBasedSinks = new WeakSet<OtelEgressSink>();
const genAiMetrics = new WeakMap<OtelEgressSink, NonNullable<ReturnType<typeof startOtelGenAiMetrics>>>();

/** One trace's buffered events, and the model or tool calls in it that are still open. */
interface TraceBuffer {
  events: TraceEvent[];
  firstSeenMs: number;
  lastSeenMs: number;
  openCalls: TraceEvent[];
}

/** A child agent ending must not discard its enclosing workflow's remote parent context. */
function hasOpenRemoteRun(events: readonly TraceEvent[]): boolean {
  const ended = new Set(events.filter((event) => OTEL_RUN_TERMINAL_KINDS.has(event.kind) ||
    event.kind === "workflow.finished" || event.kind === "workflow.failed").map((event) => event.runId));
  return events.some((event) => (event.kind === "run.started" || event.kind === "workflow.started") &&
    Object.hasOwn(event.data, "traceParent") && event.data.traceParent !== undefined && !ended.has(event.runId));
}

/**
 * OMEGA IDS ARE NOT OTLP IDS, and a real collector says so by rejecting the batch.
 *
 * `tracing.ts` mints `span_<8 hex>` for spans and Omega's own `trace_...` for traces, which are
 * readable and stable and exactly right for the in-process consumers that already depend on them.
 * The OTLP wire format is stricter: a trace id is 32 lowercase hex characters and a span id is 16,
 * both non-zero. Posting the Omega forms produced an accepted-looking `200 {"partialSuccess":{}}`
 * with nothing ingested — the failure mode that makes "we ship OTLP" true on paper and false in a
 * collector.
 *
 * Normalizing here rather than in `toOtelSpans` is deliberate: the transform's existing consumers
 * read those ids, and changing them would be a breaking change to satisfy a transport. The wire is
 * the only place the wire's rules apply.
 *
 * SHA-256 truncation gives a deterministic, uniformly distributed mapping, so the same Omega id
 * always yields the same OTLP id — which is what preserves parent/child linkage, since a child's
 * `parentSpanId` and its parent's `spanId` are the same input string and therefore the same output.
 *
 * Valid non-zero lowercase W3C ids pass through unchanged; only local or invalid ids are hashed.
 * @param value - An Omega or W3C trace or span id.
 * @param hexChars - 32 for a trace id, 16 for a span id.
 * @returns The lowercase hex OTLP id, never all zeros. The same input always gives the same id.
 */
export function toOtlpWireId(value: string, hexChars: 16 | 32): string {
  if (value.length === hexChars && /^[0-9a-f]+$/.test(value) && !/^0+$/.test(value)) return value;
  const digest = createHash("sha256").update(value).digest("hex").slice(0, hexChars);
  // An all-zero id is invalid in OTLP and means "absent". Astronomically unlikely, cheap to exclude.
  return /^0+$/.test(digest) ? digest.slice(0, hexChars - 1) + "1" : digest;
}

/**
 * Append the standard traces path unless the operator already pointed at a signal-specific URL.
 *
 * @param endpoint - A collector base URL or a full traces URL. Trailing slashes are removed.
 * @returns The URL ending in `/v1/traces`.
 */
export function resolveTracesUrl(endpoint: string): string {
  const trimmed = endpoint.replace(/\/+$/, "");
  return trimmed.endsWith("/v1/traces") ? trimmed : `${trimmed}/v1/traces`;
}

/** Append the standard logs path to a collector base URL. */
export function resolveLogsUrl(endpoint: string): string {
  const trimmed = endpoint.replace(/\/+$/, "");
  return trimmed.endsWith("/v1/logs") ? trimmed : `${trimmed}/v1/logs`;
}

/**
 * Deterministic per-TRACE sampling decision.
 *
 * Hashing the trace id rather than flipping a coin per span is what makes a sampled trace complete:
 * every span of one trace decides identically, so a collector never receives an orphan child whose
 * parent was sampled away. Tail sampling is the collector's job, not ours.
 *
 * @param traceId - The trace id to hash.
 * @param ratio - Sampling ratio. 1 or more keeps every trace; 0 or less keeps none.
 * @returns Whether the trace is kept. The same id and ratio always give the same answer.
 */
export function traceIsSampled(traceId: string, ratio: number): boolean {
  if (ratio >= 1) return true;
  if (ratio <= 0) return false;
  let hash = 2166136261;
  for (let index = 0; index < traceId.length; index += 1) {
    hash ^= traceId.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return ((hash >>> 8) % 10_000) / 10_000 < ratio;
}

/**
 * A `TraceSink` that batches events and POSTs them to an OTLP/HTTP collector.
 *
 * Construct through {@link resolveOtelEgressFromEnv} in product code; the explicit constructor exists
 * for tests and for a caller that already holds a validated configuration.
 */
export class OtelEgressSink implements TraceSink {
  private readonly url: string;
  private readonly logsUrl: string | undefined;
  private readonly logsEnabled: boolean;
  private readonly protobuf: boolean;
  private readonly headers: Record<string, string>;
  private readonly logsHeaders: Record<string, string>;
  private readonly batchSize: number;
  private readonly requestTimeoutMs: number;
  private readonly flushIntervalMs: number;
  private readonly maxQueue: number;
  private readonly sampleRatio: number;
  // Separate from delivery buffers: a flush or a child run ending must not resample a live trace.
  private readonly samplingDecisions = new Map<string, { sampled: boolean; runId: string; completed: boolean }>();
  // Parent-based only: events of a trace whose start has not arrived, held until its decision is known.
  private readonly pendingSample = new Map<string, TraceEvent[]>();
  private pendingCount = 0;
  private readonly excludeKinds: ReadonlySet<string>;
  private readonly doFetch: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly serviceName: string;
  private readonly serviceVersion: string;
  private readonly attributeAllowlist: ReadonlySet<string>;
  private readonly maxTraceAgeMs: number;
  private readonly encodeTrace: OtelEgressOptions["encodeTrace"];
  private readonly releaseDetail: (() => void) | undefined;
  private readonly detailRuns = new Set<string>(); // Admit only runs actually routed here; survive mid-run flushes.
  private readonly onDrop: OtelEgressOptions["onDrop"];
  private readonly retry: OtelEgressRetryPolicy;
  private readonly sleep: (ms: number) => Promise<void>;

  /**
   * Events buffered PER TRACE, not one flat list. See {@link OTEL_RUN_TERMINAL_KINDS}: a trace is
   * emitted whole so its spans pair and carry real durations.
   */
  private readonly traces = new Map<string, TraceBuffer>();
  /** Tombstones for traces evicted by `queue_full` so late events never export as orphan fragments. */
  private readonly evictedTraces = new Set<string>();
  private queueFullWarned = false;
  private queuedCount = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private beforeExitHandler: (() => void) | undefined;
  /** Set by {@link close}: the sink takes no more events. */
  private closed = false;
  /**
   * Every delivery that has taken traces out of the buffer and not yet settled: a completed trace's
   * own POST, an idle sweep, or a flush pass. {@link flush} waits on all of them.
   */
  private readonly inFlight = new Set<Promise<void>>();

  private recorded = 0;
  private exported = 0;
  private failedPosts = 0;
  private attributesDropped = 0;
  private logsExported = 0;
  private logsDropped = 0;
  private readonly drops: Record<OtelEgressDropReason, number> = { queue_full: 0, post_failed: 0, sampled_out: 0, kind_excluded: 0, closed: 0 };
  /** Same reasons as {@link drops}, but `post_failed` counts events too, so loss reads in the unit of `recorded`. */
  private readonly droppedEvents: Record<OtelEgressDropReason, number> = {
    queue_full: 0, post_failed: 0, sampled_out: 0, kind_excluded: 0, closed: 0
  };
  private exportedEvents = 0;
  // Counted once per delivered batch in `deliver`.

  /**
   * Resolves the traces URL (see `resolveTracesUrl`) and every default, and registers a `beforeExit`
   * handler that flushes the queue unless `flushOnExit` is false. It sends nothing until an event is
   * recorded.
   *
   * @param options - Collector endpoint, headers and queue settings.
   */
  constructor(options: OtelEgressOptions) {
    // `appendTracesPath: false` posts to the endpoint verbatim, trailing slash included (OTel spec).
    this.url = options.appendTracesPath === false ? options.endpoint : resolveTracesUrl(options.endpoint);
    this.logsUrl = options.logsEndpoint === undefined ? undefined
      : options.appendLogsPath === false ? options.logsEndpoint : resolveLogsUrl(options.logsEndpoint);
    this.logsEnabled = this.logsUrl !== undefined && (options.logsEnabled === true || options.logsEnabled === undefined);
    this.headers = { ...(options.headers ?? {}) };
    this.logsHeaders = { ...(options.logsHeaders ?? options.headers ?? {}) };
    this.protobuf = options.protocol === "http/protobuf";
    this.batchSize = Math.max(1, Math.floor(options.batchSize ?? DEFAULT_BATCH_SIZE));
    const timeout = options.requestTimeoutMs;
    // 0 would abort every POST at once and a negative value makes AbortSignal.timeout throw.
    this.requestTimeoutMs =
      timeout !== undefined && Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_REQUEST_TIMEOUT_MS;
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.maxQueue = options.maxQueue ?? DEFAULT_MAX_QUEUE;
    this.sampleRatio = options.sampleRatio ?? 1;
    this.excludeKinds = new Set(options.excludeKinds ?? DEFAULT_OTEL_EXCLUDED_KINDS);
    this.doFetch = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? ((): number => Date.now());
    this.serviceName = options.serviceName ?? DEFAULT_OTEL_SERVICE_NAME;
    this.serviceVersion = options.serviceVersion ?? omegaVersion();
    this.attributeAllowlist = withoutSessionAliases(options.attributeAllowlist ?? OTEL_SPAN_ATTRIBUTE_ALLOWLIST);
    this.maxTraceAgeMs = options.maxTraceAgeMs ?? DEFAULT_MAX_TRACE_AGE_MS;
    this.encodeTrace = options.encodeTrace;
    this.releaseDetail = options.captureMessageContent === true && !options.encodeTrace ? registerTraceEventDetailConsumer((event) => this.detailRuns.has(event.runId)) : undefined;
    this.onDrop = options.onDrop;
    this.retry = options.retry ?? DEFAULT_RETRY_POLICY;
    this.sleep = options.sleep ?? ((ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)));

    if (options.flushOnExit ?? true) {
      // `beforeExit` fires when the loop drains and CAN schedule async work, so the POST completes and
      // the process then exits normally. `exit` cannot: it is synchronous-only, which is why the
      // deferred-only design lost every CLI trace. A SIGKILL still loses the queue, and that is stated
      // rather than papered over: telemetry is not a system of record.
      this.beforeExitHandler = (): void => {
        void this.flush();
      };
      process.on("beforeExit", this.beforeExitHandler);
    }
  }

  /**
   * Invariant 1 and 4 live here: this never throws and never awaits a network call. It returns as
   * soon as the event is queued. A run-terminal event (`run.finished`, `run.failed`, `run.cancelled`)
   * starts the POST of its own trace unless another run in that trace still has an open call. Other
   * traces are sent once idle or too old (the timer), or by {@link flush}. A custom encoder decides
   * which events to hold back itself.
   *
   * @param event - The trace event. Excluded kinds, sampled-out traces and every event after
   * {@link close} are counted, not queued.
   */
  record(event: TraceEvent): void {
    try {
      if (this.closed) {
        this.drop([event], "closed");
        return;
      }
      try { genAiMetrics.get(this)?.record(event); } catch { /* Metrics cannot interrupt trace recording. */ }
      if (this.excludeKinds.has(event.kind)) {
        this.drop([event], "kind_excluded");
        return;
      }
      const sampled = this.isSampled(event);
      if (sampled === undefined) {
        this.defer(event);
        return;
      }
      // Events that arrived before this trace's decision follow it, in their order, ahead of this one.
      const early = this.pendingSample.get(event.traceId);
      if (early !== undefined) {
        this.pendingSample.delete(event.traceId);
        this.pendingCount -= early.length;
        for (const held of early) if (sampled) this.record(held); else this.drop([held], "sampled_out");
      }
      // Logs are an independent OTel signal: trace sampling must not erase the operator's log stream.
      if (!sampled && !this.logsEnabled) {
        this.drop([event], "sampled_out");
        return;
      }
      this.recorded += 1;
      if (this.evictedTraces.has(event.traceId)) {
        this.drop([event], "queue_full");
        return;
      }
      if (OTEL_RUN_TERMINAL_KINDS.has(event.kind)) this.detailRuns.delete(event.runId);
      else if (this.releaseDetail && event.kind !== "eval.case.finished") this.detailRuns.add(event.runId);

      // A late case result needs no retained root: its single-event batch maps to an evaluate child.
      let buffer = this.traces.get(event.traceId);
      if (buffer === undefined) {
        buffer = { events: [], firstSeenMs: this.now(), lastSeenMs: this.now(), openCalls: [] };
        this.traces.set(event.traceId, buffer);
      }
      buffer.events.push(event);
      buffer.lastSeenMs = this.now();
      updateOpenCalls(buffer.openCalls, event, buffer.events);
      this.queuedCount += 1;
      this.enforceQueueBound();

      // A completed run releases its own calls. If another run shares this trace, keep its open
      // calls whole too. A custom encoder decides for itself which events to hold back.
      if (OTEL_RUN_TERMINAL_KINDS.has(event.kind) &&
          (this.encodeTrace !== undefined || (buffer.openCalls.length === 0 && !hasOpenRemoteRun(buffer.events)))) {
        const completed = this.takeTrace(event.traceId);
        if (completed !== undefined) this.track(this.deliver(completed.events, false, completed.firstSeenMs));
        if (this.traces.size === 0) this.clearTimer();
        return;
      }
      // A trace that never terminates — a long-lived chat session, a crashed run — must not be held
      // forever. The interval flush ships what exists; those spans may lack their pair, and that is a
      // deliberate second-best rather than an unbounded wait.
      this.scheduleFlush();
    } catch {
      // A telemetry sink may not be the reason a drive fails. There is nowhere safe to report from
      // here, which is exactly why every countable failure above is counted before it can throw.
    }
  }

  /** Parent-based: holds an event until its trace's start decides; past the bound, settles the oldest held trace. */
  private defer(event: TraceEvent): void {
    const held = this.pendingSample.get(event.traceId) ?? [];
    held.push(event);
    this.pendingSample.set(event.traceId, held);
    this.pendingCount += 1;
    if (this.pendingCount > Math.max(1, this.maxQueue)) this.settlePending(1);
  }

  /** Decides held traces that never saw a start by the root sampler, and keeps that decision for their later events. */
  private settlePending(limit = Number.POSITIVE_INFINITY): void {
    for (const [traceId, held] of [...this.pendingSample].slice(0, limit)) {
      this.pendingSample.delete(traceId);
      this.pendingCount -= held.length;
      const sampled = traceIsSampled(traceId, this.sampleRatio);
      this.samplingDecisions.set(traceId, { sampled, runId: "", completed: false });
      for (const event of held) if (sampled) this.record(event); else this.drop([event], "sampled_out");
    }
  }

  private isTraceSampled(traceId: string): boolean {
    return this.samplingDecisions.get(traceId)?.sampled ?? traceIsSampled(traceId, this.sampleRatio);
  }

  /** `undefined`: parent-based and this trace's start has not arrived yet. */
  private isSampled(event: TraceEvent): boolean | undefined {
    if (!parentBasedSinks.has(this)) return traceIsSampled(event.traceId, this.sampleRatio);
    let decision = this.samplingDecisions.get(event.traceId);
    if (decision === undefined) {
      const sampled = traceIsSampled(event.traceId, this.sampleRatio);
      if (event.kind !== "run.started" && event.kind !== "workflow.started") return undefined;
      const parent = Object.hasOwn(event.data, "traceParent") ? event.data.traceParent : undefined;
      decision = {
        sampled: parent !== null && typeof parent === "object" && !Array.isArray(parent) &&
          Object.hasOwn(parent, "sampled") && typeof parent.sampled === "boolean" ? parent.sampled : sampled,
        runId: event.runId, completed: false
      };
      // Bound even sampled-out or abandoned traces; retire completed decisions first. The bound is
      // well above the delivery queue so an active trace's decision is not lost under normal pressure.
      if (this.samplingDecisions.size >= Math.max(1024, 16 * this.maxQueue)) {
        let oldest = this.samplingDecisions.keys().next().value;
        for (const [traceId, candidate] of this.samplingDecisions) {
          if (candidate.completed) { oldest = traceId; break; }
        }
        if (oldest !== undefined) this.samplingDecisions.delete(oldest);
      }
      this.samplingDecisions.set(event.traceId, decision);
    }
    if (event.runId === decision.runId && (OTEL_RUN_TERMINAL_KINDS.has(event.kind) ||
        event.kind === "workflow.finished" || event.kind === "workflow.failed")) {
      decision.completed = true; // Late spans keep the same decision until this cache entry retires.
    }
    return decision.sampled;
  }

  /**
   * Invariant 2 and 3: bounded, and the overflow is counted rather than hidden. The OLDEST trace is
   * evicted whole — evicting individual events would leave a half-trace whose spans cannot pair,
   * which is a worse thing to ship than nothing.
   */
  private rememberEvictedTrace(traceId: string): void {
    const tombstoneLimit = Math.max(4_096, this.maxQueue);
    if (this.evictedTraces.size >= tombstoneLimit) {
      const oldestTombstone = this.evictedTraces.values().next().value;
      if (oldestTombstone !== undefined) this.evictedTraces.delete(oldestTombstone);
    }
    this.evictedTraces.add(traceId);
  }

  private enforceQueueBound(): void {
    while (this.queuedCount > this.maxQueue) {
      const oldest = this.oldestTraceId();
      if (oldest === undefined) break;
      const evicted = this.traces.get(oldest);
      this.traces.delete(oldest);
      this.rememberEvictedTrace(oldest);
      const lost = evicted?.events ?? [];
      this.queuedCount -= lost.length;
      this.drop(lost, "queue_full");
      if (!this.queueFullWarned) {
        this.queueFullWarned = true;
        console.warn(
          `[OtelEgressSink] Queue limit (${this.maxQueue} events) exceeded; evicted trace ${oldest} (${lost.length} events). Increase OMEGA_OTEL_MAX_QUEUE to buffer more concurrent runs.`
        );
      }
    }
  }

  /** Count events dropped before any encoding saw them, and tell `onDrop`. Never throws. */
  private drop(events: readonly TraceEvent[], reason: OtelEgressDropReason): void {
    this.drops[reason] += events.length; this.droppedEvents[reason] += events.length;
    if (this.logsEnabled && reason !== "sampled_out") {
      this.logsDropped += events.length;
      recordOtelLogsDropped(events.length);
    }
    if (this.releaseDetail) for (const event of events) releaseTraceEventDetail(event);
    if (reason === "queue_full" || reason === "closed") for (const event of events) this.detailRuns.delete(event.runId);
    if (this.onDrop === undefined || events.length === 0) return;
    try {
      this.onDrop(events, reason);
    } catch {
      // A consumer's bug may not become the drive's failure (invariant 1).
    }
  }

  private oldestTraceId(): string | undefined {
    let oldestId: string | undefined;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [traceId, buffer] of this.traces) {
      if (buffer.firstSeenMs < oldestAt) {
        oldestAt = buffer.firstSeenMs;
        oldestId = traceId;
      }
    }
    return oldestId;
  }

  /**
   * Deliver every buffered trace, one POST per trace so each arrives whole, and resolve only when
   * every delivery already under way has settled too.
   *
   * Safe to call concurrently. A call that lands while another delivery is posting waits for it and
   * then ships whatever was buffered meanwhile, repeating until nothing is buffered or in flight, so
   * a trace recorded before the call is never left behind in the queue.
   */
  async flush(): Promise<void> {
    this.settlePending();
    while (this.traces.size > 0 || this.inFlight.size > 0) {
      if (this.traces.size > 0) {
        this.clearTimer();
        const batches = [...this.traces.values()].map((buffer) => buffer.events);
        this.traces.clear();
        this.queuedCount = 0;
        this.track((async () => {
          for (const batch of batches) {
            await this.deliver(batch, true);
          }
        })());
      }
      await Promise.all([...this.inFlight]);
    }
    await genAiMetrics.get(this)?.flush();
  }

  /** Remove one trace from the buffer and return it, or undefined when none is buffered. */
  private takeTrace(traceId: string): { events: TraceEvent[]; firstSeenMs: number } | undefined {
    const buffer = this.traces.get(traceId);
    if (buffer === undefined) return undefined;
    this.traces.delete(traceId);
    this.queuedCount -= buffer.events.length;
    return buffer;
  }

  /**
   * Put events an encoder held back into their trace's buffer, ahead of any event that arrived while
   * the trace was being delivered, keeping when the trace was first seen so the queue bound still
   * evicts the oldest trace first. Arms the timer so they are offered again.
   */
  private rebuffer(events: readonly TraceEvent[], firstSeenMs: number): void {
    if (this.closed) {
      this.drop(events, "closed");
      return;
    }
    const touched = new Set<string>();
    for (const event of events) {
      const buffer = this.traces.get(event.traceId);
      if (buffer === undefined) {
        this.traces.set(event.traceId, { events: [event], firstSeenMs, lastSeenMs: this.now(), openCalls: [] });
      } else {
        buffer.events.push(event);
        buffer.firstSeenMs = Math.min(buffer.firstSeenMs, firstSeenMs);
      }
      touched.add(event.traceId);
      this.queuedCount += 1;
    }
    // Held events go back beside any that arrived meanwhile: restore time order within the trace.
    for (const traceId of touched) {
      const buffer = this.traces.get(traceId);
      if (buffer === undefined) continue;
      buffer.events.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
      // Recount the open calls over the trace's buffered events, as `record` counts them.
      buffer.openCalls = [];
      for (const event of buffer.events) updateOpenCalls(buffer.openCalls, event, buffer.events);
    }
    this.enforceQueueBound();
    if (this.traces.size > 0) this.scheduleFlush();
  }

  /** Register a delivery so {@link flush} can wait for it. Never rejects: invariant 1. */
  private track(delivery: Promise<void>): void {
    const settled: Promise<void> = delivery
      .catch(() => {
        // `deliver` counts its own failures; nothing here may reach a caller.
      })
      .finally(() => {
        this.inFlight.delete(settled);
      });
    this.inFlight.add(settled);
  }

  /**
   * Stop the timers, drop the exit hook and end the sink. Flushes metrics, not traces: call {@link flush}
   * first to deliver traces and afterwards to await final metrics. Buffered and subsequently recorded events
   * are dropped and counted as `closed`; a POST already under way still completes.
   */
  close(): void {
    this.clearTimer();
    if (this.beforeExitHandler !== undefined) {
      process.off("beforeExit", this.beforeExitHandler);
      this.beforeExitHandler = undefined;
    }
    this.closed = true;
    const metrics = genAiMetrics.get(this);
    if (metrics) this.track(metrics.close());
    for (const held of this.pendingSample.values()) this.drop(held, "closed");
    this.pendingSample.clear();
    this.pendingCount = 0;
    this.samplingDecisions.clear();
    forgetContinuations(this);
    const buffered = [...this.traces.values()].flatMap((buffer) => buffer.events);
    this.traces.clear();
    this.evictedTraces.clear();
    this.queuedCount = 0;
    this.drop(buffered, "closed");
    this.detailRuns.clear();
    this.releaseDetail?.();
  }

  /**
   * A snapshot of the sink's counters: recorded, exported, dropped by reason, failed posts, queued
   * events and withheld attributes.
   *
   * @returns A new `OtelEgressStats` object; later activity does not change it.
   */
  stats(): OtelEgressStats {
    return {
      recorded: this.recorded,
      exported: this.exported,
      dropped: { ...this.drops },
      exportedEvents: this.exportedEvents, droppedEvents: { ...this.droppedEvents },
      failedPosts: this.failedPosts, queued: this.queuedCount,
      attributesDropped: this.attributesDropped,
      logsExported: this.logsExported, logsDropped: this.logsDropped
    };
  }

  private scheduleFlush(): void {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.track(this.sweepStaleTraces());
    }, this.flushIntervalMs);
    // A pending telemetry flush must not hold a CLI process open past its work.
    this.timer.unref?.();
  }

  /**
   * Ship only the traces that are IDLE or over the absolute age cap; leave live traces alone so they
   * can still pair their spans. Reschedules while any trace is still buffered.
   */
  private async sweepStaleTraces(): Promise<void> {
    const at = this.now();
    for (const traceId of [...this.traces.keys()]) {
      const buffer = this.traces.get(traceId);
      if (buffer === undefined) continue;
      // A trace waiting on a model or tool call is not idle: shipping it now would split that call.
      // An `encodeTrace` decides for itself what to hold back (the Future AGI sink holds open spans).
      const idle = (this.encodeTrace !== undefined || (buffer.openCalls.length === 0 && !hasOpenRemoteRun(buffer.events))) && at - buffer.lastSeenMs >= this.flushIntervalMs;
      const tooOld = at - buffer.firstSeenMs >= this.maxTraceAgeMs;
      if (!idle && !tooOld) continue;
      const taken = this.takeTrace(traceId);
      if (this.traces.size > 0) this.scheduleFlush();
      // Return held starts before another event; leave later traces buffered during the POST.
      if (taken !== undefined) await this.deliver(taken.events, false, taken.firstSeenMs, false);
    }
    if (this.traces.size > 0) this.scheduleFlush();
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /**
   * Encode and POST one trace's events. `final` is true only from {@link flush}; otherwise the encoder
   * may hold events back, and they return to the buffer before anything is posted.
   */
  private async deliver(batch: readonly TraceEvent[], final: boolean, firstSeenMs = this.now(), deferEncoding = true): Promise<void> {
    // Invariant 4: defer record's encoder work so the run returns first. Idle timers encode
    // immediately to return held starts before another event can take the trace's buffer.
    if (deferEncoding) await new Promise<void>((resolve) => setImmediate(resolve));
    const traceSampled = batch.length === 0 || this.isTraceSampled(batch[0]!.traceId);
    let requests: readonly OtelEgressEncodedRequest[] = [];
    let logBatch = batch;
    let sentEvents = batch.length; // Held events count when sent.
    let traceEncoded = true;
    try {
      if (traceSampled && this.encodeTrace !== undefined) {
        const encoded = this.encodeTrace(batch, { final });
        const trace = Array.isArray(encoded) ? undefined : (encoded as OtelEgressEncodedTrace);
        requests = trace === undefined ? (encoded as readonly OtelEgressEncodedRequest[]) : trace.requests;
        if (!final && trace?.hold !== undefined && trace.hold.length > 0) {
          const held = new Set(trace.hold);
          logBatch = batch.filter((event) => !held.has(event));
          sentEvents = logBatch.length;
          this.rebuffer(trace.hold, firstSeenMs);
        }
      } else if (traceSampled) {
        requests = this.encodeOtlp(batch);
      }
    } catch {
      // An unencodable batch is a drop, not a crash, and not an infinite retry. Logs still get
      // their independent chance to reach the collector.
      traceEncoded = false;
    } finally {
      if (this.releaseDetail) for (const event of batch) releaseTraceEventDetail(event);
    }
    let allDelivered = traceEncoded;
    for (const request of requests) if (request.spanCount > 0 && !(await this.post(request))) allDelivered = false;
    if (this.logsEnabled && this.logsUrl !== undefined && !(await this.postLogs(logBatch))) allDelivered = false;
    if (allDelivered) this.exportedEvents += sentEvents;
    else {
      if (!traceEncoded) this.drops.post_failed += sentEvents;
      this.droppedEvents.post_failed += sentEvents;
    }
  }

  /**
   * The default encoding: the OTLP GenAI mapping, filtered by the allowlist, in bodies of at most
   * `batchSize` spans. Spans are paired from the whole trace first; only finished spans are split.
   */
  private encodeOtlp(batch: readonly TraceEvent[]): OtelTransportRequest[] {
    const continued = continuationBatch(this, batch, { bound: this.maxQueue, now: this.now(), maxAgeMs: 4 * this.maxTraceAgeMs });
    const spans = toOtelSpans(continued.events).map((span) => continuationSpan(span, continued));
    if (spans.length === 0) return [];
    const content = this.releaseDetail ? genAiContentBySpan(continued.events) : undefined;
    const evaluations = genAiEvaluationEventsBySpan(batch, this.releaseDetail !== undefined);
    const filtered = spans.map((span) => this.withAllowedAttributes({ ...span,
      attributes: [...span.attributes, ...(content?.get(span.spanId) ?? [])],
      ...(evaluations.has(span.spanId) ? { events: [
        ...(span.events ?? []).filter((event) => event.name !== "gen_ai.evaluation.result"), ...evaluations.get(span.spanId)!
      ] } : {})
    }));
    const requests: OtelTransportRequest[] = [];
    for (let start = 0; start < filtered.length; start += this.batchSize) {
      const chunk = filtered.slice(start, start + this.batchSize);
      requests.push(this.protobuf
        ? { body: "", protobufBody: encodeOtlpProtobuf(this.envelope(chunk)), spanCount: chunk.length }
        : { body: JSON.stringify(this.envelope(chunk)), spanCount: chunk.length });
    }
    return requests;
  }

  /** POST one body under the retry policy, then count it as exported or as a `post_failed` drop. */
  private async post(request: OtelTransportRequest): Promise<boolean> {
    const binary = request.protobufBody;
    const headers: Record<string, string> = { "content-type": "application/json", ...this.headers };
    if (binary !== undefined) {
      for (const key of Object.keys(headers)) if (key.toLowerCase() === "content-type") delete headers[key];
      headers["content-type"] = "application/x-protobuf";
    }
    const outcome = await postWithRetry(this.url, headers, request.body, {
      // Adapt at fetch so retries/timeouts and custom JSON encoders keep their existing contract.
      fetch: binary === undefined ? this.doFetch : (url, init) => this.doFetch(url, { ...init, body: binary }),
      retry: this.retry,
      requestTimeoutMs: this.requestTimeoutMs,
      sleep: this.sleep
    });
    this.failedPosts += outcome.failedAttempts;
    if (outcome.delivered) this.exported += request.spanCount; else this.drops.post_failed += request.spanCount;
    return outcome.delivered;
  }

  /** Post the same bounded, redacted trace events as OTLP structured log records. */
  private async postLogs(events: readonly TraceEvent[]): Promise<boolean> {
    if (this.logsUrl === undefined || events.length === 0) return true;
    const records = this.logRecords(events);
    let allDelivered = true;
    for (let start = 0; start < records.length; start += this.batchSize) {
      const chunk = records.slice(start, start + this.batchSize);
      const headers: Record<string, string> = { "content-type": "application/json", ...this.logsHeaders };
      const outcome = await postWithRetry(this.logsUrl, headers, JSON.stringify(this.logsEnvelope(chunk)), {
        fetch: this.doFetch,
        retry: this.retry,
        requestTimeoutMs: this.requestTimeoutMs,
        sleep: this.sleep
      });
      this.failedPosts += outcome.failedAttempts;
      if (outcome.delivered) {
        this.logsExported += chunk.length;
        recordOtelLogsExported(chunk.length);
      } else {
        this.logsDropped += chunk.length;
        recordOtelLogsDropped(chunk.length);
        allDelivered = false;
      }
    }
    return allDelivered;
  }

  private logRecords(events: readonly TraceEvent[]): OtlpLogRecord[] {
    const sessions = new Map<string, string>();
    for (const event of events) {
      const sessionId = event.data.sessionId;
      if (typeof sessionId === "string" && sessionId !== "" && !sessions.has(event.runId)) sessions.set(event.runId, sessionId);
    }
    return events.map((event) => {
      const message = logMessage(event);
      const attributes: OtlpKeyValue[] = [];
      const addAttribute = (key: string, value: OtlpAnyValue): void => {
        if (this.attributeAllowlist.has(key)) attributes.push({ key, value });
        else this.attributesDropped += 1;
      };
      addAttribute("omega.run.id", { stringValue: event.runId });
      addAttribute("omega.trace.id", { stringValue: event.traceId });
      addAttribute("omega.event.kind", { stringValue: event.kind });
      if (sessions.has(event.runId)) addAttribute("session.id", { stringValue: sessions.get(event.runId)! });
      for (const [key, value] of Object.entries(event.data)) {
        if (!this.attributeAllowlist.has(key) || attributes.some((attribute) => attribute.key === key)) {
          this.attributesDropped += 1;
          continue;
        }
        const encoded = logAnyValue(value);
        if (encoded !== undefined) attributes.push({ key, value: encoded });
        else this.attributesDropped += 1;
      }
      const severity = logSeverity(event);
      return {
        timeUnixNano: isoToUnixNano(event.timestamp),
        observedTimeUnixNano: epochMillisToUnixNano(this.now()),
        severityNumber: severity.number,
        severityText: severity.text,
        body: { stringValue: message },
        attributes,
        traceId: toOtlpWireId(event.traceId, 32),
        spanId: toOtlpWireId(event.id, 16)
      };
    });
  }

  private logsEnvelope(logRecords: readonly OtlpLogRecord[]): OtlpLogsExportRequest {
    return {
      resourceLogs: [{
        resource: { attributes: [
          { key: "service.name", value: { stringValue: this.serviceName } },
          { key: "service.version", value: { stringValue: this.serviceVersion } },
          { key: "telemetry.sdk.name", value: { stringValue: "omega" } }
        ] },
        scopeLogs: [{ scope: { name: "@omega/core", version: this.serviceVersion }, logRecords }]
      }]
    };
  }

  /**
   * Put a span on the wire: normalize its ids into the OTLP formats, then strip every attribute
   * outside the allowlist and count what was stripped.
   *
   * Applied at the last moment before serialization so there is exactly ONE place where an attribute
   * can reach the wire, and it is a closed list. Span EVENTS carry attributes too and are filtered
   * the same way; an exemption there would be a hole with a different name.
   */
  private withAllowedAttributes(span: OtlpSpan): OtlpSpan {
    const keep = (attributes: readonly OtlpKeyValue[]): OtlpKeyValue[] => {
      const allowed: OtlpKeyValue[] = [];
      for (const attribute of attributes) {
        if (this.attributeAllowlist.has(attribute.key)) allowed.push(attribute);
        else this.attributesDropped += 1;
      }
      return allowed;
    };
    return {
      ...span,
      traceId: toOtlpWireId(span.traceId, 32),
      spanId: toOtlpWireId(span.spanId, 16),
      ...(span.parentSpanId !== undefined ? { parentSpanId: toOtlpWireId(span.parentSpanId, 16) } : {}),
      attributes: keep(span.attributes),
      ...(span.events !== undefined
        ? { events: span.events.map((event) => ({ ...event, attributes: keep(event.attributes ?? []) })) }
        : {})
    };
  }

  private envelope(spans: readonly OtlpSpan[]): OtlpTraceExportRequest {
    return {
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: this.serviceName } },
              { key: "service.version", value: { stringValue: this.serviceVersion } },
              { key: "telemetry.sdk.name", value: { stringValue: "omega" } }
            ]
          },
          scopeSpans: [{ scope: { name: "@omega/core", version: this.serviceVersion }, spans }]
        }
      ]
    };
  }
}

function logMessage(event: TraceEvent): string {
  // Keep the body on the same closed, redaction-safe footing as span attributes. Event payloads can
  // contain prompts, tool arguments and provider text; the kind is a stable operator-facing message.
  return event.kind;
}

function logSeverity(event: TraceEvent): { readonly number: number; readonly text: "INFO" | "WARN" | "ERROR" } {
  const kind = event.kind.toLowerCase();
  if (kind.endsWith(".failed") || kind.includes("error") || Object.hasOwn(event.data, "error")) {
    return { number: 17, text: "ERROR" };
  }
  if (kind.includes("warn") || kind.includes("blocked") || kind.includes("refused") || kind.includes("rejected") ||
      kind.includes("denied") || kind.includes("fallback") || kind.includes("skipped") || kind.endsWith(".cancelled")) {
    return { number: 13, text: "WARN" };
  }
  return { number: 9, text: "INFO" };
}

function logAnyValue(value: unknown, depth = 0): OtlpAnyValue | undefined {
  if (typeof value === "string") {
    const safe = genAiTextAttr(value, 2048);
    return safe === undefined ? undefined : { stringValue: safe };
  }
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number" && Number.isFinite(value)) {
    return Number.isInteger(value) && Number.isSafeInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }
  if (depth >= 2 || !Array.isArray(value)) return undefined;
  const values = value.map((item) => logAnyValue(item, depth + 1)).filter((item): item is OtlpAnyValue => item !== undefined);
  return values.length === value.length ? { arrayValue: { values } } : undefined;
}

function isoToUnixNano(value: string): string {
  const milliseconds = Date.parse(value);
  return Number.isNaN(milliseconds) ? "0" : (BigInt(milliseconds) * 1_000_000n).toString();
}

function epochMillisToUnixNano(value: number): string {
  return Number.isFinite(value) ? (BigInt(Math.floor(value)) * 1_000_000n).toString() : "0";
}

/**
 * Parse the standard `key=value,key2=value2` form OTLP uses for headers.
 *
 * The OpenTelemetry environment spec percent-encodes keys and values (the W3C baggage format), so
 * `Authorization=Basic%20abc` is the header `Authorization: Basic abc`. Each key and value is
 * percent-decoded; one that is not valid percent-encoding (a bare `%`) is kept exactly as written.
 *
 * Pairs without `=`, or with an empty key, are skipped.
 *
 * @param raw - The `OTEL_EXPORTER_OTLP_HEADERS` value, or `undefined`.
 * @returns Header names mapped to values. Empty when `raw` is missing or blank.
 */
export function parseOtlpHeaders(raw: string | undefined): Record<string, string> {
  if (raw === undefined || raw.trim() === "") return {};
  const out: Record<string, string> = {};
  for (const pair of raw.split(",")) {
    const index = pair.indexOf("=");
    if (index <= 0) continue;
    const key = percentDecoded(pair.slice(0, index).trim());
    const value = percentDecoded(pair.slice(index + 1).trim());
    if (key !== "") out[key] = value;
  }
  return out;
}

function percentDecoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function ratio(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseFloat(raw ?? "");
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : fallback;
}

function resolveSampler(env: Readonly<Record<string, string | undefined>>): { sampleRatio: number; parentBased: boolean } {
  const sampleRatio = ratio(env.OTEL_TRACES_SAMPLER_ARG, 1);
  switch (env.OTEL_TRACES_SAMPLER?.trim()) {
    case "always_on": return { sampleRatio: 1, parentBased: false };
    case "always_off": return { sampleRatio: 0, parentBased: false };
    case "parentbased_always_on": return { sampleRatio: 1, parentBased: true };
    case "parentbased_always_off": return { sampleRatio: 0, parentBased: true };
    case "parentbased_traceidratio": return { sampleRatio, parentBased: true };
    case "traceidratio":
    case "":
    case undefined:
      return { sampleRatio, parentBased: false };
    default:
      console.warn("Unknown OTEL_TRACES_SAMPLER; using OTEL_TRACES_SAMPLER_ARG (default 1).");
      return { sampleRatio, parentBased: false };
  }
}

/**
 * Build an egress sink from the standard OpenTelemetry environment, or `undefined` when the operator
 * configured nothing.
 *
 * Absent `OTEL_EXPORTER_OTLP_ENDPOINT` means no egress and NO behaviour change of any kind. That is
 * what makes this safe to leave on in a shipped image: an operator who sets nothing gets exactly the
 * daemon they had. The variable names are OpenTelemetry's own so an existing collector configuration
 * works unchanged, with Omega-prefixed names only where OTel has no equivalent.
 *
 * Encoding: `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL`, else `OTEL_EXPORTER_OTLP_PROTOCOL` selects
 * `http/protobuf` or `http/json` (default). Other values warn once per resolution and use JSON.
 * Variables read: `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, used exactly as given, then
 * `OTEL_EXPORTER_OTLP_ENDPOINT`, a base URL that gets `/v1/traces` appended (the OpenTelemetry
 * specification's rule for the two); `OTEL_EXPORTER_OTLP_HEADERS`; `OTEL_SERVICE_NAME` (default
 * `omega`); `OTEL_TRACES_SAMPLER` (always_on, always_off, traceidratio or their parentbased_ forms);
 * `OTEL_TRACES_SAMPLER_ARG` (a ratio in [0,1], default 1). An unset sampler preserves ratio sampling;
 * an unknown sampler does the same with one value-free warning. Parent-based forms follow the caller;
 * without a caller they use their named root sampler.
 * `OTEL_EXPORTER_OTLP_TRACES_TIMEOUT`, then `OTEL_EXPORTER_OTLP_TIMEOUT` (milliseconds per POST, default
 * 10000); `OMEGA_OTEL_MAX_QUEUE` (default 100000), `OMEGA_OTEL_BATCH_SIZE` (most spans per POST, default
 * 128), `OMEGA_OTEL_FLUSH_MS` (default 5000) and `OMEGA_OTEL_MAX_TRACE_AGE_MS` (default 300000). A value that does not parse, or is out of range, falls
 * back to its default. `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` enables content only for
 * the exact value `true` (case-sensitive, no whitespace trimming); unset and all other values are off.
 *
 * @param env - The environment to read. Defaults to `process.env`.
 * @param overrides - Options applied on top of the values read from `env`.
 * @returns A new `OtelEgressSink`, or `undefined` when no endpoint is set. Each call builds a new sink
 * with its own queue; `resolveDefaultTraceSinkDetail` shares one per configuration.
 *
 * @example
 * ```ts
 * import { CompositeTraceSink, InMemoryTraceSink, resolveOtelEgressFromEnv } from "@omega/core";
 *
 * const egress = resolveOtelEgressFromEnv(process.env);
 * if (egress === undefined) throw new Error("Set OTEL_EXPORTER_OTLP_ENDPOINT to export traces.");
 * const trace = new CompositeTraceSink([new InMemoryTraceSink(), egress]);
 * // ... run agents with { trace } ...
 * await egress.flush();
 * egress.close();
 * ```
 * Recipe 57 (`examples/cookbook/57-otlp-trace-export`) runs this against a local collector.
 */
export function resolveOtelEgressFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrides: Partial<OtelEgressOptions> = {}
): OtelEgressSink | undefined {
  const tracesEndpoint = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim();
  const signalSpecific = tracesEndpoint !== undefined && tracesEndpoint !== "";
  const baseEndpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  const tracesConfigured = signalSpecific || Boolean(baseEndpoint);
  const logsRequested = env.OTEL_LOGS_EXPORTER?.split(",").some((name) => name.trim() === "otlp") === true &&
    env.OTEL_SDK_DISABLED?.trim().toLowerCase() !== "true";
  const logsSignalEndpoint = env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT?.trim();
  const logsSignalSpecific = logsSignalEndpoint !== undefined && logsSignalEndpoint !== "";
  const logsProtocolVariable = env.OTEL_EXPORTER_OTLP_LOGS_PROTOCOL !== undefined
    ? "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL" : "OTEL_EXPORTER_OTLP_PROTOCOL";
  const logsProtocol = env[logsProtocolVariable];
  const logsProtocolSupported = logsProtocol === undefined || logsProtocol === "http/json";
  if (logsRequested && !logsProtocolSupported) {
    console.warn(`Unsupported ${logsProtocolVariable}; OTLP logs export requires http/json.`);
  }
  const logsEnabled = logsRequested && logsProtocolSupported && (logsSignalSpecific || Boolean(baseEndpoint));
  const logsEndpoint = logsEnabled ? (logsSignalSpecific ? logsSignalEndpoint : baseEndpoint) : undefined;
  const metrics = startOtelGenAiMetrics(env, parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_METRICS_HEADERS ?? env.OTEL_EXPORTER_OTLP_HEADERS));
  const metricsEndpoint = env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT?.trim();
  if (!tracesConfigured && logsEndpoint === undefined && !metrics) return undefined;
  const sampler = resolveSampler(env);
  const protocolVariable = env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL !== undefined
    ? "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL" : "OTEL_EXPORTER_OTLP_PROTOCOL";
  const protocol = env[protocolVariable];
  if (protocol !== undefined && protocol !== "http/json" && protocol !== "http/protobuf") {
    console.warn(`Unsupported ${protocolVariable}; using the default JSON trace encoding.`);
  }
  const endpoint = signalSpecific ? tracesEndpoint! : baseEndpoint ?? metricsEndpoint ?? logsEndpoint!;
  const resolvedRequestTimeoutMs = positiveInt(
    env.OTEL_EXPORTER_OTLP_TRACES_TIMEOUT ?? env.OTEL_EXPORTER_OTLP_LOGS_TIMEOUT ?? env.OTEL_EXPORTER_OTLP_TIMEOUT,
    DEFAULT_REQUEST_TIMEOUT_MS
  );
  const sink = new OtelEgressSink({
    endpoint,
    ...(logsEndpoint === undefined ? {} : { logsEndpoint }),
    logsEnabled,
    logsHeaders: parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_LOGS_HEADERS ?? env.OTEL_EXPORTER_OTLP_HEADERS),
    protocol: protocol === "http/protobuf" ? "http/protobuf" : "http/json",
    // The spec: signal-specific variables are complete URLs; only the base variable gets a path.
    appendTracesPath: !tracesConfigured ? false : !signalSpecific,
    appendLogsPath: !logsSignalSpecific,
    headers: parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_HEADERS),
    serviceName: env.OTEL_SERVICE_NAME ?? DEFAULT_OTEL_SERVICE_NAME,
    captureMessageContent: env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT === "true",
    maxQueue: positiveInt(env.OMEGA_OTEL_MAX_QUEUE, DEFAULT_MAX_QUEUE),
    batchSize: positiveInt(env.OMEGA_OTEL_BATCH_SIZE, DEFAULT_BATCH_SIZE),
    requestTimeoutMs: resolvedRequestTimeoutMs,
    flushIntervalMs: positiveInt(env.OMEGA_OTEL_FLUSH_MS, DEFAULT_FLUSH_INTERVAL_MS),
    maxTraceAgeMs: digitsPositiveInt(env.OMEGA_OTEL_MAX_TRACE_AGE_MS, DEFAULT_MAX_TRACE_AGE_MS),
    sampleRatio: sampler.sampleRatio,
    retry: {
      maxAttempts: 5,
      backoffMs: Math.min(500, resolvedRequestTimeoutMs),
      maxBackoffMs: Math.min(10_000, Math.max(Math.min(500, resolvedRequestTimeoutMs) * 16, 10)),
      retryOn: "transient"
    },
    ...overrides,
    ...(!tracesConfigured ? { sampleRatio: 0 } : {}) // Logs and metrics destinations must not receive traces.
  });
  if (tracesConfigured && sampler.parentBased) parentBasedSinks.add(sink);
  if (metrics) genAiMetrics.set(sink, metrics);
  return sink;
}

/** A positive integer written with digits only; anything else (`300s`, `1e5`, `0`) gives the fallback. */
function digitsPositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || !/^\d+$/.test(raw)) return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}
