import {
  claimWaitingWorkflowRun, continueWorkflowRunRecord, createId, WorkflowRunClaimError,
  PostgresWorkflowRunStore, releaseWorkflowRunClaim, saveClaimedWorkflowRun, SqliteWorkflowRunStore, WorkflowGraphChangedError, workflowRunClaimId,
  type AgentWorkflowRunInput, type AgentWorkflowRunOutput, type AgentWorkflowStreamEvent,
  type JsonObject, type WorkflowBreakpoints, type WorkflowChildCheckpointStore, type WorkflowRunRecord, type WorkflowRunStore
} from "@omega/core";
import type { StudioAskedRunRecorder, StudioAskedRunStore } from "./runs/asked-run-store.js";
import {
  publishedRequestMetadata, StudioProtocolError, type StudioActiveRun, type StudioContinueRequest, type StudioDurability, type StudioResumeRequest, type StudioRunRequest
} from "@omega/studio-protocol";
import { keepLateSubagentEnd } from "./subagents/late-events.js";
import { ActiveStudioRun, StudioRunRegistry } from "./active-runs.js";
import { ownField } from "./own-fields.js";
import { STUDIO_LANGGRAPH_ANSWERS } from "./interrupts/langgraph-pause.js";
import { resumeApprovalInput, studioLangGraphAnswers, studioResumeInput, studioResumeInputs, type StudioSelectedApproval } from "./resume-input.js";
import { discardUnsupportedBreakpoints, mayHoldStaleBreakpoints, requestBreakpointSource, type StudioBreakpointSource } from "./runs/breakpoint-source.js";
import { isStudioCancellation } from "./runs/cancel.js";
import { type StudioRecordedEvent, type StudioRecordedEventResult, type StudioRunAttempt } from "./runs/checkpoint-persistence.js";
import { createStudioAttemptRecorder, type StudioAttemptRecorder } from "./runs/async-checkpoint-persistence.js";
import { claimStudioContinuation, indexResumeApprovals, releaseStudioContinuation, type StudioContinueAnswer, sameStudioContinuationWorkflow, saveStudioContinuation } from "./runs/continue.js";
import { savesCheckpointsAsTheyHappen } from "./runs/durability.js";
import { NOBODY, runStudioAttempt, type StudioResumePoint } from "./runs/executor.js";
import { importLegacyRun, type LegacyStudioRuns } from "./runs/legacy-runs.js";
import { StudioRunOwnershipLost, type StudioRunOwner } from "./runs/run-index.js";
import type { StudioRunEventStore, StudioRunIndexStore } from "./runs/run-store.js";
import { hasSqliteRunCore, sqliteRunCore } from "./runs/sqlite-run-store.js";
import type { StudioWorkflowFixture } from "./server.js";
import type { StudioAttemptCalls } from "./tool-approvals/attempt-scope.js";
import type { StudioToolApprovals } from "./tool-approvals/registry.js";
import { StudioStoppedWhileToolWaited, watchStopWhileToolWaits } from "./tool-approvals/shutdown.js";
import type { StudioLocalTrace } from "./calls/local-trace.js";
import { askedRunLaneEvent, contentLaneEvent } from "./content-lane/content-lane.js";
import { StudioReviewerNotes, type ReviewerNotesTarget } from "./content-lane/reviewer-notes.js";
import { withRunNoticeRedaction } from "./runs/run-notice-body.js";
import type { StudioPriceLookup } from "./prices/price-book.js";
import { pricedCallEvent } from "./prices/priced-event.js";
import { STUDIO_SUBGRAPH_EVENT_KIND, isJsonObject, refuseProviderFileId, type StudioContentLane } from "@omega/studio-protocol";
import { isStudioWorkerExit } from "./worker/dev-control.js";
import { redactStudioValue, type StudioSecretSet } from "./http/redaction.js";
import { createLaneRedaction } from "./stream/modes/lane-redaction.js";
import { assertOmegaAgentSessionActive, isOmegaAgentWorkflow, omegaAgentExpectedRevision, reserveOmegaAgentAdmission } from "./chat/omega-agent-admission.js";
import { bridgeReplayCheckpointId, isBridgeWorkflow } from "@omega/studio-adapter-bridge";
import type { StudioDeploymentStop } from "./deployment-stop.js";
import { copyRuntimeIdentity, revisionOwner, type RuntimeIdentity } from "./store/revision-ownership.js";
import type { ServeAuthUser } from "./receipts/auth-user.js";
import type { StudioAskHandleBinding } from "./runs/ask-handle-scope.js";
import { revisionOverlapEnabled } from "./store/revision-work.js";

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";
}

// A per-request copy of a server context keeps its live replica incarnation through this (runs/replica-lease.ts).
export { keepReplicaIncarnation } from "./runs/replica-lease.js";

export interface StudioExecution {
  readonly started: Promise<StudioActiveRun>;
  readonly completed: Promise<WorkflowRunRecord>;
}

