import { copyFileSync, existsSync, rmSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  git,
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
import { exportBackgroundWorktreePatch, removeBackgroundWorktree } from "./background-worktrees.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function laneWithoutCheckout(
  files: Readonly<Record<string, string | Uint8Array>>,
  base: Readonly<Record<string, string>> = {},
  gitConfig: Readonly<Record<string, string>> = {},
) {
  const workspace = gitWorkspace({ "a.txt": "base\n", ...base });
  roots.push(workspace);
  for (const [key, value] of Object.entries(gitConfig)) git(workspace, "config", key, value);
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

  it("names the saved recovery patch for the missing content, and only one this workspace holds", async () => {
    const workspace = gitWorkspace({ "a.txt": "base\n" });
    roots.push(workspace);
    const { runtime } = await laneRuntime(
      workspace,
      new LaneMergeProvider({
        lane: (checkout) =>
          writeFiles(checkout, { "a.txt": "lane\n", "big.txt": "x\n".repeat(5_000) }),
      }),
    );
    const task = await runLane(runtime);
    const worktree = task.worktree!;
    const patch = (await exportBackgroundWorktreePatch({
      workspaceRoot: workspace,
      taskId: task.id,
      worktree,
    }))!;
    await removeBackgroundWorktree({ workspaceRoot: workspace, worktree });
    const route = () => {
      const routed = runtime.prepareMergeTask(task.id);
      if (!("prompt" in routed)) throw new Error("not routed");
      return routed;
    };
    // The sweep after the lane settled may have saved one too.
    delete task.recoveryPatch;
    expect(route().prompt).toContain("all that is left");

    task.recoveryPatch = patch;
    expect(route().note).toContain(`The whole change is saved as a patch: ${patch.path}`);
    expect(route().prompt).toContain(patch.path);
    expect(route().prompt).not.toContain("all that is left");

    const elsewhere = path.join(workspace, path.basename(patch.path));
    copyFileSync(patch.path, elsewhere);
    task.recoveryPatch = { ...patch, path: elsewhere };
    expect(route().note).not.toContain("saved as a patch");
    expect(route().prompt).not.toContain(elsewhere);
  });

  it.each([
    ["new", {}],
    ["changed", { ".env": "base\n" }],
  ])(
    "says that a %s file under a protected path is only named, and never counts it as merged",
    async (_name, base) => {
      const { workspace, runtime, task, routed } = await laneWithoutCheckout(
        { ".env": "kept back\n", ".env.example": "for everyone\n" },
        base,
      );
      expect(routed.prompt).toContain("+for everyone");
      expect(routed.prompt).not.toContain("kept back");
      expect(routed.prompt).toContain("incomplete (some files are only named)");
      expect(routed.note).toContain("incomplete: some files are only named");
      const written = { ".env": "guessed\n", ".env.example": "for everyone\n" };
      writeFiles(workspace, written);
      const artifact = await runtime.recordMergeReceipt({
        taskId: task.id,
        artifactId: task.artifact!.id,
        turn: 1,
        deltas: Object.entries(written).map(([file, after]) => ({
          path: file,
          before: null,
          after,
        })),
      });
      expect(artifact?.mergeReceipts?.at(-1)).toMatchObject({
        status: "applied",
        pending: [".env"],
      });
    },
  );

  it("reads the recorded diff for any file name and whatever diff prefix git is set to", async () => {
    const files = { "a.txt": "lane\n", "über b/a.txt": "one\n", "two words.txt": "two\n" };
    const { workspace, runtime, task, routed } = await laneWithoutCheckout(
      files,
      {},
      { "diff.mnemonicPrefix": "true" },
    );
    expect(routed.prompt).not.toContain("incomplete");
    writeFiles(workspace, files);
    const artifact = await runtime.recordMergeReceipt({
      taskId: task.id,
      artifactId: task.artifact!.id,
      turn: 1,
      deltas: Object.entries(files).map(([file, after]) => ({ path: file, before: null, after })),
    });
    expect(artifact?.mergeReceipts?.at(-1)?.pending).toBeUndefined();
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
