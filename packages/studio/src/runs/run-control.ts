// Run control on Studio's runs (`omega.run-control/v1`): one concern. The cancel, pause and control-resume routes answer
// their view plus a RunControlRecord under `control`; each applied action keeps the run's last control (what, who, why,
// when) in `studio_run_controls`, a small table of the dev store's SQLite file created on first use (additive: no other
// table changes, and a file that has none reads as no control). Run views read it back (control, recordStatus,
// statusReason). A pause parks the run at its next step boundary through the run's live breakpoints (a `before` point on
// every node, which core reads at each step); the breakpoints the run had are kept in `studio_run_pauses` and put back
// once it parks, when a resume lifts the pause, or when it is continued.

import type { WorkflowBreakpoints } from "@omega/core";
import {
  parseStudioRunControlRequest, runControlRecord, runControlRefusal, runRecordStopReason, studioRunControlActor, studioRunRecordStatus,
  StudioProtocolError, type RunControlActor, type RunControlAffected, type RunControlRecord, type RunControlRefusalCode, type RunControlResult,
  type RunRecordStatus, type StudioRunControl, type StudioRunControlAnswer, type StudioRunStatus, type StudioRunView
} from "@omega/studio-protocol";
import { isBridgeWorkflow } from "@omega/studio-adapter-bridge";
import { isOmegaAgentWorkflow } from "../chat/omega-agent-admission.js";
import { parseJsonBody, readBody } from "../http/body.js";
import { studioReceiptActor } from "../receipts/receipt-actor.js";
import type { StudioRouteContext, StudioServerState } from "../routes/route.js";
import type { SqliteConnection } from "../store/sqlite.js";
import { existingStudioScheduler } from "./schedule.js";

/** One stored control: the run-record control, and whether it came from an emergency deployment stop. */
export interface StudioStoredRunControl {
  readonly control: StudioRunControl;
  readonly emergency: boolean;
}

const ready = new WeakSet<SqliteConnection>();

/** Whether the tables exist: a read creates nothing (a file with none reads as no control and no pending pause). */
function present(db: SqliteConnection): boolean {
  if (ready.has(db)) return true;
  const row = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'studio_run_pauses'").get();
  if (row !== undefined) ready.add(db);
  return row !== undefined;
}

