// Starting a run through `/studio/v1`: one concern. A stateful run belongs to a thread (and runs the
// thread's entry, with the thread id as its session; only non-Omega-Agents entries may override it); a stateless run belongs
// to none. Either one waits for the run by default (200), or answers 202 at its first event with
// `Prefer: respond-async` (a background run; `GET /runs/{id}/join` waits for it). The run's link and its
// Idempotency-Key are written at its first event, before anyone can see it, so a replayed key returns this
// run and never starts a second one. The request's run policy applies first: a busy thread's multitask
// strategy (runs/multitask.ts), then a run that must wait (a delay, an enqueue, no free slot) is accepted
// `queued` with its id at once (runs/schedule.ts); its durability and on-disconnect are kept with it. A thread
// start holds the thread's admission (thread-admission.ts) from the busy check until the new run is linked, so
// two starts on one thread never both read it idle. A thread run that names no strategy gets the server's
// default (`omega serve`: enqueue), and the run's policy records the strategy that applied.

import { coerceStudioEntryInput } from "../project/entry-about.js";
import { withRequestConfigurable } from "./configurable-headers.js";
import { studioTrustedChannelRun } from "../http/body.js";
import type { IncomingMessage } from "node:http";
import { createId, extractTraceContext, formatTracestate, isTraceSampled, type JsonValue } from "@omega/core";
import {
  isStudioWebhookEndpointId, isStudioThreadId, STUDIO_RESPOND_EARLY, STUDIO_THREAD_HEADER, parseStudioRunWebhook, refuseProviderFileId, refuseMcpServers, type JsonObject, StudioProtocolError, studioStepLimitOf,
  type StudioCronRunRequest, type StudioEntryRunRequest, type StudioRunPolicy, type StudioRunWebhook
} from "@omega/studio-protocol";
import { keepReplicaIncarnation, startStudioExecution, type StudioExecutionContext } from "../run-execution.js";
import { assertAdapterBreakpoints, assertStudioBreakpoints } from "../runs/breakpoint-source.js";
import { applyMultitaskStrategy, busyRunsOf } from "../runs/multitask.js";
import { studioScheduler } from "../runs/schedule.js";
import type { StudioStoredRunPolicy } from "../runs/durability.js";
import { withStudioPreset } from "../presets/resolve.js";
import { assertServerChatTurn } from "../chat/server-turns.js";
import { studioPresetDecisions } from "../presets/decision.js";
import { assertOmegaAgentSessionActive, isOmegaAgentWorkflow, omegaAgentExpectedRevision, validateOmegaAgentAdmission } from "../chat/omega-agent-admission.js";
import { isBridgeRollbackWorkflow, isBridgeWorkflow } from "@omega/studio-adapter-bridge";
import type { StudioRouteContext, StudioServerState } from "../routes/route.js";
import { followStudioRunClient } from "../stream/modes/disconnect.js";
import { idempotencyFingerprint, idempotencyKeyOf } from "./idempotency.js";
import { studioRunStarter } from "./run-starter.js";
import { admitOnThread, assertBridgeThreadActive, type ThreadRelease } from "./thread-admission.js";
import { assertStudioThreadStateSeed, interruptSeed, readThreadStateSeed, withStudioThreadState } from "./thread-state-seed.js";
import { threadCheckpointOf } from "./thread-checkpoint.js";
import { threadHead } from "./thread-head.js";
import { clientGone, joinStudioRun } from "./run-join.js";
import { readRunViewWithRecord } from "../summary/run-record.js";
import { threadFromRecords } from "./thread-lookup.js";
import type { StudioThreadRow } from "./thread-store.js";
import { threadIdUnavailable } from "./deleted-thread-ids.js";
import { stampedMetadata, studioProjectScope, studioThreadCreateDecision, studioThreadScope, studioThreadStamp, studioCheckpointReadDecision } from "./thread-stamp.js";
import { sqliteWrite } from "../store/sqlite.js";
import { studioServerAuthUser, withStudioServerAuthUser } from "../receipts/auth-user.js";
import { withStudioAskHandleBinding } from "../runs/ask-handle-scope.js";
import { acceptAdmissionTicket, REVISION_TICKET_HEADER } from "../store/revision-tickets.js";
import { linkKeptPauseThread } from "./kept-pause-thread.js";
import { studioTracingProjects } from "../projects/store.js";
import { sqliteRunProjectMap } from "../projects/run-projects.js";

export function prefersAsync(req: IncomingMessage): boolean {
  return prefers(req, "respond-async");
}

/** A start that waits for its run and asks for its response head as soon as the run exists (`Prefer: respond-early`). */
export function prefersEarly(req: IncomingMessage): boolean {
  return prefers(req, STUDIO_RESPOND_EARLY);
}

function prefers(req: IncomingMessage, token: string): boolean {
  const value = req.headers.prefer;
  return typeof value === "string" && value.split(",").some((part) => part.trim().toLowerCase() === token);
}

/** The thread a route names, or 404. */
export function threadFromState(state: StudioServerState, threadId: string): StudioThreadRow {
  const thread = state.devStore.threads.get(threadId);
  if (thread === undefined) throw new StudioProtocolError("thread_not_found", `No thread has the id ${JSON.stringify(threadId)}`, 404, { threadId });
  return thread;
}

/** On a run store URL: a deleted thread's id (in the run store) or a deleted Omega Agents session's (in the local file), as createThread checks. */
async function idUnavailableOnRunStore(state: StudioServerState, threadId: string): Promise<boolean> {
  return await state.devStore.records.threads.deletedId(threadId) || threadIdUnavailable(state.devStore.sqlite, threadId);
}

// Where a run start reads its thread: on a run store URL the threads are in the run store (Postgres), where createThread
// wrote them, and the dev store's SQLite thread table is empty, so a start reads `records.threads` (threadFromRecords)
// with a promise. Without a URL it reads the SQLite file at once, with no await, exactly as before.

