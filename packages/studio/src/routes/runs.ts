// `/studio/v1` runs: stateless runs (`POST /runs`, no thread), stateful runs on a thread, background runs
// (`Prefer: respond-async` gives 202; `GET /runs/{id}/join` waits), run lists (all, or one thread's, newest
// first), one run, and cancel (the run ends `cancelled` with every checkpoint it made, never a failure; or, with
// `?action=rollback`, it is then deleted with its checkpoints, leaving a tombstone).

import { readAskedRun, withAgentRunHint } from "../runs/read-asked-run.js";
import * as protocol from "@omega/studio-protocol";
import { createId, type JsonValue, type WorkflowRunRecord } from "@omega/core";
import { isJsonObject, parseStudioEntryRunRequest, runFromRecord, STUDIO_LIFECYCLE_STATUSES, STUDIO_RECEIPT_HEADER, studioChatTurnOf, StudioProtocolError, type StudioRunListPage, type StudioRunStats, parseStudioRunFeedbackRequest, STUDIO_RUN_FEEDBACK_LIMITS, parseStudioRunFeedbackKey, parseStudioRunCommandRequest, parseStudioCancelRequest, type StudioRunView } from "@omega/studio-protocol";
import { CHANNEL_FILE_MAX_BYTES, runOutputFileBytes, runOutputFileListing, type RunOutputFileNotServable } from "@omega/core/run-output-files";
import { isBridgeWorkflow } from "@omega/studio-adapter-bridge";
import { isOmegaAgentWorkflow } from "../chat/omega-agent-admission.js";
import { chatStartingOn } from "../chat/send.js";
import { decodePathSegment, drainRequest, parseJsonBody, readBody, studioRunBodyLimit } from "../http/body.js";
import { studioReceiptActor, studioRunRecordActor } from "../receipts/receipt-actor.js";
import { cancelStudioRunWith } from "../runs/cancel.js";
import { startStudioRunBatch } from "../runs/batch.js";
import { studioRunFeedback } from "../runs/feedback-store.js";
import { startStudioRunCommand } from "../runs/run-command.js";
import { studioTracingProjects } from "../projects/store.js";
import { cancelRuns } from "../runs/bulk-cancel.js";
import { cancelAffected, controlAnswer, keepRunControl, readRunControlBody, runScopeRecord, settledCancelRefusal, studioRunControlActorOf } from "../runs/run-control.js";
import { aggregateRunStats, mapStudioRunTotals, readStudioRunAnalytics, studioRunInstant, workerCapacity } from "../runs/run-stats.js";
import { sqliteRunCore } from "../runs/sqlite-run-store.js";
import { sqliteTransaction } from "../store/sqlite.js";
import { projectRunAsks } from "../threads/run-ask-inspection.js";
import { withProjectedRunSteers } from "../threads/run-steer-inspection.js";
import { clientGone, joinStudioRun } from "../threads/run-join.js";
import { runStreamRequest } from "../stream/run-stream.js";
import { assertKeepDecided, prefersEarly, startStudioV1RunFromRequest, statelessPlacement, threadFromState, waitingRequest } from "../threads/run-start.js";
import { threadFromRecords } from "../threads/thread-lookup.js";
import { listRunItems, readActiveRunView, readRunInspectionView, readRunRequest, readRunView, withPendingApprovalStatus } from "../threads/run-views.js";
import { startedBySchedule, withRunStarters } from "../threads/run-starter.js";
import { withStudioRunRecord, withStudioRunRecords } from "../summary/run-record.js";
import { studioRunProjectScope, studioThreadScope } from "../threads/thread-stamp.js";
import type { StudioThreadRow } from "../threads/thread-store.js";
import type { StudioRoute, StudioRouteContext } from "./route.js";
import { threadIdOf } from "./threads.js";
import { steerRunRoute } from "../runs/steer.js";
export const runIdOf = (context: StudioRouteContext) => decodePathSegment(context.params.runId ?? "", "run id");

/**
 * The thread a run route names, or 404, where the deployment's threads are stored: on a run store URL the run store
 * (Postgres), where createThread wrote it (the SQLite thread table is empty there), as a promise; otherwise the SQLite
 * file, at once, with no promise, so the caller awaits only on a run store URL.
 */
function threadOnStore(state: StudioRouteContext["state"], threadId: string): Promise<StudioThreadRow> | undefined {
  if (state.devStore.runStoreExternal) return threadFromRecords(state, threadId);
  threadFromState(state, threadId);
  return undefined;
}

