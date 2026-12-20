import path from "node:path"; import { COMPACT_SUMMARY_FENCE_HEADER, COMPACT_SUMMARY_HEADER } from "./auto-compaction.js"; import { fencedJsonString } from "@omega/memory";
import { patchDurableRunRecord, type DurableRunRecord, type DurableRunStore, type JsonObject, type JsonValue, type Message, type MessageRole, type AgentSpec } from "@omega/core";
import { parseBackgroundExecutionReceipt, type BackgroundExecutionReceipt } from "./background-execution-receipt.js";
import type { ChatPinnedContext } from "./context-files.js";
import { isChatMemoryMode, type ChatMemoryMode } from "./memory-mode.js";
import {
  parseBackgroundTaskOrigin,
  sanitizeBackgroundTaskOrigin,
  type ChatBackgroundTaskOrigin
} from "./background-task-origin.js";
import {
  normalizeTaskTreeReceiptRecords,
  type ChatTaskTreeReceiptOrigin,
  type ChatTaskTreeReceiptRecord
} from "./task-tree-receipts-tool.js";
import {
  CHAT_WORKFLOW_TURN_RECEIPT_PROTOCOL,
  type ChatWorkflowTurnReceipt
} from "./workflow-turn-receipt.js";
import {
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import { chatStyle, sectionRule } from "./theme.js";
import { replaceControlCharsWithSpaces, sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";
import { liveChatSessionRef, resolveLiveChatSessionRecordId } from "./session-switch.js";
import { ChatSessionStoreV2, type ChatSessionRecordLookup } from "./session-store-v2.js";
import { boundIdentifier, createBoundedPrefixedIdentifier } from "../identifiers.js";
import { ownField } from "../own-fields.js";
import { parseBackgroundLaneLease, type BackgroundLaneLease } from "./background-lane-lease.js";
import {
  COMPACTED_TURNS_METADATA_KEY,
  compactedTurnsOf,
  countTranscriptTurns,
  formatTranscriptTurnCount,
  isCompactionSummaryMessage,
  opensTranscriptTurn,
  validCompactedTurns,
  type TranscriptTurnCount
} from "./transcript-turns.js";
import { backgroundArrayField, backgroundObjectField } from "./background-own-fields.js"; import { CHAT_SESSION_USER_METADATA_KEY, sessionUserMatches } from "./chat-user-id.js";
import { parseLaneTranscript, type ChatBackgroundLaneTranscript } from "./lane-transcript.js"; import { parseBackgroundWorkflowRunRef, type ChatBackgroundWorkflowRunRef } from "./background-workflow-ref.js";
import { parseBackgroundScriptLaneRef, type ChatBackgroundScriptLaneRef } from "./background-script-lane.js";
import { readChatWorkspaceCatalog, registerChatWorkspace } from "./session-catalog.js";
import { pruneChatSessions } from "./session-retention.js";

/** The metadata key under which a chat session's `--session <id>` is stamped on its durable record. */
export const CHAT_SESSION_METADATA_KEY = "chatSessionId";
/** The metadata key under which a chat session's ordered turn transcript is persisted (JSON array). */
export const CHAT_TRANSCRIPT_METADATA_KEY = "transcript";
/** The metadata key for a foreground turn that was accepted but has not settled yet. */
export const CHAT_IN_FLIGHT_TURN_METADATA_KEY = "inFlightTurn";
/** Marker shown when a resumed transcript contains an assistant reply cut short by a restart. */
export const CHAT_INTERRUPTED_TURN_MARKER = "[interrupted — the assistant reply above was cut off before it finished]";

export interface ChatInFlightTurn {
  readonly input: string;
  readonly partialReply: string;
  readonly state: "running" | "interrupted";
  readonly startedAt: string;
}

/** Additive, versioned cumulative token/cost accounting for a chat session. */
export const CHAT_USAGE_ACCOUNTING_METADATA_KEY = "chatUsageAccounting" as const;
export const CHAT_USAGE_ACCOUNTING_PROTOCOL = "omega-chat-session-usage/v1" as const;
export const CHAT_USAGE_ACCOUNTING_VERSION = 1 as const;

export interface ChatUsageAccounting {
  readonly protocol: typeof CHAT_USAGE_ACCOUNTING_PROTOCOL;
  readonly version: typeof CHAT_USAGE_ACCOUNTING_VERSION;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly usd: number;
  readonly priced: boolean;
  readonly unpricedTurns: number;
  readonly unpricedReasons: readonly string[];
  /** ChatSentinel's cumulative billed totals, including thinking tokens where reported. */
  readonly billedTotalTokens: number;
  readonly billedTotalCostUsd: number;
}
/** The metadata key under which the operator-set session title (`/title`) is persisted (QA #9). */
const CHAT_SESSION_TITLE_METADATA_KEY = "sessionTitle";
/** The metadata key holding the first execution conditions used by this chat session. */
export const CHAT_SESSION_COMPOSITION_METADATA_KEY = "chatSessionComposition" as const;
export const CHAT_SESSION_COMPOSITION_PROTOCOL = "omega.chat.session-composition/v1" as const;
export const CHAT_SESSION_COMPOSITION_VERSION = 1 as const;

export type ChatSessionCompositionField = "instructions" | "model" | "tools" | "skills";

/** The replay-relevant, secret-free part of an agent spec captured when a session is created. */
export interface ChatSessionCompositionSnapshot {
  readonly protocol: typeof CHAT_SESSION_COMPOSITION_PROTOCOL;
  readonly version: typeof CHAT_SESSION_COMPOSITION_VERSION;
  readonly agent: {
    readonly id: string;
    readonly instructions: string;
    readonly model: string;
    readonly tools?: readonly string[];
    readonly toolAccess?: "all";
    readonly deniedTools?: readonly string[];
    readonly skills?: readonly string[];
  };
}

export interface ChatSessionCompositionDrift {
  readonly changed: readonly ChatSessionCompositionField[];
}

export function chatSessionCompositionSnapshot(agent: AgentSpec): ChatSessionCompositionSnapshot {
  return {
    protocol: CHAT_SESSION_COMPOSITION_PROTOCOL,
    version: CHAT_SESSION_COMPOSITION_VERSION,
    agent: {
      id: String(agent.id),
      instructions: agent.instructions,
      model: String(agent.model),
      ...(agent.tools !== undefined ? { tools: [...agent.tools].map(String) } : {}),
      ...(agent.toolAccess !== undefined ? { toolAccess: agent.toolAccess } : {}),
      ...(agent.deniedTools !== undefined ? { deniedTools: [...agent.deniedTools].map(String) } : {}),
      ...(agent.skills !== undefined ? { skills: [...agent.skills].map(String) } : {})
    }
  };
}

/** Restore a valid snapshot; malformed metadata is ignored so old sessions remain resumable. */
export function restoreChatSessionComposition(record: DurableRunRecord): ChatSessionCompositionSnapshot | undefined {
  const value = record.metadata?.[CHAT_SESSION_COMPOSITION_METADATA_KEY];
  if (value === undefined || value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const agent = raw.agent;
  if (
    raw.protocol !== CHAT_SESSION_COMPOSITION_PROTOCOL ||
    raw.version !== CHAT_SESSION_COMPOSITION_VERSION ||
    agent === null || typeof agent !== "object" || Array.isArray(agent)
  ) return undefined;
  const rawAgent = agent as Record<string, unknown>;
  if (typeof rawAgent.id !== "string" || typeof rawAgent.instructions !== "string" || typeof rawAgent.model !== "string") {
    return undefined;
  }
  const optionalNames = (field: string): string[] | undefined => {
    const candidate = rawAgent[field];
    if (candidate === undefined) return undefined;
    return Array.isArray(candidate) && candidate.every((name) => typeof name === "string") ? [...candidate] : undefined;
  };
  const tools = optionalNames("tools");
  const deniedTools = optionalNames("deniedTools");
  const skills = optionalNames("skills");
  if ((rawAgent.tools !== undefined && tools === undefined) ||
      (rawAgent.deniedTools !== undefined && deniedTools === undefined) ||
      (rawAgent.skills !== undefined && skills === undefined) ||
      (rawAgent.toolAccess !== undefined && rawAgent.toolAccess !== "all")) return undefined;
  return {
    protocol: CHAT_SESSION_COMPOSITION_PROTOCOL,
    version: CHAT_SESSION_COMPOSITION_VERSION,
    agent: {
      id: rawAgent.id,
      instructions: rawAgent.instructions,
      model: rawAgent.model,
      ...(tools !== undefined ? { tools } : {}),
      ...(rawAgent.toolAccess === "all" ? { toolAccess: "all" as const } : {}),
      ...(deniedTools !== undefined ? { deniedTools } : {}),
      ...(skills !== undefined ? { skills } : {})
    }
  };
}

/** Compare the current startup spec with the exact conditions captured at session creation. */
export function detectChatSessionCompositionDrift(
  record: DurableRunRecord,
  current: AgentSpec
): ChatSessionCompositionDrift | undefined {
  const baseline = restoreChatSessionComposition(record) ?? chatSessionCompositionSnapshot(record.agent);
  const now = chatSessionCompositionSnapshot(current);
  const changed: ChatSessionCompositionField[] = [];
  if (baseline.agent.instructions !== now.agent.instructions) changed.push("instructions");
  if (baseline.agent.model !== now.agent.model) changed.push("model");
  if (!sameOptionalNames(baseline.agent.tools, now.agent.tools) ||
      baseline.agent.toolAccess !== now.agent.toolAccess ||
      !sameOptionalNames(baseline.agent.deniedTools, now.agent.deniedTools)) changed.push("tools");
  if (!sameOptionalNames(baseline.agent.skills, now.agent.skills)) changed.push("skills");
  return changed.length > 0 ? { changed } : undefined;
}

function sameOptionalNames(left: readonly string[] | undefined, right: readonly string[] | undefined): boolean {
  return left === undefined && right === undefined ||
    left !== undefined && right !== undefined && left.length === right.length && left.every((name, index) => name === right[index]);
}
/** Longest persisted title — matches the `/title` command's own display truncation. */
const CHAT_SESSION_TITLE_MAX_LENGTH = 120;
/** How many sessions the line-mode `/sessions` list shows before deferring to `--all` (QA #18). */
export const CHAT_SESSION_LIST_DEFAULT_LIMIT = 20;
/** The metadata key under which completed background-lane artifacts are persisted for resume. */
const CHAT_BACKGROUND_ARTIFACTS_METADATA_KEY = "backgroundArtifacts";
/** The metadata key under which started background lanes are persisted for stale/resume recovery. */
const CHAT_BACKGROUND_TASKS_METADATA_KEY = "backgroundTasks";
/** The metadata key under which an attached remote realtime session is persisted for resume. */
const CHAT_REALTIME_ATTACHMENT_METADATA_KEY = "realtimeAttachment";
/** The metadata key under which pinned context metadata is persisted for resume. */
const CHAT_PINNED_CONTEXTS_METADATA_KEY = "pinnedContexts";
/** The metadata key under which full dispatch_task_tree receipts are persisted for later advance steps. */
const CHAT_TASK_TREE_RECEIPTS_METADATA_KEY = "taskTreeReceipts";
/** The metadata key under which the latest settled workflow receipt is persisted for resume. */
const CHAT_WORKFLOW_RECEIPT_METADATA_KEY = "workflowReceipt";
/** The protocol tag stamped on a chat session's durable record (provenance; reuses the run store). */
export const CHAT_SESSION_PROTOCOL = "omega-chat-session-transcript/v0";
export const CHAT_BACKGROUND_ARTIFACT_PROVENANCE_PROTOCOL = "omega-chat-team-artifact-provenance/v0" as const;

const taskTreeReceiptWritesByStore = new WeakMap<object, Map<string, Promise<unknown>>>();
const workflowReceiptWritesByStore = new WeakMap<object, Map<string, Promise<unknown>>>();

export type TaskTreeReceiptPersistStatus = "stored" | "stale-origin" | "rejected";

/** A persisted transcript turn: a minimal `{ role, content }` projection that round-trips through JSON. */
interface PersistedTranscriptMessage {
  readonly role: MessageRole;
  readonly content: string;
  /** On a `/compact` summary row: the number of turns it folded (S7). */
  readonly compactedTurns?: number; readonly author?: string;
}

interface AtomicChatSessionStore extends DurableRunStore {
  updateAtomically?: (id: string, mutate: (current: DurableRunRecord) => DurableRunRecord) => Promise<DurableRunRecord>;
  backupRecord?: (id: string) => Promise<string | undefined>;
}

const transcriptWritesByStore = new WeakMap<object, Map<string, Promise<unknown>>>();

export interface ChatSessionBackgroundArtifact {
  readonly id: string;
  readonly taskId: string;
  readonly agent: string;
  readonly scope: "read-only" | "all";
  readonly task: string;
  readonly result: string;
  readonly createdAt: string;
  readonly carriedTurns: number;
  /** Host outcome; a persisted partial artifact is not evidence of completion. */
  readonly executionStatus?: "done" | "failed";
  readonly provenance?: ChatSessionBackgroundArtifactProvenance;
  readonly origin?: ChatBackgroundTaskOrigin;
  readonly worktree?: ChatSessionBackgroundWorktree;
  readonly mergeReceipts?: readonly ChatSessionBackgroundMergeReceipt[];
  /** True when the lane ran without an isolated worktree and could only propose changes. */
  readonly artifactOnly?: boolean;
  /** Environmental reason a write-scoped lane had no worktree (e.g. `not_git_workspace`). */
  readonly worktreeUnavailableReason?: string;
}

export interface ChatSessionBackgroundArtifactProvenance {
  readonly protocol: typeof CHAT_BACKGROUND_ARTIFACT_PROVENANCE_PROTOCOL;
  readonly source: "background-lane";
  readonly session: {
    readonly id: string;
    readonly projectId: string;
    readonly durableRunRecordId: string;
  };
  readonly producer: {
    readonly parentAgentId: "omega-chat";
    readonly agentId: string;
    readonly model: string;
    readonly providerId: string;
  };
  readonly run: {
    readonly id: string;
    readonly traceId: string;
  };
  readonly execution: {
    readonly mode: "artifact-only" | "isolated-worktree";
    readonly resumed: boolean;
  };
}

export interface ChatSessionBackgroundTaskRecord {
  readonly id: string;
  readonly target: string;
  readonly task: string;
  readonly status: "running" | "done" | "failed" | "stale" | "cancelled";
  readonly startedAt: string;
  readonly carriedTurns: number;
  readonly memoryMode?: ChatMemoryMode;
  readonly completedAt?: string;
  readonly result?: string;
  readonly error?: string;
  readonly executionReceipt?: BackgroundExecutionReceipt;
  /** Process ownership for a live lane; an unexpired lease prevents another process from resuming it. */
  readonly laneLease?: BackgroundLaneLease;
  readonly artifactId?: string;
  readonly origin?: ChatBackgroundTaskOrigin;
  readonly worktree?: ChatSessionBackgroundWorktree;
  /** True when the lane ran without an isolated worktree and could only propose changes. */
  readonly artifactOnly?: boolean;
  /** Environmental reason a write-scoped lane had no worktree (e.g. `not_git_workspace`). */
  readonly worktreeUnavailableReason?: string;
  /** The lane's own capped conversation (lane-transcript.ts); never the parent chat history. */
  readonly transcript?: ChatBackgroundLaneTranscript;
  /** A saved-workflow lane's run reference (background-workflow-ref.ts). */
  readonly workflowRun?: ChatBackgroundWorkflowRunRef;
  /** The script run and journal step that own this lane's answer. */
  readonly scriptLane?: ChatBackgroundScriptLaneRef;
}

export interface ChatSessionBackgroundWorktree {
  readonly path: string;
  readonly branch: string;
  readonly baseRef: string;
  readonly createdAt: string;
  readonly status?: string;
  readonly diffStat?: string;
  readonly diffSummary?: string;
  /** The dependency work the checkout started from (F-TREE-08); absent when it started from `HEAD`. */
  readonly baseFrom?: string;
}

export interface ChatSessionBackgroundMergeReceipt {
  readonly id: string;
  readonly artifactId: string;
  readonly taskId: string;
  readonly mergedAt: string;
  readonly turn: number;
  readonly status: "applied" | "no_changes";
  readonly edits: readonly ChatSessionBackgroundMergeEdit[];
}

export interface ChatSessionBackgroundMergeEdit {
  readonly path: string;
  readonly action: "created" | "modified";
  readonly removedLines: number;
  readonly addedLines: number;
}

export interface ChatSessionRealtimeAttachment {
  readonly sessionId: string;
  readonly serverUrl: string;
  readonly attachedAt: string;
  readonly source: "operator";
  readonly serverApiKeyEnv?: string;
}

export async function resolveSessionRecord(
  store: DurableRunStore,
  agent: AgentSpec,
  sessionId: string,
  projectId: string,
  userId?: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<DurableRunRecord> {
  const existing = await findSessionRecord(store, sessionId, projectId, userId);
  let sessionRecord: DurableRunRecord;
  if (existing !== undefined) {
    sessionRecord = existing;
  } else {
    try {
      sessionRecord = await store.create({
        agent,
        input: { input: "", sessionId, workspaceId: projectId },
        metadata: {
          [CHAT_SESSION_METADATA_KEY]: sessionId,
          [CHAT_TRANSCRIPT_METADATA_KEY]: [],
          [CHAT_SESSION_COMPOSITION_METADATA_KEY]: chatSessionCompositionSnapshot(agent) as unknown as JsonValue,
          chatSessionProtocol: CHAT_SESSION_PROTOCOL,
          projectId,
          ...sessionUserMetadata(userId)
        }
      });
    } catch {
      sessionRecord = ephemeralSessionRecord(agent, sessionId, projectId, userId);
    }
  }
  // Retention runs at launch and is fail-soft: custom/in-memory stores without the maintenance
  // capability keep working, while ChatSessionStoreV2 prunes old unprotected records automatically.
  await pruneChatSessions(store, projectId, sessionId, userId, { env, records: await store.list().catch(() => [sessionRecord]) }).catch(() => undefined);
  return sessionRecord;
}

/** Find the durable record whose chat-session and project identities both match, if any. */
async function findSessionRecord(
  store: DurableRunStore,
  sessionId: string,
  projectId?: string,
  userId?: string
): Promise<DurableRunRecord | undefined> {
  // W2-10: a store that can resolve a chat session id directly (session-store-v2's index) does so
  // in O(session) when the indexed record belongs to the selected project. A shared store can
  // contain the same chatSessionId for several projects, so a foreign hit falls back to a scan.
  const lookup = (store as Partial<ChatSessionRecordLookup>).findBySessionId;
  if (typeof lookup === "function") {
    try {
      const indexed = await lookup.call(store, sessionId);
      if (
        projectId !== undefined &&
        indexed !== undefined &&
        metadataString(indexed.metadata, CHAT_SESSION_METADATA_KEY) === sessionId &&
        sessionRecordBelongsToProject(indexed, projectId) &&
        sessionRecordBelongsToUser(indexed, userId)
      ) {
        return indexed;
      }
    } catch {
      // Fall through to the authoritative list scan.
    }
  }
  let records: DurableRunRecord[];
  try {
    records = await store.list();
  } catch {
    return undefined;
  }
  const candidates = records
    .filter((record) => metadataString(record.metadata, CHAT_SESSION_METADATA_KEY) === sessionId)
    .filter((record) => projectId === undefined || sessionRecordBelongsToProject(record, projectId))
    .filter((record) => sessionRecordBelongsToUser(record, userId))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  if (projectId === undefined && distinctSessionProjectKeys(candidates).size > 1) {
    return undefined;
  }
  return candidates[0];
}

/** Find the durable record for a given chat-session id (for the TUI resume picker, SE1b). */
export function findChatSessionRecord(
  records: readonly DurableRunRecord[],
  sessionId: string,
  projectId?: string,
  userId?: string
): DurableRunRecord | undefined {
  const candidates = records.filter((record) =>
    metadataString(record.metadata, CHAT_SESSION_METADATA_KEY) === sessionId &&
    (projectId === undefined || sessionRecordBelongsToProject(record, projectId)) &&
    sessionRecordBelongsToUser(record, userId)
  );
  if (projectId === undefined && distinctSessionProjectKeys(candidates).size > 1) {
    return undefined;
  }
  return candidates[0];
}

/** Reconstruct the ordered user/assistant `Message[]` history from a durable record's transcript. */
export function restoreChatUsageAccounting(record: DurableRunRecord): ChatUsageAccounting | undefined {
  const value = record.metadata?.[CHAT_USAGE_ACCOUNTING_METADATA_KEY];
  if (value === undefined || value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (
    raw.protocol !== CHAT_USAGE_ACCOUNTING_PROTOCOL ||
    raw.version !== CHAT_USAGE_ACCOUNTING_VERSION ||
    typeof raw.inputTokens !== "number" || !Number.isSafeInteger(raw.inputTokens) || raw.inputTokens < 0 ||
    typeof raw.outputTokens !== "number" || !Number.isSafeInteger(raw.outputTokens) || raw.outputTokens < 0 ||
    typeof raw.usd !== "number" || !Number.isFinite(raw.usd) || raw.usd < 0 ||
    typeof raw.priced !== "boolean" ||
    typeof raw.unpricedTurns !== "number" || !Number.isSafeInteger(raw.unpricedTurns) || raw.unpricedTurns < 0 ||
    !Array.isArray(raw.unpricedReasons) || raw.unpricedReasons.some((reason) => typeof reason !== "string") ||
    typeof raw.billedTotalTokens !== "number" || !Number.isSafeInteger(raw.billedTotalTokens) || raw.billedTotalTokens < 0 ||
    typeof raw.billedTotalCostUsd !== "number" || !Number.isFinite(raw.billedTotalCostUsd) || raw.billedTotalCostUsd < 0
  ) return undefined;
  return {
    protocol: CHAT_USAGE_ACCOUNTING_PROTOCOL,
    version: CHAT_USAGE_ACCOUNTING_VERSION,
    inputTokens: raw.inputTokens,
    outputTokens: raw.outputTokens,
    usd: raw.usd,
    priced: raw.priced,
    unpricedTurns: raw.unpricedTurns,
    unpricedReasons: [...raw.unpricedReasons],
    billedTotalTokens: raw.billedTotalTokens,
    billedTotalCostUsd: raw.billedTotalCostUsd
  };
}

export function zeroChatUsageAccounting(): ChatUsageAccounting {
  return {
    protocol: CHAT_USAGE_ACCOUNTING_PROTOCOL,
    version: CHAT_USAGE_ACCOUNTING_VERSION,
    inputTokens: 0,
    outputTokens: 0,
    usd: 0,
    priced: false,
    unpricedTurns: 0,
    unpricedReasons: [],
    billedTotalTokens: 0,
    billedTotalCostUsd: 0
  };
}

export interface TranscriptRestoreResult {
  readonly history: Message[];
  readonly skippedEntries: number;
}

function restoreTranscriptDetails(record: DurableRunRecord): TranscriptRestoreResult {
  const raw = record.metadata?.[CHAT_TRANSCRIPT_METADATA_KEY];
  if (raw === undefined) return { history: [], skippedEntries: 0 };
  if (!Array.isArray(raw)) return { history: [], skippedEntries: 1 };
  const messages: Message[] = [];
  let skippedEntries = 0;
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      skippedEntries += 1;
      continue;
    }
    const entryObj = entry as Record<string, unknown>;
    const role = entryObj.role;
    const content = entryObj.content;
    if ((role === "user" || role === "assistant") && typeof content === "string") {
      const message: Message = { role, content: role === "user" ? fenceRestoredCompactSummary(content) : content };
      const compactedTurns = validCompactedTurns(ownField(entryObj, "compactedTurns"));
      messages.push(restoreTranscriptMessage(
        message,
        compactedTurns, ownField(entryObj, "author")));
    } else {
      skippedEntries += 1;
    }
  }
  return { history: messages, skippedEntries };
}

export function restoreTranscript(record: DurableRunRecord): Message[] {
  return restoreTranscriptDetails(record).history;
}

function isPersistedTranscriptMessage(value: unknown): value is PersistedTranscriptMessage {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return (entry.role === "user" || entry.role === "assistant") && typeof entry.content === "string";
}

function samePersistedTranscriptMessage(left: PersistedTranscriptMessage, right: PersistedTranscriptMessage): boolean {
  return left.role === right.role && left.content === right.content &&
    left.compactedTurns === right.compactedTurns && left.author === right.author;
}

export function mergePersistedTranscript(
  existing: unknown,
  incoming: readonly PersistedTranscriptMessage[]
): PersistedTranscriptMessage[] {
  const current = Array.isArray(existing)
    ? existing.filter(isPersistedTranscriptMessage)
    : [];
  const shared = Math.min(current.length, incoming.length);
  let commonPrefix = 0;
  while (commonPrefix < shared && samePersistedTranscriptMessage(current[commonPrefix]!, incoming[commonPrefix]!)) {
    commonPrefix += 1;
  }
  if (commonPrefix === current.length) return [...incoming];
  if (commonPrefix === incoming.length) return [...current];
  const incomingSuffix = incoming.slice(commonPrefix);
  const maxOverlap = Math.min(current.length - commonPrefix, incomingSuffix.length);
  for (let size = maxOverlap; size > 0; size -= 1) {
    let matches = true;
    for (let index = 0; index < size; index += 1) {
      if (!samePersistedTranscriptMessage(current[current.length - size + index]!, incomingSuffix[index]!)) {
        matches = false;
        break;
      }
    }
    if (matches) return [...current, ...incomingSuffix.slice(size)];
  }
  return [...current, ...incomingSuffix];
}

function parseInFlightTurn(value: unknown): ChatInFlightTurn | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.input !== "string" || raw.input.length === 0 ||
    typeof raw.partialReply !== "string" ||
    (raw.state !== "running" && raw.state !== "interrupted") ||
    typeof raw.startedAt !== "string" || raw.startedAt.length === 0
  ) return undefined;
  return {
    input: raw.input,
    partialReply: raw.partialReply,
    state: raw.state,
    startedAt: raw.startedAt,
  };
}

export function restoreInFlightTurn(record: DurableRunRecord): ChatInFlightTurn | undefined {
  return parseInFlightTurn(record.metadata?.[CHAT_IN_FLIGHT_TURN_METADATA_KEY]);
}

function interruptedReplyContent(partialReply: string): string {
  return partialReply.length > 0
    ? `${partialReply}\n\n${CHAT_INTERRUPTED_TURN_MARKER}`
    : CHAT_INTERRUPTED_TURN_MARKER;
}

/** Restore an in-flight foreground turn as a visible, resumable interrupted turn. */
export function restoreTranscriptWithInterruptedTurn(record: DurableRunRecord): Message[] {
  const history = restoreTranscript(record);
  const turn = restoreInFlightTurn(record);
  if (turn === undefined) return history;

  let userIndex = -1;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index];
    if (message !== undefined && message.role === "user" && typeof message.content === "string" && message.content === turn.input) {
      userIndex = index;
      break;
    }
  }
  if (userIndex < 0) {
    history.push({ role: "user", content: turn.input });
  }
  const replyStart = userIndex < 0 ? history.length - 1 : userIndex;
  const hasInterruptedReply = history.slice(replyStart + 1).some(
    (message) => message.role === "assistant"
      && typeof message.content === "string"
      && message.content.includes(CHAT_INTERRUPTED_TURN_MARKER),
  );
  if (hasInterruptedReply) return history;

  let partialIndex = -1;
  for (let index = history.length - 1; index > replyStart; index -= 1) {
    const message = history[index];
    if (message !== undefined && message.role === "assistant" && typeof message.content === "string" && message.content === turn.partialReply) {
      partialIndex = index;
      break;
    }
  }
  const partial = partialIndex >= 0 ? history[partialIndex] : undefined;
  if (partial !== undefined) {
    history[partialIndex] = {
      ...partial,
      content: interruptedReplyContent(turn.partialReply),
    };
  } else {
    history.push({ role: "assistant", content: interruptedReplyContent(turn.partialReply) });
  }
  return history;
}

