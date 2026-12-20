import type { JsonObject, JsonValue, ToolDefinition } from "@omega/core";
import type {
  ChatBackgroundMergeReceipt,
  ChatBackgroundTask,
  ChatBackgroundTaskStatus,
} from "../background-tasks.js";
import type { ChildStatus } from "../child-status.js";
import type {
  ChatTaskPlanLane,
  ChatTaskPlanRole,
} from "../task-tree-tool.js";
import type { ParsedTaskTreeDispatchReceipt } from "../task-tree-continuation-tool.js";
import type { TaskTreeReceiptSelector } from "../task-tree-receipts-tool.js";
import type { ChatWorkflowTaskTreeLaneMix } from "../workflow-lane-mix.js";
import type { ChatWorkflowTaskTreeOrganCoverage } from "../workflow-organ-coverage.js";
import type { ChatWorkflowOrganismPreflightAudit } from "../workflow-organism-preflight-audit.js";
import type { OrganismEntryWorkstreamContract } from "../task-tree-planning-intent.js";

export const OMEGA_CHAT_TASK_TREE_STATUS_PROTOCOL = "omega-chat-task-tree-status/v0" as const;

export type TaskTreeStatusNodeState =
  | ChatBackgroundTaskStatus
  | "ready"
  | "waiting"
  | "blocked"
  | "merge_pending";

export type TaskTreeStatusExecutionLane = "background" | "society" | "direct";

export interface TaskTreeStatusToolInput extends JsonObject {
  readonly dispatch?: JsonValue;
  readonly receiptId?: JsonValue;
  readonly latest?: JsonValue;
  readonly waitMs?: JsonValue;
}

export interface TaskTreeStatusRequest {
  readonly dispatch: ParsedTaskTreeDispatchReceipt;
  readonly waitMs: number;
  readonly selector?: TaskTreeStatusSelector;
}

export interface TaskTreeStatusSelector {
  readonly receiptId?: string;
  readonly latest?: boolean;
}

export interface TaskTreeStatusNode {
  readonly id: string;
  readonly title: string;
  readonly objective: string;
  readonly role: ChatTaskPlanRole;
  readonly lane: ChatTaskPlanLane;
  readonly executionLane: TaskTreeStatusExecutionLane;
  readonly dependsOn: readonly string[];
  readonly state: TaskTreeStatusNodeState;
  /** Shared child lifecycle state; `state` remains the task-tree execution state for compatibility. */
  readonly childStatus?: ChildStatus;
  readonly reason?: string;
  readonly taskId?: string;
  /** Native settled ordinary-lane failure can request the governed original-receipt retry. */
  readonly backgroundRetryEligible?: boolean;
  readonly artifactId?: string;
  readonly agent?: string;
  readonly inspectCommand?: string;
  readonly mergeCommand?: string;
  readonly mergeRequired?: boolean;
  readonly mergeReviewed?: boolean;
  readonly mergeReceiptId?: string;
  readonly mergeReceiptStatus?: ChatBackgroundMergeReceipt["status"];
  readonly summary?: string;
  /** True when the node's lane ran without an isolated worktree and could only propose changes. */
  readonly artifactOnly?: boolean;
  /** Environmental reason the node's lane had no worktree (e.g. `not_git_workspace`). */
  readonly worktreeUnavailableReason?: string;
}

export interface TaskTreeStatusSocietyParallelTeamRoute {
  readonly nodeId: string;
  readonly title: string;
  readonly parallelTeams: readonly string[];
}

export interface TaskTreeStatusCounts {
  readonly total: number;
  readonly done: number;
  readonly running: number;
  readonly failed: number;
  readonly stale: number;
  readonly cancelled: number;
  readonly ready: number;
  readonly waiting: number;
  readonly blocked: number;
  readonly mergePending: number;
  readonly remaining: number;
}

export interface TaskTreeStatus {
  readonly complete: boolean;
  readonly counts: TaskTreeStatusCounts;
  readonly laneMix?: ChatWorkflowTaskTreeLaneMix;
  readonly organCoverage?: ChatWorkflowTaskTreeOrganCoverage;
  readonly preflightAudit?: ChatWorkflowOrganismPreflightAudit;
  readonly workstreamContract?: OrganismEntryWorkstreamContract;
  readonly nodes: readonly TaskTreeStatusNode[];
  readonly readyBackgroundNodes: readonly TaskTreeStatusNode[];
  readonly readyDirectNodes: readonly TaskTreeStatusNode[];
  readonly readySocietyNodes: readonly TaskTreeStatusNode[];
  readonly readySocietyParallelTeamRoutes: readonly TaskTreeStatusSocietyParallelTeamRoute[];
  readonly runningNodes: readonly TaskTreeStatusNode[];
  readonly blockedNodes: readonly TaskTreeStatusNode[];
  readonly waitingNodes: readonly TaskTreeStatusNode[];
  readonly mergePendingNodes: readonly TaskTreeStatusNode[];
}

export type TaskTreeStatusDispatchResolver = (
  selector: TaskTreeReceiptSelector,
) => JsonObject | undefined;

export interface CreateTaskTreeStatusToolOptions {
  readonly getTasks: () => readonly ChatBackgroundTask[] | undefined;
  readonly getTools?: () => readonly ToolDefinition[];
  readonly waitForRunningTasks?: (maxMs: number) => Promise<void>;
  readonly resolveDispatch?: TaskTreeStatusDispatchResolver;
}