/** Everything an execution needs: the workflow, core's run store, Studio's index and event log. */
export interface StudioExecutionContext {
  readonly deploymentStop?: StudioDeploymentStop;
  /** Existing-run actions hold thread admission before claiming, only until their first event. */
  readonly admitContinuation?: () => Promise<() => void>;
  /** Per-request caller context; never set on a cached entry execution. */
  readonly traceParent?: NonNullable<AgentWorkflowRunInput["traceParent"]>;
  /**
   * The verified user of the live serve request that started or re-entered this run (receipts/auth-user.ts). Per request,
   * like traceParent: never on a cached entry execution, a queued or background start, nor in any input, record or event.
   */
  readonly serverAuthUser?: ServeAuthUser;
  /** Server admission's handle partition. Null denies handle access on execution paths without that authority. */
  readonly askHandles?: StudioAskHandleBinding | null;
  /** Serve executions use only the binding from the server, not the library input fallback. */
  readonly serve?: boolean;
  readonly fixture: StudioWorkflowFixture;
  /** Where the run's descendants write their checkpoints (the dev store's), so a grandchild's history can be read back. */
  readonly childCheckpoints?: WorkflowChildCheckpointStore;
  readonly askedRuns?: StudioAskedRunStore;
  readonly runs: WorkflowRunStore;
  readonly index: StudioRunIndexStore;
  readonly events: StudioRunEventStore;
  readonly registry: StudioRunRegistry;
  /** This server instance; with the pid it names the owner of every attempt it runs. */
  readonly server: string;
  /** A captured runtime identity opts recorder starts and subsequent writes into revision fencing. */
  readonly runtime?: RuntimeIdentity;
  /** This server's current replica incarnation, only with lease liveness on (runs/replica-lease.ts): an accessor, read at use time (a lost lease switches it); stamped on legacy owners and queued runs. */
  readonly incarnation?: RuntimeIdentity;
  readonly legacy?: LegacyStudioRuns;
  readonly breakpoints?: StudioBreakpointSource;
  /** The session's manifest env values: masking is for served bytes, logs and the stored content lane's display text, never resumable execution state. */
  readonly secrets?: StudioSecretSet;
  /** Where a tool call that needs a person waits for the decision; without it, such a call is refused. */
  readonly toolApprovals?: StudioToolApprovals;
  /**
   * What calls say is kept on `local` (default) or `off` (removed from every event before it is recorded, and model
   * text is not attached to model-stream events).
   */
  readonly contentLane?: StudioContentLane;
  /** Fresh display provenance at dispatch, separate from raw input and checkpoints. */
  readonly readReviewerNotes?: (target: ReviewerNotesTarget) => Promise<StudioReviewerNotes | undefined>;
  /** Each run's local trace file (calls/local-trace.ts). */
  readonly localTrace?: StudioLocalTrace;
  /** The price table each model call is priced with as it is recorded (prices/priced-event.ts). */
  readonly prices?: StudioPriceLookup;
  /** The daemon's byte limit on a model's answer; absent when none applies (see `StudioAttemptOptions.outputTruncationBytes`). */
  readonly outputTruncationBytes?: number;
  /** Durable revocation of deleted Omega Agents sessions, independent of the current manifest. */
  readonly sessionDeleted?: (workflowId: string, sessionId: string) => boolean;
}

export type StudioExecutionRequest =
  | { readonly kind: "run"; readonly request: StudioRunRequest }
  /** A fork or replay: a NEW run that resumes from `from` (a checkpoint of another run, maybe edited) with `input`. */
  | { readonly kind: "fork"; readonly input: AgentWorkflowRunInput; readonly from: StudioResumePoint; readonly breakpoints?: WorkflowBreakpoints }
  | { readonly kind: "resume"; readonly runId: string; readonly request: StudioResumeRequest; readonly batch?: readonly StudioResumeRequest[]; readonly onApproval?: (approval: StudioSelectedApproval) => void }
  /** `answer`: a bridged question's answer sent by a Continue (the run was cut off while it waited, Studio's decision path only). */
  | { readonly kind: "continue"; readonly runId: string; readonly request: StudioContinueRequest; readonly answer?: StudioContinueAnswer };

/** Synchronous hooks into an execution. */
export interface StudioExecutionHooks {
  /**
   * Called once, at the attempt's first event, with the durable run id: after the run is registered as
   * active and before any subscriber sees an event, so a link written here is in place before anyone looks.
   */
  /** A promise (a run store URL's run link) is awaited before the run's first event fans out. */
  readonly onRunId?: (runId: string) => void | Promise<void>;
  /** Admission's thread for a new run, before its first event creates the link. */
  readonly threadId?: string | null;
  /** A new run's id and creation time when Studio gave it them while it was queued (runs/schedule.ts). */
  readonly queued?: {
    readonly runId: string; readonly createdAt: string;
    /** On a run store URL, the run's stored policy as JSON, read when a managed owner starts it (its withQueuedRun gate). */
    readonly policy?: () => string | undefined;
  };
  /** A new run's durability (`exit`: checkpoints are saved only when it stops; `async`: a LangGraph bridge entry saves them in the background, any other entry as `sync`); default `sync`. */
  readonly durability?: StudioDurability;
}

/** One attempt as it starts: how it owns the run, what it resumes from, and the history live ids continue. */
interface AttemptPlan {
  readonly attempt: StudioRunAttempt;
  readonly input: AgentWorkflowRunInput;
  /** The breakpoints asked for (a run request, a Continue override) or kept with the run. */
  readonly breakpoints?: WorkflowBreakpoints;
  readonly from?: StudioResumePoint;
  readonly base?: WorkflowRunRecord;
  /** Published request namespaces for a new run only; resumes use base and forks inherit none. */
  readonly metadata?: JsonObject;
  readonly history: readonly JsonObject[];
}

/**
 * Sync callers await completed; async callers await the first actual runner event. Every event is made
 * durable (event log, and the run index at each checkpoint) before any subscriber sees it.
 */