/** Whether a transcript write reached the session store, and the line the turn prints when it did not. */
export interface TranscriptPersistResult {
  readonly saved: boolean;
  readonly warning?: string;
}

/** A lock or contention failure of the session store, which a short retry can get past. */
function isTransientTranscriptStoreError(error: unknown): boolean {
  if (error && typeof error === "object") {
    const code = Object.getOwnPropertyDescriptor(error, "code")?.value;
    if (code === "MEMORY_LOCK_TIMEOUT" || code === "ELOCKED" || code === "EBUSY" || code === "EAGAIN") {
      return true;
    }
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /lock.*time.*out|timed out.*lock|session store.*lock|busy/i.test(message);
}

export async function persistTranscript(
  store: DurableRunStore,
  recordId: string,
  history: readonly Message[],
  usage?: ChatUsageAccounting,
  inFlightTurn?: ChatInFlightTurn | null,
): Promise<TranscriptPersistResult> {
  // W1-12: persistence follows the LIVE session — a pre-switch record id redirects to it, so a
  // call site still holding the startup record keeps writing to the record `/resume`/`/fork`
  // switched to ("new turns save there" stays true without re-threading every seam).
  return persistTranscriptToRecord(store, resolveLiveChatSessionRecordId(store, recordId), history, usage, inFlightTurn);
}

/**
 * Write `history` to EXACTLY `recordId` — no live-session redirect at write time.
 *
 * For a checkpoint captured now and written later (the TUI's post-turn lane writes after the
 * settle frame): resolve the target with `resolveLiveChatSessionRecordId` when the snapshot is
 * taken, then write here. Resolving at write time instead would follow a `/resume` or `/fork` made
 * in between and put the previous conversation over the session the user just switched to.
 *
 * Durability is best-effort per turn: a completed turn is never failed by a checkpoint write. A lock
 * or contention failure is retried with jittered backoff, and a write that still fails comes back as
 * `{ saved: false, warning }` so the caller can say so instead of dropping the session copy silently.
 */
function serializeTranscriptWrite<T>(store: DurableRunStore, recordId: string, operation: () => Promise<T>): Promise<T> {
  let writes = transcriptWritesByStore.get(store);
  if (writes === undefined) {
    writes = new Map<string, Promise<unknown>>();
    transcriptWritesByStore.set(store, writes);
  }
  const previous = writes.get(recordId) ?? Promise.resolve();
  const current = previous.then(operation, operation);
  const settled = current.then(() => undefined, () => undefined);
  writes.set(recordId, settled);
  void settled.then(() => {
    if (writes?.get(recordId) === settled) writes.delete(recordId);
  });
  return current;
}

async function persistTranscriptOnce(
  store: DurableRunStore,
  recordId: string,
  transcript: readonly PersistedTranscriptMessage[],
  usage?: ChatUsageAccounting,
  inFlightTurn?: ChatInFlightTurn | null
): Promise<TranscriptPersistResult> {
  const atomic = store as AtomicChatSessionStore;
  let current: DurableRunRecord | undefined;
  try {
    current = await store.get(recordId);
  } catch {
    // The update below remains the source of truth for stores that cannot read before writing.
  }
  const currentRestore = current === undefined ? undefined : restoreTranscriptDetails(current);
  if (currentRestore !== undefined && currentRestore.skippedEntries > 0 && atomic.backupRecord !== undefined) {
    const backup = await atomic.backupRecord.call(store, recordId);
    if (backup === undefined) {
      return { saved: false, warning: "not saved to session transcript: malformed transcript backup failed" };
    }
  }
  const patch = (record: DurableRunRecord): DurableRunRecord => patchDurableRunRecord(record, {
    metadata: {
      [CHAT_TRANSCRIPT_METADATA_KEY]: mergePersistedTranscript(
        record.metadata?.[CHAT_TRANSCRIPT_METADATA_KEY], transcript
      ) as unknown as JsonValue,
      ...(usage !== undefined ? { [CHAT_USAGE_ACCOUNTING_METADATA_KEY]: usage as unknown as JsonValue } : {}),
      ...(inFlightTurn !== undefined ? { [CHAT_IN_FLIGHT_TURN_METADATA_KEY]: inFlightTurn as unknown as JsonValue } : {})
    }
  });
  if (atomic.updateAtomically !== undefined) {
    await atomic.updateAtomically.call(store, recordId, patch);
  } else {
    await store.update(recordId, {
      metadata: {
        [CHAT_TRANSCRIPT_METADATA_KEY]: mergePersistedTranscript(
          current?.metadata?.[CHAT_TRANSCRIPT_METADATA_KEY], transcript
        ) as unknown as JsonValue,
        ...(usage !== undefined ? { [CHAT_USAGE_ACCOUNTING_METADATA_KEY]: usage as unknown as JsonValue } : {}),
        ...(inFlightTurn !== undefined ? { [CHAT_IN_FLIGHT_TURN_METADATA_KEY]: inFlightTurn as unknown as JsonValue } : {})
      }
    });
  }
  return { saved: true };
}

export async function persistTranscriptToRecord(
  store: DurableRunStore,
  recordId: string,
  history: readonly Message[],
  usage?: ChatUsageAccounting,
  inFlightTurn?: ChatInFlightTurn | null,
): Promise<TranscriptPersistResult> {
  const transcript: PersistedTranscriptMessage[] = transcriptMessages(history);
  return serializeTranscriptWrite(store, recordId, async () => {
    const maxAttempts = 5;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        return await persistTranscriptOnce(store, recordId, transcript, usage, inFlightTurn);
      } catch (error) {
        if (attempt < maxAttempts - 1 && isTransientTranscriptStoreError(error)) {
          const backoffMs = Math.floor((60 * (attempt + 1)) * (0.5 + Math.random()));
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
          continue;
        }
        return {
          saved: false,
          warning: isTransientTranscriptStoreError(error)
            ? "not saved to session transcript: the session store is busy"
            : "not saved to session transcript: write failed"
        };
      }
    }
    return { saved: false, warning: "not saved to session transcript: the session store is busy" };
  });
}

