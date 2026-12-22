/**
 * Shared provider transport retry policy (`omega-model-retry/v1`).
 *
 * This wrapper only retries transport failures. It deliberately does not impose token, turn, or cost
 * limits; those remain the responsibility of the provider and the existing budget wrappers.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { forwardedCountTokens } from "./model-token-count.js";
import { types as utilTypes } from "node:util";
import {
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  OMEGA_MODEL_PROVIDER_SPEND_BINDING,
  type ModelProvider,
  type ModelRequest, type ModelResponse,
  type ModelStreamEvent
} from "./types.js";
import { projectModelRequestForProviderToolResultMedia } from "./model-provider-media.js";
import { modelProviderDeclaration } from "./model-provider-declaration.js";
import { inheritedThroughPlainLayers, retryPhysicalMaps } from "./model-provider-physical-map.js";
import { isModelStreamInterruptedError, ModelStreamInterruptedError } from "./model-stream-integrity.js";
import { MODEL_STREAM_STALL_RETRY_STATUS, MODEL_STREAM_STALLED_ERROR_CODE, ModelStreamStalledError, modelStreamStalledErrorOf, notifyModelStreamStallRetry } from "./model-stream-stall.js";
import { modelRequestDispatchState } from "./model-provider-http-error.js";
import { createModelNoSendAttempt, isModelResendVetoed } from "./model-no-send.js";
import { ownField } from "./own-fields.js";
import { createOneKeyGatewayReplayScope, isOneKeyReplayForbidden } from "./one-key-gateway-evidence.js";

export const OMEGA_MODEL_RETRY_PROTOCOL = "omega-model-retry/v1" as const;

export interface ModelTransportRetryPolicy {
  readonly protocol: typeof OMEGA_MODEL_RETRY_PROTOCOL;
  /** Retries after the initial attempt. Total attempts are `maxRetries + 1`. */
  readonly maxRetries: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  /** Optional cumulative scheduled-wait limit per generate/stream invocation, in milliseconds. */
  readonly totalRetryBudgetMs?: number;
}

/** Finite, bounded defaults shared by all model-provider transport wrappers. */
export const DEFAULT_MODEL_TRANSPORT_RETRY_POLICY = {
  protocol: OMEGA_MODEL_RETRY_PROTOCOL,
  maxRetries: 3,
  baseDelayMs: 500,
  maxDelayMs: 8_000
} as const satisfies ModelTransportRetryPolicy;

const CONNECTION_ESTABLISHMENT_CODES = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN"
]);
const RETRYABLE_NETWORK_CODES = new Set([
  ...CONNECTION_ESTABLISHMENT_CODES,
  "ECONNABORTED",
  "ECONNRESET",
  "EPIPE",
  "ERR_NETWORK",
  "ERR_SOCKET_CLOSED",
  "ETIMEDOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
  // A model stream that ended before its wire's end-of-answer event (model-stream-integrity.ts). Transient, but not
  // replay-safe in general: before output it needs caller opt-in; a reasoning-only stream may be resent once.
  "MODEL_STREAM_INTERRUPTED"
]);

const RETRYABLE_TLS_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR",
  "ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"
]);

/** Certificate verification cannot be repaired by waiting; surface it as setup, not a transient retry. */
const DETERMINISTIC_TLS_VERIFICATION_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE"
]);

const RETRYABLE_HTTP2_CODES = new Set([
  "ERR_HTTP2_GOAWAY_SESSION",
  "ERR_HTTP2_INVALID_SESSION",
  "ERR_HTTP2_OUT_OF_STREAMS",
  "ERR_HTTP2_SESSION_ERROR",
  "ERR_HTTP2_SOCKET_UNBOUND",
  "ERR_HTTP2_STREAM_ERROR"
]);

const ABORT_CODES = new Set(["ABORT_ERR", "ERR_ABORTED", "UND_ERR_ABORTED"]);
const NAMED_PROVIDER_STATUS_CODES: Readonly<Record<string, number>> = Object.freeze({
  ABORTED: 409,
  DEADLINE_EXCEEDED: 504,
  INTERNAL: 500,
  RESOURCE_EXHAUSTED: 429,
  UNAVAILABLE: 503,
});
const TRANSIENT_MESSAGE_PATTERN = /fetch failed|other side closed|econnreset|etimedout|eai_again|enotfound|socket hang ?up|network(?:[ _-]?error)?|timed? ?out|premature close|too many requests|rate.?limit|resource.?exhausted|deadline.?exceeded|overloaded|server is busy|service unavailable|unavailable|bad gateway|gateway time|\b(?:408|409|429|5\d\d)\b/i;
const CLIENT_ERROR_MESSAGE_PATTERN = /\b4(?:0[01345]|22)\b|invalid_request|unauthorized|forbidden|not_found|bad request/i;

export interface ModelRetryOptions {
  /**
   * Max retries after the first attempt. Non-finite values fall back to the shared default.
   *
   * @default 3
   */
  readonly maxRetries?: number;
  /**
   * Cumulative scheduled retry-wait budget in ms, per generate/stream invocation (not provider execution
   * time). Unset/non-finite retains the three-retry default; finite values clamp to zero or above.
   * When set, replaces the default retry count; an explicit finite maxRetries still caps attempts.
   * A wait that exceeds the remainder fails immediately, never shortening Retry-After. Budgeted waits
   * are rounded up to at least 1 ms, so zero backoff/jitter cannot cause an unbounded retry loop.
   * Agent provider resolution and Harbor use 600000 ms; core library callers remain opt-in.
   * The agent budget covers typed retryable HTTP responses (429 and retryable 5xx/overloaded), honoring
   * Retry-After. `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `EHOSTUNREACH`, `ENETUNREACH` and `ENETDOWN`
   * qualify only when Omega's private transport in `createModelHttpFetch()` proves that this attempt's single
   * Chat Completions or native Vertex Gemini POST never left the client. A reset or closed socket qualifies only when it ends the attempt's only request before any response arrived (a kept-alive socket the server closed while idle); timeouts do not.
   * A reasoning-only stream replay uses the remaining budget; it does not start a new allowance.
   */
  readonly totalRetryBudgetMs?: number;
  /**
   * Base backoff in ms. Non-finite values fall back to the shared default.
   *
   * @default 500
   */
  readonly baseDelayMs?: number;
  /**
   * Maximum exponential-backoff delay in ms. Default: 8 seconds.
   *
   * @default 8000
   */
  readonly maxDelayMs?: number;
  /**
   * "full" multiplies the capped exponential delay by a fresh random sample and lengthens a vendor
   * Retry-After wait by up to half. "none" preserves deterministic backoff and waits exactly what Retry-After asks.
   *
   * @default "full"
   */
  readonly jitter?: "none" | "full";
  /** Random source for "full" jitter only; must return a finite value in [0, 1). Default: Math.random. */
  readonly random?: () => number;
  /**
   * Longest wait, in ms, the wrapper honours when a vendor's `Retry-After` (or rate-limit reset header)
   * asks for one. A longer ask is not waited out: the vendor's error is thrown at once, because a
   * caller blocked for minutes (or a daily limit) is better served by the error. Default: 60 seconds.
   *
   * @default 60000
   */
  readonly maxRetryAfterMs?: number;
  /** Override the transport-error classifier. */
  readonly isTransient?: (err: unknown) => boolean;
  /**
   * Permits a caller to identify an additional replay-safe response class. Explicit
   * `replaySafe: false` remains terminal. Text and tool calls are never replayed.
   */
  readonly isAdditionalReplaySafe?: (err: unknown) => boolean;
  /**
   * Grant: send a stream again when its only request was answered (status line and headers) and its socket was then
   * closed or reset by the other side before any model output arrived. The stream parser decides what is output: a
   * content, tool-call, reasoning or usage delta is, and so is any raw frame other than an empty Chat Completions frame;
   * SSE comments, heartbeats, keep-alives and a role-only frame are not.
   * Up to 3 such resends per call chain, inside `maxRetries` and `totalRetryBudgetMs` (the lower limit wins): retry
   * layers, model routers, provider failovers and fallback chains share the count, and the next cut ends the call with
   * its error. Once an attempt of the call produced model output, the call gets no more of them. Each one waits the
   * wrapper's backoff for its attempt with jitter, whatever `jitter` is: between half and all of
   * `baseDelayMs * 2 ** attempt`, capped at `maxDelayMs`, or longer when the error asks for a longer wait. A run also
   * has a budget across its calls ({@link ModelRetryOptions.resendStreamCutRunBudget}). Every other veto applies first
   * (dispatch evidence, a one-key replay ban, `replaySafe: false`, an abort, committed output, `maxRetries`,
   * `totalRetryBudgetMs`). It is not used for
   * a request whose body carries a provider-executed tool (web search, code execution, computer use, MCP through the
   * provider, any tool that is not a client function), that turns on a provider search, that goes to a model or host
   * that searches on every call, or whose `metadata.idempotent` is `false`.
   *
   * Either attempt may be billed. Each resend calls `onRetry` with `resentAfterCut: true` and `cutCause`, yields a
   * `model.stream.retracted` event whose metadata carries `resent_after_cut: true` and `cut_cause`, and runs as its
   * own physical attempt under a spend ledger. Re-wrapping a retrying provider keeps the grant it was built with unless
   * the new options set this field.
   *
   * @default false
   */
  readonly resendStreamCutBeforeOutput?: boolean;
  /**
   * Opt-in: retry mid-flight transport cuts (`ModelStreamInterruptedError` with `transportCut: true`) after output, emitting `model.stream.retracted` while honoring all replay vetoes and budgets.
   *
   * @default false
   */
  readonly resendStreamCutAfterOutput?: boolean;
  /**
   * The most stream-cut resends ({@link ModelRetryOptions.resendStreamCutBeforeOutput}) one Omega run may send across
   * all of its model calls, a non-negative integer. Past it the grant stops for that run: a cut fails the call as it
   * does without the grant, and the run's stream carries one `model.stream.retracted` event whose metadata has
   * `reason: "stream_cut_resend_budget_exhausted"` and the budget. A call made outside a run has only the per-call
   * limit. Re-wrapping a retrying provider keeps the budget it was built with unless the new options set this field.
   *
   * @default 10
   */
  readonly resendStreamCutRunBudget?: number;
  /** Injected sleep (tests pass a controlled promise). Default real setTimeout. */
  readonly sleep?: (ms: number) => Promise<void>;
  /**
   * Called for each retry, before the backoff wait, for example to trace it or show the wait in a UI.
   * `request` is the caller's own request, so a host can tell its calls from other users of the same
   * shared wrapper.
   */
  readonly onRetry?: (info: ModelRetryInfo) => void;
  /**
   * Called when the backoff for `attempt` has ended, right before the next attempt is sent. It pairs
   * with `onRetry`: a host that showed "waiting" can restore its previous state.
   *
   * It is not called when the request was aborted during the backoff, because that attempt is never
   * made.
   */
  readonly onRetryResume?: (info: { attempt: number; request: ModelRequest }) => void;
}

