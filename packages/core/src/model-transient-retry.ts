/**
 * model-transient-retry.ts — bounded run-level retry of transient provider and transport failures
 * (`HTTP 500/502/503/504`, dropped/reset/refused/timed-out connections, pre-output stream interruptions,
 * and relay `upstream_stalled` errors).
 *
 * Distinct from `createRetryingModelProvider`: bare Chat Completions providers wrapped without
 * `isAdditionalReplaySafe` (or unwrapped custom providers) fail the run on the first transient socket
 * reset or 5xx. This layer retries only before any stream output has arrived, never retries 4xx or
 * aborted requests, respects `isOneKeyReplayForbidden`, and never multiplies retries after an inner
 * transport wrapper has already spent retry attempts.
 */

import { MODEL_STREAM_INTERRUPTED_ERROR_CODE, ModelStreamInterruptedError } from "./model-stream-integrity.js";
import { modelRequestDispatchState } from "./model-provider-http-error.js";
import { isModelTransportFinal, isModelTransportRetriesExhausted, modelRetryDelayMs, modelRetryEnabled } from "./model-retry.js";
import { isOneKeyReplayForbidden } from "./one-key-gateway-evidence.js";
import { errorForbidsModelResend } from "./openai-responses-mcp.js";
import { ownField } from "./own-fields.js";
import { isProviderMaskRefusal } from "./provider-secret-mask.js";

/** Fixed, value-free class names recorded on `model.call.retried` trace events. */
export type TransientModelErrorClass =
  | "http_500"
  | "http_502"
  | "http_503"
  | "http_504"
  | "connection_reset"
  | "connection_refused"
  | "socket_hang_up"
  | "socket_timeout"
  | "stream_interrupted"
  | "upstream_stalled"
  | "retryable";

/** Defaults for the runtime's bounded transient model-call retry. */
export const DEFAULT_RUNTIME_MODEL_RETRY_MAX_RETRIES = 3;
export const DEFAULT_RUNTIME_MODEL_RETRY_BASE_DELAY_MS = 2_000;
export const DEFAULT_RUNTIME_MODEL_RETRY_MAX_DELAY_MS = 20_000;

export interface RuntimeModelRetryOptions {
  /** Turn the runtime's transient retry on or off. Default: on unless `OMEGA_MODEL_RETRY=off|0|false`. */
  readonly enabled?: boolean;
  /** Maximum retries after the first attempt. Default: 3. */
  readonly maxRetries?: number;
  /** Base exponential backoff delay in ms. Default: 2000. */
  readonly baseDelayMs?: number;
  /** Maximum backoff delay in ms. Default: 20000. */
  readonly maxDelayMs?: number;
  /** Backoff jitter mode. Default: `"full"`. */
  readonly jitter?: "full" | "none";
  /** Optional random source in `[0, 1)` for jitter (tests). */
  readonly random?: () => number;
  /** Optional sleep function (tests). */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Explicit opt-in to retry mid-stream transport cuts even after model output began. Default: `false`. */
  readonly resendStreamCutAfterOutput?: boolean;
}

export interface ResolvedRuntimeModelRetryPolicy {
  readonly enabled: boolean;
  readonly maxRetries: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly jitter: "full" | "none";
  readonly random: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly resendStreamCutAfterOutput: boolean;
}

const ABORT_CODES = new Set(["ABORT_ERR", "ERR_ABORTED", "UND_ERR_ABORTED"]);
const RESET_CODES = new Set(["ECONNRESET", "UND_ERR_SOCKET", "ERR_SOCKET_CLOSED", "EPIPE", "ECONNABORTED", "ERR_STREAM_PREMATURE_CLOSE"]);
const REFUSED_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN", "UND_ERR_CONNECT"]);
const TIMEOUT_CODES = new Set(["ETIMEDOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_CONNECT_TIMEOUT", "TIMEOUT_ERR"]);

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

function errorChain(root: unknown): unknown[] {
  const chain: unknown[] = [];
  const pending: unknown[] = [root];
  const seen = new WeakSet<object>();
  while (pending.length > 0 && chain.length < 32) {
    const value = pending.shift();
    if (value !== null && typeof value === "object") {
      if (seen.has(value)) continue;
      seen.add(value);
    }
    chain.push(value);
    if (value !== null && (typeof value === "object" || typeof value === "function")) {
      const cause = readProp(value, "cause");
      if (cause !== undefined) pending.push(cause);
      const errors = readProp(value, "errors");
      if (Array.isArray(errors)) pending.push(...errors);
    }
  }
  return chain;
}

