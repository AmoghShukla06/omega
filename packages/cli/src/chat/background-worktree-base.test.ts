import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildMergeBackgroundArtifactPrompt, type ChatBackgroundTask } from "./background-tasks.js";
import {
  backgroundMergeWorkspaceNote,
  commitTaskTreeLaneBase,
  formatBackgroundMergeOutsideLines,
  previewBackgroundMergeBatch,
  taskTreeLaneAgentId,
  taskTreeLaneBaseFor,
  taskTreeNewFilesMissingReason,
  taskTreeWorkspacePath,
} from "./background-worktree-base.js";
import { prepareBackgroundWorktree, removeBackgroundWorktree, sweepStaleBackgroundWorktrees } from "./background-worktrees.js";
import { nodeBackgroundTask, originForTaskPlanNode } from "./task-tree-dispatch/receipts.js";
import type { ChatTaskPlanNode } from "./task-tree-tool.js";

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

const ROOT = "Write the note and check it";
const node = (id: string, dependsOn: readonly string[], role: ChatTaskPlanNode["role"] = "coder", lane: ChatTaskPlanNode["lane"] = "coder"): ChatTaskPlanNode => ({
  id, title: id, objective: id, role, lane, dependsOn, successCriteria: ["ok"], expectedEvidence: ["diff"],
});
const origin = (n: ChatTaskPlanNode) => originForTaskPlanNode(ROOT, n);

function doneLane(id: string, n: ChatTaskPlanNode, worktree?: ChatBackgroundTask["worktree"], extra: Partial<ChatBackgroundTask> = {}): ChatBackgroundTask {
  return {
    id, target: "coder", task: n.objective, status: "done", startedAt: "2026-10-24T00:00:00.000Z", carriedTurns: 0,
    promise: Promise.resolve(), origin: origin(n), ...(worktree !== undefined ? { worktree } : {}), ...extra,
  };
}

