import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createMemorySnapshotBundle, InMemoryMemoryStore, verifiablyDeleteMemory, type MemoryOperation, type MemoryStore } from "@omega/memory";
import { SqliteMemoryStore } from "./sqlite.js";

const ERASURE_CANARY = "SQLITE-ID-SET-CANARY-LARK-5261";
const admin = { allTenants: true as const, actor: { userId: "Ana" } };
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const note = { scope: "workspace" as const, workspaceId: "w", content: "synthetic parked note", tags: [], importance: 0.5 };

/** The SQLite store as an administrator's erase sees it: every delete carries the allTenants audit. */
const administrator = (raw: SqliteMemoryStore): MemoryStore => new Proxy(raw, { get(target, key) {
  if (key === "delete") return (id: string, opts: object) => target.delete(id, { ...opts, ...admin });
  const value = Reflect.get(target, key); return typeof value === "function" ? value.bind(target) : value;
} }) as unknown as MemoryStore;
const db = (store: SqliteMemoryStore) => (store as unknown as { db: { prepare(sql: string): { run(...params: unknown[]): unknown } } }).db;

/** A real tombstone audit entry for `record` (written by an in-memory store in this process), and a copy of it with content, as a reader of the log can build. */
async function forgedEntry(record: Awaited<ReturnType<SqliteMemoryStore["put"]>>, id = "memop_forged"): Promise<MemoryOperation> {
  const other = new InMemoryMemoryStore();
  await other.importPortableState({ records: [record], blocks: [], links: [], operations: [] });
  await other.tombstone(record.id, { reason: "r", ...admin });
  const written = (await other.listOperations()).find((operation) => operation.kind === "record.delete" && operation.memoryId === record.id) as MemoryOperation;
  return { ...structuredClone(written), id, actorUserId: ERASURE_CANARY, metadata: { ...(written.metadata as object), identity: { note: ERASURE_CANARY } } } as unknown as MemoryOperation;
}

/** Write a log entry and its id in the store's set of tombstone audit-entry ids, as the store's own delete would in one transaction. */
function heldEntry(store: SqliteMemoryStore, memoryId: string, extra: { before?: object; metadata?: object } = {}): string {
  const id = "memop_held_by_store";
  db(store).prepare("INSERT INTO omega_memory_operations (id, kind, created_at, actor_agent_id, actor_user_id, memory_id, block_id, link_id, before_json, after_json, metadata_json) VALUES (?, 'record.delete', ?, NULL, 'Ana', ?, NULL, NULL, ?, NULL, ?)")
    .run(id, "2026-03-01T00:00:00.000Z", memoryId, extra.before === undefined ? null : JSON.stringify(extra.before), JSON.stringify({ tombstone: true, allTenants: true, identity: { workspaceId: "w" }, ...extra.metadata }));
  db(store).prepare("INSERT INTO omega_memory_tombstone_audit_ids (id) VALUES (?)").run(id);
  return id;
}

