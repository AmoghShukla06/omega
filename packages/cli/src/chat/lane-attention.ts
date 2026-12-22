/**
 * The single attention decision shared by `/tasks`, the background tray and terminal chrome.
 * This module is deliberately pure: callers provide the facts they already own, and no renderer
 * guesses whether a lane needs the operator.
 */

export type LaneAttentionState =
  "needs-you" | "ready-to-review" | "waiting-on-agents" | "working" | "failed" | "landed";

export interface LaneAttentionTask {
  readonly status: "running" | "done" | "failed" | "stale" | "cancelled";
  /** The lane approval origin, when an unattended lane is waiting for the operator. */
  readonly approvalOrigin?: string;
  /** A lane question or other explicit request for operator input. */
  readonly needsYou?: boolean;
  readonly mergeRequired?: boolean;
  readonly mergeReviewed?: boolean;
  readonly waitingOnAgents?: boolean;
}

export interface LaneAttention {
  readonly state: LaneAttentionState;
  readonly needsYou: boolean;
  readonly readyToReview: boolean;
  /** Lower values sort first in `/tasks`. */
  readonly priority: number;
}

export interface LaneAttentionSummary {
  readonly needsYou: number;
  readonly readyToReview: number;
  readonly working: number;
  readonly waitingOnAgents: number;
  readonly failed: number;
  readonly landed: number;
}

const PRIORITY: Readonly<Record<LaneAttentionState, number>> = {
  "needs-you": 0,
  "ready-to-review": 1,
  failed: 2,
  "waiting-on-agents": 3,
  working: 4,
  landed: 5,
};

export const EMPTY_LANE_ATTENTION_SUMMARY: LaneAttentionSummary = {
  needsYou: 0,
  readyToReview: 0,
  working: 0,
  waitingOnAgents: 0,
  failed: 0,
  landed: 0,
};

/** Derive the one honest state for a lane from runtime facts. */
export function laneAttention(task: LaneAttentionTask): LaneAttention {
  const state: LaneAttentionState =
    task.approvalOrigin !== undefined || task.needsYou === true
      ? "needs-you"
      : task.status === "done" && task.mergeRequired === true && task.mergeReviewed !== true
        ? "ready-to-review"
        : task.status === "failed" || task.status === "stale" || task.status === "cancelled"
          ? "failed"
          : task.waitingOnAgents === true
            ? "waiting-on-agents"
            : task.status === "running"
              ? "working"
              : "landed";
  return {
    state,
    needsYou: state === "needs-you",
    readyToReview: state === "ready-to-review",
    priority: PRIORITY[state],
  };
}

export function summarizeLaneAttention(attentions: readonly LaneAttention[]): LaneAttentionSummary {
  const summary = { ...EMPTY_LANE_ATTENTION_SUMMARY };
  for (const attention of attentions) {
    switch (attention.state) {
      case "needs-you":
        summary.needsYou += 1;
        break;
      case "ready-to-review":
        summary.readyToReview += 1;
        break;
      case "working":
        summary.working += 1;
        break;
      case "waiting-on-agents":
        summary.waitingOnAgents += 1;
        break;
      case "failed":
        summary.failed += 1;
        break;
      case "landed":
        summary.landed += 1;
        break;
    }
  }
  return summary;
}

export function formatLaneAttentionSummary(summary: LaneAttentionSummary): string | undefined {
  const rows = [
    summary.needsYou > 0 ? `${summary.needsYou} needs you` : undefined,
    summary.readyToReview > 0 ? `${summary.readyToReview} ready to review` : undefined,
  ].filter((row): row is string => row !== undefined);
  return rows.length > 0 ? rows.join(" · ") : undefined;
}
