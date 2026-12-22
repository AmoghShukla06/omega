// What the parent (`omega dev`) and the worker process say to each other: one concern, types only. Every
// call is answered (its acknowledgement carries the result or an error), so neither side ever acts on a
// message the other has not taken in. Everything crosses as JSON: no function, tool or app object does.

import type { StudioAskedRunUpdate } from "../runs/asked-run-store.js";
import type {
  AgentSpec, AgentWorkflow, AgentWorkflowCheckpoint, AgentWorkflowRunInput, AgentWorkflowRunOutput, AgentWorkflowStepResult,
  ConfiguredModel, JsonObject, RunSteerOutcome, WorkflowBreakpoints, WorkflowRunCreate, WorkflowRunRecord, AgentWorkflowRunStatus, MemoryScopeIdentity
} from "@omega/core";
import type { StudioEntryLoadError, StudioRunMemory, StudioSkippedConfig, StudioTypeScriptLoader } from "@omega/studio-protocol";
import type { StudioEntryDisplayMetadata, StudioGraphSchemas, StudioPresetDeclarations, StudioToolDeclaration } from "../project/types.js";
import type { StudioSocietyControlAction, StudioSocietyControlResult } from "@omega/studio-protocol";
import type { StudioToolAnswer, StudioToolAsk } from "../tool-approvals/attempt-scope.js";
import type { StudioTryModelReply, StudioTryModelRequest } from "../call-try/try-model.js";
import type { BridgeHistoryResult, BridgePendingInterruptsResult, BridgeSubgraphStateResult, BridgeSubgraphCheckpointsResult, BridgeSeedResult, BridgeSeedSuperstep, BridgeStoreOpRequest, BridgeStoreOpResult, BridgeThreadCopyResult, BridgeThreadStatesOptions, BridgeThreadStatesResult } from "@omega/studio-adapter-bridge";
import type { StudioBridgeStoreRead, StudioBridgeStoreReply } from "../memory/bridge-store.js";
import type { MemoryMutation, MemoryMutationResult } from "../runs/memory-write.js";
import type { StudioWorkerChildStoreCall } from "./child-store-channel.js";
import type { ServeAuthUser } from "../receipts/auth-user.js";
import type { StudioAskHandleBinding } from "../runs/ask-handle-scope.js";
import type { StudioCarriedAgent } from "../team/carried.js";

/** What the worker loads: a project (a directory or omega.studio.json), or one `--workflow` module. */
export type StudioWorkerTarget =
  | { readonly kind: "project"; readonly path: string }
  | { readonly kind: "workflow"; readonly modulePath: string; readonly cwd: string };

/** An entry body as the parent holds it: the declaration, and whether the worker can run it. */
export interface StudioWorkerEntryBody {
  readonly workflow?: AgentWorkflow;
  readonly agent?: AgentSpec;
  readonly agents: readonly AgentSpec[];
  readonly tools: readonly StudioToolDeclaration[];
  readonly outputSchema?: JsonObject;
  /** The agents the entry carries besides its own (team/carried.ts), read where the code is: the parent holds no app. */
  readonly carriedAgents?: readonly StudioCarriedAgent[];
  /** Alternative provider ids accepted by registered custom providers (e.g. support-desk `houseModel()`), keyed by model id. */
  readonly fallbackModelProviders?: Readonly<Record<string, readonly string[]>>;
  /** The worker has a fixture for it (an app, or a bare graph it runs on the runner). */
  readonly runnable: boolean;
}

export interface StudioWorkerEntry extends StudioEntryDisplayMetadata {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly source: { readonly module: string; readonly export: string | null };
  readonly inputSchema?: JsonObject;
  readonly presetDeclarations?: StudioPresetDeclarations;
  readonly graphSchemas?: StudioGraphSchemas;
  readonly loadError?: StudioEntryLoadError;
  readonly body?: StudioWorkerEntryBody;
  /** Enumerated from this generation's actual execution fixture, not its declaration. */
  readonly configuredModels?: readonly ConfiguredModel[];
  /** Which step of core's precedence supplies this entry's tool journal (`omega serve /health` reports it; never a value). */
  readonly toolJournal?: "explicit" | "default" | "run-store" | "none";
}

/** The methods a `--workflow` module's own `store` export has (records then live in it, through the worker). */
export type StudioWorkerStoreMethod = "save" | "get" | "list" | "saveIf" | "close";

export interface StudioWorkerProject {
  readonly name: string;
  readonly root: string;
  readonly source: "manifest" | "fallback" | "workflow";
  readonly entries: readonly StudioWorkerEntry[];
  /** Manifest env values: never sent to a browser (the parent redacts them from every body). */
  readonly secretValues: readonly string[];
  readonly exactSecretValues?: readonly string[];
  /** Config files found and not loaded (a langgraph.json Studio cannot run): fixed reason and fix text. */
  readonly skippedConfigs?: readonly StudioSkippedConfig[];
  /** Whether the worker, with the manifest env applied, sends traces to Future AGI. */
  readonly tracing: "on" | "off";
  /** A `--workflow` module's `store` export, when it has one. */
  readonly store?: { readonly methods: readonly StudioWorkerStoreMethod[] };
}

