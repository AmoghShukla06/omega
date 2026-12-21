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

// v3.8 writer H4 (#18446), fi-security 57657cd9 R3(a): "An older backup re-landing an erased record LIVE is the restore writing the erased record's
// own text after the erase. That is exactly what Q1 forbids (3a107e45: no path writes the erased record's own text into any row after the erase). Give
// the in-memory store the erased-id refusal that File and SQLite have." The File store's refusal (refuseErasedIds) is the semantics mirrored: a restore
// whose records hold an id this store erased is refused whole, nothing changes, unless the caller passes allowErased: true (the explicit re-add, which
// takes the id off the erased list). RED: the in-memory cells fail at 272119d6 (the older backup lands Ana live) and pass at H4; the File cells are the
// parity reference and pass at every tree. Evidence class: deterministic fixtures through public entry points (put, delete, exportSnapshot,
// restoreSnapshot, list, listOperations, verifiablyDeleteMemory). No model, no network. Synthetic canaries only.

const CANARY = "ZZV38H4_R3A_SYNTH_CANARY";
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
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v38h4-r3a-"));
  dirs.push(dir);
  return new FileMemoryStore(path.join(dir, "memory.json"), { encryption: false });
}
const clone = (bundle: MemorySnapshotBundle): MemorySnapshotBundle =>
  JSON.parse(JSON.stringify(bundle)) as MemorySnapshotBundle;
const rowsHolding = async (store: Store) =>
  (await store.listOperations({ limit: 10_000 } as never))
    .map((op) => JSON.stringify(op))
    .filter((op) => op.includes(CANARY));

/** Bo and Ana put; the older backup (Ana live) exported; Ana plainly deleted first unless `live`; Ana erased. */
async function erasedWithOlderBackup(
  kind: Kind,
  live: boolean,
): Promise<{ store: Store; anaId: string; older: MemorySnapshotBundle }> {
  const store = await open(kind);
  await store.put({ ...base, content: "Bo keeps a plain note" });
  const ana = await store.put({ ...base, content: ANA });
  const older = clone(await store.exportSnapshot());
  if (!live) expect(await store.delete(ana.id), "fixture: the plain delete").toBe(true);
  await verifiablyDeleteMemory(store, ana.id, FAST);
  expect(
    (await store.list(undefined, { allTenants: true } as never)).some(
      (record) => record.id === ana.id,
    ),
    "fixture: Ana is not live after her erase",
  ).toBe(false);
  return { store, anaId: ana.id, older };
}

