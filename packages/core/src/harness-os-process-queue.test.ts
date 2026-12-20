// Durable work queue (3C.2 idempotency / 3C.4 fair scheduling / 3C.5 budget backoff).
//
// These tests EXECUTE the real queue against real temp files: real JSONL appends,
// real "restarts" (a fresh createWorkQueue on the same path), and a real mid-line
// truncation for the torn-tail crash case. Nothing on the path under test is mocked;
// time and id minting are injected for determinism, per the module's own ports.

import { existsSync, mkdtempSync, readFileSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  WorkQueueError,
  WorkQueueLeaseExpiredError,
  WorkQueueStaleLeaseError,
  WorkQueueUnknownLeaseError,
  createWorkQueue,
  createWorkQueuePostgresEventStore,
  createWorkQueueSqliteEventStore,
  type WorkQueueItem,
  type WorkQueueOptions,
  type WorkQueuePostgresQueryClient
} from "./harness-os/process-queue/index.js";

// --- fixtures --------------------------------------------------------------

const require = createRequire(import.meta.url);

interface TestSqliteDatabase {
  prepare(sql: string): { get(): unknown };
  close(): void;
}

interface TestSqliteModule {
  readonly DatabaseSync: new (databasePath: string) => TestSqliteDatabase;
}

function queueFile(): string {
  return join(mkdtempSync(join(tmpdir(), "omega-work-queue-")), "queue", "events.jsonl");
}

function sqliteCount(databasePath: string, table: string): number {
  const { DatabaseSync } = require("node:sqlite") as TestSqliteModule;
  const db = new DatabaseSync(databasePath);
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { readonly n: number };
    return row.n;
  } finally {
    db.close();
  }
}

class MemoryWorkQueuePostgresClient implements WorkQueuePostgresQueryClient {
  readonly rows: Array<{ readonly event_seq: number; readonly payload_json: string }> = [];

  query(sql: string, params: readonly unknown[] = []): readonly Record<string, unknown>[] {
    if (/CREATE\s+(SCHEMA|TABLE|INDEX)/i.test(sql)) {
      return [];
    }
    if (/SELECT\s+payload_json::text/i.test(sql)) {
      return this.rows
        .slice()
        .sort((a, b) => a.event_seq - b.event_seq)
        .map((row) => ({ payload_json: row.payload_json }));
    }
    if (/INSERT\s+INTO/i.test(sql)) {
      const eventSeq = Number(params[0]);
      const payloadJson = String(params[14]);
      const existing = this.rows.findIndex((row) => row.event_seq === eventSeq);
      const row = { event_seq: eventSeq, payload_json: payloadJson };
      if (existing >= 0) {
        this.rows[existing] = row;
      } else {
        this.rows.push(row);
      }
      return [];
    }
    throw new Error(`unexpected SQL: ${sql}`);
  }
}

/**
 * Deterministic id mints so restarts and assertions are readable. A restarted queue gets a
 * distinct `prefix`: replay rebuilds the issued-lease set, and the queue fails closed on a
 * mint that re-issues an already-issued lease id.
 */
function mints(prefix = ""): Pick<WorkQueueOptions, "mintItemId" | "mintLeaseId"> {
  let itemN = 0;
  let leaseN = 0;
  return {
    mintItemId: () => `${prefix}item-${(itemN += 1)}`,
    mintLeaseId: () => `${prefix}lease-${(leaseN += 1)}`
  };
}

function makeQueue(overrides: WorkQueueOptions = {}) {
  return createWorkQueue({ now: () => 0, ...mints(), ...overrides });
}

const T0 = 1_000;

// --- idempotency (3C.2) ------------------------------------------------------