export function restoreBackgroundArtifacts(record: DurableRunRecord): ChatSessionBackgroundArtifact[] {
  const raw = backgroundArrayField(backgroundObjectField(record, "metadata"), CHAT_BACKGROUND_ARTIFACTS_METADATA_KEY);
  if (!Array.isArray(raw)) {
    return [];
  }
  const artifacts: ChatSessionBackgroundArtifact[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const artifact = parseBackgroundArtifact(entry);
    if (artifact === undefined || seen.has(artifact.id)) {
      continue;
    }
    seen.add(artifact.id);
    artifacts.push(artifact);
  }
  return artifacts;
}

export async function persistBackgroundArtifacts(
  store: DurableRunStore,
  recordId: string,
  artifacts: readonly ChatSessionBackgroundArtifact[]
): Promise<void> {
  const normalized = normalizeBackgroundArtifacts(artifacts);
  try {
    // Deliberately NOT redirected through the live-session alias: this is a whole-list snapshot of
    // the runtime's in-memory lanes, restored from THIS record at startup. After a `/resume` switch
    // the redirect would overwrite the switched-to session's own artifacts with this session's list
    // (and orphan this session's results) — the checkpoint stays with the record it belongs to.
    await store.update(recordId, {
      metadata: { [CHAT_BACKGROUND_ARTIFACTS_METADATA_KEY]: normalized as unknown as JsonValue }
    });
  } catch {
    // Background artifact durability is best-effort; the in-session task result remains available.
  }
}

