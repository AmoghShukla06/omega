/**
 * Bounded auto-retry for the TUI turn path.
 *
 * Pure retry loop around a single turn run. Classification (transient vs fatal) and the backoff
 * curve are REUSED from `../retry-policy.js` — this module adds only what the TUI needs on top:
 *  - an abortable wait (Esc/Ctrl-C aborts the retry wait instantly via the turn's AbortSignal),
 *  - a plain-words reason + HUD status line (`↻ retrying 1/2 — rate limited, waiting 1.2s`) —
 *    the narration lives in the status row ONLY, never the transcript,
 *  - a caller-supplied `attemptLeftNoTrace` guard: a retry re-runs the WHOLE turn, so it is only
 *    safe while the failed attempt left no trace (no streamed text, no executed tools). Anything
 *    else falls through to the caller's classified error copy.
 */
import { isModelTransportFinal, isModelTransportRetriesExhausted, MODEL_PROVIDER_OPERATION_DEADLINE_ERROR_CODE } from "@omega/core";
import { isTransientChatError, isTransientChatErrorForRetryWindow, retryDelayMs } from "../retry-policy.js";

/** One retry-wait notification: retry N of M is about to run after `delayMs`. */
export interface TurnRetryWait {
  /** 1-based retry number (retry 1 of `maxRetries`). */
  readonly retry: number;
  readonly maxRetries: number;
  readonly delayMs: number;
  /** Remaining opt-in post-budget retry window, when this is a bounded-window retry. */
  readonly windowRemainingMs?: number;
  /** Plain-words cause for the HUD ("rate limited", "network error", …). */
  readonly reason: string;
  readonly error: unknown;
}

export interface RunTurnWithRetryOptions<T> {
  /** One attempt of the turn (the caller closes over its RunInput + signal). */
  run(): Promise<T>;
  /**
   * Retry-attempt budget after the first POST; <=0 disables retry. Typed inner transport attempts
   * consume this same budget.
   */
  readonly maxRetries: number;
  /** The turn's abort signal — aborting kills the retry wait instantly and stops further attempts. */
  readonly signal: AbortSignal;
  /**
   * Return false when the failed attempt already produced visible output or side effects
   * (streamed text, executed tools) — the error then falls through instead of retrying.
   */
  attemptLeftNoTrace?(): boolean;
  /** Fired BEFORE the backoff wait — render the HUD status line here. */
  onRetryWait?(wait: TurnRetryWait): void;
  /** Fired after the wait, right before the re-run — restore the working label here. */
  onRetryResume?(wait: TurnRetryWait): void;
  /** Injectable wait for tests; defaults to `abortableSleep`. */
  sleep?(ms: number, signal: AbortSignal): Promise<void>;
  /** Injectable classifier for tests; defaults to `isTransientChatError`. */
  isTransient?(error: unknown): boolean;
  /** Injectable backoff for tests; defaults to `retryDelayMs`. */
  delayFor?(retry: number): number;
  /**
   * Opt-in post-budget retry window for trace-free transient failures. The ordinary retry/failover
   * budget is still consumed first; this window never replays a turn that produced output or tools.
   */
  readonly retryWindowMs?: number;
  /** Injectable clock for deterministic retry-window tests. */
  now?(): number;
  /**
   * The recovery hook — resume/failover decision hook. When provided it REPLACES the default
   * transient + no-trace gate: given the failed attempt it decides whether to retry and may
   * perform the side effects a non-trivial recovery needs BEFORE the backoff wait (rebind the
   * provider for a failover, emit the failover/resume receipt), then returns `{ retry }`.
   * The abort + budget guards stay with this loop, so a hook can never overrun `maxRetries` or
   * fight an Esc. Absent ⇒ the default retry behavior (`isTransient(error) && no-trace`).
   */
  planRecovery?(attempt: TurnRetryAttempt): Promise<TurnRecoveryOutcome> | TurnRecoveryOutcome;
}

