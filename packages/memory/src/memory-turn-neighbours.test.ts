import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { explainMemoryRecall, type MemoryRecallExplanation } from "./memory-explain.js";
import type { MemorySelector } from "./memory-selection.js";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";
import type { JsonObject, MemoryQuery, MemoryRecord, MemoryRetrievalPolicy, MemorySearchResult } from "./types.js";

type MemoryRecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

const source = (turnIndex: number, sessionId = "s1", conversationId = "c1") => ({
  conversationId, sessionId, turnIndex, turnId: `${sessionId}-${turnIndex}`, speaker: turnIndex % 2 === 0 ? "user" : "assistant"
});
function turn(content: string, turnIndex: number, extra: { sessionId?: string; workspaceId?: string; metadata?: JsonObject } = {}): MemoryRecordInput {
  return { scope: "workspace", workspaceId: extra.workspaceId ?? "w", content, tags: [], importance: 0.5,
    metadata: { source: source(turnIndex, extra.sessionId), ...extra.metadata } };
}
function note(content: string, metadata?: JsonObject): MemoryRecordInput {
  return { scope: "workspace", workspaceId: "w", content, tags: [], importance: 0.5, ...(metadata === undefined ? {} : { metadata }) };
}
const ids = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.id);
const QUESTION = "cobalt expedition destination plan";
function query(retrieval: MemoryRetrievalPolicy | object = {}, limit = 10, text = "cobalt expedition destination"): MemoryQuery {
  return { text, scopes: ["workspace"], workspaceId: "w", limit,
    retrieval: { mode: "keyword", strategy: "off", ...retrieval } as MemoryRetrievalPolicy };
}

