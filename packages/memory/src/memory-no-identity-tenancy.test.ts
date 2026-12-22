/**
 * Calls with no identity follow the store's tenancy.
 * A `list` or `delete` whose options hold no `identity` key (no options, `{}`, or options holding only `actor`,
 * `redactContent` or `allTenants: false`):
 *
 * - `"single-org"` (the default): is the local store administrator's, as before. `list` returns every record and `delete`
 *   removes any id.
 * - `"multi-tenant"`: throws `MemoryIdentityRequiredError` (`MEMORY_IDENTITY_REQUIRED`) before the store is read. The
 *   platform administrator says so with `allTenants: true`: on `list` in either mode and on every store (no store records
 *   a read, so no actor), on `delete` with an `actor`, on a store whose operation log records it (unchanged).
 *
 * Covered: the gate's helpers; the in-memory, file and SQLite-vector stores; every backend driver built by its own
 * constructor (its service stubbed, `loadAll()` counted, so "before the store is read" is observable); the stores' own
 * administrator methods, which still read every record; the tenant view, which always acts for its identity; the empty
 * identities the docs name (L1); the local drivers' `open`, which checks the tenancy before it
 * opens anything (L3's class, FAISS included); `checkMemoryDurability`, which runs after a write and so reads as the
 * administrator on every store; and the `resolveMemoryTenancy` message (I1).
 */
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  AzureAISearchMemoryStore,
  CassandraMemoryStore,
  ChromaMemoryStore,
  DatabricksVectorSearchMemoryStore,
  ElasticMemoryStore,
  FaissMemoryStore,
  FalkorDbMemoryStore,
  FileMemoryStore,
  InMemoryMemoryStore,
  KuzuLocalMemoryStore,
  KuzuMemoryStore,
  LanceDbMemoryStore,
  MemgraphMemoryStore,
  MilvusMemoryStore,
  MochowMemoryStore,
  MongoDbMemoryStore,
  MySqlMemoryStore,
  Neo4jMemoryStore,
  NeptuneAnalyticsMemoryStore,
  NeptuneMemoryStore,
  OpenSearchMemoryStore,
  PgVectorMemoryStore,
  PineconeMemoryStore,
  QdrantMemoryStore,
  RedisMemoryStore,
  S3VectorsMemoryStore,
  SqliteVectorMemoryStore,
  TurbopufferMemoryStore,
  UpstashVectorMemoryStore,
  WeaviateMemoryStore,
  checkMemoryDurability,
  createMemoryRecord,
  createTenantScopedMemoryStore,
  explainMemoryRecall,
  exportPortableMemoryBundleFromStore,
  memoryAuditedDeleteCall,
  memoryCallerList,
  memoryCallerMayDelete,
  memoryCallerMayDeleteId,
  MemoryIdentityRequiredError,
  planOperationalLessonSweep,
  purgeExpired,
  recordOperationalLesson,
  resolveMemoryTenancy,
  sweepLegacyOperationalLessons,
  verifiablyDeleteMemory,
  type MemoryDeleteOptions,
  type MemoryListOptions,
  type MemoryRecord,
  type MemoryScopeIdentity,
  type MemoryStore,
  type MemoryStoreEmbeddingOptions,
  type MemoryTenancy,
  memorySnapshotBundleFingerprint,
  type MemorySnapshotBundle
} from "./index.js";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
async function scratchDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-no-identity-"));
  dirs.push(dir);
  return dir;
}

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const base = { tags: ["no-identity"], importance: 0.5 };
const CORPUS: Readonly<Record<string, RecordInput>> = {
  ADA_ACME: { ...base, scope: "user", ownerId: "ada", orgId: "acme", content: "ADA-ACME user note" },
  ADA_GLOBEX: { ...base, scope: "user", ownerId: "ada", orgId: "globex", content: "ADA-GLOBEX user note" },
  ADA_NO_ORG: { ...base, scope: "user", ownerId: "ada", content: "ADA-NO-ORG user note" },
  BOT_ACME: { ...base, scope: "agent", agentId: "bot", orgId: "acme", content: "BOT-ACME agent lesson" },
  ACME_ORG: { ...base, scope: "org", orgId: "acme", content: "ACME org note" },
  SHARED: { ...base, scope: "global", content: "SHARED handbook" }
};
const ALL = Object.values(CORPUS).map((input) => input.content).sort();
const TENANCIES: readonly MemoryTenancy[] = ["single-org", "multi-tenant"];
const ACTOR = { userId: "dpo@platform" };
const ADA_ACME: MemoryScopeIdentity = { ownerId: "ada", orgId: "acme" };
/** What ada in acme sees: her acme note, her note that names no org, acme's org note and the shared handbook. */
const ADA_SEES = ["ACME org note", "ADA-ACME user note", "ADA-NO-ORG user note", "SHARED handbook"];