/** The failed attempt handed to `planRecovery` — enough to decide resume vs failover vs fail. */
export interface TurnRetryAttempt {
  readonly error: unknown;
  /** 1-based number of the retry this failure would trigger (retry `retry` of `maxRetries`). */
  readonly retry: number;
  readonly maxRetries: number;
  /** The default no-trace verdict for this attempt (`attemptLeftNoTrace?.()`, true when absent). */
  readonly attemptLeftNoTrace: boolean;
}

/** What `planRecovery` decided: retry (the loop backs off + re-runs) or not (the error rethrows). */
export interface TurnRecoveryOutcome {
  readonly retry: boolean;
  /** Allow the bounded post-budget retry window when no configured failover remains. */
  readonly retryWindow?: boolean;
}

/** The last trace-free transient error after the opt-in retry window elapsed. */
export class TurnRetryWindowExpiredError extends Error {
  readonly elapsedMs: number;
  readonly lastError: unknown;

  constructor(elapsedMs: number, lastError: unknown) {
    super(`Provider remained unavailable after waiting ${formatDelaySeconds(elapsedMs)}; retry window expired.`, { cause: lastError });
    this.name = "TurnRetryWindowExpiredError";
    this.elapsedMs = Math.max(0, elapsedMs);
    this.lastError = lastError;
  }
}

export function isTurnRetryWindowExpiredError(error: unknown): error is TurnRetryWindowExpiredError {
  return error instanceof TurnRetryWindowExpiredError;
}

/**
 * Run a turn with transient-failure retry. Resolves with the first successful attempt's result;
 * rethrows the last error when the failure is fatal, the attempt left a trace, the signal aborted,
 * or the retry budget/window is exhausted — so the caller's existing classified error copy renders.
 */
export async function runTurnWithRetry<T>(options: RunTurnWithRetryOptions<T>): Promise<T> {
  const isTransient = options.isTransient ?? isTransientChatError;
  const delayFor = options.delayFor ?? retryDelayMs;
  const sleep = options.sleep ?? abortableSleep;
  const now = options.now ?? Date.now;
  const requestedMaxRetries = Math.floor(options.maxRetries);
  const maxRetries = Number.isFinite(requestedMaxRetries) ? Math.max(0, requestedMaxRetries) : 0;
  const requestedRetryWindowMs = Math.floor(options.retryWindowMs ?? 0);
  const retryWindowMs = Number.isFinite(requestedRetryWindowMs) ? Math.max(0, requestedRetryWindowMs) : 0;
  let attemptSlotsUsed = 0;
  let retryWindowStartedAt: number | undefined;
  let retryWindowAllowed = false;
  while (true) {
    try {
      return await options.run();
    } catch (error) {
      attemptSlotsUsed += retryAttemptCost(error);
      const retry = attemptSlotsUsed;
      // Abort and replay safety stay with the loop so no recovery hook can replay an accepted
      // provider request or fight an Esc. The post-budget window is admitted below only for a
      // trace-free transient failure and only when the caller explicitly opted into it.
      if (options.signal.aborted || transportReplayForbidden(error)) {
        throw error;
      }
      const noTrace = options.attemptLeftNoTrace === undefined || options.attemptLeftNoTrace();
      let willRetry = false;
      if (retry <= maxRetries) {
        if (options.planRecovery !== undefined) {
          // The recovery hook — the hook owns the resume/failover/re-request choice (and any rebind side effect).
          const outcome = await options.planRecovery({ error, retry, maxRetries, attemptLeftNoTrace: noTrace });
          willRetry = outcome.retry;
          retryWindowAllowed = outcome.retryWindow === true;
        } else {
          // The default retry policy — retry only a transient failure that left no trace.
          willRetry = isTransient(error) && noTrace;
        }
      }
      const retryWindowCandidate = retryWindowMs > 0
        && maxRetries > 0
        && noTrace
        && (isTransientChatErrorForRetryWindow(error) || (!isModelTransportFinal(error) && isTransient(error)))
        && (retry > maxRetries || retryWindowAllowed ||
          (options.planRecovery === undefined && isModelTransportRetriesExhausted(error)));
      if (!willRetry && retryWindowCandidate) {
        const failedAt = now();
        retryWindowStartedAt ??= failedAt;
        const elapsedMs = Math.max(0, failedAt - retryWindowStartedAt);
        const remainingMs = retryWindowMs - elapsedMs;
        if (remainingMs <= 0) {
          throw new TurnRetryWindowExpiredError(elapsedMs, error);
        }
        const wait: TurnRetryWait = {
          retry,
          maxRetries,
          delayMs: Math.min(Math.max(0, delayFor(retry)), remainingMs),
          windowRemainingMs: remainingMs,
          reason: turnRetryReason(error),
          error
        };
        options.onRetryWait?.(wait);
        await sleep(wait.delayMs, options.signal);
        // Esc/Ctrl-C during the wait: stop instantly and surface the original failure.
        if (options.signal.aborted) {
          throw error;
        }
        const afterWaitElapsedMs = Math.max(0, now() - retryWindowStartedAt);
        if (afterWaitElapsedMs >= retryWindowMs) {
          throw new TurnRetryWindowExpiredError(afterWaitElapsedMs, error);
        }
        options.onRetryResume?.(wait);
        continue;
      }
      if (!willRetry) {
        throw error;
      }
      const wait: TurnRetryWait = {
        retry,
        maxRetries,
        delayMs: delayFor(retry),
        reason: turnRetryReason(error),
        error
      };
      options.onRetryWait?.(wait);
      await sleep(wait.delayMs, options.signal);
      // Esc/Ctrl-C during the wait: stop instantly and surface the original failure.
      if (options.signal.aborted) {
        throw error;
      }
      options.onRetryResume?.(wait);
    }
  }
}

