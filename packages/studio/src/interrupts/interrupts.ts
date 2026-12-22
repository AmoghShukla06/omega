// Keeping the interrupt rows true to the runs: one concern. A run that waits (an approval, a wait, a
// breakpoint) gets one row per pause the moment Studio looks at it: after every write that touches the run,
// on every read of the waiting list, and every half second while an interrupt stream is open. A run that went
// on through Continue or resume decided its pauses (the write's receipt records how); one that ended, was
// cancelled or deleted withdraws them. A run that executes or was interrupted keeps its rows as they are, except
// that a breakpoint pause a Continue took is decided the moment the run executes again (it no longer waits there).

import type { JsonObject, WorkflowRunRecord, WorkflowRunStore } from "@omega/core";
import type { StudioInterrupt, StudioInterruptEvent, StudioInterruptResolution, StudioReceipt } from "@omega/studio-protocol";
import type { ReviewNotes } from "../content-lane/review-decision-view.js";
import { toolReviewNoteVariants } from "../content-lane/reviewer-notes.js";
import type { PostgresStudioInterruptStore } from "../runs/postgres-interrupts.js";
import type { StudioRunIndexStore } from "../runs/run-store.js";
import type { SqliteConnection } from "../store/sqlite.js";
import {
  publicInterrupt, StudioInterruptStore, type StudioInterruptChange, type StudioInterruptRow, type StudioRunLinkLookup
} from "./interrupt-store.js";
import { isLangGraphPauseOf, recordedLangGraphAnswers } from "./langgraph-pause.js";
import { interruptsOfRecord } from "./projection.js";

export type StudioInterruptListener = (seq: number, event: StudioInterruptEvent) => void;

export interface StudioInterruptsDeps {
  readonly db: SqliteConnection;
  readonly runs: WorkflowRunStore;
  readonly index: StudioRunIndexStore;
  readonly link: StudioRunLinkLookup;
  readonly clock: () => Date;
  readonly withholdNotes?: boolean;
  /** The interrupt rows shared by every server on a run store URL (Postgres); absent: the rows are this dev store's SQLite ones. */
  readonly external?: PostgresStudioInterruptStore;
  /** A run's thread and entry on the run store the runs are in (the async twin of `link`, which reads the local SQLite links). */
  readonly linkOf?: (runId: string) => Promise<ReturnType<StudioRunLinkLookup>>;
}

/** A store call that is synchronous on the SQLite rows and a promise on the shared ones. */
export type Maybe<T> = T | Promise<T>;

/**
 * The row operations a decision makes, on whichever rows hold the interrupts. The SQLite rows answer at once, which the
 * decision path relies on (a claim and the start of its work are one synchronous step there); the shared rows answer
 * with promises.
 */
export interface StudioInterruptRowOps {
  get(id: string): Maybe<StudioInterruptRow | undefined>;
  claim(id: string, receiptId: string, at: string, delivery?: { readonly receiptId: string; readonly answer: unknown }): Maybe<boolean>;
  claimMany(claims: readonly { id: string; receiptId: string; checkpointId: string }[], at: string): Maybe<boolean>;
  release(id: string, receiptId: string, at: string): Maybe<void>;
  resolve(id: string, resolution: StudioInterruptResolution): Maybe<StudioInterruptChange | undefined>;
}

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

/** What a Continue or resume's receipt gives the pauses it decided: its id, who and when. A receipt staged in the write's transaction names just these. */
export type StudioDecidingReceipt = Pick<StudioReceipt, "id" | "action" | "actor" | "at"> & Partial<Pick<StudioReceipt, "detail">>;

