// `/studio/v1/threads`: create, list (search, filter, sort, page), read, rename and delete threads. A
// thread's status (the one every view shows), runs, last run and recency are derived from its runs and their tool
// calls waiting for a person on every read. Creating one honours `Idempotency-Key`. Deleting one deletes its runs
// with it, and is refused while one of them executes (a run waiting on a tool call too: its attempt is live).

import { revokeThreadShares } from "../shares/share-store.js";
import { createId, type JsonValue, type WorkflowRunRecord } from "@omega/core";
import {
  isJsonObject, parseStudioThreadCount, parseStudioThreadCreate, parseStudioThreadQuery, parseStudioThreadUpdate, parseStudioThreadPrune, STUDIO_RECEIPT_HEADER, StudioProtocolError, studioPresetRunOf, studioThreadExecuting, type StudioThreadDeleted,
  type JsonObject, type StudioThread, type StudioThreadCount, type StudioThreadList, type StudioThreadSelectedList, type StudioThreadPruneResult, type StudioThreadQuery,
  type StudioReceipt, type StudioThreadPruned
} from "@omega/studio-protocol";
import { readToolWaitingRunIds } from "../calls/tool-waits.js";
import { isOmegaAgentWorkflow } from "../chat/omega-agent-admission.js";
import { tombstoneOmegaAgentThread, tombstoneOmegaAgentThreadOnSeam } from "../chat/omega-agent-sessions.js";
import { BRIDGE_ENTRY_KIND, BridgeThreadConflict, BridgeThreadStore, bridgeDataRoot, forgetBridgeThread, isBridgeWorkflow, type BridgeThreadCopyApp } from "@omega/studio-adapter-bridge";
import { recordDeletedThreadId, threadIdUnavailable } from "../threads/deleted-thread-ids.js";
import { admitOnThread } from "../threads/thread-admission.js";
import { sqliteTransaction } from "../store/sqlite.js";
import { decodePathSegment, parseJsonBody, readBody } from "../http/body.js";
import { studioReceiptActor } from "../receipts/receipt-actor.js";
import type { StudioReceiptDraft } from "../receipts/receipt-log.js";
import { idempotencyFingerprint, idempotencyKeyOf } from "../threads/idempotency.js";
import { threadFromState } from "../threads/run-start.js";
import { threadFromRecords } from "../threads/thread-lookup.js";
import { protectedUpdate, stampedMetadata, studioThreadScope, studioThreadStamp, threadScopeCovers } from "../threads/thread-stamp.js";
import { assertStudioModel } from "../threads/run-model.js";
import { readRunView, runSummaries } from "../threads/run-views.js";
import { filterNamesServerOwnedKey } from "../threads/server-owned-metadata.js";
import { threadHead } from "../threads/thread-head.js";
import { effectiveThreadUpdatedAt, queryThreads, selectThreadFields, threadView } from "../threads/thread-views.js";
import { withSelectedState } from "../threads/thread-select-state.js";
import { queryThreadValues, withExtracted } from "../threads/thread-values.js";
import { studioRunSummarySync } from "../runs/run-view.js";
import type { ThreadDeleteFacts } from "../runs/postgres-run-delete.js";
import { sqliteRunCore } from "../runs/sqlite-run-store.js";
import { existingStudioScheduler } from "../runs/schedule.js";
import { rollbackOwed } from "../runs/owed-rollback.js";
import type { StudioRoute, StudioRouteContext, StudioServerState } from "./route.js";

export const threadIdOf = (context: StudioRouteContext) => decodePathSegment(context.params.threadId ?? "", "thread id");

async function threadOf(context: StudioRouteContext, threadId: string) {
  return threadOfState(context.state, threadId, () => context.req.aborted || context.res.destroyed);
}

export async function threadOfState(state: StudioServerState, threadId: string, isAborted: () => boolean = () => false) {
  const row = await threadFromRecords(state, threadId);
  const summaries = await runSummaries(state, isAborted);
  return threadView(row, await state.devStore.records.threads.runsOf(row.id), summaries, await readToolWaitingRunIds(state.controls?.interrupts),
    await state.devStore.lineageRecords.all());
}

async function createThread(context: StudioRouteContext): Promise<void> {
  const { req, reply, state, url } = context;
  const body = parseJsonBody(await readBody(req, state.maxBodyBytes)) as JsonValue;
  const request = parseStudioThreadCreate(body);
  const stamp = studioThreadStamp(context);
  const scope = studioThreadScope(context);
  // Collection-create permission and a write stamp cannot authorize an existing view. Fail closed if the front supplies no read scope.
  const visible = (metadata: Parameters<typeof threadScopeCovers>[0]) => threadScopeCovers(metadata, scope)
    && !(state.identity.mode === "serve" && state.identity.authHandlers && scope === undefined);
  const { threads, idempotency } = state.devStore.records;
  // The deleted thread ids are in the run store; a deleted Omega Agents session's id stays in the local file.
  const revoked = async (id: string) => await threads.deletedId(id) || threadIdUnavailable(state.devStore.sqlite, id);
  const key = idempotencyKeyOf(req.headers);
  const conflict = async (threadId: string, replay = false): Promise<never> => {
    if (key !== undefined && !replay) await idempotency.abandon(key);
    throw new StudioProtocolError("thread_exists", "The thread id is unavailable", 409, { threadId });
  };
  if (key !== undefined) {
    // A stamped create binds its key to the stamp too, so another principal reusing it gets a conflict, not this thread.
    const begun = await idempotency.begin(key, idempotencyFingerprint("POST", url.pathname, stamp === undefined ? body : { body, stamp: { ...stamp } }));
    if (begun.kind === "replay") {
      if (Object.hasOwn(request, "threadId") && (await revoked(begun.resourceId) || !visible((await threads.get(begun.resourceId))?.metadata))) return conflict(begun.resourceId, true);
      context.res.setHeader("idempotent-replayed", "true");
      reply.json(begun.status ?? 201, await threadOf(context, begun.resourceId));
      return;
    }
  }
  const at = new Date().toISOString();
  const id = Object.hasOwn(request, "threadId") ? request.threadId! : createId("thread");
  // A caller-chosen id waits for a run creating that thread (ifNotExists) to store it or give up, so neither overwrites.
  const release = Object.hasOwn(request, "threadId") ? await admitOnThread(state.devStore, id) : undefined;
  try {
    if (await revoked(id)) return conflict(id);
    const existing = await threads.get(id);
    if (existing !== undefined) {
      if (!Object.hasOwn(request, "ifExists") || request.ifExists !== "do_nothing" || !visible(existing.metadata)) return conflict(id);
      if (key !== undefined) { await idempotency.attach(key, "thread", id); await idempotency.complete(key, 200); }
      release?.(); // The view is a read: never hold admission while building it.
      reply.json(200, await threadOf(context, id));
      return;
    }
    if (request.entryId !== undefined && !state.entries.has(request.entryId)) {
      throw new StudioProtocolError("entry_not_found", `No entry has the id ${JSON.stringify(request.entryId)}`, 404, { entryId: request.entryId });
    }
    assertStudioModel(state, request.entryId ?? state.defaultEntryId, request.model);
    await threads.create({
      ...(request.ttl === undefined ? {} : { ttl: request.ttl }),
      id, entryId: request.entryId ?? null, name: request.name ?? id, metadata: stampedMetadata(request.metadata ?? {}, stamp), model: request.model ?? null, createdAt: at, updatedAt: at
    });
  } catch (error) {
    if (key !== undefined) await idempotency.abandon(key);
    throw error;
  } finally { release?.(); }
  if (key !== undefined) { await idempotency.attach(key, "thread", id); await idempotency.complete(key, 201); }
  reply.json(201, await threadOf(context, id), { location: `/studio/v1/threads/${encodeURIComponent(id)}` });
}

