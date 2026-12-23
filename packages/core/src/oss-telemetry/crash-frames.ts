/**
 * What a crash report may say about an error.
 *
 * The message, the causes and the grouped errors of an error can repeat what a person typed, so none of them is
 * reported. A report holds the class name of the error (Omega's, Node's or the language's own, else "Error"), its code
 * when that is one of a closed set, and the stack frames that lie in Omega's own packages. Other frames are counted.
 *
 * This file is in packages/cli/src/telemetry and in packages/core/src/oss-telemetry; a test keeps the two the same.
 */
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ownField, regExpExec, regExpTest, splitLiteral } from "../own-fields.js";

const words = (text: string): readonly string[] => text.trim().split(/\s+/u);

/** The error classes a report may name. */
export const KNOWN_ERROR_NAMES: ReadonlySet<string> = new Set(
  words(`
  Error TypeError RangeError ReferenceError SyntaxError URIError EvalError AggregateError SuppressedError
  AssertionError InternalError SystemError AbortError TimeoutError DOMException NotFoundError NotSupportedError
  NotAllowedError NotReadableError InvalidStateError InvalidCharacterError InvalidAccessError DataCloneError DataError
  EncodingError NetworkError OperationError QuotaExceededError SecurityError ZodError YAMLParseError
  ConnectTimeoutError HeadersTimeoutError BodyTimeoutError SocketError
  A2AClientError A2aUsageError AccountAuthError AdversarialVerificationExhaustedError AgentBrowserError
  AgentContractNotReadyError AgentDefinitionError AgentLoopAwaitingApproval AgentMailboxGuardError
  AgentNotDeployedError AgentProcessError AgentProcessNotFoundError AgentProcessTransitionError
  AgentReleasePromotionRefusedError AgentTeamBuilderError AgentToolOutputSchemaError AgentToolOutputValidationError
  AirtableToolError AlphaParityReceiptValidationError AnswerEvaluatorError AnswerNoOutputError AnthropicFilesError
  AnthropicMessageBatchError ArtifactFsError AsanaToolError AskAgentApprovalPending AttemptsUsageError AttioToolError
  AuctionSwarmError AutoMergingRetrieverError BambooHrToolError BedrockThinkingOnlyError BitbucketToolError
  BoxToolError BridgeCommandError BridgeDataRootEraseError BridgeProtocolError BridgeThreadConflict
  BridgeThreadStateError BrowserAttachOnlyError BrowserCdpAttachError BrowserObservationSuspendedError
  BrowserOriginPolicyError BrowserSchemaOnlyError BrowserWorkspaceBindingError BundleError CalendlyToolError
  CallLimitExceededError CapabilityPlaneFileError CdpEndpointLockUnavailableError CdpEndpointScopeError
  ChatHardBudgetExceededError ChatPlanParseError ChatSearchDeadlineError CitationBindingError ClickUpToolError
  CodaToolError CodeActError CodeInterpreterError CodeWorkerAlphaParitySpendError CodeWorkerChatRuntimeError
  CodexPreDispatchTransportError CodexTransportError CohereRerankError ComputerActionError ComputerFileTransferError
  ComputerImageScaleError ComputerUseRefusedError ConfluenceToolError ConnectorSecurityError ConnectorValidationError
  ContainerSandboxError ContextWindowExceededError ContextualChunkError ContinueFromStateError ControlPlaneError
  ControlPlaneRedirectError CorruptStoreFileError CrewTaskError DatadogToolError DatasetEvaluationError
  DatasetParseError DecisionProjectionError DeckError DeliverableError DeniedToolUnavailableError DependencyPlanError
  DeployBuildOverrideUsageError DeployNoEffectFlagError DeployProjectError DeployProtocolError
  DeployResetSettingsUsageError DeployRunStoreUsageError DeployScaleUsageError DeploymentClientError
  DeploymentPostgresError DesktopBootOvertakenError DesktopInputUnknownError DirectoryLoaderError DiscordToolError
  DocError DockerError DockerExecutableTrustError DocuSignToolError DocumentLoaderError DocumentParseError
  DreamCycleLockedError DreamingError DropboxToolError DurableRunClaimError DurableRunPausedError DynamoDbStoreError
  EmbodiedMemoryLoopError EntriesNotLoaded EnumValueError EventWorkflowError ExecutedVerificationLifecycleError
  FaissSidecarCorruptError FetchUrlRefusedError FigmaToolError FileLockTimeoutError FirestoreStoreError
  FleetClientError ForestRouterError ForgeCodegenUnparseableError ForgeNoTestsError ForgedToolCallError
  FrameworkManifestPatternError FreshdeskToolError FrontToolError FunctionalInterruptError GaiaDatasetAccessError
  GatewayClientError GatewayInsufficientCreditsError GitExecError GitHubApiError GitLabToolError
  GoalStackSnapshotError GongToolError GoogleCalendarError GoogleDocsTasksError GoogleWorkspaceError
  GraphQuestionError GreenhouseToolError GroupChatAllBidsFailedError GroupChatSelectionError HarnessOsError
  HarnessSdkError HealthWaitError HeavySwarmError HelpScoutToolError HierarchicalSwarmError HostRejectedAnswerError
  HostedRerankError HostedSandboxError HubSpotToolError HuggingFaceEmbeddingError IngestionPipelineError
  InputReleaseUnconfirmedError InputSessionLostError InputSessionReadyTimeoutError InputSessionUnavailableError
  InputSessionUsageError IntercomToolError InvalidAskPolicyError InvalidConversationScoreError
  InvalidLangGraphNamespaceError InvalidRunCurrentDateError IslandSlotCapacityError JiraToolError JsonQueryError
  JudgeCouncilAllFailedError JudgeNoOutputError KeyValueStoreError KlaviyoToolError KnowledgeGraphError
  KnownCredentialMemoryWriteRefusedError LangGraphRefusal LearnLoopEvaluationError LearnLoopInputError
  LedgerOrchestratorError LedgerRefused LegacyControlPlaneTokenSelectionError LegacyStudioExportLockError
  LinearToolError LinkedInToolError LiveContainerMissing LiveRevisionUnproven LivingTenantError LlmCompressionError
  LocalContainerMissing LocalDeployError LocalDeployKeyRefused LocalDeploySecretsRefused LocalEnvSetSettingsMalformed
  LocalLiveContainerForeign LocalRetiredContainerForeign LocalRunCountReadError LocalSecretsNeededError
  LockfileFormatError MachineError MailboxConcurrentCompactionError MailchimpToolError MaltSwarmError
  ManagedAgentError ManagedMemoryError ManagedNestedRuntimeQuarantinedError ManagedNestedRuntimeRecoveryBlockedError
  ManagedRuntimeSandboxFilesystemUnsupportedError ManagedSandboxCredentialInjectionRefusedError ManagedSandboxError
  ManagedSocietyMemberModelDenied ManagedStreamDisconnectedError ManagedStreamGapError McpHttpTransportError
  McpOAuthDiscoveryError McpOAuthError McpSamplingError McpServerNotAllowedError McpTenantForbiddenError
  MemoryChainReanchorStoreError MemoryConsolidationRollbackRefusedError MemoryConsolidationStaleError
  MemoryDocumentFormatError MemoryErasedDigestResolutionError MemoryEventLogError MemoryExtractError
  MemoryFileKeyError MemoryFileLockError MemoryGraphError MemoryIdentityRequiredError MemoryIngestError
  MemoryMgmtError MemoryOntologyError MemoryOperationChainError MemoryPromotionRefusedError MemoryPromotionStateError
  MemoryPromotionTenancyError MemoryQueryValidationError MemoryReadError MemoryReadLogEraseError
  MemoryReviewAuthorityError MemoryReviewIdentityError MemoryReviewUnauthenticatedError MemoryScopeError
  MemorySnapshotFingerprintError MemorySnapshotOrgRehomeError MemorySnapshotRestoreConflictError
  MemorySnapshotRestoreUnfencedError MemoryStoreOptionalDependencyError MemoryTemporalError MemoryTenantScopeError
  MemoryTombstoneErasedError MemoryTombstoneParkedConflictError MemoryTombstoneRestorePartialError
  MemoryTombstoneUnsupportedError MemoryWriteBlockedError MemoryWriteUnresolvedError MessageUtilityError
  MetadataExtractionError MetadataFilterError Microsoft365Error MiddlewareToolsError MiroToolError MixpanelToolError
  MixtureOfAgentsError ModelCallCountError ModelFallbackError ModelImageOutputError ModelPlannerError
  ModelProviderOperationDeadlineError ModelRequestTooLargeError ModelStreamInterruptedError ModelStreamStalledError
  ModelTokenCountUnsupportedError ModerationError ModuleScopeError MondayToolError MongoThreadStoreError
  MongoWorkflowRunStoreError MultiStepQueryEngineError MultimodalMediaError MultimodalRetrievalError
  NamedTeamConflictError NamedTeamNotFoundError NamedTeamRevisionConflictError NativeComputerUseHttpError
  NetworkBlockedError NodeBridgeMissingError NotionApiError OAuthError OAuthLoginCancelledError ObservationError
  OktaToolError OllamaEmbedError OmegaAgentCheckpointError OmegaAgentCompactionError OmegaAgentCompositionError
  OmegaAgentFlowError OmegaAgentSessionError OmegaAgentSuspension OmegaApiError OmegaAuthorizationError
  OmegaCliUsageError OmegaCodeWorkerPatchReleaseGateTransitionError OmegaDurableTaskEpochTenancyError
  OmegaExecutionCompositionParityError OmegaFinalResponseRequiredError OmegaGuardrailBlockedError
  OmegaGuardrailUnenforcedError OmegaMajorityVotingAllFailedError OmegaModelRefusalError OmegaModelSelectionError
  OmegaPauseTurnLimitError OmegaPluginDependencyLimitError OmegaResponseValidationError OmegaRunInProgressError
  OmegaRunLimitExceededError OmegaRuntimeAdapterAdmissionRequirementError OmegaSpendBudgetExceededError
  OmegaStructuredOutputError OmegaSubagentModelError OmegaSurfaceUnificationError OmegaToolUseBehaviorError
  OmegaWorkspaceApprovalCallbackError OneKeyGatewayError OneKeyGatewayNoCodeError OneKeyGatewayOutcomeUnknownError
  OneKeyGatewayRefusalError OpenAIResponsesMcpApprovalRequiredError OpenApiHttpError OrchestrationDarwinLaunchError
  OrchestrationHostError OrchestrationIpcError OrchestrationJournalError OrchestrationRunLockedError OutputParserError
  OutputParserSchemaError PagerDutyToolError PairwiseEvaluatorError PersistentResponseCacheError PgVectorStoreError
  PipedriveToolError PlatformUsageError PortHeld PostHogToolError PostgresQueryTimeoutError PostgresRecordManagerError
  PostgresStudioRunStoreError PostgresThreadStoreError PostgresWorkflowRunStoreError PostgresWorkflowStoreError
  PrivateFileScreenError PrivateFileUnsafePathError PrivateFileUnsupportedPlatformError PrivateFileWriteError
  ProcessClaimBusyError ProfileAccessDeniedError ProjectCoreAdmissionError PromotionKernelError
  PromotionLedgerPostgresStoreError PromotionLedgerSqliteStoreError PromotionRollbackError PromptCompileError
  PromptInterruptedError ProviderFileIdNotAllowedError ProviderFileReferenceError ProviderRequestRefusedError
  ProviderResolutionError PublicUrlRefusedError QdrantVectorStoreError QueryEngineError QueryFusionError
  QueryRouterError QueryTransformError QuickBooksToolError RagEvaluatorError RaptorTreeError ReActParseError
  RealityHarnessError RealtimeRoomError RealtimeTimeoutError ReconciliationError RecursiveRetrieverError
  RedditToolError RedisStoreError RedisVectorStoreError ReducedDirectoryRunStopped RefusalError ReleaseCommandFailed
  ReleaseCommandUnproven RemoteA2aConversationLimitError RemoteAgentError RemoteCapabilityError RemoteDefaultSetError
  RequestsToolError ResearchError ReservedSessionIdError ResponseSynthesisError RestCyclePlanMismatchError
  RetrievalChatEngineError RetrieverEvaluationError Retryable RevisionControlError RewindWorkspaceConfinementError
  RoundRobinSwarmTurnError RouterQueryEngineError RunContextRepairPolicyStoreMissingError
  RunRoutePolicyStoreMissingError RuntimeAdapterCallError RuntimeAdapterDispatchRefusedError SaasDocumentLoaderError
  SalesforceToolError SandboxError SandboxExecutedVerificationInconclusiveError SandboxProtectedPathMutationError
  SandboxShellError SbomError ScheduleRefusedError ScopedSessionStateError SecretBrokerError SecretReadBoundExceeded
  SelfCorrectingQueryEngineError SemanticResponseCacheError SendGridToolError SentenceWindowError SentryToolError
  SerpSearchError ServeProjectCoreRefusal ServeTokenError ServiceNowToolError SessionWorkspaceError
  SharedMemoryPlaneError SheetError ShellJobError ShellSessionError ShopifyToolError SimulationUserMessageTooLongError
  SiteError SkillArtifactSnapshotError SlackApiError SlashQuestionCancelled SmartsheetToolError SocietyDispatchError
  SocietyPlanRejectedError SocietyPostgresStoreError SocietyRunBudgetSpentError SocietySchedulerError
  SocietySpendBudgetError SocietySqliteStoreError SocietyTokenBudgetExceededError SocietyVerifyUnconfinedValueError
  SqlConnectorError SqlQuestionError SqlTableRetrievalError SqliteRecordManagerError SqliteThreadStoreError
  StoreFileRefusedError StoreKeyError StripeToolError StudioApprovalDispatchMismatch StudioBoundaryRefusal
  StudioClientError StudioCronError StudioDevSeedRefused StudioEntryLoadFailure StudioEvaluatorError
  StudioIpcReplyNotSentError StudioMaskKeyError StudioNoCredentialError StudioProtocolError StudioRunCancelled
  StudioRunOwnershipLost StudioRunResultTooLargeError StudioRunStoreUrlError StudioSchemaError
  StudioStoppedWhileToolWaited StudioStoreChangedError StudioStreamIdle StudioStreamRefused
  StudioTypeScriptNodeVersionRefusal StudioWorkerExited SubQuestionEngineError SummaryBufferThreadStoreError
  SupabaseToolError SwarmActiveAgentConflictError SwarmRouterError SyntheticQaError SyscallDenied SyscallError
  TarError TaskTreeBudgetSpentError TemporalEnvelopeStaleError TenantLeaseError
  TerminalBenchDockerVerificationInconclusiveError TodoistToolError TombstoneSidecarDamagedError
  TombstoneSidecarLinkedError ToolFormatUnsupportedError ToolInputValidationError ToolMediaAdmissionRejectedError
  ToolPermissionRequiredError ToolRequiredResultMediaMissingError ToolSuspension ToolTimeoutError TrajectHttpError
  TranscriptLoaderError TrelloToolError TuiCorpusLeaseFenceError TwilioToolError TypeformToolError
  UnannotatedToolRefusedError UnderstandingNoOutputError UnknownProviderNameError UnreadableOptionError
  UnsafeSearchRegexError VercelToolError VertexVectorSearchRequestError VizError WebSearchAttemptsError
  WebSiteLoaderError WebSocketProtocolError WebflowToolError WholeStoreDreamRollbackConflict WideResearchNoOutputError
  WordPressToolError WorkAgentError WorkQueueError WorkQueueLeaseExpiredError WorkQueueStaleLeaseError
  WorkQueueUnknownLeaseError WorkflowApprovalBindingError WorkflowApproverRefusedError WorkflowBreakpointError
  WorkflowCheckpointEncryptionError WorkflowChildPersistenceError WorkflowChildRunLimitError
  WorkflowChildSessionMismatchError WorkflowCommandError WorkflowDecisionError WorkflowForkError
  WorkflowForkStateError WorkflowGraphChangedError WorkflowHandoffRoutingError WorkflowInterruptError
  WorkflowInterruptSignal WorkflowNodeTimeoutError WorkflowParentCommandError WorkflowRunClaimError
  WorkflowSendLimitError WorkflowStateUpdateError WorkflowStepHookError WorkflowStepLimitError WorkflowThreadBusyError
  WorkflowThreadLifecycleUnsupportedError WorkspaceIndexTooLargeError XToolError XeroToolError YouTubeToolError
  ZendeskToolError ZohoCrmToolError ZoomToolError
`),
);

