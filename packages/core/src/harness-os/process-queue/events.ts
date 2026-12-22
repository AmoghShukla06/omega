/**
 * Durable event shapes for the work queue (`omega-work-queue-event/v0`).
 *
 * WHY an event log (Article XI): the queue's durable artifact is an append-only stream of these
 * events (JSONL by default, SQLite when configured) - one event per mutation, appended synchronously
 * BEFORE the in-memory table changes. Construction rehydrates by replaying the log, so a hard kill
 * between any two events reboots into exactly the last durably-recorded state and can never fabricate
 * a completion: `done` exists only if the `completed` event was fully written (a torn final JSONL line
 * is skipped on read, leaving the lease to expire and requeue).
 *
 * WHY each event carries the FULL post-event item snapshot: the settle decision (requeue vs
 * dead-letter vs permanent-fail) is made ONCE, at write time, and the replay reducer just
 * applies `item` last-write-wins per id. A delta log would re-derive decisions at replay and
 * silently diverge if the deciding code ever changed between boots - snapshot events make old
 * logs immune to version skew. Items are small JSON; the promotion ledger pays the same
 * per-line cost for the same reason.
 *
 * Event types name the CAUSE; the resulting state is read from `item.state`:
 *  - `enqueued`      a new item entered the table (dedup hits append NOTHING - they are reads).
 *  - `leased`        a lease was granted (`workerId` + `leaseId` recorded; feeds fairness).
 *  - `lease_renewed` the same live lease extended its visibility; no new attempt or fairness turn.
 *  - `completed`     the worker acked the effect - the only path to `state: "done"`.
 *  - `failed`        a worker-reported failure the item SURVIVES (requeued or permanent-fail).
 *  - `expired`       a lease passed its visibility deadline and the item was requeued.
 *  - `rescheduled`   budget pressure or worker defer pushed `notBefore` forward (never dropped).
 *  - `dead_lettered` retries exhausted (`attempts` exceeded `maxAttempts`); `state: "dead"`.
 */

import type { WorkQueueItem } from "./types.js";

/** Protocol tag stamped on every event line; a mismatched tag on replay = a foreign file. */
export const OMEGA_WORK_QUEUE_EVENT_PROTOCOL = "omega-work-queue-event/v0";

/** The typed event kinds the queue appends - the cause of the mutation, not the end state. */
export type WorkQueueEventType =
  | "enqueued"
  | "leased"
  | "lease_renewed"
  | "completed"
  | "failed"
  | "expired"
  | "rescheduled"
  | "dead_lettered";

/** One appended queue mutation. Ordering is carried by `seq`, never by `at`. */
export interface WorkQueueEvent {
  readonly protocol: typeof OMEGA_WORK_QUEUE_EVENT_PROTOCOL;
  /** Monotonic sequence within a stream. */
  readonly seq: number;
  readonly type: WorkQueueEventType;
  /** Epoch ms from the injected clock. Display/fairness input only; never sort by this. */
  readonly at: number;
  /** Shard stream. Older logs omit this and are treated as the default stream. */
  readonly streamId?: string;
  /** The mutated item's id (denormalized from `item.id` for cheap scanning). */
  readonly itemId: string;
  /** Full POST-event snapshot of the item; replay applies these last-write-wins per id. */
  readonly item: WorkQueueItem;
  /** Present on `leased`: which worker took the lease. */
  readonly workerId?: string;
  /** Present on lease-scoped events: the lease being granted or settled. */
  readonly leaseId?: string;
  /** Present on `failed`/`dead_lettered`/`expired`: the failure message. */
  readonly error?: string;
  /** Present on `rescheduled`/`expired`/`dead_lettered`: why (`budget_pressure`, `worker_deferred`, `requeued`, `canceled`, `lease_expired`, `retries_exhausted`). */
  readonly reason?: string;
}

/** A compact replacement for the prefix of a stream. Only retained work is copied into it. */
export interface WorkQueueCheckpointEvent {
  readonly protocol: typeof OMEGA_WORK_QUEUE_EVENT_PROTOCOL;
  readonly seq: number;
  readonly type: "checkpoint";
  readonly at: number;
  readonly streamId?: string;
  readonly items: readonly WorkQueueItem[];
  /** Recent lease tokens needed to distinguish stale from unknown after compaction. */
  readonly recentLeaseIds?: readonly string[];
  /** Scheduler state retained so a restart after compaction makes the same choice. */
  readonly fairness?: readonly { readonly tenant: string; readonly count: number; readonly lastServedAt: number }[];
}

/** What a log holds: mutations, and the checkpoints that replace settled history. */
export type WorkQueueLogEvent = WorkQueueEvent | WorkQueueCheckpointEvent;

/**
 * Structural guard used on rehydration. Torn (unparseable) lines are already skipped by
 * `readJsonlSync`; a line that PARSES but is not one of our events means the file is corrupt
 * or foreign, and the queue must refuse to boot on it (fail-closed) rather than guess.
 */
export function isWorkQueueEvent(value: unknown): value is WorkQueueLogEvent {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const event = value as Partial<WorkQueueEvent> & Partial<WorkQueueCheckpointEvent>;
  if (
    event.protocol !== OMEGA_WORK_QUEUE_EVENT_PROTOCOL ||
    typeof event.seq !== "number" ||
    !Number.isInteger(event.seq) ||
    event.seq < 0 ||
    typeof event.type !== "string" ||
    typeof event.at !== "number" ||
    !Number.isFinite(event.at)
  ) {
    return false;
  }
  if (event.type === "checkpoint") {
    return Array.isArray(event.items) && event.items.every(isWorkQueueItemSnapshot);
  }
  return (
    typeof event.itemId === "string" &&
    typeof event.item === "object" &&
    event.item !== null &&
    isWorkQueueItemSnapshot(event.item)
  );
}

function isWorkQueueItemSnapshot(value: unknown): value is WorkQueueItem {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Partial<WorkQueueItem>;
  return (
    typeof item.id === "string" &&
    typeof item.idempotencyKey === "string" &&
    typeof item.kind === "string" &&
    typeof item.state === "string" &&
    typeof item.attempts === "number" &&
    typeof item.maxAttempts === "number" &&
    typeof item.enqueueAt === "number"
  );
}
