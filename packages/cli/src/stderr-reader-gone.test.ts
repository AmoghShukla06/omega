import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

// A parent that closes the CLI's stderr pipe (an editor integration, a supervisor, `2>&1 | head` after it exits) made
// the next diagnostic write fail with EPIPE. Nothing handled it, so the process died with an uncaught exception and
// exit code 1, whatever the command's own result was. A closed stderr cannot show a stack trace, so these cases read
// the exit code and an uncaught-exception monitor preloaded into the child, which writes to a file.
const here = path.dirname(fileURLToPath(import.meta.url));
const bin = path.resolve(here, "..", "dist", "index.js");
const scratch = mkdtempSync(path.join(os.tmpdir(), "omega-stderr-gone-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const monitor = path.join(scratch, "monitor.mjs");
writeFileSync(
  monitor,
  [
    'import { appendFileSync } from "node:fs";',
    'process.on("uncaughtExceptionMonitor", (error) => { appendFileSync(process.env.OMEGA_TEST_UNCAUGHT_LOG, `${error?.code ?? "-"}\\n`); });',
    "",
  ].join("\n"),
);

// Without the preload, index.ts first offers `login`, `auth`, `whoami`, `chat`, ... to cli-fast-dispatch.ts, which stands
// down when a preload is present. These cases run without the monitor and are judged by exit code: an uncaught EPIPE exits 1.
function runPlain(args: readonly string[], cwd: string): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: cwd,
        NO_COLOR: "1",
        OMEGA_NO_UPDATE_CHECK: "1",
        NODE_NO_WARNINGS: "1",
        OMEGA_TELEMETRY: "0",
        DO_NOT_TRACK: "1",
      },
    });
    child.stderr.destroy();
    child.stdout.resume();
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("error", reject);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

interface Outcome {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly uncaught: string;
}

function run(args: readonly string[], closeStdout: boolean, cwd: string): Promise<Outcome> {
  const log = path.join(cwd, "uncaught.log");
  writeFileSync(log, "");
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", pathToFileURL(monitor).href, bin, ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: cwd,
        NO_COLOR: "1",
        OMEGA_NO_UPDATE_CHECK: "1",
        NODE_NO_WARNINGS: "1",
        OMEGA_TELEMETRY: "0",
        DO_NOT_TRACK: "1",
        OMEGA_TEST_UNCAUGHT_LOG: log,
      },
    });
    // The reader goes away before the child writes anything.
    child.stderr.destroy();
    let stdout = "";
    if (closeStdout) child.stdout.destroy();
    else
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, uncaught: readFileSync(log, "utf8").trim() });
    });
  });
}

function workdir(): string {
  return mkdtempSync(path.join(scratch, "case-"));
}

describe.skipIf(!existsSync(bin))(
  "a closed stderr does not crash the CLI or change its exit code (built CLI)",
  () => {
    it("a command that fails with a usage error still exits 2", async () => {
      const result = await run(
        ["worker", "--provider", "opneai", "--max-runs", "1"],
        false,
        workdir(),
      );
      expect(result.uncaught).toBe("");
      expect(result.signal).toBeNull();
      expect(result.code).toBe(2);
    }, 90_000);

    it("a failing command still exits non-zero (never a success mid-run)", async () => {
      const result = await run(["no-such-command-xyz"], false, workdir());
      expect(result.uncaught).toBe("");
      expect(result.code).toBe(1);
    }, 90_000);

    it("a command that succeeds still writes its stdout in full and exits 0", async () => {
      const result = await run(["help", "--internal"], false, workdir());
      expect(result.uncaught).toBe("");
      expect(result.code).toBe(0);
      expect(result.stdout.startsWith("omega")).toBe(true);
    }, 90_000);

    it("without a preload, a command offered to the fast path that falls back with a usage error still exits 2", async () => {
      expect(await runPlain(["login", "--bogus-flag"], workdir())).toBe(2);
    }, 90_000);

    it("with stdout closed as well, the existing stdout rule still ends the command quietly", async () => {
      const result = await run(
        ["worker", "--provider", "opneai", "--max-runs", "1"],
        true,
        workdir(),
      );
      expect(result.uncaught).toBe("");
      expect(result.code).toBe(2);
    }, 90_000);
  },
);