const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set([
  ...Object.keys(os.constants.errno),
  ...words(`
    ENOTFOUND EAI_AGAIN EAI_FAIL EAI_NONAME ABORT_ERR MODULE_NOT_FOUND ERR_ACCESS_DENIED ERR_ASSERTION
    ERR_BUFFER_OUT_OF_BOUNDS ERR_CHILD_PROCESS_STDIO_MAXBUFFER ERR_DLOPEN_FAILED ERR_ENCODING_INVALID_ENCODED_DATA
    ERR_FS_FILE_TOO_LARGE ERR_HTTP_HEADERS_SENT ERR_ILLEGAL_CONSTRUCTOR ERR_INVALID_ARG_TYPE ERR_INVALID_ARG_VALUE
    ERR_INVALID_CHAR ERR_INVALID_RETURN_VALUE ERR_INVALID_STATE ERR_INVALID_THIS ERR_INVALID_URL ERR_IPC_CHANNEL_CLOSED
    ERR_METHOD_NOT_IMPLEMENTED ERR_MISSING_ARGS ERR_MODULE_NOT_FOUND ERR_OUT_OF_RANGE ERR_PACKAGE_PATH_NOT_EXPORTED
    ERR_REQUIRE_ASYNC_MODULE ERR_REQUIRE_ESM ERR_SERVER_ALREADY_LISTEN ERR_SERVER_NOT_RUNNING ERR_SOCKET_BAD_PORT
    ERR_SOCKET_CLOSED ERR_SQLITE_ERROR ERR_STREAM_DESTROYED ERR_STREAM_PREMATURE_CLOSE ERR_STREAM_WRITE_AFTER_END
    ERR_STRING_TOO_LONG ERR_TLS_CERT_ALTNAME_INVALID ERR_UNHANDLED_ERROR ERR_UNHANDLED_REJECTION
    ERR_UNKNOWN_FILE_EXTENSION ERR_UNSETTLED_TOP_LEVEL_AWAIT ERR_UNSUPPORTED_DIR_IMPORT ERR_UNSUPPORTED_ESM_URL_SCHEME
    ERR_USE_AFTER_CLOSE ERR_WORKER_OUT_OF_MEMORY MODEL_STREAM_INTERRUPTED MODEL_STREAM_STALLED UND_ERR_ABORTED
    UND_ERR_BODY_TIMEOUT UND_ERR_CONNECT_TIMEOUT UND_ERR_HEADERS_TIMEOUT UND_ERR_SOCKET
  `),
]);
const OMEGA_ERROR_CODE = /^OMEGA_[A-Z0-9_]{1,60}$/u;