/** Options with no `identity` key: each is the administrator's call in a single-org store, and refused in a multi-tenant one. */
const NO_IDENTITY_LISTS: ReadonlyArray<readonly [string, MemoryListOptions | undefined]> = [
  ["no options", undefined],
  ["{}", {}],
  ["allTenants: false", { allTenants: false }]
];
const NO_IDENTITY_DELETES: ReadonlyArray<readonly [string, MemoryDeleteOptions | undefined]> = [
  ["no options", undefined],
  ["{}", {}],
  ["only an actor", { actor: ACTOR }],
  ["only redactContent", { redactContent: true }],
  ["allTenants: false", { allTenants: false, actor: ACTOR }]
];
/** Identities that name no organization and no id below it: an identity all the same, so never refused for want of one. */
const EMPTY_IDENTITIES: ReadonlyArray<readonly [string, MemoryListOptions]> = [
  ["identity {}", { identity: {} }],
  ["identity undefined", { identity: undefined }],
  ["identity null", { identity: null as unknown as MemoryScopeIdentity }],
  ['identity { orgId: "" }', { identity: { orgId: "" } }],
  ["identity { orgId: null }", { identity: { orgId: null } as unknown as MemoryScopeIdentity }]
];

const contents = (records: readonly MemoryRecord[]): string[] => records.map((record) => record.content).sort();
/** What `call` threw (`undefined` when it returned). */
function thrown(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  return undefined;
}
const RECORDS: readonly MemoryRecord[] = Object.values(CORPUS).map((input) => createMemoryRecord(input));
const refused = { code: "MEMORY_IDENTITY_REQUIRED" } as const;

describe("the gate: memoryCallerList and the delete helpers", () => {
  it("memoryCallerList: a call with no identity is the administrator's in single-org, and refused before load in multi-tenant", async () => {
    for (const [label, options] of NO_IDENTITY_LISTS) {
      let loads = 0;
      const load = () => {
        loads += 1;
        return [...RECORDS];
      };
      expect(contents(await memoryCallerList(options, load)), `${label}: left out`).toEqual(ALL);
      expect(contents(await memoryCallerList(options, load, "single-org")), label).toEqual(ALL);
      expect(loads, label).toBe(2);
      const error = await memoryCallerList(options, load, "multi-tenant").then(
        () => undefined,
        (caught: unknown) => caught
      );
      expect(error, label).toBeInstanceOf(MemoryIdentityRequiredError);
      expect(error, label).toMatchObject({ ...refused, name: "MemoryIdentityRequiredError", operation: "list" });
      expect(loads, `${label}: refused before load`).toBe(2);
    }
  });

  it("memoryCallerList: allTenants: true is the administrator's in both modes; with an identity, the identity filters as without it", async () => {
    for (const tenancy of TENANCIES) {
      expect(contents(await memoryCallerList({ allTenants: true }, () => [...RECORDS], tenancy)), tenancy).toEqual(ALL);
      const asAda = contents(await memoryCallerList({ identity: ADA_ACME }, () => [...RECORDS], tenancy));
      expect(asAda, tenancy).toEqual(ADA_SEES);
      expect(contents(await memoryCallerList({ identity: ADA_ACME, allTenants: true }, () => [...RECORDS], tenancy)), tenancy).toEqual(asAda);
      // An identity that names no id: an empty identity in single-org, which sees the shared record only; refused in
      // multi-tenant (ruling d), unless the administrator's allTenants: true makes it a filter.
      for (const [label, options] of EMPTY_IDENTITIES) {
        const answer = memoryCallerList(options, () => [...RECORDS], tenancy);
        if (tenancy === "single-org") expect(contents(await answer), `${tenancy} ${label}`).toEqual(["SHARED handbook"]);
        else await expect(answer, `${tenancy} ${label}`).rejects.toMatchObject({ ...refused, operation: "list" });
        expect(contents(await memoryCallerList({ ...options, allTenants: true }, () => [...RECORDS], tenancy)), `${tenancy} ${label} allTenants`).toEqual(["SHARED handbook"]);
      }
    }
  });

  it("memoryCallerList: an allTenants that is not a boolean throws a TypeError in both modes, before load", async () => {
    for (const tenancy of TENANCIES) {
      for (const value of ["true", 1, null, {}]) {
        let loads = 0;
        const call = memoryCallerList({ allTenants: value as unknown as boolean }, () => {
          loads += 1;
          return [...RECORDS];
        }, tenancy);
        await expect(call, `${tenancy} ${JSON.stringify(value)}`).rejects.toThrow(TypeError);
        expect(loads).toBe(0);
      }
    }
    await expect(memoryCallerList({ allTenants: {} as unknown as boolean }, () => [])).rejects.toThrow(/it was given an object/);
  });

  it("memoryCallerList reads the options once: a getter cannot pass the check with an identity and the filter with none", async () => {
    let identityReads = 0, allTenantsReads = 0;
    const options = {
      get identity(): MemoryScopeIdentity | undefined {
        identityReads += 1;
        return identityReads === 1 ? ADA_ACME : undefined;
      },
      get allTenants(): boolean {
        allTenantsReads += 1;
        return false;
      }
    };
    expect(contents(await memoryCallerList(options, () => [...RECORDS], "multi-tenant"))).toEqual(ADA_SEES);
    expect([identityReads, allTenantsReads]).toEqual([1, 1]);
  });

  it("memoryCallerMayDelete(Id) and memoryAuditedDeleteCall: no identity is true (single-org) or MemoryIdentityRequiredError (multi-tenant), loading nothing", async () => {
    const record = RECORDS[0]!;
    for (const [label, options] of NO_IDENTITY_DELETES) {
      expect(memoryCallerMayDelete(record, options), label).toBe(true);
      expect(memoryCallerMayDelete(undefined, options, "single-org"), label).toBe(true);
      expect(() => memoryCallerMayDelete(record, options, "multi-tenant"), label).toThrow(MemoryIdentityRequiredError);
      expect(thrown(() => memoryAuditedDeleteCall(options, "multi-tenant")), label).toMatchObject({ ...refused, operation: "delete" });
      let loads = 0;
      const load = async () => {
        loads += 1;
        return [...RECORDS];
      };
      expect(await memoryCallerMayDeleteId(record.id, options, load, "single-org"), label).toBe(true);
      await expect(memoryCallerMayDeleteId(record.id, options, load, "multi-tenant"), label).rejects.toMatchObject(refused);
      expect(loads, label).toBe(0);
    }
    // The administrator's call in multi-tenant: allTenants: true with an actor, on a store with an operation log.
    expect(memoryAuditedDeleteCall({ allTenants: true, actor: ACTOR }, "multi-tenant")).toMatchObject({ identity: undefined, acrossTenants: true });
    expect(thrown(() => memoryAuditedDeleteCall({ allTenants: true }, "multi-tenant"))).toMatchObject({ code: "MEMORY_SCOPE" });
    // A driver's helper does not take allTenants: on a store with no operation log, the multi-tenant administrator has no delete.
    await expect(memoryCallerMayDeleteId(record.id, { allTenants: true, actor: ACTOR }, async () => [...RECORDS], "multi-tenant")).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
  });

  it("the error says whom the call may act for, and resolveMemoryTenancy's says 'an object' (I1)", () => {
    expect(new MemoryIdentityRequiredError("list").message).toMatch(/list acts for an identity.*allTenants: true\.$/);
    expect(new MemoryIdentityRequiredError("delete").message).toMatch(/allTenants: true with an actor, on a store that keeps an operation log\.$/);
    expect(() => resolveMemoryTenancy({})).toThrow(/it was given an object\.$/);
    expect(() => resolveMemoryTenancy([])).toThrow(/it was given an object\.$/);
    expect(() => resolveMemoryTenancy(1)).toThrow(/it was given a number\.$/);
    expect(() => resolveMemoryTenancy(true)).toThrow(/it was given a boolean\.$/);
    expect(() => resolveMemoryTenancy(null)).toThrow(/it was given null\.$/);
    expect(() => resolveMemoryTenancy("multi")).toThrow(/it was given "multi"\.$/);
  });
});