function startRun(scope: "stateless" | "thread", stream = false) {
  return async (context: StudioRouteContext): Promise<void> => {
    // Keep the creation follower through response close, overlapping SSE so handoff has no gap.
    const waiting = stream ? waitingRequest(context) : undefined;
    if (waiting !== undefined) context.res.once("close", waiting.done);
    let followed = false;
    const follow = (id: string) => { if (!followed) { followed = true; waiting?.follow(id); } };
    const reply = !stream ? context.reply : { ...context.reply, json: (...args: Parameters<typeof context.reply.json>) => {
      follow((args[1] as { id: string }).id); context.reply.json(...args); // Replays have no recorded callback.
    } };
    const threadId = scope === "thread" ? threadIdOf(context) : null;
    // An unknown thread is 404 before the body is checked, unless the run asks to create it (ifNotExists).
    let body: JsonValue;
    try { body = parseJsonBody(await readBody(context.req, studioRunBodyLimit(context))) as JsonValue; }
    catch (error) {
      // A body that cannot be read or parsed cannot ask to create the thread: an unknown thread is still 404.
      if (threadId !== null) { const read = threadOnStore(context.state, threadId); if (read !== undefined) await read; }
      throw error;
    }
    if (threadId !== null && !(isJsonObject(body) && Object.hasOwn(body, "ifNotExists"))) { const read = threadOnStore(context.state, threadId); if (read !== undefined) await read; }
    // A LangGraph Command resumes the thread's waiting run instead of starting one (run-command.ts).
    const commanded = parseStudioRunCommandRequest(body);
    const request = commanded === undefined
      ? parseStudioEntryRunRequest(body, stream ? { streamFields: "stream" } : cronFiring(context) ? { streamFields: "cron" } : {})
      : undefined;
    if (threadId !== null && request?.ifNotExists !== "create") { const read = threadOnStore(context.state, threadId); if (read !== undefined) await read; }
    if (stream) runStreamRequest(context); // Refuse invalid modes/cursors before admission or idempotency.
    const req = stream ? Object.assign(Object.create(context.req) as typeof context.req,
      { headers: { ...context.req.headers, prefer: "respond-async" } }) : context.req;
    if (commanded !== undefined) {
      await startStudioRunCommand({ ...context, req, reply }, threadId, commanded.command, body, context.req, commanded.allowUnfingerprintedCheckpoint);
      return;
    }
    if (request === undefined) throw new Error("unreachable: a run request is parsed when no command is");
    if (threadId !== null && request.onCompletion === "keep") {
      throw new StudioProtocolError("invalid_run", "onCompletion keep is for stateless runs; a thread run keeps its own thread", 400, { field: "onCompletion" });
    }
    if (threadId === null) assertKeepDecided(context, [request]);
    const placed = threadId === null ? statelessPlacement(request) : { threadId, request };
    await startStudioV1RunFromRequest({ ...context, req, reply }, placed.threadId, placed.request, body, undefined, stream ? follow : undefined);
  };
}

/**
 * A cron firing's run, which records the cron's stream fields. Only serve's private listener, behind the front proxy
 * that strips this header from callers, takes it, and only once. A firing starts its run on `/runs` or
 * `/threads/{id}/runs`; a run stream reads its modes from its query whatever the header says.
 */
function cronFiring({ req, state }: StudioRouteContext): boolean {
  if (state.identity?.mode !== "serve" || req.headers["x-omega-cron-run"] !== "1") return false;
  const raw = req.rawHeaders ?? [];
  let count = 0;
  for (let index = 0; index < raw.length; index += 2) if (raw[index]!.toLowerCase() === "x-omega-cron-run") count += 1;
  return count === 1;
}

const RUN_STATUSES: readonly string[] = ["succeeded", "failed", "refused", "waiting", ...STUDIO_LIFECYCLE_STATUSES];
const LIST_PARAMS = new Set(["status", "limit", "offset"]);
const ALL_RUNS_LIST_PARAMS = new Set(["status", "traceId", "feedbackKey", "feedbackValue", "project", "since", "until", "entry", "model", "cron", "limit", "offset"]);
const MAX_TRACE_ID_LENGTH = 256;
const invalidListParam = (field: string, message: string) => new StudioProtocolError("invalid_request", message, 400, { field });

function listInteger(params: URLSearchParams, field: string, fallback: number, min: number, max: number): number {
  const text = params.get(field);
  if (text === null) return fallback;
  const value = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw invalidListParam(field, `${field} must be an integer from ${min} to ${max}`);
  }
  return value;
}