/** Whether any run linked to the thread recorded this preset id in its input metadata. */
function threadUsedPreset(state: StudioServerState, threadId: string, presetId: string): boolean {
  return state.devStore.threads.runsOf(threadId).some((runId) => studioPresetRunOf(state.devStore.index.get(runId)?.input.metadata)?.id === presetId);
}

/** The ids of every thread inside the scope that has a run which used the preset. */
export function presetThreadIds(state: StudioServerState, scope: Readonly<Record<string, string>> | undefined, presetId: string): string[] {
  return state.devStore.threads.list().filter((row) => threadScopeCovers(row.metadata, scope) && threadUsedPreset(state, row.id, presetId)).map((row) => row.id);
}

/** The threads listThreads pages for a query. An authorization scope overrides the caller's own metadata query for its keys. */
async function matchingThreads(context: StudioRouteContext, scope: Readonly<Record<string, string>> | undefined, parsed: StudioThreadQuery) {
  const { state } = context;
  // A filter naming a server-owned key matches nothing and reads nothing; the authorization scope is not the caller's filter.
  if (filterNamesServerOwnedKey(parsed.metadata)) return { query: parsed, total: 0, page: [] as StudioThread[], values: new Map<string, JsonObject>() };
  const query = scope === undefined ? parsed : { ...parsed, metadata: { ...(parsed.metadata ?? {}), ...scope } };
  const summaries = await runSummaries(state, () => context.req.aborted || context.res.destroyed);
  const waits = await readToolWaitingRunIds(state.controls?.interrupts);
  const lineage = await state.devStore.lineageRecords.all();
  const { threads } = state.devStore.records;
  const views = await Promise.all((await threads.list()).map(async (row) => threadView(row, await threads.runsOf(row.id), summaries, waits, lineage)));
  // A scope matches only keys the server stamped, so a caller-set value cannot plant a thread in someone else's list.
  // `ids` only narrows that scoped set: naming another principal's thread finds nothing, exactly like an unknown id.
  // `preset` narrows that scoped set further, by the preset id each run recorded (the preset itself need not exist).
  const scoped = views.filter((view) => threadScopeCovers(view.metadata, scope)
    && (query.preset === undefined || threadUsedPreset(state, view.id, query.preset)));
  // `values` narrows it further after every other filter, reading only the scoped candidates' state.
  if (query.values !== undefined) return { query, ...await queryThreadValues(state, scoped, query) };
  return { query, ...queryThreads(scoped, query), values: new Map() };
}

async function listThreads(context: StudioRouteContext): Promise<void> {
  const scope = studioThreadScope(context), parsed = parseStudioThreadQuery(context.url.searchParams);
  const { query, total, page: matched, values } = await matchingThreads(context, scope, parsed);
  // `extract` reads the page's threads only, and only when `select` keeps `extracted`; `select` then applies to the threads with it.
  const keepsExtracted = query.select === undefined || query.select.includes("extracted");
  const page = keepsExtracted ? await withExtracted(context.state, matched, query, values) : [...matched];
  // `values` and `interrupts` are read for the page only, and only when `select` names them.
  const shown = query.select === undefined ? page : await withSelectedState(context.state, page, query.select, scope);
  const list: StudioThreadList | StudioThreadSelectedList = { threads: query.select === undefined ? page : shown.map((thread) => selectThreadFields(thread, query.select)), total, nextOffset: query.offset + page.length < total ? query.offset + page.length : null };
  context.reply.json(200, list);
}

async function countThreads(context: StudioRouteContext): Promise<void> {
  const scope = studioThreadScope(context);
  const filter = parseStudioThreadCount(parseJsonBody(await readBody(context.req, context.state.maxBodyBytes)));
  const { total } = await matchingThreads(context, scope, { ...filter, sort: "updatedAt", order: "desc", limit: 0, offset: 0 });
  context.reply.json(200, { count: total } satisfies StudioThreadCount);
}

async function updateThread(context: StudioRouteContext): Promise<void> {
  const { req, reply, state } = context;
  const threadId = threadIdOf(context);
  const update = parseStudioThreadUpdate(parseJsonBody(await readBody(req, state.maxBodyBytes)));
  const release = await admitOnThread(state.devStore, threadId);
  try {
    const stored = await threadFromRecords(state, threadId);
    assertStudioModel(state, stored.entryId ?? state.defaultEntryId, update.model);
    // Metadata replaces wholesale, or with `merge` is merged into the stored metadata inside the store write; stamped keys
    // and their list always survive either. Through the records seam: on a run store URL the Postgres row is merged the same way.
    const { merge, metadata, ...rest } = update;
    const change = metadata === undefined ? rest
      : merge === true ? { ...rest, mergeMetadata: (current: JsonObject) => protectedUpdate(current, { ...current, ...metadata }) }
        : { ...rest, metadata: protectedUpdate(stored.metadata, metadata) };
    await state.devStore.records.threads.update(threadId, change, new Date().toISOString());
  } finally { release(); }
  // The response view is a read: build it after releasing admission, so a slow or abandoned
  // listing never holds a same-thread DELETE (lens #3035). A deletion that wins here answers 404.
  reply.json(200, await threadOf(context, threadId));
}

