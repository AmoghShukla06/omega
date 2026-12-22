import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryMorphologyVariants } from "./lexical/query-morphology.js";
import { stemLexicalToken } from "./lexical/bm25.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";
import type { MemoryRetrievalPolicy } from "./types.js";

/**
 * lv7r2 item 2: query-side morphology on the keyword leg. The Porter stem keeps `allergies` (`allergi`) apart
 * from `allergic` (`allerg`); the query gains one variant stem, matched only through a record word of the other
 * family, at half the weight of a whole-token match. Record stems are not changed. Synthetic data only.
 */

/** Query word, then a record word of the same family that the Porter stem keeps apart from it. */
const INFLECTIONS: ReadonlyArray<readonly [query: string, record: string]> = [
  ["allergies", "allergic"], ["allergy", "allergic"], ["history", "historic"], ["histories", "historical"],
  ["economy", "economic"], ["economies", "economics"], ["strategy", "strategic"], ["photography", "photographic"],
  ["geography", "geographic"], ["anatomy", "anatomic"], ["symmetry", "symmetric"], ["melody", "melodic"],
  ["harmony", "harmonic"], ["academy", "academic"], ["telepathy", "telepathic"], ["astronomy", "astronomic"],
  ["allergic", "allergies"], ["historic", "history"], ["economic", "economy"], ["strategic", "strategy"]
];

/** Query word, then a record word that a looser rule would join to it: none may outrank the exact record. */
const TRAPS: ReadonlyArray<readonly [query: string, trap: string]> = [
  ["irony", "iron"], ["summary", "summar"], ["summary", "summarize"], ["safari", "safar"], ["policy", "police"],
  ["car", "care"], ["gate", "gator"], ["policies", "police"], ["ironic", "iron"]
];

