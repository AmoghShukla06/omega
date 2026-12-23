import { randomUUID } from "node:crypto";
import type { JsonObject } from "@omega/core";
import { SseDecoder } from "../../permission-watch.js";
import type { ChatSessionSummary, ChatSessionUsageSummary } from "../session-controls.js";
import { hasHiddenApprovalText, sanitizeExternalTerminalText } from "../terminal-text-sanitizer.js";
import { drawnApprovalText, hasUnseenText, sanitizeApprovalText } from "../approval-visible-text.js";
import type { TuiEvent } from "./state.js";
import type {
  ChatTuiController,
  TuiControllerIdentity,
  TuiApprovalDecision,
  TuiEventHandlers,
  TuiMessage,
  TuiStatus
} from "./types.js";
import { remoteUnsupportedSlashNotice } from "./slash.js";
import {
  createWorkspaceTuiEventAdapter,
  type WorkspaceTuiEvent,
  type WorkspaceTuiEventAdapter,
  type WorkspaceTuiConversationStatus
} from "./workspace-events.js";
import { launchFlagValue, workspaceLaunchMode, workspaceLaunchTransport } from "../workspace-launch-flags.js";

const C1_TERMINAL_SEQUENCE_PATTERN = /(?:\u0090|\u0098|\u009d|\u009e|\u009f)[\s\S]*?(?:\u0007|\u009c|\u001b\\)|\u009b[0-?]*[ -/]*[@-~]/gu;
const BIDI_CONTROL_PATTERN = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

type WorkspaceTuiConversationTerminalStatus = Exclude<WorkspaceTuiConversationStatus, "active" | "waiting_approval">;

const WORKSPACE_STREAM_MAX_RECONNECTS = 3;
const WORKSPACE_STREAM_INITIAL_BACKOFF_MS = 150;
const WORKSPACE_STREAM_MAX_BACKOFF_MS = 1_000;

class WorkspaceStreamReattachRequiredError extends Error {
  readonly name = "WorkspaceStreamReattachRequiredError";

  constructor(readonly status: number) {
    super(`Remote workspace session is no longer available (HTTP ${status}); reattach the session after the workspace server upgrade.`);
  }
}

class WorkspaceStreamDisconnectedError extends Error {
  readonly name = "WorkspaceStreamDisconnectedError";

  constructor() {
    super("Remote workspace event stream disconnected before a terminal event.");
  }
}

function waitForWorkspaceStreamRetry(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

function isWorkspaceTransportFailure(error: unknown): boolean {
  return error instanceof WorkspaceStreamDisconnectedError || error instanceof TypeError || (error instanceof Error && error.name === "AbortError");
}

export type WorkspaceTuiMode = "agent" | "society";

export interface WorkspaceTuiControllerOptions {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly fetch?: typeof fetch;
  readonly conversationId?: string;
  readonly agentId?: string;
  readonly mode?: WorkspaceTuiMode;
  readonly title?: string;
  /** Test seam; defaults to {@link REMOTE_APPROVAL_POST_TIMEOUT_MS}. */
  readonly approvalPostTimeoutMs?: number;
  /**
   * Probe the server (the session list) before a fresh session reports "remote workspace ready", so an
   * unreachable or failing server shows an error instead of a false ready. The CLI resolver turns this on.
   */
  readonly probeOnStart?: boolean;
}

/**
 * How long an approval decision POST may go unanswered before the request is aborted. The card hands
 * itself back to the person sooner (`APPROVAL_SUBMIT_TIMEOUT_MS`, 15s); this bounds the request that is
 * still open behind it, which otherwise stayed in flight for as long as the server stalled.
 */
export const REMOTE_APPROVAL_POST_TIMEOUT_MS = 30_000;

const WORKSPACE_SCHEMA_VERSION = "omega-workspace/v1";

type WorkspaceConnectionFailureKind = "unreachable" | "tls" | "authentication" | "not_found" | "version_mismatch" | "server_error";

class WorkspaceConnectionError extends Error {
  readonly kind: WorkspaceConnectionFailureKind;
  readonly status: number | undefined;

  constructor(kind: WorkspaceConnectionFailureKind, message: string, status?: number) {
    super(message);
    this.name = "WorkspaceConnectionError";
    this.kind = kind;
    this.status = status;
  }
}

export interface WorkspaceTuiControllerSelection {
  readonly options: WorkspaceTuiControllerOptions;
  readonly apiKeyEnv?: string;
}

export function createWorkspaceTuiController(options: WorkspaceTuiControllerOptions): ChatTuiController {
  return new WorkspaceBackedTuiController(options);
}

export function resolveWorkspaceTuiControllerSelection(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: typeof fetch
): WorkspaceTuiControllerSelection | undefined {
  const transport = workspaceLaunchTransport(args); // throws on a value or a daemon-only flag nothing would read
  if (transport === "local") {
    return undefined;
  }
  const daemonTransport = transport === "daemon" || transport === "remote" || transport === "workspace";
  const explicitUrl = valueAfter(args, "--workspace-server") ??
    valueAfter(args, "--workspace-server-url") ??
    (daemonTransport ? valueAfter(args, "--url") ?? valueAfter(args, "--server") ?? valueAfter(args, "--server-url") : undefined);
  const explicitTuiUrl = nonEmpty(env.OMEGA_WORKSPACE_TUI_SERVER_URL);
  const forceRemote =
    daemonTransport ||
    hasFlag(args, "--workspace-remote") ||
    hasFlag(args, "--managed-agent-tui") ||
    env.OMEGA_WORKSPACE_TUI === "1";
  if (explicitUrl === undefined && explicitTuiUrl === undefined && !forceRemote) {
    return undefined;
  }

  const baseUrl = normalizeServerUrl(
    explicitUrl ??
    explicitTuiUrl ??
    nonEmpty(env.OMEGA_WORKSPACE_SERVER_URL) ??
    nonEmpty(env.OMEGA_OS_URL) ??
    nonEmpty(env.OMEGA_SERVER_URL) ??
    (daemonTransport ? "http://127.0.0.1:8787" : "")
  );
  if (baseUrl.length === 0) {
    throw new Error("Workspace TUI remote mode requires --workspace-server <url> or OMEGA_WORKSPACE_TUI_SERVER_URL.");
  }

  const apiKeyEnv = valueAfter(args, "--workspace-server-api-key-env") ??
    valueAfter(args, "--workspace-api-key-env") ??
    valueAfter(args, "--server-api-key-env");
  const apiKey = valueAfter(args, "--workspace-api-key") ??
    (daemonTransport ? valueAfter(args, "--api-key") : undefined) ??
    apiKeyFromEnv(apiKeyEnv, env) ??
    nonEmpty(env.OMEGA_WORKSPACE_API_KEY) ??
    nonEmpty(env.OMEGA_SERVER_API_KEY) ??
    nonEmpty(env.OMEGA_OS_API_KEY);
  const mode = workspaceModeFromArgs(args);
  const agentId = valueAfter(args, "--workspace-agent") ?? valueAfter(args, "--agent-id");
  const title = valueAfter(args, "--workspace-title") ?? valueAfter(args, "--title");
  const conversationId = valueAfter(args, "--workspace-conversation") ?? valueAfter(args, "--conversation-id");

  return {
    options: {
      baseUrl,
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {}),
      ...(conversationId !== undefined ? { conversationId } : {}),
      ...(agentId !== undefined ? { agentId } : {}),
      ...(mode !== undefined ? { mode } : {}),
      ...(title !== undefined ? { title } : {}),
      probeOnStart: true
    },
    ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {})
  };
}

export function emitWorkspaceTuiEventToHandlers(event: TuiEvent, handlers: TuiEventHandlers): void {
  const safeEvent = sanitizeWorkspaceTuiEvent(event);
  switch (safeEvent.type) {
    case "message":
      handlers.onMessage(safeEvent.message);
      return;
    case "streamDelta":
      handlers.onStreamDelta(safeEvent.text);
      return;
    case "streamEnd":
      handlers.onStreamEnd();
      return;
    case "tool":
      handlers.onTool(safeEvent.tool);
      return;
    case "thinking":
      handlers.onThinking(safeEvent.thinking);
      return;
    case "status":
      handlers.onStatus(safeEvent.status);
      return;
    case "approval":
      handlers.onApproval(safeEvent.request);
      return;
    case "approvalResolved":
      handlers.onApprovalResolved?.(safeEvent.id);
      return;
    case "modelOptions":
      handlers.onModelOptions(safeEvent.options);
      return;
    case "societyTree":
      handlers.onSocietyTree?.(safeEvent.tree);
      return;
    case "system":
      handlers.onMessage(systemMessage(safeEvent.text));
      return;
    case "localEcho":
      handlers.onMessage({ id: nextSyntheticId("u"), role: "user", text: safeEvent.text });
      return;
    case "exit":
      handlers.onExit();
      return;
    case "clear":
    case "loadTranscript":
    case "showModelPicker":
    case "showCommandPalette":
    case "onboarding":
      return;
  }
}

function sanitizeWorkspaceTuiEvent(event: TuiEvent): TuiEvent {
  switch (event.type) {
    case "message":
      return { ...event, message: sanitizeWorkspaceMessage(event.message) };
    case "streamDelta":
    case "system":
    case "localEcho":
      return { ...event, text: sanitizeDaemonTerminalText(event.text) };
    case "tool":
      return { ...event, tool: sanitizeWorkspaceTool(event.tool) };
    case "thinking":
      return {
        ...event,
        thinking: { ...event.thinking, text: sanitizeDaemonTerminalText(event.thinking.text) }
      };
    case "status":
      return {
        ...event,
        status: {
          ...event.status,
          ...(event.status.model !== undefined ? { model: terminalSafeSingleLine(event.status.model) } : {}),
          // The HUD prints the name typed beside the model id (`fable-5-1 (from fable)`), so both strings are cleaned too.
          ...(event.status.requestedModel !== undefined
            ? { requestedModel: { name: terminalSafeSingleLine(event.status.requestedModel.name), model: terminalSafeSingleLine(event.status.requestedModel.model) } }
            : {}),
          ...(event.status.providerId !== undefined ? { providerId: terminalSafeSingleLine(event.status.providerId) } : {}),
          ...(event.status.vendor !== undefined ? { vendor: terminalSafeSingleLine(event.status.vendor) } : {}),
          ...(event.status.branch !== undefined ? { branch: terminalSafeSingleLine(event.status.branch) } : {}),
          ...(event.status.mode !== undefined ? { mode: terminalSafeSingleLine(event.status.mode) } : {}),
          ...(event.status.effort !== undefined ? { effort: terminalSafeSingleLine(event.status.effort) } : {}),
          ...(event.status.statusLabel !== undefined ? { statusLabel: terminalSafeSingleLine(event.status.statusLabel) } : {})
        }
      };
    case "approval": {
      // A remote workspace cannot vouch for where its action lands or that /undo here reverts it, so the
      // two fields that let a card open on "once" never cross the relay (approval-default-tier.ts).
      const { fromLocalGate: _fromLocalGate, workspaceContained: _workspaceContained, ...relayed } = event.request;
      return {
        ...event,
        request: {
          ...relayed,
          ...(hasHiddenApprovalText([event.request.command, event.request.executionTarget, event.request.risk, event.request.factor, event.request.detail, event.request.kind, event.request.takeover?.loginUrl])
            || hasHiddenApprovalText(event.request.takeover?.loginUrl, true)
            || [event.request.command, event.request.executionTarget, event.request.detail].some((text) => text !== undefined && hasUnseenText(text))
            ? { hasHiddenControlCharacters: true } : {}),
          command: terminalSafeSingleLine(drawnApprovalText(sanitizeApprovalText(event.request.command))),
          risk: terminalSafeSingleLine(event.request.risk),
          ...(event.request.executionTarget !== undefined ? { executionTarget: terminalSafeSingleLine(drawnApprovalText(sanitizeApprovalText(event.request.executionTarget))) } : {}),
          ...(event.request.factor !== undefined ? { factor: terminalSafeSingleLine(event.request.factor) } : {}),
          ...(event.request.detail !== undefined ? { detail: sanitizeDaemonTerminalText(drawnApprovalText(sanitizeApprovalText(event.request.detail))) } : {}),
          ...(event.request.kind !== undefined ? { kind: terminalSafeSingleLine(event.request.kind) } : {}),
          ...(event.request.requestedAt !== undefined ? { requestedAt: terminalSafeSingleLine(event.request.requestedAt) } : {})
        }
      };
    }
    case "modelOptions":
      return {
        ...event,
        options: event.options.map((option) => ({
          ...option,
          vendor: terminalSafeSingleLine(option.vendor),
          label: terminalSafeSingleLine(option.label),
          defaultModel: terminalSafeSingleLine(option.defaultModel)
        }))
      };
    case "loadTranscript":
      return { ...event, messages: event.messages.map(sanitizeWorkspaceMessage) };
    case "streamEnd":
    case "approvalResolved":
    case "societyTree":
    case "showModelPicker":
    case "showCommandPalette":
    case "onboarding":
    case "clear":
    case "exit":
      return event;
  }
}

function sanitizeWorkspaceMessage(message: TuiMessage): TuiMessage {
  return {
    ...message,
    text: sanitizeDaemonTerminalText(message.text),
    ...(message.tool !== undefined ? { tool: sanitizeWorkspaceTool(message.tool) } : {}),
    ...(message.toolGroup !== undefined ? { toolGroup: message.toolGroup.map(sanitizeWorkspaceTool) } : {})
  };
}

function sanitizeWorkspaceTool<
  T extends { readonly name: string; readonly detail?: string; readonly output?: string; readonly outputPath?: string; readonly summary?: string; readonly executionTarget?: string }
