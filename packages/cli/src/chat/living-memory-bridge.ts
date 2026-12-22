/**
 * Living Memory End-to-End Coordinator for `omega chat`.
 *
 * Unifies `@omega/core` MemoryStore + `DreamingEngine` + `TrajectDbBridge`:
 * - Non-blocking, local-first, secret-redacted episodic auto-capture of verified task outcomes and
 *   lessons after substantive turns (never pollutes `user-fact` tags and strictly respects `userId`
 *   tenancy isolation).
 * - Bounded episodic lesson auto-recall complementing user-fact recall & TrajectDB trajectory recall.
 * - Tracks live recall count, captured episode count, and Dreaming consolidation cycles; emits a
 *   clean, one-shot readiness notice when enough new episodes accumulate for `/dream`.
 */
import {
  applyPlaybookLifecycleTransitions,
  DreamingEngine,
  extractPlaybookFromRecord,
  recordPlaybookOutcome,
  recordPlaybookRecall,
  type DreamReceipt,
  type LivingTenantBinding,
  type MemoryRecord,
  type MemoryStore,
  type ProceduralPlaybook
} from "@omega/core";
import { ownField } from "../own-fields.js";
import { redactSensitiveText } from "./local-diagnostics.js";
import { isQuestionOnlyUserInput } from "./question-only.js";
import type { TrajectDbBridge } from "./trajectdb-bridge.js";

/** A procedural playbook a turn's memory recall put in front of the model, with the record that holds it. */
export interface RecalledPlaybook {
  readonly recordId: string;
  readonly playbook: ProceduralPlaybook;
}

/**
 * The playbooks a turn offers the model from its memory search hits (`{ record }` results or bare records): at most
 * three, one per record, and never one the feedback loop archived or demoted after recorded failures (the living
 * brief leaves those out too). A malformed hit is skipped and never stops the rest of the recall.
 */
export function selectRecalledPlaybooks(hits: readonly unknown[]): RecalledPlaybook[] {
  const selected: RecalledPlaybook[] = [];
  for (const hit of hits) {
    try {
      const nested = typeof hit === "object" && hit !== null ? (hit as { record?: unknown }).record : undefined;
      const record = (typeof nested === "object" && nested !== null ? nested : hit) as MemoryRecord | null | undefined;
      if (typeof record !== "object" || record === null || typeof record.id !== "string") continue;
      const playbook = extractPlaybookFromRecord(record);
      if (playbook === undefined || playbook.status === "archived" || playbook.status === "demoted") continue;
      if (selected.some((item) => item.recordId === record.id)) continue;
      selected.push({ recordId: record.id, playbook });
      if (selected.length >= 3) break;
    } catch {
      // A malformed memory row must not suppress the rest of this turn's recall.
    }
  }
  return selected;
}

export const DEFAULT_DREAM_READY_THRESHOLD = 5;
export const LIVING_MEMORY_EPISODE_TAG = "episode";
export const LIVING_MEMORY_OUTCOME_TAG = "task-outcome";
const MAX_EPISODE_CONTENT_CHARS = 420;
const MAX_RECALL_HINT_CHARS = 900;

export interface LivingMemoryTelemetry {
  readonly enabled: boolean;
  readonly recallCount: number;
  readonly episodesCaptured: number;
  readonly episodesSinceLastDream: number;
  readonly dreamCount: number;
  readonly dreamReadyThreshold: number;
  readonly dreamReady: boolean;
  readonly lastDreamAt?: string;
  readonly trajectDbCount?: number;
}

export interface CaptureTaskEpisodeInput {
  readonly goal: string;
  readonly status: "completed" | "failed" | "interrupted";
  readonly verifyVerdict?: string;
  readonly toolsUsed?: readonly string[];
  readonly filesChanged?: readonly string[];
  readonly lessons?: readonly string[];
  readonly trajectoryId?: string;
  /** Procedural playbooks that were surfaced to this turn before its verified outcome. */
  readonly recalledPlaybookIds?: readonly string[];
  readonly sessionId: string;
  readonly runId?: string;
}

