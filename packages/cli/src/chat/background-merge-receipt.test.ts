import { describe, expect, it } from "vitest";
import { recordChatBackgroundMergeReceipts } from "./background-merge-receipt.js";
import type { ChatBackgroundArtifact, ChatBackgroundMergeEditDelta } from "./background-tasks.js";

describe("background merge receipts", () => {
  it("asks for one receipt per lane of /merge-task all, and prints a line for a lane that was kept", async () => {
    const recorded: Array<{ taskId: string; artifactId: string; batch: boolean | undefined }> = [];
    const runtime = {
      recordMergeReceipt: async (input: {
        taskId: string;
        artifactId: string;
        batch?: boolean;
        onKept?: () => void;
      }) => {
        recorded.push({
          taskId: input.taskId,
          artifactId: input.artifactId,
          batch: input.batch,
        });
        if (input.taskId === "bg-2") {
          input.onKept?.();
          return undefined;
        }
        return { id: input.artifactId } as unknown as ChatBackgroundArtifact;
      },
    };
    const deltas = [
      { path: "a.md" },
      { path: "b.md" },
    ] as unknown as ChatBackgroundMergeEditDelta[];

    const { artifacts, notices } = await recordChatBackgroundMergeReceipts({
      runtime: runtime as never,
      merge: {
        taskId: "all",
        artifactId: "background-merge-batch",
        merges: [
          { taskId: "bg-1", artifactId: "artifact-1" },
          { taskId: "bg-2", artifactId: "artifact-2" },
        ],
        editStackStart: 0,
      },
      turn: 3,
      deltas,
    });

    expect(artifacts).toHaveLength(1);
    expect(notices).toEqual([expect.stringContaining("kept bg-2")]);
    expect(recorded).toEqual([
      { taskId: "bg-1", artifactId: "artifact-1", batch: true },
      { taskId: "bg-2", artifactId: "artifact-2", batch: true },
    ]);
    expect(recorded.some((entry) => entry.taskId === "all")).toBe(false);
  });
});
