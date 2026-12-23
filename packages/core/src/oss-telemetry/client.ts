import {
  getOrCreateOssInstallId,
  readOssTelemetryStatus,
  resolvePostHogApiKey,
  resolvePostHogHost,
  setOssTelemetryEnabled,
  type OssTelemetryConfigOptions,
  type OssTelemetryStatus
} from "./config.js";
import {
  isAllowedOssTelemetryEvent,
  sanitizeOssTelemetryProperties,
  type OssTelemetryEventName,
  type OssTelemetryPrimitive,
  type OssTelemetrySurface
} from "./allowlist.js";
import { buildScrubbedExceptionProperties, type OssTelemetryScrubOptions } from "./scrub.js";

/** Minimal fetch signature accepted by `createOssTelemetryClient` for transport and testing. */
export type OssTelemetryFetch = (input: string, init: RequestInit) => Promise<{ readonly ok: boolean; readonly status: number }>;

/** Configuration options for creating a non-blocking OSS PostHog telemetry client. */
export interface OssTelemetryClientOptions extends OssTelemetryConfigOptions {
  readonly surface: OssTelemetrySurface;
  readonly version?: string;
  readonly sdkLanguage?: "typescript" | "python";
  readonly fetch?: OssTelemetryFetch;
  readonly maxBatchSize?: number;
  readonly maxQueueSize?: number;
  readonly flushIntervalMs?: number;
  readonly flushTimeoutMs?: number;
  readonly scrubOptions?: OssTelemetryScrubOptions;
}

/** Context attached when capturing a scrubbed `$exception` crash event. */
export interface OssTelemetryExceptionContext {
  readonly component?: string;
  readonly handled?: boolean;
  readonly operation?: string;
  readonly errorCode?: string;
}

/** Non-blocking batched PostHog client with strict allow-list enforcement and crash scrubbing. */
export interface OssTelemetryClient {
  readonly surface: OssTelemetrySurface;
  isEnabled(): boolean;
  getStatus(): OssTelemetryStatus;
  setEnabled(enabled: boolean): OssTelemetryStatus;
  capture(event: OssTelemetryEventName | string, properties?: Readonly<Record<string, unknown>>): boolean;
  captureException(error: unknown, context?: OssTelemetryExceptionContext): boolean;
  flush(timeoutMs?: number): Promise<boolean>;
  shutdown(timeoutMs?: number): Promise<void>;
  installProcessErrorHandlers(): () => void;
}

interface QueuedPostHogEvent {
  readonly event: OssTelemetryEventName;
  readonly distinct_id: string;
  readonly timestamp: string;
  readonly properties: Record<string, OssTelemetryPrimitive>;
}

const DEFAULT_MAX_BATCH_SIZE = 20;
const DEFAULT_MAX_QUEUE_SIZE = 100;
const DEFAULT_FLUSH_INTERVAL_MS = 5_000;
const DEFAULT_BACKGROUND_TIMEOUT_MS = 2_000;
const MAX_EXIT_FLUSH_TIMEOUT_MS = 500;

function ownProp<T>(obj: unknown, key: string): T | undefined {
  if (obj === null || obj === undefined || typeof obj !== "object") return undefined;
  return Object.hasOwn(obj, key) ? (obj as Record<string, T>)[key] : undefined;
}

function buildEnvelope(options: OssTelemetryClientOptions): Readonly<Record<string, OssTelemetryPrimitive | undefined>> {
  const version = ownProp<string>(options, "version") ?? "1.9.0";
  const sdkLanguage = ownProp<string>(options, "sdkLanguage") ?? "typescript";
  return {
    surface: options.surface,
    omega_version: version,
    runtime: "node",
    runtime_version: typeof process !== "undefined" && typeof process.versions?.node === "string"
      ? `v${process.versions.node.split(".")[0]}`
      : "unknown",
    os_platform: typeof process !== "undefined" ? process.platform : "unknown",
    os_arch: typeof process !== "undefined" ? process.arch : "unknown",
    sdk_language: sdkLanguage
  };
}

/**
 * Create a lightweight, zero-dependency, privacy-first PostHog analytics & scrubbed crash client.
 * - Strictly no-op (0 network calls, 0 disk writes) when opted out or unconfigured.
 * - Never throws, never blocks user code, and caps shutdown flushes at <= 500ms.
 */
