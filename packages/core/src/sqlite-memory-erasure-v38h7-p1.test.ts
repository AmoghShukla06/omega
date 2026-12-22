import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createTenantScopedMemoryStore,
  FileMemoryStore,
  supportsMemoryOperationRedaction,
  verifiablyDeleteMemory,
  type MemoryStore,
  type MemoryTenancy,
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.8 writer H7, delta review #18710 P-1 (fi-security 854904c1: P2 REGRESSION vs REL, the O-1 class; a fix, not a disclosure): on a
// SqliteMemoryStore (single-org, org-less user scope), Bo and Ana put THROUGH A TENANT VIEW, the administrator's exportSnapshot, the view's plain
// delete of Ana, then view.redactMemoryOperations(Ana) or verifiablyDeleteMemory(view, Ana), then the administrator's redactMemoryOperations(Ana) and
// verifiablyDeleteMemory(store, Ana) gave verified:false on the first call and on every retry, though no table held the canary (REL: verified:true).
// The view's call lists the id with no place (a tenant view places nothing, H5); H6 noted the own delete's place only for an id that was not listed,
// so the administrator's call scrubbed the own plain delete to a stub and the export's snapshot.create ref of Ana stayed counted. The administrator's
// call (not through a tenant view) notes the own delete's place for a listed id with no live record and no place; the single-org gate and the
// view check stay, and a tenant view's call sets no place.
// Paired negatives stay verified:false with the foreign bytes kept: an organization on the records (the single-org gate off), another org's row
// left after the view's call, a globex row inserted before the view's redaction, a restore-carried foreign delete (older and newest), and a
// multi-tenant store's administrator. Control: File on the same route verifies.
// Evidence class: deterministic fixtures through public entry points (createTenantScopedMemoryStore, put, delete, exportSnapshot, restoreSnapshot,
// redactMemoryOperations, verifiablyDeleteMemory, listOperations); the another-org rows are crafted log rows or crafted bundle entries (the store's
// own state is trusted). No model, no network. Synthetic canaries only.

const CANARY = "ZZV38H7_P1_SQLITE_SYNTH_CANARY";
const FOREIGN = "ZZV38H7_P1_FOREIGN_SYNTH_TEXT";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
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
type ViewErase = "view-redact" | "view-vdm";
type Db = {
  prepare(sql: string): {
    all(...args: unknown[]): unknown[];
    get(...args: unknown[]): unknown;
    run(...args: unknown[]): unknown;
  };
};
const dbOf = (store: SqliteMemoryStore): Db => (store as unknown as { db: Db }).db;
async function open(kind: Kind, tenancy: MemoryTenancy): Promise<SqliteMemoryStore> {
  let store: SqliteMemoryStore;
  if (kind === "sqlite-memory") store = await SqliteMemoryStore.open(":memory:", { tenancy });
  else {
    const dir = await mkdtemp(join(tmpdir(), "omega-ome69v38h7-p1-"));
    dirs.push(dir);
    store = await SqliteMemoryStore.open(join(dir, "mem.db"), { tenancy });
  }
  stores.push(store);
  return store;
}
/** Every row of every table that holds `text`, as `table: row` strings. */
function tablesHolding(store: SqliteMemoryStore, text = CANARY): string[] {
  const db = dbOf(store),
    out: string[] = [];
  for (const { name } of db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as { name: string }[])
    for (const row of db.prepare(`SELECT * FROM "${name}"`).all())
      if (JSON.stringify(row).includes(text)) out.push(`${name}: ${JSON.stringify(row)}`);
  return out;
}
/** Whether the store holds a place for the erased id (a database with no place table, REL's, holds none). */
const placed = (store: SqliteMemoryStore, id: string): boolean =>
  dbOf(store)
    .prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'omega_memory_erased_places'",
    )
    .get() !== undefined &&
  dbOf(store)
    .prepare("SELECT 1 AS present FROM omega_memory_erased_places WHERE id = ?")
    .get(id) !== undefined;
function administrator(store: SqliteMemoryStore): MemoryStore {
  return new Proxy(store as unknown as MemoryStore, {
    get(inner, key) {
      if (key === "list")
        return (scope: Parameters<MemoryStore["list"]>[0]) =>
          inner.list(scope, { allTenants: true } as never);
      if (key === "delete")
        return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) =>
          inner.delete(id, { ...opts, ...admin } as never);
      const value = Reflect.get(inner, key),
        own = Reflect.getOwnPropertyDescriptor(inner, key);
      return typeof value === "function" && own?.configurable !== false ? value.bind(inner) : value;
    },
  });
}
const crafted = (
  id: string,
  memoryId: string,
  kind: string,
  at: string,
  before?: object,
  after?: object,
) => ({
  id,
  kind,
  createdAt: at,
  memoryId,
  ...(before ? { before } : {}),
  ...(after ? { after } : {}),
});