>(tool: T): Omit<T, "outputPath"> {
  const { outputPath: _outputPath, ...withoutOutputPath } = tool;
  return {
    ...withoutOutputPath,
    name: terminalSafeSingleLine(tool.name),
    ...(tool.detail !== undefined ? { detail: terminalSafeSingleLine(tool.detail) } : {}),
    ...(tool.output !== undefined ? { output: sanitizeDaemonTerminalText(tool.output) } : {}),
    ...(tool.summary !== undefined ? { summary: terminalSafeSingleLine(tool.summary) } : {}),
    ...(tool.executionTarget !== undefined ? { executionTarget: terminalSafeSingleLine(tool.executionTarget) } : {})
  };
}

class WorkspaceBackedTuiController implements ChatTuiController {
  readonly controllerIdentity: Extract<TuiControllerIdentity, { readonly kind: "remote" }>;
  readonly #baseUrl: string;
  readonly #apiKey: string | undefined;
  readonly #fetch: typeof fetch;
  readonly #agentId: string | undefined;
  readonly #mode: WorkspaceTuiMode | undefined;
  readonly #title: string | undefined;
  readonly #approvalPostTimeoutMs: number;
  readonly #probeOnStart: boolean;
  #adapter: WorkspaceTuiEventAdapter;

  #handlers: TuiEventHandlers | undefined;
  #conversationId: string | undefined;
  #streamAbort: AbortController | undefined;
  #streaming = false;
  #streamSettled = false;
  #streamGeneration = 0;
  #restartAfterStream = false;
  #streamRecovering = false;
  #queuedInputs: Array<{ readonly conversationId: string; readonly input: string; readonly idempotencyKey: string }> = [];
  #flushingQueuedInputs = false;
  #stopped = false;
  #submitChain: Promise<void> = Promise.resolve();
  #pendingCreate: Promise<string> | undefined;
  #interruptFlight: Promise<void> | undefined;
  #cancelRequested = false;
  #managedGeneration = 0;
  #managedAbort: AbortController | undefined;