/** "Has feedback key, optionally with this value (as text)": the value alone names nothing. */
function feedbackFilter(params: URLSearchParams): { key: string; value?: string } | undefined {
  const keys = params.getAll("feedbackKey"), values = params.getAll("feedbackValue");
  if (keys.length === 0 && values.length === 0) return undefined;
  if (keys.length === 1) {
    try { parseStudioRunFeedbackKey(keys[0]); } catch { throw invalidListParam("feedbackKey", "feedbackKey must be one feedback key"); }
  } else throw invalidListParam("feedbackKey", "feedbackKey must be one feedback key");
  if (values.length > 1 || values.some(value => value.length > STUDIO_RUN_FEEDBACK_LIMITS.value)) throw invalidListParam("feedbackValue", `feedbackValue must be one value of at most ${STUDIO_RUN_FEEDBACK_LIMITS.value} characters`);
  return { key: keys[0]!, ...(values.length === 0 ? {} : { value: values[0]! }) };
}

function listWindowBound(params: URLSearchParams, field: "since" | "until"): number | undefined {
  const values = params.getAll(field);
  if (values.length > 1) throw invalidListParam(field, `${field} must be given at most once`);
  return values[0] === undefined ? undefined : protocol.parseStudioRunWindowBound(values[0], field);
}

async function listRuns(context: StudioRouteContext, threadId?: string): Promise<void> {
  const params = context.url.searchParams;
  const allowed = threadId === undefined ? ALL_RUNS_LIST_PARAMS : LIST_PARAMS;
  const unknown = [...params.keys()].find(name => !allowed.has(name));
  if (unknown !== undefined) {
    const fields = [...allowed], last = fields.pop();
    throw invalidListParam(unknown, `${threadId === undefined ? "the run list" : "a thread's run list"} takes ${fields.join(", ")} and ${last}, not ${unknown}`);
  }
  const traceIds = params.getAll("traceId");
  if (traceIds.length > 1 || traceIds.some(traceId => traceId === "" || traceId.length > MAX_TRACE_ID_LENGTH)) {
    throw invalidListParam("traceId", `traceId must be one non-empty trace id of at most ${MAX_TRACE_ID_LENGTH} characters`);
  }
  const traceId = traceIds[0];
  const feedback = feedbackFilter(params);
  const projects = params.getAll("project");
  if (projects.length > 1 || projects.some(id => id === "" || id.length > 128)) throw invalidListParam("project", "project must be one tracing project id of at most 128 characters");
  const crons = params.getAll("cron");
  if (crons.length > 1 || crons.some(id => id === "" || id.length > 128)) throw invalidListParam("cron", "cron must be one schedule id of at most 128 characters");
  const since = listWindowBound(params, "since"), until = listWindowBound(params, "until");
  if (since !== undefined && until !== undefined && since >= until) throw invalidListParam("since", "The lower window bound must precede the upper bound.");
  const entries = params.getAll("entry");
  if (entries.length > 1 || entries.some(id => id === "" || id.length > 256)) throw invalidListParam("entry", "entry must be one non-empty entry id of at most 256 characters");
  const entry = entries[0];
  const models = params.getAll("model");
  if (models.length > 1 || models.some(label => label === "" || label.length > 256)) throw invalidListParam("model", "model must be one non-empty model label of at most 256 characters");
  const model = models[0];
  const statuses = params.get("status")?.split(",");
  if (statuses?.some(status => !RUN_STATUSES.includes(status))) {
    throw invalidListParam("status", `status must be a comma-separated list of ${RUN_STATUSES.join(", ")}`);
  }
  const limit = listInteger(params, "limit", Infinity, 1, 1000);
  const offset = listInteger(params, "offset", 0, 0, Number.MAX_SAFE_INTEGER);
  if (threadId !== undefined) { const read = threadOnStore(context.state, threadId); if (read !== undefined) await read; }
  const scope = threadId === undefined ? studioThreadScope(context) : undefined;
  const withFeedback = feedback === undefined ? undefined : studioRunFeedback(context.state.devStore).runsWith(feedback.key, feedback.value);
  // An unknown id has no tagged run: an empty page, not 404. The scope applies first (listRunItems), so a tag shows no out-of-scope run.
  // The filter follows the rule that names a run's project: the projects decision (the list's own scope without one) must cover it,
  // and a project it does not cover, or a "none" decision, answers as an unknown id does, however many runs carry its tag.
  // The tags are the run store's (Postgres with a run store URL); the project and its scope are the SQLite file's.
  const tracing = studioTracingProjects(context.state.devStore);
  const projectScope = studioRunProjectScope(context);
  const naming = projectScope ?? { scope };
  // A project id with no row (a deleted project included) is an unknown id however many tags were left for it.
  const inProject = projects.length === 0 ? undefined
    : naming !== "none" && tracing.get(projects[0]!) !== undefined && tracing.covered(projects[0]!, naming.scope) ? await tracing.runIdsOf(projects[0]!) : new Set<string>();
  const inWindow = (createdAt: string) => {
    if (since === undefined && until === undefined) return true;
    const time = studioRunInstant(createdAt);
    return time >= (since ?? -Infinity) && time < (until ?? Infinity);
  };
  const listed = (await listRunItems(context.state, threadId, scope, traceId, projectScope))
    .filter(run => (statuses === undefined || statuses.includes(run.status)) && (withFeedback === undefined || withFeedback.has(run.id))
      && (inProject === undefined || inProject.has(run.id))
      && (entry === undefined || (run.entryId || "(none)") === entry)
      && inWindow(run.createdAt));
  // The runs a schedule started, by the stamp each was started with (run-starter.ts): a deleted schedule's id still finds them.
  const candidates = crons.length === 0 ? listed : await startedBySchedule(context.state, listed, crons[0]!);
  const modelMatches = model === undefined ? undefined : await mapStudioRunTotals(context.state, candidates,
    totals => protocol.studioRunModelGroups(totals).has(model), Date.now(), clientGone(context.res));
  const matching = modelMatches === undefined ? candidates : candidates.filter((_, i) => modelMatches[i]);
  // Each row carries its run's record, the same one the run's detail carries (summary/run-record.ts): only the page's rows are read.
  const runs = await withStudioRunRecords(context.state, await withRunStarters(context.state, matching.slice(offset, offset + limit)));
  const next = offset + runs.length;
  const page: StudioRunListPage = { runs, total: matching.length, nextOffset: next < matching.length ? next : null };
  context.reply.json(200, page);
}

