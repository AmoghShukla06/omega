import { createHash } from "node:crypto";
import {
  type OmegaDurableTaskJournalRecord,
  type OmegaDurableTaskJournalRollbackRefs,
  type OmegaDurableTaskJournalStore,
  type OmegaDurableTaskStepKind
} from "./durable-task-journal-store.js";
import { claimOmegaDurableTaskStep } from "./durable-task-claim.js";
import { nowIso } from "./id.js"; import { assertOmegaDurableTaskEntryOfTenancy, assertOmegaDurableTaskEpochOneTenancy, omegaDurableTaskEntryMetadata, omegaDurableTaskTenancyFilter, omegaDurableTaskTenancyIds } from "./durable-task-epoch-tenancy.js";
import { DurableRunPausedError, durableRunPauseRequested } from "./runs-pause.js";
import type { ContextLease } from "./agent-communication.js";
import {
  MemorySnapshotOrgRehomeError,
  applyMemoryConsolidationReceipt,
  createMemoryConsolidationPlanForRecordWrite,
  createMemoryConsolidationReceipt,
  createMemorySnapshotBundle,
  createMemoryVersionSnapshot,
  evaluateSharedMemoryLease,
  memoryConsolidationApplyRehearsalToJson,
  memoryConsolidationApplyResultToJson,
  memoryConsolidationPlanToJson,
  memoryConsolidationReceiptToJson,
  rehearseMemoryConsolidationApply,
  sharedMemoryLeaseReviewToJson,
  type MemoryConsolidationReceiptStore,
  type MemoryConnector,
  type MemorySnapshotBundle,
  type SharedMemoryLeasePolicy,
  type SharedMemoryLeaseReview
} from "@omega/memory/stores";
import type { JsonObject, JsonValue, MemoryRecord } from "./types.js";

/**
 * First executable `omega-durable-task/v0` slice.
 *
 * This intentionally starts with the core durable-execution contract: run a
 * deterministic sequence of step handlers, journal every step by idempotency key,
 * replay previously-succeeded activities/memory writes without re-firing their
 * side effects, route `memory_write` through lease checks + rollback snapshots,
 * and emit one deterministic epoch receipt.
 */
export const OMEGA_DURABLE_TASK_EPOCH_PROTOCOL = "omega-durable-task-epoch/v0" as const;
export const OMEGA_DURABLE_TASK_STEP_PROTOCOL = "omega-durable-task-step/v0" as const;
export const OMEGA_DURABLE_TASK_COMPENSATION_PROTOCOL = "omega-durable-task-compensation/v0" as const;
export const OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL = "omega-durable-task-memory-write/v0" as const;
export const OMEGA_DURABLE_TASK_MEMORY_ROLLBACK_PROTOCOL = "omega-durable-task-memory-rollback/v0" as const;
export const OMEGA_DURABLE_TASK_SCHEDULE_PROTOCOL = "omega-durable-task-schedule/v0" as const;
export const OMEGA_DURABLE_TASK_SCHEDULE_RUN_PROTOCOL = "omega-durable-task-schedule-run/v0" as const;
export const OMEGA_DURABLE_TASK_RECOVERY_PLAN_PROTOCOL = "omega-durable-task-recovery-plan/v0" as const;
export const OMEGA_DURABLE_TASK_RECOVERY_EXECUTION_PROTOCOL = "omega-durable-task-recovery-execution/v0" as const;

/** Default: a started durable-task step idle longer than this is presumed orphaned. 5 minutes. */
export const OMEGA_DURABLE_TASK_RECOVERY_DEFAULT_STALE_AFTER_MS = 300_000;

export type OmegaDurableTaskEpochStatus = "succeeded" | "failed";
export type OmegaDurableTaskRecoveryDecision =
  | "start"
  | "resume"
  | "restart"
  | "needs_compensation"
  | "needs_review"
  | "terminal";
export type OmegaDurableTaskRecoveryStatus = "ready" | "degraded" | "blocked";
export type OmegaDurableTaskRecoveryActionKind =
  | "queue_epoch"
  | "request_compensation"
  | "request_review"
  | "mark_terminal";
export type OmegaDurableTaskScheduleCadence = "manual" | "interval" | "hourly" | "daily" | "weekly" | "release";
export type OmegaDurableTaskScheduleDueReason =
  | "forced"
  | "manual"
  | "release_event"
  | "never_run"
  | "interval_elapsed"
  | "not_due";

/** What a step handler is given when `runOmegaDurableTaskEpoch` calls it. */
export interface OmegaDurableTaskStepHandlerContext {
  /** The durable task the epoch belongs to. */
  readonly taskId: string;
  /** The epoch (one attempt at the task's step sequence) being run. */
  readonly epochId: string;
  /** This step's id. */
  readonly stepId: string;
  /** This step's kind: `activity` and `memory_write` replay once succeeded; `compute` always re-runs. */
  readonly stepKind: OmegaDurableTaskStepKind;
  /** 1-based position of the step in the epoch. */
  readonly sequence: number;
  /** The key the step is journaled under; use it to make an external side effect idempotent. */
  readonly idempotencyKey: string;
  /** The journal store the epoch writes to. */
  readonly journal: OmegaDurableTaskJournalStore;
  /** The step definition's `input`, when it has one. */
  readonly input?: JsonValue;
  /** Results of the steps that ran (or replayed) before this one in the epoch, by step id. */
  readonly priorResults: Readonly<Record<string, JsonValue>>;
  /** The epoch's timestamp: the pinned `at`, or the epoch start time (ISO-8601). */
  readonly at: string;
}

/** What a step handler returns. It is journaled as the step's succeeded record. */
export interface OmegaDurableTaskStepHandlerOutput {
  /** The step's result, journaled and passed to later steps in `priorResults`. */
  readonly result: JsonValue;
  /** References a compensator needs to undo this step later (snapshot or bundle ids). */
  readonly rollbackRefs?: OmegaDurableTaskJournalRollbackRefs;
  /** Free-form JSON merged into the journal record's metadata. */
  readonly metadata?: JsonObject;
}

export type OmegaDurableTaskStepHandler =
  (context: OmegaDurableTaskStepHandlerContext) =>
    Promise<OmegaDurableTaskStepHandlerOutput> | OmegaDurableTaskStepHandlerOutput;

/** One step of a durable-task epoch. Build a governed memory write with `createOmegaDurableTaskMemoryWriteStep`. */
export interface OmegaDurableTaskStepDefinition {
  /** Protocol tag (`omega-durable-task-step/v0`). Optional on input. */
  readonly protocol?: typeof OMEGA_DURABLE_TASK_STEP_PROTOCOL;
  /** Step id, unique within the epoch. Must be non-blank. */
  readonly stepId: string;
  /**
   * `activity` (a side effect: replayed from the journal once it succeeded), `compute` (pure: always
   * re-run and must return the same result) or `memory_write` (a governed memory write through
   * `memoryWrite`; replayed once it succeeded).
   */
  readonly stepKind: OmegaDurableTaskStepKind;
  /** Input recorded on the journal record and passed to the handler. */
  readonly input?: JsonValue;
  /**
   * Key the step is journaled under. Defaults to `omegaDurableTaskStepIdempotencyKey({ taskId, epochId, stepId,
   * tenancy })`, with a `memory_write` step's record tenancy or else the epoch's: one record per step and tenant.
   */
  readonly idempotencyKey?: string;
  /** The step's work. Required for `activity` and `compute` steps; a step without one fails. */
  readonly handler?: OmegaDurableTaskStepHandler;
  /** For a `memory_write` step: the memory, lease and record to write, with rollback support. */
  readonly memoryWrite?: OmegaDurableTaskMemoryWriteStepSpec;
  /** Free-form JSON recorded on the step's journal record (with its `sequence`; the runner owns `tenancy`). */
  readonly metadata?: JsonObject;
}

export interface OmegaDurableTaskMemoryRollbackBundleStore {
  save(bundle: MemorySnapshotBundle): Promise<MemorySnapshotBundle>;
  get(bundleId: string): Promise<MemorySnapshotBundle | undefined>;
}

// Every step's bundle is kept: a step can be compensated any time later, and dropping its bundle would make
// that undo fail. Record-scoped bundles hold at most the one record the step replaced, so they stay small.
export class InMemoryOmegaDurableTaskMemoryRollbackBundleStore implements OmegaDurableTaskMemoryRollbackBundleStore {
  private readonly bundles = new Map<string, MemorySnapshotBundle>();

  async save(bundle: MemorySnapshotBundle): Promise<MemorySnapshotBundle> {
    this.bundles.set(bundle.id, bundle);
    return bundle;
  }

  async get(bundleId: string): Promise<MemorySnapshotBundle | undefined> {
    return this.bundles.get(bundleId);
  }
}

export interface OmegaDurableTaskMemoryRecordInput extends Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> {}

/**
 * Routes a durable memory write through the consolidation receipt path (plan, approved receipt,
 * rehearsal, apply) instead of a direct `put`, so the write carries a consolidation receipt. Unlike
 * a direct rehearsal, the three `require*` switches here are off unless set to `true`.
 */
export interface OmegaDurableTaskMemoryWriteConsolidationOptions {
  /**
   * Set `false` to keep the options but write directly.
   *
   * @default true
   */
  readonly enabled?: boolean;
  /** Where the consolidation receipt is saved. When omitted, it is not saved. */
  readonly receiptStore?: MemoryConsolidationReceiptStore;
  /** Reviewer recorded on the plan, receipt and apply. Defaults to the actor agent, then the lease issuer. */
  readonly reviewerId?: string;
  /** Extra review evidence; the lease and the durable step are always added. */
  readonly reviewEvidenceRefs?: readonly string[];
  /** Eval evidence for the receipt and the rehearsal. */
  readonly evalEvidenceRefs?: readonly string[];
  /** Extra rehearsal evidence; the durable step's own rehearsal ref is always added. */
  readonly rehearsalEvidenceRefs?: readonly string[];
  /**
   * Hold the write until eval evidence is attached.
   *
   * @default false
   */
  readonly requireEvalEvidence?: boolean;
  /**
   * Require rehearsal evidence in the rehearsal step.
   *
   * @default false
   */
  readonly requireRehearsalEvidence?: boolean;
  /**
   * Require every receipt action to be rehearsed.
   *
   * @default false
   */
  readonly requireActionRehearsal?: boolean;
  /**
   * Allow the store to have changed since the write was planned, as long as the write's targets did not.
   *
   * @default false
   */
  readonly allowSourceSnapshotDrift?: boolean;
  /** Free-form JSON recorded on the plan, receipt, rehearsal and apply. */
  readonly metadata?: JsonObject;
}

/** What a `memory_write` step writes and under which lease. */
export interface OmegaDurableTaskMemoryWriteStepSpec {
  /** The memory store (a `MemoryConnector`: it must support snapshots for rollback). */
  readonly memory: MemoryConnector;
  /**
   * The context lease that authorizes the write. It is reviewed with `evaluateSharedMemoryLease`
   * (operation `write_back`) before anything is written; a failed review fails the step.
   */
  readonly lease: ContextLease;
  /** The agent writing. Checked against the lease holder and recorded as the write's actor. */
  readonly actorAgentId?: string;
  /** The record to write. Its metadata gains an `omegaDurableTask` block naming the task, epoch and step. */
  readonly record: OmegaDurableTaskMemoryRecordInput;
  /** Lease policy for the review. When omitted, every lease-policy default applies. */
  readonly leasePolicy?: SharedMemoryLeasePolicy;
  /**
   * Where the pre-write snapshot bundle is saved, so a compensator can restore it later. When
   * omitted, the bundle is only returned on the receipt.
   */
  readonly rollbackStore?: OmegaDurableTaskMemoryRollbackBundleStore;
  /** Route the write through the consolidation receipt path. When omitted, the write is a direct `put`. */
  readonly consolidation?: OmegaDurableTaskMemoryWriteConsolidationOptions;
  /** Free-form JSON recorded on the journal record and the write's actor. */
  readonly metadata?: JsonObject;
}

/** Input to `applyOmegaDurableTaskMemoryWriteStep`: the write spec plus where it is journaled. */
export interface ApplyOmegaDurableTaskMemoryWriteStepInput extends OmegaDurableTaskMemoryWriteStepSpec {
  /** The durable task's id. Must be non-blank. */
  readonly taskId: string;
  /** The epoch's id. Must be non-blank. */
  readonly epochId: string;
  /** The step's id. Must be non-blank. */
  readonly stepId: string;
  /** Where the step is journaled. A succeeded record under the same key replays instead of writing again. */
  readonly journal: OmegaDurableTaskJournalStore;
  /**
   * The step's position in its epoch, recorded on the journal record.
   *
   * @default 0
   */
  readonly sequence?: number;
  /** Journal key for the step. Defaults to `omegaDurableTaskStepIdempotencyKey({ taskId, epochId, stepId, tenancy })`, the record's tenancy. */
  readonly idempotencyKey?: string;
  /** Input recorded on the journal record. Defaults to a summary of the write (record, lease, actor). */
  readonly input?: JsonValue;
  /** The write's timestamp (ISO-8601). Defaults to now. */
  readonly at?: string;
  /**
   * How long this driver's claim on the step holds before another driver may take it over. A second driver that
   * finds a live claim does not write and gets a failed receipt.
   *
   * @default 600000
   */
  readonly claimLeaseMs?: number;
  /**
   * Take over a live claim on the step instead of being refused, once you know the driver that holds it is gone
   * (a recovery plan with `staleAfterMs: 0` lists the step in `unsafeStartedStepIds`). The write runs again. Of two
   * drivers that take over the same claim, one writes and the other gets a failed receipt.
   *
   * @default false
   */
  readonly takeOverClaim?: boolean;
}

export type OmegaDurableTaskMemoryWriteStatus = "succeeded" | "failed";

export interface OmegaDurableTaskMemoryWriteReceipt {
  readonly protocol: typeof OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL;
  readonly taskId: string;
  readonly epochId: string;
  readonly stepId: string;
  readonly idempotencyKey: string;
  readonly at: string;
  readonly status: OmegaDurableTaskMemoryWriteStatus;
  readonly replayed: boolean;
  readonly fingerprint: string;
  readonly journalRecordId?: string;
  readonly result?: JsonObject;
  readonly error?: string;
  readonly memoryRecord?: MemoryRecord;
  readonly leaseReview?: SharedMemoryLeaseReview;
  readonly rollbackRefs?: OmegaDurableTaskJournalRollbackRefs;
  readonly rollbackBundle?: MemorySnapshotBundle;
  readonly summary: string;
  readonly metadata?: JsonObject;
}

/** Input to `createOmegaDurableTaskMemoryWriteStep`: the write spec plus the step's identity. */
export interface CreateOmegaDurableTaskMemoryWriteStepInput extends OmegaDurableTaskMemoryWriteStepSpec {
  /** Step id, unique within the epoch. Must be non-blank. */
  readonly stepId: string;
  /** Journal key for the step. Defaults to `omegaDurableTaskStepIdempotencyKey({ taskId, epochId, stepId, tenancy })`, the record's tenancy. */
  readonly idempotencyKey?: string;
  /** Input recorded on the journal record. Defaults to a summary of the write (record, lease, actor). */
  readonly input?: JsonValue;
}

/** Input to `createOmegaDurableTaskMemoryWriteCompensator`, which undoes `memory_write` steps. */
export interface CreateOmegaDurableTaskMemoryWriteCompensatorInput {
  /** The store to restore the pre-write snapshot into. */
  readonly memory: MemoryConnector;
  /** Where the pre-write bundles were saved. Looked up first. */
  readonly rollbackStore?: OmegaDurableTaskMemoryRollbackBundleStore;
  /** Pre-write bundles held by the caller, as a map by bundle id or a list. Used when the store has none. */
  readonly rollbackBundles?: ReadonlyMap<string, MemorySnapshotBundle> | readonly MemorySnapshotBundle[];
  /** The agent performing the restore, recorded as its actor. */
  readonly actorAgentId?: string;
  /** Free-form JSON recorded on the restore. */
  readonly metadata?: JsonObject;
}

/** Input to `runOmegaDurableTaskEpoch`. */
export interface RunOmegaDurableTaskEpochInput extends OmegaDurableTaskEpochTenancyInput {
  /** The durable task's id. Must be non-blank. */
  readonly taskId: string;
  /** The epoch's id; re-running the same epoch id replays its succeeded steps. Must be non-blank. */
  readonly epochId: string;
  /** The steps, run in order until one fails. */
  readonly steps: readonly OmegaDurableTaskStepDefinition[];
  /** Where every step is journaled (in memory, a file or SQLite). */
  readonly journal: OmegaDurableTaskJournalStore;
  /**
   * Pins one timestamp for the whole epoch: every journal save, the handler context `at`, and the receipt
   * `at` (deterministic tests). When omitted, the receipt and handler context carry the epoch start time,
   * each handler step's journal saves (started, succeeded, failed) are stamped with the wall clock at that
   * save, and a memory_write step takes one stamp when it begins, so recovery measures a started step's
   * idle time from when that step began.
   */
  readonly at?: string;
  /** Free-form JSON recorded on the epoch receipt. */
  readonly metadata?: JsonObject;
  /**
   * How long this driver's claim on an activity or `memory_write` step holds. A second driver that reaches a step
   * inside a live claim does not run it and gets a failed step receipt; after the lease the step can be taken over.
   * Set it above the longest step.
   *
   * @default 600000
   */
  readonly claimLeaseMs?: number;
  /**
   * Ids of activity or `memory_write` steps whose live claim this driver takes over instead of being refused. Pass
   * them only once you know the driver that holds the claim is gone, for example a recovery plan's
   * `unsafeStartedStepIds` after review: the step runs again with the same idempotency key. Of two drivers that take
   * over the same claim, one runs the step and the other gets a failed step receipt.
   */
  readonly takeOverStepIds?: readonly string[];
}

