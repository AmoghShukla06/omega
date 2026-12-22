import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";
import { MemoryRecallPoolIndex } from "./stores/recall-pool.js";
import { SqliteVectorMemoryStore } from "./backends/memory-sqlite-vector.js";
import type { MemoryQuery, MemoryRecord } from "./types.js";

/**
 * The recall pool's keyword weights are counted over the records the query admitted. Another organization's records
 * that hold the same term change nothing about which of the caller's records are scored.
 */
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

type Pooled = { search(q: MemoryQuery): Promise<{ record: MemoryRecord }[]>; put(r: Record<string, unknown>): Promise<MemoryRecord> };
const LIMIT = 5;
const QUERY = (orgId: string): MemoryQuery => ({ text: "zebra giraffe", scopes: ["org"], orgId, limit: 50 });
const note = (orgId: string, content: string, importance: number) => ({ scope: "org", orgId, kind: "semantic", content, tags: [], importance });

const STORES: [string, () => Promise<Pooled>][] = [
  ["InMemoryMemoryStore", async () => new InMemoryMemoryStore({ selector: null, recallCandidateLimit: LIMIT }) as unknown as Pooled],
  ["FileMemoryStore", async () => {
    const dir = await mkdtemp(join(tmpdir(), "recall-pool-tenant-"));
    dirs.push(dir);
    return new FileMemoryStore(join(dir, "memory.json"), { selector: null, encryption: false, recallCandidateLimit: LIMIT }) as unknown as Pooled;
  }],
  ["SqliteVectorMemoryStore", async () => (await SqliteVectorMemoryStore.open(":memory:", { selector: null, recallCandidateLimit: LIMIT })) as unknown as Pooled]
];

/** Org A: one old, unimportant record with the rare term, and many records with the common one. */
async function seedA(store: Pooled): Promise<MemoryRecord> {
  const target = await store.put(note("org-a", "zebra crossing schedule", 0.1));
  let prevMs = Date.parse(target.updatedAt);
  for (let index = 0; index < 11; index += 1) {
    while (Date.now() <= prevMs) await new Promise((r) => setTimeout(r, 2));
    prevMs = Date.parse((await store.put(note("org-a", `giraffe feeding log ${index}`, 0.5))).updatedAt);
  }
  return target;
}
async function seedB(store: Pooled): Promise<void> {
  for (let index = 0; index < 100; index += 1) await store.put(note("org-b", `zebra herd count ${index}`, 0.5));
}

describe.each(STORES)("recall pool weights stay inside the admitted set: %s", (_name, open) => {
  it("another organization's records holding the query term do not push the caller's record out of the pool", async () => {
    const alone = await open();
    const target = await seedA(alone);
    const crowded = await open();
    const targetCrowded = await seedA(crowded);
    await seedB(crowded);
    const without = (await alone.search(QUERY("org-a"))).map((hit) => hit.record.content);
    const withOther = (await crowded.search(QUERY("org-a"))).map((hit) => hit.record.content);
    expect(without).toContain(target.content);
    expect(withOther).toContain(targetCrowded.content);
    expect(withOther).toEqual(without);
  }, 60_000);
});

describe("MemoryRecallPoolIndex.pool", () => {
  const record = (id: string, content: string, updatedAt: string, importance: number): MemoryRecord =>
    ({ id, scope: "org", orgId: id.startsWith("b") ? "org-b" : "org-a", kind: "semantic", content, tags: [], importance, createdAt: updatedAt, updatedAt }) as MemoryRecord;
  it("gives the same pool whether or not other records hold the query term", () => {
    const a = [record("a0", "zebra crossing", "2026-01-01T00:00:00.000Z", 0.1), ...Array.from({ length: 11 }, (_, i) => record(`a${i + 1}`, `giraffe log ${i}`, `2026-02-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`, 0.5))];
    const b = Array.from({ length: 100 }, (_, i) => record(`b${i}`, `zebra herd ${i}`, "2026-01-01T00:00:00.000Z", 0.5));
    const heldAlone = new Map(a.map((r) => [r.id, r]));
    const heldAll = new Map([...a, ...b].map((r) => [r.id, r]));
    const alone = new MemoryRecallPoolIndex().pool(a, "zebra giraffe", 5, heldAlone)!.map((r) => r.id);
    const crowded = new MemoryRecallPoolIndex().pool(a, "zebra giraffe", 5, heldAll)!.map((r) => r.id);
    expect(alone).toContain("a0");
    expect(crowded).toEqual(alone);
  });
});