export function startStudioExecution(ctx: StudioExecutionContext, what: StudioExecutionRequest, hooks: StudioExecutionHooks = {}): StudioExecution {
  if (Object.hasOwn(ctx, "deploymentStop")) ctx.deploymentStop?.assertRunning();
  // Request input and values stored from a request do not carry a provider file id into a run (see refuseProviderFileId).
  refuseProviderFileId(what);
  if (ctx.registry.closing) throw new StudioProtocolError("server_closing", "Studio is closing", 503);
  if (what.kind === "fork" && ctx.fixture.workflow.metadata?.studioAdapter === "omega-agent") {
    throw new StudioProtocolError("checkpoint_not_forkable", "Omega Agents has no public session-fork API; start a new thread instead", 409);
  }
  // Direct execution callers must meet the same native replay contract as the fork planner.
  if (what.kind === "fork" && isBridgeWorkflow(ctx.fixture.workflow)
    && (ctx.fixture.workflow.metadata?.bridgeCheckpointReplay !== "idle-root-sdk-v1"
      || bridgeReplayCheckpointId(what.from.checkpoint, ctx.fixture.workflow.id, ownField(what.input, "sessionId")) === undefined)) {
    throw new StudioProtocolError("checkpoint_not_forkable", "This agent's threads are append-only: its thread state lives with its own process. Start a new thread instead", 409);
  }
  const givenRuntime = Object.hasOwn(ctx, "runtime") ? ctx.runtime : undefined;
  const runtime = givenRuntime === undefined ? undefined : copyRuntimeIdentity(givenRuntime);
  const controller = new AbortController();
  ctx.registry.controllers.add(controller);
  let resolveStarted!: (run: StudioActiveRun) => void;
  let rejectStarted!: (error: unknown) => void;
  const started = new Promise<StudioActiveRun>((resolve, reject) => { resolveStarted = resolve; rejectStarted = reject; });
  void started.catch(() => undefined);
  // The recorder starts this owner under withCurrentAdmission (and thus withAdmission), not a cached generation.
  const owner: StudioRunOwner = {
    pid: process.pid, server: ctx.server, attempt: createId("studio_attempt"),
    ...(runtime === undefined ? {} : { runtime }),
    ...(runtime !== undefined || ctx.incarnation === undefined ? {} : { incarnation: ctx.incarnation })
  };
  let active: ActiveStudioRun | undefined;
  let recorder: StudioAttemptRecorder | undefined;
  /** Whether a cancel decided the attempt's result; unknown until the runner returns. */
  let cancelDecided: boolean | undefined;
  const attemptEvents: JsonObject[] = [];
  const settleAfterSave: Array<() => unknown> = [];
  let releaseAdmission: (() => void) | undefined;
  let releaseContinuation: (() => void) | undefined;
  const execute = async (plan: AttemptPlan): Promise<AgentWorkflowRunOutput> => {
    // The input a run starts or resumes with includes values stored earlier (a cron, a thread state, a stored run).
    refuseProviderFileId(plan.input);
    // Reserve before asynchronous handle/worker dispatch. The next request must not read the same tail.
    assertOmegaAgentSessionActive(ctx, plan.input);
    if (plan.attempt.kind === "new") releaseAdmission = await reserveOmegaAgentAdmission(ctx, plan.input);
    const continuingRunId = plan.attempt.kind === "new" ? undefined : plan.attempt.kind === "resume" ? plan.attempt.record.id : plan.attempt.runId;
    const sessionRevision = await omegaAgentExpectedRevision(ctx, plan.input, continuingRunId === undefined ? {} : { continuingRunId });
    // A SQLite store records through its synchronous core, at once; a store without one (Postgres) records through its
    // own promises, which the runner's awaited event hook waits for (runs/async-checkpoint-persistence.ts).
    const core = hasSqliteRunCore(ctx.index, ctx.events) ? sqliteRunCore(ctx.index, ctx.events) : undefined;
    const queued = hooks.queued, readPolicy = queued?.policy;
    const queuedPolicy = queued === undefined || readPolicy === undefined ? undefined : (id: string) => id === queued.runId ? readPolicy() : undefined;
    let reviewerNotes: StudioReviewerNotes | undefined;
    if (ctx.contentLane === "off") {
      const runId = continuingRunId ?? queued?.runId;
      const target = runId !== undefined ? { runId }
        : hooks.threadId == null ? undefined : { threadId: hooks.threadId };
      // Immediate starts record their first event before onRunId persists their thread link.
      reviewerNotes = (target === undefined ? undefined : await ctx.readReviewerNotes?.(target)) ?? new StudioReviewerNotes();
      reviewerNotes.readMetadata(plan.input.metadata);
      reviewerNotes.readResults(plan.from?.previousSteps);
      reviewerNotes.readResults(plan.from?.checkpoint);
    }
    const attemptRecorder = createStudioAttemptRecorder(ctx.index, ctx.events, owner, plan.attempt, savesCheckpointsAsTheyHappen(hooks.durability), queuedPolicy, reviewerNotes?.redact);
    recorder = attemptRecorder;
    const redactLogLane = createLaneRedaction(ctx.secrets);
    // The lane holds streamed model text across pieces. The event recorder masks reviewer notes in its compact
    // copy, separate from the raw step and checkpoint state used by Continue and later chat turns.
    const redactStoredLane = createLaneRedaction(ctx.secrets);
    const storedCopy = (event: AgentWorkflowStreamEvent): AgentWorkflowStreamEvent => {
      const raw = event as unknown as JsonObject, metadata = raw.metadata;
      const inner = typeof metadata === "object" && metadata !== null && !Array.isArray(metadata) ? metadata.event : undefined;
      const nested = raw.kind === STUDIO_SUBGRAPH_EVENT_KIND && typeof inner === "object" && inner !== null
        && !Array.isArray(inner) && inner.kind === "workflow.model.stream";
      return raw.kind === "workflow.model.stream" || nested ? redactStoredLane(event) : event;
    };
    // Core's runner awaits what this returns before it takes the next step (workflow-event-hook-await.test.ts), so a
    // recorder that answers with a promise can be awaited here. The SQLite recorder answers at once, and then nothing
    // below is deferred: the run's first event still registers the run in the same turn.
    /** Whether the runner returned (or threw): only then is the log's refusal of a subagent's end the settled attempt's. */
    let runnerReturned = false;
    const askedRuns: StudioAskedRunRecorder | undefined = ctx.askedRuns === undefined ? undefined : async (update) => {
      const parentId = attemptRecorder.runId;
      if (parentId === undefined || ctx.registry.abandoned) return false;
      if (update.kind === "start") {
        const { run } = update;
        const origin = { ...run.askedBy };
        const question = Object.hasOwn(origin, "question") ? origin.question : undefined;
        delete origin.question;
        // A worker's content settings cannot override the serving lane or masking source.
        const askedBy = ctx.contentLane !== "off" && typeof question === "string"
          ? { ...origin, question: redactStudioValue(question, ctx.secrets) } : origin;
        if (Object.hasOwn(update, "nested") && update.nested === true) {
          // The store binds the caller to its root and attempt, even if that attempt settled.
          if (askedBy.runId === parentId) return false;
          update = { ...update, run: { ...run, askedBy } };
        } else {
          if (runnerReturned) return false;
          update = { kind: "start", run: { ...run, askedBy: { ...askedBy, runId: parentId } } };
        }
      } else {
        const event = pricedCallEvent(update.event as unknown as AgentWorkflowStreamEvent, ctx.prices);
        const laned = askedRunLaneEvent(event, ctx.contentLane ?? "local");
        if (laned === undefined) return true;
        update = { ...update, event: redactStudioValue(laned, ctx.secrets) as unknown as JsonObject };
      }
      return ctx.askedRuns!.record(parentId, owner.attempt, update);
    };
    const onEvent = (runnerEvent: AgentWorkflowStreamEvent): void | Promise<void> => {
      // Price and apply the selected content lane; only the lane's display text is masked in the stored copy.
      const laned = contentLaneEvent(pricedCallEvent(runnerEvent, ctx.prices), ctx.contentLane ?? "local");
      if (laned === undefined) return; // Streamed model text on the `off` content lane: kept nowhere.
      const event = storedCopy(laned);
      // The log refuses an event once the attempt settled (StudioRunOwnershipLost for this attempt's own run): a subagent's
      // end of that run that comes after the runner returned is kept aside (late-events.ts). Any other record error, and
      // the same refusal while the runner still runs (another attempt took the run over), fails the attempt.
      let recording: StudioRecordedEventResult;
      try { recording = attemptRecorder.record(event); } catch (error) { if (keptLate(error, event)) return; throw error; }
      return isPromiseLike(recording)
        ? Promise.resolve(recording).then((recorded) => afterRecorded(event, recorded), (error: unknown) => { if (!keptLate(error, event)) throw error; })
        : afterRecorded(event, recording);
    };
    const keptLate = (error: unknown, event: AgentWorkflowStreamEvent): boolean => runnerReturned && error instanceof StudioRunOwnershipLost
      && attemptRecorder.runId !== undefined && error.runId === attemptRecorder.runId && keepLateSubagentEnd(ctx.registry, event, attemptRecorder.runId);
    const afterRecorded = (event: AgentWorkflowStreamEvent, recorded: StudioRecordedEvent): void | Promise<void> => {
      attemptEvents.push(recorded.json);
      ctx.localTrace?.record(recorded.runId, redactStudioValue(redactLogLane(recorded.json as unknown as AgentWorkflowStreamEvent), ctx.secrets) as unknown as JsonObject, owner.attempt);
      if (active !== undefined) return fanOut(event, recorded);
      // Execution input changes on resume and is inherited by forks: only a new request publishes it.
      if (what.kind === "run" && Object.hasOwn(plan, "metadata")) {
        if (core !== undefined) core.index.publishRequestMetadata(recorded.runId, owner, plan.metadata); // sync: in the turn the event was recorded in
        else return Promise.resolve(ctx.index.publishRequestMetadata(recorded.runId, owner, plan.metadata)).then(() => fanOut(event, recorded));
      }
      return fanOut(event, recorded);
    };
    const fanOut = (event: AgentWorkflowStreamEvent, recorded: StudioRecordedEvent): void | Promise<void> => {
      if (active === undefined) {
        active = new ActiveStudioRun(event, plan.base, plan.history, hooks.queued?.runId === undefined ? undefined : hooks.queued,
          Object.hasOwn(plan, "metadata") ? plan.metadata : undefined);
        ctx.registry.failures.delete(active.snapshot.id);
        ctx.registry.active.set(active.snapshot.id, active);
        ctx.registry.runControllers.set(active.snapshot.id, controller);
        ctx.registry.touch(active.snapshot.id);
        const linked = hooks.onRunId?.(active.snapshot.id);
        if (isPromiseLike(linked)) {
          const started = active;
          return Promise.resolve(linked).then(() => {
            resolveStarted(started.snapshot);
            releaseContinuation?.();
            started.emitJson(recorded.json, recorded.seq);
          });
        }
        resolveStarted(active.snapshot);
        releaseContinuation?.();
      }
      active.emitJson(recorded.json, recorded.seq);
    };
    const breakpoints = (ctx.breakpoints ?? requestBreakpointSource).forAttempt({
      ...(attemptRecorder.runId === undefined ? {} : { runId: attemptRecorder.runId }),
      ...(plan.breakpoints === undefined ? {} : { requested: plan.breakpoints }),
      currentRunId: () => attemptRecorder.runId
    });
    const approvals = ctx.toolApprovals;
    // Under revision ownership, a lost lease or attempt aborts the attempt: the runtime then stops before the next tool body.
    const fence = runtime === undefined ? undefined : (): void | Promise<void> => {
      const id = attemptRecorder.runId;
      if (id === undefined) return;
      // An async store (Postgres) checks in its own gate, one transaction that writes nothing; the SQLite store at once.
      const gates = ctx.index.revisionGates;
      if (gates !== undefined) return gates.withAttempt(id, owner, async () => undefined).catch((error: unknown) => { controller.abort(error); throw error; });
      try { ctx.index.revisionOwnership.withAttempt(id, owner, () => undefined); } catch (error) { controller.abort(error); throw error; }
    };
    const calls: StudioAttemptCalls | undefined = approvals === undefined && fence === undefined ? undefined : {
      askTool: approvals === undefined ? NOBODY.askTool
        : (ask) => approvals.ask({ runId: attemptRecorder.runId!, workflowId: ctx.fixture.workflow.id, attempt: owner.attempt, signal: controller.signal }, ask),
      ...(fence === undefined ? {} : { fence })
    };
    // Studio stopping while a tool call waits interrupts the run (Continue asks again); it never fails it.
    const stoppedWhileToolWaited = watchStopWhileToolWaits(controller.signal, () => ctx.registry.closing,
      () => approvals?.waitingFor(owner.attempt) === true);
    const askHandles = ctx.serve === true ? ctx.askHandles ?? null : ctx.askHandles;
    const admittedAskHandles = askHandles == null || attemptRecorder.runId === undefined ? askHandles : { ...askHandles, runId: attemptRecorder.runId };
    let returned: AgentWorkflowRunOutput;
    try {
      returned = await runStudioAttempt(ctx.fixture, {
        input: { ...plan.input, signal: controller.signal }, onEvent, ...(askedRuns === undefined ? {} : { askedRuns }), ...(breakpoints === undefined ? {} : { breakpoints }),
        ...(ctx.contentLane === undefined ? {} : { contentLane: ctx.contentLane !== "off" }),
        ...(sessionRevision === undefined ? {} : { sessionRevision }),
        ...(reviewerNotes === undefined ? {} : { reviewerNotes }),
        ...(calls === undefined ? {} : { calls }),
        ...(attemptRecorder.runId === undefined ? {} : { runId: attemptRecorder.runId }),
        ...(ctx.serverAuthUser === undefined ? {} : { serverAuthUser: ctx.serverAuthUser }),
        ...(admittedAskHandles === undefined ? {} : { askHandles: admittedAskHandles }),
        ...(ctx.outputTruncationBytes === undefined ? {} : { outputTruncationBytes: ctx.outputTruncationBytes }),
        ...(ctx.childCheckpoints === undefined ? {} : { childCheckpoints: ctx.childCheckpoints }),
        // A run that continues keeps its id, but this attempt's own id differs: its descendants are recorded under the run's.
        ...(ctx.childCheckpoints === undefined || attemptRecorder.runId === undefined ? {} : { childCheckpointsRunId: attemptRecorder.runId })
      }, plan.from);
    } finally { runnerReturned = true; approvals?.ended(owner.attempt); } // Tool calls this attempt left undecided stop waiting.
    if (stoppedWhileToolWaited()) throw new StudioStoppedWhileToolWaited();
    // A cancel that reached the run before it ended makes it `cancelled` in Studio's index (core's record
    // keeps the runner's own failed result); one that arrived after it succeeded or paused changes nothing.
    const cancelled = isStudioCancellation(controller.signal) && returned.status === "failed";
    cancelDecided = cancelled;
    const run = cancelled ? returned : finalRun(returned, ctx, controller.signal);
    if (cancelled && ctx.registry.abandoned) throw new Error("Shutdown deadline exceeded; refusing to begin a late persistence operation");
    settleAfterSave.push(() => withRunNoticeRedaction(reviewerNotes, () => attemptRecorder.settle(run, cancelled ? "cancelled" : undefined)));
    return run;
  };
  const completed = (async () => {
    try {
      if (what.kind === "resume" || what.kind === "continue") {
        releaseContinuation = await ctx.admitContinuation?.();
        // A stop written while this request waited for thread admission holds the attempt before it claims the run.
        if (Object.hasOwn(ctx, "deploymentStop")) { await ctx.deploymentStop?.refresh(); ctx.deploymentStop?.assertRunning(); }
      }
      const record = what.kind === "run"
        ? await executeRun(ctx, what.request, owner, execute, attemptEvents, hooks.queued)
        : what.kind === "fork"
          ? await executeFork(ctx, what.input, what.from, owner, execute, attemptEvents, what.breakpoints)
          : what.kind === "resume"
            ? await resumeRun(ctx, what.runId, what.request, owner, execute, attemptEvents, what.batch, what.onApproval)
            : await continueRun(ctx, what.runId, what.request, owner, execute, attemptEvents, what.answer);
      for (const settle of settleAfterSave) { const settled = settle(); if (isPromiseLike(settled)) await settled; } // Core holds the record: Studio's index may now say so.
      if (active === undefined) throw new Error("Workflow completed without emitting a run event");
      // Accepted work ends with its run; a run that waits is not over. A refused settle leaves the row to recovery, never fails a saved run.
      if (runtime !== undefined && revisionOverlapEnabled() && record.status !== "waiting") {
        try { await ctx.index.settleWork(active.snapshot.id, runtime, cancelDecided === true ? "cancelled" : "terminal"); } catch { /* recovered later */ }
      }
      active.finish(); // Save has resolved: a completion subscriber may now GET the record.
      return record;
    } catch (error) {
      rejectStarted(error);
      // The attempt is over, so the run is not running: whether its worker went away or its result could not
      // be saved, it keeps its last durable checkpoint and is interrupted (Continue finishes it), or cancelled
      // when a cancel decided its result (that decision stands, so nothing continues it). A cancel that came
      // after the runner returned decided nothing; one before it returned (or threw) did.
      const runId = active?.snapshot.id ?? recorder?.runId;
      if (runId !== undefined) await endUnsettledAttempt(ctx, runId, owner, cancelDecided ?? isStudioCancellation(controller.signal));
      if (active !== undefined) {
        // Any error but a worker exit is also the attempt's failure, which a read of the run reports.
        if (!isStudioWorkerExit(error)) ctx.registry.fail(active.snapshot.id, error);
        active.finish(error);
      }
      throw error;
    } finally {
      if (active !== undefined) {
        ctx.registry.active.delete(active.snapshot.id);
        if (ctx.registry.runControllers.get(active.snapshot.id) === controller) ctx.registry.runControllers.delete(active.snapshot.id);
        ctx.registry.touch(active.snapshot.id);
      }
      releaseContinuation?.();
      ctx.registry.controllers.delete(controller);
      // The final reply is now durable, or the failed attempt has been accounted for. A pre-event failure
      // releases only the reservation: no admission event exists, so it cannot become a conversation tail.
      releaseAdmission?.();
    }
  })();
  ctx.registry.track(completed);
  return { started, completed };
}