/**
 * The thread an `ifNotExists: "create"` run will create with its run, as createThread would create it (same id rules,
 * same stamp); it is stored only when the run is (its first event, or its queued row), so a refused start leaves none.
 * `deletedOnRunStore`: on a run store URL, whether the run store records the id as a deleted thread's (the caller reads it).
 */
function threadToCreate(context: StudioRouteContext, threadId: string, deletedOnRunStore = false): StudioThreadRow {
  if (!isStudioThreadId(threadId)) {
    throw new StudioProtocolError("invalid_request", "threadId must be 1–128 ASCII id characters, without a leading dot or dash", 400, { field: "threadId" });
  }
  if (deletedOnRunStore || threadIdUnavailable(context.state.devStore.sqlite, threadId)) throw new StudioProtocolError("thread_exists", "The thread id is unavailable", 409, { threadId });
  const at = new Date().toISOString();
  return { id: threadId, entryId: null, name: threadId, metadata: stampedMetadata({}, studioThreadStamp(context)), model: null, createdAt: at, updatedAt: at };
}

/**
 * Where a stateless request runs once its `onCompletion` is read: `keep` is a run on a NEW thread created with it (the
 * thread run's `ifNotExists: "create"`, so ownership, stamp, scope, the front's threads:create decision and the receipt
 * are exactly a creating thread run's); anything else is the stateless run it was, with no thread.
 */
export function statelessPlacement(request: StudioEntryRunRequest): { readonly threadId: string | null; readonly request: StudioEntryRunRequest } {
  const { onCompletion, ...rest } = request;
  if (onCompletion !== "keep") return { threadId: null, request: rest };
  return { threadId: createId("thread"), request: { ...rest, ifNotExists: "create" } };
}

/**
 * Under `omega serve` a keep creates a thread only with the front's threads:create decision, which the front makes only for
 * a body it read (JSON with a Content-Length, at most 1 MiB). Without it the keep is refused here, before any run of a batch
 * starts, in words that say what to send, never as a late "thread not found".
 */
export function assertKeepDecided(context: Pick<StudioRouteContext, "req" | "state">, requests: readonly StudioEntryRunRequest[]): void {
  if (!requests.some((request) => request.onCompletion === "keep") || studioThreadCreateDecision(context) !== false) return;
  throw new StudioProtocolError("invalid_run", "onCompletion keep needs a JSON body with a Content-Length of at most 1 MiB, so the server can check threads:create first", 400, { field: "onCompletion" });
}

/**
 * Starts a run (stateful when `threadId` is given) and answers for it. `body` is the parsed request body;
 * `rerunOf` names the run a "Run again" repeats. `recorded` is told the new run's id once its run-index row exists
 * (its first event, or its queued row), so a row that names the run (its lineage) can be written then.
 */
