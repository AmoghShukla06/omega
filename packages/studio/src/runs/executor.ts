// How one execution attempt runs: one concern. With an OmegaApp (a module's `app` export), runs and resumes
// go through app.runWorkflow and app.resumeWorkflow, so the workflow's own tools are scoped to the run and
// its carried guardrails attached, the same in a fresh process after a crash as in the first. Without one,
// the bare AgentWorkflowRunner runs the graph with the module's runner options, as before. Every attempt runs with
// Studio's taps on its events (model text, nested graphs' events, custom data: stream/modes/attempt-taps.ts), Studio's
// step hooks (each tool call in the run's stream, calls/step-hooks.ts) and inside the tool approval scope (a tool call
// that needs a person asks through the attempt's `calls`, tool-approvals/attempt-scope.ts). A preset run gets its
// agents' settings here, where the entry's code is (presets/apply.ts), and a run's own step limit (its metadata's
// `studioStepLimit`, loops.ts) replaces the entry's `maxSupersteps`: the worker runs this same function, so both paths do.

import { AsyncLocalStorage } from "node:async_hooks";
import {
  AgentWorkflowRunner, withAskAgentHandleScope,
  type AskAgentServerScope, type AgentSpec, type AgentWorkflowCheckpoint, type AgentWorkflowRunInput, type AgentWorkflowRunOutput, type AgentWorkflowStepResult,
  type AgentWorkflowStreamEventHandler, type OmegaRuntime, type OmegaWorkflowLike, type OmegaWorkflowResumeOptions,
  type OmegaWorkflowRunOptions, type WorkflowBreakpointsSource, type WorkflowChildCheckpointStore, type WorkflowStepHooks
} from "@omega/core";
import { studioStepLimitOf } from "@omega/studio-protocol";
import { langGraphResumeValue } from "../interrupts/langgraph-pause.js";
import { entryToolLookup, forgetStudioRunAsks, studioCallStepHooks } from "../calls/step-hooks.js";
import { studioGatewayStepEvents } from "../calls/gateway-step-events.js";
import { studioModelProvider } from "../keys/one-key.js";
import { frozenStudioModel, studioPresetAgents } from "../presets/apply.js";
import { registerStudioTeam } from "../team/register.js";
import { tapStudioRunEffort, withStudioRunEffort } from "./run-effort.js";
import { tapStudioRunSubagentModel, withStudioRunSubagentModel } from "./run-subagent-model.js";
import { studioProviderLookup } from "../prices/local-model.js";
import type { StudioWorkflowFixture } from "../server.js";
import { runWithStudioTaps } from "../stream/modes/attempt-taps.js";
import { runInStudioAttempt, type StudioAttemptCalls } from "../tool-approvals/attempt-scope.js";
import { releasingStudioTraces } from "./trace-release.js";
import type { ServeAuthUser } from "../receipts/auth-user.js";
import { studioAskedRunObserver } from "./asked-run-observer.js";
import type { StudioAskedRunRecorder } from "./asked-run-store.js";
import { studioWorkflowJournal } from "../worker/tool-journal.js";
import type { StudioAskHandleBinding } from "./ask-handle-scope.js";
import { withTracePayloadRedaction } from "@omega/core";
import { StudioReviewerNotes } from "../content-lane/reviewer-notes.js";

/** What Studio passes a run beyond core's options: how the attempt asks a person about tool calls. */
export interface StudioAttemptCallsOption {
  /** An OmegaApp ignores it (its runtime asks through Studio's `approveTool`); the worker's app forwards it. */
  readonly studioCalls?: StudioAttemptCalls;
  readonly studioAskedRuns?: StudioAskedRunRecorder;
  /** Adapter events obey the same content lane as workflow events, including in a worker. */
  readonly studioContentLane?: boolean;
  /** Expected harness revision derived by Studio from its complete admission ledger, not request input. */
  readonly studioSessionRevision?: number;
  /** The live serve request's verified user; only a LangGraph bridge app sends it on (as serverAuthUser), never stored. */
  readonly studioServerAuthUser?: ServeAuthUser;
  /** The server's handle authority, carried as data through worker IPC. Null denies handle access. */
  readonly studioAskHandles?: StudioAskHandleBinding | null;
  /** The daemon's answer byte limit, carried unchanged through a worker (see {@link StudioAttemptOptions.outputTruncationBytes}). */
  readonly studioOutputTruncationBytes?: number;
}

