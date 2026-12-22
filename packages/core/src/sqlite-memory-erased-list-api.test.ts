import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileMemoryStore, exportPortableMemoryBundle, importPortableMemoryBundle, verifiablyDeleteMemory, type MemorySnapshotBundle } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// The erased-id list's own surface: erasedIds, recordErasedIds, forgetErasedIds, allowErased, an erase of an id with no live record,
// the tenant scope, the message shape shared with the file store, and what the list holds. The names are synthetic.

const ADMIN = { userId: "platform-admin" } as const;
const REFUSED = /Memory restore refused: 1 record id\(s\) were erased from this store/;

async function scratch<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-erased-api-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
async function filesContaining(dir: string, token: string): Promise<string[]> {
  const hits: string[] = [];
  for (const name of await readdir(dir)) if ((await readFile(join(dir, name))).includes(Buffer.from(token))) hits.push(name);
  return hits;
}
const put = (store: SqliteMemoryStore, content: string, extra: Record<string, unknown> = {}) =>
  store.put({ scope: "agent", kind: "semantic", agentId: "a1", content, tags: [], importance: 0.5, ...extra });
const exported = async (store: SqliteMemoryStore): Promise<MemorySnapshotBundle> => JSON.parse(JSON.stringify(await store.exportSnapshot({ includeOperations: false })));