/** What `onRetry` receives for one retry. */
export interface ModelRetryInfo {
  /** The attempt about to be sent, from 1. */
  readonly attempt: number;
  /** The backoff before it, in ms. */
  readonly delayMs: number;
  /** What the previous attempt threw. */
  readonly error: unknown;
  /** The caller's own request. */
  readonly request: ModelRequest;
  /** True when this retry is the stream-cut resend ({@link ModelRetryOptions.resendStreamCutBeforeOutput}). */
  readonly resentAfterCut?: true;
  /** How the cut stream ended, on a stream-cut resend. */
  readonly cutCause?: ModelStreamCutCause;
}

/** How a stream cut before any model output ended: the peer closed the answered connection, reset it, or the pipe broke. */
export type ModelStreamCutCause = "headers-then-close" | "socket-reset" | "broken-pipe" | "socket-closed";

/** Normalize the public, secret-free transport policy used by a retry wrapper. */
export function resolveModelTransportRetryPolicy(
  options: Pick<ModelRetryOptions, "maxRetries" | "baseDelayMs" | "maxDelayMs" | "totalRetryBudgetMs"> = {}
): ModelTransportRetryPolicy {
  const budget = Object.hasOwn(options, "totalRetryBudgetMs") ? ownField(options, "totalRetryBudgetMs") : undefined;
  const totalRetryBudgetMs = typeof budget === "number" && Number.isFinite(budget) ? Math.max(0, budget) : undefined;
  return Object.freeze({
    protocol: OMEGA_MODEL_RETRY_PROTOCOL,
    maxRetries: finiteNonNegativeInteger(options.maxRetries, totalRetryBudgetMs === undefined ? DEFAULT_MODEL_TRANSPORT_RETRY_POLICY.maxRetries : Number.MAX_SAFE_INTEGER),
    baseDelayMs: finiteNonNegativeNumber(options.baseDelayMs, DEFAULT_MODEL_TRANSPORT_RETRY_POLICY.baseDelayMs),
    maxDelayMs: finiteNonNegativeNumber(options.maxDelayMs, DEFAULT_MODEL_TRANSPORT_RETRY_POLICY.maxDelayMs),
    ...(totalRetryBudgetMs === undefined ? {} : { totalRetryBudgetMs })
  });
}

/** Default for {@link ModelRetryOptions.maxRetryAfterMs}. */
export const DEFAULT_MODEL_MAX_RETRY_AFTER_MS = 60_000;

/** The raw provider under a wrapper made by {@link createRetryingModelProvider}. */
const RETRY_INNER = Symbol.for("omega.model-retry.inner");

/** True for a provider made by {@link createRetryingModelProvider}. */
export function isRetryingModelProvider(provider: ModelProvider): boolean {
  return (provider as { [RETRY_INNER]?: unknown })[RETRY_INNER] !== undefined;
}

/** Key set (non-enumerable) on an error the retry wrapper has already ruled on. */
export const MODEL_TRANSPORT_FINAL_KEY = "transportRetryFinal" as const;
const MODEL_TRANSPORT_RETRIES_EXHAUSTED_KEY = "transportRetriesExhausted" as const;

/**
 * Tag an error thrown by the retry wrapper as final: the wrapper either spent its attempts or judged the
 * request unsafe to resend. An outer layer (a chat turn loop) must not re-send on top of it, or the
 * attempts multiply ((3 + 1) x (3 + 1) = 16 vendor calls) and an unsafe request is sent again.
 */
export function markModelTransportFinal<T>(error: T, retriesSpent = false): T {
  if (error !== null && typeof error === "object") {
    try {
      Object.defineProperty(error, MODEL_TRANSPORT_FINAL_KEY, { value: true, enumerable: false, configurable: true });
    } catch {
      immutableTransportFinal.add(error); // A frozen replacement error must not reopen an outer retry loop.
    }
    if (retriesSpent) {
      try {
        Object.defineProperty(error, MODEL_TRANSPORT_RETRIES_EXHAUSTED_KEY, { value: true, enumerable: false, configurable: true });
      } catch {
        immutableTransportRetriesExhausted.add(error);
      }
    }
  }
  return error;
}

/** True when a retrying provider already ruled on this error (anywhere in its cause chain). */
export function isModelTransportFinal(error: unknown): boolean {
  return errorChain(error).some((entry) => property(entry, MODEL_TRANSPORT_FINAL_KEY) === true || (entry !== null && typeof entry === "object" && immutableTransportFinal.has(entry)));
}

/** True when an inner retrying provider actually spent at least one retry attempt before throwing this error. */
export function isModelTransportRetriesExhausted(error: unknown): boolean {
  return errorChain(error).some((entry) => property(entry, MODEL_TRANSPORT_RETRIES_EXHAUSTED_KEY) === true || (entry !== null && typeof entry === "object" && immutableTransportRetriesExhausted.has(entry)));
}

/** @internal Callback notified when an inner `createRetryingModelProvider` schedules a retry. */
export type ModelTransportRetryObserver = (info: {
  readonly attempt: number;
  readonly delayMs: number;
  readonly error: unknown;
}) => void;

const transportRetryObserver = new AsyncLocalStorage<ModelTransportRetryObserver>();

/** @internal Observe transport retries performed by `createRetryingModelProvider` within `fn`. */
export function withModelTransportRetryObserver<T>(observer: ModelTransportRetryObserver, fn: () => Promise<T>): Promise<T> {
  return transportRetryObserver.run(observer, fn);
}

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve) => { if (signal?.aborted === true) return resolve(); const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, ms); const stop = (): void => clearTimeout(timer); signal?.addEventListener("abort", stop, { once: true }); }); // a cancelled wait must not keep the process running

/**
 * Classifies retriable provider transport errors. The error's type and fields decide first, entry by entry along
 * the cause chain: an abort is not transient; a `TimeoutError` (by name or code: a call's `timeoutMs` or
 * `totalTimeoutMs`) and a {@link ModelStreamInterruptedError} are; an HTTP status (`status`, `statusCode`,
 * `httpStatus`, a numeric `code`, `response.status`) is when it is 408, 409, 429 or 5xx. Then transport codes.
 * Only when none of those is present is the message read, so a timeout whose message names "500 ms" is never taken
 * for a 500. Transience alone never permits replay: even a refused connection can follow a successful POST and redirect.
 */
export function isTransientModelError(err: unknown): boolean {
  const chain = errorChain(err);

  // A deterministic certificate-verification failure will not heal during backoff. Keep this
  // terminal even when a wrapper also supplies a retryable-looking status or generic fetch message.
  if (chain.some((error) => DETERMINISTIC_TLS_VERIFICATION_CODES.has(codeFrom(error) ?? ""))) return false;

  for (const error of chain) {
    if (isAbortError(error)) return false;
    if (isTimeoutError(error) || isModelStreamInterruptedError(error)) return true;
    const status = statusFrom(error);
    if (status !== undefined) return isRetryableStatus(status);
  }

  for (const error of chain) {
    const code = codeFrom(error);
    if (code !== undefined && isRetryableTransportCode(code)) return true;
  }

  const messages = chain.map(messageFrom).filter((message): message is string => message !== undefined);
  if (messages.some((message) => CLIENT_ERROR_MESSAGE_PATTERN.test(message))) return false;
  return messages.some((message) => TRANSIENT_MESSAGE_PATTERN.test(message));
}

/**
 * The HTTP status a model call failed with, read from the error's fields along its cause chain (`status`,
 * `statusCode`, `httpStatus`, a numeric `code` from 100 to 599, `response.status`), never from its message. A
 * `TimeoutError` (a call's `timeoutMs` or `totalTimeoutMs`), an abort and a {@link ModelStreamInterruptedError} have
 * none, whatever numbers their messages hold: undefined. Use it in an `isAdditionalReplaySafe` or `isTransient` rule
 * instead of matching the message.
 *
 * @param error - What a model call threw.
 * @returns The status, or undefined.
 */
export function modelErrorHttpStatus(error: unknown): number | undefined {
  for (const entry of errorChain(error)) {
    if (isAbortError(entry) || isTimeoutError(entry) || isModelStreamInterruptedError(entry)) return undefined;
    const status = statusFrom(entry);
    if (status !== undefined) return status;
  }
  return undefined;
}

/** Returns the capped exponential backoff for a zero-based retry attempt. */
export function modelRetryDelayMs(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  const normalizedAttempt = finiteNonNegativeInteger(attempt, 0);
  const normalizedBase = finiteNonNegativeNumber(baseDelayMs, 0);
  const normalizedMax = finiteNonNegativeNumber(maxDelayMs, 0);
  return Math.min(normalizedBase * 2 ** Math.min(normalizedAttempt, 53), normalizedMax);
}

/**
 * Wrap a provider so `generate` (and `stream`, when present) retries retryable transport failures.
 * Before text or a tool call, a transient drop after reasoning alone may replay once within the existing budget.
 * The replacement's leading reasoning is suppressed; either physical attempt may be billed.
 */
