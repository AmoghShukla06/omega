import { modelContextWindow, type Message, type ModelProvider, type ToolDefinition } from "@omega/core";
import type { ChatPinnedContext } from "./context-files.js";
import type { ChatOperatorSnapshot } from "./operator-state.js";
import {
  buildChatRealtimeStatus,
  type ChatRealtimeHealthRef,
  type ChatRealtimeStatus
} from "./realtime-status.js";
import type { ChatSessionRealtimeAttachment } from "./session-controls.js";
import {
  buildChatHealthSnapshot,
  buildContextSnapshot,
  type ChatContextSnapshot,
  type ChatHealthSnapshot,
  type ChatHealthSnapshotInput,
  type ChatShellReadinessFailure,
  type ChatStatusBackgroundTask
} from "./status-formatters.js";

export interface ChatHealthRuntimeOptions {
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly sessionId: string;
  /** Reads the current session id after /new, /fork, /resume, or /delete switches. */
  readonly getSessionId?: () => string;
  readonly tools: readonly ToolDefinition[];
  readonly mcpToolNames: ReadonlySet<string>;
  readonly mcpConfigured: number;
  readonly mcpNotes: readonly string[];
  readonly memoryStore: string;
  readonly sessionStore: string;
  readonly setupConfigured: boolean;
  readonly preactionDeny: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  readonly getAgentId: () => string;
  readonly getModel: () => string;
  readonly getProvider?: () => ModelProvider;
  readonly getProviderId: () => string;
  readonly getSystemPrompt?: () => string;
  readonly getTurn: () => number;
  readonly getHistory: () => readonly Message[];
  readonly getCost: () => ChatHealthSnapshotInput["cost"];
  readonly getSentinel: () => ChatHealthSnapshotInput["sentinel"];
  readonly getBackgroundTasks: () => readonly ChatStatusBackgroundTask[];
  readonly getLastRunId: () => string | undefined;
  readonly getLastTraceEvents: () => number;
  readonly getRealtimeAttachment: () => ChatSessionRealtimeAttachment | undefined;
  readonly getPinnedContexts: () => readonly ChatPinnedContext[];
  readonly getOperator: () => ChatOperatorSnapshot;
  readonly getShellReadinessFailure?: () => ChatShellReadinessFailure | undefined;
}

export interface ChatHealthRuntime {
  readonly buildPassiveRealtimeStatus: () => Promise<ChatRealtimeStatus>;
  readonly buildHealthSnapshot: (realtimeStatus?: ChatRealtimeStatus) => Promise<ChatHealthSnapshot>;
  readonly healthRefFromSnapshot: (health: ChatHealthSnapshot) => ChatRealtimeHealthRef;
  readonly buildContextSnapshot: () => ChatContextSnapshot;
  readonly realtimeHealthFromStatus: (realtimeStatus: ChatRealtimeStatus) => NonNullable<ChatHealthSnapshotInput["realtime"]>;
}

