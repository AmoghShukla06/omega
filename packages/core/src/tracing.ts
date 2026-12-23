import { createId, nowIso } from "./id.js"; import { omegaVersion } from "./omega-version.js";
import { DEFAULT_OTEL_SERVICE_NAME, OTEL_SPAN_ATTRIBUTE_ALLOWLIST } from "./otel-attribute-allowlist.js";
import { toOpenTelemetryGenAISpans } from "./otel-genai-spans.js";
import { ownField } from "./own-fields.js";
import type { JsonObject, JsonValue, TraceEvent, TraceEventKind, TraceSink } from "./types.js";

/**
 * A `TraceSink` that can also read events back. Eval runners, workflow evals and simulations read a
 * run's trace through `list`.
 */
export interface TraceStore extends TraceSink {
  /**
   * Returns the recorded events for one trace, or every recorded event when `traceId` is omitted or
   * empty.
   */
  list(traceId?: string): Promise<TraceEvent[]>;
}

/** Options for `InMemoryTraceSink`. */
export interface InMemoryTraceSinkOptions {
  /**
   * The most events the sink holds. When a record goes over it, whole traces are evicted, oldest
   * first (by their first event), until the sink holds at most 90% of it, so the records that follow
   * do not each pay for an eviction; a single trace that alone outgrows that loses its oldest events.
   * A positive integer. Unbounded when absent.
   */
  readonly maxEvents?: number;
}

/**
 * A trace store that keeps events in an array in process memory. The runtime's default sink
 * (`resolveDefaultTraceSink`) is one bounded at `DEFAULT_TRACE_SINK_MAX_EVENTS`. A sink you construct
 * without `maxEvents` evicts nothing, so a long-lived process that records many runs into it grows
 * without bound: set `maxEvents`, or call `clear`.
 *
 * @example
 * ```ts
 * import { InMemoryTraceSink, runAgent } from "@omega/core";
 *
 * const sink = new InMemoryTraceSink({ maxEvents: 50_000 });
 * const result = await runAgent(spec, "Where is order 42?", { providers: [model], trace: sink });
 * const events = await sink.list(result.traceId);
 * ```
 * Recipe 57 (`examples/cookbook/57-otlp-trace-export`) composes it with an OTLP egress sink.
 */
export class InMemoryTraceSink implements TraceStore {
  /**
   * The recorded events, in recording order. Readable directly; `list` filters it by trace id.
   * Eviction and `clear` change this same array in place.
   */
  readonly events: TraceEvent[] = [];
  /** The bound from `options.maxEvents`, or undefined when the sink is unbounded. */
  readonly maxEvents: number | undefined;

  /**
   * @param options - An optional `maxEvents` bound.
   * @throws Error - When `maxEvents` is not a positive integer.
   */
  constructor(options: InMemoryTraceSinkOptions = {}) {
    const { maxEvents } = options;
    if (maxEvents !== undefined && (!Number.isInteger(maxEvents) || maxEvents <= 0)) {
      throw new Error(`InMemoryTraceSink maxEvents must be a positive integer, got ${String(maxEvents)}.`);
    }
    this.maxEvents = maxEvents;
  }

  /** Appends the event to `events`; past `maxEvents`, evicts down to 90% of it. */
  record(event: TraceEvent): void {
    this.events.push(event);
    if (this.maxEvents !== undefined && this.events.length > this.maxEvents) {
      evictOldestTraces(this.events, Math.max(1, Math.floor(this.maxEvents * 0.9)), event.traceId);
    }
  }

  /** Returns the events of one trace, or every event when `traceId` is omitted or empty. */
  async list(traceId?: string): Promise<TraceEvent[]> {
    return this.events.filter((event) => !traceId || event.traceId === traceId);
  }

  /** Removes the events of one trace, or every event when `traceId` is omitted or empty. */
  clear(traceId?: string): void {
    if (!traceId) {
      this.events.length = 0;
      return;
    }
    keepInPlace(this.events, (event) => event.traceId !== traceId);
  }
}

/**
 * A write-only trace sink that prints each event to standard output as one line of JSON. It has no
 * `list`, so it cannot serve as a trace store.
 */
export class ConsoleTraceSink implements TraceSink {
  /** Prints the event as one line of JSON with `console.log`. */
  record(event: TraceEvent): void {
    console.log(JSON.stringify(event));
  }
}

/**
 * Records every event into each child sink, in order. Each child's failure is isolated: later children
 * still receive the event, and the caller resolves after all children have settled. Overlapping calls
 * are serialized in invocation order. `failureCount` reports failures without retaining their values.
 *
 * `list` is present only when at least one child can list, and it reads from the FIRST such child.
 * Readers (evals, workflow evals, simulation) duck-type on `list` and score an empty trace when it is
 * missing, so a composite that dropped its children's `list` turned every trace judge into a
 * judgement of nothing. A composite of only write-only sinks (console, OTLP egress) still has no
 * `list`, so a caller that requires a trace store keeps refusing it instead of reading `[]`.
 */