export function createRetryingModelProvider(given: ModelProvider, options: ModelRetryOptions = {}): ModelProvider {
  const budget = Object.hasOwn(options, "totalRetryBudgetMs") ? ownField(options, "totalRetryBudgetMs") : undefined;
  const jitter = options.jitter === undefined ? "full" : options.jitter;
  if (jitter !== "none" && jitter !== "full") throw new TypeError('Model retry jitter must be "none" or "full".');
  const random = options.random ?? Math.random;
  // Wrapping a retrying provider replaces its policy instead of stacking a second one (3 x 3 attempts). A layer over
  // one (`withCallBudget`, a redaction) is kept: the wrapper under it retries, and what that one ruled final is not re-sent.
  const previous = inheritedThroughPlainLayers<{ inner: ModelProvider; replaySafe?: ModelRetryOptions["isAdditionalReplaySafe"]; resendStreamCut?: boolean;
    resendStreamCutAfter?: boolean; resendStreamCutRunBudget?: number; resendGatewayError?: boolean; resendInternalServerError?: boolean; resendGatewayErrorRunBudget?: number; connectionBackoff?: ConnectionBackoff }>(given, RETRY_INNER);
  const inner = previous?.inner ?? given;
  // Tuning a retrying provider (`{ maxRetries: 5 }`) keeps the replay-safety rule it was built with, so it
  // does not silently lose the rate-limit retry; pass `isAdditionalReplaySafe` to replace the rule.
  options = options.isAdditionalReplaySafe === undefined && previous?.replaySafe !== undefined
    ? { ...options, isAdditionalReplaySafe: previous.replaySafe } : options;
  options = options.resendStreamCutBeforeOutput === undefined && previous?.resendStreamCut === true
    ? { ...options, resendStreamCutBeforeOutput: true } : options;
  options = options.resendStreamCutAfterOutput === undefined && previous?.resendStreamCutAfter === true
    ? { ...options, resendStreamCutAfterOutput: true } : options;
  const resendStreamCutAfterOutput = options.resendStreamCutAfterOutput === true;
  options = withInheritedGatewayErrorGrant(options, previous?.resendGatewayError === true, previous?.resendInternalServerError === true);
  options = withInheritedConnectionBackoff(options, previous?.connectionBackoff);
  const resendStreamCutRunBudget = options.resendStreamCutRunBudget ?? previous?.resendStreamCutRunBudget ?? DEFAULT_STREAM_CUT_RESEND_RUN_BUDGET;
  if (!Number.isInteger(resendStreamCutRunBudget) || resendStreamCutRunBudget < 0) {
    throw new TypeError("Model retry resendStreamCutRunBudget must be a non-negative integer.");
  } const resendGatewayErrorRunBudget = gatewayErrorRunBudgetOf(options, previous?.resendGatewayErrorRunBudget);
  // Respect final decisions from any inner layer, including retries hidden behind a fallback chain.
  // Preserve the new budget even when it is non-enumerable, including physical-map reconstruction.
  options = { ...options, ...(budget === undefined ? {} : { totalRetryBudgetMs: budget }), isTransient: notRuledFinal(options.isTransient ?? isTransientModelError) };
  const maxRetryAfterMs = finiteNonNegativeNumber(options.maxRetryAfterMs, DEFAULT_MODEL_MAX_RETRY_AFTER_MS);
  const policy = resolveModelTransportRetryPolicy(options);
  const totalRetryBudgetMs = ownField(policy, "totalRetryBudgetMs");
  const { maxRetries, baseDelayMs, maxDelayMs } = policy;
  const baseTransient = options.isTransient ?? isTransientModelError;
  const transient = (error: unknown): boolean => baseTransient(error) || (gatewayGrant?.includeInternalServerError === true && gatewayResendStatus(error, true) === 500 && !isModelTransportFinal(error));
  const replaySafe = (error: unknown, proof: Error | undefined, reasoningOnly = false,
    attempt?: { closedBeforeResponse(error: unknown): boolean; closedAfterResponse(error: unknown): boolean } & GatewayErrorAttempt, cutGrant = false): boolean | "cut" | "gateway" => {
    const dispatched = modelRequestDispatchState(error);
    if (dispatched === true || dispatched === "unknown" || isOneKeyReplayForbidden(error)) return false;
    const chain = errorChain(error);
    if (chain.some((entry) => property(entry, "replaySafe") === false)) return false;
    if (reasoningOnly) return isInterruptedTransport(chain);
    if (isReplaySafeError(error, proof) || attempt?.closedBeforeResponse(error) === true) return true;
    // Check gateway-status grants before fallback refusal rules (`withRefusedRetry`) so 502/503/504 keep budgets
    // and retract events; additional replay rules and stream-cut resends follow (`additionalReplaySafety`).
    return additionalReplaySafety(error, attempt, gatewayGrant !== undefined && gatewayErrorGrantApplies(error, attempt, gatewayGrant), options.isAdditionalReplaySafe, cutGrant);
  };
  const resendStreamCut = options.resendStreamCutBeforeOutput === true; const gatewayGrant = gatewayErrorGrantOf(options, maxRetries, resendGatewayErrorRunBudget); const connectionBackoff = connectionBackoffOf(options); const connectCaps = connectRefusedCapsOf(maxRetries, resendGatewayErrorRunBudget, connectionBackoff?.maxResends); const connectRefusedOnly = (error: unknown, proof: Error | undefined): boolean => isModelRequestConnectRefused(error) && !isReplaySafeError(error, proof) && options.isAdditionalReplaySafe?.(error) !== true; const connectionResetOnly = (error: unknown, proof: Error | undefined, attempt: { closedBeforeResponse(error: unknown): boolean } | undefined): boolean => attempt?.closedBeforeResponse(error) === true && !isModelRequestConnectRefused(error) && !isReplaySafeError(error, proof) && options.isAdditionalReplaySafe?.(error) !== true;
  const injectedSleep = options.sleep; const sleep: typeof defaultSleep = injectedSleep !== undefined ? (ms) => injectedSleep(ms) : defaultSleep;
  const onRetry = options.onRetry;
  const onRetryResume = options.onRetryResume;

  /** The wait the vendor asked for, if any: longest asked anywhere in the cause chain. */
  const askedMs = (error: unknown): number | undefined => {
    const asks = errorChain(error).map((entry) => property(entry, "retryAfterMs")).filter((value): value is number => typeof value === "number" && value >= 0);
    return asks.length > 0 ? Math.max(...asks) : undefined;
  };
  const tooLong = (error: unknown): boolean => (askedMs(error) ?? 0) > maxRetryAfterMs;

  const retry = async (attempt: number, error: unknown, request: ModelRequest, remaining: number | undefined,
    cut?: { readonly resentAfterCut: true; readonly cutCause: ModelStreamCutCause } | GatewayErrorTicket["info"], connection?: ConnectionResend): Promise<number> => {
    const exponentialCap = modelRetryDelayMs(attempt, baseDelayMs, maxDelayMs);
    // A stream-cut resend waits with jitter whatever `jitter` is, and at least half the backoff for its attempt: no resend loop.
    const scheduled = connection !== undefined ? connectionWaitMs(connection, maxDelayMs, remaining, random) : cut !== undefined ? exponentialCap / 2 + random() * (exponentialCap / 2) : jitter === "full" ? random() * exponentialCap : exponentialCap;
    const asked = askedMs(error);
    let askedWithJitter = asked ?? 0;
    if (asked !== undefined && asked > 0 && jitter !== "none") {
      const maxBonus = remaining !== undefined && asked <= remaining
        ? Math.min(asked * 0.5, Math.max(0, remaining - asked))
        : asked * 0.5;
      askedWithJitter = Math.min(maxRetryAfterMs, asked + random() * maxBonus);
    }
    const delay = Math.max(scheduled, askedWithJitter);
    const delayMs = remaining === undefined ? delay : Math.max(1, Math.ceil(delay));
    if (remaining !== undefined && (!Number.isFinite(delayMs) || delayMs > remaining)) throw markModelTransportFinal(error, attempt > 0);
    onRetry?.({ attempt: attempt + 1, delayMs, error, request, ...cut, ...connectionInfo(connection) });
    transportRetryObserver.getStore()?.({ attempt: attempt + 1, delayMs, error });
    await sleepWithSignal(sleep(delayMs, request.signal), request.signal);
    onRetryResume?.({ attempt: attempt + 1, request });
    return delayMs;
  };

  const wrapped: ModelProvider = {
    id: inner.id,
    get supports() { return inner.supports; },
    get toolResultMedia() { return inner.toolResultMedia; },
    ...(inner.honorsMaxOutputTokens !== undefined ? { honorsMaxOutputTokens: inner.honorsMaxOutputTokens } : {}),
    ...(inner.hardBudget !== undefined ? { hardBudget: inner.hardBudget } : {}),
    // The route's own self-description. See `model-provider-declaration.ts`: this is the field set whose
    // loss across wrappers kept GATE-EE-001's reservation fix off the wire on all 101 live attempts.
    ...modelProviderDeclaration(inner),
    ...forwardedCountTokens(inner),
    ...(inner.billing !== undefined ? { billing: inner.billing } : {}),
    ...(inner[OMEGA_MODEL_PROVIDER_SPEND_BINDING] !== undefined
      ? { [OMEGA_MODEL_PROVIDER_SPEND_BINDING]: inner[OMEGA_MODEL_PROVIDER_SPEND_BINDING] }
      : {}),
    [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: (map) => createRetryingModelProvider(map(inner), options),
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const callerRequest = request; request = maskModelRequestForProvider(request); let lastErr: unknown; const truncationScope = createTruncationDispatchScope(); try {
      let remaining = totalRetryBudgetMs; const gatewayCall: GatewayErrorCall = { resends: 0, run: gatewayErrorResendRun() }; const connectionCall: ConnectionCall = { resends: 0 };
      let stallRetried = false;
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        throwIfRequestAborted(request.signal); if (attempt > 0 || stallRetried) request = refreshProviderRequestMask(request);
        const generate = inner.generate;
        // Retain physical-send authority through post-send decorators (including settlement).
        // Each attempt owns its scope; a replacement error must leave with the same authority.
        let noSend: ReturnType<typeof createModelNoSendAttempt> | undefined;
        let proof: Error | undefined;
        const gatewayReplay = createOneKeyGatewayReplayScope();
        try {
          return await truncationScope.run(() => gatewayReplay.run(() => {
            const physicalRequest = projectModelRequestForProviderToolResultMedia(inner, request);
            noSend = createModelNoSendAttempt(inner, physicalRequest, generate);
            return noSend.run(() => generate.call(inner, physicalRequest));
          }));
        } catch (caught) {
          // Decide inside the catch: the replay-gate census inspects this clause's order.
          proof = noSend?.finish(); const error = gatewayReplay.failure(caught);
          lastErr = error;
          const stalled = isProviderMaskRefusal(error) || request.signal?.aborted === true || isOneKeyReplayForbidden(error) ||
            errorChain(error).some((entry) => property(entry, "replaySafe") === false) || isModelTransportFinal(error) ? undefined : modelStreamStalledErrorOf(error);
          if (stalled !== undefined && stalled.phase === "first-byte" && stalled.attempts < 2) {
            if (isModelResendVetoed(noSend, callerRequest)) throw markModelTransportFinal(error);
            if (stallRetried) {
              throw markModelTransportFinal(new ModelStreamStalledError({ phase: stalled.phase, afterMs: stalled.afterMs, providerId: stalled.providerId ?? inner.id, attempts: 2 }));
            }
            stallRetried = true;
            notifyModelStreamStallRetry({ providerId: stalled.providerId ?? inner.id, phase: stalled.phase, afterMs: stalled.afterMs });
            const stallWait = stallFloorWaitMs(connectionBackoff, maxDelayMs, remaining, random);
            await sleepWithSignal(sleep(stallWait, request.signal), request.signal);
            if (remaining !== undefined) remaining -= stallWait;
            attempt -= 1;
            continue;
          }
          let granted: boolean | "cut" | "gateway" = false; if (isProviderMaskRefusal(error) || request.signal?.aborted === true || !(granted = replaySafe(error, proof, false, noSend)) || attempt >= maxRetries || !transient(error) || tooLong(error)) throw markModelTransportFinal(error, attempt > 0);
          const connection = connectionResendOf(connectionBackoff, connectionCall, granted, granted === true && connectRefusedOnly(error, proof), granted === true && connectionResetOnly(error, proof, noSend), error); const gatewayTicket = gatewayErrorTicketOf(takeResend(granted, gatewayCall, gatewayGrant, connectCaps, connectionTicketKind(granted === true && connectRefusedOnly(error, proof), connection), error, inner.id, false)); const waited = await refundIfRefused(retry(attempt, error, callerRequest, remaining, gatewayTicket?.info, connection), gatewayTicket);
          if (remaining !== undefined) remaining -= waited; if (connection !== undefined) connectionCall.resends += 1; const traced = reportGenerateResend(() => generateResendEvent(inner.id, attempt + 1, waited, error, gatewayTicket, connection, remaining, noSend?.closedBeforeResponse(error) === true)); if (traced !== undefined) await traced;
        } finally {
          noSend?.finish();
        }
      }
      throw lastErr; } finally { truncationScope.close(); }
    }
  };

  if (inner.stream !== undefined) {
    const innerStream = inner.stream;
    const retryingStream = async function* (request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      const callerRequest = request; request = maskModelRequestForProvider(request); let lastErr: unknown; const truncationScope = createTruncationDispatchScope(); try {
      const cutChain = streamCutResendChain();
      const cutRun = streamCutResendRun(); const gatewayCall: GatewayErrorCall = { resends: 0, run: gatewayErrorResendRun() }; const connectionCall: ConnectionCall = { resends: 0 };
      const cutCap = Math.min(STREAM_CUT_RESENDS_PER_CALL, maxRetries);
      let remaining = totalRetryBudgetMs;
      let replacingReasoning = false;
      // The stream-idle guard (model-stream-stall.ts): a stalled stream is sent once more, apart from the transport retries.
      let stallRetried = false;
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        throwIfRequestAborted(request.signal); if (attempt > 0 || stallRetried) request = refreshProviderRequestMask(request);
        let output: "none" | "reasoning" | "committed" = "none";
        // What the stream-cut resend counts as model output: any output state above, a usage delta, and any raw frame
        // other than a Chat Completions frame that carries nothing (a role-only frame). It leaves the replay state as it is.
        let cutOutput = false;
        let suppressPrefix = replacingReasoning;
        let yieldingToConsumer = false;
        let noSend: ReturnType<typeof createModelNoSendAttempt> | undefined;
        let proof: Error | undefined;
        const gatewayReplay = createOneKeyGatewayReplayScope();
        try {
          const physicalRequest = projectModelRequestForProviderToolResultMedia(inner, request);
          const attemptNoSend = noSend = createModelNoSendAttempt(inner, physicalRequest, innerStream);
          // Scope iterator construction, pulls and cleanup, not only the generator factory.
          for await (const event of truncationScope.iterate(() => attemptNoSend.iterate(gatewayReplay.iterate(
            attemptNoSend.run(() => gatewayReplay.run(() => innerStream.call(inner, physicalRequest))))))) {
            const kind = ownField(event, "kind");
            if (kind === "model.stream.reasoning") {
              if (suppressPrefix) continue;
              if (output === "none") output = "reasoning";
            } else if (kind === "model.stream.raw") {
              // A single frame can contain both a thought and a tool. It vetoes resend, but raw
              // diagnostics do not end the normalized reasoning prefix seen by the consumer.
              if (!cutOutput && !isEmptyChatFrame(ownField(event, "raw"), field(ownField(event, "metadata"), "api"))) cutOutput = true;
              if (output !== "committed") {
                const raw = ownField(event, "raw");
                if (rawContainsToolCall(raw)) output = "committed";
                else if (field(ownField(event, "metadata"), "api") === "chat.completions") {
                  output = chatFrameProgress(raw) ?? output;
                }
              }
            } else if (kind !== "model.stream.started" && !(kind === "model.stream.delta" && ownField(event, "content") === "")) {
              output = "committed";
              suppressPrefix = false;
            }
            yieldingToConsumer = true;
            yield event;
            yieldingToConsumer = false;
          }
          return;
        } catch (caught) {
          // Decide inside the catch: the replay-gate census inspects this clause's order.
          proof = noSend?.finish(); const error = gatewayReplay.failure(caught);
          lastErr = error;
          // A stall is resent once, and not past a replay veto (one-key evidence, `replaySafe: false`) or a ruling
          // already made by an inner layer (its own retry spent, `attempts` at 2).
          const stalled = yieldingToConsumer || isProviderMaskRefusal(error) || request.signal?.aborted === true || isOneKeyReplayForbidden(error) ||
            errorChain(error).some((entry) => property(entry, "replaySafe") === false) || isModelTransportFinal(error) ? undefined : modelStreamStalledErrorOf(error);
          if (stalled !== undefined && stalled.attempts < 2) { if (isModelResendVetoed(noSend, callerRequest)) throw markModelTransportFinal(error);
            if (stallRetried) {
              throw markModelTransportFinal(new ModelStreamStalledError({ phase: stalled.phase, afterMs: stalled.afterMs, providerId: stalled.providerId ?? inner.id, attempts: 2 }));
            }
            stallRetried = true; if (cutChain !== undefined && (output !== "none" || cutOutput)) cutChain.output = true;
            replacingReasoning = false;
            notifyModelStreamStallRetry({ providerId: stalled.providerId ?? inner.id, phase: stalled.phase, afterMs: stalled.afterMs });
            // Withdraw whatever the stalled attempt streamed, and carry the status line hosts show while it is sent again.
            yield {
              kind: "model.stream.retracted",
              metadata: {
                reason: stalled.cause,
                status: MODEL_STREAM_STALL_RETRY_STATUS,
                code: MODEL_STREAM_STALLED_ERROR_CODE,
                providerId: stalled.providerId ?? inner.id,
                phase: stalled.phase,
                afterMs: stalled.afterMs,
                retry: 1,
                maxRetries: 1
              }
            };
            const stallWait = stallFloorWaitMs(connectionBackoff, maxDelayMs, remaining, random); await sleepWithSignal(sleep(stallWait, request.signal), request.signal); if (remaining !== undefined) remaining -= stallWait; attempt -= 1; // the stall retry spends no transport retry
            continue;
          }
          // A primitive replacement failure has no identity to mark. Preserve it as the cause
          // of this invocation's terminal error, not as a ban on that value in future streams.
          if (replacingReasoning && !yieldingToConsumer && (error === null || typeof error !== "object")) {
            throw markModelTransportFinal(new Error("Replacement model stream failed.", { cause: error }));
          }
          // Once an attempt of this call produced model output, the call gets no more before-output stream-cut resends.
          if (cutChain !== undefined && (output !== "none" || cutOutput)) cutChain.output = true;
          const postOutputCutGrant = resendStreamCutAfterOutput
            && (output !== "none" || cutOutput)
            && isModelStreamInterruptedError(error)
            && property(error, "transportCut") === true
            && !isModelResendVetoed(noSend, callerRequest)
            && !errorChain(error).some((entry) => property(entry, "replaySafe") === false)
            && !isOneKeyReplayForbidden(error)
            && modelRequestDispatchState(error) !== true
            && modelRequestDispatchState(error) !== "unknown";
          const cutGrant = resendStreamCut && output === "none" && !cutOutput && cutChain !== undefined && !cutChain.output &&
            cutChain.resends < STREAM_CUT_RESENDS_PER_CALL && !isModelResendVetoed(noSend, callerRequest);
          let granted: boolean | "cut" | "gateway" = false;
          if (yieldingToConsumer || isProviderMaskRefusal(error) || request.signal?.aborted === true || replacingReasoning ||
              (output === "committed" && !postOutputCutGrant) ||
              !(granted = postOutputCutGrant ? true : replaySafe(error, proof, output === "reasoning", noSend, cutGrant)) ||
              attempt >= maxRetries || !transient(error) || tooLong(error) ||
              (!postOutputCutGrant && granted === "gateway" && (output !== "none" || cutOutput))) throw markModelTransportFinal(error, attempt > 0);
          const connection = postOutputCutGrant ? undefined : connectionResendOf(connectionBackoff, connectionCall, granted, granted === true && connectRefusedOnly(error, proof), granted === true && connectionResetOnly(error, proof, noSend), error);
          const gatewayTicket = postOutputCutGrant ? undefined : yield* takeResend(granted, gatewayCall, gatewayGrant, connectCaps, connectionTicketKind(granted === true && connectRefusedOnly(error, proof), connection), error, inner.id, true);
          if (granted === "cut" && cutRun !== undefined && cutRun.resends >= resendStreamCutRunBudget) {
            // The run spent its stream-cut resend budget: the call fails as it does without the grant, and the run's
            // first such cut names the budget.
            if (!cutRun.budgetReported) {
              cutRun.budgetReported = true;
              yield { kind: "model.stream.retracted", metadata: {
                reason: "stream_cut_resend_budget_exhausted", stream_cut_resend_run_budget: resendStreamCutRunBudget,
                stream_cut_resends_in_run: cutRun.resends, providerId: inner.id
              } };
            }
            throw markModelTransportFinal(error, true);
          }
          replacingReasoning = output === "reasoning" && !postOutputCutGrant;
          const cutCause = granted === "cut" ? socketClosureCause(error) ?? "headers-then-close" : undefined;
          if (cutCause !== undefined) {
            cutChain!.resends += 1;
            if (cutRun !== undefined) cutRun.resends += 1;
          }
          let waited: number;
          try {
            waited = await retry(attempt, error, callerRequest, remaining, cutCause === undefined ? gatewayTicket?.info : { resentAfterCut: true, cutCause }, connection);
          } catch (refused) {
            if (cutCause !== undefined) {
              // Nothing was sent again: the chain and the run keep this resend.
              cutChain!.resends -= 1;
              if (cutRun !== undefined) cutRun.resends -= 1;
            }
            gatewayTicket?.refund(); throw refused;
          }
          if (remaining !== undefined) remaining -= waited; if (connection !== undefined) connectionCall.resends += 1;
          if (cutCause !== undefined) {
            // Visible on the run and its step: the runtime records every stream event with its turn.
            yield { kind: "model.stream.retracted", metadata: {
              reason: "stream_cut_before_output", resent_after_cut: true, cut_cause: cutCause, providerId: inner.id, retry: 1, maxRetries: 1,
              cut_resend: cutChain!.resends, cut_resend_cap: cutCap, ...connectionEventFields(connection, waited)
            } };
          } else if (postOutputCutGrant) {
            const evCount = property(error, "eventsReceived");
            const byteCount = property(error, "bytesReceived");
            yield { kind: "model.stream.retracted", metadata: {
              reason: "stream_cut_after_output", resent_after_output_cut: true, providerId: inner.id,
              retry: attempt + 1, maxRetries,
              ...(typeof evCount === "number" ? { eventsReceived: evCount } : {}),
              ...(typeof byteCount === "number" ? { bytesReceived: byteCount } : {})
            } };
          }
          if (gatewayTicket !== undefined) yield withConnectionEventFields(gatewayTicket.event(attempt + 1), connection, waited);
        } finally {
          noSend?.finish();
        }
      }
      throw lastErr; } finally { truncationScope.close(); }
    };
    wrapped.stream = (request: ModelRequest) => withStreamCutResendChain(() => retryingStream(request));
  }

  retryPhysicalMaps.set(wrapped, wrapped[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]!);
  Object.defineProperty(wrapped, RETRY_INNER, { value: {
    inner, replaySafe: options.isAdditionalReplaySafe, resendStreamCut: options.resendStreamCutBeforeOutput === true, resendStreamCutAfter: resendStreamCutAfterOutput, resendStreamCutRunBudget, resendGatewayError: options.resendGatewayErrorStatus === true, resendInternalServerError: options.resendInternalServerErrorStatus === true, resendGatewayErrorRunBudget, connectionBackoff
  } });
  carryModelProviderDefaults(given, wrapped); return keepInternalCallsOnGenerate(inner, wrapped);
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || (status >= 500 && status <= 599);
}