describe("SqliteMemoryStore erased-id list surface", () => {
  it("lists an id when a redacting delete erases it, and not for a plain delete", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
      const plain = await put(store, "Bo keeps a plain note");
      const erased = await put(store, "Ana keeps ERASURE_CANARY_2");
      expect(await store.delete(plain.id)).toBe(true);
      expect(await store.erasedIds()).toEqual([]);
      expect(await store.delete(erased.id, { redactContent: true })).toBe(true);
      expect(await store.erasedIds()).toEqual([erased.id]);
      store.close();
      expect(await (await SqliteMemoryStore.open(join(dir, "mem.db"))).erasedIds()).toEqual([erased.id]);
    });
  });

  it("holds no record text: the list has the id, the organization and the time only", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
      const ana = await put(store, "Ana keeps ERASURE_CANARY_3", { tags: ["ERASURE_CANARY_4"] });
      await verifiablyDeleteMemory(store, ana.id);
      const db = (store as unknown as { db: { prepare(sql: string): { all(): Array<Record<string, unknown>> } } }).db;
      expect(db.prepare("PRAGMA table_info(omega_memory_erased_ids)").all().map((column) => column.name)).toEqual(["id", "org_id", "any_tenant", "erased_at"]);
      store.close();
      expect(await filesContaining(dir, "ERASURE_CANARY_3")).toEqual([]);
      expect(await filesContaining(dir, "ERASURE_CANARY_4")).toEqual([]);
    });
  });

  it("allowErased restores the record and takes its id off the list", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
      const ana = await put(store, "Ana keeps a note");
      const before = await exported(store);
      await store.delete(ana.id, { redactContent: true });
      await expect(store.restoreSnapshot(before)).rejects.toThrow(REFUSED);
      await store.restoreSnapshot(before, { allowErased: true });
      expect((await store.list()).map((record) => record.id)).toEqual([ana.id]);
      expect(await store.erasedIds()).toEqual([]);
      await store.restoreSnapshot(before); // off the list: a plain restore goes through
      store.close();
    });
  });

  it("an inherited allowErased does not lift the refusal", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
      const ana = await put(store, "Ana keeps a note");
      const before = await exported(store);
      await store.delete(ana.id, { redactContent: true });
      const inherited = Object.create({ allowErased: true }) as Record<string, unknown>;
      await expect(store.restoreSnapshot(before, inherited)).rejects.toThrow(REFUSED);
      expect(await store.list()).toEqual([]);
      store.close();
    });
  });

  it("forgetErasedIds takes an id off the list and a later restore goes through; recordErasedIds adds one", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
      const ana = await put(store, "Ana keeps a note");
      const bo = await put(store, "Bo keeps a note");
      const before = await exported(store);
      await store.delete(ana.id, { redactContent: true });
      await store.forgetErasedIds([ana.id, "mem-unlisted"]);
      expect(await store.erasedIds()).toEqual([]);
      await store.restoreSnapshot(before);
      expect((await store.list()).map((record) => record.id).sort()).toEqual([ana.id, bo.id].sort());
      await store.recordErasedIds([bo.id, "mem-gone", "mem-gone"]); // a live id is not listed: its own export and restore would refuse it
      expect(await store.erasedIds()).toEqual(["mem-gone"]);
      await expect(store.recordErasedIds("mem-gone" as unknown as string[])).rejects.toThrow(/^recordErasedIds takes an array of non-empty record id strings\.$/);
      await expect(store.forgetErasedIds([""])).rejects.toThrow(/^forgetErasedIds takes an array of non-empty record id strings\.$/);
      store.close();
    });
  });

  it("an erase of an id that has no live record lists it for a call that names no tenant, and not for a tenant's own call", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"), { tenancy: "multi-tenant" });
      const ana = await store.put({ scope: "user", orgId: "acme", ownerId: "ana", content: "Ana keeps a note", tags: [], importance: 0.5 });
      const before = await exported(store);
      expect(await store.delete(ana.id, { allTenants: true, actor: ADMIN })).toBe(true); // deleted earlier, with no erase: not listed
      expect(await store.erasedIds()).toEqual([]);
      expect(await store.delete(ana.id, { identity: { orgId: "acme", ownerId: "ana" }, redactContent: true })).toBe(false); // a tenant's own call: it owns no record of this id, so it lists nothing
      expect(await store.erasedIds()).toEqual([]);
      expect(await store.delete(ana.id, { allTenants: true, actor: ADMIN, redactContent: true })).toBe(false); // the administrator's erase of an id already gone
      expect(await store.erasedIds()).toEqual([ana.id]);
      await expect(store.restoreSnapshot(before, { actor: ADMIN })).rejects.toThrow(REFUSED);
      expect(await store.list(undefined, { allTenants: true })).toEqual([]);
      store.close();
    });
  });

  it("a record erased in one organization blocks the same id filed under another, through a portable import too (r4: the id alone decides)", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"), { tenancy: "multi-tenant" });
      const ana = await store.put({ scope: "user", orgId: "acme", ownerId: "ana", content: "Ana keeps a note", tags: [], importance: 0.5 });
      await store.delete(ana.id, { allTenants: true, actor: ADMIN, redactContent: true });
      const record = (org: string) => ({ ...ana, orgId: org });
      const acme = JSON.parse(JSON.stringify(exportPortableMemoryBundle([record("acme")], { exporterId: "erased-list-api" })));
      const globex = JSON.parse(JSON.stringify(exportPortableMemoryBundle([record("globex")], { exporterId: "erased-list-api" })));
      expect(await store.erasedRecordIdsAmong([record("acme")])).toEqual([ana.id]);
      expect(await store.erasedRecordIdsAmong([record("globex")])).toEqual([ana.id]); // an orgId edit does not dodge the guard
      expect((await importPortableMemoryBundle(acme, store)).refused).toBe(true);
      const result = await importPortableMemoryBundle(globex, store);
      expect([result.refused, result.imported]).toEqual([true, 0]);
      expect(await store.list(undefined, { allTenants: true })).toEqual([]);
      store.close();
    });
  });

  it("an allowErased import leaves the list as it is: the import writes new ids, so no listed id comes back", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"), { tenancy: "multi-tenant" });
      const ana = await store.put({ scope: "user", orgId: "acme", ownerId: "ana", content: "Ana keeps a note", tags: [], importance: 0.5 });
      const before = JSON.parse(JSON.stringify(await store.exportSnapshot({ includeOperations: false }))) as MemorySnapshotBundle;
      await store.delete(ana.id, { allTenants: true, actor: ADMIN, redactContent: true });
      const portable = JSON.parse(JSON.stringify(exportPortableMemoryBundle([ana], { exporterId: "erased-list-api" })));
      expect((await importPortableMemoryBundle(portable, store, { allowErased: true })).refused).toBe(false);
      expect(await store.erasedIds()).toEqual([ana.id]);
      await expect(store.restoreSnapshot(before, { actor: ADMIN })).rejects.toThrow(REFUSED);
      store.close();
    });
  });

  it("a single-org store matches on the id alone, whatever organization the bundle names", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
      const ana = await store.put({ scope: "user", orgId: "acme", ownerId: "ana", content: "Ana keeps a note", tags: [], importance: 0.5 });
      const before = await exported(store);
      await store.delete(ana.id, { redactContent: true });
      const moved: MemorySnapshotBundle = { ...before, records: before.records.map((record) => ({ ...record, orgId: "globex" })) };
      await expect(store.restoreSnapshot(moved, { actor: ADMIN, allowFingerprintMismatch: true, allowOrgRehome: true })).rejects.toThrow(REFUSED);
      expect(await store.list()).toEqual([]);
      store.close();
    });
  });

  it("a restore of a bundle that no longer holds the erased record keeps its text out of the log, the snapshot entries and the links", { timeout: 60_000 }, async () => { // v3.8h: the C4 change reverted (lead steer, fi-security C4 ruling): RED at 85a9be6d. OPEN, packages/memory/src (writer H2, review R-3): after a plain delete the erase guard places no id, so the ERASE leaves the record's own entries; the restore lands none (v3.8h R-9 fix)
    for (const replaceOperations of [false, true]) {
      await scratch(async (dir) => {
        const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
        const keep = await put(store, "Bo keeps a plain note");
        const ana = await put(store, "Ana keeps ERASURE_CANARY_5");
        const link = await store.createLink({ sourceId: keep.id, targetId: ana.id, kind: "supports", label: "ERASURE_CANARY_6" });
        await store.delete(ana.id); // a plain delete: the log still holds the record
        const bundle: MemorySnapshotBundle = JSON.parse(JSON.stringify(await store.exportSnapshot()));
        expect(JSON.stringify(bundle)).toContain("ERASURE_CANARY_5");
        expect(bundle.records.map((record) => record.id)).toEqual([keep.id]);
        await store.delete(ana.id, { redactContent: true }); // the erase of an id with no live record lists it
        await store.redactMemoryOperations(ana.id, { includeLinks: true });
        expect(await store.erasedIds()).toEqual([ana.id]);
        await store.restoreSnapshot({ ...bundle, links: [{ ...link, id: "link-erased" }, ...bundle.links] }, { replaceOperations, allowFingerprintMismatch: true });
        const log = JSON.stringify(await store.listOperations());
        expect([log.includes("ERASURE_CANARY_5"), log.includes("ERASURE_CANARY_6"), (await store.listLinks()).length]).toEqual([false, false, 0]);
        store.close();
        expect(await filesContaining(dir, "ERASURE_CANARY_5")).toEqual([]);
        expect(await filesContaining(dir, "ERASURE_CANARY_6")).toEqual([]);
      });
    }
  });

  it("erases a record whose held organization is not a string, for every organization", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
      const ana = await put(store, "Ana keeps a note");
      const db = (store as unknown as { db: { prepare(sql: string): { run(...params: unknown[]): unknown; all(): Array<Record<string, unknown>> } } }).db;
      db.prepare("UPDATE omega_memory SET record_json = json_set(record_json, '$.orgId', json('{\"o\":\"x\"}'))").run();
      expect(await store.delete(ana.id, { redactContent: true })).toBe(true);
      expect(db.prepare("SELECT org_id, any_tenant FROM omega_memory_erased_ids").all()).toEqual([{ org_id: "", any_tenant: 1 }]);
      store.close();
    });
  });

  it("a repeated erase of an id that is already listed writes no second log entry", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
      const ana = await put(store, "Ana keeps a note");
      await store.delete(ana.id, { redactContent: true });
      const entries = async () => (await store.listOperations()).filter((entry) => entry.kind === "record.delete").length;
      const once = await entries();
      expect(await store.delete(ana.id, { redactContent: true })).toBe(false);
      expect(await entries()).toBe(once);
      expect(await store.erasedIds()).toEqual([ana.id]);
      const db = (store as unknown as { db: { prepare(sql: string): { all(): Array<Record<string, unknown>> } } }).db;
      expect(db.prepare("SELECT any_tenant FROM omega_memory_erased_ids").all()).toEqual([{ any_tenant: 0 }]);
      store.close();
    });
  });

  it("reads redactContent once: the erased list and the log entry agree", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
      const ana = await put(store, "Ana keeps ERASURE_CANARY_7");
      let reads = 0;
      const options = { get redactContent() { reads += 1; return reads > 1; } };
      await store.delete(ana.id, options);
      const log = JSON.stringify(await store.listOperations());
      expect([reads, (await store.erasedIds()).length === 1, log.includes("ERASURE_CANARY_7") && !log.includes("beforeSha256")]).toEqual([1, false, true]); // one read, answered false: no erase, no redaction
      store.close();
    });
  });

  it("refuses with the file store's error type and message shape", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const sqlite = await SqliteMemoryStore.open(join(dir, "mem.db"));
      const file = new FileMemoryStore(join(dir, "memory.json"), { embedder: null, lexical: false });
      const refusal = async (store: SqliteMemoryStore | FileMemoryStore): Promise<Error> => {
        const record = await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: "Ana keeps a note", tags: [], importance: 0.5 });
        const before = JSON.parse(JSON.stringify(await store.exportSnapshot({ includeOperations: false }))) as MemorySnapshotBundle;
        await store.delete(record.id, { redactContent: true });
        const error = await store.restoreSnapshot(before).then(() => undefined, (cause: unknown) => cause);
        expect(error).toBeInstanceOf(Error);
        return new Error((error as Error).message.replace(record.id, "<id>"), { cause: (error as Error).constructor.name });
      };
      const [fromSqlite, fromFile] = [await refusal(sqlite), await refusal(file)];
      expect(fromSqlite.message).toBe(fromFile.message);
      expect(fromSqlite.cause).toBe(fromFile.cause);
      expect(fromSqlite.message).toBe("Memory restore refused: 1 record id(s) were erased from this store (<id>); nothing was restored. Pass allowErased: true to bring them back on purpose.");
      sqlite.close();
    });
  });

  it("an id that is not a primitive is refused before the database is read", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
      await expect(store.recordErasedIds([{ toJSON: () => "mem-1" } as unknown as string])).rejects.toThrow(/^A memory recordErasedIds compares its record id as a string; it was given an object\.$/);
      await expect(store.forgetErasedIds([new String("mem-1") as unknown as string])).rejects.toThrow(/^A memory forgetErasedIds compares its record id as a string; it was given an object\.$/);
      expect(await store.erasedIds()).toEqual([]);
      store.close();
    });
  });
});
