import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { SocietyTreeStreamEvent } from "@omega/core";
import type { SocietyBoardEvent } from "@omega/studio-protocol";
import { detectLocalImageAttachmentRefs } from "../image-input.js";
import type { ChatSessionSummary, ChatSessionUsageSummary } from "../session-controls.js";
import type { SocietyEvent, SocietyTree } from "../../society/contract.js";
import { createSocietyTreeFold, type SocietyTreeFold } from "../../society/fold-tree.js";
import { createSocietyTreeThrottle } from "./society-tree-throttle.js";
import {
  MANAGED_STREAM_INITIAL_CURSOR,
  ManagedRunStream,
  type ManagedStreamEvent,
  type ManagedStreamFrame,
  type ManagedStreamOptions,
  type ManagedStreamSource
} from "./managed-stream.js";
import type {
  ChatTuiController,
  TuiApprovalDecision,
  TuiEventHandlers,
  TuiManagedArtifactLink,
  TuiManagedAttachmentInput,
  TuiManagedAttachmentManifest,
  TuiManagedControlAction,
  TuiManagedControlResult,
  TuiManagedLink,
  TuiManagedSourceManifest,
  TuiManagedState,
  TuiMessage,
  TuiStatus,
  TuiTool
} from "./types.js";

type ManagedConversationStatus = "active" | "waiting_approval" | "done" | "error" | "canceled";

interface ManagedConversation {
  readonly id: string;
  readonly status: ManagedConversationStatus;
  readonly title?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly phase?: string;
  readonly currentTool?: string;
  readonly turns?: number;
  readonly tokens?: number;
  readonly totalTokens?: number;
  readonly costUsd?: number;
  readonly costPriced?: boolean;
}

interface ManagedMessage {
  readonly id: string;
  readonly role: "user" | "agent" | "system";
  readonly text: string;
  readonly attachments?: readonly ManagedAttachmentManifest[];
  readonly sources?: readonly ManagedSourceManifest[];
}

interface ManagedAttachmentManifest {
  readonly itemId: string;
  readonly hash: string;
  readonly title: string;
  readonly bytes: number;
  readonly mediaType?: string;
}

interface ManagedSourceManifest {
  readonly url: string;
  readonly title: string;
  readonly via: "web_search" | "browser";
  readonly snippet?: string;
  readonly accessedAt?: string;
}

interface ManagedArtifact {
  readonly id: string;
  readonly name: string;
  readonly sha256: string;
  readonly downloadUrl?: string;
}

interface ManagedApproval {
  readonly id: string;
  readonly conversationId: string;
  readonly title: string;
  readonly detail?: string;
  readonly risk: "low" | "medium" | "high";
  readonly takeover?: {
    readonly kind: "browser_login_takeover";
    readonly sessionId?: string;
    readonly loginUrl?: string;
  };
}

interface ManagedDetail {
  readonly conversation: ManagedConversation;
  readonly messages: readonly ManagedMessage[];
  readonly artifacts: readonly ManagedArtifact[];
  readonly pendingApproval?: ManagedApproval;
  readonly usage?: {
    readonly tokens?: number;
    readonly totalTokens?: number;
    readonly costUsd?: number;
    readonly costPriced?: boolean;
  };
}

interface ManagedConversationList {
  readonly conversations: readonly ManagedConversation[];
  readonly nextCursor?: string;
}

interface ManagedControlStatus {
  readonly runStatus: ManagedConversationStatus;
  readonly phase?: string;
  readonly currentTool?: string;
}

interface ManagedTreeSnapshot {
  readonly integrity?: string;
}

interface ManagedEvidenceManifest {
  readonly verified?: boolean;
  readonly integrity?: { readonly hash?: string };
}

interface PendingManagedCreate {
  readonly input: string;
  readonly body: { readonly input: string; readonly metadata: Readonly<Record<string, string>>; readonly attachments?: readonly TuiManagedAttachmentInput[] };
  readonly idempotencyKey: string;
}

interface PendingManagedSteer {
  readonly conversationId: string;
  readonly input: string;
  readonly body: { readonly input: string; readonly attachments?: readonly TuiManagedAttachmentInput[] };
  readonly idempotencyKey: string;
}

/**
 * The SDK-shaped subset used by the TUI. Keeping this structural lets tests use a deterministic fake
 * while entry.tsx constructs the real `OmegaClient` from the configured daemon environment.
 */
export interface ManagedTuiClient {
  readonly runs: {
    readonly streamEvents: ManagedStreamSource["streamEvents"];
    create(
      body: { readonly input: string; readonly metadata?: Readonly<Record<string, string>>; readonly attachments?: readonly TuiManagedAttachmentInput[] },
      options?: { readonly idempotencyKey?: string; readonly maxRetries?: number }
    ): PromiseLike<{ readonly conversation: ManagedConversation; readonly firstMessage: ManagedMessage }>;
    get(conversationId: string): PromiseLike<ManagedDetail>;
    list(query?: { readonly cursor?: string }): PromiseLike<ManagedConversationList>;
    steer(
      conversationId: string,
      body: { readonly input: string; readonly attachments?: readonly TuiManagedAttachmentInput[] },
      options?: { readonly idempotencyKey?: string; readonly maxRetries?: number }
    ): PromiseLike<{ readonly message: ManagedMessage; readonly duplicate: boolean }>;
    controlStatus(conversationId: string): PromiseLike<ManagedControlStatus>;
    cancel(conversationId: string, options?: { readonly idempotencyKey?: string; readonly maxRetries?: number }): PromiseLike<unknown>;
    pause(conversationId: string, body?: unknown, options?: { readonly idempotencyKey?: string; readonly maxRetries?: number }): PromiseLike<unknown>;
    resume(conversationId: string, body?: unknown, options?: { readonly idempotencyKey?: string; readonly maxRetries?: number }): PromiseLike<unknown>;
    stop(conversationId: string, body?: unknown, options?: { readonly idempotencyKey?: string; readonly maxRetries?: number }): PromiseLike<unknown>;
    taskTree(conversationId: string): PromiseLike<ManagedTreeSnapshot>;
    evidence(conversationId: string): PromiseLike<ManagedEvidenceManifest>;
    browserSession?(conversationId: string): PromiseLike<unknown>;
  };
  readonly workspaceAdmin: {
    resolveApproval(
      approvalId: string,
      body: { readonly decision: "approve" | "deny" },
      options?: { readonly idempotencyKey?: string; readonly maxRetries?: number }
    ): PromiseLike<unknown>;
  };
  apiBaseUrl?(): string;
}

export interface ManagedTuiResumeState {
  readonly conversationId: string;
  readonly sequence: number;
  readonly updatedAt: string;
}

export interface ManagedTuiStateStore {
  load(): ManagedTuiResumeState | undefined;
  save(state: ManagedTuiResumeState): void;
  clear(): void;
}

export function managedTuiStatePath(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".omega", "managed-tui.json");
}