for (const backend of ["memory", "file"] as const) {
  describe(`${backend}: turnNeighbours`, () => {
    async function store() {
      if (backend === "memory") return new InMemoryMemoryStore({ embedder: null, lexical: false, graph: false });
      const dir = await mkdtemp(path.join(tmpdir(), "memory-turn-neighbours-"));
      directories.push(dir);
      return new FileMemoryStore(path.join(dir, "memory.json"), { embedder: null, lexical: false, graph: false });
    }
    type Store = Awaited<ReturnType<typeof store>>;
    /** Session s1, turns 0..9: the question matches turn 5 lexically; the answer is turn 6, with no shared term. */
    async function seed(s: Store) {
      const turns: MemoryRecord[] = [];
      for (let index = 0; index < 10; index += 1) {
        const content = index === 5 ? "user: Where did the cobalt expedition go, what destination?"
          : index === 6 ? "assistant: Reykjavik, in late March."
            : `${index % 2 === 0 ? "user" : "assistant"}: small talk number ${index}.`;
        turns.push(await s.put(turn(content, index)));
      }
      // Weaker lexical hits without source metadata fill the caller's window.
      const fillers: MemoryRecord[] = [];
      for (let index = 0; index < 14; index += 1) fillers.push(await s.put(note(`Cobalt field note ${index}.`)));
      return { turns, fillers };
    }

    it("turnNeighbours serves the evidence turn adjacent to a lexical hit", async () => {
      const s = await store(), { turns } = await seed(s);
      const off = await s.search(query());
      expect(ids(off)[0]).toBe(turns[5]!.id);
      expect(ids(off)).not.toContain(turns[6]!.id);
      expect(off).toHaveLength(10);
      const on = await s.search(query({ turnNeighbours: 1 }));
      expect(on).toHaveLength(10);
      expect(ids(on).slice(0, 3)).toEqual([turns[5]!.id, turns[4]!.id, turns[6]!.id]);
      const answer = on.find((row) => row.record.id === turns[6]!.id)!;
      expect(answer.reason).toContain("turn-neighbour");
      expect(answer.signals).toMatchObject({ turnNeighbour: { anchorId: turns[5]!.id, offset: 1 } });
      // Radius two reaches turns 3 and 7 as well, still in conversation order behind the anchor.
      const wide = await s.search(query({ turnNeighbours: 2 }));
      expect(ids(wide).slice(0, 5)).toEqual([turns[5]!.id, turns[3]!.id, turns[4]!.id, turns[6]!.id, turns[7]!.id]);
    });

    it("neighbours come only from the same session and pass admission", async () => {
      const s = await store();
      const anchor = await s.put(turn("user: Where did the cobalt expedition go, what destination?", 5));
      // Hidden: its TTL elapsed, so admission drops it and it may not ride in as a neighbour.
      const hidden = await s.put(turn("assistant: we talked before.", 4, { metadata: { expiresAt: "2020-01-01T00:00:00.000Z" } }));
      const otherSession = await s.put(turn("assistant: Oslo.", 6, { sessionId: "s2" }));
      const otherTenant = await s.put(turn("assistant: Lima.", 6, { workspaceId: "w2" }));
      const answer = await s.put(turn("assistant: Reykjavik.", 6));
      const on = await s.search(query({ turnNeighbours: 1 }));
      expect(ids(on)).toEqual([anchor.id, answer.id]);
      expect(ids(on)).not.toContain(hidden.id);
      expect(ids(on)).not.toContain(otherSession.id);
      expect(ids(on)).not.toContain(otherTenant.id);
    });

    it("turnNeighbours OFF, false, 0, 4, a string, inherited or a throwing accessor is byte-identical to omitted", async () => {
      const s = await store();
      await seed(s);
      // The default auto strategy layers the caller's policy, so an invoked accessor would surface here.
      const base = { mode: "keyword" } as const;
      const omitted = JSON.stringify(await s.search({ ...query(), retrieval: { ...base } }));
      const getter = vi.fn(() => { throw new Error("turnNeighbours getter read"); });
      const variants: object[] = [
        { ...base, turnNeighbours: false },
        { ...base, turnNeighbours: 0 },
        { ...base, turnNeighbours: 4 },
        { ...base, turnNeighbours: 1.5 },
        { ...base, turnNeighbours: "1" },
        { ...base, turnNeighbours: undefined },
        Object.assign(Object.create({ turnNeighbours: 1 }) as object, base),
        Object.defineProperty({ ...base }, "turnNeighbours", { get: getter, enumerable: true }),
        Object.defineProperty({ ...base }, "turnNeighbours", { get: getter, enumerable: false })
      ];
      for (const retrieval of variants) {
        const rows = await s.search({ ...query(), retrieval: retrieval as MemoryRetrievalPolicy });
        expect(JSON.stringify(rows)).toBe(omitted);
      }
      expect(getter).not.toHaveBeenCalled();
    });

    /** explainMemoryRecall over the seeded store, at a fixed clock. */
    async function explainer() {
      const s = await store(), { turns } = await seed(s);
      const now = () => "2030-01-01T00:00:00.000Z";
      const explain = (retrieval: object) => explainMemoryRecall(s, { ...query(), retrieval: retrieval as MemoryRetrievalPolicy }, { now });
      const base = { mode: "keyword", strategy: "off" } as const;
      const omitted = await explain({ ...base });
      expect(omitted.surfaced.map((row) => row.recordId)).not.toContain(turns[6]!.id);
      return { s, turns, explain, base, omitted };
    }
    // The explanation minus its echo of the caller's query object (which holds the variant itself).
    const view = ({ query: _query, ...rest }: MemoryRecallExplanation) => JSON.stringify(rest);
    const surfacedIds = (explanation: MemoryRecallExplanation) => explanation.surfaced.map((row) => row.recordId);

    it("explain: an accessor turnNeighbours never runs and equals omitted", async () => {
      const { explain, base, omitted } = await explainer();
      const getter = vi.fn(() => { throw new Error("turnNeighbours getter read"); });
      for (const enumerable of [true, false]) {
        const accessor = await explain(Object.defineProperty({ ...base }, "turnNeighbours", { get: getter, enumerable }));
        expect(view(accessor)).toBe(view(omitted));
      }
      expect(getter).not.toHaveBeenCalled();
    });

    it("explain: an inherited turnNeighbours: 1 equals omitted", async () => {
      const { explain, base, omitted } = await explainer();
      const inherited = await explain(Object.assign(Object.create({ turnNeighbours: 1 }) as object, base));
      expect(view(inherited)).toBe(view(omitted));
    });

    it("explain: own data turnNeighbours: 1 expands exactly as search does (positive control)", async () => {
      const { s, turns, explain, base } = await explainer();
      const search = await s.search(query({ turnNeighbours: 1 }));
      const own = await explain({ ...base, turnNeighbours: 1 });
      expect(surfacedIds(own)).toEqual(ids(search));
      expect(surfacedIds(own).slice(0, 3)).toEqual([turns[5]!.id, turns[4]!.id, turns[6]!.id]);
    });

    it("explain: own NON-enumerable data turnNeighbours: 1 expands as search does", async () => {
      const { s, turns, explain, base } = await explainer();
      const hidden = Object.defineProperty({ ...base }, "turnNeighbours", { value: 1, enumerable: false });
      const search = await s.search({ ...query(), retrieval: hidden as MemoryRetrievalPolicy });
      expect(ids(search)).toContain(turns[6]!.id);
      expect(surfacedIds(await explain(hidden))).toEqual(ids(search));
    });

    it("anchors keep rank order and the caller limit is respected", async () => {
      const s = await store();
      // Three sessions, each with one lexical hit of strictly decreasing strength (each hit's words contain the next one's, so
      // no two scores tie and the order does not depend on how ties are broken) and silent neighbours around it.
      const a = await s.put(turn("cobalt expedition destination plan", 5, { sessionId: "a" }));
      const a4 = await s.put(turn("ok", 4, { sessionId: "a" }));
      const a6 = await s.put(turn("sure", 6, { sessionId: "a" }));
      const b = await s.put(turn("cobalt expedition destination notes", 2, { sessionId: "b" }));
      const b1 = await s.put(turn("fine", 1, { sessionId: "b" }));
      const b3 = await s.put(turn("yes", 3, { sessionId: "b" }));
      // c's next turn is ALSO a ranked hit lower down: it moves up behind its anchor and appears once.
      const c = await s.put(turn("cobalt destination", 7, { sessionId: "c" }));
      const c8 = await s.put(turn("cobalt", 8, { sessionId: "c" }));
      const off = await s.search(query({}, 10, QUESTION));
      expect(ids(off)).toEqual([a.id, b.id, c.id, c8.id]);
      const on = await s.search(query({ turnNeighbours: 1 }, 10, QUESTION));
      expect(ids(on)).toEqual([a.id, a4.id, a6.id, b.id, b1.id, b3.id, c.id, c8.id]);
      expect(new Set(ids(on)).size).toBe(on.length);
      const tight = await s.search(query({ turnNeighbours: 1 }, 5, QUESTION));
      expect(ids(tight)).toEqual([a.id, a4.id, a6.id, b.id, b1.id]);
      // Anchors keep their relative rank order under every limit.
      for (let limit = 1; limit <= 10; limit += 1) {
        const rows = await s.search(query({ turnNeighbours: 1 }, limit, QUESTION));
        expect(rows.length).toBeLessThanOrEqual(limit);
        const anchors = ids(rows).filter((id) => ids(off).includes(id) && id !== c8.id);
        expect(anchors).toEqual(ids(off).filter((id) => anchors.includes(id)));
        expect(ids(rows)[0]).toBe(a.id);
      }
    });

    it("a promoted reply stays directly behind its ASK", async () => {
      const s = await store();
      const rows: MemoryRecord[] = [];
      for (let index = 0; index < 10; index += 1) {
        const content = index === 5 ? "user: where did the cobalt expedition go?"
          : index === 6 ? "assistant: the cobalt crew went to Reykjavik."
            : `${index % 2 === 0 ? "user" : "assistant"}: small talk number ${index}.`;
        rows.push(await s.put(turn(content, index)));
      }
      const text = "where did the cobalt expedition go";
      const off = await s.search(query({ replyPromotion: true }, 10, text));
      expect(ids(off).slice(0, 2)).toEqual([rows[5]!.id, rows[6]!.id]);
      expect(off[1]!.reply?.completes).toBe(rows[5]!.id);
      const on = await s.search(query({ replyPromotion: true, turnNeighbours: 1 }, 10, text));
      expect(ids(on).slice(0, 3)).toEqual([rows[5]!.id, rows[6]!.id, rows[4]!.id]);
      expect(on[1]!.reply?.completes).toBe(rows[5]!.id);
      const tight = await s.search(query({ replyPromotion: true, turnNeighbours: 1 }, 2, text));
      expect(ids(tight)).toEqual([rows[5]!.id, rows[6]!.id]);
    });

    it("non-turn records are never expanded", async () => {
      const s = await store();
      // A derived fact citing turn 5 is not itself a raw turn, and a plain document has no source position.
      const fact = await s.put(note("cobalt expedition destination was Reykjavik", {
        source: source(5), fact: { subject: "cobalt expedition", attribute: "destination", value: "Reykjavik" } }));
      const document = await s.put(note("cobalt expedition destination brochure"));
      const before = await s.put(turn("user: hello there", 4));
      const after = await s.put(turn("assistant: hi", 6));
      // Control: a raw turn in another session IS expanded in the same search.
      const rawAnchor = await s.put(turn("user: cobalt expedition?", 2, { sessionId: "y" }));
      const rawNext = await s.put(turn("assistant: Lima", 3, { sessionId: "y" }));
      const off = await s.search(query());
      const on = await s.search(query({ turnNeighbours: 3 }));
      expect(ids(off)).toContain(rawAnchor.id);
      expect(ids(off)).not.toContain(rawNext.id);
      expect(ids(on)).toContain(rawNext.id);
      expect(ids(on).filter((id) => id !== rawNext.id)).toEqual(ids(off));
      expect(ids(on)).toContain(fact.id);
      expect(ids(on)).toContain(document.id);
      expect(ids(on)).not.toContain(before.id);
      expect(ids(on)).not.toContain(after.id);
      // Exact lookups are literal: a raw-turn hit is not expanded either.
      const exactAnchor = await s.put(turn("user: the cobalt expedition destination", 5, { sessionId: "x" }));
      const exactNext = await s.put(turn("assistant: Reykjavik", 6, { sessionId: "x" }));
      const exactOff = await s.search(query({ mode: "exact" }));
      const exactOn = await s.search(query({ mode: "exact", turnNeighbours: 2 }));
      expect(JSON.stringify(exactOn)).toBe(JSON.stringify(exactOff));
      expect(ids(exactOn)).toContain(exactAnchor.id);
      expect(ids(exactOn)).not.toContain(exactNext.id);
    });
  });
}