describe("F-TREE-08: a dependent task-tree lane starts from its dependencies' work, not from HEAD", () => {
  let repo: string;

  beforeEach(() => {
    repo = mkdtempSync(path.join(tmpdir(), "omega-lane-base-test-"));
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "t@t"]);
    git(repo, ["config", "user.name", "t"]);
    writeFileSync(path.join(repo, "a.txt"), "one\ntwo\nthree\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-qm", "init"]);
  });

  afterEach(async () => {
    await sweepStaleBackgroundWorktrees({ workspaceRoot: repo, maxAgeMs: -1 });
    rmSync(repo, { recursive: true, force: true });
  });

  async function laneCheckout(taskId: string) {
    const prepared = await prepareBackgroundWorktree({ workspaceRoot: repo, sessionId: "s-base", taskId });
    if (!prepared.ok) throw new Error(prepared.reason);
    return prepared.worktree;
  }

  it("the dependent checkout holds the dependency's uncommitted and untracked files; the dependency's checkout, index and branch are untouched", async () => {
    const draft = await laneCheckout("bg-1");
    writeFileSync(path.join(draft.path, "a.txt"), "one\nTWO\nthree\n");
    writeFileSync(path.join(draft.path, "NOTE.md"), "token\n");
    const statusBefore = git(draft.path, ["status", "--porcelain"]);
    const headBefore = git(draft.path, ["rev-parse", "HEAD"]);

    const base = taskTreeLaneBaseFor(origin(node("check", ["draft"], "reviewer")), [doneLane("bg-1", node("draft", []), draft)]);
    expect(base).toEqual({ kind: "dependencies", sources: [{ taskId: "bg-1", nodeId: "draft", path: draft.path }], mergedTaskIds: [] });
    if (base.kind !== "dependencies") throw new Error("unreachable");
    const committed = await commitTaskTreeLaneBase({ workspaceRoot: repo, base });
    expect(committed).toMatchObject({ ok: true, from: "bg-1 (draft)" });
    if (!committed.ok) throw new Error(committed.reason);

    const prepared = await prepareBackgroundWorktree({ workspaceRoot: repo, sessionId: "s-base", taskId: "bg-2", base: committed });
    if (!prepared.ok) throw new Error(prepared.reason);
    const check = prepared.worktree;
    expect(readFileSync(path.join(check.path, "NOTE.md"), "utf8")).toBe("token\n");
    expect(readFileSync(path.join(check.path, "a.txt"), "utf8")).toBe("one\nTWO\nthree\n");
    expect(check.baseFrom).toBe("bg-1 (draft)");
    expect(committed.commit.startsWith(check.baseRef)).toBe(true);
    // Its own diff starts empty: the dependency's work is its base, not its change.
    expect(git(check.path, ["status", "--porcelain"])).toBe("");
    // Nothing in the dependency moved.
    expect(git(draft.path, ["status", "--porcelain"])).toBe(statusBefore);
    expect(git(draft.path, ["diff", "--cached", "--name-only"])).toBe("");
    expect(git(draft.path, ["rev-parse", "HEAD"])).toBe(headBefore);
    // The main checkout did not change either.
    expect(existsSync(path.join(repo, "NOTE.md"))).toBe(false);
  });

  it("previews clean lanes in order and leaves a conflicting lane for separate review", async () => {
    const first = await laneCheckout("bg-1");
    const second = await laneCheckout("bg-2");
    const conflict = await laneCheckout("bg-3");
    writeFileSync(path.join(first.path, "first.md"), "first\n");
    writeFileSync(path.join(first.path, "a.txt"), "one\nfirst\nthree\n");
    writeFileSync(path.join(second.path, "second.md"), "second\n");
    writeFileSync(path.join(conflict.path, "a.txt"), "one\nconflict\nthree\n");
    const previews = await previewBackgroundMergeBatch({
      workspaceRoot: repo,
      tasks: [
        doneLane("bg-1", node("first", []), first),
        doneLane("bg-2", node("second", []), second),
        doneLane("bg-3", node("conflict", []), conflict)
      ]
    });
    expect(previews[0]).toMatchObject({ taskId: "bg-1", status: "clean" });
    expect(previews[1]).toMatchObject({ taskId: "bg-2", status: "clean" });
    expect(previews[2]).toMatchObject({ taskId: "bg-3", status: "conflict" });
    expect(readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("one\ntwo\nthree\n");
    expect(existsSync(path.join(repo, "first.md"))).toBe(false);
  });

  it("two dependencies are combined; two that changed the same line refuse the lane with dependency_base_conflict", async () => {
    const left = await laneCheckout("bg-1");
    const right = await laneCheckout("bg-2");
    writeFileSync(path.join(left.path, "left.md"), "left\n");
    writeFileSync(path.join(right.path, "right.md"), "right\n");
    const tasks = [doneLane("bg-1", node("left", []), left), doneLane("bg-2", node("right", []), right)];
    const both = taskTreeLaneBaseFor(origin(node("join", ["left", "right"])), tasks);
    if (both.kind !== "dependencies") throw new Error(`expected dependencies, got ${both.kind}`);
    const combined = await commitTaskTreeLaneBase({ workspaceRoot: repo, base: both });
    if (!combined.ok) throw new Error(combined.reason);
    expect(combined.from).toBe("bg-1 (left) + bg-2 (right)");
    const join = await prepareBackgroundWorktree({ workspaceRoot: repo, sessionId: "s-base", taskId: "bg-3", base: combined });
    if (!join.ok) throw new Error(join.reason);
    expect(readFileSync(path.join(join.worktree.path, "left.md"), "utf8")).toBe("left\n");
    expect(readFileSync(path.join(join.worktree.path, "right.md"), "utf8")).toBe("right\n");

    writeFileSync(path.join(left.path, "a.txt"), "one\nLEFT\nthree\n");
    writeFileSync(path.join(right.path, "a.txt"), "one\nRIGHT\nthree\n");
    const conflicted = await commitTaskTreeLaneBase({ workspaceRoot: repo, base: both });
    expect(conflicted).toEqual({ ok: false, reason: "dependency_base_conflict:bg-1 (left) + bg-2 (right)" });
  });

  it("merging one of two conflicting dependencies still refuses the lane, naming the other; once both are merged it starts from the workspace", async () => {
    const left = await laneCheckout("bg-1");
    const right = await laneCheckout("bg-2");
    writeFileSync(path.join(left.path, "a.txt"), "one\nLEFT\nthree\n");
    writeFileSync(path.join(right.path, "a.txt"), "one\nRIGHT\nthree\n");
    const join = origin(node("join", ["left", "right"], "reviewer"));
    // What the runtime records once /merge-task applied a lane: a merge receipt, and the lane's checkout released.
    const mergedLane = async (id: string, n: ChatTaskPlanNode, worktree: NonNullable<ChatBackgroundTask["worktree"]>): Promise<ChatBackgroundTask> => {
      await removeBackgroundWorktree({ workspaceRoot: repo, worktree });
      return doneLane(id, n, undefined, {
        artifact: {
          id: `artifact-${id}`, taskId: id, agent: "coder", scope: "all", task: n.objective, result: "ok", createdAt: "x", carriedTurns: 0,
          worktree: { ...worktree, status: " M a.txt", diffStat: " a.txt | 2 +-" },
          mergeReceipts: [{ id: `m-${id}`, artifactId: `artifact-${id}`, taskId: id, mergedAt: "x", turn: 1, status: "applied", edits: [{ path: "a.txt", action: "modified", removedLines: 1, addedLines: 1 }] }],
        },
      });
    };
    const commitFor = async (tasks: readonly ChatBackgroundTask[]) => {
      const base = taskTreeLaneBaseFor(join, tasks);
      if (base.kind !== "dependencies") throw new Error(`expected dependencies, got ${base.kind}`);
      return await commitTaskTreeLaneBase({ workspaceRoot: repo, base });
    };

    expect(await commitFor([doneLane("bg-1", node("left", []), left), doneLane("bg-2", node("right", []), right)]))
      .toEqual({ ok: false, reason: "dependency_base_conflict:bg-1 (left) + bg-2 (right)" });

    // /merge-task bg-1 applies LEFT to the workspace: the workspace and bg-2 now conflict.
    writeFileSync(path.join(repo, "a.txt"), "one\nLEFT\nthree\n");
    const mergedLeft = await mergedLane("bg-1", node("left", []), left);
    expect(await commitFor([mergedLeft, doneLane("bg-2", node("right", []), right)]))
      .toEqual({ ok: false, reason: "dependency_base_conflict:bg-2 (right) + the workspace, which holds the merge of bg-1" });

    // /merge-task bg-2: its merge turn applies RIGHT over the workspace as it is, resolving the overlap there.
    writeFileSync(path.join(repo, "a.txt"), "one\nLEFT and RIGHT\nthree\n");
    const mergedRight = await mergedLane("bg-2", node("right", []), right);
    const committed = await commitFor([mergedLeft, mergedRight]);
    if (!committed.ok) throw new Error(committed.reason);
    expect(committed.from).toBe("the workspace, which holds the merge of bg-1, bg-2");
    const lane = await prepareBackgroundWorktree({ workspaceRoot: repo, sessionId: "s-base", taskId: "bg-3", base: committed });
    if (!lane.ok) throw new Error(lane.reason);
    expect(readFileSync(path.join(lane.worktree.path, "a.txt"), "utf8")).toBe("one\nLEFT and RIGHT\nthree\n");
  });

  it("a dependency already merged makes the workspace's current files the base", async () => {
    writeFileSync(path.join(repo, "MERGED.md"), "merged\n");
    const merged = doneLane("bg-1", node("draft", []), undefined, {
      artifact: {
        id: "artifact-bg-1", taskId: "bg-1", agent: "coder", scope: "all", task: "draft", result: "ok", createdAt: "x", carriedTurns: 0,
        worktree: { path: "/gone", branch: "b", baseRef: "abc", createdAt: "x", status: "?? MERGED.md" },
        mergeReceipts: [{ id: "m1", artifactId: "artifact-bg-1", taskId: "bg-1", mergedAt: "x", turn: 1, status: "applied", edits: [] }],
      },
    });
    const base = taskTreeLaneBaseFor(origin(node("check", ["draft"])), [merged]);
    expect(base).toEqual({ kind: "dependencies", sources: [], mergedTaskIds: ["bg-1"] });
    if (base.kind !== "dependencies") throw new Error("unreachable");
    const committed = await commitTaskTreeLaneBase({ workspaceRoot: repo, base });
    if (!committed.ok) throw new Error(committed.reason);
    expect(committed.from).toBe("the workspace, which holds the merge of bg-1");
    const lane = await prepareBackgroundWorktree({ workspaceRoot: repo, sessionId: "s-base", taskId: "bg-2", base: committed });
    if (!lane.ok) throw new Error(lane.reason);
    expect(readFileSync(path.join(lane.worktree.path, "MERGED.md"), "utf8")).toBe("merged\n");
    // The workspace's own index was not used: MERGED.md is still untracked there.
    expect(git(repo, ["status", "--porcelain"])).toBe("?? MERGED.md\n");
  });

  // M-A: what the runtime records for a lane that made new files, whose checkout is gone and whose
  // /merge-task changed nothing. The artifact's diff (`git diff HEAD`) never holds an untracked file, so the merge
  // turn could not bring it back; its `git status --short` lists it.
  const noChangesMerged = (id: string, n: ChatTaskPlanNode, status: string): ChatBackgroundTask => doneLane(id, n, undefined, {
    artifact: {
      id: `artifact-${id}`, taskId: id, agent: "coder", scope: "all", task: n.objective, result: "ok", createdAt: "x", carriedTurns: 0,
      worktree: { path: "/gone", branch: "b", baseRef: "abc", createdAt: "x", status },
      mergeReceipts: [{ id: `merge-${id}-1`, artifactId: `artifact-${id}`, taskId: id, mergedAt: "x", turn: 1, status: "no_changes", edits: [] }],
    },
  });

  it("after a no_changes merge of a lane that made new files, the dependent lane is refused while the workspace lacks them, and starts from the workspace once it holds them (M-A)", async () => {
    const check = origin(node("check", ["draft"], "reviewer"));
    const tasks = [noChangesMerged("bg-1", node("draft", []), "?? NOTES.md\n?? \"my notes.md\"\n?? docs/")];
    const base = taskTreeLaneBaseFor(check, tasks);
    expect(base).toEqual({
      kind: "dependencies", sources: [], mergedTaskIds: ["bg-1"],
      newFiles: [{ taskId: "bg-1", nodeId: "draft", paths: ["NOTES.md", "my notes.md", "docs/"] }],
    });
    if (base.kind !== "dependencies") throw new Error("unreachable");
    expect(await commitTaskTreeLaneBase({ workspaceRoot: repo, base })).toEqual({
      ok: false, reason: "dependency_new_files_missing:bg-1 (draft): 3 new files not in the workspace (NOTES.md, my notes.md, docs/)",
    });
    // The reason counts only the files still missing.
    writeFileSync(path.join(repo, "my notes.md"), "mine\n");
    expect(await commitTaskTreeLaneBase({ workspaceRoot: repo, base })).toEqual({
      ok: false, reason: "dependency_new_files_missing:bg-1 (draft): 2 new files not in the workspace (NOTES.md, docs/)",
    });
    // Redone in the workspace (what `/code <objective>` does): the lane starts from it, and its checkout holds them.
    writeFileSync(path.join(repo, "NOTES.md"), "token\n");
    mkdirSync(path.join(repo, "docs"));
    writeFileSync(path.join(repo, "docs", "guide.md"), "guide\n");
    const committed = await commitTaskTreeLaneBase({ workspaceRoot: repo, base });
    if (!committed.ok) throw new Error(committed.reason);
    expect(committed.from).toBe("the workspace, which holds the merge of bg-1");
    const lane = await prepareBackgroundWorktree({ workspaceRoot: repo, sessionId: "s-base", taskId: "bg-2", base: committed });
    if (!lane.ok) throw new Error(lane.reason);
    expect(readFileSync(path.join(lane.worktree.path, "NOTES.md"), "utf8")).toBe("token\n");
    expect(readFileSync(path.join(lane.worktree.path, "docs", "guide.md"), "utf8")).toBe("guide\n");
  });

  it("control: a no_changes merge of a lane that made no new file still lets the dependent start from the workspace", async () => {
    // summarizeBackgroundWorktree trims the status, so its first line loses its leading space.
    const base = taskTreeLaneBaseFor(origin(node("check", ["draft"])), [noChangesMerged("bg-1", node("draft", []), "M a.txt")]);
    expect(base).toEqual({ kind: "dependencies", sources: [], mergedTaskIds: ["bg-1"] });
    if (base.kind !== "dependencies") throw new Error("unreachable");
    const committed = await commitTaskTreeLaneBase({ workspaceRoot: repo, base });
    if (!committed.ok) throw new Error(committed.reason);
    const lane = await prepareBackgroundWorktree({ workspaceRoot: repo, sessionId: "s-base", taskId: "bg-2", base: committed });
    if (!lane.ok) throw new Error(lane.reason);
    expect(readFileSync(path.join(lane.worktree.path, "a.txt"), "utf8")).toBe("one\ntwo\nthree\n");
  });
});

