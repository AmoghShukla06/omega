import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createTenantScopedMemoryStore,
  verifiablyDeleteMemory,
  type MemoryDeletionReceipt,
  type MemoryOperation,
  type MemoryStore,
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.2 (RED) on SQLite, item resid-D (REVIEW 17350 P1-A; fi-security ruling A of FISEC-RULINGS-V32). Cases as in
// packages/memory/src/memory-erasure-v32-resid-d.test.ts: a tenant view over a store that holds an org-bearing record (configured
// multi-tenant, or a default store that holds an org-a record); Ana and Bo both org-a / owner-a / user scope, Bo's metadata names Ana's id
// (edge.sourceId) and holds her text (note). An erase through the view writes nothing of Bo's, and E1's receipt reads verified:false with
// auditContentResidual:true and a FIXED CONSTANT reason that names no entry, record, tenant, organization or count.
// Controls (pass at every commit): a live org-b record with reused ids does not flip the receipt and is byte-identical (F2 RED (3)); the
// administrator's E1 scrubs a live same-org peer and verifies true; E2 through the view writes nothing.
// SQLite has no record update, so Bo keeps the quote in its live body; SQLite's verify does not count a live body (REL either), so the
// receipt turns only on Bo's operation entries. Evidence class: deterministic fixtures through public entry points (no model, no network).

const CONTENT = "Ana V32_RESID_D_CANARY_1 private note";
const OTHER_CONTENT = "Ana V32_RESID_D_CANARY_2 second private note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
type Config = "multi-tenant store" | "default store holding an org-a record";
const configs: readonly Config[] = ["multi-tenant store", "default store holding an org-a record"];
const identityA = { orgId: "org-a", ownerId: "owner-a" },
  identityB = { orgId: "org-b", ownerId: "owner-a" };
const T = { timeout: 60_000 };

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

async function open(config: Config) {
  const options = config === "multi-tenant store" ? { tenancy: "multi-tenant" as const } : {};
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69v32-d-sqlite-"));
  dirs.push(dir);
  const path = join(dir, "mem.db");
  const store = await SqliteMemoryStore.open(path, options);
  stores.push(store);
  const log = async (): Promise<MemoryOperation[]> => {
    const fresh = await SqliteMemoryStore.open(path, options);
    try {
      return await fresh.listOperations();
    } finally {
      fresh.close();
    }
  };
  const liveOf = async (id: string): Promise<string> =>
    JSON.stringify(
      (await store.list(undefined, { allTenants: true })).filter((record) => record.id === id),
    );
  return {
    store,
    options,
    log,
    liveOf,
    view: (identity: typeof identityA) =>
      createTenantScopedMemoryStore(store as unknown as MemoryStore, identity, options),
  };
}
type Opened = Awaited<ReturnType<typeof open>>;

function administrator(store: SqliteMemoryStore): MemoryStore {
  return new Proxy(store as unknown as MemoryStore, {
    get(inner, key) {
      if (key === "list")
        return (scope: Parameters<MemoryStore["list"]>[0]) =>
          inner.list(scope, { allTenants: true });
      if (key === "delete")
        return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) =>
          inner.delete(id, { ...opts, ...admin });
      const value = Reflect.get(inner, key),
        own = Reflect.getOwnPropertyDescriptor(inner, key);
      return typeof value === "function" && own?.configurable !== false ? value.bind(inner) : value;
    },
  });
}

const entriesOf = (log: readonly MemoryOperation[], memoryId: string): string =>
  JSON.stringify(log.filter((op) => op.memoryId === memoryId));
const quoting = (id: string, text: string) => ({
  edge: { sourceId: id, kind: "supports" },
  note: text,
});
const input = (identity: typeof identityA, content: string, metadata?: Record<string, unknown>) =>
  ({
    ...identity,
    scope: "user" as const,
    content,
    tags: [],
    importance: 0.5,
    ...(metadata === undefined ? {} : { metadata }),
  }) as Parameters<MemoryStore["put"]>[0];

