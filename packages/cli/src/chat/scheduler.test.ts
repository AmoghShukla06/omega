import { describe, expect, it, vi } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import {
  createSavedWorkflowSlashCommand,
  resolvesToSavedWorkflow,
  type SavedWorkflowDecisionRegistry,
  type SavedWorkflowSlashInput
} from "./saved-workflow-lane.js";
import type { SavedWorkflowDescriptor } from "./saved-workflows.js";
import {
  scheduledWorkflowLine,
  parseDurationMs,
  parseScheduleCommand,
  dueTasks,
  afterFire,
  nextFireOf,
  SchedulerService,
  InMemoryScheduledTaskStore,
  type ScheduledTask
} from "./scheduler.js";

const T0 = 1_000_000; // a fixed fake "now"

function task(over: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "t1",
    prompt: "do a thing",
    trigger: { kind: "once", at: T0 + 5_000 },
    status: "pending",
    createdAt: T0,
    fireCount: 0,
    ...over
  };
}

describe("parseDurationMs", () => {
  it("parses s/m/h/d", () => {
    expect(parseDurationMs("30s")).toBe(30_000);
    expect(parseDurationMs("5m")).toBe(300_000);
    expect(parseDurationMs("2h")).toBe(7_200_000);
    expect(parseDurationMs("1d")).toBe(86_400_000);
  });
  it("rejects junk / zero / negatives", () => {
    for (const bad of ["", "5", "m", "0s", "-1m", "5x", "1.5h"]) expect(parseDurationMs(bad)).toBeUndefined();
  });
});

describe("parseScheduleCommand", () => {
  it("`in <dur> <prompt>` → a once trigger at now+dur", () => {
    const r = parseScheduleCommand(["in", "5m", "summarize", "my", "inbox"], T0);
    expect(r).toEqual({ kind: "create", prompt: "summarize my inbox", trigger: { kind: "once", at: T0 + 300_000 } });
  });
  it("`every <dur> <prompt>` → a recurring trigger", () => {
    const r = parseScheduleCommand(["every", "1h", "check", "ci"], T0);
    expect(r).toEqual({ kind: "create", prompt: "check ci", trigger: { kind: "every", intervalMs: 3_600_000, nextAt: T0 + 3_600_000 } });
  });
  it("runs a fired workflow only when its line reaches a saved workflow, whatever the store file says", () => {
    const registry = new ChatSlashRegistry<unknown>();
    const approve = vi.fn();
    registry.register({ name: "/approve", summary: "approve", acceptsArgs: true, source: "builtin", run: approve });
    registry.register(createSavedWorkflowSlashCommand<unknown>(
      { command: "/nightly", summary: "workflow: nightly", path: "/nowhere/nightly.json", scope: "project" } as unknown as SavedWorkflowDescriptor,
      {} as unknown as SavedWorkflowSlashInput,
      {} as unknown as SavedWorkflowDecisionRegistry
    ));
    // A look-alike extension with the same name shape is not a saved workflow either.
    registry.register({ name: "/lookalike", summary: "x", acceptsArgs: true, source: "extension", run: vi.fn() });
    const runs = (line: string, command: string): boolean => resolvesToSavedWorkflow(registry, line, command);

    expect(scheduledWorkflowLine({ command: "/nightly", args: "release notes" }, runs)).toEqual({ line: "/nightly release notes", workflow: { command: "/nightly", args: "release notes" } });
    expect(scheduledWorkflowLine({ command: "/nightly", args: "" }, runs)?.line).toBe("/nightly");
    for (const workflow of [
      { command: "/approve", args: "curl" },
      { command: "/lookalike", args: "" },
      { command: "/permission-profile", args: "use full" },
      { command: "/nightly", args: "x\n/approve curl" },
      { command: "/nightly", args: "x\r/approve" },
      { command: "/nightly", args: 3 },
      { command: "/Nightly", args: "" },
      { command: "nightly", args: "" },
      { command: "/nightly" },
      "/nightly",
      null
    ]) {
      expect(scheduledWorkflowLine(workflow, runs)).toBeUndefined();
    }
    expect(approve).not.toHaveBeenCalled();
  });

  it("accepts a saved workflow target with text input", () => {
    expect(parseScheduleCommand(["in", "5m", "workflow", "/nightly", "release", "notes"], T0)).toEqual({
      kind: "create", prompt: "workflow /nightly release notes", workflow: { command: "/nightly", args: "release notes" }, trigger: { kind: "once", at: T0 + 300_000 }
    });
  });
  it("`at <iso> <prompt>` → a once trigger at that absolute time", () => {
    const iso = new Date(T0 + 10_000).toISOString();
    const r = parseScheduleCommand(["at", iso, "ping"], T0);
    expect(r).toEqual({ kind: "create", prompt: "ping", trigger: { kind: "once", at: T0 + 10_000 } });
  });
  it("rejects an `at` time in the past", () => {
    const iso = new Date(T0 - 10_000).toISOString();
    expect(parseScheduleCommand(["at", iso, "ping"], T0)).toMatchObject({ kind: "error" });
  });
  it("list / cancel / errors", () => {
    expect(parseScheduleCommand(["list"], T0)).toEqual({ kind: "list" });
    expect(parseScheduleCommand(["cancel", "sch_x"], T0)).toEqual({ kind: "cancel", id: "sch_x" });
    expect(parseScheduleCommand(["cancel"], T0)).toMatchObject({ kind: "error" });
    expect(parseScheduleCommand(["in", "5q", "x"], T0)).toMatchObject({ kind: "error" }); // bad dur
    expect(parseScheduleCommand(["in", "5m"], T0)).toMatchObject({ kind: "error" }); // no prompt
    expect(parseScheduleCommand([], T0)).toMatchObject({ kind: "error" });
    expect(parseScheduleCommand(["wat"], T0)).toMatchObject({ kind: "error" });
  });
});