/** What Studio needs from an OmegaApp. */
export interface StudioWorkflowApp {
  runWorkflow(workflow: OmegaWorkflowLike, input: AgentWorkflowRunInput["input"], options?: OmegaWorkflowRunOptions & StudioAttemptCallsOption):
    Promise<AgentWorkflowRunOutput>;
  resumeWorkflow(workflow: OmegaWorkflowLike, input: AgentWorkflowRunInput["input"], options: OmegaWorkflowResumeOptions & StudioAttemptCallsOption):
    Promise<AgentWorkflowRunOutput>;
}

export interface StudioAttemptOptions {
  /** The run input, identity and metadata, plus this attempt's abort signal. */
  readonly input: AgentWorkflowRunInput;
  readonly onEvent: AgentWorkflowStreamEventHandler;
  readonly askedRuns?: StudioAskedRunRecorder;
  readonly breakpoints?: WorkflowBreakpointsSource;
  /** Attach model text to model-stream events (the local content lane; default on). */
  readonly contentLane?: boolean;
  /** Attempt-local display mask, seeded before dispatch; not part of Core's input. */
  readonly reviewerNotes?: StudioReviewerNotes;
  /** Trusted expected Omega Agents session position, carried unchanged through a worker. */
  readonly sessionRevision?: number;
  /** How the attempt asks a person about a tool call; without it, a call that needs approval is refused. */
  readonly calls?: StudioAttemptCalls;
  /** Where the attempt's descendants write their checkpoints, by child run id. */
  readonly childCheckpoints?: WorkflowChildCheckpointStore;
  /**
   * The run id the descendants' rows are recorded under when it is not the attempt's own: a run that continues or resumes keeps
   * its Studio id while each attempt gets an id of its own, and deleting the run must reach what every attempt wrote.
   */
  readonly childCheckpointsRunId?: string;
  /** The live serve request's verified user, carried unchanged through a worker; never part of the stored input. */
  readonly serverAuthUser?: ServeAuthUser;
  /** Private handle partition furnished by Studio's run admission. */
  readonly askHandles?: StudioAskHandleBinding | null;
  /**
   * The served daemon's byte limit on a model's answer (UTF-8 bytes); absent when the daemon applies none. Each agent step
   * runs with it as its run option `outputTruncation` unless its agent spec sets its own (run option > agent spec > daemon).
   */
  readonly outputTruncationBytes?: number;
}

/** Without a channel to a person, nobody can approve a call. */
export const NOBODY: StudioAttemptCalls = { askTool: async () => ({ approved: false, reason: "Nobody can approve tool calls in this run." }) };

/** The checkpoint a resume or Continue starts from, with the run's steps and checkpoints up to it. */
export interface StudioResumePoint {
  readonly checkpoint: AgentWorkflowCheckpoint;
  readonly previousSteps: readonly AgentWorkflowStepResult[];
  readonly previousCheckpoints: readonly AgentWorkflowCheckpoint[];
  /** Stop at `checkpoint` before anything runs (a state write: core's resume `pauseAtStart`). */
  readonly pauseAtStart?: boolean;
  /**
   * The LangGraph interrupt keys this resume answers (a decision or POST resume, or a Continue recovering one): a
   * bridged LangGraph pause resumes with those answers from the run's `workflowResumes` bag instead of the run's input.
   * Unset for a Continue at a breakpoint, a fork and a replay, which never substitute an answer.
   */
  readonly answers?: readonly string[];
  /** The Studio run this resume continues: core's warnings about the resume (a key no pause takes) name it. */
  readonly runId?: string;
  /** Resume a checkpoint written before graph fingerprints, unchecked (core logs a warning). Set only by a resume request that says `true`. */
  readonly allowUnfingerprintedCheckpoint?: boolean;
}

const traceNotes = new AsyncLocalStorage<StudioReviewerNotes>();

/** Pass the attempt's display provenance to a worker, where Core's trace sink runs. */
export function workerTraceReviewerNotes(): readonly string[] | undefined { return traceNotes.getStore()?.forms(); }