export interface CaptureTaskEpisodeResult {
  readonly captured: boolean;
  readonly recordId?: string;
  readonly dreamNotice?: string;
}

export interface LivingMemoryCoordinatorOptions {
  readonly memory: MemoryStore | undefined;
  readonly projectId: string;
  /** Absolute workspace root path so TrajectDB workspace filtering counts dream entries accurately. */
  readonly workspaceRoot?: string;
  readonly agentId: string;
  readonly userId?: string;
  readonly enabled?: boolean;
  readonly dreamThreshold?: number;
  readonly dreamStateDir?: string;
  readonly trajectDb?: TrajectDbBridge;
}

export interface LivingMemoryCoordinator {
  isEnabled(): boolean;
  /** Count recall and asynchronously stamp any procedural playbooks that reached the turn. */
  recordRecall(count: number, playbookRecordIds?: readonly string[]): void;
  captureTaskEpisode(input: CaptureTaskEpisodeInput): Promise<CaptureTaskEpisodeResult>;
  recallTaskEpisodes(query: string, options?: { readonly limit?: number; readonly maxChars?: number }): Promise<{
    readonly records: readonly MemoryRecord[];
    readonly hint: string | undefined;
  }>;
  observeDreamCycle(receipt: DreamReceipt): Promise<void>;
  refreshDreamHistory(): Promise<number>;
  telemetry(): LivingMemoryTelemetry;
}

/** Tools that only read memory: a turn that used nothing else did no task work worth an episode. */
const MEMORY_LOOKUP_ONLY_TOOLS: ReadonlySet<string> = new Set(["recall", "memory_search", "memory_recall", "memory_list"]);
/** Tools that only read (memory or files). A question answered with these alone was a lookup, not a task. */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([...MEMORY_LOOKUP_ONLY_TOOLS, "grep", "find_files", "file_list", "file_read", "glob"]);

function isSubstantiveTaskTurn(input: CaptureTaskEpisodeInput): boolean {
  const hasWorkTools = (input.toolsUsed ?? []).some((name) => !MEMORY_LOOKUP_ONLY_TOOLS.has(name));
  const hasFiles = (input.filesChanged?.length ?? 0) > 0;
  const hasLessons = (input.lessons?.length ?? 0) > 0;
  const hasVerifiedOutcome = input.verifyVerdict === "pass"
    || input.verifyVerdict === "warn"
    || input.verifyVerdict === "fail";
  if (hasFiles || hasLessons || hasVerifiedOutcome) return true;
  // a question ("What is the vault code for agent a00911?") answered by reading alone is not a task. Its
  // "Task [completed|verify:skipped]: <question>" episode would outrank the fact that answers the next question.
  if ((input.toolsUsed ?? []).every((name) => READ_ONLY_TOOLS.has(name)) && isQuestionOnlyUserInput(input.goal)) return false;
  return hasWorkTools && input.goal.trim().length >= 16;
}

function formatEpisodeContent(input: CaptureTaskEpisodeInput): string {
  const cleanGoal = redactSensitiveText(input.goal).replace(/\s+/gu, " ").trim().slice(0, 160);
  const verdict = input.verifyVerdict ?? "unverified";
  const parts: string[] = [`Task [${input.status}|verify:${verdict}]: ${cleanGoal}`];
  const files = (input.filesChanged ?? []).slice(0, 5).map((f) => redactSensitiveText(f));
  if (files.length > 0) {
    parts.push(`files=${files.join(",")}`);
  }
  const tools = [...new Set(input.toolsUsed ?? [])].slice(0, 5);
  if (tools.length > 0) {
    parts.push(`tools=${tools.join(",")}`);
  }
  const lessons = (input.lessons ?? []).slice(0, 2).map((l) => redactSensitiveText(l).replace(/\s+/gu, " ").trim());
  if (lessons.length > 0) {
    parts.push(`lesson: ${lessons.join("; ")}`);
  }
  const combined = parts.join(" | ");
  return combined.length > MAX_EPISODE_CONTENT_CHARS
    ? `${combined.slice(0, MAX_EPISODE_CONTENT_CHARS - 1)}…`
    : combined;
}