/** Input to `replayOmegaDurableTaskEpoch`. */
export interface ReplayOmegaDurableTaskEpochInput extends OmegaDurableTaskEpochTenancyInput {
  /** The durable task's id. Must be non-blank. */
  readonly taskId: string;
  /** The epoch to rebuild from the journal. Must be non-blank. */
  readonly epochId: string;
  /** The journal the epoch was written to. */
  readonly journal: OmegaDurableTaskJournalStore;
  /** Step ids the epoch should contain; each with no journal record is reported as a failed step. */
  readonly expectedStepIds?: readonly string[];
  /** The receipt's timestamp (ISO-8601). Defaults to now. */
  readonly at?: string;
  /** Free-form JSON recorded on the receipt. */
  readonly metadata?: JsonObject;
}

/** When a durable task should run next: a cadence plus when it last ran. */
export interface OmegaDurableTaskSchedule {
  /** Protocol tag (`omega-durable-task-schedule/v0`). Optional on input. */
  readonly protocol?: typeof OMEGA_DURABLE_TASK_SCHEDULE_PROTOCOL;
  /** Schedule id. The planner defaults it to `<taskId>-schedule` when blank. */
  readonly scheduleId: string;
  /** The task the schedule runs. Must be non-blank. */
  readonly taskId: string;
  /**
   * `manual` and `release` are never due on their own (only when forced); `interval` needs
   * `intervalMs`; `hourly`, `daily` and `weekly` use a fixed interval unless `intervalMs` overrides it.
   */
  readonly cadence: OmegaDurableTaskScheduleCadence;
  /** Interval in milliseconds. Must be positive. Required for the `interval` cadence. */
  readonly intervalMs?: number;
  /** When the task last ran (ISO-8601). When omitted, an interval cadence is due as `never_run`. */
  readonly lastRunAt?: string;
  /** Id of the last epoch run, carried onto the plan. */
  readonly lastEpochId?: string;
  /** Prefix of the next epoch id (`<prefix>-<compact UTC timestamp>`). Defaults to the task id. */
  readonly epochPrefix?: string;
  /** Step ids the next epoch should contain, carried onto the plan for replay checks. */
  readonly expectedStepIds?: readonly string[];
  /** Free-form JSON carried onto the plan. */
  readonly metadata?: JsonObject;
}

/**
 * Input to `planOmegaDurableTaskSchedule`: a `schedule`, or its fields given directly. A field given
 * here overrides the same field of `schedule`.
 */
export interface PlanOmegaDurableTaskScheduleInput {
  /** The schedule to plan. */
  readonly schedule?: OmegaDurableTaskSchedule;
  /** Overrides `schedule.scheduleId`. */
  readonly scheduleId?: string;
  /** Overrides `schedule.taskId`. A task id is required from one or the other. */
  readonly taskId?: string;
  /** Overrides `schedule.cadence`. With neither, the cadence is `manual`. */
  readonly cadence?: OmegaDurableTaskScheduleCadence;
  /** Overrides `schedule.intervalMs`. */
  readonly intervalMs?: number;
  /** Overrides `schedule.lastRunAt`. */
  readonly lastRunAt?: string;
  /** Overrides `schedule.lastEpochId`. */
  readonly lastEpochId?: string;
  /** The instant to plan at (ISO-8601). Defaults to now. */
  readonly now?: string;
  /**
   * When `true`, the plan is due (reason `forced`) whatever the cadence says.
   *
   * @default false
   */
  readonly force?: boolean;
  /** Overrides `schedule.epochPrefix`. */
  readonly epochPrefix?: string;
  /** Overrides `schedule.expectedStepIds`. */
  readonly expectedStepIds?: readonly string[];
  /** Merged over `schedule.metadata` and carried onto the plan. */
  readonly metadata?: JsonObject;
}

/** Whether a schedule is due at `now`, and why: what `omegaDurableTaskScheduleDueState` returns. */
export interface OmegaDurableTaskScheduleDueState {
  /** `true` when the schedule should run now. */
  readonly due: boolean;
  /** Why: `forced`, `never_run` or `interval_elapsed` when due; `manual`, `release_event` or `not_due` when not. */
  readonly reason: OmegaDurableTaskScheduleDueReason;
  /** The instant the state was computed for (ISO-8601). */
  readonly now: string;
  /** The schedule's last run, when it has one. */
  readonly lastRunAt?: string;
  /** When an interval schedule is next due: `lastRunAt` plus the interval, or `now` for a schedule that never ran. */
  readonly nextRunAt?: string;
  /** Milliseconds since `lastRunAt`. Present for an interval schedule that has run before and is not forced. */
  readonly elapsedMs?: number;
  /** The interval in milliseconds, from the schedule's `intervalMs` or its cadence. Absent for a `manual` or `release` schedule that is not forced. */
  readonly intervalMs?: number;
}

export interface OmegaDurableTaskSchedulePlan {
  readonly protocol: typeof OMEGA_DURABLE_TASK_SCHEDULE_PROTOCOL;
  readonly planId: string;
  readonly fingerprint: string;
  readonly scheduleId: string;
  readonly taskId: string;
  readonly cadence: OmegaDurableTaskScheduleCadence;
  readonly generatedAt: string;
  readonly due: boolean;
  readonly dueReason: OmegaDurableTaskScheduleDueReason;
  readonly dueState: OmegaDurableTaskScheduleDueState;
  readonly nextEpochId: string;
  readonly lastEpochId?: string;
  readonly expectedStepIds: readonly string[];
  readonly reasons: readonly string[];
  readonly metadata?: JsonObject;
}

/** Where `runDueOmegaDurableTaskSchedules` sends each due plan. */
export interface OmegaDurableTaskDueRunQueuePort {
  /**
   * Queue one due plan. Return `true` when it was queued now, `false` when the same
   * `scheduleRunKey` was already queued (so a re-drain does not queue it twice).
   */
  queueDueTask(plan: OmegaDurableTaskSchedulePlan, context: OmegaDurableTaskDueRunQueueContext): Promise<boolean>;
}

/** Context passed with each due plan. */
export interface OmegaDurableTaskDueRunQueueContext {
  /** `<scheduleId>::<taskId>::<nextEpochId>`: the same due run always has the same key. */
  readonly scheduleRunKey: string;
}

/** Input to `runDueOmegaDurableTaskSchedules`, which plans every schedule and queues the due ones. */
export interface RunDueOmegaDurableTaskSchedulesInput {
  /** The schedules to check. */
  readonly schedules: readonly OmegaDurableTaskSchedule[];
  /** Where due plans are queued. */
  readonly queue: OmegaDurableTaskDueRunQueuePort;
  /** The instant to plan at (ISO-8601). Defaults to now. */
  readonly now?: string;
  /**
   * When `true`, every schedule is due.
   *
   * @default false
   */
  readonly force?: boolean;
  /** Most due plans to queue in this drain; the rest are skipped with a reason. When omitted, no limit. */
  readonly limit?: number;
  /** Free-form JSON added to every plan and recorded on the receipt. */
  readonly metadata?: JsonObject;
}

/** One schedule's outcome in a `runDueOmegaDurableTaskSchedules` drain. */
export interface OmegaDurableTaskDueRunRecord {
  /** The schedule. */
  readonly scheduleId: string;
  /** The durable task it runs. */
  readonly taskId: string;
  /** The plan made for it in this drain. */
  readonly planId: string;
  /** The plan's content fingerprint. */
  readonly planFingerprint: string;
  /** `<scheduleId>::<taskId>::<nextEpochId>`, the key the queue port uses to refuse a duplicate. */
  readonly scheduleRunKey: string;
  /** Whether the schedule was due. */
  readonly due: boolean;
  /** Why it was or was not due. */
  readonly dueReason: OmegaDurableTaskScheduleDueReason;
  /** `true` when this drain queued it. */
  readonly queued: boolean;
  /** `true` when it was due but the queue port already had this `scheduleRunKey`. */
  readonly alreadyQueued: boolean;
  /** The epoch id the run is for. */
  readonly nextEpochId: string;
  /** The plan's reasons, or why a due schedule was skipped (the drain `limit` was reached). */
  readonly reasons: readonly string[];
}

/** The totals of a `runDueOmegaDurableTaskSchedules` drain. */
export interface OmegaDurableTaskDueRunCounts {
  /** Schedules checked. */
  readonly schedules: number;
  /** Schedules that were due. */
  readonly due: number;
  /** Schedules not queued: not due, or due past the drain `limit`. */
  readonly skipped: number;
  /** Due schedules queued in this drain. */
  readonly queued: number;
  /** Due schedules the queue port had already queued. */
  readonly alreadyQueued: number;
}

export interface OmegaDurableTaskDueRunReceipt {
  readonly protocol: typeof OMEGA_DURABLE_TASK_SCHEDULE_RUN_PROTOCOL;
  readonly receiptId: string;
  readonly fingerprint: string;
  readonly at: string;
  readonly counts: OmegaDurableTaskDueRunCounts;
  readonly records: readonly OmegaDurableTaskDueRunRecord[];
  readonly reasons: readonly string[];
  readonly metadata?: JsonObject;
}

/** Input to `createOmegaDurableTaskRecoveryPlan`: an epoch's journal records to decide recovery from. */
export interface CreateOmegaDurableTaskRecoveryPlanInput {
  /** The durable task's id. Must be non-blank. */
  readonly taskId: string;
  /** The epoch to plan recovery for. Must be non-blank. */
  readonly epochId: string;
  /** Journal records; records for other tasks or epochs are ignored. */
  readonly records: readonly OmegaDurableTaskJournalRecord[];
  /**
   * The epoch's full step list, in order. With it, the plan names the next step to run and the
   * pending ones; without it, an epoch with no failed or started record is `terminal`.
   */
  readonly expectedStepIds?: readonly string[];
  /** The planning instant (ISO-8601), used to measure how long a started step has been idle. Defaults to now. */
  readonly at?: string;
  /**
   * How long a `started` step may be idle before it counts as stale (orphaned). A stale `compute`
   * step can be restarted; a stale `activity` or `memory_write` step needs review, since re-firing
   * it could repeat its side effect (`OMEGA_DURABLE_TASK_RECOVERY_DEFAULT_STALE_AFTER_MS`).
   *
   * @default 300000
   */
  readonly staleAfterMs?: number;
  /** Plan id. Defaults to `dtrp-` plus a hash of the plan without its clock, so re-planning an unchanged journal gives the same id. */
  readonly planId?: string;
  /** Free-form JSON recorded on the plan. */
  readonly metadata?: JsonObject;
}

/** Input to `planOmegaDurableTaskRecovery`: the same as the create input, reading the records from a journal. */
export interface PlanOmegaDurableTaskRecoveryInput extends Omit<CreateOmegaDurableTaskRecoveryPlanInput, "records">, OmegaDurableTaskEpochTenancyInput {
  /** The journal to read the epoch's records from. */
  readonly journal: OmegaDurableTaskJournalStore;
}

export interface OmegaDurableTaskRecoveryStepState {
  readonly stepId: string;
  readonly stepKind: OmegaDurableTaskStepKind;
  readonly idempotencyKey: string;
  readonly status: OmegaDurableTaskJournalRecord["status"];
  readonly sequence: number;
  readonly idleMs: number;
  readonly stale: boolean;
  readonly replayable: boolean;
  readonly rollbackBacked: boolean;
  readonly journalRecordId: string;
  readonly updatedAt: string;
}

export interface OmegaDurableTaskRecoveryCounts {
  readonly totalRecords: number;
  readonly started: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly compensated: number;
  readonly staleStarted: number;
  readonly unsafeStarted: number;
  readonly rollbackBacked: number;
}

export interface OmegaDurableTaskRecoveryPlan {
  readonly protocol: typeof OMEGA_DURABLE_TASK_RECOVERY_PLAN_PROTOCOL;
  /**
   * The caller's `planId`, else `dtrp-` + a hash of the plan WITHOUT the planning clock (`at` and each
   * step's `idleMs`), so re-planning an unchanged journal yields the same planId and the same recovery
   * action key. It changes when the journal, the options, or the decision (e.g. a step turning stale) do.
   */
  readonly planId: string;
  /** Hash of the whole plan body, including each step's `idleMs` (so it differs between planning times). */
  readonly fingerprint: string;
  readonly taskId: string;
  readonly epochId: string;
  readonly at: string;
  readonly staleAfterMs: number;
  readonly decision: OmegaDurableTaskRecoveryDecision;
  readonly recoveryStatus: OmegaDurableTaskRecoveryStatus;
  readonly nextStepId?: string;
  readonly resumeFromSequence?: number;
  readonly expectedStepIds: readonly string[];
  readonly completedStepIds: readonly string[];
  readonly pendingStepIds: readonly string[];
  readonly replayableStepIds: readonly string[];
  readonly startedStepIds: readonly string[];
  readonly staleStartedStepIds: readonly string[];
  readonly unsafeStartedStepIds: readonly string[];
  readonly failedStepIds: readonly string[];
  readonly rollbackStepIds: readonly string[];
  readonly compensatedStepIds: readonly string[];
  readonly counts: OmegaDurableTaskRecoveryCounts;
  readonly steps: readonly OmegaDurableTaskRecoveryStepState[];
  readonly reasons: readonly string[];
  readonly metadata?: JsonObject;
}

export interface OmegaDurableTaskRecoveryAction {
  readonly taskId: string;
  readonly epochId: string;
  readonly planId: string;
  readonly planFingerprint: string;
  readonly action: OmegaDurableTaskRecoveryActionKind;
  readonly decision: OmegaDurableTaskRecoveryDecision;
  readonly recoveryStatus: OmegaDurableTaskRecoveryStatus;
  readonly at: string;
  readonly nextStepId?: string;
  readonly resumeFromSequence?: number;
  readonly pendingStepIds: readonly string[];
  readonly rollbackStepIds: readonly string[];
  readonly failedStepIds: readonly string[];
  readonly unsafeStartedStepIds: readonly string[];
  readonly reasons: readonly string[];
  readonly metadata?: JsonObject;
}

/** Where `applyOmegaDurableTaskRecoveryPlan` records the recovery action (a queue, a ticket system, a store). */
export interface OmegaDurableTaskRecoveryActionPort {
  /**
   * Record one action. Return `true` when it was applied now, `false` when an action with the same
   * key (`omegaDurableTaskRecoveryActionKey`) was already applied.
   */
  applyRecoveryAction(action: OmegaDurableTaskRecoveryAction): Promise<boolean>;
}

export class InMemoryOmegaDurableTaskRecoveryActionStore implements OmegaDurableTaskRecoveryActionPort {
  private readonly keys = new Set<string>();
  private readonly actions: OmegaDurableTaskRecoveryAction[] = [];

  constructor(actions: readonly OmegaDurableTaskRecoveryAction[] = []) {
    for (const action of actions) {
      const normalized = normalizeOmegaDurableTaskRecoveryAction(action);
      const key = omegaDurableTaskRecoveryActionKey(normalized);
      if (this.keys.has(key)) {
        continue;
      }
      this.keys.add(key);
      this.actions.push(normalized);
    }
  }

  async applyRecoveryAction(action: OmegaDurableTaskRecoveryAction): Promise<boolean> {
    const normalized = normalizeOmegaDurableTaskRecoveryAction(action);
    const key = omegaDurableTaskRecoveryActionKey(normalized);
    if (this.keys.has(key)) {
      return false;
    }
    this.keys.add(key);
    this.actions.push(normalized);
    return true;
  }

  async listActions(): Promise<readonly OmegaDurableTaskRecoveryAction[]> {
    return [...this.actions];
  }
}

export interface OmegaDurableTaskRecoveryExecutionCounts {
  readonly queuedEpochs: number;
  readonly compensationRequests: number;
  readonly reviewRequests: number;
  readonly terminalMarks: number;
  readonly actionsApplied: number;
  readonly alreadyApplied: number;
}

export interface OmegaDurableTaskRecoveryExecution {
  readonly protocol: typeof OMEGA_DURABLE_TASK_RECOVERY_EXECUTION_PROTOCOL;
  readonly executionId: string;
  readonly fingerprint: string;
  readonly at: string;
  readonly taskId: string;
  readonly epochId: string;
  readonly planId: string;
  readonly planFingerprint: string;
  readonly action: OmegaDurableTaskRecoveryActionKind;
  readonly decision: OmegaDurableTaskRecoveryDecision;
  readonly applied: boolean;
  readonly actionKey: string;
  readonly counts: OmegaDurableTaskRecoveryExecutionCounts;
  readonly reasons: readonly string[];
  readonly metadata?: JsonObject;
}

/** Input to `applyOmegaDurableTaskRecoveryPlan`. */
export interface ApplyOmegaDurableTaskRecoveryPlanInput {
  /**
   * The plan to act on. Its decision picks the action: `start`, `resume` and `restart` queue an
   * epoch; `needs_compensation` requests compensation; `needs_review` requests review; `terminal`
   * marks the epoch terminal.
   */
  readonly plan: OmegaDurableTaskRecoveryPlan;
  /** Where the action is recorded. */
  readonly actions: OmegaDurableTaskRecoveryActionPort;
  /** The execution's timestamp (ISO-8601). Defaults to the plan's `at`. */
  readonly at?: string;
  /** Execution id. Defaults to `dtre-` plus a hash of the execution. */
  readonly executionId?: string;
  /** Free-form JSON recorded on the action and the execution. */
  readonly metadata?: JsonObject;
}

export interface OmegaDurableTaskEpochStepReceipt {
  readonly protocol: typeof OMEGA_DURABLE_TASK_STEP_PROTOCOL;
  readonly stepId: string;
  readonly stepKind: OmegaDurableTaskStepKind;
  readonly sequence: number;
  readonly idempotencyKey: string;
  readonly status: "succeeded" | "failed";
  readonly replayed: boolean;
  readonly journalRecordId?: string;
  readonly result?: JsonValue;
  readonly error?: string;
  readonly rollbackRefs?: OmegaDurableTaskJournalRollbackRefs;
  readonly metadata?: JsonObject;
}

export interface OmegaDurableTaskEpochCounts {
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly replayed: number;
  readonly journaled: number;
}

