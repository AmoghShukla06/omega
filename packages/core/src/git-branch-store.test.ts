import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGitBranchStore, type CapabilityResolver } from "./git-branch-store.js";
import type { BranchVariant } from "./evolutionary-branch-population.js";

function git(repo: string, ...args: string[]) {
  return execFileSync("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf8" });
}

// A capability whose verify exits 0 (good) vs one that exits 1 (bad).
const resolver: CapabilityResolver = {
  resolve(id: string) {
    if (id === "cap-good") return { files: [{ path: "forged/good.mjs", content: "if(40+2!==42)process.exit(1);\n" }], verifyCommand: "node forged/good.mjs" };
    if (id === "cap-bad") return { files: [{ path: "forged/bad.mjs", content: "process.exit(1);\n" }], verifyCommand: "node forged/bad.mjs" };
    return undefined;
  }
};

let repoDir: string;
let worktreeRoot: string;

beforeAll(() => {
  repoDir = mkdtempSync(join(tmpdir(), "omega-pop-repo-"));
  worktreeRoot = mkdtempSync(join(tmpdir(), "omega-pop-wt-"));
  git(repoDir, "init", "-q");
  writeFileSync(join(repoDir, "README.md"), "population base\n");
  git(repoDir, "add", "-A");
  git(repoDir, "commit", "-q", "-m", "base");
  // name the base branch deterministically
  try { git(repoDir, "branch", "-M", "base"); } catch { /* already */ }
});

afterAll(() => {
  rmSync(repoDir, { recursive: true, force: true });
  rmSync(worktreeRoot, { recursive: true, force: true });
});

describe("createGitBranchStore (real git branch per variant, verified-merge reproduction)", () => {
  const seed: BranchVariant = { id: "seed", agentType: "alpha", branchRef: "base", genome: [], generation: 0 };

  it("refuses a child id that would put its checkout outside the worktree root, before git runs", async () => {
    const store = createGitBranchStore({ repoDir, worktreeRoot, resolveCapability: resolver });
    for (const childId of ["../outside", "x/../../outside", "/abs"]) {
      await expect(store.fork(seed, childId, [])).rejects.toThrow(/unsafe branch id/);
    }
    expect(git(repoDir, "worktree", "list")).not.toContain("outside");
    store.cleanup();
  });

  it("forks a real child branch and commits a capability whose verify PASSES", async () => {
    const store = createGitBranchStore({ repoDir, worktreeRoot, resolveCapability: resolver });
    const childRef = await store.fork(seed, "alpha-child-good", ["cap-good"]);

    // a real branch now exists
    const branches = git(repoDir, "branch", "--list");
    expect(branches).toContain("alpha-child-good");
    // its worktree carries the verified file, and it was committed (tracked)
    const wt = store.pathFor(childRef)!;
    expect(existsSync(join(wt, "forged/good.mjs"))).toBe(true);
    expect(git(wt, "ls-files")).toContain("forged/good.mjs");
    expect(store.dropped.get(childRef) ?? []).not.toContain("cap-good");
    store.cleanup();
  });

  it("FAIL-CLOSED: a capability whose verify FAILS is dropped, never committed to the child branch", async () => {
    const store = createGitBranchStore({ repoDir, worktreeRoot, resolveCapability: resolver });
    const childRef = await store.fork(seed, "alpha-child-bad", ["cap-bad"]);

    expect(git(repoDir, "branch", "--list")).toContain("alpha-child-bad");
    const wt = store.pathFor(childRef)!;
    // the bad capability's file is NOT tracked in the child branch
    expect(git(wt, "ls-files")).not.toContain("forged/bad.mjs");
    expect(store.dropped.get(childRef) ?? []).toContain("cap-bad");
    store.cleanup();
  });

  it("a child inherits the parent branch's committed history (real lineage)", async () => {
    const store = createGitBranchStore({ repoDir, worktreeRoot, resolveCapability: resolver });
    // first child off base gets cap-good...
    const c1 = await store.fork(seed, "alpha-c1", ["cap-good"]);
    // ...a grandchild off c1 must still see good.mjs (inherited via real git history)
    const grand = await store.fork({ id: "alpha-c1", agentType: "alpha", branchRef: c1, genome: ["cap-good"], generation: 1 }, "alpha-c1-child", []);
    const wt = store.pathFor(grand)!;
    expect(existsSync(join(wt, "forged/good.mjs"))).toBe(true); // inherited from the parent branch
    store.cleanup();
  });
});

describe("createGitBranchStore verify shell", () => {
  const seed: BranchVariant = { id: "seed", agentType: "alpha", branchRef: "base", genome: [], generation: 0 };
  const profileResolver: CapabilityResolver = {
    resolve: () => ({
      files: [{ path: "forged/profile.txt", content: "x\n" }],
      verifyCommand: 'test -z "$OMEGA_LOGIN_PROFILE_MARK"'
    })
  };

  async function forkWithProfileHome(childId: string, loginShell?: boolean): Promise<readonly string[]> {
    const home = mkdtempSync(join(tmpdir(), "omega-pop-home-"));
    writeFileSync(join(home, ".bash_profile"), "export OMEGA_LOGIN_PROFILE_MARK=from-profile\n");
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const store = createGitBranchStore({
        repoDir,
        worktreeRoot,
        resolveCapability: profileResolver,
        ...(loginShell !== undefined ? { loginShell } : {})
      });
      const childRef = await store.fork(seed, childId, ["cap-profile"]);
      const dropped = store.dropped.get(childRef) ?? [];
      store.cleanup();
      return dropped;
    } finally {
      process.env.HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    }
  }

  it("runs verify commands in a non-login shell by default, so the user's login profile does not change the verdict", async () => {
    expect(await forkWithProfileHome("alpha-child-nonlogin")).toEqual([]);
  });

  it("runs verify commands in a login shell with loginShell: true", async () => {
    expect(await forkWithProfileHome("alpha-child-login", true)).toEqual(["cap-profile"]);
  });
});