function isEpisodeRecord(record: MemoryRecord): boolean {
  const tags = Object.hasOwn(record, "tags") ? ownField(record, "tags") : undefined;
  return Array.isArray(tags) && (tags.includes(LIVING_MEMORY_EPISODE_TAG) || tags.includes(LIVING_MEMORY_OUTCOME_TAG));
}

function recordMatchesScope(
  record: MemoryRecord,
  projectId: string,
  agentId: string,
  userId: string | undefined
): boolean {
  const recAgent = Object.hasOwn(record, "agentId") ? ownField(record, "agentId") : undefined;
  if (recAgent !== undefined && recAgent !== agentId) return false;
  const recScope = Object.hasOwn(record, "scope") ? ownField(record, "scope") : undefined;
  const recWorkspace = Object.hasOwn(record, "workspaceId") ? ownField(record, "workspaceId") : undefined;
  if (recWorkspace !== projectId) return false;
  if (userId !== undefined) {
    const recOwner = Object.hasOwn(record, "ownerId") ? ownField(record, "ownerId") : undefined;
    return recScope === "user" && recOwner === userId;
  }
  return recScope === "workspace";
}

function livingTenant(options: LivingMemoryCoordinatorOptions, ownerUserId: string | undefined): LivingTenantBinding {
  return {
    scope: ownerUserId !== undefined ? "user" : "workspace",
    workspaceId: options.projectId,
    agentId: options.agentId,
    ...(ownerUserId !== undefined ? { ownerId: ownerUserId } : {}),
    strict: false
  };
}

export function formatDreamReadyNotice(episodesSinceLastDream: number): string {
  return `🌙 ${episodesSinceLastDream} new task episode${episodesSinceLastDream === 1 ? "" : "s"} captured — run /dream to consolidate memory & synthesize lessons`;
}

export function formatLivingMemoryStatusLine(telemetry: LivingMemoryTelemetry): string {
  const parts = [
    `living memory: ${telemetry.recallCount} recalled`,
    `${telemetry.episodesSinceLastDream} new episode${telemetry.episodesSinceLastDream === 1 ? "" : "s"}`,
    `${telemetry.dreamCount} dream${telemetry.dreamCount === 1 ? "" : "s"}`
  ];
  if (telemetry.dreamReady) {
    parts.push("ready for /dream");
  }
  if (telemetry.trajectDbCount !== undefined && telemetry.trajectDbCount > 0) {
    parts.push(`${telemetry.trajectDbCount} trace${telemetry.trajectDbCount === 1 ? "" : "s"}`);
  }
  return parts.join(" · ");
}

