import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { formatChatBackgroundMergeReceiptNotice } from "./background-merge-receipt.js";
import { formatBackgroundArtifact } from "./background-tasks.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const LINES = (first: string, last: string): string => `${first}\nb\nc\nd\ne\nf\ng\n${last}\n`;

async function mergedLane(lane: (checkout: string) => void) {
  const workspace = gitWorkspace({
    "a.txt": LINES("a", "z"),
    "b.txt": "base\n",
    "old.txt": "old\n",
  });
  roots.push(workspace);
  const { runtime, store } = await laneRuntime(workspace, new LaneMergeProvider({ lane }));
  const task = await runLane(runtime);
  const checkout = task.worktree!.path;
  const merge = async (turn: number, files: Readonly<Record<string, string>>) => {
    const deltas = Object.entries(files).map(([file, after]) => {
      const target = path.join(workspace, file);
      return {
        path: file,
        before: existsSync(target) ? readFileSync(target, "utf8") : null,
        after,
      };
    });
    writeFiles(workspace, files);
    return runtime.recordMergeReceipt({
      taskId: task.id,
      artifactId: task.artifact!.id,
      turn,
      deltas,
    });
  };
  return { workspace, runtime, store, task, checkout, merge };
}

describe("a merge releases the lane's checkout only once all of its work is in the workspace", () => {
  it("keeps the checkout and names the files a partial merge left out, until they are merged too", async () => {
    const { runtime, store, task, checkout, merge, workspace } = await mergedLane((checkout) => {
      writeFiles(checkout, { "b.txt": "lane\n", "new/one.txt": "one\n" });
      rmSync(path.join(checkout, "old.txt"));
    });

    const first = await merge(1, { "b.txt": "lane\n" });
    expect(first?.mergeReceipts?.at(-1)).toMatchObject({
      status: "applied",
      pending: ["new/one.txt", "old.txt"],
    });
    expect(existsSync(path.join(checkout, "new", "one.txt"))).toBe(true);
    expect(formatChatBackgroundMergeReceiptNotice(first)).toContain(
      "2 files not merged yet (new/one.txt, old.txt)",
    );
    expect(formatBackgroundArtifact(task, false)).toContain(
      "2 files not merged yet (new/one.txt, old.txt)",
    );
    // The session keeps the list, so the next window shows it too.
    const reopened = await laneRuntime(workspace, new LaneMergeProvider({ lane: () => {} }), store);
    expect(reopened.runtime.tasks[0]?.artifact?.mergeReceipts?.at(-1)?.pending).toEqual([
      "new/one.txt",
      "old.txt",
    ]);

    rmSync(path.join(workspace, "old.txt"));
    const second = await merge(2, { "new/one.txt": "one\n" });
    expect(second?.mergeReceipts?.at(-1)).toMatchObject({ status: "applied" });
    expect(second?.mergeReceipts?.at(-1)?.pending).toBeUndefined();
    expect(existsSync(checkout)).toBe(false);
    expect(runtime.tasks[0]?.worktree).toBeUndefined();
  });

  it("an edit of a file the lane did not change is not a merge of the lane", async () => {
    const { checkout, merge } = await mergedLane((checkout) =>
      writeFiles(checkout, { "b.txt": "lane\n" }),
    );
    const artifact = await merge(1, { "notes.txt": "unrelated\n" });
    expect(artifact?.mergeReceipts?.at(-1)).toMatchObject({
      status: "no_changes",
      pending: ["b.txt"],
      edits: [{ path: "notes.txt" }],
    });
    expect(existsSync(checkout)).toBe(true);
  });

  it("counts a lane's change as merged when the file also holds other edits", async () => {
    const { checkout, merge } = await mergedLane((checkout) =>
      writeFiles(checkout, { "a.txt": LINES("lane", "z") }),
    );
    const artifact = await merge(1, { "a.txt": LINES("lane", "mine") });
    expect(artifact?.mergeReceipts?.at(-1)?.pending).toBeUndefined();
    expect(existsSync(checkout)).toBe(false);
  });

  it("takes the merge turn's own version of a file whose changes conflict", async () => {
    const { workspace, checkout, merge } = await mergedLane((checkout) =>
      writeFiles(checkout, { "b.txt": "lane\n" }),
    );
    writeFiles(workspace, { "b.txt": "mine\n" });
    expect((await merge(1, { "a.txt": LINES("a", "z") }))?.mergeReceipts?.at(-1)?.pending).toEqual([
      "b.txt",
    ]);
    const resolved = await merge(2, { "b.txt": "mine and lane\n" });
    expect(resolved?.mergeReceipts?.at(-1)).toMatchObject({ status: "applied" });
    expect(resolved?.mergeReceipts?.at(-1)?.pending).toBeUndefined();
    expect(existsSync(checkout)).toBe(false);
  });

  it("does not count a conflict that an earlier turn left out, or whose resolution was taken back", async () => {
    const { workspace, store, checkout, merge } = await mergedLane((checkout) =>
      writeFiles(checkout, { "a.txt": LINES("lane", "z"), "b.txt": "lane\n", "new.txt": "new\n" }),
    );
    writeFiles(workspace, { "b.txt": "mine\n" });
    // Turn 1 edits a.txt without the lane's change, which still fits in, and resolves b.txt.
    const first = await merge(1, { "a.txt": LINES("a", "other"), "b.txt": "mine and lane\n" });
    expect(first?.mergeReceipts?.at(-1)?.pending).toEqual(["a.txt", "new.txt"]);
    // The next window reads the same receipts back from the session.
    const reopened = await laneRuntime(workspace, new LaneMergeProvider({ lane: () => {} }), store);
    expect(reopened.runtime.tasks[0]?.artifact?.mergeReceipts).toEqual(first?.mergeReceipts);
    writeFiles(workspace, { "a.txt": LINES("mine", "other") });
    expect((await merge(2, {}))?.mergeReceipts?.at(-1)?.pending).toEqual(["a.txt", "new.txt"]);
    // A `/rewind` puts b.txt back.
    writeFiles(workspace, { "b.txt": "mine\n" });
    const last = await merge(3, { "a.txt": LINES("mine and lane", "other"), "new.txt": "new\n" });
    expect(last?.mergeReceipts?.at(-1)?.pending).toEqual(["b.txt"]);
    expect(existsSync(checkout)).toBe(true);
  });

  it("compares what the lane committed as well", async () => {
    const { checkout, merge } = await mergedLane((checkout) => {
      writeFiles(checkout, { "b.txt": "lane\n", "committed.txt": "in a commit\n" });
      git(checkout, "add", "committed.txt");
      git(checkout, "commit", "-qm", "lane commit");
    });
    const artifact = await merge(1, { "b.txt": "lane\n" });
    expect(artifact?.mergeReceipts?.at(-1)?.pending).toEqual(["committed.txt"]);
    expect(existsSync(checkout)).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "counts a file copied by a shell command, and a script that lost its executable bit",
    async () => {
      const { workspace, checkout, merge } = await mergedLane((checkout) => {
        writeFileSync(path.join(checkout, "logo.bin"), Uint8Array.from([0, 1, 2]));
        writeFiles(checkout, { "run.sh": "#!/bin/sh\n" });
        chmodSync(path.join(checkout, "run.sh"), 0o755);
      });
      writeFileSync(path.join(workspace, "logo.bin"), Uint8Array.from([0, 1, 2]));
      expect((await merge(1, { "run.sh": "#!/bin/sh\n" }))?.mergeReceipts?.at(-1)).toMatchObject({
        status: "applied",
        pending: ["run.sh"],
      });
      chmodSync(path.join(workspace, "run.sh"), 0o755);
      expect((await merge(2, {}))?.mergeReceipts?.at(-1)).toMatchObject({
        status: "applied",
        edits: [],
      });
      expect(existsSync(checkout)).toBe(false);
    },
  );
});
