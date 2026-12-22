// `/studio/v1` run actions on an existing run: Continue (an interrupted or paused run, from its last durable
// checkpoint) and resume (a run waiting at its current checkpoint, with an approval decision). Both keep the
// run's id and input, run on the graph the run started with, and answer like a run start: 200 once the run
// stops executing, or 202 at its first new event with `Prefer: respond-async`.

import type { IncomingMessage } from "node:http";
import { normalizeWorkflowApprovalReason, workflowRunApprovalPath, workflowRunApprovalRequests, type AgentWorkflow, type JsonObject } from "@omega/core";
import { isStudioRunControlBody, parseStudioContinueRequest, parseStudioResumeRequest, StudioProtocolError, type RunControlRecord, type RunControlResult, type StudioResumeRequest } from "@omega/studio-protocol";
import { controlAnswer, controlRefusal, keepRunControl, liftPendingPause, parsedControlBody, pauseStudioRun, readRunControlBody, runScopeRecord, studioRunControlActorOf } from "../runs/run-control.js";
import { busyRunsOf } from "../runs/multitask.js";
import { parseJsonBody, readBody } from "../http/body.js";
import { keepReplicaIncarnation, resumeApprovalChecks, startStudioExecution, type StudioExecution, type StudioExecutionContext, type StudioExecutionRequest } from "../run-execution.js";
import { assertNativeHeadForContinue, assertNativeHeadForResume, continueAnswerAsResume, sameStudioContinuationWorkflow } from "../runs/continue.js";
import { clientGone, joinStudioRun } from "../threads/run-join.js";
import { prefersAsync, waitingRequest } from "../threads/run-start.js";
import { assertRunPresetCurrent } from "../presets/incarnation.js";
import { threadFromRecords } from "../threads/thread-lookup.js";
import { readRunView } from "../threads/run-views.js";
import { readRunViewWithRecord } from "../summary/run-record.js";
import type { StudioRoute, StudioRouteContext, StudioServerState } from "./route.js";
import { runIdOf } from "./runs.js";
import { admitOnThread, assertBridgeThreadActive } from "../threads/thread-admission.js";
import { isBridgeWorkflow, type BridgePendingInterruptsApp } from "@omega/studio-adapter-bridge";
import { studioServerAuthUser, withStudioServerAuthUser } from "../receipts/auth-user.js";
import { authorizeStudioAskContinuation, recordedStudioAskPrincipal, restoreStudioAskHandleBinding } from "../runs/ask-handle-scope.js";
import { callDecisionVerdict, checkApprovalKey, uniqueApprovalForKey } from "../interrupts/decision.js";
import type { StudioSelectedApproval } from "../resume-input.js";
import { checkStepApprovers } from "../approvals/approvers.js";
import { studioReceiptActor } from "../receipts/receipt-actor.js";

const resumeApprovalDetails = new WeakMap<IncomingMessage, JsonObject>();
export function studioResumeApprovalDetail(req: IncomingMessage): JsonObject | undefined { return resumeApprovalDetails.get(req); }

function selectedApprovalDetail({ gate, value }: StudioSelectedApproval, nodeTargeted: boolean): JsonObject {
  const decision = value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  const calls = decision?.calls;
  const outcomes = calls !== null && typeof calls === "object" && !Array.isArray(calls) ? calls as Record<string, boolean> : undefined;
  return {
    ...(nodeTargeted ? { nodeId: gate.nodeId } : { key: gate.approvalId }),
    checkpointId: gate.checkpointId, approvalBinding: gate.id,
    decision: outcomes === undefined ? value === true || decision?.approved === true ? "approve" : "reject" : callDecisionVerdict(outcomes),
    reason: normalizeWorkflowApprovalReason(decision !== undefined && Object.hasOwn(decision, "reason") ? decision.reason : undefined) ?? null,
    ...(outcomes === undefined ? {} : { calls: outcomes })
  };
}

