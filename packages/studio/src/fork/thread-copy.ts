// `POST /studio/v1/threads/{threadId}/copy`: one concern. A copy is a new thread with a copy of every run on the
// original under new ids: core's record (saved through the run store, whichever it is), then, in one transaction,
// Studio's run-index row, the event log, the recorded graph, the run link and the lineage. Every place a copied record
// names an original run id or the original thread id (its session) names the copy's instead, and no claim or owner is
// copied, so from then on the two threads are independent: a write to one (a run, a Continue, a rename) leaves every
// record of the other as it was. A copied run says where it came from (`relation: "copy"`); a fork inside the thread
// stays a fork of its copied parent. Each run's local trace is copied too (renamed the same way), so the copy's trace
// drawer shows what the original's did. Refused while a run of the thread executes. Should the transaction fail after
// the records were saved, those copies belong to no thread (GET /studio/v1/runs lists them) and nothing else changed.

import { copiedStartMetadataJson } from "../content-lane/copy-provenance.js";
import { toolReviewFormsForCopy } from "../content-lane/reviewer-notes.js";
import { existsSync, rmSync } from "node:fs";
import { createId, type JsonObject, type JsonValue, type TraceEvent, type WorkflowRunCreate, type WorkflowRunRecord } from "@omega/core";
import {
  parseStudioThreadCopyRequest, publishedRequestMetadata, StudioProtocolError, studioThreadExecuting, type StudioRunLineage
} from "@omega/studio-protocol";
import { bridgeReplayCheckpointId, type BridgeThreadCopyResult } from "@omega/studio-adapter-bridge";
import { parseJsonBody, readBody } from "../http/body.js";
import { studioLineage } from "../lineage/lineage-store.js";
import type { StudioRouteContext } from "../routes/route.js";
import { threadIdOf } from "../routes/threads.js";
import { sqliteTransaction, type SqliteConnection } from "../store/sqlite.js";
import { threadFromState } from "../threads/run-start.js";
import { threadFromRecords } from "../threads/thread-lookup.js";
import { runSummaries } from "../threads/run-views.js";
import { threadView } from "../threads/thread-views.js";
import { readToolWaitingRunIds } from "../calls/tool-waits.js";
import { isOmegaAgentWorkflow } from "../chat/omega-agent-admission.js";
import { BRIDGE_ENTRY_KIND, BridgeThreadConflict, BridgeThreadStore, bridgeDataRoot, forgetBridgeThread, isBridgeWorkflow, threadFileOf, type BridgeThreadCopyApp, type BridgeThreadHistoryApp } from "@omega/studio-adapter-bridge";
import { admitOnThread } from "../threads/thread-admission.js";
import { stampedKeysOf, stampedMetadata, studioThreadStamp } from "../threads/thread-stamp.js";

const CLAIM_KEY = "workflowRunClaim";

export async function copyStudioThread(context: StudioRouteContext): Promise<void> {
  const { req, state } = context;
  // A copy writes its runs' index rows, links and lineage in one SQLite write; with a run store URL they are written in one
  // Postgres transaction (the run store's fork records). A store without them (one assembled by hand) answers one value-free 501
  // instead of reading the empty local file or writing beside it.
  if (state.devStore.runStoreExternal && state.devStore.forkRecords === undefined) throw new StudioProtocolError("storage_unavailable", "thread copy is not yet supported with --run-store-url", 501);
  const raw = await readBody(req, state.maxBodyBytes);
  const request = parseStudioThreadCopyRequest(raw.trim() === "" ? undefined : parseJsonBody(raw));
  const stamp = studioThreadStamp(context); // Refused before admission or any copied record.
  const release = await admitOnThread(state.devStore, threadIdOf(context));
  const rollback: { undo?: () => void } = {};
  try { await copyAdmittedThread(context, request, rollback, stamp); }
  finally {
    // A failure while undoing must not replace the error that made the copy fail (nor skip releasing the thread).
    try { rollback.undo?.(); } catch { /* the original error stays the answer */ } finally { release(); }
  }
}

