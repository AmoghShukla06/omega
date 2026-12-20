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

const SETTLEMENT_SUMMARY_MAX_LENGTH = 600;

/** Build the short parent-turn input used when a lane settles without an explicit schedule. */
export function backgroundTaskSettlementPrompt(
  task: ChatBackgroundTask,
  status: ChatBackgroundTaskSettlementStatus,
): string {
  const rawSummary = status === "done"
    ? task.result ?? "(lane returned no result)"
    : task.error ?? task.result ?? `(${status})`;
  const summary = rawSummary.replace(/\s+/gu, " ").trim().slice(0, SETTLEMENT_SUMMARY_MAX_LENGTH);
  return [
    "A background lane just settled. Review its result and continue the user's work if useful.",
    `Lane: ${task.id}`,
    `Status: ${status}`,
    `Result summary: ${summary || "(empty)"}`,
  ].join("\n");
}
