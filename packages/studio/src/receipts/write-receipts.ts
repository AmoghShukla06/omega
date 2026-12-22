// Every write leaves a receipt: one concern. Each `/studio/v1` write route (POST, PUT, PATCH, DELETE) is
// wrapped so that, once it has succeeded, one receipt describing it is appended to the audit trail and named in
// the `studio-receipt-id` header. Its summary is what the page's run record shows, so it says what was done in the
// UI's words (STUDIO-10X §4: turn, conversation, pause point, test, setting) and names no id (calm rule 9); the ids
// are in its fields and its detail. Writes that do not keep their own Idempotency-Key (cancel, continue, resume, a
// thread's rename or delete, breakpoints) get one here: a replay answers with the first answer and its receipt
// and does nothing again. A decision (`resolveInterrupt`) receipts itself; verifying receipts and searching or
// counting presets are reads sent as POST, not writes.

import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { createId, type JsonObject, type JsonValue } from "@omega/core";
import { STUDIO_CHAT_SEND_BODY_BYTES, STUDIO_LOCAL_ACTOR, STUDIO_RECEIPT_HEADER, isScriptApprovalId, StudioProtocolError } from "@omega/studio-protocol";
import { readThreadImportBody } from "../fork/thread-import.js";
import { STUDIO_WORK_OPERATIONS } from "../deployment-stop.js";
import { decodePathSegment, readBody } from "../http/body.js";
import type { StudioReply } from "../http/reply.js";
import { studioResumeApprovalDetail } from "../routes/run-actions.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { idempotencyFingerprint, idempotencyKeyOf } from "../threads/idempotency.js";
import { studioThreadScope, studioThreadStamp } from "../threads/thread-stamp.js";
import type { StudioWriteKeyBegin, StudioWriteReservation } from "../idempotency/write-keys.js";
import type { StudioWriteKeyStore } from "../runs/run-store-records.js";
import type { StagedReceipt, StudioReceiptDraft } from "./receipt-log.js";
import { deliverLeftReceipts, deliverOwnReceipts } from "./staged-receipts.js";
import type { StudioDecidingReceipt } from "../interrupts/interrupts.js";
import { studioReceiptActor } from "./receipt-actor.js";
import { studioRunShares } from "../shares/share-store.js";
import { studioTracingProjects } from "../projects/store.js";
import { UNCHANGED_UPDATES } from "../presets/unchanged-updates.js";
import { serveRunStream } from "../stream/run-stream.js";
import { studioRunCommandOf } from "../runs/run-command.js";
import { WRITE_KEY_HEARTBEAT_MS, WRITE_KEY_LEASE_MS } from "../runs/postgres-run-keys.js";
import { reviewerNotesForRun } from "../content-lane/reviewer-notes.js";

const WRITES = new Set(["POST", "PUT", "PATCH", "DELETE"]);
/** Routes that write their own receipts (a fork: none for its dry run), or write nothing. */
const SELF = new Set(["createRunBatch", "cancelRuns", "steerRun", "controlSociety", "controlSocietyMember", "pruneThreads", "resolveInterrupt", "resolveInterrupts", "decideApproval", "verifyReceipts", "countThreads", "searchPresets", "countPresets", "forkRun", "updateThreadState", "stopDeployment", "resumeDeployment", "awaitScriptApproval"]);
/** Writes that keep their own Idempotency-Key (W2b): receipted here, keyed there. */
const STREAM_STARTS = new Set(["createRunStream", "createThreadRunStream"]);
const OWN_KEYS = new Set(["createRun", "createRunBatch", "createThreadRun", "createThread", ...STREAM_STARTS]);
const RUN_STARTS = new Set(["createRun", "createRunBatch", "createThreadRun", ...STREAM_STARTS]);
/** Writes whose body is a secret (a model key): never fingerprinted or kept for a replay, so it reaches no file. */
const SECRET_BODIES = new Set(["setModelKey"]);

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const textOf = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** The route table with every write wrapped. */
export function withStudioWriteReceipts(routes: readonly StudioRoute[]): StudioRoute[] {
  return routes.map((route) => route.group !== "api" || !WRITES.has(route.method) ? route
    // A Console decide on a chat script record (osa- id) is receipted here; an interrupt's decide writes its own receipt.
    : route.operationId === "decideApproval" ? { ...route, handle: (context: StudioRouteContext) =>
      isScriptApprovalId(context.params.interruptId ?? "") ? receipted(route, context) : route.handle(context) }
    : SELF.has(route.operationId ?? "") ? route
    : { ...route, handle: (context: StudioRouteContext) => receipted(route, context) });
}

interface Captured { readonly status: number; readonly value: unknown; readonly headers: Record<string, string> }

/**
 * Keyed writes whose effects are not all in the run store: run delete (its key stays local), run cancel and evaluate,
 * which act on a worker or an evaluator outside the store, a thread seed, whose checkpoints the bridge writes natively,
 * and run share and unshare, whose write is the local share table: it commits on its own whatever the run store
 * transaction does, so a rollback of that transaction after it would leave a live share whose token nobody received,
 * with the key gone, and a retry would meet share_exists. On a run store URL these keep the write and its stored answer
 * as separate commits, the answer recording a write already kept; every other keyed write commits them together. The
 * pending key commits before the write runs, so a commit that fails there leaves no effect outside the store (a seed
 * rolled back with its key would leave native state, and its keyed retry would be refused on it). A seed also keeps its
 * outcome, fenced by its reservation, once its native write is done and before its answer commits
 * (StudioWriteKeyStore.keepOutcome), so a commit that fails there leaves an outcome its keyed retry answers, with the
 * same receipt, instead of seeding again. A share whose answer is not stored or not sent is revoked (receiptedIn). What
 * stays open: a server that stops between the two commits leaves a share no caller received (a retry once the lease
 * lapses meets share_exists), and an unshare whose answer is not stored answers its retry 404.
 */