async function copyAdmittedThread(context: StudioRouteContext, request: ReturnType<typeof parseStudioThreadCopyRequest>, rollback: { undo?: () => void },
  stamp: Readonly<Record<string, string>> | undefined): Promise<void> {
  const { reply, state } = context;
  const external = state.devStore.runStoreExternal;
  const original = external ? await threadFromRecords(state, threadIdOf(context)) : threadFromState(state, threadIdOf(context));
  const allRunIds = await (external ? state.devStore.records.threads : state.devStore.threads).runsOf(original.id);
  // A fork narrows this to the runs on its checkpoint's ancestry, after the checks that look at the whole thread.
  let runIds: readonly string[] = allRunIds;
  let omegaAgentRun = false;
  for (const id of runIds) {
    const row = await state.devStore.runStore.index.get(id);
    if (row !== undefined && isOmegaAgentWorkflow(row.workflow)) { omegaAgentRun = true; break; }
  }
  if (omegaAgentRun || (original.entryId !== null && state.entries.get(original.entryId)?.kind === "omega-agent")) {
    throw new StudioProtocolError("checkpoint_not_forkable", "Omega Agents sessions are append-only; start a new thread instead", 409,
      { threadId: original.id });
  }
  let bridgeRun = false;
  for (const id of runIds) { const row = await state.devStore.runStore.index.get(id); if (row !== undefined && isBridgeWorkflow(row.workflow)) { bridgeRun = true; break; } }
  const bridge = bridgeRun ||
    (original.entryId !== null && state.entries.get(original.entryId)?.kind === BRIDGE_ENTRY_KIND);
  const app = (original.entryId !== null && state.entries.get(original.entryId)?.kind === BRIDGE_ENTRY_KIND
    ? state.executions.get(original.entryId)?.fixture.app : undefined) as unknown as BridgeThreadCopyApp | undefined;
  if (bridge && runIds.length > 0 && app?.copyBridgeThread === undefined) throw notForkable(original.id);
  const unstable = ["starting", "running", "queued", "waiting", "paused", "interrupted"];
  // The index statuses are read before the summaries (reading the summaries refreshes the index).
  const indexed = new Map<string, string>();
  if (bridge) for (const id of runIds) indexed.set(id, (await state.devStore.runStore.index.get(id))?.status ?? "");
  const summaries = await runSummaries(state);
  const waits = await readToolWaitingRunIds(state.controls?.interrupts);
  const runs = threadView(original, runIds, summaries, waits).runs;
  // A run that waits at the graph's own interrupt() is settled in the child's checkpointer: the copy keeps the interrupt, as LangGraph's
  // thread copy does. Any other unfinished run (executing, queued, paused, cut off) still holds the thread.
  const atInterrupt = new Set(runs.filter(run => run.status === "waiting" && run.nativeInterrupt === true && !run.toolCallWaiting).map(run => run.id));
  const holds = (id: string, status: string) => unstable.includes(status) && !atInterrupt.has(id);
  const unsettled = [...indexed].some(([id, status]) => holds(id, status));
  if (unsettled || studioThreadExecuting(runs) || (bridge && (runs.length !== runIds.length || runs.some(run => run.toolCallWaiting || holds(run.id, run.status))))) {
    throw new StudioProtocolError("thread_busy", `Thread ${original.id} has a run executing; wait for it or stop it before copying the thread`, 409,
      { threadId: original.id });
  }
  let fork: ThreadFork | undefined;
  if (request.checkpointId !== undefined) {
    if (!bridge) throw new StudioProtocolError("checkpoint_not_forkable", "Only a bridge agent's thread can be copied at a checkpoint", 409, { threadId: original.id });
    if (external) throw new StudioProtocolError("storage_unavailable", "thread fork is not yet supported with --run-store-url", 501);
    fork = await planThreadFork(state, original, allRunIds, request.checkpointId);
    runIds = fork.runIds;
  }
  const threadId = createId("thread");
  if (bridge) {
    const dataRoot = bridgeDataRoot(state.project.root, process.env), entryId = original.entryId!;
    // A thread with no runs may still hold native state, so ask the child before treating it as empty. "unknown" means the
    // entry cannot replay history: only its copy answer tells whether native state exists.
    const known = runIds.length > 0 ? "native" : await emptyBridgeNativeState(app as unknown as BridgeThreadHistoryApp | undefined, original.id);
    let nativeState = known === "native" || (known === "unknown" && app?.copyBridgeThread !== undefined);
    if (nativeState) {
      // A fork asks the child for the checkpoint's ancestry only and never falls back to a whole copy (or to a mirror-only one).
      if (fork === undefined ? app?.copyBridgeThread === undefined : app?.forkBridgeThread === undefined) throw notForkable(original.id);
      const result = await (fork === undefined ? app!.copyBridgeThread!(original.id, threadId) : app!.forkBridgeThread!(original.id, threadId, fork.nativeId))
        .catch((): BridgeThreadCopyResult => ({ status: "ambiguous" }));
      // "unsupported" (no native copy) and "source_empty" (the child holds nothing for this thread) both leave a mirror-only copy,
      // and only when history could not say: with known native checkpoints neither is a copy, so the request is refused below.
      if (fork === undefined && known === "unknown" && (result.status === "unsupported" || result.status === "source_empty")) nativeState = false;
      else {
        if (result.status === "copied" || result.status === "ambiguous") rollback.undo = () => forgetBridgeThread(dataRoot, entryId, threadId);
        if (result.status !== "copied" || result.threadId !== threadId) throw fork === undefined ? new StudioProtocolError(
          result.status === "busy" ? "thread_busy" : "checkpoint_not_forkable", "This agent's threads are append-only unless native copy is available and idle; the copy was not published", 409)
          : forkRefusal(result, original.id, request.checkpointId!);
      }
    }
    // Mirror-only means no native copy happened. A source mirror that says it holds native state (its runs may have been pruned,
    // so history, runs and the copy answer all came from the entry's capabilities, not the thread) must not lose that state.
    if (!nativeState && known !== "empty" && new BridgeThreadStore(dataRoot, entryId).read(original.id)?.state === "native") throw notForkable(original.id);
    try { new BridgeThreadStore(dataRoot, entryId).copy(original.id, threadId); }
    catch (error) {
      if (error instanceof BridgeThreadConflict && error.code === "target_exists") delete rollback.undo;
      throw new StudioProtocolError("thread_busy", "The bridge thread mirror could not be copied; the copy was not published", 409);
    }
    // With no native copy, only a mirror this request wrote (a source mirror existed) is removed on a later failure. The target
    // never had a native thread, so no deletion marker or native cleanup obligation is recorded for it.
    if (!nativeState) {
      const mirror = threadFileOf(dataRoot, entryId, threadId);
      if (existsSync(mirror)) rollback.undo = () => rmSync(mirror, { force: true });
    }
  }
  const ids = new Map<string, string>([[original.id, threadId], ...runIds.map((id) => [id, createId("workflow_run")] as [string, string])]);
  const at = new Date().toISOString();
  if (external) {
    // One Postgres transaction writes the thread, every run's index row, events, graph, link and lineage, and core's records
    // (they are in the same database): all of the copy, or none of it.
    const copiedRuns = [];
    for (const runId of runIds) {
      const record = await state.devStore.runs.get(runId);
      const forms = await toolReviewFormsForCopy(state, runId);
      copiedRuns.push({ from: runId, to: ids.get(runId)!, ...(record === undefined ? {} : { core: copiedRecord(record, ids, fork) }),
        ...(forms.length === 0 ? {} : { toolReviewForms: forms }) });
      if (bridge) await state.calls.trace.copy(runId, ids.get(runId)!, (event) => renamed(event as unknown as JsonValue, ids) as unknown as TraceEvent);
    }
    await state.devStore.forkRecords!.copyThread({
      thread: {
        id: threadId, entryId: original.entryId, name: request.name ?? `${original.name} (copy)`,
        metadata: stampedMetadata(original.metadata, stamp, stampedKeysOf(original.metadata)), createdAt: at, updatedAt: at, model: original.model ?? null
      },
      originalThreadId: original.id, runs: copiedRuns, ...(fork === undefined ? {} : { fork: { runId: fork.headRunId, checkpointId: fork.checkpointId } }), entryId: original.entryId, at,
      rewrite: (json) => JSON.stringify(renamed(JSON.parse(json) as JsonValue, ids)),
      rewriteMetadata: (metadata) => { const published = publishedRequestMetadata(metadata); return published === undefined ? undefined : renamed(published, ids) as JsonObject; },
      lineageOf: (runId, from) => copiedLineage(runId, from, ids, at, fork)
    });
    return finishCopy(context, threadId, runIds, bridge, ids, rollback, waits);
  }
  const lineage = studioLineage(state.devStore);
  const lineages = lineage.all();
  const formsOf = new Map<string, readonly string[]>();
  for (const runId of runIds) {
    const record = await state.devStore.runs.get(runId);
    if (record !== undefined) await state.devStore.runs.save(copiedRecord(record, ids, fork));
    const forms = await toolReviewFormsForCopy(state, runId);
    if (forms.length > 0) formsOf.set(runId, forms);
    if (bridge) await state.calls.trace.copy(runId, ids.get(runId)!, (event) => renamed(event as unknown as JsonValue, ids) as unknown as TraceEvent);
  }
  const db = state.devStore.sqlite;
  sqliteTransaction(db, () => {
    state.devStore.threads.create({
      id: threadId, entryId: original.entryId, name: request.name ?? `${original.name} (copy)`,
      metadata: stampedMetadata(original.metadata, stamp, stampedKeysOf(original.metadata)), createdAt: at, updatedAt: at,
      model: original.model ?? null
    });
    const indexed = new Set(runIds.filter((runId) => copyRun(db, runId, ids, fork, formsOf.get(runId))));
    for (const runId of runIds) {
      const link = state.devStore.threads.linkOf(runId);
      state.devStore.threads.link({ runId: ids.get(runId)!, threadId, entryId: link?.entryId ?? original.entryId, createdAt: link?.createdAt ?? at });
      // A lineage row hangs off the run's index row; a run Studio never indexed keeps none.
      if (indexed.has(runId)) lineage.record(ids.get(runId)!, copiedLineage(runId, lineages.get(runId), ids, at, fork));
    }
  });
  return finishCopy(context, threadId, runIds, bridge, ids, rollback, waits);
}