/** State is intentionally limited to a durable conversation id/cursor: never a bearer, input, or transcript. */
export function fileManagedTuiStateStore(workspaceRoot: string): ManagedTuiStateStore {
  const filename = managedTuiStatePath(workspaceRoot);
  const parse = (value: unknown): ManagedTuiResumeState | undefined => {
    if (typeof value !== "object" || value === null) return undefined;
    const record = value as Record<string, unknown>;
    if (
      typeof record.conversationId !== "string" ||
      record.conversationId.length === 0 ||
      !Number.isSafeInteger(record.sequence) ||
      (record.sequence as number) < 0 ||
      typeof record.updatedAt !== "string"
    ) {
      return undefined;
    }
    return {
      conversationId: record.conversationId,
      sequence: record.sequence as number,
      updatedAt: record.updatedAt
    };
  };
  return {
    load() {
      try {
        return parse(JSON.parse(readFileSync(filename, "utf8")) as unknown);
      } catch {
        return undefined;
      }
    },
    save(state) {
      const directory = path.dirname(filename);
      const temporary = `${filename}.${process.pid}.tmp`;
      try {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        writeFileSync(temporary, `${JSON.stringify(state)}\n`, { encoding: "utf8", mode: 0o600 });
        renameSync(temporary, filename);
      } catch {
        try { unlinkSync(temporary); } catch { /* best effort */ }
      }
    },
    clear() {
      try { unlinkSync(filename); } catch { /* absent/unwritable is harmless */ }
    }
  };
}

/**
 * A configured managed endpoint is authoritative. When it cannot be reached, never silently route a
 * submitted task into local execution; this inert controller makes the failure visible until `--local`
 * is selected explicitly.
 */
export function createManagedTuiUnavailableController(reason?: string): ChatTuiController {
  const message = reason ?? "managed daemon is unavailable; retry when it is healthy or relaunch with --local";
  let handlers: TuiEventHandlers | undefined;
  return {
    start(nextHandlers) {
      handlers = nextHandlers;
      handlers.onStatus({
        providerId: "managed",
        busy: false,
        statusLabel: "managed daemon unavailable",
        managed: { transport: "managed", artifacts: [] }
      });
      handlers.onMessage({ id: "managed-daemon-unavailable", role: "system", text: message });
    },
    submit() {
      handlers?.onMessage({ id: "managed-daemon-unavailable-submit", role: "system", text: message });
    },
    interrupt() {
      // There is no managed task to cancel while the daemon is unavailable.
    },
    resolveApproval() {
      // There is no approval channel while the daemon is unavailable.
    },
    stop() {
      handlers?.onExit();
    }
  };
}

export interface ManagedTuiControllerOptions {
  readonly client: ManagedTuiClient;
  readonly workspaceRoot: string;
  /** The daemon base URL is kept separately from credentials so it can safely form display links. */
  readonly baseUrl?: string;
  readonly stateStore?: ManagedTuiStateStore;
  readonly now?: () => Date;
  readonly idempotencyKey?: (action: string, conversationId: string, ordinal: number) => string;
  /** Test seam for the one fresh create key; callers must not derive it from the input or credentials. */
  readonly newCreateIdempotencyKey?: () => string;
  readonly stream?: ManagedStreamOptions;
}

function normalizeBaseUrl(value: string): string {
  return value.replace(/\/+$/u, "");
}

function managedUrl(baseUrl: string, conversationId: string, suffix: string): string {
  return `${baseUrl}/workspace/conversations/${encodeURIComponent(conversationId)}${suffix}`;
}

function statusLabel(status: ManagedConversationStatus, phase?: string): string {
  if (phase === "paused") return "managed process paused (external control)";
  switch (status) {
    case "active": return phase === "tool" ? "managed task running tools" : "managed task working";
    case "waiting_approval": return "managed task needs approval";
    case "done": return "managed task complete";
    case "error": return "managed task failed";
    case "canceled": return "managed task canceled";
  }
}

function isBusy(status: ManagedConversationStatus, phase?: string): boolean {
  return (status === "active" && phase !== "paused") || status === "waiting_approval";
}

function acceptsFollowUp(status: ManagedConversationStatus | undefined): boolean {
  return status === "active" || status === "waiting_approval";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
}

function errorStatus(error: unknown): number | undefined {
  const record = asRecord(error);
  return typeof record?.status === "number" ? record.status : undefined;
}

function isGoogleApiKeyAuthenticationFailure(error: unknown): boolean {
  if (errorStatus(error) !== 400) return false;
  const record = asRecord(error);
  const message = typeof record?.message === "string" ? record.message.toLowerCase() : "";
  if (
    message.includes("api key not valid")
    || message.includes("api key expired")
    // Google's OpenAI-compatible endpoint (Omega's route) has no API_KEY_INVALID reason: a bad or empty key
    // gets "Please pass a valid API key", and no key at all "Missing or invalid Authorization header.".
    || message.includes("please pass a valid api key")
    || message.includes("invalid authorization header")
  ) return true;
  const details = record?.details;
  return Array.isArray(details) && details.some((detail) => {
    const reason = asRecord(detail)?.reason;
    return typeof reason === "string" && (reason === "API_KEY_INVALID" || reason === "API_KEY_EXPIRED");
  });
}

function isAuthenticationFailure(error: unknown): boolean {
  return errorStatus(error) === 401 || isGoogleApiKeyAuthenticationFailure(error);
}

