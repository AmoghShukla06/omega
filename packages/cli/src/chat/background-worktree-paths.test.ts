/**
 * Background checkouts are only ever created, inspected and removed inside this repository's worktree
 * area. A path read back from a session record, or a task id with path segments, never reaches a
 * removal or a git command outside it.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backgroundLaneMergeState } from "./background-worktree-base.js";
import {
  prepareBackgroundWorktree,
  removeBackgroundWorktree,
  summarizeBackgroundWorktree,
  sweepStaleBackgroundWorktrees,
} from "./background-worktrees.js";

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

let repo: string;
let victim: string;

beforeEach(() => {
  repo = mkdtempSync(path.join(tmpdir(), "omega-wt-paths-repo-"));
  victim = mkdtempSync(path.join(tmpdir(), "omega-wt-paths-victim-"));
  writeFileSync(path.join(victim, "keep.txt"), "keep");
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "t@t"]);
  git(repo, ["config", "user.name", "t"]);
  writeFileSync(path.join(repo, "a.txt"), "a\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "init"]);
});

afterEach(async () => {
  await sweepStaleBackgroundWorktrees({ workspaceRoot: repo, maxAgeMs: -1 });
  rmSync(repo, { recursive: true, force: true });
  rmSync(victim, { recursive: true, force: true });
});

describe("background worktree paths stay in the worktree area", () => {
  it("refuses to remove a directory outside this repository's worktree area", async () => {
    for (const target of [
      victim,
      path.relative(process.cwd(), victim),
      path.join(tmpdir(), "omega-chat-worktrees", "..", path.basename(victim)),
    ]) {
      expect(
        await removeBackgroundWorktree({
          workspaceRoot: repo,
          worktree: { path: target, branch: "omega/chat/x", baseRef: "HEAD" },
        }),
      ).toBe(false);
    }
    expect(existsSync(path.join(victim, "keep.txt"))).toBe(true);
  });

  it("refuses a checkout directory in another repository's area", async () => {
    const other = path.join(tmpdir(), "omega-chat-worktrees", "not-this-repo", "s", "t");
    mkdirSync(other, { recursive: true });
    try {
      expect(
        await removeBackgroundWorktree({
          workspaceRoot: repo,
          worktree: { path: other, branch: "omega/chat/x", baseRef: "HEAD" },
        }),
      ).toBe(false);
      expect(existsSync(other)).toBe(true);
    } finally {
      rmSync(path.join(tmpdir(), "omega-chat-worktrees", "not-this-repo"), {
        recursive: true,
        force: true,
      });
    }
  });

  it("still creates and removes its own checkouts", async () => {
    const prepared = await prepareBackgroundWorktree({
      workspaceRoot: repo,
      sessionId: "s-paths",
      taskId: "bg-1",
    });
    if (!prepared.ok) throw new Error(prepared.reason);
    expect(
      await removeBackgroundWorktree({ workspaceRoot: repo, worktree: prepared.worktree }),
    ).toBe(true);
    expect(existsSync(prepared.worktree.path)).toBe(false);
  });

  it("refuses a task id that is not a single path segment", async () => {
    for (const taskId of ["../escape", "a/b", "..", ""]) {
      const prepared = await prepareBackgroundWorktree({
        workspaceRoot: repo,
        sessionId: "s-paths",
        taskId,
      });
      expect(prepared.ok).toBe(false);
    }
  });

  it("does not run git in a recorded path that is not a background checkout", async () => {
    writeFileSync(path.join(repo, "a.txt"), "changed\n");
    const summary = await summarizeBackgroundWorktree({
      path: repo,
      branch: "omega/chat/s/bg-1",
      baseRef: "abc",
      createdAt: "2026-12-01T00:00:00.000Z",
    });
    expect(summary.status).toBeUndefined();
    expect(summary.diffSummary).toBeUndefined();
  });

  it("does not compare a recorded path that is not a background checkout with the workspace", async () => {
    expect(
      await backgroundLaneMergeState(repo, {
        path: repo,
        baseRef: git(repo, ["rev-parse", "HEAD"]).trim(),
      }),
    ).toEqual({ applied: false, paths: [] });
  });
});
