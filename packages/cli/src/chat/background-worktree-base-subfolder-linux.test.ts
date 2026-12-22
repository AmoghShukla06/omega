import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as laneBase from "./background-worktree-base.js";
import { prepareBackgroundWorktree, removeBackgroundWorktree, summarizeBackgroundWorktree } from "./background-worktrees.js";
import type { ChatBackgroundTask } from "./background-tasks.js";
import { originForTaskPlanNode } from "./task-tree-dispatch/receipts.js";
import type { ChatTaskPlanNode } from "./task-tree-tool.js";

const git = (cwd: string, ...args: string[]): string => execFileSync("git", [
  "-c", "user.name=Probe", "-c", "user.email=probe@example.invalid", "-C", cwd, ...args,
], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const node = (id: string, dependsOn: readonly string[]): ChatTaskPlanNode => ({
  id, title: id, objective: id, role: "coder", lane: "coder", dependsOn,
  successCriteria: ["file is present"], expectedEvidence: ["file contents"],
});
const rootTask = "write a file, then check it";
const origin = (id: string, dependsOn: readonly string[]) => originForTaskPlanNode(rootTask, node(id, dependsOn));
const cases = [
  { file: "sub/NOTES.md", recorded: "sub/NOTES.md", missing: "NOTES.md", outside: false },
  { file: "NOTES.md", recorded: "NOTES.md", missing: "NOTES.md", outside: true },
  { file: "sub/new/NOTES.md", recorded: "sub/new/NOTES.md", missing: "new/NOTES.md", outside: false },
  { file: "sub/MiXeD.md", recorded: "sub/MiXeD.md", missing: "MiXeD.md", outside: false },
] as const;

// Use both path identities on EVERY OS. A Darwin /var alias must not be the reason a missing-file check passes.
// These controls distinguish a retained source from a genuinely lost source; a no_changes receipt is not deletion.
describe.each(["physical", "symlink"] as const)("subfolder dependency lifecycle via %s workspace", (identity) => {
  it.each(cases)("keeps $file available until the lane is actually removed, then refuses", async ({ file, recorded, missing, outside }) => {
    const fixture = mkdtempSync(path.join(realpathSync(tmpdir()), "omega-subfolder-linux-"));
    const repo = path.join(fixture, "repo");
    const alias = path.join(fixture, "alias");
    mkdirSync(path.join(repo, "sub"), { recursive: true });
    writeFileSync(path.join(repo, "sub", "keep.md"), "keep\n");
    git(repo, "init", "-q");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "fixture");
    symlinkSync(repo, alias, "dir");
    const workspaceRoot = path.join(identity === "symlink" ? alias : repo, "sub");
    let checkout: Awaited<ReturnType<typeof prepareBackgroundWorktree>> | undefined;
    try {
      const scope = await laneBase.taskTreeWorkspaceScope(workspaceRoot);
      expect(scope, JSON.stringify({ identity, workspaceRoot })).toEqual({ topLevel: repo, prefix: "sub/" });
      if (scope === undefined) throw new Error("fixture is not a git workspace");
      checkout = await prepareBackgroundWorktree({ workspaceRoot, sessionId: "subfolder-diagnostic", taskId: "bg-1" });
      expect(checkout.ok, JSON.stringify(checkout)).toBe(true);
      if (!checkout.ok) throw new Error(checkout.reason);
      mkdirSync(path.dirname(path.join(checkout.worktree.path, file)), { recursive: true });
      writeFileSync(path.join(checkout.worktree.path, file), "dependency-token\n");
      const summary = await summarizeBackgroundWorktree(checkout.worktree);
      const newFiles = laneBase.taskTreeUntrackedPaths(summary.status);
      const task: ChatBackgroundTask = {
        id: "bg-1", target: "coder", task: "draft", status: "done", startedAt: "x", carriedTurns: 0,
        promise: Promise.resolve(), origin: origin("draft", []), worktree: summary,
        artifact: {
          id: "artifact-bg-1", taskId: "bg-1", agent: "coder", scope: "all", task: "draft", result: "wrote file",
          createdAt: "x", carriedTurns: 0, worktree: summary,
          mergeReceipts: [{ id: "merge-bg-1-1", artifactId: "artifact-bg-1", taskId: "bg-1", mergedAt: "x", turn: 1, status: "no_changes", edits: [] }],
        },
      };
      const retained = laneBase.taskTreeLaneBaseFor(origin("check", ["draft"]), [task]);
      const retainedDiagnostic = { platform: process.platform, identity, workspaceRoot, realWorkspaceRoot: realpathSync(workspaceRoot),
        ...scope, file, status: summary.status, newFiles, worktreePath: summary.path, worktreeExists: existsSync(summary.path), retained };
      console.log("UNTILDONE_RETAINED", JSON.stringify(retainedDiagnostic));
      expect(newFiles, JSON.stringify(retainedDiagnostic)).toEqual([recorded]);
      expect(retained, JSON.stringify(retainedDiagnostic)).toEqual({ kind: "dependencies",
        sources: [{ taskId: "bg-1", nodeId: "draft", path: summary.path }], mergedTaskIds: [] });
      if (retained.kind !== "dependencies") throw new Error(JSON.stringify(retainedDiagnostic));
      const retainedCommit = await laneBase.commitTaskTreeLaneBase({ workspaceRoot, base: retained });
      expect(retainedCommit.ok, JSON.stringify({ ...retainedDiagnostic, retainedCommit })).toBe(true);
      if (!retainedCommit.ok) throw new Error(retainedCommit.reason);
      expect(git(repo, "show", `${retainedCommit.commit}:${file}`)).toBe("dependency-token");

      // The historical F-TREE-08h/i/j fixtures omitted this transition. Keep the artifact and receipt intact.
      expect(await removeBackgroundWorktree({ workspaceRoot, worktree: checkout.worktree })).toBe(true);
      expect(existsSync(summary.path)).toBe(false);
      const lost = laneBase.taskTreeLaneBaseFor(origin("check", ["draft"]), [task]);
      expect(lost).toEqual({ kind: "dependencies", sources: [], mergedTaskIds: ["bg-1"],
        newFiles: [{ taskId: "bg-1", nodeId: "draft", paths: [recorded] }] });
      if (lost.kind !== "dependencies") throw new Error(JSON.stringify(lost));
      const checks: { candidate: string; exists: boolean }[] = [];
      const absent = laneBase.taskTreeMissingNewFiles(lost.newFiles ?? [], workspaceRoot, scope, (candidate) => {
        const exists = existsSync(candidate);
        checks.push({ candidate, exists });
        return exists;
      });
      const refused = await laneBase.commitTaskTreeLaneBase({ workspaceRoot, base: lost });
      const diagnostic = { ...retainedDiagnostic, worktreeExists: existsSync(summary.path), lost, checks, absent, refused };
      console.log("UNTILDONE_LOST", JSON.stringify(diagnostic));
      expect(checks, JSON.stringify(diagnostic)).toEqual([{ candidate: path.join(outside ? repo : workspaceRoot, missing), exists: false }]);
      const suffix = outside ? `, 1 outside it; paths from the repository root ${JSON.stringify(repo)}` : "";
      expect(refused, JSON.stringify(diagnostic)).toEqual({ ok: false,
        reason: `dependency_new_files_missing:bg-1 (draft): 1 new file not in the workspace${suffix} (${missing})` });
      expect(absent, JSON.stringify(diagnostic)).toEqual([{ taskId: "bg-1", nodeId: "draft", paths: [missing],
        ...(outside ? { outside: { count: 1, repositoryRoot: repo } } : {}) }]);

      // A redo in the indicated workspace really supplies the dependency, including collapsed directories.
      mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      writeFileSync(path.join(repo, file), "redone-token\n");
      const redone = await laneBase.commitTaskTreeLaneBase({ workspaceRoot, base: lost });
      expect(redone.ok, JSON.stringify({ ...diagnostic, redone })).toBe(true);
      if (redone.ok) expect(git(repo, "show", `${redone.commit}:${file}`)).toBe("redone-token");
    } finally {
      if (checkout?.ok && existsSync(checkout.worktree.path)) {
        await removeBackgroundWorktree({ workspaceRoot, worktree: checkout.worktree });
      }
      rmSync(fixture, { recursive: true, force: true });
    }
  }, 30_000);
});
