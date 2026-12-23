// Opening a queue while another process is using, or creating, the same log. Each interleaving is forced, not raced for.
import fs, {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWorkQueueSqliteEventStore } from "./harness-os/process-queue/index.js";
import { createWorkQueue } from "./harness-os/process-queue/queue.js";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");
const job = (key: string) => ({ idempotencyKey: key, kind: "job", payload: {} });
const eventsIn = (file: string) =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map(
      (line) => JSON.parse(line) as { seq: number; type: string; item: { idempotencyKey: string } },
    );

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-queue-open-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Run `open`, and run `other` once, right after `open` first looked for the log, opened it, or read its bytes. */
function openWhile<T>(
  file: string,
  after: "look" | "open" | "read",
  other: () => void,
  open: () => T,
): T {
  const real = { existsSync: fs.existsSync, openSync: fs.openSync, readFileSync: fs.readFileSync };
  let logFd: number | undefined;
  let ran = false;
  const once = () => {
    if (!ran) {
      ran = true;
      restore();
      other();
    }
  };
  const restore = () => {
    Object.assign(fs, real);
    syncBuiltinESMExports();
  };
  fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
    const fd = real.openSync(...args);
    if (args[0] === file) logFd = fd;
    if (after === "open" && args[0] === file) once();
    return fd;
  }) as typeof fs.openSync;
  fs.existsSync = (target) => {
    const found = real.existsSync(target);
    if (after === "look" && target === file) once();
    return found;
  };
  fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
    const bytes = real.readFileSync(...args);
    if (after === "read" && (args[0] === file || args[0] === logFd)) once();
    return bytes;
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
  try {
    return open();
  } finally {
    restore();
    expect(ran).toBe(true);
  }
}

