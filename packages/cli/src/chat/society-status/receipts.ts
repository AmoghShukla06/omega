import type { JsonObject, ToolDefinition } from "@omega/core";
import { CHAT_TEAM_COMMAND_REFERENCE } from "../subagents.js";
import {
  CHAT_WORKFLOW_MODE_CONTROL_COMMAND,
  CHAT_WORKFLOW_ROUTE_DISCOVERY_ORDER,
} from "../workflow-route-override.js";
import {
  OMEGA_ELASTIC_SOCIETY_TOOLS,
  OMEGA_FIXED_SOCIETY_TOOLS,
  omegaTaskDistributionInventory,
  presentToolNames,
  type OmegaTaskDistributionInventory,
} from "../task-distribution-catalog.js";
import {
  omegaTaskTreeCoreInventory,
  type OmegaTaskTreeCoreInventory,
} from "../task-tree-core-catalog.js";
import {
  latestWorkflowStatusBase,
  workflowReceiptSignals,
} from "../workflow-status-evidence.js";
import { workflowTaskTreeParallelTeamExecutionsJson } from "../workflow-task-tree-parallel-team-executions.js";
import { workflowTaskTreeParallelTeamRoutesJson } from "../workflow-task-tree-parallel-team-routes.js";
import type { SocietyLaneTree } from "../society-lane-tree.js";
import { societyStatusNextActions } from "./actions.js";
import {
  CHAT_SOCIETY_STATUS_TOOL_PROTOCOL,
  type CreateSocietyStatusToolOptions,
  type SocietyStatusBackgroundTask,
  type SocietyStatusFlags,
  type SocietyStatusRoutingState,
  type SocietyStatusSubagentDescriptor,
  type SocietyStatusToolResult,
} from "./types.js";

interface SocietyStatusReceiptInput {
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly model: string;
  readonly providerId: string;
  readonly tools: readonly ToolDefinition[];
  readonly subagents: readonly SocietyStatusSubagentDescriptor[];
  readonly brain?: ReturnType<NonNullable<CreateSocietyStatusToolOptions["getBrain"]>>;
  readonly routing: SocietyStatusRoutingState;
  readonly backgroundTasks: readonly SocietyStatusBackgroundTask[];
  readonly societyLanes?: SocietyLaneTree;
  readonly taskTreeReceiptCount: number;
  readonly lastWorkflowReceipt?: ReturnType<NonNullable<CreateSocietyStatusToolOptions["getLastWorkflowReceipt"]>>;
  readonly flags: SocietyStatusFlags;
}

