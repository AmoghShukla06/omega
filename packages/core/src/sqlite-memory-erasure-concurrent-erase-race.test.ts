import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  verifiablyDeleteMemory,
  type MemoryDeletionReceipt,
  type MemoryStore,
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// (RED) on SqliteMemoryStore: concurrent verifiablyDeleteMemory calls for one id on one store object each return a receipt that verifies
// its own finished erase. Each case runs 200 repeats of Promise.all over 2 or 3 erases of one id, counts the receipts that do not verify, and checks
// the record is not listed and its canary is absent from the op log. The slow case makes every delete of the store object a slow write (the k-th
// delete in flight waits SLOW_STEP_MS * k before it runs) and has the store report a physical erasure residual while any delete is in flight, so
// overlapping erases of one id give a receipt that does not verify, and erases that run one after another do not. The memory-package cases are in
// packages/memory/src/memory-erasure-concurrent-erase-race.test.ts.
// Evidence class: deterministic fixtures through the public entry point verifiablyDeleteMemory (no model, no network).
// Synthetic fixtures; canaries ERASURE_CANARY_1044_<n>.

const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const T = 180_000;
const REPEATS = 200;
const SLOW_STEP_MS = 40;
const dirs: string[] = [];
const stores: SqliteMemoryStore[] = [];
afterAll(async () => {
  for (const store of stores) {
    try {
      store.close();
    } catch {
      /* closed */
    }
  }
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function openStore(): Promise<SqliteMemoryStore> {
  const dir = await mkdtemp(join(tmpdir(), "omega-ref1044-race-sqlite-"));
  dirs.push(dir);
  const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
  stores.push(store);
  return store;
}

/** Makes every delete of `store` a slow write, and has the store report a physical erasure residual while any delete is in flight. */
function slowWrites(store: SqliteMemoryStore): SqliteMemoryStore {
  let inFlight = 0;
  const del = store.delete.bind(store),
    residual = store.physicalErasureResidual.bind(store);
  Object.defineProperty(store, "delete", {
    configurable: true,
    writable: true,
    value: async (...args: Parameters<SqliteMemoryStore["delete"]>): Promise<boolean> => {
      const position = inFlight;
      inFlight += 1;
      try {
        await new Promise((resolve) => setTimeout(resolve, 2 + SLOW_STEP_MS * position));
        return await del(...args);
      } finally {
        inFlight -= 1;
      }
    },
  });
  Object.defineProperty(store, "physicalErasureResidual", {
    configurable: true,
    writable: true,
    value: (): boolean => residual() || inFlight > 0,
  });
  return store;
}

interface RaceTally {
  receipts: number;
  unverified: number;
  details: string[];
}

const why = (receipt: MemoryDeletionReceipt, at: number): string =>
  `#${at} verified=${String(receipt.verified)} physicalResidual=${String(receipt.physicalResidual)} reasons=${JSON.stringify(receipt.physicalResidualReasons ?? [])} audit=${String(receipt.auditContentResidual)}`;

async function race(
  store: SqliteMemoryStore,
  label: string,
  start: number,
  width: number,
): Promise<RaceTally> {
  const tally: RaceTally = { receipts: 0, unverified: 0, details: [] };
  for (let i = 0; i < REPEATS; i += 1) {
    const canary = `ERASURE_CANARY_1044_${start + i}`;
    const record = await store.put({
      scope: "workspace",
      workspaceId: "ws-1044",
      content: `Ana waters the ferns ${canary}`,
      importance: 0.5,
      tags: [],
      metadata: { omegaRetentionClass: "operational" },
    } as Parameters<MemoryStore["put"]>[0]);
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

describe("concurrent erases of one id on one SqliteMemoryStore each verify their own finished erase", () => {
  it(
    `SqliteMemoryStore: ${REPEATS} repeats of 3 concurrent erases of one id`,
    async () => {
      const tally = await race(await openStore(), "sqlite x3", 5001, 3);
      expect(tally.details.length, report("sqlite x3", tally)).toBe(0);
    },
    T,
  );

  it(
    `slow-write SqliteMemoryStore: ${REPEATS} repeats of 2 concurrent erases of one id`,
    async () => {
      const tally = await race(slowWrites(await openStore()), "slow sqlite x2", 6001, 2);
      expect(tally.details.length, report("slow sqlite x2", tally)).toBe(0);
    },
    T,
  );

  it(
    "slow-write SqliteMemoryStore: a single erase with no other erase in flight verifies (the wrapper alone does not fail a receipt)",
    async () => {
      const store = slowWrites(await openStore());
      const record = await store.put({
        scope: "workspace",
        workspaceId: "ws-1044",
        content: "Ana waters the ferns ERASURE_CANARY_1044_9002",
        importance: 0.5,
        tags: [],
        metadata: { omegaRetentionClass: "operational" },
      } as Parameters<MemoryStore["put"]>[0]);
      const receipt = await verifiablyDeleteMemory(store, record.id, FAST);
      expect(receipt.physicalResidual).toBe(false);
      expect(receipt.verified).toBe(true);
    },
    T,
  );
});
