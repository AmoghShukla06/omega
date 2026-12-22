import { describe, expect, it } from "vitest";
import * as memory from "./index.js";
import { InMemoryMemoryStore, type MemoryOperation, type MemoryStore } from "./stores/memory.js";
import { erasureIsTenantView } from "./stores/memory-audit-erasure-copy.js";
import type { Mem0Memory } from "./compat/mem0.js";

// v3.8 writer H4 (#18446), fi-security 57657cd9 R2: the mem0 P5-F1 control (compat/mem0.red2.test.ts) restored to its 521a7cdd assertion at H3
// (ee73e094; the assertion lines byte-equal to 521a7cdd, an un-edit) still needs its 3a107e45 Q2 conditions 1-4 table. This file is the machine-checked
// evidence on the SAME fixture (an InMemoryMemoryStore with no options, so tenancy "single-org"; Mem0Memory add for user alice; a temporal envelope and a
// consolidation write; the facade's plain delete), checked just BEFORE the redaction:
//  (1) the single-org gate passes: the store's own data property tenancy === "single-org", no tenant view, and no live record or log snapshot carries an
//      orgId;
//  (2) the placing entry is the record's OWN newest store-written record.delete: its `before` has scope "user" and ownerId "alice" (the bound id,
//      non-empty), no orgId, no import mark, and no newer delete of the id exists;
//  (4) PAIRED NEGATIVES on the same fixture stay COUNTED (the redaction writes 0 entries; the history keeps "tea"): (a) the placing delete's `before`
//      without its owner (user scope: no bound id, so no place; one crafted log edit, the store's own state is trusted), (b) an import-marked newer delete,
//      (c) a newer delete of another owner's record under the same id.
// Evidence class: deterministic fixtures through public entry points (Mem0Memory add/delete/history, InMemoryMemoryStore applyTemporalEnvelope,
// applyConsolidationWrite, importPortableState, delete, listOperations, redactMemoryOperations). No model, no network. Synthetic data only.

const alice = { user_id: "alice" };
const at = "2026-01-01T00:00:00.000Z";
type Variant =
  | "placing before without its owner"
  | "import-marked newer delete"
  | "another owner's newer delete";
const admin = { allTenants: true, actor: { userId: "fixture-administrator" } };
function facade(store: MemoryStore): Mem0Memory {
  const Constructor = Reflect.get(memory, "Mem0Memory") as typeof Mem0Memory;
  return new Constructor(store);
}
const carriesOrg = (value: unknown): boolean => {
  const org =
    value !== null && typeof value === "object" ? (value as { orgId?: unknown }).orgId : undefined;
  return org !== undefined && org !== null && org !== "";
};

/** The P5-F1 fixture up to the facade's delete, then the variant. */
async function fixture(
  variant?: Variant,
): Promise<{ store: InMemoryMemoryStore; client: Mem0Memory; id: string }> {
  const store = new InMemoryMemoryStore({ embedder: null });
  const client = facade(store);
  const [saved] = await client.add("tea", alice);
  const temporal = await store.applyTemporalEnvelope(
    saved!.id,
    memory.createBitemporalEnvelope({ validFrom: at, recordedAt: at, coverage: "asserted" }),
  );
  await store.applyConsolidationWrite({ ...temporal!, kind: "episodic", tags: ["archived"] });
  expect(await client.delete(saved!.id)).toBe(true);
  const log = (store as unknown as { operations: MemoryOperation[] }).operations,
    placing = log.findIndex((op) => op.memoryId === saved!.id && op.kind === "record.delete");
  if (variant === "placing before without its owner") {
    const { ownerId: _gone, ...before } = log[placing]!.before as Record<string, unknown>;
    log[placing] = { ...log[placing]!, before } as MemoryOperation;
  }
  if (variant === "import-marked newer delete")
    await store.importPortableState({
      records: [],
      blocks: [],
      links: [],
      operations: [
        {
          id: "memop_h4_r2_imported_delete",
          kind: "record.delete",
          createdAt: new Date().toISOString(),
          memoryId: saved!.id,
          before: log[placing]!.before,
        },
      ],
    } as never);
  if (variant === "another owner's newer delete") {
    const now = new Date().toISOString();
    await store.importPortableState({
      records: [
        {
          ...(log[placing]!.before as Record<string, unknown>),
          id: saved!.id,
          ownerId: "bob",
          content: "coffee",
          createdAt: now,
          updatedAt: now,
        },
      ],
      blocks: [],
      links: [],
      operations: [],
    } as never);
    expect(await store.delete(saved!.id, admin as never), "fixture: the other owner's delete").toBe(
      true,
    );
  }
  return { store, client, id: saved!.id };
}