const UNREADABLE_PROP = Symbol("unreadable-retry-prop");

/** Reads a data property without invoking getters; returns UNREADABLE_PROP if an accessor is encountered. */
function readRetryDataProp(value: unknown, key: string): unknown {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return undefined;
  let holder: object | null = value;
  for (let depth = 0; holder !== null && depth < 32; depth += 1) {
    const desc = Object.getOwnPropertyDescriptor(holder, key);
    if (desc !== undefined) return Object.hasOwn(desc, "value") ? desc.value : UNREADABLE_PROP;
    holder = Object.getPrototypeOf(holder);
  }
  return undefined;
}

/** Fail closed when any error in the chain carries an explicit retry veto or an unreadable retry-control field. */
function hasRetryVetoOrUnreadableField(error: unknown): boolean {
  for (const entry of errorChain(error)) {
    const replaySafe = readRetryDataProp(entry, "replaySafe");
    const retryable = readRetryDataProp(entry, "retryable");
    const phase = readRetryDataProp(entry, "phase");
    const name = readRetryDataProp(entry, "name");
    const code = readRetryDataProp(entry, "code");
    if (
      replaySafe === UNREADABLE_PROP
      || retryable === UNREADABLE_PROP
      || phase === UNREADABLE_PROP
      || name === UNREADABLE_PROP
      || code === UNREADABLE_PROP
      || replaySafe === false
      || retryable === false
      || (typeof phase === "string" && phase !== "request")
    ) {
      return true;
    }
  }
  return false;
}

/** Reads a data property without invoking getters on potentially hostile error objects. */
function readProp(value: unknown, key: string): unknown {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return undefined;
  let holder: object | null = value;
  for (let depth = 0; holder !== null && depth < 32; depth += 1) {
    const desc = Object.getOwnPropertyDescriptor(holder, key);
    if (desc !== undefined) return Object.hasOwn(desc, "value") ? desc.value : undefined;
    holder = Object.getPrototypeOf(holder);
  }
  return undefined;
}

function isStreamInterruptedEntry(entry: unknown): boolean {
  return entry instanceof ModelStreamInterruptedError
    || (entry instanceof Error && readProp(entry, "code") === MODEL_STREAM_INTERRUPTED_ERROR_CODE);
}

/** A typed mid-stream cut of the transport (`transportCut: true`), the only failure resendStreamCutAfterOutput resends. */
function isTransportCutInterruption(error: unknown): boolean {
  return error instanceof ModelStreamInterruptedError && Object.getOwnPropertyDescriptor(error, "transportCut")?.value === true;
}

function safeHttpStatus(chain: readonly unknown[]): number | undefined {
  for (const entry of chain) {
    if (isAbortEntry(entry) || isTimeoutEntry(entry) || isStreamInterruptedEntry(entry)) return undefined;
    const response = readProp(entry, "response");
    for (const candidate of [
      readProp(entry, "status"),
      readProp(entry, "statusCode"),
      readProp(entry, "httpStatus"),
      readProp(entry, "code"),
      readProp(response, "status")
    ]) {
      if (typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 100 && candidate <= 599) {
        return candidate;
      }
    }
  }
  return undefined;
}

function isAbortEntry(entry: unknown): boolean {
  const name = readProp(entry, "name");
  const code = readProp(entry, "code");
  return name === "AbortError" || (typeof code === "string" && ABORT_CODES.has(code.toUpperCase()));
}

function isTimeoutEntry(entry: unknown): boolean {
  const name = readProp(entry, "name");
  if (name === "TimeoutError") return true;
  const code = readProp(entry, "code");
  return (typeof code === "string" && TIMEOUT_CODES.has(code.toUpperCase()))
    || (entry instanceof DOMException && code === DOMException.TIMEOUT_ERR);
}

/**
 * Classifies an error into a closed, value-free transient model-call error class, or `undefined` when
 * the failure is not a transient provider/transport error (for example 4xx client/rate errors, aborts,
 * refusals, or runtime limit errors).
 */