/** A real store whose reads are counted: `reads()` is how many times it read its records. */
interface RealStore {
  readonly name: string;
  readonly logged: boolean;
  create(tenancy: MemoryTenancy | undefined): Promise<{ readonly store: MemoryStore; reads(): number }>;
}
const NO_LEGS = { embedder: null, lexical: null } as const;
/** Counts each call of `method` on `target` (own or inherited), passing it through. */
function countCalls(target: object, method: string): () => number {
  let calls = 0;
  const holder = target as Record<string, unknown>;
  const original = holder[method] as (...args: unknown[]) => unknown;
  holder[method] = function (this: unknown, ...args: unknown[]) {
    calls += 1;
    return original.apply(this, args);
  };
  return () => calls;
}
const REAL: readonly RealStore[] = [
  {
    name: "in-memory",
    logged: true,
    async create(tenancy) {
      const store = new InMemoryMemoryStore({ ...NO_LEGS, ...(tenancy ? { tenancy } : {}) });
      const records = (store as unknown as { records: Map<string, MemoryRecord> }).records;
      const values = countCalls(records, "values"), get = countCalls(records, "get");
      return { store, reads: () => values() + get() };
    }
  },
  {
    name: "file",
    logged: true,
    async create(tenancy) {
      const store = new FileMemoryStore(path.join(await scratchDir(), "memory.json"), { ...NO_LEGS, ...(tenancy ? { tenancy } : {}) });
      return { store, reads: countCalls(store, "load") };
    }
  },
  {
    name: "sqlite-vector",
    logged: false,
    async create(tenancy) {
      const store = await SqliteVectorMemoryStore.open(path.join(await scratchDir(), "memory.db"), { ...NO_LEGS, ...(tenancy ? { tenancy } : {}) });
      return { store, reads: countCalls(store, "loadAll") };
    }
  }
];
/**
 * A `multi-tenant` store's `put` refuses a record that names no `orgId`, so a corpus holding such records is
 * seeded as the platform administrator: on a `multi-tenant` store each record is minted as `put` mints it, then written with
 * the store's exact write (`putExact`, the drivers) or one snapshot restore (the in-memory, file and SQLite stores).
 */