/** After the copy committed: the local traces of a non-bridge copy, then the answer, read back from wherever the thread was written. */
async function finishCopy(
  context: StudioRouteContext, threadId: string, runIds: readonly string[], bridge: boolean, ids: ReadonlyMap<string, string>,
  rollback: { undo?: () => void }, waits: ReadonlySet<string>
): Promise<void> {
  const { reply, state } = context;
  delete rollback.undo; // Publication committed: later trace/read/reply failures never forget the target.
  for (const runId of bridge ? [] : runIds) {
    await state.calls.trace.copy(runId, ids.get(runId)!, (event) => renamed(event as unknown as JsonValue, ids) as unknown as TraceEvent);
  }
  const threads = state.devStore.runStoreExternal ? state.devStore.records.threads : state.devStore.threads;
  const copied = (await threads.get(threadId))!;
  reply.json(201, threadView(copied, await threads.runsOf(threadId), await runSummaries(state), waits, await state.devStore.lineageRecords.all()),
    { location: `/studio/v1/threads/${encodeURIComponent(threadId)}` });
}

function notForkable(threadId: string): StudioProtocolError {
  return new StudioProtocolError("checkpoint_not_forkable", "This agent's threads are append-only: its thread state lives with its own process. Start a new thread instead", 409,
    { threadId });
}

