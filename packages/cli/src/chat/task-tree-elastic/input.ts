import type { JsonValue } from "@omega/core";
import { parseTaskTreeSocietyInput } from "../task-tree-society-tool.js";
import type { TaskTreeElasticRequest } from "./types.js";

type ParsedElasticInput =
  | { readonly ok: true; readonly request: TaskTreeElasticRequest }
  | { readonly ok: false; readonly error: string };

function isJsonObjectValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function boundedNumber(value: unknown, fallback: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(1, Math.min(Math.floor(value), max))
    : fallback;
}

export function parseTaskTreeElasticInput(rawInput: JsonValue | undefined): ParsedElasticInput {
  const parsed = parseTaskTreeSocietyInput(rawInput);
  if (!parsed.ok) {
    return { ok: false, error: parsed.error.replace("run_task_tree_society", "run_task_tree_elastic") };
  }
  const input = isJsonObjectValue(rawInput) ? rawInput : {};
  return {
    ok: true,
    request: {
      dispatch: parsed.request.dispatch,
      waitMs: parsed.request.waitMs,
      ...(parsed.request.nodeId !== undefined ? { nodeId: parsed.request.nodeId } : {}),
      maxMembers: boundedNumber(input.maxMembers, 6, Number.POSITIVE_INFINITY), // any count: the run-wide member limit and budgets bound it
      maxConcurrent: modelElasticConcurrency(input.maxConcurrent), // at most the host's width: a model never sets its own
    },
  };
}

/** The width a model may not ask past when the host set none: 6, the bound before members became unlimited. */
export const TASK_TREE_MODEL_MAX_CONCURRENT = 6;

/**
 * How many elastic members a model may ask to work at once (3 unless it asks): at most the host's width, which only
 * the host raises (`OMEGA_SOCIETY_FAN_OUT_CONCURRENCY`, any whole number), else {@link TASK_TREE_MODEL_MAX_CONCURRENT}. The
 * member count stays unlimited; how many of them call a model at the same time is the host's to say.
 *
 * A value of that variable that is not a whole number of at least 1 is ignored here, so it never makes a call fail.
 */
export function modelElasticConcurrency(
  value: unknown,
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const raw = (env[OMEGA_SOCIETY_FAN_OUT_CONCURRENCY_ENV] ?? "").trim();
  const hostWidth = /^[1-9][0-9]*$/u.test(raw) && Number.isSafeInteger(Number(raw))
    ? Number(raw) : TASK_TREE_MODEL_MAX_CONCURRENT;
  return boundedNumber(value, Math.min(3, hostWidth), hostWidth);
}

// Imports for the host's width, here so the lines above do not move.
import { OMEGA_SOCIETY_FAN_OUT_CONCURRENCY_ENV } from "@omega/core";
