// createHarnessOs option handling that used to be silently ignored.
//  - planes: optional artifacts/realtime planes can be turned off; required planes are refused
//    instead of accepting a false flag while leaving the plane on.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { createHarnessOs, HarnessOsError } from "./harness-os-runtime.js";
import { defineHarness } from "./harness-os-sdk.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function scratchDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-runtime-options-"));
  dirs.push(dir);
  return dir;
}

describe("memory write gate options", () => {
  const acmeKeyDetector = {
    id: "secret.acme-internal-key",
    class: "secret" as const,
    scan(text: string) {
      const match = /ACME-KEY-\d{4}/.exec(text);
      return match === null
        ? []
        : [{ detector: "secret.acme-internal-key", class: "secret" as const, span: { start: match.index, end: match.index + match[0].length }, redactedPreview: "ACME-KEY-****" }];
    }
  };

  function appendNote(os: ReturnType<typeof createHarnessOs>, text: string) {
    const scope = os.contracts.createMemoryScopeRef({ id: "scope-gate-options", scope: "session", sessionId: "gate-options" });
    return os.memory.append({ kind: "observe", scope, producer: { id: "agent", source: "runtime" }, content: { text } });
  }

  it("a custom extra detector passed through memory.writeGate blocks a write", () => {
    const os = createHarnessOs({ rootDir: scratchDir(), memory: { writeGate: { extraDetectors: [acmeKeyDetector] } } });
    let thrown: unknown;
    try {
      appendNote(os, "the deploy key is ACME-KEY-1234");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: "MEV_WRITE_GUARD_BLOCKED" });
    expect(os.memory.list()).toHaveLength(0);
  });

  it("without the option the same write is accepted (the default gate does not know the shape)", () => {
    const os = createHarnessOs({ rootDir: scratchDir() });
    expect(appendNote(os, "the deploy key is ACME-KEY-1234").kind).toBe("observe");
  });

  it("defineHarness forwards memory.writeGate", async () => {
    const harness = await defineHarness({
      name: "gate",
      rootDir: scratchDir(),
      memory: { writeGate: { extraDetectors: [acmeKeyDetector] } },
      sandbox: "local"
    }).start();
    expect(() => appendNote(harness.os, "ACME-KEY-9999 for staging")).toThrow(/write gate/);
    await harness.stop();
  });
});

describe("plane switches", () => {
  for (const plane of ["processes", "memory", "promotions"] as const) {
    it(`refuses planes.${plane}: false with invalid_options`, () => {
      let caught: unknown;
      try {
        createHarnessOs({ rootDir: scratchDir(), planes: { [plane]: false } });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(HarnessOsError);
      expect((caught as HarnessOsError).code).toBe("invalid_options");
      expect((caught as Error).message).toMatch(new RegExp(`planes\\.${plane}`));
    });
  }

  it("accepts true for every plane and still lets artifacts be turned off", () => {
    const on = createHarnessOs({
      rootDir: scratchDir(),
      planes: { processes: true, memory: true, realtime: true, promotions: true, artifacts: true }
    });
    expect(on.artifacts).toBeDefined();
    const off = createHarnessOs({ rootDir: scratchDir(), planes: { artifacts: false } });
    expect(off.artifacts).toBeUndefined();
  });

  it("disables realtime across boot and restart without creating local state", async () => {
    const rootDir = scratchDir();
    for (let boot = 0; boot < 2; boot += 1) {
      const off = createHarnessOs({ rootDir, planes: { realtime: false } });
      try {
        // The API shape is retained, but neither readers nor mutations can create/use sessions.
        await expect(off.realtime.createRoom({ sessionId: "blocked" })).rejects.toMatchObject({ code: "plane_disabled" });
        await expect(off.realtime.getSession("blocked")).rejects.toMatchObject({ code: "plane_disabled" });
        await expect(off.realtime.events()).rejects.toMatchObject({ code: "plane_disabled" });
        await expect(off.osStateSources.realtime()).resolves.toMatchObject({
          summary: { available: false, enabled: false }
        });
        expect(existsSync(path.join(rootDir, "realtime"))).toBe(false);
      } finally {
        off.close();
        off.close();
      }
    }
  });

  it("does not replay or modify an existing realtime store when disabled", async () => {
    const rootDir = scratchDir();
    const realtimeDir = path.join(rootDir, "realtime");
    const statePath = path.join(realtimeDir, "rooms.jsonl");
    mkdirSync(realtimeDir);
    // A foreign parseable record would fail normal realtime store validation on boot.
    const corruptState = '{"protocol":"foreign-store"}\n';
    writeFileSync(statePath, corruptState);
    const off = createHarnessOs({ rootDir, planes: { realtime: false } });
    try {
      await expect(off.realtime.events()).rejects.toMatchObject({ code: "plane_disabled" });
      expect(readFileSync(statePath, "utf8")).toBe(corruptState);
    } finally {
      off.close();
    }
    expect(() => createHarnessOs({ rootDir })).toThrow();
  });

  it("refuses realtime backend options when the realtime plane is disabled", () => {
    const rootDir = scratchDir();
    const sqliteStatePath = path.join(rootDir, "realtime.sqlite");
    for (const realtime of [{}, { sqliteStatePath }, { sqliteTimeoutMs: 1 }]) {
      expect(() => createHarnessOs({ rootDir, planes: { realtime: false }, realtime })).toThrow(
        /realtime options.*planes\.realtime/
      );
    }
    expect(existsSync(sqliteStatePath)).toBe(false);
  });

  it("retains JSONL realtime persistence by default and with an explicit true flag", async () => {
    const rootDir = scratchDir();
    const first = createHarnessOs({ rootDir });
    await first.realtime.createRoom({ sessionId: "retained-room" });
    first.close();
    expect(existsSync(path.join(rootDir, "realtime", "rooms.jsonl"))).toBe(true);
    const second = createHarnessOs({ rootDir, planes: { realtime: true } });
    try {
      await expect(second.realtime.getSession("retained-room")).resolves.toBeDefined();
      await expect(second.osStateSources.realtime()).resolves.toMatchObject({ summary: { sessions: 1, events: 1 } });
    } finally {
      second.close();
    }
  });

  it("defineHarness forwards realtime false and keeps the disabled runtime observable", async () => {
    const harness = await defineHarness({ name: "cloud", rootDir: scratchDir(), planes: { realtime: false }, sandbox: "local" }).start();
    try {
      await expect(harness.os.realtime.createRoom()).rejects.toMatchObject({ code: "plane_disabled" });
      await expect(harness.os.osStateSources.realtime()).resolves.toMatchObject({ summary: { available: false } });
    } finally {
      await harness.stop();
    }
  });

  it("defineHarness().start() rejects a plane it cannot turn off", async () => {
    await expect(defineHarness({ name: "planes", planes: { memory: false }, sandbox: "local" }).start()).rejects.toMatchObject({
      code: "invalid_options"
    });
  });
});
