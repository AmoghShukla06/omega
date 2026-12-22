import type { ChatBackgroundRuntime } from "./background-runtime.js";
import {
  formatMergeLeftover,
  formatMergeStatus,
  type ChatBackgroundArtifact,
  type ChatBackgroundMergeEditDelta
} from "./background-tasks.js";

export interface ChatPendingBackgroundMerge {
  readonly taskId: string;
  readonly artifactId: string;
  readonly merges?: readonly {
    readonly taskId: string;
    readonly artifactId: string;
  }[];
  readonly editStackStart: number;
}

export interface ChatBackgroundMergeReceiptRecordInput {
  readonly runtime: Pick<ChatBackgroundRuntime, "recordMergeReceipt"> | undefined;
  readonly merge: ChatPendingBackgroundMerge | undefined;
  readonly turn: number;
  readonly deltas: readonly ChatBackgroundMergeEditDelta[];
}

export interface ChatBackgroundMergeReceipts {
  readonly artifacts: readonly ChatBackgroundArtifact[];
  /** One line per receipt and per kept lane, for the chat to print. */
  readonly notices: readonly string[];
}

export async function recordChatBackgroundMergeReceipts(
  input: ChatBackgroundMergeReceiptRecordInput
): Promise<ChatBackgroundMergeReceipts> {
  if (input.runtime === undefined || input.merge === undefined) {
    return { artifacts: [], notices: [] };
  }
  const artifacts: ChatBackgroundArtifact[] = [];
  const notices: string[] = [];
  for (const entry of input.merge.merges ?? [input.merge]) {
    const kept: string[] = [];
    const artifact = await input.runtime.recordMergeReceipt({
      taskId: entry.taskId,
      artifactId: entry.artifactId,
      turn: input.turn,
      deltas: input.deltas,
      ...(input.merge.merges !== undefined ? { batch: true } : {}),
      onKept: () => {
        kept.push(`kept ${entry.taskId}: the workspace does not hold all of its changes, so its checkout and branch stay; review it with /merge-task ${entry.taskId}`);
      }
    });
    if (artifact !== undefined) artifacts.push(artifact);
    const notice = formatChatBackgroundMergeReceiptNotice(artifact);
    notices.push(...(notice !== undefined ? [notice] : []), ...kept);
  }
  return { artifacts, notices };
}

function formatChatBackgroundMergeReceiptNotice(
  artifact: ChatBackgroundArtifact | undefined
): string | undefined {
  const latestReceipt = artifact?.mergeReceipts?.at(-1);
  if (latestReceipt === undefined) {
    return undefined;
  }
  const editCount = latestReceipt.edits.length;
  return `merge receipt: ${latestReceipt.id} · ${formatMergeStatus(latestReceipt.status)} · ${editCount} file edit${editCount === 1 ? "" : "s"}${formatMergeLeftover(latestReceipt)}`;
}