/** Omega's packages: the published one and the workspace packages. */
const OMEGA_PACKAGES: ReadonlySet<string> = new Set([
  "@future-agi/omega",
  ...words(`
    agent-harness agent-server bench bridge-runtime-node browser-tools-provider cli code-worker-adapter
    computer-use-provider core gateway hub langchain-adapter managed-client memory model-chat-provider
    model-provider-adapter model-response-provider realtime-adapter realtime-room-provider realtime-soniox-provider
    realtime-telephony-provider realtime-web-provider robotics-adapter robotics-ros2-provider sandbox-hosted-provider
    sdk studio-adapter-bridge studio-adapter-omega-agents studio-protocol studio-ui studio workflow-graph-provider
    workflow-local-provider workflow-runtime-adapter
  `).map((name) => `@omega/${name}`),
]);

const MESSAGE_NOT_SENT = "message not sent";
const MAX_RAW_CHARS = 65_536;
const MAX_LINE_CHARS = 1_000;
const MAX_LINES = 200;
const MAX_FRAMES = 20;
const MAX_STACK_CHARS = 3_800;
const FRAME_LINE = /^\s*at\s/u;
// The place at the end of a V8 stack line: an absolute path or a file URL without a host, then line and column.
const FRAME_PLACE =
  /^\s*at (?:async )?(?:.*\()?((?:file:\/\/\/|\/(?!\/)|[A-Za-z]:[\\/])[^()]*):(\d{1,7}):(\d{1,7})\)?$/u;