export class StudioInterrupts {
  readonly store: StudioInterruptStore;
  /** The shared rows on a run store URL; undefined when the rows are the SQLite ones. */
  readonly external: PostgresStudioInterruptStore | undefined;
  private readonly listeners = new Set<StudioInterruptListener>();
  private readonly toolReviewsInFlight = new Map<string, { runId: string; notes: readonly ReviewNotes[] }>();
  /** What each run looked like when it was last synced (`status:lastCheckpointId`), so a poll skips unchanged runs. */
  private readonly seen = new Map<string, string>();
  /** Runs a write is changing right now: a poll leaves their rows alone until the write says what happened. */
  private readonly held = new Map<string, number>();
  /** The receipt of a Continue or resume that has not finished yet: it decides the run's pauses once it has. */
  private readonly decidedBy = new Map<string, StudioDecidingReceipt>();

  constructor(private readonly deps: StudioInterruptsDeps) {
    this.store = new StudioInterruptStore(deps.db, deps.withholdNotes);
    this.external = deps.external;
  }

  view(row: StudioInterruptRow, link = this.deps.link): StudioInterrupt { return publicInterrupt(row, link, this.deps.withholdNotes); }

  resolve(id: string, resolution: StudioInterruptResolution): Maybe<StudioInterruptChange | undefined> {
    return this.external === undefined ? this.store.resolve(id, resolution) : this.external.resolve(id, resolution, this.deps.withholdNotes);
  }

  /** A tool can echo its review as soon as it is delivered, before its resolution row is written. */
  holdToolReview(row: StudioInterruptRow, notes: ReviewNotes): () => void {
    this.toolReviewsInFlight.set(row.id, { runId: row.runId, notes: toolReviewNoteVariants(notes, row) });
    return () => { this.toolReviewsInFlight.delete(row.id); };
  }

  /** Private provenance for the read mask: tool notes can be echoed without a tagged approval output. */
  async toolReviewNotes(runId: string): Promise<readonly ReviewNotes[]> {
    const live = [...this.toolReviewsInFlight.values()].filter((row) => row.runId === runId).flatMap((row) => row.notes);
    const rows = this.external === undefined ? this.store.forRun(runId) : await this.external.forRun(runId);
    return [...live, ...rows.flatMap((row) => row.kind === "tool" && row.resolution != null ? toolReviewNoteVariants(row.resolution, row) : [])];
  }

  /** `view` for either rows: with a run store URL the run's link is read from Postgres. */
  async viewRow(row: StudioInterruptRow): Promise<StudioInterrupt> {
    if (this.deps.external === undefined || this.deps.linkOf === undefined) return this.view(row);
    const link = await this.deps.linkOf(row.runId);
    return this.view(row, () => link);
  }

