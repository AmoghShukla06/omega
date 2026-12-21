/**
 * TRACE-FI — FUTURE AGI TRACING, ON WHEN THE KEYS ARE THERE.
 *
 * Future AGI receives OTLP/HTTP at `<FI_BASE_URL>/tracer/v1/traces` (default
 * `https://api.futureagi.com`), authenticated by the `X-Api-Key` and `X-Secret-Key` headers. The
 * owner's decision is that an Omega process with both `FI_API_KEY` and `FI_SECRET_KEY` set traces
 * there without further configuration, and that a process without them never contacts Future AGI.
 *
 *   - {@link resolveFutureAgiTracingConfig} reads the environment and returns `undefined` unless both
 *     keys are set and `OMEGA_FI_TRACING` is not `off`. `OMEGA_LOCAL_ONLY=1` is a stronger
 *     process-wide stop. Nothing else here builds a network client.
 *   - {@link FutureAgiTraceSink} is a `TraceSink` over `OtelEgressSink`: the same per-trace buffering,
 *     bounded queue, counted drops and exit flush, with the Future AGI request shape
 *     (`futureagi-spans.ts`), retry with backoff on transient failures, and a deadline per POST.
 *     `record` never throws and never waits on the network.
 *   - {@link attachFutureAgiTracing} tees one process-wide sink beside a runtime's own sink. The
 *     runtime constructor calls it, which is what makes every `runAgent`, `createOmega` and CLI run
 *     traced. It returns the sink unchanged when tracing is off, and never attaches twice.
 *   - A deployed process (`OMEGA_DEPLOY_*`, `OMEGA_RUN_SOURCE`; `trace-context/deployment-identity.ts`)
 *     stamps its deployment, revision, environment and run source on every span, and reports
 *     `service.version` `r<n>`.
 *
 * `FutureAgiTraceExporter` (`futureagi-exporter.ts`) posts a finished list of events once, for code
 * that wants to choose when to send.
 */

import { CompositeTraceSink, toOpenTelemetryGenAISpans } from "./tracing.js";
import { OtelEgressSink, resolveTracesUrl, toOtlpWireId, type OtelEgressEncodedRequest, type OtelEgressRetryPolicy, type OtelEgressStats, type OtlpTraceExportRequest } from "./otel-egress.js";
import { futureAgiOpenSpanStarts } from "./futureagi-open-spans.js";
import { encodeFutureAgiTrace, futureAgiProjectName, type FutureAgiSpanOptions } from "./futureagi-spans.js";
import { environmentSecretValues } from "./futureagi-content.js";
import { resolveDeploymentIdentity, type DeploymentIdentity } from "./trace-context/deployment-identity.js";
import { registerTraceEventDetailConsumer, releaseTraceEventDetail } from "./trace-detail.js";
import type { TraceEvent, TraceSink } from "./types.js";

/** Where Future AGI receives traces when `FI_BASE_URL` is not set. */
export const FUTURE_AGI_DEFAULT_BASE_URL = "https://api.futureagi.com";
/** The path Future AGI receives OTLP/HTTP traces on. */
export const FUTURE_AGI_TRACES_PATH = "/tracer/v1/traces";

type Env = Readonly<Record<string, string | undefined>>;

/** What {@link resolveFutureAgiTracingConfig} read from the environment. */
export interface FutureAgiTracingConfig {
  /** `FI_API_KEY`, sent as `X-Api-Key`. */
  readonly apiKey: string;
  /** `FI_SECRET_KEY`, sent as `X-Secret-Key`. */
  readonly secretKey: string;
  /** The traces URL: `FI_BASE_URL` (default {@link FUTURE_AGI_DEFAULT_BASE_URL}) plus `/tracer/v1/traces`. */
  readonly url: string;
  /** `FI_PROJECT_NAME` when set and not blank. Otherwise each trace is named after its agent. */
  readonly projectName: string | undefined;
  /** True only when `OMEGA_FI_CAPTURE_CONTENT` is explicitly `true`, `1`, `on`, `yes` or `enabled`. Defaults to `false`. */
  readonly captureContent: boolean;
  /** The deployment this process serves, from `OMEGA_DEPLOY_*` and `OMEGA_RUN_SOURCE`; absent outside one. */
  readonly deployment?: DeploymentIdentity;
}

