import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  createWorkQueue,
  createWorkQueuePostgresEventStore,
  createWorkQueueSqliteEventStore,
  type WorkQueueEvent,
  type WorkQueueEventStore,
  type WorkQueuePostgresQueryClient,
} from "./harness-os/process-queue/index.js";

class BatchRecordingStore implements WorkQueueEventStore {
  readonly events: WorkQueueEvent[] = [];
  readonly batches: readonly WorkQueueEvent[][] = [];

  load(): readonly WorkQueueEvent[] {
    return this.events;
  }

  append(event: WorkQueueEvent): void {
    this.events.push(event);
  }

  appendBatch(events: readonly WorkQueueEvent[]): void {
    (this.batches as WorkQueueEvent[][]).push([...events]);
    this.events.push(...events);
  }
}

class MemoryPostgresClient implements WorkQueuePostgresQueryClient {
  readonly rows: Array<{ stream: string; seq: number; payload: string }> = [];

  query(sql: string, params: readonly unknown[] = []): readonly Record<string, unknown>[] {
    if (/CREATE\s+(SCHEMA|TABLE|INDEX)|ALTER\s+TABLE/i.test(sql)) return [];
    if (/SELECT\s+payload_json::text/i.test(sql)) {
      const stream = String(params[0] ?? "default");
      const after = params.length > 1 ? Number(params[1]) : -1;
      return this.rows
        .filter((row) => row.stream === stream && row.seq > after)
        .sort((a, b) => a.seq - b.seq)
        .map((row) => ({ payload_json: row.payload }));
    }
    if (/INSERT\s+INTO/i.test(sql)) {
      for (let offset = 0; offset < params.length; offset += 16) {
        const seq = Number(params[offset]);
        if (!Number.isFinite(seq)) break;
        this.rows.push({
          stream: String(params[offset + 15]),
          seq,
          payload: String(params[offset + 14]),
        });
      }
      return [];
    }
    if (/DELETE\s+FROM/i.test(sql)) {
      const stream = String(params[0]);
      for (let index = this.rows.length - 1; index >= 0; index -= 1) {
        if (this.rows[index]?.stream === stream) this.rows.splice(index, 1);
      }
      return [];
    }
    throw new Error(`unexpected SQL: ${sql}`);
  }
}

