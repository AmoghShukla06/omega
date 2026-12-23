import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";

/** Real-process checks of how a local command settles when a background child holds the output pipes. */
let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "omega-sbx-bgpipe-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
const make = (): LocalSandbox =>
  new LocalSandbox({ mode: "local", root } as never);
const sh = (script: string, extra: Record<string, unknown> = {}) =>
  make().run({ command: "sh", args: ["-c", script], ...extra } as never);
const killMarked = (marker: string): void => {
  try { execFileSync("pkill", ["-x", "-f", marker.replace(".", "\\.")]); } catch { /* no match */ }
};

describe("LocalSandbox: background pipe holders", () => {
  it("returns the shell result of a command that leaves a background process holding the pipes", async () => {
    const marker = "sleep 300.123";
    const started = Date.now();
    try {
      const r = await sh(`${marker} & echo started`);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(r.stdout).toBe("started\n");
      expect(r.exitCode).toBe(0);
      expect(r.timedOut).toBe(false);
    } finally { killMarked(marker); }
  }, 10_000);

  it("tells the spawn observer that the shell has ended, before the call returns", async () => {
    const marker = "sleep 300.124";
    const told: unknown[] = [];
    try {
      await sh(`${marker} & true`, { [Symbol.for("omega.sandbox.spawn-observer")]: (spawn: unknown) => told.push(spawn) });
      expect(told).toEqual([{ pid: expect.any(Number) }, { exited: true }]);
    } finally { killMarked(marker); }
  }, 10_000);

  it("keeps the exit code, both streams and their order for a plain command", async () => {
    const r = await sh("printf 'a\\nb'; printf 'e1\\n' >&2; printf '\\nc'; printf 'e2' >&2; exit 3");
    expect(r.exitCode).toBe(3);
    expect(r.stdout).toBe("a\nb\nc");
    expect(r.stderr).toBe("e1\ne2");
  }, 10_000);

  it("keeps the full output of a command that pauses between lines", async () => {
    const r = await sh("echo one; sleep 0.1; echo two");
    expect(r.stdout).toBe("one\ntwo\n");
    expect(r.exitCode).toBe(0);
  }, 10_000);

  it("reports a timeout with the same flags", async () => {
    const r = await sh("sleep 30", { timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).not.toBe(0);
  }, 10_000);

  it("reports a cancel with exit code 130", async () => {
    const controller = new AbortController();
    const pending = sh("sleep 30", { signal: controller.signal });
    setTimeout(() => controller.abort(), 200);
    const r = await pending;
    expect(r.cancelled).toBe(true);
    expect(r.exitCode).toBe(130);
  }, 10_000);

  it("drops output a background child writes after the command settled", async () => {
    const started = Date.now();
    const r = await sh("(sleep 1.5; echo late) & echo early");
    expect(Date.now() - started).toBeLessThan(1_200);
    expect(r.stdout).toBe("early\n");
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    expect(r.stdout).toBe("early\n");
  }, 10_000);
});
