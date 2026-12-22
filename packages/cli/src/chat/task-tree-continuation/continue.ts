import type { JsonObject } from "@omega/core";
import type { ChatBackgroundTask } from "../background-tasks.js";
import type { ChatTaskPlanNode } from "../task-tree-tool.js";
import {
  backgroundLaneForNode,
  nodeBackgroundTask,
  originForTaskPlanNode,
} from "../task-tree-dispatch/receipts.js";
import {
  continuationDeferredNode,
  continuationFailedNode,
  continuationNodeState,
  continuationResult,
  continuationSkippedNode,
  continuationStartedNode,
  skippedReasonForState,
} from "./receipts.js";
import type {
  ContinuationDeferredReason,
  ContinuationNodeTaskState,
  TaskTreeContinuationRequest,
  TaskTreeContinuationStarter,
} from "./types.js";

function nodeStatesById(
  tasks: readonly ChatBackgroundTask[],
  rootTask: string,
): ReadonlyMap<string, ContinuationNodeTaskState> {
  const states = new Map<string, ContinuationNodeTaskState>();
  for (const task of tasks) {
    if (task.origin?.source !== "dispatch_task_tree" || task.origin.rootTask !== rootTask) {
      continue;
    }
    const state = continuationNodeState(task);
    if (state === undefined) {
      continue;
    }
    const current = states.get(state.nodeId);
    if (current === undefined || statePriority(state) > statePriority(current)) {
      states.set(state.nodeId, state);
    }
  }
  return states;
}

function statePriority(state: ContinuationNodeTaskState): number {
  switch (state.status) {
    case "done":
      return 5;
    case "running":
    case "waiting":
      return 4;
    case "failed":
      return 3;
    case "cancelled":
      return 2;
    case "stale":
      return 1;
  }
}

function dependencyBlocker(
  node: ChatTaskPlanNode,
  states: ReadonlyMap<string, ContinuationNodeTaskState>,
): ContinuationDeferredReason | undefined {
  for (const dependency of node.dependsOn) {
    const state = states.get(dependency);
    if (state?.status === "done") {
      if (state.mergeInPart === true) return "waiting_on_dependencies";
      continue;
    }
    if (
      state?.status === "failed" ||
      state?.status === "cancelled" ||
      state?.status === "stale"
    ) {
      return "dependency_failed";
    }
    return "waiting_on_dependencies";
  }
  return undefined;
}

export async function continueTaskTreeDispatch(input: {
  readonly request: TaskTreeContinuationRequest;
  readonly tasks: readonly ChatBackgroundTask[];
  readonly start: TaskTreeContinuationStarter;
}): Promise<JsonObject> {
  const { request } = input;
  const states = nodeStatesById(input.tasks, request.dispatch.task);
  const started: JsonObject[] = [];
  const failed: JsonObject[] = [];
  const skipped: JsonObject[] = [];
  const deferred: JsonObject[] = [];

  for (const node of request.dispatch.nodes) {
    const existing = states.get(node.id);
    if (existing !== undefined) {
      skipped.push(continuationSkippedNode(node, existing, skippedReasonForState(existing)));
      continue;
    }

    const dependencyReason = dependencyBlocker(node, states);
    if (dependencyReason !== undefined) {
      deferred.push(continuationDeferredNode(node, dependencyReason));
      continue;
    }

    const lane = backgroundLaneForNode(node);
    if (lane === undefined) {
      deferred.push(continuationDeferredNode(node, "not_background_lane"));
      continue;
    }
    if (!request.limits.allowedAgents.has(lane)) {
      deferred.push(continuationDeferredNode(node, "agent_not_allowed"));
      continue;
    }
    if (started.length + failed.length >= request.limits.maxLaunches) {
      deferred.push(continuationDeferredNode(node, "launch_limit"));
      continue;
    }

    try {
      const result = await input.start({
        agentId: lane,
        task: nodeBackgroundTask(request.dispatch.task, node),
        origin: originForTaskPlanNode(request.dispatch.task, node),
      });
      if (result.ok) {
        started.push(continuationStartedNode(node, result));
      } else if (result.deferred === true) {
        deferred.push({ ...continuationDeferredNode(node, "background_start_deferred"), reason: result.reason ?? "background_start_deferred" });
      } else {
        failed.push(continuationFailedNode(node, result.reason ?? "background_start_failed"));
      }
    } catch (err) {
      failed.push(continuationFailedNode(node, err instanceof Error ? err.message : String(err)));
    }
  }

  return continuationResult({
    request,
    started,
    failed,
    skipped,
    deferred,
  });
}
