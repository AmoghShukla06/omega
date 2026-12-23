import type { JsonObject, JsonValue } from "@omega/core";
import {
  DEFAULT_TASK_TREE_ADVANCE_ROUTE,
  type TaskTreeAdvanceRoute,
} from "../task-tree-advance-tool.js";
import {
  allowedDispatchAgents,
  boundedDispatchLaunches,
  optionalDispatchString,
  optionalDispatchStringArray,
  requiredDispatchTask,
} from "../task-tree-dispatch/input.js";
import {
  parseTaskTreePlanningIntent,
  workstreamContractForRequest,
} from "../task-tree-planning-intent.js";
import type { TaskTreeRunRequest } from "./types.js";

type ParsedRunInput =
  | { readonly ok: true; readonly request: TaskTreeRunRequest }
  | { readonly ok: false; readonly error: string };

function isJsonObjectValue(value: unknown): value is JsonObject {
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

function waitMsField(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.min(Math.floor(value), 2000))
    : 0;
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

/**
 * The run a `run_task_tree` call asks for. Its `workstreamContract` is kept only when the call's own task
 * is about Omega itself in the chat's `workspaceRoot` (`workstreamContractForRequest`): the request
 * decides, never the caller's claim.
 */
export function parseTaskTreeRunInput(
  rawInput: JsonValue | undefined,
  defaultMaxLaunches?: number,
  workspaceRoot?: string | undefined,
): ParsedRunInput {
  const input = isJsonObjectValue(rawInput) ? rawInput : {};
  const task = requiredDispatchTask(input);
  if (task === undefined) {
    return { ok: false, error: "run_task_tree needs a non-empty `task`." };
  }
  const nodeId = stringField(input.nodeId, 120);
  const depth = depthField(input.depth);
  const roles = stringArrayField(input.roles, Number.POSITIVE_INFINITY); // every named role: they take turns within the society's width
  const parallelTeams = stringArrayField(input.parallelTeams, Number.POSITIVE_INFINITY); // every named team: past 4 they take turns within one width
  const environmentSnapshot = optionalDispatchString(input, "environmentSnapshot", 4000);
  const complexitySignals = optionalDispatchStringArray(input, "complexitySignals");
  const planningIntent = parseTaskTreePlanningIntent(input.planningIntent);
  const workstreamContract = workstreamContractForRequest(input.workstreamContract, task, workspaceRoot);
  return {
    ok: true,
    request: {
      task,
      waitMs: waitMsField(input.waitMs),
      maxSteps: boundedNumber(input.maxSteps, 3, 6),
      route: routeField(input.route),
      maxLaunches: boundedDispatchLaunches(input.maxLaunches, defaultMaxLaunches ?? 3),
      allowedAgents: allowedDispatchAgents(input.allowedAgents),
      ...(environmentSnapshot !== undefined ? { environmentSnapshot } : {}),
      ...(complexitySignals !== undefined ? { complexitySignals } : {}),
      ...(planningIntent !== undefined ? { planningIntent } : {}),
      ...(workstreamContract !== undefined ? { workstreamContract } : {}),
      ...(nodeId !== undefined ? { nodeId } : {}),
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