/** `GET /studio/v1/runs/stats`: no query parameter; worker capacity is server-wide, so a scoped caller is not shown it. */
async function runStats(context: StudioRouteContext): Promise<void> {
  const unknown = [...context.url.searchParams.keys()][0];
  if (unknown !== undefined) throw invalidListParam(unknown, `the run stats take no query parameter, not ${unknown}`);
  const scope = studioThreadScope(context);
  const stats: StudioRunStats = { ...aggregateRunStats(await listRunItems(context.state, undefined, scope, undefined, "none")), ...(scope === undefined ? { workers: workerCapacity(context.state) } : {}) };
  context.reply.json(200, stats);
}

async function runAnalytics(context: StudioRouteContext): Promise<void> {
  const now = Date.now();
  const query = protocol.parseStudioRunAnalyticsQuery(context.url.searchParams, new Date(now));
  // A client that left gets no answer: the read rejects with the abort, and the reply writes nothing to a closed response.
  context.reply.json(200, await readStudioRunAnalytics(context.state, query, studioThreadScope(context), now, clientGone(context.res)));
}

async function joinRun(context: StudioRouteContext): Promise<void> {
  const runId = runIdOf(context);
  // This preflight checks existence and access without priming the display mask before the wait.
  await readRunView(context.state, runId, "seed");
  // A join that sent `Prefer: respond-early` gets its 200 head now (a client may time out waiting for headers), the view when
  // the run settles. Any other join answers once, as a plain GET does. A failure after the head reaches the route's catch,
  // which writes the run start failure body (StudioReply.error); the socket stays up.
  if (prefersEarly(context.req)) context.reply.head(200, {});
  await joinStudioRun(context.state, runId, clientGone(context.res));
  context.reply.json(200, await withStudioRunRecord(context.state, await readRunInspectionView(context.state, runId)));
}

/** A second rollback that found the run already rolled back is the rollback's own success, not a failure to log. */
export function isBackgroundCancelFailure(error: unknown): boolean {
  return !(error instanceof StudioProtocolError && error.code === "not_found" && error.details?.rolledBack === true);
}

