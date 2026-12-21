/**
 * Codex CLI's model cache (`$CODEX_HOME/models_cache.json` or `~/.codex/models_cache.json`), read-only
 * and fail-soft, and what it says about output verbosity.
 *
 * A LEAF module on purpose: it imports nothing from the CLI, so both Codex construction sites
 * (`connect/backend.ts` and the canonical `providers/resolve-selection.ts`) and `codex-models.ts` can use
 * it without an import cycle.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isResponsesTextVerbosity, type ResponsesTextVerbosity } from "@omega/core";

export interface CodexCachedModel {
  readonly slug?: unknown;
  readonly visibility?: unknown;
  readonly priority?: unknown;
  readonly support_verbosity?: unknown;
  readonly default_verbosity?: unknown;
  /** `[{ effort, description }]`: the reasoning efforts the backend accepts for this model, lowest first. */
  readonly supported_reasoning_levels?: unknown;
  /** The effort the backend uses when a request names none. */
  readonly default_reasoning_level?: unknown;
  /** `[{ id, name, description }]`: the service tiers the backend offers this model (`priority` is "Fast"). */
  readonly service_tiers?: unknown;
  /** Extra speed tiers by name (`["fast"]`). */
  readonly additional_speed_tiers?: unknown;
}

/** The explicit per-process output-verbosity override for the Codex backend (`low|medium|high`). */
export const CODEX_VERBOSITY_ENV = "OMEGA_CHAT_VERBOSITY";

/** Path of Codex CLI's model cache, honoring `CODEX_HOME` the same way the credential reader does. */
export function codexModelsCachePath(env: NodeJS.ProcessEnv = process.env): string {
  const codexHome = env.CODEX_HOME?.trim();
  return path.join(codexHome || path.join(homedir(), ".codex"), "models_cache.json");
}

/** Every row of Codex CLI's model cache (any visibility); `[]` when missing or malformed. */
export function readCodexCachedModels(env: NodeJS.ProcessEnv): readonly CodexCachedModel[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(codexModelsCachePath(env), "utf8"));
  } catch {
    return [];
  }
  const models = (parsed as { models?: unknown } | null)?.models;
  return Array.isArray(models) ? (models as CodexCachedModel[]) : [];
}

/**
 * The `text.verbosity` the Codex CLI would send for `model` on the ChatGPT-account backend, or
 * `undefined` to send none.
 *
 * Codex parity, measured 2026-09-23 on a 12-task gpt-6-luna coding bench: Omega median 32 s vs Codex
 * 19 s at an equal pass rate and equal reasoning effort. Codex sends the catalog row's
 * `default_verbosity` ("low" for gpt-6-luna); Omega sent nothing, so every final answer ran at the
 * model's longer built-in default.
 *
 * Only a row that says `support_verbosity: true` gets a value, so a model absent from the cache, or one
 * the catalog says cannot take the field, is never sent it — not even when the override is set. The
 * override ({@link CODEX_VERBOSITY_ENV}) wins over the catalog default when it is a valid level; an
 * invalid override is ignored, and an invalid catalog default yields `undefined`. Hidden rows count:
 * an explicit `--model` on a hidden slug is still described by its row.
 */
export function codexModelVerbosity(
  model: string,
  env: NodeJS.ProcessEnv = process.env
): ResponsesTextVerbosity | undefined {
  const bare = model.trim().replace(/^openai\//u, "");
  const row = readCodexCachedModels(env).find((m) => typeof m?.slug === "string" && m.slug.trim() === bare);
  if (row?.support_verbosity !== true) {
    return undefined;
  }
  const override = env[CODEX_VERBOSITY_ENV]?.trim().toLowerCase();
  if (isResponsesTextVerbosity(override)) {
    return override;
  }
  return isResponsesTextVerbosity(row.default_verbosity) ? row.default_verbosity : undefined;
}

/** What Codex CLI's model cache says about one model's reasoning effort and speed tiers. */
export interface CodexModelReasoningCatalog {
  /** The efforts the row lists, lowercased, in the row's order (unknown spellings included; callers filter). */
  readonly levels: readonly string[];
  /** The row's default effort, when it names one of {@link levels}. */
  readonly defaultLevel?: string;
  /** True when the row offers a fast tier: a `priority`/`fast` service tier or `fast` among the extra speed tiers. */
  readonly fastTier: boolean;
}

/**
 * The reasoning-effort and speed-tier facts Codex CLI's cache holds for `model` (bare or `openai/`-prefixed), or
 * `undefined` when the cache has no row for it or the row lists no efforts. Fail-soft like every reader here.
 */
export function codexModelReasoningCatalog(
  model: string,
  env: NodeJS.ProcessEnv = process.env
): CodexModelReasoningCatalog | undefined {
  const bare = model.trim().replace(/^openai\//u, "");
  const row = readCodexCachedModels(env).find((m) => typeof m?.slug === "string" && m.slug.trim() === bare);
  if (row === undefined) return undefined;
  const levels = Array.isArray(row.supported_reasoning_levels)
    ? row.supported_reasoning_levels
      .map((entry: unknown) => (typeof entry === "string" ? entry : (entry as { effort?: unknown } | null)?.effort))
      .filter((effort): effort is string => typeof effort === "string" && effort.trim().length > 0)
      .map((effort) => effort.trim().toLowerCase())
    : [];
  if (levels.length === 0) return undefined;
  const defaultLevel = typeof row.default_reasoning_level === "string" ? row.default_reasoning_level.trim().toLowerCase() : undefined;
  const tierIds = Array.isArray(row.service_tiers)
    ? row.service_tiers.map((tier: unknown) => (typeof tier === "string" ? tier : (tier as { id?: unknown } | null)?.id))
    : [];
  const speedTiers = Array.isArray(row.additional_speed_tiers) ? row.additional_speed_tiers : [];
  const fastTier = tierIds.some((id) => id === "priority" || id === "fast") || speedTiers.some((tier) => tier === "fast");
  return {
    levels,
    ...(defaultLevel !== undefined && levels.includes(defaultLevel) ? { defaultLevel } : {}),
    fastTier
  };
}
