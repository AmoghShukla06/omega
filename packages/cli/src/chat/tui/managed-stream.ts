/**
 * Durable managed-workspace SSE folding.
 *
 * The SDK already validates wire format and binds SSE `id` to a durable event's `seq`. This layer owns
 * the client-side invariants that span reconnects: a single monotonic cursor, replay rejection, explicit
 * gap detection, and bounded reconnects. Ephemeral frames intentionally carry no cursor and are passed
 * through only as live display updates.
 */

export interface ManagedStreamEvent {
  readonly type: string;
  readonly seq: number;
  readonly conversationId: string;
  readonly [key: string]: unknown;
}

export interface ManagedDurableStreamFrame {
  readonly id: number;
  readonly event: ManagedStreamEvent;
}

export interface ManagedEphemeralStreamFrame {
  readonly id?: never;
  readonly event: ManagedStreamEvent;
}

export type ManagedStreamFrame = ManagedDurableStreamFrame | ManagedEphemeralStreamFrame;

export interface ManagedStreamSource {
  streamEvents(
    conversationId: string,
    options: { readonly after: number; readonly signal: AbortSignal }
  ): AsyncIterable<ManagedStreamFrame>;
}

export interface ManagedStreamCallbacks {
  onFrame(frame: ManagedStreamFrame): void;
  onCursor(sequence: number): void;
  /** `idle` marks a reconnect after a quiet connection; it does not spend the reconnect budget. */
  onReconnect?(details: { readonly attempt: number; readonly after: number; readonly delayMs: number; readonly idle?: true }): void;
  onStalled?(details: { readonly after: number; readonly idleMs: number }): void;
  onGap?(details: { readonly expected: number; readonly received: number; readonly after: number }): void;
  onTerminalError(error: unknown): void;
}

export interface ManagedStreamOptions {
  /**
   * Reconnect attempts after failed connections in a row; a frame resets the count. A reconnect after a
   * quiet connection (the idle deadline) is a liveness probe and never counts: a run waiting on approval
   * or on a long tool may be silent for minutes.
   */
  readonly maxReconnects?: number;
  readonly initialBackoffMs?: number;
  readonly maxBackoffMs?: number;
  /** No event (including an ephemeral heartbeat) may be silent longer than this deadline. */
  readonly idleDeadlineMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_MAX_RECONNECTS = 3;
const DEFAULT_INITIAL_BACKOFF_MS = 150;
const DEFAULT_MAX_BACKOFF_MS = 1_000;
const DEFAULT_IDLE_DEADLINE_MS = 30_000;
/** The workspace server accepts non-negative `Last-Event-ID` values and emits its first durable event as seq 1. */
export const MANAGED_STREAM_INITIAL_CURSOR = 0;

export class ManagedStreamGapError extends Error {
  readonly name = "ManagedStreamGapError";

  constructor(
    readonly expected: number,
    readonly received: number,
    readonly after: number
  ) {
    super(`Managed workspace event stream skipped durable sequence ${expected} (received ${received}).`);
  }
}

export class ManagedStreamDisconnectedError extends Error {
  readonly name = "ManagedStreamDisconnectedError";

  constructor() {
    super("Managed workspace event stream disconnected before a terminal event.");
  }
}

export class ManagedStreamIdleError extends Error {
  readonly name = "ManagedStreamIdleError";

