import { afterEach, expect, it } from "vitest";
import { spawnCapped } from "./exec.js";

const cleanupPids = new Set<number>();

afterEach(() => {
  for (const pid of cleanupPids) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // The process group may already have exited.
    }
  }
  cleanupPids.clear();
});

it.each(["sleep 60 > /dev/null 2>&1 &", "sleep 60 &"])(
  "settles on the foreground shell exit for %s",
  async (script) => {
    if (process.platform === "win32") return;

    let pid: number | undefined;
    const cleanupTimer = setTimeout(() => {
      if (pid !== undefined) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // The process group may already have exited.
        }
      }
    }, 3_000);

    const startedAt = performance.now();
    try {
      const result = await spawnCapped({
        command: "/bin/sh",
        args: ["-c", script],
        cwd: process.cwd(),
        timeoutMs: 2_000,
        maxOutputBytes: 1_024,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        onSpawned: (spawnedPid) => {
          pid = spawnedPid;
          cleanupPids.add(spawnedPid);
          return () => {};
        },
      });

      expect(performance.now() - startedAt).toBeLessThan(1_000);
      expect(result).toMatchObject({ exitCode: 0, timedOut: false, stdout: "", stderr: "" });
    } finally {
      clearTimeout(cleanupTimer);
      if (pid !== undefined) cleanupPids.add(pid);
    }
  },
);