/** Count every pre-header POST reported by the typed transport against the outer retry budget. */
export function retryAttemptCost(error: unknown): number {
  if (!isCodexTransportShape(error) || error.phase !== "request") return 1;
  const attempts = typeof error.attempts === "number" ? error.attempts : error.requestAttempts;
  return typeof attempts === "number" && Number.isFinite(attempts)
    ? Math.max(1, Math.floor(attempts))
    : 1;
}

interface ReplaySafetyShape {
  readonly attempts?: unknown;
  readonly code?: unknown;
  readonly name?: unknown;
  readonly phase?: unknown;
  readonly replaySafe?: unknown;
  readonly requestAttempts?: unknown;
  readonly cause?: unknown;
}

function isCodexTransportShape(error: unknown): error is ReplaySafetyShape {
  if (typeof error !== "object" || error === null) return false;
  const record = error as ReplaySafetyShape;
  return record.name === "CodexTransportError"
    || record.code === "CODEX_TRANSPORT_REQUEST_FAILED"
    || record.code === "CODEX_TRANSPORT_STREAM_DISCONNECTED";
}

function errorCauseChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && chain.length < 5 && !seen.has(current)) {
    chain.push(current);
    seen.add(current);
    current = typeof current === "object" ? (current as ReplaySafetyShape).cause : undefined;
  }
  return chain;
}

function transportReplayForbidden(error: unknown): boolean {
  return errorCauseChain(error).some((entry) => {
    if (typeof entry !== "object" || entry === null) return false;
    const metadata = entry as ReplaySafetyShape;
    return metadata.replaySafe === false
      || (isCodexTransportShape(entry) && metadata.phase === "stream");
  });
}

export interface ModelProviderOperationDeadlineRecoveryInput {
  readonly error: unknown;
  readonly toolsStarted: number;
  readonly toolsSettled: number;
  readonly activeEpoch: boolean;
  readonly userAborted: boolean;
}