async function putAllAsAdministrator(store: MemoryStore, inputs: ReadonlyArray<Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">>): Promise<MemoryRecord[]> {
  const written: MemoryRecord[] = [];
  if ((store as { readonly tenancy?: unknown }).tenancy !== "multi-tenant") {
    for (const input of inputs) written.push(await store.put(input));
    return written;
  }
  const records = inputs.map((input) => createMemoryRecord(input));
  const exact = (store as { putExact?: (given: MemoryRecord) => Promise<MemoryRecord> }).putExact;
  if (typeof exact === "function") {
    for (const record of records) written.push(await exact.call(store, record));
    return written;
  }
  const snapshots = store as unknown as { exportSnapshot(): Promise<MemorySnapshotBundle>; restoreSnapshot(bundle: MemorySnapshotBundle): Promise<unknown> };
  const bundle = await snapshots.exportSnapshot();
  const all = [...bundle.records, ...records];
  // A restore places records in the organizations they name only from a bundle whose sha256-v3
  // fingerprint covers each orgId, so the administrator's seed is sealed as one.
  const sealed = { ...bundle, records: all, fingerprintVersion: "sha256-v3" as const };
  await snapshots.restoreSnapshot({ ...sealed, fingerprint: memorySnapshotBundleFingerprint(sealed) });
  return records;
}

async function seed(store: MemoryStore): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  const written = await putAllAsAdministrator(store, Object.values(CORPUS));
  Object.keys(CORPUS).forEach((key, index) => (ids[key] = written[index]!.id));
  return ids;
}
type Logged = MemoryStore & { listOperations(): Promise<Array<{ kind: string; actorUserId?: string; metadata?: unknown }>> };

describe.each(REAL)("the $name store", (real) => {
  it("single-org (left out or given): a list or delete with no identity is the administrator's, as before", async () => {
    for (const tenancy of [undefined, "single-org"] as const) {
      for (const [label, options] of NO_IDENTITY_LISTS) {
        const { store } = await real.create(tenancy);
        await seed(store);
        expect(contents(await store.list(undefined, options)), `${tenancy} ${label}`).toEqual(ALL);
        expect(contents(await store.list("user", options)), `${tenancy} ${label}`).toEqual(["ADA-ACME user note", "ADA-GLOBEX user note", "ADA-NO-ORG user note"]);
      }
      for (const [label, options] of NO_IDENTITY_DELETES) {
        const { store } = await real.create(tenancy);
        const ids = await seed(store);
        expect(await store.delete(ids["ADA_GLOBEX"]!, options), `${tenancy} ${label}`).toBe(true);
        expect(await store.delete(ids["SHARED"]!, options), `${tenancy} ${label}`).toBe(true);
        expect(await store.delete("mem_does_not_exist", options), `${tenancy} ${label}`).toBe(false);
        expect(contents(await store.list()), `${tenancy} ${label}`).toEqual(ALL.filter((text) => text !== "ADA-GLOBEX user note" && text !== "SHARED handbook"));
      }
    }
  }, 60_000);

  it("multi-tenant: a list or delete with no identity throws MemoryIdentityRequiredError before the store is read, and changes nothing", async () => {
    const { store, reads } = await real.create("multi-tenant");
    const ids = await seed(store);
    const before = contents(await store.list(undefined, { allTenants: true }));
    const operations = real.logged ? (await (store as Logged).listOperations()).length : 0;
    const readsBefore = reads();
    for (const [label, options] of NO_IDENTITY_LISTS) {
      for (const scope of [undefined, "user", "global"] as const) {
        await expect(store.list(scope, options), `${label} ${scope}`).rejects.toMatchObject({ ...refused, operation: "list" });
      }
    }
    for (const [label, options] of NO_IDENTITY_DELETES) {
      for (const id of [ids["ADA_GLOBEX"]!, ids["SHARED"]!, ids["ADA_NO_ORG"]!, "mem_does_not_exist"]) {
        await expect(store.delete(id, options), `${label} ${id}`).rejects.toMatchObject({ ...refused, operation: "delete" });
      }
    }
    expect(reads() - readsBefore, "nothing was read").toBe(0);
    expect(contents(await store.list(undefined, { allTenants: true }))).toEqual(before);
    if (real.logged) expect((await (store as Logged).listOperations()).length, "no log entry").toBe(operations);
  });

  it("multi-tenant: the administrator lists with allTenants: true, and deletes with it and an actor where an operation log records it", async () => {
    const { store } = await real.create("multi-tenant");
    const ids = await seed(store);
    expect(contents(await store.list(undefined, { allTenants: true }))).toEqual(ALL);
    expect(contents(await store.list("org", { allTenants: true }))).toEqual(["ACME org note"]);
    expect(contents(await store.list(undefined, { identity: ADA_ACME, allTenants: true }))).toEqual(contents(await store.list(undefined, { identity: ADA_ACME })));
    if (!real.logged) {
      await expect(store.delete(ids["SHARED"]!, { allTenants: true, actor: ACTOR })).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
      expect(contents(await store.list(undefined, { allTenants: true }))).toEqual(ALL);
      return;
    }
    expect(await store.delete(ids["SHARED"]!, { allTenants: true, actor: ACTOR })).toBe(true);
    expect(await store.delete(ids["ADA_NO_ORG"]!, { allTenants: true, actor: ACTOR })).toBe(true);
    const entries = (await (store as Logged).listOperations()).filter((entry) => entry.kind === "record.delete");
    expect(entries).toHaveLength(2);
    for (const entry of entries) expect(entry).toMatchObject({ actorUserId: "dpo@platform", metadata: { allTenants: true, deletedCount: 1 } });
  });

  it("multi-tenant: a call that names an identity is unchanged: ada in acme lists what she sees and deletes her own", async () => {
    const { store } = await real.create("multi-tenant");
    const ids = await seed(store);
    expect(contents(await store.list(undefined, { identity: ADA_ACME }))).toEqual(ADA_SEES);
    expect(await store.delete(ids["ADA_NO_ORG"]!, { identity: ADA_ACME })).toBe(false);
    expect(await store.delete(ids["ADA_ACME"]!, { identity: ADA_ACME })).toBe(true);
  });

  it("both modes: an identity that names no id (L1: {}, undefined, null, { orgId: '' }, { orgId: null }) sees the shared record and deletes nothing in single-org; multi-tenant refuses it (ruling d)", async () => {
    for (const tenancy of TENANCIES) {
      const { store } = await real.create(tenancy);
      const ids = await seed(store);
      for (const [label, options] of EMPTY_IDENTITIES) {
        if (tenancy === "multi-tenant") {
          await expect(store.list(undefined, options), `${tenancy} ${label}`).rejects.toMatchObject({ ...refused, operation: "list" });
          for (const id of Object.values(ids)) {
            await expect(store.delete(id, options), `${tenancy} ${label}`).rejects.toMatchObject({ ...refused, operation: "delete" });
          }
          continue;
        }
        expect(contents(await store.list(undefined, options)), `${tenancy} ${label}`).toEqual(["SHARED handbook"]);
        for (const id of Object.values(ids)) {
          expect(await store.delete(id, options), `${tenancy} ${label}`).toBe(false);
        }
      }
      // An identity naming an id below the organization but no orgId: accepted (single-org), MemoryScopeError (multi-tenant).
      const ada = store.delete(ids["ADA_NO_ORG"]!, { identity: { ownerId: "ada" } });
      if (tenancy === "single-org") expect(await ada).toBe(true);
      else await expect(ada).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
    }
  });
});