const OFF_VALUES = new Set(["off", "false", "0", "no", "disabled"]);
const ON_VALUES = new Set(["on", "true", "1", "yes", "enabled"]);

function localOnlyMode(env: Env): boolean {
  const value = (env.OMEGA_LOCAL_ONLY ?? "").trim().toLowerCase();
  return value.length > 0 && !OFF_VALUES.has(value);
}

/**
 * Reads the Future AGI tracing configuration from the environment.
 *
 * @param env - The environment to read. Defaults to `process.env`.
 * @returns The configuration, or `undefined` when `FI_API_KEY` or `FI_SECRET_KEY` is missing or blank,
 * or `OMEGA_FI_TRACING` is `off` (also `false`, `0`, `no`, `disabled`), or `OMEGA_LOCAL_ONLY=1`.
 */
export function resolveFutureAgiTracingConfig(env: Env = process.env): FutureAgiTracingConfig | undefined {
  if (traceExportOff(env) || localOnlyMode(env)) return undefined; const apiKey = env.FI_API_KEY?.trim();
  const secretKey = env.FI_SECRET_KEY?.trim();
  if (!apiKey || !secretKey) return undefined;
  if (OFF_VALUES.has((env.OMEGA_FI_TRACING ?? "").trim().toLowerCase())) return undefined;
  const projectName = env.FI_PROJECT_NAME?.trim();
  const deployment = resolveDeploymentIdentity(env);
  return {
    apiKey,
    secretKey,
    url: futureAgiTracesUrl(env.FI_TRACES_URL?.trim() || env.FI_BASE_URL),
    projectName: projectName ? projectName : undefined,
    captureContent: ON_VALUES.has((env.OMEGA_FI_CAPTURE_CONTENT ?? "").trim().toLowerCase()),
    ...(deployment !== undefined ? { deployment } : {})
  };
}

/**
 * The traces URL for a Future AGI base URL: trailing slashes removed and `/tracer/v1/traces`
 * appended, unless the URL already ends with it.
 *
 * @param baseUrl - A base URL such as `https://api.futureagi.com`. Blank or absent means the default.
 */
export function futureAgiTracesUrl(baseUrl?: string): string {
  const trimmed = (baseUrl?.trim() || FUTURE_AGI_DEFAULT_BASE_URL).replace(/\/+$/, "");
  return trimmed.endsWith(FUTURE_AGI_TRACES_PATH) ? trimmed : `${trimmed}${FUTURE_AGI_TRACES_PATH}`;
}

