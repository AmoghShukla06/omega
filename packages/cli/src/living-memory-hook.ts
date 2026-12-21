/**
 * Default-on closed-loop Living Memory runtime hook for Omega CLI (`omega run` & `omega chat`).
 *
 * - Wake-Up Brief Hydration: renders `OMEGA-MEMORY.md` via `renderLivingMemoryBrief` and injects it
 *   into agent instructions ONLY when the tenant's memory store already has living knowledge,
 *   so empty runs stay byte-clean and deterministic.
 * - Closed-Loop Action Episode Recording: after an agent turn finishes, captures tool steps,
 *   errors, and outcome into the governed `ActionEpisodeLedger` via `recordActionEpisode(...)`
 *   (secret-screened via `redactLivingText`), and triggers `runLivingReconciliation()` on
 *   multi-step/recovery completions.
 * - Falsifiable Opt-Out Control: strictly respects `--no-learning`, `--learning off`, and
 *   `OMEGA_NO_LIVING_LEARNING=1`.
 */

import {
  recordActionEpisode,
  renderLivingMemoryBrief,
  runLivingReconciliation,
  type ActionEpisodeOutcome,
  type ActionErrorEvent,
  type ActionToolStep,
  type AgentSpec,
  type LivingTenantBinding,
  type MemoryStore,
  type TraceEvent
} from "@omega/core";

import { isQuestionOnlyUserInput } from "./chat/question-only.js";
import { ownField } from "./own-fields.js";

export const LIVING_BRIEF_MARKER = "<!-- OMEGA-LIVING-WAKEUP-BRIEF -->";

/**
 * an answer that says the memory holds no such fact. Such a turn did not succeed, and recording it as
 * "Action Episode [SUCCESS score=1.00]" taught the store to prefer the non-answer next time.
 */