async function deleteThread(context: StudioRouteContext): Promise<void> {
  const { reply, state } = context;
  const threadId = threadIdOf(context);
  let expireBefore: number | undefined;
  if (state.identity.mode === "serve") {
    const raw = Object.hasOwn(context.req, "rawHeaders") ? context.req.rawHeaders : [], cutoffs: string[] = [];
    for (let index = 0; index < raw.length; index += 2) if (raw[index]!.toLowerCase() === "x-omega-expire-before") cutoffs.push(raw[index + 1]!);
    if (cutoffs.length > 0) {
      const value = cutoffs[0]!, parsed = Date.parse(value);
      if (cutoffs.length !== 1 || !Number.isFinite(parsed) || new Date(parsed).toISOString() !== value)
        throw new StudioProtocolError("invalid_request", "Invalid thread expiry cutoff; nothing was deleted", 403);
      expireBefore = parsed;
    }
  }
  const terminalOnly = expireBefore !== undefined || context.req.headers["x-omega-cron-cleanup"] === "terminal";
  const erase = context.url.searchParams.getAll("eraseTranscript");
  if (erase.length > 1 || (erase.length === 1 && erase[0] !== "true")) {
    throw new StudioProtocolError("invalid_request", "eraseTranscript takes only true. Nothing was deleted.", 400, { field: "eraseTranscript" });
  }
  if (erase.length === 1 && terminalOnly) {
    throw new StudioProtocolError("invalid_request", "eraseTranscript isn't accepted with automatic cleanup. Nothing was deleted.", 400, { field: "eraseTranscript" });
  }
  reply.json(200, await removeThread(state, threadId, terminalOnly, expireBefore, undefined, undefined, erase.length === 1));
}

/** Prune's age check failed: the thread was updated at or after the cutoff. Never leaves this module. */
class ThreadChanged extends Error {}

/**
 * Whether a run of the thread executes, waits to start or waits at an Omega Agents approval: delete and prune leave it alone.
 * Synchronous, so it can run inside a SQLite write transaction.
 */
function threadBusy(state: StudioServerState, thread: Awaited<ReturnType<typeof threadOfState>>, runIds: readonly string[]): boolean {
  const linked = new Set(runIds);
  // sync: check() runs inside the deletion's sqliteTransaction (terminalOnly); no awaits under that write lock.
  const core = sqliteRunCore(state.devStore.runStore.index, state.devStore.runStore.events).index;
  const waitingApproval = core.list().some((row) => row.status === "waiting" && isOmegaAgentWorkflow(row.workflow) &&
    (linked.has(row.id) || (Object.hasOwn(row.input, "sessionId") && row.input.sessionId === thread.id)));
  // A terminal/waiting checkpoint can precede the final durable save. Registry-active executions stay
  // busy through that save, even after continuation admission has released for multitask decisions.
  // sync: runs/multitask.ts busyRunsOf, on the SQLite core (it is async; check() cannot await).
  const busy = state.devStore.threads.runsOf(thread.id).filter((runId) => {
    if (state.reads.registry.active.has(runId) || existingStudioScheduler(state)?.isCancelling(runId) || rollbackOwed(state.reads.registry, runId)) return true;
    const status = core.get(runId)?.status;
    return status === "running" || status === "queued";
  });
  return busy.length > 0 || studioThreadExecuting(thread.runs)
    || studioThreadExecuting(runIds.flatMap(id => { const row = core.get(id); return row === undefined ? [] : [row]; })) || waitingApproval;
}

/**
 * Prune's age check: the expiry measure of activity, evaluated under the thread's admission with the write. Fails closed:
 * a last run whose summary no store can read leaves only the row's older updatedAt, so it cannot prove age.
 */
function threadOlderThan(state: StudioServerState, thread: Awaited<ReturnType<typeof threadOfState>>, runIds: readonly string[], updatedBefore: number): boolean {
  const core = sqliteRunCore(state.devStore.runStore.index, state.devStore.runStore.events).index;
  const lastId = runIds.at(-1);
  const saved = lastId === undefined || !state.devStore.ownsCoreRecords ? undefined
    : state.devStore.sqlite.prepare("SELECT payload_json FROM omega_workflow_runs WHERE id = ?").get(lastId);
  const record = saved !== undefined && Object.hasOwn(saved, "payload_json") ? JSON.parse(String(saved.payload_json)) as WorkflowRunRecord : undefined;
  const last = lastId === undefined ? undefined : studioRunSummarySync(core, lastId, record);
  if (lastId !== undefined && last === undefined) return false;
  return Date.parse(effectiveThreadUpdatedAt(threadFromState(state, thread.id), last)) < updatedBefore;
}