describe("57657cd9 R3(a) (v3.8 H4): an older backup that holds an erased record is refused whole; the erased record is not live", () => {
  for (const kind of ["inmemory", "file"] as const)
    for (const live of [false, true])
      for (const replaceOperations of [false, true]) {
        it(`h4 r3a RED [${kind}] [${live ? "live erase" : "plain delete + erase"}] [replaceOperations ${replaceOperations}]: refused, Ana not live, no row holds her text`, async () => {
          const { store, anaId, older } = await erasedWithOlderBackup(kind, live);
          const kept = await rowsHolding(store);
          await expect(
            store.restoreSnapshot(older, {
              replaceOperations,
              allowFingerprintMismatch: true,
            } as never),
            "the older backup re-landed an erased record",
          ).rejects.toThrow(/restore refused: 1 record id\(s\) were erased from this store/);
          expect
            .soft(
              (await store.list(undefined, { allTenants: true } as never)).map(
                (record) => record.id,
              ),
              "the erased record is live after the restore",
            )
            .not.toContain(anaId);
          expect
            .soft(
              (await rowsHolding(store)).filter((row) => !kept.includes(row)),
              "a row the restore wrote holds the erased text",
            )
            .toEqual([]);
          expect
            .soft(
              (await verifiablyDeleteMemory(store, anaId, FAST)).verified,
              "the re-verify after the refused restore",
            )
            .toBe(true);
        });
      }
  for (const kind of ["inmemory", "file"] as const)
    it(`h4 r3a control [${kind}]: allowErased: true is the explicit re-add: the restore lands Ana and takes her id off the erased list`, async () => {
      const { store, anaId, older } = await erasedWithOlderBackup(kind, true);
      await store.restoreSnapshot(older, {
        allowErased: true,
        allowFingerprintMismatch: true,
      } as never);
      expect(
        (await store.list(undefined, { allTenants: true } as never)).map((record) => record.id),
        "the re-added record",
      ).toContain(anaId);
      const newer = clone(await store.exportSnapshot());
      await store.restoreSnapshot(newer, { allowFingerprintMismatch: true } as never); // the id is off the list: a later restore of a bundle holding it is not refused
      expect(
        (await store.list(undefined, { allTenants: true } as never)).map((record) => record.id),
      ).toContain(anaId);
    });
  for (const kind of ["inmemory", "file"] as const)
    it(`h4 r3a control [${kind}]: a backup that holds no erased record restores as before`, async () => {
      const { store, anaId } = await erasedWithOlderBackup(kind, true);
      const after = clone(await store.exportSnapshot());
      await store.put({ ...base, content: "Cy keeps a later note" });
      await store.restoreSnapshot(after, { allowFingerprintMismatch: true } as never);
      expect(
        (await store.list(undefined, { allTenants: true } as never)).map(
          (record) => record.content,
        ),
      ).toEqual(["Bo keeps a plain note"]);
      expect(
        (await store.list(undefined, { allTenants: true } as never)).map((record) => record.id),
      ).not.toContain(anaId);
    });
  // H4 adversarial (the same refusal, mirrored where File has it): a `delete` with redactContent: true is an erase on its own (the File store lists the id
  // there), and an import of the erased record re-lands it live just as a restore does (File refuses both; importPortableState takes allowErased).
  for (const kind of ["inmemory", "file"] as const)
    for (const replaceOperations of [false, true])
      it(`h4 r3a RED [${kind}] [delete with redactContent: true, no verify] [replaceOperations ${replaceOperations}]: the older backup is refused, Ana not live`, async () => {
        const store = await open(kind);
        await store.put({ ...base, content: "Bo keeps a plain note" });
        const ana = await store.put({ ...base, content: ANA });
        const older = clone(await store.exportSnapshot());
        expect(await store.delete(ana.id, { redactContent: true } as never)).toBe(true);
        await expect(
          store.restoreSnapshot(older, {
            replaceOperations,
            allowFingerprintMismatch: true,
          } as never),
        ).rejects.toThrow(/restore refused: 1 record id\(s\) were erased from this store/);
        expect(
          (await store.list(undefined, { allTenants: true } as never)).map((record) => record.id),
        ).not.toContain(ana.id);
      });
  for (const kind of ["inmemory", "file"] as const)
    for (const live of [false, true])
      it(`h4 r3a RED [${kind}] [${live ? "live erase" : "plain delete + erase"}] [importPortableState]: an import of the erased record is refused, Ana not live`, async () => {
        const { store, anaId, older } = await erasedWithOlderBackup(kind, live);
        const record = older.records.find((held) => held.id === anaId)!;
        await expect(
          store.importPortableState({
            records: [record],
            blocks: [],
            links: [],
            operations: [],
          } as never),
          "the import re-landed an erased record",
        ).rejects.toThrow(/import refused: 1 record id\(s\) were erased from this store/);
        expect(
          (await store.list(undefined, { allTenants: true } as never)).map((held) => held.id),
        ).not.toContain(anaId);
        expect((await verifiablyDeleteMemory(store, anaId, FAST)).verified).toBe(true);
      });
  for (const kind of ["inmemory", "file"] as const)
    it(`h4 r3a control [${kind}] [importPortableState allowErased: true]: the explicit re-add lands Ana and takes her id off the erased list`, async () => {
      const { store, anaId, older } = await erasedWithOlderBackup(kind, true);
      await store.importPortableState(
        {
          records: [older.records.find((held) => held.id === anaId)!],
          blocks: [],
          links: [],
          operations: [],
        } as never,
        { allowErased: true } as never,
      );
      expect(
        (await store.list(undefined, { allTenants: true } as never)).map((held) => held.id),
      ).toContain(anaId);
      await store.restoreSnapshot(clone(await store.exportSnapshot()), {
        allowFingerprintMismatch: true,
      } as never);
      expect(
        (await store.list(undefined, { allTenants: true } as never)).map((held) => held.id),
      ).toContain(anaId);
    });
});
