import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
    expect(b).toMatchObject({ status: "waiting", trigger: { kind: "event" } });
    expect(runLineModeSchedule(dir, "/schedule list", false, NOW, env)).toContain(a!.id);
    expect(runLineModeSchedule(dir, `/schedule cancel ${a!.id}`, false, NOW, env)).toBe(`cancelled ${a!.id}\n`);
    expect(tasks(dir)[0]!.status).toBe("cancelled");
    expect(runLineModeSchedule(dir, "/schedule cancel nope", false, NOW, env)).toContain("no task nope");
  });
  it("a duration past the last representable date is refused and writes nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "el-l03-surf-"));
    const env = trustedEnv(dir);
    for (const line of ["/schedule in 99999999d x", "/schedule every 99999999d x", "/schedule in 100000000d x"]) {
      expect(runLineModeSchedule(dir, line, false, NOW, env)).toContain("bad duration");
    }
    expect(runLineModeSchedule(dir, "/schedule list", false, NOW, env)).toBe("no scheduled tasks\n");
  });
  it("a stored task whose time is not a date, or whose workflow is incomplete, is skipped, kept in the file, and does not hide the others", () => {
    const dir = mkdtempSync(join(tmpdir(), "el-l03-surf-"));
    const env = trustedEnv(dir);
    runLineModeSchedule(dir, "/schedule in 5m review", false, NOW, env);
    const file = join(dir, ".omega", "scheduled-tasks.json");
    const unusable = { ...tasks(dir)[0]!, id: "sch_far", trigger: { kind: "once", at: 8_641_797_813_678_379 } };
    const noInput = { ...tasks(dir)[0]!, id: "sch_flow", workflow: { command: "/nightly" } };
    writeFileSync(file, JSON.stringify([unusable, noInput, ...tasks(dir)]));
    const listed = runLineModeSchedule(dir, "/schedule list", false, NOW, env);
    expect(listed).toContain("review");
    expect(listed).toContain("2 stored tasks were skipped");
    runLineModeSchedule(dir, "/schedule in 6m second", false, NOW, env);
    expect(tasks(dir)).toHaveLength(4);
    expect(tasks(dir)).toEqual(expect.arrayContaining([unusable, noInput]));
  });
  it("accepts a validated saved workflow target and persists its input", () => {
    const dir = mkdtempSync(join(tmpdir(), "el-l03-workflow-"));
    const env = trustedEnv(dir);
    mkdirSync(join(dir, ".omega", "workflows"), { recursive: true });
    writeFileSync(join(dir, ".omega", "workflows", "nightly.workflow.json"), JSON.stringify({
      id: "nightly", name: "Nightly", entryNodeIds: ["input"], outputNodeId: "output",
      nodes: [{ id: "input", kind: "input" }, { id: "output", kind: "output" }],
      edges: [{ id: "input-output", source: "input", target: "output" }]
    }));
    const result = runLineModeSchedule(dir, "/schedule every 1d workflow /nightly release notes", false, NOW, env);
    expect(result).toContain("workflow /nightly release notes");
    expect(tasks(dir)[0]).toMatchObject({ workflow: { command: "/nightly", args: "release notes" }, status: "recurring" });
  });

  it("rejects a missing saved workflow without writing a task", () => {
    const dir = mkdtempSync(join(tmpdir(), "el-l03-missing-workflow-"));
    const env = trustedEnv(dir);
    expect(runLineModeSchedule(dir, "/schedule in 5m workflow /nightly", false, NOW, env)).toContain("not found or is invalid");
    expect(runLineModeSchedule(dir, "/schedule list", false, NOW, env)).toBe("no scheduled tasks\n");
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
