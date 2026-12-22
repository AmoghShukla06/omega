import path from "node:path";
import {
  FilePersonalAgentProcessStore,
  latestPersonalAgentProcess,
  type JsonObject,
  type JsonValue,
  type PersonalAgentProcessRecord,
  type PersonalAgentSession
} from "@omega/core";
import { getServerJson, type OmegaCliServerAuth } from "../omega-server-client.js";
import {
  SseDecoder,
  parsePersonalProcessPermissionEvent,
  permissionRequestIdFromEvent,
  type PersonalProcessPermissionEvent
} from "../permission-watch.js";
import { ownField } from "../own-fields.js";
import type { ChatSessionRealtimeAttachment } from "./session-controls.js";
import { buildChatSharedHealthRef } from "./shared-health.js";
import { hasFlag, oneLine, valueAfter } from "./utils.js";
import {
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import { pathSegment } from "../path-segment.js";

const REALTIME_DEFAULT_TIMEOUT_MS = 10_000;
const REALTIME_MIN_TIMEOUT_MS = 100;
const REALTIME_MAX_TIMEOUT_MS = 60_000;

export interface ChatRealtimeStatusInput {
  readonly json: boolean;
  readonly commandArgs: readonly string[];
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly chatSessionId: string;
  readonly agentId: string;
  readonly model: string;
  readonly providerId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  readonly attachment?: ChatSessionRealtimeAttachment;
}

export interface ChatRealtimeStatus {
  readonly json: boolean;
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly chatSessionId: string;
  readonly agentId: string;
  readonly model: string;
  readonly providerId: string;
  readonly statePath: string;
  readonly serverUrl?: string;
  readonly serverSource: ChatRealtimeServerSource;
  readonly serverApiKeyEnv?: string;
  readonly requestedSessionId?: string;
  readonly attachment?: ChatSessionRealtimeAttachment;
  readonly personalProcess?: ChatRealtimePersonalProcess;
  readonly personalProcessReadError?: string;
  readonly timeoutMs: number;
  readonly live?: ChatRealtimeLiveStatus;
  readonly notificationReceipt: ChatRealtimeNotificationReceiptStatus;
}

export interface ChatRealtimeHealthRef {
  readonly protocol: "omega-chat-health/v0";
  readonly healthId: string;
  readonly status?: string;
  readonly session?: {
    readonly id: string;
    readonly project: string;
  };
  readonly context?: {
    readonly turns: number;
    readonly historyMessages: number;
  };
  readonly cost?: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly priced: boolean;
    readonly usd?: number;
  };
  readonly tools?: {
    readonly total: number;
    readonly mcp: number;
    readonly mcpConfigured: number;
    readonly mcpWarnings: number;
  };
  readonly backgroundTasks?: {
    readonly running: number;
    readonly done: number;
    readonly failed: number;
    readonly stale: number;
    readonly cancelled: number;
    readonly total: number;
  };
  readonly realtime?: {
    readonly serverSource: ChatRealtimeServerSource;
    readonly activeRealtimeSessions?: number;
    readonly notificationReceiptStatus?: string;
    readonly liveProbeCommand: string;
  };
}

export type ChatRealtimeServerSource = "explicit" | "personal-process" | "attachment" | "none";

export interface ChatRealtimePersonalProcess {
  readonly id: string;
  readonly status: PersonalAgentProcessRecord["status"];
  readonly agentId: string;
  readonly pid?: number;
  readonly serverUrl?: string;
  readonly workspaceRoot?: string;
  readonly heartbeatAt?: string;
  readonly updatedAt: string;
  readonly sessions: {
    readonly total: number;
    readonly active: number;
    readonly realtime: number;
    readonly activeRealtime: number;
    readonly latestRealtimeSessionId?: string;
  };
  readonly capabilities: readonly {
    readonly id: string;
    readonly label: string;
    readonly status: string;
  }[];
}

export type ChatRealtimeLiveStatus =
  | {
      readonly requested: false;
    }
  | {
      readonly requested: true;
        readonly ok: true;
        readonly mode: "list" | "session";
        readonly serverUrl: string;
        readonly timeoutMs: number;
        readonly sessions: readonly ChatRealtimeRemoteSession[];
      readonly selectedSession?: ChatRealtimeRemoteSession;
      readonly diagnostics?: ChatRealtimeRemoteDiagnostics;
      readonly eventCount?: number;
      readonly replay?: ChatRealtimeReplaySummary;
    }
  | {
      readonly requested: true;
      readonly ok: false;
        readonly mode: "list" | "session";
        readonly serverUrl?: string;
        readonly timeoutMs: number;
        readonly timedOut?: true;
        readonly error: string;
      };

export interface ChatRealtimeRemoteSession {
  readonly sessionId: string;
  readonly agentId?: string;
  readonly status?: string;
  readonly pendingInputCount?: number;
  readonly currentTurnId?: string | null;
  readonly dispatchId?: string;
  readonly jobId?: string;
  readonly workspaceId?: string;
  readonly transportStatsTotalSamples?: number;
}

