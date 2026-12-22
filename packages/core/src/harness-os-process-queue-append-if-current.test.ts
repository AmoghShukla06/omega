// A queue on a store with `appendIfCurrent` (the Postgres store on its default client) does each operation
// in ONE store round trip: it runs on the state it holds, and the conditional append either stores the
// event or hands back the newer events to apply before running again. These tests pin the round-trip
// count and the cases where a stale copy must not decide: a dedupe, an empty lease, and a lease refused
// on a deadline a peer has since extended.
import { describe, expect, it } from "vitest";

import {
  WorkQueueError,
  createWorkQueue,
  type WorkQueueEvent,
  type WorkQueueEventStore,
} from "./harness-os/process-queue/index.js";

function sharedLog() {
  const rows: WorkQueueEvent[] = [];
  const calls = { load: 0, loadAfter: 0, append: 0, appendIfCurrent: 0 };
  const open = (conditional = true): WorkQueueEventStore => ({
    load: () => {
      calls.load += 1;
      return rows.slice();
    },
    loadAfter: (seq) => {
      calls.loadAfter += 1;
      return rows.filter((event) => event.seq > seq);
    },
    append: (event) => {
      calls.append += 1;
      if (rows.some((row) => row.seq === event.seq)) {
        throw new WorkQueueError("append_conflict", `seq ${event.seq} taken`);
      }
      rows.push(event);
    },
    ...(conditional
      ? {
          appendIfCurrent: (event: WorkQueueEvent, expectedLastSeq: number) => {
            calls.appendIfCurrent += 1;
            const newer = rows.filter((row) => row.seq > expectedLastSeq);
            if (newer.length > 0) return { appended: false as const, newer };
            rows.push(event);
            return { appended: true as const };
          },
        }
      : {}),
  });
  const reset = () => {
    calls.load = 0;
    calls.loadAfter = 0;
    calls.append = 0;
    calls.appendIfCurrent = 0;
  };
  return { rows, calls, open, reset };
}

function queueOn(store: WorkQueueEventStore, prefix: string) {
  let itemN = 0;
  let leaseN = 0;
  return createWorkQueue({
    eventStore: store,
    leaseVisibilityMs: 30_000,
    mintItemId: () => `${prefix}item-${(itemN += 1)}`,
    mintLeaseId: () => `${prefix}lease-${(leaseN += 1)}`,
  });
}

const job = (key: string) => ({ idempotencyKey: key, kind: "subtask", payload: { key } });

describe("work queue on a store with appendIfCurrent", () => {
  it("does each operation that writes in one round trip and never reads before writing", () => {
    const log = sharedLog();
    const queue = queueOn(log.open(), "a-");
    log.reset();
    queue.enqueue(job("k1"), { now: 1 });
    const leased = queue.lease("w", { now: 2 })!;
    queue.renewLease(leased.leaseId, { now: 3 });
    queue.complete(leased.leaseId, { now: 4 });
    expect(log.calls).toEqual({ load: 0, loadAfter: 0, append: 0, appendIfCurrent: 4 });
    expect(log.rows.map((event) => event.type)).toEqual([
      "enqueued",
      "leased",
      "lease_renewed",
      "completed",
    ]);
  });

  it("a store without appendIfCurrent keeps reading before each write", () => {
    const log = sharedLog();
    const queue = queueOn(log.open(false), "a-");
    log.reset();
    queue.enqueue(job("k1"), { now: 1 });
    expect(log.calls).toEqual({ load: 0, loadAfter: 1, append: 1, appendIfCurrent: 0 });
  });

  it("a writer that is behind catches up from the append's answer and dedupes instead of queueing twice", () => {
    const log = sharedLog();
    const a = queueOn(log.open(), "a-");
    const b = queueOn(log.open(), "b-");
    a.enqueue(job("same"), { now: 1 });
    log.reset();
    const second = b.enqueue(job("same"), { now: 2 });
    expect(second.deduped).toBe(true);
    expect(second.item.id).toBe("a-item-1");
    expect(log.rows.filter((event) => event.type === "enqueued")).toHaveLength(1);
    // one conditional append (answered with A's event), then one read to confirm the dedupe
    expect(log.calls).toEqual({ load: 0, loadAfter: 1, append: 0, appendIfCurrent: 1 });
  });

  it("an empty lease is confirmed against the log, so a worker sees work enqueued after it opened", () => {
    const log = sharedLog();
    const worker = queueOn(log.open(), "w-");
    const producer = queueOn(log.open(), "p-");
    expect(worker.lease("w", { now: 1 })).toBeUndefined();
    producer.enqueue(job("late"), { now: 2 });
    const leased = worker.lease("w", { now: 3 });
    expect(leased?.item.idempotencyKey).toBe("late");
  });

  it("a lease refused on a deadline a peer has extended is re-read and granted", () => {
    const log = sharedLog();
    const holder = queueOn(log.open(), "h-");
    holder.enqueue(job("long"), { now: 0 });
    const leased = holder.lease("w", { now: 0 })!;
    // A second handle on the same lease (the same worker after a restart) opens with the 30 s deadline.
    const restarted = queueOn(log.open(), "r-");
    holder.renewLease(leased.leaseId, { now: 20_000 });
    // restarted still believes the lease ended at 30 s; at 40 s its own copy says expired
    const renewed = restarted.renewLease(leased.leaseId, { now: 40_000 });
    expect(renewed.leaseExpiresAt).toBe(70_000);
  });

  it("every handle replays to the same state as a fresh queue over the log", () => {
    const log = sharedLog();
    const a = queueOn(log.open(), "a-");
    const b = queueOn(log.open(), "b-");
    a.enqueue(job("x"), { now: 1 });
    b.enqueue(job("y"), { now: 2 });
    const first = a.lease("wa", { now: 3 })!;
    const second = b.lease("wb", { now: 4 })!;
    expect(second.item.id).not.toBe(first.item.id);
    b.complete(second.leaseId, { now: 5 });
    a.complete(first.leaseId, { now: 6 });
    a.refresh();
    b.refresh();
    const fresh = queueOn(log.open(), "f-");
    expect(a.list()).toEqual(fresh.list());
    expect(b.list()).toEqual(fresh.list());
    expect(log.rows.map((event) => event.seq)).toEqual(log.rows.map((_, index) => index));
  });

  it("a store failure is not retried or re-read", () => {
    const log = sharedLog();
    const store = log.open();
    let fail = false;
    const failing: WorkQueueEventStore = {
      ...store,
      appendIfCurrent: (event, expectedLastSeq) => {
        if (fail) throw new Error("database is down");
        return store.appendIfCurrent!(event, expectedLastSeq);
      },
    };
    const queue = queueOn(failing, "a-");
    fail = true;
    log.reset();
    expect(() => queue.enqueue(job("k"), { now: 1 })).toThrow(/database is down/u);
    expect(log.calls.loadAfter).toBe(0);
  });
});