/** Where to resume from (a Continue or resume), with the run's steps and checkpoints up to it. */
export interface StudioWorkerResumePoint {
  readonly checkpoint: AgentWorkflowCheckpoint;
  readonly previousSteps: readonly AgentWorkflowStepResult[];
  readonly previousCheckpoints: readonly AgentWorkflowCheckpoint[];
  /** The durable run containing the selected checkpoint, distinct from the worker's attempt ID. */
  readonly runId?: string;
  /** A state write: stop at the checkpoint before anything runs. */
  readonly pauseAtStart?: boolean;
  /** Resume a checkpoint written before graph fingerprints, unchecked. Present only as `true`. */
  readonly allowUnfingerprintedCheckpoint?: boolean;
}

export interface StudioWorkerRunRequest {
  readonly attempt: string;
  readonly entryId: string;
  readonly input: AgentWorkflowRunInput["input"];
  readonly context: Omit<AgentWorkflowRunInput, "input" | "signal">;
  readonly breakpoints?: WorkflowBreakpoints;
  /** The parent reads its breakpoints again at every event and sends them back with the acknowledgement. */
  readonly liveBreakpoints: boolean;
  readonly from?: StudioWorkerResumePoint;
  /** Attach model text to model-stream events (the local content lane); absent means on. */
  readonly contentLane?: boolean;
  readonly recordAskedRuns?: true;
  /** Private literals for the trace mask in this worker; not execution input. */
  readonly reviewerNoteForms?: readonly string[];
  /** Server-validated ledger position; the adapter compares it with its public harness snapshot. */
  readonly sessionRevision?: number;
  /** The live serve request's verified user, for a LangGraph bridge run only; never stored by the worker. */
  readonly serverAuthUser?: ServeAuthUser;
  /** Handle authority from server admission, separate from the caller's run context. */
  readonly askHandles?: StudioAskHandleBinding | null;
  /** The daemon's byte limit on a model's answer (absent: none). The worker runs each agent step with it unless the spec sets its own. */
  readonly outputTruncationBytes?: number;
  /** The Studio store file whose child checkpoint tables the run's descendants write to: the worker opens that file itself. */
  readonly childCheckpointsLocation?: string;
  /**
   * The run's descendants have a child checkpoint store, but it names no file the worker could open (the Studio store is
   * `:memory:`). A run that nests workflows is refused then, since the worker could not write their history.
   */
  readonly childCheckpointsUnreachable?: true;
  /** The attempt is under revision ownership, so the worker asks the parent (`attemptFence`) before each tool call it dispatches. */
  readonly fenced?: boolean;
  /** The run id the descendants' rows are recorded under, when it is not the attempt's own (see `StudioAttemptOptions`). */
  readonly childCheckpointsRunId?: string;
  /** Request headers copied by langgraph.json `http.configurable_headers`: a LangGraph bridge run's configurable; never part of `context.metadata`. */
  readonly bridgeConfigurable?: JsonObject;
}

export interface StudioWorkerEventMessage {
  readonly attempt: string;
  /** The runner event as core's JSON (`agentWorkflowStreamEventToJson`). */
  readonly event: JsonObject;
}

/** The parent has recorded the event; a live breakpoint source sends its current breakpoints. */
export interface StudioWorkerEventAck {
  readonly breakpoints?: WorkflowBreakpoints;
}

export interface StudioWorkerReady {
  readonly pid: number;
  readonly node: string;
  /** The Node inspector's WebSocket URL, when the worker was started with --inspect. */
  readonly inspector: string | null;
}

export interface StudioWorkerAbort {
  readonly attempt: string;
  readonly reason: { readonly name: string; readonly message: string };
}

export interface StudioWorkerStoreCall {
  readonly method: "save" | "get" | "list" | "casSave";
  readonly id?: string;
  readonly record?: WorkflowRunCreate;
  readonly status?: AgentWorkflowRunStatus;
  /** casSave: the digest of the record the parent read (`studioRecordDigest`; null: none existed). */
  readonly expected?: string | null;
}

export type StudioWorkerStoreResult = WorkflowRunRecord | WorkflowRunRecord[] | null;

