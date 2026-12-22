import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LIVE_SESSION_PROTOCOL, formatLiveSessions, listConcurrentLiveSessions, listLiveSessions, liveSessionsDir, registerLiveSession } from "./live-sessions.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function env(): NodeJS.ProcessEnv {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-live-sessions-"));
  roots.push(root);
  return { HOME: root, OMEGA_HOME: path.join(root, "omega") };
}

describe("live sessions registry", () => {
  it("lists running chats with state, cost and pending approvals, and forgets one when it closes", () => {
    const e = env();
    const first = registerLiveSession({ sessionId: "chat-a", workspace: "/work/a", surface: "fullscreen", env: e, pid: process.pid });
    first.update({ state: "working", costUsd: 0.0123, costPriced: true });
    first.approval(1);
    const listed = listLiveSessions({ env: e });
    expect(listed).toEqual([expect.objectContaining({
      pid: process.pid, sessionId: "chat-a", workspace: path.resolve("/work/a"), surface: "fullscreen",
      state: "waiting-approval", costUsd: 0.0123, costPriced: true, pendingApprovals: 1
    })]);
    const table = formatLiveSessions(listed, { currentPid: process.pid });
    expect(table).toContain("waiting-approval");
    expect(table).toContain("$0.0123");
    expect(table).toContain("1 waiting");
    expect(table).toContain("* this chat");
    first.approval(-1);
    first.update({ state: "idle" });
    expect(listLiveSessions({ env: e })[0]).toMatchObject({ state: "idle", pendingApprovals: 0 });
    first.close();
    expect(existsSync(first.file)).toBe(false);
    expect(listLiveSessions({ env: e })).toEqual([]);
    expect(formatLiveSessions([])).toBe("No Omega chat sessions are running on this machine.\n");
  });

  it("drops and deletes an entry whose process is gone (a crashed chat)", () => {
    const e = env();
    const dir = liveSessionsDir(e);
    mkdirSync(dir, { recursive: true });
    const deadPid = 999_999_9;
    const stale = path.join(dir, `${deadPid}.json`);
    writeFileSync(stale, JSON.stringify({ protocol: LIVE_SESSION_PROTOCOL, pid: deadPid, sessionId: "gone", workspace: "/w", surface: "line", startedAt: "2026-12-14T00:00:00.000Z", updatedAt: "", state: "idle", costUsd: 0, costPriced: false, pendingApprovals: 0 }));
    writeFileSync(path.join(dir, "12.json"), "{broken");
    const alive = registerLiveSession({ sessionId: "chat-live", workspace: "/w2", surface: "line", env: e, pid: 4242 });
    const listed = listLiveSessions({ env: e, isAlive: (pid) => pid === 4242 });
    expect(listed.map((entry) => entry.sessionId)).toEqual(["chat-live"]);
    expect(existsSync(stale)).toBe(false);
    alive.close();
  });

  it("finds another live chat in the same checkout but ignores worktrees and this process", () => {
    const e = env();
    const workspace = path.join(e.OMEGA_HOME!, "checkout");
    const foreignPid = process.pid + 10_000;
    const sameCheckout = registerLiveSession({ sessionId: "chat-same", workspace, surface: "line", env: e, pid: foreignPid });
    const worktreePath = path.join(workspace, ".omega", "worktrees", "lane-a");
    const worktree = registerLiveSession({ sessionId: "chat-worktree", workspace: worktreePath, surface: "fullscreen", env: e, pid: foreignPid + 1 });
    const own = registerLiveSession({ sessionId: "chat-own", workspace, surface: "line", env: e, pid: process.pid });

    const conflicts = listConcurrentLiveSessions(workspace, { env: e, isAlive: () => true });
    const worktreeConflicts = listConcurrentLiveSessions(worktreePath, { env: e, isAlive: () => true });

    expect(conflicts.map((entry) => entry.sessionId)).toEqual(["chat-same"]);
    expect(worktreeConflicts).toEqual([]);
    sameCheckout.close();
    worktree.close();
    own.close();
  });
});