// eraseProjectMemory erases from the project memory file, outside any run store transaction.
const SEPARATE_COMMITS = new Set(["deleteRun", "cancelRun", "evaluateRun", "seedThread", "shareRun", "unshareRun", "eraseProjectMemory"]);

/**
 * What a keyed write in a run store transaction leaves for after its commit: the ids of the receipts it staged, and the id a
 * replay names, whose receipt a server that stopped after the first commit may still owe. `stage` keeps a receipt in the transaction.
 */
interface AfterCommit { readonly ids: string[]; readonly replayed: string[]; readonly decided: Array<{ readonly runId: string; readonly receipt: StudioDecidingReceipt }>; readonly stage: (receipt: StagedReceipt) => Promise<void> }

/** Also used by a batch to receipt each admitted run before starting the next one. */
export async function receipted(route: StudioRoute, context: StudioRouteContext): Promise<void> {
  const operationId = route.operationId ?? `${route.method} ${route.path}`;
  // A tracing project's keyed answers go with the project once its restore window has passed (projects/store.ts sweep). The sweep
  // runs before the key is looked up and outside the write's run store transaction, so a retry after the window replays no stored
  // answer naming the purged project, and a write that rolls back cannot bring back the tags of a project whose row is gone.
  if (PROJECT_WRITES.has(operationId)) await studioTracingProjects(context.state.devStore).sweep();
  const writeKeys = context.state.devStore.runStoreExternal ? context.state.devStore.records.writeKeys : undefined;
  if (writeKeys?.transact === undefined || OWN_KEYS.has(operationId) || SECRET_BODIES.has(operationId) || SEPARATE_COMMITS.has(operationId)
    || idempotencyKeyOf(context.req.headers) === undefined) return receiptedIn(route, context);
  // The key, the write's run store statements and the stored answer commit together; the answer is sent only after the commit,
  // so a caller never holds an answer for a write that was rolled back.
  // Every keyed write route under the transaction answers through reply.json; any other reply path would send before the
  // commit, so it fails the write (rolled back) instead of answering early.
  const outside = (): never => { throw new Error("A keyed write in a run store transaction answers only through reply.json"); };
  let answer: { readonly status: number; readonly value: unknown; readonly headers: Record<string, string> | undefined } | undefined;
  // The audit trail is a local file, so its receipt cannot join the transaction: it is staged in it (with the write's id and
  // time fixed) and appended once the transaction has committed. A write that rolls back leaves no receipt; a server that
  // stops after the commit leaves it staged, and a retry with the key or the next server to start delivers it.
  const stage = writeKeys.stageReceipt?.bind(writeKeys);
  const afterCommit: AfterCommit | undefined = stage === undefined ? undefined : { ids: [], replayed: [], decided: [], stage };
  try {
    await writeKeys.transact(() => receiptedIn(route, { ...context, reply: { ...context.reply,
      json: (status, value, headers) => { answer = { status, value, headers }; }, head: outside, html: outside, error: outside, stream: outside } }, afterCommit));
  } catch (error) {
    // Rolled back (also by the COMMIT itself): the receipts it staged are gone, so the pauses it was to decide must not name them.
    for (const { runId, receipt } of afterCommit?.decided ?? []) context.state.controls.interrupts.undecided(runId, receipt);
    throw error;
  }
  if (afterCommit !== undefined) {
    const { receipts } = context.state.controls;
    const deferred = () => console.warn("Studio write receipt delivery deferred");
    // Never a reason to fail a write that is kept: what is not delivered now stays staged for the next sweep.
    if (afterCommit.ids.length > 0) await deliverOwnReceipts(writeKeys, receipts, afterCommit.ids).catch(deferred);
    if (afterCommit.replayed.length > 0) await deliverLeftReceipts(writeKeys, receipts, afterCommit.replayed).catch(deferred);
  }
  if (answer !== undefined) context.reply.json(answer.status, answer.value, answer.headers);
}

/** The receipt a write staged in its transaction, as far as its answer and the pauses it decided need it: its id, who and when. */
async function stageReceipt(context: StudioRouteContext, afterCommit: AfterCommit, draft: StudioReceiptDraft): Promise<StudioDecidingReceipt> {
  const staged: StagedReceipt = { ...draft, id: draft.id ?? createId("receipt"), at: context.state.devStore.clock().toISOString() };
  await afterCommit.stage(staged);
  afterCommit.ids.push(staged.id);
  return { id: staged.id, at: staged.at, actor: (Object.hasOwn(staged, "actor") ? staged.actor : undefined) ?? STUDIO_LOCAL_ACTOR, action: staged.action, ...(staged.detail === undefined ? {} : { detail: staged.detail }) };
}

/** The tracing project writes whose keyed answers name the project (createProject, updateProject, deleteProject, restoreProject). */
const PROJECT_WRITES: ReadonlySet<string> = new Set(["createProject", "updateProject", "deleteProject", "restoreProject"]);