/** A deadline may continue only from an active, fully settled post-tool checkpoint. */
export function canRecoverModelProviderOperationDeadline(
  input: ModelProviderOperationDeadlineRecoveryInput
): boolean {
  return isModelProviderOperationDeadlineError(input.error)
    && input.activeEpoch
    && !input.userAborted
    && Number.isSafeInteger(input.toolsStarted)
    && Number.isSafeInteger(input.toolsSettled)
    && input.toolsStarted > 0
    && input.toolsSettled === input.toolsStarted;
}

/**
 * May this turn continue from its last SETTLED tool checkpoint instead of dying?
 *
 * The mirror of `canRecoverModelProviderOperationDeadline` above, for the general transport case, and
 * the single place that decision is made — it used to be an inline conjunction in the controller,
 * which is why nobody noticed it excluded the commonest failure of all.
 *
 * `toolsSettled === toolsStarted` is the checkpoint: every tool the model asked for has a result, so
 * a continuation replays no side effect. A tool still in flight is NOT a checkpoint and stays fatal.
 */
export function canContinueFromSettledToolCheckpoint(input: {
  readonly error: unknown;
  readonly toolsStarted: number;
  readonly toolsSettled: number;
  readonly activeEpoch: boolean;
  readonly userAborted: boolean;
}): boolean {
  return input.activeEpoch
    && !input.userAborted
    && Number.isSafeInteger(input.toolsStarted)
    && Number.isSafeInteger(input.toolsSettled)
    && input.toolsSettled > 0
    && input.toolsSettled === input.toolsStarted
    && isPostToolProviderContinuationError(input.error);
}

export function isModelProviderOperationDeadlineError(error: unknown): boolean {
  return errorCauseChain(error).some((entry) =>
    typeof entry === "object"
    && entry !== null
    && (entry as ReplaySafetyShape).code === MODEL_PROVIDER_OPERATION_DEADLINE_ERROR_CODE
  );
}

/**
 * A settled post-tool checkpoint may start a fresh provider continuation after a TRANSPORT failure.
 * This is intentionally separate from `runTurnWithRetry`: replay-forbidden failures must never rerun
 * the failed provider operation, and a continuation is not a rerun.
 *
 * WHY BOTH PHASES. A continuation is a NEW request built from the settled tool results already in
 * the transcript — it is not a replay of the POST that failed, so `replaySafe` (a statement about
 * re-sending THAT request) does not govern it. The predicate used to admit `phase:"stream"` and
 * refuse `phase:"request"`, which is backwards on its own terms: a stream-phase failure means the
 * server ACCEPTED the request and began generating, while a request-phase failure means no response
 * headers ever arrived. If the accepted-and-generating case may be continued from, so may the
 * strictly weaker one.
 *
 * The cost of that inversion, measured on the corpus-10k campaign: nine attempts across six families
 * died with `CodexTransportError … phase=request` ("TLS record integrity failure" — a poisoned pooled
 * HTTP/2 session), destroying 13, 14, 16, 17, 18, 19, 25 and 41 already-settled tool calls. The
 * transport had ALREADY retired the poisoned session and set `preferFreshHttp1`, so the continuation
 * this predicate now permits goes out on a fresh, healthy connection.
 *
 * Borrowed from kimi-code's `stepRetry` domain: its `isRetryableGenerateError` treats every
 * `APIConnectionError` as retryable with no replay analysis at all, and re-enqueues the failed STEP
 * rather than failing the turn ("the retry rides the normal step numbering"). We keep the stricter
 * replay rule for a true rerun and adopt the step-granular survival for the continuation.
 *
 * Semantic rejections (a 4xx the model can never satisfy, an auth failure) are NOT transport failures
 * and are unaffected: they reach here only via `isTransientChatError`, which already refuses them.
 * A user abort is likewise excluded — it never reaches this predicate as a transport shape, and the
 * explicit guard keeps that true if a future wrapper changes.
 */
