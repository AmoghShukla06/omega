/**
 * First-Class Native TrajectDB Closed-Loop Bridge for `omega chat`.
 *
 * - Auto-connects to `OMEGA_TRAJECTDB_URL` / `chat.trajectdb.url` or performs a fast 300ms loopback
 *   probe to `http://127.0.0.1:8090/health` when `autoDetect !== false`.
 * - Zero-config durable local JSONL fallback (`<profileHome>/trajectories/trajectories.jsonl`) so
 *   trajectory recording, search, inspection, and closed-loop recall work on Day 0 even without a
 *   running TrajectDB server, and accelerate seamlessly when Rust TrajectDB is running.
 * - Auto-records every completed/failed/interrupted turn with strict secret redaction
 *   (`redactSensitiveText`) before writing to disk or transmitting to TrajectDB.
 * - Closed-loop pre-turn recall queries top-K (`k <= 3`, bounded `<= 1,500 chars`) prior trajectories
 *   with same-workspace priority + BM25 scoring and failure-lesson boosting.
 * - Exposes the `/trajectdb` (alias `/traces`) slash command: `status`, `recent [n]`, `search <query>`,
 *   `inspect <id>`, `connect <url>`, `recall on|off`.
 */
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  deriveTrajectTraceId,
  TrajectClient,
  type TrajectHybridSearchHit
} from "@omega/core";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { ownField } from "../own-fields.js";
import { isLocalOnlyMode } from "../local-only.js";
import {
  persistUserChatTrajectDbConfig,
  type ChatTrajectDbConfig
} from "./config.js";
import { redactSensitiveText } from "./local-diagnostics.js";
import { profileHome } from "./profiles.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

export const TRAJECTDB_BRIDGE_PROTOCOL = "omega-chat-trajectdb/v1";
export const DEFAULT_TRAJECTDB_LOOPBACK_URL = "http://127.0.0.1:8090";
export const TRAJECTDB_LOOPBACK_PROBE_TIMEOUT_MS = 300;
export const MAX_PRIOR_TRAJECTORIES_K = 3;
export const MAX_PRIOR_TRAJECTORIES_CHARS = 1_500;
export const TRAJECTDB_TURN_INGEST_TIMEOUT_MS = 15_000;
export const TRAJECTDB_TURN_INGEST_MAX_RETRIES = 2;
/** After a dropped chat-turn record, later turns skip the server for this long (still counted as dropped). */
export const TRAJECTDB_TURN_INGEST_COOLDOWN_MS = 60_000;
/** Once the cooldown ends, one fast attempt (no retries) checks the server before the full policy comes back. */
export const TRAJECTDB_TURN_INGEST_RECHECK_TIMEOUT_MS = 2_500;
const MAX_LOCAL_JSONL_READ_BYTES = 8 * 1024 * 1024;
const MAX_IN_MEMORY_TRAJECTORY_CACHE = 200;

const STOPWORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "have", "what", "when", "where",
  "which", "into", "your", "about", "please", "make", "just", "then", "than", "also",
  "they", "them", "there", "their", "been", "being", "were", "will", "would", "could",
  "should", "does", "done", "doing", "using", "used", "need", "want"
]);

const TRIVIAL_PROMPT_RE = /^(?:hi|hello|hey|yo|ping|pong|thanks|thank\s+you|ok|okay|yes|no|sure|cool|great|bye|exit|quit)[!.?]*$/iu;
const TRIVIAL_ARITHMETIC_RE = /^(?:turn\s+\d+\s*:\s*)?(?:what(?:'s|\s+is)|calculate|compute|solve)\s+\d+(?:\.\d+)?\s*[+\-*/x×÷]\s*\d+(?:\.\d+)?\s*[?.,!]*(?:\s+answer\s+with\s+(?:just|only)\s+the\s+number\.?)?$/iu;

export type ChatTrajectoryStatus = "completed" | "failed" | "interrupted";

export interface ChatTrajectoryTokens {
  readonly input: number;
  readonly output: number;
}

export interface ChatApprovalAudit {
  readonly id: string;
  readonly tool?: string;
  readonly command?: string;
  readonly decision: string;
  readonly actor: "operator" | "system";
  readonly timestamp: string;
}

export interface ChatToolCallAudit {
  readonly id: string;
  readonly name: string;
  readonly ok: boolean;
}

export interface ChatTrajectoryDiffRef {
  readonly id: string;
  readonly path: string;
  readonly sha256: string;
  readonly files: readonly string[];
}

export interface ChatTrajectoryRecord {
  readonly id: string;
  readonly workspace: string;
  readonly goal: string;
  readonly model: string;
  readonly toolsUsed: readonly string[];
  readonly toolCalls?: readonly ChatToolCallAudit[];
  readonly filesChanged: readonly string[];
  readonly diffRef?: ChatTrajectoryDiffRef;
  readonly verifyVerdict: string;
  readonly status: ChatTrajectoryStatus;
  readonly lessons: readonly string[];
  readonly approvals?: readonly ChatApprovalAudit[];
  readonly tokens: ChatTrajectoryTokens;
  readonly costUsd: number;
  /** False when the provider/gateway reported no pricing for this turn (rendered as `unpriced`, M10K-009). */
  readonly costPriced?: boolean;
  readonly durationMs: number;
  readonly timestamp: string;
  readonly sessionId?: string;
  readonly runId?: string;
  readonly traceId?: string;
  readonly checkpointId?: string;
  readonly userId?: string;
}

export interface RecordChatTrajectoryInput {
  readonly id?: string;
  readonly workspace: string;
  readonly goal: string;
  readonly model: string;
  readonly toolsUsed?: readonly string[];
  readonly toolCalls?: readonly ChatToolCallAudit[];
  readonly filesChanged?: readonly string[];
  readonly diff?: string;
  readonly verifyVerdict?: string;
  readonly status: ChatTrajectoryStatus;
  readonly lessons?: readonly string[];
  readonly approvals?: readonly ChatApprovalAudit[];
  readonly tokens?: Partial<ChatTrajectoryTokens>;
  readonly costUsd?: number;
  readonly costPriced?: boolean;
  readonly durationMs?: number;
  readonly timestamp?: string;
  readonly sessionId?: string;
  readonly runId?: string;
  readonly traceId?: string;
  readonly checkpointId?: string;
  readonly userId?: string;
}

export interface TrajectorySearchHit {
  readonly record: ChatTrajectoryRecord;
  readonly score: number;
  readonly sameWorkspace: boolean;
  readonly source: "local" | "remote";
}

export interface TrajectDbBridgeStatus {
  readonly protocol: typeof TRAJECTDB_BRIDGE_PROTOCOL;
  readonly mode: "connected" | "local-fallback";
  readonly connected: boolean;
  readonly url?: string;
  readonly autoDetect: boolean;
  readonly recallEnabled: boolean;
  readonly storePath: string;
  readonly totalTrajectories: number;
  readonly workspaceTrajectories: number;
  readonly lastRecordedId?: string;
  readonly lastProbeError?: string;
  /**
   * Set when a per-user store (`--user`) hides trajectories that an older
   * release wrote to the shared profile store without an owner. They cannot be
   * shown under a user without exposing shared history, so the CLI says where
   * they are and how to see them instead.
   */
  readonly legacyRecoveryNotice?: string;
  /** Chat-turn records that could not be sent to the TrajectDB server in this process (kept only in the local JSONL store). */
  readonly droppedRemoteRecords: number;
  /** Redacted reason for the most recent dropped chat-turn record. */
  readonly lastRemoteError?: string;
}

export interface TrajectDbIngestOptions {
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
}

export interface TrajectDbRemoteTransport {
  health(url: string, timeoutMs: number): Promise<boolean>;
  ingest(url: string, record: ChatTrajectoryRecord, apiKey?: string, options?: TrajectDbIngestOptions): Promise<void>;
  searchHybrid(url: string, query: string, limit: number, apiKey?: string): Promise<readonly TrajectHybridSearchHit[]>;
}

export interface CreateTrajectDbBridgeOptions {
  readonly workspaceRoot: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly config?: ChatTrajectDbConfig;
  readonly storePath?: string;
  /** Optional `--user` identity to isolate trajectories per user in multi-user bots/sessions. */
  readonly userId?: string;
  readonly url?: string;
  readonly apiKey?: string;
  readonly autoDetect?: boolean;
  readonly recallEnabled?: boolean;
  readonly persistConfig?: boolean;
  readonly probeTimeoutMs?: number;
  readonly transport?: TrajectDbRemoteTransport;
  /** Clock for the post-drop cooldown (tests). */
  readonly now?: () => number;
}

export interface TrajectDbBridge {
  readonly storePath: string;
  getStatus(): TrajectDbBridgeStatus;
  isRecallEnabled(): boolean;
  setRecallEnabled(enabled: boolean): { readonly recallEnabled: boolean; readonly persisted: boolean };
  probeAndConnect(url?: string, options?: { readonly persist?: boolean; readonly timeoutMs?: number }): Promise<{
    readonly ok: boolean;
    readonly connected: boolean;
    readonly url?: string;
    readonly error?: string;
    readonly persisted: boolean;
  }>;
  /** Kick off a non-blocking background auto-detect probe (strictly <= 300ms, never throws). */
  warmupAutoDetect(): Promise<boolean>;
  recordTurn(input: RecordChatTrajectoryInput): Promise<ChatTrajectoryRecord>;
  listRecent(limit?: number): readonly ChatTrajectoryRecord[];
  auditSession(sessionId: string): readonly ChatTrajectoryRecord[];
  search(query: string, options?: { readonly limit?: number; readonly workspace?: string }): Promise<readonly TrajectorySearchHit[]>;
  inspect(idOrPrefix: string): ChatTrajectoryRecord | undefined;
  recallForPrompt(prompt: string, options?: {
    readonly workspace?: string;
    readonly topK?: number;
    readonly maxChars?: number;
  }): Promise<{
    readonly hits: readonly TrajectorySearchHit[];
    readonly hint: string | undefined;
  }>;
}

/** Resolve the default durable local JSONL path: `<profileHome>/trajectories/trajectories.jsonl` (or per-user isolated file when `userId` is set). */
export function defaultTrajectDbStorePath(env: NodeJS.ProcessEnv = process.env, userId?: string): string {
  const trimmedUser = typeof userId === "string" ? userId.trim() : "";
  if (trimmedUser.length > 0) {
    const safeSlug = trimmedUser.replace(/[^a-zA-Z0-9._-]+/gu, "_").slice(0, 48) || "user";
    const hash = createHash("sha256").update(trimmedUser).digest("hex").slice(0, 8);
    return path.join(profileHome(env), "trajectories", "users", `${safeSlug}-${hash}.jsonl`);
  }
  return path.join(profileHome(env), "trajectories", "trajectories.jsonl");
}

function normalizeHttpUrl(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.username || parsed.password) return undefined;
    return trimmed.replace(/\/+$/u, "");
  } catch {
    return undefined;
  }
}