  constructor(readonly after: number, readonly idleMs: number) {
    super(`Managed workspace event stream produced no heartbeat for ${idleMs}ms.`);
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const ABORTED = Symbol("aborted");
const IDLE = Symbol("idle");

type NextResult<T> = IteratorResult<T> | typeof ABORTED | typeof IDLE;

async function nextWithIdleDeadline<T>(
  iterator: AsyncIterator<T>,
  signal: AbortSignal,
  idleDeadlineMs: number,
): Promise<NextResult<T>> {
  if (signal.aborted) return ABORTED;
  const next = Promise.resolve(iterator.next());
  // Keep a rejection from a late, aborted iterator from becoming an unhandled rejection. The race
  // still observes it when it wins normally.
  void next.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  const idle = new Promise<typeof IDLE>((resolve) => {
    timer = setTimeout(() => resolve(IDLE), idleDeadlineMs);
  });
  const aborted = new Promise<typeof ABORTED>((resolve) => {
    abort = () => resolve(ABORTED);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([next, idle, aborted]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (abort !== undefined) signal.removeEventListener("abort", abort);
  }
}

function isDurableFrame(frame: ManagedStreamFrame): frame is ManagedDurableStreamFrame {
  return typeof (frame as Partial<ManagedDurableStreamFrame>).id === "number";
}

/**
 * One stream lifecycle. `run` is deliberately awaitable for tests and shutdown coordination, while the
 * controller typically starts it in the background and calls `stop` during TUI teardown.
 */
export class ManagedRunStream {
  readonly #source: ManagedStreamSource;
  readonly #callbacks: ManagedStreamCallbacks;
  readonly #maxReconnects: number;
  readonly #initialBackoffMs: number;
  readonly #maxBackoffMs: number;
  readonly #idleDeadlineMs: number;
  readonly #sleep: (ms: number) => Promise<void>;
  #abort: AbortController | undefined;
  #running: Promise<void> | undefined;

  constructor(source: ManagedStreamSource, callbacks: ManagedStreamCallbacks, options: ManagedStreamOptions = {}) {
    this.#source = source;
    this.#callbacks = callbacks;
    this.#maxReconnects = options.maxReconnects ?? DEFAULT_MAX_RECONNECTS;
    this.#initialBackoffMs = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
    this.#maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.#idleDeadlineMs = Number.isFinite(options.idleDeadlineMs) && options.idleDeadlineMs! > 0
      ? options.idleDeadlineMs!
      : DEFAULT_IDLE_DEADLINE_MS;
    this.#sleep = options.sleep ?? defaultSleep;
  }

  start(conversationId: string, after = MANAGED_STREAM_INITIAL_CURSOR): Promise<void> {
    if (this.#running !== undefined) return this.#running;
    this.#abort = new AbortController();
    this.#running = this.#run(conversationId, after);
    return this.#running;
  }

  stop(): void {
    this.#abort?.abort();
  }

  async #run(conversationId: string, initialAfter: number): Promise<void> {
    let cursor = initialAfter;
    let reconnects = 0;
    const signal = this.#abort!.signal;

    while (!signal.aborted) {
      const connectionAbort = new AbortController();
      const stopConnection = (): void => connectionAbort.abort();
      signal.addEventListener("abort", stopConnection, { once: true });
      let idle = false;
      try {
        const iterator = this.#source
          .streamEvents(conversationId, { after: cursor, signal: connectionAbort.signal })
          [Symbol.asyncIterator]();
        while (!signal.aborted) {
          const result = await nextWithIdleDeadline(iterator, signal, this.#idleDeadlineMs);
          if (result === ABORTED) return;
          if (result === IDLE) {
            connectionAbort.abort();
            void iterator.return?.();
            idle = true;
            const stalled = new ManagedStreamIdleError(cursor, this.#idleDeadlineMs);
            this.#callbacks.onStalled?.({ after: stalled.after, idleMs: stalled.idleMs });
            throw stalled;
          }
          if (result.done) break;
          const frame = result.value;
          if (!isDurableFrame(frame)) {
            reconnects = 0;
            this.#callbacks.onFrame(frame);
            continue;
          }

          const sequence = frame.id;
          if (sequence <= cursor) {
            // A server replay is harmless only when it is strictly behind the accepted durable cursor.
            continue;
          }
          if (sequence !== cursor + 1) {
            const gap = new ManagedStreamGapError(cursor + 1, sequence, cursor);
            this.#callbacks.onGap?.({ expected: gap.expected, received: gap.received, after: cursor });
            throw gap;
          }

          cursor = sequence;
          reconnects = 0;
          this.#callbacks.onCursor(cursor);
          this.#callbacks.onFrame(frame);
          if (frame.event.type === "done") return;
        }
        if (signal.aborted) return;
        throw new ManagedStreamDisconnectedError();
      } catch (error) {
        if (signal.aborted) return;
        if (!idle) {
          if (reconnects >= this.#maxReconnects) {
            this.#callbacks.onTerminalError(error);
            return;
          }
          reconnects += 1;
        }
        const delayMs = idle
          ? this.#initialBackoffMs
          : Math.min(this.#maxBackoffMs, this.#initialBackoffMs * (2 ** (reconnects - 1)));
        this.#callbacks.onReconnect?.({ attempt: reconnects, after: cursor, delayMs, ...(idle ? { idle: true as const } : {}) });
        try {
          await this.#sleep(delayMs);
        } catch (sleepError) {
          if (!signal.aborted) this.#callbacks.onTerminalError(sleepError);
          return;
        }
      } finally {
        signal.removeEventListener("abort", stopConnection);
        connectionAbort.abort();
      }
    }
  }
}
