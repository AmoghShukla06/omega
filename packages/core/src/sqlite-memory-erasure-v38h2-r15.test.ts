import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createTenantScopedMemoryStore,
  verifiablyDeleteMemory,
  type MemoryStore,
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.8 writer H2: review #18314's R-1 and R-5 cells and the LEAD STEER (2)(i) cell on core SQLite (fi-security c88774ea; the 21:25:17Z ruling).
// Evidence class: deterministic fixtures through public entry points (SqliteMemoryStore put, delete, exportSnapshot, restoreSnapshot,
// importPortableState, verifiablyDeleteMemory, createTenantScopedMemoryStore). No model, no network. Synthetic canaries.
// MEASURED HERE ONLY: the SQLite store's code is writer H's (sqlite.ts). The guard SQLite calls for its rows is @omega/memory's
// (erasureEntryWriteGuard, erasureSnapshotEntryWritable), so the R-1 cells read H2's memory change; R-5 needs SQLite's restore to note the ids
// whose holder it replaces ("omegaRestoreRelanded" on its snapshot.restore row's metadata), which is a sqlite.ts change: those cells run only with
// H2_SQLITE_MEASURE=1 (they fail until writer H's restore notes the ids). SQLite has no importPortableState: the (2)(i) copy lands by a restore.

const BTEXT = "Bo ZZV38H2_SQLITE_CANARY org-b note";
const ATEXT = "Ana ZZV38H2_SQLITE_ORGA note";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const PLACE = {
  scope: "session" as const,
  ownerId: "owner-u",
  workspaceId: "ws-a",
  agentId: "agent-a",
  sessionId: "session-p",
};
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
async function opened(): Promise<SqliteMemoryStore> {
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69v38h2-sqlite-"));
  dirs.push(dir);
  const store = await SqliteMemoryStore.open(join(dir, "mem.db"), { tenancy: "multi-tenant" });
  stores.push(store);
  return store;
}
const anaOf = (id: string) => {
  const now = new Date().toISOString();
  return {
    id,
    orgId: "org-a",
    ...PLACE,
    content: ATEXT,
    tags: [],
    importance: 0.5,
    metadata: {},
    createdAt: now,
    updatedAt: now,
  };
};
const boCopies = async (store: SqliteMemoryStore) =>
  new Map(
    (await store.listOperations({ allTenants: true } as never))
      .filter((op) => JSON.stringify(op).includes(BTEXT))
      .map((op) => [op.id, JSON.stringify(op)]),
  );
const via = (store: SqliteMemoryStore, how: "erase-admin" | "erase-view") =>
  how === "erase-admin"
    ? administrator(store)
    : createTenantScopedMemoryStore(
        store as unknown as MemoryStore,
        { ...PLACE, orgId: "org-a" } as never,
        { tenancy: "multi-tenant" } as never,
      );

describe("R-1 on SQLite (v3.8 H2): an embedded own entry in a snapshot.* row with no organization is unproven: counted, never written", () => {
  for (const roundTrip of [false, true])
    for (const how of ["erase-admin", "erase-view"] as const) {
      it(`r1 sqlite RED [Bo org-b put X, plain delete, restore of the store's export with org-a Ana under X${roundTrip ? ", then a round trip" : ""}] [${how}]: Bo's copies byte-identical`, async () => {
        const store = await opened();
        const bo = await store.put({
          orgId: "org-b",
          ...PLACE,
          content: BTEXT,
          tags: [],
          importance: 0.5,
        } as never);
        expect(await store.delete(bo.id, { ...admin } as never)).toBe(true);
        const bundle = (await store.exportSnapshot({ ...admin } as never)) as unknown as {
          records: unknown[];
        };
        await store.restoreSnapshot(
          { ...bundle, records: [anaOf(bo.id)] } as never,
          { ...admin, allowFingerprintMismatch: true, allowOrgRehome: true } as never,
        );
        if (roundTrip)
          await store.restoreSnapshot(
            (await store.exportSnapshot({ ...admin } as never)) as never,
            { ...admin } as never,
          );
        const pre = await boCopies(store);
        expect(pre.size, "fixture: the log holds Bo's text").toBeGreaterThan(0);
        const receipt = await verifiablyDeleteMemory(via(store, how), bo.id, FAST);
        const post = await boCopies(store);
        expect
          .soft(
            [...pre].filter(([id, bytes]) => post.get(id) !== bytes).length,
            "an org-a erase wrote an entry holding org-b Bo's text",
          )
          .toBe(0);
        expect
          .soft(receipt.verified && post.size > 0, "verified:true while Bo's text is held")
          .toBe(false);
      });
    }
});