export function restoreBackgroundTaskRecords(
  record: DurableRunRecord,
  options: { readonly preserveRunning?: boolean } = {},
): ChatSessionBackgroundTaskRecord[] {
  const raw = backgroundArrayField(backgroundObjectField(record, "metadata"), CHAT_BACKGROUND_TASKS_METADATA_KEY);
  if (!Array.isArray(raw)) {
    return [];
  }
  const records: ChatSessionBackgroundTaskRecord[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const task = parseBackgroundTaskRecord(entry);
    if (task === undefined || seen.has(task.id)) {
      continue;
    }
    seen.add(task.id);
    // A persisted "running" lane belonged to a previous process. There is no live promise after
    // restart, so surface it as explicitly resumable instead of pretending it is still executing.
    // The background runtime preserves this distinction briefly to reconcile a separate settled
    // artifact checkpoint; it then converts any unproven running record to stale itself.
    records.push(task.status === "running" && !options.preserveRunning ? { ...task, status: "stale" } : task);
  }
  return records;
}

export async function persistBackgroundTaskRecords(
  store: DurableRunStore,
  recordId: string,
  records: readonly ChatSessionBackgroundTaskRecord[]
): Promise<void> {
  const normalized = normalizeBackgroundTaskRecords(records);
  try {
    // NOT alias-redirected — a session-scoped lane-list snapshot stays with the record it was
    // restored from (see persistBackgroundArtifacts): a post-`/resume` checkpoint must not erase
    // the switched-to session's own persisted lanes.
    await store.update(recordId, {
      metadata: { [CHAT_BACKGROUND_TASKS_METADATA_KEY]: normalized as unknown as JsonValue }
    });
  } catch {
    // Background task durability is best-effort; the live task list remains available in-session.
  }
}

export function restoreTaskTreeReceipts(record: DurableRunRecord): ChatTaskTreeReceiptRecord[] {
  const raw = record.metadata?.[CHAT_TASK_TREE_RECEIPTS_METADATA_KEY];
  if (!Array.isArray(raw)) {
    return [];
  }
  return normalizeTaskTreeReceiptRecords(raw);
}

export async function persistTaskTreeReceipts(
  store: DurableRunStore,
  recordId: string,
  receipts: readonly unknown[]
): Promise<void> {
  const normalized = normalizeTaskTreeReceiptRecords(receipts);
  await serializeTaskTreeReceiptWrite(store, recordId, async () => {
    await store.update(recordId, {
      metadata: { [CHAT_TASK_TREE_RECEIPTS_METADATA_KEY]: normalized as unknown as JsonValue }
    });
  }).catch(() => undefined);
}

/**
 * Persist a receipt to the immutable session/run that produced it. This intentionally never follows
 * the live-session alias: a late tool result after `/resume` belongs to its source record, not the
 * newly active session. The per-record queue read-merges first, preventing concurrent callback and
 * settlement writes from dropping one another.
 */
export async function persistTaskTreeReceiptsForOrigin(
  store: DurableRunStore,
  origin: ChatTaskTreeReceiptOrigin,
  receipts: readonly unknown[]
): Promise<TaskTreeReceiptPersistStatus> {
  const normalized = normalizeTaskTreeReceiptRecords(receipts)
    .filter((receipt) => receipt.origin === undefined || sameTaskTreeReceiptOrigin(receipt.origin, origin));
  if (normalized.length === 0) {
    return "rejected";
  }
  try {
    return await serializeTaskTreeReceiptWrite(store, origin.durableRunRecordId, async () => {
      const record = await store.get(origin.durableRunRecordId);
      if (record === undefined || metadataString(record.metadata, CHAT_SESSION_METADATA_KEY) !== origin.sessionId) {
        return "stale-origin";
      }
      const existing = restoreTaskTreeReceipts(record);
      const merged = normalizeTaskTreeReceiptRecords([...existing, ...normalized]);
      await store.update(origin.durableRunRecordId, {
        metadata: { [CHAT_TASK_TREE_RECEIPTS_METADATA_KEY]: merged as unknown as JsonValue }
      });
      return "stored";
    });
  } catch {
    return "rejected";
  }
}

function sameTaskTreeReceiptOrigin(
  left: ChatTaskTreeReceiptOrigin,
  right: ChatTaskTreeReceiptOrigin
): boolean {
  return left.sessionId === right.sessionId &&
    left.durableRunRecordId === right.durableRunRecordId &&
    left.controllerRunId === right.controllerRunId;
}

function serializeTaskTreeReceiptWrite<T>(
  store: DurableRunStore,
  recordId: string,
  write: () => Promise<T>
): Promise<T> {
  const byRecord = taskTreeReceiptWritesByStore.get(store) ?? new Map<string, Promise<unknown>>();
  taskTreeReceiptWritesByStore.set(store, byRecord);
  const previous = byRecord.get(recordId);
  const operation = (previous === undefined ? Promise.resolve() : previous.catch(() => undefined))
    .then(write);
  byRecord.set(recordId, operation);
  void operation.finally(() => {
    if (byRecord.get(recordId) === operation) {
      byRecord.delete(recordId);
    }
  });
  return operation;
}

export function restoreWorkflowReceipt(record: DurableRunRecord): ChatWorkflowTurnReceipt | undefined {
  return parseWorkflowReceipt(record.metadata?.[CHAT_WORKFLOW_RECEIPT_METADATA_KEY]);
}

function serializeWorkflowReceiptWrite<T>(
  store: DurableRunStore,
  recordId: string,
  write: () => Promise<T>,
): Promise<T> {
  const byRecord = workflowReceiptWritesByStore.get(store) ?? new Map<string, Promise<unknown>>();
  workflowReceiptWritesByStore.set(store, byRecord);
  const previous = byRecord.get(recordId);
  const operation = (previous === undefined ? Promise.resolve() : previous.catch(() => undefined))
    .then(write);
  byRecord.set(recordId, operation);
  void operation.then(
    () => { if (byRecord.get(recordId) === operation) byRecord.delete(recordId); },
    () => { if (byRecord.get(recordId) === operation) byRecord.delete(recordId); },
  );
  return operation;
}

export async function persistWorkflowReceipt(
  store: DurableRunStore,
  recordId: string,
  receipt: ChatWorkflowTurnReceipt | undefined,
  options: {
    readonly failClosed?: boolean;
    /** Runtime-owned generation guard, evaluated inside the per-record write queue. */
    readonly isCurrent?: () => boolean;
  } = {},
): Promise<void> {
  const normalized = receipt !== undefined ? parseWorkflowReceipt(receipt) : undefined;
  if (options.failClosed === true && receipt !== undefined && normalized === undefined) {
    throw new Error("Final workflow receipt could not be persisted: receipt is invalid.");
  }
  try {
    // NOT alias-redirected — same session-scoped-snapshot rule as the background lane persists:
    // a receipt settling after a `/resume` switch must not overwrite the switched-to session's
    // own persisted workflow receipt.
    await serializeWorkflowReceiptWrite(store, recordId, async () => {
      if (options.isCurrent?.() === false) return;
      await store.update(recordId, {
        metadata: {
          [CHAT_WORKFLOW_RECEIPT_METADATA_KEY]: normalized === undefined
            ? null
            : normalized as unknown as JsonValue
        }
      });
    });
  } catch (error) {
    if (options.failClosed === true) {
      throw new Error("Final workflow receipt could not be persisted.", { cause: error });
    }
    // Workflow receipt durability is best-effort; live status already has the current receipt.
  }
}

export function restoreRealtimeAttachment(record: DurableRunRecord): ChatSessionRealtimeAttachment | undefined {
  return parseRealtimeAttachment(record.metadata?.[CHAT_REALTIME_ATTACHMENT_METADATA_KEY]);
}

export async function persistRealtimeAttachment(
  store: DurableRunStore,
  recordId: string,
  attachment: ChatSessionRealtimeAttachment | undefined
): Promise<void> {
  try {
    await store.update(resolveLiveChatSessionRecordId(store, recordId), {
      metadata: {
        [CHAT_REALTIME_ATTACHMENT_METADATA_KEY]: attachment === undefined
          ? null
          : normalizeRealtimeAttachment(attachment) as unknown as JsonValue
      }
    });
  } catch {
    // Realtime attachment metadata is best-effort; the live chat state still changes.
  }
}

export function restorePinnedContexts(record: DurableRunRecord): ChatPinnedContext[] {
  const raw = record.metadata?.[CHAT_PINNED_CONTEXTS_METADATA_KEY];
  if (!Array.isArray(raw)) {
    return [];
  }
  return normalizePinnedContexts(raw);
}

export async function persistPinnedContexts(
  store: DurableRunStore,
  recordId: string,
  pinnedContexts: readonly ChatPinnedContext[]
): Promise<void> {
  try {
    await store.update(resolveLiveChatSessionRecordId(store, recordId), {
      metadata: {
        [CHAT_PINNED_CONTEXTS_METADATA_KEY]: normalizePinnedContexts(pinnedContexts) as unknown as JsonValue
      }
    });
  } catch {
    // Pinned context durability is best-effort; the live session pins remain available in-process.
  }
}

/**
 * Turns as the user sees them: each question asked, with the turns a `/compact` summary records it
 * folded counted in place of the summary row; a controller steering row is not a turn (S7).
 */
export function countTurns(history: readonly Message[]): number {
  const count = countTranscriptTurns(history);
  return count.live + count.summarized;
}

/** The operator-set title persisted on a session record, if any (trimmed, bounded). */
export function restoreSessionTitle(record: DurableRunRecord): string | undefined {
  return normalizeSessionTitle(metadataString(record.metadata, CHAT_SESSION_TITLE_METADATA_KEY));
}

/**
 * Persist (or clear, with `undefined`) the `/title` value on the session's durable record so it
 * survives a process restart and shows up in `/sessions` + the TUI session picker (QA #9).
 */
export async function persistSessionTitle(
  store: DurableRunStore,
  recordId: string,
  title: string | undefined
): Promise<void> {
  const normalized = normalizeSessionTitle(title);
  try {
    await store.update(resolveLiveChatSessionRecordId(store, recordId), {
      metadata: { [CHAT_SESSION_TITLE_METADATA_KEY]: normalized === undefined ? null : normalized }
    });
  } catch {
    // Title durability is best-effort; the live session keeps its in-memory title either way.
  }
}

function normalizeSessionTitle(title: string | undefined): string | undefined {
  const trimmed = title?.trim();
  if (trimmed === undefined || trimmed.length === 0) {
    return undefined;
  }
  return trimmed.slice(0, CHAT_SESSION_TITLE_MAX_LENGTH);
}

/**
 * Chat session ids for a project, newest-first — the SAME filter+order `formatSessionList` (and so the
 * `/sessions` display) uses. The 1-based position in this list is what `/resume <n>` resolves, so the
 * picker index and the displayed list stay consistent. Kept as a small standalone helper (not a refactor
 * of formatSessionList) to avoid changing that surface's tested output.
 */
export function orderedChatSessionIds(records: readonly DurableRunRecord[], projectId: string, userId?: string): string[] {
  return records
    .filter((record) => metadataString(record.metadata, "projectId") === projectId &&
      metadataString(record.metadata, CHAT_SESSION_METADATA_KEY) !== undefined &&
      sessionRecordBelongsToUser(record, userId))
    .slice()
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    .map((record) => metadataString(record.metadata, CHAT_SESSION_METADATA_KEY) ?? "")
    .filter((id) => id.length > 0);
}

/**
 * The resume line. `restoredTurns` is the turns present as messages; with a `TranscriptTurnCount`,
 * turns a `/compact` fold holds as a summary are named beside them (`2 turns restored, 2 summarized`).
 */