export async function startStudioV1Run(
  context: StudioRouteContext, threadId: string | null, request: StudioCronRunRequest, body: JsonValue, rerunOf?: string,
  recorded?: (runId: string) => void
): Promise<void> {
  const { req, reply, state, url } = context;
  // Only a run the serve's own channel client starts may say it waited for a deployment stop (`channelHeldByStop`), who sent
  // the message (`channelStartedBy`) or how Slack delivered it (`channelDelivery`), which the run view shows; every other
  // start, a rerun included, drops them.
  if (rerunOf !== undefined || !studioTrustedChannelRun(context)) request = withoutChannelHeld(request);
  // Before any idempotency record, thread, queue row or 202: a rerun or chat retry rebuilds its input from stored values.
  refuseProviderFileId(request);
  state.controls.deploymentStop.assertRunning();
  // Every start funnels here: a request, a stored cron request or a chat or rerun body that carries MCP servers never starts.
  refuseMcpServers(request);
  // A chat turn's input carries the history its model is given: only the chat routes build one (chat/server-turns.ts).
  assertServerChatTurn(request.input);
  if (threadId === null && Object.hasOwn(request, "checkpointId")) throw new StudioProtocolError("invalid_run", "checkpointId needs a thread run; a stateless run has no checkpoints", 400, { field: "checkpointId" });
  const background = prefersAsync(req);
  // Only a start that waits and asks for it sends its head early; without it the status says how the run went.
  const early = !background && prefersEarly(req);
  const key = idempotencyKeyOf(req.headers);
  const createsThread = Object.hasOwn(request, "ifNotExists") && request.ifNotExists === "create";
  if (createsThread && threadId === null) throw new StudioProtocolError("invalid_run", "ifNotExists create needs a thread run; a stateless run has no thread", 400, { field: "ifNotExists" });
  // In omega serve only the front's threads:create decision lets a run create; a thread that appeared after it is refused.
  const decided = createsThread ? studioThreadCreateDecision(context) : undefined;
  const external = state.devStore.runStoreExternal;
  const exists = threadId !== null && (external ? await state.devStore.records.threads.get(threadId) : state.devStore.threads.get(threadId)) !== undefined;
  if (exists && decided === true) {
    // A keyed retry of the request that created the thread (it raced it through the front) replays that request's run.
    if (key !== undefined) {
      const begun = await state.devStore.records.idempotency.begin(key, idempotencyFingerprint(req.method ?? "POST", url.pathname, body));
      if (begun.kind === "replay") {
        context.res.setHeader("idempotent-replayed", "true");
        await answerStudioRun(context, begun.resourceId, background);
        return;
      }
      await state.devStore.records.idempotency.abandon(key);
    }
    throw new StudioProtocolError("thread_exists", "The thread was created while this run started; send it again", 409, { threadId });
  }
  let creating = createsThread && threadId !== null && !exists && decided !== false;
  let thread = threadId === null ? undefined : creating ? threadToCreate(context, threadId, external && await state.devStore.records.threads.deletedId(threadId))
    : external ? await threadFromRecords(state, threadId) : threadFromState(state, threadId);
  const entryId = runEntry(state, thread, request.entry);
  const { traceparent, tracestate } = extractTraceContext(req.headers);
  const traceState = formatTracestate(tracestate);
  const served = executionContext(state, entryId), execution = keepReplicaIncarnation<StudioExecutionContext>({
    ...served, // A queued run stamps the incarnation current when it starts: the copy keeps the live accessor.
    ...(traceparent === undefined ? {} : { traceParent: {
      traceId: traceparent.traceId, spanId: traceparent.parentId, sampled: isTraceSampled(traceparent),
      ...(traceState === "" ? {} : { traceState })
    } })
  }, served);
  // A webhook nothing here could deliver is refused before anything starts, never accepted and dropped.
  const runWebhook = deliverableWebhook(state, request, execution.fixture.workflow.id, rerunOf !== undefined);
  // An Omega Agents thread is exactly one harness session. Refuse before idempotency, queueing or
  // multitask cancellation can change anything; stateless runs cannot write a thread's session either.
  const sessionId = Object.hasOwn(request, "sessionId") ? request.sessionId : undefined;
  if (rerunOf !== undefined && Object.hasOwn(request, "multitaskStrategy") && request.multitaskStrategy === "interrupt") {
    throw new StudioProtocolError("invalid_run", "Run again cannot use multitask interrupt; send a new input instead", 409);
  }
  const omegaAgent = isOmegaAgentWorkflow(execution.fixture.workflow);
  if (omegaAgent) {
    if (Object.hasOwn(request, "multitaskStrategy") && request.multitaskStrategy === "rollback") {
      throw new StudioProtocolError("invalid_run", "Omega Agents sessions are append-only; use interrupt instead of rollback", 409);
    }
    assertOmegaAgentSessionActive(execution, { input: request.input, ...(sessionId === undefined ? (threadId === null ? {} : { sessionId: threadId }) : { sessionId }) });
    if (rerunOf !== undefined && (sessionId !== undefined || threadId !== null)) {
      throw new StudioProtocolError("invalid_run", "Omega Agents sessions are append-only; a named session cannot be replayed", 409);
    }
    if (sessionId !== undefined) {
      if (threadId !== null && sessionId !== threadId) {
        throw new StudioProtocolError("invalid_run", "An Omega Agents thread run must use the thread id as its sessionId", 409);
      }
      if (threadId === null && (external ? await state.devStore.records.threads.get(sessionId) : state.devStore.threads.get(sessionId)) !== undefined) {
        throw new StudioProtocolError("invalid_run", "This Omega Agents session belongs to an existing thread; send the run through that thread", 409);
      }
    }
  }
  const bridge = isBridgeWorkflow(execution.fixture.workflow);
  // A native LangGraph bridge entry's process rolls a thread run back itself (LangGraph rollback); other bridges cannot.
  const bridgeRollback = isBridgeRollbackWorkflow(execution.fixture.workflow);
  const fromThreadState = Object.hasOwn(request, "fromThreadState") && request.fromThreadState === true;
  if (fromThreadState && (thread === undefined || omegaAgent || bridge)) {
    throw new StudioProtocolError("invalid_run", "fromThreadState requires a native workflow thread, not a stateless run or an append-only agent session", 400);
  }
  if (bridge) {
    const sessionIsThread = external && threadId === null && sessionId !== undefined ? await state.devStore.records.threads.get(sessionId) !== undefined : undefined;
    assertBridgeRunAppends(state, threadId, sessionId, request, rerunOf, bridgeRollback, sessionIsThread);
  }
  if (request.breakpoints !== undefined) {
    assertAdapterBreakpoints(execution.fixture.workflow, request.breakpoints);
    assertStudioBreakpoints(execution.fixture.workflow, request.breakpoints);
  }
  // A step limit the run asks for is checked before anything starts (loops.ts: a whole number from 1 to 10000).
  studioStepLimitOf(request.metadata);
  // A tracing project the run names (its id or exact name) must exist before anything starts; a rerun keeps its run's own unless it names another.
  // Under a scope (omega serve) only a project stamped into it is found: another scope's and an unstamped one are the unknown-project 404.
  const projects = studioTracingProjects(state.devStore), projectScope = studioProjectScope(context) ?? studioThreadScope(context);
  // A run that names a project, or reruns one that may have one, sweeps the projects past their restore window first (projects/store.ts).
  if (request.project !== undefined || rerunOf !== undefined) await projects.sweep();
  const project = request.project === undefined ? undefined : projects.resolve(request.project, projectScope);
  if (request.project !== undefined && project === undefined) throw new StudioProtocolError("project_not_found", `tracing project ${request.project} was not found`, 404, { field: "project" });
  const rerunProject = rerunOf === undefined ? undefined : await projects.projectOf(rerunOf);
  // A rerun keeps its run's project only while that project still has a row: a tag left for a deleted one is not copied.
  const tagged = project?.id ?? (rerunProject !== undefined && projects.get(rerunProject) !== undefined && projects.covered(rerunProject, projectScope) ? rerunProject : undefined);
  // A keyed replay answers before the seed is read, so the checkpoint's read decision is applied before it too.
  if (thread !== undefined && !creating && Object.hasOwn(request, "checkpointId")) await withoutReadDecision(context, thread.id, request.checkpointId!);
  const {
    entry: _entry, project: _project, fromThreadState: _fromThreadState, checkpointId: _checkpointId, ifNotExists: _ifNotExists, onCompletion: _onCompletion, multitaskStrategy: asked, onDisconnect, afterSeconds, durability, streamMode, streamSubgraphs, streamResumable,
    webhook: _webhook, webhookContext: _webhookContext, ...rawRunRequest
  } = request;
  const coercedInput = coerceStudioEntryInput(rawRunRequest.input, state.entries.get(entryId)?.inputSchema, state.executions.get(entryId)?.fixture.workflow);
  const runRequest = coercedInput === rawRunRequest.input ? rawRunRequest : { ...rawRunRequest, input: coercedInput };
  // A preset stored earlier can carry a provider file id: the merged request is refused before an idempotency record, a thread change or a
  // multitask action. Any other preset error stays where it was, so a keyed replay still answers first.
  let merged: StudioEntryRunRequest | undefined;
  try { merged = withStudioPreset(state, entryId, runRequest, thread?.model, studioThreadScope(context), studioPresetDecisions(context)); } catch { merged = undefined; }
  if (merged !== undefined) refuseProviderFileId(merged);
  if (key !== undefined) {
    const begun = await state.devStore.records.idempotency.begin(key, idempotencyFingerprint(req.method ?? "POST", url.pathname, body));
    if (begun.kind === "replay") {
      context.res.setHeader("idempotent-replayed", "true");
      await answerStudioRun(context, begun.resourceId, background);
      return;
    }
  }
  const defaultStrategy = (omegaAgent || (bridge && !bridgeRollback)) && state.defaultMultitaskStrategy === "rollback" ? "reject" : state.defaultMultitaskStrategy;
  const multitaskStrategy = asked ?? (thread === undefined ? undefined : defaultStrategy);
  const policy: StudioRunPolicy = {
    ...(multitaskStrategy === undefined ? {} : { multitaskStrategy }), ...(onDisconnect === undefined ? {} : { onDisconnect }),
    ...(afterSeconds === undefined ? {} : { afterSeconds }), ...(durability === undefined ? {} : { durability }),
    // Stream options are recorded with the run and reported in its policy; they are not part of the request the run executes.
    ...(streamMode === undefined ? {} : { streamMode }), ...(streamSubgraphs === undefined ? {} : { streamSubgraphs }),
    ...(streamResumable === undefined ? {} : { streamResumable })
  };
  // Who started it (run-starter.ts), stamped into its policy with the run.
  const startedBy = studioRunStarter(context, request, rerunOf !== undefined);
  let runId: string | undefined;
  let release: ThreadRelease | undefined;
  // A start that waits for its run and asks for it (`Prefer: respond-early`) names the run as soon as it exists, in the
  // response head (LangGraph's clients read the run from the head while it goes on); the body is the run as it ended, or
  // the error document when it cannot be answered (StudioReply.error). Any other start answers once.
  const announce = (id: string, status: "running" | "queued"): void => {
    if (!early) return;
    try { reply.head(200, startedHead(id, threadId), { id, entryId, threadId, status }); } catch { /* the answer below still names the run */ }
  };
  // The seed of an EARLIER checkpoint, captured before the strategy: a finished checkpoint never changes.
  let explicitSeed: JsonObject | undefined;
  try {
    // The run preset (named, or the entry's default) goes into the run's metadata before anything starts, and
    // before the multitask strategy touches the thread's other runs: a request it refuses changes nothing.
    const presetScope = studioThreadScope(context), presetDecisions = studioPresetDecisions(context);
    let preset = withStudioPreset(state, entryId, runRequest, thread?.model, presetScope, presetDecisions);
    refuseProviderFileId(preset);
    if (thread !== undefined) {
      release = await admitOnThread(state.devStore, thread.id, Object.hasOwn(execution, "runtime") ? execution.runtime : undefined);
      // A delete may have held admission while this start waited; a thread to create must still be absent.
      if (!creating) { if (external) await threadFromRecords(state, thread.id); else threadFromState(state, thread.id); }
      else if (decided === undefined && (external ? await state.devStore.records.threads.get(thread.id) : state.devStore.threads.get(thread.id)) !== undefined && !(external ? await idUnavailableOnRunStore(state, thread.id) : threadIdUnavailable(state.devStore.sqlite, thread.id))) {
        // Outside omega serve, a run that lost the race to create its thread runs on the thread the winner created,
        // exactly as a run on an existing thread (its entry, its model, the multitask strategy).
        const winner = external ? await threadFromRecords(state, thread.id) : threadFromState(state, thread.id);
        // Its entry was resolved for a new thread; one the winner's thread does not run is the retryable refusal.
        if (runEntry(state, winner, request.entry) !== entryId) {
          throw new StudioProtocolError("thread_exists", "The thread was created while this run started; send it again", 409, { threadId: thread.id });
        }
        creating = false;
        thread = winner;
        preset = withStudioPreset(state, entryId, runRequest, thread.model, presetScope, presetDecisions);
        refuseProviderFileId(preset);
      } else if ((external ? await state.devStore.records.threads.get(thread.id) : state.devStore.threads.get(thread.id)) !== undefined || (external ? await idUnavailableOnRunStore(state, thread.id) : threadIdUnavailable(state.devStore.sqlite, thread.id))) {
        throw new StudioProtocolError("thread_exists", "The thread was created or deleted while this run started; send it again", 409, { threadId: thread.id });
      }
      if (bridge) assertBridgeThreadActive(state.project.root, entryId, thread.id);
      // A checkpoint is resolved in THIS thread's runs only, under admission and before the multitask strategy runs.
      if (Object.hasOwn(request, "checkpointId")) explicitSeed = await earlierCheckpointSeed(context, thread.id, request, { omegaAgent, bridge });
    }
    // Validate before destructive cancellation, but capture afterwards: interrupt keeps the final
    // checkpoint, rollback reads the newest surviving run. Reject keeps the strategy's own refusal.
    const seeding = fromThreadState && explicitSeed === undefined;
    const seedEvidence = explicitSeed !== undefined || seeding ? { threadStateSeeded: true as const } : {};
    const destructiveSeed = seeding && (multitaskStrategy === "interrupt" || multitaskStrategy === "rollback");
    const seedAfterStrategy = destructiveSeed || (seeding && multitaskStrategy === "reject");
    const seedPlan = destructiveSeed ? await assertStudioThreadStateSeed(state, thread!.id, multitaskStrategy) : undefined;
    const deferredSeed = seeding && multitaskStrategy === "enqueue" && (await busyRunsOf(state, thread!.id)).length > 0;
    const presetted = explicitSeed !== undefined ? { ...preset, metadata: { ...preset.metadata, threadState: explicitSeed } }
      : seeding && !seedAfterStrategy && !deferredSeed ? await withStudioThreadState(state, thread!.id, preset) : preset;
    let sessioned = threadId === null || presetted.sessionId !== undefined ? presetted : { ...presetted, sessionId: threadId };
    // The run's `durability` also reaches a LangGraph bridge entry's process, which then persists its own checkpoints that way;
    // a preset's or the request's own metadata.durability wins.
    const lang = state.entries.get(entryId);
    if (durability !== undefined && lang?.kind === "bridge" && lang.framework === "langgraph" && !Object.hasOwn(sessioned.metadata ?? {}, "durability")) {
      sessioned = { ...sessioned, metadata: { ...sessioned.metadata, durability } };
    }
    // Only interrupt has a destructive pre-dispatch effect. Prove both history and revision evidence
    // before cancellation, including the still-running tail's admission. Its final snapshot is checked
    // again at dispatch; deferred enqueue requests validate against the then-current tail instead.
    if (multitaskStrategy === "interrupt") {
      await validateOmegaAgentAdmission(execution, sessioned);
      await omegaAgentExpectedRevision(execution, sessioned, { allowRunningTail: true });
    }
    const { afterThread, cancelled } = thread === undefined ? { afterThread: false, cancelled: [] } : await applyMultitaskStrategy(
      state, thread.id, multitaskStrategy, () => state.controls.deploymentStop.assertRunning()
    );
    if (seedAfterStrategy) sessioned = await withStudioThreadState(state, thread!.id, sessioned, {
      afterMultitask: cancelled, ...(seedPlan === undefined ? {} : seedPlan.kind === "rollback" ? { threadState: seedPlan.threadState }
        : { threadState: await interruptSeed(state, thread!.id, seedPlan, cancelled) }) });
    const askExecution = withStudioAskHandleBinding(context, execution, threadId);
    const askPrincipal = askExecution.askHandles?.userId;
    const record = (id: string, extra: Partial<StudioStoredRunPolicy> = {}) => {
      const createdAt = new Date().toISOString();
      release?.bind(id); // A durable thread hold names this run, not the random attempt that took it.
      // The webhook first: it is in place before anything can end the run and queue its notice.
      if (runWebhook !== undefined) state.devStore.policies.setWebhook(id, runWebhook);
      const stored: StudioStoredRunPolicy = { runId: id, ...policy, ...seedEvidence, ...(rerunOf === undefined ? {} : { rerunOf }), ...(startedBy === undefined ? {} : { startedBy }), ...extra,
        ...(askPrincipal === undefined ? {} : { askPrincipal }), createdAt };
      // A thread this run creates is written with the run's link, both or neither. On a run store URL (Postgres) the
      // same three writes are one transaction there, and the policy and key are written after it.
      if (state.devStore.runStoreExternal) {
        // On a run store URL the Postgres store builds the run's notices, so it keeps the webhook beside the run (the policy keeps its own copy).
        const named = runWebhook === undefined ? undefined : state.devStore.records.notices.setWebhook?.(id, runWebhook);
        const create = creating ? { ...thread!, entryId, createdAt, updatedAt: createdAt } : undefined;
        const bind = !creating && thread !== undefined && thread.entryId === null ? { threadId: thread.id, entryId } : undefined;
        const link = { runId: id, threadId, entryId, createdAt };
        // The run's tracing project is written in the same transaction as its link (either path below): a run is never linked
        // without its tag, nor tagged unlinked.
        const thread_ = ((recorded) => Object.keys(recorded).length === 0 ? undefined : recorded)(
          { ...(create !== undefined ? { create } : bind !== undefined ? { bindEntry: bind } : {}), ...(tagged === undefined ? {} : { projectId: tagged }) });
        const index = state.devStore.runStore.index;
        const runtime = Object.hasOwn(execution, "runtime") ? execution.runtime : undefined;
        // A managed runtime: the link, the thread reservation's new name and the front's admission ticket are one transaction under
        // the deployment's revision lock (the SQLite path's one write above); the reservation is renamed only when this start held it.
        const ticket = req.headers[REVISION_TICKET_HEADER];
        // The run's policy is a row of the run store: it is written in the same transaction as the link (the managed one included),
        // so a server that reads the run reads the policy it was started with. This file keeps its own copy for what only this server reads.
        const admitted = runtime === undefined || index.recordAdmittedRun === undefined ? undefined : (): Promise<void> => {
          const admission = release?.held();
          return index.recordAdmittedRun!({ runtime, link, ...(thread_ === undefined ? {} : { thread: thread_ }), ...(admission === undefined ? {} : { admission }),
            ...(typeof ticket === "string" ? { ticket } : {}), policy: stored }).then((renamed) => { if (renamed) release?.bound(id); });
        };
        return Promise.resolve(named).then(() => admitted === undefined ? state.devStore.records.threads.recordRun(link, thread_, stored) : admitted()).then(async () => {
          state.devStore.policies.set(stored);
          if (key !== undefined) await state.devStore.records.idempotency.attach(key, "run", id);
        });
      }
      sqliteWrite(state.devStore.sqlite, () => {
        if (creating && state.devStore.threads.get(thread!.id) === undefined) {
          state.devStore.threads.create({ ...thread!, entryId, createdAt, updatedAt: createdAt });
        } else if (thread !== undefined && thread.entryId === null) state.devStore.threads.bindEntry(thread.id, entryId);
        state.devStore.threads.link({ runId: id, threadId, entryId, createdAt });
        // Acceptance consumes the front's admission ticket in this same write.
        const ticket = req.headers[REVISION_TICKET_HEADER];
        if (typeof ticket === "string" && Object.hasOwn(execution, "runtime") && execution.runtime !== undefined) acceptAdmissionTicket(state.devStore.sqlite, execution.runtime, ticket, id);
        // The run's tracing project, in this same write as its link.
        if (tagged !== undefined) sqliteRunProjectMap(state.devStore.sqlite).tag(id, tagged);
      });
      state.devStore.policies.set(stored);
      if (key !== undefined) state.devStore.idempotency.attach(key, "run", id);
    };
    const scheduler = studioScheduler(state, startStudioExecution);
    if (deferredSeed || scheduler.mustWait({ ...(afterSeconds === undefined ? {} : { afterSeconds }), afterThread })) {
      // Accepted now, started later: the run has its id, row, link and policy from this moment.
      const queuedId = createId("workflow_run");
      const queuedStamp = threadId === null && bridge ? studioThreadStamp(context) : undefined;
      const createdAt = new Date().toISOString();
      const startAfter = afterSeconds === undefined || afterSeconds === 0 ? undefined : Date.now() + afterSeconds * 1000;
      await scheduler.enqueue({
        runId: queuedId, threadId, createdAt, execution: askExecution, request: sessioned, afterThread,
        ...(durability === undefined ? {} : { durability }), ...(startAfter === undefined ? {} : { startAfter })
      }, () => record(queuedId, {
        queuedBy: { pid: process.pid, server: execution.server, ...(execution.incarnation === undefined ? {} : { incarnation: execution.incarnation }) },
        ...(threadId === null && bridge && queuedStamp !== undefined ? { keptStamp: queuedStamp } : {}),
        ...(deferredSeed ? { seedFromThreadState: true } : {}),
        ...(startAfter === undefined ? {} : { startAfter: new Date(startAfter).toISOString() })
      }));
      runId = queuedId;
      release?.();
      recorded?.(runId);
      announce(queuedId, "queued");
    } else {
      // A request that waits for its run follows it from the run's first event (onDisconnect: cancel counts it).
      const waiting = background ? undefined : waitingRequest(context);
      // The stamp is stored with the run's policy at accept, as a queued run's is, so completion after a restart still has it (K3e).
      const immediateStamp = threadId === null && bridge ? studioThreadStamp(context) : undefined;
      const started = startStudioExecution(withStudioServerAuthUser(askExecution, studioServerAuthUser(context)), { kind: "run", request: sessioned }, {
        ...(durability === undefined ? {} : { durability }),
        threadId,
        onRunId: (id) => {
          runId = id;
          const after = () => { recorded?.(id); release?.(); waiting?.follow(id); announce(id, "running"); };
          const written = record(id, immediateStamp === undefined ? {} : { keptStamp: immediateStamp });
          if (written !== undefined) return written.then(after);
          after();
        }
      });
      // A run that never reaches its first event releases the thread when its start fails. (Both handlers are
      // functions: a rejection must never be left unhandled, which would end the server's process.)
      void started.started.then(() => release?.(), () => release?.());
      // A stateless bridge run that ended at interrupt() kept its pause as a thread: give it a stamped row (K3b, K3-A1).
      const keptStamp = immediateStamp;
      const linkKept = () => { if (threadId === null && bridge && runId !== undefined) linkKeptPauseThread(state, runId, keptStamp); };
      if (background) { await started.started; void started.completed.then(linkKept, () => undefined); }
      else { try { await started.completed; linkKept(); } finally { waiting?.done(); } }
    }
  } catch (error) {
    // The run's own error is the answer: a key store that fails here must not replace it (the key expires on its own).
    if (key !== undefined && runId === undefined) await state.devStore.records.idempotency.abandon(key).catch(() => undefined);
    else if (key !== undefined) await state.devStore.records.idempotency.complete(key, background ? 202 : 200).catch(() => undefined);
    throw error;
  } finally {
    release?.();
  }
  if (key !== undefined) await state.devStore.records.idempotency.complete(key, background ? 202 : 200);
  await answerStudioRun(context, runId!, background);
}

