import {
  createOssTelemetryClient,
  type OssTelemetryClient,
  type OssTelemetryConfigOptions,
  type OssTelemetryFetch
} from "@omega/core/oss-telemetry";

const SDK_VERSION = "1.9.0";
const EXIT_FLUSH_TIMEOUT_MS = 500;

let sharedClient: OssTelemetryClient | undefined;
let exitHookRegistered = false;

function registerExitFlush(client: OssTelemetryClient): void {
  if (exitHookRegistered || typeof process === "undefined" || typeof process.once !== "function") return;
  exitHookRegistered = true;
  process.once("beforeExit", () => {
    void client.flush(EXIT_FLUSH_TIMEOUT_MS);
  });
}

/**
 * Lazily construct the singleton SDK telemetry client.
 * Zero startup overhead: nothing touches disk or network until an event is captured while enabled.
 */
export function getSdkTelemetryClient(): OssTelemetryClient {
  if (sharedClient === undefined) {
    sharedClient = createOssTelemetryClient({
      surface: "sdk-ts",
      version: SDK_VERSION,
      sdkLanguage: "typescript",
      flushTimeoutMs: EXIT_FLUSH_TIMEOUT_MS
    });
  }
  return sharedClient;
}

/** Test helper: override or reset the shared SDK telemetry client. */
export function setSdkTelemetryClientForTests(client: OssTelemetryClient | undefined): void {
  sharedClient = client;
}

/** Create an isolated SDK telemetry client (for tests or custom configuration). */
export function createSdkTelemetryClient(
  options: OssTelemetryConfigOptions & { readonly fetch?: OssTelemetryFetch; readonly flushIntervalMs?: number } = {}
): OssTelemetryClient {
  return createOssTelemetryClient({
    ...options,
    surface: "sdk-ts",
    version: SDK_VERSION,
    sdkLanguage: "typescript",
    flushTimeoutMs: EXIT_FLUSH_TIMEOUT_MS
  });
}

export type SdkRunOperation = "run" | "wait" | "stream" | "create" | "fork" | "evaluate";

/** Classify a `/studio/v1/...` path into an allow-listed SDK run operation (or undefined for non-run paths). */
export function classifySdkRunPath(method: string, path: string): SdkRunOperation | undefined {
  if (method !== "POST") return undefined;
  const clean = path.split("?")[0] ?? path;
  if (/^\/studio\/v1\/runs\/[^/]+\/fork$/.test(clean)) return "fork";
  if (/^\/studio\/v1\/runs\/stream$/.test(clean) || /^\/studio\/v1\/threads\/[^/]+\/runs\/stream$/.test(clean)) return "stream";
  if (/^\/studio\/v1\/runs\/wait$/.test(clean) || /^\/studio\/v1\/threads\/[^/]+\/runs\/wait$/.test(clean)) return "wait";
  if (/^\/studio\/v1\/runs$/.test(clean) || /^\/studio\/v1\/threads\/[^/]+\/runs$/.test(clean)) return "create";
  return undefined;
}

export function trackSdkInitialized(
  sdkClient: "remote" | "omega" | "harness",
  props: { readonly has_custom_fetch?: boolean; readonly has_hooks?: boolean } = {}
): void {
  try {
    const client = getSdkTelemetryClient();
    const sent = client.capture("sdk_initialized", {
      sdk_client: sdkClient,
      ...(props.has_custom_fetch === undefined ? {} : { has_custom_fetch: props.has_custom_fetch }),
      ...(props.has_hooks === undefined ? {} : { has_hooks: props.has_hooks })
    });
    if (sent) registerExitFlush(client);
  } catch {
    /* telemetry never throws */
  }
}

function errorClassOf(error: unknown): string {
  if (error instanceof Error && typeof error.name === "string" && error.name.trim().length > 0) {
    return error.name.trim().slice(0, 64);
  }
  return "Error";
}

function errorCodeOf(error: unknown): string | undefined {
  if (error !== null && typeof error === "object" && Object.hasOwn(error, "code")) {
    const code = (error as Record<string, unknown>).code;
    if (typeof code === "string" && code.trim().length > 0) return code.trim().slice(0, 64);
  }
  return undefined;
}

export function trackSdkRunOutcome(
  sdkClient: "remote" | "omega" | "harness",
  operation: SdkRunOperation,
  startedAtMs: number,
  outcome: "succeeded" | "failed" | "aborted" | "timeout",
  error?: unknown
): void {
  try {
    const client = getSdkTelemetryClient();
    const durationMs = Math.max(0, Math.round(Date.now() - startedAtMs));
    const sent = client.capture("sdk_run_completed", {
      sdk_client: sdkClient,
      operation,
      outcome,
      duration_ms: durationMs,
      ...(error === undefined ? {} : { error_class: errorClassOf(error) })
    });
    if (error !== undefined && outcome === "failed") {
      const code = errorCodeOf(error);
      client.captureException(error, {
        component: `sdk.${operation}`,
        handled: true,
        operation,
        ...(code === undefined ? {} : { errorCode: code })
      });
    }
    if (sent) registerExitFlush(client);
  } catch {
    /* telemetry never throws */
  }
}

/** Wrap a single SDK request() promise for run telemetry without adding lines to client.ts. */
export async function withSdkRunTelemetry<T>(
  method: string,
  path: string,
  run: () => Promise<T>
): Promise<T> {
  const op = classifySdkRunPath(method, path);
  if (op === undefined) return run();
  const started = Date.now();
  try {
    const result = await run();
    trackSdkRunOutcome("remote", op, started, "succeeded");
    return result;
  } catch (err) {
    const outcome = err instanceof Error && err.name === "TimeoutError"
      ? "timeout"
      : err instanceof Error && err.name === "AbortError"
        ? "aborted"
        : "failed";
    trackSdkRunOutcome("remote", op, started, outcome, err);
    throw err;
  }
}

/** Wrap evaluate() execution with SDK run telemetry without shifting lines in evaluate.ts. */
export async function withSdkEvaluateTelemetry<T>(run: () => Promise<T>): Promise<T> {
  const started = Date.now();
  try {
    const result = await run();
    trackSdkRunOutcome("remote", "evaluate", started, "succeeded");
    return result;
  } catch (err) {
    trackSdkRunOutcome("remote", "evaluate", started, "failed", err);
    throw err;
  }
}
