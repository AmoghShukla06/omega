import { describe, expect, it } from "vitest";
import { createMemorySnapshotBundle, InMemoryMemoryStore, verifiablyDeleteMemory, type MemoryOperation } from "@omega/memory";
import { SqliteMemoryStore } from "./sqlite.js";

const ERASURE_CANARY = "SQLITE-MARK-RESTORE-CANARY-WREN-9042";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };

describe("a SQLite restore that replaces the log does not carry the tombstone audit mark", () => {
  // v3.8 H4: known limit (P3, fi-security 57657cd9 R3(b)): the expectation is kept as REL 1cc1eca8 shows it (verified:true; the same bytes at
  // 69a15e3f) and the cell is skipped. It fails closed from 69a15e3f on (verified:false, the record erased, no other holder's row written): the forged carried
  // delete of the live id is read as a life boundary, so the restore row's embedded copy is not proven own (R-1). The ordinary own round trips verify true at
  // REL, 85a9be6d, 69a15e3f, 272119d6 and H4, and the fail-closed outcome is asserted in sqlite-memory-erasure-v38h4-r3b.test.ts.
  it.skip("an entry built from a mark another store wrote is erased with its record", async () => {
    const raw = await SqliteMemoryStore.open(":memory:", { tenancy: "single-org" });
    try {
      const record = await raw.put({ scope: "workspace", workspaceId: "w", content: "synthetic note", tags: [], importance: 0.5 });
      const other = new InMemoryMemoryStore();
      await other.importPortableState({ records: [record], blocks: [], links: [], operations: [] });
      await other.tombstone(record.id, { reason: "r", ...admin });
      const written = (await other.listOperations()).find((operation) => operation.kind === "record.delete" && operation.memoryId === record.id) as MemoryOperation;
      expect(JSON.stringify(written), "the entry carries no mark: the store keeps the ids of its own tombstone entries").not.toContain("tombstoneAuditMark");
      const forged = { ...structuredClone(written), id: "memop_forged", actorUserId: ERASURE_CANARY, metadata: { ...(written.metadata as object), identity: { note: ERASURE_CANARY } } } as unknown as MemoryOperation;
      const bundle = await raw.exportSnapshot();
      await raw.restoreSnapshot(createMemorySnapshotBundle({ ...bundle, operations: [forged] }), { replaceOperations: true, actor: admin.actor });
      const administrator = new Proxy(raw, { get(target, key) {
        if (key === "delete") return (id: string, opts: object) => target.delete(id, { ...opts, ...admin });
        const value = Reflect.get(target, key); return typeof value === "function" ? value.bind(target) : value;
      } });
      expect(await verifiablyDeleteMemory(administrator, record.id)).toMatchObject({ verified: true });
      expect(JSON.stringify(await raw.listOperations())).not.toContain(ERASURE_CANARY);
    } finally { raw.close(); }
  });
});