export function transientModelErrorClass(error: unknown): TransientModelErrorClass | undefined {
  if (error === undefined || error === null) return undefined;
  if (isProviderMaskRefusal(error)) return undefined;
  const chain = errorChain(error);
  for (const entry of chain) {
    if (isAbortEntry(entry)) return undefined;
    if (readProp(entry, "admissionRefusal") !== undefined) return undefined;
    const name = readProp(entry, "name");
    if (
      name === "OmegaModelRefusalError"
      || name === "OmegaRunLimitExceededError"
      || name === "OmegaFinalResponseRequiredError"
      || name === "ContextWindowExceededError"
      || name === "Retryable"
      || name === "NonRetryable"
    ) {
      return undefined;
    }
  }

  const messages = chain
    .map((entry) => (typeof entry === "string" ? entry : typeof readProp(entry, "message") === "string" ? (readProp(entry, "message") as string) : undefined))
    .filter((m): m is string => m !== undefined);
  const hasUpstreamStalled = messages.some((m) => /\bupstream[_ -]?stalled\b/i.test(m));

  const status = safeHttpStatus(chain);
  if (status !== undefined) {
    if (status < 500 || status >= 600) return undefined;
    if (hasUpstreamStalled) return "upstream_stalled";
    if (status === 500) return "http_500";
    if (status === 502) return "http_502";
    if (status === 503) return "http_503";
    if (status === 504) return "http_504";
    return "retryable";
  }

  for (const entry of chain) {
    if (isStreamInterruptedEntry(entry)) return "stream_interrupted";
    if (isTimeoutEntry(entry)) return "socket_timeout";
    const rawCode = readProp(entry, "code");
    if (typeof rawCode === "string") {
      const code = rawCode.toUpperCase();
      if (RESET_CODES.has(code)) return "connection_reset";
      if (REFUSED_CODES.has(code)) return "connection_refused";
      if (TIMEOUT_CODES.has(code)) return "socket_timeout";
      if (code.startsWith("ERR_HTTP2_")) return "connection_reset";
    }
  }

  if (hasUpstreamStalled) return "upstream_stalled";
  for (const entry of chain) {
    const message = typeof entry === "string" ? entry : typeof readProp(entry, "message") === "string" ? (readProp(entry, "message") as string) : undefined;
    if (message === undefined) continue;
    if (/socket hang ?up|premature close/i.test(message)) return "socket_hang_up";
    if (/\beconnreset\b|other side closed/i.test(message)) return "connection_reset";
    if (/\beconnrefused\b|\benotfound\b|\beai_again\b|\behostunreach\b|\benetunreach\b/i.test(message)) return "connection_refused";
    if (/\betimedout\b|headers timeout|body timeout/i.test(message)) return "socket_timeout";
    if (entry instanceof TypeError && (/fetch failed/i.test(message) || /\bterminated\b/i.test(message))) return "connection_reset";
  }

  return undefined;
}

/** Resolves the runtime's `modelRetry` option and `OMEGA_MODEL_RETRY` env switch into a concrete policy. */
export function resolveRuntimeModelRetryOptions(
  option: boolean | RuntimeModelRetryOptions | undefined,
  env: Readonly<Record<string, string | undefined>> = typeof process !== "undefined" ? process.env : {}
): ResolvedRuntimeModelRetryPolicy {
  if (option === false) {
    return {
      enabled: false,
      maxRetries: 0,
      baseDelayMs: DEFAULT_RUNTIME_MODEL_RETRY_BASE_DELAY_MS,
      maxDelayMs: DEFAULT_RUNTIME_MODEL_RETRY_MAX_DELAY_MS,
      jitter: "full",
      random: Math.random,
      sleep: defaultSleep,
      resendStreamCutAfterOutput: false
    };
  }
  const obj = typeof option === "object" && option !== null ? option : undefined;
  const enabledField = obj !== undefined ? ownField(obj, "enabled") : undefined;
  if (enabledField !== undefined && typeof enabledField !== "boolean") {
    throw new TypeError("modelRetry.enabled must be a boolean.");
  }
  const enabled = enabledField !== undefined
    ? enabledField
    : option === true || obj !== undefined
      ? true
      : modelRetryEnabled(env.OMEGA_MODEL_RETRY, true);
  const rawMax = obj !== undefined ? ownField(obj, "maxRetries") : undefined;
  if (rawMax !== undefined && (typeof rawMax !== "number" || !Number.isSafeInteger(rawMax) || rawMax < 0)) {
    throw new RangeError(`modelRetry.maxRetries must be a non-negative safe integer, got ${String(rawMax)}.`);
  }
  const rawBase = obj !== undefined ? ownField(obj, "baseDelayMs") : undefined;
  if (rawBase !== undefined && (typeof rawBase !== "number" || !Number.isFinite(rawBase) || rawBase < 0)) {
    throw new RangeError(`modelRetry.baseDelayMs must be a non-negative finite number, got ${String(rawBase)}.`);
  }
  const rawMaxDelay = obj !== undefined ? ownField(obj, "maxDelayMs") : undefined;
  if (rawMaxDelay !== undefined && (typeof rawMaxDelay !== "number" || !Number.isFinite(rawMaxDelay) || rawMaxDelay < 0)) {
    throw new RangeError(`modelRetry.maxDelayMs must be a non-negative finite number, got ${String(rawMaxDelay)}.`);
  }
  const rawResendAfterOutput = obj !== undefined ? ownField(obj, "resendStreamCutAfterOutput") : undefined;
  if (rawResendAfterOutput !== undefined && typeof rawResendAfterOutput !== "boolean") {
    throw new TypeError("modelRetry.resendStreamCutAfterOutput must be a boolean.");
  }
  const rawJitter = obj !== undefined ? ownField(obj, "jitter") : undefined;
  if (rawJitter !== undefined && rawJitter !== "full" && rawJitter !== "none") {
    throw new TypeError('modelRetry.jitter must be "full" or "none".');
  }
  const baseDelayMs = rawBase ?? DEFAULT_RUNTIME_MODEL_RETRY_BASE_DELAY_MS;
  const maxDelayMs = Math.max(baseDelayMs, rawMaxDelay ?? DEFAULT_RUNTIME_MODEL_RETRY_MAX_DELAY_MS);
  return {
    enabled,
    maxRetries: rawMax ?? DEFAULT_RUNTIME_MODEL_RETRY_MAX_RETRIES,
    baseDelayMs,
    maxDelayMs,
    jitter: rawJitter ?? "full",
    random: obj !== undefined && typeof ownField(obj, "random") === "function" ? (ownField(obj, "random") as () => number) : Math.random,
    sleep: obj !== undefined && typeof ownField(obj, "sleep") === "function" ? (ownField(obj, "sleep") as (ms: number) => Promise<void>) : defaultSleep,
    resendStreamCutAfterOutput: rawResendAfterOutput === true
  };
}