export interface ChatRealtimeRemoteDiagnostics {
  readonly eventCount?: number;
  readonly turnCount?: number;
  readonly signalCount?: number;
  readonly transportStatsSampleCount?: number;
  readonly averageLatencyMs?: number;
  readonly maxPacketLoss?: number;
  readonly transportProviders?: readonly string[];
  readonly participants?: readonly string[];
  readonly tracks?: readonly string[];
}

export interface ChatRealtimeReplaySummary {
  readonly turnCount?: number;
  readonly closedAt?: string;
  readonly findings?: readonly string[];
}

export interface ChatRealtimeNotificationEventSummary {
  readonly id: string;
  readonly kind: string;
  readonly severity: string;
  readonly message: string;
  readonly createdAt: string;
  readonly sessionId?: string;
  readonly permissionRequestId?: string;
  readonly toolName?: string;
  readonly risk?: string;
  readonly argumentKeys: readonly string[];
  readonly permissions: readonly string[];
}

export interface ChatRealtimeNotificationReceiptStatus {
  readonly requested: boolean;
  readonly ok?: boolean;
  readonly mode: "passive" | "once";
  readonly status: "ready" | "missing-server" | "received" | "failed" | "timed-out";
  readonly serverUrl?: string;
  readonly serverSource: ChatRealtimeServerSource;
  readonly statePath: string;
  readonly apiKeyEnv?: string;
  readonly attachedSessionId?: string;
  readonly event?: ChatRealtimeNotificationEventSummary;
  readonly error?: string;
  readonly timeoutMs?: number;
  readonly timedOut?: boolean;
}

class RealtimeTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RealtimeTimeoutError";
  }
}

type MutablePartial<T> = {
  -readonly [K in keyof T]?: T[K];
};

interface ChatRealtimeCommands {
  readonly hostedServer: string;
  readonly list: string;
  readonly start: string;
  readonly get: string;
  readonly events: string;
  readonly replay: string;
  readonly input: string;
  readonly turn: string;
  readonly signal: string;
  readonly stats: string;
  readonly interrupt: string;
  readonly close: string;
  readonly permissionsWatchNotify: string;
  readonly permissionsWatchNotifyResolved: string;
  readonly permissionsWatchOnceJson: string;
  readonly permissionsWatchInteractive: string;
}

export function parseRealtimeSlashArgs(line: string): string[] {
  const rest = line.trim().slice("/realtime".length).trim();
  return rest.length > 0 ? rest.split(/\s+/) : [];
}

export async function buildChatRealtimeStatus(input: ChatRealtimeStatusInput): Promise<ChatRealtimeStatus> {
  const statePath = resolveWorkspacePath(
    input.workspaceRoot,
    valueAfter(input.commandArgs, "--state") ?? path.join(".omega", "personal-process.json")
  );
  const explicitServer = valueAfter(input.commandArgs, "--server") ?? valueAfter(input.commandArgs, "--server-url");
  const explicitServerApiKeyEnv = valueAfter(input.commandArgs, "--server-api-key-env");
  let personalProcess: ChatRealtimePersonalProcess | undefined;
  let personalProcessReadError: string | undefined;
  try {
    const latest = latestPersonalAgentProcess(await new FilePersonalAgentProcessStore(statePath).list());
    personalProcess = latest !== undefined ? summarizeChatRealtimePersonalProcess(latest) : undefined;
  } catch (error) {
    personalProcessReadError = oneLine(error instanceof Error ? error.message : String(error));
  }
  const serverUrl = explicitServer ?? personalProcess?.serverUrl;
  const requestedSessionId = realtimeSessionIdFromArgs(input.commandArgs) ?? input.attachment?.sessionId;
  const timeoutMs = realtimeTimeoutMsFromArgs(input.commandArgs);
  const normalizedServerUrl = serverUrl !== undefined ? normalizeServerUrl(serverUrl) : undefined;
  const effectiveServerUrl = normalizedServerUrl ?? input.attachment?.serverUrl;
  const serverApiKeyEnv = explicitServerApiKeyEnv ?? input.attachment?.serverApiKeyEnv;
  const serverSource: ChatRealtimeServerSource = explicitServer !== undefined
    ? "explicit"
    : personalProcess?.serverUrl !== undefined
      ? "personal-process"
      : input.attachment !== undefined
        ? "attachment"
        : "none";
  const live = await buildChatRealtimeLiveStatus({
    requested: hasFlag(input.commandArgs, "--live") || hasFlag(input.commandArgs, "--probe"),
    ...(effectiveServerUrl !== undefined ? { serverUrl: effectiveServerUrl } : {}),
    ...(requestedSessionId !== undefined ? { requestedSessionId } : {}),
    ...(serverApiKeyEnv !== undefined ? { serverApiKeyEnv } : {}),
      env: input.env ?? process.env,
      fetch: input.fetch ?? fetch,
      timeoutMs
    });
  const notificationReceipt = await buildChatRealtimeNotificationReceiptStatus({
    requested: notificationReceiptOnceRequested(input.commandArgs),
    ...(effectiveServerUrl !== undefined ? { serverUrl: effectiveServerUrl } : {}),
    serverSource,
    statePath,
    ...(serverApiKeyEnv !== undefined ? { serverApiKeyEnv } : {}),
      ...(input.attachment?.sessionId !== undefined ? { attachedSessionId: input.attachment.sessionId } : {}),
      env: input.env ?? process.env,
      fetch: input.fetch ?? fetch,
      timeoutMs
    });
  return {
    json: input.json || hasFlag(input.commandArgs, "--json"),
    workspaceRoot: input.workspaceRoot,
    projectId: input.projectId,
    chatSessionId: input.chatSessionId,
    agentId: input.agentId,
    model: input.model,
    providerId: input.providerId,
    statePath,
    ...(effectiveServerUrl !== undefined ? { serverUrl: effectiveServerUrl } : {}),
    serverSource,
    ...(serverApiKeyEnv !== undefined ? { serverApiKeyEnv } : {}),
    ...(requestedSessionId !== undefined ? { requestedSessionId } : {}),
    ...(input.attachment !== undefined ? { attachment: input.attachment } : {}),
    ...(personalProcess !== undefined ? { personalProcess } : {}),
    ...(personalProcessReadError !== undefined ? { personalProcessReadError } : {}),
    timeoutMs,
    live,
    notificationReceipt
  };
}

