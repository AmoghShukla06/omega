import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import * as memory from "./index.js";
import {
  verifiablyDeleteMemory,
  type MemoryDeletionReceipt,
  type VerifiableDeleteOptions,
} from "./memory-deletion.js";
import { FileMemoryStore, type MemoryStore } from "./stores/memory.js";

// set erase. Evidence class: deterministic fixtures through public entry points (FileMemoryStore with its default sealed
// file and data key, put, verifiablyDeleteMemory, verifiablyDeleteMemories). No model, no network. Synthetic text only.
//'s keyed copy rule reads verified:false for an erased record while another live record holds byte-identical text. A user's
// two identical records erased one by one keep that rule (the first reads false). Erased as one set, each receipt is checked
// again after the whole set is gone, so both read verified:true on the first call. A copy outside the set still counts.

const TEXT = "Dana ZZ1134_SET_ERASE_SYNTH note: the parcel locker code is synthetic";
const FAST: VerifiableDeleteOptions = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

type SetErase = (
  store: MemoryStore,
  ids: readonly string[],
  options?: VerifiableDeleteOptions,
) => Promise<readonly (MemoryDeletionReceipt & { readonly setErase?: true })[]>;
/** The set erase from the package index; undefined when the package does not export it. */
const setErase = (memory as unknown as { readonly verifiablyDeleteMemories?: SetErase })
  .verifiablyDeleteMemories;

async function sealedStore(): Promise<FileMemoryStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ref1134-set-erase-"));
  dirs.push(dir);
  return new FileMemoryStore(path.join(dir, "memory.json"));
}
async function write(store: FileMemoryStore, ownerId: string, sessionId: string): Promise<string> {
  const record = await store.put({
    scope: "session",
    ownerId,
    sessionId,
    content: TEXT,
    tags: [],
    importance: 0.5,
    metadata: {},
  });
  return record.id;
}
async function danaPair(): Promise<{
  readonly store: FileMemoryStore;
  readonly ids: readonly [string, string];
}> {
  const store = await sealedStore();
  const first = await write(store, "user-dana", "session-dana-1"),
    second = await write(store, "user-dana", "session-dana-2");
  expect(first, "fixture: two records").not.toBe(second);
  return { store, ids: [first, second] };
}