/** The sole deletion path, including cleanup-only guards. Prune never passes those DELETE-only options. */
export async function removeThread(
  state: StudioServerState, threadId: string, terminalOnly = false, expireBefore?: number,
  scope?: Readonly<Record<string, string>>, updatedBefore?: number, eraseTranscript = false, nativeErased = false
): Promise<StudioThreadDeleted> {
  if (state.devStore.runStoreExternal) return removeThreadOnUrl(state, threadId, terminalOnly, expireBefore, scope, updatedBefore, eraseTranscript, nativeErased);
  const release = await admitOnThread(state.devStore, threadId);
  try {
    if (!threadScopeCovers((await state.devStore.records.threads.get(threadId))?.metadata, scope))
      throw new StudioProtocolError("thread_not_found", "Thread not found", 404);
    const thread = await threadOfState(state, threadId);
    let preserveRevocation: (() => void) | undefined;
    // Read once, before this call writes its own intent: a deletion committed by an earlier attempt (bridge intent or fence) is finished by a retry, not age-checked again.
    const deletionCommitted = updatedBefore !== undefined && thread.entryId !== null && (() => {
      try { new BridgeThreadStore(bridgeDataRoot(state.project.root, process.env), thread.entryId).assertActive(thread.id); return false; }
      catch (error) { if (error instanceof BridgeThreadConflict) return true; throw error; }
    })();
    const check = (): readonly string[] => {
      const runIds = state.devStore.threads.runsOf(thread.id);
      // Automatic cleanup checks current links and states under the same write lock as every deletion, with no awaits.
      if (terminalOnly && runIds.some((id) => {
        const status = ownStatus(state.devStore.sqlite.prepare("SELECT status FROM studio_runs WHERE id = ?").get(id))
          ?? (state.devStore.ownsCoreRecords ? ownStatus(state.devStore.sqlite.prepare("SELECT status FROM omega_workflow_runs WHERE id = ?").get(id)) : undefined);
        return status !== "succeeded" && status !== "failed" && status !== "refused" && status !== "cancelled";
      })) throw new StudioProtocolError("thread_busy", "Cron cleanup pending: a linked run has no current terminal evidence.", 409, { threadId: thread.id });
      if (threadBusy(state, thread, runIds)) {
        throw new StudioProtocolError("thread_busy", `Thread ${thread.id} has a run executing or waiting at an approval; cancel it or wait before deleting the thread`, 409,
          { threadId: thread.id });
      }
      if (expireBefore !== undefined) {
        // Serve owns these SQLite records: resolve the API's index/core precedence under the deletion write lock.
        if (!state.devStore.ownsCoreRecords) throw new StudioProtocolError("thread_busy", "Thread expiry requires local run records", 409);
        const core = sqliteRunCore(state.devStore.runStore.index, state.devStore.runStore.events).index;
        const lastId = runIds.at(-1);
        const saved = lastId === undefined ? undefined : state.devStore.sqlite.prepare("SELECT payload_json FROM omega_workflow_runs WHERE id = ?").get(lastId);
        const record = saved !== undefined && Object.hasOwn(saved, "payload_json") ? JSON.parse(String(saved.payload_json)) as WorkflowRunRecord : undefined;
        const last = lastId === undefined ? undefined : studioRunSummarySync(core, lastId, record);
        const activity = effectiveThreadUpdatedAt(threadFromState(state, thread.id), last);
        if (!(Date.parse(activity) < expireBefore)) throw new StudioProtocolError("thread_busy", "Thread activity is newer than the expiry cutoff", 409);
      }
      // A committed bridge deletion (intent or fence left by an earlier forget) skips the age check: the native thread is gone, so a retry finishes the delete.
      if (updatedBefore !== undefined && !deletionCommitted && !threadOlderThan(state, thread, runIds, updatedBefore)) throw new ThreadChanged();
      return runIds;
    };
    const runIds = check();
    // Validate eraseTranscript before any side effect (the bridge forget below cannot be undone).
    let erasure: { workflowId: string; purge: (ids: readonly string[]) => Promise<number> } | undefined;
    if (eraseTranscript) {
      const execution = thread.entryId === null ? undefined : state.executions.get(thread.entryId);
      const workflow = execution?.fixture.workflow;
      const app = execution?.fixture.app as unknown as { purgeOmegaAgentSessions?: (ids: readonly string[]) => Promise<number> } | undefined;
      if (workflow === undefined || !isOmegaAgentWorkflow(workflow)) {
        throw new StudioProtocolError("invalid_request", "eraseTranscript applies only to an Omega Agents conversation. Nothing was deleted.", 400, { field: "eraseTranscript" });
      }
      if (typeof app?.purgeOmegaAgentSessions !== "function") {
        throw new StudioProtocolError("thread_busy",
          "This agent isn't loaded, so its saved transcript can't be erased. Nothing was deleted. Fix the agent entry and try again.", 409, { threadId: thread.id });
      }
      erasure = { workflowId: workflow.id, purge: (ids) => app.purgeOmegaAgentSessions!(ids) };
    }
    let bridge = thread.entryId !== null && state.entries.get(thread.entryId)?.kind === BRIDGE_ENTRY_KIND;
    if (thread.entryId !== null && !bridge) for (const id of runIds) {
      const row = await state.devStore.runStore.index.get(id);
      if (row !== undefined && isBridgeWorkflow(row.workflow)) { bridge = true; break; }
    }
    const bridgeThreads = bridge ? new BridgeThreadStore(bridgeDataRoot(state.project.root, process.env), thread.entryId!) : undefined;
    if (bridgeThreads !== undefined) {
      // The awaits above may have let an unadmitted writer move activity: decide age again, synchronously, right before forgetting.
      if (updatedBefore !== undefined) check();
      const app = state.executions.get(thread.entryId!)?.fixture.app as unknown as BridgeThreadCopyApp | undefined;
      // A process crash, lost acknowledgement or later fence/Studio write failure must leave recoverable quarantine.
      const cancelFreshIntent = bridgeThreads.beginDeletion(thread.id);
      let outcome: boolean | "ambiguous";
      try {
        // After the deployment data erase has dropped the bridge database (host erase is authoritative) and stopped the children,
        // there is nothing left for a child to forget: the native store is gone, and no child is running to answer.
        const ack = nativeErased ? true : app?.forgetBridgeThread === undefined ? false : await app.forgetBridgeThread(thread.id);
        outcome = ack === true || ack === false ? ack : "ambiguous";
      } catch { outcome = "ambiguous"; }
      if (outcome === false) cancelFreshIntent();
      if (outcome !== true)
        throw new StudioProtocolError("thread_busy", "Bridge cleanup is busy or unconfirmed; retry deleting the thread", 409, { threadId: thread.id });
    }
    let transcriptsErased = 0;
    if (eraseTranscript && erasure !== undefined) {
      const { workflowId, purge } = erasure;
      // The tombstone comes first, so no run can reopen the session while it is erased.
      const pairs = tombstoneOmegaAgentThread(state.devStore, thread.id, workflowId);
      try {
        transcriptsErased = await purge(pairs.filter((pair) => pair.workflowId === workflowId).map((pair) => pair.sessionId));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new StudioProtocolError("thread_busy",
          `The agent's saved transcript couldn't be erased (${reason}). Nothing was deleted, and this conversation can no longer continue in Studio. Try again when the agent is idle.`,
          409, { threadId: thread.id });
      }
    }
    const remove = (): StudioThreadDeleted => {
      let runIds: readonly string[];
      try { runIds = check(); } // Recheck automatic cleanup under the SQLite write lock.
      catch (error) {
        // The native thread is already forgotten: keeping the thread is the bridge cleanup failure, not an age skip.
        if (error instanceof ThreadChanged && bridgeThreads !== undefined)
          throw new StudioProtocolError("thread_busy", "Bridge cleanup is busy or unconfirmed; retry deleting the thread", 409, { threadId: thread.id });
        throw error;
      }
      const workflow = thread.entryId === null ? undefined : state.executions.get(thread.entryId)?.fixture.workflow;
      // Revocation precedes destructive writes and survives a failed delete, including a cleanup transaction rollback.
      const revoke = () => tombstoneOmegaAgentThread(state.devStore, thread.id, workflow !== undefined && isOmegaAgentWorkflow(workflow) ? workflow.id : undefined);
      revoke();
      if (terminalOnly) preserveRevocation = revoke;
      // Keep the permanent publication fence and idempotent restart cleanup obligation.
      if (bridge) forgetBridgeThread(bridgeDataRoot(state.project.root, process.env), thread.entryId!, thread.id);
      revokeThreadShares(state.devStore.sqlite, thread.id);
      const { deleted, kept } = state.devStore.deleteRuns(runIds, terminalOnly);
      state.devStore.threads.unlinkThread(thread.id);
      recordDeletedThreadId(state.devStore.sqlite, thread.id, new Date().toISOString());
      state.devStore.threads.delete(thread.id);
      state.devStore.idempotency.forget([thread.id]);
      return { threadId: thread.id, deletedRunIds: deleted, keptRunIds: kept };
    };
    try {
      const deleted = terminalOnly ? sqliteTransaction(state.devStore.sqlite, remove) : remove();
      bridgeThreads?.finishDeletion(thread.id); // Never retire intent inside a transaction that may still roll back.
      return eraseTranscript ? { ...deleted, transcriptsErased } : deleted;
    } catch (error) { preserveRevocation?.(); throw error; }
  } finally { release(); }
}