const dirs: string[] = [];
// One set clock for every write and search, so recency is the same in each comparison.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-28T12:00:00.000Z"));
});
afterEach(async () => { vi.useRealTimers(); await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

async function openStore(kind: "in-memory" | "file"): Promise<MemoryStore> {
  if (kind === "in-memory") return new InMemoryMemoryStore();
  const dir = await mkdtemp(path.join(tmpdir(), "omega-qmorph-"));
  dirs.push(dir);
  return new FileMemoryStore(path.join(dir, "memory.json"));
}

const put = (store: MemoryStore, content: string) =>
  store.put({ scope: "workspace", workspaceId: "w", content, tags: [], importance: 0.5 });
const search = (store: MemoryStore, text: string, retrieval: MemoryRetrievalPolicy = {}) =>
  store.search({ text, scopes: ["workspace"], workspaceId: "w", limit: 5, retrieval });

describe("query morphology trigger set", () => {
  it("keeps each pair apart by Porter stem and relates it by exactly one variant", () => {
    for (const [query, record] of INFLECTIONS) {
      expect(stemLexicalToken(query)).not.toBe(stemLexicalToken(record));
      const variants = queryMorphologyVariants(new Map([[stemLexicalToken(query), [query]]]));
      expect(variants.get(stemLexicalToken(query))?.variant).toBe(stemLexicalToken(record));
      expect(variants.get(stemLexicalToken(query))?.recordWords).toContain(record);
    }
  });

  it("does not trigger on words outside the two families or on short stems", () => {
    for (const word of ["safari", "car", "gate", "iron", "police", "spy", "days", "topic", "magic", "comic", "seats", "lisbon"]) {
      expect(queryMorphologyVariants(new Map([[stemLexicalToken(word), [word]]])).size).toBe(0);
    }
  });
});

for (const kind of ["in-memory", "file"] as const) {
  describe(`query morphology on the keyword leg (${kind})`, () => {
    it("recalls a record saying 'allergic' for a question about allergies, and not with the opt-out", async () => {
      const store = await openStore(kind);
      await put(store, "I am allergic to peanuts.");
      await put(store, "I prefer a window seat on long flights.");
      await put(store, "I commute by bicycle along the river.");
      for (const text of ["Do I have any allergies?", "allergies", "allergy list"]) {
        const rows = await search(store, text);
        expect(rows.map((row) => row.record.content)).toContain("I am allergic to peanuts.");
      }
      expect((await search(store, "allergies"))[0]?.record.content).toBe("I am allergic to peanuts.");
      expect(await search(store, "allergies", { queryMorphology: false })).toEqual([]);
    });

    it("recalls each of 20 synthetic inflection pairs at recall@5", async () => {
      const store = await openStore(kind);
      for (const [, word] of INFLECTIONS) await put(store, `Noted on the profile: ${word} detail.`);
      await put(store, "Unrelated filler about the weather.");
      const recalled: string[] = [];
      for (const [query, word] of INFLECTIONS) {
        const rows = await search(store, query);
        if (rows.some((row) => row.record.content === `Noted on the profile: ${word} detail.`)) recalled.push(query);
      }
      console.log(`[qmorph ${kind}] inflection recall@5 ${recalled.length}/${INFLECTIONS.length}`);
      expect(recalled.length).toBe(20);
    });

    it("keeps an exact-term record above the variant-only record for each of the 20 pairs", async () => {
      const store = await openStore(kind);
      let held = 0;
      for (const [query, word] of INFLECTIONS) {
        // The variant-only record is written last, so recency would favour it on a tie.
        const exact = await put(store, `Item ${query} was listed on Monday.`);
        const variant = await put(store, `Item ${word} was listed on Monday.`);
        const ids = (await search(store, query)).map((row) => row.record.id);
        if (ids.indexOf(exact.id) === 0 && ids.indexOf(variant.id) === 1) held += 1;
        await store.delete(exact.id);
        await store.delete(variant.id);
      }
      console.log(`[qmorph ${kind}] near-form controls exact-first ${held}/${INFLECTIONS.length}`);
      expect(held).toBe(20);
    });

    it("lets no trap record match by variant or rank above the exact-match record", async () => {
      const store = await openStore(kind);
      let held = 0;
      for (const [query, trap] of TRAPS) {
        const exact = await put(store, `Item ${query} was listed on Monday.`);
        const trapRecord = await put(store, `Item ${trap} was listed on Monday.`);
        const rows = await search(store, query, { includeDiagnostics: true });
        const ids = rows.map((row) => row.record.id);
        const trapIndex = ids.indexOf(trapRecord.id);
        const noVariant = rows.every((row) => row.signals?.queryMorphology === undefined);
        if (ids.indexOf(exact.id) === 0 && (trapIndex === -1 || trapIndex > 0) && noVariant) held += 1;
        await store.delete(exact.id);
        await store.delete(trapRecord.id);
      }
      console.log(`[qmorph ${kind}] traps held ${held}/${TRAPS.length}`);
      expect(held).toBe(TRAPS.length);
    });

    it("reports the variant in diagnostics and pays it half a whole-token match", async () => {
      const store = await openStore(kind);
      await put(store, "I am allergic to peanuts.");
      const [row] = await search(store, "allergies", { includeDiagnostics: true });
      expect(row?.signals?.queryMorphology).toEqual(["allergi~allerg"]);
      expect(row?.signals?.keywordMass).toBe(0.5);
    });

    it("scores a query with no trigger word exactly as with the opt-out", async () => {
      const store = await openStore(kind);
      await put(store, "The flight leaves at 07:40 from gate B12.");
      await put(store, "Seats 14A and 14B are booked.");
      await put(store, "I am allergic to peanuts.");
      for (const text of ["When does the flight leave?", "which seats", "gate number", "peanuts"]) {
        for (const extra of [{}, { mode: "hybrid" as const }, { termSpecificity: true }]) {
          expect(JSON.stringify(await search(store, text, { includeDiagnostics: true, ...extra })))
            .toBe(JSON.stringify(await search(store, text, { includeDiagnostics: true, ...extra, queryMorphology: false })));
        }
      }
    });

    it("lets a variant-only record into a bounded recall pool", async () => {
      const store = kind === "in-memory" ? new InMemoryMemoryStore({ recallCandidateLimit: 20 }) : await (async () => {
        const dir = await mkdtemp(path.join(tmpdir(), "omega-qmorph-"));
        dirs.push(dir);
        return new FileMemoryStore(path.join(dir, "memory.json"), { recallCandidateLimit: 20 });
      })();
      // The answer is the oldest and least important record, so only the token list can bring it into the pool.
      await store.put({ scope: "workspace", workspaceId: "w", content: "I am allergic to peanuts.", tags: [], importance: 0.1 });
      for (let index = 0; index < 80; index += 1) {
        vi.setSystemTime(new Date(Date.UTC(2026, 10, 28, 12, 0, index + 1)));
        await store.put({ scope: "workspace", workspaceId: "w", content: `Filler note ${index} about the garden and the weather.`, tags: [], importance: 0.9 });
      }
      expect((await search(store, "Any allergies?")).map((row) => row.record.content)).toContain("I am allergic to peanuts.");
      expect((await search(store, "Any allergies?", { queryMorphology: false })).map((row) => row.record.content)).not.toContain("I am allergic to peanuts.");
    });

    it("leaves exact mode and keywordStem:false untouched", async () => {
      const store = await openStore(kind);
      await put(store, "I am allergic to peanuts.");
      expect(await search(store, "allergies", { keywordStem: false })).toEqual([]);
      expect(await search(store, "allergies", { mode: "exact" })).toEqual([]);
    });
  });
}
