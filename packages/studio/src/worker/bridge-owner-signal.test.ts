import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { startBridgeProcess } from "@omega/studio-adapter-bridge";

vi.mock("node:child_process", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:child_process")>()), spawn: vi.fn(() => Object.assign(new EventEmitter(), { pid: 12345 })) }));
describe.skipIf(process.env["OMEGA_CLOUD_PROCESS_TESTS"] === undefined || process.platform !== "linux")("bridge group signal failures", () => {
  for (const event of ["settle", "owner-exit"] as const) it(`R13-ORPHAN-F4 ${event} tolerates EPERM and resolves exited`, async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-group-eperm-"));
    const before = new Set(process.listeners("exit"));
    vi.mocked(spawn).mockClear();
    const bridge = await startBridgeProcess({ command: { argv: [process.execPath], cwd: root, env: [] }, root, dataDir: root, environment: {} });
    const child = vi.mocked(spawn).mock.results[0]!.value;
    const kill = vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("denied"), { code: "EPERM" }); });
    try {
      if (event === "owner-exit") expect(() => process.listeners("exit").find((listener) => !before.has(listener))!(0)).not.toThrow();
      expect(() => child.emit("close", 0, null)).not.toThrow();
      await expect(bridge.exited).resolves.toEqual({ code: 0, signal: null });
      expect(kill).toHaveBeenCalledWith(-12345, "SIGKILL");
    } finally {
      kill.mockImplementation(() => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
      child.emit("error", new Error("cleanup"));
      kill.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
