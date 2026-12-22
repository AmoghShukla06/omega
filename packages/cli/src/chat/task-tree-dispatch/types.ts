import type { JsonObject, JsonValue, ModelProvider, ToolDefinition } from "@omega/core";
import type {
  BackgroundTaskToolStartResult,
  BackgroundTaskToolStartSpec,
} from "../background-task-tool.js";
import type { ChatTaskPlanLane } from "../task-tree-tool.js";
import type {
  OrganismEntryWorkstreamContract,
  TaskTreePlanningIntent,
} from "../task-tree-planning-intent.js";
import type { TaskTreeClaimCoordinator } from "../task-tree-claims.js";

export const OMEGA_CHAT_TASK_DISPATCH_PROTOCOL = "omega-chat-task-dispatch/v0" as const;

export interface TaskTreeDispatchToolInput extends JsonObject {
  readonly task?: JsonValue;
  readonly environmentSnapshot?: JsonValue;
  readonly complexitySignals?: JsonValue;
  readonly maxLaunches?: JsonValue;
  readonly allowedAgents?: JsonValue;
  /** Optional path/resource claims supplied by the caller for coder lanes. */
  readonly claims?: JsonValue;
}

export type TaskTreeDispatchStarter = (
  spec: BackgroundTaskToolStartSpec,
) => Promise<BackgroundTaskToolStartResult> | BackgroundTaskToolStartResult;

export interface CreateTaskTreeDispatchToolOptions {
  readonly provider: ModelProvider;
  readonly start: TaskTreeDispatchStarter;
  readonly defaultMaxLaunches?: number;
  readonly getTools?: () => readonly ToolDefinition[];
  readonly claims?: TaskTreeClaimCoordinator;
}

export type BackgroundLane = Extract<ChatTaskPlanLane, "researcher" | "coder">;

export interface DispatchLimits {
  readonly maxLaunches: number;
  readonly allowedAgents: ReadonlySet<BackgroundLane>;
}

export interface TaskTreeDispatchPlanningContext {
  readonly planningIntent?: TaskTreePlanningIntent;
  readonly complexitySignals?: readonly string[];
  readonly environmentSnapshot?: string;
  readonly workstreamContract?: OrganismEntryWorkstreamContract;
}