async function cancelRun(context: StudioRouteContext): Promise<void> {
  const runId = runIdOf(context);
  const { action, wait } = parseStudioCancelRequest(context.url.searchParams);
  // An optional { reason } body (run control); a body that is not one is drained and ignored, as before.
  const { reason } = await readRunControlBody(context, "cancelRun", true);
  const actor = studioRunControlActorOf(context), from = (await readRunView(context.state, runId)).status;
  const stoppedBy = { stoppedBy: { actor: studioRunRecordActor(studioReceiptActor(context)) } };
  // The answer is the view plus the cancel's run-control record: applied (kept as the run's last control), or noop when it was already cancelled.
  const answer = async (status: 200 | 202, view: StudioRunView) => {
    const applied = from !== "cancelled";
    const record = runScopeRecord(runId, "cancel", actor, reason, context.state.devStore.clock().toISOString(),
      { status: applied ? "applied" : "noop", ...(applied && view.status === "cancelled" ? { affected: [cancelAffected(runId, from)] } : {}) });
    if (applied) keepRunControl(context.state, runId, record);
    context.reply.json(status, await controlAnswer(context.state, await withStudioRunRecord(context.state, view), record));
  };
  try {
    if (wait !== false) { await answer(200, await cancelStudioRunWith(context.state, runId, action, undefined, undefined, stoppedBy)); return; }
    // wait=false: answer 202 as soon as the executing run is signalled; the cancel (and any rollback) finishes in the background.
    // The view is taken at the moment of the signal: a fast-stopping step lets the background cancel (and a rollback that
    // deletes the run) finish before a later read, which would answer 404 for a cancel that succeeded.
    let signal!: () => void, snapshot: Promise<StudioRunView> | undefined;
    const signalled = new Promise<void>((resolve) => { signal = () => { snapshot = readActiveRunView(context.state, runId); resolve(); }; });
    const done = cancelStudioRunWith(context.state, runId, action, undefined, signal, stoppedBy);
    const first = await Promise.race([done.then((view) => ({ view })), signalled.then(() => undefined)]);
    if (first !== undefined) { await answer(200, first.view); return; }
    done.catch((error: unknown) => {
      if (isBackgroundCancelFailure(error)) console.warn("studio_cancel_background_failed", { runId, code: error instanceof StudioProtocolError ? error.code : "error" });
    });
    await answer(202, await (snapshot ?? readRunView(context.state, runId)));
  } catch (error) { throw settledCancelRefusal(error, runId); }
}

async function deleteRun(context: StudioRouteContext): Promise<void> {
  const { state } = context, runId = runIdOf(context);
  await drainRequest(context.req);
  // The delete reads and writes run, link and interrupt rows in one local SQLite transaction; with a run store URL it is one Postgres transaction.
  if (state.devStore.runStoreExternal) return deleteRunOnUrl(context, runId);
  const external = state.devStore.ownsCoreRecords ? undefined : await readRunView(state, runId);
  // An imported run still has a read-only legacy backing, even when its current origin is local.
  const legacy = await state.reads.legacy?.get(runId);
  const answer = { deleted: runId }, id = createId("receipt");
  const { changes, link } = sqliteTransaction(state.devStore.sqlite, () => {
    // Read durable eligibility under the write lock, not the registry's cached finalization error.
    const saved = state.devStore.ownsCoreRecords
      ? state.devStore.sqlite.prepare("SELECT payload_json FROM omega_workflow_runs WHERE id = ?").get(runId) : undefined;
    const record = saved === undefined ? undefined : JSON.parse(String(saved.payload_json)) as WorkflowRunRecord;
    // sync: inside sqliteTransaction; the index read must stay under the same write lock.
    const indexed = sqliteRunCore(state.devStore.runStore.index, state.devStore.runStore.events).index.get(runId), stored = record ?? legacy;
    const status = indexed?.status ?? external?.status ?? (stored === undefined ? undefined : runFromRecord(stored).status);
    if (status === undefined) throw new StudioProtocolError("not_found", `run ${runId} was not found`, 404);
    if (!["succeeded", "failed", "refused", "cancelled", "interrupted"].includes(status) || state.reads.registry.active.has(runId)) {
      throw new StudioProtocolError("run_not_deletable", "Cancel the run or wait for it to end before deleting it", 409, { status });
    }
    if (legacy !== undefined || !state.devStore.ownsCoreRecords ||
      (record?.metadata !== undefined && Object.hasOwn(record.metadata, "importedFrom"))) {
      throw new StudioProtocolError("run_not_deletable", "Studio cannot delete records in an external or legacy store", 409, { status });
    }
    const workflow = indexed?.workflow ?? record?.workflow;
    if (workflow !== undefined && (isOmegaAgentWorkflow(workflow) || isBridgeWorkflow(workflow))) {
      throw new StudioProtocolError("run_not_deletable", "This agent's session is append-only; delete its thread instead", 409, { status });
    }
    const link = state.devStore.threads.linkOf(runId) ?? { threadId: null, entryId: null };
    if ((link.threadId !== null && chatStartingOn(state, link.threadId)) || state.devStore.sqlite.prepare(
      "SELECT json_extract(input_json, '$.input') AS input FROM studio_runs WHERE json_extract(input_json, '$.input.chat.after') = ?"
    ).all(runId).some(row => studioChatTurnOf(JSON.parse(String(row.input))) !== undefined)) {
      throw new StudioProtocolError("run_not_deletable", "Wait for pending chat sends and delete dependent replies first", 409, { status });
    }
    const changes = state.controls.interrupts.store.withdraw(runId, new Set(), new Date().toISOString());
    // Include terminal withdrawals already synced by the write wrapper, not just those made above.
    const withdrawals = state.devStore.sqlite.prepare(
      "SELECT seq, interrupt_id, at, row_json FROM studio_interrupt_events WHERE kind = 'interrupt.withdrawn' AND json_extract(row_json, '$.runId') = ?"
    ).all(runId);
    state.devStore.deleteRuns([runId], true);
    // Retain original event ids and links; publish only newly created changes after commit.
    for (const event of withdrawals) state.devStore.sqlite.prepare(
      "INSERT INTO studio_interrupt_events (seq, kind, interrupt_id, at, row_json) VALUES (?, 'interrupt.withdrawn', ?, ?, ?)"
    ).run(Number(event.seq), String(event.interrupt_id), String(event.at), JSON.stringify({ ...JSON.parse(String(event.row_json)), deletedLink: link }));
    state.devStore.notices.deleteForRun(runId);
    // Private deletion provenance authorizes retries only, never run reads; recheck live thread ownership.
    state.devStore.sqlite.exec("CREATE TABLE IF NOT EXISTS studio_run_deletions (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, expires_at TEXT NOT NULL)");
    state.devStore.sqlite.prepare("DELETE FROM studio_run_deletions WHERE expires_at <= ?").run(new Date().toISOString());
    if (link.threadId !== null && context.req.headers["idempotency-key"] !== undefined) state.devStore.sqlite.prepare(
      "INSERT INTO studio_run_deletions (run_id, thread_id, expires_at) VALUES (?, ?, ?)"
    ).run(runId, link.threadId, new Date(Date.now() + 86_400_000).toISOString());
    state.controls.keys.enqueueDeletion({ id, runId, threadId: link.threadId, actor: studioReceiptActor(context),
      action: "write", operationId: "deleteRun", summary: "Deleted the turn", detail: answer }, answer, context.writeReservation);
    return { changes, link };
  });
  // Publish only after commit, retaining the pre-deletion link for thread-scoped subscribers.
  state.controls.interrupts.publish(changes, () => link);
  state.reads.registry.failures.delete(runId);
  state.reads.registry.touch(runId);
  state.controls.keys.deliverDeletion(runId);
  context.reply.json(200, answer, { [STUDIO_RECEIPT_HEADER]: id });
}