describe("parseScheduleCommand — monitor (when-file)", () => {
  it("`when-file <path> <prompt>` → a file-exists monitor trigger", () => {
    const r = parseScheduleCommand(["when-file", "/tmp/done.flag", "tell", "me"], T0);
    expect(r).toEqual({ kind: "create", prompt: "tell me", trigger: { kind: "monitor", check: { kind: "file-exists", path: "/tmp/done.flag" } } });
  });
  it("rejects a missing path or prompt", () => {
    expect(parseScheduleCommand(["when-file"], T0)).toMatchObject({ kind: "error" });
    expect(parseScheduleCommand(["when-file", "/tmp/x"], T0)).toMatchObject({ kind: "error" });
  });

  it("`when <cmd…> then <prompt…>` → a command monitor (split on `then`)", () => {
    const r = parseScheduleCommand(["when", "npm", "run", "build", "then", "tell", "me"], T0);
    expect(r).toEqual({ kind: "create", prompt: "tell me", trigger: { kind: "monitor", check: { kind: "command", command: "npm run build" } } });
  });
  it("rejects `when` without `then`, or empty command/prompt", () => {
    expect(parseScheduleCommand(["when", "npm", "build"], T0)).toMatchObject({ kind: "error" }); // no then
    expect(parseScheduleCommand(["when", "then", "x"], T0)).toMatchObject({ kind: "error" }); // empty cmd
    expect(parseScheduleCommand(["when", "cmd", "then"], T0)).toMatchObject({ kind: "error" }); // empty prompt
  });

  it("`when-url <url> <prompt…>` → a url monitor", () => {
    const r = parseScheduleCommand(["when-url", "https://example.com/health", "ping", "me"], T0);
    expect(r).toEqual({ kind: "create", prompt: "ping me", trigger: { kind: "monitor", check: { kind: "url", url: "https://example.com/health" } } });
  });
  it("rejects a non-http url or missing prompt", () => {
    expect(parseScheduleCommand(["when-url", "ftp://x", "p"], T0)).toMatchObject({ kind: "error" });
    expect(parseScheduleCommand(["when-url", "notaurl", "p"], T0)).toMatchObject({ kind: "error" });
    expect(parseScheduleCommand(["when-url", "https://x"], T0)).toMatchObject({ kind: "error" });
  });
});