function isRetryableTransportCode(code: string): boolean {
  return RETRYABLE_NETWORK_CODES.has(code)
    || RETRYABLE_TLS_CODES.has(code)
    || RETRYABLE_HTTP2_CODES.has(code)
    || code.startsWith("ERR_HTTP2_")
    || /^(?:CERT_|DEPTH_|ERR_(?:TLS|SSL)_|SELF_SIGNED_CERT_|TLS_|SSL_|UNABLE_TO_)/.test(code);
}

const immutableTransportFinal = new WeakSet<object>();
const immutableTransportRetriesExhausted = new WeakSet<object>();

/** A transient status or an application error accepted by a caller's classifier is not a broken stream. */
function isInterruptedTransport(chain: readonly unknown[]): boolean {
  if (chain.some(isAbortError) || chain.some(entry => statusFrom(entry) !== undefined)) return false;
  return chain.some(entry => {
    if (isModelStreamInterruptedError(entry)) {
      if (property(entry, "transportCut") === true) {
        const innerCause = property(entry, "cause");
        return innerCause !== undefined && isInterruptedTransport(errorChain(innerCause));
      }
      return true;
    }
    if (isTimeoutError(entry)) return true;
    const code = codeFrom(entry);
    if (code !== undefined) return RETRYABLE_NETWORK_CODES.has(code) || RETRYABLE_HTTP2_CODES.has(code) || code === "ERR_STREAM_PREMATURE_CLOSE";
    // Common code-less errors emitted by fetch and sockets; do not match arbitrary provider messages.
    const message = messageFrom(entry)?.toLowerCase();
    return message === "socket hang up" || message === "premature close" || message === "fetch failed" || message === "network error";
  });
}