  constructor(options: WorkspaceTuiControllerOptions) {
    this.#baseUrl = normalizeServerUrl(options.baseUrl);
    this.controllerIdentity = { kind: "remote", origin: displayRemoteOrigin(this.#baseUrl) };
    this.#apiKey = options.apiKey;
    this.#fetch = options.fetch ?? fetch;
    this.#conversationId = options.conversationId;
    this.#agentId = options.agentId;
    this.#mode = options.mode;
    this.#title = options.title;
    this.#approvalPostTimeoutMs = options.approvalPostTimeoutMs ?? REMOTE_APPROVAL_POST_TIMEOUT_MS;
    this.#probeOnStart = options.probeOnStart === true;
    this.#adapter = createWorkspaceTuiEventAdapter(undefined, this.controllerIdentity.origin);
  }

  start(handlers: TuiEventHandlers): void {
    this.#handlers = handlers;
    if (this.#conversationId === undefined && this.#probeOnStart) {
      this.#probeBeforeReady(handlers);
      return;
    }
    handlers.onStatus(remoteReadyStatus(this.#conversationId));
    if (this.#conversationId !== undefined) {
      this.#openStream(this.#conversationId);
    }
  }

  /** A11: only say "remote workspace ready" once the server has answered the session list. */
  #probeBeforeReady(handlers: TuiEventHandlers): void {
    handlers.onStatus({ ...remoteReadyStatus(undefined), statusLabel: "connecting to remote workspace" });
    // A session attached or created meanwhile owns the status from here on.
    const superseded = (): boolean => this.#stopped || this.#handlers !== handlers || this.#conversationId !== undefined;
    this.listSessions().then(
      () => {
        if (!superseded()) handlers.onStatus(remoteReadyStatus(undefined));
      },
      (error: unknown) => {
        if (superseded()) return;
        const reason = formatWorkspaceConnectionFailure(error, this.#baseUrl);
        this.#emitError(new Error(`session list failed, so the remote workspace is not ready: ${reason}`));
      }
    );
  }

  submit(text: string): void {
    this.#submitChain = this.#submitChain
      .then(() => this.#submit(text))
      .catch((error: unknown) => this.#emitError(error));
  }

  dispatchSlash(line: string): void {
    if (this.#stopped) return;
    const command = parseRemoteManagedCommand(line);
    const generation = ++this.#managedGeneration;
    this.#managedAbort?.abort();
    this.#managedAbort = undefined;

    if (command.kind === "unsupported") {
      this.#emitSystem(remoteUnsupportedSlashNotice(line, this.controllerIdentity.origin));
      return;
    }
    if (command.kind === "usage" || command.kind === "credentialNotice") {
      this.#emitSystem(`${remoteManagedHeading(this.controllerIdentity.origin)}\n${command.message}`);
      return;
    }

    const abort = new AbortController();
    this.#managedAbort = abort;
    void this.#runManagedCommand(command, abort.signal)
      .then((text) => {
        if (this.#managedResultIsCurrent(generation, abort)) {
          this.#emitSystem(text);
        }
      })
      .catch((error: unknown) => {
        if (this.#managedResultIsCurrent(generation, abort) && !isAbortError(error)) {
          this.#emitSystem(formatRemoteManagedError(error, command, this.controllerIdentity.origin));
        }
      })
      .finally(() => {
        if (this.#managedAbort === abort) {
          this.#managedAbort = undefined;
        }
      });
  }

  interrupt(): Promise<void> {
    if (this.#interruptFlight !== undefined) {
      return this.#interruptFlight;
    }
    this.#cancelRequested = true;
    const operation = this.#interruptActive();
    let flight: Promise<void>;
    flight = operation.finally(() => {
      if (this.#interruptFlight === flight) {
        this.#interruptFlight = undefined;
        this.#cancelRequested = false;
      }
    });
    this.#interruptFlight = flight;
    return flight;
  }

  async resolveApproval(id: string, decision: TuiApprovalDecision): Promise<void> {
    if (decision !== "once" && decision !== "deny") {
      throw new Error(`Remote workspace approvals do not support the ${decision} decision.`);
    }
    const serverDecision = decision === "deny" ? "deny" : "approve";
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), this.#approvalPostTimeoutMs);
    try {
      await this.#postJson(`/workspace/approvals/${segment(id)}`, { decision: serverDecision }, abort.signal);
    } catch (error) {
      const failure = abort.signal.aborted
        ? new Error(`Workspace approval was not acknowledged within ${Math.max(1, Math.round(this.#approvalPostTimeoutMs / 1000))}s (it may still land).`)
        : error;
      this.#emitError(failure);
      throw failure;
    } finally {
      clearTimeout(timer);
    }
    this.#handlers?.onApprovalResolved?.(id);
    this.#handlers?.onStatus({ statusLabel: serverDecision === "approve" ? "running" : "canceled" });
  }

  async listSessions(): Promise<readonly ChatSessionSummary[]> {
    const response = await this.#getJson("/workspace/conversations");
    if (typeof response.schemaVersion === "string" && response.schemaVersion !== WORKSPACE_SCHEMA_VERSION) {
      throw new WorkspaceConnectionError(
        "version_mismatch",
        `remote workspace uses ${response.schemaVersion}, expected ${WORKSPACE_SCHEMA_VERSION}`
      );
    }
    const conversations = response.conversations;
    if (!Array.isArray(conversations)) {
      throw new WorkspaceConnectionError("version_mismatch", "remote server did not return workspace conversation data");
    }
    return conversations
      .map((value) => workspaceConversationSummary(value, this.#conversationId))
      .filter((value): value is ChatSessionSummary => value !== undefined)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  async loadSessionTranscript(id: string): Promise<readonly TuiMessage[]> {
    return workspaceTranscript(await this.#getJson(`/workspace/conversations/${segment(requiredSessionId(id))}`));
  }

  async attachSession(id: string): Promise<void> {
    const conversationId = requiredSessionId(id);
    const previousId = this.#conversationId;
    const previousAdapter = this.#adapter;
    const previousAfterSeq = previousAdapter.snapshot().lastDurableSeq;
    this.#abortStream();
    try {
      await this.#getJson(`/workspace/conversations/${segment(conversationId)}`);
    } catch (error) {
      this.#conversationId = previousId;
      this.#adapter = previousAdapter;
      if (previousId !== undefined && !this.#stopped) {
        this.#openStream(previousId, previousAfterSeq);
      }
      throw error;
    }

    this.#conversationId = conversationId;
    this.#adapter = createWorkspaceTuiEventAdapter(undefined, this.controllerIdentity.origin);
    this.#handlers?.onStatus(remoteReadyStatus(conversationId));
    this.#openStream(conversationId);
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#managedGeneration += 1;
    this.#managedAbort?.abort();
    this.#managedAbort = undefined;
    this.#abortStream();
  }

  async #runManagedCommand(command: RemoteManagedCommand, signal: AbortSignal): Promise<string> {
    const origin = this.controllerIdentity.origin;
    switch (command.kind) {
      case "cost":
        if (this.#conversationId === undefined) {
          return formatRemoteCost(await this.#getJson("/workspace/conversations"), undefined, command.json, origin);
        }
        return formatRemoteCost(
          await this.#getJson(`/workspace/conversations/${segment(this.#conversationId)}`),
          this.#conversationId,
          command.json,
          origin
        );
      case "connectors":
        return formatRemoteConnectors(await this.#managedRequestJson("/os/connectors", { method: "GET", signal }), origin);
      case "connector":
        return formatRemoteConnector(
          await this.#managedRequestJson(`/os/connectors/${segment(command.id)}`, { method: "GET", signal }),
          command.id,
          origin
        );
      case "connectorTools":
        return formatRemoteConnectorTools(
          await this.#managedRequestJson(`/os/connectors/${segment(command.id)}/tools`, { method: "GET", signal }),
          command.id,
          origin
        );
      case "connectorAuth": {
        const root = `/os/connectors/${segment(command.connectorId)}/${command.auth}`;
        if (command.action === "status") {
          const path = command.auth === "api-key"
            ? `${root}?agentId=${encodeURIComponent(command.agentId)}`
            : root;
          const response = await this.#managedRequestJson(path, { method: "GET", signal });
          return formatRemoteConnectorAuthStatus(response, command, origin);
        }
        if (command.action === "start") {
          const response = await this.#managedRequestJson(`${root}/start`, {
            method: "POST",
            body: { agentId: command.agentId },
            signal
          });
          return formatRemoteConnectorAuthMutation(response, command, origin);
        }
        if (command.action === "remount") {
          const response = await this.#managedRequestJson(`${root}/remount`, {
            method: "POST",
            body: { agentId: command.agentId },
            signal
          });
          return formatRemoteConnectorAuthMutation(response, command, origin);
        }
        const response = command.auth === "oauth"
          ? await this.#managedRequestJson(root, {
              method: "DELETE",
              body: { agentId: command.agentId },
              signal
            })
          : await this.#managedRequestJson(`${root}?agentId=${encodeURIComponent(command.agentId)}`, {
              method: "DELETE",
              signal
            });
        return formatRemoteConnectorAuthMutation(response, command, origin);
      }
      case "webhookChannels":
        return formatRemoteWebhookChannels(
          await this.#managedRequestJson("/os/channels", { method: "GET", signal }),
          origin
        );
      case "webhookEvents":
        return formatRemoteWebhookEvents(
          await this.#managedRequestJson(`/os/channels/${segment(command.channelId)}/events`, { method: "GET", signal }),
          command.channelId,
          origin
        );
      case "webhookEvent":
        return formatRemoteWebhookEvent(
          await this.#managedRequestJson(
            `/os/channels/${segment(command.channelId)}/events/${segment(command.eventId)}`,
            { method: "GET", signal }
          ),
          command.channelId,
          origin
        );
      case "webhookSubscriptions":
        return formatRemoteWebhookSubscriptions(
          await this.#managedRequestJson(`/os/channels/${segment(command.channelId)}/subscriptions`, { method: "GET", signal }),
          command.channelId,
          origin
        );
      case "webhookSubscription":
        return formatRemoteWebhookSubscription(
          await this.#managedRequestJson(
            `/os/channels/${segment(command.channelId)}/subscriptions/${segment(command.subscriptionId)}`,
            { method: "GET", signal }
          ),
          command.channelId,
          origin
        );
      case "webhookDeliveries":
        return formatRemoteWebhookDeliveries(
          await this.#managedRequestJson(
            `/os/channels/${segment(command.channelId)}/events/${segment(command.eventId)}/deliveries`,
            { method: "GET", signal }
          ),
          command.channelId,
          command.eventId,
          origin
        );
      case "webhookSchemas":
        return formatRemoteWebhookSchemas(
          await this.#managedRequestJson(`/os/channels/${segment(command.channelId)}/schemas`, { method: "GET", signal }),
          command.channelId,
          origin
        );
      case "webhookReplays":
        return formatRemoteWebhookReplays(
          await this.#managedRequestJson(`/os/channels/${segment(command.channelId)}/replays`, { method: "GET", signal }),
          command.channelId,
          origin
        );
      case "webhookTest":
        return formatRemoteWebhookTest(
          await this.#managedRequestJson(
            `/os/channels/${segment(command.channelId)}/subscriptions/${segment(command.subscriptionId)}/test`,
            { method: "POST", signal }
          ),
          command,
          origin
        );
      case "webhookEmit":
        return formatRemoteWebhookEmit(
          await this.#managedRequestJson(
            `/os/channels/${segment(command.channelId)}/events/${segment(command.eventId)}/emit`,
            {
              method: "POST",
              body: command.subscriptionId === undefined ? {} : { subscriptionId: command.subscriptionId },
              signal
            }
          ),
          command,
          origin
        );
      case "webhookRedrive":
        return formatRemoteWebhookRedrive(
          await this.#managedRequestJson(
            `/os/channels/${segment(command.channelId)}/events/${segment(command.eventId)}/deliveries/${segment(command.deliveryId)}/redrive`,
            { method: "POST", signal }
          ),
          command,
          origin
        );
      case "webhookDisable":
        return formatRemoteWebhookDisable(
          await this.#managedRequestJson(
            `/os/channels/${segment(command.channelId)}/subscriptions/${segment(command.subscriptionId)}`,
            { method: "DELETE", signal }
          ),
          command,
          origin
        );
    }
  }

  async #managedRequestJson(path: string, options: RemoteManagedRequestOptions): Promise<JsonObject> {
    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method: options.method,
        headers: {
          accept: "application/json",
          ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
          ...(this.#apiKey !== undefined ? { authorization: `Bearer ${this.#apiKey}` } : {})
        },
        ...(options.body !== undefined ? { body: JSON.stringify(maskServerPostBody(path, options.body, this.#apiKey !== undefined ? [this.#apiKey] : [])) } : {}),
        signal: options.signal
      });
    } catch (error) {
      if (isAbortError(error)) {
        throw error;
      }
      throw new RemoteManagedTransportError(error);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new RemoteManagedHttpError(response.status);
    }
    const parsed = await readRemoteManagedJson(response, options.signal);
    if (!isJsonObject(parsed)) {
      throw new RemoteManagedMalformedError("the server returned a non-object response");
    }
    return parsed;
  }

  #managedResultIsCurrent(generation: number, abort: AbortController): boolean {
    return !this.#stopped && !abort.signal.aborted && generation === this.#managedGeneration;
  }

  #emitSystem(text: string): void {
    if (!this.#stopped) {
      this.#handlers?.onMessage(systemMessage(text));
    }
  }

  async #submit(text: string): Promise<void> {
    const input = text.trim();
    if (input.length === 0 || this.#stopped) {
      return;
    }
    this.#handlers?.onStatus({ busy: true, statusLabel: this.#conversationId === undefined ? "starting remote run" : "sending guidance" });
    if (this.#conversationId === undefined) {
      const pendingCreate = this.#postJson("/workspace/conversations", compactJsonObject({
        input,
        title: this.#title,
        mode: this.#mode,
        agentId: this.#agentId
      })).then((response) => {
        const conversationId = conversationIdFromCreateResponse(response);
        this.#conversationId = conversationId;
        return conversationId;
      });
      this.#pendingCreate = pendingCreate;
      try {
        const conversationId = await pendingCreate;
        if (!this.#cancelRequested) {
          this.#openStream(conversationId);
        }
      } finally {
        if (this.#pendingCreate === pendingCreate) {
          this.#pendingCreate = undefined;
        }
      }
      return;
    }

    const conversationId = this.#conversationId;
    if (conversationId === undefined) {
      return;
    }
    const idempotencyKey = workspaceInputIdempotencyKey(conversationId);
    if (this.#streamRecovering || this.#flushingQueuedInputs || this.#queuedInputs.some((item) => item.conversationId === conversationId)) {
      this.#queuedInputs.push({ conversationId, input, idempotencyKey });
      this.#handlers?.onStatus({ busy: true, statusLabel: "queued while reconnecting remote workspace" });
      // The reconnect budget may already be spent and the stream gone: start a recovering stream
      // again, so the queue (this input included) is flushed instead of waiting forever.
      if (!this.#streaming && !this.#flushingQueuedInputs) {
        this.#openStream(conversationId, this.#adapter.snapshot().lastDurableSeq, true);
        return;
      }
      // A live stream that is not recovering (a restart, reopen or switch back) will not flush on
      // its own once connected: send the queue now, in order, this input last.
      if (this.#streaming && !this.#streamRecovering && !this.#flushingQueuedInputs) {
        this.#handlers?.onStatus({ busy: true, statusLabel: "sending queued guidance" });
        try {
          await this.#flushQueuedInputs(conversationId);
        } catch (error) {
          if (!isWorkspaceTransportFailure(error)) throw error;
          this.#handlers?.onStatus({ busy: true, statusLabel: "reconnecting remote workspace" });
          if (this.#streaming) this.#abortStream();
          this.#openStream(conversationId, this.#adapter.snapshot().lastDurableSeq, true);
          return;
        }
        this.#handlers?.onStatus({ busy: true, statusLabel: "queued guidance sent" });
        this.#afterInputSent(conversationId);
      }
      return;
    }

    try {
      await this.#postJson(
        `/workspace/conversations/${segment(conversationId)}/messages`,
        { input },
        undefined,
        idempotencyKey
      );
    } catch (error) {
      if (!isWorkspaceTransportFailure(error)) throw error;
      this.#queuedInputs.push({ conversationId, input, idempotencyKey });
      this.#handlers?.onStatus({ busy: true, statusLabel: "reconnecting remote workspace" });
      if (this.#streaming) this.#abortStream();
      this.#openStream(conversationId, this.#adapter.snapshot().lastDurableSeq, true);
      return;
    }
    this.#afterInputSent(conversationId);
  }

  /** After guidance is accepted, read the turn it starts: open the stream, or reopen it once a settled one ends. */
  #afterInputSent(conversationId: string): void {
    if (this.#stopped || conversationId !== this.#conversationId) return;
    if (!this.#streaming) {
      this.#openStream(conversationId, this.#adapter.snapshot().lastDurableSeq);
    } else if (this.#streamSettled) {
      this.#restartAfterStream = true;
    }
  }

  async #interruptActive(): Promise<void> {
    this.#handlers?.onStatus({ busy: true, statusLabel: "stopping remote run" });
    let conversationId = this.#conversationId;
    if (conversationId === undefined && this.#pendingCreate !== undefined) {
      try {
        conversationId = await this.#pendingCreate;
      } catch {
        this.#handlers?.onStatus({ busy: false, statusLabel: "remote run failed to start" });
        return;
      }
    }
    if (conversationId === undefined) {
      this.#handlers?.onStatus({ busy: false, statusLabel: "no active remote run" });
      return;
    }

    const resumeAfterSeq = this.#adapter.snapshot().lastDurableSeq;
    try {
      const response = await this.#postJson(`/workspace/conversations/${segment(conversationId)}/cancel`, {});
      const status = workspaceConversationStatus(response);
      if (status === undefined || !isTerminalWorkspaceConversationStatus(status)) {
        throw new Error("Workspace cancel acknowledgement did not contain a terminal conversation status.");
      }
      this.#settleAcknowledgedInterrupt(status);
      return;
    } catch (error) {
      const reconciled = await this.#reconcileConversationStatus(conversationId);
      const streamed = this.#adapter.snapshot().terminalStatus;
      const terminal = reconciled !== undefined && isTerminalWorkspaceConversationStatus(reconciled)
        ? reconciled
        : streamed;
      if (terminal !== undefined && isTerminalWorkspaceConversationStatus(terminal)) {
        this.#settleAcknowledgedInterrupt(terminal);
        return;
      }

      const message = terminalSafeSingleLine(error instanceof Error ? error.message : String(error));
      this.#handlers?.onMessage(systemMessage(`remote workspace stop failed; run remains attached: ${message}`));
      this.#handlers?.onStatus({ busy: true, statusLabel: "cancel failed; run still active" });
      this.#restartAfterStream = true;
      if (!this.#streaming && !this.#stopped) {
        this.#restartAfterStream = false;
        this.#openStream(conversationId, resumeAfterSeq);
      }
    }
  }

  async #reconcileConversationStatus(conversationId: string): Promise<WorkspaceTuiConversationStatus | undefined> {
    try {
      return workspaceConversationStatus(await this.#getJson(`/workspace/conversations/${segment(conversationId)}`));
    } catch {
      return undefined;
    }
  }

  #settleAcknowledgedInterrupt(status: WorkspaceTuiConversationTerminalStatus): void {
    this.#abortStream();
    this.#handlers?.onStatus({
      busy: false,
      statusLabel: status === "canceled" ? "interrupted" : status
    });
  }

  #openStream(conversationId: string, afterSeq?: number, recovering = false): void {
    if (this.#streaming || this.#stopped) {
      return;
    }
    const abort = new AbortController();
    const generation = ++this.#streamGeneration;
    this.#streamAbort = abort;
    this.#streaming = true;
    this.#streamSettled = false;
    this.#streamRecovering = recovering;
    this.#adapter.resetLiveDeltas();
    void this.#readStream(conversationId, abort, generation, afterSeq).catch((error: unknown) => {
      if (!abort.signal.aborted && generation === this.#streamGeneration) {
        this.#emitError(error);
      }
    }).finally(() => {
      if (this.#streamAbort === abort && generation === this.#streamGeneration) {
        this.#streamAbort = undefined;
        this.#streaming = false;
        this.#streamRecovering = false;
        if (this.#restartAfterStream && conversationId === this.#conversationId && !this.#stopped) {
          this.#restartAfterStream = false;
          this.#openStream(conversationId, this.#adapter.snapshot().lastDurableSeq);
        }
      }
    });
  }

  async #readStream(
    conversationId: string,
    abort: AbortController,
    generation: number,
    afterSeq: number | undefined
  ): Promise<void> {
    let reconnects = 0;
    let cursor = afterSeq;
    while (!abort.signal.aborted) {
      try {
        const settled = await this.#readStreamConnection(conversationId, abort, generation, cursor);
        if (settled) return;
        throw new WorkspaceStreamDisconnectedError();
      } catch (error) {
        if (abort.signal.aborted) return;
        if (error instanceof WorkspaceStreamReattachRequiredError) {
          throw error;
        }
        if (reconnects >= WORKSPACE_STREAM_MAX_RECONNECTS || !isWorkspaceTransportFailure(error)) {
          throw error;
        }
        reconnects += 1;
        const delayMs = Math.min(
          WORKSPACE_STREAM_MAX_BACKOFF_MS,
          WORKSPACE_STREAM_INITIAL_BACKOFF_MS * (2 ** (reconnects - 1))
        );
        this.#streamRecovering = true;
        this.#handlers?.onStatus({
          busy: true,
          statusLabel: `reconnecting remote workspace (${reconnects}/${WORKSPACE_STREAM_MAX_RECONNECTS})`
        });
        await waitForWorkspaceStreamRetry(delayMs, abort.signal);
        if (abort.signal.aborted) return;
        cursor = this.#adapter.snapshot().lastDurableSeq;
      }
    }
  }

  async #readStreamConnection(
    conversationId: string,
    abort: AbortController,
    generation: number,
    afterSeq: number | undefined
  ): Promise<boolean> {
    const headers = this.#headers("text/event-stream");
    if (afterSeq !== undefined && afterSeq > 0) {
      headers["last-event-id"] = String(afterSeq);
    }
    const response = await this.#fetch(`${this.#baseUrl}/workspace/conversations/${segment(conversationId)}/events`, {
      method: "GET",
      headers,
      signal: abort.signal
    });
    if (!response.ok || response.body === null) {
      if (response.status === 404 || response.status === 410) {
        await response.body?.cancel().catch(() => undefined);
        throw new WorkspaceStreamReattachRequiredError(response.status);
      }
      throw new Error(`Workspace event stream failed with ${response.status}: ${terminalSafeSingleLine(await response.text())}`);
    }

    // Flush on every open that has input waiting, not only a recovering one: a restart, reopen or
    // switch back can connect while earlier input is still queued for this conversation.
    const recovering = this.#streamRecovering;
    if (recovering || this.#queuedInputs.some((item) => item.conversationId === conversationId)) {
      try {
        await this.#flushQueuedInputs(conversationId);
      } catch (error) {
        await response.body.cancel().catch(() => undefined);
        throw error;
      }
      this.#streamRecovering = false;
      this.#handlers?.onStatus(recovering ? { statusLabel: "remote workspace reconnected" } : { busy: true, statusLabel: "queued guidance sent" });
    }

    const sse = new SseDecoder();
    const decoder = new TextDecoder();
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        const chunk = done ? decoder.decode() : decoder.decode(value, { stream: true });
        if (chunk.length > 0) {
          this.#consumeSseEvents(sse.push(chunk), conversationId, generation);
          if (this.#streamSettled) return true;
        }
        if (done) {
          return false;
        }
      }
    } finally {
      if (abort.signal.aborted || this.#streamSettled) {
        await reader.cancel().catch(() => undefined);
      }
    }
  }

  async #flushQueuedInputs(conversationId: string): Promise<void> {
    if (this.#flushingQueuedInputs) return;
    this.#flushingQueuedInputs = true;
    try {
      for (;;) {
        const index = this.#queuedInputs.findIndex((item) => item.conversationId === conversationId);
        if (index < 0 || this.#stopped) return;
        const pending = this.#queuedInputs.splice(index, 1)[0]!;
        try {
          await this.#postJson(
            `/workspace/conversations/${segment(conversationId)}/messages`,
            { input: pending.input },
            undefined,
            pending.idempotencyKey
          );
        } catch (error) {
          this.#queuedInputs.splice(index, 0, pending);
          throw error;
        }
      }
    } finally {
      this.#flushingQueuedInputs = false;
    }
  }

  #consumeSseEvents(
    events: readonly { readonly data: string }[],
    conversationId: string,
    generation: number
  ): void {
    const handlers = this.#handlers;
    if (
      handlers === undefined ||
      generation !== this.#streamGeneration ||
      conversationId !== this.#conversationId
    ) {
      return;
    }
    for (const event of events) {
      const parsed = parseWorkspaceTuiEvent(event.data);
      if (parsed === undefined || parsed.conversationId !== conversationId) {
        continue;
      }
      if (parsed.type === "done") {
        this.#streamSettled = true;
      }
      for (const tuiEvent of this.#adapter.apply(parsed)) {
        emitWorkspaceTuiEventToHandlers(tuiEvent, handlers);
      }
    }
  }

  async #postJson(path: string, body: JsonObject, signal?: AbortSignal, idempotencyKey?: string): Promise<JsonObject> {
    const response = await this.#fetch(`${this.#baseUrl}${path}`, {
      method: "POST",
      headers: {
        ...this.#headers("application/json"),
        ...(idempotencyKey !== undefined ? { "idempotency-key": idempotencyKey } : {})
      },
      body: JSON.stringify(maskServerPostBody(path, body, this.#apiKey !== undefined ? [this.#apiKey] : [])),
      ...(signal !== undefined ? { signal } : {})
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`Workspace ${path} failed with ${response.status}: ${terminalSafeSingleLine(text)}`);
    }
    const parsed = text.length > 0 ? JSON.parse(text) as unknown : {};
    if (!isJsonObject(parsed)) {
      throw new Error(`Workspace ${path} returned a non-object response.`);
    }
    return parsed;
  }

  async #getJson(path: string): Promise<JsonObject> {
    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method: "GET",
        headers: {
          accept: "application/json",
          ...(this.#apiKey !== undefined ? { authorization: `Bearer ${this.#apiKey}` } : {})
        }
      });
    } catch (error) {
      if (isAbortError(error)) throw error;
      throw new WorkspaceConnectionError(workspaceTransportFailureKind(error), "remote workspace request could not be sent");
    }
    const text = await response.text();
    if (!response.ok) {
      throw new WorkspaceConnectionError(workspaceHttpFailureKind(response.status), "remote workspace request was rejected", response.status);
    }
    let parsed: unknown;
    try {
      parsed = text.length > 0 ? JSON.parse(text) as unknown : {};
    } catch {
      throw new WorkspaceConnectionError("version_mismatch", "remote server returned a non-JSON response");
    }
    if (!isJsonObject(parsed)) {
      throw new WorkspaceConnectionError("version_mismatch", "remote server returned an unexpected response");
    }
    return parsed;
  }

  #abortStream(): void {
    this.#streamGeneration += 1;
    this.#restartAfterStream = false;
    this.#streamRecovering = false;
    this.#streamAbort?.abort();
    this.#streamAbort = undefined;
    this.#streaming = false;
    this.#streamSettled = false;
  }

  #headers(acceptOrContentType: "application/json" | "text/event-stream"): Record<string, string> {
    return {
      ...(acceptOrContentType === "application/json" ? { "content-type": "application/json" } : { accept: "text/event-stream" }),
      ...(this.#apiKey !== undefined ? { authorization: `Bearer ${this.#apiKey}` } : {})
    };
  }

  #emitError(error: unknown): void {
    const message = terminalSafeSingleLine(error instanceof Error ? error.message : String(error));
    const handlers = this.#handlers;
    if (handlers === undefined || this.#stopped) {
      return;
    }
    handlers.onMessage(systemMessage(`remote workspace error: ${message}`));
    handlers.onStatus({ busy: false, statusLabel: "error" });
  }
}