/** `shape` "edge": Bo's metadata is { edge: { sourceId } } alone, the shape the administrator's SQLite scrub strips of the id (a text sibling of an edge-and-note shape stays, at REL too). */
async function seed(
  opened: Opened,
  content = CONTENT,
  shape: "edge-and-note" | "edge" = "edge-and-note",
) {
  const view = opened.view(identityA);
  const ana = await view.put(input(identityA, content));
  const bo = await view.put(
    input(
      identityA,
      "Bo quotes Ana",
      shape === "edge"
        ? { edge: { sourceId: ana.id, kind: "supports" } }
        : quoting(ana.id, content),
    ),
  );
  expect(entriesOf(await opened.log(), bo.id), "fixture: Bo's entry names Ana's id").toContain(
    ana.id,
  );
  if (shape === "edge-and-note")
    expect(entriesOf(await opened.log(), bo.id), "fixture: Bo's entry holds Ana's text").toContain(
      content,
    );
  expect(await opened.liveOf(bo.id), "fixture: Bo is live").toContain(bo.id);
  return { ana, bo, view };
}

function expectValueFree(
  receipt: MemoryDeletionReceipt,
  forbidden: readonly string[],
  what: string,
) {
  const reason = receipt.auditVerificationReason;
  expect
    .soft(typeof reason === "string" && reason.length > 0, `${what}: the receipt names a reason`)
    .toBe(true);
  for (const text of [...forbidden, "org-a", "owner-a", "org-b"])
    expect
      .soft(String(reason).includes(text), `${what}: the reason names an id, a text or a tenant`)
      .toBe(false);
}