type Execute = (plan: AttemptPlan) => Promise<AgentWorkflowRunOutput>;

/**
 * Ends the run in the index if this attempt still owns it as running (fenced: a run another attempt took, or
 * one already settled, is left alone): cancelled when the attempt was cancelled; else as core's saved record says
 * when core saved the attempt's result and only Studio's settle of it failed, or interrupted (StudioRunIndex.endGone).
 * Never after an abandoned shutdown, whose store may be closed: the next read finds the owner gone instead. A failing
 * write leaves the row to that same recovery.
 */
async function endUnsettledAttempt(ctx: StudioExecutionContext, runId: string, owner: StudioRunOwner, cancelled: boolean): Promise<void> {
  if (ctx.registry.abandoned) return;
  const at = new Date().toISOString();
  try {
    if (revisionOwner(owner) !== undefined) {
      if (!Object.hasOwn(ctx, "index")) throw new Error("Revision ownership lost");
      await ctx.index.endOwnedRevision(runId, owner, at, cancelled);
      if (cancelled && owner.runtime !== undefined && revisionOverlapEnabled()) await ctx.index.settleWork(runId, owner.runtime, "cancelled");
    } else if (cancelled) await ctx.index.cancelOwned(runId, owner.attempt, at);
    else await ctx.index.endGone(runId, owner.attempt, at);
  } catch { /* recovered on a later read */ }
}

