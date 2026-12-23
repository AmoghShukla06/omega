/**
 * Limits on how many tool calls may be in flight at once to one MCP server or on one API key, and the wait
 * after a server answers a call with HTTP 429 (Too Many Requests).
 *
 * `toolConcurrency` caps one turn's read-only calls. It does not know which server a call goes to, and two runs
 * (or two runtimes) in one process each get their own cap. A limiter made by {@link createToolRateLimiter} is one
 * object that every call it is given shares, whatever turn, run or runtime the call comes from:
 *
 * - `perServer` caps the calls in flight to one MCP server, by the server's name (an imported tool's `source`).
 * - `perApiKey` caps the calls in flight on one API key, by the key's name (never the key itself). A server's calls
 *   spend the key `serverApiKeys` names for it; any tool can name its key in `annotations.metadata.rateLimitKey`.
 * - A call that gets HTTP 429 is sent again, at most `rateLimitRetries` times. It waits the time the server asked
 *   for (`Retry-After`, in seconds or as a date), or else an exponential backoff with jitter. While it waits, no
 *   other call to the same server or key starts, so one 429 holds back the whole burst, not just the call that got it.
 *   A server that asks for a longer wait than `maxRetryDelayMs` gets no retry: the call fails with the 429 it got.
 *   Only a refusal the server did not process is sent again (see {@link markToolCallRateLimited}).
 * - A call with no server and no key (a tool of your own with no `rateLimitKey`) is not limited: it runs at once, and
 *   a 429 it gets is never retried here. The runtime's `toolRetry` does not send again a 429 that a limiter handles.
 *
 * Calls wait for a slot first in, first out. A call holds its slots only while its tool body runs, never while it
 * waits for approval. A call that needs several slots takes them in one fixed order, so two calls cannot each hold
 * a slot the other needs. A tool body that calls another tool on a key it already holds (an agent used as a tool)
 * does not wait for that key again. Without a limiter nothing here runs.
 *
 * @module tool-rate-limits
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { notedToolSource } from "./registered-tool-name.js";
import type { ToolDefinition } from "./types.js";

/** The options of {@link createToolRateLimiter}, and of `OmegaRuntimeOptions.toolRateLimits`. */
export interface ToolRateLimitsOptions {
  /** The most calls in flight at once to each MCP server, by server name. A server not named here has no cap. */
  readonly perServer?: Readonly<Record<string, number>>;
  /** The most calls in flight at once on each API key, by key name. A key not named here has no cap. */
  readonly perApiKey?: Readonly<Record<string, number>>;
  /**
   * The API key each MCP server's calls spend, by server name: a name for the key, such as the variable that holds
   * it, never the key itself. Servers that name the same key share its `perApiKey` cap.
   */
  readonly serverApiKeys?: Readonly<Record<string, string>>;
  /**
   * How many times a call answered with HTTP 429 is sent again.
   *
   * @default 2
   */
  readonly rateLimitRetries?: number;
  /**
   * The longest wait before a retry, in milliseconds. A `Retry-After` longer than this is not waited for: the call
   * fails with the 429 it got.
   *
   * @default 30000
   */
  readonly maxRetryDelayMs?: number;
  /**
   * The first backoff, in milliseconds, when a 429 carries no `Retry-After`. Each retry doubles it, with jitter.
   *
   * @default 500
   */
  readonly baseRetryDelayMs?: number;
  /** Clock in milliseconds; defaults to `Date.now` (a `Retry-After` date is wall-clock time). */
  readonly now?: () => number;
  /** Waits `ms` milliseconds; resolves early when `signal` aborts. Defaults to a timer. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** A number in [0, 1) for backoff jitter; defaults to `Math.random`. */
  readonly random?: () => number;
}

/**
 * How a settled call reads: `undefined` when it was not rate-limited, `null` when it got a 429 with no usable
 * `Retry-After`, or the milliseconds the server asked the caller to wait.
 */
export type ToolRateLimitReading = number | null | undefined;

/** A call's outcome, as {@link ToolRateLimiterRunOptions.rateLimit} reads it. */
export type ToolCallSettlement<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };

/** How {@link ToolRateLimiter.run} runs one call: the caller's cancellation, and how to tell a 429. */
export interface ToolRateLimiterRunOptions<T> {
  /** The caller's cancellation: a call that has not started leaves the queue and rejects with the signal's reason. */
  readonly signal?: AbortSignal;
  /** Reads whether the settled call was rate-limited. Without it a call is never retried. */
  readonly rateLimit?: (settled: ToolCallSettlement<T>) => ToolRateLimitReading;
}