describe("work queue checkpoint and shard persistence", () => {
  it("restarts from a checkpoint plus tail, not the settled prefix", () => {
    const root = mkdtempSync(join(tmpdir(), "omega-work-queue-checkpoint-"));
    const filePath = join(root, "events.jsonl");
    const queue = createWorkQueue({ filePath, now: () => 0, shardEpoch: "epoch-a" });
    queue.enqueue({ idempotencyKey: "settled", kind: "job", payload: {} }, { now: 10 });
    const settledLease = queue.lease("worker", { now: 11 })!;
    queue.complete(settledLease.leaseId, { now: 12 });
    queue.enqueue({ idempotencyKey: "live", kind: "job", payload: {} }, { now: 13 });

    const checkpoint = queue.checkpoint({ now: 100 });
    expect(checkpoint.type).toBe("checkpoint");
    expect(checkpoint.items.map((item) => item.idempotencyKey)).toEqual(["live"]);
    queue.enqueue({ idempotencyKey: "tail", kind: "job", payload: {} }, { now: 101 });

    const lines = readFileSync(filePath, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as WorkQueueEvent);
    expect(lines.map((event) => event.type)).toEqual(["checkpoint", "enqueued"]);

    const restarted = createWorkQueue({ filePath, now: () => 0, shardEpoch: "epoch-b" });
    expect(restarted.list().map((item) => item.idempotencyKey)).toEqual(["live", "tail"]);
    expect(restarted.listEvents().map((event) => event.type)).toEqual(["checkpoint", "enqueued"]);
  });

  it("gives a takeover a fresh grace window for a lease past its old deadline", () => {
    const root = mkdtempSync(join(tmpdir(), "omega-work-queue-takeover-"));
    const filePath = join(root, "events.jsonl");
    const first = createWorkQueue({
      filePath,
      now: () => 0,
      leaseVisibilityMs: 10,
      shardEpoch: "epoch-a",
    });
    first.enqueue({ idempotencyKey: "held", kind: "job", payload: {} }, { now: 0 });
    const lease = first.lease("worker", { now: 1 })!;

    const takeover = createWorkQueue({
      filePath,
      now: () => 20,
      leaseVisibilityMs: 10,
      shardEpoch: "epoch-b",
      takeoverGrace: true,
    });
    expect(takeover.get(lease.item.id)?.leaseExpiresAt).toBe(30);
    expect(takeover.complete(lease.leaseId, { now: 21 }).state).toBe("done");
  });

  it("uses one transactional batch for simultaneous expiry and preserves stale versus unknown leases", () => {
    const store = new BatchRecordingStore();
    const queue = createWorkQueue({
      eventStore: store,
      now: () => 0,
      leaseVisibilityMs: 10,
      groupCommitSize: 10,
      shardEpoch: "epoch-a",
      mintLeaseId: (() => {
        let next = 0;
        return () => `token-${++next}`;
      })(),
    });
    queue.enqueue({ idempotencyKey: "a", kind: "job", payload: {} }, { now: 0 });
    queue.enqueue({ idempotencyKey: "b", kind: "job", payload: {} }, { now: 1 });
    const first = queue.lease("worker", { now: 2 })!;
    const second = queue.lease("worker", { now: 3 })!;
    queue.expireLeases({ now: 20 });

    expect(
      store.batches.some(
        (batch) => batch.length === 2 && batch.every((event) => event.type === "expired"),
      ),
    ).toBe(true);
    expect(() => queue.complete(first.leaseId, { now: 20 })).toThrowError(/stale/);
    expect(() => queue.complete("not-a-lease", { now: 20 })).toThrowError(/never issued/);
    expect(second.leaseId).not.toBe(first.leaseId);
  });

  it("isolates SQLite and Postgres streams in shared event tables", () => {
    const root = mkdtempSync(join(tmpdir(), "omega-work-queue-streams-"));
    const sqlitePath = join(root, "queue.sqlite");
    const sqliteA = createWorkQueue({
      streamId: "a",
      eventStore: createWorkQueueSqliteEventStore({ databasePath: sqlitePath, streamId: "a" }),
      now: () => 0,
    });
    const sqliteB = createWorkQueue({
      streamId: "b",
      eventStore: createWorkQueueSqliteEventStore({ databasePath: sqlitePath, streamId: "b" }),
      now: () => 0,
    });
    sqliteA.enqueue({ idempotencyKey: "a", kind: "job", payload: {} });
    sqliteB.enqueue({ idempotencyKey: "b", kind: "job", payload: {} });
    expect(sqliteA.list().map((item) => item.idempotencyKey)).toEqual(["a"]);
    expect(sqliteB.list().map((item) => item.idempotencyKey)).toEqual(["b"]);
    sqliteA.close?.();
    sqliteB.close?.();

    const client = new MemoryPostgresClient();
    const pgAStore = createWorkQueuePostgresEventStore({ client, streamId: "a" });
    const pgBStore = createWorkQueuePostgresEventStore({ client, streamId: "b" });
    const pgA = createWorkQueue({ streamId: "a", eventStore: pgAStore, now: () => 0 });
    const pgB = createWorkQueue({ streamId: "b", eventStore: pgBStore, now: () => 0 });
    pgA.enqueue({ idempotencyKey: "a", kind: "job", payload: {} });
    pgB.enqueue({ idempotencyKey: "b", kind: "job", payload: {} });
    expect(pgA.list().map((item) => item.idempotencyKey)).toEqual(["a"]);
    expect(pgB.list().map((item) => item.idempotencyKey)).toEqual(["b"]);
  });
});
