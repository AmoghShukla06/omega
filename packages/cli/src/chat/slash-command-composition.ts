import { runAsSessionSpend } from "./turn-cost.js";
import { emptyTurnOutcomes } from "./turn-outcomes.js";
import { randomUUID } from "node:crypto"; import { fencedJsonString } from "@omega/memory";
import { ownField } from "../own-fields.js";
import { APPROVAL_HIDDEN_TEXT_WARNING, hasHiddenApprovalText, sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";
import {
  estimateContextTokens, generateViaStream, modelContextWindow, ORGANIZED_COMPACTION_PINNED_METADATA_KEY,
  planContextCompaction, renderCompactionTranscript, reportedUsageForSpendResponse, spendBudgetLedgerForProvider,
  toolMemoryRecord, traceEvent
} from "@omega/core";
import type {
  DurableRunRecord,
  DurableRunStore,
  InMemoryTraceSink,
  JsonObject,
  JsonValue,
  LocalSandbox,
  MemoryStore,
  Message,
  ModelProvider,
  ModelUsage,
  OmegaAgent,
  OmegaApp,
  RunOutput,
  ToolDefinition,
  ToolResult
} from "@omega/core";
import type { ConnectVendor } from "../connect/store.js";
import { resolveConnectBackend } from "../connect/backend.js";
import { clientModelTotalTimeoutMs } from "../model-total-timeout.js";
import type { ChatMemoryBlockSendSetting } from "./memory-block-send.js";
import type { CognitionClassification } from "../chat-cognition-header.js";
import type { ChatSentinel } from "../chat-sentinel.js";
import { buildHandoffReceipt } from "./handoff-surface.js";
import {
  inspectChatM1ReleasePackageProofArtifact,
  inspectChatM1ReleaseRunArtifact,
  persistChatM1ReleasePackageProofArtifact,
  persistChatM1ReleaseRunArtifact
} from "./m1-release-acceptance.js";
import { buildM1Readiness } from "./readiness-surface.js";
import { createAuthSlashCommands } from "./auth-surface.js";
import { createHealthSlashCommands } from "./health-surface.js";
import type { SocietyLaneTreeSummary } from "./society-lane-tree.js";
import type { ChatDebugFailure, ChatShellReadinessFailure, ChatUsageStatusInput } from "./status-formatters.js";
import { createCapabilitySlashCommands } from "./capability-surface.js";
import { createRealtimeSlashCommand } from "./realtime-surface.js";
import { createModelSlashCommands, type ChatModelSwitchResult, type ChatRequestedModelSlot } from "./model-surface.js";
import { runFeaturesCommand } from "../features/feature-slash.js";
import { registerChatWorkflowRuntimeProvider } from "./workflow-runtime-provider.js";
import type { ChatToolSurface } from "./tool-surface.js";
import type { ChatSurfaceCommand } from "./command-palette.js";
import { resolveChatLocale } from "./locale.js";
import { createWorkflowRouteSlashCommand } from "./workflow-route-surface.js";
import type { ChatWorkflowRouteOverride } from "./workflow-route-override.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import { createConfigSafetySlashCommands } from "./config-surface.js";
import { createSessionsSlashCommand } from "./sessions-surface.js";
import { createClearSlashCommand } from "./clear-surface.js";
import { createDiffSlashCommand } from "./diff-surface.js";
import { createRunSummarySlashCommand } from "./run-summary-surface.js";
import { createCopySlashCommand } from "./copy-surface.js";
import { createPasteSlashCommand, type ChatClipboardReader } from "./paste-surface.js";
import { createLastResponseSlashCommand } from "./last-response-surface.js";
import { createCostSlashCommand } from "./cost-surface.js";
import { createWorkflowModeSlashCommands } from "./workflow-mode-surface.js";
import { createLocalWorkflowSlashCommands } from "./local-workflow-surface.js";
import { createPromptWorkflowSlashCommands } from "./prompt-workflow-surface.js";
import type { IndependentReviewRunner } from "./independent-review.js";
import { createEvalSlashCommands } from "./eval-surface.js";
import { createForgeSlashCommands, forgeToolInventoryRows } from "./forge-surface.js";
import { createTourSlashCommands } from "./tour-surface.js";
import {
  createOnboardingSlashCommands,
  onboardingWizardActiveStep,
  type OnboardingWizardInput
} from "./onboarding-wizard.js";
import type { ChatBrowserOriginPolicy } from "./browser-origin-policy.js";
import { createBrowserSlashCommands, type ChatBrowserProfileControl, type ChatBrowserTakeover } from "./browser-surface.js";
import { createContextSlashCommands } from "./context-surface.js";
import { createOperatorControlSlashCommands } from "./operator-controls-surface.js";
import { createSideQuestionSlashCommand, runSideQuestionTurn } from "./side-question-surface.js";
import { createTerminalPreferenceSlashCommands } from "./terminal-preferences-surface.js";
import { createSafetyControlSlashCommands } from "./safety-controls-surface.js";
import { createFeedbackSlashCommand } from "./feedback-surface.js";
import { createPrivacySlashCommand } from "./privacy-surface.js";
import { createExternalPlatformSlashCommands } from "./external-platform-surface.js";
import { createAgentControlSlashCommand } from "./agent-control-surface.js";
import { createProcessSlashCommand } from "./process-surface.js";
import { createNewChatSlashCommand } from "./new-chat-surface.js";
import { createRewindRedoHandler, createRewindSlashCommand } from "./rewind-surface.js";
import { rewindCheckpointStoreForApp, type RewindCheckpointStore } from "./rewind-checkpoints.js";
import { createHistoryCharCount, type HistoryCharCount } from "./tui/history-char-count.js";
import { CHECKPOINT_SOURCE_METADATA_KEY, CHECKPOINT_SOURCE_METADATA_VALUE } from "./turn-checkpoint.js";
import { createRetrySlashCommand } from "./retry-surface.js";
import { createSessionLifecycleSlashCommands } from "./session-lifecycle-surface.js";
import { createFreshStartSlashCommand } from "./fresh-start-surface.js";
import { createEditHistorySlashCommands } from "./edit-history-surface.js";
import path from "node:path";
import { chatScopeMemoryBlockReader, createMemoryTransparencySlashCommand } from "./memory-transparency-surface.js";
import { createDreamSlashCommand } from "./dream-slash-command.js";
import { createEvolveSlashCommand } from "./evolve-slash-command.js";
import type { LivingMemoryCoordinator } from "./living-memory-bridge.js";
import type { McpSmartRoutingPlan } from "./mcp-tool-selection.js";
import {
  createTrajectDbBridge,
  createTrajectDbSlashCommand,
  type TrajectDbBridge
} from "./trajectdb-bridge.js";
import type { VerifyTreeController } from "./verify-tree.js";
import { createTeamSlashCommands } from "./team-surface.js";
import { createBackgroundLaneSlashCommands } from "./background-lane-surface.js";
import type { OrchestrationRunRegistry } from "./orchestration-script-registry.js";
import { createOrchestrationScriptSlashCommands } from "./orchestration-script-slash.js";
import { createTaskTreeSlashCommand } from "./task-tree-surface.js";
import { createClaimsSlashCommand } from "./claims-surface.js";
import { createPrefixedIdentifier } from "../identifiers.js";
import { createPlanSlashCommand } from "./plan-surface.js";
import { adoptChatPlanFile, ensureChatPlanContext } from "./plan-file.js";
import { createWhySlashCommand } from "./why-surface.js";
import { COMPACT_HELPER_INSTRUCTIONS, COMPACT_KEPT_TURNS, COMPACT_TOO_SHORT_REASON, COMPACT_TRANSCRIPT_HEADER, type ChatCompactReceipt, buildCompactPrompt, buildCompactReceipt, compactArgsForModel, compactFoldedTurnsText, compactKeepRecentMessages, compactSpanTooShort, compactTooShortReceipt, estimateCompactionOnLiveHistory, landCompactionOnLiveHistory, splitCompactionTurns } from "./compact-surface.js";
// W2-01 — anti-stale summary framing + the persisted auto-compaction opt-in behind `/compact --auto`.
import { COMPACT_SUMMARY_FENCE_HEADER, COMPACT_SUMMARY_HEADER, autoCompactOptInFilePath, autoCompactPreferencesUnreadable, autoCompactSavedOptIn, autoCompactionThresholdsFor, loadAutoCompactOptIn, saveAutoCompactOptIn } from "./auto-compaction.js"; import { compactionSummaryMetadata, opensTranscriptTurn, turnsFoldedBy } from "./transcript-turns.js";
import {
  CHAT_AGENT_ID,
  chatAgent,
  latestAssistantMessageText,
  nthLatestAssistantMessageText,
  resolveMemoryStorePath
} from "./agent-runtime.js";
import { countTurns, resolveSessionStorePath, persistTaskTreeReceipts, persistTranscript, persistSessionTitle } from "./session-controls.js";
import { resolveChatStateDirectory } from "./state-directory.js";
import { liveChatSessionRef, switchLiveChatSession } from "./session-switch.js";
import type { ChatTerminalInputLayer } from "./terminal-input-layer.js";
import { resolveNewChatResetTarget, type NewChatResetTarget } from "./new-chat-reset-target.js";
import type { ChatSessionRealtimeAttachment } from "./session-controls.js";
import type { ChatBackgroundRuntime } from "./background-runtime.js";
import type { ChatBackgroundTask } from "./background-tasks.js";
import { taskSourcesFromTools, type ChatTaskSource } from "./task-source.js";
import {
  appendTaskTreeReceiptsFromToolResults,
  type ChatTaskTreeReceiptRecord,
} from "./task-tree-receipts-tool.js";
import type {
  TaskTreeOperatorDriveReceipt,
  TaskTreeOperatorDriveRequest,
  TaskTreeOperatorDriveResult,
  TaskTreeOperatorRunReceipt,
  TaskTreeOperatorRunRequest,
  TaskTreeOperatorRunRoute,
  TaskTreeOperatorRunResult,
} from "./task-tree-surface.js";
import type { ChatActiveTurnQueueMutationReceipt, ChatActiveTurnQueueSnapshot } from "./active-turn-command-queue.js";
import { emptyChatActiveTurnQueueSnapshot } from "./active-turn-command-queue.js";
import { chatSubagentsFor } from "./workspace-subagents.js";
import { CHAT_DENIED_COMMANDS, CHAT_FORBIDDEN_PATHS } from "./sandbox-policy.js";
import type { ChatConfig, ChatMcpServerConfig } from "./config.js";
import type { ChatPinnedContext } from "./context-files.js";
import { handleListCommand } from "./context-files.js";
import { handleQuickShell } from "./input-workflow.js";
import type { ChatInputCostPreview } from "./input-cost-preview.js";
import type { ChatOperatorState, ChatPermissionMode } from "./operator-state.js";
import {
  CHAT_PERMISSION_MODES,
  chatRichEnabled,
  describePermissionMode,
  hiddenFullAccessRefusal,
  isHiddenFullAccessAlias,
  normalizePermissionMode,
  operatorSnapshot
} from "./operator-state.js";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import type { PrSlashCommandInput } from "./pr-surface.js";
import type { ChatProjectInstructionStatus } from "./project-instructions.js";
import { directoryTrustAllowsRelaxations } from "./directory-trust.js";
import type { ChatHealthRuntime } from "./health-runtime.js";
import type { ChatPendingBackgroundMerge } from "./background-merge-receipt.js";
import { createChatMcpClient, type ChatMcpBridgeDiagnostic } from "./mcp-bridge.js";
import { chatProviderBackendId } from "./provider-catalog.js";
import { inspectSetupStoredCredentials } from "./setup-credentials.js";
import { createChatSlashRuntime, savedWorkflowTokenReserved, type ChatSlashRuntime, type ChatSlashRuntimeContext } from "./slash-command-runtime.js";
import type { ChatBuiltinSlashCommandRegistrationInput } from "./slash-command-registration.js";
import type { ChatCommandIo, ChatEditDelta } from "./types.js";
import { contentToText, valueAfter, writeOut } from "./utils.js";
import { hasInteractiveApprovalInput, quickShellEscalation, requestChatConfirmation } from "./approval-gate.js";
import { createDirectoryTrustLineCommand } from "./directory-trust-line-command.js";
import { createCdSlashCommand } from "./cd-surface.js";
import { createShareSlashCommand } from "./share-surface.js";
import { confirmAddressed, withControlPrompt } from "./terminal-io.js";
import { chatEffortRouteFor, isEchoEffortRoute, type ChatEffortRoute } from "./model-effort-profile.js";

export type ChatSlashContext = ChatSlashRuntimeContext;

/** the live route a chat surface is serving: backend and provider name. */
export interface ChatActiveRoute {
  readonly backend: string;
  readonly provider: string;
}

export interface ChatSlashCompositionInput {
  readonly args: readonly string[];
  readonly cfgArgs: readonly string[];
  readonly io: ChatCommandIo;
  readonly promptIo: ChatCommandIo;
  readonly json: boolean;
  readonly isTty: boolean;
  readonly usingReadline: boolean;
  /** Which layer reads keystrokes; the Ink TUI passes "ink" (OMEGA-QA-042). */
  readonly inputLayer?: ChatTerminalInputLayer;
  /**
   * The commands the calling surface runs itself (the full-screen TUI passes its own commands), so
   * `/help all` lists them and `/help <name>` describes them in that surface's words.
   */
  readonly surfaceCommands?: readonly ChatSurfaceCommand[];
  readonly pr?: PrSlashCommandInput;
  readonly rich: boolean;
  readonly activityIndicatorEnabled?: boolean;
  readonly workspaceRoot: string;
  readonly projectId: string;
  /** The chat user (`--user`); absent names no user. */
  readonly userId?: string;
  readonly sessionId: string;
  readonly config: ChatConfig;
  /** The policy the tool runtime resolved once; `/browser` shows this object, never a re-read of `config`. */
  readonly browserOriginPolicy: ChatBrowserOriginPolicy;
  readonly provider: ModelProvider;
  readonly getProvider?: () => ModelProvider;
  /**
   * Resolve the compaction fast-tier model without changing the active answer route. `refused` says why it may not or
   * cannot be used; undefined means this session keeps compaction on the active route.
   */
  readonly resolveCompactionProvider?: (model: string) => Promise<{ readonly model: string; readonly provider: ModelProvider } | { readonly refused: string } | undefined>;
  /**
   * the route serving the next turn as it is NOW: the backend and the provider NAME (`ollama`, not
   * the model id). A live `/model` switch changes it; `/status`, `/config`, `/doctor`, `/model` and `/login`
   * read it. Absent ⇒ the startup `--backend` (line mode, whose vendor never changes mid-session).
   */
  readonly getActiveRoute?: () => ChatActiveRoute;
  readonly getShellReadinessFailure?: () => ChatShellReadinessFailure | undefined;
  readonly chatVendor: ConnectVendor | undefined;
  readonly app: OmegaApp;
  readonly tools: readonly ToolDefinition[];
  readonly mcpToolNames: ReadonlySet<string>;
  readonly mcpNotes: readonly string[];
  readonly mcpDiagnostics?: readonly ChatMcpBridgeDiagnostic[];
  /** f0000 — the configured MCP servers as they are NOW (a `/mcp add` mid-session); absent ⇒ `config`'s. */
  readonly getMcpServers?: () => readonly ChatMcpServerConfig[];
  /** f0000 — the per-server bridge outcomes as they are NOW (after a `/mcp reconnect`); absent ⇒ `mcpDiagnostics`. */
  readonly getMcpDiagnostics?: () => readonly ChatMcpBridgeDiagnostic[];
  /** Omega MCP v3.1 smart tool routing plan reader (progressive deferLoading + token savings). */
  readonly getMcpSmartRouting?: () => McpSmartRoutingPlan | undefined;
  /** Native OMEGA-VERIFY-TREE controller for `/verify [off|fast|deep|status]` and `/status`. */
  readonly verifyTree?: VerifyTreeController;
  /** Session-granted or contacted `web_fetch` egress hosts shown by `/permissions` (active route AC3). */
  readonly getEgressHosts?: () => readonly string[];
  /** Source-tagged egress host entries shown by `/permissions` and `/permissions --json` (active route AC3). */
  readonly getEgressHostEntries?: () => readonly import("./status-formatters.js").EgressHostEntry[];
  /** Native TrajectDB closed-loop bridge for `/trajectdb` (`/traces`) and `/status`. */
  readonly trajectDb?: TrajectDbBridge;
  /** Living Memory coordinator for `/memory`, `/dream` synergy, and `/status`. */
  readonly livingMemory?: LivingMemoryCoordinator;
  /** DEFECT C — the live browser take-over handle, when this surface owns a browser provider. */
  readonly getBrowserTakeover?: () => ChatBrowserTakeover | undefined;
  /** Persistent browser profile controls, when configured for this session. */
  readonly getBrowserProfile?: () => ChatBrowserProfileControl | undefined;
  readonly mentionSandbox: LocalSandbox;
  readonly previewInputCost?: (input: string) => Promise<ChatInputCostPreview | undefined>;
  readonly memory: MemoryStore;
  readonly operatorState: ChatOperatorState;
  readonly sessionStore: DurableRunStore;
  readonly sessionRecord: DurableRunRecord;
  readonly history: Message[];
  /** Incremental character accounting for the live transcript HUD. */
  readonly historyCharCount?: HistoryCharCount;
  readonly restoredInputHistoryEntries: number;
  readonly sessionCost: import("./turn-cost.js").ChatSessionCost;
  readonly getChatUsageAccounting?: (() => import("./session-controls.js").ChatUsageAccounting | undefined) | undefined;
  readonly resetChatUsageAccounting?: (() => void) | undefined;
  readonly restoreChatUsageAccounting?: ((usage: import("./session-controls.js").ChatUsageAccounting | undefined) => void) | undefined;
  readonly sentinel: ChatSentinel;
  readonly sentinelTokenBudget: number | undefined;
  readonly sentinelCostBudgetUsd: number | undefined;
  readonly maxRetries: number;
  readonly getActiveTurnQueueSnapshot?: () => ChatActiveTurnQueueSnapshot;
  readonly removeActiveTurnQueueItem?: (id: number) => ChatActiveTurnQueueMutationReceipt;
  readonly editActiveTurnQueueItem?: (id: number, text: string) => ChatActiveTurnQueueMutationReceipt;
  readonly moveActiveTurnQueueItem?: (id: number, position: number) => ChatActiveTurnQueueMutationReceipt;
  readonly clearActiveTurnQueue?: () => ChatActiveTurnQueueMutationReceipt;
  readonly restoreActiveTurnQueue?: (value: unknown) => number;
  readonly learningEnabled: boolean; /** SW-TOOLS-11: the learned skills and runbooks this session loaded, as line-mode `/skills` lists them. */ readonly learnedSkillRows?: () => readonly string[];
  readonly rsiEnabled: boolean;
  readonly flagshipOrgans: boolean;
  readonly forgeEnabled: boolean; readonly forgeTools?: readonly string[]; // createChatOmegaRuntime's forgeTools, for /forge
  readonly preactionDeny: boolean;
  readonly editUndoStack: ChatEditDelta[];
  readonly editRedoStack: ChatEditDelta[];
  /** Monotonic cursor for bounded edit history; falls back to the array length for line-mode callers. */
  readonly getEditStackSize?: () => number;
  /** Reset the monotonic cursor when the owning TUI clears bounded edit history. */
  readonly onClearEditUndoStack?: () => void;
  readonly rewindCheckpoints?: RewindCheckpointStore;
  /** Called after `/rewind` rewinds turns or restores files so TUI-local edit undo stacks stay in sync (SC-001). */
  readonly onRewind?: (event: { readonly remainingTurns: number; readonly removedTurns: number; readonly filesRestored: boolean }) => void;
  /** Invalidate provider usage after a command replaces or folds the live history. */
  readonly invalidateContextLedger?: () => void;
  readonly backgroundRuntime: ChatBackgroundRuntime;
  /** the session's live orchestration-script runs for `/scripts`; absent when orchestration scripts are off. */
  readonly getOrchestrationRuns?: () => OrchestrationRunRegistry | undefined;
  readonly backgroundTasks: readonly ChatBackgroundTask[];
  /** External issue trackers surfaced by `/tasks` alongside native background lanes. */
  readonly taskSources?: readonly ChatTaskSource[];
  /** Local society lane counts for the `/framework` society line. Absent ⇒ that line is unchanged. */
  readonly getSocietyLanes?: () => SocietyLaneTreeSummary | undefined;
  readonly taskTreeReceipts: readonly ChatTaskTreeReceiptRecord[];
  readonly pinnedContexts: ChatPinnedContext[];
  readonly persistPinnedContexts?: () => Promise<void>;
  readonly healthRuntime: Pick<
    ChatHealthRuntime,
    "buildPassiveRealtimeStatus" | "buildHealthSnapshot" | "healthRefFromSnapshot" | "buildContextSnapshot" | "realtimeHealthFromStatus"
  >;
  readonly getModel: () => string;
  /**
   * The effort route of the model the session is on (vendor, auth, base URL) for `/effort`, `/fast` and
   * `/config effort=|fast=`. Absent: built from the model, the provider id, the live route's provider and the
   * process environment, with the auth mode unknown.
   */
  readonly getEffortRoute?: () => ChatEffortRoute | undefined;
  readonly requestedModel?: ChatRequestedModelSlot;
  readonly autoModel?: {
    readonly get: () => boolean;
    readonly set: (enabled: boolean) => void;
  };
  readonly setModel: (model: string) => void;
  readonly getActiveProviderId: () => string;
  readonly setActiveProviderId: (providerId: string) => void;
  readonly prepareProvider?: (provider: ModelProvider) => ModelProvider;
  readonly setProvider?: (provider: ModelProvider) => void;
  /** Live controllers route model mutation through their revision-owned provider binder. */
  readonly switchModel?: (target: string) => Promise<ChatModelSwitchResult>;
  readonly getAgent: () => OmegaAgent; readonly getMemoryBlockSend?: () => ChatMemoryBlockSendSetting; // whether each turn sends the project blocks, and the cap
  readonly setAgent: (agent: OmegaAgent) => void;
  readonly getProjectInstructionText: () => string | undefined;
  /** The tool surface the runtime sends, so a `/model` rebuild keeps the prompt in agreement with it. */
  readonly getToolSurface?: () => ChatToolSurface | undefined;
  readonly getProjectInstructionStatus: () => ChatProjectInstructionStatus;
  readonly reloadProjectInstructions: () => ChatProjectInstructionStatus;
  /** Line mode's `/trust`: rebuild what directory trust gates after a decision; resolves with what it loaded. */
  readonly applyDirectoryTrust?: () => Promise<readonly string[]>;
  readonly getTurn: () => number;
  readonly setTurn: (turn: number) => void;
  readonly getLastAssistantMessage: () => string;
  /** Optional serialized saved workflow to carry in a portable `/share --file` page. */
  readonly getWorkflow?: () => unknown;
  readonly setLastAssistantMessage: (message: string) => void;
  readonly getLastRunOutput: () => RunOutput | undefined;
  readonly setLastRunOutput: (output: RunOutput | undefined) => void;
  readonly getLastTraceSink: () => InMemoryTraceSink | undefined;
  readonly setLastTraceSink: (sink: InMemoryTraceSink | undefined) => void;
  readonly getLastCognitionClass: () => CognitionClassification | undefined;
  /** Redacted per-session controller failures for `/debug` (the live TUI keeps this record). */
  readonly getRecentFailures?: () => readonly ChatDebugFailure[];
  readonly getProviderUsageStatus?: () => ChatUsageStatusInput["providerUsage"];
  readonly setLastCognitionClass: (classification: CognitionClassification | undefined) => void;
  readonly getRealtimeAttachment: () => ChatSessionRealtimeAttachment | undefined;
  readonly setRealtimeAttachment: (attachment: ChatSessionRealtimeAttachment | undefined) => void;
  readonly setPendingBackgroundMerge: (merge: ChatPendingBackgroundMerge | undefined) => void;
  readonly getWorkflowOverride: () => ChatWorkflowRouteOverride;
  readonly setWorkflowOverride: (mode: ChatWorkflowRouteOverride) => void;
  readonly getLastWorkflowReceipt: () => ChatWorkflowTurnReceipt | undefined;
  readonly setLastWorkflowReceipt: (receipt: ChatWorkflowTurnReceipt | undefined) => void;
  readonly readClipboard?: ChatClipboardReader;
  /**
   * The cancel signal of the command currently dispatching, read at call time from inside that
   * command. The live TUI binds one AbortController per backend slash and aborts it on Esc, Ctrl-C
   * or /stop; commands that spend real time (/compact, /plan, /delegate, /task-tree run|drive, the
   * /run family) forward it so the stop actually stops them. Absent (line mode) ⇒ not cancellable.
   */
  readonly getSignal?: () => AbortSignal | undefined;
  /** Live output sink used by `/task <id> --follow` on the interactive TUI. */
  readonly onBackgroundTaskFollowOutput?: (text: string) => void;
  /**
   * The session spend accumulator `/cost` and the session budgets read. An automatic fold adds its
   * helper call's usage here. Absent: the helper usage appears in the fold receipt only.
   */
  readonly getSessionSpend?: () => Pick<import("./turn-cost.js").ChatSessionSpend, "add"> | undefined;
  /** Fresh-context reviewer used by `/review --independent`, when the live surface can spawn one. */
  readonly independentReviewer?: IndependentReviewRunner;
  readonly getGatewayMonthlyQuota?: () => import("../gateway-auth-store.js").GatewayMonthlyQuota | undefined;
}

export function createChatSlashComposition(
  input: ChatSlashCompositionInput
): ChatSlashCompositionRuntime {
  const { io, captureOutput } = createCapturableSlashCommandIo(input.io, input.isTty);
  const taskSources = input.taskSources ?? taskSourcesFromTools(input.tools);
  let runtime: ChatSlashRuntime<ChatSlashContext> | undefined;
  const compactPreferencePath = autoCompactOptInFilePath(io.env ?? process.env);
  const compactDisabledForInvocation = input.args.includes("--no-auto-compact");
  const buildPassiveRealtimeStatus = input.healthRuntime.buildPassiveRealtimeStatus;
  const buildHealthSnapshotForChat = input.healthRuntime.buildHealthSnapshot;
  const healthRefFromSnapshot = input.healthRuntime.healthRefFromSnapshot;
  const buildContextSnapshotForChat = input.healthRuntime.buildContextSnapshot;
  const realtimeHealthFromStatus = input.healthRuntime.realtimeHealthFromStatus;
  // f0011 — the session the user is IN: `/fork` and `/resume` rebind the store's live session (session-switch.ts)
  // without touching `input.sessionId`, which stays the STARTUP id. Every receipt that names "this session" (/handoff's
  // resume line, /status, /doctor, /sessions' current marker, …) and every model run a command starts reads this, or it
  // names — and resumes — the conversation the user just forked away from. `input.sessionId` itself stays the startup
  // id: `/new`'s reset target and the lifecycle surface's initial bind depend on exactly that.
  const liveSessionId = (): string => liveChatSessionRef(input.sessionStore)?.sessionId ?? input.sessionId;
  const liveSessionRecordId = (): string =>
    liveChatSessionRef(input.sessionStore)?.recordId ?? input.sessionRecord.id;
  const historyCharCount = input.historyCharCount ?? createHistoryCharCount(input.history);
  const refreshPlanContext = (): void => {
    ensureChatPlanContext(input.history, liveSessionId(), input.workspaceRoot);
    historyCharCount.replace(input.history);
    input.invalidateContextLedger?.();
  };
  // Restore the saved plan as model context on every new process/session bind. It is a synthetic
  // history row, so it is not a user turn and is hidden from the TUI repaint. Best effort: a plan
  // file that cannot be read never stops the chat from composing its commands.
  // No context ledger has been measured yet at startup, so only the history needs the plan row.
  try {
    ensureChatPlanContext(input.history, liveSessionId(), input.workspaceRoot);
    historyCharCount.replace(input.history);
  } catch {
    // The next /plan command reports the plan file's state.
  }
  const chatSubagents = [...chatSubagentsFor(input.workspaceRoot, { env: io.env ?? process.env })];
  // one reading of the live route for every diagnostic. A live `/model` switch rebinds the route in the
  // surface that owns it; the startup `--backend` in `cfgArgs` is only the fallback for a surface with no live route.
  const liveRouteBackend = (): string | undefined => {
    const route = input.getActiveRoute?.();
    return route !== undefined ? chatProviderBackendId(route.backend) : undefined;
  };
  const liveRouteProvider = (): string => {
    const routeProvider = input.getActiveRoute?.().provider;
    if (routeProvider !== undefined && routeProvider.length > 0) {
      return routeProvider;
    }
    const vendor = input.chatVendor;
    const providerId = input.getActiveProviderId();
    if (vendor !== undefined && providerId === input.getModel()) {
      return vendor;
    }
    return liveRouteBackend() ?? providerId;
  };
  const overlayVendor = (): string | undefined => { const route = input.getActiveRoute?.(); return route !== undefined ? overlaySessionVendor(route.provider, route.backend) : overlaySessionVendor(input.chatVendor ?? chatProviderBackendId(valueAfter(input.cfgArgs, "--backend"))); }; // the provider the model registry overlay's lookups key on (undefined: none named)
  // The model-aware `/effort` and `/fast` describe the model the session is on; the offline echo route has none,
  // so there they keep their model-agnostic receipts.
  const liveEffortRoute = (): ChatEffortRoute | undefined => {
    const route = input.getEffortRoute !== undefined ? input.getEffortRoute() : builtEffortRoute();
    return route === undefined || isEchoEffortRoute(route) ? undefined : route;
  };
  const builtEffortRoute = (): ChatEffortRoute | undefined => {
    const model = input.getModel();
    if (model.trim().length === 0) return undefined;
    const vendor = input.getActiveRoute?.().provider ?? input.chatVendor;
    return chatEffortRouteFor({
      model,
      providerId: input.getActiveProviderId(),
      ...(vendor !== undefined ? { vendor } : {}),
      ...(io.env !== undefined ? { env: io.env } : {})
    });
  };

  const healthSlashCommands = createHealthSlashCommands<ChatSlashContext>({
    io: io,
    json: input.json,
    cfgArgs: input.cfgArgs,
    workspaceRoot: input.workspaceRoot,
    projectId: input.projectId,
    get sessionId() { return liveSessionId(); },
    config: input.config,
    mcpNotes: input.mcpNotes,
    tools: input.tools,
    mcpToolNames: input.mcpToolNames,
    learningEnabled: input.learningEnabled,
    rsiEnabled: input.rsiEnabled,
    flagshipOrgans: input.flagshipOrgans,
    forgeEnabled: input.forgeEnabled,
    preactionDeny: input.preactionDeny,
    getModel: input.getModel,
    getProviderId: liveRouteProvider,
    getBackend: liveRouteBackend,
    ...(input.getShellReadinessFailure !== undefined ? { getShellReadinessFailure: input.getShellReadinessFailure } : {}),
    getTurn: input.getTurn,
    getHistoryMessages: () => input.history.length,
    getCost: () => input.sessionCost,
    getSentinel: () => input.sentinel.status,
    getBackgroundTasks: () => input.backgroundTasks,
    ...(input.getProviderUsageStatus !== undefined ? { getProviderUsageStatus: input.getProviderUsageStatus } : {}),
    ...(input.getGatewayMonthlyQuota !== undefined ? { getGatewayMonthlyQuota: input.getGatewayMonthlyQuota } : {}),
    ...(input.getSocietyLanes !== undefined ? { getSocietyLanes: input.getSocietyLanes } : {}),
    getMemoryStore: () => io.memory === undefined ? resolveMemoryStorePath(input.args, input.workspaceRoot, input.io.env ?? process.env) : "injected",
    getSessionStore: () => io.sessionStore === undefined ? resolveSessionStorePath(input.args, input.workspaceRoot, input.io.env ?? process.env) : "injected",
    getLastRunId: () => input.getLastRunOutput()?.id,
    getLastTraceEvents: () => input.getLastTraceSink()?.events.length ?? 0,
    getLastCognitionClass: input.getLastCognitionClass,
    ...(input.getRecentFailures !== undefined ? { getRecentFailures: input.getRecentFailures } : {}),
    getOperator: () => operatorSnapshot(input.operatorState),
    getLastWorkflowReceipt: input.getLastWorkflowReceipt,
    buildHealthSnapshot: buildHealthSnapshotForChat,
    buildPassiveRealtimeStatus,
    realtimeHealthFromStatus
  });

  const capabilitySlashCommands = createCapabilitySlashCommands<ChatSlashContext>({
    io: io,
    json: input.json,
    workspaceRoot: input.workspaceRoot,
    projectId: input.projectId,
    config: input.config,
    get tools() { return forgeToolInventoryRows(input.tools, input.app); }, // /tools rows: forge_tool, improve_tool and the forged tools
    mcpToolNames: input.mcpToolNames,
    mcpNotes: input.mcpNotes,
    ...(input.mcpDiagnostics !== undefined ? { mcpDiagnostics: input.mcpDiagnostics } : {}),
    ...(input.getMcpServers !== undefined ? { getMcpServers: input.getMcpServers } : {}),
    ...(input.getMcpDiagnostics !== undefined ? { getMcpDiagnostics: input.getMcpDiagnostics } : {}),
    ...(input.getMcpSmartRouting !== undefined ? { getMcpSmartRouting: input.getMcpSmartRouting } : {}),
    createMcpClient: (server) => io.mcpClientFactory?.(server) ?? createChatMcpClient(server, io.env ?? process.env),
    subagents: chatSubagents,
    learningEnabled: input.learningEnabled,
    rsiEnabled: input.rsiEnabled,
    forgeEnabled: input.forgeEnabled, ...(input.learnedSkillRows !== undefined ? { learnedSkillRows: input.learnedSkillRows } : {}),
    flagshipOrgans: input.flagshipOrgans,
    preactionDeny: input.preactionDeny,
    sandboxDeniedCommands: CHAT_DENIED_COMMANDS,
    sandboxForbiddenPaths: CHAT_FORBIDDEN_PATHS,
    getModel: input.getModel,
    getProviderId: input.getActiveProviderId,
    getSentinel: () => input.sentinel.status,
    whyAvailable: () => input.getLastTraceSink() !== undefined,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt,
    getHookState: () => ({
      approvals: input.operatorState.approvedCommandPrefixes,
      extraReadDirs: input.operatorState.extraReadDirs,
      statusline: input.operatorState.statusline
    }),
    getIdeState: () => ({
      keymap: input.operatorState.keymap,
      vimMode: input.operatorState.vimMode
    })
  });

  const authSlashCommands = createAuthSlashCommands<ChatSlashContext>({
    io: io,
    json: input.json,
    workspaceRoot: input.workspaceRoot,
    getProviderId: input.getActiveProviderId,
    getModel: input.getModel,
    getBackend: () => {
      const live = liveRouteBackend();
      if (live !== undefined) return live;
      const backend = valueAfter(input.cfgArgs, "--backend");
      return backend !== undefined ? chatProviderBackendId(backend) : undefined;
    },
    getLastWorkflowReceipt: input.getLastWorkflowReceipt
  });

  const modelSlashCommands = createModelSlashCommands<ChatSlashContext>({
    io: io,
    json: input.json,
    getModel: input.getModel, ...(input.requestedModel !== undefined ? { requestedModel: input.requestedModel } : {}),
    ...(input.autoModel !== undefined ? { autoModel: input.autoModel } : {}),
    getProviderId: input.getActiveProviderId,
    getContextWindow: () => modelContextWindow(input.getProvider?.() ?? input.provider),
    getBackend: () => liveRouteBackend() ?? chatProviderBackendId(valueAfter(input.cfgArgs, "--backend")),
    isSwitchable: () => input.switchModel !== undefined || input.chatVendor !== undefined,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt,
    switchModel: async (target): Promise<ChatModelSwitchResult> => {
      if (input.switchModel !== undefined) return await input.switchModel(target);
      if (input.chatVendor === undefined) {
        return { ok: false, reason: "This chat process was not started with a Connect backend." };
      }
      const switched = await resolveConnectBackend({
        vendor: input.chatVendor,
        model: target,
        ...(io.env !== undefined ? { env: io.env } : {}), totalTimeoutMs: clientModelTotalTimeoutMs(undefined, io.env ?? process.env),
      });
      if (!switched.ok) {
        return { ok: false, reason: switched.reason };
      }
      const provider = input.prepareProvider?.(switched.provider) ?? switched.provider;
      registerChatWorkflowRuntimeProvider(input.app.runtime.providers, provider);
      input.setProvider?.(provider);
      input.setModel(switched.model ?? provider.id);
      input.setActiveProviderId(provider.id);
      const toolSurface = input.getToolSurface?.();
      const nextAgent = chatAgent(
        input.getActiveProviderId(),
        input.tools,
        input.getProjectInstructionText(),
        toolSurface !== undefined || input.userId !== undefined
          ? { ...(toolSurface !== undefined ? { toolSurface } : {}), ...(input.userId !== undefined ? { userId: input.userId } : {}) }
          : undefined,
      );
      input.setAgent(nextAgent);
      return { ok: true, model: input.getModel(), providerId: input.getActiveProviderId() };
    }
  });

  const configSafetySlashCommands = createConfigSafetySlashCommands<ChatSlashContext>({
    io: io,
    json: input.json,
    buildConfigStatus: () => ({
      json: input.json,
      model: input.getModel(),
      providerId: liveRouteProvider(),
      backend: liveRouteBackend() ?? chatProviderBackendId(valueAfter(input.cfgArgs, "--backend")),
      workspaceRoot: input.workspaceRoot,
      projectId: input.projectId,
      rich: chatRichEnabled(input.rich, input.operatorState),
      maxRetries: input.maxRetries,
      learningEnabled: input.learningEnabled,
      preactionDeny: input.preactionDeny,
      operator: operatorSnapshot(input.operatorState),
      config: input.config,
      mcpServerCount: (input.getMcpServers?.() ?? input.config.mcpServers ?? []).length,
      mcpToolCount: input.mcpToolNames.size,
      ...(input.sentinelTokenBudget !== undefined ? { sentinelTokenBudget: input.sentinelTokenBudget } : {}),
      ...(input.sentinelCostBudgetUsd !== undefined ? { sentinelCostBudgetUsd: input.sentinelCostBudgetUsd } : {}), modelRegistry: modelRegistryConfigView(input.getModel(), input.getProvider?.() ?? input.provider, overlayVendor())
    }),
    buildPermissionsStatus: () => ({
      json: input.json,
      workspaceRoot: input.workspaceRoot,
      preactionDeny: input.preactionDeny,
      deniedCommands: CHAT_DENIED_COMMANDS,
      forbiddenPaths: CHAT_FORBIDDEN_PATHS,
      tools: input.tools,
      mcpToolNames: input.mcpToolNames,
      operator: operatorSnapshot(input.operatorState),
      ...(input.getEgressHosts !== undefined ? { egressHosts: input.getEgressHosts() } : {}),
      ...(input.getEgressHostEntries !== undefined ? { egressHostEntries: input.getEgressHostEntries() } : {}),
      ...(io.env !== undefined ? { env: io.env } : {}),
      ...(io.sandboxNetworkHost !== undefined ? { networkHost: io.sandboxNetworkHost } : {})
    }),
    operatorState: input.operatorState,
    rich: input.rich,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt,
    getEffortRoute: liveEffortRoute
  });

  const sessionsSlashCommand = createSessionsSlashCommand<ChatSlashContext>({
    io: io,
    json: input.json,
    projectId: input.projectId,
    ...(input.userId !== undefined ? { userId: input.userId } : {}),
    get sessionId() { return liveSessionId(); },
    listSessions: () => input.sessionStore.list(),
    getLastWorkflowReceipt: input.getLastWorkflowReceipt,
    ...(io.env !== undefined ? { env: io.env } : {})
  });
  // `/cd <dir>` (trust check, carry the session, relaunch there) and `/share` (redacted local page + link).
  const cdSlashCommand = createCdSlashCommand<ChatSlashContext>({
    io,
    promptIo: input.promptIo,
    json: input.json,
    isTty: input.isTty,
    ...(input.inputLayer !== undefined ? { inputLayer: input.inputLayer } : {}),
    workspaceRoot: input.workspaceRoot,
    launchArgs: input.args,
    getSessionId: liveSessionId,
    getHistory: () => input.history,
    getAgentSpec: () => input.getAgent().spec,
    persistCurrent: () => persistTranscript(input.sessionStore, input.sessionRecord.id, input.history),
    ...(io.env !== undefined ? { env: io.env } : {}),
    ...(input.getSignal !== undefined ? { getSignal: input.getSignal } : {})
  });
  const shareSlashCommand = createShareSlashCommand<ChatSlashContext>({
    io,
    json: input.json,
    workspaceRoot: input.workspaceRoot,
    getSessionId: liveSessionId,
    getHistory: () => input.history,
    getDeliverable: input.getLastAssistantMessage,
    ...(input.getWorkflow !== undefined ? { getWorkflow: input.getWorkflow } : {})
  });
  const rewindCheckpoints = input.rewindCheckpoints ?? rewindCheckpointStoreForApp(input.app);
  const resetChatContext = async (carryBrief?: string): Promise<NewChatResetTarget> => {
    input.history.length = 0;
    input.invalidateContextLedger?.();
    historyCharCount.clear();
    input.editUndoStack.length = 0;
    input.editRedoStack.length = 0;
    input.onClearEditUndoStack?.();
    rewindCheckpoints?.clear();
    input.setLastAssistantMessage("");
    input.setLastRunOutput(undefined);
    input.setLastTraceSink(undefined);
    input.setLastCognitionClass(undefined);
    input.setLastWorkflowReceipt(undefined);
    input.resetChatUsageAccounting?.();
    if (input.sessionCost.outcomes) Object.assign(input.sessionCost.outcomes, emptyTurnOutcomes());
    input.sessionCost.inputTokens = 0;
    input.sessionCost.outputTokens = 0;
    input.sessionCost.usd = 0;
    input.sessionCost.usage = undefined;
    input.sessionCost.children = [];
    Object.assign(input.sessionCost, {
      priced: false,
      unpricedTurns: 0,
      unpricedReasons: [],
      requests: [],
      cacheReadInputTokens: 0,
      cacheWriteInputTokens: 0,
      cacheWrite1hInputTokens: 0,
      cacheSavingsUsd: 0,
      lastCacheTurn: undefined,
      cacheMissNotice: undefined,
      lastCacheModel: undefined
    }); // and no unpriced turns
    input.setTurn(0);
    // `/new`/`/clear` promise a FRESH conversation — never erasure of a previously saved session.
    // `new-chat-reset-target.ts` holds that invariant: it only ever empties a record that already
    // has no turns, and otherwise starts a new session. See OMEGA-QA-044 — rebinding to the startup
    // record here used to wipe the PARENT after `/fork`, because the parent IS the startup record.
    const startup = { sessionId: input.sessionId, recordId: input.sessionRecord.id };
    const target = await resolveNewChatResetTarget({
      store: input.sessionStore,
      agent: input.getAgent().spec,
      projectId: input.projectId,
      ...(input.userId !== undefined ? { userId: input.userId } : {}),
      startup,
      live: liveChatSessionRef(input.sessionStore) ?? startup,
      ...(carryBrief !== undefined ? { carryBrief } : {})
    });
    if (target.kind === "in-memory-only") {
      return target;
    }
    // Switch BEFORE persisting so the alias redirect cannot land the emptied history anywhere else.
    switchLiveChatSession(input.sessionStore, { sessionId: target.sessionId, recordId: target.recordId });
    if (target.kind === "carried") {
      input.history.push({ role: "user", content: target.brief, metadata: { omegaSyntheticTurn: "new-carry" } });
      historyCharCount.appendMany(input.history.slice(-1));
    }
    await persistTranscript(input.sessionStore, target.recordId, input.history, input.getChatUsageAccounting?.());
    return target;
  };
  const clearSlashCommand = createClearSlashCommand<ChatSlashContext>({
    io: io,
    json: input.json,
    isTty: input.isTty,
    resetChat: resetChatContext,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt
  });
  const diffSlashCommand = createDiffSlashCommand<ChatSlashContext>({
    io: io,
    json: input.json,
    getDeltas: () => input.editUndoStack,
    getColor: () => io.color ?? (input.isTty && process.env.NO_COLOR === undefined),
    getLastWorkflowReceipt: input.getLastWorkflowReceipt
  });
  const runSummarySlashCommand = createRunSummarySlashCommand<ChatSlashContext>({
    io: io,
    json: input.json,
    workspaceRoot: input.workspaceRoot,
    getDeltas: () => input.editUndoStack,
    getBackgroundTasks: () => input.backgroundTasks,
    getSessionStartedAt: () => input.sessionRecord.startedAt ?? input.sessionRecord.createdAt,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt
  });
  const copySlashCommand = createCopySlashCommand<ChatSlashContext>({
    io: io,
    json: input.json,
    getText: (ordinal) => ordinal === 1
      ? input.getLastAssistantMessage()
      : nthLatestAssistantMessageText(input.history, ordinal),
    getLastWorkflowReceipt: input.getLastWorkflowReceipt
  });
  const pasteSlashCommand = createPasteSlashCommand<ChatSlashContext>({
    io: io,
    json: input.json,
    ...(input.readClipboard !== undefined ? { readClipboard: input.readClipboard } : {}),
    getLastWorkflowReceipt: input.getLastWorkflowReceipt
  });
  const lastResponseSlashCommand = createLastResponseSlashCommand<ChatSlashContext>({
    io: io,
    json: input.json,
    getText: input.getLastAssistantMessage,
    getHistory: () => input.history,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt
  });
  const costSlashCommand = createCostSlashCommand<ChatSlashContext>({
    io: io,
    json: input.json,
    getCost: () => input.sessionCost,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt
  });
  const workflowRouteSlashCommand = createWorkflowRouteSlashCommand<ChatSlashContext>({
    io,
    json: input.json,
    getMode: input.getWorkflowOverride,
    setMode: input.setWorkflowOverride,
    getLastReceipt: input.getLastWorkflowReceipt,
    societyRoutesViaTaskTree: true,
  });
  const workflowModeSlashCommands = createWorkflowModeSlashCommands<ChatSlashContext>({
    io: io,
    json: input.json,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt
  });
  const localWorkflowSlashCommands = createLocalWorkflowSlashCommands<ChatSlashContext>({
    io: io,
    json: input.json,
    workspaceRoot: input.workspaceRoot,
    runShell: async (command, shellJson) => {
      // Esc reaches the spawned process group through this signal, exactly as it does for `!cmd`.
      const signal = input.getSignal?.();
      await handleQuickShell({
        command,
        sandbox: input.mentionSandbox,
        io: io,
        json: shellJson,
        // `isTty` drives exactly one thing in handleQuickShell: the line-mode `\r` spinner. A
        // surface that disabled activity indicators (the TUI, whose io is a capture buffer, not a
        // terminal it can repaint) must not get its frames written into the command's output.
        // Confirmation below still sees the real `isTty`.
        isTty: input.isTty && input.activityIndicatorEnabled !== false,
        escalation: quickShellEscalation,
        confirm: (request) => requestChatConfirmation(input.promptIo, input.isTty && !input.json, request),
        ...(signal !== undefined ? { signal } : {})
      });
    },
    listFiles: async (rel, listJson) => {
      await handleListCommand(rel, input.mentionSandbox, io, listJson);
    },
    getLastWorkflowReceipt: input.getLastWorkflowReceipt
  });
  const promptWorkflowSlashCommands = createPromptWorkflowSlashCommands<ChatSlashContext>({
    io: io,
    json: input.json,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt,
    ...(input.independentReviewer !== undefined ? { independentReviewer: input.independentReviewer } : {})
  });
  const evalSlashCommands = createEvalSlashCommands<ChatSlashContext>({
    io: io,
    json: input.json,
    getLatestAssistantText: () => latestAssistantMessageText(input.history),
    getLastWorkflowReceipt: input.getLastWorkflowReceipt
  });
  const forgeSlashCommands = createForgeSlashCommands<ChatSlashContext>({
    io: io,
    json: input.json,
    forgeEnabled: input.forgeEnabled, ...(input.forgeTools !== undefined ? { forgeTools: input.forgeTools } : {}), app: input.app, workspaceRoot: input.workspaceRoot, // app, workspaceRoot: the forge's store, tools and health (chat-forge-wiring.ts)
    getLastWorkflowReceipt: input.getLastWorkflowReceipt
  });
  const tourSlashCommands = createTourSlashCommands<ChatSlashContext>({
    io: io,
    json: input.json,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt
  });
  // Held by reference (not inlined) so the composition can report whether the /getstarted wizard
  // is mid-flight — the chat input loop turns a bare Enter into "/getstarted next" while it is.
  const onboardingWizardInput: OnboardingWizardInput = {
    io: io,
    json: input.json,
    workspaceRoot: input.workspaceRoot,
    currentModel: input.getModel(),
    ...(io.env !== undefined ? { env: io.env } : {}),
    switchModel: (target) => { void input.setModel(target); },
    getLastWorkflowReceipt: input.getLastWorkflowReceipt
  };
  const onboardingSlashCommands = createOnboardingSlashCommands<ChatSlashContext>(onboardingWizardInput);
  const browserSlashCommands = createBrowserSlashCommands<ChatSlashContext>({
    io: io,
    json: input.json,
    getToolNames: () => new Set(input.tools.map((tool) => tool.name)),
    getOriginPolicy: () => input.browserOriginPolicy,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt,
    ...(input.getBrowserTakeover !== undefined ? { getTakeover: input.getBrowserTakeover } : {}),
    ...(input.getBrowserProfile !== undefined ? { getProfile: input.getBrowserProfile } : {}),
    getCdpEndpoint: () => input.config.browser?.cdpEndpoint
  });
  const recordFileUndo = (delta: ChatEditDelta): void => {
    input.editUndoStack.push(delta);
    input.editRedoStack.length = 0;
  };
  const contextSlashCommands = createContextSlashCommands<ChatSlashContext>({
    recordFileUndo,
    io: io,
    json: input.json,
    sandbox: input.mentionSandbox,
    workspaceRoot: input.workspaceRoot,
    projectId: input.projectId,
    memory: input.memory,
    pinnedContexts: input.pinnedContexts,
    ...(input.persistPinnedContexts !== undefined ? { persistPinnedContexts: input.persistPinnedContexts } : {}),
    getSnapshot: buildContextSnapshotForChat,
    ...(input.previewInputCost !== undefined ? { previewInputCost: input.previewInputCost } : {}),
    getLatestAssistantMessage: input.getLastAssistantMessage,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt, listMemoryBlocks: chatScopeMemoryBlockReader(input.memory, () => ({ projectId: input.projectId, agentId: input.getAgent().spec.id })), ...(input.getMemoryBlockSend !== undefined ? { getMemoryBlockSend: input.getMemoryBlockSend } : {})
  });
  const operatorControlSlashCommands = createOperatorControlSlashCommands<ChatSlashContext>({
    io: io,
    json: input.json,
    rich: input.rich,
    state: input.operatorState,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt,
    getEffortRoute: liveEffortRoute
  });
  // `/btw <question>`: one isolated turn on a copy of the history; nothing is written back.
  const sideQuestionSlashCommand = createSideQuestionSlashCommand<ChatSlashContext>({
    io: io,
    json: input.json,
    getHistory: () => input.history,
    getTools: () => input.tools,
    mcpToolNames: input.mcpToolNames,
    runSideQuestion: async (request) => {
      const signal = input.getSignal?.();
      // The side turn is session spend: /cost and the session token and cost budgets count it.
      return runAsSessionSpend(input.getSessionSpend?.(), "side", { id: "btw", model: input.getModel() }, () => runSideQuestionTurn({
        runtime: input.app.runtime,
        agent: input.getAgent().spec,
        request,
        sessionId: liveSessionId(),
        workspaceId: input.projectId,
        ...(ownField(input, "userId") !== undefined ? { userId: ownField(input, "userId")! } : {}),
        ...(signal !== undefined ? { signal } : {})
      }), (answer) => answer.usage);
    }
  });
  const terminalPreferenceSlashCommands = createTerminalPreferenceSlashCommands<ChatSlashContext>({
    io: io,
    json: input.json,
    rich: input.rich,
    state: input.operatorState,
    persistTitle: (title) => persistSessionTitle(input.sessionStore, liveSessionRecordId(), title),
    getLastWorkflowReceipt: input.getLastWorkflowReceipt
  });
  const safetyControlSlashCommands = createSafetyControlSlashCommands<ChatSlashContext>({
    io: io,
    json: input.json,
    workspaceRoot: input.workspaceRoot,
    state: input.operatorState,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt
  });
  const feedbackSlashCommand = createFeedbackSlashCommand<ChatSlashContext>({
    io: io,
    json: input.json,
    state: input.operatorState,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt,
    workspaceRoot: input.workspaceRoot,
    get sessionId() { return liveSessionId(); },
    getModel: input.getModel,
    getProviderId: input.getActiveProviderId
  });
  const privacySlashCommand = createPrivacySlashCommand<ChatSlashContext>({
    io: io,
    json: input.json,
    workspaceRoot: input.workspaceRoot
  });
  const externalPlatformSlashCommands = createExternalPlatformSlashCommands<ChatSlashContext>({
    io: io,
    json: input.json,
    workspaceRoot: input.workspaceRoot,
    get sessionId() { return liveSessionId(); },
    projectId: input.projectId,
    getModel: input.getModel,
    getProviderId: input.getActiveProviderId,
    getLocale: () => resolveChatLocale(input.operatorState.locale, io.env ?? process.env),
    getLastWorkflowReceipt: input.getLastWorkflowReceipt,
    ...(input.backgroundRuntime.startDeepResearchTask !== undefined
      ? { startDeepResearchTask: input.backgroundRuntime.startDeepResearchTask }
      : {})
  });
  const agentControlSlashCommand = createAgentControlSlashCommand<ChatSlashContext>({
    io: io,
    json: input.json,
    mainAgentId: CHAT_AGENT_ID,
    currentAgentId: input.getAgent().spec.id,
    model: input.getModel(),
    state: input.operatorState,
    subagents: chatSubagents,
    workspaceRoot: input.workspaceRoot,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt
  });
  const processSlashCommand = createProcessSlashCommand<ChatSlashContext>({
    io: io,
    json: input.json,
    getTurn: input.getTurn,
    getBackgroundTasks: () => input.backgroundTasks,
    waitForRunningBackgroundTasks: input.backgroundRuntime.waitForRunningBackgroundTasks,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt
  });
  const newChatSlashCommand = createNewChatSlashCommand<ChatSlashContext>({
    io: io,
    json: input.json,
    resetChat: resetChatContext,
    getHistory: () => input.history,
    getSessionId: liveSessionId,
    adoptPlan: (sourceSessionId) => adoptChatPlanFile(sourceSessionId, liveSessionId(), input.workspaceRoot),
    refreshPlanContext,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt
  });
  const pruneRewoundSessionMemory = async (removedTurns: number, historyEmpty: boolean): Promise<void> => {
    if (removedTurns <= 0 && !historyEmpty) {
      return;
    }
    const liveRef = liveChatSessionRef(input.sessionStore);
    const liveSessionId = liveRef?.sessionId ?? input.sessionId;
    const agentId = input.getAgent().spec.id;
    const deletedRunIds = new Set<string>();
    const sortNewestFirst = <T extends { readonly createdAt?: unknown; readonly id?: unknown }>(rows: readonly T[]): T[] =>
      [...rows].sort((a, b) => {
        const aTime = typeof ownField(a, "createdAt") === "string" ? Date.parse(ownField(a, "createdAt") as string) : 0;
        const bTime = typeof ownField(b, "createdAt") === "string" ? Date.parse(ownField(b, "createdAt") as string) : 0;
        if (Number.isFinite(bTime) && Number.isFinite(aTime) && bTime !== aTime) {
          return bTime - aTime;
        }
        const aId = typeof ownField(a, "id") === "string" ? (ownField(a, "id") as string) : "";
        const bId = typeof ownField(b, "id") === "string" ? (ownField(b, "id") as string) : "";
        return bId.localeCompare(aId);
      });
    try {
      const ownerId = ownField(input, "userId");
      const sessionRecords = await input.memory.list("session", {
        identity: {
          sessionId: liveSessionId,
          agentId,
          ...(typeof ownerId === "string" ? { ownerId } : {})
        }
      });
      const ownSessionRecords = sortNewestFirst(
        sessionRecords.filter((record) => ownField(record, "sessionId") === liveSessionId)
      );
      if (historyEmpty) {
        for (const record of ownSessionRecords) {
          const meta = ownField(record, "metadata");
          const runId = meta !== null && typeof meta === "object" && !Array.isArray(meta)
            ? ownField(meta as Record<string, unknown>, "runId")
            : undefined;
          if (typeof runId === "string" && runId.length > 0) {
            deletedRunIds.add(runId);
          }
          await input.memory.delete(record.id, { identity: record }).catch(() => undefined);
        }
      } else {
        const groupOrder: string[] = [];
        const groups = new Map<string, typeof ownSessionRecords>();
        for (const record of ownSessionRecords) {
          const meta = ownField(record, "metadata");
          const runId = meta !== null && typeof meta === "object" && !Array.isArray(meta)
            ? ownField(meta as Record<string, unknown>, "runId")
            : undefined;
          const key = typeof runId === "string" && runId.length > 0 ? `run:${runId}` : `rec:${record.id}`;
          let bucket = groups.get(key);
          if (bucket === undefined) {
            bucket = [];
            groups.set(key, bucket);
            groupOrder.push(key);
          }
          bucket.push(record);
        }
        for (const key of groupOrder.slice(0, removedTurns)) {
          if (key.startsWith("run:")) {
            deletedRunIds.add(key.slice(4));
          }
          for (const record of groups.get(key) ?? []) {
            await input.memory.delete(record.id, { identity: record }).catch(() => undefined);
          }
        }
      }
    } catch {
      // Best-effort session memory cleanup; never fail a rewind.
    }
    try {
      const workspaceRecords = await input.memory.list("workspace", {
        identity: { workspaceId: input.projectId, agentId }
      });
      const checkpointRecords = sortNewestFirst(
        workspaceRecords.filter((record) => {
          const meta = ownField(record, "metadata");
          if (meta === null || typeof meta !== "object" || Array.isArray(meta)) {
            return false;
          }
          const rec = meta as Record<string, unknown>;
          return ownField(rec, CHECKPOINT_SOURCE_METADATA_KEY) === CHECKPOINT_SOURCE_METADATA_VALUE
            && ownField(rec, "sessionId") === liveSessionId;
        })
      );
      const toDelete = historyEmpty
        ? checkpointRecords
        : deletedRunIds.size > 0
          ? checkpointRecords.filter((record) => {
              const meta = ownField(record, "metadata") as Record<string, unknown>;
              const runId = ownField(meta, "runId");
              return typeof runId === "string" && deletedRunIds.has(runId);
            })
          : checkpointRecords.slice(0, removedTurns);
      for (const record of toDelete) {
        await input.memory.delete(record.id, { identity: record }).catch(() => undefined);
      }
    } catch {
      // Best-effort turn-checkpoint cleanup; never fail a rewind.
    }
  };

  let rewindRestoredFilesThisCall = false;
  const rewindSlashCommand = createRewindSlashCommand<ChatSlashContext>({
    io: io,
    json: input.json,
    workspaceRoot: input.workspaceRoot,
    ...(rewindCheckpoints !== undefined ? { checkpointStore: rewindCheckpoints } : {}),
    confirmRestore: (request) => io.confirm !== undefined
      ? io.confirm(request)
      : requestChatConfirmation(input.promptIo, input.isTty && !input.json, request),
    getHistory: () => input.history,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt,
    afterFilesRestored: ({ turns, mode }) => {
      // Clear stale line-mode undo/redo entries whenever disk files are restored by rewind (SC-001).
      input.editUndoStack.length = 0;
      input.editRedoStack.length = 0;
      if (mode === "files") {
        input.onRewind?.({ remainingTurns: Math.max(0, input.getTurn() - turns), removedTurns: 0, filesRestored: true });
      } else {
        rewindRestoredFilesThisCall = true;
      }
    },
    afterRewind: async (result) => {
      if (result.removedMessages > 0) historyCharCount.removeLast(result.removedMessages);
      const filesRestored = rewindRestoredFilesThisCall;
      rewindRestoredFilesThisCall = false;
      const nextTurn = Math.max(0, input.getTurn() - result.removedTurns);
      if (result.removedTurns > 0) {
        input.editUndoStack.length = 0;
        input.editRedoStack.length = 0;
      }
      input.setLastAssistantMessage(latestAssistantMessageText(input.history));
      input.setLastRunOutput(undefined);
      input.setLastTraceSink(undefined);
      input.setLastCognitionClass(undefined);
      input.setLastWorkflowReceipt(undefined);
      input.setTurn(nextTurn);
      if (result.removedTurns > 0 || filesRestored) {
        input.invalidateContextLedger?.();
        input.onRewind?.({ remainingTurns: nextTurn, removedTurns: result.removedTurns, filesRestored });
      }
      await pruneRewoundSessionMemory(result.removedTurns, input.history.length === 0);
      await persistTranscript(input.sessionStore, liveSessionRecordId(), input.history);
    }
  });
  const retrySlashCommand = createRetrySlashCommand<ChatSlashContext>({
    io: io,
    json: input.json,
    getHistory: () => input.history,
    replaceLatestTurn: async ({ historyIndex }) => {
      const userIndex = historyIndex - 1;
      if (userIndex < 0 || userIndex >= input.history.length || !opensTranscriptTurn(input.history[userIndex]!)) {
        return false;
      }
      for (let index = input.history.length - 1; index > userIndex; index -= 1) {
        const message = input.history[index];
        if (message !== undefined && opensTranscriptTurn(message)) return false;
      }
      const removedMessages = input.history.length - userIndex - 1;
      if (removedMessages <= 0) return false;
      input.history.splice(userIndex + 1, removedMessages);
      historyCharCount.removeLast(removedMessages);
      input.editUndoStack.length = 0;
      input.editRedoStack.length = 0;
      input.setLastAssistantMessage(latestAssistantMessageText(input.history));
      input.setLastRunOutput(undefined);
      input.setLastTraceSink(undefined);
      input.setLastCognitionClass(undefined);
      input.setLastWorkflowReceipt(undefined);
      const remainingTurns = Math.max(0, countTurns(input.history) - 1);
      input.setTurn(remainingTurns);
      input.invalidateContextLedger?.();
      input.onRewind?.({ remainingTurns, removedTurns: 1, filesRestored: false });
      await pruneRewoundSessionMemory(1, input.history.length === 0);
      await persistTranscript(input.sessionStore, liveSessionRecordId(), input.history);
      return true;
    },
    getLastWorkflowReceipt: input.getLastWorkflowReceipt
  });
  const sessionLifecycleSlashCommands = createSessionLifecycleSlashCommands<ChatSlashContext>({
    recordFileUndo,
    io: io,
    json: input.json,
    sessionStore: input.sessionStore,
    agent: input.getAgent().spec,
    sessionId: input.sessionId,
    projectId: input.projectId,
    ...(input.userId !== undefined ? { userId: input.userId } : {}),
    workspaceRoot: input.workspaceRoot,
    sessionRecordId: input.sessionRecord.id,
    history: input.history,
    getChatUsageAccounting: input.getChatUsageAccounting,
    resetChatUsageAccounting: input.resetChatUsageAccounting,
    restoreChatUsageAccounting: input.restoreChatUsageAccounting,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt,
    applySessionTitle: (title) => {
      input.operatorState.title = title;
    },
    afterArchive: async (archivedAt) => {
      input.operatorState.archivedAt = archivedAt;
    },
    afterDelete: async () => {
      input.invalidateContextLedger?.();
      historyCharCount.clear();
      input.resetChatUsageAccounting?.();
      input.editUndoStack.length = 0;
      input.editRedoStack.length = 0;
      rewindCheckpoints?.clear();
      input.setLastAssistantMessage("");
      input.setLastRunOutput(undefined);
      input.setLastTraceSink(undefined);
      input.setLastCognitionClass(undefined);
      input.setLastWorkflowReceipt(undefined);
      input.setTurn(0);
    },
    afterResume: async (turns) => {
      refreshPlanContext();
      historyCharCount.replace(input.history);
      input.setLastAssistantMessage(latestAssistantMessageText(input.history));
      input.setLastRunOutput(undefined);
      input.setLastTraceSink(undefined);
      input.setLastCognitionClass(undefined);
      input.setLastWorkflowReceipt(undefined);
      input.setTurn(turns);
    },
    afterFork: async (turns) => {
      input.invalidateContextLedger?.();
      historyCharCount.replace(input.history);
      input.setLastAssistantMessage(latestAssistantMessageText(input.history));
      input.setLastRunOutput(undefined);
      input.setLastTraceSink(undefined);
      input.setLastCognitionClass(undefined);
      input.setLastWorkflowReceipt(undefined);
      input.setTurn(turns);
    },
    ...(input.restoreActiveTurnQueue !== undefined ? { restoreActiveTurnQueue: input.restoreActiveTurnQueue } : {}),
    restoreTaskTreeReceipts: async (restored) => {
      // This is a session switch, not an in-place merge. Replacing the active registry keeps an
      // older session's late tool result out of the resumed session; the late result is persisted
      // against its captured source record by the controller.
      const target = Array.isArray(input.taskTreeReceipts)
        ? input.taskTreeReceipts as ChatTaskTreeReceiptRecord[]
        : undefined;
      if (target === undefined) {
        return 0;
      }
      target.splice(0, target.length, ...restored);
      const liveRecordId = liveChatSessionRef(input.sessionStore)?.recordId;
      if (liveRecordId !== undefined) {
        await persistTaskTreeReceipts(input.sessionStore, liveRecordId, target);
      }
      return restored.length;
    }
  });
  const freshStartSlashCommand = createFreshStartSlashCommand<ChatSlashContext>({
    io,
    json: input.json,
    sessionStore: input.sessionStore,
    agent: input.getAgent().spec,
    sessionId: input.sessionId,
    sessionRecordId: input.sessionRecord.id,
    projectId: input.projectId,
    ...(input.userId !== undefined ? { userId: input.userId } : {}),
    history: input.history,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt,
    afterFreshStart: async (turns) => {
      input.invalidateContextLedger?.();
      historyCharCount.replace(input.history);
      input.editUndoStack.length = 0;
      input.editRedoStack.length = 0;
      input.onClearEditUndoStack?.();
      input.resetChatUsageAccounting?.();
      input.setLastAssistantMessage("");
      input.setLastRunOutput(undefined);
      input.setLastTraceSink(undefined);
      input.setLastCognitionClass(undefined);
      input.setLastWorkflowReceipt(undefined);
      input.setTurn(turns);
    }
  });
  const editHistorySlashCommands = createEditHistorySlashCommands<ChatSlashContext>({
    io: io,
    json: input.json,
    sandbox: input.mentionSandbox,
    undoStack: input.editUndoStack,
    redoStack: input.editRedoStack,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt,
    ...(rewindCheckpoints !== undefined
      ? { redoRewindRestore: createRewindRedoHandler(rewindCheckpoints) }
      : {})
  });
  const realtimeSlashCommand = createRealtimeSlashCommand<ChatSlashContext>({
    io: io,
    json: input.json,
    workspaceRoot: input.workspaceRoot,
    projectId: input.projectId,
    get sessionId() { return liveSessionId(); },
    getAgentId: () => input.getAgent().spec.id,
    getModel: input.getModel,
    getProviderId: liveRouteProvider,
    sessionStore: input.sessionStore,
    get sessionRecordId() { return liveSessionRecordId(); },
    getAttachment: input.getRealtimeAttachment,
    setAttachment: input.setRealtimeAttachment,
    buildHealthRef: async (realtimeStatus) => healthRefFromSnapshot(await buildHealthSnapshotForChat(realtimeStatus)),
    getLastWorkflowReceipt: input.getLastWorkflowReceipt
  });
  const memoryTransparencySlashCommand = createMemoryTransparencySlashCommand<ChatSlashContext>({
    memory: input.memory,
    projectId: input.projectId,
    get sessionId() { return liveSessionId(); },
    agentId: input.getAgent().spec.id,
    ...(input.userId !== undefined ? { userId: input.userId } : {}),
    json: input.json,
    io: io,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt,
    ...(input.livingMemory !== undefined ? { getLivingMemoryTelemetry: () => input.livingMemory!.telemetry() } : {})
  });
  const memoryDreamSlashCommand = createDreamSlashCommand<ChatSlashContext>({
    memory: input.memory,
    json: input.json,
    io: io,
    stateDir: path.join(input.workspaceRoot, ".omega"),
    ...(input.livingMemory !== undefined
      ? { onDreamComplete: (receipt) => input.livingMemory!.observeDreamCycle(receipt) }
      : {})
  });
  const memoryEvolveSlashCommand = createEvolveSlashCommand<ChatSlashContext>({
    memory: input.memory,
    getAgentSpec: () => input.getAgent().spec,
    workspaceId: input.projectId,
    ...(input.userId !== undefined ? { userId: input.userId } : {}),
    json: input.json,
    io: io
  });
  const trajectDbBridge = input.trajectDb ?? createTrajectDbBridge({
    workspaceRoot: input.workspaceRoot,
    env: io.env ?? process.env,
    ...(ownField(input, "userId") !== undefined ? { userId: ownField(input, "userId")! } : {}),
    ...(input.config.trajectdb !== undefined ? { config: input.config.trajectdb } : {}),
    autoDetect: false
  });
  const trajectDbSlashCommand = createTrajectDbSlashCommand<ChatSlashContext>({
    bridge: trajectDbBridge,
    io,
    json: input.json
  });
  const compositionUserId = Object.hasOwn(input, "userId") ? input.userId : undefined;
  const teamSlashCommands = createTeamSlashCommands<ChatSlashContext>({
    io: io,
    json: input.json,
    workspaceRoot: input.workspaceRoot,
    subagents: chatSubagents,
    mainAgentId: CHAT_AGENT_ID, ...(compositionUserId !== undefined ? { userId: compositionUserId } : {}),
    tools: input.tools,
    mcpToolNames: input.mcpToolNames,
    getModel: input.getModel,
    getBackgroundTasks: () => input.backgroundTasks,
    getAgentSpec: () => input.getAgent().spec,
    getHistory: () => input.history,
    appendHistory: (...messages) => {
      input.history.push(...messages);
      historyCharCount.appendMany(messages);
    },
    runSubAgent: async (spec, task, carriedHistory) => {
      const signal = input.getSignal?.();
      return runAsSessionSpend(input.getSessionSpend?.(), "side", { id: spec.id, model: input.getModel() }, () => input.app.runtime.run(spec, {
        input: task,
        sessionId: liveSessionId(),
        workspaceId: input.projectId,
        ...(compositionUserId !== undefined ? { userId: compositionUserId } : {}),
        history: carriedHistory,
        ...(signal !== undefined ? { signal } : {})
      }), (run) => run.usage);
    },
    persistTranscript: async (nextHistory) => {
      await persistTranscript(input.sessionStore, liveSessionRecordId(), nextHistory);
    },
    getLastWorkflowReceipt: input.getLastWorkflowReceipt
  });
  const backgroundLaneSlashCommands = createBackgroundLaneSlashCommands<ChatSlashContext>({
    io: io, workspaceRoot: input.workspaceRoot,
    json: input.json, subagents: chatSubagents,
    getBackgroundTasks: () => input.backgroundTasks,
    waitForRunningBackgroundTasks: input.backgroundRuntime.waitForRunningBackgroundTasks,
    startBackgroundTask: input.backgroundRuntime.startBackgroundTask,
    resumeBackgroundTask: input.backgroundRuntime.resumeBackgroundTask,
    cancelBackgroundTask: input.backgroundRuntime.cancelBackgroundTask,
    // `/continue-task`; absent on runtime doubles that predate it, so the command is not registered there.
    ...(input.backgroundRuntime.continueBackgroundTask !== undefined
      ? { continueBackgroundTask: input.backgroundRuntime.continueBackgroundTask }
      : {}),
    followBackgroundTask: input.backgroundRuntime.followBackgroundTask,
    ...(input.getSignal !== undefined ? { getSignal: input.getSignal } : {}),
    ...(input.onBackgroundTaskFollowOutput !== undefined ? { onFollowOutput: input.onBackgroundTaskFollowOutput } : {}),
    routeMergeTask: (id) => {
      const routed = input.backgroundRuntime.prepareMergeTask(id);
      if ("prompt" in routed) {
        input.setPendingBackgroundMerge({ taskId: routed.taskId, artifactId: routed.artifactId, editStackStart: input.getEditStackSize?.() ?? input.editUndoStack.length });
      }
      return routed;
    },
    getLastWorkflowReceipt: input.getLastWorkflowReceipt,
    ...(taskSources.length > 0 ? { taskSources } : {})
  });
  const taskTreeSlashCommand = createTaskTreeSlashCommand<ChatSlashContext>({
    io: io,
    json: input.json,
    getReceipts: () => input.taskTreeReceipts,
    getBackgroundTasks: () => input.backgroundTasks,
    getTools: () => input.tools,
    getLastWorkflowReceipt: input.getLastWorkflowReceipt,
    waitForRunningBackgroundTasks: input.backgroundRuntime.waitForRunningBackgroundTasks,
    runTaskTree: (request) => runTaskTreeFromSlash(input, request),
    driveTaskTree: (request) => driveTaskTreeFromSlash(input, request),
    ...(input.getSignal !== undefined ? { getSignal: input.getSignal } : {})
  });
  const planSlashCommand = createPlanSlashCommand<ChatSlashContext>({
    io: io,
    json: input.json,
    getHistory: () => input.history,
    appendHistory: (...messages) => {
      input.history.push(...messages);
      historyCharCount.appendMany(messages);
    },
    ...(input.getSignal !== undefined ? { getSignal: input.getSignal } : {}),
    runModel: async (modelInput, carriedHistory) => {
      const signal = input.getSignal?.();
      return runAsSessionSpend(input.getSessionSpend?.(), "side", { id: "plan", model: input.getModel() }, () => input.app.runtime.run(input.getAgent().spec, {
        input: modelInput,
        sessionId: liveSessionId(),
        workspaceId: input.projectId,
        ...(compositionUserId !== undefined ? { userId: compositionUserId } : {}),
        ...(carriedHistory.length > 0 ? { history: [...carriedHistory] } : {}),
        ...(signal !== undefined ? { signal } : {})
      }), (run) => run.usage);
    },
    confirmStep: async (request, planJson) => {
      const signal = input.getSignal?.();
      const cancelled = () => signal?.aborted === true;
      if (cancelled()) return "aborted";
      if (input.promptIo.confirm !== undefined) {
        const approved = await confirmAddressed(input.promptIo, {
          command: request.command,
          risk: request.risk,
          ...(request.factor !== undefined ? { factor: request.factor } : {}),
          ...(signal !== undefined ? { signal } : {})
        }).catch(() => false);
        return cancelled() ? "aborted" : approved ? "approved" : "denied";
      }
      if (!planJson && hasInteractiveApprovalInput(input.promptIo, input.isTty) && input.inputLayer !== "ink") {
        const answer = await withControlPrompt(input.promptIo, {
          signal, allowLineSourceFallback: input.promptIo.stdin !== undefined || input.promptIo.readControlLine !== undefined || process.stdin.isTTY === true
        }, (session) =>
          session.readLine((origin) => {
            writeOut(input.promptIo, `\n  \u2691 step gate \u00b7 ${sanitizeExternalTerminalText(origin)} \u00b7 ${sanitizeExternalTerminalText(request.risk)}-risk${request.factor === "irreversible_step" ? " \u00b7 IRREVERSIBLE" : ""}\n  $ ${sanitizeExternalTerminalText(request.command)}\n${hasHiddenApprovalText([request.command, request.risk, request.factor]) ? `  ${APPROVAL_HIDDEN_TEXT_WARNING}\n` : ""}  [a]pprove \u00b7 [s]kip this step \u00b7 [q]uit the plan (default: skip) \u203a `);
          })).catch(() => undefined);
        // Only the card's listed choices count: [a]pprove, [s]kip, [q]uit. Any other answer skips the step.
        const choice = answer?.trim().toLowerCase() ?? "";
        if (cancelled() || /^(q|quit)$/.test(choice)) return "aborted";
        if (/^(a|approve)$/.test(choice)) return "approved";
        if (choice !== "" && !/^(s|skip)$/.test(choice)) writeOut(input.promptIo, "  No valid choice entered. The step did not run.\n"); // approval text never passes the receipt filter
      }
      return "skipped";
    },
    persistTranscript: async (nextHistory) => {
      await persistTranscript(input.sessionStore, liveSessionRecordId(), nextHistory);
    },
    getLastWorkflowReceipt: input.getLastWorkflowReceipt,
    // every drafted plan is saved as a Markdown file; `/plan edit` opens it in $EDITOR in line mode.
    getSessionId: liveSessionId,
    workspaceRoot: input.workspaceRoot,
    ...(io.env !== undefined ? { env: io.env } : {}),
    editorAvailable: () => !input.json && input.isTty && input.inputLayer !== "ink" && process.stdin.isTTY === true,
    confirmPlanRun: async (plan, planJson) => {
      const signal = input.getSignal?.();
      if (input.promptIo.confirm !== undefined) {
        return confirmAddressed(input.promptIo, {
          command: `run the edited plan: ${plan.goal} (${plan.steps.length} step${plan.steps.length === 1 ? "" : "s"})`,
          risk: "moderate",
          ...(signal !== undefined ? { signal } : {})
        }).catch(() => false);
      }
      if (planJson || !hasInteractiveApprovalInput(input.promptIo, input.isTty) || input.inputLayer === "ink") return false;
      // The chat's own control-prompt channel only (no standalone stdin reader is opened here).
      const answer = await withControlPrompt(input.promptIo, { ...(signal !== undefined ? { signal } : {}) }, (session) => session.readLine(() => {
        writeOut(io, "  Run the edited plan now? Steps that need approval still ask one by one. [y/N] \u203a ");
      })).catch(() => undefined);
      return /^(y|yes)$/i.test(answer?.trim() ?? "");
    },
    adoptPlan: (sourceSessionId) => adoptChatPlanFile(sourceSessionId, liveSessionId(), input.workspaceRoot),
    refreshPlanContext
  });
  const whySlashCommand = createWhySlashCommand<ChatSlashContext>({
    io: io,
    json: input.json,
    getLastRunOutput: input.getLastRunOutput,
    getLastTraceSink: input.getLastTraceSink,
    buildHealthRef: async () => healthRefFromSnapshot(await buildHealthSnapshotForChat()),
    now: () => new Date(),
    getLastWorkflowReceipt: input.getLastWorkflowReceipt
  });

  const realtimeAttachment = input.getRealtimeAttachment();
  const backgroundTaskCounts = countChatBackgroundTasks(input.backgroundTasks);
  const notificationTaskCounts = {
    ...backgroundTaskCounts,
    attention: backgroundTaskCounts.failed + backgroundTaskCounts.stale
  };
  const setupPolicySnapshot = {
    configured: input.config.setup !== undefined,
    completed: input.config.setup?.completedAt !== undefined,
    ...(input.config.setup?.realtimePolicy !== undefined ? { realtimePolicy: input.config.setup.realtimePolicy } : {}),
    ...(input.config.setup?.notificationPolicy !== undefined ? { notificationPolicy: input.config.setup.notificationPolicy } : {}),
    ...(input.config.setup?.smokePreference !== undefined ? { smokePreference: input.config.setup.smokePreference } : {})
  };
  const getChatHomeState = () => ({
    agentId: CHAT_AGENT_ID,
    model: input.getModel(),
    providerId: input.getActiveProviderId(),
    workspaceRoot: input.workspaceRoot,
    projectId: input.projectId,
    sessionId: liveSessionId(),
    setupConfigured: input.config.setup?.completedAt !== undefined,
    isTty: input.isTty,
    historyMessages: input.history.length,
    userTurns: input.history.filter((message) => message.role === "user").length,
    pinnedContexts: input.pinnedContexts.length,
    backgroundTasks: input.backgroundTasks.length
  });
  const builtins: ChatBuiltinSlashCommandRegistrationInput<ChatSlashContext> = {
    projectInit: {
      sandbox: input.mentionSandbox,
      // Both surfaces already pass the session workspace and env here. Reuse their instruction-load
      // decision at command time, including trust changes made after the slash registry was built.
      getTrustAllowsFileInstructions: () => directoryTrustAllowsRelaxations({
        workspaceRoot: input.workspaceRoot,
        env: input.io.env ?? process.env
      }),
      memory: input.memory,
      agentId: input.getAgent().spec.id,
      projectId: input.projectId,
      io: io,
      json: input.json,
      getLastWorkflowReceipt: input.getLastWorkflowReceipt
    },
    build: {
      sandbox: input.mentionSandbox,
      io,
      json: input.json,
      getModel: input.getModel,
      ...(input.promptIo.confirm !== undefined ? { confirm: input.promptIo.confirm } : {})
    },
    home: {
      io: io,
      json: input.json,
      getHome: getChatHomeState,
      getLastWorkflowReceipt: input.getLastWorkflowReceipt,
      // The interactive TUI (Ink input layer) prints /home into its transcript under its own welcome.
      surface: input.inputLayer === "ink" ? "tui" : "line"
    },
    now: {
      io: io,
      json: input.json,
      getHome: getChatHomeState,
      getAssistantText: input.getLastAssistantMessage,
      getEditCount: () => input.editUndoStack.length,
      getLastWorkflowReceipt: input.getLastWorkflowReceipt,
      ...(input.getActiveTurnQueueSnapshot !== undefined ? { getQueueSnapshot: input.getActiveTurnQueueSnapshot } : {})
    },
    activity: {
      io: io,
      json: input.json,
      isTty: input.isTty,
      usingReadline: input.usingReadline,
      rich: chatRichEnabled(input.rich, input.operatorState),
      ...(input.activityIndicatorEnabled !== undefined ? { activityIndicatorEnabled: input.activityIndicatorEnabled } : {}),
      ...(io.stdout?.columns !== undefined ? { terminalColumns: io.stdout.columns } : {}),
      maxRetries: input.maxRetries,
      getModel: input.getModel,
      getTurn: input.getTurn,
      getLastWorkflowReceipt: input.getLastWorkflowReceipt,
      ...(input.getActiveTurnQueueSnapshot !== undefined ? { getQueueSnapshot: input.getActiveTurnQueueSnapshot } : {})
    },
    queue: {
      io: io,
      json: input.json,
      ...(input.inputLayer === "ink" ? { compactIdle: true } : {}),
      getSnapshot: input.getActiveTurnQueueSnapshot ?? emptyChatActiveTurnQueueSnapshot,
      ...(input.removeActiveTurnQueueItem !== undefined ? { removeItem: input.removeActiveTurnQueueItem } : {}),
      ...(input.editActiveTurnQueueItem !== undefined ? { editItem: input.editActiveTurnQueueItem } : {}),
      ...(input.moveActiveTurnQueueItem !== undefined ? { moveItem: input.moveActiveTurnQueueItem } : {}),
      ...(input.clearActiveTurnQueue !== undefined ? { clearItems: input.clearActiveTurnQueue } : {}),
      getLastWorkflowReceipt: input.getLastWorkflowReceipt
    },
    turnActions: {
      io: io,
      json: input.json,
      getAssistantText: input.getLastAssistantMessage,
      getEditCount: () => input.editUndoStack.length,
      getLastWorkflowReceipt: input.getLastWorkflowReceipt
    },
    help: {
      io: io,
      json: input.json,
      getLastWorkflowReceipt: input.getLastWorkflowReceipt,
      ...(input.surfaceCommands !== undefined ? { getSurfaceCommands: () => input.surfaceCommands ?? [] } : {})
    },
    scheduleWorkspaceRoot: input.workspaceRoot,
    isReservedWorkflowCommand: (command) => {
      if (runtime === undefined) return false;
      return savedWorkflowTokenReserved(runtime.registry, command);
    },
    projectInstructions: {
      io: io,
      json: input.json,
      getStatus: input.getProjectInstructionStatus,
      reload: input.reloadProjectInstructions,
      getLastWorkflowReceipt: input.getLastWorkflowReceipt
    },
    handoff: {
      io: io,
      json: input.json,
      getLastWorkflowReceipt: input.getLastWorkflowReceipt,
      buildReceipt: () => buildHandoffReceipt({
        sessionId: liveSessionId(),
        projectId: input.projectId,
        workspaceRoot: input.workspaceRoot,
        model: input.getModel(),
        providerId: liveRouteProvider(),
        turns: input.history.filter((message) => message.role === "user").length,
        historyMessages: input.history.length,
        cost: input.sessionCost,
        context: buildContextSnapshotForChat(),
        projectInstructions: input.getProjectInstructionStatus()
      })
    },
    terminalSetup: {
      io: io,
      json: input.json,
      isTty: input.isTty,
      usingReadline: input.usingReadline,
      // OMEGA-QA-042 — the TUI reads raw-mode keys itself, so readline is not the capability test.
      ...(input.inputLayer !== undefined ? { inputLayer: input.inputLayer } : {}),
      env: io.env ?? process.env,
      getRichRendering: () => chatRichEnabled(input.rich, input.operatorState),
      ...(input.activityIndicatorEnabled !== undefined ? { activityIndicatorEnabled: input.activityIndicatorEnabled } : {}),
      getOperator: () => operatorSnapshot(input.operatorState),
      restoredInputHistoryEntries: input.restoredInputHistoryEntries,
      getLastWorkflowReceipt: input.getLastWorkflowReceipt
    },
    connection: {
      io: io,
      json: input.json,
      getLastWorkflowReceipt: input.getLastWorkflowReceipt,
      localSnapshot: {
        protocol: "omega-chat-connection-local-snapshot/v0",
        status: "local-only",
        checksRun: false,
        session: {
          get id() { return liveSessionId(); },
          projectId: input.projectId
        },
        terminal: {
          isTty: input.isTty,
          usingReadline: input.usingReadline
        },
        realtime: {
          attached: realtimeAttachment !== undefined,
          ...(realtimeAttachment !== undefined ? {
            sessionId: realtimeAttachment.sessionId,
            serverUrl: realtimeAttachment.serverUrl
          } : {})
        },
        backgroundTasks: backgroundTaskCounts,
        setup: setupPolicySnapshot,
        commands: {
          status: "/status --json",
          sessions: "/sessions --json",
          channels: "/channels --json",
          notifications: "/notifications --json",
          realtime: "/realtime --json",
          tasks: "/tasks --json"
        },
        safety: {
          commandOnly: true,
          runsCommands: false,
          runsShell: false,
          opensBrowser: false,
          startsOAuth: false,
          readsSecrets: false,
          liveNetwork: false,
          writes: false,
          modelTurn: false
        }
      }
    },
    channels: {
      io: io,
      json: input.json,
      getLastWorkflowReceipt: input.getLastWorkflowReceipt,
      localSnapshot: {
        protocol: "omega-chat-channels-local-snapshot/v0",
        status: "local-only",
        checksRun: false,
        session: {
          get id() { return liveSessionId(); },
          projectId: input.projectId
        },
        terminal: {
          isTty: input.isTty,
          usingReadline: input.usingReadline
        },
        realtime: {
          attached: realtimeAttachment !== undefined,
          ...(realtimeAttachment !== undefined ? {
            sessionId: realtimeAttachment.sessionId,
            serverUrl: realtimeAttachment.serverUrl
          } : {})
        },
        backgroundTasks: backgroundTaskCounts,
        setup: setupPolicySnapshot,
        commands: {
          status: "/status --json",
          copyContext: "/copy-context --json",
          notifications: "/notifications --json",
          handoff: "/handoff --json",
          sessions: "/sessions --json",
          realtime: "/realtime --json"
        },
        safety: {
          commandOnly: true,
          runsCommands: false,
          runsShell: false,
          opensBrowser: false,
          startsOAuth: false,
          readsSecrets: false,
          liveNetwork: false,
          writes: false,
          modelTurn: false
        }
      }
    },
    notifications: {
      io: io,
      json: input.json,
      get sessionId() { return liveSessionId(); },
      projectId: input.projectId,
      isTty: input.isTty,
      usingReadline: input.usingReadline,
      getLastWorkflowReceipt: input.getLastWorkflowReceipt,
      localSnapshot: {
        protocol: "omega-chat-notifications-local-snapshot/v0",
        status: "local-only",
        checksRun: false,
        session: {
          get id() { return liveSessionId(); },
          projectId: input.projectId
        },
        terminal: {
          isTty: input.isTty,
          usingReadline: input.usingReadline
        },
        realtime: {
          attached: realtimeAttachment !== undefined,
          ...(realtimeAttachment !== undefined ? {
            sessionId: realtimeAttachment.sessionId,
            serverUrl: realtimeAttachment.serverUrl
          } : {})
        },
        backgroundTasks: notificationTaskCounts,
        setup: setupPolicySnapshot,
        commands: {
          status: "/status --json",
          tasks: "/tasks --json",
          copyContext: "/copy-context --json",
          channels: "/channels --json",
          release: "/release --json",
          handoff: "/handoff --json",
          sessions: "/sessions --json",
          realtimeNotifications: "/realtime notifications --once --json"
        },
        safety: {
          commandOnly: true,
          runsCommands: false,
          runsShell: false,
          opensBrowser: false,
          startsOAuth: false,
          readsSecrets: false,
          liveNetwork: false,
          writes: false,
          deliversNotifications: false,
          probesExternalMessaging: false,
          modelTurn: false
        }
      },
      getBackgroundTasks: () => input.backgroundTasks
    },
    auth: authSlashCommands,
    bug: {
      io: io,
      json: input.json,
      get sessionId() { return liveSessionId(); },
      projectId: input.projectId,
      workspaceRoot: input.workspaceRoot,
      getProviderId: input.getActiveProviderId,
      operator: input.operatorState,
      getModel: input.getModel,
      getTurns: () => input.history.filter((message) => message.role === "user").length,
      getHistoryMessages: () => input.history.length,
      getLastWorkflowReceipt: input.getLastWorkflowReceipt
    },
    pr: input.pr ?? {
      io,
      json: input.json,
      workspaceRoot: input.workspaceRoot,
      ...(input.getSignal !== undefined ? { getSignal: input.getSignal } : {}),
      confirm: (request) => requestChatConfirmation(input.promptIo, input.isTty && !input.json, request)
    },
    prComments: {
      io: io,
      json: input.json,
      get sessionId() { return liveSessionId(); },
      projectId: input.projectId,
      workspaceRoot: input.workspaceRoot,
      getProviderId: input.getActiveProviderId,
      getModel: input.getModel,
      getLastWorkflowReceipt: input.getLastWorkflowReceipt
    },
    verification: {
      io: io,
      json: input.json,
      getLastWorkflowReceipt: input.getLastWorkflowReceipt,
      ...(input.verifyTree !== undefined ? { verifyTree: input.verifyTree } : {})
    },
    dogfood: {
      io: io,
      json: input.json,
      workspaceRoot: input.workspaceRoot,
      projectId: input.projectId,
      get sessionId() { return liveSessionId(); },
      isTty: input.isTty,
      usingReadline: input.usingReadline,
      rich: chatRichEnabled(input.rich, input.operatorState),
      getModel: input.getModel,
      getProviderId: input.getActiveProviderId,
      getTurn: () => input.history.filter((message) => message.role === "user").length,
      getHistoryMessages: () => input.history.length,
      getLastWorkflowReceipt: input.getLastWorkflowReceipt
    },
    externalPlatform: externalPlatformSlashCommands,
    cost: costSlashCommand,
    health: healthSlashCommands,
    capability: capabilitySlashCommands,
    realtime: realtimeSlashCommand,
    team: teamSlashCommands,
    model: modelSlashCommands,
    compact: {
      io: io,
      json: input.json,
      getLastWorkflowReceipt: input.getLastWorkflowReceipt,
      autoOptIn: {
        get: () => (compactDisabledForInvocation ? autoCompactSavedOptIn : loadAutoCompactOptIn)(compactPreferencePath),
        set: (on: boolean) => saveAutoCompactOptIn(on, compactPreferencePath),
        disabledForInvocation: compactDisabledForInvocation,
        storePath: compactPreferencePath,
        unreadable: () => autoCompactPreferencesUnreadable(compactPreferencePath),
        foldPct: () => autoCompactionThresholdsFor(input.getModel(), overlayVendor()).consentPct
      },
      compact: async (requestedArgs, ctx) => {
        // The model's compaction settings (model registry overlay): a turn count for bare /compact.
        const compactArgs = compactArgsForModel(requestedArgs, input.getModel(), overlayVendor());
        // The history this fold reads; anything appended while the summary runs is kept on landing.
        const snapshot = [...input.history];
        const plan = planContextCompaction(snapshot, { maxTokens: 0, keepRecent: compactKeepRecentMessages(snapshot, compactArgs), force: true }); // --keep-recent <n> keeps the last n turns
        if (plan.toSummarize.length === 0) {
          return buildCompactReceipt({
            args: compactArgs,
            plan,
            status: "noop",
            sessionId: liveSessionId(),
            projectId: input.projectId,
            workspaceRoot: input.workspaceRoot,
            model: input.getModel(),
            providerId: liveRouteProvider(),
            totalMessages: input.history.length
          });
        }
        if (compactArgs.dryRun) {
          return buildCompactReceipt({
            args: compactArgs,
            plan,
            status: "planned",
            sessionId: liveSessionId(),
            projectId: input.projectId,
            workspaceRoot: input.workspaceRoot,
            model: input.getModel(),
            providerId: liveRouteProvider(),
            totalMessages: input.history.length
          });
        }
        const foldedTurns = turnsFoldedBy(plan.toSummarize) ?? plan.toSummarize.filter((message) => message.role === "user").length, foldedTokens = estimateContextTokens(plan.toSummarize); // active route S5: a span below the floor (the summary request's own overhead) keeps its turns with no model call
        if (compactSpanTooShort(foldedTokens)) return compactTooShortReceipt(buildCompactReceipt({ args: compactArgs, plan, status: "refused", reason: COMPACT_TOO_SHORT_REASON, sessionId: liveSessionId(), projectId: input.projectId, workspaceRoot: input.workspaceRoot, model: input.getModel(), providerId: input.getActiveProviderId(), totalMessages: snapshot.length }), foldedTurns, foldedTokens);
        if (!input.json && !compactArgs.json) writeOut(io, `\n  Compacting ${compactFoldedTurnsText(plan.toSummarize)} (~${plan.estimatedTokens} tokens)...\n`);
        const signal = ctx.autoCompactionSignal ?? input.getSignal?.();
        const agent = input.getAgent().spec;
        // Each refusal below is a structured receipt (`status` + `reason`, rendered as JSON under
        // --json), never a thrown error: nothing was folded, and the caller is told why.
        let summaryUsage: ModelUsage | undefined;
        let summaryModel: string | undefined;
        let fastModelSkipped: ChatCompactReceipt["runtime"]["fastModelSkipped"];
        const foldedNothing = (status: "cancelled" | "refused", reason: string) => buildCompactReceipt({
          args: compactArgs,
          plan,
          status,
          reason,
          sessionId: liveSessionId(),
          projectId: input.projectId,
          workspaceRoot: input.workspaceRoot,
          model: input.getModel(),
          providerId: liveRouteProvider(),
          totalMessages: snapshot.length,
          ...(summaryUsage !== undefined ? { summaryUsage } : {}),
          ...(summaryModel !== undefined ? { summaryModel } : {}),
          ...(fastModelSkipped !== undefined ? { fastModelSkipped } : {})
        });
        const refuseBeforeCall = (reason: string) => {
          const receipt = foldedNothing("refused", reason);
          return { ...receipt, safety: { ...receipt.safety, modelSummaryCall: false } };
        };
        // The text compaction renderer represents images with bounded attachment placeholders. Keep
        // refusing audio/files until their transcript representation can preserve what the helper saw.
        if (plan.toSummarize.some(m => typeof m.content !== "string" && m.content.some(p => p.type !== "text" && p.type !== "event" && p.type !== "image"))) {
          return refuseBeforeCall("the selected messages contain content the text summarizer cannot represent");
        }
        const automatic = ctx.autoCompactionSignal !== undefined;
        // The workflow/tool projection wrapper on the registry does not advertise route limits.
        const provider = input.getProvider?.() ?? input.provider;
        if (provider.id !== input.getActiveProviderId()) return refuseBeforeCall("the active model changed; could not size the complete summary request");
        const instructions = automatic ? COMPACT_HELPER_INSTRUCTIONS : (agent.instructions ?? "");
        const compactionSettings = effectiveCompactionSettings(input.getModel(), overlayVendor());
        /** What a route can take: its window, and the part of it kept free for the summary. */
        type SummaryRoom = { readonly window: number; readonly maxOutputTokens: number };
        const summaryRoom = (model: string, route: ModelProvider): SummaryRoom | undefined => {
          const window = overlaySessionContextWindow(model, route, overlayVendor()) ?? modelContextWindow(route).tokens; // an overlay window (omega models edit --context) is the person's own statement
          const maxOutputTokens = Math.min(4096, Math.floor(window / 4), route.limits?.outputTokens?.value ?? 4096);
          return Number.isSafeInteger(maxOutputTokens) && maxOutputTokens >= 1 ? { window, maxOutputTokens } : undefined;
        };

        // A long transcript can make the summarizer's own prompt overflow before the model has a
        // chance to compact it. Keep whole conversation turns in bounded chunks, then reduce the
        // partial summaries until one final summary fits. This is also used by automatic compaction.
        type SummaryRun = Pick<RunOutput, "id" | "traceId" | "content">;
        const makeSummaryRequest = (source: readonly Message[], prompt: string): { readonly messages: Message[]; readonly transcript: Message } => {
          const transcript: Message = { role: "user", content: `${COMPACT_TRANSCRIPT_HEADER}\n${foldedTurnsLine(source)}${renderCompactionTranscript(source)}`,
            metadata: { [ORGANIZED_COMPACTION_PINNED_METADATA_KEY]: true } };
          return { messages: [{ role: "system", content: instructions }, transcript, { role: "user", content: prompt }], transcript };
        };
        const fitsSummary = (source: readonly Message[], prompt: string, room: SummaryRoom): boolean =>
          estimateContextTokens(makeSummaryRequest(source, prompt).messages) + room.maxOutputTokens <= room.window;
        const usageTotal = (left: ModelUsage | undefined, right: ModelUsage | undefined): ModelUsage | undefined => {
          if (left === undefined) return right;
          if (right === undefined) return left;
          const out: Record<string, number | boolean> = { ...left };
          for (const [key, value] of Object.entries(right)) {
            if (typeof value === "number") out[key] = (typeof out[key] === "number" ? out[key] as number : 0) + value;
            else if (out[key] === undefined) out[key] = value;
          }
          return out as ModelUsage;
        };
        // A normal agent turn admits a working view of history, not necessarily the messages
        // it was given. Dispatch the helper request without that view or a tool loop.
        const helperSummary = async (route: ModelProvider, model: string, messages: Message[], maxOutputTokens: number): Promise<SummaryRun | undefined> => {
          summaryModel = model;
          // The helper call is session spend: /cost and the session token and cost budgets count it.
          const response = await runAsSessionSpend(input.getSessionSpend?.(), "compaction", { id: "compaction", model }, () => generateViaStream(route, {
            agent: { id: "chat-compaction", name: "Chat compaction", model, instructions },
            messages, tools: [], toolChoice: "none", modalities: ["text"], maxOutputTokens,
            ...(signal !== undefined ? { signal } : {})
          }, { stream: spendBudgetLedgerForProvider(route) === undefined }), reportedUsageForSpendResponse);
          summaryUsage = usageTotal(summaryUsage, reportedUsageForSpendResponse(response));
          if (response.truncation || response.decline || response.toolCalls?.length || response.handoff) return undefined;
          const id = randomUUID();
          return { id, traceId: id, content: response.content };
        };
        // On a route that caches prompts, an automatic fold first asks the active model in a fork of the session's last
        // request: the same prefix (a cache read), then any earlier turns that request left out and the same summary
        // prompt (compaction-fork.ts). Undefined sends the helper request. A fork that was sent is session spend too.
        const forkSummary = async (room: SummaryRoom): Promise<SummaryRun | undefined> => {
          const route = input.app.runtime.providers.get(provider.id);
          const model = provider.route?.modelId ?? provider.requestModel ?? input.getModel();
          const fork = await runAsSessionSpend(input.getSessionSpend?.(), "compaction", { id: "compaction", model }, () => compactionCacheFork({
            dispatchProvider: route, agentId: agent.id, snapshot, plan, prompt, window: room.window, maxOutputTokens: room.maxOutputTokens,
            stream: spendBudgetLedgerForProvider(route) === undefined, enabled: compactionSettings.cacheFork !== false,
            ...(signal !== undefined ? { signal } : {})
          }), (outcome) => ("response" in outcome ? reportedUsageForSpendResponse(outcome.response) : undefined));
          if (fork.kind === "skipped") return undefined;
          summaryModel = model;
          if ("response" in fork) summaryUsage = usageTotal(summaryUsage, reportedUsageForSpendResponse(fork.response));
          if (fork.kind !== "summary") return undefined;
          const id = randomUUID();
          return { id, traceId: id, content: fork.response.content };
        };
        const runSummary = async (source: readonly Message[], prompt: string, room: SummaryRoom): Promise<SummaryRun | undefined> => {
          const request = makeSummaryRequest(source, prompt);
          if (!fitsSummary(source, prompt, room)) return undefined;
          if (automatic) {
            return helperSummary(input.app.runtime.providers.get(provider.id), provider.route?.modelId ?? provider.requestModel ?? input.getModel(), request.messages, room.maxOutputTokens);
          }
          summaryModel = input.getModel();
          // Keep manual compaction's memory selection and metering, but pin the complete rendered
          // transcript outside its context manager's evictable working set.
          const { toolAccess: _toolAccess, ...restrictedAgent } = agent;
          const run = await runAsSessionSpend(input.getSessionSpend?.(), "compaction", { id: "compaction", model: input.getModel() }, () => input.app.runtime.run({ ...restrictedAgent, tools: [], handoffs: [] }, {
            input: prompt, sessionId: liveSessionId(), workspaceId: input.projectId, history: [request.transcript],
            ...(ownField(input, "userId") !== undefined ? { userId: ownField(input, "userId")! } : {}),
            ...(signal !== undefined ? { signal } : {})
          }, { strictToolAllowlist: true, skipAdversarialVerify: true, modelSettings: { maxOutputTokens: room.maxOutputTokens }, failOnOutputTruncation: true }), (run) => run.usage);
          summaryUsage = usageTotal(summaryUsage, run.usage);
          return run;
        };
        const promptFor = (source: readonly Message[], merge = false): string => {
          const sourceTokens = estimateContextTokens(source);
          const base = buildCompactPrompt(compactArgs.instructions, input.getProjectInstructionStatus().sources, sourceTokens, compactionStrategyInstruction(compactionSettings.strategy));
          return merge ? `${base}\nMerge the partial summaries in the reference material into one concise, complete summary. Output ONLY the merged summary.` : base;
        };
        const splitSummarySource = (source: readonly Message[], room: SummaryRoom): Message[][] => splitCompactionTurns(
          source,
          (candidate) => fitsSummary(candidate, promptFor(candidate), room)
        );
        const prompt = promptFor(plan.toSummarize);
        let summaryRun: SummaryRun | undefined;
        // The fast tier is a preference: whatever keeps it from writing the summary is reported, and the active model
        // is asked once. A stop is not such a failure (see isCompactionStop): it ends the fold.
        const { fastModel } = compactionSettings;
        if (fastModel !== undefined && fastModel !== input.getModel()) {
          const skipFast = (reason: string) => { fastModelSkipped = { model: fastModel, reason }; };
          const fast = await input.resolveCompactionProvider?.(fastModel);
          if (fast !== undefined && "refused" in fast) skipFast(fast.refused);
          else if (fast !== undefined) {
            const room = summaryRoom(fast.model, fast.provider);
            // One request only: a span the fast model cannot take whole goes to the active model, in parts if needed.
            if (room === undefined || !fitsSummary(plan.toSummarize, prompt, room)) skipFast("its context window cannot hold the summary request.");
            else {
              try {
                summaryRun = await helperSummary(fast.provider, fast.model, makeSummaryRequest(plan.toSummarize, prompt).messages, room.maxOutputTokens);
                if (summaryRun === undefined || contentToText(summaryRun.content).trim().length === 0) {
                  summaryRun = undefined;
                  skipFast("it did not return a complete text summary.");
                }
              } catch (error) {
                if (isCompactionStop(error, signal)) throw error;
                skipFast(`its call failed (${redactSensitiveText(error instanceof Error ? error.message : String(error)).split("\n", 1)[0]!.slice(0, 200)}).`);
              }
            }
          }
          if (signal?.aborted === true) return foldedNothing("cancelled", "stopped before anything was folded");
        }
        if (summaryRun === undefined) {
          // The fast model may already have been asked; then the receipt must not say that no call was made.
          const refuseActive = (reason: string) => summaryModel === undefined ? refuseBeforeCall(reason) : foldedNothing("refused", reason);
          const room = summaryRoom(input.getModel(), provider);
          if (room === undefined) return refuseActive("the model window leaves no room for a summary");
          // An automatic fold tries the cache-safe fork first (forkSummary above); the helper request follows if it gives no summary.
          if (automatic) summaryRun = await forkSummary(room);
          if (summaryRun !== undefined) {
            // The fork wrote the summary.
          } else if (fitsSummary(plan.toSummarize, prompt, room)) {
            summaryRun = await runSummary(plan.toSummarize, prompt, room);
          } else {
            const chunks = splitSummarySource(plan.toSummarize, room);
            if (chunks.length <= 1 || chunks.some((chunk) => !fitsSummary(chunk, promptFor(chunk), room))) {
              return refuseActive("the smallest complete summary chunk and output reserve exceed the estimated model window");
            }
            let partials: string[] = [];
            for (const chunk of chunks) {
              const partial = await runSummary(chunk, promptFor(chunk), room);
              if (partial === undefined || contentToText(partial.content).trim().length === 0) return foldedNothing("refused", "the helper did not return a complete text summary");
              partials.push(contentToText(partial.content));
              summaryRun = partial;
            }
            // Reduce partials in bounded groups. A very small context window may need more than one
            // merge pass, but every request remains independently fit before dispatch.
            while (partials.length > 1) {
              const groups: string[][] = [];
              let group: string[] = [];
              for (const partial of partials) {
                const candidate = [...group, partial];
                const source: Message[] = [{ role: "user", content: candidate.join("\n\n--- Partial summary ---\n\n") }];
                if (group.length > 0 && !fitsSummary(source, promptFor(source, true), room)) {
                  groups.push(group);
                  group = [partial];
                } else group = candidate;
              }
              if (group.length > 0) groups.push(group);
              const next: string[] = [];
              for (const entries of groups) {
                const source: Message[] = [{ role: "user", content: entries.join("\n\n--- Partial summary ---\n\n") }];
                const merged = await runSummary(source, promptFor(source, true), room);
                if (merged === undefined || contentToText(merged.content).trim().length === 0) return foldedNothing("refused", "the helper did not return a complete merged summary");
                next.push(contentToText(merged.content));
                summaryRun = merged;
              }
              if (next.length === partials.length) return foldedNothing("refused", "the partial summaries could not be merged within the model window");
              partials = next;
            }
            summaryRun = { ...(summaryRun as SummaryRun), content: partials[0]! };
          }
        }
        // A stop that raced the summary's arrival still means stop: nothing is folded.
        if (signal?.aborted === true) {
          return foldedNothing("cancelled", "stopped before anything was folded");
        }
        if (summaryRun === undefined) return foldedNothing("refused", "the helper did not return a complete text summary");
        const summary = contentToText(summaryRun.content);
        if (summary.trim().length === 0) {
          // Folding in an empty summary would silently erase the conversation it was meant to keep.
          return foldedNothing("refused", "the summary came back empty — try /compact again or switch model");
        }
        // W2-01 — anti-stale framing: the summary is REFERENCE, never fresher than the live turn.
        const summaryMessage = { role: "user" as const, content: `${COMPACT_SUMMARY_HEADER}\n${COMPACT_SUMMARY_FENCE_HEADER}\n${fencedJsonString(summary)}`, metadata: { ...compactionSummaryMetadata(plan.toSummarize), omegaSyntheticTurn: "compact-summary" } }; // fenced: it can repeat quoted or tool text
        // Messages that arrived while the summary ran (a turn streaming beside /compact) are kept. If
        // something REWROTE the transcript meanwhile (/clear, /new, a rewind), the plan no longer
        // describes it, and folding would resurrect or drop the wrong messages: fold nothing.
        const messagesBefore = input.history.length;
        const adoption = landCompactionOnLiveHistory(input.history, snapshot, summaryMessage, plan.keep, true, (candidate) => historyCharCount.replace(candidate)); // active route S5: manual and automatic folds land only when the transcript gets smaller
        if (adoption === "no-savings") {
          return { ...foldedNothing("refused", "the summary would not reduce the estimated transcript tokens"), [COMPACT_KEPT_TURNS]: { kind: "not-shorter" as const, turns: foldedTurns, ...estimateCompactionOnLiveHistory(input.history, snapshot, summaryMessage, plan.keep) } };
        }
        if (adoption === "stale") {
          return foldedNothing("refused", "the conversation changed while the summary was being written — run /compact again");
        }
        refreshPlanContext();
        const messagesAfter = input.history.length;
        const { estTokensBefore, estTokensAfter } = adoption;
        await persistTranscript(input.sessionStore, liveSessionRecordId(), input.history);
        // Telemetry is best effort: an exporter failure cannot turn an adopted fold into a refusal.
        try {
          await input.app.runtime.trace.record(traceEvent(summaryRun.traceId, summaryRun.id, "context.compacted", {
            messagesBefore, messagesAfter, estTokensBefore, estTokensAfter
          }));
        } catch { /* The local receipt still carries the boundary. */ }
        return buildCompactReceipt({
          args: compactArgs,
          plan,
          status: "compacted",
          sessionId: liveSessionId(),
          projectId: input.projectId,
          workspaceRoot: input.workspaceRoot,
          model: input.getModel(),
          providerId: liveRouteProvider(),
          totalMessages: snapshot.length,
          transcriptMessages: messagesAfter,
          boundary: { type: "context.compacted", estTokensBefore, estTokensAfter },
          ...(summaryUsage !== undefined ? { summaryUsage } : {}),
          ...(summaryModel !== undefined ? { summaryModel } : {}),
          ...(fastModelSkipped !== undefined ? { fastModelSkipped } : {}),
          summary
        });
      }
    },
    workflowRoute: workflowRouteSlashCommand,
    workflowModes: workflowModeSlashCommands,
    plan: planSlashCommand,
    status: {
      io: io,
      json: input.json,
      ...(input.inputLayer === "ink" ? { compact: true } : {}),
      buildStatus: () => {
        const vtStats = input.verifyTree?.getStats();
        const tdbStatus = input.trajectDb?.getStatus();
        const lmTelemetry = input.livingMemory?.telemetry();
        const monthlyQuota = input.getGatewayMonthlyQuota?.();
        const smartRouting = input.getMcpSmartRouting?.();
        return {
          sessionId: liveSessionId(),
          agentId: input.getAgent().spec.id,
          model: input.getModel(), requestedModel: input.requestedModel?.get(),
          provider: liveRouteProvider(),
          projectId: input.projectId,
          workspaceRoot: input.workspaceRoot,
          ...(io.profile !== undefined ? { profile: io.profile } : {}),
          stateDirectory: resolveChatStateDirectory(input.workspaceRoot, input.io.env ?? process.env, input.config.stateDir),
          turns: countTurns(input.history), // a `/compact` summary row stands for the turns it folded, a steering row is not a turn
          cost: input.sessionCost,
          operator: operatorSnapshot(input.operatorState),
          ...(vtStats !== undefined ? {
            verifyTree: {
              mode: vtStats.mode,
              ...(vtStats.lastReceipt !== undefined ? { lastVerdict: vtStats.lastReceipt.verdict } : {}),
              totalRuns: vtStats.totalRuns,
              totalRollbacks: vtStats.totalRollbacks
            }
          } : {}),
          ...(tdbStatus !== undefined ? (() => {
            const tdbUrl = ownField(tdbStatus, "url");
            return {
              trajectDb: {
                mode: tdbStatus.mode,
                connected: tdbStatus.connected,
                ...(tdbUrl !== undefined ? { url: tdbUrl } : {}),
                recallEnabled: tdbStatus.recallEnabled,
                totalTrajectories: tdbStatus.totalTrajectories
              }
            };
          })() : {}),
          ...(lmTelemetry !== undefined ? { livingMemory: lmTelemetry } : {}),
          ...(monthlyQuota !== undefined ? { monthlyQuota } : {}),
          ...(smartRouting?.active === true ? { mcpSmartRouting: smartRouting } : {}),
          ...(typeof input.mentionSandbox.describeConfinement === "function"
            ? { sandbox: input.mentionSandbox.describeConfinement() }
            : {})
        };
      },
      ...(input.getActiveTurnQueueSnapshot !== undefined ? { getQueueSnapshot: input.getActiveTurnQueueSnapshot } : {}),
      getLastWorkflowReceipt: input.getLastWorkflowReceipt
    },
    state: {
      io,
      json: input.json,
      workspaceRoot: input.workspaceRoot,
      ...(input.config.stateDir !== undefined ? { configuredStateDir: input.config.stateDir } : {})
    },
    sessions: sessionsSlashCommand,
    configSafety: configSafetySlashCommands,
    setup: {
      io: io,
      json: input.json,
      cfgArgs: input.cfgArgs,
      workspaceRoot: input.workspaceRoot,
      projectId: input.projectId,
      config: input.config,
      provider: input.provider,
      getModel: input.getModel,
      maxRetries: input.maxRetries,
      isPlain: () => !chatRichEnabled(input.rich, input.operatorState),
      learningEnabled: input.learningEnabled,
      preactionDeny: input.preactionDeny,
      tokenBudget: input.sentinelTokenBudget,
      costBudgetUsd: input.sentinelCostBudgetUsd,
      hasMcpServers: (input.config.mcpServers?.length ?? 0) > 0,
      mcpNotes: input.mcpNotes,
      mcpToolCount: input.mcpToolNames.size,
      ...(input.promptIo.withControlPrompt !== undefined ? { withControlPrompt: input.promptIo.withControlPrompt } : {}),
      ...(input.getSignal !== undefined ? { getSignal: input.getSignal } : {}),
      resolveStoredCredentials: () => inspectSetupStoredCredentials(io.env ?? process.env),
      sandboxReadFile: (target) => input.mentionSandbox.readFile(target),
      getLastWorkflowReceipt: input.getLastWorkflowReceipt
    },
    readiness: {
      io: io,
      json: input.json,
      captureCommandOutput: captureOutput,
      persistReleaseRun: async ({ receipt }) => persistChatM1ReleaseRunArtifact({
        workspaceRoot: input.workspaceRoot,
        projectId: input.projectId,
        sessionId: liveSessionId(),
        receipt
      }),
      inspectReleaseRun: async () => inspectChatM1ReleaseRunArtifact({
        workspaceRoot: input.workspaceRoot,
        projectId: input.projectId,
        sessionId: liveSessionId()
      }),
      persistReleasePackageProof: async ({ receipt }) => persistChatM1ReleasePackageProofArtifact({
        workspaceRoot: input.workspaceRoot,
        projectId: input.projectId,
        sessionId: liveSessionId(),
        receipt
      }),
      inspectReleasePackageProof: async () => inspectChatM1ReleasePackageProofArtifact({
        workspaceRoot: input.workspaceRoot,
        projectId: input.projectId,
        sessionId: liveSessionId()
      }),
      buildReadiness: async () => {
        const health = await buildHealthSnapshotForChat();
        const lastWorkflowReceipt = input.getLastWorkflowReceipt();
        return buildM1Readiness({
          workspaceRoot: input.workspaceRoot,
          projectId: input.projectId,
          sessionId: liveSessionId(),
          model: input.getModel(),
          providerId: liveRouteProvider(),
          setupConfigured: input.config.setup?.completedAt !== undefined,
          toolCount: input.tools.length,
          mcpToolCount: input.mcpToolNames.size,
          mcpConfigured: input.config.mcpServers?.length ?? 0,
          pinnedContextCount: input.pinnedContexts.length,
          historyMessages: input.history.length,
          userTurns: input.history.filter((message) => message.role === "user").length,
          backgroundTasks: health.backgroundTasks,
          healthStatus: health.status,
          learningEnabled: input.learningEnabled,
          preactionDeny: input.preactionDeny,
          ...(lastWorkflowReceipt !== undefined ? { lastWorkflowReceipt } : {}),
          setupPolicy: {
            ...(input.config.setup?.mcpPolicy !== undefined ? { mcpPolicy: input.config.setup.mcpPolicy } : {}),
            ...(input.config.setup?.subagentPolicy !== undefined ? { subagentPolicy: input.config.setup.subagentPolicy } : {}),
            ...(input.config.setup?.realtimePolicy !== undefined ? { realtimePolicy: input.config.setup.realtimePolicy } : {}),
            ...(input.config.setup?.notificationPolicy !== undefined ? { notificationPolicy: input.config.setup.notificationPolicy } : {}),
            ...(input.config.setup?.smokePreference !== undefined ? { smokePreference: input.config.setup.smokePreference } : {}),
            ...(input.config.setup?.sandboxRoots !== undefined ? { sandboxRoots: input.config.setup.sandboxRoots } : {}),
            ...(input.config.setup?.verification !== undefined ? { verification: input.config.setup.verification } : {})
          },
          resolveSlashCommand: (command) => runtime?.registry.resolve(command)?.command.name
        });
      }
    },
    workflowGuide: {
      io: io,
      json: input.json,
      workspaceRoot: input.workspaceRoot,
      getLastWorkflowReceipt: input.getLastWorkflowReceipt,
      getBackgroundTasks: () => input.backgroundTasks
    },
    context: contextSlashCommands,
    localWorkflow: localWorkflowSlashCommands,
    promptWorkflow: promptWorkflowSlashCommands,
    diff: diffSlashCommand,
    runSummary: runSummarySlashCommand,
    copy: copySlashCommand,
    paste: pasteSlashCommand,
    lastResponse: lastResponseSlashCommand,
    newChat: newChatSlashCommand,
    rewind: rewindSlashCommand,
    retry: retrySlashCommand,
    // `/scripts` rides the background-lane family; it answers on every surface, scripts on or off.
    backgroundLane: [
      ...backgroundLaneSlashCommands,
      ...createOrchestrationScriptSlashCommands<ChatSlashContext>({
        io, json: input.json, workspaceRoot: input.workspaceRoot,
        getRuns: () => input.getOrchestrationRuns?.()
      })
    ],
    claims: createClaimsSlashCommand<ChatSlashContext>({ io, json: input.json, workspaceRoot: input.workspaceRoot }),
    taskTree: taskTreeSlashCommand,
    process: processSlashCommand,
    feedback: feedbackSlashCommand,
    privacy: privacySlashCommand,
    // QA #11 parity — `/mode` works in line mode too (same permission posture the TUI switches):
    // it mutates the SAME operatorState.permissionMode the approval gate reads, so the switch is real.
    operatorControls: [
      ...operatorControlSlashCommands,
      sideQuestionSlashCommand,
      createPermissionModeSlashCommand<ChatSlashContext>(io, input.json, input.operatorState),
      createDirectoryTrustLineCommand<ChatSlashContext>({ io, promptIo: input.promptIo, workspaceRoot: input.workspaceRoot, isTty: input.isTty, json: input.json, ...(input.applyDirectoryTrust !== undefined ? { applyDirectoryTrust: input.applyDirectoryTrust } : {}) }),
      cdSlashCommand,
      shareSlashCommand,
      {
        name: "/features",
        aliases: ["/feature"],
        summary: "list or toggle Omega features — /features [list|show|set|reset]",
        acceptsArgs: true,
        source: "builtin",
        run: async (line) => {
          const argv = line.trim().split(/\s+/).slice(1);
          const effective = input.json && !argv.includes("--json") ? [...argv, "--json"] : argv;
          const res = runFeaturesCommand(effective, {
            ...(io.env !== undefined ? { env: io.env } : {}),
            workspaceRoot: input.workspaceRoot,
          });
          writeOut(io, res.output);
        },
      },
    ],
    sessionLifecycle: [...sessionLifecycleSlashCommands, freshStartSlashCommand],
    terminalPreferences: terminalPreferenceSlashCommands,
    agentControl: agentControlSlashCommand,
    safetyControls: safetyControlSlashCommands,
    clear: clearSlashCommand,
    editHistory: editHistorySlashCommands,
    memoryTransparency: memoryTransparencySlashCommand,
    memoryDream: memoryDreamSlashCommand,
    memoryEvolve: memoryEvolveSlashCommand,
    trajectdb: trajectDbSlashCommand,
    why: whySlashCommand,
    evals: evalSlashCommands,
    forge: forgeSlashCommands,
    tour: tourSlashCommands,
    getstarted: onboardingSlashCommands,
    browser: browserSlashCommands
  };

  runtime = createChatSlashRuntime<ChatSlashContext>({
    workspaceRoot: input.workspaceRoot,
    io: io,
    json: input.json,
    builtins,
    // saved workflows (`.omega/workflows/*.workflow.json`) as chat commands, run as background lanes.
    savedWorkflows: {
      workspaceRoot: input.workspaceRoot,
      env: io.env ?? process.env,
      io,
      json: input.json,
      getRuntime: () => input.app.runtime,
      getAgentSpec: () => input.getAgent().spec,
      getTools: () => input.tools,
      getSessionId: liveSessionId,
      projectId: input.projectId,
      // The runtime's own seams, with the task list read the same way the lane commands above read it, so a
      // runtime double without `getBackgroundTasks` still answers `/workflow-approve <id>` with `not_found`.
      backgroundRuntime: {
        startExternalLane: (spec) => input.backgroundRuntime.startExternalLane(spec),
        getBackgroundTasks: () =>
          typeof input.backgroundRuntime.getBackgroundTasks === "function"
            ? input.backgroundRuntime.getBackgroundTasks()
            : input.backgroundTasks,
        ...(typeof input.backgroundRuntime.relaunchExternalLane === "function"
          ? { relaunchExternalLane: input.backgroundRuntime.relaunchExternalLane }
          : {}),
        ...(typeof input.backgroundRuntime.registerExternalLaneResumer === "function"
          ? { registerExternalLaneResumer: input.backgroundRuntime.registerExternalLaneResumer }
          : {})
      }
    }
  });
  return {
    ...runtime,
    emptyLineWizardCommand: () =>
      onboardingWizardActiveStep(onboardingWizardInput) !== undefined ? "/getstarted next" : undefined
  };
}

/** The composed slash runtime plus loop affordances the plain registry cannot express. */
export interface ChatSlashCompositionRuntime extends ChatSlashRuntime<ChatSlashContext> {
  /** The command a bare Enter should dispatch (a /getstarted wizard is mid-flight), or undefined to ignore it. */
  readonly emptyLineWizardCommand: () => string | undefined;
}

export type ChatSlashComposition = ReturnType<typeof createChatSlashComposition>;

async function runTaskTreeFromSlash(
  input: ChatSlashCompositionInput,
  request: TaskTreeOperatorRunRequest,
): Promise<TaskTreeOperatorRunResult> {
  const tool = input.tools.find((candidate) => candidate.name === "run_task_tree");
  if (tool === undefined) {
    return {
      receipt: taskTreeOperatorRunReceipt({
        request,
        toolAvailable: false,
        error: "run_task_tree is not registered in this chat runtime",
        persistedReceipts: [],
        receiptCount: input.taskTreeReceipts.length,
      }),
    };
  }
  const runId = createPrefixedIdentifier(`slash-task-tree-run-${input.getTurn()}`);
  const callId = `${runId}-call`;
  const toolInput: JsonObject = {
    callId,
    task: request.task,
    route: request.route,
    planningIntent: "organism_entry",
    complexitySignals: [
      "operator-triggered task-tree run",
      "full Omega organism execution",
      "task distribution and society integration",
    ],
    environmentSnapshot: [
      `workspace: ${input.workspaceRoot}`,
      `model: ${input.getModel()}`,
      `provider: ${input.getActiveProviderId()}`,
      `tools: ${input.tools.length}`,
      `background tasks: ${input.backgroundTasks.length}`,
      `pinned context: ${input.pinnedContexts.length}`,
      "operator command: /task-tree run",
    ].join("\n"),
    ...(request.waitMs !== undefined ? { waitMs: request.waitMs } : {}),
    ...(request.maxSteps !== undefined ? { maxSteps: request.maxSteps } : {}),
    ...(request.maxLaunches !== undefined ? { maxLaunches: request.maxLaunches } : {}),
  };
  const toolResult = await executeTaskTreeOperatorTool(input, tool, toolInput, runId, callId, "run_task_tree", "/task-tree run");
  const target = Array.isArray(input.taskTreeReceipts)
    ? input.taskTreeReceipts as ChatTaskTreeReceiptRecord[]
    : undefined;
  const persistedReceipts = target !== undefined
    ? appendTaskTreeReceiptsFromToolResults(target, [toolResult], {
        turn: input.getTurn(),
        runId,
      })
    : [];
  if (persistedReceipts.length > 0 && target !== undefined) {
    await persistTaskTreeReceipts(input.sessionStore, input.sessionRecord.id, target);
  }
  const workflow = input.getLastWorkflowReceipt();
  return {
    receipt: taskTreeOperatorRunReceipt({
      request,
      toolAvailable: true,
      toolResult,
      persistedReceipts: persistedReceipts.map((receipt) => receipt.id),
      receiptCount: input.taskTreeReceipts.length,
      ...(workflow !== undefined ? { workflow } : {}),
    }),
  };
}

async function driveTaskTreeFromSlash(
  input: ChatSlashCompositionInput,
  request: TaskTreeOperatorDriveRequest,
): Promise<TaskTreeOperatorDriveResult> {
  const tool = input.tools.find((candidate) => candidate.name === "drive_task_tree");
  if (tool === undefined) {
    return {
      receipt: taskTreeOperatorDriveReceipt({
        request,
        toolAvailable: false,
        error: "drive_task_tree is not registered in this chat runtime",
        receiptCount: input.taskTreeReceipts.length,
      }),
    };
  }
  const runId = createPrefixedIdentifier(`slash-task-tree-drive-${input.getTurn()}`);
  const callId = `${runId}-call`;
  const toolInput: JsonObject = {
    ...(request.receiptId !== undefined ? { receiptId: request.receiptId } : { latest: true }),
    route: request.route,
    ...(request.waitMs !== undefined ? { waitMs: request.waitMs } : {}),
    ...(request.maxSteps !== undefined ? { maxSteps: request.maxSteps } : {}),
    ...(request.maxLaunches !== undefined ? { maxLaunches: request.maxLaunches } : {}),
  };
  const toolResult = await executeTaskTreeOperatorTool(input, tool, toolInput, runId, callId, "drive_task_tree", "/task-tree drive");
  const workflow = input.getLastWorkflowReceipt();
  return {
    receipt: taskTreeOperatorDriveReceipt({
      request,
      toolAvailable: true,
      toolResult,
      receiptCount: input.taskTreeReceipts.length,
      ...(workflow !== undefined ? { workflow } : {}),
    }),
  };
}

async function executeTaskTreeOperatorTool(
  input: ChatSlashCompositionInput,
  tool: ToolDefinition,
  toolInput: JsonObject,
  runId: string,
  callId: string,
  toolName: "run_task_tree" | "drive_task_tree",
  command: "/task-tree run" | "/task-tree drive",
): Promise<ToolResult> {
  // Esc on `/task-tree run|drive` reaches the planner call and stops further lane launches.
  const signal = input.getSignal?.();
  try {
    const content = await tool.execute(toolInput, {
      runId,
      traceId: runId,
      agent: input.getAgent().spec,
      sessionId: liveChatSessionRef(input.sessionStore)?.sessionId ?? input.sessionId,
      workspaceId: input.projectId,
      ...(input.userId !== undefined ? { userId: input.userId } : {}),
      sandbox: input.mentionSandbox,
      remember: (record) => input.memory.put(toolMemoryRecord(record, toolName)),
      learn: async () => undefined,
      metadata: {
        source: "chat-slash",
        command,
      },
      ...(signal !== undefined ? { signal } : {}),
    });
    return {
      id: callId,
      name: toolName,
      ok: true,
      content,
      ...(tool.annotations !== undefined ? { metadata: { annotations: JSON.parse(JSON.stringify(tool.annotations)) as JsonObject } } : {}),
    };
  } catch (error) {
    return {
      id: callId,
      name: toolName,
      ok: false,
      content: null,
      error: error instanceof Error ? error.message : String(error),
      ...(tool.annotations !== undefined ? { metadata: { annotations: JSON.parse(JSON.stringify(tool.annotations)) as JsonObject } } : {}),
    };
  }
}

function taskTreeOperatorRunReceipt(input: {
  readonly request: TaskTreeOperatorRunRequest;
  readonly toolAvailable: boolean;
  readonly toolResult?: ToolResult;
  readonly error?: string;
  readonly persistedReceipts: readonly string[];
  readonly receiptCount: number;
  readonly workflow?: ChatWorkflowTurnReceipt;
}): TaskTreeOperatorRunReceipt {
  const content = input.toolResult?.content;
  const result = isJsonObjectValue(content) ? content : undefined;
  const ok = input.toolAvailable && input.toolResult?.ok === true && result?.ok !== false;
  const nextActions = taskTreeOperatorRunNextActions(result, input.persistedReceipts);
  return {
    ok,
    protocol: "omega-chat-task-tree-operator-run/v0",
    mode: "operator-run",
    command: "/task-tree run",
    task: input.request.task,
    route: input.request.route,
    tool: "run_task_tree",
    toolAvailable: input.toolAvailable,
    ...(input.toolResult !== undefined ? { resultId: input.toolResult.id } : {}),
    ...(result !== undefined ? { result } : {}),
    ...(input.error !== undefined ? { error: input.error } : {}),
    ...(input.toolResult?.error !== undefined ? { error: input.toolResult.error } : {}),
    persistedReceipts: input.persistedReceipts,
    receiptCount: input.receiptCount,
    ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
    nextActions,
    execution: {
      chatTurnQueued: false,
      providerCalls: input.toolAvailable,
      usesExistingToolRuntime: input.toolAvailable,
      startsBackgroundLanes: taskTreeRouteMayStartBackground(input.request.route),
      mayUseSociety: taskTreeRouteMayUseSociety(input.request.route),
      mayUseElasticSociety: taskTreeRouteMayUseElasticSociety(input.request.route),
    },
    safety: {
      commandOnly: true,
      commandsNotExecutedByShell: true,
      usesToolRuntime: true,
      directShell: false,
      directWrites: false,
      mayStartBackgroundWork: taskTreeRouteMayStartBackground(input.request.route),
      downstreamApprovalsStillApply: true,
      liveNetwork: false,
    },
  };
}

function taskTreeOperatorRunNextActions(
  result: JsonObject | undefined,
  persistedReceipts: readonly string[],
): readonly string[] {
  const nested = Array.isArray(result?.nextActions)
    ? result.nextActions.map((item) => String(item)).filter((item) => item.trim().length > 0)
    : [];
  return [
    ...nested.slice(0, 4),
    ...(persistedReceipts.length > 0
      ? [`Inspect persisted task-tree receipt ${persistedReceipts[0]} with /task-tree --json.`]
      : ["Inspect /task-tree --json and /tasks --json before claiming task distribution started."]),
    "Use /task-tree --json and /tasks --json to inspect task-tree progress.",
  ];
}

function taskTreeOperatorDriveReceipt(input: {
  readonly request: TaskTreeOperatorDriveRequest;
  readonly toolAvailable: boolean;
  readonly toolResult?: ToolResult;
  readonly error?: string;
  readonly receiptCount: number;
  readonly workflow?: ChatWorkflowTurnReceipt;
}): TaskTreeOperatorDriveReceipt {
  const content = input.toolResult?.content;
  const result = isJsonObjectValue(content) ? content : undefined;
  const ok = input.toolAvailable && input.toolResult?.ok === true && result?.ok !== false;
  const nextActions = taskTreeOperatorDriveNextActions(result, input.request);
  return {
    ok,
    protocol: "omega-chat-task-tree-operator-drive/v0",
    mode: "operator-drive",
    command: "/task-tree drive",
    selector: {
      latest: input.request.latest,
      ...(input.request.receiptId !== undefined ? { receiptId: input.request.receiptId } : {}),
    },
    route: input.request.route,
    tool: "drive_task_tree",
    toolAvailable: input.toolAvailable,
    ...(input.toolResult !== undefined ? { resultId: input.toolResult.id } : {}),
    ...(result !== undefined ? { result } : {}),
    ...(input.error !== undefined ? { error: input.error } : {}),
    ...(input.toolResult?.error !== undefined ? { error: input.toolResult.error } : {}),
    receiptCount: input.receiptCount,
    ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
    nextActions,
    execution: {
      chatTurnQueued: false,
      providerCalls: input.toolAvailable,
      usesExistingToolRuntime: input.toolAvailable,
      mayStartBackgroundLanes: taskTreeRouteMayStartBackground(input.request.route),
      mayRunDirectNodes: taskTreeRouteMayRunDirect(input.request.route),
      mayUseSociety: taskTreeRouteMayUseSociety(input.request.route),
      mayUseElasticSociety: taskTreeRouteMayUseElasticSociety(input.request.route),
    },
    safety: {
      commandOnly: true,
      commandsNotExecutedByShell: true,
      usesToolRuntime: true,
      directShell: false,
      directWrites: false,
      mayStartBackgroundWork: taskTreeRouteMayStartBackground(input.request.route),
      downstreamApprovalsStillApply: true,
      liveNetwork: false,
    },
  };
}

function taskTreeOperatorDriveNextActions(
  result: JsonObject | undefined,
  request: TaskTreeOperatorDriveRequest,
): readonly string[] {
  const nested = Array.isArray(result?.nextActions)
    ? result.nextActions.map((item) => String(item)).filter((item) => item.trim().length > 0)
    : [];
  const selector = request.receiptId !== undefined ? `--receipt-id ${request.receiptId}` : "--latest";
  return [
    ...nested.slice(0, 4),
    `Inspect continuation state with /task-tree ${selector} --json before claiming completion.`,
    "Use /task-tree --json and /tasks --json to inspect task-tree progress.",
  ];
}

function taskTreeRouteMayStartBackground(_route: TaskTreeOperatorRunRoute): boolean {
  return true;
}

function taskTreeRouteMayRunDirect(route: TaskTreeOperatorRunRoute): boolean {
  return route !== "background";
}

function taskTreeRouteMayUseSociety(route: TaskTreeOperatorRunRoute): boolean {
  return route !== "background";
}

function taskTreeRouteMayUseElasticSociety(route: TaskTreeOperatorRunRoute): boolean {
  return route === "auto" || route === "direct" || route === "elastic";
}

function isJsonObjectValue(value: JsonValue | undefined): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export const CHAT_PERMISSION_MODE_PROTOCOL = "omega-chat-permission-mode/v0";

/**
 * `/mode` for line mode (QA #11) — the same permission-mode switch the TUI offers. It reads and
 * writes `operatorState.permissionMode`, which the line-mode approval gate consults on every risky
 * action (see makeChatApproveTool), so the change takes effect immediately for the session.
 */
export function createPermissionModeSlashCommand<Ctx>(
  io: ChatCommandIo,
  globalJson: boolean,
  state: ChatOperatorState,
  preview?: (outcome: "read" | "refused") => void
): ChatSlashCommand<Ctx> {
  const validModes = CHAT_PERMISSION_MODES.join("|");
  return {
    name: "/mode",
    aliases: ["/permission-mode"],
    summary: "what Omega can do without asking — /mode [default|auto-edit|plan|full-access]",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const args = line.trim().split(/\s+/).slice(1);
      const json = globalJson || args.includes("--json");
      const values = args.filter((arg) => arg !== "--json");
      const receipt = (payload: Record<string, unknown>): string =>
        `${JSON.stringify({ mode: { protocol: CHAT_PERMISSION_MODE_PROTOCOL, ...payload } })}\n`;
      if (values.length === 0) {
        // Show the current mode and how to change it.
        preview?.("read");
        writeOut(io, json
          ? receipt({ mode: state.permissionMode, description: describePermissionMode(state.permissionMode), valid: CHAT_PERMISSION_MODES, changed: false })
          : [
              "",
              `  mode: ${describePermissionMode(state.permissionMode)}`,
              `  Change it: /mode ${validModes}`,
              ""
            ].join("\n"));
        return;
      }
      const requested = values.join(" ");
      // The hidden full-access aliases (yolo, bypass, all) are refused on every surface, with the
      // same words the TUI prints: only the loud, named `/mode full-access` grants full access.
      if (values.length === 1 && isHiddenFullAccessAlias(requested)) {
        preview?.("refused");
        writeOut(io, json
          ? receipt({ ok: false, reason: "hidden-full-access-alias", requested, valid: CHAT_PERMISSION_MODES, message: hiddenFullAccessRefusal(requested) })
          : ["", `  Mode not changed: ${hiddenFullAccessRefusal(requested)}`, ""].join("\n"));
        return;
      }
      const normalized: ChatPermissionMode | undefined = values.length === 1 ? normalizePermissionMode(requested) : undefined;
      if (normalized === undefined) {
        preview?.("refused");
        writeOut(io, json
          ? receipt({ ok: false, reason: "unknown-mode", requested, valid: CHAT_PERMISSION_MODES })
          : [
              "",
              `  Mode not changed: "${requested}" is not a mode.`,
              `  Try: /mode ${validModes}`,
              ""
            ].join("\n"));
        return;
      }
      state.permissionMode = normalized;
      writeOut(io, json
        ? receipt({ ok: true, mode: normalized, description: describePermissionMode(normalized), valid: CHAT_PERMISSION_MODES, changed: true })
        : `\n  mode → ${describePermissionMode(normalized)}\n`);
    }
  };
}

