import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { captureErasureCopyScope, erasedRecordPlace } from "./stores/memory-audit-erasure-copy.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryConnector,
  type MemoryOperation,
} from "./stores/memory.js";

// v3 F2: the durable place of an erased record (ids and a scope, no content). Evidence class: deterministic fixtures, public entry points.
// The F2 RED files check that an unknown organization is not a match. These checks cover the other side: a record the erase may write is
// placed by the place the store keeps for the erased id, on a fresh handle too, and a store that holds no place writes no other record's entry.

const CONTENT = "Ana F2_PLACE_CANARY_1 private note";
const org = { orgId: "org-a", ownerId: "owner-a" };
const admin = {
  redactContent: true,
  allTenants: true,
  actor: { userId: "fixture-administrator" },
} as const;
const multi = { tenancy: "multi-tenant" as const };
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const entriesOf = (log: readonly MemoryOperation[], memoryId: string): string =>
  JSON.stringify(log.filter((op) => op.memoryId === memoryId));

/** Ana and Cy are live records of the same organization and scope; Cy's entry names Ana's id by `sourceId`. */
async function seed(store: MemoryConnector) {
  const view = createTenantScopedMemoryStore(store, org, multi);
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
  return { ana, cy };
}

for (const keyed of [true, false]) {
  describe(`file store (${keyed ? "keyed" : "plain"}): the erased record's place is kept in the document`, () => {
    const options = keyed ? multi : { ...multi, encryption: false as const };
    async function open() {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69hf-f2-place-"));
      dirs.push(dir);
      const file = path.join(dir, "memory.json");
      return {
        file,
        store: new FileMemoryStore(file, options),
        fresh: () => new FileMemoryStore(file, options),
      };
    }

    it("a fresh handle places the erased record from the document and scrubs a same-organization live record", async () => {
      const { store, fresh } = await open();
      const { ana, cy } = await seed(store);
      expect(await store.delete(ana.id, admin), "fixture: Ana's delete").toBe(true);
      const handle = fresh();
      expect(
        erasedRecordPlace(handle, ana.id),
        "the place is not read before the document is loaded",
      ).toBeUndefined();
      await handle.list(undefined, { allTenants: true });
      expect(
        erasedRecordPlace(handle, ana.id),
        "the fresh handle holds the place of the erased record",
      ).toEqual(["user", "org-a", "owner-a", "", "", ""]);
      const copy = await captureErasureCopyScope(handle, ana.id);
      expect(
        copy?.identity,
        "the copy scope of a record that is not live comes from the stored place",
      ).toEqual(["user", "org-a", "owner-a", "", "", ""]);
      await handle.redactMemoryOperations(ana.id, { includeLinks: true });
      expect(
        entriesOf(await fresh().listOperations(), cy.id),
        "the erase wrote the entry of a live record in the erased record's organization and scope",
      ).not.toContain(ana.id);
    });

    // A sealed document cannot be edited without its key, so the plain document is the one whose place can be removed by hand.
    it.skipIf(keyed)(
      "an erased id with no stored place writes no other record's entry",
      async () => {
        const { file, store, fresh } = await open();
        const { ana, cy } = await seed(store);
        expect(await store.delete(ana.id, admin), "fixture: Ana's delete").toBe(true);
        const document = JSON.parse(await readFile(file, "utf8")) as {
          erased: { id: string; at: string; place?: unknown }[];
        };
        expect(document.erased[0]?.place, "fixture: the document holds the place").toBeDefined();
        for (const entry of document.erased) delete entry.place;
        await writeFile(file, `${JSON.stringify(document, null, 2)}\n`);
        const before = entriesOf(await fresh().listOperations(), cy.id);
        await fresh().redactMemoryOperations(ana.id, { includeLinks: true });
        expect(
          entriesOf(await fresh().listOperations(), cy.id),
          "an unplaced erase wrote another record's entry",
        ).toBe(before);
        expect(
          JSON.stringify(await fresh().listOperations()),
          "0537f419 V3 + f3235d83: an unplaced id's own entries are counted, never written",
        ).toContain(CONTENT);
      },
    );

    it.skipIf(keyed)(
      "the place is written next to the erased list and dropped with the id",
      async () => {
        // a sealed document is read through the store only
        const { file, store } = await open();
        const { ana } = await seed(store);
        expect(await store.delete(ana.id, admin), "fixture: Ana's delete").toBe(true);
        const document = JSON.parse(await readFile(file, "utf8")) as {
          erased: { id: string; place?: unknown }[];
        };
        expect(document.erased.map((entry) => [entry.id, entry.place])).toEqual([
          [ana.id, ["user", "org-a", "owner-a", "", "", ""]],
        ]);
        await store.forgetErasedIds([ana.id]);
        const after = JSON.parse(await readFile(file, "utf8")) as { erased?: unknown };
        expect(
          after.erased,
          "an id taken off the erased list leaves its place with it",
        ).toBeUndefined();
      },
    );
  });
}

describe("in-memory store: the place lives and ends with the store object", () => {
  it("the same store scrubs a same-organization record, and a new store object built from its state holds no place", async () => {
    const store = new InMemoryMemoryStore(multi);
    const { ana, cy } = await seed(store);
    expect(await store.delete(ana.id, admin), "fixture: Ana's delete").toBe(true);
    expect(
      erasedRecordPlace(store, ana.id),
      "the store holds the place of the record it erased",
    ).toEqual(["user", "org-a", "owner-a", "", "", ""]);

    const fresh = new InMemoryMemoryStore(multi);
    await fresh.importPortableState({
      records: await store.list(undefined, { allTenants: true }),
      blocks: await store.listBlocks(),
      links: await store.listLinks(),
      operations: await store.listOperations(),
    });
    expect(
      erasedRecordPlace(fresh, ana.id),
      "a new store object keeps nothing from the old process",
    ).toBeUndefined();
    const before = entriesOf(await fresh.listOperations(), cy.id);
    await fresh.redactMemoryOperations(ana.id, { includeLinks: true });
    expect(
      entriesOf(await fresh.listOperations(), cy.id),
      "an unplaced erase wrote another record's entry",
    ).toBe(before);

    await store.redactMemoryOperations(ana.id, { includeLinks: true });
    expect(
      entriesOf(await store.listOperations(), cy.id),
      "the erase wrote the entry of a live record in the erased record's organization and scope",
    ).not.toContain(ana.id);
  });
});
