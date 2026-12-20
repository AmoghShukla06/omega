import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverManagedWorktrees, worktreeCommand } from "./worktree-command.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function repo(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-worktree-command-")));
  roots.push(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "user.name", "Fixture");
  writeFileSync(path.join(root, "README.md"), "hello\n");
  git("add", "README.md");
  git("commit", "-q", "-m", "init");
  return root;
}

function capture() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: {
        write: (text: string) => {
          stdout += text;
          return true;
        },
      },
      stderr: {
        write: (text: string) => {
          stderr += text;
          return true;
        },
      },
    },
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

describe("omega worktree", () => {
  it("lists only Omega chat worktrees with size, age and dirty state", async () => {
    const root = repo();
    execFileSync("git", [
      "-C",
      root,
      "worktree",
      "add",
      "-q",
      "-b",
      "omega/worktree/clean",
      path.join(root, ".omega/worktrees/clean"),
    ]);
    execFileSync("git", [
      "-C",
      root,
      "worktree",
      "add",
      "-q",
      "-b",
      "other",
      path.join(root, "other"),
    ]);
    writeFileSync(path.join(root, ".omega/worktrees/clean", "new.txt"), "dirty\n");

    const result = await discoverManagedWorktrees(root);
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.worktrees).toHaveLength(1);
    expect(result.worktrees[0]).toMatchObject({
      name: "clean",
      branch: "omega/worktree/clean",
      dirty: true,
    });
    expect(result.worktrees[0]!.sizeBytes).toBeGreaterThan(0);

    const output = capture();
    expect(await worktreeCommand(["list", "--workspace", root], output.io)).toBe(0);
    expect(output.stdout()).toContain("clean");
    expect(output.stdout()).toContain("dirty");
    expect(output.stdout()).toContain(".omega/worktrees/clean");
    expect(output.stdout()).not.toContain("other");
  });

  it("refuses dirty pruning without --force and removes a clean checkout", async () => {
    const root = repo();
    const cleanPath = path.join(root, ".omega/worktrees/clean");
    const dirtyPath = path.join(root, ".omega/worktrees/dirty");
    execFileSync("git", [
      "-C",
      root,
      "worktree",
      "add",
      "-q",
      "-b",
      "omega/worktree/clean",
      cleanPath,
    ]);
    execFileSync("git", [
      "-C",
      root,
      "worktree",
      "add",
      "-q",
      "-b",
      "omega/worktree/dirty",
      dirtyPath,
    ]);
    writeFileSync(path.join(dirtyPath, "uncommitted.txt"), "keep me\n");

    const refused = capture();
    expect(await worktreeCommand(["prune", "dirty", "--workspace", root], refused.io)).toBe(2);
    expect(refused.stderr()).toContain("Refusing to remove dirty worktree");
    expect(existsSync(dirtyPath)).toBe(true);

    const removed = capture();
    expect(await worktreeCommand(["prune", "clean", "--workspace", root], removed.io)).toBe(0);
    expect(existsSync(cleanPath)).toBe(false);
    expect(removed.stdout()).toContain("Removed clean");
  });

  it("requires explicit force for --all and supports machine-readable output", async () => {
    const root = repo();
    const dirtyPath = path.join(root, ".omega/worktrees/dirty");
    execFileSync("git", [
      "-C",
      root,
      "worktree",
      "add",
      "-q",
      "-b",
      "omega/worktree/dirty",
      dirtyPath,
    ]);
    writeFileSync(path.join(dirtyPath, "uncommitted.txt"), "keep me\n");

    const refused = capture();
    expect(
      await worktreeCommand(["prune", "--all", "--workspace", root, "--json"], refused.io),
    ).toBe(2);
    expect(existsSync(dirtyPath)).toBe(true);

    const forced = capture();
    expect(
      await worktreeCommand(
        ["prune", "--all", "--workspace", root, "--force", "--json"],
        forced.io,
      ),
    ).toBe(0);
    expect(existsSync(dirtyPath)).toBe(false);
    expect(JSON.parse(forced.stdout())).toMatchObject({
      removed: [{ name: "dirty", dirty: true }],
      failed: [],
    });
  });

  it("prints help without touching git", async () => {
    const output = capture();
    expect(await worktreeCommand(["--help"], output.io)).toBe(0);
    expect(output.stdout()).toContain("omega worktree list");
    expect(output.stdout()).toContain("omega worktree prune");
  });
});
