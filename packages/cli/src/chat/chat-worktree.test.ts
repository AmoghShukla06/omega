import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chatWorktreeArg, prepareChatWorktree, validChatWorktreeName, withoutWorktreeAndWorkspaceArgs } from "./chat-worktree.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function repo(): string {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-chat-worktree-")));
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

describe("omega chat --worktree", () => {
  it("makes the named worktree on first use and reopens it after", async () => {
    const root = repo();
    const first = await prepareChatWorktree({ workspaceRoot: root, name: "fix-login" });
    expect(first).toMatchObject({ ok: true, created: true, branch: "omega/worktree/fix-login", path: path.join(root, ".omega", "worktrees", "fix-login") });
    expect(existsSync(path.join(root, ".omega", "worktrees", "fix-login", "README.md"))).toBe(true);
    const again = await prepareChatWorktree({ workspaceRoot: root, name: "fix-login" });
    expect(again).toMatchObject({ ok: true, created: false, branch: "omega/worktree/fix-login" });
    // From inside the worktree the same name resolves to the same checkout.
    const inside = await prepareChatWorktree({ workspaceRoot: path.join(root, ".omega", "worktrees", "fix-login"), name: "fix-login" });
    expect(inside).toMatchObject({ ok: true, created: false, path: path.join(root, ".omega", "worktrees", "fix-login") });
  });

  it("uses a configured external root and refuses roots outside its allow list", async () => {
    const root = repo();
    const parent = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-chat-worktree-root-")));
    roots.push(parent);
    const allowed = path.join(parent, "allowed");
    const made = await prepareChatWorktree({
      workspaceRoot: root,
      name: "external",
      location: { root: allowed, allowedRoots: [parent] }
    });
    expect(made).toMatchObject({ ok: true, path: path.join(allowed, "external") });
    expect(existsSync(path.join(allowed, "external", "README.md"))).toBe(true);
    expect(await prepareChatWorktree({
      workspaceRoot: root,
      name: "blocked",
      location: { root: path.join(parent, "other"), allowedRoots: [allowed] }
    })).toMatchObject({ ok: false, reason: expect.stringContaining("outside the allowed roots") });
  });

  it("keeps the new checkout out of the main repo's git status and never makes one through a linked .omega", async () => {
    const root = repo();
    const made = await prepareChatWorktree({ workspaceRoot: root, name: "clean" });
    expect(made).toMatchObject({ ok: true, created: true });
    expect(existsSync(path.join(root, ".omega", ".gitignore"))).toBe(true);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" })).toBe("");

    const linked = repo();
    const elsewhere = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-chat-worktree-elsewhere-")));
    roots.push(elsewhere);
    symlinkSync(elsewhere, path.join(linked, ".omega"));
    expect(await prepareChatWorktree({ workspaceRoot: linked, name: "x" })).toMatchObject({ ok: false, reason: expect.stringContaining("not a plain folder") });
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it("refuses a bad name and a folder outside git", async () => {
    expect(validChatWorktreeName("ok_name-1.2")).toBe(true);
    for (const bad of ["", "../x", ".hidden", "a/b", "x.lock"]) expect(validChatWorktreeName(bad)).toBe(false);
    const root = repo();
    expect(await prepareChatWorktree({ workspaceRoot: root, name: "../escape" })).toMatchObject({ ok: false });
    const plain = mkdtempSync(path.join(os.tmpdir(), "omega-chat-worktree-plain-"));
    roots.push(plain);
    expect(await prepareChatWorktree({ workspaceRoot: plain, name: "x" })).toMatchObject({ ok: false, reason: expect.stringContaining("not inside a git repository") });
  });

  it("reads the flag and swaps it for --workspace", () => {
    expect(chatWorktreeArg(["--model", "m", "--worktree", "w1"])).toEqual({ present: true, value: "w1" });
    expect(chatWorktreeArg(["--worktree=w2"])).toEqual({ present: true, value: "w2" });
    expect(chatWorktreeArg(["--worktree"])).toEqual({ present: true });
    expect(chatWorktreeArg(["--model", "m"])).toEqual({ present: false });
    expect(withoutWorktreeAndWorkspaceArgs(["--worktree", "w", "--workspace", "/a", "--model", "m", "--workspace=/b"])).toEqual(["--model", "m"]);
  });
});
