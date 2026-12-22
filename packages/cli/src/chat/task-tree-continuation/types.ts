import type { JsonObject, JsonValue } from "@omega/core";
import type { ChatBackgroundTask } from "../background-tasks.js";
import type {
  BackgroundTaskToolStartResult,
  BackgroundTaskToolStartSpec,
} from "../background-task-tool.js";
import type { ChatTaskPlanNode } from "../task-tree-tool.js";
import type {
  BackgroundLane,
  DispatchLimits,
  TaskTreeDispatchPlanningContext,
} from "../task-tree-dispatch-tool.js";
import type { TaskTreeReceiptSelector } from "../task-tree-receipts-tool.js";

export const OMEGA_CHAT_TASK_CONTINUATION_PROTOCOL = "omega-chat-task-continuation/v0" as const;

export interface TaskTreeContinuationToolInput extends JsonObject {
  readonly dispatch?: JsonValue;
  readonly receiptId?: JsonValue;
  readonly latest?: JsonValue;
  readonly waitMs?: JsonValue;
  readonly maxLaunches?: JsonValue;
  readonly allowedAgents?: JsonValue;
}

export interface ParsedTaskTreeDispatchReceipt {
  readonly task: string;
  readonly rationale?: string;
  readonly planningContext?: TaskTreeDispatchPlanningContext;
  readonly nodes: readonly ChatTaskPlanNode[];
}

export interface TaskTreeContinuationRequest {
  readonly dispatch: ParsedTaskTreeDispatchReceipt;
  readonly waitMs: number;
  readonly limits: DispatchLimits;
  readonly selector?: TaskTreeContinuationSelector;
}

export interface TaskTreeContinuationSelector {
  readonly receiptId?: string;
  readonly latest?: boolean;
}

export type TaskTreeContinuationStarter = (
  spec: BackgroundTaskToolStartSpec,
) => Promise<BackgroundTaskToolStartResult> | BackgroundTaskToolStartResult;

export interface CreateTaskTreeContinuationToolOptions {
  readonly getTasks: () => readonly ChatBackgroundTask[] | undefined;
  readonly waitForRunningTasks?: (maxMs: number) => Promise<void>;
  readonly start: TaskTreeContinuationStarter;
  readonly resolveDispatch?: TaskTreeContinuationDispatchResolver;
  readonly defaultMaxLaunches?: number;
}

export type TaskTreeContinuationDispatchResolver = (
  selector: TaskTreeReceiptSelector,
) => JsonObject | undefined;

export interface ContinuationNodeTaskState {
  readonly nodeId: string;
  readonly taskId: string;
  readonly status: ChatBackgroundTask["status"];
  /** The lane's latest merge applied only part of its changes, so nodes after it wait. */
  readonly mergeInPart?: true;
}

export type ContinuationDeferredReason =
  | "waiting_on_dependencies"
  | "dependency_failed"
  | "not_background_lane"
  | "agent_not_allowed"
  | "background_start_deferred"
  | "launch_limit"
  /** The caller stopped (Esc / Ctrl-C / /stop) before this node's lane was launched. */
  | "interrupted";

export type ContinuationSkippedReason =
  | "already_running"
  | "already_done"
  | "already_failed"
  | "already_cancelled"
  | "already_stale";

export type ContinuationBackgroundLane = BackgroundLane;