const PACKAGE_FILE =
  /^(?:[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]{0,99}\/){0,12}[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]{0,99}$/u;
const SENT_MESSAGE = /^message not sent(?: \(([A-Z0-9_]{1,66})\))?$/u;
const SENT_HEADER = /^([A-Za-z0-9]{1,100})(?: \[([A-Z0-9_]{1,66})\])?$/u;
const SENT_FRAME = /^ {4}at (@[a-z-]{1,20}\/[a-z0-9-]{1,40})\/([^:\s]{1,400}):\d{1,7}:\d{1,7}$/u;
const SENT_COUNT = /^ {4}\(\d{1,5} other frames?\)$/u;

/** What is reported about one error. */
export interface CrashFacts {
  readonly name: string;
  readonly code?: string;
  /** Fixed words, with the code of the error when it has a known one. */
  readonly message: string;
  /** The name and code, then one line per own frame, then the number of other frames. */
  readonly stack: string;
  /** What groups the same crash: name, code and the first own frames, with their lines (a bundle has few files). */
  readonly signature: string;
}

/** The class name when it is one a report may name, else "Error". */
export function crashErrorName(name: unknown): string {
  return typeof name === "string" && KNOWN_ERROR_NAMES.has(name) ? name : "Error";
}

/** The code when it is in the closed set or has the form of Omega's own codes. */
export function crashErrorCode(code: unknown): string | undefined {
  if (typeof code !== "string") return undefined;
  return KNOWN_ERROR_CODES.has(code) || regExpTest(OMEGA_ERROR_CODE, code) ? code : undefined;
}