/** Options for {@link FutureAgiTraceSink}. Only the two keys are required. */
export interface FutureAgiTraceSinkOptions extends FutureAgiSpanOptions {
  /** Sent as `X-Api-Key` and included in the configured redaction values. */
  readonly apiKey: string;
  /** Sent as `X-Secret-Key` and included in the configured redaction values. */
  readonly secretKey: string;
  /**
   * The traces URL, used as given.
   *
   * @default futureAgiTracesUrl() — `https://api.futureagi.com/tracer/v1/traces`
   */
  readonly url?: string;
  /**
   * Retry policy for a failed POST.
   *
   * @default { maxAttempts: 3, backoffMs: 250, maxBackoffMs: 1000, retryOn: "transient" }
   */
  readonly retry?: OtelEgressRetryPolicy;
  /**
   * Deadline for each POST attempt, in milliseconds.
   *
   * @default 5000
   */
  readonly requestTimeoutMs?: number;
  /**
   * How long a running trace may sit idle before the spans that have ended are sent, in
   * milliseconds. A span still open (a slow model or tool call) waits for its end, so each span is
   * sent once and whole.
   *
   * @default 5000
   */
  readonly flushIntervalMs?: number;
  /**
   * Most events buffered across unsent traces; past it the oldest trace is dropped whole and counted.
   *
   * @default 100000
   */
  readonly maxQueue?: number;
  /**
   * Flush what is still buffered when the process is about to exit.
   *
   * @default true
   */
  readonly flushOnExit?: boolean;
  /** `fetch` for the POSTs, injected for tests. When absent, the global `fetch`. */
  readonly fetch?: typeof globalThis.fetch;
  /** Waits between retries, injected for tests. */
  readonly sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_RETRY: OtelEgressRetryPolicy = { maxAttempts: 3, backoffMs: 250, maxBackoffMs: 1_000, retryOn: "transient" };
const PROJECT_MEMORY = 1_000;

/**
 * A `TraceSink` that sends each finished trace to Future AGI in the background.
 *
 * `record` queues the event and returns at once; a trace is sent when its run ends, one POST per
 * trace. A running trace idle for `flushIntervalMs` sends the spans that have ended and holds the open
 * ones until they end (or until {@link FutureAgiTraceSink.flush}, which sends everything). A failed
 * POST is retried on network errors, timeouts,
 * 408, 429 and 5xx, then dropped and counted in {@link FutureAgiTraceSink.stats}; it never reaches
 * the run. While a sink is open, the runtime attaches run content beside its trace events so the
 * sink can send prompts, answers and tool input and output (`captureContent`).
 */
export class FutureAgiTraceSink implements TraceSink {
  private readonly egress: OtelEgressSink;
  private readonly releaseDetail: () => void;
  private readonly projects = new Map<string, string>();
  private readonly spanOptions: FutureAgiSpanOptions;

  /**
   * Builds the sink and registers for run content. It sends nothing until a trace completes.
   *
   * @param options - The keys, and optional URL, project, content and delivery settings.
   */
  constructor(options: FutureAgiTraceSinkOptions) {
    const { apiKey, secretKey } = options;
    this.spanOptions = {
      ...(options.captureContent !== undefined ? { captureContent: options.captureContent } : {}),
      ...(options.maxValueChars !== undefined ? { maxValueChars: options.maxValueChars } : {}),
      ...(options.maxBodyBytes !== undefined ? { maxBodyBytes: options.maxBodyBytes } : {}),
      ...(options.serviceVersion !== undefined ? { serviceVersion: options.serviceVersion } : {}),
      ...(options.deployment !== undefined ? { deployment: options.deployment } : {}),
      secretValues: [apiKey, secretKey, ...(options.secretValues ?? [])]
    };
    const fixedProject = options.projectName?.trim(); const timeline = new RunTimelines(options.maxQueue);
    this.releaseDetail = registerTraceEventDetailConsumer();
    this.egress = new OtelEgressSink({
      endpoint: options.url ?? futureAgiTracesUrl(),
      appendTracesPath: false,
      headers: { "X-Api-Key": apiKey, "X-Secret-Key": secretKey },
      encodeTrace: (events, { final }) => {
        // A span that has not ended (a slow model or tool call that outlived the idle interval) is
        // held back with its start event and sent once, whole, when its end arrives. `final` (flush
        // and the exit flush) sends everything as it is. The run's root span keeps its timeline meanwhile (RunTimelines).
        const unique = uniqueEvents(events);
        const hold = final ? [] : futureAgiOpenSpanStarts(unique);
        const held = new Set(hold);
        try {
          const projectName = fixedProject || this.projectFor(unique);
          // The held events still name each run's session, so a part sent while its run is open does too.
          const sent = unique.filter((event) => !held.has(event));
          return { requests: timeline.encode(sent, hold, () => encodeFutureAgiTrace(sent, { ...this.spanOptions, projectName }, hold)), hold };
        } finally {
          // A held event keeps its content for the part that sends its span.
          for (const event of events) if (!held.has(event)) releaseTraceEventDetail(event);
        }
      },
      // A trace dropped unsent (queue full, sink closed) lets go of its run content, and of the timeline kept for its root span.
      onDrop: (events) => {
        for (const event of events) releaseTraceEventDetail(event); timeline.forget(events);
      },
      retry: options.retry ?? DEFAULT_RETRY,
      requestTimeoutMs: options.requestTimeoutMs ?? 5_000,
      flushOnExit: options.flushOnExit ?? true,
      ...(options.flushIntervalMs !== undefined ? { flushIntervalMs: options.flushIntervalMs } : {}),
      ...(options.maxQueue !== undefined ? { maxQueue: options.maxQueue } : {}),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {})
    });
  }