type SnapshotStore = InMemoryMemoryStore | FileMemoryStore;
describe.each(REAL.filter((real) => real.name !== "sqlite-vector"))("multi-tenant on the $name store: its own administrator methods still read every record", (real) => {
  it("exportSnapshot, project, snapshot and restoreSnapshot", async () => {
    const { store } = await real.create("multi-tenant");
    await seed(store);
    const owned = store as SnapshotStore;
    const bundle = await owned.exportSnapshot();
    expect(contents(bundle.records)).toEqual(ALL);
    const ids = bundle.records.map((record) => record.id).sort();
    expect((await owned.project()).nodes.filter((node) => node.kind === "record").map((node) => node.id).sort()).toEqual(ids);
    expect((await owned.snapshot()).records.map((ref) => ref.id).sort()).toEqual(ids);
    await owned.restoreSnapshot(bundle);
    expect(contents(await store.list(undefined, { allTenants: true }))).toEqual(ALL);
  });
});

describe("a library function that calls list or delete with no identity is refused by a multi-tenant store, before it writes", () => {
  it("verifiablyDeleteMemory, purgeExpired, exportPortableMemoryBundleFromStore, explainMemoryRecall, recordOperationalLesson and the lesson sweep; a single-org handle to the same file runs them", async () => {
    const file = path.join(await scratchDir(), "memory.json");
    const multi = new FileMemoryStore(file, { ...NO_LEGS, tenancy: "multi-tenant" });
    const ids = await seed(multi);
    const bytes = await readFile(file, "utf8");
    const calls: ReadonlyArray<readonly [string, () => Promise<unknown>]> = [
      ["verifiablyDeleteMemory", () => verifiablyDeleteMemory(multi, ids["SHARED"]!)],
      ["purgeExpired", () => purgeExpired(multi, { apply: true })],
      ["recordOperationalLesson", () => recordOperationalLesson(multi, { content: "AVOID: retrying a refused delete", tags: [], importance: 0.5, agentId: "bot" })],
      ["explainMemoryRecall", () => explainMemoryRecall(multi, { text: "ada", scopes: ["user"], ownerId: "ada", orgId: "acme" })],
      ["planOperationalLessonSweep", () => planOperationalLessonSweep(multi)],
      ["sweepLegacyOperationalLessons", () => sweepLegacyOperationalLessons(multi, { fallbackAgentId: "bot" })],
      ["exportPortableMemoryBundleFromStore", () => exportPortableMemoryBundleFromStore(multi, { exporterId: "test" })]
    ];
    for (const [name, call] of calls) await expect(call(), name).rejects.toMatchObject(refused);
    expect(await readFile(file, "utf8"), "the file is unchanged").toBe(bytes);
    // The administrator's handle: the same file opened single-org.
    const single = new FileMemoryStore(file, NO_LEGS);
    expect(await verifiablyDeleteMemory(single, ids["SHARED"]!, { verifyAttempts: 1 })).toMatchObject({ found: true, deleted: true, verified: false }); // v3.8b (V5; fi-security 0537f419 and 7d30adbf (1)): the store holds records with an orgId, so the org-less SHARED copy the administrator's restore logged is of an organization that cannot be proven: left and counted, not written
    expect((await recordOperationalLesson(single, { content: "AVOID: retrying a refused delete", tags: [], importance: 0.5, agentId: "bot" })).outcome).toBe("stored");
  });
});

