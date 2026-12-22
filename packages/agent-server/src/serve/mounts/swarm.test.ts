import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createTenantLeaseSqliteStore, createWorkQueue, type JsonObject } from "@omega/core";
import type { ServeMountContext } from "./types.js";
import { createSwarmMount, createSwarmHub } from "./swarm.js";

const payload = (value: string): JsonObject => ({ value });

function context(
  pathname: string,
  body: JsonObject,
  principal: ServeMountContext["principal"] = { kind: "token" },
): ServeMountContext {
  const req = Readable.from([JSON.stringify(body)]) as unknown as ServeMountContext["req"];
  const response = {
    headersSent: false,
    writeHead: () => undefined,
    write: () => true,
    end: () => undefined,
  };
  let answer: unknown;
  const result = {
    method: "POST",
    pathname,
    studioPage: false,
    req,
    res: response as unknown as ServeMountContext["res"],
    cors: {},
    tokenAccepted: true,
    principal,
    upstream: { host: "127.0.0.1", port: 1, token: "test" },
    authorize: async () => undefined,
    authorizeAction: async () => undefined,
    draining: () => false,
    health: () => ({ status: 200, body: {} as never }),
    sendJson: (_status, value) => {
      answer = value;
    },
    sendError: (status, code, message) => {
      answer = { status, error: { code, message } };
    },
  } as ServeMountContext & { readonly answer?: unknown };
  Object.defineProperty(result, "answer", { get: () => answer });
  return result;
}

