import { describe, expect, it, vi } from "vitest";

import * as memory from "../index.js";
import { InMemoryMemoryStore, type MemoryStore } from "../stores/memory.js";
import type { Mem0Memory, Mem0Message } from "./mem0.js";

// Resolve inside each case: a test-only base overlay fails by name, not at collection.
function facade(store: MemoryStore) {
  const Constructor = Reflect.get(memory, "Mem0Memory") as typeof Mem0Memory;
  expect(Constructor, "the public Mem0Memory export is required").toBeTypeOf("function");
  return new Constructor(store);
}
const alice = { user_id: "alice" };
const at = "2026-01-01T00:00:00.000Z";

async function repairHeldRecord(store: InMemoryMemoryStore) {
  // Test-only legacy seed, as in memory-held-tenant-ids.test.ts. Current put refuses this shape.
  const held: memory.MemoryRecord = { id: "mem-held-owner", scope: "user",
    ownerId: ["alice"] as unknown as string, content: "I prefer tea", tags: [], importance: 0.5,
    createdAt: at, updatedAt: at };
  (Reflect.get(store, "records") as Map<string, memory.MemoryRecord>).set(held.id, held);
  const repaired = await store.rewriteHeldTenantIds(held.id, { ownerId: "alice" }, { actor: { userId: "admin" } });
  const operations = await store.listOperations({ memoryId: held.id });
  expect(operations).toHaveLength(1);
  return { held, repaired, operation: operations[0]! };
}

