/**
 * (RED): concurrent verifiablyDeleteMemory calls for one id on one store object each return a receipt that verifies its own finished erase.
 * Each case runs 200 repeats of Promise.all over 2 or 3 erases of one id and counts the receipts that do not verify, then checks the record is not
 * listed and its canary is absent from the op log. The plain cases use InMemoryMemoryStore and FileMemoryStore as they ship (on the file store the
 * race shows on a small share of pairs). The slow cases wrap each store so that every delete is a slow write: the k-th delete in flight waits
 * SLOW_STEP_MS * k before it runs, and the store reports a physical erasure residual while any delete is in flight. When two erases of one id
 * overlap, the first to finish verifies while the other's delete is in flight, so its receipt does not verify; when they run one after another,
 * no delete is in flight at a verify and every receipt verifies.
 * Evidence class: deterministic fixtures through the public entry point verifiablyDeleteMemory (no model, no network).
 * Synthetic fixtures; canaries ERASURE_CANARY_1044_<n>.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory, type MemoryDeletionReceipt } from "./memory-deletion.js";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const tmp = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-ref1044-race-"));
  dirs.push(dir);
  return dir;
};
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const T = 360_000;
const REPEATS = 200;
const SLOW_STEP_MS = 40;
const fileOptions = { embedder: null, encryption: false } as unknown as ConstructorParameters<
  typeof FileMemoryStore
>[1];

type AnyStore = InMemoryMemoryStore | FileMemoryStore;
type DeleteOptions = Parameters<InMemoryMemoryStore["delete"]>[1];
const putCanary = (store: AnyStore, canary: string) =>
  store.put({
    scope: "workspace",
    workspaceId: "w",
    kind: "semantic",
    content: `Ana waters the ferns ${canary}`,
    tags: [],
    importance: 0.5,
    metadata: { omegaRetentionClass: "operational" },
  } as Parameters<AnyStore["put"]>[0]);

/** Shared slow-write state: the number of deletes in flight on one store object. */
class SlowWrites {
  inFlight = 0;
  async run<T>(write: () => Promise<T>): Promise<T> {
    const position = this.inFlight;
    this.inFlight += 1;
    try {
      await new Promise((resolve) => setTimeout(resolve, 2 + SLOW_STEP_MS * position));
      return await write();
    } finally {
      this.inFlight -= 1;
    }
  }
}

class SlowInMemoryStore extends InMemoryMemoryStore {
  readonly slow = new SlowWrites();
  override async delete(id: string, opts?: DeleteOptions): Promise<boolean> {
    return this.slow.run(() => super.delete(id, opts));
  }
  physicalErasureResidual(): boolean {
    return this.slow.inFlight > 0;
  }
}

class SlowFileStore extends FileMemoryStore {
  readonly slow = new SlowWrites();
  override async delete(id: string, opts?: DeleteOptions): Promise<boolean> {
    return this.slow.run(() => super.delete(id, opts));
  }
  physicalErasureResidual(): boolean {
    return this.slow.inFlight > 0;
  }
}

interface RaceTally {
  receipts: number;
  unverified: number;
  details: string[];
}

const why = (receipt: MemoryDeletionReceipt, at: number): string =>
  `#${at} verified=${String(receipt.verified)} physicalResidual=${String(receipt.physicalResidual)} reasons=${JSON.stringify(receipt.physicalResidualReasons ?? [])} audit=${String(receipt.auditContentResidual)}`;

async function race(
  store: AnyStore,
  label: string,
  start: number,
  width: number,
): Promise<RaceTally> {
  const tally: RaceTally = { receipts: 0, unverified: 0, details: [] };
  for (let i = 0; i < REPEATS; i += 1) {
    const canary = `ERASURE_CANARY_1044_${start + i}`;
    const record = await putCanary(store, canary);
    const receipts = await Promise.all(
      Array.from({ length: width }, () => verifiablyDeleteMemory(store, record.id, FAST)),
    );
    const problems: string[] = [];
    receipts.forEach((receipt, at) => {
      tally.receipts += 1;
      if (receipt.verified !== true) {
        tally.unverified += 1;
        problems.push(why(receipt, at));
      }
    });
    if ((await store.list()).some((r) => r.id === record.id)) problems.push("record still listed");
    if (JSON.stringify(await store.listOperations()).includes(canary))
      problems.push("canary in op log");
    if (problems.length > 0)
      tally.details.push(`${label} repeat ${i} (${canary}): ${problems.join("; ")}`);
  }
  return tally;
}