describe("SchedulerService.tickMonitors (fake evaluator)", () => {
  it("fires a monitor ONCE when its condition first becomes true, then stops", async () => {
    let met = false;
    const fired: string[] = [];
    const svc = new SchedulerService({
      now: () => T0,
      run: (t) => fired.push(t.prompt),
      evaluateMonitor: async () => met
    });
    svc.add({ prompt: "build done", trigger: { kind: "monitor", check: { kind: "file-exists", path: "/tmp/out" } } });

    expect(await svc.tickMonitors()).toHaveLength(0); // condition not met yet
    expect(fired).toEqual([]);

    met = true;
    expect(await svc.tickMonitors()).toHaveLength(1);
    expect(fired).toEqual(["build done"]);

    // stays met but already fired (one-shot) → no re-fire
    expect(await svc.tickMonitors()).toHaveLength(0);
    expect(fired).toEqual(["build done"]);
    expect(svc.list().find((t) => t.prompt === "build done")?.status).toBe("fired");
  });

  it("a throwing evaluator is treated as not-met (never crashes)", async () => {
    const fired: string[] = [];
    const svc = new SchedulerService({
      now: () => T0,
      run: (t) => fired.push(t.prompt),
      evaluateMonitor: async () => { throw new Error("probe blew up"); }
    });
    svc.add({ prompt: "x", trigger: { kind: "monitor", check: { kind: "file-exists", path: "/p" } } });
    expect(await svc.tickMonitors()).toHaveLength(0);
    expect(fired).toEqual([]);
  });

  it("an evaluator's { stop } ENDS the monitor (cancelled, persisted, reported) instead of counting as not-met", async () => {
    const fired: string[] = [];
    const stopped: Array<readonly [string, string]> = [];
    const store = new InMemoryScheduledTaskStore();
    const svc = new SchedulerService({
      now: () => T0,
      run: (t) => fired.push(t.prompt),
      store,
      evaluateMonitor: async (check) => (check.kind === "command" && check.command === "refused" ? { stop: "Sandbox command is denied by policy: rm" } : false),
      onMonitorStopped: (t, reason) => stopped.push([t.prompt, reason])
    });
    svc.add({ prompt: "refused one", trigger: { kind: "monitor", check: { kind: "command", command: "refused", confirmed: [] } } });
    svc.add({ prompt: "still waiting", trigger: { kind: "monitor", check: { kind: "command", command: "false", confirmed: [] } } });
    expect(await svc.tickMonitors()).toEqual([]);
    expect(fired).toEqual([]);
    expect(stopped).toEqual([["refused one", "Sandbox command is denied by policy: rm"]]);
    expect(store.load().find((t) => t.prompt === "refused one")?.status).toBe("cancelled");
    expect(store.load().find((t) => t.prompt === "still waiting")?.status).toBe("monitoring");
    // A stopped monitor is not evaluated again.
    await svc.tickMonitors();
    expect(stopped).toHaveLength(1);
  });

  it("is a no-op when no evaluator is injected", async () => {
    const svc = new SchedulerService({ now: () => T0, run: () => {} });
    svc.add({ prompt: "x", trigger: { kind: "monitor", check: { kind: "file-exists", path: "/p" } } });
    expect(await svc.tickMonitors()).toEqual([]);
  });

  it("re-entrancy guard: a slow probe in flight makes a concurrent tickMonitors a no-op (no pile-up)", async () => {
    let resolveProbe!: (v: boolean) => void;
    let calls = 0;
    const svc = new SchedulerService({
      now: () => T0,
      run: () => {},
      evaluateMonitor: () => { calls += 1; return new Promise<boolean>((res) => { resolveProbe = res; }); }
    });
    svc.add({ prompt: "slow", trigger: { kind: "monitor", check: { kind: "command", command: "sleep 9" } } });
    const first = svc.tickMonitors(); // starts the probe, doesn't resolve yet
    const second = await svc.tickMonitors(); // in-flight → no-op, does NOT start a 2nd probe
    expect(second).toEqual([]);
    expect(calls).toBe(1); // only one probe started
    resolveProbe(false);
    await first;
  });

  it("a monitor task has no clock next-fire and is never time-due", () => {
    const monitor = task({ trigger: { kind: "monitor", check: { kind: "file-exists", path: "/p" } }, status: "monitoring" });
    expect(nextFireOf(monitor)).toBeUndefined();
    expect(dueTasks([monitor], T0 + 1_000_000)).toHaveLength(0);
  });
});