async function receiptedIn(route: StudioRoute, context: StudioRouteContext, afterCommit?: AfterCommit): Promise<void> {
  const { state, url } = context;
  const operationId = route.operationId ?? `${route.method} ${route.path}`;
  const key = OWN_KEYS.has(operationId) || SECRET_BODIES.has(operationId) ? undefined : idempotencyKeyOf(context.req.headers);
  const runParam = context.params.runId === undefined ? undefined : decodePathSegment(context.params.runId, "run id");
  let reservation: StudioWriteReservation | undefined;
  let req = context.req;
  let raw: string | undefined;
  // Run delete writes its receipt, its key answer and its deletion outbox in one local write (on a URL too): its key stays local.
  const keysOnUrl = state.devStore.runStoreExternal && operationId !== "deleteRun";
  if (key !== undefined) {
    // The body names the request, so it is read first and handed on unchanged.
    raw = operationId === "importThread" ? await readThreadImportBody(req)
      : await readBody(req, operationId === "startDeploy" ? Math.min(1024, state.maxBodyBytes)
        : operationId === "sendChatMessage" ? Math.max(state.maxBodyBytes, STUDIO_CHAT_SEND_BODY_BYTES) : state.maxBodyBytes);
    if (STUDIO_WORK_OPERATIONS.has(operationId)) state.controls.deploymentStop.assertRunning();
    if (operationId === "startDeploy" && !raw.trim()) throw new StudioProtocolError("invalid_request", "Deployment requires an empty JSON object.", 400);
    req = replayableRequest(context.req, raw);
    // Bind a served seed before looking up either its completed key or its separately committed outcome.
    const authorization = operationId === "seedThread" && keysOnUrl && state.identity?.mode === "serve"
      ? { actor: studioReceiptActor(context), scope: studioThreadScope(context) ?? null, stamp: studioThreadStamp(context) ?? null } : undefined;
    const fingerprint = idempotencyFingerprint(route.method, url.pathname, bodyValue(raw), authorization);
    if (operationId === "deleteRun" && runParam !== undefined) state.controls.keys.deliverDeletion(runParam, key, fingerprint);
    // A key that is committed pending before its write runs is leased: see keepLeased.
    const begun = await beginKey(state, keysOnUrl, key, fingerprint, keysOnUrl && SEPARATE_COMMITS.has(operationId), operationId);
    if (begun.kind === "replay") {
      // The first attempt's receipt may still be staged (its server stopped after the commit): it is delivered once this one ends.
      if (begun.receiptId !== null) afterCommit?.replayed.push(begun.receiptId);
      const dataset = operationId === "addDatasetRows" && begun.status === 201 && isObject(begun.body) ? begun.body : undefined;
      const location = typeof dataset?.dataset === "string" ? `/studio/v1/datasets/${encodeURIComponent(dataset.dataset)}` : undefined;
      const rawBody = dataset === undefined ? begun.body : { ...dataset, replayed: true };
      const embedded = isObject(rawBody) && isObject(rawBody.run) ? rawBody.run : rawBody;
      const replayRunId = runParam ?? (isObject(embedded) && typeof embedded.workflowId === "string" && typeof embedded.id === "string" ? embedded.id : undefined);
      const notes = replayRunId === undefined ? undefined : await reviewerNotesForRun(state, replayRunId);
      notes?.readResults(rawBody);
      context.reply.json(begun.status, notes === undefined ? rawBody : notes.redact(rawBody), {
        "idempotent-replayed": "true", ...(location === undefined ? {} : { location }),
        ...(begun.receiptId === null ? {} : { [STUDIO_RECEIPT_HEADER]: begun.receiptId })
      });
      return;
    }
    reservation = begun.reservation;
  }
  // A pause decided before Studio looked at it (a Continue right after the run paused) still gets its row first,
  // so the write's receipt can resolve it.
  if (runParam !== undefined) await state.controls.interrupts.syncRun(runParam).catch(() => undefined);
  const release = runParam === undefined ? () => undefined : state.controls.interrupts.hold(runParam);
  // A price edit's receipt names the price it replaced (the one in force before this write: yours, else built-in).
  const priceBefore = operationId === "setPrice" || operationId === "removePrice" ? previousPrice(context) : undefined;
  let captured: Captured | undefined;
  // Whether the final answer was handed to the caller: a share made before it was not is revoked (see the catch).
  let sent = false;
  const stopLease = reservation !== undefined && keysOnUrl && SEPARATE_COMMITS.has(operationId) ? keepLeased(state, reservation) : () => undefined;
  // A keyed thread seed on a run store URL keeps its outcome once the bridge has written its checkpoints natively, before its answer
  // commits: a retry with the key after that commit failed answers the kept outcome, with its receipt, and seeds nothing again
  // (seedBridgeThread would refuse the native state the first attempt left).
  const outcomes = reservation !== undefined && keysOnUrl && operationId === "seedThread" ? keptOutcomes(state) : undefined;
  // A start that waits for its run and asks for an early head (`Prefer: respond-early`) sends its response head when the
  // run exists (see StudioReply.head), before this write's receipt can say how the run went. The head names the receipt
  // by an id reserved now; the receipt is written under it when the run stops, as for any write, so it keeps the run's
  // final status. A start that ends in an error after the head leaves no receipt, as any failed write. A command taken as
  // interrupt decisions appends no receipt of its own (each decision writes its own), so its head names none.
  let reserved: string | undefined;
  const reply: StudioReply = {
    ...context.reply,
    json: (status, value, headers = {}) => { captured = { status, value, headers }; },
    head: (status, headers, started) => {
      const takenAs = RUN_STARTS.has(operationId) ? studioRunCommandOf(req)?.how : undefined;
      if (reserved === undefined && !STREAM_STARTS.has(operationId) && (takenAs === undefined || takenAs === "resume")) reserved = createId("receipt");
      context.reply.head(status, { ...headers, ...(reserved === undefined ? {} : { [STUDIO_RECEIPT_HEADER]: reserved }) }, started);
    }
  };
  let datasetAppendStarted = false;
  const markDatasetAppend = () => { datasetAppendStarted = true; };
  try {
    if (operationId === "deleteRun") { await route.handle({ ...context, req, writeReservation: reservation }); return; }
    const kept = outcomes === undefined || reservation === undefined ? undefined : await outcomes.keptOutcome(reservation.key, reservation.fingerprint);
    if (kept !== undefined) captured = { status: kept.status, value: kept.body, headers: {} };
    else await route.handle({
      ...context, req, reply,
      ...(reservation !== undefined && keysOnUrl && SEPARATE_COMMITS.has(operationId) ? { writeReservation: reservation } : {}),
      ...(operationId === "addDatasetRows" && reservation !== undefined ? { markDatasetAppend } : {})
    });
    if (captured === undefined || captured.status < 200 || captured.status > 299) {
      if (datasetAppendStarted) throw new Error("The dataset batch did not produce an acknowledgement after appending started.");
      if (reservation !== undefined) await abandonKey(state, keysOnUrl, reservation);
      if (captured !== undefined) context.reply.json(captured.status, captured.value, captured.headers);
      return;
    }
    const answer = captured;
    if (answer.status === 204) {
      // An answer with no body changed nothing (a claim with nothing to take): no receipt, but a keyed replay still answers it.
      if (reservation !== undefined) await completeKey(state, keysOnUrl, reservation, 204, "null", null);
      context.reply.json(204, null, answer.headers);
      return;
    }
    if ((operationId === "updatePreset" || operationId === "createPromptVersion") && typeof answer.value === "object" && answer.value !== null && UNCHANGED_UPDATES.has(answer.value)) {
      // A PATCH that changed nothing: no receipt claims a setting was updated.
      if (reservation !== undefined) await completeKey(state, keysOnUrl, reservation, answer.status, JSON.stringify(storedAnswer(operationId, answer.value)), null);
      context.reply.json(answer.status, answer.value, answer.headers);
      return;
    }
    const replayed = context.res.getHeader("idempotent-replayed") === "true";
    // A run start that carried a LangGraph Command resumed a waiting run: a resume's receipt, which decides its pauses, or
    // none when the command was taken as interrupt decisions, which receipt themselves.
    // A keyed retry of one decided nothing again and gets none.
    const command = RUN_STARTS.has(operationId) ? studioRunCommandOf(req) : undefined;
    const written = describeWrite(operationId, route, context, answer.value, runParam, priceBefore);
    const decided = operationId === "resumeRun" ? studioResumeApprovalDetail(req) : undefined;
    const described = decided === undefined ? written : { ...written, detail: { ...written.detail, ...decided } };
    const resumed = command?.how === "resume";
    // A kept seed names the receipt its outcome was kept with: one receipt however many attempts it takes to store the answer.
    const receiptId = reserved ?? (outcomes === undefined ? undefined : kept?.receiptId ?? createId("receipt"));
    const draft = {
      ...(resumed ? { ...described, action: "run.resume" as const, summary: "Continued the turn with a decision" } : described),
      actor: studioReceiptActor(context), ...(receiptId === undefined ? {} : { id: receiptId })
    };
    if (outcomes !== undefined && reservation !== undefined && kept === undefined) {
      await outcomes.keepOutcome(reservation, answer.status, answer.value as JsonValue, receiptId ?? null);
    }
    // A resume keeps its run's id, so its receipt is always a new one (a stream start's once-per-run would find an earlier one).
    const receipt = command !== undefined && !resumed ? undefined
      : STREAM_STARTS.has(operationId) && !resumed ? await state.controls.receipts.append(draft, true)
      : replayed ? await firstReceipt(context, draft)
      : afterCommit !== undefined ? await stageReceipt(context, afterCommit, draft)
      : outcomes !== undefined && receiptId !== undefined ? await keptReceipt(context, receiptId, draft)
      : await state.controls.receipts.append(draft);
    if (!replayed && receipt !== undefined && draft.runId !== null && draft.runId !== undefined) {
      if (draft.action === "run.continue" || draft.action === "run.resume") {
        state.controls.interrupts.decided(draft.runId, receipt!);
        afterCommit?.decided.push({ runId: draft.runId, receipt: receipt! });
      }
      release();
      command?.release?.();
      await state.controls.interrupts.syncRun(draft.runId).catch(() => undefined);
    }
    if (reservation !== undefined) await completeKey(state, keysOnUrl, reservation, answer.status, JSON.stringify(storedAnswer(operationId, answer.value)), receipt?.id ?? null);
    // The answer is stored with the key: a later request replays it from there. A failure to forget leaves the outcome to expire.
    if (outcomes !== undefined && reservation !== undefined) await outcomes.forgetOutcome(reservation).catch(() => undefined);
    const headers = { ...answer.headers, ...(receipt === undefined ? {} : { [STUDIO_RECEIPT_HEADER]: receipt.id }) };
    if (STREAM_STARTS.has(operationId)) {
      // Finish the ordinary start acknowledgement and its receipt BEFORE opening SSE, also on replay.
      for (const [name, value] of Object.entries(headers)) context.res.setHeader(name, value);
      state.controls.deploymentStop.releaseAdmission();
      await serveRunStream(context, draft.runId!);
    } else { sent = true; context.reply.json(answer.status, answer.value, headers); }
  } catch (error) {
    // A share whose answer never reached its caller (its key's answer or its receipt failed) holds a token nobody has: it is
    // revoked before the key is released, so a retry with the key shares again instead of meeting share_exists. A failed
    // revoke never replaces the error.
    if (!sent && operationId === "shareRun") revokeUnsent(state, captured);
    if (reservation !== undefined) {
      if (datasetAppendStarted) {
        // A failed append or lock cleanup can leave rows behind. Retain the reservation to prevent a second append.
        if (error instanceof StudioProtocolError && error.status < 500) {
          throw new Error("The dataset batch may have been stored but its acknowledgement could not be recorded.", { cause: error });
        }
      } else await abandonKey(state, keysOnUrl, reservation);
    }
    throw error;
  } finally { stopLease(); release(); studioRunCommandOf(req)?.release?.(); }
}