const REMOTE_CONNECTORS_SCHEMA = "omega-os-connectors/v1";
const REMOTE_CONNECTOR_OAUTH_SCHEMA = "omega-os-connector-oauth/v1";
const REMOTE_CONNECTOR_API_KEY_SCHEMA = "omega-os-connector-api-key/v1";
const REMOTE_CHANNELS_SCHEMA = "os-channels/v1";
const REMOTE_INVENTORY_MAX_ROWS = 50;
const REMOTE_INVENTORY_MAX_TOOLS = 100;
const REMOTE_INVENTORY_MAX_ID_CHARS = 256;
const REMOTE_INVENTORY_MAX_FIELD_CHARS = 180;
const REMOTE_MANAGED_MAX_AUTHORIZE_URL_CHARS = 2_048;
const REMOTE_MANAGED_MAX_ARGUMENTS = 12;
const REMOTE_MANAGED_MAX_INPUT_CHARS = 4_096;
const REMOTE_MANAGED_MAX_RESPONSE_BYTES = 1_048_576;

interface RemoteManagedRequestOptions {
  readonly method: "GET" | "POST" | "DELETE";
  readonly body?: JsonObject;
  readonly signal: AbortSignal;
}

type RemoteConnectorAuthCommand =
  | {
      readonly kind: "connectorAuth";
      readonly auth: "oauth";
      readonly action: "status" | "start" | "remount" | "disconnect";
      readonly connectorId: string;
      readonly agentId: string;
    }
  | {
      readonly kind: "connectorAuth";
      readonly auth: "api-key";
      readonly action: "status" | "remount" | "disconnect";
      readonly connectorId: string;
      readonly agentId: string;
    };

type RemoteManagedCommand =
  | { readonly kind: "cost"; readonly json: boolean }
  | { readonly kind: "connectors" }
  | { readonly kind: "connector"; readonly id: string }
  | { readonly kind: "connectorTools"; readonly id: string }
  | RemoteConnectorAuthCommand
  | { readonly kind: "webhookChannels" }
  | { readonly kind: "webhookEvents"; readonly channelId: string }
  | { readonly kind: "webhookEvent"; readonly channelId: string; readonly eventId: string }
  | { readonly kind: "webhookSubscriptions"; readonly channelId: string }
  | { readonly kind: "webhookSubscription"; readonly channelId: string; readonly subscriptionId: string }
  | { readonly kind: "webhookDeliveries"; readonly channelId: string; readonly eventId: string }
  | { readonly kind: "webhookSchemas"; readonly channelId: string }
  | { readonly kind: "webhookReplays"; readonly channelId: string }
  | { readonly kind: "webhookTest"; readonly channelId: string; readonly subscriptionId: string }
  | {
      readonly kind: "webhookEmit";
      readonly channelId: string;
      readonly eventId: string;
      readonly subscriptionId?: string;
    }
  | {
      readonly kind: "webhookRedrive";
      readonly channelId: string;
      readonly eventId: string;
      readonly deliveryId: string;
    }
  | { readonly kind: "webhookDisable"; readonly channelId: string; readonly subscriptionId: string };

type RemoteManagedCommandResolution = RemoteManagedCommand
  | { readonly kind: "usage"; readonly message: string }
  | { readonly kind: "credentialNotice"; readonly message: string }
  | { readonly kind: "unsupported" };

interface RemoteConnectorView {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly status?: string;
  readonly origin?: string;
  readonly auth?: string;
  readonly toolCount?: number;
  readonly agents: readonly string[];
}

interface RemoteConnectorToolView {
  readonly name: string;
  readonly description?: string;
  readonly risk?: string;
}

interface RemoteWebhookChannelView {
  readonly channelId: string;
  readonly scope: string;
  readonly events?: number;
  readonly subscriptionsTotal?: number;
  readonly subscriptionsActive?: number;
  readonly deliveriesPending?: number;
  readonly deliveriesDelivered?: number;
  readonly deliveriesDeadLetter?: number;
  readonly lastActivity?: string;
}

interface RemoteConnectorAuthBindingView {
  readonly bindingId?: string;
  readonly agentId: string;
  readonly mountStatus: string;
  readonly refreshStatus?: string;
  readonly refreshable?: boolean;
  readonly generation?: number;
  readonly expiresAt?: string;
  readonly connectedAt?: string;
  readonly updatedAt?: string;
  readonly boundTools: readonly string[];
}

class RemoteManagedHttpError extends Error {
  constructor(readonly status: number) {
    super(`remote managed request HTTP ${status}`);
  }
}

class RemoteManagedTransportError extends Error {
  constructor(_cause: unknown) {
    super("remote managed request transport failed");
  }
}

class RemoteManagedMalformedError extends Error {}

async function readRemoteManagedJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const advertisedLength = response.headers.get("content-length");
  if (
    advertisedLength !== null &&
    /^[0-9]+$/u.test(advertisedLength) &&
    Number(advertisedLength) > REMOTE_MANAGED_MAX_RESPONSE_BYTES
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw new RemoteManagedMalformedError("the server response exceeded the managed 1 MiB limit");
  }
  if (response.body === null) {
    throw new RemoteManagedMalformedError("the server returned an empty response");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  const cancelRead = (): void => { void reader.cancel().catch(() => undefined); };
  if (signal.aborted) {
    cancelRead();
    throw remoteManagedAbortError();
  }
  signal.addEventListener("abort", cancelRead, { once: true });
  try {
    while (true) {
      const chunk = await reader.read();
      if (signal.aborted) throw remoteManagedAbortError();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > REMOTE_MANAGED_MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new RemoteManagedMalformedError("the server response exceeded the managed 1 MiB limit");
      }
      try {
        text += decoder.decode(chunk.value, { stream: true });
      } catch {
        throw new RemoteManagedMalformedError("the server returned invalid UTF-8");
      }
    }
    try {
      text += decoder.decode();
    } catch {
      throw new RemoteManagedMalformedError("the server returned invalid UTF-8");
    }
  } finally {
    signal.removeEventListener("abort", cancelRead);
    reader.releaseLock();
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new RemoteManagedMalformedError("the server returned malformed JSON");
  }
}

function parseRemoteManagedCommand(line: string): RemoteManagedCommandResolution {
  const trimmed = line.trim();
  const token = trimmed.split(/\s+/, 1)[0]?.toLowerCase();
  if (token === "/connectors" && /^api-key\s+(?:connect|rotate)(?:\s|$)/iu.test(trimmed.slice(token.length).trimStart())) {
    return {
      kind: "credentialNotice",
      message: "API-key credentials are not accepted in the TUI. Use the scriptable omega os connectors api-key connect/rotate command with --credential-env <ENV>. No request was sent."
    };
  }
  if (trimmed.length > REMOTE_MANAGED_MAX_INPUT_CHARS) {
    return { kind: "usage", message: "managed command input is too long; no request was sent" };
  }
  if (token === "/cost" || token === "/tokens") {
    const args = trimmed.slice(token.length).trim().split(/\s+/u).filter((arg) => arg.length > 0);
    if (args.some((arg) => arg !== "--json")) {
      return { kind: "usage", message: `usage: ${token} [--json]` };
    }
    return { kind: "cost", json: args.includes("--json") };
  }
  if (token === "/webhooks") {
    return parseRemoteWebhookCommand(trimmed.slice(token.length).trim());
  }
  if (token !== "/connectors") {
    return { kind: "unsupported" };
  }

  const tail = trimmed.slice(token.length).trim();
  if (tail.length === 0) {
    return { kind: "connectors" };
  }
  const adminMode = tail.split(/\s+/, 1)[0]?.toLowerCase();
  if (adminMode === "oauth" || adminMode === "api-key") {
    return parseRemoteConnectorAuthCommand(tail);
  }
  const match = /^(show|tools)(?:\s+([\s\S]+))?$/i.exec(tail);
  if (match === null) {
    return {
      kind: "usage",
      message: remoteConnectorsUsage()
    };
  }
  const id = match[2]?.trim();
  if (id === undefined || id.length === 0) {
    return { kind: "usage", message: `usage: /connectors ${match[1]!.toLowerCase()} <id>` };
  }
  if (boundedManagedId(id, true) === undefined) {
    return {
      kind: "usage",
      message: `connector id is invalid or too long (maximum ${REMOTE_INVENTORY_MAX_ID_CHARS} characters)`
    };
  }
  return match[1]!.toLowerCase() === "show"
    ? { kind: "connector", id }
    : { kind: "connectorTools", id };
}

function parseRemoteConnectorAuthCommand(tail: string): RemoteManagedCommandResolution {
  const args = boundedManagedArgs(tail);
  if (args === undefined || args.length < 3) {
    return { kind: "usage", message: remoteConnectorsUsage() };
  }
  const [rawAuth, rawAction, rawConnectorId] = args;
  const auth = rawAuth?.toLowerCase();
  const action = rawAction?.toLowerCase();
  if (auth !== "oauth" && auth !== "api-key") {
    return { kind: "usage", message: remoteConnectorsUsage() };
  }
  if (auth === "api-key" && (action === "connect" || action === "rotate")) {
    return {
      kind: "credentialNotice",
      message: "API-key credentials are not accepted in the TUI. Use the scriptable omega os connectors api-key connect/rotate command with --credential-env <ENV>. No request was sent."
    };
  }
  const validAction = auth === "oauth"
    ? action === "status" || action === "start" || action === "remount" || action === "disconnect"
    : action === "status" || action === "remount" || action === "disconnect";
  const connectorId = rawConnectorId === undefined ? undefined : boundedManagedId(rawConnectorId);
  if (!validAction || connectorId === undefined) {
    return { kind: "usage", message: remoteConnectorsUsage() };
  }
  const options = parseManagedAgentOptions(args.slice(3), action === "disconnect");
  if (!options.ok) return { kind: "usage", message: options.message };
  if (action === "disconnect" && !options.confirmed) {
    return { kind: "usage", message: "connector disconnect requires --confirm; no request was sent" };
  }
  if (
    auth === "oauth" &&
    (action === "status" || action === "start" || action === "remount" || action === "disconnect")
  ) {
    return { kind: "connectorAuth", auth, action, connectorId, agentId: options.agentId };
  }
  if (action === "status" || action === "remount" || action === "disconnect") {
    return { kind: "connectorAuth", auth, action, connectorId, agentId: options.agentId };
  }
  return { kind: "usage", message: remoteConnectorsUsage() };
}