function field(obj: unknown, key: string): unknown {
  return obj != null && Object.hasOwn(obj, key) ? ownField(obj, key) : undefined;
}

const CHAT_REPLAY_DELTA_FIELDS = new Set(["role", "content", "reasoning_content", "tool_calls", "function_call", "refusal"]);

/** Chat Completions keeps reasoning in the raw frame. Recognize it without publishing a new reasoning event. */
function chatFrameProgress(raw: unknown): "reasoning" | "committed" | undefined {
  const choices = field(raw, "choices");
  if (!Array.isArray(choices)) return undefined;
  let progress: "reasoning" | undefined;
  for (const choice of choices) {
    const delta = field(choice, "delta");
    // Audio and vendor extensions can carry output that never becomes a text delta.
    if (delta != null && (typeof delta !== "object" || Object.keys(delta).some(key => !CHAT_REPLAY_DELTA_FIELDS.has(key)))) return "committed";
    const content = field(delta, "content");
    if (field(choice, "finish_reason") != null || field(delta, "function_call") != null || field(delta, "refusal") != null ||
        (content != null && content !== "")) return "committed";
    const reasoning = field(delta, "reasoning_content");
    if (typeof reasoning === "string" && reasoning.length > 0) progress = "reasoning";
  }
  return progress;
}

/** A raw provider frame that reports token usage: Chat Completions, Responses, Anthropic Messages and Gemini shapes. */
function rawCarriesUsage(raw: unknown): boolean {
  if (raw === null || typeof raw !== "object") return false;
  return field(raw, "usage") != null || field(field(raw, "message"), "usage") != null || field(field(raw, "response"), "usage") != null ||
    field(raw, "usageMetadata") != null || field(raw, "metadata") != null && field(field(raw, "metadata"), "usage") != null;
}

/** A Chat Completions frame with no model output: no content, reasoning, tool call, finish reason or usage (a role-only frame). */
function isEmptyChatFrame(raw: unknown, api: unknown): boolean {
  return api === "chat.completions" && !rawCarriesUsage(raw) && !rawContainsToolCall(raw) && chatFrameProgress(raw) === undefined;
}

/** Some adapters accumulate a tool start until arguments or completion. The raw frame is already a barrier. */
function rawContainsToolCall(raw: unknown): boolean {
  // Only inspect documented wire fields; reasoning text and arbitrary nested metadata are not tool calls.
  const nonempty = (value: unknown): boolean => Array.isArray(value) && value.length > 0;
  const type = field(raw, "type");
  if (type === "content_block_start") {
    const block = field(field(raw, "content_block"), "type");
    return block === "tool_use" || (typeof block === "string" && block.endsWith("_tool_use"));
  }
  if (type === "response.output_item.added" || type === "response.output_item.done") {
    const item = field(field(raw, "item"), "type");
    return typeof item === "string" && item.endsWith("_call");
  }
  if (type === "tool-call-start" || type === "tool-call-delta" || type === "response.function_call_arguments.delta" ||
      type === "response.function_call_arguments.done") return true;
  if (field(field(field(raw, "contentBlockStart"), "start"), "toolUse") != null ||
      field(field(field(raw, "contentBlockDelta"), "delta"), "toolUse") != null || nonempty(field(field(raw, "message"), "tool_calls"))) return true;
  const choices = field(raw, "choices");
  if (Array.isArray(choices) && choices.some(choice => nonempty(field(field(choice, "delta"), "tool_calls")))) return true;
  const candidates = field(raw, "candidates");
  return Array.isArray(candidates) && candidates.some(candidate => {
    const parts = field(field(candidate, "content"), "parts");
    return Array.isArray(parts) && parts.some(part => field(part, "functionCall") != null);
  });
}

/** A transport may mark an ambiguous request failure as unsafe anywhere in its causal chain. */
function isReplaySafeError(error: unknown, proof: Error | undefined): boolean {
  // Explicit provider permission predates transport evidence, including class-prototype fields.
  if (errorChain(error, policyField).some((entry) => policyField(entry, "replaySafe") === true)) return true;
  if (proof === undefined || error !== proof) return false;
  let entry: unknown = error;
  for (let depth = 0; depth < 32 && entry !== null && typeof entry === "object"; depth++) {
    const node = entry;
    if (utilTypes.isProxy(node) || node instanceof DOMException || node instanceof ModelStreamInterruptedError) return false;
    const flag = evidenceField(node, "replaySafe");
    if (flag === uncertain || flag === false) return false;
    // Inherited evidence can veto a retry, but only own data on this failure can establish its cause/errno.
    // Accessors, proxies and overly deep prototype chains are not inspectable evidence.
    const message = evidenceField(entry, "message"), name = evidenceField(entry, "name");
    if (message === uncertain || name === uncertain || name === "AbortError" || name === "TimeoutError"
      || (typeof message === "string" && /reset|hang[\s_-]*up|hung[\s_-]*up/i.test(message))
      || ["response", "headers", "status", "statusCode", "httpStatus", "errors"].some(key => evidenceField(node, key) !== undefined)) return false;
    const code = evidenceField(entry, "code", true), cause = evidenceField(entry, "cause", true);
    if (code !== undefined && (typeof code !== "string" || !CONNECTION_ESTABLISHMENT_CODES.has(code))) return false;
    if (cause === undefined) return code !== undefined;
    entry = cause;
  }
  return false;
}

