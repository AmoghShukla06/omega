import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const bin = path.resolve(here, "..", "..", "dist", "index.js");
const scratch = mkdtempSync(path.join(os.tmpdir(), "omega-realtime-panel-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const realtime = (line: string): string => {
  const home = mkdtempSync(path.join(scratch, "home-"));
  const cwd = mkdtempSync(path.join(scratch, "cwd-"));
  const result = spawnSync(process.execPath, [bin, "chat"], {
    cwd,
    input: `${line}\n`,
    encoding: "utf8",
    timeout: 120_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1", NODE_NO_WARNINGS: "1" }
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.slice(result.stdout.indexOf("  realtime:"));
};

/**
 * `/realtime` in a chat with no server: what this chat does (it streams in the terminal), and that remote realtime
 * sessions need a hosted Omega server, with the flag to pass when there is one. No personal-process state file, no
 * notification watcher and no `omega realtime ...` commands with nothing to talk to.
 */
describe.skipIf(!existsSync(bin))("the /realtime panel (built CLI, keyless)", () => {
  it("with no server: says what is available and how to get remote realtime, nothing else", () => {
    const panel = realtime("/realtime");
    expect(panel).toContain("terminal token streaming on");
    expect(panel).toContain("remote realtime    : none. Remote sessions (voice, rooms, live events) run on a hosted Omega server");
    expect(panel).toContain("With one: /realtime --server <url> shows its sessions and the commands that drive them.");
    expect(panel).not.toMatch(/personal|state file|notification receipt|operator commands|omega realtime |this repository|omega-e{2}/u);
    // The remote-realtime line carries the pinned hosted-availability sentence (hosted-availability-copy.test.ts) after
    // the pinned prefix above: 194 characters with its indent, so the per-line bound leaves room for exactly that line.
    for (const line of panel.split("\n")) {
      expect(line.length).toBeLessThanOrEqual(194);
    }
  }, 150_000);

  it("with --server: the server's commands, without probing it", () => {
    const panel = realtime("/realtime --server http://127.0.0.1:9");
    expect(panel).toContain("server discovery   : http://127.0.0.1:9 (explicit)");
    expect(panel).toContain("omega realtime list --server http://127.0.0.1:9 --json");
    expect(panel).toContain("network behavior   : no probe, no server start, no media read from chat");
    expect(panel).not.toMatch(/this repository|discover\/start a personal server|omega-e{2}/u);
  }, 150_000);
});