function isKnownCreateFailure(error: unknown): boolean {
  const status = errorStatus(error);
  // A 408/429/5xx can follow a request that reached the daemon, so retain the key for reconciliation.
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** Do not surface remote response text: it can echo a bearer or a secret-bearing tool argument. */
function safeFailure(operation: string, error: unknown): string {
  if (isAuthenticationFailure(error)) return `managed daemon rejected credentials while trying to ${operation}`;
  switch (errorStatus(error)) {
    case 403: return `managed daemon refused ${operation} for this conversation owner`;
    case 404: return `managed conversation is no longer available while trying to ${operation}`;
    default: return `managed daemon could not ${operation}`;
  }
}

function toTuiRole(role: ManagedMessage["role"]): TuiMessage["role"] {
  return role === "agent" ? "assistant" : role;
}

function isManagedStatus(value: unknown): value is ManagedConversationStatus {
  return value === "active" || value === "waiting_approval" || value === "done" || value === "error" || value === "canceled";
}

function managedAttachments(value: readonly ManagedAttachmentManifest[] | undefined): readonly TuiManagedAttachmentManifest[] {
  if (value === undefined) return [];
  return value.filter((attachment) =>
    typeof attachment.itemId === "string" && attachment.itemId.length > 0 &&
    typeof attachment.hash === "string" && attachment.hash.length > 0 &&
    typeof attachment.title === "string" && typeof attachment.bytes === "number" && Number.isFinite(attachment.bytes)
  );
}

function managedSources(value: readonly ManagedSourceManifest[] | undefined): readonly TuiManagedSourceManifest[] {
  if (value === undefined) return [];
  return value.filter((source) =>
    typeof source.url === "string" && source.url.length > 0 && typeof source.title === "string" &&
    (source.via === "web_search" || source.via === "browser")
  );
}

function normalizeAttachmentInputs(value: readonly TuiManagedAttachmentInput[]): readonly TuiManagedAttachmentInput[] {
  const seen = new Set<string>();
  const normalized: TuiManagedAttachmentInput[] = [];
  for (const attachment of value) {
    const itemId = attachment.itemId.trim();
    if (itemId.length === 0 || seen.has(itemId)) continue;
    seen.add(itemId);
    normalized.push({ itemId });
  }
  return normalized;
}

function activityTool(event: ManagedStreamEvent): TuiTool | undefined {
  const step = asRecord(event.step);
  if (step === undefined || typeof step.id !== "string" || typeof step.title !== "string") return undefined;
  const stepStatus = step.status;
  const state = stepStatus === "start" ? "running" : stepStatus === "ok" ? "ok" : "failed";
  const kind = typeof step.kind === "string" ? step.kind : "activity";
  return { id: `managed-${step.id}`, name: kind, state, detail: step.title };
}

const SOCIETY_TREE_EVENT_PROTOCOL = "omega-society-tree-event/v0";

/**
 * Society events travel in the managed workspace activity envelope so older daemons can keep their
 * event taxonomy. Accept the envelope and the direct form used by newer daemons, but only after
 * validating the canonical identity fields. Everything else remains an ordinary activity card.
 */
function managedSocietyEvent(event: ManagedStreamEvent): SocietyTreeStreamEvent | undefined {
  const step = asRecord(event.step);
  const isSocietyEnvelope = event.type === "society" || event.type === "society_event" ||
    (event.type === "activity" && step?.kind === "society");
  if (!isSocietyEnvelope) return undefined;

  const candidates: unknown[] = [
    event.societyEvent,
    event.treeEvent,
    event.detail,
    step?.societyEvent,
    step?.detail,
  ];
  for (const candidate of candidates) {
    const outer = asRecord(candidate);
    const record = outer === undefined ? undefined : asRecord(outer.event) ?? asRecord(outer.societyEvent) ?? outer;
    if (
      record === undefined ||
      record.protocol !== SOCIETY_TREE_EVENT_PROTOCOL ||
      typeof record.runId !== "string" || record.runId.length === 0 ||
      !Number.isSafeInteger(record.sequence) || (record.sequence as number) < 0 ||
      typeof record.timestamp !== "string" || !Number.isFinite(Date.parse(record.timestamp)) ||
      typeof record.kind !== "string" || record.kind.length === 0 ||
      typeof record.nodeId !== "string" || record.nodeId.length === 0 ||
      (record.metadata !== undefined && (typeof record.metadata !== "object" || record.metadata === null || Array.isArray(record.metadata)))
    ) continue;
    return record as unknown as SocietyTreeStreamEvent;
  }
  return undefined;
}

function managedArtifact(event: ManagedStreamEvent): ManagedArtifact | undefined {
  const artifact = asRecord(event.artifact);
  if (
    artifact === undefined ||
    typeof artifact.id !== "string" ||
    typeof artifact.name !== "string" ||
    typeof artifact.sha256 !== "string"
  ) return undefined;
  return {
    id: artifact.id,
    name: artifact.name,
    sha256: artifact.sha256,
    ...(typeof artifact.downloadUrl === "string" ? { downloadUrl: artifact.downloadUrl } : {})
  };
}

function trustedArtifactHref(baseUrl: string, artifact: ManagedArtifact): string {
  const canonical = `${baseUrl}/workspace/artifacts/${encodeURIComponent(artifact.id)}`;
  if (artifact.downloadUrl === undefined) return canonical;
  try {
    const daemon = new URL(baseUrl);
    const candidate = new URL(artifact.downloadUrl, daemon);
    return candidate.origin === daemon.origin ? candidate.href : canonical;
  } catch {
    return canonical;
  }
}

function managedApproval(event: ManagedStreamEvent): ManagedApproval | undefined {
  const approval = asRecord(event.approval);
  if (
    approval === undefined ||
    typeof approval.id !== "string" ||
    typeof approval.conversationId !== "string" ||
    typeof approval.title !== "string" ||
    (approval.risk !== "low" && approval.risk !== "medium" && approval.risk !== "high")
  ) return undefined;
  const takeoverRecord = asRecord(approval.takeover);
  const sessionId = takeoverRecord?.kind === "browser_login_takeover"
    ? safeBrowserSessionId(takeoverRecord.sessionId)
    : undefined;
  const loginUrl = takeoverRecord?.kind === "browser_login_takeover"
    ? safeBrowserLoginUrl(takeoverRecord.loginUrl)
    : undefined;
  const takeover = takeoverRecord?.kind === "browser_login_takeover"
      ? {
        kind: "browser_login_takeover" as const,
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(loginUrl !== undefined
          ? { loginUrl }
          : {})
      }
    : undefined;
  return {
    id: approval.id,
    conversationId: approval.conversationId,
    title: approval.title,
    risk: approval.risk,
    ...(typeof approval.detail === "string" ? { detail: approval.detail } : {}),
    ...(takeover !== undefined ? { takeover } : {})
  };
}

function safeBrowserSessionId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value)
    ? value
    : undefined;
}

/** A login handoff may name only an ordinary http(s) destination, never a callback or credential URL. */
function safeBrowserLoginUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username.length > 0 || url.password.length > 0) {
      return undefined;
    }
    return `${url.origin}${url.pathname}`;
  } catch {
    return undefined;
  }
}

