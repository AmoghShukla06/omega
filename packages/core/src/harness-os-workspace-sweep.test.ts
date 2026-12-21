// A killed agent process's workspace is removed at the next harness start on the same rootDir
// (known issue "A killed agent process leaves its workspace behind"). A real child process is
// SIGKILLed inside `main`, so its `finally` never runs. An entry an earlier process with this same pid
// left (a container restarting node as PID 1) is an orphan too; a process still running is not.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { defineHarness } from "./harness-os-sdk.js";
import { createLocalSandboxProvider, type SandboxProvider, type SandboxWorkspace } from "./harness-os-sandbox.js";
import { recordProcessWorkspace, sweepOrphanWorkspaces } from "./harness-os/sdk/workspace-ledger.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(HERE, "harness-os-workspace-sweep.child.ts");
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function scratchDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-workspace-sweep-"));
  dirs.push(dir);
  return dir;
}
/** Write a ledger entry as another process (an earlier incarnation, a dead one, another host) would. */
function writeEntry(rootDir: string, processId: string, workspace: SandboxWorkspace, owner: Record<string, unknown>): void {
  const dir = path.join(rootDir, "sdk", "process-workspaces");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${processId}.json`), JSON.stringify({ ...owner, processId, workspace }));
}
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  return Number(child.stdout);
}

describe.skipIf(process.platform === "win32")("orphan workspace sweep", () => {
  it("removes the workspace of a SIGKILLed agent process when the harness restarts", async () => {
    const rootDir = scratchDir();
    const baseDir = path.join(scratchDir(), "sandboxes");
    const child = spawnSync(process.execPath, ["--import", "tsx", CHILD, rootDir, baseDir], { cwd: HERE, encoding: "utf8" });
    expect(child.signal).toBe("SIGKILL");
    const workspaceRoot = child.stdout.trim();
    expect(workspaceRoot.length).toBeGreaterThan(0);
    expect(existsSync(workspaceRoot)).toBe(true); // left behind by the kill

    const harness = await defineHarness({ name: "reboot", rootDir, sandboxOptions: { baseDir }, sandbox: "local" }).start();
    expect(existsSync(workspaceRoot)).toBe(false);
    expect(readdirSync(path.join(rootDir, "sdk", "process-workspaces"))).toEqual([]);
    await harness.stop();
  }, 60_000);

  it("never touches the workspace of a running process, here or in another live process", async () => {
    const rootDir = scratchDir();
    const provider = createLocalSandboxProvider({ baseDir: path.join(scratchDir(), "sandboxes") });
    const mine = await provider.createWorkspace({ label: "mine" });
    expect(recordProcessWorkspace(rootDir, "proc-live", mine, provider)).toBe(true);
    const theirs = await provider.createWorkspace({ label: "theirs" });
    writeEntry(rootDir, "proc-other", theirs, { pid: process.ppid, hostname: hostname() });
    const sweep = await sweepOrphanWorkspaces(rootDir, provider);
    expect(sweep.removed).toEqual([]);
    expect(existsSync(mine.rootDir)).toBe(true);
    expect(existsSync(theirs.rootDir)).toBe(true);
    // The same entry under a dead owner is recovered.
    writeEntry(rootDir, "proc-other", theirs, { pid: deadPid(), hostname: hostname() });
    expect((await sweepOrphanWorkspaces(rootDir, provider)).removed).toEqual([theirs.id]);
    expect(existsSync(theirs.rootDir)).toBe(false);
  });

  it("removes the workspace an earlier process with this same pid left (a container restart)", async () => {
    const rootDir = scratchDir();
    const provider = createLocalSandboxProvider({ baseDir: path.join(scratchDir(), "sandboxes") });
    const legacy = await provider.createWorkspace({ label: "legacy" });
    writeEntry(rootDir, "proc-legacy", legacy, { pid: process.pid }); // the entry format before instance ids
    const earlier = await provider.createWorkspace({ label: "earlier" });
    writeEntry(rootDir, "proc-earlier", earlier, { pid: process.pid, hostname: hostname(), instanceId: "earlier" });
    const sweep = await sweepOrphanWorkspaces(rootDir, provider);
    expect([...sweep.removed].sort()).toEqual([legacy.id, earlier.id].sort());
    expect(existsSync(legacy.rootDir)).toBe(false);
    expect(existsSync(earlier.rootDir)).toBe(false);
    expect(readdirSync(path.join(rootDir, "sdk", "process-workspaces"))).toEqual([]);
  });

  it("removes another host's entries only while the root lock is held", async () => {
    const rootDir = scratchDir();
    const provider = createLocalSandboxProvider({ baseDir: path.join(scratchDir(), "sandboxes") });
    const workspace = await provider.createWorkspace({ label: "old-pod" });
    writeEntry(rootDir, "proc-pod", workspace, { pid: 7, hostname: "recreated-pod-0" });
    expect((await sweepOrphanWorkspaces(rootDir, provider, { rootLocked: false })).removed).toEqual([]);
    expect(existsSync(workspace.rootDir)).toBe(true);
    expect((await sweepOrphanWorkspaces(rootDir, provider)).removed).toEqual([workspace.id]);
    expect(existsSync(workspace.rootDir)).toBe(false);
  });

  it("an in-process reopen keeps the workspace of a process the closed harness still runs", async () => {
    const rootDir = scratchDir();
    const sandboxOptions = { baseDir: path.join(scratchDir(), "sandboxes") };
    const first = await defineHarness({ name: "first", rootDir, sandboxOptions, sandbox: "local" }).start();
    let release!: () => void;
    let workspaceRoot = "";
    let finished = false;
    const running = new Promise<void>((resolve) => {
      void first
        .defineAgentProcess({
          name: "outlives-its-harness",
          main: async (ctx) => {
            workspaceRoot = ctx.workspace.rootDir;
            resolve();
            await new Promise<void>((done) => (release = done));
          }
        })
        .start()
        .then(() => (finished = true));
    });
    await running;
    // stop() would wait for the running process before releasing the root; closing the runtime
    // releases it at once, leaving the process running when the next harness boots.
    first.os.close();
    const second = await defineHarness({ name: "second", rootDir, sandboxOptions, sandbox: "local" }).start();
    expect(existsSync(workspaceRoot)).toBe(true);
    release();
    await expect.poll(() => finished).toBe(true);
    expect(existsSync(workspaceRoot)).toBe(false);
    await first.stop();
    await second.stop();
  });

  it("records no entry for a provider that cannot recover cleanup", async () => {
    const rootDir = scratchDir();
    const local = createLocalSandboxProvider({ baseDir: path.join(scratchDir(), "sandboxes") });
    const plain: SandboxProvider = {
      kind: "plain",
      createWorkspace: (spec) => local.createWorkspace(spec),
      exec: (workspace, input) => local.exec(workspace, input),
      collectArtifacts: (workspace, patterns, fs) => local.collectArtifacts(workspace, patterns, fs),
      destroyWorkspace: (workspace) => local.destroyWorkspace(workspace)
    };
    const harness = await defineHarness({ name: "plain", rootDir, sandbox: plain }).start();
    const dir = path.join(rootDir, "sdk", "process-workspaces");
    const seen = await harness.defineAgentProcess({ name: "p", main: async () => (existsSync(dir) ? readdirSync(dir) : []) }).start();
    expect(seen.value).toEqual([]);
    await harness.stop();
  });

  it("a normal run leaves no ledger entry", async () => {
    const rootDir = scratchDir();
    const harness = await defineHarness({ name: "tidy", rootDir, sandboxOptions: { baseDir: path.join(scratchDir(), "s") }, sandbox: "local" }).start();
    await harness.defineAgentProcess({ name: "quick", main: async () => "ok" }).start();
    const dir = path.join(rootDir, "sdk", "process-workspaces");
    expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
    await harness.stop();
  });

  it("refuses cleanup of a recorded workspace outside the configured sandbox base", async () => {
    const rootDir = scratchDir();
    const outside = createLocalSandboxProvider({ baseDir: path.join(scratchDir(), "other") });
    const workspace = await outside.createWorkspace();
    writeEntry(rootDir, "proc-foreign", workspace, { pid: deadPid(), hostname: hostname() });
    const provider = createLocalSandboxProvider({ baseDir: path.join(scratchDir(), "owned") });
    try {
      const sweep = await sweepOrphanWorkspaces(rootDir, provider);
      expect(sweep.removed).toEqual([]);
      expect(sweep.failed).toHaveLength(1);
      expect(existsSync(workspace.rootDir)).toBe(true);
    } finally {
      await outside.destroyWorkspace(workspace);
    }
  });
});