/** The execution context whose workflow is the one the run was started with (its entry's, when linked). */
export async function contextForRun(state: StudioServerState, runId: string): Promise<StudioExecutionContext> {
  const link = await state.devStore.records.threads.linkOf(runId), linked = link?.entryId;
  const askPrincipal = link === undefined ? undefined : await recordedStudioAskPrincipal(state, runId);
  const admitted = (base: StudioExecutionContext): StudioExecutionContext => {
    const context = restoreStudioAskHandleBinding(state, base, link?.threadId ?? null, askPrincipal);
    return keepReplicaIncarnation<StudioExecutionContext>({ ...context,
      ...(link?.threadId == null ? {} : { admitContinuation: async () => {
        const threadId = link.threadId!, release = await admitOnThread(state.devStore, threadId);
        try {
          const thread = await threadFromRecords(state, threadId); // A deletion may have completed while admission waited.
          const entryId = linked ?? thread.entryId;
          if (entryId !== null && entryId !== undefined && isBridgeWorkflow(context.fixture.workflow)) {
            assertBridgeThreadActive(state.project.root, entryId, threadId);
          }
          return release;
        } catch (error) { release(); throw error; }
      } }) }, context);
  };
  let workflow: AgentWorkflow | undefined = (await state.devStore.runStore.index.get(runId))?.workflow;
  workflow ??= (await state.devStore.runs.get(runId))?.workflow;
  workflow ??= (await state.reads.legacy?.get(runId))?.workflow;
  if (workflow !== undefined) {
    const own = linked === null || linked === undefined ? undefined : state.executions.get(linked);
    if (own !== undefined && sameStudioContinuationWorkflow(workflow, own.fixture.workflow)) return admitted(own);
    for (const context of state.executions.values()) if (sameStudioContinuationWorkflow(workflow, context.fixture.workflow)) return admitted(context);
    throw new StudioProtocolError("invalid_run", `Run ${runId} ran a graph no entry of this project declares any more`, 409, { runId });
  }
  throw new StudioProtocolError("not_found", `run ${runId} was not found`, 404);
}

/**
 * The context a resume or Continue of the run executes with. A bridged run on a thread first takes the thread's
 * admission (which checks deletion and quarantine before anything claims the record), then is refused while another
 * run executes on the thread, and a resume is refused once native state was edited after the run started waiting.
 * HTTP continuations permit handle access only when the authenticated caller matches the recorded principal.
 * `release` lets go of the admission (undefined: none is held); startAdmittedExecution hands it to the attempt.
 */
export async function admitRunAction(
  state: StudioServerState, runId: string, kind: "resume" | "continue", route?: StudioRouteContext
): Promise<{ readonly context: StudioExecutionContext; readonly threadId: string | null | undefined; readonly release: (() => void) | undefined }> {
  // A resume or a continue keeps the preset the run started with: not a preset created again under its deleted id.
  await assertRunPresetCurrent(state, runId);
  const context = await contextForRun(state, runId);
  const threadId = (await state.devStore.records.threads.linkOf(runId))?.threadId;
  const bindRequest = (execution: StudioExecutionContext) => {
    if (route === undefined) return execution;
    const scoped = authorizeStudioAskContinuation(route, execution);
    return keepReplicaIncarnation(withStudioServerAuthUser(scoped, studioServerAuthUser(route)), scoped);
  };
  if (!isBridgeWorkflow(context.fixture.workflow) || threadId === undefined || threadId === null) {
    return { context: bindRequest(context), threadId, release: undefined };
  }
  // Before claiming a waiting/interrupted record, coordinate with state edits, starts, forks and deletion.
  // Use the context's admission so deletion/quarantine is checked before any continuation claim.
  const release = await context.admitContinuation!();
  try {
    await threadFromRecords(state, threadId);
    const { admitContinuation: _admitContinuation, ...admittedContext } = await contextForRun(state, runId);
    // This action owns admission through active-run publication; execution must not queue behind its own lease.
    const busy = (await busyRunsOf(state, threadId)).filter(id => id !== runId);
    if (busy.length > 0) throw new StudioProtocolError("thread_busy", "The bridge thread has another executing run", 409, { threadId, runIds: busy });
    if (kind === "resume") {
      const runs = await state.devStore.records.threads.runsOf(threadId);
      let editedSinceWait = false;
      for (const id of runs.slice(runs.indexOf(runId) + 1)) {
        const attempt = await state.devStore.runStore.index.get(id);
        if (attempt?.input.metadata?.studioBridgeStateEdit === undefined) continue;
        const bridge = attempt.checkpoints.at(-1)?.state.bridge;
        if (bridge === null || typeof bridge !== "object" || Array.isArray(bridge)) { editedSinceWait = true; break; }
        // An edit in a subgraph's own namespace leaves the root head and its pause as they were: the waiting run is still
        // answerable (the Python adapter proves that pause, or refuses). Only a recorded, committed namespace counts.
        const sdk = bridge.sdkCheckpoint;
        if (bridge.stateEditOutcome === "committed" && sdk !== null && typeof sdk === "object" && !Array.isArray(sdk)
            && typeof sdk.checkpointNs === "string" && sdk.checkpointNs !== "") continue;
        if (bridge.stateEditOutcome !== "refused") { editedSinceWait = true; break; }
      }
      if (editedSinceWait) throw new StudioProtocolError("invalid_run",
        "Native state was edited after this waiting run; resume was not dispatched and the waiting record is unchanged", 409, { runId, threadId });
    }
    return { context: bindRequest(keepReplicaIncarnation(admittedContext, context)), threadId, release };
  } catch (error) { release(); throw error; }
}

