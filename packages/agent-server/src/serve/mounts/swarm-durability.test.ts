import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createSwarmDispatchExecutor,
  createSwarmHubDispatchClient,
  createWorkQueue,
  createWorkQueueSqliteEventStore,
  type SocietyWorkerExecutorContext,
  type ShardWorkQueue,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSwarmHub, type SwarmHub, type SwarmHubOptions, type SwarmLease } from "./swarm.js";

let directory: string;
const hubs: SwarmHub[] = [];
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "omega-swarm-durability-"));
});
afterEach(() => {
  for (const hub of hubs.splice(0)) hub.close();
  rmSync(directory, { recursive: true, force: true });
});

const databasePath = (): string => path.join(directory, "hub.sqlite");
function open(options: SwarmHubOptions = {}): SwarmHub {
  const hub = createSwarmHub({ ownerId: "hub-a", databasePath: databasePath(), ...options });
  hub.createSwarm("alpha", "swarm-token");
  hubs.push(hub);
  return hub;
}
function shut(hub: SwarmHub): void {
  hubs.splice(hubs.indexOf(hub), 1);
  hub.close();
}
const enqueue = (hub: SwarmHub, subtaskId: string, maxAttempts?: number) =>
  hub.enqueue({
    swarmId: "alpha",
    nodeId: "squad",
    subtaskId,
    kind: "check",
    payload: { objective: subtaskId },
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
  });
const lease = async (hub: SwarmHub): Promise<SwarmLease> =>
  (await hub.lease({ swarmId: "alpha", workerId: "w", waitMs: 0 }))!;
const complete = (hub: SwarmHub, held: SwarmLease, artifact: string) =>
  hub.complete({
    swarmId: "alpha",
    leaseId: held.leaseId,
    fence: held.fence,
    result: { artifact },
  });
const boardStatus = (hub: SwarmHub, subtaskId: string) =>
  hub.queryMembers("alpha").members.find((member) => member.id === `squad/${subtaskId}`)?.status;

describe("swarm hub results across a restart", () => {
  it.skipIf(process.platform === "win32")(
    "keeps its file to its own user, a file left open to others included",
    () => {
      const files = ["", "-wal", "-shm"].map((suffix) => `${databasePath()}${suffix}`);
      const shared = (): string[] =>
        files.filter(
          (file) => ((statSync(file, { throwIfNoEntry: false })?.mode ?? 0) & 0o077) !== 0,
        );
      const first = open();
      enqueue(first, "a");
      expect(statSync(databasePath()).size).toBeGreaterThan(0);
      expect(shared()).toEqual([]);
      shut(first);
      chmodSync(databasePath(), 0o644);
      enqueue(open(), "b");
      expect(shared()).toEqual([]);
    },
  );

  it("numbers results as they settle and resumes `after` with none lost and none repeated", async () => {
    const first = open();
    for (const id of ["a", "b", "c"]) enqueue(first, id);
    const [a, b, c] = [await lease(first), await lease(first), await lease(first)];
    complete(first, c, "C"); // settles out of enqueue order
    const [seen] = first.results("alpha");
    complete(first, a, "A");
    shut(first);

    const second = open();
    const later = second.results("alpha", seen!.sequence);
    expect(later.map((result) => result.result?.artifact)).toEqual(["A"]);
    // The worker's lease died with the old hub's fence; the member runs again and settles after the rest.
    expect(() => complete(second, b, "stale")).toThrow(/fence/u);
    second.control({
      swarmId: "alpha",
      scope: "member",
      action: "retry",
      actor: "op",
      targetId: "b",
    });
    complete(second, await lease(second), "B");
    expect(second.results("alpha", later[0]!.sequence).map((r) => r.result?.artifact)).toEqual([
      "B",
    ]);
    expect(second.results("alpha").map((r) => r.result?.artifact)).toEqual(["C", "A", "B"]);
  });

  it("remembers a done key after the queue dropped it, so its effect never runs twice", async () => {
    let now = 1_000;
    const hub = open({ now: () => now });
    enqueue(hub, "a");
    complete(hub, await lease(hub), "A");
    now += 120_000;
    vi.useFakeTimers();
    shut(hub);
    const again = createSwarmHub({
      ownerId: "hub-b",
      databasePath: databasePath(),
      now: () => now,
    });
    hubs.push(again);
    again.createSwarm("alpha", "swarm-token");
    now += 120_000;
    vi.advanceTimersByTime(1_000);
    vi.useRealTimers();

    const queue = createWorkQueue({
      eventStore: createWorkQueueSqliteEventStore({ databasePath: databasePath() }),
    });
    expect(queue.size()).toBe(0);
    queue.close?.();
    expect(enqueue(again, "a")).toMatchObject({ deduped: true, item: { state: "done" } });
    expect(await again.lease({ swarmId: "alpha", workerId: "w", waitMs: 0 })).toBeUndefined();
  });

  it("keeps the result and the board row of a member that settled just before a crash", async () => {
    const store = createWorkQueueSqliteEventStore({ databasePath: databasePath() });
    const queue = createWorkQueue({ eventStore: store });
    const first = open({ queue });
    enqueue(first, "a");
    const held = await lease(first);
    // The queue stored the completion and the process died before anything else was written.
    queue.complete(held.leaseId, { result: { artifact: "A" } });
    shut(first);
    queue.close?.();

    const second = open();
    expect(second.results("alpha")).toMatchObject([{ status: "done", result: { artifact: "A" } }]);
    expect(boardStatus(second, "a")).toBe("ok");
  });
});