function parseRemoteWebhookCommand(tail: string): RemoteManagedCommandResolution {
  if (tail.length === 0) return { kind: "webhookChannels" };
  const args = boundedManagedArgs(tail);
  if (args === undefined || args.length === 0) {
    return { kind: "usage", message: remoteWebhooksUsage() };
  }
  const action = args[0]!.toLowerCase();
  const ids = (count: number): readonly string[] | undefined => {
    if (args.length !== count + 1) return undefined;
    const values = args.slice(1).map((value) => boundedManagedId(value));
    return values.every((value): value is string => value !== undefined) ? values : undefined;
  };
  if (action === "events" || action === "subscriptions" || action === "schemas" || action === "replays") {
    const values = ids(1);
    if (values === undefined) return { kind: "usage", message: remoteWebhooksUsage() };
    const channelId = values[0]!;
    if (action === "events") return { kind: "webhookEvents", channelId };
    if (action === "subscriptions") return { kind: "webhookSubscriptions", channelId };
    if (action === "schemas") return { kind: "webhookSchemas", channelId };
    return { kind: "webhookReplays", channelId };
  }
  if (action === "event" || action === "subscription" || action === "deliveries" || action === "test") {
    const values = ids(2);
    if (values === undefined) return { kind: "usage", message: remoteWebhooksUsage() };
    const [channelId, id] = values as readonly [string, string];
    if (action === "event") return { kind: "webhookEvent", channelId, eventId: id };
    if (action === "subscription") return { kind: "webhookSubscription", channelId, subscriptionId: id };
    if (action === "deliveries") return { kind: "webhookDeliveries", channelId, eventId: id };
    return { kind: "webhookTest", channelId, subscriptionId: id };
  }
  if (action === "emit") return parseRemoteWebhookEmit(args);
  if (action === "redrive") return parseRemoteWebhookRedrive(args);
  if (action === "disable") return parseRemoteWebhookDisable(args);
  return { kind: "usage", message: remoteWebhooksUsage() };
}

function parseRemoteWebhookEmit(args: readonly string[]): RemoteManagedCommandResolution {
  const channelId = args[1] === undefined ? undefined : boundedManagedId(args[1]);
  const eventId = args[2] === undefined ? undefined : boundedManagedId(args[2]);
  if (channelId === undefined || eventId === undefined) return { kind: "usage", message: remoteWebhooksUsage() };
  let subscriptionId: string | undefined;
  let confirmed = false;
  for (let index = 3; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "--confirm" && !confirmed) {
      confirmed = true;
      continue;
    }
    if (flag === "--subscription" && subscriptionId === undefined) {
      const value = args[index + 1];
      subscriptionId = value === undefined ? undefined : boundedManagedId(value);
      if (subscriptionId === undefined) return { kind: "usage", message: remoteWebhooksUsage() };
      index += 1;
      continue;
    }
    return { kind: "usage", message: remoteWebhooksUsage() };
  }
  if (!confirmed) return { kind: "usage", message: "webhook emit requires --confirm; no request was sent" };
  return { kind: "webhookEmit", channelId, eventId, ...(subscriptionId !== undefined ? { subscriptionId } : {}) };
}

function parseRemoteWebhookRedrive(args: readonly string[]): RemoteManagedCommandResolution {
  if (args.length !== 5 || args[4] !== "--confirm") return {
    kind: "usage",
    message: args.length === 4 ? "webhook redrive requires --confirm; no request was sent" : remoteWebhooksUsage()
  };
  const [channelId, eventId, deliveryId] = args.slice(1, 4).map((value) => boundedManagedId(value));
  return channelId !== undefined && eventId !== undefined && deliveryId !== undefined
    ? { kind: "webhookRedrive", channelId, eventId, deliveryId }
    : { kind: "usage", message: remoteWebhooksUsage() };
}

function parseRemoteWebhookDisable(args: readonly string[]): RemoteManagedCommandResolution {
  if (args.length !== 4 || args[3] !== "--confirm") return {
    kind: "usage",
    message: args.length === 3 ? "webhook disable requires --confirm; no request was sent" : remoteWebhooksUsage()
  };
  const channelId = args[1] === undefined ? undefined : boundedManagedId(args[1]);
  const subscriptionId = args[2] === undefined ? undefined : boundedManagedId(args[2]);
  return channelId !== undefined && subscriptionId !== undefined
    ? { kind: "webhookDisable", channelId, subscriptionId }
    : { kind: "usage", message: remoteWebhooksUsage() };
}

function parseManagedAgentOptions(
  args: readonly string[],
  allowConfirm: boolean
): { readonly ok: true; readonly agentId: string; readonly confirmed: boolean } | { readonly ok: false; readonly message: string } {
  let agentId: string | undefined;
  let confirmed = false;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "--agent" && agentId === undefined) {
      const value = args[index + 1];
      agentId = value === undefined ? undefined : boundedManagedId(value);
      if (agentId === undefined) return { ok: false, message: remoteConnectorsUsage() };
      index += 1;
      continue;
    }
    if (flag === "--confirm" && allowConfirm && !confirmed) {
      confirmed = true;
      continue;
    }
    return { ok: false, message: remoteConnectorsUsage() };
  }
  return agentId === undefined
    ? { ok: false, message: remoteConnectorsUsage() }
    : { ok: true, agentId, confirmed };
}

function boundedManagedArgs(value: string): readonly string[] | undefined {
  const args = value.split(/\s+/u);
  if (args.length > REMOTE_MANAGED_MAX_ARGUMENTS) return undefined;
  return args.every((arg) => boundedManagedId(arg) !== undefined) ? args : undefined;
}

function boundedManagedId(value: string, allowSpaces = false): string | undefined {
  if (value.length === 0 || value.length > REMOTE_INVENTORY_MAX_ID_CHARS) return undefined;
  if ((!allowSpaces && /\s/u.test(value)) || terminalSafeSingleLine(value) !== value) return undefined;
  return value;
}

function remoteConnectorsUsage(): string {
  return "usage: /connectors [show|tools <id>] | /connectors oauth <status|start|remount|disconnect> <connector> --agent <agent> [--confirm] | /connectors api-key <status|remount|disconnect> <connector> --agent <agent> [--confirm]";
}

function remoteWebhooksUsage(): string {
  return "usage: /webhooks | /webhooks events <channel> | event <channel> <event> | subscriptions <channel> | subscription <channel> <id> | deliveries <channel> <event> | schemas <channel> | replays <channel> | test <channel> <subscription> | emit <channel> <event> [--subscription <id>] --confirm | redrive <channel> <event> <delivery> --confirm | disable <channel> <subscription> --confirm";
}

function formatRemoteManagedError(
  error: unknown,
  command: RemoteManagedCommand,
  origin: string
): string {
  const heading = remoteManagedHeading(origin);
  const target = remoteManagedTarget(command);
  if (error instanceof RemoteManagedHttpError) {
    switch (error.status) {
      case 401:
        return `${heading}\nunauthorized (401): the remote bearer key is missing or invalid.`;
      case 403:
        return `${heading}\nforbidden (403): the remote identity does not have managed operator access.`;
      case 404:
        return `${heading}\nnot found (404): ${target} was not found on this remote.`;
      case 409:
        return `${heading}\nconflict (409): ${target} could not be changed in its current state.`;
      case 503:
        return `${heading}\nunavailable (503): ${target} is not wired on this remote.`;
      default:
        return `${heading}\nrequest failed (HTTP ${error.status}): ${target} could not be completed.`;
    }
  }
  if (error instanceof RemoteManagedTransportError) {
    return `${heading}\nunreachable: ${target} could not be completed on the remote.`;
  }
  if (error instanceof RemoteManagedMalformedError) {
    return `${heading}\nmalformed response: ${error.message}.`;
  }
  return `${heading}\nrequest failed: ${target} could not be completed.`;
}

function remoteManagedTarget(command: RemoteManagedCommand): string {
  if (command.kind === "cost") return "remote session cost";
  if (command.kind === "connectors") return "connector inventory";
  if (command.kind === "connector" || command.kind === "connectorTools") {
    return `connector "${safeField(command.id, REMOTE_INVENTORY_MAX_ID_CHARS)}"`;
  }
  if (command.kind === "connectorAuth") {
    return `${command.auth} connector "${safeField(command.connectorId, REMOTE_INVENTORY_MAX_ID_CHARS)}"`;
  }
  if (command.kind === "webhookChannels") return "webhook channel inventory";
  return `webhook channel "${safeField(command.channelId, REMOTE_INVENTORY_MAX_ID_CHARS)}"`;
}

function remoteManagedAbortError(): Error {
  const error = new Error("remote managed request aborted");
  error.name = "AbortError";
  return error;
}

function formatRemoteConnectors(response: JsonObject, origin: string): string {
  requireManagedSchema(response, REMOTE_CONNECTORS_SCHEMA, "connector inventory");
  if (!Array.isArray(response.connectors)) {
    throw new RemoteManagedMalformedError("connector inventory did not include a connectors array");
  }
  const total = response.connectors.length;
  const shown = response.connectors
    .slice(0, REMOTE_INVENTORY_MAX_ROWS)
    .map((value) => parseRemoteConnector(value, "connector inventory row"));
  const lines = [
    remoteManagedHeading(origin),
    `connectors: ${total}${total > shown.length ? ` (showing first ${shown.length})` : ""}`
  ];
  if (shown.length === 0) {
    lines.push("(no managed connectors returned)");
  }
  for (const connector of shown) {
    const fields = [
      connector.id,
      connector.name,
      connector.status,
      connector.origin,
      connector.toolCount !== undefined ? `${connector.toolCount} tool${connector.toolCount === 1 ? "" : "s"}` : undefined,
      connector.agents.length > 0 ? `agents: ${boundedList(connector.agents, 5)}` : undefined
    ].filter((value): value is string => value !== undefined && value.length > 0);
    lines.push(`- ${fields.join(" | ")}`);
  }
  return lines.join("\n");
}

function formatRemoteConnector(response: JsonObject, requestedId: string, origin: string): string {
  requireManagedSchema(response, REMOTE_CONNECTORS_SCHEMA, "connector detail");
  const value = isJsonObject(response.connector) ? response.connector : response;
  const connector = parseRemoteConnector(value, "connector detail");
  const lines = [
    remoteManagedHeading(origin),
    `connector: ${connector.id}`,
    `name: ${connector.name}`,
    `status: ${connector.status ?? "unknown"}`,
    `source: ${connector.origin ?? "unknown"}`,
    `auth: ${connector.auth ?? "unknown"}`,
    `tools: ${connector.toolCount ?? "unknown"}`,
    `agents: ${connector.agents.length > 0 ? boundedList(connector.agents, 10) : "none"}`
  ];
  if (connector.description !== undefined) {
    lines.push(`description: ${connector.description}`);
  }
  if (connector.id !== safeField(requestedId, REMOTE_INVENTORY_MAX_ID_CHARS)) {
    lines.push(`requested id: ${safeField(requestedId, REMOTE_INVENTORY_MAX_ID_CHARS)}`);
  }
  return lines.join("\n");
}

function formatRemoteConnectorTools(response: JsonObject, id: string, origin: string): string {
  requireManagedSchema(response, REMOTE_CONNECTORS_SCHEMA, "connector tools");
  if (!Array.isArray(response.tools)) {
    throw new RemoteManagedMalformedError("connector tools did not include a tools array");
  }
  const total = response.tools.length;
  const shown = response.tools
    .slice(0, REMOTE_INVENTORY_MAX_TOOLS)
    .map((value) => parseRemoteConnectorTool(value));
  const lines = [
    remoteManagedHeading(origin),
    `connector: ${safeField(id, REMOTE_INVENTORY_MAX_ID_CHARS)}`,
    `tools: ${total}${total > shown.length ? ` (showing first ${shown.length})` : ""}`
  ];
  if (shown.length === 0) {
    lines.push("(no tools returned)");
  }
  for (const tool of shown) {
    const fields = [tool.name, tool.risk !== undefined ? `risk: ${tool.risk}` : undefined, tool.description]
      .filter((value): value is string => value !== undefined && value.length > 0);
    lines.push(`- ${fields.join(" | ")}`);
  }
  return lines.join("\n");
}

function formatRemoteWebhookChannels(response: JsonObject, origin: string): string {
  requireManagedSchema(response, REMOTE_CHANNELS_SCHEMA, "webhook channel inventory");
  if (!Array.isArray(response.channels)) {
    throw new RemoteManagedMalformedError("webhook inventory did not include a channels array");
  }
  const channelCount = response.channels.length;
  const shown = response.channels
    .slice(0, REMOTE_INVENTORY_MAX_ROWS)
    .map((value) => parseRemoteWebhookChannel(value));
  const declaredTotal = nonNegativeInteger(response.total);
  const total = declaredTotal ?? channelCount;
  const lines = [
    remoteManagedHeading(origin),
    `webhook channels: ${total}${channelCount > shown.length ? ` (showing first ${shown.length})` : ""}`
  ];
  if (shown.length === 0) {
    lines.push("(no managed webhook channels returned)");
  }
  for (const channel of shown) {
    const subscriptions = channel.subscriptionsTotal !== undefined
      ? `endpoints: ${channel.subscriptionsActive ?? 0}/${channel.subscriptionsTotal} active`
      : undefined;
    const deliveries = channel.deliveriesPending !== undefined || channel.deliveriesDelivered !== undefined || channel.deliveriesDeadLetter !== undefined
      ? `deliveries: ${channel.deliveriesPending ?? 0} pending, ${channel.deliveriesDelivered ?? 0} delivered, ${channel.deliveriesDeadLetter ?? 0} dead-letter`
      : undefined;
    const fields = [
      channel.channelId,
      channel.scope,
      channel.events !== undefined ? `${channel.events} event${channel.events === 1 ? "" : "s"}` : undefined,
      subscriptions,
      deliveries,
      channel.lastActivity !== undefined ? `last: ${channel.lastActivity}` : undefined
    ].filter((value): value is string => value !== undefined && value.length > 0);
    lines.push(`- ${fields.join(" | ")}`);
  }
  return lines.join("\n");
}