// With a run store URL the key, its fingerprint and its stored answer live in that database, so a retry that reaches
// another server on the same URL gets the first answer; without one they stay in the local store, unchanged. `onUrl` is
// false for run delete, whose key stays local (see receipted).
type WriteKeyState = StudioRouteContext["state"];

async function beginKey(state: WriteKeyState, onUrl: boolean, key: string, fingerprint: string, leased = false, operationId = ""): Promise<StudioWriteKeyBegin> {
  try {
    return onUrl ? await state.devStore.records.writeKeys.begin(key, fingerprint, leased ? WRITE_KEY_LEASE_MS : undefined) : state.controls.keys.begin(key, fingerprint);
  } catch (error) {
    if (operationId === "addDatasetRows" && error instanceof StudioProtocolError) {
      if (error.status === 422 && error.code === "idempotency_conflict" && error.message !== "Please reconcile the earlier request") {
        throw new StudioProtocolError(error.code,
          "This Idempotency-Key was used for a different dataset batch. Restore the saved dataset, rows, row order, and batch size, then replay with the same upload ID. A new upload ID appends a second copy of rows already stored.",
          error.status, error.details);
      }
      if (error.status === 409 && error.code === "idempotency_in_flight") {
        throw new StudioProtocolError(error.code,
          "A dataset batch with this Idempotency-Key is still in flight. Wait, then replay with the same upload ID, dataset, rows, row order, and batch size.",
          error.status, error.details);
      }
    }
    throw error;
  }
}