export class CompositeTraceSink implements TraceSink {
  /** Reads from the first child sink that can list. Absent when no child can list. */
  readonly list?: (traceId?: string) => Promise<TraceEvent[]>;
  private pending: Promise<void> = Promise.resolve();
  private failures = 0;

  /** Value-free count of failed child deliveries over this composite's lifetime; no error text is retained or logged. */
  get failureCount(): number { return this.failures; }

  /**
   * @param sinks - The child sinks, recorded to in this order.
   */
  constructor(private readonly sinks: readonly TraceSink[]) {
    const store = sinks.find(isListableTraceSink);
    if (store !== undefined) {
      this.list = (traceId?: string) => ownField(store, "list")!.call(store, traceId);
    }
  }

  /**
   * Awaits every child even if an earlier one throws or rejects. Each failed delivery increments
   * `failureCount`, never rejects this call. Calls are queued to preserve per-child event ordering.
   * A child that never settles still blocks delivery; no timeout, retry or background export is added.
   */
  record(event: TraceEvent): Promise<void> {
    const delivery = this.pending.then(async () => {
      for (const sink of this.sinks) {
        try { await ownField(sink, "record")!.call(sink, event); }
        catch { this.failures = Math.min(Number.MAX_SAFE_INTEGER, this.failures + 1); }
      }
    });
    this.pending = delivery;
    return delivery;
  }
}

export { FileTraceSink } from "./file-trace-sink.js";

/**
 * A span in the OpenTelemetry GenAI shape, before OTLP encoding: ISO-8601 times, string kind and
 * status, and JSON attributes. `toOtelSpans` re-encodes it for the wire.
 */
export interface OTelGenAISpan {
  /** The Omega trace id of the run. */
  readonly traceId: string;
  /**
   * A stable span id: `span_` plus an 8-hex-digit hash of the run id (root span) or of the event id.
   */
  readonly spanId: string;
  /**
   * The root span of the run (or of the eval suite), for model, tool and point spans. Absent on a
   * root span.
   */
  readonly parentSpanId?: string;
  /**
   * `invoke_agent <agentId>` for a run's root span, `eval_suite <suiteId>` for an eval suite's root
   * span, `chat <model>` for a model call, `execute_tool <name>` for a tool call, or the event kind for
   * a point span.
   */
  readonly name: string;
  /** `CLIENT` for model calls; `INTERNAL` for everything else. */
  readonly kind: "CLIENT" | "INTERNAL";
  /** ISO-8601 time of the starting event. */
  readonly startTime: string;
  /**
   * ISO-8601 time of the finishing event. A model or tool span with no finishing event ends at its
   * start; a root span with neither `run.finished` nor `run.failed` ends at its run's last event.
   */
  readonly endTime: string;
  /**
   * `ERROR` for a failed run or a tool result with `ok: false`; `UNSET` for a root, model or tool span
   * whose finishing event was not found; `OK` otherwise, including every point span.
   */
  readonly status: {
    readonly code: "OK" | "ERROR" | "UNSET";
    readonly message?: string;
  };
  /**
   * GenAI semantic-convention and `omega.*` attributes. Point spans also spread the event's own `data`
   * (the keys `eventDataAllowlist` keeps), so they can carry payload.
   */
  readonly attributes: JsonObject;
  /**
   * Timeline entries: every event of the run on the root span, and the started and finished events
   * (with their full data) on a tool span.
   */
  readonly events?: Array<{
    readonly name: string;
    readonly timestamp: string;
    readonly attributes?: JsonObject;
  }>;
}

/** The result of `toOpenTelemetryGenAIExport`: resource attributes, instrumentation scope and spans. */
export interface OTelTraceExport {
  /**
   * Resource attributes: `service.name`, `service.version`, `telemetry.sdk.name` and
   * `otel.semconv_stability.opt_in`.
   */
  readonly resource: {
    readonly attributes: JsonObject;
  };
  /** The instrumentation scope: name `@omega/core` and the service version. */
  readonly scope: {
    readonly name: string;
    readonly version: string;
  };
  /** The spans from `toOpenTelemetryGenAISpans`. */
  readonly spans: OTelGenAISpan[];
}