function countChatBackgroundTasks(tasks: readonly ChatBackgroundTask[]): {
  readonly total: number;
  readonly running: number;
  readonly done: number;
  readonly failed: number;
  readonly stale: number;
  readonly cancelled: number;
} {
  return {
    total: tasks.length,
    running: tasks.filter((task) => task.status === "running").length,
    done: tasks.filter((task) => task.status === "done").length,
    failed: tasks.filter((task) => task.status === "failed").length,
    stale: tasks.filter((task) => task.status === "stale").length,
    cancelled: tasks.filter((task) => task.status === "cancelled").length
  };
}

function createCapturableSlashCommandIo(base: ChatCommandIo, isTty?: boolean): {
  readonly io: ChatCommandIo;
  readonly captureOutput: <T>(run: () => T | Promise<T>) => Promise<{ readonly result: T; readonly output: string }>;
} {
  let capture: ((value: string) => void) | undefined;
  const io: ChatCommandIo = {
    ...base,
    // OMEGA-QA-043 — surfaces that ask `io.isTty` (the OSC-52 clipboard route) were reading a field
    // the TUI's capture io never sets, so `/copy-context` concluded there was no terminal and
    // reported "not copied" in a session where `/copy` had just copied. The composition already
    // knows this fact; state it once here rather than have each surface guess.
    ...(isTty !== undefined ? { isTty } : {}),
    stdout: {
      write(value: string): boolean {
        if (capture !== undefined) {
          capture(value);
          return true;
        }
        return (base.stdout ?? process.stdout).write(value);
      }
    }
  };

  return {
    io,
    async captureOutput(run) {
      const previous = capture;
      const chunks: string[] = [];
      capture = (value) => {
        chunks.push(value);
      };
      try {
        const result = await run();
        return { result, output: chunks.join("") };
      } finally {
        capture = previous;
      }
    }
  };
}