export function societyStatusReceipt(input: SocietyStatusReceiptInput): SocietyStatusToolResult {
  const names = new Set(input.tools.map((tool) => tool.name));
  const subagents = subagentStatus(input.subagents);
  const taskTree = omegaTaskTreeCoreInventory(names);
  const distribution = omegaTaskDistributionInventory(names);
  const taskDistribution = taskDistributionStatus(names, input.taskTreeReceiptCount, taskTree, distribution);
  const fixedSocietyAvailable = distribution.society.fixedAvailable;
  const elasticSocietyAvailable = distribution.society.elasticAvailable;
  return {
    ok: true,
    protocol: CHAT_SOCIETY_STATUS_TOOL_PROTOCOL,
    capability: "society/task-distribution status",
    projectId: input.projectId,
    sessionId: input.sessionId,
    workspaceRoot: input.workspaceRoot,
    model: {
      id: input.model,
      providerId: input.providerId,
    },
    routing: {
      mode: input.routing.mode ?? "unknown",
      societyModeOn: input.routing.societyModeOn ?? "unknown",
      societyAutoMode: input.routing.societyAutoMode ?? "unknown",
      societyElasticMode: input.routing.societyElasticMode ?? "unknown",
      preferredOrganismTaskTreeRoute: input.routing.preferredOrganismTaskTreeRoute ?? "unknown",
      overrides: [...CHAT_WORKFLOW_ROUTE_DISCOVERY_ORDER],
      recommended: "elastic",
      recommendedCommand: CHAT_WORKFLOW_MODE_CONTROL_COMMAND,
      guidance: "Use elastic as the recommended adaptive team route for complex work; use organism/run_task_tree for full task-tree distribution, direct for tiny turns, and society only for explicit fixed delegated teams.",
    },
    subagents,
    societies: {
      fixed: {
        available: fixedSocietyAvailable,
        tools: presentToolNames(names, OMEGA_FIXED_SOCIETY_TOOLS),
        memberToolAccess: input.flags.fixedSocietyMemberTools ?? fixedSocietyAvailable,
      },
      elastic: {
        available: elasticSocietyAvailable,
        tools: presentToolNames(names, OMEGA_ELASTIC_SOCIETY_TOOLS),
        memberToolAccess: input.flags.elasticMemberTools ?? elasticSocietyAvailable,
      },
      liveTree: {
        taskTreeSociety: input.flags.taskTreeLiveSocietyTree ?? fixedSocietyAvailable,
      },
    },
    taskDistribution,
    background: backgroundStatus(input.backgroundTasks),
    ...(input.societyLanes === undefined ? {} : { lanes: societyLaneStatus(input.societyLanes) }),
    brain: input.brain === undefined
      ? {
          available: false,
          shared: false,
          recall: false,
          contribute: false,
        }
      : {
          available: true,
          shared: input.brain.shared,
          dir: input.brain.dir,
          recall: true,
          contribute: true,
    },
    latestWorkflow: latestWorkflowStatus(input.lastWorkflowReceipt),
    nextActions: [
      ...societyStatusNextActions({
        names,
        taskTree,
        distribution,
        ...(input.lastWorkflowReceipt !== undefined ? { receipt: input.lastWorkflowReceipt } : {}),
      }),
    ],
    commands: {
      status: [...CHAT_TEAM_COMMAND_REFERENCE.statusCommands],
      foreground: [...CHAT_TEAM_COMMAND_REFERENCE.foregroundCommands],
      background: [...CHAT_TEAM_COMMAND_REFERENCE.backgroundCommands],
      routing: [CHAT_WORKFLOW_MODE_CONTROL_COMMAND, "/route last --json"],
      taskTree: ["run_task_tree", "run_task_tree_direct", "drive_task_tree", "advance_task_tree", "inspect_task_tree", "task_tree_receipts"],
    },
    safety: {
      readOnly: true,
      launchesAgents: false,
      startsBackgroundTasks: false,
      startsSociety: false,
      startsModelTurn: false,
      readsBrain: false,
      writesBrain: false,
      mutatesRoute: false,
      mutatesTasks: false,
    },
  } satisfies SocietyStatusToolResult;
}

function subagentStatus(subagents: readonly SocietyStatusSubagentDescriptor[]): JsonObject {
  return {
    total: subagents.length,
    readOnly: subagents.filter((agent) => agent.scope === "read-only").length,
    allTools: subagents.filter((agent) => agent.scope === "all").length,
    roster: subagents.map((agent) => ({
      id: agent.id,
      name: agent.name,
      scope: agent.scope,
    })),
  };
}

function taskDistributionStatus(
  names: ReadonlySet<string>,
  taskTreeReceiptCount: number,
  taskTree: OmegaTaskTreeCoreInventory,
  distribution: OmegaTaskDistributionInventory,
): JsonObject {
  const tools = {
    run: taskTree.organismEntrypoints.includes("run_task_tree"),
    dispatch: taskTree.organismEntrypoints.includes("dispatch_task_tree"),
    drive: taskTree.coreTools.includes("drive_task_tree"),
    advance: taskTree.organismEntrypoints.includes("advance_task_tree"),
    continue: names.has("continue_task_tree"),
    inspect: taskTree.coreTools.includes("inspect_task_tree"),
    receipts: names.has("task_tree_receipts"),
    direct: distribution.direct.tools.includes("run_task_tree_direct"),
    background: distribution.background.tools.includes("start_background_task"),
    backgroundInspection: distribution.background.tools.includes("inspect_background_tasks"),
    mergeReview: distribution.background.tools.includes("request_background_merge"),
    schedule: names.has("schedule_task"),
  };
  return {
    available: tools.run || (tools.dispatch && tools.drive),
    oneCallRun: tools.run,
    durableReceipts: tools.receipts,
    receiptCount: taskTreeReceiptCount,
    lanes: {
      background: distribution.background.available,
      society: distribution.society.available,
      direct: distribution.direct.available,
    },
    threeLaneBreakdown: distribution.threeLaneToolsReady,
    tools,
  };
}