export function renderResumeMarker(sessionId: string, restoredTurns: number | TranscriptTurnCount, durableRunId: string): string {
  const count: TranscriptTurnCount = typeof restoredTurns === "number"
    ? { live: restoredTurns, summarized: 0, summaries: 0, uncountedSummaries: 0 }
    : restoredTurns;
  return (
    `  ↺ resumed session ${sessionId} · ${formatTranscriptTurnCount(count, "restored")} ` +
    `· continuing with full context (durable ${durableRunId}).\n\n`
  );
}

function ephemeralSessionRecord(agent: AgentSpec, sessionId: string, projectId: string, userId?: string): DurableRunRecord {
  const now = new Date().toISOString();
  return {
    id: `chat-ephemeral-${sessionId}`,
    agent,
    input: { input: "", sessionId, workspaceId: projectId },
    status: "running",
    sessionId,
    traceId: `chat-ephemeral-trace-${sessionId}`,
    createdAt: now,
    updatedAt: now,
    checkpoints: [],
    metadata: {
      [CHAT_SESSION_METADATA_KEY]: sessionId,
      [CHAT_TRANSCRIPT_METADATA_KEY]: [],
      [CHAT_SESSION_COMPOSITION_METADATA_KEY]: chatSessionCompositionSnapshot(agent) as unknown as JsonValue,
      chatSessionProtocol: CHAT_SESSION_PROTOCOL,
      projectId,
      ...sessionUserMetadata(userId)
    }
  };
}

function metadataString(metadata: JsonObject | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" ? value : undefined;
}

export function resolveSessionStorePath(
  args: readonly string[],
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const override = valueAfter(args, "--session-store");
  if (override !== undefined) {
    return path.resolve(workspaceRoot, override);
  }
  const chatStateDir = env.OMEGA_CHAT_STATE_DIR?.trim();
  if (chatStateDir !== undefined && chatStateDir.length > 0) {
    return path.join(path.resolve(chatStateDir), "chat-sessions.json");
  }
  return path.join(workspaceRoot, ".omega", "chat-sessions.json");
}

/**
 * W2-10 adapter — open the durable chat-session store for this workspace: the per-session-record
 * store (v2) rooted beside the legacy single-JSON path `resolveSessionStorePath` reports, migrating
 * that file's records transparently on first load (idempotent; the original is kept). It satisfies
 * the same `DurableRunStore` contract the legacy `FileDurableRunStore` did, and the fix-pass rebind
 * semantics (`/new`/`/clear` rebind, per-record alias redirects) are keyed by the returned INSTANCE
 * in session-switch.ts — so call sites swap `new FileDurableRunStore(resolveSessionStorePath(…))`
 * for this and every persist/restore helper in this module behaves identically.
 */
export function openChatSessionStore(
  args: readonly string[],
  workspaceRoot: string,
  options: { readonly notify?: (line: string) => void } = {},
  env: NodeJS.ProcessEnv = process.env
): DurableRunStore {
  const storePath = resolveSessionStorePath(args, workspaceRoot, env);
  registerChatWorkspace(workspaceRoot, storePath, env);
  return new ChatSessionStoreV2(storePath, options);
}

/** A typed, UI-friendly view of a persisted chat session (for the TUI session picker, SE1). */
export interface ChatSessionSummary {
  readonly id: string;
  readonly turns: number;
  /**
   * True when the list this row came from carries no turn count (the hosted conversation lists):
   * `turns` is then a 0 placeholder, the picker shows no count, and the row is never taken for an
   * empty launch. Rows from this project's own session store always have a real count.
   */
  readonly turnsUnknown?: boolean;
  readonly createdAt: string;
  readonly current: boolean;
  /** The operator-set `/title`, when one was persisted (QA #9). */
  readonly title?: string;
  /**
   * Last activity (TUI-B04): when the session's durable record was last written — a turn, a
   * `/title`, a checkpoint. The resume picker and `--continue` order by it.
   */
  readonly updatedAt?: string;
  /**
   * The first user message (TUI-B04), so the resume picker can say what a session was about: one
   * line, terminal control sequences removed, at most {@link CHAT_SESSION_FIRST_MESSAGE_MAX_LENGTH}
   * characters. Absent when no user turn has text. Never part of the `/sessions --json` rows.
   */
  readonly firstMessage?: string;
}

/** The longest first user message a session summary carries (the picker shows about 60 of it). */
export const CHAT_SESSION_FIRST_MESSAGE_MAX_LENGTH = 120;

/**
 * Derive session summaries for this project from durable run records — the same id/turn-count/current
 * logic `formatSessionList` uses, exposed as typed data so the TUI can render a picker. Newest first
 * (by creation; the picker reorders by last activity with `orderResumableSessions`).
 */
export function chatSessionSummaries(
  records: readonly DurableRunRecord[],
  currentProjectId: string,
  currentSessionId: string,
  userId?: string
): ChatSessionSummary[] {
  return summarizeChatSessions(records, currentSessionId, userId, (record) =>
    metadataString(record.metadata, "projectId") === currentProjectId
  );
}

/** A saved session together with the workspace that owns its local store. */
export interface ChatSessionEverywhereEntry extends ChatSessionSummary {
  readonly projectId: string;
  readonly workspaceRoot: string;
}

/** Load sessions from every workspace opened by this Omega home. Unreadable stores are skipped. */
export async function listChatSessionsEverywhere(options: {
  readonly currentProjectId?: string;
  readonly currentSessionId?: string;
  readonly currentWorkspaceRoot?: string;
  readonly userId?: string;
  readonly env?: NodeJS.ProcessEnv;
} = {}): Promise<readonly ChatSessionEverywhereEntry[]> {
  const entries: ChatSessionEverywhereEntry[] = [];
  for (const workspace of readChatWorkspaceCatalog(options.env ?? process.env)) {
    let records: readonly DurableRunRecord[];
    try {
      records = await new ChatSessionStoreV2(workspace.sessionStorePath).list();
    } catch {
      continue;
    }
    const projectIds = new Set(records
      .map((record) => metadataString(record.metadata, "projectId"))
      .filter((projectId): projectId is string => projectId !== undefined));
    for (const projectId of projectIds) {
      const summaries = summarizeChatSessions(records, "", options.userId, (record) =>
        metadataString(record.metadata, "projectId") === projectId
      );
      for (const summary of summaries) {
        entries.push({
          ...summary,
          current: workspace.workspaceRoot === options.currentWorkspaceRoot &&
            projectId === options.currentProjectId && summary.id === options.currentSessionId,
          projectId,
          workspaceRoot: workspace.workspaceRoot
        });
      }
    }
  }
  return entries.sort((left, right) =>
    (right.updatedAt ?? right.createdAt).localeCompare(left.updatedAt ?? left.createdAt)
  );
}