describe("set erase: copies inside one erase request", () => {
  it("set RED: a user's two identical records in two sessions, erased as one set, both read verified:true on the first call", {
    timeout: 60_000,
  }, async () => {
    expect(typeof setErase, "the package exports verifiablyDeleteMemories").toBe("function");
    const { store, ids } = await danaPair();
    const receipts = await setErase!(store, ids, FAST);
    expect(
      receipts.map((receipt) => receipt.recordId),
      "one receipt per id, in input order",
    ).toEqual([...ids]);
    for (const receipt of receipts) {
      expect(receipt.found && receipt.deleted, `${receipt.recordId} found and deleted`).toBe(true);
      expect(receipt.verified, `${receipt.recordId} verified`).toBe(true);
      expect(receipt.auditContentResidual, `${receipt.recordId} audit residual`).toBe(false);
      expect(receipt.contentSha256, "a keyed store gives a keyed digest").toMatch(/^[0-9a-f]{64}$/);
    }
    expect(receipts[0]!.setErase, "the receipt verified again after the set names it").toBe(true);
    expect(
      receipts[1]!.setErase,
      "a receipt that passed on its own erase is returned as it is",
    ).toBeUndefined();
    expect(
      memory.memoryDeletionReceiptToJson(receipts[0]!).setErase,
      "the JSON projection carries the mark",
    ).toBe(true);
    expect((await store.list()).length, "nothing is left").toBe(0);
    expect(
      JSON.stringify(await store.listOperations()),
      "no op-log entry holds the text",
    ).not.toContain("ZZ1134_SET_ERASE_SYNTH");
  });

  it("one-by-one kept: the same pair erased one at a time, the first reads verified:false (copy rule), a re-run reads true", {
    timeout: 60_000,
  }, async () => {
    const { store, ids } = await danaPair();
    const first = await verifiablyDeleteMemory(store, ids[0], FAST),
      second = await verifiablyDeleteMemory(store, ids[1], FAST);
    expect(
      [first.found && first.deleted, first.verified, first.auditContentResidual],
      "the first copy reads false while the second is live",
    ).toEqual([true, false, true]);
    expect(second.verified, "the second copy erases with no live copy").toBe(true);
    expect(
      Object.hasOwn(first, "setErase") || Object.hasOwn(second, "setErase"),
      "a single erase carries no set mark",
    ).toBe(false);
    expect(
      (await verifiablyDeleteMemory(store, ids[0], FAST)).verified,
      "the documented re-run",
    ).toBe(true);
  });

  // moved cell (fi-security ruling 2026-11-30, item 1, quoted: "Independent identical text in another owner's record with no
  // provenance link to the subject does not hold the receipt."). The copy outside the set was another user's record (user-lee); it is
  // dana's own record in a third session, so the cell keeps its intent (a copy outside the set counts). Paired RED:
  // memory-erasure-copy-scope.test.ts "(a) RED: a set erase of dana's records with lee's identical sentence live reads verified:true".
  it("set RED: a copy OUTSIDE the set (the same user's identical record in another session) keeps verified:false under the set erase", {
    timeout: 60_000,
  }, async () => {
    expect(typeof setErase, "the package exports verifiablyDeleteMemories").toBe("function");
    const { store, ids } = await danaPair();
    const outside = await write(store, "user-dana", "session-dana-3");
    const receipts = await setErase!(store, ids, FAST);
    expect(receipts.map((receipt) => receipt.recordId)).toEqual([...ids]);
    for (const receipt of receipts) {
      expect(receipt.found && receipt.deleted, `${receipt.recordId} found and deleted`).toBe(true);
      expect(receipt.verified, `${receipt.recordId}: the copy outside the set is held`).toBe(false);
      expect(
        Object.hasOwn(receipt, "setErase"),
        "a receipt that stays false carries no set mark",
      ).toBe(false);
    }
    expect(
      (await store.list()).map((record) => record.id),
      "the record outside the set stays",
    ).toEqual([outside]);
  });

  it("set RED: a copy outside the set held in another record's op-log entry keeps verified:false under the set erase", {
    timeout: 60_000,
  }, async () => {
    expect(typeof setErase, "the package exports verifiablyDeleteMemories").toBe("function");
    const { store, ids } = await danaPair();
    const other = await write(store, "user-dana", "session-dana-1");
    await store.update(other, { content: "Dana ZZ1134 another synthetic note" });
    expect(
      JSON.stringify(await store.listOperations()),
      "fixture: the other record's put entry holds the text",
    ).toContain("ZZ1134_SET_ERASE_SYNTH");
    const receipts = await setErase!(store, ids, FAST);
    expect(receipts[0]!.verified, "the copy in the other record's entry is held").toBe(false);
    expect(Object.hasOwn(receipts[0]!, "setErase")).toBe(false);
  });

  it("set RED: an id repeated in the request is erased once and each position gets its receipt", {
    timeout: 60_000,
  }, async () => {
    expect(typeof setErase, "the package exports verifiablyDeleteMemories").toBe("function");
    const { store, ids } = await danaPair();
    const receipts = await setErase!(store, [ids[0], ids[0], ids[1]], FAST);
    expect(receipts.map((receipt) => [receipt.recordId, receipt.found, receipt.verified])).toEqual([
      [ids[0], true, true],
      [ids[0], true, true],
      [ids[1], true, true],
    ]);
    expect(receipts[0]).toBe(receipts[1]);
  });

  it("set RED: an id the store does not hold and an empty set", { timeout: 60_000 }, async () => {
    expect(typeof setErase, "the package exports verifiablyDeleteMemories").toBe("function");
    const store = await sealedStore();
    expect(await setErase!(store, [], FAST)).toEqual([]);
    const [missing] = await setErase!(store, ["mem_ome1134_absent"], FAST);
    expect([
      missing!.recordId,
      missing!.found,
      missing!.verified,
      Object.hasOwn(missing!, "setErase"),
    ]).toEqual(["mem_ome1134_absent", false, true, false]);
  });
});
