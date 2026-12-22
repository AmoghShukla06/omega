import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createMemorySnapshotBundle, verifiablyDeleteMemory, type MemoryOperation } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// C1: snapshot.* log entries carry no memory_id, so a scrub keyed on memory_id alone left the erased record's tags and
// fingerprint in their before/after bundles. After a verified erase no copy of the record may remain in the log, a later export,
// a reopened store or the database files.

const CONTENT = "Ana ERASURE_CANARY_1";
const TAG = "ERASURE_CANARY_2";

async function filesContaining(dir: string, token: string): Promise<string[]> {
  const hits: string[] = [];
  for (const name of await readdir(dir)) if ((await readFile(join(dir, name))).includes(Buffer.from(token))) hits.push(name);
  return hits;
}

const put = (store: SqliteMemoryStore, content: string, tags: string[]) =>
  store.put({ scope: "agent", kind: "semantic", agentId: "a1", content, tags, importance: 0.5 });

describe("SqliteMemoryStore erasure of snapshot log entries (C1)", () => {
  for (const variant of ["snapshot", "export", "restore"] as const) {
    it(`a verified erase leaves no tags or content of the record in snapshot entries after ${variant}`, { timeout: 60_000 }, async () => {
      const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-snap-erase-"));
      try {
        const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
        await put(store, "Bo keeps a plain note", ["bo"]);
        const ana = await put(store, CONTENT, [TAG]);
        await put(store, "Cy keeps another note", ["cy"]);
        if (variant === "snapshot") await store.snapshot();
        else if (variant === "export") await store.exportSnapshot();
        else await store.restoreSnapshot(await store.exportSnapshot());
        expect(JSON.stringify(await store.listOperations())).toContain(TAG);

        const receipt = await verifiablyDeleteMemory(store, ana.id);
        expect(receipt.verified).toBe(true);
        expect(receipt.auditContentResidual).toBe(false);
        const log = JSON.stringify(await store.listOperations());
        expect(log).not.toContain(TAG);
        expect(log).not.toContain(CONTENT);
        const later = JSON.stringify(await store.exportSnapshot());
        expect(later).not.toContain(TAG);
        expect(later).not.toContain(CONTENT);
        store.close();

        const reopened = await SqliteMemoryStore.open(join(dir, "mem.db"));
        expect(JSON.stringify(await reopened.listOperations())).not.toContain(TAG);
        expect((await reopened.list()).map((record) => record.id)).not.toContain(ana.id);
        reopened.close();
        expect(await filesContaining(dir, TAG)).toEqual([]);
        expect(await filesContaining(dir, CONTENT)).toEqual([]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

// Review P3-3: the scrub rewrites a version ref of the erased record (an id with tags, a fingerprint, a scope, a kind, metadata or content)
// and leaves any other object that holds the id, so a neighbour's own data in the same entry is kept.
describe("SqliteMemoryStore snapshot scrub keeps a neighbour's data (P3-3)", () => {
  it("rewrites only the version ref of the erased record, and keeps an object that merely holds its id", { timeout: 60_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-snap-neighbour-"));
    try {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
      const bo = await put(store, "Bo keeps a plain note", ["bo"]);
      const ana = await put(store, CONTENT, [TAG]);
      const [boPut] = await store.listOperations({ memoryId: bo.id });
      const entry: MemoryOperation = { id: "memop-neighbour-ref", kind: "snapshot.create", createdAt: new Date(Date.parse(boPut!.createdAt) + 1).toISOString(), after: {
        id: "snap_neighbour", records: [{ id: ana.id, tags: [TAG], fingerprint: "ab12cd34" }, { id: bo.id, tags: ["bo"], metadata: { ref: { id: ana.id, note: "ERASURE_CANARY_5" }, list: [{ id: ana.id }] } }]
      } as never };
      const bundle = await store.exportSnapshot();
      await store.restoreSnapshot(createMemorySnapshotBundle({ ...bundle, operations: [...bundle.operations, entry] }), { replaceOperations: true });
      expect(JSON.stringify(await store.listOperations())).toContain(TAG);
      // v3.8 fold: the entry is one a replaceOperations restore carried into a store that held a log (writer F's store-held set, 0537f419 V4,
      // f3235d83 ruling 2), and its version ref of Ana names no organization (0537f419 V5 + fi-sec t51231 ruling): it is unattributable, so the erase
      // counts it (verified:false) and leaves it byte-identical, neighbour data included. Before the fold the erase rewrote it.
      const carried = JSON.stringify((await store.listOperations()).find((op) => op.id === entry.id));
      expect((await verifiablyDeleteMemory(store, ana.id)).verified).toBe(false);
      const kept = (await store.listOperations()).find((op) => op.id === entry.id)!;
      expect(JSON.stringify(kept)).toBe(carried);
      expect(JSON.stringify(kept)).toContain("ERASURE_CANARY_5");
      store.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