describe("a queue opened on a log another process appends to", () => {
  it.each([
    ["just before its read of the log", "open"],
    ["between its read of the log and the end of its open", "read"],
  ] as const)("dedupes against a job added %s, and sees it once", (_when, after) => {
    const file = path.join(root, "work.jsonl");
    const a = createWorkQueue({ filePath: file });
    a.enqueue(job("first"));
    const b = openWhile(
      file,
      after,
      () => a.enqueue(job("same")),
      () => createWorkQueue({ filePath: file }),
    );
    expect(b.enqueue(job("same")).deduped).toBe(true);
    expect(b.list().map((item) => item.idempotencyKey)).toEqual(["first", "same"]);
    expect(b.enqueue(job("third")).deduped).toBe(false);
    expect(eventsIn(file).map((event) => [event.seq, event.item.idempotencyKey])).toEqual([
      [0, "first"],
      [1, "same"],
      [2, "third"],
    ]);
    expect(b.listEvents().map((event) => event.seq)).toEqual([0, 1, 2]);
  });

  it("does not lease a job another worker leased in that gap, and that worker can complete it", () => {
    const file = path.join(root, "work.jsonl");
    const a = createWorkQueue({ filePath: file });
    a.enqueue(job("once"));
    let leaseId = "";
    const b = openWhile(
      file,
      "read",
      () => {
        leaseId = a.lease("worker-a")!.leaseId;
      },
      () => createWorkQueue({ filePath: file }),
    );

    expect(b.lease("worker-b")).toBeUndefined();
    expect(a.complete(leaseId).state).toBe("done");
    expect(b.list().map((item) => item.state)).toEqual(["done"]);
    expect(eventsIn(file).map((event) => event.type)).toEqual(["enqueued", "leased", "completed"]);
  });

  it("dedupes against the first job of a log created while it opened", () => {
    const file = path.join(root, "work.jsonl");
    const a = createWorkQueue({ filePath: file });
    const b = openWhile(
      file,
      "look",
      () => a.enqueue(job("same")),
      () => createWorkQueue({ filePath: file }),
    );

    expect(b.enqueue(job("same")).deduped).toBe(true);
    expect(eventsIn(file)).toHaveLength(1);
  });

  it("reads a log that another file of the same size replaced while it opened", () => {
    const file = path.join(root, "work.jsonl");
    const next = path.join(root, "next.jsonl");
    createWorkQueue({ filePath: file }).enqueue(job("first"));
    const first = readFileSync(file, "utf8");
    writeFileSync(next, first);
    createWorkQueue({ filePath: next }).enqueue(job("same"));
    // Spaces after the first event: only the inode tells the two files apart.
    writeFileSync(file, `${first.trimEnd().padEnd(readFileSync(next).length - 1)}\n`);
    const b = openWhile(
      file,
      "read",
      () => renameSync(next, file),
      () => createWorkQueue({ filePath: file }),
    );

    expect(b.enqueue(job("same")).deduped).toBe(true);
  });

  it.each([
    ["just before its read of the log", "open"],
    ["between its read of the log and the end of its open", "read"],
  ] as const)("sees a half-written event that is completed %s once", (_when, after) => {
    const file = path.join(root, "work.jsonl");
    const a = createWorkQueue({ filePath: file });
    a.enqueue(job("first"));
    const start = readFileSync(file).length;
    a.enqueue(job("same"));
    const line = readFileSync(file).subarray(start);
    const half = Math.floor(line.length / 2);
    truncateSync(file, start + half);
    const b = openWhile(
      file,
      after,
      () => appendFileSync(file, line.subarray(half)),
      () => createWorkQueue({ filePath: file }),
    );
    expect(b.enqueue(job("same")).deduped).toBe(true);
    expect(b.enqueue(job("third")).deduped).toBe(false);
    expect(eventsIn(file).map((event) => event.item.idempotencyKey)).toEqual([
      "first",
      "same",
      "third",
    ]);
    expect(b.listEvents().map((event) => event.seq)).toEqual([0, 1, 2]);
  });

  it("applies a last line that was half written when it opened, once the line is whole", () => {
    const file = path.join(root, "work.jsonl");
    const a = createWorkQueue({ filePath: file });
    a.enqueue(job("first"));
    const whole = readFileSync(file);
    a.enqueue(job("same"));
    const line = readFileSync(file).subarray(whole.length);
    for (const cut of [1, Math.floor(line.length / 2), line.length - 1]) {
      writeFileSync(file, Buffer.concat([whole, line.subarray(0, cut)]));
      const b = createWorkQueue({ filePath: file });
      appendFileSync(file, line.subarray(cut));
      expect(b.enqueue(job("same")).deduped).toBe(true);
      expect(b.listEvents()).toHaveLength(2);
    }
  });

  it("keeps working when the half line a stopped process left ends in a digit", () => {
    const file = path.join(root, "work.jsonl");
    const a = createWorkQueue({ filePath: file });
    a.enqueue(job("first"));
    appendFileSync(file, '{"protocol":"omega-work-queue-event/v0","seq":1');
    const b = createWorkQueue({ filePath: file });
    a.enqueue(job("same"));

    expect(b.enqueue(job("same")).deduped).toBe(true);
    expect(b.list()).toHaveLength(2);
  });

  /** An open queue `b`, and `write` by another process whose last line then lost its final `bytes`. */
  function openBeforeCut(bytes: number, write: (a: ReturnType<typeof createWorkQueue>) => void) {
    const file = path.join(root, "work.jsonl");
    const a = createWorkQueue({ filePath: file });
    a.enqueue(job("first"));
    const b = createWorkQueue({ filePath: file });
    expect(b.list()).toHaveLength(1);
    write(a);
    truncateSync(file, readFileSync(file).length - bytes);
    return { file, b };
  }

  it("dedupes against a job whose writer stopped before the newline, after the queue was open", () => {
    const { file, b } = openBeforeCut(1, (a) => a.enqueue(job("same")));

    expect(b.enqueue(job("same")).deduped).toBe(true);
    expect(b.enqueue(job("next")).deduped).toBe(false);
    expect(eventsIn(file).map((event) => [event.seq, event.item.idempotencyKey])).toEqual([
      [0, "first"],
      [1, "same"],
      [2, "next"],
    ]);
    expect(createWorkQueue({ filePath: file }).listEvents()).toEqual(b.listEvents());
  });

  it("does not lease a job again when the lease on it is stored without its newline", () => {
    let leaseId = "";
    const { file, b } = openBeforeCut(1, (a) => {
      leaseId = a.lease("worker-a")!.leaseId;
    });

    expect(b.lease("worker-b")).toBeUndefined();
    expect(b.complete(leaseId).state).toBe("done");
    expect(eventsIn(file).map((event) => event.type)).toEqual(["enqueued", "leased", "completed"]);
  });

  it("applies every event of one read, also a last one without its newline", () => {
    const { file, b } = openBeforeCut(1, (a) => {
      a.enqueue(job("second"));
      a.enqueue(job("same"));
    });

    expect(b.enqueue(job("same")).deduped).toBe(true);
    expect(b.list().map((item) => item.idempotencyKey)).toEqual(["first", "second", "same"]);
    expect(eventsIn(file)).toHaveLength(3);
  });

  it("leaves out a last line that was cut inside the event, and goes on after it", () => {
    const { file, b } = openBeforeCut(2, (a) => a.enqueue(job("lost")));

    expect(b.list().map((item) => item.idempotencyKey)).toEqual(["first"]);
    expect(b.enqueue(job("next")).deduped).toBe(false);
    for (const queue of [b, createWorkQueue({ filePath: file })]) {
      expect(queue.list().map((item) => item.idempotencyKey)).toEqual(["first", "next"]);
    }
  });

  it("opens without the lock: a held lock does not delay it and it leaves none behind", () => {
    const file = path.join(root, "work.jsonl");
    createWorkQueue({ filePath: file }).enqueue(job("first"));
    const heldBy = JSON.stringify({ pid: process.pid });
    writeFileSync(`${file}.lock`, heldBy);
    expect(createWorkQueue({ filePath: file }).list()).toHaveLength(1);
    expect(readFileSync(`${file}.lock`, "utf8")).toBe(heldBy);
    rmSync(`${file}.lock`);
    createWorkQueue({ filePath: file });
    expect(existsSync(`${file}.lock`)).toBe(false);
  });
});