/**
 * Run cancel, evaluate, a thread seed, share and unshare (SEPARATE_COMMITS on a run store URL) commit their key pending before their write runs, and store the answer in a later commit, so a
 * server that stops in between leaves the key pending. While this server handles the request it renews the key's lease; a retry with the
 * key finds a lease that lapsed and takes the key over (postgres-run-keys.ts beginIn), so a stopped server's key is not in flight
 * for its 24 hours. A renewal that fails leaves the next beat to try again, and one that finds the key no longer ours stops.
 */
function keepLeased(state: WriteKeyState, reservation: StudioWriteReservation): () => void {
  const keys = state.devStore.records.writeKeys;
  const beat = setInterval(() => {
    void keys.renew?.(reservation, WRITE_KEY_LEASE_MS).then((kept) => { if (!kept) clearInterval(beat); }, () => undefined);
  }, WRITE_KEY_HEARTBEAT_MS);
  beat.unref();
  return () => clearInterval(beat);
}

async function completeKey(state: WriteKeyState, onUrl: boolean, reservation: StudioWriteReservation, status: number, bodyJson: string, receiptId: string | null): Promise<void> {
  if (onUrl) await state.devStore.records.writeKeys.complete(reservation, status, JSON.parse(bodyJson) as JsonValue, receiptId);
  else state.controls.keys.complete(reservation, status, bodyJson, receiptId);
}

/** The run store's kept write outcomes (StudioWriteKeyStore.keepOutcome), when it keeps them. */
function keptOutcomes(state: WriteKeyState): Required<Pick<StudioWriteKeyStore, "keepOutcome" | "keptOutcome" | "forgetOutcome">> | undefined {
  const keys = state.devStore.records.writeKeys;
  if (keys.keepOutcome === undefined || keys.keptOutcome === undefined || keys.forgetOutcome === undefined) return undefined;
  return { keepOutcome: keys.keepOutcome.bind(keys), keptOutcome: keys.keptOutcome.bind(keys), forgetOutcome: keys.forgetOutcome.bind(keys) };
}

/** The receipt a kept outcome names: the one an earlier attempt appended under its id, else appended now under that id. */
async function keptReceipt(context: StudioRouteContext, id: string, draft: StudioReceiptDraft) {
  const { receipts } = context.state.controls;
  return await receipts.latest((receipt) => receipt.id === id) ?? await receipts.append({ ...draft, id });
}

/** Releases the reservation; on a run store URL a failure to do so never replaces the error that made the write fail. */
async function abandonKey(state: WriteKeyState, onUrl: boolean, reservation: StudioWriteReservation): Promise<void> {
  if (onUrl) await state.devStore.records.writeKeys.abandon(reservation).catch(() => undefined);
  else state.controls.keys.abandon(reservation);
}

