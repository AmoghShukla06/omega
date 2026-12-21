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
      maxConcurrent: boundedNumber(input.maxConcurrent, 3, Number.POSITIVE_INFINITY), // any width: the run-wide member limit bounds it
    },
  };
}