/** The statuses a run can be deleted in: it has ended and no attempt goes on from it. */
const DELETABLE = ["succeeded", "failed", "refused", "cancelled", "interrupted"];

/**
 * `deleteRun` on a run store URL: the run, its events, notices, links, interrupts and core's record go in ONE Postgres
 * transaction (a managed revision's is its deployment's current-admission gate), after the same checks as the SQLite delete read
 * under the run's row lock. The run graph and lineage live in the local file: their rows go after the commit, best effort, and
 * so does the deletion receipt (the receipt log is local). A run another server is executing is refused, as a local one is.
 */
async function deleteRunOnUrl(context: StudioRouteContext, runId: string): Promise<void> {
  const { state } = context;
  const { deletion } = state.devStore.records;
  if (deletion === undefined) throw new StudioProtocolError("storage_unavailable", "this run store cannot delete runs", 501);
  const external = await readRunView(state, runId);
  // An imported run still has a read-only legacy backing, even when its current origin is local.
  const legacy = await state.reads.legacy?.get(runId);
  const answer = { deleted: runId }, id = createId("receipt");
  const runtime = [...state.executions.values()].find((execution) => Object.hasOwn(execution, "runtime") && execution.runtime !== undefined)?.runtime;
  const { link } = await deletion.deleteRun({ runId, at: new Date().toISOString(), ...(runtime === undefined ? {} : { runtime }), check: (facts) => {
    const status = facts.run?.status ?? external.status;
    if (!DELETABLE.includes(status) || state.reads.registry.active.has(runId)) {
      throw new StudioProtocolError("run_not_deletable", "Cancel the run or wait for it to end before deleting it", 409, { status });
    }
    const metadata = facts.core?.metadata;
    if (legacy !== undefined || (isJsonObject(metadata) && Object.hasOwn(metadata, "importedFrom"))) {
      throw new StudioProtocolError("run_not_deletable", "Studio cannot delete records in an external or legacy store", 409, { status });
    }
    const workflow = (facts.run?.workflow ?? facts.core?.workflow) as Parameters<typeof isOmegaAgentWorkflow>[0] | undefined;
    if (workflow !== undefined && (isOmegaAgentWorkflow(workflow) || isBridgeWorkflow(workflow))) {
      throw new StudioProtocolError("run_not_deletable", "This agent's session is append-only; delete its thread instead", 409, { status });
    }
    if ((facts.link?.threadId != null && chatStartingOn(state, facts.link.threadId)) || facts.dependents.some((input) => {
      const turn = isJsonObject(input) ? input.input : undefined;
      return turn !== undefined && studioChatTurnOf(turn as Parameters<typeof studioChatTurnOf>[0]) !== undefined;
    })) {
      throw new StudioProtocolError("run_not_deletable", "Wait for pending chat sends and delete dependent replies first", 409, { status });
    }
  } });
  try { state.devStore.deleteLocalRunRows([runId]); } catch { console.warn("studio_run_delete_local_rows_failed", { runId }); }
  sqliteTransaction(state.devStore.sqlite, () => state.controls.keys.enqueueDeletion({
    id, runId, threadId: link?.threadId ?? null, actor: studioReceiptActor(context),
    action: "write", operationId: "deleteRun", summary: "Deleted the turn", detail: answer
  }, answer, context.writeReservation));
  state.reads.registry.failures.delete(runId);
  state.reads.registry.touch(runId);
  state.controls.keys.deliverDeletion(runId);
  context.reply.json(200, answer, { [STUDIO_RECEIPT_HEADER]: id });
}

