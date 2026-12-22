// dispose() ends the whole session with the real driver and kernel: the supervisor, the kernel and every job started
// through the session are gone when it returns. Runs only where python3 is installed (POSIX).
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox, type JsonObject, type ToolDefinition } from "@omega/core";
import { createPythonSessionController } from "./python-session.js";

const noPython =
  process.platform === "win32" ||
  (() => {
    try {
      execFileSync("python3", ["--version"]);
      return false;
    } catch {
      return true;
    }
  })();
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Context = Parameters<ToolDefinition["execute"]>[1];
const call = async (tool: ToolDefinition, input: JsonObject): Promise<JsonObject> =>
  (await tool.execute(input, {} as Context)) as JsonObject;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function gone(pids: readonly number[]): Promise<boolean> {
  for (let tries = 0; tries < 50; tries += 1) {
    if (pids.every((pid) => !alive(pid))) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

describe("python_session dispose", () => {
  it.skipIf(noPython)(
    "stops the supervisor, the kernel and every started job",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "omega-py-dispose-"));
      roots.push(root);
      const controller = createPythonSessionController({
        sandbox: new LocalSandbox({ mode: "local", root, inheritEnv: true }),
        allowLocalSandbox: true,
      });
      const pids: number[] = [];
      try {
        const cell = await call(controller.tool, {
          op: "exec",
          code: "import os\nprint(os.getpid(), os.getppid())",
        });
        expect(cell).toMatchObject({ ok: true });
        pids.push(...String(cell.stdout).trim().split(/\s+/).map(Number));
        const job = await call(controller.tool, {
          op: "start",
          command: "echo $$; exec sleep 1000",
        });
        expect(job).toMatchObject({ ok: true });
        let output: JsonObject = {};
        for (let tries = 0; tries < 50 && !/^\d+/.test(String(output.text ?? "")); tries += 1) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          output = await call(controller.tool, { op: "output", handle: String(job.handle) });
        }
        pids.push(Number.parseInt(String(output.text), 10));
        expect(pids).toHaveLength(3);
        expect(pids.every((pid) => Number.isInteger(pid) && pid > 1 && alive(pid))).toBe(true);
      } finally {
        await controller.dispose();
      }
      const stopped = await gone(pids);
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
      expect(stopped, "kernel, supervisor and job must not outlive dispose()").toBe(true);
    },
    30_000,
  );
});
