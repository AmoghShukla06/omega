// @omega/sdk - the public developer SDK for the Omega Agent Harness OS.
//
// This is a THIN RE-EXPORT FACADE, not a second implementation. Every symbol here is defined in
// @omega/core (the governed kernels: reality harness, promotion ledger, process kernel, memory log,
// sandbox, society scheduler, tool admission, skill signing), except the client for a deployed agent
// (`./remote/`), which lives in this package, and the reused project deployment client
// (`./deployments.js`). The facade exists to give the OSS release
// a stable, minimal, curated public API decoupled from the engine's internal churn - with its own
// versioned surface, license, and examples.
//
// WHAT IS DELIBERATELY ABSENT (the commercial boundary, enforced by layout): the daemon / server
// (`@omega/server` `os-daemon`), the billing engine, the managed-cloud service/registry/executor, and the console
// product are NOT re-exported here. The deployment client uses a narrow agent-server subpath,
// not its server root barrel. Neither client is for the
// hosted platform's APIs: they will be available in the Future AGI SDK (`pip install futureagi`,
// `npm i @future-agi/sdk`), not part of Omega. `connect` talks to an Omega agent server;
// `DeploymentClient` talks to a project control plane implementing omega-deploy/1.
// See docs/OPEN-CORE-BOUNDARY.md.
//
// The authoritative, drift-checked enumeration of this surface lives in `./surface.ts` (imported by the
// build) and `./surface.test.ts` (checked at test time).

// ── The define* framework + graduation (values) ────────────────────────────────
// `defineAgentProcess`, `defineSociety`, `runGovernedCommand` and `defineMemoryView` are methods of the
// handle `defineHarness` returns. Their core functions take the harness's internals first, so they are
// not exported here as values.
export {
  defineHarness,
  toManagedAgentSpec,
  HarnessSdkError,
  isHarnessSdkError
} from "@omega/core/harness-os-sdk";

// ── The LLM agent-authoring idiom (values): declare tools + a model provider, then `runAgent`. This is the
//    "prompt + tools + reasoning loop" surface a LangGraph/CrewAI developer reaches for — BYO-model, no daemon.
export { createOmega, agent, tool, runAgent } from "@omega/core/framework";
export type { DefineAgentOptions, OmegaAgent, OmegaAppOptions, AgentSpec, RunOutput, OutputTruncation } from "@omega/core";

// ── The SDK surface types (config, handles, definitions, results, errors) ──────
export type {
  HarnessConfig,
  HarnessDefinition,
  HarnessHandle,
  HarnessBudgetDefaults,
  HarnessPromotionPolicy,
  HarnessSandboxKind,
  ContainerSandboxOptions,
  GovernedCommandSpec,
  GovernedCommandResult,
  AgentProcessDefinition,
  AgentProcessHandle,
  AgentProcessContext,
  AgentProcessMain,
  AgentProcessResult,
  AgentVerifyInput,
  SdkAgentMemoryContext,
  SocietyDefinition,
  SocietyHandle,
  SocietyMemberDefinition,
  MemoryView,
  MemoryViewConfig,
  ToolHandle,
  ToolCallContext,
  ToolProbeEnv,
  SdkToolDefinition,
  SkillDefinition,
  SkillHandle,
  SkillAdmissionResult,
  GraduationOptions,
  HarnessSdkErrorCode
} from "@omega/core/harness-os-sdk";

// ── The managed SPEC shapes graduation produces (data only; NOT the managed service/daemon) ──
export type { ManagedAgentSpecInput, ManagedApprovalPolicy } from "@omega/core/harness-os-managed-agents";

// ── The sandbox provider contract (bring-your-own governed execution environment) ──
export type {
  SandboxProvider,
  SandboxWorkspace,
  SandboxWorkspaceSpec,
  SandboxExecInput,
  SandboxExecResult,
  SandboxProviderConfig
} from "@omega/core/harness-os-sandbox";
export { SandboxError, type SandboxErrorCode } from "@omega/core/harness-os-sandbox";

// ── The realtime room provider contract (bring-your-own room transport) ────────
export type {
  RealtimeRoomProvider,
  RealtimeRoomSession,
  RealtimeRoomEvent,
  RealtimeRoomParticipant,
  RealtimeRoomTurn
} from "@omega/core/harness-os-realtime-rooms";
export { RealtimeRoomError, isRealtimeRoomError, type RealtimeRoomErrorCode } from "@omega/core/harness-os-realtime-rooms";

