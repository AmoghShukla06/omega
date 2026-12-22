import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// v3.8 writer H3 (#18379) item 2, fi-security 3a107e45 ("the SQLite stub delete"): the content-free delete an erase logs itself must not become the
// "own newest delete" that places an id, and must not close a life. RED cells: (1) the honest own delete places (written, verified:true), also after a
// reopen and a second erase, when the erase's own stub and the scrubbed honest delete are both stubs; (2) a content-free delete stub the store did not log
// for an erase, newer than the honest delete, keeps the id counted (no skip back): bytes unchanged, verified:false; (3) an id whose only delete is the erase's
// own stub (a row holding text, no delete with a `before`) stays counted. Evidence class: deterministic fixtures through the public store API plus crafted
// rows written with node:sqlite into the store's own file for (2) and (3). Synthetic canaries only.

const ANA = "Ana keeps ZZV38H3_STUB_SYNTH_CANARY";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = {
  scope: "agent" as const,
  kind: "semantic" as const,
  agentId: "a1",
  ownerId: "owner-a",
  tags: [],
  importance: 0.5,
};
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
async function file(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omega-ome69v38h3-stub-"));
  dirs.push(dir);
  return join(dir, "mem.db");
}
const holding = async (store: SqliteMemoryStore) =>
  (await store.listOperations({ limit: 10_000 } as never))
    .map((op) => JSON.stringify(op))
    .filter((op) => op.includes("ZZV38H3_STUB_SYNTH_CANARY"));
function crafted(
  path: string,
  row: { id: string; kind: string; memoryId: string; metadata?: unknown; after?: unknown },
): void {
  const db = new DatabaseSync(path);
  try {
    const columns = (
      db.prepare("PRAGMA table_info(omega_memory_operations)").all() as Array<{ name: string }>
    ).map((column) => column.name);
    const values: Record<string, unknown> = {
      id: row.id,
      kind: row.kind,
      created_at: new Date(Date.now() + 1000).toISOString(),
      memory_id: row.memoryId,
      metadata_json: row.metadata === undefined ? null : JSON.stringify(row.metadata),
      after_json: row.after === undefined ? null : JSON.stringify(row.after),
    };
    const names = Object.keys(values).filter((name) => columns.includes(name));
    db.prepare(
      `INSERT INTO omega_memory_operations (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
    ).run(...names.map((name) => values[name] as never));
  } finally {
    db.close();
  }
}

describe("item 2 (v3.8 H3, fi-security 3a107e45): the SQLite erase's own content-free delete never places and closes no life", () => {
  it("h3 stub RED (1): Ana put, plain delete, erase: written, verified:true; a reopen and a second erase stay verified:true", async () => {
    const path = await file();
    let store = await SqliteMemoryStore.open(path, { tenancy: "single-org" });
    await store.put({ ...base, content: "Cy unrelated" });
    await store.exportSnapshot(); // a snapshot.create entry naming Ana while she is live (a version ref the erase rewrites)
    const ana = await store.put({ ...base, content: ANA });
    await store.exportSnapshot();
    expect(await store.delete(ana.id)).toBe(true);
    expect(
      (await verifiablyDeleteMemory(store, ana.id, FAST)).verified,
      "the honest own delete did not place",
    ).toBe(true);
    expect(await holding(store)).toEqual([]);
    store.close();
    store = await SqliteMemoryStore.open(path, { tenancy: "single-org" });
    expect(
      (await verifiablyDeleteMemory(store, ana.id, FAST)).verified,
      "after a reopen the erase's own stub unplaced the id",
    ).toBe(true);
    expect(await holding(store)).toEqual([]);
    store.close();
  });

  it("h3 stub RED (2): a content-free delete stub the store did not log for an erase, newer than Ana's honest delete: counted, bytes unchanged, verified:false", async () => {
    const path = await file();
    let store = await SqliteMemoryStore.open(path, { tenancy: "single-org" });
    const ana = await store.put({ ...base, content: ANA });
    expect(await store.delete(ana.id)).toBe(true);
    store.close();
    crafted(path, {
      id: "memop_h3_stub_crafted",
      kind: "record.delete",
      memoryId: ana.id,
      metadata: { redacted: true },
    });
    store = await SqliteMemoryStore.open(path, { tenancy: "single-org" });
    const pre = await holding(store);
    expect(pre.length, "fixture: Ana's own rows hold her text").toBeGreaterThan(0);
    const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
    const post = await holding(store);
    expect
      .soft(
        pre.filter((row) => !post.includes(row)).length,
        "a row was written though the newest delete places nothing",
      )
      .toBe(0);
    expect.soft(receipt.verified).toBe(false);
    store.close();
  });

  it("h3 stub RED (3): an id whose only delete is the erase's own stub (a crafted put row holding text, never deleted with a before): counted, bytes unchanged, verified:false", async () => {
    const path = await file();
    let store = await SqliteMemoryStore.open(path, { tenancy: "single-org" });
    await store.put({ ...base, content: "Cy unrelated" });
    store.close();
    const id = "mem_h3_stub_never_live";
    crafted(path, {
      id: "memop_h3_stub_put",
      kind: "record.put",
      memoryId: id,
      after: {
        id,
        ...base,
        content: ANA,
        createdAt: "2026-11-27T00:00:00.000Z",
        updatedAt: "2026-11-27T00:00:00.000Z",
      },
    });
    store = await SqliteMemoryStore.open(path, { tenancy: "single-org" });
    const pre = await holding(store);
    expect(pre.length, "fixture: the crafted row holds the text").toBe(1);
    const receipt = await verifiablyDeleteMemory(store, id, FAST);
    const post = await holding(store);
    expect
      .soft(pre.filter((row) => !post.includes(row)).length, "the erase's own stub placed the id")
      .toBe(0);
    expect.soft(receipt.verified).toBe(false);
    store.close();
  });
});
