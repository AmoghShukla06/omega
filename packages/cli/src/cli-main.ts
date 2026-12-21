let currentProcessCommand: typeof import("@omega/studio").currentProcessCommand =
  studioProcessCommandNotLoaded; // set by loadStudioProcessCommand (#12848)
import { SANDBOX_COMMAND_USAGE } from "./sandbox-command.js";
import { withOutputTruncationNotice } from "./output-truncation.js";
import { commandOwnsProcess, markBinOwnsProcess } from "./bin-process.js";
import { cliVersion } from "./cli-version.js";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { registerHostedSandboxProviders } from "@omega/sandbox-hosted-provider";
let {
  TerminalBenchDockerWorkspace,
  createSelfImprovementBenchmarkGateResult,
  createWorkerPatchCaptureFromRepairRun,
  FileTerminalBenchRepairCheckpointStore,
  FileTerminalBenchWorkspaceSnapshotStore,
  captureTerminalBenchWorkspaceFingerprint,
  createTerminalBenchSafeRepairRuntime,
  createTerminalBenchWorkspaceSnapshot,
  evaluateTerminalBenchWorkspaceFreshness,
  probeTerminalBenchPreSolvedWorkspace,
  summarizeTerminalBenchWorkspaceFreshness,
  createTerminalBenchRunPlan,
  importSelfImprovementBenchmarkRunEvidence,
  loadTerminalBenchTask,
  registerTerminalTools,
  runTerminalBenchRepairLoop,
  selfImprovementBenchmarkGateResultToJson,
  selfImprovementBenchmarkRunEvidenceToJson,
  summarizeSelfImprovementBenchmarkGateResult,
  summarizeSelfImprovementBenchmarkRunEvidence,
  summarizeRepairRunRecord,
  terminalBenchRepairCheckpointResumeSteps,
  terminalBenchWorkspaceSnapshotRef,
  validateTerminalBenchTask,
  runTuiCorpusCommand,
} = {} as typeof import("@omega/bench");
import type {
  // the values above: set by loadBenchFamily, which bench() awaits (#12848)
  TerminalBenchRepairCheckpoint,
  TerminalBenchRepairLoopPlan,
  TerminalBenchRepairRunRecord,
  TerminalBenchRepairRunStore,
  TerminalBenchRepairRunResult,
  TerminalBenchTask,
  TerminalBenchValidationResult,
  TerminalBenchWorkspaceFreshness,
} from "@omega/bench";
let {
  benchBridgeVerifyCommand,
  benchHarborRepairProofCommand,
  benchOfficialGateCommand,
  benchOfficialImportCommand,
  benchOfficialPlanCommand,
  benchOfficialResumeCommand,
  benchOfficialRunCommand,
} = {} as typeof import("./bench-official-command.js");
let { benchOfficialCampaignCommand } = {} as typeof import("./bench-official-campaign-command.js");
import {
  staleRunningReport,
  workerStaleJson,
  workerExitVerdict,
  workerExitCodeHelp,
  type StaleRunningReport,
  type WorkerExitVerdict,
} from "./worker-exit-code.js";
import { modelSmokeExitCodeHelp } from "./model-smoke-exit-code.js";
import {
  CONTEXT_COMMANDS,
  PERMISSIONS_COMMANDS,
  MEMORY_COMMANDS,
  RUNTIME_ADAPTER_COMMANDS,
  RELEASE_COMMANDS,
  FEATURES_COMMANDS,
  MODEL_COMMANDS,
  WORKFLOW_COMMANDS,
  DELEGATED_WORK_COMMANDS,
  A2A_COMMANDS,
  CODE_WORKER_COMMANDS,
  AGENT_MAILBOX_COMMANDS,
  LEARNING_COMMANDS,
  SCHEMA_COMMANDS,
  FRAMEWORK_COMMANDS,
  PROMPT_COMMANDS,
  PERSONAL_COMMANDS,
  renderFamilyHelp,
  renderFamilyReference,
} from "./family-command-lines.js";
import { renderSupplementalFamilyReferences } from "./family-reference-supplement.js";
import { needsCentralHelp, renderCentralCommandHelp, requestsHelp } from "./cli-command-help.js";
import { localServerNote, vendorListText } from "./connect/vendor-argument.js";
import {
  FAMILIES_WITH_OWN_SUBCOMMAND_HELP,
  PATHS_WITH_OWN_HELP,
  REFERENCE_NAME,
  asksMorePathForOwnHelp,
  resolveSubcommandHelp,
} from "./cli-subcommand-help.js";
import { renderFastTopLevelHelp } from "./startup-fast-path.js";
import {
  PROJECT_CAPABILITIES_FILENAME,
  findProjectCapabilitiesFile,
  loadProjectCapabilities,
  registerProjectCapabilities,
} from "./project-capabilities.js";
import { installDefaultMemoryEmbedder } from "./model-resolver.js";
let {
  benchDockerPlanCommand,
  benchDockerSmokeCommand,
  terminalBenchDockerWorkspaceOptionsFromArgs,
} = {} as typeof import("./bench-docker-command.js");
let {
  benchSchedulePlanCommand,
  benchSchedulePreflightCommand,
  benchScheduleRunCommand,
  benchScheduleRunsCommand,
} = {} as typeof import("./bench-schedule-command.js");
let {
  benchAttemptFeedbackCommand,
  benchDashboardCommand,
  benchPolicyPresetCommand,
  benchPolicyPresetsCommand,
  benchScoreLoopCommand,
  benchScoreLoopCycleCommand,
  benchScoreLoopCycleRunCommand,
  benchScoreLoopDispatchCommand,
  benchScoreLadderPlanCommand,
  benchScoreLadderCycleRunCommand,
  benchScoreLadderRunChainCommand,
  benchScoreLoopNextCommand,
  benchScoreLoopRepairCycleCompareCommand,
  benchScoreLoopRepairCycleRunCommand,
  benchScoreLoopRepairChainCommand,
  benchScoreLoopRunChainCommand,
  benchScoreLoopRunNextCommand,
  benchTop5PriorityPlanCommand,
  benchTop5PriorityRunNextCommand,
} = {} as typeof import("./bench-readiness-command.js");
let {
  benchRepairCheckpointGetCommand,
  benchRepairCheckpointsCommand,
  benchRepairGetCommand,
  benchRepairListCommand,
  benchRepairRegressionCommand,
  benchRepairReportCommand,
  benchRepairSnapshotGetCommand,
  benchRepairSnapshotsCommand,
} = {} as typeof import("./bench-repair-artifacts-command.js");
let { closeTerminalBenchRunStore, terminalBenchRepairRunStoreFromPath } =
  {} as typeof import("./bench-run-stores.js");
import {
  durabilityPresetFromArgs,
  omegaCliBenchmarkStorePathsFromArgs,
  omegaCliStorePathDefaults,
  storePathFromArgs,
} from "./durability-preset.js";
let {
  benchSubmissionPackageCommand,
  benchSubmissionRemoteCommand,
  benchSubmissionRemoteExecuteCommand,
  benchSubmissionTransportCommand,
  benchSubmissionTransportExecuteCommand,
} = {} as typeof import("./bench-submission-command.js");
let { benchSiaGateCommand, benchSiaImportCommand, benchSiaInspectCommand, benchSiaPlanCommand } =
  {} as typeof import("./bench-sia-command.js");
let { benchTauGateCommand, benchTauImportCommand, benchTauPlanCommand } =
  {} as typeof import("./bench-tau-command.js");
let { blueprintCommand } = {} as typeof import("./blueprint-command.js");
// capability-packs-command (@omega/studio): imported by its dispatch branch in main() (startup slice 2, #12848).
import { studioDevUsage } from "./studio-dev-usage.js"; // dev-command itself (@omega/studio) is imported by the `dev` branch
// @omega/agent-harness/agents: imported by the `agents` branch of main() (startup slice 2, #12848).
import { workflowDispatchPolicyReceiptCommand } from "./workflow-dispatch-policy-receipt-command.js";
import {
  CLI_APPROVAL_CLAIM_SOURCE,
  CLI_RESUME_CLAIM_SOURCE,
  claimWaitingWorkflowRunForCli,
  refuseDisallowedWorkflowApproval,
  refuseUnavailableAgents,
  refuseUnavailableTools,
  releaseLeftoverClaimIfAsked,
  requireWaitingWorkflowRunForCli,
  resumeUnderClaim,
  workflowApprovalsForCliResume,
  workflowGraphResumeSwitches,
  workflowResumeValueFromArgs,
  workflowWaitStates,
} from "./workflow-resume-claim.js";
import {
  isWorkflowRunStoreSubcommand,
  workflowRunStoreCommand,
} from "./workflow-run-store-command.js";
import {
  envFromArgs,
  subagentCommand,
  subagentRuntimeFromArgs,
  subagentTaskFromArgs,
} from "./subagent-command.js";
import { type DelegatedWorkLaneExecutor } from "./delegated-work-lane-runner.js";
import {
  delegatedWorkDispatchRunEvalCommand,
  delegatedWorkWorkerPoolEvalCompareCommand,
  delegatedWorkWorkerPoolEvalCommand,
  type DelegatedWorkEvalCommandDeps,
} from "./delegated-work-eval-command.js";
import {
  delegatedWorkTeamOptimizeCommand,
  type DelegatedWorkOptimizationCommandDeps,
} from "./delegated-work-optimization-command.js";
import {
  delegatedWorkGetCommand,
  delegatedWorkLeaseTransitionCommand,
  delegatedWorkListCommand,
  delegatedWorkSaveCommand,
  type DelegatedWorkArtifactCommandDeps,
  type DelegatedWorkLeaseTransitionCommandDeps,
} from "./delegated-work-artifact-command.js";
import {
  delegatedWorkArtifactStoreFromPath,
  withDelegatedWorkArtifactStore,
} from "./delegated-work-artifact-store.js";
import {
  evalRegistryFromPath,
  recordEvalRunFromArgs,
  recordedEvalRunLines,
  withEvalRegistry,
  type RecordedEvalRun,
} from "./eval-registry-store.js";
import {
  collectDueWaitingRunExpiries,
  durableRunStoreFromPath,
  workflowApprovalRecordsForRun,
  workflowRunStoreFromPath,
  withDurableRunStore,
  withWorkflowRunStore,
} from "./run-stores.js";
import {
  workflowRunStoreHelpLines,
  workflowRunStoreUsageFragment,
} from "./workflow-run-store-path.js";
import {
  createDefaultToolRegistry,
  createDefaultSkillRegistry,
  evaluateSpecContractReadiness,
  projectRuntimeCapabilities as resolveProjectRuntimeCapabilities,
} from "./contract-registries.js";
import {
  contractProviderDefaults,
  contractProviderDefaultsJson,
  formatContractProviderDefaults,
  keylessBackendProvider,
  type MissingKeyWarning,
} from "./contract-provider-defaults.js";
import {
  RunRoutePolicyStoreMissingError,
  resolveRunRoutePolicyStore,
  routePolicyDisclosures,
} from "./run-route-policy.js";
import {
  discloseContextRepairPolicyNotices,
  refuseLocalWorkerRunFlags,
  runContextRepairPolicyOptions,
  runMemoryStoreFromArgs,
  selectRunContextRepairPolicies,
} from "./run-context-repair-policies.js";
import {
  hasWorkflowRunStoreOptOut,
  workflowRunStorePath,
  workflowRunStoreWritePath,
} from "./workflow-run-store-path.js";
import {
  agentReleaseOnlineEvalWorkerRunStoreFromPath,
  appProofBundleDriftWorkerRunStoreFromPath,
} from "./worker-run-stores.js";
import {
  delegatedWorkAdapterGetCommand,
  delegatedWorkAdapterListCommand,
  delegatedWorkAdapterRunCommand,
  type DelegatedWorkAdapterRunCommandDeps,
  delegatedWorkAdapterSaveCommand,
} from "./delegated-work-adapter-command.js";
import {
  delegatedWorkFromSubagentCommand,
  delegatedWorkMergeCommand,
  delegatedWorkPatchReleaseGateCommand,
  delegatedWorkRestCommand,
  delegatedWorkReviewCommand,
  type DelegatedWorkReceiptCommandDeps,
} from "./delegated-work-receipt-command.js";
import {
  delegatedWorkPatchCompareCommand,
  delegatedWorkPatchCaptureCommand,
  delegatedWorkPatchPolicyEvalCommand,
  delegatedWorkRunCommand,
  type DelegatedWorkRunCommandDeps,
} from "./delegated-work-run-command.js";
import {
  delegatedWorkMailboxRunCommand,
  type DelegatedWorkMailboxRunCommandDeps,
} from "./delegated-work-mailbox-run-command.js";
import {
  delegatedWorkMailboxLoweringOptions as delegatedWorkMailboxLoweringOptionsFromModule,
  delegatedWorkMailboxWorkerFromArgs as delegatedWorkMailboxWorkerFromArgsFromModule,
  delegatedWorkSubagentSessionSummary as delegatedWorkSubagentSessionSummaryFromModule,
  type DelegatedWorkMailboxWorkerHelpersDeps,
} from "./delegated-work-mailbox-worker-helpers.js";
import {
  delegatedWorkMailboxInteractiveTurnDeliveryInput as delegatedWorkMailboxInteractiveTurnDeliveryInputFromModule,
  delegatedWorkMailboxLoopConfig as delegatedWorkMailboxLoopConfigFromModule,
  delegatedWorkMailboxMaybeAnswerWorkerQuestion as delegatedWorkMailboxMaybeAnswerWorkerQuestionFromModule,
  delegatedWorkMailboxMaybePollHostedWorkerControlAnswer as delegatedWorkMailboxMaybePollHostedWorkerControlAnswerFromModule,
  delegatedWorkMailboxMaybeStreamHostedWorkerControlAnswer as delegatedWorkMailboxMaybeStreamHostedWorkerControlAnswerFromModule,
  delegatedWorkMailboxRecordId as delegatedWorkMailboxRecordIdFromModule,
  delegatedWorkMailboxShouldEmitInteractiveTurns as delegatedWorkMailboxShouldEmitInteractiveTurnsFromModule,
  delegatedWorkMailboxShouldParseWorkerEvents as delegatedWorkMailboxShouldParseWorkerEventsFromModule,
  type DelegatedWorkMailboxInteractionDeps,
  type DelegatedWorkMailboxLoopConfig,
} from "./delegated-work-mailbox-interaction-helpers.js";
import {
  delegatedWorkDispatchPlanCommand,
  delegatedWorkDispatchRunCommand,
  type DelegatedWorkDispatchCommandDeps,
} from "./delegated-work-dispatch-command.js";
import {
  appendDelegatedWorkMailboxRunInteractiveFlags,
  delegatedWorkDispatchPlanMailboxInputsWithRecord,
  delegatedWorkDispatchRunMailboxArgs,
  delegatedWorkDispatchRunWorkerAdapterId,
  delegatedWorkDispatchRunWorkerConcurrency,
  delegatedWorkDispatchString,
  delegatedWorkDispatchStringList,
  printDelegatedWorkDispatchPlanResult,
} from "./delegated-work-dispatch-helpers.js";
import {
  delegatedWorkCodeWorkerAdmitCommand,
  type DelegatedWorkCodeWorkerAdmitCommandDeps,
} from "./delegated-work-code-worker-admit-command.js";
import {
  delegatedWorkInteractiveWorkerResponderPolicyOptimizeCommand,
  delegatedWorkInteractiveWorkerSessionEvalCommand,
  delegatedWorkInteractiveWorkerSessionSaveCommand,
  delegatedWorkInteractiveWorkerSessionSendCommand,
  type DelegatedWorkInteractiveSessionCommandDeps,
} from "./delegated-work-interactive-session-command.js";
import {
  delegatedWorkRuntimeMeshOpenCommand,
  delegatedWorkRuntimeMeshPlanCommand,
  type DelegatedWorkRuntimeMeshCommandDeps,
} from "./delegated-work-runtime-mesh-command.js";
import {
  delegatedWorkAssertCompatibleWorkerAdapterRoutes,
  delegatedWorkDispatchLearnedPolicyFromMetadata,
  delegatedWorkDispatchPlanApplyWorkerAdapterRoutes,
  delegatedWorkDispatchPolicyConcurrency,
  delegatedWorkDispatchPolicyExecutionMode,
  delegatedWorkDispatchPolicyRetryLimit,
  delegatedWorkDispatchPolicyRoutesFromMetadata,
  delegatedWorkLearnedDispatchPolicyApplication,
  delegatedWorkMailboxDeliveryInputWorkerId,
  delegatedWorkMergeWorkerAdapterRoutes,
  delegatedWorkMergeWorkerRouteMetadata,
  delegatedWorkWorkerRuntimeAdmissionMetadataByWorker,
  delegatedWorkWorkerRuntimeAdmissionSummariesFromDeliveries,
  delegatedWorkWorkerRuntimeAdmissionSummariesFromPoolWorkers,
  delegatedWorkWorkerRuntimeAdmissionSummariesFromRecordMetadata,
  type DelegatedWorkDispatchLearnedPolicy,
  type DelegatedWorkWorkerRuntimeAdmissionRouteResolution,
  type DelegatedWorkWorkerRuntimeAdmissionRouteResolutionOptions,
} from "./delegated-work-routing-policy.js";
import {
  delegatedWorkWorkerPoolCommand,
  type DelegatedWorkWorkerPoolCommandDeps,
  type DelegatedWorkWorkerPoolWorkerConfig,
} from "./delegated-work-worker-pool-command.js";
import {
  delegatedWorkWorkerPoolAppendRetryDeliveries as delegatedWorkWorkerPoolAppendRetryDeliveriesFromModule,
  delegatedWorkWorkerPoolConcurrency as delegatedWorkWorkerPoolConcurrencyFromModule,
  delegatedWorkWorkerPoolConfig as delegatedWorkWorkerPoolConfigFromModule,
  delegatedWorkWorkerPoolDelegatedWorkStorePath as delegatedWorkWorkerPoolDelegatedWorkStorePathFromModule,
  delegatedWorkWorkerPoolMailboxArgs as delegatedWorkWorkerPoolMailboxArgsFromModule,
  delegatedWorkWorkerPoolMailboxStorePath as delegatedWorkWorkerPoolMailboxStorePathFromModule,
  delegatedWorkWorkerPoolMaxRetries as delegatedWorkWorkerPoolMaxRetriesFromModule,
  delegatedWorkWorkerPoolNativeCodeWorkerMailboxArgs as delegatedWorkWorkerPoolNativeCodeWorkerMailboxArgsFromModule,
  delegatedWorkWorkerPoolSessionId as delegatedWorkWorkerPoolSessionIdFromModule,
  delegatedWorkWorkerPoolSubagentSessionStorePath as delegatedWorkWorkerPoolSubagentSessionStorePathFromModule,
  delegatedWorkWorkerPoolWorkers as delegatedWorkWorkerPoolWorkersFromModule,
  type DelegatedWorkWorkerPoolHelpersDeps,
} from "./delegated-work-worker-pool-helpers.js";
import {
  delegatedWorkWorkerPoolAdapterStorePath as delegatedWorkWorkerPoolAdapterStorePathFromModule,
  delegatedWorkWorkerPoolBoolean,
  delegatedWorkWorkerPoolRuntimeAdmissionSummaries as delegatedWorkWorkerPoolRuntimeAdmissionSummariesFromModule,
  delegatedWorkWorkerPoolString,
  delegatedWorkWorkerRuntimeAdmissionStorePath as delegatedWorkWorkerRuntimeAdmissionStorePathFromModule,
  resolveDelegatedWorkWorkerPoolRuntimeAdmissions,
  resolveDelegatedWorkWorkerRuntimeAdmissionRoutes,
  saveDelegatedWorkWorkerRuntimeAdmissionAdapter,
  type DelegatedWorkAdmissionRoutingDeps,
} from "./delegated-work-admission-routing.js";
import {
  delegatedWorkArgsUseNativeCodeWorker,
  runDelegatedWorkNativeCodeWorkerMailboxRun,
} from "./delegated-work-native-code-worker.js";
import {
  createOmegaCodeWorkerAdapterManifest,
  findClaudeCodeBinary,
  runClaudeCodeWorker,
  type CreateOmegaCodeWorkerAdapterManifestInput,
  type OmegaSwarmWorkerProgress,
} from "@omega/code-worker-adapter";
import {
  runSwarmWorker,
  type SwarmWorkerResult,
  type SwarmWorkerTaskResult,
} from "./swarm-worker.js";
import {
  createProviderFromModel,
  EchoModelProvider,
  DurableRunController,
  DurableRunWorker,
  EvalRunner,
  FilePersonalAgentProcessStore,
  FilePermissionStore,
  FilePromptRegistry,
  FileContextRepairPolicyStore,
  FileContextVersionRegistry,
  FileContextVersionRepairPolicyApplicationStore,
  FileAgentReleaseRegistry,
  SqliteAgentReleaseRegistry,
  FileAgentReleaseScorecardAlertDispatchStore,
  FileAgentReleaseA2ATrustRepairQualityPolicyStore,
  FileA2AAgentCardTrustProviderRotationAlertDispatchStore,
  FileAppProofBundleDriftAlertDispatchStore,
  FileLearningArtifactReviewStore,
  FileLearningReleaseChecklistStore,
  FileLearningRunbookStore,
  FileLearningSkillStore,
  FileLearningStore,
  FileMemoryConsolidationReceiptStore,
  FileMemoryConsolidationRollbackApplyStore,
  FileArchitectureGraphProposalQueueStore,
  FileAgentMailboxStore,
  FileOmegaAuditLogStore,
  FileOmegaDelegatedWorkerAdapterStore,
  FileOmegaProofReceiptStore,
  FileOmegaWorkerRecoverySessionStore,
  recoverOmegaWorkerSessionsFromArtifacts,
  FileOmegaRuntimeAdapterRegistry,
  FileOmegaWorkerRuntimeAdmissionStore,
  FileMcpToolBridgeActivationReceiptStore,
  FileMcpToolBridgeIntakeStore,
  FileModelRoutePolicyStore,
  FileRegressionPackStore,
  FileSubagentSessionStore,
  FileWorkflowCommunicationPolicyStore,
  FileWorkflowDispatchPolicyPromotionReceiptStore,
  SqliteContextRepairPolicyStore,
  SqliteOmegaProofReceiptStore,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  LocalSandbox,
  PersonalAgentProcessController,
  PermissionController,
  latestPersonalAgentProcess,
  AgentOptimizer,
  OmegaRuntime,
  FileMemoryStore,
  isQuarantinedMemoryRecord,
  WorkflowEvalRunner,
  WorkflowOptimizer,
  ChatCompletionsCompatibleProvider,
  AnthropicMessagesProvider,
  ProviderRegistry,
  SimulationRunner,
  SkillRegistry,
  ToolRegistry,
  AgentWorkflowRunner,
  agentWorkflowStreamEventToJson,
  defineTool,
  createRegressionSuiteFromEvalResult,
  createPermissionApprovalHandler,
  parseAgentSpec,
  effectiveAgentTools,
  parseEvalSuite,
  parseWorkflowEvalSuite,
  parseSimulationScenario,
  parseAgentWorkflow,
  compareWorkflowEvalRuns,
  createAdaptiveWorkflowCommunicationOptimizationProfile,
  createShipCockpitRouteDispatchCommunicationOptimizationProfile,
  createLearningArtifactPlanFromWorkflowCommunicationProtocolEvolution,
  planWorkflowCommunicationProtocolEvolution,
  planWorkflowCommunicationPolicyPromotion,
  learningArtifactMaterializationToJson,
  learningArtifactPlanToJson,
  learningArtifactReviewRecordToJson,
  materializeLearningArtifactPlan,
  queueLearningArtifactReviews,
  summarizeEvalSuiteResult,
  parseWorkflowEvalSuiteResultPortable,
  portableWorkflowEvalSuiteResult,
  summarizeWorkflowEvalSuiteResult,
  summarizeWorkflowEvalSuiteRecord,
  summarizeWorkflowEvalRunComparison,
  summarizeWorkflowOptimizationResult,
  summarizeAdaptiveWorkflowCommunicationOptimization,
  summarizeShipCockpitRouteDispatchCommunicationOptimization,
  summarizeWorkflowCommunicationPolicyRecord,
  evaluateOmegaDelegatedWorkDispatchRunReceipt,
  evaluateOmegaDelegatedWorkerSupervisorPoolReceipt,
  evaluateOmegaInteractiveWorkerSession,
  createOmegaDelegatedWorkTeamOptimizationProfile,
  createOmegaInteractiveWorkerResponderPolicyOptimizationProfile,
  isOmegaDelegatedWorkTeamOptimizationMemoryRecord,
  sameTenancy,
  isOmegaDelegatedWorkTeamOptimizationProfile,
  isOmegaInteractiveWorkerSessionEval,
  isOmegaInteractiveWorkerResponderPolicyOptimizationMemoryRecord,
  isOmegaInteractiveWorkerResponderPolicyOptimizationProfile,
  omegaDelegatedWorkTeamOptimizationMemoryReuseRefusal,
  omegaDelegatedWorkTeamOptimizationProfileMemoryQuarantineVerdict,
  omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput,
  omegaInteractiveWorkerResponderPolicyOptimizationProfileToMemoryRecordInput,
  isOmegaDelegatedWorkArtifactRecord,
  isDelegatedWorkSession,
  isOmegaCodeReviewReceipt,
  isOmegaDelegatedWorkDispatchRunEval,
  isOmegaDelegatedWorkDispatchRunReceipt,
  isOmegaDelegatedWorkerSupervisorPoolEval,
  isOmegaDelegatedWorkerSupervisorPoolReceipt,
  isOmegaInteractiveWorkerSession,
  isOmegaMergeReconciliationReceipt,
  createOmegaCodeReviewReceipt,
  createOmegaDelegatedWorkerSupervisorPoolReceipt,
  createOmegaInteractiveWorkerSessionFromMailboxSnapshot,
  createOmegaMergeReconciliationReceipt,
  createOmegaRestCycleConsolidation,
  omegaDelegatedWorkArtifactRecordToJson,
  workflowCommunicationPolicyRecordToJson,
  summarizeDurableRun,
  summarizePersonalAgentProcess,
  summarizeWorkflowEvalRunRecord,
  workflowApprovalQueue,
  workflowApprovalRequest,
  workflowRunApprovalRequests,
  workflowRunCheckpoint,
  expireDueWorkflowRuns,
  continueWorkflowRunRecord,
  summarizeWorkflowRunLineage,
  workflowRunCheckpointsThrough,
  summarizeOptimizationResult,
  summarizeSimulationResult,
  validateAgentWorkflow,
  validateAgentSpec,
  createAgentContract,
  createAgentContractVersion,
  diffAgentContracts,
  evaluateAgentContractPolicy,
  formatAgentContract,
  formatAgentContractPolicyResult,
  parseAgentContractPolicy,
  resolveAgentContractPolicy,
  summarizeAgentContractDiff,
  summarizeAgentContractPolicyResult,
  summarizeAgentContractVersion,
  formatAgentContractReadiness,
  type AgentContractReadiness,
  summarizeAgentContract,
  summarizeAgentContractReadiness,
  createDelegatedWorkSessionFromSubagentSession,
  createOmegaWorkerPatchCaptureFromGit,
  delegatedWorkerAdapterManifestToJson,
  omegaDelegatedWorkerAdapterRecordToJson,
  parseOmegaDelegatedWorkerAdapterManifest,
  agentMailboxSnapshotToJson,
  summarizeAgentMailboxSession,
  type AgentOptimizationCandidate,
  type AgentOptimizationConstraints,
  type AgentOptimizationResult,
  type AgentContract,
  type AgentContractPolicy,
  type AgentReleaseRegistry,
  type OmegaRuntimeAdapterRegistry,
  type AgentContractVersion,
  type AgentSpec,
  type AgentWorkflow,
  type AgentWorkflowIssue,
  type AgentWorkflowRunInput,
  type AgentWorkflowStreamEvent,
  type AgentWorkflowRunOutput,
  type ContextRepairPolicyStore,
  type EvalSuite,
  type EvalSuiteResult,
  type DurableRunWorkerResult,
  type ContentPart,
  type JsonObject,
  type JsonValue,
  type MemoryRecord,
  type MemoryScope,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type RunOutput,
  type Sandbox,
  type CodeReviewFindingSeverity,
  type CodeReviewReceiptStatus,
  type CodeReviewRisk,
  type DelegatedWorkerAdapterCapability,
  type DelegatedWorkerAdapterRole,
  type DelegatedWorkCommandStatus,
  type DelegatedWorkerAdapterTaskDelivery,
  type MergeReconciliationStatus,
  type OmegaDelegatedWorkerAdapterManifest,
  type RestCycleConsolidationStatus,
  type AgentMailboxAcknowledgementStatus,
  type CreateAgentMailboxDeliveryInput,
  type AgentMailboxDelivery,
  type AgentMailboxSnapshot,
  type AgentMailboxDeliveryStatus,
  type AgentMailboxSession,
  type AgentMailboxSessionStatus,
  type AgentMessageIntent,
  type CreateAgentMessageInput,
  type CreateAgentMailboxSessionInput,
  type OmegaDelegatedWorkArtifactStore,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaDelegatedWorkerAdapterRecord,
  type OmegaWorkerRuntimeAdmissionRecord,
  type OmegaWorkerRuntimeAdmissionStore,
  type SubagentRuntimeKind,
  type SubagentSessionRecord,
  type PersonalAgentProcessRecord,
  type SimulationScenario,
  type SimulationResult,
  type WorkflowEvalSuite,
  type WorkflowEvalSuiteRecord,
  type WorkflowEvalRunRecord,
  type WorkflowEvalSuiteResult,
  type WorkflowCommunicationOptimizationProfile,
  type WorkflowCommunicationOptimizationStrictness,
  type WorkflowCommunicationPolicyRecord,
  type WorkflowCommunicationProtocolEvolutionPlan,
  type WorkflowCommunicationPolicyPromotionStatus,
  type WorkflowCommunicationPolicyStatus,
  type ArchitectureGraphProposalQueueStore,
  type OmegaProofReceiptStore,
  type LearningArtifactMaterialization,
  type LearningArtifactPlan,
  type LearningArtifactReviewRecord,
  type WorkflowOptimizationCandidate,
  type WorkflowOptimizationConstraints,
  type WorkflowOptimizationResult,
  type WorkflowRunRecord,
  createId,
  onModelStreamStallRetry,
  projectModelRequestForProviderToolResultMedia,
  closeDefaultTraceEgress,
  teeWithDefaultTraceEgress,
} from "@omega/core";
import {
  personalServiceArgsFromHealthArgs,
  personalServiceArgsFromRecoveryArgs,
  personalSupervisorArgsFromRecoveryArgs,
} from "./personal-command-args.js";
import {
  createPersonalHealthReport,
  formatPersonalHealthReport,
  type PersonalHealthReport,
  type PersonalServerProbe,
} from "./personal-health.js";
import {
  createPersonalRecoveryPlan,
  formatPersonalRecoveryPlan,
  type PersonalRecoveryPlan,
} from "./personal-recovery.js";
import {
  createPersonalServicePlan,
  formatPersonalServicePlan,
  serviceFlagEnabled,
  type PersonalServiceCommand,
  type PersonalServicePlan,
} from "./personal-service.js";
import {
  createPersonalSupervisorPlan,
  formatPersonalSupervisorPlan,
  type PersonalSupervisorPlan,
} from "./personal-supervisor.js";
import {
  acknowledgeRemoteAgentMailboxDelivery,
  appendRemoteAgentMailboxDelivery,
  claimRemoteAgentMailboxDelivery,
  claimRemoteRun,
  completeRemoteRun,
  ensureRemoteAgentMailboxSession,
  failRemoteRun,
  getRemoteAgentMailboxSession,
  getRemoteAgentMailboxSnapshot,
  getRemoteDelegatedWorkArtifactRecord,
  getRemoteWorkerRuntimeAdmissionRecord,
  getServerJson,
  listRemoteDelegatedWorkArtifactRecords,
  listRemoteWorkerRuntimeAdmissionRecords,
  postRemoteWorkflowRun,
  postRemoteWorkflowRunStream,
  postServerJson,
  readJsonObjectField,
  remoteDelegatedWorkArtifactRecordFromResponse,
  saveRemoteDelegatedWorkArtifactRecord,
  type SwarmWorkLease,
  type OmegaCliServerAuth as ServerAuth,
} from "./omega-server-client.js";
let { memoryCommand } = {} as typeof import("./memory-command.js");
let { mcpCommand } = {} as typeof import("./mcp-command.js");
let { pluginCommand } = {} as typeof import("./plugin-command.js");
import { RUNS_COMMAND_USAGE, runsCommand } from "./runs-command.js";
import {
  cliUnknownProviderError,
  createCliModelProvider,
  parseMaxOutputTokens,
  withMaxOutputTokens,
} from "./cli-model-providers.js";
let { learningCommand } = {} as typeof import("./learning-command.js");
let { promptCommand } = {} as typeof import("./prompt-command.js");
let { contextCommand } = {} as typeof import("./context-command.js");
let { learnCommand } = {} as typeof import("./learn-command.js");
let { learnLoopCommand } = {} as typeof import("./learn-loop-command.js");
let { releaseCommand } = {} as typeof import("./release-command.js");
let { deploymentCommand } = {} as typeof import("./deployment-command.js");
let { frameworkCommand } = {} as typeof import("./framework-command.js");
let { prototypeCommand } = {} as typeof import("./prototype-command.js");
let { firstRunCommand } = {} as typeof import("./first-run-command.js");
import { initCommand, INIT_DECLARED_COMMANDS } from "./init-command.js";
// model-command (@omega/studio): imported by its dispatch branch in main() (startup slice 2, #12848).
let { modelCatalogList } = {} as typeof import("./model-catalog-list.js");
let { speechProviderCommand } = {} as typeof import("./speech-provider-command.js");
let { schemaCommand } = {} as typeof import("./schema-command.js");
let { traceCommand } = {} as typeof import("./trace-command.js");
// a2a-command: lazy-loaded on dispatch (startup slice 3)
// (a2aPushReceiversFromArgs / a2aPushRequireAuthenticationFromArgs unused in cli-main)
let { a2aCommand } = {} as typeof import("./a2a-command.js");
let { permissionsCliCommand } = {} as typeof import("./permissions-command.js");
let { proofCommand } = {} as typeof import("./proof-command.js");
let { portableCommand } = {} as typeof import("./portable-command.js");
let { realtimeCommand } = {} as typeof import("./realtime-command.js");
let { osCommand } = {} as typeof import("./os-command.js");
let { runtimeAdapterCommand } = {} as typeof import("./runtime-adapter-command.js");
let { runtimeSessionCommand } = {} as typeof import("./runtime-session-command.js");
let { workerRuntimeCommand } = {} as typeof import("./worker-runtime-command.js");
// code-worker-command (bench, harness and chat): imported by its dispatch branch in main(), so --help never loads it.
let { workersRecoveryCommand } = {} as typeof import("./workers-recovery-command.js");
let { orchestrateCommand } = {} as typeof import("./orchestrate-command.js");
let { auditCommand } = {} as typeof import("./audit-command.js");
let { livingAgentsCommand } = {} as typeof import("./living-agents-command.js");
let { skillCommand } = {} as typeof import("./skill-command.js");
let { experimentCommand } = {} as typeof import("./experiment-command.js");
let { attributeCommand } = {} as typeof import("./attribute-command.js");
let { societyCommand } = {} as typeof import("./society-command.js");
let { gaiaCommand } = {} as typeof import("./gaia-command.js");
// chat-command (the chat/TUI subgraph): imported by its dispatch branch in main() (startup slice 2, #12848).
let { authCommand, loginCommand } = {} as typeof import("./auth-command.js");
let { providersCommand } = {} as typeof import("./providers/providers-command.js");
let { setupCommand } = {} as typeof import("./setup-command.js");
// completions-command (reaches chat/agent-runtime, then @omega/studio): imported by its dispatch branch in main().
// web-command (reaches chat/omega-runtime, then @omega/agent-harness): imported by its dispatch branch in main().
let { durableTaskCommand } = {} as typeof import("./durable-task-command.js");
import {
  agentMailboxCommand,
  agentMailboxDeliveryTask,
  agentMailboxContentText,
  agentMailboxAcknowledgementStatusFromCli,
  agentMailboxContentFromArgs,
  agentMailboxReference,
  agentMailboxSessionIdFromArgs,
  agentMessageConfidentialityFromCli,
  agentMessagePriorityFromCli,
  printAgentMailboxDelivery,
} from "./agent-mailbox-command.js";
import {
  createDelegatedWorkMailboxWorkerEventStreamParser,
  delegatedWorkInteractiveTurnKindFromCli,
  delegatedWorkMailboxWorkerEventsFromSubagentSession,
  type DelegatedWorkInteractiveTurnKind,
  type DelegatedWorkMailboxWorkerEvent,
  type DelegatedWorkMailboxWorkerEventParseError,
  type DelegatedWorkMailboxWorkerEventSource,
  type DelegatedWorkMailboxWorkerEventStreamParser,
} from "./delegated-work-mailbox-events.js";
import {
  delegatedWorkMailboxWorkerControlEnv,
  delegatedWorkMailboxWorkerControlFilePath,
  delegatedWorkMailboxWorkerControlResponderProfile,
  type DelegatedWorkMailboxWorkerControlResponderProfile,
} from "./delegated-work-mailbox-control.js";

export { agentMailboxCommand as agentMailbox } from "./agent-mailbox-command.js";
export { subagentCommand, subagentCommand as subagent };

type RegressionOutputSummary =
  | {
      readonly path: string;
      readonly mode: "failed" | "all";
      readonly cases: number;
      readonly skipped?: false;
    }
  | {
      readonly path: string;
      readonly mode: "failed" | "all";
      readonly cases: 0;
      readonly skipped: true;
      readonly reason: string;
    };

interface ManagedSandbox {
  readonly mode: "local" | "docker";
  readonly sandbox: Sandbox;
  dispose(): Promise<void>;
}

interface ProviderSetup {
  readonly id: string;
  readonly label?: string; // the Provider line of omega eval, when the id alone does not name the route
  readonly provider: ModelProvider;
}

interface RemoteWorkerResult {
  readonly workerId: string;
  readonly serverUrl: string;
  readonly providerId: string;
  readonly dispatched: number;
  readonly idlePolls: number;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly durationMs: number;
  readonly stoppedReason: "idle" | "idle-timeout" | "max-runs";
  readonly runs: readonly JsonObject[];
}

function localServerCommandUnavailable(command: string): void {
  process.stderr.write(
    `${maskEchoedSpan(command)} is not included in the public CLI. It needs a hosted Omega server (--server), which is part of the hosted Future AGI product, not included in the open-source packages.\n`,
  );
  process.exitCode = 1;
}

type DelegatedWorkMailboxStopReason =
  "max-deliveries" | "idle" | "idle-timeout" | "max-idle-polls" | "failure";

interface OptimizationPlan {
  readonly id?: string;
  readonly candidates: AgentOptimizationCandidate[];
  readonly evalSuites: EvalSuite[];
  readonly simulationScenarios: SimulationScenario[];
  readonly constraints?: AgentOptimizationConstraints;
  readonly metadata?: JsonObject;
}

interface WorkflowOptimizationPlan {
  readonly id?: string;
  readonly candidates: WorkflowOptimizationCandidate[];
  readonly evalSuites: WorkflowEvalSuite[];
  readonly constraints?: WorkflowOptimizationConstraints;
  readonly communicationProfile?: WorkflowCommunicationOptimizationProfile;
  readonly metadata?: JsonObject;
}

const SELF_IMPROVEMENT_IMPORT_VALUE_FLAGS = [
  "--run-dir",
  "--task-dir",
  "--task-id",
  "--metric-direction",
  "--max-generations",
  "--model",
  "--backend",
  "--hardware",
  "--source",
  "--out",
  "--metadata",
] as const;

const SELF_IMPROVEMENT_GATE_VALUE_FLAGS = [
  "--evidence",
  "--metric",
  "--min-score",
  "--max-score",
  "--out",
  "--metadata",
] as const;

export async function main(args = process.argv.slice(2)): Promise<void> {
  const command = args[0];
  // The application factory owns this surface; do not install chat/host defaults first.
  if (command === "agents") {
    const { runOmegaAgentsCli } = await import("@omega/agent-harness/agents");
    process.exitCode = await runOmegaAgentsCli(args.slice(1));
    return;
  }
  // `sandbox.mode: "remote"` in any spec this process runs: E2B and Daytona machines (keys from the environment).
  registerHostedSandboxProviders();
  // The semantic recall leg, installed ONCE at the process's composition root — the only layer that
  // legitimately knows about credentials. Lazy (a factory core invokes at most once, and only if a
  // memory store is built) and total (no credential ⇒ every store keeps its lexical behaviour), so a
  // command that never touches memory pays nothing and a machine without Vertex access degrades
  // instead of failing. See `installDefaultMemoryEmbedder` for why core cannot do this itself.
  installDefaultMemoryEmbedder({ env: process.env });

  // Bare `omega` → a short welcome (two steps to chat), NOT the full command wall.
  if (!command) {
    printWelcome();
    return;
  }
  // `omega --version` / `-v` — report this build's version (from its own package.json, so the
  // workspace checkout and the release-stamped published bundle each report correctly).
  if (command === "--version" || command === "-v" || command === "version") {
    if (args.length > 1) {
      process.stderr.write(`Unknown option for ${command}: ${args.slice(1).join(" ")}\n`);
      process.exitCode = 2;
      return;
    }
    process.stdout.write(`${cliVersion()}\n`);
    return;
  }
  // `omega help` / `omega --help` / `omega -h` → curated common-commands help; `--all` (or `full`) for every public
  // command (help-public.ts); `--internal` is an accepted alias of `--all`.
  if (command === "help" || command === "--help" || command === "-h") {
    const restHelp = args.slice(1);
    const allowedHelpTokens = new Set(["--all", "all", "full", "--full", "--internal", "society"]);
    const unknownHelpFlag = restHelp.find((a) => !allowedHelpTokens.has(a));
    if (unknownHelpFlag !== undefined) {
      process.stderr.write(
        `Unknown option for ${command}: ${unknownHelpFlag}. Use --all, --full, or --internal.\n`,
      );
      process.exitCode = 2;
      return;
    }
    const wantsAll = restHelp.some(
      (a) => a === "--all" || a === "all" || a === "full" || a === "--full" || a === "--internal",
    );
    if (wantsAll) {
      process.stdout.write((await import("./help-public.js")).renderPublicHelp(fullHelpText()));
    } else {
      args[1] === "society"
        ? (({ societyCommand } = await import("./society-command.js")),
          await societyCommand(["help"]))
        : printHelp(); // `omega help society`: the family's own help
    }
    return;
  }

  if (command === "telemetry") {
    const { telemetryCommand } = await import("./telemetry/index.js");
    process.exitCode = await telemetryCommand(args.slice(1), {
      stdout: process.stdout,
      stderr: process.stderr,
      env: process.env,
    });
    return;
  }

  await writeHostedHelpBanner(command, args); // a hosted family's help pages say so first. Profiles owns help for its whole family, nested connection operations included.
  if (command === "profiles") {
    process.exitCode = await profilesCommand(args.slice(1));
    return;
  }

  // `omega <command> --help` must SHOW help, never execute — the welcome screen promises this. Some
  // commands read a positional first and treated `--help` as a value (`omega optimize --help` opened
  // a file named "--help"); others exited non-zero without rendering anything. The inventory in
  // cli-command-help.ts names every command whose own dispatch does not answer `--help`, and the
  // shared layer answers for it with that command's slice of the complete reference.
  if (command !== undefined && requestsHelp(args.slice(1)) && needsCentralHelp(command)) {
    process.stdout.write(renderCentralCommandHelp(fullHelpText(), command));
    return;
  }

  // Every deeper path (`workflow approve --help`) and every leaf is answered here, before its handler
  // can run: a handler that does not look for the flag used to execute (SURF-01).
  const subcommandHelp = resolveSubcommandHelp(args, fullHelpText());
  if (subcommandHelp !== undefined) {
    writeWorkflowOutput(workflowOutputWriter("stdout"), {
      lines: renderSubcommandHelpRows(fullHelpText(), subcommandHelp),
    });
    return;
  }

  if (command === "project") {
    const { projectArchiveCommand, projectArchiveHelp } = await import("./project-archive.js");
    if (requestsHelp(args.slice(1))) {
      process.stdout.write(`${projectArchiveHelp()}\n`);
      return;
    }
    process.exitCode = await projectArchiveCommand(args.slice(1));
    return;
  }

  // Automatic, backup-before-migrate, idempotent `~/.omega/` user-data upgrade on first real
  // CLI/TUI invocation. Never runs on help/version/schema/completion or `memory key` inspection.
  const skipAutoMigration =
    requestsHelp(args.slice(1)) ||
    command === "schema" ||
    command === "completion" ||
    command === "completions" ||
    command === "doctor" ||
    command === "mcp" ||
    command === "first-run" ||
    command === "firstrun" ||
    (command === "memory" && (args[1] === "key" || args[1] === "keys"));
  if (!skipAutoMigration) {
    const [{ ensureOmegaUserDataMigrated }, { resolveChatWorkspaceFlag }] = await Promise.all([
      import("./user-data-migration.js"),
      import("./user-data-migration-probe.js"),
    ]);
    await ensureOmegaUserDataMigrated({
      env: process.env,
      workspaceRoot:
        command === "chat" ? resolveChatWorkspaceFlag(args, process.cwd()) : process.cwd(),
      notice: (line) => {
        process.stderr.write(`${line}\n`);
      },
    });
  }

  if (command === "run") {
    await runSpec(args.slice(1));
    return;
  }

  if (command === "init") {
    process.exitCode = await initCommand(args.slice(1));
    return;
  }

  if (command === "validate") {
    await validateSpec(args.slice(1));
    return;
  }

  if (command === "export") {
    const { exportCommand, exportHelp } = await import("./export-command.js");
    if (requestsHelp(args.slice(1))) {
      process.stdout.write(`${exportHelp()}\n`);
      return;
    }
    process.exitCode = await exportCommand(args.slice(1));
    return;
  }

  if (command === "dev" || command === "studio") {
    ({ studioDevCommand, studioDevHelp } = await import("./dev/dev-command.js"));
    if (requestsHelp(args.slice(1))) {
      process.stdout.write(`${studioDevHelp()}\n`);
      return;
    }
    if (args[0] === "studio")
      process.stderr.write("Note: `omega studio` is an alias for `omega dev`.\n");
    await studioDevCommand(args.slice(1));
    return;
  }

  if (command === "deploy") {
    process.exitCode = await (await import("./deploy-command.js")).deployCommand(args.slice(1));
    return;
  }

  if (command === "contract") {
    process.exitCode = await contractSpec(args.slice(1));
    return;
  }

  if (command === "prompt" || command === "prompts") {
    ({ promptCommand } = await import("./prompt-command.js"));
    process.exitCode = await promptCommand(args.slice(1));
    return;
  }

  if (command === "context" || command === "contexts") {
    ({ contextCommand } = await import("./context-command.js"));
    process.exitCode = await contextCommand(args.slice(1));
    return;
  }

  if (command === "release" || command === "releases") {
    ({ releaseCommand } = await import("./release-command.js"));
    process.exitCode = await releaseCommand(args.slice(1));
    return;
  }

  if (command === "deployment" || command === "deployments") {
    ({ deploymentCommand } = await import("./deployment-command.js"));
    process.exitCode = await deploymentCommand(args.slice(1));
    return;
  }

  if (command === "framework" || command === "frameworks") {
    ({ frameworkCommand } = await import("./framework-command.js"));
    process.exitCode = await frameworkCommand(args.slice(1));
    return;
  }

  if (command === "prototype" || command === "prototypes") {
    ({ prototypeCommand } = await import("./prototype-command.js"));
    process.exitCode = await prototypeCommand(args.slice(1));
    return;
  }

  // `first-run`/`firstrun` are the AGENT-BUILDER first-run evidence tool. `onboarding`/`onboard` are
  // deliberately NOT aliased here — a new user typing `omega onboarding` expects to set up Omega, so
  // those route to the guided setup wizard below (naming-collision fix). Keep the agent-builder tool on
  // its own explicit names.
  if (command === "first-run" || command === "firstrun") {
    ({ firstRunCommand } = await import("./first-run-command.js"));
    process.exitCode = await firstRunCommand(args.slice(1));
    return;
  }

  if (command === "model" || command === "models") {
    const modelArgs = args.slice(1);
    if (
      [
        "add",
        "edit",
        "remove",
        "rm",
        "import",
        "hide",
        "unhide",
        "show",
        "validate",
        "compaction",
      ].includes(String(modelArgs[0]))
    ) {
      const { modelsRegistryCommand } = await import("./models-registry-command.js");
      process.exitCode = await modelsRegistryCommand(modelArgs, {
        stdout: process.stdout,
        stderr: process.stderr,
      });
      return;
    } // the model registry overlay (~/.omega/models.json)
    const wantsCatalog =
      command === "models"
        ? modelArgs[0] === undefined ||
          (String(modelArgs[0]).startsWith("--") &&
            modelArgs[0] !== "--help" &&
            modelArgs[0] !== "-h") ||
          modelArgs[0] === "list" ||
          modelArgs[0] === "refresh" ||
          modelArgs[0] === "catalog"
        : modelArgs[0] === "list" || modelArgs[0] === "catalog";
    if (wantsCatalog) {
      // `UNKNOWN_MODEL_FIX` sends stuck operators here by name; this is the listing it promises.
      ({ modelCatalogList } = await import("./model-catalog-list.js"));
      process.exitCode = await modelCatalogList(
        modelArgs[0] === "list" || modelArgs[0] === "catalog" ? modelArgs.slice(1) : modelArgs,
      );
      return;
    }
    const { modelCommand } = await import("./model-command.js");
    process.exitCode = await modelCommand(modelArgs);
    return;
  }

  if (command === "speech-provider" || command === "speech-providers" || command === "speech") {
    ({ speechProviderCommand } = await import("./speech-provider-command.js"));
    process.exitCode = await speechProviderCommand(args.slice(1));
    return;
  }

  if (command === "trace" || command === "traces") {
    ({ traceCommand } = await import("./trace-command.js"));
    process.exitCode = await traceCommand(args.slice(1));
    return;
  }

  if (command === "proof" || command === "proofs") {
    ({ proofCommand } = await import("./proof-command.js"));
    process.exitCode = await proofCommand(args.slice(1));
    return;
  }

  if (command === "portable" || command === "pcl") {
    ({ portableCommand } = await import("./portable-command.js"));
    process.exitCode = await portableCommand(args.slice(1));
    return;
  }

  if (command === "realtime") {
    ({ realtimeCommand } = await import("./realtime-command.js"));
    process.exitCode = await realtimeCommand(args.slice(1));
    return;
  }

  if (command === "os") {
    ({ osCommand } = await import("./os-command.js"));
    process.exitCode = await osCommand(args.slice(1));
    return;
  }

  if (command === "runtime-adapter" || command === "runtime-adapters") {
    ({ runtimeAdapterCommand } = await import("./runtime-adapter-command.js"));
    process.exitCode = await runtimeAdapterCommand(args.slice(1));
    return;
  }

  if (command === "runtime-session" || command === "runtime-sessions") {
    ({ runtimeSessionCommand } = await import("./runtime-session-command.js"));
    process.exitCode = await runtimeSessionCommand(args.slice(1));
    return;
  }

  if (
    command === "worker-runtime" ||
    command === "worker-runtimes" ||
    command === "worker-engine"
  ) {
    ({ workerRuntimeCommand } = await import("./worker-runtime-command.js"));
    process.exitCode = await workerRuntimeCommand(args.slice(1));
    return;
  }

  if (command === "code-worker" || command === "codeworker" || command === "coder") {
    ({ codeWorkerCommand } = await import("./code-worker-command.js"));
    process.exitCode = await codeWorkerCommand(args.slice(1));
    return;
  }

  if (command === "workers") {
    ({ workersRecoveryCommand } = await import("./workers-recovery-command.js"));
    process.exitCode = await workersRecoveryCommand(args.slice(1));
    return;
  }

  if (command === "orchestrate" || command === "orchestration") {
    ({ orchestrateCommand } = await import("./orchestrate-command.js"));
    process.exitCode = await orchestrateCommand(args.slice(1));
    return;
  }

  if (command === "audit") {
    ({ auditCommand } = await import("./audit-command.js"));
    process.exitCode = await auditCommand(args.slice(1));
    return;
  }

  if (command === "living-agents") {
    ({ livingAgentsCommand } = await import("./living-agents-command.js"));
    process.exitCode = await livingAgentsCommand(args.slice(1));
    return;
  }

  if (command === "skill" || command === "skills") {
    ({ skillCommand } = await import("./skill-command.js"));
    process.exitCode = await skillCommand(args.slice(1));
    return;
  }

  if (command === "experiment" || command === "experiments") {
    ({ experimentCommand } = await import("./experiment-command.js"));
    process.exitCode = await experimentCommand(args.slice(1));
    return;
  }

  if (command === "attribute") {
    ({ attributeCommand } = await import("./attribute-command.js"));
    process.exitCode = await attributeCommand(args.slice(1));
    return;
  }

  if (command === "society") {
    ({ societyCommand } = await import("./society-command.js"));
    process.exitCode = await societyCommand(args.slice(1));
    return;
  }

  if (command === "gaia") {
    ({ gaiaCommand } = await import("./gaia-command.js"));
    process.exitCode = await gaiaCommand(args.slice(1));
    return;
  }

  if (command === "chat") {
    ({ chatCommand } = await import("./chat-command.js"));
    process.exitCode = await chatCommand(args.slice(1));
    return;
  }

  if (command === "sessions") {
    const { sessionsCommand } = await import("./sessions-command.js");
    const [, ...sessionsArgs] = args;
    process.exitCode = await sessionsCommand(sessionsArgs);
    return;
  }

  if (command === "gateway") {
    const gatewayArgs = args.slice(1);
    const { isGatewaySubcommand, runGatewayManage } = await import("./gateway/gateway-manage.js");
    // `omega gateway <connect|approve|status|disconnect>` = owner setup/management (writes the shared config +
    // pairing stores the daemon reads). Anything else (e.g. `--platform telegram`) runs the LOCAL bot.
    if (isGatewaySubcommand(gatewayArgs[0])) {
      process.exitCode = await runGatewayManage(gatewayArgs[0], gatewayArgs, {
        env: process.env,
        workspace: process.cwd(),
      });
      return;
    }
    const { runGatewayCommand } = await import("./gateway/gateway-command.js");
    process.exitCode = await runGatewayCommand(gatewayArgs, {
      env: process.env,
      workspace: process.cwd(),
    });
    return;
  }

  if (command === "doctor") {
    const { runDoctorCli } = await import("./doctor/doctor-command.js");
    process.exitCode = await runDoctorCli(args.slice(1), {
      env: process.env,
      workspace: process.cwd(),
      stdout: process.stdout,
      stderr: process.stderr,
    });
    return;
  }

  if (command === "update" || command === "upgrade") {
    const { runUpdateCommand } = await import("./update/update-command.js");
    process.exitCode = await runUpdateCommand(args.slice(1), {
      env: process.env,
      workspace: process.cwd(),
      stdout: process.stdout,
    });
    return;
  }

  // Interactivity is gated on whether we can READ a prompt (stdin is a TTY), not on stdout — an
  // IDE/integrated terminal often reports stdout.isTTY=false while stdin is still interactive.
  const interactive = process.stdin.isTTY === true;

  if (command === "migrate") {
    const { migrateCommand } = await import("./migrate/index.js");
    process.exitCode = await migrateCommand(args.slice(1), {
      stdout: process.stdout,
      stderr: process.stderr,
      env: process.env,
      workspaceRoot: process.cwd(),
    });
    return;
  }

  if (command === "features" || command === "feature") {
    const { featuresCommand } = await import("./features-command.js");
    process.exitCode = await featuresCommand(args.slice(1), {
      stdout: process.stdout,
      stderr: process.stderr,
      env: process.env,
      workspaceRoot: process.cwd(),
    });
    return;
  }

  if (command === "theme") {
    const { themeCliCommand } = await import("./chat/tui/themes.js");
    process.exitCode = await themeCliCommand(args.slice(1), {
      stdout: process.stdout,
      stderr: process.stderr,
      env: process.env,
    });
    return;
  }

  if (command === "subscribe") {
    const { subscribeCliCommand } = await import("./auth/index.js");
    process.exitCode = await subscribeCliCommand(args.slice(1), {
      stdout: process.stdout,
      stderr: process.stderr,
      env: process.env,
      isTty: interactive,
    });
    return;
  }

  if (command === "login") {
    const { hasExplicitLoginProviderFlag, multiProviderLoginCommand } = await import(
      "./auth/index.js"
    );
    if (hasExplicitLoginProviderFlag(args.slice(1))) {
      process.exitCode = await multiProviderLoginCommand(args.slice(1), {
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
        isTty: interactive,
      });
      return;
    }
    const { shouldRouteToGatewayLogin, gatewayLoginCommand } = await import(
      "./gateway-cli-commands.js"
    );
    if (shouldRouteToGatewayLogin(args.slice(1), process.env)) {
      process.exitCode = await gatewayLoginCommand(args.slice(1), {
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
        isTty: interactive,
      });
      return;
    }
    ({ loginCommand } = await import("./auth-command.js"));
    process.exitCode = await loginCommand(args.slice(1), {
      stdout: process.stdout,
      stderr: process.stderr,
      isTty: interactive,
    });
    return;
  }

  if (command === "logout") {
    const { gatewayLogoutCommand } = await import("./gateway-cli-commands.js");
    process.exitCode = await gatewayLogoutCommand(args.slice(1), {
      stdout: process.stdout,
      stderr: process.stderr,
      env: process.env,
      isTty: interactive,
    });
    return;
  }

  if (command === "whoami") {
    const { gatewayWhoamiCommand } = await import("./gateway-cli-commands.js");
    process.exitCode = await gatewayWhoamiCommand(args.slice(1), {
      stdout: process.stdout,
      stderr: process.stderr,
      env: process.env,
      isTty: interactive,
    });
    return;
  }

  if (command === "credits") {
    const { gatewayCreditsCommand } = await import("./gateway-cli-commands.js");
    process.exitCode = await gatewayCreditsCommand(args.slice(1), {
      stdout: process.stdout,
      stderr: process.stderr,
      env: process.env,
      isTty: interactive,
    });
    return;
  }

  if (command === "auth") {
    const { isMultiProviderAuthSubcommand, multiProviderAuthCommand } = await import(
      "./auth/index.js"
    );
    if (isMultiProviderAuthSubcommand(args.slice(1))) {
      process.exitCode = await multiProviderAuthCommand(args.slice(1), {
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
        isTty: interactive,
      });
      return;
    }
    ({ authCommand } = await import("./auth-command.js"));
    process.exitCode = await authCommand(args.slice(1), {
      stdout: process.stdout,
      stderr: process.stderr,
      isTty: interactive,
    });
    return;
  }

  // `omega account` signs in the PERSON to a deployment (account + org layer + memory + billing), which is
  // a different credential with a different lifetime from `omega login`'s model-vendor connection.
  if (command === "account") {
    const { accountCommand } = await import("./account-command.js");
    const { readLine, closeInteractivePrompt } = await import("./auth-command.js");
    try {
      process.exitCode = await accountCommand(args.slice(1), {
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
        // The command masks the CREDENTIAL prompts (code, password) and leaves the email visible.
        ...(interactive ? { prompt: readLine } : {}),
      });
    } finally {
      if (interactive) {
        closeInteractivePrompt();
      }
    }
    return;
  }

  if (command === "providers" || command === "provider") {
    ({ providersCommand } = await import("./providers/providers-command.js"));
    process.exitCode = await providersCommand(args.slice(1), {
      stdout: process.stdout,
      stderr: process.stderr,
    });
    return;
  }

  if (
    command === "setup" ||
    command === "connect" ||
    command === "onboarding" ||
    command === "onboard"
  ) {
    ({ setupCommand } = await import("./setup-command.js"));
    process.exitCode = await setupCommand(args.slice(1), {
      stdout: process.stdout,
      stderr: process.stderr,
      isTty: interactive,
    });
    return;
  }

  if (command === "web" || command === "web-chat" || command === "gui") {
    ({ webCommand } = await import("./web-command.js"));
    process.exitCode = await webCommand(args.slice(1));
    return;
  }

  if (
    command === "agent-mailbox" ||
    command === "mailbox" ||
    command === "mailboxes" ||
    command === "agent-bus"
  ) {
    process.exitCode = await agentMailboxCommand(args.slice(1));
    return;
  }

  if (command === "delegated-work" || command === "delegated") {
    process.exitCode = await delegatedWork(args.slice(1));
    return;
  }

  if (command === "learn" && args[1] === "loop") {
    ({ learnLoopCommand } = await import("./learn-loop-command.js"));
    process.exitCode = await learnLoopCommand(args.slice(2));
    return;
  }

  if (command === "learn") {
    ({ learnCommand } = await import("./learn-command.js"));
    process.exitCode = await learnCommand(args.slice(1));
    return;
  }

  if (command === "schema") {
    await schema(args.slice(1));
    return;
  }

  if (command === "blueprint") {
    ({ blueprintCommand } = await import("./blueprint-command.js"));
    process.exitCode = await blueprintCommand(args.slice(1));
    return;
  }

  if (command === "capability-packs" || command === "skillpacks") {
    ({ capabilityPacksCommand } = await import("./capability-packs-command.js"));
    process.exitCode = await capabilityPacksCommand(args.slice(1));
    return;
  }

  if (command === "workflow") {
    process.exitCode = await workflow(args.slice(1));
    return;
  }

  if (command === "subagent") {
    process.exitCode = await subagentCommand(args.slice(1));
    return;
  }

  if (command === "a2a") {
    ({ a2aCommand } = await import("./a2a-command.js"));
    process.exitCode = await a2aCommand(args.slice(1));
    return;
  }

  if (command === "channels") {
    ({ channelsCommand } = await import("./channels-command.js"));
    process.exitCode = await channelsCommand(args.slice(1));
    return;
  }

  if (command === "fleet") {
    ({ fleetCommand } = await import("./fleet-command.js"));
    process.exitCode = await fleetCommand(args.slice(1));
    return;
  }

  if (command === "personal") {
    process.exitCode = await personal(args.slice(1));
    return;
  }

  if (command === "permissions") {
    ({ permissionsCliCommand } = await import("./permissions-command.js"));
    process.exitCode = await permissionsCliCommand(args.slice(1));
    return;
  }

  if (command === "memory") {
    ({ memoryCommand } = await import("./memory-command.js"));
    process.exitCode = await memoryCommand(args.slice(1));
    return;
  }

  if (command === "evolve") {
    process.exitCode = await (await import("./memory-living-command.js")).evolveCommand(
      args.slice(1),
    );
    return;
  }

  if (command === "mcp") {
    if (args[1] === "serve") {
      process.exitCode = await (await import("./mcp-serve-command.js")).mcpServeCommand(
        args.slice(2),
      );
      return;
    }
    ({ mcpCommand } = await import("./mcp-command.js"));
    process.exitCode = await mcpCommand(args.slice(1));
    return;
  }

  if (command === "ide") {
    const { ideCommand } = await import("./ide-command.js");
    process.exitCode = await ideCommand(args.slice(1));
    return;
  }

  if (command === "acp") {
    const { acpCommand } = await import("./ide-command.js");
    process.exitCode = await acpCommand(args.slice(1));
    return;
  }

  if (command === "plugins" || command === "plugin") {
    ({ pluginCommand } = await import("./plugin-command.js"));
    process.exitCode = await pluginCommand(args.slice(1));
    return;
  }

  // Loaded on use, so no other command loads @omega/hub (a plain-ESM package with no dist/).
  if (command === "hub") {
    process.exitCode = await (await import("./hub/hub-command.js")).hubCommand(args.slice(1));
    return;
  }

  if (command === "learning") {
    ({ learningCommand } = await import("./learning-command.js"));
    process.exitCode = await learningCommand(args.slice(1));
    return;
  }

  if (command === "serve") {
    process.exitCode =
      args[1] === "token"
        ? (await import("./serve-token-command.js")).serveTokenCommand(args.slice(2))
        : await (await import("./serve-command.js")).serveCommand(args.slice(1));
    return;
  }

  if (command === "worker") {
    process.exitCode = await worker(args.slice(1));
    return;
  }

  if (command === "sandbox") {
    const { sandboxCommand } = await import("./sandbox-command.js");
    process.exitCode = await sandboxCommand(args.slice(1));
    return;
  }

  if (command === "threads") {
    const { THREADS_ADMIN_ACTIONS, THREADS_HELP, threadsAdminCommand } = await import(
      "./threads-admin.js"
    );
    if ((THREADS_ADMIN_ACTIONS as readonly string[]).includes(args[1] ?? "")) {
      process.exitCode = await threadsAdminCommand(args.slice(1));
      return;
    }
    // The family page (list, get and count included) is threads-admin.ts THREADS_HELP, printed once, before threads-command.ts can print its own.
    const delimiter = args.indexOf("--"),
      optionArgs = delimiter < 0 ? args : args.filter((_, index) => index < delimiter);
    if (
      args.length === 1 ||
      args[1] === "help" ||
      optionArgs.includes("--help") ||
      optionArgs.includes("-h")
    ) {
      process.stdout.write(THREADS_HELP);
      process.exitCode = 0;
      return;
    }
    const { threadsCommand } = await import("./threads-command.js");
    process.exitCode = await threadsCommand(args.slice(1));
    return;
  }

  if (command === "crons") {
    const { cronsCommand } = await import("./crons-command.js");
    process.exitCode = await cronsCommand(args.slice(1));
    return;
  }

  if (command === "assistants") {
    const { assistantsCommand } = await import("./assistants-command.js");
    process.exitCode = await assistantsCommand(args.slice(1));
    return;
  }
  if (command === "team") {
    const { teamCommand } = await import("./team-command.js");
    process.exitCode = await teamCommand(args.slice(1));
    return;
  }
  if (command === "prices") {
    const { pricesCommand } = await import("./prices-command.js");
    process.exitCode = await pricesCommand(args.slice(1));
    return;
  }

  if (command === "store") {
    const { storeCommand } = await import("./store-command.js");
    process.exitCode = await storeCommand(args.slice(1));
    return;
  }

  if (command === "interrupts") {
    const { interruptsCommand } = await import("./interrupts-command.js");
    process.exitCode = await interruptsCommand(args.slice(1));
    return;
  }
  if (command === "approvals") {
    const { approvalsCommand } = await import("./approvals-command.js");
    process.exitCode = await approvalsCommand(args.slice(1));
    return;
  }
  if (command === "datasets") {
    const { datasetsCommand } = await import("./datasets-command.js");
    process.exitCode = await datasetsCommand(args.slice(1));
    return;
  }
  if (command === "evaluators") {
    const { evaluatorsCommand } = await import("./evaluators-command.js");
    process.exitCode = await evaluatorsCommand(args.slice(1));
    return;
  }

  if (command === "runs") {
    process.exitCode = await runsCommand(args.slice(1));
    return;
  }

  if (command === "durable-task" || command === "durable-tasks") {
    ({ durableTaskCommand } = await import("./durable-task-command.js"));
    process.exitCode = await durableTaskCommand(args.slice(1));
    return;
  }

  if (command === "eval") {
    if (args[1] === "runs" || args[1] === "suites") {
      process.exitCode = await (await import("./eval-history-command.js")).evalHistoryCommand(
        args.slice(1),
      );
      return;
    }
    const evalFlags = await import("./eval-flags.js"),
      evalArgs = evalFlags.strictEvalArgs(args.slice(1));
    if (evalArgs === undefined || evalFlags.evalMaxTurnsRefused(evalArgs)) return; // a bad --max-turns: exit 2 with code, cause and Next
    process.exitCode = await runGatedEval(evalArgs, () => evalSpec(evalArgs)); // --fail-on-regression: a thrown config error exits 2
    return;
  }

  if (command === "simulate") {
    process.exitCode = await simulateSpec(args.slice(1));
    return;
  }

  if (command === "optimize") {
    process.exitCode = await optimizeSpec(args.slice(1));
    return;
  }

  if (command === "bench") {
    process.exitCode = await bench(args.slice(1));
    return;
  }

  if (command === "completions" || command === "completion") {
    ({ completionsCommand } = await import("./completions-command.js"));
    process.exitCode = await completionsCommand(args.slice(1));
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

async function runSpec(rawArgs: string[]): Promise<void> {
  const runFile = await import("./run-spec-file.js"),
    given = runFile.strictRunArgs(rawArgs),
    args = given === undefined ? undefined : runFile.runFlagArgs(given); // a mistyped gate flag must not run ungated; flags are read only before a bare --
  if (args === undefined || given === undefined) return;
  const durableOptions = await import("./run-durable-options.js"),
    retryArgs = durableOptions.durableRetryFromArgs(args);
  if (!retryArgs.ok) {
    process.stderr.write(`${retryArgs.message}\n`);
    process.exitCode = 2;
    return;
  }
  if (args.includes("--mcp") && args.includes("--no-mcp")) {
    process.stderr.write("omega run: --mcp and --no-mcp cannot be used together.\n");
    process.exitCode = 2;
    return;
  } // refused with exit code 2 (a bad --retries or --retry-backoff-ms too, and --mcp with --no-mcp). Project tools/skills: declared stubs merge in, undeclared ones block.
  const eventMode = hasFlag(args, "--events");
  if (eventMode && hasFlag(args, "--durable")) {
    process.stderr.write(
      "omega run: --events can't be used with --durable; a durable run keeps its own records (omega runs get <id>).\nNothing was run. `omega run --help` lists its options.\n",
    );
    process.exitCode = 2;
    return;
  }
  const typed = runFile.runPromptFromArgs(given); // a loose word is the prompt, never dropped; --input is read by position there
  if (typed.refused) return;
  const capabilities = await projectRuntimeCapabilities(args);
  const specPath = valueAfter(args, "--spec") ?? "omega.agent.json";
  const givenInput = typed.prompt ?? typed.input,
    input = givenInput ?? "hello"; // no input: said on stderr once the run starts
  const agent = await runFile.prepareRunSpecSandbox(
    parseAgentSpec(await runFile.readRunSpecJson(specPath)),
    specPath,
  );
  const trace = new InMemoryTraceSink();
  const contractPolicy = await contractPolicyFromArgs(args);
  const contextStorePath = valueAfter(args, "--context-store");
  const repairPolicies = selectRunContextRepairPolicies(args);
  if (repairPolicies === null) return; // promoted context repair policies
  // Real-model execution: with `--backend <vendor|custom>` (+ optional `--model`), resolve a real
  // provider via the SAME path `omega chat` uses (connect creds / custom providers.json). Without
  // `--backend`, the echo provider is the default (deterministic spec smoke) — unchanged behavior.
  const providers = new ProviderRegistry().register(new EchoModelProvider());
  const promotedAgent = promoteRegisteredRecommendedCapabilities(
    agent,
    capabilities.tools,
    capabilities.skills,
  );
  let runAgent = await (
    await import("./chat/learned-skills-loader.js")
  ).applyLearnedSkillsToRunSpec(promotedAgent, capabilities.tools, {
    workspaceRoot: process.cwd(),
    off: hasFlag(args, "--no-learned-skills"),
    durable: hasFlag(args, "--durable"),
    ...(contractPolicy !== undefined ? { contractPolicy } : {}),
  }); // SW-TOOLS-11: admitted learned skills, runbooks and signed skills: index + load_skill (none into a --durable run, or under a contract policy that refuses load_skill)
  if (args.includes("--backend")) {
    const { resolveBackendProvider } = await import("./backend-provider.js");
    const resolved = await resolveBackendProvider(args, process.env);
    if (!resolved.ok) {
      const noKey = (await import("./run-key-lines.js")).noKeySentence(
        valueAfter(args, "--backend"),
        resolved.message,
      );
      if (noKey === undefined)
        process.stderr.write(`Provider unavailable: ${maskEchoedSpan(resolved.message)}\n`);
      else if (args.includes("--debug"))
        process.stderr.write(
          `${noKey}\nNo request was sent.\nCause: ${maskEchoedSpan(resolved.message)}\n`,
        );
      else process.stderr.write(`${noKey} Run with --debug for the full error.\n`);
      process.exitCode = resolved.exitCode ?? 1; // 2 for a --backend name no command knows
      return;
    }
    const provider = resolved.provider;
    providers.register(provider);
    runAgent = { ...runAgent, model: provider.id };
  } else if (runAgent.model.includes(":") && !providers.has(runAgent.model)) {
    const inferred = tryCreateProviderFromSpecModel(runAgent.model, process.env);
    if (inferred !== undefined) providers.register(inferred);
  }
  // A promoted route policy (`omega model route-policy promote`) applies to the run: the default store
  // when it exists, or --model-route-policy-store; --no-route-policy skips it. See run-route-policy.ts.
  let routePolicy: ReturnType<typeof resolveRunRoutePolicyStore>;
  try {
    routePolicy = resolveRunRoutePolicyStore({
      explicitPath: valueAfter(args, "--model-route-policy-store"),
      disabled: hasFlag(args, "--no-route-policy"),
    });
  } catch (error) {
    if (!(error instanceof RunRoutePolicyStoreMissingError)) throw error;
    process.stderr.write(`${maskCaughtErrorText(error, error.message)}\n`);
    process.exitCode = 1;
    return;
  }
  const discloseRoutePolicies = (): void => {
    discloseContextRepairPolicyNotices(trace.events, repairPolicies);
    if (routePolicy === undefined) return;
    for (const line of routePolicyDisclosures(trace.events, routePolicy.path)) {
      process.stderr.write(`${line}\n`);
    }
  };
  const runMcpMod = await import("./run-mcp.js"),
    { directoryTrustAutoApprovalGate } = await import("./chat/directory-trust.js");
  let mcpApproval: ReturnType<typeof runMcpMod.runMcpApprovalOptions>;
  try {
    mcpApproval = runMcpMod.runMcpApprovalOptions(args);
  } catch (error) {
    process.stderr.write(`omega run: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
    return;
  }
  const mcpRefusals = runMcpMod.runMcpRefusalTap(hasFlag(args, "--json")),
    events = eventMode
      ? (await import("./event-stream.js")).createEventStream(
          // mcpRefusals: one stderr line for the first refused call per gated MCP server
          (line) => {
            process.stdout.write(line);
          },
          {
            approvals: mcpApproval !== undefined,
            recordArguments: process.env.OMEGA_RECORD_TOOL_ARGUMENTS !== "0",
            refusalReason: (name) => mcpRefusals.reason(name),
          },
        )
      : undefined;
  let eventRunId: string | undefined;
  const localTrace: Pick<InMemoryTraceSink, "record" | "list"> =
    events === undefined
      ? mcpRefusals.tee(trace)
      : {
          // Keep only the public summary in memory, not the original object carrying private tool detail.
          record(event) {
            if (event.kind === "run.started") eventRunId ??= event.runId;
            trace.record({ ...event });
            events.trace(event);
            mcpRefusals.tap(event);
          },
          list: (id) => trace.list(id),
        };
  const runMemory = runMemoryStoreFromArgs(args);
  const livingLearningEnabled =
    !hasFlag(args, "--no-learning") &&
    !hasFlag(args, "--durable") &&
    process.env["OMEGA_NO_LIVING_LEARNING"] !== "1";
  const livingTenant = {
    scope: "workspace" as const,
    workspaceId: path.basename(process.cwd()) || "default-workspace",
    agentId: runAgent.id,
    strict: false,
  };
  if (livingLearningEnabled && valueAfter(args, "--memory-store") !== undefined) {
    const { hydrateAgentWithLivingBrief } = await import("./living-memory-hook.js");
    const hydrated = await hydrateAgentWithLivingBrief({
      agent: runAgent,
      memory: runMemory,
      tenant: livingTenant,
      enabled: true,
      query: input,
    });
    runAgent = hydrated.agent;
  }
  const runtime = new OmegaRuntime({
    providers,
    redactToolResultSecrets: true, // secret-named fields and secret-shaped spans (sk- keys, JWTs, ...) in a tool result are masked before the model reads it
    memory: runMemory,
    trace: teeWithDefaultTraceEgress(localTrace),
    ...capabilities,
    ...(mcpApproval !== undefined
      ? {
          approveTool: runMcpMod.createRunMcpApprovalHandler({
            ...mcpApproval,
            json: hasFlag(args, "--json"),
            trustAllowsAutoApprovals: directoryTrustAutoApprovalGate({
              workspaceRoot: process.cwd(),
              env: process.env,
            }),
          }),
        }
      : {}), // standing grants only in a trusted cwd
    ...(contextStorePath !== undefined
      ? { contextVersions: new FileContextVersionRegistry(contextStorePath) }
      : {}),
    ...runContextRepairPolicyOptions(repairPolicies),
    ...(contractPolicy !== undefined ? { contractPolicy } : {}),
    ...(routePolicy !== undefined ? { routePolicyStore: routePolicy.store } : {}),
  });
  if (givenInput === undefined)
    process.stderr.write('omega run: no --input given; using the default input "hello"\n');
  const unserved = hasFlag(args, "--durable")
    ? undefined
    : runAgentModelWithoutProvider(runAgent, providers, capabilities); // a durable run records the failure in its record instead
  if (unserved !== undefined) {
    process.stderr.write(`${unserved}\n`);
    process.exitCode = 1;
    return;
  }
  const runMcp = await import("./run-mcp.js"),
    mcp = await runMcp.bridgeRunMcpServers(args, capabilities.tools, runAgent);
  mcpRefusals.use(mcp?.refusals); // user-scope `omega mcp` servers: on when the spec names a tool nothing else provides (--mcp config: on for every run; --no-mcp: off)
  if (hasFlag(args, "--durable")) {
    const runStorePath = valueAfter(args, "--run-store") ?? ".omega/runs.json";
    const resolvedSpecPath = path.resolve(specPath);
    const resolvedCapabilitiesPath = findProjectCapabilitiesFile({
      specPath,
      explicit: valueAfter(args, "--capabilities"),
    });
    const submitMetadata: Record<string, string> = {
      ...(hasFlag(args, "--no-mcp") ? { [runMcp.RUN_MCP_MODE_METADATA_KEY]: "off" } : {}),
      [RUN_PROJECT_SPEC_METADATA_KEY]: resolvedSpecPath,
      ...(resolvedCapabilitiesPath !== undefined
        ? { [RUN_PROJECT_CAPABILITIES_METADATA_KEY]: path.resolve(resolvedCapabilitiesPath) }
        : {}),
    };
    const submitReason = valueAfter(args, "--reason"),
      submitOptions = {
        ...(Object.keys(submitMetadata).length > 0 ? { metadata: submitMetadata } : {}),
        ...(retryArgs.retry !== undefined ? { retry: retryArgs.retry } : {}),
      }; // --no-mcp is saved on the record, so the worker that claims the run starts no MCP server for it; project spec/capabilities paths let a worker started outside the project find its declarations
    const isQueuedOrPaused = hasFlag(args, "--queued") || hasFlag(args, "--paused");
    const record = await withDurableRunStore(runStorePath, async (store) => {
      const controller = new DurableRunController({
        runtime,
        trace: teeWithDefaultTraceEgress(trace),
        store,
      });
      return isQueuedOrPaused
        ? controller.submit(
            mcp?.agent ?? runAgent,
            { input },
            {
              paused: hasFlag(args, "--paused"),
              ...submitOptions,
              ...(submitReason !== undefined ? { reason: submitReason } : {}),
            },
          )
        : durableOptions
            .startDurableRunInProcess(controller, mcp?.agent ?? runAgent, { input }, submitOptions)
            .then((done) => {
              if (durableOptions.takenByAnotherWorker(done)) process.exitCode = 1;
              return done;
            }); // a retryable failure waits here and the run is dispatched again; a run another worker took meanwhile exits 1
    }).finally(() => mcp?.close());
    const noMcpWarning = await runMcp.noMcpQueueWarning(
      args,
      capabilities.tools,
      mcp?.agent ?? runAgent,
    );
    if (noMcpWarning !== undefined)
      process.stderr.write(runMcp.formatRunNotice(noMcpWarning, hasFlag(args, "--json"))); // a --queued or --paused --no-mcp run whose spec names a user-scope MCP tool is stored, with a warning on stderr
    discloseRoutePolicies();
    // The exit code is the run's outcome: a run that failed is not a successful `omega run`, whatever was stored.
    if (record.status === "failed") process.exitCode = 1;
    if (hasFlag(args, "--json")) {
      writeJson({
        store: runStorePath,
        run: summarizeDurableRun(record),
        traceEvents: trace.events.length,
      });
      return;
    }
    const capsArg =
      resolvedCapabilitiesPath !== undefined &&
      path.dirname(path.resolve(resolvedCapabilitiesPath)) !== path.resolve(process.cwd())
        ? ` --capabilities ${path.relative(process.cwd(), resolvedCapabilitiesPath) || resolvedCapabilitiesPath}`
        : "";
    const drainHint =
      isQueuedOrPaused && capsArg !== ""
        ? `Drain with: omega worker --run-store ${runStorePath}${capsArg} --max-runs 1\n`
        : "";
    process.stdout.write(
      `${withOutputTruncationNotice(renderContent(record.output?.content ?? ""), record.output)}\nDurable run: ${record.id}\nRun store: ${runStorePath}\n${drainHint}`,
    );
    if (record.status === "failed")
      process.stderr.write(`omega run: the run failed: ${record.error ?? "no reason recorded"}\n`);
    return;
  }

  const ranAgent = mcp?.agent ?? runAgent;
  // Only the bin takes ownership of SIGINT and SIGTERM, for a foreground event run, after preflight. The first
  // signal aborts the real operation so its ordinary cleanup runs before the terminal record, and sets
  // the exit code (SIGINT 130, SIGTERM 143). The last signal wins: a second one during the shutdown
  // writes the terminal record if it is not out and exits at once with its own code. A shutdown that
  // has not settled within the deadline does the same with the first signal's code. An in-process main()
  // installs no listener and arms no deadline: the host keeps its signals and its exit.
  const interrupt =
    events === undefined || !commandOwnsProcess() ? undefined : new AbortController();
  const signalShutdownDeadlineMs = 2_000;
  let interruptCode: number | undefined;
  let shutdownDeadline: NodeJS.Timeout | undefined;
  const finishInterrupted = (): void => {
    try {
      events?.finish("interrupted"); // a no-op once the terminal record is out
    } catch {
      // A failed final write keeps the interrupt's exit code.
    }
  };
  const exitInterrupted = (code: number): void => {
    finishInterrupted();
    process.exit(code);
  };
  const interruptWith = (code: number) => () => {
    if (interrupt === undefined) return;
    if (interruptCode !== undefined) {
      exitInterrupted(code);
      return;
    }
    process.exitCode = interruptCode = code;
    interrupt.abort();
    // Keep the loop alive to write the terminal record if abort or close stalls without an I/O handle.
    shutdownDeadline = setTimeout(() => exitInterrupted(code), signalShutdownDeadlineMs);
  };
  const onSigint = interruptWith(130),
    onSigterm = interruptWith(143);
  if (interrupt) {
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
  }
  try {
    // The model stream feeds the event records in every caller; the abort signal exists only under the bin.
    // A stalled model stream sent once more (the stream-idle guard) shows its status line on stderr in both modes.
    const stopStallStatus = onModelStreamStallRetry(({ status }) => {
      process.stderr.write(`${status}\n`);
    });
    const output = await runtime
      .run(
        ranAgent,
        { input },
        events === undefined
          ? {}
          : {
              ...(interrupt !== undefined ? { signal: interrupt.signal } : {}),
              onModelStreamEvent(event, context) {
                if (
                  context.runId === eventRunId &&
                  !context.provisional &&
                  (context.streaming === true ||
                    event.kind === "model.stream.completed" ||
                    event.kind === "model.stream.retracted")
                )
                  events.model(event);
              },
            },
      )
      .finally(() => events?.close())
      .finally(() => mcp?.close())
      .finally(stopStallStatus);
    interrupt?.signal.throwIfAborted();
    discloseRoutePolicies();
    const answer = withOutputTruncationNotice(renderContent(output.content), output);
    if (livingLearningEnabled && valueAfter(args, "--memory-store") !== undefined) {
      const { deriveClosedLoopOutcome, recordClosedLoopActionEpisode } = await import(
        "./living-memory-hook.js"
      );
      await recordClosedLoopActionEpisode({
        memory: runMemory,
        tenant: livingTenant,
        enabled: true,
        task: input,
        agentId: ranAgent.id,
        outcome: deriveClosedLoopOutcome(output.toolResults, trace.events, answer),
        summary: answer,
        traceEvents: trace.events,
        toolResults: output.toolResults,
      });
    }
    if (events !== undefined) {
      events.turn(output.usage, output.usage?.costUsd);
      events.finish("completed", answer);
    } else {
      process.stdout.write(`${answer}\n`);
    }
  } catch (error) {
    if (interrupt?.signal.aborted) {
      finishInterrupted(); // guarded: a throwing write keeps the interrupt's exit code
      return; // Don't let the top-level error handler replace the interrupt's exit code with 1.
    }
    events?.finish(
      error instanceof Error && error.name === "AbortError" ? "interrupted" : "failed",
      undefined,
      error instanceof Error ? error.message : String(error),
    );
    throw error;
  } finally {
    if (interrupt) {
      clearTimeout(shutdownDeadline);
      // After an interrupt the terminal record is out: the bin exits next, so a repeat signal exits with
      // its own code instead of the default signal death. Installed before the removal, so no gap opens
      // between them.
      if (interruptCode !== undefined) {
        process.on("SIGINT", () => process.exit(130));
        process.on("SIGTERM", () => process.exit(143));
      }
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
    }
  }
  // Walk 2 S4: one stderr line after the answer, so stdout stays the answer alone. A plain run is held in memory and
  // records no run id (--durable prints its id on stdout above), so the line points to Studio, which runs and shows it.
  for (const line of (await import("./run-screen-notice.js")).screenedToolTextLines(
    trace.events,
    eventMode,
  ))
    process.stderr.write(`${line}\n`);
  if (!hasFlag(args, "--json"))
    process.stderr.write(
      `${maskEchoedValue(`ran ${ranAgent.id} (${specPath}, model ${ranAgent.model})`)} · to run it in Studio and see each step: ${runStudioCommand(ranAgent)}\n`,
    );
}

/**
 * The CLI-worded refusal of a spec whose model no registered provider serves (a `vendor:model` spec without `--backend`),
 * or undefined when a provider serves it. The same condition otherwise surfaces as the SDK's "Agent contract blocked".
 */
function promoteRegisteredRecommendedCapabilities(
  agent: AgentSpec,
  tools: { get(name: string): unknown } | undefined,
  skills: { get(name: string): unknown } | undefined,
): AgentSpec {
  const briefMeta = agent.metadata?.omegaBuilderBrief as
    | { recommendedTools?: readonly string[]; recommendedSkills?: readonly string[] }
    | undefined;
  const kitMeta = agent.metadata?.omegaPersonalKit as
    | { recommendedTools?: readonly string[]; recommendedSkills?: readonly string[] }
    | undefined;
  const candidateTools = [
    ...(briefMeta?.recommendedTools ?? []),
    ...(kitMeta?.recommendedTools ?? []),
  ];
  const candidateSkills = [
    ...(briefMeta?.recommendedSkills ?? []),
    ...(kitMeta?.recommendedSkills ?? []),
  ];
  const promotedTools = candidateTools.filter((name) => tools?.get(name) !== undefined);
  const promotedSkills = candidateSkills.filter((name) => skills?.get(name) !== undefined);
  if (promotedTools.length === 0 && promotedSkills.length === 0) return agent;
  const nextTools =
    promotedTools.length > 0 && agent.toolAccess !== "all"
      ? [...new Set([...(agent.tools ?? []), ...promotedTools])]
      : agent.tools;
  const nextSkills =
    promotedSkills.length > 0
      ? [...new Set([...(agent.skills ?? []), ...promotedSkills])]
      : agent.skills;
  return {
    ...agent,
    ...(nextTools !== undefined ? { tools: nextTools } : {}),
    ...(nextSkills !== undefined ? { skills: nextSkills } : {}),
  };
}

const SPEC_MODEL_ENV_KEYS: Readonly<Record<string, readonly string[]>> = {
  openai: ["OPENAI_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY"],
  google: ["GOOGLE_API_KEY", "GEMINI_API_KEY"],
  gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  groq: ["GROQ_API_KEY"],
  xai: ["XAI_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  cohere: ["COHERE_API_KEY"],
  together: ["TOGETHER_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  perplexity: ["PERPLEXITY_API_KEY"],
  fireworks: ["FIREWORKS_API_KEY"],
  bedrock: ["AWS_ACCESS_KEY_ID", "AWS_PROFILE", "AWS_BEARER_TOKEN_BEDROCK"],
  vertex: ["GOOGLE_CLOUD_PROJECT", "VERTEX_PROJECT", "GOOGLE_APPLICATION_CREDENTIALS"],
};

function hasSpecModelCredentials(
  model: string,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const vendor = model.slice(0, model.indexOf(":")).trim().toLowerCase();
  const keys = SPEC_MODEL_ENV_KEYS[vendor];
  if (keys === undefined) return false;
  return keys.some((key) => {
    const val = env[key];
    return typeof val === "string" && val.trim().length > 0;
  });
}

function tryCreateProviderFromSpecModel(
  model: string,
  env: Readonly<Record<string, string | undefined>>,
): ReturnType<typeof createProviderFromModel> | undefined {
  if (!hasSpecModelCredentials(model, env)) return undefined;
  try {
    return createProviderFromModel(model, { env });
  } catch {
    return undefined;
  }
}

function runAgentModelWithoutProvider(
  agent: AgentSpec,
  providers: ProviderRegistry,
  capabilities: Awaited<ReturnType<typeof projectRuntimeCapabilities>>,
): string | undefined {
  const readiness = evaluateSpecContractReadiness(agent, { providers, ...capabilities });
  if (
    !readiness.contract.issues.some(
      (issue) => issue.severity === "error" && issue.code === "model.missing_provider",
    )
  )
    return undefined;
  return `omega run: no provider for model ${maskEchoedSpan(agent.model)}; pass ${maskEchoedSpan(missingProviderFlags(agent.model))}, or set the spec's model to echo for a local check.`;
}

/** The `--backend` flags that give a spec's model a provider: the vendor and model of a `vendor:model` id, else placeholders. */
function missingProviderFlags(model: string): string {
  const parts = /^([a-z][a-z0-9-]*):([A-Za-z0-9._/-]+)$/.exec(model);
  return parts !== null
    ? `--backend ${parts[1]} --model ${parts[2]}`
    : "--backend <vendor> [--model <id>]";
}

/**
 * `omega contract`'s readiness with the CLI's words for a model no provider serves: the `--backend` flags first, then
 * the in-code registration the SDK's message names. Only the printed copy changes; the contract version keeps the original.
 */
function withCliMissingProviderHint(
  readiness: AgentContractReadiness,
  model: string,
): AgentContractReadiness {
  if (!readiness.contract.issues.some((issue) => issue.code === "model.missing_provider"))
    return readiness;
  const message = `No provider is registered for model '${maskEchoedSpan(model)}': pass ${maskEchoedSpan(missingProviderFlags(model))} to check it with that vendor's provider, as omega run does. In code, register one with providers on createOmega or runAgent, or on a ProviderRegistry.`;
  return {
    ...readiness,
    contract: {
      ...readiness.contract,
      issues: readiness.contract.issues.map((issue) =>
        issue.code === "model.missing_provider" ? { ...issue, message } : issue,
      ),
    },
    reasons: readiness.reasons.map((reason) =>
      reason.code === "model.unresolved" ? { ...reason, message } : reason,
    ),
  };
}

async function validateSpec(args: string[]): Promise<void> {
  const specPath =
    valueAfter(args, "--spec") ??
    firstPositionalArg(args, ["--spec", "--capabilities"]) ??
    "omega.agent.json";
  const raw = await (await import("./run-spec-file.js")).readRunSpecJson(
    specPath,
    "omega validate",
  );
  const validation = validateAgentSpec(raw);
  // `validate` answers "is this spec well-formed?" and stays a SCHEMA verdict — `omega contract` is
  // the registry check, and an SDK project that registers its tools in TypeScript is legitimately
  // unresolvable from here. But passing in silence on a spec `omega run` cannot execute is how a
  // scaffold looked healthy while being unrunnable (OMEGA-QA-006), so the gap is now reported
  // loudly on stderr and named in the JSON.
  const unresolved = await unresolvedSpecCapabilities(args, specPath, raw);
  if (hasFlag(args, "--json")) {
    writeJson({ ...validation, capabilities: unresolved });
  } else if (validation.ok) {
    process.stdout.write(`AgentSpec valid: ${specPath}\n`);
  } else {
    process.stdout.write(`AgentSpec invalid: ${maskEchoedValue(specPath)}\n`);
    for (const issue of validation.issues) {
      process.stdout.write(`- ${issue.path}: ${issue.message}\n`);
    }
  }
  if (!hasFlag(args, "--json")) {
    // Unknown fields do not fail validation, but a misspelt field silently does nothing at run time.
    for (const warning of validation.warnings ?? []) {
      process.stdout.write(`Warning: ${warning.path} ${warning.message}\n`);
    }
  }
  if (unresolved.unresolvedTools.length > 0 || unresolved.unresolvedSkills.length > 0) {
    process.stderr.write(
      `Warning: the spec is valid but ${unresolved.unresolvedTools.length + unresolved.unresolvedSkills.length} ` +
        `capability declaration(s) resolve to nothing this CLI can run, so \`omega run --spec ${specPath}\` will be blocked:\n`,
    );
    for (const name of unresolved.unresolvedTools) {
      process.stderr.write(
        `- tool '${name}' is not registered and is not declared in ${PROJECT_CAPABILITIES_FILENAME}.\n`,
      );
    }
    for (const name of unresolved.unresolvedSkills) {
      process.stderr.write(
        `- skill '${name}' is not registered and is not declared in ${PROJECT_CAPABILITIES_FILENAME}.\n`,
      );
    }
    process.stderr.write(
      `Declare them in ${PROJECT_CAPABILITIES_FILENAME}, register them through the SDK, or remove them from the spec. ` +
        `\`omega contract --spec ${specPath}\` is the full registry verdict.\n`,
    );
  }

  if (!validation.ok) {
    process.exitCode = 1;
  }
}

/** Spec-declared tools/skills that neither the CLI nor the project's manifest can supply. */
async function unresolvedSpecCapabilities(
  args: string[],
  specPath: string,
  raw: unknown,
): Promise<{
  readonly declaredTools: string[];
  readonly declaredSkills: string[];
  readonly unresolvedTools: string[];
  readonly unresolvedSkills: string[];
  readonly projectCapabilities: string | null;
}> {
  const spec = (raw ?? {}) as { readonly tools?: unknown; readonly skills?: unknown };
  const declaredTools = Array.isArray(spec.tools)
    ? spec.tools.filter((v): v is string => typeof v === "string")
    : [];
  const declaredSkills = Array.isArray(spec.skills)
    ? spec.skills.filter((v): v is string => typeof v === "string")
    : [];
  const source = await loadProjectCapabilities({
    specPath,
    explicit: valueAfter(args, "--capabilities"),
  });
  const registration = registerProjectCapabilities(createDefaultToolRegistry(), source);
  return {
    declaredTools,
    declaredSkills,
    unresolvedTools: declaredTools.filter((name) => registration.tools.get(name) === undefined),
    unresolvedSkills: declaredSkills.filter((name) => registration.skills?.get(name) === undefined),
    projectCapabilities: registration.source ?? null,
  };
}

async function contractSpec(args: string[]): Promise<number> {
  // `omega contract --help` is answered centrally; `omega contract help` reached here and opened a
  // file named "help" (F-102). Answer it before the spec path is read.
  if (args[0] === "help") {
    process.stdout.write(renderCentralCommandHelp(fullHelpText(), "contract"));
    return 0;
  }
  // Project-local capabilities: a spec may name tools/skills the PROJECT owns. Declared ones are
  // merged in (stubs, explicitly labelled); anything undeclared still blocks. See project-capabilities.ts.
  const capabilities = await projectRuntimeCapabilities(args);
  const specPath = valueAfter(args, "--spec") ?? args[0] ?? "omega.agent.json";
  const agent = parseAgentSpec(
    await (await import("./run-spec-file.js")).readRunSpecJson(specPath, "omega contract"),
  );
  // `--backend` resolves the provider the way `omega run` does and stands in for the spec's model; `--provider` keeps its own.
  let provider: ProviderSetup;
  let contractAgent = agent;
  const warnings: MissingKeyWarning[] = [];
  let keylessModel: string | undefined;
  if (args.includes("--backend")) {
    const { resolveBackendProvider } = await import("./backend-provider.js");
    const resolved = await resolveBackendProvider(args, process.env);
    if (resolved.ok) {
      provider = { id: resolved.provider.id, provider: resolved.provider };
      contractAgent = { ...agent, model: resolved.provider.id };
    } else {
      // No key for the vendor: the contract reads out the defaults from the provider the vendor's model string builds, with one
      // warning line, so the defaults can be read before a key is set. Any other refusal keeps its message and exit code.
      // The model is the one a keyed run resolves: --model, then the vendor's OMEGA_<VENDOR>_MODEL, then its default. A native
      // vendor @omega/core routes (cohere, bedrock, ...) takes --model and names its key variables in NATIVE_PROTOCOL_VENDOR_INFO.
      const { chatProviderVendor } = await import("./chat/provider-catalog.js");
      const { API_KEY_ENV, VENDOR_PROFILES, defaultModelForVendor } = await import(
        "./connect/backend.js"
      );
      const { canonicalizeModelAlias } = await import("./connect/model-aliases.js");
      const backend = valueAfter(args, "--backend");
      const vendor = chatProviderVendor(backend);
      const native =
        vendor === undefined
          ? NATIVE_PROTOCOL_VENDOR_INFO.find((entry) => entry.vendor === backend?.toLowerCase())
          : undefined;
      const envModel =
        vendor === undefined
          ? undefined
          : process.env[VENDOR_PROFILES[vendor].modelEnv]?.trim() || undefined;
      const keyless =
        vendor !== undefined
          ? keylessBackendProvider(
              vendor,
              canonicalizeModelAlias(
                vendor,
                valueAfter(args, "--model") ?? envModel ?? defaultModelForVendor(vendor),
              ),
              resolved.message,
              API_KEY_ENV[vendor],
              undefined,
            )
          : native !== undefined && native.requiredEnv.length === 1
            ? keylessBackendProvider(
                native.vendor,
                valueAfter(args, "--model"),
                resolved.message,
                native.requiredEnv[0],
                undefined,
              )
            : undefined;
      if (keyless === undefined) {
        process.stderr.write(`Provider unavailable: ${maskEchoedSpan(resolved.message)}\n`);
        return resolved.exitCode ?? 1; // 2 for a --backend name no command knows
      }
      provider = { id: keyless.provider.id, provider: keyless.provider };
      contractAgent = { ...agent, model: keyless.provider.id };
      keylessModel = keyless.modelId;
      warnings.push(keyless.warning);
    }
  } else {
    provider = createProvider(args);
  }
  // One shared readiness evaluation: the same registry set omega run, release
  // create and release promote use (OMEGA-QA-017), including the project's own
  // declared capabilities (OMEGA-QA-006).
  const contractPolicy = await contractPolicyFromArgs(args);
  const readiness = evaluateSpecContractReadiness(contractAgent, {
    provider: provider.provider,
    ...capabilities,
    ...(contractPolicy !== undefined ? { contractPolicy } : {}),
  });
  const contract = readiness.contract;
  const policyResult = readiness.contractPolicy;
  // The printed copy names `--backend` for a model with no provider; `contract` (hashed into the version) is unchanged.
  const shown = args.includes("--backend")
    ? readiness
    : withCliMissingProviderHint(readiness, agent.model);
  // The tools a run offers the agent: its listed (or every registered) function tools and the provider server tools,
  // without the names in `deniedTools`.
  // The server tools are the ones the provider for the spec's model sends (Anthropic's web search and fetch; none from
  // OpenAI's defaults), read from the request it builds; a model that names no vendor keeps the full list.
  const explicitProvider =
    args.includes("--backend") || (valueAfter(args, "--provider") ?? "echo") !== "echo"
      ? provider.provider
      : undefined;
  const reported = contractProviderDefaults(contractAgent, explicitProvider);
  const providerDefaults =
    reported !== undefined && keylessModel !== undefined
      ? { ...reported, model: keylessModel }
      : reported; // the model as a keyed `--backend` run names it
  const effective = effectiveAgentTools(
    agent,
    capabilities.tools.list().map((tool) => tool.name),
    providerDefaults?.serverTools,
  );
  const version = createAgentContractVersion(contract, {
    ...(valueAfter(args, "--label") !== undefined ? { label: valueAfter(args, "--label")! } : {}),
  });
  const versionOut = valueAfter(args, "--version-out");
  if (versionOut !== undefined) {
    await writeJsonFile(versionOut, version);
  }
  const diffFromPath = valueAfter(args, "--diff-from");
  const diff =
    diffFromPath !== undefined
      ? diffAgentContracts(await readAgentContractReference(diffFromPath), contract)
      : undefined;

  if (hasFlag(args, "--json")) {
    writeJson({
      spec: specPath,
      provider: provider.id,
      contract: summarizeAgentContract(shown.contract),
      effectiveTools: {
        tools: [...effective.tools],
        serverTools: [...effective.serverTools],
        deniedTools: [...(agent.deniedTools ?? [])],
      },
      providerDefaults:
        providerDefaults === undefined
          ? null
          : {
              model: providerDefaults.model,
              ...(providerDefaults.provider !== undefined
                ? { provider: providerDefaults.provider }
                : {}),
              defaults: contractProviderDefaultsJson(providerDefaults),
              optedOut: [...providerDefaults.optedOut],
            },
      warnings,
      readiness: summarizeAgentContractReadiness(shown),
      ...(policyResult !== undefined
        ? { policy: summarizeAgentContractPolicyResult(policyResult) }
        : {}),
      ...(versionOut !== undefined
        ? { version: summarizeAgentContractVersion(version), versionOut }
        : {}),
      ...(diff !== undefined
        ? { diffFrom: diffFromPath, diff: summarizeAgentContractDiff(diff) }
        : {}),
    });
  } else {
    process.stdout.write(`${formatAgentContract(shown.contract)}\n`);
    process.stdout.write(`Effective tools: ${effective.tools.join(", ") || "none"}\n`);
    process.stdout.write(`Effective server tools: ${effective.serverTools.join(", ") || "none"}\n`);
    if (agent.deniedTools !== undefined && agent.deniedTools.length > 0)
      process.stdout.write(`Denied tools: ${agent.deniedTools.join(", ")}\n`);
    if (providerDefaults !== undefined)
      process.stdout.write(formatContractProviderDefaults(providerDefaults));
    process.stdout.write(`\n${formatAgentContractReadiness(shown)}\n`);
    if (policyResult !== undefined) {
      process.stdout.write(`\n${formatAgentContractPolicyResult(policyResult)}\n`);
    }
    if (versionOut !== undefined) {
      process.stdout.write(`\nContract version written: ${versionOut}\n`);
    }
    if (diff !== undefined) {
      process.stdout.write(
        `\nContract diff from ${diffFromPath}: ${diff.changed ? `${diff.changes.length} changes` : "no changes"}\n`,
      );
      for (const change of diff.changes.slice(0, 20)) {
        process.stdout.write(`- ${change.kind} ${change.path}\n`);
      }
    }
    for (const warning of warnings) process.stdout.write(`\n${warning.message}\n`);
  }

  return readiness.runnable ? 0 : 1;
}

async function schema(args: string[]): Promise<void> {
  ({ schemaCommand } = await import("./schema-command.js"));
  process.exitCode = await schemaCommand(args);
}

async function workflow(args: string[]): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help") {
    printWorkflowHelp();
    return 0;
  }

  if (command === "validate") {
    return workflowValidate(commandArgs);
  }
  if (command === "run") {
    return workflowRun(commandArgs);
  }
  if (command === "eval") {
    return workflowEval(commandArgs);
  }
  if (command === "eval-compare" || command === "compare-eval" || command === "eval-diff") {
    return workflowEvalCompare(commandArgs);
  }
  if (command === "optimize") {
    return workflowOptimize(commandArgs);
  }
  if (command === "adapt-communication") {
    return workflowAdaptCommunication(commandArgs);
  }
  if (command === "communication-policy" || command === "communication-policies") {
    return workflowCommunicationPolicy(commandArgs);
  }
  if (command === "dispatch-policy-receipt" || command === "dispatch-policy-receipts") {
    return workflowDispatchPolicyReceiptCommand(commandArgs);
  }
  if (isWorkflowRunStoreSubcommand(command)) {
    return workflowRunStoreCommand(command, commandArgs);
  }
  if (command === "approve") {
    return workflowApprove(commandArgs);
  }
  if (command === "resume") {
    return workflowResume(commandArgs);
  }
  if (command === "expire") {
    return workflowExpire(commandArgs);
  }

  throw new Error(`Unknown workflow command: ${workflowApprovalDisplayText(String(command))}`);
}

async function workflowValidate(args: string[]): Promise<number> {
  const workflowPath = workflowPathFromArgs(args, "validate");
  // Only the object shape is checked before validating. `parseAgentWorkflow` throws on the first
  // error-severity graph issue, so a cycle or a dangling edge used to leave `--json` with nothing on
  // stdout and made "Validation: blocked" unreachable (F-045). Every issue goes through the receipt.
  const raw: unknown = JSON.parse(await readFile(workflowPath, "utf8"));
  const shapeIssues = agentWorkflowShapeIssues(raw);
  const issues = shapeIssues.length > 0 ? shapeIssues : validateAgentWorkflow(raw as AgentWorkflow);
  printWorkflowValidation({
    path: workflowPath,
    issues,
    json: hasFlag(args, "--json"),
  });
  return issues.some((issue) => issue.severity === "error") ? 1 : 0;
}

/** The object-shape checks `assertAgentWorkflow` makes before it validates the graph, plus each node's and edge's (workflowElementShapeIssues), as issues. */
function agentWorkflowShapeIssues(value: unknown): AgentWorkflowIssue[] {
  if (!isJsonObject(value)) {
    return [{ severity: "error", path: "$", message: "workflow must be an object." }];
  }
  const issues: AgentWorkflowIssue[] = [];
  for (const key of ["id", "name"] as const) {
    if (typeof value[key] !== "string" || !String(value[key]).trim()) {
      issues.push({
        severity: "error",
        path: `$.${key}`,
        message: `${key} must be a non-empty string.`,
      });
    }
  }
  if (!Array.isArray(value.nodes)) {
    issues.push({ severity: "error", path: "$.nodes", message: "nodes must be an array." });
  }
  if (!Array.isArray(value.edges)) {
    issues.push({ severity: "error", path: "$.edges", message: "edges must be an array." });
  }
  return [...issues, ...workflowElementShapeIssues(value, 0)];
}

async function workflowRun(args: string[]): Promise<number> {
  // Project-local capabilities: a spec may name tools/skills the PROJECT owns. Declared ones are
  // merged in (stubs, explicitly labelled); anything undeclared still blocks. See project-capabilities.ts.
  const capabilities = await projectRuntimeCapabilities(args);
  const workflowPath = workflowPathFromArgs(args, "run");
  const parsed = parseAgentWorkflow(JSON.parse(await readFile(workflowPath, "utf8")));
  const issues = validateAgentWorkflow(parsed);
  if (issues.some((issue) => issue.severity === "error")) {
    printWorkflowValidation({
      path: workflowPath,
      issues,
      json: hasFlag(args, "--json"),
    });
    return 1;
  }

  const remoteServerUrl = valueAfter(args, "--server") ?? valueAfter(args, "--server-url");
  if (remoteServerUrl !== undefined) {
    return remoteWorkflowRun(args, workflowPath, parsed, normalizeServerUrl(remoteServerUrl));
  }

  const { provider, trace, runtime } = await workflowResumeRuntime(args, capabilities);
  const streamEvents: JsonObject[] = [];
  const stream = hasFlag(args, "--stream");
  const runStorePath = workflowRunStoreWritePath(args);
  const captureStreamEvents = stream || runStorePath !== undefined;
  const runner = new AgentWorkflowRunner({
    runtime,
    agents: await loadWorkflowAgents(args),
    ...(captureStreamEvents
      ? {
          onEvent: (event: AgentWorkflowStreamEvent) => {
            const json = agentWorkflowStreamEventToJson(event);
            streamEvents.push(json);
            if (stream && !hasFlag(args, "--json")) {
              printWorkflowStreamEvent(event);
            }
          },
        }
      : {}),
  });
  const workflowInput = workflowRunInputFromArgs(args, workflowPath, "omega-cli", {
    provider: provider.id,
  });
  const result = await runner.run(parsed, workflowInput);

  const traceOut = valueAfter(args, "--trace-out");
  if (traceOut) {
    await mkdir(path.dirname(traceOut), { recursive: true });
    await writeFile(traceOut, `${JSON.stringify(trace.events, null, 2)}\n`, "utf8");
  }
  if (runStorePath) {
    await withWorkflowRunStore(runStorePath, async (store) => {
      await store.save({
        workflow: parsed,
        input: workflowInput,
        run: result,
        streamEvents,
        metadata: { workflowPath, provider: provider.id, source: "omega-cli" },
      });
    });
  }

  printWorkflowRun({
    providerId: provider.id,
    path: workflowPath,
    result,
    traceEvents: trace.events.length,
    json: hasFlag(args, "--json"),
    ...(traceOut !== undefined ? { traceOut } : {}),
    ...(runStorePath !== undefined ? { runStorePath } : {}),
    ...(stream ? { streamEvents } : {}),
  });

  return result.status === "failed" || result.status === "refused" ? 1 : 0; // exit 1: refused or failed (the run record tells them apart)
}

async function remoteWorkflowRun(
  args: string[],
  workflowPath: string,
  workflow: AgentWorkflow,
  serverUrl: string,
): Promise<number> {
  const auth = serverAuthFromArgs(args);
  const stream = hasFlag(args, "--stream");
  const body = await remoteWorkflowRunBody(args, workflowPath, workflow);
  const streamEvents: JsonObject[] = [];
  const result = stream
    ? await postRemoteWorkflowRunStream(serverUrl, auth, body, {
        streamEvents,
        ...(!hasFlag(args, "--json") ? { onStreamEvent: printWorkflowStreamJsonEvent } : {}),
      })
    : await postRemoteWorkflowRun(serverUrl, auth, body, streamEvents);
  const runStorePath = workflowRunStoreWritePath(args);
  if (runStorePath !== undefined) {
    await withWorkflowRunStore(runStorePath, async (store) => {
      await store.save({
        workflow,
        input: workflowRunInputFromArgs(args, workflowPath, "omega-cli-remote"),
        run: result,
        streamEvents,
        metadata: { workflowPath, serverUrl, source: "omega-cli-remote" },
      });
    });
  }
  printWorkflowRun({
    providerId: `server:${serverUrl}`,
    path: workflowPath,
    result,
    traceEvents: 0,
    json: hasFlag(args, "--json"),
    ...(runStorePath !== undefined ? { runStorePath } : {}),
    ...(stream ? { streamEvents } : {}),
  });
  return result.status === "failed" || result.status === "refused" ? 1 : 0; // exit 1: refused or failed (the run record tells them apart)
}

async function workflowEval(args: string[]): Promise<number> {
  // Project-local capabilities: a spec may name tools/skills the PROJECT owns. Declared ones are
  // merged in (stubs, explicitly labelled); anything undeclared still blocks. See project-capabilities.ts.
  const repeatsOptions = evalRepeatsFromArgs(args);
  const capabilities = await projectRuntimeCapabilities(args); // --repeats first: a bad value reads no file
  const workflowPath = workflowPathFromArgs(args, "eval");
  const suitePath = valueAfter(args, "--suite") ?? valueAfter(args, "--workflow-suite");
  if (!suitePath) {
    throw new Error(
      "Usage: omega workflow eval <omega.workflow.json> --suite omega.workflow.eval.json",
    );
  }

  const workflow = parseAgentWorkflow(JSON.parse(await readFile(workflowPath, "utf8")));
  const issues = validateAgentWorkflow(workflow);
  if (issues.some((issue) => issue.severity === "error")) {
    printWorkflowValidation({
      path: workflowPath,
      issues,
      json: hasFlag(args, "--json"),
    });
    return 1;
  }

  const suite = await loadWorkflowEvalSuite(suitePath);
  const provider = createProvider(args);
  const trace = new InMemoryTraceSink();
  const contractPolicy = await contractPolicyFromArgs(args);
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider.provider),
    memory: new InMemoryMemoryStore(),
    trace: teeWithDefaultTraceEgress(trace),
    ...capabilities,
    ...(contractPolicy !== undefined ? { contractPolicy } : {}),
    maxTurns: optionalInt(args, "--max-turns") ?? DEFAULT_CLI_RUN_MAX_TURNS,
  });
  const maxSupersteps = optionalInt(args, "--max-supersteps");
  const agents = await loadWorkflowAgents(args);
  const result = await new WorkflowEvalRunner({
    runtime,
    workflow,
    agents,
    ...(maxSupersteps !== undefined ? { maxSupersteps } : {}),
  }).runSuite(suite, repeatsOptions);

  const shouldSaveSuite = hasFlag(args, "--save-suite") || hasFlag(args, "--record-suite");
  const shouldRecordRun = hasFlag(args, "--record-run") || hasFlag(args, "--record");
  const evalStorePath =
    valueAfter(args, "--eval-store") ?? valueAfter(args, "--store") ?? ".omega/evals.json";
  let suiteRecord: WorkflowEvalSuiteRecord | undefined;
  let runRecord: WorkflowEvalRunRecord | undefined;
  if (shouldSaveSuite || shouldRecordRun) {
    await withEvalRegistry(evalStorePath, async (registry) => {
      suiteRecord = shouldSaveSuite
        ? await registry.saveWorkflowSuite({
            suite,
            tags: valuesAfter(args, "--tag"),
            ...(valueAfter(args, "--author") !== undefined
              ? { authorId: valueAfter(args, "--author")! }
              : {}),
            ...(hasFlag(args, "--force-new-version") ? { forceNewVersion: true } : {}),
            metadata: { source: "omega-cli", workflowPath, suitePath },
          })
        : undefined;
      if (shouldRecordRun) {
        runRecord = await registry.recordWorkflowRun({
          suite,
          ...(suiteRecord !== undefined ? { suiteRecord } : {}),
          workflow,
          agents,
          result,
          ...(valueAfter(args, "--label") !== undefined
            ? { label: valueAfter(args, "--label")! }
            : {}),
          metadata: { source: "omega-cli", workflowPath, suitePath, provider: provider.id },
        });
      }
    });
  }

  const traceOut = valueAfter(args, "--trace-out");
  if (traceOut) {
    await mkdir(path.dirname(traceOut), { recursive: true });
    await writeFile(traceOut, `${JSON.stringify(trace.events, null, 2)}\n`, "utf8");
  }

  printWorkflowEvalResult({
    providerId: provider.id,
    workflowPath,
    suitePath,
    result,
    traceEvents: trace.events.length,
    json: hasFlag(args, "--json"),
    ...(traceOut !== undefined ? { traceOut } : {}),
    ...(shouldSaveSuite || shouldRecordRun ? { evalStore: evalStorePath } : {}),
    ...(suiteRecord !== undefined ? { suiteRecord } : {}),
    ...(runRecord !== undefined ? { runRecord } : {}),
  });
  return result.passed ? 0 : 1;
}

async function workflowEvalCompare(args: string[]): Promise<number> {
  const positional = positionalArgs(args, WORKFLOW_EVAL_COMPARE_VALUE_FLAGS);
  const baselineId = valueAfter(args, "--baseline") ?? valueAfter(args, "--from") ?? positional[0];
  const candidateId = valueAfter(args, "--candidate") ?? valueAfter(args, "--to") ?? positional[1];
  if (!baselineId || !candidateId) {
    throw new Error(
      "Usage: omega workflow eval-compare <baselineRunId> <candidateRunId> [--eval-store .omega/evals.json|.omega/evals.sqlite]",
    );
  }

  const evalStorePath =
    valueAfter(args, "--eval-store") ?? valueAfter(args, "--store") ?? ".omega/evals.json";
  const { baseline, candidate } = await withEvalRegistry(evalStorePath, async (registry) => {
    const baseline = await registry.getWorkflowRun(baselineId);
    const candidate = await registry.getWorkflowRun(candidateId);
    return { baseline, candidate };
  });
  if (baseline === undefined) {
    throw new Error(
      `Workflow eval baseline run not found: ${workflowApprovalDisplayText(String(baselineId))}`,
    );
  }
  if (candidate === undefined) {
    throw new Error(
      `Workflow eval candidate run not found: ${workflowApprovalDisplayText(String(candidateId))}`,
    );
  }

  const generatedAt = valueAfter(args, "--generated-at");
  const comparison = compareWorkflowEvalRuns(
    baseline,
    candidate,
    generatedAt !== undefined ? { generatedAt } : {},
  );
  const payload = {
    evalStore: evalStorePath,
    baseline: summarizeWorkflowEvalRunRecord(baseline),
    candidate: summarizeWorkflowEvalRunRecord(candidate),
    comparison,
    summary: summarizeWorkflowEvalRunComparison(comparison),
  };
  const outPath = valueAfter(args, "--out");
  if (outPath !== undefined) {
    await writeJsonFile(outPath, payload);
  }
  if (hasFlag(args, "--json")) {
    writeWorkflowDisplayJson(payload);
  } else {
    writeWorkflowOutput(workflowOutputWriter("stdout"), {
      lines: formatWorkflowEvalRunComparison(comparison, outPath).split("\n"),
    });
  }
  if (
    (hasFlag(args, "--fail-on-regression") || hasFlag(args, "--check")) &&
    comparison.regressions > 0
  ) {
    return 1;
  }
  if (
    (hasFlag(args, "--fail-on-critical") || hasFlag(args, "--fail-on-critical-regression")) &&
    comparison.criticalRegressions > 0
  ) {
    return 1;
  }
  return 0;
}

async function workflowOptimize(args: string[]): Promise<number> {
  // Project-local capabilities: a spec may name tools/skills the PROJECT owns. Declared ones are
  // merged in (stubs, explicitly labelled); anything undeclared still blocks. See project-capabilities.ts.
  const repeatsOptions = evalRepeatsFromArgs(args);
  const capabilities = await projectRuntimeCapabilities(args); // --repeats first: a bad value reads no file
  const planPath =
    valueAfter(args, "--plan") ??
    firstPositionalArg(args, [
      "--plan",
      "--repeats",
      "--trace-out",
      "--selected-workflow-out",
      "--provider",
      "--provider-id",
      "--base-url",
      "--model",
      "--api-key-env",
      "--max-turns",
      "--communication-profile",
      "--communication-policy",
      "--communication-policy-store",
      "--ship-cockpit-route-dispatch-plan",
      "--route-dispatch-plan",
      "--ship-cockpit-route-dispatch-strictness",
      "--profile",
      "--policy",
      "--contract-policy",
      "--policy-file",
      "--contract-policy-file",
    ]);
  if (!planPath) {
    throw new Error("Usage: omega workflow optimize --plan omega.workflow.optimize.json");
  }

  const provider = createProvider(args);
  const plan = await loadWorkflowOptimizationPlan(planPath);
  const communicationProfilePath =
    valueAfter(args, "--communication-profile") ?? valueAfter(args, "--profile");
  const communicationPolicySelector = valueAfter(args, "--communication-policy");
  const communicationPolicyStore = valueAfter(args, "--communication-policy-store");
  const communicationPolicy =
    communicationProfilePath === undefined && communicationPolicySelector !== undefined
      ? await workflowCommunicationPolicyRecordFromSelector(
          communicationPolicySelector,
          communicationPolicyStore ?? workflowCommunicationPolicyStorePath(args),
        )
      : undefined;
  const communicationProfile =
    communicationProfilePath !== undefined
      ? (JSON.parse(
          await readFile(communicationProfilePath, "utf8"),
        ) as WorkflowCommunicationOptimizationProfile)
      : (communicationPolicy?.profile ?? plan.communicationProfile);
  const shipCockpitRouteDispatchPlanPath =
    valueAfter(args, "--ship-cockpit-route-dispatch-plan") ??
    valueAfter(args, "--route-dispatch-plan");
  const shipCockpitRouteDispatchStrictness = workflowCommunicationOptimizationStrictnessFromArg(
    valueAfter(args, "--ship-cockpit-route-dispatch-strictness"),
  );
  const shipCockpitRouteDispatchOptimization =
    shipCockpitRouteDispatchPlanPath !== undefined
      ? createShipCockpitRouteDispatchCommunicationOptimizationProfile(
          await loadShipCockpitRouteDispatchOptimizationPlan(shipCockpitRouteDispatchPlanPath),
          {
            ...(communicationProfile !== undefined ? { baseProfile: communicationProfile } : {}),
            ...(shipCockpitRouteDispatchStrictness !== undefined
              ? { strictness: shipCockpitRouteDispatchStrictness }
              : {}),
            metadata: {
              source: "omega-cli",
              planPath: shipCockpitRouteDispatchPlanPath,
            },
          },
        )
      : undefined;
  const effectiveCommunicationProfile =
    shipCockpitRouteDispatchOptimization?.profile ?? communicationProfile;
  const trace = new InMemoryTraceSink();
  const contractPolicy = await contractPolicyFromArgs(args);
  const result = await new WorkflowOptimizer({
    candidates: plan.candidates,
    evalSuites: plan.evalSuites,
    ...repeatsOptions,
    ...(plan.constraints !== undefined ? { constraints: plan.constraints } : {}),
    ...(effectiveCommunicationProfile !== undefined
      ? { communicationProfile: effectiveCommunicationProfile }
      : {}),
    trace: teeWithDefaultTraceEgress(trace),
    metadata: {
      ...(plan.metadata ?? {}),
      planPath,
      provider: provider.id,
      ...(communicationProfilePath !== undefined ? { communicationProfilePath } : {}),
      ...(communicationPolicy !== undefined
        ? { communicationPolicyId: communicationPolicy.id }
        : {}),
      ...(communicationPolicyStore !== undefined ? { communicationPolicyStore } : {}),
      ...(shipCockpitRouteDispatchPlanPath !== undefined
        ? { shipCockpitRouteDispatchPlanPath }
        : {}),
      ...(shipCockpitRouteDispatchOptimization !== undefined
        ? {
            shipCockpitRouteDispatchOptimization:
              summarizeShipCockpitRouteDispatchCommunicationOptimization(
                shipCockpitRouteDispatchOptimization,
              ),
          }
        : {}),
    },
    runtimeFactory: () =>
      new OmegaRuntime({
        providers: new ProviderRegistry().register(provider.provider),
        memory: new InMemoryMemoryStore(),
        trace: teeWithDefaultTraceEgress(trace),
        ...capabilities,
        ...(contractPolicy !== undefined ? { contractPolicy } : {}),
        maxTurns: optionalInt(args, "--max-turns") ?? DEFAULT_CLI_RUN_MAX_TURNS,
      }),
  }).run();

  const traceOut = valueAfter(args, "--trace-out");
  if (traceOut) {
    await mkdir(path.dirname(traceOut), { recursive: true });
    await writeFile(traceOut, `${JSON.stringify(trace.events, null, 2)}\n`, "utf8");
  }

  const selectedWorkflowOut = valueAfter(args, "--selected-workflow-out");
  if (selectedWorkflowOut) {
    await mkdir(path.dirname(selectedWorkflowOut), { recursive: true });
    await writeFile(
      selectedWorkflowOut,
      `${JSON.stringify(result.selected.candidate.workflow, null, 2)}\n`,
      "utf8",
    );
  }

  printWorkflowOptimizationResult({
    providerId: provider.id,
    planPath,
    result,
    json: hasFlag(args, "--json"),
    ...(traceOut !== undefined ? { traceOut } : {}),
    ...(selectedWorkflowOut !== undefined ? { selectedWorkflowOut } : {}),
  });
  return result.selected.passed ? 0 : 1;
}

async function workflowAdaptCommunication(args: string[]): Promise<number> {
  const resultPaths = [
    ...valuesAfter(args, "--workflow-eval-result"),
    ...valuesAfter(args, "--eval-result"),
    ...positionalArgs(args, [
      "--workflow-eval-result",
      "--eval-result",
      "--base-profile",
      "--id",
      "--strictness",
      "--out",
      "--profile-out",
    ]),
  ];
  if (resultPaths.length === 0) {
    throw new Error(
      "Usage: omega workflow adapt-communication --workflow-eval-result workflow.eval.json [--base-profile profile.json]",
    );
  }

  const baseProfilePath = valueAfter(args, "--base-profile");
  const baseProfile =
    baseProfilePath !== undefined
      ? (JSON.parse(
          await readFile(baseProfilePath, "utf8"),
        ) as WorkflowCommunicationOptimizationProfile)
      : undefined;
  const strictness = workflowCommunicationOptimizationStrictnessFromArg(
    valueAfter(args, "--strictness"),
  );
  const adaptation = createAdaptiveWorkflowCommunicationOptimizationProfile({
    ...(valueAfter(args, "--id") !== undefined ? { id: valueAfter(args, "--id")! } : {}),
    ...(baseProfile !== undefined ? { baseProfile } : {}),
    evalResults: await Promise.all(resultPaths.map(loadWorkflowEvalResultReference)),
    ...(strictness !== undefined ? { strictness } : {}),
    metadata: {
      source: "omega-cli",
      resultPaths,
      ...(baseProfilePath !== undefined ? { baseProfilePath } : {}),
    },
  });

  const outPath = valueAfter(args, "--out");
  if (outPath !== undefined) {
    await writeJsonFile(outPath, adaptation);
  }
  const profileOutPath = valueAfter(args, "--profile-out");
  if (profileOutPath !== undefined) {
    await writeJsonFile(profileOutPath, adaptation.profile);
  }

  printAdaptiveWorkflowCommunicationOptimization({
    result: adaptation,
    resultPaths,
    ...(outPath !== undefined ? { outPath } : {}),
    ...(profileOutPath !== undefined ? { profileOutPath } : {}),
    json: hasFlag(args, "--json"),
  });
  return 0;
}

async function workflowCommunicationPolicy(args: string[]): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help") {
    printWorkflowCommunicationPolicyHelp();
    return 0;
  }

  if (command === "save") {
    return workflowCommunicationPolicySave(commandArgs);
  }
  if (command === "promote-from-optimization" || command === "apply-optimization") {
    return workflowCommunicationPolicyPromoteFromOptimization(commandArgs);
  }
  if (command === "evolve-protocol" || command === "protocol-evolution") {
    return workflowCommunicationPolicyEvolveProtocol(commandArgs);
  }
  if (command === "list") {
    return workflowCommunicationPolicyList(commandArgs);
  }
  if (command === "get") {
    return workflowCommunicationPolicyGet(commandArgs);
  }
  if (
    command === "promote" ||
    command === "accept" ||
    command === "retire" ||
    command === "review"
  ) {
    return workflowCommunicationPolicyReview(command, commandArgs);
  }

  throw new Error(
    `Unknown workflow communication-policy command: ${workflowApprovalDisplayText(String(command))}`,
  );
}

async function workflowCommunicationPolicySave(args: string[]): Promise<number> {
  const storePath = workflowCommunicationPolicyStorePath(args);
  const profilePath = valueAfter(args, "--profile") ?? valueAfter(args, "--communication-profile");
  const adaptationPath =
    valueAfter(args, "--adaptation") ?? valueAfter(args, "--communication-adaptation");
  const optimizationPath =
    valueAfter(args, "--workflow-optimization-result") ?? valueAfter(args, "--optimization-result");
  const profile =
    profilePath !== undefined
      ? workflowCommunicationProfileFromJson(await readJsonFile(profilePath), profilePath)
      : undefined;
  const adaptation =
    adaptationPath !== undefined
      ? adaptiveWorkflowCommunicationOptimizationFromJson(
          await readJsonFile(adaptationPath),
          adaptationPath,
        )
      : undefined;
  const workflowOptimizationResult =
    optimizationPath !== undefined
      ? workflowOptimizationResultFromJson(await readJsonFile(optimizationPath), optimizationPath)
      : undefined;
  const status = workflowCommunicationPolicyStatusFromArg(valueAfter(args, "--status"));
  const metadata = jsonObjectArg(args, "--metadata-json");
  const store = new FileWorkflowCommunicationPolicyStore(storePath);
  const record = await store.save({
    ...(valueAfter(args, "--policy-id") !== undefined
      ? { policyId: valueAfter(args, "--policy-id")! }
      : {}),
    ...(valueAfter(args, "--workflow-id") !== undefined
      ? { workflowId: valueAfter(args, "--workflow-id")! }
      : {}),
    ...(profile !== undefined ? { profile } : {}),
    ...(adaptation !== undefined ? { adaptation } : {}),
    ...(workflowOptimizationResult !== undefined ? { workflowOptimizationResult } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(valueAfter(args, "--release-id") !== undefined
      ? { releaseId: valueAfter(args, "--release-id")! }
      : {}),
    ...(valueAfter(args, "--owner") !== undefined ? { ownerId: valueAfter(args, "--owner")! } : {}),
    ...(valueAfter(args, "--reviewer") !== undefined
      ? { reviewerId: valueAfter(args, "--reviewer")! }
      : {}),
    ...(valueAfter(args, "--review-notes") !== undefined
      ? { reviewNotes: valueAfter(args, "--review-notes")! }
      : {}),
    tags: valuesAfter(args, "--tag"),
    ...(metadata !== undefined ? { metadata } : {}),
  });

  printWorkflowCommunicationPolicyRecord({ storePath, record, json: hasFlag(args, "--json") });
  return 0;
}

async function workflowCommunicationPolicyPromoteFromOptimization(args: string[]): Promise<number> {
  const storePath = workflowCommunicationPolicyStorePath(args);
  const optimizationPath =
    valueAfter(args, "--workflow-optimization-result") ??
    valueAfter(args, "--optimization-result") ??
    firstPositionalArg(args, [
      "--store",
      "--policy-store",
      "--workflow-optimization-result",
      "--optimization-result",
      "--policy-id",
      "--workflow-id",
      "--status",
      "--release-id",
      "--owner",
      "--reviewer",
      "--review-notes",
      "--metadata-json",
      "--tag",
    ]);
  if (!optimizationPath) {
    throw new Error(
      "Usage: omega workflow communication-policy promote-from-optimization --workflow-optimization-result workflow.opt.json [--policy-id team-coordination]",
    );
  }
  const status = workflowCommunicationPolicyPromotionStatusFromArg(valueAfter(args, "--status"));
  const workflowOptimizationResult = workflowOptimizationResultFromJson(
    await readJsonFile(optimizationPath),
    optimizationPath,
  );
  const metadata = jsonObjectArg(args, "--metadata-json");
  const plan = planWorkflowCommunicationPolicyPromotion({
    workflowOptimizationResult,
    ...(valueAfter(args, "--policy-id") !== undefined
      ? { policyId: valueAfter(args, "--policy-id")! }
      : {}),
    ...(valueAfter(args, "--workflow-id") !== undefined
      ? { workflowId: valueAfter(args, "--workflow-id")! }
      : {}),
    ...(status !== undefined ? { status } : {}),
    ...(valueAfter(args, "--release-id") !== undefined
      ? { releaseId: valueAfter(args, "--release-id")! }
      : {}),
    ...(valueAfter(args, "--owner") !== undefined ? { ownerId: valueAfter(args, "--owner")! } : {}),
    ...(valueAfter(args, "--reviewer") !== undefined
      ? { reviewerId: valueAfter(args, "--reviewer")! }
      : {}),
    ...(valueAfter(args, "--review-notes") !== undefined
      ? { reviewNotes: valueAfter(args, "--review-notes")! }
      : {}),
    tags: valuesAfter(args, "--tag"),
    ...(metadata !== undefined ? { metadata } : {}),
  });
  if (!plan.ready || plan.createInput === undefined) {
    if (hasFlag(args, "--json")) {
      writeWorkflowDisplayJson({
        store: workflowApprovalJsonField(storePath),
        ready: false,
        reasons: plan.reasons,
        summary: plan.summary,
      });
    } else {
      writeWorkflowOutput(workflowOutputWriter("stdout"), {
        lines: [
          "Workflow communication policy promotion blocked:",
          ...plan.reasons.map((reason) => `- ${workflowApprovalDisplayText(reason)}`),
        ],
      });
    }
    return 1;
  }

  const record = await new FileWorkflowCommunicationPolicyStore(storePath).save(plan.createInput);
  printWorkflowCommunicationPolicyRecord({ storePath, record, json: hasFlag(args, "--json") });
  return 0;
}

async function workflowCommunicationPolicyEvolveProtocol(args: string[]): Promise<number> {
  const resultPaths = [
    ...valuesAfter(args, "--workflow-eval-result"),
    ...valuesAfter(args, "--eval-result"),
    ...positionalArgs(args, [
      "--workflow-eval-result",
      "--eval-result",
      "--base-profile",
      "--profile",
      "--workflow-optimization-plan",
      "--optimization-plan",
      "--workflow-optimization-result",
      "--optimization-result",
      "--protocol-id",
      "--policy-id",
      "--workflow-id",
      "--release-id",
      "--owner",
      "--reviewer",
      "--status",
      "--strictness",
      "--min-evidence-count",
      "--store",
      "--policy-store",
      "--communication-policy-store",
      "--metadata-json",
      "--spec",
      "--learning-agent",
      "--learning-artifact-plan-out",
      "--artifact-plan-out",
      "--learning-materialization-out",
      "--materialization-out",
      "--eval-store",
      "--regression-store",
      "--learning-review-store",
      "--review-store",
      "--author",
      "--out",
    ]),
  ];
  if (resultPaths.length === 0) {
    throw new Error(
      "Usage: omega workflow communication-policy evolve-protocol --workflow-eval-result workflow.eval.json --protocol-id team-protocol --reviewer id",
    );
  }

  const storePath = workflowCommunicationPolicyStorePath(args);
  const baseProfilePath = valueAfter(args, "--base-profile") ?? valueAfter(args, "--profile");
  const workflowOptimizationPlanPath =
    valueAfter(args, "--workflow-optimization-plan") ?? valueAfter(args, "--optimization-plan");
  const workflowOptimizationResultPath =
    valueAfter(args, "--workflow-optimization-result") ?? valueAfter(args, "--optimization-result");
  const workflowOptimizationPlan =
    workflowOptimizationPlanPath !== undefined
      ? await loadWorkflowOptimizationPlan(workflowOptimizationPlanPath)
      : undefined;
  const workflowOptimizationResult =
    workflowOptimizationResultPath !== undefined
      ? workflowOptimizationResultFromJson(
          await readJsonFile(workflowOptimizationResultPath),
          workflowOptimizationResultPath,
        )
      : undefined;
  const baseProfile =
    baseProfilePath !== undefined
      ? workflowCommunicationProfileFromJson(await readJsonFile(baseProfilePath), baseProfilePath)
      : (workflowOptimizationPlan?.communicationProfile ??
        workflowOptimizationResult?.communicationProfile);
  const strictness = workflowCommunicationOptimizationStrictnessFromArg(
    valueAfter(args, "--strictness"),
  );
  const status = workflowCommunicationPolicyPromotionStatusFromArg(valueAfter(args, "--status"));
  const metadata = jsonObjectArg(args, "--metadata-json");
  const plan = planWorkflowCommunicationProtocolEvolution({
    evalResults: await Promise.all(resultPaths.map(loadWorkflowEvalResultReference)),
    ...(baseProfile !== undefined ? { baseProfile } : {}),
    ...(strictness !== undefined ? { strictness } : {}),
    ...(valueAfter(args, "--protocol-id") !== undefined
      ? { protocolId: valueAfter(args, "--protocol-id")! }
      : {}),
    ...(valueAfter(args, "--policy-id") !== undefined
      ? { protocolId: valueAfter(args, "--policy-id")! }
      : {}),
    ...(valueAfter(args, "--workflow-id") !== undefined
      ? { workflowId: valueAfter(args, "--workflow-id")! }
      : {}),
    ...(valueAfter(args, "--release-id") !== undefined
      ? { releaseId: valueAfter(args, "--release-id")! }
      : {}),
    ...(valueAfter(args, "--owner") !== undefined ? { ownerId: valueAfter(args, "--owner")! } : {}),
    ...(valueAfter(args, "--reviewer") !== undefined
      ? { reviewerId: valueAfter(args, "--reviewer")! }
      : {}),
    ...(status !== undefined ? { policyStatus: status } : {}),
    ...(optionalInt(args, "--min-evidence-count") !== undefined
      ? { minEvidenceCount: optionalInt(args, "--min-evidence-count")! }
      : {}),
    requireGovernanceReview: !(
      hasFlag(args, "--allow-unreviewed") || hasFlag(args, "--no-governance-review")
    ),
    metadata: {
      ...(metadata ?? {}),
      source: "omega-cli",
      resultPaths,
      ...(baseProfilePath !== undefined ? { baseProfilePath } : {}),
      ...(workflowOptimizationPlanPath !== undefined ? { workflowOptimizationPlanPath } : {}),
      ...(workflowOptimizationResultPath !== undefined ? { workflowOptimizationResultPath } : {}),
      ...(workflowOptimizationPlan?.id !== undefined
        ? { workflowOptimizationPlanId: workflowOptimizationPlan.id }
        : {}),
      ...(workflowOptimizationResult?.id !== undefined
        ? { workflowOptimizationResultId: workflowOptimizationResult.id }
        : {}),
    },
  });

  const outPath = valueAfter(args, "--out");
  if (outPath !== undefined) {
    await writeJsonFile(outPath, plan);
  }

  const learning = await workflowCommunicationProtocolLearningArtifacts(args, plan);

  let record: WorkflowCommunicationPolicyRecord | undefined;
  if (hasFlag(args, "--record")) {
    if (!plan.ready || plan.materialization?.createInput === undefined) {
      printWorkflowCommunicationProtocolEvolutionPlan({
        storePath,
        resultPaths,
        plan,
        ...(learning !== undefined ? { learning } : {}),
        ...(outPath !== undefined ? { outPath } : {}),
        json: hasFlag(args, "--json"),
      });
      return 1;
    }
    record = await new FileWorkflowCommunicationPolicyStore(storePath).save(
      plan.materialization.createInput,
    );
  }

  printWorkflowCommunicationProtocolEvolutionPlan({
    storePath,
    resultPaths,
    plan,
    ...(record !== undefined ? { record } : {}),
    ...(learning !== undefined ? { learning } : {}),
    ...(outPath !== undefined ? { outPath } : {}),
    json: hasFlag(args, "--json"),
  });
  return 0;
}

interface WorkflowCommunicationProtocolLearningArtifacts {
  readonly plan: LearningArtifactPlan;
  readonly materialization?: LearningArtifactMaterialization;
  readonly reviews?: readonly LearningArtifactReviewRecord[];
  readonly artifactPlanOut?: string;
  readonly materializationOut?: string;
  readonly reviewStore?: string;
}

async function workflowCommunicationProtocolLearningArtifacts(
  args: string[],
  plan: WorkflowCommunicationProtocolEvolutionPlan,
): Promise<WorkflowCommunicationProtocolLearningArtifacts | undefined> {
  const artifactPlanOut =
    valueAfter(args, "--learning-artifact-plan-out") ?? valueAfter(args, "--artifact-plan-out");
  const materializationOut =
    valueAfter(args, "--learning-materialization-out") ?? valueAfter(args, "--materialization-out");
  const materialize =
    hasFlag(args, "--materialize-learning") ||
    hasFlag(args, "--queue-learning-reviews") ||
    hasFlag(args, "--queue-reviews") ||
    materializationOut !== undefined;
  const queueReviews =
    hasFlag(args, "--queue-learning-reviews") || hasFlag(args, "--queue-reviews");
  const shouldPlan = artifactPlanOut !== undefined || materialize || queueReviews;
  if (!shouldPlan) {
    return undefined;
  }

  const specPath = valueAfter(args, "--spec") ?? valueAfter(args, "--learning-agent");
  if (specPath === undefined) {
    throw new Error("Protocol learning artifacts require --spec omega.agent.json.");
  }

  const agent = parseAgentSpec(await readJsonFile(specPath));
  const ownerId = valueAfter(args, "--owner");
  const releaseId = valueAfter(args, "--release-id");
  const reviewerId = valueAfter(args, "--reviewer");
  const artifactPlan = createLearningArtifactPlanFromWorkflowCommunicationProtocolEvolution(
    agent,
    plan,
    {
      ...(valueAfter(args, "--workflow-id") !== undefined
        ? { workflowId: valueAfter(args, "--workflow-id")! }
        : {}),
      ...(releaseId !== undefined ? { releaseId } : {}),
      ...(ownerId !== undefined ? { ownerId } : {}),
      metadata: {
        source: "omega-cli",
        protocolEvolutionId: plan.id,
      },
    },
  );
  if (artifactPlanOut !== undefined) {
    await writeJsonFile(artifactPlanOut, learningArtifactPlanToJson(artifactPlan));
  }

  if (!materialize && !queueReviews) {
    return { plan: artifactPlan, ...(artifactPlanOut !== undefined ? { artifactPlanOut } : {}) };
  }

  const evalStorePath = valueAfter(args, "--eval-store") ?? ".omega/evals.json";
  const regressionStorePath =
    valueAfter(args, "--regression-store") ?? ".omega/regression-packs.json";
  const materialization = await withEvalRegistry(evalStorePath, async (evalRegistry) =>
    materializeLearningArtifactPlan(artifactPlan, {
      evalRegistry,
      regressionPackStore: new FileRegressionPackStore(regressionStorePath),
      ...(ownerId !== undefined ? { ownerId } : {}),
      ...(releaseId !== undefined ? { releaseId } : {}),
      ...(valueAfter(args, "--author") !== undefined
        ? { authorId: valueAfter(args, "--author")! }
        : {}),
      ...(reviewerId !== undefined ? { reviewerId } : {}),
      ...(hasFlag(args, "--force-new-version") ? { forceNewVersion: true } : {}),
      ...(hasFlag(args, "--save-without-review") ? { saveWithoutReview: true } : {}),
      metadata: {
        source: "omega-cli",
        protocolEvolutionId: plan.id,
      },
    }),
  );
  if (materializationOut !== undefined) {
    await writeJsonFile(materializationOut, learningArtifactMaterializationToJson(materialization));
  }

  if (!queueReviews) {
    return {
      plan: artifactPlan,
      materialization,
      ...(artifactPlanOut !== undefined ? { artifactPlanOut } : {}),
      ...(materializationOut !== undefined ? { materializationOut } : {}),
    };
  }

  const reviewStore =
    valueAfter(args, "--learning-review-store") ??
    valueAfter(args, "--review-store") ??
    ".omega/learning-reviews.json";
  const reviews = await queueLearningArtifactReviews(
    materialization,
    new FileLearningArtifactReviewStore(reviewStore),
    {
      ...(ownerId !== undefined ? { ownerId } : {}),
      metadata: {
        source: "omega-cli",
        protocolEvolutionId: plan.id,
      },
    },
  );
  return {
    plan: artifactPlan,
    materialization,
    reviews,
    reviewStore,
    ...(artifactPlanOut !== undefined ? { artifactPlanOut } : {}),
    ...(materializationOut !== undefined ? { materializationOut } : {}),
  };
}

async function workflowCommunicationPolicyList(args: string[]): Promise<number> {
  const storePath = workflowCommunicationPolicyStorePath(args);
  const status = workflowCommunicationPolicyStatusFromArg(valueAfter(args, "--status"));
  const limit = optionalInt(args, "--limit");
  const records = await new FileWorkflowCommunicationPolicyStore(storePath).list({
    ...(valueAfter(args, "--policy-id") !== undefined
      ? { policyId: valueAfter(args, "--policy-id")! }
      : {}),
    ...(valueAfter(args, "--workflow-id") !== undefined
      ? { workflowId: valueAfter(args, "--workflow-id")! }
      : {}),
    ...(valueAfter(args, "--profile-id") !== undefined
      ? { profileId: valueAfter(args, "--profile-id")! }
      : {}),
    ...(status !== undefined ? { status } : {}),
    tags: valuesAfter(args, "--tag"),
    ...(limit !== undefined ? { limit } : {}),
  });
  printWorkflowCommunicationPolicyList({ storePath, records, json: hasFlag(args, "--json") });
  return 0;
}

async function workflowCommunicationPolicyGet(args: string[]): Promise<number> {
  const storePath = workflowCommunicationPolicyStorePath(args);
  const id =
    valueAfter(args, "--id") ?? firstPositionalArg(args, ["--store", "--policy-store", "--id"]);
  if (!id) {
    throw new Error(
      "Usage: omega workflow communication-policy get <policyRecordId> [--store .omega/workflow-communication-policies.json]",
    );
  }
  const record = await new FileWorkflowCommunicationPolicyStore(storePath).get(id);
  if (record === undefined) {
    throw new Error(
      `Workflow communication policy not found: ${workflowApprovalDisplayText(String(id))}`,
    );
  }
  printWorkflowCommunicationPolicyRecord({ storePath, record, json: hasFlag(args, "--json") });
  return 0;
}

async function workflowCommunicationPolicyReview(command: string, args: string[]): Promise<number> {
  const storePath = workflowCommunicationPolicyStorePath(args);
  const id =
    valueAfter(args, "--id") ??
    firstPositionalArg(args, [
      "--store",
      "--policy-store",
      "--id",
      "--status",
      "--reviewer",
      "--review-notes",
      "--release-id",
      "--metadata-json",
    ]);
  if (!id) {
    throw new Error(
      `Usage: omega workflow communication-policy ${workflowApprovalDisplayText(String(command))} <policyRecordId> [--store .omega/workflow-communication-policies.json]`,
    );
  }
  const status =
    command === "promote"
      ? "promoted"
      : command === "accept"
        ? "accepted"
        : command === "retire"
          ? "retired"
          : workflowCommunicationPolicyStatusFromArg(valueAfter(args, "--status"));
  if (status === undefined) {
    throw new Error(
      "Usage: omega workflow communication-policy review <policyRecordId> --status candidate|accepted|promoted|retired",
    );
  }
  const metadata = jsonObjectArg(args, "--metadata-json");
  const record = await new FileWorkflowCommunicationPolicyStore(storePath).review(id, {
    status,
    ...(valueAfter(args, "--reviewer") !== undefined
      ? { reviewerId: valueAfter(args, "--reviewer")! }
      : {}),
    ...(valueAfter(args, "--review-notes") !== undefined
      ? { reviewNotes: valueAfter(args, "--review-notes")! }
      : {}),
    ...(valueAfter(args, "--release-id") !== undefined
      ? { releaseId: valueAfter(args, "--release-id")! }
      : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  });
  printWorkflowCommunicationPolicyRecord({ storePath, record, json: hasFlag(args, "--json") });
  return 0;
}

export async function delegatedWork(args: string[]): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help") {
    printDelegatedWorkHelp();
    return 0;
  }
  if (command === "save" || command === "record") {
    return delegatedWorkSaveCommand(commandArgs, delegatedWorkArtifactCommandDeps());
  }
  if (command === "lease-transition" || command === "worktree-lease-transition") {
    return delegatedWorkLeaseTransitionCommand(
      commandArgs,
      delegatedWorkLeaseTransitionCommandDeps(),
    );
  }
  if (
    command === "lease-release" ||
    command === "worktree-lease-release" ||
    command === "release-lease"
  ) {
    return delegatedWorkLeaseTransitionCommand(
      commandArgs,
      delegatedWorkLeaseTransitionCommandDeps(),
      "released",
    );
  }
  if (
    command === "lease-expire" ||
    command === "worktree-lease-expire" ||
    command === "expire-lease"
  ) {
    return delegatedWorkLeaseTransitionCommand(
      commandArgs,
      delegatedWorkLeaseTransitionCommandDeps(),
      "expired",
    );
  }
  if (command === "lease-conflict" || command === "worktree-lease-conflict") {
    return delegatedWorkLeaseTransitionCommand(
      commandArgs,
      delegatedWorkLeaseTransitionCommandDeps(),
      "conflict",
    );
  }
  if (command === "run" || command === "worker-run") {
    return delegatedWorkRunCommand(commandArgs, delegatedWorkRunCommandDeps());
  }
  if (command === "patch-capture" || command === "capture-patch" || command === "patch") {
    return delegatedWorkPatchCaptureCommand(commandArgs);
  }
  if (
    command === "patch-compare" ||
    command === "compare-patches" ||
    command === "patch-comparison"
  ) {
    return delegatedWorkPatchCompareCommand(commandArgs);
  }
  if (command === "patch-policy-eval" || command === "patch-risk" || command === "patch-policy") {
    return delegatedWorkPatchPolicyEvalCommand(commandArgs);
  }
  if (
    command === "patch-release-gate" ||
    command === "patch-gate" ||
    command === "code-worker-patch-release-gate"
  ) {
    return delegatedWorkPatchReleaseGateCommand(commandArgs, delegatedWorkReceiptCommandDeps());
  }
  if (
    command === "adapter-save" ||
    command === "save-adapter" ||
    command === "worker-adapter-save"
  ) {
    return delegatedWorkAdapterSaveCommand(commandArgs);
  }
  if (
    command === "adapter-list" ||
    command === "list-adapters" ||
    command === "worker-adapter-list"
  ) {
    return delegatedWorkAdapterListCommand(commandArgs);
  }
  if (command === "adapter-get" || command === "get-adapter" || command === "worker-adapter-get") {
    return delegatedWorkAdapterGetCommand(commandArgs);
  }
  if (command === "adapter-run" || command === "run-adapter" || command === "worker-adapter-run") {
    return delegatedWorkAdapterRunCommand(commandArgs, delegatedWorkAdapterRunCommandDeps());
  }
  if (
    command === "code-worker-admit" ||
    command === "code-worker-kit" ||
    command === "admit-code-worker"
  ) {
    return delegatedWorkCodeWorkerAdmit(commandArgs);
  }
  if (
    command === "interactive-session-save" ||
    command === "worker-session-save" ||
    command === "worker-session" ||
    command === "interactive-worker-session"
  ) {
    return delegatedWorkInteractiveWorkerSessionSave(commandArgs);
  }
  if (
    command === "interactive-session-eval" ||
    command === "worker-session-eval" ||
    command === "interactive-worker-session-eval"
  ) {
    return delegatedWorkInteractiveWorkerSessionEval(commandArgs);
  }
  if (
    command === "interactive-session-optimize" ||
    command === "worker-session-optimize" ||
    command === "responder-policy-optimize"
  ) {
    return delegatedWorkInteractiveWorkerResponderPolicyOptimize(commandArgs);
  }
  if (
    command === "interactive-session-send" ||
    command === "worker-session-send" ||
    command === "interactive-worker-session-send"
  ) {
    return delegatedWorkInteractiveWorkerSessionSend(commandArgs);
  }
  if (command === "dispatch-plan" || command === "dispatch" || command === "mission-dispatch") {
    return delegatedWorkDispatchPlan(commandArgs);
  }
  if (command === "dispatch-run" || command === "mission-run" || command === "run-dispatch") {
    return delegatedWorkDispatchRun(commandArgs);
  }
  if (
    command === "dispatch-run-eval" ||
    command === "eval-dispatch-run" ||
    command === "dispatch-eval"
  ) {
    return delegatedWorkDispatchRunEvalCommand(commandArgs, delegatedWorkEvalCommandDeps());
  }
  if (
    command === "worker-pool-eval" ||
    command === "supervisor-pool-eval" ||
    command === "pool-eval"
  ) {
    return delegatedWorkWorkerPoolEvalCommand(commandArgs, delegatedWorkEvalCommandDeps());
  }
  if (
    command === "worker-pool-eval-compare" ||
    command === "compare-worker-pool-eval" ||
    command === "supervisor-pool-eval-compare" ||
    command === "pool-eval-compare"
  ) {
    return delegatedWorkWorkerPoolEvalCompareCommand(commandArgs, delegatedWorkEvalCommandDeps());
  }
  if (command === "dispatch-run-optimize" || command === "optimize-dispatch-run") {
    return delegatedWorkTeamOptimizeCommand(
      commandArgs,
      "dispatch",
      delegatedWorkOptimizationCommandDeps(),
    );
  }
  if (
    command === "worker-pool-optimize" ||
    command === "optimize-worker-pool" ||
    command === "supervisor-pool-optimize"
  ) {
    return delegatedWorkTeamOptimizeCommand(
      commandArgs,
      "worker_pool",
      delegatedWorkOptimizationCommandDeps(),
    );
  }
  if (command === "team-optimize") {
    return delegatedWorkTeamOptimizeCommand(
      commandArgs,
      "mixed",
      delegatedWorkOptimizationCommandDeps(),
    );
  }
  if (
    command === "team-optimization-memory" ||
    command === "dispatch-run-optimize-memory" ||
    command === "optimize-memory"
  ) {
    return delegatedWorkTeamOptimizationMemory(commandArgs);
  }
  if (
    command === "responder-policy-optimization-memory" ||
    command === "interactive-session-optimize-memory" ||
    command === "interactive-session-optimization-memory"
  ) {
    return delegatedWorkResponderPolicyOptimizationMemory(commandArgs);
  }
  if (
    command === "runtime-mesh-plan" ||
    command === "capability-runtime-mesh-plan" ||
    command === "runtime-mesh"
  ) {
    return delegatedWorkRuntimeMeshPlan(commandArgs);
  }
  if (
    command === "runtime-mesh-open" ||
    command === "capability-runtime-mesh-open" ||
    command === "open-runtime-mesh"
  ) {
    return delegatedWorkRuntimeMeshOpen(commandArgs);
  }
  if (command === "mailbox-run" || command === "mailbox-worker" || command === "worker-loop") {
    return delegatedWorkMailboxRun(commandArgs);
  }
  if (
    command === "worker-pool" ||
    command === "worker-pool-run" ||
    command === "supervisor-pool" ||
    command === "supervisor-run"
  ) {
    return delegatedWorkWorkerPoolRun(commandArgs);
  }
  if (command === "review" || command === "code-review") {
    return delegatedWorkReviewCommand(commandArgs, delegatedWorkReceiptCommandDeps());
  }
  if (command === "merge" || command === "reconcile") {
    return delegatedWorkMergeCommand(commandArgs, delegatedWorkReceiptCommandDeps());
  }
  if (command === "rest" || command === "consolidate" || command === "consolidation") {
    return delegatedWorkRestCommand(commandArgs, delegatedWorkReceiptCommandDeps());
  }
  if (command === "from-subagent" || command === "subagent-session") {
    return delegatedWorkFromSubagentCommand(commandArgs, delegatedWorkReceiptCommandDeps());
  }
  if (command === "list") {
    return delegatedWorkListCommand(commandArgs);
  }
  if (command === "get") {
    return delegatedWorkGetCommand(commandArgs, delegatedWorkArtifactCommandDeps());
  }
  throw new Error(`Unknown delegated-work command: ${command}`);
}

function delegatedWorkEvalCommandDeps(): DelegatedWorkEvalCommandDeps {
  return {
    normalizeServerUrl,
    serverAuthFromArgs,
    postServerJson,
    remoteDelegatedWorkArtifactRecordFromResponse,
    writeJson,
    printDelegatedWorkRecord,
    printDelegatedWorkRemoteRecord,
  };
}

function delegatedWorkOptimizationCommandDeps(): DelegatedWorkOptimizationCommandDeps {
  return {
    normalizeServerUrl,
    serverAuthFromArgs,
    postServerJson,
    remoteDelegatedWorkArtifactRecordFromResponse,
    printDelegatedWorkRecord,
    printDelegatedWorkRemoteRecord,
    dispatchPolicyFromEvalRecords: delegatedWorkDispatchPolicyFromEvalRecords,
    supervisorPoolPolicyFromEvalRecords: delegatedWorkSupervisorPoolPolicyFromEvalRecords,
  };
}

function delegatedWorkArtifactCommandDeps(): DelegatedWorkArtifactCommandDeps {
  return {
    printDelegatedWorkRecord,
  };
}

function delegatedWorkLeaseTransitionCommandDeps(): DelegatedWorkLeaseTransitionCommandDeps {
  return {
    printDelegatedWorkRecord,
    normalizeServerUrl,
    serverAuthFromArgs,
    getRemoteDelegatedWorkArtifactRecord,
    listRemoteDelegatedWorkArtifactRecords,
    saveRemoteDelegatedWorkArtifactRecord,
    printDelegatedWorkRemoteRecord,
  };
}

function delegatedWorkAdapterRunCommandDeps(): DelegatedWorkAdapterRunCommandDeps {
  return {
    printDelegatedWorkRecord,
  };
}

function delegatedWorkReceiptCommandDeps(): DelegatedWorkReceiptCommandDeps {
  return {
    normalizeServerUrl,
    serverAuthFromArgs,
    postServerJson,
    getRemoteDelegatedWorkArtifactRecord,
    saveRemoteDelegatedWorkArtifactRecord,
    remoteDelegatedWorkArtifactRecordFromResponse,
    printDelegatedWorkRecord,
    printDelegatedWorkRemoteRecord,
  };
}

function delegatedWorkRunCommandDeps(): DelegatedWorkRunCommandDeps {
  return {
    printDelegatedWorkRecord,
  };
}

function delegatedWorkMailboxRunCommandDeps(): DelegatedWorkMailboxRunCommandDeps {
  return {
    mailboxRunValueFlags: DELEGATED_WORK_MAILBOX_RUN_VALUE_FLAGS,
    valueAfter,
    valuesAfter,
    optionalInt,
    hasFlag,
    jsonObjectArg,
    cleanCliJson,
    uniqueCliStrings,
    sanitizeCliId,
    writeJson,
    delegatedWorkStorePath,
    delegatedWorkMailboxStorePath,
    delegatedWorkMailboxLoopConfig,
    delegatedWorkMailboxWorkerFromArgs,
    delegatedWorkMailboxRecordId,
    delegatedWorkMailboxInteractiveTurnDeliveryInput,
    delegatedWorkMailboxMaybeAnswerWorkerQuestion,
    delegatedWorkMailboxMaybeStreamHostedWorkerControlAnswer,
    delegatedWorkMailboxMaybePollHostedWorkerControlAnswer,
    delegatedWorkMailboxShouldEmitInteractiveTurns,
    delegatedWorkMailboxShouldParseWorkerEvents,
    delegatedWorkMailboxLoweringOptions,
    delegatedWorkSubagentSessionSummary,
    normalizeServerUrl,
    serverAuthFromArgs,
    getRemoteAgentMailboxSession,
    claimRemoteAgentMailboxDelivery,
    appendRemoteAgentMailboxDelivery,
    acknowledgeRemoteAgentMailboxDelivery,
    saveRemoteDelegatedWorkArtifactRecord,
  };
}

function delegatedWorkCodeWorkerAdmitCommandDeps(): DelegatedWorkCodeWorkerAdmitCommandDeps {
  return {
    codeWorkerAdmitValueFlags: DELEGATED_WORK_CODE_WORKER_ADMIT_VALUE_FLAGS,
    valueAfter,
    valuesAfter,
    firstPositionalArg,
    hasFlag,
    optionalFloat,
    cleanCliJson,
    uniqueCliStrings,
    sanitizeCliId,
    writeJson,
    writeJsonFile,
    subagentTaskFromArgs,
    delegatedWorkerAdapterStorePath,
    delegatedWorkStorePath,
    delegatedWorkMailboxStorePath,
    delegatedWorkCodeWorkerManifestFromArgs,
    delegatedWorkMailboxRun,
  };
}

async function delegatedWorkCodeWorkerAdmit(args: string[]): Promise<number> {
  return delegatedWorkCodeWorkerAdmitCommand(args, delegatedWorkCodeWorkerAdmitCommandDeps());
}

function delegatedWorkInteractiveSessionCommandDeps(): DelegatedWorkInteractiveSessionCommandDeps {
  return {
    interactiveSessionValueFlags: DELEGATED_WORK_INTERACTIVE_SESSION_VALUE_FLAGS,
    interactiveSessionEvalValueFlags: DELEGATED_WORK_INTERACTIVE_SESSION_EVAL_VALUE_FLAGS,
    interactiveSessionOptimizeValueFlags: DELEGATED_WORK_INTERACTIVE_SESSION_OPTIMIZE_VALUE_FLAGS,
    interactiveSessionSendValueFlags: DELEGATED_WORK_INTERACTIVE_SESSION_SEND_VALUE_FLAGS,
    valueAfter,
    valuesAfter,
    firstPositionalArg,
    positionalArgs,
    optionalInt,
    optionalFloat,
    hasFlag,
    jsonObjectArg,
    cleanCliJson,
    uniqueCliStrings,
    writeJson,
    delegatedWorkStorePath,
    delegatedWorkMailboxStorePath,
    normalizeServerUrl,
    serverAuthFromArgs,
    getRemoteAgentMailboxSnapshot,
    getRemoteAgentMailboxSession,
    appendRemoteAgentMailboxDelivery,
    getRemoteDelegatedWorkArtifactRecord,
    listRemoteDelegatedWorkArtifactRecords,
    saveRemoteDelegatedWorkArtifactRecord,
    printDelegatedWorkRecord,
    printDelegatedWorkRemoteRecord,
  };
}

async function delegatedWorkInteractiveWorkerSessionSave(args: string[]): Promise<number> {
  return delegatedWorkInteractiveWorkerSessionSaveCommand(
    args,
    delegatedWorkInteractiveSessionCommandDeps(),
  );
}

async function delegatedWorkInteractiveWorkerSessionEval(args: string[]): Promise<number> {
  return delegatedWorkInteractiveWorkerSessionEvalCommand(
    args,
    delegatedWorkInteractiveSessionCommandDeps(),
  );
}

async function delegatedWorkInteractiveWorkerResponderPolicyOptimize(
  args: string[],
): Promise<number> {
  return delegatedWorkInteractiveWorkerResponderPolicyOptimizeCommand(
    args,
    delegatedWorkInteractiveSessionCommandDeps(),
  );
}

async function delegatedWorkInteractiveWorkerSessionSend(args: string[]): Promise<number> {
  return delegatedWorkInteractiveWorkerSessionSendCommand(
    args,
    delegatedWorkInteractiveSessionCommandDeps(),
  );
}

function delegatedWorkDispatchCommandDeps(): DelegatedWorkDispatchCommandDeps {
  return {
    dispatchPlanValueFlags: DELEGATED_WORK_DISPATCH_PLAN_VALUE_FLAGS,
    dispatchRunValueFlags: DELEGATED_WORK_DISPATCH_RUN_VALUE_FLAGS,
    valueAfter,
    valuesAfter,
    firstPositionalArg,
    hasFlag,
    cleanCliJson,
    uniqueCliStrings,
    sanitizeCliId,
    writeJson,
    readJsonFile,
    isJsonObject,
    delegatedWorkDispatchString,
    delegatedWorkStorePath,
    delegatedWorkMailboxStorePath,
    delegatedWorkDispatchRunLearnedPolicyFromArgs,
    delegatedWorkWorkerAdapterRoutesFromArgs,
    delegatedWorkMailboxDeliveryInputWorkerId,
    delegatedWorkWorkerRuntimeAdmissionRouteResolution,
    delegatedWorkAssertCompatibleWorkerAdapterRoutes,
    delegatedWorkMergeWorkerAdapterRoutes,
    delegatedWorkMergeWorkerRouteMetadata,
    delegatedWorkLearnedDispatchPolicyApplication,
    delegatedWorkDispatchPlanApplyWorkerAdapterRoutes,
    delegatedWorkDispatchPlanMailboxInputsWithRecord,
    normalizeServerUrl,
    serverAuthFromArgs,
    saveRemoteDelegatedWorkArtifactRecord,
    listRemoteDelegatedWorkArtifactRecords,
    ensureRemoteAgentMailboxSession,
    appendRemoteAgentMailboxDelivery,
    printDelegatedWorkDispatchPlanResult,
    delegatedWorkArgsUseNativeCodeWorker,
    delegatedWorkWorkerRuntimeAdmissionSummariesFromDeliveries,
    delegatedWorkWorkerRuntimeAdmissionMetadataByWorker,
    delegatedWorkDispatchRunWorkerAdapterId,
    delegatedWorkDispatchRunMailboxArgs,
    delegatedWorkDispatchRunWorkerConcurrency,
    executeDelegatedWorkLaneJob,
  };
}

async function delegatedWorkDispatchPlan(args: string[]): Promise<number> {
  return delegatedWorkDispatchPlanCommand(args, delegatedWorkDispatchCommandDeps());
}

async function delegatedWorkDispatchRun(args: string[]): Promise<number> {
  return delegatedWorkDispatchRunCommand(args, delegatedWorkDispatchCommandDeps());
}

async function delegatedWorkTeamOptimizationMemory(args: string[]): Promise<number> {
  const remoteServerUrl = valueAfter(args, "--server") ?? valueAfter(args, "--server-url");
  if (remoteServerUrl !== undefined) {
    return delegatedWorkTeamOptimizationMemoryRemote(args, remoteServerUrl);
  }
  const storePath = delegatedWorkStorePath(args);
  const memoryStorePath = valueAfter(args, "--memory-store") ?? ".omega/memory.json";
  const recordId =
    valueAfter(args, "--profile-record-id") ??
    valueAfter(args, "--optimization-record-id") ??
    valueAfter(args, "--record-id") ??
    valueAfter(args, "--id") ??
    firstPositionalArg(args, DELEGATED_WORK_TEAM_OPTIMIZATION_MEMORY_VALUE_FLAGS);
  if (recordId === undefined) {
    throw new Error(
      "Usage: omega delegated-work team-optimization-memory <profileRecordId> [--store .omega/delegated-work.json|--server http://127.0.0.1:8787] [--memory-store .omega/memory.json] [--promotion-compare worker-pool.eval.compare.json] [--json]",
    );
  }
  const profileRecord = await withDelegatedWorkArtifactStore(storePath, (store) =>
    store.get(recordId),
  );
  if (profileRecord === undefined) {
    throw new Error(`Delegated-work team optimization record not found: ${recordId}`);
  }
  if (!isOmegaDelegatedWorkTeamOptimizationProfile(profileRecord.artifact)) {
    throw new Error(
      `Delegated-work record is ${profileRecord.kind}, expected team_optimization_profile: ${recordId}`,
    );
  }
  const promotionComparisonMetadata =
    await delegatedWorkTeamOptimizationPromotionComparisonMetadata(args);
  const memory = new FileMemoryStore(memoryStorePath);
  const result = await materializeDelegatedWorkTeamOptimizationMemoryRecord(
    memory,
    profileRecord.artifact,
    delegatedWorkTeamOptimizationMemoryOptionsFromArgs(args, promotionComparisonMetadata),
  );
  printDelegatedWorkTeamOptimizationMemoryMaterialization({
    storePath,
    memoryStorePath,
    profileRecord,
    record: result.record,
    created: result.created,
    legacyActiveRecord: result.legacyActiveRecord,
    json: hasFlag(args, "--json"),
  });
  // --check is for automation that wants active, recallable memory: a quarantined write is a
  // refusal to promote, and so is finding the old active record still in place. (GATE-RW-212)
  return hasFlag(args, "--check") &&
    (isQuarantinedMemoryRecord(result.record) || result.legacyActiveRecord)
    ? 1
    : 0;
}

async function delegatedWorkTeamOptimizationMemoryRemote(
  args: string[],
  serverUrlInput: string,
): Promise<number> {
  const serverUrl = normalizeServerUrl(serverUrlInput);
  const auth = serverAuthFromArgs(args);
  const recordId =
    valueAfter(args, "--profile-record-id") ??
    valueAfter(args, "--optimization-record-id") ??
    valueAfter(args, "--record-id") ??
    valueAfter(args, "--id") ??
    firstPositionalArg(args, DELEGATED_WORK_TEAM_OPTIMIZATION_MEMORY_VALUE_FLAGS);
  if (recordId === undefined) {
    throw new Error(
      "Usage: omega delegated-work team-optimization-memory <profileRecordId> --server http://127.0.0.1:8787 [--promotion-compare worker-pool.eval.compare.json] [--json]",
    );
  }
  const promotionComparisonMetadata =
    await delegatedWorkTeamOptimizationPromotionComparisonMetadata(args);
  const response = await postServerJson(
    serverUrl,
    `/delegated-work-artifacts/${encodeURIComponent(recordId)}/memory`,
    cleanCliJson({
      scope: valueAfter(args, "--scope") ?? valueAfter(args, "--memory-scope"),
      ownerId: valueAfter(args, "--owner-id") ?? valueAfter(args, "--user-id"),
      workspaceId: valueAfter(args, "--workspace-id"),
      agentId: valueAfter(args, "--agent-id"),
      sessionId: valueAfter(args, "--session-id"),
      tags: valuesAfter(args, "--tag"),
      metadata: delegatedWorkTeamOptimizationMemoryMetadataFromArgs(
        args,
        promotionComparisonMetadata,
      ),
    }),
    auth,
  );
  if (hasFlag(args, "--json")) {
    writeJson({ serverUrl, ...response });
  } else {
    const record = readJsonObjectField(response, "record");
    process.stdout.write(
      [
        `Delegated-work team optimization memory: ${String(record.id ?? "")}`,
        `Created: ${response.created === true ? "yes" : "no"}`,
        `Profile record: ${recordId}`,
        `Server: ${serverUrl}`,
      ].join("\n") + "\n",
    );
  }
  return 0;
}

async function delegatedWorkResponderPolicyOptimizationMemory(args: string[]): Promise<number> {
  const remoteServerUrl = valueAfter(args, "--server") ?? valueAfter(args, "--server-url");
  if (remoteServerUrl !== undefined) {
    return delegatedWorkResponderPolicyOptimizationMemoryRemote(args, remoteServerUrl);
  }
  const storePath = delegatedWorkStorePath(args);
  const memoryStorePath = valueAfter(args, "--memory-store") ?? ".omega/memory.json";
  const recordId =
    valueAfter(args, "--profile-record-id") ??
    valueAfter(args, "--optimization-record-id") ??
    valueAfter(args, "--record-id") ??
    valueAfter(args, "--id") ??
    firstPositionalArg(args, DELEGATED_WORK_RESPONDER_POLICY_OPTIMIZATION_MEMORY_VALUE_FLAGS);
  if (recordId === undefined) {
    throw new Error(
      "Usage: omega delegated-work responder-policy-optimization-memory <profileRecordId> [--store .omega/delegated-work.json|--server http://127.0.0.1:8787] [--memory-store .omega/memory.json] [--json]",
    );
  }
  const profileRecord = await withDelegatedWorkArtifactStore(storePath, (store) =>
    store.get(recordId),
  );
  if (profileRecord === undefined) {
    throw new Error(
      `Interactive worker responder-policy optimization record not found: ${recordId}`,
    );
  }
  if (!isOmegaInteractiveWorkerResponderPolicyOptimizationProfile(profileRecord.artifact)) {
    throw new Error(
      `Delegated-work record is ${profileRecord.kind}, expected responder_policy_optimization_profile: ${recordId}`,
    );
  }
  const memory = new FileMemoryStore(memoryStorePath);
  const result = await materializeInteractiveWorkerResponderPolicyOptimizationMemoryRecord(
    memory,
    profileRecord.artifact,
    delegatedWorkResponderPolicyOptimizationMemoryOptionsFromArgs(args),
  );
  printDelegatedWorkResponderPolicyOptimizationMemoryMaterialization({
    storePath,
    memoryStorePath,
    profileRecord,
    record: result.record,
    created: result.created,
    json: hasFlag(args, "--json"),
  });
  // --check is for automation that wants active, recallable memory: a quarantined
  // write is a refusal to promote, so it must not read as success.
  return hasFlag(args, "--check") && isQuarantinedMemoryRecord(result.record) ? 1 : 0;
}

async function delegatedWorkResponderPolicyOptimizationMemoryRemote(
  args: string[],
  serverUrlInput: string,
): Promise<number> {
  const serverUrl = normalizeServerUrl(serverUrlInput);
  const auth = serverAuthFromArgs(args);
  const recordId =
    valueAfter(args, "--profile-record-id") ??
    valueAfter(args, "--optimization-record-id") ??
    valueAfter(args, "--record-id") ??
    valueAfter(args, "--id") ??
    firstPositionalArg(args, DELEGATED_WORK_RESPONDER_POLICY_OPTIMIZATION_MEMORY_VALUE_FLAGS);
  if (recordId === undefined) {
    throw new Error(
      "Usage: omega delegated-work responder-policy-optimization-memory <profileRecordId> --server http://127.0.0.1:8787 [--json]",
    );
  }
  const response = await postServerJson(
    serverUrl,
    `/delegated-work-artifacts/${encodeURIComponent(recordId)}/memory`,
    cleanCliJson({
      scope: valueAfter(args, "--scope") ?? valueAfter(args, "--memory-scope"),
      ownerId: valueAfter(args, "--owner-id") ?? valueAfter(args, "--user-id"),
      workspaceId: valueAfter(args, "--workspace-id"),
      agentId: valueAfter(args, "--agent-id"),
      sessionId: valueAfter(args, "--session-id"),
      tags: valuesAfter(args, "--tag"),
      metadata: jsonObjectArg(args, "--metadata-json"),
    }),
    auth,
  );
  if (hasFlag(args, "--json")) {
    writeJson({ serverUrl, ...response });
  } else {
    const record = readJsonObjectField(response, "record");
    process.stdout.write(
      [
        `Interactive worker responder-policy optimization memory: ${String(record.id ?? "")}`,
        `Created: ${response.created === true ? "yes" : "no"}`,
        `Profile record: ${recordId}`,
        `Server: ${serverUrl}`,
      ].join("\n") + "\n",
    );
  }
  return 0;
}

function delegatedWorkRuntimeMeshCommandDeps(): DelegatedWorkRuntimeMeshCommandDeps {
  return {
    runtimeMeshPlanValueFlags: DELEGATED_WORK_RUNTIME_MESH_PLAN_VALUE_FLAGS,
    runtimeMeshOpenValueFlags: DELEGATED_WORK_RUNTIME_MESH_OPEN_VALUE_FLAGS,
    valueAfter,
    valuesAfter,
    firstPositionalArg,
    optionalInt,
    hasFlag,
    jsonObjectArg,
    cleanCliJson,
    uniqueCliStrings,
    sanitizeCliId,
    writeJson,
    delegatedWorkStorePath,
    delegatedWorkMailboxStorePath,
    normalizeServerUrl,
    serverAuthFromArgs,
    delegatedWorkWorkerRuntimeAdmissionRouteResolution,
    delegatedWorkDispatchString,
    delegatedWorkDispatchStringList,
    saveRemoteDelegatedWorkArtifactRecord,
    getRemoteDelegatedWorkArtifactRecord,
    ensureRemoteAgentMailboxSession,
    appendRemoteAgentMailboxDelivery,
  };
}

async function delegatedWorkRuntimeMeshPlan(args: string[]): Promise<number> {
  return delegatedWorkRuntimeMeshPlanCommand(args, delegatedWorkRuntimeMeshCommandDeps());
}

async function delegatedWorkRuntimeMeshOpen(args: string[]): Promise<number> {
  return delegatedWorkRuntimeMeshOpenCommand(args, delegatedWorkRuntimeMeshCommandDeps());
}

async function delegatedWorkMailboxRun(args: string[]): Promise<number> {
  return delegatedWorkMailboxRunCommand(args, delegatedWorkMailboxRunCommandDeps());
}

function delegatedWorkWorkerPoolCommandDeps(): DelegatedWorkWorkerPoolCommandDeps {
  return {
    valueAfter,
    valuesAfter,
    hasFlag,
    cleanCliJson,
    uniqueCliStrings,
    sanitizeCliId,
    writeJson,
    delegatedWorkArgsUseNativeCodeWorker,
    delegatedWorkWorkerPoolConfig,
    delegatedWorkWorkerPoolString,
    delegatedWorkWorkerPoolBoolean,
    delegatedWorkWorkerPoolSessionId,
    delegatedWorkWorkerPoolWorkers,
    delegatedWorkWorkerPoolResolveRuntimeAdmissions,
    delegatedWorkWorkerPoolLearnedPolicyFromArgs: delegatedWorkDispatchRunLearnedPolicyFromArgs,
    delegatedWorkLearnedDispatchPolicyApplication,
    delegatedWorkWorkerPoolConcurrency,
    delegatedWorkWorkerPoolMaxRetries,
    delegatedWorkWorkerPoolMailboxStorePath,
    delegatedWorkWorkerPoolDelegatedWorkStorePath,
    delegatedWorkWorkerPoolSubagentSessionStorePath,
    delegatedWorkWorkerPoolAppendRetryDeliveries,
    delegatedWorkWorkerPoolNativeCodeWorkerMailboxArgs,
    delegatedWorkWorkerPoolMailboxArgs,
    delegatedWorkWorkerPoolRuntimeAdmissionSummaries,
    normalizeServerUrl,
    serverAuthFromArgs,
    getRemoteAgentMailboxSnapshot,
    listRemoteDelegatedWorkArtifactRecords,
    saveRemoteDelegatedWorkArtifactRecord,
    executeDelegatedWorkLaneJob,
  };
}

async function delegatedWorkWorkerPoolRun(args: string[]): Promise<number> {
  return delegatedWorkWorkerPoolCommand(args, delegatedWorkWorkerPoolCommandDeps());
}

const DELEGATED_WORK_CODE_WORKER_ADMIT_VALUE_FLAGS = [
  "--adapter-id",
  "--worker-adapter-id",
  "--adapter-record-id",
  "--adapter-store",
  "--worker-adapter-store",
  "--store",
  "--delegated-work-store",
  "--mailbox-store",
  "--agent-mailbox-store",
  "--subagent-session-store",
  "--session-store",
  "--task",
  "--task-file",
  "--objective",
  "--session-id",
  "--delivery-id",
  "--message-id",
  "--worker",
  "--worker-id",
  "--to",
  "--from",
  "--from-id",
  "--supervisor",
  "--plan-id",
  "--work-item-id",
  "--task-id",
  "--receipt-id",
  "--pool-id",
  "--pool-record-id",
  "--eval-id",
  "--eval-record-id",
  "--kit-id",
  "--kit-out",
  "--out",
  "--minimum-score",
  "--min-score",
  "--source",
  "--adapter-source",
  "--tag",
  "--adapter-tag",
  "--evidence-ref",
  "--proof-ref",
  "--release-evidence-ref",
  "--redaction-secret",
  "--forbidden-substring",
  "--allow-literal",
  "--arg",
  "--pass-env",
  "--cwd",
  "--timeout-ms",
  "--task-delivery",
] as const;

const DELEGATED_WORK_INTERACTIVE_SESSION_VALUE_FLAGS = [
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--mailbox-store",
  "--agent-mailbox-store",
  "--store",
  "--delegated-work-store",
  "--session-id",
  "--id",
  "--record-id",
  "--receipt-id",
  "--created-at",
  "--captured-at",
  "--supervisor",
  "--supervisor-id",
  "--supervisor-kind",
  "--main",
  "--main-id",
  "--worker",
  "--worker-id",
  "--worker-kind",
  "--reviewer",
  "--reviewer-id",
  "--reviewer-kind",
  "--plan-id",
  "--work-item-id",
  "--evidence-ref",
  "--artifact-ref",
  "--source",
  "--tag",
  "--metadata-json",
] as const;

const DELEGATED_WORK_INTERACTIVE_SESSION_EVAL_VALUE_FLAGS = [
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--store",
  "--delegated-work-store",
  "--interactive-session-record-id",
  "--session-record-id",
  "--record-id",
  "--id",
  "--eval-id",
  "--eval-record-id",
  "--evaluation-record-id",
  "--evaluated-at",
  "--minimum-score",
  "--min-score",
  "--evidence-ref",
  "--source",
  "--tag",
] as const;

const DELEGATED_WORK_INTERACTIVE_SESSION_OPTIMIZE_VALUE_FLAGS = [
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--store",
  "--delegated-work-store",
  "--eval-record-id",
  "--interactive-session-eval-record-id",
  "--profile-id",
  "--profile-record-id",
  "--created-at",
  "--plan-id",
  "--session-id",
  "--status",
  "--source-tag",
  "--limit",
  "--source",
  "--tag",
] as const;

const DELEGATED_WORK_RUNTIME_MESH_PLAN_VALUE_FLAGS = [
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--store",
  "--delegated-work-store",
  "--adapter-store",
  "--worker-adapter-store",
  "--worker-runtime-admission-store",
  "--objective",
  "--task",
  "--mission",
  "--lane",
  "--runtime-lane",
  "--worker",
  "--worker-id",
  "--lane-role",
  "--lane-objective",
  "--lane-capability",
  "--lane-context-lease",
  "--lane-worktree-lease",
  "--mesh-id",
  "--runtime-mesh-id",
  "--id",
  "--record-id",
  "--created-at",
  "--updated-at",
  "--status",
  "--coordinator",
  "--coordinator-id",
  "--coordinator-kind",
  "--main",
  "--plan-id",
  "--session-id",
  "--dispatch-plan-record-id",
  "--dispatch-run-record-id",
  "--worker-pool-record-id",
  "--worker-runtime-admission",
  "--worker-runtime-admission-route",
  "--worker-admission",
  "--worker-admission-route",
  "--worker-runtime-admission-tag",
  "--worker-runtime-admission-source",
  "--worker-runtime-admission-role",
  "--worker-runtime-admission-capability",
  "--worker-runtime-admission-min-control-answers",
  "--worker-runtime-admission-min-score",
  "--answer-channel",
  "--max-open-questions",
  "--question-timeout-ms",
  "--checkpoint-every-turns",
  "--checkpoint-every-ms",
  "--required-evidence-ref",
  "--evidence-ref",
  "--source",
  "--tag",
  "--out",
  "--metadata-json",
] as const;

const DELEGATED_WORK_RUNTIME_MESH_OPEN_VALUE_FLAGS = [
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--store",
  "--delegated-work-store",
  "--mailbox-store",
  "--agent-mailbox-store",
  "--mesh-record-id",
  "--runtime-mesh-record-id",
  "--record-id",
  "--id",
  "--session-id",
  "--created-at",
  "--updated-at",
  "--thread-id",
  "--conversation-id",
  "--task-id",
  "--trace-id",
  "--delivery-prefix",
  "--message-prefix",
  "--content-prefix",
  "--expected-response-by",
  "--available-at",
  "--expires-at",
  "--evidence-ref",
  "--metadata-json",
] as const;

const DELEGATED_WORK_INTERACTIVE_SESSION_SEND_VALUE_FLAGS = [
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--mailbox-store",
  "--agent-mailbox-store",
  "--session-id",
  "--id",
  "--delivery-id",
  "--message-id",
  "--from",
  "--from-id",
  "--from-kind",
  "--to",
  "--to-id",
  "--to-kind",
  "--worker",
  "--worker-id",
  "--kind",
  "--turn-kind",
  "--event-kind",
  "--intent",
  "--content",
  "--content-json",
  "--content-file",
  "--message-file",
  "--conversation-id",
  "--task-id",
  "--created-at",
  "--timestamp",
  "--available-at",
  "--expires-at",
  "--parent-delivery-id",
  "--thread-id",
  "--expected-response-by",
  "--priority",
  "--confidentiality",
  "--context-ref",
  "--memory-ref",
  "--artifact-ref",
  "--trace-ref",
  "--evidence-ref",
  "--metadata-json",
  "--message-metadata-json",
] as const;

const DELEGATED_WORK_DISPATCH_PLAN_VALUE_FLAGS = [
  "--plan",
  "--plan-file",
  "--mailbox-store",
  "--agent-mailbox-store",
  "--store",
  "--delegated-work-store",
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--session-id",
  "--objective",
  "--conversation-id",
  "--task-id",
  "--trace-id",
  "--from",
  "--from-id",
  "--from-kind",
  "--to",
  "--to-id",
  "--worker",
  "--worker-id",
  "--created-at",
  "--available-at",
  "--expires-at",
  "--expected-response-by",
  "--thread-id",
  "--evidence-ref",
  "--metadata-json",
  "--max-pending",
  "--claim-lease-ms",
  "--max-attempts",
  "--allowed-intent",
  "--policy-metadata-json",
  "--participant",
  "--main",
  "--main-id",
  "--worker-capability",
  "--reviewer",
  "--reviewer-id",
  "--worker-adapter",
  "--worker-adapter-route",
  "--worker-runtime-admission",
  "--worker-runtime-admission-route",
  "--worker-admission",
  "--worker-admission-route",
  "--worker-runtime-admission-store",
  "--runtime-admission-store",
  "--admission-store",
  "--worker-runtime-admission-role",
  "--worker-runtime-admission-capability",
  "--worker-runtime-admission-tag",
  "--worker-runtime-admission-source",
  "--worker-runtime-admission-min-control-answers",
  "--worker-runtime-admission-min-score",
  "--team-optimization-profile",
  "--dispatch-policy-profile",
  "--learned-dispatch-policy",
  "--team-optimization-status",
  "--team-optimization-plan-id",
  "--team-optimization-session-id",
  "--team-optimization-memory",
  "--dispatch-policy-memory",
  "--memory-store",
] as const;

const DELEGATED_WORK_DISPATCH_RUN_VALUE_FLAGS = [
  ...DELEGATED_WORK_DISPATCH_PLAN_VALUE_FLAGS,
  "--adapter",
  "--manifest",
  "--adapter-manifest",
  "--adapter-id",
  "--worker-adapter-id",
  "--adapter-store",
  "--worker-adapter-store",
  "--command",
  "--arg",
  "--cwd",
  "--env",
  "--pass-env",
  "--stdin",
  "--timeout-ms",
  "--runtime",
  "--profile-id",
  "--profile-name",
  "--task-prefix",
  "--task-delivery",
  "--claimer",
  "--claimer-id",
  "--claimer-kind",
  "--lease-ms",
  "--context-lease-id",
  "--worktree-lease-id",
  "--artifact-ref",
  "--proof-ref",
  "--proof-receipt-ref",
  "--ack-status",
  "--ack-at",
  "--ack-summary",
  "--ack-evidence-ref",
  "--ack-artifact-ref",
  "--subagent-session-store",
  "--session-store",
  "--run-id",
  "--trace-out",
  "--record-metadata-json",
  "--concurrency",
  "--max-workers",
  "--parallel-workers",
  "--team-optimization-profile",
  "--dispatch-policy-profile",
  "--learned-dispatch-policy",
  "--team-optimization-status",
  "--team-optimization-plan-id",
  "--team-optimization-session-id",
  "--team-optimization-memory",
  "--dispatch-policy-memory",
  "--memory-store",
  "--sandbox-root",
  "--provider",
  "--provider-id",
  "--model",
  "--base-url",
  "--api-key-env",
  "--api-key",
  "--env-file",
  "--profile",
  "--terminal-profile",
  "--terminal-worker-profile",
  "--workspace-id",
  "--agent-id",
  "--name",
  "--instructions",
  "--temperature",
  "--max-turns",
  "--max-stdout-chars",
  "--max-stderr-chars",
  "--tool-timeout-ms",
  "--context-deliveries",
  "--context-max-chars",
  "--interactive-session-store",
  "--worker-session-store",
  "--interactive-context-turns",
  "--interactive-context-turn-max-chars",
  "--interactive-context-max-chars",
  "--patch-base",
  "--base-ref",
  "--max-untracked-files",
  "--max-diff-bytes",
  "--max-files",
  "--patch-summary",
] as const;

const DELEGATED_WORK_TEAM_OPTIMIZATION_MEMORY_VALUE_FLAGS = [
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--store",
  "--delegated-work-store",
  "--memory-store",
  "--profile-record-id",
  "--optimization-record-id",
  "--record-id",
  "--id",
  "--scope",
  "--memory-scope",
  "--owner-id",
  "--user-id",
  "--workspace-id",
  "--agent-id",
  "--session-id",
  "--promotion-compare",
  "--promotion-comparison",
  "--worker-pool-eval-compare",
  "--metadata-json",
  "--tag",
] as const;

const DELEGATED_WORK_RESPONDER_POLICY_OPTIMIZATION_MEMORY_VALUE_FLAGS = [
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--store",
  "--delegated-work-store",
  "--memory-store",
  "--profile-record-id",
  "--optimization-record-id",
  "--record-id",
  "--id",
  "--scope",
  "--memory-scope",
  "--owner-id",
  "--user-id",
  "--workspace-id",
  "--agent-id",
  "--session-id",
  "--metadata-json",
  "--tag",
] as const;

const DELEGATED_WORK_MAILBOX_RUN_VALUE_FLAGS = [
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--mailbox-store",
  "--agent-mailbox-store",
  "--store",
  "--delegated-work-store",
  "--subagent-session-store",
  "--session-store",
  "--session-id",
  "--id",
  "--to",
  "--to-id",
  "--worker",
  "--worker-id",
  "--claimer",
  "--claimer-id",
  "--claimer-kind",
  "--lease-ms",
  "--intent",
  "--thread-id",
  "--now",
  "--max-deliveries",
  "--limit",
  "--poll-ms",
  "--idle-timeout-ms",
  "--max-idle-polls",
  "--adapter",
  "--manifest",
  "--adapter-manifest",
  "--adapter-id",
  "--worker-adapter-id",
  "--adapter-store",
  "--worker-adapter-store",
  "--command",
  "--arg",
  "--cwd",
  "--env",
  "--pass-env",
  "--stdin",
  "--timeout-ms",
  "--runtime",
  "--profile-id",
  "--profile-name",
  "--task",
  "--task-prefix",
  "--task-delivery",
  "--record-id",
  "--plan-id",
  "--work-item-id",
  "--context-lease-id",
  "--worktree-lease-id",
  "--artifact-ref",
  "--proof-ref",
  "--proof-receipt-ref",
  "--evidence-ref",
  "--ack-status",
  "--ack-at",
  "--ack-summary",
  "--ack-evidence-ref",
  "--ack-artifact-ref",
  "--interactive-supervisor",
  "--interactive-supervisor-id",
  "--interactive-supervisor-kind",
  "--interactive-progress-content",
  "--interactive-result-content",
  "--worker-event-prefix",
  "--worker-event-max",
  "--worker-control-file",
  "--worker-control-responder",
  "--worker-control-responder-file",
  "--worker-control-responder-json",
  "--worker-control-answer",
  "--worker-control-answer-json",
  "--worker-control-answer-file",
  "--worker-control-answer-command",
  "--worker-control-answer-arg",
  "--worker-control-answer-cwd",
  "--worker-control-answer-timeout-ms",
  "--worker-control-poll-server",
  "--worker-control-poll-hosted",
  "--worker-control-poll",
  "--hosted-worker-control",
  "--worker-control-stream-server",
  "--worker-control-stream-hosted",
  "--hosted-worker-control-stream",
  "--worker-control-poll-ms",
  "--worker-control-poll-timeout-ms",
  "--no-worker-control-poll-ack",
  "--no-worker-control-stream-ack",
  "--worker-question-responder",
  "--worker-question-responder-file",
  "--worker-question-responder-json",
  "--worker-question-answer",
  "--worker-question-answer-json",
  "--worker-question-answer-file",
  "--worker-question-answer-command",
  "--worker-question-answer-arg",
  "--worker-question-answer-cwd",
  "--worker-question-answer-timeout-ms",
  "--source",
  "--tag",
  "--created-at",
  "--metadata-json",
  "--record-metadata-json",
  "--trace-id",
  "--run-id",
  "--trace-out",
] as const;

const DELEGATED_WORK_WORKER_POOL_VALUE_FLAGS = [
  ...DELEGATED_WORK_MAILBOX_RUN_VALUE_FLAGS,
  "--config",
  "--config-file",
  "--pool-file",
  "--pool-id",
  "--receipt-id",
  "--pool-receipt-id",
  "--supervisor",
  "--supervisor-id",
  "--worker",
  "--worker-id",
  "--max-deliveries-per-worker",
  "--concurrency",
  "--max-workers",
  "--parallel-workers",
  "--max-retries",
  "--retry-limit",
  "--worker-runtime-admission",
  "--worker-runtime-admission-route",
  "--worker-admission",
  "--worker-admission-route",
  "--worker-runtime-admission-store",
  "--runtime-admission-store",
  "--admission-store",
  "--worker-runtime-admission-role",
  "--worker-runtime-admission-capability",
  "--worker-runtime-admission-tag",
  "--worker-runtime-admission-source",
  "--worker-runtime-admission-min-control-answers",
  "--worker-runtime-admission-min-score",
  "--team-optimization-profile",
  "--dispatch-policy-profile",
  "--learned-dispatch-policy",
  "--team-optimization-memory",
  "--dispatch-policy-memory",
  "--memory-store",
  "--sandbox-root",
  "--provider",
  "--provider-id",
  "--model",
  "--base-url",
  "--api-key-env",
  "--api-key",
  "--env-file",
  "--profile",
  "--terminal-profile",
  "--terminal-worker-profile",
  "--workspace-id",
  "--agent-id",
  "--name",
  "--instructions",
  "--temperature",
  "--max-turns",
  "--max-stdout-chars",
  "--max-stderr-chars",
  "--tool-timeout-ms",
  "--context-deliveries",
  "--context-max-chars",
  "--interactive-session-store",
  "--worker-session-store",
  "--interactive-context-turns",
  "--interactive-context-turn-max-chars",
  "--interactive-context-max-chars",
  "--patch-base",
  "--base-ref",
  "--max-untracked-files",
  "--max-diff-bytes",
  "--max-files",
  "--patch-summary",
] as const;

function delegatedWorkMailboxWorkerHelpersDeps(): DelegatedWorkMailboxWorkerHelpersDeps {
  return {
    valueAfter,
    valuesAfter,
    optionalInt,
    jsonObjectArg,
    cleanCliJson,
    uniqueCliStrings,
    readJsonFile,
    isJsonObject,
    delegatedWorkerAdapterStorePath,
    subagentRuntimeFromArgs,
    envFromArgs,
    mergeCliEnv,
    delegatedWorkerTaskDeliveryFromCli,
    getRemoteWorkerRuntimeAdmissionRecord,
    delegatedWorkWorkerPoolSaveRuntimeAdmissionAdapter,
  };
}

async function delegatedWorkMailboxWorkerFromArgs(
  args: string[],
  task: string,
  delivery?: AgentMailboxDelivery,
  remote?: {
    readonly serverUrl: string;
    readonly auth: ServerAuth;
  },
) {
  return delegatedWorkMailboxWorkerFromArgsFromModule(
    args,
    task,
    delegatedWorkMailboxWorkerHelpersDeps(),
    delivery,
    remote,
  );
}

function delegatedWorkMailboxLoweringOptions(
  args: string[],
  session: AgentMailboxSession,
  delivery: AgentMailboxDelivery,
  manifest: OmegaDelegatedWorkerAdapterManifest | undefined,
  adapterRecord?: OmegaDelegatedWorkerAdapterRecord | undefined,
): NonNullable<Parameters<typeof createDelegatedWorkSessionFromSubagentSession>[1]> {
  return delegatedWorkMailboxLoweringOptionsFromModule(
    args,
    session,
    delivery,
    manifest,
    delegatedWorkMailboxWorkerHelpersDeps(),
    adapterRecord,
  );
}

function delegatedWorkSubagentSessionSummary(record: SubagentSessionRecord): JsonObject {
  return delegatedWorkSubagentSessionSummaryFromModule(record);
}

function delegatedWorkMailboxInteractionDeps(): DelegatedWorkMailboxInteractionDeps {
  return {
    valueAfter,
    optionalInt,
    hasFlag,
    cleanCliJson,
    uniqueCliStrings,
    sanitizeCliId,
    getRemoteAgentMailboxSnapshot,
    acknowledgeRemoteAgentMailboxDelivery,
  };
}

async function executeDelegatedWorkLaneJob(job: {
  readonly runArgs: readonly string[];
  readonly executor: DelegatedWorkLaneExecutor;
}): Promise<number> {
  return job.executor === "native_code_worker"
    ? runDelegatedWorkNativeCodeWorkerMailboxRun(job.runArgs)
    : delegatedWorkMailboxRun([...job.runArgs]);
}

async function delegatedWorkDispatchPolicyFromEvalRecords(
  store: OmegaDelegatedWorkArtifactStore,
  evalRecords: readonly OmegaDelegatedWorkArtifactRecord[],
  evals: readonly ReturnType<typeof evaluateOmegaDelegatedWorkDispatchRunReceipt>[],
): Promise<JsonObject | undefined> {
  const dispatchRunRecordIds = uniqueCliStrings([
    ...evals
      .map((evaluation) => evaluation.dispatchRunRecordId)
      .filter((recordId): recordId is string => recordId !== undefined),
    ...evalRecords
      .map((record) =>
        isJsonObject(record.metadata)
          ? delegatedWorkDispatchString(record.metadata.dispatchRunRecordId)
          : undefined,
      )
      .filter((recordId): recordId is string => recordId !== undefined),
  ]);
  const dispatchRunRecords = (
    await Promise.all(dispatchRunRecordIds.map(async (recordId) => store.get(recordId)))
  ).filter(
    (record): record is OmegaDelegatedWorkArtifactRecord =>
      record !== undefined && isOmegaDelegatedWorkDispatchRunReceipt(record.artifact),
  );
  if (dispatchRunRecords.length === 0) {
    return undefined;
  }
  const workerAdapterRoutes = new Map<string, string>();
  const routeConflicts: JsonObject[] = [];
  for (const record of dispatchRunRecords) {
    const routes = delegatedWorkDispatchPolicyRoutesFromMetadata(record.artifact.metadata);
    for (const [workerId, adapterRecordId] of routes) {
      const current = workerAdapterRoutes.get(workerId);
      if (current !== undefined && current !== adapterRecordId) {
        routeConflicts.push({
          workerId,
          firstAdapterRecordId: current,
          conflictingAdapterRecordId: adapterRecordId,
          dispatchRunRecordId: record.id,
        });
        continue;
      }
      workerAdapterRoutes.set(workerId, adapterRecordId);
    }
  }
  const selectedRunRecord = [...dispatchRunRecords].sort((left, right) =>
    delegatedWorkDispatchRunPolicyTimestamp(right).localeCompare(
      delegatedWorkDispatchRunPolicyTimestamp(left),
    ),
  )[0];
  const metadata = isJsonObject(selectedRunRecord?.artifact.metadata)
    ? selectedRunRecord.artifact.metadata
    : {};
  const workerExecutionMode = delegatedWorkDispatchPolicyExecutionMode(
    metadata.workerExecutionMode,
  );
  const workerConcurrency = delegatedWorkDispatchPolicyConcurrency(metadata.workerConcurrency);
  const workerRuntimeAdmissionPolicy =
    delegatedWorkWorkerRuntimeAdmissionSummariesFromRecordMetadata(dispatchRunRecords);
  const dispatchPolicy = cleanCliJson({
    source: "delegated-work-dispatch-run-optimize",
    sourceEvalRecordIds: evalRecords.map((record) => record.id),
    sourceEvalIds: evals.map((evaluation) => evaluation.evalId),
    sourceDispatchRunRecordIds: dispatchRunRecords.map((record) => record.id),
    ...(workerAdapterRoutes.size > 0
      ? { workerAdapterRoutes: Object.fromEntries(workerAdapterRoutes) }
      : {}),
    ...(workerRuntimeAdmissionPolicy.admissions.length > 0
      ? { workerRuntimeAdmissions: workerRuntimeAdmissionPolicy.admissions }
      : {}),
    ...(workerExecutionMode !== undefined ? { workerExecutionMode } : {}),
    ...(workerConcurrency !== undefined ? { workerConcurrency } : {}),
    ...(routeConflicts.length > 0 ? { routeConflicts } : {}),
    ...(workerRuntimeAdmissionPolicy.conflicts.length > 0
      ? { workerRuntimeAdmissionConflicts: workerRuntimeAdmissionPolicy.conflicts }
      : {}),
  });
  return Object.keys(dispatchPolicy).length > 4 ||
    routeConflicts.length > 0 ||
    workerRuntimeAdmissionPolicy.conflicts.length > 0
    ? dispatchPolicy
    : undefined;
}

async function delegatedWorkSupervisorPoolPolicyFromEvalRecords(
  store: OmegaDelegatedWorkArtifactStore,
  evalRecords: readonly OmegaDelegatedWorkArtifactRecord[],
  evals: readonly ReturnType<typeof evaluateOmegaDelegatedWorkerSupervisorPoolReceipt>[],
): Promise<JsonObject | undefined> {
  const supervisorPoolRecordIds = uniqueCliStrings([
    ...evals
      .map((evaluation) => evaluation.supervisorPoolRecordId)
      .filter((recordId): recordId is string => recordId !== undefined),
    ...evalRecords
      .map((record) =>
        isJsonObject(record.metadata)
          ? delegatedWorkDispatchString(record.metadata.supervisorPoolRecordId)
          : undefined,
      )
      .filter((recordId): recordId is string => recordId !== undefined),
  ]);
  const supervisorPoolRecords = (
    await Promise.all(supervisorPoolRecordIds.map(async (recordId) => store.get(recordId)))
  ).filter(
    (record): record is OmegaDelegatedWorkArtifactRecord =>
      record !== undefined && isOmegaDelegatedWorkerSupervisorPoolReceipt(record.artifact),
  );
  if (supervisorPoolRecords.length === 0) {
    return undefined;
  }
  const workerAdapterRoutes = new Map<string, string>();
  const workerRuntimeKinds = new Map<string, string>();
  const routeConflicts: JsonObject[] = [];
  for (const record of supervisorPoolRecords) {
    const receipt = record.artifact;
    if (!isOmegaDelegatedWorkerSupervisorPoolReceipt(receipt)) {
      continue;
    }
    for (const worker of receipt.workers) {
      if (worker.runtimeKind !== undefined) {
        workerRuntimeKinds.set(worker.workerId, worker.runtimeKind);
      }
      if (worker.adapterRecordId === undefined) {
        continue;
      }
      const current = workerAdapterRoutes.get(worker.workerId);
      if (current !== undefined && current !== worker.adapterRecordId) {
        routeConflicts.push({
          workerId: worker.workerId,
          firstAdapterRecordId: current,
          conflictingAdapterRecordId: worker.adapterRecordId,
          supervisorPoolRecordId: record.id,
        });
        continue;
      }
      workerAdapterRoutes.set(worker.workerId, worker.adapterRecordId);
    }
  }
  const selectedPoolRecord = [...supervisorPoolRecords].sort((left, right) =>
    delegatedWorkSupervisorPoolPolicyTimestamp(right).localeCompare(
      delegatedWorkSupervisorPoolPolicyTimestamp(left),
    ),
  )[0];
  const selectedPoolReceipt =
    selectedPoolRecord !== undefined &&
    isOmegaDelegatedWorkerSupervisorPoolReceipt(selectedPoolRecord.artifact)
      ? selectedPoolRecord.artifact
      : undefined;
  const selectedPoolRetryPolicy =
    selectedPoolReceipt !== undefined && isJsonObject(selectedPoolReceipt.metadata?.retryPolicy)
      ? selectedPoolReceipt.metadata.retryPolicy
      : undefined;
  const selectedPoolMaxRetries = delegatedWorkDispatchPolicyRetryLimit(
    selectedPoolRetryPolicy?.maxRetries,
  );
  const workerRuntimeAdmissionPolicy =
    delegatedWorkWorkerRuntimeAdmissionSummariesFromPoolWorkers(supervisorPoolRecords);
  const supervisorPoolPolicy = cleanCliJson({
    source: "delegated-work-worker-pool-optimize",
    sourceEvalRecordIds: evalRecords.map((record) => record.id),
    sourceEvalIds: evals.map((evaluation) => evaluation.evalId),
    sourceSupervisorPoolRecordIds: supervisorPoolRecords.map((record) => record.id),
    ...(workerAdapterRoutes.size > 0
      ? { workerAdapterRoutes: Object.fromEntries(workerAdapterRoutes) }
      : {}),
    ...(workerRuntimeAdmissionPolicy.admissions.length > 0
      ? { workerRuntimeAdmissions: workerRuntimeAdmissionPolicy.admissions }
      : {}),
    ...(workerRuntimeKinds.size > 0
      ? { workerRuntimeKinds: Object.fromEntries(workerRuntimeKinds) }
      : {}),
    ...(selectedPoolReceipt !== undefined
      ? { workerExecutionMode: selectedPoolReceipt.workerExecutionMode }
      : {}),
    ...(selectedPoolReceipt !== undefined
      ? { workerConcurrency: selectedPoolReceipt.workerConcurrency }
      : {}),
    ...(selectedPoolMaxRetries !== undefined
      ? {
          workerMaxRetries: selectedPoolMaxRetries,
          retryPolicy: { maxRetries: selectedPoolMaxRetries },
        }
      : {}),
    ...(routeConflicts.length > 0 ? { routeConflicts } : {}),
    ...(workerRuntimeAdmissionPolicy.conflicts.length > 0
      ? { workerRuntimeAdmissionConflicts: workerRuntimeAdmissionPolicy.conflicts }
      : {}),
  });
  return Object.keys(supervisorPoolPolicy).length > 4 ||
    routeConflicts.length > 0 ||
    workerRuntimeAdmissionPolicy.conflicts.length > 0
    ? supervisorPoolPolicy
    : undefined;
}

function delegatedWorkDispatchRunPolicyTimestamp(record: OmegaDelegatedWorkArtifactRecord): string {
  if (isOmegaDelegatedWorkDispatchRunReceipt(record.artifact)) {
    return record.artifact.endedAt ?? record.artifact.startedAt ?? record.artifact.createdAt;
  }
  return record.createdAt;
}

function delegatedWorkSupervisorPoolPolicyTimestamp(
  record: OmegaDelegatedWorkArtifactRecord,
): string {
  if (isOmegaDelegatedWorkerSupervisorPoolReceipt(record.artifact)) {
    return (
      record.artifact.windowEndedAt ?? record.artifact.windowStartedAt ?? record.artifact.createdAt
    );
  }
  return record.createdAt;
}

async function delegatedWorkDispatchRunLearnedPolicyFromArgs(
  args: string[],
  storePath: string,
  remote?: {
    readonly serverUrl: string;
    readonly auth: ServerAuth;
  },
): Promise<DelegatedWorkDispatchLearnedPolicy | undefined> {
  const profileRecordId =
    valueAfter(args, "--team-optimization-profile") ??
    valueAfter(args, "--dispatch-policy-profile") ??
    valueAfter(args, "--learned-dispatch-policy");
  const memoryRecordId =
    valueAfter(args, "--team-optimization-memory") ?? valueAfter(args, "--dispatch-policy-memory");
  if (profileRecordId !== undefined && memoryRecordId !== undefined) {
    throw new Error(
      "Use either --team-optimization-profile or --team-optimization-memory, not both.",
    );
  }
  if (profileRecordId !== undefined) {
    const profileRecord =
      remote !== undefined
        ? profileRecordId === "latest"
          ? await delegatedWorkLatestRemoteTeamOptimizationProfileRecord(
              remote.serverUrl,
              remote.auth,
              args,
            )
          : await getRemoteDelegatedWorkArtifactRecord(
              remote.serverUrl,
              remote.auth,
              profileRecordId,
            )
        : await withDelegatedWorkArtifactStore(storePath, (store) =>
            profileRecordId === "latest"
              ? delegatedWorkLatestTeamOptimizationProfileRecord(store, args)
              : store.get(profileRecordId),
          );
    if (profileRecord === undefined) {
      throw new Error(`Delegated-work team optimization record not found: ${profileRecordId}`);
    }
    if (!isOmegaDelegatedWorkTeamOptimizationProfile(profileRecord.artifact)) {
      throw new Error(
        `Delegated-work record is ${profileRecord.kind}, expected team_optimization_profile: ${profileRecord.id}`,
      );
    }
    // `--team-optimization-profile latest` already asks the store for status "ready", but the
    // status on a record is the artifact's own CLAIM. Ask the same recomputed verdict the
    // promotion asks, so a forged label cannot walk into a dispatch through the profile
    // transport after being refused on the memory one. (GATE-RW-212)
    const profileRefusal = omegaDelegatedWorkTeamOptimizationProfileMemoryQuarantineVerdict(
      profileRecord.artifact,
    );
    if (profileRefusal !== undefined && !delegatedWorkReuseUnreadyTeamPolicy(args)) {
      throw new Error(
        `Delegated-work team optimization profile ${profileRecord.id} will not be reused as a dispatch policy: ${String(profileRefusal.reason)} Optimize a ready profile, or pass --include-quarantined to apply this one deliberately.`,
      );
    }
    return delegatedWorkDispatchLearnedPolicyFromMetadata({
      source: "profile",
      sourceRecordId: profileRecord.id,
      profileRecordId: profileRecord.id,
      profileId: profileRecord.artifact.profileId,
      ...(profileRecord.artifact.metadata !== undefined
        ? { metadata: profileRecord.artifact.metadata }
        : {}),
    });
  }
  if (memoryRecordId !== undefined) {
    if (remote !== undefined) {
      throw new Error(
        "--team-optimization-memory is only available with a local memory store. Use --team-optimization-profile for hosted dispatch plans.",
      );
    }
    const memoryStorePath = valueAfter(args, "--memory-store") ?? ".omega/memory.json";
    const reuseUnready = delegatedWorkReuseUnreadyTeamPolicy(args);
    const memoryRecord = await delegatedWorkTeamOptimizationMemoryRecord(
      memoryStorePath,
      memoryRecordId,
      reuseUnready,
    );
    if (memoryRecord === undefined) {
      throw new Error(
        memoryRecordId === "latest" && !reuseUnready
          ? `No ready delegated-work team optimization memory to reuse in ${memoryStorePath}. A quarantined or pre-gate policy is not selected by latest; promote a ready profile, or pass --include-quarantined to reuse one deliberately.`
          : `Delegated-work team optimization memory record not found: ${memoryRecordId}`,
      );
    }
    // An explicitly named record gets the same verdict `latest` filters on, so naming the id is
    // not a way around the gate. (GATE-RW-212)
    const memoryRefusal = omegaDelegatedWorkTeamOptimizationMemoryReuseRefusal(memoryRecord);
    if (memoryRefusal !== undefined && !reuseUnready) {
      throw new Error(
        `Delegated-work team optimization memory record ${memoryRecord.id} will not be reused as a dispatch policy: ${memoryRefusal} Promote a ready profile, or pass --include-quarantined to apply this one deliberately.`,
      );
    }
    return delegatedWorkDispatchLearnedPolicyFromMetadata({
      source: "memory",
      sourceRecordId: memoryRecord.id,
      memoryRecordId: memoryRecord.id,
      ...(isJsonObject(memoryRecord.metadata) &&
      delegatedWorkDispatchString(memoryRecord.metadata.profileId) !== undefined
        ? { profileId: delegatedWorkDispatchString(memoryRecord.metadata.profileId)! }
        : {}),
      ...(memoryRecord.metadata !== undefined ? { metadata: memoryRecord.metadata } : {}),
    });
  }
  return undefined;
}

async function delegatedWorkLatestRemoteTeamOptimizationProfileRecord(
  serverUrl: string,
  auth: ServerAuth,
  args: string[],
): Promise<OmegaDelegatedWorkArtifactRecord | undefined> {
  const params = new URLSearchParams({
    kind: "team_optimization_profile",
    status: valueAfter(args, "--team-optimization-status") ?? "ready",
  });
  const planId = valueAfter(args, "--team-optimization-plan-id");
  const sessionId = valueAfter(args, "--team-optimization-session-id");
  if (planId !== undefined) {
    params.set("planId", planId);
  }
  if (sessionId !== undefined) {
    params.set("sessionId", sessionId);
  }
  const response = await getServerJson(
    serverUrl,
    `/delegated-work-artifacts?${params.toString()}`,
    auth,
  );
  const records = Array.isArray(response.delegatedWorkArtifacts)
    ? (response.delegatedWorkArtifacts.filter(
        isOmegaDelegatedWorkArtifactRecord,
      ) as unknown as OmegaDelegatedWorkArtifactRecord[])
    : [];
  return records
    .filter((record) => isOmegaDelegatedWorkTeamOptimizationProfile(record.artifact))
    .sort((left, right) => right.artifactCreatedAt.localeCompare(left.artifactCreatedAt))[0];
}

async function delegatedWorkLatestTeamOptimizationProfileRecord(
  store: OmegaDelegatedWorkArtifactStore,
  args: string[],
): Promise<OmegaDelegatedWorkArtifactRecord | undefined> {
  const records = await store.list({
    kind: "team_optimization_profile",
    status: valueAfter(args, "--team-optimization-status") ?? "ready",
    ...(valueAfter(args, "--team-optimization-plan-id") !== undefined
      ? { planId: valueAfter(args, "--team-optimization-plan-id")! }
      : {}),
    ...(valueAfter(args, "--team-optimization-session-id") !== undefined
      ? { sessionId: valueAfter(args, "--team-optimization-session-id")! }
      : {}),
  });
  return records
    .filter((record) => isOmegaDelegatedWorkTeamOptimizationProfile(record.artifact))
    .sort((left, right) => right.artifactCreatedAt.localeCompare(left.artifactCreatedAt))[0];
}

/**
 * `latest` must mean "the newest policy this store stands behind", not "the newest row".
 * A store holding a READY policy and a QUARANTINED one handed `latest` the quarantined one
 * while the same store's default `memory search` returned only the ready one. (GATE-RW-212)
 */
async function delegatedWorkTeamOptimizationMemoryRecord(
  memoryStorePath: string,
  memoryRecordId: string,
  includeUnready: boolean,
): Promise<MemoryRecord | undefined> {
  const records = await new FileMemoryStore(memoryStorePath).list();
  if (memoryRecordId !== "latest") {
    return records.find((record) => record.id === memoryRecordId);
  }
  return records
    .filter(
      (record) =>
        record.tags.includes("delegated-work") &&
        record.tags.includes("team-optimization") &&
        record.tags.includes("dispatch-policy") &&
        isJsonObject(record.metadata) &&
        record.metadata.source === "delegated-work-team-optimization",
    )
    .filter(
      (record) =>
        includeUnready ||
        omegaDelegatedWorkTeamOptimizationMemoryReuseRefusal(record) === undefined,
    )
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
}

/**
 * The deliberate release, in BOTH spellings the product already had.
 *
 * `omega memory search --include-quarantined` is the product's word for "I know recall
 * excludes this, show it to me anyway", so the memory transport reuses that word rather than
 * inventing a second one. But `--team-optimization-status <non-ready>` ALSO already existed:
 * it is the only reason that flag is on `--team-optimization-profile latest`, whose store
 * query otherwise defaults to "ready". A gate that recognised only the new spelling would
 * have killed a documented flag - the same "one spelling" mistake on the consent side that
 * the refusal itself is there to avoid. Naming a non-ready status IS the deliberate act.
 */
function delegatedWorkReuseUnreadyTeamPolicy(args: string[]): boolean {
  if (hasFlag(args, "--include-quarantined")) {
    return true;
  }
  const requestedStatus = valueAfter(args, "--team-optimization-status");
  return requestedStatus !== undefined && requestedStatus !== "ready";
}

function delegatedWorkAdmissionRoutingDeps(): DelegatedWorkAdmissionRoutingDeps {
  return {
    valueAfter,
    valuesAfter,
    optionalInt,
    optionalFloat,
    hasFlag,
    cleanCliJson,
    uniqueCliStrings,
    getRemoteWorkerRuntimeAdmissionRecord,
    listRemoteWorkerRuntimeAdmissionRecords,
  };
}

async function delegatedWorkWorkerRuntimeAdmissionRouteResolution(
  args: string[],
  config: JsonObject | undefined,
  workerIds: readonly string[],
  remote?: {
    readonly serverUrl: string;
    readonly auth: ServerAuth;
  },
  options: DelegatedWorkWorkerRuntimeAdmissionRouteResolutionOptions = {},
): Promise<DelegatedWorkWorkerRuntimeAdmissionRouteResolution> {
  return resolveDelegatedWorkWorkerRuntimeAdmissionRoutes(
    args,
    config,
    workerIds,
    delegatedWorkAdmissionRoutingDeps(),
    remote,
    options,
  );
}

async function delegatedWorkWorkerPoolSaveRuntimeAdmissionAdapter(
  store: FileOmegaDelegatedWorkerAdapterStore,
  admissionRecord: OmegaWorkerRuntimeAdmissionRecord,
  worker: Pick<
    DelegatedWorkWorkerPoolWorkerConfig,
    "workerId" | "adapterId" | "adapterRecordId" | "workerRuntimeAdmissionSelection"
  >,
  args: string[],
  source?: {
    readonly source: "file" | "server";
    readonly storePath?: string;
    readonly serverUrl?: string;
  },
): Promise<OmegaDelegatedWorkerAdapterRecord> {
  return saveDelegatedWorkWorkerRuntimeAdmissionAdapter(
    store,
    admissionRecord,
    worker,
    args,
    delegatedWorkAdmissionRoutingDeps(),
    source,
  );
}

function delegatedWorkWorkerPoolHelpersDeps(): DelegatedWorkWorkerPoolHelpersDeps {
  return {
    valueAfter,
    valuesAfter,
    firstPositionalArg,
    optionalInt,
    hasFlag,
    readJsonFile,
    isJsonObject,
    cleanCliJson,
    uniqueCliStrings,
    sanitizeCliId,
    workerPoolValueFlags: DELEGATED_WORK_WORKER_POOL_VALUE_FLAGS,
    delegatedWorkWorkerPoolAdapterStorePath,
    appendDelegatedWorkMailboxRunInteractiveFlags,
    appendRemoteAgentMailboxDelivery,
  };
}

async function delegatedWorkWorkerPoolConfig(args: string[]): Promise<JsonObject | undefined> {
  return delegatedWorkWorkerPoolConfigFromModule(args, delegatedWorkWorkerPoolHelpersDeps());
}

function delegatedWorkWorkerPoolSessionId(args: string[], config: JsonObject | undefined): string {
  return delegatedWorkWorkerPoolSessionIdFromModule(
    args,
    config,
    delegatedWorkWorkerPoolHelpersDeps(),
  );
}

function delegatedWorkWorkerPoolWorkers(
  args: string[],
  config: JsonObject | undefined,
  snapshot: AgentMailboxSnapshot,
): DelegatedWorkWorkerPoolWorkerConfig[] {
  return delegatedWorkWorkerPoolWorkersFromModule(
    args,
    config,
    snapshot,
    delegatedWorkWorkerPoolHelpersDeps(),
  );
}

async function delegatedWorkWorkerPoolResolveRuntimeAdmissions(
  args: string[],
  config: JsonObject | undefined,
  workers: DelegatedWorkWorkerPoolWorkerConfig[],
  remote?: {
    readonly serverUrl: string;
    readonly auth: ServerAuth;
  },
): Promise<DelegatedWorkWorkerPoolWorkerConfig[]> {
  return resolveDelegatedWorkWorkerPoolRuntimeAdmissions(
    args,
    config,
    workers,
    delegatedWorkAdmissionRoutingDeps(),
    remote,
  );
}

function delegatedWorkWorkerPoolRuntimeAdmissionSummaries(
  workers: readonly DelegatedWorkWorkerPoolWorkerConfig[],
): JsonObject[] {
  return delegatedWorkWorkerPoolRuntimeAdmissionSummariesFromModule(workers, cleanCliJson);
}

function delegatedWorkWorkerPoolNativeCodeWorkerMailboxArgs(
  args: string[],
  config: JsonObject | undefined,
  worker: DelegatedWorkWorkerPoolWorkerConfig,
  sessionId: string,
): string[] {
  return delegatedWorkWorkerPoolNativeCodeWorkerMailboxArgsFromModule(
    args,
    config,
    worker,
    sessionId,
    delegatedWorkWorkerPoolHelpersDeps(),
  );
}

function delegatedWorkWorkerPoolMailboxArgs(
  args: string[],
  config: JsonObject | undefined,
  worker: DelegatedWorkWorkerPoolWorkerConfig,
  sessionId: string,
  serverUrl: string | undefined,
): string[] {
  return delegatedWorkWorkerPoolMailboxArgsFromModule(
    args,
    config,
    worker,
    sessionId,
    serverUrl,
    delegatedWorkWorkerPoolHelpersDeps(),
  );
}

function delegatedWorkWorkerPoolConcurrency(
  args: string[],
  config: JsonObject | undefined,
  workerCount: number,
  learnedPolicy?: DelegatedWorkDispatchLearnedPolicy,
): number {
  return delegatedWorkWorkerPoolConcurrencyFromModule(
    args,
    config,
    workerCount,
    delegatedWorkWorkerPoolHelpersDeps(),
    learnedPolicy,
  );
}

function delegatedWorkWorkerPoolMaxRetries(
  args: string[],
  config: JsonObject | undefined,
  learnedPolicy?: DelegatedWorkDispatchLearnedPolicy,
): number {
  return delegatedWorkWorkerPoolMaxRetriesFromModule(
    args,
    config,
    delegatedWorkWorkerPoolHelpersDeps(),
    learnedPolicy,
  );
}

async function delegatedWorkWorkerPoolAppendRetryDeliveries(input: {
  readonly args: string[];
  readonly config: JsonObject | undefined;
  readonly snapshot: AgentMailboxSnapshot;
  readonly sourceDeliveryIds: readonly string[];
  readonly workerId: string;
  readonly retryAttempt: number;
  readonly serverUrl?: string | undefined;
  readonly auth?: ServerAuth | undefined;
}): Promise<AgentMailboxDelivery[]> {
  return delegatedWorkWorkerPoolAppendRetryDeliveriesFromModule(
    input,
    delegatedWorkWorkerPoolHelpersDeps(),
  );
}

function delegatedWorkWorkerPoolMailboxStorePath(
  args: string[],
  config: JsonObject | undefined,
): string {
  return delegatedWorkWorkerPoolMailboxStorePathFromModule(
    args,
    config,
    delegatedWorkWorkerPoolHelpersDeps(),
  );
}

function delegatedWorkWorkerPoolDelegatedWorkStorePath(
  args: string[],
  config: JsonObject | undefined,
): string {
  return delegatedWorkWorkerPoolDelegatedWorkStorePathFromModule(
    args,
    config,
    delegatedWorkWorkerPoolHelpersDeps(),
  );
}

function delegatedWorkWorkerPoolSubagentSessionStorePath(
  args: string[],
  config: JsonObject | undefined,
): string {
  return delegatedWorkWorkerPoolSubagentSessionStorePathFromModule(
    args,
    config,
    delegatedWorkWorkerPoolHelpersDeps(),
  );
}

function delegatedWorkWorkerPoolAdapterStorePath(
  args: string[],
  config: JsonObject | undefined,
  withDefault: boolean,
): string | undefined {
  return delegatedWorkWorkerPoolAdapterStorePathFromModule(
    args,
    config,
    withDefault,
    delegatedWorkAdmissionRoutingDeps(),
  );
}

function delegatedWorkWorkerRuntimeAdmissionStorePath(
  args: string[],
  config: JsonObject | undefined,
): string {
  return delegatedWorkWorkerRuntimeAdmissionStorePathFromModule(
    args,
    config,
    delegatedWorkAdmissionRoutingDeps(),
  );
}

function delegatedWorkWorkerAdapterRoutesFromArgs(args: string[]): Map<string, string> {
  const routes = new Map<string, string>();
  for (const flag of ["--worker-adapter", "--worker-adapter-route"] as const) {
    for (const value of valuesAfter(args, flag)) {
      const route = delegatedWorkWorkerAdapterRouteFromValue(value, flag);
      const existing = routes.get(route.workerId);
      if (existing !== undefined && existing !== route.adapterRecordId) {
        throw new Error(
          `Conflicting delegated-worker adapter routes for ${route.workerId}: ${existing} and ${route.adapterRecordId}`,
        );
      }
      routes.set(route.workerId, route.adapterRecordId);
    }
  }
  return routes;
}

function delegatedWorkWorkerAdapterRouteFromValue(
  value: string,
  flag: string,
): { readonly workerId: string; readonly adapterRecordId: string } {
  const index = value.indexOf("=");
  if (index <= 0 || index === value.length - 1) {
    throw new Error(`${flag} expects workerId=adapterRecordId.`);
  }
  const workerId = value.slice(0, index).trim();
  const adapterRecordId = value.slice(index + 1).trim();
  if (!workerId || !adapterRecordId) {
    throw new Error(`${flag} expects workerId=adapterRecordId.`);
  }
  return { workerId, adapterRecordId };
}

function delegatedWorkMailboxLoopConfig(args: string[]): DelegatedWorkMailboxLoopConfig {
  return delegatedWorkMailboxLoopConfigFromModule(args, delegatedWorkMailboxInteractionDeps());
}

function delegatedWorkMailboxShouldEmitInteractiveTurns(args: string[]): boolean {
  return delegatedWorkMailboxShouldEmitInteractiveTurnsFromModule(
    args,
    delegatedWorkMailboxInteractionDeps(),
  );
}

function delegatedWorkMailboxShouldParseWorkerEvents(args: string[]): boolean {
  return delegatedWorkMailboxShouldParseWorkerEventsFromModule(
    args,
    delegatedWorkMailboxInteractionDeps(),
  );
}

function delegatedWorkMailboxInteractiveTurnDeliveryInput(input: {
  readonly args: string[];
  readonly session: AgentMailboxSession;
  readonly delivery: AgentMailboxDelivery;
  readonly claimerId: string;
  readonly claimerKind: string;
  readonly kind: DelegatedWorkInteractiveTurnKind;
  readonly content: JsonValue;
  readonly intent?: AgentMessageIntent;
  readonly contextRefs?: readonly string[];
  readonly memoryRefs?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly artifactRefs?: readonly string[];
  readonly traceRefs?: readonly string[];
  readonly messageIdSuffix?: string;
  readonly allowContentOverride?: boolean;
  readonly fromId?: string;
  readonly fromKind?: string;
  readonly toId?: string;
  readonly toKind?: string;
  readonly parentDeliveryId?: string;
  readonly metadata?: JsonObject;
}): CreateAgentMailboxDeliveryInput {
  return delegatedWorkMailboxInteractiveTurnDeliveryInputFromModule(
    input,
    delegatedWorkMailboxInteractionDeps(),
  );
}

async function delegatedWorkMailboxMaybeAnswerWorkerQuestion(input: {
  readonly args: string[];
  readonly session: AgentMailboxSession;
  readonly delivery: AgentMailboxDelivery;
  readonly workerEvent: DelegatedWorkMailboxWorkerEvent;
  readonly workerEventDelivery: AgentMailboxDelivery;
  readonly claimerId: string;
  readonly claimerKind: string;
  readonly controlFilePath?: string;
  readonly responderProfile?: DelegatedWorkMailboxWorkerControlResponderProfile;
  readonly recordId?: string;
  readonly liveSubagentSessionId?: string;
  readonly transport?: "server";
  readonly cwd: string;
  readonly appendDelivery: (
    delivery: CreateAgentMailboxDeliveryInput,
  ) => Promise<AgentMailboxDelivery>;
}): Promise<AgentMailboxDelivery | undefined> {
  return delegatedWorkMailboxMaybeAnswerWorkerQuestionFromModule(
    input,
    delegatedWorkMailboxInteractionDeps(),
  );
}

async function delegatedWorkMailboxMaybeStreamHostedWorkerControlAnswer(input: {
  readonly args: string[];
  readonly serverUrl: string;
  readonly auth: ServerAuth;
  readonly session: AgentMailboxSession;
  readonly delivery: AgentMailboxDelivery;
  readonly workerEvent: DelegatedWorkMailboxWorkerEvent;
  readonly workerEventDelivery: AgentMailboxDelivery;
  readonly claimerId: string;
  readonly claimerKind: string;
  readonly controlFilePath?: string;
  readonly recordId?: string;
  readonly liveSubagentSessionId?: string;
}): Promise<AgentMailboxDelivery | undefined> {
  return delegatedWorkMailboxMaybeStreamHostedWorkerControlAnswerFromModule(
    input,
    delegatedWorkMailboxInteractionDeps(),
  );
}

async function delegatedWorkMailboxMaybePollHostedWorkerControlAnswer(input: {
  readonly args: string[];
  readonly serverUrl: string;
  readonly auth: ServerAuth;
  readonly session: AgentMailboxSession;
  readonly delivery: AgentMailboxDelivery;
  readonly workerEvent: DelegatedWorkMailboxWorkerEvent;
  readonly workerEventDelivery: AgentMailboxDelivery;
  readonly claimerId: string;
  readonly claimerKind: string;
  readonly controlFilePath?: string;
  readonly recordId?: string;
  readonly liveSubagentSessionId?: string;
}): Promise<AgentMailboxDelivery | undefined> {
  return delegatedWorkMailboxMaybePollHostedWorkerControlAnswerFromModule(
    input,
    delegatedWorkMailboxInteractionDeps(),
  );
}

function delegatedWorkMailboxRecordId(
  args: string[],
  delivery: AgentMailboxDelivery,
  index: number,
  maxDeliveries: number | undefined,
): string | undefined {
  return delegatedWorkMailboxRecordIdFromModule(
    args,
    delivery,
    index,
    maxDeliveries,
    delegatedWorkMailboxInteractionDeps(),
  );
}

async function delegatedWorkCodeWorkerManifestFromArgs(
  args: string[],
  manifestPath: string | undefined,
): Promise<OmegaDelegatedWorkerAdapterManifest> {
  const parsed = hasFlag(args, "--stdin")
    ? (JSON.parse(await readStdin()) as unknown)
    : await readJsonFile(manifestPath!);
  const candidate =
    isJsonObject(parsed) && isJsonObject(parsed.manifest) ? parsed.manifest : parsed;
  if (
    isJsonObject(candidate) &&
    candidate.protocol === "omega-delegated-worker-adapter-manifest/v0"
  ) {
    return parseOmegaDelegatedWorkerAdapterManifest(candidate);
  }
  if (!isJsonObject(candidate)) {
    throw new Error("Code worker adapter manifest input must be a JSON object.");
  }
  return createOmegaCodeWorkerAdapterManifest(
    candidate as unknown as CreateOmegaCodeWorkerAdapterManifestInput,
  );
}

function delegatedWorkStorePath(args: string[]): string {
  return (
    valueAfter(args, "--store") ??
    valueAfter(args, "--delegated-work-store") ??
    ".omega/delegated-work.json"
  );
}

function delegatedWorkerAdapterStorePath(args: string[]): string {
  return (
    valueAfter(args, "--adapter-store") ??
    valueAfter(args, "--worker-adapter-store") ??
    ".omega/delegated-worker-adapters.json"
  );
}

function delegatedWorkMailboxStorePath(args: string[]): string {
  return (
    valueAfter(args, "--mailbox-store") ??
    valueAfter(args, "--agent-mailbox-store") ??
    ".omega/agent-mailboxes.json"
  );
}

function printDelegatedWorkRecord(input: {
  readonly storePath: string;
  readonly record: OmegaDelegatedWorkArtifactRecord;
  readonly json: boolean;
}): void {
  if (input.json) {
    writeJson({
      storePath: input.storePath,
      record: omegaDelegatedWorkArtifactRecordToJson(input.record),
    });
    return;
  }
  process.stdout.write(
    [
      `Delegated-work artifact: ${input.record.id}`,
      `Kind: ${input.record.kind}`,
      `Artifact: ${input.record.artifactId}`,
      `Protocol: ${input.record.protocol}`,
      `Status: ${input.record.status}`,
      input.record.planId !== undefined ? `Plan: ${input.record.planId}` : undefined,
      input.record.workItemId !== undefined ? `Work item: ${input.record.workItemId}` : undefined,
      input.record.sessionId !== undefined ? `Session: ${input.record.sessionId}` : undefined,
      `Fingerprint: ${input.record.fingerprint}`,
      `Store: ${input.storePath}`,
    ]
      .filter((line): line is string => line !== undefined)
      .join("\n") + "\n",
  );
}

function printDelegatedWorkRemoteRecord(input: {
  readonly serverUrl: string;
  readonly record: OmegaDelegatedWorkArtifactRecord;
  readonly json: boolean;
}): void {
  if (input.json) {
    writeJson({
      serverUrl: input.serverUrl,
      record: omegaDelegatedWorkArtifactRecordToJson(input.record),
    });
    return;
  }
  process.stdout.write(
    [
      `Delegated-work artifact: ${input.record.id}`,
      `Kind: ${input.record.kind}`,
      `Artifact: ${input.record.artifactId}`,
      `Protocol: ${input.record.protocol}`,
      `Status: ${input.record.status}`,
      input.record.planId !== undefined ? `Plan: ${input.record.planId}` : undefined,
      input.record.workItemId !== undefined ? `Work item: ${input.record.workItemId}` : undefined,
      input.record.sessionId !== undefined ? `Session: ${input.record.sessionId}` : undefined,
      `Fingerprint: ${input.record.fingerprint}`,
      `Server: ${input.serverUrl}`,
    ]
      .filter((line): line is string => line !== undefined)
      .join("\n") + "\n",
  );
}

function printDelegatedWorkTeamOptimizationMemoryMaterialization(input: {
  readonly storePath: string;
  readonly memoryStorePath: string;
  readonly profileRecord: OmegaDelegatedWorkArtifactRecord;
  readonly record: MemoryRecord;
  readonly created: boolean;
  readonly legacyActiveRecord?: boolean;
  readonly json: boolean;
}): void {
  // A profile that is not ready is written to quarantine, which recall excludes. Say so
  // rather than reporting a bare "created", exactly as the responder-policy printer does.
  // (GATE-RW-212)
  const quarantined = isQuarantinedMemoryRecord(input.record);
  const legacyActiveRecord = input.legacyActiveRecord === true;
  if (input.json) {
    writeJson({
      storePath: input.storePath,
      memoryStorePath: input.memoryStorePath,
      created: input.created,
      quarantined,
      recallable: !quarantined,
      legacyActiveRecord,
      profileRecord: omegaDelegatedWorkArtifactRecordToJson(input.profileRecord),
      record: input.record,
    });
    return;
  }
  process.stdout.write(
    [
      `Delegated-work team optimization memory: ${input.record.id}`,
      `Created: ${input.created ? "yes" : "no"}`,
      `Quarantined: ${quarantined ? "yes (recall excludes it until a review releases it)" : "no"}`,
      legacyActiveRecord
        ? `WARNING: this store already holds this profile as ACTIVE, recallable memory (${input.record.id}), written before the readiness gate. Default recall still returns it. Remove it with \`omega memory delete ${input.record.id}\` and re-run, or release it deliberately through the memory promotion queue.`
        : undefined,
      `Profile record: ${input.profileRecord.id}`,
      `Memory store: ${input.memoryStorePath}`,
      `Scope: ${input.record.scope}`,
      input.record.agentId ? `Agent: ${input.record.agentId}` : undefined,
      `Tags: ${input.record.tags.join(", ")}`,
    ]
      .filter((line): line is string => line !== undefined)
      .join("\n") + "\n",
  );
}

function printDelegatedWorkResponderPolicyOptimizationMemoryMaterialization(input: {
  readonly storePath: string;
  readonly memoryStorePath: string;
  readonly profileRecord: OmegaDelegatedWorkArtifactRecord;
  readonly record: MemoryRecord;
  readonly created: boolean;
  readonly json: boolean;
}): void {
  // An unreviewed profile is written to quarantine, which recall excludes. Say so
  // rather than reporting a bare "created". (OMEGA-QA-058)
  const quarantined = isQuarantinedMemoryRecord(input.record);
  if (input.json) {
    writeJson({
      storePath: input.storePath,
      memoryStorePath: input.memoryStorePath,
      created: input.created,
      quarantined,
      recallable: !quarantined,
      profileRecord: omegaDelegatedWorkArtifactRecordToJson(input.profileRecord),
      record: input.record,
    });
    return;
  }
  process.stdout.write(
    [
      `Interactive worker responder-policy memory: ${input.record.id}`,
      `Created: ${input.created ? "yes" : "no"}`,
      `Quarantined: ${quarantined ? "yes (recall excludes it until a review releases it)" : "no"}`,
      `Profile record: ${input.profileRecord.id}`,
      `Memory store: ${input.memoryStorePath}`,
      `Scope: ${input.record.scope}`,
      input.record.agentId ? `Agent: ${input.record.agentId}` : undefined,
      `Tags: ${input.record.tags.join(", ")}`,
    ]
      .filter((line): line is string => line !== undefined)
      .join("\n") + "\n",
  );
}

function workflowApprovalAliasReceiptMetadata(
  record: WorkflowRunRecord,
  decisions: readonly { readonly id: string; readonly approvalId: string }[],
): JsonObject {
  // Legacy receipts have a verdict under the alias, but may lack the original checkpoint after replay.
  const legacy = record.input.metadata?.workflowApprovals;
  const metadata = record.metadata;
  const saved =
    metadata !== undefined && Object.hasOwn(metadata, "workflowApprovalAliasReceipts")
      ? metadata.workflowApprovalAliasReceipts
      : undefined;
  const aliases = Object.keys(isJsonObject(legacy) ? legacy : {}).filter(
    (key) => !key.startsWith("approval:v1:"),
  );
  if (
    metadata !== undefined &&
    Object.hasOwn(metadata, "approvalId") &&
    Object.hasOwn(metadata, "approved") &&
    typeof metadata.approvalId === "string" &&
    typeof metadata.approved === "boolean"
  ) {
    aliases.push(metadata.approvalId);
  }
  // Preserve the first binding when a later occurrence is decided by exact ID.
  const receipts = Object.fromEntries([
    ...decisions.map(({ approvalId, id }) => [approvalId, id] as const),
    ...aliases.map((alias) => [alias, null] as const),
    ...Object.entries(isJsonObject(saved) ? saved : {}),
  ]);
  return Object.keys(receipts).length > 0 ? { workflowApprovalAliasReceipts: receipts } : {};
}

async function workflowApprove(args: string[]): Promise<number> {
  // Project-local capabilities: a spec may name tools/skills the PROJECT owns. Declared ones are
  // merged in (stubs, explicitly labelled); anything undeclared still blocks. See project-capabilities.ts.
  const capabilities = await projectRuntimeCapabilities(args);
  const runStorePath = workflowRunStorePath(args);
  const id =
    valueAfter(args, "--id") ??
    firstPositionalArg(args, [
      "--run-store",
      "--id",
      "--approval",
      "--reason",
      "--approver",
      "--trace-out",
      "--spec",
      "--provider",
      "--provider-id",
      "--base-url",
      "--model",
      "--api-key-env",
      "--max-turns",
      "--policy",
      "--contract-policy",
      "--policy-file",
      "--contract-policy-file",
    ]);
  if (!id) {
    throw new Error(
      "Usage: omega workflow approve <runId> [--approval <approvalId>] [--reject] [--reason text] [--approver id] [--release-claim] [--allow-unfingerprinted-checkpoint] [--allow-graph-change] [--run-store .omega/workflow-runs.json|.omega/workflow-runs.sqlite]",
    );
  }

  // RL G9: a rejection needs a reason on every surface. Refused before the store is read, so nothing is claimed or recorded;
  // the wording is served's (studio interrupts/decision.ts, 422 invalid_decision).
  if (workflowApproveRejectFlag(args) && (valueAfter(args, "--reason") ?? "").trim() === "") {
    process.stderr.write(
      'omega workflow approve: Add a reason to reject: it is kept on the receipt and passed to the workflow. Give it with --reason "<why>". Nothing was decided.\n',
    );
    return 2;
  }
  const store = await workflowRunStoreFromPath(runStorePath);
  const records = await workflowApprovalRecordsForRun(store, id);
  const approvalId = valueAfter(args, "--approval") ?? inferApprovalId(records, id);
  if (!approvalId) {
    throw new Error(
      `Approval id required for ${workflowApprovalDisplayText(String(id))}. Use omega workflow approvals --run-store ${workflowApprovalDisplayText(String(runStorePath))}`,
    );
  }
  const approval = workflowApprovalRequest(records, id, approvalId);
  if (!approval) {
    const matching = workflowApprovalQueue(records).filter(
      (request) => request.runId === id && request.approvalId === approvalId,
    );
    if (matching.length === 1) {
      const currentApprovalId = matching[0]!.id;
      if (hasFlag(args, "--json")) {
        writeWorkflowDisplayJson({
          path: workflowApprovalJsonField(runStorePath),
          runId: workflowApprovalJsonField(id),
          approvalId: workflowApprovalJsonField(approvalId),
          found: false,
          pending: true,
          currentApprovalId: workflowApprovalJsonField(currentApprovalId),
        });
      } else {
        writeWorkflowOutput(workflowOutputWriter("stdout"), {
          lines: [
            `Approval alias ${workflowApprovalDisplayText(approvalId)} identifies an earlier gate. Use the current exact id with --approval ${workflowApprovalDisplayText(currentApprovalId)}.`,
          ],
        });
      }
      return 1;
    }
    // A shared alias cannot select a gate. Preserve the approver-policy refusal for ambiguous listed steps.
    const stored = records.find((item) => item.id === id);
    if (matching.length > 1 && stored !== undefined) {
      workflowApproverForCli({
        workflow: stored.workflow,
        approvalId,
        requested: valueAfter(args, "--approver"),
      });
    }
    // RC walk H5b: when the run exists, the approval is no longer pending (decided already, or the run moved on): say so.
    const existing = await store.get(id);
    const status = existing === undefined ? undefined : String(existing.run.status);
    if (hasFlag(args, "--json")) {
      writeWorkflowDisplayJson({
        path: workflowApprovalJsonField(runStorePath),
        runId: workflowApprovalJsonField(id),
        approvalId: workflowApprovalJsonField(approvalId),
        found: false,
        ...(status !== undefined
          ? { pending: false, status: workflowApprovalJsonField(status) }
          : {}),
      });
    } else {
      writeWorkflowOutput(workflowOutputWriter("stdout"), {
        lines: [
          `Workflow approval not found: ${workflowApprovalDisplayText(String(id))} approval=${workflowApprovalDisplayText(String(approvalId))}`,
          `Store: ${workflowApprovalDisplayText(String(runStorePath))}`,
          ...(status !== undefined
            ? [
                `No pending approval ${workflowApprovalDisplayText(String(approvalId))} on this run (status ${workflowApprovalDisplayText(status)}): it was already decided, or the run moved on. Nothing changed. See: omega workflow get ${workflowApprovalDisplayText(String(id))} --run-store ${workflowApprovalDisplayText(String(runStorePath))}`,
              ]
            : []),
        ],
      });
    }
    return 1;
  }

  // Validate the decision against the same snapshot that supplied the approval. The claim rechecks it at the store.
  const record = records.find((item) => item.id === id)!;
  const approved = !workflowApproveRejectFlag(args);
  const reason =
    valueAfter(args, "--reason") ??
    (approved ? "Approved from omega workflow approve." : "Rejected from omega workflow approve.");
  const requestedApprover = valueAfter(args, "--approver");
  // Who decided: the CLI user, checked against the step's `approvers` before the claim (KI #50; a local check, not auth).
  workflowApproverForCli({
    workflow: record.workflow,
    approvalId: approval.approvalId,
    requested: requestedApprover,
  });
  refuseDisallowedWorkflowApproval(record, approval, approved);
  const provider = createProvider(args);
  const trace = new InMemoryTraceSink();
  const contractPolicy = await contractPolicyFromArgs(args);
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider.provider),
    memory: new InMemoryMemoryStore(),
    trace: teeWithDefaultTraceEgress(trace),
    ...capabilities,
    ...(contractPolicy !== undefined ? { contractPolicy } : {}),
    maxTurns: optionalInt(args, "--max-turns") ?? DEFAULT_CLI_RUN_MAX_TURNS,
  });
  const streamEvents: JsonObject[] = [];
  const graphSwitches = workflowGraphResumeSwitches(args); // --allow-graph-change, --allow-unfingerprinted-checkpoint: off unless given
  await releaseLeftoverClaimIfAsked(args, store, record.id); // --release-claim: drop a claim an interrupted approve/resume left
  // Approvals require the atomic waiting-run claim. Historical replay is reserved for workflow resume.
  const claim = await requireWaitingWorkflowRunForCli(
    store,
    record.id,
    CLI_APPROVAL_CLAIM_SOURCE,
    approval.checkpointId,
  );
  const continued = await resumeUnderClaim(store, claim, async () => {
    const current = claim.record;
    const pending = workflowRunApprovalRequests(current).find(
      (request) => request.id === approval.id,
    );
    if (pending === undefined) {
      throw new Error(
        `No pending approval matches ${workflowApprovalDisplayText(approval.id)} on workflow run ${workflowApprovalDisplayText(current.id)}. Reload the approval queue before deciding.`,
      );
    }
    refuseDisallowedWorkflowApproval(current, pending, approved);
    const { approvedBy, decision: approver } = workflowApproverForCli({
      workflow: current.workflow,
      approvalId: pending.approvalId,
      requested: requestedApprover,
    });
    const decision: JsonObject = { approved, reason, ...approver };
    const checkpoint = workflowRunCheckpoint(current, pending.checkpointId);
    const resumedInput = {
      ...current.input,
      metadata: {
        ...(current.input.metadata ?? {}),
        source: "omega-cli-approval",
        resumedFromRunId: current.id,
        resumedFromCheckpointId: checkpoint.id,
        workflowApprovals: { [approval.id]: decision },
      },
    };
    const result = await new AgentWorkflowRunner({
      runtime,
      agents: await loadWorkflowAgents(args),
      onEvent: (event) => {
        streamEvents.push(agentWorkflowStreamEventToJson(event));
      },
    }).resume(current.workflow, resumedInput, {
      checkpoint,
      ...graphSwitches,
      previousSteps: current.run.steps.filter((step) => step.superstep <= checkpoint.superstep),
      previousCheckpoints: workflowRunCheckpointsThrough(current, checkpoint),
      runId: current.id,
    });
    return continueWorkflowRunRecord({
      record: current,
      workflow: current.workflow,
      // Keep the legacy receipt separate from the bound decision used for this execution.
      input: {
        ...resumedInput,
        metadata: {
          ...resumedInput.metadata,
          workflowApprovals: {
            ...Object.fromEntries(
              Object.entries(
                isJsonObject(current.input.metadata?.workflowApprovals)
                  ? current.input.metadata.workflowApprovals
                  : {},
              ).filter(([key]) => !key.startsWith("approval:v1:")),
            ),
            [approval.approvalId]: decision,
          },
        },
      },
      run: result,
      streamEvents,
      checkpointId: checkpoint.id,
      source: "omega-cli-approval",
      metadata: workflowApprovalAliasReceiptMetadata(current, [pending]),
      approval: {
        approvalId: approval.approvalId,
        approved,
        reason,
        ...(approvedBy !== undefined ? { approvedBy } : {}),
      },
    });
  });
  const traceOut = valueAfter(args, "--trace-out");
  if (traceOut) {
    await mkdir(path.dirname(traceOut), { recursive: true });
    await writeFile(traceOut, `${JSON.stringify(trace.events, null, 2)}\n`, "utf8");
  }
  printWorkflowRun({
    providerId: provider.id,
    path: `${runStorePath}:${record.id}:${approval.approvalId}`,
    result: continued.run,
    traceEvents: trace.events.length,
    json: hasFlag(args, "--json"),
    ...(traceOut !== undefined ? { traceOut } : {}),
    runStorePath,
    lineage: summarizeWorkflowRunLineage(continued),
  });
  return continued.run.status === "failed" || continued.run.status === "refused" ? 1 : 0;
}

async function workflowResumeRuntime(
  args: string[],
  capabilities: Awaited<ReturnType<typeof projectRuntimeCapabilities>>,
) {
  const provider = createProvider(args);
  const trace = new InMemoryTraceSink();
  const contractPolicy = await contractPolicyFromArgs(args);
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider.provider),
    memory: new InMemoryMemoryStore(),
    trace: teeWithDefaultTraceEgress(trace),
    ...capabilities,
    ...(contractPolicy !== undefined ? { contractPolicy } : {}),
    maxTurns: optionalInt(args, "--max-turns") ?? DEFAULT_CLI_RUN_MAX_TURNS,
  });
  return { provider, trace, runtime };
}

async function workflowResume(args: string[]): Promise<number> {
  // Project-local capabilities: a spec may name tools/skills the PROJECT owns. Declared ones are
  // merged in (stubs, explicitly labelled); anything undeclared still blocks. See project-capabilities.ts.
  const capabilities = await projectRuntimeCapabilities(args);
  const runStorePath = workflowRunStorePath(args);
  const id =
    valueAfter(args, "--id") ??
    firstPositionalArg(args, [
      "--run-store",
      "--id",
      "--checkpoint",
      "--resume-key",
      "--value",
      "--value-json",
      "--trace-out",
      "--spec",
      "--provider",
      "--provider-id",
      "--base-url",
      "--model",
      "--api-key-env",
      "--max-turns",
      "--policy",
      "--contract-policy",
      "--policy-file",
      "--contract-policy-file",
    ]);
  if (!id) {
    throw new Error(
      "Usage: omega workflow resume <runId> --checkpoint <checkpointId|latest> [--value text|--value-json json] [--resume-key key] [--release-claim] [--allow-unfingerprinted-checkpoint] [--allow-graph-change] [--run-store .omega/workflow-runs.json|.omega/workflow-runs.sqlite]",
    );
  }
  const store = await workflowRunStoreFromPath(runStorePath);
  const record = await store.get(id);
  if (!record) {
    if (hasFlag(args, "--json")) {
      writeWorkflowDisplayJson({
        path: workflowApprovalJsonField(runStorePath),
        id: workflowApprovalJsonField(id),
        found: false,
      });
    } else {
      writeWorkflowOutput(workflowOutputWriter("stdout"), {
        lines: [
          `Workflow run not found: ${workflowApprovalDisplayText(String(id))}`,
          `Store: ${workflowApprovalDisplayText(String(runStorePath))}`,
        ],
      });
    }
    return 1;
  }
  const checkpointId = valueAfter(args, "--checkpoint") ?? "latest";
  const targetCheckpoint = workflowRunCheckpoint(record, checkpointId); // an unknown checkpoint, a key no pause has, or a tool/agent the CLI lacks fails before the claim: the run stays waiting
  // --value / --value-json answer a wait step: written under its resume key, as a reply handler does. The key is checked before tools and agents.
  const resumeValue = workflowResumeValueFromArgs(args, record);
  refuseUnavailableTools(record, capabilities.tools);
  const loadedAgents = await precheckCliWorkflowResumeAgents(
    args,
    record,
    targetCheckpoint,
    resumeValue,
  );
  const provider = createProvider(args);
  const trace = new InMemoryTraceSink();
  const contractPolicy = await contractPolicyFromArgs(args);
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider.provider),
    memory: new InMemoryMemoryStore(),
    trace: teeWithDefaultTraceEgress(trace),
    ...capabilities,
    ...(contractPolicy !== undefined ? { contractPolicy } : {}),
    maxTurns: optionalInt(args, "--max-turns") ?? DEFAULT_CLI_RUN_MAX_TURNS,
  });
  const streamEvents: JsonObject[] = [];
  const graphSwitches = workflowGraphResumeSwitches(args); // --allow-graph-change, --allow-unfingerprinted-checkpoint: off unless given
  await releaseLeftoverClaimIfAsked(args, store, record.id); // --release-claim: drop a claim an interrupted approve/resume left
  // Claim first: a second resume, or one read before the run moved on, is refused before any step runs.
  const claim = await claimWaitingWorkflowRunForCli(store, record, CLI_RESUME_CLAIM_SOURCE);
  const continued = await resumeUnderClaim(store, claim, async () => {
    const current = claim?.record ?? record;
    const checkpoint = workflowRunCheckpoint(current, checkpointId);
    // Legacy alias receipts are not execution input. Consume any active bound decisions with the continuation save.
    const { workflowApprovals: _approvals, ...metadata } = current.input.metadata ?? {};
    const approvals = workflowApprovalsForCliResume(current, checkpoint.id);
    const resumedInput = {
      ...current.input,
      metadata: {
        ...metadata,
        source: "omega-cli",
        resumedFromRunId: current.id,
        resumedFromCheckpointId: checkpoint.id,
        ...(resumeValue !== undefined
          ? {
              workflowResumes: {
                ...(isJsonObject(current.input.metadata?.workflowResumes)
                  ? current.input.metadata.workflowResumes
                  : {}),
                [resumeValue.key]: resumeValue.value,
              },
            }
          : {}),
      },
    };
    const result = await new AgentWorkflowRunner({
      runtime,
      agents: loadedAgents,
      onEvent: (event) => {
        streamEvents.push(agentWorkflowStreamEventToJson(event));
      },
    }).resume(
      current.workflow,
      approvals === undefined
        ? resumedInput
        : {
            ...resumedInput,
            metadata: { ...resumedInput.metadata, workflowApprovals: approvals },
          },
      {
        checkpoint,
        ...graphSwitches,
        previousSteps: current.run.steps.filter((step) => step.superstep <= checkpoint.superstep),
        previousCheckpoints: workflowRunCheckpointsThrough(current, checkpoint),
        runId: current.id,
      },
    );
    return continueWorkflowRunRecord({
      record: current,
      workflow: current.workflow,
      input: resumedInput,
      run: result,
      streamEvents,
      checkpointId: checkpoint.id,
      source: "omega-cli-resume",
      metadata: workflowApprovalAliasReceiptMetadata(
        current,
        approvals === undefined
          ? []
          : workflowRunApprovalRequests(current).filter(({ id }) => Object.hasOwn(approvals, id)),
      ),
    });
  });
  const traceOut = valueAfter(args, "--trace-out");
  if (traceOut) {
    await mkdir(path.dirname(traceOut), { recursive: true });
    await writeFile(traceOut, `${JSON.stringify(trace.events, null, 2)}\n`, "utf8");
  }
  printWorkflowRun({
    providerId: provider.id,
    path: `${runStorePath}:${record.id}`,
    result: continued.run,
    traceEvents: trace.events.length,
    json: hasFlag(args, "--json"),
    ...(traceOut !== undefined ? { traceOut } : {}),
    runStorePath,
    ...(continued.status === "waiting"
      ? { approvalRequests: workflowRunApprovalRequests(continued) }
      : {}),
    lineage: summarizeWorkflowRunLineage(continued),
  });
  return continued.run.status === "failed" || continued.run.status === "refused" ? 1 : 0;
}

async function workflowExpire(args: string[]): Promise<number> {
  const capabilities = await projectRuntimeCapabilities(args);
  const runStorePath = workflowRunStorePath(args);
  const store = await workflowRunStoreFromPath(runStorePath);
  const at = new Date();
  const dueExpiresAt = await collectDueWaitingRunExpiries(store, at);
  const text = (value: unknown) => workflowApprovalDisplayText(String(value));
  const lines: string[] = [];
  let resumed: readonly { readonly id: string; readonly status: string }[] = [];
  let skipped: readonly { readonly id: string; readonly reason: string }[] = [];
  if (hasFlag(args, "--dry-run")) {
    lines.push(
      ...[...dueExpiresAt.entries()].map(
        ([id, expiresAt]) => `- ${text(id)} expired at ${text(expiresAt)}: due`,
      ),
    );
  } else if (dueExpiresAt.size > 0) {
    const { runtime } = await workflowResumeRuntime(args, capabilities);
    const agents = await loadWorkflowAgents(args);
    ({ resumed, skipped } = await expireDueWorkflowRuns(
      store,
      async (record, checkpoint) => {
        refuseUnavailableTools(record, capabilities.tools);
        return new AgentWorkflowRunner({ runtime, agents }).resume(record.workflow, record.input, {
          checkpoint,
          previousSteps: record.run.steps.filter((step) => step.superstep <= checkpoint.superstep),
          previousCheckpoints: workflowRunCheckpointsThrough(record, checkpoint),
          runId: record.id,
        });
      },
      { at },
    ));
    lines.push(
      ...resumed.map(
        (item) =>
          `- ${text(item.id)} expired at ${text(dueExpiresAt.get(item.id) ?? "")}: resumed, ${text(item.status)}`,
      ),
      ...skipped.map((item) => `- ${text(item.id)} skipped: ${text(item.reason)}`),
    );
  }
  if (hasFlag(args, "--json")) {
    writeWorkflowDisplayJson({
      path: workflowApprovalJsonField(runStorePath),
      dryRun: hasFlag(args, "--dry-run"),
      due: [...dueExpiresAt.keys()].map((id) => workflowApprovalJsonField(id)),
      resumed: resumed.map((item) => ({
        id: workflowApprovalJsonField(item.id),
        status: item.status,
      })),
      skipped: skipped.map((item) => ({
        id: workflowApprovalJsonField(item.id),
        reason: workflowApprovalJsonField(item.reason),
      })),
    });
  } else {
    lines.push(
      hasFlag(args, "--dry-run")
        ? `Due runs: ${dueExpiresAt.size}`
        : `Expired runs: ${resumed.length} resumed, ${skipped.length} skipped`,
    );
    writeWorkflowOutput(workflowOutputWriter("stdout"), { lines });
  }
  return skipped.length > 0 ||
    resumed.some((item) => item.status === "failed" || item.status === "refused")
    ? 1
    : 0;
}

async function personal(args: string[]): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help") {
    printPersonalHelp();
    return 0;
  }

  if (command === "start" || command === "supervise" || command === "service") {
    localServerCommandUnavailable(`omega personal ${command}`);
    return 1;
  }
  if (command === "health") {
    return personalHealth(commandArgs);
  }
  if (command === "recover") {
    return personalRecover(commandArgs);
  }
  if (command === "status") {
    return personalStatus(commandArgs);
  }
  if (command === "stop") {
    return personalStop(commandArgs);
  }

  throw new Error(`Unknown personal command: ${command}`);
}

async function personalSupervise(args: string[]): Promise<number> {
  await loadStudioProcessCommand();
  const plan = createPersonalSupervisorPlan(args, omegaProcess());
  const json = hasFlag(args, "--json");
  if (plan.dryRun) {
    if (json) {
      writeJson({ supervisor: plan });
    } else {
      process.stdout.write(`${formatPersonalSupervisorPlan(plan)}\n`);
    }
    return 0;
  }

  let activeChild: ChildProcess | undefined;
  let stopping = false;
  let restarts = 0;
  let launches = 0;
  const requestStop = (signal: NodeJS.Signals) => {
    stopping = true;
    if (activeChild && !activeChild.killed) {
      activeChild.kill(signal);
    }
  };
  const onSigint = () => requestStop("SIGINT");
  const onSigterm = () => requestStop("SIGTERM");
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);

  try {
    while (true) {
      launches += 1;
      emitPersonalSupervisorEvent(
        "personal.supervisor.launch",
        {
          launch: launches,
          restarts,
          command: plan.command,
          args: [...plan.args],
        },
        json,
      );
      const result = await runPersonalSupervisorChild(plan, (child) => {
        activeChild = child;
      });
      activeChild = undefined;
      emitPersonalSupervisorEvent(
        "personal.supervisor.exit",
        {
          launch: launches,
          restarts,
          code: result.code,
          signal: result.signal ?? "",
          ...(result.error !== undefined ? { error: result.error } : {}),
        },
        json,
      );

      if (stopping) {
        return exitCodeForChild(result);
      }
      const failed =
        result.error !== undefined || result.signal !== null || (result.code ?? 1) !== 0;
      if (!failed) {
        return 0;
      }
      if (!plan.restart || restarts >= plan.maxRestarts) {
        return exitCodeForChild(result);
      }
      restarts += 1;
      emitPersonalSupervisorEvent(
        "personal.supervisor.restart_scheduled",
        {
          nextLaunch: launches + 1,
          restarts,
          restartDelayMs: plan.restartDelayMs,
          previousCode: result.code,
          previousSignal: result.signal ?? "",
        },
        json,
      );
      if (plan.restartDelayMs > 0) {
        await sleep(plan.restartDelayMs);
      }
    }
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  }
}

async function personalService(args: string[]): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help") {
    printPersonalServiceHelp();
    return 0;
  }
  if (command !== "plan" && command !== "install" && command !== "uninstall") {
    throw new Error(`Unknown personal service command: ${command}`);
  }

  await loadStudioProcessCommand();
  const plan = createPersonalServicePlan(commandArgs, {
    // after help and unknown: they never load @omega/studio
    ...omegaProcess(),
    cwd: process.cwd(),
    homeDir: homedir(),
    platform: process.platform,
    env: process.env,
  });
  const json = hasFlag(commandArgs, "--json");
  const dryRun = serviceFlagEnabled(commandArgs, "--dry-run") || command === "plan";
  const activate = serviceFlagEnabled(commandArgs, "--activate");

  if (command === "plan" || dryRun) {
    printPersonalServicePlan(plan, { json, action: command });
    return 0;
  }

  if (command === "install") {
    await installPersonalService(plan, activate);
    printPersonalServicePlan(plan, { json, action: "installed", activated: activate });
    return 0;
  }

  await uninstallPersonalService(plan, activate);
  printPersonalServicePlan(plan, { json, action: "uninstalled", activated: activate });
  return 0;
}

async function personalHealth(args: string[]): Promise<number> {
  const context = await loadPersonalHealthContext(args, {
    includeService: hasFlag(args, "--service") || hasFlag(args, "--require-service"),
    serviceArgs: personalServiceArgsFromHealthArgs(args),
  });
  const json = hasFlag(args, "--json");

  printPersonalHealthReport(context.report, json);
  return context.report.status === "healthy"
    ? 0
    : hasFlag(args, "--fail-on-degraded") || context.report.status === "unhealthy"
      ? 1
      : 0;
}

async function personalRecover(args: string[]): Promise<number> {
  await loadStudioProcessCommand();
  const json = hasFlag(args, "--json");
  const apply = hasFlag(args, "--apply");
  const activateService = hasFlag(args, "--activate-service");
  const includeService =
    hasFlag(args, "--service") ||
    hasFlag(args, "--require-service") ||
    hasFlag(args, "--install-service") ||
    activateService;
  const context = await loadPersonalHealthContext(args, {
    includeService,
    serviceArgs: personalServiceArgsFromRecoveryArgs(args),
  });
  const supervisorCommand =
    context.servicePlan === undefined
      ? currentProcessCommand([
          "personal",
          "supervise",
          ...personalSupervisorArgsFromRecoveryArgs(args),
        ])
      : undefined;
  const recovery = withoutPublicCliSupervisorCommand(
    createPersonalRecoveryPlan({
      health: context.report,
      ...(context.servicePlan !== undefined ? { servicePlan: context.servicePlan } : {}),
      ...(context.serviceExists !== undefined
        ? { serviceArtifactExists: context.serviceExists }
        : {}),
      ...(supervisorCommand !== undefined ? { supervisorCommand } : {}),
      activateService,
    }),
  );
  const applied = apply
    ? await applyPersonalRecoveryPlan(recovery, context, { activateService })
    : [];

  printPersonalRecoveryPlan(recovery, { json, apply, applied });
  return 0;
}

/**
 * The public CLI refuses `omega personal supervise` (supervision ships with the hosted product), so its recovery
 * plan must not hand the operator a command line for it. The one it used to print pointed at
 * cli-main.js, which has no entry point: it printed nothing and exited 0 (F-047). The action stays,
 * as a manual step that says where supervision lives.
 */
function withoutPublicCliSupervisorCommand(plan: PersonalRecoveryPlan): PersonalRecoveryPlan {
  return {
    ...plan,
    actions: plan.actions.map((action) =>
      action.kind === "supervisor.run"
        ? {
            id: action.id,
            kind: action.kind,
            mode: "manual",
            reason:
              "Supervising the personal process (omega personal supervise) needs the hosted Future AGI product, which the open-source packages do not include; this public CLI cannot start " +
              "or restart it.",
          }
        : action,
    ),
  };
}

interface PersonalHealthContext {
  readonly statePath: string;
  readonly record?: PersonalAgentProcessRecord | undefined;
  readonly servicePlan?: PersonalServicePlan | undefined;
  readonly serviceExists?: boolean | undefined;
  readonly serverProbe?: PersonalServerProbe | undefined;
  readonly report: PersonalHealthReport;
}

async function loadPersonalHealthContext(
  args: string[],
  options: {
    readonly includeService?: boolean | undefined;
    readonly serviceArgs?: readonly string[] | undefined;
  } = {},
): Promise<PersonalHealthContext> {
  await loadStudioProcessCommand();
  const statePath = personalProcessStatePath(args);
  const store = new FilePersonalAgentProcessStore(statePath);
  const id = valueAfter(args, "--id");
  const record = id ? await store.get(id) : latestPersonalAgentProcess(await store.list());
  const heartbeatStaleMs = optionalInt(args, "--stale-ms") ?? 30_000;
  const probeServer = !hasFlag(args, "--no-probe");
  const servicePlan = options.includeService
    ? createPersonalServicePlan(options.serviceArgs ?? personalServiceArgsFromHealthArgs(args), {
        ...omegaProcess(),
        cwd: process.cwd(),
        homeDir: homedir(),
        platform: process.platform,
        env: process.env,
      })
    : undefined;
  const serviceExists =
    servicePlan !== undefined ? await pathExists(servicePlan.installPath) : undefined;
  const serverProbe =
    record?.serverUrl && probeServer
      ? await probePersonalServerHealth(
          record.serverUrl,
          optionalInt(args, "--probe-timeout-ms") ?? 1_000,
        )
      : undefined;
  const report = createPersonalHealthReport({
    ...(record !== undefined ? { record } : {}),
    heartbeatStaleMs,
    ...(serverProbe !== undefined ? { serverProbe } : {}),
    ...(servicePlan !== undefined && serviceExists !== undefined
      ? {
          service: {
            plan: servicePlan,
            artifactExists: serviceExists,
            required: hasFlag(args, "--require-service"),
          },
        }
      : {}),
  });

  return {
    statePath,
    ...(record !== undefined ? { record } : {}),
    ...(servicePlan !== undefined ? { servicePlan } : {}),
    ...(serviceExists !== undefined ? { serviceExists } : {}),
    ...(serverProbe !== undefined ? { serverProbe } : {}),
    report,
  };
}

async function personalStatus(args: string[]): Promise<number> {
  const statePath = personalProcessStatePath(args);
  const store = new FilePersonalAgentProcessStore(statePath);
  const id = valueAfter(args, "--id");
  const record = id ? await store.get(id) : latestPersonalAgentProcess(await store.list());
  if (!record) {
    if (hasFlag(args, "--json")) {
      writeJson({ state: maskEchoedField(statePath), found: false });
    } else {
      process.stdout.write(`No personal process found.\nState: ${maskEchoedSpan(statePath)}\n`);
    }
    return 1;
  }
  printPersonalProcessStatus({ statePath, record, json: hasFlag(args, "--json") });
  return record.status === "failed" ? 1 : 0;
}

async function personalStop(args: string[]): Promise<number> {
  const statePath = personalProcessStatePath(args);
  const store = new FilePersonalAgentProcessStore(statePath);
  const id = valueAfter(args, "--id");
  const record = id ? await store.get(id) : latestPersonalAgentProcess(await store.list());
  if (!record) {
    if (hasFlag(args, "--json")) {
      writeJson({ state: maskEchoedField(statePath), found: false });
    } else {
      process.stdout.write(`No personal process found.\nState: ${maskEchoedSpan(statePath)}\n`);
    }
    return 1;
  }
  const stopped = await new PersonalAgentProcessController(store).requestStop(
    record.id,
    valueAfter(args, "--reason") ?? "Stop requested from omega personal stop.",
  );
  printPersonalProcessStatus({ statePath, record: stopped, json: hasFlag(args, "--json") });
  return 0;
}

interface PersonalSupervisorChildResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly error?: string;
}

async function runPersonalSupervisorChild(
  plan: PersonalSupervisorPlan,
  onChild: (child: ChildProcess) => void,
): Promise<PersonalSupervisorChildResult> {
  return new Promise((resolve) => {
    const child = spawn(plan.command, [...plan.args], {
      stdio: "inherit",
      env: process.env,
    });
    onChild(child);
    child.once("error", (error) => {
      resolve({ code: 1, signal: null, error: maskCaughtErrorText(error, errorMessage(error)) });
    });
    child.once("exit", (code, signal) => {
      resolve({ code, signal });
    });
  });
}

function emitPersonalSupervisorEvent(kind: string, data: JsonObject, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify({ event: { kind, data } })}\n`);
    return;
  }
  if (kind === "personal.supervisor.launch") {
    process.stdout.write(
      `Omega personal supervisor launching child #${data.launch}: ${String(data.command)} ${(data.args as string[]).join(" ")}\n`,
    );
  } else if (kind === "personal.supervisor.restart_scheduled") {
    process.stdout.write(
      `Omega personal supervisor restarting after ${data.restartDelayMs}ms (restart ${data.restarts}).\n`,
    );
  } else if (kind === "personal.supervisor.exit") {
    process.stdout.write(
      `Omega personal supervisor observed child exit code=${String(data.code)} signal=${String(data.signal || "")}${data.error ? ` error=${String(data.error)}` : ""}\n`,
    );
  }
}

function exitCodeForChild(result: PersonalSupervisorChildResult): number {
  if (result.code !== null && result.code !== undefined) {
    return result.code;
  }
  if (result.signal === "SIGINT") {
    return 130;
  }
  if (result.signal === "SIGTERM") {
    return 143;
  }
  return result.error !== undefined || result.signal !== null ? 1 : 0;
}

async function installPersonalService(plan: PersonalServicePlan, activate: boolean): Promise<void> {
  await mkdir(path.dirname(plan.installPath), { recursive: true });
  if (plan.logPath) {
    await mkdir(path.dirname(plan.logPath), { recursive: true });
  }
  if (plan.errorLogPath) {
    await mkdir(path.dirname(plan.errorLogPath), { recursive: true });
  }
  await writeFile(plan.installPath, plan.content, "utf8");
  if (activate) {
    await runPersonalServiceCommands(plan.activateCommands);
  }
}

async function uninstallPersonalService(
  plan: PersonalServicePlan,
  activate: boolean,
): Promise<void> {
  if (activate) {
    await runPersonalServiceCommands(plan.deactivateCommands);
  }
  await rm(plan.installPath, { force: true });
  if (activate) {
    await runPersonalServiceCommands(plan.postUninstallCommands);
  }
}

async function runPersonalServiceCommands(
  commands: readonly PersonalServiceCommand[],
): Promise<void> {
  for (const command of commands) {
    await runProcessCommand(command);
  }
}

async function runProcessCommand(command: PersonalServiceCommand): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command.command, [...command.args], {
      stdio: "inherit",
      env: process.env,
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(
        new Error(
          `${command.command} exited with code ${String(code)} signal ${String(signal ?? "")}`,
        ),
      );
    });
  });
}

function printPersonalServicePlan(
  plan: PersonalServicePlan,
  options: { readonly json: boolean; readonly action: string; readonly activated?: boolean },
): void {
  if (options.json) {
    writeJson({
      action: options.action,
      activated: options.activated ?? false,
      service: plan,
    });
    return;
  }
  process.stdout.write(
    [
      formatPersonalServicePlan(plan),
      `  action: ${options.action}`,
      `  activated: ${options.activated ? "yes" : "no"}`,
    ].join("\n") + "\n",
  );
}

function printPersonalHealthReport(report: PersonalHealthReport, json: boolean): void {
  if (json) {
    writeJson({ health: report });
    return;
  }
  process.stdout.write(`${formatPersonalHealthReport(report)}\n`);
}

async function applyPersonalRecoveryPlan(
  recovery: PersonalRecoveryPlan,
  context: PersonalHealthContext,
  options: { readonly activateService: boolean },
): Promise<string[]> {
  const applied: string[] = [];
  let installedService = false;

  for (const action of recovery.actions) {
    if (action.mode !== "automatic") {
      continue;
    }
    if (action.kind === "service.install") {
      if (context.servicePlan === undefined) {
        continue;
      }
      await installPersonalService(context.servicePlan, options.activateService);
      installedService = true;
      applied.push(action.id);
      if (options.activateService) {
        applied.push("service.activate");
      }
      continue;
    }
    if (action.kind === "service.activate") {
      if (context.servicePlan === undefined || installedService) {
        continue;
      }
      await runPersonalServiceCommands(context.servicePlan.activateCommands);
      applied.push(action.id);
    }
  }

  return applied;
}

function printPersonalRecoveryPlan(
  recovery: PersonalRecoveryPlan,
  options: { readonly json: boolean; readonly apply: boolean; readonly applied: readonly string[] },
): void {
  if (options.json) {
    writeJson({
      apply: options.apply,
      applied: options.applied,
      recovery,
    });
    return;
  }
  process.stdout.write(
    [
      formatPersonalRecoveryPlan(recovery),
      `Apply: ${options.apply ? "yes" : "no"}`,
      options.applied.length
        ? `Applied: ${options.applied.join(", ")}`
        : options.apply
          ? "Applied: nothing applied (no automatic action in this plan could run)"
          : undefined,
    ]
      .filter((line): line is string => line !== undefined)
      .join("\n") + "\n",
  );
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if (isMissingFileError(error)) {
      return false;
    }
    throw error;
  }
}

async function probePersonalServerHealth(
  serverUrl: string,
  timeoutMs: number,
): Promise<PersonalServerProbe> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  try {
    const response = await fetch(new URL("/health", serverUrl), { signal: controller.signal });
    return {
      checked: true,
      ok: response.ok,
      status: response.status,
    };
  } catch (error) {
    return {
      checked: true,
      ok: false,
      error: maskCaughtErrorText(error, errorMessage(error)),
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function worker(args: string[]): Promise<number> {
  // Project-local capabilities: a spec may name tools/skills the PROJECT owns. Declared ones are
  // merged in (stubs, explicitly labelled); anything undeclared still blocks. See project-capabilities.ts.
  const capabilities = await projectRuntimeCapabilities(args);
  const provider = createProvider(args);
  const swarmUrl = valueAfter(args, "--swarm");
  if (swarmUrl) {
    return swarmWorker(args, provider, swarmUrl);
  }
  const serverUrl = valueAfter(args, "--server") ?? valueAfter(args, "--server-url");
  if (serverUrl) {
    return remoteWorker(args, provider, serverUrl);
  }

  const runStorePath = valueAfter(args, "--run-store") ?? ".omega/runs.json";
  const trace = new InMemoryTraceSink();
  const repairPolicies = selectRunContextRepairPolicies(args);
  if (repairPolicies === null) return 1;
  const runMcp = await import("./run-mcp.js"),
    store = await durableRunStoreFromPath(runStorePath); // one run store, shared by the controller and the stored-mode read
  const explicitCapabilitiesPath = valueAfter(args, "--capabilities");
  const queuedRuns = await store.list("queued");
  const workerCapabilities = await resolveWorkerCapabilitiesForQueuedRuns({
    base: capabilities,
    explicitCapabilitiesPath,
    runStorePath,
    queuedRuns,
  });
  const missingContext = await preflightWorkerQueuedCapabilities({
    queuedRuns,
    capabilities: workerCapabilities,
    runStorePath,
    args,
    runMcp,
  });
  if (missingContext !== undefined && missingContext.blockedRuns < queuedRuns.length) {
    // Other queued runs can still run: name the undeclared ones and keep draining (one bad run must not block the queue).
    process.stderr.write(`${missingContext.warning}\n${missingContext.hint}\n`);
  } else if (missingContext !== undefined) {
    if (hasFlag(args, "--json")) {
      writeJson({
        store: runStorePath,
        provider: provider.id,
        dispatched: 0,
        stoppedReason: "missing_project_capabilities",
        error: missingContext.message,
        missing: missingContext.missing,
        hint: missingContext.hint,
      });
    } else {
      process.stderr.write(`${missingContext.message}\n${missingContext.hint}\n`);
    }
    return 2;
  }
  const runtime = new OmegaRuntime({
    providers: workerProviders(args, provider.provider).reduce(
      (registry, each) => registry.register(each),
      new ProviderRegistry(),
    ), // also under the --model value (worker-provider-alias.ts)
    memory: runMemoryStoreFromArgs(args),
    trace: teeWithDefaultTraceEgress(trace),
    ...workerCapabilities,
    ...runContextRepairPolicyOptions(repairPolicies, args),
    maxTurns: maxTurnsArg(args, DEFAULT_CLI_RUN_MAX_TURNS),
  });
  // User-scope `omega mcp` servers start the first time a claimed run's spec names a tool nothing else provides; the worker's `--no-mcp`, or a run saved with `omega run --no-mcp`, starts none.
  const mcp = runMcp.bridgeWorkerMcpServers(args, workerCapabilities.tools);
  if (mcp !== undefined) {
    const baseRun = runtime.run.bind(runtime);
    runtime.run = (async (
      agent: AgentSpec,
      input: Parameters<typeof runtime.run>[1],
      options?: Parameters<typeof runtime.run>[2],
    ) => {
      if (await runMcp.storedRunMcpOffFor(store, input)) mcp.refuseBridged(agent);
      else await mcp.ensure(agent); // a stored --no-mcp narrows this run: connect nothing, refuse tools bridged for earlier runs
      return baseRun(agent, input, options);
    }) as typeof runtime.run;
  }
  const controller = new DurableRunController({
    runtime,
    trace: teeWithDefaultTraceEgress(trace),
    store,
  });
  const watch = hasFlag(args, "--watch");
  const maxRuns = optionalInt(args, "--max-runs") ?? (watch ? undefined : 1);
  const idle = workerIdleTimeout(args, watch);
  const recoverStaleAfterMs = optionalInt(args, "--recover-stale-after-ms");
  const workerRunner = new DurableRunWorker({
    controller,
    workerId: valueAfter(args, "--worker-id") ?? `omega-worker-${process.pid}`,
    pollIntervalMs: optionalInt(args, "--poll-ms") ?? 1000,
    idleTimeoutMs: idle.ms,
    ...(maxRuns !== undefined ? { maxRuns } : {}),
    ...(recoverStaleAfterMs !== undefined ? { recoverStaleAfterMs } : {}),
    metadata: {
      provider: provider.id,
      source: "omega-cli-worker",
    },
  });
  const drained = await workerRunner.run().finally(() => mcp?.close());
  // A zero timeout is how a one-shot worker stops at its first empty poll; report that as "idle",
  // not as a timeout the caller never set.
  const result: DurableRunWorkerResult =
    !idle.explicit && drained.stoppedReason === "idle-timeout"
      ? { ...drained, stoppedReason: "idle" }
      : drained;

  // The process exit code must agree with what was drained: a claimed run that FAILED is not a
  // successful worker invocation, however cleanly the loop itself exited (OMEGA-QA-013).
  const verdict = workerExitVerdict({
    runs: result.runs,
    dispatched: result.dispatched,
    failOnIdle: hasFlag(args, "--fail-on-idle"),
  });
  const stale =
    result.dispatched === 0
      ? await store.list("running").then(
          (running) =>
            staleRunningReport({
              running,
              nowMs: Date.now(),
              argv: args,
              failOnIdle: hasFlag(args, "--fail-on-idle"),
              ...(recoverStaleAfterMs !== undefined ? { recoverStaleAfterMs } : {}),
            }),
          () => undefined,
        )
      : undefined; // nothing claimable while runs sit `running` (their worker killed, say): count them, name one, and print the command that takes it over
  printWorkerResult({
    path: runStorePath,
    providerId: provider.id,
    result: withWorkerRunAdvice(result, provider.id),
    traceEvents: trace.events.length,
    json: hasFlag(args, "--json"),
    verdict,
    stale,
  });

  return verdict.code;
}

/**
 * How long `omega worker` keeps polling an empty queue, local or remote.
 *
 * `--idle-timeout-ms N` wins when given: the worker stops at the first empty poll N ms or more after
 * it started. Without it, a one-shot worker (no `--watch`) drains up to `--max-runs` runs and stops at
 * the first empty poll (timeout 0), and `--watch` keeps polling until `--max-runs` is reached or the
 * process is stopped (no timeout). The library default stops on an empty poll only when neither
 * `maxRuns` nor `idleTimeoutMs` is set, which made a one-shot worker poll forever and `--watch` exit
 * at once (F-005).
 */
function workerIdleTimeout(
  args: string[],
  watch: boolean,
): { readonly ms: number; readonly explicit: boolean } {
  const explicit = optionalInt(args, "--idle-timeout-ms");
  if (explicit !== undefined) {
    return { ms: explicit, explicit: true };
  }
  return { ms: watch ? Number.POSITIVE_INFINITY : 0, explicit: false };
}

async function swarmWorker(
  args: string[],
  provider: ProviderSetup,
  serverUrl: string,
): Promise<number> {
  const capabilities = await projectRuntimeCapabilities(args);
  const normalizedServerUrl = normalizeServerUrl(serverUrl);
  const auth = swarmAuthFromArgs(args);
  const workerId = valueAfter(args, "--worker-id") ?? `omega-swarm-worker-${process.pid}`;
  const slots = optionalInt(args, "--slots") ?? 1;
  const maxRuns = optionalInt(args, "--max-runs");
  const watch = hasFlag(args, "--watch");
  const labels = swarmLabelsFromArgs(args);
  const result = await runSwarmWorker({
    serverUrl: normalizedServerUrl,
    auth,
    workerId,
    slots,
    labels,
    ...(valueAfter(args, "--swarm-id") !== undefined
      ? { swarmId: valueAfter(args, "--swarm-id")! }
      : {}),
    ...(maxRuns !== undefined ? { maxRuns } : {}),
    ...(watch ? { watch: true } : {}),
    ...(optionalInt(args, "--idle-timeout-ms") !== undefined
      ? { idleTimeoutMs: optionalInt(args, "--idle-timeout-ms")! }
      : {}),
    ...(optionalInt(args, "--lease-ttl-ms") !== undefined
      ? { leaseTtlMs: optionalInt(args, "--lease-ttl-ms")! }
      : {}),
    ...(optionalInt(args, "--poll-ms") !== undefined
      ? { pollTimeoutMs: optionalInt(args, "--poll-ms")! }
      : {}),
    runTask: (lease, signal, progress) =>
      runSwarmTask(args, provider, capabilities, lease, signal, progress),
  });
  printSwarmWorkerResult(result, hasFlag(args, "--json"));
  return result.runs.some((run) => run.status !== "completed") ? 1 : 0;
}

async function runSwarmTask(
  args: string[],
  provider: ProviderSetup,
  capabilities: Awaited<ReturnType<typeof projectRuntimeCapabilities>>,
  lease: SwarmWorkLease,
  signal: AbortSignal,
  progress: (value: OmegaSwarmWorkerProgress) => void,
): Promise<SwarmWorkerTaskResult> {
  const payload = lease.item.payload;
  const task =
    typeof payload.task === "string"
      ? payload.task
      : typeof payload.objective === "string"
        ? payload.objective
        : undefined;
  const requestedBinary =
    valueAfter(args, "--claude-bin") ??
    (typeof payload.command === "string" && payload.command === "claude"
      ? payload.command
      : undefined);
  if (task !== undefined || requestedBinary !== undefined) {
    if (task === undefined) throw new Error("A swarm code-worker item requires a task.");
    const lookup = findClaudeCodeBinary(
      requestedBinary !== undefined ? { explicitPath: requestedBinary } : {},
    );
    if (!lookup.ok) throw new Error(lookup.reason);
    const maxTurns = optionalInt(args, "--max-turns");
    const permissionMode = valueAfter(args, "--permission-mode");
    const run = await runClaudeCodeWorker({
      binary: lookup.path,
      task,
      cwd: typeof payload.cwd === "string" ? payload.cwd : process.cwd(),
      signal,
      ...(valueAfter(args, "--model") !== undefined ? { model: valueAfter(args, "--model")! } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      ...(permissionMode !== undefined
        ? {
            permissionMode: permissionMode as
              | "default"
              | "plan"
              | "dontAsk"
              | "acceptEdits"
              | "bypassPermissions",
          }
        : {}),
      allowAcceptEdits: hasFlag(args, "--allow-accept-edits"),
      allowBypassPermissions: hasFlag(args, "--allow-bypass-permissions"),
      onProgress: ({ line }) => progress({ status: "running", lastLine: line }),
    });
    return {
      result: { kind: "code-worker", run: JSON.parse(JSON.stringify(run)) as JsonObject },
      transcript: JSON.stringify(run),
    };
  }

  if (isJsonObject(payload.agent)) {
    const agent = parseAgentSpec(payload.agent);
    const runtime = new OmegaRuntime({
      providers: providerRegistryForAgent(provider.provider, agent),
      memory: new InMemoryMemoryStore(),
      trace: teeWithDefaultTraceEgress(new InMemoryTraceSink()),
      ...capabilities,
      maxTurns: maxTurnsArg(args, DEFAULT_CLI_RUN_MAX_TURNS),
    });
    const input = isJsonObject(payload.input)
      ? payload.input
      : { input: task ?? `Execute swarm work item ${lease.item.id}.` };
    const output = await runtime.run(agent, input as unknown as Parameters<typeof runtime.run>[1]);
    return {
      result: { kind: "harness", output: JSON.parse(JSON.stringify(output)) as JsonObject },
      transcript: JSON.stringify(output),
    };
  }

  throw new Error("Swarm work item has no supported task or agent payload.");
}

async function remoteWorker(
  args: string[],
  provider: ProviderSetup,
  serverUrl: string,
): Promise<number> {
  // Project-local capabilities: a spec may name tools/skills the PROJECT owns. Declared ones are
  // merged in (stubs, explicitly labelled); anything undeclared still blocks. See project-capabilities.ts.
  const capabilities = await projectRuntimeCapabilities(args);
  const trace = new InMemoryTraceSink();
  const refused = refuseLocalWorkerRunFlags(args);
  if (refused !== undefined) return refused;
  const normalizedServerUrl = normalizeServerUrl(serverUrl);
  const auth = serverAuthFromArgs(args);
  const workerId = valueAfter(args, "--worker-id") ?? `omega-worker-${process.pid}`;
  const watch = hasFlag(args, "--watch");
  const maxRuns = optionalInt(args, "--max-runs") ?? (watch ? undefined : 1);
  const pollIntervalMs = optionalInt(args, "--poll-ms") ?? 1000;
  const idle = workerIdleTimeout(args, watch);
  const recoverStaleAfterMs = optionalInt(args, "--recover-stale-after-ms");
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const runs: JsonObject[] = [];
  let idlePolls = 0;
  let stoppedReason: RemoteWorkerResult["stoppedReason"] = "idle";

  while (true) {
    const claimed = await claimRemoteRun(normalizedServerUrl, auth, {
      workerId,
      ...(recoverStaleAfterMs !== undefined ? { recoverStaleAfterMs } : {}),
      metadata: {
        provider: provider.id,
        source: "omega-cli-remote-worker",
      },
    });

    if (!claimed) {
      idlePolls += 1;
      if (Date.now() - startedAtMs >= idle.ms) {
        stoppedReason = idle.explicit ? "idle-timeout" : "idle";
        break;
      }
      await sleep(pollIntervalMs);
      continue;
    }

    idlePolls = 0;
    try {
      const runtime = new OmegaRuntime({
        providers: providerRegistryForAgent(provider.provider, claimed.agent),
        memory: new InMemoryMemoryStore(),
        trace: teeWithDefaultTraceEgress(trace),
        ...capabilities,
        maxTurns: maxTurnsArg(args, DEFAULT_CLI_RUN_MAX_TURNS),
      });
      const output = await runtime.run(claimed.agent, {
        ...claimed.input,
        sessionId: claimed.sessionId,
        metadata: {
          ...(claimed.input.metadata ?? {}),
          durableRunId: claimed.id,
          durableTraceId: claimed.traceId,
          workerId,
        },
      });
      const completed = await completeRemoteRun(normalizedServerUrl, auth, claimed.id, output, {
        completedByWorkerId: workerId,
        provider: provider.id,
      });
      runs.push(completed);
    } catch (error) {
      const failed = await failRemoteRun(
        normalizedServerUrl,
        auth,
        claimed.id,
        error instanceof Error ? error.message : String(error),
        {
          failedByWorkerId: workerId,
          provider: provider.id,
        },
      );
      runs.push(failed);
    }

    if (maxRuns !== undefined && runs.length >= maxRuns) {
      stoppedReason = "max-runs";
      break;
    }
  }

  const endedAtMs = Date.now();
  const result: RemoteWorkerResult = {
    workerId,
    serverUrl: normalizedServerUrl,
    providerId: provider.id,
    dispatched: runs.length,
    idlePolls,
    startedAt,
    endedAt: new Date(endedAtMs).toISOString(),
    durationMs: endedAtMs - startedAtMs,
    stoppedReason,
    runs,
  };

  const verdict = workerExitVerdict({
    runs: runs as ReadonlyArray<{ readonly id?: unknown; readonly status?: unknown }>,
    dispatched: result.dispatched,
    failOnIdle: hasFlag(args, "--fail-on-idle"),
  });

  printRemoteWorkerResult({
    result,
    traceEvents: trace.events.length,
    json: hasFlag(args, "--json"),
    verdict,
  });

  return verdict.code;
}

async function evalSpec(args: string[]): Promise<number> {
  // Project-local capabilities: a spec may name tools/skills the PROJECT owns. Declared ones are
  // merged in (stubs, explicitly labelled); anything undeclared still blocks. See project-capabilities.ts.
  const capabilities = await projectRuntimeCapabilities(args);
  const specPath = valueAfter(args, "--spec") ?? "omega.agent.json";
  const suitePath = valueAfter(args, "--suite") ?? args[0];
  if (!suitePath) {
    throw new Error("Usage: omega eval --spec omega.agent.json --suite omega.eval.json");
  }

  const agent = parseAgentSpec(JSON.parse(await readEvalInputFile(specPath, "spec")));
  const suite = parseEvalSuite(JSON.parse(await readEvalInputFile(suitePath, "suite")));
  const provider = createProvider(args);
  const keyToMask = evalKeyToMask(args); // the key it sends, for masking only (fi-sec r9 P3 a)
  let modelCallFix: EvalModelCallFixContext | undefined; // for the Fix line after a 401 or 403 (UX walk E5/E6)
  if (valueAfter(args, "--provider") === "chat-completions") {
    // said before the first case: without a key every case ends in the same refusal
    const keyVariable = valueAfter(args, "--api-key-env") ?? "OMEGA_MODEL_API_KEY";
    const keySent = Boolean(process.env[keyVariable]);
    if (!keySent)
      process.stderr.write(
        `Warning: ${environmentVariableNameForMessage(keyVariable)} is not set; sending requests without a key.\n`,
      );
    const baseUrl = valueAfter(args, "--base-url");
    modelCallFix = { keyVariable, keySent, ...(baseUrl !== undefined ? { baseUrl } : {}) };
  }
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider.provider),
    memory: new InMemoryMemoryStore(),
    trace: teeWithDefaultTraceEgress(trace),
    ...capabilities,
    maxTurns: optionalInt(args, "--max-turns") ?? DEFAULT_CLI_RUN_MAX_TURNS,
  });
  const repeats = valueAfter(args, "--repeats");
  const concurrency = valueAfter(args, "--concurrency");
  const result = await new EvalRunner({ runtime, agent }).runSuite(suite, {
    ...(repeats !== undefined ? { repeats: Number(repeats) } : {}),
    ...(concurrency !== undefined ? { concurrency: Number(concurrency) } : {}),
  });
  const traceOut = valueAfter(args, "--trace-out");
  if (traceOut) {
    await mkdir(path.dirname(traceOut), { recursive: true });
    await writeFile(traceOut, `${JSON.stringify(trace.events, null, 2)}\n`, "utf8");
  }
  const regression = await writeRegressionSuite(args, result, {
    sourceSpecPath: specPath,
    sourceSuitePath: suitePath,
    provider: provider.id,
  });
  const recorded = await recordEvalRunFromArgs(args, {
    suite,
    agent,
    result,
    metadata: { specPath, suitePath, provider: provider.id },
  });

  printEvalResult({
    providerId: provider.id,
    providerLabel: provider.label ?? provider.id, // the text names the route and model; --json keeps the id
    agentName: agent.name,
    specPath,
    suitePath,
    result,
    json: hasFlag(args, "--json"),
    ...(recorded !== undefined ? { recorded } : {}),
    ...(traceOut !== undefined ? { traceOut } : {}),
    ...(regression !== undefined ? { regression } : {}),
    ...(modelCallFix !== undefined ? { modelCallFix } : {}),
    ...(keyToMask !== undefined ? { keyToMask } : {}),
  });
  if (result.caseResults.some((caseResult) => caseResult.output.stopReason === "turn_limit"))
    process.stderr.write(
      turnLimitHint(optionalInt(args, "--max-turns") ?? DEFAULT_CLI_RUN_MAX_TURNS),
    );

  return finishEvalSuiteRun(args, result, (text) =>
    maskEchoedValue(redactWithKnownValues(withEvalKeyMasked(text, keyToMask))),
  ); // --junit, then 0 or 1 (with --fail-on-regression: 0, 1, or 3 for an errored run)
}

async function simulateSpec(args: string[]): Promise<number> {
  // Project-local capabilities: a spec may name tools/skills the PROJECT owns. Declared ones are
  // merged in (stubs, explicitly labelled); anything undeclared still blocks. See project-capabilities.ts.
  const capabilities = await projectRuntimeCapabilities(args);
  const specPath = valueAfter(args, "--spec") ?? "omega.agent.json";
  const scenarioPath = valueAfter(args, "--scenario") ?? args[0];
  if (!scenarioPath) {
    throw new Error(
      "Usage: omega simulate --spec omega.agent.json --scenario omega.simulation.json",
    );
  }

  const agent = parseAgentSpec(JSON.parse(await readFile(specPath, "utf8")));
  const scenario = parseSimulationScenario(JSON.parse(await readFile(scenarioPath, "utf8")));
  const provider = createProvider(args);
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider.provider),
    memory: new InMemoryMemoryStore(),
    trace: teeWithDefaultTraceEgress(trace),
    ...capabilities,
    maxTurns: optionalInt(args, "--max-turns") ?? DEFAULT_CLI_RUN_MAX_TURNS,
  });
  const result = await new SimulationRunner({ runtime, agent }).runScenario(scenario);
  const traceOut = valueAfter(args, "--trace-out");
  if (traceOut) {
    await mkdir(path.dirname(traceOut), { recursive: true });
    await writeFile(traceOut, `${JSON.stringify(trace.events, null, 2)}\n`, "utf8");
  }

  printSimulationResult({
    providerId: provider.id,
    specPath,
    scenarioPath,
    result,
    json: hasFlag(args, "--json"),
    ...(traceOut !== undefined ? { traceOut } : {}),
  });

  return result.passed ? 0 : 1;
}

async function optimizeSpec(args: string[]): Promise<number> {
  // Project-local capabilities: a spec may name tools/skills the PROJECT owns. Declared ones are
  // merged in (stubs, explicitly labelled); anything undeclared still blocks. See project-capabilities.ts.
  const generate = hasFlag(args, "--generate")
    ? (await import("./optimize-generate-command.js")).optimizeGenerateBoundsFromArgs(args)
    : undefined;
  if (generate !== undefined && !generate.ok) {
    process.stderr.write(`${generate.message}\n`);
    return 2;
  }
  const repeatsOptions = evalRepeatsFromArgs(args);
  const capabilities = await projectRuntimeCapabilities(args); // --repeats first: a bad value reads no file
  const planPath =
    valueAfter(args, "--plan") ??
    firstPositionalArg(args, [
      "--plan",
      "--repeats",
      "--trace-out",
      "--selected-out",
      "--provider",
      "--provider-id",
      "--base-url",
      "--model",
      "--api-key-env",
      "--max-output-tokens",
      "--max-turns",
      "--capabilities",
      "--spec",
      ...(generate?.ok ? generate.valueFlags : []),
    ]);
  if (!planPath) {
    throw new Error("Usage: omega optimize --plan omega.optimize.json");
  }

  const provider = createProvider(args);
  const plan = await loadOptimizationPlan(planPath);
  const trace = new InMemoryTraceSink();
  if (generate?.ok)
    return (await import("./optimize-generate-command.js")).optimizeGenerateSpec({
      args,
      planPath,
      plan,
      bounds: generate.bounds,
      providerId: provider.id,
      proposer: provider.provider,
      ...repeatsOptions,
      trace: teeWithDefaultTraceEgress(trace),
      traceEvents: trace,
      runtimeFactory: () =>
        new OmegaRuntime({
          providers: new ProviderRegistry().register(provider.provider),
          memory: new InMemoryMemoryStore(),
          trace: teeWithDefaultTraceEgress(trace),
          ...capabilities,
          maxTurns: optionalInt(args, "--max-turns") ?? DEFAULT_CLI_RUN_MAX_TURNS,
        }),
    });
  const result = await new AgentOptimizer({
    candidates: plan.candidates,
    evalSuites: plan.evalSuites,
    ...repeatsOptions,
    simulationScenarios: plan.simulationScenarios,
    ...(plan.constraints !== undefined ? { constraints: plan.constraints } : {}),
    trace: teeWithDefaultTraceEgress(trace),
    metadata: {
      ...(plan.metadata ?? {}),
      planPath,
      provider: provider.id,
    },
    runtimeFactory: () =>
      new OmegaRuntime({
        providers: new ProviderRegistry().register(provider.provider),
        memory: new InMemoryMemoryStore(),
        trace: teeWithDefaultTraceEgress(trace),
        ...capabilities,
        maxTurns: optionalInt(args, "--max-turns") ?? DEFAULT_CLI_RUN_MAX_TURNS,
      }),
  }).run();

  const traceOut = valueAfter(args, "--trace-out");
  if (traceOut) {
    await mkdir(path.dirname(traceOut), { recursive: true });
    await writeFile(traceOut, `${JSON.stringify(trace.events, null, 2)}\n`, "utf8");
  }

  const selectedOut = valueAfter(args, "--selected-out");
  if (selectedOut) {
    await mkdir(path.dirname(selectedOut), { recursive: true });
    await writeFile(
      selectedOut,
      `${JSON.stringify(result.selected.candidate.agent, null, 2)}\n`,
      "utf8",
    );
  }

  printOptimizationResult({
    providerId: provider.id,
    planPath,
    result,
    json: hasFlag(args, "--json"),
    ...(traceOut !== undefined ? { traceOut } : {}),
    ...(selectedOut !== undefined ? { selectedOut } : {}),
  });

  return result.selected.passed ? 0 : 1;
}

async function loadOptimizationPlan(planPath: string): Promise<OptimizationPlan> {
  const raw = await readPlanJson(planPath, planPath, "Optimization plan");
  if (!isJsonObject(raw)) {
    throw new Error("Optimization plan must be an object.");
  }

  const planDir = path.dirname(path.resolve(planPath));
  const rawCandidates = raw.candidates;
  if (!Array.isArray(rawCandidates) || rawCandidates.length === 0) {
    throw new Error("Optimization plan requires at least one candidate.");
  }

  const candidates: AgentOptimizationCandidate[] = [];
  for (const [index, rawCandidate] of rawCandidates.entries()) {
    if (!isJsonObject(rawCandidate)) {
      throw new Error(`Optimization candidate must be an object: $.candidates[${index}]`);
    }
    const id = typeof rawCandidate.id === "string" ? rawCandidate.id : `candidate-${index}`;
    const agent = await loadCandidateAgent(rawCandidate, planDir, index);
    candidates.push({
      id,
      agent,
      ...(typeof rawCandidate.description === "string"
        ? { description: rawCandidate.description }
        : {}),
      ...(isJsonObject(rawCandidate.metadata) ? { metadata: rawCandidate.metadata } : {}),
    });
  }

  const evalSuites = await Promise.all(
    stringArray(raw.evalSuites).map(async (filePath) =>
      parseEvalSuite(
        await readPlanJson(resolvePlanReference(planDir, filePath), filePath, "Eval suite"),
      ),
    ),
  );
  const simulationScenarios = await Promise.all(
    stringArray(raw.simulationScenarios).map((filePath) =>
      loadSimulationScenario(resolvePlanReference(planDir, filePath)),
    ),
  );

  if (evalSuites.length === 0 && simulationScenarios.length === 0) {
    throw new Error("Optimization plan requires at least one eval suite or simulation scenario.");
  }

  return {
    ...(typeof raw.id === "string" ? { id: raw.id } : {}),
    candidates,
    evalSuites,
    simulationScenarios,
    ...(isJsonObject(raw.constraints)
      ? { constraints: raw.constraints as AgentOptimizationConstraints }
      : {}),
    ...(isJsonObject(raw.metadata) ? { metadata: raw.metadata } : {}),
  };
}

async function loadWorkflowOptimizationPlan(planPath: string): Promise<WorkflowOptimizationPlan> {
  const raw = JSON.parse(await readFile(planPath, "utf8")) as unknown;
  if (!isJsonObject(raw)) {
    throw new Error("Workflow optimization plan must be an object.");
  }

  const planDir = path.dirname(path.resolve(planPath));
  const rawCandidates = raw.candidates;
  if (!Array.isArray(rawCandidates) || rawCandidates.length === 0) {
    throw new Error("Workflow optimization plan requires at least one candidate.");
  }

  const commonAgents = await loadWorkflowOptimizationAgents(raw.agents, planDir, "$.agents");
  const candidates: WorkflowOptimizationCandidate[] = [];
  for (const [index, rawCandidate] of rawCandidates.entries()) {
    if (!isJsonObject(rawCandidate)) {
      throw new Error(`Workflow optimization candidate must be an object: $.candidates[${index}]`);
    }
    const agents = await loadWorkflowOptimizationAgents(
      rawCandidate.agents,
      planDir,
      `$.candidates[${index}].agents`,
    );
    const mergedAgents = mergeAgents(commonAgents, agents);
    const candidate: WorkflowOptimizationCandidate = {
      id: typeof rawCandidate.id === "string" ? rawCandidate.id : `candidate-${index}`,
      workflow: await loadCandidateWorkflow(rawCandidate, planDir, index),
      ...(mergedAgents.length ? { agents: mergedAgents } : {}),
      ...(typeof rawCandidate.description === "string"
        ? { description: rawCandidate.description }
        : {}),
      ...(isJsonObject(rawCandidate.metadata) ? { metadata: rawCandidate.metadata } : {}),
    };
    candidates.push(candidate);
  }

  const evalSuites = await loadWorkflowEvalSuitesFromPlan(
    raw.workflowEvalSuites ?? raw.evalSuites ?? raw.suites,
    planDir,
  );
  if (evalSuites.length === 0) {
    throw new Error("Workflow optimization plan requires at least one workflow eval suite.");
  }

  return {
    ...(typeof raw.id === "string" ? { id: raw.id } : {}),
    candidates,
    evalSuites,
    ...(isJsonObject(raw.constraints)
      ? { constraints: raw.constraints as WorkflowOptimizationConstraints }
      : {}),
    ...(isJsonObject(raw.communicationProfile)
      ? {
          communicationProfile:
            raw.communicationProfile as WorkflowCommunicationOptimizationProfile,
        }
      : {}),
    ...(isJsonObject(raw.metadata) ? { metadata: raw.metadata } : {}),
  };
}

async function loadShipCockpitRouteDispatchOptimizationPlan(planPath: string): Promise<JsonObject> {
  const raw = JSON.parse(await readFile(planPath, "utf8")) as unknown;
  const candidate = shipCockpitRouteDispatchOptimizationPlanCandidate(raw);
  if (!isJsonObject(candidate)) {
    throw new Error(`Ship cockpit route-dispatch optimization plan must be an object: ${planPath}`);
  }
  return candidate;
}

function shipCockpitRouteDispatchOptimizationPlanCandidate(value: unknown): unknown {
  if (!isJsonObject(value)) {
    return value;
  }
  if (isJsonObject(value.shipCockpitRouteDispatchPlan)) {
    return value.shipCockpitRouteDispatchPlan;
  }
  if (isJsonObject(value.result) && isJsonObject(value.result.shipCockpitRouteDispatchPlan)) {
    return value.result.shipCockpitRouteDispatchPlan;
  }
  if (isJsonObject(value.scorecard) && isJsonObject(value.scorecard.shipCockpitRouteDispatchPlan)) {
    return value.scorecard.shipCockpitRouteDispatchPlan;
  }
  if (isJsonObject(value.report) && isJsonObject(value.report.shipCockpitRouteDispatchPlan)) {
    return value.report.shipCockpitRouteDispatchPlan;
  }
  return value;
}

async function loadWorkflowEvalResultReference(filePath: string): Promise<WorkflowEvalSuiteResult> {
  const raw = JSON.parse(await readFile(filePath, "utf8")) as unknown;
  return parseWorkflowEvalSuiteResultPortable(raw, filePath);
}

function workflowCommunicationOptimizationStrictnessFromArg(
  value: string | undefined,
): WorkflowCommunicationOptimizationStrictness | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "conservative" || value === "balanced" || value === "aggressive") {
    return value;
  }
  throw new Error("--strictness must be conservative, balanced, or aggressive.");
}

function workflowCommunicationPolicyStatusFromArg(
  value: string | undefined,
): WorkflowCommunicationPolicyStatus | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    value === "candidate" ||
    value === "accepted" ||
    value === "promoted" ||
    value === "retired"
  ) {
    return value;
  }
  throw new Error("--status must be candidate, accepted, promoted, or retired.");
}

function workflowCommunicationPolicyPromotionStatusFromArg(
  value: string | undefined,
): WorkflowCommunicationPolicyPromotionStatus | undefined {
  const status = workflowCommunicationPolicyStatusFromArg(value);
  if (status === undefined || status === "accepted" || status === "promoted") {
    return status;
  }
  throw new Error("--status must be accepted or promoted for promote-from-optimization.");
}

async function workflowCommunicationPolicyRecordFromSelector(
  selector: string,
  storePath: string,
): Promise<WorkflowCommunicationPolicyRecord> {
  const store = new FileWorkflowCommunicationPolicyStore(storePath);
  const record =
    selector === "latest"
      ? await store.latest()
      : ((await store.get(selector)) ?? (await store.latest(selector)));
  if (record === undefined) {
    throw new Error(
      `Workflow communication policy not found: ${workflowApprovalDisplayText(String(selector))}`,
    );
  }
  return record;
}

function workflowCommunicationProfileFromJson(
  value: unknown,
  label: string,
): WorkflowCommunicationOptimizationProfile {
  if (!isJsonObject(value)) {
    throw new Error(
      `Workflow communication profile must be an object: ${workflowApprovalDisplayText(String(label))}`,
    );
  }
  return JSON.parse(JSON.stringify(value)) as WorkflowCommunicationOptimizationProfile;
}

function adaptiveWorkflowCommunicationOptimizationFromJson(
  value: unknown,
  label: string,
): ReturnType<typeof createAdaptiveWorkflowCommunicationOptimizationProfile> {
  const candidate = isJsonObject(value) && isJsonObject(value.result) ? value.result : value;
  if (
    !isJsonObject(candidate) ||
    typeof candidate.id !== "string" ||
    !isJsonObject(candidate.profile) ||
    !Array.isArray(candidate.recommendations) ||
    !Array.isArray(candidate.sourceEvalResultIds) ||
    typeof candidate.evidenceCount !== "number"
  ) {
    throw new Error(
      `Adaptive workflow communication optimization must be a result object: ${label}`,
    );
  }
  return JSON.parse(JSON.stringify(candidate)) as ReturnType<
    typeof createAdaptiveWorkflowCommunicationOptimizationProfile
  >;
}

function workflowOptimizationResultFromJson(
  value: unknown,
  label: string,
): WorkflowOptimizationResult {
  const candidate = isJsonObject(value) && isJsonObject(value.result) ? value.result : value;
  if (
    isJsonObject(candidate) &&
    typeof candidate.id === "string" &&
    typeof candidate.accepted === "boolean" &&
    isJsonObject(candidate.selected) &&
    isJsonObject(candidate.baseline)
  ) {
    return JSON.parse(JSON.stringify(candidate)) as WorkflowOptimizationResult;
  }
  if (
    isJsonObject(candidate) &&
    typeof candidate.id === "string" &&
    typeof candidate.accepted === "boolean" &&
    typeof candidate.selectedCandidateId === "string" &&
    typeof candidate.selectedWorkflowId === "string" &&
    typeof candidate.baselineCandidateId === "string" &&
    typeof candidate.baselineWorkflowId === "string"
  ) {
    return workflowOptimizationResultFromSummary(candidate);
  }
  throw new Error(
    `Workflow optimization result must be a result object: ${workflowApprovalDisplayText(String(label))}`,
  );
}

function workflowOptimizationResultFromSummary(value: JsonObject): WorkflowOptimizationResult {
  const candidates = Array.isArray(value.candidates) ? value.candidates.filter(isJsonObject) : [];
  const selectedCandidateId = value.selectedCandidateId as string;
  const selectedWorkflowId = value.selectedWorkflowId as string;
  const baselineCandidateId = value.baselineCandidateId as string;
  const baselineWorkflowId = value.baselineWorkflowId as string;
  const selectedSummary = candidates.find((candidate) => candidate.id === selectedCandidateId);
  const baselineSummary = candidates.find((candidate) => candidate.id === baselineCandidateId);
  const selected = workflowOptimizationCandidateResultFromSummary(
    selectedCandidateId,
    selectedWorkflowId,
    numberFromJson(selectedSummary?.score) ?? numberFromJson(value.selectedScore) ?? 0,
    booleanFromJson(selectedSummary?.passed) ?? true,
    stringArray(selectedSummary?.violations),
    workflowEvalResultsFromOptimizationSummary(selectedSummary?.evals),
  );
  const baseline = workflowOptimizationCandidateResultFromSummary(
    baselineCandidateId,
    baselineWorkflowId,
    numberFromJson(baselineSummary?.score) ?? numberFromJson(value.baselineScore) ?? 0,
    booleanFromJson(baselineSummary?.passed) ?? true,
    stringArray(baselineSummary?.violations),
    workflowEvalResultsFromOptimizationSummary(baselineSummary?.evals),
  );
  return {
    id: value.id as string,
    accepted: value.accepted as boolean,
    selected,
    baseline,
    candidates: candidates.length
      ? candidates.map((candidate) =>
          workflowOptimizationCandidateResultFromSummary(
            typeof candidate.id === "string" ? candidate.id : "candidate",
            typeof candidate.workflowId === "string" ? candidate.workflowId : selectedWorkflowId,
            numberFromJson(candidate.score) ?? 0,
            booleanFromJson(candidate.passed) ?? false,
            stringArray(candidate.violations),
            workflowEvalResultsFromOptimizationSummary(candidate.evals),
          ),
        )
      : [baseline, selected],
    constraints: workflowOptimizationConstraintsFromSummary(value.constraints),
    ...(isJsonObject(value.communicationProfile)
      ? {
          communicationProfile:
            value.communicationProfile as WorkflowCommunicationOptimizationProfile,
        }
      : {}),
    ...(isJsonObject(value.metadata) ? { metadata: value.metadata } : {}),
  };
}

function workflowOptimizationCandidateResultFromSummary(
  candidateId: string,
  workflowId: string,
  score: number,
  passed: boolean,
  violations: readonly string[],
  evalResults: readonly WorkflowEvalSuiteResult[],
): WorkflowOptimizationResult["selected"] {
  return {
    candidate: {
      id: candidateId,
      workflow: {
        id: workflowId,
        name: workflowId,
        nodes: [],
        edges: [],
      },
    },
    score,
    passed,
    evalResults,
    violations,
  };
}

function workflowEvalResultsFromOptimizationSummary(value: unknown): WorkflowEvalSuiteResult[] {
  const values = Array.isArray(value) ? value.filter(isJsonObject) : [];
  return values.map((item) => ({
    id: typeof item.id === "string" ? item.id : "workflow-eval",
    workflowId: typeof item.workflowId === "string" ? item.workflowId : "workflow",
    passed: booleanFromJson(item.passed) ?? false,
    score: numberFromJson(item.score) ?? 0,
    passedCases: booleanFromJson(item.passed) === false ? 0 : 1,
    failedCases: booleanFromJson(item.passed) === false ? 1 : 0,
    caseResults: [],
  }));
}

function workflowOptimizationConstraintsFromSummary(
  value: unknown,
): WorkflowOptimizationResult["constraints"] {
  const raw = isJsonObject(value) ? value : {};
  return {
    minScore: numberFromJson(raw.minScore) ?? 0,
    minImprovement: numberFromJson(raw.minImprovement) ?? 0,
    requireAllPassed: booleanFromJson(raw.requireAllPassed) ?? true,
    maxFailedSuites: numberFromJson(raw.maxFailedSuites) ?? 0,
  };
}

function numberFromJson(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanFromJson(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

async function loadCandidateAgent(
  rawCandidate: JsonObject,
  planDir: string,
  index: number,
): Promise<AgentSpec> {
  if (typeof rawCandidate.spec === "string") {
    return parseAgentSpec(
      JSON.parse(await readFile(resolvePlanReference(planDir, rawCandidate.spec), "utf8")),
    );
  }
  if (rawCandidate.agent !== undefined) {
    return parseAgentSpec(rawCandidate.agent);
  }
  throw new Error(`Optimization candidate requires either spec or agent: $.candidates[${index}]`);
}

async function loadCandidateWorkflow(
  rawCandidate: JsonObject,
  planDir: string,
  index: number,
): Promise<AgentWorkflow> {
  const workflowRef =
    rawCandidate.workflowPath ?? rawCandidate.workflowFile ?? rawCandidate.workflow;
  if (typeof workflowRef === "string") {
    return parseAgentWorkflow(
      JSON.parse(await readFile(resolvePlanReference(planDir, workflowRef), "utf8")),
    );
  }
  if (isJsonObject(workflowRef)) {
    return parseAgentWorkflow(workflowRef);
  }
  throw new Error(
    `Workflow optimization candidate requires workflow, workflowPath, or workflowFile: $.candidates[${index}]`,
  );
}

async function loadEvalSuite(filePath: string): Promise<EvalSuite> {
  return parseEvalSuite(JSON.parse(await readFile(filePath, "utf8")));
}

async function loadWorkflowEvalSuite(filePath: string): Promise<WorkflowEvalSuite> {
  return parseWorkflowEvalSuite(JSON.parse(await readFile(filePath, "utf8")));
}

async function loadWorkflowEvalSuitesFromPlan(
  value: unknown,
  planDir: string,
): Promise<WorkflowEvalSuite[]> {
  if (!Array.isArray(value)) {
    return [];
  }
  const suites: WorkflowEvalSuite[] = [];
  for (const [index, rawSuite] of value.entries()) {
    if (typeof rawSuite === "string") {
      suites.push(
        parseWorkflowEvalSuite(
          await readPlanJson(
            resolvePlanReference(planDir, rawSuite),
            rawSuite,
            "Workflow eval suite",
          ),
        ),
      );
    } else if (isJsonObject(rawSuite)) {
      suites.push(parseWorkflowEvalSuite(rawSuite));
    } else {
      throw new Error(
        `Workflow eval suite reference must be a file path or object: $.evalSuites[${index}]`,
      );
    }
  }
  return suites;
}

async function loadWorkflowOptimizationAgents(
  value: unknown,
  planDir: string,
  pathLabel: string,
): Promise<AgentSpec[]> {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`${pathLabel} must be an array of AgentSpec objects or file paths.`);
  }
  const agents: AgentSpec[] = [];
  for (const [index, rawAgent] of value.entries()) {
    if (typeof rawAgent === "string") {
      agents.push(
        parseAgentSpec(JSON.parse(await readFile(resolvePlanReference(planDir, rawAgent), "utf8"))),
      );
    } else if (isJsonObject(rawAgent)) {
      agents.push(parseAgentSpec(rawAgent));
    } else {
      throw new Error(`${pathLabel}[${index}] must be an AgentSpec object or file path.`);
    }
  }
  return agents;
}

function mergeAgents(
  commonAgents: readonly AgentSpec[],
  candidateAgents: readonly AgentSpec[],
): AgentSpec[] {
  const byId = new Map<string, AgentSpec>();
  for (const agent of commonAgents) {
    byId.set(agent.id, agent);
  }
  for (const agent of candidateAgents) {
    byId.set(agent.id, agent);
  }
  return [...byId.values()];
}

async function loadSimulationScenario(filePath: string): Promise<SimulationScenario> {
  return parseSimulationScenario(JSON.parse(await readFile(filePath, "utf8")));
}

async function writeRegressionSuite(
  args: string[],
  result: EvalSuiteResult,
  metadata: JsonObject,
): Promise<RegressionOutputSummary | undefined> {
  const outputPath = valueAfter(args, "--regression-out");
  if (!outputPath) {
    return undefined;
  }

  const mode = parseRegressionMode(valueAfter(args, "--regression") ?? "failed");
  try {
    const suite = createRegressionSuiteFromEvalResult(result, {
      mode,
      metadata,
    });
    await mkdir(path.dirname(outputPath), { recursive: true });
    await writeFile(outputPath, `${JSON.stringify(suite, null, 2)}\n`, "utf8");
    return {
      path: outputPath,
      mode,
      cases: suite.cases.length,
    };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("No eval cases available")) {
      return {
        path: outputPath,
        mode,
        cases: 0,
        skipped: true,
        reason: maskCaughtErrorText(error, error.message),
      };
    }
    throw error;
  }
}

export async function bench(args: string[]): Promise<number> {
  await loadBenchFamily();
  const command = args[0];
  const commandArgs = args.slice(1);

  if (!command || command === "help" || command === "--help") {
    printBenchHelp();
    return 0;
  }

  if (command === "inspect") {
    await benchInspect(commandArgs);
    return 0;
  }

  if (command === "plan") {
    await benchPlan(commandArgs);
    return 0;
  }

  if (command === "official-plan") {
    return benchOfficialPlanCommand(commandArgs);
  }

  if (command === "official-campaign") {
    return benchOfficialCampaignCommand(commandArgs);
  }

  if (command === "tui-corpus") {
    return runTuiCorpusCommand(commandArgs);
  }

  if (command === "official-run") {
    return benchOfficialRunCommand(commandArgs);
  }

  if (command === "official-resume") {
    return benchOfficialResumeCommand(commandArgs);
  }

  if (command === "official-import") {
    return benchOfficialImportCommand(commandArgs);
  }

  if (command === "official-gate") {
    return benchOfficialGateCommand(commandArgs);
  }

  if (
    command === "bridge-verify" ||
    command === "bridge-verification" ||
    command === "verify-bridge"
  ) {
    return benchBridgeVerifyCommand(commandArgs);
  }

  if (command === "harbor-repair-proof") {
    return benchHarborRepairProofCommand(commandArgs);
  }

  if (command === "self-improvement-import") {
    await benchSelfImprovementImport(commandArgs);
    return 0;
  }

  if (command === "self-improvement-gate") {
    return benchSelfImprovementGate(commandArgs);
  }

  if (command === "sia-plan") {
    return benchSiaPlanCommand(commandArgs);
  }

  if (command === "sia-inspect") {
    return benchSiaInspectCommand(commandArgs);
  }

  if (command === "sia-import") {
    return benchSiaImportCommand(commandArgs);
  }

  if (command === "sia-gate") {
    return benchSiaGateCommand(commandArgs);
  }

  if (command === "tau-plan") {
    return benchTauPlanCommand(commandArgs);
  }

  if (command === "tau-import") {
    return benchTauImportCommand(commandArgs);
  }

  if (command === "tau-gate") {
    return benchTauGateCommand(commandArgs);
  }

  if (command === "policy-presets") {
    return benchPolicyPresetsCommand(commandArgs);
  }

  if (command === "policy-preset") {
    return benchPolicyPresetCommand(commandArgs);
  }

  if (command === "dashboard") {
    return benchDashboardCommand(commandArgs);
  }

  if (command === "attempt-feedback" || command === "strategy-feedback") {
    return benchAttemptFeedbackCommand(commandArgs);
  }

  if (command === "score-loop") {
    return benchScoreLoopCommand(commandArgs);
  }

  if (
    command === "top5-priority-plan" ||
    command === "top5-plan" ||
    command === "terminal-bench-priority"
  ) {
    return benchTop5PriorityPlanCommand(commandArgs);
  }

  if (
    command === "top5-priority-run-next" ||
    command === "top5-run-next" ||
    command === "terminal-bench-priority-run-next"
  ) {
    return benchTop5PriorityRunNextCommand(commandArgs);
  }

  if (
    command === "score-ladder-plan" ||
    command === "terminal-bench-ladder" ||
    command === "tbench-ladder"
  ) {
    return benchScoreLadderPlanCommand(commandArgs);
  }

  if (
    command === "score-ladder-run-chain" ||
    command === "score-ladder-chain" ||
    command === "tbench-ladder-chain"
  ) {
    return benchScoreLadderRunChainCommand(commandArgs);
  }

  if (
    command === "score-ladder-cycle-run" ||
    command === "score-ladder-iterate" ||
    command === "tbench-ladder-iterate"
  ) {
    return benchScoreLadderCycleRunCommand(commandArgs);
  }

  if (command === "score-loop-next" || command === "score-loop-decision") {
    return benchScoreLoopNextCommand(commandArgs);
  }

  if (command === "score-loop-run-next" || command === "score-loop-execute-next") {
    return benchScoreLoopRunNextCommand(commandArgs);
  }

  if (command === "score-loop-run-chain" || command === "score-loop-chain") {
    return benchScoreLoopRunChainCommand(commandArgs);
  }
  if (
    command === "score-loop-repair-chain" ||
    command === "score-loop-repair-run-chain" ||
    command === "repair-chain"
  ) {
    return benchScoreLoopRepairChainCommand(commandArgs);
  }

  if (
    command === "score-loop-repair-cycle-run" ||
    command === "score-loop-repair-iterate" ||
    command === "repair-cycle-run"
  ) {
    return benchScoreLoopRepairCycleRunCommand(commandArgs);
  }
  if (
    command === "score-loop-repair-cycle-compare" ||
    command === "repair-cycle-compare" ||
    command === "score-loop-compare"
  ) {
    return benchScoreLoopRepairCycleCompareCommand(commandArgs);
  }

  if (command === "score-loop-cycle" || command === "score-loop-iteration") {
    return benchScoreLoopCycleCommand(commandArgs);
  }

  if (command === "score-loop-cycle-run" || command === "score-loop-iterate") {
    return benchScoreLoopCycleRunCommand(commandArgs);
  }

  if (command === "score-loop-dispatch" || command === "repair-queue-dispatch") {
    return benchScoreLoopDispatchCommand(commandArgs);
  }

  if (command === "submission-package") {
    return benchSubmissionPackageCommand(commandArgs);
  }

  if (command === "submission-transport") {
    return benchSubmissionTransportCommand(commandArgs);
  }

  if (command === "submission-transport-execute") {
    return benchSubmissionTransportExecuteCommand(commandArgs);
  }

  if (command === "submission-remote") {
    return benchSubmissionRemoteCommand(commandArgs);
  }

  if (command === "submission-remote-execute") {
    return benchSubmissionRemoteExecuteCommand(commandArgs);
  }

  if (command === "schedule-plan") {
    return benchSchedulePlanCommand(commandArgs);
  }

  if (command === "schedule-preflight") {
    return benchSchedulePreflightCommand(commandArgs);
  }

  if (command === "schedule-run") {
    return benchScheduleRunCommand(commandArgs);
  }

  if (command === "schedule-runs") {
    return benchScheduleRunsCommand(commandArgs);
  }

  if (command === "validate") {
    return benchValidate(commandArgs);
  }

  if (command === "run") {
    return benchRun(commandArgs);
  }

  if (command === "repair") {
    return benchRepair(commandArgs);
  }

  if (command === "repair-list") {
    return benchRepairListCommand(commandArgs);
  }

  if (command === "repair-checkpoints") {
    return benchRepairCheckpointsCommand(commandArgs);
  }

  if (command === "repair-checkpoint-get") {
    return benchRepairCheckpointGetCommand(commandArgs);
  }

  if (command === "repair-snapshots") {
    return benchRepairSnapshotsCommand(commandArgs);
  }

  if (command === "repair-snapshot-get") {
    return benchRepairSnapshotGetCommand(commandArgs);
  }

  if (command === "repair-get") {
    return benchRepairGetCommand(commandArgs);
  }

  if (command === "repair-report") {
    return benchRepairReportCommand(commandArgs);
  }

  if (command === "repair-regression") {
    return benchRepairRegressionCommand(commandArgs);
  }

  if (command === "docker-plan") {
    return benchDockerPlanCommand(commandArgs);
  }

  if (command === "docker-smoke") {
    return benchDockerSmokeCommand(commandArgs);
  }

  if (command === "smoke") {
    return benchSmoke(commandArgs);
  }

  throw new Error(`Unknown bench command: ${command}`);
}

async function benchInspect(args: string[]): Promise<void> {
  const task = await loadTerminalBenchTask(requiredTaskDir(args, "inspect"));
  const plan = createTerminalBenchRunPlan(task, {
    model: valueAfter(args, "--agent-model") ?? "echo",
    sandboxRoot: task.taskDir,
  });
  const summary = {
    task: summarizeTask(task),
    requiredTools: plan.requiredTools,
    agent: {
      id: plan.agent.id,
      name: plan.agent.name,
      model: plan.agent.model,
      modalities: plan.agent.modalities,
      sandbox: plan.agent.sandbox,
      memory: plan.agent.memory,
      learning: plan.agent.learning,
    },
    repairLoop: plan.repairLoop,
    benchmarkObjectivePreview: cutForDisplay(plan.benchmarkObjective, 1_500),
  };

  if (hasFlag(args, "--json")) {
    writeJson(summary);
    return;
  }

  process.stdout.write(
    [
      `Task: ${task.id}`,
      task.category ? `Category: ${task.category}` : undefined,
      task.difficulty ? `Difficulty: ${task.difficulty}` : undefined,
      task.tags.length ? `Tags: ${task.tags.join(", ")}` : undefined,
      `Instruction: ${task.instruction}`,
      "",
      "Paths:",
      `  task.yaml: ${task.paths.taskYaml}`,
      `  Dockerfile: ${task.paths.dockerfile ? "yes" : "no"}`,
      `  docker-compose.yaml: ${task.paths.dockerCompose ? "yes" : "no"}`,
      `  run-tests.sh: ${task.paths.runTests ? "yes" : "no"}`,
      `  tests/: ${task.paths.testsDir ? "yes" : "no"}`,
      `  solution.sh: ${task.paths.solution ? "present, not printed" : "no"}`,
      "",
      `Required tools: ${plan.requiredTools.join(", ")}`,
      `Repair loop: ${plan.repairLoop.steps.map((step) => step.phase).join(" -> ")}`,
    ]
      .filter((line): line is string => line !== undefined)
      .join("\n") + "\n",
  );
}

async function benchPlan(args: string[]): Promise<void> {
  const task = await loadTerminalBenchTask(requiredTaskDir(args, "plan"));
  const plan = createTerminalBenchRunPlan(task, {
    model: valueAfter(args, "--agent-model") ?? "echo",
    sandboxRoot: task.taskDir,
    ...optionalPositiveInt(args, "--max-repair-iterations", "maxRepairIterations"),
  });
  const summary = {
    task: summarizeTask(task),
    requiredTools: plan.requiredTools,
    repairLoop: plan.repairLoop,
    benchmarkObjectivePreview: cutForDisplay(plan.benchmarkObjective, 1_500),
  };

  if (hasFlag(args, "--json")) {
    writeJson(summary);
    return;
  }

  process.stdout.write(
    [
      `Task: ${task.id}`,
      task.category ? `Category: ${task.category}` : undefined,
      task.difficulty ? `Difficulty: ${task.difficulty}` : undefined,
      "",
      formatBenchRepairLoopForCli(plan.repairLoop),
    ]
      .filter((line): line is string => line !== undefined)
      .join("\n") + "\n",
  );
}

async function benchSelfImprovementImport(args: string[]): Promise<void> {
  const runDir =
    valueAfter(args, "--run-dir") ?? firstPositionalArg(args, SELF_IMPROVEMENT_IMPORT_VALUE_FLAGS);
  if (!runDir) {
    throw new Error(
      "Usage: omega bench self-improvement-import <runDir> [--task-dir path] [--task-id id] [--metric-direction metric:higher|lower] [--out evidence.json] [--json]",
    );
  }

  const evidence = await importSelfImprovementBenchmarkRunEvidence({
    runDir,
    ...(valueAfter(args, "--task-dir") !== undefined
      ? { taskDir: valueAfter(args, "--task-dir")! }
      : {}),
    ...(valueAfter(args, "--task-id") !== undefined
      ? { taskId: valueAfter(args, "--task-id")! }
      : {}),
    ...(selfImprovementMetricDirectionsFromArgs(args) !== undefined
      ? { metricDirections: selfImprovementMetricDirectionsFromArgs(args)! }
      : {}),
    ...(selfImprovementBudgetFromArgs(args) !== undefined
      ? { budget: selfImprovementBudgetFromArgs(args)! }
      : {}),
    ...(valueAfter(args, "--source") !== undefined
      ? { source: valueAfter(args, "--source")! }
      : {}),
  } as Parameters<typeof importSelfImprovementBenchmarkRunEvidence>[0]);
  const evidenceJson = selfImprovementBenchmarkRunEvidenceToJson(evidence);
  const summary = summarizeSelfImprovementBenchmarkRunEvidence(evidence);
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, evidenceJson);
  }

  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      evidence: evidenceJson,
      summary,
    });
    return;
  }

  printSelfImprovementEvidence(summary, out);
}

/**
 * Exits 1 when the gate fails, like the sibling gates, so a script can trust the exit code (F-046), and
 * 2 on a usage error, so a gate that ran and failed is told apart from one that never ran.
 */
async function benchSelfImprovementGate(args: string[]): Promise<number> {
  const evidencePath =
    valueAfter(args, "--evidence") ?? firstPositionalArg(args, SELF_IMPROVEMENT_GATE_VALUE_FLAGS);
  if (!evidencePath) {
    process.stderr.write(
      "Usage: omega bench self-improvement-gate <evidence.json> [--metric metricName] [--min-score n] [--max-score n] [--require-private-boundary] [--require-no-leak] [--out gate.json] [--json]\n",
    );
    return 2;
  }
  // The score bounds compare --metric's final value; without --metric they were silently ignored (cli:108).
  if (
    valueAfter(args, "--metric") === undefined &&
    (hasFlag(args, "--min-score") || hasFlag(args, "--max-score"))
  ) {
    process.stderr.write(
      "omega bench self-improvement-gate: --min-score/--max-score need --metric <metricName> to compare against.\n",
    );
    return 2;
  }
  const evidence = parseSelfImprovementEvidence(await readJsonFile(evidencePath), evidencePath);
  const gateResult = createSelfImprovementBenchmarkGateResult(evidence, {
    ...(valueAfter(args, "--metric") !== undefined
      ? { metric: valueAfter(args, "--metric")! }
      : {}),
    ...(optionalNumber(args, "--min-score") !== undefined
      ? { minScore: optionalNumber(args, "--min-score")! }
      : {}),
    ...(optionalNumber(args, "--max-score") !== undefined
      ? { maxScore: optionalNumber(args, "--max-score")! }
      : {}),
    requirePrivateBoundary: hasFlag(args, "--require-private-boundary"),
    requireNoLeak: hasFlag(args, "--require-no-leak"),
    ...(metadataFromCliArgs(args) !== undefined ? { metadata: metadataFromCliArgs(args)! } : {}),
  } as Parameters<typeof createSelfImprovementBenchmarkGateResult>[1]);
  const gateJson = selfImprovementBenchmarkGateResultToJson(gateResult);
  const summary = summarizeSelfImprovementBenchmarkGateResult(gateResult);
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, withOmegaEvidenceIntegrity(gateJson));
  }

  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      gate: gateJson,
      summary,
    });
  } else {
    printSelfImprovementGate(summary, out);
  }
  return gateResult.passed ? 0 : 1;
}

function parseSelfImprovementEvidence(
  raw: unknown,
  label: string,
): Parameters<typeof createSelfImprovementBenchmarkGateResult>[0] {
  const evidence = isJsonObject(raw) && isJsonObject(raw.evidence) ? raw.evidence : raw;
  if (!isJsonObject(evidence) || typeof evidence.id !== "string") {
    throw new Error(
      `Self-improvement benchmark evidence file must contain evidence with an id: ${label}`,
    );
  }
  return evidence as unknown as Parameters<typeof createSelfImprovementBenchmarkGateResult>[0];
}

function selfImprovementMetricDirectionsFromArgs(
  args: string[],
): Record<string, "maximize" | "minimize"> | undefined {
  const entries = valuesAfter(args, "--metric-direction");
  if (entries.length === 0) {
    return undefined;
  }
  const directions: Record<string, "maximize" | "minimize"> = {};
  for (const entry of entries) {
    const separator = entry.lastIndexOf(":");
    const metric = separator > 0 ? entry.slice(0, separator).trim() : "";
    const direction = separator > 0 ? entry.slice(separator + 1).trim() : "";
    if (metric === "") {
      throw new Error(`Invalid --metric-direction value: ${entry}. Expected metric:higher|lower.`);
    }
    if (direction === "higher" || direction === "maximize") {
      directions[metric] = "maximize";
    } else if (direction === "lower" || direction === "minimize") {
      directions[metric] = "minimize";
    } else {
      throw new Error(`Invalid --metric-direction value: ${entry}. Expected metric:higher|lower.`);
    }
  }
  return directions;
}

function metadataFromCliArgs(args: string[]): JsonObject | undefined {
  const raw = valueAfter(args, "--metadata");
  if (raw === undefined) {
    return undefined;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error("--metadata must be a JSON object.");
  }
  return parsed;
}

function selfImprovementBudgetFromArgs(args: string[]): JsonObject | undefined {
  const maxGenerations = positiveIntValue(args, "--max-generations");
  const model = valueAfter(args, "--model");
  const backend = valueAfter(args, "--backend");
  const hardware = valueAfter(args, "--hardware");
  const metadata = metadataFromCliArgs(args);
  const budget: JsonObject = {};
  if (maxGenerations !== undefined) {
    budget.generation = { maxGenerations };
  }
  if (model !== undefined) {
    budget.model = { model };
  }
  if (backend !== undefined) {
    budget.backend = { backend };
  }
  if (hardware !== undefined) {
    budget.hardware = { accelerator: hardware };
  }
  if (metadata !== undefined) {
    budget.metadata = metadata;
  }
  return Object.keys(budget).length > 0 ? budget : undefined;
}

function printSelfImprovementEvidence(summary: unknown, out: string | undefined): void {
  const summaryObject = jsonObject(summary);
  const metricCount =
    summaryNumber(summaryObject, "metricCount") ?? summaryArrayLength(summaryObject, "metrics");
  const generationCount =
    summaryNumber(summaryObject, "generationCount") ??
    summaryNumber(summaryObject, "generations") ??
    summaryArrayLength(summaryObject, "generationSummaries");
  process.stdout.write(
    [
      `Self-improvement benchmark evidence: ${summaryString(summaryObject, "id", "evidenceId") ?? "unknown"}`,
      summaryString(summaryObject, "taskId", "task") !== undefined
        ? `Task: ${summaryString(summaryObject, "taskId", "task")}`
        : undefined,
      summaryString(summaryObject, "runDir") !== undefined
        ? `Run dir: ${summaryString(summaryObject, "runDir")}`
        : undefined,
      generationCount !== undefined ? `Generations: ${generationCount}` : undefined,
      metricCount !== undefined ? `Metrics: ${metricCount}` : undefined,
      out !== undefined ? `Evidence written: ${out}` : undefined,
    ]
      .filter((line): line is string => line !== undefined)
      .join("\n") + "\n",
  );
}

function printSelfImprovementGate(summary: unknown, out: string | undefined): void {
  const summaryObject = jsonObject(summary);
  const score = summaryNumber(summaryObject, "score", "selectedScore");
  const reasons = summaryStringArray(summaryObject, "reasons", "failureReasons");
  process.stdout.write(
    [
      `Self-improvement benchmark gate: ${summaryBoolean(summaryObject, "passed", "ok") === true ? "passed" : summaryBoolean(summaryObject, "passed", "ok") === false ? "failed" : "unknown"}`,
      summaryString(summaryObject, "id", "evalResultId", "gateId") !== undefined
        ? `Gate: ${summaryString(summaryObject, "id", "evalResultId", "gateId")}`
        : undefined,
      summaryString(summaryObject, "evidenceId") !== undefined
        ? `Evidence: ${summaryString(summaryObject, "evidenceId")}`
        : undefined,
      summaryString(summaryObject, "metric") !== undefined
        ? `Metric: ${summaryString(summaryObject, "metric")}`
        : undefined,
      score !== undefined ? `Score: ${score.toFixed(4)}` : undefined,
      out !== undefined ? `Gate written: ${out}` : undefined,
      reasons.length ? "" : undefined,
      reasons.length ? "Reasons:" : undefined,
      ...reasons.map((reason) => `- ${reason}`),
    ]
      .filter((line): line is string => line !== undefined)
      .join("\n") + "\n",
  );
}

function summaryString(summary: JsonObject, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = summary[key];
    if (typeof value === "string" && value.trim() !== "") {
      return value;
    }
  }
  return undefined;
}

function summaryNumber(summary: JsonObject, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = summary[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

function summaryBoolean(summary: JsonObject, ...keys: string[]): boolean | undefined {
  for (const key of keys) {
    const value = summary[key];
    if (typeof value === "boolean") {
      return value;
    }
  }
  return undefined;
}

function summaryStringArray(summary: JsonObject, ...keys: string[]): string[] {
  for (const key of keys) {
    const value = summary[key];
    if (Array.isArray(value)) {
      return value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
    }
  }
  return [];
}

function summaryArrayLength(summary: JsonObject, key: string): number | undefined {
  const value = summary[key];
  return Array.isArray(value) ? value.length : undefined;
}

function formatBenchRepairLoopForCli(repairLoop: TerminalBenchRepairLoopPlan): string {
  return [
    `Repair loop: max ${repairLoop.maxIterations} iterations`,
    ...repairLoop.steps.flatMap((step, index) => [
      `  ${index + 1}. [${step.phase}] ${step.title}`,
      `     Objective: ${step.objective}`,
      `     Tools: ${step.tools.join(", ")}`,
      `     Evidence: ${step.evidence.join("; ")}`,
      `     Stop: ${step.stopCondition}`,
      ...(step.commandHint ? [`     Command: ${step.commandHint}`] : []),
    ]),
    "Integrity:",
    `  Never read: ${repairLoop.antiLeakPolicy.forbiddenPaths.join(", ")}`,
    `  Memory scopes: ${repairLoop.antiLeakPolicy.memoryScopes.join(", ")}`,
    `  Block promotion tags: ${repairLoop.antiLeakPolicy.blockedPromotionTags.join(", ")}`,
    `  Promotion: ${repairLoop.antiLeakPolicy.promotionRule}`,
    `  Final validation: ${repairLoop.validationCommand ?? "discover official validator"}`,
  ].join("\n");
}

async function benchValidate(args: string[]): Promise<number> {
  const task = await loadTerminalBenchTask(requiredTaskDir(args, "validate"));
  const managed = await createManagedBenchSandbox(task, args);
  try {
    const validation = await validateTerminalBenchTask(task, {
      sandbox: managed.sandbox,
      ...optionalPositiveInt(args, "--test-timeout-ms", "testTimeoutMs"),
    });
    printValidation(validation, hasFlag(args, "--json"));
    return validation.passed ? 0 : 1;
  } finally {
    if (!hasFlag(args, "--keep-sandbox")) {
      await managed.dispose();
    }
  }
}

async function benchRun(args: string[]): Promise<number> {
  const task = await loadTerminalBenchTask(requiredTaskDir(args, "run"));
  const provider = createProvider(args);
  const plan = createTerminalBenchRunPlan(task, {
    model: provider.id,
    sandboxRoot: task.taskDir,
    ...optionalPositiveInt(args, "--agent-timeout-ms", "timeoutMs"),
  });
  const managed = await createManagedBenchSandbox(task, args);
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider.provider),
    tools: registerTerminalTools(),
    memory: new InMemoryMemoryStore(),
    maxTurns: optionalInt(args, "--max-turns") ?? 12,
    sandboxFactory: () => managed.sandbox,
  });

  try {
    // WORKSPACE PROVENANCE, before the agent touches anything: fingerprint the
    // starting workspace, and (when --validate will grade it) ask the task's own
    // validator whether the workspace ALREADY passes. A pass inherited from an
    // earlier run must not be credited to this agent. (OMEGA-QA-059)
    const preRunSnapshot = await captureTerminalBenchWorkspaceFingerprint(task, managed.sandbox);
    const preSolve = hasFlag(args, "--validate")
      ? await probeTerminalBenchPreSolvedWorkspace(task, {
          sandboxMode: managed.mode,
          ...optionalPositiveInt(args, "--test-timeout-ms", "testTimeoutMs"),
        })
      : {
          status: "skipped" as const,
          reason: "Run did not validate, so there is no pass to credit.",
        };

    const output = await runtime.run(plan.agent, {
      input: plan.benchmarkObjective,
      sessionId: valueAfter(args, "--session-id") ?? `terminal-bench-${task.id}`,
      metadata: {
        benchmark: "terminal-bench",
        taskId: task.id,
        provider: provider.id,
        sandbox: managed.mode,
        source: "omega-cli",
      },
    });

    let validation: TerminalBenchValidationResult | undefined;
    if (hasFlag(args, "--validate")) {
      validation = await validateTerminalBenchTask(task, {
        sandbox: managed.sandbox,
        ...optionalPositiveInt(args, "--test-timeout-ms", "testTimeoutMs"),
      });
    }

    const postRunSnapshot = await captureTerminalBenchWorkspaceFingerprint(task, managed.sandbox);
    const freshness = evaluateTerminalBenchWorkspaceFreshness({
      preRun: preRunSnapshot,
      postRun: postRunSnapshot,
      preSolve,
      toolCalls: output.toolResults.length,
      ...(validation !== undefined ? { validationPassed: validation.passed } : {}),
    });

    printBenchRun({
      task,
      providerId: provider.id,
      sandboxMode: managed.mode,
      output,
      json: hasFlag(args, "--json"),
      freshness,
      ...(validation ? { validation } : {}),
    });

    // A validation that cannot be credited is not a pass, whatever run-tests.sh
    // returned in a workspace that already held the answer.
    if (!freshness.credited) {
      return 1;
    }
    return validation && !validation.passed ? 1 : 0;
  } finally {
    if (!hasFlag(args, "--keep-sandbox")) {
      await managed.dispose();
    }
  }
}

async function benchRepair(args: string[]): Promise<number> {
  const task = await loadTerminalBenchTask(requiredTaskDir(args, "repair"));
  const provider = createProvider(args);
  const safeIntegrity =
    hasFlag(args, "--safe-integrity") ||
    hasFlag(args, "--benchmark-safe") ||
    hasFlag(args, "--pristine-grade") ||
    hasFlag(args, "--pristine-grading");
  if (safeIntegrity && (valueAfter(args, "--sandbox") ?? "local") !== "local") {
    throw new Error("--safe-integrity for bench repair currently requires --sandbox local.");
  }
  const plan = createTerminalBenchRunPlan(task, {
    model: provider.id,
    sandboxRoot: task.taskDir,
    ...optionalPositiveInt(args, "--agent-timeout-ms", "timeoutMs"),
    ...optionalPositiveInt(args, "--max-repair-iterations", "maxRepairIterations"),
  });
  const safe = safeIntegrity
    ? await createTerminalBenchSafeRepairRuntime(task, {
        provider: provider.provider,
        maxTurns: optionalInt(args, "--max-turns") ?? 6,
        ...optionalPositiveInt(args, "--test-timeout-ms", "testTimeoutMs"),
      })
    : undefined;
  const managed = safe === undefined ? await createManagedBenchSandbox(task, args) : undefined;
  const runtime =
    safe?.runtime ??
    new OmegaRuntime({
      providers: new ProviderRegistry().register(provider.provider),
      tools: registerTerminalTools(),
      memory: new InMemoryMemoryStore(),
      maxTurns: optionalInt(args, "--max-turns") ?? 6,
      sandboxFactory: () => managed!.sandbox,
    });
  const sandbox = safe?.sandbox ?? managed!.sandbox;
  const sandboxMode = safe !== undefined ? "local-safe-integrity" : managed!.mode;
  const storePath = valueAfter(args, "--repair-store");
  const store =
    storePath !== undefined ? await terminalBenchRepairRunStoreFromPath(storePath) : undefined;
  const checkpointStorePath =
    valueAfter(args, "--checkpoint-store") ?? valueAfter(args, "--repair-checkpoint-store");
  const checkpointStore =
    checkpointStorePath !== undefined
      ? new FileTerminalBenchRepairCheckpointStore(checkpointStorePath)
      : undefined;
  const snapshotStorePath =
    valueAfter(args, "--snapshot-store") ?? valueAfter(args, "--workspace-snapshot-store");
  if (snapshotStorePath !== undefined && checkpointStore === undefined) {
    throw new Error(
      "--snapshot-store requires --checkpoint-store so snapshots can be referenced by checkpoints.",
    );
  }
  const snapshotStore =
    snapshotStorePath !== undefined
      ? new FileTerminalBenchWorkspaceSnapshotStore(snapshotStorePath)
      : undefined;
  const resumeFromId = valueAfter(args, "--resume-from");
  const resumeCheckpointId = valueAfter(args, "--resume-checkpoint");
  if (resumeFromId !== undefined && resumeCheckpointId !== undefined) {
    throw new Error("Use either --resume-from or --resume-checkpoint, not both.");
  }
  const resumeRecord =
    resumeFromId !== undefined ? await requiredBenchRepairRecord(store, resumeFromId) : undefined;
  const resumeCheckpoint =
    resumeCheckpointId !== undefined
      ? await requiredBenchRepairCheckpoint(checkpointStore, resumeCheckpointId)
      : undefined;
  if (resumeRecord !== undefined && resumeRecord.taskId !== task.id) {
    throw new Error(
      `Repair run ${resumeRecord.id} belongs to task ${resumeRecord.taskId}, not ${task.id}.`,
    );
  }
  if (resumeCheckpoint !== undefined && resumeCheckpoint.taskId !== task.id) {
    throw new Error(
      `Repair checkpoint ${resumeCheckpoint.id} belongs to task ${resumeCheckpoint.taskId}, not ${task.id}.`,
    );
  }
  const previousSteps =
    resumeRecord?.result.steps ??
    (resumeCheckpoint !== undefined
      ? terminalBenchRepairCheckpointResumeSteps(resumeCheckpoint)
      : undefined);
  const resumedFrom = resumeRecord?.id ?? resumeCheckpoint?.runId;

  try {
    // The safe-integrity bundle attests HERE, at the one moment both halves exist: the bundle owns
    // the controller and sandbox, the plan owns the exact agent spec the loop dispatches. The run
    // id is computed up front (the loop prefers an explicit `runId`) so the attestation's
    // execution id correlates with the run record it describes.
    const repairRunId = valueAfter(args, "--repair-run-id") ?? createId("tb_repair");
    const repairSurfaceParity = safe?.attestSurfaceParity(plan.agent, repairRunId).attestation;
    const result = await runTerminalBenchRepairLoop(plan, {
      runtime,
      sandbox,
      runId: repairRunId,
      ...(repairSurfaceParity !== undefined
        ? { surfaceParityAttestation: repairSurfaceParity }
        : {}),
      ...(safe !== undefined ? { integrity: safe.integrity } : {}),
      ...(valueAfter(args, "--branch-id") !== undefined
        ? { branchId: valueAfter(args, "--branch-id")! }
        : resumeRecord?.branchId !== undefined
          ? { branchId: resumeRecord.branchId }
          : resumeCheckpoint?.branchId !== undefined
            ? { branchId: resumeCheckpoint.branchId }
            : {}),
      ...(valueAfter(args, "--parent-run-id") !== undefined
        ? { parentRunId: valueAfter(args, "--parent-run-id")! }
        : resumeRecord !== undefined
          ? { parentRunId: resumeRecord.id }
          : resumeCheckpoint !== undefined
            ? { parentRunId: resumeCheckpoint.runId }
            : {}),
      ...(resumedFrom !== undefined ? { resumeFromRunId: resumedFrom } : {}),
      ...(previousSteps !== undefined ? { previousSteps } : {}),
      ...(checkpointStore !== undefined
        ? {
            onCheckpoint: (checkpoint) => checkpointStore.save(checkpoint),
            ...(snapshotStore !== undefined
              ? {
                  captureWorkspaceSnapshot: async (snapshotInput) => {
                    const snapshot = await createTerminalBenchWorkspaceSnapshot(
                      task,
                      snapshotInput.sandbox,
                      {
                        runId: snapshotInput.runId,
                        checkpointId: snapshotInput.checkpointId,
                        ...(snapshotInput.branchId !== undefined
                          ? { branchId: snapshotInput.branchId }
                          : {}),
                        ...(snapshotInput.parentRunId !== undefined
                          ? { parentRunId: snapshotInput.parentRunId }
                          : {}),
                        ...(snapshotInput.resumeFromRunId !== undefined
                          ? { resumeFromRunId: snapshotInput.resumeFromRunId }
                          : {}),
                        status: snapshotInput.status,
                        sequence: snapshotInput.sequence,
                        iteration: snapshotInput.iteration,
                        ...(snapshotInput.stepId !== undefined
                          ? { stepId: snapshotInput.stepId }
                          : {}),
                        ...(snapshotInput.phase !== undefined
                          ? { phase: snapshotInput.phase }
                          : {}),
                        metadata: {
                          source: "omega-cli",
                          command: "bench repair",
                          ...(snapshotInput.metadata ?? {}),
                        },
                      },
                    );
                    const saved = await snapshotStore.save(snapshot);
                    return terminalBenchWorkspaceSnapshotRef(saved);
                  },
                }
              : {}),
            checkpointMetadata: {
              source: "omega-cli",
              command: "bench repair",
              ...(resumeCheckpoint !== undefined
                ? { resumedFromCheckpoint: resumeCheckpoint.id }
                : {}),
            },
          }
        : {}),
      sessionId: valueAfter(args, "--session-id") ?? `terminal-bench-repair-${task.id}`,
      ...optionalPositiveInt(args, "--test-timeout-ms", "testTimeoutMs"),
    });
    const record =
      store !== undefined
        ? await store.save({
            result,
            providerId: provider.id,
            sandboxMode,
            metadata: {
              source: "omega-cli",
              command: "bench repair",
              safeIntegrity,
              ...(resumeRecord !== undefined ? { resumedFrom: resumeRecord.id } : {}),
              ...(resumeCheckpoint !== undefined
                ? { resumedFromCheckpoint: resumeCheckpoint.id }
                : {}),
            },
          })
        : undefined;

    // Emit a gradeable worker patch from the run's workspace snapshots (the first
    // real producer of omega-worker-patch-capture/v0). Persist to the delegated-work
    // ledger only when --capture-patch is passed; otherwise surface it in output.
    const patchCapture =
      snapshotStore !== undefined
        ? await createWorkerPatchCaptureFromRepairRun({
            snapshotStore,
            runId: result.id,
            sessionId: valueAfter(args, "--session-id") ?? `terminal-bench-repair-${task.id}`,
          })
        : undefined;
    let patchCaptureRecordId: string | undefined;
    if (patchCapture !== undefined && hasFlag(args, "--capture-patch")) {
      const patchRecord = await withDelegatedWorkArtifactStore(
        delegatedWorkStorePath(args),
        (store) =>
          store.save({
            artifact: patchCapture,
            source: "omega-cli:bench-repair-patch",
            tags: uniqueCliStrings(["worker-patch-capture", task.id, result.id]),
          }),
      );
      patchCaptureRecordId = patchRecord.id;
    }

    printBenchRepair({
      task,
      providerId: provider.id,
      sandboxMode,
      result,
      ...(record !== undefined ? { record, storePath: storePath! } : {}),
      ...(checkpointStorePath !== undefined ? { checkpointStorePath } : {}),
      ...(snapshotStorePath !== undefined ? { snapshotStorePath } : {}),
      ...(patchCapture !== undefined ? { patchCapture } : {}),
      ...(patchCaptureRecordId !== undefined ? { patchCaptureRecordId } : {}),
      json: hasFlag(args, "--json"),
    });

    return result.status === "passed" ? 0 : 1;
  } finally {
    if (store !== undefined) {
      closeTerminalBenchRunStore(store);
    }
    if (safe !== undefined && !hasFlag(args, "--keep-sandbox")) {
      await rm(safe.pristineHarnessSourceDir, { recursive: true, force: true });
    }
    if (managed !== undefined && !hasFlag(args, "--keep-sandbox")) {
      await managed.dispose();
    }
  }
}

async function benchSmoke(args: string[]): Promise<number> {
  const keep = hasFlag(args, "--keep");
  const taskDir = await mkdtemp(path.join(tmpdir(), "omega-bench-smoke-"));

  try {
    await writeFile(
      path.join(taskDir, "task.yaml"),
      [
        "instruction: |-",
        "  Write omega into answer.txt.",
        "difficulty: smoke",
        "category: harness",
        "tags:",
        "  - omega",
        "  - terminal-bench",
        "parser_name: bash",
        "max_agent_timeout_sec: 10",
        "max_test_timeout_sec: 10",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(taskDir, "run-tests.sh"),
      '#!/usr/bin/env bash\nset -euo pipefail\ntest "$(cat answer.txt)" = "omega"\n',
      { encoding: "utf8", mode: 0o755 },
    );

    const task = await loadTerminalBenchTask(taskDir);
    const provider = new SmokeTerminalProvider();
    const plan = createTerminalBenchRunPlan(task, {
      model: provider.id,
      sandboxRoot: task.taskDir,
    });
    const sandbox = new LocalSandbox({ mode: "local", root: task.taskDir, inheritEnv: true }); // benchmark runs keep the host environment
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: registerTerminalTools(),
      maxTurns: 4,
      sandboxFactory: () => sandbox,
    });
    const output = await runtime.run(plan.agent, {
      input: plan.benchmarkObjective,
      sessionId: "omega-bench-smoke",
      metadata: { benchmark: "terminal-bench", taskId: task.id, source: "omega-cli-smoke" },
    });
    const validation = await validateTerminalBenchTask(task, { sandbox });

    printBenchRun({
      task,
      providerId: provider.id,
      sandboxMode: "local",
      output,
      validation,
      json: hasFlag(args, "--json"),
      ...(keep ? { smokeTaskDir: taskDir } : {}),
    });

    return validation.passed ? 0 : 1;
  } finally {
    if (!keep) {
      await rm(taskDir, { recursive: true, force: true });
    }
  }
}

class SmokeTerminalProvider implements ModelProvider {
  readonly id = "omega-bench-smoke";
  readonly supports = ["text", "file", "event"] as const;
  private turn = 0;

  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "Writing the smoke-test artifact.",
        toolCalls: [
          {
            id: "write-smoke-answer",
            name: "terminal.write_file",
            arguments: {
              path: "answer.txt",
              content: "omega",
            },
          },
        ],
      };
    }

    return { content: "Smoke task complete." };
  }
}

export function createProvider(
  args: string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): ProviderSetup {
  const setup = createUncappedProvider(args, env);
  const cap = parseMaxOutputTokens(valueAfter(args, "--max-output-tokens"));
  if (!cap.ok) throw new Error(cap.message);
  return cap.tokens === undefined
    ? setup
    : { ...setup, provider: withMaxOutputTokens(setup.provider, cap.tokens) };
}

function createUncappedProvider(
  args: string[],
  env: Readonly<Record<string, string | undefined>>,
): ProviderSetup {
  const providerKind = valueAfter(args, "--provider") ?? "echo";

  if (providerKind === "echo") {
    const provider = new EchoModelProvider();
    return { id: provider.id, provider };
  }

  if (providerKind === "chat-completions") {
    const id = valueAfter(args, "--provider-id") ?? "omega-gateway";
    const baseUrl = valueAfter(args, "--base-url") ?? env.OMEGA_MODEL_BASE_URL;
    const model = valueAfter(args, "--model") ?? env.OMEGA_MODEL;
    const apiKeyEnv = valueAfter(args, "--api-key-env") ?? "OMEGA_MODEL_API_KEY";
    const apiKey = env[apiKeyEnv];

    if (!baseUrl) {
      throw new Error("Missing --base-url or OMEGA_MODEL_BASE_URL for chat-completions provider.");
    }
    if (!model) {
      throw new Error("Missing --model or OMEGA_MODEL for chat-completions provider.");
    }

    return {
      label: `chat-completions (model ${model}, provider id ${id})`,
      id,
      provider: withChatCompletionsRetry(
        new ChatCompletionsCompatibleProvider({
          id,
          baseUrl,
          model,
          ...(apiKey ? { apiKey } : {}),
        }),
        env,
      ),
    };
  }

  if (providerKind === "anthropic") {
    // Native Anthropic Messages API (/v1/messages) — not OpenAI-compatible, so it needs its own
    // provider rather than --provider chat-completions. Mirrors the connect-stored apiKey path.
    const id = valueAfter(args, "--provider-id") ?? "omega-anthropic";
    const model = valueAfter(args, "--model") ?? env.OMEGA_MODEL;
    const explicitApiKeyEnv = valueAfter(args, "--api-key-env");
    const apiKeyEnv = explicitApiKeyEnv ?? "ANTHROPIC_API_KEY";
    const apiKey =
      explicitApiKeyEnv !== undefined
        ? env[explicitApiKeyEnv]
        : env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim() || undefined;
    const rawBaseUrl =
      valueAfter(args, "--base-url") ?? env.ANTHROPIC_BASE_URL ?? env.OMEGA_MODEL_BASE_URL;
    const baseUrl = rawBaseUrl?.trim()
      ? rawBaseUrl
          .trim()
          .replace(/\/+$/u, "")
          .replace(/\/v1(?:\/messages)?$/iu, "")
      : undefined;

    if (!model) {
      throw new Error("Missing --model or OMEGA_MODEL for anthropic provider.");
    }
    if (!apiKey) {
      throw new Error(
        `Missing ${environmentVariableNameForMessage(apiKeyEnv)} for anthropic provider.`,
      );
    }

    return {
      id,
      provider: new AnthropicMessagesProvider({
        id,
        model,
        authMode: "apiKey",
        token: () => apiKey,
        ...(baseUrl ? { baseUrl } : {}),
      }),
    };
  }

  // vertex (service account) and the API-key vendors omega chat reaches (cli-model-providers.ts).
  const extended = createCliModelProvider(providerKind, args, env);
  if (extended !== undefined) return extended;
  throw cliUnknownProviderError(providerKind);
}

async function createManagedBenchSandbox(
  task: TerminalBenchTask,
  args: string[],
): Promise<ManagedSandbox> {
  const mode = valueAfter(args, "--sandbox") ?? "local";

  if (mode === "local") {
    return {
      mode: "local",
      sandbox: new LocalSandbox({ mode: "local", root: task.taskDir, inheritEnv: true }), // benchmark runs keep the host environment
      async dispose() {},
    };
  }

  if (mode === "docker") {
    const workspace = await TerminalBenchDockerWorkspace.create(
      task,
      terminalBenchDockerWorkspaceOptionsFromArgs(task, args),
    );
    return {
      mode: "docker",
      sandbox: workspace,
      dispose: () => workspace.dispose(),
    };
  }

  throw new Error(`Unsupported bench sandbox: ${mode}`);
}

async function requiredBenchRepairRecord(
  store: TerminalBenchRepairRunStore | undefined,
  id: string,
): Promise<TerminalBenchRepairRunRecord> {
  if (store === undefined) {
    throw new Error("--resume-from requires --repair-store.");
  }
  const record = await store.get(id);
  if (record === undefined) {
    throw new Error(`Repair run not found: ${id}`);
  }
  return record;
}

async function requiredBenchRepairCheckpoint(
  store: InstanceType<typeof FileTerminalBenchRepairCheckpointStore> | undefined,
  id: string,
): Promise<TerminalBenchRepairCheckpoint> {
  if (store === undefined) {
    throw new Error("--resume-checkpoint requires --checkpoint-store.");
  }
  const checkpoint = await store.get(id);
  if (checkpoint === undefined) {
    throw new Error(`Repair checkpoint not found: ${id}`);
  }
  return checkpoint;
}

/** Project-declared capabilities for the spec named by `--spec` / `--capabilities` (OMEGA-QA-006). */
const RUN_PROJECT_CAPABILITIES_METADATA_KEY = "omegaProjectCapabilitiesPath";
const RUN_PROJECT_SPEC_METADATA_KEY = "omegaSpecPath";

async function projectRuntimeCapabilities(args: string[]): Promise<{
  readonly tools: ToolRegistry;
  readonly skills?: SkillRegistry;
}> {
  return resolveProjectRuntimeCapabilities({
    specPath: valueAfter(args, "--spec"),
    explicit: valueAfter(args, "--capabilities"),
  });
}

function inferProjectDirFromRunStorePath(runStorePath: string): string | undefined {
  const resolvedStore = path.resolve(runStorePath);
  const storeDir = path.dirname(resolvedStore);
  if (path.basename(storeDir) === ".omega") {
    return path.dirname(storeDir);
  }
  return storeDir;
}

async function resolveWorkerCapabilitiesForQueuedRuns(input: {
  readonly base: { readonly tools: ToolRegistry; readonly skills?: SkillRegistry };
  readonly explicitCapabilitiesPath: string | undefined;
  readonly runStorePath: string;
  readonly queuedRuns: readonly import("@omega/core").DurableRunRecord[];
}): Promise<{ readonly tools: ToolRegistry; readonly skills?: SkillRegistry }> {
  if (input.explicitCapabilitiesPath !== undefined || input.queuedRuns.length === 0) {
    return input.base;
  }
  const candidateFiles = new Set<string>();
  for (const run of input.queuedRuns) {
    const meta = run.metadata;
    if (meta !== undefined && typeof meta === "object") {
      const capMeta = Object.hasOwn(meta, RUN_PROJECT_CAPABILITIES_METADATA_KEY)
        ? meta[RUN_PROJECT_CAPABILITIES_METADATA_KEY]
        : undefined;
      if (typeof capMeta === "string" && capMeta.trim().length > 0 && existsSync(capMeta)) {
        candidateFiles.add(path.resolve(capMeta));
      }
      const specMeta = Object.hasOwn(meta, RUN_PROJECT_SPEC_METADATA_KEY)
        ? meta[RUN_PROJECT_SPEC_METADATA_KEY]
        : undefined;
      if (typeof specMeta === "string" && specMeta.trim().length > 0) {
        const besideSpec = findProjectCapabilitiesFile({ specPath: specMeta });
        if (besideSpec !== undefined) candidateFiles.add(path.resolve(besideSpec));
      }
    }
  }
  const inferredProjectDir = inferProjectDirFromRunStorePath(input.runStorePath);
  if (inferredProjectDir !== undefined) {
    const besideStore = path.resolve(inferredProjectDir, PROJECT_CAPABILITIES_FILENAME);
    if (existsSync(besideStore)) {
      candidateFiles.add(besideStore);
    }
  }
  if (candidateFiles.size === 0) {
    return input.base;
  }
  let skills = input.base.skills;
  for (const file of candidateFiles) {
    try {
      const source = await loadProjectCapabilities({ explicit: file });
      if (source === undefined) continue;
      const registration = registerProjectCapabilities(input.base.tools, source);
      if (registration.skills !== undefined) {
        if (skills === undefined) {
          skills = registration.skills;
        } else {
          const existing = new Set(skills.list().map((item) => item.name));
          for (const skill of registration.skills.list()) {
            if (!existing.has(skill.name)) {
              skills.register(skill);
              existing.add(skill.name);
            }
          }
        }
      }
    } catch {
      // Leave invalid/unreadable auxiliary manifests to surface through preflight diagnostics.
    }
  }
  return {
    tools: input.base.tools,
    ...(skills !== undefined ? { skills } : {}),
  };
}

async function preflightWorkerQueuedCapabilities(input: {
  readonly queuedRuns: readonly import("@omega/core").DurableRunRecord[];
  readonly capabilities: { readonly tools: ToolRegistry; readonly skills?: SkillRegistry };
  readonly runStorePath: string;
  readonly args: string[];
  readonly runMcp: typeof import("./run-mcp.js");
}): Promise<
  | {
      readonly message: string;
      readonly warning: string;
      readonly hint: string;
      readonly blockedRuns: number;
      readonly missing: {
        readonly runId: string;
        readonly tools: readonly string[];
        readonly skills: readonly string[];
      };
    }
  | undefined
> {
  if (input.queuedRuns.length === 0) return undefined;
  const workerNoMcp = hasFlag(input.args, "--no-mcp");
  const blocked: {
    readonly run: import("@omega/core").DurableRunRecord;
    readonly tools: readonly string[];
    readonly skills: readonly string[];
  }[] = [];
  for (const run of input.queuedRuns) {
    const registeredTools = new Set(input.capabilities.tools.list().map((t) => t.name));
    const registeredSkills = new Set((input.capabilities.skills?.list() ?? []).map((s) => s.name));
    const missingTools = (run.agent.tools ?? []).filter((name) => !registeredTools.has(name));
    const missingSkills = (run.agent.skills ?? []).filter((name) => !registeredSkills.has(name));
    if (missingTools.length === 0 && missingSkills.length === 0) {
      continue;
    }
    const meta = run.metadata;
    const runMcpOff =
      workerNoMcp ||
      (meta !== undefined &&
        typeof meta === "object" &&
        Object.hasOwn(meta, input.runMcp.RUN_MCP_MODE_METADATA_KEY) &&
        meta[input.runMcp.RUN_MCP_MODE_METADATA_KEY] === "off");
    if (runMcpOff && missingSkills.length === 0) {
      continue;
    }
    if (missingSkills.length === 0 && missingTools.length > 0 && !runMcpOff) {
      const { loadChatConfig } = await import("./chat/config.js");
      const enabledMcp = (loadChatConfig(process.cwd(), process.env).mcpServers ?? []).filter(
        (s) => s.enabled !== false,
      );
      if (enabledMcp.length > 0) {
        continue;
      }
    }
    blocked.push({ run, tools: missingTools, skills: missingSkills });
  }
  const first = blocked[0];
  if (first === undefined) return undefined;
  const inferredDir = inferProjectDirFromRunStorePath(input.runStorePath);
  const suggestedCapPath =
    inferredDir !== undefined
      ? path.relative(process.cwd(), path.join(inferredDir, PROJECT_CAPABILITIES_FILENAME)) ||
        path.join(inferredDir, PROJECT_CAPABILITIES_FILENAME)
      : PROJECT_CAPABILITIES_FILENAME;
  const missingOf = (entry: (typeof blocked)[number]): string => {
    const parts: string[] = [];
    if (entry.tools.length > 0) parts.push(`unregistered tool(s): ${entry.tools.join(", ")}`);
    if (entry.skills.length > 0) parts.push(`unregistered skill(s): ${entry.skills.join(", ")}`);
    return parts.join("; ");
  };
  const describe = (entry: (typeof blocked)[number]): string =>
    `${entry.run.id} (${missingOf(entry)})`;
  return {
    message: `omega worker: left queued run ${first.run.id} untouched — missing project declarations (${missingOf(first)}).`,
    warning: `omega worker: queued run(s) missing project declarations will fail when claimed: ${blocked.map(describe).join(", ")}; draining the other queued runs.`,
    hint: `Pass --capabilities ${suggestedCapPath} (or run omega worker inside the project directory containing ${PROJECT_CAPABILITIES_FILENAME}).`,
    blockedRuns: blocked.length,
    missing: { runId: first.run.id, tools: first.tools, skills: first.skills },
  };
}

function summarizeTask(task: TerminalBenchTask): JsonObject {
  return {
    id: task.id,
    taskDir: task.taskDir,
    instruction: task.instruction,
    metadata: {
      authorName: task.authorName ?? "",
      authorEmail: task.authorEmail ?? "",
      difficulty: task.difficulty ?? "",
      category: task.category ?? "",
      tags: task.tags,
      parserName: task.parserName ?? "",
      maxAgentTimeoutSec: task.maxAgentTimeoutSec ?? 0,
      maxTestTimeoutSec: task.maxTestTimeoutSec ?? 0,
      runTestsInSameShell: task.runTestsInSameShell ?? false,
      disableAsciinema: task.disableAsciinema ?? false,
      expertTimeEstimateMin: task.expertTimeEstimateMin ?? 0,
      juniorTimeEstimateMin: task.juniorTimeEstimateMin ?? 0,
    },
    paths: {
      taskYaml: task.paths.taskYaml,
      dockerfile: Boolean(task.paths.dockerfile),
      dockerCompose: Boolean(task.paths.dockerCompose),
      runTests: Boolean(task.paths.runTests),
      testsDir: Boolean(task.paths.testsDir),
      solutionPresent: Boolean(task.paths.solution),
    },
  };
}

function printOptimizationResult(input: {
  readonly providerId: string;
  readonly planPath: string;
  readonly result: AgentOptimizationResult;
  readonly traceOut?: string;
  readonly selectedOut?: string;
  readonly json: boolean;
}): void {
  const summary = summarizeOptimizationResult(input.result);
  if (input.json) {
    writeJson(
      withMaskedEvidenceIntegrity({
        provider: input.providerId,
        plan: input.planPath,
        ...(input.traceOut !== undefined ? { traceOut: input.traceOut } : {}),
        ...(input.selectedOut !== undefined ? { selectedOut: input.selectedOut } : {}),
        ...summary,
      }),
    );
    return;
  }

  const lines = [
    `Optimization: ${input.result.id}`,
    `Provider: ${input.providerId}`,
    `Plan: ${input.planPath}`,
    `Accepted: ${input.result.accepted ? "yes" : "no"}`,
    `Selected: ${input.result.selected.candidate.id} score=${input.result.selected.score.toFixed(3)}`,
    `Baseline: ${input.result.baseline.candidate.id} score=${input.result.baseline.score.toFixed(3)}`,
    input.traceOut ? `Trace events: ${input.traceOut}` : undefined,
    input.selectedOut ? `Selected spec: ${input.selectedOut}` : undefined,
    "",
    ...input.result.candidates.map((candidate) => {
      const suffix = candidate.violations.length
        ? `; violations: ${candidate.violations.join("; ")}`
        : "";
      return `- ${candidate.candidate.id}: ${candidate.passed ? "passed" : "failed"} score=${candidate.score.toFixed(3)}${suffix}`;
    }),
  ].filter((line): line is string => line !== undefined);
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printWorkflowValidation(input: {
  readonly path: string;
  readonly issues: readonly AgentWorkflowIssue[];
  readonly json: boolean;
}): void {
  const errors = input.issues.filter((issue) => issue.severity === "error");
  const warnings = input.issues.filter((issue) => issue.severity === "warning");
  const infos = input.issues.filter((issue) => issue.severity === "info");
  if (input.json) {
    writeWorkflowDisplayJson({
      path: input.path,
      ok: errors.length === 0,
      issues: input.issues,
    });
    return;
  }

  const lines = [
    `Workflow: ${workflowApprovalDisplayText(String(input.path))}`,
    `Validation: ${workflowApprovalDisplayText(String(errors.length === 0 ? "ready" : "blocked"))}`,
    `Issues: ${workflowApprovalDisplayText(String(errors.length))} error(s), ${workflowApprovalDisplayText(String(warnings.length))} warning(s), ${workflowApprovalDisplayText(String(infos.length))} info`,
    ...(input.issues.length
      ? [
          "",
          ...input.issues.map(
            (issue) =>
              `- ${workflowApprovalDisplayText(String(issue.severity))} ${workflowApprovalDisplayText(String(issue.path))}: ${workflowApprovalDisplayText(String(issue.message))}`,
          ),
        ]
      : []),
  ];
  writeWorkflowOutput(workflowOutputWriter("stdout"), { lines });
}

function printWorkflowRun(input: {
  readonly providerId: string;
  readonly path: string;
  readonly result: AgentWorkflowRunOutput;
  readonly traceEvents: number;
  readonly traceOut?: string;
  readonly runStorePath?: string;
  readonly approvalRequests?: ReturnType<typeof workflowRunApprovalRequests>;
  readonly streamEvents?: readonly JsonObject[];
  readonly lineage?: JsonObject;
  readonly json: boolean;
}): void {
  const summary = summarizeWorkflowRun(input.result);
  if (input.json) {
    writeWorkflowOutput(workflowOutputWriter("stdout"), {
      json: {
        provider: input.providerId,
        workflow: input.path,
        traceEvents: input.traceEvents,
        ...(input.traceOut !== undefined ? { traceOut: input.traceOut } : {}),
        ...(input.runStorePath !== undefined ? { runStore: input.runStorePath } : {}),
        ...(input.streamEvents !== undefined ? { streamEvents: input.streamEvents } : {}),
        ...(input.lineage !== undefined ? { lineage: input.lineage } : {}),
        run: summary,
      },
    });
    return;
  }

  const failed = input.result.steps.find((step) => step.status === "failed");
  const lines = [
    `Workflow: ${workflowApprovalDisplayText(input.path)}`,
    `Provider: ${workflowApprovalDisplayText(input.providerId)}`,
    `Run: ${workflowApprovalDisplayText(input.result.id)}`,
    `Trace: ${workflowApprovalDisplayText(input.result.traceId)}`,
    `Status: ${workflowApprovalDisplayText(input.result.status)}`,
    ...(workflowApprovalWaitLine(input)?.split("\n") ?? []),
    `Supersteps: ${workflowApprovalDisplayText(String(input.result.supersteps))}`,
    `Steps: ${workflowApprovalDisplayText(String(input.result.steps.length))}`,
    `Checkpoints: ${workflowApprovalDisplayText(String(input.result.checkpoints.length))}`,
    `Trace events: ${workflowApprovalDisplayText(String(input.traceEvents))}`,
    input.traceOut ? `Trace output: ${workflowApprovalDisplayText(input.traceOut)}` : undefined,
    input.runStorePath
      ? `Run store: ${workflowApprovalDisplayText(input.runStorePath)}`
      : undefined,
    input.lineage
      ? `Continuations: ${workflowApprovalDisplayText(String(input.lineage.continuationCount ?? 0))}`
      : undefined,
    failed
      ? `Failed node: ${workflowApprovalDisplayText(failed.nodeId)} ${workflowApprovalDisplayText(failed.error ?? "")}`
      : undefined,
    "",
    `Output: ${workflowApprovalDisplayText(renderWorkflowValue(input.result.output))}`,
  ].filter((line): line is string => line !== undefined);
  writeWorkflowOutput(workflowOutputWriter("stdout"), { lines });
}

function printWorkflowStreamEvent(event: AgentWorkflowStreamEvent): void {
  writeWorkflowOutput(workflowOutputWriter("stdout"), {
    text: formatWorkflowStreamLine(event.kind, {
      path: event.path,
      nodeId: event.nodeId,
      superstep: event.superstep,
      attempt: event.attempt,
      currentNodeIds: event.currentNodeIds,
      nextNodeIds: event.nextNodeIds,
      error: event.error,
    }),
  });
}

function printWorkflowStreamJsonEvent(event: JsonObject): void {
  const kind = typeof event.kind === "string" ? event.kind : "workflow.event";
  writeWorkflowOutput(workflowOutputWriter("stdout"), {
    text: formatWorkflowStreamLine(kind, {
      path: stringArray(event.path),
      nodeId: typeof event.nodeId === "string" ? event.nodeId : undefined,
      superstep: typeof event.superstep === "number" ? event.superstep : undefined,
      attempt: typeof event.attempt === "number" ? event.attempt : undefined,
      currentNodeIds: stringArray(event.currentNodeIds),
      nextNodeIds: stringArray(event.nextNodeIds),
      error: typeof event.error === "string" ? event.error : undefined,
    }),
  });
}

function formatWorkflowStreamLine(
  kind: string,
  event: {
    /** A nested workflow's or map item's enclosing step ids; empty or absent for the run's own events. */
    readonly path?: readonly string[] | undefined;
    readonly nodeId?: string | undefined;
    readonly superstep?: number | undefined;
    readonly attempt?: number | undefined;
    readonly currentNodeIds?: readonly string[] | undefined;
    readonly nextNodeIds?: readonly string[] | undefined;
    readonly error?: string | undefined;
  },
): string {
  const path = event.path?.length
    ? ` path=${workflowApprovalDisplayText(String(event.path.join("/")))}`
    : "";
  const node =
    event.nodeId !== undefined ? ` node=${workflowApprovalDisplayText(String(event.nodeId))}` : "";
  const superstep =
    event.superstep !== undefined
      ? ` superstep=${workflowApprovalDisplayText(String(event.superstep))}`
      : "";
  const attempt =
    event.attempt !== undefined
      ? ` attempt=${workflowApprovalDisplayText(String(event.attempt))}`
      : "";
  const active = event.currentNodeIds?.length
    ? ` active=${workflowApprovalDisplayText(String(event.currentNodeIds.join(",")))}`
    : "";
  const next = event.nextNodeIds?.length
    ? ` next=${workflowApprovalDisplayText(String(event.nextNodeIds.join(",")))}`
    : "";
  const error =
    event.error !== undefined ? ` error=${workflowApprovalDisplayText(String(event.error))}` : "";
  return `[workflow] ${workflowApprovalDisplayText(String(kind))}${workflowApprovalDisplayText(String(path))}${workflowApprovalDisplayText(String(node))}${workflowApprovalDisplayText(String(superstep))}${workflowApprovalDisplayText(String(attempt))}${workflowApprovalDisplayText(String(active))}${workflowApprovalDisplayText(String(next))}${workflowApprovalDisplayText(String(error))}`;
}

function printWorkflowEvalResult(input: {
  readonly providerId: string;
  readonly workflowPath: string;
  readonly suitePath: string;
  readonly result: WorkflowEvalSuiteResult;
  readonly traceEvents: number;
  readonly traceOut?: string;
  readonly evalStore?: string;
  readonly suiteRecord?: WorkflowEvalSuiteRecord;
  readonly runRecord?: WorkflowEvalRunRecord;
  readonly json: boolean;
}): void {
  const summary = summarizeWorkflowEvalSuiteResult(input.result);
  if (input.json) {
    writeWorkflowDisplayJson(
      withMaskedEvidenceIntegrity({
        provider: input.providerId,
        workflow: input.workflowPath,
        suite: input.suitePath,
        traceEvents: input.traceEvents,
        ...(input.traceOut !== undefined ? { traceOut: input.traceOut } : {}),
        ...(input.evalStore !== undefined ? { evalStore: input.evalStore } : {}),
        ...(input.suiteRecord !== undefined
          ? { suiteRecord: summarizeWorkflowEvalSuiteRecord(input.suiteRecord) }
          : {}),
        ...(input.runRecord !== undefined
          ? { runRecord: summarizeWorkflowEvalRunRecord(input.runRecord) }
          : {}),
        ...summary,
        // Canonical, portable WorkflowEvalSuiteResult so this output can be piped
        // straight into adapt-communication, optimize and release create.
        result: portableWorkflowEvalSuiteResult(input.result),
      }),
    );
    return;
  }

  const lines = [
    `Workflow eval suite: ${workflowApprovalDisplayText(String(input.result.id))}`,
    `Provider: ${workflowApprovalDisplayText(String(input.providerId))}`,
    `Workflow: ${workflowApprovalDisplayText(String(input.workflowPath))}`,
    `Suite: ${workflowApprovalDisplayText(String(input.suitePath))}`,
    `Result: ${workflowApprovalDisplayText(String(input.result.passed ? "passed" : "failed"))} (${workflowApprovalDisplayText(String(input.result.passedCases))}/${workflowApprovalDisplayText(String(input.result.caseResults.length))} cases, score ${workflowApprovalDisplayText(String(input.result.score.toFixed(3)))})`,
    `Trace events: ${workflowApprovalDisplayText(String(input.traceEvents))}`,
    input.traceOut
      ? `Trace output: ${workflowApprovalDisplayText(String(input.traceOut))}`
      : undefined,
    input.evalStore
      ? `Eval store: ${workflowApprovalDisplayText(String(input.evalStore))}`
      : undefined,
    input.suiteRecord
      ? `Saved suite: ${workflowApprovalDisplayText(String(input.suiteRecord.id))} v${workflowApprovalDisplayText(String(input.suiteRecord.version))}`
      : undefined,
    input.runRecord
      ? `Saved run: ${workflowApprovalDisplayText(String(input.runRecord.id))}`
      : undefined,
    "",
    ...input.result.caseResults.map((caseResult) => {
      const failingJudges = caseResult.judgeResults.filter(
        (judge) => !judge.passed && judge.required,
      );
      const suffix = `${failingJudges.length ? `; failed: ${workflowApprovalDisplayText(String(failingJudges.map((judge) => judge.id).join(", ")))}` : ""}${caseResult.repeats !== undefined ? `; runs passed ${caseResult.repeats.passedRuns}/${caseResult.repeats.runs}, score stddev ${caseResult.repeats.stddevScore.toFixed(3)}` : ""}`;
      return `- ${workflowApprovalDisplayText(String(caseResult.id))}: ${workflowApprovalDisplayText(String(caseResult.passed ? "passed" : "failed"))} score=${workflowApprovalDisplayText(String(caseResult.score.toFixed(3)))} workflowRun=${workflowApprovalDisplayText(String(caseResult.workflowRunId))}${workflowApprovalDisplayText(String(suffix))}`;
    }),
  ].filter((line): line is string => line !== undefined);
  writeWorkflowOutput(workflowOutputWriter("stdout"), { lines });
}

function formatWorkflowEvalRunComparison(
  comparison: ReturnType<typeof compareWorkflowEvalRuns>,
  outPath: string | undefined,
): string {
  return [
    `Workflow eval comparison: ${workflowApprovalDisplayText(String(comparison.status))}`,
    `Baseline: ${workflowApprovalDisplayText(String(comparison.baselineRecordId))}`,
    `Candidate: ${workflowApprovalDisplayText(String(comparison.candidateRecordId))}`,
    `Improvements: ${workflowApprovalDisplayText(String(comparison.improvements))}`,
    `Regressions: ${workflowApprovalDisplayText(String(comparison.regressions))}`,
    `Critical regressions: ${workflowApprovalDisplayText(String(comparison.criticalRegressions))}`,
    ...(comparison.changes.length
      ? [
          "Changes:",
          ...comparison.changes.map(
            (change) =>
              `- ${workflowApprovalDisplayText(String(change.id))}: ${workflowApprovalDisplayText(String(change.direction))} (${workflowApprovalDisplayText(String(change.severity))}) ${workflowApprovalDisplayText(String(change.summary))}`,
          ),
        ]
      : ["Changes: none"]),
    outPath !== undefined ? `Out: ${workflowApprovalDisplayText(String(outPath))}` : undefined,
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

function printWorkflowOptimizationResult(input: {
  readonly providerId: string;
  readonly planPath: string;
  readonly result: WorkflowOptimizationResult;
  readonly traceOut?: string;
  readonly selectedWorkflowOut?: string;
  readonly json: boolean;
}): void {
  const summary = summarizeWorkflowOptimizationResult(input.result);
  if (input.json) {
    writeWorkflowDisplayJson(
      withMaskedEvidenceIntegrity({
        provider: input.providerId,
        plan: input.planPath,
        ...(input.traceOut !== undefined ? { traceOut: input.traceOut } : {}),
        ...(input.selectedWorkflowOut !== undefined
          ? { selectedWorkflowOut: input.selectedWorkflowOut }
          : {}),
        result: input.result,
        ...summary,
      }),
    );
    return;
  }

  const shipRouteOptimization = isJsonObject(
    input.result.metadata?.shipCockpitRouteDispatchOptimization,
  )
    ? input.result.metadata.shipCockpitRouteDispatchOptimization
    : undefined;
  const shipRouteOptimizationId =
    typeof shipRouteOptimization?.id === "string" ? shipRouteOptimization.id : undefined;
  const shipRouteOptimizationRecommendations =
    typeof shipRouteOptimization?.recommendations === "number"
      ? shipRouteOptimization.recommendations
      : Array.isArray(shipRouteOptimization?.recommendations)
        ? shipRouteOptimization.recommendations.length
        : undefined;
  const lines = [
    `Workflow optimization: ${workflowApprovalDisplayText(String(input.result.id))}`,
    `Provider: ${workflowApprovalDisplayText(String(input.providerId))}`,
    `Plan: ${workflowApprovalDisplayText(String(input.planPath))}`,
    `Accepted: ${workflowApprovalDisplayText(String(input.result.accepted ? "yes" : "no"))}`,
    `Selected: ${workflowApprovalDisplayText(String(input.result.selected.candidate.id))} workflow=${workflowApprovalDisplayText(String(input.result.selected.candidate.workflow.id))} score=${workflowApprovalDisplayText(String(input.result.selected.score.toFixed(3)))}`,
    `Baseline: ${workflowApprovalDisplayText(String(input.result.baseline.candidate.id))} workflow=${workflowApprovalDisplayText(String(input.result.baseline.candidate.workflow.id))} score=${workflowApprovalDisplayText(String(input.result.baseline.score.toFixed(3)))}`,
    shipRouteOptimizationId !== undefined
      ? `Ship route dispatch profile: ${workflowApprovalDisplayText(String(shipRouteOptimizationId))}${workflowApprovalDisplayText(String(shipRouteOptimizationRecommendations !== undefined ? ` (${shipRouteOptimizationRecommendations} recommendation${shipRouteOptimizationRecommendations === 1 ? "" : "s"})` : ""))}`
      : undefined,
    input.traceOut
      ? `Trace output: ${workflowApprovalDisplayText(String(input.traceOut))}`
      : undefined,
    input.selectedWorkflowOut
      ? `Selected workflow: ${workflowApprovalDisplayText(String(input.selectedWorkflowOut))}`
      : undefined,
    "",
    ...input.result.candidates.map((candidate) => {
      const suffix = candidate.violations.length
        ? `; violations: ${workflowApprovalDisplayText(String(candidate.violations.join("; ")))}`
        : "";
      return `- ${workflowApprovalDisplayText(String(candidate.candidate.id))}: ${workflowApprovalDisplayText(String(candidate.passed ? "passed" : "failed"))} score=${workflowApprovalDisplayText(String(candidate.score.toFixed(3)))} workflow=${workflowApprovalDisplayText(String(candidate.candidate.workflow.id))}${workflowApprovalDisplayText(String(suffix))}`;
    }),
  ].filter((line): line is string => line !== undefined);
  writeWorkflowOutput(workflowOutputWriter("stdout"), { lines });
}

function printAdaptiveWorkflowCommunicationOptimization(input: {
  readonly result: ReturnType<typeof createAdaptiveWorkflowCommunicationOptimizationProfile>;
  readonly resultPaths: readonly string[];
  readonly outPath?: string;
  readonly profileOutPath?: string;
  readonly json: boolean;
}): void {
  const summary = summarizeAdaptiveWorkflowCommunicationOptimization(input.result);
  if (input.json) {
    writeWorkflowDisplayJson({
      resultPaths: [...input.resultPaths],
      ...(input.outPath !== undefined ? { out: input.outPath } : {}),
      ...(input.profileOutPath !== undefined ? { profileOut: input.profileOutPath } : {}),
      ...summary,
    });
    return;
  }

  const lines = [
    `Adaptive communication optimization: ${workflowApprovalDisplayText(String(input.result.id))}`,
    `Strictness: ${workflowApprovalDisplayText(String(input.result.strictness))}`,
    `Evidence: ${workflowApprovalDisplayText(String(input.result.evidenceCount))} failed communication judge(s) from ${workflowApprovalDisplayText(String(input.result.sourceEvalResultIds.length))} workflow eval result(s)`,
    `Recommendations: ${workflowApprovalDisplayText(String(input.result.recommendations.length))}`,
    input.outPath
      ? `Adaptation output: ${workflowApprovalDisplayText(String(input.outPath))}`
      : undefined,
    input.profileOutPath
      ? `Profile output: ${workflowApprovalDisplayText(String(input.profileOutPath))}`
      : undefined,
    "",
    ...input.result.recommendations.map(
      (recommendation) =>
        `- ${workflowApprovalDisplayText(String(recommendation.focus))}: ${workflowApprovalDisplayText(String(recommendation.reason))} (${workflowApprovalDisplayText(String(recommendation.evidence.length))} evidence item${workflowApprovalDisplayText(String(recommendation.evidence.length === 1 ? "" : "s"))})`,
    ),
  ].filter((line): line is string => line !== undefined);
  writeWorkflowOutput(workflowOutputWriter("stdout"), { lines });
}

function printWorkflowCommunicationPolicyRecord(input: {
  readonly storePath: string;
  readonly record: WorkflowCommunicationPolicyRecord;
  readonly json: boolean;
}): void {
  const summary = summarizeWorkflowCommunicationPolicyRecord(input.record);
  if (input.json) {
    writeWorkflowDisplayJson({
      store: input.storePath,
      policy: workflowCommunicationPolicyRecordToJson(input.record),
      summary,
    });
    return;
  }

  const lines = [
    `Workflow communication policy: ${workflowApprovalDisplayText(String(input.record.id))}`,
    `Store: ${workflowApprovalDisplayText(String(input.storePath))}`,
    `Policy: ${workflowApprovalDisplayText(String(input.record.policyId))} v${workflowApprovalDisplayText(String(input.record.version))}`,
    `Status: ${workflowApprovalDisplayText(String(input.record.status))}`,
    `Profile: ${workflowApprovalDisplayText(String(input.record.profileId ?? input.record.profile.id ?? "inline"))}`,
    input.record.workflowId
      ? `Workflow: ${workflowApprovalDisplayText(String(input.record.workflowId))}`
      : undefined,
    input.record.adaptationId
      ? `Adaptation: ${workflowApprovalDisplayText(String(input.record.adaptationId))}`
      : undefined,
    input.record.workflowOptimizationResultId
      ? `Workflow optimization: ${workflowApprovalDisplayText(String(input.record.workflowOptimizationResultId))}`
      : undefined,
    `Evidence: ${workflowApprovalDisplayText(String(input.record.evidenceCount))} item${workflowApprovalDisplayText(String(input.record.evidenceCount === 1 ? "" : "s"))}`,
    `Recommendations: ${workflowApprovalDisplayText(String(input.record.recommendationCount))}`,
    `Fingerprint: ${workflowApprovalDisplayText(String(input.record.fingerprint))}`,
  ].filter((line): line is string => line !== undefined);
  writeWorkflowOutput(workflowOutputWriter("stdout"), { lines });
}

function printWorkflowCommunicationProtocolEvolutionPlan(input: {
  readonly storePath: string;
  readonly resultPaths: readonly string[];
  readonly plan: WorkflowCommunicationProtocolEvolutionPlan;
  readonly record?: WorkflowCommunicationPolicyRecord;
  readonly learning?: WorkflowCommunicationProtocolLearningArtifacts;
  readonly outPath?: string;
  readonly json: boolean;
}): void {
  if (input.json) {
    writeWorkflowDisplayJson({
      store: input.storePath,
      resultPaths: [...input.resultPaths],
      ...(input.outPath !== undefined ? { out: input.outPath } : {}),
      plan: JSON.parse(JSON.stringify(input.plan)) as JsonObject,
      summary: input.plan.summary,
      ...(input.record !== undefined
        ? { policy: workflowCommunicationPolicyRecordToJson(input.record) }
        : {}),
      ...(input.learning !== undefined
        ? {
            learning: {
              artifactPlan: learningArtifactPlanToJson(input.learning.plan),
              ...(input.learning.materialization !== undefined
                ? {
                    materialization: learningArtifactMaterializationToJson(
                      input.learning.materialization,
                    ),
                  }
                : {}),
              ...(input.learning.reviews !== undefined
                ? { reviews: input.learning.reviews.map(learningArtifactReviewRecordToJson) }
                : {}),
              summary: {
                artifacts: input.learning.plan.items.length,
                materialized: input.learning.materialization?.records.length ?? 0,
                reviews: input.learning.reviews?.length ?? 0,
              },
              ...(input.learning.artifactPlanOut !== undefined
                ? { artifactPlanOut: input.learning.artifactPlanOut }
                : {}),
              ...(input.learning.materializationOut !== undefined
                ? { materializationOut: input.learning.materializationOut }
                : {}),
              ...(input.learning.reviewStore !== undefined
                ? { reviewStore: input.learning.reviewStore }
                : {}),
            },
          }
        : {}),
    });
    return;
  }

  const lines = [
    `Workflow communication protocol evolution: ${workflowApprovalDisplayText(String(input.plan.id))}`,
    `Protocol: ${workflowApprovalDisplayText(String(input.plan.protocolId))}`,
    `Ready: ${workflowApprovalDisplayText(String(input.plan.ready ? "yes" : "no"))}`,
    `Evidence: ${workflowApprovalDisplayText(String(Number(input.plan.summary.evidenceCount ?? 0)))} item${workflowApprovalDisplayText(String(Number(input.plan.summary.evidenceCount ?? 0) === 1 ? "" : "s"))}`,
    `Learning actions: ${workflowApprovalDisplayText(String(input.plan.learningActions.length))}`,
    `Rehearsal cases: ${workflowApprovalDisplayText(String(input.plan.rehearsalEvalCases.length))}`,
    `Governance gates: ${workflowApprovalDisplayText(String(input.plan.governanceGates.length))}`,
    input.record
      ? `Recorded policy: ${workflowApprovalDisplayText(String(input.record.id))}`
      : undefined,
    input.learning
      ? `Learning artifacts: ${workflowApprovalDisplayText(String(input.learning.plan.items.length))}`
      : undefined,
    input.learning?.materialization
      ? `Learning materialized records: ${workflowApprovalDisplayText(String(input.learning.materialization.records.length))}`
      : undefined,
    input.learning?.reviews
      ? `Learning reviews queued: ${workflowApprovalDisplayText(String(input.learning.reviews.length))}`
      : undefined,
    input.outPath
      ? `Plan output: ${workflowApprovalDisplayText(String(input.outPath))}`
      : undefined,
    input.learning?.artifactPlanOut
      ? `Learning plan output: ${workflowApprovalDisplayText(String(input.learning.artifactPlanOut))}`
      : undefined,
    input.learning?.materializationOut
      ? `Learning materialization output: ${workflowApprovalDisplayText(String(input.learning.materializationOut))}`
      : undefined,
    input.learning?.reviewStore
      ? `Learning review store: ${workflowApprovalDisplayText(String(input.learning.reviewStore))}`
      : undefined,
    input.plan.reasons.length > 0 ? "" : undefined,
    ...input.plan.reasons.map(
      (reason) => `- BLOCKED ${workflowApprovalDisplayText(String(reason))}`,
    ),
    input.plan.learningActions.length > 0 ? "" : undefined,
    ...input.plan.learningActions.map(
      (action) =>
        `- ${workflowApprovalDisplayText(String(action.priority.toUpperCase()))} ${workflowApprovalDisplayText(String(action.stage))} ${workflowApprovalDisplayText(String(action.action))}: ${workflowApprovalDisplayText(String(action.summary))}`,
    ),
  ].filter((line): line is string => line !== undefined);
  writeWorkflowOutput(workflowOutputWriter("stdout"), { lines });
}

function printWorkflowCommunicationPolicyList(input: {
  readonly storePath: string;
  readonly records: readonly WorkflowCommunicationPolicyRecord[];
  readonly json: boolean;
}): void {
  if (input.json) {
    writeWorkflowDisplayJson({
      store: input.storePath,
      count: input.records.length,
      policies: input.records.map(workflowCommunicationPolicyRecordToJson),
      summaries: input.records.map(summarizeWorkflowCommunicationPolicyRecord),
    });
    return;
  }

  const lines = [
    `Workflow communication policies: ${workflowApprovalDisplayText(String(input.records.length))}`,
    `Store: ${workflowApprovalDisplayText(String(input.storePath))}`,
    "",
    ...input.records.map(
      (record) =>
        `- ${workflowApprovalDisplayText(String(record.id))}: ${workflowApprovalDisplayText(String(record.policyId))} v${workflowApprovalDisplayText(String(record.version))} ${workflowApprovalDisplayText(String(record.status))} profile=${workflowApprovalDisplayText(String(record.profileId ?? record.profile.id ?? "inline"))}`,
    ),
  ];
  writeWorkflowOutput(workflowOutputWriter("stdout"), { lines });
}

function printPersonalProcessStatus(input: {
  readonly statePath: string;
  readonly record: PersonalAgentProcessRecord;
  readonly json: boolean;
}): void {
  const summary = summarizePersonalAgentProcess(input.record);
  if (input.json) {
    writeJson({
      state: input.statePath,
      process: summary,
      sessions: input.record.sessions,
      channelBindings: input.record.channelBindings,
      recentEvents: input.record.events.slice(-10),
    });
    return;
  }

  const lines = [
    `Personal process: ${input.record.id}`,
    `Agent: ${input.record.agentId}`,
    `Status: ${input.record.status}`,
    `PID: ${input.record.pid ?? "unknown"}`,
    `Server: ${input.record.serverUrl ?? "not attached"}`,
    `Workspace: ${input.record.workspaceRoot ?? "not set"}`,
    `Heartbeat: ${input.record.heartbeatAt ?? "none"}`,
    `Sessions: ${input.record.sessions.length}`,
    `Channel bindings: ${input.record.channelBindings.length}`,
    `Events: ${input.record.events.length}`,
    `State: ${input.statePath}`,
    input.record.stopReason ? `Stop reason: ${input.record.stopReason}` : undefined,
  ].filter((line): line is string => line !== undefined);
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printSimulationResult(input: {
  readonly providerId: string;
  readonly specPath: string;
  readonly scenarioPath: string;
  readonly result: SimulationResult;
  readonly traceOut?: string;
  readonly json: boolean;
}): void {
  const summary = summarizeSimulationResult(input.result);
  if (input.json) {
    writeJson(
      withMaskedEvidenceIntegrity({
        provider: input.providerId,
        spec: input.specPath,
        scenario: input.scenarioPath,
        ...(input.traceOut !== undefined ? { traceOut: input.traceOut } : {}),
        ...summary,
      }),
    );
    return;
  }

  const lines = [
    `Simulation: ${input.result.id}`,
    `Provider: ${input.providerId}`,
    `Spec: ${input.specPath}`,
    `Scenario: ${input.scenarioPath}`,
    `Result: ${input.result.passed ? "passed" : "failed"} (${input.result.passedTurns}/${input.result.turnResults.length} turns, score ${input.result.score.toFixed(3)})`,
    input.traceOut ? `Trace events: ${input.traceOut}` : undefined,
    "",
    ...input.result.turnResults.map((turn) => {
      const failingJudges = turn.judgeResults.filter((judge) => !judge.passed && judge.required);
      const suffix = failingJudges.length
        ? `; failed: ${failingJudges.map((judge) => judge.id).join(", ")}`
        : "";
      return `- ${turn.id}: ${turn.passed ? "passed" : "failed"} score=${turn.score.toFixed(3)} trace=${turn.traceId}${suffix}`;
    }),
  ].filter((line): line is string => line !== undefined);
  process.stdout.write(`${lines.join("\n")}\n`);
}

/**
 * Each distinct case error once, with how many cases it ended: six cases refused the same way are one line, not six. A
 * provider's error can echo a key (a 401 body), so each message is masked before it is grouped or printed.
 */
export function evalErrorSummaryLines(result: EvalSuiteResult, keyToMask?: string): string[] {
  const counts = new Map<string, number>();
  for (const caseResult of result.caseResults) {
    if (caseResult.error === undefined) continue;
    // As an echoed value: the env values, the shapes, and every key saved in the connect store (lens 14871 A2); first the key it sent (r10).
    const message = maskEchoedValue(withEvalKeyMasked(caseResult.error, keyToMask));
    counts.set(message, (counts.get(message) ?? 0) + 1);
  }
  if (counts.size === 0) return [];
  return [
    "",
    ...[...counts].map(
      ([message, count]) => `Error: ${message} (${count} of ${result.caseResults.length} cases)`,
    ),
  ];
}

/** What `omega eval --provider chat-completions` knows for the Fix line after a refused model call (UX walk E5/E6). */
export interface EvalModelCallFixContext {
  /** The variable the key is read from: `--api-key-env`, or OMEGA_MODEL_API_KEY. */
  readonly keyVariable: string;
  /** Whether that variable held a key (set and not empty), so one was sent. */
  readonly keySent: boolean;
  /** `--base-url` as given; only its protocol and host are ever printed (a gateway can carry a token in the path). */
  readonly baseUrl?: string;
}

/**
 * The Fix sentence (without `Fix: `) for `omega eval --provider chat-completions` when some case's model call failed with
 * a 401 or a 403, or undefined: no context (another provider), or no such failure. It names the key variable and the
 * endpoint, never the key.
 */
export function evalModelCallFix(
  errors: readonly string[],
  context: EvalModelCallFixContext | undefined,
): string | undefined {
  if (context === undefined) return undefined;
  if (
    !errors.some(
      (message) => message.includes(" failed: 401 ") || message.includes(" failed: 403 "),
    )
  )
    return undefined;
  const variable = environmentVariableNameForMessage(context.keyVariable);
  const endpoint = evalEndpointForMessage(context.baseUrl);
  return context.keySent
    ? `${endpoint} refused the key in ${variable}. Check that key and --base-url, then re-run.`
    : `no API key was sent. Set ${variable} to a key that ${endpoint} accepts, then re-run.`;
}

/** `baseUrl` as protocol and host (never userinfo, path, query or fragment), masked; "the model endpoint" when missing or unparsable. */
function evalEndpointForMessage(baseUrl: string | undefined): string {
  if (baseUrl === undefined || baseUrl.length === 0) return "the model endpoint";
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return "the model endpoint";
  }
  return maskEchoedValue(`${parsed.protocol}//${parsed.host}`);
}

type EvalCaseOutcome = EvalSuiteResult["caseResults"][number];

/**
 * Whether a case reads `errored`: the CI gate's predicate, shared by the text, --json and JUnit output. A repeated case
 * (`--repeats` above 1) is errored when every run errored; one judged run makes it read failed or passed (S4).
 */
function evalCaseErrored(caseResult: EvalCaseOutcome): boolean {
  return evalGateCaseErrored(caseResult);
}

/** What failed: a model or provider error is "the model call"; any other throw (a budget stop, a tool) is "the run". */
function evalErrorCause(error: string | undefined): string {
  return error !== undefined && error.startsWith("Model provider ") ? "the model call" : "the run";
}

/** How many of the suite's cases ended in an error and were not judged. */
function evalErroredCaseCount(result: EvalSuiteResult): number {
  return result.caseResults.filter(evalCaseErrored).length;
}

/** The suite's verdict for `omega eval`: the gate's suite status, so the text, --json, JUnit and exit code agree. */
export function evalSuiteVerdict(result: EvalSuiteResult): "passed" | "failed" | "errored" {
  // Failed when a judged case failed; else errored when any case errored, so it was not judged (every case, or some
  // beside cases that passed); else passed.
  return evalSuiteStatus(result);
}

/** The Result line when every case errored: "the model call" only when every error is a model or provider error. */
export function evalErroredResultLine(result: EvalSuiteResult): string {
  const allModel = result.caseResults.every(
    (caseResult) => evalErrorCause(caseResult.error) === "the model call",
  );
  return `Result: errored (${allModel ? "the model call" : "the run"} failed for all ${result.caseResults.length} cases, so none was judged)`;
}

/** One case's line in the text output of `omega eval`. */
export function evalCaseLine(caseResult: EvalCaseOutcome): string {
  const failingJudges = (evalCaseJudgedFailure(caseResult)?.judgeResults ?? []).filter(
    (judge) => !judge.passed && judge.required,
  ); // an errored run was not judged
  const repeats =
    caseResult.repeats !== undefined
      ? `; runs passed ${caseResult.repeats.passedRuns}/${caseResult.repeats.runs}, score stddev ${caseResult.repeats.stddevScore.toFixed(3)}`
      : "";
  // A case whose run threw was never judged: it reads errored, not failed (UX walk E5/E6).
  if (evalCaseErrored(caseResult))
    return `- ${caseResult.id}: errored${evalErroredTurnLabel(caseResult)} trace=${caseResult.traceId}; ${evalErrorCause(caseResult.error)} failed, so the case was not judged`;
  const suffix = `${failingJudges.length ? `; failed: ${failingJudges.map((judge) => judge.id).join(", ")}` : ""}${caseResult.error !== undefined ? "; errored" : ""}${repeats}`;
  return `- ${caseResult.id}: ${caseResult.passed ? "passed" : "failed"} score=${caseResult.score.toFixed(3)} trace=${caseResult.traceId}${suffix}`;
}

/** A JSON value with every string masked as {@link redactWithKnownValues} masks text, after the key eval sent (r10); keys and other values as they are. */
function redactJsonStrings(value: JsonValue, keyToMask?: string): JsonValue {
  if (typeof value === "string") return redactWithKnownValues(withEvalKeyMasked(value, keyToMask));
  if (Array.isArray(value))
    return value.map((entry: JsonValue) => redactJsonStrings(entry, keyToMask));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        redactJsonStrings(entry as JsonValue, keyToMask),
      ]),
    );
  }
  return value;
}

function printEvalResult(input: {
  readonly providerId: string;
  readonly providerLabel?: string; // the Provider line; --json's `provider` stays the id
  readonly agentName: string; // the agent spec's name: --json's `name` when the suite has none (walk 2 E6)
  readonly specPath: string;
  readonly suitePath: string;
  readonly result: EvalSuiteResult;
  readonly traceOut?: string;
  readonly regression?: RegressionOutputSummary;
  readonly recorded?: RecordedEvalRun;
  readonly json: boolean;
  readonly modelCallFix?: EvalModelCallFixContext;
  readonly keyToMask?: string; // the key eval sent: masked wherever it is echoed, never printed
}): void {
  const summary = summarizeEvalSuiteResult(input.result);
  const verdict = evalSuiteVerdict(input.result);
  const errored = evalErroredCaseCount(input.result);
  const fix = evalModelCallFix(
    input.result.caseResults.flatMap((caseResult) =>
      caseResult.error !== undefined ? [caseResult.error] : [],
    ),
    input.modelCallFix,
  );
  if (input.json) {
    writeJson(
      withMaskedEvidenceIntegrity({
        provider: input.providerId,
        spec: input.specPath,
        suite: input.suitePath,
        status: verdict,
        ...(fix !== undefined ? { fix } : {}),
        ...(input.traceOut !== undefined ? { traceOut: input.traceOut } : {}),
        ...(input.regression !== undefined ? { regression: input.regression } : {}),
        ...(input.recorded !== undefined
          ? { evalStore: input.recorded.evalStore, evalRunId: input.recorded.runRecord.id }
          : {}),
        providerLabel: input.providerLabel ?? input.providerId, // the Provider line: the route and model, not only the id (a chat-completions endpoint can be registered as echo)
        // A provider's error can echo a key (a 401 body) into a case's, turn's or tool result's error: every string is masked.
        ...(redactJsonStrings(
          evalJsonSummary(input.result, summary, input.agentName),
          input.keyToMask,
        ) as JsonObject),
      }),
    );
    return;
  }

  const lines = [
    `Eval suite: ${input.result.id}`,
    `Provider: ${input.providerLabel ?? input.providerId}`,
    `Spec: ${input.specPath}`,
    `Suite: ${input.suitePath}`,
    verdict === "errored" && errored === input.result.caseResults.length // every case errored: none was judged
      ? evalErroredResultLine(input.result)
      : `Result: ${verdict} (${input.result.passedCases}/${input.result.caseResults.length} cases, score ${input.result.score.toFixed(3)}${errored > 0 ? `; ${errored} errored` : ""})`,
    input.traceOut ? `Trace events: ${input.traceOut}` : undefined,
    input.regression && !input.regression.skipped
      ? `Regression suite: ${input.regression.path} (${input.regression.cases} ${input.regression.mode} case${input.regression.cases === 1 ? "" : "s"})`
      : undefined,
    input.regression?.skipped ? `Regression suite skipped: ${input.regression.reason}` : undefined,
    ...recordedEvalRunLines(input.recorded),
    "",
    ...evalCaseLines(input.result, input.keyToMask),
    ...evalErrorSummaryLines(input.result, input.keyToMask),
    ...(fix !== undefined ? [`Fix: ${fix}`] : []),
  ].filter((line): line is string => line !== undefined);
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printBenchRun(input: {
  readonly task: TerminalBenchTask;
  readonly providerId: string;
  readonly sandboxMode: string;
  readonly output: RunOutput;
  readonly validation?: TerminalBenchValidationResult;
  readonly freshness?: TerminalBenchWorkspaceFreshness;
  readonly json: boolean;
  readonly smokeTaskDir?: string;
}): void {
  const credited = input.freshness === undefined || input.freshness.credited;
  if (input.json) {
    writeJson({
      task: summarizeTask(input.task),
      provider: input.providerId,
      sandbox: input.sandboxMode,
      run: summarizeRun(input.output),
      ...(input.freshness
        ? { freshness: summarizeTerminalBenchWorkspaceFreshness(input.freshness) }
        : {}),
      // `credited` is a verdict, so it appears only where a freshness check
      // actually produced one (bench smoke has its own path and runs none).
      ...(input.validation
        ? {
            validation:
              input.freshness === undefined
                ? summarizeValidation(input.validation)
                : { ...summarizeValidation(input.validation), credited },
          }
        : {}),
      ...(input.smokeTaskDir ? { smokeTaskDir: input.smokeTaskDir } : {}),
    });
    return;
  }

  const lines = [
    `Task: ${input.task.id}`,
    `Provider: ${input.providerId}`,
    `Sandbox: ${input.sandboxMode}`,
    `Run: ${input.output.id}`,
    `Trace: ${input.output.traceId}`,
    `Tool calls: ${input.output.toolResults.length}`,
    `Learning items: ${input.output.learningItems.length}`,
    `Memories written: ${input.output.memoriesWritten.length}`,
    // One plain line, only when the run's verifier was active (RunOutput.verificationVerdict).
    verificationVerdictLine(input.output.verificationVerdict),
    input.smokeTaskDir ? `Smoke task kept at: ${input.smokeTaskDir}` : undefined,
    "",
    `Final output: ${renderContent(input.output.content)}`,
    input.validation ? "" : undefined,
    input.validation
      ? `Validation: ${input.validation.passed ? "passed" : "failed"}${credited ? "" : " (NOT CREDITED)"} (${input.validation.durationMs}ms)`
      : undefined,
    input.validation ? `Command: ${input.validation.command}` : undefined,
    input.freshness ? `Workspace freshness: ${input.freshness.status}` : undefined,
    ...(input.freshness?.reasons ?? []).map((reason) => `! ${reason}`),
    input.validation?.result.stdout ? `stdout:\n${input.validation.result.stdout}` : undefined,
    input.validation?.result.stderr ? `stderr:\n${input.validation.result.stderr}` : undefined,
  ].filter((line): line is string => line !== undefined);
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printBenchRepair(input: {
  readonly task: TerminalBenchTask;
  readonly providerId: string;
  readonly sandboxMode: string;
  readonly result: TerminalBenchRepairRunResult;
  readonly record?: TerminalBenchRepairRunRecord;
  readonly storePath?: string;
  readonly checkpointStorePath?: string;
  readonly snapshotStorePath?: string;
  readonly patchCapture?: {
    readonly captureId: string;
    readonly status: string;
    readonly method: string;
    readonly summary: string;
    readonly diffRedacted: boolean;
    readonly stats: {
      readonly filesChanged: number;
      readonly insertions: number;
      readonly deletions: number;
    };
  };
  readonly patchCaptureRecordId?: string;
  readonly json: boolean;
}): void {
  if (input.json) {
    writeJson({
      task: summarizeTask(input.task),
      provider: input.providerId,
      sandbox: input.sandboxMode,
      repair: summarizeRepair(input.result),
      ...(input.record !== undefined
        ? { repairRecord: summarizeRepairRunRecord(input.record), repairStore: input.storePath }
        : {}),
      ...(input.checkpointStorePath !== undefined
        ? { checkpointStore: input.checkpointStorePath }
        : {}),
      ...(input.snapshotStorePath !== undefined ? { snapshotStore: input.snapshotStorePath } : {}),
      ...(input.patchCapture !== undefined
        ? {
            patchCapture: {
              captureId: input.patchCapture.captureId,
              status: input.patchCapture.status,
              method: input.patchCapture.method,
              filesChanged: input.patchCapture.stats.filesChanged,
              insertions: input.patchCapture.stats.insertions,
              deletions: input.patchCapture.stats.deletions,
              diffRedacted: input.patchCapture.diffRedacted,
              summary: input.patchCapture.summary,
              ...(input.patchCaptureRecordId !== undefined
                ? { recordId: input.patchCaptureRecordId }
                : {}),
            },
          }
        : {}),
    });
    return;
  }

  const finalValidation = input.result.finalValidation;
  const lines = [
    `Task: ${input.task.id}`,
    `Provider: ${input.providerId}`,
    `Sandbox: ${input.sandboxMode}`,
    input.record !== undefined ? `Repair run: ${input.record.id}` : undefined,
    input.storePath !== undefined ? `Repair store: ${input.storePath}` : undefined,
    input.checkpointStorePath !== undefined
      ? `Checkpoint store: ${input.checkpointStorePath}`
      : undefined,
    input.snapshotStorePath !== undefined
      ? `Snapshot store: ${input.snapshotStorePath}`
      : undefined,
    input.result.checkpointSummary !== undefined
      ? `Checkpoints: ${input.result.checkpointSummary.checkpointCount} latest=${input.result.checkpointSummary.lastCheckpointId ?? "n/a"} resumableSteps=${input.result.checkpointSummary.resumableSteps}`
      : undefined,
    `Repair: ${input.result.status} (${input.result.iterationsCompleted} iteration${input.result.iterationsCompleted === 1 ? "" : "s"}, ${input.result.durationMs}ms)`,
    input.result.failureAnalysis
      ? `Failure category: ${input.result.failureAnalysis.primaryCategory}`
      : undefined,
    input.patchCapture !== undefined
      ? `Patch capture: ${input.patchCapture.captureId} (${input.patchCapture.stats.filesChanged} file${input.patchCapture.stats.filesChanged === 1 ? "" : "s"}${input.patchCaptureRecordId !== undefined ? `, ledger ${input.patchCaptureRecordId}` : ""})`
      : undefined,
    input.result.integrity !== undefined
      ? `Integrity: antiLeak=${input.result.integrity.antiLeakChecksPassed ? "passed" : "failed"} pristineGraded=${input.result.integrity.pristineGraded ? "yes" : "no"} violations=${input.result.integrity.violations.length}`
      : undefined,
    finalValidation
      ? `Final validation: ${finalValidation.passed ? "passed" : "failed"} (${finalValidation.durationMs}ms)`
      : undefined,
    finalValidation ? `Command: ${finalValidation.command}` : undefined,
    "",
    ...input.result.steps.map((step) => {
      const validation = step.validation
        ? ` validation=${step.validation.passed ? "passed" : "failed"}`
        : "";
      const run = step.runId ? ` run=${step.runId}` : "";
      return `- i${step.iteration} [${step.phase}] ${step.status}${run} tools=${step.toolResults.length}${validation}`;
    }),
    finalValidation?.result.stdout ? `stdout:\n${finalValidation.result.stdout}` : undefined,
    finalValidation?.result.stderr ? `stderr:\n${finalValidation.result.stderr}` : undefined,
  ].filter((line): line is string => line !== undefined);
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printWorkerResult(input: {
  readonly path: string;
  readonly providerId: string;
  readonly result: DurableRunWorkerResult;
  readonly traceEvents: number;
  readonly json: boolean;
  readonly verdict: WorkerExitVerdict;
  readonly stale?: StaleRunningReport | undefined;
}): void {
  if (input.json) {
    // The JSON is unchanged apart from `exit`, so existing parsers keep working while a caller
    // that reads the body can see the same verdict the process exit code carries.
    writeJson({
      runStore: input.path,
      provider: input.providerId,
      traceEvents: input.traceEvents,
      worker: summarizeWorkerResult(input.result),
      exit: {
        code: input.verdict.code,
        reason: input.verdict.reason,
        failedRunIds: [...input.verdict.failedRunIds],
        ...(input.stale !== undefined ? { stale: workerStaleJson(input.stale) } : {}), // `reason` keeps its idle wording for parsers that compare it
      },
    });
    return;
  }

  const lines = [
    `Worker: ${input.result.workerId}`,
    `Provider: ${input.providerId}`,
    `Run store: ${input.path}`,
    `Dispatched: ${input.result.dispatched}`,
    `Stopped: ${input.result.stoppedReason}`,
    `Trace events: ${input.traceEvents}`,
    "",
    ...input.result.runs.map(
      (record) => `- ${record.id}: ${record.status}${record.error ? ` (${record.error})` : ""}`,
    ),
    ...workerMissingProviderHints(input.result.runs, input.providerId),
    "",
    `Exit ${input.verdict.code}: ${input.stale?.cause ?? input.verdict.reason}`,
    ...(input.stale !== undefined ? [input.stale.hint] : []),
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printSwarmWorkerResult(result: SwarmWorkerResult, json: boolean): void {
  if (json) {
    writeJson({
      server: result.serverUrl,
      worker: result,
      exit: {
        code: result.runs.some((run) => run.status !== "completed") ? 1 : 0,
        reason: result.stoppedReason,
        failedWorkIds: result.runs
          .filter((run) => run.status !== "completed")
          .map((run) => run.workId),
      },
    });
    return;
  }
  process.stdout.write(
    [
      `Worker: ${result.workerId}`,
      `Server: ${result.serverUrl}`,
      `Slots: ${result.slots}`,
      `Dispatched: ${result.dispatched}`,
      `Stopped: ${result.stoppedReason}`,
      "",
      ...result.runs.map(
        (run) =>
          `- ${run.workId}: ${run.status}${run.error !== undefined ? ` (${run.error})` : ""}`,
      ),
    ].join("\\n") + "\\n",
  );
}

function printRemoteWorkerResult(input: {
  readonly result: RemoteWorkerResult;
  readonly traceEvents: number;
  readonly json: boolean;
  readonly verdict: WorkerExitVerdict;
}): void {
  if (input.json) {
    writeJson({
      server: input.result.serverUrl,
      provider: input.result.providerId,
      traceEvents: input.traceEvents,
      worker: withRemoteWorkerRunAdvice(input.result),
      exit: {
        code: input.verdict.code,
        reason: input.verdict.reason,
        failedRunIds: [...input.verdict.failedRunIds],
      },
    });
    return;
  }

  const lines = [
    `Worker: ${input.result.workerId}`,
    `Provider: ${input.result.providerId}`,
    `Server: ${input.result.serverUrl}`,
    `Dispatched: ${input.result.dispatched}`,
    `Stopped: ${input.result.stoppedReason}`,
    `Trace events: ${input.traceEvents}`,
    "",
    ...withRemoteWorkerRunAdvice(input.result).runs.map(
      (run) =>
        `- ${String(run.id)}: ${String(run.status)}${run.error ? ` (${String(run.error)})` : ""}`,
    ),
    "",
    `Exit ${input.verdict.code}: ${input.verdict.reason}`,
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printValidation(validation: TerminalBenchValidationResult, json: boolean): void {
  if (json) {
    writeJson(summarizeValidation(validation));
    return;
  }

  process.stdout.write(
    [
      `Task: ${validation.taskId}`,
      `Validation: ${validation.passed ? "passed" : "failed"} (${validation.durationMs}ms)`,
      `Command: ${validation.command}`,
      validation.result.stdout ? `stdout:\n${validation.result.stdout}` : undefined,
      validation.result.stderr ? `stderr:\n${validation.result.stderr}` : undefined,
    ]
      .filter((line): line is string => line !== undefined)
      .join("\n") + "\n",
  );
}

function summarizeRun(output: RunOutput): JsonObject {
  return {
    id: output.id,
    traceId: output.traceId,
    agentId: output.agentId,
    sessionId: output.sessionId,
    content: typeof output.content === "string" ? output.content : JSON.stringify(output.content),
    ...(output.outputTruncation !== undefined ? { outputTruncation: output.outputTruncation } : {}),
    ...(output.verificationVerdict !== undefined
      ? { verificationVerdict: output.verificationVerdict }
      : {}),
    toolResults: output.toolResults.map((result) => ({
      id: result.id,
      name: result.name,
      ok: result.ok,
      error: result.error ?? "",
      content: result.content,
    })),
    learningItems: output.learningItems.length,
    memoriesWritten: output.memoriesWritten.length,
    metadata: output.metadata ?? null,
  };
}

function summarizeRepair(result: TerminalBenchRepairRunResult): JsonObject {
  return {
    id: result.id,
    taskId: result.taskId,
    status: result.status,
    branchId: result.branchId ?? "",
    parentRunId: result.parentRunId ?? "",
    resumeFromRunId: result.resumeFromRunId ?? "",
    inheritedSteps: result.inheritedSteps,
    startedAt: result.startedAt,
    endedAt: result.endedAt,
    durationMs: result.durationMs,
    iterationsCompleted: result.iterationsCompleted,
    steps: result.steps.map((step) => ({
      iteration: step.iteration,
      stepId: step.stepId,
      phase: step.phase,
      title: step.title,
      status: step.status,
      durationMs: step.durationMs,
      runId: step.runId ?? "",
      traceId: step.traceId ?? "",
      outputPreview: step.outputPreview,
      toolResults: step.toolResults.map((tool) => ({
        id: tool.id,
        name: tool.name,
        ok: tool.ok,
        error: tool.error ?? "",
        contentPreview: tool.contentPreview,
        metadata: tool.metadata ?? null,
      })),
      validation: step.validation ? summarizeValidation(step.validation) : null,
      error: step.error ?? "",
    })),
    finalValidation: result.finalValidation ? summarizeValidation(result.finalValidation) : null,
    finalRun: result.finalRun ? summarizeRunPreview(result.finalRun) : null,
    failureAnalysis: result.failureAnalysis
      ? (JSON.parse(JSON.stringify(result.failureAnalysis)) as JsonObject)
      : null,
    checkpointSummary: result.checkpointSummary
      ? (JSON.parse(JSON.stringify(result.checkpointSummary)) as JsonObject)
      : null,
    integrity: result.integrity
      ? (JSON.parse(
          JSON.stringify({
            antiLeakChecksPassed: result.integrity.antiLeakChecksPassed,
            integrityFailed: result.integrity.integrityFailed,
            pristineGraded: result.integrity.pristineGraded,
            violations: result.integrity.violations,
          }),
        ) as JsonObject)
      : null,
  };
}

function summarizeWorkerResult(result: DurableRunWorkerResult): JsonObject {
  return {
    workerId: result.workerId,
    dispatched: result.dispatched,
    idlePolls: result.idlePolls,
    startedAt: result.startedAt,
    endedAt: result.endedAt,
    durationMs: result.durationMs,
    stoppedReason: result.stoppedReason,
    runs: result.runs.map(summarizeDurableRun),
  };
}

function summarizeRunPreview(output: RunOutput): JsonObject {
  return {
    id: output.id,
    traceId: output.traceId,
    agentId: output.agentId,
    sessionId: output.sessionId,
    contentPreview: cutForDisplay(renderContent(output.content), 600),
    ...(output.outputTruncation !== undefined ? { outputTruncation: output.outputTruncation } : {}),
    ...(output.verificationVerdict !== undefined
      ? { verificationVerdict: output.verificationVerdict }
      : {}),
    toolResults: output.toolResults.length,
    learningItems: output.learningItems.length,
    memoriesWritten: output.memoriesWritten.length,
  };
}

function workflowRunInputFromArgs(
  args: string[],
  workflowPath: string,
  source: string,
  metadata: JsonObject = {},
): AgentWorkflowRunInput {
  const sessionId = valueAfter(args, "--session-id");
  const userId = valueAfter(args, "--user-id");
  const workspaceId = valueAfter(args, "--workspace-id");
  return {
    input: parseWorkflowInput(args),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(userId !== undefined ? { userId } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    metadata: {
      workflowPath,
      source,
      ...metadata,
    },
  };
}

async function remoteWorkflowRunBody(
  args: string[],
  workflowPath: string,
  workflow: AgentWorkflow,
): Promise<JsonObject> {
  const workflowInput = workflowRunInputFromArgs(args, workflowPath, "omega-cli-remote");
  const agents = await loadWorkflowAgents(args);
  const contractPolicy = await contractPolicyFromArgs(args);
  return {
    workflow: jsonValue(workflow),
    input: jsonValue(workflowInput.input),
    ...(workflowInput.sessionId !== undefined ? { sessionId: workflowInput.sessionId } : {}),
    ...(workflowInput.userId !== undefined ? { userId: workflowInput.userId } : {}),
    ...(workflowInput.workspaceId !== undefined ? { workspaceId: workflowInput.workspaceId } : {}),
    ...(workflowInput.metadata !== undefined
      ? { metadata: jsonObject(workflowInput.metadata) }
      : {}),
    ...(agents.length ? { agents: jsonValue(agents) } : {}),
    ...(contractPolicy !== undefined ? { contractPolicy: jsonValue(contractPolicy) } : {}),
  };
}

function providerRegistryForAgent(provider: ModelProvider, agent: AgentSpec): ProviderRegistry {
  const registry = new ProviderRegistry().register(provider);
  if (provider.id !== agent.model) {
    registry.register({
      id: agent.model,
      get supports() {
        return provider.supports;
      },
      get toolResultMedia() {
        return provider.toolResultMedia;
      },
      generate: (request) =>
        provider.generate(projectModelRequestForProviderToolResultMedia(provider, request)),
      ...(provider.stream
        ? {
            async *stream(request) {
              const physicalRequest = projectModelRequestForProviderToolResultMedia(
                provider,
                request,
              );
              yield* provider.stream!(physicalRequest);
            },
          }
        : {}),
    });
  }
  return registry;
}

function normalizeServerUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

function allowOriginsFromArgs(args: string[]): readonly string[] | undefined {
  const values = valuesAfter(args, "--allow-origin")
    .flatMap((value) => splitLiteral(value, ","))
    .map((value) => value.trim())
    .filter(Boolean);
  return values.length > 0 ? Array.from(new Set(values)) : undefined;
}

function serverApiKeyFromArgs(
  args: string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const envName = valueAfter(args, "--server-api-key-env");
  if (envName === undefined) {
    return undefined;
  }
  const apiKey = env[envName]?.trim();
  if (!apiKey) {
    throw new Error(
      `Environment variable ${environmentVariableNameForMessage(envName)} is required by --server-api-key-env.`,
    );
  }
  return apiKey;
}

function serverAuthFromArgs(args: string[]): ServerAuth {
  const apiKey = serverApiKeyFromArgs(args);
  if (apiKey === undefined) {
    return { enabled: false, headers: {} };
  }
  return {
    enabled: true,
    headers: {
      authorization: `Bearer ${apiKey}`,
    },
  };
}

function swarmAuthFromArgs(args: string[]): ServerAuth {
  const token = valueAfter(args, "--token") ?? valueAfter(args, "--join-token");
  if (token === undefined || token.trim() === "") {
    throw new Error("omega worker --swarm requires the hub-issued interim bearer in --token.");
  }
  return { enabled: true, headers: { authorization: `Bearer ${token}` } };
}

function swarmLabelsFromArgs(args: string[]): Readonly<Record<string, string>> {
  const labels: Record<string, string> = {};
  for (const value of valuesAfter(args, "--labels")) {
    const separator = value.indexOf("=");
    if (separator <= 0) throw new Error("--labels expects k=v.");
    const key = value.slice(0, separator).trim();
    const label = value.slice(separator + 1).trim();
    if (!key || !label) throw new Error("--labels expects a non-empty k=v.");
    labels[key] = label;
  }
  return labels;
}

function summarizeWorkflowRun(output: AgentWorkflowRunOutput): JsonObject {
  return {
    id: output.id,
    workflowId: output.workflowId,
    traceId: output.traceId,
    status: output.status,
    supersteps: output.supersteps,
    output: workflowValueToJson(output.output),
    steps: output.steps.map((step) => ({
      nodeId: step.nodeId,
      kind: step.kind,
      status: step.status,
      superstep: step.superstep,
      runtimeRunId: step.runtimeRunId ?? "",
      runtimeTraceId: step.runtimeTraceId ?? "",
      tool: step.toolResult?.name ?? "",
      error: step.error ?? "",
    })),
    checkpoints: output.checkpoints.map((checkpoint) => ({
      id: checkpoint.id,
      phase: checkpoint.phase,
      superstep: checkpoint.superstep,
      completedNodeIds: [...checkpoint.completedNodeIds],
      scheduledNodeIds: [...checkpoint.scheduledNodeIds],
      matchedEdgeIds: [...checkpoint.matchedEdgeIds],
      nextNodeIds: [...checkpoint.nextNodeIds],
      state: checkpoint.state,
    })),
  };
}

function summarizeValidation(validation: TerminalBenchValidationResult): JsonObject {
  return {
    taskId: validation.taskId,
    passed: validation.passed,
    durationMs: validation.durationMs,
    command: validation.command,
    ...(validation.pristineGraded !== undefined
      ? { pristineGraded: validation.pristineGraded }
      : {}),
    result: {
      exitCode: validation.result.exitCode,
      timedOut: validation.result.timedOut,
      stdout: validation.result.stdout,
      stderr: validation.result.stderr,
    },
  };
}

function renderContent(content: RunOutput["content"]): string {
  return typeof content === "string" ? content : JSON.stringify(content);
}

function renderWorkflowValue(value: JsonValue | ContentPart[]): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function workflowValueToJson(value: JsonValue | ContentPart[]): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function requiredTaskDir(args: string[], command: string): string {
  const taskDir = valueAfter(args, "--task") ?? (args[0]?.startsWith("--") ? undefined : args[0]);
  if (!taskDir) {
    throw new Error(`Usage: omega bench ${command} <taskDir>`);
  }
  return taskDir;
}

function workflowPathFromArgs(args: string[], command: string): string {
  const workflowPath =
    valueAfter(args, "--workflow") ??
    firstPositionalArg(args, [
      "--workflow",
      "--input",
      "--input-json",
      "--suite",
      "--workflow-suite",
      "--session-id",
      "--trace-out",
      "--run-store",
      "--server",
      "--server-url",
      "--server-api-key-env",
      "--spec",
      "--user-id",
      "--workspace-id",
      "--provider",
      "--provider-id",
      "--base-url",
      "--model",
      "--api-key-env",
      "--max-turns",
      "--max-supersteps",
      "--repeats",
      "--policy",
      "--contract-policy",
      "--policy-file",
      "--contract-policy-file",
    ]) ??
    "omega.workflow.json";
  if (!workflowPath) {
    throw new Error(
      `Usage: omega workflow ${workflowApprovalDisplayText(String(command))} <omega.workflow.json>`,
    );
  }
  return workflowPath;
}

function workflowCommunicationPolicyStorePath(args: string[]): string {
  return (
    valueAfter(args, "--store") ??
    valueAfter(args, "--policy-store") ??
    valueAfter(args, "--communication-policy-store") ??
    ".omega/workflow-communication-policies.json"
  );
}

async function materializeDelegatedWorkTeamOptimizationMemoryRecord(
  memory: FileMemoryStore,
  profile: Parameters<typeof omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput>[0],
  options: Parameters<typeof omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput>[1],
): Promise<{
  readonly created: boolean;
  readonly record: MemoryRecord;
  readonly legacyActiveRecord: boolean;
}> {
  // Idempotent per tenancy: only a copy in exactly the scope and ids this run writes (ingestion's sameTenancy) is this one. The input reads null-prototype copies, so an id only a polluted Object.prototype holds is no part of this run's tenancy.
  const input = omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput(
    Object.assign(Object.create(null) as typeof profile, profile),
    Object.assign(Object.create(null) as NonNullable<typeof options>, options),
  );
  const existing = (await memory.list()).find(
    (record) =>
      isOmegaDelegatedWorkTeamOptimizationMemoryRecord(record, profile) &&
      sameTenancy(record, input),
  );
  if (existing !== undefined) {
    // A store written before the readiness gate can already hold this profile as ACTIVE,
    // recallable memory. Idempotence must not repair it silently (nothing here may delete a
    // record the operator owns), and it must not report a bare "created: no" either - that
    // reads as "nothing to do" about a record recall still returns. Name it. (GATE-RW-212)
    const legacyActiveRecord =
      omegaDelegatedWorkTeamOptimizationProfileMemoryQuarantineVerdict(profile) !== undefined &&
      !isQuarantinedMemoryRecord(existing);
    return { created: false, record: existing, legacyActiveRecord };
  }
  const record = await memory.put(input);
  return { created: true, record, legacyActiveRecord: false };
}

async function materializeInteractiveWorkerResponderPolicyOptimizationMemoryRecord(
  memory: FileMemoryStore,
  profile: Parameters<
    typeof omegaInteractiveWorkerResponderPolicyOptimizationProfileToMemoryRecordInput
  >[0],
  options: Parameters<
    typeof omegaInteractiveWorkerResponderPolicyOptimizationProfileToMemoryRecordInput
  >[1],
): Promise<{ readonly created: boolean; readonly record: MemoryRecord }> {
  // Idempotent per tenancy: only a copy in exactly the scope and ids this run writes (ingestion's sameTenancy) is this one. The input reads null-prototype copies, so an id only a polluted Object.prototype holds is no part of this run's tenancy.
  const input = omegaInteractiveWorkerResponderPolicyOptimizationProfileToMemoryRecordInput(
    Object.assign(Object.create(null) as typeof profile, profile),
    Object.assign(Object.create(null) as NonNullable<typeof options>, options),
  );
  const existing = (await memory.list()).find(
    (record) =>
      isOmegaInteractiveWorkerResponderPolicyOptimizationMemoryRecord(record, profile) &&
      sameTenancy(record, input),
  );
  if (existing !== undefined) {
    return { created: false, record: existing };
  }
  const record = await memory.put(input);
  return { created: true, record };
}

function delegatedWorkTeamOptimizationMemoryOptionsFromArgs(
  args: string[],
  promotionComparisonMetadata?: JsonObject,
): Parameters<typeof omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput>[1] {
  const metadata = delegatedWorkTeamOptimizationMemoryMetadataFromArgs(
    args,
    promotionComparisonMetadata,
  );
  const tags = valuesAfter(args, "--tag");
  return {
    scope: workflowDispatchPolicyReceiptMemoryScopeFromArgs(args),
    ...(tags.length > 0 ? { tags } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    ...(valueAfter(args, "--owner-id") !== undefined
      ? { ownerId: valueAfter(args, "--owner-id")! }
      : {}),
    ...(valueAfter(args, "--user-id") !== undefined
      ? { ownerId: valueAfter(args, "--user-id")! }
      : {}),
    ...(valueAfter(args, "--workspace-id") !== undefined
      ? { workspaceId: valueAfter(args, "--workspace-id")! }
      : {}),
    ...(valueAfter(args, "--agent-id") !== undefined
      ? { agentId: valueAfter(args, "--agent-id")! }
      : {}),
    ...(valueAfter(args, "--session-id") !== undefined
      ? { sessionId: valueAfter(args, "--session-id")! }
      : {}),
  };
}

function delegatedWorkTeamOptimizationMemoryMetadataFromArgs(
  args: string[],
  promotionComparisonMetadata?: JsonObject,
): JsonObject | undefined {
  const metadata = jsonObjectArg(args, "--metadata-json");
  if (promotionComparisonMetadata === undefined) {
    return metadata;
  }
  return cleanCliJson({
    ...(metadata ?? {}),
    promotionComparison: promotionComparisonMetadata,
  });
}

async function delegatedWorkTeamOptimizationPromotionComparisonMetadata(
  args: string[],
): Promise<JsonObject | undefined> {
  const comparePath =
    valueAfter(args, "--promotion-compare") ??
    valueAfter(args, "--promotion-comparison") ??
    valueAfter(args, "--worker-pool-eval-compare");
  if (comparePath === undefined) {
    return undefined;
  }
  const raw = await readJsonFile(comparePath);
  const comparison = delegatedWorkWorkerPoolEvalComparisonFromJson(raw, comparePath);
  if (comparison.status !== "improved") {
    throw new Error(
      `Worker-pool policy comparison must have status improved before memory materialization: ${comparison.status} (${comparePath}).`,
    );
  }
  return cleanCliJson({
    source: "worker_pool_eval_compare",
    path: comparePath,
    status: comparison.status,
    comparisonId: comparison.comparisonId,
    baselineEvalRecordId: comparison.baselineEvalRecordId,
    candidateEvalRecordId: comparison.candidateEvalRecordId,
  });
}

function delegatedWorkWorkerPoolEvalComparisonFromJson(
  value: unknown,
  source: string,
): {
  readonly status: "improved" | "unchanged" | "regressed";
  readonly comparisonId?: string;
  readonly baselineEvalRecordId?: string;
  readonly candidateEvalRecordId?: string;
} {
  const candidate =
    isJsonObject(value) && isJsonObject(value.comparison) ? value.comparison : value;
  if (
    !isJsonObject(candidate) ||
    candidate.protocol !== "omega-delegated-worker-supervisor-pool-eval-comparison/v0"
  ) {
    throw new Error(
      `${source} is not an omega-delegated-worker-supervisor-pool-eval-comparison/v0 artifact.`,
    );
  }
  const status = candidate.status;
  if (status !== "improved" && status !== "unchanged" && status !== "regressed") {
    throw new Error(
      `${source} has unsupported worker-pool eval comparison status: ${String(status)}.`,
    );
  }
  const baseline = isJsonObject(candidate.baseline) ? candidate.baseline : undefined;
  const candidateSide = isJsonObject(candidate.candidate) ? candidate.candidate : undefined;
  return {
    status,
    ...(typeof candidate.comparisonId === "string" ? { comparisonId: candidate.comparisonId } : {}),
    ...(typeof baseline?.evalRecordId === "string"
      ? { baselineEvalRecordId: baseline.evalRecordId }
      : {}),
    ...(typeof candidateSide?.evalRecordId === "string"
      ? { candidateEvalRecordId: candidateSide.evalRecordId }
      : {}),
  };
}

function delegatedWorkResponderPolicyOptimizationMemoryOptionsFromArgs(
  args: string[],
): Parameters<
  typeof omegaInteractiveWorkerResponderPolicyOptimizationProfileToMemoryRecordInput
>[1] {
  const metadata = jsonObjectArg(args, "--metadata-json");
  const tags = valuesAfter(args, "--tag");
  return {
    scope: workflowDispatchPolicyReceiptMemoryScopeFromArgs(args),
    ...(tags.length > 0 ? { tags } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    ...(valueAfter(args, "--owner-id") !== undefined
      ? { ownerId: valueAfter(args, "--owner-id")! }
      : {}),
    ...(valueAfter(args, "--user-id") !== undefined
      ? { ownerId: valueAfter(args, "--user-id")! }
      : {}),
    ...(valueAfter(args, "--workspace-id") !== undefined
      ? { workspaceId: valueAfter(args, "--workspace-id")! }
      : {}),
    ...(valueAfter(args, "--agent-id") !== undefined
      ? { agentId: valueAfter(args, "--agent-id")! }
      : {}),
    ...(valueAfter(args, "--session-id") !== undefined
      ? { sessionId: valueAfter(args, "--session-id")! }
      : {}),
  };
}

function workflowDispatchPolicyReceiptMemoryScopeFromArgs(args: string[]): MemoryScope {
  const value = valueAfter(args, "--scope") ?? valueAfter(args, "--memory-scope") ?? "agent";
  if (
    value === "global" ||
    value === "org" ||
    value === "workspace" ||
    value === "agent" ||
    value === "user" ||
    value === "session"
  ) {
    return value;
  }
  throw new Error(`Unsupported memory scope: ${workflowApprovalDisplayText(String(value))}`);
}

async function contextRepairPolicyRecordStoreFromPath(
  storePath: string,
): Promise<ContextRepairPolicyStore> {
  return isSqliteStorePath(storePath)
    ? SqliteContextRepairPolicyStore.open(storePath)
    : new FileContextRepairPolicyStore(storePath);
}

async function proofReceiptStoreFromPath(storePath: string): Promise<OmegaProofReceiptStore> {
  return isSqliteStorePath(storePath)
    ? SqliteOmegaProofReceiptStore.open(storePath)
    : new FileOmegaProofReceiptStore(storePath);
}

async function agentReleaseRegistryFromPath(storePath: string): Promise<AgentReleaseRegistry> {
  return isSqliteStorePath(storePath)
    ? SqliteAgentReleaseRegistry.open(storePath)
    : new FileAgentReleaseRegistry(storePath);
}

function isSqliteStorePath(storePath: string): boolean {
  return /\.(?:sqlite|sqlite3|db)$/i.test(storePath);
}

function personalProcessStatePath(args: string[]): string {
  return valueAfter(args, "--state") ?? ".omega/personal-process.json";
}

function permissionStorePathFromArgs(args: string[]): string {
  return valueAfter(args, "--permission-store") ?? ".omega/tool-permissions.json";
}

function defaultPersonalProcessCapabilities(
  agent: AgentSpec,
): Array<{
  readonly id: string;
  readonly label: string;
  readonly status: "ready" | "adapter-required" | "planned";
  readonly metadata?: JsonObject;
}> {
  const tools = new Set(agent.tools ?? []);
  return [
    {
      id: "server.control-plane",
      label: "Local HTTP control plane",
      status: "ready",
    },
    {
      id: "durable.runs",
      label: "Durable run queue",
      status: "ready",
    },
    {
      id: "workflow.runs",
      label: "Workflow run persistence",
      status: "ready",
    },
    {
      id: "gateway.channels",
      label: "Reconnectable gateway channels",
      status: "adapter-required",
    },
    {
      id: "subagent.sessions",
      label: "Long-lived subagent supervision",
      status: tools.has("subagent_spawn") ? "ready" : "planned",
    },
    {
      id: "permission.prompts",
      label: "User-scoped permission prompts",
      status: "planned",
    },
  ];
}

async function loadWorkflowAgents(args: string[]): Promise<AgentSpec[]> {
  const specPaths = valuesAfter(args, "--spec");
  if (specPaths.length === 0) {
    return [];
  }
  return Promise.all(
    specPaths.map(async (specPath) => parseAgentSpec(JSON.parse(await readFile(specPath, "utf8")))),
  );
}

function inferApprovalId(records: readonly WorkflowRunRecord[], runId: string): string | undefined {
  const approvals = workflowApprovalQueue(records).filter((approval) => approval.runId === runId);
  return approvals.length === 1 ? approvals[0]!.id : undefined;
}

function parseWorkflowInput(args: string[]): JsonValue | ContentPart[] {
  const rawJson = valueAfter(args, "--input-json");
  if (rawJson !== undefined) {
    return JSON.parse(rawJson) as JsonValue | ContentPart[];
  }
  return valueAfter(args, "--input") ?? "hello";
}

function mergeCliEnv(
  first: Record<string, string> | undefined,
  second: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (first === undefined && second === undefined) {
    return undefined;
  }
  return {
    ...(first ?? {}),
    ...(second ?? {}),
  };
}

function delegatedWorkerTaskDeliveryFromCli(value: string): DelegatedWorkerAdapterTaskDelivery {
  const normalized = value.trim().replace(/-/g, "_");
  if (normalized === "stdin" || normalized === "args" || normalized === "none") {
    return normalized;
  }
  throw new Error(`Unsupported delegated worker adapter task delivery: ${value}`);
}

function valuesAfter(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

function jsonObjectArg(args: string[], flag: string): JsonObject | undefined {
  const raw = valueAfter(args, flag);
  if (raw === undefined) {
    return undefined;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error(`${flag} must be a JSON object.`);
  }
  return parsed;
}

function headersFromArgs(args: string[], flag = "--header"): Record<string, string> | undefined {
  const entries = valuesAfter(args, flag);
  if (!entries.length) {
    return undefined;
  }
  const headers: Record<string, string> = {};
  for (const entry of entries) {
    const equals = entry.indexOf("=");
    const colon = entry.indexOf(":");
    const separator = equals >= 0 ? equals : colon;
    if (separator <= 0) {
      throw new Error(`Invalid ${flag} value: ${entry}. Expected Header=value or Header:value.`);
    }
    headers[entry.slice(0, separator).trim()] = entry.slice(separator + 1).trim();
  }
  return headers;
}

function secretValueFromArgs(
  args: string[],
  flag: string,
  envFlag: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const direct = valueAfter(args, flag);
  if (direct !== undefined) {
    return direct;
  }
  const envName = valueAfter(args, envFlag);
  if (envName === undefined) {
    return undefined;
  }
  const value = env[envName]?.trim();
  if (!value) {
    throw new Error(
      `Environment variable ${environmentVariableNameForMessage(envName)} is required by ${envFlag}.`,
    );
  }
  return value;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function firstPositionalArg(
  args: string[],
  valueFlags: readonly string[] = [],
): string | undefined {
  return positionalArgs(args, valueFlags)[0];
}

function positionalArgs(args: string[], valueFlags: readonly string[] = []): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      if (valueFlags.includes(arg)) {
        index += 1;
      }
      continue;
    }
    values.push(arg);
  }
  return values;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

const WORKFLOW_EVAL_COMPARE_VALUE_FLAGS = [
  "--baseline",
  "--from",
  "--candidate",
  "--to",
  "--eval-store",
  "--store",
  "--out",
  "--generated-at",
] as const;

function optionalInt(args: string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (!value) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function optionalFloat(args: string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (!value) {
    return undefined;
  }
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function optionalPositiveInt<T extends string>(
  args: string[],
  flag: string,
  key: T,
): Record<T, number> | Record<string, never> {
  const parsed = optionalInt(args, flag);
  return parsed && parsed > 0 ? ({ [key]: parsed } as Record<T, number>) : {};
}

function optionalNonNegativeInt<T extends string>(
  args: string[],
  flag: string,
  key: T,
): Record<T, number> | Record<string, never> {
  const parsed = optionalInt(args, flag);
  return parsed !== undefined && parsed >= 0 ? ({ [key]: parsed } as Record<T, number>) : {};
}

function positiveIntValue(args: string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Expected positive integer for ${flag}: ${value}`);
  }
  return parsed;
}

function optionalNumber(args: string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Expected number for ${flag}: ${value}`);
  }
  return parsed;
}

function optionalPositiveNumber<T extends string>(
  args: string[],
  flag: string,
  key: T,
): Record<T, number> | Record<string, never> {
  const value = valueAfter(args, flag);
  if (!value) {
    return {};
  }
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? ({ [key]: parsed } as Record<T, number>) : {};
}

async function contractPolicyFromArgs(args: string[]): Promise<AgentContractPolicy | undefined> {
  const policyFile =
    valueAfter(args, "--policy-file") ?? valueAfter(args, "--contract-policy-file");
  if (policyFile !== undefined) {
    const parsed = JSON.parse(await readFile(policyFile, "utf8")) as unknown;
    try {
      return parseAgentContractPolicy(parsed);
    } catch (error) {
      throw new Error(`Invalid contract policy file ${policyFile}: ${errorMessage(error)}`);
    }
  }

  const policyName = hasFlag(args, "--strict")
    ? "enterprise"
    : (valueAfter(args, "--policy") ?? valueAfter(args, "--contract-policy"));
  return policyName === undefined ? undefined : resolveAgentContractPolicy(policyName);
}

async function readAgentContractReference(
  inputPath: string,
): Promise<AgentContract | AgentContractVersion> {
  const parsed = JSON.parse(await readFile(inputPath, "utf8")) as unknown;
  if (isAgentContractVersionLike(parsed)) {
    return parsed;
  }
  if (isAgentContractLike(parsed)) {
    return parsed;
  }
  if (isJsonObject(parsed) && isAgentContractVersionLike(parsed.version)) {
    return parsed.version;
  }
  if (isJsonObject(parsed) && isAgentContractLike(parsed.contract)) {
    return parsed.contract;
  }
  throw new Error(`File does not contain an AgentContract or AgentContractVersion: ${inputPath}`);
}

function isAgentContractLike(value: unknown): value is AgentContract {
  return (
    isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.agentId === "string" &&
    typeof value.fingerprint === "string" &&
    typeof value.status === "string" &&
    isJsonObject(value.model)
  );
}

function isAgentContractVersionLike(value: unknown): value is AgentContractVersion {
  return (
    isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.contractId === "string" &&
    typeof value.fingerprint === "string" &&
    isAgentContractLike(value.contract)
  );
}

function parseNetwork(value: string): "none" | "egress" | "full" {
  if (value === "none" || value === "egress" || value === "full") {
    return value;
  }
  throw new Error(`Unsupported network mode: ${value}`);
}

function parseRegressionMode(value: string): "failed" | "all" {
  if (value === "failed" || value === "all") {
    return value;
  }
  throw new Error(`Unsupported regression mode: ${value}`);
}

function resolvePlanReference(planDir: string, filePath: string): string {
  return path.isAbsolute(filePath) ? filePath : path.resolve(planDir, filePath);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function uniqueCliStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function cliPreview(value: string, maxChars = 200): string {
  return value.length <= maxChars ? value : `${value.slice(0, Math.max(0, maxChars - 3))}...`;
}

function sanitizeCliId(value: string): string {
  return value.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "id";
}

function cleanCliJson(value: Record<string, unknown>): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function jsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function jsonObject(value: unknown): JsonObject {
  const parsed = jsonValue(value);
  if (!isJsonObject(parsed)) {
    throw new Error("Expected JSON object.");
  }
  return parsed;
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissingFileError(error: unknown): boolean {
  return (
    error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

function isRecord(value: unknown): value is Record<string, JsonValue> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringField(value: Record<string, JsonValue>, key: string): string | undefined {
  const item = value[key];
  return typeof item === "string" && item.trim() !== "" ? item : undefined;
}

function booleanField(value: Record<string, JsonValue>, key: string): boolean | undefined {
  const item = value[key];
  return typeof item === "boolean" ? item : undefined;
}

function numberField(value: Record<string, JsonValue>, key: string): number | undefined {
  const item = value[key];
  return typeof item === "number" && Number.isFinite(item) ? item : undefined;
}

function stringArrayField(value: Record<string, JsonValue>, key: string): string[] {
  const item = value[key];
  return Array.isArray(item)
    ? item.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
    : [];
}

async function readJsonFile(filePath: string): Promise<unknown> {
  return JSON.parse(await readFile(filePath, "utf8")) as unknown;
}

async function writeJsonFile(outputPath: string, value: unknown): Promise<void> {
  const content = `${JSON.stringify(value, null, 2)}\n`;
  const outputDir = path.dirname(outputPath);
  const tempPath = path.join(
    outputDir,
    `.${path.basename(outputPath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  await mkdir(outputDir, { recursive: true });
  try {
    await writeFile(tempPath, content, "utf8");
    await rename(tempPath, outputPath);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
}

/**
 * The SHORT welcome shown for a bare `omega` (no args) — the new-user landing, not a wall. Mirrors the
 * one-command-to-chat experience of comparable CLIs: two steps to chat + where to find everything else.
 */
/**
 * This Node and the omega entry this process was started as (module-scope.ts): what a supervisor plan or a
 * service file it writes runs, never this module's own file (in the bundle, a chunk with no entry point).
 */
function omegaProcess(): { readonly nodePath: string; readonly cliPath: string } {
  const again = currentProcessCommand([]);
  return { nodePath: again.command, cliPath: again.args[0]! };
}

function printWelcome(): void {
  process.stdout.write(`omega — terminal-first agent framework

Get chatting in two steps:
  1.  omega setup      connect a model (guided)
  2.  omega chat       start the terminal chat experience

  omega --help         see all commands
  omega doctor         check your environment
`);
}

/**
 * The CURATED help for `omega --help` / `omega help`: the common commands grouped and readable, with a pointer
 * to per-command help and to every command (`omega help --all`, help-public.ts). The complete reference
 * lives in {@link fullHelpText}, printed by `omega help --all`.
 */
function printHelp(): void {
  process.stdout.write(renderFastTopLevelHelp());
}

/** The complete every-flag reference as text, so a per-command help page can be sliced out of it. */
export function fullHelpText(): string {
  return `omega

The Omega runtime API server is not included in this public CLI. Use --server with remote operator commands. omega serve serves a Studio project.

Commands:
  omega setup                                      guided first-run chat setup
  omega login <vendor> --api-key [--key <value>]  store a model API key (vendors: ${vendorListText()}; ${localServerNote()})
  omega auth status                               show configured model credentials without printing secrets
  omega chat [--backend <vendor>] [--model <id>]  start the terminal chat experience
  omega doctor [--fix] [--online] [--json]        diagnose your setup, verify keys online, and repair what is safely fixable\n  omega doctor sandbox [--json]                   this host's sandbox: the probe, what it affects, and each fix\n  omega doctor --server <url> [--token-file <path>] [--timeout <seconds>] [--json]  check a Studio server and list the route families it serves
  omega update [--check] [--yes]                  update this CLI in place (also: omega upgrade)
  omega update rollback                           put back the version the last update replaced

First-run chat path:
  omega setup
  omega chat

  omega init my-agent [--name "My Agent"] [--model echo] [--brief "..."] [--json]
  omega project export <archive> [--json]            export local chat state as a portable snapshot
  omega project import <archive> [--json]            import a snapshot into the current workspace
  omega export (--definition <omega-agent.json> | --archive <omega-agent.zip> | --server <url> --agent <id> --token-file <path>) --out <dir> [--json]
${SANDBOX_COMMAND_USAGE.map((line) => `  ${line}`).join("\n")}
  omega evaluators add <file.json> --name <name> [--force] [--store <dir>]
  omega evaluators list [--json] [--store <dir>]
  omega evaluators show <name> [--json] [--store <dir>]
  omega evaluators remove <name> [--store <dir>]
  omega evaluators apply <suite.json> --evaluator <name>[,<name>...] --out <new-suite.json> [--store <dir>]
  omega evaluators push <name> [--description <text>] [--server <url> --token-file <path>] [--timeout <s>] [--json] [--store <dir>]
  omega evaluators pull <name>[@<version>] [--force] [--server <url> --token-file <path>] [--timeout <s>] [--json] [--store <dir>]
  omega experiment import <result.json> --dataset <name> --workflow <id> [--id <id>] [--name <text>] [--server <url> --token-file <path>] [--timeout <s>] [--json]
  omega experiment list [--server <url> --token-file <path>] [--timeout <s>] [--json]
  omega experiment get <id> [--server <url> --token-file <path>] [--timeout <s>] [--json]
  omega experiment compare <id> --baseline <id> [--server <url> --token-file <path>] [--timeout <s>] [--fail-on-regression] [--json]
  omega experiment inspect <id> [--baseline <id>] [--regressed] [--server <url> --token-file <path>] [--timeout <s>] [--json]
  omega experiment start --dataset <name> --workflow <id> [--preset <id>[@<version>] | --no-preset] [--evaluator <name>[@<version>]]... [--name <text>] [--wait] [--idempotency-key <key>] [--server <url> --token-file <path>] [--timeout <s>] [--json]
  omega threads list [--limit <n>] [--json] [--server <url>] [--token-file <path>]
  omega threads get <threadId> [--json] [--server <url>] [--token-file <path>]
  omega threads count [--json] [--server <url>] [--token-file <path>]
  omega threads state <threadId> [--checkpoint <checkpointId>] [--subgraphs] [--json] [--server <url>] [--token-file <path>]
  omega threads history <threadId> [--limit <n>] [--before <checkpointId>] [--json] [--server <url>] [--token-file <path>]
  omega threads create [--thread-id <id>] [--metadata <json> | --metadata-file <path>] [--if-exists <raise|do_nothing>] [--idempotency-key <key>] [--json] --server <url> --token-file <path>
  omega threads update <threadId> (--metadata <json> | --metadata-file <path>) [--idempotency-key <key>] [--json] --server <url> --token-file <path>
  omega threads delete <threadId> [--yes] [--dry-run] [--idempotency-key <key>] [--json] --server <url> --token-file <path>
  omega threads prune (<threadId>... | --older-than <duration|iso> [--status <status>]) [--dry-run] [--yes] [--json] --server <url> --token-file <path>
  omega threads copy <threadId> [--name <name>] [--idempotency-key <key>] [--json] --server <url> --token-file <path>
  omega crons list [--json] [--server <url> --token-file <path>]
  omega crons search [--entry <id>] [--thread <id>|--no-thread] [--limit <n>] [--offset <n>] [--json] [--server <url> --token-file <path>]
  omega crons count [--entry <id>] [--thread <id>|--no-thread] [--json] [--server <url> --token-file <path>]
  omega assistants list [--entry <id>] [--json] [--server <url> --token-file <path>]
  omega assistants search [--entry <id>] [--name <text>] [--metadata <json>] [--sort-by id|entry|name|created|updated] [--sort-order asc|desc] [--limit <n>] [--offset <n>] [--json] [--server <url> --token-file <path>]
  omega assistants count [--entry <id>] [--name <text>] [--metadata <json>] [--json] [--server <url> --token-file <path>]
  omega assistants create --entry <id> [--id <id>] [--name <text>] [--description <text>] [--config <json>] [--metadata <json>] [--note <text>] [--if-exists raise|do_nothing] [--default] [--json] [--server <url> --token-file <path>]
  omega assistants update <id> [--name <text>] [--description <text>] [--config <json>] [--metadata <json>] [--note <text>] [--json] [--server <url> --token-file <path>]
  omega assistants delete <id> [--delete-threads] [--json] [--server <url> --token-file <path>]
  omega team add <agentId> --entry <id> [--json] [--server <url> --token-file <path>]
  omega team list --entry <id> [--json] [--server <url> --token-file <path>]
  omega prices list [--json] [--server <url> --token-file <path>]
  omega prices set <model> --input <usd> --output <usd> [--json] [--server <url> --token-file <path>]
  omega prices rm <model> --yes [--json] [--server <url> --token-file <path>]
  omega store namespaces [--prefix <json array>] [--suffix <json array>] [--max-depth <n>] [--limit <n>] [--offset <n>] [--json] [--server <url> --token-file <path>]
  omega store get <key> --namespace <json array> [--json] [--server <url> --token-file <path>]
  omega store put <key> --namespace <json array> --value <json object> [--ttl-seconds <n>] [--json] [--server <url> --token-file <path>]
  omega store delete <key> --namespace <json array> [--json] [--server <url> --token-file <path>]
  omega store search --namespace-prefix <json array> [--query <text>] [--filter <json object>] [--limit <n>] [--offset <n>] [--json] [--server <url> --token-file <path>]
  omega interrupts list [--status pending|resolved|withdrawn|all] [--thread <id>] [--run <id>] [--limit <n>] [--offset <n>] [--json] [--server <url> --token-file <path>]
  omega interrupts get <interruptId> [--json] [--server <url> --token-file <path>]
  omega interrupts resolve <interruptId> (--approve [--edit <name>=<json>]... [--edits-file <path>] | --reject | --continue | --answer <json> | --answer-file <path>) [--reason <text>] [--json] [--server <url> --token-file <path>]\n  omega approvals list [--status pending|resolved|withdrawn|expired|all] [--run <id>] [--thread <id>] [--kind tool|interrupt|orchestration-script|studio-decision] [--limit <n>] [--cursor <c>] [--json] [--server <url> --token-file <path>]\n  omega approvals get <approvalId> [--json] [--server <url> --token-file <path>]\n  omega approvals decide <approvalId> (--approve | --deny --reason <text> | --edit <key=value> ... | --edits-file <path> | --respond <text> | --answer <json> | --continue) [--reason <text>] [--subject-sha256 <hex>] [--json] [--server <url> --token-file <path>]\n  omega team stop-reply <teamId> <messageId> [--reason <text>]
  omega profiles list [--json]
  omega profiles show [name] [--json]
  omega profiles create|new <name> [--label <text>]
  omega profiles use <name>
  omega profiles connection set [name] [--studio-server <url>] [--control-plane <url>] [--token-file <absolute-path>]
  omega profiles connection show [name] [--json]
  omega profiles connection clear [name]
      Manage local named profiles and connection metadata (token file paths only).
  omega datasets list [--json] [--server <url> --token-file <path>] [--timeout <s>]
  omega datasets get <name> [--json] [--server <url> --token-file <path>] [--timeout <s>]
  omega datasets export <name> --out <new file> [--format jsonl|csv|langsmith] [--server <url> --token-file <path>] [--timeout <s>]
  omega datasets delete <name> --yes [--server <url> --token-file <path>] [--timeout <s>]
  omega datasets rows add <name> --input <json|@file> [--expected <json|@file>] [--idempotency-key <key>] [--json] [--server <url> --token-file <path>] [--timeout <s>]
  omega datasets rows update <name> <rowId> [--input <json|@file>] [--expected <json|@file>] [--json] [--server <url> --token-file <path>] [--timeout <s>]
  omega datasets rows rm <name> <rowId> --yes [--json] [--server <url> --token-file <path>] [--timeout <s>]
  omega datasets rows add-run <name> <runId> --node <nodeId> [--superstep <n>] [--dry-run] [--idempotency-key <key>] [--json] [--server <url> --token-file <path>] [--timeout <s>]
  omega datasets import <name> --from <file.jsonl|file.json|file.csv> [--input-keys <a,b>] [--expected-keys <c,d>] [--format langsmith [--keep-input-object]] [--new-import [<id>]] [--dry-run] [--json] [--server <url> --token-file <path>] [--timeout <s>]
      Load a file of examples into a Studio dataset, one row per example.
      With --format langsmith it reads a LangSmith dataset export: JSONL with inputs, outputs and metadata.
      Example: omega datasets import qa-set --from ls-export.jsonl --format langsmith --dry-run
  omega run --spec omega.agent.json --input "do the thing" [--backend <vendor> [--model <id>]] [--policy release] [--mcp config|--no-mcp] [--model-route-policy-store .omega/model-route-policies.json|--no-route-policy] [--memory-store .omega/memory.json] [--context-store .omega/contexts.json] [--context-repair-policy-record-store .omega/context-repair-policy-records.json|--no-context-repair-policy] [--no-learned-skills] [--durable --queued --run-store .omega/runs.json|.omega/runs.sqlite [--retries N [--retry-backoff-ms N]]] [--debug]
      --events            print one JSON line per event as the run goes, ending with the result; the answer is not printed as text
  omega durable-task schedule-plan --schedule-id nightly-memory --task-id memory-consolidation --cadence daily [--out plan.json] [--json]
  omega durable-task due-run --spec omega.agent.json --schedule-id nightly-memory --task-id memory-consolidation --cadence daily [--run-store .omega/runs.json|.omega/runs.sqlite] [--json]
  omega validate --spec omega.agent.json [--json]
  ${studioDevUsage()}
  omega agents run "<task>" --model <vendor:model|echo> --workspace <absolute-dir> [--stream|--json]
  omega agents purge --workspace <absolute-dir> --session <id> [--json]
  omega agents purge --workspace <absolute-dir> --memory <scope> [--json]
  omega agents memory list --workspace <directory> [--scope <scope>] [--json]
  omega serve [--project <dir>] [--host 127.0.0.1] [--port 8080] [--store .omega/serve/studio.sqlite] [--token-file <path> [--create-token-file]] [--no-studio] [--allow-origin <origin>] [--grace-ms 10000]\n  omega serve token [--file <path>] [--json]
  omega deploy [--project <dir>] (--local-docker | --control-plane <url> --token-file <path>) [--name <name>] [--env NAME=value] [--env-file <file>] [--secret NAME] [--no-studio] [--port <n>] [--json]
  omega deploy bundle [--project <dir>] --out project.tar.gz [--json]
  omega deploy status --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--json]
  omega deploy teardown --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--yes | --keep-data] [--json]
  omega deploy status --control-plane <url> --token-file <path> --name <name> [--json] [--region <name>] [--watch] [--timeout <seconds>]
  omega deploy teardown --control-plane <url> --token-file <path> --name <name> --yes [--json] [--region <name>]
  omega deploy list --control-plane <url> --token-file <path> [--name <name>] [--json] [--region <name>]
  omega deploy logs --control-plane <url> --token-file <path> --name <name> [--build|--runtime] [--follow] [--json] [--revision <n>] [--after <sequence>] [--tail <n>] [--region <name>] [--since <duration|RFC3339>] [--grep <text>]
  omega deploy revisions --control-plane <url> --token-file <path> --name <name> [--json] [--region <name>]
  omega deploy metrics --control-plane <url> --token-file <path> --name <name> [--start <RFC3339>] [--end <RFC3339>] [--metrics <csv>] [--json] [--region <name>]
  omega deploy open --control-plane <url> --token-file <path> --name <name> [--print] [--json] [--region <name>]
  omega deploy github connect <owner/repo> --control-plane <url> --token-file <path> --name <name> [--branch <b>] [--path <p>] [--no-previews] [--installation <id>] [--idempotency-key <key>] [--json] [--region <name>]
  omega deploy github status --control-plane <url> --token-file <path> --name <name> [--json] [--region <name>]
  omega deploy github disconnect --control-plane <url> --token-file <path> --name <name> --yes [--idempotency-key <key>] [--json] [--region <name>]
  omega deploy github rotate-secret --control-plane <url> --token-file <path> --name <name> --yes [--idempotency-key <key>] [--json] [--region <name>]
  omega deploy github repos --control-plane <url> --token-file <path> [--installation <id>] [--json] [--region <name>]
  omega deploy previews --control-plane <url> --token-file <path> --name <name> [--json] [--region <name>]
  omega deploy previews get <pr> --control-plane <url> --token-file <path> --name <name> [--json] [--region <name>]
  omega deploy previews rm <pr> --control-plane <url> --token-file <path> --name <name> --yes [--idempotency-key <key>] [--json] [--region <name>]${deployDomainsReference()}
  omega deploy alerts list --control-plane <url> --token-file <path> --name <name> [--json] [--region <name>]
  omega deploy alerts create --control-plane <url> --token-file <path> --name <name> --metric <error_rate|p95_ms|restarts> --threshold <n> --window <5|15|60> [--min-calls <n>] [--notify <target-id>] --yes [--idempotency-key <key>] [--json] [--region <name>]
  omega deploy alerts delete <alertId> --control-plane <url> --token-file <path> --name <name> --yes [--json] [--region <name>]
  omega deploy alerts targets --control-plane <url> --token-file <path> --name <name> [--json] [--region <name>]
  omega deploy run-limits show --control-plane <url> --token-file <path> --name <name> [--json] [--region <name>]
  omega deploy run-limits set --control-plane <url> --token-file <path> --name <name> (--per-replica <n> --queue-depth <n> | --clear) --yes [--idempotency-key <key>] [--json] [--region <name>]
  omega deploy rollback <revision> --control-plane <url> --token-file <path> --name <name> --yes [--json] [--region <name>]
  omega deploy stop --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--emergency] [--reason <text>] --yes [--json]
  omega deploy start --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--reason <text>] [--yes] [--json]
  omega deploy restart --control-plane <url> --token-file <path> --name <name> --yes [--idempotency-key <key>] [--watch] [--json] [--region <name>]
  omega deploy redeploy --control-plane <url> --token-file <path> --name <name> [--revision <n>] --yes [--idempotency-key <key>] [--watch] [--json] [--region <name>]
  omega deploy rotate-token --control-plane <url> --token-file <path> --name <name> --yes [--project <dir>] [--json] [--region <name>]
  omega deploy env list --control-plane <url> --token-file <path> --name <name> [--json] [--region <name>]
  omega deploy env pull --control-plane <url> --token-file <path> --name <name> [--out <file>] [--yes] [--json] [--region <name>]
  omega deploy env list --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--revision <n>] [--json]
  omega deploy env set --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--prefix <prefix>] (NAME=value | --env NAME=value | --secret NAME)... --yes [--skip-release-command] [--timeout <seconds>] [--json]
  omega deploy env unset --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--prefix <prefix>] (NAME | --secret NAME)... --yes [--skip-release-command] [--timeout <seconds>] [--json]
  omega deploy env set --control-plane <url> --token-file <path> --name <name> (NAME=value | --env NAME=value | --env-file <file> | --secret NAME)... --yes [--idempotency-key <key>] [--json] [--region <name>]
  omega deploy env unset --control-plane <url> --token-file <path> --name <name> (NAME | --secret NAME)... --yes [--idempotency-key <key>] [--json] [--region <name>]
  omega deploy scale --control-plane <url> --token-file <path> --name <name> [--min <n>] [--max <n>] [--size <name>] --yes [--idempotency-key <key>] [--json] [--region <name>]
  omega deploy scale --control-plane <url> --token-file <path> --name <name> --events [--json] [--region <name>]
  omega deploy sizes --control-plane <url> --token-file <path> [--json] [--region <name>]
  omega deploy sbom --control-plane <url> --token-file <path> --name <name> [--revision <n>] [--json | --out <new file>] [--region <name>]
  omega deploy vulnerabilities --control-plane <url> --token-file <path> --name <name> [--revision <n>] [--severity <min>] [--json] [--region <name>]
  omega deploy events --control-plane <url> --token-file <path> (--name <name> | --id <dep-id>) [--limit <n>] [--json] [--region <name>]
  omega deploy run-history --control-plane <url> --token-file <path> --name <name> [--limit <n>] [--cursor <cursor>] [--all] [--json] [--region <name>]
  omega deploy target add <name> --control-plane <url> --token-file <path> [--region <name>] [--force]
  omega deploy target list [--json]
  omega deploy target show <name> [--json]
  omega deploy target remove <name>
  omega deploy target use <name>
  omega deploy target use --none
  omega deploy target current [--json]
  omega deploy build --tag <ref> [--project <dir>] [--name <name>] [--json] [--platform <list>] [--push] [--build-arg NAME=VALUE] [--cache-from <ref>]
  omega deploy dockerfile [--out <dir>] [--stdout] [--force] [--compose]
  omega deploy cron create (--control-plane <url> --token-file <path> --name <name> | --url <served url> --token-file <path>) --schedule "<cron>" (--input <json> | --input-file <file>) [--entry <id>] [--thread <id>] [--timezone <zone>] [--json]
  omega deploy cron list (--control-plane <url> --token-file <path> --name <name> | --url <served url> --token-file <path>) [--json]
  omega deploy cron pause <cron-id> (--control-plane <url> --token-file <path> --name <name> | --url <served url> --token-file <path>) [--json]
  omega deploy cron resume <cron-id> (--control-plane <url> --token-file <path> --name <name> | --url <served url> --token-file <path>) [--json]
  omega deploy cron delete <cron-id> (--control-plane <url> --token-file <path> --name <name> | --url <served url> --token-file <path>) --yes [--json]
  omega deploy cron update <cron-id> (--control-plane <url> --token-file <path> --name <name> | --url <served url> --token-file <path>) [--schedule "<cron>"] [--timezone <IANA>] [--input <json|@file>] [--metadata <json-object|@file>] [--pause|--resume] [--project <dir>] [--timeout <seconds>] [--json]
                     give at least one change; input and metadata replace their saved values, rather than merge.
  omega deploy cron run <cron-id> (--control-plane <url> --token-file <path> --name <name> | --url <served url> --token-file <path>) [--project <dir>] [--timeout <seconds>] [--json]
                     starts a background run even while paused, without changing the schedule; prints run and optional thread ids.
                     crons that delete each new thread on completion cannot run now (cron_run_unavailable).
  omega deploy threads list (--control-plane <url> --token-file <path> --name <name> | --url <served url> --token-file <path>) [--project <dir>] [--timeout <seconds>] [--json] [--search <text>] [--status <idle|busy|interrupted|error>] [--limit <n>] [--offset <n>]
  omega deploy threads export (--control-plane <url> --token-file <path> --name <name> | --url <served url> --token-file <path>) [--project <dir>] [--timeout <seconds>] [--json] [--search <text>] [--status <idle|busy|interrupted|error>] [--limit <n>] [--max <n>] [--out <new file>] [--format jsonl]
  omega deploy threads get <threadId> (--control-plane <url> --token-file <path> --name <name> | --url <served url> --token-file <path>) [--project <dir>] [--timeout <seconds>] [--json]
  omega deploy threads history <threadId> (--control-plane <url> --token-file <path> --name <name> | --url <served url> --token-file <path>) [--project <dir>] [--timeout <seconds>] [--json] [--limit <n>]
  omega deploy runs list (--control-plane <url> --token-file <path> --name <name> | --url <served url> --token-file <path>) [--project <dir>] [--timeout <seconds>] [--json] [--thread <threadId>]
  omega deploy runs export (--control-plane <url> --token-file <path> --name <name> | --url <served url> --token-file <path>) [--project <dir>] [--timeout <seconds>] [--json] [--thread <threadId>] [--out <new file>] [--format jsonl]
  omega deploy runs get <runId> (--control-plane <url> --token-file <path> --name <name> | --url <served url> --token-file <path>) [--project <dir>] [--timeout <seconds>] [--json]
  omega deploy import <langgraph.json>
  omega deploy frameworks [--help|-h]
  omega contract --spec omega.agent.json [--backend <vendor> [--model <id>]] [--policy development|release|enterprise] [--version-out .omega/contract.json] [--diff-from previous.contract.json] [--policy-file policy.json] [--json]
${renderFamilyReference(PROMPT_COMMANDS)}
${renderFamilyReference(CONTEXT_COMMANDS)}
  omega subagent run --command <cli> --task "..." [--max-depth <n|Infinity>] [--max-concurrent <n|Infinity>] [--store .omega/subagent-sessions.json] [--json]
      Runs one command-line subagent with the task on its standard input. A spawn is refused past depth 3 (OMEGA_SUBAGENT_DEPTH carries the depth from a parent omega process; --max-depth raises it) and past 20 live sessions per omega process (--max-concurrent). Infinity turns a cap off.
  omega subagent list [--store .omega/subagent-sessions.json] [--status <status>] [--json]
  omega subagent replay <sessionId> [--store .omega/subagent-sessions.json] [--json]
  omega subagent replay-compare (--baseline <sessionId>|--from <sessionId>) (--candidate <sessionId>|--to <sessionId>) [--store .omega/subagent-sessions.json] [--preview-chars 4000] [--max-duration-regression-ms N] [--max-transcript-byte-growth 65536] [--require-same-profile] [--out comparison.json] [--check] [--json]
${renderFamilyReference(AGENT_MAILBOX_COMMANDS)}
${renderFamilyReference(CODE_WORKER_COMMANDS)}
  omega prototype readiness [--sandbox-root .] [--code-worker-proof .omega/code-worker-proof.json] [--proof-release-evidence .omega/code-worker-proof-release-evidence.json] [--require-no-ui-prototype-ready] [--require-code-worker-patch-integration-ready] [--require-code-worker-patch-lifecycle-ready] [--bench-dashboard .omega/bench-dashboard.json] [--benchmark-top5-priority-plan .omega/bench-dashboard.top5-priority-plan.json] [--benchmark-top5-priority-run-next-receipt .omega/bench-dashboard.top5-priority-run-next.receipt.json] [--benchmark-env-file .env] [--benchmark-omega-cli packages/cli/dist/index.js] [--benchmark-score-ladder-run-chain-receipt .omega/bench-score-ladder-run-chain.receipt.json] [--benchmark-score-ladder-cycle-run-receipt .omega/bench-score-ladder-cycle-run.receipt.json] [--benchmark-score-loop-run-next-receipt .omega/bench-score-loop-run-next.receipt.json] [--benchmark-score-loop-run-chain-receipt .omega/bench-score-loop-run-chain.receipt.json] [--benchmark-score-loop-repair-chain-receipt .omega/bench-score-loop-repair-chain.receipt.json] [--benchmark-score-loop-repair-cycle-run-receipt .omega/bench-score-loop-repair-cycle-run.receipt.json] [--benchmark-score-loop-repair-cycle-compare-receipt .omega/bench-score-loop-repair-cycle-compare.receipt.json] [--benchmark-score-loop-cycle-run-receipt .omega/bench-score-loop-cycle-run.receipt.json] [--require-benchmark-ready] [--require-benchmark-leaderboard-ready] [--agent-orchestration-receipt .omega/agent-orchestration.receipt.json] [--require-agent-orchestration-ready] [--dispatch-run-eval .omega/dispatch-run.eval.json] [--require-dispatch-run-eval-ready] [--worker-pool-eval .omega/worker-pool.eval.json] [--require-worker-pool-eval-ready] [--worker-recovery-execution .omega/worker-recovery-execution.json] [--require-worker-recovery-execution-ready] [--require-realtime-speech --speech-provider audio-compatible --speech-base-url url --speech-api-key-env OMEGA_SPEECH_API_KEY] [--speech-provider-conformance .omega/speech-provider-conformance.json] [--require-speech-provider-conformance-ready] [--out .omega/no-ui-prototype-readiness.json] [--release-server http://127.0.0.1:8787] [--release-server-api-key-env OMEGA_RELEASE_API_KEY] [--check] [--json]
  omega prototype artifact-plan [--readiness .omega/no-ui-prototype-readiness.json] [--out .omega/no-ui-artifact-plan-summary.json] [--commands-out .omega/no-ui-artifact-plan.commands.sh] [--next-command-out .omega/no-ui-next-command.sh] [--check] [--json]
${renderFamilyReference(DELEGATED_WORK_COMMANDS)}
${renderFamilyReference(RELEASE_COMMANDS)}
  omega portable replay --spec portable-replay.json [--out .omega/portable-replay.json] [--require-proof-receipt-equality] [--allow-single-family] [--check] [--json]
  omega deployment check [--target deployment.json | --endpoint http://127.0.0.1:8787/health] [--json]
${renderFamilyReference(FRAMEWORK_COMMANDS)}
  omega first-run status [--dir .] [--evidence .omega/first-run-evidence.json] [--json] [--require-complete]
  omega first-run evidence [--dir .] [--secret OMEGA_MODEL_API_KEY] [--workflow-run trace_id] [--eval-result eval_id] [--simulation-result sim_id] [--release release_id] [--json]
${renderFamilyReference(MODEL_COMMANDS).replace(
  /^ {2}omega model smoke \[.*$/mu,
  (
    smoke, // its exit codes go under it, not under the family's last line
  ) => [smoke, ...modelSmokeExitCodeHelp().map((line) => `    ${line}`)].join("\n"),
)}
  omega models [list|catalog] [--provider <id>] [--grep <text>] [--json]   list the model catalog, by provider; omega models refresh [--json] re-fetches it now
  omega speech-provider check --speech-provider audio-compatible --speech-base-url url [--live-smoke] [--sample-audio audio.wav] [--out .omega/speech-provider-conformance.json] [--check] [--json]
  omega trace communication-review --trace-file .omega/traces.json [--trace-id trace] [--check] [--json]
  omega trace list --trace-file <path> [--limit <n>] [--offset <n>] [--json]
  omega trace get <traceId> --trace-file <path> [--json]
  omega trace export --trace-file <path> [--trace-id <id>] [--format jsonl|otlp] [--out <new file>]
  omega trace list [--status <status>] [--limit <n>] [--offset <n>] [--json] [--server <url> --token-file <path>]
  omega trace get <traceId>|--run <runId> [--tree] [--json] [--server <url> --token-file <path>]
  omega trace export --trace-id <id>|--run <runId> [--format jsonl|otlp|tree] [--out <new file>] [--server <url> --token-file <path>]
  omega trace ship --otlp-endpoint <url> [--header-file <path>] [--since <dur|iso>] [--until <dur|iso>] [--status <s>…] [--max-runs <n>] [--batch <n>] [--concurrency <n>] [--dry-run] [--json] [--timeout <s>] [--server <url> --token-file <path>]
  omega runtime-session communication-eval <sessionId|recordId> --server http://127.0.0.1:8787 [--communication-profile-file profile.json] [--adapt] [--check] [--proof-out proof.json] [--workflow-eval-out workflow.eval.json] [--json]
  omega runtime-session orchestration-plan <sessionId|recordId> --server http://127.0.0.1:8787 [--objective "..."] [--out plan.json] [--json]
  omega runtime-session orchestration-receipt <sessionId|recordId> --server http://127.0.0.1:8787 [--plan-file plan.json] [--progress-file progress.json] [--check] [--json]
  omega worker-runtime manifest --command <worker-cli> [--arg value] [--out runtime.json] [--json]
  omega worker-runtime run --contract runtime.json --task "..." [--sandbox-root .] [--out session.json] [--adapter-out adapter.json] [--check] [--json]
  omega worker-runtime eval session.json [--minimum-score 0.9] [--out session.eval.json] [--check] [--json]
  omega proof validate .omega/proofs/builder-command-brief/proof-receipt.json [--require-passed] [--json]
  omega proof save .omega/proofs/builder-command-brief/proof-receipt.json [--source builder] [--tag command-brief] [--json]
  omega proof list [--source builder] [--tag command-brief] [--json]
  omega realtime start --server http://127.0.0.1:8787 [--agent-id id|--agent omega.agent.json] [--transport realtime-room|browser-webrtc] [--json]
  omega realtime media-frame-speech-input <sessionId> --server http://127.0.0.1:8787 --frames-file frames.json [--append-frames] [--base64] [--stream] [--json]
  omega realtime stats <sessionId> --server http://127.0.0.1:8787 --latency-ms 42 --packet-loss 0.01 [--json]
${renderFamilyHelp(SCHEMA_COMMANDS)}
  omega blueprint from-spec --spec omega.agent.json --out omega.blueprint.json
  omega blueprint validate omega.blueprint.json [--json]
  omega blueprint compile omega.blueprint.json --out omega.agent.json [--json]
  omega capability-packs inspect <path> [--json]
  omega capability-packs plan <path> [--source-version git:<sha>] [--expected-fingerprint <sha256>] [--doctor-report <file>] [--eval-report <file>] [--json]
  omega capability-packs check <path> --doctor|--eval --out <file> [--source-version git:<sha>] [--doctor-command "..."|--eval-command "..."] [--json]
  omega capability-packs doctor [<path>] [--json]
  omega capability-packs eval [<path>] [--json]
  omega capability-packs install <path> --source-version git:<sha> --expected-fingerprint <sha256> --permission-reviewed --memory-reviewed --run-doctor|--doctor-report <file> --run-eval|--eval-report <file> --rollback-ref <ref> [--apply]
  omega skill list [--capability-pack-store .omega/skillpacks/installations.json] [--learning-skill-store .omega/learning-skills.json] [--capabilities omega.capabilities.json] [--json]
      Every skill this install can see: capability-pack skills, stored skills, and the project's own. Absent sources are named.
  omega skill verify <artifact.json> [--no-require-signature] [--json]
  omega capability-packs list [--store .omega/skillpacks/installations.json] [--json]
  omega capability-packs verify <installId> [--store .omega/skillpacks/installations.json] [--workspace .] [--json]
  omega capability-packs journal [--store .omega/skillpacks/installations.json] [--journal .omega/skillpacks/journal.jsonl] [--json]
${renderFamilyReference(WORKFLOW_COMMANDS)}
  omega subagent run --command agent-cli --arg exec --task "research this" [--cwd .] [--json]
${renderFamilyReference(A2A_COMMANDS)}
  omega channels manifest slack --base-url <https url> --entry <entryId> --name <display name> [--description <text>] [--no-dms] [--no-approvals]
  omega channels manifest teams --base-url <https url> --entry <entryId> --name <name> --app-id <GUID> --developer-name <name> --developer-url <https url> --privacy-url <https url> --terms-url <https url> [--description <text>] [--version x.y.z] [--scope personal|team|groupChat ...]
  omega channels manifest whatsapp --url <https webhook url> --verify-token-env <NAME> [--json]
  omega channels manifest gmail --url <https push url> --topic <projects/P/topics/T> --push-service-account <email> [--audience <value>] [--json]
  omega channels setup telegram --url <https webhook url> --token-env <NAME> --secret-env <NAME> [--json]
  omega channels check --channels-config <file> [--json]
${renderFamilyReference(RUNTIME_ADAPTER_COMMANDS)}
  omega worker-runtime to-delegated-adapter --contract runtime.json [--out adapter.json] [--json]
  omega personal start --spec omega.agent.json [--state .omega/personal-process.json] [--port 8787] [--durability-preset file|sqlite] [--run-store .omega/runs.json|.omega/runs.sqlite] [--workflow-run-store .omega/workflow-runs.json|.omega/workflow-runs.sqlite] [--memory-store .omega/memory.json] [--memory-consolidation-receipt-store .omega/memory-consolidation-receipts.json] [--memory-consolidation-rollback-store .omega/memory-consolidation-rollbacks.json] [--proof-receipt-store .omega/proof-receipts.json|.omega/proof-receipts.sqlite] [--runtime-adapter-store .omega/runtime-adapters.json] [--delegated-work-store .omega/delegated-work.json|.omega/delegated-work.sqlite] [--worker-recovery-session-store .omega/worker-recovery-sessions.json] [--context-store .omega/contexts.json] [--context-repair-policy-store .omega/context-repair-policies.json] [--context-repair-policy-record-store .omega/context-repair-policy-records.json|.omega/context-repair-policy-records.sqlite] [--model-route-policy-store .omega/model-route-policies.json] [--architecture-graph-proposal-store .omega/architecture-graph-proposals.json] [--workflow-communication-policy-store .omega/workflow-communication-policies.json] [--workflow-dispatch-policy-receipt-store .omega/workflow-dispatch-policy-promotion-receipts.json] [--mcp-bridge-intake-store .omega/mcp-bridge-intakes.json] [--mcp-bridge-activation-receipt-store .omega/mcp-bridge-activation-receipts.json] [--audit-log-store .omega/audit-log.json] [--benchmark-repair-store .omega/bench-repairs.json|.omega/bench-repairs.sqlite] [--benchmark-schedule-run-store .omega/bench-scheduled-runs.json|.omega/bench-scheduled-runs.sqlite] [--benchmark-checkpoint-store .omega/bench-repair-checkpoints.json] [--benchmark-snapshot-store .omega/bench-workspace-snapshots.json] [--a2a-task-store .omega/a2a-tasks.json] [--a2a-push-config-store .omega/a2a-push-configs.json] [--a2a-artifact-store .omega/a2a-artifacts] [--a2a-inline-artifact-max-bytes 65536] [--a2a-artifact-max-bytes <bytes>] [--a2a-artifact-store-max-bytes <bytes>] [--a2a-artifact-retention-ms <ms>] [--a2a-artifact-url-signing-secret-env OMEGA_A2A_ARTIFACT_SIGNING_SECRET] [--a2a-artifact-url-expires-ms 900000] [--learning-skill-store .omega/learning-skills.json] [--a2a-push-task-id <taskId> --a2a-push-auth-scheme Bearer --a2a-push-auth-credentials-env A2A_PUSH_TOKEN] [--allow-origin http://127.0.0.1:5178]   (hosted product only: the public CLI refuses omega personal start before parsing any flag, and these flags apply to the hosted product)
  omega personal supervise --spec omega.agent.json [--state .omega/personal-process.json] [--max-restarts 10]
  omega personal service install --spec omega.agent.json [--activate]
${renderFamilyReference(PERSONAL_COMMANDS)}
${renderFamilyReference(PERMISSIONS_COMMANDS)}
  omega audit logs list [--store .omega/audit-log.json] [--decision allow|deny] [--principal <id>] [--json]
  omega audit logs get <entryId> [--store .omega/audit-log.json] [--json]
  omega audit logs verify [--store .omega/audit-log.json] [--key-env <VAR>] [--json]
  omega chat [--backend <backend>] [--model <model>] [--session <id>] [--context-store .omega/contexts.json] [--context-repair-policy-record-store .omega/context-repair-policy-records.json|--no-context-repair-policy] [--json]
  omega chat --worktree <name>   start the chat in a git worktree of this repo (made on first use, reopened after)
  omega sessions import --from claude-code|codex [--all] [--dry-run] [--home <dir>] [--workspace <dir>] [--json]
  omega sessions --live [--json]   list the chat sessions running on this machine (state, cost, pending approvals)
  omega web [--backend echo|gateway|<vendor> [--model <id>]] [--port <n>]   (local web chat GUI)
  omega completions <bash|zsh|fish>   print a shell completion script (omega completions install for setup)
  omega completions install [shell]   per-shell instructions for loading that script
  omega mcp add <name> <command> [args…] [--env K=V] [--trusted] [--scope user|project]   (local/stdio MCP server)
  omega mcp add <name> --url https://… [--auth-token-env ENV] [--header K=V] [--trusted]   (remote/http MCP server)
  omega mcp list | get <name> | remove <name> | connect <name> | add-json <name> '{…}'
  omega plugins add <dir> [--yes]   (install a third-party omega.plugin.json extension)
  omega plugins list | inspect <id> | verify [<id>] | enable <id> | disable <id> | remove <id>
  omega ide [status|connect|context|diff|disconnect|acp] [--json]   (connect to a local editor bridge or run ACP)
  omega acp [--echo-test]   (start the bundled Agent Client Protocol stdio server)
  omega hub list [--kind k] [--tag t] [--keyless] [--from src] [--json]   (Omega Hub entries you can copy and run)
  omega hub search <words> [--from src] [--json]
  omega hub show <id> [--from src] [--json]
  omega hub add <id> [--dir path] [--from src] [--install] [--yes] [--force]
  omega hub run <id> [--live vendor:model] [--any-model] [--env-file path] [--yes] [-- args]
  omega hub new <id> [--kind k] [--from id] [--author handle] [--dir path]
  omega hub check [ids...] [--all] [--record] [--jobs n] [--base ref --pr-author h --pr-labels a,b] [--live model --stamp] [--json]
  omega hub index --out file [--commit sha]
  omega hub login [--registry url] [--token-stdin | --token-file f]   (a Hub token for the Future AGI Hub registry; never printed)
  omega hub logout
  omega hub publish [folder] [--notes text] [--wait] [--token-file f]   (upload for review; show, add and run take hub:<publisher>/<name>[@<version>])
  omega hub status [submission-id] [--json]
  omega hub outdated [--fix]   (newer, yanked, removed and moved hub: entries in your lock; --fix rewrites moved references only)
  ${["omega login [--device | --api-key <key>] [--gateway-url <url>] [--json]", "  omega login --provider <id> [--api-key <key> | --token <token> | --oauth | --pkce | --device] [--client-id <id>] [--scopes <list>] [--account <label>] [--base-url <url>] [--json]", "  omega login [claude|anthropic|openai] [--api-key | --reuse | --oauth] [--key <value>]"].join("\n")}
  omega logout [--json]
  omega whoami [--json]
  omega credits [--json]
  omega subscribe [--plan <tier>] [--offline] [--json]
  omega theme [list|set <name>|reset] [--json]
${renderFamilyReference(FEATURES_COMMANDS)}
  omega migrate [detect|apply|backups|rollback] [--from <source>] [--dry-run] [--json]
  omega evolve [--dry-run] [--apply] [--json]
  omega evolve status [--state <evolution-state.json>] [--json]
  omega fleet approvals list
  omega fleet approvals approve <id>
  omega fleet approvals reject <id>
  omega telemetry [status|on|off] [--json]
  omega setup
  ${["omega auth <login|status|logout> [--<vendor>] [--api-key|--oauth|--reuse] [--key <value>]", "  omega auth <list|providers|switch|remove|refresh> [provider] [--json]"].join("\n")}
${renderFamilyReference(MEMORY_COMMANDS)}
${renderFamilyReference(LEARNING_COMMANDS)}
  omega worker [--run-store .omega/runs.json|.omega/runs.sqlite | --server http://127.0.0.1:8787 | --swarm https://hub] [--token <swarm-token>] [--slots 4] [--labels k=v] [--swarm-id <id>] [--claude-bin <path>] [--capabilities omega.capabilities.json] [--server-api-key-env OMEGA_SERVER_API_KEY] [--max-runs 1] [--watch] [--idle-timeout-ms 30000] [--poll-ms 1000] [--recover-stale-after-ms <ms>] [--worker-id <id>] [--provider echo|chat-completions|anthropic|vertex|openai|gemini|groq|openrouter|xai|deepseek|mistral|together|fireworks|cohere|bedrock|azure] [--provider-id <id>] [--base-url <url>] [--model <name>] [--api-key-env OMEGA_MODEL_API_KEY] [--service-account <key.json>] [--project <id>] [--location global] [--max-turns ${DEFAULT_CLI_RUN_MAX_TURNS}] [--memory-store .omega/memory.json] [--context-store .omega/contexts.json] [--context-repair-policy-record-store .omega/context-repair-policy-records.json|--no-context-repair-policy] [--fail-on-idle] [--no-mcp] [--json]
    Without --watch the worker drains up to --max-runs runs and exits at the first empty poll. --watch keeps polling until --max-runs is reached or the process is stopped. --idle-timeout-ms N stops either mode at the first empty poll N ms after start.
${workerExitCodeHelp()
  .map((line) => `  ${line}`)
  .join("\n")}
${RUNS_COMMAND_USAGE.map((line) => `  ${line}`).join("\n")}
  omega eval --spec omega.agent.json --suite omega.eval.json [--provider echo|chat-completions|anthropic|vertex|openai|gemini|groq|openrouter|xai|deepseek|mistral] [--provider-id <id>] [--base-url <url>] [--model <name>] [--api-key-env OMEGA_MODEL_API_KEY] [--service-account <key.json>] [--project <id>] [--location global] [--max-turns ${DEFAULT_CLI_RUN_MAX_TURNS}] [--trace-out trace.json] [--json] [--regression-out regressions.json] [--repeats N] [--concurrency N] [--fail-on-regression] [--junit <path>] [--record-run] [--eval-store <path>] [--label <label>]
  omega eval runs list [--suite <suiteId>] [--limit <n 1..1000>] [--offset <n>] [--eval-store <path>] [--json]
  omega eval runs get <runId> [--eval-store <path>] [--json]
  omega eval runs export [--suite <suiteId>] [--format jsonl] [--out <new file>] [--eval-store <path>]
  omega eval runs compare <runA> <runB> [--eval-store <path>] [--json] [--fail-on-regression] [--junit <path>]
  omega eval suites list [--eval-store <path>] [--json]
  omega eval suites get <recordId|suiteId> [--eval-store <path>] [--json]
    --provider defaults to echo. The runtime looks the provider up by the spec's model, so with --provider chat-completions|anthropic pass --provider-id equal to the spec's model (the ids otherwise default to omega-gateway and omega-anthropic). --base-url and --model fall back to OMEGA_MODEL_BASE_URL and OMEGA_MODEL; --api-key-env defaults to ANTHROPIC_API_KEY with --provider anthropic. A --provider kind it does not build exits 2, naming the closest kinds or, when none is close, every kind; nothing runs.
    --repeats N runs each case N times and reports, per case, how many runs passed and the spread of its score; the case passes only when every run passed, and its score is the mean. --concurrency N lets N runs overlap. Both default to 1.\n    --fail-on-regression makes eval and eval runs compare a CI gate with four exit codes: 0 pass, 1 regression or failed cases, 2 usage or config error, 3 errored run (a case whose model call or run threw was not judged; a failed case outranks it). Without the flag the exit codes stay as they were: eval exits 0 or 1, and runs compare exits 0 whatever changed.\n    --junit <path> writes a JUnit XML report with one testcase per eval case: a failure for a failed case (for compare, a regressed one) with the judge reason as its message, and an error for an errored case.
  omega simulate --spec omega.agent.json --scenario omega.simulation.json [--json]
  omega optimize --plan omega.optimize.json [--json] [--selected-out selected.agent.json] [--repeats N]
  omega optimize --generate --spec omega.agent.json --suite eval.json [--rounds N] [--candidates-per-round N] [--max-calls N] [--budget-usd N] [--seed N] [--json]
  omega bench inspect <taskDir> [--json]
  omega bench plan <taskDir> [--json]
  omega bench official-plan --runner harbor --runner-launcher uvx --agent-import-path omega_agent:OmegaAgent --model openai/gpt-4o-mini --dataset terminal-bench@2.0 --n-attempts 5 [--n-concurrent 8] [--out manifest.json]  (checkout-only; see integrations/harbor/README.md)
  omega bench official-campaign plan --stage 1|10|100|1000|10000 --campaign-id ID --manifest manifest.json --parity-proof parity.json --concurrency N --out plan.json [--previous-receipt receipt.json]
  omega bench official-campaign run --plan plan.json --parity-proof parity.json [--previous-receipt receipt.json] [--execute --state state.json --receipt-out receipt.json --resume-dead-owner --omega-codex-oauth]
  omega bench official-campaign unlock --state state.json --force
  omega bench tui-corpus run --corpus corpus-10k.json --db .omega/tui-corpus.sqlite [--max-tasks N] -- EXTERNAL_WORKER [ARG...]
  omega bench official-run --manifest manifest.json [--dry-run] [--runner-env-file .env] [--import --run-dir runs/<runId> --evidence-out evidence.json --feedback-out failure-feedback.json] [--receipt-out receipt.json]
  omega bench official-resume jobs/<jobName> --manifest manifest.json --receipt-out receipt.json [--previous-receipt prior-receipt.json] [--runner-env-file .env] [--evidence-out evidence.json] [--feedback-out failure-feedback.json]
  omega bench official-import runs/<runId> [--manifest manifest.json] [--out evidence.json] [--feedback-out failure-feedback.json] [--json]
  omega bench official-gate evidence.json [--preset public-subset|release-candidate|leaderboard-top5|leaderboard-strict] [--out eval-result.json] [--json]
  omega bench bridge-verify <code-worker-run.json> [--bridge-result result.json] [--code-worker-run run.json] [--check] [--json]
  omega bench harbor-repair-proof evidence.json [--task-id task] [--repair-store repairs.json --repair-run-id run] [--out proof.json] [--check] [--no-require-safe-repair-runtime] [--json]
  omega bench self-improvement-import <runDir> [--task-dir path] [--task-id id] [--metric-direction metric:higher|lower] [--out evidence.json] [--json]
  omega bench self-improvement-gate evidence.json [--metric metricName] [--min-score n] [--max-score n] [--require-private-boundary] [--require-no-leak] [--out gate.json] [--json]
  omega bench sia-plan --task gpqa|--task-dir ./task [--max-generations 5] [--run-id 1] [--backend claude|openhands] [--out manifest.json] [--json]
  omega bench sia-inspect <taskDir> [--task-id id] [--shared-dir path] [--out inspection.json] [--json]
  omega bench sia-import <runDir> [--task-inspection inspection.json] [--manifest manifest.json] [--primary-metric accuracy] [--out evidence.json] [--json]
  omega bench sia-gate evidence.json [--primary-metric accuracy] [--min-primary-metric n] [--require-improvement] [--out eval-result.json] [--json]
  omega bench tau-plan --agent-llm model --user-llm model [--domain retail --domain airline --domain telecom] [--num-trials 4] [--agent omega [--tau2-checkout path]] [--save-to-prefix omega-tau] [--out manifest.json] [--json]
  omega bench tau-import <resultsDir|results.json|submission.json...> [--manifest manifest.json] [--dataset-version version] [--out evidence.json] [--json]
  omega bench tau-gate evidence.json [--min-pass-at-k 4:0.5] [--require-core-domains] [--require-dataset-pinned] [--out eval-result.json] [--json]
  omega bench submission-package --evidence evidence.json --manifest manifest.json --agent-url https://example.com/omega-terminal-agent --agent-name "Omega Terminal Agent" --agent-org "Future AGI" --model-name futureagi/omega-terminal [--out submission-package.json] [--materialize --destination-root ./leaderboard-submission --materialization-out materialization.json] [--json]
  omega bench submission-transport --package submission-package.json --materialization materialization.json [--repo-path ./terminal-bench-2-leaderboard] [--json]
  omega bench submission-transport-execute --plan transport.json [--execute] [--allow-push] [--json]
  omega bench submission-remote --package submission-package.json --materialization materialization.json [--repository-id org/dataset] [--json]
  omega bench submission-remote-execute --plan remote-plan.json [--execute] [--allow-remote] [--json]
  omega bench policy-presets [--json]
  omega bench policy-preset <presetId> [--json]
  omega bench dashboard --official-evidence evidence.json --gate-result gate.json [--harbor-repair-proof proof.json] [--repair-store .omega/bench-repairs.json] [--schedule-run-store .omega/bench-scheduled-runs.json] [--json]
  omega bench attempt-feedback (--official-evidence evidence.json | --official-feedback failure-feedback.json | --repair-store .omega/bench-repairs.json) [--task-id task] [--delegated-work-store .omega/delegated-work.json] [--out attempt-feedback.json] [--json]
  omega bench score-loop --official-evidence evidence.json [--attempt-feedback attempt-feedback.json] [--preset leaderboard-top5] [--target-score 0.83] [--runner-launcher uvx] [--runner-env-file .env] [--omega-cli packages/cli/dist/index.js] [--out score-loop.json] [--write-top5-priority-plan|--top5-priority-plan-out top5.json] [--json]
  omega bench top5-priority-plan score-loop.json [--out priority-plan.json] [--max-items N] [--json]
  omega bench top5-priority-run-next priority-plan.json [--require-module repair-lane-throughput] [--out receipt.json] [--execute] [--cwd path] [--omega-cli packages/cli/dist/index.js] [--json]
  omega bench score-ladder-plan score-loop.json [--out ladder-plan.json] [--model model] [--output-root dir] [--runner-launcher uvx] [--runner-env-file .env] [--omega-cli packages/cli/dist/index.js] [--json]
  omega bench score-ladder-run-chain ladder-plan.json [--require-ladder-action run-ladder-rung] [--out receipt.json] [--execute] [--cwd path] [--runner-env-file .env] [--omega-cli packages/cli/dist/index.js] [--max-steps N] [--json]
  omega bench score-ladder-cycle-run ladder-plan.json [--chain-receipt-out receipt.json] [--next-ladder-out next-ladder.json] [--out receipt.json] [--execute] [--runner-env-file .env] [--omega-cli packages/cli/dist/index.js] [--json]
  omega bench score-loop-next score-loop.json [--require-decision-action repair] [--check] [--json]
  omega bench score-loop-run-next score-loop.json [--require-decision-action repair] [--out receipt.json] [--execute] [--cwd path] [--omega-cli packages/cli/dist/index.js] [--json]
  omega bench score-loop-run-chain score-loop.json [--require-decision-action rerun-feedback] [--out receipt.json] [--execute] [--cwd path] [--runner-env-file .env] [--omega-cli packages/cli/dist/index.js] [--max-steps N] [--json]
  omega bench score-loop-repair-chain dispatch-plan.json [--score-loop score-loop.json] [--out receipt.json] [--execute] [--include-learned-policy] [--runner-env-file .env] [--omega-cli packages/cli/dist/index.js] [--json]
  omega bench score-loop-repair-cycle-run --repair-chain-receipt receipt.json --score-loop score-loop.json [--delegated-work-store .omega/delegated-work.json] [--next-score-loop-out next-score-loop.json] [--out receipt.json] [--execute] [--runner-env-file .env] [--omega-cli packages/cli/dist/index.js] [--json]
  omega bench score-loop-repair-cycle-compare --repair-cycle-run-receipt receipt.json --previous-score-loop before.json --next-score-loop after.json [--out receipt.json] [--target-score 0.83] [--check] [--json]
  omega bench score-loop-cycle score-loop.json [--chain-receipt-out receipt.json] [--next-score-loop-out next-score-loop.json] [--out cycle.json] [--execute] [--runner-env-file .env] [--omega-cli packages/cli/dist/index.js] [--require-reentry] [--json]
  omega bench score-loop-cycle-run score-loop.json [--chain-receipt-out receipt.json] [--next-score-loop-out next-score-loop.json] [--cycle-plan-out cycle.json] [--out receipt.json] [--execute] [--runner-env-file .env] [--omega-cli packages/cli/dist/index.js] [--require-reentry] [--json]
  omega bench score-loop-dispatch score-loop.json [--worker agent:tbench-repair-a] [--max-items 4] [--model futureagi/omega-terminal] [--api-key-env OMEGA_MODEL_API_KEY] [--sandbox-root .] [--out dispatch-plan.json] [--worker-pool-eval-out worker-pool.eval.json] [--team-optimization-memory latest --memory-store .omega/memory.json] [--runner-env-file .env] [--omega-cli packages/cli/dist/index.js] [--json]
  omega bench schedule-plan --schedule-id nightly-public-subset --preset public-subset --agent-import-path omega_agent:OmegaAgent --model openai/gpt-4o-mini [--last-run-at iso] [--record] [--write-plan] [--write-manifest] [--json]  (checkout-only)
  omega bench schedule-preflight --schedule-id nightly-public-subset --preset public-subset --agent-import-path omega_agent:OmegaAgent --model openai/gpt-4o-mini [--runner-env-file .env] [--harness-provenance-verified --dataset-revision-verified] [--allow-not-due] [--allow-existing-output-dir] [--allowed-run-kind public-subset] [--json]  (checkout-only)
  omega bench schedule-run --schedule-id nightly-public-subset --preset public-subset --agent-import-path omega_agent:OmegaAgent --model openai/gpt-4o-mini [--execute --runner-env-file .env --import --gate --dashboard --score-loop] [--omega-cli packages/cli/dist/index.js] [--receipt-out receipt.json] [--failure-feedback-out feedback.json] [--attempt-feedback-out attempt-feedback.json] [--score-loop-out score-loop.json] [--score-loop-dispatch-out dispatch.json] [--json]  (checkout-only)
  omega bench schedule-runs [--schedule-run-store .omega/bench-scheduled-runs.json] [--schedule-id nightly-public-subset] [--next-actions] [--json]
  omega bench docker-plan <taskDir> [--image node:22.18.0] [--sandbox docker flags] [--json]
  omega bench validate <taskDir> [--sandbox local|docker] [--json]
  omega bench run <taskDir> [--provider echo|chat-completions] [--validate]
  omega bench repair <taskDir> [--provider echo|chat-completions] [--safe-integrity] [--repair-store .omega/bench-repairs.json] [--checkpoint-store .omega/bench-repair-checkpoints.json] [--snapshot-store .omega/bench-workspace-snapshots.json] [--resume-from <runId>|--resume-checkpoint <checkpointId>] [--branch-id <id>] [--json]
  omega bench repair-list --repair-store .omega/bench-repairs.json [--json]
  omega bench repair-checkpoints --checkpoint-store .omega/bench-repair-checkpoints.json [--json]
  omega bench repair-checkpoint-get <checkpointId> --checkpoint-store .omega/bench-repair-checkpoints.json [--json]
  omega bench repair-snapshots --snapshot-store .omega/bench-workspace-snapshots.json [--json]
  omega bench repair-snapshot-get <snapshotId> --snapshot-store .omega/bench-workspace-snapshots.json [--json]
  omega bench repair-get <runId> --repair-store .omega/bench-repairs.json [--json]
  omega bench repair-report --repair-store .omega/bench-repairs.json [--json]
  omega bench repair-regression <runId> --repair-store .omega/bench-repairs.json --out .omega/regressions/tbench.eval.json [--include-task-input --task-dir <taskDir>]
  omega bench docker-smoke [--compose|--compose-sidecar] [--compose-dependency-service svc --compose-wait-dependencies] [--workspace .omega/tmp] [--image node:22.18.0] [--container-workdir /app] [--json] [--keep] [--keep-sandbox]
  omega bench smoke [--json] [--keep]

${renderSupplementalFamilyReferences()}

The CLI can run local specs and Terminal-Bench-style tasks. Use
--provider chat-completions with --base-url and --model, or set
OMEGA_MODEL_BASE_URL, OMEGA_MODEL, and OMEGA_MODEL_API_KEY.
Eval suites gate output text, tool trajectory, tool success, and trace events.
Use --regression-out to materialize failed eval cases as replayable suites, or --regression all to snapshot every case.
Use --record-run to save the result as an eval run that omega learning feedback-from-eval <run-id> can read.
Simulation scenarios run scripted multi-turn personas against the same runtime and judge each turn.
Optimization plans compare candidate AgentSpecs and only accept candidates that pass eval/simulation gates.
Blueprint commands let the visual builder graph compile into the same runtime AgentSpec and release gates.
Capability-pack commands normalize external skill folders into governed Omega SkillManifests, show permission/memory diffs and source hashes, require activation evidence, optionally run source doctors/evals, persist/apply rollbackable install records, and write a hash-linked mutation journal.
Memory commands expose the file-backed MemoryConnector as a standalone operator surface for records, shared blocks, links, operation timelines, graph projections, portable snapshot bundles, bundle replay, and audited restore.
Prompt commands expose first-class prompt/version artifacts for agent specs, template variables, rendering, latest-version lookup, and diffs before release or deployment.
Release commands bind agent specs, prompt versions, contract policy results, eval evidence, optimization evidence, adaptive communication-profile evidence, approvals, and rollback refs into one inspectable deployment gate.
Workflow communication policies persist accepted multi-agent interaction profiles so future optimizations can reuse them by id or latest promoted policy.
Dispatch policy receipts can be materialized into procedural memory so reviewed routing lessons become reusable agent behavior with receipt provenance.
Runtime adapter commands persist neutral external runtime manifests and readiness receipts before any adapter can become invocation or release evidence.
Durable run mode stores queued/running/succeeded/failed/cancelled state for API servers and workers.
Worker drains queued durable runs from a local run store or claims/completes runs through a hosted Omega server, with optional stale-running recovery.
The public CLI connects to hosted control-plane routes with --server and --server-api-key-env; the Omega runtime API server is not included.
Serve and deploy commands run a Studio project in production: omega serve answers /studio/v1 behind a bearer token with /health and a graceful drain; omega deploy bundles the project and runs it on local Docker or through a control plane.
` // Personal hosting stays in the hosted product.
    .replace(/^  omega personal (?:start|supervise|service) [^\n]*\n/gm, "");
}

function printWorkflowHelp(): void {
  const commands = renderFamilyHelp(WORKFLOW_COMMANDS).replace(
    /^ {2}omega workflow run [^\n]*$/mu,
    (runLine) => [runLine, ...workflowRunStoreHelpLines()].join("\n"),
  );
  writeWorkflowOutput(workflowOutputWriter("stdout"), {
    lines: `omega workflow

Commands:
${commands}

omega workflow eval --json emits the canonical WorkflowEvalSuiteResult under "result" next to the display summary, so its output pipes straight into adapt-communication, optimize and release create --workflow-eval-result. Those readers also accept the display summary (cases/judges) and a response wrapping the result under result, run.result or runRecord.result.
Every run that returns - succeeded, waiting or failed - is persisted to .omega/workflow-runs.json so it stays discoverable through omega workflow list, get, evidence and approvals; the record is written when the run returns, so a process killed mid-run leaves no record. Pass --run-store to choose another store or --no-run-store for an ephemeral run.
Workflow nodes can reference inline agents or use --spec omega.agent.json for agentId lookups.
approve and resume claim a waiting run before resuming it, so a second decision or reply on the same run is refused. An approve or resume that was interrupted (Ctrl-C, killed, out of memory) leaves its claim behind; once no other approve or resume of the run is running, --release-claim clears it. resume --value or --value-json answers the wait step the run is parked on, or the one --resume-key names (needed when it is parked on several); approve records the CLI user (the OS user, or OMEGA_APPROVER) as the approver, refuses one an approval step's config.approvers does not list, and takes --approver only as one of those names; a local check, not authentication. A checkpoint written before graph fingerprints is refused unless --allow-unfingerprinted-checkpoint is given (each such resume prints a warning); --allow-graph-change resumes one whose fingerprint differs from the stored workflow's.
expire resumes each waiting run past its deadline under a claim, so the step takes its onExpire answer; --dry-run lists the due runs and resumes none.
Repeat --spec to provide multiple agent definitions for team workflows.
Use --provider chat-completions with --base-url and --model for non-echo model execution.
Use --ship-cockpit-route-dispatch-plan to lower release route-dispatch remediation into the workflow communication profile before optimization; it reads the scorecard JSON that omega release report --out writes.
`
      .trimEnd()
      .split("\n"),
  });
}

function printWorkflowCommunicationPolicyHelp(): void {
  writeWorkflowOutput(workflowOutputWriter("stdout"), {
    lines: `omega workflow communication-policy

Commands:
  omega workflow communication-policy save [--profile communication.profile.json|--adaptation communication.adapt.json|--workflow-optimization-result workflow.opt.json] [--policy-id team-coordination] [--workflow-id workflow] [--status candidate|accepted|promoted|retired] [--store .omega/workflow-communication-policies.json] [--json]
  omega workflow communication-policy promote-from-optimization --workflow-optimization-result workflow.opt.json [--policy-id team-coordination] [--release-id release] [--reviewer id] [--store .omega/workflow-communication-policies.json] [--json]
  omega workflow communication-policy evolve-protocol --workflow-eval-result workflow.eval.json [--workflow-optimization-plan workflow.optimize.json] [--workflow-optimization-result workflow.opt.json] [--protocol-id team-coordination] [--workflow-id workflow] [--release-id release] [--owner id] [--reviewer id] [--record] [--spec omega.agent.json] [--learning-artifact-plan-out plan.json] [--materialize-learning] [--queue-learning-reviews] [--learning-review-store .omega/learning-reviews.json] [--store .omega/workflow-communication-policies.json] [--json]
  omega workflow communication-policy list [--store .omega/workflow-communication-policies.json] [--policy-id id] [--workflow-id workflow] [--status candidate|accepted|promoted|retired] [--json]
  omega workflow communication-policy get <policyRecordId> [--store .omega/workflow-communication-policies.json] [--json]
  omega workflow communication-policy accept <policyRecordId> [--reviewer id] [--json]
  omega workflow communication-policy promote <policyRecordId> [--reviewer id] [--json]
  omega workflow communication-policy retire <policyRecordId> [--reviewer id] [--json]

Use omega workflow optimize --communication-policy <policyRecordId|policyId|latest> to reuse an accepted or promoted profile.
`
      .trimEnd()
      .split("\n"),
  });
}

function printDelegatedWorkHelp(): void {
  process.stdout.write(
    `omega delegated-work

Commands:
${renderFamilyHelp(DELEGATED_WORK_COMMANDS)}

Artifacts may be raw omega-worktree-lease/v0, omega-worktree-scope-handoff-eval/v0, omega-delegated-work-session/v0, omega-delegated-work-dispatch-plan/v0, omega-delegated-work-dispatch-run/v0, omega-delegated-worker-supervisor-pool/v0, omega-delegated-worker-supervisor-pool-eval/v0, omega-interactive-worker-session/v0, omega-interactive-worker-session-eval/v0, omega-interactive-worker-responder-policy-optimization/v0, omega-capability-runtime-mesh-plan/v0, omega-delegated-work-dispatch-run-eval/v0, omega-delegated-work-team-optimization/v0, omega-worker-patch-capture/v0, omega-worker-patch-comparison/v0, omega-worker-patch-policy-eval/v0, omega-code-worker-patch-release-gate/v0, omega-code-review-receipt/v0, omega-merge-reconciliation-receipt/v0, omega-rest-cycle-consolidation/v0, or a wrapper with { artifact, id, source, tags }.
run executes a terminal worker under the subagent supervisor, persists the raw session ledger, and writes a redacted delegated-work session receipt.
patch-capture captures a git working-tree diff as omega-worker-patch-capture/v0 evidence and can store it in the delegated-work ledger.
patch-compare compares two stored worker patch captures (file statistics AND the stored diff bodies, per-file sha256), saves omega-worker-patch-comparison/v0 rollback evidence, and exits non-zero with --check when overlapping file changes diverge or when a common file carried no comparable diff body.
patch-policy-eval scores one stored worker patch capture against size, completeness, binary, risk-level, and protected-path thresholds, saves omega-worker-patch-policy-eval/v0 evidence, and exits non-zero with --check when the patch is blocked.
patch-release-gate creates omega-code-worker-patch-release-gate/v0 evidence from stored patch, review, merge, and rest records, and exits non-zero with --check until the patch is consolidated.
adapter-save/list/get maintain reusable omega-delegated-worker-adapter-manifest/v0 backends by role and capability.
adapter-run executes a generic omega-delegated-worker-adapter-manifest/v0 backend from a file or registered adapter id as a supervised worker, preserving adapter identity while keeping worker transcripts in the subagent replay path.
code-worker-admit saves or reuses a product-neutral code-worker adapter, opens a mailbox admission task, runs the adapter through mailbox-run, writes a worker-pool receipt, scores it with worker-pool-eval, and emits omega-code-worker-adapter-kit/v0 readiness evidence.
interactive-session-send appends local or hosted typed omega-interactive-worker-turn/v0 mailbox deliveries for progress, questions, answers, results, reviews, control, and events without overloading transport acknowledgements.
interactive-session-save snapshots a local or hosted bidirectional mailbox conversation as omega-interactive-worker-session/v0 evidence with turn classification, unresolved-ask detection, artifact refs, evidence coverage, and responder-policy observations from profile-backed live answers.
interactive-session-eval scores a local or hosted omega-interactive-worker-session/v0 receipt for bidirectionality, response coverage, acknowledgements, evidence, artifacts, unresolved asks, responder-policy answer coverage, and release readiness.
interactive-session-optimize aggregates local or hosted omega-interactive-worker-session-eval/v0 records into omega-interactive-worker-responder-policy-optimization/v0 recommendations for profile-backed answer coverage, evidence, routing, and promotion.
responder-policy-optimization-memory materializes a local or hosted omega-interactive-worker-responder-policy-optimization/v0 profile into procedural memory and reports the memory record ID, creation status, and profile record ID.
runtime-mesh-plan saves an omega-capability-runtime-mesh-plan/v0 coordinator contract for multiple admitted or planned capability-runtime lanes. It can pin lanes with --worker-runtime-admission worker=recordId or auto-select ready/control-ready admissions with --worker-runtime-admission-auto, preserving adapter/admission lineage before persistent terminal workers attach.
runtime-mesh-open materializes a saved mesh plan into an omega-agent-mailbox session plus one queued delegation delivery per lane. Each delivery carries lane, adapter, admission, control-readiness, and checkpoint metadata so mailbox-run or worker-pool can attach later from the mailbox alone.
dispatch-plan saves the normalized omega-delegated-work-dispatch-plan/v0 manager artifact, opens or reuses an omega-agent-mailbox session, and appends plan workItems/items/tasks as typed worker deliveries for local or hosted worker daemons. It fails closed when workItems declare overlapping worktreeScope.writeScope paths with blocking conflict policy; pass --allow-worktree-scope-conflicts only for intentional serialized integration. It can stamp worker adapter routes from explicit --worker-adapter flags, ready --worker-runtime-admission records, auto-selected ready/control-ready admissions, or explicitly selected stored team-optimization profiles, with the assigned backend and admission lineage recorded in delivery metadata for mailbox-run. dispatch-run uses the same route stamping before executing workers locally, so --worker-runtime-admission-auto works for one-command local proof loops too.
dispatch-run is the local one-command proof loop: it dispatches the plan, drains queued worker deliveries through a governed command, adapter, or the native no-UI code-worker with --native-code-worker, supports per-worker adapter routes with --worker-adapter worker=adapterRecordId, can read stored team-optimization profiles or memories for adapter routing/concurrency hints, can execute worker lanes concurrently with --parallel or bounded --concurrency N, writes delegated-work session receipts, saves an omega-delegated-work-dispatch-run/v0 receipt, and returns an aggregate mailbox/record summary. In native code-worker mode, manager dispatch metrics count the originally assigned deliveries while mailboxTranscriptSummary keeps the worker's appended task/result transcript deliveries visible.
dispatch-run-eval scores a local or hosted omega-delegated-work-dispatch-run/v0 record for completion, acknowledgement closure, worker failure, evidence lineage, patch-capture stats, and release readiness as omega-delegated-work-dispatch-run-eval/v0 evidence.
worker-pool-eval scores a local or hosted omega-delegated-worker-supervisor-pool/v0 receipt for pool health, acknowledgement closure, worker failure, evidence lineage, retry recovery, and release readiness as omega-delegated-worker-supervisor-pool-eval/v0 evidence.
worker-pool-eval-compare compares a baseline worker-pool eval against a candidate eval. With --check, it exits 1 for status regressed, or for status other than improved when --require-improvement is set.
dispatch-run-optimize aggregates local or hosted dispatch-run eval records into omega-delegated-work-team-optimization/v0 recommendations for routing, decomposition, acknowledgement, evidence, worker reliability, and policy promotion.
worker-pool-optimize aggregates local or hosted worker-pool eval records into the same team optimization profile and preserves supervisor-pool routing/concurrency hints as learning policy.
team-optimize aggregates both dispatch-run and worker-pool eval records when the manager needs one mixed team policy.
team-optimization-memory materializes an omega-delegated-work-team-optimization/v0 profile into procedural memory and reports the stored record. Local --check exits 1 for a quarantined result or a legacy ACTIVE record. --team-optimization-memory selects records subject to the readiness check; --include-quarantined or an explicit non-ready --team-optimization-status overrides that check. Add --promotion-compare to require a worker-pool eval comparison with status improved before writing memory.
mailbox-run claims pending omega-agent-mailbox deliveries from a local store or Omega server, runs a command or registered adapter as the worker, writes a delegated-work session receipt, and acknowledges the mailbox delivery with evidence refs. Add --emit-interactive-turns to append typed progress/result worker-session turns around the run, and --parse-worker-events when the worker emits neutral OMEGA_TURN {"kind":"progress","content":"..."} or OMEGA_EVENT lines that should become typed worker-session turns as stdout/stderr streams. Add --worker-control-answer with optional --worker-control-file when live worker question turns should receive a supervisor answer through omega-worker-control-channel/v0 while the process is still running; use --worker-control-answer-command when a model gateway, rules engine, or supervisor process should compute the answer from structured question JSON on stdin, or --worker-control-responder <profile.json> for a reusable omega-worker-control-responder-profile/v0 policy with command, args, cwd, timeout, refs, metadata, and optional control file. In hosted mode, add --worker-control-stream-server so the worker process consumes a server-sent answer turn parented to its question delivery; --worker-control-poll-server remains the bounded snapshot fallback. Both hosted modes write the answer into OMEGA_WORKER_CONTROL_FILE and acknowledge the answer delivery after consumption. Add --watch with --poll-ms plus --max-idle-polls or --idle-timeout-ms to keep a bounded worker daemon online.
worker-pool supervises multiple mailbox-run lanes against one session, can infer delivery-assigned adapters through a shared adapter store, can read an explicitly selected stored team-optimization profile/memory for worker adapter routing plus concurrency/retry hints, can route lanes through ready worker-runtime admission records with --worker-runtime-admission worker=admissionRecordId or self-assemble lanes with --worker-runtime-admission-auto, runs lanes sequentially or in bounded parallel, can append child retry deliveries for failed or blocked lanes with --retry-failed --max-retries N, and saves an omega-delegated-worker-supervisor-pool/v0 receipt for health, evidence, admission lineage, and release gates.
review turns a stored delegated-work session record into a separate omega-code-review-receipt/v0 artifact, so implementation and critique stay separated before merge/release. Add --worktree-scope-handoff-eval-record-id with --require-worktree-scope-handoff-eval to fail closed unless the worker's changed files passed the declared worktree scope gate.
merge reconciles stored session and review records into omega-merge-reconciliation-receipt/v0, recording integrator decisions, proof commands, rollback refs, and follow-up work. Add --worktree-scope-handoff-eval-record-id with --require-worktree-scope-handoff-eval to require passing scope evidence before acceptance.
rest consolidates a completed loop into omega-rest-cycle-consolidation/v0, archiving replay refs and binding discoveries, learning artifacts, memory refs, context packs, retired tactics, and next work.
from-subagent lowers a persisted omega-subagent session into a redacted delegated-work session receipt with replay refs, proof refs, and plan/work-item lineage.
`.replace(/^  omega (?:serve|personal (?:start|supervise|service)) [^\n]*\n/gm, ""),
  );
}

function printPersonalHelp(): void {
  process.stdout.write(`omega personal

Local personal hosting (start, supervise, and service) is part of the hosted Future AGI product.

Commands:
${renderFamilyHelp(PERSONAL_COMMANDS)}
`);
}

function printPersonalServiceHelp(): void {
  process.stdout.write(`omega personal service

Commands:
  omega personal service plan --spec omega.agent.json [--platform launchd|systemd|windows-task] [--name omega-personal] [--json]
      Print the process-manager artifact that would run omega personal supervise.
  omega personal service install --spec omega.agent.json [--activate] [--dry-run] [--json]
      Write a user-level launchd/systemd/Windows scheduled task artifact. Use --activate to ask the platform manager to load it.
  omega personal service uninstall [--name omega-personal] [--activate] [--dry-run] [--json]
      Remove the generated artifact. Use --activate to unload/disable it first.

Service commands pass remaining flags through to omega personal supervise, so --port, --state, --permission-store, --server-api-key-env, and model flags stay on the supervised personal agent.
`);
}

function printBenchHelp(): void {
  process.stdout.write(`omega bench

Commands:
  inspect <taskDir>       Read task.yaml and show the benchmark run plan.
  plan <taskDir>          Print the inspect/hypothesize/edit/test repair loop.
  official-plan           Print an official benchmark runner command and integrity manifest.
                          Use --omega-agent (checkout-only; see integrations/harbor/README.md) to load Omega's Harbor adapter bridge.
  official-campaign       Plan or run gated 1/10/100/1000/10000-trial official Harbor campaigns (dry-run by default).
  tui-corpus              Resume a corpus through an explicit external worker command.
  official-run            Execute an official benchmark runner manifest and optionally import evidence.
  official-resume         Resume a matching Harbor job, refresh imported evidence/feedback, and preserve receipt lineage.
  official-import         Import official benchmark results.json/run_metadata.json as Omega evidence and optional failure feedback.
  official-gate           Convert official evidence into an EvalSuiteResult release gate.
  bridge-verify           Verify an Omega bridge/code-worker proof artifact without running the benchmark.
  harbor-repair-proof     Build/gate a failed Harbor trial repair proof before broad runs.
  self-improvement-import Import generation-run self-improvement benchmark evidence.
  self-improvement-gate   Gate self-improvement evidence by metric and anti-leak checks.
  sia-plan                Print a SIA reference command plan and artifact contract.
  sia-inspect             Inspect a SIA task directory public/private boundary.
  sia-import              Import SIA run generations into Omega evidence.
  sia-gate                Convert SIA evidence into an EvalSuiteResult gate.
  tau-plan                Print a tau-bench repeated-trial command plan (tau2's baseline agent; --agent omega runs Omega).
  tau-import              Import tau-bench results/submission metrics into Omega evidence.
  tau-gate                Convert tau-bench evidence into an EvalSuiteResult gate.
  submission-package      Build a redacted benchmark proof package plan for review/submission.
  submission-transport    Plan leaderboard repository branch, commit, and PR handoff commands.
  submission-transport-execute
                         Produce or execute a guarded transport receipt from a transport plan.
  submission-remote       Plan a credentialed remote PR upload from a materialized package.
  submission-remote-execute
                         Produce or execute a guarded remote submission receipt.
  policy-presets          List named benchmark run/gate policy presets.
  policy-preset           Inspect one benchmark policy preset.
  dashboard               Summarize official evidence, gates, repairs, checkpoints, and snapshots.
  attempt-feedback        Recommend Omega pass@k attempt profiles from official failures, repair, and patch evidence.
  score-loop              Plan the next Terminal-Bench score-climbing run from official evidence and feedback.
  top5-priority-plan      Rank the next no-UI Terminal-Bench module from score-loop evidence.
  top5-priority-run-next  Dry-run or execute the top-5 priority plan's selected next command.
  score-ladder-plan       Select the next earned Terminal-Bench top-5 ladder rung from score-loop evidence.
  score-ladder-run-chain  Dry-run or execute the selected score-ladder rung command chain.
  score-ladder-cycle-run  Run one score-ladder rung and write the next ladder plan as a repeatable score-climbing receipt.
  score-loop-next         Print the controller-selected next command from a score-loop artifact.
  score-loop-run-next     Dry-run or execute the controller-selected score-loop command.
  score-loop-run-chain    Dry-run or execute the controller-selected score-loop command chain.
  score-loop-repair-chain Dry-run or execute the full repair dispatch/worker/eval/learning lane.
  score-loop-repair-cycle-run
                         Validate a repair-chain receipt, then run the post-repair feedback and official rerun chain.
  score-loop-repair-cycle-compare
                         Compare pre/post repair score-loop plans and route the next score-climbing action.
  score-loop-cycle        Plan one run-chain plus the next score-loop re-entry command.
  score-loop-cycle-run    Run a cycle chain and optionally produce the next score-loop plan as one receipt.
  score-loop-dispatch     Convert score-loop repairQueue items into delegated-work dispatch items.
  schedule-plan           Build a due-state plan for scheduled official benchmark evidence.
  schedule-preflight      Check scheduled benchmark execution readiness without running tasks.
  schedule-run            Evaluate one scheduled benchmark cycle and optionally execute it.
  schedule-runs           List durable scheduled benchmark run records and optional next-action handoffs.
  docker-plan <taskDir>   Print Docker/Compose command plans without executing them.
  validate <taskDir>      Run run-tests.sh in a local or Docker sandbox.
  run <taskDir>           Run an Omega terminal agent against a task.
  repair <taskDir>        Execute the typed repair loop phase by phase.
  repair-list             List persisted repair attempts.
  repair-checkpoints      List persisted interruption-safe repair checkpoints.
  repair-checkpoint-get   Inspect a persisted repair checkpoint.
  repair-snapshots        List benchmark-private workspace snapshot manifests.
  repair-snapshot-get     Inspect a workspace snapshot manifest.
  repair-get <runId>      Inspect a persisted repair attempt.
  repair-report           Summarize repair failure taxonomy and learning signals.
  repair-regression       Export a repair attempt as a benchmark-private EvalSuite regression artifact.
  docker-smoke            Prove Docker/Compose benchmark sandbox execution with a temporary task.
  smoke                   Create and solve a temporary smoke task.

Common options:
  --json                  Print machine-readable output.
  --sandbox local|docker  Choose task sandbox. Default: local.
  --keep-sandbox          Keep Docker container after validate/run.
  --docker-build          Build task Dockerfile before starting container.
  --docker-image <image>  Use an existing Docker image.
  --compose               Use task docker-compose.yaml even when an image is supplied.
  --compose-sidecar       For docker-smoke, generate a multi-service Compose task and validate a sidecar dependency.
  --compose-dependency-service <svc>
                          Start this Compose dependency before the worker container. Repeatable.
  --compose-wait-dependencies
                          Wait for dependency services to be running or healthy before the worker starts.
  --compose-wait-timeout-sec <n>
                          Timeout for --compose-wait-dependencies.
  --compose-file <path>   Use an explicit Docker Compose file for Docker sandbox mode.
  --compose-project-directory <path>
                          Resolve Compose relative paths from this directory. Default: task root.
  --compose-service <svc>
                          Execute inside a specific Compose service.
  --compose-project <id>  Use a specific Compose project name.
  --container-workdir <p>
                          Container workdir mounted/used for task execution. Default: /app.
  --network none|egress|full
                          Docker network mode. Default: none.
  --max-repair-iterations <n>
                          Override repair-loop iteration budget for plan output.
  --safe-integrity        Use anti-leak guarded local repair plus pristine harness grading.
  --repair-store <path>   Persist/list repair attempts for resume and branching.
  --checkpoint-store <path>
                          Persist phase checkpoints during repair loops.
  --snapshot-store <path>
                          Persist benchmark-private workspace snapshot manifests for checkpoints.
  --resume-from <runId>   Resume repair from a persisted attempt in --repair-store.
  --resume-checkpoint <id>
                          Resume repair from the resumable steps in a checkpoint.
  --branch-id <id>        Assign or continue a repair branch id.
  --repair-run-id <id>    Set an explicit persisted repair run id.
  --failure-category <id>
                          Filter repair records by failure category.
  --out <path>            Write generated regression or report artifacts.
  --official-evidence <path>
                          Repeatable benchmark evidence input for dashboard or attempt-feedback.
  --official-feedback <path>
                          Repeatable official failure-feedback input for attempt-feedback.
  --gate-result <path>    Repeatable benchmark gate or EvalSuiteResult input for dashboard.
  --harbor-repair-proof <path>
                          Repeatable Harbor repair-proof input for dashboard readiness.
  --evidence <path>       Redacted official evidence input for submission-package.
  --metadata-out <path>   Write generated submission metadata.yaml.
  --config-out <path>     Write generated submission config.json.
  --materialization-out <path>
                          Write submission materialization JSON when --materialize is set.
  --agent-url <url>       Public agent URL for submission metadata.
  --agent-name <name>     Agent display name for submission metadata.
  --agent-org <name>      Agent organization display name for submission metadata.
  --model-name <name>     Repeatable model name for submission metadata.
  --model-provider <name>
                          Repeatable model provider for submission metadata.
  --target-root <path>    Submission package root. Default: submissions/terminal-bench/2.0.
  --materialize          Write the submission package tree under --destination-root.
  --destination-root <p>
                          Root directory for --materialize. Default: current directory.
  --materialize-root <p>
                          Alias for --destination-root.
  --public-required-only
                          Materialize only metadata, config, and trial result refs.
  --overwrite            Allow --materialize to overwrite existing files.
  --allow-blocked-package
                          Allow materializing a blocked package for local inspection.
  --package <path>        Submission package JSON for submission-transport.
  --materialization <p>   Submission materialization JSON for submission-transport.
  --repo-url <url>        Leaderboard repository URL for submission-transport.
  --repo-path <path>      Local leaderboard repository path for submission-transport.
  --branch-name <name>    Submission branch name for submission-transport.
  --base-branch <name>    Leaderboard base branch. Default: main.
  --commit-message <msg>  Commit message for submission-transport.
  --allow-review-required-package
                          Plan transport even when only warning findings remain.
  --plan <path>           Submission transport plan JSON for submission-transport-execute.
  --command <id>          Repeatable command id to execute from a transport plan.
  --allow-review-required-plan
                          Execute a review-required transport plan after operator review.
  --allow-push            Allow submission-transport-execute to run the push command.
  --repository-id <id>    Remote dataset repository id for submission-remote.
  --local-path <path>     Override local upload folder for submission-remote.
  --path-in-repo <path>   Override remote repository path for submission-remote.
  --token-env <name>      Credential environment variable for submission-remote. Default: HF_TOKEN.
  --allow-repository-id <id>
                          Repeatable reviewed remote repository id allow-list entry.
  --allow-remote          Allow submission-remote-execute to run remote upload commands.
  --continue-on-failure   Continue selected transport commands after a command failure.
  --omega-agent           Use Omega's Terminal-Bench Harbor adapter bridge for official-plan (checkout-only; requires source build).
  --omega-agent-dir <p>   Directory containing omega_tb_agent.py. Default: examples/terminal-bench.
  --omega-base-url <url>  Non-secret OpenAI-compatible gateway base URL passed to the Omega bridge.
  --omega-api-key-env <name>
                          Credential env var reference for the Omega bridge. Default bridge value: OPENAI_API_KEY.
  --omega-code-worker-out <path>
                          Optional code-worker sidecar artifact path for the native bridge.
  --omega-code-worker-trace-out <path>
                          Optional code-worker trace sidecar path for the native bridge.
  --omega-code-worker-attempt-timeout-ms <n>
                          Optional native code-worker attempt timeout in milliseconds.
  --omega-delegated-work-store <path>
                          Optional delegated-work sidecar ledger path for the native bridge.
  --omega-mailbox-store <path>
                          Optional mailbox sidecar ledger path for the native bridge.
  --omega-max-turns <n>   Optional bridge code-worker turn budget.
  --omega-bridge-timeout-sec <n>
                          Optional host bridge timeout.
  --omega-verification-retry-count <n>
                          Optional controller retries after first attempt.
  --omega-verification-retry-max-turns <n>
                          Optional per controller retry turn budget.
  --bridge-result <path>  Bridge result JSON for bridge-verify.
  --code-worker-run <path>
                          Code-worker run JSON carrying terminal.exec proof for bridge-verify.
  --content-file <path>   Raw assistant content file carrying OMEGA_TB_VERIFICATION for bridge-verify.
  --omega-attempt-strategy <id>
                          Repeatable Omega pass@k attempt profile id for --omega-agent.
  --omega-attempt-feedback <path>
                          Feedback JSON used to set Omega attempt profiles for --omega-agent.
  --delegated-work-store <path>
                          Delegated-work artifact ledger used by attempt-feedback patch evidence.
  --runner-env KEY=VALUE  Non-secret host env stored in the official-run manifest and applied to the runner process.
  --runner-env-file <p>   Load runner credential values for benchmark execution using an environment-file reference.
  --omega-codex-oauth     Inject account-bound Omega Connect OAuth only for official-campaign run --execute.
  --schedule-id <id>      Scheduled benchmark identity for schedule-plan.
  --cadence <id>          manual|interval|hourly|daily|weekly|release for schedule-plan.
  --interval-ms <n>       Custom positive interval for schedule-plan.
  --last-run-at <iso>     Last completed scheduled run timestamp.
  --now <iso>             Deterministic schedule-plan generation time.
  --force                 Mark schedule-plan due regardless of cadence.
  --allow-not-due         Let schedule-preflight warn instead of block when a schedule is not due.
  --harness-provenance-verified
                          Record reviewed runner package/source digest verification for schedule-preflight.
  --dataset-revision-verified
                          Record reviewed dataset revision or digest verification for schedule-preflight.
  --allow-existing-output-dir
                          Let schedule-preflight warn instead of block when prior output artifacts exist.
  --output-dir <path>     Base directory for scheduled benchmark run artifacts.
  --record                Persist schedule-plan due/skipped decision to a scheduled-run store.
  --record-status <id>    Override recorded schedule-plan status.
  --schedule-run-store <path>
                          Persist/list scheduled benchmark run records.
  --execute               Execute a due schedule-run through its official manifest.
  --gate                  Import official schedule-run evidence and write the preset gate result.
  --dashboard             Import schedule-run evidence and write a readiness dashboard.
  --score-loop            After importing scheduled evidence, write failure feedback, attempt feedback, and the next score-loop plan.
  --failure-feedback-out <path>
                          Write scheduled-run official failure feedback to an explicit path.
  --attempt-feedback-out <path>
                          Write scheduled-run attempt feedback to an explicit path.
  --score-loop-out <path>
                          Write scheduled-run score-loop plan to an explicit path.
  --score-loop-preset <id>
                          Target preset for the scheduled-run score-loop plan.
  --score-loop-metric <id>
                          Target metric for the scheduled-run score-loop plan.
  --score-loop-dispatch-out <path>
                          Write the scheduled score-loop dispatch handoff to an explicit path.
  --score-loop-run-chain-receipt-out <path>
                          Write the scheduled score-loop run-chain receipt to an explicit path.
  --score-loop-cycle-out <path>
                          Write the scheduled score-loop cycle handoff to an explicit path.
  --score-loop-cycle-run-receipt-out <path>
                          Write the scheduled score-loop cycle-run receipt to an explicit path.
  --next-score-loop-out <path>
                          Write the scheduled score-loop re-entry plan to an explicit path.
  --write-plan            Write schedule-plan JSON to the generated run directory.
  --manifest-out <path>   Write schedule-plan manifest to an explicit path.
  --write-manifest        Write schedule-plan manifest to the generated run directory.
  --include-task-input    Include exact task input in repair-regression output after review.
  --task-dir <path>       Task directory used to reconstruct reviewed benchmark input.
  --reviewed-by <id>      Reviewer recorded when exact task input is included.
  --runner tb|harbor      Official runner command surface. Presets use harbor for Terminal-Bench 2.0.
  --runner-launcher direct|uvx
                          Launch current official runner directly or through uvx.
  --uvx                   Alias for --runner-launcher uvx.
  --harbor <path>         Current runner executable for official-plan or schedule-plan.
  --harbor-package <pkg>  Package name used with --runner-launcher uvx. Default: harbor.
  --tb <path>             Legacy runner executable for official-plan or schedule-plan.
  --dataset <dataset>     Official dataset argument. Current example: terminal-bench@2.0.
  --jobs-dir <path>       Alias for --output-path with the current runner.
  --job-name <name>       Current runner job name. Defaults to --run-id.
  --upload                Upload current-runner results when supported.
  --upload-public         Mark uploaded current-runner results public when supported.
  --share-org <org>       Repeatable current-runner upload sharing org.
  --share-user <user>     Repeatable current-runner upload sharing user.
  --preset <id>           Apply a named Terminal-Bench policy preset to official-plan, official-gate, or schedule-plan.
  --agent <name>          Official runner agent name for official-plan or schedule-plan.
  --agent-import-path <p>
                          Custom official runner agent import path.
  --agent-env k=v         Repeatable current-runner agent environment binding.
  --mcp-config <path>     Repeatable current-runner tool server config.
  --skill <path>          Repeatable current-runner skill path.
  --n-concurrent <n>      Official runner concurrency for official-plan.
  --task-id <id>          Repeatable official task filter for public subset runs.
  --extra-arg <arg>       Repeatable escape hatch appended to official command.
  --manifest <path>       Read an official-plan manifest for official-run/import.
  --run-dir <path>        Official output run directory containing results.json.
  --job-path <path>       Harbor job directory for official-resume (alias: --run-dir).
  --previous-receipt <p>  Prior official-run receipt used as official-resume lineage.
  --dry-run               Print/write the official command without executing it.
  --import                Import official results after official-run succeeds.
  --evidence-out <path>   Write imported official evidence after official-run.
  --min-accuracy <n>      Minimum official-gate accuracy. Default: 1.
  --min-resolved-trials <n>
                          Minimum official-gate resolved trials.
  --max-unresolved-trials <n>
                          Maximum official-gate unresolved trials.
  --require-leaderboard-compatible
                          Fail official-gate unless imported evidence is leaderboard-compatible.
  --require-dataset-pinned
                          Fail official-gate unless evidence has a dataset version.
  --require-bridge-executed-command
                          Fail official-gate unless every bridge proof matches an executed terminal command.
  --allowed-run-kind <id>
                          Repeatable allowed run kind for official-gate.
  --max-failure-mode mode=n
                          Repeatable failure-mode cap for official-gate.
  --max-integrity-violations <n>
                          Maximum official-result bridge integrity violations. Default: 0.
  --receipt-out <path>    Write official-run execution receipt for successful or failed runner attempts.
  --feedback-out <path>   Write official failure feedback during official-run import or official-import.
  --metric-direction metric:higher|lower
                          Repeatable self-improvement metric direction for import.
  --max-generations <n>   Maximum imported self-improvement generations.
  --backend <name>        Self-improvement run backend label.
  --hardware <name>       Self-improvement run hardware label.
  --metric <name>         Metric used by self-improvement-gate.
  --min-score <n>         Minimum allowed self-improvement gate score.
  --max-score <n>         Maximum allowed self-improvement gate score.
  --require-private-boundary
                          Fail self-improvement-gate unless private boundary evidence is present.
  --require-no-leak       Fail self-improvement-gate unless no-leak evidence is present.
  --min-pass-at-k k:n     Repeatable tau-gate pass^k threshold, e.g. --min-pass-at-k 4:0.5.
  --require-core-domains  Fail tau-gate unless retail, airline, and telecom evidence are present.
  --max-infrastructure-errors <n>
                          Maximum tau-gate infrastructure-error simulations. Default: 0.

Run options:
  --env-file <path>       Load serve credential env vars without printing secret values.
  --provider echo|chat-completions
  --provider-id <id>      Agent-facing provider id. Default: omega-gateway.
  --base-url <url>        chat-completions-compatible /chat/completions base URL.
  --model <name>          Provider model name.
  --api-key-env <name>    Env var containing provider key. Default: OMEGA_MODEL_API_KEY.
  --speech-provider audio-compatible|none
                          Enable runtime speech for realtime media-frame routes.
  --speech-provider-id <id>
                          Runtime speech provider id. Default: omega-speech.
  --speech-base-url <url> audio-compatible /audio API base URL. Env: OMEGA_SPEECH_BASE_URL.
  --speech-api-key-env <name>
                          Env var containing speech key. Default: OMEGA_SPEECH_API_KEY.
  --speech-transcribe-model <name>
                          Speech-to-text model. Env: OMEGA_SPEECH_TRANSCRIBE_MODEL.
  --speech-model <name>   Text-to-speech model. Env: OMEGA_SPEECH_MODEL.
  --speech-voice <name>   Text-to-speech voice. Env: OMEGA_SPEECH_VOICE.
  --speech-min-chunk-bytes <n>
                          Join raw PCM audio chunks into blocks of at least n bytes per transcription.
  --speech-utterance auto|on|off
                          Transcribe live audio once per utterance. Default auto: on when the PCM rate is known
                          (audio/pcm;rate=N or --speech-pcm-sample-rate).
  --speech-pcm-sample-rate <hz>
                          Sample rate of bare audio/pcm live audio.
  --speech-pcm-channels <n>
                          Channels of that PCM audio. Default: 1.
  --speech-min-silence-ms <ms>
                          Pause that ends an utterance. Default: 480.
  --speech-max-utterance-ms <ms>
                          Longest utterance sent in one request. Default: 30000.
  --max-turns <n>         Runtime turn budget. Default: 12.
  --validate              Run task tests after the agent stops.
`);
}

// GATE-CT-004 — the entrypoint check and `main()` invocation moved to `index.ts`, which is now the
// bin. `import.meta.url` here is cli-main.js, which is never argv[1], so the check has to live where
// the process actually starts.

/**
 * What {@link runMain} runs with standard error masked: {@link main}, with the output of a help request folded to the help line limit.
 *
 * The complete reference keeps each command on one line, because `omega <command> --help`, the docs
 * generators and the coverage tests all slice it line by line; some of those lines run past 3,000
 * characters. Folding happens here, on the way to the terminal, so every help page a person reads keeps
 * every option and no line a terminal cannot show. A programmatic `main()` call gets the text unfolded.
 */
async function runMainUnmasked(args: string[]): Promise<void> {
  const own = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
  const command = own[0];
  const help =
    command === "profiles"
      ? profilesHelpRequested(args.slice(1))
      : command === "help" || command === "--help" || command === "-h" || requestsHelp(own);
  if (!help) {
    return await withCliTelemetry(args, async () => {
      try {
        return await main(args);
      } catch (error) {
        if (command === "workflow" || command === "init") {
          process.exitCode = await workflowFailureExitCode(error);
          return;
        }
        // A provider name no command knows is a usage error: its message on standard error, exit code 2.
        const { isUnknownProviderNameError } = await import("./provider-name-refusal.js");
        if (isOmegaCliUsageError(error) || isUnknownProviderNameError(error)) {
          process.stderr.write(`${maskBinError(error, error.message)}\n`); // reads the connect store only now; stream first
          process.exitCode = 2;
          return;
        }
        // A run whose model call got no HTTP reply: the host, the network code, what to check and the troubleshooting
        // page instead of fetch's bare "fetch failed" (with a proxy variable set, the proxy is named as a possible cause).
        // `--debug` prints the full error instead, masked as every printed error is. Any other error is printed as it was.
        if (command === "run") {
          const {
            DEBUG_POINTER,
            modelErrorDebugView,
            modelKeyRefusalSentence,
            modelNetworkErrorSentence,
            modelProxyHint,
          } = await import("./model-network-error.js");
          // One plain line for each: a host not reached, or a key the vendor refused (the vendor's JSON waits behind --debug).
          const networkSentence = modelNetworkErrorSentence(error);
          const refusal =
            networkSentence === undefined
              ? modelKeyRefusalSentence(error, valueAfter(args, "--backend"))
              : undefined;
          // A refused key also names the check that asks the vendor about it.
          const checkIt =
            refusal === undefined
              ? undefined
              : (await import("./run-key-lines.js")).providerCheckSentence(
                  valueAfter(args, "--backend"),
                  valueAfter(args, "--model"),
                  process.env,
                );
          const sentence =
            networkSentence ??
            (refusal === undefined
              ? undefined
              : checkIt === undefined
                ? refusal
                : `${refusal} ${checkIt}`);
          const vertex =
            sentence === undefined
              ? (await import("./vertex-auth-refusal.js")).vertexAuthRefusalOutput(
                  error,
                  process.env,
                  own.includes("--json"),
                )
              : undefined; // a Vertex 400 or 401 about the token
          if (vertex !== undefined && !own.includes("--debug")) {
            if (vertex.stdout !== undefined)
              process.stdout.write(`${maskBinError(error, vertex.stdout)}\n`);
            process.stderr.write(`${maskBinError(error, vertex.stderr)}\n`);
            process.exitCode = vertex.exitCode;
            return;
          }
          if (own.includes("--debug")) {
            const plain =
              sentence ??
              vertex?.stderr ??
              (error instanceof Error ? error.message : String(error));
            process.stderr.write(
              `${maskBinError(error, modelErrorDebugView(error, plain, process.env, valueAfter(args, "--backend")))}\n`,
            );
            process.exitCode = 1;
            return;
          }
          if (sentence !== undefined) {
            process.stderr.write(`${maskBinError(error, sentence)} ${DEBUG_POINTER}\n`);
            process.exitCode = 1;
            return;
          }
          const hint = modelProxyHint(error);
          if (hint !== undefined) process.stderr.write(`${hint}\n`);
        }
        // `main()` ends its dispatch with `throw new Error(\`Unknown command: ...\`)` (the command readers key on that
        // line, so it stays as it is). On the way to the terminal the message gains the nearest public command.
        const { unknownCommandHint } = await import("./help-public.js");
        const message = error instanceof Error ? error.message : "";
        const hint = /^Unknown command: /u.test(message)
          ? unknownCommandHint(message.slice("Unknown command: ".length))
          : "";
        throw maskedCliError(hint === "" ? error : new Error(`${message}. ${hint}`));
      }
    });
  }
  const { wrapHelpText } = await import("./help-public.js");
  const { familyHelpFilter, referenceHelpFilter, subcommandHelpFilter } = await import(
    "./help-family-filter.js"
  );
  // Each help page goes through its family's filter, which would drop an option whose input nothing listed writes (none
  // does now: help-option-sources-data.ts). `--internal` is an alias of `--all`; on any other page it changes nothing.
  const shown = own.filter((word) => word !== "--internal"); // an alias of --all, not a switch
  const publicOnly =
    command === undefined
      ? undefined
      : command === "help" || command === "--help" || command === "-h"
        ? referenceHelpFilter()
        : shown.length === 2 && requestsHelp(shown.slice(1))
          ? familyHelpFilter(command)
          : shown[1] !== undefined && requestsHelp(shown.slice(2))
            ? subcommandHelpFilter(command, shown[1])
            : undefined;
  const write = process.stdout.write.bind(process.stdout);
  const folded = (chunk: string | Uint8Array, ...rest: unknown[]): boolean =>
    (write as (chunk: string | Uint8Array, ...rest: unknown[]) => boolean)(
      typeof chunk === "string"
        ? wrapHelpText(publicOnly === undefined ? chunk : publicOnly(chunk))
        : chunk,
      ...rest,
    );
  process.stdout.write = folded as typeof process.stdout.write;
  try {
    await main(args).catch(async (error: unknown) => {
      if (command === "workflow" || command === "init") {
        process.exitCode = await workflowFailureExitCode(error);
        return;
      }
      throw maskedCliError(error);
    });
  } finally {
    process.stdout.write = write;
  }
}

// For the bin (index.ts), which keeps its own static imports to Node builtins and so reaches @omega/core through here.
export { hardenOmegaEntryPoint } from "@omega/core";

// The usage error (exit 2) and `omega worker --max-turns` (audit L13-F01, L01-F5). Imported last
// (imports are hoisted) so the lines above keep the numbers the docs cite.
import {
  DEFAULT_CLI_RUN_MAX_TURNS,
  isOmegaCliUsageError,
  maxTurnsArg,
  turnLimitHint,
} from "./cli-strict-flags.js";
import { profilesCommand, profilesHelpRequested } from "./profiles-command.js";

// What the bin prints for a failed command passes through core's free-text secret redactor, so
// a refusal that quotes what was typed (`Unknown memory command: <word>`, `--max-turns expects a positive integer, got
// "<value>"`) never prints a key typed in the wrong place. Masking happens here, on the way out, so the messages in the
// source, which readers and docs pin, are unchanged. Imported and defined last so the line numbers above are unchanged.
// The redactor also masks known credential values: env values, and keys saved in the connect store (maskPrintedError, 1524).
import {
  environmentVariableNameForMessage,
  maskCaughtErrorText,
  maskEchoedField,
  maskEchoedSpan,
  maskEchoedValue,
  maskPrintedError,
  printedErrorSecrets,
  redactWithKnownValues,
} from "./environment-variable-name.js";

/** `error` as {@link runMain} passes it to the bin: the same error when its message holds no secret shape, else a new one with them masked. */
function maskedCliError(error: unknown): unknown {
  if (typeof error === "string") return maskBinError(error, error);
  if (!(error instanceof Error)) return error;
  const message = maskBinError(error, error.message);
  return message === error.message ? error : new Error(message);
}

/** The bin's entry point: {@link runMainUnmasked} inside {@link withSecretsMaskedOnStderr}. */
export async function runMain(args = process.argv.slice(2)): Promise<void> {
  registerStoredSecretValuesForProviders();
  await withSecretsMaskedOnStderr(() =>
    withTypedEchoMaskedOnOutput(args, () => runMainUnmasked(args)),
  );
}

/**
 * Runs `run` with every string written through `process.stderr.write` passed through core's free-text secret redactor
 * (`redactSecretsInText`, with this process's credential-named environment values as exact values: redactWithKnownValues),
 * so a refusal, warning or notice that quotes what was typed has those values and the secret shapes that redactor
 * recognises masked, whichever command wrote it. It reads no file. Masking happens on the way out, so the messages in the
 * source, which readers and docs pin, are unchanged. The write's other arguments and its return value pass through.
 * Declared residuals: a Buffer or Uint8Array chunk passes unchanged (such as a child's stderr piped in); a key split
 * across two writes is not recognised; a child process writing to an inherited descriptor bypasses
 * `process.stderr.write`; a write made after `run` settles (an exit handler or an unref'd timer still flushing) stays
 * masked under the bin (runMainUntilExit), else gets the restored writer; a key held only in the connect store is masked here by shape alone (the
 * store is read only by echoes and the bin's error mask, maskPrintedError). The original write is restored on every exit but the bin's.
 */
export async function withSecretsMaskedOnStderr<T>(run: () => Promise<T>): Promise<T> {
  const write = process.stderr.write;
  if (outputMaskedUntilExit) originalStderrWrite ??= write;
  stderrBeforeSecretMask = write;
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]): boolean =>
    (write as (chunk: unknown, ...rest: unknown[]) => boolean).call(
      process.stderr,
      typeof chunk === "string" ? redactWithKnownValues(chunk) : chunk,
      ...rest,
    )) as typeof process.stderr.write;
  try {
    return await run();
  } finally {
    if (!outputMaskedUntilExit) {
      process.stderr.write = write;
      stderrBeforeSecretMask = undefined;
    }
  }
}

/**
 * Text of 16 or more characters from the command line, as an echo of it would print it:
 * each argument whole, and each run of it between `=`, path separators, `.`, `:`, `,`, whitespace and URL delimiters, in
 * every spelling output can show ({@link outputSpellingsOf}). A key saved in the connect store that a user typed where a path,
 * id or name belongs is one of these, or is inside one.
 */
export function typedEchoSegments(args: readonly string[]): string[] {
  const segments = new Set<string>();
  for (const arg of args) {
    for (const part of [
      arg,
      ...regExpMatchAll(arg, /[^=/\\.:,;@?&#\s]+/gu).map((match) => match[0]),
    ]) {
      if (part.length < 16) continue;
      for (const spelling of spelledForms(part)) segments.add(spelling); // encodings only: a normalized form of a long argument is never a short trigger (review R32S14-*-ARGV-*)
    }
  }
  return [...segments];
}

/**
 * Runs `run` with standard output and standard error masked as streams.
 *
 * Each stream has an {@link OutputMaskStream}, fed every write as bytes, so a
 * string in any encoding, a Buffer, UTF-8 split across Buffers and bytes that are not UTF-8 are all masked alike:
 * - every credential-named environment value (8+ characters, passphrase-named ones included) is masked from the first
 *   byte, in every spelling output can show (raw, JSON-escaped up to three times, percent-encoded with upper-, lower-
 *   or mixed-case hex: outputSpellingsOf and the masker's `%XX` fold); no file is read for these;
 * - read scope: the connect store is read, once for both
 *   streams, the first time either stream shows a 16+ character run of the command line ({@link typedEchoSegments}) or
 *   a candidate run (16+ characters of `A-Z a-z 0-9 + / = _ -` holding a letter and a digit), or at true termination
 *   when a stream ends holding text that could start a saved key (one bounded read; an ordinary word
 *   is then written unchanged); output that does none of these, or ends with nothing held, reads nothing. The read is local and bounded
 *   (readStoredSecretValues: one stat, one read of a regular file of at most 1 MiB, no keychain, prompt, network or
 *   child process). After it, every write stats the store again, and a store written or replaced since (by this
 *   process or another) is read again before the text is masked;
 * - with no store, or no keys in it, no saved key is masked (environment values still are). A store that is there but
 *   cannot be read fails closed (a saved value longer than OUTPUT_MASK_MAX_PATTERN is masked as segments): every
 *   candidate run is shown as [redacted], and one line on standard error per run says so, with a fixed reason;
 * - masking runs over the ordered bytes, so a spelling, a command-line run or a candidate run split across writes is
 *   caught whatever the delay between them: a tail that could still become one is held until the next write shows
 *   what it is, or until `run` settles or the process exits, when a tail that starts a protected spelling is written
 *   as [redacted], never as it is.
 * Exact values only, [redacted]: no shape rule runs, so other output and JSON stay as they were. Masked text that is
 * UTF-8 is written as a string (so the bin's standard-error masking still applies); other bytes as a Buffer. A write's
 * callback goes to the underlying write of what it produced, or runs on the next tick when all of it is held; its
 * return value is the writer's (true when nothing was written). If masking fails, [redacted] is written instead (never
 * the raw text). A refusal thrown out of the command (the memory "nothing was read" refusals) is printed by the
 * bin after `run` settles, outside this wrapper, so it reads nothing here. The two benchmark runners' children are
 * piped through the same masking (masked-child-output.ts).
 * Declared, contained residuals: a saved value with no candidate run in it (all letters, or containing spaces) that was
 * not typed is masked only once the store has been read for another reason (it is then masked exactly everywhere
 * after); held text on one stream can be written after a later write on the other; a prompt is shown up to its last
 * word when that word could start a key (the word follows with the next write); text passed to `stream.end(chunk)` (no
 * CLI source calls it on these streams); children on inherited descriptors that are not credential-capable (the hub's
 * attached run of the user's own code, $EDITOR, the personal supervisor's omega child, launchctl/systemctl).
 */
export async function withTypedEchoMaskedOnOutput<T>(
  args: readonly string[],
  run: () => Promise<T>,
): Promise<T> {
  const always = byteSpellings(spellingsOf(environmentSecretValues(process.env, true)));
  const triggers = byteSpellings(typedEchoSegments(args));
  // One read for both streams; read again when this process wrote the store or its identity changed (one stat).
  let stored:
    | {
        readonly version: string;
        readonly spellings: readonly string[];
        readonly unreadable: boolean;
      }
    | undefined;
  const outerRead = sharedStoreState()[0]; // a nested boundary shares the outer read
  const version = (): string => `${connectStoreWriteCount()}|${connectStoreIdentity()}`;
  const read = (): NonNullable<typeof stored> => {
    const now = version();
    if (outerRead !== undefined) {
      const outer = outerRead();
      stored = { version: now, spellings: outer.spellings, unreadable: outer.unreadable };
      return stored;
    }
    if (stored === undefined || stored.version !== now) {
      const found = readStoredSecretValues();
      const spellings = byteSpellings(spellingsOf(found.values));
      // fw107b r21 (fi-security (a)): a saved value longer than OUTPUT_MASK_MAX_PATTERN is masked as segments, not refused.
      stored = { version: now, spellings, unreadable: found.unreadable };
      if (stored.unreadable)
        noteMaskingFailedClosed(found.reason ?? "too many or too long saved values");
    }
    return stored;
  };
  const sources = {
    always,
    triggers,
    candidateRuns: true,
    gated: (): readonly string[] => read().spellings,
    gatedFailClosed: (): boolean => read().unreadable,
    // Once either stream has read the store, the other takes its keys up before writing more (review SEC-01).
    gatedLoaded: (): boolean => stored !== undefined || peekSharedStore() !== undefined,
    // Checked on every write after the read (one stat), so a store written or replaced since is read again.
    gatedVersion: version,
    placeholder: REDACTED_PLACEHOLDER,
  };
  const priorNotice = failedClosedNotice;
  const outerActive = sharedStoreState()[0] !== undefined && failedClosedNotice !== undefined;
  if (!outerActive)
    failedClosedNotice = (stderrBeforeSecretMask ?? process.stderr.write).bind(process.stderr) as (
      text: string,
    ) => boolean; // a nested boundary keeps the outermost raw notice writer (review R32S6-OPS-NESTED-BOUNDARY-LEAVES-NOTICES-ROUTED-THROUGH-OUTER-MASKER)
  if (!outerActive) maskingFailedClosedNoted = false;
  const priorListeners = [
    onOutputMaskFailure(noteMaskingFailure),
    onStoreUnreadable(noteMaskingFailedClosed),
  ] as const;
  const priorShared = sharedStoreState();
  if (priorShared[0] === undefined)
    setSharedStoreReader(read, (refresh = true) =>
      stored === undefined ? undefined : refresh ? read() : stored,
    ); // refresh false: the loaded set as it is, no read (review R32S8-*-SHAPE-POSTPASS-*)
  const stdoutJson = promisesJsonOutput(args) || stdoutJsonActive;
  const priorStdoutJson = stdoutJsonActive;
  stdoutJsonActive = stdoutJson;
  const restores = [process.stdout, process.stderr].map((stream) =>
    maskStream(
      stream,
      new OutputMaskStream(
        stream === process.stdout
          ? { ...sources, jsonMode: stdoutJson, jsonFragment: priorStdoutJson }
          : sources,
      ),
    ),
  ); // a nested boundary keeps the strongest active stdout JSON contract (review R32S11-OPS-NESTED-TEXT-BOUNDARY-BYPASSES-OUTER-JSON-CONTRACT)
  try {
    return await run();
  } finally {
    for (const restore of restores.reverse()) restore(outputMaskedUntilExit);
    if (!outputMaskedUntilExit) {
      stdoutJsonActive = priorStdoutJson;
      restoreSharedStoreState(priorShared);
      onOutputMaskFailure(priorListeners[0]);
      onStoreUnreadable(priorListeners[1]);
      failedClosedNotice = priorNotice;
    } // a retained (keep-until-exit) JSON writer keeps its contract (review R32S13-OPS-RETAINED-JSON-WRITER-LOSES-ACTIVE-CONTRACT)
  }
}

/** Replaces `stream.write` with one that passes every write's bytes through `mask`; returns a function that ends and restores it. */
function maskStream(stream: NodeJS.WriteStream, mask: OutputMaskStream): (keep?: boolean) => void {
  const write = stream.write as (chunk: unknown, ...rest: unknown[]) => boolean;
  /** The start of a multi-byte character whose remaining bytes have not been written yet (at most 3 bytes). */
  let carried: Buffer = Buffer.alloc(0);
  const emit = (bytes: string, callback?: (error?: Error | null) => void): boolean => {
    if (bytes === "") {
      if (callback !== undefined) process.nextTick(callback);
      return true;
    }
    return write.call(stream, textOrBytes(bytes), callback);
  };
  const masked = (bytes: string): string => {
    try {
      return mask.push(bytes);
    } catch {
      noteMaskingFailure("masking-error");
      return REDACTED_PLACEHOLDER;
    }
  };
  let ended = false;
  const end = (): void => {
    if (ended) return;
    ended = true;
    let rest: string;
    // An unfinished character at the very end goes through the masker too (its bytes can start a spelling: review
    // SEC-07/OPS-05), then the end: written as it is when it starts nothing, as the placeholder when it does.
    const last = carried.toString("latin1");
    carried = Buffer.alloc(0);
    try {
      rest = (last === "" ? "" : mask.push(last)) + mask.flush();
    } catch {
      noteMaskingFailure("masking-error");
      rest = REDACTED_PLACEHOLDER;
    }
    if (rest !== "") write.call(stream, textOrBytes(rest));
  };
  const onExit = (): void => {
    end();
    if (mask.failure !== undefined || maskingFailedThisRun()) exitNonzeroAfterMaskFailure();
  };
  process.once("exit", onExit);
  stream.write = ((
    chunk: unknown,
    encodingOrCallback?: unknown,
    maybeCallback?: unknown,
  ): boolean => {
    const callback = (
      typeof encodingOrCallback === "function" ? encodingOrCallback : maybeCallback
    ) as ((error?: Error | null) => void) | undefined;
    const encoding =
      typeof encodingOrCallback === "string" && Buffer.isEncoding(encodingOrCallback)
        ? encodingOrCallback
        : "utf8";
    let bytes: Buffer;
    if (typeof chunk === "string") bytes = Buffer.from(chunk, encoding);
    else if (chunk instanceof Uint8Array)
      bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    else return write.call(stream, chunk, encodingOrCallback, maybeCallback);
    if (ended) {
      // A write after the end (another exit handler): masked and ended at once, nothing held.
      let out: string;
      try {
        out = mask.push(bytes.toString("latin1")) + mask.flush();
      } catch {
        noteMaskingFailure("masking-error");
        out = REDACTED_PLACEHOLDER;
      }
      return emit(out, callback);
    }
    const joined = carried.length === 0 ? bytes : Buffer.concat([carried, bytes]);
    const whole = completeUtf8Length(joined);
    carried = Buffer.from(joined.subarray(whole));
    return emit(masked(joined.toString("latin1", 0, whole)), callback);
  }) as typeof stream.write;
  return (keep = false) => {
    end();
    if (mask.failure !== undefined || maskingFailedThisRun()) exitNonzeroAfterMaskFailure();
    if (!keep) process.removeListener("exit", onExit);
    if (!keep) stream.write = write as typeof stream.write;
  };
}

/** Masked bytes (one character per byte) as a string when they are UTF-8 text, else as a Buffer. */
function textOrBytes(bytes: string): string | Buffer {
  const buffer = Buffer.from(bytes, "latin1");
  try {
    return UTF8_TEXT.decode(buffer);
  } catch {
    return buffer;
  }
}

const UTF8_TEXT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Each spelling as its UTF-8 bytes, one character per byte (the form the masker sees every write in). */
function byteSpellings(spellings: readonly string[]): string[] {
  return spellings.map((spelling) => Buffer.from(spelling, "utf8").toString("latin1"));
}

/** `bytes` without a trailing multi-byte UTF-8 character that is not complete yet (its length up to that start). */
function completeUtf8Length(bytes: Uint8Array): number {
  for (let back = 1; back <= Math.min(3, bytes.length); back += 1) {
    const byte = bytes[bytes.length - back]!;
    if ((byte & 0xc0) === 0x80) continue;
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return length > back ? bytes.length - back : bytes.length;
  }
  return bytes.length;
}

/** Every value's spellings ({@link outputSpellingsOf}), 8+ characters. */
function spellingsOf(values: readonly string[]): string[] {
  const spellings = new Set<string>();
  for (const value of values)
    if (value.length >= 8) for (const spelling of outputSpellingsOf(value)) spellings.add(spelling); // the floor is the credential's, not each spelling's: a normalized form of 4-7 bytes stays protected (review R32S13-*-FLOOR)
  return [...spellings];
}

let maskingFailedClosedNoted = false;
/** Standard error's writer as it was before the output boundary wrapped it (so the notice is not masked or held). */
let failedClosedNotice: ((text: string) => boolean) | undefined;

/**
 * Says once per run, on standard error, that the connect store is there but could not be used, so long strings of
 * letters and digits (candidate runs) are shown as [redacted] in case they are saved keys
 * (fail closed). It does not promise that every key is caught: an all-letter saved value is not a candidate
 * run. Fixed words only: the file's name and a closed reason, never a path,
 * a home directory, typed text or an error's message.
 */
function noteMaskingFailedClosed(reason: StoredSecretValuesUnreadableReason): void {
  if (maskingFailedClosedNoted || failedClosedNotice === undefined) return;
  maskingFailedClosedNoted = true;
  try {
    failedClosedNotice(
      `omega: connect.json could not be used (${reason}), so long strings of letters and digits in this output are shown as [redacted] in case they are saved keys.\n`,
    );
  } catch {
    // The notice is best-effort; masking already failed closed.
  }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { REDACTED_PLACEHOLDER } from "@omega/core";
import { environmentSecretValues } from "./connect/known-secret-values.js";
import {
  connectStoreIdentity,
  connectStoreWriteCount,
  readStoredSecretValues,
  type StoredSecretValuesUnreadableReason,
} from "./connect/stored-secret-values.js";
import { outputSpellingsOf, spelledForms } from "./environment-variable-name.js";
import {
  OutputMaskStream,
  onOutputMaskFailure,
  onStoreUnreadable,
  peekSharedStore,
  restoreSharedStoreState,
  setSharedStoreReader,
  sharedStoreState,
  type OutputMaskFailure,
} from "./output-mask-stream.js";
export { OutputMaskStream };
export { spawnWithMaskedOutput } from "./masked-child-output.js";

/**
 * runMain for the bin (fw107b r21, review R21-OPS-01): standard output and standard error stay masked until the process
 * exits, not only until the command settles, so a write made after it (an exit handler, a timer still flushing) is
 * masked like any other (the masker is ended by then: each such write is masked and ended on its own). The bin reports
 * a command's thrown error with {@link writeStderrUnmasked}, as before (the bin's own error masking applies there, and
 * a refusal that read nothing, B10, still reads nothing).
 */
export async function runMainUntilExit(args = process.argv.slice(2)): Promise<void> {
  outputMaskedUntilExit = true;
  markBinOwnsProcess(); // only the bin takes over the process's signals and exits it
  // Before any exit can begin (review R24-OPS-LATE-EXIT-ORDER-STILL-EXITS-ZERO): a failure first raised during the exit
  // event itself is still kept.
  latchExitFailure();
  try {
    await runMain(args);
  } finally {
    await closeDefaultTraceEgress().catch(() => undefined);
  }
}

/** Writes `text` to standard error with the writer it had before runMainUntilExit masked it (the bin's error report). */
export function writeStderrUnmasked(text: string): void {
  (originalStderrWrite ?? process.stderr.write).call(process.stderr, text);
}

/** The bin prints a Studio boundary refusal's refused file and admitted directories under its message (boundary-refusal-details.ts). */
export { boundaryRefusalDetailLines } from "./boundary-refusal-details.js";

let outputMaskedUntilExit = false;
let originalStderrWrite: typeof process.stderr.write | undefined;

/** The fixed notices (site gate site-claims-gate-fw107b-cli-notices-n1n2-1102): no name, path, value or error text. */
export const OUTPUT_MASK_FAILURE_NOTICES: Readonly<Record<OutputMaskFailure, string>> = {
  "too-many-matches":
    "omega: affected output was withheld or replaced with [redacted] because it contained too many possible saved-key or credential-value matches to mask individually, so the command exits with an error. The error is about the output only: the operation may already have completed, so check before running it again.\n",
  "too-large":
    "omega: the masking patterns for saved keys, credential values and command-line text exceeded their size limit, so affected output was withheld or replaced with [redacted] and the command exits with an error. Output already written is unchanged. The error is about the output only: the operation may already have completed, so check before running it again.\n",
  "unparseable-json":
    "omega: this command's output was handled as JSON and contained what may be a saved key or credential value that could not be masked safely there, so affected JSON output was withheld or replaced with [redacted] and the command exits with an error. The error is about the output only: the operation may already have completed, so check before running it again.\n",
  // N4: checking part of the output needed too much work.
  "too-much-work":
    "omega: checking part of this output for saved keys or credential values needed too much work, so affected output was withheld or replaced with [redacted] and the command exits with an error. The error is about the output only: the operation may already have completed, so check before running it again.\n",
  // N5 (fw107b r26, site rows approvals-n1n2n5-draft-r26.jsonl; r27 bytes approvals-n1n5-draft-r27.jsonl): a masker threw and its caller wrote [redacted] instead.
  "masking-error":
    "omega: output masking failed, so affected output was withheld or replaced with [redacted] and the command exits with an error. The error is about the output only: the operation may already have completed, so check before running it again.\n",
};

/**
 * A stream's masker failed closed (fw107b r21; fi-security (a)/(b): an observable closed failure): says so once per
 * run on standard error, with fixed words, and makes the command exit nonzero.
 */
function noteMaskingFailure(failure: OutputMaskFailure): void {
  maskingFailedSticky = true;
  exitNonzeroAfterMaskFailure();
  if (failedClosedNotice === undefined) return;
  if (maskingFailureNotedFor !== failedClosedNotice) {
    maskingFailureNotedFor = failedClosedNotice;
    maskingFailuresNoted.clear();
  }
  // Once per run for each kind (a run can fail more than one way; each notice is said once).
  if (maskingFailuresNoted.has(failure)) return;
  maskingFailuresNoted.add(failure);
  try {
    failedClosedNotice(OUTPUT_MASK_FAILURE_NOTICES[failure]);
  } catch {
    // The notice is best-effort; the output already failed closed.
  }
}

/** The run (whose notice writer is this) that has already said masking failed, and the kinds it said. */
let maskingFailureNotedFor: ((text: string) => boolean) | undefined;
const maskingFailuresNoted = new Set<OutputMaskFailure>();

function exitNonzeroAfterMaskFailure(): void {
  maskingFailedSticky = true;
  if (exitsAsSuccess(process.exitCode)) process.exitCode = 1;
}

/**
 * Whether an exit code ends the process with a status a caller reads as success (fw107b r25, review
 * R25-OPS-EXIT-LATCH-ALLOWS-WRAPPED-ZERO-STATUS): none, 0, or any code whose low eight bits are 0 (256 exits 0 on POSIX);
 * a code that is not an integer counts too, so it is never trusted to fail.
 */
function exitsAsSuccess(code: unknown): boolean {
  if (code === undefined || code === null) return true;
  const value = Number(code);
  return !Number.isInteger(value) || (value & 0xff) === 0;
}

/** Set (and never cleared) once any masker of this process failed closed: what the bin's exit wrapper reads. */
let maskingFailedSticky = false;

/**
 * Under the bin, once masking failed closed the process exits nonzero whatever runs after (review
 * R24-OPS-LATE-EXIT-ORDER-STILL-EXITS-ZERO): installed when runMainUntilExit begins, before any exit, so the "exit"
 * event is emitted through a wrapper that, after every listener has run (in either registration order), sets the exit
 * code back to 1 when a failure was raised at any time, during that event included; and process.exit with a code a caller
 * reads as success (0, 256, none while the code is such), called after a failure (from an exit listener too, where Node
 * exits without emitting again), exits 1. Not installed for library callers (tests run runMain in a process of their own).
 */
function latchExitFailure(): void {
  if (exitFailureLatched || !outputMaskedUntilExit) return;
  exitFailureLatched = true;
  const emit = process.emit;
  const exit = process.exit;
  try {
    process.emit = function emitThenKeepFailure(
      this: NodeJS.Process,
      event: string | symbol,
      ...rest: unknown[]
    ): boolean {
      const result = (emit as (this: NodeJS.Process, ...args: unknown[]) => boolean).call(
        this,
        event,
        ...rest,
      );
      if (event === "exit" && maskingFailedSticky && exitsAsSuccess(process.exitCode))
        process.exitCode = 1;
      return result;
    } as typeof process.emit;
    process.exit = function exitKeepingFailure(
      this: NodeJS.Process,
      code?: string | number | null,
    ): never {
      const requested = code === undefined || code === null ? process.exitCode : code;
      return (exit as (this: NodeJS.Process, code?: string | number | null) => never).call(
        this,
        maskingFailedSticky && exitsAsSuccess(requested) ? 1 : code,
      );
    } as typeof process.exit;
  } catch {
    // The plain assignment in exitNonzeroAfterMaskFailure stays.
  }
}

let exitFailureLatched = false;

/**
 * Whether any masker of this run failed closed, the benchmark children's relays included (review
 * R21-OPS-CHILD-FAILURE-EXIT-ZERO): reasserted when the run settles, after the command set its own exit code.
 */
function maskingFailedThisRun(): boolean {
  return failedClosedNotice !== undefined && maskingFailureNotedFor === failedClosedNotice;
}

/**
 * Whether the command promises JSON on standard output: its standard output
 * masker then fails closed rather than write a replacement that breaks the JSON. Follows the CLI's
 * structured-output modes and main's own dispatch:
 * the command is the first argument, as main reads it; help (--help or -h
 * anywhere, main's requestsHelp) is text; the exact --json or --jsonl selector anywhere in the arguments (handlers that
 * read args.includes see it after "--" too; a command whose strict parser takes it there as an operand is then treated as
 * JSON, the closed direction), except where a command ignores it (version, run without --durable, commands with no
 * structured standard output); hub's --json=<suffix>; schema by its leaf and the exact --out reader (a file destination wins: stdout then
 * holds only a "Wrote" notice); and the commands whose standard output is JSON with no flag (learn cohort/gate/loop/export,
 * blueprint from-spec/compile without --out, channels manifest slack/teams, mcp get, mcp serve over stdio). Not decidable from argv, and so treated as
 * text: data-dependent fallback JSON (runtime-session, realtime), and commands this CLI hands to other packages (agents,
 * bench official-campaign, bench tui-corpus) or another component's input (chat slash commands); these are declared residuals.
 *
 */
export function promisesJsonOutput(args: readonly string[]): boolean {
  const command = args[0];
  if (
    command === undefined ||
    command.startsWith("-") ||
    command === "help" ||
    command === "version"
  )
    return false;
  if (command === "profiles") {
    const end = args.indexOf("--");
    return (
      !profilesHelpRequested(args.slice(1)) &&
      args.slice(1, end < 0 ? undefined : end).includes("--json")
    );
  }
  // Help first, as main answers it before any handler (review R25-SCHEMA-HELP-IS-CLASSIFIED-AS-JSON), and only where
  // main does answer it (review R25-HEAD-HELP-AFTER-SEPARATOR-DISABLES-JSON): the central help for a command in its
  // inventory (--help or -h anywhere), else the subcommand help main resolves (which stops at "--").
  if (
    requestsHelp(args.slice(1)) &&
    (needsCentralHelp(command) || resolveSubcommandHelp(args, fullHelpText()) !== undefined)
  )
    return false;
  // blueprint answers its own help (blueprint-command.ts: the leaf "help"/--help/-h, or --help/-h anywhere after the
  // leaf, or "help" right after it), which main's resolver leaves to it.
  if (
    command === "blueprint" &&
    (["help", "--help", "-h"].includes(args[1] ?? "") ||
      requestsHelp(args.slice(2)) ||
      args[2] === "help")
  )
    return false;
  // The other help main's resolver leaves to a handler that answers it (cli-subcommand-help.ts: the families with their
  // own subcommand help, the paths with their own help), and hub's (hub-command.ts: no leaf, or help as the leaf)
  // (fw107b r26, review R26-HANDLER-OWNED-HELP-MISCLASSIFIED-AS-JSON).
  {
    const before = args.indexOf("--") === -1 ? args : args.slice(0, args.indexOf("--"));
    const named = before.filter((arg) => !arg.startsWith("-"));
    // The family by the resolver's own alias map (releases is release: review R26-HEAD-RELEASES-HELP-ALIAS-CLOSED-RESIDUAL).
    const family = Object.hasOwn(REFERENCE_NAME, command) ? REFERENCE_NAME[command]! : command;
    if (
      requestsHelp(before.slice(1)) &&
      (FAMILIES_WITH_OWN_SUBCOMMAND_HELP.has(family) ||
        PATHS_WITH_OWN_HELP.has([family, ...named.slice(1, 2)].join(" ")) ||
        PATHS_WITH_OWN_HELP.has([family, ...named.slice(1, 3)].join(" ")))
    )
      return false;
    if (
      asksMorePathForOwnHelp(args) ||
      (command === "hub" && (args[1] === undefined || ["--help", "-h", "help"].includes(args[1])))
    )
      return false;
  }
  if (command === "schema") return schemaPromisesJson(args.slice(1));
  const end = args.indexOf("--");
  const head = end === -1 ? args : args.slice(0, end);
  const words = head.filter((arg) => !arg.startsWith("-"));
  const sub = words[1];
  if (NO_STRUCTURED_STDOUT.has(command))
    return command === "serve" && args[1] === "token" && head.includes("--json");
  // runs export writes JSONL by default; its exact --out flag selects a file, and help is text.
  if (
    command === "runs" &&
    args[1] === "export" &&
    !args.includes("--out") &&
    !requestsHelp(args.slice(2))
  )
    return true;
  // Manifest handlers always write JSON, except their own --help (also honored after "--").
  if (
    command === "channels" &&
    args[1] === "manifest" &&
    (args[2] === "slack" || args[2] === "teams")
  )
    return !args.includes("--help");
  if (
    command === "learn" &&
    (sub === "cohort" || sub === "gate" || sub === "loop" || sub === "export")
  )
    return true;
  // blueprint's own --out reader: the next argument after the first --out, written to a file only when it is a non-empty
  // string (review R25-HEAD-BLUEPRINT-OUT-PRESENCE-STILL-MISREADS-JSON-DESTINATION).
  if (command === "blueprint" && (sub === "from-spec" || sub === "compile")) {
    const outAt = args.indexOf("--out");
    const toFile = outAt >= 0 && (args[outAt + 1] ?? "") !== "";
    if (!toFile) return true;
  }
  if (command === "mcp" && sub === "get") return true;
  // Data-dependent fallback JSON (a response with no recognised summary lines is printed as JSON, by
  // writeRealtimeResponse and writeRuntimeSessionResponse, which every leaf of these families can reach) is routed as
  // JSON for the whole of both families: their human text (summaries, help) then fails closed on a collision, the
  // declared closed direction, never malformed JSON at exit 0.
  //
  if (command === "realtime" || command === "runtime-session" || command === "runtime-sessions")
    return true;
  if (command === "mcp" && sub === "serve") return !head.includes("--http");
  // run's strict parser keeps "--" and what follows, and runSpec reads its flags only before that "--" (run-spec-file.ts
  // runFlagArgs; after it is the prompt): so the census does too (review R25-JSON-CENSUS-STILL-MISREADS-RUN-SEPARATOR, lens 15064).
  // The shared strict parser takes "--name=value" as "--name value" (strict-flags.ts), and handlers then read flags
  // from the whole array, so "--input=--durable" or "--tag=--json" reach them as the flag (corners CR-25..CR-29):
  // selectors are read from the arguments split that way.
  const tokens = args.flatMap((arg) =>
    arg.startsWith("--") && arg.includes("=")
      ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]
      : [arg],
  );
  if (command === "run") {
    const cut = tokens.indexOf("--"),
      runTokens = cut === -1 ? tokens : tokens.slice(0, cut);
    return (
      runTokens.includes("--events") ||
      (runTokens.includes("--json") && runTokens.includes("--durable"))
    );
  }
  // hub parses its own flags before "--" (parseHubArgs): --json or --json=<x> there, a value flag taking the next
  // argument as its value; what follows "--" is passthrough (reviews R25-HEAD-HUB-PASSTHROUGH-JSON-FLAG-TRUNCATES-HUMAN-OUTPUT,
  // R26-HUB-JSON-SELECTOR-IGNORES-CONSUMED-VALUES).
  if (command === "hub") return hubSelectsJson(head.slice(2));
  if (tokens.includes("--json")) return true;
  // --jsonl is code-worker's selector only (the census; review R26-OPS-GENERIC-JSONL-SELECTOR-TRUNCATES-MODEL-LISTING),
  // under every name main dispatches to it (review R26-HEAD-JSONL-ALIAS-REGRESSION-IS-OPEN-DIRECTION).
  return (
    (command === "code-worker" || command === "codeworker" || command === "coder") &&
    tokens.includes("--jsonl")
  );
}

/** hub's own flag reading (hub-command.ts parseHubArgs): --json, or --json=<x>, not taken as a value flag's value. */
function hubSelectsJson(own: readonly string[]): boolean {
  for (let index = 0; index < own.length; index += 1) {
    const raw = own[index] ?? "";
    if (!raw.startsWith("--")) continue;
    const name = raw.includes("=") ? raw.slice(0, raw.indexOf("=")) : raw;
    if (name === "--json") return true;
    if (HUB_VALUE_FLAGS.has(name) && !raw.includes("=")) index += 1;
  }
  return false;
}

/**
 * schema-command.ts's own dispatch (census rules 76-79): the leaf is the first argument after schema (agent-spec when
 * none); the document leaves write JSON to standard output unless the exact --out reader names a file; the report
 * leaves only with --json and no --out file; the summary leaves with --json; help and an unknown leaf (an error on
 * standard error) are not JSON.
 */
function schemaPromisesJson(rest: readonly string[]): boolean {
  const leaf = rest[0] ?? "agent-spec";
  const options = rest.slice(1);
  const outAt = options.indexOf("--out");
  const toFile = outAt >= 0 && options[outAt + 1] !== undefined;
  const json = options.includes("--json");
  if (SCHEMA_DOCUMENT_LEAVES.has(leaf)) return !toFile;
  if (SCHEMA_REPORT_LEAVES.has(leaf)) return json && !toFile;
  if (SCHEMA_SUMMARY_LEAVES.has(leaf)) return json;
  return false;
}

const SCHEMA_DOCUMENT_LEAVES: ReadonlySet<string> = new Set([
  "agent-spec",
  "agent-interaction-protocol",
  "proof-receipt",
  "runtime-adapter",
  "stamp",
]);
const SCHEMA_REPORT_LEAVES: ReadonlySet<string> = new Set([
  "migration-plan",
  "plan",
  "sdk-conformance-report",
  "sdk-conformance",
]);
const SCHEMA_SUMMARY_LEAVES: ReadonlySet<string> = new Set([
  "artifacts",
  "list",
  "bindings",
  "sdk-bindings",
  "codegen",
  "sdk-codegen",
  "generated-sdk",
]);

/** Commands with no structured standard output, whatever their arguments (the census): --json does not make them JSON. */
const NO_STRUCTURED_STDOUT: ReadonlySet<string> = new Set([
  "dev",
  "studio",
  "serve",
  "web",
  "web-chat",
  "gui",
  "gateway",
  "update",
  "upgrade",
  "login",
  "auth",
  "account",
  "completion",
  "completions",
]);

/**
 * A failed command's message as the bin prints it (fw107b r25/r26, reviews R25-BIN-ERROR-BYPASSES-PROTECTED-SPELLINGS,
 * R25-HEAD-BIN-ERROR-DROPS-UNREADABLE-STORE-FALLBACK, R25-HEAD-BIN-CORE-PREPASS-EXPOSES-PROTECTED-PREFIX): the bin writes
 * it with the writer it had before masking (writeStderrUnmasked), so it is masked here as the output boundary masks. First
 * the stream masker, over the ORIGINAL message: every output spelling of the credential-named environment values,
 * passphrases included, and, unless the error is a refusal that says nothing was read (B10), of the keys saved in the
 * connect store (printedErrorSecrets); a store that could not be read whole fails closed as at the boundary (every
 * candidate run masked, its fixed notice once). Then core's redactor (maskPrintedError: shapes and exact values) over
 * what is left, which can only take more out. No other read is made. A message the masker cannot finish (a closed
 * failure) is printed as [redacted].
 */
function maskBinError(error: unknown, text: string): string {
  try {
    const secrets = printedErrorSecrets(error);
    const mask = new OutputMaskStream({
      always: byteSpellings(secrets.spellings),
      triggers: [],
      gated: () => [],
      gatedFailClosed: () => secrets.unreadable,
      placeholder: REDACTED_PLACEHOLDER,
    });
    const out = mask.push(Buffer.from(text, "utf8").toString("latin1")) + mask.flush();
    if (mask.failure !== undefined) return REDACTED_PLACEHOLDER;
    if (secrets.unreadable)
      noteMaskingFailedClosed(secrets.reason ?? "too many or too long saved values");
    const shaped = Buffer.from(
      maskPrintedError(error, Buffer.from(out, "latin1").toString("utf8")),
      "utf8",
    ).toString("latin1");
    const final = new OutputMaskStream({
      always: byteSpellings(secrets.spellings),
      triggers: [],
      gated: () => [],
      gatedFailClosed: () => secrets.unreadable,
      placeholder: REDACTED_PLACEHOLDER,
    });
    const last = final.push(shaped) + final.flush();
    return final.failure !== undefined
      ? REDACTED_PLACEHOLDER
      : Buffer.from(last, "latin1").toString("utf8"); // core's shapes can insert [redacted] after a start the first pass kept: the marker rule again (review R32S7-SEC-STDERR-POSTPASS-INSERTS-A-MARKER-AFTER-THE-FINAL-STREAM-CHECK)
  } catch {
    // A masker that threw is a closed failure (N5, sticky, exit 1), never a silent placeholder (site gate r27, lens a P2).
    noteMaskingFailure("masking-error");
    return REDACTED_PLACEHOLDER;
  }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { VALUE_FLAGS as HUB_VALUE_FLAGS } from "./hub/hub-value-flags.js";

/**
 * The standard-error writer from before withSecretsMaskedOnStderr wrapped it (fw107b r30, site gate on N1-N5 at r29):
 * the fixed, value-free failure notices are written with it, so no source-side masker (which can itself fail closed, an
 * over-cap set turning the notice into [redacted]) stands between them and the operator. Set while that wrapper runs.
 */
let stderrBeforeSecretMask: typeof process.stderr.write | undefined;

/**
 * The line `omega workflow run` (and approve, resume) prints under `Status: waiting` when the run waits at an approval
 * step: the run id and the command that approves it. Printed only for a
 * run in a local run store (`omega workflow approve` reads that store), never for a `--server` run or a run made with
 * --no-run-store. `--run-store` is named only when the store is not the default one.
 */
function workflowApprovalWaitLine(
  input: Parameters<typeof printWorkflowRun>[0],
): string | undefined {
  if (
    input.result.status !== "waiting" ||
    input.runStorePath === undefined ||
    input.providerId.startsWith("server:")
  )
    return undefined;
  const approvals =
    input.approvalRequests ??
    pendingWorkflowApprovals(input.result).map((request) => ({
      ...request,
      id: request.approvalId,
    }));
  const lines = approvals.map((record) => {
    const approvalId = workflowApprovalDisplayText(record.approvalId);
    const nodeId = workflowApprovalDisplayText(record.nodeId);
    const store =
      input.runStorePath === DEFAULT_WORKFLOW_RUN_STORE_PATH ? undefined : input.runStorePath;
    const hidden = workflowApprovalHasHiddenCharacters([
      input.result.id,
      record.id,
      record.approvalId,
      record.nodeId,
      store,
    ]);
    const approve = workflowApprovalCommand(input.result.id, record.id, store, [
      record.approvalId,
      record.nodeId,
    ]);
    return `${hidden ? WORKFLOW_APPROVAL_HIDDEN_CONTROL_WARNING + "\n" : ""}Waiting for approval ${approvalId} at node ${nodeId}. ${hidden ? approve : "Approve: " + approve + '   Reject: add --reject --reason "<why>"'}`;
  });
  return lines.length === 0 ? undefined : lines.join("\n");
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { DEFAULT_WORKFLOW_RUN_STORE_PATH } from "./workflow-run-store-path.js";
let { verificationVerdictLine } = {} as typeof import("@omega/agent-harness/agent"); // set by loadBenchFamily (bench(), #12848)

/** The raw printer is also tested without runMain's output masking boundary. */
export { printWorkflowRun };
/** The Terminal-Bench run summary printer, tested for its one Verification line. */
export { printBenchRun };

/** Approval ids and reasons may literally be --reject; only an unconsumed option changes the decision. */
function workflowApproveRejectFlag(args: readonly string[]): boolean {
  const valueFlags = new Set([
    "--run-store",
    "--id",
    "--approval",
    "--reason",
    "--approver",
    "--trace-out",
    "--spec",
    "--capabilities",
    "--provider",
    "--provider-id",
    "--base-url",
    "--model",
    "--api-key-env",
    "--max-turns",
    "--max-output-tokens",
    "--policy",
    "--contract-policy",
    "--policy-file",
    "--contract-policy-file",
    "--service-account",
    "--project",
    "--location",
  ]);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (valueFlags.has(arg)) index += 1;
    else if (arg === "--reject") return true;
  }
  return false;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged. (maskEchoedValue is imported above.)
import { pendingWorkflowApprovals, workflowApprovalCommand } from "./workflow-approval-display.js";
// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay } from "./display-cut.js";

/** Whether an active output boundary promises JSON on standard output: a nested boundary inside it masks stdout as JSON too. */
let stdoutJsonActive = false;

/** The connect store as a source of known values for core (read only when core masks; never at registration). */
const storedSecretValuesSource = (): {
  readonly values: readonly string[];
  readonly complete: boolean;
} => {
  const found = readStoredSecretValues();
  const values = providerSourceOwnField(found, "values");
  return {
    values: values ?? [],
    complete: values !== undefined && providerSourceOwnField(found, "unreadable") === false,
  };
};

/**
 * Lets core mask the keys saved in the connect store, as well as credential-named environment values, in what it
 * sends to a model provider, an MCP HTTP caller or an Omega server (fw121; core provider-secret-mask.ts). Registering
 * reads nothing: the store is read only when a request or record is masked (readStoredSecretValues). Core keeps a set,
 * so registering the same source again is a no-op, and a test that resets core's sources gets it back on the next run.
 */
export function registerStoredSecretValuesForProviders(): void {
  registerKnownSecretValuesSource(storedSecretValuesSource);
}
import { registerKnownSecretValuesSource } from "@omega/core";
import { ownField as providerSourceOwnField } from "./own-fields.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { regExpMatchAll, splitLiteral } from "./own-fields.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import {
  workflowApprovalDisplayText,
  workflowApprovalHasHiddenCharacters,
  WORKFLOW_APPROVAL_HIDDEN_CONTROL_WARNING,
} from "./workflow-approval-display.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
// Workflow JSON emission is owned by workflow-output.ts (imported below).

/** Workflow JSON presentation, never persisted or passed back to matching. */
function writeWorkflowDisplayJson(value: unknown): void {
  writeWorkflowOutput(workflowOutputWriter("stdout"), { json: value });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { workflowApprovalJsonField } from "./workflow-approval-display.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { writeWorkflowOutput, workflowOutputWriter } from "./workflow-output.js";

/**
 * CLI-only workflow/init failure presentation, reached from both dispatch catches
 * in runMainUnmasked (normal and help paths). main() remains a programmatic API:
 * it still rejects with the original error/class for callers handling failures.
 * Awaiting main catches delegated graph/checkpoint/store failures as well as local
 * command errors. No workflow/init failure reaches index.ts's raw catch writer.
 * Legacy --json failure shape is unchanged: empty stdout, human stderr. Usage and
 * provider refusals exit 2; all other thrown workflow/init failures exit 1.
 */
async function workflowFailureExitCode(error: unknown): Promise<number> {
  const { isUnknownProviderNameError } = await import("./provider-name-refusal.js");
  const code = isOmegaCliUsageError(error) || isUnknownProviderNameError(error) ? 2 : 1;
  const message = error instanceof Error ? error.message : String(error);
  writeWorkflowOutput(workflowOutputWriter("stderr"), { text: maskBinError(error, message) });
  return code;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { renderSubcommandHelpRows } from "./cli-subcommand-help.js";

/**
 * `omega workflow validate` checks each node and edge before the graph validator reads it: one that is not an object,
 * or whose `id` is missing or not a string, is an issue at its path rather than a TypeError with nothing on stdout.
 * A `workflow` or `map` step's `config.workflow` is checked the same way wherever core's validator goes into it: a graph
 * with a string id and name and array nodes and edges, at most 16 steps deep (core's MAX_WORKFLOW_NESTING_DEPTH, which
 * the core package does not export). Its issues carry the step's path, message prefix and nodeId, as core's child issues do.
 */
function workflowElementShapeIssues(workflow: JsonObject, depth: number): AgentWorkflowIssue[] {
  const issues: AgentWorkflowIssue[] = [];
  const nodes = Array.isArray(workflow.nodes) ? workflow.nodes : [];
  const edges = Array.isArray(workflow.edges) ? workflow.edges : [];
  nodes.forEach((node, index) => {
    issues.push(...workflowElementIdIssues(node, `$.nodes[${index}]`, "Node", "an id and a kind"));
    const child =
      isJsonObject(node) &&
      (node.kind === "workflow" || node.kind === "map") &&
      isJsonObject(node.config)
        ? node.config.workflow
        : undefined;
    if (
      depth >= 16 ||
      !isJsonObject(child) ||
      typeof child.id !== "string" ||
      typeof child.name !== "string" ||
      !Array.isArray(child.nodes) ||
      !Array.isArray(child.edges)
    ) {
      return;
    }
    for (const issue of workflowElementShapeIssues(child, depth + 1)) {
      issues.push({
        severity: issue.severity,
        path: `$.nodes[${index}].config.workflow${issue.path.slice(1)}`,
        message: issue.message.startsWith("In child workflow ")
          ? issue.message
          : `In child workflow "${child.id}": ${issue.message}`,
        ...(isJsonObject(node) && typeof node.id === "string" ? { nodeId: node.id } : {}),
      });
    }
  });
  edges.forEach((edge, index) => {
    issues.push(
      ...workflowElementIdIssues(edge, `$.edges[${index}]`, "Edge", "an id, a source and a target"),
    );
  });
  return issues;
}

function workflowElementIdIssues(
  element: unknown,
  path: string,
  label: "Node" | "Edge",
  fields: string,
): AgentWorkflowIssue[] {
  if (!isJsonObject(element)) {
    return [{ severity: "error", path, message: `${label} must be an object with ${fields}.` }];
  }
  if (typeof element.id === "string") {
    return [];
  }
  return [
    {
      severity: "error",
      path: `${path}.id`,
      message:
        element.id === undefined ? `${label} ID is required.` : `${label} ID must be a string.`,
    },
  ];
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { deployDomainsReference } from "./deploy-domains-usage.js";

/**
 * `--repeats N` (or `--repeats=N`) as eval run options, for `workflow eval`, `optimize` and `workflow optimize`.
 * Without the flag, `{}`: each case runs once. A missing value, or one that is not a positive integer, is
 * refused here, before the command reads its workflow, suite or plan, in the words core uses.
 */
function evalRepeatsFromArgs(args: readonly string[]): { readonly repeats?: number } {
  const parsed = repeatsFromArgs(args);
  if (parsed.ok) {
    // Without the flag, no repeats option: each case runs once.
    return parsed.repeats === undefined ? {} : { repeats: parsed.repeats };
  }
  if (parsed.value === undefined) {
    throw new Error("--repeats needs a value: a positive integer, such as --repeats 3.");
  }
  // The same message as resolveEvalRunOptions in core, which the runners still apply.
  throw new Error(`Eval repeats must be a positive integer; got ${maskEchoedSpan(parsed.value)}.`);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { repeatsFromArgs } from "./repeats-arg.js";

// Known issue #80: eval, simulation and optimization --json output records a sha256 digest of itself, taken over
// the masked output that is printed, so omega release create and omega framework status can tell a file edited
// after it was written. Imported last (imports are hoisted) so the line numbers above are unchanged.
import { withMaskedEvidenceIntegrity } from "./environment-variable-name.js";

// Known issue #80: a gate's --out eval result is release evidence (omega release create --eval-result), so it
// records a sha256 digest of its content. Imported last (imports are hoisted) so the line numbers above are unchanged.
import { withOmegaEvidenceIntegrity } from "@omega/core";

// Known issue #50: the approver is the CLI user, checked against an approval step's `approvers`.
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { workflowApproverForCli } from "./workflow-approver-identity.js";
import { NATIVE_PROTOCOL_VENDOR_INFO } from "@omega/core";

// Startup slice 2 (#12848): @omega/studio (and through it agent-harness and the Studio UI) is loaded only by the personal
// commands that print the omega process a supervisor or service runs, never by help or by any other command. Defined
// last so the line numbers above are unchanged.
async function loadStudioProcessCommand(): Promise<void> {
  if (currentProcessCommand === studioProcessCommandNotLoaded)
    ({ currentProcessCommand } = await import("@omega/studio"));
}

function studioProcessCommandNotLoaded(): never {
  throw new Error(
    "internal error: currentProcessCommand ran before loadStudioProcessCommand loaded @omega/studio",
  );
}

// Startup slice 2 (#12848): @omega/agent-harness/agent, for the verdict line a bench run prints. bench() loads it (the
// only caller of printBenchRun), so no other command loads the harness. Defined last so the line numbers above are unchanged.
async function loadVerificationVerdictLine(): Promise<void> {
  ({ verificationVerdictLine } = await import("@omega/agent-harness/agent"));
}

/**
 * Startup slice 2 (#12848): @omega/bench and the CLI's bench command modules, loaded by {@link bench} (every path that
 * uses them goes through it) and by a caller of the exported printer {@link printBenchRun}, so no other command and no
 * help page loads them. Each binding keeps its name and type (the `let` blocks at the top of this file); this fills them.
 * Defined last so the line numbers above are unchanged.
 */
export async function loadBenchFamily(): Promise<void> {
  const [
    benchPackage,
    official,
    campaign,
    docker,
    schedule,
    readiness,
    repairArtifacts,
    runStores,
    submission,
    sia,
    tau,
  ] = await Promise.all([
    import("@omega/bench"),
    import("./bench-official-command.js"),
    import("./bench-official-campaign-command.js"),
    import("./bench-docker-command.js"),
    import("./bench-schedule-command.js"),
    import("./bench-readiness-command.js"),
    import("./bench-repair-artifacts-command.js"),
    import("./bench-run-stores.js"),
    import("./bench-submission-command.js"),
    import("./bench-sia-command.js"),
    import("./bench-tau-command.js"),
    loadVerificationVerdictLine(),
  ]);
  ({
    TerminalBenchDockerWorkspace,
    createSelfImprovementBenchmarkGateResult,
    createWorkerPatchCaptureFromRepairRun,
    FileTerminalBenchRepairCheckpointStore,
    FileTerminalBenchWorkspaceSnapshotStore,
    captureTerminalBenchWorkspaceFingerprint,
    createTerminalBenchSafeRepairRuntime,
    createTerminalBenchWorkspaceSnapshot,
    evaluateTerminalBenchWorkspaceFreshness,
    probeTerminalBenchPreSolvedWorkspace,
    summarizeTerminalBenchWorkspaceFreshness,
    createTerminalBenchRunPlan,
    importSelfImprovementBenchmarkRunEvidence,
    loadTerminalBenchTask,
    registerTerminalTools,
    runTerminalBenchRepairLoop,
    selfImprovementBenchmarkGateResultToJson,
    selfImprovementBenchmarkRunEvidenceToJson,
    summarizeSelfImprovementBenchmarkGateResult,
    summarizeSelfImprovementBenchmarkRunEvidence,
    summarizeRepairRunRecord,
    terminalBenchRepairCheckpointResumeSteps,
    terminalBenchWorkspaceSnapshotRef,
    validateTerminalBenchTask,
    runTuiCorpusCommand,
  } = benchPackage);
  ({
    benchBridgeVerifyCommand,
    benchHarborRepairProofCommand,
    benchOfficialGateCommand,
    benchOfficialImportCommand,
    benchOfficialPlanCommand,
    benchOfficialResumeCommand,
    benchOfficialRunCommand,
  } = official);
  ({ benchOfficialCampaignCommand } = campaign);
  ({
    benchDockerPlanCommand,
    benchDockerSmokeCommand,
    terminalBenchDockerWorkspaceOptionsFromArgs,
  } = docker);
  ({
    benchSchedulePlanCommand,
    benchSchedulePreflightCommand,
    benchScheduleRunCommand,
    benchScheduleRunsCommand,
  } = schedule);
  ({
    benchAttemptFeedbackCommand,
    benchDashboardCommand,
    benchPolicyPresetCommand,
    benchPolicyPresetsCommand,
    benchScoreLoopCommand,
    benchScoreLoopCycleCommand,
    benchScoreLoopCycleRunCommand,
    benchScoreLoopDispatchCommand,
    benchScoreLadderPlanCommand,
    benchScoreLadderCycleRunCommand,
    benchScoreLadderRunChainCommand,
    benchScoreLoopNextCommand,
    benchScoreLoopRepairCycleCompareCommand,
    benchScoreLoopRepairCycleRunCommand,
    benchScoreLoopRepairChainCommand,
    benchScoreLoopRunChainCommand,
    benchScoreLoopRunNextCommand,
    benchTop5PriorityPlanCommand,
    benchTop5PriorityRunNextCommand,
  } = readiness);
  ({
    benchRepairCheckpointGetCommand,
    benchRepairCheckpointsCommand,
    benchRepairGetCommand,
    benchRepairListCommand,
    benchRepairRegressionCommand,
    benchRepairReportCommand,
    benchRepairSnapshotGetCommand,
    benchRepairSnapshotsCommand,
  } = repairArtifacts);
  ({ closeTerminalBenchRunStore, terminalBenchRepairRunStoreFromPath } = runStores);
  ({
    benchSubmissionPackageCommand,
    benchSubmissionRemoteCommand,
    benchSubmissionRemoteExecuteCommand,
    benchSubmissionTransportCommand,
    benchSubmissionTransportExecuteCommand,
  } = submission);
  ({ benchSiaGateCommand, benchSiaImportCommand, benchSiaInspectCommand, benchSiaPlanCommand } =
    sia);
  ({ benchTauGateCommand, benchTauImportCommand, benchTauPlanCommand } = tau);
}

// Startup slice 2 (#12848): the handlers of the families main() imports when their branch runs (dev, code-worker, chat,
// web, capability-packs, completions). Each branch fills its binding with `({ x } = await import("./m.js"))` before it
// calls x, so help and every other command never load these modules. They are module-level holders, and not a
// `const { x } = await import(…)` inside the branch, because the dispatch reader (ts-source-reader.ts `importedFrom`) reads
// this holder shape and is blind to a branch whose first statement is that destructure: it read these families as leaves
// and dropped their subcommands from the help tests (round 3; dispatch-lazy-family.test.ts). Defined last so the line
// numbers above are unchanged.
let { studioDevCommand, studioDevHelp } = {} as typeof import("./dev/dev-command.js");
let { codeWorkerCommand } = {} as typeof import("./code-worker-command.js");
let { chatCommand } = {} as typeof import("./chat-command.js");
let { webCommand } = {} as typeof import("./web-command.js");
let { capabilityPacksCommand } = {} as typeof import("./capability-packs-command.js");
let { completionsCommand } = {} as typeof import("./completions-command.js");
let { channelsCommand } = {} as typeof import("./channels-command.js"); // the holder shape the dispatch reader reads (lens #14872 P3-1)
let { fleetCommand } = {} as typeof import("./fleet-command.js");

/**
 * fi-sec r9 P3 (a): the key `omega eval` reads, so its output can mask it by value whatever the variable is called (a
 * prefix-less hex key in a variable whose name does not look like a credential has no shape and no credential name to be
 * masked by). The value of `--api-key-env`, or of OMEGA_MODEL_API_KEY, when set and at least 8 characters; otherwise
 * undefined. It is passed only to the eval output's masking: never stored elsewhere and never printed.
 */
function evalKeyToMask(args: string[]): string | undefined {
  const held = process.env[valueAfter(args, "--api-key-env") ?? "OMEGA_MODEL_API_KEY"];
  return held !== undefined && held.length >= 8 ? held : undefined;
}

/**
 * `text` with every spelling of `keyToMask` (raw, JSON-escaped, percent-encoded; and of its trimmed form, as a reader may
 * trim) replaced by `[redacted]`, by core's exact-value masker: the key as an extra known value, before the output's own
 * masking runs. Unchanged when there is no key.
 */
function withEvalKeyMasked(text: string, keyToMask: string | undefined): string {
  return keyToMask === undefined
    ? text
    : maskKnownSecretSpellings(text, secretValueSpellings([keyToMask, keyToMask.trim()]));
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskKnownSecretSpellings, secretValueSpellings } from "@omega/core";

/** Walk 2 E5/E6: the case lines of `omega eval`'s text output: one line when every case errored the same way, else r9's line per case. */
function evalCaseLines(result: EvalSuiteResult, keyToMask?: string): string[] {
  const collapsed = evalAllErroredCasesLine(result);
  if (collapsed !== undefined) return [collapsed];
  return result.caseResults.flatMap((caseResult) => {
    const lines = [evalCaseLine(caseResult)];
    const outputLine = evalFailedCaseOutputLine(caseResult, keyToMask);
    if (outputLine !== undefined) lines.push(outputLine);
    return lines;
  });
}

/**
 * The one case line when every case errored (a repeated case in all its runs) with the same masked message, or undefined when r9's per-case
 * lines stay: `- one, two, three: errored; the model call failed, so none was judged`. It carries no trace id: an errored
 * case's traceId is a record id, not the failed run's (core's EvalCaseResult). Up to 10 ids, then `, … (<n> more)`.
 */
export function evalAllErroredCasesLine(result: EvalSuiteResult): string | undefined {
  const shownIds = 10;
  const cases = result.caseResults;
  const first = cases[0];
  if (
    first === undefined ||
    !cases.every(evalCaseErrored) ||
    cases.some((caseResult) => evalErroredTurnLabel(caseResult) !== "")
  )
    return undefined; // a conversation keeps its line, which names the errored turn
  const errors = new Set(cases.map((caseResult) => caseResult.error ?? ""));
  // Identical text masks the same; only differing text is masked (which reads the connect store) to compare.
  if (errors.size > 1 && new Set([...errors].map((message) => maskEchoedValue(message))).size > 1)
    return undefined;
  const ids = cases
    .filter((_, index) => index < shownIds)
    .map((caseResult) => caseResult.id)
    .join(", ");
  const more = cases.length > shownIds ? `, … (${cases.length - shownIds} more)` : "";
  return `- ${ids}${more}: errored; ${evalErrorCause(first.error)} failed, so none was judged`;
}

/**
 * Walk 2 E6: core's suite summary for `omega eval --json`, with three additions made only in this output. `name` is the
 * agent spec's when the suite has none (core fills ""); `erroredCases` follows `failedCases`; and each case gets
 * `status` after its `passed`, "errored" exactly where the text output says errored. Errored is not failed (freeze walk
 * E6): `failedCases` counts only the judged cases that failed, so passedCases + failedCases + erroredCases is the case
 * count, and an errored case's judges read skipped (`passed` and `score` null, `skipped: true`). The suite's `passed`
 * stays false whenever a case errored, and the exit code is unchanged.
 */
function evalJsonSummary(
  result: EvalSuiteResult,
  summary: JsonObject,
  agentName: string,
): JsonObject {
  const statuses = result.caseResults.map((caseResult): "passed" | "failed" | "errored" =>
    evalCaseErrored(caseResult) ? "errored" : caseResult.passed ? "passed" : "failed",
  );
  const failed = statuses.filter((status) => status === "failed").length;
  return Object.fromEntries(
    Object.entries(summary).flatMap(([key, value]): Array<[string, JsonValue]> => {
      if (key === "name") return [[key, value === "" ? agentName : value]];
      if (key === "failedCases")
        return [
          [key, failed],
          ["erroredCases", evalErroredCaseCount(result)],
        ];
      if (key === "cases" && Array.isArray(value))
        return [[key, value.map((entry, index) => evalCaseJsonWithStatus(entry, statuses[index]))]];
      return [[key, value]];
    }),
  );
}

/**
 * One case of {@link evalJsonSummary} with `status` right after its `passed`, and, when it errored, each judge read as
 * skipped, in the case and in each conversation turn that errored (a turn that was judged keeps its judges); anything
 * else as it is.
 */
function evalCaseJsonWithStatus(
  entry: JsonValue,
  status: "passed" | "failed" | "errored" | undefined,
): JsonValue {
  if (status === undefined || entry === null || typeof entry !== "object" || Array.isArray(entry))
    return entry;
  return Object.fromEntries(
    Object.entries(entry).flatMap(([key, value]): Array<[string, JsonValue]> => {
      if (key === "passed")
        return [
          [key, value],
          ["status", status],
        ];
      if (key === "judges" && status === "errored" && Array.isArray(value))
        return [[key, value.map(evalSkippedJudgeJson)]];
      if (key === "turns" && status === "errored" && Array.isArray(value))
        return [[key, value.map(evalErroredTurnJson)]];
      return [[key, value]];
    }),
  );
}

/** A conversation turn of an errored case: when the turn itself errored, its judges read skipped; otherwise as it is. */
function evalErroredTurnJson(turn: JsonValue): JsonValue {
  if (turn === null || typeof turn !== "object" || Array.isArray(turn) || turn.error === undefined)
    return turn;
  return Object.fromEntries(
    Object.entries(turn).map(([key, value]): [string, JsonValue] => [
      key,
      key === "judges" && Array.isArray(value) ? value.map(evalSkippedJudgeJson) : value,
    ]),
  );
}

/** A judge of an errored case, which was never judged: `passed` and `score` null, with `skipped: true` after `passed`. */
function evalSkippedJudgeJson(judge: JsonValue): JsonValue {
  if (judge === null || typeof judge !== "object" || Array.isArray(judge)) return judge;
  return Object.fromEntries(
    Object.entries(judge).flatMap(([key, value]): Array<[string, JsonValue]> => {
      if (key === "passed")
        return [
          [key, null],
          ["skipped", true],
        ];
      if (key === "score") return [[key, null]];
      return [[key, value]];
    }),
  );
}
// Imported last (imports are hoisted) so the line numbers above stay put: the eval CI gate (--fail-on-regression, --junit).
import {
  evalCaseErrored as evalGateCaseErrored,
  evalCaseJudgedFailure,
  evalErroredTurnLabel,
  evalSuiteStatus,
  finishEvalSuiteRun,
  runGatedEval,
} from "./eval-ci-gate.js";
import { fileReadReason } from "./file-read-reason.js";

async function readPlanJson(filePath: string, shownAs: string, what: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    throw new Error(`${what} ${shownAs} could not be read: ${fileReadReason(error)}.`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${what} ${shownAs} is not valid JSON.`);
  }
}

/**
 * The command `omega run`'s closing line names to run the spec in Studio: the one `omega init` printed for that kind of
 * project. A declared agent (an installed omega's init, `metadata.omegaInit.project` "declared-agent") gets `omega serve`
 * with a token file; every other spec gets `omega dev`.
 */
function runStudioCommand(agent: { readonly metadata?: unknown }): string {
  const omegaInit = isRecord(agent.metadata)
    ? Object.getOwnPropertyDescriptor(agent.metadata, "omegaInit")?.value
    : undefined;
  const project = isRecord(omegaInit)
    ? Object.getOwnPropertyDescriptor(omegaInit, "project")?.value
    : undefined;
  return project === "declared-agent" ? INIT_DECLARED_COMMANDS[2] : "omega dev";
}

// The `--provider chat-completions` retry wrapper, the one the vendor providers get (cli-model-providers.ts).
import {
  createRetryingModelProvider as createRetryingChatProvider,
  modelRetryEnabled as chatModelRetryEnabled,
  withRefusedRetry as withChatRefusedRetry,
  type ModelProvider as ChatModelProvider,
} from "@omega/core";

/** Wraps the chat-completions provider in the retry policy of Omega's own clients, unless OMEGA_MODEL_RETRY is off. */
function withChatCompletionsRetry(
  provider: ChatModelProvider,
  env: Readonly<Record<string, string | undefined>>,
): ChatModelProvider {
  return chatModelRetryEnabled(env.OMEGA_MODEL_RETRY, true)
    ? createRetryingChatProvider(
        provider,
        withChatRefusedRetry({
          resendStreamCutBeforeOutput: true,
          resendGatewayErrorStatus: true,
          connectionBackoff: {},
        }),
      )
    : provider;
}

function embeddedFailureExitCode(error: unknown): number {
  if (typeof error === "object" && error !== null && Object.hasOwn(error, "exitCode")) {
    const code = (error as { readonly exitCode: unknown }).exitCode;
    if (typeof code === "number" && Number.isInteger(code) && code > 0) return code;
  }
  return typeof process.exitCode === "number" &&
    Number.isInteger(process.exitCode) &&
    process.exitCode > 0
    ? process.exitCode
    : 1;
}

/**
 * Library entry point re-exported as `main` from `@omega/cli`: keeps the host's signal listeners and process exit,
 * and for `run` and `chat` catches thrown failures, writes a concise masked message to stderr without a raw stack
 * trace, sets a non-zero `process.exitCode`, and resolves cleanly.
 */
export async function embeddedMain(args?: string[]): Promise<void> {
  const argv = args ?? process.argv.filter((_, index) => index >= 2);
  const separatorIndex = argv.indexOf("--");
  const own = separatorIndex === -1 ? argv : argv.filter((_, index) => index < separatorIndex);
  const command = own[0];
  if (command !== "run" && command !== "chat") {
    return await main(argv);
  }
  try {
    return await main(argv);
  } catch (error) {
    const { isUnknownProviderNameError } = await import("./provider-name-refusal.js");
    if (isOmegaCliUsageError(error) || isUnknownProviderNameError(error)) {
      process.stderr.write(`${maskBinError(error, error.message)}\n`);
      process.exitCode = 2;
      return;
    }
    if (command === "run") {
      const {
        DEBUG_POINTER,
        modelErrorDebugView,
        modelKeyRefusalSentence,
        modelNetworkErrorSentence,
        modelProxyHint,
      } = await import("./model-network-error.js");
      const networkSentence = modelNetworkErrorSentence(error);
      const refusal =
        networkSentence === undefined
          ? modelKeyRefusalSentence(error, valueAfter(argv, "--backend"))
          : undefined;
      const checkIt =
        refusal === undefined
          ? undefined
          : (await import("./run-key-lines.js")).providerCheckSentence(
              valueAfter(argv, "--backend"),
              valueAfter(argv, "--model"),
              process.env,
            );
      const sentence =
        networkSentence ??
        (refusal === undefined
          ? undefined
          : checkIt === undefined
            ? refusal
            : `${refusal} ${checkIt}`);
      const vertex =
        sentence === undefined
          ? (await import("./vertex-auth-refusal.js")).vertexAuthRefusalOutput(
              error,
              process.env,
              own.includes("--json"),
            )
          : undefined;
      if (vertex !== undefined && !own.includes("--debug")) {
        if (vertex.stdout !== undefined)
          process.stdout.write(`${maskBinError(error, vertex.stdout)}\n`);
        process.stderr.write(`${maskBinError(error, vertex.stderr)}\n`);
        process.exitCode = vertex.exitCode;
        return;
      }
      if (own.includes("--debug")) {
        const plain =
          sentence ?? vertex?.stderr ?? (error instanceof Error ? error.message : String(error));
        process.stderr.write(
          `${maskBinError(error, modelErrorDebugView(error, plain, process.env, valueAfter(argv, "--backend")))}\n`,
        );
        process.exitCode = embeddedFailureExitCode(error);
        return;
      }
      if (sentence !== undefined) {
        process.stderr.write(`${maskBinError(error, sentence)} ${DEBUG_POINTER}\n`);
        process.exitCode = embeddedFailureExitCode(error);
        return;
      }
      const hint = modelProxyHint(error);
      if (hint !== undefined) process.stderr.write(`${hint}\n`);
    }
    const rawMessage = error instanceof Error ? error.message || error.name : String(error);
    process.stderr.write(`${maskBinError(error, rawMessage)}\n`);
    process.exitCode = embeddedFailureExitCode(error);
  }
}

async function precheckCliWorkflowResumeAgents(
  args: string[],
  record: WorkflowRunRecord,
  targetCheckpoint: ReturnType<typeof workflowRunCheckpoint>,
  resumeValue: ReturnType<typeof workflowResumeValueFromArgs>,
): Promise<Awaited<ReturnType<typeof loadWorkflowAgents>>> {
  const loadedAgents = await loadWorkflowAgents(args);
  const waitStates = workflowWaitStates(record);
  const storedResumes = isJsonObject(record.input.metadata?.workflowResumes)
    ? record.input.metadata.workflowResumes
    : undefined;
  const hasStoredWaitAnswer =
    storedResumes !== undefined &&
    waitStates.some(
      (state) =>
        (typeof state.resumeKey === "string" && Object.hasOwn(storedResumes, state.resumeKey)) ||
        (typeof state.nodeId === "string" && Object.hasOwn(storedResumes, state.nodeId)),
    );
  if (waitStates.length === 0 || resumeValue !== undefined || hasStoredWaitAnswer) {
    refuseUnavailableAgents(record, loadedAgents, targetCheckpoint);
  }
  return loadedAgents;
}

let telemetryProcessCrashHooksInstalled = false;

function telemetrySurfaceForCommand(safeSubcommand: string): "worker" | "agent-server" | "cli" {
  if (
    safeSubcommand === "worker" ||
    safeSubcommand === "workers" ||
    safeSubcommand === "code-worker"
  )
    return "worker";
  if (safeSubcommand === "serve" || safeSubcommand === "dev" || safeSubcommand === "studio")
    return "agent-server";
  return "cli";
}

function installTelemetryCrashHooks(
  telemetryMod: typeof import("./telemetry/index.js"),
  subcommand: string | undefined,
): void {
  if (telemetryProcessCrashHooksInstalled) return;
  telemetryProcessCrashHooksInstalled = true;
  const safeSubcommand = telemetryMod.sanitizeCliSubcommand(subcommand);
  const surface = telemetrySurfaceForCommand(safeSubcommand);
  // Node 22 fires uncaughtExceptionMonitor for both uncaught exceptions and unhandled rejections
  // (default --unhandled-rejections=throw) without altering Node's default non-zero crash exit.
  process.on("uncaughtExceptionMonitor", (error, origin) => {
    try {
      const client = telemetryMod.getTelemetryClient({ env: process.env, version: cliVersion() });
      client.captureCrash("cli_crash", error, {
        subcommand: safeSubcommand,
        surface,
        signal: origin === "unhandledRejection" ? "unhandledRejection" : "uncaughtException",
      });
      // The crash is already on disk (captureCrash persists synchronously). This queues the rest and starts the
      // flusher when the process lives long enough; otherwise the next command's exit sends it.
      void client.flushDetached();
    } catch {
      // Never interfere with Node crash reporting.
    }
  });
}

async function withCliTelemetry(args: string[], fn: () => Promise<void>): Promise<void> {
  const startedAt = Date.now();
  const command = args[0];
  const isJsonCli = args.includes("--json");
  const telemetryMod = await import("./telemetry/index.js");
  const telemetry = telemetryMod.getTelemetryClient({
    env: process.env,
    version: cliVersion(),
    isTty: process.stdout.isTTY === true,
  });
  if (
    process.stderr.isTTY === true &&
    !isJsonCli &&
    command !== "--version" &&
    command !== "-v" &&
    command !== "version" &&
    command !== "telemetry"
  ) {
    const notice = telemetryMod.maybeConsumeFirstRunTelemetryNotice(process.env);
    if (notice !== undefined) {
      process.stderr.write(`${notice}\n`);
    }
  }
  if (telemetry.isEnabled()) {
    installTelemetryCrashHooks(telemetryMod, command);
  }
  const safeSubcommand = telemetryMod.sanitizeCliSubcommand(command);
  const surface = telemetrySurfaceForCommand(safeSubcommand);
  let threw = false;
  try {
    await fn();
  } catch (error) {
    threw = true;
    if (telemetry.isEnabled() && !telemetryMod.isExpectedCliUserError(error)) {
      telemetry.captureCrash("cli_crash", error, {
        subcommand: safeSubcommand,
        surface,
        signal: "unhandledError",
      });
    }
    throw error;
  } finally {
    if (command !== undefined && command !== "telemetry" && telemetry.isEnabled()) {
      const durationMs = Date.now() - startedAt;
      const exitCode = typeof process.exitCode === "number" ? process.exitCode : threw ? 1 : 0;
      telemetry.capture("cli_invoked", {
        subcommand: safeSubcommand,
        exit_code: exitCode,
        duration_ms: durationMs,
        duration_bucket: telemetryMod.bucketDurationMs(durationMs),
        is_json: isJsonCli,
      });
      if (safeSubcommand === "memory" && args[1] && !args[1].startsWith("-")) {
        const allowedMemoryVerbs = new Set([
          "put",
          "recall",
          "search",
          "list",
          "get",
          "forget",
          "erase",
          "delete",
          "dream",
          "export",
          "import",
          "stats",
          "inspect",
        ]);
        const verb = allowedMemoryVerbs.has(args[1].toLowerCase())
          ? args[1].toLowerCase()
          : "other";
        telemetry.capture("cli_memory_action", {
          verb,
          success: exitCode === 0,
          exit_code: exitCode,
        });
      } else if (safeSubcommand === "deploy") {
        const allowedDeployActions = new Set([
          "deploy",
          "status",
          "logs",
          "restart",
          "stop",
          "destroy",
          "list",
          "inspect",
          "rollback",
        ]);
        const rawAction = args[1] && !args[1].startsWith("-") ? args[1].toLowerCase() : "deploy";
        const action = allowedDeployActions.has(rawAction) ? rawAction : "other";
        telemetry.capture("cli_deploy_action", {
          action,
          success: exitCode === 0,
          exit_code: exitCode,
        });
      }
      await telemetry.flushDetached();
    }
  }
}

async function readEvalInputFile(filePath: string, kind: "spec" | "suite"): Promise<string> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new Error(`${kind} file not found: ${filePath}`);
    }
    throw error;
  }
}

function evalFailedCaseOutputLine(
  caseResult: EvalCaseOutcome,
  keyToMask?: string,
): string | undefined {
  if (caseResult.passed || evalCaseErrored(caseResult)) return undefined;
  const raw = typeof caseResult.output?.content === "string" ? caseResult.output.content : "";
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return undefined;
  const masked = redactWithKnownValues(withEvalKeyMasked(normalized, keyToMask));
  const truncated = cutForDisplay(masked, 240);
  return `  output: ${truncated}`;
}

/**
 * `omega <family> ... --help` for a family that needs a Future AGI account or a hosted service (hosted-help.ts): its
 * "(hosted)" lines come first, on every help page of it. A `--json` request is left alone. Defined last so
 * the line numbers above, which the docs cite, are unchanged.
 */
async function writeHostedHelpBanner(command: string, args: readonly string[]): Promise<void> {
  const own = args.includes("--") ? args.slice(1, args.indexOf("--")) : args.slice(1);
  if (!requestsHelp(own) || own.includes("--json")) return;
  const { hostedHelpBanner } = await import("./hosted-help.js");
  const { canonicalHelpNames } = await import("./help-family-filter.js");
  const banner = hostedHelpBanner(canonicalHelpNames(command).family);
  if (banner !== undefined) process.stdout.write(`${banner}\n\n`);
}
import {
  withRemoteWorkerRunAdvice,
  withWorkerRunAdvice,
  workerMissingProviderHints,
  workerProviders,
} from "./worker-provider-alias.js";