function summarizeChatSessions(
  records: readonly DurableRunRecord[],
  currentSessionId: string,
  userId: string | undefined,
  predicate: (record: DurableRunRecord) => boolean
): ChatSessionSummary[] {
  return records
    .filter((record) => predicate(record) &&
      metadataString(record.metadata, CHAT_SESSION_METADATA_KEY) !== undefined &&
      sessionRecordBelongsToUser(record, userId))
    .map((record) => {
      const id = metadataString(record.metadata, CHAT_SESSION_METADATA_KEY) ?? "";
      const transcript = record.metadata?.[CHAT_TRANSCRIPT_METADATA_KEY];
      const userEntries = Array.isArray(transcript)
        ? transcript.filter((entry): entry is JsonObject => entry !== null && typeof entry === "object" && !Array.isArray(entry) &&
            (entry as Record<string, unknown>).role === "user")
        : [];
      const turns = countTurns(restoreTranscript(record)); // the resume count: a /compact summary counts its turns
      const title = restoreSessionTitle(record);
      // the label is the first question asked: a `/compact` summary row or a steering row is not one.
      const questions = userEntries.filter((entry) => typeof entry["content"] === "string" && opensTranscriptTurn({ role: "user", content: entry["content"] }));
      const firstMessage = firstUserMessageLine(questions);
      return {
        id,
        turns,
        createdAt: record.createdAt,
        current: id === currentSessionId,
        ...(title !== undefined ? { title } : {}),
        updatedAt: record.updatedAt,
        ...(firstMessage !== undefined ? { firstMessage } : {})
      };
    })
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

/**
 * The first user turn with text, as one display line: escape sequences and control characters
 * removed (the text is shown in the terminal), whitespace runs collapsed, bounded.
 */
function firstUserMessageLine(userEntries: readonly JsonObject[]): string | undefined {
  for (const entry of userEntries) {
    const content = entry["content"];
    if (typeof content !== "string") {
      continue;
    }
    const line = replaceControlCharsWithSpaces(sanitizeExternalTerminalText(content)).replace(/\s+/gu, " ").trim();
    if (line.length > 0) {
      return Array.from(line).slice(0, CHAT_SESSION_FIRST_MESSAGE_MAX_LENGTH).join("");
    }
  }
  return undefined;
}

export function formatSessionList(
  records: readonly DurableRunRecord[],
  currentProjectId: string,
  currentSessionId: string,
  json: boolean,
  options: {
    readonly color?: boolean;
    readonly width?: number;
    readonly workflow?: ChatWorkflowCockpitSummary;
    /** Cap the HUMAN list at this many newest sessions (QA #18); `--all` passes undefined. JSON stays full. */
    readonly limit?: number;
    /** The chat's user: only that user's sessions are listed. */
    readonly userId?: string;
  } = {}
): string {
  const rows = chatSessionSummaries(records, currentProjectId, currentSessionId, options.userId);
  if (json) {
    return `${JSON.stringify({
      protocol: "omega-chat-sessions/v0",
      generatedAt: new Date().toISOString(),
      project: currentProjectId,
      currentSessionId,
      picker: {
        title: "Session picker",
        currentSessionId,
        count: rows.length,
        safety: {
          modelTurn: false,
          writes: false,
          readsSecrets: false,
          shell: false
        },
        actions: {
          resume: "/resume <session-id> --json",
          fork: "/fork <new-session-id> --json",
          export: "/export --json",
          handoff: "/handoff --json"
        }
      },
      // The listing's rows keep their documented fields: no last-write time, no message text.
      sessions: rows.map(({ id, turns, createdAt, current, title }) => ({
        id,
        turns,
        createdAt,
        current,
        ...(title !== undefined ? { title } : {})
      })),
      ...(options.workflow !== undefined ? { workflow: options.workflow } : {}),
      next: {
        resume: "omega chat --session <id>",
        slashResume: "/resume <session-id> --json",
        terminalResume: "omega chat --session <id>",
        inspect: "/sessions",
        fork: "/fork <new-session-id> --json",
        export: "/export --json",
        handoff: "/handoff --json"
      }
    })}\n`;
  }
  const s = chatStyle(options.color === true);
  const width = Math.min(options.width ?? 60, 60);
  if (rows.length === 0) {
    return [
      "",
      `  ${sectionRule("sessions", width, s)}`,
      ...(options.workflow !== undefined ? [`  ${s.muted(`workflow ${formatWorkflowCockpitSummary(options.workflow)}`)}`] : []),
      `  ${s.muted("no resumable sessions in this project yet — type a task to start one.")}`,
      ""
    ].join("\n");
  }
  // Newest-first; the 1-based number is exactly what `/resume <n>` resolves. QA #18: only the newest
  // `limit` rows are printed (a 1000+ session project used to dump every row); the hidden rest stays
  // reachable via `/sessions --all`, and the shown numbering still matches `/resume <n>`.
  const shownRows = options.limit !== undefined ? rows.slice(0, Math.max(1, options.limit)) : rows;
  const hiddenCount = rows.length - shownRows.length;
  const idWidth = Math.min(Math.max(...shownRows.map((row) => row.id.length)), 28);
  const numWidth = String(shownRows.length).length;
  const body = shownRows
    .map((row, index) => {
      const num = s.muted(String(index + 1).padStart(numWidth));
      const dot = row.current ? s.success("●") : s.muted("·");
      const id = row.current ? s.accent(row.id.padEnd(idWidth)) : row.id.padEnd(idWidth);
      const turns = s.muted(`${String(row.turns).padStart(3)} turns`);
      const when = s.muted(row.createdAt.slice(0, 10));
      const title = row.title !== undefined ? `  ${s.muted(truncateSessionTitle(row.title))}` : "";
      const cur = row.current ? `  ${s.success("current")}` : "";
      return `   ${num} ${dot} ${id}  ${turns}  ${when}${title}${cur}`;
    })
    .join("\n");
  return [
    "",
    `  ${sectionRule(`sessions · ${rows.length}`, width, s)}`,
    ...(options.workflow !== undefined ? [`  ${s.muted(`workflow ${formatWorkflowCockpitSummary(options.workflow)}`)}`] : []),
    body,
    ...(hiddenCount > 0
      ? [`   ${s.muted(`showing ${shownRows.length} of ${rows.length} — /sessions --all shows the full list`)}`]
      : []),
    "",
    `  ${s.muted("/resume <n>  ·  /fork <name>  ·  /export  ·  /handoff  ·  cross-session search: ask in chat (session_search)")}`,
    ""
  ].join("\n");
}

export function formatSessionListEverywhere(
  entries: readonly ChatSessionEverywhereEntry[],
  json: boolean,
  options: { readonly color?: boolean; readonly width?: number; readonly limit?: number } = {}
): string {
  if (json) {
    return `${JSON.stringify({
      protocol: "omega-chat-sessions-everywhere/v0",
      generatedAt: new Date().toISOString(),
      count: entries.length,
      sessions: entries.map(({ id, turns, createdAt, updatedAt, current, title, projectId, workspaceRoot }) => ({
        id,
        turns,
        createdAt,
        ...(updatedAt !== undefined ? { updatedAt } : {}),
        current,
        project: projectId,
        folder: workspaceRoot,
        ...(title !== undefined ? { title } : {})
      }))
    })}\n`;
  }
  const s = chatStyle(options.color === true);
  const width = Math.min(options.width ?? 72, 72);
  if (entries.length === 0) {
    return [
      "",
      `  ${sectionRule("sessions everywhere", width, s)}`,
      `  ${s.muted("no known workspaces have resumable sessions yet — open a chat in another folder to add it.")}`,
      ""
    ].join("\n");
  }
  const shown = options.limit === undefined ? entries : entries.slice(0, Math.max(1, options.limit));
  const groups = new Map<string, ChatSessionEverywhereEntry[]>();
  for (const entry of shown) {
    const key = `${entry.workspaceRoot}\\u0000${entry.projectId}`;
    const group = groups.get(key) ?? [];
    group.push(entry);
    groups.set(key, group);
  }
  const lines = ["", `  ${sectionRule(`sessions everywhere · ${entries.length}`, width, s)}`];
  for (const group of groups.values()) {
    const first = group[0]!;
    lines.push(`  ${s.accent(first.workspaceRoot)}`);
    lines.push(`    ${s.muted(`project ${first.projectId}`)}`);
    for (const entry of group) {
      const current = entry.current ? `  ${s.success("current")}` : "";
      const title = entry.title !== undefined ? `  ${s.muted(truncateSessionTitle(entry.title))}` : "";
      lines.push(`    · ${entry.id.padEnd(Math.min(Math.max(entry.id.length, 12), 28))}  ${String(entry.turns).padStart(3)} turns  ${(entry.updatedAt ?? entry.createdAt).slice(0, 10)}${title}${current}`);
    }
  }
  if (shown.length < entries.length) {
    lines.push(`  ${s.muted(`showing ${shown.length} of ${entries.length} — /sessions --everywhere --all shows the full list`)}`);
  }
  lines.push("", `  ${s.muted("Resume from a folder with: cd <folder> && omega chat --session <id>")}`, "");
  return lines.join("\n");
}

function truncateSessionTitle(title: string): string {
  return title.length <= 28 ? title : `${title.slice(0, 27)}…`;
}

export interface ChatForkResult {
  readonly ok: boolean;
  readonly sessionId: string;
  readonly durableRunId?: string;
  readonly forkedFrom: string;
  readonly turns: number;
  readonly reason?: string;
}

export async function createForkedSession(
  store: DurableRunStore,
  agent: AgentSpec,
  baseSessionId: string,
  projectId: string,
  history: readonly Message[],
  requestedSessionId: string,
  userId?: string,
  usage?: ChatUsageAccounting
): Promise<ChatForkResult> {
  const sessionId = sanitizeChatSessionId(requestedSessionId)
    ?? createBoundedPrefixedIdentifier(`fork-${sanitizeChatSessionId(baseSessionId) ?? "chat"}`, 80);
  const existing = await findSessionRecord(store, sessionId, projectId, userId);
  if (existing !== undefined) {
    return { ok: false, sessionId, forkedFrom: baseSessionId, turns: countTurns(history), reason: "session_exists" };
  }
  const baseRecord = await findSessionRecord(store, baseSessionId, projectId, userId);
  const composition = baseRecord === undefined
    ? chatSessionCompositionSnapshot(agent)
    : restoreChatSessionComposition(baseRecord) ?? chatSessionCompositionSnapshot(baseRecord.agent);
  try {
    const record = await store.create({
      agent,
      input: { input: "", sessionId, workspaceId: projectId },
      metadata: {
        [CHAT_SESSION_METADATA_KEY]: sessionId,
        [CHAT_TRANSCRIPT_METADATA_KEY]: transcriptMessages(history) as unknown as JsonValue,
        [CHAT_SESSION_COMPOSITION_METADATA_KEY]: composition as unknown as JsonValue,
        ...(usage !== undefined ? { [CHAT_USAGE_ACCOUNTING_METADATA_KEY]: usage as unknown as JsonValue } : {}),
        chatSessionProtocol: CHAT_SESSION_PROTOCOL,
        projectId,
        // W1-12 lineage: which session this fork came from, when, and at which turn — so
        // `/sessions` can render branch families and receipts can say "from X @ turn N" truthfully.
        forkedFrom: baseSessionId,
        forkedAt: new Date().toISOString(),
        forkedAtTurn: countTurns(history),
        ...sessionUserMetadata(userId)
      }
    });
    return { ok: true, sessionId, durableRunId: record.id, forkedFrom: baseSessionId, turns: countTurns(history) };
  } catch (error) {
    return {
      ok: false,
      sessionId,
      forkedFrom: baseSessionId,
      turns: countTurns(history),
      reason: (error instanceof Error ? error.message : String(error)).slice(0, 120)
    };
  }
}

function sanitizeChatSessionId(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const safe = trimmed.replace(/[^a-zA-Z0-9._:-]+/g, "-").replace(/^-+|-+$/g, "");
  return safe.length > 0 ? boundIdentifier(safe, 80) : undefined;
}

function transcriptMessages(history: readonly Message[]): PersistedTranscriptMessage[] {
  return history
    .filter((message): message is Message & { content: string } => typeof message.content === "string")
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map((message) => {
      const compactedTurns = compactedTurnsOf(message);
      return persistedTranscriptMessage(
        message,
        compactedTurns);
    });
}

function normalizeBackgroundArtifacts(
  artifacts: readonly ChatSessionBackgroundArtifact[]
): ChatSessionBackgroundArtifact[] {
  const normalized: ChatSessionBackgroundArtifact[] = [];
  const seen = new Set<string>();
  for (const artifact of artifacts) {
    if (seen.has(artifact.id)) {
      continue;
    }
    seen.add(artifact.id);
    const worktree = parseBackgroundWorktree(ownField(artifact, "worktree"));
    const mergeReceipts = parseBackgroundMergeReceipts(backgroundArrayField(artifact, "mergeReceipts"));
    const normalizedArtifact: ChatSessionBackgroundArtifact = {
      id: artifact.id,
      taskId: artifact.taskId,
      agent: artifact.agent,
      scope: artifact.scope,
      task: artifact.task,
      result: artifact.result,
      createdAt: artifact.createdAt,
      carriedTurns: normalizeNonNegativeInt(artifact.carriedTurns)
    };
    const provenance = artifact.provenance !== undefined
      ? normalizeBackgroundArtifactProvenance(artifact.provenance)
      : undefined;
    const origin = artifact.origin !== undefined
      ? sanitizeBackgroundTaskOrigin(artifact.origin)
      : undefined;
    normalized.push({
      ...normalizedArtifact,
      ...(artifact.executionStatus !== undefined ? { executionStatus: artifact.executionStatus } : {}),
      ...(provenance !== undefined ? { provenance } : {}),
      ...(origin !== undefined ? { origin } : {}),
      ...(worktree !== undefined ? { worktree } : {}),
      ...(mergeReceipts !== undefined ? { mergeReceipts } : {}),
      ...(artifact.artifactOnly === true ? { artifactOnly: true } : {}),
      ...(artifact.worktreeUnavailableReason !== undefined
        ? { worktreeUnavailableReason: artifact.worktreeUnavailableReason }
        : {})
    });
  }
  return normalized;
}

function parseBackgroundArtifact(value: unknown): ChatSessionBackgroundArtifact | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  const id = stringField(entry, "id");
  const taskId = stringField(entry, "taskId");
  const agent = stringField(entry, "agent");
  const scope = scopeField(entry, "scope");
  const task = stringField(entry, "task");
  const result = stringField(entry, "result");
  const createdAt = stringField(entry, "createdAt");
  const carriedTurns = numberField(entry, "carriedTurns");
  const provenance = parseBackgroundArtifactProvenance(entry.provenance);
  const origin = parseBackgroundTaskOrigin(entry.origin);
  const worktree = parseBackgroundWorktree(ownField(entry, "worktree"));
  const mergeReceipts = parseBackgroundMergeReceipts(backgroundArrayField(entry, "mergeReceipts"));
  const worktreeUnavailableReason = stringField(entry, "worktreeUnavailableReason");
  const executionStatus = entry.executionStatus;
  if (
    id === undefined ||
    taskId === undefined ||
    agent === undefined ||
    scope === undefined ||
    task === undefined ||
    result === undefined ||
    createdAt === undefined ||
    (entry.origin !== undefined && origin === undefined) ||
    (executionStatus !== undefined && executionStatus !== "done" && executionStatus !== "failed")
  ) {
    return undefined;
  }
  return {
    id,
    taskId,
    agent,
    scope,
    task,
    result,
    createdAt,
    carriedTurns: carriedTurns === undefined ? 0 : normalizeNonNegativeInt(carriedTurns),
    ...(executionStatus !== undefined ? { executionStatus } : {}),
    ...(provenance !== undefined ? { provenance } : {}),
    ...(origin !== undefined ? { origin } : {}),
    ...(worktree !== undefined ? { worktree } : {}),
    ...(mergeReceipts !== undefined ? { mergeReceipts } : {}),
    ...(booleanField(entry, "artifactOnly") === true ? { artifactOnly: true } : {}),
    ...(worktreeUnavailableReason !== undefined ? { worktreeUnavailableReason } : {})
  };
}

function normalizeBackgroundArtifactProvenance(
  provenance: ChatSessionBackgroundArtifactProvenance
): ChatSessionBackgroundArtifactProvenance | undefined {
  return parseBackgroundArtifactProvenance(provenance);
}