describe("F-TREE-08 taskTreeLaneBaseFor and taskTreeLaneAgentId decide without touching git", () => {
  const draft = node("draft", []);
  const exists = (candidate: string) => candidate === "/live";

  it("HEAD when the node depends on nothing, or its dependencies changed no file", () => {
    expect(taskTreeLaneBaseFor(origin(node("solo", [])), [])).toEqual({ kind: "head" });
    expect(taskTreeLaneBaseFor(undefined, [])).toEqual({ kind: "head" });
    const clean = doneLane("bg-1", draft, undefined, {
      artifact: { id: "a", taskId: "bg-1", agent: "researcher", scope: "read-only", task: "t", result: "r", createdAt: "x", carriedTurns: 0,
        worktree: { path: "/released", branch: "b", baseRef: "abc", createdAt: "x", status: "", diffStat: "", diffSummary: "" } },
    });
    expect(taskTreeLaneBaseFor(origin(node("check", ["draft"])), [clean], exists)).toEqual({ kind: "head" });
    // A dependency that has not finished is not a base (the node would not be ready anyway).
    const running = { ...doneLane("bg-1", draft, { path: "/live", branch: "b", baseRef: "abc", createdAt: "x" }), status: "running" as const };
    expect(taskTreeLaneBaseFor(origin(node("check", ["draft"])), [running], exists)).toEqual({ kind: "head" });
  });

  it("refused when a dependency changed files whose checkout is gone without a merge", () => {
    const gone = doneLane("bg-1", draft, { path: "/removed", branch: "b", baseRef: "abc", createdAt: "x", status: " M a.txt" });
    expect(taskTreeLaneBaseFor(origin(node("check", ["draft"])), [gone], exists)).toEqual({ kind: "refused", reason: "dependency_worktree_missing:bg-1" });
  });

  it("which merged lanes' new files must be in the workspace: every merge no_changes, `??` paths only, git's quoting undone (M-A)", () => {
    const merged = (status: string, receipts: readonly ("applied" | "no_changes")[]) => doneLane("bg-1", draft, undefined, {
      artifact: {
        id: "artifact-bg-1", taskId: "bg-1", agent: "coder", scope: "all", task: "draft", result: "ok", createdAt: "x", carriedTurns: 0,
        worktree: { path: "/gone", branch: "b", baseRef: "abc", createdAt: "x", status },
        mergeReceipts: receipts.map((receipt, index) => ({ id: `m${index}`, artifactId: "artifact-bg-1", taskId: "bg-1", mergedAt: "x", turn: index + 1, status: receipt, edits: [] })),
      },
    });
    const check = origin(node("check", ["draft"]));
    // Staged (`A `) and modified files were in the artifact's diff; only `??` ones never were.
    expect(taskTreeLaneBaseFor(check, [merged("A  staged.md\n M a.txt\n?? \"my notes.md\"\n?? \"\\303\\251t\\303\\251.md\"\n?? out/", ["no_changes"])], exists)).toEqual({
      kind: "dependencies", sources: [], mergedTaskIds: ["bg-1"],
      newFiles: [{ taskId: "bg-1", nodeId: "draft", paths: ["my notes.md", "été.md", "out/"] }],
    });
    // A merge that applied something is a normal merge: unchanged.
    expect(taskTreeLaneBaseFor(check, [merged("?? NOTES.md", ["no_changes", "applied"])], exists)).toEqual({ kind: "dependencies", sources: [], mergedTaskIds: ["bg-1"] });
    expect(taskTreeLaneBaseFor(check, [merged("?? NOTES.md", ["applied"])], exists)).toEqual({ kind: "dependencies", sources: [], mergedTaskIds: ["bg-1"] });
  });

  it("the refusal names each lane, its node, how many new files are missing and the first three", () => {
    expect(taskTreeNewFilesMissingReason([
      { taskId: "bg-1", nodeId: "draft", paths: ["a.md", "b.md", "c.md", "d.md", "e.md"] },
      { taskId: "bg-3", nodeId: "docs", paths: ["docs/"] },
    ])).toBe("dependency_new_files_missing:bg-1 (draft): 5 new files not in the workspace (a.md, b.md, c.md and 2 more); bg-3 (docs): 1 new file not in the workspace (docs/)");
  });

  it("only the dependencies of the same tree count, and the latest done attempt of a node wins", () => {
    const other = { ...doneLane("bg-1", draft, { path: "/live", branch: "b", baseRef: "abc", createdAt: "x" }), origin: originForTaskPlanNode("another tree", draft) };
    expect(taskTreeLaneBaseFor(origin(node("check", ["draft"])), [other], exists)).toEqual({ kind: "head" });
    const first = doneLane("bg-1", draft, { path: "/old", branch: "b", baseRef: "abc", createdAt: "x" });
    const retry = doneLane("bg-3", draft, { path: "/live", branch: "b", baseRef: "abc", createdAt: "x" });
    expect(taskTreeLaneBaseFor(origin(node("check", ["draft"])), [first, retry], exists)).toEqual({
      kind: "dependencies", sources: [{ taskId: "bg-3", nodeId: "draft", path: "/live" }], mergedTaskIds: [],
    });
  });

  it("a reviewer or critic planned on the coder lane runs as the read-only researcher; nothing else changes agent", () => {
    expect(taskTreeLaneAgentId({ agentId: "coder", origin: origin(node("check", ["draft"], "reviewer")) })).toBe("researcher");
    expect(taskTreeLaneAgentId({ agentId: "coder", origin: origin(node("check", ["draft"], "critic")) })).toBe("researcher");
    expect(taskTreeLaneAgentId({ agentId: "coder", origin: origin(node("build", [], "coder")) })).toBe("coder");
    expect(taskTreeLaneAgentId({ agentId: "researcher", origin: origin(node("look", [], "reviewer", "researcher")) })).toBe("researcher");
    expect(taskTreeLaneAgentId({ agentId: "coder" })).toBe("coder");
  });

  it("the merge turn's prompt says a dependent lane's diff sits on its dependency's work", () => {
    const prompt = buildMergeBackgroundArtifactPrompt({
      id: "artifact-bg-2", taskId: "bg-2", agent: "coder", scope: "all", task: "t", result: "r", createdAt: "x", carriedTurns: 0,
      worktree: { path: "/w", branch: "b", baseRef: "abc1234", createdAt: "x", baseFrom: "bg-1 (draft)" },
    });
    expect(prompt).toContain("Base holds the work of bg-1 (draft), so the diff below is only this lane's change on top of it. Merge that work first.");
    const plain = buildMergeBackgroundArtifactPrompt({
      id: "artifact-bg-1", taskId: "bg-1", agent: "coder", scope: "all", task: "t", result: "r", createdAt: "x", carriedTurns: 0,
      worktree: { path: "/w", branch: "b", baseRef: "abc1234", createdAt: "x" },
    });
    expect(plain).not.toContain("Base holds the work of");
  });
});