/** `request` without `metadata.channelHeldByStop`, `metadata.channelStartedBy` and `metadata.channelDelivery`. */
function withoutChannelHeld<T extends StudioCronRunRequest>(request: T): T {
  const metadata = request.metadata;
  if (metadata === undefined || !["channelHeldByStop", "channelStartedBy", "channelDelivery"].some((key) => Object.hasOwn(metadata, key))) return request;
  const { channelHeldByStop: _held, channelStartedBy: _who, channelDelivery: _delivery, ...rest } = metadata;
  return { ...request, metadata: rest };
}

/**
 * `startStudioV1Run` with langgraph.json `http.configurable_headers` applied: the request's selected headers reach a LangGraph
 * bridge run's configurable through the async context, never through the run request that is stored. A run that starts later
 * (a queued run) has no request to copy from.
 */
export function startStudioV1RunFromRequest(
  context: StudioRouteContext, threadId: string | null, request: StudioEntryRunRequest, body: JsonValue, rerunOf?: string,
  recorded?: (runId: string) => void
): Promise<void> {
  return withRequestConfigurable(context.req.headers, context.state.configurableHeaders, () => startStudioV1Run(context, threadId, request, body, rerunOf, recorded));
}

// The words of the run events contract for a server that sends no run events (section 3.7).
const WEBHOOK_UNAVAILABLE = "Run webhooks are not available on this deployment. They are delivered by Future AGI: deploy this agent on Future AGI to use them, or send the run again with \"webhook\": null.";
const WEBHOOK_REVISION_UNAVAILABLE = "Run webhooks are off: OMEGA_DEPLOY_REVISION is missing or invalid, so run events are disabled. Set it, or send webhook null.";
const ENDPOINT_ID_UNAVAILABLE = "This server cannot use a webhook endpoint id (whep_...) because endpoint ids are resolved by Future AGI and this server sends no run events; send the run without webhook and webhookContext.";
const DIRECT_ENDPOINT_ID_REFUSED = "This server sends a run's webhook straight to its https URL, so it cannot use a webhook endpoint id (whep_...), which only Future AGI resolves. Send the run again with an https webhook URL.";
const RERUN_WEBHOOK_UNAVAILABLE = "Run events are not available on this deployment, so this rerun cannot send its webhook. Send it again with \"webhook\": null.";
// A rerun keeps its run's webhook unless it sends `"webhook": null`; a run that still names a context names something to
// deliver, so the context goes too.
const WORKFLOW_ID_REFUSED = "This run cannot send its webhook because its workflow id is not 1 to 200 letters, digits or the characters _ . : -, as run events require; rename the workflow, or send the run again with \"webhook\": null and without webhookContext.";
/** The workflow ids a run notice carries (its `run.workflow_id`): the run events route refuses a notice with any other. */
const NOTICE_WORKFLOW_ID = /^[A-Za-z0-9_.:-]{1,200}$/;