export function formatChatRealtimeStatus(
  status: ChatRealtimeStatus,
  health?: ChatRealtimeHealthRef,
  workflow?: ChatWorkflowCockpitSummary
): string {
  const commands = chatRealtimeCommands(status);
  const realtime = {
    chat: {
      sessionId: status.chatSessionId,
      projectId: status.projectId,
      workspaceRoot: status.workspaceRoot,
      agentId: status.agentId,
      model: status.model,
      provider: status.providerId,
      terminalStreaming: true,
      remoteRealtimeAttached: status.attachment !== undefined,
      attachment: status.attachment,
      requestedRemoteSessionId: status.requestedSessionId
    },
    server: {
      url: status.serverUrl,
      source: status.serverSource,
      statePath: status.statePath,
      apiKeyEnv: status.serverApiKeyEnv,
      discovery: status.live?.requested === true
        ? "passive personal-process state read; explicit live probe requested"
        : "passive personal-process state read; no network probe"
    },
    live: status.live,
    timeoutMs: status.timeoutMs,
    personalProcess: status.personalProcess,
    personalProcessReadError: status.personalProcessReadError,
    notifications: {
      desktopPrompts: commands.permissionsWatchNotify,
      desktopPromptsAndResolved: commands.permissionsWatchNotifyResolved,
      onceJsonReceipt: commands.permissionsWatchOnceJson,
      interactiveApproval: commands.permissionsWatchInteractive,
      receipt: status.notificationReceipt
    },
    commands,
    safety: {
      noNetworkProbe: status.live?.requested !== true,
      networkProbeRequiresLiveFlag: true,
      notificationReceiptRequiresOnceFlag: true,
      networkTimeoutMs: status.timeoutMs,
      startsServer: false,
      secretsShown: false,
      mediaFramesNotPrinted: true
    },
    ...(health !== undefined ? { health, sharedHealth: buildChatSharedHealthRef(health) } : {}),
    ...(workflow !== undefined ? { workflow } : {})
  };
  if (status.json) {
    return `${JSON.stringify({ realtime })}\n`;
  }

  const processLine = status.personalProcess !== undefined
    ? `${status.personalProcess.status} ${status.personalProcess.id}` +
      `${status.personalProcess.pid !== undefined ? ` pid=${status.personalProcess.pid}` : ""}` +
      ` · sessions ${status.personalProcess.sessions.active}/${status.personalProcess.sessions.total} active` +
      ` · realtime ${status.personalProcess.sessions.activeRealtime}/${status.personalProcess.sessions.realtime} active`
    : status.personalProcessReadError !== undefined
      ? `unreadable (${status.personalProcessReadError})`
      : "not found";
  const serverLine = status.serverUrl !== undefined
    ? `${status.serverUrl} (${status.serverSource})`
    : `not discovered; ${commands.hostedServer}`;
  const requested = status.requestedSessionId !== undefined ? status.requestedSessionId : "<sessionId>";
  const liveLines = formatLiveLines(status.live);
  const chatLines = [
    "",
    "  realtime:",
    `    chat session       : ${status.chatSessionId} · terminal token streaming on · remote realtime attached: ${status.attachment !== undefined ? "yes" : "no"}`,
    ...(health !== undefined ? [`    health             : ${health.healthId}${health.status !== undefined ? ` (${health.status})` : ""}`] : []),
    ...(workflow !== undefined ? [`    workflow           : ${formatWorkflowCockpitSummary(workflow)}`] : [])
  ];
  // Nothing remote is known (no --server, no server state file, no attachment, no probe or receipt asked for): this
  // chat streams in the terminal, and remote realtime sessions need a hosted server. Say that, and what to pass
  // when there is one, instead of listing server state and commands that have nothing to talk to.
  if (
    status.serverUrl === undefined &&
    status.attachment === undefined &&
    status.personalProcess === undefined &&
    status.personalProcessReadError === undefined &&
    status.live?.requested !== true &&
    !status.notificationReceipt.requested
  ) {
    return [
      ...chatLines,
      `    model/provider     : ${status.model} / ${status.providerId}`,
      "    remote realtime    : none. Remote sessions (voice, rooms, live events) run on a hosted Omega server, which is part of the hosted Future AGI product, not included in the open-source packages.",
      "                         With one: /realtime --server <url> shows its sessions and the commands that drive them.",
      ""
    ].join("\n");
  }
  return [
    "",
    "  realtime:",
    `    chat session       : ${status.chatSessionId} · terminal token streaming on · remote realtime attached: ${status.attachment !== undefined ? "yes" : "no"}`,
    ...(health !== undefined ? [`    health             : ${health.healthId}${health.status !== undefined ? ` (${health.status})` : ""}`] : []),
    ...(workflow !== undefined ? [`    workflow           : ${formatWorkflowCockpitSummary(workflow)}`] : []),
    status.attachment !== undefined
      ? `    attachment         : ${status.attachment.sessionId} @ ${status.attachment.serverUrl} · attached ${status.attachment.attachedAt}`
      : "    attachment         : none",
    `    model/provider     : ${status.model} / ${status.providerId}`,
    `    server discovery   : ${serverLine}`,
    `    state file         : ${status.statePath}`,
    `    personal process   : ${processLine}`,
    status.live?.requested === true
      ? "    network behavior   : explicit live probe only; no server start, no media read from chat"
      : "    network behavior   : no probe, no server start, no media read from chat",
    `    notification receipt: ${formatNotificationReceiptLine(status.notificationReceipt, commands)}`,
    ...liveLines,
    "    operator commands  :",
    `      hosted server     ${commands.hostedServer}`,
    `      list sessions     ${commands.list}`,
    `      start session     ${commands.start}`,
    `      inspect           ${commands.get.replace("<sessionId>", requested)}`,
    `      events/replay     ${commands.events.replace("<sessionId>", requested)}  |  ${commands.replay.replace("<sessionId>", requested)}`,
    `      input/turn        ${commands.input.replace("<sessionId>", requested)}  |  ${commands.turn.replace("<sessionId>", requested)}`,
    `      signal/stats      ${commands.signal.replace("<sessionId>", requested)}  |  ${commands.stats.replace("<sessionId>", requested)}`,
    `      interrupt/close   ${commands.interrupt.replace("<sessionId>", requested)}  |  ${commands.close.replace("<sessionId>", requested)}`,
    `      notifications     ${commands.permissionsWatchNotify}`,
    `      receipt once      ${commands.permissionsWatchOnceJson}`,
    ""
  ].join("\n");
}

