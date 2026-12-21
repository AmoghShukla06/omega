import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { MemorySnapshotBundle } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// Erased-sweep r4 (P2-3, P2-1). The erase's sweep of the log and of the snapshot entries covers only the listed ids that hold no live
// record: a live record whose id sits on the erased list (a legacy or hand-edited list row, or an id erased under another organization and
// re-homed) keeps its snapshot-embedded content and its record.* log rows when an unrelated record is erased. And a pre-erase bundle that
// carries the erased record's log entry leaves none of that content in the log after it is restored over the erase. Synthetic names.

const ADMIN = { userId: "platform-admin" } as const;
const ANA = "Ana keeps ERASURE_CANARY_SWEEP_ANA";
const LIVE = "Lee keeps LIVE_RECORD_SWEEP_R4";
const BO = "Bo keeps BO_PLAIN_SWEEP_R4";

type Db = { prepare(sql: string): { run(...values: unknown[]): unknown; all(...values: unknown[]): unknown[] } };
const dbOf = (store: SqliteMemoryStore): Db => (store as unknown as { db: Db }).db;
type Tenancy = "single-org" | "multi-tenant";
const ORGS: Record<Tenancy, { live: string | undefined; ana: string | undefined; listed: string }> = {
  "single-org": { live: undefined, ana: undefined, listed: "" },
  "multi-tenant": { live: "globex", ana: "acme", listed: "acme" }
};

async function scratch<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-erased-sweep-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("an erase sweeps only the listed ids that hold no live record (erased-sweep r4, P2-3)", () => {
  for (const tenancy of ["single-org", "multi-tenant"] as const) {
    it(`${tenancy}: a live record whose id is on the list keeps its snapshot content and log rows when an unrelated record is erased`, { timeout: 60_000 }, async () => {
      await scratch(async (dir) => {
        const orgs = ORGS[tenancy];
        const store = await SqliteMemoryStore.open(join(dir, "mem.db"), { tenancy });
        const live = await store.put({ scope: "user", ...(orgs.live !== undefined ? { orgId: orgs.live } : {}), ownerId: "lee", content: LIVE, tags: ["live-tag-r4"], importance: 0.5 });
        const multi = tenancy === "multi-tenant", scope = multi ? { allTenants: true } : {};
        await store.snapshot(multi ? { allTenants: true, actor: ADMIN } : {}); // a snapshot.create entry with the live record's version ref
        await store.restoreSnapshot(await store.exportSnapshot(multi ? { allTenants: true, actor: ADMIN } : {}), multi ? { actor: ADMIN, allowFingerprintMismatch: true } : {}); // a snapshot.restore entry that embeds the live record's content
        const ana = await store.put({ scope: "user", ...(orgs.ana !== undefined ? { orgId: orgs.ana } : {}), ownerId: "ana", content: ANA, tags: [], importance: 0.5 });
        const before = untouchedRows(store, ana.id);
        expect(before.some((row) => row.kind === "snapshot.create" && row.json.includes("live-tag-r4"))).toBe(true); // the fixture: a snapshot entry refers to the live record
        expect(before.some((row) => row.kind.startsWith("snapshot.") && row.json.includes(LIVE))).toBe(true); // and one embeds its content
        expect(before.some((row) => row.kind === "record.put" && row.memoryId === live.id && row.json.includes(LIVE))).toBe(true);
        dbOf(store).prepare("INSERT INTO omega_memory_erased_ids (id, org_id, any_tenant, erased_at) VALUES (?, ?, 0, ?)").run(live.id, orgs.listed, "2026-01-01T00:00:00.000Z"); // a legacy or re-homed list row for a live id

        expect(await store.delete(ana.id, { ...scope, actor: ADMIN, redactContent: true })).toBe(true);
        await store.redactMemoryOperations(ana.id, multi ? { allTenants: true } : undefined);

        const after = untouchedRows(store, ana.id);
        expect(after.some((row) => row.kind === "snapshot.restore" && row.json.includes(LIVE))).toBe(true); // the snapshot entry keeps the live record's content
        expect(after.find((row) => row.memoryId === live.id && row.kind === "record.put")?.json).toContain(LIVE); // and its put row keeps its audit payload
        expect(after.some((row) => row.kind === "snapshot.create" && row.json.includes("live-tag-r4"))).toBe(true); // and a snapshot ref keeps the record's version data
        expect(after).toEqual(before); // byte-identical: the unrelated erase did not rewrite the live record's rows
        expect((await store.list(undefined, multi ? { allTenants: true } : undefined)).find((record) => record.id === live.id)?.content).toBe(LIVE);
        expect(JSON.stringify(await store.listOperations(undefined, multi ? { allTenants: true } : undefined))).not.toContain("ERASURE_CANARY_SWEEP_ANA");
        store.close();
      });
    });
  }

  it("guard: a listed id with no live record is still swept (digest-only rows and snapshot refs) by an unrelated erase", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
      const ana = await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: ANA, tags: [], importance: 0.5 });
      const goneId = "mem-erased-earlier-sweep";
      dbOf(store).prepare("INSERT INTO omega_memory_erased_ids (id, org_id, any_tenant, erased_at) VALUES (?, '', 0, ?)").run(goneId, "2026-01-01T00:00:00.000Z"); // erased by an earlier release: listed, no live record
      const insert = dbOf(store).prepare("INSERT INTO omega_memory_operations (id, kind, created_at, actor_agent_id, actor_user_id, memory_id, block_id, link_id, before_json, after_json, metadata_json) VALUES (?, ?, ?, NULL, NULL, ?, NULL, NULL, ?, ?, ?)");
      insert.run("legacy-sweep-put", "record.put", "2026-01-01T00:00:00.000Z", goneId, null, null, JSON.stringify({ redacted: true, afterSha256: "ab".repeat(32), metadataSha256: "cd".repeat(32) }));
      insert.run("legacy-sweep-ref", "snapshot.create", "2026-01-01T00:00:00.000Z", null, null, JSON.stringify({ records: [{ id: goneId, tags: ["gone-tag-sweep-r4"], fingerprint: "0badf00d" }] }), null);
      expect(await store.delete(ana.id, { actor: ADMIN, redactContent: true })).toBe(true);
      await store.redactMemoryOperations(ana.id);
      const raw = JSON.stringify(dbOf(store).prepare("SELECT before_json, after_json, metadata_json FROM omega_memory_operations WHERE id IN ('legacy-sweep-put', 'legacy-sweep-ref')").all());
      expect(raw).not.toContain("ab".repeat(32));
      // v3.8 fold (item 2), 0537f419 V5 + f3235d83 (ruling 1): the listed id holds no place in this store, so its snapshot-held copy is
      // unattributable: the erase leaves the snapshot ref byte-identical (counted), where an earlier release rewrote it.
      expect(JSON.stringify(dbOf(store).prepare("SELECT after_json FROM omega_memory_operations WHERE id = 'legacy-sweep-ref'").all())).toBe(JSON.stringify([{ after_json: JSON.stringify({ records: [{ id: goneId, tags: ["gone-tag-sweep-r4"], fingerprint: "0badf00d" }] }) }]));
      store.close();
    });
  });
});

