import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  prepareBackgroundWorktree,
  removeBackgroundWorktree,
  summarizeBackgroundWorktree,
  sweepStaleBackgroundWorktrees
} from "./background-worktrees.js";

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/**
 * Count event-loop turns while `work` is in flight. A synchronous git call on the Ink thread runs to
 * completion before any timer can fire, so it counts zero; an off-thread call lets the loop turn.
 */
async function loopTurnsDuring<T>(work: () => T | Promise<T>): Promise<{ readonly value: T; readonly turns: number }> {
  let turns = 0;
  const interval = setInterval(() => { turns += 1; }, 1);
  try {
    const value = await work();
    return { value, turns };
  } finally {
    clearInterval(interval);
  }
}

describe("background worktrees — leak-proof lifecycle", () => {
  let repo: string;

  beforeEach(() => {
    repo = mkdtempSync(path.join(tmpdir(), "omega-wt-test-"));
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "t@t"]);
    git(repo, ["config", "user.name", "t"]);
    writeFileSync(path.join(repo, "a.txt"), "hello\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-qm", "init"]);
  });

  afterEach(async () => {
    // Remove any worktrees the test created for THIS repo, then the repo itself.
    await sweepStaleBackgroundWorktrees({ workspaceRoot: repo, maxAgeMs: -1 });
    rmSync(repo, { recursive: true, force: true });
  });

  it("removeBackgroundWorktree deletes the checkout, its branch, and the registration", async () => {
    const prepared = await prepareBackgroundWorktree({ workspaceRoot: repo, sessionId: "s1", taskId: "t1" });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(existsSync(prepared.worktree.path)).toBe(true);

    const removed = await removeBackgroundWorktree({ workspaceRoot: repo, worktree: prepared.worktree });
    expect(removed).toBe(true);
    expect(existsSync(prepared.worktree.path)).toBe(false);
    // The branch is gone too (git branch -D happened) — listing it now fails.
    expect(() => git(repo, ["rev-parse", "--verify", prepared.worktree.branch])).toThrow();
    // And the registration is pruned — the same session/task path can be prepared again.
    const again = await prepareBackgroundWorktree({ workspaceRoot: repo, sessionId: "s1", taskId: "t1" });
    expect(again.ok).toBe(true);
  });

  it("keeps long UUID-backed session keys distinct after filesystem-safe truncation", async () => {
    const prefix = `chat-${"a".repeat(60)}`;
    const first = await prepareBackgroundWorktree({ workspaceRoot: repo, sessionId: `${prefix}-first`, taskId: "same-task" });
    const second = await prepareBackgroundWorktree({ workspaceRoot: repo, sessionId: `${prefix}-second`, taskId: "same-task" });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.worktree.path).not.toBe(second.worktree.path);
    expect(first.worktree.branch).not.toBe(second.worktree.branch);
  });

  it("sweepStaleBackgroundWorktrees reclaims old checkouts and keeps fresh ones", async () => {
    const stale = await prepareBackgroundWorktree({ workspaceRoot: repo, sessionId: "old", taskId: "t1" });
    const fresh = await prepareBackgroundWorktree({ workspaceRoot: repo, sessionId: "new", taskId: "t2" });
    expect(stale.ok && fresh.ok).toBe(true);
    if (!stale.ok || !fresh.ok) return;

    // Age the stale SESSION dir (the sweep works on the per-repo bucket's entries).
    const sessionDir = path.dirname(stale.worktree.path);
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(sessionDir, old, old);

    const removedCount = await sweepStaleBackgroundWorktrees({ workspaceRoot: repo, maxAgeMs: 24 * 60 * 60 * 1000 });
    expect(removedCount).toBeGreaterThanOrEqual(1);
    expect(existsSync(stale.worktree.path)).toBe(false);
    expect(existsSync(fresh.worktree.path)).toBe(true);
  });

  it("P1: creates, summarizes and removes a lane checkout without freezing the event loop", async () => {
    const created = await loopTurnsDuring(() => prepareBackgroundWorktree({ workspaceRoot: repo, sessionId: "s1", taskId: "loop" }));
    expect(created.value.ok).toBe(true);
    if (!created.value.ok) return;
    expect(created.turns).toBeGreaterThan(0);

    writeFileSync(path.join(created.value.worktree.path, "a.txt"), "changed\n");
    const summarized = await loopTurnsDuring(() => summarizeBackgroundWorktree(created.value.ok ? created.value.worktree : (undefined as never)));
    expect(summarized.turns).toBeGreaterThan(0);
    expect(summarized.value.status).toContain("a.txt");
    expect(summarized.value.diffSummary).toContain("+changed");

    const removed = await loopTurnsDuring(() => removeBackgroundWorktree({ workspaceRoot: repo, worktree: summarized.value }));
    expect(removed.value).toBe(true);
    expect(removed.turns).toBeGreaterThan(0);
    expect(existsSync(created.value.worktree.path)).toBe(false);
  });

  it("lists a lane's new files even when git is set to hide untracked files (status.showUntrackedFiles=no)", async () => {
    // With that setting a plain `git status --short` prints nothing for a lane that only made new files,
    // so its checkout read as clean and was released with the files in it, a dependent lane started from
    // HEAD, and the lost-new-files check (no `??` paths recorded) never applied.
    git(repo, ["config", "status.showUntrackedFiles", "no"]);
    const prepared = await prepareBackgroundWorktree({ workspaceRoot: repo, sessionId: "s1", taskId: "hidden-new" });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    writeFileSync(path.join(prepared.worktree.path, "NOTES.md"), "new\n");
    expect(git(prepared.worktree.path, ["status", "--short"]).trim()).toBe("");

    const summarized = await summarizeBackgroundWorktree(prepared.worktree);
    expect((summarized.status ?? "").split("\n")).toContain("?? NOTES.md");
    expect(summarized.diffSummary).toContain("+new");
  });

  it("summarizes new files by name and content after the tracked changes, and leaves the lane's index alone", async () => {
    const prepared = await prepareBackgroundWorktree({ workspaceRoot: repo, sessionId: "s1", taskId: "new-files" });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    const checkout = prepared.worktree.path;
    mkdirSync(path.join(checkout, "Data"));
    writeFileSync(path.join(checkout, "Data", "one.csv"), "1,2\n");
    writeFileSync(path.join(checkout, "Data", "blob.bin"), Uint8Array.from([0, 1, 0, 2]));
    writeFileSync(path.join(checkout, "a.txt"), "changed\n");

    const summarized = await summarizeBackgroundWorktree(prepared.worktree);
    expect(summarized.status?.split("\n")).toEqual(expect.arrayContaining(["?? Data/blob.bin", "?? Data/one.csv"]));
    expect(summarized.diffStat).toMatch(/Data\/one\.csv\s+\|\s+1 \+[\s\S]*a\.txt/);
    expect(summarized.diffSummary).toContain("+1,2");
    expect(summarized.diffSummary).toMatch(/Binary files .*Data\/blob\.bin differ/);
    expect(summarized.diffSummary!.indexOf("+changed")).toBeLessThan(summarized.diffSummary!.indexOf("Data/"));
    expect(git(checkout, ["status", "--short"])).toContain("?? Data/");
  });

  it.skipIf(process.platform === "win32")("P1: a hung checkout (blocking post-checkout hook) times out and leaves nothing behind", async () => {
    const hook = path.join(repo, ".git", "hooks", "post-checkout");
    writeFileSync(hook, "#!/bin/sh\nsleep 30\n");
    chmodSync(hook, 0o755);

    const startedAt = Date.now();
    const result = await prepareBackgroundWorktree({ workspaceRoot: repo, sessionId: "s1", taskId: "hung", timeoutMs: 1_000 });
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toMatch(/timed out/);
    // The half-made checkout and its branch are released, so a retry starts clean.
    expect(git(repo, ["branch", "--list", "omega/chat/*"]).trim()).toBe("");
    expect(git(repo, ["worktree", "list", "--porcelain"]).match(/^worktree /gm)).toHaveLength(1);
  }, 20_000);
});