/**
 * What a thread with no Studio run holds natively: "native" (checkpoints), "empty" (history read, no checkpoints), "none" (no history
 * reader), or
 * "unknown" (history cannot be read, but the entry may still copy natively). Busy and unreadable answers refuse the copy.
 */
async function emptyBridgeNativeState(app: BridgeThreadHistoryApp | undefined, threadId: string): Promise<"native" | "empty" | "none" | "unknown"> {
  // No history reader: the entry cannot describe its native state, so a mirror that says "native" still refuses a mirror-only copy.
  // An app that copies natively but cannot read history is treated the same way (it holds no replayable native state to ask about).
  if (app?.readBridgeHistory === undefined) return "none";
  const history = await app.readBridgeHistory(threadId, 1).catch(() => ({ status: "failed" as const }));
  if (history.status === "busy") throw new StudioProtocolError("thread_busy", `Thread ${threadId} is busy; wait for it before copying the thread`, 409, { threadId });
  if (history.status === "ok") return history.checkpoints.length > 0 ? "native" : "empty";
  if (history.status === "unsupported") return "unknown";
  throw notForkable(threadId);
}

/** A fork's plan: the native checkpoint to ask the child for, and the runs its ancestry keeps (oldest first, the checkpoint's own run last). */
interface ThreadFork { readonly checkpointId: string; readonly nativeId: string; readonly headRunId: string; readonly runIds: readonly string[] }

