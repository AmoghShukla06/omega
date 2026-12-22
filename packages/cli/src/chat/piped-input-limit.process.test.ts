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
    [CLI, "chat", "--backend", "echo", "--workspace", dir, "--trust-directory", "trusted", ...flags],
    {
      cwd: dir,
      input,
      encoding: "utf8",
      env: {
        ...process.env,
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
    "runs the lines before it, says why it stopped, and exits 1 (%s)",
    (flag) => {
      const result = chat(`hi\n${"b".repeat(2_000)}\nafter\n`, flag);
      expect(result.stdout).toContain("Echo: hi");
      expect(result.stdout).not.toContain("Echo: after");
      expect(result.stderr).toContain("input too large");
      expect(result.stderr).toContain("OMEGA_MAX_STDIN_BYTES");
      expect(result.status).toBe(1);
    },
    60_000,
  );

  it("says nothing and exits 0 when every line fits", () => {
    const result = chat(`hi\n${"b".repeat(900)}\nafter\n`, "--json");
    expect(result.stdout).toContain("Echo: after");
    expect(result.stderr).not.toContain("input");
    expect(result.status).toBe(0);
  }, 60_000);
});