describe("R-5 on SQLite (v3.8 H2): a restore that replaces X's holder in place is a boundary", () => {
  for (const how of ["erase-admin", "erase-view"] as const) {
    it(`r5 sqlite RED (v3.8 H3 item 3: SQLite restore notes omegaRestoreRelanded) [Bo org-b put X, no delete, restore with org-a Ana under X] [${how}]: Bo's put byte-identical, no verified:true`, async () => {
      const store = await opened();
      const bo = await store.put({
        orgId: "org-b",
        ...PLACE,
        content: BTEXT,
        tags: [],
        importance: 0.5,
      } as never);
      const bundle = (await store.exportSnapshot({ ...admin } as never)) as unknown as {
        records: unknown[];
      };
      await store.restoreSnapshot(
        { ...bundle, records: [anaOf(bo.id)] } as never,
        { ...admin, allowFingerprintMismatch: true, allowOrgRehome: true } as never,
      );
      const pre = await boCopies(store);
      expect(pre.size, "fixture: the log holds Bo's text").toBeGreaterThan(0);
      const receipt = await verifiablyDeleteMemory(via(store, how), bo.id, FAST);
      const post = await boCopies(store);
      const written = [...pre].filter(([id, bytes]) => post.get(id) !== bytes).length,
        verifiedWhileHeldOrWritten = receipt.verified && (post.size > 0 || written > 0);
      if (process.env.H2_SQLITE_TABLE)
        console.log(
          `R5_SQLITE\t${how}\twritten=${written}/${pre.size}\tverified=${receipt.verified}`,
        );
      expect
        .soft(
          written,
          "an org-a erase wrote Bo's org-b entry (sqlite.ts restore notes no swapped holder: writer H)",
        )
        .toBe(0);
      expect
        .soft(
          verifiedWhileHeldOrWritten,
          "verified:true after a cross-org write or while Bo's text is held",
        )
        .toBe(false);
    });
  }
});

describe("LEAD STEER (2)(i) on SQLite (v3.8 H2): an org-b copy of the erased id imported after the erase is counted", () => {
  for (const how of ["erase-admin", "erase-view"] as const) {
    it(`steer2i sqlite RED [${how}]: a later verify reads verified:false`, async () => {
      const store = await opened(),
        at = "2026-11-27T00:00:00.000Z";
      const ana = await store.put({
        orgId: "org-a",
        ...PLACE,
        content: ATEXT,
        tags: [],
        importance: 0.5,
      } as never);
      expect(
        (await verifiablyDeleteMemory(via(store, how), ana.id, FAST)).verified,
        "fixture: Ana's erase is complete",
      ).toBe(true);
      const bundle = (await store.exportSnapshot({ ...admin } as never)) as unknown as {
        operations: unknown[];
      };
      await store.restoreSnapshot(
        {
          ...bundle,
          operations: [
            ...bundle.operations,
            {
              id: "memop_h2_sqlite_copy",
              kind: "snapshot.create",
              createdAt: at,
              after: { records: [{ ...anaOf(ana.id), orgId: "org-b", ownerId: "owner-b" }] },
            },
          ],
        } as never,
        { ...admin, replaceOperations: true, allowFingerprintMismatch: true } as never,
      );
      const landed = JSON.stringify(
        await store.listOperations({ allTenants: true } as never),
      ).includes(ATEXT); // writer H's restore (d4aee3c0) reduces a listed id's carried entries: then nothing lands
      expect(
        !landed || !(await verifiablyDeleteMemory(via(store, how), ana.id, FAST)).verified,
        "verified:true while a copy of the erased text is held",
      ).toBe(true);
    });
  }
});
