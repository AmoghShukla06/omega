// One live harness per root (known issue "Two harnesses on one root directory are untested"): a root
// held by another live process, by another host or by an open harness of this process is refused at
// boot. A lock left by a dead process, or by an earlier process that had this same pid (a container
// restarting node as PID 1), is taken over, and `rootLock` offers an explicit take-over and an opt-out.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { createHarnessOs, HarnessOsError } from "./harness-os-runtime.js";
import { defineHarness } from "./harness-os-sdk.js";
import { readProcessStart } from "./harness-os/runtime/process-owner.js";
import { acquireRootLock, HARNESS_ROOT_LOCK_FILE } from "./harness-os/runtime/root-lock.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function scratchDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-root-lock-"));
  dirs.push(dir);
  return dir;
}
function writeLock(rootDir: string, pid: number, host = hostname(), extra: Record<string, string> = {}): void {
  writeFileSync(path.join(rootDir, HARNESS_ROOT_LOCK_FILE), JSON.stringify({ pid, hostname: host, acquiredAt: "x", ...extra }));
}
function lockOwner(rootDir: string): { pid: number; instanceId?: string } {
  return JSON.parse(readFileSync(path.join(rootDir, HARNESS_ROOT_LOCK_FILE), "utf8")) as { pid: number; instanceId?: string };
}
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  return Number(child.stdout);
}