/** Whether a text is the fixed text that stands for a message. */
export function isCrashMessage(text: string): boolean {
  const found = regExpExec(SENT_MESSAGE, text);
  return found !== null && (found[1] === undefined || crashErrorCode(found[1]) !== undefined);
}

/** Whether every line of a stack is one that this file writes. */
export function isCrashStack(text: string): boolean {
  const [header = "", ...lines] = splitLiteral(text, "\n");
  const found = regExpExec(SENT_HEADER, header);
  if (found === null || !KNOWN_ERROR_NAMES.has(found[1]!)) return false;
  if (found[2] !== undefined && crashErrorCode(found[2]) === undefined) return false;
  if (lines.length > MAX_FRAMES + 1) return false;
  return lines.every((line) => {
    if (regExpTest(SENT_COUNT, line)) return true;
    const frame = regExpExec(SENT_FRAME, line);
    return frame !== null && OMEGA_PACKAGES.has(frame[1]!) && regExpTest(PACKAGE_FILE, frame[2]!);
  });
}

/** `@omega/cli/dist/x.js` for a file that exists in one of Omega's packages, else undefined. */
export function omegaPackageFile(place: string): string | undefined {
  try {
    const file = path.normalize(place.startsWith("file:") ? fileURLToPath(place) : place);
    // No network share: looking at one would connect to it.
    if (!path.isAbsolute(file) || file.startsWith("\\\\") || !existsSync(file)) return undefined;
    for (
      let dir = path.dirname(file);
      path.basename(dir) !== "node_modules";
      dir = path.dirname(dir)
    ) {
      const manifest = path.join(dir, "package.json");
      if (existsSync(manifest)) {
        const name = ownField(JSON.parse(readFileSync(manifest, "utf8")) as unknown, "name");
        if (typeof name === "string") {
          const inside = splitLiteral(path.relative(dir, file), path.sep).join("/");
          if (!OMEGA_PACKAGES.has(name) || inside.length > 400) return undefined;
          if (!regExpTest(PACKAGE_FILE, inside)) return undefined;
          return `${name}/${inside}`;
        }
      }
      if (path.dirname(dir) === dir) return undefined;
    }
  } catch {
    // A file that cannot be read is not one of Omega's.
  }
  return undefined;
}