/** One key's counters, for tests and measurements. */
export interface ToolRateLimitKeyStats {
  /** The key's cap (`Infinity` for none). */
  readonly limit: number;
  /** Calls holding the key now. */
  readonly inFlight: number;
  /** The most calls that held the key at once. */
  readonly peakInFlight: number;
  /** Calls waiting for the key now. */
  readonly waiting: number;
  /** Calls that had to wait for the key. */
  readonly queued: number;
  /** 429 answers on calls that held the key. */
  readonly rateLimited: number;
  /** Retries sent after a 429. */
  readonly retries: number;
}

/** A shared set of per-server and per-API-key slots; see {@link createToolRateLimiter}. */
export interface ToolRateLimiter {
  /** The keys a tool's calls count against: `server:<name>` for an imported MCP tool, `apiKey:<name>` for its key. */
  keysFor(tool: ToolDefinition | undefined): readonly string[];
  /**
   * Runs `task` once it holds a slot of every key in `keys`, and gives the slots back when it settles. With
   * `rateLimit`, a call that got a 429 waits, then runs again (see the module notes). With no keys, `task` runs at once.
   */
  run<T>(
    keys: readonly string[],
    task: () => Promise<T>,
    options?: ToolRateLimiterRunOptions<T>,
  ): Promise<T>;
  /** Every key the limiter has seen, with its counters. */
  stats(): Readonly<Record<string, ToolRateLimitKeyStats>>;
}

const TOOL_RATE_LIMITER = Symbol.for("omega.toolRateLimiter");
const DEFAULT_RATE_LIMIT_RETRIES = 2;
const DEFAULT_MAX_RETRY_DELAY_MS = 30_000;
const DEFAULT_BASE_RETRY_DELAY_MS = 500;
const MAX_TIMER_MS = 2_147_483_647;

interface KeyState {
  readonly limit: number;
  inFlight: number;
  peakInFlight: number;
  queued: number;
  rateLimited: number;
  retries: number;
  /** The time (on the limiter's clock) before which no call on this key starts. */
  notBefore: number;
  readonly waiters: Array<() => void>;
}

/** The keys each limiter holds in the current async context, so a nested call does not wait for its own slot. */
const heldKeys = new AsyncLocalStorage<ReadonlyMap<object, ReadonlySet<string>>>();

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, Math.min(MAX_TIMER_MS, Math.max(0, ms)));
    signal?.addEventListener("abort", done, { once: true });
    if (signal?.aborted) done();
  });
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function checkedLimits(
  name: string,
  value: Readonly<Record<string, number>> | undefined,
): Map<string, number> {
  const limits = new Map<string, number>();
  if (value === undefined) return limits;
  if (value === null || typeof value !== "object")
    throw new TypeError(`toolRateLimits.${name} must be an object of limits by name.`);
  for (const [key, limit] of Object.entries(value)) {
    if (!(limit === Number.POSITIVE_INFINITY || (Number.isSafeInteger(limit) && limit >= 1))) {
      throw new RangeError(
        `toolRateLimits.${name}.${key} must be a positive whole number or Infinity, got ${String(limit)}.`,
      );
    }
    limits.set(key, limit);
  }
  return limits;
}

function checkedCount(
  name: string,
  value: number | undefined,
  fallback: number,
  min: number,
): number {
  if (value === undefined) return fallback;
  if (!(Number.isSafeInteger(value) && value >= min)) {
    throw new RangeError(
      `toolRateLimits.${name} must be a whole number of at least ${min}, got ${String(value)}.`,
    );
  }
  return value;
}

/** True for a limiter {@link createToolRateLimiter} made. */
export function isToolRateLimiter(value: unknown): value is ToolRateLimiter {
  return typeof value === "object" && value !== null && Object.hasOwn(value, TOOL_RATE_LIMITER);
}

