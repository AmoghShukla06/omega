// `omega hub check`: ONE entry, ci-release-gate, has a 240 s keyless limit (to accommodate its measured 183.5 s cold-start runtime); every
// other entry keeps the format's 180 s. The runner is injected (this file's own module mock), so a "200 s" run is
// simulated and nothing waits: the fake reports a timeout when its simulated duration passes the limit it was given.
import { afterEach, describe, expect, it, vi } from "vitest";
import { LIMITS } from "@omega/hub";

const runs = vi.hoisted(() => ({ calls: [] as { cwd: string; timeoutMs: number }[], simulatedMs: 200_000 }));

vi.mock("./hub-runner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./hub-runner.js")>();
  return {
    ...actual,
    spawnCapture: async (_args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }) => {
      runs.calls.push({ cwd: options.cwd, timeoutMs: options.timeoutMs });
      const timedOut = runs.simulatedMs > options.timeoutMs;
      return timedOut
        ? { code: null, signal: "SIGKILL" as const, timedOut: true, chunks: [], output: "" }
        : { code: 0, signal: null, timedOut: false, chunks: [], output: "" };
    }
  };
});

import path from "node:path";
import * as hubCheck from "./hub-check.js";
import { hubCommand } from "./hub-command.js";
import { captureIo, makeEntry, tempHub } from "./hub-test-support.js";

const limitFor = (id: string): number => {
  const read = (hubCheck as unknown as { readonly testTimeoutMsFor?: (id: string) => number }).testTimeoutMsFor;
  if (typeof read !== "function") throw new Error("hub-check.ts exports no testTimeoutMsFor");
  return read(id);
};

const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  runs.calls.length = 0;
});

describe("omega hub check: the ci-release-gate limit", () => {
  it("gives ci-release-gate 240 s (CLI cold start ~2.7 s x ~60 spawns; back to 180 s once the startup fix lands)", () => {
    expect(limitFor("ci-release-gate")).toBe(240_000);
  });

  it("gives every other entry the format's limit, prototype-named ids included", () => {
    for (const id of ["cafe-chat-page", "local-web-gui", "plain-entry", "constructor", "__proto__", "toString", "hasOwnProperty", ""]) {
      expect(limitFor(id), id).toBe(hubCheck.TEST_TIMEOUT_MS);
    }
    expect(hubCheck.TEST_TIMEOUT_MS).toBe(LIMITS.testTimeoutMs);
    expect(hubCheck.TEST_TIMEOUT_MS).toBe(180_000);
  });

  it("does not report a 200 s keyless test of ci-release-gate as R14 timed out, and does for another entry", async () => {
    const hub = tempHub();
    cleanups.push(hub.cleanup);
    const gateDir = makeEntry(hub.hubDir, "ci-release-gate", "skill");
    const otherDir = makeEntry(hub.hubDir, "plain-entry", "skill");
    runs.simulatedMs = 200_000;
    const { io, text } = captureIo({ env: { OMEGA_HUB_DIR: hub.hubDir } });
    await hubCommand(["check", "ci-release-gate", "plain-entry", "--json"], io);
    const report = JSON.parse(text()) as { entries: { id: string; findings: { rule: string; message: string }[] }[] };
    const r14 = (id: string) => (report.entries.find((entry) => entry.id === id)?.findings ?? []).filter((found) => found.rule === "R14");
    expect(r14("ci-release-gate")).toEqual([]);
    expect(r14("plain-entry")).toHaveLength(1);
    expect(r14("plain-entry")[0]?.message).toContain("took longer than 180 s");
    const limitsAt = (dir: string) => [...new Set(runs.calls.filter((call) => call.cwd === dir).map((call) => call.timeoutMs))];
    expect(limitsAt(gateDir)).toEqual([240_000]);
    expect(limitsAt(otherDir)).toEqual([180_000]);
  }, 120_000);
});