function sanitizeText(text: string, maxLen: number): string {
  const redacted = redactSensitiveText(text).split("\r\n").join("\n").trim();
  return redacted.length > maxLen ? `${redacted.slice(0, maxLen - 1)}…` : redacted;
}

function sanitizeTrajectoryRecord(input: RecordChatTrajectoryInput): ChatTrajectoryRecord {
  const id = typeof input.id === "string" && input.id.trim().length > 0
    ? input.id.trim()
    : `trj-${randomUUID().slice(0, 12)}`;
  const toolsUsed = [...new Set((input.toolsUsed ?? []).filter((t) => typeof t === "string" && t.trim().length > 0))]
    .slice(0, 40)
    .map((t) => sanitizeText(t, 80));
  const toolCalls = (input.toolCalls ?? []).filter((call) => call !== undefined && typeof call.id === "string" && typeof call.name === "string")
    .slice(0, 80)
    .map((call) => ({ id: sanitizeText(call.id, 120), name: sanitizeText(call.name, 80), ok: call.ok === true }));
  const filesChanged = [...new Set((input.filesChanged ?? []).filter((f) => typeof f === "string" && f.trim().length > 0))]
    .slice(0, 60)
    .map((f) => sanitizeText(f, 240));
  const lessons = (input.lessons ?? [])
    .filter((l): l is string => typeof l === "string" && l.trim().length > 0)
    .slice(0, 12)
    .map((l) => sanitizeText(l, 260));
  const approvals = (input.approvals ?? []).filter((approval) => approval !== undefined && typeof approval.id === "string")
    .slice(0, 80)
    .map((approval) => ({
      id: sanitizeText(approval.id, 120),
      ...(approval.tool !== undefined ? { tool: sanitizeText(approval.tool, 80) } : {}),
      ...(approval.command !== undefined ? { command: sanitizeText(approval.command, 240) } : {}),
      decision: sanitizeText(approval.decision, 40),
      actor: approval.actor === "operator" ? "operator" as const : "system" as const,
      timestamp: sanitizeText(approval.timestamp, 40)
    }));
  const diff = typeof input.diff === "string" && input.diff.length > 0 ? redactSensitiveText(input.diff) : undefined;
  const diffRef = diff === undefined ? undefined : {
    id: `diff-${randomUUID().slice(0, 12)}`,
    path: `diffs/${createHash("sha256").update(id).digest("hex").slice(0, 32)}.patch`,
    sha256: createHash("sha256").update(diff).digest("hex"),
    files: filesChanged
  };
  const inputTok = Number.isFinite(input.tokens?.input) ? Math.max(0, Math.round(input.tokens!.input!)) : 0;
  const outputTok = Number.isFinite(input.tokens?.output) ? Math.max(0, Math.round(input.tokens!.output!)) : 0;
  const costUsd = Number.isFinite(input.costUsd) ? Math.max(0, Number(input.costUsd!.toFixed(6))) : 0;
  const costPriced = ownField(input, "costPriced");
  const durationMs = Number.isFinite(input.durationMs) ? Math.max(0, Math.round(input.durationMs!)) : 0;
  const optional = (key: "sessionId" | "runId" | "traceId" | "checkpointId" | "userId") => {
    const value = ownField(input, key);
    return value !== undefined && value.trim().length > 0 ? sanitizeText(value, 160) : undefined;
  };
  const sessionId = optional("sessionId");
  const runId = optional("runId");
  const traceId = optional("traceId");
  const checkpointId = optional("checkpointId");
  const userId = optional("userId");
  return {
    id,
    workspace: sanitizeText(input.workspace, 320),
    goal: sanitizeText(input.goal, 600),
    model: sanitizeText(input.model || "unknown", 120),
    toolsUsed,
    toolCalls,
    filesChanged,
    ...(diffRef !== undefined ? { diffRef } : {}),
    verifyVerdict: sanitizeText(input.verifyVerdict ?? "unverified", 80),
    status: input.status,
    lessons,
    approvals,
    tokens: { input: inputTok, output: outputTok },
    costUsd,
    ...(costPriced === false ? { costPriced: false } : {}),
    durationMs,
    timestamp: input.timestamp ?? new Date().toISOString(),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(runId !== undefined ? { runId } : {}),
    ...(traceId !== undefined ? { traceId } : {}),
    ...(checkpointId !== undefined ? { checkpointId } : {}),
    ...(userId !== undefined ? { userId } : {})
  };
}

