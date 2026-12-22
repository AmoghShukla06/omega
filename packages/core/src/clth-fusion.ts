/**
 * clth-fusion.ts — CLTH v3.5 General Cross-Family Skeptic Verification & Fusion Escalation.
 *
 * Implements bounded two-phase multi-model fusion cleanly inside `@omega/core`:
 *   - Phase 1 (Primary Solver): runs normally with full CLTH budget pacing & KV-cache stability.
 *   - Phase 2 (Independent Adversarial Skeptic & Completion Engineer): triggered automatically when
 *     `OMEGA_FUSION_MODEL` is configured and `evaluateClthFusionTrigger(...)` fires according to
 *     `OMEGA_FUSION_MODE` (`skeptic` | `on_failure` | `always`).
 *     Starts a fresh, clean-context trajectory on the secondary model given ONLY:
 *       (1) the original user task prompt,
 *       (2) a concise bounded summary of what Phase 1 built/verified, and
 *       (3) strict adversarial skeptic & independent verification/repair instructions.
 *     Strictly bounded by `OMEGA_FUSION_MAX_TURNS` (default 25) and `OMEGA_FUSION_BUDGET_FRACTION`
 *     (default 0.35 of remaining wall budget) so it never blows timeout.
 *
 * 100% general autonomous-agent engineering: zero task-specific or dataset-specific logic.
 */

import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import {
  createOpenAIAdaptiveProvider,
  deriveStickyPromptCacheKey,
  resolveOpenAIApiMode,
  type OpenAIApiMode
} from "./openai-responses-adapter.js";
import type { PidBudgetTelemetrySnapshot } from "./pid-budget-controller.js";
import type { ModelProvider } from "./types.js";

export type ClthFusionMode = "skeptic" | "on_failure" | "always";

export type ClthFusionTriggerReason =
  | "disabled"
  | "mode_skeptic_audit"
  | "mode_always_audit"
  | "primary_error"
  | "primary_stalled"
  | "trigger_turns_unverified"
  | "trigger_budget_unverified"
  | "primary_verified_no_escalation"
  | "budget_exhausted";

export interface ClthFusionConfig {
  readonly enabled: true;
  readonly model: string;
  readonly effort?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly apiMode: OpenAIApiMode;
  readonly mode: ClthFusionMode;
  readonly maxTurns: number;
  readonly budgetFraction: number;
  readonly triggerTurns: number;
  readonly triggerFraction: number;
}

export interface ClthFusionPhase1Outcome {
  readonly failed: boolean;
  readonly errorMessage?: string;
  readonly turnsUsed: number;
  readonly elapsedMs: number;
  readonly wallBudgetMs?: number;
  readonly pidSnapshot?: PidBudgetTelemetrySnapshot;
}

export interface ClthFusionTriggerDecision {
  readonly shouldTrigger: boolean;
  readonly reason: ClthFusionTriggerReason;
  readonly allocatedBudgetMs?: number;
}

export interface ClthFusionTelemetry {
  readonly fusionTriggered: boolean;
  readonly fusionReason: ClthFusionTriggerReason;
  readonly fusionModel: string;
  readonly fusionMode: ClthFusionMode;
  readonly fusionTurns: number;
  readonly fusionModifiedFiles: readonly string[];
  readonly fusionDurationMs: number;
  readonly fusionSucceeded: boolean;
  readonly fusionError?: string;
}

export const CLTH_FUSION_DEFAULTS = Object.freeze({
  mode: "skeptic" as ClthFusionMode,
  maxTurns: 25,
  budgetFraction: 0.35,
  triggerTurns: 40,
  triggerFraction: 0.65,
  minRemainingBudgetMs: 15_000,
  maxSummaryChars: 4_000,
  maxFingerprintFiles: 5_000,
  maxFingerprintDepth: 6
});

const FINGERPRINT_IGNORED_DIRS = new Set<string>([
  ".git",
  "node_modules",
  "__pycache__",
  ".venv",
  "venv",
  ".omega",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache"
]);

function parseClampedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function parseClampedFloat(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function parseFusionMode(raw: string | undefined): ClthFusionMode {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "on_failure" || normalized === "on-failure" || normalized === "failure") {
    return "on_failure";
  }
  if (normalized === "always") {
    return "always";
  }
  return "skeptic";
}

/**
 * Resolve CLTH v3.5 cross-family fusion settings from environment variables.
 * Returns `undefined` when `OMEGA_FUSION_MODEL` is unset or blank (zero single-model overhead).
 */
export function resolveClthFusionConfigFromEnv(
  env: Readonly<Record<string, string | undefined>> = {}
): ClthFusionConfig | undefined {
  const model = env.OMEGA_FUSION_MODEL?.trim();
  if (!model) return undefined;

  const effort = env.OMEGA_FUSION_EFFORT?.trim() || undefined;
  const explicitFusionBaseUrl = env.OMEGA_FUSION_BASE_URL?.trim() || undefined;
  const primaryBaseUrl = env.OMEGA_MODEL_BASE_URL?.trim() || undefined;
  const baseUrl = explicitFusionBaseUrl ?? primaryBaseUrl;
  const sameEndpoint =
    explicitFusionBaseUrl === undefined ||
    (primaryBaseUrl !== undefined && explicitFusionBaseUrl === primaryBaseUrl);
  const apiKey =
    env.OMEGA_FUSION_API_KEY?.trim() ||
    (sameEndpoint ? env.OMEGA_MODEL_API_KEY?.trim() : undefined) ||
    undefined;
  const apiModeEnv = env.OMEGA_FUSION_API_MODE?.trim();
  const apiMode: OpenAIApiMode = apiModeEnv
    ? resolveOpenAIApiMode({ OMEGA_OPENAI_API_MODE: apiModeEnv })
    : "auto";
  const mode = parseFusionMode(env.OMEGA_FUSION_MODE);
  const maxTurns = parseClampedInt(env.OMEGA_FUSION_MAX_TURNS, CLTH_FUSION_DEFAULTS.maxTurns, 1, 100);
  const budgetFraction = parseClampedFloat(
    env.OMEGA_FUSION_BUDGET_FRACTION,
    CLTH_FUSION_DEFAULTS.budgetFraction,
    0.05,
    0.9
  );
  const triggerTurns = parseClampedInt(
    env.OMEGA_FUSION_TRIGGER_TURNS,
    CLTH_FUSION_DEFAULTS.triggerTurns,
    2,
    200
  );
  const triggerFraction = parseClampedFloat(
    env.OMEGA_FUSION_TRIGGER_FRACTION,
    CLTH_FUSION_DEFAULTS.triggerFraction,
    0.1,
    0.95
  );

  return {
    enabled: true,
    model,
    ...(effort !== undefined ? { effort } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
    apiMode,
    mode,
    maxTurns,
    budgetFraction,
    triggerTurns,
    triggerFraction
  };
}

/**
 * Decide whether Phase 2 (Independent Adversarial Skeptic & Completion Engineer) should run
 * after Phase 1 concludes or stalls, and compute its bounded wall-time allocation.
 */
export function evaluateClthFusionTrigger(
  config: ClthFusionConfig | undefined,
  phase1: ClthFusionPhase1Outcome
): ClthFusionTriggerDecision {
  if (config === undefined || !config.enabled) {
    return { shouldTrigger: false, reason: "disabled" };
  }

  let allocatedBudgetMs: number | undefined;
  if (phase1.wallBudgetMs !== undefined && phase1.wallBudgetMs > 0) {
    const remainingMs = Math.max(0, phase1.wallBudgetMs - Math.max(0, phase1.elapsedMs));
    if (remainingMs < CLTH_FUSION_DEFAULTS.minRemainingBudgetMs) {
      return { shouldTrigger: false, reason: "budget_exhausted", allocatedBudgetMs: 0 };
    }
    allocatedBudgetMs = Math.max(
      CLTH_FUSION_DEFAULTS.minRemainingBudgetMs,
      Math.floor(remainingMs * config.budgetFraction)
    );
  }

  const snap = phase1.pidSnapshot;
  const unverified = snap !== undefined ? snap.verifiedCheckpoints === 0 : true;
  const stalled =
    snap !== undefined &&
    (snap.consecutiveStallTurns >= 2 ||
      (snap.stallRecoveriesSent > 0 && snap.mutatedSinceLastVerification));

  let escalationReason: ClthFusionTriggerReason | undefined;
  if (phase1.failed) {
    escalationReason = "primary_error";
  } else if (stalled) {
    escalationReason = "primary_stalled";
  } else if (phase1.turnsUsed >= config.triggerTurns && unverified) {
    escalationReason = "trigger_turns_unverified";
  } else if (
    phase1.wallBudgetMs !== undefined &&
    phase1.wallBudgetMs > 0 &&
    phase1.elapsedMs / phase1.wallBudgetMs >= config.triggerFraction &&
    unverified
  ) {
    escalationReason = "trigger_budget_unverified";
  }

  if (config.mode === "on_failure") {
    if (escalationReason === undefined) {
      return {
        shouldTrigger: false,
        reason: "primary_verified_no_escalation",
        ...(allocatedBudgetMs !== undefined ? { allocatedBudgetMs } : {})
      };
    }
    return {
      shouldTrigger: true,
      reason: escalationReason,
      ...(allocatedBudgetMs !== undefined ? { allocatedBudgetMs } : {})
    };
  }

  const reason: ClthFusionTriggerReason =
    escalationReason ?? (config.mode === "always" ? "mode_always_audit" : "mode_skeptic_audit");
  return {
    shouldTrigger: true,
    reason,
    ...(allocatedBudgetMs !== undefined ? { allocatedBudgetMs } : {})
  };
}

/**
 * Construct a clean-context, zero-bloat prompt for Phase 2 (Independent Adversarial Skeptic
 * & Completion Engineer) containing ONLY the original task, a concise Phase 1 summary, and
 * strict workspace-confined verification/repair directives.
 */
export function buildClthFusionSkepticPrompt(input: {
  readonly originalTask: string;
  readonly phase1Summary: string;
  readonly phase1Error?: string;
  readonly triggerReason: ClthFusionTriggerReason;
  readonly maxTurns: number;
}): string {
  const trimmedSummary = input.phase1Summary.trim();
  const boundedSummary =
    trimmedSummary.length > CLTH_FUSION_DEFAULTS.maxSummaryChars
      ? `${trimmedSummary.slice(0, CLTH_FUSION_DEFAULTS.maxSummaryChars)}\n...[truncated]`
      : trimmedSummary;
  const phase1Block =
    input.phase1Error !== undefined && input.phase1Error.trim().length > 0
      ? `Phase 1 exited with an error (${input.phase1Error.trim()}).${boundedSummary.length > 0 ? `\nPartial summary:\n${boundedSummary}` : ""}`
      : boundedSummary.length > 0
        ? boundedSummary
        : "(Phase 1 produced no final text summary.)";

  return [
    "[CLTH v3.5 INDEPENDENT ADVERSARIAL SKEPTIC & COMPLETION AUDIT]",
    `Trigger reason: ${input.triggerReason} | Turn budget: <= ${input.maxTurns} turns.`,
    "",
    "You are an independent adversarial skeptic and completion engineer reviewing work produced by a prior solver pass.",
    "Do NOT trust the prior summary at face value. Your mission is to verify every requirement independently from the actual workspace state and repair any defect until the solution is 100% solid.",
    "",
    "### Original User Request",
    input.originalTask.trim(),
    "",
    "### Prior Solver Summary (Unverified — Audit Critically)",
    phase1Block,
    "",
    "### Mandatory Skeptic Protocol",
    "1. Inspect the workspace artifacts directly using shell and file tools (stay strictly inside the workspace; NEVER peek outside the workspace or reference hidden `.omega` runtime directories).",
    "2. Write and run an independent, comprehensive verification/test suite checking EVERY explicit and implicit requirement, edge case, input/output format, exit code, permission, and numerical/functional invariant from the Original User Request.",
    "3. If ANY requirement is missing, buggy, flaky, imprecise, or fails any edge case, fix the implementation cleanly and re-run your full independent verification until EVERY check passes with zero failures.",
    "4. Remove any temporary scratch test files you created (using targeted `rm -f <file>`, never touching unrelated files) unless the Original User Request asked for them, and ensure no unrelated workspace files were broken.",
    "5. If any required background service/daemon must remain running after exit, ensure it runs in a detached session (`setsid`) and responds live; otherwise leave no stray test subprocesses behind.",
    "6. Conclude concisely with concrete verification evidence (commands run, checks passed, and any defects caught and repaired)."
  ].join("\n");
}

/**
 * Create the secondary cross-family `ModelProvider` for Phase 2 using adaptive OpenAI transport
 * (`auto` by default: routes Claude/non-OpenAI models cleanly to `/v1/chat/completions` and
 * `gpt-6*`/`gpt-5*`/`codex*` cleanly to `/v1/responses`) with its own sticky `prompt_cache_key`.
 */
export function createClthFusionProvider(options: {
  readonly config: ClthFusionConfig;
  readonly sessionId: string;
  readonly fetch?: typeof fetch;
  readonly defaultMaxOutputTokens?: number;
  readonly totalTimeoutMs?: number;
}): ModelProvider {
  const baseUrl = options.config.baseUrl?.trim();
  if (!baseUrl) {
    throw new Error(
      "CLTH fusion requires an explicit baseUrl (set OMEGA_FUSION_BASE_URL or OMEGA_MODEL_BASE_URL)."
    );
  }
  return createOpenAIAdaptiveProvider({
    id: `clth-fusion:${options.config.model}`,
    model: options.config.model,
    baseUrl,
    apiMode: options.config.apiMode,
    promptCacheKey: deriveStickyPromptCacheKey(`fusion-${options.sessionId}`),
    ...(options.config.apiKey !== undefined ? { apiKey: options.config.apiKey } : {}),
    ...(options.config.effort !== undefined ? { reasoningEffort: options.config.effort } : {}),
    ...(options.defaultMaxOutputTokens !== undefined
      ? { defaultMaxOutputTokens: options.defaultMaxOutputTokens }
      : {}),
    ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {})
  });
}