/**
 * A driver's service: any use of it is counted and throws, so a call the gate let through is seen to reach it whether the
 * driver lets the error out or not.
 */
function service(): { readonly handle: never; readonly uses: { count: number } } {
  const uses = { count: 0 };
  const reached = (): never => {
    uses.count += 1;
    throw new Error("service reached");
  };
  const target: () => void = function stub() {};
  const handle = new Proxy(target, { get: (_t, key) => (key === "then" ? undefined : reached), apply: reached, construct: reached }) as never;
  return { handle, uses };
}
type Build = (options: MemoryStoreEmbeddingOptions, s: ReturnType<typeof service>) => MemoryStore;
const make = (driver: unknown, ...before: unknown[]) => (o: MemoryStoreEmbeddingOptions, s: ReturnType<typeof service>, ...after: unknown[]) =>
  new (driver as new (...a: unknown[]) => MemoryStore)(...before, s.handle, o, ...after);
const DRIVERS: ReadonlyArray<readonly [string, Build]> = [
  ["azure-ai-search", make(AzureAISearchMemoryStore)],
  ["cassandra", make(CassandraMemoryStore)],
  ["chroma", make(ChromaMemoryStore)],
  ["databricks-vector-search", make(DatabricksVectorSearchMemoryStore)],
  ["elasticsearch", make(ElasticMemoryStore)],
  ["faiss", make(FaissMemoryStore, "/nonexistent/faiss.json")],
  ["falkordb", make(FalkorDbMemoryStore)],
  ["kuzu (server)", make(KuzuMemoryStore)],
  ["kuzu (embedded)", (o, s) => make(KuzuLocalMemoryStore, "/nonexistent/kuzu")(o, s, undefined)],
  ["lancedb", (o, s) => make(LanceDbMemoryStore)(o, s, false)],
  ["memgraph", make(MemgraphMemoryStore)],
  ["milvus", make(MilvusMemoryStore)],
  ["mochow", make(MochowMemoryStore)],
  ["mongodb", make(MongoDbMemoryStore)],
  ["mysql", make(MySqlMemoryStore)],
  ["neo4j", make(Neo4jMemoryStore)],
  ["neptune-analytics", make(NeptuneAnalyticsMemoryStore)],
  ["neptune", make(NeptuneMemoryStore)],
  ["pgvector (and supabase, which opens it)", make(PgVectorMemoryStore)],
  ["pinecone", make(PineconeMemoryStore)],
  ["qdrant", make(QdrantMemoryStore)],
  ["redis (and valkey)", make(RedisMemoryStore)],
  ["s3-vectors", make(S3VectorsMemoryStore)],
  ["sqlite-vector", (o, s) => make(SqliteVectorMemoryStore)(o, s, false)],
  ["turbopuffer", make(TurbopufferMemoryStore)],
  ["upstash-vector", make(UpstashVectorMemoryStore)],
  ["weaviate", make(WeaviateMemoryStore)],
  ["opensearch (its Elasticsearch store's)", (o, s) => new (OpenSearchMemoryStore as unknown as new (...a: unknown[]) => MemoryStore)(make(ElasticMemoryStore)(o, s), "2.19.0")]
];

/**
 * A driver built by its constructor, its `loadAll()` answering the corpus and counted; OpenSearch's is its inner store's.
 * pgvector lists with one query of its own, so its client answers that query (counted as a read) and counts any other use.
 */