function parseLocalTrajectoryLine(line: string): ChatTrajectoryRecord | undefined {
  const trimmed = line.trim();
  if (trimmed.length === 0) return undefined;
  try {
    const raw = JSON.parse(trimmed) as unknown;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const obj = raw as Record<string, unknown>;
    const id = ownField(obj, "id");
    const goal = ownField(obj, "goal");
    const workspace = ownField(obj, "workspace");
    if (typeof id !== "string" || typeof goal !== "string" || typeof workspace !== "string") {
      return undefined;
    }
    const rawStatus = ownField(obj, "status");
    const status: ChatTrajectoryStatus = rawStatus === "failed" || rawStatus === "interrupted"
      ? rawStatus
      : "completed";
    const rawTokens = ownField(obj, "tokens");
    const tokObj = rawTokens !== null && typeof rawTokens === "object" && !Array.isArray(rawTokens)
      ? (rawTokens as Record<string, unknown>)
      : undefined;
    const inputTokens = tokObj !== undefined && typeof ownField(tokObj, "input") === "number"
      ? (ownField(tokObj, "input") as number)
      : 0;
    const outputTokens = tokObj !== undefined && typeof ownField(tokObj, "output") === "number"
      ? (ownField(tokObj, "output") as number)
      : 0;
    const rawTools = ownField(obj, "toolsUsed");
    const rawToolCalls = ownField(obj, "toolCalls");
    const rawFiles = ownField(obj, "filesChanged");
    const rawDiffRef = ownField(obj, "diffRef");
    const rawLessons = ownField(obj, "lessons");
    const rawApprovals = ownField(obj, "approvals");
    const rawModel = ownField(obj, "model");
    const rawVerify = ownField(obj, "verifyVerdict");
    const rawCost = ownField(obj, "costUsd");
    const rawCostPriced = ownField(obj, "costPriced");
    const rawDuration = ownField(obj, "durationMs");
    const rawTimestamp = ownField(obj, "timestamp");
    const rawSessionId = ownField(obj, "sessionId");
    const rawRunId = ownField(obj, "runId");
    const rawTraceId = ownField(obj, "traceId");
    const rawCheckpointId = ownField(obj, "checkpointId");
    const rawUserId = ownField(obj, "userId");
    const parseToolCalls = Array.isArray(rawToolCalls)
      ? rawToolCalls.flatMap((value) => {
        if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
        const call = value as Record<string, unknown>;
        return typeof call.id === "string" && typeof call.name === "string"
          ? [{ id: call.id, name: call.name, ok: call.ok === true }]
          : [];
      })
      : [];
    const parseApprovals = Array.isArray(rawApprovals)
      ? rawApprovals.flatMap((value) => {
        if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
        const approval = value as Record<string, unknown>;
        return typeof approval.id === "string" && typeof approval.decision === "string" && typeof approval.timestamp === "string"
          ? [{ id: approval.id, ...(typeof approval.tool === "string" ? { tool: approval.tool } : {}), ...(typeof approval.command === "string" ? { command: approval.command } : {}), decision: approval.decision, actor: approval.actor === "operator" ? "operator" as const : "system" as const, timestamp: approval.timestamp }]
          : [];
      })
      : [];
    return {
      id,
      workspace,
      goal,
      model: typeof rawModel === "string" ? rawModel : "unknown",
      toolsUsed: Array.isArray(rawTools) ? rawTools.filter((v): v is string => typeof v === "string") : [],
      toolCalls: parseToolCalls,
      filesChanged: Array.isArray(rawFiles) ? rawFiles.filter((v): v is string => typeof v === "string") : [],
      ...(rawDiffRef !== null && typeof rawDiffRef === "object" && !Array.isArray(rawDiffRef) ? { diffRef: rawDiffRef as ChatTrajectoryDiffRef } : {}),
      verifyVerdict: typeof rawVerify === "string" ? rawVerify : "unverified",
      status,
      lessons: Array.isArray(rawLessons) ? rawLessons.filter((v): v is string => typeof v === "string") : [],
      approvals: parseApprovals,
      tokens: { input: inputTokens, output: outputTokens },
      costUsd: typeof rawCost === "number" && Number.isFinite(rawCost) ? rawCost : 0,
      ...(rawCostPriced === false ? { costPriced: false } : {}),
      durationMs: typeof rawDuration === "number" && Number.isFinite(rawDuration) ? rawDuration : 0,
      timestamp: typeof rawTimestamp === "string" ? rawTimestamp : new Date(0).toISOString(),
      ...(typeof rawSessionId === "string" ? { sessionId: rawSessionId } : {}),
      ...(typeof rawRunId === "string" ? { runId: rawRunId } : {}),
      ...(typeof rawTraceId === "string" ? { traceId: rawTraceId } : {}),
      ...(typeof rawCheckpointId === "string" ? { checkpointId: rawCheckpointId } : {}),
      ...(typeof rawUserId === "string" ? { userId: rawUserId } : {})
    };
  } catch {
    return undefined;
  }
}

export function readLocalTrajectories(storePath: string): ChatTrajectoryRecord[] {
  if (!existsSync(storePath)) return [];
  try {
    const raw = readFileSync(storePath, "utf8");
    const slice = raw.length > MAX_LOCAL_JSONL_READ_BYTES
      ? raw.slice(raw.length - MAX_LOCAL_JSONL_READ_BYTES)
      : raw;
    const out: ChatTrajectoryRecord[] = [];
    for (const line of slice.split(/\r?\n/u)) {
      const parsed = parseLocalTrajectoryLine(line);
      if (parsed !== undefined) out.push(parsed);
    }
    return out;
  } catch {
    return [];
  }
}

function appendLocalTrajectory(storePath: string, record: ChatTrajectoryRecord): void {
  mkdirSync(path.dirname(storePath), { recursive: true, mode: 0o700 });
  appendFileSync(storePath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
}

/** Tokenize text for lightweight BM25 + token-overlap ranking. */
export function tokenizeTrajectoryText(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_./-]+/u)
    .map((t) => t.replace(/^[./-]+|[./-]+$/gu, ""))
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

function documentTokens(record: ChatTrajectoryRecord): string[] {
  const parts = [
    record.goal,
    ...record.lessons,
    ...record.filesChanged,
    ...record.toolsUsed,
    record.verifyVerdict
  ];
  return tokenizeTrajectoryText(parts.join(" "));
}

/**
 * Pure BM25 + same-workspace priority + failure-lesson ranking over local trajectories.
 * Returns top-K hits sorted descending by score.
 */
export function rankTrajectoriesBm25(
  records: readonly ChatTrajectoryRecord[],
  query: string,
  options: {
    readonly workspace?: string;
    readonly limit?: number;
  } = {}
): TrajectorySearchHit[] {
  const queryTokens = [...new Set(tokenizeTrajectoryText(query))];
  if (queryTokens.length === 0 || records.length === 0) return [];
  const limit = Math.max(1, Math.min(25, options.limit ?? MAX_PRIOR_TRAJECTORIES_K));

  const docs = records.map((record) => ({
    record,
    tokens: documentTokens(record)
  }));
  const n = docs.length;
  const avgDl = Math.max(1, docs.reduce((sum, d) => sum + d.tokens.length, 0) / n);
  const df = new Map<string, number>();
  for (const term of queryTokens) {
    let count = 0;
    for (const doc of docs) {
      if (doc.tokens.includes(term)) count += 1;
    }
    df.set(term, count);
  }

  const k1 = 1.5;
  const b = 0.75;
  const targetWorkspace = options.workspace !== undefined ? path.resolve(options.workspace) : undefined;
  const scored: TrajectorySearchHit[] = [];

  for (const { record, tokens } of docs) {
    const dl = tokens.length;
    if (dl === 0) continue;
    const tf = new Map<string, number>();
    for (const tok of tokens) {
      tf.set(tok, (tf.get(tok) ?? 0) + 1);
    }

    let bm25 = 0;
    let matchedTerms = 0;
    for (const term of queryTokens) {
      const freq = tf.get(term) ?? 0;
      if (freq === 0) continue;
      matchedTerms += 1;
      const docFreq = df.get(term) ?? 0;
      const idf = Math.log(1 + (n - docFreq + 0.5) / (docFreq + 0.5));
      bm25 += idf * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + (b * dl) / avgDl)));
    }
    if (matchedTerms === 0 || bm25 <= 0) continue;

    // Overlap bonus rewards matching multiple distinct query terms.
    const overlapRatio = matchedTerms / queryTokens.length;
    let score = bm25 * (1 + 0.5 * overlapRatio);
    const sameWorkspace = targetWorkspace !== undefined
      && path.resolve(record.workspace) === targetWorkspace;
    if (sameWorkspace) {
      score *= 2.0;
    }
    if (record.lessons.length > 0 || record.status === "failed") {
      score *= 1.25;
    }
    scored.push({
      record,
      score: Number(score.toFixed(4)),
      sameWorkspace,
      source: "local"
    });
  }

  return scored
    .sort((a, bHit) => bHit.score - a.score || bHit.record.timestamp.localeCompare(a.record.timestamp))
    .slice(0, limit);
}