/** Creates the tables on the first write. */
function schema(db: SqliteConnection): void {
  if (ready.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS studio_run_controls (
      run_id TEXT PRIMARY KEY,
      action TEXT NOT NULL,
      control_json TEXT NOT NULL,
      emergency INTEGER NOT NULL DEFAULT 0,
      at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS studio_run_pauses (
      run_id TEXT PRIMARY KEY,
      prior_json TEXT,
      at TEXT NOT NULL
    );
  `);
  ready.add(db);
}

/** The run's last control, or undefined (none kept, or a store that cannot be read). */
export function storedRunControl(db: SqliteConnection, runId: string): StudioStoredRunControl | undefined {
  try {
    if (!present(db)) return undefined;
    const row = db.prepare("SELECT control_json, emergency FROM studio_run_controls WHERE run_id = ?").get(runId);
    if (row === undefined) return undefined;
    return { control: JSON.parse(String(row.control_json)) as StudioRunControl, emergency: Number(row.emergency) === 1 };
  } catch { return undefined; }
}

/** Keeps `control` as the run's last control. */
export function storeRunControl(db: SqliteConnection, runId: string, control: StudioRunControl, emergency = false): void {
  schema(db);
  db.prepare(`INSERT INTO studio_run_controls (run_id, action, control_json, emergency, at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(run_id) DO UPDATE SET action = excluded.action, control_json = excluded.control_json, emergency = excluded.emergency, at = excluded.at`)
    .run(runId, control.action, JSON.stringify(control), emergency ? 1 : 0, control.at);
}

/**
 * An emergency deployment stop cancelled the run: its control is a `stop` by the stopper (deployment-stop-effects.ts calls
 * this after the run's cancel receipt). A cancel a user took on the run first is kept. Best effort: it does not throw.
 */
export function recordStudioStopCancel(state: StudioServerState, runId: string, by: string, reason?: string): void {
  try {
    const db = state.devStore.sqlite;
    if (storedRunControl(db, runId)?.control.action === "cancel") return;
    const actor = studioRunControlActor(by);
    storeRunControl(db, runId, { action: "stop", actor, ...(reason === undefined || reason.trim() === "" ? {} : { reason }), at: state.devStore.clock().toISOString() }, true);
  } catch { /* the view reads the receipts instead */ }
}

/** The record's run-record view: what a run view carries as `control`. */
export function runRecordControlOf(record: RunControlRecord): StudioRunControl {
  const action = record.action === "emergency_stop" ? "stop" : record.action;
  return { action, actor: record.actor, ...(record.reason === undefined ? {} : { reason: record.reason }), at: record.at };
}

/**
 * The run-control fields of a run's view: its last control (stored, or for a run an emergency stop cancelled before the
 * stop recorded one here, read from the receipts), its run-record status, and why it ended so.
 */
export async function runControlViewFields(
  state: StudioServerState, run: Pick<StudioRunView, "id" | "status">
): Promise<{ readonly control?: StudioRunControl; readonly recordStatus: RunRecordStatus; readonly statusReason?: string }> {
  const stored = storedRunControl(state.devStore.sqlite, run.id) ?? (run.status === "cancelled" ? await stopFromReceipts(state, run.id) : undefined);
  const refusal = refusalCodeOf(run);
  const recordStatus = studioRunRecordStatus(run.status, refusal !== undefined);
  const statusReason = refusal ?? (recordStatus === "stopped" && stored !== undefined && (stored.control.action === "cancel" || stored.control.action === "stop")
    ? runRecordStopReason({ actor: stored.control.actor, emergency: stored.emergency }) : undefined);
  return { ...(stored === undefined ? {} : { control: stored.control }), recordStatus, ...(statusReason === undefined ? {} : { statusReason }) };
}

/** A failed run whose output is a typed refusal (`{ refusal: { code } }` or `{ error: { code } }` naming a RUNCTL or DEPLOY code). */
function refusalCodeOf(run: Pick<StudioRunView, "status"> & { readonly output?: unknown }): string | undefined {
  if (run.status !== "failed") return undefined;
  const output = run.output;
  if (output === null || typeof output !== "object" || Array.isArray(output)) return undefined;
  const refusal = Object.hasOwn(output, "refusal") ? (output as { refusal: unknown }).refusal : undefined;
  if (refusal === null || typeof refusal !== "object" || Array.isArray(refusal) || !Object.hasOwn(refusal, "code")) return undefined;
  const code = (refusal as { code: unknown }).code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : undefined;
}

/**
 * A cancelled run with no stored control: an emergency stop's cancel receipt (operation cancelRun, the stopper as actor) beside
 * a deployment stop with cancelInFlight by the same actor reads as that stop. Anything else has no control.
 */
async function stopFromReceipts(state: StudioServerState, runId: string): Promise<StudioStoredRunControl | undefined> {
  try {
    const receipts = state.controls.receipts;
    const cancel = await receipts.latest((receipt) => receipt.action === "run.cancel" && receipt.runId === runId && receipt.operationId === "cancelRun");
    if (cancel === undefined) return undefined;
    const stopped = state.controls.deploymentStop.state().stopped;
    const stop = stopped !== null && stopped !== undefined && stopped.cancelInFlight && stopped.by === cancel.actor ? { reason: stopped.reason } : await (async () => {
      const receipt = await receipts.latest((item) => item.action === "deployment.stop" && item.operationId === "stopDeployment" && item.actor === cancel.actor &&
        item.detail.cancelInFlight === true && item.at <= new Date(Date.parse(cancel.at) + 60_000).toISOString());
      return receipt === undefined ? undefined : { reason: typeof receipt.detail.reason === "string" ? receipt.detail.reason : undefined };
    })();
    if (stop === undefined) return undefined;
    return { control: { action: "stop", actor: studioRunControlActor(cancel.actor), ...(stop.reason === undefined || stop.reason === "" ? {} : { reason: stop.reason }), at: cancel.at }, emergency: true };
  } catch { return undefined; }
}

/** The actor of a control request: the authenticated principal identity only, never a body field or verified display name. */
export function studioRunControlActorOf(context: StudioRouteContext): RunControlActor {
  return studioRunControlActor(studioReceiptActor(context));
}

/**
 * Reads a control body (`{}` or `{ reason }`). `lenient` (cancel, whose body was drained before): a body that is not a JSON
 * object, and fields other than reason, are ignored as they were; the reason is still checked. A body actor is dropped and
 * logged once.
 */
export async function readRunControlBody(context: StudioRouteContext, operationId: string, lenient = false): Promise<{ readonly reason?: string }> {
  const raw = await readBody(context.req, context.state.maxBodyBytes);
  let value: unknown;
  if (lenient) {
    try { value = raw.trim() === "" ? undefined : JSON.parse(raw); } catch { value = undefined; }
    if (value === null || typeof value !== "object" || Array.isArray(value)) value = undefined;
    else value = Object.fromEntries(["reason", "actor", "by"].filter((key) => Object.hasOwn(value as object, key)).map((key) => [key, (value as Record<string, unknown>)[key]]));
  } else value = raw.trim() === "" ? undefined : parseJsonBody(raw);
  return parsedControlBody(value, operationId);
}

/** A control body already read as JSON (a resume's), checked; a body actor is dropped and logged once. */
export function parsedControlBody(value: unknown, operationId: string): { readonly reason?: string } {
  const { request, actorIgnored } = parseStudioRunControlRequest(value);
  if (actorIgnored) console.warn("run_control_body_actor_ignored", { operationId });
  return request;
}

/** A control record on one run. */
export function runScopeRecord(
  runId: string, action: "cancel" | "pause" | "resume", actor: RunControlActor, reason: string | undefined, at: string, result: RunControlResult
): RunControlRecord {
  return runControlRecord({ scope: "run", target: runId, action, actor, ...(reason === undefined ? {} : { reason }), at, result });
}

/** The answer of a control route: the view, its control fields after the action, and the record under `control`. */
export async function controlAnswer(state: StudioServerState, view: StudioRunView, record: RunControlRecord): Promise<StudioRunControlAnswer> {
  const fields = await runControlViewFields(state, view);
  return { ...view, ...fields, control: { ...record, action: runRecordControlOf(record).action } } as StudioRunControlAnswer;
}

/** Keeps an applied record as the run's last control. */
export function keepRunControl(state: StudioServerState, runId: string, record: RunControlRecord): void {
  storeRunControl(state.devStore.sqlite, runId, runRecordControlOf(record));
}

const ENDED: readonly StudioRunStatus[] = ["succeeded", "failed", "cancelled"];

/** A control refusal: the route's existing code and status, with `details.refusal` the run-control envelope. */
export function controlRefusal(code: string, status: number, message: string, refusal: RunControlRefusalCode, refusalMessage: string, details: Record<string, unknown> = {}): StudioProtocolError {
  return new StudioProtocolError(code as never, message, status, { ...details, refusal: runControlRefusal(refusal, refusalMessage) });
}

/** A cancel refused because the run already ended (succeeded or failed): the same 409, with RUNCTL_ALREADY_SETTLED. */
export function settledCancelRefusal(error: unknown, runId: string): unknown {
  if (!(error instanceof StudioProtocolError) || error.code !== "run_not_cancellable") return error;
  const details = error.details;
  const status = details !== undefined && Object.hasOwn(details, "status") ? details.status : undefined;
  if ((status !== "succeeded" && status !== "failed") || (details !== undefined && Object.hasOwn(details, "refusal"))) return error;
  return controlRefusal(error.code, error.status, error.message, "RUNCTL_ALREADY_SETTLED",
    `Run ${runId} already ended (${status}); start a new run to try again.`, details);
}

// Pause.

/** How long a pause waits for the step in flight to finish before it answers 202 (the pause stays requested). */
const PAUSE_DEADLINE_MS = 30_000;

/** The breakpoints a pending pause replaced, or undefined when no pause is pending. `null`: the run had no live breakpoints. */
function pendingPause(db: SqliteConnection, runId: string): { readonly prior: WorkflowBreakpoints | null } | undefined {
  if (!present(db)) return undefined;
  const row = db.prepare("SELECT prior_json FROM studio_run_pauses WHERE run_id = ?").get(runId);
  if (row === undefined) return undefined;
  return { prior: row.prior_json === null ? null : JSON.parse(String(row.prior_json)) as WorkflowBreakpoints };
}

/** Puts back the breakpoints a pending pause replaced; true when one was pending. */
export function liftPendingPause(state: StudioServerState, runId: string): boolean {
  const db = state.devStore.sqlite;
  let pending: ReturnType<typeof pendingPause>;
  try { pending = pendingPause(db, runId); } catch { return false; }
  if (pending === undefined) return false;
  if (pending.prior === null) state.controls.breakpoints.takeStored(runId);
  else state.controls.breakpoints.set(runId, pending.prior, state.devStore.clock().toISOString());
  db.prepare("DELETE FROM studio_run_pauses WHERE run_id = ?").run(runId);
  return true;
}

/** Whether the run has a pause requested that has not parked it. */
export function hasPendingPause(state: StudioServerState, runId: string): boolean {
  try { return pendingPause(state.devStore.sqlite, runId) !== undefined; } catch { return false; }
}

export interface StudioPauseOutcome {
  /** 200: parked (or already paused); 202: requested, the run parks at its next step boundary. */
  readonly status: 200 | 202;
  readonly view: StudioRunView;
  readonly result: RunControlResult;
}

const notPausable = (runId: string, status: string, message: string) => controlRefusal("invalid_run", 409,
  `Run ${runId} cannot be paused: ${message}`, "RUNCTL_NOT_ALLOWED", `Run ${runId} is ${status}: ${message}`, { status });

/**
 * Parks the run at its next step boundary. A run executing here gets a live `before` breakpoint on every node of its graph
 * (core reads breakpoints at each step boundary), and the answer waits for its step in flight to finish (bounded); a queued
 * run parks before its first step once it starts. A run already paused is a noop. Every other run is refused.
 */
export async function pauseStudioRun(state: StudioServerState, runId: string, read: (runId: string) => Promise<StudioRunView>): Promise<StudioPauseOutcome> {
  const view = await read(runId);
  if (view.status === "paused") return { status: 200, view, result: { status: "noop" } };
  if (ENDED.includes(view.status)) {
    throw controlRefusal("invalid_run", 409, `Run ${runId} already ended (${view.status}); there is nothing to pause.`, "RUNCTL_ALREADY_SETTLED",
      `Run ${runId} already ended (${view.status}); start a new run to try again.`, { status: view.status });
  }
  if (view.status === "waiting") throw notPausable(runId, view.status, "it waits for an answer; answer it, or cancel it with POST /studio/v1/runs/{runId}/cancel.");
  if (view.status === "interrupted") throw notPausable(runId, view.status, "nothing executes it; continue it with POST /studio/v1/runs/{runId}/continue, or cancel it.");
  const entry = await state.devStore.runStore.index.get(runId);
  const workflow = entry?.workflow;
  if (workflow === undefined || isBridgeWorkflow(workflow) || isOmegaAgentWorkflow(workflow)) {
    throw notPausable(runId, view.status, "its agent runs in its own process, which Studio cannot park at a step boundary; cancel it with POST /studio/v1/runs/{runId}/cancel instead.");
  }
  const active = state.reads.registry.active.get(runId);
  const queued = view.status === "queued" || existingStudioScheduler(state)?.isStarting(runId) === true;
  if (active === undefined && !queued) {
    throw notPausable(runId, view.status, "it executes in another process; pause it there, or cancel it with POST /studio/v1/runs/{runId}/cancel.");
  }
  if (!hasPendingPause(state, runId)) {
    const db = state.devStore.sqlite, at = state.devStore.clock().toISOString();
    const prior = state.controls.breakpoints.get(runId);
    const base = prior ?? entry?.breakpoints ?? {};
    schema(db);
    db.prepare("INSERT INTO studio_run_pauses (run_id, prior_json, at) VALUES (?, ?, ?) ON CONFLICT(run_id) DO NOTHING")
      .run(runId, prior === undefined ? null : JSON.stringify(prior), at);
    state.controls.breakpoints.set(runId, { before: workflow.nodes.map((node) => node.id), after: [...(base.after ?? [])] }, at);
  }
  if (active === undefined) return { status: 202, view, result: { status: "applied" } };
  let unsubscribe: (() => void) | undefined;
  const finished = new Promise<void>((resolve) => { unsubscribe = active.listen({ event: () => undefined, finish: () => resolve() }); });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const parked = await Promise.race([finished.then(() => true), new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), PAUSE_DEADLINE_MS); })]);
  if (timer !== undefined) clearTimeout(timer);
  if (!parked) {
    // The pause stays requested; once the attempt ends, the run's own breakpoints are put back.
    void finished.then(() => { unsubscribe?.(); liftPendingPause(state, runId); }).catch(() => undefined);
    return { status: 202, view: await read(runId), result: { status: "applied" } };
  }
  unsubscribe?.();
  liftPendingPause(state, runId);
  // The attempt's own bookkeeping (registry, index) completes right after its listeners hear the end.
  let after = await settled(state, runId, read);
  if (after.status === "paused") return { status: 200, view: after, result: { status: "applied", affected: [{ runId, from: view.status, to: "paused" }] } };
  if (ENDED.includes(after.status)) {
    throw controlRefusal("invalid_run", 409, `Run ${runId} ended (${after.status}) before it reached a step boundary.`, "RUNCTL_ALREADY_SETTLED",
      `Run ${runId} ended (${after.status}) before the pause reached it; start a new run to try again.`, { status: after.status });
  }
  after = await read(runId);
  throw notPausable(runId, after.status, "it stopped for another reason before the pause reached it; read it again.");
}

async function settled(state: StudioServerState, runId: string, read: (runId: string) => Promise<StudioRunView>): Promise<StudioRunView> {
  for (let tries = 0; ; tries += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    const view = await read(runId);
    if ((view.status !== "running" && !state.reads.registry.active.has(runId)) || tries >= 50) return view;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** The affected row of a cancel: the run's status before, and cancelled. */
export function cancelAffected(runId: string, from: string): RunControlAffected {
  return { runId, from, to: "cancelled" };
}