/** Starts an admitted resume or Continue; the admission is let go once the attempt has started, or has settled without starting. */
export function startAdmittedExecution(
  context: StudioExecutionContext, what: StudioExecutionRequest, release: (() => void) | undefined, hooks?: Parameters<typeof startStudioExecution>[2]
): StudioExecution {
  let execution: StudioExecution;
  try { execution = startStudioExecution(context, what, hooks); } catch (error) { release?.(); throw error; }
  // started resolves only after registry.active is published. Then busyRunsOf protects execution through
  // final persistence while new starts can apply reject/enqueue/interrupt instead of waiting for completion.
  // A no-event refusal keeps admission until claim cleanup settles, since no active run protects it.
  void execution.started.then(() => release?.(), () => execution.completed.then(() => release?.(), () => release?.()));
  return execution;
}

function action(kind: "resume" | "continue") {
  return async (context: StudioRouteContext): Promise<void> => {
    const { req, reply, state } = context;
    const runId = runIdOf(context);
    const body = parseJsonBody(await readBody(req, state.maxBodyBytes));
    // A resume with a run control body ({} or { reason }, no checkpointId) resumes a paused run: run control, below.
    if (kind === "resume" && isStudioRunControlBody(body)) return await controlResume(context, runId, parsedControlBody(body, "resumeRun"));
    // A Continue of a run a pause parked first puts back the breakpoints the run had.
    if (kind === "continue") liftPendingPause(state, runId);
    const continued = kind === "continue" ? parseStudioContinueRequest(body) : undefined;
    // An explicit answer is validated against the head and the pending ids, then runs as the one resume that answers it.
    const what: StudioExecutionRequest = kind === "resume"
      ? { kind: "resume", runId, request: withApproversCheck(context, await approveOrRejectOnly(state, runId, parseStudioResumeRequest(body))),
          onApproval: (selected) => resumeApprovalDetails.set(req, selectedApprovalDetail(selected, body !== null && typeof body === "object" && Object.hasOwn(body, "approval"))) }
      : continued!.answer !== undefined
        ? { kind: "resume", runId, request: parseStudioResumeRequest(await continueAnswerAsResume({ index: state.devStore.runStore.index }, runId, continued!)) }
        : { kind: "continue", runId, request: continued! };
    if (kind === "continue") await refuseWithoutCheckpoints(state, runId);
    await execute(context, runId, kind, what, continued);
  };
}

/** The step's approvers hold on this route as on the interrupts and approvals routes, for the gate the resume selects (resumeRun). */
function withApproversCheck(context: StudioRouteContext, request: StudioResumeRequest): StudioResumeRequest {
  resumeApprovalChecks.set(request, (record, { gate }) => checkStepApprovers(context.state, { id: gate.id, kind: "approval", nodeId: gate.nodeId },
    record.workflow, studioReceiptActor(context), studioServerAuthUser(context), workflowRunApprovalPath(record, gate.id)));
  return request;
}