describe("InMemoryMemoryStore: post-selection turnNeighbours laws", () => {
  const pickByRefs = (
    refs: readonly string[],
    onSelect?: () => Promise<void>
  ): { selector: MemorySelector; calls: () => number } => {
    let count = 0;
    return {
      calls: () => count,
      selector: {
        id: "test-selector",
        async select(request) {
          count += 1;
          if (onSelect !== undefined) await onSelect();
          const labels = refs
            .map((ref) => request.candidates.find((candidate) => candidate.ref === ref)?.id)
            .filter((label): label is string => label !== undefined);
          return { text: labels.map((label) => `[${label}]`).join(" ") };
        }
      }
    };
  };

  it("caps post-selection turn-neighbour expansion strictly to query.limit", async () => {
    const s = new InMemoryMemoryStore({ embedder: null, lexical: false, graph: false });
    await s.put(turn("user: setup context alpha", 4, { sessionId: "s1" }));
    const s1Anchor = await s.put(turn("user: cobalt expedition destination alpha?", 5, { sessionId: "s1" }));
    await s.put(turn("assistant: Reykjavik alpha.", 6, { sessionId: "s1" }));
    await s.put(turn("user: setup context beta", 4, { sessionId: "s2" }));
    const s2Anchor = await s.put(turn("user: cobalt expedition destination beta?", 5, { sessionId: "s2" }));
    await s.put(turn("assistant: Oslo beta.", 6, { sessionId: "s2" }));
    // Add extra lexical hits so ranked.length > limit and answer-time selection actually dispatches.
    for (let i = 0; i < 6; i += 1) {
      await s.put(note(`Cobalt expedition field note ${i}.`));
    }

    const pick = pickByRefs([s1Anchor.id, s2Anchor.id]);
    const rows = await s.search(
      query({ turnNeighbours: 1, answerTimeSelection: true, selectionNoPad: true }, 2),
      { selector: pick.selector }
    );
    expect(pick.calls()).toBe(1);
    expect(rows.length).toBeLessThanOrEqual(2);
    expect(ids(rows)[0]).toBe(s1Anchor.id);
  });

  it("withholds superseded turns from post-selection turn-neighbour expansion (both pre-existing and concurrent)", async () => {
    const s = new InMemoryMemoryStore({ embedder: null, lexical: false, graph: false });
    const prev = await s.put(turn("user: earlier context before expedition question", 4));
    const anchor = await s.put(turn("user: Where did the cobalt expedition go, what destination?", 5));
    const staleNext = await s.put(turn("assistant: Stale answer Lisbon.", 6));
    await s.put(note("Correction: cobalt expedition went to Reykjavik.", { supersedes: [staleNext.id] }));
    for (let i = 0; i < 8; i += 1) {
      await s.put(note(`Cobalt expedition field note ${i}.`));
    }

    const pick1 = pickByRefs([anchor.id]);
    const rows = await s.search(
      query({ turnNeighbours: 1, answerTimeSelection: true, selectionNoPad: true }, 6),
      { selector: pick1.selector }
    );
    expect(pick1.calls()).toBe(1);
    expect(ids(rows)).toContain(anchor.id);
    expect(ids(rows)).toContain(prev.id);
    expect(ids(rows)).not.toContain(staleNext.id);
    expect(rows.length).toBeLessThanOrEqual(6);

    // Concurrent supersession while the selector is in flight must also withhold the neighbour.
    const s2 = new InMemoryMemoryStore({ embedder: null, lexical: false, graph: false });
    const prev2 = await s2.put(turn("user: earlier context before expedition question", 4));
    const anchor2 = await s2.put(turn("user: Where did the cobalt expedition go, what destination?", 5));
    const laterSuperseded = await s2.put(turn("assistant: Stale answer Porto.", 6));
    for (let i = 0; i < 8; i += 1) {
      await s2.put(note(`Cobalt expedition field note ${i}.`));
    }
    const pick2 = pickByRefs([anchor2.id], async () => {
      await s2.put(note("Correction: cobalt expedition went to Bergen.", { supersedes: [laterSuperseded.id] }));
    });
    const rows2 = await s2.search(
      query({ turnNeighbours: 1, answerTimeSelection: true, selectionNoPad: true }, 6),
      { selector: pick2.selector }
    );
    expect(pick2.calls()).toBe(1);
    expect(ids(rows2)).toContain(anchor2.id);
    expect(ids(rows2)).toContain(prev2.id);
    expect(ids(rows2)).not.toContain(laterSuperseded.id);
  });

  it("enforces positive minScore on post-selection turn-neighbour expansion", async () => {
    const s = new InMemoryMemoryStore({ embedder: null, lexical: false, graph: false });
    await s.put(turn("user: unrelated banter before", 4));
    const anchor = await s.put(turn("user: cobalt expedition destination?", 5));
    const zeroScoreNext = await s.put(turn("assistant: Reykjavik.", 6));
    for (let i = 0; i < 8; i += 1) {
      await s.put(note(`Cobalt expedition destination field note ${i}.`));
    }

    const pick = pickByRefs([anchor.id]);
    const rows = await s.search(
      query({ turnNeighbours: 1, minScore: 0.5, answerTimeSelection: true, selectionNoPad: true }, 6),
      { selector: pick.selector }
    );
    expect(pick.calls()).toBe(1);
    expect(ids(rows)).toContain(anchor.id);
    expect(ids(rows)).not.toContain(zeroScoreNext.id);
  });
});