describe("work queue idempotency (3C.2)", () => {
  it("dedups a duplicate idempotencyKey against a live item and appends no second event", () => {
    const queue = makeQueue();
    const first = queue.enqueue({ idempotencyKey: "effect-1", kind: "send", payload: { to: "a" } }, { now: T0 });
    expect(first.deduped).toBe(false);
    const dup = queue.enqueue({ idempotencyKey: "effect-1", kind: "send", payload: { to: "b" } }, { now: T0 + 1 });
    expect(dup.deduped).toBe(true);
    expect(dup.item).toEqual(first.item); // the EXISTING item, payload unchanged
    expect(queue.size()).toBe(1);
    expect(queue.listEvents()).toHaveLength(1); // dedup is a read, not a mutation
  });

  it("scopes dedup per tenant: the same key across tenants is two effects, never a cross-tenant read", () => {
    const queue = makeQueue();
    const a = queue.enqueue({ idempotencyKey: "shared-key", kind: "send", payload: { to: "tenant-a-secret" }, tenantId: "tenant-a" }, { now: T0 });
    expect(a.deduped).toBe(false);

    // Tenant B reusing the SAME key is a NEW effect: no dedup, and tenant A's payload never leaks.
    const b = queue.enqueue({ idempotencyKey: "shared-key", kind: "send", payload: { to: "tenant-b-target" }, tenantId: "tenant-b" }, { now: T0 + 1 });
    expect(b.deduped).toBe(false);
    expect(b.item.id).not.toBe(a.item.id);
    expect(b.item.payload).toEqual({ to: "tenant-b-target" });
    expect(queue.size()).toBe(2);

    // Within ONE tenant the guarantee still holds: same (tenant, key) is a read of the original.
    const dupA = queue.enqueue({ idempotencyKey: "shared-key", kind: "send", payload: { to: "changed" }, tenantId: "tenant-a" }, { now: T0 + 2 });
    expect(dupA.deduped).toBe(true);
    expect(dupA.item).toEqual(a.item);
    expect(queue.size()).toBe(2);
    expect(queue.listEvents()).toHaveLength(2);

    // An untenanted submission shares a scope only with untenanted work - not with either tenant.
    const unscoped = queue.enqueue({ idempotencyKey: "shared-key", kind: "send", payload: {} }, { now: T0 + 3 });
    expect(unscoped.deduped).toBe(false);

    // The lookup is scoped the same way as enqueue.
    expect(queue.getLiveByIdempotencyKey("shared-key", "tenant-a")?.id).toBe(a.item.id);
    expect(queue.getLiveByIdempotencyKey("shared-key", "tenant-b")?.id).toBe(b.item.id);
    expect(queue.getLiveByIdempotencyKey("shared-key")?.id).toBe(unscoped.item.id);
    expect(queue.getLiveByIdempotencyKey("shared-key", "tenant-c")).toBeUndefined();
  });

  it("still dedups while leased and after done (the effect must never happen twice)", () => {
    const queue = makeQueue();
    queue.enqueue({ idempotencyKey: "k", kind: "send", payload: {} }, { now: T0 });
    const lease = queue.lease("w1", { now: T0 })!;
    expect(queue.enqueue({ idempotencyKey: "k", kind: "send", payload: {} }, { now: T0 }).deduped).toBe(true);
    queue.complete(lease.leaseId, { now: T0 + 1 });
    const afterDone = queue.enqueue({ idempotencyKey: "k", kind: "send", payload: {} }, { now: T0 + 2 });
    expect(afterDone.deduped).toBe(true);
    expect(afterDone.item.state).toBe("done");
  });

  it("releases the key on dead/failed: a re-enqueue is a NEW attempt lineage, old item kept for audit", () => {
    // A dead/failed item has no recorded successful completion; external effects may be uncertain.
    // Key release allows a new submission, not proof that replaying its effect is safe.
    const queue = makeQueue();
    queue.enqueue({ idempotencyKey: "k", kind: "send", payload: {}, maxAttempts: 1 }, { now: T0 });
    const l1 = queue.lease("w1", { now: T0 })!;
    queue.fail(l1.leaseId, "boom-1", { now: T0 + 1 }); // attempts 1, requeued
    const l2 = queue.lease("w1", { now: T0 + 2 })!;
    const dead = queue.fail(l2.leaseId, "boom-2", { now: T0 + 3 }); // attempts 2 > 1 => dead
    expect(dead.state).toBe("dead");

    const retry = queue.enqueue({ idempotencyKey: "k", kind: "send", payload: {} }, { now: T0 + 4 });
    expect(retry.deduped).toBe(false);
    expect(retry.item.id).not.toBe(dead.id); // fresh lineage
    expect(retry.item.attempts).toBe(0);
    expect(queue.get(dead.id)?.state).toBe("dead"); // audit trail intact
    expect(queue.getLiveByIdempotencyKey("k")?.id).toBe(retry.item.id);
  });
});