describe("parseScheduleCommand — event (on-event / fire-event)", () => {
  it("`on-event <name> <prompt>` → an event trigger", () => {
    expect(parseScheduleCommand(["on-event", "deploy", "run", "smoke", "tests"], T0)).toEqual({
      kind: "create", prompt: "run smoke tests", trigger: { kind: "event", event: "deploy" }
    });
  });
  it("`fire-event <name>` → a fireEvent command", () => {
    expect(parseScheduleCommand(["fire-event", "deploy"], T0)).toEqual({ kind: "fireEvent", event: "deploy" });
  });
  it("rejects missing names / prompt", () => {
    expect(parseScheduleCommand(["on-event", "deploy"], T0)).toMatchObject({ kind: "error" });
    expect(parseScheduleCommand(["on-event"], T0)).toMatchObject({ kind: "error" });
    expect(parseScheduleCommand(["fire-event"], T0)).toMatchObject({ kind: "error" });
  });
});

describe("SchedulerService — event-deferred + chaining", () => {
  it("fireEvent runs only the tasks WAITING on that name", () => {
    const fired: string[] = [];
    const svc = new SchedulerService({ now: () => T0, run: (t) => fired.push(t.prompt) });
    svc.add({ prompt: "on deploy", trigger: { kind: "event", event: "deploy" } });
    svc.add({ prompt: "on release", trigger: { kind: "event", event: "release" } });
    expect(svc.fireEvent("nope")).toHaveLength(0);
    expect(fired).toEqual([]);
    expect(svc.fireEvent("deploy")).toHaveLength(1);
    expect(fired).toEqual(["on deploy"]);
    // one-shot: re-firing the event doesn't re-run it
    expect(svc.fireEvent("deploy")).toHaveLength(0);
  });

  it("a task completing auto-emits `task:<id>`, so an event task chains off it", () => {
    const fired: string[] = [];
    const svc = new SchedulerService({ now: () => T0, run: (t) => fired.push(t.prompt) });
    const a = svc.add({ prompt: "step A", trigger: { kind: "once", at: T0 } }); // due now
    svc.add({ prompt: "step B after A", trigger: { kind: "event", event: `task:${a.id}` } });
    const ran = svc.tick(); // A fires → emits task:<a.id> → B fires
    expect(fired).toEqual(["step A", "step B after A"]);
    expect(ran.map((t) => t.prompt)).toEqual(["step A", "step B after A"]);
  });

  it("a 3-step chain A→B→C all fire from one tick", () => {
    const fired: string[] = [];
    const svc = new SchedulerService({ now: () => T0, run: (t) => fired.push(t.prompt) });
    const a = svc.add({ prompt: "A", trigger: { kind: "once", at: T0 } });
    const b = svc.add({ prompt: "B", trigger: { kind: "event", event: `task:${a.id}` } });
    svc.add({ prompt: "C", trigger: { kind: "event", event: `task:${b.id}` } });
    svc.tick();
    expect(fired).toEqual(["A", "B", "C"]);
  });

  it("a dormant event task with no matching emission never fires (no infinite loop)", () => {
    const fired: string[] = [];
    const svc = new SchedulerService({ now: () => T0, run: (t) => fired.push(t.prompt) });
    svc.add({ prompt: "waits forever", trigger: { kind: "event", event: "never" } });
    expect(svc.tick()).toHaveLength(0);
    expect(fired).toEqual([]);
  });
});

describe("dueTasks / nextFireOf / afterFire", () => {
  it("a once task is due at/after its time, not before", () => {
    const t = task({ trigger: { kind: "once", at: T0 + 5_000 } });
    expect(dueTasks([t], T0 + 4_999)).toHaveLength(0);
    expect(dueTasks([t], T0 + 5_000)).toHaveLength(1);
  });
  it("fired/cancelled tasks are never due and have no next fire", () => {
    expect(nextFireOf(task({ status: "fired" }))).toBeUndefined();
    expect(nextFireOf(task({ status: "cancelled" }))).toBeUndefined();
    expect(dueTasks([task({ status: "cancelled" })], T0 + 1_000_000)).toHaveLength(0);
  });
  it("afterFire: a once task becomes fired (won't re-fire)", () => {
    const fired = afterFire(task(), T0 + 5_000);
    expect(fired.status).toBe("fired");
    expect(fired.fireCount).toBe(1);
    expect(dueTasks([fired], T0 + 10_000)).toHaveLength(0);
  });
  it("afterFire: an every task re-arms to now+interval", () => {
    const every = task({ trigger: { kind: "every", intervalMs: 1_000, nextAt: T0 + 1_000 } });
    const advanced = afterFire(every, T0 + 1_000);
    expect(advanced.status).toBe("recurring");
    expect(advanced.trigger).toEqual({ kind: "every", intervalMs: 1_000, nextAt: T0 + 2_000 });
    expect(dueTasks([advanced], T0 + 1_000)).toHaveLength(0); // not due again yet
    expect(dueTasks([advanced], T0 + 2_000)).toHaveLength(1); // due at next interval
  });
});