/** Runs an admitted resume or Continue and answers its view (`control` adds a run control answer's record). */
async function execute(context: StudioRouteContext, runId: string, kind: "resume" | "continue", what: StudioExecutionRequest,
  continued: ReturnType<typeof parseStudioContinueRequest> | undefined, control?: () => RunControlRecord): Promise<void> {
    const { req, reply, state } = context;
    const background = prefersAsync(req);
    // A request that waits follows the run from its first new event (an onDisconnect: cancel run counts it).
    const waiting = background ? undefined : waitingRequest(context);
    try {
      const admitted = await admitRunAction(state, runId, kind, context);
      const { threadId } = admitted;
      if (kind === "continue" && isBridgeWorkflow(admitted.context.fixture.workflow) && threadId !== undefined && threadId !== null) {
        // Native head, read while the thread's admission is held and before any claim or dispatch.
        try {
          await assertNativeHeadForContinue(admitted.context.fixture.app as BridgePendingInterruptsApp | undefined, await state.devStore.runStore.index.get(runId), runId, threadId, continued!);
        } catch (error) { admitted.release?.(); throw error; }
      } else if (kind === "resume" && isBridgeWorkflow(admitted.context.fixture.workflow) && threadId !== undefined && threadId !== null) {
        // enforce native-head anchor check on plain /resume for bridged LangGraph runs.
        const resumeReq = what.kind === "resume" ? what.request : undefined;
        const expectedIds: string[] = [];
        const resumes = resumeReq?.metadata !== undefined && typeof resumeReq.metadata === "object" && resumeReq.metadata !== null
          ? (resumeReq.metadata as Record<string, unknown>).workflowResumes : undefined;
        if (resumes !== null && typeof resumes === "object" && !Array.isArray(resumes)) {
          for (const key of Object.keys(resumes)) {
            if (key.startsWith("langgraph:id:") && key.length > "langgraph:id:".length) expectedIds.push(key.slice("langgraph:id:".length));
          }
        }
        try {
          await assertNativeHeadForResume(
            admitted.context.fixture.app as BridgePendingInterruptsApp | undefined,
            admitted.context.fixture.workflow,
            await state.devStore.runStore.index.get(runId),
            runId,
            threadId,
            resumeReq?.checkpointId,
            expectedIds
          );
        } catch (error) { admitted.release?.(); throw error; }
      }
      const execution = startAdmittedExecution(admitted.context, what, admitted.release,
        { onRunId: (id) => waiting?.follow(id) });
      if (background) await execution.started;
      else {
        await execution.completed;
        await joinStudioRun(state, runId, clientGone(context.res));
      }
      const view = await readRunViewWithRecord(state, runId);
      reply.json(background ? 202 : 200, control === undefined ? view : await controlAnswer(state, view, control()), { location: `/studio/v1/runs/${encodeURIComponent(runId)}` });
    } finally { waiting?.done(); }
}

/**
 * Resume with a run control body: a paused run continues from its last checkpoint (as a Continue with no override); a pause
 * still pending (the run had not parked) is lifted. A run that is executing with no pause pending is a noop. Each applied
 * resume keeps its control on the run; the receipt is the resume's.
 */
async function controlResume(context: StudioRouteContext, runId: string, request: { readonly reason?: string }): Promise<void> {
  const { state, reply } = context;
  const actor = studioRunControlActorOf(context), view = await readRunView(state, runId);
  const status = Object.hasOwn(view, "status") ? view.status : undefined;
  const record = (result: RunControlResult) => runScopeRecord(runId, "resume", actor, request.reason, state.devStore.clock().toISOString(), result);
  if (status !== "paused") {
    if (status === "succeeded" || status === "failed" || status === "cancelled") {
      throw controlRefusal("invalid_run", 409, `Run ${runId} already ended (${status}); there is nothing to resume.`, "RUNCTL_ALREADY_SETTLED",
        `Run ${runId} already ended (${status}); start a new run to try again.`, { status });
    }
    if (status === "waiting" || status === "interrupted") {
      throw controlRefusal("invalid_run", 409, `Run ${runId} is ${status}, not paused.`, "RUNCTL_NOT_ALLOWED", status === "waiting"
        ? `Run ${runId} waits for an answer: resume it with its decision (checkpointId and approval), or cancel it.`
        : `Run ${runId} is interrupted: continue it with POST /studio/v1/runs/${runId}/continue, or cancel it.`, { status });
    }
    // Queued or running: a pending pause is lifted (applied); with none, the resume changes nothing.
    const lifted = liftPendingPause(state, runId);
    const answer = record({ status: lifted ? "applied" : "noop" });
    if (lifted) keepRunControl(state, runId, answer);
    reply.json(200, await controlAnswer(state, await readRunView(state, runId), answer));
    return;
  }
  liftPendingPause(state, runId);
  const continued = parseStudioContinueRequest({});
  await refuseWithoutCheckpoints(state, runId);
  let kept: RunControlRecord | undefined;
  await execute(context, runId, "continue", { kind: "continue", runId, request: continued }, continued, () => {
    kept ??= record({ status: "applied", affected: [{ runId, from: "paused", to: "running" }] });
    keepRunControl(state, runId, kept);
    return kept;
  });
}

