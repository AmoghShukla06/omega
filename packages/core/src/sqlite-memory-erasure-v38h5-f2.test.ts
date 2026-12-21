import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory, type MemorySnapshotBundle } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.8 writer H5 (#18527), independent review #18486 of H4, F-2 (P2 EXISTING, fixed forward; the class of fi-security 57657cd9 R3(a)): on the
// SQLite store a plain delete followed by redactMemoryOperations(id) did not list the id as erased (and a delete with redactContent of an id with no
// live record lists nothing), so an older backup re-landed the erased record live. The in-memory store lists the id there; SQLite mirrors it: the
// redaction lists an id with no live record, so a restore refuses it (allowErased, an own field, re-adds). Evidence class: deterministic fixtures
// through public entry points (SqliteMemoryStore put, delete, redactMemoryOperations, exportSnapshot, restoreSnapshot, list, listOperations;
// verifiablyDeleteMemory). No model, no network. Synthetic canaries only.

const CANARY = "ZZV38H5_F2_SQLITE_SYNTH_CANARY";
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
type Kind = "sqlite-memory" | "sqlite-file";
async function open(kind: Kind): Promise<SqliteMemoryStore> {
  let store: SqliteMemoryStore;
  if (kind === "sqlite-memory") store = await SqliteMemoryStore.open(":memory:");
  else {
    const dir = await mkdtemp(join(tmpdir(), "omega-ome69v38h5-f2-"));
    dirs.push(dir);
    store = await SqliteMemoryStore.open(join(dir, "mem.db"));
  }
  stores.push(store);
  return store;
}
const clone = (bundle: MemorySnapshotBundle): MemorySnapshotBundle =>
  JSON.parse(JSON.stringify(bundle)) as MemorySnapshotBundle;
const liveIds = async (store: SqliteMemoryStore) =>
  (await store.list(undefined, { allTenants: true } as never)).map((record) => record.id);
const rowsHolding = async (store: SqliteMemoryStore) =>
  (await store.listOperations({ limit: 10_000 } as never))
    .map((op) => JSON.stringify(op))
    .filter((op) => op.includes(CANARY));

type Route = "redact" | "verifiablyDeleteMemory";
/** Bo and Ana put; the older backup (Ana live) exported; Ana plainly deleted; then redactMemoryOperations(Ana) alone, or verifiablyDeleteMemory(Ana). */
async function plainDeleteThenErase(
  kind: Kind,
  route: Route,
): Promise<{ store: SqliteMemoryStore; anaId: string; older: MemorySnapshotBundle }> {
  const store = await open(kind);
  await store.put({ ...base, content: "Bo keeps a plain note" });
  const ana = await store.put({ ...base, content: ANA });
  const older = clone(await store.exportSnapshot());
  expect(await store.delete(ana.id), "fixture: the plain delete").toBe(true);
  if (route === "redact") await store.redactMemoryOperations(ana.id);
  else await verifiablyDeleteMemory(store, ana.id, FAST);
  expect(await liveIds(store), "fixture: Ana is not live after the erase").not.toContain(ana.id);
  return { store, anaId: ana.id, older };
}

describe("review #18486 F-2 (v3.8 H5) SQLite: a plain delete then an erase lists the id; an older backup is refused whole", () => {
  for (const kind of ["sqlite-memory", "sqlite-file"] as const)
    for (const route of ["redact", "verifiablyDeleteMemory"] as const)
      for (const replaceOperations of [false, true]) {
        it(`h5 f2 ${route === "redact" ? "RED" : "parity"} [${kind}] [plain delete + ${route}] [replaceOperations ${replaceOperations}]: the older backup is refused, Ana not live, no row the restore wrote holds her text`, async () => {
          const { store, anaId, older } = await plainDeleteThenErase(kind, route);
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
      }
  for (const kind of ["sqlite-memory", "sqlite-file"] as const) {
    it(`h5 f2 control [${kind}]: allowErased: true (own field) re-adds Ana from the older backup, and takes her off the erased list`, async () => {
      const { store, anaId, older } = await plainDeleteThenErase(kind, "redact");
      await store.restoreSnapshot(older, {
        allowErased: true,
        allowFingerprintMismatch: true,
      } as never);
      expect(await liveIds(store)).toContain(anaId);
      await store.restoreSnapshot(clone(await store.exportSnapshot()), {
        allowFingerprintMismatch: true,
      } as never);
      expect(await liveIds(store)).toContain(anaId);
    });
    it(`h5 f2 control [${kind}]: an inherited allowErased (Object.create base) does not re-add`, async () => {
      const { store, anaId, older } = await plainDeleteThenErase(kind, "redact");
      await expect(
        store.restoreSnapshot(
          older,
          Object.create({ allowErased: true, allowFingerprintMismatch: true }) as never,
        ),
      ).rejects.toThrow();
      expect(await liveIds(store)).not.toContain(anaId);
    });
    it(`h5 f2 control [${kind}]: a redaction of a live record lists nothing (a restore of a backup holding it lands)`, async () => {
      const store = await open(kind);
      const bo = await store.put({ ...base, content: "Bo keeps a plain note" });
      const backup = clone(await store.exportSnapshot());
      await store.redactMemoryOperations(bo.id);
      await store.restoreSnapshot(backup, { allowFingerprintMismatch: true } as never);
      expect(await liveIds(store)).toContain(bo.id);
    });
  }
});
