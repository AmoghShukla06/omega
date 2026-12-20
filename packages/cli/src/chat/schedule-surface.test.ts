import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { runLineModeSchedule } from "./schedule-surface.js";

/** The on-disk store is read and written only in a trusted folder: record `trusted` for `dir` in a scratch Omega home. */
function trustedEnv(dir: string): NodeJS.ProcessEnv {
  const env = { ...process.env, OMEGA_HOME: join(dir, ".omega-home") };
  recordDirectoryTrustDecision({ workspaceRoot: dir, decision: "trusted", sessionId: "schedule-surface", env });
  return env;
}

const NOW = Date.parse("2026-10-01T00:00:00Z");
const tasks = (dir: string) => JSON.parse(readFileSync(join(dir, ".omega", "scheduled-tasks.json"), "utf8")) as { id: string; status: string; trigger: { kind: string } }[];

describe("runLineModeSchedule (on-disk)", () => {
  it("create, list, cancel round-trip through the file; ids come back from list", () => {
    const dir = mkdtempSync(join(tmpdir(), "el-l03-surf-"));
    const env = trustedEnv(dir);
    expect(runLineModeSchedule(dir, "/schedule in 5m review", false, NOW, env)).toMatch(/^scheduled sch_/);
    expect(runLineModeSchedule(dir, "/schedule on-event deploy notify team", false, NOW, env)).toContain("on event deploy");
    const [a, b] = tasks(dir);
    expect(a!.trigger.kind).toBe("once");
    expect(a).toMatchObject({ owner: { kind: "agent", id: "omega-chat" }, permissionState: "default" });
    expect(b).toMatchObject({ status: "waiting", trigger: { kind: "event" }, owner: { kind: "agent", id: "omega-chat" } });
    expect(runLineModeSchedule(dir, "/schedule list", false, NOW, env)).toContain(a!.id);
    expect(runLineModeSchedule(dir, `/schedule cancel ${a!.id}`, false, NOW, env)).toBe(`cancelled ${a!.id}\n`);
    expect(tasks(dir)[0]!.status).toBe("cancelled");
    expect(runLineModeSchedule(dir, "/schedule cancel nope", false, NOW, env)).toContain("no task nope");
  });
  it("json mode, bad duration, past time and monitors do not write", () => {
    const dir = mkdtempSync(join(tmpdir(), "el-l03-surf-"));
    const env = trustedEnv(dir);
    expect(JSON.parse(runLineModeSchedule(dir, "/schedule every 1h x --json", true, NOW, env)).schedule.scheduled.status).toBe("recurring");
    expect(runLineModeSchedule(dir, "/schedule in banana x", false, NOW, env)).toContain("bad duration");
    expect(runLineModeSchedule(dir, "/schedule at 2020-01-01T00:00 x", false, NOW, env)).toContain("past");
    expect(runLineModeSchedule(dir, "/schedule when-url https://example.com x", false, NOW, env)).toContain("interactive");
    expect(runLineModeSchedule(dir, "/schedule fire-event deploy", false, NOW, env)).toContain("interactive");
    expect(tasks(dir)).toHaveLength(1);
  });
});