/** Revokes the share a shareRun answer `captured` names (a 2xx answer that was not sent); nothing else, and never throws. */
function revokeUnsent(state: WriteKeyState, captured: Captured | undefined): void {
  if (captured === undefined || captured.status < 200 || captured.status > 299 || !isObject(captured.value) || !isObject(captured.value.share)) return;
  const id = textOf(captured.value.share.id);
  if (id === null) return;
  try { studioRunShares(state.devStore).revoke(id, new Date().toISOString()); } catch { /* the original error stands */ }
}

/** What a keyed replay may keep of an answer: a share's one-time `token` and `url` are shown to the first caller only. */
function storedAnswer(operationId: string, value: unknown): unknown {
  if (operationId !== "shareRun" || !isObject(value) || !isObject(value.share)) return value;
  return { ...value, share: { ...value.share, token: null, url: null } };
}

// A replay of a keyed run or thread creation created nothing: it names the receipt the first request left.
function firstReceipt(context: StudioRouteContext, draft: StudioReceiptDraft) {
  return context.state.controls.receipts.latest((receipt) => receipt.action === draft.action &&
    receipt.runId === (draft.runId ?? null) && receipt.threadId === (draft.threadId ?? null));
}

/** The words of the writes with no case of their own: what was done, never the route or its ids. */
const OTHER_WRITES: Readonly<Record<string, string>> = {
  sendChatMessage: "Sent a message", editChatMessage: "Edited a message and asked again", retryChatReply: "Asked for the reply again",
  deleteDataset: "Deleted a set of tests", addDatasetRow: "Added a test", addDatasetRows: "Added tests", updateDatasetRow: "Edited a test", deleteDatasetRow: "Removed a test",
  addTeamMember: "Added an agent to the team",
  createPreset: "Saved a setting", setDefaultPreset: "Chose the default setting", deletePreset: "Deleted a setting",
  createPresetVersion: "Saved a new version of a setting", updatePreset: "Updated a setting", activatePresetVersion: "Chose a version of a setting",
  startExperiment: "Ran the tests", importExperiment: "Imported local experiment results", cancelExperiment: "Cancelled the tests", deleteExperiment: "Deleted the tests",
  createPromptVersion: "Saved a version of a prompt", setPromptTag: "Pointed a prompt tag at a version", deletePromptTag: "Removed a prompt tag",
  addRunFeedback: "Left feedback on the turn",
  deleteRunFeedback: "Removed feedback from the turn",
  createProject: "Created a tracing project",
  updateProject: "Updated a tracing project",
  deleteProject: "Deleted a tracing project",
  restoreProject: "Restored a tracing project",
  createAnnotationQueue: "Made a review queue", deleteAnnotationQueue: "Deleted a review queue", addAnnotationQueueItems: "Added turns to a review queue",
  claimAnnotationQueueItem: "Took a turn to review", reviewAnnotationQueueItem: "Reviewed a turn", removeAnnotationQueueItem: "Took a turn out of a review queue",
  shareRun: "Shared the turn with a public link",
  unshareRun: "Stopped sharing the turn",
  createRunMemory: "Added a memory",
  updateRunMemory: "Edited a memory",
  deleteRunMemory: "Deleted a memory",
  eraseProjectMemory: "Erased memories from the project memory store",
  startDeploy: "Accepted deployment of the whole project",
  saveNodeSource: "Saved a change to a step's code", undoNodeSource: "Undid a change to a step's code",
  recordScriptRun: "Recorded an orchestration script run", appendScriptRunEvent: "Added an event to an orchestration script run",
  registerScriptApproval: "Registered an orchestration script that waits for approval", withdrawScriptApproval: "Withdrew an orchestration script approval"
};

/** The rates in force for the price edit's model before it runs, or null when there were none. */
function previousPrice(context: StudioRouteContext): JsonObject | null {
  try {
    const rates = context.state.calls.prices.priceOf(decodePathSegment(context.params.model ?? "", "model"));
    return rates === undefined ? null : { inputPerMillionUsd: rates.inputPerMillionUsd, outputPerMillionUsd: rates.outputPerMillionUsd };
  } catch { return null; }
}

