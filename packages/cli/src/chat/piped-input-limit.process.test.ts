import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const CLI = path.resolve(import.meta.dirname, "../../dist/index.js");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A real `omega chat` process that reads `input` from a pipe, with a limit of 1,000 bytes a line. */
function chat(input: string, ...flags: string[]) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-piped-limit-"));
  dirs.push(dir);
  return spawnSync(
    process.execPath,
    [CLI, "chat", "--workspace", dir, "--trust-directory", "trusted", ...flags],
    {
      cwd: dir,
      input,
      encoding: "utf8",
      env: {
        PATH: process.env["PATH"],
        HOME: dir,
        OMEGA_HOME: path.join(dir, "home"),
        OMEGA_NO_UPDATE_CHECK: "1",
        OMEGA_TELEMETRY: "0",
        OMEGA_MAX_STDIN_BYTES: "1000",
      },
    },
  );
}

describe("piped chat input with a line over the size limit", () => {
  it.each([["--json"], ["--classic"]])(
    "runs the lines before it, says why it stopped, and exits 2 (%s)",
    (flag) => {
      const result = chat(`hi\n${"b".repeat(2_000)}\nafter\n`, "--backend", "echo", flag);
      expect(result.stdout).toContain("Echo: hi");
      expect(result.stdout).not.toContain("Echo: after");
      expect(result.stderr).toContain("input too large (2,000 bytes, limit 1,000 bytes)");
      expect(result.stderr).toContain("OMEGA_MAX_STDIN_BYTES");
      expect(result.status).toBe(2);
      // As the other stops on bad input do, --json also puts a record on stdout.
      const records = flag === "--json" ? result.stdout.trim().split("\n") : [];
      if (flag === "--json") {
        expect(JSON.parse(records.at(-1) ?? "")).toMatchObject({
          ok: false,
          code: "OMEGA_INPUT_UNREADABLE",
          error: expect.stringContaining("input too large"),
        });
      }
    },
    60_000,
  );

  it.each([["--json"], ["--classic"]])(
    "says why it stopped when chat has not started yet, too (%s)",
    (flag) => {
      const result = chat(
        `/status --json\n${"b".repeat(2_000)}\n/help\n`,
        "--backend",
        "anthropic",
        flag,
      );
      expect(result.stdout).toContain("startup-remediation");
      expect(result.stderr).toContain("input too large (2,000 bytes, limit 1,000 bytes)");
      expect(result.stdout.includes("OMEGA_INPUT_UNREADABLE")).toBe(flag === "--json");
      expect(result.status).toBe(1); // the failed start
    },
    60_000,
  );

  it("says nothing and exits 0 when every line fits", () => {
    const result = chat(`hi\n${"b".repeat(900)}\nafter\n`, "--backend", "echo", "--json");
    expect(result.stdout).toContain("Echo: after");
    expect(result.stderr).not.toContain("input");
    expect(result.status).toBe(0);
  }, 60_000);
});