// ── A deployed agent's client (values): `connect(url, { token })` to an agent server's `/studio/v1` API
//    (assistants, threads, runs, streams, interrupts), and `asTool` to call that agent from another one like a
//    local tool. It talks only to the URL it is given. `createRunStreamStore` keeps a run's stream as a snapshot a
//    view subscribes to; `@omega/sdk/react` wraps it in `useStream`, and this root imports no framework.
export { evaluate } from "./evaluate.js";
export type { EvaluateOptions, EvaluateResult, EvaluateRow, EvaluateExample, EvaluateScore, EvaluateScoreSummary, EvaluateError, EvaluatorFailure, EvaluatorArguments, EvaluatorReturn, Evaluator, EvaluateTarget, EvaluateDatasetClient } from "./evaluate.js";
export { Client, connect, asTool, remoteGraph, createRunStreamStore, RemoteAgentError, RemoteDefaultSetError, isRemoteAgentError, compilePrompt, PromptCompileError } from "./remote/index.js";
export type {
  RemotePrompts, RemotePrompt, RemotePromptVersion, RemotePromptVariable, RemotePromptRole, RemotePromptVariableType, RemotePromptSummary, RemotePromptList,
  RemotePromptVersionList, RemotePromptTagList, RemotePromptTagPointer, RemotePromptTagSet, RemotePromptTagDeleted,
  RemotePromptListOptions, RemotePromptVersionsOptions, RemotePromptGetOptions,
  RemotePromptPushOptions, RemotePromptRequestOptions
} from "./remote/prompts.js";
export type {
  RemoteMemory, RemoteMemoryRequestOptions, RemoteMemoryDreamOptions, RemoteMemoryDreamScheduleOptions,
  RemoteMemoryDreamHistoryOptions, RemoteDreamMetrics, RemoteDreamPhaseSummary, RemoteDreamDiffEntry,
  RemoteDreamReceipt, RemoteDreamScheduleConfig, RemoteDreamScheduleState, RemoteDreamHistory,
  RemoteDreamRollbackResult
} from "./remote/memory.js";
export type { RemoteDefaultSetResult, RemoteTraces, RemoteTrace, RemoteTraceNode } from "./remote/index.js";
export type {
  RunStreamStore,
  RunStreamStoreOptions,
  RunStreamSnapshot,
  RunStreamMessage,
  RunStreamSubmitOptions,
  RunStreamCommandOptions,
  RunStreamStorage,
  LangGraphRunStreamStore,
  LangGraphRunStreamStoreOptions,
  RemoteGraph,
  RemoteGraphConfig,
  RemoteGraphOptions,
  RemoteGraphConnectOptions,
  RemoteGraphTask,
  RemoteGraphHistory,
  RemoteGraphStreamOptions,
  RemoteGraphHistoryOptions,
  RemoteGraphState,
  RemoteGraphInterrupt,
  RemoteGraphCommand,
  RemoteToolOptions,
  RemoteAgentClient,
  RemoteClientLike,
  ClientOptions,
  RemoteCallerOptions,
  RemoteConnectOptions,
  RemoteFetch,
  RemoteHeaderValue,
  RemoteRequestHook,
  RemoteRequestSettings,
  RemoteRequestOptions,
  RemoteServerInfo,
  RemoteEntry,
  RemoteEntryList,
  RemoteModel,
  RemoteModelList,
  RemoteAssistants,
  RemoteAssistant,
  RemoteAssistantRef,
  RemoteAssistantConfig,
  RemoteAssistantVersion,
  RemoteAssistantCatalog,
  RemoteAssistantCreate,
  RemoteAssistantVersionCreate,
  RemoteAssistantDiff,
  RemoteAssistantDeleted,
  RemoteAssistantSearchOptions,
  RemoteAssistantCountOptions,
  RemoteAssistantVersionsOptions,
  RemoteAssistantSubgraphsOptions,
  RemoteAssistantSubgraph,
  RemoteAssistantSubgraphs,
  RemoteThreads,
  RemoteThread,
  RemoteThreadRun,
  RemoteThreadStatus,
  RemoteThreadList,
  RemoteThreadField,
  RemoteThreadSelected,
  RemoteThreadSelectedList,
  RemoteThreadCreate,
  RemoteThreadUpdate,
  RemoteThreadCountFilter,
  RemoteThreadTtl,
  RemoteThreadTtlInput,
  RemoteThreadQuery,
  RemoteThreadSearchQuery,
  RemoteThreadDeleted,
  RemoteThreadPruneOptions,
  RemoteThreadChat,
  RemoteChatView,
  RemoteChatMessage,
  RemoteChatUserMessage,
  RemoteChatAgentMessage,
  RemoteChatToolCall,
  RemoteChatRunPreset,
  RemoteChatOutputTruncation,
  RemoteChatChoice,
  RemoteChatNavigation,
  RemoteChatGetOptions,
  RemoteChatWriteOptions,
  RemoteChatSendOptions,
  RemoteThreadPruneResult,
  RemoteThreadPruned,
  RemoteThreadCopy,
  RemoteThreadState,
  RemoteSubgraphState,
  RemoteThreadStateOptions,
  RemoteThreadStateUpdate,
  RemoteThreadStateUpdateOptions,
  RemoteThreadStateUpdateResult,
  RemoteRunState,
  RemoteCheckpointState,
  RemoteHistoryPage,
  RemoteHistoryCheckpoint,
  RemoteHistoryBefore,
  RemoteCheckpointRef,
  RemoteStateInterrupt,
  RemoteStateField,
  RemoteThreadHistoryState,
  RemoteStateCheckpoint,
  RemoteThreadConfig,
  RemoteThreadSearchField,
  RemoteHistoryOptions,
  RemotePage,
  RemoteRuns,
  RemoteOmegaRuns,
  RemoteLangGraphRun,
  RemoteLangGraphRunItem,
  RemoteLangGraphRunPayload,
  RemoteLangGraphRunReadOptions,
  RemoteLangGraphJoinStreamOptions,
  RemoteLangGraphCancelOptions,
  RemoteLangGraphRunListOptions,
  RemoteLazyRunStream,
  RemoteRunErrorValue,
  RemoteRunStatusAlias,
  RemoteFrameView,
  RemoteExtraRequestFields,
  RemoteRun,
  RemoteRunDeleted,
  RemoteRunStep,
  RemoteRunStatus,
  RemoteRunRequest,
  RemoteRunPolicy,
  RemoteRunPolicyView,
  RemoteRunEvent,
  RemoteRunOptions,
  RemoteBreakpoints,
  RemoteRunBreakpoints,
  RemoteMemoryRecord,
  RemoteMemoryScope,
  RemoteRunMemory,
  RemoteMemoryCreate,
  RemoteMemoryCreated,
  RemoteMemoryDeleted,
  RemoteMemoryWriteOptions,
  RemoteCheckpointDrift,
  RemoteRunDrift,
  RemoteRunList,
  RemoteRunListItem,
  RemoteCancelAction,
  RemoteRunsCancelManyOptions,
  RemoteRunsCancelSelector,
  RemoteRunsCancelled,
  RemoteMultitaskStrategy,
  RemoteStreamMode,
  RemoteStreamPart,
  RemoteModeFrame,
  RemoteValuesFrame,
  RemoteValuesPart,
  RemoteJsonStreamPart,
  RemoteEventStream,
  RemoteRunStream,
  RemoteStreamOptions,
  RemoteRunStreamOptions,
  RemoteInterrupts,
  RemoteReceipts,
  RemoteReceipt,
  RemoteListedReceipt,
  RemoteReceiptList,
  RemoteReceiptQuery,
  RemoteReceiptBreak,
  RemoteReceiptBreakReason,
  RemoteReceiptVerification,
  RemoteInterrupt,
  RemoteInterruptDecision,
  RemoteInterruptList,
  RemoteInterruptQuery,
  RemoteInterruptResolveRequest,
  RemoteInterruptResolveOptions,
  RemoteInterruptResolved,
  RemoteInterruptResolution,
  RemoteInterruptsResolveRequest,
  RemoteInterruptsResolved,
  RemoteCrons,
  RemoteCron,
  RemoteCronCreate,
  RemoteCronKeywords,
  RemoteCronList,
  RemoteCronDeleted,
  RemoteCronOptions,
  RemoteStore,
  RemoteStoreItem,
  RemoteStoreSearchItem,
  RemoteStoreSearchResult,
  RemoteStoreDeleted,
  RemoteStoreOptions,
  RemoteStorePutOptions,
  RemoteStoreGetOptions,
  RemoteStoreSearchOptions,
  RemoteStoreNamespaceOptions,
  RemoteSignalOptions,
  RemoteEntryGraphOptions,
  RemoteStreamConnectedInfo,
  RemoteStreamReconnectInfo,
  RemoteGraphDocument,
  RemoteGraphNode,
  RemoteGraphEdge,
  RemoteGraphSubgraph,
  RemoteGraphIssue,
  RemoteEntrySchemas,
  RemoteDeclaredSchema,
  RemoteToolSchema,
  RemoteCheckpointPage,
  RemoteContinueOptions,
  RemoteRerunOptions,
  RemoteContinueRequest,
  RemoteResumeRequest,
  RemoteForkRequest,
  RemoteForkPatchOperation,
  RemoteForkStatePatchOperation,
  RemoteForkPatch,
  RemoteForkDecision,
  RemoteForkPlan,
  RemoteForkPreview,
  RemoteForkResult
} from "./remote/index.js";
export type { RemoteCancelOptions, RemoteCronUpdate, RemoteCronSortBy, RemoteCronCountFilter, RemoteCronSearchFilter } from "./remote/types.js";
export type { RemoteCommandUpdate, RemoteGoto, RemoteRunCommand, RemoteRunCommandRequest, RemoteSend } from "./remote/types.js";
export type { RemoteAssistantCreateKeywords, RemoteAssistantUpdateKeywords } from "./remote/assistant-keywords.js";
export type { RemoteRunFeedbackFilter, RemoteRunListFilters, RemoteRunClientFilters, RemoteRunIterateOptions, RemoteRunTimeBound } from "./remote/runs-list-filters.js";
export type {
  RemoteEvaluators, RemoteEvaluatorCreate, RemoteEvaluatorVersion, RemoteEvaluatorList, RemoteEvaluatorDeleted, RemoteEvaluatorQuery
} from "./remote/types.js";
export type {
  RemoteExperiments, RemoteExperimentWaitOptions, RemoteExperimentCreate, RemoteExperimentPresetRef, RemoteExperimentQuery, RemoteExperimentStartOptions, RemoteExperiment, RemoteExperimentSummary,
  RemoteExperimentList, RemoteExperimentResult, RemoteExperimentJudgeScore, RemoteExperimentRunPreset, RemoteExperimentStatus,
  RemoteExperimentResultStatus, RemoteExperimentComparison, RemoteExperimentChange, RemoteExperimentRowComparison, RemoteExperimentRowSide
} from "./remote/types.js";
export type {
  RemoteDatasets, RemoteDataset, RemoteDatasetList, RemoteDatasetSummary, RemoteDatasetRow, RemoteDatasetRowSource, RemoteDatasetDeleted,
  RemoteDatasetStepRef, RemoteDatasetRowRequest, RemoteDatasetRowUpdate, RemoteDatasetRowChanged, RemoteDatasetRowDeleted,
  RemoteDatasetRowPreview, RemoteTestRowOptions
} from "./remote/types.js";
export type {
  RemoteDatasetNewRow, RemoteDatasetAddRowsOptions, RemoteDatasetGetOptions, RemoteDatasetRowFilter, RemoteDatasetRowsAddedAll,
  RemoteDatasetBatchError, RemoteDatasetBatchFailure
} from "./remote/datasets-bulk.js";
export type { RemoteRunEvaluationRequest, RemoteRunEvaluation, RemoteRunEvaluationList } from "./remote/types.js";
export type {
  RemoteRunFeedbackRequest, RemoteRunFeedback, RemoteRunFeedbackList, RemoteRunFeedbackDeleted, RemoteRunFeedbackWriteOptions,
  RemoteRunFeedbackListOptions, RemoteRunFeedbackResource
} from "./remote/run-feedback.js";