export function isPostToolProviderContinuationError(error: unknown): boolean {
  if (errorCauseChain(error).some((entry) => isAbortShape(entry))) return false;
  if (isModelProviderOperationDeadlineError(error) || isTransientChatError(error)) return true;
  return errorCauseChain(error).some((entry) => isCodexTransportShape(entry));
}

function isAbortShape(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as { readonly name?: unknown; readonly code?: unknown };
  return record.name === "AbortError"
    || record.code === "ABORT_ERR"
    || record.code === "ERR_ABORTED"
    || record.code === "UND_ERR_ABORTED";
}

/**
 * Plain-words cause of a transient failure for the HUD status row. Presentational only — the
 * retry/fail decision stays with `isTransientChatError` (never forked here).
 */
export function turnRetryReason(error: unknown): string {
  if (isModelProviderOperationDeadlineError(error)) return "timed out";
  if (isCodexTransportShape(error)) {
    if (error.phase === "stream") return "response stream disconnected";
    return error instanceof Error && /timed? out/i.test(error.message) ? "timed out" : "network error";
  }
  const status = error instanceof Error ? (error as { status?: unknown }).status : undefined;
  const statusText = typeof status === "number" || typeof status === "string" ? String(status) : "";
  // The typed transport code too: a refused connection's message ("connection refused") names no
  // cause the patterns below know, but its `ECONNREFUSED` code does.
  const code = error instanceof Error ? (error as { code?: unknown }).code : undefined;
  const codeText = typeof code === "string" ? code : "";
  const text = `${error instanceof Error ? error.message : String(error)} ${statusText} ${codeText}`;
  if (/\b429\b|rate.?limit|too many requests/i.test(text)) {
    return "rate limited";
  }
  if (/\boverloaded\b/i.test(text)) {
    return "provider overloaded";
  }
  if (/\btimed out\b|\btimeout\b|\bETIMEDOUT\b/i.test(text)) {
    return "timed out";
  }
  if (/\bfetch failed\b|\bECONN\w*\b|\bENOTFOUND\b|\bEAI_AGAIN\b|\bEPIPE\b|\bsocket hang up\b|\bnetwork\b/i.test(text)) {
    return "network error";
  }
  if (/\b5\d\d\b|\bunavailable\b|\bgateway\b|web server/i.test(text)) {
    return "server error";
  }
  return "transient error";
}

/** HUD status line for a retry wait: `↻ retrying 1/2 — rate limited, waiting 1.2s`. */
export function formatTurnRetryStatus(wait: TurnRetryWait): string {
  const progress = wait.windowRemainingMs === undefined ? `${wait.retry}/${wait.maxRetries}` : `${wait.retry}`;
  const remaining = wait.windowRemainingMs === undefined
    ? ""
    : `, ${formatDelaySeconds(wait.windowRemainingMs)} left`;
  return `↻ retrying ${progress} — ${wait.reason}, waiting ${formatDelaySeconds(wait.delayMs)}${remaining}`;
}

/**
 * HUD status line for a TRANSPORT backoff: `↻ reconnecting 1/3 — rate limited, waiting 0.5s`.
 * Deliberately not "retrying": a whole-turn retry re-runs the pass (tools may run again), while a
 * transport retry re-sends one model request that provably never reached the model — nothing
 * re-runs. The two must stay distinguishable at a glance.
 */
export function formatTransportRetryStatus(wait: TurnRetryWait): string {
  return `↻ reconnecting ${wait.retry}/${wait.maxRetries} — ${wait.reason}, waiting ${formatDelaySeconds(wait.delayMs)}`;
}

function formatDelaySeconds(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1).replace(/\.0$/, "")}s`;
}

/** Sleep that ends the moment `signal` aborts (resolves — the caller decides what aborting means). */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