/**
 * Any checkpoint but the thread's current head copies state the caller may not be allowed to read, so under omega serve it
 * needs the front's thread-read decision as well. Without it only the exact head (an ordinary run) goes on, read here in the
 * same step that seeds; an unknown, stale or foreign id is refused like an earlier one, and nothing about it is looked up.
 * Returns true for that head, false when the decision allows (or outside serve), and throws the refusal otherwise.
 */
export async function withoutReadDecision(
  context: Pick<StudioRouteContext, "req" | "state">, threadId: string, checkpointId: string, what = "Starting a run from this checkpoint"
): Promise<boolean> {
  const decision = studioCheckpointReadDecision(context);
  if (decision === undefined || decision === "allowed") return false;
  const head = await threadHead(context.state, threadId);
  if (head !== undefined && head.view.checkpoints.at(-1)?.id === checkpointId) return true;
  throw decision === 404 ? new StudioProtocolError("not_found", "Not found", 404)
    : new StudioProtocolError("invalid_request", `${what} needs permission to read the thread's state`, 403);
}

/**
 * The seed of a run that names a checkpoint, or undefined when it names the thread's head (then the run is exactly the
 * same without it). An earlier checkpoint needs a new input, a native thread and an idle holder run.
 */
async function earlierCheckpointSeed(
  context: Pick<StudioRouteContext, "req" | "state">, threadId: string, request: StudioEntryRunRequest, kind: { readonly omegaAgent: boolean; readonly bridge: boolean }
): Promise<JsonObject | undefined> {
  const { state } = context;
  if (await withoutReadDecision(context, threadId, request.checkpointId!)) return undefined;
  const found = await threadCheckpointOf(state, threadId, request.checkpointId!, "seed");
  if (found.isHead) return undefined;
  if (Object.hasOwn(request, "fromThreadState") && request.fromThreadState === false) {
    throw new StudioProtocolError("invalid_run", "fromThreadState false cannot start from an earlier checkpoint", 400, { field: "checkpointId" });
  }
  if (kind.omegaAgent || kind.bridge) {
    throw new StudioProtocolError("checkpoint_not_forkable", "An append-only thread cannot start a run from an earlier checkpoint", 409, { checkpointId: found.checkpoint.id });
  }
  if (request.input === null) {
    throw new StudioProtocolError("invalid_run", "regenerate from an earlier checkpoint is not supported yet", 422, { field: "input" });
  }
  if ((await busyRunsOf(state, threadId)).includes(found.runId)) {
    throw new StudioProtocolError("thread_busy", "The run that holds this checkpoint is still running; wait for it to finish", 409, { threadId });
  }
  return readThreadStateSeed(state, threadId, found.runId, found.checkpoint.id);
}