/** Calls the parent makes to the worker: [request, reply]. */
export interface StudioParentCalls {
  load: [{ readonly target: StudioWorkerTarget; readonly typescript: StudioTypeScriptLoader }, StudioWorkerProject];
  run: [StudioWorkerRunRequest, AgentWorkflowRunOutput];
  /** Mutations share the memory RPC's actual-send serving gate and bound-generation deadline. */
  listMemory: [{ readonly entryId: string; readonly identity: MemoryScopeIdentity; readonly mutation?: MemoryMutation; readonly search?: { readonly q?: string; readonly mode?: "semantic" | "lexical"; readonly scope?: StudioRunMemory extends { readonly available: true; readonly records: readonly (infer R)[] } ? R extends { readonly scope: infer S } ? S : never : never } }, StudioRunMemory | MemoryMutationResult];
  store: [StudioWorkerStoreCall, StudioWorkerStoreResult];
  shutdown: [Record<string, never>, { readonly errors: readonly string[] }];
  /** Model keys given this session: variables to set (a string) or remove (null) in the worker's environment. */
  env: [{ readonly values: Readonly<Record<string, string | null>>; readonly sessionKeys?: boolean }, null];
  /** Mask-only history from earlier generations; no variable names and no environment writes. */
  maskingHistory: [StudioWorkerSecrets, null];
  /** Try this call: one model call through the entry's own providers; no tool runs (call-try/try-model.ts). */
  tryCall: [StudioTryModelRequest, StudioTryModelReply];
  /** Steer a run executing in the worker (core steerRun): resolves when the message is folded in at the run's next tool boundary or the run settles first. */
  steer: [{ readonly runId: string; readonly message: string; readonly from?: string }, RunSteerOutcome];
  /** Apply a society control to the society registry in the worker process. */
  societyControl: [{ readonly runId: string; readonly scope: "member" | "swarm"; readonly taskId?: string; readonly action: StudioSocietyControlAction; readonly note?: string }, StudioSocietyControlResult];
  forgetBridgeThread: [{ readonly entryId: string; readonly threadId: string }, boolean | "ambiguous"];
  /** Deployment data erase: `stop` stops every live bridge child in the worker and refuses new starts; `allow` lifts the refusal. */
  bridgeLifecycle: [{ readonly action: "stop" | "allow" }, { readonly stopped: number }];
  copyBridgeThread: [{ readonly entryId: string; readonly sourceThreadId: string; readonly targetThreadId: string }, BridgeThreadCopyResult];
  /** A new thread holding only `checkpointId` (a native root checkpoint id) and its ancestry; separate from copyBridgeThread so a whole copy is never sent for it. */
  forkBridgeThread: [{ readonly entryId: string; readonly sourceThreadId: string; readonly targetThreadId: string; readonly checkpointId: string }, BridgeThreadCopyResult];
  /** With `snapshot`, native LangGraph ThreadState rows (BridgeThreadHistoryApp.readBridgeThreadStates); without it, unchanged. */
  readBridgeHistory: [{ readonly entryId: string; readonly threadId: string; readonly limit: number; readonly snapshot?: BridgeThreadStatesOptions;
    readonly checkpointNs?: string },
    BridgeHistoryResult | BridgeThreadStatesResult];
  /** Read-only declared child states under one root checkpoint (native get_state(subgraphs=True)). */
  readBridgeSubgraphs: [{ readonly entryId: string; readonly threadId: string; readonly checkpointId: string; readonly depth: number }, BridgeSubgraphStateResult];
  /** A ROOT checkpoint's declared-subgraph checkpoints (native root id in): ids, namespaces, next and time, never values. */
  readBridgeSubgraphCheckpoints: [{ readonly entryId: string; readonly threadId: string; readonly rootCheckpointId: string }, BridgeSubgraphCheckpointsResult];
  /** Read-only ids of the interrupts pending at the thread's native HEAD (and that head's checkpoint id). */
  readBridgePendingInterrupts: [{ readonly entryId: string; readonly threadId: string }, BridgePendingInterruptsResult];
  /** Read-only LangGraph entry Store (memory/bridge-store.ts); bounds are the bridge client's. */
  readBridgeStore: [{ readonly entryId: string; readonly read: StudioBridgeStoreRead }, StudioBridgeStoreReply];
  seedBridgeThread: [{ readonly entryId: string; readonly threadId: string; readonly supersteps: readonly BridgeSeedSuperstep[] }, BridgeSeedResult];
  /** One HTTP-store operation on a LangGraph bridge entry's own Store (serve /studio/v1/store). */
  bridgeStore: [{ readonly entryId: string; readonly request: BridgeStoreOpRequest }, BridgeStoreOpResult];
}

/** Every manifest env value the worker applied, sent (and acknowledged) before it imports any entry module. */
export interface StudioWorkerSecrets {
  readonly values: readonly string[];
  readonly exactValues?: readonly string[];
}

/** A tool call in one of the worker's attempts waits for a person; the reply is their decision. */
export interface StudioWorkerToolAsk {
  readonly attempt: string;
  readonly ask: StudioToolAsk;
}

/** Calls the worker makes to the parent. */
export interface StudioWorkerCalls {
  askedRun: [{ readonly attempt: string; readonly update: StudioAskedRunUpdate }, boolean];
  event: [StudioWorkerEventMessage, StudioWorkerEventAck];
  /** A call on the parent's child checkpoint store, for a worker whose Studio store has no file it could open. */
  childStore: [StudioWorkerChildStoreCall, unknown];
  secrets: [StudioWorkerSecrets, null];
  toolApproval: [StudioWorkerToolAsk, StudioToolAnswer];
  /** The attempt's ownership check before a tool call is dispatched in the worker; an error means the attempt no longer owns its run. */
  attemptFence: [{ readonly attempt: string }, null];
}

/** One-way notices the parent sends. */
export interface StudioParentNotices {
  abort: StudioWorkerAbort;
}

/** One-way notices the worker sends. */
export interface StudioWorkerNotices {
  ready: StudioWorkerReady;
}