function finalRun(run: AgentWorkflowRunOutput, ctx: StudioExecutionContext, signal: AbortSignal): AgentWorkflowRunOutput {
  if (ctx.registry.abandoned) throw new Error("Shutdown deadline exceeded; refusing to begin a late persistence operation");
  if (!signal.aborted) return run;
  // A worker stop is recoverable: do not turn a cooperative provider return into a terminal Failed record.
  // The execution catch records the last checkpoint as Interrupted and Continue can resume it after restart.
  if (isStudioWorkerExit(signal.reason)) throw signal.reason;
  // A cancel that reached the run after its runner stopped (it succeeded, or stopped to wait or pause) decided
  // nothing here: the run keeps its own result, and the cancel ends a waiting or paused run itself (runs/cancel.ts).
  if (isStudioCancellation(signal)) return run;
  // Abort is cooperative: never claim the underlying external work was cancelled.
  return { ...run, status: "failed", output: { error: String(signal.reason) } };
}

/** Only final saves use this facade: a resume takes its core claim before it owns an index row. */
function completionStore(ctx: StudioExecutionContext, owner: StudioRunOwner): WorkflowRunStore | undefined {
  const expected = revisionOwner(owner);
  if (expected === undefined) return undefined;
  const runs = Object.hasOwn(ctx, "runs") ? ctx.runs : undefined;
  if (runs === undefined) throw new Error("Revision ownership lost");
  // Core's own stores (SQLite, and Postgres as a run store URL opens it) hold these as class methods, not own properties.
  const save = runs instanceof SqliteWorkflowRunStore ? SqliteWorkflowRunStore.prototype.saveIfOwned.bind(runs)
    : runs instanceof PostgresWorkflowRunStore ? PostgresWorkflowRunStore.prototype.saveIfOwned.bind(runs)
    : Object.hasOwn(runs, "saveIfOwned") && typeof runs.saveIfOwned === "function" ? runs.saveIfOwned.bind(runs) : undefined;
  const get = runs instanceof SqliteWorkflowRunStore ? SqliteWorkflowRunStore.prototype.get.bind(runs)
    : runs instanceof PostgresWorkflowRunStore ? PostgresWorkflowRunStore.prototype.get.bind(runs)
    : Object.hasOwn(runs, "get") && typeof runs.get === "function" ? runs.get.bind(runs) : undefined;
  const list = runs instanceof SqliteWorkflowRunStore ? SqliteWorkflowRunStore.prototype.list.bind(runs)
    : runs instanceof PostgresWorkflowRunStore ? PostgresWorkflowRunStore.prototype.list.bind(runs)
    : Object.hasOwn(runs, "list") && typeof runs.list === "function" ? runs.list.bind(runs) : undefined;
  if (save === undefined || get === undefined || list === undefined) throw new Error("Revision ownership requires a store with saveIfOwned");
  return {
    get, list,
    saveIf: (id, build) => save(id, expected, build),
    save: async (record) => {
      const run = Object.hasOwn(record, "run") ? record.run : undefined;
      const id = run !== undefined && Object.hasOwn(run, "id") ? run.id : undefined;
      if (typeof id !== "string") throw new Error("Revision ownership lost");
      const saved = await save(id, expected, () => record);
      if (saved === undefined) throw new Error("Revision ownership lost");
      return saved;
    }
  };
}

