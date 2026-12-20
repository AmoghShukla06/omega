import type { ChatBackgroundRuntime } from "./background-runtime.js";
import type {
  ChatBackgroundArtifact,
  ChatBackgroundMergeEditDelta
} from "./background-tasks.js";

export interface ChatPendingBackgroundMerge {
  readonly taskId: string;
  readonly artifactId: string;
  readonly merges?: readonly {
    readonly taskId: string;
    readonly artifactId: string;
    readonly paths: readonly string[];
  }[];
  readonly editStackStart: number;
}

export interface ChatBackgroundMergeReceiptRecordInput {
  readonly runtime: Pick<ChatBackgroundRuntime, "recordMergeReceipt"> | undefined;
  readonly merge: ChatPendingBackgroundMerge | undefined;
  readonly turn: number;
  readonly deltas: readonly ChatBackgroundMergeEditDelta[];
}

export async function recordChatBackgroundMergeReceipts(
  input: ChatBackgroundMergeReceiptRecordInput
): Promise<readonly ChatBackgroundArtifact[]> {
  if (input.runtime === undefined || input.merge === undefined) {
    return [];
  }
  const entries = input.merge.merges ?? [{
    taskId: input.merge.taskId,
    artifactId: input.merge.artifactId,
    paths: []
  }];
  const artifacts: ChatBackgroundArtifact[] = [];
  for (const entry of entries) {
    const deltas = entry.paths.length === 0
      ? input.deltas
      : input.deltas.filter((delta) => entry.paths.includes(delta.path));
    const artifact = await input.runtime.recordMergeReceipt({
      taskId: entry.taskId,
      artifactId: entry.artifactId,
      turn: input.turn,
      deltas
    });
    if (artifact !== undefined) artifacts.push(artifact);
  }
  return artifacts;
}

export async function recordChatBackgroundMergeReceipt(
  input: ChatBackgroundMergeReceiptRecordInput
): Promise<ChatBackgroundArtifact | undefined> {
  return (await recordChatBackgroundMergeReceipts(input))[0];
}

export function formatChatBackgroundMergeReceiptNotice(
  artifact: ChatBackgroundArtifact | undefined
): string | undefined {
  const latestReceipt = artifact?.mergeReceipts?.at(-1);
  if (latestReceipt === undefined) {
    return undefined;
  }
  const editCount = latestReceipt.edits.length;
  return `merge receipt: ${latestReceipt.id} · ${latestReceipt.status} · ${editCount} file edit${editCount === 1 ? "" : "s"}`;
}