function backgroundStatus(tasks: readonly SocietyStatusBackgroundTask[]): JsonObject {
  const counts: Record<string, number> = {};
  for (const task of tasks) {
    const status = task.status ?? "unknown";
    counts[status] = (counts[status] ?? 0) + 1;
  }
  return {
    total: tasks.length,
    counts,
    sample: tasks.slice(0, 8).map((task) => ({
      ...(task.id !== undefined ? { id: task.id } : {}),
      ...(task.task !== undefined ? { task: task.task } : {}),
      ...(task.target !== undefined ? { target: task.target } : {}),
      ...(task.memoryMode !== undefined ? { memoryMode: task.memoryMode } : {}),
      status: task.status ?? "unknown",
    })),
  };
}

/**
 * Local society lanes: counts plus the parent-child rows. Deliberately carries no resume command —
 * unlike a background task, a society member is only meaningful inside its parent run, so a `stale`
 * lane here reports what happened and offers nothing to resume.
 */
function societyLaneStatus(tree: SocietyLaneTree): JsonObject {
  const summary = tree.summary();
  return {
    total: summary.total,
    running: summary.running,
    succeeded: summary.succeeded,
    failed: summary.failed,
    canceled: summary.canceled,
    stale: summary.stale,
    nodes: summary.nodes,
    members: summary.members,
    degraded: summary.degraded,
    resumable: false,
    rows: tree.rows().slice(0, 12).map(({ lane, indent }) => ({
      kind: lane.kind,
      indent,
      status: lane.status,
      goal: lane.goal.slice(0, 120),
      ...(lane.assignee !== undefined ? { assignee: lane.assignee } : {}),
      ...(lane.parentKey !== undefined ? { parent: lane.parentKey } : {}),
    })),
  };
}

function latestWorkflowStatus(receipt: SocietyStatusReceiptInput["lastWorkflowReceipt"]): JsonObject {
  if (receipt === undefined) {
    return latestWorkflowStatusBase(receipt);
  }
  const taskTree = receipt.execution.taskTree;
  const society = receipt.execution.society;
  const memberTools = receipt.execution.memberTools ?? [];
  return {
    ...latestWorkflowStatusBase(receipt),
    societyExecution: {
      workflowSignals: workflowReceiptSignals(
        receipt,
        /society|elastic|delegate|direct|background|lane|member|tool|fork|join|run_task_tree_(elastic|society|direct)/iu,
      ),
      societyEngaged: society?.engaged === true,
      ...(society?.route !== undefined ? { societyRoute: society.route } : {}),
      taskTreeSocietyStepCount: taskTree.societyStepCount ?? 0,
      taskTreeElasticStepCount: taskTree.elasticStepCount ?? 0,
      taskTreeDirectStepCount: taskTree.directStepCount ?? 0,
      ...(taskTree.parallelTeamRoutes !== undefined ? {
        parallelTeamRoutes: workflowTaskTreeParallelTeamRoutesJson(taskTree.parallelTeamRoutes),
        parallelTeamRouteCount: taskTree.parallelTeamRoutes.length,
      } : {}),
      ...(taskTree.parallelTeamExecutions !== undefined ? {
        parallelTeamExecutions: workflowTaskTreeParallelTeamExecutionsJson(taskTree.parallelTeamExecutions),
        parallelTeamExecutionCount: taskTree.parallelTeamExecutions.length,
      } : {}),
      memberTools: {
        total: memberTools.length,
        elastic: memberTools.filter((item) => item.family === "elastic").length,
        society: memberTools.filter((item) => item.family === "society").length,
        failed: memberTools.filter((item) => !item.ok).length,
      },
      contentIncluded: false,
    },
  };
}