describe("57657cd9 R2 (v3.8 H4): the mem0 P5-F1 control meets 3a107e45 Q2 conditions 1 and 2 before the redaction", () => {
  it("h4 r2 mem0 P5-F1 conditions: (1) the single-org gate passes; (2) the record's own newest store-written delete places; then the redaction writes 4", async () => {
    const { store, client, id } = await fixture();
    const tenancy = Object.getOwnPropertyDescriptor(store, "tenancy");
    expect(
      tenancy && "value" in tenancy ? tenancy.value : undefined,
      "(1) the store's own data property tenancy",
    ).toBe("single-org");
    const log = await store.listOperations();
    expect(
      (await store.list(undefined, { allTenants: true } as never)).filter(carriesOrg),
      "(1) a live record carries an orgId",
    ).toEqual([]);
    expect(
      log.filter((op) => carriesOrg(op.before) || carriesOrg(op.after)),
      "(1) a log snapshot carries an orgId",
    ).toEqual([]);
    // (1) review #18486 F-4 (fi-security 751d8c1d): the "no tenant view" input, asserted. The redaction below runs on the InMemoryMemoryStore object
    // itself, which is not a tenant view (the gate's own test), with no options (so no tenant redaction guard); no parked record carries an orgId.
    const eraseTarget: InMemoryMemoryStore = store;
    expect(
      erasureIsTenantView(eraseTarget),
      "(1) no tenant view: the erase target is a tenant view",
    ).toBe(false);
    expect(
      Object.getPrototypeOf(eraseTarget),
      "(1) no tenant view: the erase target is the InMemoryMemoryStore itself",
    ).toBe(InMemoryMemoryStore.prototype);
    expect(
      (await store.listTombstones({ allTenants: true } as never)).filter(
        (held) => carriesOrg(held) || carriesOrg((held as { record?: unknown }).record),
      ),
      "(1) a parked record carries an orgId",
    ).toEqual([]);
    const deletes = log.filter((op) => op.memoryId === id && op.kind === "record.delete");
    expect(deletes.length, "(2) the id's deletes").toBe(1);
    const before = deletes[0]!.before as Record<string, unknown>;
    expect(
      { id: before.id, scope: before.scope, ownerId: before.ownerId, orgId: before.orgId ?? "" },
      "(2) the placing before: scope, owner (the bound id), no org",
    ).toEqual({ id, scope: "user", ownerId: "alice", orgId: "" });
    expect(
      (deletes[0]!.metadata as Record<string, unknown> | undefined)?.omegaImportedEntry,
      "(2) import-marked",
    ).toBeUndefined();
    expect(await eraseTarget.redactMemoryOperations(id)).toBe(4);
    expect((await client.history(id)).map((event) => [event.old_memory, event.new_memory])).toEqual(
      [
        [null, null],
        [null, null],
        [null, null],
        [null, null],
      ],
    );
  });
});

describe("57657cd9 R2 / 3a107e45 Q2 condition 4 (v3.8 H4): the mem0 P5-F1 paired negatives stay counted", () => {
  for (const variant of [
    "placing before without its owner",
    "import-marked newer delete",
    "another owner's newer delete",
  ] as const) {
    it(`h4 r2 mem0 P5-F1 pair [${variant}]: the redaction writes none of the record's entries, the history keeps them`, async () => {
      const { store, client, id } = await fixture(variant);
      const pre = (await store.listOperations())
        .filter((op) => op.memoryId === id && JSON.stringify(op).includes('"tea"'))
        .map((op) => JSON.stringify(op));
      expect(pre.length, "fixture: the record's entries hold its text").toBeGreaterThan(0);
      await store.redactMemoryOperations(id);
      const post = (await store.listOperations()).map((op) => JSON.stringify(op));
      expect(
        pre.filter((op) => !post.includes(op)),
        "an entry the placing delete cannot prove was written",
      ).toEqual([]);
      expect(
        (await client.history(id)).some(
          (event) => event.old_memory === "tea" || event.new_memory === "tea",
        ),
        "the history lost the record's text",
      ).toBe(true);
    });
  }
});
