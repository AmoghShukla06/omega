import type { JsonValue } from "@omega/core";
import { parseTaskTreeStatusInput } from "../task-tree-status-tool.js";
import {
  allowedDispatchAgents,
  boundedDispatchLaunches,
} from "../task-tree-dispatch/input.js";
import {
  DEFAULT_TASK_TREE_ADVANCE_ROUTE,
  type TaskTreeAdvanceRoute,
} from "../task-tree-advance-tool.js";
import type {
  TaskTreeDriveDispatchResolver,
  TaskTreeDriveRequest,
} from "./types.js";

type ParsedDriveInput =
  | { readonly ok: true; readonly request: TaskTreeDriveRequest }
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

export function parseTaskTreeDriveInput(
  rawInput: JsonValue | undefined,
  defaultMaxLaunches?: number,
  resolveDispatch?: TaskTreeDriveDispatchResolver,
): ParsedDriveInput {
  const parsed = parseTaskTreeStatusInput(rawInput, resolveDispatch);
  if (!parsed.ok) {
    return { ok: false, error: parsed.error.replace("inspect_task_tree", "drive_task_tree") };
  }
  const input = isJsonObjectValue(rawInput) ? rawInput : {};
  const nodeId = stringField(input.nodeId, 120);
  const depth = depthField(input.depth);
  const roles = stringArrayField(input.roles, Number.POSITIVE_INFINITY); // every named role: they take turns within the society's width
  const parallelTeams = stringArrayField(input.parallelTeams, Number.POSITIVE_INFINITY); // every named team: past 4 they take turns within one width
  return {
    ok: true,
    request: {
      continuation: {
        dispatch: parsed.request.dispatch,
        waitMs: parsed.request.waitMs,
        limits: {
          maxLaunches: boundedDispatchLaunches(input.maxLaunches, defaultMaxLaunches ?? 3),
          allowedAgents: allowedDispatchAgents(input.allowedAgents),
        },
      },
      maxSteps: boundedNumber(input.maxSteps, 3, 6),
      route: routeField(input.route),
      ...(parsed.request.selector !== undefined ? {
        selector: {
          ...(parsed.request.selector.receiptId !== undefined ? { receiptId: parsed.request.selector.receiptId } : {}),
          ...(parsed.request.selector.latest === true ? { latest: true } : {}),
        },
      } : {}),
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