function formatRemoteConnectorAuthStatus(
  response: JsonObject,
  command: RemoteConnectorAuthCommand,
  origin: string
): string {
  requireManagedSchema(response, connectorAuthSchema(command.auth), `${command.auth} connector status`);
  if (!Array.isArray(response.bindings)) {
    throw new RemoteManagedMalformedError(`${command.auth} connector status did not include a bindings array`);
  }
  if (command.auth === "oauth" && typeof response.configured !== "boolean") {
    throw new RemoteManagedMalformedError("oauth connector status did not include configured state");
  }
  const matching = response.bindings.filter((value) => isJsonObject(value) && value.agentId === command.agentId);
  const shown = matching
    .slice(0, REMOTE_INVENTORY_MAX_ROWS)
    .map((value) => parseRemoteConnectorAuthBinding(value, command.auth));
  const lines = [
    remoteManagedHeading(origin),
    `${command.auth} connector status`,
    `connector: ${safeField(command.connectorId, REMOTE_INVENTORY_MAX_ID_CHARS)}`,
    `agent: ${safeField(command.agentId, REMOTE_INVENTORY_MAX_ID_CHARS)}`,
    ...(command.auth === "oauth" ? [`configured: ${response.configured === true ? "yes" : "no"}`] : []),
    `bindings: ${matching.length}${matching.length > shown.length ? ` (showing first ${shown.length})` : ""}`
  ];
  if (shown.length === 0) lines.push("(no binding returned for this agent)");
  for (const binding of shown) {
    const fields = [
      binding.bindingId ?? "binding",
      `mount: ${binding.mountStatus}`,
      binding.refreshStatus !== undefined ? `refresh: ${binding.refreshStatus}` : undefined,
      binding.refreshable !== undefined ? `refreshable: ${binding.refreshable ? "yes" : "no"}` : undefined,
      binding.generation !== undefined ? `generation: ${binding.generation}` : undefined,
      binding.boundTools.length > 0 ? `tools: ${boundedList(binding.boundTools, 10)}` : "tools: none",
      binding.expiresAt !== undefined ? `expires: ${binding.expiresAt}` : undefined,
      binding.connectedAt !== undefined ? `connected: ${binding.connectedAt}` : undefined,
      binding.updatedAt !== undefined ? `updated: ${binding.updatedAt}` : undefined
    ].filter((value): value is string => value !== undefined);
    lines.push(`- ${fields.join(" | ")}`);
  }
  return lines.join("\n");
}

function formatRemoteConnectorAuthMutation(
  response: JsonObject,
  command: RemoteConnectorAuthCommand,
  origin: string
): string {
  requireManagedSchema(response, connectorAuthSchema(command.auth), `${command.auth} connector ${command.action}`);
  const lines = [
    remoteManagedHeading(origin),
    `${command.auth} connector ${command.action}`,
    `connector: ${safeField(command.connectorId, REMOTE_INVENTORY_MAX_ID_CHARS)}`,
    `agent: ${safeField(command.agentId, REMOTE_INVENTORY_MAX_ID_CHARS)}`
  ];
  if (command.action === "start") {
    if (typeof response.authorizeUrl !== "string" || response.authorizeUrl.length === 0) {
      throw new RemoteManagedMalformedError("oauth start did not include an authorize URL");
    }
    lines.push(`authorize URL: ${safeField(response.authorizeUrl, REMOTE_MANAGED_MAX_AUTHORIZE_URL_CHARS)}`);
    return lines.join("\n");
  }
  if (command.action === "remount") {
    lines.push(`remounted: ${booleanResult(response.remounted)}`);
    if (response.connected !== undefined) lines.push(`connected: ${booleanResult(response.connected)}`);
    const binding = isJsonObject(response.binding) ? parseRemoteConnectorAuthBinding(response.binding, command.auth) : undefined;
    if (binding !== undefined) {
      lines.push(`mount: ${binding.mountStatus}`);
      lines.push(`tools: ${binding.boundTools.length > 0 ? boundedList(binding.boundTools, 10) : "none"}`);
    } else {
      const boundTools = remoteStringArray(response.boundTools, "connector remount boundTools");
      if (boundTools !== undefined) lines.push(`tools: ${boundTools.length > 0 ? boundedList(boundTools, 10) : "none"}`);
    }
    return lines.join("\n");
  }
  lines.push(`disconnected: ${booleanResult(response.disconnected)}`);
  if (response.detached !== undefined) lines.push(`detached: ${booleanResult(response.detached)}`);
  return lines.join("\n");
}

function parseRemoteConnectorAuthBinding(value: unknown, auth: "oauth" | "api-key"): RemoteConnectorAuthBindingView {
  if (!isJsonObject(value) || typeof value.agentId !== "string" || !isJsonObject(value.mount) || typeof value.mount.status !== "string") {
    throw new RemoteManagedMalformedError(`${auth} connector binding is malformed`);
  }
  if (auth === "oauth" && (!isJsonObject(value.refresh) || typeof value.refresh.status !== "string")) {
    throw new RemoteManagedMalformedError("oauth connector binding refresh state is malformed");
  }
  const boundTools = remoteStringArray(value.mount.boundTools, `${auth} connector boundTools`) ?? [];
  return {
    ...(typeof value.bindingId === "string" ? { bindingId: safeField(value.bindingId) } : {}),
    agentId: safeField(value.agentId, REMOTE_INVENTORY_MAX_ID_CHARS),
    mountStatus: safeField(value.mount.status, 40),
    ...(isJsonObject(value.refresh) && typeof value.refresh.status === "string"
      ? { refreshStatus: safeField(value.refresh.status, 40) }
      : {}),
    ...(typeof value.refreshable === "boolean" ? { refreshable: value.refreshable } : {}),
    ...(nonNegativeInteger(value.generation) !== undefined ? { generation: nonNegativeInteger(value.generation)! } : {}),
    ...(typeof value.expiresAt === "string" ? { expiresAt: safeField(value.expiresAt) } : {}),
    ...(typeof value.connectedAt === "string" ? { connectedAt: safeField(value.connectedAt) } : {}),
    ...(typeof value.updatedAt === "string" ? { updatedAt: safeField(value.updatedAt) } : {}),
    boundTools
  };
}

function formatRemoteWebhookEvents(response: JsonObject, channelId: string, origin: string): string {
  requireManagedSchema(response, REMOTE_CHANNELS_SCHEMA, "webhook events");
  const items = managedArray(response.items, "webhook events did not include an items array");
  const shown = items.slice(0, REMOTE_INVENTORY_MAX_ROWS).map((value) => remoteWebhookEventSummary(value));
  const total = nonNegativeInteger(response.total) ?? items.length;
  const lines = managedRowsHeading(origin, channelId, "events", total, shown.length);
  if (shown.length === 0) lines.push("(no events returned)");
  for (const row of shown) lines.push(`- ${row}`);
  return lines.join("\n");
}

function formatRemoteWebhookEvent(response: JsonObject, channelId: string, origin: string): string {
  requireManagedSchema(response, REMOTE_CHANNELS_SCHEMA, "webhook event");
  if (!isJsonObject(response.event)) throw new RemoteManagedMalformedError("webhook event did not include an event object");
  return [
    remoteManagedHeading(origin),
    `channel: ${safeField(channelId, REMOTE_INVENTORY_MAX_ID_CHARS)}`,
    "event:",
    `- ${remoteWebhookEventSummary(response.event)}`
  ].join("\n");
}

function formatRemoteWebhookSubscriptions(response: JsonObject, channelId: string, origin: string): string {
  requireManagedSchema(response, REMOTE_CHANNELS_SCHEMA, "webhook subscriptions");
  const items = managedArray(response.subscriptions, "webhook subscriptions did not include a subscriptions array");
  const shown = items.slice(0, REMOTE_INVENTORY_MAX_ROWS).map((value) => remoteWebhookSubscriptionSummary(value));
  const lines = managedRowsHeading(origin, channelId, "subscriptions", items.length, shown.length);
  if (shown.length === 0) lines.push("(no subscriptions returned)");
  for (const row of shown) lines.push(`- ${row}`);
  return lines.join("\n");
}

function formatRemoteWebhookSubscription(response: JsonObject, channelId: string, origin: string): string {
  requireManagedSchema(response, REMOTE_CHANNELS_SCHEMA, "webhook subscription");
  if (!isJsonObject(response.subscription)) {
    throw new RemoteManagedMalformedError("webhook subscription did not include a subscription object");
  }
  return [
    remoteManagedHeading(origin),
    `channel: ${safeField(channelId, REMOTE_INVENTORY_MAX_ID_CHARS)}`,
    "subscription:",
    `- ${remoteWebhookSubscriptionSummary(response.subscription)}`
  ].join("\n");
}

function formatRemoteWebhookDeliveries(
  response: JsonObject,
  channelId: string,
  eventId: string,
  origin: string
): string {
  requireManagedSchema(response, REMOTE_CHANNELS_SCHEMA, "webhook deliveries");
  const items = managedArray(response.deliveries, "webhook deliveries did not include a deliveries array");
  const shown = items.slice(0, REMOTE_INVENTORY_MAX_ROWS).map((value) => remoteWebhookDeliverySummary(value));
  const total = nonNegativeInteger(response.total) ?? items.length;
  const lines = [
    ...managedRowsHeading(origin, channelId, "deliveries", total, shown.length),
    `event: ${safeField(eventId, REMOTE_INVENTORY_MAX_ID_CHARS)}`,
    ...remoteDeliveryCountLines(response.counts)
  ];
  if (shown.length === 0) lines.push("(no deliveries returned)");
  for (const row of shown) lines.push(`- ${row}`);
  return lines.join("\n");
}

function formatRemoteWebhookSchemas(response: JsonObject, channelId: string, origin: string): string {
  requireManagedSchema(response, REMOTE_CHANNELS_SCHEMA, "webhook schemas");
  const items = managedArray(response.items, "webhook schemas did not include an items array");
  const shown = items.slice(0, REMOTE_INVENTORY_MAX_ROWS).map((value) => remoteWebhookSchemaSummary(value));
  const total = nonNegativeInteger(response.total) ?? items.length;
  const lines = managedRowsHeading(origin, channelId, "schemas", total, shown.length);
  if (shown.length === 0) lines.push("(no schemas returned)");
  for (const row of shown) lines.push(`- ${row}`);
  return lines.join("\n");
}

function formatRemoteWebhookReplays(response: JsonObject, channelId: string, origin: string): string {
  requireManagedSchema(response, REMOTE_CHANNELS_SCHEMA, "webhook replays");
  const items = managedArray(response.items, "webhook replays did not include an items array");
  const shown = items.slice(0, REMOTE_INVENTORY_MAX_ROWS).map((value) => remoteWebhookReplaySummary(value));
  const total = nonNegativeInteger(response.total) ?? items.length;
  const lines = managedRowsHeading(origin, channelId, "replays", total, shown.length);
  if (shown.length === 0) lines.push("(no replays returned)");
  for (const row of shown) lines.push(`- ${row}`);
  return lines.join("\n");
}

function formatRemoteWebhookTest(
  response: JsonObject,
  command: Extract<RemoteManagedCommand, { readonly kind: "webhookTest" }>,
  origin: string
): string {
  requireManagedSchema(response, REMOTE_CHANNELS_SCHEMA, "webhook test");
  if (!isJsonObject(response.event) || !isJsonObject(response.delivery)) {
    throw new RemoteManagedMalformedError("webhook test did not include event and delivery objects");
  }
  return [
    remoteManagedHeading(origin),
    "webhook test accepted",
    `channel: ${safeField(command.channelId, REMOTE_INVENTORY_MAX_ID_CHARS)}`,
    `subscription: ${safeField(command.subscriptionId, REMOTE_INVENTORY_MAX_ID_CHARS)}`,
    `event: ${remoteWebhookEventSummary(response.event)}`,
    `delivery: ${remoteWebhookDeliverySummary(response.delivery)}`
  ].join("\n");
}

function formatRemoteWebhookEmit(
  response: JsonObject,
  command: Extract<RemoteManagedCommand, { readonly kind: "webhookEmit" }>,
  origin: string
): string {
  requireManagedSchema(response, REMOTE_CHANNELS_SCHEMA, "webhook emit");
  if (!isJsonObject(response.event)) throw new RemoteManagedMalformedError("webhook emit did not include an event object");
  const deliveries = managedArray(response.deliveries, "webhook emit did not include a deliveries array");
  const shown = deliveries.slice(0, REMOTE_INVENTORY_MAX_ROWS).map((value) => remoteWebhookDeliverySummary(value));
  const total = nonNegativeInteger(response.total) ?? deliveries.length;
  const lines = [
    remoteManagedHeading(origin),
    "webhook emit accepted",
    `channel: ${safeField(command.channelId, REMOTE_INVENTORY_MAX_ID_CHARS)}`,
    `event: ${safeField(command.eventId, REMOTE_INVENTORY_MAX_ID_CHARS)}`,
    ...(command.subscriptionId !== undefined
      ? [`subscription: ${safeField(command.subscriptionId, REMOTE_INVENTORY_MAX_ID_CHARS)}`]
      : []),
    `deliveries: ${total}${total > shown.length ? ` (showing first ${shown.length})` : ""}`,
    ...remoteDeliveryCountLines(response.counts)
  ];
  if (shown.length === 0) lines.push("(no deliveries created)");
  for (const row of shown) lines.push(`- ${row}`);
  return lines.join("\n");
}