async function executeRun(
  ctx: StudioExecutionContext, request: StudioRunRequest, owner: StudioRunOwner, execute: Execute, events: JsonObject[], queued?: StudioExecutionHooks["queued"]
): Promise<WorkflowRunRecord> {
  const requestMetadata = Object.hasOwn(request, "metadata") ? request.metadata : undefined;
  const metadata = publishedRequestMetadata(requestMetadata);
  const published = metadata === undefined ? {} : { metadata };
  const input: AgentWorkflowRunInput = {
    input: request.input,
    ...(!Object.hasOwn(ctx, "traceParent") || ctx.traceParent === undefined ? {} : { traceParent: ctx.traceParent }),
    ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
    ...(request.userId === undefined ? {} : { userId: request.userId }),
    ...(request.workspaceId === undefined ? {} : { workspaceId: request.workspaceId }),
    ...(requestMetadata === undefined ? {} : { metadata: requestMetadata })
  };
  const breakpoints = request.breakpoints === undefined ? {} : { breakpoints: { ...request.breakpoints } };
  const run = await execute({
    attempt: { kind: "new", workflow: ctx.fixture.workflow, input, ...breakpoints, ...(queued === undefined ? {} : { runId: queued.runId, createdAt: queued.createdAt }) }, input, history: [], ...breakpoints, ...published
  });
  // The record is created when the run started (the index row's time), not when its final save happens. A run
  // that was queued keeps the id and creation time it was given then; its runner attempt id is its execution id.
  if (queued !== undefined) {
    return (completionStore(ctx, owner) ?? ctx.runs).save({ workflow: ctx.fixture.workflow, input, run: { ...run, id: queued.runId }, streamEvents: events, createdAt: queued.createdAt, ...published });
  }
  return (completionStore(ctx, owner) ?? ctx.runs).save({ workflow: ctx.fixture.workflow, input, run, streamEvents: events, createdAt: run.startedAt, ...published });
}

// A fork or replay runs the current code from its planned checkpoint as a new run, seeded with what it inherits; the
// run it came from is never read or written here.
async function executeFork(
  ctx: StudioExecutionContext, input: AgentWorkflowRunInput, from: StudioResumePoint, owner: StudioRunOwner, execute: Execute, events: JsonObject[],
  breakpoints?: WorkflowBreakpoints
): Promise<WorkflowRunRecord> {
  const seed = { steps: from.previousSteps, checkpoints: from.previousCheckpoints };
  // A fork or replay answers nothing: it never carries the answers its parent's resume recorded.
  input = resumeApprovalInput(withoutLangGraphAnswers(input));
  const pause = breakpoints === undefined ? {} : { breakpoints: { ...breakpoints } };
  // Core's resume() skips `before` breakpoint checks on the initial resumed frontier (Continue must advance past a pause
  // there), so a fork/replay whose `before` breakpoint targets a node in `from.checkpoint.nextNodeIds` pauses first. A
  // bridge fork does so only as a plain replay: Continue refuses an edited fork's edit marker, so that one runs through.
  const bridgeFork = from.checkpoint.state.bridge;
  const beforeFrontier = !from.pauseAtStart && (!isBridgeWorkflow(ctx.fixture.workflow) || (isJsonObject(bridgeFork) && bridgeFork.studioFork === "replay"))
    && Array.isArray(breakpoints?.before) && from.checkpoint.nextNodeIds.some((nodeId) => breakpoints.before!.includes(nodeId));
  const resumePoint: StudioResumePoint = beforeFrontier ? { ...from, pauseAtStart: true } : from;
  let run: AgentWorkflowRunOutput;
  try {
    run = await execute({ attempt: { kind: "new", workflow: ctx.fixture.workflow, input, seed, ...pause }, input, from: resumePoint, history: [], ...pause });
  } catch (error) {
    // Core refused the checkpoint's graph before any step ran: a 409, as a resume answers it.
    const refusal = events.length === 0 ? graphChangedRefusal(error) : undefined;
    if (refusal !== undefined) throw refusal;
    throw error;
  }
  return (completionStore(ctx, owner) ?? ctx.runs).save({ workflow: ctx.fixture.workflow, input, run, streamEvents: events, createdAt: run.startedAt });
}

