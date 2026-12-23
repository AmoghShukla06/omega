import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createWorkQueue,
  createWorkQueueSqliteEventStore,
  type WorkQueueEventStore
} from "./harness-os-process-queue.js";

const log = vi.hoisted(() => ({ afterRead: undefined as (() => void) | undefined }));
vi.mock("./harness-os/runtime/persistence.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./harness-os/runtime/persistence.js")>();
  return {
    ...actual,
    readJsonlSync: (filePath: string) => {
      const loaded = actual.readJsonlSync(filePath);
      const afterRead = log.afterRead;
      log.afterRead = undefined;
      afterRead?.();
      return loaded;
    }
  };
});

// Independent queue views share the shipped SQLite adapter without a database server or disk fixture.
function sharedStore(readMode: "incremental" | "load-only"): WorkQueueEventStore {
  const sqlite = createWorkQueueSqliteEventStore({ databasePath: ":memory:" });
  if (readMode === "incremental") return sqlite;
  return {
    load: () => sqlite.load(),
    append: (event) => sqlite.append(event),
    close: () => sqlite.close?.()
  };
}

const job = { idempotencyKey: "shared-key", tenantId: "tenant-a", kind: "job", payload: {}, maxAttempts: 1 };

describe.each(["incremental", "load-only"] as const)("shared-store enqueue dedupe (%s)", (readMode) => {
  it.each(["failed", "dead"] as const)("starts a new lineage after another queue releases a %s item's key", (terminalState) => {
    const eventStore = sharedStore(readMode);
    try {
      const producer = createWorkQueue({ eventStore });
      const worker = createWorkQueue({ eventStore });
      const original = producer.enqueue(job, { now: 1 }).item;
      const leased = worker.lease("worker", { now: 2 })!;
      expect(leased.item.id).toBe(original.id);
      let settled = worker.fail(leased.leaseId, "rejected", { now: 3, retryable: terminalState === "dead" });
      if (terminalState === "dead") {
        const retried = worker.lease("worker", { now: 4 })!;
        settled = worker.fail(retried.leaseId, "retries exhausted", { now: 5 });
      }
      expect(settled.state).toBe(terminalState);
      expect(worker.getLiveByIdempotencyKey(job.idempotencyKey, job.tenantId)).toBeUndefined();
      // Plain reads are intentionally local; do not refresh the producer before the regression assertion.
      expect(producer.get(original.id)?.state).toBe("queued");

      const replacement = producer.enqueue(job, { now: 6 });
      expect(replacement.deduped).toBe(false);
      expect(replacement.item.id).not.toBe(original.id);
      expect(replacement.item).toMatchObject({ state: "queued", attempts: 0 });

      const replayed = createWorkQueue({ eventStore });
      expect(replayed.get(original.id)).toMatchObject({ state: terminalState, attempts: terminalState === "dead" ? 2 : 1 });
      expect(replayed.get(replacement.item.id)).toEqual(replacement.item);
      expect(replayed.getLiveByIdempotencyKey(job.idempotencyKey, job.tenantId)?.id).toBe(replacement.item.id);
      const events = replayed.listEvents();
      expect(events.filter((event) => event.type === "enqueued")).toHaveLength(2);
      expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index));
      expect(worker.lease("worker", { now: 7 })?.item.id).toBe(replacement.item.id);
    } finally {
      eventStore.close?.();
    }
  });

  it.each(["queued", "leased", "done"] as const)("still dedupes a %s holder without appending an event", (state) => {
    const eventStore = sharedStore(readMode);
    try {
      const producer = createWorkQueue({ eventStore });
      const worker = createWorkQueue({ eventStore });
      const original = producer.enqueue(job, { now: 1 }).item;
      if (state !== "queued") {
        const leased = worker.lease("worker", { now: 2 })!;
        if (state === "done") worker.complete(leased.leaseId, { now: 3 });
      }
      const before = eventStore.load().length;
      const duplicate = producer.enqueue(job, { now: 4 });
      expect(duplicate.deduped).toBe(true);
      expect(duplicate.item.id).toBe(original.id);
      expect(eventStore.load()).toHaveLength(before);
      expect(createWorkQueue({ eventStore }).size()).toBe(1);
    } finally {
      eventStore.close?.();
    }
  });
});

describe("a queue file opened while another process writes it", () => {
  it.each([0, 1])("dedupes a key appended between the open's read and its end (%i events before it)", (before) => {
    const directory = mkdtempSync(path.join(tmpdir(), "omega-queue-open-"));
    try {
      const filePath = path.join(directory, "queue.jsonl");
      const writer = createWorkQueue({ filePath });
      if (before > 0) writer.enqueue({ ...job, idempotencyKey: "earlier" });
      log.afterRead = () => void writer.enqueue(job);
      const opened = createWorkQueue({ filePath });
      expect(opened.enqueue(job)).toMatchObject({ deduped: true });
      expect(createWorkQueue({ filePath }).list()).toHaveLength(before + 1);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
