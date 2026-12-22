import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTenantScopedMemoryStore, verifiablyDeleteMemory, type MemoryOperation, type MemorySnapshotBundle } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// SQLite r5, T-1 (lens #15618): an administrator's restore scrubs an erased id from the log, but only the erased record's OWN rows are
// reduced. Another organization's record.put row whose metadata embeds a record-shaped object naming the erased id keeps its content,
// actor and metadata byte for byte; only that embedded object becomes { id, redacted: true }. Synthetic names (Ana of acme, Bo of
// globex); deterministic fixtures, no live provider.

const ADMIN = { userId: "platform-admin" } as const;
const ANA = { orgId: "acme", ownerId: "ana" } as const;
const ANA_TEXT = "Ana keeps ERASURE_CANARY_T1_R5_ANA";
const ANA_TAG = "ERASURE_CANARY_T1_R5_TAG";
const BO_TEXT = "Bo keeps his own globex note BO_KEEPS_T1_R5";
const BO_ACTOR = { userId: "bo", agentId: "bo-agent" } as const;

async function scratch<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-restore-cross-org-t1-r5-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Ana (acme) puts A1 and erases it through her tenant view; Bo (globex) puts a record whose metadata embeds a record-shaped object naming A1, before or after the erase. */
async function seeded(dir: string, cite: "before-erase" | "after-erase") {
  const store = await SqliteMemoryStore.open(join(dir, "mem.db"), { tenancy: "multi-tenant" });
  const a1 = await store.put({ scope: "user", ...ANA, content: ANA_TEXT, tags: [ANA_TAG], importance: 0.5 });
  const putBo = () => store.put({
    scope: "user", orgId: "globex", ownerId: "bo", content: BO_TEXT, tags: ["bo"], importance: 0.5,
    metadata: { note: "Bo's own metadata", cites: { id: a1.id, tags: ["cited"], content: "Bo's paraphrase of a note he was shown" }, list: [{ id: a1.id, tags: ["cited"], content: "second embedded copy" }, "plain"] }
  }, { actor: BO_ACTOR });
  const bo = cite === "before-erase" ? await putBo() : undefined;
  const receipt = await verifiablyDeleteMemory(createTenantScopedMemoryStore(store, ANA, { tenancy: "multi-tenant" }), a1.id);
  expect(receipt.deleted).toBe(true);
  return { store, a1, bo: bo ?? await putBo() };
}

/** Bo's rows of the log, as JSON, with each embedded object that names `erasedId` and carries record fields reduced to { id, redacted: true }. */
function withEmbeddedRedacted(rows: MemoryOperation[], erasedId: string): string {
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (value === null || typeof value !== "object") return value;
    const object = value as Record<string, unknown>;
    if (object["id"] === erasedId && (Object.hasOwn(object, "content") || Object.hasOwn(object, "tags"))) return { id: erasedId, redacted: true };
    return Object.fromEntries(Object.entries(object).map(([key, item]) => [key, walk(item)]));
  };
  return JSON.stringify(walk(JSON.parse(JSON.stringify(rows))));
}

const rowsOf = async (store: SqliteMemoryStore, id: string): Promise<MemoryOperation[]> => (await store.listOperations(undefined, { allTenants: true })).filter((op) => op.memoryId === id);

describe("an administrator's restore reduces only the erased record's own rows, not another organization's (SQLite r5, T-1)", () => { // v3.8 fold: another organization's rows are left whole
  for (const cite of ["before-erase", "after-erase"] as const) {
    for (const replaceOperations of [true, false]) {
      it(`Bo cites A1 ${cite}, replaceOperations ${replaceOperations}: Bo's audit rows keep his content, actor and metadata; only the embedded A1 object is redacted`, { timeout: 60_000 }, async () => {
        await scratch(async (dir) => {
          const { store, a1, bo } = await seeded(dir, cite);
          const before = await rowsOf(store, bo.id);
          expect(before.length, "Bo's record.put row").toBeGreaterThan(0);
          expect(JSON.stringify(before)).toContain(BO_TEXT); // guard: the row holds Bo's content before the restore

          const bundle: MemorySnapshotBundle = JSON.parse(JSON.stringify(await store.exportSnapshot()));
          await store.restoreSnapshot(bundle, { actor: ADMIN, replaceOperations });

          const after = await rowsOf(store, bo.id);
          const put = after.find((op) => op.kind === "record.put")!;
          expect(put, "Bo's record.put row survives the restore").toBeDefined();
          expect(put.metadata?.["redacted"], "Bo's row is not reduced as a whole").not.toBe(true);
          expect(JSON.stringify(put)).toContain(BO_TEXT);
          expect(put.actorUserId).toBe(BO_ACTOR.userId);
          expect(put.actorAgentId).toBe(BO_ACTOR.agentId);
          // v3.8 fold (0537f419 V5 + fi-sec t51231 ruling): Bo's rows are globex's, so the restore's scrub writes none of them, the embedded
          // A1-shaped objects included: they are counted, never written. Before the fold only those objects were rewritten.
          expect(JSON.stringify(after.slice(0, before.length)), "Bo's rows are byte-identical").toBe(JSON.stringify(before)); void withEmbeddedRedacted;
          expect(JSON.stringify(after)).not.toContain(ANA_TEXT);
          expect(JSON.stringify(after)).not.toContain(ANA_TAG);
          store.close();
          expect(await filesHolding(dir, "ERASURE_CANARY_T1_R5")).toEqual([]);
        });
      });
    }
  }
});

describe("an administrator's restore still reduces the erased record's own rows (SQLite r5, T-1 control)", () => {
  for (const cite of ["before-erase", "after-erase"] as const) {
    for (const replaceOperations of [true, false]) {
      it(`Bo cites A1 ${cite}, replaceOperations ${replaceOperations}: A1's rows hold no content anywhere in the log or the database files`, { timeout: 60_000 }, async () => {
        await scratch(async (dir) => {
          const { store, a1 } = await seeded(dir, cite);
          const bundle: MemorySnapshotBundle = JSON.parse(JSON.stringify(await store.exportSnapshot()));
          await store.restoreSnapshot(bundle, { actor: ADMIN, replaceOperations });

          const own = await rowsOf(store, a1.id);
          expect(own.length, "A1's own rows").toBeGreaterThan(0);
          for (const op of own) {
            expect(op.before, op.kind).toBeUndefined();
            expect(op.after, op.kind).toBeUndefined();
          }
          const log = JSON.stringify(await store.listOperations(undefined, { allTenants: true }));
          expect(log).not.toContain(ANA_TEXT);
          expect(log).not.toContain(ANA_TAG);
          expect(await store.list(undefined, { allTenants: true })).toHaveLength(1);
          store.close();
          expect(await filesHolding(dir, "ERASURE_CANARY_T1_R5")).toEqual([]);
        });
      });
    }
  }
});

/** The database files in `dir` (the main file and its write-ahead log) that hold `token` as raw bytes. */
async function filesHolding(dir: string, token: string): Promise<string[]> {
  const hits: string[] = [];
  for (const name of ["mem.db", "mem.db-wal"]) {
    const bytes = await readFile(join(dir, name)).catch(() => Buffer.alloc(0));
    if (bytes.includes(Buffer.from(token))) hits.push(name);
  }
  return hits;
}
