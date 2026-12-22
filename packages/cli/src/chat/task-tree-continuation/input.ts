import type { JsonObject, JsonValue } from "@omega/core";
import {
  OMEGA_CHAT_TASK_PLAN_PROTOCOL,
  type ChatTaskPlanLane,
  type ChatTaskPlanNode,
  type ChatTaskPlanRole,
} from "../task-tree-tool.js";
import { taskPlanLaneFromUnknown } from "../task-tree-plan-lanes.js";
import {
  OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
  type TaskTreeDispatchPlanningContext,
} from "../task-tree-dispatch-tool.js";
import {
  allowedDispatchAgents,
  boundedDispatchLaunches,
} from "../task-tree-dispatch/input.js";
import { parseOrganismEntryWorkstreamContract } from "../task-tree-planning-intent.js";
import { OMEGA_ADDED_NODE_PREFIX, type ChatTaskPlanNodeOrigin } from "../task-tree-plan-origin.js";
import { parseTaskTreeIdentityText, parseTaskTreeNodeEvidence, TASK_TREE_NODE_OBJECTIVE_MAX_LENGTH } from "../task-tree-node-evidence.js";
import type {
  ParsedTaskTreeDispatchReceipt,
  TaskTreeContinuationDispatchResolver,
  TaskTreeContinuationRequest,
} from "./types.js";

const VALID_ROLES = new Set<ChatTaskPlanRole>([
  "researcher",
  "coder",
  "reviewer",
  "integrator",
  "memory_steward",
  "critic",
  "owner",
]);

type ParsedContinuationInput =
  | { readonly ok: true; readonly request: TaskTreeContinuationRequest }
  | { readonly ok: false; readonly error: string };

function isJsonObjectValue(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringField(value: unknown, max = 4000): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, max) : undefined;
}

function stringArrayField(value: unknown, maxItems: number): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => stringField(item, 500))
    .filter((item): item is string => item !== undefined)
    .slice(0, maxItems);
}

function waitMsField(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.min(Math.floor(value), 2000))
    : 0;
}

function receiptIdField(value: unknown): string | undefined {
  return stringField(value, 180);
}

function resolveDispatchInput(
  rawInput: JsonValue | undefined,
  resolveDispatch?: TaskTreeContinuationDispatchResolver,
): { readonly ok: true; readonly input: JsonObject } | { readonly ok: false; readonly error: string } {
  const input = isJsonObjectValue(rawInput) ? rawInput : {};
  if (input.dispatch !== undefined) {
    if (!isJsonObjectValue(input.dispatch)) {
      return { ok: false, error: "continue_task_tree needs a valid dispatch_task_tree tree receipt in `dispatch`." };
    }
    return { ok: true, input };
  }

  const receiptId = receiptIdField(input.receiptId);
  const latest = input.latest === true || receiptId === undefined;
  if (resolveDispatch === undefined) {
    return {
      ok: false,
      error: "continue_task_tree cannot resolve receiptId/latest because no task-tree receipt registry is attached.",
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
        ? `continue_task_tree could not find task-tree receipt ${receiptId}.`
        : "continue_task_tree could not find a latest task-tree receipt.",
    };
  }

  return {
    ok: true,
    input: {
      ...input,
      dispatch,
      ...(latest ? { latest: true } : {}),
    },
  };
}

function roleField(value: unknown): ChatTaskPlanRole | undefined {
  const raw = parseTaskTreeIdentityText(value, 80);
  return raw !== undefined && VALID_ROLES.has(raw as ChatTaskPlanRole)
    ? raw as ChatTaskPlanRole
    : undefined;
}

function laneField(value: unknown): ChatTaskPlanLane | undefined {
  const lane = taskPlanLaneFromUnknown(value);
  return lane === value ? lane : undefined;
}

