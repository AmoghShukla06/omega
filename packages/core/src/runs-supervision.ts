// Supervision of one dispatched durable run: the abort signal handed to the runtime, the
// heartbeat that renews the run's lease and notices a cancel written by another process,
// and the run's deadline. Owned by DurableRunController (runs.ts); one per dispatch.
import type { DurableRunLease, DurableRunLeaseStore } from "./runs-lease-fencing.js";
import type { DurableRunStore } from "./runs.js";

/** Why a supervised run was stopped before its runtime call settled. */
export type DurableRunStopReason =
  | { readonly kind: "cancelled" }
  | { readonly kind: "lease-lost" }
  | { readonly kind: "superseded"; readonly status: string }
  | { readonly kind: "deadline"; readonly maxDurationMs: number };

export interface DurableRunSupervisionOptions {
  readonly runId: string;
  /** The dispatched claim's identity. Omitted by legacy callers that only monitor status. */
  readonly startedAt?: string | undefined;
  readonly store: DurableRunStore;
  readonly leaseStore?: DurableRunLeaseStore;
  /** The lease this worker wrote at claim; renewed in place while its fence token still holds. */
  readonly lease?: DurableRunLease;
  readonly leaseTtlMs: number;
  readonly heartbeatIntervalMs: number;
  readonly maxDurationMs?: number;
  /** A caller signal (from the run input) that also stops the run. */
  readonly signal?: AbortSignal;
}

/** Smallest heartbeat interval: a lease shorter than three of these cannot be kept alive. */
export const DURABLE_RUN_MIN_HEARTBEAT_MS = 10;

export class DurableRunSupervision {
  private readonly controller = new AbortController();
  private stopReasonValue: DurableRunStopReason | undefined;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private deadline: ReturnType<typeof setTimeout> | undefined;
  private ticking = false;
  private inFlightTick: Promise<void> | undefined;
  private stopped = false;
  private lease: DurableRunLease | undefined;
  private readonly stoppedPromise: Promise<never>;
  private readonly callerAbort = () => this.stop({ kind: "cancelled" });

  constructor(private readonly options: DurableRunSupervisionOptions) {
    this.lease = options.lease;
    this.stoppedPromise = new Promise<never>((_resolve, reject) => {
      this.controller.signal.addEventListener(
        "abort",
        () => reject(this.controller.signal.reason),
        { once: true },
      );
    });
    // Never an unhandled rejection: callers race it, and nobody awaits it after a normal finish.
    this.stoppedPromise.catch(() => undefined);
    if (options.signal !== undefined) {
      if (options.signal.aborted) this.stop({ kind: "cancelled" });
      else options.signal.addEventListener("abort", this.callerAbort, { once: true });
    }
    const interval = Math.max(
      DURABLE_RUN_MIN_HEARTBEAT_MS,
      Math.floor(options.heartbeatIntervalMs),
    );
    this.heartbeat = setInterval(() => {
      if (this.ticking || this.stopped) return;
      this.inFlightTick = this.tick();
    }, interval);
    this.heartbeat.unref?.();
    if (options.maxDurationMs !== undefined && options.maxDurationMs > 0) {
      const maxDurationMs = options.maxDurationMs;
      this.deadline = setTimeout(
        () => this.stop({ kind: "deadline", maxDurationMs }),
        maxDurationMs,
      );
      this.deadline.unref?.();
    }
  }

  /** The signal to pass to `runtime.run`. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Set once the run was stopped by cancel, supersession or its deadline. */
  get stopReason(): DurableRunStopReason | undefined {
    return this.stopReasonValue;
  }

  /** Race a runtime call against this supervision: rejects as soon as the run is stopped. */
  race<T>(work: Promise<T>): Promise<T> {
    // A runtime that ignores the signal keeps running; its late result or error is dropped.
    work.catch(() => undefined);
    return Promise.race([work, this.stoppedPromise]);
  }

  /** Stop the run (first reason wins) and abort the runtime call. */
  stop(reason: DurableRunStopReason): void {
    if (this.stopReasonValue !== undefined) return;
    this.stopReasonValue = reason;
    this.dispose();
    this.controller.abort(new Error(stopMessage(this.options.runId, reason)));
  }

  /** Clear the timers and wait for a heartbeat already in flight, so it cannot overlap the next write. */
  async settle(): Promise<void> {
    this.dispose();
    await this.inFlightTick;
  }

