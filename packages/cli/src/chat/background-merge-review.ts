import { ownField } from "../own-fields.js";
import { backgroundArrayField, backgroundObjectField } from "./background-own-fields.js";
import type {
  ChatBackgroundMergeReceipt,
  ChatBackgroundTask,
} from "./background-tasks.js";

/**
 * Whether the lane's latest merge applied only part of its changes. Such a lane is not merged: it stays in merge
 * review, and no node that depends on it starts.
 */
export function backgroundMergeInPart(task: ChatBackgroundTask): boolean {
  const receipt = backgroundArrayField(backgroundObjectField(task, "artifact"), "mergeReceipts")?.at(-1);
  return receipt !== null && typeof receipt === "object" && ownField(receipt as { status?: unknown }, "status") === "applied_in_part";
}

export interface ChatBackgroundTaskMergeReview {
  readonly mergeRequired: true;
  readonly mergeReviewed: boolean;
  readonly mergeReceiptId?: string;
  readonly mergeReceiptStatus?: ChatBackgroundMergeReceipt["status"];
}

export function backgroundTaskMergeReview(task: ChatBackgroundTask): ChatBackgroundTaskMergeReview | undefined {
  if (task.status !== "done") {
    return undefined;
  }
  const worktree = task.artifact?.worktree ?? task.worktree;
  if (worktree === undefined) {
    // Fail-closed settlement gate (ST8gm/ST8lm follow-on): a lane that wanted file writes but was
    // ENVIRONMENTALLY blocked from an isolated worktree (e.g. `not_git_workspace`) only produced a
    // proposal — nothing landed on disk. It must not settle as plain "done"; it needs merge review.
    // By-design read-only lanes (no recorded reason) are unchanged.
    const reason = backgroundTaskWorktreeUnavailableReason(task);
    if (reason === undefined) {
      return undefined;
    }
    return mergeReviewFromReceipt(task);
  }
  if (task.target !== "coder" && !backgroundMergeInPart(task)) {
    return undefined;
  }
  return mergeReviewFromReceipt(task);
}

/** The recorded ENVIRONMENTAL worktree-unavailable reason for a lane, if any. */
export function backgroundTaskWorktreeUnavailableReason(task: ChatBackgroundTask): string | undefined {
  const reason = task.artifact?.worktreeUnavailableReason ?? task.worktreeUnavailableReason;
  return reason === undefined || reason === "read_only_agent" ? undefined : reason;
}

function mergeReviewFromReceipt(task: ChatBackgroundTask): ChatBackgroundTaskMergeReview {
  const receipt = task.artifact?.mergeReceipts?.at(-1);
  return {
    mergeRequired: true,
    mergeReviewed: receipt !== undefined && receipt.status !== "applied_in_part",
    ...(receipt !== undefined
      ? {
          mergeReceiptId: receipt.id,
          mergeReceiptStatus: receipt.status,
        }
      : {}),
  };
}
