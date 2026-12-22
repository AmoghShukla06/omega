import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createWorkQueue,
  createWorkQueueSqliteEventStore,
  type ShardWorkQueue,
} from "./harness-os/process-queue/index.js";

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "omega-queue-operator-"));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const open = (file = "queue.sqlite"): ShardWorkQueue =>
  createWorkQueue({
    eventStore: createWorkQueueSqliteEventStore({ databasePath: path.join(directory, file) }),
    leaseVisibilityMs: 1_000,
  });
const add = (queue: ShardWorkQueue, key: string, tenantId = "a") =>
  queue.enqueue(
    { idempotencyKey: key, kind: "work", payload: { key }, tenantId, maxAttempts: 1 },
    { now: 0 },
  ).item;

describe("work queue operator mutations", () => {
  it("requeues a leased item in place, with new data and no attempt used, in one durable event", () => {
    const queue = open();
    const item = add(queue, "k");
    const lease = queue.lease("w1", { now: 10 })!;
    const before = queue.listEvents().length;

    // Past its deadline and not yet swept: an operator's action needs no live lease token.
    const next = queue.requeue(item.id, "moved", {
      now: 5_000,
      payload: { key: "k", pool: "big" },
    });
    expect(next).toMatchObject({ id: item.id, state: "queued", attempts: 0, lastError: "moved" });
    expect(queue.listEvents()).toHaveLength(before + 1);
    expect(() => queue.complete(lease.leaseId, { now: 5_001 })).toThrow(/lease/u);
    queue.close?.();

    const reopened = open();
    const again = reopened.lease("w2", { now: 6_000 })!;
    expect(again.item).toMatchObject({ id: item.id, payload: { pool: "big" } });
    reopened.close?.();
  });

  it("cancels a queued or an expired leased item in one event and releases its key", () => {
    const queue = open();
    const queued = add(queue, "queued");
    const leased = add(queue, "leased");
    queue.lease("w1", { now: 10, tenantId: "a", idempotencyKey: "leased" });

    expect(queue.cancel(queued.id, "stopped", { now: 20 })).toMatchObject({ state: "failed" });
    expect(queue.cancel(leased.id, "stopped", { now: 9_000 })).toMatchObject({ state: "failed" });
    expect(() => queue.cancel(leased.id, "again")).toThrow(/not queued or leased/u);
    expect(queue.lease("w2", { now: 9_000 })).toBeUndefined();
    expect(add(queue, "queued").id).not.toBe(queued.id);
    queue.close?.();
  });

  it("sweeps only the tenant asked for, and still finds a lease a heartbeat had extended", () => {
    const queue = open();
    add(queue, "one", "a");
    add(queue, "two", "b");
    const mine = queue.lease("w", { now: 0, tenantId: "a" })!;
    queue.lease("w", { now: 0, tenantId: "b" });
    queue.heartbeat(mine.leaseId, { now: 900 });

    expect(queue.expireLeases({ now: 1_500, tenantId: "a" })).toEqual([]);
    expect(
      queue.expireLeases({ now: 1_500, tenantId: "b" }).map((item) => item.idempotencyKey),
    ).toEqual(["two"]);
    expect(queue.expireLeases({ now: 1_901 }).map((item) => item.idempotencyKey)).toEqual(["one"]);
    expect(queue.getByLease(mine.leaseId)).toBeUndefined();
    queue.close?.();
  });
});

describe("work queue checkpoints on a shared log", () => {
  it("never drops an event another writer stored, and keeps the settled items asked for", () => {
    const first = open();
    const second = open();
    const kept = add(first, "kept");
    add(first, "dropped");
    for (const key of ["kept", "dropped"])
      first.complete(first.lease("w", { now: 10, tenantId: "a", idempotencyKey: key })!.leaseId, {
        now: 20,
      });
    second.refresh();
    const late = add(first, "late");

    second.checkpoint({ now: 100, keep: (item) => item.id === kept.id });
    first.refresh();
    for (const queue of [first, second]) {
      expect(queue.get(kept.id)).toMatchObject({ state: "done" });
      expect(queue.get(late.id)).toMatchObject({ state: "queued" });
      expect(queue.size()).toBe(2);
      expect(queue.listEvents()).toHaveLength(0);
    }
    first.close?.();
    second.close?.();
  });

  it("keeps this queue's in-memory heartbeat when another writer checkpoints", () => {
    const owner = open();
    add(owner, "k");
    const lease = owner.lease("w", { now: 0 })!;
    const other = open();
    owner.heartbeat(lease.leaseId, { now: 900 });
    other.checkpoint({ now: 950 });
    expect(owner.expireLeases({ now: 1_500 })).toEqual([]);
    expect(owner.complete(lease.leaseId, { now: 1_600 })).toMatchObject({ state: "done" });
    owner.close?.();
    other.close?.();
  });
});