async function buildChatRealtimeNotificationReceiptStatus(input: {
  readonly requested: boolean;
  readonly serverUrl?: string;
  readonly serverSource: ChatRealtimeServerSource;
  readonly statePath: string;
  readonly serverApiKeyEnv?: string;
  readonly attachedSessionId?: string;
    readonly env: NodeJS.ProcessEnv;
    readonly fetch: typeof fetch;
    readonly timeoutMs: number;
  }): Promise<ChatRealtimeNotificationReceiptStatus> {
  const base = {
    requested: input.requested,
    mode: input.requested ? "once" as const : "passive" as const,
    ...(input.serverUrl !== undefined ? { serverUrl: input.serverUrl } : {}),
    serverSource: input.serverSource,
    statePath: input.statePath,
    ...(input.serverApiKeyEnv !== undefined ? { apiKeyEnv: input.serverApiKeyEnv } : {}),
    ...(input.attachedSessionId !== undefined ? { attachedSessionId: input.attachedSessionId } : {}),
    timeoutMs: input.timeoutMs
  };
  if (!input.requested) {
    return {
      ...base,
      status: input.serverUrl !== undefined ? "ready" : "missing-server"
    };
  }
  if (input.serverUrl === undefined) {
    return {
      ...base,
      ok: false,
      status: "missing-server",
      error: "No realtime server URL discovered. Pass --server <url> of a hosted Omega server."
    };
  }
    try {
      const auth = serverAuth(input.serverApiKeyEnv, input.env);
      const event = await fetchPermissionEventOnce(input.serverUrl, auth, input.fetch, input.timeoutMs);
    return {
      ...base,
      ok: true,
      status: "received",
      event
    };
    } catch (error) {
      const timedOut = isRealtimeTimeoutError(error);
      return {
        ...base,
        ok: false,
        status: timedOut ? "timed-out" : "failed",
        ...(timedOut ? { timedOut: true } : {}),
        error: oneLine(error instanceof Error ? error.message : String(error))
      };
  }
}