/**
 * Format compact `<prior_trajectories>` context block strictly bounded to `<= maxChars` (default 1,500 chars).
 */
export function formatPriorTrajectoriesHint(
  hits: readonly TrajectorySearchHit[],
  maxChars = MAX_PRIOR_TRAJECTORIES_CHARS
): string | undefined {
  if (hits.length === 0) return undefined;
  const boundedMax = Math.max(200, Math.min(MAX_PRIOR_TRAJECTORIES_CHARS, maxChars));
  const openTag = "<prior_trajectories>\n";
  const closeTag = "\n</prior_trajectories>";
  const header = "Relevant prior trajectories & lessons (background guidance — verify current state before acting):\n";
  const budget = boundedMax - openTag.length - closeTag.length - header.length;
  if (budget <= 40) return undefined;

  const lines: string[] = [];
  let used = 0;
  for (const hit of hits.slice(0, MAX_PRIOR_TRAJECTORIES_K)) {
    const r = hit.record;
    const goalPreview = r.goal.replace(/\s+/gu, " ").slice(0, 140);
    const toolsPart = r.toolsUsed.length > 0 ? ` tools=[${r.toolsUsed.slice(0, 4).join(",")}]` : "";
    const filesPart = r.filesChanged.length > 0 ? ` files=[${r.filesChanged.slice(0, 3).join(",")}]` : "";
    const lessonPart = r.lessons.length > 0
      ? ` lesson="${r.lessons[0]!.replace(/\s+/gu, " ").slice(0, 180)}"`
      : "";
    const scopeTag = hit.sameWorkspace ? "ws" : "other";
    const line = `- [${r.status}|${r.verifyVerdict}|${scopeTag}] ${goalPreview}${toolsPart}${filesPart}${lessonPart}`;
    const sepLen = lines.length > 0 ? 1 : 0;
    if (used + sepLen + line.length > budget) {
      const remaining = budget - used - sepLen;
      if (remaining >= 48) {
        lines.push(`${line.slice(0, remaining - 1)}…`);
      }
      break;
    }
    lines.push(line);
    used += sepLen + line.length;
  }

  if (lines.length === 0) return undefined;
  const block = `${openTag}${header}${lines.join("\n")}${closeTag}`;
  return block.length <= boundedMax ? block : `${block.slice(0, boundedMax - closeTag.length - 1)}…${closeTag}`;
}

function isComplexEnoughForRecall(prompt: string): boolean {
  const trimmed = prompt.trim();
  if (trimmed.length < 12) return false;
  if (TRIVIAL_PROMPT_RE.test(trimmed)) return false;
  if (TRIVIAL_ARITHMETIC_RE.test(trimmed)) return false;
  return tokenizeTrajectoryText(trimmed).length >= 2;
}

function createDefaultTrajectDbTransport(): TrajectDbRemoteTransport {
  return {
    async health(url: string, timeoutMs: number): Promise<boolean> {
      const client = new TrajectClient({ baseUrl: url, timeoutMs, maxRetries: 0 });
      try {
        await client.health();
        return true;
      } catch {
        return false;
      } finally {
        client.close();
      }
    },
    async ingest(url: string, record: ChatTrajectoryRecord, apiKey?: string, options?: TrajectDbIngestOptions): Promise<void> {
      // Same retry policy as the runtime trace sink (TrajectClient defaults: 15 s timeout, retries on
      // timeouts, network errors and 429/502/503/504 with backoff). A 2.5 s single attempt dropped about
      // half of the chat-turn records with 500 concurrent agents.
      const client = new TrajectClient({
        baseUrl: url,
        ...(apiKey !== undefined ? { apiKey } : {}),
        timeoutMs: options?.timeoutMs ?? TRAJECTDB_TURN_INGEST_TIMEOUT_MS,
        maxRetries: options?.maxRetries ?? TRAJECTDB_TURN_INGEST_MAX_RETRIES
      });
      try {
        const traceId = deriveTrajectTraceId(record.id);
        const endMs = Date.parse(record.timestamp) || Date.now();
        const startMs = Math.max(0, endMs - record.durationMs);
        const recSessionId = ownField(record, "sessionId");
        await client.ingestSpan({
          trace_id: traceId,
          name: "omega.chat.turn",
          kind: "agent",
          agent_name: "omega-chat",
          ...(recSessionId !== undefined ? { session_id: recSessionId } : {}),
          model: record.model,
          start_ns: startMs * 1_000_000,
          end_ns: endMs * 1_000_000,
          status: record.status === "completed" ? "OK" : "ERROR",
          input_tokens: record.tokens.input,
          output_tokens: record.tokens.output,
          cost_usd: record.costUsd,
          attributes: {
            trajectoryId: record.id,
            workspace: record.workspace,
            goal: record.goal,
            toolsUsed: record.toolsUsed,
            filesChanged: record.filesChanged,
            verifyVerdict: record.verifyVerdict,
            lessons: record.lessons
          }
        });
        if (record.verifyVerdict !== "unverified") {
          const scoreVal = record.verifyVerdict === "pass" ? 1 : record.verifyVerdict === "warn" ? 0.5 : 0;
          await client.putScores({
            trace_id: traceId,
            name: "verify_tree",
            value: scoreVal,
            string_value: record.verifyVerdict,
            annotator: "omega-chat"
          }).catch(() => undefined);
        }
        for (const lesson of record.lessons.slice(0, 3)) {
          await client.putMemory({
            tier: "episodic",
            agent_name: "omega-chat",
            content: lesson,
            source_trace_id: traceId,
            tags: ["omega-chat", "lesson", record.status],
            attributes: { workspace: record.workspace, trajectoryId: record.id }
          }).catch(() => undefined);
        }
      } finally {
        client.close();
      }
    },
    async searchHybrid(url: string, query: string, limit: number, apiKey?: string): Promise<readonly TrajectHybridSearchHit[]> {
      const client = new TrajectClient({
        baseUrl: url,
        ...(apiKey !== undefined ? { apiKey } : {}),
        timeoutMs: 1_500,
        maxRetries: 0
      });
      try {
        return await client.searchHybrid(query, limit);
      } catch {
        return [];
      } finally {
        client.close();
      }
    }
  };
}