describe("Mem0 FIX2 regressions", () => {
  it("RED2 P5-F1 history maps native same-ID record.put repair to UPDATE with exact audit fields", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    const { held, repaired, operation } = await repairHeldRecord(store);
    expect(repaired.id).toBe(held.id);
    expect(operation).toMatchObject({ kind: "record.put", memoryId: held.id,
      before: { content: held.content }, after: { content: repaired.content },
      metadata: { tenantIdRepair: { fields: [{ field: "ownerId", held: '["alice"]', to: "alice" }] } } });
    const expected = [{ id: operation.id, memory_id: held.id, event: "UPDATE",
      old_memory: held.content, new_memory: repaired.content, created_at: operation.createdAt }];
    expect(await client.history(held.id)).toEqual(expected);
    // A before snapshot alone is sufficient; do not depend only on the repair marker.
    vi.spyOn(store, "listOperations").mockResolvedValueOnce([{ ...operation, metadata: {} }]);
    expect(await client.history(held.id)).toEqual(expected);
  });

  it("RED2 P5-F1 history of an erased repair, in a store with no data key, has no beforeSha256 to read UPDATE from", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    const { held, operation } = await repairHeldRecord(store);
    expect(await store.redactMemoryOperations(held.id)).toBe(1);
    const [redacted] = await store.listOperations({ memoryId: held.id });
    expect(redacted?.before).toBeUndefined();
    expect(redacted?.after).toBeUndefined();
    expect(redacted?.metadata?.["tenantIdRepair"]).toBeUndefined();
    expect(redacted?.metadata?.["beforeSha256"], "an in-memory store has no data key, so the erase keeps no digest").toBeUndefined();
    expect(await client.history(held.id)).toEqual([{ id: operation.id, memory_id: held.id,
      event: "ADD", old_memory: null, new_memory: null, created_at: operation.createdAt }]); // the retained digest was the only trace of the before snapshot
  });

  it("RED2 P5-F1 history recognizes repair marker when snapshots and digest are unavailable", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    const { held, operation } = await repairHeldRecord(store);
    const { before: _before, after: _after, ...withoutSnapshots } = operation;
    // Capability fixture for a connector exposing the native marker but no snapshot content.
    vi.spyOn(store, "listOperations").mockResolvedValueOnce([{
      ...withoutSnapshots, metadata: { tenantIdRepair: operation.metadata!["tenantIdRepair"]! }
    }]);
    expect(await client.history(held.id)).toEqual([{ id: operation.id, memory_id: held.id,
      event: "UPDATE", old_memory: null, new_memory: null, created_at: operation.createdAt }]);
  });

  it("RED2 P5-F1 history omits non-record operation kinds instead of inventing UPDATE", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    const [saved] = await client.add("tea", alice);
    const [creation] = await store.listOperations({ memoryId: saved!.id });
    const nonRecord = memory.MEMORY_OPERATION_KINDS.filter((kind) => !kind.startsWith("record."));
    const operations: memory.MemoryOperation[] = nonRecord.map((kind, index) => ({
      id: `memop-unrelated-${index}`, kind, memoryId: saved!.id, createdAt: at,
      before: { content: "not memory text" }, after: { content: "not memory text either" }
    }));
    const list = vi.spyOn(store, "listOperations").mockResolvedValueOnce([creation!, ...operations]);
    expect(await client.history(saved!.id)).toEqual([{ id: creation!.id, memory_id: saved!.id,
      event: "ADD", old_memory: null, new_memory: "tea", created_at: creation!.createdAt }]);
    expect(list).toHaveBeenCalledWith({ memoryId: saved!.id });
  });

  it("CONTROL P5-F1 history retains ADD DELETE and native temporal/consolidation UPDATE mappings", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    const [saved] = await client.add("tea", alice);
    const temporal = await store.applyTemporalEnvelope(saved!.id, memory.createBitemporalEnvelope({
      validFrom: at, recordedAt: at, coverage: "asserted"
    }));
    expect(temporal).toBeDefined();
    await store.applyConsolidationWrite({ ...temporal!, kind: "episodic", tags: ["archived"] });
    expect(await client.delete(saved!.id)).toBe(true);
    const operations = await store.listOperations({ memoryId: saved!.id });
    expect(operations.map((op) => op.kind)).toEqual(["record.put", "record.temporal", "record.consolidate", "record.delete"]);
    const events = ["ADD", "UPDATE", "UPDATE", "DELETE"];
    expect(await client.history(saved!.id)).toEqual(operations.map((op, index) => ({
      id: op.id, memory_id: saved!.id, event: events[index], created_at: op.createdAt,
      old_memory: index === 0 ? null : "tea", new_memory: index === 3 ? null : "tea"
    })));
    // v3.8 H3/H4: the 521a7cdd assertion restored (an un-edit; was 0, counted, under 0537f419 V3 + f3235d83): fi-security f3235d83 #1 (allowed
    // refinement) + 28d5a8be + 3a107e45 Q2 + 57657cd9 R2: the single-org store with no organization anywhere places the id from its OWN newest store-written
    // record.delete (user scope, owner alice as the bound id; not import-marked; no newer delete), so the redaction writes its own 4 entries. Conditions 1-4
    // and the paired negatives: memory-erasure-v38h4-r2.test.ts.
    expect(await store.redactMemoryOperations(saved!.id)).toBe(4);
    expect(await client.history(saved!.id)).toEqual(operations.map((op, index) => ({
      id: op.id, memory_id: saved!.id, event: events[index], created_at: op.createdAt,
      old_memory: null, new_memory: null
    })));
  });

  it("RED2 P5-F2 add rejects one-hole message arrays before put or audit writes", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    const put = vi.spyOn(store, "put");
    const input = new Array<Mem0Message>(1);
    await expect(client.add(input, alice)).rejects.toThrow(TypeError);
    expect(put).not.toHaveBeenCalled();
    expect(await store.list()).toEqual([]);
    expect(await store.listOperations()).toEqual([]);
  });

  it("RED2 P5-F2 add rejects mixed messages and holes without partial writes", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    await client.add("existing", alice);
    const records = await store.list(), operations = await store.listOperations();
    const put = vi.spyOn(store, "put");
    for (const missing of [0, 1, 2]) {
      const input: Mem0Message[] = [{ role: "user", content: "tea" },
        { role: "assistant", content: "noted" }, { role: "user", content: "thanks" }];
      delete input[missing];
      await expect(client.add(input, alice)).rejects.toThrow(TypeError);
      expect(put).not.toHaveBeenCalled();
      expect(await store.list()).toEqual(records);
      expect(await store.listOperations()).toEqual(operations);
    }
  });

  it("RED2 P5-F2 add rejects inherited messages at missing array positions", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    const put = vi.spyOn(store, "put");
    const input = new Array<Mem0Message>(1);
    const prototype = Object.create(Array.prototype) as Record<string, unknown>;
    Object.defineProperty(prototype, "0", { value: { role: "user", content: "inherited" } });
    Object.setPrototypeOf(input, prototype);
    await expect(client.add(input, alice)).rejects.toThrow(TypeError);
    expect(put).not.toHaveBeenCalled();
    expect(await store.list()).toEqual([]);
    expect(await store.listOperations()).toEqual([]);
  });

  it("CONTROL P5-F2 add preserves dense role-bearing transcripts and one audit entry", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    const put = vi.spyOn(store, "put");
    const [saved] = await client.add([{ role: "user", content: "I prefer tea" },
      { role: "assistant", content: "Noted" }], alice);
    const transcript = "user: I prefer tea\nassistant: Noted";
    expect(saved?.memory).toBe(transcript);
    expect(put).toHaveBeenCalledTimes(1);
    expect(await store.list()).toMatchObject([{ id: saved!.id, content: transcript }]);
    const operations = await store.listOperations();
    expect(operations).toHaveLength(1);
    expect(operations[0]).toMatchObject({ kind: "record.put", memoryId: saved!.id, after: { content: transcript } });
  });
});