describe("harness root lock", () => {
  it("refuses a root held by another live process", () => {
    const rootDir = scratchDir();
    writeLock(rootDir, process.ppid); // the test runner's parent: alive, and not us
    let caught: unknown;
    try {
      createHarnessOs({ rootDir });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HarnessOsError);
    expect((caught as HarnessOsError).code).toBe("invalid_options");
    expect((caught as Error).message).toMatch(/is locked by pid \d+/);
  });

  it("refuses a root locked from another host", () => {
    const rootDir = scratchDir();
    writeLock(rootDir, process.pid + 1, "some-other-host");
    expect(() => createHarnessOs({ rootDir })).toThrow(/some-other-host/);
  });

  it("takes over a lock left by a process that died", () => {
    const rootDir = scratchDir();
    writeLock(rootDir, deadPid());
    const os = createHarnessOs({ rootDir });
    expect(os.durable).toBe(true);
    os.close();
  });

  it("refuses another live harness in the same process, and close() releases the lock", () => {
    const rootDir = scratchDir();
    const first = createHarnessOs({ rootDir });
    expect(existsSync(path.join(rootDir, HARNESS_ROOT_LOCK_FILE))).toBe(true);
    try {
      expect(() => createHarnessOs({ rootDir })).toThrow(/locked/);
    } finally {
      first.close();
    }
    expect(existsSync(path.join(rootDir, HARNESS_ROOT_LOCK_FILE))).toBe(false);
    const second = createHarnessOs({ rootDir });
    second.close();
  });

  it("takes over a lock an earlier process with this same pid left (a container restart)", () => {
    const rootDir = scratchDir();
    writeLock(rootDir, process.pid); // the lock format before instance ids: pid and host only
    const os = createHarnessOs({ rootDir });
    expect(lockOwner(rootDir).pid).toBe(process.pid);
    os.close();
    writeLock(rootDir, process.pid, hostname(), { instanceId: "an-earlier-incarnation" });
    const again = createHarnessOs({ rootDir });
    expect(lockOwner(rootDir).instanceId).not.toBe("an-earlier-incarnation");
    again.close();
    expect(existsSync(path.join(rootDir, HARNESS_ROOT_LOCK_FILE))).toBe(false);
  });

  it("refuses a same-pid lock only when the process start proves it is this very process", () => {
    const rootDir = scratchDir();
    const probe = { processStart: () => "boot-1:500" };
    writeLock(rootDir, process.pid, hostname(), { instanceId: "another-module-copy", processStart: "boot-1:500" });
    expect(() => acquireRootLock(rootDir, {}, probe)).toThrow(/is locked by pid/);
    writeLock(rootDir, process.pid, hostname(), { instanceId: "another-module-copy", processStart: "boot-1:400" });
    acquireRootLock(rootDir, {}, probe).release();
  });

  it("does not mistake a reused pid for the owner", () => {
    const rootDir = scratchDir();
    writeLock(rootDir, process.ppid, hostname(), { processStart: "boot-1:100" });
    const probe = { processStart: (pid: number) => (pid === process.ppid ? "boot-1:900" : "boot-1:1000") };
    acquireRootLock(rootDir, {}, probe).release();
    writeLock(rootDir, process.ppid, hostname(), { processStart: "boot-1:900" });
    expect(() => acquireRootLock(rootDir, {}, probe)).toThrow(/is locked by pid/);
  });

  it("rootLock: { takeOver: true } takes over a lock from another host or a live process", async () => {
    const rootDir = scratchDir();
    writeLock(rootDir, 4242, "recreated-pod-0");
    expect(() => createHarnessOs({ rootDir })).toThrow(/rootLock: \{ takeOver: true \}/);
    const os = createHarnessOs({ rootDir, rootLock: { takeOver: true } });
    expect(lockOwner(rootDir).pid).toBe(process.pid);
    os.close();

    writeLock(rootDir, process.ppid);
    const harness = await defineHarness({ name: "takeover", rootDir, rootLock: { takeOver: true }, sandbox: "local" }).start();
    expect(lockOwner(rootDir).pid).toBe(process.pid);
    await harness.stop();
  });

  it("never takes over a root this process has open, even with takeOver", () => {
    const rootDir = scratchDir();
    const first = createHarnessOs({ rootDir });
    try {
      expect(() => createHarnessOs({ rootDir, rootLock: { takeOver: true } })).toThrow(/this process has open/);
    } finally {
      first.close();
    }
  });

  it("release() leaves a lock that another owner took over", () => {
    const rootDir = scratchDir();
    const lock = acquireRootLock(rootDir);
    writeLock(rootDir, process.pid, hostname(), { instanceId: "took-it-over" });
    lock.release();
    expect(lockOwner(rootDir).instanceId).toBe("took-it-over");
  });

  it.skipIf(process.platform !== "linux")("records the process start from /proc on Linux", () => {
    const start = readProcessStart(process.pid);
    expect(start).toMatch(/^.+:\d+$/);
    expect(readProcessStart(process.pid)).toBe(start);
    expect(readProcessStart(deadPid())).toBeUndefined();
  });

  it("rootLock: false takes no lock", () => {
    const rootDir = scratchDir();
    writeLock(rootDir, 4242, "some-other-host");
    const os = createHarnessOs({ rootDir, rootLock: false });
    expect(lockOwner(rootDir).pid).toBe(4242); // untouched
    os.close();
    expect(lockOwner(rootDir).pid).toBe(4242);
  });

  it("refuses a malformed rootLock option", () => {
    expect(() => createHarnessOs({ rootDir: scratchDir(), rootLock: "on" as never })).toThrow(/rootLock must be false/);
    expect(() => defineHarness({ name: "bad", rootLock: { takeOver: "yes" } as never, sandbox: "local" })).toThrow(/config.rootLock/);
  });

  it("a non-durable harness takes no lock", () => {
    const os = createHarnessOs({});
    expect(os.durable).toBe(false);
    os.close();
  });

  it("releases the lock if runtime construction fails", () => {
    const rootDir = scratchDir();
    const artifactPath = path.join(rootDir, "artifacts");
    writeFileSync(artifactPath, "not a directory");
    expect(() => createHarnessOs({ rootDir })).toThrow();
    expect(existsSync(path.join(rootDir, HARNESS_ROOT_LOCK_FILE))).toBe(false);
    rmSync(artifactPath);
    const os = createHarnessOs({ rootDir });
    os.close();
  });

  it("releases the root when SDK boot fails after creating the runtime", async () => {
    const rootDir = scratchDir();
    const boot = defineHarness({ name: "bad", rootDir, oracles: [{
      id: "bad-oracle", kind: "unknown" as never, trustTier: "strong", run: async () => ({ checks: [] })
    }],
    sandbox: "local" });
    await expect(boot.start()).rejects.toThrow(/oracle kind/);
    const harness = await defineHarness({ name: "retry", rootDir, sandbox: "local" }).start();
    await harness.stop();
    expect(existsSync(path.join(rootDir, HARNESS_ROOT_LOCK_FILE))).toBe(false);
  });
});