/** Create a live TrajectDB bridge with zero-config local JSONL fallback and optional Rust TrajectDB sync. */
export function createTrajectDbBridge(options: CreateTrajectDbBridgeOptions): TrajectDbBridge {
  const env = options.env ?? process.env;
  const rawUserId = ownField(options, "userId");
  const scopedUserId = typeof rawUserId === "string" && rawUserId.trim().length > 0
    ? sanitizeText(rawUserId, 120)
    : undefined;
  const storePath = options.storePath
    ?? (options.config !== undefined && Object.hasOwn(options.config, "storePath") && typeof options.config.storePath === "string"
      ? options.config.storePath
      : defaultTrajectDbStorePath(env, scopedUserId));
  // One-time non-destructive migration of legacy v1.0.1 trajectories when scoping moves the store
  // path (e.g. `--memory-store` or `--user`) and the target file does not yet exist. Never deletes
  // or mutates the legacy file and strictly respects workspace / userId boundaries.
  const legacyDefaultStorePath = defaultTrajectDbStorePath(env);
  if (
    !existsSync(storePath) &&
    path.resolve(storePath) !== path.resolve(legacyDefaultStorePath) &&
    existsSync(legacyDefaultStorePath)
  ) {
    try {
      const resolvedWs = path.resolve(options.workspaceRoot);
      const legacyRecords = readLocalTrajectories(legacyDefaultStorePath);
      const matchingLegacy = legacyRecords.filter((rec) => {
        const recUser = ownField(rec, "userId");
        if (scopedUserId !== undefined) {
          return recUser === scopedUserId;
        }
        return recUser === undefined && path.resolve(rec.workspace) === resolvedWs;
      });
      if (matchingLegacy.length > 0) {
        mkdirSync(path.dirname(storePath), { recursive: true, mode: 0o700 });
        appendFileSync(
          storePath,
          `${matchingLegacy.map((rec) => JSON.stringify(rec)).join("\n")}\n`,
          { encoding: "utf8", mode: 0o600 }
        );
      }
    } catch {
      // Best-effort legacy migration; never block bridge creation.
    }
  }
  // Under `--user`, rows written by v1.0.1 to the shared store have no owner, so the migration
  // above cannot attribute them to this user. Tell the user where they are instead of hiding
  // them silently. Never migrated or shown here: that would expose shared history to one user.
  let legacyNoticeStatKey: string | undefined;
  let legacyNotice: string | undefined;
  const computeLegacyRecoveryNotice = (): string | undefined => {
    if (scopedUserId === undefined || path.resolve(storePath) === path.resolve(legacyDefaultStorePath)) {
      return undefined;
    }
    try {
      const st = statSync(legacyDefaultStorePath);
      const key = `${st.size}:${st.mtimeMs}`;
      if (key === legacyNoticeStatKey) return legacyNotice;
      const unowned = readLocalTrajectories(legacyDefaultStorePath)
        .filter((rec) => ownField(rec, "userId") === undefined).length;
      legacyNoticeStatKey = key;
      legacyNotice = unowned > 0
        ? `${unowned} older ${unowned === 1 ? "trajectory has" : "trajectories have"} no user and ${unowned === 1 ? "is" : "are"} hidden under --user. `
          + `${unowned === 1 ? "It is" : "They are"} still in ${legacyDefaultStorePath}; run omega without --user to see ${unowned === 1 ? "it" : "them"}.`
        : undefined;
      return legacyNotice;
    } catch {
      legacyNoticeStatKey = undefined;
      legacyNotice = undefined;
      return undefined;
    }
  };
  let cachedStatKey: string | undefined;
  let cachedLocalRecords: ChatTrajectoryRecord[] = [];
  let cachedTotalCount = 0;
  let cachedWorkspaceCount = 0;
  const readAllScopedLocalTrajectories = (): ChatTrajectoryRecord[] => {
    const parsed = readLocalTrajectories(storePath);
    return scopedUserId === undefined
      ? parsed
      : parsed.filter((r) => ownField(r, "userId") === scopedUserId);
  };
  const loadScopedLocalTrajectories = (): ChatTrajectoryRecord[] => {
    try {
      const st = statSync(storePath);
      const statKey = `${st.size}:${st.mtimeMs}`;
      if (statKey === cachedStatKey) {
        return cachedLocalRecords;
      }
      const filtered = readAllScopedLocalTrajectories();
      const resolvedWs = path.resolve(options.workspaceRoot);
      cachedTotalCount = filtered.length;
      cachedWorkspaceCount = filtered.filter((r) => path.resolve(r.workspace) === resolvedWs).length;
      cachedLocalRecords = filtered.length > MAX_IN_MEMORY_TRAJECTORY_CACHE
        ? filtered.slice(filtered.length - MAX_IN_MEMORY_TRAJECTORY_CACHE)
        : filtered;
      cachedStatKey = statKey;
      return cachedLocalRecords;
    } catch {
      cachedStatKey = undefined;
      cachedLocalRecords = [];
      cachedTotalCount = 0;
      cachedWorkspaceCount = 0;
      return cachedLocalRecords;
    }
  };
  const optionUrl = ownField(options, "url");
  const optionApiKey = ownField(options, "apiKey");
  const localOnly = isLocalOnlyMode(env);
  const configuredUrl = normalizeHttpUrl(
    optionUrl
    ?? env["OMEGA_TRAJECTDB_URL"]
    ?? env["TRAJECTDB_URL"]
    ?? (options.config !== undefined && Object.hasOwn(options.config, "url") ? options.config.url : undefined)
  );
  // Local-only keeps trajectory records on this machine: a remote server is dropped, a loopback one kept.
  const explicitUrl = localOnly && configuredUrl !== undefined && !isLoopbackUrl(configuredUrl) ? undefined : configuredUrl;
  const apiKey = optionApiKey ?? env["OMEGA_TRAJECTDB_API_KEY"]?.trim() ?? env["TRAJECTDB_API_KEY"]?.trim();
  const envAutoDetect = env["OMEGA_TRAJECTDB_AUTODETECT"]?.trim().toLowerCase();
  const envOffline = env["OMEGA_OFFLINE"]?.trim().toLowerCase();
  const offlineDisabled = envOffline === "1" || envOffline === "true" || envOffline === "yes";
  const autoDetect = localOnly ? false : options.autoDetect
    ?? (offlineDisabled || envAutoDetect === "0" || envAutoDetect === "false" || envAutoDetect === "off"
      ? false
      : (options.config !== undefined && Object.hasOwn(options.config, "autoDetect") && options.config.autoDetect === false
          ? false
          : true));
  const envRecall = env["OMEGA_TRAJECTDB_RECALL"]?.trim().toLowerCase();
  let recallEnabled = options.recallEnabled
    ?? (envRecall === "0" || envRecall === "false" || envRecall === "off"
      ? false
      : (options.config !== undefined && Object.hasOwn(options.config, "recall") && typeof options.config.recall === "boolean"
          ? options.config.recall
          : true));

  const probeTimeoutMs = options.probeTimeoutMs ?? TRAJECTDB_LOOPBACK_PROBE_TIMEOUT_MS;
  const transport = options.transport ?? createDefaultTrajectDbTransport();
  let activeUrl: string | undefined = explicitUrl;
  let connected = false;
  let lastRecordedId: string | undefined;
  let lastProbeError: string | undefined;
  let droppedRemoteRecords = 0;
  let lastRemoteError: string | undefined;
  const now = options.now ?? Date.now;
  // Set after a dropped send: until then later turns do not wait on the server at all, and the first
  // send after it is a single fast attempt. Cleared by any successful send or health probe.
  let remoteRetryAt: number | undefined;

  const probeAndConnect = async (
    targetUrl?: string,
    opts?: { readonly persist?: boolean; readonly timeoutMs?: number }
  ): Promise<{
    readonly ok: boolean;
    readonly connected: boolean;
    readonly url?: string;
    readonly error?: string;
    readonly persisted: boolean;
  }> => {
    const raw = targetUrl ?? activeUrl ?? DEFAULT_TRAJECTDB_LOOPBACK_URL;
    const normalized = normalizeHttpUrl(raw);
    if (normalized === undefined) {
      lastProbeError = `invalid TrajectDB URL: ${redactSensitiveText(raw).slice(0, 80)}`;
      return { ok: false, connected: false, error: lastProbeError, persisted: false };
    }
    if (localOnly && !isLoopbackUrl(normalized)) {
      lastProbeError = "local-only mode keeps trajectories on this machine; only a loopback TrajectDB server can be connected";
      return { ok: false, connected: false, error: lastProbeError, persisted: false };
    }
    const timeoutMs = opts?.timeoutMs ?? (targetUrl !== undefined ? 2_000 : probeTimeoutMs);
    const healthy = await transport.health(normalized, timeoutMs).catch(() => false);
    if (healthy) {
      activeUrl = normalized;
      connected = true;
      lastProbeError = undefined;
      remoteRetryAt = undefined;
      let persisted = false;
      if ((opts?.persist ?? options.persistConfig) === true && targetUrl !== undefined) {
        persisted = persistUserChatTrajectDbConfig({ url: normalized }, env).saved;
      }
      return { ok: true, connected: true, url: normalized, persisted };
    }
    connected = false;
    lastProbeError = `health check failed on ${normalized} (using local JSONL store)`;
    if (targetUrl !== undefined) {
      activeUrl = normalized;
    }
    return {
      ok: false,
      connected: false,
      url: normalized,
      error: lastProbeError,
      persisted: false
    };
  };

  return {
    storePath,
    getStatus(): TrajectDbBridgeStatus {
      const all = loadScopedLocalTrajectories();
      const legacyRecoveryNotice = computeLegacyRecoveryNotice();
      return {
        protocol: TRAJECTDB_BRIDGE_PROTOCOL,
        mode: connected && activeUrl !== undefined ? "connected" : "local-fallback",
        connected: connected && activeUrl !== undefined,
        ...(activeUrl !== undefined ? { url: activeUrl } : {}),
        autoDetect,
        recallEnabled,
        storePath,
        totalTrajectories: cachedTotalCount,
        workspaceTrajectories: cachedWorkspaceCount,
        ...(lastRecordedId !== undefined
          ? { lastRecordedId }
          : all.length > 0 ? { lastRecordedId: all[all.length - 1]!.id } : {}),
        ...(lastProbeError !== undefined ? { lastProbeError } : {}),
        ...(legacyRecoveryNotice !== undefined ? { legacyRecoveryNotice } : {}),
        droppedRemoteRecords,
        ...(lastRemoteError !== undefined ? { lastRemoteError } : {})
      };
    },
    isRecallEnabled: () => recallEnabled,
    setRecallEnabled(enabled: boolean) {
      recallEnabled = enabled;
      const persisted = options.persistConfig === true
        ? persistUserChatTrajectDbConfig({ recall: enabled }, env).saved
        : false;
      return { recallEnabled, persisted };
    },
    probeAndConnect,
    async warmupAutoDetect(): Promise<boolean> {
      if (explicitUrl !== undefined) {
        const res = await probeAndConnect(explicitUrl, { persist: false, timeoutMs: probeTimeoutMs });
        return res.connected;
      }
      if (!autoDetect) return false;
      const res = await probeAndConnect(DEFAULT_TRAJECTDB_LOOPBACK_URL, { persist: false, timeoutMs: probeTimeoutMs });
      return res.connected;
    },
    async recordTurn(input: RecordChatTrajectoryInput): Promise<ChatTrajectoryRecord> {
      const record = sanitizeTrajectoryRecord({
        ...input,
        ...(scopedUserId !== undefined && ownField(input, "userId") === undefined ? { userId: scopedUserId } : {})
      });
      if (record.diffRef !== undefined && typeof input.diff === "string") {
        try {
          const diffPath = path.join(path.dirname(storePath), record.diffRef.path);
          mkdirSync(path.dirname(diffPath), { recursive: true, mode: 0o700 });
          writeFileSync(diffPath, redactSensitiveText(input.diff), { encoding: "utf8", mode: 0o600 });
        } catch {
          // The trajectory remains useful when the optional diff artifact cannot be written.
        }
      }
      lastRecordedId = record.id;
      try {
        appendLocalTrajectory(storePath, record);
        cachedStatKey = undefined;
      } catch {
        // Local persistence is best-effort and must never break a chat turn.
      }
      // An explicitly configured server (option, env or config) is always tried: the 300 ms start-up
      // probe can miss a busy server, and one failed send must not silently stop every later turn
      // from reaching TrajectDB. Auto-detected loopback servers still need a healthy probe.
      const sendUrl = activeUrl !== undefined && (connected || activeUrl === explicitUrl)
        ? activeUrl
        : undefined;
      // recordTurn is awaited in the turn path, so after a drop later turns must not each pay the full
      // retry budget again (about 45 s against a server that hangs): skip the server during a cooldown,
      // then recheck it with one fast attempt; the full retry policy returns after a successful send.
      if (sendUrl !== undefined && remoteRetryAt !== undefined && now() < remoteRetryAt) {
        droppedRemoteRecords += 1;
      } else if (sendUrl !== undefined) {
        const recheck = remoteRetryAt !== undefined;
        try {
          await transport.ingest(
            sendUrl,
            record,
            apiKey,
            recheck ? { timeoutMs: TRAJECTDB_TURN_INGEST_RECHECK_TIMEOUT_MS, maxRetries: 0 } : undefined
          );
          connected = true;
          lastProbeError = undefined;
          remoteRetryAt = undefined;
        } catch (err) {
          // Keep the local JSONL store authoritative without disrupting chat, but count the loss.
          connected = false;
          droppedRemoteRecords += 1;
          remoteRetryAt = now() + TRAJECTDB_TURN_INGEST_COOLDOWN_MS;
          const reason = err instanceof Error ? err.message : String(err);
          lastRemoteError = `chat-turn record ${record.id} not sent to ${sendUrl}: ${redactSensitiveText(reason).slice(0, 160)}`;
        }
      }
      return record;
    },
    listRecent(limit = 5): readonly ChatTrajectoryRecord[] {
      const clamped = Math.max(1, Math.min(25, Math.floor(limit)));
      const all = loadScopedLocalTrajectories();
      return all.slice(-clamped).reverse();
    },
    auditSession(sessionId: string): readonly ChatTrajectoryRecord[] {
      const needle = sessionId.trim();
      if (needle.length === 0) return [];
      return readAllScopedLocalTrajectories()
        .filter((record) => record.sessionId === needle)
        .sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id));
    },
    async search(
      query: string,
      opts?: { readonly limit?: number; readonly workspace?: string }
    ): Promise<readonly TrajectorySearchHit[]> {
      const limit = Math.max(1, Math.min(25, opts?.limit ?? 5));
      const workspace = opts?.workspace ?? options.workspaceRoot;
      // Scan the full local JSONL history on search so records older than the 200-entry in-memory
      // recent cache remain searchable.
      const localRecords = readAllScopedLocalTrajectories();
      const localHits = rankTrajectoriesBm25(localRecords, query, { workspace, limit });
      if (!connected || activeUrl === undefined) {
        return localHits;
      }
      const remoteHits = await transport.searchHybrid(activeUrl, query, limit, apiKey).catch(() => []);
      if (remoteHits.length === 0) return localHits;
      const byId = new Map<string, TrajectorySearchHit>();
      for (const hit of localHits) {
        byId.set(hit.record.id, hit);
      }
      for (const remote of remoteHits) {
        const localMatch = localRecords.find(
          (r) => r.id === remote.trace_id || deriveTrajectTraceId(r.id) === remote.trace_id
        );
        if (localMatch !== undefined) {
          const existing = byId.get(localMatch.id);
          const boosted = (existing?.score ?? 0) + Math.max(0.1, remote.rrf_score * 10);
          byId.set(localMatch.id, {
            record: localMatch,
            score: Number(boosted.toFixed(4)),
            sameWorkspace: path.resolve(localMatch.workspace) === path.resolve(workspace),
            source: "remote"
          });
        } else if (scopedUserId === undefined && typeof remote.preview === "string" && remote.preview.trim().length > 0) {
          const synthetic: ChatTrajectoryRecord = {
            id: remote.trace_id.slice(0, 16),
            workspace: "remote",
            goal: sanitizeText(remote.preview, 240),
            model: "trajectdb",
            toolsUsed: [],
            filesChanged: [],
            verifyVerdict: "unknown",
            status: "completed",
            lessons: [],
            tokens: { input: 0, output: 0 },
            costUsd: 0,
            durationMs: 0,
            timestamp: new Date(0).toISOString()
          };
          byId.set(synthetic.id, {
            record: synthetic,
            score: Number(Math.max(0.1, remote.rrf_score * 10).toFixed(4)),
            sameWorkspace: false,
            source: "remote"
          });
        }
      }
      return [...byId.values()]
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);
    },
    inspect(idOrPrefix: string): ChatTrajectoryRecord | undefined {
      const needle = idOrPrefix.trim().toLowerCase();
      if (needle.length === 0) return undefined;
      const all = readAllScopedLocalTrajectories();
      const exact = all.find((r) => r.id.toLowerCase() === needle);
      if (exact !== undefined) return exact;
      const prefixMatches = all.filter((r) => r.id.toLowerCase().startsWith(needle));
      return prefixMatches.length === 1 ? prefixMatches[0] : undefined;
    },
    async recallForPrompt(prompt: string, opts?: {
      readonly workspace?: string;
      readonly topK?: number;
      readonly maxChars?: number;
    }) {
      if (!recallEnabled || !isComplexEnoughForRecall(prompt)) {
        return { hits: [], hint: undefined };
      }
      const topK = Math.max(1, Math.min(MAX_PRIOR_TRAJECTORIES_K, opts?.topK ?? MAX_PRIOR_TRAJECTORIES_K));
      const hits = await this.search(prompt, {
        limit: topK,
        workspace: opts?.workspace ?? options.workspaceRoot
      });
      if (hits.length === 0) return { hits: [], hint: undefined };
      const hint = formatPriorTrajectoriesHint(hits, opts?.maxChars ?? MAX_PRIOR_TRAJECTORIES_CHARS);
      return { hits, hint };
    }
  };
}