// --- leasing, settle, expiry -------------------------------------------------

describe("work queue leasing", () => {
  it("lease -> complete happy path; the settled lease is then stale", () => {
    const queue = makeQueue();
    queue.enqueue({ idempotencyKey: "k", kind: "job", payload: { n: 1 } }, { now: T0 });
    const lease = queue.lease("w1", { now: T0 })!;
    expect(lease.item.state).toBe("leased");
    expect(lease.item.leaseExpiresAt).toBe(T0 + 30_000);
    const done = queue.complete(lease.leaseId, { now: T0 + 5 });
    expect(done.state).toBe("done");
    expect(done.leaseId).toBeUndefined();
    expect(() => queue.complete(lease.leaseId, { now: T0 + 6 })).toThrowError(WorkQueueStaleLeaseError);
  });

  it("throws typed errors: unknown lease, stale lease, expired lease (fail-closed, no lost update)", () => {
    const queue = makeQueue({ leaseVisibilityMs: 100 });
    queue.enqueue({ idempotencyKey: "k", kind: "job", payload: {} }, { now: T0 });
    expect(() => queue.complete("never-issued", { now: T0 })).toThrowError(WorkQueueUnknownLeaseError);

    const lease = queue.lease("w1", { now: T0 })!;
    // Past the visibility deadline the holder may neither complete nor fail: sweep owns requeue.
    expect(() => queue.complete(lease.leaseId, { now: T0 + 101 })).toThrowError(WorkQueueLeaseExpiredError);
    expect(() => queue.fail(lease.leaseId, "late", { now: T0 + 101 })).toThrowError(WorkQueueLeaseExpiredError);
    expect(queue.get(lease.item.id)?.state).toBe("leased"); // errors mutated nothing

    queue.expireLeases({ now: T0 + 101 });
    expect(() => queue.complete(lease.leaseId, { now: T0 + 102 })).toThrowError(WorkQueueStaleLeaseError);
    const err = capture(() => queue.complete(lease.leaseId, { now: T0 + 102 }));
    expect((err as WorkQueueError).code).toBe("stale_lease");
  });

  it("expired leases return to queued with attempts+1 and are re-leasable under a NEW lease id", () => {
    const queue = makeQueue({ leaseVisibilityMs: 100 });
    queue.enqueue({ idempotencyKey: "k", kind: "job", payload: {} }, { now: T0 });
    const first = queue.lease("w1", { now: T0 })!;
    const expired = queue.expireLeases({ now: T0 + 101 });
    expect(expired).toHaveLength(1);
    expect(expired[0]?.state).toBe("queued");
    expect(expired[0]?.attempts).toBe(1);

    const second = queue.lease("w2", { now: T0 + 102 })!; // lease() also sweeps internally
    expect(second.item.id).toBe(first.item.id);
    expect(second.leaseId).not.toBe(first.leaseId);
    expect(() => queue.complete(first.leaseId, { now: T0 + 103 })).toThrowError(WorkQueueStaleLeaseError);
    queue.complete(second.leaseId, { now: T0 + 104 });
  });

  it("dead-letters after attempts exceed maxAttempts (fail path and expiry path)", () => {
    const queue = makeQueue({ leaseVisibilityMs: 100 });
    // `a` outranks `b` so its whole retry lineage is served first (fairness never reorders bands).
    queue.enqueue({ idempotencyKey: "a", kind: "job", payload: {}, maxAttempts: 1, priority: "high" }, { now: T0 });
    queue.enqueue({ idempotencyKey: "b", kind: "job", payload: {}, maxAttempts: 1, tenantId: "t2" }, { now: T0 });

    // a: two worker failures.
    const a1 = queue.lease("w", { now: T0 })!;
    expect(queue.fail(a1.leaseId, "boom", { now: T0 + 1 }).state).toBe("queued");
    const a2 = queue.lease("w", { now: T0 + 2 })!;
    expect(a2.item.idempotencyKey).toBe("a");
    expect(queue.fail(a2.leaseId, "boom again", { now: T0 + 3 }).state).toBe("dead");

    // b: two lease expiries.
    const b1 = queue.lease("w", { now: T0 + 4 })!;
    expect(b1.item.idempotencyKey).toBe("b");
    queue.expireLeases({ now: T0 + 200 });
    const b2 = queue.lease("w", { now: T0 + 201 })!;
    queue.expireLeases({ now: T0 + 400 });

    const dead = queue.listDead();
    expect(dead.map((item) => item.idempotencyKey).sort()).toEqual(["a", "b"]);
    expect(dead.every((item) => item.attempts === 2)).toBe(true);
    expect(queue.lease("w", { now: T0 + 500 })).toBeUndefined(); // dead work is never served
    expect(b2.item.id).toBe(b1.item.id);
  });

  it("lease expiry retries infrastructure work three times, then dead-letters it", () => {
    const queue = makeQueue({ leaseVisibilityMs: 100 });
    queue.enqueue({ idempotencyKey: "lost-worker", kind: "society-work", payload: {} });
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const lease = queue.lease(`worker-${attempt}`, { now: T0 + attempt * 200 })!;
      const expired = queue.expireLeases({ now: T0 + attempt * 200 + 101 });
      expect(expired[0]?.attempts).toBe(attempt);
      if (attempt < 4) expect(expired[0]?.state).toBe("queued");
      else expect(expired[0]?.state).toBe("dead");
      expect(lease.item.id).toBe(expired[0]?.id);
    }
    expect(queue.listDead()).toHaveLength(1);
    expect(queue.listDead()[0]?.attempts).toBe(4);
  });

  it("non-retryable fail lands in `failed` (not dead) and mutates nothing else", () => {
    const queue = makeQueue();
    queue.enqueue({ idempotencyKey: "k", kind: "job", payload: {} }, { now: T0 });
    const lease = queue.lease("w", { now: T0 })!;
    const failed = queue.fail(lease.leaseId, "bad input", { now: T0 + 1, retryable: false });
    expect(failed.state).toBe("failed");
    expect(failed.lastError).toBe("bad input");
    expect(queue.lease("w", { now: T0 + 2 })).toBeUndefined();
    expect(queue.getLiveByIdempotencyKey("k")).toBeUndefined(); // key released
  });

  it("defer returns a leased item to queued with notBefore without consuming attempts", () => {
    const queue = makeQueue();
    queue.enqueue({ idempotencyKey: "approval", kind: "job", payload: {}, maxAttempts: 1 }, { now: T0 });
    const lease = queue.lease("w", { now: T0 })!;
    const deferred = queue.defer(lease.leaseId, "waiting for approval", { now: T0 + 1, retryInMs: 500 });

    expect(deferred.state).toBe("queued");
    expect(deferred.attempts).toBe(0);
    expect(deferred.notBefore).toBe(T0 + 501);
    expect(deferred.lastError).toBe("waiting for approval");
    expect(() => queue.complete(lease.leaseId, { now: T0 + 2 })).toThrowError(WorkQueueStaleLeaseError);
    expect(queue.lease("w", { now: T0 + 200 })).toBeUndefined();

    const again = queue.lease("w", { now: T0 + 501 })!;
    expect(again.item.idempotencyKey).toBe("approval");
    expect(again.item.attempts).toBe(0);
  });

  it("can scope lease picks by kind and tenant without touching foreign work", () => {
    const queue = makeQueue();
    queue.enqueue({ idempotencyKey: "foreign", kind: "society-work", payload: {}, tenantId: "soc-b", priority: "critical" }, { now: T0 });
    queue.enqueue({ idempotencyKey: "local", kind: "society-work", payload: {}, tenantId: "soc-a", priority: "low" }, { now: T0 + 1 });
    queue.enqueue({ idempotencyKey: "other-kind", kind: "email", payload: {}, tenantId: "soc-a", priority: "critical" }, { now: T0 + 2 });

    const local = queue.lease("worker-a", { now: T0 + 3, kind: "society-work", tenantId: "soc-a" })!;
    expect(local.item.idempotencyKey).toBe("local");
    expect(queue.getLiveByIdempotencyKey("foreign", "soc-b")?.state).toBe("queued");
    expect(queue.getLiveByIdempotencyKey("other-kind", "soc-a")?.state).toBe("queued");

    expect(queue.lease("worker-a", { now: T0 + 4, kind: "society-work", tenantId: "soc-a" })).toBeUndefined();
    expect(queue.lease("worker-b", { now: T0 + 5, kind: "society-work", tenantId: "soc-b" })?.item.idempotencyKey).toBe("foreign");
    expect(queue.lease("worker-c", { now: T0 + 6, kind: "email", tenantId: "soc-a" })?.item.idempotencyKey).toBe("other-kind");

    expect(() => queue.lease("worker-bad", { now: T0 + 7, kind: "" })).toThrowError(WorkQueueError);
  });
});