  /** Queues the event. Never throws and never waits on the network. */
  record(event: TraceEvent): void {
    this.egress.record(event);
  }

  /**
   * Sends everything buffered, spans still open included, and waits for every POST already under way.
   * The exit flush calls it; a span sent open this way is not sent again when it ends.
   */
  flush(): Promise<void> {
    return this.egress.flush();
  }

  /**
   * Stops the timer and exit hook and stops asking for run content. Call {@link flush} first: what is
   * still buffered is dropped, and so is every event recorded afterwards, by a runtime built before
   * the close (counted in `stats().dropped.closed`).
   */
  close(): void {
    this.egress.close();
    this.releaseDetail();
  }

  /** Counters: recorded, exported, dropped by reason, failed posts, queued. */
  stats(): OtelEgressStats {
    return this.egress.stats();
  }

  /**
   * A trace's project is named by its first `run.started`. A trace sent in two parts (a run that
   * outlived the idle flush) keeps the name its first part was sent under.
   */
  private projectFor(events: readonly TraceEvent[]): string {
    const traceId = events[0]?.traceId ?? "";
    const named = events.some((event) => event.kind === "run.started") ? futureAgiProjectName(events) : this.projects.get(traceId);
    const project = named ?? futureAgiProjectName(events);
    this.projects.delete(traceId);
    this.projects.set(traceId, project);
    if (this.projects.size > PROJECT_MEMORY) this.projects.delete(this.projects.keys().next().value as string);
    return project;
  }
}

function uniqueEvents(events: readonly TraceEvent[]): TraceEvent[] {
  const seen = new Set<string>();
  return events.filter((event) => (seen.has(event.id) ? false : (seen.add(event.id), true)));
}

/**
 * Builds a {@link FutureAgiTraceSink} from the environment, or returns `undefined` when
 * {@link resolveFutureAgiTracingConfig} does. Each call builds a new sink; the runtime shares one per
 * configuration through {@link attachFutureAgiTracing}.
 *
 * @param env - The environment to read. Defaults to `process.env`.
 * @param overrides - Options applied on top of the values read from `env`.
 */
export function createFutureAgiTraceSinkFromEnv(
  env: Env = process.env,
  overrides: Partial<FutureAgiTraceSinkOptions> = {}
): FutureAgiTraceSink | undefined {
  const config = resolveFutureAgiTracingConfig(env);
  if (config === undefined) return undefined;
  return new FutureAgiTraceSink({
    apiKey: config.apiKey,
    secretKey: config.secretKey,
    url: config.url,
    captureContent: config.captureContent,
    ...(config.deployment !== undefined ? { deployment: config.deployment } : {}),
    secretValues: environmentSecretValues(env),
    ...(config.projectName !== undefined ? { projectName: config.projectName } : {}),
    ...overrides, ...cloudRefusalNoticeFetchFor(overrides, config.url)
  });
}

/** One sink per configuration per process: one queue, one exit flush, one set of counters. */
const sinksByConfig = new Map<string, FutureAgiTraceSink>();
/** Sinks that already include the Future AGI sink, so attaching is idempotent. */
const attached = new WeakSet<TraceSink>();

