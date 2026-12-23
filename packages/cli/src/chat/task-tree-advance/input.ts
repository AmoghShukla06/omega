import type { JsonObject, JsonValue } from "@omega/core";
import { parseTaskTreeContinuationInput } from "../task-tree-continuation-tool.js";
import {
  DEFAULT_TASK_TREE_ADVANCE_ROUTE,
  type TaskTreeAdvanceDispatchResolver,
  type TaskTreeAdvanceRequest,
  type TaskTreeAdvanceRoute,
} from "./types.js";

type ParsedAdvanceInput =
  | { readonly ok: true; readonly request: TaskTreeAdvanceRequest }
  | { readonly ok: false; readonly error: string };

function isJsonObjectValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringField(value: unknown, max = 4000): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, max) : undefined;
}

function stringArrayField(value: unknown, maxItems: number): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const values = value
    .map((item) => stringField(item, 80))
    .filter((item): item is string => item !== undefined)
    .slice(0, maxItems);
  return values.length > 0 ? values : undefined;
}

function boundedNumber(value: unknown, fallback: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(1, Math.min(Math.floor(value), max))
    : fallback;
}

function depthField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.floor(value)) // any depth: delegate_to_society applies its host's maxDepth
    : undefined;
}

function routeField(value: unknown): TaskTreeAdvanceRoute {
  const raw = stringField(value, 40)?.toLowerCase();
  return raw === "auto" || raw === "background" || raw === "direct" || raw === "elastic" || raw === "society"
    ? raw
    : DEFAULT_TASK_TREE_ADVANCE_ROUTE;
}

function receiptIdField(value: unknown): string | undefined {
  return stringField(value, 180);
}

function resolveDispatchInput(
  rawInput: JsonValue | undefined,
  resolveDispatch?: TaskTreeAdvanceDispatchResolver,
): { readonly ok: true; readonly input: JsonValue | undefined } | { readonly ok: false; readonly error: string } {
  const input = isJsonObjectValue(rawInput) ? rawInput : {};
  if (isJsonObjectValue(input.dispatch)) {
    return { ok: true, input: rawInput };
  }
  const receiptId = receiptIdField(input.receiptId);
  const latest = input.latest === true;
  if (receiptId === undefined && !latest) {
    return { ok: true, input: rawInput };
  }
  if (resolveDispatch === undefined) {
    return {
      ok: false,
      error: "advance_task_tree cannot resolve receiptId/latest because no task-tree receipt registry is attached.",
    };
  }
  const dispatch = resolveDispatch({
    ...(receiptId !== undefined ? { id: receiptId } : {}),
    ...(latest ? { latest: true } : {}),
  });
  if (dispatch === undefined) {
    return {
      ok: false,
      error: receiptId !== undefined
        ? `advance_task_tree could not find task-tree receipt ${receiptId}.`
        : "advance_task_tree could not find a latest task-tree receipt.",
    };
  }
  return {
    ok: true,
    input: {
      ...(input as JsonObject),
      dispatch,
    },
  };
}

export function parseTaskTreeAdvanceInput(
  rawInput: JsonValue | undefined,
  defaultMaxLaunches?: number,
  resolveDispatch?: TaskTreeAdvanceDispatchResolver,
): ParsedAdvanceInput {
  const resolved = resolveDispatchInput(rawInput, resolveDispatch);
  if (!resolved.ok) {
    return { ok: false, error: resolved.error };
  }
  const parsed = parseTaskTreeContinuationInput(resolved.input, defaultMaxLaunches);
  if (!parsed.ok) {
    return { ok: false, error: parsed.error.replace("continue_task_tree", "advance_task_tree") };
  }
  const input = isJsonObjectValue(resolved.input) ? resolved.input : {};
  const nodeId = stringField(input.nodeId, 120);
  const retryTaskId = stringField(input.retryTaskId, 180);
  if (input.retryTaskId !== undefined && retryTaskId === undefined) {
    return { ok: false, error: "advance_task_tree retryTaskId must name a failed task-tree execution task." };
  }
  const depth = depthField(input.depth);
  const roles = stringArrayField(input.roles, Number.POSITIVE_INFINITY); // every named role: they take turns within the society's width
  const parallelTeams = stringArrayField(input.parallelTeams, Number.POSITIVE_INFINITY); // every named team: past 4 they take turns within one width
  return {
    ok: true,
    request: {
      continuation: parsed.request,
      route: routeField(input.route),
      ...(nodeId !== undefined ? { nodeId } : {}),
      ...(retryTaskId !== undefined ? { retryTaskId } : {}),
      maxMembers: boundedNumber(input.maxMembers, 6, Number.POSITIVE_INFINITY), // any count: the run-wide member limit and budgets bound it
      maxConcurrent: modelElasticConcurrency(input.maxConcurrent), // at most the host's width: a model never sets its own
      ...(depth !== undefined ? { depth } : {}),
      ...(roles !== undefined ? { roles } : {}),
      ...(parallelTeams !== undefined ? { parallelTeams } : {}),
    },
  };
}

// The host's width for a model's elastic request, imported here so the lines above do not move.
import { modelElasticConcurrency } from "../task-tree-elastic/input.js";
