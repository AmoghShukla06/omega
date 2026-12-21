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
): ServeMountContext & { readonly answer?: unknown } {
  const req = Object.assign(Readable.from([JSON.stringify(body)]), {
    headers: { authorization: "Bearer swarm-token", "x-omega-actor": "operator" },
  }) as unknown as ServeMountContext["req"];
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
    const waiting = hub.lease({ swarmId: "alpha", workerId: "worker-a", waitMs: 2_000 });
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

  it("routes a member pause through the swarm control endpoint", async () => {
    const { hub, mount, close } = createSwarmMount({ ownerId: "server-a" });
    hub.createSwarm("alpha", "swarm-token");
    hub.enqueue({
      swarmId: "alpha",
      nodeId: "squad-a",
      subtaskId: "member-a",
      kind: "check",
      payload: payload("one"),
    });
    const request = context("/swarm/v1/swarms/alpha/members/member-a/pause", {
      reason: "review requested",
    });
    await mount.handle(request);
    expect(request.answer).toMatchObject({
      action: "pause",
      status: "delivered",
      receipt: { action: "pause" },
    });
    expect(hub.events("alpha")[0]?.metadata).toMatchObject({
      action: "paused",
      reason: "review requested",
    });
    close();
  });

  it("holds a member's next lease and emits a board event and chained receipt", async () => {
    const hub = createSwarmHub({ ownerId: "server-a" });
    hub.createSwarm("alpha", "swarm-token");
    hub.enqueue({
      swarmId: "alpha",
      nodeId: "squad-a",
      subtaskId: "member-a",
      kind: "check",
      payload: payload("one"),
    });

    const paused = hub.control({
      swarmId: "alpha",
      scope: "member",
      action: "pause",
      targetId: "member-a",
      actor: "operator",
    });
    expect(paused.status).toBe("delivered");
    expect(await hub.lease({ swarmId: "alpha", workerId: "worker-a", waitMs: 0 })).toBeUndefined();
    expect(hub.events("alpha")[0]).toMatchObject({
      kind: "agent.control",
      metadata: { action: "paused", taskId: "member-a" },
    });

    const resumed = hub.control({
      swarmId: "alpha",
      scope: "member",
      action: "resume",
      targetId: "member-a",
      actor: "operator",
    });
    const lease = await hub.lease({ swarmId: "alpha", workerId: "worker-a", waitMs: 0 });
    expect(lease?.item.subtaskId).toBe("member-a");
    expect(resumed.receipt.previousHash).toBe(paused.receipt.hash);
    hub.close();
  });

  it("revokes a running lease so the next heartbeat reports the worker lost", async () => {
    const hub = createSwarmHub({ ownerId: "server-a" });
    hub.createSwarm("alpha", "swarm-token");
    hub.enqueue({
      swarmId: "alpha",
      nodeId: "squad-a",
      subtaskId: "member-a",
      kind: "check",
      payload: payload("one"),
    });
    const lease = await hub.lease({ swarmId: "alpha", workerId: "worker-a", waitMs: 0 });
    const stopped = hub.control({
      swarmId: "alpha",
      scope: "member",
      action: "stop",
      targetId: "member-a",
      actor: "operator",
    });
    expect(stopped.status).toBe("delivered");
    expect(
      hub.heartbeat({
        swarmId: "alpha",
        workerId: "worker-a",
        leases: [{ leaseId: lease!.leaseId, fence: lease!.fence }],
      }),
    ).toEqual({ renewed: 0, lost: 1 });
    expect(hub.events("alpha")[0]).toMatchObject({ metadata: { action: "stopped" } });
    hub.close();
  });

  it("delivers a steer on the next lease and retries with the same idempotency key", async () => {
    const hub = createSwarmHub({ ownerId: "server-a" });
    hub.createSwarm("alpha", "swarm-token");
    const enqueued = hub.enqueue({
      swarmId: "alpha",
      nodeId: "squad-a",
      subtaskId: "member-a",
      kind: "check",
      payload: payload("one"),
    });
    const steered = hub.control({
      swarmId: "alpha",
      scope: "member",
      action: "steer",
      targetId: "member-a",
      note: "check the failing assertion",
      actor: "operator",
    });
    const lease = await hub.lease({ swarmId: "alpha", workerId: "worker-a", waitMs: 0 });
    expect(lease?.item.steerNotes).toEqual(["check the failing assertion"]);
    hub.fail({
      swarmId: "alpha",
      leaseId: lease!.leaseId,
      fence: lease!.fence,
      error: "worker_lost",
      retryable: false,
    });
    const retried = hub.control({
      swarmId: "alpha",
      scope: "member",
      action: "retry",
      targetId: "member-a",
      actor: "operator",
    });
    const retriedLease = await hub.lease({ swarmId: "alpha", workerId: "worker-a", waitMs: 0 });
    expect(retried.status).toBe("delivered");
    expect(retriedLease?.item.idempotencyKey).toBe(enqueued.item.idempotencyKey);
    expect(hub.receipts("alpha")).toHaveLength(2);
    expect(hub.events("alpha")).toHaveLength(2);
    expect(steered.event.metadata).toMatchObject({
      action: "steered",
      reason: "check the failing assertion",
    });
    expect(steered.receipt).toMatchObject({
      reason: "steer note queued",
      noteLength: 27,
      noteSha256: expect.stringMatching(/^sha256:/u),
    });
    hub.close();
  });
});