/** Runs the fixture's workflow from the start, or from `from`, with Studio's taps, step hooks and approval scope. */
export function runStudioAttempt(fixture: StudioWorkflowFixture, options: StudioAttemptOptions, from?: StudioResumePoint): Promise<AgentWorkflowRunOutput> {
  const app = fixture.app as (StudioWorkflowApp & { readonly runtime?: OmegaRuntime }) | undefined;
  const runtime = app === undefined ? fixture.runnerOptions?.runtime : app.runtime;
  // Studio's own store keeps the run's events; the app's in-memory sink gives them back when the attempt ends.
  const binding = options.askHandles;
  let runId = binding?.runId;
  const resolveScope = binding === undefined ? undefined : (): AskAgentServerScope | undefined => {
    if (binding === null || runId === undefined) return undefined;
    const { threadId, userId, workspaceId } = binding;
    return { sessionId: JSON.stringify(threadId === null ? ["run", runId] : ["thread", threadId]), userId, workspaceId };
  };
  const notes = options.contentLane !== false ? undefined
    : options.reviewerNotes ?? new StudioReviewerNotes(options.input.metadata, from?.previousSteps, from?.checkpoint);
  const onEvent = (binding == null || runId !== undefined) && notes === undefined ? options.onEvent
    : async (event: Parameters<AgentWorkflowStreamEventHandler>[0]) => {
      notes?.readResults(event.step?.output);
      await options.onEvent(event);
      // Studio has recorded the workflow and its link before the first event callback returns.
      if (binding != null && event.kind === "workflow.started") runId ??= event.workflowRunId;
    };
  const evidence = studioGatewayStepEvents(onEvent, from?.previousSteps);
  tapStudioRunEffort(runtime);
  tapStudioRunSubagentModel(runtime);
  const execute = (attempt = options) => releasingStudioTraces(runtime?.trace, async () => {
    const result = await runWithStudioTaps({ runtime, onEvent: evidence.onEvent, contentLane: options.contentLane ?? true },
      (onEvent) => withStudioRunEffort(options.input.metadata,
        () => withStudioRunSubagentModel(options.input.metadata, () => runUntapped(fixture, { ...attempt, onEvent }, from, resolveScope))));
    // Ordering contract (calls/gateway-step-events.ts): Core's events are forwarded as they happen and never held back
    // or reordered. Evidence on a step event is recorded BEFORE that event; evidence found only on the failed step result
    // returned here is appended AFTER workflow.failed, which Core has already forwarded. It is still durable before the
    // caller settles the run, because the caller persists the failed result only once this promise resolves. The replay
    // fold and the panels key rows by request and node, never by their position relative to a failure event.
    await evidence.recordResult(result);
    // A run that succeeded has no later attempt to collect an open ask of its step hooks (calls/step-hooks.ts).
    if (result.status === "succeeded") forgetStudioRunAsks(result.id);
    return result;
  });
  if (notes === undefined) return execute();
  const calls = options.calls;
  return traceNotes.run(notes, () => withTracePayloadRedaction(notes.redact, () => execute(calls === undefined ? options : {
    ...options, calls: { ...calls, askTool: async (ask) => {
      const answer = await calls.askTool(ask);
      notes.readToolDecision(answer, ask);
      return answer;
    } }
  })));
}

function runUntapped(
  fixture: StudioWorkflowFixture, options: StudioAttemptOptions, from?: StudioResumePoint, resolveScope?: () => AskAgentServerScope | undefined
): Promise<AgentWorkflowRunOutput> {
  // When an offline echo-stub entry switches onto a real vendor:model for a run or thread,
  // register its native provider lazily on the runtime so the run executes without restarting omega dev.
  const selectedModel = frozenStudioModel(options.input.metadata)?.effective;
  if (selectedModel !== undefined && selectedModel.includes(":")) {
    const appLike = fixture.app as { readonly providers?: OmegaRuntime["providers"]; readonly runtime?: { readonly providers?: OmegaRuntime["providers"] } } | undefined;
    const registries = [appLike?.providers, appLike?.runtime?.providers, fixture.runnerOptions?.runtime?.providers];
    for (const providers of registries) {
      if (providers !== undefined && typeof providers.has === "function" && typeof providers.register === "function"
        && providers.has("echo") && !providers.has(selectedModel)) {
        try { providers.register(studioModelProvider(selectedModel)); } catch { /* contract reports unknown route */ }
      }
    }
  }
  // The entry's team is on its app before the run starts, so the entry's other agents are offered the agents a person added.
  registerStudioTeam(fixture, options.input.metadata);
  const presetAgents = studioPresetAgents(fixture, options.input.metadata);
  const stepLimit = studioStepLimitOf(options.input.metadata) ?? fixture.runnerOptions?.maxSupersteps;
  const toolOf = entryToolLookup(fixture.definition, fixture.app);
  const fence = options.calls !== undefined && Object.hasOwn(options.calls, "fence") ? options.calls.fence : undefined;
  const stepHooks = studioCallStepHooks({ emit: options.onEvent, toolOf, ...(options.outputTruncationBytes === undefined ? {} : { outputTruncationBytes: options.outputTruncationBytes }), providerOf: studioProviderLookup(fixture), ...(fence === undefined ? {} : { fence }) });
  const schemaOf = (name: string) => toolOf(name)?.inputSchema;
  return runInStudioAttempt(options.calls ?? NOBODY, schemaOf, () => stepHooks.runWithAgentToolCalls(() => {
    if (fixture.app !== undefined) return runWithApp(fixture, fixture.app, options, stepHooks, from, presetAgents, stepLimit, resolveScope);
    const runStoreJournal = studioWorkflowJournal(fixture.workflow.id);
    const runner = new AgentWorkflowRunner({
      ...(fixture.runnerOptions ?? {}),
      ...(presetAgents === undefined ? {} : { agents: [...(fixture.runnerOptions?.agents ?? []), ...presetAgents] }),
      ...(stepLimit === undefined ? {} : { maxSupersteps: stepLimit }),
      ...(runStoreJournal === undefined ? {} : { runStoreJournal }),
      onEvent: options.onEvent,
      // Studio streams child runs from their traces under studio.subgraph, and records only the run's own steps and
      // checkpoints, so Core's forwarded child events stay off here.
      subgraphs: false,
      stepHooks,
      ...(options.childCheckpoints === undefined ? {} : { childCheckpoints: options.childCheckpoints }),
      ...(options.childCheckpointsRunId === undefined || options.childCheckpoints === undefined ? {} : { childCheckpointsRunId: options.childCheckpointsRunId }),
      ...(options.breakpoints === undefined ? {} : { breakpoints: options.breakpoints })
    });
    const execute = () => from === undefined ? runner.run(fixture.workflow, options.input) : runner.resume(fixture.workflow, options.input, from);
    return resolveScope === undefined ? execute() : withAskAgentHandleScope(resolveScope, execute);
  }));
}