// --- scheduling (3C.4) --------------------------------------------------------

describe("work scheduler (3C.4)", () => {
  it("serves strictly by priority and respects notBefore", () => {
    const queue = makeQueue();
    queue.enqueue({ idempotencyKey: "low", kind: "job", payload: {}, priority: "low" }, { now: T0 });
    queue.enqueue({ idempotencyKey: "crit-later", kind: "job", payload: {}, priority: "critical", notBefore: T0 + 500 }, { now: T0 });
    queue.enqueue({ idempotencyKey: "high", kind: "job", payload: {}, priority: "high" }, { now: T0 });

    // The critical item is notBefore-gated, so high wins now.
    expect(queue.lease("w", { now: T0 + 1 })!.item.idempotencyKey).toBe("high");
    // Once its instant passes, critical outranks the waiting low item.
    expect(queue.lease("w", { now: T0 + 500 })!.item.idempotencyKey).toBe("crit-later");
    expect(queue.lease("w", { now: T0 + 501 })!.item.idempotencyKey).toBe("low");
  });

  it("interleaves service fairly across tenants within one priority band", () => {
    const queue = makeQueue();
    for (let n = 0; n < 2; n += 1) {
      queue.enqueue({ idempotencyKey: `a-${n}`, kind: "job", payload: {}, tenantId: "tenant-a" }, { now: T0 + n });
      queue.enqueue({ idempotencyKey: `b-${n}`, kind: "job", payload: {}, tenantId: "tenant-b" }, { now: T0 + n });
    }
    const served: string[] = [];
    for (let n = 0; n < 4; n += 1) {
      const lease = queue.lease("w", { now: T0 + 10 + n })!;
      served.push(lease.item.tenantId ?? "?");
      queue.complete(lease.leaseId, { now: T0 + 10 + n });
    }
    expect(served).toEqual(["tenant-a", "tenant-b", "tenant-a", "tenant-b"]);
  });

  it("ages a starving low item up to the top band (the anti-starvation law)", () => {
    const ageUpMs = 1_000;
    const queue = makeQueue({ ageUpMs });
    queue.enqueue({ idempotencyKey: "starved", kind: "job", payload: {}, priority: "low" }, { now: T0 });
    // A hot stream of fresh critical work would starve `low` forever under strict priority.
    queue.enqueue({ idempotencyKey: "hot-1", kind: "job", payload: {}, priority: "critical" }, { now: T0 });
    expect(queue.lease("w", { now: T0 + 1 })!.item.idempotencyKey).toBe("hot-1");

    // After 3 x ageUpMs the low item is effectively critical; FIFO (older enqueueAt) wins.
    queue.enqueue({ idempotencyKey: "hot-2", kind: "job", payload: {}, priority: "critical" }, { now: T0 + 3 * ageUpMs });
    expect(queue.lease("w", { now: T0 + 3 * ageUpMs + 1 })!.item.idempotencyKey).toBe("starved");
    expect(queue.lease("w", { now: T0 + 3 * ageUpMs + 2 })!.item.idempotencyKey).toBe("hot-2");
  });
});

