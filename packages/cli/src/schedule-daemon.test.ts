/**
 * W2-08 — schedule daemon proof: the drain loop is deterministic under an injected clock (no
 * Date.now in any assertion path, no network, no timers — tests call tick() directly).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createScheduleDaemon,
  createScheduleSurfaceBeaconWriter,
  isScheduleDaemonAlive,
  isScheduleSurfaceAlive,
  readScheduleDaemonHeartbeat,
  readScheduleSurfaceBeacon,
  resolveScheduleDaemonHeartbeatPath,
  resolveScheduleSurfaceBeaconPath,
  SCHEDULE_DAEMON_HEARTBEAT_MIN_TTL_MS,
  SCHEDULE_SURFACE_BEACON_TTL_MS,
  type ScheduleDaemonNotification
} from "./schedule-daemon.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import {
  InMemoryScheduledTaskStore,
  type ScheduledTask,
  type ScheduleTrigger
} from "./chat/scheduler.js";

const T0 = 1_750_000_000_000; // fixed epoch base — every timestamp below derives from the injected clock

function task(partial: {
  id: string;
  prompt?: string;
  trigger: ScheduleTrigger;
  status?: ScheduledTask["status"];
}): ScheduledTask {
  const status =
    partial.status ??
    (partial.trigger.kind === "every"
      ? "recurring"
      : partial.trigger.kind === "event"
        ? "waiting"
        : partial.trigger.kind === "monitor"
          ? "monitoring"
          : "pending");
  return {
    id: partial.id,
    prompt: partial.prompt ?? `prompt for ${partial.id}`,
    trigger: partial.trigger,
    status,
    createdAt: T0 - 60_000,
    fireCount: 0
  };
}

let tmpRoots: string[] = [];
function tmpWorkspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-schedule-daemon-"));
  tmpRoots.push(root);
  return root;
}

/** Materialize the workspace scheduler store file (the beacon writer only referees real stores). */
function seedSchedulerStore(workspaceRoot: string): void {
  mkdirSync(path.join(workspaceRoot, ".omega"), { recursive: true });
  writeFileSync(path.join(workspaceRoot, ".omega", "scheduled-tasks.json"), "[]\n", "utf8");
}

afterEach(() => {
  for (const root of tmpRoots) rmSync(root, { recursive: true, force: true });
  tmpRoots = [];
});

interface HarnessOptions {
  readonly tasks?: readonly ScheduledTask[];
  readonly surfaceAlive?: boolean;
  readonly runStatus?: string;
  readonly runThrows?: boolean;
  readonly dueRun?: { queued: number };
  readonly dueRunThrows?: boolean;
  readonly handoff?: {
    readonly chainOk?: boolean;
    readonly drained: number;
    readonly completed: number;
    readonly failed: number;
    readonly records?: readonly { id: string; sessionId: string; status: string; runId?: string; artifactRunId?: string }[];
  };
  readonly handoffThrows?: boolean;
}

function harness(options: HarnessOptions = {}) {
  const workspaceRoot = tmpWorkspace();
  const store = new InMemoryScheduledTaskStore(options.tasks ?? []);
  const firedPrompts: string[] = [];
  const notifications: ScheduleDaemonNotification[] = [];
  let now = T0;
  const daemon = createScheduleDaemon({
    workspaceRoot,
    now: () => now,
    tickMs: 15_000,
    pid: 4242,
    store,
    surfaceAlive: () => options.surfaceAlive === true,
    runScheduledPrompt: async (t) => {
      if (options.runThrows === true) throw new Error("runner exploded");
      firedPrompts.push(t.prompt);
      return { runId: `run-${t.id}`, status: options.runStatus ?? "completed" };
    },
    ...(options.dueRun !== undefined || options.dueRunThrows === true
      ? {
          drainDurableTaskDueRuns: async () => {
            if (options.dueRunThrows === true) throw new Error("schedules file unreadable");
            return {
              receiptId: "rcpt-1",
              schedules: 1,
              due: options.dueRun!.queued,
              queued: options.dueRun!.queued,
              alreadyQueued: 0,
              skipped: 0
            };
          }
        }
      : {}),
    ...(options.handoff !== undefined || options.handoffThrows === true
      ? {
          drainHandoffRuns: async () => {
            if (options.handoffThrows === true) throw new Error("handoff queue unreadable");
            return {
              chainOk: options.handoff!.chainOk ?? true,
              drained: options.handoff!.drained,
              completed: options.handoff!.completed,
              failed: options.handoff!.failed,
              records: options.handoff!.records ?? []
            };
          }
        }
      : {}),
    notify: (event) => notifications.push(event)
  });
  return {
    workspaceRoot,
    store,
    daemon,
    firedPrompts,
    notifications,
    setNow(next: number) {
      now = next;
    }
  };
}