function policyField(entry: unknown, key: string): unknown {
  if (entry === null || typeof entry !== "object") return undefined;
  try { return ownField(entry, key); } catch { return undefined; }
}

const uncertain = Symbol("uninspectable transport evidence");
function evidenceField(entry: object, key: string, ownOnly = false): unknown {
  let holder: object | null = entry;
  for (let depth = 0; holder !== null && depth < 32; depth++, holder = Object.getPrototypeOf(holder)) {
    if (utilTypes.isProxy(holder)) return uncertain;
    const descriptor = Object.getOwnPropertyDescriptor(holder, key);
    if (descriptor !== undefined) return (ownOnly && holder !== entry) || !Object.hasOwn(descriptor, "value")
      ? uncertain : descriptor.value;
  }
  return holder === null ? undefined : uncertain;
}

function errorChain(root: unknown, read = property): unknown[] {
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
    const cause = read(value, "cause");
    if (cause !== undefined) pending.push(cause);
    const errors = read(value, "errors");
    if (Array.isArray(errors)) pending.push(...errors);
  }
  return chain;
}

/** An HTTP status from the error's fields: 100 to 599, from numeric aliases or named provider statuses. */
function statusFrom(error: unknown): number | undefined {
  for (const value of [property(error, "status"), property(error, "statusCode"), property(error, "httpStatus"), property(error, "code"), property(property(error, "response"), "status")]) {
    // A numeric `code` below 100 is a DOMException's legacy code (20 for an abort, 23 for a timeout), not HTTP.
    if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599) return value;
    if (typeof value === "string") {
      const namedStatus = NAMED_PROVIDER_STATUS_CODES[value.trim().toUpperCase()];
      if (namedStatus !== undefined) return namedStatus;
    }
  }
  return undefined;
}

/** A deadline's error: a `TimeoutError` by name (as `AbortSignal.timeout` and a model call's limits throw) or by code. */
function isTimeoutError(error: unknown): boolean {
  if (property(error, "name") === "TimeoutError") return true;
  const code = property(error, "code");
  return code === "TIMEOUT_ERR" || (error instanceof DOMException && code === DOMException.TIMEOUT_ERR);
}

function codeFrom(error: unknown): string | undefined {
  const code = property(error, "code");
  return typeof code === "string" ? code.toUpperCase() : undefined;
}

function isAbortError(error: unknown): boolean {
  const name = property(error, "name");
  return name === "AbortError" || ABORT_CODES.has(codeFrom(error) ?? "");
}

function messageFrom(error: unknown): string | undefined {
  if (typeof error === "string") return error;
  const message = property(error, "message");
  return typeof message === "string" ? message : undefined;
}

function property(value: unknown, name: string): unknown {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return undefined;
  try {
    return (value as Record<string, unknown>)[name];
  } catch {
    return undefined;
  }
}

function finiteNonNegativeInteger(value: number | undefined, fallback: number): number {
  return value === undefined || !Number.isFinite(value) ? fallback : Math.max(0, Math.floor(value));
}

function finiteNonNegativeNumber(value: number | undefined, fallback: number): number {
  return value === undefined || !Number.isFinite(value) ? fallback : Math.max(0, value);
}

function throwIfRequestAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return;
  throw abortReason(signal);
}

function sleepWithSignal(sleep: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return sleep;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<void>((resolve, reject) => {
    const abort = (): void => reject(abortReason(signal));
    signal.addEventListener("abort", abort, { once: true });
    sleep.then(
      () => {
        signal.removeEventListener("abort", abort);
        resolve();
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      }
    );
  });
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason instanceof Error ? signal.reason : new Error("Model retry aborted.");
}

/**
 * Reads `OMEGA_MODEL_RETRY`: `on`/`1`/`true` and `off`/`0`/`false`, case-insensitive; anything else (or unset) is
 * `fallback`. `createProviderFromModel` and `createLiveModel` send a refused call again unless it reads `off`.
 */
export function modelRetryEnabled(value: string | undefined, fallback: boolean): boolean {
  const v = value?.trim().toLowerCase();
  if (v === "on" || v === "1" || v === "true") return true;
  if (v === "off" || v === "0" || v === "false") return false;
  return fallback;
}

/**
 * An error any inner layer already ruled final (its attempts spent, or unsafe to resend) is not sent again,
 * including retry wrappers hidden behind fallback chains or other provider layers.
 * It travels in `options`, so a wrapper rebuilt through the physical map (a task gate around the layer) keeps it.
 */
function notRuledFinal(transient: (err: unknown) => boolean): (err: unknown) => boolean {
  return (error) => !isModelTransportFinal(error) && transient(error);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskModelRequestForProvider, refreshProviderRequestMask, isProviderMaskRefusal } from "./provider-secret-mask.js";
import { createTruncationDispatchScope } from "./model-request-truncation.js";
import { DEFAULT_STREAM_CUT_RESEND_RUN_BUDGET, STREAM_CUT_RESENDS_PER_CALL, streamCutResendChain, streamCutResendRun, withStreamCutResendChain } from "./model-stream-cut-resend.js";
import { socketClosureCause } from "./model-no-send.js";
import { keepInternalCallsOnGenerate } from "./provider-generate-layer.js";

// The gateway-status resend grant (`resendGatewayErrorStatus`). Declared after every line the docs cite, so their numbers stay put.
/** The options of {@link createRetryingModelProvider} for the gateway-status resend grant. */
export interface ModelRetryOptions {
  /**
   * Grant: send a call again when it was answered with 502, 503 or 504 (read with {@link modelErrorHttpStatus}), the
   * statuses a gateway or relay gives when it could not reach or hear from the model. Every other veto applies first:
   * dispatch evidence of any kind (a one-key gateway's dispatch header, whether it says true, false or unknown), a
   * one-key replay ban, `replaySafe: false`, an abort, model output already streamed, `maxRetries`,
   * `totalRetryBudgetMs`, and a `Retry-After` longer than `maxRetryAfterMs`. A 429 and a 500 are not sent again by it.
   * When the request body carries a provider-executed tool (web search, code execution, MCP through the provider, any
   * tool that is not a client function) or grants a remote MCP approval, or the body was not seen (a provider of your
   * own whose `fetch` is not wrapped in {@link trackModelFetch}), only a 503 is sent again: a 502 or 504 ends the call.
   *
   * Up to 3 such resends per call, inside `maxRetries`, and a budget per run
   * ({@link ModelRetryOptions.resendGatewayErrorRunBudget}), counted apart from the stream-cut resends. Each one waits
   * the wrapper's backoff for its attempt with jitter (between half and all of `baseDelayMs * 2 ** attempt`, capped at
   * `maxDelayMs`), or the `Retry-After` the answer asks for when that is longer, up to `maxRetryAfterMs`, and ends with
   * the request's abort signal. Each resend calls `onRetry` with `resentAfterStatus`, yields on a stream one
   * `model.stream.retracted` event whose metadata has `reason: "gateway_error_resend"`, `status`, `attempt` and
   * `gateway_resend_budget_left` (and no request or response body), and runs as its own physical attempt under a spend
   * ledger. A caller's own `isAdditionalReplaySafe` rule that accepts the error decides first, as it does without the
   * grant. Re-wrapping a retrying provider keeps the grant it was built with unless the new options set this field.
   *
   * @default false
   */
  readonly resendGatewayErrorStatus?: boolean;
  /**
   * The most gateway-status resends ({@link ModelRetryOptions.resendGatewayErrorStatus}) one Omega run may send across
   * all of its model calls, a non-negative integer, counted apart from
   * {@link ModelRetryOptions.resendStreamCutRunBudget}. Past it the grant stops for that run: the status fails the call
   * as it does without the grant, and the run's stream carries one `model.stream.retracted` event whose metadata has
   * `reason: "gateway_error_resend_budget_exhausted"` and the budget. A call made outside a run has only the per-call
   * limit. Re-wrapping a retrying provider keeps the budget it was built with unless the new options set this field.
   * Resends after a refused connect ({@link ModelRetryInfo.resentAfterConnectRefused}) count against it too.
   *
   * @default 10
   */
  readonly resendGatewayErrorRunBudget?: number;
  /**
   * When `resendGatewayErrorStatus` is enabled, also allow bounded resends of HTTP `500` responses
   * under the same per-call cap (`3`, inside `maxRetries`) and per-run budget
   * (`resendGatewayErrorRunBudget`), subject to the same safety vetoes (no provider-side tools,
   * no remote MCP approval grant, no dispatch evidence, no one-key replay ban, no `replaySafe: false`).
   *
   * @default false
   */
  readonly resendInternalServerErrorStatus?: boolean;
}

/** What `onRetry` receives on a gateway-status resend or a resend after a refused connect. */
export interface ModelRetryInfo {
  /** On a gateway-status resend ({@link ModelRetryOptions.resendGatewayErrorStatus}), the status the previous attempt was answered with. */
  readonly resentAfterStatus?: ModelGatewayErrorStatus;
  /**
   * True on a resend after the previous attempt's only request was refused at connect (`ECONNREFUSED`, syscall
   * `connect`, read from the error's cause chain), so no request byte was written. Such resends count against the same
   * per-call cap (3, inside `maxRetries`) and per-run budget ({@link ModelRetryOptions.resendGatewayErrorRunBudget}) as
   * the gateway-status resends, with or without that grant.
   */
  readonly resentAfterConnectRefused?: true;
}

