/**
 * TRACE-FI — HOW ONE TRACE LEAVES `OtelEgressSink`: the encoding contract and the POST.
 *
 * `OtelEgressSink` (`otel-egress.ts`) buffers events per trace and decides WHEN a trace goes out.
 * This module holds WHAT goes out and HOW: the shapes an `encodeTrace` option returns, and the POST
 * of one body under a retry policy with a deadline per attempt. Failures are reported to the caller
 * as counts, never thrown: the sink turns them into its `failedPosts` and `post_failed` counters.
 *
 * Internal: `otel-egress.ts` re-exports the types; the function is not exported from the package.
 */

import type { TraceEvent } from "./types.js";

/** One POST body produced by `OtelEgressOptions.encodeTrace`. */
export interface OtelEgressEncodedRequest {
  /** The JSON body to POST. */
  readonly body: string;
  /** How many spans the body carries. A body with 0 spans is not sent. */
  readonly spanCount: number;
}

/** What `OtelEgressOptions.encodeTrace` is told about the delivery it encodes. */
export interface OtelEgressEncodeContext {
  /**
   * True for `OtelEgressSink.flush`, which the exit flush calls: the last chance to send these
   * events, so nothing may be held back. False when the trace goes out because one of its runs ended
   * or because it went idle or grew old.
   */
  readonly final: boolean;
}

/** An `OtelEgressOptions.encodeTrace` result that holds some events back. */
export interface OtelEgressEncodedTrace {
  /** The POST bodies to send now. */
  readonly requests: readonly OtelEgressEncodedRequest[];
  /**
   * Events to put back in the trace's buffer unsent, usually the start of a span that has not ended.
   * They count toward `maxQueue` again and reach the encoder with the trace's next events. Ignored
   * when the delivery is `final`.
   */
  readonly hold?: readonly TraceEvent[];
}

/** Retry policy for `OtelEgressOptions.retry`. */
export interface OtelEgressRetryPolicy {
  /** Total attempts per POST, the first included. Values below 1 count as 1. */
  readonly maxAttempts: number;
  /**
   * Delay before the second attempt, in milliseconds; each later attempt doubles it, up to
   * `maxBackoffMs`. 0 retries immediately.
   */
  readonly backoffMs: number;
  /**
   * Upper bound on one delay, in milliseconds.
   *
   * @default 2000
   */
  readonly maxBackoffMs?: number;
  /**
   * `any` retries every failure. `transient` retries only a network error, a timeout, 408, 429 or a
   * 5xx answer, and drops at once on any other status, which a retry cannot fix (a 400 or 401).
   */
  readonly retryOn: "any" | "transient";
}

/** The sink's default: two attempts, no delay, any failure retried. */
export const DEFAULT_RETRY_POLICY: OtelEgressRetryPolicy = { maxAttempts: 2, backoffMs: 0, retryOn: "any" };
const DEFAULT_MAX_BACKOFF_MS = 2_000;

/** True for an HTTP status a retry can plausibly fix. */
function isTransientStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** What {@link postWithRetry} needs besides the request. */
export interface PostWithRetrySettings {
  readonly fetch: typeof globalThis.fetch;
  readonly retry: OtelEgressRetryPolicy;
  /** Deadline per attempt in milliseconds; none when absent. */
  readonly requestTimeoutMs: number | undefined;
  readonly sleep: (ms: number) => Promise<void>;
}

/** How {@link postWithRetry} ended. */
export interface PostOutcome {
  /** True when an attempt got a 2xx answer. */
  readonly delivered: boolean;
  /** Attempts that failed: a network error, a timeout or a non-2xx answer. */
  readonly failedAttempts: number;
}

/**
 * POSTs one body under the retry policy: a bounded number of attempts, with backoff between them,
 * never an unbounded retry queue (that is a memory leak wearing a reliability costume). Never throws.
 */
export async function postWithRetry(
  url: string,
  headers: Readonly<Record<string, string>>,
  body: string,
  settings: PostWithRetrySettings
): Promise<PostOutcome> {
  const { retry } = settings;
  const attempts = Math.max(1, Math.floor(retry.maxAttempts));
  const maxBackoffMs = retry.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  let failedAttempts = 0;
  let nextRetryAfterMs: number | undefined;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) {
      const expDelay = retry.backoffMs > 0 ? Math.min(maxBackoffMs, retry.backoffMs * 2 ** (attempt - 1)) : 0;
      const delayMs = nextRetryAfterMs !== undefined ? Math.max(expDelay, nextRetryAfterMs) : expDelay;
      nextRetryAfterMs = undefined;
      if (delayMs > 0) {
        await settings.sleep(delayMs);
      }
    }
    let retryable = true;
    try {
      const response = await settings.fetch(url, {
        method: "POST",
        headers,
        body,
        redirect: "manual",
        ...(settings.requestTimeoutMs !== undefined ? { signal: AbortSignal.timeout(settings.requestTimeoutMs) } : {})
      });
      response.body?.cancel?.().catch(() => undefined);
      if (response.ok) return { delivered: true, failedAttempts };
      retryable = retry.retryOn === "any" || isTransientStatus(response.status);
      if (retryable && attempt + 1 < attempts) {
        nextRetryAfterMs = parseRetryAfterMs(response.headers?.get?.("retry-after"), Math.max(maxBackoffMs, 30_000));
      }
    } catch {
      // A network error or a timeout: fall through to the retry, then to the counted drop.
    }
    failedAttempts += 1;
    if (!retryable) break;
  }
  return { delivered: false, failedAttempts };
}

function parseRetryAfterMs(header: string | null | undefined, capMs: number): number | undefined {
  if (typeof header !== "string") return undefined;
  const trimmed = header.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const secs = Number(trimmed);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(capMs, Math.ceil(secs * 1000));
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - Date.now();
    if (delta > 0) return Math.min(capMs, delta);
  }
  return undefined;
}