/** What one successful write was, in a receipt. */
export function describeWrite(
  operationId: string, route: StudioRoute, context: StudioRouteContext, value: unknown, runParam: string | undefined,
  priceBefore?: JsonObject | null
): StudioReceiptDraft {
  const body = isObject(value) ? value : {};
  const threadParam = context.params.threadId === undefined ? undefined : decodePathSegment(context.params.threadId, "thread id");
  const linkThread = (runId: string | undefined) => (runId === undefined ? null : context.state.devStore.threads.linkOf(runId)?.threadId ?? null);
  const run = (action: StudioReceiptDraft["action"], summary: string, detail: JsonObject): StudioReceiptDraft => ({
    action, operationId, summary, runId: runParam ?? null, threadId: linkThread(runParam), detail
  });
  const status = textOf(Object.hasOwn(body, "status") ? body.status : undefined);
  if (RUN_STARTS.has(operationId)) {
    const entry = textOf(body.entryId) ?? textOf(body.workflowId) ?? "an agent";
    return {
      action: "run.start", operationId, summary: `Started a turn of ${entry}`, runId: textOf(body.id), threadId: textOf(body.threadId),
      detail: { entryId: textOf(body.entryId), status }
    };
  }
  switch (operationId) {
    case "cancelRun": return run("run.cancel", "Cancelled the turn", { status, ...runControlOf(body) });
    // A pause (run control): the run parks at its next step boundary; the detail carries the pause's run-control record.
    case "pauseRun": return run("run.pause", "Paused the turn", { status, ...runControlOf(body) });
    case "steerRun": return run("run.steer", "Steered a running agent", { status });
    // Run again: a replay of the run's turn from its own input, receipted on the new run (as a fork is) and naming the
    // run it repeats in its detail, never in its words (calm rule 9: the run record says no id).
    case "rerunRun":
      return { action: "run.replay", operationId, summary: "Ran the turn again from its own input", runId: textOf(body.id),
        threadId: textOf(body.threadId), detail: { parentRunId: runParam ?? null, status } };
    case "continueRun": return run("run.continue", "Continued the turn", { status, lastCheckpointId: textOf(body.lastCheckpointId) });
    case "resumeRun": return Object.hasOwn(runControlOf(body), "control")
      ? run("run.resume", "Resumed the paused turn", { status, ...runControlOf(body) })
      : run("run.resume", "Continued the turn with a decision", { status });
    case "putRunBreakpoints": {
      const breakpoints = isObject(body.breakpoints) ? body.breakpoints : {};
      const detail = { before: breakpoints.before ?? [], after: breakpoints.after ?? [], live: body.live ?? false };
      return run("breakpoints.set", breakpointWords(breakpoints), detail);
    }
    case "createThread":
      return { action: "thread.create", operationId, summary: `Started the conversation ${textOf(body.name) ?? ""}`.trim(), threadId: textOf(body.id),
        detail: { entryId: textOf(body.entryId), name: textOf(body.name) } };
    case "updateThread":
      return { action: "thread.update", operationId, summary: `Renamed the conversation to ${textOf(body.name) ?? ""}`.trim(), threadId: threadParam ?? null,
        detail: { name: textOf(body.name) } };
    case "deleteThread": {
      const deleted = Array.isArray(body.deletedRunIds) ? body.deletedRunIds : [];
      return { action: "thread.delete", operationId, summary: `Deleted the conversation and ${deleted.length} ${deleted.length === 1 ? "turn" : "turns"}`,
        threadId: textOf(body.threadId) ?? threadParam ?? null, detail: { deletedRunIds: deleted, keptRunIds: body.keptRunIds ?? [] } };
    }
    // Counts and one word only: no thread id, path, role, schema or database reaches the receipt.
    case "eraseDeploymentData":
      return { action: "write", operationId, summary: "Erased this deployment's data", runId: null, threadId: null,
        detail: { threadsDeleted: body.threadsDeleted ?? 0, threadsKept: body.threadsKept ?? 0, bridgePostgres: body.bridgePostgres ?? null } };
    // A share link: who, which run and when it ends; never the token or any of the run's content.
    case "shareRun": {
      const made = isObject(body.share) ? body.share : {};
      return run("write", OTHER_WRITES.shareRun!, { shareId: textOf(made.id), expiresAt: textOf(made.expiresAt), rotated: context.url.searchParams.get("rotate") === "true" });
    }
    case "unshareRun": return run("write", OTHER_WRITES.unshareRun!, { revoked: body.revoked === true });
    case "setModelKey":
      return { action: "write", operationId, summary: `Gave omega dev a ${textOf(body.provider) ?? "model"} key for this session`, runId: null, threadId: null,
        detail: { provider: textOf(body.provider), variable: textOf(body.variable) } };
    case "forgetModelKey":
      return { action: "write", operationId, summary: `Forgot this session's ${decodePathSegment(context.params.provider ?? "", "provider")} key`, runId: null,
        threadId: null, detail: {} };
    case "setPrice": {
      const model = decodePathSegment(context.params.model ?? "", "model");
      const row = (Array.isArray(body.prices) ? body.prices : []).find((item) => isObject(item) && item.model === model && item.source === "you");
      const rates = isObject(row) ? { inputPerMillionUsd: row.inputPerMillionUsd ?? null, outputPerMillionUsd: row.outputPerMillionUsd ?? null } : {};
      const words = isObject(row) ? `: $${String(row.inputPerMillionUsd)} in, $${String(row.outputPerMillionUsd)} out per million tokens` : "";
      return { action: "write", operationId, summary: `Set your price for ${model}${words}`, runId: null, threadId: null,
        detail: { model, ...rates, previous: priceBefore ?? null, next: isObject(row) ? rates : null } };
    }
    case "removePrice": {
      const model = decodePathSegment(context.params.model ?? "", "model");
      return { action: "write", operationId, summary: `Removed your price for ${model}`, runId: null, threadId: null,
        detail: { model, previous: priceBefore ?? null, next: null } };
    }
    case "createSample":
      return { action: "write", operationId, summary: `Created the sample ${textOf(body.sample) ?? ""} in ./${textOf(body.folder) ?? "studio-samples"} and ${textOf(body.manifest) ?? "omega.studio.json"}`,
        runId: null, threadId: null, detail: { sample: textOf(body.sample), folder: textOf(body.folder) } };
    // Try this call: one call sent again on its own. What was tried, never what it said (no content), and that nothing changed.
    case "tryRunCall": {
      const changed = (Array.isArray(body.changed) ? body.changed : []).filter((item): item is string => typeof item === "string");
      const planned = (Array.isArray(body.plannedToolCalls) ? body.plannedToolCalls : []).map((call) => (isObject(call) ? textOf(call.name) : null));
      const how = changed.length === 0 ? "as recorded" : `with another ${changed.join(", ")}`;
      return run("write", `Tried a model call again ${how}; nothing was applied to the agent`, {
        callId: textOf(body.callId), nodeId: textOf(body.nodeId), model: textOf(body.model), changed,
        durationMs: typeof body.durationMs === "number" ? body.durationMs : null, costUsd: typeof body.costUsd === "number" ? body.costUsd : null,
        plannedTools: planned.filter((name): name is string => name !== null)
      });
    }
    // A set and a clear write the same fields: the entry and the preset (null for a clear). The words name no id.
    case "setDefaultPreset":
      return { action: "write", operationId, summary: textOf(body.presetId) === null ? "Cleared the default setting" : "Chose the default setting", runId: null, threadId: null,
        detail: { entryId: textOf(body.entryId), presetId: textOf(body.presetId), version: typeof body.version === "number" ? body.version : null } };
    case "copyThread":
      return { action: "thread.copy", operationId, summary: `Copied the conversation to ${textOf(body.name) ?? "a new conversation"}`, threadId: textOf(body.id),
        detail: { fromThreadId: threadParam ?? null, runCount: typeof body.runCount === "number" ? body.runCount : null } };
    // A seed writes the thread's native state before any run: the receipt names the thread and the outcome, never a value.
    case "seedThread":
      return { action: "write", operationId, summary: "Seeded the conversation's starting state", runId: null, threadId: threadParam ?? textOf(body.id),
        detail: { status } };
    case "importThread":
      return { action: "thread.import", operationId, summary: `Imported the conversation ${textOf(body.name) ?? ""}`.trim(),
        threadId: textOf(body.id), detail: { entryId: textOf(body.entryId), runCount: typeof body.runCount === "number" ? body.runCount : null } };
    // A queue write names the queue (and item) in its detail; those that act on one run also name it, never in their words.
    case "claimAnnotationQueueItem": case "reviewAnnotationQueueItem": {
      const item = isObject(body.item) ? body.item : {};
      return { action: "write", operationId, summary: OTHER_WRITES[operationId]!, runId: textOf(item.runId), threadId: linkThread(textOf(item.runId) ?? undefined),
        detail: { queueId: decodePathSegment(context.params.queueId ?? "", "queue id"), itemId: textOf(item.id), ...(operationId === "reviewAnnotationQueueItem" ? { feedback: Array.isArray(body.feedback) ? body.feedback.length : 0 } : {}) } };
    }
    case "createAnnotationQueue": case "deleteAnnotationQueue": case "addAnnotationQueueItems": case "removeAnnotationQueueItem":
      return { action: "write", operationId, summary: OTHER_WRITES[operationId]!, runId: null, threadId: null,
        detail: { queueId: textOf(body.id) ?? (isObject(body.queue) ? textOf(body.queue.id) : null) ?? decodePathSegment(context.params.queueId ?? "", "queue id"),
          ...(operationId === "removeAnnotationQueueItem" ? { itemId: textOf(body.id) } : {}),
          ...(operationId === "addAnnotationQueueItems" ? { added: typeof body.added === "number" ? body.added : null } : {}) } };
    // A chat send, edit or retry starts a run: its receipt is filed under that run (the answer's id), so the run record of
    // the turn it started says who started it, and a retry names the run it repeats in its detail, not on that run. It
    // stays a "write" (a run start would change what a share link may read).
    case "sendChatMessage": case "editChatMessage": case "retryChatReply": {
      const started = textOf(body.id) ?? runParam ?? null;
      return { action: "write", operationId, summary: OTHER_WRITES[operationId]!, runId: started,
        threadId: threadParam ?? textOf(body.threadId) ?? linkThread(started ?? undefined),
        detail: { status, ...(operationId === "retryChatReply" && runParam !== undefined ? { retriedRunId: runParam } : {}) } };
    }
    default:
      return { action: "write", operationId, summary: OTHER_WRITES[operationId] ?? "Made a change in Studio", runId: runParam ?? null,
        threadId: threadParam ?? linkThread(runParam), detail: { status } };
  }
}