/** The managed runtime this server serves as, when it is a managed revision: what puts its deletes under the deployment's revision lock. */
function serverRuntime(state: StudioServerState) {
  return [...state.executions.values()].find((execution) => Object.hasOwn(execution, "runtime") && execution.runtime !== undefined)?.runtime;
}

/** Whether a run of the thread executes, waits to start, waits at an approval or is being started by a live server, as the transaction read them. */
function threadBusyOnUrl(state: StudioServerState, facts: ThreadDeleteFacts): boolean {
  const { thread, runIds } = facts;
  const linked = new Set(runIds);
  const inProcess = runIds.some((id) => state.reads.registry.active.has(id) || existingStudioScheduler(state)?.isCancelling(id) || rollbackOwed(state.reads.registry, id));
  const executing = runIds.some((id) => {
    const status = facts.runs.get(id)?.status ?? facts.core.get(id)?.status;
    return status === "running" || status === "starting" || status === "queued";
  });
  const waitingApproval = facts.waiting.some((wait) => isOmegaAgentWorkflow(wait.workflow as Parameters<typeof isOmegaAgentWorkflow>[0]) &&
    (linked.has(wait.id) || (thread !== undefined && isJsonObject(wait.input) && Object.hasOwn(wait.input, "sessionId") && wait.input.sessionId === thread.id)));
  return inProcess || executing || facts.toolWaiting.size > 0 || waitingApproval || facts.reserved;
}

/** The thread's last activity as the transaction read it: its row, or its newest run's update when that is later (effectiveThreadUpdatedAt); undefined when the newest run has no readable record. */
function threadActivityOnUrl(facts: ThreadDeleteFacts): string | undefined {
  const lastId = facts.runIds.at(-1);
  if (facts.thread === undefined) return undefined;
  if (lastId === undefined) return facts.thread.updatedAt;
  const lastUpdated = facts.runs.get(lastId)?.updatedAt ?? facts.core.get(lastId)?.updatedAt;
  if (lastUpdated === undefined) return undefined;
  return effectiveThreadUpdatedAt(facts.thread, { updatedAt: lastUpdated });
}

/**
 * `removeThread` on a run store URL: the thread, its links and runs and everything keyed on them go in ONE Postgres
 * transaction (a managed revision's is its deployment's current-admission gate, so it holds the revision lock and refuses a thread another
 * server is starting a run on); the same checks run under that transaction's row locks, so a run that started meanwhile
 * keeps the thread. Run graphs, lineage and the Omega Agents tombstone live in the local file: the tombstone is written before the
 * delete (it must survive a failure) and the graph and lineage rows are removed after the commit, best effort.
 */
async function removeThreadOnUrl(
  state: StudioServerState, threadId: string, terminalOnly: boolean, expireBefore: number | undefined,
  scope: Readonly<Record<string, string>> | undefined, updatedBefore: number | undefined, eraseTranscript: boolean, nativeErased: boolean
): Promise<StudioThreadDeleted> {
  const { deletion, threads } = state.devStore.records;
  if (deletion === undefined) throw new StudioProtocolError("storage_unavailable", "this run store cannot delete threads", 501);
  const runtime = serverRuntime(state);
  const release = await admitOnThread(state.devStore, threadId);
  try {
    if (!threadScopeCovers((await threads.get(threadId))?.metadata, scope)) throw new StudioProtocolError("thread_not_found", "Thread not found", 404);
    const thread = await threadOfState(state, threadId);
    // Read once, before this call writes its own intent: a deletion committed by an earlier attempt (bridge intent or fence) is finished by a retry, not age-checked again.
    const deletionCommitted = updatedBefore !== undefined && thread.entryId !== null && (() => {
      try { new BridgeThreadStore(bridgeDataRoot(state.project.root, process.env), thread.entryId).assertActive(thread.id); return false; }
      catch (error) { if (error instanceof BridgeThreadConflict) return true; throw error; }
    })();
    const check = (facts: ThreadDeleteFacts): readonly string[] => {
      if (facts.thread === undefined) throw new StudioProtocolError("thread_not_found", "Thread not found", 404);
      const { runIds } = facts;
      if (terminalOnly && runIds.some((id) => {
        const status = facts.runs.get(id)?.status ?? facts.core.get(id)?.status;
        return status !== "succeeded" && status !== "failed" && status !== "refused" && status !== "cancelled";
      })) throw new StudioProtocolError("thread_busy", "Cron cleanup pending: a linked run has no current terminal evidence.", 409, { threadId: thread.id });
      if (threadBusyOnUrl(state, facts)) {
        throw new StudioProtocolError("thread_busy", `Thread ${thread.id} has a run executing or waiting at an approval; cancel it or wait before deleting the thread`, 409,
          { threadId: thread.id });
      }
      const activity = threadActivityOnUrl(facts);
      if (expireBefore !== undefined && !(Date.parse(activity ?? facts.thread.updatedAt) < expireBefore)) {
        throw new StudioProtocolError("thread_busy", "Thread activity is newer than the expiry cutoff", 409);
      }
      if (updatedBefore !== undefined && !deletionCommitted && !(activity !== undefined && Date.parse(activity) < updatedBefore)) throw new ThreadChanged();
      return runIds;
    };
    // Refused up front, before anything that cannot be undone (the bridge forget, a transcript erase) is done.
    const runIds = check(await deletion.peekThread(threadId, runtime));
    let erasure: { workflowId: string; purge: (ids: readonly string[]) => Promise<number> } | undefined;
    if (eraseTranscript) {
      const execution = thread.entryId === null ? undefined : state.executions.get(thread.entryId);
      const workflow = execution?.fixture.workflow;
      const app = execution?.fixture.app as unknown as { purgeOmegaAgentSessions?: (ids: readonly string[]) => Promise<number> } | undefined;
      if (workflow === undefined || !isOmegaAgentWorkflow(workflow)) {
        throw new StudioProtocolError("invalid_request", "eraseTranscript applies only to an Omega Agents conversation. Nothing was deleted.", 400, { field: "eraseTranscript" });
      }
      if (typeof app?.purgeOmegaAgentSessions !== "function") {
        throw new StudioProtocolError("thread_busy",
          "This agent isn't loaded, so its saved transcript can't be erased. Nothing was deleted. Fix the agent entry and try again.", 409, { threadId: thread.id });
      }
      erasure = { workflowId: workflow.id, purge: (ids) => app.purgeOmegaAgentSessions!(ids) };
    }
    let bridge = thread.entryId !== null && state.entries.get(thread.entryId)?.kind === BRIDGE_ENTRY_KIND;
    if (thread.entryId !== null && !bridge) for (const id of runIds) {
      const row = await state.devStore.runStore.index.get(id);
      if (row !== undefined && isBridgeWorkflow(row.workflow)) { bridge = true; break; }
    }
    const bridgeThreads = bridge ? new BridgeThreadStore(bridgeDataRoot(state.project.root, process.env), thread.entryId!) : undefined;
    if (bridgeThreads !== undefined) {
      const app = state.executions.get(thread.entryId!)?.fixture.app as unknown as BridgeThreadCopyApp | undefined;
      // A process crash, lost acknowledgement or later Studio write failure must leave recoverable quarantine.
      const cancelFreshIntent = bridgeThreads.beginDeletion(thread.id);
      let outcome: boolean | "ambiguous";
      try {
        const ack = nativeErased ? true : app?.forgetBridgeThread === undefined ? false : await app.forgetBridgeThread(thread.id);
        outcome = ack === true || ack === false ? ack : "ambiguous";
      } catch { outcome = "ambiguous"; }
      if (outcome === false) cancelFreshIntent();
      if (outcome !== true)
        throw new StudioProtocolError("thread_busy", "Bridge cleanup is busy or unconfirmed; retry deleting the thread", 409, { threadId: thread.id });
    }
    let transcriptsErased = 0;
    if (eraseTranscript && erasure !== undefined) {
      const { workflowId, purge } = erasure;
      // The tombstone comes first, so no run can reopen the session while it is erased.
      const pairs = await tombstoneOmegaAgentThreadOnSeam(state.devStore, thread.id, workflowId);
      try {
        transcriptsErased = await purge(pairs.filter((pair) => pair.workflowId === workflowId).map((pair) => pair.sessionId));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new StudioProtocolError("thread_busy",
          `The agent's saved transcript couldn't be erased (${reason}). Nothing was deleted, and this conversation can no longer continue in Studio. Try again when the agent is idle.`,
          409, { threadId: thread.id });
      }
    }
    const workflow = thread.entryId === null ? undefined : state.executions.get(thread.entryId)?.fixture.workflow;
    // Revocation precedes the destructive writes and survives a failed delete.
    await tombstoneOmegaAgentThreadOnSeam(state.devStore, thread.id, workflow !== undefined && isOmegaAgentWorkflow(workflow) ? workflow.id : undefined);
    let deletedRunIds: readonly string[];
    try {
      deletedRunIds = await deletion.deleteThread({ threadId: thread.id, deletedAt: new Date().toISOString(), ...(runtime === undefined ? {} : { runtime }), check: (facts) => {
        check(facts); // Rechecked under the transaction's locks.
        // Keep the permanent publication fence and idempotent restart cleanup obligation.
        if (bridge) forgetBridgeThread(bridgeDataRoot(state.project.root, process.env), thread.entryId!, thread.id);
      } });
    } catch (error) {
      // The native thread is already forgotten: keeping the thread is the bridge cleanup failure, not an age skip.
      if (error instanceof ThreadChanged && bridgeThreads !== undefined)
        throw new StudioProtocolError("thread_busy", "Bridge cleanup is busy or unconfirmed; retry deleting the thread", 409, { threadId: thread.id });
      throw error;
    }
    try { state.devStore.deleteLocalRunRows(deletedRunIds); } catch { console.warn("studio_thread_delete_local_rows_failed", { threadId: thread.id }); }
    bridgeThreads?.finishDeletion(thread.id); // Never retire intent before the delete has committed.
    const deleted: StudioThreadDeleted = { threadId: thread.id, deletedRunIds, keptRunIds: [] };
    return eraseTranscript ? { ...deleted, transcriptsErased } : deleted;
  } finally { release(); }
}

