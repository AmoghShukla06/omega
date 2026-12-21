import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemorySnapshotBundle,
} from "./stores/memory.js";

// v3.8 writer H5 (#18527), independent review #18486 of H4:
//  F-2 (P2 EXISTING, fixed forward; the class of fi-security 57657cd9 R3(a)): on the File store a plain delete followed by redactMemoryOperations(id)
//      did not list the id as erased, so an older backup (or an import) re-landed the erased record live. The in-memory store lists the id there; the
//      File store mirrors it: the redaction lists an id with no live record, so restore and import refuse it (allowErased, an own field, re-adds).
//  F-3 (P3): importPortableState read an allowErased inherited from an Object.create base, while restoreSnapshot refuses it. Import reads an OWN
//      allowErased only.
// The in-memory cells are the parity reference. Evidence class: deterministic fixtures through public entry points (put, delete, redactMemoryOperations,
// exportSnapshot, restoreSnapshot, importPortableState, erasedIds, list, verifiablyDeleteMemory). No model, no network. Synthetic canaries only.

const CANARY = "ZZV38H5_F2_SYNTH_CANARY";
const ANA = `Ana keeps ${CANARY}`;
const base = {
  scope: "agent" as const,
  kind: "semantic" as const,
  agentId: "a1",
  tags: [] as string[],
  importance: 0.5,
};
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
type Kind = "inmemory" | "file";
type Store = InMemoryMemoryStore | FileMemoryStore;
async function open(kind: Kind): Promise<Store> {
  if (kind === "inmemory") return new InMemoryMemoryStore();
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38h5-"));
  dirs.push(dir);
  return new FileMemoryStore(path.join(dir, "memory.json"), { encryption: false });
}
const clone = (bundle: MemorySnapshotBundle): MemorySnapshotBundle =>
  JSON.parse(JSON.stringify(bundle)) as MemorySnapshotBundle;
const liveIds = async (store: Store) =>
  (await store.list(undefined, { allTenants: true } as never)).map((record) => record.id);
const rowsHolding = async (store: Store) =>
  (await store.listOperations({ limit: 10_000 } as never))
    .map((op) => JSON.stringify(op))
    .filter((op) => op.includes(CANARY));

/** Bo and Ana put; the older backup (Ana live) exported; Ana plainly deleted; then redactMemoryOperations(Ana) alone (no delete with redactContent). */
async function plainDeleteThenRedact(
  kind: Kind,
): Promise<{ store: Store; anaId: string; older: MemorySnapshotBundle }> {
  const store = await open(kind);
  await store.put({ ...base, content: "Bo keeps a plain note" });
  const ana = await store.put({ ...base, content: ANA });
  const older = clone(await store.exportSnapshot());
  expect(await store.delete(ana.id), "fixture: the plain delete").toBe(true);
  await store.redactMemoryOperations(ana.id);
  expect(await liveIds(store), "fixture: Ana is not live after the redaction").not.toContain(
    ana.id,
  );
  return { store, anaId: ana.id, older };
}