/**
 * One run. `?include=request` adds the run's `request` (what it was started with: the caller's metadata without the keys the server
 * owns, and the workflow input); the default view has none, since request metadata is never published beside a run.
 */
async function getRun(context: StudioRouteContext): Promise<void> {
  const includes = context.url.searchParams.getAll("include");
  if (includes.length > 1 || (includes.length === 1 && includes[0] !== "request")) {
    throw new StudioProtocolError("invalid_request", "include must be request, once", 400, { field: "include", parameter: "include" });
  }
  const runId = runIdOf(context);
  const asked = await readAskedRun(context.state, runId);
  const view = await withStudioRunRecord(context.state, asked === undefined
    ? await withAgentRunHint(context.state, runId, () => readRunInspectionView(context.state, runId))
    : await withPendingApprovalStatus(context.state, await withProjectedRunSteers(context.state, await projectRunAsks(context.state, asked.view, asked.events.map(({ event }) => event)), asked.events.map(({ event }) => event))));
  const request = includes.length === 0 ? undefined : await readRunRequest(context.state, view.id);
  context.reply.json(200, request === undefined ? view : { ...view, request });
}

const FILE_NOT_FOUND = () => new StudioProtocolError("not_found", "Not found", 404);
const FILE_INDEX = /^(0|[1-9][0-9]{0,8})$/;
// The types detectMimeType reads from bytes that are safe to show as themselves; any other type, and every markup type, is served as octet-stream.
const FILE_TYPES: ReadonlySet<string> = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp", "audio/wav", "audio/ogg", "audio/mpeg", "audio/mp4", "video/mp4", "application/pdf", "application/zip",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation", "text/plain", "text/csv", "text/markdown", "application/json"
]);
const NOT_SERVED_WORDS: Readonly<Record<RunOutputFileNotServable["reason"], string>> = {
  too_large: "it is larger than 20 MiB", too_many: "the output has more than 10 files",
  total_too_large: "the files before it reach 25 MiB in all", damaged: "its data is not valid base64"
};

/** The 404 for a listed file that is not served: the same code, words and details for a listing reason and for masked bytes over the cap. */
function notServed(index: number, { reason, limitBytes }: RunOutputFileNotServable): StudioProtocolError {
  return new StudioProtocolError("run_file_not_served",
    `File ${index} of this run is not served: ${NOT_SERVED_WORDS[reason]}${limitBytes === undefined ? "" : ` (limit ${limitBytes} bytes)`}.`, 404,
    { index, reason, ...(limitBytes === undefined ? {} : { limitBytes }) });
}

// A text type is served as itself only when the bytes do not open like markup; a page named .txt is a download, not a page.
function servedType(file: { readonly mediaType: string; readonly data: Uint8Array }): string {
  if (!FILE_TYPES.has(file.mediaType)) return "application/octet-stream";
  if (file.mediaType.startsWith("text/") && /^[\s\uFEFF]*</.test(Buffer.from(file.data.subarray(0, 512)).toString("utf8"))) return "application/octet-stream";
  return file.mediaType;
}