// At the end so that no cited line above moves. The folded turns travel to the summarizer as ONE message, so
// the request names their count the way transcript-turns.ts counts them; a summary then reports turns, not one message.
// Left out when an earlier summary in the span has no recorded count.
function foldedTurnsLine(toSummarize: readonly Message[]): string {
  const folded = turnsFoldedBy(toSummarize);
  return folded === undefined ? "" : `Turns folded: ${folded}\n`;
}

// Imported last (imports are hoisted) so the line numbers above stay put for the docs that cite them.
import { compactionStrategyInstruction, effectiveCompactionSettings, overlaySessionContextWindow, overlaySessionVendor } from "../connect/model-registry-overlay.js";
import { modelRegistryConfigView } from "./model-registry-config.js";
import { OmegaSpendBudgetExceededError } from "@omega/core";
import { isHeldSecretAdmissionRefused } from "../connect/known-secret-values.js";
import { findChatHardBudgetExceededError } from "./hard-budget.js";
import { redactSensitiveText } from "./local-diagnostics.js";

/** The user's stop, a spent budget and a refused held secret end a fold; no second model is asked after one. */
function isCompactionStop(error: unknown, signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true || isHeldSecretAdmissionRefused()
    || error instanceof OmegaSpendBudgetExceededError || findChatHardBudgetExceededError(error) !== undefined;
}

// Declared last so the lines above keep their numbers (docs cite them). Imports are hoisted.
import { compactionCacheFork } from "./compaction-fork.js";