/**
 * The runs a fork keeps. The checkpoint must belong to one of this thread's own runs and map to a native ROOT checkpoint of this
 * thread (never another thread's, another namespace's, or an id Studio does not hold): otherwise nothing is written anywhere.
 * Kept: that run, the runs it descends from through fork/replay lineage, and every earlier plain turn or copied run. A run
 * that forked off to another branch is not on the checkpoint's ancestry, and nor is any later run.
 */
async function planThreadFork(state: StudioRouteContext["state"], original: { readonly id: string; readonly entryId: string | null }, runIds: readonly string[],
  checkpointId: string): Promise<ThreadFork> {
  const unknown = () => new StudioProtocolError("checkpoint_not_found", "The thread has no such checkpoint", 422, { checkpointId });
  let headRunId: string | undefined, nativeId: string | undefined;
  for (const runId of runIds) {
    const row = await state.devStore.runStore.index.get(runId);
    const checkpoint = row?.checkpoints.find((item) => item.id === checkpointId);
    if (checkpoint === undefined) continue;
    nativeId = original.entryId === null ? undefined : bridgeReplayCheckpointId(checkpoint, original.entryId, original.id);
    headRunId = runId;
    break;
  }
  if (headRunId === undefined || nativeId === undefined) throw unknown();
  const lineages = await state.devStore.lineageRecords.all();
  const chain = new Set<string>();
  for (let id: string | undefined = headRunId; id !== undefined && !chain.has(id); id = lineages.get(id)?.parentRunId) chain.add(id);
  const kept = runIds.slice(0, runIds.indexOf(headRunId) + 1).filter((id) => {
    const relation = lineages.get(id)?.relation;
    return chain.has(id) || (relation !== "fork" && relation !== "replay");
  });
  return { checkpointId, nativeId, headRunId, runIds: kept };
}

/** The child's typed refusal of a fork, as Studio answers it. None of these wrote a thread. */
function forkRefusal(result: BridgeThreadCopyResult, threadId: string, checkpointId: string): StudioProtocolError {
  switch (result.status) {
    case "checkpoint_not_found": return new StudioProtocolError("checkpoint_not_found", "The thread has no such checkpoint", 422, { checkpointId });
    case "busy": return new StudioProtocolError("thread_busy", `Thread ${threadId} is busy; wait for it before copying the thread`, 409, { threadId });
    case "subgraph_unsupported": return new StudioProtocolError("checkpoint_not_forkable", "A thread with subgraph checkpoints cannot be copied at a checkpoint", 409, { threadId });
    case "markers_unsupported": return new StudioProtocolError("checkpoint_not_forkable", "A thread with pause markers cannot be copied at a checkpoint", 409, { threadId });
    default: return new StudioProtocolError("checkpoint_not_forkable", "This agent cannot copy a thread at a checkpoint; the copy was not published", 409, { threadId });
  }
}