/** `POST /studio/v1/runs/{runId}/pause`: parks the run at its next step boundary (runs/run-control.ts). */
async function pauseRun(context: StudioRouteContext): Promise<void> {
  const { state, reply } = context;
  const runId = runIdOf(context);
  const { reason } = await readRunControlBody(context, "pauseRun");
  const actor = studioRunControlActorOf(context);
  const outcome = await pauseStudioRun(state, runId, (id) => readRunView(state, id));
  const record = runScopeRecord(runId, "pause", actor, reason, state.devStore.clock().toISOString(), outcome.result);
  if (outcome.result.status === "applied") keepRunControl(state, runId, record);
  reply.json(outcome.status, await controlAnswer(state, outcome.view, record));
}

/** A run started with durability `exit` that stopped before it ended kept no checkpoint: say so, rather than a generic refusal. */
async function refuseWithoutCheckpoints(state: StudioServerState, runId: string): Promise<void> {
  const entry = await state.devStore.runStore.index.get(runId);
  if (entry === undefined || entry.lastCheckpointId !== undefined) return;
  const remote = state.devStore.runStoreExternal ? state.devStore.records.policies : undefined;
  if ((remote === undefined ? state.devStore.policies.get(runId) : await remote.get(runId))?.durability !== "exit") return;
  throw new StudioProtocolError("invalid_run",
    `Run ${runId} saved no checkpoints: it ran with durability exit, which saves them only when a run stops, so there is nothing to continue from. ` +
    "Run it again.", 409, { runId, durability: "exit", checkpointsSaved: 0 });
}

export const runActionRoutes: readonly StudioRoute[] = [
  { method: "POST", path: "/studio/v1/runs/{runId}/continue", group: "api", operationId: "continueRun", handle: action("continue") },
  { method: "POST", path: "/studio/v1/runs/{runId}/resume", group: "api", operationId: "resumeRun", handle: action("resume") },
  { method: "POST", path: "/studio/v1/runs/{runId}/pause", group: "api", operationId: "pauseRun", handle: pauseRun }
];

// the run's resume route records approve or reject (its receipt and the interrupt it resolves); edited input
// (`arguments`) and an instruction (`response`) are decided on the interrupts route, which checks them against the step.
async function approveOrRejectOnly(state: StudioServerState, runId: string, request: StudioResumeRequest): Promise<StudioResumeRequest> {
  const metadata = Object.hasOwn(request, "metadata") ? request.metadata : undefined;
  const bag = metadata === undefined || metadata === null || !Object.hasOwn(metadata, "workflowApprovals") ? undefined : metadata.workflowApprovals;
  if (bag === null || typeof bag !== "object" || Array.isArray(bag)) return request;
  for (const [key, value] of Object.entries(bag)) {
    if (value !== null && typeof value === "object" && !Array.isArray(value) && (Object.hasOwn(value, "arguments") || Object.hasOwn(value, "response"))) {
      if (Object.hasOwn(value, "approved") && value.approved === false && Object.hasOwn(value, "response")) {
        const record = await state.devStore.runs.get(runId) ?? await state.reads.legacy?.get(runId);
        if (record !== undefined && record.run.checkpoints.at(-1)?.id === request.checkpointId) {
          checkApprovalKey(record, workflowRunApprovalRequests(record), key, "respond", undefined);
        }
      }
      throw new StudioProtocolError("invalid_run",
        `The run's resume route takes approve or reject: send edited input (arguments) or an instruction (response) for ${key} through POST /studio/v1/interrupts/{interruptId}/resolve`,
        409, { field: `metadata.workflowApprovals.${key}` });
    }
  }
  const entries = Object.entries(bag);
  if (entries.length === 1 && request.approval === undefined && request.command === undefined) {
    const [key, value] = entries[0]!;
    if (!key.startsWith("approval:v1:")) {
      // Refuse disallowed or ambiguous alias before taking a claim, which would update the waiting record.
      const record = await state.devStore.runs.get(runId) ?? await state.reads.legacy?.get(runId);
      if (record !== undefined && record.run.checkpoints.at(-1)?.id === request.checkpointId) {
        const approved = value === true || (typeof value === "object" && value !== null && Object.hasOwn(value, "approved") && (value as { approved?: unknown }).approved === true);
        const rejected = value === false || (typeof value === "object" && value !== null && Object.hasOwn(value, "approved") && (value as { approved?: unknown }).approved === false);
        if (approved || rejected) checkApprovalKey(record, workflowRunApprovalRequests(record), key, approved, undefined);
        else uniqueApprovalForKey(record, workflowRunApprovalRequests(record), key);
      }
    }
  }
  return request;
}
