import { describe, expect, it } from "vitest";
import { recordChatBackgroundMergeReceipts } from "./background-merge-receipt.js";
import type { ChatBackgroundArtifact, ChatBackgroundMergeEditDelta } from "./background-tasks.js";

describe("background merge receipts", () => {
  it("records one receipt per applied lane of /merge-task all, each with its own files", async () => {
    const recorded: Array<{ taskId: string; artifactId: string; paths: string[] }> = [];
    const runtime = {
      recordMergeReceipt: async (input: {
        taskId: string;
        artifactId: string;
        deltas: readonly ChatBackgroundMergeEditDelta[];
      }) => {
        recorded.push({
          taskId: input.taskId,
          artifactId: input.artifactId,
          paths: input.deltas.map((delta) => delta.path),
        });
        return { id: input.artifactId } as unknown as ChatBackgroundArtifact;
      },
    };
    const deltas = [
      { path: "a.md" },
      { path: "b.md" },
    ] as unknown as ChatBackgroundMergeEditDelta[];

    const artifacts = await recordChatBackgroundMergeReceipts({
      runtime: runtime as never,
      merge: {
        taskId: "all",
        artifactId: "background-merge-batch",
        merges: [
          { taskId: "bg-1", artifactId: "artifact-1", paths: ["a.md"] },
          { taskId: "bg-2", artifactId: "artifact-2", paths: ["b.md"] },
        ],
        editStackStart: 0,
      },
      turn: 3,
      deltas,
    });

    expect(artifacts).toHaveLength(2);
    expect(recorded).toEqual([
      { taskId: "bg-1", artifactId: "artifact-1", paths: ["a.md"] },
      { taskId: "bg-2", artifactId: "artifact-2", paths: ["b.md"] },
    ]);
    expect(recorded.some((entry) => entry.taskId === "all")).toBe(false);
  });
});