function withoutLangGraphAnswers(input: AgentWorkflowRunInput): AgentWorkflowRunInput {
  if (input.metadata === undefined || !Object.hasOwn(input.metadata, STUDIO_LANGGRAPH_ANSWERS)) return input;
  const { [STUDIO_LANGGRAPH_ANSWERS]: _answers, ...metadata } = input.metadata;
  return { ...input, metadata };
}

/**
 * Per resume request, a check that refuses a selected approval its caller may not decide (step approvers: the run's resume
 * route sets it). resumeRun runs it on the gates the resume selected, before execution, so a refusal releases the claim.
 */
export const resumeApprovalChecks = new WeakMap<StudioResumeRequest, (record: WorkflowRunRecord, approval: StudioSelectedApproval) => void>();

async function resumeRun(
  ctx: StudioExecutionContext, runId: string, request: StudioResumeRequest, owner: StudioRunOwner, execute: Execute, events: JsonObject[],
  batch?: readonly StudioResumeRequest[], onApproval?: (approval: StudioSelectedApproval) => void
): Promise<WorkflowRunRecord> {
  const store = ctx.runs;
  if (typeof store.saveIf !== "function") throw new StudioProtocolError("invalid_run", "Studio resume requires a store with atomic saveIf claims", 409);
  await importLegacyRun(store, ctx.legacy, runId);
  const entry = await ctx.index.get(runId);
  if (entry !== undefined) await omegaAgentExpectedRevision(ctx, entry.input, { continuingRunId: runId });
  if (mayHoldStaleBreakpoints(ctx.fixture.workflow)) {
    // A pre-index waiting record can also have a live override. Do not migrate a different workflow's run.
    const previous = await store.get(runId);
    if (previous?.status === "waiting" && workflowRunClaimId(previous) === undefined
      && previous.run.checkpoints.at(-1)?.id === request.checkpointId && sameStudioContinuationWorkflow(previous.workflow, ctx.fixture.workflow)) {
      await discardUnsupportedBreakpoints(ctx, previous.workflow, runId, owner);
    }
  }
  let claim;
  try { claim = await claimWaitingWorkflowRun(store, runId, { expectedCheckpointId: request.checkpointId, source: "omega-studio" }); }
  catch (error) {
    if (error instanceof WorkflowRunClaimError) throw new StudioProtocolError("invalid_run", error.message, 409);
    // A thrown write may have committed its claim. Do not release or execute on an unknown outcome.
    throw new StudioProtocolError("storage_unavailable", `Could not claim run: ${error instanceof Error ? error.message : String(error)}`, 503, { retryable: true, operation: "claim", outcome: "unknown" });
  }
  let executing = false;
  try {
    if (!sameStudioContinuationWorkflow(claim.record.workflow, ctx.fixture.workflow)) throw new StudioProtocolError("invalid_run", "Workflow changed since this run; load its original workflow before resuming", 409);
    const selected: StudioSelectedApproval[] = [];
    const resumed = batch === undefined ? studioResumeInput(claim.record, request, selected) : studioResumeInputs(claim.record, batch, selected);
    const checkApproval = resumeApprovalChecks.get(request);
    selected.forEach((approval) => checkApproval?.(claim.record, approval));
    // The LangGraph interrupts this resume answers: the attempt sends only those answers, and the run records them so a
    // Continue that recovers this attempt at the same checkpoint sends them again.
    const { answers, input } = studioLangGraphAnswers(claim.record, batch ?? [request], resumed);
    const checkpoint = claim.record.run.checkpoints.at(-1)!;
    // Validate before catchUp: a missing admission must not be silently reconstructed from core history.
    await omegaAgentExpectedRevision(ctx, input, { continuingRunId: runId });
    await ctx.events.catchUp(runId, claim.record.streamEvents);
    const history = (await ctx.events.list(runId)).map((item) => item.event);
    const from: StudioResumePoint = {
      checkpoint, previousSteps: claim.record.run.steps, previousCheckpoints: claim.record.run.checkpoints, ...(answers.length === 0 ? {} : { answers }), runId,
      ...(ownField(request, "allowUnfingerprintedCheckpoint") === true ? { allowUnfingerprintedCheckpoint: true } : {})
    };
    // A resume keeps the breakpoints the run was started with.
    const stored = (await ctx.index.get(runId))?.breakpoints;
    const breakpoints = stored === undefined ? {} : { breakpoints: stored };
    executing = true;
    const attempt: StudioRunAttempt = {
      kind: "resume", record: claim.record, workflow: ctx.fixture.workflow,
      input: indexResumeApprovals(input, claim.claimId, selected), coreClaimId: claim.claimId, ...breakpoints
    };
    selected.forEach(approval => onApproval?.(approval));
    const executionInput = resumeApprovalInput(input, selected);
    const run = await execute({ attempt, input: executionInput, from, base: claim.record, history, ...breakpoints });
    return await saveClaimedWorkflowRun(completionStore(ctx, owner) ?? store, continueWorkflowRunRecord({
      record: claim.record, workflow: ctx.fixture.workflow, input, run, streamEvents: events,
      checkpointId: checkpoint.id, source: "omega-studio", metadata: boundApprovalReceipts(claim.record, input)
    }), claim.claimId);
  } catch (error) {
    // After execution, a failed save has an unknown commit outcome and side effects may exist.
    // Keep the claim, fail closed, and require explicit recovery rather than replay them: nothing retries the
    // save, and only an explicit Continue (which recovers this claim) runs the interrupted run again.
    // Core refused the checkpoint's graph before any step ran (no fingerprint, or a changed graph): nothing happened, so
    // release the claim and answer 409, and the same resume can be retried with allowUnfingerprintedCheckpoint.
    const graphRefusal = events.length === 0 ? graphChangedRefusal(error) : undefined;
    if (graphRefusal !== undefined) {
      try { await releaseStudioClaim(store, runId, claim.claimId); }
      catch (cleanupError) { throw new AggregateError([graphRefusal, cleanupError], "Resume refusal and claim release failed"); }
      throw graphRefusal;
    }
    if (executing && isStudioWorkerExit(error)) throw error;
    if (executing && !refusedBeforeExecution(ctx, error, events)) {
      throw new StudioProtocolError("run_failed", `Continuation could not be finalized; claim retained for recovery: ${error instanceof Error ? error.message : String(error)}`, 503);
    }
    try { await releaseStudioClaim(store, runId, claim.claimId); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], "Resume validation and claim release failed"); }
    throw error;
  }
}