/** A copied run keeps its place in the thread's tree: a fork of a copied run stays a fork of the copy; others say "copy". */
function copiedLineage(runId: string, from: StudioRunLineage | undefined, ids: ReadonlyMap<string, string>, at: string, fork?: ThreadFork): StudioRunLineage {
  if (from !== undefined && ids.has(from.parentRunId)) {
    return { ...from, parentRunId: ids.get(from.parentRunId)!, rootRunId: ids.get(from.rootRunId) ?? ids.get(from.parentRunId)!, createdAt: at };
  }
  return {
    relation: "copy", parentRunId: runId, parentCheckpointId: fork?.headRunId === runId ? fork.checkpointId : null, parentStep: null, rootRunId: from?.rootRunId ?? runId, editedNodeIds: [],
    inheritedNodeIds: [], reason: null, createdAt: at
  };
}

// One run's rows under its new id, every original run or thread id inside them replaced, no claim and no owner. True when
// the run has a Studio index row (and so a copy of it).
function copyRun(db: SqliteConnection, runId: string, ids: ReadonlyMap<string, string>, fork?: ThreadFork, toolReviewForms?: readonly string[]): boolean {
  const id = ids.get(runId)!;
  const rewrite = (text: unknown) => JSON.stringify(renamed(JSON.parse(String(text)) as JsonValue, ids));
  // Both rows share this table: an existing projection column needs no destination migration.
  const columns = db.prepare("PRAGMA table_info(studio_runs)").all().map((column) => (Object.hasOwn(column, "name") ? String(column.name) : ""));
  const metadataColumn = ["published_metadata_json", "start_metadata_json"].filter((name) => columns.includes(name)).map((name) => `, ${name}`).join("");
  // A fork's last run ends at the chosen checkpoint: the later ones were never part of the forked thread's native history.
  let shortened = false;
  const cut = (text: unknown) => {
    const checkpoints = JSON.parse(String(text)) as JsonValue;
    const at = fork?.headRunId !== runId || !Array.isArray(checkpoints) ? -1 : checkpoints.findIndex((item) => item !== null && typeof item === "object" && !Array.isArray(item) && item.id === fork.checkpointId);
    shortened = at >= 0 && Array.isArray(checkpoints) && at < checkpoints.length - 1;
    return at < 0 || !Array.isArray(checkpoints) ? text : JSON.stringify(checkpoints.slice(0, at + 1));
  };
  const row = db.prepare(`SELECT input_json, steps_json, checkpoints_json${metadataColumn} FROM studio_runs WHERE id = ?`).get(runId);
  if (row !== undefined) {
    const metadata = Object.hasOwn(row, "published_metadata_json") && typeof row.published_metadata_json === "string"
      ? publishedRequestMetadata(JSON.parse(row.published_metadata_json) as JsonObject) : undefined;
    db.prepare(`INSERT INTO studio_runs (id, workflow_id, status, owner_pid, owner_server, owner_attempt, attempt, execution_id, trace_id, created_at,
      started_at, updated_at, interrupted_at, last_checkpoint_id, core_claim_id, workflow_json, input_json, breakpoints_json, steps_json, checkpoints_json)
      SELECT ?, workflow_id, status, NULL, NULL, NULL, attempt, execution_id, trace_id, created_at, started_at, updated_at, interrupted_at,
      last_checkpoint_id, NULL, workflow_json, ?, breakpoints_json, ?, ? FROM studio_runs WHERE id = ?`)
      .run(id, rewrite(row.input_json), rewrite(row.steps_json), rewrite(cut(row.checkpoints_json)), runId);
    // A fork's last run that lost later checkpoints is a run paused at the chosen one: Continue resumes from it, never from a checkpoint
    // the forked thread does not hold.
    if (shortened && fork !== undefined) {
      db.prepare("UPDATE studio_runs SET status = 'interrupted', interrupted_at = ?, last_checkpoint_id = ? WHERE id = ?").run(new Date().toISOString(), fork.checkpointId, id);
    }
    // History copies preserve the published projection, unlike execution forks/replays; input is not a fallback.
    // Ids inside it are renamed like every other copied column (and copiedRecord): the copy names its own thread.
    if (metadata !== undefined) db.prepare("UPDATE studio_runs SET published_metadata_json = ? WHERE id = ?").run(JSON.stringify(renamed(metadata, ids)), id);
    // The start metadata is the record thread history reads: a copy keeps it, so a resume's keys stay off earlier checkpoints.
    const start = Object.hasOwn(row, "start_metadata_json") && typeof row.start_metadata_json === "string" ? row.start_metadata_json : undefined;
    const startMetadata = copiedStartMetadataJson(start, String(row.input_json), rewrite, toolReviewForms);
    if (startMetadata !== null) db.prepare("UPDATE studio_runs SET start_metadata_json = ? WHERE id = ?").run(startMetadata, id);
    db.prepare(`INSERT INTO studio_run_graphs (run_id, entry_id, generation, fingerprint, nodes_json, recorded_at)
      SELECT ?, entry_id, generation, fingerprint, nodes_json, recorded_at FROM studio_run_graphs WHERE run_id = ?`).run(id, runId);
    // Keep only the seed's provenance, not the original run's scheduling or delivery policy.
    db.prepare(`INSERT INTO studio_run_policies (run_id, policy_json, created_at)
      SELECT ?, json_object('runId', ?, 'createdAt', created_at, 'threadStateSeeded', json('true')), created_at
      FROM studio_run_policies WHERE run_id = ? AND json_type(policy_json, '$.threadStateSeeded') = 'true'`).run(id, id, runId);
  }
  for (const event of db.prepare("SELECT seq, kind, event_json FROM studio_run_events WHERE run_id = ? ORDER BY seq").all(runId)) {
    db.prepare("INSERT INTO studio_run_events (run_id, seq, kind, event_json) VALUES (?, ?, ?, ?)")
      .run(id, Number(event.seq), String(event.kind), rewrite(event.event_json));
  }
  return row !== undefined;
}