async function fetchPermissionEventOnce(
  serverUrl: string,
    auth: OmegaCliServerAuth,
    fetchImpl: typeof fetch,
    timeoutMs: number
  ): Promise<ChatRealtimeNotificationEventSummary> {
  const url = new URL(`${serverUrl}/personal-process/events/stream`);
  url.searchParams.set("once", "true");
    const response = await fetchWithRealtimeTimeout(fetchImpl, timeoutMs, "Omega permission stream receipt")(url.toString(), {
      method: "GET",
    headers: {
      accept: "text/event-stream",
      ...auth.headers
    }
  });
  if (!response.ok || response.body === null) {
    throw new Error(`Omega permission stream failed with ${response.status}: ${await response.text()}`);
  }
    const decoder = new SseDecoder();
    const reader = response.body.getReader();
    const textDecoder = new TextDecoder();
    const deadline = Date.now() + timeoutMs;
    try {
      while (true) {
        const chunk = await withRealtimeTimeout(
          reader.read(),
          Math.max(0, deadline - Date.now()),
          "Omega permission stream receipt",
          () => { void reader.cancel().catch(() => undefined); }
        );
      const decoded = chunk.done ? textDecoder.decode() : textDecoder.decode(chunk.value, { stream: true });
      const events = decoded ? decoder.push(decoded) : [];
      for (const event of events) {
        const permissionEvent = parsePersonalProcessPermissionEvent(event);
        if (permissionEvent !== undefined) {
          return summarizePermissionNotificationEvent(permissionEvent);
        }
      }
      if (chunk.done) {
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  throw new Error("Omega permission stream closed without a permission prompt or resolution event.");
}

function summarizePermissionNotificationEvent(event: PersonalProcessPermissionEvent): ChatRealtimeNotificationEventSummary {
  const toolName = stringField(event.metadata, "toolName");
  const risk = stringField(event.metadata, "risk");
  return {
    id: event.id,
    kind: event.kind,
    severity: event.severity,
    message: event.message,
    createdAt: event.createdAt,
    ...(ownField(event, "sessionId") !== undefined ? { sessionId: ownField(event, "sessionId") as string } : {}), // the event's own (PPOLL-GRANTS-c)
    ...(permissionRequestIdFromEvent(event) !== undefined ? { permissionRequestId: permissionRequestIdFromEvent(event)! } : {}),
    ...(toolName !== undefined ? { toolName } : {}),
    ...(risk !== undefined ? { risk } : {}),
    argumentKeys: stringArrayField(event.metadata ?? {}, "argumentKeys"),
    permissions: stringArrayField(event.metadata ?? {}, "permissions")
  };
}

function formatNotificationReceiptLine(
  receipt: ChatRealtimeNotificationReceiptStatus,
  commands: ChatRealtimeCommands
): string {
  if (!receipt.requested) {
    return receipt.status === "ready"
      ? `ready · one-shot JSON receipt: ${commands.permissionsWatchOnceJson}`
      : "not configured · needs a hosted Omega server (/realtime --server <url>)";
  }
  if (receipt.ok && receipt.event !== undefined) {
    const event = receipt.event;
    return [
      `received · ${event.kind}`,
      event.permissionRequestId !== undefined ? `permission=${event.permissionRequestId}` : `event=${event.id}`,
      event.toolName !== undefined ? `tool=${event.toolName}` : undefined,
      ownField(event, "risk") !== undefined ? `risk=${ownField(event, "risk")}` : undefined,
      ownField(event, "sessionId") !== undefined ? `session=${ownField(event, "sessionId")}` : undefined // the summary's own (PPOLL-GRANTS-c)
    ].filter((part): part is string => part !== undefined).join(" · ");
  }
  return `failed · ${receipt.error ?? "permission stream did not return a receipt"}`;
}

async function buildChatRealtimeLiveStatus(input: {
  readonly requested: boolean;
  readonly serverUrl?: string;
  readonly requestedSessionId?: string;
  readonly serverApiKeyEnv?: string;
    readonly env: NodeJS.ProcessEnv;
    readonly fetch: typeof fetch;
    readonly timeoutMs: number;
  }): Promise<ChatRealtimeLiveStatus> {
  if (!input.requested) {
    return { requested: false };
  }
  const mode = input.requestedSessionId !== undefined ? "session" : "list";
    if (input.serverUrl === undefined) {
      return {
        requested: true,
        ok: false,
        mode,
        timeoutMs: input.timeoutMs,
        error: "No realtime server URL discovered. Pass --server <url> of a hosted Omega server."
      };
    }
    try {
      const auth = serverAuth(input.serverApiKeyEnv, input.env);
      const timedFetch = fetchWithRealtimeTimeout(input.fetch, input.timeoutMs, "Omega realtime live probe");
      const response = input.requestedSessionId !== undefined
        ? await withRealtimeTimeout(
          getServerJson(
            input.serverUrl,
            `/realtime/sessions/${pathSegment(input.requestedSessionId)}`,
            auth,
            timedFetch
          ),
          input.timeoutMs,
          "Omega realtime live probe"
        )
        : await withRealtimeTimeout(
          getServerJson(input.serverUrl, "/realtime/sessions", auth, timedFetch),
          input.timeoutMs,
          "Omega realtime live probe"
        );
    if (input.requestedSessionId !== undefined) {
      const selectedSession = summarizeRemoteSession(jsonObjectField(response, "realtimeSession"));
      const diagnostics = summarizeRemoteDiagnostics(response.diagnostics);
      const replay = summarizeReplay(response.replay);
      return {
        requested: true,
          ok: true,
          mode,
          serverUrl: input.serverUrl,
          timeoutMs: input.timeoutMs,
          sessions: [selectedSession],
        selectedSession,
        ...(diagnostics !== undefined ? { diagnostics } : {}),
        ...(Array.isArray(response.events) ? { eventCount: response.events.length } : {}),
        ...(replay !== undefined ? { replay } : {})
      };
    }
    const sessions = Array.isArray(response.realtimeSessions)
      ? response.realtimeSessions.filter(isJsonObject).map(summarizeRemoteSession)
      : [];
    return {
      requested: true,
        ok: true,
        mode,
        serverUrl: input.serverUrl,
        timeoutMs: input.timeoutMs,
        sessions
      };
    } catch (error) {
      const timedOut = isRealtimeTimeoutError(error);
      return {
        requested: true,
        ok: false,
        mode,
        serverUrl: input.serverUrl,
        timeoutMs: input.timeoutMs,
        ...(timedOut ? { timedOut: true } : {}),
        error: oneLine(error instanceof Error ? error.message : String(error))
      };
    }
  }

function formatLiveLines(live: ChatRealtimeLiveStatus | undefined): string[] {
  if (live === undefined || !live.requested) {
    return [];
  }
  if (!live.ok) {
    return [`    live probe         : failed · ${live.error}`];
  }
  if (live.mode === "list") {
    const active = live.sessions.filter((session) => session.status === "active").length;
    return [`    live probe         : ok · ${live.sessions.length} remote session(s), ${active} active`];
  }
  const session = live.selectedSession;
  const diagnostics = live.diagnostics;
  const summary = [
    `ok · session ${session?.sessionId ?? "unknown"} status=${session?.status ?? "unknown"}`,
    session?.pendingInputCount !== undefined ? `pending=${session.pendingInputCount}` : undefined,
    diagnostics?.transportStatsSampleCount !== undefined ? `stats=${diagnostics.transportStatsSampleCount}` : undefined,
    live.eventCount !== undefined ? `events=${live.eventCount}` : undefined,
    live.replay?.turnCount !== undefined ? `turns=${live.replay.turnCount}` : undefined
  ].filter((value): value is string => value !== undefined).join(" · ");
  return [`    live probe         : ${summary}`];
}

function serverAuth(envName: string | undefined, env: NodeJS.ProcessEnv): OmegaCliServerAuth {
  if (envName === undefined) {
    return { enabled: false, headers: {} };
  }
  const apiKey = env[envName]?.trim();
  if (!apiKey) {
    throw new Error(`Environment variable ${envName} is required by --server-api-key-env.`);
  }
  return {
    enabled: true,
    headers: {
      authorization: `Bearer ${apiKey}`
    }
  };
}

function summarizeRemoteSession(session: JsonObject): ChatRealtimeRemoteSession {
  const dispatch = isJsonObject(session.dispatch) ? session.dispatch : undefined;
  const job = isJsonObject(session.job) ? session.job : undefined;
  const agentId = stringField(session, "agentId");
  const status = stringField(session, "status");
  const pendingInputCount = numberField(session, "pendingInputCount");
  const currentTurnId = session.currentTurnId === null || typeof session.currentTurnId === "string" ? session.currentTurnId : undefined;
  const dispatchId = stringField(dispatch, "id");
  const jobId = stringField(job, "id");
  const workspaceId = stringField(session, "workspaceId");
  const transportStatsTotalSamples = numberField(session, "transportStatsTotalSamples");
  return {
    sessionId: stringField(session, "sessionId") ?? "unknown",
    ...(agentId !== undefined ? { agentId } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(pendingInputCount !== undefined ? { pendingInputCount } : {}),
    ...(currentTurnId !== undefined ? { currentTurnId } : {}),
    ...(dispatchId !== undefined ? { dispatchId } : {}),
    ...(jobId !== undefined ? { jobId } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(transportStatsTotalSamples !== undefined ? { transportStatsTotalSamples } : {})
  };
}

function summarizeRemoteDiagnostics(value: JsonValue | undefined): ChatRealtimeRemoteDiagnostics | undefined {
  if (!isJsonObject(value)) {
    return undefined;
  }
  const summary: MutablePartial<ChatRealtimeRemoteDiagnostics> = {};
  const eventCount = numberField(value, "eventCount");
  const turnCount = numberField(value, "turnCount");
  const signalCount = numberField(value, "signalCount");
  const transportStatsSampleCount = numberField(value, "transportStatsSampleCount");
  const averageLatencyMs = numberField(value, "averageLatencyMs");
  const maxPacketLoss = numberField(value, "maxPacketLoss");
  const transportProviders = stringArrayField(value, "transportProviders");
  const participants = stringArrayField(value, "participants");
  const tracks = stringArrayField(value, "tracks");
  if (eventCount !== undefined) summary.eventCount = eventCount;
  if (turnCount !== undefined) summary.turnCount = turnCount;
  if (signalCount !== undefined) summary.signalCount = signalCount;
  if (transportStatsSampleCount !== undefined) summary.transportStatsSampleCount = transportStatsSampleCount;
  if (averageLatencyMs !== undefined) summary.averageLatencyMs = averageLatencyMs;
  if (maxPacketLoss !== undefined) summary.maxPacketLoss = maxPacketLoss;
  if (transportProviders.length > 0) summary.transportProviders = transportProviders;
  if (participants.length > 0) summary.participants = participants;
  if (tracks.length > 0) summary.tracks = tracks;
  return Object.keys(summary).length > 0 ? summary : undefined;
}

function summarizeReplay(value: JsonValue | undefined): ChatRealtimeReplaySummary | undefined {
  if (!isJsonObject(value)) {
    return undefined;
  }
  const turns = Array.isArray(value.turns) ? value.turns : undefined;
  const findings = Array.isArray(value.findings) ? value.findings.map(String) : undefined;
  const closedAt = stringField(value, "closedAt");
  const summary: MutablePartial<ChatRealtimeReplaySummary> = {};
  if (turns !== undefined) summary.turnCount = turns.length;
  if (closedAt !== undefined) summary.closedAt = closedAt;
  if (findings !== undefined && findings.length > 0) summary.findings = findings;
  return Object.keys(summary).length > 0 ? summary : undefined;
}

function jsonObjectField(input: JsonObject, field: string): JsonObject {
  const value = input[field];
  if (!isJsonObject(value)) {
    throw new Error(`Omega realtime response missing object field: ${field}`);
  }
  return value;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(input: JsonObject | undefined, field: string): string | undefined {
  const value = input?.[field];
  return typeof value === "string" ? value : undefined;
}

function numberField(input: JsonObject | undefined, field: string): number | undefined {
  const value = input?.[field];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringArrayField(input: JsonObject, field: string): string[] {
  const value = input[field];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function summarizeChatRealtimePersonalProcess(record: PersonalAgentProcessRecord): ChatRealtimePersonalProcess {
  const realtimeSessions = record.sessions.filter((session) => session.kind === "realtime");
  const latestRealtime = latestSession(realtimeSessions);
  return {
    id: record.id,
    status: record.status,
    agentId: record.agentId,
    ...(record.pid !== undefined ? { pid: record.pid } : {}),
    ...(record.serverUrl !== undefined ? { serverUrl: normalizeServerUrl(record.serverUrl) } : {}),
    ...(record.workspaceRoot !== undefined ? { workspaceRoot: record.workspaceRoot } : {}),
    ...(record.heartbeatAt !== undefined ? { heartbeatAt: record.heartbeatAt } : {}),
    updatedAt: record.updatedAt,
    sessions: {
      total: record.sessions.length,
      active: record.sessions.filter((session) => session.status === "active").length,
      realtime: realtimeSessions.length,
      activeRealtime: realtimeSessions.filter((session) => session.status === "active").length,
      ...(latestRealtime !== undefined ? { latestRealtimeSessionId: latestRealtime.id } : {})
    },
    capabilities: record.capabilities.map((capability) => ({
      id: capability.id,
      label: capability.label,
      status: capability.status
    }))
  };
}

function chatRealtimeCommands(status: ChatRealtimeStatus): ChatRealtimeCommands {
  const serverArgs = status.serverUrl !== undefined ? `--server ${shellArg(status.serverUrl)}` : "--server <server>";
  const authArgs = status.serverApiKeyEnv !== undefined ? ` --server-api-key-env ${shellArg(status.serverApiKeyEnv)}` : "";
  const remote = `${serverArgs}${authArgs}`;
  const state = `--state ${shellArg(status.statePath)}`;
  return {
    hostedServer: "/realtime --server <url> names a hosted Omega server (part of the hosted Future AGI product, not included in the open-source packages)",
    list: `omega realtime list ${remote} --json`,
    start: `omega realtime start ${remote} --agent-id ${status.agentId} --session-id ${status.chatSessionId}-realtime --transport realtime-room --json`,
    get: `omega realtime get <sessionId> ${remote} --json`,
    events: `omega realtime events <sessionId> ${remote} --json`,
    replay: `omega realtime replay <sessionId> ${remote} --json`,
    input: `omega realtime input <sessionId> ${remote} --text "hello" --source chat-operator --json`,
    turn: `omega realtime turn <sessionId> ${remote} --metadata-json '{"source":"omega-chat"}' --json`,
    signal: `omega realtime signal <sessionId> ${remote} --kind final_transcript --text "hello" --final --json`,
    stats: `omega realtime stats <sessionId> ${remote} --latency-ms 42 --packet-loss 0 --source chat-operator --json`,
    interrupt: `omega realtime interrupt <sessionId> ${remote} --reason operator --json`,
    close: `omega realtime close <sessionId> ${remote} --reason done --json`,
    permissionsWatchNotify: `omega permissions watch ${remote} ${state} --notify`,
    permissionsWatchNotifyResolved: `omega permissions watch ${remote} ${state} --notify --notify-resolved`,
    permissionsWatchOnceJson: `omega permissions watch ${remote} ${state} --once --json`,
    permissionsWatchInteractive: `omega permissions watch ${remote} ${state} --interactive`
  };
}

function realtimeSessionIdFromArgs(args: readonly string[]): string | undefined {
  return valueAfter(args, "--session") ??
    valueAfter(args, "--session-id") ??
    positionalArgs(args, [
      "--server",
      "--server-url",
      "--server-api-key-env",
      "--state",
      "--session",
      "--session-id",
      "--timeout-ms"
    ])[0];
}

function realtimeTimeoutMsFromArgs(args: readonly string[]): number {
  const raw = valueAfter(args, "--timeout-ms");
  if (raw === undefined) {
    return REALTIME_DEFAULT_TIMEOUT_MS;
  }
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= REALTIME_MIN_TIMEOUT_MS && parsed <= REALTIME_MAX_TIMEOUT_MS
    ? parsed
    : REALTIME_DEFAULT_TIMEOUT_MS;
}

function isRealtimeTimeoutError(error: unknown): boolean {
  return error instanceof RealtimeTimeoutError;
}

function withRealtimeTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  onTimeout?: () => void
): Promise<T> {
  if (timeoutMs <= 0) {
    onTimeout?.();
    return Promise.reject(new RealtimeTimeoutError(`${label} timed out after ${timeoutMs}ms`));
  }
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      onTimeout?.();
      reject(new RealtimeTimeoutError(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  });
}

function fetchWithRealtimeTimeout(fetchImpl: typeof fetch, timeoutMs: number, label: string): typeof fetch {
  return ((request: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const controller = new AbortController();
    const upstreamSignal = init?.signal ?? undefined;
    const abortFromUpstream = (): void => {
      controller.abort(upstreamSignal?.reason);
    };
    if (upstreamSignal !== undefined) {
      if (upstreamSignal.aborted) {
        controller.abort(upstreamSignal.reason);
      } else {
        upstreamSignal.addEventListener("abort", abortFromUpstream, { once: true });
      }
    }
    const nextInit: RequestInit = {
      ...init,
      signal: controller.signal
    };
    return withRealtimeTimeout(
      fetchImpl(request, nextInit),
      timeoutMs,
      label,
      () => controller.abort()
    ).finally(() => {
      upstreamSignal?.removeEventListener("abort", abortFromUpstream);
    });
  }) as typeof fetch;
}

function notificationReceiptOnceRequested(args: readonly string[]): boolean {
  return isNotificationSubcommand(args[0]) && hasFlag(args, "--once");
}

function isNotificationSubcommand(value: string | undefined): boolean {
  return value === "notification" ||
    value === "notifications" ||
    value === "receipt" ||
    value === "receipts" ||
    value === "watch";
}

function positionalArgs(args: readonly string[], valueFlags: readonly string[]): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      if (valueFlags.includes(arg)) {
        index += 1;
      }
      continue;
    }
    if (arg !== "help" && !isNotificationSubcommand(arg)) {
      values.push(arg);
    }
  }
  return values;
}

function latestSession(sessions: readonly PersonalAgentSession[]): PersonalAgentSession | undefined {
  return [...sessions].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
}

function resolveWorkspacePath(workspaceRoot: string, value: string): string {
  return path.isAbsolute(value) ? value : path.join(workspaceRoot, value);
}

function normalizeServerUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

function shellArg(value: string): string {
  return /^[A-Za-z0-9_/:.,@%+=-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}