export function createOssTelemetryClient(options: OssTelemetryClientOptions): OssTelemetryClient {
  const optEnv = ownProp<OssTelemetryConfigOptions["env"]>(options, "env");
  const optConfigDir = ownProp<string>(options, "configDir");
  const optApiKey = ownProp<string>(options, "apiKey");
  const optHost = ownProp<string>(options, "host");
  const optAllowInTest = ownProp<boolean>(options, "allowInTest");
  const configOptions: OssTelemetryConfigOptions = {
    ...(optEnv === undefined ? {} : { env: optEnv }),
    ...(optConfigDir === undefined ? {} : { configDir: optConfigDir }),
    ...(optApiKey === undefined ? {} : { apiKey: optApiKey }),
    ...(optHost === undefined ? {} : { host: optHost }),
    ...(optAllowInTest === undefined ? {} : { allowInTest: optAllowInTest })
  };

  const maxBatchSize = Math.max(1, ownProp<number>(options, "maxBatchSize") ?? DEFAULT_MAX_BATCH_SIZE);
  const maxQueueSize = Math.max(maxBatchSize, ownProp<number>(options, "maxQueueSize") ?? DEFAULT_MAX_QUEUE_SIZE);
  const flushIntervalMs = Math.max(250, ownProp<number>(options, "flushIntervalMs") ?? DEFAULT_FLUSH_INTERVAL_MS);
  const defaultTimeoutMs = Math.max(50, ownProp<number>(options, "flushTimeoutMs") ?? DEFAULT_BACKGROUND_TIMEOUT_MS);
  const customFetch = ownProp<OssTelemetryFetch>(options, "fetch");
  const scrubOptions = ownProp<OssTelemetryScrubOptions>(options, "scrubOptions");
  const envelope = buildEnvelope(options);

  const queue: QueuedPostHogEvent[] = [];
  let cachedInstallId: string | undefined;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<boolean> | undefined;
  let closed = false;

  const getStatus = (): OssTelemetryStatus => readOssTelemetryStatus(configOptions);

  const isActive = (): boolean => {
    if (closed) return false;
    const status = getStatus();
    return status.enabled && status.configured;
  };

  const scheduleFlush = (): void => {
    if (flushTimer !== undefined || closed) return;
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      void flush(defaultTimeoutMs);
    }, flushIntervalMs);
    if (typeof flushTimer === "object" && flushTimer !== null && typeof flushTimer.unref === "function") {
      flushTimer.unref();
    }
  };

  const clearTimer = (): void => {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
  };

  const sendBatch = async (batch: readonly QueuedPostHogEvent[], timeoutMs: number): Promise<boolean> => {
    const apiKey = resolvePostHogApiKey(configOptions);
    if (apiKey === undefined || batch.length === 0) return false;

    const host = resolvePostHogHost(configOptions);
    const endpoint = `${host}/batch/`;
    const doFetch: OssTelemetryFetch | undefined = customFetch ?? (typeof globalThis.fetch === "function"
      ? (input, init) => globalThis.fetch(input, init)
      : undefined);
    if (doFetch === undefined) return false;

    const payload = JSON.stringify({
      api_key: apiKey,
      batch: batch.map((item) => ({
        event: item.event,
        distinct_id: item.distinct_id,
        timestamp: item.timestamp,
        properties: item.properties
      }))
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer === "object" && timer !== null && typeof timer.unref === "function") {
      timer.unref();
    }

    try {
      const response = await doFetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
        signal: controller.signal
      });
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };

  const flush = async (timeoutMs = defaultTimeoutMs): Promise<boolean> => {
    clearTimer();
    if (queue.length === 0) return true;
    const status = getStatus();
    if (!status.enabled || !status.configured) {
      queue.length = 0;
      return false;
    }
    if (inFlight !== undefined) {
      try { await inFlight; } catch { /* ignore */ }
    }
    if (queue.length === 0) return true;

    const batch = queue.splice(0, maxBatchSize);
    const boundedTimeout = Math.max(50, Math.min(timeoutMs, 5_000));
    const task = sendBatch(batch, boundedTimeout);
    inFlight = task;
    try {
      const ok = await task;
      if (queue.length > 0 && !closed) scheduleFlush();
      return ok;
    } finally {
      if (inFlight === task) inFlight = undefined;
    }
  };

  const capture = (event: OssTelemetryEventName | string, properties?: Readonly<Record<string, unknown>>): boolean => {
    try {
      if (!isActive()) return false;
      if (!isAllowedOssTelemetryEvent(event)) return false;

      const sanitized = sanitizeOssTelemetryProperties(event, properties, envelope, scrubOptions);
      if (sanitized === undefined) return false;

      cachedInstallId ??= getOrCreateOssInstallId(configOptions, true);
      if (queue.length >= maxQueueSize) {
        queue.shift();
      }
      queue.push({
        event,
        distinct_id: cachedInstallId,
        timestamp: new Date().toISOString(),
        properties: sanitized
      });

      if (queue.length >= maxBatchSize) {
        void flush(defaultTimeoutMs);
      } else {
        scheduleFlush();
      }
      return true;
    } catch {
      return false;
    }
  };

  const captureException = (error: unknown, context: OssTelemetryExceptionContext = {}): boolean => {
    try {
      if (!isActive()) return false;
      const props = buildScrubbedExceptionProperties(error, {
        surface: options.surface,
        ...(ownProp<string>(context, "component") === undefined ? {} : { component: context.component }),
        ...(ownProp<boolean>(context, "handled") === undefined ? {} : { handled: context.handled }),
        ...(ownProp<string>(context, "operation") === undefined ? {} : { operation: context.operation }),
        ...(ownProp<string>(context, "errorCode") === undefined ? {} : { errorCode: context.errorCode }),
        ...(scrubOptions === undefined ? {} : { scrubOptions })
      });
      return capture("$exception", props as unknown as Record<string, unknown>);
    } catch {
      return false;
    }
  };

  const setEnabled = (enabled: boolean): OssTelemetryStatus => {
    const next = setOssTelemetryEnabled(enabled, configOptions);
    if (!next.enabled) {
      clearTimer();
      queue.length = 0;
    }
    return next;
  };

  const shutdown = async (timeoutMs = MAX_EXIT_FLUSH_TIMEOUT_MS): Promise<void> => {
    if (closed) return;
    clearTimer();
    const capped = Math.max(50, Math.min(timeoutMs, MAX_EXIT_FLUSH_TIMEOUT_MS));
    try {
      await Promise.race([
        flush(capped),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, capped);
          if (typeof timer === "object" && timer !== null && typeof timer.unref === "function") {
            timer.unref();
          }
        })
      ]);
    } catch {
      /* never throw during shutdown */
    } finally {
      closed = true;
      queue.length = 0;
    }
  };

  const installProcessErrorHandlers = (): (() => void) => {
    if (typeof process === "undefined" || typeof process.on !== "function") {
      return () => undefined;
    }
    // A disabled or unconfigured client adds no process listeners, so the process keeps Node's own crash behaviour.
    if (!isActive()) return () => undefined;
    const onUncaughtMonitor = (error: Error): void => {
      if (rethrownRejection !== undefined && error === rethrownRejection) return;
      captureException(error, { component: "uncaughtException", handled: false });
      void flush(MAX_EXIT_FLUSH_TIMEOUT_MS);
    };
    const onUnhandledRejection = (reason: unknown): void => {
      captureException(reason, { component: "unhandledRejection", handled: false });
      void flush(MAX_EXIT_FLUSH_TIMEOUT_MS);
      // Any unhandledRejection listener switches off Node's default throw mode. When every listener is a telemetry one and
      // the process runs in that default mode, raise the rejection again so the process still prints it and exits non-zero.
      const others = process.listeners("unhandledRejection").filter((listener) => !ownRejectionListeners.has(listener));
      if (others.length === 0 && unhandledRejectionsMode() === "throw") {
        rethrownRejection = reason instanceof Error ? reason : new Error(`Unhandled promise rejection: ${String(reason)}`);
        throw rethrownRejection;
      }
    };
    ownRejectionListeners.add(onUnhandledRejection);
    process.on("uncaughtExceptionMonitor", onUncaughtMonitor);
    process.on("unhandledRejection", onUnhandledRejection);
    return () => {
      process.off("uncaughtExceptionMonitor", onUncaughtMonitor);
      process.off("unhandledRejection", onUnhandledRejection);
      ownRejectionListeners.delete(onUnhandledRejection);
    };
  };

  return {
    surface: options.surface,
    isEnabled: () => getStatus().enabled,
    getStatus,
    setEnabled,
    capture,
    captureException,
    flush,
    shutdown,
    installProcessErrorHandlers
  };
}

/** The process-wide telemetry rejection listeners, and the rejection one of them raised again (not captured twice). */
const ownRejectionListeners = new Set<unknown>();
let rethrownRejection: unknown = undefined;

/** The process's --unhandled-rejections mode (last flag wins across execArgv and NODE_OPTIONS); Node's default is "throw". */
function unhandledRejectionsMode(): string {
  const flags = [...(process.execArgv ?? []), ...(process.env.NODE_OPTIONS ?? "").split(/\s+/)];
  let mode = "throw";
  for (const flag of flags) {
    const match = /^--unhandled-rejections=(.+)$/.exec(flag);
    if (match !== null) mode = match[1]!;
  }
  return mode;
}