const report = (label: string, tally: RaceTally): string =>
  `${label}: ${tally.unverified}/${tally.receipts} receipts do not verify their own finished erase; repeats with a problem ${tally.details.length}/${REPEATS}\n${tally.details.slice(0, 20).join("\n")}`;

describe("concurrent erases of one id on one store each verify their own finished erase", () => {
  it(
    `InMemoryMemoryStore: ${REPEATS} repeats of 3 concurrent erases of one id`,
    async () => {
      const tally = await race(new InMemoryMemoryStore(), "in-memory x3", 1, 3);
      expect(tally.details.length, report("in-memory x3", tally)).toBe(0);
    },
    T,
  );

  it(
    `FileMemoryStore: ${REPEATS} repeats of 2 concurrent erases of one id`,
    async () => {
      const tally = await race(
        new FileMemoryStore(path.join(tmp(), "memory.json"), fileOptions),
        "file x2",
        1001,
        2,
      );
      expect(tally.details.length, report("file x2", tally)).toBe(0);
    },
    T,
  );

  it(
    `FileMemoryStore: ${REPEATS} repeats of 3 concurrent erases of one id`,
    async () => {
      const tally = await race(
        new FileMemoryStore(path.join(tmp(), "memory.json"), fileOptions),
        "file x3",
        2001,
        3,
      );
      expect(tally.details.length, report("file x3", tally)).toBe(0);
    },
    T,
  );

  it(
    `slow-write InMemoryMemoryStore: ${REPEATS} repeats of 2 concurrent erases of one id`,
    async () => {
      const tally = await race(new SlowInMemoryStore(), "slow in-memory x2", 3001, 2);
      expect(tally.details.length, report("slow in-memory x2", tally)).toBe(0);
    },
    T,
  );

  it(
    `slow-write FileMemoryStore: ${REPEATS} repeats of 2 concurrent erases of one id`,
    async () => {
      const tally = await race(
        new SlowFileStore(path.join(tmp(), "memory.json"), fileOptions),
        "slow file x2",
        4001,
        2,
      );
      expect(tally.details.length, report("slow file x2", tally)).toBe(0);
    },
    T,
  );

  it(
    "slow-write InMemoryMemoryStore: a single erase with no other erase in flight verifies (the wrapper alone does not fail a receipt)",
    async () => {
      const store = new SlowInMemoryStore();
      const record = await putCanary(store, "ERASURE_CANARY_1044_9001");
      const receipt = await verifiablyDeleteMemory(store, record.id, FAST);
      expect(receipt.physicalResidual).toBe(false);
      expect(receipt.verified).toBe(true);
    },
    T,
  );
});

import { createRequire } from "node:module";
import { SqliteVectorMemoryStore } from "./backends/memory-sqlite-vector.js";
import type { MemoryStore } from "./stores/memory.js";

const hasNodeSqlite = (() => {
  try {
    const mod = createRequire(import.meta.url)("node:sqlite") as
      | { readonly DatabaseSync?: unknown }
      | undefined;
    return typeof mod?.DatabaseSync === "function";
  } catch {
    return false;
  }
})();

const sqliteOptions = { embedder: null, lexical: null } as const;

type SqliteRaceStore = SqliteVectorMemoryStore | SlowSqliteVectorStore;

const putCanarySqlite = (store: SqliteRaceStore, canary: string) =>
  store.put({
    scope: "workspace",
    workspaceId: "w",
    kind: "semantic",
    content: `Ana waters the ferns ${canary}`,
    tags: [],
    importance: 0.5,
    metadata: { omegaRetentionClass: "operational" },
  });

/**
 * Slow-write wrapper over `SqliteVectorMemoryStore` (whose constructor is private, so it wraps
 * an opened instance rather than subclassing), reusing `SlowWrites` and preserving `tenancy`,
 * `redactMemoryOperations`, and `physicalErasureResidual`.
 */
class SlowSqliteVectorStore implements MemoryStore {
  readonly slow = new SlowWrites();
  readonly tenancy: SqliteVectorMemoryStore["tenancy"];

  constructor(private readonly inner: SqliteVectorMemoryStore) {
    this.tenancy = inner.tenancy;
  }

  put(
    ...args: Parameters<SqliteVectorMemoryStore["put"]>
  ): ReturnType<SqliteVectorMemoryStore["put"]> {
    return this.inner.put(...args);
  }