/**
 * keep_latest on a run store URL. As with core's records outside the project's file, nothing is removed or trimmed: every
 * older run is kept with its checkpoints, and the answer says so. A busy, missing, bridge or Omega Agents thread is answered as on SQLite.
 */
async function keepLatestOnUrl(
  state: StudioServerState, threadId: string, scope?: Readonly<Record<string, string>>, updatedBefore?: number
): Promise<StudioThreadPruned | "checkpoint_not_prunable"> {
  const { deletion, threads } = state.devStore.records;
  if (deletion === undefined) throw new StudioProtocolError("storage_unavailable", "this run store cannot prune threads", 501);
  const release = await admitOnThread(state.devStore, threadId);
  try {
    if (!threadScopeCovers((await threads.get(threadId))?.metadata, scope)) throw new StudioProtocolError("thread_not_found", "Thread not found", 404);
    const thread = await threadOfState(state, threadId);
    const facts = await deletion.peekThread(threadId, serverRuntime(state));
    if (threadBusyOnUrl(state, facts)) {
      throw new StudioProtocolError("thread_busy", `Thread ${thread.id} has a run executing or waiting at an approval; wait before pruning it`, 409, { threadId: thread.id });
    }
    const activity = threadActivityOnUrl(facts);
    if (updatedBefore !== undefined && !(activity !== undefined && Date.parse(activity) < updatedBefore)) throw new ThreadChanged();
    const entryKind = thread.entryId === null ? undefined : state.entries.get(thread.entryId)?.kind;
    const runIds = facts.runIds;
    if (entryKind === BRIDGE_ENTRY_KIND || entryKind === "omega-agent") return "checkpoint_not_prunable";
    for (const id of runIds) {
      const row = await state.devStore.runStore.index.get(id);
      if (row !== undefined && (isBridgeWorkflow(row.workflow) || isOmegaAgentWorkflow(row.workflow))) return "checkpoint_not_prunable";
    }
    const head = await threadHead(state, thread.id);
    if (head === undefined) return { threadId: thread.id, checkpointId: null, deletedRunIds: [], keptRunIds: [], removedCheckpoints: 0, keptCheckpoints: 0 };
    const kept: string[] = [];
    let keptCount = 0;
    for (const id of runIds.filter((run) => run !== head.runId)) {
      keptCount += (await readRunView(state, id)).checkpoints.length;
      kept.push(id);
    }
    const checkpoints = head.view.checkpoints;
    return {
      threadId: thread.id, checkpointId: head.view.lastCheckpointId ?? checkpoints.at(-1)?.id ?? null, deletedRunIds: [], keptRunIds: kept,
      removedCheckpoints: 0, keptCheckpoints: keptCount + checkpoints.length
    };
  } finally { release(); }
}

/** Runs that ended and that nothing goes on from: a waiting or paused run can still continue from its checkpoints. */
const ENDED = new Set(["succeeded", "failed", "refused", "cancelled", "interrupted"]);