/** Create a live per-session Living Memory coordinator. */
export function createLivingMemoryCoordinator(
  options: LivingMemoryCoordinatorOptions
): LivingMemoryCoordinator {
  const enabled = options.enabled !== false && options.memory !== undefined;
  const ownerUserId = ownField(options, "userId");
  const dreamReadyThreshold = Math.max(1, options.dreamThreshold ?? DEFAULT_DREAM_READY_THRESHOLD);
  let recallCount = 0;
  let episodesCaptured = 0;
  let episodesSinceLastDream = 0;
  let dreamCount = 0;
  let lastDreamAt: string | undefined;
  let notifiedAtEpisodeCount = 0;
  let pendingPlaybookRecalls: Promise<void> = Promise.resolve();
  const tenant = livingTenant(options, ownerUserId);

  return {
    isEnabled: () => enabled,
    recordRecall(count: number, playbookRecordIds: readonly string[] = []): void {
      if (Number.isFinite(count) && count > 0) {
        recallCount += Math.floor(count);
      }
      if (!enabled || options.memory === undefined || playbookRecordIds.length === 0) return;
      const ids = [...new Set(playbookRecordIds.filter((id) => id.trim().length > 0))];
      pendingPlaybookRecalls = pendingPlaybookRecalls
        .then(async () => {
          await Promise.all(ids.map((recordId) => recordPlaybookRecall(options.memory!, tenant, recordId)));
        })
        .catch(() => undefined);
    },
    async captureTaskEpisode(input: CaptureTaskEpisodeInput): Promise<CaptureTaskEpisodeResult> {
      if (!enabled || options.memory === undefined) {
        return { captured: false };
      }
      if (!isSubstantiveTaskTurn(input)) {
        return { captured: false };
      }
      const content = formatEpisodeContent(input);
      if (content.trim().length === 0) {
        return { captured: false };
      }
      const tags = [
        LIVING_MEMORY_EPISODE_TAG,
        LIVING_MEMORY_OUTCOME_TAG,
        input.status === "completed" ? "verified-outcome" : "failure-episode"
      ];
      try {
        // Recall writes are queued so a verified outcome cannot race the increment that makes it
        // empirical. Only pass/fail are evidence; an unverified or warning turn stays neutral.
        await pendingPlaybookRecalls;
        const stored = await options.memory.put({
          scope: ownerUserId !== undefined ? "user" : "workspace",
          ...(ownerUserId !== undefined ? { ownerId: ownerUserId } : {}),
          agentId: options.agentId,
          workspaceId: options.projectId,
          content,
          tags,
          // an episode is not a user fact. Keep it below the 0.4 of a stated fact unless it was verified.
          importance: input.verifyVerdict === "pass" ? 0.45 : 0.3,
          metadata: {
            via: "living-memory",
            sessionId: input.sessionId,
            status: input.status,
            verifyVerdict: input.verifyVerdict ?? "unverified",
            ...(input.trajectoryId !== undefined ? { trajectoryId: input.trajectoryId } : {}),
            ...(input.runId !== undefined ? { runId: input.runId } : {})
          }
        });
        const verifiedPlaybookOutcome: "helped" | "failed" | undefined = input.verifyVerdict === "pass"
          ? "helped"
          : input.verifyVerdict === "fail"
            ? "failed"
            : undefined;
        if (verifiedPlaybookOutcome !== undefined && input.recalledPlaybookIds !== undefined) {
          await Promise.all(input.recalledPlaybookIds
            .filter((recordId, index, ids) => recordId.trim().length > 0 && ids.indexOf(recordId) === index)
            .map((recordId) => recordPlaybookOutcome(options.memory!, tenant, {
              recordId,
              outcome: verifiedPlaybookOutcome,
              episodeId: stored.id,
              reason: `verified turn outcome: ${input.verifyVerdict}`
            }))
          ).catch(() => undefined);
        }
        episodesCaptured += 1;
        episodesSinceLastDream += 1;
        let dreamNotice: string | undefined;
        if (
          episodesSinceLastDream >= dreamReadyThreshold
          && notifiedAtEpisodeCount < dreamReadyThreshold
        ) {
          notifiedAtEpisodeCount = episodesSinceLastDream;
          dreamNotice = formatDreamReadyNotice(episodesSinceLastDream);
        }
        return {
          captured: true,
          recordId: stored.id,
          ...(dreamNotice !== undefined ? { dreamNotice } : {})
        };
      } catch {
        // Non-blocking and fail-soft (e.g., if held-credential guard rejects a write).
        return { captured: false };
      }
    },
    async recallTaskEpisodes(
      query: string,
      opts?: { readonly limit?: number; readonly maxChars?: number }
    ): Promise<{ readonly records: readonly MemoryRecord[]; readonly hint: string | undefined }> {
      if (!enabled || options.memory === undefined) {
        return { records: [], hint: undefined };
      }
      const needle = query.trim();
      if (needle.length < 12) {
        return { records: [], hint: undefined };
      }
      const limit = Math.max(1, Math.min(5, opts?.limit ?? 3));
      const maxChars = Math.max(200, Math.min(MAX_RECALL_HINT_CHARS, opts?.maxChars ?? MAX_RECALL_HINT_CHARS));
      try {
        let matched: MemoryRecord[] = [];
        if (typeof options.memory.search === "function") {
          const hits = await options.memory.search({
            text: needle,
            scopes: ownerUserId !== undefined ? ["user"] : ["workspace"],
            workspaceId: options.projectId,
            agentId: options.agentId,
            ...(ownerUserId !== undefined ? { ownerId: ownerUserId } : {}),
            limit: limit * 3
          });
          matched = hits
            .map((h) => h.record)
            .filter((r) => isEpisodeRecord(r) && recordMatchesScope(r, options.projectId, options.agentId, ownerUserId))
            .slice(0, limit);
        }
        if (matched.length === 0) {
          return { records: [], hint: undefined };
        }
        recallCount += matched.length;
        const lines: string[] = [];
        let used = 0;
        const header = "Relevant verified task episodes from project memory:\n";
        const budget = maxChars - header.length;
        for (const rec of matched) {
          const line = `- ${redactSensitiveText(rec.content).replace(/\s+/gu, " ").trim().slice(0, 240)}`;
          const sep = lines.length > 0 ? 1 : 0;
          if (used + sep + line.length > budget) break;
          lines.push(line);
          used += sep + line.length;
        }
        if (lines.length === 0) return { records: [], hint: undefined };
        return {
          records: matched,
          hint: `${header}${lines.join("\n")}`
        };
      } catch {
        return { records: [], hint: undefined };
      }
    },
    async observeDreamCycle(receipt: DreamReceipt): Promise<void> {
      if (receipt.dryRun) return;
      dreamCount += 1;
      episodesSinceLastDream = 0;
      notifiedAtEpisodeCount = 0;
      lastDreamAt = receipt.finishedAt || new Date().toISOString();
      if (options.memory !== undefined) {
        await applyPlaybookLifecycleTransitions(options.memory, tenant).catch(() => undefined);
      }
      if (options.trajectDb !== undefined) {
        await options.trajectDb.recordTurn({
          workspace: options.workspaceRoot ?? options.projectId,
          goal: `Living Memory dream consolidation (${receipt.dreamId})`,
          model: "dream-engine",
          toolsUsed: ["dream"],
          filesChanged: [],
          verifyVerdict: "pass",
          status: "completed",
          lessons: [
            `Merged ${receipt.metrics.episodesMerged} episodes into ${receipt.metrics.abstractionsCreated} abstractions; synthesized ${receipt.metrics.lessonsSynthesized} lessons; pruned ${receipt.metrics.recordsPruned} noisy records.`
          ],
          tokens: { input: receipt.metrics.tokensUsed, output: 0 },
          costUsd: receipt.metrics.costUsd,
          durationMs: 0
        }).catch(() => undefined);
      }
    },
    async refreshDreamHistory(): Promise<number> {
      if (!enabled || options.memory === undefined) return dreamCount;
      try {
        const engine = new DreamingEngine({
          store: options.memory,
          ...(options.dreamStateDir !== undefined ? { stateDir: options.dreamStateDir } : {})
        });
        const items = await engine.history({ limit: 50, includeUndo: false });
        const completed = items.filter((item) => !item.dryRun);
        if (completed.length > dreamCount) {
          dreamCount = completed.length;
          lastDreamAt = completed[0]?.finishedAt ?? lastDreamAt;
        }
      } catch {
        // Best-effort history refresh.
      }
      return dreamCount;
    },
    telemetry(): LivingMemoryTelemetry {
      const tdbCount = options.trajectDb?.getStatus().totalTrajectories;
      return {
        enabled,
        recallCount,
        episodesCaptured,
        episodesSinceLastDream,
        dreamCount,
        dreamReadyThreshold,
        dreamReady: episodesSinceLastDream >= dreamReadyThreshold,
        ...(lastDreamAt !== undefined ? { lastDreamAt } : {}),
        ...(tdbCount !== undefined ? { trajectDbCount: tdbCount } : {})
      };
    }
  };
}