describe("schedule times stay valid dates", () => {
  const LAST_DATE = 8.64e15;
  it("refuses `in` and `every` durations that end past the last date", () => {
    for (const sub of ["in", "every"]) {
      expect(parseScheduleCommand([sub, "100000000d", "x"], T0)).toMatchObject({ kind: "error", message: expect.stringContaining("bad duration") });
    }
    expect(parseScheduleCommand(["in", "3650d", "x"], T0)).toMatchObject({ kind: "create" });
  });
  it("a repeating task that re-arms near the last date still has a valid next time", () => {
    const far = task({ trigger: { kind: "every", intervalMs: 1_000, nextAt: LAST_DATE - 500 }, status: "recurring" });
    expect(afterFire(far, LAST_DATE - 500).trigger).toMatchObject({ nextAt: LAST_DATE });
  });
});

describe("SchedulerService (fake clock + fake runner)", () => {
  it("keeps a scheduled workflow target through firing", () => {
    const fired: ScheduledTask[] = [];
    const svc = new SchedulerService({ now: () => T0, run: (t) => fired.push(t) });
    svc.add({ prompt: "workflow /nightly notes", workflow: { command: "/nightly", args: "notes" }, trigger: { kind: "once", at: T0 } });
    svc.tick();
    expect(fired[0]?.workflow).toEqual({ command: "/nightly", args: "notes" });
  });

  it("fires due tasks exactly once on tick and persists the advance", () => {
    let now = T0;
    const fired: string[] = [];
    const store = new InMemoryScheduledTaskStore();
    const svc = new SchedulerService({ now: () => now, run: (t) => fired.push(t.prompt), store });

    svc.add({ prompt: "soon", trigger: { kind: "once", at: T0 + 1_000 } });
    expect(svc.tick()).toHaveLength(0); // not due yet
    expect(fired).toEqual([]);

    now = T0 + 1_000;
    expect(svc.tick()).toHaveLength(1);
    expect(fired).toEqual(["soon"]);

    now = T0 + 5_000;
    expect(svc.tick()).toHaveLength(0); // a once task does not re-fire
    expect(fired).toEqual(["soon"]);

    // persisted: the task is now 'fired'
    expect(store.load().find((t) => t.prompt === "soon")?.status).toBe("fired");
  });

  it("a recurring task fires each interval", () => {
    let now = T0;
    const fired: string[] = [];
    const svc = new SchedulerService({ now: () => now, run: (t) => fired.push(t.prompt) });
    svc.add({ prompt: "tick", trigger: { kind: "every", intervalMs: 1_000, nextAt: T0 + 1_000 } });
    now = T0 + 1_000; svc.tick();
    now = T0 + 2_000; svc.tick();
    now = T0 + 3_000; svc.tick();
    expect(fired).toEqual(["tick", "tick", "tick"]);
  });

  it("cancel stops a task from firing", () => {
    let now = T0;
    const fired: string[] = [];
    const svc = new SchedulerService({ now: () => now, run: (t) => fired.push(t.prompt) });
    const t = svc.add({ prompt: "no", trigger: { kind: "once", at: T0 + 1_000 } });
    expect(svc.cancel(t.id)).toBe(true);
    expect(svc.cancel("missing")).toBe(false);
    now = T0 + 2_000;
    svc.tick();
    expect(fired).toEqual([]);
  });

  it("rehydrates from a store on construction (survives restart)", () => {
    const persisted: ScheduledTask = task({ id: "sch_old", prompt: "carried over", trigger: { kind: "once", at: T0 + 1_000 } });
    const store = new InMemoryScheduledTaskStore([persisted]);
    let now = T0 + 2_000;
    const svc = new SchedulerService({ now: () => now, run: () => {}, store });
    expect(svc.list().map((t) => t.id)).toContain("sch_old");
    expect(svc.tick()).toEqual([]); // it may belong to a window that is still open
    now += 5_000;
    expect(svc.tick()).toHaveLength(1); // the carried-over task is due and fires
  });
});