  search(
    ...args: Parameters<SqliteVectorMemoryStore["search"]>
  ): ReturnType<SqliteVectorMemoryStore["search"]> {
    return this.inner.search(...args);
  }

  list(
    ...args: Parameters<SqliteVectorMemoryStore["list"]>
  ): ReturnType<SqliteVectorMemoryStore["list"]> {
    return this.inner.list(...args);
  }

  delete(...args: Parameters<SqliteVectorMemoryStore["delete"]>): Promise<boolean> {
    return this.slow.run(() => this.inner.delete(...args));
  }

  redactMemoryOperations(memoryId: string): Promise<number> {
    return this.inner.redactMemoryOperations(memoryId);
  }

  physicalErasureResidual(): boolean {
    return this.slow.inFlight > 0 || this.inner.physicalErasureResidual();
  }

  close(): Promise<void> {
    return this.inner.close();
  }
}

/**
 * Same concurrent-erase loop as `race`, without `store.listOperations()` because
 * `SqliteVectorMemoryStore` keeps no operation log (`capabilities.operationLog === false`).
 */
async function raceSqlite(
  store: SqliteRaceStore,
  label: string,
  start: number,
  width: number,
): Promise<RaceTally> {
  const tally: RaceTally = { receipts: 0, unverified: 0, details: [] };
  for (let i = 0; i < REPEATS; i += 1) {
    const canary = `ERASURE_CANARY_1044_${start + i}`;
    const record = await putCanarySqlite(store, canary);
    const receipts = await Promise.all(
      Array.from({ length: width }, () => verifiablyDeleteMemory(store, record.id, FAST)),
    );
    const problems: string[] = [];
    receipts.forEach((receipt, at) => {
      tally.receipts += 1;
      if (receipt.verified !== true) {
        tally.unverified += 1;
        problems.push(why(receipt, at));
      }
    });
    if ((await store.list()).some((r) => r.id === record.id)) problems.push("record still listed");
    if (problems.length > 0)
      tally.details.push(`${label} repeat ${i} (${canary}): ${problems.join("; ")}`);
  }
  return tally;
}

describe.skipIf(!hasNodeSqlite)("concurrent erases on the SQLite store", () => {
  it(
    `SqliteVectorMemoryStore: ${REPEATS} repeats of 2 concurrent erases of one id`,
    async () => {
      const store = await SqliteVectorMemoryStore.open(
        path.join(tmp(), "memory.db"),
        sqliteOptions,
      );
      try {
        const tally = await raceSqlite(store, "sqlite-vector x2", 5001, 2);
        expect(tally.details.length, report("sqlite-vector x2", tally)).toBe(0);
      } finally {
        await store.close();
      }
    },
    T,
  );

  it(
    `SqliteVectorMemoryStore: ${REPEATS} repeats of 3 concurrent erases of one id`,
    async () => {
      const store = await SqliteVectorMemoryStore.open(
        path.join(tmp(), "memory.db"),
        sqliteOptions,
      );
      try {
        const tally = await raceSqlite(store, "sqlite-vector x3", 6001, 3);
        expect(tally.details.length, report("sqlite-vector x3", tally)).toBe(0);
      } finally {
        await store.close();
      }
    },
    T,
  );

  it(
    `slow-write SqliteVectorMemoryStore: ${REPEATS} repeats of 2 concurrent erases of one id`,
    async () => {
      const store = new SlowSqliteVectorStore(
        await SqliteVectorMemoryStore.open(path.join(tmp(), "memory.db"), sqliteOptions),
      );
      try {
        const tally = await raceSqlite(store, "slow sqlite-vector x2", 7001, 2);
        expect(tally.details.length, report("slow sqlite-vector x2", tally)).toBe(0);
      } finally {
        await store.close();
      }
    },
    T,
  );

  it(
    "slow-write SqliteVectorMemoryStore: a single erase with no other erase in flight verifies (the wrapper alone does not fail a receipt)",
    async () => {
      const store = new SlowSqliteVectorStore(
        await SqliteVectorMemoryStore.open(path.join(tmp(), "memory.db"), sqliteOptions),
      );
      try {
        const record = await putCanarySqlite(store, "ERASURE_CANARY_1044_9002");
        const receipt = await verifiablyDeleteMemory(store, record.id, FAST);
        expect(receipt.physicalResidual).toBe(false);
        expect(receipt.verified).toBe(true);
      } finally {
        await store.close();
      }
    },
    T,
  );
});