/** What the gateway-status grant reads from the attempt it may send again (model-no-send.ts). */
interface GatewayErrorAttempt {
  sentProviderSideTools?(): boolean;
  sentApprovalGrant?(): boolean;
}

/** The gateway-status grant of one retrying provider: its per-call cap and its per-run budget. */
interface GatewayErrorGrant {
  readonly callCap: number;
  readonly runBudget: number;
  readonly includeInternalServerError?: boolean;
}

/** The gateway-status resends of one generate or stream invocation, and the run it belongs to, if any. */
interface GatewayErrorCall {
  resends: number;
  readonly run: GatewayErrorResendRun | undefined;
}

/** One gateway-status or refused-connect resend taken from the call's and the run's allowance. */
interface GatewayErrorTicket {
  readonly info: { readonly resentAfterStatus: ModelGatewayErrorStatus } | { readonly resentAfterConnectRefused: true } | { readonly connectionClass: "reset" } | Record<string, never>;
  /** Gives the resend back when it is not sent (an abort or a refused wait). */
  readonly refund: () => void;
  /** The stream's trace event for this resend: no request or response body. */
  readonly event: (attempt: number) => ModelStreamEvent; readonly left?: number;
}

function withInheritedGatewayErrorGrant(options: ModelRetryOptions, inherited: boolean, inheritedInternalServerError = false): ModelRetryOptions {
  let next = options.resendGatewayErrorStatus === undefined && inherited ? { ...options, resendGatewayErrorStatus: true } : options;
  if (next.resendInternalServerErrorStatus === undefined && inheritedInternalServerError) {
    next = { ...next, resendInternalServerErrorStatus: true };
  }
  return next;
}

function gatewayErrorRunBudgetOf(options: ModelRetryOptions, inherited: number | undefined): number {
  const budget = options.resendGatewayErrorRunBudget ?? inherited ?? DEFAULT_GATEWAY_ERROR_RESEND_RUN_BUDGET;
  if (!Number.isInteger(budget) || budget < 0) throw new TypeError("Model retry resendGatewayErrorRunBudget must be a non-negative integer.");
  return budget;
}

function gatewayErrorGrantOf(options: ModelRetryOptions, maxRetries: number, runBudget: number): GatewayErrorGrant | undefined {
  const includeInternalServerError = options.resendInternalServerErrorStatus === true;
  const perCallLimit = includeInternalServerError ? Math.max(GATEWAY_ERROR_RESENDS_PER_CALL, 4) : GATEWAY_ERROR_RESENDS_PER_CALL;
  return options.resendGatewayErrorStatus === true
    ? {
        callCap: Math.min(perCallLimit, maxRetries),
        runBudget,
        includeInternalServerError
      }
    : undefined;
}

/**
 * The 502, 503 or 504 a call was answered with, when the error is that HTTP answer alone: a chain that also carries a
 * transport failure (a socket reset, a body cut while it was read, an abort) is not one.
 */
function gatewayResendStatus(error: unknown, includeInternalServerError = false): ModelGatewayErrorStatus | 500 | undefined {
  const status = modelErrorHttpStatus(error);
  if (status !== 502 && status !== 503 && status !== 504 && !(includeInternalServerError && status === 500)) return undefined;
  for (const entry of errorChain(error)) {
    const code = codeFrom(entry);
    if (code !== undefined && (isRetryableTransportCode(code) || ABORT_CODES.has(code) || code === "ERR_STREAM_PREMATURE_CLOSE")) return undefined;
  }
  return status;
}

/**
 * Whether the gateway-status grant covers `error`, after the vetoes `replaySafe` applies: a 502, 503 or 504 answer
 * received whole, with no dispatch evidence of any kind, and, for 502 and 504, a request body seen to carry no provider-executed tool and no
 * remote MCP approval.
 */
function gatewayErrorGrantApplies(error: unknown, attempt: GatewayErrorAttempt | undefined, grant: GatewayErrorGrant): boolean {
  const status = gatewayResendStatus(error, grant.includeInternalServerError);
  if (status === undefined) return false;
  if (modelRequestDispatchState(error) !== undefined) return false;
  if (errorChain(error).some((entry) => oneKeyGatewayEvidenceOf(entry) !== undefined || property(entry, "admissionRefusal") !== undefined ||
    isModelHttpAnswerBodyCut(entry))) return false;
  if (status === 503) return true;
  return attempt?.sentProviderSideTools?.() === false && attempt.sentApprovalGrant?.() === false;
}

/**
 * Takes one gateway-status resend from the call's cap and the run's budget, or ends the call with `error`. Past the
 * run's budget, a stream (`reportsBudget`) names the spent budget once per run with a `model.stream.retracted` event.
 */
function* takeGatewayErrorResend(call: GatewayErrorCall, grant: GatewayErrorGrant, error: unknown, providerId: string,
  reportsBudget: boolean, connectRefused: boolean | "reset" = false): Generator<ModelStreamEvent, GatewayErrorTicket, unknown> {
  const status = connectRefused ? undefined : gatewayResendStatus(error, grant.includeInternalServerError);
  if ((status === undefined && !connectRefused) || call.resends >= grant.callCap) throw markModelTransportFinal(error, call.resends > 0);
  const run = call.run;
  if (run !== undefined && run.resends >= grant.runBudget) {
    if (reportsBudget && !run.budgetReported) {
      run.budgetReported = true;
      yield { kind: "model.stream.retracted", metadata: {
        reason: "gateway_error_resend_budget_exhausted", gateway_error_resend_run_budget: grant.runBudget,
        gateway_error_resends_in_run: run.resends, providerId
      } };
    }
    throw markModelTransportFinal(error, true);
  }
  call.resends += 1;
  if (run !== undefined) run.resends += 1;
  const left = Math.min(grant.callCap - call.resends, run === undefined ? Number.MAX_SAFE_INTEGER : grant.runBudget - run.resends);
  let refunded = false;
  return { left,
    info: status === undefined
      ? connectRefused === "reset" ? { connectionClass: "reset" } : { resentAfterConnectRefused: true }
      : status === 500 ? {} : { resentAfterStatus: status },
    refund: () => {
      if (refunded) return;
      refunded = true;
      call.resends -= 1;
      if (run !== undefined) run.resends -= 1;
    },
    event: (attempt) => ({ kind: "model.stream.retracted", metadata: status === undefined
      ? { reason: "gateway_error_resend", cause: connectRefused === "reset" ? "closed_before_response" : "connect_refused", attempt, gateway_resend_budget_left: left, providerId }
      : { reason: "gateway_error_resend", status, attempt, gateway_resend_budget_left: left, providerId } })
  };
}

/**
 * The resend a granted error takes, if it is one the allowances count: a gateway-status resend, or a resend whose only
 * replay evidence is a refused connect (`connectRefused`). Any other granted resend takes nothing.
 */
function* takeResend(granted: boolean | "cut" | "gateway", call: GatewayErrorCall, gatewayGrant: GatewayErrorGrant | undefined,
  connectCaps: GatewayErrorGrant, connectRefused: boolean | "reset", error: unknown, providerId: string,
  reportsBudget: boolean): Generator<ModelStreamEvent, GatewayErrorTicket | undefined, unknown> {
  if (granted === "gateway" && gatewayGrant !== undefined) return yield* takeGatewayErrorResend(call, gatewayGrant, error, providerId, reportsBudget);
  if (connectRefused !== false) return yield* takeGatewayErrorResend(call, connectCaps, error, providerId, reportsBudget, connectRefused);
  return undefined;
}

/** The refused-connect allowances: the per-call cap and the run budget of the gateway-status grant, with or without it. */
function connectRefusedCapsOf(maxRetries: number, runBudget: number, connectionMaxResends?: number): GatewayErrorGrant {
  return { callCap: Math.min(connectionMaxResends ?? GATEWAY_ERROR_RESENDS_PER_CALL, maxRetries), runBudget };
}

/** The ticket a `generate` takes: it has no stream to name a spent budget on. */
function gatewayErrorTicketOf(take: Generator<ModelStreamEvent, GatewayErrorTicket | undefined, unknown>): GatewayErrorTicket | undefined {
  for (;;) {
    const step = take.next();
    if (step.done === true) return step.value;
  }
}

/** Awaits the backoff before a resend; when it is refused or aborted, nothing is sent and the resend is given back. */
async function refundIfRefused<T>(wait: Promise<T>, ticket: GatewayErrorTicket | undefined): Promise<T> {
  try {
    return await wait;
  } catch (refused) {
    ticket?.refund();
    throw refused;
  }
}
import { DEFAULT_GATEWAY_ERROR_RESEND_RUN_BUDGET, GATEWAY_ERROR_RESENDS_PER_CALL, gatewayErrorResendRun, isModelHttpAnswerBodyCut, type GatewayErrorResendRun,
  type ModelGatewayErrorStatus } from "./model-gateway-error-resend.js";
import { oneKeyGatewayEvidenceOf } from "./one-key-gateway-evidence.js";
import { isModelRequestConnectRefused } from "./model-no-send.js";
export type { ModelGatewayErrorStatus } from "./model-gateway-error-resend.js";