// Lead ruling 255: `omega chat` in a subfolder of its repository. A lane's checkout holds the whole repository, so its
// recorded paths are from the repository root, while the main turn's file tools see only the subfolder.
describe("ruling 255: a dependency's new files, seen from a subfolder workspace", () => {
  let repo: string;
  let sub: string;
  let root: string;

  beforeEach(() => {
    repo = mkdtempSync(path.join(tmpdir(), "omega-lane-base-sub-"));
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "t@t"]);
    git(repo, ["config", "user.name", "t"]);
    mkdirSync(path.join(repo, "sub"));
    writeFileSync(path.join(repo, "sub", "keep.md"), "keep\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-qm", "init"]);
    sub = path.join(repo, "sub");
    root = git(repo, ["rev-parse", "--show-toplevel"]).trim();
  });

  afterEach(async () => {
    await sweepStaleBackgroundWorktrees({ workspaceRoot: repo, maxAgeMs: -1 });
    rmSync(repo, { recursive: true, force: true });
  });

  const lost = (paths: readonly string[]) => ({
    kind: "dependencies" as const, sources: [], mergedTaskIds: ["bg-1"], newFiles: [{ taskId: "bg-1", nodeId: "draft", paths }],
  });

  it("(a) a new file inside the subfolder is named from the subfolder and looked for where that name points; a /code there lifts the refusal", async () => {
    const base = lost(["sub/NOTES.md"]);
    // At a44fb949c the refusal named `sub/NOTES.md` (from the repository root): a turn in `sub` that writes that name
    // makes sub/sub/NOTES.md, and the lane stays refused.
    const reason = "dependency_new_files_missing:bg-1 (draft): 1 new file not in the workspace (NOTES.md)";
    expect(await commitTaskTreeLaneBase({ workspaceRoot: sub, base })).toEqual({ ok: false, reason });
    mkdirSync(path.join(sub, "sub"));
    writeFileSync(path.join(sub, "sub", "NOTES.md"), "wrong place\n");
    expect(await commitTaskTreeLaneBase({ workspaceRoot: sub, base })).toEqual({ ok: false, reason });
    // The name as the main turn in `sub` reads it: NOTES.md there.
    writeFileSync(path.join(sub, "NOTES.md"), "token\n");
    const committed = await commitTaskTreeLaneBase({ workspaceRoot: sub, base });
    if (!committed.ok) throw new Error(committed.reason);
    const lane = await prepareBackgroundWorktree({ workspaceRoot: sub, sessionId: "s-sub", taskId: "bg-2", base: committed });
    if (!lane.ok) throw new Error(lane.reason);
    expect(readFileSync(path.join(lane.worktree.path, "sub", "NOTES.md"), "utf8")).toBe("token\n");
  });

  it("(b) a new file outside the subfolder: the refusal prints the repository root and names it from there; a /code in the subfolder cannot lift it, a file at the root does", async () => {
    const base = lost(["NOTES.md"]);
    const reason = `dependency_new_files_missing:bg-1 (draft): 1 new file not in the workspace, 1 outside it; paths from the repository root ${JSON.stringify(root)} (NOTES.md)`;
    expect(await commitTaskTreeLaneBase({ workspaceRoot: sub, base })).toEqual({ ok: false, reason });
    // What /code in the subfolder writes when it follows that name: sub/NOTES.md. Still refused.
    writeFileSync(path.join(sub, "NOTES.md"), "here\n");
    expect(await commitTaskTreeLaneBase({ workspaceRoot: sub, base })).toEqual({ ok: false, reason });
    // What /code in a chat at the repository root writes.
    writeFileSync(path.join(repo, "NOTES.md"), "token\n");
    const committed = await commitTaskTreeLaneBase({ workspaceRoot: sub, base });
    if (!committed.ok) throw new Error(committed.reason);
    const lane = await prepareBackgroundWorktree({ workspaceRoot: sub, sessionId: "s-sub", taskId: "bg-2", base: committed });
    if (!lane.ok) throw new Error(lane.reason);
    expect(readFileSync(path.join(lane.worktree.path, "NOTES.md"), "utf8")).toBe("token\n");
  });

  it("(b) a lane with files both inside and outside the subfolder names all of them from the repository root, where its redo runs", async () => {
    expect(await commitTaskTreeLaneBase({ workspaceRoot: sub, base: lost(["sub/a.md", "NOTES.md", "docs/"]) })).toEqual({
      ok: false,
      reason: `dependency_new_files_missing:bg-1 (draft): 3 new files not in the workspace, 2 outside it; paths from the repository root ${JSON.stringify(root)} (sub/a.md, NOTES.md, docs/)`,
    });
    // Only the missing ones count; once the outside ones exist the rest is named from the subfolder again.
    writeFileSync(path.join(repo, "NOTES.md"), "n\n");
    mkdirSync(path.join(repo, "docs"));
    expect(await commitTaskTreeLaneBase({ workspaceRoot: sub, base: lost(["sub/a.md", "NOTES.md", "docs/"]) })).toEqual({
      ok: false, reason: "dependency_new_files_missing:bg-1 (draft): 1 new file not in the workspace (a.md)",
    });
  });

  it("control: a workspace at the repository root names every path from the root, as before", async () => {
    expect(await commitTaskTreeLaneBase({ workspaceRoot: repo, base: lost(["sub/NOTES.md", "NOTES.md"]) })).toEqual({
      ok: false, reason: "dependency_new_files_missing:bg-1 (draft): 2 new files not in the workspace (sub/NOTES.md, NOTES.md)",
    });
  });

  it("taskTreeWorkspacePath reads a repository path from the workspace folder", () => {
    expect(taskTreeWorkspacePath("NOTES.md", "")).toBe("NOTES.md");
    expect(taskTreeWorkspacePath("sub/NOTES.md", "sub/")).toBe("NOTES.md");
    expect(taskTreeWorkspacePath("sub/docs/", "sub/")).toBe("docs/");
    expect(taskTreeWorkspacePath("NOTES.md", "sub/")).toBeUndefined();
    expect(taskTreeWorkspacePath("subway.md", "sub/")).toBeUndefined();
    expect(taskTreeWorkspacePath("other/x.md", "sub/")).toBeUndefined();
    // A new folder git lists as one entry, holding the workspace itself.
    expect(taskTreeWorkspacePath("sub/", "sub/")).toBe(".");
    expect(taskTreeWorkspacePath("a/", "a/b/")).toBe(".");
  });

  it("the refusal JSON-quotes the repository root", () => {
    expect(taskTreeNewFilesMissingReason([
      { taskId: "bg-1", nodeId: "draft", paths: ["NOTES.md"], outside: { count: 1, repositoryRoot: "/work/my \"repo\"" } },
      { taskId: "bg-2", nodeId: "docs", paths: ["a.md"] },
    ])).toBe("dependency_new_files_missing:bg-1 (draft): 1 new file not in the workspace, 1 outside it; paths from the repository root \"/work/my \\\"repo\\\"\" (NOTES.md); bg-2 (docs): 1 new file not in the workspace (a.md)");
  });

  it("/merge-task from the subfolder: the note maps the lane's paths, names the ones outside it and the redo from the repository root", async () => {
    const draft: ChatTaskPlanNode = { ...node("draft", []), objective: "Create NOTES.md\n  holding the token." };
    const status = "?? NOTES.md\n M sub/keep.md\n?? \"sub/my notes.md\"\nR  sub/old.md -> README.md";
    const treeLane = doneLane("bg-1", draft, { path: "/w", branch: "b", baseRef: "abc", createdAt: "x", status }, { task: nodeBackgroundTask(ROOT, draft) });
    const note = await backgroundMergeWorkspaceNote(sub, treeLane);
    expect(note).toEqual({
      repositoryRoot: root,
      outside: ["NOTES.md", "README.md"],
      prompt: [
        `Workspace: this chat's workspace is the folder sub/ of the repository at ${root}. The paths above are from the repository root: a path under sub/ is that path without sub/ here.`,
        "Outside this workspace, so this turn cannot write them (leave them and say so): NOTES.md, README.md",
      ].join("\n"),
      continueCommand: `cd ${root} && omega chat, then in that chat /code Create NOTES.md holding the token., then in this chat /task-tree drive --until-done`,
    });
    expect(formatBackgroundMergeOutsideLines("bg-1", note!)).toBe([
      `    outside   bg-1 changed 2 files outside this workspace, which this merge turn's file tools cannot write (NOTES.md, README.md; paths from the repository root ${JSON.stringify(root)})`,
      `    continue  cd ${root} && omega chat, then in that chat /code Create NOTES.md holding the token., then in this chat /task-tree drive --until-done`,
      "",
    ].join("\n"));
    // A plain /background lane: its task is the redo, and there is no tree to drive.
    const { origin: treeOrigin, ...untreed } = treeLane;
    expect(treeOrigin?.source).toBe("dispatch_task_tree");
    const plain: ChatBackgroundTask = { ...untreed, task: "Write the NOTES.md file" };
    expect((await backgroundMergeWorkspaceNote(sub, plain))?.continueCommand).toBe(`cd ${root} && omega chat, then in that chat /code Write the NOTES.md file`);
    // Every change inside the subfolder: the paths are mapped for the merge turn, and nothing is printed.
    const inside = await backgroundMergeWorkspaceNote(sub, { ...treeLane, worktree: { path: "/w", branch: "b", baseRef: "abc", createdAt: "x", status: "?? sub/NOTES.md" } });
    expect(inside).toMatchObject({ outside: [] });
    expect(inside?.continueCommand).toBeUndefined();
    expect(formatBackgroundMergeOutsideLines("bg-1", inside!)).toBe("");
    // Control: at the repository root there is no note at all.
    expect(await backgroundMergeWorkspaceNote(repo, treeLane)).toBeUndefined();
  });
});
