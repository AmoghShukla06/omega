import type { ChatBackgroundTask } from "./background-tasks.js";

export type ChatBackgroundTaskSettlementStatus = "done" | "waiting" | "failed" | "cancelled";

export interface ChatBackgroundTaskSettlementEvent {
  readonly task: ChatBackgroundTask;
  readonly status: ChatBackgroundTaskSettlementStatus;
  readonly eventNames: readonly string[];
}

export type ChatBackgroundTaskSettlementHandler = (
  event: ChatBackgroundTaskSettlementEvent,
) => void;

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
