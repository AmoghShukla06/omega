// Studio's own run index: one concern. One row per durable run, kept beside core's record and never inside
// it, holding Studio's lifecycle status (running, paused, interrupted, cancelled, or core's settled status),
// which process owns the run, and the run as of its last durable checkpoint (steps and checkpoints), which
// is what Continue resumes from after a crash. Every owner write is fenced by the owner's attempt token.
//
// On a store opened with run events (StudioRunNotices), every write that gives an attempt its final state (succeeded,
// failed, cancelled or interrupted) also queues that attempt's run notice, in the same write: no attempt's final state
// is ever visible without its notice, and no notice exists without its final state. Direct callbacks also notify a
// settled pause or wait once per attempt. A thread copy (fork/thread-copy.ts) queues nothing: its copied runs keep their
// status, but no attempt of theirs ended here.
//
// A process can die after core saved an attempt's result and before this row was settled. Recovery (endGone) then reads
// core's saved record, when this store's file holds core's records: a record that settled past the row's last checkpoint
// settles the row with core's status and its notice reports that outcome; anything else interrupts the run.

import { requestStartMetadata } from "../content-lane/copy-provenance.js";
import type {
  AgentWorkflow, AgentWorkflowCheckpoint, AgentWorkflowRunInput, AgentWorkflowStepResult, JsonObject, WorkflowBreakpoints
} from "@omega/core";
import {
  publishedRequestMetadata, type StudioRunEventView, type StudioRunInterruptCode, type StudioRunStatus
} from "@omega/studio-protocol";
import { buildRunNoticeBody, planRunNotice, type StudioNoticeRunFacts } from "./run-notice-body.js";
import { changes, sqliteTransaction, type SqliteConnection, type SqliteValue } from "../store/sqlite.js";
import { claimNotice, settleNoticeObligations } from "../store/revision-drain.js";
import { adoptRevisionQueue, settleRevisionWork } from "../store/revision-work.js";
import type { StudioRunNoticeInsert } from "./run-store-records.js";
import { copyRuntimeIdentity, ownRuntime, RevisionOwnership, revisionOwner, runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";

/** The process and execution attempt that owns a running run. */
export interface StudioRunOwner {
  readonly pid: number;
  /** The Studio server instance in that process. */
  readonly server: string;
  /** The execution attempt; every owner write is fenced by it. */
  readonly attempt: string;
  readonly runtime?: RuntimeIdentity;
  /**
   * The runtime incarnation (server replica) that serves a legacy owner, one without `runtime`. On a store with lease
   * liveness on (runs/runtime-leases.ts) recovery asks its lease, not the PID, whether the owner is alive.
   */
  readonly incarnation?: RuntimeIdentity;
}

export interface StudioRunIndexEntry {
  readonly id: string;
  readonly workflowId: string;
  readonly status: StudioRunStatus;
  readonly owner?: StudioRunOwner;
  /** How many execution attempts the run has had. */
  readonly attempt: number;
  readonly executionId?: string;
  readonly traceId: string;
  readonly createdAt: string;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly interruptedAt?: string;
  readonly lastCheckpointId?: string;
  /** Core's claim on the run's waiting record, held by the current attempt (kept for crash recovery). */
  readonly coreClaimId?: string;
  readonly workflow: AgentWorkflow;
  /** The input the run executes with (a resume's input carries its decision). */
  readonly input: AgentWorkflowRunInput;
  /** Allowlisted original request metadata, separate from mutable execution input; forks/replays publish none. */
  readonly publishedMetadata?: JsonObject;
  /** The metadata a run was started with, written by its first start: a resume does not change it. */
  readonly startMetadata?: JsonObject;
  readonly breakpoints?: WorkflowBreakpoints;
  readonly steps: readonly AgentWorkflowStepResult[];
  readonly checkpoints: readonly AgentWorkflowCheckpoint[];
}

/** What an attempt writes when it starts owning a run: a new run, or a resume of a stored one. */
export interface StudioRunStart {
  readonly id: string;
  readonly workflowId: string;
  readonly traceId: string;
  readonly executionId: string;
  readonly createdAt: string;
  readonly startedAt: string;
  readonly workflow: AgentWorkflow;
  readonly input: AgentWorkflowRunInput;
  readonly breakpoints?: WorkflowBreakpoints;
  readonly steps: readonly AgentWorkflowStepResult[];
  readonly checkpoints: readonly AgentWorkflowCheckpoint[];
  readonly coreClaimId?: string;
  /** The metadata the run was first started with, when `input` is a resume's input; a stored start metadata takes precedence. */
  readonly startMetadata?: JsonObject;
  /** Initial status: running, or paused when a stored paused record is adopted without an owner. */
  readonly status?: StudioRunStatus;
}

export interface StudioRunClaimOptions {
  /** The statuses a Continue may claim from. */
  readonly from: readonly StudioRunStatus[];
  /** The checkpoint the caller read; the claim fails when the run is at another. */
  readonly lastCheckpointId: string;
  readonly at: string;
}

export interface StudioRunAttachment {
  readonly executionId?: string;
  readonly coreClaimId?: string;
  readonly breakpoints?: WorkflowBreakpoints;
}

export interface StudioRunProgress {
  readonly steps: readonly AgentWorkflowStepResult[];
  readonly checkpoints: readonly AgentWorkflowCheckpoint[];
  readonly at: string;
}

/** Thrown when an owner write finds the run owned by another attempt: this attempt must stop. */
export class StudioRunOwnershipLost extends Error {
  constructor(readonly runId: string) {
    super(`Studio no longer owns run ${runId}; another process took it over. This attempt stops without writing.`);
    this.name = "StudioRunOwnershipLost";
  }
}

/** What a run index reads besides its own rows. */
export interface StudioRunIndexOptions {
  /**
   * Core's run records are in this index's own file (the dev store's own core store), so recovery can read what core
   * saved for a run whose process died (endGone). Without it recovery interrupts every such run.
   */
  readonly coreRecords?: boolean;
  /** The sync lease read, only with lease liveness on (StudioDevStore.open({ runtimeLeaseLiveness: true })). */
  readonly runtimeLeases?: { isLiveSync(identity: RuntimeIdentity): boolean | undefined };
  /**
   * Revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off; read once by StudioDevStore.open): a managed-revision run is recovered only on proof
   * that its incarnation's exact container stopped; an expired or revoked lease fences a writer, it is not that proof.
   */
  readonly revisionOverlap?: boolean;
}

/** No trusted death receipt exists yet; only one (later slices) may make this true. */
export function revisionDeathProven(): boolean {
  return false;
}

/** Core's saved record of a run that settled past its index row (StudioRunIndex.endGone): what the row takes from it. */
interface StudioCoreOutcome {
  readonly status: "succeeded" | "failed" | "refused";
  readonly stepsJson: string;
  readonly checkpointsJson: string;
  readonly lastCheckpointId: string | null;
  /** When core says the run ended, or undefined when its record says no valid time. */
  readonly endedAt: string | undefined;
}

export class StudioRunIndex {
  constructor(
    private readonly db: SqliteConnection, private readonly notices?: StudioRunNotices, private readonly options: StudioRunIndexOptions = {}
  ) {}

  /** Gates share the index connection, so their callbacks are one SQLite write. */
  get revisionOwnership(): RevisionOwnership { return new RevisionOwnership(this.db); }

  /** Present only with lease liveness on: a legacy owner's incarnation lease, read inside one SQLite write. */
  get runtimeLeases(): StudioRunIndexOptions["runtimeLeases"] { return this.options.runtimeLeases; }

  get(id: string): StudioRunIndexEntry | undefined {
    const row = this.db.prepare("SELECT * FROM studio_runs WHERE id = ?").get(id);
    return row === undefined ? undefined : entryFromRow(row);
  }

  /** Upgrade a run that cannot pause. Remove its request fallback and live override in the same write,
   * returning only IDs actually removed so racing continuations cannot report them twice. */
  discardBreakpoints(id: string, owner: StudioRunOwner, takeLive: () => WorkflowBreakpoints | undefined): string[] {
    const discard = () => inOneWrite(this.db, () => {
      const live = takeLive();
      const row = this.db.prepare("SELECT breakpoints_json FROM studio_runs WHERE id = ?").get(id);
      const stored = typeof row?.breakpoints_json === "string" ? JSON.parse(row.breakpoints_json) as WorkflowBreakpoints : undefined;
      if (stored !== undefined) this.db.prepare("UPDATE studio_runs SET breakpoints_json = NULL WHERE id = ?").run(id);
      return [...new Set([...(live?.before ?? []), ...(live?.after ?? []), ...(stored?.before ?? []), ...(stored?.after ?? [])])];
    });
    const expected = revisionOwner(owner);
    return expected === undefined ? discard() : this.revisionOwnership.withCurrentAdmission(expected.runtime, discard);
  }

  /** Every indexed run, newest first. */
  list(): StudioRunIndexEntry[] {
    return this.db.prepare("SELECT * FROM studio_runs ORDER BY created_at DESC, id ASC").all().map(entryFromRow);
  }

  /**
   * What a change of any run's lifecycle changes, read from light columns only (no run JSON): status, attempt, owner,
   * checkpoint and time, in row order. Equal strings mean no run started, moved, settled or went away in between.
   */
  changeSignature(): string {
    const row = this.db.prepare(`SELECT COUNT(*) AS n, group_concat(id || '/' || status || '/' || attempt || '/' || IFNULL(owner_attempt, '') || '/' ||
      IFNULL(last_checkpoint_id, '') || '/' || updated_at, ',') AS runs FROM studio_runs`).get();
    return `${String(row?.n ?? 0)}:${String(row?.runs ?? "")}`;
  }

  /** Every indexed run's execution attempts so far, by id (light columns only). */
  attempts(): Map<string, number> {
    return new Map(this.db.prepare("SELECT id, attempt FROM studio_runs").all().map((row) => [String(row.id), Number(row.attempt)]));
  }

  /** Runs some process says it is executing right now. */
  running(): StudioRunIndexEntry[] {
    return this.db.prepare("SELECT * FROM studio_runs WHERE status = 'running'").all().map(entryFromRow);
  }

  /** Records that `owner` executes the run from now on (a new run, or a resume under a core claim). */
  start(start: StudioRunStart, owner: StudioRunOwner | undefined): void {
    const status = start.status ?? "running";
    const now = start.checkpoints.at(-1)?.createdAt ?? start.startedAt;
    this.startMetadataColumn();
    // start_metadata_json is set by the insert, or by a conflict only while it is empty (a run started before the column
    // existed): a resume replaces input_json, and the start metadata stays.
    this.db.prepare(`
      INSERT INTO studio_runs (
        id, workflow_id, status, owner_pid, owner_server, owner_attempt, attempt, execution_id, trace_id,
        created_at, started_at, updated_at, interrupted_at, last_checkpoint_id, core_claim_id,
        workflow_json, input_json, breakpoints_json, steps_json, checkpoints_json, owner_runtime, owner_incarnation, start_metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status, owner_pid = excluded.owner_pid, owner_server = excluded.owner_server,
        owner_attempt = excluded.owner_attempt, execution_id = excluded.execution_id, owner_runtime = excluded.owner_runtime,
        owner_incarnation = excluded.owner_incarnation,
        attempt = CASE WHEN studio_runs.status = 'queued' THEN 1 ELSE studio_runs.attempt + 1 END,
        started_at = CASE WHEN studio_runs.status = 'queued' THEN excluded.started_at ELSE studio_runs.started_at END,
        trace_id = excluded.trace_id, updated_at = excluded.updated_at, interrupted_at = NULL,
        last_checkpoint_id = excluded.last_checkpoint_id, core_claim_id = excluded.core_claim_id,
        workflow_json = excluded.workflow_json, input_json = excluded.input_json,
        breakpoints_json = excluded.breakpoints_json, steps_json = excluded.steps_json, checkpoints_json = excluded.checkpoints_json,
        start_metadata_json = COALESCE(studio_runs.start_metadata_json, excluded.start_metadata_json)
    `).run(
      start.id, start.workflowId, status, owner?.pid ?? null, owner?.server ?? null, owner?.attempt ?? null,
      start.executionId, start.traceId, start.createdAt, start.startedAt, now,
      start.checkpoints.at(-1)?.id ?? null, start.coreClaimId ?? null,
      JSON.stringify(start.workflow), JSON.stringify(start.input), json(start.breakpoints),
      JSON.stringify(start.steps), JSON.stringify(start.checkpoints), runtimeKey(ownRuntime(owner)), runtimeKey(ownIncarnation(owner)),
      startMetadataJson(start.startMetadata === undefined ? start.input : { metadata: start.startMetadata })
    );
  }

  /** Publishes only a new request's projection at its first event, before any checkpoint or live reply. */
  publishRequestMetadata(id: string, owner: StudioRunOwner, requestMetadata: JsonObject | undefined): void {
    const metadata = publishedRequestMetadata(requestMetadata);
    if (metadata === undefined) return;
    const write = () => inOneWrite(this.db, () => {
      // Upgrade on a write, not construction: candidate indexes can be opened read-only on an older file.
      if (!this.db.prepare("PRAGMA table_info(studio_runs)").all().some((column) =>
        Object.hasOwn(column, "name") && column.name === "published_metadata_json")) {
        this.db.exec("ALTER TABLE studio_runs ADD COLUMN published_metadata_json TEXT");
      }
      // start() replaces execution input on resume, but never this write-once projection.
      this.fenced(id, owner, `UPDATE studio_runs SET published_metadata_json = COALESCE(published_metadata_json, ?)
        WHERE id = ? AND owner_attempt = ?`, JSON.stringify(metadata), id, owner.attempt);
    });
    const expected = revisionOwner(owner);
    if (expected === undefined) write();
    else this.revisionOwnership.withAttempt(id, expected, write);
  }

  /**
   * Adds the start metadata column on a write (an index opened read-only on an older file keeps its schema). Read on
   * each write, not remembered: a transaction that rolls back takes the added column with it.
   */
  private startMetadataColumn(): void {
    const missing = () => !this.db.prepare("PRAGMA table_info(studio_runs)").all().some((column) =>
      Object.hasOwn(column, "name") && column.name === "start_metadata_json");
    // Only a file without the column takes a write here; checked again inside it, so a second process on the file that
    // added the column first is not met with a duplicate column.
    if (missing()) inOneWrite(this.db, () => { if (missing()) this.db.exec("ALTER TABLE studio_runs ADD COLUMN start_metadata_json TEXT"); });
  }

  /**
   * A run that waits to start (runs/schedule.ts): no owner, no attempt yet, no execution. Its first attempt
   * takes the row over (`start`), setting its start time then.
   */
  queue(run: Pick<StudioRunStart, "id" | "workflowId" | "createdAt" | "workflow" | "input" | "breakpoints">): void {
    this.startMetadataColumn();
    this.db.prepare(`
      INSERT INTO studio_runs (
        id, workflow_id, status, owner_pid, owner_server, owner_attempt, attempt, execution_id, trace_id,
        created_at, started_at, updated_at, interrupted_at, last_checkpoint_id, core_claim_id,
        workflow_json, input_json, breakpoints_json, steps_json, checkpoints_json, start_metadata_json
      ) VALUES (?, ?, 'queued', NULL, NULL, NULL, 0, NULL, '', ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, '[]', '[]', ?)
    `).run(run.id, run.workflowId, run.createdAt, run.createdAt, run.createdAt, JSON.stringify(run.workflow), JSON.stringify(run.input), json(run.breakpoints),
      startMetadataJson(run.input));
  }

  /** A queued run that could not start (its entry stopped loading, the worker was gone): failed; false otherwise. */
  failQueued(id: string, at: string): boolean {
    return this.final(id, at, () =>
      changes(this.db.prepare("UPDATE studio_runs SET status = 'failed', updated_at = ? WHERE id = ? AND status = 'queued'").run(at, id)) === 1);
  }

  /**
   * The atomic Continue claim: one conditional UPDATE, so of two concurrent callers (in this process or
   * another sharing the file) exactly one moves the run from `from` to running under its owner.
   */
  claim(id: string, owner: StudioRunOwner, options: StudioRunClaimOptions): boolean {
    const marks = options.from.map(() => "?").join(", ");
    return changes(this.db.prepare(`
      UPDATE studio_runs SET status = 'running', owner_pid = ?, owner_server = ?, owner_attempt = ?, attempt = attempt + 1,
        interrupted_at = NULL, updated_at = ?, owner_runtime = ?, owner_incarnation = ?
      WHERE id = ? AND status IN (${marks}) AND last_checkpoint_id = ?
    `).run(owner.pid, owner.server, owner.attempt, options.at, runtimeKey(ownRuntime(owner)), runtimeKey(ownIncarnation(owner)), id, ...options.from,
      options.lastCheckpointId)) === 1;
  }

  /**
   * Gives back a claim that never executed, restoring the status and the attempt number it had (the claim raised it by
   * one), so the attempt that never ran is never notified and the next one leaves no gap.
   */
  release(id: string, owner: StudioRunOwner, status: StudioRunStatus, interruptedAt?: string, dropCoreClaim = false): void {
    this.fenced(id, owner, `UPDATE studio_runs SET status = ?, owner_pid = NULL, owner_server = NULL, owner_attempt = NULL, interrupted_at = ?,
        attempt = attempt - 1${dropCoreClaim ? ", core_claim_id = NULL" : ""}
      WHERE id = ? AND owner_attempt = ?`,
    status, interruptedAt ?? null, id, owner.attempt);
  }

  /** Records what a claimed attempt learns: its runner execution id, a core claim it took, replaced breakpoints. */
  attach(id: string, owner: StudioRunOwner, attachment: StudioRunAttachment): void {
    this.fenced(id, owner, `UPDATE studio_runs SET execution_id = COALESCE(?, execution_id), core_claim_id = COALESCE(?, core_claim_id),
        breakpoints_json = COALESCE(?, breakpoints_json)
      WHERE id = ? AND owner_attempt = ?`,
    attachment.executionId ?? null, attachment.coreClaimId ?? null, json(attachment.breakpoints), id, owner.attempt);
  }

  /** Persists the run as of a checkpoint that just happened. */
  checkpoint(id: string, owner: StudioRunOwner, progress: StudioRunProgress): void {
    this.fenced(id, owner, `UPDATE studio_runs SET last_checkpoint_id = ?, steps_json = ?, checkpoints_json = ?, updated_at = ?
      WHERE id = ? AND owner_attempt = ?`,
    progress.checkpoints.at(-1)?.id ?? null, JSON.stringify(progress.steps), JSON.stringify(progress.checkpoints), progress.at, id, owner.attempt);
  }

  /**
   * Keeps only the run's newest checkpoint (thread prune `keep_latest`), for a run no attempt owns. Its steps stay, so a
   * fork or Continue at the kept checkpoint sees the same run. False when the run has no row or an attempt owns it.
   */
  keepLatestCheckpoint(id: string): boolean {
    const row = this.db.prepare("SELECT checkpoints_json, owner_attempt FROM studio_runs WHERE id = ?").get(id);
    if (row === undefined || row.owner_attempt !== null) return false;
    const checkpoints = JSON.parse(String(row.checkpoints_json)) as AgentWorkflowCheckpoint[];
    if (checkpoints.length <= 1) return true;
    return changes(this.db.prepare("UPDATE studio_runs SET checkpoints_json = ?, last_checkpoint_id = ? WHERE id = ? AND owner_attempt IS NULL")
      .run(JSON.stringify(checkpoints.slice(-1)), checkpoints.at(-1)!.id, id)) === 1;
  }

  /** The attempt ended and core holds the record: the run is no longer owned. */
  settle(id: string, owner: StudioRunOwner, status: StudioRunStatus, progress: StudioRunProgress, notice?: StudioRunNoticeInsert): void {
    this.final(id, progress.at, () => {
      this.fenced(id, owner, `UPDATE studio_runs SET status = ?, owner_pid = NULL, owner_server = NULL, owner_attempt = NULL, core_claim_id = NULL,
          last_checkpoint_id = ?, steps_json = ?, checkpoints_json = ?, updated_at = ?
        WHERE id = ? AND owner_attempt = ?`,
      status, progress.checkpoints.at(-1)?.id ?? null, JSON.stringify(progress.steps), JSON.stringify(progress.checkpoints), progress.at, id, owner.attempt);
      return true;
    }, undefined, undefined, notice);
  }

  /** Marks a run that no attempt owns cancelled, when it is still in one of `from`; false otherwise. */
  cancelUnowned(id: string, from: readonly StudioRunStatus[], at: string, notice?: StudioRunNoticeInsert): boolean {
    const marks = from.map(() => "?").join(", ");
    return this.final(id, at, () => changes(this.db.prepare(`UPDATE studio_runs SET status = 'cancelled', updated_at = ?
      WHERE id = ? AND owner_attempt IS NULL AND status IN (${marks})`).run(at, id, ...from)) === 1, undefined, undefined, notice);
  }

  /** A waiting run no attempt owns whose kept pause Studio refused to link (K3e): failed; false when it moved on meanwhile. */
  failWaiting(id: string, at: string): boolean {
    return this.final(id, at, () =>
      changes(this.db.prepare("UPDATE studio_runs SET status = 'failed', updated_at = ? WHERE id = ? AND owner_attempt IS NULL AND status = 'waiting'").run(at, id)) === 1);
  }

  /**
   * Ends a waiting run a decision's state update superseded (a new run carries on for it), queuing no notice of its own:
   * the new run has its webhook and reports how the decision ended. False when it moved on meanwhile.
   */
  supersede(id: string, at: string): boolean {
    return changes(this.db.prepare(`UPDATE studio_runs SET status = 'cancelled', updated_at = ?
      WHERE id = ? AND owner_attempt IS NULL AND status = 'waiting'`).run(at, id)) === 1;
  }

  /**
   * Marks a run cancelled when the attempt that owned it was cancelled but ended without settling it (its
   * result could not be saved); false when it moved on meanwhile.
   */
  cancelOwned(id: string, ownerAttempt: string, at: string): boolean {
    return this.final(id, at, () => changes(this.db.prepare(`UPDATE studio_runs SET status = 'cancelled', owner_pid = NULL, owner_server = NULL, owner_attempt = NULL,
        updated_at = ? WHERE id = ? AND status = 'running' AND owner_attempt = ? AND owner_runtime IS NULL`).run(at, id, ownerAttempt)) === 1);
  }

  /** Marks a run interrupted when the attempt that owned it is gone; false when it moved on meanwhile. */
  interrupt(id: string, ownerAttempt: string | undefined, at: string): boolean {
    return this.final(id, at, () => this.interruptRow(id, ownerAttempt, at));
  }

  /**
   * Ends a running attempt whose owner is gone (runs/interrupted-recovery.ts), in one fenced write with its notice. When
   * core's saved record of the run settled past this row (the process died after core saved the attempt's result and
   * before this row was settled), the row takes core's status, steps and checkpoints, and the notice reports that
   * outcome, ending when core says the run ended. Otherwise (no record, a waiting record, which a breakpoint pause is, or
   * a record short of the row's last checkpoint) the run is interrupted, as `interrupt` does. Returns the status written,
   * or undefined when the run moved on meanwhile.
   */
  endGone(id: string, ownerAttempt: string | undefined, at: string): StudioRunStatus | undefined {
    let ended = undefined as StudioRunStatus | undefined;
    let endedAt = at;
    this.final(id, at, () => {
      const saved = this.coreSettledPast(id);
      if (saved === undefined) {
        if (this.interruptRow(id, ownerAttempt, at)) ended = "interrupted";
        return ended !== undefined;
      }
      const changed = changes(this.db.prepare(`UPDATE studio_runs SET status = ?, owner_pid = NULL, owner_server = NULL, owner_attempt = NULL,
          core_claim_id = NULL, last_checkpoint_id = ?, steps_json = ?, checkpoints_json = ?, updated_at = ?
        WHERE id = ? AND status = 'running' AND owner_attempt IS ? AND owner_runtime IS NULL`)
        .run(saved.status, saved.lastCheckpointId, saved.stepsJson, saved.checkpointsJson, at, id, ownerAttempt ?? null)) === 1;
      if (changed) {
        ended = saved.status;
        endedAt = saved.endedAt ?? at;
      }
      return changed;
    }, () => endedAt);
    return ended;
  }

  /** Takes over the queued work this code accepted whose owner is gone, and writes the runs' queuedBy, in one write (store/revision-work.ts). */
  adoptRevisionQueue(runtime: RuntimeIdentity, revisionDigest: string, queuedBy: { readonly pid: number; readonly server: string }) {
    return adoptRevisionQueue(this.db, runtime, revisionDigest, queuedBy);
  }

  /** Ends a run's accepted work once the run ended; false when it has none. Throws `Revision ownership lost` without a live lease. */
  settleWork(runId: string, runtime: RuntimeIdentity, state: "terminal" | "cancelled"): boolean {
    return settleRevisionWork(this.db, runId, runId, state, runtime);
  }

  /** Ends only this still-live runtime attempt, atomically with its notice and any saved core outcome. */
  endOwnedRevision(id: string, owner: StudioRunOwner, at: string, cancelled: boolean): StudioRunStatus | undefined {
    const expected = revisionOwner(owner);
    if (expected === undefined) return undefined;
    return this.revisionOwnership.withAttempt(id, expected, () => {
      const saved = cancelled ? undefined : this.coreSettledPast(id);
      const status = cancelled ? "cancelled" : saved?.status ?? "interrupted";
      const key = runtimeKey(expected.runtime);
      const changed = this.final(id, at, () => {
        if (saved !== undefined) return changes(this.db.prepare(`UPDATE studio_runs SET status = ?, owner_pid = NULL, owner_server = NULL, owner_attempt = NULL,
            core_claim_id = NULL, last_checkpoint_id = ?, steps_json = ?, checkpoints_json = ?, updated_at = ?
          WHERE id = ? AND status = 'running' AND owner_attempt = ? AND owner_runtime = ?`)
          .run(saved.status, saved.lastCheckpointId, saved.stepsJson, saved.checkpointsJson, at, id, expected.attempt, key)) === 1;
        return changes(this.db.prepare(`UPDATE studio_runs SET status = ?, owner_pid = NULL, owner_server = NULL, owner_attempt = NULL,
            interrupted_at = CASE WHEN ? = 'interrupted' THEN ? ELSE interrupted_at END, updated_at = ?
          WHERE id = ? AND status = 'running' AND owner_attempt = ? AND owner_runtime = ?`)
          .run(status, status, at, at, id, expected.attempt, key)) === 1;
      }, () => saved?.endedAt ?? at, expected.runtime.revision);
      return changed ? status : undefined;
    });
  }

  /** Lease authority replaces PID guesses: revoke before ending exactly the expired/revoked incarnation. */
  endExpiredRevision(id: string, owner: StudioRunOwner, at: string): StudioRunStatus | undefined {
    const expected = revisionOwner(owner);
    if (expected === undefined) return undefined;
    const key = runtimeKey(expected.runtime);
    return sqliteTransaction(this.db, () => {
      if (!this.db.prepare("SELECT 1 FROM studio_runs WHERE id = ? AND status = 'running' AND owner_attempt = ? AND owner_runtime = ?")
        .get(id, expected.attempt, key)) return undefined;
      // Overlap mode: no proof of death, no write (lease, run and notices stay as they are).
      if (this.options.revisionOverlap === true && !revisionDeathProven()) return undefined;
      const revoked = changes(this.db.prepare(`UPDATE studio_runtime_leases SET phase = 'revoked', sequence = sequence + 1
        WHERE identity = ? AND phase IN ('prepared', 'active', 'draining')
          AND expires_at <= CAST(unixepoch('subsec') * 1000 AS INTEGER)`).run(key));
      if (revoked !== 1 && !this.db.prepare("SELECT 1 FROM studio_runtime_leases WHERE identity = ? AND phase = 'revoked'").get(key)) return undefined;
      const saved = this.coreSettledPast(id);
      let ended: StudioRunStatus | undefined;
      this.final(id, at, () => {
        if (saved === undefined) {
          if (changes(this.db.prepare(`UPDATE studio_runs SET status = 'interrupted', owner_pid = NULL, owner_server = NULL, owner_attempt = NULL,
            interrupted_at = ?, updated_at = ? WHERE id = ? AND status = 'running' AND owner_attempt = ? AND owner_runtime = ?`)
            .run(at, at, id, expected.attempt, key)) === 1) ended = "interrupted";
        } else {
          if (changes(this.db.prepare(`UPDATE studio_runs SET status = ?, owner_pid = NULL, owner_server = NULL, owner_attempt = NULL,
            core_claim_id = NULL, last_checkpoint_id = ?, steps_json = ?, checkpoints_json = ?, updated_at = ?
            WHERE id = ? AND status = 'running' AND owner_attempt = ? AND owner_runtime = ?`)
            .run(saved.status, saved.lastCheckpointId, saved.stepsJson, saved.checkpointsJson, at, id, expected.attempt, key)) === 1) ended = saved.status;
        }
        return ended !== undefined;
      }, () => saved?.endedAt ?? at, expected.runtime.revision);
      return ended;
    });
  }

  private interruptRow(id: string, ownerAttempt: string | undefined, at: string): boolean {
    return changes(this.db.prepare(`UPDATE studio_runs SET status = 'interrupted', owner_pid = NULL, owner_server = NULL, owner_attempt = NULL,
        interrupted_at = ?, updated_at = ? WHERE id = ? AND status = 'running' AND owner_attempt IS ? AND owner_runtime IS NULL`).run(at, at, id, ownerAttempt ?? null)) === 1;
  }

  /**
   * Core's saved record of the run when it settled past this row: a succeeded or failed record that holds the row's last
   * checkpoint, or any such record when the row has none. That is the rule a run's view uses to show core's record
   * instead of the row (runs/run-view.ts), so the notice and the view agree. Read from core's table in this file, so only
   * an index whose file holds core's records reads it; a record that cannot be read counts as none.
   */
  private coreSettledPast(id: string): StudioCoreOutcome | undefined {
    if (this.options.coreRecords !== true) return undefined;
    let row: Record<string, unknown> | undefined;
    let run: unknown;
    try {
      row = this.db.prepare(`SELECT r.last_checkpoint_id AS last_checkpoint_id, c.status AS status, c.ended_at AS ended_at, c.payload_json AS payload_json
        FROM studio_runs AS r JOIN omega_workflow_runs AS c ON c.id = r.id WHERE r.id = ?`).get(id);
      run = row === undefined ? undefined : (JSON.parse(String(row.payload_json)) as { readonly run?: unknown }).run;
    } catch {
      return undefined;
    }
    if (row === undefined) return undefined;
    const status = String(row.status);
    if (status !== "succeeded" && status !== "failed" && status !== "refused") return undefined;
    const steps: unknown = isObject(run) ? run.steps : undefined;
    const checkpoints: unknown = isObject(run) ? run.checkpoints : undefined;
    if (!Array.isArray(steps) || !Array.isArray(checkpoints)) return undefined;
    const checkpointIds = checkpoints.map((checkpoint: unknown) => isObject(checkpoint) && typeof checkpoint.id === "string" ? checkpoint.id : undefined);
    const last = typeof row.last_checkpoint_id === "string" ? row.last_checkpoint_id : undefined;
    if (last !== undefined && !checkpointIds.includes(last)) return undefined;
    const ended = Date.parse(String(row.ended_at));
    return {
      status, stepsJson: JSON.stringify(steps), checkpointsJson: JSON.stringify(checkpoints), lastCheckpointId: checkpointIds.at(-1) ?? null,
      endedAt: Number.isFinite(ended) ? new Date(ended).toISOString() : undefined
    };
  }

  private fenced(id: string, owner: StudioRunOwner, sql: string, ...params: SqliteValue[]): void {
    if (changes(this.db.prepare(`${sql} AND owner_runtime IS ?`).run(...params, runtimeKey(ownRuntime(owner)))) !== 1) throw new StudioRunOwnershipLost(id);
  }

  /**
   * A write that may give the run's current attempt its final state (`write` returns whether it changed the run).
   * Without run events it is the write alone, as it always was. With them, the write and the attempt's notice are one
   * write: a notice that cannot be queued undoes the final state too. `endedAt` says when the attempt ended (default
   * `at`, the time of the write, which starts the notice's delivery window). A caller's `notice` joins the same write.
   */
  private final(id: string, at: string, write: () => boolean, endedAt: () => string = () => at, revision?: number, notice?: StudioRunNoticeInsert): boolean {
    const notices = this.notices;
    if (notice === undefined && (notices === undefined || !notices.enabled)) return write();
    return inOneWrite(this.db, () => {
      const changed = write();
      if (changed && notices?.enabled === true) notices.queueFor(id, at, endedAt(), revision);
      if (changed && notice !== undefined) insertNotice(this.db, id, notice);
      return changed;
    });
  }
}

/** Queues a caller's notice inside the caller's write; refused unless it is for the run's current attempt. */
export function insertNotice(db: SqliteConnection, runId: string, notice: StudioRunNoticeInsert): string | undefined {
  checkNoticeAttempt(runId, db.prepare("SELECT attempt FROM studio_runs WHERE id = ?").get(runId)?.attempt, notice);
  return changes(db.prepare(`INSERT OR IGNORE INTO studio_run_notices (notice_id, run_id, attempt, kind, environment, body, state, tries, next_try_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`).run(notice.noticeId, runId, notice.attempt, notice.kind, notice.environment, notice.body, notice.at, notice.at)) === 0
    ? undefined : notice.noticeId;
}

/** A run that never started (attempt 0) takes its attempt-1 notice, as queueFor numbers it. */
export function checkNoticeAttempt(runId: string, stored: unknown, notice: StudioRunNoticeInsert): void {
  const attempt = Math.max(1, Number(stored ?? 0));
  if (attempt !== notice.attempt) throw new Error(`Run ${runId}'s notice is for attempt ${String(notice.attempt)}, not its attempt ${String(attempt)}`);
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** omega dev: any https origin; serve's env validation can never produce it. */
export const STUDIO_ANY_CALLBACK_ORIGIN = "*";

/** What a server that sends run events copies into every notice. */
export interface StudioRunEventsOptions {
  /** Direct callbacks only, to these operator-approved exact HTTPS origins; absent means legacy central delivery. */
  readonly directOrigins?: readonly string[];
  /** The deployment's environment (`production`, `preview`): `run.environment` of every notice. */
  readonly environment: string;
  /** The deployment's revision, an integer of at least 1: `run.revision` of every notice. */
  readonly revision: number;
  /** How the runs this server starts were triggered: `run.trigger.kind` (default `api`). */
  readonly triggerKind?: string;
  /**
   * Why this server cannot send the notices it queues (it has a run events address but no credential it can use), in
   * words a person can act on. A run with a notice still pending, or one that names a webhook and has not ended, shows
   * it (`runEventsHeld`).
   */
  readonly held?: string;
}

/** `pending` until the run events route accepts it (`sent`), refuses it for good (`rejected`), or it waited too long (`expired`). */
export type StudioRunNoticeState = "pending" | "sent" | "rejected" | "expired";

/** One queued run notice: its stored bytes and its delivery state. */
export interface StudioRunNoticeRow {
  readonly noticeId: string;
  readonly runId: string;
  readonly attempt: number;
  readonly kind: "end" | "wait";
  /** The environment of the server that queued it: only a server of that environment sends it. */
  readonly environment: string;
  /** The notice's bytes, written once when it was queued and sent unchanged on every try. */
  readonly body: string;
  readonly state: StudioRunNoticeState;
  readonly tries: number;
  readonly nextTryAt: string;
  readonly lastStatus: number | null;
  readonly lastCode: string | null;
  /** From the route's acceptance: its event id and what it said of the run's own webhook. */
  readonly eventId: string | null;
  readonly webhookStatus: string | null;
  /** When the notice was queued (its attempt's end): the start of its delivery window. */
  readonly createdAt: string;
  readonly settledAt: string | null;
}

/**
 * The run notice queue: one row per attempt and kind (`unique (run_id, attempt, kind)`), beside the run index and never
 * inside a run's own rows, so deleting a run does not lose a notice that is still to be sent. Queued only on a store
 * opened with run events; read and settled by the server's sender.
 */
export class StudioRunNotices {
  private interruptCode: StudioRunInterruptCode = "interrupted";

  constructor(private readonly db: SqliteConnection, private readonly options: StudioRunEventsOptions | undefined) {}

  /** True when this server sends run events (on a run store URL the Postgres store queues them: runs/postgres-run-notices.ts). */
  get enabled(): boolean { return this.options !== undefined; }

  /** The environment this server sends notices of. */
  get environment(): string | undefined { return this.options?.environment; }

  /** Why this server holds the notices it queues, when it cannot send them (StudioRunEventsOptions.held). */
  get held(): string | undefined { return this.options?.held; }

  /** Checked at admission and again at delivery; endpoint IDs remain a central-only capability. */
  allowsWebhook(value: string | null, origins = this.options?.directOrigins): boolean {
    if (origins === undefined || value === null) return true;
    try {
      const url = new URL(value);
      return value.length <= 2048 && !/[\s#]/.test(value) && !/^https:\/\/[^/?#]*@/i.test(value)
        && url.protocol === "https:" && !url.username && !url.password
        && (origins.includes(STUDIO_ANY_CALLBACK_ORIGIN) || origins.includes(url.origin));
    } catch { return false; }
  }

  /** Whether this file has the start metadata column (an index opened read-only on an older file may not). */
  private hasStartMetadata(): boolean {
    this.startMetadataColumn ??= this.db.prepare("PRAGMA table_info(studio_runs)").all().some((column) => Object.hasOwn(column, "name") && column.name === "start_metadata_json");
    return this.startMetadataColumn;
  }
  /** The column check, made once per open store: the column is added when the store opens, never while it is in use. */
  private startMetadataColumn: boolean | undefined;
  private coreRuns: boolean | undefined;
  /** Whether this store file holds core's run records (a project that brings its own run store has none here). */
  private hasCoreRuns(): boolean {
    // Only a true answer is remembered: core creates its runs table lazily, so a missing one is checked again next time.
    if (this.coreRuns !== true) this.coreRuns = this.db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'omega_workflow_runs'").get() !== undefined;
    return this.coreRuns;
  }

  /** From now on an interrupted attempt was cut off by the server's shutdown (`error.code` `shutdown`). */
  shutdown(): void { this.interruptCode = "shutdown"; }

  /**
   * Queues the current attempt's end, or its direct-only pause/wait, once per kind; returns its id. Called inside the
   * write that settled the attempt. A wait never consumes its later end identity. `at` is when it is
   * queued (the start of its delivery window); `endedAt`, when the attempt ended (`run.ended_at`, default `at`).
   */
  queueFor(runId: string, at: string, endedAt: string = at, revision?: number): string | undefined {
    const options = this.options;
    if (options === undefined) return undefined;
    const row = this.db.prepare(`
      SELECT r.id, r.workflow_id, r.status, r.attempt, r.trace_id, r.created_at, r.started_at,
        json_extract(r.checkpoints_json, '$[#-1]') AS checkpoint_json,
        (SELECT MAX(json_extract(c.value, '$.superstep')) FROM json_each(r.checkpoints_json) AS c) AS checkpoint_superstep,
        (SELECT MAX(json_extract(s.value, '$.superstep')) FROM json_each(r.steps_json) AS s) AS step_superstep,
        ${this.hasStartMetadata()
    // The version is read as text: an integer past 2^53 would make the driver throw, and a notice is never lost for a preset; an id is read only when it is text.
    ? `CASE WHEN json_valid(r.start_metadata_json) AND json_type(r.start_metadata_json, '$.studioPreset.id') = 'text' THEN json_extract(r.start_metadata_json, '$.studioPreset.id') END AS preset_id,
        CASE WHEN json_valid(r.start_metadata_json) THEN CAST(json_extract(r.start_metadata_json, '$.studioPreset.version') AS TEXT) END AS preset_version,`
    : "NULL AS preset_id, NULL AS preset_version,"}
        l.thread_id AS thread_id, w.webhook AS webhook, w.context_json AS context_json
      FROM studio_runs AS r
        LEFT JOIN studio_run_links AS l ON l.run_id = r.id
        LEFT JOIN studio_run_webhooks AS w ON w.run_id = r.id
      WHERE r.id = ?`).get(runId);
    if (row === undefined) return undefined;
    const facts: StudioNoticeRunFacts = {
      workflowId: String(row.workflow_id), status: String(row.status), attempt: Number(row.attempt), traceId: row.trace_id,
      createdAt: String(row.created_at), startedAt: String(row.started_at), checkpointJson: row.checkpoint_json,
      checkpointSuperstep: row.checkpoint_superstep, stepSuperstep: row.step_superstep, threadId: row.thread_id, webhook: row.webhook, contextJson: row.context_json,
      presetId: row.preset_id, presetVersion: row.preset_version
    };
    const plan = planRunNotice(options, facts);
    if (plan === undefined) return undefined;
    const { kind, attempt } = plan;
    if (this.db.prepare("SELECT 1 AS queued FROM studio_run_notices WHERE run_id = ? AND attempt = ? AND kind = ?").get(runId, attempt, kind) !== undefined) return undefined;
    const { noticeId, body } = buildRunNoticeBody({
      options, interruptCode: this.interruptCode, runId, facts, plan, at, endedAt, ...(revision === undefined ? {} : { revision }),
      output: () => {
        const saved = (facts.status === "succeeded" || facts.status === "failed") && this.hasCoreRuns()
          ? this.db.prepare("SELECT payload_json FROM omega_workflow_runs WHERE id = ? AND status = ?").get(runId, facts.status) : undefined;
        return saved === undefined ? null : (JSON.parse(String(saved.payload_json)) as { run?: { output?: unknown } }).run?.output ?? null;
      }
    });
    this.db.prepare(`INSERT INTO studio_run_notices (notice_id, run_id, attempt, kind, environment, body, state, tries, next_try_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`).run(noticeId, runId, attempt, kind, options.environment, body, at, at);
    return noticeId;
  }

  /** Explicit run deletion discards its notices; retention and thread cleanup still preserve delivery. */
  deleteForRun(runId: string): void { this.db.prepare("DELETE FROM studio_run_notices WHERE run_id = ?").run(runId); }

  /** The run's notices, oldest attempt first, wait before end within an attempt. */
  forRun(runId: string): StudioRunNoticeRow[] {
    return this.db.prepare("SELECT * FROM studio_run_notices WHERE run_id = ? ORDER BY attempt ASC, CASE kind WHEN 'wait' THEN 0 ELSE 1 END ASC").all(runId).map(noticeFromRow);
  }

  get(noticeId: string): StudioRunNoticeRow | undefined {
    const row = this.db.prepare("SELECT * FROM studio_run_notices WHERE notice_id = ?").get(noticeId);
    return row === undefined ? undefined : noticeFromRow(row);
  }

  /** Pending notices of this server's environment whose next try is due by `now`, oldest first. */
  due(now: string, limit: number): StudioRunNoticeRow[] {
    if (this.options === undefined) return [];
    return this.db.prepare(`SELECT * FROM studio_run_notices WHERE state = 'pending' AND environment = ? AND next_try_at <= ?
      ORDER BY created_at ASC, notice_id ASC LIMIT ?`).all(this.options.environment, now, limit).map(noticeFromRow);
  }

  /** Pending notices of this server's environment (of every environment on a store without run events). */
  pendingCount(): number {
    const row = this.options === undefined
      ? this.db.prepare("SELECT COUNT(*) AS n FROM studio_run_notices WHERE state = 'pending'").get()
      : this.db.prepare("SELECT COUNT(*) AS n FROM studio_run_notices WHERE state = 'pending' AND environment = ?").get(this.options.environment);
    return Number(row?.n ?? 0);
  }

  /** The route accepted the notice (central: 202; direct: the receiver's 2xx). */
  sent(noticeId: string, at: string, accepted: { readonly eventId: string | null; readonly webhookStatus: string | null }, status = 202): void {
    this.db.prepare(`UPDATE studio_run_notices SET state = 'sent', tries = tries + 1, last_status = ?, last_code = NULL, event_id = ?,
      webhook_status = ?, settled_at = ? WHERE notice_id = ? AND state = 'pending'`).run(status, accepted.eventId, accepted.webhookStatus, at, noticeId);
  }

  /** The route refused the notice for good (400, 409 or 413). */
  rejected(noticeId: string, at: string, status: number, code: string): void {
    this.db.prepare(`UPDATE studio_run_notices SET state = 'rejected', tries = tries + 1, last_status = ?, last_code = ?, settled_at = ?
      WHERE notice_id = ? AND state = 'pending'`).run(status, code, at, noticeId);
  }

  /** Claims a pending notice for `runtime` to deliver (false when another live runtime holds it); needs revision overlap on (the default). */
  claim(runtime: RuntimeIdentity, noticeId: string, signature: string): boolean { return claimNotice(this.db, runtime, noticeId, signature); }

  /** Settles the drain obligations of notices that are no longer pending; returns how many. */
  settleOwned(runtime: RuntimeIdentity): number { return settleNoticeObligations(this.db, runtime); }

  /** A try failed for now: the notice stays pending until `nextTryAt`. `status` is null when no answer came. */
  retryLater(noticeId: string, nextTryAt: string, status: number | null, code: string): void {
    this.db.prepare(`UPDATE studio_run_notices SET tries = tries + 1, next_try_at = ?, last_status = ?, last_code = ?
      WHERE notice_id = ? AND state = 'pending'`).run(nextTryAt, status, code, noticeId);
  }

  /** Pending notices queued before `createdBefore` are expired; returns how many. */
  expire(createdBefore: string, at: string): number {
    return changes(this.db.prepare(`UPDATE studio_run_notices SET state = 'expired', last_code = 'expired', settled_at = ?
      WHERE state = 'pending' AND created_at < ?`).run(at, createdBefore));
  }

  /** Beyond `max` pending notices, the oldest are expired (`queue_cap`); returns how many. */
  capPending(max: number, at: string): number {
    const pending = Number(this.db.prepare("SELECT COUNT(*) AS n FROM studio_run_notices WHERE state = 'pending'").get()?.n ?? 0);
    if (pending <= max) return 0;
    return changes(this.db.prepare(`UPDATE studio_run_notices SET state = 'expired', last_code = 'queue_cap', settled_at = ?
      WHERE notice_id IN (SELECT notice_id FROM studio_run_notices WHERE state = 'pending' ORDER BY created_at ASC, notice_id ASC LIMIT ?)`)
      .run(at, pending - max));
  }

  /** Deletes sent, rejected and expired notices settled before `settledBefore`; returns how many. */
  purge(settledBefore: string): number {
    return changes(this.db.prepare("DELETE FROM studio_run_notices WHERE state <> 'pending' AND settled_at < ?").run(settledBefore));
  }

  /** The run's notices as its view shows them: never the body. */
  viewsOf(runId: string): StudioRunEventView[] {
    return this.db.prepare(`SELECT notice_id, attempt, json_extract(body, '$.event') AS event, state, last_code, webhook_status
      FROM studio_run_notices WHERE run_id = ? ORDER BY attempt ASC, CASE kind WHEN 'wait' THEN 0 ELSE 1 END ASC`).all(runId).map((row): StudioRunEventView => ({
      noticeId: String(row.notice_id), attempt: Number(row.attempt),
      event: row.event === "run.waiting" ? "run.waiting" : row.event === "run.completed" ? "run.completed" : "run.failed", state: String(row.state) as StudioRunNoticeState,
      code: typeof row.last_code === "string" ? row.last_code : null, webhookStatus: typeof row.webhook_status === "string" ? row.webhook_status : null
    }));
  }
}

/**
 * Runs `body` as one write: its own IMMEDIATE transaction, or, inside a transaction the caller already holds, a
 * savepoint of it (so the caller's commit or rollback decides for both).
 */
function inOneWrite<T>(db: SqliteConnection, body: () => T): T {
  if (!beganOwnTransaction(db)) {
    db.exec("SAVEPOINT studio_run_final;");
    try {
      const result = body();
      db.exec("RELEASE studio_run_final;");
      return result;
    } catch (failure) {
      try { db.exec("ROLLBACK TO studio_run_final;"); db.exec("RELEASE studio_run_final;"); }
      catch { /* SQLite already ended it: a full disk, an I/O error. The first error is the one to report. */ }
      throw failure;
    }
  }
  try {
    const result = body();
    db.exec("COMMIT;");
    return result;
  } catch (failure) {
    try { db.exec("ROLLBACK;"); } catch { /* SQLite already ended it: a full disk, an I/O error. The first error is the one to report. */ }
    throw failure;
  }
}

/**
 * Begins an IMMEDIATE transaction and returns true, or returns false (beginning nothing) when the caller already holds
 * one. A connection that says whether it is in a transaction (node:sqlite's `isTransaction`) is asked; one that cannot
 * say is asked by beginning, and SQLite's refusal of a nested BEGIN, matched by its wording, means the caller holds one.
 */
function beganOwnTransaction(db: SqliteConnection): boolean {
  const holding = inTransaction(db);
  if (holding === true) return false;
  try {
    db.exec("BEGIN IMMEDIATE;");
    return true;
  } catch (error) {
    if (holding === false || !/within a transaction/i.test(error instanceof Error ? error.message : String(error))) throw error;
    return false;
  }
}

/** Whether the connection is in a transaction, when it can say; undefined when it cannot. */
function inTransaction(db: SqliteConnection): boolean | undefined {
  try {
    const value: unknown = Reflect.get(db, "isTransaction");
    return typeof value === "boolean" ? value : undefined;
  } catch {
    return undefined;
  }
}

export function noticeFromRow(row: Record<string, unknown>): StudioRunNoticeRow {
  const text = (value: unknown) => typeof value === "string" ? value : null;
  return {
    noticeId: String(row.notice_id), runId: String(row.run_id), attempt: Number(row.attempt), environment: String(row.environment),
    kind: String(row.kind) as StudioRunNoticeRow["kind"],
    body: String(row.body), state: String(row.state) as StudioRunNoticeState, tries: Number(row.tries), nextTryAt: String(row.next_try_at),
    lastStatus: row.last_status === null || row.last_status === undefined ? null : Number(row.last_status), lastCode: text(row.last_code),
    eventId: text(row.event_id), webhookStatus: text(row.webhook_status), createdAt: String(row.created_at), settledAt: text(row.settled_at)
  };
}

/** The owner's own validated incarnation; an inherited one counts as none. */
export function ownIncarnation(owner: Pick<StudioRunOwner, "incarnation"> | undefined): RuntimeIdentity | undefined {
  if (owner === undefined || !Object.hasOwn(owner, "incarnation") || owner.incarnation === undefined) return undefined;
  return copyRuntimeIdentity(owner.incarnation);
}

/** A studio_runs row (SQLite, or the Postgres store's mirror of it) as an index entry. */
export function entryFromRow(row: Record<string, unknown>): StudioRunIndexEntry {
  const metadata = Object.hasOwn(row, "published_metadata_json") && typeof row.published_metadata_json === "string"
    ? publishedRequestMetadata(JSON.parse(row.published_metadata_json) as JsonObject) : undefined;
  const startMetadata = Object.hasOwn(row, "start_metadata_json") && typeof row.start_metadata_json === "string"
    ? JSON.parse(row.start_metadata_json) as JsonObject : undefined;
  const owner = typeof row.owner_attempt === "string" && typeof row.owner_server === "string"
    ? { pid: Number(row.owner_pid), server: row.owner_server, attempt: row.owner_attempt,
      ...(typeof row.owner_runtime === "string" ? { runtime: JSON.parse(row.owner_runtime) as RuntimeIdentity } : {}),
      ...(typeof row.owner_incarnation === "string" ? { incarnation: JSON.parse(row.owner_incarnation) as RuntimeIdentity } : {}) }
    : undefined;
  return {
    id: String(row.id),
    workflowId: String(row.workflow_id),
    status: String(row.status) as StudioRunStatus,
    ...(owner === undefined ? {} : { owner }),
    attempt: Number(row.attempt),
    ...(typeof row.execution_id === "string" ? { executionId: row.execution_id } : {}),
    traceId: String(row.trace_id),
    createdAt: String(row.created_at),
    startedAt: String(row.started_at),
    updatedAt: String(row.updated_at),
    ...(typeof row.interrupted_at === "string" ? { interruptedAt: row.interrupted_at } : {}),
    ...(typeof row.last_checkpoint_id === "string" ? { lastCheckpointId: row.last_checkpoint_id } : {}),
    ...(typeof row.core_claim_id === "string" ? { coreClaimId: row.core_claim_id } : {}),
    workflow: JSON.parse(String(row.workflow_json)) as AgentWorkflow,
    input: JSON.parse(String(row.input_json)) as AgentWorkflowRunInput,
    ...(metadata === undefined ? {} : { publishedMetadata: metadata }),
    ...(startMetadata === undefined ? {} : { startMetadata }),
    ...(typeof row.breakpoints_json === "string" ? { breakpoints: JSON.parse(row.breakpoints_json) as WorkflowBreakpoints } : {}),
    steps: JSON.parse(String(row.steps_json)) as AgentWorkflowStepResult[],
    checkpoints: JSON.parse(String(row.checkpoints_json)) as AgentWorkflowCheckpoint[]
  };
}

/** The start metadata column's value: the input's metadata, or an empty object for a run started without any. */
export function startMetadataJson(input: Pick<AgentWorkflowRunInput, "metadata">): string {
  return JSON.stringify(Object.hasOwn(input, "metadata") && input.metadata !== undefined ? requestStartMetadata(input.metadata) : {});
}

export function json(value: unknown): string | null {
  return value === undefined ? null : JSON.stringify(value);
}