/** Options for `toOpenTelemetryGenAIExport`. */
export interface OTelExportOptions {
  /**
   * The `service.name` resource attribute. The default is the same as `OtelEgressSink`'s.
   *
   * @default DEFAULT_OTEL_SERVICE_NAME ("omega")
   */
  readonly serviceName?: string;
  /**
   * The `service.version` resource attribute and the scope version.
   *
   * @default this Omega release
   */
  readonly serviceVersion?: string;
  /**
   * The value of the `otel.semconv_stability.opt_in` resource attribute. It labels the export only; the
   * span mapping is the same either way.
   *
   * @default "gen_ai_latest_experimental"
   */
  readonly semconvStability?: "gen_ai_latest_experimental" | "omega_compat";
  /**
   * Which keys of each event's own `data` the export keeps: on point spans (spread into the
   * attributes) and on span events (the root span's timeline and a tool span's started and finished
   * events). The default is the OTLP sink's closed list, `OTEL_SPAN_ATTRIBUTE_ALLOWLIST`: counts, ids
   * and labels, never free text such as a memory query or a tool's arguments and result. Pass `"all"`
   * to export every field as recorded. The mapped `gen_ai.*` and `omega.*` attributes are kept either
   * way.
   *
   * @default OTEL_SPAN_ATTRIBUTE_ALLOWLIST
   */
  readonly eventDataAllowlist?: ReadonlySet<string> | "all";
}

/** Options for `toOpenTelemetryGenAISpans`. */
export interface OTelGenAISpanOptions {
  /**
   * Which keys of each event's own `data` the spans keep (see `OTelExportOptions.eventDataAllowlist`).
   *
   * @default "all"
   */
  readonly eventDataAllowlist?: ReadonlySet<string> | "all";
}

/**
 * Builds a trace event with a fresh `evt_` id and the current time.
 *
 * @param traceId - The trace the event belongs to.
 * @param runId - The run that produced it.
 * @param kind - The event kind, such as `run.started` or `tool.finished`.
 * @param data - JSON payload.
 * @returns The event, ready to pass to a sink's `record`.
 */
export function traceEvent(traceId: string, runId: string, kind: TraceEventKind, data: JsonObject): TraceEvent {
  return {
    id: createId("evt"),
    traceId,
    runId,
    kind,
    timestamp: nowIso(),
    data: redactTracePayload(withToolBatchFields(runId, kind, data))
  };
}

/**
 * Maps trace events to an OpenTelemetry GenAI export: resource attributes, the `@omega/core` scope and
 * the spans from `toOpenTelemetryGenAISpans`, keeping only the event-data keys
 * `options.eventDataAllowlist` allows (by default counts, ids and labels). Pure: no I/O.
 *
 * @param events - Trace events, in any order.
 * @param options - Service labels, the semantic-convention label and the event-data allowlist.
 * @returns The export object.
 */
export function toOpenTelemetryGenAIExport(events: readonly TraceEvent[], options: OTelExportOptions = {}): OTelTraceExport {
  return {
    resource: {
      attributes: {
        "service.name": options.serviceName ?? DEFAULT_OTEL_SERVICE_NAME,
        "service.version": options.serviceVersion ?? omegaVersion(),
        "telemetry.sdk.name": "omega",
        "otel.semconv_stability.opt_in": options.semconvStability ?? "gen_ai_latest_experimental"
      }
    },
    scope: {
      name: "@omega/core",
      version: options.serviceVersion ?? omegaVersion()
    },
    spans: toOpenTelemetryGenAISpans(events, {
      eventDataAllowlist: options.eventDataAllowlist ?? OTEL_SPAN_ATTRIBUTE_ALLOWLIST
    })
  };
}

export { toOpenTelemetryGenAISpans } from "./otel-genai-spans.js";

function isListableTraceSink(sink: TraceSink): sink is TraceStore {
  return typeof ownField(sink, "list") === "function";
}

/**
 * Evicts whole traces, oldest first (by first event), until `events` holds at most `target`. The trace
 * being recorded goes last; when it alone is over the target, its oldest events go. Each call is one
 * pass over `events`; the caller passes a target below its bound so that calls are spread out.
 */
function evictOldestTraces(events: TraceEvent[], target: number, currentTraceId: string): void {
  const counts = new Map<string, number>();
  for (const event of events) counts.set(event.traceId, (counts.get(event.traceId) ?? 0) + 1);
  const evict = new Set<string>();
  let remaining = events.length;
  for (const traceId of counts.keys()) {
    if (remaining <= target) break;
    if (traceId === currentTraceId) continue;
    evict.add(traceId);
    remaining -= counts.get(traceId)!;
  }
  if (evict.size > 0) keepInPlace(events, (event) => !evict.has(event.traceId));
  if (events.length > target) events.splice(0, events.length - target);
}

/** Filters an array in place, so holders of the array see the change. */
function keepInPlace<T>(items: T[], keep: (item: T) => boolean): void {
  let write = 0;
  for (const item of items) {
    if (keep(item)) items[write++] = item;
  }
  items.length = write;
}

import { redactTracePayload } from "./trace-payload-redaction.js";

// Declared last so the lines above keep their numbers (docs cite them).
import { withToolBatchFields } from "./tool-batch-trace.js";