describe("swarm hub controls across a restart", () => {
  it("keeps hold, pause, stop, undelivered steer notes and the receipt chain", async () => {
    const first = open();
    const control = (
      hub: SwarmHub,
      action: "hold" | "release" | "pause" | "steer",
      targetId?: string,
    ) =>
      hub.control({
        swarmId: "alpha",
        scope: targetId === undefined ? "swarm" : "member",
        action,
        actor: "op",
        ...(targetId === undefined ? {} : { targetId }),
        ...(action === "steer" ? { note: "look at the logs" } : {}),
      });
    enqueue(first, "paused");
    enqueue(first, "steered");
    control(first, "pause", "paused");
    control(first, "steer", "steered");
    control(first, "hold");
    shut(first);

    const second = open();
    const next = () => second.lease({ swarmId: "alpha", workerId: "w", waitMs: 0 });
    expect(await next()).toBeUndefined();
    control(second, "release");
    expect((await next())?.item).toMatchObject({
      subtaskId: "steered",
      steerNotes: [{ note: "look at the logs", from: "op" }],
    });
    expect(await next()).toBeUndefined();
    const receipts = second.receipts("alpha");
    expect(receipts.map((receipt) => receipt.action)).toEqual([
      "pause",
      "steer",
      "hold",
      "release",
    ]);
    expect(receipts[3]!.previousHash).toBe(receipts[2]!.hash);
  });
});

