import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { droppedSchedulesNotice, FileScheduledTaskStore, resolveScheduledTaskStorePath, workspaceScheduledTaskStore } from "./scheduler-store.js";
import { drainDueScheduledTaskStore, SchedulerService, type ScheduledTask, type SchedulerServiceDeps } from "./scheduler.js";

const sample: ScheduledTask = {
  id: "sch_1",
  prompt: "do it",
  trigger: { kind: "once", at: 123 },
  status: "pending",
  createdAt: 1,
  fireCount: 0
};

describe("FileScheduledTaskStore", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "omega-sched-store-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("round-trips tasks through the .omega path", () => {
    const file = resolveScheduledTaskStorePath(dir);
    expect(file).toBe(path.join(dir, ".omega", "scheduled-tasks.json"));
    const store = new FileScheduledTaskStore(file);
    expect(store.load()).toEqual([]); // missing file → empty
    store.save([sample]);
    expect(new FileScheduledTaskStore(file).load()).toEqual([sample]); // fresh instance reads it back
  });

  it("a corrupt file reads as empty (never crashes the session)", () => {
    const file = resolveScheduledTaskStorePath(dir);
    new FileScheduledTaskStore(file).save([sample]); // creates the dir
    writeFileSync(file, "{ not json", "utf8");
    expect(new FileScheduledTaskStore(file).load()).toEqual([]);
  });

  it("a non-array JSON reads as empty", () => {
    const file = path.join(dir, "x.json");
    writeFileSync(file, JSON.stringify({ not: "an array" }), "utf8");
    expect(new FileScheduledTaskStore(file).load()).toEqual([]);
  });

  it("load() leaves out entries that are not usable tasks, and save() keeps them in the file", () => {
    const file = path.join(dir, "mixed.json");
    const unusable = [
      { ...sample, id: "far-once", trigger: { kind: "once", at: 8.64e15 + 1 } },
      { ...sample, id: "far-every", trigger: { kind: "every", intervalMs: 1_000, nextAt: 9e15 } },
      { ...sample, id: "no-interval", trigger: { kind: "every", intervalMs: 0, nextAt: 1 } },
      { ...sample, id: "text-time", trigger: { kind: "once", at: "soon" } },
      { ...sample, id: "no-trigger", trigger: null },
      { ...sample, id: "no-check", trigger: { kind: "monitor" } },
      null,
      "text"
    ];
    writeFileSync(file, JSON.stringify([...unusable, sample]), "utf8");
    const store = new FileScheduledTaskStore(file);
    expect(store.load()).toEqual([sample]);
    store.save([{ ...sample, status: "fired" }]);
    expect(store.load()).toEqual([{ ...sample, status: "fired" }]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([{ ...sample, status: "fired" }, ...unusable]);
  });

  it("save pretty-prints (human-inspectable)", () => {
    const file = path.join(dir, "p.json");
    new FileScheduledTaskStore(file).save([sample]);
    expect(readFileSync(file, "utf8")).toContain("\n  "); // indented
  });
});

