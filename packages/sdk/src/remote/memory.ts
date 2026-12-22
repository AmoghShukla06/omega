// Omega Memory Dreaming client resource for the TS SDK (`@future-agi/omega-sdk`).
//
// Talks to the governed `/os/memory/dream/*` endpoints:
//   POST /os/memory/dream/run
//   GET  /os/memory/dream/schedule
//   POST /os/memory/dream/schedule
//   GET  /os/memory/dream/history
//   POST /os/memory/dream/:id/rollback

import { RemoteAgentError } from "./errors.js";

export interface RemoteMemoryRequestOptions {
  readonly signal?: AbortSignal | undefined;
}

export interface RemoteMemoryDreamOptions extends RemoteMemoryRequestOptions {
  /** Preview all 4 phases and produce a DreamReceipt without mutating memory. */
  readonly dryRun?: boolean;
  /** Maximum USD budget for this dream cycle. */
  readonly maxCostUsd?: number;
  /** Maximum token budget for this dream cycle. */
  readonly maxTokens?: number;
  /** Optional scope filter (e.g. "workspace", "agent", "org"). */
  readonly scope?: string;
  /** Contradiction handling policy ("auto-safe" | "flag-only"). */
  readonly conflictPolicy?: "auto-safe" | "flag-only";
  /** Optional actor attribution. */
  readonly actor?: string;
}

export interface RemoteMemoryDreamScheduleOptions extends RemoteMemoryRequestOptions {
  /** Enable or disable scheduled dreaming. */
  readonly enabled?: boolean;
  /** 5-field UTC cron expression or alias (e.g. "0 3 * * *", "@nightly"). */
  readonly cron?: string;
  /** Trigger a dream cycle after this many milliseconds of inactivity. */
  readonly idleAfterMs?: number;
  /** Maximum USD cost per scheduled dream cycle. */
  readonly maxCostUsd?: number;
  /** Maximum tokens per scheduled dream cycle. */
  readonly maxTokens?: number;
  /** Whether scheduled runs default to dry-run preview mode. */
  readonly dryRun?: boolean;
}

export interface RemoteMemoryDreamHistoryOptions extends RemoteMemoryRequestOptions {
  /** Maximum number of receipts to return (newest first). */
  readonly limit?: number;
  /** Optional scope filter. */
  readonly scope?: string;
}

export interface RemoteDreamMetrics {
  readonly beforeRecordCount: number;
  readonly afterRecordCount: number;
  readonly beforeTokenEstimate: number;
  readonly afterTokenEstimate: number;
  readonly episodesMerged: number;
  readonly abstractionsCreated: number;
  readonly conflictsDetected: number;
  readonly conflictsResolved: number;
  readonly conflictsFlagged: number;
  readonly echoesDemoted: number;
  readonly reweightedRecords: number;
  readonly lessonsSynthesized: number;
  readonly recordsPruned: number;
  readonly decayedEvicted: number;
  readonly expiredPurged: number;
  readonly eventLogCompacted: number;
  readonly tokensReclaimed: number;
  readonly tokensUsed: number;
  readonly costUsd: number;
}

export interface RemoteDreamPhaseSummary {
  readonly phase: 1 | 2 | 3 | 4;
  readonly name: string;
  readonly status: "completed" | "budget_capped" | "skipped";
  readonly durationMs: number;
  readonly tokensUsed: number;
  readonly costUsd: number;
  readonly detail: string;
}

export interface RemoteDreamDiffEntry {
  readonly action: "added" | "superseded" | "demoted" | "reweighted" | "pruned" | "flagged";
  readonly phase: 1 | 2 | 3 | 4;
  readonly recordId: string;
  readonly kind?: string;
  readonly scope: string;
  readonly summary: string;
  readonly beforeImportance?: number;
  readonly afterImportance?: number;
  readonly consolidatedFrom?: readonly string[];
  readonly supersededBy?: string;
}