/** A limiter that every call given to it shares; see the module notes. Throws for a limit that is not a positive whole number. */
export function createToolRateLimiter(options: ToolRateLimitsOptions = {}): ToolRateLimiter {
  const serverLimits = checkedLimits("perServer", options.perServer);
  const keyLimits = checkedLimits("perApiKey", options.perApiKey);
  const serverApiKeys = new Map<string, string>();
  for (const [server, key] of Object.entries(options.serverApiKeys ?? {})) {
    if (typeof key !== "string" || key === "")
      throw new TypeError(`toolRateLimits.serverApiKeys.${server} must be a key name.`);
    serverApiKeys.set(server, key);
  }
  const retries = checkedCount(
    "rateLimitRetries",
    options.rateLimitRetries,
    DEFAULT_RATE_LIMIT_RETRIES,
    0,
  );
  const maxDelay = checkedCount(
    "maxRetryDelayMs",
    options.maxRetryDelayMs,
    DEFAULT_MAX_RETRY_DELAY_MS,
    0,
  );
  const baseDelay = checkedCount(
    "baseRetryDelayMs",
    options.baseRetryDelayMs,
    DEFAULT_BASE_RETRY_DELAY_MS,
    1,
  );
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  const states = new Map<string, KeyState>();

  const stateOf = (key: string): KeyState => {
    let state = states.get(key);
    if (state === undefined) {
      const limit = key.startsWith("server:")
        ? serverLimits.get(key.slice(7))
        : key.startsWith("apiKey:")
          ? keyLimits.get(key.slice(7))
          : undefined;
      state = {
        limit: limit ?? Number.POSITIVE_INFINITY,
        inFlight: 0,
        peakInFlight: 0,
        queued: 0,
        rateLimited: 0,
        retries: 0,
        notBefore: 0,
        waiters: [],
      };
      states.set(key, state);
    }
    return state;
  };

  const give = (state: KeyState): void => {
    const next = state.waiters.shift();
    if (next !== undefined)
      next(); // the slot passes straight to the first waiter
    else state.inFlight -= 1;
  };

  const acquire = (state: KeyState, signal: AbortSignal | undefined): Promise<void> => {
    if (state.inFlight < state.limit && state.waiters.length === 0) {
      state.inFlight += 1;
      state.peakInFlight = Math.max(state.peakInFlight, state.inFlight);
      return Promise.resolve();
    }
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    state.queued += 1;
    return new Promise<void>((resolve, reject) => {
      const granted = (): void => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = (): void => {
        const index = state.waiters.indexOf(granted);
        if (index >= 0) state.waiters.splice(index, 1);
        reject(abortReason(signal!));
      };
      state.waiters.push(granted);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  };

  /** Waits until no held key is paused; false when `signal` aborted first. */
  const waitForPause = async (
    held: readonly KeyState[],
    signal: AbortSignal | undefined,
  ): Promise<boolean> => {
    for (;;) {
      if (signal?.aborted) return false;
      const wait = Math.max(0, ...held.map((state) => state.notBefore)) - now();
      if (wait <= 0) return true;
      await sleep(wait, signal);
    }
  };

  /**
   * One attempt: take the slots (in sorted key order), wait out any pause, run, then `decide` (which may pause the
   * keys) before the slots are given back, so no waiter starts ahead of a pause this attempt's 429 sets.
   */
  const once = async <T>(
    keys: readonly string[],
    task: () => Promise<T>,
    signal: AbortSignal | undefined,
    decide: (settled: ToolCallSettlement<T>) => number | undefined,
  ): Promise<{ readonly settled: ToolCallSettlement<T>; readonly delay: number | undefined }> => {
    const outer = heldKeys.getStore();
    const already = outer?.get(limiter);
    const needed = [...new Set(keys)].filter((key) => already?.has(key) !== true).sort();
    const held: KeyState[] = [];
    try {
      for (const key of needed) {
        const state = stateOf(key);
        await acquire(state, signal);
        held.push(state);
      }
      if (!(await waitForPause([...new Set(keys)].map(stateOf), signal)))
        throw abortReason(signal!);
      const inner = new Map(outer ?? []);
      inner.set(limiter, new Set([...(already ?? []), ...needed]));
      let settled: ToolCallSettlement<T>;
      try {
        settled = { ok: true, value: await heldKeys.run(inner, task) };
      } catch (error) {
        settled = { ok: false, error };
      }
      return { settled, delay: decide(settled) };
    } finally {
      for (const state of held.reverse()) give(state);
    }
  };

  const limiter: ToolRateLimiter = {
    keysFor(tool) {
      if (tool === undefined) return [];
      const keys: string[] = [];
      const source = notedToolSource(tool);
      const server = source?.startsWith("mcp:") ? source.slice(4) : undefined;
      if (server !== undefined) keys.push(`server:${server}`);
      const annotations = Object.hasOwn(tool, "annotations") ? tool.annotations : undefined;
      const metadata =
        annotations !== undefined && Object.hasOwn(annotations, "metadata")
          ? annotations.metadata
          : undefined;
      const declared =
        metadata !== undefined && Object.hasOwn(metadata, "rateLimitKey")
          ? metadata.rateLimitKey
          : undefined;
      const apiKey =
        typeof declared === "string" && declared !== ""
          ? declared
          : server === undefined
            ? undefined
            : serverApiKeys.get(server);
      if (apiKey !== undefined) keys.push(`apiKey:${apiKey}`);
      return keys;
    },
    async run<T>(
      keys: readonly string[],
      task: () => Promise<T>,
      runOptions: ToolRateLimiterRunOptions<T> = {},
    ): Promise<T> {
      if (keys.length === 0) return task();
      const { signal, rateLimit } = runOptions;
      let last: ToolCallSettlement<T> | undefined;
      for (let attempt = 0; ; attempt += 1) {
        const decide = (settled: ToolCallSettlement<T>): number | undefined => {
          const reading = rateLimit?.(settled);
          if (reading !== undefined) for (const key of keys) stateOf(key).rateLimited += 1;
          const delay =
            reading === undefined || attempt >= retries
              ? undefined
              : reading === null
                ? Math.min(maxDelay, Math.round(baseDelay * 2 ** attempt * (0.5 + random() / 2)))
                : reading <= maxDelay
                  ? Math.max(0, reading)
                  : undefined;
          if (delay === undefined || signal?.aborted) return undefined;
          // Pause every key of the call: the next attempt, and every other call on these keys, waits it out.
          const until = now() + delay;
          for (const key of keys) {
            const state = stateOf(key);
            state.notBefore = Math.max(state.notBefore, until);
            state.retries += 1;
          }
          return delay;
        };
        let attemptResult: {
          readonly settled: ToolCallSettlement<T>;
          readonly delay: number | undefined;
        };
        try {
          attemptResult = await once(keys, task, signal, decide);
        } catch (error) {
          // Canceled while it waited: a retry keeps the 429 the call already got.
          if (last === undefined) throw error;
          if (last.ok) return last.value;
          throw last.error;
        }
        last = attemptResult.settled;
        if (attemptResult.delay === undefined) {
          if (last.ok) return last.value;
          throw last.error;
        }
      }
    },
    stats() {
      return Object.fromEntries(
        [...states].map(([key, state]) => [
          key,
          {
            limit: state.limit,
            inFlight: state.inFlight,
            peakInFlight: state.peakInFlight,
            waiting: state.waiters.length,
            queued: state.queued,
            rateLimited: state.rateLimited,
            retries: state.retries,
          },
        ]),
      );
    },
  };
  Object.defineProperty(limiter, TOOL_RATE_LIMITER, { value: true });
  return limiter;
}

/** The wall-clock time each marked error's server asked the caller to wait until, or `null` when it did not say. */
const rateLimitedErrors = new WeakMap<object, number | null>();

/**
 * Marks `error` as a rate-limit refusal (HTTP 429) of a request the server did not process, so a limiter may send
 * the call again. `retryAfterMs` is the wait the server asked for (`null` when it did not say). Omega's MCP HTTP
 * clients mark their 429 failures; a tool of your own that calls an API can mark the error it throws for a 429.
 * Such a tool must also name its key in `annotations.metadata.rateLimitKey`: a limiter covers only calls with a server
 * or a key, so without it the mark is ignored and the call is not retried.
 * Mark only a request that was not processed: the call is sent again as it was.
 */
export function markToolCallRateLimited(error: object, retryAfterMs: number | null = null): void {
  if ((typeof error !== "object" && typeof error !== "function") || error === null) return;
  const wait =
    typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs)
      ? Math.max(0, retryAfterMs)
      : null;
  rateLimitedErrors.set(error, wait === null ? null : Date.now() + wait);
}

/**
 * Reads an error {@link markToolCallRateLimited} marked: `undefined` for any other value, `null` for a 429 with no
 * usable `Retry-After`, else the milliseconds still to wait from `now`.
 */
export function toolRateLimitReading(
  error: unknown,
  now: number = Date.now(),
): ToolRateLimitReading {
  if (
    (typeof error !== "object" && typeof error !== "function") ||
    error === null ||
    !rateLimitedErrors.has(error)
  )
    return undefined;
  const until = rateLimitedErrors.get(error)!;
  return until === null ? null : Math.max(0, until - now);
}

/**
 * Reads a `Retry-After` header value as milliseconds from `now`: a whole number of seconds, or an HTTP date.
 * `null` for an absent or unreadable value.
 */
export function parseRetryAfterMs(
  value: string | null | undefined,
  now: number = Date.now(),
): number | null {
  if (value === null || value === undefined) return null;
  const text = value.trim();
  if (/^\d+$/u.test(text)) {
    const seconds = Number(text);
    return Number.isSafeInteger(seconds) ? seconds * 1000 : null;
  }
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}