type Variant =
  | "own"
  | "org on the record (single-org gate off)"
  | "another org's row left after the view's call"
  | "a globex row inserted before the view's redaction"
  | "a restore-carried foreign delete, older"
  | "a restore-carried foreign delete, newest"
  | "multi-tenant administrator";

/** The P-1 route: Bo and Ana put through a tenant view; the administrator's export; the view's plain delete; the view's erase; with the variant's residual (a restore-carried delete lands before the view's erase, while the id is not listed); then the administrator's redactMemoryOperations and verifiablyDeleteMemory twice (a retry). */
async function p1Route(kind: Kind, erase: ViewErase, variant: Variant, exported = true) {
  const tenancy: MemoryTenancy =
    variant === "multi-tenant administrator" ? "multi-tenant" : "single-org";
  const store = await open(kind, tenancy);
  const identity =
    variant === "org on the record (single-org gate off)" ||
    variant === "multi-tenant administrator"
      ? { ownerId: "same-user", orgId: "acme" }
      : { ownerId: "same-user" };
  const view = createTenantScopedMemoryStore(store as unknown as MemoryStore, identity, {
    tenancy,
  } as never);
  const input = { scope: "user" as const, ...identity, tags: [] as string[], importance: 0.5 };
  await view.put({ ...input, content: "Bo keeps a plain note" });
  const ana = await view.put({ ...input, content: `Ana keeps ${CANARY}` });
  const globexRecord = (at: string) => ({
    ...input,
    id: ana.id,
    orgId: "globex",
    content: `Ana keeps ${CANARY} ${FOREIGN}`,
    createdAt: at,
    updatedAt: at,
  });
  const older = exported ? await store.exportSnapshot({ ...admin } as never) : undefined;
  expect(await view.delete(ana.id), "fixture: the view's plain delete").toBe(true);
  if (variant === "a globex row inserted before the view's redaction") {
    const at = new Date().toISOString();
    dbOf(store)
      .prepare(
        "INSERT INTO omega_memory_operations (id, kind, created_at, memory_id, after_json) VALUES (?, 'record.put', ?, ?, ?)",
      )
      .run("memop_h7_p1_globex_before", at, ana.id, JSON.stringify(globexRecord(at)));
  }
  if (
    variant === "a restore-carried foreign delete, older" ||
    variant === "a restore-carried foreign delete, newest"
  ) {
    const bundle = (await store.exportSnapshot({ ...admin } as never)) as unknown as {
      operations: Array<Record<string, unknown>>;
    };
    const at = new Date().toISOString(),
      foreign = {
        ...input,
        id: ana.id,
        ownerId: "other-user",
        content: `Ana keeps ${CANARY} ${FOREIGN}`,
        createdAt: at,
        updatedAt: at,
      };
    const entry = crafted(
      "memop_h7_p1_carried_foreign_delete",
      ana.id,
      "record.delete",
      at,
      foreign,
    );
    const operations =
      variant === "a restore-carried foreign delete, newest"
        ? [...bundle.operations, entry]
        : [entry, ...bundle.operations];
    await store.restoreSnapshot(
      { ...bundle, operations } as never,
      { ...admin, replaceOperations: true, allowFingerprintMismatch: true } as never,
    );
  }
  if (erase === "view-redact") {
    if (!supportsMemoryOperationRedaction(view)) throw new Error("redaction capability missing");
    await view.redactMemoryOperations(ana.id);
  } else await verifiablyDeleteMemory(view, ana.id, FAST);
  const viewPlaced = placed(store, ana.id);
  if (variant === "another org's row left after the view's call") {
    const at = new Date().toISOString();
    dbOf(store)
      .prepare(
        "INSERT INTO omega_memory_operations (id, kind, created_at, memory_id, after_json) VALUES (?, 'record.put', ?, ?, ?)",
      )
      .run("memop_h7_p1_globex_after", at, ana.id, JSON.stringify(globexRecord(at)));
  }
  const foreignBefore = tablesHolding(store, FOREIGN);
  const adminStore =
    tenancy === "multi-tenant" ? administrator(store) : (store as unknown as MemoryStore);
  if (tenancy === "single-org") await store.redactMemoryOperations(ana.id);
  else await store.redactMemoryOperations(ana.id, { ...admin } as never);
  const first = await verifiablyDeleteMemory(adminStore, ana.id, FAST);
  const retry = await verifiablyDeleteMemory(adminStore, ana.id, FAST);
  return {
    store,
    anaId: ana.id,
    first,
    retry,
    viewPlaced,
    foreignBefore,
    foreignAfter: tablesHolding(store, FOREIGN),
    older,
  };
}