const MEMORY_ABSTENTION_RE = /\b(?:(?:is|are|was|were|isn't|aren't|wasn't)\s+not\s+(?:in|found\s+in|stored\s+in|present\s+in)\s+(?:my\s+|the\s+|your\s+|project\s+)?memory(?![-\w])|(?:don't|do\s+not|doesn't|does\s+not)\s+have\s+(?:that|this|any|a\s+record|information|a\s+stored)[^.!?]{0,40}\b(?:in|from)\s+(?:my\s+|the\s+|your\s+|project\s+)?memory(?![-\w])|no\s+(?:record|information|stored\s+fact)\s+(?:of|about|for)[^.!?]{0,40}\bin\s+(?:my\s+|the\s+|your\s+|project\s+)?memory(?![-\w])|nothing\s+(?:in|about\s+(?:that|this)\s+in)\s+(?:my\s+|the\s+|your\s+)?memory(?![-\w]))/i;
const REFUSAL_ERROR_RE = /^(?:preActionDenied|syscallDenied|toolWithdrawn)$|\b(?:denied|refused|not\s+approved|blocked\s+by\s+policy)\b/i;
/** Tools that only read or write memory. A question answered with these alone is a lookup, not a task worth an episode. */
const MEMORY_ONLY_TOOLS: ReadonlySet<string> = new Set(["recall", "remember", "forget", "memory_search", "memory_recall", "memory_list"]);

/** True when the reply says the fact asked for is not in memory. */
export function isMemoryAbstentionSummary(summary: string | undefined): boolean {
  return typeof summary === "string" && MEMORY_ABSTENTION_RE.test(summary);
}

export function isLivingLearningEnabled(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  if (env["OMEGA_NO_LIVING_LEARNING"] === "1" || env["OMEGA_NO_LIVING_LEARNING"] === "true") {
    return false;
  }
  if (args.includes("--no-learning")) return false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--learning" && args[i + 1]?.toLowerCase() === "off") return false;
    if (arg?.toLowerCase() === "--learning=off") return false;
  }
  return true;
}

export interface HydrateLivingBriefOptions {
  readonly agent: AgentSpec;
  readonly memory: MemoryStore;
  readonly tenant: LivingTenantBinding;
  readonly enabled: boolean;
  readonly query?: string;
  readonly maxTokens?: number;
}

export interface HydrateLivingBriefResult {
  readonly agent: AgentSpec;
  readonly injected: boolean;
  readonly estimatedTokens: number;
}

/**
 * Hydrate an `AgentSpec`'s instructions with the tenant's `OMEGA-MEMORY.md` Living Wake-Up Brief.
 * No-op when `enabled` is false or when the store holds zero living facts/episodes/playbooks.
 */
export async function hydrateAgentWithLivingBrief(
  options: HydrateLivingBriefOptions
): Promise<HydrateLivingBriefResult> {
  if (!options.enabled) {
    return { agent: options.agent, injected: false, estimatedTokens: 0 };
  }
  if (typeof options.agent.instructions === "string" && options.agent.instructions.includes(LIVING_BRIEF_MARKER)) {
    return { agent: options.agent, injected: false, estimatedTokens: 0 };
  }

  try {
    const brief = await renderLivingMemoryBrief(options.memory, options.tenant, {
      maxTokens: options.maxTokens ?? 800,
      ...(options.query !== undefined ? { query: options.query } : {})
    });
    const totalSections =
      brief.sectionCounts.staticProfile +
      brief.sectionCounts.dynamicWorkingState +
      brief.sectionCounts.activeDecisions +
      brief.sectionCounts.recentTimeline +
      brief.sectionCounts.verifiedProcedures +
      brief.sectionCounts.avoidRules;
    if (totalSections === 0) {
      return { agent: options.agent, injected: false, estimatedTokens: 0 };
    }
    const baseInstructions = options.agent.instructions ?? "";
    const injectedBlock = `${LIVING_BRIEF_MARKER}\n${brief.markdown.trim()}\n`;
    const nextInstructions = baseInstructions.trim().length > 0 ? `${baseInstructions}\n\n${injectedBlock}` : injectedBlock;
    return {
      agent: { ...options.agent, instructions: nextInstructions },
      injected: true,
      estimatedTokens: brief.estimatedTokens
    };
  } catch {
    // Fail-safe: never crash a run if living memory brief hydration cannot read the store.
    return { agent: options.agent, injected: false, estimatedTokens: 0 };
  }
}

export interface ClosedLoopToolResult {
  readonly name: string;
  readonly ok: boolean;
  readonly error?: string;
  readonly durationMs?: number;
  /** The settled result's metadata, when present: marks a call the run's own policy refused. */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface RecordClosedLoopEpisodeOptions {
  readonly memory: MemoryStore;
  readonly tenant: LivingTenantBinding;
  readonly enabled: boolean;
  readonly task: string;
  readonly agentId: string;
  readonly sessionId?: string;
  readonly outcome: ActionEpisodeOutcome;
  readonly summary?: string;
  readonly traceEvents?: readonly TraceEvent[];
  readonly toolResults?: readonly ClosedLoopToolResult[];
  readonly durationMs?: number;
  readonly reconcileOnRecovery?: boolean;
}

export interface RecordClosedLoopEpisodeResult {
  readonly recorded: boolean;
  readonly episodeId?: string;
  readonly distilledPlaybooks: number;
}

/** Number of recovered episodes to collect before doing an expensive store-wide dream pass. */
export const LIVING_RECONCILIATION_BATCH_SIZE = 5;

interface PendingLivingReconciliation {
  readonly tenant: LivingTenantBinding;
  readonly episodeIds: Set<string>;
  /**
   * False until this process reconciled the tenant once. That first pass runs at once and over every
   * undistilled episode, so episodes an earlier process left queued are still distilled.
   */
  fullPassDone: boolean;
  running?: Promise<void> | undefined;
}

const pendingLivingReconciliations = new WeakMap<MemoryStore, Map<string, PendingLivingReconciliation>>();

function livingTenantKey(tenant: LivingTenantBinding): string {
  const fields = ["scope", "orgId", "workspaceId", "agentId", "ownerId", "sessionId"] as const;
  return fields.map((field) => ownField(tenant, field) ?? "").join("\u0000");
}

function getPendingLivingReconciliation(memory: MemoryStore, tenant: LivingTenantBinding): PendingLivingReconciliation {
  let byTenant = pendingLivingReconciliations.get(memory);
  if (byTenant === undefined) {
    byTenant = new Map();
    pendingLivingReconciliations.set(memory, byTenant);
  }
  const key = livingTenantKey(tenant);
  let pending = byTenant.get(key);
  if (pending === undefined) {
    pending = { tenant, episodeIds: new Set(), fullPassDone: false };
    byTenant.set(key, pending);
  }
  return pending;
}

async function drainLivingReconciliation(
  memory: MemoryStore,
  tenant: LivingTenantBinding,
  pending: PendingLivingReconciliation,
  flush = false
): Promise<void> {
  if (pending.running !== undefined) {
    if (!flush) return;
    await pending.running;
    return drainLivingReconciliation(memory, tenant, pending, flush);
  }
  if (pending.episodeIds.size === 0) return;
  if (!flush && pending.fullPassDone && pending.episodeIds.size < LIVING_RECONCILIATION_BATCH_SIZE) return;

  const episodeIds = [...pending.episodeIds];
  const fullPass = !pending.fullPassDone;
  pending.episodeIds.clear();
  let succeeded = false;
  const run = (async () => {
    try {
      await runLivingReconciliation(memory, tenant, { dryRun: false, ...(fullPass ? {} : { episodeIds }) });
      pending.fullPassDone = true;
      succeeded = true;
    } catch {
      // Keep the marker so a later recovered turn can retry, but never delay the turn that queued it.
      for (const episodeId of episodeIds) pending.episodeIds.add(episodeId);
    } finally {
      pending.running = undefined;
      if (succeeded && pending.episodeIds.size >= LIVING_RECONCILIATION_BATCH_SIZE) {
        void drainLivingReconciliation(memory, tenant, pending);
      }
    }
  })();
  pending.running = run;
  await run;
}

/**
 * Reconcile every recovered episode still queued for `memory`, whatever the batch size. A chat or a run
 * calls it before it exits, so a session with fewer recovered turns than a batch still gets its playbooks.
 */
export async function flushLivingReconciliations(memory: MemoryStore): Promise<void> {
  const byTenant = pendingLivingReconciliations.get(memory);
  if (byTenant === undefined) return;
  await Promise.all([...byTenant.values()].map((pending) => (
    drainLivingReconciliation(memory, pending.tenant, pending, true).catch(() => undefined)
  )));
}

function enqueueLivingReconciliation(memory: MemoryStore, tenant: LivingTenantBinding, episodeId: string): void {
  const pending = getPendingLivingReconciliation(memory, tenant);
  pending.episodeIds.add(episodeId);
  // Reconciliation is deliberately detached from the turn's critical path. Its episodeIds marker
  // makes the eventual batch incremental instead of rediscovering every episode for each turn.
  void drainLivingReconciliation(memory, tenant, pending);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

/**
 * True when the run's own policy refused the call before it ran (pre-action authorization, syscall
 * policy, a withdrawn tool, a guardrail block, a rejected approval or a REDUCED-trust denial). Such a
 * refusal is the policy working, not the action failing, so it never makes a turn a FAILURE episode
 * (a headless correction turn whose blocked file write was saved as FAILURE made the next
 * session read the user's correction as failed and answer the old value).
 */
function isPolicyRefusal(fields: Readonly<Record<string, unknown>> | undefined, error: string | undefined): boolean {
  if (fields !== undefined) {
    if (fields["preActionDenied"] === true || fields["syscallDenied"] === true || fields["toolWithdrawn"] === true) return true;
    if (typeof fields["guardrailDenied"] === "string") return true;
    const approval = asRecord(fields["approval"]);
    if (approval !== undefined && approval["approved"] === false) return true;
  }
  return error !== undefined && /^Denied: this directory is running REDUCED\b/u.test(error);
}

/**
 * Derive honest episode outcome from settled tool results / trace events and, when given, the reply. A reply that says
 * the fact is not in memory, or a turn in which a tool was refused, is never a success. A turn whose every
 * tool call the run's own policy refused is "aborted", never a failure.
 */
export function deriveClosedLoopOutcome(
  toolResults: readonly ClosedLoopToolResult[] | undefined,
  traceEvents?: readonly TraceEvent[],
  summary?: string
): ActionEpisodeOutcome {
  const { steps, errors, refused } = extractStepsAndErrors(traceEvents, toolResults);
  // A turn whose every tool call the run's own policy refused did not act at all: that is not a
  // failure of its actions. A turn that acted and also had a call refused keeps the refusal in its
  // outcome, so a refused key action never inflates the turn to SUCCESS.
  if (steps.length > 0 && refused.size === steps.length) return "aborted";
  const notSuccess = isMemoryAbstentionSummary(summary)
    || steps.some((step) => step.status === "error" && REFUSAL_ERROR_RE.test(step.errorMessage ?? ""));
  if (steps.length > 0) {
    const failedCount = steps.filter((step) => step.status === "error").length;
    if (failedCount === 0) return errors.length > 0 || notSuccess ? "partial" : "success";
    if (failedCount === steps.length) return "failure";
    return steps[steps.length - 1]?.status === "ok" && !notSuccess ? "success" : "partial";
  }
  if (errors.length > 0) return "failure";
  return notSuccess ? "partial" : "success";
}

/** Extract structured tool steps & errors from Omega runtime `TraceEvent`s and/or settled `ToolResult`s. */
function extractStepsAndErrors(
  traceEvents: readonly TraceEvent[] | undefined,
  toolResults?: readonly ClosedLoopToolResult[]
): {
  readonly steps: ActionToolStep[];
  readonly errors: ActionErrorEvent[];
  /** Indexes of steps the run's own policy refused (see `isPolicyRefusal`). */
  readonly refused: ReadonlySet<number>;
} {
  const steps: ActionToolStep[] = [];
  const errors: ActionErrorEvent[] = [];
  const refused = new Set<number>();

  if (traceEvents) {
    for (const ev of traceEvents) {
      const rec = ev as unknown as Record<string, unknown>;
      const data = asRecord(rec["data"]);
      const kind = typeof rec["kind"] === "string" ? rec["kind"] : "";
      if (kind === "tool.finished" || kind === "tool.completed" || kind === "tool.failed" || kind === "tool.result") {
        const toolName =
          (typeof data?.["name"] === "string" && data["name"]) ||
          (typeof data?.["toolName"] === "string" && data["toolName"]) ||
          (typeof data?.["tool"] === "string" && data["tool"]) ||
          (typeof rec["toolName"] === "string" && rec["toolName"]) ||
          (typeof rec["tool"] === "string" && rec["tool"]) ||
          (typeof rec["name"] === "string" && rec["name"]) ||
          "tool";
        const errMsg =
          (typeof data?.["error"] === "string" ? data["error"] : undefined) ??
          (typeof rec["error"] === "string" ? rec["error"] : undefined) ??
          (data?.["preActionDenied"] === true
            ? "preActionDenied"
            : data?.["syscallDenied"] === true
              ? "syscallDenied"
              : data?.["toolWithdrawn"] === true
                ? "toolWithdrawn"
                : undefined);
        const ok = kind !== "tool.failed" && data?.["ok"] !== false && rec["ok"] !== false && errMsg === undefined;
        const durationMs =
          typeof data?.["durationMs"] === "number"
            ? data["durationMs"]
            : typeof rec["durationMs"] === "number"
              ? rec["durationMs"]
              : undefined;
        const stepIndex = steps.length;
        if (!ok && isPolicyRefusal({ ...rec, ...(data ?? {}) }, errMsg)) refused.add(stepIndex);
        steps.push({
          stepIndex,
          tool: toolName,
          status: ok ? "ok" : "error",
          ...(errMsg !== undefined ? { errorMessage: errMsg } : {}),
          ...(durationMs !== undefined ? { durationMs } : {})
        });
        if (!ok) {
          errors.push({
            code: "tool_failure",
            message: errMsg ?? `Tool ${toolName} failed`,
            tool: toolName,
            stepIndex
          });
        }
      } else if (kind === "run.failed" || kind === "error") {
        const message =
          (typeof data?.["error"] === "string" ? data["error"] : undefined) ??
          (typeof data?.["message"] === "string" ? data["message"] : undefined) ??
          (typeof rec["error"] === "string" ? rec["error"] : undefined) ??
          (typeof rec["message"] === "string" ? rec["message"] : undefined) ??
          "Run failed";
        errors.push({ code: "run_error", message });
      }
    }
  }

  if (steps.length === 0 && toolResults && toolResults.length > 0) {
    for (const result of toolResults) {
      const ok = result.ok !== false && result.error === undefined;
      const stepIndex = steps.length;
      if (!ok && isPolicyRefusal(result.metadata, result.error)) refused.add(stepIndex);
      steps.push({
        stepIndex,
        tool: result.name,
        status: ok ? "ok" : "error",
        ...(result.error !== undefined ? { errorMessage: result.error } : {}),
        ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {})
      });
      if (!ok) {
        errors.push({
          code: "tool_failure",
          message: result.error ?? `Tool ${result.name} failed`,
          tool: result.name,
          stepIndex
        });
      }
    }
  }

  return { steps, errors, refused };
}

/**
 * Record a closed-loop `ActionEpisode` after an Omega CLI/Agent run or turn completes.
 * Strictly disabled when `enabled` is false (`--no-learning`).
 */
export async function recordClosedLoopActionEpisode(
  options: RecordClosedLoopEpisodeOptions
): Promise<RecordClosedLoopEpisodeResult> {
  if (!options.enabled) {
    return { recorded: false, distilledPlaybooks: 0 };
  }

  try {
    const isMemoryAbstentionRefusal = options.summary !== undefined
      && /^(?:no information available|not in memory)\.?$/iu.test(options.summary.trim());
    const effectiveOutcome: ActionEpisodeOutcome = isMemoryAbstentionRefusal && options.outcome === "success"
      ? "failure"
      : options.outcome;
    const { steps, errors, refused } = extractStepsAndErrors(options.traceEvents, options.toolResults);
    // A turn whose every tool call the policy refused taught nothing about acting; saving it as an
    // episode (of any outcome) would only let it outrank what the user said in that turn.
    if (steps.length > 0 && refused.size === steps.length) {
      return { recorded: false, distilledPlaybooks: 0 };
    }
    // a question answered from memory alone holds no lesson. Recorded, its episode (named after the
    // question) outranks the fact that answers the next similar question. A "not in memory" reply to a real task is
    // still recorded, but deriveClosedLoopOutcome no longer calls it a success.
    const questionOnly = isQuestionOnlyUserInput(options.task);
    const memoryLookupOnly = steps.every((step) => MEMORY_ONLY_TOOLS.has(step.tool));
    if (questionOnly && memoryLookupOnly && errors.length === 0) {
      return { recorded: false, distilledPlaybooks: 0 };
    }
    const actions: ActionToolStep[] =
      steps.length > 0
        ? steps
        : [
            {
              tool: "agent.respond",
              status: effectiveOutcome === "success" ? "ok" : "error",
              ...(options.summary !== undefined ? { outputSummary: options.summary.slice(0, 160) } : {}),
              ...(options.durationMs !== undefined ? { durationMs: options.durationMs } : {})
            }
          ];
    const saved = await recordActionEpisode(options.memory, options.tenant, {
      goal: options.task.slice(0, 400),
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      outcome: effectiveOutcome,
      actions,
      errors,
      ...(options.summary !== undefined ? { resolution: options.summary.slice(0, 600) } : {})
    });

    const hadRecovery = effectiveOutcome === "success" && !(questionOnly && memoryLookupOnly) && (errors.length > 0 || steps.length >= 2);
    if (options.reconcileOnRecovery !== false && hadRecovery) {
      enqueueLivingReconciliation(options.memory, options.tenant, saved.episode.episodeId);
    }

    return {
      recorded: true,
      episodeId: saved.episode.episodeId,
      distilledPlaybooks: 0
    };
  } catch {
    return { recorded: false, distilledPlaybooks: 0 };
  }
}