function factsOf(
  name: string,
  code: string | undefined,
  frames: readonly string[],
  others: number,
): CrashFacts {
  const label = code === undefined ? name : `${name} [${code}]`;
  const count =
    others === 0 ? [] : [`    (${Math.min(others, 99_999)} other frame${others === 1 ? "" : "s"})`];
  return {
    name,
    ...(code === undefined ? {} : { code }),
    message: code === undefined ? MESSAGE_NOT_SENT : `${MESSAGE_NOT_SENT} (${code})`,
    stack: [label, ...frames, ...count].join("\n"),
    signature: [label, ...frames.slice(0, 3)].join("|"),
  };
}

function readFrames(stack: string): { readonly frames: string[]; readonly others: number } {
  const frames: string[] = [];
  let others = 0;
  let size = 0;
  // The frames are at the end, after the message.
  for (const line of splitLiteral(stack.slice(-MAX_RAW_CHARS), "\n").slice(-MAX_LINES)) {
    const text = line.slice(0, MAX_LINE_CHARS).trimEnd();
    if (!regExpTest(FRAME_LINE, text)) continue;
    const place = frames.length < MAX_FRAMES ? regExpExec(FRAME_PLACE, text) : null;
    const file = place === null ? undefined : omegaPackageFile(place[1]!);
    const frame = file === undefined ? "" : `    at ${file}:${place![2]!}:${place![3]!}`;
    if (frame === "" || size + frame.length > MAX_STACK_CHARS) {
      others += 1;
    } else {
      frames.push(frame);
      size += frame.length;
    }
  }
  return { frames, others };
}