function driverStore(build: Build, tenancy: MemoryTenancy) {
  const backend = service();
  const store = build({ tenancy }, backend);
  const reads = { count: 0 };
  const reader = (store as unknown as { inner?: Record<string, unknown> }).inner ?? (store as unknown as Record<string, unknown>);
  reader["loadAll"] = async () => {
    reads.count += 1;
    return RECORDS.map((record) => ({ ...record }));
  };
  if (store instanceof PgVectorMemoryStore) {
    reader["client"] = {
      query: async (sql: string, payload: unknown) => {
        if (!sql.includes("json_agg(record ORDER BY seq)")) {
          backend.uses.count += 1;
          throw new Error("service reached");
        }
        reads.count += 1;
        const scope = Array.isArray(payload) ? payload[0] : undefined;
        return RECORDS.filter((record) => scope === undefined || record.scope === scope).map((record) => ({ ...record }));
      }
    };
  }
  return { store, reads, backend };
}

describe.each(TENANCIES)("%s: a list or delete with no identity on every backend driver, built by its constructor", (tenancy) => {
  it.each(DRIVERS)("%s", async (_name, build) => {
    for (const [label, options] of NO_IDENTITY_LISTS) {
      const { store, reads, backend } = driverStore(build, tenancy);
      const answer = store.list(undefined, options);
      if (tenancy === "multi-tenant") {
        await expect(answer, label).rejects.toMatchObject({ ...refused, operation: "list" });
        expect([reads.count, backend.uses.count], `${label}: nothing read`).toEqual([0, 0]);
      } else {
        expect(contents(await answer), label).toEqual(ALL);
        expect(reads.count, label).toBe(1);
      }
    }
    for (const [label, options] of NO_IDENTITY_DELETES) {
      const { store, reads, backend } = driverStore(build, tenancy);
      const outcome = await store.delete(RECORDS[0]!.id, options).then(
        (deleted) => `resolved ${deleted}`,
        (error: { code?: unknown; message?: unknown }) => (error.code === "MEMORY_IDENTITY_REQUIRED" ? "refused" : "threw")
      );
      if (tenancy === "multi-tenant") {
        expect(outcome, label).toBe("refused");
        expect([reads.count, backend.uses.count], `${label}: nothing read`).toEqual([0, 0]);
      } else {
        // The administrator's delete goes on into the driver, which reaches its service or throws for want of one.
        expect(backend.uses.count > 0 || outcome === "threw" ? "admitted" : outcome, label).toBe("admitted");
      }
    }
  });
});

describe.each(TENANCIES)("%s: the administrator on every backend driver", (tenancy) => {
  it.each(DRIVERS)("%s: lists with allTenants: true; its delete has no operation log, so allTenants is refused", async (_name, build) => {
    const { store, reads, backend } = driverStore(build, tenancy);
    expect(contents(await store.list(undefined, { allTenants: true }))).toEqual(ALL);
    expect(contents(await store.list(undefined, { identity: ADA_ACME, allTenants: true }))).toEqual(ADA_SEES);
    const readsBefore = reads.count;
    await expect(store.delete(RECORDS[0]!.id, { allTenants: true, actor: ACTOR })).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
    expect([reads.count - readsBefore, backend.uses.count]).toEqual([0, 0]);
  });
});

/**
 * `checkMemoryDurability` runs after a write (`memoryTools`' remember, the chat's remember tools), so a refusal there
 * would come after the record is stored (the r3 verification's H1). It reads as the administrator,
 * `list(undefined, { allTenants: true })`, the read it made before the third ruling, and returns only whether the id is
 * in the store. The file store answers from its own disk read and lists nothing.
 */
describe.each(TENANCIES)("%s: checkMemoryDurability answers on every store, reading with allTenants: true", (tenancy) => {
  it.each(REAL.map((real) => [real.name, real] as const))("%s", async (_name, real) => {
    const { store } = await real.create(tenancy);
    const ids = await seed(store);
    const listed: unknown[] = [];
    const list = store.list.bind(store);
    (store as unknown as Record<string, unknown>)["list"] = (...args: Parameters<MemoryStore["list"]>) => {
      listed.push(args);
      return list(...args);
    };
    const checkedAgainst = real.name === "file" ? "disk" : "in-memory";
    expect(await checkMemoryDurability(store, ids["ADA_GLOBEX"]!)).toEqual({ durable: true, checkedAgainst });
    expect(await checkMemoryDurability(store, "mem_does_not_exist")).toEqual({ durable: false, checkedAgainst });
    expect(listed).toEqual(real.name === "file" ? [] : [[undefined, { allTenants: true }], [undefined, { allTenants: true }]]);
  });

  it.each(DRIVERS)("%s", async (_name, build) => {
    const { store, reads, backend } = driverStore(build, tenancy);
    expect(await checkMemoryDurability(store, RECORDS[0]!.id)).toEqual({ durable: true, checkedAgainst: "in-memory" });
    expect(await checkMemoryDurability(store, "mem_does_not_exist")).toEqual({ durable: false, checkedAgainst: "in-memory" });
    expect([reads.count, backend.uses.count]).toEqual([2, 0]);
  });
});