/**
 * Prune `keep_latest` for one thread: the thread stays, with the newest checkpoint of its state head (the run
 * GET /state reads). Older runs that ended are removed whole, with their checkpoints; a waiting or paused older run
 * keeps its checkpoints, since it can still go on from them, and so does every run when the project's own run store
 * holds the records. The head keeps its steps and its newest checkpoint only, when it ended or is paused (Continue and
 * a fork work from that checkpoint); a head waiting at an interrupt keeps all of its checkpoints. Busy and missing
 * threads are refused as DELETE refuses them; a bridge or Omega Agents thread is skipped (`checkpoint_not_prunable`).
 */
async function keepLatest(
  state: StudioServerState, threadId: string, scope?: Readonly<Record<string, string>>, updatedBefore?: number
): Promise<StudioThreadPruned | "checkpoint_not_prunable"> {
  if (state.devStore.runStoreExternal) return keepLatestOnUrl(state, threadId, scope, updatedBefore);
  const release = await admitOnThread(state.devStore, threadId);
  try {
    if (!threadScopeCovers(state.devStore.threads.get(threadId)?.metadata, scope))
      throw new StudioProtocolError("thread_not_found", "Thread not found", 404);
    const thread = await threadOfState(state, threadId);
    const runIds = state.devStore.threads.runsOf(thread.id);
    if (threadBusy(state, thread, runIds)) {
      throw new StudioProtocolError("thread_busy", `Thread ${thread.id} has a run executing or waiting at an approval; wait before pruning it`, 409,
        { threadId: thread.id });
    }
    if (updatedBefore !== undefined && !threadOlderThan(state, thread, runIds, updatedBefore)) throw new ThreadChanged();
    const entryKind = thread.entryId === null ? undefined : state.entries.get(thread.entryId)?.kind;
    if (entryKind === BRIDGE_ENTRY_KIND || entryKind === "omega-agent" || runIds.some((id) => {
      const row = state.devStore.index.get(id);
      return row !== undefined && (isBridgeWorkflow(row.workflow) || isOmegaAgentWorkflow(row.workflow));
    })) return "checkpoint_not_prunable";
    const head = await threadHead(state, thread.id);
    if (head === undefined) {
      return { threadId: thread.id, checkpointId: null, deletedRunIds: [], keptRunIds: [], removedCheckpoints: 0, keptCheckpoints: 0 };
    }
    const owned = state.devStore.ownsCoreRecords;
    const older = runIds.filter((id) => id !== head.runId);
    const removable: string[] = [], kept: string[] = [], counts = new Map<string, number>();
    for (const id of older) {
      const view = await readRunView(state, id);
      counts.set(id, view.checkpoints.length);
      if (owned && ENDED.has(view.status) && !state.reads.registry.active.has(id)) removable.push(id);
      else kept.push(id);
    }
    const checkpoints = head.view.checkpoints;
    const newest = head.view.lastCheckpointId ?? checkpoints.at(-1)?.id ?? null;
    const wantsTrim = owned && checkpoints.length > 1 && (ENDED.has(head.view.status) || head.view.status === "paused");
    const db = state.devStore.sqlite;
    // Every write happens here, in one SQLite transaction with no awaits, after a recheck under the write lock (as
    // removeThread rechecks): a run that started or was claimed meanwhile is kept as it is.
    const outcome = sqliteTransaction(db, () => {
      if (threadBusy(state, thread, state.devStore.threads.runsOf(thread.id))) {
        throw new StudioProtocolError("thread_busy", `Thread ${thread.id} has a run executing or waiting at an approval; wait before pruning it`, 409,
          { threadId: thread.id });
      }
      if (updatedBefore !== undefined && !threadOlderThan(state, thread, state.devStore.threads.runsOf(thread.id), updatedBefore)) throw new ThreadChanged();
      const stillEnded = removable.filter((id) => endedNow(state, id));
      for (const id of removable) if (!stillEnded.includes(id)) kept.push(id);
      let trimmed = false;
      if (wantsTrim && state.devStore.index.get(head.runId)?.owner === undefined) {
        const payload = trimmedCoreRecord(db, head.runId, checkpoints.at(-1)!.id);
        if (payload !== false) {
          if (payload !== undefined) db.prepare("UPDATE omega_workflow_runs SET payload_json = ?, checkpoint_count = 1 WHERE id = ?").run(payload, head.runId);
          trimmed = state.devStore.index.keepLatestCheckpoint(head.runId) || state.devStore.index.get(head.runId) === undefined;
        }
      }
      return { deleted: state.devStore.deleteRuns(stillEnded, true), trimmed };
    });
    for (const id of outcome.deleted.kept) kept.push(id);
    // Counts follow what was written: a run kept at the recheck counts as kept.
    let removed = 0, keptCount = 0;
    for (const id of older) {
      const count = counts.get(id) ?? 0;
      if (outcome.deleted.deleted.includes(id)) removed += count; else keptCount += count;
    }
    return {
      threadId: thread.id, checkpointId: outcome.trimmed ? checkpoints.at(-1)!.id : newest, deletedRunIds: outcome.deleted.deleted, keptRunIds: kept,
      removedCheckpoints: removed + (outcome.trimmed ? checkpoints.length - 1 : 0), keptCheckpoints: keptCount + (outcome.trimmed ? 1 : checkpoints.length)
    };
  } finally { release(); }
}

/** Whether the run has ended and no attempt owns it, read now (inside the prune's transaction). */
function endedNow(state: StudioServerState, runId: string): boolean {
  if (state.reads.registry.active.has(runId)) return false;
  const row = state.devStore.index.get(runId);
  if (row !== undefined) return ENDED.has(row.status) && row.owner === undefined;
  const core = state.devStore.sqlite.prepare("SELECT status FROM omega_workflow_runs WHERE id = ?").get(runId);
  const status = core === undefined ? undefined : Object.hasOwn(core, "status") ? core.status : undefined;
  return status === "succeeded" || status === "failed" || status === "refused";
}

/**
 * Core's record with only its newest checkpoint, as the JSON to store in place in this SQLite file: its `updatedAt` and
 * everything else stay as they were, so the prune is not new activity. False (leave it) when the record is claimed (a
 * resume or cancel holds it) or its newest checkpoint is no longer `newest`; undefined when there is no record or
 * nothing to remove.
 */
function trimmedCoreRecord(db: StudioServerState["devStore"]["sqlite"], runId: string, newest: string): string | false | undefined {
  const row = db.prepare("SELECT payload_json FROM omega_workflow_runs WHERE id = ?").get(runId);
  if (row === undefined) return undefined;
  const record = JSON.parse(String(row.payload_json)) as WorkflowRunRecord;
  const metadata: unknown = record.metadata;
  const claimed = typeof metadata === "object" && metadata !== null && Object.hasOwn(metadata, "workflowRunClaim");
  if (claimed || record.run.checkpoints.at(-1)?.id !== newest) return false;
  if (record.run.checkpoints.length <= 1) return undefined;
  return JSON.stringify({ ...record, run: { ...record.run, checkpoints: record.run.checkpoints.slice(-1) } } satisfies WorkflowRunRecord);
}