function sleepAbortable(sleep: (ms: number) => Promise<void>, ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal === undefined) return sleep(ms);
  if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("Model retry aborted."));
  if (sleep === defaultSleep) {
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(signal.reason instanceof Error ? signal.reason : new Error("Model retry aborted."));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason instanceof Error ? signal.reason : new Error("Model retry aborted."));
    signal.addEventListener("abort", onAbort, { once: true });
    sleep(ms).then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Runs one model call with bounded retry of transient provider/transport failures.
 * Never retries when disabled, aborted, One-Key replay-forbidden, already retried by an inner
 * transport wrapper, or after stream output has already started.
 */
export async function retryTransientModelCall<T>(
  runAttempt: () => Promise<T>,
  options: {
    readonly policy: ResolvedRuntimeModelRetryPolicy;
    readonly signal?: AbortSignal | undefined;
    readonly canRetryError?: (error: unknown) => boolean;
    readonly onRetry?: (info: { readonly attempt: number; readonly errorClass: TransientModelErrorClass; readonly delayMs: number }) => Promise<void> | void;
  }
): Promise<T> {
  const { policy, signal, canRetryError, onRetry } = options;
  let retries = 0;
  for (;;) {
    try {
      return await runAttempt();
    } catch (error) {
      if (!policy.enabled || retries >= policy.maxRetries) throw error;
      if (isSignalAborted(signal)) throw error;
      let errorClass: TransientModelErrorClass | undefined;
      try {
        if (isOneKeyReplayForbidden(error)) throw error;
        if (errorForbidsModelResend(error) || hasRetryVetoOrUnreadableField(error)) throw error;
        const dispatched = modelRequestDispatchState(error);
        if (dispatched === true || dispatched === "unknown") throw error;
        if (isModelTransportRetriesExhausted(error)) throw error;
        // An inner retry wrapper rules a mid-stream transport cut after output final without spending a retry when its own
        // policy does not resend after output. resendStreamCutAfterOutput here opts in to that resend, so this layer may still
        // resend it within its own maxRetries; canRetryError applies the opt-in and the resend vetoes, and spent inner retries are never stacked.
        if (isModelTransportFinal(error) && !(policy.resendStreamCutAfterOutput && isTransportCutInterruption(error))) throw error;
        if (canRetryError !== undefined && !canRetryError(error)) throw error;
        errorClass = transientModelErrorClass(error);
      } catch {
        throw error;
      }
      if (errorClass === undefined) throw error;
      const cap = modelRetryDelayMs(retries, policy.baseDelayMs, policy.maxDelayMs);
      const delayMs = policy.jitter === "full" ? Math.floor(policy.random() * cap) : cap;
      retries += 1;
      await onRetry?.({ attempt: retries, errorClass, delayMs });
      if (isSignalAborted(signal)) throw error;
      await sleepAbortable(policy.sleep, delayMs, signal);
    }
  }
}