describe("schedule daemon tick", () => {
  it("fires a due once-task as a durable run, advances it, and notifies with the receipt", async () => {
    const h = harness({ tasks: [task({ id: "a", trigger: { kind: "once", at: T0 - 1_000 } })] });
    const receipt = await h.daemon.tick();

    expect(receipt.at).toBe(T0); // injected clock, verbatim
    expect(receipt.deferredToSurface).toBe(false);
    expect(receipt.fired).toEqual([
      { taskId: "a", prompt: "prompt for a", runId: "run-a", status: "completed" }
    ]);
    expect(h.firedPrompts).toEqual(["prompt for a"]);

    const persisted = h.store.load().find((t) => t.id === "a")!;
    expect(persisted.status).toBe("fired");
    expect(persisted.lastFiredAt).toBe(T0);
    expect(persisted.fireCount).toBe(1);

    const fired = h.notifications.find((n) => n.kind === "schedule-fired");
    expect(fired).toMatchObject({ kind: "schedule-fired", taskId: "a", runId: "run-a", status: "completed", at: T0 });
  });

  it("re-arms a recurring task to now + interval and leaves not-due tasks untouched", async () => {
    const h = harness({
      tasks: [
        task({ id: "every", trigger: { kind: "every", intervalMs: 60_000, nextAt: T0 - 5 } }),
        task({ id: "later", trigger: { kind: "once", at: T0 + 120_000 } })
      ]
    });
    const receipt = await h.daemon.tick();

    expect(receipt.fired.map((f) => f.taskId)).toEqual(["every"]);
    const persisted = h.store.load();
    const every = persisted.find((t) => t.id === "every")!;
    expect(every.status).toBe("recurring");
    expect(every.trigger).toEqual({ kind: "every", intervalMs: 60_000, nextAt: T0 + 60_000 });
    const later = persisted.find((t) => t.id === "later")!;
    expect(later.status).toBe("pending");
    expect(later.fireCount).toBe(0);
  });

  it("chains event tasks off a fired task's completion event in the same tick", async () => {
    const h = harness({
      tasks: [
        task({ id: "up", trigger: { kind: "once", at: T0 - 1 } }),
        task({ id: "down", trigger: { kind: "event", event: "task:up" } })
      ]
    });
    const receipt = await h.daemon.tick();
    expect(receipt.fired.map((f) => f.taskId)).toEqual(["up", "down"]);
    expect(h.store.load().every((t) => t.status === "fired")).toBe(true);
  });

  it("defers the chat-store drain to a live surface but still drains durable-task due-run", async () => {
    const h = harness({
      tasks: [task({ id: "a", trigger: { kind: "once", at: T0 - 1_000 } })],
      surfaceAlive: true,
      dueRun: { queued: 2 }
    });
    const receipt = await h.daemon.tick();

    expect(receipt.deferredToSurface).toBe(true);
    expect(receipt.fired).toEqual([]);
    expect(h.firedPrompts).toEqual([]);
    expect(h.store.load()[0]!.status).toBe("pending"); // untouched — the surface owns it
    expect(receipt.dueRun).toMatchObject({ receiptId: "rcpt-1", queued: 2 });
    expect(h.notifications).toEqual([
      expect.objectContaining({ kind: "due-run-drained", queued: 2, at: T0 })
    ]);
  });

  it("never sends a scheduled workflow to the model as prompt text; it stays due for a chat surface", async () => {
    const workflowTask: ScheduledTask = {
      ...task({ id: "wf", prompt: "workflow /nightly notes", trigger: { kind: "once", at: T0 - 1 } }),
      workflow: { command: "/nightly", args: "notes" }
    };
    const h = harness({ tasks: [workflowTask, task({ id: "plain", trigger: { kind: "once", at: T0 - 1 } })] });
    const receipt = await h.daemon.tick();
    expect(h.firedPrompts).toEqual(["prompt for plain"]);
    expect(receipt.fired.map((fired) => fired.taskId)).toEqual(["plain"]);
    expect(h.store.load().find((stored) => stored.id === "wf")?.status).toBe("pending");
    expect(h.notifications).toContainEqual(expect.objectContaining({ kind: "schedule-fired", taskId: "wf", status: "deferred" }));
    await h.daemon.tick();
    expect(h.notifications.filter((event) => event.kind === "schedule-fired" && event.taskId === "wf")).toHaveLength(1);
  });

  it("keeps a task due (retry next tick) when the runner throws, without blocking siblings", async () => {
    const h = harness({ tasks: [task({ id: "a", trigger: { kind: "once", at: T0 - 1 } })], runThrows: true });
    const first = await h.daemon.tick();
    expect(first.fired).toEqual([]);
    expect(h.store.load()[0]!.status).toBe("pending"); // NOT advanced — still due

    // Same store, healthy runner: the task fires on a later tick.
    const firedPrompts: string[] = [];
    let now = T0 + 30_000;
    const retry = createScheduleDaemon({
      workspaceRoot: h.workspaceRoot,
      now: () => now,
      tickMs: 15_000,
      pid: 4243,
      store: h.store,
      surfaceAlive: () => false,
      runScheduledPrompt: async (t) => {
        firedPrompts.push(t.prompt);
        return { status: "completed" };
      }
    });
    const second = await retry.tick();
    expect(second.fired.map((f) => f.taskId)).toEqual(["a"]);
    expect(firedPrompts).toEqual(["prompt for a"]);
    expect(now).toBe(T0 + 30_000);
  });

  it("reports a due-run drain failure in the receipt without failing the tick", async () => {
    const h = harness({ dueRunThrows: true });
    const receipt = await h.daemon.tick();
    expect(receipt.dueRun).toBeUndefined();
    expect(receipt.dueRunError).toBe("schedules file unreadable");
  });

  it("W3-12: drains queued handoffs and notifies with the completed durable runs", async () => {
    const h = harness({
      handoff: {
        drained: 1,
        completed: 1,
        failed: 0,
        records: [{ id: "h1", sessionId: "chat-ab12", status: "completed", runId: "run-h1", artifactRunId: "run-h1" }]
      }
    });
    const receipt = await h.daemon.tick();
    expect(receipt.handoff).toMatchObject({ chainOk: true, drained: 1, completed: 1, failed: 0 });
    expect(h.notifications).toContainEqual(
      expect.objectContaining({ kind: "handoff-drained", at: T0, completed: 1, failed: 0 })
    );
  });

  it("W3-12: handoffs drain even while deferring visible fires to a live surface", async () => {
    const h = harness({
      tasks: [task({ id: "a", trigger: { kind: "once", at: T0 - 1_000 } })],
      surfaceAlive: true,
      handoff: { drained: 1, completed: 1, failed: 0 }
    });
    const receipt = await h.daemon.tick();
    expect(receipt.deferredToSurface).toBe(true);
    expect(receipt.fired).toEqual([]); // schedule fire deferred to the terminal
    expect(receipt.handoff).toMatchObject({ drained: 1 }); // but the offload still ran
  });

  it("W3-12: notifies a fail-closed handoff queue (verification failed → nothing ran)", async () => {
    const h = harness({ handoff: { chainOk: false, drained: 0, completed: 0, failed: 0 } });
    await h.daemon.tick();
    expect(h.notifications).toContainEqual(
      expect.objectContaining({ kind: "handoff-drained", chainOk: false, drained: 0 })
    );
  });

  it("W3-12: reports a handoff drain failure without failing the tick or emitting a notification", async () => {
    const h = harness({ handoffThrows: true });
    const receipt = await h.daemon.tick();
    expect(receipt.handoff).toBeUndefined();
    expect(receipt.handoffError).toBe("handoff queue unreadable");
    expect(h.notifications.some((n) => n.kind === "handoff-drained")).toBe(false);
  });

  it("skips an overlapping drain but still refreshes the heartbeat", async () => {
    const workspaceRoot = tmpWorkspace();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let now = T0;
    const daemon = createScheduleDaemon({
      workspaceRoot,
      now: () => now,
      tickMs: 15_000,
      pid: 7,
      store: new InMemoryScheduledTaskStore([task({ id: "slow", trigger: { kind: "once", at: T0 - 1 } })]),
      surfaceAlive: () => false,
      runScheduledPrompt: async () => {
        await gate; // a long model run keeps the first drain in flight
        return { status: "completed" };
      }
    });
    const first = daemon.tick();
    await Promise.resolve(); // let the first tick reach the awaited runner
    now = T0 + 15_000;
    const second = await daemon.tick();
    expect(second.skippedInFlight).toBe(true);
    expect(second.fired).toEqual([]);
    // Heartbeat refreshed by the skipped tick — the armed chip never flaps during long runs.
    const beat = readScheduleDaemonHeartbeat(resolveScheduleDaemonHeartbeatPath(workspaceRoot))!;
    expect(beat.at).toBe(T0 + 15_000);
    release!();
    const settled = await first;
    expect(settled.fired.map((f) => f.taskId)).toEqual(["slow"]);
  });
});

