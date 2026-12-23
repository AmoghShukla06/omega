import { AsyncLocalStorage } from "node:async_hooks";
import { ownField } from "./own-fields.js";
import type { TraceEvent, TraceSink } from "./types.js";

/**
 * The per-chunk stream kinds a {@link DeferredTraceSink} does not make the caller wait for. A streamed model call
 * records about two of these per chunk (`model.stream.raw` and `model.stream.delta`).
 */
export const DEFERRED_TRACE_KINDS: ReadonlySet<string> = new Set([
  "model.stream.raw",
  "model.stream.delta",
  "model.stream.reasoning",
  "model.stream.tool_call_delta",
]);

/** Options for {@link DeferredTraceSink}. */
export interface DeferredTraceSinkOptions {
  /**
   * How many events may wait to be written before a deferred `record` makes its caller wait for its own write
   * (backpressure: nothing is dropped). A positive integer; default 10,000.
   */
  maxPending?: number;
}

const DEFAULT_MAX_PENDING = 10_000;
/** A run's stored write failure is cleared when the run's own terminal event reports it. */
const TERMINAL_KINDS: ReadonlySet<string> = new Set(["run.finished", "run.failed"]);
/** At most this many runs keep a stored failure; past it the oldest is forgotten (and counted). */
const MAX_FAILED_RUNS = 1_000;

interface Waiter {
  resolve(): void;
  reject(error: unknown): void;
}

interface Pending {
  event: TraceEvent;
  deferred: boolean;
  waiter: Waiter | undefined;
  failed: boolean;
  error: unknown;
}

/**
 * Opt-in trace sink wrapper that takes the per-chunk stream writes off the token path. It is meant for a slow
 * inner sink such as `FileTraceSink`: `new DeferredTraceSink(new FileTraceSink(path))`. No default sink uses it,
 * and `OMEGA_TRACE_FILE` still selects a bare `FileTraceSink`.
 *
 * Every event goes onto one queue and is written to the inner sink in call order, by one background loop. When
 * the inner sink has `recordBatch` (as `FileTraceSink` does), each drained backlog is one `recordBatch` call, so a
 * file sink takes its lock once per backlog instead of once per event.
 *
 * - `record` of a {@link DEFERRED_TRACE_KINDS} kind returns without waiting for the write (past `maxPending`
 *   queued events, it waits for its own write instead).
 * - `record` of any other kind is a barrier: it resolves once every earlier event and this one are written.
 *
 * Failures. A failed write of a deferred event is stored for its `runId`. From then on every `record` for that run
 * rejects with that same error: a deferred one at once, a barrier after its write. The error stays stored, so a
 * record site that ignores trace failures does not hide it from a later one. The run's `run.finished` or
 * `run.failed` record rejects with it and clears it, as does `flush(runId)`. A barrier whose own write fails
 * rejects that one call, as the inner sink would, and the failure is not stored.
 *
 * What this changes against the bare inner sink:
 * - A failed chunk write surfaces at the run's next trace record after the failure is known, not at that chunk.
 *   The caller may already have seen more tokens. The runtime still records `model.stream.completed` or
 *   `model.stream.failed`, then `model.responded`, before any tool runs, and `run.finished` before `run()`
 *   resolves, so a run still fails on it. The one difference: when the provider fails before any output, before
 *   the failure is known, the provider's error is the run's error rather than the trace error.
 * - The runtime records some events after or beside a run, such as `run.steer.not_delivered` after its terminal
 *   event. Their failures stay stored until `flush`. A host that exits right after `run()` must
 *   `await sink.flush()` first, or the queued events are lost.
 * - A crash loses every queued event that is not written yet: up to `maxPending`, not one.
 * - "Recorded" means queued. Docs that say the runtime records an event before a callback, or that trace sinks have
 *   settled, describe the order of the calls. For the deferred kinds, the write may land later.
 * - One inner `recordBatch` failure fails every event in that batch, and so every run with an event in it. A shared
 *   sink also makes one run's barrier wait for other runs' backlog.
 * - Inside a `CompositeTraceSink`, the composite already counts and swallows a child's failure. So this wrapper
 *   speeds up the composite only when it wraps the slow child, and no failure reaches the run either way.
 *
 * The background loop runs in the async context in which this sink was built, never in that of the run whose
 * `record` started it. So the inner sink's own I/O is never attributed to some run's trace.
 */
export class DeferredTraceSink implements TraceSink {
  /** Waits for the queue to drain, then reads the inner sink. Present only when the inner sink can list. */
  readonly list?: (traceId?: string) => Promise<TraceEvent[]>;
  private readonly maxPending: number;
  private queue: Pending[] = [];
  private draining: Promise<void> | undefined;
  private readonly failedRuns = new Map<string, unknown>();
  private failures = 0;
  private forgotten = 0;
  private readonly runDetached: <R>(fn: () => R) => R;

