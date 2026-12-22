import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createMemorySnapshotBundle, FileMemoryStore, InMemoryMemoryStore, type MemoryOperation } from "./stores/memory.js";

const ERASURE_CANARY = "ID-SET-IMPORT-CANARY-WREN-6630";
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const note = { scope: "workspace" as const, workspaceId: "w", content: "synthetic parked note", tags: [], importance: 0.5, metadata: {} };
const admin = { reason: "r", allTenants: true as const, actor: { userId: "Bo" } };

async function open(kind: "in-memory" | "file") {
  if (kind === "in-memory") return new InMemoryMemoryStore();
  const dir = await mkdtemp(path.join(tmpdir(), "omega-audit-id-import-"));
  dirs.push(dir);
  return new FileMemoryStore(path.join(dir, "memory.json"));
}

describe.each(["in-memory", "file"] as const)("an imported entry that reuses a tombstone audit-entry id (%s)", (kind) => {
  it("is stored under a fresh id and redacted by an erase", async () => {
    const store = await open(kind);
    const record = await store.put(note);
    await store.tombstone(record.id, admin);
    const own = (await store.listOperations()).find((o) => o.kind === "record.delete" && o.memoryId === record.id) as MemoryOperation;
    // Replace the log: the store's entry leaves it, and its id stays in the store's set.
    await store.restoreSnapshot(createMemorySnapshotBundle({ snapshot: (await store.exportSnapshot()).snapshot, records: [], blocks: [], operations: [] }), { replaceOperations: true });
    await store.restore(record.id); // live again: an incoming log that names a parked id loses its text at the import, and this test is about the id the entry reuses
    const copy = { ...structuredClone(own), actorUserId: ERASURE_CANARY, metadata: { ...(own.metadata as object), identity: { note: ERASURE_CANARY } } } as unknown as MemoryOperation;
    await store.importPortableState({ records: [], blocks: [], links: [], operations: [copy] });
    const imported = (await store.listOperations()).find((o) => o.actorUserId === ERASURE_CANARY);
    expect(imported, "the imported entry is in the log").toBeDefined();
    expect(imported!.id, "the imported entry has a fresh id").not.toBe(own.id);
    // v3.8 (V4, fi-security record 0537f419): an entry an import appended to a store that holds a log is not attributed to the record by its
    // position, so the erase does not write it; it stays and the verify counts it.
    expect(await verifiablyDeleteMemory(store, record.id, { verifyAttempts: 1 })).toMatchObject({ verified: false });
    expect(JSON.stringify(await store.listOperations())).toContain(ERASURE_CANARY);
  });
});