describe("several chats on one stored schedule", () => {
  let file: string;
  let now: number;
  let fired: string[];
  beforeEach(() => {
    file = resolveScheduledTaskStorePath(mkdtempSync(path.join(tmpdir(), "omega-sched-shared-")));
    now = 1_000_000;
    fired = [];
  });
  afterEach(() => { rmSync(path.dirname(path.dirname(file)), { recursive: true, force: true }); });

  const window = (name: string, deps: Partial<SchedulerServiceDeps> = {}): SchedulerService => new SchedulerService({
    ...deps,
    now: () => now,
    run: (task) => { fired.push(`${name}:${task.prompt}`); },
    store: new FileScheduledTaskStore(file)
  });
  const prompts = (tasks: readonly ScheduledTask[]): string[] => tasks.map((task) => task.prompt);
  const once = (prompt: string, at: number) => ({ prompt, trigger: { kind: "once" as const, at } });

  it("each window lists and keeps the tasks the other one adds, fires and cancels", () => {
    const a = window("a");
    const b = window("b");
    const first = b.add(once("b-one", now + 600_000));
    expect(prompts(a.list())).toEqual(["b-one"]);
    a.add(once("a-two", now + 1_000));
    b.add(once("b-three", now + 600_000));
    now += 1_000;
    a.tick();
    expect(b.cancel(first.id)).toBe(true);
    expect(a.cancel(first.id)).toBe(false);
    for (const list of [a.list(), b.list(), new FileScheduledTaskStore(file).load()]) {
      expect(list.map((task) => [task.prompt, task.status])).toEqual([
        ["b-one", "cancelled"], ["a-two", "fired"], ["b-three", "pending"]
      ]);
    }
  });

  it("a due task fires in one window only, and in the window that created it while that one is open", () => {
    window("earlier").add(once("left over", now + 1_000));
    const a = window("a");
    const b = window("b");
    b.add(once("from b", now + 1_000));
    now += 1_000;
    a.tick();
    b.tick();
    a.tick();
    expect(fired).toEqual(["b:from b"]);
    now += 5_000;
    a.tick();
    b.tick();
    expect(fired).toEqual(["b:from b", "a:left over"]);
  });

  it("a task stays with its window when the other one is opened later and checks first", async () => {
    const met = { evaluateMonitor: async () => true };
    const a = window("a", met);
    a.add({ prompt: "repeats", trigger: { kind: "every", intervalMs: 7_000, nextAt: now + 7_000 } });
    a.add(once("once", now + 7_000));
    a.add({ prompt: "watches", trigger: { kind: "monitor", check: { kind: "file-exists", path: "x" } } });
    const b = window("b", met);
    await b.tickMonitors();
    await a.tickMonitors();
    for (let second = 0; second < 30; second += 1) {
      now += 1_000;
      b.tick();
      await b.tickMonitors();
      a.tick();
    }
    expect(fired).toEqual(["a:watches", "a:repeats", "a:once", "a:repeats", "a:repeats", "a:repeats"]);
  });

  it("after a restart a stored task fires a few seconds late once, and then on time", async () => {
    window("closed").add({ prompt: "repeats", trigger: { kind: "every", intervalMs: 60_000, nextAt: now + 1_000 } });
    window("closed").add({ prompt: "watches", trigger: { kind: "monitor", check: { kind: "file-exists", path: "x" } } });
    const a = window("a", { evaluateMonitor: async () => true });
    now += 1_000;
    a.tick();
    await a.tickMonitors();
    expect(fired).toEqual([]);
    now += 5_000;
    a.tick();
    await a.tickMonitors();
    expect(fired).toEqual(["a:repeats", "a:watches"]);
    now += 60_000;
    a.tick();
    expect(fired).toEqual(["a:repeats", "a:watches", "a:repeats"]);
  });

  it("another window picks up a due task once its own window has not fired it for some seconds", () => {
    const a = window("a");
    window("closed").add(once("orphan", now + 1_000));
    now += 1_000;
    expect(a.tick()).toEqual([]);
    now += 5_000;
    expect(prompts(a.tick())).toEqual(["orphan"]);
    expect(a.tick()).toEqual([]);
  });

  it("a drain keeps a task that was added, and a cancel that was made, while it was firing", async () => {
    const a = window("a");
    const store = new FileScheduledTaskStore(file);
    const repeating = a.add({ prompt: "slow", trigger: { kind: "every", intervalMs: 1_000, nextAt: now } });
    a.add(once("plain", now));
    await drainDueScheduledTaskStore({
      store,
      now,
      fire: async (task) => {
        if (task.id !== repeating.id) return;
        a.add(once("added meanwhile", now + 600_000));
        a.cancel(repeating.id);
      }
    });
    expect(store.load().map((task) => [task.prompt, task.status])).toEqual([
      ["slow", "cancelled"], ["plain", "fired"], ["added meanwhile", "pending"]
    ]);
  });

  it("a task whose run throws stays due, and the others still count as fired", () => {
    let broken = true;
    const service = new SchedulerService({
      now: () => now,
      run: (task) => {
        if (task.prompt === "flaky" && broken) throw new Error("no surface");
        fired.push(task.prompt);
      },
      store: new FileScheduledTaskStore(file)
    });
    service.add(once("flaky", now));
    service.add(once("fine", now));
    expect(() => service.tick()).toThrow("no surface");
    broken = false;
    service.tick();
    expect(fired).toEqual(["fine", "flaky"]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a store that cannot be written still runs this window's tasks once each", () => {
    mkdirSync(path.dirname(file), { recursive: true });
    chmodSync(path.dirname(file), 0o500);
    try {
      const a = window("a");
      a.add(once("kept in memory", now));
      expect(prompts(a.list())).toEqual(["kept in memory"]);
      a.tick();
      a.tick();
      expect(fired).toEqual(["a:kept in memory"]);
      chmodSync(path.dirname(file), 0o700);
      window("b").add(once("from b", now + 600_000));
      a.add(once("later", now + 600_000));
      expect(prompts(new FileScheduledTaskStore(file).load()).sort()).toEqual(["from b", "kept in memory", "later"]);
    } finally {
      chmodSync(path.dirname(file), 0o700);
    }
  });
});

describe("droppedSchedulesNotice", () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-sched-dropped-"));
    env = { ...process.env, OMEGA_HOME: path.join(dir, "omega-home") };
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("counts the tasks that can still fire, and is silent when none can", () => {
    expect(droppedSchedulesNotice(dir, env)).toBeUndefined();
    const store = workspaceScheduledTaskStore(dir, env);
    store.save([{ ...sample, status: "fired" }, { ...sample, id: "sch_2", status: "cancelled" }]);
    expect(droppedSchedulesNotice(dir, env)).toBeUndefined();
    store.save([sample, ...(["recurring", "waiting", "monitoring", "fired"] as const).map((status) => ({ ...sample, id: status, status }))]);
    expect(droppedSchedulesNotice(dir, env)).toContain("4 scheduled tasks will not run: in a folder you have not trusted");
  });

  it("keeps the tasks when the folder was trusted meanwhile, and says so when they cannot be written", () => {
    workspaceScheduledTaskStore(dir, env).save([sample]);
    recordDirectoryTrustDecision({ workspaceRoot: dir, decision: "trusted", sessionId: "dropped", env });
    writeFileSync(path.join(dir, ".omega"), "not a folder");
    expect(droppedSchedulesNotice(dir, env)).toBe("1 scheduled task will not run: Omega could not write .omega/scheduled-tasks.json.");
    rmSync(path.join(dir, ".omega"));
    expect(droppedSchedulesNotice(dir, env)).toBeUndefined();
    expect(new FileScheduledTaskStore(resolveScheduledTaskStorePath(dir)).load()).toEqual([sample]);
  });
});