/**
 * The run's webhook and context, when it names either. Only a server that sends run events delivers them (the run
 * events route forwards each notice to the webhooks of the deployment's workspace); any other server refuses the run
 * with 400 `webhook_unavailable` (a rerun, which carries its run's webhook, with a sentence of its own). A server that
 * sends run events refuses it the same way when the run's workflow id is not one a notice carries, since the route would
 * refuse every notice of the run. No refusal repeats the value.
 */
function deliverableWebhook(state: StudioServerState, request: StudioEntryRunRequest, workflowId: string, rerun: boolean): StudioRunWebhook | undefined {
  const webhook = parseStudioRunWebhook(request as unknown as Readonly<Record<string, unknown>>);
  if (webhook === undefined) return undefined;
  if (!state.devStore.notices.enabled) {
    const disabledReason = Object.hasOwn(state, "runEventsDisabledReason") ? state.runEventsDisabledReason : undefined;
    const byId = webhook.webhook !== null && isStudioWebhookEndpointId(webhook.webhook);
    const message = disabledReason === "invalid_revision" ? WEBHOOK_REVISION_UNAVAILABLE
      : rerun ? RERUN_WEBHOOK_UNAVAILABLE : byId ? ENDPOINT_ID_UNAVAILABLE : WEBHOOK_UNAVAILABLE;
    throw new StudioProtocolError("webhook_unavailable", message, 400);
  }
  if (!NOTICE_WORKFLOW_ID.test(workflowId)) throw new StudioProtocolError("webhook_unavailable", WORKFLOW_ID_REFUSED, 400);
  if (!state.devStore.notices.allowsWebhook(webhook.webhook)) {
    // Only a store in direct mode refuses here (central delivery allows everything), and it cannot resolve an endpoint id.
    if (webhook.webhook !== null && isStudioWebhookEndpointId(webhook.webhook)) throw new StudioProtocolError("webhook_unavailable", DIRECT_ENDPOINT_ID_REFUSED, 400);
    throw new StudioProtocolError("webhook_unavailable", "Direct callbacks require an HTTPS URL in this deployment's exact origin allowlist; endpoint IDs require central delivery.", 400);
  }
  return webhook;
}

