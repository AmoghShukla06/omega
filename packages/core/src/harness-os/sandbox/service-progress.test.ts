import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { LocalServiceManager } from "./service.js";
import { probeReachable } from "./service-support.js";

describe("service startup progress", () => {
  it("reports elapsed and remaining readiness time while a port is unavailable", async () => {
    const progress: { elapsedMs: number; remainingMs: number }[] = [];
    const result = await probeReachable({
      host: "127.0.0.1",
      port: 1,
      protocol: "tcp",
      timeoutMs: 40,
      onProgress: (update) => progress.push(update),
    });

    expect(result.reachable).toBe(false);
    expect(progress.length).toBeGreaterThanOrEqual(2);
    expect(progress[0]?.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(progress[0]?.remainingMs).toBeLessThanOrEqual(40);
    expect(progress.at(-1)?.remainingMs).toBe(0);
    expect(progress.every((update) => update.elapsedMs >= 0 && update.remainingMs >= 0)).toBe(true);
  });

  it("ignores a progress consumer failure", async () => {
    await expect(
      probeReachable({
        host: "127.0.0.1",
        port: 1,
        protocol: "tcp",
        timeoutMs: 1,
        onProgress: () => {
          throw new Error("render failed");
        },
      }),
    ).resolves.toMatchObject({ reachable: false });
  });

  it("reports the last readiness stage when a local service times out", async () => {
    const rootDir = await mkdtemp(`${tmpdir()}/omega-service-progress-`);
    const progress: string[] = [];
    const manager = new LocalServiceManager("local");
    const workspace = {
      id: "workspace-progress",
      rootDir,
      providerId: "provider-progress",
      createdAt: new Date().toISOString(),
    };
    try {
      await expect(
        manager.startService(workspace, rootDir, {
          id: "web",
          command: process.execPath,
          argv: ["-e", "setInterval(() => {}, 1000)"],
          ports: [{ containerPort: 1 }],
          readinessTimeoutMs: 20,
          onProgress: (update) => progress.push(update.stage),
        }),
      ).rejects.toMatchObject({
        code: "service_unreachable",
        message: expect.stringContaining("timed out at waiting_for_port"),
      });
      expect(progress).toEqual(
        expect.arrayContaining(["starting", "waiting_for_port", "timed_out"]),
      );
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });
});