describe("SqliteMemoryStore: an erase through a tenant view counts a live same-org entry it did not scrub (v3.2 resid-D)", () => {
  for (const config of configs) {
    it(
      `[resid-D] sqlite, ${config}, E1 verifiablyDeleteMemory(view): the receipt reads verified:false with a value-free reason and Bo's entry is not written`,
      T,
      async () => {
        const opened = await open(config);
        const { ana, bo, view } = await seed(opened);
        const boEntries = entriesOf(await opened.log(), bo.id),
          boLive = await opened.liveOf(bo.id);

        const receipt = await verifiablyDeleteMemory(view, ana.id, { verifyAttempts: 1 });

        expect
          .soft(
            entriesOf(await opened.log(), bo.id) === boEntries,
            "the erase through the view wrote Bo's entry",
          )
          .toBe(true);
        expect
          .soft(
            (await opened.liveOf(bo.id)) === boLive,
            "the erase through the view changed Bo's live record",
          )
          .toBe(true);
        expect
          .soft(
            receipt,
            "RESID-D: the receipt reads verified:true over a live same-org same-scope entry that names the erased id and holds its text",
          )
          .toMatchObject({ found: true, verified: false, auditContentResidual: true });
        expectValueFree(receipt, [ana.id, bo.id, CONTENT], "E1 view");
      },
    );

    it(
      `[resid-D] sqlite, ${config}, E1 verifiablyDeleteMemory(view): the reason is one constant (same text for another erase with other ids, other text and more entries) and names no count`,
      T,
      async () => {
        const reasons: unknown[] = [];
        for (const [content, extra] of [
          [CONTENT, 0],
          [OTHER_CONTENT, 2],
        ] as const) {
          const opened = await open(config);
          const { ana, view } = await seed(opened, content);
          for (let i = 0; i < extra; i += 1)
            await view.put(input(identityA, `Cy ${i} quotes Ana`, quoting(ana.id, content)));
          const receipt = await verifiablyDeleteMemory(view, ana.id, { verifyAttempts: 1 });
          expect
            .soft(receipt, "RESID-D: the receipt reads verified:true over a live same-org entry")
            .toMatchObject({ found: true, verified: false });
          reasons.push(receipt.auditVerificationReason);
        }
        expect
          .soft(
            typeof reasons[0] === "string" && reasons[0] === reasons[1],
            "the reason differs between two erases (it names an entry, a record or a count)",
          )
          .toBe(true);
      },
    );

    // E2 returns no receipt: the assertion is that no write reaches Bo's entry. Control at every commit.
    it(
      `[resid-D control] sqlite, ${config}, E2 view.delete(redactContent) + redactMemoryOperations(includeLinks): Bo's entry and record are byte-identical`,
      T,
      async () => {
        const opened = await open(config);
        const { ana, bo, view } = await seed(opened);
        const boEntries = entriesOf(await opened.log(), bo.id),
          boLive = await opened.liveOf(bo.id);
        expect(
          await view.delete(ana.id, { redactContent: true }),
          "fixture: the view's delete",
        ).toBe(true);
        await (view as unknown as SqliteMemoryStore).redactMemoryOperations(ana.id, {
          includeLinks: true,
        });
        expect
          .soft(
            entriesOf(await opened.log(), bo.id) === boEntries,
            "E2 through the view wrote Bo's entry",
          )
          .toBe(true);
        expect
          .soft(
            (await opened.liveOf(bo.id)) === boLive,
            "E2 through the view changed Bo's live record",
          )
          .toBe(true);
        expect
          .soft(
            entriesOf(await opened.log(), ana.id).includes(CONTENT),
            "Ana's own entries keep her text",
          )
          .toBe(false);
      },
    );

    // Positive control: the administrator's E1 scrubs a live same-org same-scope peer's entry, so nothing is counted and the receipt verifies.
    it(
      `[resid-D control] sqlite, ${config}, admin E1 verifiablyDeleteMemory(allTenants + actor): a live same-org peer's entry is scrubbed and the receipt verifies`,
      T,
      async () => {
        const opened = await open(config);
        const { ana, bo } = await seed(opened, CONTENT, "edge");
        const receipt = await verifiablyDeleteMemory(administrator(opened.store), ana.id, {
          verifyAttempts: 1,
        });
        const log = await opened.log();
        expect
          .soft(
            entriesOf(log, bo.id).includes(ana.id),
            "the administrator's erase left Ana's id in Bo's entry",
          )
          .toBe(false);
        expect(receipt, "the receipt did not verify after the entry was scrubbed").toMatchObject({
          found: true,
          verified: true,
          auditContentResidual: false,
        });
      },
    );

    // F2 RED (3) stays green: a live OTHER-org record with reused ids (owner, scope) that names the erased id is not counted and not written.
    for (const via of ["view", "admin"] as const) {
      it(
        `[resid-D control, F2 (3)] sqlite, ${config}, E1 as ${via}: a live org-b record with reused ids that names the erased id and holds its text does not flip the receipt and keeps its entries`,
        T,
        async () => {
          const opened = await open(config);
          const ana = await opened.view(identityA).put(input(identityA, CONTENT));
          const boB = await opened
            .view(identityB)
            .put(input(identityB, "Bo of org-b", quoting(ana.id, CONTENT)));
          const bEntries = entriesOf(await opened.log(), boB.id),
            bLive = await opened.liveOf(boB.id);
          expect(bEntries, "fixture: the org-b entry names Ana's id").toContain(ana.id);
          const receipt =
            via === "view"
              ? await verifiablyDeleteMemory(opened.view(identityA), ana.id, { verifyAttempts: 1 })
              : await verifiablyDeleteMemory(administrator(opened.store), ana.id, {
                  verifyAttempts: 1,
                });
          expect
            .soft(
              entriesOf(await opened.log(), boB.id) === bEntries,
              "the erase wrote the org-b record's entry",
            )
            .toBe(true);
          expect
            .soft((await opened.liveOf(boB.id)) === bLive, "the erase changed the org-b record")
            .toBe(true);
          expect
            .soft(receipt, "an org-b record with reused ids changed the receipt")
            .toMatchObject({ found: true, verified: true, auditContentResidual: false });
        },
      );
    }

    it(
      `[resid-D] sqlite, ${config}, E1 view: a live org-b record beside the live org-a entry neither hides the residual nor is written`,
      T,
      async () => {
        const opened = await open(config);
        const { ana, bo, view } = await seed(opened);
        const boB = await opened
          .view(identityB)
          .put(input(identityB, "Bo of org-b", quoting(ana.id, CONTENT)));
        const aEntries = entriesOf(await opened.log(), bo.id),
          bEntries = entriesOf(await opened.log(), boB.id);
        const receipt = await verifiablyDeleteMemory(view, ana.id, { verifyAttempts: 1 });
        const log = await opened.log();
        expect
          .soft(entriesOf(log, bo.id) === aEntries, "the erase through the view wrote Bo's entry")
          .toBe(true);
        expect
          .soft(
            entriesOf(log, boB.id) === bEntries,
            "the erase through the view wrote the org-b entry",
          )
          .toBe(true);
        expect
          .soft(receipt, "RESID-D: the receipt reads verified:true over a live same-org entry")
          .toMatchObject({ found: true, verified: false, auditContentResidual: true });
      },
    );
  }
});