/**
 * Capture a fast bounded file fingerprint map (`relativePath -> "size:mtimeMs"`) under `workspaceRoot`
 * so Phase 2 file modifications can be reported accurately even in non-git workspaces.
 */
export function snapshotWorkspaceFingerprints(
  workspaceRoot: string,
  options: { readonly maxFiles?: number; readonly maxDepth?: number } = {}
): Map<string, string> {
  const maxFiles = options.maxFiles ?? CLTH_FUSION_DEFAULTS.maxFingerprintFiles;
  const maxDepth = options.maxDepth ?? CLTH_FUSION_DEFAULTS.maxFingerprintDepth;
  const root = path.resolve(workspaceRoot);
  const result = new Map<string, string>();

  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth || result.size >= maxFiles) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (result.size >= maxFiles) break;
      if (FINGERPRINT_IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        try {
          const st = statSync(fullPath);
          const rel = path.relative(root, fullPath).split(path.sep).join("/");
          result.set(rel, `${st.size}:${Math.trunc(st.mtimeMs)}`);
        } catch {
          // Ignore transient files disappearing mid-walk.
        }
      }
    }
  };

  walk(root, 0);
  return result;
}

/** Return sorted workspace-relative paths created, modified, or deleted between two snapshots. */
export function diffWorkspaceFingerprints(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>
): string[] {
  const changed = new Set<string>();
  for (const [rel, sig] of after.entries()) {
    if (before.get(rel) !== sig) {
      changed.add(rel);
    }
  }
  for (const rel of before.keys()) {
    if (!after.has(rel)) {
      changed.add(rel);
    }
  }
  return [...changed].sort();
}