export interface OmegaDurableTaskEpochReceipt {
  readonly protocol: typeof OMEGA_DURABLE_TASK_EPOCH_PROTOCOL;
  readonly taskId: string;
  readonly epochId: string;
  readonly at: string;
  readonly status: OmegaDurableTaskEpochStatus;
  readonly fingerprint: string;
  readonly counts: OmegaDurableTaskEpochCounts;
  readonly steps: readonly OmegaDurableTaskEpochStepReceipt[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface OmegaDurableTaskCompensationRecord {
  readonly stepId: string;
  readonly stepKind: OmegaDurableTaskStepKind;
  readonly idempotencyKey: string;
  readonly journalRecordId: string;
  readonly rollbackRefs: OmegaDurableTaskJournalRollbackRefs;
  readonly result?: JsonValue;
}

export type OmegaDurableTaskCompensator =
  (record: OmegaDurableTaskCompensationRecord) => Promise<JsonValue | undefined> | JsonValue | undefined;

/** Input to `compensateOmegaDurableTaskEpoch`. */
export interface CompensateOmegaDurableTaskEpochInput extends OmegaDurableTaskEpochTenancyInput {
  /** The durable task's id. Must be non-blank. */
  readonly taskId: string;
  /** The epoch to compensate. Must be non-blank. */
  readonly epochId: string;
  /** The journal the epoch was written to; each compensated step is re-saved as `compensated`. */
  readonly journal: OmegaDurableTaskJournalStore;
  /**
   * Undoes one step, given its journal record and rollback refs; what it returns is recorded as the
   * compensation result. A throw stops the compensation and rejects.
   */
  readonly compensate: OmegaDurableTaskCompensator;
  /** The compensation timestamp (ISO-8601). Defaults to now. */
  readonly at?: string;
  /** Free-form JSON recorded on the receipt. */
  readonly metadata?: JsonObject;
}

export interface OmegaDurableTaskCompensationStepReceipt {
  readonly stepId: string;
  readonly stepKind: OmegaDurableTaskStepKind;
  readonly idempotencyKey: string;
  readonly journalRecordId: string;
  readonly rollbackRefs: OmegaDurableTaskJournalRollbackRefs;
  readonly compensationResult?: JsonValue;
}

export interface OmegaDurableTaskCompensationReceipt {
  readonly protocol: typeof OMEGA_DURABLE_TASK_COMPENSATION_PROTOCOL;
  readonly taskId: string;
  readonly epochId: string;
  readonly at: string;
  readonly fingerprint: string;
  readonly compensated: number;
  readonly steps: readonly OmegaDurableTaskCompensationStepReceipt[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

/**
 * Run an epoch's steps in order, journaling each by idempotency key; stops at the first failed step.
 * Re-running the same epoch replays activity and memory_write steps that already succeeded. Compute steps
 * always re-run and must return the same result: a different result makes the re-run reject with the
 * journal's own "transition conflict … cannot replace succeeded with succeeded" error, and a compute
 * handler that throws on the re-run of an already-succeeded step rejects with that handler's error.
 * Run inside a runtime call the durable-run controller makes, the epoch checks before each step that would run (not
 * one replayed from the journal) whether `DurableRunController.pause` was called for that claim, and if so
 * stops with `DurableRunPausedError` so the controller parks the run `paused`; no option is needed.
 */
export async function runOmegaDurableTaskEpoch(
  input: RunOmegaDurableTaskEpochInput
): Promise<OmegaDurableTaskEpochReceipt> {
  const taskId = requiredText(input.taskId, "taskId");
  const epochId = requiredText(input.epochId, "epochId");
  const pinnedAt = optionalText(input.at);
  const at = pinnedAt ?? nowIso();
  // Journal timestamps: a caller-pinned `at` stamps every save (deterministic tests); otherwise each save
  // takes the wall clock at that moment, so a started record's updatedAt says when THAT step began and
  // recovery's idle/stale check does not charge it for the steps that ran before it.
  const journalAt = (): string => pinnedAt ?? nowIso();
  const priorResults: Record<string, JsonValue> = {};
  const receipts: OmegaDurableTaskEpochStepReceipt[] = [];
  const takeOverIds = ownField(input, "takeOverStepIds");
  const takeOverStepIds: readonly unknown[] = Array.isArray(takeOverIds) ? takeOverIds : [];

  for (let index = 0; index < input.steps.length; index += 1) {
    const step = input.steps[index]!;
    const sequence = index + 1;
    const stepId = requiredText(step.stepId, "stepId");
    const stepKind = step.stepKind;
    const idempotencyKey = optionalText(step.idempotencyKey) ?? await omegaDurableTaskEpochStepKey(input, step, { taskId, epochId, stepId });
    const existing = assertOmegaDurableTaskEntryOfTenancy(taskId, epochId, stepId, idempotencyKey, await input.journal.get(idempotencyKey), { metadata: omegaDurableTaskEntryMetadata(step.metadata, epochTenancyField(input)), ...(stepKind === "memory_write" && step.memoryWrite !== undefined ? { record: omegaDurableTaskRecordStepTenancy(step.memoryWrite.record) } : {}) });
    const baseMetadata = cleanObject<JsonObject>({
      sequence,
      ...omegaDurableTaskEntryMetadata(step.metadata, epochTenancyField(input)) // the runner owns metadata.tenancy: the epoch's
    });

    if (existing?.status === "succeeded" && (stepKind === "activity" || stepKind === "memory_write")) {
      const replayed = stepReceiptFromJournal(existing, sequence, true);
      receipts.push(replayed);
      if (replayed.result !== undefined) {
        priorResults[stepId] = replayed.result;
      }
      continue;
    }

    // A step boundary: a pause requested for the claimed durable run this epoch runs under stops it here,
    // after the steps before it finished and were journaled, before this one starts (see runs-pause.ts).
    if (await durableRunPauseRequested()) {
      throw new DurableRunPausedError(receipts.map((receipt) => receipt.stepId), stepId);
    }

    if (stepKind === "memory_write" && step.memoryWrite !== undefined) {
      const memoryWriteReceipt = await applyOmegaDurableTaskMemoryWriteStep({
        ...step.memoryWrite,
        ...(input.claimLeaseMs !== undefined ? { claimLeaseMs: input.claimLeaseMs } : {}),
        ...(takeOverStepIds.includes(stepId) ? { takeOverClaim: true } : {}),
        taskId,
        epochId,
        stepId,
        journal: input.journal,
        sequence,
        idempotencyKey,
        ...(step.input !== undefined ? { input: step.input } : {}),
        at: journalAt(),
        metadata: cleanObject<JsonObject>({
          ...baseMetadata,
          ...omegaDurableTaskEntryMetadata(step.memoryWrite.metadata, epochTenancyField(input))
        })
      });
      const saved = assertOmegaDurableTaskEntryOfTenancy(taskId, epochId, stepId, idempotencyKey, await input.journal.get(idempotencyKey), { metadata: omegaDurableTaskEntryMetadata(step.metadata, epochTenancyField(input)), record: omegaDurableTaskRecordStepTenancy(step.memoryWrite.record) }); // the re-read checks the tenancy as :879 does (KI829-2)
      receipts.push(saved !== undefined && saved.status !== "started"
        ? stepReceiptFromJournal(saved, sequence, memoryWriteReceipt.replayed)
        : cleanObject<OmegaDurableTaskEpochStepReceipt>({
          protocol: OMEGA_DURABLE_TASK_STEP_PROTOCOL,
          stepId,
          stepKind,
          sequence,
          idempotencyKey,
          status: memoryWriteReceipt.status,
          replayed: memoryWriteReceipt.replayed,
          result: memoryWriteReceipt.result,
          error: memoryWriteReceipt.error,
          rollbackRefs: memoryWriteReceipt.rollbackRefs,
          metadata: memoryWriteReceipt.metadata
        }));
      if (memoryWriteReceipt.status === "failed") {
        break;
      }
      if (memoryWriteReceipt.result !== undefined) {
        priorResults[stepId] = memoryWriteReceipt.result;
      }
      continue;
    }

    if (existing?.status !== "succeeded") {
      const startedAt = journalAt();
      if (stepKind === "compute") {
        await input.journal.save({
          taskId,
          epochId,
          stepId,
          idempotencyKey,
          stepKind,
          status: "started",
          ...(step.input !== undefined ? { input: step.input } : {}),
          metadata: baseMetadata,
          createdAt: startedAt,
          updatedAt: startedAt
        });
      } else {
        const claim = await claimOmegaDurableTaskStep({
          journal: input.journal,
          existing,
          taskId,
          epochId,
          stepId,
          idempotencyKey,
          stepKind,
          ...(step.input !== undefined ? { input: step.input } : {}),
          metadata: baseMetadata,
          at: startedAt,
          ...(input.claimLeaseMs !== undefined ? { leaseMs: input.claimLeaseMs } : {}),
          ...(takeOverStepIds.includes(stepId) ? { takeOver: true } : {})
        });
        if (!claim.claimed) {
          receipts.push(cleanObject<OmegaDurableTaskEpochStepReceipt>({
            protocol: OMEGA_DURABLE_TASK_STEP_PROTOCOL,
            stepId,
            stepKind,
            sequence,
            idempotencyKey,
            status: "failed",
            replayed: false,
            error: claim.error,
            metadata: baseMetadata
          }));
          break;
        }
      }
    }

    try {
      if (step.handler === undefined) {
        throw new Error(`Durable task step ${stepId} does not define a handler.`);
      }
      const output = await step.handler({
        taskId,
        epochId,
        stepId,
        stepKind,
        sequence,
        idempotencyKey,
        journal: input.journal,
        ...(step.input !== undefined ? { input: step.input } : {}),
        priorResults,
        at
      });
      const saved = await input.journal.save({
        taskId,
        epochId,
        stepId,
        idempotencyKey,
        stepKind,
        status: "succeeded",
        ...(step.input !== undefined ? { input: step.input } : {}),
        result: output.result,
        ...(output.rollbackRefs !== undefined ? { rollbackRefs: output.rollbackRefs } : {}),
        metadata: cleanObject<JsonObject>({
          ...baseMetadata,
          ...omegaDurableTaskEntryMetadata(output.metadata, epochTenancyField(input))
        }),
        updatedAt: journalAt()
      });
      const receipt = stepReceiptFromJournal(saved, sequence, false);
      receipts.push(receipt);
      priorResults[stepId] = output.result;
    } catch (error) {
      const message = maskedEventErrorText(error instanceof Error ? error.message : String(error));
      let saved: OmegaDurableTaskJournalRecord;
      try {
        saved = await input.journal.save({
          taskId,
          epochId,
          stepId,
          idempotencyKey,
          stepKind,
          status: "failed",
          ...(step.input !== undefined ? { input: step.input } : {}),
          error: message,
          metadata: baseMetadata,
          updatedAt: journalAt()
        });
      } catch (journalError) {
        // A step that already succeeded in the journal can never be marked failed, so the journal refuses
        // with "cannot replace succeeded with failed". That refusal hides why this re-run failed: the
        // handler's own error, or the journal refusing a different result or identity for the succeeded
        // step (a non-deterministic compute step). Surface that original error instead.
        if (existing?.status === "succeeded") {
          throw error;
        }
        throw journalError;
      }
      receipts.push(stepReceiptFromJournal(saved, sequence, false));
      break;
    }
  }

  return createEpochReceipt({
    taskId,
    epochId,
    at,
    steps: receipts,
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
  });
}

/**
 * Rebuild an epoch receipt from the journal alone (no handlers run). Succeeded and failed records replay as
 * themselves; a record still `started` (interrupted mid-step, or still running) replays as a failed step with the
 * error "Step <id> started but has no terminal journal record (interrupted).", so an interrupted epoch never reads as
 * succeeded. `expectedStepIds` also lists each expected step with no record as failed; compensated records are not
 * listed. Throws `OmegaDurableTaskEpochTenancyError` when the entries belong to more than one tenancy, or one cannot be read.
 */
export async function replayOmegaDurableTaskEpoch(
  input: ReplayOmegaDurableTaskEpochInput
): Promise<OmegaDurableTaskEpochReceipt> {
  const taskId = requiredText(input.taskId, "taskId");
  const epochId = requiredText(input.epochId, "epochId");
  const at = optionalText(input.at) ?? nowIso();
  const records = assertOmegaDurableTaskEpochOneTenancy("replay", taskId, epochId, await omegaDurableTaskTenantEntries(input, "replay", taskId, epochId));
  const sequenceByStep = new Map<string, number>();
  const steps = records
    .filter((record) => record.status === "succeeded" || record.status === "failed" || record.status === "started")
    .map((record, index) => {
      const sequence = numericMetadata(record.metadata, "sequence") ?? index + 1;
      sequenceByStep.set(record.stepId, sequence);
      if (record.status === "started") {
        // A step journaled as started with no terminal record was interrupted (the process died mid-step,
        // or it is still running). It must fail the replay, never read as succeeded.
        return cleanObject<OmegaDurableTaskEpochStepReceipt>({
          protocol: OMEGA_DURABLE_TASK_STEP_PROTOCOL,
          stepId: record.stepId,
          stepKind: record.stepKind,
          sequence,
          idempotencyKey: record.idempotencyKey,
          status: "failed",
          replayed: true,
          journalRecordId: record.recordId,
          error: `Step ${record.stepId} started but has no terminal journal record (interrupted).`,
          metadata: record.metadata
        });
      }
      return stepReceiptFromJournal(record, sequence, true);
    });

  const present = new Set(steps.map((step) => step.stepId));
  for (const missing of input.expectedStepIds ?? []) {
    if (present.has(missing)) continue;
    steps.push({
      protocol: OMEGA_DURABLE_TASK_STEP_PROTOCOL,
      stepId: missing,
      stepKind: "compute",
      sequence: sequenceByStep.size + 1,
      idempotencyKey: omegaDurableTaskStepIdempotencyKey({ taskId, epochId, stepId: missing }),
      status: "failed",
      replayed: true,
      error: `Missing journal record for expected durable-task step ${missing}.`
    });
  }

  return createEpochReceipt({
    taskId,
    epochId,
    at,
    steps,
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
  });
}

/**
 * Decide whether a scheduled durable task is due and name its next epoch.
 *
 * @param input the schedule (or its fields), the planning instant and `force`.
 * @returns the plan, with `due`, the due reason and `nextEpochId`. Nothing is run.
 * @throws Error when the task id is missing, the cadence is unknown, an `interval` schedule has no
 *   positive `intervalMs`, or a timestamp does not parse.
 */
export function planOmegaDurableTaskSchedule(input: PlanOmegaDurableTaskScheduleInput): OmegaDurableTaskSchedulePlan {
  const schedule = normalizeOmegaDurableTaskSchedule(input);
  const generatedAt = optionalText(input.now) ?? nowIso();
  const dueState = omegaDurableTaskScheduleDueState(schedule, generatedAt, input.force === true);
  const nextEpochId = `${optionalText(schedule.epochPrefix) ?? schedule.taskId}-${timestampSlug(omegaDurableTaskScheduleEpochTimestamp(dueState, generatedAt))}`;
  const expectedStepIds = uniqueStrings(input.expectedStepIds ?? schedule.expectedStepIds ?? []);
  const reasons = omegaDurableTaskScheduleReasons(schedule, dueState);
  const metadata = input.metadata !== undefined || schedule.metadata !== undefined
    ? { ...(schedule.metadata ?? {}), ...(input.metadata ?? {}) }
    : undefined;
  const shape = cleanObject<JsonObject>({
    protocol: OMEGA_DURABLE_TASK_SCHEDULE_PROTOCOL,
    scheduleId: schedule.scheduleId,
    taskId: schedule.taskId,
    cadence: schedule.cadence,
    generatedAt,
    due: dueState.due,
    dueReason: dueState.reason,
    dueState,
    nextEpochId,
    lastEpochId: schedule.lastEpochId,
    expectedStepIds,
    reasons,
    metadata
  });
  const fingerprint = stableFingerprint(shape);
  return cleanObject<OmegaDurableTaskSchedulePlan>({
    ...shape,
    planId: `dtsp-${fingerprint.slice(0, 16)}`,
    fingerprint
  });
}

/**
 * Whether a schedule is due at `now`: forced, `manual` and `release` (never due on their own), never
 * run (due), or due once `lastRunAt + interval` has passed.
 *
 * @param schedule the schedule to check.
 * @param now the instant to check at (ISO-8601). Defaults to now.
 * @param force when `true`, the schedule is due whatever its cadence says.
 * @returns the due state with its reason, next run time and interval.
 * @throws Error when `now` or `lastRunAt` does not parse, or the cadence needs an interval it lacks.
 */
export function omegaDurableTaskScheduleDueState(
  schedule: OmegaDurableTaskSchedule,
  now: string = nowIso(),
  force = false
): OmegaDurableTaskScheduleDueState {
  const normalized = normalizeOmegaDurableTaskSchedule({ schedule });
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) {
    throw new Error("Omega durable-task schedule now must be a valid ISO timestamp.");
  }
  const optionalIntervalMs = omegaDurableTaskScheduleOptionalIntervalMs(normalized);

  if (force) {
    return cleanObject<OmegaDurableTaskScheduleDueState>({
      due: true,
      reason: "forced",
      now,
      lastRunAt: normalized.lastRunAt,
      intervalMs: optionalIntervalMs
    });
  }
  if (normalized.cadence === "manual") {
    return cleanObject<OmegaDurableTaskScheduleDueState>({
      due: false,
      reason: "manual",
      now,
      lastRunAt: normalized.lastRunAt
    });
  }
  if (normalized.cadence === "release") {
    return cleanObject<OmegaDurableTaskScheduleDueState>({
      due: false,
      reason: "release_event",
      now,
      lastRunAt: normalized.lastRunAt
    });
  }
  if (normalized.lastRunAt === undefined) {
    const intervalMs = omegaDurableTaskScheduleIntervalMs(normalized);
    return cleanObject<OmegaDurableTaskScheduleDueState>({
      due: true,
      reason: "never_run",
      now,
      nextRunAt: now,
      intervalMs
    });
  }

  const lastRunAtMs = Date.parse(normalized.lastRunAt);
  if (!Number.isFinite(lastRunAtMs)) {
    throw new Error("Omega durable-task schedule lastRunAt must be a valid ISO timestamp.");
  }
  const intervalMs = omegaDurableTaskScheduleIntervalMs(normalized);
  const nextDueMs = lastRunAtMs + intervalMs;
  const elapsedMs = nowMs - lastRunAtMs;
  return cleanObject<OmegaDurableTaskScheduleDueState>({
    due: nowMs >= nextDueMs,
    reason: nowMs >= nextDueMs ? "interval_elapsed" : "not_due",
    now,
    lastRunAt: normalized.lastRunAt,
    nextRunAt: new Date(nextDueMs).toISOString(),
    elapsedMs,
    intervalMs
  });
}

/**
 * Plan every schedule and queue the due ones through the queue port, up to `limit`. A plan the port
 * reports as already queued is counted, not queued twice.
 *
 * @param input the schedules, the queue port and the drain options.
 * @returns a receipt with per-schedule records and the queued, already-queued and skipped counts.
 */
export async function runDueOmegaDurableTaskSchedules(
  input: RunDueOmegaDurableTaskSchedulesInput
): Promise<OmegaDurableTaskDueRunReceipt> {
  const at = optionalText(input.now) ?? nowIso();
  const limit = input.limit !== undefined ? Math.max(0, Math.floor(input.limit)) : undefined;
  const records: OmegaDurableTaskDueRunRecord[] = [];
  let queued = 0;
  let alreadyQueued = 0;
  let due = 0;
  let skipped = 0;

  for (const schedule of input.schedules) {
    const plan = planOmegaDurableTaskSchedule({
      schedule,
      now: at,
      ...(input.force !== undefined ? { force: input.force } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
    });
    const scheduleRunKey = omegaDurableTaskScheduleRunKey(plan);
    if (!plan.due) {
      skipped += 1;
      records.push(omegaDurableTaskDueRunRecordFromPlan({
        plan,
        scheduleRunKey,
        queued: false,
        alreadyQueued: false
      }));
      continue;
    }
    due += 1;
    if (limit !== undefined && queued >= limit) {
      skipped += 1;
      records.push(omegaDurableTaskDueRunRecordFromPlan({
        plan,
        scheduleRunKey,
        queued: false,
        alreadyQueued: false,
        reasons: [`Due schedule ${plan.scheduleId} was not queued because the drain limit ${limit} was reached.`]
      }));
      continue;
    }
    const applied = await input.queue.queueDueTask(plan, { scheduleRunKey });
    if (applied) {
      queued += 1;
    } else {
      alreadyQueued += 1;
    }
    records.push(omegaDurableTaskDueRunRecordFromPlan({
      plan,
      scheduleRunKey,
      queued: applied,
      alreadyQueued: !applied
    }));
  }

  const counts: OmegaDurableTaskDueRunCounts = {
    schedules: input.schedules.length,
    due,
    skipped,
    queued,
    alreadyQueued
  };
  const reasons = [
    `Scanned ${counts.schedules} durable-task schedule${counts.schedules === 1 ? "" : "s"}.`,
    `Queued ${counts.queued} due durable-task schedule${counts.queued === 1 ? "" : "s"}.`,
    ...(counts.alreadyQueued > 0
      ? [`${counts.alreadyQueued} due durable-task schedule${counts.alreadyQueued === 1 ? " was" : "s were"} already queued.`]
      : []),
    ...(counts.skipped > 0
      ? [`Skipped ${counts.skipped} durable-task schedule${counts.skipped === 1 ? "" : "s"}.`]
      : [])
  ];
  const shape = cleanObject<JsonObject>({
    protocol: OMEGA_DURABLE_TASK_SCHEDULE_RUN_PROTOCOL,
    counts,
    records,
    reasons,
    metadata: input.metadata
  });
  const fingerprint = stableFingerprint(shape);
  return cleanObject<OmegaDurableTaskDueRunReceipt>({
    ...shape,
    receiptId: `dtsr-${fingerprint.slice(0, 16)}`,
    fingerprint,
    at
  });
}

/** The idempotency key of one due run: `<scheduleId>::<taskId>::<nextEpochId>`. */
export function omegaDurableTaskScheduleRunKey(plan: OmegaDurableTaskSchedulePlan): string {
  return [
    requiredText(plan.scheduleId, "scheduleId"),
    requiredText(plan.taskId, "taskId"),
    requiredText(plan.nextEpochId, "nextEpochId")
  ].join("::");
}

/**
 * Read an epoch's journal and decide how to recover it. See `createOmegaDurableTaskRecoveryPlan`.
 * @throws OmegaDurableTaskEpochTenancyError when the epoch's entries belong to more than one tenancy, or one cannot be read.
 * @param input the task and epoch, the journal, and the planning options.
 * @returns the recovery plan. Nothing is run or changed.
 */
export async function planOmegaDurableTaskRecovery(
  input: PlanOmegaDurableTaskRecoveryInput
): Promise<OmegaDurableTaskRecoveryPlan> {
  const taskId = requiredText(input.taskId, "taskId");
  const epochId = requiredText(input.epochId, "epochId");
  const records = assertOmegaDurableTaskEpochOneTenancy("plan", taskId, epochId, await omegaDurableTaskTenantEntries(input, "plan", taskId, epochId));
  return createOmegaDurableTaskRecoveryPlan({
    taskId,
    epochId,
    records,
    ...(input.expectedStepIds !== undefined ? { expectedStepIds: input.expectedStepIds } : {}),
    ...(input.at !== undefined ? { at: input.at } : {}),
    ...(input.staleAfterMs !== undefined ? { staleAfterMs: input.staleAfterMs } : {}),
    ...(input.planId !== undefined ? { planId: input.planId } : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
  });
}

/**
 * Decide how to recover an epoch from its journal records. The decision, in order: no records →
 * `start`; any failed step → `needs_compensation` when a succeeded step has rollback refs, else
 * `terminal`; a stale started side-effect step → `needs_review`; a stale started compute step →
 * `restart`; a recently started step → `resume`; otherwise continue at the next expected step
 * (`start` or `resume`) or, with none left, `terminal`.
 *
 * @param input the task, epoch, journal records and planning options.
 * @returns the recovery plan. Pure: nothing is run or changed.
 */
export function createOmegaDurableTaskRecoveryPlan(
  input: CreateOmegaDurableTaskRecoveryPlanInput
): OmegaDurableTaskRecoveryPlan {
  const taskId = requiredText(input.taskId, "taskId");
  const epochId = requiredText(input.epochId, "epochId");
  const at = optionalText(input.at) ?? nowIso();
  const nowMs = Date.parse(at);
  const staleAfterMs = Math.max(0, input.staleAfterMs ?? OMEGA_DURABLE_TASK_RECOVERY_DEFAULT_STALE_AFTER_MS);
  const expectedStepIds = uniqueStrings(input.expectedStepIds ?? []);
  const records = sortedRecoveryJournalRecords(input.records.filter((record) =>
    record.taskId === taskId && record.epochId === epochId
  ));
  const steps = records.map((record, index) => recoveryStepState(record, index + 1, nowMs, staleAfterMs));
  const byStep = new Map(steps.map((step) => [step.stepId, step]));
  const started = steps.filter((step) => step.status === "started");
  const succeeded = steps.filter((step) => step.status === "succeeded");
  const failed = steps.filter((step) => step.status === "failed");
  const compensated = steps.filter((step) => step.status === "compensated");
  const staleStarted = started.filter((step) => step.stale);
  const unsafeStarted = staleStarted.filter((step) => step.stepKind !== "compute");
  const rollbackBacked = succeeded.filter((step) => step.rollbackBacked);
  const replayableStepIds = succeeded
    .filter((step) => step.replayable)
    .map((step) => step.stepId)
    .sort();
  const failedStepIds = failed.map((step) => step.stepId).sort();
  const rollbackStepIds = rollbackBacked.map((step) => step.stepId).sort();
  const compensatedStepIds = compensated.map((step) => step.stepId).sort();
  const startedStepIds = started.map((step) => step.stepId).sort();
  const staleStartedStepIds = staleStarted.map((step) => step.stepId).sort();
  const unsafeStartedStepIds = unsafeStarted.map((step) => step.stepId).sort();
  const completedStepIds = expectedStepIds.length > 0
    ? expectedStepIds.filter((stepId) => {
      const step = byStep.get(stepId);
      return step?.status === "succeeded" || step?.status === "compensated";
    })
    : succeeded.concat(compensated).map((step) => step.stepId).sort();

  let decision: OmegaDurableTaskRecoveryDecision;
  let recoveryStatus: OmegaDurableTaskRecoveryStatus;
  let nextStepId: string | undefined;
  let resumeFromSequence: number | undefined;
  let pendingStepIds: string[] = [];
  const reasons: string[] = [];

  if (records.length === 0) {
    decision = "start";
    recoveryStatus = "ready";
    nextStepId = expectedStepIds[0];
    resumeFromSequence = nextStepId !== undefined ? 1 : undefined;
    pendingStepIds = [...expectedStepIds];
    reasons.push(expectedStepIds.length > 0
      ? `No journal records exist; start at expected step ${nextStepId}.`
      : "No journal records exist; start the durable-task epoch from the first step definition.");
  } else if (failed.length > 0) {
    decision = rollbackBacked.length > 0 ? "needs_compensation" : "terminal";
    recoveryStatus = rollbackBacked.length > 0 ? "degraded" : "blocked";
    reasons.push(rollbackBacked.length > 0
      ? `${failed.length} failed step(s) require compensation of ${rollbackBacked.length} rollback-backed succeeded step(s).`
      : `${failed.length} failed step(s) make the epoch terminal; no rollback-backed succeeded steps were found.`);
  } else if (unsafeStarted.length > 0) {
    const unsafe = unsafeStarted[0]!;
    decision = "needs_review";
    recoveryStatus = "blocked";
    nextStepId = unsafe.stepId;
    resumeFromSequence = unsafe.sequence;
    pendingStepIds = expectedStepIds.length > 0
      ? expectedStepIds.slice(Math.max(0, expectedStepIds.indexOf(unsafe.stepId)))
      : [unsafe.stepId];
    reasons.push(
      `${unsafeStarted.length} stale started side-effect step(s) need operator review before recovery can safely re-fire them.`
    );
  } else if (staleStarted.length > 0) {
    const stale = staleStarted[0]!;
    decision = "restart";
    recoveryStatus = "degraded";
    nextStepId = stale.stepId;
    resumeFromSequence = stale.sequence;
    pendingStepIds = expectedStepIds.length > 0
      ? expectedStepIds.slice(Math.max(0, expectedStepIds.indexOf(stale.stepId)))
      : [stale.stepId];
    reasons.push(`${staleStarted.length} stale started compute step(s) can be restarted from ${stale.stepId}.`);
  } else if (started.length > 0) {
    const active = started[0]!;
    decision = "resume";
    recoveryStatus = "ready";
    nextStepId = active.stepId;
    resumeFromSequence = active.sequence;
    pendingStepIds = expectedStepIds.length > 0
      ? expectedStepIds.slice(Math.max(0, expectedStepIds.indexOf(active.stepId)))
      : [active.stepId];
    reasons.push(`${started.length} recently-started step(s) should be resumed or reattached, not duplicated.`);
  } else {
    const nextExpectedIndex = expectedStepIds.findIndex((stepId) => {
      const step = byStep.get(stepId);
      return step === undefined || (step.status !== "succeeded" && step.status !== "compensated");
    });
    if (nextExpectedIndex >= 0) {
      decision = succeeded.length + compensated.length === 0 ? "start" : "resume";
      recoveryStatus = "ready";
      nextStepId = expectedStepIds[nextExpectedIndex];
      resumeFromSequence = nextExpectedIndex + 1;
      pendingStepIds = expectedStepIds.slice(nextExpectedIndex);
      reasons.push(`${completedStepIds.length} expected step(s) are complete; continue at ${nextStepId}.`);
    } else {
      decision = "terminal";
      recoveryStatus = "ready";
      reasons.push(expectedStepIds.length > 0
        ? "All expected durable-task steps are terminal."
        : "Journal has no failed or started records; without an expected step list, the epoch is terminal.");
    }
  }

  const counts: OmegaDurableTaskRecoveryCounts = {
    totalRecords: records.length,
    started: started.length,
    succeeded: succeeded.length,
    failed: failed.length,
    compensated: compensated.length,
    staleStarted: staleStarted.length,
    unsafeStarted: unsafeStarted.length,
    rollbackBacked: rollbackBacked.length
  };
  const shape = cleanObject<JsonObject>({
    protocol: OMEGA_DURABLE_TASK_RECOVERY_PLAN_PROTOCOL,
    taskId,
    epochId,
    staleAfterMs,
    decision,
    recoveryStatus,
    nextStepId,
    resumeFromSequence,
    expectedStepIds,
    completedStepIds,
    pendingStepIds,
    replayableStepIds,
    startedStepIds,
    staleStartedStepIds,
    unsafeStartedStepIds,
    failedStepIds,
    rollbackStepIds,
    compensatedStepIds,
    counts,
    steps: steps.map(omegaDurableTaskRecoveryStepStateToJson),
    reasons,
    metadata: input.metadata
  });
  const fingerprint = stableFingerprint(shape);
  // The default planId must not move with the planning clock: steps[].idleMs is `at` minus the record's
  // updatedAt, so hashing it gave every re-plan of an unchanged journal a new planId, and the action key
  // (which embeds the planId) let a scheduler submit a duplicate recovery run each time.
  const planIdentity = stableFingerprint({
    ...shape,
    steps: steps.map((step) => {
      const { idleMs: _idleMs, ...stable } = omegaDurableTaskRecoveryStepStateToJson(step);
      return stable;
    })
  });
  return cleanObject<OmegaDurableTaskRecoveryPlan>({
    ...shape,
    planId: optionalText(input.planId) ?? `dtrp-${planIdentity.slice(0, 16)}`,
    fingerprint,
    at
  });
}

/**
 * Turn a recovery plan into one action and record it through the action port, idempotently: the
 * same plan applied twice records the action once and reports `alreadyApplied`.
 *
 * @param input the plan, the action port and the execution options.
 * @returns the execution receipt, saying which action was taken and whether it was new.
 */
export async function applyOmegaDurableTaskRecoveryPlan(
  input: ApplyOmegaDurableTaskRecoveryPlanInput
): Promise<OmegaDurableTaskRecoveryExecution> {
  const plan = input.plan;
  const at = optionalText(input.at) ?? plan.at ?? nowIso();
  const action = omegaDurableTaskRecoveryActionFromPlan(plan, at, input.metadata);
  const actionKey = omegaDurableTaskRecoveryActionKey(action);
  const applied = await input.actions.applyRecoveryAction(action);
  const counts: OmegaDurableTaskRecoveryExecutionCounts = {
    queuedEpochs: action.action === "queue_epoch" ? 1 : 0,
    compensationRequests: action.action === "request_compensation" ? 1 : 0,
    reviewRequests: action.action === "request_review" ? 1 : 0,
    terminalMarks: action.action === "mark_terminal" ? 1 : 0,
    actionsApplied: applied ? 1 : 0,
    alreadyApplied: applied ? 0 : 1
  };
  const reasons = [
    applied
      ? `Applied durable-task recovery action ${action.action} for ${plan.taskId}/${plan.epochId}.`
      : `Durable-task recovery action ${action.action} for ${plan.taskId}/${plan.epochId} was already applied.`,
    ...plan.reasons
  ];
  const shape = cleanObject<JsonObject>({
    protocol: OMEGA_DURABLE_TASK_RECOVERY_EXECUTION_PROTOCOL,
    taskId: plan.taskId,
    epochId: plan.epochId,
    planId: plan.planId,
    planFingerprint: plan.fingerprint,
    action: action.action,
    decision: plan.decision,
    applied,
    actionKey,
    counts,
    reasons,
    metadata: input.metadata
  });
  const fingerprint = stableFingerprint(shape);
  return cleanObject<OmegaDurableTaskRecoveryExecution>({
    ...shape,
    executionId: optionalText(input.executionId) ?? `dtre-${fingerprint.slice(0, 16)}`,
    fingerprint,
    at
  });
}

/**
 * Build a `memory_write` step definition for `runOmegaDurableTaskEpoch`: the write is lease-checked,
 * snapshotted for rollback, and journaled, and replays from the journal once it succeeded.
 *
 * @param input the write spec and the step id.
 * @returns the step definition. Nothing is written until the epoch runs.
 */
export function createOmegaDurableTaskMemoryWriteStep(
  input: CreateOmegaDurableTaskMemoryWriteStepInput
): OmegaDurableTaskStepDefinition {
  const stepId = requiredText(input.stepId, "stepId");
  const stepInput = input.input ?? omegaDurableTaskMemoryWriteJournalInput(input);
  return {
    protocol: OMEGA_DURABLE_TASK_STEP_PROTOCOL,
    stepId,
    stepKind: "memory_write",
    input: stepInput,
    ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    memoryWrite: {
      memory: input.memory,
      lease: input.lease,
      ...(input.actorAgentId !== undefined ? { actorAgentId: input.actorAgentId } : {}),
      record: input.record,
      ...(input.leasePolicy !== undefined ? { leasePolicy: input.leasePolicy } : {}),
      ...(input.rollbackStore !== undefined ? { rollbackStore: input.rollbackStore } : {}),
      ...(input.consolidation !== undefined ? { consolidation: input.consolidation } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
    }
  };
}

async function readDurableMemoryRecordById(
  memory: MemoryConnector,
  recordId: string
): Promise<MemoryRecord | undefined> {
  const getter = (memory as { readonly get?: (id: string) => Promise<MemoryRecord | undefined> }).get;
  if (typeof getter === "function") {
    return getter.call(memory, recordId);
  }
  const records = await memory.list();
  return records.find((record) => record.id === recordId);
}

/**
 * Perform one governed, journaled memory write outside an epoch runner: replay it when the journal
 * already has it succeeded; otherwise review the lease, snapshot the store for rollback, write the
 * record (directly or through consolidation) and journal the outcome.
 *
 * @param input the write spec and its journal identity.
 * @returns the memory-write receipt; a failed lease review or apply returns `status: "failed"`.
 */
export async function applyOmegaDurableTaskMemoryWriteStep(
  input: ApplyOmegaDurableTaskMemoryWriteStepInput
): Promise<OmegaDurableTaskMemoryWriteReceipt> {
  const taskId = requiredText(input.taskId, "taskId");
  const epochId = requiredText(input.epochId, "epochId");
  const stepId = requiredText(input.stepId, "stepId");
  const at = optionalText(input.at) ?? nowIso();
  const idempotencyKey = optionalText(input.idempotencyKey) ?? await omegaDurableTaskMemoryWriteStepKey(input.journal, { taskId, epochId, stepId }, input.record);
  const sequence = input.sequence ?? 0;
  const journalInput = input.input ?? omegaDurableTaskMemoryWriteJournalInput(input);
  const metadata = cleanObject<JsonObject>({
    sequence,
    ...(input.metadata ?? {}),
    memoryWriteProtocol: OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL,
    leaseId: requiredText(input.lease.id, "lease.id")
  });
  const existing = assertOmegaDurableTaskEntryOfTenancy(taskId, epochId, stepId, idempotencyKey, await input.journal.get(idempotencyKey), { metadata, record: omegaDurableTaskRecordStepTenancy(input.record) });

  if (existing?.status === "succeeded") {
    return omegaDurableTaskMemoryWriteReceiptFromJournal({
      record: existing,
      at,
      replayed: true,
      metadata
    });
  }
  if (existing?.status === "compensated") {
    return createOmegaDurableTaskMemoryWriteReceipt({
      taskId,
      epochId,
      stepId,
      idempotencyKey,
      at,
      status: "failed",
      replayed: true,
      error: `Durable memory_write step ${stepId} was already compensated and cannot be re-applied under the same idempotency key.`,
      metadata
    });
  }

  const [records, blocks] = await Promise.all([
    input.memory.list(),
    input.memory.listBlocks()
  ]); // read before journaling: a store that refuses the read leaves no started entry behind

  if (existing === undefined || existing.status === "started") {
    const claim = await claimOmegaDurableTaskStep({
      journal: input.journal,
      existing,
      taskId,
      epochId,
      stepId,
      idempotencyKey,
      stepKind: "memory_write",
      input: journalInput,
      metadata,
      at,
      ...(input.claimLeaseMs !== undefined ? { leaseMs: input.claimLeaseMs } : {}),
      ...(ownField(input, "takeOverClaim") === true ? { takeOver: true } : {})
    });
    if (!claim.claimed) {
      return createOmegaDurableTaskMemoryWriteReceipt({
        taskId,
        epochId,
        stepId,
        idempotencyKey,
        at,
        status: "failed",
        replayed: false,
        error: claim.error,
        metadata
      });
    }
  }
  const leaseReview = evaluateSharedMemoryLease({
    lease: input.lease,
    records,
    blocks,
    operation: "write_back",
    now: at,
    ...(input.actorAgentId !== undefined ? { actorAgentId: input.actorAgentId } : {}),
    ...(input.leasePolicy !== undefined ? { policy: input.leasePolicy } : {})
  });

  if (!leaseReview.passed) {
    const error = leaseReview.summary;
    const result = cleanObject<JsonObject>({
      protocol: OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL,
      status: "failed",
      leaseReview: sharedMemoryLeaseReviewToJson(leaseReview)
    });
    const failed = await input.journal.save({
      taskId,
      epochId,
      stepId,
      idempotencyKey,
      stepKind: "memory_write",
      status: "failed",
      input: journalInput,
      result,
      error,
      metadata,
      updatedAt: at
    });
    return createOmegaDurableTaskMemoryWriteReceipt({
      taskId,
      epochId,
      stepId,
      idempotencyKey,
      at,
      status: "failed",
      replayed: false,
      journalRecordId: failed.recordId,
      result,
      error,
      leaseReview,
      metadata
    });
  }

  if (input.consolidation !== undefined && input.consolidation.enabled !== false) {
    return applyOmegaDurableTaskMemoryWriteThroughConsolidation({
      ...input,
      taskId,
      epochId,
      stepId,
      at,
      idempotencyKey,
      sequence,
      journalInput,
      metadata,
      leaseReview
    });
  }

  const rawRecordId = (input.record as unknown as { readonly id?: unknown }).id;
  const requestedRecordId = typeof rawRecordId === "string" ? rawRecordId : undefined;
  const priorRecord =
    requestedRecordId !== undefined ? await readDurableMemoryRecordById(input.memory, requestedRecordId) : undefined;
  const priorRecords = priorRecord !== undefined ? [priorRecord] : [];
  const rollbackMetadata = cleanObject<JsonObject>({
    taskId,
    epochId,
    stepId,
    idempotencyKey,
    leaseId: input.lease.id,
    capturedFor: OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL,
    rollbackMode: "record_scoped"
  });
  const rollbackBundle = createMemorySnapshotBundle({
    snapshot: createMemoryVersionSnapshot({
      records: priorRecords,
      blocks: [],
      label: `durable-memory-write-rollback:${taskId}:${epochId}:${stepId}`,
      metadata: rollbackMetadata
    }),
    records: priorRecords,
    blocks: [],
    links: [],
    operations: [],
    metadata: rollbackMetadata
  });
  if (input.rollbackStore !== undefined) {
    await input.rollbackStore.save(rollbackBundle);
  } else if (requestedRecordId === undefined) {
    // Preserve multi-tick async claim boundary so concurrent drivers observe the in-flight claim.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  }
  const memoryRecord = await input.memory.put({
    ...input.record,
    metadata: cleanObject<JsonObject>({
      ...(input.record.metadata ?? {}),
      omegaDurableTask: {
        taskId,
        epochId,
        stepId,
        idempotencyKey,
        leaseId: input.lease.id,
        protocol: OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL
      }
    })
  }, {
    actor: {
      ...(input.actorAgentId !== undefined ? { agentId: input.actorAgentId } : {}),
      metadata
    }
  });
  const rollbackRefs: OmegaDurableTaskJournalRollbackRefs = {
    rollbackBundleId: rollbackBundle.id,
    rollbackSnapshotId: rollbackBundle.snapshot.id,
    memoryRecordIds: [memoryRecord.id]
  };
  const result = cleanObject<JsonObject>({
    protocol: OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL,
    status: "succeeded",
    memoryRecordId: memoryRecord.id,
    memoryRecord,
    leaseReview: sharedMemoryLeaseReviewToJson(leaseReview),
    rollbackRefs
  });
  const saved = await input.journal.save({
    taskId,
    epochId,
    stepId,
    idempotencyKey,
    stepKind: "memory_write",
    status: "succeeded",
    input: journalInput,
    result,
    rollbackRefs,
    metadata,
    updatedAt: at
  });

  return createOmegaDurableTaskMemoryWriteReceipt({
    taskId,
    epochId,
    stepId,
    idempotencyKey,
    at,
    status: "succeeded",
    replayed: false,
    journalRecordId: saved.recordId,
    result,
    memoryRecord,
    leaseReview,
    rollbackRefs,
    rollbackBundle,
    metadata
  });
}

async function applyOmegaDurableTaskMemoryWriteThroughConsolidation(
  input: ApplyOmegaDurableTaskMemoryWriteStepInput & {
    readonly taskId: string;
    readonly epochId: string;
    readonly stepId: string;
    readonly at: string;
    readonly idempotencyKey: string;
    readonly sequence: number;
    readonly journalInput: JsonValue;
    readonly metadata: JsonObject;
    readonly leaseReview: SharedMemoryLeaseReview;
  }
): Promise<OmegaDurableTaskMemoryWriteReceipt> {
  const consolidation = input.consolidation;
  if (consolidation === undefined || consolidation.enabled === false) {
    throw new Error("Durable memory write consolidation helper requires enabled consolidation options.");
  }
  const reviewerId = optionalText(consolidation.reviewerId) ?? optionalText(input.actorAgentId) ?? optionalText(input.lease.issuer.id);
  const durableMetadata = cleanObject<JsonObject>({
    ...(input.metadata ?? {}),
    ...(consolidation.metadata ?? {}),
    taskId: input.taskId,
    epochId: input.epochId,
    stepId: input.stepId,
    sequence: input.sequence,
    idempotencyKey: input.idempotencyKey,
    leaseId: input.lease.id,
    memoryWriteProtocol: OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL,
    memoryWriteMode: "memory_consolidation_receipt"
  });
  // Read only the planned record id via an unlogged single-record read when the store supports single-record CAS;
  // fall back to exportSnapshot only for connectors without the single-record hook (or monkey-patched mocks).
  const sourceBundle = await readOmegaDurableTaskConsolidationSourceBundle(input, durableMetadata, {
    taskId: input.taskId, epochId: input.epochId,
    stepId: input.stepId,
    idempotencyKey: omegaDurableTaskMemoryRecordIdKey(input)
  });

  const planned = createMemoryConsolidationPlanForRecordWrite(sourceBundle, {
    ...omegaDurableTaskMemoryRecordFields(input.record),
    metadata: cleanObject<JsonObject>({
      ...(input.record.metadata ?? {}),
      omegaDurableTask: {
        taskId: input.taskId,
        epochId: input.epochId,
        stepId: input.stepId,
        idempotencyKey: input.idempotencyKey,
        leaseId: input.lease.id,
        protocol: OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL,
        writeMode: "memory_consolidation_receipt"
      }
    })
  }, {
    now: input.at,
    recordId: omegaDurableTaskMemoryRecordId({
      taskId: input.taskId,
      epochId: input.epochId,
      stepId: input.stepId,
      idempotencyKey: omegaDurableTaskMemoryRecordIdKey(input) // the key without the tenancy: the ids earlier versions minted
    }, input.record, sourceBundle),
    ...(reviewerId !== undefined ? { reviewerId } : {}),
    reason: `durable-memory-write:${input.taskId}:${input.epochId}:${input.stepId}`,
    metadata: durableMetadata
  });
  const reviewEvidenceRefs = uniqueStrings([
    ...(consolidation.reviewEvidenceRefs ?? []),
    `context-lease:${input.lease.id}`,
    `durable-task-step:${input.taskId}:${input.epochId}:${input.stepId}`
  ]);
  const evalEvidenceRefs = uniqueStrings(consolidation.evalEvidenceRefs ?? []);
  const receipt = createMemoryConsolidationReceipt(planned.plan, {
    now: input.at,
    ...(input.actorAgentId !== undefined ? { actorId: input.actorAgentId } : {}),
    ...(reviewerId !== undefined ? { reviewerId } : {}),
    reviewStatus: "approved",
    reviewEvidenceRefs,
    evalEvidenceRefs,
    requireEvalEvidence: consolidation.requireEvalEvidence === true,
    metadata: durableMetadata
  });
  await consolidation.receiptStore?.save(receipt);
  const rehearsal = rehearseMemoryConsolidationApply(receipt, {
    now: input.at,
    ...(input.actorAgentId !== undefined ? { actorId: input.actorAgentId } : {}),
    ...(reviewerId !== undefined ? { reviewerId } : {}),
    evalEvidenceRefs,
    rehearsalEvidenceRefs: uniqueStrings([
      ...(consolidation.rehearsalEvidenceRefs ?? []),
      `durable-task-memory-write-rehearsal:${input.taskId}:${input.epochId}:${input.stepId}`
    ]),
    rehearsedActionIds: receipt.actions.map((action) => action.id),
    requireEvalEvidence: consolidation.requireEvalEvidence === true,
    requireRehearsalEvidence: consolidation.requireRehearsalEvidence === true,
    requireActionRehearsal: consolidation.requireActionRehearsal === true,
    metadata: durableMetadata
  });
  // The undo needs only what this write replaces: the record held under the planned id before the write, or nothing.
  const rollbackBundle = omegaDurableTaskRecordScopedRollbackBundle(sourceBundle.records.filter((held) => held.id === planned.record.id), `durable-memory-write-consolidation-rollback:${input.taskId}:${input.epochId}:${input.stepId}`, cleanObject<JsonObject>({ ...durableMetadata, capturedFor: OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL, capturedBy: "memory_consolidation_receipt", rollbackMode: "record_scoped" }));
  await input.rollbackStore?.save(rollbackBundle);
  const applyResult = await applyMemoryConsolidationReceipt({
    memory: input.memory,
    sourceBundle,
    receipt,
    rehearsal,
    mode: "apply",
    now: input.at,
    ...(input.actorAgentId !== undefined ? { actorId: input.actorAgentId } : {}),
    ...(reviewerId !== undefined ? { reviewerId } : {}),
    requireRehearsal: true,
    allowSourceSnapshotDrift: consolidation.allowSourceSnapshotDrift === true,
    metadata: durableMetadata
  });
  const memoryRecord = (await readOmegaDurableTaskConsolidationRecord(input.memory, planned.record.id)) ?? planned.record;
  const rollbackRefs: OmegaDurableTaskJournalRollbackRefs = {
    rollbackBundleId: rollbackBundle.id,
    rollbackSnapshotId: rollbackBundle.snapshot.id,
    memoryRecordIds: [planned.record.id]
  };
  const result = cleanObject<JsonObject>({
    protocol: OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL,
    status: applyResult.applied ? "succeeded" : "failed",
    memoryRecordId: planned.record.id,
    memoryRecord,
    leaseReview: sharedMemoryLeaseReviewToJson(input.leaseReview),
    rollbackRefs,
    consolidation: {
      plan: memoryConsolidationPlanToJson(planned.plan),
      receipt: memoryConsolidationReceiptToJson(receipt),
      rehearsal: memoryConsolidationApplyRehearsalToJson(rehearsal),
      applyResult: omegaDurableTaskStepScopedApplyResultJson(memoryConsolidationApplyResultToJson(applyResult), planned.record.id)
    }
  });

  if (!applyResult.applied) {
    const error = `Durable memory_write consolidation apply did not persist ${input.stepId}; status=${applyResult.status}.`;
    const failed = await input.journal.save({
      taskId: input.taskId,
      epochId: input.epochId,
      stepId: input.stepId,
      idempotencyKey: input.idempotencyKey,
      stepKind: "memory_write",
      status: "failed",
      input: input.journalInput,
      result,
      error,
      metadata: input.metadata,
      updatedAt: input.at
    });
    return createOmegaDurableTaskMemoryWriteReceipt({
      taskId: input.taskId,
      epochId: input.epochId,
      stepId: input.stepId,
      idempotencyKey: input.idempotencyKey,
      at: input.at,
      status: "failed",
      replayed: false,
      journalRecordId: failed.recordId,
      result,
      error,
      memoryRecord,
      leaseReview: input.leaseReview,
      metadata: input.metadata
    });
  }

  const saved = await input.journal.save({
    taskId: input.taskId,
    epochId: input.epochId,
    stepId: input.stepId,
    idempotencyKey: input.idempotencyKey,
    stepKind: "memory_write",
    status: "succeeded",
    input: input.journalInput,
    result,
    rollbackRefs,
    metadata: input.metadata,
    updatedAt: input.at
  });
  return createOmegaDurableTaskMemoryWriteReceipt({
    taskId: input.taskId,
    epochId: input.epochId,
    stepId: input.stepId,
    idempotencyKey: input.idempotencyKey,
    at: input.at,
    status: "succeeded",
    replayed: false,
    journalRecordId: saved.recordId,
    result,
    memoryRecord,
    leaseReview: input.leaseReview,
    rollbackRefs,
    rollbackBundle,
    metadata: input.metadata
  });
}

function ownOrgId(value: { readonly orgId?: string } | undefined): string | undefined {
  return value !== undefined && Object.hasOwn(value, "orgId") ? value.orgId : undefined;
}

/**
 * Build a compensator for `compensateOmegaDurableTaskEpoch` that undoes `memory_write` steps record by record: it puts
 * back the record a step replaced, or deletes the step's own record (a bundle an earlier version kept is restored).
 *
 * @param input the store, and where to find the pre-write bundles.
 * @returns the compensator. It throws for a step that is not `memory_write`, lacks rollback refs, or
 *   whose bundle is missing or does not match the recorded snapshot.
 */
export function createOmegaDurableTaskMemoryWriteCompensator(
  input: CreateOmegaDurableTaskMemoryWriteCompensatorInput
): OmegaDurableTaskCompensator {
  const rollbackBundles = rollbackBundleMap(input.rollbackBundles);
  return async (record) => {
    if (record.stepKind !== "memory_write") {
      throw new Error(`Durable memory rollback compensator only handles memory_write steps; received ${record.stepKind} for ${record.stepId}.`);
    }
    const rollbackBundleId = optionalText(record.rollbackRefs.rollbackBundleId);
    const rollbackSnapshotId = optionalText(record.rollbackRefs.rollbackSnapshotId);
    if (rollbackBundleId === undefined || rollbackSnapshotId === undefined) {
      throw new Error(`Durable memory_write step ${record.stepId} cannot be compensated without rollback bundle and snapshot refs.`);
    }
    const rollbackBundle = await input.rollbackStore?.get(rollbackBundleId) ?? rollbackBundles.get(rollbackBundleId);
    if (rollbackBundle === undefined) {
      throw new Error(`Durable memory_write rollback bundle ${rollbackBundleId} was not available for step ${record.stepId}.`);
    }
    if (rollbackBundle.snapshot.id !== rollbackSnapshotId) {
      throw new Error(
        `Durable memory_write rollback snapshot mismatch for ${record.stepId}: expected ${rollbackSnapshotId}, received ${rollbackBundle.snapshot.id}.`
      );
    }
    const compMetadata = cleanObject<JsonObject>({
      ...(input.metadata ?? {}),
      compensatedStepId: record.stepId,
      journalRecordId: record.journalRecordId,
      protocol: OMEGA_DURABLE_TASK_MEMORY_ROLLBACK_PROTOCOL
    });
    const compActor = {
      ...(input.actorAgentId !== undefined ? { agentId: input.actorAgentId } : {}),
      metadata: compMetadata
    };
    const isUnsealedLegacyOrgV2 =
      rollbackBundle.fingerprintVersion === "sha256-v2" &&
      rollbackBundle.records.some((r) => ownOrgId(r) !== undefined);
    const isScopedRollback =
      !isUnsealedLegacyOrgV2 &&
      isJsonObject(rollbackBundle.metadata) &&
      rollbackBundle.metadata.rollbackMode === "record_scoped" &&
      rollbackBundle.blocks.length === 0 &&
      rollbackBundle.records.length <= 1;
    if (isScopedRollback) {
      const compOrg = omegaDurableTaskCompensationOrg(record);
      const expectedOrgId = ownOrgId(compOrg);
      const targetIds = record.rollbackRefs.memoryRecordIds ?? [];
      const priorById = new Map(rollbackBundle.records.map((r) => [r.id, r]));
      // Enforce org-scoping BEFORE any mutation so cross-org records are never deleted or overwritten.
      for (const prior of rollbackBundle.records) {
        const priorOrgId = ownOrgId(prior);
        if (expectedOrgId !== undefined && priorOrgId !== undefined && priorOrgId !== expectedOrgId) {
          throw new MemorySnapshotOrgRehomeError(
            [{ fromOrgId: priorOrgId, toOrgId: expectedOrgId, count: 1, recordIds: [prior.id] }],
            "not-allowed",
            [],
            expectedOrgId
          );
        }
      }
      for (const recordId of targetIds) {
        const current = await readDurableMemoryRecordById(input.memory, recordId);
        const currentOrgId = ownOrgId(current);
        if (expectedOrgId !== undefined && currentOrgId !== undefined && currentOrgId !== expectedOrgId) {
          throw new MemorySnapshotOrgRehomeError(
            [{ fromOrgId: currentOrgId, toOrgId: expectedOrgId, count: 1, recordIds: [recordId] }],
            "not-allowed",
            [],
            expectedOrgId
          );
        }
      }
      // A prior record is put back only when the step's write replaced it in place (same id). A store that
      // gave the write a new id left the prior record untouched, and putting it again would copy it.
      for (const prior of rollbackBundle.records) {
        if (targetIds.includes(prior.id)) {
          await omegaDurableTaskPutBackPriorRecord(input.memory, prior, compActor, rollbackBundle.metadata?.capturedBy === "memory_consolidation_receipt", record.stepId);
        }
      }
      for (const recordId of targetIds) {
        if (!priorById.has(recordId)) {
          await input.memory.delete(recordId, { actor: compActor });
        }
      }
      return cleanObject<JsonObject>({
        protocol: OMEGA_DURABLE_TASK_MEMORY_ROLLBACK_PROTOCOL,
        status: "applied",
        rollbackBundleId,
        rollbackSnapshotId,
        restoredSnapshotId: rollbackSnapshotId,
        restoredSnapshotFingerprint: rollbackBundle.snapshot.fingerprint,
        memoryRecordIds: targetIds
      });
    }
    const restored = await input.memory.restoreSnapshot(rollbackBundle, { ...omegaDurableTaskCompensationOrg(record), // the step's record's organization
      actor: compActor,
      metadata: compMetadata
    });
    return cleanObject<JsonObject>({
      protocol: OMEGA_DURABLE_TASK_MEMORY_ROLLBACK_PROTOCOL,
      status: "applied",
      rollbackBundleId,
      rollbackSnapshotId,
      restoredSnapshotId: restored.id,
      restoredSnapshotFingerprint: restored.fingerprint,
      memoryRecordIds: record.rollbackRefs.memoryRecordIds ?? []
    });
  };
}

/**
 * Undo an epoch: every succeeded step that has rollback refs is compensated in reverse step order and
 * re-journaled as `compensated`. Steps without rollback refs are left as they are.
 * @throws OmegaDurableTaskEpochTenancyError, before any compensator runs, when the epoch's entries belong to more than one tenancy, or one cannot be read.
 * @param input the task, epoch, journal and compensator.
 * @returns a receipt listing each compensated step and its compensation result.
 */
export async function compensateOmegaDurableTaskEpoch(
  input: CompensateOmegaDurableTaskEpochInput
): Promise<OmegaDurableTaskCompensationReceipt> {
  const taskId = requiredText(input.taskId, "taskId");
  const epochId = requiredText(input.epochId, "epochId");
  const at = optionalText(input.at) ?? nowIso();
  const records = assertOmegaDurableTaskEpochOneTenancy("compensate", taskId, epochId, await omegaDurableTaskTenantEntries(input, "compensate", taskId, epochId)) // every entry
    .filter((record) => record.status === "succeeded" && record.rollbackRefs !== undefined)
    .sort((a, b) => journalSequence(b) - journalSequence(a) || b.stepId.localeCompare(a.stepId));
  const steps: OmegaDurableTaskCompensationStepReceipt[] = [];

  for (const record of records) {
    const rollbackRefs = record.rollbackRefs!;
    const compensationResult = await input.compensate({
      stepId: record.stepId,
      stepKind: record.stepKind,
      idempotencyKey: record.idempotencyKey,
      journalRecordId: record.recordId,
      rollbackRefs,
      ...(record.result !== undefined ? { result: record.result } : {})
    });
    const saved = await input.journal.save({
      taskId,
      epochId,
      stepId: record.stepId,
      idempotencyKey: record.idempotencyKey,
      stepKind: record.stepKind,
      status: "compensated",
      ...(record.input !== undefined ? { input: record.input } : {}),
      rollbackRefs,
      ...(record.result !== undefined ? { result: record.result } : {}),
      metadata: cleanObject<JsonObject>({
        ...(record.metadata ?? {}),
        compensatedAt: at,
        ...(compensationResult !== undefined ? { compensationResult } : {})
      }),
      updatedAt: at
    });
    steps.push(cleanObject<OmegaDurableTaskCompensationStepReceipt>({
      stepId: saved.stepId,
      stepKind: saved.stepKind,
      idempotencyKey: saved.idempotencyKey,
      journalRecordId: saved.recordId,
      rollbackRefs,
      compensationResult
    }));
  }

  const fingerprint = stableFingerprint(cleanObject<JsonObject>({
    protocol: OMEGA_DURABLE_TASK_COMPENSATION_PROTOCOL,
    taskId,
    epochId,
    steps: steps.map((step) => ({
      stepId: step.stepId,
      stepKind: step.stepKind,
      idempotencyKey: step.idempotencyKey,
      rollbackRefs: step.rollbackRefs,
      compensationResult: step.compensationResult
    })),
    metadata: input.metadata
  }));

  return cleanObject<OmegaDurableTaskCompensationReceipt>({
    protocol: OMEGA_DURABLE_TASK_COMPENSATION_PROTOCOL,
    taskId,
    epochId,
    at,
    fingerprint,
    compensated: steps.length,
    steps,
    summary: steps.length === 0
      ? `No rollback-backed durable-task steps needed compensation for ${taskId}/${epochId}.`
      : `Compensated ${steps.length} rollback-backed durable-task step${steps.length === 1 ? "" : "s"} for ${taskId}/${epochId}.`,
    metadata: input.metadata
  });
}

/** The default journal key of a step: `dtsk-` plus a hash of the task, epoch and step ids, and of `tenancy` when given. */
export function omegaDurableTaskStepIdempotencyKey(input: {
  readonly taskId: string; readonly epochId: string; readonly stepId: string;
  readonly tenancy?: OmegaDurableTaskStepTenancy; // see OmegaDurableTaskStepTenancy: none, or every id absent, adds nothing
}): string {
  const fingerprint = stableFingerprint({
    taskId: requiredText(input.taskId, "taskId"),
    epochId: requiredText(input.epochId, "epochId"),
    stepId: requiredText(input.stepId, "stepId"),
    ...omegaDurableTaskKeyTenancy(restrictingField(input, "tenancy", "The durable step key input")) // its own tenancy only: an inherited one keys another tenant's step
  });
  return `dtsk-${fingerprint.slice(0, 24)}`;
}

export function omegaDurableTaskEpochReceiptToJson(receipt: OmegaDurableTaskEpochReceipt): JsonObject {
  return cleanObject(receipt);
}

export function omegaDurableTaskCompensationReceiptToJson(receipt: OmegaDurableTaskCompensationReceipt): JsonObject {
  return cleanObject(receipt);
}

export function omegaDurableTaskMemoryWriteReceiptToJson(receipt: OmegaDurableTaskMemoryWriteReceipt): JsonObject {
  return cleanObject(receipt);
}

export function omegaDurableTaskSchedulePlanToJson(plan: OmegaDurableTaskSchedulePlan): JsonObject {
  return cleanObject(plan);
}

export function omegaDurableTaskDueRunReceiptToJson(receipt: OmegaDurableTaskDueRunReceipt): JsonObject {
  return cleanObject(receipt);
}

export function omegaDurableTaskRecoveryPlanToJson(plan: OmegaDurableTaskRecoveryPlan): JsonObject {
  return cleanObject(plan);
}

export function omegaDurableTaskRecoveryExecutionToJson(execution: OmegaDurableTaskRecoveryExecution): JsonObject {
  return cleanObject(execution);
}

/** The idempotency key of a recovery action: `<planId>::<taskId>::<epochId>::<action>`. */
export function omegaDurableTaskRecoveryActionKey(action: OmegaDurableTaskRecoveryAction): string {
  return [
    requiredText(action.planId, "planId"),
    requiredText(action.taskId, "taskId"),
    requiredText(action.epochId, "epochId"),
    normalizeRecoveryActionKind(action.action)
  ].join("::");
}

export function isOmegaDurableTaskSchedulePlan(value: unknown): value is OmegaDurableTaskSchedulePlan {
  return isJsonObject(value)
    && value.protocol === OMEGA_DURABLE_TASK_SCHEDULE_PROTOCOL
    && typeof value.planId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.scheduleId === "string"
    && typeof value.taskId === "string"
    && typeof value.due === "boolean"
    && isJsonObject(value.dueState);
}

export function parseOmegaDurableTaskSchedulePlan(value: unknown): OmegaDurableTaskSchedulePlan {
  if (!isOmegaDurableTaskSchedulePlan(value)) {
    throw new Error("Value is not a valid omega-durable-task-schedule/v0 artifact.");
  }
  return value;
}

export function isOmegaDurableTaskDueRunReceipt(value: unknown): value is OmegaDurableTaskDueRunReceipt {
  return isJsonObject(value)
    && value.protocol === OMEGA_DURABLE_TASK_SCHEDULE_RUN_PROTOCOL
    && typeof value.receiptId === "string"
    && typeof value.fingerprint === "string"
    && isJsonObject(value.counts)
    && Array.isArray(value.records);
}

export function parseOmegaDurableTaskDueRunReceipt(value: unknown): OmegaDurableTaskDueRunReceipt {
  if (!isOmegaDurableTaskDueRunReceipt(value)) {
    throw new Error("Value is not a valid omega-durable-task-schedule-run/v0 artifact.");
  }
  return value;
}

export function isOmegaDurableTaskRecoveryExecution(value: unknown): value is OmegaDurableTaskRecoveryExecution {
  return isJsonObject(value)
    && value.protocol === OMEGA_DURABLE_TASK_RECOVERY_EXECUTION_PROTOCOL
    && typeof value.executionId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.action === "string"
    && typeof value.decision === "string";
}

export function parseOmegaDurableTaskRecoveryExecution(value: unknown): OmegaDurableTaskRecoveryExecution {
  if (!isOmegaDurableTaskRecoveryExecution(value)) {
    throw new Error("Value is not a valid omega-durable-task-recovery-execution/v0 artifact.");
  }
  return value;
}

function omegaDurableTaskRecoveryActionFromPlan(
  plan: OmegaDurableTaskRecoveryPlan,
  at: string,
  metadata: JsonObject | undefined
): OmegaDurableTaskRecoveryAction {
  return normalizeOmegaDurableTaskRecoveryAction({
    taskId: plan.taskId,
    epochId: plan.epochId,
    planId: plan.planId,
    planFingerprint: plan.fingerprint,
    action: recoveryActionKindForDecision(plan.decision),
    decision: plan.decision,
    recoveryStatus: plan.recoveryStatus,
    at,
    ...(plan.nextStepId !== undefined ? { nextStepId: plan.nextStepId } : {}),
    ...(plan.resumeFromSequence !== undefined ? { resumeFromSequence: plan.resumeFromSequence } : {}),
    pendingStepIds: plan.pendingStepIds,
    rollbackStepIds: plan.rollbackStepIds,
    failedStepIds: plan.failedStepIds,
    unsafeStartedStepIds: plan.unsafeStartedStepIds,
    reasons: plan.reasons,
    ...(metadata !== undefined ? { metadata } : {})
  });
}

function normalizeOmegaDurableTaskRecoveryAction(action: OmegaDurableTaskRecoveryAction): OmegaDurableTaskRecoveryAction {
  return cleanObject<OmegaDurableTaskRecoveryAction>({
    taskId: requiredText(action.taskId, "taskId"),
    epochId: requiredText(action.epochId, "epochId"),
    planId: requiredText(action.planId, "planId"),
    planFingerprint: requiredText(action.planFingerprint, "planFingerprint"),
    action: normalizeRecoveryActionKind(action.action),
    decision: normalizeRecoveryDecision(action.decision),
    recoveryStatus: normalizeRecoveryStatus(action.recoveryStatus),
    at: requiredText(action.at, "at"),
    nextStepId: optionalText(action.nextStepId),
    resumeFromSequence: action.resumeFromSequence,
    pendingStepIds: uniqueStrings(action.pendingStepIds),
    rollbackStepIds: uniqueStrings(action.rollbackStepIds).sort(),
    failedStepIds: uniqueStrings(action.failedStepIds).sort(),
    unsafeStartedStepIds: uniqueStrings(action.unsafeStartedStepIds).sort(),
    reasons: uniqueStrings(action.reasons),
    metadata: action.metadata
  });
}

function recoveryActionKindForDecision(decision: OmegaDurableTaskRecoveryDecision): OmegaDurableTaskRecoveryActionKind {
  switch (decision) {
    case "start":
    case "resume":
    case "restart":
      return "queue_epoch";
    case "needs_compensation":
      return "request_compensation";
    case "needs_review":
      return "request_review";
    case "terminal":
      return "mark_terminal";
  }
}

function normalizeRecoveryActionKind(value: OmegaDurableTaskRecoveryActionKind): OmegaDurableTaskRecoveryActionKind {
  if (
    value === "queue_epoch" ||
    value === "request_compensation" ||
    value === "request_review" ||
    value === "mark_terminal"
  ) {
    return value;
  }
  throw new Error(`Unknown durable-task recovery action kind: ${String(value)}.`);
}

function normalizeRecoveryDecision(value: OmegaDurableTaskRecoveryDecision): OmegaDurableTaskRecoveryDecision {
  if (
    value === "start" ||
    value === "resume" ||
    value === "restart" ||
    value === "needs_compensation" ||
    value === "needs_review" ||
    value === "terminal"
  ) {
    return value;
  }
  throw new Error(`Unknown durable-task recovery decision: ${String(value)}.`);
}

function normalizeRecoveryStatus(value: OmegaDurableTaskRecoveryStatus): OmegaDurableTaskRecoveryStatus {
  if (value === "ready" || value === "degraded" || value === "blocked") {
    return value;
  }
  throw new Error(`Unknown durable-task recovery status: ${String(value)}.`);
}

function normalizeOmegaDurableTaskSchedule(input: PlanOmegaDurableTaskScheduleInput): OmegaDurableTaskSchedule {
  const base = input.schedule;
  const taskId = requiredText(input.taskId ?? base?.taskId, "taskId");
  const scheduleId = optionalText(input.scheduleId ?? base?.scheduleId) ?? `${taskId}-schedule`;
  const cadence = normalizeOmegaDurableTaskScheduleCadence(input.cadence ?? base?.cadence ?? "manual");
  const intervalMs = input.intervalMs ?? base?.intervalMs;
  if (intervalMs !== undefined) {
    assertPositiveIntervalMs(intervalMs);
  }
  if (cadence === "interval" && intervalMs === undefined) {
    throw new Error("Omega durable-task interval schedules require a positive intervalMs.");
  }
  const lastRunAt = optionalText(input.lastRunAt ?? base?.lastRunAt);
  const lastEpochId = optionalText(input.lastEpochId ?? base?.lastEpochId);
  const epochPrefix = optionalText(input.epochPrefix ?? base?.epochPrefix);
  const expectedStepIds = uniqueStrings(input.expectedStepIds ?? base?.expectedStepIds ?? []);
  const metadata = input.metadata !== undefined || base?.metadata !== undefined
    ? { ...(base?.metadata ?? {}), ...(input.metadata ?? {}) }
    : undefined;
  return cleanObject<OmegaDurableTaskSchedule>({
    protocol: OMEGA_DURABLE_TASK_SCHEDULE_PROTOCOL,
    scheduleId,
    taskId,
    cadence,
    intervalMs,
    lastRunAt,
    lastEpochId,
    epochPrefix,
    expectedStepIds,
    metadata
  });
}

function normalizeOmegaDurableTaskScheduleCadence(value: OmegaDurableTaskScheduleCadence): OmegaDurableTaskScheduleCadence {
  if (
    value === "manual" ||
    value === "interval" ||
    value === "hourly" ||
    value === "daily" ||
    value === "weekly" ||
    value === "release"
  ) {
    return value;
  }
  throw new Error(`Unknown durable-task schedule cadence: ${String(value)}.`);
}

function omegaDurableTaskScheduleIntervalMs(schedule: OmegaDurableTaskSchedule): number {
  const intervalMs = omegaDurableTaskScheduleOptionalIntervalMs(schedule);
  if (intervalMs === undefined) {
    throw new Error(`Omega durable-task schedule cadence ${schedule.cadence} does not have an interval.`);
  }
  return intervalMs;
}

function omegaDurableTaskScheduleOptionalIntervalMs(schedule: OmegaDurableTaskSchedule): number | undefined {
  if (schedule.intervalMs !== undefined) {
    assertPositiveIntervalMs(schedule.intervalMs);
    return schedule.intervalMs;
  }
  if (schedule.cadence === "hourly") {
    return 60 * 60 * 1_000;
  }
  if (schedule.cadence === "daily") {
    return 24 * 60 * 60 * 1_000;
  }
  if (schedule.cadence === "weekly") {
    return 7 * 24 * 60 * 60 * 1_000;
  }
  return undefined;
}

function assertPositiveIntervalMs(value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error("Omega durable-task schedule intervalMs must be a positive number.");
  }
}

function omegaDurableTaskScheduleReasons(
  schedule: OmegaDurableTaskSchedule,
  dueState: OmegaDurableTaskScheduleDueState
): readonly string[] {
  switch (dueState.reason) {
    case "forced":
      return [`Schedule ${schedule.scheduleId} was forced due for task ${schedule.taskId}.`];
    case "manual":
      return [`Schedule ${schedule.scheduleId} is manual and only runs when forced or explicitly queued.`];
    case "release_event":
      return [`Schedule ${schedule.scheduleId} waits for an external release event.`];
    case "never_run":
      return [`Schedule ${schedule.scheduleId} has no prior run; first epoch is due.`];
    case "interval_elapsed":
      return [`Schedule ${schedule.scheduleId} interval elapsed; next epoch is due.`];
    case "not_due":
      return [`Schedule ${schedule.scheduleId} is not due until ${dueState.nextRunAt ?? "the next interval"}.`];
  }
}

function omegaDurableTaskDueRunRecordFromPlan(input: {
  readonly plan: OmegaDurableTaskSchedulePlan;
  readonly scheduleRunKey: string;
  readonly queued: boolean;
  readonly alreadyQueued: boolean;
  readonly reasons?: readonly string[];
}): OmegaDurableTaskDueRunRecord {
  return cleanObject<OmegaDurableTaskDueRunRecord>({
    scheduleId: input.plan.scheduleId,
    taskId: input.plan.taskId,
    planId: input.plan.planId,
    planFingerprint: input.plan.fingerprint,
    scheduleRunKey: input.scheduleRunKey,
    due: input.plan.due,
    dueReason: input.plan.dueReason,
    queued: input.queued,
    alreadyQueued: input.alreadyQueued,
    nextEpochId: input.plan.nextEpochId,
    reasons: input.reasons ?? input.plan.reasons
  });
}

function omegaDurableTaskScheduleEpochTimestamp(
  dueState: OmegaDurableTaskScheduleDueState,
  generatedAt: string
): string {
  if (dueState.reason === "interval_elapsed" && dueState.nextRunAt !== undefined) {
    return dueState.nextRunAt;
  }
  return generatedAt;
}

function timestampSlug(value: string): string {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new Error("Omega durable-task schedule timestamp must be a valid ISO timestamp.");
  }
  return new Date(parsed).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function sortedRecoveryJournalRecords(records: readonly OmegaDurableTaskJournalRecord[]): OmegaDurableTaskJournalRecord[] {
  return [...records].sort((left, right) =>
    journalSequence(left) - journalSequence(right)
    || left.updatedAt.localeCompare(right.updatedAt)
    || left.stepId.localeCompare(right.stepId)
    || left.idempotencyKey.localeCompare(right.idempotencyKey)
  );
}

function recoveryStepState(
  record: OmegaDurableTaskJournalRecord,
  fallbackSequence: number,
  nowMs: number,
  staleAfterMs: number
): OmegaDurableTaskRecoveryStepState {
  const updatedMs = Date.parse(record.updatedAt);
  const idleMs = Number.isFinite(updatedMs) && Number.isFinite(nowMs) ? Math.max(0, nowMs - updatedMs) : 0;
  const stale = record.status === "started" && idleMs > staleAfterMs;
  return cleanObject<OmegaDurableTaskRecoveryStepState>({
    stepId: record.stepId,
    stepKind: record.stepKind,
    idempotencyKey: record.idempotencyKey,
    status: record.status,
    sequence: journalSequence(record) || fallbackSequence,
    idleMs,
    stale,
    replayable: record.status === "succeeded" && (record.stepKind === "activity" || record.stepKind === "memory_write"),
    rollbackBacked: record.status === "succeeded" && record.rollbackRefs !== undefined,
    journalRecordId: record.recordId,
    updatedAt: record.updatedAt
  });
}

function omegaDurableTaskRecoveryStepStateToJson(step: OmegaDurableTaskRecoveryStepState): JsonObject {
  return cleanObject<JsonObject>({
    stepId: step.stepId,
    stepKind: step.stepKind,
    idempotencyKey: step.idempotencyKey,
    status: step.status,
    sequence: step.sequence,
    idleMs: step.idleMs,
    stale: step.stale,
    replayable: step.replayable,
    rollbackBacked: step.rollbackBacked,
    journalRecordId: step.journalRecordId,
    updatedAt: step.updatedAt
  });
}

function omegaDurableTaskMemoryWriteJournalInput(input: {
  readonly lease: ContextLease;
  readonly actorAgentId?: string;
  readonly record: OmegaDurableTaskMemoryRecordInput;
  readonly consolidation?: OmegaDurableTaskMemoryWriteConsolidationOptions;
}): JsonObject {
  return cleanObject<JsonObject>({
    protocol: OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL,
    leaseId: input.lease.id,
    actorAgentId: input.actorAgentId,
    leaseRefs: input.lease.refs.map((ref) => ({
      kind: ref.kind,
      id: ref.id,
      uri: ref.uri
    })),
    record: input.record,
    consolidation: input.consolidation !== undefined
      ? {
          enabled: input.consolidation.enabled !== false,
          reviewerId: input.consolidation.reviewerId,
          reviewEvidenceRefs: input.consolidation.reviewEvidenceRefs !== undefined ? [...input.consolidation.reviewEvidenceRefs] : undefined,
          evalEvidenceRefs: input.consolidation.evalEvidenceRefs !== undefined ? [...input.consolidation.evalEvidenceRefs] : undefined,
          rehearsalEvidenceRefs: input.consolidation.rehearsalEvidenceRefs !== undefined ? [...input.consolidation.rehearsalEvidenceRefs] : undefined,
          requireEvalEvidence: input.consolidation.requireEvalEvidence,
          requireRehearsalEvidence: input.consolidation.requireRehearsalEvidence,
          requireActionRehearsal: input.consolidation.requireActionRehearsal,
          allowSourceSnapshotDrift: input.consolidation.allowSourceSnapshotDrift,
          metadata: input.consolidation.metadata
        }
      : undefined
  });
}

function omegaDurableTaskMemoryWriteReceiptFromJournal(input: {
  readonly record: OmegaDurableTaskJournalRecord;
  readonly at: string;
  readonly replayed: boolean;
  readonly metadata?: JsonObject;
}): OmegaDurableTaskMemoryWriteReceipt {
  const result = isJsonObject(input.record.result) ? input.record.result : undefined;
  return createOmegaDurableTaskMemoryWriteReceipt({
    taskId: input.record.taskId,
    epochId: input.record.epochId,
    stepId: input.record.stepId,
    idempotencyKey: input.record.idempotencyKey,
    at: input.at,
    status: input.record.status === "failed" ? "failed" : "succeeded",
    replayed: input.replayed,
    journalRecordId: input.record.recordId,
    ...(result !== undefined ? { result } : {}),
    ...(input.record.error !== undefined ? { error: input.record.error } : {}),
    ...(input.record.rollbackRefs !== undefined ? { rollbackRefs: input.record.rollbackRefs } : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : input.record.metadata !== undefined ? { metadata: input.record.metadata } : {})
  });
}

function createOmegaDurableTaskMemoryWriteReceipt(input: {
  readonly taskId: string;
  readonly epochId: string;
  readonly stepId: string;
  readonly idempotencyKey: string;
  readonly at: string;
  readonly status: OmegaDurableTaskMemoryWriteStatus;
  readonly replayed: boolean;
  readonly journalRecordId?: string;
  readonly result?: JsonObject;
  readonly error?: string;
  readonly memoryRecord?: MemoryRecord;
  readonly leaseReview?: SharedMemoryLeaseReview;
  readonly rollbackRefs?: OmegaDurableTaskJournalRollbackRefs;
  readonly rollbackBundle?: MemorySnapshotBundle;
  readonly metadata?: JsonObject;
}): OmegaDurableTaskMemoryWriteReceipt {
  const fingerprint = stableFingerprint(cleanObject<JsonObject>({
    protocol: OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL,
    taskId: input.taskId,
    epochId: input.epochId,
    stepId: input.stepId,
    idempotencyKey: input.idempotencyKey,
    status: input.status,
    result: input.result,
    error: input.error,
    rollbackRefs: input.rollbackRefs,
    metadata: input.metadata
  }));
  return cleanObject<OmegaDurableTaskMemoryWriteReceipt>({
    protocol: OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL,
    taskId: input.taskId,
    epochId: input.epochId,
    stepId: input.stepId,
    idempotencyKey: input.idempotencyKey,
    at: input.at,
    status: input.status,
    replayed: input.replayed,
    fingerprint,
    journalRecordId: input.journalRecordId,
    result: input.result,
    error: input.error,
    memoryRecord: input.memoryRecord,
    leaseReview: input.leaseReview,
    rollbackRefs: input.rollbackRefs,
    rollbackBundle: input.rollbackBundle,
    summary: input.status === "succeeded"
      ? `Durable memory_write ${input.stepId} succeeded for ${input.taskId}/${input.epochId}.`
      : `Durable memory_write ${input.stepId} failed for ${input.taskId}/${input.epochId}: ${input.error ?? "unknown error"}.`,
    metadata: input.metadata
  });
}

function rollbackBundleMap(
  bundles: ReadonlyMap<string, MemorySnapshotBundle> | readonly MemorySnapshotBundle[] | undefined
): ReadonlyMap<string, MemorySnapshotBundle> {
  if (bundles === undefined) {
    return new Map<string, MemorySnapshotBundle>();
  }
  if (typeof (bundles as ReadonlyMap<string, MemorySnapshotBundle>).get === "function") {
    return bundles as ReadonlyMap<string, MemorySnapshotBundle>;
  }
  return new Map((bundles as readonly MemorySnapshotBundle[]).map((bundle) => [bundle.id, bundle]));
}

function stepReceiptFromJournal(
  record: OmegaDurableTaskJournalRecord,
  sequence: number,
  replayed: boolean
): OmegaDurableTaskEpochStepReceipt {
  return cleanObject<OmegaDurableTaskEpochStepReceipt>({
    protocol: OMEGA_DURABLE_TASK_STEP_PROTOCOL,
    stepId: record.stepId,
    stepKind: record.stepKind,
    sequence,
    idempotencyKey: record.idempotencyKey,
    status: record.status === "failed" ? "failed" : "succeeded",
    replayed,
    journalRecordId: record.recordId,
    result: record.result,
    error: record.error,
    rollbackRefs: record.rollbackRefs,
    metadata: record.metadata
  });
}

function createEpochReceipt(input: {
  readonly taskId: string;
  readonly epochId: string;
  readonly at: string;
  readonly steps: readonly OmegaDurableTaskEpochStepReceipt[];
  readonly metadata?: JsonObject;
}): OmegaDurableTaskEpochReceipt {
  const failed = input.steps.filter((step) => step.status === "failed").length;
  const counts: OmegaDurableTaskEpochCounts = {
    total: input.steps.length,
    succeeded: input.steps.filter((step) => step.status === "succeeded").length,
    failed,
    replayed: input.steps.filter((step) => step.replayed).length,
    journaled: input.steps.filter((step) => step.journalRecordId !== undefined).length
  };
  const status: OmegaDurableTaskEpochStatus = failed > 0 ? "failed" : "succeeded";
  const fingerprint = stableFingerprint(cleanObject<JsonObject>({
    protocol: OMEGA_DURABLE_TASK_EPOCH_PROTOCOL,
    taskId: input.taskId,
    epochId: input.epochId,
    status,
    steps: input.steps.map((step) => ({
      stepId: step.stepId,
      stepKind: step.stepKind,
      sequence: step.sequence,
      idempotencyKey: step.idempotencyKey,
      status: step.status,
      result: step.result,
      error: step.error,
      rollbackRefs: step.rollbackRefs
    })),
    metadata: input.metadata
  }));
  return cleanObject<OmegaDurableTaskEpochReceipt>({
    protocol: OMEGA_DURABLE_TASK_EPOCH_PROTOCOL,
    taskId: input.taskId,
    epochId: input.epochId,
    at: input.at,
    status,
    fingerprint,
    counts,
    steps: input.steps,
    summary: status === "succeeded"
      ? `Durable task ${input.taskId}/${input.epochId} succeeded across ${counts.total} step${counts.total === 1 ? "" : "s"}.`
      : `Durable task ${input.taskId}/${input.epochId} failed after ${counts.succeeded} succeeded step${counts.succeeded === 1 ? "" : "s"}.`,
    metadata: input.metadata
  });
}

function journalSequence(record: OmegaDurableTaskJournalRecord): number {
  return numericMetadata(record.metadata, "sequence") ?? 0;
}

function numericMetadata(metadata: JsonObject | undefined, key: string): number | undefined {
  const value = metadata?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter((value) => value.length > 0))];
}

function requiredText(value: string | undefined, field: string): string {
  const trimmed = optionalText(value);
  if (trimmed === undefined) {
    throw new Error(`Omega durable task requires a non-empty ${field}.`);
  }
  return trimmed;
}

function optionalText(value: string | undefined): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function cleanObject<T = JsonObject>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)) as unknown as T;
  }
  if (!isJsonObject(value)) {
    return value as T;
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => [key, cleanObject(item)])
  ) as T;
}

