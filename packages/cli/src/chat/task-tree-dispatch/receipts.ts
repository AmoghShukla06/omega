import type { JsonObject, JsonValue, ToolDefinition } from "@omega/core";
import type { BackgroundTaskToolStartResult } from "../background-task-tool.js";
import {
  CHAT_BACKGROUND_TASK_ORIGIN_PROTOCOL,
  type ChatBackgroundTaskOrigin,
} from "../background-task-origin.js";
import {
  OMEGA_CHAT_TASK_PLAN_PROTOCOL,
  computeTaskPlanWaves,
  type ChatTaskPlan,
  type ChatTaskPlanNode,
  type ChatTaskPlanTree,
} from "../task-tree-tool.js";
import {
  OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
  type BackgroundLane,
  type DispatchLimits,
  type TaskTreeDispatchPlanningContext,
} from "./types.js";
import {
  workflowTaskTreeOrganCoverageFromNodes,
  workflowTaskTreePartialOrganCoverageAction,
} from "../workflow-organ-coverage.js";
import {
  workflowTaskTreeLaneMixFromNodes,
  workflowTaskTreePartialLaneMixAction,
} from "../workflow-lane-mix.js";
import {
  workflowOrganismPreflightAuditAction,
  workflowOrganismPreflightAuditFromSnapshot,
} from "../workflow-organism-preflight-audit.js";
import {
  workflowTaskTreeExecutionCapabilitiesForTools,
  workflowTaskTreeExecutionCapabilitiesJson,
} from "../workflow-task-tree-execution-capabilities.js";
import {
  isRemoteRepoCodingTask,
  REMOTE_REPO_CODING_NEXT_ACTION,
} from "../remote-repo-coding.js";

export function backgroundLaneForNode(node: ChatTaskPlanNode): BackgroundLane | undefined {
  return node.lane === "researcher" || node.lane === "coder" ? node.lane : undefined;
}

export function nodeBackgroundTask(rootTask: string, node: ChatTaskPlanNode): string {
  const lines = [
    `Root task: ${rootTask}`,
    `Node ${node.id}: ${node.title}`,
    "",
    node.objective,
    "",
    "Success criteria:",
    ...node.successCriteria.map((criterion) => `- ${criterion}`),
    "",
    "Expected evidence:",
    ...node.expectedEvidence.map((evidence) => `- ${evidence}`),
    ...(node.writeScope !== undefined && node.writeScope.length > 0 ? ["", "Write scope:", ...node.writeScope.map((path) => `- ${path}`)] : []),
    ...(node.resourceClaims !== undefined && node.resourceClaims.length > 0 ? ["", "Reserved resources:", ...node.resourceClaims.map((resource) => `- ${resource}`)] : []),
  ];
  return lines.join("\n");
}

export function originForTaskPlanNode(rootTask: string, node: ChatTaskPlanNode): ChatBackgroundTaskOrigin {
  return {
    protocol: CHAT_BACKGROUND_TASK_ORIGIN_PROTOCOL,
    source: "dispatch_task_tree",
    rootTask,
    planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
    dispatchProtocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
    node: {
      id: node.id,
      title: node.title,
      role: node.role,
      lane: node.lane,
      dependsOn: [...node.dependsOn],
      successCriteria: [...node.successCriteria],
      expectedEvidence: [...node.expectedEvidence],
      ...(node.writeScope !== undefined ? { writeScope: [...node.writeScope] } : {}),
      ...(node.resourceClaims !== undefined ? { resourceClaims: [...node.resourceClaims] } : {}),
    },
  };
}

export function firstWaveIds(plan: ChatTaskPlanTree): ReadonlySet<string> {
  return new Set(computeTaskPlanWaves(plan.nodes)[0] ?? []);
}

export function deferredReason(
  node: ChatTaskPlanNode,
  readyIds: ReadonlySet<string>,
  limits: DispatchLimits,
  launchLimitReached: boolean,
): string | undefined {
  if (!readyIds.has(node.id)) return "waiting_on_dependencies";
  const lane = backgroundLaneForNode(node);
  if (lane === undefined) return "not_background_lane";
  if (!limits.allowedAgents.has(lane)) return "agent_not_allowed";
  if (launchLimitReached) return "launch_limit";
  return undefined;
}