// --- budget backoff (3C.5) -----------------------------------------------------

describe("budget-pressure backoff (3C.5)", () => {
  it("reschedules a throttled pick (durable event, notBefore = now + retryInMs) and serves the next candidate", () => {
    let throttleExpensive = true;
    const queue = makeQueue({
      pressureOf: (item) => (item.kind === "expensive" && throttleExpensive ? { throttled: true, retryInMs: 500 } : { throttled: false })
    });
    queue.enqueue({ idempotencyKey: "pricey", kind: "expensive", payload: {}, priority: "critical" }, { now: T0 });
    queue.enqueue({ idempotencyKey: "cheap", kind: "cheap", payload: {} }, { now: T0 });

    // The critical-but-throttled item is backed off, NOT dropped; the cheap one is served.
    const lease = queue.lease("w", { now: T0 })!;
    expect(lease.item.idempotencyKey).toBe("cheap");
    const pricey = queue.getLiveByIdempotencyKey("pricey")!;
    expect(pricey.state).toBe("queued");
    expect(pricey.notBefore).toBe(T0 + 500);
    expect(queue.listEvents().some((event) => event.type === "rescheduled" && event.reason === "budget_pressure")).toBe(true);

    // Before the backoff elapses the item is notBefore-gated: nothing to lease.
    queue.complete(lease.leaseId, { now: T0 + 1 });
    expect(queue.lease("w", { now: T0 + 200 })).toBeUndefined();
    // Pressure lifts: the item runs.
    throttleExpensive = false;
    expect(queue.lease("w", { now: T0 + 1_000 })!.item.idempotencyKey).toBe("pricey");
  });

  it("uses defaultThrottleRetryMs when the port gives no retryInMs", () => {
    const queue = makeQueue({ defaultThrottleRetryMs: 250, pressureOf: () => ({ throttled: true }) });
    queue.enqueue({ idempotencyKey: "k", kind: "job", payload: {} }, { now: T0 });
    expect(queue.lease("w", { now: T0 })).toBeUndefined();
    expect(queue.getLiveByIdempotencyKey("k")?.notBefore).toBe(T0 + 250);
  });
});

