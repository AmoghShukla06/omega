import type { JsonValue } from "@omega/core";
import { parseTaskTreeDispatchReceipt } from "../task-tree-continuation-tool.js";
import type { TaskTreeSocietyRequest } from "./types.js";

type ParsedSocietyInput =
  | { readonly ok: true; readonly request: TaskTreeSocietyRequest }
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

function waitMsField(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.min(Math.floor(value), 2000))
    : 0;
}

function depthField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.floor(value)) // any depth: delegate_to_society applies its host's maxDepth
    : undefined;
}

export function parseTaskTreeSocietyInput(rawInput: JsonValue | undefined): ParsedSocietyInput {
  const input = isJsonObjectValue(rawInput) ? rawInput : {};
  const dispatch = parseTaskTreeDispatchReceipt(input.dispatch);
  if (dispatch === undefined) {
    return { ok: false, error: "run_task_tree_society needs a prior `dispatch_task_tree` tree receipt in `dispatch`." };
  }
  const nodeId = stringField(input.nodeId, 120);
  const depth = depthField(input.depth);
  const roles = stringArrayField(input.roles, Number.POSITIVE_INFINITY); // every named role: they take turns within the society's width
  const parallelTeams = stringArrayField(input.parallelTeams, Number.POSITIVE_INFINITY); // every named team: past 4 they take turns within one width
  return {
    ok: true,
    request: {
      dispatch,
      waitMs: waitMsField(input.waitMs),
      ...(nodeId !== undefined ? { nodeId } : {}),
      ...(depth !== undefined ? { depth } : {}),
      ...(roles !== undefined ? { roles } : {}),
      ...(parallelTeams !== undefined ? { parallelTeams } : {}),
    },
  };
}
