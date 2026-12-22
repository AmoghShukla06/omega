import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { hostname as osHostname } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { withFileStoreLock } from "./file-store-lock.js";
import { encodeStoreText, readStoreText, recordStoreWrite } from "./store-encryption.js";
import { modelRequestDispatchState, retryAfterMsFromHeaders } from "./model-provider-http-error.js";
import { isModelTransportFinal, modelErrorHttpStatus } from "./model-retry.js";
import { createOneKeyGatewayAttemptRecord, isOneKeyResendForbidden } from "./one-key-gateway-evidence.js";
import { isProviderMaskRefusal } from "./provider-secret-mask.js";
import { OpenAIResponsesMcpApprovalRequiredError } from "./openai-responses-mcp.js";
import { createId, nowIso } from "./id.js";
import { InMemoryTraceSink, traceEvent } from "./tracing.js";
import { resolveDefaultTraceSink } from "./default-trace-sink.js";
import { DURABLE_RUN_MIN_HEARTBEAT_MS, DurableRunSupervision, stopMessage } from "./runs-supervision.js";
import {
  DurableRunLeaseFence,
  type DurableRunFencedWrite,
  type DurableRunLease,
  type DurableRunLeaseStore
} from "./runs-lease-fencing.js";
import type { AgentSpec, GuardrailOutcome, JsonObject, RunInput, RunOutput, TraceSink } from "./types.js";
import { withoutDurableRunSignal } from "./runs-file-input.js";
import { isRegisteredReadOnlyTool, recordsSideEffect, responseRecordsServerToolUse } from "./runs-side-effects.js";
import { DurableAttemptSpend, attemptRetryRefusal } from "./runs-attempt-budget.js";
import { REMOTE_EFFECTS_RETRY_REFUSAL, attemptRemoteEffectsRetryRefusal, errorProvesAttemptReplaySafe, errorRecordsRemoteMcpCalls } from "./runs-remote-effects.js";
import {
  DURABLE_RUN_PAUSE_REQUEST_KEY,
  durableRunPauseRequestFromMetadata,
  withDurableRunPauseProbe,
  type DurableRunPauseProbe
} from "./runs-pause.js";
export { InMemoryDurableRunLeaseStore, type DurableRunLease, type DurableRunLeaseStore } from "./runs-lease-fencing.js";
import { OMEGA_HANDOFF_TOOL_NAME, type OmegaRuntime, type RuntimeTurnCommittedHandler } from "./runtime.js";
import { ownField } from "./own-fields.js";
import { InMemoryOmegaDurableTaskJournalStore, type OmegaDurableTaskJournalStore, type OmegaDurableTaskJournalRecord } from "./durable-task-journal-store.js";
import {
  omegaDurableTaskRecoveryActionKey,
  omegaDurableTaskScheduleRunKey,
  type OmegaDurableTaskDueRunQueueContext,
  type OmegaDurableTaskDueRunQueuePort,
  type OmegaDurableTaskRecoveryAction,
  type OmegaDurableTaskRecoveryActionPort,
  type OmegaDurableTaskSchedulePlan
} from "./durable-task.js";

export type DurableRunStatus =
  | "queued"
  | "running"
  | "paused"
  | "waiting_for_input"
  | "succeeded"
  | "failed"
  | "cancelled";

export interface DurableRunCheckpoint {
  readonly id: string;
  readonly status: DurableRunStatus;
  readonly reason: string;
  readonly createdAt: string;
  readonly metadata?: JsonObject;
}

export interface DurableRunRecord {
  readonly id: string;
  readonly agent: AgentSpec;
  readonly input: RunInput;
  readonly status: DurableRunStatus;
  readonly sessionId: string;
  readonly traceId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly output?: RunOutput;
  readonly runtimeRunId?: string;
  readonly runtimeTraceId?: string;
  readonly error?: string;
  readonly checkpoints: readonly DurableRunCheckpoint[];
  readonly metadata?: JsonObject;
}

export interface DurableRunCreate {
  readonly agent: AgentSpec;
  readonly input: RunInput;
  readonly status?: DurableRunStatus;
  readonly metadata?: JsonObject;
}

export interface DurableRunPatch {
  readonly status?: DurableRunStatus;
  readonly input?: RunInput;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly output?: RunOutput;
  readonly runtimeRunId?: string;
  readonly runtimeTraceId?: string;
  readonly error?: string;
  readonly metadata?: JsonObject;
}

export interface DurableRunStore {
  create(run: DurableRunCreate): Promise<DurableRunRecord>;
  get(id: string): Promise<DurableRunRecord | undefined>;
  list(status?: DurableRunStatus): Promise<DurableRunRecord[]>;
  update(id: string, patch: DurableRunPatch): Promise<DurableRunRecord>;
  checkpoint(id: string, checkpoint: Omit<DurableRunCheckpoint, "id" | "createdAt">): Promise<DurableRunRecord>;
  /**
   * Atomically refuse running/terminal records, append a checkpoint, and park the run before tracing.
   * Built-in stores use the claim lock; custom stores without this keep the non-atomic fallback.
   */
  park?(id: string, status: "paused" | "waiting_for_input", reason: string, metadata?: JsonObject): Promise<DurableRunRecord>;
  /**
   * Optional atomic heartbeat: refresh updatedAt only while this running claim still owns the run.
   * Return the current record even when the claim changed, so supervision can stop the old worker.
   * The built-in stores implement this under the same lock as claim and recovery.
   */
  heartbeat?(id: string, expectedStartedAt: string | undefined): Promise<DurableRunRecord | undefined>;
}

export interface DurableRunClaimResult {
  readonly previous: DurableRunRecord;
  readonly claimed: DurableRunRecord;
}

/** Optional stronger store contract: implement this to make read-check-update claim atomic. */
export interface DurableRunClaimStore extends DurableRunStore {
  /** When supplied, expectedStatus must also match under the write lock (queue workers require queued). */
  claim(id: string, patch: DurableRunPatch, expectedStatus?: DurableRunStatus): Promise<DurableRunClaimResult>;
}

/**
 * Optional stronger store contract: put a stale running run back in the queue only if it is still the
 * same claim. Several workers that find one orphan at once then recover it once, and a worker that
 * saw the run running cannot push a run that has finished since back to queued.
 */
export interface DurableRunRecoverStore extends DurableRunStore {
  /**
   * Requeue run `id` with the checkpoint and patch, only if it is `running` and its `startedAt` is
   * `expectedStartedAt`. When `staleBefore` is supplied (epoch milliseconds), the latest liveness
   * must still be at or before that cutoff under the write lock. Returns `undefined` on a mismatch.
   */
  recoverStale(
    id: string,
    expectedStartedAt: string | undefined,
    checkpoint: Omit<DurableRunCheckpoint, "id" | "createdAt">,
    patch: DurableRunPatch,
    staleBefore?: number
  ): Promise<DurableRunRecord | undefined>;
}

/**
 * Decides, from every stored record, whether a new run would be a duplicate. Must be a pure,
 * synchronous function of the records: stores call it while they hold their write lock.
 */
export type DurableRunDuplicateCheck = (records: readonly DurableRunRecord[]) => boolean;

/**
 * Optional stronger store contract: check-then-create as one step, so two processes that share
 * the store cannot both create a run for the same key. The built-in memory, file and SQLite
 * stores implement it; for a store without it, the check and the create are two steps.
 */
export interface DurableRunCreateIfAbsentStore extends DurableRunStore {
  /** Create the run unless `isDuplicate(records)` is true; returns `undefined` when it is. */
  createIfAbsent(run: DurableRunCreate, isDuplicate: DurableRunDuplicateCheck): Promise<DurableRunRecord | undefined>;
}

export class DurableRunClaimError extends Error {
  constructor(
    readonly runId: string,
    readonly status: DurableRunStatus
  ) {
    super(
      status === "cancelled"
        ? `Durable run ${runId} is cancelled and cannot be claimed.`
        : `Durable run ${runId} is ${status} and cannot be claimed.`
    );
    this.name = "DurableRunClaimError";
  }
}

// ---------------------------------------------------------------------------
// Recovered boundary — metadata key carried on a recovered run record naming
// the durable-task journal sequence the previous holder had last persisted.
// It is a HINT only: runs.ts copies it onto the recovered record and into the
// runtime input metadata, and nothing in Omega reads it back. Dispatch still
// re-runs the agent from scratch. A caller-built epoch runner may read it; if
// that runner drives runOmegaDurableTaskEpoch against the same journal, the
// already-succeeded steps are skipped by the journal's idempotency keys, not
// by this hint (runOmegaDurableTaskEpoch takes no resume sequence).
// ---------------------------------------------------------------------------

/**
 * Metadata key written onto a recovered-stale run record, and onto the runtime
 * input metadata when that record is dispatched again (informational; see above).
 * Value: a JsonObject with `resumeFromSequence` (number) and optionally
 * `nextStepId` (string) copied from the previous run's durable-task metadata.
 */
export const OMEGA_DURABLE_RUN_RECOVERED_BOUNDARY_KEY = "recoveredBoundary" as const;

export interface DurableRunRecoveredBoundary {
  /** Sequence number of the last durable-task step known to have succeeded. */
  readonly resumeFromSequence: number;
  /** Optional step id of the next pending step (informational for callers). */
  readonly nextStepId?: string;
}

// ---------------------------------------------------------------------------

const TURN_KEY = "omegaDurableTurn";
const JOURNAL_KEY = "omegaDurableToolEntry";
const CLAIM_KEY = "omegaDurableClaim";
const TURN_GENERATION = "omegaDurableConversation";
const MAX_TURN_BYTES = 1024 * 1024;
type CommittedTurn = Parameters<RuntimeTurnCommittedHandler>[0] & { readonly toolResults?: RunOutput["toolResults"] };

function privateCheckpoint(checkpoint: Pick<DurableRunCheckpoint, "status" | "metadata">): boolean {
  return checkpoint.status === "running" && checkpoint.metadata !== undefined &&
    (Object.hasOwn(checkpoint.metadata, TURN_KEY) || Object.hasOwn(checkpoint.metadata, JOURNAL_KEY));
}

function sameClaim(record: DurableRunRecord, claim: DurableRunRecord): boolean {
  return record.status === "running" && record.startedAt === claim.startedAt &&
    metadataString(record.metadata, CLAIM_KEY) === metadataString(claim.metadata, CLAIM_KEY);
}

// A patch or checkpoint a dispatch writes for the claim it holds. Every store applies it through
// patchDurableRunRecord or checkpointDurableRunRecord under its write lock, and those refuse it there
// with a DurableRunClaimError when the run is not that claim's running record any more.
const claimFences = new WeakMap<object, DurableRunRecord>();

function claimFenced<T extends object>(write: T, claim: DurableRunRecord | undefined): T {
  if (claim !== undefined) claimFences.set(write, claim);
  return write;
}

function assertClaimFence(current: DurableRunRecord, write: object): void {
  const claim = claimFences.get(write);
  if (claim !== undefined && !sameClaim(current, claim)) throw new DurableRunClaimError(current.id, current.status);
}

/** Run a claim-fenced store write; undefined when the store refused it for a superseded claim. */
async function underClaim<T>(claim: DurableRunRecord | undefined, write: () => Promise<T>): Promise<T | undefined> {
  try {
    return await write();
  } catch (error) {
    if (claim !== undefined && error instanceof DurableRunClaimError) return undefined;
    throw error;
  }
}

function lastDurableTurn(record: DurableRunRecord, generation: string): CommittedTurn | undefined {
  const last = [...record.checkpoints].reverse().find(c => privateCheckpoint(c) && metadataString(c.metadata, TURN_GENERATION) === generation && Object.hasOwn(c.metadata!, TURN_KEY));
  const data = last?.metadata && ownField(last.metadata, TURN_KEY);
  return data != null && Array.isArray(ownField(data, "messages")) ? data as unknown as CommittedTurn : undefined;
}

// Use the run store's encryption, locking and storage lifetime rather than an unprotected side file.
// The normal journal enforces entry identity and legal transitions, including on reconstruction.
async function durableTurnJournal(record: DurableRunRecord, generation: string,
  save: (reason: string, data: JsonObject) => Promise<void>): Promise<OmegaDurableTaskJournalStore> {
  const cache = new InMemoryOmegaDurableTaskJournalStore();
  for (const cp of record.checkpoints) {
    const entry = cp.metadata && ownField(cp.metadata, JOURNAL_KEY);
    if (privateCheckpoint(cp) && metadataString(cp.metadata, TURN_GENERATION) === generation && entry != null) {
      await cache.save(entry as unknown as OmegaDurableTaskJournalRecord);
    }
  }
  return { get: key => cache.get(key), list: filter => cache.list(filter), save: async input => {
    const entry = await cache.save(input);
    await save("Runtime tool journal entry.", { [JOURNAL_KEY]: entry as unknown as JsonObject });
    return entry;
  } };
}

/**
 * Opt in to retrying a failed runtime invocation; the first invocation counts as attempt one. Retry is
 * default-deny: a failed attempt is re-queued only when its error or cause chain carries a positive retryable
 * class ({@link Retryable}, an HTTP 429, a 5xx with `replaySafe: true`, or a model request proven not sent)
 * and no terminal mark. Any other failure, a plain `Error` included, fails the run.
 */
export interface DurableRunRetryOptions {
  readonly maxAttempts: number;
  readonly backoffMs?: number;
  readonly backoffFactor?: number;
  readonly maxBackoffMs?: number;
  /** A process-local veto. A worker without the submitting controller's predicate fails closed. */
  readonly nonRetryable?: (error: unknown) => boolean;
}

/** The most a provider Retry-After can delay the next attempt of a durable run; larger values are clamped to it. */
export const MAX_DURABLE_RUN_RETRY_AFTER_MS = 900_000;

/** Throw to make a run failure terminal even when run-level retry is enabled. */
export class NonRetryable extends Error {
  override readonly name = "NonRetryable";
}

/**
 * Throw (or put in a failure's cause chain) to let run-level retry re-queue the run. Retry is default-deny: a
 * failure earns another attempt only through this class, an HTTP 429, a 5xx marked `replaySafe: true`, or a model
 * request proven not sent, and any terminal mark in the same chain (such as {@link NonRetryable}) wins.
 */