describe.each(TENANCIES)("%s: search: a query naming no id sees only the global record in single-org, and is refused in multi-tenant (ruling d)", (tenancy) => {
  it.each(REAL.map((real) => [real.name, real] as const))("%s", async (_name, real) => {
    const { store } = await real.create(tenancy);
    await seed(store);
    const scopes = ["user", "agent", "org", "global"] as const;
    const anonymous = store.search({ text: "note lesson handbook", scopes: [...scopes], limit: 20 });
    if (tenancy === "single-org") expect(contents((await anonymous).map((result) => result.record))).toEqual(["SHARED handbook"]);
    else await expect(anonymous).rejects.toMatchObject({ ...refused, operation: "search" });
    expect(contents((await store.search({ text: "note lesson handbook", scopes: [...scopes], limit: 20, ...ADA_ACME })).map((result) => result.record))).toEqual(ADA_SEES);
  });
});

describe("the tenant view over a multi-tenant store acts for its identity on every call", () => {
  it.each(REAL.map((real) => [real.name, real] as const))("%s", async (_name, real) => {
    const { store } = await real.create("multi-tenant");
    const ids = await seed(store);
    const calls: Array<{ readonly method: string; readonly hasIdentity: boolean }> = [];
    for (const method of ["list", "delete"] as const) {
      const original = store[method].bind(store) as (...args: unknown[]) => Promise<unknown>;
      (store as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
        const options = args[1] as object | undefined;
        calls.push({ method, hasIdentity: options !== undefined && options !== null && "identity" in options });
        return original(...args);
      };
    }
    const view = createTenantScopedMemoryStore(store, ADA_ACME);
    expect(contents(await view.list())).toEqual(ADA_SEES);
    // A view lists for its identity whatever the options: allTenants does not widen it.
    expect(contents(await view.list(undefined, { allTenants: true }))).toEqual(ADA_SEES);
    expect(await view.delete(ids["ADA_NO_ORG"]!)).toBe(false);
    expect(await view.delete(ids["ADA_ACME"]!)).toBe(true);
    expect(await view.delete("mem_does_not_exist")).toBe(false);
    // An empty identity's view names no tenant: a multi-tenant view refuses its list and delete (ruling d), reading nothing.
    for (const identity of [{}, { orgId: "" }] as MemoryScopeIdentity[]) {
      const empty = createTenantScopedMemoryStore(store, identity);
      await expect(empty.list()).rejects.toMatchObject({ ...refused, operation: "list" });
      await expect(empty.delete(ids["SHARED"]!)).rejects.toMatchObject({ ...refused, operation: "delete" });
    }
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((call) => !call.hasIdentity), "a call with no identity").toEqual([]);
  });
});

describe("a local driver's open checks the tenancy before it opens anything (L3's class)", () => {
  it("sqlite-vector creates no database file for an unknown tenancy", async () => {
    const file = path.join(await scratchDir(), "vector.db");
    await expect(SqliteVectorMemoryStore.open(file, { tenancy: "hosted" as MemoryTenancy })).rejects.toThrow(/single-org" or "multi-tenant/);
    await expect(stat(file)).rejects.toThrow(/ENOENT/);
  });

  it("LanceDB and Kuzu (embedded) load no engine for an unknown tenancy", async () => {
    let loads = 0;
    const loadModule = async () => {
      loads += 1;
      throw new Error("engine loaded");
    };
    const dir = await scratchDir();
    await expect(LanceDbMemoryStore.open(path.join(dir, "lance"), { tenancy: "hosted" as MemoryTenancy, loadModule } as never)).rejects.toThrow(TypeError);
    await expect(KuzuLocalMemoryStore.open(path.join(dir, "kuzu"), { tenancy: "hosted" as MemoryTenancy, loadModule } as never)).rejects.toThrow(TypeError);
    expect(loads).toBe(0);
  });

  it("FAISS loads no engine and writes no sidecar for an unknown tenancy (the r3 verification's L1)", async () => {
    let loads = 0;
    const loadModule = async () => {
      loads += 1;
      throw new Error("engine loaded");
    };
    const sidecar = path.join(await scratchDir(), "faiss.json");
    await expect(FaissMemoryStore.open(sidecar, { tenancy: "hosted" as MemoryTenancy, loadModule } as never)).rejects.toThrow(TypeError);
    expect(loads).toBe(0);
    await expect(stat(sidecar)).rejects.toThrow(/ENOENT/);
  });

  it("the file store checks it first too: a corrupt file is not read for an unknown tenancy or a refused call", async () => {
    const file = path.join(await scratchDir(), "memory.json");
    await writeFile(file, "{ not json");
    expect(() => new FileMemoryStore(file, { tenancy: "hosted" as MemoryTenancy })).toThrow(TypeError);
    const store = new FileMemoryStore(file, { tenancy: "multi-tenant" });
    await expect(store.list()).rejects.toMatchObject(refused);
    await expect(store.delete("mem_x")).rejects.toMatchObject(refused);
    expect(await readFile(file, "utf8")).toBe("{ not json");
  });
});
