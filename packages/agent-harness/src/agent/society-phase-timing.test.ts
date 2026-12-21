// TEST-FIRST: fake model, real composition and configured JSONL sink. No exporter/collector claim.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rmdir } from "node:fs/promises";
import type { ModelRequest, TraceEvent } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile, societyProfile } from "./profiles.js";
import { runSocietyTask } from "./society.js";
import type { AgentTaskInput, AgentTaskResult } from "./contract.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rmdir: vi.fn(actual.rmdir) };
});
const realRmdir = vi.mocked(rmdir).getMockImplementation()!;
const roots: string[] = [];
afterEach(() => { vi.mocked(rmdir).mockReset().mockImplementation(realRmdir); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function completed(task: AgentTaskInput): AgentTaskResult {
  return { taskId: task.taskId, status: "completed", output: "done", turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: 1, endedAtMs: 2 };
}
function scratch() {
  const root = mkdtempSync(join(tmpdir(), "harness-phase-")); roots.push(root);
  const workdir = join(root, "work"); mkdirSync(workdir);
  return { root, workdir, traceFile: join(root, "trace.jsonl") };
}
// The society planner's system prompt (core's society-goal-planner.ts): the planner gets two lanes that depend on nothing,
// owned by the harness's default roster, so one wave runs both members at the same time (society-parallel.test.ts).
const SOCIETY_PLANNER = "You are the planner for a society of agents";
const LANES = [
  { id: "parser", objective: "Write the parser", role: "implement", owner: "harness:researcher", dependsOn: [], successCriterion: "parser written" },
  { id: "formatter", objective: "Write the formatter", role: "implement", owner: "harness:implementer", dependsOn: [], successCriterion: "formatter written" },
];
function planned(answer: (request: ModelRequest) => string = () => "done") {
  const plan = JSON.stringify({ mode: "society", rationale: "two independent lanes", subtasks: LANES });
  return functionModel({ id: "phase-fake", respond: (request: ModelRequest) => {
    const text = request.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    return text.includes(SOCIETY_PLANNER) ? plan : answer(request);
  } });
}
const profile = (maxConcurrentSubtasks = 2) => societyProfile({ organs: leanProfile().organs, webSearch: false, society: { maxConcurrentSubtasks } });
/** The same team with the rewriting integrator, whose integrating run's events are annotated as the members' are. */
const rewriteProfile = () => societyProfile({ organs: leanProfile().organs, webSearch: false, society: { maxConcurrentSubtasks: 2, integratorMode: "rewrite" } });
const readEvents = (path: string): TraceEvent[] => readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as TraceEvent);
const phases = (events: TraceEvent[], phase?: string) => events.filter((e) => e.data.type === "society.phase" && (phase === undefined || e.data.phase === phase));

describe("harness society phase persistence", () => {
  it("appends phases to the configured sink and annotates existing runtime ids of member and integrating runs", async () => {
    const { root, workdir, traceFile } = scratch();
    const provider = planned(() => "PRIVATE MODEL TEXT");
    const result = await createHarnessAgent({ profile: rewriteProfile(), provider, workdirRoot: root, sandboxKind: "local" }).runTask({
      taskId: "timed", goal: "PRIVATE GOAL", workdir, seedFiles: [{ path: "seed.txt", contents: "PRIVATE SEED" }],
      metadata: { traceFile, credential: "PRIVATE CREDENTIAL", arbitrary: { text: "PRIVATE METADATA" } },
    });
    expect(result.status).toBe("completed"); expect(existsSync(traceFile)).toBe(true);
    const events = readEvents(traceFile), timeline = phases(events);
    expect(timeline.length).toBeGreaterThan(0);
    for (const phase of ["task", "seed", "formation", "copy", "wave", "merge", "integrator", "completion-check", "cleanup"]) {
      const starts = phases(events, phase).filter((e) => e.data.boundary === "started");
      expect(starts.length, phase).toBeGreaterThan(0);
      for (const start of starts) {
        const ends = timeline.filter((e) => e.data.phaseId === start.data.phaseId && e.data.boundary === "finished");
        expect(ends, phase).toHaveLength(1);
        expect(ends[0]!.data.elapsedMs).toBe(Number(ends[0]!.data.monotonicMs) - Number(start.data.monotonicMs));
      }
    }
    const starts = events.filter((e) => e.kind === "run.started" && e.data.societyId === "harness-society-timed");
    // Each member run and the integrating run: generic run events are annotated, never duplicated.
    expect(new Set(starts.map((e) => e.runId)).size).toBe(starts.length);
    for (const part of ["parser", "formatter"]) expect(starts.filter((e) => e.data.societyPartId === part).map((e) => e.data.societyAttempt)).toEqual([1]);
    const integrations = starts.filter((e) => e.data.societyPartId === "(integrate)");
    expect(integrations.map((e) => e.data.societyAttempt)).toEqual([1]);
    const societyRunId = phases(events, "task")[0]!.runId;
    for (const start of starts) {
      expect(start.data.societyRunId).toBe(societyRunId);
      expect(typeof start.data.societyMemberId).toBe("string");
      const terminal = events.filter((e) => e.runId === start.runId && (e.kind === "run.finished" || e.kind === "run.failed"));
      expect(terminal).toHaveLength(1);
      for (const key of ["societyId", "societyRunId", "societyPartId", "societyMemberId", "societyAttempt"]) expect(terminal[0]!.data[key]).toEqual(start.data[key]);
    }
    expect(phases(events, "integrator").filter((e) => e.data.boundary === "started").map((e) => e.data.attempt)).toEqual([1]);
    expect(phases(events, "task").at(-1)?.data.outcome).toBe("success");
    expect(events.indexOf(phases(events, "seed").at(-1)!)).toBeLessThan(events.indexOf(phases(events, "formation")[0]!));
    for (const privateValue of ["PRIVATE GOAL", "PRIVATE MODEL TEXT", "PRIVATE SEED", "PRIVATE CREDENTIAL", "PRIVATE METADATA"]) {
      expect(JSON.stringify(timeline)).not.toContain(privateValue);
    }
  }, 60_000);

  it.each(["getter", "value"] as const)("ignores polluted Object.prototype societyId %s and preserves an own caller value", async (kind) => {
    for (const withOwnId of [false, true]) {
      const { root, workdir, traceFile } = scratch();
      const handle = createHarnessAgent({ profile: leanProfile({ webSearch: false }),
        provider: functionModel({ id: "phase-fake", respond: () => "done" }), workdirRoot: root,
        sandboxKind: "local" });
      const metadata = { traceFile, societyRunId: "caller-run", subtaskId: "caller-part", societyMember: "caller-member", societyAttempt: 7,
        ...(withOwnId ? { societyId: "caller-society" } : {}) };
      const previous = Object.getOwnPropertyDescriptor(Object.prototype, "societyId");
      let getterReads = 0;
      const polluted: PropertyDescriptor = kind === "getter"
        ? { configurable: true, get() { getterReads++; return "polluted-society"; } }
        : { configurable: true, writable: true, value: "polluted-society" };
      let result: AgentTaskResult;
      Object.defineProperty(Object.prototype, "societyId", polluted);
      try {
        result = await handle.runTask({ taskId: "caller-identity", goal: "goal", workdir, metadata,
          seedFiles: [{ path: "seed.txt", contents: "seed" }] });
      } finally {
        if (previous === undefined) Reflect.deleteProperty(Object.prototype, "societyId");
        else Object.defineProperty(Object.prototype, "societyId", previous);
      }
      expect(result.status).toBe("completed"); expect(getterReads).toBe(0);
      expect(readFileSync(join(workdir, "seed.txt"), "utf8")).toBe("seed");
      const events = readEvents(traceFile), seed = phases(events, "seed");
      const starts = events.filter((event) => event.kind === "run.started");
      expect(starts).toHaveLength(1);
      const terminals = events.filter((event) => event.runId === starts[0]!.runId && (event.kind === "run.finished" || event.kind === "run.failed"));
      expect(terminals).toHaveLength(1);
      if (withOwnId) {
        expect(seed.map((event) => event.data.boundary)).toEqual(["started", "finished"]);
        expect(seed[1]!.data.outcome).toBe("success");
        for (const event of seed) { expect(event.data.societyId).toBe("caller-society"); expect(event.runId).toBe("caller-run"); }
        for (const event of [...starts, ...terminals]) expect(event.data).toMatchObject({ societyId: "caller-society",
          societyRunId: "caller-run", societyPartId: "caller-part", societyMemberId: "caller-member", societyAttempt: 7 });
      } else {
        expect(seed).toHaveLength(0);
        for (const event of events) {
          expect(event.data).not.toHaveProperty("societyId");
          expect(event.data).not.toHaveProperty("societyRunId");
        }
      }
      expect(JSON.stringify(events)).not.toContain("polluted-society");
    }
  }, 60_000);

  it.each(["own accessor", "class accessor", "class value"] as const)("does not mint society identity from a %s", async (kind) => {
    const { root, workdir, traceFile } = scratch();
    let getterReads = 0;
    class CallerMetadata {
      get societyId() { getterReads++; return "accessor-society"; }
    }
    const metadata: Record<string, unknown> = {
      traceFile, societyRunId: "caller-run", subtaskId: "caller-part", societyMember: "caller-member", societyAttempt: 1,
    };
    if (kind !== "own accessor") Object.setPrototypeOf(metadata, CallerMetadata.prototype);
    if (kind === "own accessor") Object.defineProperty(metadata, "societyId", { get() { getterReads++; return "accessor-society"; } });
    if (kind === "class value") Object.defineProperty(CallerMetadata.prototype, "societyId", { value: "inherited-society" });
    const result = await createHarnessAgent({ profile: leanProfile({ webSearch: false }),
      provider: functionModel({ id: "phase-fake", respond: () => "done" }), workdirRoot: root,
      sandboxKind: "local" }).runTask({
      taskId: "non-data-identity", goal: "goal", workdir, metadata, seedFiles: [{ path: "seed.txt", contents: "seed" }],
    });
    expect(result.status).toBe("completed"); expect(getterReads).toBe(0);
    const events = readEvents(traceFile);
    expect(events.filter((event) => event.kind === "run.started")).toHaveLength(1);
    expect(phases(events, "seed")).toHaveLength(0);
    for (const event of events) expect(event.data).not.toHaveProperty("societyId");
  }, 60_000);

  it("rejects an own societyId accessor when its descriptor inherits a polluted value", async () => {
    const { root, workdir, traceFile } = scratch();
    const handle = createHarnessAgent({ profile: leanProfile({ webSearch: false }),
      provider: functionModel({ id: "phase-fake", respond: () => "done" }), workdirRoot: root,
      sandboxKind: "local" });
    let getterReads = 0, pollutedDescriptorReads = 0;
    const target = { traceFile, societyRunId: "caller-run", subtaskId: "caller-part", societyMember: "caller-member", societyAttempt: 1 };
    Object.defineProperty(target, "societyId", { get() { getterReads++; return "accessor-society"; } });
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "value");
    const polluted = { configurable: true, writable: true, value: "polluted-descriptor-value" };
    let pollutionActive = false;
    const restoreValue = () => {
      if (!pollutionActive) return;
      Reflect.deleteProperty(Object.prototype, "value");
      if (previous !== undefined) Object.defineProperty(Object.prototype, "value", previous);
      pollutionActive = false;
    };
    const metadata = new Proxy(target, {
      getOwnPropertyDescriptor(object, name) {
        // End pollution at the next ownMeta lookup, before seeding or any async work.
        if (name === "societyRunId") restoreValue();
        const descriptor = Reflect.getOwnPropertyDescriptor(object, name);
        if (name === "societyId" && descriptor !== undefined) {
          // The proxy's descriptor must not inherit value during native validation.
          // Object.getOwnPropertyDescriptor still returns a normal descriptor to ownMeta.
          Object.setPrototypeOf(descriptor, null);
          Object.defineProperty(Object.prototype, "value", polluted);
          pollutionActive = true;
          pollutedDescriptorReads++;
        }
        return descriptor;
      },
    });
    let result: AgentTaskResult;
    try {
      result = await handle.runTask({ taskId: "descriptor-own-value", goal: "goal", workdir, metadata,
        seedFiles: [{ path: "seed.txt", contents: "seed" }] });
    } finally {
      restoreValue();
    }
    expect(pollutedDescriptorReads).toBe(1); expect(getterReads).toBe(0);
    expect(Object.getOwnPropertyDescriptor(Object.prototype, "value")).toEqual(previous);
    expect(result.status).toBe("completed");
    expect(readFileSync(join(workdir, "seed.txt"), "utf8")).toBe("seed");
    const events = readEvents(traceFile);
    const starts = events.filter((event) => event.kind === "run.started");
    expect(starts).toHaveLength(1);
    expect(events.filter((event) => event.runId === starts[0]!.runId && (event.kind === "run.finished" || event.kind === "run.failed"))).toHaveLength(1);
    expect(phases(events, "seed")).toHaveLength(0);
    for (const event of events) {
      expect(event.data).not.toHaveProperty("societyId");
      expect(event.data).not.toHaveProperty("societyRunId");
    }
    expect(JSON.stringify(events)).not.toContain("polluted-descriptor-value");
  }, 60_000);

  it("default-off and a sink that cannot append leave execution unchanged", async () => {
    const provider = planned();
    const plain = scratch();
    const first = await createHarnessAgent({ profile: profile(), provider, workdirRoot: plain.root, sandboxKind: "local" }).runTask({ taskId: "plain", goal: "goal", workdir: plain.workdir });
    expect(existsSync(plain.traceFile)).toBe(false);
    const broken = scratch(); mkdirSync(broken.traceFile); // appendFileSync will throw EISDIR.
    const second = await createHarnessAgent({ profile: profile(), provider, workdirRoot: broken.root, sandboxKind: "local" }).runTask({
      taskId: "broken", goal: "goal", workdir: broken.workdir, metadata: { traceFile: broken.traceFile },
    });
    expect([second.status, second.output, second.turns]).toEqual([first.status, first.output, first.turns]);
  }, 60_000);

  it.each([false, true])("preserves custom member and integration metadata with tracing off (caller keys: %s)", async (withCallerKeys) => {
    const { workdir, traceFile } = scratch();
    const metadata = withCallerKeys ? { societyId: "caller-society", societyRunId: "caller-run", societyAttempt: 42, custom: { keep: true } } : {};
    const members: AgentTaskInput[] = [], integrations: AgentTaskInput[] = [];
    const result = await runSocietyTask({ taskId: "metadata-off", goal: "goal", workdir, metadata }, {
      provider: planned(),
      // The rewriting integrator, so the integrating run's metadata is there to check.
      config: { maxConcurrentSubtasks: 2, integratorMode: "rewrite" },
      memberRunner: async (task) => { members.push(task); return completed(task); },
      runner: async (task) => { integrations.push(task); return completed(task); },
    });
    expect(result.status).toBe("completed"); expect(existsSync(traceFile)).toBe(false);
    expect(members).toHaveLength(2); expect(integrations).toHaveLength(1);
    expect(members.map((task) => task.metadata?.subtaskId).sort()).toEqual(["formatter", "parser"]);
    for (const task of members) expect(task.metadata).toEqual({ ...metadata, societyMember: expect.any(String), subtaskId: task.taskId.split("/").at(-1) });
    expect(integrations[0]!.metadata).toEqual({ ...metadata, societyMember: expect.any(String), subtaskId: "(integrate)" });
  });

  it.each([["ENOTEMPTY", "success"], ["EACCES", "failure"]] as const)("classifies cleanup %s as %s without changing task outcome", async (code, outcome) => {
    const { workdir, traceFile } = scratch();
    const beside = `${workdir}.society`;
    vi.mocked(rmdir).mockImplementation(async (...args) => {
      if (args[0] === beside) throw Object.assign(new Error("cleanup fixture"), { code });
      return realRmdir(...args);
    });
    const result = await runSocietyTask({ taskId: "cleanup", goal: "goal", workdir, metadata: { traceFile } }, {
      provider: planned(),
      config: { maxConcurrentSubtasks: 2 },
      runner: async (task) => completed(task),
    });
    expect(result.status).toBe("completed"); expect(rmdir).toHaveBeenCalledWith(beside);
    expect(existsSync(beside)).toBe(true);
    const cleanup = phases(readEvents(traceFile), "cleanup").at(-1)!;
    expect(cleanup.data.boundary).toBe("finished"); expect(cleanup.data.outcome).toBe(outcome);
  });

  it("times width-one seeding where it actually runs, in the first member", async () => {
    const { root, workdir, traceFile } = scratch();
    const provider = planned();
    await createHarnessAgent({ profile: profile(1), provider, workdirRoot: root, sandboxKind: "local" }).runTask({
      taskId: "seed-one", goal: "goal", workdir, seedFiles: [{ path: "seed.txt", contents: "seed" }], metadata: { traceFile },
    });
    const events = readEvents(traceFile), seed = phases(events, "seed");
    expect(seed.map((event) => event.data.boundary)).toEqual(["started", "finished"]);
    expect(seed[1]!.data.outcome).toBe("success");
    expect(events.indexOf(seed[0]!)).toBeGreaterThan(events.indexOf(phases(events, "member")[0]!));
    expect(readFileSync(join(workdir, "seed.txt"), "utf8")).toBe("seed");
  }, 60_000);

  it("persists a distinct abort task terminal and cleanup", async () => {
    const { root, workdir, traceFile } = scratch(), controller = new AbortController();
    const provider = planned((request) => {
      if ((request.tools?.length ?? 0) > 0) controller.abort();
      return "done";
    });
    const result = await createHarnessAgent({ profile: profile(), provider, workdirRoot: root, sandboxKind: "local" }).runTask({
      taskId: "abort", goal: "goal", workdir, metadata: { traceFile }, signal: controller.signal,
    });
    expect(result.status).toBe("canceled");
    const events = readEvents(traceFile);
    expect(phases(events, "task").at(-1)?.data.outcome).toBe("abort");
    expect(phases(events, "cleanup").some((e) => e.data.boundary === "finished")).toBe(true);
    for (const start of phases(events).filter((e) => e.data.boundary === "started")) {
      expect(phases(events).filter((e) => e.data.phaseId === start.data.phaseId && e.data.boundary === "finished")).toHaveLength(1);
    }
  }, 60_000);
});
