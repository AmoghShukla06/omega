import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  colorizeUnifiedDiff,
  computeReviewDiff,
  computeStat,
  parseReviewScope,
  type GitRunner
} from "./git-diff.js";

describe("parseReviewScope", () => {
  it("defaults to freeform when no flag is present", () => {
    expect(parseReviewScope("the auth module")).toEqual({ mode: "freeform", rest: "the auth module" });
  });
  it("parses --uncommitted and --staged and keeps --json on the same scope", () => {
    expect(parseReviewScope("--uncommitted").mode).toBe("uncommitted");
    expect(parseReviewScope("--staged").mode).toBe("staged");
    expect(parseReviewScope("--uncommitted --json")).toEqual({ mode: "uncommitted", rest: "" });
    expect(parseReviewScope("--base main --json focus")).toEqual({ mode: "base", ref: "main", rest: "focus" });
  });
  it("parses --base with and without a ref", () => {
    expect(parseReviewScope("--base develop")).toEqual({ mode: "base", ref: "develop", rest: "" });
    expect(parseReviewScope("--base")).toEqual({ mode: "base", rest: "" });
  });
  it("parses --commit <ref> and keeps trailing freeform focus", () => {
    expect(parseReviewScope("--commit abc123 focus on error handling")).toEqual({
      mode: "commit",
      ref: "abc123",
      rest: "focus on error handling"
    });
  });
});

describe("computeStat", () => {
  it("counts files, insertions and deletions excluding +++/--- headers", () => {
    const diff = [
      "diff --git a/x.ts b/x.ts",
      "--- a/x.ts",
      "+++ b/x.ts",
      "@@ -1,2 +1,2 @@",
      "-old",
      "+new",
      "+extra"
    ].join("\n");
    expect(computeStat(diff)).toEqual({ files: 1, insertions: 2, deletions: 1 });
  });
});