/** Deletes each thread through the sole deletion path, one admission at a time; a missing, busy or changed thread is skipped. */
export async function removeThreads(
  state: StudioServerState, threadIds: readonly string[], scope: Readonly<Record<string, string>> | undefined,
  onDeleted?: (deleted: StudioThreadDeleted) => Promise<void>, updatedBefore?: number
): Promise<Pick<StudioThreadPruneResult, "deleted" | "skipped" | "prunedCount">> {
  const deleted: StudioThreadDeleted[] = [], skipped: Array<StudioThreadPruneResult["skipped"][number]> = [];
  // Each admission ends before the next begins: unrelated threads never share a batch lock.
  for (const threadId of threadIds) {
    try {
      const removed = await removeThread(state, threadId, false, undefined, scope, updatedBefore);
      deleted.push(removed);
      await onDeleted?.(removed);
    }
    catch (error) {
      if (error instanceof ThreadChanged) { skipped.push({ threadId, code: "thread_changed" }); continue; }
      if (!(error instanceof StudioProtocolError) || (error.code !== "thread_not_found" && error.code !== "thread_busy")) throw error;
      skipped.push({ threadId, code: error.code });
    }
  }
  return { deleted, skipped, prunedCount: deleted.length };
}

async function pruneThreads(context: StudioRouteContext): Promise<void> {
  const request = parseStudioThreadPrune(parseJsonBody(await readBody(context.req, context.state.maxBodyBytes)));
  const scope = studioThreadScope(context);
  const updatedBefore = request.updatedBefore === undefined ? undefined : Date.parse(request.updatedBefore);
  const deleted: StudioThreadDeleted[] = [], pruned: StudioThreadPruned[] = [], skipped: Array<StudioThreadPruneResult["skipped"][number]> = [], receiptFailed: string[] = [];
  // Each admission ends before the next begins: unrelated threads never share a batch lock.
  for (const threadId of request.threadIds) {
    let result: StudioThreadDeleted | StudioThreadPruned;
    try {
      if (request.strategy === "delete") { result = await removeThread(context.state, threadId, false, undefined, scope, updatedBefore); deleted.push(result); }
      else {
        const kept = await keepLatest(context.state, threadId, scope, updatedBefore);
        if (kept === "checkpoint_not_prunable") { skipped.push({ threadId, code: kept }); continue; }
        result = kept; pruned.push(kept);
      }
    } catch (error) {
      if (error instanceof ThreadChanged) { skipped.push({ threadId, code: "thread_changed" }); continue; }
      if (!(error instanceof StudioProtocolError) || (error.code !== "thread_not_found" && error.code !== "thread_busy")) throw error;
      skipped.push({ threadId, code: error.code });
      continue;
    }
    // One receipt per thread, written as soon as that thread is done (a later failure does not unwrite it). The thread is already
    // removed or trimmed, so a receipt the store cannot write is named in the answer, logged for the operator, and the batch goes on.
    // The draft is built outside the catch, and a programming error from the write is rethrown: neither is a receipt failure.
    const count = result.deletedRunIds.length, turns = count === 1 ? "turn" : "turns";
    const detail = { deletedRunIds: [...result.deletedRunIds], keptRunIds: [...result.keptRunIds] }, actor = studioReceiptActor(context);
    const draft: StudioReceiptDraft = request.strategy === "delete"
      ? { action: "thread.delete", operationId: "pruneThreads", summary: `Deleted the conversation and ${count} ${turns}`, threadId, actor, detail }
      : { action: "thread.update", operationId: "pruneThreads", summary: `Removed ${count} older ${turns} from the conversation`, threadId, actor, detail };
    let receipt: StudioReceipt;
    try { receipt = await context.state.controls.receipts.append(draft); }
    catch (error) {
      if (error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError || error instanceof SyntaxError) throw error;
      receiptFailed.push(threadId);
      // The thread id and an error code only: never the thread's content or the error's text.
      console.warn(`Studio thread ${JSON.stringify(threadId)}: prune receipt not written (${receiptErrorCode(error)})`);
      continue;
    }
    // The header names one receipt, so only a single-thread request sets it; read each thread's receipts from the receipt list.
    if (request.threadIds.length === 1) context.res.setHeader(STUDIO_RECEIPT_HEADER, receipt.id);
  }
  context.reply.json(200, {
    ...(request.strategy === "delete" ? { deleted, skipped, prunedCount: deleted.length } : { deleted, skipped, prunedCount: pruned.length, pruned }),
    ...(receiptFailed.length > 0 ? { receiptFailed } : {})
  } satisfies StudioThreadPruneResult);
}

/** A storage error's code (node:sqlite sets `code`, e.g. ERR_SQLITE_ERROR), else its class name; never its message. */
function receiptErrorCode(error: unknown): string {
  const code = typeof error === "object" && error !== null && Object.hasOwn(error, "code") ? (error as { code: unknown }).code : undefined;
  if (typeof code === "string" && /^[A-Za-z0-9_]{1,64}$/.test(code)) return code;
  return error instanceof Error && /^[A-Za-z0-9_]{1,64}$/.test(error.name) ? error.name : "unknown";
}

export const threadsRoutes: readonly StudioRoute[] = [
  { method: "POST", path: "/studio/v1/threads/prune", group: "api", operationId: "pruneThreads", handle: pruneThreads },
  { method: "POST", path: "/studio/v1/threads", group: "api", operationId: "createThread", handle: createThread },
  { method: "GET", path: "/studio/v1/threads", group: "api", operationId: "listThreads", handle: listThreads },
  { method: "POST", path: "/studio/v1/threads/count", group: "api", operationId: "countThreads", handle: countThreads },
  {
    method: "GET", path: "/studio/v1/threads/{threadId}", group: "api", operationId: "getThread",
    handle: async (context) => context.reply.json(200, await threadOf(context, threadIdOf(context)))
  },
  { method: "PATCH", path: "/studio/v1/threads/{threadId}", group: "api", operationId: "updateThread", handle: updateThread },
  { method: "DELETE", path: "/studio/v1/threads/{threadId}", group: "api", operationId: "deleteThread", handle: deleteThread }
];

function ownStatus(row: Record<string, unknown> | undefined): unknown {
  if (row === undefined) return undefined;
  return Object.hasOwn(row, "status") ? row.status : undefined;
}