export interface RemoteDreamReceipt {
  readonly protocol: string;
  readonly dreamId: string;
  readonly status: "applied" | "dry_run" | "rolled_back";
  readonly dryRun: boolean;
  readonly applied: boolean;
  readonly reversible: boolean;
  readonly trigger: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly budget: {
    readonly maxCostUsd: number;
    readonly maxTokens: number;
    readonly exhausted: boolean;
    readonly stoppedAtPhase?: 1 | 2 | 3 | 4;
  };
  readonly metrics: RemoteDreamMetrics;
  readonly phases: readonly RemoteDreamPhaseSummary[];
  readonly diff: readonly RemoteDreamDiffEntry[];
  readonly rolledBackAt?: string;
}

export interface RemoteDreamScheduleConfig {
  readonly protocol: string;
  readonly enabled: boolean;
  readonly cron: string;
  readonly idleAfterMs: number;
  readonly maxCostUsd: number;
  readonly maxTokens: number;
  readonly dryRun?: boolean;
  readonly updatedAt: string;
}

export interface RemoteDreamScheduleState {
  readonly schedule: RemoteDreamScheduleConfig;
  readonly running: boolean;
  readonly activeDreamId?: string;
  readonly nextCronRunAt?: string;
  readonly lastActivityAt?: string;
  readonly idleForMs?: number;
  readonly idleDue?: boolean;
  readonly totalDreams?: number;
}

export interface RemoteDreamHistory {
  readonly items: readonly RemoteDreamReceipt[];
  readonly total: number;
  readonly latestReceipt?: RemoteDreamReceipt;
}

export interface RemoteDreamRollbackResult {
  readonly protocol: string;
  readonly dreamId: string;
  readonly restored: true;
  readonly byteExact: boolean;
  readonly restoredAt: string;
  readonly restoredRecordCount: number;
  readonly expectedStateSha256: string;
  readonly actualStateSha256: string;
}

/** Governed memory Dreaming client surface (`client.memory`). */
export interface RemoteMemory {
  /** Execute (or dry-run preview) a 4-phase sleep consolidation dream cycle. */
  dream(options?: RemoteMemoryDreamOptions): Promise<RemoteDreamReceipt>;
  /** Configure or update the recurring cron / idle-time dreaming schedule (or read current schedule when called with no fields). */
  scheduleDream(options?: RemoteMemoryDreamScheduleOptions): Promise<RemoteDreamScheduleState>;
  /** List persisted DreamReceipts (newest first). */
  dreamHistory(options?: RemoteMemoryDreamHistoryOptions): Promise<RemoteDreamHistory>;
  /** Roll back a previously applied dream cycle by id, restoring exact pre-dream state. */
  rollbackDream(dreamId: string, options?: RemoteMemoryRequestOptions): Promise<RemoteDreamRollbackResult>;
}

interface RemoteMemoryTransport {
  get<T>(path: string, signal?: AbortSignal): Promise<T>;
  send<T>(
    method: "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
    signal?: AbortSignal
  ): Promise<T>;
}

function own<T>(obj: unknown, key: string): T | undefined {
  if (obj === null || typeof obj !== "object") return undefined;
  return Object.hasOwn(obj, key) ? ((obj as Record<string, unknown>)[key] as T) : undefined;
}

function checkNonNegNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RemoteAgentError(400, "invalid_request", `${field} must be a non-negative finite number.`);
  }
  return value;
}

function checkDreamId(dreamId: unknown): string {
  if (typeof dreamId !== "string" || dreamId.trim().length === 0) {
    throw new RemoteAgentError(400, "invalid_request", "dreamId must be a non-empty string.");
  }
  const id = dreamId.trim();
  if (id === "." || id === "..") throw new RemoteAgentError(400, "invalid_request", "dreamId cannot be a dot segment.");
  return encodeURIComponent(id);
}

function unwrapReceipt(raw: unknown): RemoteDreamReceipt {
  const nested = own<RemoteDreamReceipt>(raw, "receipt");
  return nested ?? (raw as RemoteDreamReceipt);
}

function unwrapRollback(raw: unknown): RemoteDreamRollbackResult {
  const nested = own<RemoteDreamRollbackResult>(raw, "rollback");
  return nested ?? (raw as RemoteDreamRollbackResult);
}