function fieldOf(error: unknown, key: "name" | "message" | "stack"): string {
  try {
    const value: unknown = error instanceof Error ? error[key] : ownField(error, key);
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
}

/** What to report about a thrown value. `code` is for a caller that knows the code of the failure. */
export function crashFacts(error: unknown, code?: unknown): CrashFacts {
  const message = fieldOf(error, "message");
  let stack = fieldOf(error, "stack");
  // The stack begins with the message, and a line of that can look like a frame.
  const start = message.length === 0 ? -1 : stack.indexOf(message);
  if (start !== -1) stack = stack.slice(start + message.length);
  const { frames, others } = readFrames(stack);
  let own: unknown;
  try {
    own = ownField(error, "code");
  } catch {
    // A code that cannot be read is none.
  }
  return factsOf(
    crashErrorName(fieldOf(error, "name")),
    crashErrorCode(code) ?? crashErrorCode(own),
    frames,
    others,
  );
}

/**
 * What to report from the texts of a report that something else wrote: an older version, or the Studio page. A report in
 * today's form stays as it is. Of any other, the name and the number of frames are kept.
 */
export function storedCrashFacts(name: unknown, message: unknown, stack: unknown): CrashFacts {
  const sentCode =
    typeof message === "string" && isCrashMessage(message)
      ? regExpExec(SENT_MESSAGE, message)?.[1]
      : undefined;
  const lines = typeof stack === "string" ? splitLiteral(stack.slice(-MAX_RAW_CHARS), "\n") : [];
  if (typeof stack === "string" && isCrashStack(stack)) {
    const frames = lines.filter((line) => regExpTest(SENT_FRAME, line));
    const count = regExpExec(/\d+/u, lines.find((line) => regExpTest(SENT_COUNT, line)) ?? "");
    return factsOf(crashErrorName(name), sentCode, frames, count === null ? 0 : Number(count[0]));
  }
  const others = lines.filter((line) => regExpTest(FRAME_LINE, line.slice(0, MAX_LINE_CHARS)));
  return factsOf(crashErrorName(name), sentCode, [], others.length);
}