describe("review #18486 F-2 (v3.8 H5): a plain delete then redactMemoryOperations lists the id; an older backup or an import is refused", () => {
  for (const kind of ["inmemory", "file"] as const) {
    if (kind === "file")
      it(`h5 f2 RED [${kind}]: the redaction lists the id as erased (erasedIds)`, async () => {
        const { store, anaId } = await plainDeleteThenRedact(kind);
        expect(
          await (store as FileMemoryStore).erasedIds(),
          "the erased list after plain delete + redaction",
        ).toContain(anaId);
      });
    for (const replaceOperations of [false, true])
      it(`h5 f2 RED [${kind}] [restore older backup] [replaceOperations ${replaceOperations}]: refused, Ana not live, no row the restore wrote holds her text`, async () => {
        const { store, anaId, older } = await plainDeleteThenRedact(kind);
        const kept = await rowsHolding(store);
        await expect(
          store.restoreSnapshot(older, {
            replaceOperations,
            allowFingerprintMismatch: true,
          } as never),
          "the older backup re-landed the erased record",
        ).rejects.toThrow(/restore refused: 1 record id\(s\) were erased from this store/);
        expect
          .soft(await liveIds(store), "the erased record is live after the restore")
          .not.toContain(anaId);
        expect
          .soft(
            (await rowsHolding(store)).filter((row) => !kept.includes(row)),
            "a row the restore wrote holds the erased text",
          )
          .toEqual([]);
      });
    it(`h5 f2 RED [${kind}] [importPortableState]: an import of the erased record is refused, Ana not live`, async () => {
      const { store, anaId, older } = await plainDeleteThenRedact(kind);
      const record = older.records.find((held) => held.id === anaId)!;
      await expect(
        store.importPortableState({
          records: [record],
          blocks: [],
          links: [],
          operations: [],
        } as never),
        "the import re-landed the erased record",
      ).rejects.toThrow(/import refused: 1 record id\(s\) were erased from this store/);
      expect(await liveIds(store)).not.toContain(anaId);
    });
    it(`h5 f2 control [${kind}]: allowErased: true (own field) re-adds Ana from the older backup`, async () => {
      const { store, anaId, older } = await plainDeleteThenRedact(kind);
      await store.restoreSnapshot(older, {
        allowErased: true,
        allowFingerprintMismatch: true,
      } as never);
      expect(await liveIds(store)).toContain(anaId);
    });
    it(`h5 f2 control [${kind}]: a redaction of a live record lists nothing (the record stays live, a restore of a backup holding it lands)`, async () => {
      const store = await open(kind);
      const bo = await store.put({ ...base, content: "Bo keeps a plain note" });
      const backup = clone(await store.exportSnapshot());
      await store.redactMemoryOperations(bo.id);
      if (store instanceof FileMemoryStore) expect(await store.erasedIds()).not.toContain(bo.id);
      await store.restoreSnapshot(backup, { allowFingerprintMismatch: true } as never);
      expect(await liveIds(store)).toContain(bo.id);
    });
    it(`h5 f2 control [${kind}]: verifiablyDeleteMemory after the plain delete + redaction verifies (the listing writes no text)`, async () => {
      const { store, anaId } = await plainDeleteThenRedact(kind);
      expect((await verifiablyDeleteMemory(store, anaId, FAST)).verified).toBe(true);
    });
  }
});

describe("review #18486 F-3 (v3.8 H5): importPortableState reads allowErased as an OWN field only, as restoreSnapshot does", () => {
  for (const kind of ["inmemory", "file"] as const) {
    it(`h5 f3 RED [${kind}]: an allowErased inherited from an Object.create base does not re-add an erased id on import`, async () => {
      const store = await open(kind);
      const ana = await store.put({ ...base, content: ANA });
      const older = clone(await store.exportSnapshot());
      await verifiablyDeleteMemory(store, ana.id, FAST);
      const inherited = Object.create({ allowErased: true }) as { allowErased?: boolean };
      const record = older.records.find((held) => held.id === ana.id)!;
      await expect(
        store.importPortableState(
          { records: [record], blocks: [], links: [], operations: [] } as never,
          inherited as never,
        ),
        "an inherited allowErased re-added the erased id",
      ).rejects.toThrow(/import refused: 1 record id\(s\) were erased from this store/);
      expect(await liveIds(store)).not.toContain(ana.id);
      await expect(
        store.restoreSnapshot(older, inherited as never),
        "restore parity: an inherited allowErased is refused",
      ).rejects.toThrow(/restore refused/);
    });
    it(`h5 f3 control [${kind}]: an own allowErased: true re-adds on import`, async () => {
      const store = await open(kind);
      const ana = await store.put({ ...base, content: ANA });
      const older = clone(await store.exportSnapshot());
      await verifiablyDeleteMemory(store, ana.id, FAST);
      await store.importPortableState(
        {
          records: [older.records.find((held) => held.id === ana.id)!],
          blocks: [],
          links: [],
          operations: [],
        } as never,
        { allowErased: true } as never,
      );
      expect(await liveIds(store)).toContain(ana.id);
    });
  }
});