export class Retryable extends Error {
  override readonly name = "Retryable";
  constructor(message?: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** Options for `new DurableRunController(...)`. */
export interface DurableRunControllerOptions {
  /** Retry policy; a policy already stored on the run takes precedence over worker defaults. */
  readonly retry?: DurableRunRetryOptions;
  /** The runtime that executes each dispatched run (`runtime.run(agent, input)`). */
  readonly runtime: OmegaRuntime;
  /** Where run records live. Default: a new `InMemoryDurableRunStore`, which a restart loses; use a file or SQLite store to survive one. */
  readonly store?: DurableRunStore;
  /** Receives the `run.*` lifecycle events (queued, dispatching, checkpointed, finished, failed). Default: the process's default trace sink. */
  readonly trace?: TraceSink;
  /**
   * Optional host-fenced lease store.  When provided, every claim writes a
   * lease and every stale-recovery check honours it: a live unexpired lease
   * held by ANY host blocks reclamation (fail-closed), including another worker on this host.
   *
   * Default: undefined — no lease enforcement.
   */
  readonly leaseStore?: DurableRunLeaseStore;
  /**
   * How long (in ms) a claimed lease is valid before it can be reclaimed by
   * another host.  Defaults to 5 minutes.  Only relevant when `leaseStore`
   * is provided.
   */
  readonly leaseTtlMs?: number;
  /**
   * How often a worker that is running a dispatched run renews its lease (with a `leaseStore`)
   * and refreshes the active claim's durable liveness (on stores with atomic heartbeat support).
   * It also checks the run record, so cancellation or a changed claim stops the old worker.
   * Default: a third of `leaseTtlMs` with a `leaseStore`, otherwise 5000 ms; values under 10 are raised to 10.
   * A run taken by `dispatchNext` with `recoverStaleAfterMs` of 30 ms or more (a `DurableRunWorker` with it) heartbeats
   * at least every third of that threshold, so a worker with the same threshold does not recover it.
   */
  readonly heartbeatIntervalMs?: number;
  /**
   * Deadline for one dispatch of a run, in ms: past it the runtime call is aborted and the run
   * fails. A run's own `maxDurationMs` (see `DurableRunSubmitOptions`) wins. Default: no deadline.
   */
  readonly maxRunDurationMs?: number;
}

/** Options for `DurableRunController.submit` and `start`. */
export interface DurableRunSubmitOptions {
  /** Retry policy; a policy already stored on the run takes precedence over worker defaults. */
  readonly retry?: DurableRunRetryOptions;
  /** Create the run `paused` instead of `queued`: no worker picks it up until `resume`. `start` then returns without dispatching. Default: `false`. */
  readonly paused?: boolean;
  /** Why, recorded on the `run.queued` event and, for a paused run, on its checkpoint. Default for a paused run: `Submitted in paused state.` */
  readonly reason?: string;
  /** Free-form JSON stored on the run record (and on the paused checkpoint). */
  readonly metadata?: JsonObject;
  /**
   * Deadline for each dispatch of this run, in ms; stored on the record as the
   * `durableRunMaxDurationMs` metadata key. Default: the controller's `maxRunDurationMs`.
   */
  readonly maxDurationMs?: number;
}

/** Options for `DurableRunController.resume`, which re-queues a paused or waiting run and dispatches it at once. */
export interface DurableRunResumeOptions extends DurableRunControlOptions {
  /** Replaces the run's stored input before it runs again, for example with the answer a waiting run needed. Default: the stored input. */
  readonly input?: RunInput;
  /** Free-form JSON recorded on the resume checkpoint and its trace event. */
  readonly metadata?: JsonObject;
}

/** Options for `DurableRunController.complete` and `fail`. */
export interface DurableRunCompleteOptions {
  /** Free-form JSON merged into the run record's metadata (and, for `fail`, into the `run.failed` event). */
  readonly metadata?: JsonObject;
}

/** Options for `DurableRunController.dispatch` and `claim`. */
export interface DurableRunDispatchOptions {
  /** The worker taking the run, recorded as `assignedWorkerId` (with `assignedAt`) in the run's metadata and on the trace event. */
  readonly workerId?: string;
  /** Free-form JSON merged into the run's metadata at claim. With a lease store, a `leaseHost` key names the lease's host instead of this machine's hostname. */
  readonly metadata?: JsonObject;
}

/** Options for `DurableRunController.dispatchNext` and `claimNext`. */
export interface DurableRunDispatchNextOptions extends DurableRunDispatchOptions {
  /** Retry policy; a policy already stored on the run takes precedence over worker defaults. */
  readonly retry?: DurableRunRetryOptions;
  /**
   * Before claiming, re-queue a `running` run whose latest valid `updatedAt` or `startedAt` is at least
   * this many ms old (one per call).
   * A run whose lease another host holds and has not let expire is skipped, and the next stale run is
   * recovered instead. The run this call dispatches heartbeats at least every third of this threshold
   * (when that third is 10 ms or more). Default: no recovery.
   */
  readonly recoverStaleAfterMs?: number;
}

/** Options for `new DurableRunWorker(...)`, a loop that dispatches queued runs. */
export interface DurableRunWorkerOptions {
  /** Retry policy; a policy already stored on the run takes precedence over worker defaults. */
  readonly retry?: DurableRunRetryOptions;
  /** The controller whose queued runs the worker takes. */
  readonly controller: DurableRunController;
  /** This worker's id, recorded on every run it takes. Default: a generated `worker_…` id. */
  readonly workerId?: string;
  /** How long `run()` waits between polls when the queue is empty. Default: 1000 ms; values under 50 are raised to 50. */
  readonly pollIntervalMs?: number;
  /**
   * `run()` stops with `idle-timeout` once the queue is empty and this many ms have passed since it
   * started. With neither this nor `maxRuns`, `run()` stops (`idle`) the first time the queue is empty.
   */
  readonly idleTimeoutMs?: number;
  /** `run()` stops with `max-runs` after dispatching this many runs. Default: no limit. */
  readonly maxRuns?: number;
  /** Number of runs to execute concurrently. Default: 1. */
  readonly concurrency?: number;
  /** Passed to every `dispatchNext`: re-queue a `running` run whose latest valid `updatedAt` or `startedAt` is at least this many ms old. With 30 ms or more, the worker's own runs heartbeat at least every third of it, so a worker with the same value does not recover them. Default: no recovery. */
  readonly recoverStaleAfterMs?: number;
  /** Free-form JSON merged into the metadata of every run this worker claims. */
  readonly metadata?: JsonObject;
}

export interface DurableRunWorkerResult {
  readonly workerId: string;
  readonly dispatched: number;
  readonly idlePolls: number;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly durationMs: number;
  readonly stoppedReason: "idle" | "idle-timeout" | "max-runs";
  readonly runs: readonly DurableRunRecord[];
}

export const OMEGA_DURABLE_TASK_RECOVERY_RUN_BINDING_PROTOCOL = "omega-durable-task-recovery-run-binding/v0" as const;
export const OMEGA_DURABLE_TASK_SCHEDULE_RUN_BINDING_PROTOCOL = "omega-durable-task-schedule-run-binding/v0" as const;

export interface DurableRunRecoveryActionResolverContext {
  readonly actionKey: string;
}

export interface DurableRunRecoveryActionRunBinding {
  readonly agent: AgentSpec;
  readonly input: RunInput;
  readonly paused?: boolean;
  readonly reason?: string;
  readonly metadata?: JsonObject;
}

export type DurableRunRecoveryActionResolver =
  (action: OmegaDurableTaskRecoveryAction, context: DurableRunRecoveryActionResolverContext) =>
    Promise<DurableRunRecoveryActionRunBinding | undefined> | DurableRunRecoveryActionRunBinding | undefined;

/** Options for `new DurableRunRecoveryActionScheduler(...)`. */
export interface DurableRunRecoveryActionSchedulerOptions {
  /** The controller the recovery runs are submitted to. */
  readonly controller: DurableRunController;
  /** Turns a recovery action into the agent and input to run. Returning `undefined` makes `applyRecoveryAction` throw. */
  readonly resolveRun: DurableRunRecoveryActionResolver;
}

export interface DurableRunDueTaskResolverContext {
  readonly scheduleRunKey: string;
}

/** What a `DurableRunDueTaskResolver` returns: the run to submit for one due schedule epoch. */
export interface DurableRunDueTaskRunBinding {
  /** The agent to run. */
  readonly agent: AgentSpec;
  /** The run input. The schedule keys are added to its metadata. */
  readonly input: RunInput;
  /** Submit the run paused instead of queued. Default: `false`. */
  readonly paused?: boolean;
  /** Why the run was queued. Default: `Queued durable-task schedule <id> epoch <epoch> because <due reason>.` */
  readonly reason?: string;
  /** Extra metadata for the run record; the schedule keys (`durableTaskScheduleRunKey` and others) win on a clash. */
  readonly metadata?: JsonObject;
}

export type DurableRunDueTaskResolver =
  (plan: OmegaDurableTaskSchedulePlan, context: DurableRunDueTaskResolverContext) =>
    Promise<DurableRunDueTaskRunBinding | undefined> | DurableRunDueTaskRunBinding | undefined;

/** Options for `new DurableRunDueTaskScheduler(...)`. */
export interface DurableRunDueTaskSchedulerOptions {
  /** The controller the due runs are submitted to. */
  readonly controller: DurableRunController;
  /** Turns a due schedule plan into the agent and input to run. Returning `undefined` makes `queueDueTask` throw. */
  readonly resolveRun: DurableRunDueTaskResolver;
  /**
   * How many runs one epoch may get in all. When every run for the epoch has failed and fewer than
   * this many exist, the next due check queues the epoch again. A cancelled run is never retried.
   * `1` keeps one run per epoch whatever its outcome. Default: 3.
   */
  readonly maxAttempts?: number;
}

export const DURABLE_RUN_DUE_TASK_DEFAULT_MAX_ATTEMPTS = 3;

export class InMemoryDurableRunStore implements DurableRunStore {
  private readonly records = new Map<string, DurableRunRecord>();

  async create(run: DurableRunCreate): Promise<DurableRunRecord> {
    const record = createDurableRunRecord(run);
    this.records.set(record.id, record);
    return record;
  }

  async get(id: string): Promise<DurableRunRecord | undefined> {
    return this.records.get(id);
  }

  async list(status?: DurableRunStatus): Promise<DurableRunRecord[]> {
    return Array.from(this.records.values())
      .filter((run) => !status || run.status === status)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async update(id: string, patch: DurableRunPatch): Promise<DurableRunRecord> {
    const current = requireKnownRun(this.records.get(id), id);
    const updated = patchDurableRunRecord(current, patch);
    this.records.set(id, updated);
    return updated;
  }

  async checkpoint(id: string, checkpoint: Omit<DurableRunCheckpoint, "id" | "createdAt">): Promise<DurableRunRecord> {
    const current = requireKnownRun(this.records.get(id), id);
    const updated = checkpointDurableRunRecord(current, checkpoint);
    this.records.set(id, updated);
    return updated;
  }

  async park(id: string, status: "paused" | "waiting_for_input", reason: string, metadata?: JsonObject): Promise<DurableRunRecord> {
    const parked = parkedDurableRunRecord(requireKnownRun(this.records.get(id), id), status, reason, metadata);
    this.records.set(id, parked);
    return parked;
  }

  async heartbeat(id: string, expectedStartedAt: string | undefined): Promise<DurableRunRecord> {
    const current = requireKnownRun(this.records.get(id), id);
    if (current.status !== "running" || current.startedAt !== expectedStartedAt) return current;
    const updated = patchDurableRunRecord(current, {});
    this.records.set(id, updated);
    return updated;
  }

  async claim(id: string, patch: DurableRunPatch, expectedStatus?: DurableRunStatus): Promise<DurableRunClaimResult> {
    const current = requireKnownRun(this.records.get(id), id);
    assertClaimable(current, expectedStatus);
    const claimed = patchDurableRunRecord(current, patch);
    this.records.set(id, claimed);
    return { previous: current, claimed };
  }

  async recoverStale(
    id: string,
    expectedStartedAt: string | undefined,
    checkpoint: Omit<DurableRunCheckpoint, "id" | "createdAt">,
    patch: DurableRunPatch,
    staleBefore?: number
  ): Promise<DurableRunRecord | undefined> {
    const recovered = recoveredDurableRunRecord(requireKnownRun(this.records.get(id), id), expectedStartedAt, checkpoint, patch, staleBefore);
    if (recovered !== undefined) this.records.set(id, recovered);
    return recovered;
  }

  async createIfAbsent(run: DurableRunCreate, isDuplicate: DurableRunDuplicateCheck): Promise<DurableRunRecord | undefined> {
    // No await between the check and the set: atomic within this process.
    if (isDuplicate(Array.from(this.records.values()))) {
      return undefined;
    }
    const record = createDurableRunRecord(run);
    this.records.set(record.id, record);
    return record;
  }
}

export class FileDurableRunStore implements DurableRunStore {
  private records = new Map<string, DurableRunRecord>();
  /** Entries in the file that are not run records (a newer version's, or hand-edited): kept on every rewrite. */
  private foreign: unknown[] = [];

  constructor(private readonly filePath: string) {}

  async create(run: DurableRunCreate): Promise<DurableRunRecord> {
    return withFileStoreLock(this.filePath, "durable run store", async () => {
      await this.load();
      const record = createDurableRunRecord(run);
      this.records.set(record.id, record);
      await this.flush();
      return record;
    });
  }

  // Reads take no lock, so they read into a map of their own: replacing `this.records` here could
  // land between a locked writer's change and its flush, and the flush would drop the change.
  async get(id: string): Promise<DurableRunRecord | undefined> {
    return (await this.readRecords()).get(id);
  }

  async list(status?: DurableRunStatus): Promise<DurableRunRecord[]> {
    return Array.from((await this.readRecords()).values())
      .filter((run) => !status || run.status === status)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async update(id: string, patch: DurableRunPatch): Promise<DurableRunRecord> {
    return withFileStoreLock(this.filePath, "durable run store", async () => {
      await this.load();
      const current = requireKnownRun(this.records.get(id), id);
      const updated = patchDurableRunRecord(current, patch);
      this.records.set(id, updated);
      await this.flush();
      return updated;
    });
  }

  async checkpoint(id: string, checkpoint: Omit<DurableRunCheckpoint, "id" | "createdAt">): Promise<DurableRunRecord> {
    return withFileStoreLock(this.filePath, "durable run store", async () => {
      await this.load();
      const current = requireKnownRun(this.records.get(id), id);
      const updated = checkpointDurableRunRecord(current, checkpoint);
      this.records.set(id, updated);
      await this.flush();
      return updated;
    });
  }

  async park(id: string, status: "paused" | "waiting_for_input", reason: string, metadata?: JsonObject): Promise<DurableRunRecord> {
    return withFileStoreLock(this.filePath, "durable run store", async () => {
      await this.load();
      const parked = parkedDurableRunRecord(requireKnownRun(this.records.get(id), id), status, reason, metadata);
      this.records.set(id, parked);
      await this.flush();
      return parked;
    });
  }

  async heartbeat(id: string, expectedStartedAt: string | undefined): Promise<DurableRunRecord> {
    return withFileStoreLock(this.filePath, "durable run store", async () => {
      await this.load();
      const current = requireKnownRun(this.records.get(id), id);
      if (current.status !== "running" || current.startedAt !== expectedStartedAt) return current;
      const updated = patchDurableRunRecord(current, {});
      this.records.set(id, updated);
      await this.flush();
      return updated;
    });
  }

  async claim(id: string, patch: DurableRunPatch, expectedStatus?: DurableRunStatus): Promise<DurableRunClaimResult> {
    return withFileStoreLock(this.filePath, "durable run store", async () => {
      await this.load();
      const current = requireKnownRun(this.records.get(id), id);
      assertClaimable(current, expectedStatus);
      const claimed = patchDurableRunRecord(current, patch);
      this.records.set(id, claimed);
      await this.flush();
      return { previous: current, claimed };
    });
  }

  async recoverStale(
    id: string,
    expectedStartedAt: string | undefined,
    checkpoint: Omit<DurableRunCheckpoint, "id" | "createdAt">,
    patch: DurableRunPatch,
    staleBefore?: number
  ): Promise<DurableRunRecord | undefined> {
    return withFileStoreLock(this.filePath, "durable run store", async () => {
      await this.load();
      const recovered = recoveredDurableRunRecord(requireKnownRun(this.records.get(id), id), expectedStartedAt, checkpoint, patch, staleBefore);
      if (recovered === undefined) return undefined;
      this.records.set(id, recovered);
      await this.flush();
      return recovered;
    });
  }

  async createIfAbsent(run: DurableRunCreate, isDuplicate: DurableRunDuplicateCheck): Promise<DurableRunRecord | undefined> {
    // Check and create under the store's cross-process file lock.
    return withFileStoreLock(this.filePath, "durable run store", async () => {
      await this.load();
      if (isDuplicate(Array.from(this.records.values()))) {
        return undefined;
      }
      const record = createDurableRunRecord(run);
      this.records.set(record.id, record);
      await this.flush();
      return record;
    });
  }

  /** Called only under the store lock. */
  private async load(): Promise<void> {
    const { records, foreign } = await this.readFile();
    this.records = records;
    this.foreign = foreign;
  }

  private async readRecords(): Promise<Map<string, DurableRunRecord>> {
    return (await this.readFile()).records;
  }

  private async readFile(): Promise<{ records: Map<string, DurableRunRecord>; foreign: unknown[] }> {
    let records = new Map<string, DurableRunRecord>();
    let foreign: unknown[] = [];
    try {
      const raw = JSON.parse(await readStoreText(this.filePath, "durable-runs")) as unknown;
      if (Array.isArray(raw)) {
        records = new Map(raw.filter(isDurableRunRecord).map(withoutDurableRunSignal).map((record) => [record.id, record]));
        foreign = raw.filter((entry) => !isDurableRunRecord(entry));
      }
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
    return { records, foreign };
  }

  private async flush(): Promise<void> {
    // Durable run records can hold chat transcripts (the chat-sessions store is a
    // FileDurableRunStore). Keep both the directory and the file owner-only so a
    // shared/multi-user machine can't read another user's session state.
    const dir = path.dirname(this.filePath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // mkdir's mode is unreliable (umask masking + recursive quirks), so tighten
    // the dir explicitly even if it pre-existed with looser perms.
    await chmod(dir, 0o700).catch(() => undefined);
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    const records = Array.from(this.records.values()).map(withoutDurableRunSignal).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const text = encodeStoreText(`${JSON.stringify([...records, ...this.foreign], null, 2)}\n`, { label: "durable-runs", file: this.filePath });
    await writeFile(tmpPath, text, { encoding: "utf8", mode: 0o600 });
    // writeFile's mode only applies on create; chmod guarantees 0600 even if a
    // stale tmp from this pid pre-existed with looser perms.
    await chmod(tmpPath, 0o600).catch(() => undefined);
    await rename(tmpPath, this.filePath);
    recordStoreWrite(text, { label: "durable-runs", file: this.filePath });
  }
}

export class DurableRunController {
  readonly runtime: OmegaRuntime;
  readonly store: DurableRunStore;
  readonly trace: TraceSink;
  readonly leaseStore: DurableRunLeaseStore | undefined;
  readonly leaseTtlMs: number;
  readonly heartbeatIntervalMs: number;
  readonly maxRunDurationMs: number | undefined;
  private readonly retry: DurableRunRetryOptions | undefined;
  private readonly retryBindings = new Map<string, DurableRunRetryOptions["nonRetryable"]>();
  private bindingSweep: ReturnType<typeof setTimeout> | undefined;
  /** Leases this controller wrote at claim, by run id, so its heartbeat can renew them. */
  private readonly heldLeases = new Map<string, DurableRunLease>();
  /** Runs this controller is dispatching right now, so cancel() can abort them. */
  private readonly supervised = new Map<string, DurableRunSupervision>();
  /** Caller abort signals of runs submitted through this controller (process-local, never stored). */
  private readonly callerSignals = new Map<string, { readonly signal: AbortSignal; readonly onAbort: () => void }>();
  /** The fenced outcome writes, under this controller's held leases (runs-lease-fencing.ts). */
  private readonly fence: DurableRunLeaseFence;

  constructor(options: DurableRunControllerOptions) {
    this.runtime = options.runtime;
    this.store = options.store ?? new InMemoryDurableRunStore();
    this.trace = options.trace ?? resolveDefaultTraceSink();
    this.leaseStore = options.leaseStore;
    if (this.leaseStore !== undefined && typeof this.leaseStore.withLease !== "function") {
      throw new Error("DurableRunLeaseStore must implement atomic withLease fencing.");
    }
    this.leaseTtlMs = options.leaseTtlMs ?? 300_000; // 5 minutes default
    this.heartbeatIntervalMs = Math.max(
      DURABLE_RUN_MIN_HEARTBEAT_MS,
      options.heartbeatIntervalMs ?? (this.leaseStore !== undefined ? Math.floor(this.leaseTtlMs / 3) : 5_000)
    );
    this.maxRunDurationMs = options.maxRunDurationMs;
    this.retry = ownField(options, "retry");
    if (this.retry !== undefined) initialRetryState(this.retry, this.store);
    this.fence = new DurableRunLeaseFence({
      leaseStore: this.leaseStore,
      held: this.heldLeases,
      trace: this.trace,
      readRun: (runId) => requireRun(this.store, runId),
      onLeaseLost: (runId) => this.supervised.get(runId)?.stop({ kind: "lease-lost" })
    });
  }

  async submit(agent: AgentSpec, input: RunInput, options: DurableRunSubmitOptions = {}): Promise<DurableRunRecord> {
    const retry = ownField(options, "retry") ?? this.retry;
    const record = await this.store.create(durableRunCreateFor(agent, input, options, retry, this.store));
    this.bindRetry(record.id, retry, input.signal);
    this.watchCallerSignal(record.id, input.signal);
    return this.afterSubmit(record, options);
  }

  /**
   * Like {@link submit}, but creates nothing when `isDuplicate` is true of the stored records, and
   * returns `undefined`. With a store that implements `createIfAbsent` (memory, file and SQLite do),
   * the check and the create are one step, safe across processes that share the store.
   */
  async submitIfAbsent(
    agent: AgentSpec,
    input: RunInput,
    isDuplicate: DurableRunDuplicateCheck,
    options: DurableRunSubmitOptions = {}
  ): Promise<DurableRunRecord | undefined> {
    const retry = ownField(options, "retry") ?? this.retry;
    const create = durableRunCreateFor(agent, input, options, retry, this.store);
    let record: DurableRunRecord | undefined;
    if (isDurableRunCreateIfAbsentStore(this.store)) {
      record = await this.store.createIfAbsent(create, isDuplicate);
    } else {
      record = isDuplicate(await this.store.list()) ? undefined : await this.store.create(create);
    }
    if (record !== undefined) {
      this.bindRetry(record.id, retry, input.signal);
      this.watchCallerSignal(record.id, input.signal);
    }
    return record === undefined ? undefined : this.afterSubmit(record, options);
  }

  private bindRetry(id: string, retry: DurableRunRetryOptions | undefined, signal: AbortSignal | undefined): void {
    if (retry === undefined) return;
    const predicate = ownField(retry, "nonRetryable");
    if (predicate === undefined && signal === undefined) return;
    this.retryBindings.set(id, predicate);
    this.scheduleBindingSweep();
  }

  // A remote worker can finish without calling back into the submitter. Reap only runs holding
  // process-local bindings; ordinary retry queues require neither a timer nor an in-process map.
  private scheduleBindingSweep(): void {
    if (this.bindingSweep !== undefined || !this.retryBindings.size) return;
    const timer = setTimeout(async () => {
      try {
        for (const id of this.retryBindings.keys()) {
          const record = await this.store.get(id);
          if (record === undefined || isTerminal(record.status)) this.releaseBindings(id);
        }
      } catch { /* A later sweep can recheck a temporarily unavailable store. */ }
      finally {
        if (this.bindingSweep === timer) { this.bindingSweep = undefined; this.scheduleBindingSweep(); }
      }
    }, 60_000);
    timer.unref?.();
    this.bindingSweep = timer;
  }

  private releaseBindings(id: string): void {
    this.unwatchCallerSignal(id);
    this.retryBindings.delete(id);
    if (!this.retryBindings.size && this.bindingSweep !== undefined) {
      clearTimeout(this.bindingSweep);
      this.bindingSweep = undefined;
    }
  }

  /**
   * Keep the caller's signal for dispatch in this process, whatever the store persists, and make
   * its abort durable: a run no worker here is running is written `cancelled` through cancel(id),
   * so a queued run never starts and a worker in another process stops at its next heartbeat.
   */
  private watchCallerSignal(id: string, signal: AbortSignal | undefined): void {
    if (signal === undefined) return;
    const onAbort = (): void => {
      if (this.supervised.has(id)) return; // the running supervision cancels it
      void this.cancel(id, "Cancelled by the caller's abort signal.", undefined, { actor: DURABLE_RUN_CALLER_ABORT_ACTOR }).catch(() => undefined);
    };
    this.callerSignals.set(id, { signal, onAbort });
    // An already-aborted signal is cancelled by dispatch, before the runtime starts.
    if (!signal.aborted) signal.addEventListener("abort", onAbort, { once: true });
  }

  /** Stop watching a run's caller signal; returns the signal when this controller held one. */
  private unwatchCallerSignal(id: string): AbortSignal | undefined {
    const watched = this.callerSignals.get(id);
    if (watched === undefined) return undefined;
    watched.signal.removeEventListener("abort", watched.onAbort);
    this.callerSignals.delete(id);
    return watched.signal;
  }

  private async afterSubmit(record: DurableRunRecord, options: DurableRunSubmitOptions): Promise<DurableRunRecord> {
    const agent = record.agent;
    await this.trace.record(
      traceEvent(record.traceId, record.id, "run.queued", {
        agentId: agent.id,
        sessionId: record.sessionId,
        paused: options.paused === true,
        ...(options.reason !== undefined ? { reason: options.reason } : {})
      })
    );
    if (options.paused) {
    await this.store.checkpoint(record.id, {
      status: "paused",
      reason: options.reason ?? "Submitted in paused state.",
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
    });
    await this.trace.record(
      traceEvent(record.traceId, record.id, "run.checkpointed", {
        status: "paused",
        reason: options.reason ?? "Submitted in paused state."
      })
    );
    await this.trace.record(
      traceEvent(record.traceId, record.id, "run.paused", {
          reason: options.reason ?? "Submitted in paused state."
        })
      );
    }
    return requireRun(this.store, record.id);
  }

  async start(agent: AgentSpec, input: RunInput, options: DurableRunSubmitOptions = {}): Promise<DurableRunRecord> {
    const record = await this.submit(agent, input, options);
    if (record.status === "paused") {
      return record;
    }
    return this.dispatch(record.id);
  }

  async dispatch(id: string, options: DurableRunDispatchOptions = {}): Promise<DurableRunRecord> {
    const claimed = await this.claim(id, options);
    return this.dispatchClaimed(claimed);
  }

  private async dispatchClaimed(
    claimed: DurableRunRecord,
    heartbeatIntervalMs: number = this.heartbeatIntervalMs,
    workerRetry: DurableRunRetryOptions | undefined = this.retry
  ): Promise<DurableRunRecord> {
    // Observe managed sends even when middleware replaces their errors. Separate requests within
    // this dispatch keep their own replay decisions; only a repeat of the entire run is vetoed.
    if (workerRetry !== undefined || retryStateOf(claimed) !== undefined) {
      const sends = createOneKeyGatewayAttemptRecord();
      return sends.run(() => this.executeClaim(claimed, heartbeatIntervalMs, workerRetry, sends.forbidden));
    }
    return this.executeClaim(claimed, heartbeatIntervalMs, undefined);
  }

  private async executeClaim(claimed: DurableRunRecord, heartbeatIntervalMs: number,
    workerRetry: DurableRunRetryOptions | undefined, sent?: () => boolean): Promise<DurableRunRecord> {
    // Forward the recovered-boundary hint if present (populated by recoverStaleRun)
    // separately from the agent transcript: caller-built epoch runners may consume this hint.
    const boundary = durableRunRecoveredBoundaryFromMetadata(claimed.metadata);
    const maxDurationMs = metadataPositiveNumber(claimed.metadata, DURABLE_RUN_MAX_DURATION_KEY) ?? this.maxRunDurationMs;
    const lease = this.heldLeases.get(claimed.id);
    const callerSignal = this.unwatchCallerSignal(claimed.id) ?? claimed.input.signal;
    const supervision = new DurableRunSupervision({
      runId: claimed.id,
      store: this.store,
      ...(claimed.startedAt !== undefined ? { startedAt: claimed.startedAt } : {}),
      leaseTtlMs: this.leaseTtlMs,
      heartbeatIntervalMs,
      ...(this.leaseStore !== undefined ? { leaseStore: this.leaseStore } : {}),
      ...(lease !== undefined ? { lease } : {}),
      ...(maxDurationMs !== undefined ? { maxDurationMs } : {}),
      ...(callerSignal !== undefined ? { signal: callerSignal } : {})
    });
    this.supervised.set(claimed.id, supervision);
    // Every journaled epoch this runtime call drives checks the probe before each step it would run, so
    // pause() on this claim takes effect at the next step boundary with no caller wiring (runs-pause.ts).
    const pauseProbe: DurableRunPauseProbe = {
      check: () => this.pauseRequestedFor(claimed.id, claimed.startedAt),
      fired: false
    };
    let runtimeReturned = false;
    // Set while a side-effecting tool from this attempt has no turn checkpoint saved after it. A new
    // attempt restarts from the last checkpoint and could repeat that effect, so the failure is terminal.
    let unsavedSideEffect = false;
    const attemptSpend = new DurableAttemptSpend();
    try {
      if (supervision.signal.aborted) throw supervision.signal.reason;
      const generation = metadataString(claimed.metadata, TURN_GENERATION) ?? claimed.id;
      const restored = lastDurableTurn(claimed, generation);
      // Older checkpoints carry only model-facing messages, not authoritative host tool results.
      const prior = restored && ownField(restored, "toolResults");
      const priorResults: RunOutput["toolResults"] = Array.isArray(prior) ? prior : [];
      const observed = [...priorResults];
      const save = async (reason: string, data: JsonObject): Promise<void> => {
        const append = async () => {
          supervision.signal.throwIfAborted();
          const latest = await requireRun(this.store, claimed.id);
          if (!sameClaim(latest, claimed)) return false;
          try {
            await this.store.checkpoint(claimed.id, { status: "running", reason, metadata: {
              [CLAIM_KEY]: metadataString(claimed.metadata, CLAIM_KEY)!, [TURN_GENERATION]: generation, ...data
            } });
          } catch (error) {
            if (error instanceof DurableRunClaimError) return false;
            throw error;
          }
          return true;
        };
        const saved = lease === undefined || this.leaseStore === undefined ? await append()
          : await this.leaseStore.withLease(claimed.id, lease.fenceToken, append);
        if (!saved) {
          supervision.stop({ kind: "superseded", status: "changed claim" });
          throw supervision.signal.reason;
        }
      };
      let journal = this.runtime.journal;
      if (journal === undefined && !this.runtime.journalDisabled) {
        journal = { store: await durableTurnJournal(claimed, generation, save), runId: claimed.id, epochId: generation };
      } else if (journal !== undefined && (this.runtime.journalSource === "default" || generation !== claimed.id)) {
        // A process journal serves many runs. Pin its scope even before the first transcript checkpoint.
        // An explicit journal already names the original conversation; only a replacement needs a new epoch.
        journal = { ...journal, epochId: `${ownField(journal, "epochId") ?? "runtime"}/durable/${claimed.id}/${generation}` };
      }
      let toolTurn: number | undefined;
      let handoffTurn: number | undefined;
      let containsUncheckedDraft = false;
      const output = await supervision.race(withDurableRunPauseProbe(pauseProbe, () => this.runtime.run(claimed.agent, {
        ...claimed.input,
        // Keep the task presented to input guardrails, middleware, recall and final verification.
        ...(restored === undefined ? {} : { history: [...restored.messages] }),
        signal: supervision.signal,
        sessionId: claimed.sessionId,
        metadata: {
          ...(claimed.input.metadata ?? {}),
          durableRunId: claimed.id,
          durableTraceId: claimed.traceId,
          ...(boundary !== undefined
            ? { [OMEGA_DURABLE_RUN_RECOVERED_BOUNDARY_KEY]: boundary as unknown as JsonObject }
            : {})
        }
      }, {
        ...(journal === undefined ? {} : { journal }),
        ...(restored === undefined ? {} : { receiptCarry: restored.receiptCarry }),
        onToolExecutionStarted: (call) => {
          if (!isRegisteredReadOnlyTool(this.runtime.tools, call.name)) unsavedSideEffect = true;
        },
        onModelResponse: (response) => {
          attemptSpend.observe(response);
          // A tool the provider ran server-side has happened once its response arrives; only a saved checkpoint covers it.
          if (responseRecordsServerToolUse(response)) unsavedSideEffect = true;
        },
        onToolResult: (result, { turn }) => {
          observed.push(result);
          if (!isRegisteredReadOnlyTool(this.runtime.tools, result.name)) unsavedSideEffect = true;
          toolTurn = turn;
          if (result.ok && result.name === OMEGA_HANDOFF_TOOL_NAME && claimed.agent.handoffs?.length) handoffTurn = turn;
        },
        onTurnCommitted: async (turn) => {
          // The handoff is still subject to output checks. Let run() finish rather than parking
          // or recovering past the routing decision based on a pre-guardrail transcript.
          if (turn.index === handoffTurn) return;
          // Snapshots are cumulative. A tool in a previous turn doesn't authorize saving an
          // assistant-only draft, even if a later turn calls a tool again. Keep the last safe boundary.
          if (turn.index !== toolTurn) {
            containsUncheckedDraft = true;
            return;
          }
          if (!containsUncheckedDraft) {
            const encoded = JSON.stringify({ ...turn, toolResults: observed });
            if (Buffer.byteLength(encoded) > MAX_TURN_BYTES) {
              await save("Turn checkpoint exceeds size limit; redispatch restarts from input.", { [TURN_KEY]: null });
              // The tombstone drops the restored checkpoint too, so its side-effecting results are uncovered.
              if (recordsSideEffect(this.runtime.tools, observed, restored?.messages)) unsavedSideEffect = true;
            } else {
              const snapshot = JSON.parse(encoded) as CommittedTurn;
              // initialMessages regenerates the leading system prompt, but not later injected messages.
              await save("Agent turn committed.", { [TURN_KEY]: { index: snapshot.index,
                messages: snapshot.messages[0]?.role === "system" ? snapshot.messages.slice(1) : snapshot.messages,
                receiptCarry: snapshot.receiptCarry, toolResults: snapshot.toolResults } as unknown as JsonObject });
              unsavedSideEffect = false;
            }
          }
          if (await pauseProbe.check()) {
            pauseProbe.fired = true;
            throw new Error("Durable run paused at a committed turn.");
          }
        }
      })));
      runtimeReturned = true;
      await supervision.settle();
      if (supervision.stopReason !== undefined) throw supervision.signal.reason;
      // An epoch honoured a pause, but a layer between caught its error and the call returned: the epoch
      // did not finish, so park the run rather than record a cut-short answer. Resume replays the journal.
      if (pauseProbe.fired) return this.fence.dispatchWrite(claimed.id, lease, () => this.writeHonouredPause(claimed.id, claimed));
      // Fenced by this dispatch's claim and the lease captured at it: when the run is already terminal
      // (cancelled mid-run, or finished by another worker that recovered it as stale) or a newer claim,
      // here or on another worker, replaced this one, nothing is written or released and the current
      // record is returned. Awaited so a store error lands in the catch.
      return await this.completeRun(claimed.id, priorResults.length === 0 ? output : {
        ...output, toolResults: [...priorResults, ...output.toolResults]
      }, {}, claimed, lease);
    } catch (error) {
      await supervision.settle();
      const stopped = supervision.stopReason;
      if (stopped === undefined && pauseProbe.fired) {
        // An epoch honoured a pause request at a step boundary: nothing was aborted, the journal holds every
        // finished step. Whatever error reached here (DurableRunPausedError, or a wrapper of it), park the run
        // under the lease captured at this dispatch's claim and do not fail it; resume continues from the journal.
        return this.fence.dispatchWrite(claimed.id, lease, () => this.writeHonouredPause(claimed.id, claimed));
      }
      if (stopped?.kind === "deadline") {
        return this.failRun(claimed.id, stopMessage(claimed.id, stopped), {}, claimed, lease);
      }
      if (stopped?.kind === "cancelled") {
        // The caller's signal aborted, or a cancel was already written (here or by another
        // process). Write `cancelled` only under the lease captured at this dispatch's claim: a dispatch
        // whose lease a newer claim replaced must not cancel the run that claim is executing.
        return this.fence.dispatchWrite(claimed.id, lease, () =>
          this.writeCancel(claimed.id, "Cancelled by the caller's abort signal.", undefined, claimed, DURABLE_RUN_CALLER_ABORT_ACTOR)
        );
      }
      if (stopped !== undefined) {
        // Ownership was lost or another worker changed the status. Preserve its record and lease.
        if (lease === this.heldLeases.get(claimed.id)) this.heldLeases.delete(claimed.id);
        return requireRun(this.store, claimed.id);
      }
      const message = maskedEventErrorText(formatDurableWorkerMissingProviderError(error instanceof Error ? error.message : String(error), claimed.metadata)); // the stored record and run.failed text, masked once; `error` stays raw
      // Capped-draft interventions the runtime attached to its terminal error (no draft text).
      const outcomes = typeof error === "object" && error !== null && Object.hasOwn(error, "guardrailOutcomes")
        ? (error as { readonly guardrailOutcomes?: unknown }).guardrailOutcomes : undefined;
      const interventions = Array.isArray(outcomes) ? guardrailOutcomesJson(outcomes as readonly GuardrailOutcome[]) : {};
      const stored = retryStateOf(claimed);
      const retry = stored ?? (workerRetry === undefined ? undefined : initialRetryState(workerRetry, this.store));
      if (!runtimeReturned && retry !== undefined) {
        const predicate = stored === undefined && workerRetry !== undefined ? ownField(workerRetry, "nonRetryable") : this.retryBindings.get(claimed.id);
        const callsRan = errorRecordsRemoteMcpCalls(error);
        const notBefore = sent?.() || unsavedSideEffect || callsRan ? undefined : nextRetryTime(retry, error, predicate);
        // Restore the submitter's cancellation path *before* publishing the queued record. The original
        // supervision has settled and removed its listener; an abort during the CAS must still cancel.
        // A fresh runtime.run would get the whole hard spend budget and per-run call limits again: under one, the attempt is terminal.
        // So is an attempt that could have settled remote MCP approvals or provider-executed tools, unless the error itself
        // proves the whole attempt replay-safe (runs-remote-effects.ts).
        const remoteEffects = callsRan
          ? REMOTE_EFFECTS_RETRY_REFUSAL
          : notBefore === undefined || errorProvesAttemptReplaySafe(error) ? undefined : attemptRemoteEffectsRetryRefusal(this.runtime);
        const budgetRefusal = notBefore === undefined ? undefined : attemptRetryRefusal(this.runtime);
        const attemptRefusal = remoteEffects === undefined ? budgetRefusal : { ...budgetRefusal, retryRefused: remoteEffects };
        const requeueAt = attemptRefusal === undefined ? notBefore : undefined;
        if (requeueAt !== undefined && callerSignal !== undefined) {
          if (this.supervised.get(claimed.id) === supervision) this.supervised.delete(claimed.id);
          this.watchCallerSignal(claimed.id, callerSignal);
          if (callerSignal.aborted) return this.cancel(claimed.id, "Cancelled by the caller's abort signal.", undefined, { actor: DURABLE_RUN_CALLER_ABORT_ACTOR });
        }
        if (stored === undefined && requeueAt !== undefined) this.bindRetry(claimed.id, workerRetry, callerSignal);
        return this.finishRetryAttempt(claimed, lease, attemptSpend.carry(retry, attemptRefusal), requeueAt, message, interventions);
      }
      return this.failRun(claimed.id, message, interventions.guardrails !== undefined ? { metadata: { ...interventions } } : {}, claimed, lease);
    } finally {
      if (this.supervised.get(claimed.id) === supervision) this.supervised.delete(claimed.id);
    }
  }

  private async finishRetryAttempt(
    claimed: DurableRunRecord, lease: DurableRunLease | undefined, retry: RetryState, notBefore: string | undefined, error: string, interventions: JsonObject
  ): Promise<DurableRunRecord> {
    const store = this.store;
    if (!isDurableRunRecoverStore(store)) throw new Error("Durable run retry requires atomic store recovery.");
    const write = async (): Promise<DurableRunFencedWrite> => {
      const status = notBefore === undefined ? "failed" : "queued";
      const attempt = retry.attempt + (notBefore === undefined ? 0 : 1);
      const reason = notBefore === undefined ? "Retry policy ended the run." : "Scheduled another run attempt.";
      const metadata = { attempt, ...(notBefore === undefined ? {} : { notBefore }) };
      const state = { ...retry, ...metadata };
      const record = await underClaim(claimed, () => store.recoverStale(claimed.id, claimed.startedAt, { status, reason, metadata: { ...metadata, [CLAIM_KEY]: metadataString(claimed.metadata, CLAIM_KEY)! } }, claimFenced({
        status, error, metadata: { [RETRY_KEY]: state, ...interventions }, ...(status === "failed" ? { endedAt: nowIso() } : {})
      }, claimed)));
      // Do not fall back to fail/update: another worker may have claimed the run or cancelled it.
      if (record === undefined) return { record: await requireRun(store, claimed.id) };
      if (status === "failed") this.releaseBindings(claimed.id);
      const event = status === "failed" ? traceEvent(claimed.traceId, claimed.id, "run.failed", { error, ...interventions })
        : traceEvent(claimed.traceId, claimed.id, "run.checkpointed", { status, reason, ...metadata });
      return { record, events: [event] };
    };
    // Use this invocation's captured lease, not the current entry in heldLeases: even another
    // invocation on this controller can own a newer fence by the time an old rejection arrives.
    const written = this.leaseStore === undefined ? await write() : lease === undefined ? undefined
      : await this.leaseStore.withLease(claimed.id, lease.fenceToken, write, { release: true });
    if (lease !== undefined && this.heldLeases.get(claimed.id) === lease) this.heldLeases.delete(claimed.id);
    if (written === undefined) return requireRun(store, claimed.id);
    for (const event of written.events ?? []) await this.trace.record(event);
    return written.record;
  }

  async claim(id: string, options: DurableRunDispatchOptions = {}): Promise<DurableRunRecord> {
    return this.claimRun(id, options);
  }

  private async claimRun(
    id: string,
    options: DurableRunDispatchOptions,
    expectedStatus?: DurableRunStatus,
    replacement?: RunInput, resumedBy?: DurableRunControlOptions["actor"]
  ): Promise<DurableRunRecord> {
    rejectReservedRetryKey(options.metadata);
    const startedAt = nowIso();
    const { previous, claimed } = await claimDurableRun(this.store, id, {
      status: "running",
      startedAt,
      error: "",
      ...(replacement !== undefined ? { input: replacement } : {}),
      metadata: { ...options.metadata, [CLAIM_KEY]: createId("claim"),
        ...(replacement !== undefined ? { [TURN_GENERATION]: createId("conversation") } : {}),
        ...(options.workerId !== undefined ? { assignedWorkerId: options.workerId, assignedAt: startedAt } : {}) }
    }, expectedStatus);
    // Write host-fenced lease when a leaseStore is configured.
    if (this.leaseStore !== undefined) {
      const host = options.metadata?.["leaseHost"] !== undefined
        ? String(options.metadata["leaseHost"])
        : osHostname();
      const expiresAtMs = Date.now() + this.leaseTtlMs;
      const lease: DurableRunLease = {
        runId: id,
        host,
        fenceToken: createId("fence"),
        expiresAt: new Date(expiresAtMs).toISOString(),
        acquiredAt: startedAt
      };
      await this.leaseStore.writeLease(lease);
      this.heldLeases.set(id, lease);
    }
    await this.trace.record(
      traceEvent(previous.traceId, id, previous.status === "paused" ? "run.resumed" : "run.dispatching", {
        agentId: previous.agent.id,
        sessionId: previous.sessionId,
        previousStatus: previous.status,
        ...(options.workerId !== undefined ? { workerId: options.workerId } : {}), ...(resumedBy !== undefined && previous.status === "paused" ? durableRunActorField(resumedBy) : {})
      })
    );
    return claimed;
  }

  async dispatchNext(options: DurableRunDispatchNextOptions = {}): Promise<DurableRunRecord | undefined> {
    const retry = ownField(options, "retry") ?? this.retry;
    // Validate dispatch defaults before taking the claim. Failure cannot strand a running row.
    if (retry !== undefined) initialRetryState(retry, this.store);
    const claimed = await this.claimNext(options);
    if (claimed === undefined) {
      return undefined;
    }
    return this.dispatchClaimed(claimed, heartbeatWithinStaleThreshold(this.heartbeatIntervalMs, options.recoverStaleAfterMs), retry);
  }

  async claimNext(options: DurableRunDispatchNextOptions = {}): Promise<DurableRunRecord | undefined> {
    await this.recoverStaleRun(options);
    const records = await this.store.list("queued");
    for (const record of records) {
      if (retryDeferred(record)) continue;
      try {
        // The listing can be stale: unlike explicit dispatch/resume, a queue poll must not
        // take work that an operator parked after the scan. Recheck under the claim lock.
        return await this.claimRun(record.id, {
          ...(options.workerId !== undefined ? { workerId: options.workerId } : {}),
          ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
        }, "queued");
      } catch (error) {
        if (isDurableRunClaimConflict(error)) {
          continue;
        }
        throw error;
      }
    }
    return undefined;
  }

  async complete(id: string, output: RunOutput, options: DurableRunCompleteOptions = {}): Promise<DurableRunRecord> {
    return this.completeRun(id, output, options);
  }

  /**
   * complete(), and when `claim` is given, a dispatch's write for that claim only, under `lease` captured at it: a
   * dispatch whose claim a newer one superseded (or whose run left `running`) writes nothing and gets the current record back.
   */
  private async completeRun(id: string, output: RunOutput, options: DurableRunCompleteOptions, claim?: DurableRunRecord, lease?: DurableRunLease): Promise<DurableRunRecord> {
    const write = async (): Promise<DurableRunFencedWrite> => {
      const record = await requireRun(this.store, id);
      if (claim !== undefined && !sameClaim(record, claim)) return { record };
      if (record.status !== "running") {
        throw new Error(`Durable run ${id} is ${record.status} and cannot be completed.`);
      }
      const finished = traceEvent(record.traceId, id, "run.finished", {
        runtimeRunId: output.id,
        runtimeTraceId: output.traceId,
        toolResults: output.toolResults.length, learningItems: output.learningItems.length,
        memoriesWritten: output.memoriesWritten.length,
        ...(output.outputTruncation !== undefined ? { outputTruncated: true, outputTruncation: output.outputTruncation } : {}),
        ...guardrailOutcomesJson(output.guardrails)
      });
      const updated = await underClaim(claim, () => this.store.update(id, claimFenced({
        status: "succeeded",
        endedAt: nowIso(),
        output,
        runtimeRunId: output.id,
        runtimeTraceId: output.traceId,
        ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
      }, claim)));
      if (updated === undefined) return { record: await requireRun(this.store, id) };
      this.releaseBindings(id);
      return { record: updated, events: [finished] };
    };
    return claim === undefined ? this.fence.terminalWrite(id, write) : this.fence.dispatchWrite(id, lease, write);
  }

  async fail(id: string, error: string, options: DurableRunCompleteOptions = {}): Promise<DurableRunRecord> {
    return this.failRun(id, maskedEventErrorText(error), options);
  }

  /** fail(), and when `claim` is given, only for that claim and under `lease` (see completeRun). */
  private async failRun(id: string, error: string, options: DurableRunCompleteOptions, claim?: DurableRunRecord,
    lease?: DurableRunLease): Promise<DurableRunRecord> {
    const write = async (): Promise<DurableRunFencedWrite> => {
      const record = await requireRun(this.store, id);
      if (isTerminal(record.status) || (claim !== undefined && !sameClaim(record, claim))) return { record };
      const failed = traceEvent(record.traceId, id, "run.failed", { error, ...(options.metadata ?? {}) });
      const updated = await underClaim(claim, () => this.store.update(id, claimFenced({
        status: "failed",
        endedAt: nowIso(),
        error,
        ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
      }, claim)));
      if (updated === undefined) return { record: await requireRun(this.store, id) };
      this.releaseBindings(id);
      return { record: updated, events: [failed] };
    };
    return claim === undefined ? this.fence.terminalWrite(id, write) : this.fence.dispatchWrite(id, lease, write);
  }

  private async recoverStaleRun(options: DurableRunDispatchNextOptions): Promise<void> {
    if (options.recoverStaleAfterMs === undefined) {
      return;
    }
    const now = Date.now();
    let stale: DurableRunRecord | undefined;
    for (const record of await this.store.list("running")) {
      if (!isStaleRunning(record, now, options.recoverStaleAfterMs)) {
        continue;
      }
      // A live lease protects a worker on any host, including another process on this host.
      // Skip it and examine the next stale run instead.
      if (await this.heldByLiveLease(record.id, now)) {
        continue;
      }
      stale = record;
      break;
    }
    if (!stale) {
      return;
    }

    // RECOVERED BOUNDARY (hint only):
    // If the stale record carries durable-task resume metadata, copy it onto
    // the recovered record; dispatch forwards it into the runtime input
    // metadata for a caller-built epoch runner. Agent turn recovery uses a separate checkpoint.
    const boundaryMetadata = buildRecoveredBoundaryMetadata(stale.metadata);

    const recoveredAt = nowIso();
    const metadata: JsonObject = {
      recoveredAt,
      previousStatus: "running",
      ...(options.workerId !== undefined ? { recoveredByWorkerId: options.workerId } : {}),
      ...boundaryMetadata
    };
    const checkpoint = { status: "queued", reason: "Recovered stale running job for redispatch.", metadata } as const;
    // Compare-and-set where the store supports it: only one worker recovers a given claim. Otherwise
    // (a custom store) the write is two steps and a second worker can repeat it.
    if (isDurableRunRecoverStore(this.store)) {
      const recovered = await this.store.recoverStale(
        stale.id, stale.startedAt, checkpoint, { status: "queued", metadata }, now - options.recoverStaleAfterMs
      );
      if (recovered === undefined) return;
    } else {
      await this.store.checkpoint(stale.id, checkpoint);
      await this.store.update(stale.id, { status: "queued", metadata });
    }
    await this.trace.record(
      traceEvent(stale.traceId, stale.id, "run.checkpointed", {
        status: "queued",
        reason: "Recovered stale running job for redispatch.",
        ...metadata
      })
    );
  }

  private async heldByLiveLease(runId: string, now: number): Promise<boolean> {
    if (this.leaseStore === undefined) {
      return false;
    }
    const lease = await this.leaseStore.readLease(runId);
    if (lease === undefined) {
      return false;
    }
    // Sharing a hostname is not proof that the worker holding this lease has died.
    return Date.parse(lease.expiresAt) > now;
  }

  /**
   * Pause a run. A queued run, or one already paused or waiting for input, is parked at once.
   * Resume it with {@link resume}.
   *
   * A RUNNING (claimed) run is not parked and nothing in flight is aborted: the call records a pause
   * request for the current claim and returns the run still `running`. When this controller runs the
   * call, it checks at committed tool turns and before durable epoch steps. A request after the
   * last such boundary does not abort finalization. A caller using claim() directly owns its loop.
   */
  async pause(id: string, reason = "Paused by operator.", metadata?: JsonObject, options: DurableRunControlOptions = {}): Promise<DurableRunRecord> {
    const actor = durableRunControlActor(options);
    const from = (await this.store.get(id))?.status;
    let record: DurableRunRecord;
    try {
      record = await parkDurableRun(this.store, id, "paused", reason, metadata);
    } catch (error) {
      const latest = await this.store.get(id);
      if (latest === undefined) throw error;
      if (latest.status === "running" && latest.startedAt !== undefined) {
        // Claimed: record the request for this claim's next step boundary.
        const requested = await this.store.update(id, {
          metadata: {
            [DURABLE_RUN_PAUSE_REQUEST_KEY]: {
              reason, requestedAt: nowIso(), runStartedAt: latest.startedAt,
              ...(metadata !== undefined ? { metadata } : {}), ...durableRunPauseRequestActorField(actor)
            }
          }
        });
        await this.trace.record(durableRunControlEvent(requested, "pause", actor, reason, "running", "paused"));
        return requested;
      }
      // The run changed status after the park attempt (it finished, say): try again, so the error, or the
      // park, matches the status it has now.
      record = await parkDurableRun(this.store, id, "paused", reason, metadata);
    }
    await this.trace.record(traceEvent(record.traceId, id, "run.checkpointed", { status: "paused", reason, ...(metadata ?? {}) }));
    await this.trace.record(traceEvent(record.traceId, id, "run.paused", { reason, ...(metadata ?? {}), ...durableRunActorField(actor) }));
    if (from !== "paused") await this.trace.record(durableRunControlEvent(record, "pause", actor, reason, from ?? "queued", "paused"));
    return record;
  }

  /** Whether a pause was requested for the claim that started at `startedAt` and is still running. */
  private async pauseRequestedFor(id: string, startedAt: string | undefined): Promise<boolean> {
    if (startedAt === undefined) return false;
    const record = await this.store.get(id);
    if (record === undefined || record.status !== "running" || record.startedAt !== startedAt) return false;
    return durableRunPauseRequestFromMetadata(record.metadata)?.runStartedAt === startedAt;
  }

  private async writeHonouredPause(id: string, claim?: DurableRunRecord): Promise<DurableRunFencedWrite> {
    const record = await requireRun(this.store, id);
    if (record.status !== "running" || (claim !== undefined && !sameClaim(record, claim))) return { record };
    const request = durableRunPauseRequestFromMetadata(record.metadata);
    const reason = request?.reason ?? "Paused at a step boundary.";
    const extra = request?.metadata ?? {};
    // Both writes are fenced by the claim: a superseded holder parks nothing.
    const updated = await underClaim(claim, async () => {
      await this.store.checkpoint(id, claimFenced({ status: "paused", reason, ...(request?.metadata !== undefined ? { metadata: request.metadata } : {}) }, claim));
      // The request is spent: null it, so no later claim can read it (metadata merges, it cannot delete a key).
      return this.store.update(id, claimFenced({ status: "paused", metadata: { [DURABLE_RUN_PAUSE_REQUEST_KEY]: null } }, claim));
    });
    if (updated === undefined) return { record: await requireRun(this.store, id) };
    return {
      record: updated,
      events: [
        traceEvent(record.traceId, id, "run.checkpointed", { status: "paused", reason, ...extra }),
        traceEvent(record.traceId, id, "run.paused", { reason, ...extra, ...durableRunPauseRequestActor(record.metadata, DURABLE_RUN_PAUSE_REQUEST_KEY) })
      ]
    };
  }

  /**
   * Park a run that is not executing until external input arrives; {@link resume} can supply it.
   * A RUNNING run is refused with an error and left untouched; {@link pause} it, or cancel it, instead.
   */
  async waitForInput(id: string, reason = "Waiting for external input.", metadata?: JsonObject): Promise<DurableRunRecord> {
    const record = await parkDurableRun(this.store, id, "waiting_for_input", reason, metadata);
    await this.trace.record(
      traceEvent(record.traceId, id, "run.checkpointed", { status: "waiting_for_input", reason, ...(metadata ?? {}) })
    );
    await this.trace.record(traceEvent(record.traceId, id, "run.paused", { reason, waitingForInput: true, ...(metadata ?? {}) }));
    return record;
  }

  async resume(id: string, options: DurableRunResumeOptions = {}): Promise<DurableRunRecord> {
    const record = await requireRun(this.store, id);
    if (record.status !== "paused" && record.status !== "waiting_for_input") {
      throw new Error(`Durable run ${id} is ${record.status} and cannot be resumed.`);
    }
    const actor = durableRunControlActor(options);
    // Claim and replace the input together. A delayed retry or concurrent winner must not
    // change the previous conversation or append a resume event on a refused claim.
    const claimed = await this.claimRun(id, {}, record.status, options.input, actor);
    // A waiting run's claim records run.dispatching; it is resumed too, so it also records run.resumed.
    const resumedData = { agentId: record.agent.id, sessionId: record.sessionId, previousStatus: record.status, ...durableRunActorField(actor) };
    if (record.status === "waiting_for_input") await this.trace.record(traceEvent(record.traceId, id, "run.resumed", resumedData));
    await this.store.checkpoint(id, { status: "queued", reason: "Resumed by operator.", ...(options.metadata !== undefined ? { metadata: options.metadata } : {}) });
    await this.trace.record(traceEvent(record.traceId, id, "run.checkpointed", { status: "queued", reason: "Resumed by operator.", ...(options.metadata ?? {}) }));
    await this.trace.record(durableRunControlEvent(record, "resume", actor, undefined, record.status, claimed.status));
    return this.dispatchClaimed(claimed);
  }

  /**
   * Cancel a run that has not finished. A running run's runtime call is aborted: at once when this
   * controller is running it, at the running worker's next heartbeat in another process.
   *
   * With a lease store, the write and the lease release are fenced under the lease stored NOW,
   * whichever worker holds it, so an operator's cancel lands on a run another worker took over,
   * and a renewal racing it cannot bring the released lease back. If the lease changes hands
   * between reading it and writing under it, the cancel reads it again (up to five times).
   */
  async cancel(id: string, reason = "Cancelled by operator.", metadata?: JsonObject, options: DurableRunControlOptions = {}): Promise<DurableRunRecord> {
    const actor = durableRunControlActor(options);
    const updated = await this.fence.currentOwnerWrite(id, () => this.writeCancel(id, reason, metadata, undefined, actor));
    // Stop the runtime call when this controller is the one running it. A worker in another
    // process notices the cancelled record, or its released lease, at its next heartbeat.
    if (updated.status === "cancelled") this.supervised.get(id)?.stop({ kind: "cancelled" });
    // The run has ended: a caller signal kept for it is no longer needed.
    if (isTerminal(updated.status)) this.releaseBindings(id);
    return updated;
  }

  private async writeCancel(id: string, reason: string, metadata?: JsonObject, claim?: DurableRunRecord, actor = durableRunControlActor(undefined)): Promise<DurableRunFencedWrite> {
    const record = await requireRun(this.store, id);
    if (isTerminal(record.status) || (claim !== undefined && !sameClaim(record, claim))) {
      return { record };
    }
    const events = [
      traceEvent(record.traceId, id, "run.checkpointed", { status: "cancelled", reason, ...(metadata ?? {}) }),
      traceEvent(record.traceId, id, "run.cancelled", { reason, ...(metadata ?? {}), ...durableRunActorField(actor) }),
      durableRunControlEvent(record, "cancel", actor, reason, record.status, "cancelled")
    ];
    // With a claim, both writes are fenced by it: a superseded holder cancels nothing.
    const updated = await underClaim(claim, async () => {
      await this.store.checkpoint(id, claimFenced({
        status: "cancelled",
        reason,
        ...(metadata !== undefined ? { metadata } : {})
      }, claim));
      return this.store.update(id, claimFenced({
        status: "cancelled",
        endedAt: nowIso()
      }, claim));
    });
    if (updated === undefined) return { record: await requireRun(this.store, id) };
    return { record: updated, events };
  }
}

export class DurableRunWorker {
  readonly controller: DurableRunController;
  readonly workerId: string;
  readonly pollIntervalMs: number;
  readonly idleTimeoutMs: number | undefined;
  readonly maxRuns: number | undefined;
  readonly concurrency: number;
  readonly recoverStaleAfterMs: number | undefined;
  readonly metadata: JsonObject | undefined;

  private readonly retry: DurableRunRetryOptions | undefined;

  constructor(options: DurableRunWorkerOptions) {
    this.retry = ownField(options, "retry");
    if (this.retry !== undefined) initialRetryState(this.retry, options.controller.store);
    this.controller = options.controller;
    this.workerId = options.workerId ?? createId("worker");
    this.pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 1000);
    this.idleTimeoutMs = options.idleTimeoutMs;
    this.maxRuns = options.maxRuns;
    this.concurrency = Math.max(1, Math.floor(options.concurrency ?? 1));
    this.recoverStaleAfterMs = options.recoverStaleAfterMs;
    this.metadata = options.metadata;
  }

  async runOnce(): Promise<DurableRunRecord | undefined> {
    return this.controller.dispatchNext({
      workerId: this.workerId,
      ...(this.retry === undefined ? {} : { retry: this.retry }),
      ...(this.recoverStaleAfterMs !== undefined ? { recoverStaleAfterMs: this.recoverStaleAfterMs } : {}),
      ...(this.metadata !== undefined ? { metadata: this.metadata } : {})
    });
  }

  async run(): Promise<DurableRunWorkerResult> {
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const runs: DurableRunRecord[] = [];
    let idlePolls = 0;
    let stoppedReason: DurableRunWorkerResult["stoppedReason"] = "idle";

    while (true) {
      const slots = this.maxRuns === undefined
        ? this.concurrency
        : Math.min(this.concurrency, Math.max(0, this.maxRuns - runs.length));
      if (slots === 0) {
        stoppedReason = "max-runs";
        break;
      }
      const dispatched = await Promise.all(Array.from({ length: slots }, () => this.runOnce()));
      const claimed = dispatched.filter((record): record is DurableRunRecord => record !== undefined);
      if (claimed.length > 0) {
        runs.push(...claimed);
        idlePolls = 0;
        if (this.maxRuns !== undefined && runs.length >= this.maxRuns) {
          stoppedReason = "max-runs";
          break;
        }
        continue;
      }

      idlePolls += 1;
      if (this.idleTimeoutMs !== undefined && Date.now() - startedAtMs >= this.idleTimeoutMs) {
        stoppedReason = "idle-timeout";
        break;
      }
      if (this.maxRuns === undefined && this.idleTimeoutMs === undefined) {
        stoppedReason = "idle";
        break;
      }
      await sleep(this.pollIntervalMs);
    }

    const endedAtMs = Date.now();
    return {
      workerId: this.workerId,
      dispatched: runs.length,
      idlePolls,
      startedAt,
      endedAt: new Date(endedAtMs).toISOString(),
      durationMs: endedAtMs - startedAtMs,
      stoppedReason,
      runs
    };
  }
}

/**
 * Durable-task recovery action port backed by the durable run controller.
 *
 * The durable run metadata carries the recovery action key so memory/file/SQLite
 * run stores can suppress duplicate recovery submissions across process restarts.
 */
export class DurableRunRecoveryActionScheduler implements OmegaDurableTaskRecoveryActionPort {
  readonly controller: DurableRunController;
  private readonly resolveRun: DurableRunRecoveryActionResolver;
  private readonly inFlight = new Map<string, Promise<boolean>>();

  constructor(options: DurableRunRecoveryActionSchedulerOptions) {
    this.controller = options.controller;
    this.resolveRun = options.resolveRun;
  }

  async applyRecoveryAction(action: OmegaDurableTaskRecoveryAction): Promise<boolean> {
    const actionKey = omegaDurableTaskRecoveryActionKey(action);
    const active = this.inFlight.get(actionKey);
    if (active) {
      await active;
      return false;
    }
    const task = this.applyRecoveryActionOnce(action, actionKey);
    this.inFlight.set(actionKey, task);
    try {
      return await task;
    } finally {
      this.inFlight.delete(actionKey);
    }
  }

  private async applyRecoveryActionOnce(action: OmegaDurableTaskRecoveryAction, actionKey: string): Promise<boolean> {
    if (hasRecoveryActionRun(await this.controller.store.list(), actionKey)) {
      return false;
    }
    const binding = await this.resolveRun(action, { actionKey });
    if (binding === undefined) {
      throw new Error(`No durable run binding resolved for durable-task recovery action ${actionKey}.`);
    }
    const metadata = durableRunRecoveryActionMetadata(action, actionKey, binding.metadata);
    const reason = binding.reason ?? durableRunRecoveryActionDefaultReason(action);
    // Check and submit as one step on the store, so two processes cannot both apply the action.
    const submitted = await this.controller.submitIfAbsent(
      binding.agent,
      durableRunRecoveryActionInput(binding.input, metadata),
      (records) => hasRecoveryActionRun(records, actionKey),
      {
        paused: binding.paused ?? durableRunRecoveryActionDefaultPaused(action),
        reason,
        metadata
      }
    );
    if (submitted === undefined) {
      return false;
    }
    if (action.action === "mark_terminal") {
      await this.controller.cancel(submitted.id, reason, metadata);
    }
    return true;
  }
}

function hasRecoveryActionRun(records: readonly DurableRunRecord[], actionKey: string): boolean {
  return records.some((record) =>
    metadataString(record.metadata, "durableTaskRecoveryActionKey") === actionKey ||
    record.checkpoints.some((checkpoint) => metadataString(checkpoint.metadata, "durableTaskRecoveryActionKey") === actionKey)
  );
}

/**
 * Durable-task due-run queue backed by the durable run controller.
 *
 * The schedule run key is stored in durable run metadata, making repeated drain
 * cycles idempotent across in-memory, file, and SQLite run stores.
 */
export class DurableRunDueTaskScheduler implements OmegaDurableTaskDueRunQueuePort {
  readonly controller: DurableRunController;
  readonly maxAttempts: number;
  private readonly resolveRun: DurableRunDueTaskResolver;
  private readonly inFlight = new Map<string, Promise<boolean>>();

  constructor(options: DurableRunDueTaskSchedulerOptions) {
    this.controller = options.controller;
    this.resolveRun = options.resolveRun;
    this.maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? DURABLE_RUN_DUE_TASK_DEFAULT_MAX_ATTEMPTS));
  }

  async queueDueTask(plan: OmegaDurableTaskSchedulePlan, context: OmegaDurableTaskDueRunQueueContext): Promise<boolean> {
    if (!plan.due) {
      return false;
    }
    const scheduleRunKey = context.scheduleRunKey || omegaDurableTaskScheduleRunKey(plan);
    const active = this.inFlight.get(scheduleRunKey);
    if (active) {
      await active;
      return false;
    }
    const task = this.queueDueTaskOnce(plan, scheduleRunKey);
    this.inFlight.set(scheduleRunKey, task);
    try {
      return await task;
    } finally {
      this.inFlight.delete(scheduleRunKey);
    }
  }

  private async queueDueTaskOnce(plan: OmegaDurableTaskSchedulePlan, scheduleRunKey: string): Promise<boolean> {
    if (this.epochTaken(await this.controller.store.list(), scheduleRunKey)) {
      return false;
    }
    const binding = await this.resolveRun(plan, { scheduleRunKey });
    if (binding === undefined) {
      throw new Error(`No durable run binding resolved for durable-task schedule ${scheduleRunKey}.`);
    }
    // The attempt number is read before the atomic submit; the submit's own check decides.
    const attempt = scheduleRunsFor(await this.controller.store.list(), scheduleRunKey).length + 1;
    const metadata = {
      ...durableRunDueTaskMetadata(plan, scheduleRunKey, binding.metadata),
      durableTaskScheduleAttempt: attempt
    };
    // Check and submit as one step on the store, so two processes cannot both queue the epoch.
    const submitted = await this.controller.submitIfAbsent(
      binding.agent,
      durableRunDueTaskInput(binding.input, metadata),
      (records) => this.epochTaken(records, scheduleRunKey),
      {
        paused: binding.paused ?? false,
        reason: binding.reason ?? durableRunDueTaskDefaultReason(plan),
        metadata
      }
    );
    return submitted !== undefined;
  }

  /**
   * An epoch counts as queued while any run for it is not failed (queued, running, paused,
   * succeeded or cancelled), or once `maxAttempts` runs for it have failed. A failed run also takes
   * the epoch when the controller's runtime can settle remote effects (runs-remote-effects.ts): a new
   * run would send the original request again and repeat an approved remote MCP call or a provider-run tool.
   */
  private epochTaken(records: readonly DurableRunRecord[], scheduleRunKey: string): boolean {
    const runs = scheduleRunsFor(records, scheduleRunKey);
    return runs.some((record) => record.status !== "failed") || runs.length >= this.maxAttempts ||
      (runs.length > 0 && attemptRemoteEffectsRetryRefusal(this.controller.runtime) !== undefined);
  }
}

function scheduleRunsFor(records: readonly DurableRunRecord[], scheduleRunKey: string): DurableRunRecord[] {
  return records.filter((record) =>
    metadataString(record.metadata, "durableTaskScheduleRunKey") === scheduleRunKey ||
    record.checkpoints.some((checkpoint) => metadataString(checkpoint.metadata, "durableTaskScheduleRunKey") === scheduleRunKey)
  );
}

export function summarizeDurableRun(record: DurableRunRecord): JsonObject {
  return {
    id: record.id,
    status: record.status,
    agentId: record.agent.id,
    sessionId: record.sessionId,
    traceId: record.traceId,
    runtimeRunId: record.runtimeRunId ?? null,
    runtimeTraceId: record.runtimeTraceId ?? null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    startedAt: record.startedAt ?? null,
    endedAt: record.endedAt ?? null,
    error: record.error ?? null, reason: durableRunReason(record), retry: durableRunRetry(record), // why it stopped (a closed code) and its retry state (runs-reason.ts)
    output: record.output
      ? {
          id: record.output.id,
          traceId: record.output.traceId,
          content: typeof record.output.content === "string" ? record.output.content : JSON.stringify(record.output.content),
          ...(record.output.outputTruncation !== undefined ? { outputTruncation: record.output.outputTruncation } : {}),
          toolResults: record.output.toolResults.length,
          learningItems: record.output.learningItems.length,
          memoriesWritten: record.output.memoriesWritten.length,
          ...guardrailOutcomesJson(record.output.guardrails),
          metadata: record.output.metadata ?? null
        }
      : null,
    checkpoints: record.checkpoints.map((checkpoint) => ({
      id: checkpoint.id,
      status: checkpoint.status,
      reason: checkpoint.reason,
      createdAt: checkpoint.createdAt,
      ...(checkpoint.metadata !== undefined && !privateCheckpoint(checkpoint) ? { metadata: checkpoint.metadata } : {})
    })),
    ...(record.metadata !== undefined ? { metadata: record.metadata } : {})
  };
}

export function createDurableRunRecord(run: DurableRunCreate): DurableRunRecord {
  const timestamp = nowIso();
  return {
    id: createId("durable_run"),
    agent: run.agent,
    input: run.input,
    status: run.status ?? "queued",
    sessionId: run.input.sessionId ?? createId("session"),
    traceId: createId("trace"),
    createdAt: timestamp,
    updatedAt: timestamp,
    checkpoints: [],
    ...(run.metadata !== undefined ? { metadata: run.metadata } : {})
  };
}

export function patchDurableRunRecord(current: DurableRunRecord, patch: DurableRunPatch): DurableRunRecord {
  assertClaimFence(current, patch);
  // Called under the memory/file/SQLite write lock: recheck a notBefore that changed since a scan.
  const claim = ownField(patch, "status") === "running" && ownField(patch, "startedAt") !== undefined;
  if (claim && retryDeferred(current)) throw new DurableRunClaimError(current.id, current.status);
  const metadata = { ...current.metadata, ...patch.metadata };
  const retry = claim ? retryStateOf(current) : undefined;
  if (retry !== undefined) {
    const { notBefore: _scheduled, ...active } = retry;
    metadata[RETRY_KEY] = active;
  }
  return {
    ...current,
    ...patch,
    updatedAt: nowIso(),
    metadata
  };
}

export function checkpointDurableRunRecord(
  current: DurableRunRecord,
  checkpoint: Omit<DurableRunCheckpoint, "id" | "createdAt">
): DurableRunRecord {
  assertClaimFence(current, checkpoint);
  const internal = privateCheckpoint(checkpoint);
  if (internal && (current.status !== "running" || metadataString(current.metadata, CLAIM_KEY) !== metadataString(checkpoint.metadata, CLAIM_KEY))) {
    throw new DurableRunClaimError(current.id, current.status);
  }
  const saved: DurableRunCheckpoint = {
    id: createId("checkpoint"),
    createdAt: nowIso(),
    ...checkpoint
  };
  return {
    ...current,
    // Superseded snapshots can be large. Keep one transcript (including an oversize tombstone).
    checkpoints: [...(internal && Object.hasOwn(checkpoint.metadata!, TURN_KEY)
      ? current.checkpoints.filter(item => !privateCheckpoint(item) || ownField(item.metadata!, TURN_KEY) == null)
      : current.checkpoints), saved],
    updatedAt: saved.createdAt
  };
}

/** Apply the parking guard, checkpoint and status together under the store's write lock. */
export function parkedDurableRunRecord(
  current: DurableRunRecord,
  status: "paused" | "waiting_for_input",
  reason: string,
  metadata?: JsonObject
): DurableRunRecord {
  assertNotTerminal(current);
  assertNotRunning(current);
  return patchDurableRunRecord(checkpointDurableRunRecord(current, {
    status,
    reason,
    ...(metadata !== undefined ? { metadata } : {})
  }), { status });
}

function isTerminal(status: DurableRunStatus): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

function isClaimable(status: DurableRunStatus): boolean {
  return status === "queued" || status === "paused" || status === "waiting_for_input";
}

function assertClaimable(record: DurableRunRecord, expectedStatus?: DurableRunStatus): void {
  if (retryDeferred(record) || !isClaimable(record.status) || (expectedStatus !== undefined && record.status !== expectedStatus)) {
    throw new DurableRunClaimError(record.id, record.status);
  }
}

function isDurableRunClaimConflict(error: unknown): boolean {
  return error instanceof DurableRunClaimError;
}

async function parkDurableRun(
  store: DurableRunStore,
  id: string,
  status: "paused" | "waiting_for_input",
  reason: string,
  metadata?: JsonObject
): Promise<DurableRunRecord> {
  if (store.park !== undefined) return store.park(id, status, reason, metadata);
  // Legacy custom stores keep their sequential behavior. Cross-worker atomicity requires park().
  const current = await requireRun(store, id);
  assertNotTerminal(current);
  assertNotRunning(current);
  await store.checkpoint(id, { status, reason, ...(metadata !== undefined ? { metadata } : {}) });
  return store.update(id, { status });
}

async function claimDurableRun(
  store: DurableRunStore,
  id: string,
  patch: DurableRunPatch,
  expectedStatus?: DurableRunStatus
): Promise<DurableRunClaimResult> {
  if (isDurableRunClaimStore(store)) {
    return store.claim(id, patch, expectedStatus);
  }
  const current = await requireRun(store, id);
  assertClaimable(current, expectedStatus);
  const claimed = await store.update(id, patch);
  return { previous: current, claimed };
}

/** The recovery write under the store lock; refuses a changed claim or liveness newer than the cutoff. */
export function recoveredDurableRunRecord(
  current: DurableRunRecord,
  expectedStartedAt: string | undefined,
  checkpoint: Omit<DurableRunCheckpoint, "id" | "createdAt">,
  patch: DurableRunPatch,
  staleBefore?: number
): DurableRunRecord | undefined {
  const expectedClaim = metadataString(checkpoint.metadata, CLAIM_KEY);
  if (current.status !== "running" || current.startedAt !== expectedStartedAt ||
      (expectedClaim !== undefined && metadataString(current.metadata, CLAIM_KEY) !== expectedClaim)) {
    return undefined;
  }
  if (staleBefore !== undefined && !isStaleRunning(current, staleBefore, 0)) return undefined;
  return patchDurableRunRecord(checkpointDurableRunRecord(current, checkpoint), patch);
}

function isDurableRunRecoverStore(store: DurableRunStore): store is DurableRunRecoverStore {
  return typeof (store as Partial<DurableRunRecoverStore>).recoverStale === "function";
}

function isDurableRunClaimStore(store: DurableRunStore): store is DurableRunClaimStore {
  return typeof (store as Partial<DurableRunClaimStore>).claim === "function";
}

function isDurableRunCreateIfAbsentStore(store: DurableRunStore): store is DurableRunCreateIfAbsentStore {
  return typeof (store as Partial<DurableRunCreateIfAbsentStore>).createIfAbsent === "function";
}

/** Metadata key holding a run's own dispatch deadline (`DurableRunSubmitOptions.maxDurationMs`). */
export const DURABLE_RUN_MAX_DURATION_KEY = "durableRunMaxDurationMs" as const;

function durableRunCreateFor(agent: AgentSpec, input: RunInput, options: DurableRunSubmitOptions,
  retry: DurableRunRetryOptions | undefined, store: DurableRunStore): DurableRunCreate {
  rejectReservedRetryKey(options.metadata);
  const runMetadata = retry === undefined ? options.metadata : { ...options.metadata, [RETRY_KEY]: initialRetryState(retry, store) };
  const metadata: JsonObject | undefined = options.maxDurationMs !== undefined
    ? { ...runMetadata, [DURABLE_RUN_MAX_DURATION_KEY]: options.maxDurationMs }
    : runMetadata;
  return {
    agent,
    input,
    status: options.paused ? "paused" : "queued",
    ...(metadata !== undefined ? { metadata } : {})
  };
}

const RETRY_KEY = "durableRunRetry";
type RetryState = JsonObject & { maxAttempts: number; backoffMs: number; backoffFactor: number; maxBackoffMs: number;
  attempt: number; predicateRequired: boolean; notBefore?: string };

// The record key `omega run --durable --no-mcp` writes ("off"), which the `omega worker` that claims the run reads to
// start no MCP server for it (packages/cli/src/run-mcp.ts). "off" only narrows what a worker starts; any other value
// from caller metadata could turn the servers back on for such a run, so it is refused like durableRunRetry.
const RUN_MCP_MODE_KEY = "omegaRunMcpMode";

function rejectReservedRetryKey(metadata: JsonObject | undefined): void {
  if (metadata !== undefined && Object.hasOwn(metadata, RETRY_KEY)) throw new Error(`${RETRY_KEY} is reserved.`);
  if (metadata !== undefined && Object.hasOwn(metadata, RUN_MCP_MODE_KEY) && metadata[RUN_MCP_MODE_KEY] !== "off") {
    throw new Error(`${RUN_MCP_MODE_KEY} is reserved: caller metadata may set it only to "off".`);
  }
}

function initialRetryState(policy: DurableRunRetryOptions, store: DurableRunStore): RetryState {
  if (!isDurableRunRecoverStore(store) || !isDurableRunClaimStore(store)) {
    throw new Error("Durable run retry requires atomic claim and recovery.");
  }
  const maxAttempts = ownField(policy, "maxAttempts");
  const backoffMs = ownField(policy, "backoffMs") ?? 1000;
  const backoffFactor = ownField(policy, "backoffFactor") ?? 2;
  const maxBackoffMs = ownField(policy, "maxBackoffMs") ?? 60_000;
  const predicate = ownField(policy, "nonRetryable");
  if (maxAttempts === undefined || !Number.isSafeInteger(maxAttempts) || maxAttempts < 1 ||
      !Number.isSafeInteger(backoffMs) || backoffMs < 0 || !Number.isFinite(backoffFactor) || backoffFactor < 1 ||
      !Number.isSafeInteger(maxBackoffMs) || maxBackoffMs < 0 || (predicate !== undefined && typeof predicate !== "function")) {
    throw new RangeError("Invalid durable run retry policy.");
  }
  return { attempt: 1, maxAttempts, backoffMs, backoffFactor, maxBackoffMs, predicateRequired: predicate !== undefined };
}

function retryStateOf(record: DurableRunRecord): RetryState | undefined {
  return record.metadata === undefined ? undefined : ownField(record.metadata, RETRY_KEY) as RetryState | undefined;
}

function retryDeferred(record: DurableRunRecord): boolean {
  const state = retryStateOf(record);
  const notBefore = state == null ? undefined : ownField(state, "notBefore");
  return notBefore !== undefined && (typeof notBefore !== "string" || !(Date.parse(notBefore) <= Date.now()));
}

// Runtime policy denials, run limits and operator/caller aborts are terminal, independent of the retry budget.
const TERMINAL_RUN_ERRORS = new Set(["AbortError", "OmegaModelRefusalError", "OmegaGuardrailBlockedError",
  "OmegaGuardrailUnenforcedError", "OmegaSpendBudgetExceededError", "OmegaRunLimitExceededError", "ToolPermissionRequiredError",
  "CallLimitExceededError", "OmegaPauseTurnLimitError", "OmegaFinalResponseRequiredError"]);
// The runtime journal's refusal to execute a started step again: its external effect is indeterminate, so a fresh
// attempt (whose model may vary the call) could repeat the effect. The runtime throws it as a plain Error.
const INDETERMINATE_JOURNAL_STEP =
  /^Durable tool step .+ is [a-z_]+; its external effect is indeterminate, so Omega will not execute it again\.$/s;

function isIndeterminateJournalStep(message: unknown): boolean {
  return typeof message === "string" && INDETERMINATE_JOURNAL_STEP.test(message);
}

/**
 * One chain entry's positive retryable class: a model request proven not sent, an HTTP 429 the provider did not
 * mark as spent quota, a 5xx marked `replaySafe: true`, or {@link Retryable}. Terminal marks are checked by the caller.
 */
function isPositiveRetryable(entry: object): boolean {
  if (entry instanceof Retryable || modelRequestDispatchState(entry) === false) return true;
  const status = ownField(entry, "status");
  if (status === 429) return ownField(entry, "refused") !== false;
  return typeof status === "number" && Number.isInteger(status) && status >= 500 && status <= 599 &&
    ownField(entry, "replaySafe") === true;
}

/**
 * Whether an error chain carries a positive retryable class. When `errors` is non-empty (an aggregate), every member
 * must carry a positive retryable class; the aggregate's own class does not cover an unclassified member.
 */
function chainRetryable(entry: unknown, known: Map<unknown, boolean>): boolean {
  if (!entry || typeof entry !== "object") return false;
  const answer = known.get(entry);
  if (answer !== undefined) return answer;
  known.set(entry, false);
  const errors = ownField(entry, "errors");
  const retryable = Array.isArray(errors) && errors.length > 0
    ? errors.every((member) => chainRetryable(member, known))
    : isPositiveRetryable(entry) || chainRetryable(ownField(entry, "cause"), known);
  known.set(entry, retryable);
  return retryable;
}

function nextRetryTime(state: RetryState, error: unknown, veto: DurableRunRetryOptions["nonRetryable"]): string | undefined {
  try {
    if (!Number.isSafeInteger(state.attempt) || state.attempt < 1 || !Number.isSafeInteger(state.maxAttempts) ||
        state.attempt >= state.maxAttempts || !Number.isSafeInteger(state.backoffMs) || state.backoffMs < 0 ||
        !Number.isSafeInteger(state.maxBackoffMs) || state.maxBackoffMs < 0 || !Number.isFinite(state.backoffFactor) ||
        state.backoffFactor < 1 || typeof state.predicateRequired !== "boolean") return undefined;
    if (isOneKeyResendForbidden(error) || isModelTransportFinal(error)) return undefined;
    const dispatched = modelRequestDispatchState(error);
    if (dispatched === true || dispatched === "unknown") return undefined;
    const http = modelErrorHttpStatus(error);
    if (http !== undefined && http < 500 && ![408, 409, 429].includes(http)) return undefined;
    // Default-deny: some entry of the chain must carry a positive retryable class.
    const now = Date.now();
    let delay = state.backoffMs === 0 ? 0 : Math.min(state.maxBackoffMs, state.backoffMs * state.backoffFactor ** (state.attempt - 1));
    // SDKs may wrap a typed provider error or expose raw headers on the error/response.
    const pending: unknown[] = [error];
    const seen = new Set<unknown>();
    while (pending.length) {
      const entry = pending.pop();
      if (!entry || typeof entry !== "object" || seen.has(entry)) continue;
      if (seen.size >= 32) return undefined;
      seen.add(entry);
      const name = ownField(entry, "name");
      // A remote-MCP approval stop follows approved mcp_calls that already ran on the remote server.
      if (entry instanceof NonRetryable || entry instanceof OpenAIResponsesMcpApprovalRequiredError || isProviderMaskRefusal(entry) ||
          (typeof name === "string" && TERMINAL_RUN_ERRORS.has(name)) || ownField(entry, "code") === "ABORT_ERR" ||
          ownField(entry, "replaySafe") === false || (ownField(entry, "status") === 429 && ownField(entry, "refused") === false) ||
          isIndeterminateJournalStep(ownField(entry, "message"))) return undefined;
      const ms = ownField(entry, "retryAfterMs");
      if (typeof ms === "number" && ms >= 0) delay = Math.max(delay, Math.min(ms, MAX_DURABLE_RUN_RETRY_AFTER_MS));
      const response = ownField(entry, "response");
      for (const headers of [ownField(entry, "headers"), response == null ? undefined : ownField(response, "headers"), ownField(entry, "responseHeaders")]) {
        if (headers === null || typeof headers !== "object") continue;
        // Fetch Headers implements get() on its prototype, while SDKs can provide a string dictionary.
        const parsed = headers instanceof Headers ? headers : new Headers(Object.entries(headers)
          .filter((pair): pair is [string, string] => typeof pair[1] === "string"));
        delay = Math.max(delay, Math.min(retryAfterMsFromHeaders(parsed, now) ?? 0, MAX_DURABLE_RUN_RETRY_AFTER_MS));
      }
      pending.push(ownField(entry, "cause"));
      const errors = ownField(entry, "errors");
      if (Array.isArray(errors)) { if (errors.length > 32) return undefined; pending.push(...errors); }
    }
    if (!chainRetryable(error, new Map())) return undefined;
    if (state.predicateRequired && veto?.(error) !== false) return undefined;
    return new Date(now + Math.ceil(delay)).toISOString();
  } catch {
    // Uninspectable errors, an invalid timestamp or a throwing user veto do not grant another attempt.
    return undefined;
  }
}

function metadataPositiveNumber(metadata: JsonObject | undefined, key: string): number | undefined {
  const value = metadata?.[key];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * The heartbeat for a run dispatched by a worker that recovers stale runs: at most a third of its
 * `recoverStaleAfterMs`, so a sibling worker with the same threshold never finds that live run stale.
 * A threshold whose third is under the minimum heartbeat (0 recovers any running run) keeps `intervalMs`.
 */
function heartbeatWithinStaleThreshold(intervalMs: number, recoverStaleAfterMs: number | undefined): number {
  if (recoverStaleAfterMs === undefined || !Number.isFinite(recoverStaleAfterMs)) return intervalMs;
  const third = Math.floor(recoverStaleAfterMs / 3);
  return third >= DURABLE_RUN_MIN_HEARTBEAT_MS ? Math.min(intervalMs, third) : intervalMs;
}

function isStaleRunning(record: DurableRunRecord, nowMs: number, recoverStaleAfterMs: number): boolean {
  const startedAt = Date.parse(record.startedAt ?? "");
  const updatedAt = Date.parse(record.updatedAt);
  const timestamp = Number.isFinite(updatedAt) && (!Number.isFinite(startedAt) || updatedAt > startedAt)
    ? updatedAt
    : startedAt;
  return Number.isFinite(timestamp) && nowMs - timestamp >= recoverStaleAfterMs;
}

function durableRunRecoveryActionInput(input: RunInput, metadata: JsonObject): RunInput {
  return {
    ...input,
    metadata: {
      ...(input.metadata ?? {}),
      ...metadata
    }
  };
}

function durableRunDueTaskInput(input: RunInput, metadata: JsonObject): RunInput {
  return {
    ...input,
    metadata: {
      ...(input.metadata ?? {}),
      ...metadata
    }
  };
}

function durableRunRecoveryActionMetadata(
  action: OmegaDurableTaskRecoveryAction,
  actionKey: string,
  metadata: JsonObject | undefined
): JsonObject {
  return {
    ...(metadata ?? {}),
    recoveryBindingProtocol: OMEGA_DURABLE_TASK_RECOVERY_RUN_BINDING_PROTOCOL,
    durableTaskRecoveryActionKey: actionKey,
    durableTaskRecoveryAction: action.action,
    durableTaskRecoveryDecision: action.decision,
    durableTaskRecoveryStatus: action.recoveryStatus,
    durableTaskRecoveryPlanId: action.planId,
    durableTaskRecoveryPlanFingerprint: action.planFingerprint,
    durableTaskId: action.taskId,
    durableTaskEpochId: action.epochId,
    durableTaskRecoveryAppliedAt: action.at,
    durableTaskPendingStepIds: [...action.pendingStepIds],
    durableTaskRollbackStepIds: [...action.rollbackStepIds],
    durableTaskFailedStepIds: [...action.failedStepIds],
    durableTaskUnsafeStartedStepIds: [...action.unsafeStartedStepIds],
    ...(action.nextStepId !== undefined ? { durableTaskNextStepId: action.nextStepId } : {}),
    ...(action.resumeFromSequence !== undefined ? { durableTaskResumeFromSequence: action.resumeFromSequence } : {}),
    ...(action.metadata !== undefined ? { durableTaskRecoveryMetadata: action.metadata } : {})
  };
}

function durableRunDueTaskMetadata(
  plan: OmegaDurableTaskSchedulePlan,
  scheduleRunKey: string,
  metadata: JsonObject | undefined
): JsonObject {
  return {
    ...(metadata ?? {}),
    scheduleBindingProtocol: OMEGA_DURABLE_TASK_SCHEDULE_RUN_BINDING_PROTOCOL,
    durableTaskScheduleRunKey: scheduleRunKey,
    durableTaskSchedulePlanId: plan.planId,
    durableTaskSchedulePlanFingerprint: plan.fingerprint,
    durableTaskScheduleId: plan.scheduleId,
    durableTaskId: plan.taskId,
    durableTaskEpochId: plan.nextEpochId,
    durableTaskScheduleCadence: plan.cadence,
    durableTaskScheduleDueReason: plan.dueReason,
    durableTaskScheduleDueState: {
      due: plan.dueState.due,
      reason: plan.dueState.reason,
      now: plan.dueState.now,
      ...(plan.dueState.lastRunAt !== undefined ? { lastRunAt: plan.dueState.lastRunAt } : {}),
      ...(plan.dueState.nextRunAt !== undefined ? { nextRunAt: plan.dueState.nextRunAt } : {}),
      ...(plan.dueState.elapsedMs !== undefined ? { elapsedMs: plan.dueState.elapsedMs } : {}),
      ...(plan.dueState.intervalMs !== undefined ? { intervalMs: plan.dueState.intervalMs } : {})
    },
    durableTaskExpectedStepIds: [...plan.expectedStepIds]
  };
}

function durableRunRecoveryActionDefaultPaused(action: OmegaDurableTaskRecoveryAction): boolean {
  return action.action === "request_review" || action.action === "mark_terminal";
}

function durableRunRecoveryActionDefaultReason(action: OmegaDurableTaskRecoveryAction): string {
  switch (action.action) {
    case "queue_epoch":
      return `Queued durable-task epoch ${action.taskId}/${action.epochId} from recovery plan ${action.planId}.`;
    case "request_compensation":
      return `Queued compensation for durable-task epoch ${action.taskId}/${action.epochId} from recovery plan ${action.planId}.`;
    case "request_review":
      return `Queued operator review for durable-task epoch ${action.taskId}/${action.epochId} from recovery plan ${action.planId}.`;
    case "mark_terminal":
      return `Marked durable-task epoch ${action.taskId}/${action.epochId} terminal from recovery plan ${action.planId}.`;
  }
}

function durableRunDueTaskDefaultReason(plan: OmegaDurableTaskSchedulePlan): string {
  return `Queued durable-task schedule ${plan.scheduleId} epoch ${plan.nextEpochId} because ${plan.dueReason}.`;
}

function metadataString(metadata: JsonObject | undefined, key: string): string | undefined {
  const value = metadata && ownField(metadata, key);
  return typeof value === "string" ? value : undefined;
}

function assertNotTerminal(record: DurableRunRecord): void {
  if (isTerminal(record.status)) {
    throw new Error(`Durable run ${record.id} is ${record.status} and cannot be changed.`);
  }
}

function assertNotRunning(record: DurableRunRecord): void {
  if (record.status === "running") {
    throw new Error(
      `Durable run ${record.id} is running; wait-for-input applies to queued runs. Pause it, cancel it or wait for it to finish.`
    );
  }
}

async function requireRun(store: DurableRunStore, id: string): Promise<DurableRunRecord> {
  const record = await store.get(id);
  return requireKnownRun(record, id);
}

function requireKnownRun(record: DurableRunRecord | undefined, id: string): DurableRunRecord {
  if (!record) {
    throw new Error(`Durable run not found: ${id}`);
  }
  return record;
}

export function isDurableRunRecord(value: unknown): value is DurableRunRecord {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Partial<DurableRunRecord>;
  return (
    typeof record.id === "string" &&
    typeof record.traceId === "string" &&
    typeof record.sessionId === "string" &&
    typeof record.status === "string" &&
    Boolean(record.agent) &&
    Boolean(record.input) &&
    Array.isArray(record.checkpoints)
  );
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * Extract a DurableRunRecoveredBoundary from a run record's metadata if the
 * record carries durable-task resume-from-sequence information.
 *
 * The durable-task recovery action scheduler populates
 * `durableTaskResumeFromSequence` and optionally `durableTaskNextStepId` on
 * the metadata it writes into a DurableRunRecord (via
 * `durableRunRecoveryActionMetadata`).  We forward these as a typed boundary
 * so the dispatch layer can inject them into the runtime input.
 */
function durableRunRecoveredBoundaryFromMetadata(
  metadata: JsonObject | undefined
): DurableRunRecoveredBoundary | undefined {
  if (metadata === undefined) {
    return undefined;
  }
  const seq = metadata[OMEGA_DURABLE_RUN_RECOVERED_BOUNDARY_KEY];
  if (seq !== null && typeof seq === "object" && !Array.isArray(seq)) {
    // Already a boundary object (written by a previous recovery cycle).
    const boundary = seq as Record<string, unknown>;
    if (typeof boundary["resumeFromSequence"] === "number") {
      return {
        resumeFromSequence: boundary["resumeFromSequence"] as number,
        ...(typeof boundary["nextStepId"] === "string" ? { nextStepId: boundary["nextStepId"] as string } : {})
      };
    }
  }
  // Fall back to the raw durable-task fields written by the recovery scheduler.
  const rawSeq = metadata["durableTaskResumeFromSequence"];
  if (typeof rawSeq === "number") {
    const nextStepId = metadata["durableTaskNextStepId"];
    return {
      resumeFromSequence: rawSeq,
      ...(typeof nextStepId === "string" ? { nextStepId } : {})
    };
  }
  return undefined;
}

/**
 * Build the metadata patch that forward-carries the durable-task resume
 * boundary from a stale run into the re-queued recovery record.
 *
 * If the stale record has no durable-task journal metadata, returns an empty
 * object — the caller merges this in, so no-journal runs are unaffected.
 */
function buildRecoveredBoundaryMetadata(metadata: JsonObject | undefined): JsonObject {
  const boundary = durableRunRecoveredBoundaryFromMetadata(metadata);
  if (boundary === undefined) {
    return {};
  }
  return {
    [OMEGA_DURABLE_RUN_RECOVERED_BOUNDARY_KEY]: boundary as unknown as JsonObject
  };
}

// Imports are hoisted; this one sits last so the lines above keep the numbers the docs cite.
import { guardrailOutcomesJson } from "./guardrails.js";
import { durableRunReason, durableRunRetry } from "./runs-reason.js";
import { maskedEventErrorText } from "./known-value-error-text.js";
import {
  DURABLE_RUN_CALLER_ABORT_ACTOR, durableRunActorField, durableRunControlActor, durableRunControlEvent, durableRunPauseRequestActor,
  durableRunPauseRequestActorField, type DurableRunControlOptions
} from "./runs-control.js";
export {
  DURABLE_RUN_CALLER_ABORT_ACTOR, DURABLE_RUN_OPERATOR_ACTOR, durableRunControlFromTraceEvent, type DurableRunControlOptions
} from "./runs-control.js";

const MISSING_PROVIDER_LINE_RE = /No provider is registered for model '([^']+)'\.[^\n]*/g;

function durableWorkerMissingProviderBackendFlags(modelId: string): string {
  const parts = /^([a-z][a-z0-9-]*):([A-Za-z0-9._/-]+)$/.exec(modelId);
  return parts !== null ? `--backend ${parts[1]} --model ${parts[2]}` : `--backend <vendor> --model ${modelId}`;
}

function formatDurableWorkerMissingProviderError(message: string, claimedMetadata: JsonObject | undefined): string {
  if (claimedMetadata === undefined || metadataString(claimedMetadata, "assignedWorkerId") === undefined) return message;
  if (!message.includes("No provider is registered for model '")) return message;
  return message.replace(
    MISSING_PROVIDER_LINE_RE,
    (_match, modelId: string) =>
      `No provider is registered for model '${modelId}'. Pass --provider-id ${modelId} on omega worker, or queue the run with ${durableWorkerMissingProviderBackendFlags(modelId)}.`,
  );
}