/**
 * The process-wide Future AGI sink for this environment, or `undefined` when tracing is off. Calls
 * with the same configuration return the same sink.
 *
 * @param env - The environment to read. Defaults to `process.env`.
 */
export function resolveFutureAgiTraceSink(env: Env = process.env): FutureAgiTraceSink | undefined {
  const config = resolveFutureAgiTracingConfig(env);
  if (config === undefined) return undefined;
  // U+0000 separates the fields; no URL, key or name contains it. The key is held in memory only.
  const key = [
    config.url, config.apiKey, config.secretKey, config.projectName ?? "", String(config.captureContent), JSON.stringify(config.deployment ?? null)
  ].join("\u0000");
  let sink = sinksByConfig.get(key);
  if (sink === undefined) {
    sink = createFutureAgiTraceSinkFromEnv(env);
    if (sink !== undefined) sinksByConfig.set(key, sink);
  }
  return sink;
}

/**
 * Tees the process-wide Future AGI sink beside `sink` when tracing is on.
 *
 * @param sink - The caller's own sink. It keeps receiving every event, and the result lists from it.
 * @param env - The environment to read. Defaults to `process.env`.
 * @returns `sink` itself when tracing is off or `sink` already includes Future AGI; otherwise a
 * `CompositeTraceSink` of `sink` and the Future AGI sink.
 */
export function attachFutureAgiTracing(sink: TraceSink, env: Env = process.env): TraceSink {
  if (attached.has(sink) || sink instanceof FutureAgiTraceSink) return sink;
  const futureAgi = resolveFutureAgiTraceSink(env);
  if (futureAgi === undefined) return sink;
  const composite = new CompositeTraceSink([sink, futureAgi]);
  attached.add(composite);
  return composite;
}

/** Flushes and closes every process-wide Future AGI sink. For tests and deliberate shutdowns. */
export async function closeFutureAgiTracing(): Promise<void> {
  const sinks = [...sinksByConfig.values()];
  sinksByConfig.clear();
  for (const sink of sinks) {
    await sink.flush();
    sink.close();
  }
}

// Defined (and imported) last so the line numbers above, which the docs cite, are unchanged.
//
// A self-hoster who sets their own install's keys but not `FI_BASE_URL` sends traces to Future AGI cloud, which refuses
// keys it did not issue; that refusal was only counted in `stats()`. The first refusal the cloud traces URL answers in
// this module instance (a 4xx other than 408 and 429, which are retried) prints ONE notice on standard error naming the
// fix. The notice holds no key, header or trace content, and printing it never fails a run.

/** Set once the notice has been attempted: at most once per module instance, whatever the number of sinks or refusals. */
let cloudRefusalNoticeShown = false;

/** Whether `url`, as the egress sink resolves it (trailing slashes trimmed), is the Future AGI cloud traces URL. */
function isFutureAgiCloudTracesUrl(url: string): boolean {
  try {
    const sent = new URL(resolveTracesUrl(url));
    const cloud = new URL(futureAgiTracesUrl());
    return sent.protocol === cloud.protocol && sent.hostname === cloud.hostname && sent.port === cloud.port && sent.pathname === cloud.pathname;
  } catch {
    return false;
  }
}

/**
 * The `fetch` an environment-built sink posts with: the caller's (or the global one, read now, as `OtelEgressSink` reads
 * it), called with the same receiver and arguments, and noticing a refusal from the Future AGI cloud traces URL. Nothing
 * for any other URL.
 */
function cloudRefusalNoticeFetch(url: string, inner: typeof globalThis.fetch | undefined): { fetch?: typeof globalThis.fetch } {
  if (!isFutureAgiCloudTracesUrl(url)) return {};
  const send = inner ?? globalThis.fetch;
  async function noticing(this: unknown, input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const response = await send.call(this, input, init);
    noticeCloudRefusal(response.status);
    return response;
  }
  return { fetch: noticing as typeof globalThis.fetch };
}