export interface TrajectDbSlashCommandInput {
  readonly bridge: TrajectDbBridge;
  readonly io: ChatCommandIo;
  readonly json: boolean;
}

function formatStatusHuman(status: TrajectDbBridgeStatus): string {
  const statusUrl = ownField(status, "url");
  const lastRemoteError = ownField(status, "lastRemoteError");
  const conn = status.connected && statusUrl !== undefined
    ? `connected (${statusUrl})`
    : `local-fallback${statusUrl !== undefined ? ` (server unreachable: ${statusUrl})` : ""}`;
  return [
    "",
    `  TrajectDB        : ${conn}`,
    `  local store      : ${status.storePath}`,
    `  trajectories     : ${status.totalTrajectories} total (${status.workspaceTrajectories} in this workspace)`,
    `  pre-turn recall  : ${status.recallEnabled ? "on" : "off"}  (toggle: /trajectdb recall on|off)`,
    ...(status.lastRecordedId !== undefined ? [`  latest trace     : ${status.lastRecordedId}  (inspect: /trajectdb inspect ${status.lastRecordedId})`] : []),
    ...(status.legacyRecoveryNotice !== undefined ? [`  older history    : ${status.legacyRecoveryNotice}`] : []),
    ...(status.droppedRemoteRecords > 0
      ? [`  dropped records  : ${status.droppedRemoteRecords} chat turn(s) not sent to the server (kept in the local store)${lastRemoteError !== undefined ? `; last: ${lastRemoteError}` : ""}`]
      : []),
    "  commands         : /trajectdb status | recent [n] | search <query> | inspect <id> | connect <url> | recall on|off",
    ""
  ].join("\n") + "\n";
}

