import type {
  JsonObject,
  JsonValue,
  ModelProvider,
} from "@omega/core";
import type { ChatBackgroundTask } from "../background-tasks.js";
import type { ChatTaskPlanNode } from "../task-tree-tool.js";
import type { TaskTreeNodeArtifactRecorder } from "../task-tree-node-artifacts.js";
import type { TaskTreeSocietyRequest } from "../task-tree-society-tool.js";

export const OMEGA_CHAT_TASK_DIRECT_PROTOCOL = "omega-chat-task-direct/v0" as const;

export interface TaskTreeDirectToolInput extends JsonObject {
  readonly dispatch?: JsonValue;
  readonly nodeId?: JsonValue;
  readonly waitMs?: JsonValue;
}

export type TaskTreeDirectRequest = Pick<TaskTreeSocietyRequest, "dispatch" | "nodeId" | "waitMs">;

export interface TaskTreeDirectRunResult {
  readonly text: string;
  readonly usage?: JsonObject;
  readonly completion?: "complete" | "blocked" | "invalid";
  readonly reason?: string;
  readonly decision?: TaskTreeDirectDecision;
  readonly attemptedTools?: readonly string[];
  readonly diagnostics?: readonly JsonObject[];
}

export interface TaskTreeDirectDecision {
  readonly protocol: "omega-chat-direct-decision/v1";
  readonly status: "complete" | "blocked";
  readonly decision: string;
  readonly evidenceUsed: readonly { readonly nodeId: string; readonly summary: string }[];
  readonly remainingRisks: readonly string[];
  readonly nextActions: readonly string[];
}

export interface TaskTreeDirectRunnerInput {
  readonly task: string;
  readonly node: ChatTaskPlanNode;
}

export type TaskTreeDirectRunner = (input: TaskTreeDirectRunnerInput) => Promise<TaskTreeDirectRunResult> | TaskTreeDirectRunResult;

export interface CreateTaskTreeDirectToolOptions {
  readonly getTasks: () => readonly ChatBackgroundTask[] | undefined;
  readonly waitForRunningTasks?: (maxMs: number) => Promise<void>;
  readonly provider: ModelProvider;
  /** Optional per-node provider wrapper used to keep direct-node usage in separate cost rows. */
  readonly providerForNode?: (node: ChatTaskPlanNode) => ModelProvider;
  readonly recordArtifact?: TaskTreeNodeArtifactRecorder;
}
