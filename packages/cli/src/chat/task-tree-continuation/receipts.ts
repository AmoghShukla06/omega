import type { JsonObject, JsonValue } from "@omega/core";
import { OMEGA_CHAT_TASK_PLAN_PROTOCOL, type ChatTaskPlanNode } from "../task-tree-tool.js";
import {
  backgroundLaneForNode,
  failedNode,
  startedNode,
} from "../task-tree-dispatch/receipts.js";
import {
  OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
  type DispatchLimits,
} from "../task-tree-dispatch/types.js";
import type { BackgroundTaskToolStartResult } from "../background-task-tool.js";
import { backgroundMergeInPart } from "../background-merge-review.js";
import type { ChatBackgroundTask } from "../background-tasks.js";
import {
  OMEGA_CHAT_TASK_CONTINUATION_PROTOCOL,
  type ContinuationDeferredReason,
  type ContinuationNodeTaskState,
  type ContinuationSkippedReason,
  type ParsedTaskTreeDispatchReceipt,
} from "./types.js";

export function backgroundTaskRuntimeUnavailableReceipt(): JsonObject {
  return {
    ok: false,
    protocol: OMEGA_CHAT_TASK_CONTINUATION_PROTOCOL,
    reason: "background_runtime_not_ready",
    nextActions: ["Retry after the chat background runtime is initialized."],
  };
}

export function continuationDeferredNode(node: ChatTaskPlanNode, reason: ContinuationDeferredReason): JsonObject {
  return {
    id: node.id,
    title: node.title,
    objective: node.objective,
    role: node.role,
    lane: node.lane,
    dependsOn: [...node.dependsOn],
    reason,
  };
}

export function continuationSkippedNode(
  node: ChatTaskPlanNode,
  state: ContinuationNodeTaskState,
  reason: ContinuationSkippedReason,
): JsonObject {
  return {
    nodeId: node.id,
    title: node.title,
    lane: node.lane,
    taskId: state.taskId,
    status: state.status,
    reason,
    inspectCommand: `/task ${state.taskId}`,
  };
}

export function continuationStartedNode(
  node: ChatTaskPlanNode,
  result: BackgroundTaskToolStartResult,
): JsonObject {
  return startedNode(node, result);
}

export function continuationFailedNode(node: ChatTaskPlanNode, reason: string): JsonObject {
  return failedNode(node, reason);
}

export function continuationNodeState(task: ChatBackgroundTask): ContinuationNodeTaskState | undefined {
  const nodeId = task.origin?.node.id;
  if (nodeId === undefined) return undefined;
  return {
    nodeId,
    taskId: task.id,
    status: task.status,
    ...(backgroundMergeInPart(task) ? { mergeInPart: true as const } : {}),
  };
}

export function skippedReasonForState(state: ContinuationNodeTaskState): ContinuationSkippedReason {
  switch (state.status) {
    case "done":
      return "already_done";
    case "failed":
      return "already_failed";
    case "cancelled":
      return "already_cancelled";
    case "stale":
      return "already_stale";
    case "running":
    case "waiting":
      return "already_running";
  }
}

export function continuationResult(input: {
  readonly request: {
    readonly dispatch: ParsedTaskTreeDispatchReceipt;
    readonly waitMs: number;
    readonly limits: DispatchLimits;
    readonly selector?: {
      readonly receiptId?: string;
      readonly latest?: boolean;
    };
  };
  readonly started: readonly JsonObject[];
  readonly failed: readonly JsonObject[];
  readonly skipped: readonly JsonObject[];
  readonly deferred: readonly JsonObject[];
}): JsonObject {
  const dispatch: ParsedTaskTreeDispatchReceipt = input.request.dispatch;
  return {
    ok: input.failed.length === 0 || input.started.length > 0,
    protocol: OMEGA_CHAT_TASK_CONTINUATION_PROTOCOL,
    dispatchProtocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
    planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
    mode: "continue",
    task: dispatch.task,
    ...(input.request.selector !== undefined ? {
      selector: {
        ...(input.request.selector.receiptId !== undefined ? { receiptId: input.request.selector.receiptId } : {}),
        ...(input.request.selector.latest === true ? { latest: true } : {}),
      },
    } : {}),
    executes: input.started.length > 0,
    verified: false,
    waitMs: input.request.waitMs,
    launchPolicy: {
      mode: "newly_unblocked_background_nodes",
      maxLaunches: input.request.limits.maxLaunches,
      allowedAgents: [...input.request.limits.allowedAgents],
    },
    started: [...input.started],
    failed: [...input.failed],
    skipped: [...input.skipped],
    deferred: [...input.deferred],
    startedCount: input.started.length,
    failedCount: input.failed.length,
    skippedCount: input.skipped.length,
    deferredCount: input.deferred.length,
    nextActions: [
      ...(input.deferred.some((node) => ["tool_budget_exhausted", "tool_budget_unavailable", "retry_requires_active_turn_budget"].includes(String(node.reason)))
        ? ["No background execution was admitted for the budget-deferred nodes. Continue in a new user turn with the original dispatch receipt and preserve retryTaskId for an explicit failed-node retry."] : []),
      "Inspect newly started lanes before using their results.",
      "Call continue_task_tree again after newly started dependencies finish.",
      "Use run_task_tree_direct for deferred direct coordinator nodes and delegate_to_society for deferred society/integrator nodes.",
      "Merge coder lanes only through their mergeCommand after review.",
    ] as JsonValue,
  };
}

export function nodeHasBackgroundLane(node: ChatTaskPlanNode): boolean {
  return backgroundLaneForNode(node) !== undefined;
}