describe("SQLite: only the store's own tombstone audit entries are exempt from an erase", () => {
  it("a marked entry nested in a restored operation's payload is redacted by an erase", async () => {
    const raw = await SqliteMemoryStore.open(":memory:", { tenancy: "single-org" });
    try {
      const record = await raw.put(note);
      const carrier = { id: "memop_carrier", kind: "snapshot.create", createdAt: "2026-03-01T00:00:00.000Z", after: { operations: [await forgedEntry(record)] } } as unknown as MemoryOperation;
      const bundle = await raw.exportSnapshot();
      await raw.restoreSnapshot(createMemorySnapshotBundle({ ...bundle, operations: [carrier] }), { replaceOperations: true, actor: admin.actor });
      // v3.8 fold: the carrier is an entry a replaceOperations restore carried into a store that held a log (writer F's store-held set,
      // 0537f419 V4, f3235d83 ruling 2) and it places no record (0537f419 V5 + fi-sec t51231 ruling): unattributable, so the erase counts it
      // (verified:false) and leaves it byte-identical; the marked entry nested in it is never exempt. Before the fold the erase rewrote it.
      const carried = JSON.stringify((await raw.listOperations()).find((op) => op.id === "memop_carrier"));
      expect(carried).toContain(ERASURE_CANARY);
      expect(await verifiablyDeleteMemory(administrator(raw), record.id, { verifyAttempts: 1 })).toMatchObject({ verified: false });
      expect(JSON.stringify((await raw.listOperations()).find((op) => op.id === "memop_carrier"))).toBe(carried);
    } finally { raw.close(); }
  });

  it("a marked entry inside a restore's embedded bundle is redacted by an erase", async () => {
    const raw = await SqliteMemoryStore.open(":memory:", { tenancy: "single-org" });
    try {
      const record = await raw.put(note);
      const bundle = await raw.exportSnapshot();
      await raw.restoreSnapshot(createMemorySnapshotBundle({ ...bundle, operations: [await forgedEntry(record)] }), { actor: admin.actor });
      expect(await verifiablyDeleteMemory(administrator(raw), record.id, { verifyAttempts: 1 })).toMatchObject({ verified: true });
      expect(JSON.stringify(await raw.listOperations())).not.toContain(ERASURE_CANARY);
    } finally { raw.close(); }
  });

  it("a restored entry that reuses a tombstone audit-entry id gets a fresh id and no exemption", async () => {
    const raw = await SqliteMemoryStore.open(":memory:", { tenancy: "single-org" });
    try {
      const record = await raw.put(note);
      const held = heldEntry(raw, record.id);
      const bundle = await raw.exportSnapshot();
      await raw.restoreSnapshot(createMemorySnapshotBundle({ ...bundle, operations: [await forgedEntry(record, held)] }), { replaceOperations: true, actor: admin.actor });
      const restored = (await raw.listOperations()).find((operation) => operation.actorUserId === ERASURE_CANARY);
      expect(restored?.id).not.toBe(held);
      expect(await verifiablyDeleteMemory(administrator(raw), record.id, { verifyAttempts: 1 })).toMatchObject({ verified: true });
      expect(JSON.stringify(await raw.listOperations())).not.toContain(ERASURE_CANARY);
    } finally { raw.close(); }
  });

  it("a second process keeps the audit fields of the store's own entry after an erase, by a fresh module state", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-audit-id-set-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.db");
    const writer = await SqliteMemoryStore.open(file, { tenancy: "single-org" });
    const record = await writer.put(note);
    const held = heldEntry(writer, record.id);
    writer.close();
    vi.resetModules(); // a new process: no module state held in memory
    const { SqliteMemoryStore: Reopened } = await import("./sqlite.js");
    const { verifiablyDeleteMemory: eraseAgain } = await import("@omega/memory");
    const reader = await Reopened.open(file, { tenancy: "single-org" });
    try {
      expect(await eraseAgain(administrator(reader), record.id, { verifyAttempts: 1 })).toMatchObject({ verified: true });
      const kept = (await reader.listOperations()).find((operation) => operation.id === held);
      expect(kept).toMatchObject({ kind: "record.delete", actorUserId: "Ana", metadata: { tombstone: true, allTenants: true, identity: { workspaceId: "w" } } });
      expect(kept).not.toHaveProperty("metadata.redacted");
    } finally { reader.close(); }
  });

  it("content attached to the store's own entry is redacted and its audit fields stay", async () => {
    const raw = await SqliteMemoryStore.open(":memory:", { tenancy: "single-org" });
    try {
      const record = await raw.put(note);
      const held = heldEntry(raw, record.id, { before: { content: ERASURE_CANARY }, metadata: { extra: ERASURE_CANARY } });
      expect(await verifiablyDeleteMemory(administrator(raw), record.id, { verifyAttempts: 1 })).toMatchObject({ verified: true });
      const kept = (await raw.listOperations()).find((operation) => operation.id === held);
      expect(kept).toMatchObject({ kind: "record.delete", actorUserId: "Ana", metadata: { tombstone: true, allTenants: true } });
      expect(JSON.stringify(await raw.listOperations())).not.toContain(ERASURE_CANARY);
    } finally { raw.close(); }
  });

  it("opening a database twice keeps one set table (the migration is additive and idempotent)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-audit-id-set-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.db");
    const first = await SqliteMemoryStore.open(file);
    const record = await first.put(note);
    const held = heldEntry(first, record.id);
    first.close();
    const second = await SqliteMemoryStore.open(file);
    try {
      expect((await second.listOperations()).some((operation) => operation.id === held)).toBe(true);
      const rows = (second as unknown as { db: { prepare(sql: string): { all(): unknown[] } } }).db.prepare("SELECT id FROM omega_memory_tombstone_audit_ids").all();
      expect(rows).toEqual([{ id: held }]);
    } finally { second.close(); }
  });
});