// --- durability (Article XI) ----------------------------------------------------

describe("work queue durability (Article XI)", () => {
  it("rehydrates by replay: a restart reproduces exact states, fairness, and live leases", () => {
    const filePath = queueFile();
    const first = makeQueue({ filePath, leaseVisibilityMs: 60_000 });
    first.enqueue({ idempotencyKey: "a-1", kind: "job", payload: { n: 1 }, tenantId: "tenant-a" }, { now: T0 });
    first.enqueue({ idempotencyKey: "b-1", kind: "job", payload: { n: 2 }, tenantId: "tenant-b" }, { now: T0 + 1 });
    first.enqueue({ idempotencyKey: "b-2", kind: "job", payload: { n: 3 }, tenantId: "tenant-b" }, { now: T0 + 2 });
    const done = first.lease("w1", { now: T0 + 10 })!; // tenant-a (least served)
    first.complete(done.leaseId, { now: T0 + 11 });
    const held = first.lease("w1", { now: T0 + 12 })!; // tenant-b; lease survives the "crash"
    const failedOnce = first.enqueue({ idempotencyKey: "flaky", kind: "job", payload: {}, tenantId: "tenant-a" }, { now: T0 + 13 });
    const flakyLease = first.lease("w1", { now: T0 + 14 })!;
    first.fail(flakyLease.leaseId, "transient", { now: T0 + 15, retryInMs: 5 });

    // RESTART: a fresh queue on the same path, nothing carried over in memory.
    const second = createWorkQueue({ filePath, ...mints("r-"), now: () => 0, leaseVisibilityMs: 60_000 });
    expect(second.list()).toEqual(first.list()); // exact state reproduction
    expect(second.listEvents()).toEqual(first.listEvents());
    expect(second.get(failedOnce.item.id)?.attempts).toBe(1);
    expect(second.get(failedOnce.item.id)?.lastError).toBe("transient");

    // The pre-crash lease is still current and settleable after the restart.
    const settled = second.complete(held.leaseId, { now: T0 + 20 });
    expect(settled.state).toBe("done");
    // Fairness ledger was rebuilt: tenant-a served 2x, tenant-b 1x -> tenant-b's item wins.
    expect(second.lease("w2", { now: T0 + 21 })!.item.tenantId).toBe("tenant-b");
  });

  it("never fabricates completion across a hard kill: a truncated completed event leaves the item leased", () => {
    const filePath = queueFile();
    const first = makeQueue({ filePath, leaseVisibilityMs: 100 });
    first.enqueue({ idempotencyKey: "k", kind: "job", payload: {} }, { now: T0 });
    const lease = first.lease("w1", { now: T0 })!;
    first.complete(lease.leaseId, { now: T0 + 1 });
    expect(first.get(lease.item.id)?.state).toBe("done");

    // HARD KILL mid-append: chop the final (completed) line in half on disk.
    const lines = readFileSync(filePath, "utf8").split("\n").filter((line) => line.length > 0);
    const lastLine = lines[lines.length - 1]!;
    expect(lastLine).toContain('"completed"');
    truncateSync(filePath, statSync(filePath).size - Math.ceil(lastLine.length / 2));

    const rebooted = createWorkQueue({ filePath, ...mints("r-"), now: () => 0, leaseVisibilityMs: 100 });
    const item = rebooted.get(lease.item.id)!;
    expect(item.state).toBe("leased"); // NOT done: the completion was never durably recorded
    // The torn effect is recovered the safe way: the lease expires and the work runs again.
    const requeued = rebooted.expireLeases({ now: T0 + 200 });
    expect(requeued[0]?.state).toBe("queued");
    expect(requeued[0]?.attempts).toBe(1);
    expect(rebooted.lease("w2", { now: T0 + 201 })!.item.id).toBe(item.id);
  });

  it("truncating anywhere mid-sequence reboots into exactly the durable prefix", () => {
    const filePath = queueFile();
    const first = makeQueue({ filePath });
    first.enqueue({ idempotencyKey: "k1", kind: "job", payload: {} }, { now: T0 });
    const lease = first.lease("w1", { now: T0 + 1 })!;
    first.fail(lease.leaseId, "boom", { now: T0 + 2 });
    // Kill mid-way through the SECOND event (the lease grant).
    const raw = readFileSync(filePath, "utf8");
    const lines = raw.split("\n").filter((line) => line.length > 0);
    writeFileSync(filePath, `${lines[0]}\n${lines[1]!.slice(0, 20)}`);

    const rebooted = createWorkQueue({ filePath, ...mints("r-"), now: () => 0 });
    const item = rebooted.getLiveByIdempotencyKey("k1")!;
    expect(item.state).toBe("queued"); // the enqueue survived; the torn lease grant did not
    expect(item.attempts).toBe(0);
    expect(rebooted.listEvents()).toHaveLength(1);
    // And the queue keeps working: seq continues from the durable prefix.
    expect(rebooted.lease("w2", { now: T0 + 10 })!.item.id).toBe(item.id);
  });

  it("refuses to boot on a parseable-but-foreign event log (fail-closed)", () => {
    const filePath = queueFile();
    const first = makeQueue({ filePath });
    first.enqueue({ idempotencyKey: "k", kind: "job", payload: {} }, { now: T0 });
    writeFileSync(filePath, `${readFileSync(filePath, "utf8")}${JSON.stringify({ protocol: "someone-elses/v9" })}\n`);
    expect(() => createWorkQueue({ filePath })).toThrowError(WorkQueueError);
    const err = capture(() => createWorkQueue({ filePath }));
    expect((err as WorkQueueError).code).toBe("corrupt_event_log");
  });

  it("rehydrates from a SQLite event store without creating a JSONL queue log", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-work-queue-sqlite-"));
    const databasePath = join(dir, "queue", "work.sqlite");
    const jsonlPath = join(dir, "queue", "work.jsonl");

    const first = createWorkQueue({
      eventStore: createWorkQueueSqliteEventStore({ databasePath }),
      ...mints(),
      now: () => 0,
      leaseVisibilityMs: 60_000
    });
    first.enqueue({ idempotencyKey: "a", kind: "society-work", tenantId: "soc-a", payload: { workItemId: "a" } }, { now: T0 });
    first.enqueue({ idempotencyKey: "b", kind: "society-work", tenantId: "soc-b", payload: { workItemId: "b" } }, { now: T0 + 1 });
    const done = first.lease("worker-a", { now: T0 + 2 })!;
    first.complete(done.leaseId, { now: T0 + 3 });
    const held = first.lease("worker-b", { now: T0 + 4 })!;
    const beforeRestart = first.list();
    first.close?.();

    expect(existsSync(databasePath)).toBe(true);
    expect(existsSync(jsonlPath)).toBe(false);
    expect(sqliteCount(databasePath, "omega_work_queue_events")).toBe(5);

    const second = createWorkQueue({
      eventStore: createWorkQueueSqliteEventStore({ databasePath }),
      ...mints("r-"),
      now: () => 0,
      leaseVisibilityMs: 60_000
    });
    expect(second.list()).toEqual(beforeRestart);
    expect(second.get(held.item.id)?.state).toBe("leased");
    second.complete(held.leaseId, { now: T0 + 5 });
    second.close?.();

    const third = createWorkQueue({
      eventStore: createWorkQueueSqliteEventStore({ databasePath }),
      ...mints("rr-"),
      now: () => 0,
      leaseVisibilityMs: 60_000
    });
    expect(third.get(held.item.id)?.state).toBe("done");
    expect(third.listEvents()).toHaveLength(6);
    expect(existsSync(jsonlPath)).toBe(false);
    third.close?.();
  });

  it("rehydrates from a Postgres event store without creating a JSONL queue log", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-work-queue-postgres-"));
    const jsonlPath = join(dir, "queue", "work.jsonl");
    const client = new MemoryWorkQueuePostgresClient();
    const firstStore = createWorkQueuePostgresEventStore({ client, schema: "omega", table: "work_queue_events" });
    const first = createWorkQueue({
      eventStore: firstStore,
      ...mints(),
      now: () => 0,
      leaseVisibilityMs: 60_000
    });
    first.enqueue({ idempotencyKey: "pg-a", kind: "society-work", tenantId: "soc-a", payload: { workItemId: "pg-a" } }, { now: T0 });
    first.enqueue({ idempotencyKey: "pg-b", kind: "society-work", tenantId: "soc-b", payload: { workItemId: "pg-b" } }, { now: T0 + 1 });
    const done = first.lease("worker-a", { now: T0 + 2 })!;
    first.complete(done.leaseId, { now: T0 + 3 });
    const held = first.lease("worker-b", { now: T0 + 4 })!;
    const beforeRestart = first.list();
    first.close?.();

    expect(existsSync(jsonlPath)).toBe(false);
    expect(client.rows).toHaveLength(5);

    const second = createWorkQueue({
      eventStore: createWorkQueuePostgresEventStore({ client, schema: "omega", table: "work_queue_events" }),
      ...mints("r-"),
      now: () => 0,
      leaseVisibilityMs: 60_000
    });
    expect(second.list()).toEqual(beforeRestart);
    expect(second.get(held.item.id)?.state).toBe("leased");
    expect(second.enqueue({ idempotencyKey: "pg-a", kind: "society-work", tenantId: "soc-a", payload: {} }, { now: T0 + 5 }).deduped).toBe(true);
    second.complete(held.leaseId, { now: T0 + 6 });
    second.close?.();

    const third = createWorkQueue({
      eventStore: createWorkQueuePostgresEventStore({ client, schema: "omega", table: "work_queue_events" }),
      ...mints("rr-"),
      now: () => 0,
      leaseVisibilityMs: 60_000
    });
    expect(third.get(held.item.id)?.state).toBe("done");
    expect(third.listEvents()).toHaveLength(6);
    expect(existsSync(jsonlPath)).toBe(false);
    third.close?.();
  });

  it("rejects malformed enqueue input before any state changes (fail-closed)", () => {
    const queue = makeQueue();
    expect(() => queue.enqueue({ idempotencyKey: "", kind: "job", payload: {} })).toThrowError(WorkQueueError);
    expect(() => queue.enqueue({ idempotencyKey: "k", kind: "job", payload: {}, maxAttempts: 0 })).toThrowError(WorkQueueError);
    expect(() => queue.enqueue({ idempotencyKey: "k", kind: "job", payload: [] as unknown as Record<string, never> })).toThrowError(WorkQueueError);
    expect(queue.size()).toBe(0);
    expect(queue.listEvents()).toHaveLength(0);
  });
});

// --- helpers -----------------------------------------------------------------

function capture(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
}

// Type-only sanity: list results are readonly views of plain JSON items.
const _typeCheck = (items: readonly WorkQueueItem[]): number => items.length;
void _typeCheck;