describe("swarm hub upkeep", () => {
  it("shows a member that died with its worker on the board, and a retried one as retrying", async () => {
    let now = 1_000;
    const hub = open({ now: () => now });
    enqueue(hub, "dies", 1);
    await lease(hub);
    for (const status of ["running", "failed"]) {
      now += 31_000;
      hub.createSwarm("alpha", "swarm-token");
      // Another member's poll sweeps; the hub's own timer does the same when nobody polls.
      await hub.lease({ swarmId: "alpha", workerId: "w", waitMs: 0 });
      expect(boardStatus(hub, "dies")).toBe(status);
    }
    expect(hub.results("alpha")).toMatchObject([
      { status: "dead", error: expect.stringContaining("lease expired") },
    ]);
  });

  it("notices a dead worker by itself when nobody polls", async () => {
    vi.useFakeTimers();
    try {
      const hub = open();
      enqueue(hub, "dies", 1);
      await lease(hub);
      vi.advanceTimersByTime(35_000);
      expect(hub.demand("alpha")).toMatchObject([{ queued: 1, leased: 0 }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds only live work in the queue, the log and the board however many members settle", async () => {
    const queueStore = createWorkQueueSqliteEventStore({ databasePath: databasePath() });
    const hub = open({ board: { ringSize: 128 } });
    const settle = async (from: number, to: number): Promise<number> => {
      for (let index = from; index < to; index += 1) {
        enqueue(hub, `m-${index}`);
        complete(hub, await lease(hub), `r-${index}`);
        if (index % 50 === 0) await new Promise((resolve) => setImmediate(resolve));
      }
      const db = new DatabaseSync(databasePath());
      const count = (sql: string) => Number((db.prepare(sql).get() as { n: number }).n);
      const board = count("SELECT COUNT(*) AS n FROM omega_swarm_board_events");
      const log = queueStore.load().length;
      db.close();
      expect(board).toBeLessThanOrEqual(2 * Math.max(128, 2 * to));
      expect(log).toBeLessThan(3 * 1_000 + 10);
      return log;
    };
    await settle(0, 1_100);
    await settle(1_100, 2_200);
    expect(hub.results("alpha", hub.results("alpha").at(-4)!.sequence)).toHaveLength(3);
    expect(hub.results("alpha")).toHaveLength(2_200);
    queueStore.close?.();
  }, 120_000);

  it("reads no settled item and no other swarm's item while workers wait for work", async () => {
    const queue: ShardWorkQueue = createWorkQueue({});
    const reads: number[] = [];
    const counting: ShardWorkQueue = {
      ...queue,
      list: (filter) => {
        const items = queue.list(filter);
        reads.push(items.length);
        return items;
      },
    };
    const hub = open({ queue: counting });
    for (let index = 0; index < 500; index += 1) {
      enqueue(hub, `m-${index}`);
      complete(hub, await lease(hub), "done");
    }
    hub.enqueue({ swarmId: "beta", nodeId: "n", subtaskId: "s", kind: "k", payload: {} });
    reads.length = 0;
    await Promise.all(
      Array.from({ length: 50 }, (_, worker) =>
        hub.lease({ swarmId: "alpha", workerId: `w-${worker}`, waitMs: 0 }),
      ),
    );
    expect(reads.reduce((total, size) => total + size, 0)).toBe(0);
  });
});

describe("a planner on the hub", () => {
  const context = (id: string): SocietyWorkerExecutorContext => ({
    subtask: { id, role: "implement", successCriterion: "done", dependsOn: [] },
    meshInbox: "",
    dependencyHandoffs: [],
    dependencyContext: "",
    recalledMemory: "",
    adoptedCapabilities: "",
  });
  const input = (id: string, signal?: AbortSignal) => ({
    societyId: "squad",
    nodeId: "squad",
    subtaskId: id,
    objective: id,
    assignee: "member",
    meshInbox: "",
    context: context(id),
    ...(signal === undefined ? {} : { signal }),
  });

  it.each(["retry", "reassign"] as const)(
    "gets the one result of a running member after %s, not a failure",
    async (action) => {
      const hub = open();
      const execute = createSwarmDispatchExecutor(
        createSwarmHubDispatchClient(hub, { pollMs: 5 }),
        {
          swarmId: "alpha",
        },
      );
      const answer = execute(input("m"));
      await vi.waitFor(() => expect(hub.demand("alpha")).toHaveLength(1));
      const labels = { role: "implement", pool: "gpu" };
      await hub.lease({ swarmId: "alpha", workerId: "w1", waitMs: 0, labels });
      hub.control({
        swarmId: "alpha",
        scope: "member",
        action,
        actor: "op",
        targetId: "m",
        ...(action === "reassign" ? { labels: { pool: "gpu" } } : {}),
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      const second = await hub.lease({ swarmId: "alpha", workerId: "w2", waitMs: 0, labels });
      complete(hub, second!, "second copy");
      await expect(answer).resolves.toBe("second copy");
    },
  );

  it("stops remote work when it stops waiting: a queued member is never leased, a running one loses its lease", async () => {
    const hub = open();
    const execute = createSwarmDispatchExecutor(createSwarmHubDispatchClient(hub, { pollMs: 5 }), {
      swarmId: "alpha",
    });
    const stop = new AbortController();
    const running = execute(input("running", stop.signal));
    await vi.waitFor(() => expect(hub.demand("alpha")).toMatchObject([{ queued: 1 }]));
    const held = await lease(hub);
    const queued = execute(input("queued", stop.signal));
    await vi.waitFor(() => expect(hub.demand("alpha")).toMatchObject([{ queued: 1, leased: 1 }]));
    stop.abort(new Error("over"));
    await expect(running).rejects.toThrow("over");
    await expect(queued).rejects.toThrow("over");
    await vi.waitFor(() => expect(hub.demand("alpha")).toEqual([]));
    expect(await hub.lease({ swarmId: "alpha", workerId: "w", waitMs: 0 })).toBeUndefined();
    expect(
      hub.heartbeat({
        swarmId: "alpha",
        workerId: "w",
        leases: [{ leaseId: held.leaseId, fence: held.fence }],
      }),
    ).toMatchObject({ renewed: 0, lost: 1 });
  });
});