// Project deployments are separate from the deployed agent runtime connection above.
export * from "./deployments.js";

// Ubiquitous Fleet HTTP/SSE client across Console (/os/*), Workspace (/workspace/*), and Agent Server (/studio/v1/*).
export { FleetClient, createFleetClient, FleetClientError, isFleetClientError } from "./fleet.js";
export type {
  FleetMode,
  FleetSurface,
  FleetControlTargetKind,
  FleetClientErrorCode,
  FleetClientOptions,
  FleetRequestOptions,
  FleetAgent,
  FleetAgentListOptions,
  FleetMarkdownAgentCreateInput,
  FleetWorkforceAgentCreateInput,
  FleetAgentCreateInput,
  FleetRunMessage,
  FleetRun,
  FleetInvokeOptions,
  FleetStreamOptions,
  FleetStreamEvent,
  FleetStream,
  FleetRunListQuery,
  FleetLogEntry,
  FleetLogsOptions,
  FleetRewindOptions,
  FleetForkOptions,
  FleetForkResult,
  FleetApproval,
  FleetApprovalQuery,
  FleetApproveOptions,
  FleetRejectOptions,
  FleetApprovalDecision,
  FleetControlOptions,
  FleetControlResult,
  FleetTrigger,
  FleetTriggerCreateInput,
  FleetTriggerFireOptions,
  FleetTriggerReceipt,
  FleetTriggerRotateOptions,
  FleetTriggerRotateResult,
  FleetTriggersClient,
  FleetScheduleCadence,
  FleetSchedule,
  FleetScheduleCreateInput,
  FleetScheduleUpdatePatch,
  FleetScheduleRun,
  FleetScheduleRunResult,
  FleetSchedulesClient,
  FleetBudgetCap,
  FleetBudgetCapChange,
  FleetBudgetQuery,
  FleetBudget,
  FleetBudgetPatch,
  FleetBudgetsClient,
  FleetDeleteResult
} from "./fleet.js";

export { PUBLIC_SDK_VALUE_EXPORTS } from "./surface.js";

// ── In-process tracing: `traced(fn)` spans and a wrapper for OpenAI-style clients, recorded to a sink you set (no server). ──
export { traced, setTraceSink, withTraceSink, wrapOpenAI } from "./tracing/traced.js";
export type { TracedKind, TracedOptions, WrapOpenAIOptions } from "./tracing/traced.js";