describe("delta review #18710 P-1 (v3.8 H7) SQLite: a tenant view's plain delete + erase, then the administrator's redact + verifiablyDeleteMemory verifies the own round trip after an export", () => {
  for (const erase of ["view-redact", "view-vdm"] as const) {
    for (const kind of ["sqlite-memory", "sqlite-file"] as const) {
      it(`h7 p1 RED [${kind}] [${erase}] [own route, export first]: verified:true on the first call and on a retry; no table holds the canary`, async () => {
        const { store, first, retry, viewPlaced } = await p1Route(kind, erase, "own");
        expect(viewPlaced, "a tenant view's call set a place").toBe(false);
        expect(tablesHolding(store), "a table holds the canary").toEqual([]);
        expect(first, "the own route, first call").toMatchObject({
          verified: true,
          auditContentResidual: false,
        });
        expect(retry.verified, "the retry").toBe(true);
      });
    }
    it(`h7 p1 control [sqlite-file] [${erase}] [own route, no export]: verified:true`, async () => {
      const { store, first } = await p1Route("sqlite-file", erase, "own", false);
      expect(tablesHolding(store)).toEqual([]);
      expect(first.verified).toBe(true);
    });
    for (const variant of [
      "org on the record (single-org gate off)",
      "multi-tenant administrator",
    ] as const) {
      it(`h7 p1 paired negative [sqlite-file] [${erase}] [${variant}]: stays verified:false (counted) and the view set no place`, async () => {
        const { store, first, retry, viewPlaced } = await p1Route("sqlite-file", erase, variant);
        expect(viewPlaced, "a tenant view's call set a place").toBe(false);
        expect(first.verified).toBe(false);
        expect(retry.verified).toBe(false);
        expect(tablesHolding(store).length, "the counted text was written").toBeGreaterThan(0);
      });
    }
    for (const variant of [
      "another org's row left after the view's call",
      "a globex row inserted before the view's redaction",
      "a restore-carried foreign delete, older",
      "a restore-carried foreign delete, newest",
    ] as const) {
      it(`h7 p1 paired negative [sqlite-file] [${erase}] [${variant}]: stays verified:false and the foreign bytes are kept`, async () => {
        const { first, retry, foreignBefore, foreignAfter } = await p1Route(
          "sqlite-file",
          erase,
          variant,
        );
        expect(foreignBefore.length, "fixture: the foreign row is held").toBeGreaterThan(0);
        expect(foreignAfter, "the administrator's erase wrote the foreign bytes").toEqual(
          foreignBefore,
        );
        expect(first.verified).toBe(false);
        expect(retry.verified).toBe(false);
      });
    }
  }
});

describe("delta review #18710 P-1 control (v3.8 H7): File on the same route verifies", () => {
  for (const erase of ["view-redact", "view-vdm"] as const) {
    it(`h7 p1 control [file single-org] [${erase}]: verified:true; the document holds no canary`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "omega-ome69v38h7-p1-file-"));
      dirs.push(dir);
      const file = join(dir, "memory.json");
      const store = new FileMemoryStore(file, { tenancy: "single-org", encryption: false });
      const identity = { ownerId: "same-user" },
        view = createTenantScopedMemoryStore(store, identity);
      const input = { scope: "user" as const, ...identity, tags: [] as string[], importance: 0.5 };
      await view.put({ ...input, content: "Bo keeps a plain note" });
      const ana = await view.put({ ...input, content: `Ana keeps ${CANARY}` });
      await store.exportSnapshot();
      expect(await view.delete(ana.id)).toBe(true);
      if (erase === "view-redact") {
        if (!supportsMemoryOperationRedaction(view))
          throw new Error("redaction capability missing");
        await view.redactMemoryOperations(ana.id);
      } else await verifiablyDeleteMemory(view, ana.id, FAST);
      await store.redactMemoryOperations(ana.id);
      const first = await verifiablyDeleteMemory(store, ana.id, FAST);
      expect(first.verified).toBe(true);
      expect(
        JSON.stringify(await store.listOperations({ allTenants: true } as never)).includes(CANARY),
      ).toBe(false);
    });
  }
});
