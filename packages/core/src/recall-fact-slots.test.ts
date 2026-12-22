import { describe, expect, it } from "vitest";
import { DERIVED_RECORD_SLOT_CAP, isDerivedRecallRecord, rareQueryTokens, reserveFactSlots } from "./recall-fact-slots.js";
import type { MemoryQuery, MemoryRecord, MemorySearchResult } from "./types.js";

// derived episodes never take the slots of the facts that answer the query.

const row = (id: string, content: string, extra: Partial<MemoryRecord> = {}, score = 1): MemorySearchResult => ({
  record: { id, scope: "workspace", content, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...extra } as MemoryRecord,
  score
});
const primaryQuery: MemoryQuery = { text: "q", scopes: ["workspace"], workspaceId: "shared", limit: 8 };

describe("reserveFactSlots", () => {
  it("extracts identifiers only", () => {
    expect(rareQueryTokens("What is the vault code for agent a00911?")).toEqual(["a00911"]);
    expect(rareQueryTokens("Where did I travel in 2023 with my co-worker?")).toEqual([]);
    expect(rareQueryTokens("Status of PROJ-2453 and order 123456")).toEqual(["proj-2453", "123456"]);
  });

  it("recognises derived records by tag, metadata and content", () => {
    expect(isDerivedRecallRecord(row("1", "Task [completed|verify:skipped]: q").record)).toBe(true);
    expect(isDerivedRecallRecord(row("2", "x", { tags: ["omega:action-episode"] }).record)).toBe(true);
    expect(isDerivedRecallRecord(row("3", "x", { tags: ["dream-lesson", "cross-session"] }).record)).toBe(true);
    expect(isDerivedRecallRecord(row("4", "x", { tags: ["dream-lesson", "preference-profile"] }).record)).toBe(false);
    expect(isDerivedRecallRecord(row("5", "The vault code for agent a00911 is VC1.").record)).toBe(false);
  });

  it("puts the matching fact first and caps derived rows", async () => {
    const primary = Array.from({ length: 8 }, (_, i) => row(`t${i}`, `Task [completed|verify:skipped]: What is the vault code for agent a0${i}?`, { tags: ["episode"] }));
    const widened = [...primary, ...Array.from({ length: 20 }, (_, i) => row(`f${i}`, `The vault code for agent a${i} is VC${i}.`))];
    const out = await reserveFactSlots({
      results: primary,
      query: "What is the vault code for agent a00911?",
      primaryQuery,
      limit: 8,
      search: async (q) => (q.text === "a00911" ? [row("hit", "The vault code for agent a00911 is VC911.")] : widened)
    });
    expect(out[0]!.record.id).toBe("hit");
    expect(out).toHaveLength(8);
    expect(out.filter((r) => isDerivedRecallRecord(r.record))).toHaveLength(DERIVED_RECORD_SLOT_CAP);
  });

  it("leaves ordinary recall alone and never lets id-search rows push out every ranked fact", async () => {
    const answer = row("answer", "My coworker on the billing team is Dana Smith.");
    const untouched = await reserveFactSlots({ results: [answer], query: "Who is my co-worker in 2023?", primaryQuery, limit: 8, search: async () => { throw new Error("must not search"); } });
    expect(untouched.map((r) => r.record.id)).toEqual(["answer"]);

    const ranked = Array.from({ length: 4 }, (_, i) => row(`r${i}`, `Order note ${i}`));
    const out = await reserveFactSlots({
      results: ranked,
      query: "What happened to order 123456?",
      primaryQuery,
      limit: 4,
      search: async () => Array.from({ length: 16 }, (_, i) => row(`x${i}`, `Shipment 123456 line ${i}`))
    });
    expect(out).toHaveLength(4);
    expect(out.filter((r) => r.record.id.startsWith("x"))).toHaveLength(2);
    expect(out.filter((r) => r.record.id.startsWith("r"))).toHaveLength(2);
  });
});