function runWithApp(
  fixture: StudioWorkflowFixture, app: StudioWorkflowApp, options: StudioAttemptOptions, stepHooks: WorkflowStepHooks,
  from?: StudioResumePoint, presetAgents?: readonly AgentSpec[], stepLimit?: number, resolveScope?: () => AskAgentServerScope | undefined
): Promise<AgentWorkflowRunOutput> {
  const { input, ...context } = options.input;
  const runnerOptions = fixture.runnerOptions;
  const runOptions: OmegaWorkflowRunOptions & StudioAttemptCallsOption = {
    ...context,
    onEvent: options.onEvent,
    // As in runUntapped: child runs reach Studio through their traces, not the app's onEvent.
    subgraphs: false,
    studioContentLane: options.contentLane ?? true,
    ...(options.sessionRevision === undefined ? {} : { studioSessionRevision: options.sessionRevision }),
    stepHooks,
    ...(options.calls === undefined ? {} : { studioCalls: options.calls }),
    ...(options.askedRuns === undefined ? {} : {
      studioAskedRuns: options.askedRuns,
      // The project can load its own Core copy. Enter the observation scope in that app, not Studio's Core.
      askedRunObserver: studioAskedRunObserver(fixture, options.askedRuns, options.contentLane ?? true)
    }),
    ...(options.serverAuthUser === undefined ? {} : { studioServerAuthUser: options.serverAuthUser }),
    ...(options.askHandles === undefined || resolveScope === undefined ? {} : { studioAskHandles: options.askHandles, askAgentHandleScope: resolveScope }),
    ...(options.outputTruncationBytes === undefined ? {} : { studioOutputTruncationBytes: options.outputTruncationBytes }),
    ...(options.breakpoints === undefined ? {} : { breakpoints: options.breakpoints }),
    ...(options.childCheckpoints === undefined ? {} : { childCheckpoints: options.childCheckpoints }),
    ...(options.childCheckpointsRunId === undefined || options.childCheckpoints === undefined ? {} : { childCheckpointsRunId: options.childCheckpointsRunId }),
    ...(runnerOptions?.agents === undefined && presetAgents === undefined ? {} : { agents: [...(runnerOptions?.agents ?? []), ...(presetAgents ?? [])] }),
    ...(stepLimit === undefined ? {} : { maxSupersteps: stepLimit }),
    ...(runnerOptions?.maxConcurrency === undefined ? {} : { maxConcurrency: runnerOptions.maxConcurrency })
  };
  const definition = fixture.definition ?? fixture.workflow;
  if (from === undefined) return app.runWorkflow(definition, input, runOptions);
  // A LangGraph pause behind the bridge resumes with the answers this resume gave for it, not the run's input. The
  // value is computed here, so a worker's app resumes with the same value: `answers` itself is never passed on.
  const { answers, ...point } = from;
  const answer = answers === undefined ? undefined : langGraphResumeValue(fixture.workflow, from.previousSteps, from.checkpoint, context.metadata, answers);
  return app.resumeWorkflow(definition, answer ?? input, { ...runOptions, ...point });
}
