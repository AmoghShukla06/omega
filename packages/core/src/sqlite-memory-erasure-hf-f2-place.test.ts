import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createTenantScopedMemoryStore,
  erasedRecordPlace,
  type MemoryOperation,
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3 F2 on SQLite: the place of an erased record (ids and a scope, no content) is written in the erase's transaction and read by a
// fresh handle on the same database. Evidence class: deterministic fixtures, public entry points.

const CONTENT = "Ana F2_PLACE_CANARY_1 private note";
const org = { orgId: "org-a", ownerId: "owner-a" };
const multi = { tenancy: "multi-tenant" as const };
const admin = {
  redactContent: true,
  allTenants: true,
  actor: { userId: "fixture-administrator" },
} as const;
const dirs: string[] = [];
const stores: SqliteMemoryStore[] = [];
afterAll(async () => {
  for (const store of stores) {
    try {
      store.close();
    } catch {
      /* closed by the test */
    }
  }
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
const openAt = async (path: string) => {
  const store = await SqliteMemoryStore.open(path, multi);
  stores.push(store);
  return store;
};
const entriesOf = (log: readonly MemoryOperation[], memoryId: string): string =>
  JSON.stringify(log.filter((op) => op.memoryId === memoryId));

async function seed() {
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69hf-f2-place-sqlite-"));
  dirs.push(dir);
  const path = join(dir, "mem.db"),
    store = await openAt(path),
    view = createTenantScopedMemoryStore(store, org, multi);
  const ana = await view.put({
    ...org,
    scope: "user",
    content: CONTENT,
    tags: [],
    importance: 0.5,
  });
  const cy = await view.put({
    ...org,
    scope: "user",
    content: "Cy keeps a note",
    tags: [],
    importance: 0.5,
    metadata: { edge: { sourceId: ana.id, kind: "supports" } },
  });
  expect(
    entriesOf(await store.listOperations(), cy.id),
    "fixture: Cy's entry names Ana's id",
  ).toContain(ana.id);
  return { path, store, ana, cy };
}

describe("SqliteMemoryStore: the erased record's place is kept in the database", () => {
  it("a fresh handle reads the place and scrubs a same-organization live record", async () => {
    const { path, store, ana, cy } = await seed();
    expect(await store.delete(ana.id, admin), "fixture: Ana's delete").toBe(true);
    const fresh = await openAt(path);
    expect(
      erasedRecordPlace(fresh, ana.id),
      "the fresh handle holds the place of the erased record",
    ).toEqual(["user", "org-a", "owner-a", "", "", ""]);
    await fresh.redactMemoryOperations(ana.id, { includeLinks: true });
    expect(
      entriesOf(await fresh.listOperations(), cy.id),
      "the erase wrote the entry of a live record in the erased record's organization and scope",
    ).not.toContain(ana.id);
    expect(
      JSON.stringify(await fresh.listOperations()),
      "Ana's own entries still hold her text",
    ).not.toContain(CONTENT);
  });

  it("an id taken off the erased list leaves its place with it", async () => {
    const { path, store, ana } = await seed();
    expect(await store.delete(ana.id, admin), "fixture: Ana's delete").toBe(true);
    expect(erasedRecordPlace(store, ana.id), "the place is written with the erase").toBeDefined();
    await store.forgetErasedIds([ana.id]);
    expect(
      erasedRecordPlace(await openAt(path), ana.id),
      "the place left with the erased id",
    ).toBeUndefined();
  });

  it("an erased id with no stored place writes no other record's entry", async () => {
    const { path, store, ana, cy } = await seed();
    expect(await store.delete(ana.id, admin), "fixture: Ana's delete").toBe(true);
    const fresh = await openAt(path);
    // a database written before the place table has no row for the id: the row is removed here to model it
    const db = (
      fresh as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }
    ).db;
    db.prepare("DELETE FROM omega_memory_erased_places WHERE id = ?").run(ana.id);
    expect(erasedRecordPlace(fresh, ana.id), "fixture: no place is held").toBeUndefined();
    const before = entriesOf(await fresh.listOperations(), cy.id);
    await fresh.redactMemoryOperations(ana.id, { includeLinks: true });
    expect(
      entriesOf(await fresh.listOperations(), cy.id),
      "an unplaced erase wrote another record's entry",
    ).toBe(before);
    expect(
      JSON.stringify(await fresh.listOperations()),
      "0537f419 V3 + f3235d83: an unplaced id's own rows are counted, never written",
    ).toContain(CONTENT);
  });
});