describe("a stale pre-erase bundle restored over an erase leaves no content of the erased record in the log (erased-sweep r4, P2-1)", () => {
  for (const replaceOperations of [true, false]) {
    it(`a scoped bundle that carries Ana's put entry, restored with replaceOperations ${replaceOperations}`, { timeout: 60_000 }, async () => {
      await scratch(async (dir) => {
        const file = join(dir, "mem.db");
        const store = await SqliteMemoryStore.open(file, { tenancy: "multi-tenant" });
        const ana = await store.put({ scope: "user", orgId: "acme", ownerId: "ana", content: ANA, tags: [], importance: 0.5 });
        await store.put({ scope: "user", orgId: "globex", ownerId: "bo", content: BO, tags: [], importance: 0.5 });
        const scoped: MemorySnapshotBundle = await store.exportSnapshot({ ownerId: "bo", allTenants: true, actor: ADMIN });
        expect(scoped.records.map((record) => record.orgId)).toEqual(["globex"]); // the bundle holds Bo's record only
        expect(JSON.stringify(scoped.operations)).not.toContain("ERASURE_CANARY_SWEEP_ANA"); // a scoped export carries no entry of Ana's record
        expect((scoped.erasedIds ?? []).length).toBe(0); // a scoped bundle carries no erased list
        const anaEntries = (await store.listOperations(undefined, { allTenants: true })).filter((entry) => entry.memoryId === ana.id);
        const bundle: MemorySnapshotBundle = { ...scoped, operations: [...scoped.operations, ...anaEntries] }; // the stale bundle a scoped export at 31df9088 wrote: Ana's put entry in its log
        expect(JSON.stringify(bundle.operations)).toContain("ERASURE_CANARY_SWEEP_ANA");

        expect(await store.delete(ana.id, { allTenants: true, actor: ADMIN, redactContent: true })).toBe(true);
        await store.redactMemoryOperations(ana.id, { allTenants: true });
        expect(JSON.stringify(await store.listOperations(undefined, { allTenants: true }))).not.toContain("ERASURE_CANARY_SWEEP_ANA");

        await store.restoreSnapshot(bundle, { actor: ADMIN, replaceOperations, allowFingerprintMismatch: true, allowOrgRehome: true });
        expect(JSON.stringify(await store.listOperations(undefined, { allTenants: true }))).not.toContain("ERASURE_CANARY_SWEEP_ANA");
        store.close();
        expect(await rawBytes(file)).not.toContain("ERASURE_CANARY_SWEEP_ANA");
      });
    });
  }
});

/** The rows no erase of `erasedId` may change: every operation row that holds none of that record, as id, kind, memory id and every JSON column. */
function untouchedRows(store: SqliteMemoryStore, erasedId: string): { id: unknown; kind: string; memoryId: unknown; json: string }[] {
  return dbOf(store).prepare("SELECT id, kind, memory_id, before_json, after_json, metadata_json FROM omega_memory_operations ORDER BY id").all()
    .map((raw) => raw as Record<string, unknown>)
    .map((row) => ({ id: row.id, kind: String(row.kind), memoryId: row.memory_id, json: JSON.stringify([row.before_json, row.after_json, row.metadata_json]) }))
    .filter((row) => !row.json.includes(erasedId) && !row.json.includes("ERASURE_CANARY_SWEEP_ANA") && row.memoryId !== erasedId);
}

/** The bytes of the database and its write-ahead files, as one latin1 string a needle can be searched in. */
async function rawBytes(file: string): Promise<string> {
  const parts: Buffer[] = [];
  for (const name of [file, `${file}-wal`, `${file}-shm`]) if (existsSync(name)) parts.push(await readFile(name));
  return Buffer.concat(parts).toString("latin1");
}