describe("daemon heartbeat (the '⏰ daemon armed' chip contract)", () => {
  it("writes an atomic heartbeat each tick with the injected clock, alive within TTL, stale after", async () => {
    const h = harness();
    await h.daemon.tick();

    const file = resolveScheduleDaemonHeartbeatPath(h.workspaceRoot);
    const beat = readScheduleDaemonHeartbeat(file)!;
    expect(beat).toMatchObject({ pid: 4242, at: T0, tickMs: 15_000, ticks: 1 });
    expect(existsSync(`${file}.${process.pid}.tmp`)).toBe(false); // tmp+rename left no residue

    expect(isScheduleDaemonAlive(beat, T0)).toBe(true);
    expect(isScheduleDaemonAlive(beat, T0 + 45_000)).toBe(true); // 3 ticks
    expect(isScheduleDaemonAlive(beat, T0 + 45_001)).toBe(false);
    expect(isScheduleDaemonAlive(undefined, T0)).toBe(false);
  });

  it("honors the minimum TTL floor for fast tick cadences", () => {
    const beat = { pid: 1, at: T0, tickMs: 100, ticks: 1, firedTotal: 0 };
    expect(isScheduleDaemonAlive(beat, T0 + SCHEDULE_DAEMON_HEARTBEAT_MIN_TTL_MS)).toBe(true);
    expect(isScheduleDaemonAlive(beat, T0 + SCHEDULE_DAEMON_HEARTBEAT_MIN_TTL_MS + 1)).toBe(false);
  });

  it("reads a corrupt heartbeat as not-alive instead of crashing", async () => {
    const h = harness();
    await h.daemon.tick();
    const file = resolveScheduleDaemonHeartbeatPath(h.workspaceRoot);
    const raw = readFileSync(file, "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    // Corruption: truncate mid-JSON.
    writeFileSync(file, raw.slice(0, 10), "utf8");
    expect(readScheduleDaemonHeartbeat(file)).toBeUndefined();
    expect(isScheduleDaemonAlive(readScheduleDaemonHeartbeat(file), T0)).toBe(false);
  });

  it("stop() removes the heartbeat so the chip drops promptly", async () => {
    const h = harness();
    await h.daemon.tick();
    const file = resolveScheduleDaemonHeartbeatPath(h.workspaceRoot);
    expect(existsSync(file)).toBe(true);
    h.daemon.stop();
    expect(existsSync(file)).toBe(false);
  });
});

describe("surface beacon (live terminal owns firing)", () => {
  /** A workspace the user trusted: only there are its schedules loaded, so only there is there anything to defer. */
  function trustedWorkspace(): { readonly workspaceRoot: string; readonly env: NodeJS.ProcessEnv } {
    const workspaceRoot = tmpWorkspace();
    const env = { ...process.env, OMEGA_HOME: path.join(tmpWorkspace(), ".omega") };
    recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "test", env });
    return { workspaceRoot, env };
  }

  it("throttled writer: first write lands, a write inside the interval is skipped, after it lands", () => {
    const { workspaceRoot, env } = trustedWorkspace();
    seedSchedulerStore(workspaceRoot);
    const write = createScheduleSurfaceBeaconWriter({ workspaceRoot, surface: "tui", pid: 99, env });
    const file = resolveScheduleSurfaceBeaconPath(workspaceRoot);

    write(T0);
    expect(readScheduleSurfaceBeacon(file)).toEqual({ pid: 99, at: T0, surface: "tui" });
    write(T0 + 2_000); // inside the 10s write interval — skipped
    expect(readScheduleSurfaceBeacon(file)!.at).toBe(T0);
    write(T0 + 10_000);
    expect(readScheduleSurfaceBeacon(file)!.at).toBe(T0 + 10_000);
  });

  it("never seeds .omega into a workspace that has no scheduler store (nothing to referee)", () => {
    const { workspaceRoot, env } = trustedWorkspace();
    const write = createScheduleSurfaceBeaconWriter({ workspaceRoot, surface: "chat-line", pid: 99, env });
    write(T0);
    expect(existsSync(resolveScheduleSurfaceBeaconPath(workspaceRoot))).toBe(false);
    expect(existsSync(path.join(workspaceRoot, ".omega"))).toBe(false);
    // The store appearing later (first /schedule) turns the beacon on for the NEXT write.
    seedSchedulerStore(workspaceRoot);
    write(T0 + 1); // throttle does not count the skipped attempt
    expect(readScheduleSurfaceBeacon(resolveScheduleSurfaceBeaconPath(workspaceRoot))).toEqual({ pid: 99, at: T0 + 1, surface: "chat-line" });
  });

  it("beacon freshness gates the daemon default surfaceAlive probe", () => {
    const beacon = { pid: 1, at: T0, surface: "chat-line" };
    expect(isScheduleSurfaceAlive(beacon, T0 + SCHEDULE_SURFACE_BEACON_TTL_MS)).toBe(true);
    expect(isScheduleSurfaceAlive(beacon, T0 + SCHEDULE_SURFACE_BEACON_TTL_MS + 1)).toBe(false);
    expect(isScheduleSurfaceAlive(undefined, T0)).toBe(false);
  });
});