async function continueRun(
  ctx: StudioExecutionContext, runId: string, request: StudioContinueRequest, owner: StudioRunOwner, execute: Execute, events: JsonObject[],
  answer?: StudioContinueAnswer
): Promise<WorkflowRunRecord> {
  const entry = await ctx.index.get(runId);
  if (entry !== undefined) await omegaAgentExpectedRevision(ctx, entry.input, { continuingRunId: runId });
  const continuation = await claimStudioContinuation(ctx, runId, request, owner, answer);
  let executing = false;
  try {
    const from = continuation.approvals === undefined ? continuation.from : { ...continuation.from, runId };
    const base = { ...continuation.base, run: { ...continuation.base.run, steps: [...from.previousSteps], checkpoints: [...from.previousCheckpoints] } };
    const history = (await ctx.events.list(runId)).map((item) => item.event);
    const attempt: StudioRunAttempt = { kind: "continue", runId, steps: from.previousSteps, checkpoints: from.previousCheckpoints };
    executing = true;
    const run = await execute({
      attempt, input: resumeApprovalInput(continuation.input, continuation.approvals), from, base, history,
      ...(continuation.breakpoints === undefined ? {} : { breakpoints: continuation.breakpoints })
    });
    return await saveStudioContinuation(ctx, continuation, run, events);
  } catch (error) {
    // Core refused the checkpoint's graph before any step ran: release the claim and answer 409.
    const graphRefusal = events.length === 0 ? graphChangedRefusal(error) : undefined;
    if (graphRefusal !== undefined) {
      await releaseStudioContinuation(ctx, continuation);
      throw graphRefusal;
    }
    // Once execution began, keep the claim: the run shows interrupted again and Continue recovers it.
    if (executing && isStudioWorkerExit(error)) throw error;
    if (executing && !refusedBeforeExecution(ctx, error, events)) {
      throw new StudioProtocolError("run_failed", `Continue could not be finalized: ${error instanceof Error ? error.message : String(error)}`, 503);
    }
    await releaseStudioContinuation(ctx, continuation);
    throw error;
  }
}

// Only explicit pre-event adapter refusals may undo a claimed execution. Arbitrary transport failures
// still have unknown side effects, even if no event survived, and must retain their claims for recovery.
function refusedBeforeExecution(ctx: StudioExecutionContext, error: unknown, events: readonly JsonObject[]): boolean {
  if (events.length !== 0 || !(error instanceof StudioProtocolError)) return false;
  if (error.status === 400) return isBridgeWorkflow(ctx.fixture.workflow) && error.code === "invalid_run" && error.details?.refusal === "bridge_command_update_repeated_key";
  if (error.status !== 409) return false;
  if (isOmegaAgentWorkflow(ctx.fixture.workflow)) return error.code === "invalid_run"
    && (error.details?.refusal === "omega_agent_history_mismatch" || error.details?.refusal === "omega_agent_approval_mismatch");
  return isBridgeWorkflow(ctx.fixture.workflow) && ((error.code === "thread_busy" && error.details?.refusal === "bridge_thread_busy_before_execution")
    || (error.code === "invalid_run" && error.details?.refusal === "bridge_state_edit_uncertain"));
}

/** Validation has no execution side effects; a transient release failure may safely be retried. */
async function releaseStudioClaim(store: WorkflowRunStore, runId: string, claimId: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      if (await releaseWorkflowRunClaim(store, runId, claimId)) return;
      if (workflowRunClaimId(await store.get(runId)) !== claimId) return;
    } catch (error) { lastError = error; }
  }
  throw new StudioProtocolError("run_failed", `could not release Studio resume claim for ${runId}${lastError instanceof Error ? `: ${lastError.message}` : ""}`, 503);
}

const GRAPH_REFUSAL_CODES = ["workflow_graph_unfingerprinted", "workflow_graph_changed"] as const;

/**
 * 409 for core's graph refusal of a resume: a `WorkflowGraphChangedError`, or (from a worker, which rebuilds errors with
 * their own name and `code`) an error named `WorkflowGraphChangedError` whose own `code` is one of its two codes. Any
 * other error, whatever its code, is not a refusal. The message is core's fixed text for the code, not the error's own.
 */
function graphChangedRefusal(error: unknown): StudioProtocolError | undefined {
  if (error instanceof Error && ownField(error, "name") === "WorkflowApprovalBindingError") {
    return new StudioProtocolError("invalid_run", error.message, 409, { refusal: "approval_binding_mismatch" });
  }
  if (!(error instanceof Error) || ownField(error, "name") !== "WorkflowGraphChangedError") return undefined;
  const raw: unknown = error instanceof WorkflowGraphChangedError ? error.code : Object.hasOwn(error, "code") ? ownField(error, "code") : undefined;
  const code = GRAPH_REFUSAL_CODES.find((known) => known === raw);
  if (code === undefined) return undefined;
  return new StudioProtocolError("invalid_run", new WorkflowGraphChangedError(code, "", undefined, undefined).message, 409, { refusal: code });
}

// Declared last so the line numbers above are unchanged (the docs cite this file by line number).
import { boundApprovalReceipts } from "./interrupts/bound-approvals.js";
