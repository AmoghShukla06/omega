import type { ChatBackgroundRuntime } from "./background-runtime.js";
import { formatMergePending, type ChatBackgroundArtifact, type ChatBackgroundMergeEditDelta } from "./background-tasks.js";

export interface ChatPendingBackgroundMerge {
  readonly taskId: string;
  readonly artifactId: string;
  readonly editStackStart: number;
  /** The lane's checkout, which file tools can read until the merge turn ends. */
  readonly readRoot?: string;
}

export interface ChatBackgroundMergeReceiptRecordInput {
  readonly runtime: Pick<ChatBackgroundRuntime, "recordMergeReceipt"> | undefined;
  readonly merge: ChatPendingBackgroundMerge | undefined;
  readonly turn: number;
  readonly deltas: readonly ChatBackgroundMergeEditDelta[];
}

export async function recordChatBackgroundMergeReceipt(
  input: ChatBackgroundMergeReceiptRecordInput
): Promise<ChatBackgroundArtifact | undefined> {
  if (input.runtime === undefined || input.merge === undefined) {
    return undefined;
  }
  return input.runtime.recordMergeReceipt({
    taskId: input.merge.taskId,
    artifactId: input.merge.artifactId,
    turn: input.turn,
    deltas: input.deltas
  });
}

export function formatChatBackgroundMergeReceiptNotice(
  artifact: ChatBackgroundArtifact | undefined
): string | undefined {
  const latestReceipt = artifact?.mergeReceipts?.at(-1);
  if (latestReceipt === undefined) {
    return undefined;
  }
  const editCount = latestReceipt.edits.length;
  const pending = formatMergePending(latestReceipt);
  const kept = pending.length > 0 ? `; the task's checkout is kept, run /merge-task ${latestReceipt.taskId} for them` : "";
  return `merge receipt: ${latestReceipt.id} · ${latestReceipt.status} · ${editCount} file edit${editCount === 1 ? "" : "s"}${pending}${kept}`;
}