/** The run-control record a control route's answer carries (`omega.run-control/v1`), for its receipt's detail. */
function runControlOf(body: JsonObject): JsonObject {
  const control = Object.hasOwn(body, "control") ? body.control : undefined;
  return isObject(control) && Object.hasOwn(control, "schema") && control.schema === "omega.run-control/v1" ? { control } : {};
}

function breakpointWords(breakpoints: JsonObject): string {
  const list = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
  const before = list(breakpoints.before);
  const after = list(breakpoints.after);
  if (before.length === 0 && after.length === 0) return "Cleared the turn's pause points";
  const parts = [...(before.length > 0 ? [`before ${before.join(", ")}`] : []), ...(after.length > 0 ? [`after ${after.join(", ")}`] : [])];
  return `Set pause points ${parts.join(" and ")}`;
}

function bodyValue(raw: string): JsonValue {
  try { return JSON.parse(raw || "{}") as JsonValue; } catch { return { unparsed: raw }; }
}

// The request again, with the body already read: the route reads it (or drains it) as if it were the original.
function replayableRequest(original: IncomingMessage, raw: string): IncomingMessage {
  const stream = Readable.from(raw === "" ? [] : [Buffer.from(raw)]);
  return Object.assign(stream, {
    headers: { ...original.headers, "content-length": String(Buffer.byteLength(raw)) },
    rawHeaders: original.rawHeaders, method: original.method, url: Object.hasOwn(original, "url") ? original.url : undefined, socket: original.socket
  }) as unknown as IncomingMessage;
}
