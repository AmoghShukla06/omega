import type { ChatBackgroundTask } from "./background-tasks.js";

export type ChatBackgroundTaskSettlementStatus = "done" | "failed" | "cancelled";

export interface ChatBackgroundTaskSettlementEvent {
  readonly task: ChatBackgroundTask;
  readonly status: ChatBackgroundTaskSettlementStatus;
  readonly eventNames: readonly string[];
}

export type ChatBackgroundTaskSettlementHandler = (
  event: ChatBackgroundTaskSettlementEvent,
) => void;

export interface ChatBackgroundMergedEvent {
  readonly task: ChatBackgroundTask;
  readonly branch: string;
  readonly commit: string;
  readonly paths: readonly string[];
  readonly affectedTaskIds: readonly string[];
  readonly eventNames: readonly string[];
}

export type ChatBackgroundMergedHandler = (event: ChatBackgroundMergedEvent) => void;

export function backgroundMergeEventNames(task: ChatBackgroundTask): readonly string[] {
  return [`background:merged`, `background:${task.id}:merged`];
}

export function backgroundMergePathsOverlap(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

export function backgroundTaskSettlementEventNames(
  task: ChatBackgroundTask,
  status: ChatBackgroundTaskSettlementStatus,
): readonly string[] {
  const names = [
    `background:${status}`,
    `background:${task.id}:${status}`,
  ];
  if (task.origin?.source === "dispatch_task_tree") {
    names.push(
      `task-tree:background:${status}`,
      `task-tree:node:${task.origin.node.id}:${status}`,
    );
  }
  return names;
}