function formatRemoteWebhookRedrive(
  response: JsonObject,
  command: Extract<RemoteManagedCommand, { readonly kind: "webhookRedrive" }>,
  origin: string
): string {
  requireManagedSchema(response, REMOTE_CHANNELS_SCHEMA, "webhook redrive");
  if (!isJsonObject(response.delivery)) throw new RemoteManagedMalformedError("webhook redrive did not include a delivery object");
  return [
    remoteManagedHeading(origin),
    "webhook redrive accepted",
    `channel: ${safeField(command.channelId, REMOTE_INVENTORY_MAX_ID_CHARS)}`,
    `event: ${safeField(command.eventId, REMOTE_INVENTORY_MAX_ID_CHARS)}`,
    `delivery: ${remoteWebhookDeliverySummary(response.delivery)}`
  ].join("\n");
}

function formatRemoteWebhookDisable(
  response: JsonObject,
  command: Extract<RemoteManagedCommand, { readonly kind: "webhookDisable" }>,
  origin: string
): string {
  requireManagedSchema(response, REMOTE_CHANNELS_SCHEMA, "webhook disable");
  if (!isJsonObject(response.subscription)) {
    throw new RemoteManagedMalformedError("webhook disable did not include a subscription object");
  }
  return [
    remoteManagedHeading(origin),
    "webhook subscription disabled",
    `channel: ${safeField(command.channelId, REMOTE_INVENTORY_MAX_ID_CHARS)}`,
    `subscription: ${remoteWebhookSubscriptionSummary(response.subscription)}`
  ].join("\n");
}

function remoteWebhookEventSummary(value: unknown): string {
  if (!isJsonObject(value) || typeof value.id !== "string") {
    throw new RemoteManagedMalformedError("webhook event row is missing id");
  }
  return [
    safeField(value.id),
    nonNegativeInteger(value.seq) !== undefined ? `seq: ${nonNegativeInteger(value.seq)!}` : undefined,
    typeof value.at === "string" ? `at: ${safeField(value.at)}` : undefined,
    typeof value.eventId === "string" ? `provider event: ${safeField(value.eventId)}` : undefined,
    typeof value.agentId === "string" ? `agent: ${safeField(value.agentId)}` : undefined,
    typeof value.taskId === "string" ? `task: ${safeField(value.taskId)}` : undefined,
    typeof value.channelKind === "string" ? `kind: ${safeField(value.channelKind, 40)}` : undefined
  ].filter((part): part is string => part !== undefined).join(" | ");
}

function remoteWebhookSubscriptionSummary(value: unknown): string {
  if (!isJsonObject(value) || typeof value.id !== "string" || typeof value.status !== "string") {
    throw new RemoteManagedMalformedError("webhook subscription row is missing id or status");
  }
  const eventTypes = remoteStringArray(value.eventTypes, "webhook subscription eventTypes");
  const headerNames = remoteStringArray(value.headerNames, "webhook subscription headerNames");
  const retryPolicy = isJsonObject(value.retryPolicy) ? value.retryPolicy : undefined;
  return [
    safeField(value.id),
    safeField(value.status, 40),
    typeof value.agentId === "string" ? `agent: ${safeField(value.agentId)}` : undefined,
    eventTypes !== undefined && eventTypes.length > 0 ? `events: ${boundedList(eventTypes, 10)}` : undefined,
    headerNames !== undefined ? `headers: ${headerNames.length}` : undefined,
    typeof value.hasSigningSecret === "boolean" ? `signing: ${value.hasSigningSecret ? "configured" : "none"}` : undefined,
    retryPolicy !== undefined && nonNegativeInteger(retryPolicy.maxAttempts) !== undefined
      ? `max attempts: ${nonNegativeInteger(retryPolicy.maxAttempts)!}`
      : undefined,
    typeof value.createdAt === "string" ? `created: ${safeField(value.createdAt)}` : undefined,
    typeof value.updatedAt === "string" ? `updated: ${safeField(value.updatedAt)}` : undefined,
    typeof value.description === "string" ? safeField(value.description) : undefined
  ].filter((part): part is string => part !== undefined).join(" | ");
}

function remoteWebhookDeliverySummary(value: unknown): string {
  if (!isJsonObject(value) || typeof value.id !== "string" || typeof value.status !== "string") {
    throw new RemoteManagedMalformedError("webhook delivery row is missing id or status");
  }
  return [
    safeField(value.id),
    safeField(value.status, 40),
    typeof value.subscriptionId === "string" ? `subscription: ${safeField(value.subscriptionId)}` : undefined,
    typeof value.eventKey === "string" ? `event: ${safeField(value.eventKey)}` : undefined,
    nonNegativeInteger(value.attempts) !== undefined ? `attempts: ${nonNegativeInteger(value.attempts)!}` : undefined,
    nonNegativeInteger(value.cycleAttempt) !== undefined ? `cycle: ${nonNegativeInteger(value.cycleAttempt)!}` : undefined,
    nonNegativeInteger(value.redriveCount) !== undefined ? `redrives: ${nonNegativeInteger(value.redriveCount)!}` : undefined,
    nonNegativeInteger(value.statusCode) !== undefined ? `HTTP ${nonNegativeInteger(value.statusCode)!}` : undefined,
    typeof value.nextAttemptAt === "string" ? `next: ${safeField(value.nextAttemptAt)}` : undefined,
    typeof value.deadLetterReason === "string" ? `dead-letter: ${safeField(value.deadLetterReason, 60)}` : undefined,
    typeof value.at === "string" ? `at: ${safeField(value.at)}` : undefined
  ].filter((part): part is string => part !== undefined).join(" | ");
}

function remoteWebhookSchemaSummary(value: unknown): string {
  if (
    !isJsonObject(value) ||
    typeof value.id !== "string" ||
    typeof value.eventType !== "string" ||
    nonNegativeInteger(value.version) === undefined
  ) {
    throw new RemoteManagedMalformedError("webhook schema row is malformed");
  }
  return [
    safeField(value.id),
    `event: ${safeField(value.eventType)}`,
    `version: ${nonNegativeInteger(value.version)!}`,
    typeof value.digest === "string" ? `digest: ${safeField(value.digest)}` : undefined,
    typeof value.dialect === "string" ? `dialect: ${safeField(value.dialect)}` : undefined,
    typeof value.createdAt === "string" ? `created: ${safeField(value.createdAt)}` : undefined
  ].filter((part): part is string => part !== undefined).join(" | ");
}

function remoteWebhookReplaySummary(value: unknown): string {
  if (!isJsonObject(value) || typeof value.id !== "string") {
    throw new RemoteManagedMalformedError("webhook replay row is missing id");
  }
  const eventTypes = remoteStringArray(value.eventTypes, "webhook replay eventTypes");
  return [
    safeField(value.id),
    typeof value.subscriptionId === "string" ? `subscription: ${safeField(value.subscriptionId)}` : undefined,
    typeof value.from === "string" ? `from: ${safeField(value.from)}` : undefined,
    typeof value.to === "string" ? `to: ${safeField(value.to)}` : undefined,
    eventTypes !== undefined && eventTypes.length > 0 ? `events: ${boundedList(eventTypes, 10)}` : undefined,
    nonNegativeInteger(value.limit) !== undefined ? `limit: ${nonNegativeInteger(value.limit)!}` : undefined,
    nonNegativeInteger(value.selected) !== undefined ? `selected: ${nonNegativeInteger(value.selected)!}` : undefined,
    typeof value.truncated === "boolean" ? `truncated: ${value.truncated ? "yes" : "no"}` : undefined,
    typeof value.createdAt === "string" ? `created: ${safeField(value.createdAt)}` : undefined
  ].filter((part): part is string => part !== undefined).join(" | ");
}

function managedRowsHeading(
  origin: string,
  channelId: string,
  label: string,
  total: number,
  shown: number
): string[] {
  return [
    remoteManagedHeading(origin),
    `channel: ${safeField(channelId, REMOTE_INVENTORY_MAX_ID_CHARS)}`,
    `${label}: ${total}${total > shown ? ` (showing first ${shown})` : ""}`
  ];
}

function remoteDeliveryCountLines(value: unknown): string[] {
  if (!isJsonObject(value)) return [];
  const fields = [
    nonNegativeInteger(value.pending) !== undefined ? `${nonNegativeInteger(value.pending)!} pending` : undefined,
    nonNegativeInteger(value.delivered) !== undefined ? `${nonNegativeInteger(value.delivered)!} delivered` : undefined,
    nonNegativeInteger(value.deadLetter) !== undefined ? `${nonNegativeInteger(value.deadLetter)!} dead-letter` : undefined
  ].filter((field): field is string => field !== undefined);
  return fields.length > 0 ? [`counts: ${fields.join(", ")}`] : [];
}

function managedArray(value: unknown, message: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new RemoteManagedMalformedError(message);
  return value;
}

function remoteStringArray(value: unknown, label: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new RemoteManagedMalformedError(`${label} is malformed`);
  }
  return value.slice(0, REMOTE_INVENTORY_MAX_ROWS).map((item) => safeField(item));
}

function connectorAuthSchema(auth: "oauth" | "api-key"): string {
  return auth === "oauth" ? REMOTE_CONNECTOR_OAUTH_SCHEMA : REMOTE_CONNECTOR_API_KEY_SCHEMA;
}

function booleanResult(value: unknown): string {
  return value === true ? "yes" : value === false ? "no" : "unknown";
}

function parseRemoteConnector(value: unknown, label: string): RemoteConnectorView {
  if (!isJsonObject(value) || typeof value.id !== "string" || typeof value.name !== "string") {
    throw new RemoteManagedMalformedError(`${label} is missing id or name`);
  }
  const agents = Array.isArray(value.bindings)
    ? value.bindings.slice(0, REMOTE_INVENTORY_MAX_ROWS).flatMap((binding) => isJsonObject(binding) && typeof binding.agent === "string"
      ? [safeField(binding.agent)]
      : [])
    : typeof value.boundAgent === "string"
      ? [safeField(value.boundAgent)]
      : [];
  return {
    id: safeField(value.id, REMOTE_INVENTORY_MAX_ID_CHARS),
    name: safeField(value.name),
    ...(typeof value.description === "string" ? { description: safeField(value.description) } : {}),
    ...(typeof value.status === "string" ? { status: safeField(value.status, 40) } : {}),
    ...(typeof value.origin === "string" ? { origin: safeField(value.origin, 40) } : {}),
    ...(typeof value.auth === "string" ? { auth: safeField(value.auth, 40) } : {}),
    ...(nonNegativeInteger(value.toolCount) !== undefined ? { toolCount: nonNegativeInteger(value.toolCount)! } : {}),
    agents: [...new Set(agents)].slice(0, REMOTE_INVENTORY_MAX_ROWS)
  };
}

function parseRemoteConnectorTool(value: unknown): RemoteConnectorToolView {
  if (!isJsonObject(value) || typeof value.name !== "string") {
    throw new RemoteManagedMalformedError("connector tool is missing name");
  }
  return {
    name: safeField(value.name),
    ...(typeof value.description === "string" ? { description: safeField(value.description) } : {}),
    ...(typeof value.risk === "string" ? { risk: safeField(value.risk, 40) } : {})
  };
}

function parseRemoteWebhookChannel(value: unknown): RemoteWebhookChannelView {
  if (!isJsonObject(value) || typeof value.channelId !== "string") {
    throw new RemoteManagedMalformedError("webhook channel is missing channelId");
  }
  const subscriptions = isJsonObject(value.subscriptions) ? value.subscriptions : undefined;
  const deliveries = isJsonObject(value.deliveries) ? value.deliveries : undefined;
  const lastEventAt = typeof value.lastEventAt === "string" ? value.lastEventAt : undefined;
  const lastDeliveryAt = typeof value.lastDeliveryAt === "string" ? value.lastDeliveryAt : undefined;
  return {
    channelId: safeField(value.channelId, REMOTE_INVENTORY_MAX_ID_CHARS),
    scope: formatRemoteWebhookScope(value.scope),
    ...(nonNegativeInteger(value.events) !== undefined ? { events: nonNegativeInteger(value.events)! } : {}),
    ...(subscriptions !== undefined && nonNegativeInteger(subscriptions.total) !== undefined
      ? { subscriptionsTotal: nonNegativeInteger(subscriptions.total)! }
      : {}),
    ...(subscriptions !== undefined && nonNegativeInteger(subscriptions.active) !== undefined
      ? { subscriptionsActive: nonNegativeInteger(subscriptions.active)! }
      : {}),
    ...(deliveries !== undefined && nonNegativeInteger(deliveries.pending) !== undefined
      ? { deliveriesPending: nonNegativeInteger(deliveries.pending)! }
      : {}),
    ...(deliveries !== undefined && nonNegativeInteger(deliveries.delivered) !== undefined
      ? { deliveriesDelivered: nonNegativeInteger(deliveries.delivered)! }
      : {}),
    ...(deliveries !== undefined && nonNegativeInteger(deliveries.deadLetter) !== undefined
      ? { deliveriesDeadLetter: nonNegativeInteger(deliveries.deadLetter)! }
      : {}),
    ...(lastEventAt !== undefined || lastDeliveryAt !== undefined
      ? { lastActivity: safeField(latestIsoTimestamp(lastEventAt, lastDeliveryAt) ?? lastEventAt ?? lastDeliveryAt!) }
      : {})
  };
}