export function createChatHealthRuntime(options: ChatHealthRuntimeOptions): ChatHealthRuntime {
  const currentSessionId = (): string => options.getSessionId?.() ?? options.sessionId;
  const buildPassiveRealtimeStatus = async (): Promise<ChatRealtimeStatus> => {
    const attachment = options.getRealtimeAttachment();
    return buildChatRealtimeStatus({
      json: false,
      commandArgs: [],
      workspaceRoot: options.workspaceRoot,
      projectId: options.projectId,
      chatSessionId: currentSessionId(),
      agentId: options.getAgentId(),
      model: options.getModel(),
      providerId: options.getProviderId(),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      ...(attachment !== undefined ? { attachment } : {})
    });
  };

  const realtimeHealthFromStatus = (
    realtimeStatus: ChatRealtimeStatus
  ): NonNullable<ChatHealthSnapshotInput["realtime"]> => ({
    ...(realtimeStatus.serverUrl !== undefined ? { serverUrl: realtimeStatus.serverUrl } : {}),
    serverSource: realtimeStatus.serverSource,
    ...(realtimeStatus.attachment?.sessionId !== undefined ? { attachedSessionId: realtimeStatus.attachment.sessionId } : {}),
    ...(realtimeStatus.personalProcess?.status !== undefined ? { personalProcessStatus: realtimeStatus.personalProcess.status } : {}),
    ...(realtimeStatus.personalProcess?.sessions.activeRealtime !== undefined ? { activeRealtimeSessions: realtimeStatus.personalProcess.sessions.activeRealtime } : {}),
    notificationReceiptStatus: realtimeStatus.notificationReceipt.status,
    liveProbeCommand: realtimeStatus.attachment !== undefined
      ? "/realtime --live"
      : realtimeStatus.serverUrl !== undefined ? `/realtime --server ${realtimeStatus.serverUrl} --live` : "/realtime --live"
  });

  const buildHealthSnapshot = async (
    realtimeStatus?: ChatRealtimeStatus
  ): Promise<ChatHealthSnapshot> => {
    const status = realtimeStatus ?? await buildPassiveRealtimeStatus();
    const shellReadinessFailure = options.getShellReadinessFailure?.();
    return buildChatHealthSnapshot({
      sessionId: currentSessionId(),
      projectId: options.projectId,
      workspaceRoot: options.workspaceRoot,
      model: options.getModel(),
      providerId: options.getProviderId(),
      turn: options.getTurn(),
      historyMessages: options.getHistory().length,
      cost: options.getCost(),
      sentinel: options.getSentinel(),
      backgroundTasks: options.getBackgroundTasks(),
      tools: options.tools,
      mcpToolNames: options.mcpToolNames,
      mcpConfigured: options.mcpConfigured,
      mcpWarnings: options.mcpNotes.filter((note) => note.includes("⚠")),
      memoryStore: options.memoryStore,
      sessionStore: options.sessionStore,
      setupConfigured: options.setupConfigured,
      preactionDeny: options.preactionDeny,
      lastRunId: options.getLastRunId(),
      lastTraceEvents: options.getLastTraceEvents(),
      ...(shellReadinessFailure !== undefined ? { shellReadinessFailure } : {}),
      realtime: realtimeHealthFromStatus(status)
    });
  };

  const healthRefFromSnapshot = (health: ChatHealthSnapshot): ChatRealtimeHealthRef => ({
    protocol: health.protocol,
    healthId: health.healthId,
    status: health.status,
    session: {
      id: health.session.id,
      project: health.session.project
    },
    context: health.context,
    cost: health.cost,
    tools: {
      total: health.tools.total,
      mcp: health.tools.mcp,
      mcpConfigured: health.tools.mcpConfigured,
      mcpWarnings: health.tools.mcpWarnings
    },
    backgroundTasks: health.backgroundTasks,
    realtime: health.realtime
  });

  const buildContextSnapshotForChat = (): ChatContextSnapshot => buildContextSnapshot({
    sessionId: currentSessionId(),
    projectId: options.projectId,
    workspaceRoot: options.workspaceRoot,
    model: options.getModel(),
    providerId: options.getProviderId(),
    ...(options.getProvider !== undefined ? { contextWindow: modelContextWindow(options.getProvider()) } : {}),
    history: options.getHistory(),
    pinnedContexts: options.getPinnedContexts(),
    backgroundTasks: options.getBackgroundTasks(),
    tools: options.tools,
    mcpToolNames: options.mcpToolNames,
    ...(options.getSystemPrompt !== undefined ? { systemPrompt: options.getSystemPrompt() } : {}),
    operator: options.getOperator()
  });

  return {
    buildPassiveRealtimeStatus,
    buildHealthSnapshot,
    healthRefFromSnapshot,
    buildContextSnapshot: buildContextSnapshotForChat,
    realtimeHealthFromStatus
  };
}