describe("computeReviewDiff", () => {
  it("runs `git diff HEAD` for --uncommitted", async () => {
    const run: GitRunner = vi.fn().mockReturnValue("diff --git a/x b/x\n+added\n");
    const result = await computeReviewDiff("/repo", { mode: "uncommitted", rest: "" }, run);
    expect(run).toHaveBeenCalledWith(["diff", "HEAD"], "/repo");
    expect(result.ok).toBe(true);
    expect(result.command).toBe("git diff HEAD");
    expect(result.stat).toEqual({ files: 1, insertions: 1, deletions: 0 });
  });

  it("adds untracked files to the uncommitted review diff", async () => {
    const run: GitRunner = vi.fn().mockImplementation((args: readonly string[]) => {
      if (args[0] === "diff" && args[1] === "HEAD") return "diff --git a/tracked.ts b/tracked.ts\n+tracked\n";
      if (args[0] === "ls-files") return "new.ts\0";
      if (args[1] === "--no-index") return "diff --git a/dev/null b/new.ts\n+new\n";
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    });

    const result = await computeReviewDiff("/repo", { mode: "uncommitted", rest: "" }, run);

    expect(result.ok).toBe(true);
    expect(result.diff).toContain("+tracked");
    expect(result.diff).toContain("+new");
    expect(result.stat).toEqual({ files: 2, insertions: 2, deletions: 0 });
    expect(run).toHaveBeenCalledWith(["diff", "--no-index", "--no-ext-diff", "--", "/dev/null", "new.ts"], "/repo");
  });
  it("runs `git diff --cached` for --staged", async () => {
    const run: GitRunner = vi.fn().mockReturnValue("");
    await computeReviewDiff("/repo", { mode: "staged", rest: "" }, run);
    expect(run).toHaveBeenCalledWith(["diff", "--cached"], "/repo");
  });
  it("uses <ref>...HEAD for --base with a ref", async () => {
    const run: GitRunner = vi.fn().mockReturnValue("diff --git a/x b/x\n");
    await computeReviewDiff("/repo", { mode: "base", ref: "main", rest: "" }, run);
    expect(run).toHaveBeenCalledWith(["diff", "main...HEAD"], "/repo");
  });
  it("uses <ref>~1 <ref> for --commit", async () => {
    const run: GitRunner = vi.fn().mockReturnValue("diff --git a/x b/x\n");
    await computeReviewDiff("/repo", { mode: "commit", ref: "deadbeef", rest: "" }, run);
    expect(run).toHaveBeenCalledWith(["diff", "deadbeef~1", "deadbeef"], "/repo");
  });
  it("resolves a default base ref when --base has no ref", async () => {
    const run: GitRunner = vi.fn().mockImplementation((args: readonly string[]) => {
      if (args[0] === "rev-parse") {
        if (args.includes("origin/HEAD")) {
          throw new Error("not found");
        }
        return ""; // main verifies
      }
      return "diff --git a/x b/x\n+y\n";
    });
    const result = await computeReviewDiff("/repo", { mode: "base", rest: "" }, run);
    expect(result.ok).toBe(true);
    expect(run).toHaveBeenCalledWith(["diff", "main...HEAD"], "/repo");
  });
  it("is fail-soft when git throws", async () => {
    const run: GitRunner = vi.fn().mockImplementation(() => {
      throw new Error("not a git repo");
    });
    const result = await computeReviewDiff("/repo", { mode: "uncommitted", rest: "" }, run);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("failed");
  });
  it("returns not-ok for freeform scope", async () => {
    expect((await computeReviewDiff("/repo", { mode: "freeform", rest: "x" })).ok).toBe(false);
  });

  const unbornRepos: string[] = [];
  afterEach(() => {
    for (const dir of unbornRepos.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("diffs against git empty tree on an unborn HEAD repository", async () => {
    const repo = mkdtempSync(path.join(tmpdir(), "omega-git-unborn-"));
    unbornRepos.push(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    writeFileSync(path.join(repo, "hello.txt"), "hello world\n");
    execFileSync("git", ["add", "hello.txt"], { cwd: repo });
    writeFileSync(path.join(repo, "untracked.txt"), "untracked\n");

    const result = await computeReviewDiff(repo, parseReviewScope("--uncommitted --json"));
    expect(result.ok).toBe(true);
    expect(result.command).toBe("git diff 4b825dc642cb6eb9a060e54bf8d69288fbee4904");
    expect(result.diff).toContain("+hello world");
    expect(result.diff).toContain("+untracked");
    expect(result.stat).toEqual({ files: 2, insertions: 2, deletions: 0 });
  });

  it.each([false, true])("leaves excluded paths out of the untracked files too (repository with a commit: %s)", async (committed) => {
    const repo = mkdtempSync(path.join(tmpdir(), "omega-git-excluded-"));
    unbornRepos.push(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    if (committed) execFileSync("git", ["-c", "user.name=F", "-c", "user.email=f@example.invalid", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });
    writeFileSync(path.join(repo, "untracked.txt"), "shown\n");
    writeFileSync(path.join(repo, ".env"), "left-out\n");

    const result = await computeReviewDiff(repo, parseReviewScope("--uncommitted"), undefined, async () => [":(exclude,literal).env"]);
    expect(result.ok).toBe(true);
    expect(result.diff).toContain("+shown");
    expect(result.diff).not.toContain("left-out");
  });
});

describe("colorizeUnifiedDiff", () => {
  it("is a no-op when color is off", () => {
    const diff = "+added\n-removed";
    expect(colorizeUnifiedDiff(diff, false)).toBe(diff);
  });
  it("wraps +/- and headers in ANSI when color is on", () => {
    const out = colorizeUnifiedDiff("@@ -1 +1 @@\n+a\n-b\n+++ b/x", true);
    expect(out).toContain("\x1b[32m+a\x1b[0m");
    expect(out).toContain("\x1b[31m-b\x1b[0m");
    expect(out).toContain("\x1b[36m@@ -1 +1 @@\x1b[0m");
    expect(out).toContain("\x1b[90m+++ b/x\x1b[0m");
  });
});
