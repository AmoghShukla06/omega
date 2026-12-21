// The omega launcher takes SIGUSR1 itself, so a process running as the same user (a command the agent runs, an MCP
// server, a Studio worker) cannot open the CLI's Node inspector with it. POSIX only (no SIGUSR1 on Windows).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const GUARD = new URL("../bin/ignore-inspector-signal.mjs", import.meta.url).href;
const probe = (prelude: string): string =>
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `${prelude}
const inspector = await import("node:inspector");
process.debugPort = 0;
process.kill(process.pid, "SIGUSR1");
await new Promise((resolve) => setTimeout(resolve, 500));
const open = inspector.url() !== undefined;
inspector.close();
process.stdout.write(open ? "open" : "closed");`,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 20_000 },
  );

describe.skipIf(process.platform === "win32")("omega launcher and SIGUSR1", () => {
  it("opens no inspector on SIGUSR1 once the launcher's guard is loaded", () => {
    expect(probe("")).toBe("open"); // control: plain node opens it
    expect(probe(`await import(${JSON.stringify(GUARD)});`)).toBe("closed");
  });

  it("loads the guard before the command runs", () => {
    const launcher = readFileSync(new URL("../bin/omega.mjs", import.meta.url), "utf8");
    const guard = launcher.indexOf('import "./ignore-inspector-signal.mjs";');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(launcher.indexOf('await import("../dist/index.js")'));
  });
});