/** Core's record of a copied run: every original id renamed, without the claim a Continue may hold on the original. */
function copiedRecord(record: WorkflowRunRecord, ids: ReadonlyMap<string, string>, fork?: ThreadFork): WorkflowRunCreate {
  const renamedRecord = renamed(JSON.parse(JSON.stringify(record)) as JsonValue, ids) as unknown as WorkflowRunRecord;
  // A fork's last run ends at the chosen checkpoint (the run view reads its checkpoints from here).
  const at = fork?.headRunId === record.id ? record.run.checkpoints.findIndex((item) => item.id === fork.checkpointId) : -1;
  // When that drops later checkpoints the run is paused at the chosen one ("waiting" is core's status for a run that can be continued).
  const copy = at < 0 ? renamedRecord : {
    ...renamedRecord,
    run: { ...renamedRecord.run, checkpoints: renamedRecord.run.checkpoints.slice(0, at + 1), ...(at < renamedRecord.run.checkpoints.length - 1 ? { status: "waiting" as const } : {}) }
  };
  const { [CLAIM_KEY]: _claim, ...metadata } = copy.metadata ?? {};
  return {
    workflow: copy.workflow, input: copy.input, run: copy.run, streamEvents: copy.streamEvents, createdAt: copy.createdAt,
    ...(Object.keys(metadata).length > 0 ? { metadata } : {})
  };
}

/** The value with every string that is exactly an original id replaced by its copy's. */
function renamed(value: JsonValue, ids: ReadonlyMap<string, string>): JsonValue {
  if (typeof value === "string") return ids.get(value) ?? value;
  if (Array.isArray(value)) return value.map((item) => renamed(item, ids));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, renamed(item, ids)]));
  return value;
}