function parseBackgroundArtifactProvenance(value: unknown): ChatSessionBackgroundArtifactProvenance | undefined {
  const entry = objectRecord(value);
  if (entry === undefined) {
    return undefined;
  }
  const session = objectRecord(entry.session);
  const producer = objectRecord(entry.producer);
  const run = objectRecord(entry.run);
  const execution = objectRecord(entry.execution);
  if (
    entry.protocol !== CHAT_BACKGROUND_ARTIFACT_PROVENANCE_PROTOCOL ||
    entry.source !== "background-lane" ||
    session === undefined ||
    producer === undefined ||
    run === undefined ||
    execution === undefined
  ) {
    return undefined;
  }
  const sessionId = stringField(session, "id");
  const projectId = stringField(session, "projectId");
  const durableRunRecordId = stringField(session, "durableRunRecordId");
  const parentAgentId = producer.parentAgentId === "omega-chat" ? "omega-chat" : undefined;
  const agentId = stringField(producer, "agentId");
  const model = stringField(producer, "model");
  const providerId = stringField(producer, "providerId");
  const runId = stringField(run, "id");
  const traceId = stringField(run, "traceId");
  const mode = executionModeField(execution, "mode");
  const resumed = booleanField(execution, "resumed");
  if (
    sessionId === undefined ||
    projectId === undefined ||
    durableRunRecordId === undefined ||
    parentAgentId === undefined ||
    agentId === undefined ||
    model === undefined ||
    providerId === undefined ||
    runId === undefined ||
    traceId === undefined ||
    mode === undefined ||
    resumed === undefined
  ) {
    return undefined;
  }
  return {
    protocol: CHAT_BACKGROUND_ARTIFACT_PROVENANCE_PROTOCOL,
    source: "background-lane",
    session: { id: sessionId, projectId, durableRunRecordId },
    producer: { parentAgentId, agentId, model, providerId },
    run: { id: runId, traceId },
    execution: { mode, resumed }
  };
}

function normalizeBackgroundTaskRecords(
  records: readonly ChatSessionBackgroundTaskRecord[]
): ChatSessionBackgroundTaskRecord[] {
  const normalized: ChatSessionBackgroundTaskRecord[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    if (seen.has(record.id)) {
      continue;
    }
    seen.add(record.id);
    const origin = record.origin !== undefined
      ? sanitizeBackgroundTaskOrigin(record.origin)
      : undefined;
    const executionReceipt = parseBackgroundExecutionReceipt(record.executionReceipt);
    const laneLease = parseBackgroundLaneLease(ownField(record, "laneLease"));
    const worktree = parseBackgroundWorktree(ownField(record, "worktree"));
    const transcript = parseLaneTranscript(ownField(record, "transcript"));
    const workflowRun = parseBackgroundWorkflowRunRef(ownField(record, "workflowRun"));
    const scriptLane = parseBackgroundScriptLaneRef(ownField(record, "scriptLane"));
    const persistedMemoryMode = ownField(record, "memoryMode");
    const memoryMode: ChatMemoryMode | undefined = isChatMemoryMode(persistedMemoryMode) ? persistedMemoryMode : undefined;
    normalized.push({
      id: record.id,
      target: record.target,
      task: record.task,
      status: record.status,
      startedAt: record.startedAt,
      carriedTurns: normalizeNonNegativeInt(record.carriedTurns),
      ...(memoryMode !== undefined ? { memoryMode } : {}),
      ...(record.completedAt !== undefined ? { completedAt: record.completedAt } : {}),
      ...(record.result !== undefined ? { result: record.result } : {}),
      ...(record.error !== undefined ? { error: record.error } : {}),
      ...(executionReceipt !== undefined ? { executionReceipt } : {}),
      ...(laneLease !== undefined ? { laneLease } : {}),
      ...(record.artifactId !== undefined ? { artifactId: record.artifactId } : {}),
      ...(origin !== undefined ? { origin } : {}),
      ...(worktree !== undefined ? { worktree } : {}),
      ...(record.artifactOnly === true ? { artifactOnly: true } : {}),
      ...(record.worktreeUnavailableReason !== undefined
        ? { worktreeUnavailableReason: record.worktreeUnavailableReason }
        : {}),
      ...(transcript !== undefined ? { transcript } : {}),
      ...(workflowRun !== undefined ? { workflowRun } : {}),
      ...(scriptLane !== undefined ? { scriptLane } : {})
    });
  }
  return normalized;
}

function parseBackgroundTaskRecord(value: unknown): ChatSessionBackgroundTaskRecord | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  const id = stringField(entry, "id");
  const target = stringField(entry, "target");
  const task = stringField(entry, "task");
  const status = taskStatusField(entry, "status");
  const startedAt = stringField(entry, "startedAt");
  const carriedTurns = numberField(entry, "carriedTurns");
  const completedAt = stringField(entry, "completedAt");
  const result = stringField(entry, "result");
  const error = stringField(entry, "error");
  const executionReceipt = parseBackgroundExecutionReceipt(entry.executionReceipt);
  const laneLease = parseBackgroundLaneLease(ownField(entry, "laneLease"));
  const artifactId = stringField(entry, "artifactId");
  const origin = parseBackgroundTaskOrigin(entry.origin);
  const invalidOrigin = entry.origin !== undefined && origin === undefined;
  const worktree = parseBackgroundWorktree(ownField(entry, "worktree"));
  const worktreeUnavailableReason = stringField(entry, "worktreeUnavailableReason");
  const transcript = parseLaneTranscript(ownField(entry, "transcript"));
  const workflowRun = parseBackgroundWorkflowRunRef(ownField(entry, "workflowRun"));
  const scriptLane = parseBackgroundScriptLaneRef(ownField(entry, "scriptLane"));
  const persistedMemoryMode = ownField(entry, "memoryMode");
  const memoryMode: ChatMemoryMode | undefined = isChatMemoryMode(persistedMemoryMode) ? persistedMemoryMode : undefined;
  if (
    id === undefined ||
    target === undefined ||
    task === undefined ||
    status === undefined ||
    startedAt === undefined
  ) {
    return undefined;
  }
  return {
    id,
    target,
    task,
    status: invalidOrigin && status === "running" ? "stale" : status,
    startedAt,
    carriedTurns: carriedTurns === undefined ? 0 : normalizeNonNegativeInt(carriedTurns),
    ...(memoryMode !== undefined ? { memoryMode } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(result !== undefined ? { result } : {}),
    ...(error !== undefined ? { error } : invalidOrigin
      ? { error: "Persisted task origin is invalid; completion and retry cannot be verified." } : {}),
    ...(executionReceipt !== undefined ? { executionReceipt } : {}),
    ...(laneLease !== undefined ? { laneLease } : {}),
    ...(artifactId !== undefined ? { artifactId } : {}),
    ...(origin !== undefined ? { origin } : {}),
    ...(worktree !== undefined ? { worktree } : {}),
    ...(booleanField(entry, "artifactOnly") === true ? { artifactOnly: true } : {}),
    ...(worktreeUnavailableReason !== undefined ? { worktreeUnavailableReason } : {}),
    ...(transcript !== undefined ? { transcript } : {}),
    ...(workflowRun !== undefined ? { workflowRun } : {}),
    ...(scriptLane !== undefined ? { scriptLane } : {})
  };
}

function parseWorkflowReceipt(value: unknown): ChatWorkflowTurnReceipt | undefined {
  const entry = objectRecord(value);
  if (entry === undefined || entry.protocol !== CHAT_WORKFLOW_TURN_RECEIPT_PROTOCOL) {
    return undefined;
  }
  const routeMode = stringField(entry, "routeMode");
  const source = stringField(entry, "source");
  const classifier = objectRecord(entry.classifier);
  const execution = objectRecord(entry.execution);
  const taskTree = objectRecord(execution?.taskTree);
  if (
    routeMode === undefined ||
    source === undefined ||
    classifier === undefined ||
    execution === undefined ||
    taskTree === undefined ||
    booleanField(execution, "modelTurn") !== true ||
    typeof classifier.route !== "string" ||
    typeof classifier.reason !== "string" ||
    typeof classifier.signalCount !== "number" ||
    !Array.isArray(classifier.signals) ||
    typeof taskTree.expected !== "boolean" ||
    typeof taskTree.toolCalled !== "boolean"
  ) {
    return undefined;
  }
  return entry as unknown as ChatWorkflowTurnReceipt;
}

function normalizeRealtimeAttachment(attachment: ChatSessionRealtimeAttachment): ChatSessionRealtimeAttachment {
  return {
    sessionId: attachment.sessionId,
    serverUrl: attachment.serverUrl.replace(/\/+$/, ""),
    attachedAt: attachment.attachedAt,
    source: "operator",
    ...(attachment.serverApiKeyEnv !== undefined ? { serverApiKeyEnv: attachment.serverApiKeyEnv } : {})
  };
}

function parseRealtimeAttachment(value: unknown): ChatSessionRealtimeAttachment | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  const sessionId = stringField(entry, "sessionId");
  const serverUrl = stringField(entry, "serverUrl");
  const attachedAt = stringField(entry, "attachedAt");
  const source = entry.source === "operator" ? "operator" : undefined;
  const serverApiKeyEnv = stringField(entry, "serverApiKeyEnv");
  if (sessionId === undefined || serverUrl === undefined || attachedAt === undefined || source === undefined) {
    return undefined;
  }
  return {
    sessionId,
    serverUrl: serverUrl.replace(/\/+$/, ""),
    attachedAt,
    source,
    ...(serverApiKeyEnv !== undefined ? { serverApiKeyEnv } : {})
  };
}

function parseBackgroundWorktree(value: unknown): ChatSessionBackgroundWorktree | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  const worktreePath = backgroundStringField(entry, "path");
  const branch = backgroundStringField(entry, "branch");
  const baseRef = backgroundStringField(entry, "baseRef");
  const createdAt = backgroundStringField(entry, "createdAt");
  if (worktreePath === undefined || branch === undefined || baseRef === undefined || createdAt === undefined) {
    return undefined;
  }
  const status = backgroundStringField(entry, "status");
  const diffStat = backgroundStringField(entry, "diffStat");
  const diffSummary = backgroundStringField(entry, "diffSummary");
  const baseFrom = backgroundStringField(entry, "baseFrom");
  return {
    path: worktreePath,
    branch,
    baseRef,
    createdAt,
    ...(status !== undefined ? { status } : {}),
    ...(diffStat !== undefined ? { diffStat } : {}),
    ...(diffSummary !== undefined ? { diffSummary } : {}),
    ...(baseFrom !== undefined ? { baseFrom } : {})
  };
}

function parseBackgroundMergeReceipts(value: unknown): ChatSessionBackgroundMergeReceipt[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const receipts: ChatSessionBackgroundMergeReceipt[] = [];
  for (const item of value) {
    const receipt = parseBackgroundMergeReceipt(item);
    if (receipt !== undefined) {
      receipts.push(receipt);
    }
  }
  return receipts;
}

function parseBackgroundMergeReceipt(value: unknown): ChatSessionBackgroundMergeReceipt | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  const id = backgroundStringField(entry, "id");
  const artifactId = backgroundStringField(entry, "artifactId");
  const taskId = backgroundStringField(entry, "taskId");
  const mergedAt = backgroundStringField(entry, "mergedAt");
  const turn = ownField(entry, "turn");
  const status = ownField(entry, "status");
  const edits = parseBackgroundMergeEdits(backgroundArrayField(entry, "edits"));
  if (id === undefined || artifactId === undefined || taskId === undefined || mergedAt === undefined ||
    typeof turn !== "number" || !Number.isFinite(turn) || (status !== "applied" && status !== "no_changes")) {
    return undefined;
  }
  return {
    id,
    artifactId,
    taskId,
    mergedAt,
    turn: normalizeNonNegativeInt(turn),
    status,
    edits
  };
}

function parseBackgroundMergeEdits(value: unknown): ChatSessionBackgroundMergeEdit[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const edits: ChatSessionBackgroundMergeEdit[] = [];
  for (const item of value) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const entry = item as Record<string, unknown>;
    const editPath = backgroundStringField(entry, "path");
    const action = ownField(entry, "action");
    const removedLines = ownField(entry, "removedLines");
    const addedLines = ownField(entry, "addedLines");
    if (editPath === undefined || (action !== "created" && action !== "modified") ||
      typeof removedLines !== "number" || !Number.isFinite(removedLines) ||
      typeof addedLines !== "number" || !Number.isFinite(addedLines)) {
      continue;
    }
    edits.push({
      path: editPath,
      action,
      removedLines: normalizeNonNegativeInt(removedLines),
      addedLines: normalizeNonNegativeInt(addedLines)
    });
  }
  return edits;
}