describe("a SQLite queue file opened by several processes at once", () => {
  /** Count the WAL switches the store tries, and run `onRefused` after each one SQLite refuses. */
  function watchWalSwitch<T>(
    onRefused: (refusals: number) => void,
    open: () => T,
  ): { readonly result: T | Error; readonly refusals: number } {
    const exec = DatabaseSync.prototype.exec;
    let refusals = 0;
    DatabaseSync.prototype.exec = function (this: InstanceType<typeof DatabaseSync>, sql: string) {
      try {
        return exec.call(this, sql);
      } catch (error) {
        if (sql.includes("journal_mode")) onRefused(++refusals);
        throw error;
      }
    };
    try {
      return { result: open(), refusals };
    } catch (error) {
      return { result: error as Error, refusals };
    } finally {
      DatabaseSync.prototype.exec = exec;
    }
  }
  /** Another connection in the middle of its own first write: SQLite refuses the WAL switch at once, whatever the timeout. */
  function holdFile(file: string) {
    const holder = new DatabaseSync(file);
    holder.exec("CREATE TABLE other (a); BEGIN IMMEDIATE;");
    return { release: () => holder.exec("COMMIT;"), close: () => holder.close() };
  }

  it("waits for the file, then opens it in WAL mode with its table", () => {
    const file = path.join(root, "work.sqlite");
    const other = holdFile(file);
    const { result, refusals } = watchWalSwitch(
      (count) => {
        if (count === 3) other.release();
      },
      () => createWorkQueueSqliteEventStore({ databasePath: file, timeoutMs: 60_000 }),
    );
    other.close();

    expect(result).not.toBeInstanceOf(Error);
    expect(refusals).toBe(3);
    const store = result as ReturnType<typeof createWorkQueueSqliteEventStore>;
    createWorkQueue({ eventStore: store }).enqueue(job("one"));
    store.close?.();
    const check = new DatabaseSync(file);
    expect(check.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(check.prepare("SELECT count(*) AS n FROM omega_work_queue_events").get()).toEqual({
      n: 1,
    });
    check.close();
  });

  it("gives up after timeoutMs with an error that says what happened, and a later open works", () => {
    const file = path.join(root, "work.sqlite");
    const other = holdFile(file);
    const { result } = watchWalSwitch(
      () => undefined,
      () => createWorkQueueSqliteEventStore({ databasePath: file, timeoutMs: 20 }),
    );
    expect(result).toMatchObject({
      name: "WorkQueueError",
      code: "lock_timeout",
      details: { databasePath: file, timeoutMs: 20 },
    });
    expect((result as Error).message).toMatch(/WAL mode within 20 ms.*database is locked/);

    other.release();
    other.close();
    createWorkQueueSqliteEventStore({ databasePath: file }).close?.();
  });

  it("does not retry or reword any other error", () => {
    const file = path.join(root, "work.sqlite");
    writeFileSync(
      file,
      "this is not a database, and it is long enough for SQLite to say so ".repeat(20),
    );
    const { result, refusals } = watchWalSwitch(
      () => undefined,
      () => createWorkQueueSqliteEventStore({ databasePath: file, timeoutMs: 60_000 }),
    );
    expect(refusals).toBe(1);
    expect(result).toMatchObject({ code: "ERR_SQLITE_ERROR", errcode: 26 });
  });
});