export function deferredNode(node: ChatTaskPlanNode, reason: string): JsonObject {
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

export function startedNode(node: ChatTaskPlanNode, result: BackgroundTaskToolStartResult): JsonObject {
  const out: JsonObject = {
    nodeId: node.id,
    title: node.title,
    lane: node.lane,
    agent: result.agent ?? node.lane,
  };
  if (result.id !== undefined) out.taskId = result.id;
  if (result.status !== undefined) out.status = result.status;
  if (result.inspectCommand !== undefined) out.inspectCommand = result.inspectCommand;
  if (result.mergeCommand !== undefined) out.mergeCommand = result.mergeCommand;
  if (result.cancelCommand !== undefined) out.cancelCommand = result.cancelCommand;
  if (result.scope !== undefined) out.scope = result.scope;
  if (result.worktree !== undefined) out.worktree = result.worktree;
  if (result.claim !== undefined) out.claim = result.claim;
  return out;
}

export function failedNode(node: ChatTaskPlanNode, reason: string, claim?: JsonObject): JsonObject {
  return {
    nodeId: node.id,
    title: node.title,
    lane: node.lane,
    reason,
    ...(claim !== undefined ? { claim } : {}),
  };
}

function planningContextReceipt(context: TaskTreeDispatchPlanningContext | undefined): JsonObject | undefined {
  if (
    context === undefined ||
    (context.planningIntent === undefined &&
      (context.complexitySignals === undefined || context.complexitySignals.length === 0) &&
      context.environmentSnapshot === undefined &&
      context.workstreamContract === undefined)
  ) {
    return undefined;
  }
  return {
    ...(context.planningIntent !== undefined ? { planningIntent: context.planningIntent } : {}),
    ...(context.complexitySignals !== undefined && context.complexitySignals.length > 0
      ? { complexitySignals: [...context.complexitySignals] }
      : {}),
    ...(context.environmentSnapshot !== undefined ? { environmentSnapshot: context.environmentSnapshot } : {}),
    ...(context.workstreamContract !== undefined
      ? { workstreamContract: context.workstreamContract as unknown as JsonObject }
      : {}),
  };
}

export function singleDispatchResult(
  task: string,
  plan: ChatTaskPlan,
  planningContext?: TaskTreeDispatchPlanningContext,
  tools?: readonly ToolDefinition[],
): JsonObject {
  const context = planningContextReceipt(planningContext);
  const preflightAudit = workflowOrganismPreflightAuditFromSnapshot(planningContext?.environmentSnapshot);
  const preflightAction = workflowOrganismPreflightAuditAction(preflightAudit);
  const capabilities = tools !== undefined
    ? workflowTaskTreeExecutionCapabilitiesJson(workflowTaskTreeExecutionCapabilitiesForTools(tools).capabilities)
    : undefined;
  return {
    ok: true,
    protocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
    planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
    mode: "single",
    task,
    executes: false,
    verified: false,
    rationale: plan.rationale,
    ...(context !== undefined ? { planningContext: context } : {}),
    ...(preflightAudit !== undefined ? { preflightAudit: preflightAudit as unknown as JsonObject } : {}),
    ...(capabilities !== undefined ? { executionCapabilities: capabilities } : {}),
    started: [],
    failed: [],
    deferred: [],
    nextActions: [
      ...(isRemoteRepoCodingTask(task) ? [REMOTE_REPO_CODING_NEXT_ACTION] : []),
      ...(preflightAction !== undefined ? [preflightAction] : []),
      "No background dispatch was started; answer directly or use the single required Omega tool.",
    ],
  };
}

export function treeDispatchResult(input: {
  readonly task: string;
  readonly plan: ChatTaskPlanTree;
  readonly limits: DispatchLimits;
  readonly started: readonly JsonObject[];
  readonly failed: readonly JsonObject[];
  readonly deferred: readonly JsonObject[];
  readonly planningContext?: TaskTreeDispatchPlanningContext;
  readonly tools?: readonly ToolDefinition[];
}): JsonObject {
  const waves = computeTaskPlanWaves(input.plan.nodes);
  const context = planningContextReceipt(input.planningContext);
  const laneMix = workflowTaskTreeLaneMixFromNodes(input.plan.nodes);
  const organCoverage = workflowTaskTreeOrganCoverageFromNodes(input.plan.nodes);
  const preflightAudit = workflowOrganismPreflightAuditFromSnapshot(input.planningContext?.environmentSnapshot);
  const laneAction = workflowTaskTreePartialLaneMixAction(laneMix);
  const organAction = workflowTaskTreePartialOrganCoverageAction(organCoverage);
  const preflightAction = workflowOrganismPreflightAuditAction(preflightAudit);
  const capabilities = input.tools !== undefined
    ? workflowTaskTreeExecutionCapabilitiesJson(workflowTaskTreeExecutionCapabilitiesForTools(input.tools).capabilities)
    : undefined;
  return {
    ok: input.failed.length === 0 || input.started.length > 0,
    protocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
    planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
    mode: "tree",
    task: input.task,
    executes: input.started.length > 0,
    verified: false,
    launchPolicy: {
      mode: "first_ready_wave",
      maxLaunches: input.limits.maxLaunches,
      allowedAgents: [...input.limits.allowedAgents],
    },
    rationale: input.plan.rationale,
    ...(context !== undefined ? { planningContext: context } : {}),
    ...(laneMix !== undefined ? { laneMix: laneMix as unknown as JsonObject } : {}),
    ...(organCoverage !== undefined ? { organCoverage: organCoverage as unknown as JsonObject } : {}),
    ...(preflightAudit !== undefined ? { preflightAudit: preflightAudit as unknown as JsonObject } : {}),
    ...(capabilities !== undefined ? { executionCapabilities: capabilities } : {}),
    waves: waves as unknown as JsonValue,
    nodes: input.plan.nodes as unknown as JsonValue,
    started: [...input.started],
    failed: [...input.failed],
    deferred: [...input.deferred],
    startedCount: input.started.length,
    failedCount: input.failed.length,
    deferredCount: input.deferred.length,
    nextActions: [
      ...(isRemoteRepoCodingTask(input.task) ? [REMOTE_REPO_CODING_NEXT_ACTION] : []),
      ...(preflightAction !== undefined ? [preflightAction] : []),
      ...(laneAction !== undefined ? [laneAction] : []),
      ...(organAction !== undefined ? [organAction] : []),
      "Inspect launched background lanes with their inspectCommand before using their results.",
      "Merge coder lanes only through their mergeCommand after review.",
      "Use inspect_task_tree to read done/running/ready/waiting/blocked node state before claiming progress.",
      "Use drive_task_tree with this dispatch receipt, or latest:true in a later turn, to continue unblocked background and society/elastic nodes without re-planning.",
    ],
  };
}