function normalizeNonNegativeInt(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.trunc(value));
}

function backgroundStringField(entry: object, key: string): string | undefined {
  const value = ownField(entry, key);
  return typeof value === "string" ? value : undefined;
}

function stringField(entry: Record<string, unknown>, key: string): string | undefined {
  const value = entry[key];
  return typeof value === "string" ? value : undefined;
}

function numberField(entry: Record<string, unknown>, key: string): number | undefined {
  const value = entry[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanField(entry: Record<string, unknown>, key: string): boolean | undefined {
  const value = entry[key];
  return typeof value === "boolean" ? value : undefined;
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function scopeField(entry: Record<string, unknown>, key: string): "read-only" | "all" | undefined {
  const value = entry[key];
  return value === "read-only" || value === "all" ? value : undefined;
}

function executionModeField(entry: Record<string, unknown>, key: string): "artifact-only" | "isolated-worktree" | undefined {
  const value = entry[key];
  return value === "artifact-only" || value === "isolated-worktree" ? value : undefined;
}

function taskStatusField(entry: Record<string, unknown>, key: string): "running" | "done" | "failed" | "stale" | "cancelled" | undefined {
  const value = entry[key];
  return value === "running" || value === "done" || value === "failed" || value === "stale" || value === "cancelled" ? value : undefined;
}

function normalizePinnedContexts(raw: readonly unknown[]): ChatPinnedContext[] {
  const pins: ChatPinnedContext[] = [];
  for (const entry of raw) {
    const pin = parsePinnedContext(entry);
    if (pin === undefined) {
      continue;
    }
    const existingIndex = pins.findIndex((item) => item.path === pin.path);
    if (existingIndex >= 0) {
      pins.splice(existingIndex, 1, pin);
    } else {
      pins.push(pin);
    }
  }
  return pins;
}

function parsePinnedContext(entry: unknown): ChatPinnedContext | undefined {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    return undefined;
  }
  const obj = entry as Record<string, unknown>;
  const pathValue = obj.path;
  const modeValue = obj.mode;
  const addedAtValue = obj.addedAt;
  if (typeof pathValue !== "string" || pathValue.trim().length === 0 || pathValue.includes("\0")) {
    return undefined;
  }
  if (modeValue !== "editable" && modeValue !== "read-only") {
    return undefined;
  }
  if (typeof addedAtValue !== "string" || addedAtValue.trim().length === 0) {
    return undefined;
  }
  return {
    path: pathValue,
    mode: modeValue,
    addedAt: addedAtValue
  };
}

export function formatForkReceipt(
  result: ChatForkResult,
  json: boolean,
  options: { readonly workflow?: ChatWorkflowCockpitSummary; readonly switched?: boolean } = {}
): string {
  const receipt = {
    ...result,
    // W1-12: `switched: true` is claimed ONLY when the caller actually rebound the live session.
    ...(options.switched === true ? { switched: true } : {}),
    ...(options.workflow !== undefined ? { workflow: options.workflow } : {})
  };
  if (json) {
    return `${JSON.stringify({ fork: receipt })}\n`;
  }
  if (!result.ok) {
    return [
      "",
      `  Could not fork to ${result.sessionId}: ${result.reason ?? "unknown error"}.`,
      ...(options.workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(options.workflow)}`] : []),
      ""
    ].join("\n");
  }
  if (options.switched === true) {
    return [
      "",
      `  ⑂ forked into ${result.sessionId} and switched · lineage recorded (from ${result.forkedFrom} @ turn ${result.turns})`,
      `  Forked ${result.turns} turn(s); new turns save in ${result.sessionId}.`,
      ...(options.workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(options.workflow)}`] : []),
      `  Resume with: omega chat --session ${result.sessionId}`,
      ""
    ].join("\n");
  }
  return [
    "",
    `  Forked ${result.turns} turn(s) from ${result.forkedFrom} into ${result.sessionId}.`,
    ...(options.workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(options.workflow)}`] : []),
    `  Resume with: omega chat --session ${result.sessionId}`,
    ""
  ].join("\n");
}

export async function updateSessionMetadata(store: DurableRunStore, recordId: string, metadata: JsonObject): Promise<void> {
  try {
    await store.update(resolveLiveChatSessionRecordId(store, recordId), { metadata });
  } catch {
    // Best-effort metadata: the live session state has already changed.
  }
}

export type ChatSessionLoadResult =
  | {
      readonly ok: true;
      readonly history: readonly Message[];
      /** The durable record backing the loaded session — the rebind target for a real `/resume` switch (W1-12). */
      readonly recordId: string;
      /** Durable task-tree receipts carried by the loaded session, so resume keeps parked work continuable. */
      readonly taskTreeReceipts: readonly ChatTaskTreeReceiptRecord[];
      /** The loaded session's persisted `/title`, if any — restored on `/resume` (QA #9). */
      readonly title?: string;
      /** Additive cumulative token/cost accounting; malformed or absent metadata is ignored. */
      readonly usage?: ChatUsageAccounting;
      /** Number of transcript rows discarded during restore; the original is backed up before writes. */
      readonly skippedTranscriptEntries?: number;
    }
  | { readonly ok: false };

export async function loadSessionTranscript(
  store: DurableRunStore,
  sessionId: string,
  projectId?: string,
  userId?: string
): Promise<ChatSessionLoadResult> {
  const boundProjectId = projectId === undefined ? await boundSessionProjectId(store) : undefined;
  if (boundProjectId === null) {
    return { ok: false };
  }
  const selectedProjectId = projectId ?? boundProjectId;
  const record = await findSessionRecord(store, sessionId, selectedProjectId, userId);
  if (record === undefined) {
    return { ok: false };
  }
  const title = restoreSessionTitle(record);
  const usage = restoreChatUsageAccounting(record);
  const restored = restoreTranscriptDetails(record);
  if (restored.skippedEntries > 0) {
    const backupRecord = (store as AtomicChatSessionStore).backupRecord;
    if (backupRecord !== undefined) {
      await backupRecord.call(store, record.id).catch(() => undefined);
    }
  }
  return {
    ok: true,
    history: restored.history,
    recordId: record.id,
    taskTreeReceipts: restoreTaskTreeReceipts(record),
    ...(title !== undefined ? { title } : {}),
    ...(usage !== undefined ? { usage } : {}),
    ...(restored.skippedEntries > 0 ? { skippedTranscriptEntries: restored.skippedEntries } : {})
  };
}

async function boundSessionProjectId(store: DurableRunStore): Promise<string | null | undefined> {
  const live = liveChatSessionRef(store);
  if (live === undefined) {
    return undefined;
  }
  try {
    const record = await store.get(live.recordId);
    return record === undefined ? null : sessionRecordProjectId(record) ?? null;
  } catch {
    return null;
  }
}

function sessionRecordBelongsToProject(record: DurableRunRecord, projectId: string): boolean {
  const projectIds = sessionRecordProjectIds(record);
  return projectIds.length > 0 && projectIds.every((candidate) => candidate === projectId);
}

function sessionRecordProjectId(record: DurableRunRecord): string | undefined {
  const projectIds = sessionRecordProjectIds(record);
  return projectIds.length === 1 ? projectIds[0] : undefined;
}

function sessionRecordProjectIds(record: DurableRunRecord): string[] {
  const metadataProjectId = metadataString(record.metadata, "projectId");
  const inputProjectId = record.input.workspaceId;
  return [...new Set([metadataProjectId, inputProjectId].filter((value): value is string => value !== undefined))];
}

function distinctSessionProjectKeys(records: readonly DurableRunRecord[]): Set<string> {
  return new Set(records.map((record) => {
    const projectIds = sessionRecordProjectIds(record);
    return projectIds.length === 0 ? "none:" : `ids:${projectIds.slice().sort().join("\u0000")}`;
  }));
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  const value = index >= 0 ? args[index + 1] : undefined;
  return value !== undefined && !value.startsWith("--") ? value : undefined;
}

// At the end so that no cited line above moves. A chat summary is model-written. One an older release stored without the
// fence (the anti-stale header, a line break and the raw text) is fenced here, when the transcript is restored, however it
// was stored: the header, the fence header and the text as one JSON string. Text that opens with the header and the fence
// header followed by exactly one JSON string is fenced already: its decoded text is re-encoded once, so it is not fenced
// twice. Any other message passes as it is.
function fenceRestoredCompactSummary(content: string): string {
  const lead = `${COMPACT_SUMMARY_HEADER}\n`;
  if (!content.startsWith(lead)) return content;
  const rest = content.slice(lead.length), fence = `${COMPACT_SUMMARY_FENCE_HEADER}\n`;
  const decoded = rest.startsWith(fence) ? oneJsonString(rest.slice(fence.length)) : undefined;
  return `${COMPACT_SUMMARY_HEADER}\n${COMPACT_SUMMARY_FENCE_HEADER}\n${fencedJsonString(decoded ?? rest)}`;
}

function oneJsonString(text: string): string | undefined {
  if (!text.startsWith("\"") || !text.endsWith("\"")) return undefined;
  try { const value: unknown = JSON.parse(text); return typeof value === "string" ? value : undefined; } catch { return undefined; }
}

/** a saved session is admitted only to a chat naming the same user (both absent counting as equal). */
function sessionRecordBelongsToUser(record: DurableRunRecord, userId: string | undefined): boolean {
  return sessionUserMatches(metadataString(record.metadata, CHAT_SESSION_USER_METADATA_KEY), userId);
}

/** The user metadata a new session record carries; empty for a chat with no user. */
function sessionUserMetadata(userId: string | undefined): JsonObject {
  return userId !== undefined && userId.length > 0 ? { [CHAT_SESSION_USER_METADATA_KEY]: userId } : {};
}

// ---- (creation-time turn author): appended so no line above moves ----

/** Message-metadata key holding the user id that created a chat user turn. */
export const CHAT_TURN_AUTHOR_METADATA_KEY = "omegaTurnAuthor";

/** Stamp the chat's user id on a newly created USER message; leave assistant messages and userless chats untouched. */
export function withChatTurnAuthor(message: Message, userId: string | undefined): Message {
  if (message.role !== "user" || userId === undefined || userId.length === 0) return message;
  return {
    ...message,
    metadata: { ...(message.metadata ?? {}), [CHAT_TURN_AUTHOR_METADATA_KEY]: userId }
  };
}

/** The creation-time author recorded on a chat message's own metadata, when present. */
export function chatTurnAuthorOf(message: Message): string | undefined {
  if (message.metadata === undefined || message.metadata === null || typeof message.metadata !== "object") return undefined;
  return validTurnAuthor(ownField(message.metadata, CHAT_TURN_AUTHOR_METADATA_KEY));
}

function validTurnAuthor(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function restoreTranscriptMessage(message: Message, compactedTurns: number | undefined, rawAuthor: unknown): Message {
  const hasCompacted = compactedTurns !== undefined && isCompactionSummaryMessage(message);
  const author = validTurnAuthor(rawAuthor);
  if (!hasCompacted && author === undefined) return message;
  return {
    ...message,
    metadata: {
      ...(hasCompacted ? { [COMPACTED_TURNS_METADATA_KEY]: compactedTurns } : {}),
      ...(author !== undefined ? { [CHAT_TURN_AUTHOR_METADATA_KEY]: author } : {})
    }
  };
}

function persistedTranscriptMessage(
  message: Message & { content: string },
  compactedTurns: number | undefined
): PersistedTranscriptMessage {
  const author = chatTurnAuthorOf(message);
  return {
    role: message.role,
    content: message.content,
    ...(compactedTurns !== undefined ? { compactedTurns } : {}),
    ...(author !== undefined ? { author } : {})
  };
}