export function createManagedTuiController(options: ManagedTuiControllerOptions): ChatTuiController {
  const client = options.client;
  const store = options.stateStore ?? fileManagedTuiStateStore(options.workspaceRoot);
  const now = options.now ?? (() => new Date());
  const baseUrl = normalizeBaseUrl(options.baseUrl ?? client.apiBaseUrl?.() ?? "");
  let handlers: TuiEventHandlers | undefined;
  let activeConversationId: string | undefined;
  let sequence = MANAGED_STREAM_INITIAL_CURSOR;
  let runStatus: ManagedConversationStatus | undefined;
  let phase: string | undefined;
  let currentTool: string | undefined;
  let streamStalled = false;
  let stopped = false;
  let cancelConfirmed = false;
  let stream: ManagedRunStream | undefined;
  let operationOrdinal = 0;
  let messageOrdinal = 0;
  let streamedText = "";
  let streamReplayPending = false;
  let pendingCreate: PendingManagedCreate | undefined;
  let pendingSteer: PendingManagedSteer | undefined;
  const seenMessages = new Set<string>();
  const streamedTextByMessage = new Map<string, string>();
  const toolOutputs = new Map<string, TuiTool>();
  const artifacts = new Map<string, TuiManagedArtifactLink>();
  let pendingAttachments: readonly TuiManagedAttachmentInput[] = [];
  const attachmentManifest = new Map<string, TuiManagedAttachmentManifest>();
  const sourceManifest = new Map<string, TuiManagedSourceManifest>();
  let taskTree: TuiManagedState["taskTree"];
  let evidence: TuiManagedState["evidence"];
  let browser: TuiManagedLink | undefined;
  // One mutable fold per society run: an event costs O(1), and a tree is snapshotted only when the throttle forwards.
  let societyFold: SocietyTreeFold = createSocietyTreeFold();
  let societyRunId: string | undefined;
  let societySequence = -1;
  let societyRootId: string | undefined;
  const societyPlanNodes = new Set<string>();
  const forwardSocietyTree = (tree: SocietyTree): void => {
    if (!stopped) handlers?.onSocietyTree?.(tree);
  };
  let societyTreeThrottle = createSocietyTreeThrottle(forwardSocietyTree);

  const makeIdempotencyKey = (action: string, conversationId: string): string => {
    operationOrdinal += 1;
    return options.idempotencyKey?.(action, conversationId, operationOrdinal)
      ?? `managed-tui:${action}:${conversationId}:${operationOrdinal}`.slice(0, 256);
  };

  const makeNewCreateIdempotencyKey = (): string =>
    options.newCreateIdempotencyKey?.() ?? `managed-tui:create:${randomUUID()}`;

  const state = (): TuiManagedState => ({
    transport: "managed",
    ...(activeConversationId !== undefined ? { conversationId: activeConversationId } : {}),
    ...(activeConversationId !== undefined ? { sequence } : {}),
    ...(runStatus !== undefined ? { runStatus } : {}),
    ...(phase !== undefined ? { phase } : {}),
    ...(currentTool !== undefined ? { currentTool } : {}),
    ...(streamStalled ? { stalled: true } : {}),
    ...(browser !== undefined ? { browser } : {}),
    artifacts: [...artifacts.values()],
    pendingAttachments,
    attachmentManifest: [...attachmentManifest.values()],
    sources: [...sourceManifest.values()],
    ...(taskTree !== undefined ? { taskTree } : {}),
    ...(evidence !== undefined ? { evidence } : {})
  });

  const emitStatus = (patch: Partial<TuiStatus> = {}): void => {
    if (stopped) return;
    handlers?.onStatus({ ...patch, managed: state() });
  };

  const persistCursor = (): void => {
    if (stopped || activeConversationId === undefined) return;
    store.save({ conversationId: activeConversationId, sequence, updatedAt: now().toISOString() });
  };

  const emitSystem = (text: string): void => {
    if (stopped) return;
    messageOrdinal += 1;
    handlers?.onMessage({ id: `managed-system-${messageOrdinal}`, role: "system", text });
  };

  const collectMessageManifests = (message: ManagedMessage): { readonly attachments: readonly TuiManagedAttachmentManifest[]; readonly sources: readonly TuiManagedSourceManifest[] } => {
    const attachments = managedAttachments(message.attachments);
    const sources = managedSources(message.sources);
    for (const attachment of attachments) attachmentManifest.set(`${attachment.itemId}:${attachment.hash}`, attachment);
    for (const source of sources) sourceManifest.set(`${source.via}:${source.url}`, source);
    return { attachments, sources };
  };

  const emitMessage = (message: ManagedMessage): void => {
    if (stopped) return;
    const { attachments, sources } = collectMessageManifests(message);
    if (seenMessages.has(message.id)) return;
    seenMessages.add(message.id);
    handlers?.onMessage({
      id: `managed-${message.id}`,
      role: toTuiRole(message.role),
      text: message.text,
      ...(attachments.length > 0 ? { managedAttachments: attachments } : {}),
      ...(sources.length > 0 ? { managedSources: sources } : {})
    });
  };

  const applyConversation = (conversation: ManagedConversation, settle = false): void => {
    if (cancelConfirmed && conversation.status !== "canceled") return;
    if (conversation.status === "canceled") {
      cancelConfirmed = true;
      pendingSteer = undefined;
    }
    activeConversationId = conversation.id;
    runStatus = conversation.status;
    phase = conversation.phase;
    currentTool = conversation.currentTool;
    streamStalled = false;
    emitStatus({
      busy: isBusy(conversation.status, conversation.phase),
      statusLabel: statusLabel(conversation.status, conversation.phase),
      ...(settle && !isBusy(conversation.status, conversation.phase) ? { settledTurn: true } : {})
    });
  };

  const addArtifact = (artifact: ManagedArtifact): void => {
    if (activeConversationId === undefined) return;
    const href = trustedArtifactHref(baseUrl, artifact);
    artifacts.set(artifact.id, { id: artifact.id, label: artifact.name, href, sha256: artifact.sha256 });
  };

  const refreshAuthoritativeReferences = async (): Promise<void> => {
    const conversationId = activeConversationId;
    if (conversationId === undefined) return;
    const [treeResult, evidenceResult, browserResult] = await Promise.allSettled([
      Promise.resolve(client.runs.taskTree(conversationId)),
      Promise.resolve(client.runs.evidence(conversationId)),
      client.runs.browserSession === undefined ? Promise.resolve(undefined) : Promise.resolve(client.runs.browserSession(conversationId))
    ] as const);
    if (conversationId !== activeConversationId || stopped) return;
    if (treeResult.status === "fulfilled") {
      taskTree = {
        href: managedUrl(baseUrl, conversationId, "/tree"),
        label: "Task tree",
        ...(typeof treeResult.value.integrity === "string" ? { integrity: treeResult.value.integrity } : {})
      };
    }
    if (evidenceResult.status === "fulfilled") {
      evidence = {
        href: managedUrl(baseUrl, conversationId, "/evidence"),
        label: "Evidence",
        ...(typeof evidenceResult.value.verified === "boolean" ? { verified: evidenceResult.value.verified } : {}),
        ...(typeof evidenceResult.value.integrity?.hash === "string" ? { integrity: evidenceResult.value.integrity.hash } : {})
      };
    }
    if (browserResult.status === "fulfilled" && browserResult.value !== undefined) {
      browser = { href: managedUrl(baseUrl, conversationId, "/browser/session"), label: "Browser" };
    }
    emitStatus();
  };

  let societyTitle = "managed society";

  const applySocietyStreamEvent = (event: SocietyTreeStreamEvent): void => {
    if (societyRunId !== event.runId) {
      societyTreeThrottle.cancel();
      societyFold = createSocietyTreeFold();
      societyRunId = event.runId;
      societySequence = -1;
      societyRootId = undefined;
      societyPlanNodes.clear();
    }
    if (event.sequence <= societySequence) return;
    societySequence = event.sequence;
    handlers?.onSocietyEvent?.(event);
    handlers?.onSocietyBoardEvent?.(event as unknown as SocietyBoardEvent);

    const metadata = asRecord(event.metadata);
    const text = (...keys: string[]): string | undefined => {
      for (const key of keys) {
        const value = metadata?.[key];
        if (typeof value === "string" && value.length > 0) return value;
      }
      return undefined;
    };
    const at = Date.parse(event.timestamp);
    const eventAt = Number.isFinite(at) ? at : undefined;
    const memberId = text("memberId", "agentId", "taskId");
    const parentId = text("parentId");
    const ensurePlan = (nodeId: string): void => {
      if (societyPlanNodes.has(nodeId)) return;
      if (societyRootId === undefined) societyRootId = parentId ?? nodeId;
      if (parentId !== undefined && !societyPlanNodes.has(parentId)) {
        societyPlanNodes.add(parentId);
        societyFold.apply({
          kind: "plan",
          nodeId: parentId,
          title: text("goal") ?? societyTitle,
          ...(eventAt === undefined ? {} : { at: eventAt }),
        });
      }
      societyPlanNodes.add(nodeId);
      const isRoot = nodeId === societyRootId;
      societyFold.apply({
        kind: "plan",
        nodeId,
        ...(parentId === undefined ? {} : { parentId }),
        title: isRoot ? societyTitle : text("goal", "objective") ?? `subtask ${societyPlanNodes.size - 1}`,
        ...(eventAt === undefined ? {} : { at: eventAt }),
      });
    };

    ensurePlan(event.nodeId);
    societyTreeThrottle.push(societyFold);
    const emit = (societyEvent: SocietyEvent): void => {
      societyFold.apply(societyEvent);
      societyTreeThrottle.push(societyFold);
    };
    if (event.kind === "agent.task.delegated" && memberId !== undefined) {
      const objective = text("objective", "task", "subtask");
      const label = text("label", "role") ?? (/^agent-\d+-(.+)$/u.exec(memberId)?.[1] ?? memberId);
      emit({
        kind: "agent.start",
        nodeId: event.nodeId,
        agentId: memberId,
        label,
        ...(objective === undefined ? {} : { task: objective }),
        ...(eventAt === undefined ? {} : { at: eventAt }),
      });
    } else if (event.kind === "agent.task.progress" && memberId !== undefined) {
      const progress = text("text", "line", "detail");
      if (progress !== undefined) emit({ kind: "agent.delta", nodeId: event.nodeId, agentId: memberId, text: progress });
    } else if (event.kind === "agent.task.completed" && memberId !== undefined) {
      const summary = text("summary", "text", "detail");
      emit({
        kind: "agent.end",
        nodeId: event.nodeId,
        agentId: memberId,
        ok: metadata?.ok !== false && metadata?.success !== false,
        ...(summary === undefined ? {} : { summary }),
        ...(eventAt === undefined ? {} : { at: eventAt }),
      });
    } else if (event.kind === "agent.control") {
      const action = text("action", "control");
      const actor = text("actor") ?? "managed";
      const scope = text("scope") ?? (memberId === undefined ? "swarm" : "member");
      if (
        action === "paused" || action === "resumed" || action === "held" || action === "released" ||
        action === "steered" || action === "stopping" || action === "stopped" || action === "abandoned"
      ) {
        emit({
          kind: "agent.control",
          nodeId: event.nodeId,
          action,
          actor,
          scope,
          ...(memberId === undefined ? {} : { taskId: memberId }),
          reason: text("reason", "note") ?? "",
          ...(eventAt === undefined ? {} : { at: eventAt }),
        });
      }
    } else if (event.kind === "agent.mesh.message") {
      const from = text("from");
      const to = text("to");
      const content = text("content", "text");
      if (from !== undefined && to !== undefined && content !== undefined) {
        emit({ kind: "mesh", from, to, content, ...(eventAt === undefined ? {} : { at: eventAt }) });
      }
    }
  };

  const publishApproval = (approval: ManagedApproval): void => {
    if (cancelConfirmed || approval.conversationId !== activeConversationId) return;
    handlers?.onApproval({
      id: approval.id,
      command: approval.title,
      risk: approval.risk,
      ...(approval.detail !== undefined ? { factor: approval.detail } : {}),
      allowPermanent: false,
      requestedAt: new Date().toISOString(),
      ...(approval.takeover !== undefined ? { takeover: approval.takeover } : {})
    });
  };

  const handleEvent = (frame: ManagedStreamFrame): void => {
    if (stopped) return;
    const event = frame.event;
    if (event.conversationId !== activeConversationId) return;
    streamStalled = false;
    if (cancelConfirmed && (
      event.type === "approval_request" ||
      event.type === "approval_resolved" ||
      (event.type === "status" && event.status !== "canceled")
    )) return;
    const ignoreLateOutput = cancelConfirmed && (
      event.type === "message_delta" ||
      event.type === "message_complete" ||
      event.type === "activity" ||
      event.type === "activity_output"
    );
    if (ignoreLateOutput) return;

    const directSocietyEvent = event.type === "activity" ? undefined : managedSocietyEvent(event);
    if (directSocietyEvent !== undefined) {
      applySocietyStreamEvent(directSocietyEvent);
      return;
    }

    switch (event.type) {
      case "message_delta": {
        if (typeof event.delta === "string") {
          const messageId = typeof event.messageId === "string" ? event.messageId : "managed-stream";
          const prior = streamedTextByMessage.get(messageId) ?? "";
          // SSE message deltas are intentionally ephemeral, so reconnect can resend a cumulative
          // snapshot without a durable cursor. Reconcile only that first replay frame; normal
          // repeated token chunks remain valid output.
          const delta = streamReplayPending && event.delta.startsWith(prior)
            ? event.delta.slice(prior.length)
            : streamReplayPending && prior.startsWith(event.delta)
              ? ""
              : event.delta;
          streamReplayPending = false;
          streamedTextByMessage.set(messageId, `${prior}${delta}`);
          if (delta.length > 0) {
            streamedText += delta;
            handlers?.onStreamDelta(delta);
          }
        }
        break;
      }
      case "message_complete": {
        const message = asRecord(event.message);
        if (message === undefined || typeof message.id !== "string" || typeof message.text !== "string") break;
        const completed: ManagedMessage = {
          id: message.id,
          role: "agent",
          text: message.text,
          ...(Array.isArray(message.attachments) ? { attachments: message.attachments as unknown as readonly ManagedAttachmentManifest[] } : {}),
          ...(Array.isArray(message.sources) ? { sources: message.sources as unknown as readonly ManagedSourceManifest[] } : {})
        };
        if (seenMessages.has(message.id)) break;
        seenMessages.add(message.id);
        streamedTextByMessage.delete(message.id);
        if (streamedText.length > 0) {
          collectMessageManifests(completed);
          streamedText = "";
          handlers?.onStreamEnd();
          emitStatus();
        } else {
          const attachments = managedAttachments(completed.attachments);
          const sources = managedSources(completed.sources);
          collectMessageManifests(completed);
          handlers?.onMessage({
            id: `managed-${message.id}`,
            role: "assistant",
            text: message.text,
            ...(attachments.length > 0 ? { managedAttachments: attachments } : {}),
            ...(sources.length > 0 ? { managedSources: sources } : {})
          });
        }
        break;
      }
      case "activity": {
        const tool = activityTool(event);
        if (tool !== undefined) {
          // `activity_output` carries chunks before this terminal activity frame. Keep that evidence
          // on the final tool card instead of replacing it with the status-only projection.
          const prior = toolOutputs.get(tool.id);
          const next = prior?.output === undefined ? tool : { ...tool, output: prior.output };
          toolOutputs.set(next.id, next);
          handlers?.onTool(next);
          if (tool.name === "society") {
            const canonical = managedSocietyEvent(event);
            if (canonical !== undefined) {
              applySocietyStreamEvent(canonical);
            } else {
              const step = asRecord(event.step)!;
              const at = typeof event.at === "string" ? Date.parse(event.at) : Number.NaN;
              const societyEvent: SocietyEvent = {
                kind: "plan",
                nodeId: typeof step.parentId === "string" ? step.parentId : String(step.id),
                title: String(step.title),
                ...(Number.isFinite(at) ? { at } : {})
              };
              societyFold.apply(societyEvent);
              societyTreeThrottle.push(societyFold);
            }
            void refreshAuthoritativeReferences();
          }
        }
        break;
      }
      case "activity_output": {
        if (typeof event.stepId !== "string" || typeof event.chunk !== "string") break;
        const id = `managed-${event.stepId}`;
        const prior = toolOutputs.get(id) ?? { id, name: "tool", state: "running" as const };
        const next: TuiTool = { ...prior, state: "running", output: `${prior.output ?? ""}${event.chunk}` };
        toolOutputs.set(id, next);
        handlers?.onTool(next);
        break;
      }
      case "receipt": {
        const receipt = asRecord(event.receipt);
        if (receipt !== undefined && typeof receipt.id === "string") {
          handlers?.onTool({
            id: `managed-receipt-${receipt.id}`,
            name: "evidence",
            state: receipt.status === "fail" ? "failed" : "ok",
            detail: typeof receipt.kind === "string" ? receipt.kind : "receipt"
          });
        }
        break;
      }
      case "artifact": {
        const artifact = managedArtifact(event);
        if (artifact !== undefined) {
          addArtifact(artifact);
          handlers?.onTool({ id: `managed-artifact-${artifact.id}`, name: "artifact", state: "ok", detail: artifact.name, output: artifact.sha256 });
          void refreshAuthoritativeReferences();
        }
        break;
      }
      case "memory_write": {
        const memory = asRecord(event.memoryWrite);
        if (memory !== undefined && typeof memory.id === "string") {
          handlers?.onTool({
            id: `managed-memory-${memory.id}`,
            name: "memory",
            state: "ok",
            detail: typeof memory.kind === "string" ? memory.kind : "write"
          });
        }
        break;
      }
      case "cost": {
        emitStatus({
          ...(typeof event.costUsd === "number" ? { costUsd: event.costUsd, costPriced: true } : {}),
          ...(typeof event.tokens === "number" ? { outputTokens: event.tokens } : {})
        });
        break;
      }
      case "approval_request": {
        const approval = managedApproval(event);
        if (approval !== undefined) publishApproval(approval);
        break;
      }
      case "approval_resolved":
        emitSystem("managed approval resolved");
        break;
      case "status": {
        if (isManagedStatus(event.status)) {
          if (event.status === "canceled") {
            cancelConfirmed = true;
            pendingSteer = undefined;
          }
          runStatus = event.status;
          emitStatus({ busy: isBusy(event.status, phase), statusLabel: statusLabel(event.status, phase) });
          if (!isBusy(event.status, phase)) void refreshAuthoritativeReferences();
        }
        break;
      }
      case "error":
        emitSystem("managed task reported an error");
        break;
      case "done":
        if (streamedText.length > 0) {
          streamedText = "";
          handlers?.onStreamEnd();
        }
        if (runStatus !== undefined) {
          emitStatus({ busy: false, statusLabel: statusLabel(runStatus, phase), settledTurn: true });
        }
        societyTreeThrottle.cancel();
        const settledTree: SocietyTree = societyFold.snapshot();
        if (settledTree.rootId !== undefined) {
          forwardSocietyTree(settledTree);
          handlers?.onSocietyTree?.(undefined);
          societyFold = createSocietyTreeFold();
        }
        societyRunId = undefined;
        societySequence = -1;
        societyRootId = undefined;
        societyPlanNodes.clear();
        societyTreeThrottle = createSocietyTreeThrottle(forwardSocietyTree);
        void refreshAuthoritativeReferences();
        break;
    }
  };

  const attachStream = (conversationId: string): void => {
    if (stopped) return;
    stream?.stop();
    stream = new ManagedRunStream({
      streamEvents: (id, streamOptions) => client.runs.streamEvents(id, streamOptions)
    }, {
      onFrame: handleEvent,
      onCursor: (cursor) => {
        sequence = cursor;
        persistCursor();
      },
      onReconnect: ({ idle }) => {
        streamReplayPending = true;
        // A run waiting on the user's approval is quiet by design: its idle probe changes nothing on screen.
        if (idle === true && runStatus === "waiting_approval") return;
        emitStatus({
          statusLabel: streamStalled
            ? "managed task stalled; reconnecting — press esc to cancel"
            : "reconnecting managed task"
        });
      },
      onStalled: () => {
        if (runStatus === "waiting_approval") return;
        streamStalled = true;
        emitStatus({ statusLabel: "managed task stalled — press esc to cancel" });
      },
      onGap: () => emitStatus({
        statusLabel: streamStalled
          ? "managed task stalled; recovering — press esc to cancel"
          : "recovering managed task stream"
      }),
      onTerminalError: (error) => {
        if (stopped) return;
        emitSystem(safeFailure("keep the managed task stream connected", error));
        emitStatus({ statusLabel: "managed stream disconnected" });
        // A bounded reconnect failure is terminal for this managed TUI session. Let entry.tsx restore
        // alternate-screen/raw-input state instead of leaving a dead PTTY surface behind.
        handlers?.onExit();
      }
    }, options.stream);
    void stream.start(conversationId, sequence);
  };

  const attachDetail = (detail: ManagedDetail, resumeStream = isBusy(detail.conversation.status, detail.conversation.phase)): void => {
    if (stopped) return;
    applyConversation(detail.conversation);
    societyTitle = detail.messages.find((message) => message.role === "user")?.text
      ?? detail.conversation.title
      ?? "managed society";
    artifacts.clear();
    attachmentManifest.clear();
    sourceManifest.clear();
    for (const artifact of detail.artifacts) addArtifact(artifact);
    for (const message of detail.messages) {
      collectMessageManifests(message);
      emitMessage(message);
    }
    emitStatus();
    if (detail.pendingApproval !== undefined) publishApproval(detail.pendingApproval);
    persistCursor();
    if (resumeStream) attachStream(detail.conversation.id);
    void refreshAuthoritativeReferences();
  };

  const resetConversationProjection = (): void => {
    stream?.stop();
    stream = undefined;
    streamStalled = false;
    cancelConfirmed = false;
    streamReplayPending = false;
    streamedText = "";
    seenMessages.clear();
    streamedTextByMessage.clear();
    toolOutputs.clear();
    artifacts.clear();
    attachmentManifest.clear();
    sourceManifest.clear();
    pendingAttachments = [];
    pendingSteer = undefined;
    taskTree = undefined;
    evidence = undefined;
    browser = undefined;
    societyTreeThrottle.cancel();
    societyTreeThrottle = createSocietyTreeThrottle(forwardSocietyTree);
    societyFold = createSocietyTreeFold();
    societyRunId = undefined;
    societySequence = -1;
    societyRootId = undefined;
    societyPlanNodes.clear();
  };

  const transcriptFromDetail = (detail: ManagedDetail): readonly TuiMessage[] => detail.messages.map((message) => ({
    id: `managed-${message.id}`,
    role: toTuiRole(message.role),
    text: message.text,
    ...(managedAttachments(message.attachments).length > 0 ? { managedAttachments: managedAttachments(message.attachments) } : {}),
    ...(managedSources(message.sources).length > 0 ? { managedSources: managedSources(message.sources) } : {})
  }));

  const controlMatches = (action: TuiManagedControlAction, control: ManagedControlStatus): boolean => {
    if (action === "cancel" || action === "stop") return control.runStatus === "canceled";
    if (action === "pause") return control.runStatus === "active" && control.phase === "paused";
    if (action === "resume") return control.runStatus === "active" && control.phase !== "paused";
    return false;
  };

  const reconcileControl = async (conversationId: string, action: TuiManagedControlAction): Promise<TuiManagedControlResult> => {
    try {
      const control = await client.runs.controlStatus(conversationId);
      applyConversation({ id: conversationId, status: control.runStatus, ...(control.phase !== undefined ? { phase: control.phase } : {}), ...(control.currentTool !== undefined ? { currentTool: control.currentTool } : {}) }, !isBusy(control.runStatus, control.phase));
      if (controlMatches(action, control)) {
        if (action === "cancel" || action === "stop") {
          cancelConfirmed = true;
          pendingSteer = undefined;
          // Keep the authoritative confirmation in the pinned status line as well as the transcript.
          // A fullscreen viewport can clip settled cards and transcript messages above the composer;
          // the operator must still see that the requested control actually took effect.
          emitStatus({ statusLabel: `managed ${action} confirmed from authoritative status` });
        }
        return { ok: true, action, reconciled: true, note: `managed ${action} confirmed from authoritative status` };
      }
      return { ok: false, action, reconciled: true, note: `managed ${action} was not confirmed by authoritative status` };
    } catch (error) {
      return { ok: false, action, note: safeFailure(`reconcile ${action}`, error) };
    }
  };

  const controlManagedTask = async (action: TuiManagedControlAction): Promise<TuiManagedControlResult> => {
    const conversationId = activeConversationId;
    if (conversationId === undefined) return { ok: false, action, note: "no managed task is active" };
    const request = { idempotencyKey: makeIdempotencyKey(action, conversationId), maxRetries: 0 };
    if (action === "cancel") emitStatus({ statusLabel: "canceling managed task" });
    if (action === "pause") emitStatus({ statusLabel: "pausing managed task" });
    if (action === "resume") emitStatus({ statusLabel: "resuming managed task" });
    try {
      switch (action) {
        case "cancel": await client.runs.cancel(conversationId, request); break;
        case "pause": await client.runs.pause(conversationId, undefined, request); break;
        case "resume": await client.runs.resume(conversationId, undefined, request); break;
        case "stop": await client.runs.stop(conversationId, undefined, request); break;
      }
      const reconciled = await reconcileControl(conversationId, action);
      if (reconciled.ok) return reconciled;
      return { ok: true, action, note: `managed ${action} accepted; status refresh is pending` };
    } catch (error) {
      const status = errorStatus(error);
      if (status === 401 || status === 403 || status === 404) {
        cancelConfirmed = false;
        const note = safeFailure(action, error);
        emitSystem(note);
        return { ok: false, action, note };
      }
      const reconciled = await reconcileControl(conversationId, action);
      if (reconciled.ok) return reconciled;
      const note = safeFailure(action, error);
      emitSystem(note);
      return { ok: false, action, note };
    }
  };

  const controller: ChatTuiController = {
    async start(nextHandlers) {
      handlers = nextHandlers;
      stopped = false;
      emitStatus({ providerId: "managed", statusLabel: "managed daemon ready", busy: false });
      const resume = store.load();
      if (resume === undefined) return;
      try {
        const detail = await client.runs.get(resume.conversationId);
        if (stopped) return;
        sequence = resume.sequence;
        attachDetail(detail);
      } catch (error) {
        emitSystem(safeFailure("restore the managed task", error));
        emitStatus({ statusLabel: "managed task restore failed", busy: false });
      }
    },

    submit(text) {
      if (stopped) return;
      const input = text.trim();
      if (input.length === 0) return;
      const localImages = detectLocalImageAttachmentRefs(input);
      if (localImages.length > 0) {
        emitSystem(
          "managed tasks cannot read local image paths; attach the image from the managed Library, " +
          "or relaunch with --local for workspace image input"
        );
        return;
      }
      void (async () => {
        if (activeConversationId !== undefined && acceptsFollowUp(runStatus)) {
          const conversationId = activeConversationId;
          emitStatus({ busy: true, statusLabel: "sending managed instruction" });
          let request = pendingSteer;
          if (request !== undefined && (request.conversationId !== conversationId || request.input !== input)) {
            emitSystem("managed instruction delivery is still awaiting confirmation; retry the same prompt to reconcile it safely");
            emitStatus({ busy: isBusy(runStatus ?? "done", phase), statusLabel: "managed instruction awaiting confirmation" });
            return;
          }
          if (request === undefined) {
            request = {
              conversationId,
              input,
              body: {
                input,
                ...(pendingAttachments.length > 0 ? { attachments: pendingAttachments } : {})
              },
              idempotencyKey: makeIdempotencyKey("steer", conversationId)
            };
            pendingSteer = request;
          }
          const acceptSteer = (result: { readonly message: ManagedMessage }): void => {
            emitMessage(result.message);
            pendingSteer = undefined;
            pendingAttachments = [];
            emitStatus({ busy: isBusy(runStatus ?? "done", phase), statusLabel: statusLabel(runStatus ?? "done", phase) });
          };
          try {
            acceptSteer(await client.runs.steer(conversationId, request.body, { idempotencyKey: request.idempotencyKey, maxRetries: 0 }));
          } catch (error) {
            if (isKnownCreateFailure(error)) {
              pendingSteer = undefined;
              emitSystem(safeFailure("send the managed instruction", error));
              emitStatus({ statusLabel: "managed instruction was not sent" });
              return;
            }
            try {
              acceptSteer(await client.runs.steer(conversationId, request.body, { idempotencyKey: request.idempotencyKey, maxRetries: 0 }));
            } catch (retryError) {
              const knownFailure = isKnownCreateFailure(retryError);
              if (knownFailure) pendingSteer = undefined;
              emitSystem(safeFailure("send the managed instruction", retryError));
              emitStatus({ statusLabel: knownFailure ? "managed instruction was not sent" : "managed instruction awaiting confirmation" });
            }
          }
          return;
        }

        emitStatus({ busy: true, statusLabel: "starting managed task" });
        let request = pendingCreate;
        if (request !== undefined && request.input !== input) {
          emitSystem("managed task creation is still awaiting confirmation; retry the same prompt to reconcile it safely");
          emitStatus({ busy: false, statusLabel: "managed task creation awaiting confirmation" });
          return;
        }
        if (request === undefined) {
          request = {
            input,
            body: {
              input,
              metadata: { source: "tui" },
              ...(pendingAttachments.length > 0 ? { attachments: pendingAttachments } : {})
            },
            idempotencyKey: makeNewCreateIdempotencyKey()
          };
          pendingCreate = request;
        }
        try {
          const created = await client.runs.create(request.body, { idempotencyKey: request.idempotencyKey, maxRetries: 0 });
          sequence = MANAGED_STREAM_INITIAL_CURSOR;
          cancelConfirmed = false;
          streamReplayPending = false;
          streamedText = "";
          streamedTextByMessage.clear();
          emitMessage(created.firstMessage);
          attachDetail(await client.runs.get(created.conversation.id));
          pendingAttachments = [];
          emitStatus();
          pendingCreate = undefined;
        } catch (error) {
          if (isKnownCreateFailure(error)) {
            pendingCreate = undefined;
            emitSystem(safeFailure("start the managed task", error));
            emitStatus({ busy: false, statusLabel: "managed task was not started" });
            return;
          }
          try {
            // The original response may have been lost after the daemon committed. Reuse the exact
            // key and payload so the daemon can return the durable create receipt without a second run.
            const created = await client.runs.create(request.body, { idempotencyKey: request.idempotencyKey, maxRetries: 0 });
            sequence = MANAGED_STREAM_INITIAL_CURSOR;
            cancelConfirmed = false;
            streamReplayPending = false;
            streamedText = "";
            streamedTextByMessage.clear();
            emitMessage(created.firstMessage);
            attachDetail(await client.runs.get(created.conversation.id));
            pendingAttachments = [];
            emitStatus();
            pendingCreate = undefined;
          } catch (retryError) {
            const knownFailure = isKnownCreateFailure(retryError);
            if (knownFailure) pendingCreate = undefined;
            emitSystem(safeFailure("start the managed task", retryError));
            emitStatus({ busy: false, statusLabel: knownFailure ? "managed task was not started" : "managed task creation awaiting confirmation" });
          }
        }
      })();
    },

    interrupt() {
      void controlManagedTask("cancel");
    },

    controlManagedTask,

    async listSessions() {
      try {
        const seen = new Set<string>();
        const seenCursors = new Set<string>();
        const conversations: ManagedConversation[] = [];
        let cursor: string | undefined;
        do {
          const listed = await client.runs.list(cursor === undefined ? undefined : { cursor });
          for (const conversation of listed.conversations) {
            if (!seen.has(conversation.id)) {
              seen.add(conversation.id);
              conversations.push(conversation);
            }
          }
          const nextCursor = typeof listed.nextCursor === "string" && listed.nextCursor.length > 0
            ? listed.nextCursor
            : undefined;
          cursor = nextCursor !== undefined && !seenCursors.has(nextCursor) ? nextCursor : undefined;
          if (cursor !== undefined) seenCursors.add(cursor);
        } while (cursor !== undefined);
        conversations
          .sort((left, right) => (right.createdAt ?? "").localeCompare(left.createdAt ?? ""))
        const details = await Promise.all(conversations.map(async (conversation) => {
          try {
            return await client.runs.get(conversation.id);
          } catch {
            return undefined;
          }
        }));
        // A detail that failed to load gives no turn count: the row says so (never a made-up 0), so
        // the resume picker does not drop it as an empty launch.
        return conversations.map((conversation, index) => {
          const detail = details[index];
          const usage = detail?.usage ?? conversation;
          const totalTokens = typeof usage.totalTokens === "number" && Number.isSafeInteger(usage.totalTokens) && usage.totalTokens >= 0
            ? usage.totalTokens
            : typeof usage.tokens === "number" && Number.isSafeInteger(usage.tokens) && usage.tokens >= 0
              ? usage.tokens
              : undefined;
          const costUsd = typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd) && usage.costUsd >= 0
            ? usage.costUsd
            : undefined;
          const usageSummary: ChatSessionUsageSummary | undefined = totalTokens !== undefined || costUsd !== undefined
            ? {
                ...(totalTokens !== undefined ? { totalTokens } : {}),
                ...(costUsd !== undefined ? { costUsd } : {}),
                ...(typeof usage.costPriced === "boolean" ? { costPriced: usage.costPriced } : costUsd !== undefined ? { costPriced: costUsd > 0 } : {})
              }
            : undefined;
          const turns = conversation.turns ?? detail?.messages.filter((message) => message.role === "user").length ?? 0;
          const turnsUnknown = detail === undefined && conversation.turns === undefined;
          return {
            id: conversation.id,
            turns,
            ...(turnsUnknown ? { turnsUnknown: true } : {}),
            createdAt: conversation.createdAt ?? now().toISOString(),
            ...(conversation.updatedAt !== undefined ? { updatedAt: conversation.updatedAt } : {}),
            current: conversation.id === activeConversationId,
            ...(conversation.title !== undefined && conversation.title.length > 0 ? { title: conversation.title } : {}),
            ...(usageSummary !== undefined ? { usage: usageSummary } : {})
          };
        });
      } catch (error) {
        emitSystem(safeFailure("list managed sessions", error));
        return [];
      }
    },

    async loadSessionTranscript(id) {
      const detail = await client.runs.get(id);
      return transcriptFromDetail(detail);
    },

    async resumeManagedSession(id) {
      if (pendingSteer !== undefined) {
        throw new Error("A managed instruction is still awaiting confirmation.");
      }
      const detail = await client.runs.get(id);
      resetConversationProjection();
      activeConversationId = undefined;
      sequence = MANAGED_STREAM_INITIAL_CURSOR;
      attachDetail(detail);
      return transcriptFromDetail(detail);
    },

    setManagedAttachments(next) {
      if (pendingSteer !== undefined) {
        emitSystem("managed attachments are locked while instruction delivery is awaiting confirmation");
        return pendingAttachments;
      }
      pendingAttachments = normalizeAttachmentInputs(next);
      emitStatus();
      return pendingAttachments;
    },

    resolveApproval(id: string, decision: TuiApprovalDecision) {
      void (async () => {
        const conversationId = activeConversationId;
        if (conversationId === undefined) return;
        const resolved = decision === "deny" ? "deny" : "approve";
        try {
          await client.workspaceAdmin.resolveApproval(id, { decision: resolved }, {
            idempotencyKey: makeIdempotencyKey(`approval-${resolved}`, conversationId),
            maxRetries: 0
          });
          emitSystem(`managed approval ${resolved}`);
        } catch (error) {
          emitSystem(safeFailure("resolve managed approval", error));
        }
      })();
    },

    stop() {
      stopped = true;
      stream?.stop();
      handlers?.onExit();
    }
  };

  return controller;
}