/** An RFC 5987 value: encodeURIComponent with the characters it leaves bare that a parameter value cannot hold escaped too. */
function percentEncoded(name: string): string {
  return encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * One file of a succeeded run's final output, as an attachment. One 404 answers an unknown, foreign or rolled-back run, a malformed or
 * unknown index, a url entry and a run that has not succeeded, so none of them can be told from another.
 */
async function getRunFile(context: StudioRouteContext): Promise<void> {
  const runId = runIdOf(context);
  let view: StudioRunView;
  try { view = await readRunView(context.state, runId); } catch (error) {
    if (error instanceof StudioProtocolError && error.code === "not_found") throw FILE_NOT_FOUND();
    throw error;
  }
  const raw = context.params.index ?? "";
  if (!FILE_INDEX.test(raw) || view.status !== "succeeded") throw FILE_NOT_FOUND();
  const index = Number(raw);
  const entry = runOutputFileListing(view.output).files.find((file) => file.index === index);
  // A url entry has no stored bytes here; it answers the same 404, and its address is the `url` the run view lists.
  if (entry === undefined || entry.source === "url") throw FILE_NOT_FOUND();
  if (entry.notServable !== undefined) throw notServed(index, entry.notServable);
  const file = runOutputFileBytes(view.output, index);
  if (file === undefined || file.data.byteLength > CHANNEL_FILE_MAX_BYTES) throw FILE_NOT_FOUND();
  // The files-out name, with each lone UTF-16 surrogate as U+FFFD (String#toWellFormed): encodeURIComponent throws on one.
  const name = file.name.replace(/\p{Cs}/gu, "\uFFFD");
  const ascii = name.replace(/[^\x20-\x7E]|["\\]/g, "_");
  // Through the reply every /studio/v1 answer uses: it waits for the mask reload and masks the bytes and headers (http/reply.ts).
  // The 20 MiB cap is on the bytes sent: masking can grow them, so the reply takes the size after masking and answers the
  // listing's too_large refusal when they are over it.
  context.reply.bytes(200, file.data, {
    "content-type": servedType(file),
    "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${percentEncoded(name)}`,
    "x-content-type-options": "nosniff", "cache-control": "no-store"
  }, { maxBytes: CHANNEL_FILE_MAX_BYTES, refusal: () => notServed(index, { reason: "too_large", limitBytes: CHANNEL_FILE_MAX_BYTES }) });
}

export const runsRoutes: readonly StudioRoute[] = [
  { method: "POST", path: "/studio/v1/runs/cancel", group: "api", operationId: "cancelRuns", handle: cancelRuns },
  { method: "POST", path: "/studio/v1/runs", group: "api", operationId: "createRun", handle: startRun("stateless") },
  { method: "POST", path: "/studio/v1/runs/stream", group: "api", operationId: "createRunStream", handle: startRun("stateless", true) },
  { method: "POST", path: "/studio/v1/threads/{threadId}/runs/stream", group: "api", operationId: "createThreadRunStream", handle: startRun("thread", true) },
  { method: "POST", path: "/studio/v1/runs/batch", group: "api", operationId: "createRunBatch", handle: startStudioRunBatch },
  { method: "GET", path: "/studio/v1/runs", group: "api", operationId: "listRuns", handle: (context) => listRuns(context) },
  { method: "GET", path: "/studio/v1/runs/stats", group: "api", operationId: "getRunStats", handle: runStats },
  { method: "GET", path: "/studio/v1/runs/analytics", group: "api", operationId: "getRunAnalytics", handle: runAnalytics },
  { method: "POST", path: "/studio/v1/threads/{threadId}/runs", group: "api", operationId: "createThreadRun", handle: startRun("thread") },
  {
    method: "GET", path: "/studio/v1/threads/{threadId}/runs", group: "api", operationId: "listThreadRuns",
    handle: (context) => listRuns(context, threadIdOf(context))
  },
  {
    method: "GET", path: "/studio/v1/runs/{runId}", group: "api", operationId: "getRun",
    handle: getRun
  },
  { method: "DELETE", path: "/studio/v1/runs/{runId}", group: "api", operationId: "deleteRun", handle: deleteRun },
  { method: "GET", path: "/studio/v1/runs/{runId}/join", group: "api", operationId: "joinRun", handle: joinRun },
  { method: "GET", path: "/studio/v1/runs/{runId}/files/{index}", group: "api", operationId: "getRunFile", emptySegments: ["index"], handle: getRunFile },
  { method: "POST", path: "/studio/v1/runs/{runId}/cancel", group: "api", operationId: "cancelRun", handle: cancelRun }
];

/** Steer a running agent turn; its own table so the runs table above keeps its lines. */
export const runSteerRoutes: readonly StudioRoute[] = [
  { method: "POST", path: "/studio/v1/runs/{runId}/steer", group: "api", operationId: "steerRun", handle: steerRunRoute }
];