/**
 * The headers a waiting start sends when its run exists: the run, and its thread when it has one. `Location` is the
 * one the finished answer carries (the serve front records an admitted start from it); once the head is sent, the
 * answer's own headers are not sent again.
 */
export function startedHead(runId: string, threadId: string | null): Record<string, string> {
  const run = `/studio/v1/runs/${encodeURIComponent(runId)}`;
  return { location: run, "content-location": run, ...(threadId === null ? {} : { [STUDIO_THREAD_HEADER]: threadId }) };
}

// 202 with the run as it is now, or (waiting for it first) 200 with the run as it ended. The request waiting
// for its run is one of the clients an `onDisconnect: cancel` run counts.
/** Answers for an existing run as a run start does: waits for it unless `background`, then its view (200, or 202 in the background). */
export async function answerStudioRun(context: StudioRouteContext, runId: string, background: boolean): Promise<void> {
  if (!background) {
    const release = followStudioRunClient(context.state, runId);
    try { await joinStudioRun(context.state, runId, clientGone(context.res)); } finally { release(); }
  }
  const view = await readRunViewWithRecord(context.state, runId);
  context.reply.json(background ? 202 : 200, view, { location: `/studio/v1/runs/${encodeURIComponent(runId)}` });
}

/**
 * The request that started a run and waits for it, as one of the run's followers: from the run's first event
 * until the request is answered or its client goes away (whichever comes first). A client gone before the
 * first event leaves as soon as the run has its id.
 */