  dispose(): void {
    this.stopped = true;
    if (this.heartbeat !== undefined) clearInterval(this.heartbeat);
    if (this.deadline !== undefined) clearTimeout(this.deadline);
    this.heartbeat = undefined;
    this.deadline = undefined;
    this.options.signal?.removeEventListener("abort", this.callerAbort);
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      await this.renewLease();
      if (this.stopped) return;
      const { store, runId, startedAt } = this.options;
      // Never read then update: a recovery or cancellation can land between those awaits.
      // Built-in stores check the claim and refresh its liveness under their existing write lock.
      // Custom stores without this optional operation keep their status-only supervision.
      const record =
        startedAt !== undefined && store.heartbeat !== undefined
          ? await store.heartbeat(runId, startedAt)
          : await store.get(runId);
      if (this.stopped) return;
      if (record === undefined) return;
      if (record.status === "cancelled") this.stop({ kind: "cancelled" });
      else if (
        record.status !== "running" ||
        (startedAt !== undefined && record.startedAt !== startedAt)
      ) {
        this.stop({ kind: "superseded", status: record.status });
      }
    } catch {
      // Best effort: a store hiccup must not kill the run; the next tick tries again.
    } finally {
      this.ticking = false;
    }
  }

  private async renewLease(): Promise<void> {
    const { leaseStore } = this.options;
    const held = this.lease;
    if (leaseStore === undefined || held === undefined) return;
    if (this.stopped) return;
    const expiresAt = new Date(Date.now() + this.options.leaseTtlMs).toISOString();
    const renewed = await leaseStore.withLease(held.runId, held.fenceToken, async () => true, {
      expiresAt,
    });
    // The fence check and renewal are one store operation. Never overwrite a new owner, and
    // immediately abort the old runtime so it cannot keep producing side effects after takeover.
    if (renewed === undefined) {
      this.lease = undefined;
      this.stop({ kind: "lease-lost" });
      return;
    }
    this.lease = { ...held, expiresAt };
  }
}

export type RemoteLeaseStopReason = "aborted" | "lease-lost" | "unauthorized";

export interface RemoteLeaseSupervisionOptions {
  readonly leaseId: string;
  readonly renew: () => Promise<void>;
  readonly heartbeatIntervalMs: number;
  readonly signal?: AbortSignal;
  /** Return true for a 401/lease-fence response that must stop the member immediately. */
  readonly isLeaseLost?: (error: unknown) => boolean;
}

/**
 * Supervises an outbound swarm lease. Heartbeats are deliberately not durable: the hub owns the lease
 * deadline, and this class only turns a lost/unauthorized lease into an abort signal for the runner.
 */
export class RemoteLeaseSupervision {
  private readonly controller = new AbortController();
  private readonly stoppedPromise: Promise<never>;
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<void> | undefined;
  private stopped = false;
  private stopReasonValue: RemoteLeaseStopReason | undefined;
  private readonly callerAbort = () => this.stop("aborted");

  constructor(private readonly options: RemoteLeaseSupervisionOptions) {
    this.stoppedPromise = new Promise<never>((_resolve, reject) => {
      this.controller.signal.addEventListener(
        "abort",
        () => reject(this.controller.signal.reason),
        { once: true },
      );
    });
    this.stoppedPromise.catch(() => undefined);
    if (options.signal?.aborted) this.stop("aborted");
    else options.signal?.addEventListener("abort", this.callerAbort, { once: true });
    const interval = Math.max(
      DURABLE_RUN_MIN_HEARTBEAT_MS,
      Math.floor(options.heartbeatIntervalMs),
    );
    this.timer = setInterval(() => {
      if (this.stopped || this.inFlight !== undefined) return;
      this.inFlight = this.tick();
    }, interval);
    this.timer.unref?.();
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get stopReason(): RemoteLeaseStopReason | undefined {
    return this.stopReasonValue;
  }

  race<T>(work: Promise<T>): Promise<T> {
    work.catch(() => undefined);
    return Promise.race([work, this.stoppedPromise]);
  }

  stop(reason: RemoteLeaseStopReason): void {
    if (this.stopReasonValue !== undefined) return;
    this.stopReasonValue = reason;
    this.dispose();
    this.controller.abort(new Error(`Swarm lease ${this.options.leaseId} ${reason}.`));
  }

  async settle(): Promise<void> {
    this.dispose();
    await this.inFlight;
  }

  dispose(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    this.options.signal?.removeEventListener("abort", this.callerAbort);
  }

  private async tick(): Promise<void> {
    try {
      if (!this.stopped) await this.options.renew();
    } catch (error) {
      if (this.options.isLeaseLost?.(error) === true) this.stop("lease-lost");
    } finally {
      this.inFlight = undefined;
    }
  }
}

export function stopMessage(runId: string, reason: DurableRunStopReason): string {
  switch (reason.kind) {
    case "cancelled":
      return `Durable run ${runId} was cancelled while running.`;
    case "lease-lost":
      return `Durable run ${runId} lost lease ownership; this worker stopped running it.`;
    case "superseded":
      return `Durable run ${runId} is now ${reason.status}; this worker stopped running it.`;
    case "deadline":
      return `Durable run ${runId} exceeded its deadline of ${reason.maxDurationMs} ms.`;
  }
}
