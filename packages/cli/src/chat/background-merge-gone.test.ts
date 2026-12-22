import { existsSync, rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  gitWorkspace,
  LaneMergeProvider,
  laneRuntime,
  runLane,
  writeFiles,
} from "./background-merge.test-helper.js";
import {
  appendBackgroundMergeReceipt,
  formatBackgroundArtifact,
  formatBackgroundTasks,
  type ChatBackgroundArtifact,
} from "./background-tasks.js";
import { removeBackgroundWorktree } from "./background-worktrees.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function laneWithoutCheckout(files: Readonly<Record<string, string | Uint8Array>>) {
  const workspace = gitWorkspace({ "a.txt": "base\n" });
  roots.push(workspace);
  const { runtime } = await laneRuntime(
    workspace,
    new LaneMergeProvider({ lane: (checkout) => writeFiles(checkout, files) }),
  );
  const task = await runLane(runtime);
  const worktree = task.worktree!;
  await removeBackgroundWorktree({ workspaceRoot: workspace, worktree });
  expect(existsSync(worktree.path)).toBe(false);
  const routed = runtime.prepareMergeTask(task.id);
  if (!("prompt" in routed)) throw new Error("not routed");
  return { workspace, runtime, task, worktree, routed };
}

describe("a task whose checkout is gone", () => {
  it("routes from the recorded diff and does not send the turn to a folder or branch that is gone", async () => {
    const { task, worktree, routed } = await laneWithoutCheckout({
      "a.txt": "lane\n",
      "new.txt": "new\n",
    });
    expect(routed.prompt).not.toContain(worktree.path);
    expect(routed.prompt).not.toContain(worktree.branch);
    expect(routed.prompt).toContain("checkout no longer exists");
    expect(routed.prompt).toContain("+lane");
    expect(routed.prompt).toContain("+new");
    expect(routed.prompt).not.toContain("incomplete");
    expect(routed.note).toContain("checkout is gone");
    const view = formatBackgroundArtifact(task, false);
    expect(view).toContain("worktree: released");
    expect(view).not.toContain(worktree.path);
    expect(view).toContain("/merge-task bg-1  (from the recorded diff");
  });

  it("says which content the recorded diff does not hold", async () => {
    const { routed } = await laneWithoutCheckout({
      "a.txt": "lane\n",
      "big.txt": "x\n".repeat(5_000),
      "logo.bin": Uint8Array.from([0, 1, 2]),
      "zz.txt": "last\n",
    });
    expect(routed.prompt).toContain("incomplete");
    expect(routed.prompt).toMatch(/do not recreate/i);
    expect(routed.note).toContain("incomplete");
  });

  it("offers no merge once everything is merged", async () => {
    const { workspace, runtime, task } = await laneWithoutCheckout({ "a.txt": "lane\n" });
    writeFiles(workspace, { "a.txt": "lane\n" });
    await runtime.recordMergeReceipt({
      taskId: task.id,
      artifactId: task.artifact!.id,
      turn: 1,
      deltas: [{ path: "a.txt", before: "base\n", after: "lane\n" }],
    });
    expect(formatBackgroundArtifact(task, false)).toContain("merged    : merge-bg-1-1");
    expect(formatBackgroundArtifact(task, false)).not.toContain("/merge-task");
    expect(formatBackgroundTasks([task], false)).not.toContain("/merge-task");
  });

  it("still offers the merge when the turn wrote none, or only some, of the task's files", async () => {
    const { workspace, runtime, task } = await laneWithoutCheckout({
      "a.txt": "lane\n",
      "new.txt": "new\n",
    });
    const merge = async (turn: number, file: string, content: string) => {
      writeFiles(workspace, { [file]: content });
      return (
        await runtime.recordMergeReceipt({
          taskId: task.id,
          artifactId: task.artifact!.id,
          turn,
          deltas: [{ path: file, before: null, after: content }],
        })
      )?.mergeReceipts?.at(-1);
    };
    expect(await merge(1, "notes.txt", "unrelated\n")).toMatchObject({
      status: "no_changes",
      pending: ["a.txt", "new.txt"],
    });
    expect(formatBackgroundArtifact(task, false)).toContain("/merge-task bg-1");
    expect(await merge(2, "a.txt", "lane\n")).toMatchObject({
      status: "applied",
      pending: ["new.txt"],
    });
    expect(formatBackgroundTasks([task], false)).toContain("/merge-task bg-1");
    expect((await merge(3, "new.txt", "new\n"))?.pending).toBeUndefined();
    expect(formatBackgroundArtifact(task, false)).toContain("merged    : merge-bg-1-3");
  });

  it("does not call a file merged whose recorded change was incomplete", async () => {
    const { workspace, runtime, task } = await laneWithoutCheckout({
      "a.txt": "lane\n",
      "big.txt": "x\n".repeat(5_000),
    });
    writeFiles(workspace, { "a.txt": "lane\n", "big.txt": "x\n" });
    const deltas = ["a.txt", "big.txt"].map((file) => ({
      path: file,
      before: null,
      after: "written\n",
    }));
    const receipt = (
      await runtime.recordMergeReceipt({
        taskId: task.id,
        artifactId: task.artifact!.id,
        turn: 1,
        deltas,
      })
    )?.mergeReceipts?.at(-1);
    expect(receipt).toMatchObject({ status: "applied", pending: ["big.txt"] });
    expect(formatBackgroundArtifact(task, false)).not.toContain("nothing is left to merge");
  });

  it("gives every merge receipt its own id when a resumed chat counts turns from the start again", () => {
    const artifact: ChatBackgroundArtifact = {
      id: "artifact-bg-1",
      taskId: "bg-1",
      agent: "coder",
      scope: "all",
      task: "t",
      result: "r",
      createdAt: "x",
      carriedTurns: 0,
    };
    const twice = appendBackgroundMergeReceipt(
      appendBackgroundMergeReceipt(appendBackgroundMergeReceipt(artifact, 1, []), 1, []),
      1,
      [],
    );
    expect(twice.mergeReceipts?.map((receipt) => receipt.id)).toEqual([
      "merge-bg-1-1",
      "merge-bg-1-1-2",
      "merge-bg-1-1-3",
    ]);
  });
});