export function waitingRequest(context: StudioRouteContext): { follow(runId: string): void; done(): void } {
  const gone = clientGone(context.res);
  let release: (() => void) | undefined;
  const done = () => { const leave = release; release = undefined; leave?.(); };
  gone.addEventListener("abort", done, { once: true });
  return {
    follow: (runId) => {
      release = followStudioRunClient(context.state, runId);
      // Never inside the first event's own emission: the cancel it may start runs on the next turn.
      if (gone.aborted) setImmediate(done);
    },
    done
  };
}

// A thread runs its own entry; a stateless run names one or gets the project's default.
function runEntry(state: StudioServerState, thread: StudioThreadRow | undefined, requested: string | undefined): string {
  if (thread?.entryId !== null && thread?.entryId !== undefined) {
    if (requested !== undefined && requested !== thread.entryId) {
      throw new StudioProtocolError("invalid_request", `Thread ${thread.id} runs entry ${thread.entryId}, not ${requested}`, 400,
        { threadId: thread.id, entryId: thread.entryId });
    }
    return thread.entryId;
  }
  const id = requested ?? state.defaultEntryId;
  if (id === undefined) throw new StudioProtocolError("invalid_request", "Name the entry to run: this project has no default runnable entry", 400);
  return id;
}

function executionContext(state: StudioServerState, entryId: string): StudioExecutionContext {
  const entry = state.entries.get(entryId);
  if (entry === undefined) throw new StudioProtocolError("entry_not_found", `No entry has the id ${JSON.stringify(entryId)}`, 404, { entryId });
  const context = state.executions.get(entryId);
  if (context !== undefined) return context;
  if (entry.body === undefined) {
    throw new StudioProtocolError("entry_unavailable", `Entry ${JSON.stringify(entryId)} failed to load: ${entry.loadError?.message ?? ""}`, 409, {
      entryId, loadError: { ...(entry.loadError ?? { code: "module_failed", message: "unknown error", hint: null }) }
    });
  }
  const reason = entry.kind === "agent"
    ? "its module exports no `app` (createOmega) to chat with the agent"
    : "its module exports no `app` (createOmega) to run its workflow with";
  throw new StudioProtocolError("entry_unavailable", `Entry ${JSON.stringify(entryId)} cannot run here: ${reason}`, 409, { entryId });
}

/** What every refusal of a bridge run says first. */
export const BRIDGE_APPEND_ONLY = "This agent's threads are append-only: its thread state lives with its own process";

/**
 * A bridge entry's thread is one state of its agent (its per-thread file and, for the native tier, the process's own
 * store), keyed by the thread: refuse what would rewrite that history or reach another thread's state, before
 * idempotency, queueing or a multitask strategy can change anything. As an Omega Agents thread is (above). The one
 * exception is a native LangGraph entry's multitask `rollback`, which its process carries out (runs/cancel.ts).
 */
function assertBridgeRunAppends(
  state: StudioServerState, threadId: string | null, sessionId: string | undefined, request: StudioEntryRunRequest, rerunOf: string | undefined,
  rollback: boolean, sessionIsThread?: boolean
): void {
  // A native LangGraph entry rolls back the thread's busy run in its own process (runs/cancel.ts); a run on no thread has nothing to roll back.
  if (Object.hasOwn(request, "multitaskStrategy") && request.multitaskStrategy === "rollback" && !rollback) {
    throw new StudioProtocolError("invalid_run", `${BRIDGE_APPEND_ONLY}; use interrupt instead of rollback`, 409);
  }
  if (rerunOf !== undefined && (sessionId !== undefined || threadId !== null)) {
    throw new StudioProtocolError("invalid_run", `${BRIDGE_APPEND_ONLY}; a run on a thread cannot be run again. Send a new turn instead`, 409);
  }
  if (sessionId === undefined) return;
  if (threadId !== null && sessionId !== threadId) {
    throw new StudioProtocolError("invalid_run", `${BRIDGE_APPEND_ONLY}; a thread run must use the thread id as its sessionId`, 409);
  }
  // `sessionIsThread`: read by the caller from the run store on a run store URL; otherwise the SQLite file, here.
  if (threadId === null && (sessionIsThread ?? state.devStore.threads.get(sessionId) !== undefined)) {
    throw new StudioProtocolError("invalid_run", `${BRIDGE_APPEND_ONLY}; this session belongs to an existing thread, so send the run through that thread`, 409);
  }
}