/** {@link cloudRefusalNoticeFetch} for an environment-built sink: the overrides' own `url` and `fetch`, never inherited ones. */
function cloudRefusalNoticeFetchFor(
  overrides: Partial<FutureAgiTraceSinkOptions> | null | undefined,
  configUrl: string
): { fetch?: typeof globalThis.fetch } {
  const own = overrides ?? {};
  const url = Object.hasOwn(own, "url") ? own.url : undefined;
  const ownFetch = Object.hasOwn(own, "fetch") ? own.fetch : undefined;
  return cloudRefusalNoticeFetch(url ?? configUrl, ownFetch);
}

function noticeCloudRefusal(status: unknown): void {
  if (cloudRefusalNoticeShown || typeof status !== "number" || !(status >= 400 && status < 500) || status === 408 || status === 429) return;
  cloudRefusalNoticeShown = true;
  try {
    // A synchronous write to file descriptor 2: a closed or broken standard error fails here, inside this try, and
    // never as a later stream 'error' event that could end the process.
    nodeFs.writeSync(2, cloudRefusalNotice(status));
  } catch {
    // A notice must never fail a run.
  }
}

/** The notice text, worded through the docs claims review; `status` is the refused request's HTTP status. */
function cloudRefusalNotice(status: number): string {
  return (
    `Omega: Future AGI cloud (https://api.futureagi.com) refused a trace upload from this process (HTTP ${String(status)}); ` +
    "with the default retry policy, Omega drops it without retrying. If you run self-hosted Future AGI, this sink sends trace " +
    "data and its configured key pair, normally FI_API_KEY and FI_SECRET_KEY, to the cloud rather than your install. Check " +
    "FI_TRACES_URL, FI_BASE_URL and any programmatic URL override. Set FI_TRACES_URL to your collector's full traces URL, for " +
    "example http://localhost:4318/tracer/v1/traces if Omega runs on the compose host, and leave FI_BASE_URL as the Future AGI " +
    "API address. To turn off Future AGI tracing configured through the environment, set OMEGA_FI_TRACING=off before starting Omega.\n"
  );
}

import nodeFs from "node:fs";

// Startup admission for automatic telemetry only. Explicit caller-owned sinks are not rewritten.
// The process policy wins even when a caller supplies a separate credential environment.
function traceExportOff(env: Readonly<Record<string, string | undefined>>): boolean {
  const procMode = ownField(process.env, "OMEGA_TRACE_EXPORT_MODE");
  const envMode = ownField(env, "OMEGA_TRACE_EXPORT_MODE");
  const mode = (procMode !== undefined && procMode !== "") ? procMode : (envMode !== undefined && envMode !== "") ? envMode : undefined;
  if (mode === undefined) return false;
  if (mode !== "off") traceExportPolicyRefusal("OMEGA_TRACE_EXPORT_MODE");
  for (const variable of ["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_EXPORTER_OTLP_ENDPOINT", "OMEGA_TRACE_FILE"] as const) {
    if (ownField(process.env, variable) !== undefined || ownField(env, variable) !== undefined) traceExportPolicyRefusal(variable);
  }
  return true;
}

