import type {
  ChatBackgroundTask,
  ChatBackgroundTaskStatus,
} from "../background-tasks.js";
import { taskTreeBackgroundRetryEligible } from "../task-tree-background-retry.js";
import type { ChatTaskPlanNode } from "../task-tree-tool.js";
import type { ParsedTaskTreeDispatchReceipt } from "../task-tree-continuation-tool.js";
import { backgroundLaneForNode } from "../task-tree-dispatch/receipts.js";
import { deriveTaskTreeSocietyParallelTeams } from "../task-tree-society-parallel-teams.js";
import {
  dependencyBlocker,
  societyLaneForNode,
  taskTreeEvidenceForRoot,
} from "../task-tree-society/evidence.js";
import type { TaskTreeSocietyEvidence } from "../task-tree-society/types.js";
import { workflowTaskTreeLaneMixFromNodes } from "../workflow-lane-mix.js";
import { workflowTaskTreeOrganCoverageFromNodes } from "../workflow-organ-coverage.js";
import { workflowOrganismPreflightAuditFromSnapshot } from "../workflow-organism-preflight-audit.js";
import type {
  TaskTreeStatus,
  TaskTreeStatusCounts,
  TaskTreeStatusExecutionLane,
  TaskTreeStatusNode,
  TaskTreeStatusNodeState,
} from "./types.js";

export function inspectTaskTreeStatus(input: {
  readonly dispatch: ParsedTaskTreeDispatchReceipt;
  readonly tasks: readonly ChatBackgroundTask[];
}): TaskTreeStatus {
  const evidence = taskTreeEvidenceForRoot(input.tasks, input.dispatch.task);
  const nodes = input.dispatch.nodes.map((node) => {
    const status = statusNode(node, evidence);
    const task = input.tasks.find((task) => task.id === status.taskId);
    if (task === undefined) return status;
    return {
      ...status,
      ...(task.childStatus !== undefined ? { childStatus: task.childStatus } : {}),
      ...(taskTreeBackgroundRetryEligible(task) ? { backgroundRetryEligible: true } : {}),
    };
  });
  const counts = statusCounts(nodes);
  const laneMix = workflowTaskTreeLaneMixFromNodes(input.dispatch.nodes);
  const organCoverage = workflowTaskTreeOrganCoverageFromNodes(input.dispatch.nodes);
  const preflightAudit = workflowOrganismPreflightAuditFromSnapshot(input.dispatch.planningContext?.environmentSnapshot);
  const workstreamContract = input.dispatch.planningContext?.workstreamContract;
  const readySocietyNodes = nodes.filter((node) => node.state === "ready" && node.executionLane === "society");
  return {
    complete: counts.total > 0 && counts.done === counts.total,
    counts,
    ...(laneMix !== undefined ? { laneMix } : {}),
    ...(organCoverage !== undefined ? { organCoverage } : {}),
    ...(preflightAudit !== undefined ? { preflightAudit } : {}),
    ...(workstreamContract !== undefined ? { workstreamContract } : {}),
    nodes,
    readyBackgroundNodes: nodes.filter((node) => node.state === "ready" && node.executionLane === "background"),
    readyDirectNodes: nodes.filter((node) => node.state === "ready" && node.executionLane === "direct"),
    readySocietyNodes,
    readySocietyParallelTeamRoutes: readySocietyParallelTeamRoutes(input.dispatch, readySocietyNodes),
    runningNodes: nodes.filter((node) => node.state === "running"),
    blockedNodes: nodes.filter((node) =>
      node.state === "blocked" ||
      node.state === "failed" ||
      node.state === "stale" ||
      node.state === "cancelled"
    ),
    waitingNodes: nodes.filter((node) => node.state === "waiting" || node.childStatus?.state === "waiting_for_input"),
    mergePendingNodes: nodes.filter((node) => node.state === "merge_pending"),
  };
}

function readySocietyParallelTeamRoutes(
  dispatch: ParsedTaskTreeDispatchReceipt,
  readySocietyNodes: readonly TaskTreeStatusNode[],
): TaskTreeStatus["readySocietyParallelTeamRoutes"] {
  const ready = new Set(readySocietyNodes.map((node) => node.id));
  return dispatch.nodes.flatMap((node) => {
    if (!ready.has(node.id)) {
      return [];
    }
    const parallelTeams = deriveTaskTreeSocietyParallelTeams({ dispatch, node });
    return parallelTeams !== undefined
      ? [{ nodeId: node.id, title: node.title, parallelTeams }]
      : [];
  });
}

function statusNode(
  node: ChatTaskPlanNode,
  evidence: ReadonlyMap<string, TaskTreeSocietyEvidence>,
): TaskTreeStatusNode {
  const nodeEvidence = evidence.get(node.id);
  if (nodeEvidence !== undefined) {
    return nodeFromEvidence(node, nodeEvidence);
  }

  const blocker = dependencyBlocker(node, evidence);
  if (blocker === "dependency_failed") {
    return nodeWithoutEvidence(node, "blocked", "dependency_failed");
  }
  if (blocker === "waiting_on_dependencies") {
    return nodeWithoutEvidence(node, "waiting", "waiting_on_dependencies");
  }
  return nodeWithoutEvidence(node, "ready");
}

