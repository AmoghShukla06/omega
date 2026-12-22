// the opt-in retrieval option `recencyAnchor: "newest-admitted"` measures recency age from the newest
// admitted candidate's own time (its said-at source time when it has one) with a smooth exponential decay,
// instead of from the wall clock with a 0.1 floor. Default off. Synthetic data only.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";
import type { MemoryRetrievalPolicy } from "./types.js";

const NOW = "2026-11-30T00:00:00.000Z";

async function homeCityStore() {
  const store = new InMemoryMemoryStore({ embedder: null });
  // Same asked words in both; the earlier statement carries a higher importance, so it leads without the opt-in.
  const earlier = await store.put({
    scope: "user",
    ownerId: "u1",
    content: "My home city is Lyon.",
    tags: ["conversation"],
    importance: 0.9,
    metadata: { turnRole: "user", source: { timestamp: "2026-01-05T10:00:00.000Z" } },
  });
  const later = await store.put({
    scope: "user",
    ownerId: "u1",
    content: "My home city is Nantes.",
    tags: ["conversation"],
    importance: 0.3,
    metadata: { turnRole: "user", source: { timestamp: "2026-03-10T10:00:00.000Z" } },
  });
  return { store, earlier, later };
}

const search = (store: InMemoryMemoryStore, retrieval: MemoryRetrievalPolicy, ownerId = "u1") =>
  store.search({
    text: "What is my home city?",
    scopes: ["user"],
    ownerId,
    limit: 5,
    now: NOW,
    retrieval,
  });

describe("store recencyAnchor", () => {
  it("RED-1350-R1: two dated turns stating different values: the later said-at ranks first", async () => {
    const { store, earlier, later } = await homeCityStore();
    const ids = (await search(store, { mode: "keyword", recencyAnchor: "newest-admitted" })).map(
      (row) => row.record.id,
    );
    expect(ids.indexOf(later.id)).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf(later.id)).toBeLessThan(ids.indexOf(earlier.id));
  });

  it("RED-1350-R2: the anchor is the newest ADMITTED record: another owner's newer record does not move the scores", async () => {
    const { store } = await homeCityStore();
    const before = (await search(store, { mode: "keyword", recencyAnchor: "newest-admitted" })).map(
      (row) => [row.record.id, row.score],
    );
    await store.put({
      scope: "user",
      ownerId: "u2",
      content: "My home city is Brest.",
      tags: ["conversation"],
      importance: 0.3,
      metadata: { turnRole: "user", source: { timestamp: "2026-11-01T10:00:00.000Z" } },
    });
    const after = (await search(store, { mode: "keyword", recencyAnchor: "newest-admitted" })).map(
      (row) => [row.record.id, row.score],
    );
    expect(after).toEqual(before);
    // Control for the cell: the opt-in changes the scores, so an unmoved score is the anchor's doing.
    const off = (await search(store, { mode: "keyword" })).map((row) => [row.record.id, row.score]);
    expect(off).not.toEqual(before);
  });

  it("RED-1350-R3: the decay is smooth: no 0.1 floor for records 30 and 120 days older than the newest", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const old = await store.put({
      scope: "user",
      ownerId: "u1",
      content: "My home city is Lyon, said in January.",
      tags: ["conversation"],
      importance: 0.3,
      metadata: { turnRole: "user", source: { timestamp: "2026-02-08T10:00:00.000Z" } },
    });
    const older = await store.put({
      scope: "user",
      ownerId: "u1",
      content: "My home city is Lyon, said in February.",
      tags: ["conversation"],
      importance: 0.3,
      metadata: { turnRole: "user", source: { timestamp: "2025-11-10T10:00:00.000Z" } },
    });
    await store.put({
      scope: "user",
      ownerId: "u1",
      content: "My home city is Nantes.",
      tags: ["conversation"],
      importance: 0.3,
      metadata: { turnRole: "user", source: { timestamp: "2026-03-10T10:00:00.000Z" } },
    });
    const rows = await search(store, { mode: "keyword", recencyAnchor: "newest-admitted" });
    const score = (id: string) => rows.find((row) => row.record.id === id)!.score;
    // Same asked words; 30 and 120 days before the newest turn. A 0.1 floor would score both alike.
    expect(score(old.id)).toBeGreaterThan(score(older.id));
  });
});

describe("guard: recencyAnchor off", () => {
  it("GUARD-1350-OFF-RANKING: ranking ids and scores are byte-identical to BASE", async () => {
    const { store, earlier, later } = await homeCityStore();
    const rows = await search(store, { mode: "keyword" });
    const inherited = await search(
      store,
      Object.assign(Object.create({ recencyAnchor: "newest-admitted" }), {
        mode: "keyword",
      }) as MemoryRetrievalPolicy,
    );
    const name = (id: string) => (id === earlier.id ? "earlier" : id === later.id ? "later" : id);
    const bytes = JSON.stringify(rows.map((row) => [name(row.record.id), row.score]));
    expect(JSON.stringify(inherited.map((row) => [name(row.record.id), row.score]))).toBe(bytes);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(
      "873118e1594c516f914bdf3518dc21cb4c1918529562fa605419d3539d36d5e5",
    );
  });
});

describe("recencyAnchor with undated rows", () => {
  it("an undated row written today does not move the anchor off the dated turns", async () => {
    const { store, earlier, later } = await homeCityStore();
    await store.put({
      scope: "user",
      ownerId: "u1",
      content: "Notes about my home city list.",
      tags: ["summary"],
      importance: 0.3,
    });
    const ids = (await search(store, { mode: "keyword", recencyAnchor: "newest-admitted" })).map(
      (row) => row.record.id,
    );
    expect(ids.indexOf(later.id)).toBeLessThan(ids.indexOf(earlier.id));
  });
});