function formatRemoteWebhookScope(value: unknown): string {
  if (!isJsonObject(value) || typeof value.kind !== "string") {
    return "scope: unknown";
  }
  if (value.kind === "deployment" && typeof value.deploymentId === "string") {
    return `deployment: ${safeField(value.deploymentId)}`;
  }
  if (value.kind === "tenant" && typeof value.accountId === "string") {
    const parts = [`tenant: ${safeField(value.accountId)}`];
    if (typeof value.orgId === "string") parts.push(`org ${safeField(value.orgId)}`);
    if (typeof value.workspaceId === "string") parts.push(`workspace ${safeField(value.workspaceId)}`);
    return parts.join(" / ");
  }
  return `scope: ${safeField(value.kind, 40)}`;
}

function requireManagedSchema(response: JsonObject, expected: string, label: string): void {
  if (response.schemaVersion !== expected) {
    throw new RemoteManagedMalformedError(`${label} used an unsupported schema`);
  }
}

function remoteManagedHeading(origin: string): string {
  return `remote managed administration\norigin: ${origin}`;
}

function boundedList(values: readonly string[], max: number): string {
  const shown = values.slice(0, max);
  return `${shown.join(", ")}${values.length > shown.length ? `, +${values.length - shown.length} more` : ""}`;
}

function safeField(value: string, max = REMOTE_INVENTORY_MAX_FIELD_CHARS): string {
  const visible = terminalSafeSingleLine(value);
  return visible.length <= max ? visible : `${visible.slice(0, Math.max(0, max - 3))}...`;
}

function sanitizeDaemonTerminalText(value: string): string {
  return sanitizeExternalTerminalText(value.replace(C1_TERMINAL_SEQUENCE_PATTERN, ""))
    .replace(BIDI_CONTROL_PATTERN, "")
    .replace(/\t/gu, " ");
}

function terminalSafeSingleLine(value: string): string {
  return sanitizeDaemonTerminalText(value).replace(/\s+/gu, " ").trim();
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function latestIsoTimestamp(left: string | undefined, right: string | undefined): string | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  const leftTime = Date.parse(left);
  const rightTime = Date.parse(right);
  if (Number.isNaN(leftTime)) return right;
  if (Number.isNaN(rightTime)) return left;
  return leftTime >= rightTime ? left : right;
}

function displayRemoteOrigin(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl);
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return safeField(`${parsed.protocol}//${parsed.host}${pathname}`, 300);
  } catch {
    return safeField(baseUrl.split(/[?#]/, 1)[0] ?? baseUrl, 300);
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function parseWorkspaceTuiEvent(data: string): WorkspaceTuiEvent | undefined {
  try {
    const parsed = JSON.parse(data) as unknown;
    if (
      !isJsonObject(parsed) ||
      typeof parsed.type !== "string" ||
      typeof parsed.seq !== "number" ||
      typeof parsed.conversationId !== "string"
    ) {
      return undefined;
    }
    return parsed as unknown as WorkspaceTuiEvent;
  } catch {
    return undefined;
  }
}

function conversationIdFromCreateResponse(response: JsonObject): string {
  const conversation = response.conversation;
  if (!isJsonObject(conversation) || typeof conversation.id !== "string" || conversation.id.length === 0) {
    throw new Error("Workspace create response did not include conversation.id.");
  }
  return conversation.id;
}

function workspaceConversationStatus(response: JsonObject): WorkspaceTuiConversationStatus | undefined {
  const conversation = response.conversation;
  if (!isJsonObject(conversation)) {
    return undefined;
  }
  const status = conversation.status;
  return status === "active" || status === "waiting_approval" || status === "done" || status === "error" || status === "canceled"
    ? status
    : undefined;
}

function isTerminalWorkspaceConversationStatus(
  status: WorkspaceTuiConversationStatus
): status is WorkspaceTuiConversationTerminalStatus {
  return status === "done" || status === "error" || status === "canceled";
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function workspaceUsageSummary(value: JsonObject): ChatSessionUsageSummary | undefined {
  const usage = isJsonObject(value.usage) ? value.usage : value;
  const inputTokens = nonNegativeInteger(usage.inputTokens ?? usage.input_tokens);
  const outputTokens = nonNegativeInteger(usage.outputTokens ?? usage.output_tokens);
  const reportedTokens = nonNegativeInteger(usage.totalTokens ?? usage.total_tokens ?? usage.tokens);
  const totalTokens = reportedTokens ?? (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined);
  const costUsd = finiteNonNegative(usage.costUsd ?? usage.cost_usd ?? usage.totalCostUsd ?? usage.total_cost_usd);
  const explicitPriced = typeof usage.costPriced === "boolean" ? usage.costPriced : typeof usage.priced === "boolean" ? usage.priced : undefined;
  if (totalTokens === undefined && costUsd === undefined && explicitPriced === undefined) return undefined;
  return {
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(explicitPriced !== undefined ? { costPriced: explicitPriced } : costUsd !== undefined ? { costPriced: costUsd > 0 } : {})
  };
}

function formatRemoteCost(
  response: JsonObject,
  currentConversationId: string | undefined,
  json: boolean,
  origin: string
): string {
  const rawRows = Array.isArray(response.conversations)
    ? response.conversations
    : isJsonObject(response.conversation)
      ? [{ ...response.conversation, ...(isJsonObject(response.usage) ? { usage: response.usage } : {}) }]
      : [];
  const rows = rawRows
    .map((value) => workspaceConversationSummary(value, currentConversationId))
    .filter((value): value is ChatSessionSummary => value !== undefined);
  const current = rows.find((row) => row.current) ?? (currentConversationId === undefined ? undefined : rows.find((row) => row.id === currentConversationId));
  const usage = current?.usage;
  if (json) {
    return `${JSON.stringify({
      cost: {
        protocol: "omega-chat-cost/v0",
        remote: true,
        origin,
        ...(current !== undefined ? { sessionId: current.id } : {}),
        ...(usage?.totalTokens !== undefined ? { totalTokens: usage.totalTokens } : {}),
        ...(usage?.costPriced !== undefined ? { priced: usage.costPriced } : {}),
        ...(usage?.costUsd !== undefined && usage.costPriced !== false ? { usd: Number(usage.costUsd.toFixed(4)) } : {})
      }
    })}\n`;
  }
  if (current === undefined) return `\n  remote ${origin}: no active session cost was reported.\n`;
  const tokens = usage?.totalTokens !== undefined ? `${usage.totalTokens.toLocaleString("en-US")} tok` : "tokens unavailable";
  const cost = usage?.costUsd !== undefined && usage.costPriced !== false
    ? ` · ${usage.costUsd >= 1 ? `~$${usage.costUsd.toFixed(2)}` : `~$${usage.costUsd.toFixed(4)}`}`
    : usage?.costPriced === false ? " · price unavailable" : "";
  return `\n  remote session: ${tokens}${cost}\n`;
}

function workspaceConversationSummary(
  value: unknown,
  currentConversationId: string | undefined
): ChatSessionSummary | undefined {
  if (!isJsonObject(value) || typeof value.id !== "string" || typeof value.createdAt !== "string") {
    return undefined;
  }
  const id = value.id.trim();
  if (id.length === 0 || terminalSafeSingleLine(id) !== id || Number.isNaN(Date.parse(value.createdAt))) {
    return undefined;
  }
  // The hosted list carries no turn count today (OmegaWorkspaceConversation has none): such a row
  // says so instead of claiming 0 turns, so the resume picker never drops it as an empty launch.
  const turnsKnown = typeof value.turns === "number" && Number.isInteger(value.turns) && value.turns >= 0;
  const turns = turnsKnown ? value.turns as number : 0;
  const title = typeof value.title === "string" && value.title.trim().length > 0
    ? safeField(value.title)
    : undefined;
  const updatedAt = typeof value.updatedAt === "string" && !Number.isNaN(Date.parse(value.updatedAt))
    ? value.updatedAt
    : undefined;
  const usage = workspaceUsageSummary(value);
  return {
    id,
    turns,
    ...(turnsKnown ? {} : { turnsUnknown: true }),
    createdAt: value.createdAt,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    current: id === currentConversationId,
    ...(title !== undefined ? { title } : {}),
    ...(usage !== undefined ? { usage } : {})
  };
}

function workspaceTranscript(response: JsonObject): readonly TuiMessage[] {
  if (!Array.isArray(response.messages)) {
    throw new Error("Workspace conversation detail did not include messages.");
  }
  return response.messages
    .map((value): TuiMessage | undefined => {
      if (
        !isJsonObject(value) ||
        typeof value.id !== "string" ||
        typeof value.text !== "string" ||
        (value.role !== "user" && value.role !== "agent" && value.role !== "system")
      ) {
        return undefined;
      }
      return {
        id: value.id,
        role: value.role === "agent" ? "assistant" : value.role,
        text: sanitizeDaemonTerminalText(value.text)
      };
    })
    .filter((value): value is TuiMessage => value !== undefined);
}

function requiredSessionId(value: string): string {
  const id = value.trim();
  if (id.length === 0) {
    throw new Error("A workspace conversation id is required.");
  }
  return id;
}

function remoteReadyStatus(conversationId: string | undefined): Partial<TuiStatus> {
  return {
    model: "workspace",
    providerId: "workspace",
    keylessFallback: false,
    busy: false,
    statusLabel: conversationId === undefined ? "remote workspace ready" : "remote workspace attached"
  };
}

function workspaceHttpFailureKind(status: number): WorkspaceConnectionFailureKind {
  if (status === 401 || status === 403) return "authentication";
  if (status === 404) return "not_found";
  if (status === 426) return "version_mismatch";
  if (status >= 500) return "server_error";
  return "version_mismatch";
}

function workspaceTransportFailureKind(error: unknown): WorkspaceConnectionFailureKind {
  const cause = error instanceof Error ? (error as Error & { readonly cause?: unknown }).cause : undefined;
  const causeText = isJsonObject(cause)
    ? Object.values(cause).map((value) => String(value)).join(" ")
    : String(cause ?? "");
  const detail = `${error instanceof Error ? error.message : String(error)} ${causeText}`;
  return /certificate|tls|ssl|CERT_|ERR_TLS|UNABLE_TO_VERIFY|SELF_SIGNED/iu.test(detail) ? "tls" : "unreachable";
}

function formatWorkspaceConnectionFailure(error: unknown, baseUrl: string): string {
  if (!(error instanceof WorkspaceConnectionError)) {
    return terminalSafeSingleLine(error instanceof Error ? error.message : String(error));
  }
  const origin = displayRemoteOrigin(baseUrl);
  switch (error.kind) {
    case "unreachable":
      return `cannot reach ${origin} (DNS, refused connection, or timeout). If this is an SSH host, run \`ssh -N -L 8787:127.0.0.1:8787 user@host\` and retry with \`--workspace-server http://127.0.0.1:8787\`.`;
    case "tls":
      return `TLS verification failed for ${origin}. Check the host certificate or trusted CA, then retry with the matching \`https://\` URL.`;
    case "authentication":
      return `the remote workspace rejected its API key${error.status === undefined ? "" : ` (HTTP ${error.status})`}. Set a valid \`--workspace-api-key\` or \`--workspace-api-key-env <NAME>\` and retry.`;
    case "not_found":
      return `the workspace endpoint was not found on ${origin} (HTTP 404). Omega may be missing or outdated on the host; install or upgrade it with \`npm i -g @future-agi/omega\` or \`npm i -g @future-agi/omega@latest\`, then retry.`;
    case "version_mismatch":
      return `the remote server speaks an incompatible workspace API. Upgrade Omega on the host with \`npm i -g @future-agi/omega@latest\` and retry (the TUI expects ${WORKSPACE_SCHEMA_VERSION}).`;
    case "server_error":
      return `the remote workspace returned HTTP ${error.status ?? "5xx"}. Check that Omega is running on the host and inspect its server logs, then retry.`;
  }
}

let syntheticSeq = 0;

function systemMessage(text: string): TuiMessage {
  return { id: nextSyntheticId("s"), role: "system", text: sanitizeDaemonTerminalText(text) };
}

function nextSyntheticId(prefix: string): string {
  syntheticSeq += 1;
  return `workspace-${prefix}-${syntheticSeq}`;
}

function compactJsonObject(input: Record<string, unknown>): JsonObject {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) {
      output[key] = value;
    }
  }
  return output as JsonObject;
}

function apiKeyFromEnv(envName: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  if (envName === undefined) {
    return undefined;
  }
  const value = nonEmpty(env[envName]);
  if (value === undefined) {
    throw new Error(`Environment variable ${envName} is required by --workspace-server-api-key-env.`);
  }
  return value;
}

/** `agent` or `society`; any other value throws (it used to be read as no mode at all). */
function workspaceModeFromArgs(args: readonly string[]): WorkspaceTuiMode | undefined {
  return workspaceLaunchMode(args);
}

/** `--flag value` or `--flag=value`, the forms the launch check accepts (`workspace-launch-flags.ts`). */
function valueAfter(args: readonly string[], flag: string): string | undefined {
  return launchFlagValue(args, flag).value;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function normalizeServerUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

function segment(value: string): string {
  return pathSegment(value);
}

function workspaceInputIdempotencyKey(_conversationId: string): string {
  return `omega-tui-message-${randomUUID()}`;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskServerPostBody } from "../../omega-server-client.js";
import { pathSegment } from "../../path-segment.js";