function nodeFromEvidence(
  node: ChatTaskPlanNode,
  evidence: TaskTreeSocietyEvidence,
): TaskTreeStatusNode {
  const state = stateForEvidence(evidence);
  return {
    ...baseNode(node),
    state,
    reason: reasonForEvidenceState(evidence, state),
    taskId: evidence.taskId,
    agent: evidence.agent,
    inspectCommand: evidence.inspectCommand,
    ...(evidence.artifactId !== undefined ? { artifactId: evidence.artifactId } : {}),
    ...(evidence.mergeCommand !== undefined ? { mergeCommand: evidence.mergeCommand } : {}),
    ...(evidence.mergeRequired !== undefined ? { mergeRequired: evidence.mergeRequired } : {}),
    ...(evidence.mergeReviewed !== undefined ? { mergeReviewed: evidence.mergeReviewed } : {}),
    ...(evidence.mergeReceiptId !== undefined ? { mergeReceiptId: evidence.mergeReceiptId } : {}),
    ...(evidence.mergeReceiptStatus !== undefined ? { mergeReceiptStatus: evidence.mergeReceiptStatus } : {}),
    ...(evidence.summary !== undefined ? { summary: evidence.summary } : {}),
    ...(evidence.artifactOnly === true ? { artifactOnly: true } : {}),
    ...(evidence.worktreeUnavailableReason !== undefined
      ? { worktreeUnavailableReason: evidence.worktreeUnavailableReason }
      : {}),
  };
}

function nodeWithoutEvidence(
  node: ChatTaskPlanNode,
  state: TaskTreeStatusNodeState,
  reason?: string,
): TaskTreeStatusNode {
  return {
    ...baseNode(node),
    state,
    ...(reason !== undefined ? { reason } : {}),
  };
}

function baseNode(node: ChatTaskPlanNode): Omit<TaskTreeStatusNode, "state"> {
  return {
    id: node.id,
    title: node.title,
    objective: node.objective,
    role: node.role,
    lane: node.lane,
    executionLane: executionLaneForNode(node),
    dependsOn: [...node.dependsOn],
  };
}

function executionLaneForNode(node: ChatTaskPlanNode): TaskTreeStatusExecutionLane {
  if (backgroundLaneForNode(node) !== undefined) {
    return "background";
  }
  if (node.lane === "direct") {
    return "direct";
  }
  if (societyLaneForNode(node)) {
    return "society";
  }
  return "direct";
}

function stateForEvidence(evidence: TaskTreeSocietyEvidence): TaskTreeStatusNodeState {
  if (
    evidence.status === "done" &&
    evidence.mergeRequired === true &&
    evidence.mergeReviewed !== true
  ) {
    return "merge_pending";
  }
  return evidence.status;
}

function reasonForEvidenceState(
  evidence: TaskTreeSocietyEvidence,
  state: TaskTreeStatusNodeState,
): string {
  if (state === "merge_pending") {
    // An environmentally blocked lane never had file access — its result is a proposal, not a
    // landed deliverable. Name that distinctly so operators and receipts stay honest.
    return evidence.worktreeUnavailableReason !== undefined
      ? "artifact_only_pending_merge"
      : evidence.mergeReceiptStatus === "applied_in_part"
        ? "merge_applied_in_part"
        : "merge_review_required";
  }
  return reasonForEvidenceStatus(evidence.status);
}

function reasonForEvidenceStatus(status: ChatBackgroundTaskStatus): string {
  switch (status) {
    case "done":
      return "evidence_done";
    case "running":
    case "waiting":
      return "already_running";
    case "failed":
      return "already_failed";
    case "stale":
      return "already_stale";
    case "cancelled":
      return "already_cancelled";
  }
}

function statusCounts(nodes: readonly TaskTreeStatusNode[]): TaskTreeStatusCounts {
  const counts = {
    total: nodes.length,
    done: 0,
    running: 0,
    failed: 0,
    stale: 0,
    cancelled: 0,
    ready: 0,
    waiting: 0,
    blocked: 0,
    mergePending: 0,
    remaining: 0,
  };
  for (const node of nodes) {
    switch (node.state) {
      case "done":
        counts.done += 1;
        break;
      case "running":
        counts.running += 1;
        break;
      case "failed":
        counts.failed += 1;
        break;
      case "stale":
        counts.stale += 1;
        break;
      case "cancelled":
        counts.cancelled += 1;
        break;
      case "ready":
        counts.ready += 1;
        break;
      case "waiting":
        counts.waiting += 1;
        break;
      case "blocked":
        counts.blocked += 1;
        break;
      case "merge_pending":
        counts.mergePending += 1;
        break;
    }
  }
  return {
    ...counts,
    remaining: counts.total - counts.done,
  };
}