// The connection-class backoff (`connectionBackoff`). Declared after every line the docs cite, so their numbers stay put.
/** The options of {@link createRetryingModelProvider} for the connection-class backoff. */
export interface ModelRetryOptions {
  /**
   * Backoff for the connection class: a resend that is replay-safe only because the previous attempt's only request was
   * refused at connect ({@link ModelRetryInfo.resentAfterConnectRefused}), was closed or reset by the other side before
   * any response arrived, or was answered and then cut before any model output
   * ({@link ModelRetryOptions.resendStreamCutBeforeOutput}). It makes nothing re-sendable: every veto applies first, and a
   * call whose model output started is not sent again.
   *
   * Connection-class resend n of a call (from 0) waits `floorMs * 2 ** n` plus a random share of up to half of that
   * again (1-1.5 s, 2-3 s and 4-6 s with the default), except that the call's first resend after a socket closed or reset before any response (a stale kept-alive socket) waits a random 0-50 ms, at most that floor; each wait is clamped to `maxDelayMs` and to what is left of
   * `totalRetryBudgetMs`; a longer `Retry-After`, up to `maxRetryAfterMs`, is waited out instead. The request's abort
   * signal ends every wait. A call sends at most 3 of them, inside `maxRetries`: with `totalRetryBudgetMs` set and no
   * finite `maxRetries`, the cap of 3 decides; a lower `maxRetries` decides first, and it counts every retry of the call.
   * A refused or closed resend also counts against the per-call cap and the run budget
   * ({@link ModelRetryOptions.resendGatewayErrorRunBudget}) of the refused-connect resends, and a cut resend against
   * those of the stream-cut grant. A resend that is not sent (an abort, a wait the budget refuses) is not counted.
   * Every other resend (a 5xx, a 429, the gateway-status grant, the proof of Omega's own transport, a caller's rule)
   * keeps its wait.
   *
   * `onRetry` gets `connectionClass`, and `delayMs` is the wait; on a stream, the resend's `model.stream.retracted`
   * event carries `connection_class` and `wait_ms`. Re-wrapping a retrying provider keeps the option it was built with
   * unless the new options set this field. Omega's own clients turn it on; Core leaves it off.
   */
  readonly connectionBackoff?: ModelConnectionBackoffOptions;
}

/** The {@link ModelRetryOptions.connectionBackoff} option. */
export interface ModelConnectionBackoffOptions {
  /**
   * The first connection-class resend's floor wait in ms, a finite non-negative number, doubled for each later one of
   * the call. A call's first resend after a reset before any response waits a random 0-50 ms instead, at most this floor.
   *
   * @default 1000
   */
  readonly floorMs?: number;
  /**
   * Maximum connection-class resends per call (still bounded by `maxRetries`, `totalRetryBudgetMs`, and
   * `resendGatewayErrorRunBudget`). Useful when riding out 15–30 s proxy, tunnel, or load-balancer reconnects.
   *
   * @default 3
   */
  readonly maxResends?: number;
}

/** How the attempt before a connection-class resend failed: refused at connect, closed or reset before any response, or cut before any model output. */
export type ModelConnectionClass = "refused" | "reset" | "cut";

/** What `onRetry` receives on a connection-class resend. */
export interface ModelRetryInfo {
  /** On a connection-class resend ({@link ModelRetryOptions.connectionBackoff}), how the previous attempt failed. `delayMs` is its wait. */
  readonly connectionClass?: ModelConnectionClass;
}

/** The most connection-class resends one call may send: the per-call cap of the refused-connect resends. */
const CONNECTION_RESENDS_PER_CALL = GATEWAY_ERROR_RESENDS_PER_CALL;
const DEFAULT_CONNECTION_FLOOR_MS = 1_000;

/** The connection-class backoff of one retrying provider. */
interface ConnectionBackoff { readonly floorMs: number; readonly maxResends: number }

/** The connection-class resends one generate or stream invocation has sent. */
interface ConnectionCall { resends: number }

/** One connection-class resend: its class, its index in the call, and the first floor. */
interface ConnectionResend { readonly connectionClass: ModelConnectionClass; readonly n: number; readonly floorMs: number }

function connectionBackoffOf(options: ModelRetryOptions): ConnectionBackoff | undefined {
  const given: unknown = options.connectionBackoff;
  if (given === undefined) return undefined;
  if (given === null || typeof given !== "object") throw new TypeError("Model retry connectionBackoff must be an object.");
  const floor: unknown = (given as ModelConnectionBackoffOptions).floorMs ?? DEFAULT_CONNECTION_FLOOR_MS;
  if (typeof floor !== "number" || !Number.isFinite(floor) || floor < 0) {
    throw new TypeError("Model retry connectionBackoff.floorMs must be a finite non-negative number.");
  }
  const maxResends: unknown = (given as ModelConnectionBackoffOptions).maxResends ?? CONNECTION_RESENDS_PER_CALL;
  if (typeof maxResends !== "number" || !Number.isInteger(maxResends) || maxResends < 1) {
    throw new TypeError("Model retry connectionBackoff.maxResends must be a positive integer.");
  }
  return Object.freeze({ floorMs: floor, maxResends });
}

function withInheritedConnectionBackoff(options: ModelRetryOptions, inherited: ConnectionBackoff | undefined): ModelRetryOptions {
  return options.connectionBackoff === undefined && inherited !== undefined ? { ...options, connectionBackoff: inherited } : options;
}

/**
 * The connection-class resend a granted error is, if any: a stream-cut resend, or a resend whose only replay evidence is
 * a refused connect or a socket closed before any response. Past the per-call cap the call ends with `error`.
 */
function connectionResendOf(backoff: ConnectionBackoff | undefined, call: ConnectionCall, granted: boolean | "cut" | "gateway",
  refused: boolean, reset: boolean, error: unknown): ConnectionResend | undefined {
  if (backoff === undefined) return undefined;
  const connectionClass: ModelConnectionClass | undefined = granted === "cut" ? "cut" : refused ? "refused" : reset ? "reset" : undefined;
  if (connectionClass === undefined) return undefined;
  if (call.resends >= backoff.maxResends) throw markModelTransportFinal(error, call.resends > 0);
  return { connectionClass, n: call.resends, floorMs: backoff.floorMs };
}

/** What a resend takes from the refused-connect allowances: a refused connect, a closed socket of the connection class, or nothing. */
function connectionTicketKind(refused: boolean, connection: ConnectionResend | undefined): boolean | "reset" {
  return refused ? true : connection?.connectionClass === "reset" ? "reset" : false;
}

/** The floor wait of a connection-class resend (a 0-50 ms jitter, at most the floor, for a call's first resend after a reset), clamped to `maxDelayMs` and the remaining budget. */
function connectionWaitMs(connection: ConnectionResend, maxDelayMs: number, remaining: number | undefined, random: () => number): number {
  const floor = connection.floorMs * 2 ** connection.n; const sample = random(); const wait = connection.connectionClass === "reset" && connection.n === 0 ? Math.min(sample * RESET_FIRST_RESEND_JITTER_MS, floor) : floor + sample * (floor / 2);
  return Math.min(wait, maxDelayMs, remaining === undefined ? Number.POSITIVE_INFINITY : Math.floor(remaining));
}

function connectionInfo(connection: ConnectionResend | undefined): { readonly connectionClass?: ModelConnectionClass } {
  return connection === undefined ? {} : { connectionClass: connection.connectionClass };
}

function connectionEventFields(connection: ConnectionResend | undefined, waited: number): Record<string, string | number> {
  return connection === undefined ? {} : { connection_class: connection.connectionClass, wait_ms: waited };
}

function withConnectionEventFields(event: ModelStreamEvent, connection: ConnectionResend | undefined, waited: number): ModelStreamEvent {
  return connection === undefined ? event : { ...event, metadata: { ...event.metadata, ...connectionEventFields(connection, waited) } } as ModelStreamEvent;
}

// The generate path's resend trace event (`model.generate.resent`).
/** The trace event of one generate-path resend: the status or the cause, the attempt, the wait and the allowances left. */
function generateResendEvent(providerId: string, attempt: number, waited: number, error: unknown, ticket: GatewayErrorTicket | undefined,
  connection: ConnectionResend | undefined, remaining: number | undefined, closedBeforeResponse: boolean): GenerateResendTraceEvent {
  const status = modelErrorHttpStatus(error);
  const refused = connection?.connectionClass === "refused" || (ticket !== undefined && Object.hasOwn(ticket.info, "resentAfterConnectRefused"));
  return {
    providerId, attempt, wait_ms: waited,
    ...(status !== undefined ? { status } : { cause: refused ? "connect_refused" : closedBeforeResponse ? "closed_before_response" : transportCauseOf(error) }),
    ...(connection !== undefined ? { connection_class: connection.connectionClass } : {}),
    ...(ticket?.left !== undefined ? { gateway_resend_budget_left: ticket.left } : {}),
    ...(remaining !== undefined ? { retry_budget_left_ms: remaining } : {})
  };
}

/** A failure's cause for the trace, read from its fields and not its message: a timeout, a transport code, or `transient`. */
function transportCauseOf(error: unknown): string {
  const chain = errorChain(error);
  if (chain.some(isTimeoutError)) return "timeout";
  if (chain.some(isModelStreamInterruptedError)) return "stream_interrupted";
  for (const entry of chain) {
    const code = codeFrom(entry);
    if (code !== undefined && /^[A-Z0-9_]{1,64}$/.test(code)) return code.toLowerCase();
  }
  return "transient";
}
import { reportGenerateResend, type GenerateResendTraceEvent } from "./model-gateway-error-resend.js";

// The stream-stall resend's wait.
/** The stream-stall resend's wait: the first connection-class floor plus up to half of it, clamped to `maxDelayMs` and the remaining budget. */
function stallFloorWaitMs(backoff: ConnectionBackoff | undefined, maxDelayMs: number, remaining: number | undefined, random: () => number): number {
  return connectionWaitMs({ connectionClass: "cut", n: 0, floorMs: backoff?.floorMs ?? DEFAULT_CONNECTION_FLOOR_MS }, maxDelayMs, remaining, random);
}

function additionalReplaySafety(
  error: unknown,
  attempt: { closedAfterResponse(error: unknown): boolean } | undefined,
  gatewayEligible: boolean,
  isAdditionalReplaySafe: ((error: unknown) => boolean) | undefined,
  cutGrant: boolean
): boolean | "cut" | "gateway" {
  if (gatewayEligible) return "gateway";
  if (isAdditionalReplaySafe?.(error) === true) return true;
  return cutGrant && attempt?.closedAfterResponse(error) === true ? "cut" : false;
}
// Imported last so existing source line citations stay unchanged.
import { carryModelProviderDefaults } from "./provider-defaults-report.js";

// Declared last so the lines above keep their numbers (docs cite them).
/**
 * The most a call's first resend after a socket closed or reset before any response waits, in ms. That failure is
 * nearly always a stale kept-alive socket, and the resend opens a new connection, so the floor wait would only add
 * dead time; the jitter keeps concurrent runs that lost their sockets at once from resending in the same millisecond.
 */
const RESET_FIRST_RESEND_JITTER_MS = 50;
