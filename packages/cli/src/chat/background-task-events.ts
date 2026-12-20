import type { ChatBackgroundTask } from "./background-tasks.js";
import type { ChatBackgroundSessionRef } from "./session-controls.js";

export type ChatBackgroundTaskSettlementStatus = "done" | "failed" | "cancelled";

export interface ChatBackgroundTaskSettlementEvent {
  readonly task: ChatBackgroundTask;
  readonly status: ChatBackgroundTaskSettlementStatus;
  readonly eventNames: readonly string[];
}

export type ChatBackgroundTaskSettlementHandler = (
  event: ChatBackgroundTaskSettlementEvent,
) => void;

export function backgroundTaskSessionNotice(
  task: Pick<ChatBackgroundTask, "id" | "session">,
  live?: ChatBackgroundSessionRef
): string | undefined {
  const session = task.session;
  if (session === undefined || live === undefined || session.recordId === live.recordId) {
    return undefined;
  }
  return `lane ${task.id} finished in chat ${session.sessionId}`;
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
