import { describe, expect, it } from "vitest";
import { stemLexicalToken } from "./lexical/bm25.js";
import { lexicalTokens } from "./lexical/tokenize.js";
import { compareMemoryRecordTie } from "./rank/tie-break.js";
import { MemoryRecallPoolIndex } from "./stores/recall-pool.js";
import type { MemoryRecord } from "./types.js";

// the pool picks its three lists without sorting every admitted record. This is the sort-every-record law it
// replaced, run beside it on records with many tied importances, timestamps and term weights.
function referencePool(
  admitted: readonly MemoryRecord[],
  queryText: string,
  limit: number,
): MemoryRecord[] | undefined {
  if (!Number.isFinite(limit) || admitted.length <= limit) return undefined;
  const stemmed = (text: string) => [...new Set(lexicalTokens(text).map(stemLexicalToken))];
  const postings = new Map<string, Set<string>>();
  for (const record of admitted)
    for (const token of stemmed(`${record.content} ${record.tags.join(" ")}`)) {
      let ids = postings.get(token);
      if (ids === undefined) postings.set(token, (ids = new Set()));
      ids.add(record.id);
    }
  const position = new Map<string, number>();
  admitted.forEach((record, index) => position.set(record.id, index));
  const picked = new Set<number>();
  const weights = new Map<number, number>();
  for (const token of stemmed(queryText)) {
    const ids = postings.get(token);
    if (ids === undefined) continue;
    const holding: number[] = [];
    for (const id of ids) {
      const index = position.get(id);
      if (index !== undefined) holding.push(index);
    }
    const weight = 1 / holding.length;
    for (const index of holding) weights.set(index, (weights.get(index) ?? 0) + weight);
  }
  const importanceOf = (record: MemoryRecord) =>
    Number.isFinite(record.importance) ? Math.max(0, record.importance) : 0.5;
  const desc = (left: string, right: string) => (left < right ? 1 : left > right ? -1 : 0);
  const recency = (index: number) => admitted[index]!.updatedAt;
  const best = (indexes: Iterable<number>, order: (left: number, right: number) => number) => {
    for (const index of [...indexes]
      .sort(
        (left, right) =>
          order(left, right) ||
          compareMemoryRecordTie(admitted[left]!, admitted[right]!) ||
          left - right,
      )
      .slice(0, limit))
      picked.add(index);
  };
  best(
    weights.keys(),
    (left, right) =>
      weights.get(right)! - weights.get(left)! || desc(recency(left), recency(right)),
  );
  best(admitted.keys(), (left, right) => desc(recency(left), recency(right)));
  best(
    admitted.keys(),
    (left, right) => importanceOf(admitted[right]!) - importanceOf(admitted[left]!),
  );
  return admitted.filter((_, index) => picked.has(index));
}

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
}

const WORDS = [
  "seat",
  "seats",
  "plan",
  "planning",
  "invoice",
  "invoices",
  "payment",
  "terms",
  "net",
  "ada",
  "chen",
  "cedar",
  "hall",
];

describe("recall pool picks exactly the records the full sort picks", () => {
  it("over random corpora with heavy ties", () => {
    for (let trial = 0; trial < 40; trial += 1) {
      const rand = rng(trial + 1);
      const count = 50 + Math.floor(rand() * 400),
        limit = 1 + Math.floor(rand() * 60);
      const stamps = Array.from({ length: 1 + Math.floor(rand() * 12) }, (_, i) =>
        new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
      );
      const records: MemoryRecord[] = Array.from({ length: count }, (_, i) => {
        const at = stamps[Math.floor(rand() * stamps.length)]!;
        const words = Array.from(
          { length: 1 + Math.floor(rand() * 6) },
          () => WORDS[Math.floor(rand() * WORDS.length)],
        );
        return {
          id: `mem_${trial}_${String(Math.floor(rand() * count * 3)).padStart(5, "0")}_${i}`,
          scope: "session",
          sessionId: "s",
          content: words.join(" "),
          tags: rand() < 0.2 ? ["plan"] : [],
          importance: rand() < 0.1 ? Number.NaN : Math.floor(rand() * 4) / 4,
          createdAt: at,
          updatedAt: at,
          ...(rand() < 0.3 ? { kind: "episodic" as const } : {}),
        };
      });
      const held = new Map(records.map((record) => [record.id, record] as const));
      const admitted = records.filter((_, i) => i % 7 !== 3);
      const query = Array.from(
        { length: 1 + Math.floor(rand() * 3) },
        () => WORDS[Math.floor(rand() * WORDS.length)],
      ).join(" ");
      const index = new MemoryRecallPoolIndex();
      const got = index.pool(admitted, query, limit, held);
      const want = referencePool(admitted, query, limit);
      expect(got?.map((record) => record.id)).toEqual(want?.map((record) => record.id));
    }
  });

  it("keeps the same picks on inputs ordered against the pivot (ascending, descending, organ pipe)", () => {
    const at = (day: number) => new Date(Date.UTC(2026, 0, 1) + day * 60_000).toISOString();
    const shapes: Record<string, (i: number, n: number) => number> = {
      ascending: (i) => i,
      descending: (i, n) => n - i,
      pipe: (i, n) => (i < n / 2 ? i : n - i),
      valley: (i, n) => (i < n / 2 ? n - i : i),
    };
    for (const [name, shape] of Object.entries(shapes)) {
      const n = 3000;
      const records: MemoryRecord[] = Array.from({ length: n }, (_, i) => ({
        id: `mem_${name}_${String(i).padStart(5, "0")}`,
        scope: "session",
        sessionId: "s",
        content: i % 3 === 0 ? "seat plan" : "other words",
        tags: [],
        importance: (i % 11) / 10,
        createdAt: at(shape(i, n)),
        updatedAt: at(shape(i, n)),
      }));
      const held = new Map(records.map((record) => [record.id, record] as const));
      const got = new MemoryRecallPoolIndex().pool(records, "seat plan", 500, held);
      expect(got?.map((record) => record.id)).toEqual(
        referencePool(records, "seat plan", 500)?.map((record) => record.id),
      );
    }
  });
});