/**
 * The id a consolidated `memory_write` step gives its record: `mem_durable_` and 24 hex digits of a sha256 of the
 * step (task, epoch, step and idempotency key) and of the tenancy the record is written under. Two tenants that run
 * a step under the same names on one store, one after the other and each with its own journal, therefore write two
 * records. The id used to cover the step alone, so the second tenant's write replaced the first tenant's record. The
 * record input's own `id` is never used (see {@link omegaDurableTaskMemoryRecordFields}).
 *
 * A record already stored under that step-only id keeps it when its tenancy is exactly this one, so re-running a
 * step that wrote it before the id covered the tenancy replaces it instead of adding a copy. A record under that id
 * in any other tenancy is never the target.
 */
function omegaDurableTaskMemoryRecordId(
  step: { readonly taskId: string; readonly epochId: string; readonly stepId: string; readonly idempotencyKey: string },
  record: OmegaDurableTaskMemoryRecordInput,
  sourceBundle: MemorySnapshotBundle
): string {
  const stepIdentity = { taskId: step.taskId, epochId: step.epochId, stepId: step.stepId, idempotencyKey: step.idempotencyKey };
  const stepOnlyId = `mem_durable_${stableFingerprint(stepIdentity).slice(0, 24)}`;
  const tenancy = omegaDurableTaskMemoryRecordTenancy(record);
  const earlier = sourceBundle.records.find((candidate) => candidate.id === stepOnlyId);
  if (earlier !== undefined && stableStringify(omegaDurableTaskMemoryRecordTenancy(earlier)) === stableStringify(tenancy)) {
    return stepOnlyId;
  }
  return `mem_durable_${stableFingerprint({ ...stepIdentity, tenancy }).slice(0, 24)}`;
}