  /** Every interrupt event from now on, with its stream seq. Returns the unsubscribe. */
  subscribe(listener: StudioInterruptListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  publish(changes: readonly (StudioInterruptChange | undefined)[], link: StudioRunLinkLookup = this.deps.link): void {
    // On a run store URL the stream reads the shared events itself: nothing is fanned out in process.
    if (this.external !== undefined) return;
    for (const change of changes) {
      if (change === undefined) continue;
      const event: StudioInterruptEvent = { kind: change.kind, at: change.row.updatedAt, interrupt: this.view(change.row, link) };
      for (const listener of [...this.listeners]) listener(change.seq, event);
    }
  }

  /** Marks the run as being changed by a write; the returned function lets go. */
  hold(runId: string): () => void {
    this.held.set(runId, (this.held.get(runId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.held.get(runId) ?? 1) - 1;
      if (left <= 0) this.held.delete(runId); else this.held.set(runId, left);
    };
  }

  /** A Continue or resume of the run was receipted: once it has run, its receipt decides the pauses it took. */
  decided(runId: string, receipt: StudioDecidingReceipt): void { this.decidedBy.set(runId, receipt); }

  /** The write that `decided` this receipt was rolled back: no trail holds the receipt, so no later row may name it. */
  undecided(runId: string, receipt: StudioDecidingReceipt): void { if (this.decidedBy.get(runId)?.id === receipt.id) this.decidedBy.delete(runId); }

  /** Brings one run's rows up to date with the run. */
  async syncRun(runId: string): Promise<void> {
    if (this.external !== undefined) return this.syncRunShared(this.external, runId);
    const entry = await this.deps.index.get(runId);
    if (entry?.status === "running") { this.continuedPauses(runId); return; }
    if (entry?.status === "interrupted") return;
    const record = await this.deps.runs.get(runId);
    const at = this.deps.clock().toISOString();
    const projections = entry?.status === "cancelled" || record === undefined ? [] : interruptsOfRecord(record);
    const keep = new Set<string>();
    const changes: Array<StudioInterruptChange | undefined> = [];
    for (const projection of projections) {
      const { id, change } = this.store.upsert(projection, at);
      keep.add(id);
      changes.push(change);
    }
    const receipt = this.decidedBy.get(runId);
    this.decidedBy.delete(runId);
    for (const row of this.store.forRun(runId)) {
      if (row.status !== "pending" || keep.has(row.id)) continue;
      const resolution = receipt === undefined || record === undefined ? undefined : routeResolution(row, record, receipt);
      if (resolution !== undefined) changes.push(this.store.resolve(row.id, resolution));
    }
    changes.push(...this.store.withdraw(runId, keep, at));
    this.seen.set(runId, `${entry?.status ?? record?.status ?? "gone"}:${entry?.lastCheckpointId ?? record?.run.checkpoints.at(-1)?.id ?? ""}`);
    this.publish(changes);
  }

  /** `syncRun` on the shared rows: the same decisions, each row write one transaction there. */
  private async syncRunShared(external: PostgresStudioInterruptStore, runId: string): Promise<void> {
    const entry = await this.deps.index.get(runId);
    if (entry?.status === "running") { await this.continuedPausesShared(external, runId); return; }
    if (entry?.status === "interrupted") return;
    const record = await this.deps.runs.get(runId);
    const at = this.deps.clock().toISOString();
    const projections = entry?.status === "cancelled" || record === undefined ? [] : interruptsOfRecord(record);
    const keep = new Set<string>();
    for (const projection of projections) keep.add((await external.upsert(projection, at)).id);
    const receipt = this.decidedBy.get(runId);
    this.decidedBy.delete(runId);
    for (const row of await external.forRun(runId)) {
      if (row.status !== "pending" || keep.has(row.id)) continue;
      const resolution = receipt === undefined || record === undefined ? undefined : routeResolution(row, record, receipt);
      if (resolution !== undefined) await this.resolve(row.id, resolution);
    }
    await external.withdraw(runId, keep, at);
    this.seen.set(runId, `${entry?.status ?? record?.status ?? "gone"}:${entry?.lastCheckpointId ?? record?.run.checkpoints.at(-1)?.id ?? ""}`);
  }

  private async continuedPausesShared(external: PostgresStudioInterruptStore, runId: string): Promise<void> {
    const receipt = this.decidedBy.get(runId);
    if (receipt?.action !== "run.continue") return;
    const resolution = { decision: "continue" as const, reason: null, answer: null, actor: receipt.actor, resolvedAt: receipt.at, receiptId: receipt.id };
    for (const row of await external.forRun(runId)) if (row.kind === "breakpoint" && row.status === "pending") await external.resolve(row.id, resolution);
  }

  /** The breakpoint rows of a run a receipted Continue set executing again: decided by that Continue. */
  private continuedPauses(runId: string): void {
    const receipt = this.decidedBy.get(runId);
    if (receipt?.action !== "run.continue") return;
    const resolution = { decision: "continue" as const, reason: null, answer: null, actor: receipt.actor, resolvedAt: receipt.at, receiptId: receipt.id };
    this.publish(this.store.forRun(runId).filter((row) => row.kind === "breakpoint" && row.status === "pending")
      .map((row) => this.store.resolve(row.id, resolution)));
  }

  /** Syncs every run that waits, and every run with an open row, that changed since it was last synced. */
  async syncAll(force = false): Promise<void> {
    if (this.external !== undefined) return this.syncAllShared(this.external, force);
    const waiting = this.deps.db.prepare("SELECT id, status, last_checkpoint_id FROM studio_runs WHERE status IN ('waiting', 'paused')").all();
    const signatures = new Map<string, string>(waiting.map((row) => {
      const status = Object.hasOwn(row, "status") ? row.status : undefined;
      if (typeof status !== "string") throw new Error("Stored run has no status");
      return [String(row.id), `${status}:${String(row.last_checkpoint_id ?? "")}`] as const;
    }));
    for (const runId of this.store.runsWithOpenRows()) if (!signatures.has(runId)) signatures.set(runId, "other");
    for (const [runId, signature] of signatures) {
      if (this.held.has(runId) || (!force && this.seen.get(runId) === signature)) continue;
      await this.syncRun(runId);
    }
  }

  private async syncAllShared(external: PostgresStudioInterruptStore, force: boolean): Promise<void> {
    const signatures = new Map<string, string>((await external.waitingRuns()).map((row) => [row.id, `${row.status}:${row.lastCheckpointId ?? ""}`] as const));
    for (const runId of await external.runsWithOpenRows()) if (!signatures.has(runId)) signatures.set(runId, "other");
    for (const [runId, signature] of signatures) {
      if (this.held.has(runId) || (!force && this.seen.get(runId) === signature)) continue;
      await this.syncRun(runId);
    }
  }
}

// How a Continue or resume through its own route decided a pause: a breakpoint was continued; an approval
// or wait took the decision the route wrote into the run's control bags (for a Continue, only a LangGraph answer it re-sent). Undefined: the run left it undecided.
function routeResolution(row: StudioInterruptRow, record: WorkflowRunRecord, receipt: StudioDecidingReceipt): StudioInterruptResolution | undefined {
  const base = { actor: receipt.actor, resolvedAt: receipt.at, receiptId: receipt.id };
  // A LangGraph breakpoint behind the bridge waits at a waiting checkpoint, so it goes on through resume (no answer) too.
  if (row.kind === "breakpoint") {
    const continued = receipt.action === "run.continue" || (receipt.action === "run.resume" && isLangGraphPauseOf(record.workflow, row.key));
    return continued ? { ...base, decision: "continue", reason: null, answer: null } : undefined;
  }
  // A Continue that recovered an interrupted answer-resume re-sent the answers that resume recorded at the checkpoint the
  // row waited at: those rows were answered too.
  const resent = receipt.action === "run.continue" && row.kind === "wait" && isLangGraphPauseOf(record.workflow, row.key)
    && recordedLangGraphAnswers(record.input.metadata, row.checkpointId)?.includes(row.key) === true;
  if (receipt.action !== "run.resume" && !resent) return undefined;
  const bag = record.input.metadata?.[row.kind === "approval" ? "workflowApprovals" : "workflowResumes"];
  // One of several copies that share an approval ID is decided, and kept, by its bound ID.
  const bound = row.approvalBinding === undefined ? undefined : boundApprovals(record.input.metadata).get(row.approvalBinding);
  const value = bound?.decision ?? (isObject(bag) ? bag[row.key] : undefined);
  if (value === undefined) return undefined;
  if (row.kind === "wait") return { ...base, decision: "answer", reason: null, answer: value };
  if (row.approvalBinding === undefined || receipt.detail?.approvalBinding !== row.approvalBinding) return undefined;
  const approved = receipt.detail.decision === "reject" ? false : typeof value === "boolean" ? value : isObject(value) && value.approved === true;
  const reason = isObject(value) && typeof value.reason === "string" ? value.reason : null;
  return { ...base, decision: approved ? "approve" : "reject", reason, answer: null };
}

// Declared last so the line numbers above are unchanged (the docs cite this file by line number).
import { boundApprovals } from "./bound-approvals.js";
