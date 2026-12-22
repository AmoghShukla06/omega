import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { afterAll, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("LocalSandbox async orphan reaper scale & detached-daemon safety", () => {
  it("reaps a setsid daemon spawned inside an external shell script (sh start.sh)", async () => {
    if (process.platform === "win32") return;
    const root = makeTempDir("omega-reap-sh-");
    const pidFile = path.join(root, "daemon.pid");
    const scriptPath = path.join(root, "start.sh");
    writeFileSync(
      scriptPath,
      `#!/bin/sh\nsetsid sleep 60 </dev/null >/dev/null 2>&1 &\necho $! > "${pidFile}"\n`,
      { mode: 0o755 },
    );

    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off" });
    const res = await sandbox.run({ command: "sh", args: [scriptPath], timeoutMs: 10_000 });
    expect(res.exitCode).toBe(0);
    const daemonPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(daemonPid) && daemonPid > 0).toBe(true);
    expect(isAlive(daemonPid)).toBe(true);

    try {
      await sandbox.dispose();
      // Allow kernel brief scheduling window to reap zombie after SIGKILL.
      for (let i = 0; i < 10 && isAlive(daemonPid); i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(isAlive(daemonPid)).toBe(false);
    } finally {
      try {
        process.kill(daemonPid, "SIGKILL");
      } catch {
        /* already dead */
      }
    }
  });

  it("reaps a detached close_fds=True daemon spawned from a python script (python3 worker.py)", async () => {
    if (process.platform === "win32") return;
    const root = makeTempDir("omega-reap-py-");
    const pidFile = path.join(root, "py-daemon.pid");
    const scriptPath = path.join(root, "worker.py");
    writeFileSync(
      scriptPath,
      [
        "import subprocess, pathlib",
        'p = subprocess.Popen(["sleep", "60"], start_new_session=True, close_fds=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)',
        `pathlib.Path(${JSON.stringify(pidFile)}).write_text(str(p.pid))`,
      ].join("\n") + "\n",
    );

    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off" });
    const res = await sandbox.run({ command: "python3", args: [scriptPath], timeoutMs: 10_000 });
    expect(res.exitCode).toBe(0);
    const daemonPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(daemonPid) && daemonPid > 0).toBe(true);
    expect(isAlive(daemonPid)).toBe(true);

    try {
      await sandbox.dispose();
      for (let i = 0; i < 10 && isAlive(daemonPid); i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(isAlive(daemonPid)).toBe(false);
    } finally {
      try {
        process.kill(daemonPid, "SIGKILL");
      } catch {
        /* already dead */
      }
    }
  });

  it("coalesces concurrent clean-exit disposes without blocking the event loop", async () => {
    if (process.platform === "win32") return;
    const root = makeTempDir("omega-reap-clean-");
    const sandboxes = Array.from(
      { length: 24 },
      () => new LocalSandbox({ mode: "local", root, confineShell: "off" }),
    );
    await Promise.all(sandboxes.map((sbx) => sbx.run({ command: "true", timeoutMs: 10_000 })));

    const monitor = monitorEventLoopDelay({ resolution: 1 });
    monitor.enable();
    await Promise.all(sandboxes.map((sbx) => sbx.dispose()));
    monitor.disable();
    const maxDelayMs = monitor.max / 1e6;
    expect(maxDelayMs).toBeLessThan(100);
  });
});