function truncateGoalLine(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  if (clean.length <= maxChars) return clean;
  const slice = clean.slice(0, Math.max(1, maxChars - 1));
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxChars * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}…`;
}

function formatTrajectoryCost(record: ChatTrajectoryRecord): string {
  return record.costPriced === false ? "unpriced" : `$${record.costUsd.toFixed(4)}`;
}

function formatRecentHuman(records: readonly ChatTrajectoryRecord[]): string {
  if (records.length === 0) {
    return "\n  No trajectories recorded yet. Complete a turn and run /trajectdb recent.\n\n";
  }
  const lines = ["", `  Recent trajectories (${records.length}):`];
  for (const r of records) {
    const goal = truncateGoalLine(r.goal, 72);
    lines.push(
      `    ${r.id}  [${r.status}|${r.verifyVerdict}]  ${r.model}  tools=${r.toolsUsed.length}  files=${r.filesChanged.length}  ${r.durationMs}ms  ${formatTrajectoryCost(r)} — ${goal}`
    );
  }
  lines.push("  Inspect one: /trajectdb inspect <id>", "");
  return `${lines.join("\n")}\n`;
}

function formatSearchHuman(query: string, hits: readonly TrajectorySearchHit[]): string {
  if (hits.length === 0) {
    return `\n  No trajectories matched "${query}".\n\n`;
  }
  const lines = ["", `  Trajectories matching "${query}" (${hits.length}):`];
  for (const hit of hits) {
    const r = hit.record;
    const goal = truncateGoalLine(r.goal, 68);
    const scope = hit.sameWorkspace ? "same-ws" : "other-ws";
    lines.push(`    ${r.id}  score=${hit.score.toFixed(2)}  [${r.status}|${r.verifyVerdict}|${scope}] — ${goal}`);
    if (r.lessons.length > 0) {
      lines.push(`      lesson: ${truncateGoalLine(r.lessons[0]!, 120)}`);
    }
  }
  lines.push("");
  return `${lines.join("\n")}\n`;
}

function formatAuditHuman(sessionId: string, records: readonly ChatTrajectoryRecord[]): string {
  if (records.length === 0) return `\n  No audit records found for session ${sessionId}.\n\n`;
  const lines = ["", `  Audit session: ${sessionId}`, `  records     : ${records.length}`];
  for (const [index, record] of records.entries()) {
    lines.push(
      `\n  ${index + 1}. ${record.timestamp}  ${record.id}  [${record.status}]`,
      `     request  : ${record.goal}`,
      `     run/trace: ${record.runId ?? "none"} / ${record.traceId ?? "none"}`,
      `     tools    : ${record.toolCalls?.map((call) => `${call.name}#${call.id}`).join(", ") || record.toolsUsed.join(", ") || "none"}`,
      `     approvals: ${record.approvals?.map((approval) => `${approval.tool ?? approval.command ?? approval.id}=${approval.decision} by ${approval.actor}`).join(", ") || "none"}`,
      `     checkpoint: ${record.checkpointId ?? "none"}`,
      `     files/diff: ${record.filesChanged.join(", ") || "none"}${record.diffRef === undefined ? "" : ` · ${record.diffRef.path}`}`
    );
  }
  lines.push("", "  JSON export: /traces audit session <id> --json", "");
  return `${lines.join("\n")}\n`;
}

function formatInspectHuman(record: ChatTrajectoryRecord): string {
  return [
    "",
    `  trajectory : ${record.id}`,
    `  status     : ${record.status} · verify=${record.verifyVerdict} · model=${record.model}`,
    `  workspace  : ${record.workspace}`,
    `  timestamp  : ${record.timestamp} · duration=${record.durationMs}ms · cost=${formatTrajectoryCost(record)} (${record.tokens.input} in / ${record.tokens.output} out)`,
    `  goal       : ${record.goal}`,
    `  tools      : ${record.toolsUsed.length > 0 ? record.toolsUsed.join(", ") : "none"}`,
    `  tool calls : ${record.toolCalls === undefined || record.toolCalls.length === 0 ? "none" : record.toolCalls.map((call) => `${call.name}#${call.id}${call.ok ? "✓" : "✗"}`).join(", ")}`,
    `  files      : ${record.filesChanged.length > 0 ? record.filesChanged.join(", ") : "none"}`,
    `  approvals  : ${record.approvals === undefined || record.approvals.length === 0 ? "none" : record.approvals.map((approval) => `${approval.tool ?? approval.command ?? approval.id}=${approval.decision} by ${approval.actor}`).join(", ")}`,
    `  checkpoint : ${record.checkpointId ?? "none"}`,
    `  run/trace  : ${record.runId ?? "none"} / ${record.traceId ?? "none"}`,
    ...(record.diffRef !== undefined ? [`  diff ref   : ${record.diffRef.path} (${record.diffRef.sha256})`] : ["  diff ref   : none"]),
    ...(record.lessons.length > 0 ? ["  lessons    :", ...record.lessons.map((l) => `    - ${l}`)] : ["  lessons    : none"]),
    ""
  ].join("\n") + "\n";
}

/**
 * `/trajectdb` (alias `/traces`) slash command:
 *   /trajectdb [status]
 *   /trajectdb recent [n]
 *   /trajectdb search <query>
 *   /trajectdb inspect <id>
 *   /trajectdb connect <url>
 *   /trajectdb recall on|off
 */
export function createTrajectDbSlashCommand<Ctx>(
  input: TrajectDbSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/trajectdb",
    aliases: ["/traces"],
    summary: "inspect recorded trajectories, search past runs, and toggle TrajectDB recall (/trajectdb [status|recent|search|inspect|connect|recall])",
    acceptsArgs: true,
    source: "builtin",
    run: async (line: string) => {
      const rawTokens = line.trim().split(/\s+/).slice(1);
      const inlineJson = input.json || rawTokens.includes("--json");
      const tokens = rawTokens.filter((t) => t !== "--json");
      const sub = (tokens[0] ?? "status").toLowerCase();

      if (sub === "status") {
        const status = input.bridge.getStatus();
        if (inlineJson) {
          writeOut(input.io, `${JSON.stringify({ trajectdb: status })}\n`);
        } else {
          writeOut(input.io, formatStatusHuman(status));
        }
        return;
      }

      if (sub === "recent") {
        const parsedN = tokens[1] !== undefined ? Number.parseInt(tokens[1], 10) : 5;
        const limit = Number.isFinite(parsedN) && parsedN > 0 ? parsedN : 5;
        const records = input.bridge.listRecent(limit);
        if (inlineJson) {
          writeOut(input.io, `${JSON.stringify({
            trajectdb: {
              protocol: TRAJECTDB_BRIDGE_PROTOCOL,
              action: "recent",
              count: records.length,
              records
            }
          })}\n`);
        } else {
          writeOut(input.io, formatRecentHuman(records));
          const legacyRecoveryNotice = records.length === 0 ? input.bridge.getStatus().legacyRecoveryNotice : undefined;
          if (legacyRecoveryNotice !== undefined) {
            writeOut(input.io, `  ${legacyRecoveryNotice}\n\n`);
          }
        }
        return;
      }

      if (sub === "search") {
        const query = tokens.slice(1).join(" ").trim();
        if (query.length === 0) {
          if (inlineJson) {
            writeOut(input.io, `${JSON.stringify({
              trajectdb: {
                protocol: TRAJECTDB_BRIDGE_PROTOCOL,
                action: "search",
                ok: false,
                error: "Usage: /trajectdb search <query>"
              }
            })}\n`);
          } else {
            writeOut(input.io, "Usage: /trajectdb search <query>\n");
          }
          return;
        }
        const hits = await input.bridge.search(query, { limit: 8 });
        if (inlineJson) {
          writeOut(input.io, `${JSON.stringify({
            trajectdb: {
              protocol: TRAJECTDB_BRIDGE_PROTOCOL,
              action: "search",
              query,
              count: hits.length,
              hits
            }
          })}\n`);
        } else {
          writeOut(input.io, formatSearchHuman(query, hits));
        }
        return;
      }

      if (sub === "audit") {
        const sessionId = tokens[1]?.toLowerCase() === "session" ? tokens[2]?.trim() ?? "" : "";
        if (sessionId.length === 0) {
          writeOut(input.io, inlineJson
            ? `${JSON.stringify({ trajectdb: { protocol: TRAJECTDB_BRIDGE_PROTOCOL, action: "audit", ok: false, error: "Usage: /traces audit session <id>" } })}\n`
            : "Usage: /traces audit session <id>\n");
          return;
        }
        const records = input.bridge.auditSession(sessionId);
        if (inlineJson) {
          writeOut(input.io, `${JSON.stringify({
            trajectdb: { protocol: TRAJECTDB_BRIDGE_PROTOCOL, action: "audit", ok: true, sessionId, count: records.length, records }
          })}\n`);
        } else {
          writeOut(input.io, formatAuditHuman(sessionId, records));
        }
        return;
      }

      if (sub === "inspect") {
        const id = tokens[1]?.trim() ?? "";
        if (id.length === 0) {
          if (inlineJson) {
            writeOut(input.io, `${JSON.stringify({
              trajectdb: {
                protocol: TRAJECTDB_BRIDGE_PROTOCOL,
                action: "inspect",
                ok: false,
                error: "Usage: /trajectdb inspect <id>"
              }
            })}\n`);
          } else {
            writeOut(input.io, "Usage: /trajectdb inspect <id>\n");
          }
          return;
        }
        const record = input.bridge.inspect(id);
        if (record === undefined) {
          const legacyRecoveryNotice = input.bridge.getStatus().legacyRecoveryNotice;
          if (inlineJson) {
            writeOut(input.io, `${JSON.stringify({
              trajectdb: {
                protocol: TRAJECTDB_BRIDGE_PROTOCOL,
                action: "inspect",
                ok: false,
                id,
                error: `Trajectory "${id}" not found.`,
                ...(legacyRecoveryNotice !== undefined ? { legacyRecoveryNotice } : {})
              }
            })}\n`);
          } else {
            writeOut(
              input.io,
              `Trajectory "${id}" not found. Use /trajectdb recent to list ids.\n`
                + (legacyRecoveryNotice !== undefined ? `${legacyRecoveryNotice}\n` : "")
            );
          }
          return;
        }
        if (inlineJson) {
          writeOut(input.io, `${JSON.stringify({
            trajectdb: {
              protocol: TRAJECTDB_BRIDGE_PROTOCOL,
              action: "inspect",
              ok: true,
              record
            }
          })}\n`);
        } else {
          writeOut(input.io, formatInspectHuman(record));
        }
        return;
      }

      if (sub === "connect") {
        const url = tokens[1]?.trim() ?? "";
        if (url.length === 0) {
          if (inlineJson) {
            writeOut(input.io, `${JSON.stringify({
              trajectdb: {
                protocol: TRAJECTDB_BRIDGE_PROTOCOL,
                action: "connect",
                ok: false,
                error: "Usage: /trajectdb connect <http(s)://host:port>"
              }
            })}\n`);
          } else {
            writeOut(input.io, "Usage: /trajectdb connect <http(s)://host:port>\n");
          }
          return;
        }
        const result = await input.bridge.probeAndConnect(url, { persist: true });
        if (inlineJson) {
          writeOut(input.io, `${JSON.stringify({
            trajectdb: {
              protocol: TRAJECTDB_BRIDGE_PROTOCOL,
              action: "connect",
              ...result
            }
          })}\n`);
        } else if (result.connected) {
          const connectedUrl = ownField(result, "url");
          writeOut(input.io, `\n  TrajectDB connected: ${connectedUrl ?? ""}${result.persisted ? " (saved to config)" : ""}\n\n`);
        } else {
          writeOut(input.io, `\n  TrajectDB connect failed: ${result.error ?? "unreachable"} — local JSONL fallback remains active.\n\n`);
        }
        return;
      }

      if (sub === "recall") {
        const toggle = tokens[1]?.trim().toLowerCase();
        if (toggle !== "on" && toggle !== "off") {
          const current = input.bridge.isRecallEnabled();
          if (inlineJson) {
            writeOut(input.io, `${JSON.stringify({
              trajectdb: {
                protocol: TRAJECTDB_BRIDGE_PROTOCOL,
                action: "recall",
                ok: false,
                recallEnabled: current,
                error: "Usage: /trajectdb recall on|off"
              }
            })}\n`);
          } else {
            writeOut(input.io, `TrajectDB pre-turn recall is currently ${current ? "on" : "off"}. Usage: /trajectdb recall on|off\n`);
          }
          return;
        }
        const updated = input.bridge.setRecallEnabled(toggle === "on");
        if (inlineJson) {
          writeOut(input.io, `${JSON.stringify({
            trajectdb: {
              protocol: TRAJECTDB_BRIDGE_PROTOCOL,
              action: "recall",
              ok: true,
              ...updated
            }
          })}\n`);
        } else {
          writeOut(
            input.io,
            `\n  TrajectDB pre-turn recall: ${updated.recallEnabled ? "on" : "off"}${updated.persisted ? " (saved to config)" : ""}\n\n`
          );
        }
        return;
      }

      const usage = "Usage: /trajectdb [status | recent [n] | search <query> | inspect <id> | connect <url> | recall on|off]";
      if (inlineJson) {
        writeOut(input.io, `${JSON.stringify({
          trajectdb: {
            protocol: TRAJECTDB_BRIDGE_PROTOCOL,
            ok: false,
            error: usage
          }
        })}\n`);
      } else {
        writeOut(input.io, `${usage}\n`);
      }
    }
  };
}

function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/gu, "").toLowerCase();
    return host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/u.test(host);
  } catch {
    return false;
  }
}