function traceExportPolicyRefusal(variable: "OMEGA_TRACE_EXPORT_MODE" | "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT" | "OTEL_EXPORTER_OTLP_ENDPOINT" | "OMEGA_TRACE_FILE"): never {
  const message = variable === "OMEGA_TRACE_EXPORT_MODE"
    ? "invalid_trace_export_policy: OMEGA_TRACE_EXPORT_MODE must be unset or exactly off (lowercase, no surrounding whitespace)."
    : `invalid_trace_export_policy: ${variable} is set while OMEGA_TRACE_EXPORT_MODE=off; unset it to run with automatic trace export off.`;
  throw Object.assign(new Error(message), { code: "invalid_trace_export_policy", variable });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { ownField } from "./own-fields.js";

// Defined (and imported) last so the line numbers above, which the docs cite, are unchanged.
//
// A run idle for `flushIntervalMs` is sent in parts, and its `run.started` is held back until the run ends
// (`futureAgiOpenSpanStarts`), so its root span (`invoke_agent`) is sent once, whole, with the run's last part. That
// root span carries the run's timeline: one span event, a name and a time, for each trace event of the run
// (`toOpenTelemetryGenAISpans`). A part sent while `run.started` is held has no root span, so the timeline events of
// the run's events in that part were lost, and an event with no span of its own (a guardrail flag, a compaction, a
// retry) never reached Future AGI at all. The sink keeps the id, kind and time of each such event and adds them to
// the root span, in time order, when the part that carries it is sent: every timeline event reaches the root span
// once, as in a run sent in one part. A part that sends no root span with a kept timeline is sent exactly as before.
//
// Bounded: at most four entries per `maxQueue` event (8192 by default, about 150 bytes each) across the sink's open
// runs. Past that an entry is not kept, and the root span says how many it left out, in
// `omega.trace.timeline_events_omitted`. A run's entries are let go of when its root span is sent, when its held
// `run.started` is dropped unsent (`onDrop`: queue full, sink closed), or when its part fails to encode.

/** The root span attribute that counts the timeline events left out past the bound. */
const TIMELINE_OMITTED_ATTRIBUTE = "omega.trace.timeline_events_omitted";
/** Timeline entries kept per `maxQueue` event, across the sink's open runs. */
const KEPT_TIMELINE_PER_QUEUED_EVENT = 4;
/** `OtelEgressSink`'s default `maxQueue`. */
const DEFAULT_MAX_QUEUE = 2_048;

/** The timeline kept for one open run: the events its earlier parts sent, and how many were past the bound. */
interface KeptTimeline {
  readonly entries: Array<Pick<TraceEvent, "id" | "kind" | "timestamp">>;
  omitted: number;
}

/** The timelines kept for the root spans of a sink's open runs. */
class RunTimelines {
  private readonly runs = new Map<string, KeptTimeline>();
  private readonly limit: number;
  private kept = 0;

  constructor(maxQueue: number | undefined) {
    const queue = maxQueue !== undefined && Number.isFinite(maxQueue) ? Math.max(0, maxQueue) : DEFAULT_MAX_QUEUE;
    this.limit = Math.floor(queue * KEPT_TIMELINE_PER_QUEUED_EVENT);
  }

  /**
   * Encodes one part with `encodePart`, adds the kept timeline to each root span it sends, then keeps the timeline of
   * the `sent` events whose run's `run.started` is `held`. An encoder that throws loses the whole part, held events
   * included (the egress counts it as `post_failed`), so the kept timelines of its runs are let go of.
   */
  encode(sent: readonly TraceEvent[], held: readonly TraceEvent[], encodePart: () => OtelEgressEncodedRequest[]): OtelEgressEncodedRequest[] {
    let encoded = false;
    try {
      const requests = this.attach(encodePart(), sent);
      encoded = true;
      this.keep(sent, held);
      return requests;
    } finally {
      if (!encoded) this.forget([...sent, ...held]);
    }
  }

  /** Lets go of the kept timeline of each run whose `run.started` is among `events`. */
  forget(events: readonly TraceEvent[]): void {
    for (const event of events) if (event.kind === "run.started") this.take(runKey(event));
  }

  private keep(sent: readonly TraceEvent[], held: readonly TraceEvent[]): void {
    const open = new Set(held.filter((event) => event.kind === "run.started").map(runKey));
    if (open.size === 0) return;
    for (const event of sent) {
      const key = runKey(event);
      if (!open.has(key)) continue;
      let run = this.runs.get(key);
      if (run === undefined) {
        run = { entries: [], omitted: 0 };
        this.runs.set(key, run);
      }
      if (this.kept >= this.limit) {
        run.omitted += 1;
      } else {
        run.entries.push({ id: event.id, kind: event.kind, timestamp: event.timestamp });
        this.kept += 1;
      }
    }
  }

  private take(key: string): KeptTimeline | undefined {
    const run = this.runs.get(key);
    if (run === undefined) return undefined;
    this.runs.delete(key);
    this.kept -= run.entries.length;
    return run;
  }

  /** The requests, with each root span whose `run.started` is in `sent` given its run's kept timeline. */
  private attach(requests: OtelEgressEncodedRequest[], sent: readonly TraceEvent[]): OtelEgressEncodedRequest[] {
    const roots = new Map<string, KeptTimeline>();
    for (const event of sent) {
      if (event.kind !== "run.started") continue;
      const run = this.take(runKey(event));
      const root = run === undefined ? undefined : toOpenTelemetryGenAISpans([event])[0];
      if (run !== undefined && root !== undefined) roots.set(wireSpanKey(toOtlpWireId(root.traceId, 32), toOtlpWireId(root.spanId, 16)), run);
    }
    if (roots.size === 0) return requests;
    const sentIds = new Set(sent.map((event) => event.id));
    return requests.map((request) => withKeptTimelines(request, roots, sentIds));
  }
}

/** The request with the kept timelines added to the root spans it carries; the request itself when it carries none. */
function withKeptTimelines(
  request: OtelEgressEncodedRequest, roots: ReadonlyMap<string, KeptTimeline>, sentIds: ReadonlySet<string>
): OtelEgressEncodedRequest {
  const parsed = JSON.parse(request.body) as OtlpTraceExportRequest;
  let changed = false;
  const resourceSpans = parsed.resourceSpans.map((resource) => ({
    ...resource,
    scopeSpans: resource.scopeSpans.map((scope) => ({
      ...scope,
      spans: scope.spans.map((span) => {
        const run = span.parentSpanId === undefined ? roots.get(wireSpanKey(span.traceId, span.spanId)) : undefined;
        if (run === undefined) return span;
        changed = true;
        return withTimeline(span, run, sentIds);
      })
    }))
  }));
  return changed ? { ...request, body: JSON.stringify({ ...parsed, resourceSpans }) } : request;
}

/**
 * The root span with its run's kept timeline added, each event once, in time order (at the same time: the run's
 * `run.started`, then the kept events, then the rest), and the count of events left out past the bound.
 */
function withTimeline(span: OtlpSpan, run: KeptTimeline, sentIds: ReadonlySet<string>): OtlpSpan {
  const seen = new Set(sentIds);
  const ranked: Array<{ event: OtlpSpanEvent; rank: number }> = (span.events ?? []).map((event) => ({
    event,
    rank: event.name === "omega.run.started" ? 0 : 2
  }));
  for (const entry of run.entries) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    // As futureagi-spans.ts sends a timeline event: its name and time, never its data.
    ranked.push({ event: { name: `omega.${entry.kind}`, timeUnixNano: unixNano(entry.timestamp), attributes: [] }, rank: 1 });
  }
  ranked.sort((a, b) => compareNanos(a.event.timeUnixNano, b.event.timeUnixNano) || a.rank - b.rank);
  return {
    ...span,
    attributes: run.omitted > 0 ? [...span.attributes, { key: TIMELINE_OMITTED_ATTRIBUTE, value: { intValue: String(run.omitted) } }] : span.attributes,
    events: ranked.map(({ event }) => event)
  };
}

/** A run within its trace. U+0000 separates the two ids. */
function runKey(event: TraceEvent): string {
  return `${event.traceId}\u0000${event.runId}`;
}

/** A span by its OTLP trace and span ids (lowercase hex). */
function wireSpanKey(traceId: string, spanId: string): string {
  return `${traceId}/${spanId}`;
}

/** Nanoseconds since the Unix epoch as a decimal string, as futureagi-spans.ts writes span event times. */
function unixNano(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? "0" : (BigInt(ms) * 1_000_000n).toString();
}

function compareNanos(a: string, b: string): number {
  const left = BigInt(a);
  const right = BigInt(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

import type { OtlpSpan, OtlpSpanEvent } from "./otel-export.js";