  /**
   * @param inner - The sink that receives every event, in call order.
   * @param options - Optional `maxPending`.
   * @throws Error - When `maxPending` is not a positive integer.
   */
  constructor(
    private readonly inner: TraceSink,
    options: DeferredTraceSinkOptions = {},
  ) {
    const maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
    if (!Number.isInteger(maxPending) || maxPending <= 0) {
      throw new Error(
        `DeferredTraceSink maxPending must be a positive integer, got ${String(options.maxPending)}.`,
      );
    }
    this.maxPending = maxPending;
    this.runDetached = AsyncLocalStorage.snapshot();
    const listFn = ownField(inner, "list");
    if (typeof listFn === "function") {
      this.list = async (traceId?: string) => {
        await this.drained();
        return (listFn as (traceId?: string) => Promise<TraceEvent[]>).call(inner, traceId);
      };
    }
  }

  /** Value-free count of failed inner writes over this sink's lifetime; no error text is kept beyond the stored run failures. */
  get failureCount(): number {
    return this.failures;
  }

  /** Value-free count of stored run failures forgotten because more than 1,000 runs had one. */
  get forgottenFailureCount(): number {
    return this.forgotten;
  }

  /** Queues the event; see the class description for when the returned promise settles and why it rejects. */
  record(event: TraceEvent): Promise<void> | void {
    const deferred = DEFERRED_TRACE_KINDS.has(event.kind);
    if (deferred && this.failedRuns.has(event.runId)) {
      this.push({ event, deferred, waiter: undefined, failed: false, error: undefined });
      return Promise.reject(this.failedRuns.get(event.runId));
    }
    if (deferred && this.queue.length < this.maxPending) {
      this.push({ event, deferred, waiter: undefined, failed: false, error: undefined });
      return undefined;
    }
    return new Promise<void>((resolve, reject) => {
      this.push({ event, deferred, waiter: { resolve, reject }, failed: false, error: undefined });
    });
  }

  /**
   * Waits until every queued event is written. Then, with a `runId`, rejects with that run's stored failure and
   * clears it. Without one, rejects with the only stored failure, or an `AggregateError` of all of them, and clears
   * them all.
   */
  async flush(runId?: string): Promise<void> {
    await this.drained();
    if (runId !== undefined) {
      if (!this.failedRuns.has(runId)) return;
      const error = this.failedRuns.get(runId);
      this.failedRuns.delete(runId);
      throw error;
    }
    if (this.failedRuns.size === 0) return;
    const errors = [...this.failedRuns.values()];
    this.failedRuns.clear();
    if (errors.length === 1) throw errors[0];
    throw new AggregateError(errors, `${errors.length} runs had a deferred trace write fail.`);
  }

  private push(item: Pending): void {
    this.queue.push(item);
    if (this.draining === undefined) this.draining = this.runDetached(() => this.drain());
  }

  private async drained(): Promise<void> {
    while (this.draining !== undefined) await this.draining;
  }

  private async drain(): Promise<void> {
    try {
      // Let the caller's synchronous burst join the first batch.
      await Promise.resolve();
      while (this.queue.length > 0) {
        const batch = this.queue.splice(0);
        await this.write(batch);
        for (const item of batch) this.settle(item);
      }
    } finally {
      this.draining = undefined;
    }
  }

  private async write(batch: Pending[]): Promise<void> {
    const recordBatch = ownField(this.inner, "recordBatch");
    if (typeof recordBatch === "function") {
      try {
        await (recordBatch as (events: readonly TraceEvent[]) => Promise<void> | void).call(
          this.inner,
          batch.map((item) => item.event),
        );
      } catch (error) {
        for (const item of batch) this.fail(item, error);
      }
      return;
    }
    const record = ownField(this.inner, "record") as TraceSink["record"];
    for (const item of batch) {
      try {
        await record.call(this.inner, item.event);
      } catch (error) {
        this.fail(item, error);
      }
    }
  }

  private fail(item: Pending, error: unknown): void {
    this.failures = Math.min(Number.MAX_SAFE_INTEGER, this.failures + 1);
    if (item.deferred) {
      this.storeRunFailure(item.event.runId, error);
    } else {
      item.failed = true;
      item.error = error;
    }
  }

  private storeRunFailure(runId: string, error: unknown): void {
    if (this.failedRuns.has(runId)) return;
    if (this.failedRuns.size >= MAX_FAILED_RUNS) {
      const oldest = this.failedRuns.keys().next();
      if (oldest.done !== true) this.failedRuns.delete(oldest.value);
      this.forgotten = Math.min(Number.MAX_SAFE_INTEGER, this.forgotten + 1);
    }
    this.failedRuns.set(runId, error);
  }

  private settle(item: Pending): void {
    const waiter = item.waiter;
    if (waiter === undefined) return;
    const runId = item.event.runId;
    if (this.failedRuns.has(runId)) {
      const error = this.failedRuns.get(runId);
      if (TERMINAL_KINDS.has(item.event.kind)) this.failedRuns.delete(runId);
      waiter.reject(error);
      return;
    }
    if (item.failed) waiter.reject(item.error);
    else waiter.resolve();
  }
}