function parseDispatchNode(value: unknown): ChatTaskPlanNode | undefined {
  if (!isJsonObjectValue(value)) return undefined;
  const id = parseTaskTreeIdentityText(value.id, 120);
  const title = parseTaskTreeIdentityText(value.title, 200);
  const objective = parseTaskTreeIdentityText(value.objective, TASK_TREE_NODE_OBJECTIVE_MAX_LENGTH);
  const role = roleField(value.role);
  const lane = laneField(value.lane);
  const dependsOn = parseTaskTreeNodeEvidence(value.dependsOn, 16);
  const successCriteria = parseTaskTreeNodeEvidence(value.successCriteria);
  const expectedEvidence = parseTaskTreeNodeEvidence(value.expectedEvidence);
  const writeScope = parseTaskTreeNodeEvidence(value.writeScope, 16);
  const resourceClaims = parseTaskTreeNodeEvidence(value.resourceClaims, 16);
  if (
    id === undefined ||
    title === undefined ||
    objective === undefined ||
    role === undefined ||
    lane === undefined ||
    dependsOn === undefined ||
    successCriteria === undefined ||
    expectedEvidence === undefined
  ) {
    return undefined;
  }
  const node: ChatTaskPlanNode = {
    id,
    title,
    objective,
    role,
    lane,
    dependsOn,
    successCriteria,
    expectedEvidence,
    ...(writeScope !== undefined && writeScope.length > 0 ? { writeScope } : {}),
    ...(resourceClaims !== undefined && resourceClaims.length > 0 ? { resourceClaims } : {}),
  };
  // Keep the "added by Omega: <why>" label of a node Omega added, so a parsed receipt still knows which
  // nodes were the planner's (a node Omega added seeds teams only as its own workstream step).
  const addedByOmega = parseTaskTreeIdentityText(value.addedByOmega, 300);
  if (addedByOmega === undefined || !addedByOmega.startsWith(OMEGA_ADDED_NODE_PREFIX)) return node;
  const labelled: ChatTaskPlanNode & ChatTaskPlanNodeOrigin = { ...node, addedByOmega };
  return labelled;
}

function planningIntentField(value: unknown): TaskTreeDispatchPlanningContext["planningIntent"] | undefined {
  return value === "auto" || value === "organism_entry" ? value : undefined;
}

function parsePlanningContext(value: unknown): TaskTreeDispatchPlanningContext | undefined {
  if (!isJsonObjectValue(value)) return undefined;
  const planningIntent = planningIntentField(value.planningIntent);
  const complexitySignals = stringArrayField(value.complexitySignals, 12);
  const environmentSnapshot = stringField(value.environmentSnapshot, 4000);
  const workstreamContract = parseOrganismEntryWorkstreamContract(value.workstreamContract);
  if (
    planningIntent === undefined &&
    complexitySignals.length === 0 &&
    environmentSnapshot === undefined &&
    workstreamContract === undefined
  ) {
    return undefined;
  }
  return {
    ...(planningIntent !== undefined ? { planningIntent } : {}),
    ...(complexitySignals.length > 0 ? { complexitySignals } : {}),
    ...(environmentSnapshot !== undefined ? { environmentSnapshot } : {}),
    ...(workstreamContract !== undefined ? { workstreamContract } : {}),
  };
}

export function parseTaskTreeDispatchReceipt(value: unknown): ParsedTaskTreeDispatchReceipt | undefined {
  if (!isJsonObjectValue(value)) return undefined;
  if (
    value.protocol !== OMEGA_CHAT_TASK_DISPATCH_PROTOCOL ||
    value.planProtocol !== OMEGA_CHAT_TASK_PLAN_PROTOCOL ||
    value.mode !== "tree"
  ) {
    return undefined;
  }
  const task = parseTaskTreeIdentityText(value.task, 12000);
  if (task === undefined || !Array.isArray(value.nodes) || value.nodes.length > 16) {
    return undefined;
  }
  const nodes: ChatTaskPlanNode[] = [];
  for (const raw of value.nodes) {
    const node = parseDispatchNode(raw);
    if (node === undefined) return undefined;
    nodes.push(node);
  }
  const ids = new Set(nodes.map((node) => node.id));
  if (nodes.length === 0 || ids.size !== nodes.length) {
    return undefined;
  }
  const rationale = stringField(value.rationale, 1000);
  const planningContext = parsePlanningContext(value.planningContext);
  return {
    task,
    nodes,
    ...(rationale !== undefined ? { rationale } : {}),
    ...(planningContext !== undefined ? { planningContext } : {}),
  };
}

export function parseTaskTreeContinuationInput(
  rawInput: JsonValue | undefined,
  defaultMaxLaunches?: number,
  resolveDispatch?: TaskTreeContinuationDispatchResolver,
): ParsedContinuationInput {
  const resolved = resolveDispatchInput(rawInput, resolveDispatch);
  if (!resolved.ok) {
    return { ok: false, error: resolved.error };
  }
  const input = resolved.input;
  const dispatch = parseTaskTreeDispatchReceipt(input.dispatch);
  if (dispatch === undefined) {
    return { ok: false, error: "continue_task_tree needs a prior `dispatch_task_tree` tree receipt in `dispatch`." };
  }
  const receiptId = receiptIdField(input.receiptId);
  const latest = input.latest === true;
  return {
    ok: true,
    request: {
      dispatch,
      waitMs: waitMsField(input.waitMs),
      limits: {
        maxLaunches: boundedDispatchLaunches(input.maxLaunches, defaultMaxLaunches ?? 3),
        allowedAgents: allowedDispatchAgents(input.allowedAgents),
      },
      ...(receiptId !== undefined || latest ? {
        selector: {
          ...(receiptId !== undefined ? { receiptId } : {}),
          ...(latest ? { latest: true } : {}),
        },
      } : {}),
    },
  };
}