export function createRemoteMemory(transport: RemoteMemoryTransport): RemoteMemory {
  return {
    async dream(options?: RemoteMemoryDreamOptions): Promise<RemoteDreamReceipt> {
      const signal = own<AbortSignal>(options, "signal");
      const body: Record<string, unknown> = {};
      const dryRun = own<boolean>(options, "dryRun");
      if (dryRun !== undefined) {
        if (typeof dryRun !== "boolean") {
          throw new RemoteAgentError(400, "invalid_request", "dryRun must be a boolean.");
        }
        body["dryRun"] = dryRun;
      }
      const maxCostUsd = checkNonNegNumber(own(options, "maxCostUsd"), "maxCostUsd");
      if (maxCostUsd !== undefined) body["maxCostUsd"] = maxCostUsd;
      const maxTokens = checkNonNegNumber(own(options, "maxTokens"), "maxTokens");
      if (maxTokens !== undefined) body["maxTokens"] = maxTokens;
      const scope = own<string>(options, "scope");
      if (scope !== undefined) body["scope"] = scope;
      const conflictPolicy = own<string>(options, "conflictPolicy");
      if (conflictPolicy !== undefined) body["conflictPolicy"] = conflictPolicy;
      const actor = own<string>(options, "actor");
      if (actor !== undefined) body["actor"] = actor;

      const raw = await transport.send<unknown>("POST", "/os/memory/dream/run", body, {}, signal);
      return unwrapReceipt(raw);
    },

    async scheduleDream(options?: RemoteMemoryDreamScheduleOptions): Promise<RemoteDreamScheduleState> {
      const signal = own<AbortSignal>(options, "signal");
      const body: Record<string, unknown> = {};
      const enabled = own<boolean>(options, "enabled");
      if (enabled !== undefined) {
        if (typeof enabled !== "boolean") {
          throw new RemoteAgentError(400, "invalid_request", "enabled must be a boolean.");
        }
        body["enabled"] = enabled;
      }
      const cron = own<string>(options, "cron");
      if (cron !== undefined) {
        if (typeof cron !== "string" || cron.trim().length === 0) {
          throw new RemoteAgentError(400, "invalid_request", "cron must be a non-empty string.");
        }
        body["cron"] = cron.trim();
      }
      const idleAfterMs = checkNonNegNumber(own(options, "idleAfterMs"), "idleAfterMs");
      if (idleAfterMs !== undefined) body["idleAfterMs"] = idleAfterMs;
      const maxCostUsd = checkNonNegNumber(own(options, "maxCostUsd"), "maxCostUsd");
      if (maxCostUsd !== undefined) body["maxCostUsd"] = maxCostUsd;
      const maxTokens = checkNonNegNumber(own(options, "maxTokens"), "maxTokens");
      if (maxTokens !== undefined) body["maxTokens"] = maxTokens;
      const dryRun = own<boolean>(options, "dryRun");
      if (dryRun !== undefined) body["dryRun"] = dryRun;

      if (Object.keys(body).length === 0) {
        return transport.get<RemoteDreamScheduleState>("/os/memory/dream/schedule", signal);
      }
      return transport.send<RemoteDreamScheduleState>("POST", "/os/memory/dream/schedule", body, {}, signal);
    },

    async dreamHistory(options?: RemoteMemoryDreamHistoryOptions): Promise<RemoteDreamHistory> {
      const signal = own<AbortSignal>(options, "signal");
      const params = new URLSearchParams();
      const limit = checkNonNegNumber(own(options, "limit"), "limit");
      if (limit !== undefined) params.set("limit", String(Math.floor(limit)));
      const scope = own<string>(options, "scope");
      if (scope !== undefined && scope.trim().length > 0) params.set("scope", scope.trim());
      const qs = params.toString();
      return transport.get<RemoteDreamHistory>(`/os/memory/dream/history${qs ? `?${qs}` : ""}`, signal);
    },

    async rollbackDream(dreamId: string, options?: RemoteMemoryRequestOptions): Promise<RemoteDreamRollbackResult> {
      const segment = checkDreamId(dreamId);
      const signal = own<AbortSignal>(options, "signal");
      const raw = await transport.send<unknown>("POST", `/os/memory/dream/${segment}/rollback`, {}, {}, signal);
      return unwrapRollback(raw);
    }
  };
}
