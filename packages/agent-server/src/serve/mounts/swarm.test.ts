import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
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

  it("keeps a summary subscriber at twenty frames per second with 2,000 members", async () => {
    vi.useFakeTimers();
    const hub = createSwarmHub({
      ownerId: "server-a",
      board: { queueSize: 4_096, ringSize: 4_096 },
    });
    hub.createSwarm("alpha", "swarm-token");
    const subscription = hub.subscribeEvents("alpha", { kind: "summary" });
    try {
      await subscription.next(); // opening snapshot
      for (let i = 0; i < 2_000; i += 1) {
        const event = hub.createEvent({
          swarmId: "alpha",
          runId: "run-1",
          kind: "agent.task.progress",
          nodeId: `squad-${i % 4}`,
          timestamp: new Date(1_000 + i).toISOString(),
          metadata: { memberId: `member-${i}`, text: "working" },
        });
        hub.appendEvent("alpha", event);
      }
      const start = Date.now();
      for (let i = 0; i < 20; i += 1) {
        const next = subscription.next();
        await vi.advanceTimersByTimeAsync(50);
        expect((await next)?.event).toBe("agent.task.progress");
      }
      expect(Date.now() - start).toBeGreaterThanOrEqual(950);
    } finally {
      subscription.close();
      hub.close();
      vi.useRealTimers();
    }
  });

  it("resyncs a stalled subscriber with a fresh board snapshot instead of disconnecting it", async () => {
    vi.useFakeTimers();
    const hub = createSwarmHub({ ownerId: "server-a", board: { queueSize: 8, ringSize: 256 } });
    hub.createSwarm("alpha", "swarm-token");
    const subscription = hub.subscribeEvents("alpha", { kind: "member", id: "member-0" });
    try {
      await subscription.next(); // opening snapshot
      for (let i = 0; i < 20; i += 1) {
        hub.appendEvent(
          "alpha",
          hub.createEvent({
            swarmId: "alpha",
            runId: "run-1",
            kind: "agent.task.progress",
            nodeId: "squad-1",
            timestamp: new Date(2_000 + i).toISOString(),
            metadata: { memberId: "member-0", text: `line-${i}` },
          }),
        );
      }
      const marker = await subscription.next();
      const snapshot = await subscription.next();
      expect(marker?.event).toBe("resync");
      expect(snapshot?.event).toBe("snapshot");
      expect(
        (
          snapshot?.data as {
            readonly snapshot: { readonly protocol: string; readonly members: readonly unknown[] };
          }
        ).snapshot,
      ).toMatchObject({
        protocol: "omega-society-board/v1",
        members: expect.arrayContaining([expect.objectContaining({ id: "member-0" })]),
      });
      expect(() => subscription.close()).not.toThrow();
    } finally {
      subscription.close();
      hub.close();
      vi.useRealTimers();
    }
  });

  it("replays board events from the shard log after a hub restart", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omega-swarm-board-"));
    const eventLogPath = join(directory, "events.jsonl");
    const first = createSwarmHub({ ownerId: "server-a", board: { eventLogPath } });
    first.createSwarm("alpha", "swarm-token");
    first.appendEvent(
      "alpha",
      first.createEvent({
        swarmId: "alpha",
        runId: "run-1",
        kind: "agent.task.progress",
        nodeId: "squad-1",
        metadata: { memberId: "member-0", text: "persisted" },
      }),
    );
    first.close();
    try {
      const second = createSwarmHub({ ownerId: "server-b", board: { eventLogPath } });
      try {
        const opening = await second.subscribeEvents("alpha", { kind: "summary" }).next();
        expect(
          (opening?.data as { readonly snapshot: { readonly members: readonly unknown[] } })
            .snapshot.members,
        ).toEqual(expect.arrayContaining([expect.objectContaining({ id: "member-0" })]));
      } finally {
        second.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("resumes the canonical stream after Last-Event-ID without a gap", async () => {
    const hub = createSwarmHub({ ownerId: "server-a" });
    hub.createSwarm("alpha", "swarm-token");
    const first = hub.subscribeEvents("alpha", { kind: "member", id: "member-0" });
    await first.next();
    const one = hub.createEvent({
      swarmId: "alpha",
      runId: "run-1",
      kind: "agent.task.progress",
      nodeId: "squad-1",
      metadata: { memberId: "member-0", text: "one" },
    });
    const two = hub.createEvent({
      swarmId: "alpha",
      runId: "run-1",
      kind: "agent.task.progress",
      nodeId: "squad-1",
      metadata: { memberId: "member-0", text: "two" },
    });
    hub.appendEvent("alpha", one);
    hub.appendEvent("alpha", two);
    const receivedOne = await first.next();
    first.close();
    const resumed = hub.subscribeEvents(
      "alpha",
      { kind: "member", id: "member-0" },
      `${one.runId}:${one.sequence}`,
    );
    try {
      expect((await resumed.next())?.data).toEqual(two);
    } finally {
      resumed.close();
      hub.close();
    }
    expect(receivedOne?.data).toEqual(one);
  });
});