describe("swarm hub", () => {
  it("keeps one owner per shard and fences a stale owner after takeover", async () => {
    let now = 1_000;
    const store = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
    const first = createSwarmHub({
      leaseStore: store,
      ownerId: "server-a",
      shardCount: 1,
      now: () => now,
    });
    const second = createSwarmHub({
      leaseStore: store,
      ownerId: "server-b",
      shardCount: 1,
      now: () => now,
    });
    first.createSwarm("alpha", "shared-token");
    second.createSwarm("alpha", "shared-token");
    const lease = first.enqueue({
      swarmId: "alpha",
      nodeId: "node-a",
      subtaskId: "task-a",
      kind: "check",
      payload: payload("one"),
    });
    expect(() =>
      second.enqueue({
        swarmId: "alpha",
        nodeId: "node-b",
        subtaskId: "task-b",
        kind: "check",
        payload: payload("two"),
      }),
    ).toThrow(/shard/);
    const held = await first.lease({ swarmId: "alpha", workerId: "worker-a", waitMs: 0 });
    expect(held).toMatchObject({ item: { id: lease.item.id } });
    now += 31_000;
    second.createSwarm("alpha", "shared-token");
    expect(first.owns("alpha", 0, held!.fence)).toBe(false);
    expect(() =>
      first.complete({ swarmId: "alpha", leaseId: held!.leaseId, fence: held!.fence }),
    ).toThrow(/fence|shard/);
    first.close();
    second.close();
    store.close();
  });

  it("leases, renews, completes, and wakes a long poll when work is enqueued", async () => {
    const hub = createSwarmHub({ ownerId: "server-a", shardCount: 1 });
    hub.createSwarm("alpha", "swarm-token");
    const waiting = hub.lease({
      swarmId: "alpha",
      workerId: "worker-a",
      labels: { pool: "local" },
      waitMs: 2_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    hub.enqueue({
      swarmId: "alpha",
      nodeId: "node-a",
      subtaskId: "task-a",
      kind: "check",
      labels: { pool: "local" },
      payload: payload("one"),
    });
    const lease = await waiting;
    expect(lease?.item.labels).toEqual({ pool: "local" });
    const renewed = hub.renew({ swarmId: "alpha", leaseId: lease!.leaseId, fence: lease!.fence });
    expect(renewed.state).toBe("leased");
    const done = hub.complete({
      swarmId: "alpha",
      leaseId: lease!.leaseId,
      fence: lease!.fence,
      result: payload("done"),
    });
    expect(done.state).toBe("done");
    expect(hub.results("alpha")).toHaveLength(1);
    hub.close();
  });

  it("extends a lease on heartbeat without writing a durable event", async () => {
    let now = 1_000;
    const queue = createWorkQueue({ now: () => now });
    const hub = createSwarmHub({ ownerId: "server-a", shardCount: 1, queue, now: () => now });
    hub.createSwarm("alpha", "swarm-token");
    hub.enqueue({
      swarmId: "alpha",
      nodeId: "node-a",
      subtaskId: "task-a",
      kind: "check",
      payload: payload("one"),
    });
    const lease = await hub.lease({ swarmId: "alpha", workerId: "worker-a", waitMs: 0 });
    const logged = queue.listEvents().length;
    now += 10_000;
    const beat = hub.heartbeat({
      swarmId: "alpha",
      workerId: "worker-a",
      leases: [{ leaseId: lease!.leaseId, fence: lease!.fence }],
    });
    expect(beat).toEqual({ renewed: 1, lost: 0 });
    expect(queue.listEvents()).toHaveLength(logged);
    expect(queue.get(lease!.item.id)?.leaseExpiresAt).toBeGreaterThan(lease!.leaseExpiresAt);
    hub.close();
  });

  it("serves the existing run poll through the serve credential", async () => {
    const { hub, mount, close } = createSwarmMount({ ownerId: "server-a" });
    hub.enqueue({
      swarmId: "default",
      nodeId: "node-a",
      subtaskId: "task-a",
      kind: "run",
      payload: { id: "run-1", status: "queued" },
    });
    const request = context("/runs/claim-next", { workerId: "worker-a" });
    await mount.handle(request);
    expect(request.answer).toEqual({ record: { id: "run-1", status: "queued" } });
    close();
  });
});

describe("swarm hub placement", () => {
  it("leases an item only to a labelled worker that satisfies its requires labels", async () => {
    const hub = createSwarmHub({ ownerId: "server-a", shardCount: 1 });
    hub.createSwarm("alpha", "swarm-token");
    const enqueue = (subtaskId: string, labels: Record<string, string>) =>
      hub.enqueue({
        swarmId: "alpha",
        nodeId: "node-a",
        subtaskId,
        kind: "member",
        labels,
        payload: payload(subtaskId),
      });
    enqueue("gpu", { gpu: "a10" });
    expect(await hub.lease({ swarmId: "alpha", workerId: "bare-1", waitMs: 0 })).toBeUndefined();
    const cpu = { pool: "cpu" };
    expect(
      await hub.lease({ swarmId: "alpha", workerId: "cpu-1", labels: cpu, waitMs: 0 }),
    ).toBeUndefined();
    const gpu = await hub.lease({
      swarmId: "alpha",
      workerId: "gpu-1",
      labels: { gpu: "a10", pool: "gpu" },
      waitMs: 0,
    });
    expect(gpu?.item.subtaskId).toBe("gpu");
    enqueue("any", {});
    expect(
      (await hub.lease({ swarmId: "alpha", workerId: "cpu-1", labels: cpu, waitMs: 0 }))?.item
        .subtaskId,
    ).toBe("any");
    hub.close();
  });

  it("reports queued and leased demand grouped by requires labels", async () => {
    const hub = createSwarmHub({ ownerId: "server-a", shardCount: 2 });
    hub.createSwarm("alpha", "swarm-token");
    const enqueue = (subtaskId: string, labels: Record<string, string>) =>
      hub.enqueue({
        swarmId: "alpha",
        nodeId: `node-${subtaskId}`,
        subtaskId,
        kind: "member",
        labels,
        payload: payload(subtaskId),
      });
    enqueue("c", { gpu: "a10", zone: "us" });
    enqueue("d", { zone: "us", gpu: "a10" });
    await hub.lease({
      swarmId: "alpha",
      workerId: "w",
      labels: { gpu: "a10", zone: "us" },
      waitMs: 0,
    });
    enqueue("a", {});
    enqueue("b", {});
    const demand = [...hub.demand("alpha")].sort(
      (left, right) => Object.keys(left.requires).length - Object.keys(right.requires).length,
    );
    expect(demand).toEqual([
      { requires: {}, queued: 2, leased: 0 },
      { requires: { gpu: "a10", zone: "us" }, queued: 1, leased: 1 },
    ]);
    hub.close();
  });
});