/**
 * The tenancy a record is written under: its scope and its agent, owner, organization, workspace and session ids,
 * an absent id as `null`. These are the tenant fields the consolidation planner's duplicate key compares.
 */
function omegaDurableTaskMemoryRecordTenancy(
  record: Pick<MemoryRecord, "scope" | "agentId" | "ownerId" | "orgId" | "workspaceId" | "sessionId">
): JsonObject {
  return {
    scope: record.scope,
    agentId: recordScopeField(record, "agentId") ?? null, // the record's own ids only (P-POLL B2)
    ownerId: recordScopeField(record, "ownerId") ?? null,
    orgId: recordScopeField(record, "orgId") ?? null,
    workspaceId: recordScopeField(record, "workspaceId") ?? null,
    sessionId: recordScopeField(record, "sessionId") ?? null
  };
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, JsonValue>)[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The record a consolidated `memory_write` step plans: the input without an `id`, `createdAt` or `updatedAt`.
 * `OmegaDurableTaskMemoryRecordInput` has none of them, but a `MemoryRecord` read back from a store is assignable to
 * it, and the consolidation planner keeps an input's own id. A step given another tenant's record, re-scoped to its
 * own tenancy, would then have replaced that tenant's record under its id. Without them the step's tenancy-bound id
 * (see {@link omegaDurableTaskMemoryRecordId}) is always the one used, and the record is created at the step's time.
 */
function omegaDurableTaskMemoryRecordFields(record: OmegaDurableTaskMemoryRecordInput): OmegaDurableTaskMemoryRecordInput {
  const dropped = new Set(["id", "createdAt", "updatedAt"]);
  return Object.fromEntries(Object.entries(record).filter(([key]) => !dropped.has(key))) as unknown as OmegaDurableTaskMemoryRecordInput;
}

/**
 * The tenancy a step's default journal key covers (see `omegaDurableTaskStepIdempotencyKey`). A `memory_write` step's
 * is its record's: its scope and its organization, owner, workspace, agent and session ids. Any other step's is the
 * epoch's `tenancy`, when the epoch names one. An absent id counts as `null`, and a tenancy whose every field is
 * absent adds nothing, so the key is the task, epoch and step ids' alone, as earlier versions computed it.
 */
export interface OmegaDurableTaskStepTenancy {
  /** A `memory_write` step's record scope. */
  readonly scope?: MemoryRecord["scope"];
  /** The organization. */
  readonly orgId?: string;
  /** The owner (a user id). */
  readonly ownerId?: string;
  /** The workspace. */
  readonly workspaceId?: string;
  /** The agent. */
  readonly agentId?: string;
  /** The session. */
  readonly sessionId?: string;
}

/** The field `RunOmegaDurableTaskEpochInput` takes to name the tenant an epoch runs for. */
export interface OmegaDurableTaskEpochTenancyInput {
  /**
   * The tenant this epoch runs for: its organization, and the owner, workspace, agent and session ids that bind it. A
   * step's default key covers it (a `memory_write` step's, its record's tenancy), and each entry records it as
   * `metadata.tenancy`: a step refuses an entry under its key of another tenancy (`OmegaDurableTaskEpochTenancyError`,
   * `operation: "run"`). Replay, plan and compensate given it keep an entry whose every tenancy matches, drop another
   * tenant's, and refuse an entry they cannot place or more than one tenancy. Unset: the old keys, and no filter; set on
   * an epoch journaled without it: new keys. Name it on every epoch, replay, plan and compensate of a shared journal.
   */
  readonly tenancy?: OmegaDurableTaskStepTenancy;
}

/** The `tenancy` a default key hashes: nothing without one, or when its every field is absent. */
function omegaDurableTaskKeyTenancy(tenancy: OmegaDurableTaskStepTenancy | undefined): { readonly tenancy?: JsonObject } {
  if (tenancy === undefined || tenancy === null) {
    return {};
  }
  const field = (value: unknown): JsonValue => (value === undefined ? null : value as JsonValue);
  const normalized: JsonObject = {
    scope: field(tenancyField(tenancy, "scope")), // the tenancy's own fields only (P-POLL B2)
    orgId: field(tenancyField(tenancy, "orgId")),
    ownerId: field(tenancyField(tenancy, "ownerId")),
    workspaceId: field(tenancyField(tenancy, "workspaceId")),
    agentId: field(tenancyField(tenancy, "agentId")),
    sessionId: field(tenancyField(tenancy, "sessionId"))
  };
  return Object.values(normalized).every((value) => value === null) ? {} : { tenancy: normalized };
}

/** A record's tenancy as a step tenancy: its scope and its organization, owner, workspace, agent and session ids. */
function omegaDurableTaskRecordStepTenancy(
  record: Pick<MemoryRecord, "scope" | "agentId" | "ownerId" | "orgId" | "workspaceId" | "sessionId">
): OmegaDurableTaskStepTenancy {
  assertOmegaDurableTaskRecordCopiesItsIds(record); return { // the ids a copy of the record holds, or a TypeError (KI829-R1b): before any key, check or write
    scope: record.scope,
    ...(recordScopeField(record, "orgId") !== undefined ? { orgId: recordScopeField(record, "orgId")! } : {}), // own ids only (P-POLL B2)
    ...(recordScopeField(record, "ownerId") !== undefined ? { ownerId: recordScopeField(record, "ownerId")! } : {}),
    ...(recordScopeField(record, "workspaceId") !== undefined ? { workspaceId: recordScopeField(record, "workspaceId")! } : {}),
    ...(recordScopeField(record, "agentId") !== undefined ? { agentId: recordScopeField(record, "agentId")! } : {}),
    ...(recordScopeField(record, "sessionId") !== undefined ? { sessionId: recordScopeField(record, "sessionId")! } : {})
  };
}

/** The tenancy of the record a journaled `memory_write` entry wrote: its input's `record`, else its result's record. */
function omegaDurableTaskJournaledRecordTenancy(entry: OmegaDurableTaskJournalRecord): OmegaDurableTaskStepTenancy | undefined {
  const candidates = [isJsonObject(entry.input) ? entry.input.record : undefined, isJsonObject(entry.result) ? entry.result.memoryRecord : undefined];
  for (const candidate of candidates) {
    if (isJsonObject(candidate) && typeof ownField(candidate, "scope") === "string") {
      return omegaDurableTaskRecordStepTenancy(candidate as unknown as MemoryRecord);
    }
  }
  return undefined;
}

/**
 * The default journal key of a `memory_write` step: `omegaDurableTaskStepIdempotencyKey` with its record's tenancy, so
 * a journal two tenants share never replays one tenant's step, or its record, to the other. A step an earlier version
 * journaled under the key without the tenancy keeps that key when the record that entry holds (its input's `record`,
 * or its result's record) has exactly this tenancy: re-running it replays it, or is refused, as before. An entry of
 * another tenancy, or one that names no record, is never used: the step runs under its own key.
 */
async function omegaDurableTaskMemoryWriteStepKey(
  journal: OmegaDurableTaskJournalStore,
  ids: { readonly taskId: string; readonly epochId: string; readonly stepId: string },
  record: OmegaDurableTaskMemoryRecordInput
): Promise<string> {
  const tenancy = omegaDurableTaskRecordStepTenancy(record);
  const key = omegaDurableTaskStepIdempotencyKey({ ...ids, tenancy });
  const legacyKey = omegaDurableTaskStepIdempotencyKey(ids);
  if (legacyKey === key || await journal.get(key) !== undefined) {
    return key;
  }
  const legacy = await journal.get(legacyKey);
  const journaled = legacy?.stepKind === "memory_write" ? omegaDurableTaskJournaledRecordTenancy(legacy) : undefined;
  const same = journaled !== undefined &&
    stableStringify(omegaDurableTaskKeyTenancy(journaled)) === stableStringify(omegaDurableTaskKeyTenancy(tenancy));
  return same ? legacyKey : key;
}

/**
 * The default journal key of an epoch's step: a `memory_write` step with its write spec covers its record's tenancy
 * (see {@link omegaDurableTaskMemoryWriteStepKey}); any other step covers the epoch's `tenancy`, when it names one.
 */
async function omegaDurableTaskEpochStepKey(
  input: RunOmegaDurableTaskEpochInput,
  step: OmegaDurableTaskStepDefinition,
  ids: { readonly taskId: string; readonly epochId: string; readonly stepId: string }
): Promise<string> {
  if (step.stepKind === "memory_write" && step.memoryWrite !== undefined) {
    return omegaDurableTaskMemoryWriteStepKey(input.journal, ids, step.memoryWrite.record);
  }
  const tenancy = epochTenancyField(input); // the epoch's own tenancy only
  return omegaDurableTaskStepIdempotencyKey({ ...ids, ...(tenancy !== undefined ? { tenancy } : {}) });
}

/**
 * The idempotency key a consolidated `memory_write` step names its record after: its journal key, except that the
 * default key with the record's tenancy stands for the key earlier versions used (the task, epoch and step ids'
 * alone). The record id covers the tenancy itself ({@link omegaDurableTaskMemoryRecordId}), so it stays the id those
 * versions minted, and a record they wrote under the step-only id is still the one this step re-writes.
 */
function omegaDurableTaskMemoryRecordIdKey(input: {
  readonly taskId: string;
  readonly epochId: string;
  readonly stepId: string;
  readonly idempotencyKey: string;
  readonly record: OmegaDurableTaskMemoryRecordInput;
}): string {
  const ids = { taskId: input.taskId, epochId: input.epochId, stepId: input.stepId };
  const tenancyKey = omegaDurableTaskStepIdempotencyKey({ ...ids, tenancy: omegaDurableTaskRecordStepTenancy(input.record) });
  return input.idempotencyKey === tenancyKey ? omegaDurableTaskStepIdempotencyKey(ids) : input.idempotencyKey;
}

/**
 * The organization a `memory_write` step's undo restores for: the `orgId` of the record the step wrote (its result's
 * `memoryRecord`). A rollback bundle whose fingerprint does not cover `orgId` (one an earlier version saved) restores a
 * record naming an organization only when it names this one (the `orgId` of `MemorySnapshotRestoreOptions`).
 */
function omegaDurableTaskCompensationOrg(record: { readonly result?: JsonValue }): { readonly orgId?: string } {
  const memoryRecord = isJsonObject(record.result) ? record.result.memoryRecord : undefined;
  const orgId = isJsonObject(memoryRecord) ? memoryRecord.orgId : undefined;
  return typeof orgId === "string" ? { orgId } : {};
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite this file by line number).
import { ownField } from "./own-fields.js";
// Lead ruling 192 (PPOLL-DECLARED, the close-out repair check's MEDIUM): the tenancy a step key, a record id or an entry's
// metadata.tenancy covers reads by rule R (declared-field.ts restrictingField): an id only a Proxy's get trap answers is
// refused, never read as absent, which would give two tenants' steps the untenanted key.
import { restrictingField } from "./declared-field.js";
/** The epoch's `tenancy`, by rule R. */
function epochTenancyField(input: RunOmegaDurableTaskEpochInput): OmegaDurableTaskStepTenancy | undefined { return restrictingField(input, "tenancy", "The durable task epoch input"); }
/** A field of a step tenancy (scope, organization, owner, workspace, agent, session), by rule R. */
function tenancyField<K extends keyof OmegaDurableTaskStepTenancy>(tenancy: OmegaDurableTaskStepTenancy, key: K): OmegaDurableTaskStepTenancy[K] | undefined { return restrictingField(tenancy, key, "The durable step's tenancy"); }
/** A tenant id of a memory_write step's record, by rule R. */
function recordScopeField<K extends "agentId" | "ownerId" | "orgId" | "workspaceId" | "sessionId">(record: Pick<MemoryRecord, K>, key: K): MemoryRecord[K] | undefined { return restrictingField(record, key, "The memory_write step's record"); }

/** The filter of replay, plan and compensate: the organization, owner and workspace ids of an epoch input's `tenancy`, each read by rule R as the step key reads it; `{}`, the no-organization filter, for a `tenancy` that names none of them. */
async function omegaDurableTaskTenantEntries(
  input: OmegaDurableTaskEpochTenancyInput & { readonly journal: OmegaDurableTaskJournalStore },
  operation: "replay" | "plan" | "compensate",
  taskId: string,
  epochId: string
): Promise<OmegaDurableTaskJournalRecord[]> {
  const tenancy = restrictingField(input, "tenancy", "The durable task epoch input");
  const keep = omegaDurableTaskTenancyFilter(tenancy === undefined || tenancy === null ? undefined : omegaDurableTaskTenancyIds(tenancy, ["orgId", "ownerId", "workspaceId"]), operation, taskId, epochId); // each id by rule R, the stamp's reader (KI829-R1b); one that names none filters too (KI829-R1)
  return keep(await input.journal.list({ taskId, epochId }));
}

/**
 * Refuses a `memory_write` record whose organization, owner, workspace, agent or session id the step key and the run
 * check read (by rule R, `recordScopeField`: a non-enumerable own id, or one a class's prototype or an `Object.create`
 * base holds, counts) but a copy of the record does not hold: the memory write and the journaled record copy its own
 * enumerable fields, so such a record would be written and journaled naming no organization while its key and check
 * name one, and a replay that names no organization would read it (KI829-R1b). `omegaDurableTaskRecordStepTenancy` calls
 * it, so the step's key, its pre-write check and a direct `applyOmegaDurableTaskMemoryWriteStep` throw a `TypeError`
 * before anything is written; a plain record, or one whose ids are own enumerable getters, passes.
 */
function assertOmegaDurableTaskRecordCopiesItsIds(record: object): void {
  const copy: Record<string, unknown> = { ...record };
  for (const field of ["orgId", "ownerId", "workspaceId", "agentId", "sessionId"] as const) {
    const read = recordScopeField(record as Pick<MemoryRecord, typeof field>, field);
    if (read !== undefined && read !== null && !(Object.prototype.hasOwnProperty.call(copy, field) && copy[field] === read)) {
      throw new TypeError(`The memory_write step's record holds ${field} where a copy of it does not (a non-enumerable property, or one a class or base object holds): Omega refuses it rather than write the record without it. Give the record ${field} as its own enumerable field.`);
    }
  }
}

// Imports are hoisted; this one sits last so the lines above keep the numbers the docs cite.
import { maskedEventErrorText } from "./known-value-error-text.js";

/**
 * A record-scoped rollback bundle for a consolidated `memory_write` step: it holds only `priorRecords` (the record the
 * step's write replaces, or none), so the compensator's record-scoped branch undoes that one write and leaves every other
 * record of the store as it is, and a receipt that returns the bundle carries no other tenant's records.
 */
function omegaDurableTaskRecordScopedRollbackBundle(priorRecords: readonly MemoryRecord[], label: string, metadata: JsonObject): MemorySnapshotBundle {
  return createMemorySnapshotBundle({
    snapshot: createMemoryVersionSnapshot({ records: priorRecords, blocks: [], label, metadata }),
    records: priorRecords,
    blocks: [],
    links: [],
    operations: [],
    metadata
  });
}

/**
 * Puts back `prior`, the record a durable `memory_write` step replaced under the same id. A direct step's record is
 * `put`, as before. A consolidated step's write replaced the record in place, also on a store whose `put` gives every
 * record a new id (the in-memory, file and SQLite stores), where a `put` would add a copy and leave the step's record.
 * So when the store still holds the id, the record's content, kind, tags, importance and metadata are written back
 * through the store's `update`, which keeps the id (and screens the write and sets a new `updatedAt`, as any update
 * does). A store without `update` is refused before anything is written, rather than left holding a copy.
 */
async function omegaDurableTaskPutBackPriorRecord(memory: MemoryConnector, prior: MemoryRecord, actor: MemoryOperationActor, consolidated: boolean, stepId: string): Promise<void> {
  if (!consolidated || (await readDurableMemoryRecordById(memory, prior.id)) === undefined) {
    await memory.put(prior, { actor });
    return;
  }
  const update = (memory as { readonly update?: (id: string, patch: MemoryRecordUpdate, opts?: { readonly actor?: MemoryOperationActor }) => Promise<MemoryRecord | undefined> }).update;
  if (typeof update !== "function") {
    throw new Error(`Durable memory_write step ${stepId} replaced record ${prior.id} in place, and this memory store has no update() to put the earlier record back under its id; nothing was undone for this step.`);
  }
  const patch: MemoryRecordUpdate = { content: prior.content, importance: prior.importance, tags: [...prior.tags], metadata: prior.metadata ?? {}, ...(prior.kind !== undefined ? { kind: prior.kind } : {}) };
  if ((await update.call(memory, prior.id, patch, { actor })) === undefined) {
    throw new Error(`Durable memory_write step ${stepId} could not put record ${prior.id} back: the store's update() found no record it may change under that id.`);
  }
}

/**
 * The apply result a consolidated `memory_write` step journals and returns, cut to the step's own record. The apply
 * compares and restores the whole store, so its diff lists every record, block and link of every tenant (each with a
 * label taken from its content) and its restored snapshot names every record and block; the step's result keeps only
 * the entries of the record it wrote, and the counts.
 */
function omegaDurableTaskStepScopedApplyResultJson(applyResult: JsonObject, recordId: string): JsonObject {
  const ownRecord = (item: JsonValue) => isJsonObject(item) && item.id === recordId;
  const none = () => false;
  const scoped = (entities: JsonValue | undefined, keep: (item: JsonValue) => boolean): JsonValue | undefined => isJsonObject(entities)
    ? Object.fromEntries(Object.entries(entities).map(([status, items]) => [status, Array.isArray(items) ? items.filter(keep) : items]))
    : entities;
  const { diff, restoredSnapshot } = applyResult;
  return cleanObject<JsonObject>({
    ...applyResult,
    diff: isJsonObject(diff) ? cleanObject<JsonObject>({ ...diff, records: scoped(diff.records, ownRecord), blocks: scoped(diff.blocks, none), links: scoped(diff.links, none) }) : diff,
    restoredSnapshot: isJsonObject(restoredSnapshot) ? scoped(restoredSnapshot, (item) => ownRecord(item)) : restoredSnapshot
  });
}

import type { MemoryOperationActor, MemoryRecordUpdate } from "@omega/memory/stores";


const OMEGA_MEMORY_CONSOLIDATION_RECORD_HOOK = Symbol.for("omega.memory.consolidationRecordHook");
const OMEGA_MEMORY_RECORD_SCOPED_BUNDLE_SYMBOL = Symbol.for("omega.memory.recordScopedBundle");

interface OmegaMemoryConsolidationRecordHook {
  readonly readUnlogged: (recordId: string) => Promise<MemoryRecord | undefined>;
}

function getOmegaMemoryConsolidationRecordHook(
  memory: MemoryConnector
): OmegaMemoryConsolidationRecordHook | undefined {
  if (Object.hasOwn(memory, "exportSnapshot") || Object.hasOwn(memory, "restoreSnapshot")) {
    return undefined;
  }
  const hook = (memory as unknown as Record<symbol, OmegaMemoryConsolidationRecordHook | undefined>)[
    OMEGA_MEMORY_CONSOLIDATION_RECORD_HOOK
  ];
  return hook !== undefined && typeof hook.readUnlogged === "function" ? hook : undefined;
}

async function readOmegaDurableTaskConsolidationRecord(
  memory: MemoryConnector,
  recordId: string
): Promise<MemoryRecord | undefined> {
  const hook = getOmegaMemoryConsolidationRecordHook(memory);
  if (hook !== undefined) {
    return await hook.readUnlogged(recordId);
  }
  return await readDurableMemoryRecordById(memory, recordId);
}

async function readOmegaDurableTaskConsolidationSourceBundle(
  input: ApplyOmegaDurableTaskMemoryWriteStepInput & {
    readonly taskId: string;
    readonly epochId: string;
    readonly stepId: string;
  },
  durableMetadata: JsonObject,
  step: { readonly taskId: string; readonly epochId: string; readonly stepId: string; readonly idempotencyKey: string }
): Promise<MemorySnapshotBundle> {
  const label = `durable-memory-write-consolidation-source:${input.taskId}:${input.epochId}:${input.stepId}`;
  const hook = getOmegaMemoryConsolidationRecordHook(input.memory);
  if (hook === undefined) {
    return await input.memory.exportSnapshot({
      label,
      includeOperations: true,
      metadata: cleanObject<JsonObject>({
        ...durableMetadata,
        capturedFor: OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL,
        capturedBy: "memory_consolidation_receipt"
      })
    });
  }
  const stepIdentity = {
    taskId: step.taskId,
    epochId: step.epochId,
    stepId: step.stepId,
    idempotencyKey: step.idempotencyKey
  };
  const stepOnlyId = `mem_durable_${stableFingerprint(stepIdentity).slice(0, 24)}`;
  const tenancy = omegaDurableTaskMemoryRecordTenancy(input.record);
  const earlier = await hook.readUnlogged(stepOnlyId);
  let priorRecord: MemoryRecord | undefined;
  if (
    earlier !== undefined &&
    stableStringify(omegaDurableTaskMemoryRecordTenancy(earlier)) === stableStringify(tenancy)
  ) {
    priorRecord = earlier;
  } else {
    const tenancyId = `mem_durable_${stableFingerprint({ ...stepIdentity, tenancy }).slice(0, 24)}`;
    priorRecord = await hook.readUnlogged(tenancyId);
  }
  const priorRecords = priorRecord === undefined ? [] : [priorRecord];
  const metadata = cleanObject<JsonObject>({
    ...durableMetadata,
    capturedFor: OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL,
    capturedBy: "memory_consolidation_receipt"
  });
  const bundle = createMemorySnapshotBundle({
    snapshot: createMemoryVersionSnapshot({
      records: priorRecords,
      blocks: [],
      operations: [],
      label,
      metadata
    }),
    records: priorRecords,
    blocks: [],
    links: [],
    operations: [],
    metadata
  });
  Object.defineProperty(bundle, OMEGA_MEMORY_RECORD_SCOPED_BUNDLE_SYMBOL, { value: true });
  return bundle;
}
