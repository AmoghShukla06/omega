import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chatWorktreeArg, liveSessionsUsingCheckout, prepareChatWorktree, resolveGitStartPoint, validChatWorktreeName, withoutWorktreeAndWorkspaceArgs } from "./chat-worktree.js";
import { registerLiveSession } from "./live-sessions.js";

const TEST_TIMEOUT_MS = 30_000;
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
    if (first.ok) first.release();
    const again = await prepareChatWorktree({ workspaceRoot: root, name: "fix-login" });
    expect(again).toMatchObject({ ok: true, created: false, branch: "omega/worktree/fix-login" });
    if (again.ok) again.release();
    // From inside the worktree the same name resolves to the same checkout.
    const inside = await prepareChatWorktree({ workspaceRoot: path.join(root, ".omega", "worktrees", "fix-login"), name: "fix-login" });
    expect(inside).toMatchObject({ ok: true, created: false, path: path.join(root, ".omega", "worktrees", "fix-login") });
    if (inside.ok) inside.release();
  }, TEST_TIMEOUT_MS);

  it("detects a live chat using the primary checkout", async () => {
    const root = repo();
    const omegaHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-chat-live-home-")));
    roots.push(omegaHome);
    const live = registerLiveSession({ sessionId: "live", workspace: root, surface: "line", env: { OMEGA_HOME: omegaHome }, pid: process.pid });
    const active = await liveSessionsUsingCheckout({ workspaceRoot: root, env: { OMEGA_HOME: omegaHome }, currentPid: process.pid - 1 });
    expect(active).toEqual([expect.objectContaining({ workspace: root, pid: process.pid })]);
    live.close();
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
    if (made.ok) made.release();
  }, TEST_TIMEOUT_MS);

  it("takes the base ref, the branch and the session lock in a configured root too", async () => {
    const root = repo();
    execFileSync("git", ["branch", "feature/base"], { cwd: root, stdio: "pipe" });
    const location = { root: "trees", allowedRoots: ["."] };
    const made = await prepareChatWorktree({ workspaceRoot: root, name: "login", location, from: "feature/base", branch: "team/login" });
    expect(made).toMatchObject({ ok: true, created: true, baseRef: "feature/base", branch: "team/login", path: path.join(root, "trees", "login") });
    expect(await prepareChatWorktree({ workspaceRoot: root, name: "login", location })).toMatchObject({ ok: false, reason: expect.stringContaining("already in use") });
    if (made.ok) made.release();

    // A chat in that worktree does not use the primary checkout, though its folder is inside it.
    const omegaHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-chat-live-home-")));
    roots.push(omegaHome);
    const live = registerLiveSession({ sessionId: "live", workspace: path.join(root, "trees", "login"), surface: "line", env: { OMEGA_HOME: omegaHome }, pid: process.pid });
    expect(await liveSessionsUsingCheckout({ workspaceRoot: root, env: { OMEGA_HOME: omegaHome }, currentPid: process.pid - 1 })).toEqual([]);
    live.close();
  }, TEST_TIMEOUT_MS);

  it("starts from a selected ref on an independently named branch", async () => {
    const root = repo();
    execFileSync("git", ["branch", "feature/base"], { cwd: root, stdio: "pipe" });
    const made = await prepareChatWorktree({ workspaceRoot: root, name: "login", from: "feature/base", branch: "team/login" });
    expect(made).toMatchObject({ ok: true, created: true, baseRef: "feature/base", branch: "team/login" });
    expect(execFileSync("git", ["-C", path.join(root, ".omega", "worktrees", "login"), "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim()).toBe("team/login");
    if (made.ok) made.release();
  }, TEST_TIMEOUT_MS);

  it("refuses a base ref shaped like a refspec and never moves a local branch", async () => {
    const upstream = repo();
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-chat-worktree-clone-")));
    roots.push(root);
    execFileSync("git", ["clone", "-q", upstream, root], { stdio: "pipe" });
    const run = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.email=f@example.invalid", "-c", "user.name=F", ...args], { encoding: "utf8" }).trim();
    run("checkout", "-q", "-b", "feature");
    writeFileSync(path.join(root, "local.txt"), "local only\n");
    run("add", "local.txt");
    run("commit", "-q", "-m", "local");
    const featureHead = run("rev-parse", "feature");
    run("checkout", "-q", "-");

    for (const ref of ["+refs/heads/main:refs/heads/feature", "+refs/heads/master:refs/heads/feature", "a:b", "+main", "main..feature", "ma*n"]) {
      expect(await resolveGitStartPoint(root, ref)).toMatchObject({ ok: false });
    }
    expect(run("rev-parse", "feature")).toBe(featureHead);
  }, TEST_TIMEOUT_MS);

  it("blocks a second owner but permits an explicit shared session", async () => {
    const root = repo();
    const first = await prepareChatWorktree({ workspaceRoot: root, name: "shared-name" });
    expect(first).toMatchObject({ ok: true, created: true });
    const second = await prepareChatWorktree({ workspaceRoot: root, name: "shared-name" });
    expect(second).toMatchObject({ ok: false, reason: expect.stringContaining("already in use") });
    const shared = await prepareChatWorktree({ workspaceRoot: root, name: "shared-name", shared: true });
    expect(shared).toMatchObject({ ok: true, created: false });
    if (shared.ok) shared.release();
    if (first.ok) first.release();
    const afterRelease = await prepareChatWorktree({ workspaceRoot: root, name: "shared-name" });
    expect(afterRelease).toMatchObject({ ok: true, created: false });
    if (afterRelease.ok) afterRelease.release();
  }, TEST_TIMEOUT_MS);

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
  }, TEST_TIMEOUT_MS);

  it("refuses a bad name and a folder outside git", async () => {
    expect(validChatWorktreeName("ok_name-1.2")).toBe(true);
    for (const bad of ["", "../x", ".hidden", "a/b", "x.lock"]) expect(validChatWorktreeName(bad)).toBe(false);
    const root = repo();
    expect(await prepareChatWorktree({ workspaceRoot: root, name: "../escape" })).toMatchObject({ ok: false });
    const plain = mkdtempSync(path.join(os.tmpdir(), "omega-chat-worktree-plain-"));
    roots.push(plain);
    expect(await prepareChatWorktree({ workspaceRoot: plain, name: "x" })).toMatchObject({ ok: false, reason: expect.stringContaining("not inside a git repository") });
  }, TEST_TIMEOUT_MS);

  it("reads the flag and swaps it for --workspace", () => {
    expect(chatWorktreeArg(["--model", "m", "--worktree", "w1"])).toEqual({ present: true, value: "w1" });
    expect(chatWorktreeArg(["--worktree=w2"])).toEqual({ present: true, value: "w2" });
    expect(chatWorktreeArg(["--worktree"])).toEqual({ present: true });
    expect(chatWorktreeArg(["--model", "m"])).toEqual({ present: false });
    expect(withoutWorktreeAndWorkspaceArgs(["--worktree", "w", "--workspace", "/a", "--model", "m", "--workspace=/b"])).toEqual(["--model", "m"]);
  });
});
