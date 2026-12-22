import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildConversationFactValidity, conversationFactValidityJson } from "./extract/conversation-facts.js";
import { explainMemoryRecall } from "./memory-explain.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";
import { planMemoryQueryVariants } from "./strategy/query-variants.js";
import type { MemoryQuery, MemoryRecord, MemoryRetrievalPolicy, MemorySearchResult } from "./types.js";

// Default-shaped recall (the store query the runtime profile builds) with retrieval.factSourceFusion true: the fold
// runs late, after demotion, support linking and the validity preference, so the fusion credit survives them.
// Evidence class: deterministic synthetic fixtures; no model call and no benchmark data.

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
const ids = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.id);

function turn(content: string, turnIndex: number, extra: Partial<MemoryRecord> = {}): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> {
  return { scope: "workspace", workspaceId: "w", kind: "episodic", content, tags: [], importance: 0, ...extra,
    metadata: { source: { conversationId: "conversation", sessionId: "source-a", turnIndex, turnId: `source-a-${turnIndex}`,
      speaker: "Ada", timestamp: "2023-10-04T12:00:00Z" }, ...(extra.metadata ?? {}) } };
}
function fact(content: string, sourceRecordIds: string[], extra: Partial<MemoryRecord> = {}): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> {
  return { scope: "workspace", workspaceId: "w", kind: "semantic", content, tags: [], importance: 0, ...extra,
    metadata: { fact: { version: "conversation-fact/v1", subjectId: "person:ada", assertionStatus: "asserted",
      sourceRecordIds, sourceTurnIds: [], sourceSpans: [] }, ...(extra.metadata ?? {}) } };
}
const BASE_POLICY: MemoryRetrievalPolicy = { strategy: "off", mode: "keyword" };
/** The store query of the runtime default profile (contexts.ts RUNTIME_DEFAULT_RECALL), limit 10. */
// brief: "In RUNTIME_DEFAULT_RECALL set joinCompletion: false and lexicalAssociation: false (in place)"; paired RED: contexts-default-profile.test.ts PROFILE_JOIN_LEXICAL_OFF.
const DEFAULT_SHAPED = {
  mode: "hybrid", answerFromRecalledEvidence: true, gistRescue: true, preferenceIntent: true, predicatePairRecall: true,
  eventRangeExecute: true, termSpecificity: true, rankResolution: true, joinCompletion: false, replyPromotion: true,
  replyQueryGate: true, lexicalAssociation: false, legInterleave: true, contextKeys: true, gistBlend: true,
  factSourceFusion: true, factAugmentedKey: true, gistMargin: true, selectionNoPad: true, queryCenteredWindow: true,
  recencyFromValidTime: true, supersessionDemotion: true, supersessionOrder: true,
  boundedQueryVariants: "fast", turnNeighbours: 1, rankFusion: "rrf", episodicContext: false,
  conversationFactValidity: "auto", selectionRerank: "off", includeDiagnostics: false, answerTimeSelection: false, strategy: "auto"
} as MemoryRetrievalPolicy;
const TEXT = "museum pottery workshop";
function query(retrieval: MemoryRetrievalPolicy, text = TEXT, limit = 10, extra: Partial<MemoryQuery> = {}): MemoryQuery {
  return { text, scopes: ["workspace"], workspaceId: "w", limit, now: "2026-01-01T00:00:00Z", retrieval, ...extra };
}

for (const backend of ["memory", "file"] as const) {
  describe(`${backend}: default-shaped factSourceFusion`, () => {
    const options = { embedder: null, lexical: false, graph: false } as const;
    async function store(): Promise<MemoryStore> {
      if (backend === "memory") return new InMemoryMemoryStore(options);
      const dir = await mkdtemp(path.join(tmpdir(), "memory-fact-source-fusion-default-"));
      dirs.push(dir);
      return new FileMemoryStore(path.join(dir, "records.json"), options);
    }
    /** Noise turns and facts that match every query word, source turns that match one, one fact per source turn. */
    async function seeded(s: MemoryStore, extra: Partial<MemoryRecord> = {}, noiseCount = 60) {
      const sources: MemoryRecord[] = [];
      for (let i = 0; i < 3; i += 1) sources.push(await s.put(turn(`I went to the museum on day ${i}.`, 100 + i, extra)));
      const noise: MemoryRecord[] = [];
      for (let i = 0; i < noiseCount; i += 1) noise.push(await s.put(turn(`museum pottery workshop museum pottery workshop note ${i}`, i, extra)));
      const facts: MemoryRecord[] = [];
      for (let i = 0; i < 3; i += 1) facts.push(await s.put(fact(`Ada attended a museum pottery workshop on day ${i}.`, [sources[i]!.id], extra)));
      return { noise, sources, facts };
    }
    const search = (s: MemoryStore, retrieval: MemoryRetrievalPolicy, text?: string, limit?: number) => s.search(query(retrieval, text, limit));
    const off = { ...DEFAULT_SHAPED, factSourceFusion: false } as MemoryRetrievalPolicy;

    for (const agentDefault of [false, true]) {
      const retrieval = { ...DEFAULT_SHAPED, answerTimeSelection: agentDefault } as MemoryRetrievalPolicy;
      it(`DEFAULT_SHAPED: a source turn reached through its fact enters the top-k${agentDefault ? " (answerTimeSelection true)" : ""}`, async () => {
        const s = await store();
        const { sources } = await seeded(s);
        const sourceIds = new Set(sources.map((record) => record.id));
        const without = await search(s, { ...retrieval, factSourceFusion: false });
        expect(ids(without).filter((id) => sourceIds.has(id))).toEqual([]);
        const rows = await search(s, retrieval);
        expect(ids(rows).filter((id) => sourceIds.has(id)).length).toBeGreaterThan(0);
        expect(rows).toHaveLength(without.length);
      });
    }

    it("DEFAULT_SHAPED: no returned fact row has a present same-binding source row outside a dialogue group", async () => {
      const s = await store();
      const { sources, facts } = await seeded(s);
      const rows = await search(s, DEFAULT_SHAPED);
      const returned = new Set(ids(rows));
      expect(ids(rows).some((id) => sources.some((record) => record.id === id))).toBe(true);
      for (const [index, record] of facts.entries()) {
        if (returned.has(sources[index]!.id)) expect(returned.has(record.id)).toBe(false);
      }
    });

    it("DEFAULT_SHAPED: each folded fact id is listed on its source as signals.factSourceFusion.factIds", async () => {
      const s = await store();
      const { sources, facts } = await seeded(s);
      const rows = await search(s, DEFAULT_SHAPED);
      let checked = 0;
      for (const row of rows) {
        const index = sources.findIndex((record) => record.id === row.record.id);
        if (index < 0) continue;
        checked += 1;
        expect(row.signals?.factSourceFusion).toEqual({ factIds: [facts[index]!.id] });
      }
      expect(checked).toBeGreaterThan(0);
    });

    it("gistBlend key alone (no embedder) no longer holds fusion off", async () => {
      const s = await store();
      const { sources } = await seeded(s);
      const sourceIds = new Set(sources.map((record) => record.id));
      const rows = await s.search(query({ ...BASE_POLICY, factSourceFusion: true, gistBlend: true }, TEXT, 4));
      expect(ids(rows).filter((id) => sourceIds.has(id)).length).toBeGreaterThan(0);
    });

    it("DEFAULT_SHAPED plan path: \"When did Ada attend the museum pottery workshop?\" returns no fact row beside its present source outside a group", async () => {
      const s = await store();
      const { sources, facts } = await seeded(s);
      const text = "When did Ada attend the museum pottery workshop?";
      expect(planMemoryQueryVariants(text, DEFAULT_SHAPED)).toBeDefined();
      const rows = await search(s, DEFAULT_SHAPED, text);
      const returned = new Set(ids(rows));
      expect(sources.some((record) => returned.has(record.id))).toBe(true);
      for (const [index, record] of facts.entries()) {
        if (returned.has(sources[index]!.id) && !rows.some((row) => row.dialogueGroup?.recordIds.includes(record.id))) {
          expect(returned.has(record.id)).toBe(false);
        }
      }
    });

    // The docs promise a bounded reciprocal-rank credit, not a place above every uncredited row. So the test asserts the
    // bound: a credit never lowers a source (each credited source returned with fusion off sits no lower with it on) and
    // the uncredited rows keep their relative order.
    it("DEFAULT_SHAPED plan path: a credited source never ranks lower than without fusion and uncredited rows keep their order", async () => {
      const s = await store();
      await seeded(s);
      const text = "When did Ada attend the museum pottery workshop?";
      expect(planMemoryQueryVariants(text, DEFAULT_SHAPED)).toBeDefined();
      const rows = await search(s, DEFAULT_SHAPED, text);
      const without = ids(await search(s, { ...DEFAULT_SHAPED, factSourceFusion: false } as MemoryRetrievalPolicy, text));
      const credited = rows.filter((row) => row.signals?.factSourceFusion !== undefined);
      expect(credited.length).toBeGreaterThan(0);
      for (const row of credited) {
        const before = without.indexOf(row.record.id);
        if (before >= 0) expect(ids(rows).indexOf(row.record.id)).toBeLessThanOrEqual(before);
      }
      const uncredited = rows.filter((row) => row.signals?.factSourceFusion === undefined).map((row) => row.record.id);
      const order = (list: readonly string[]) => list.filter((id) => uncredited.includes(id) && without.includes(id));
      expect(order(ids(rows))).toEqual(order(without));
    });

    it("DEFAULT_SHAPED + ownerId: a folded preference fact is not re-added by preference intent", async () => {
      const s = await store();
      const own = { ownerId: "u1" } as Partial<MemoryRecord>;
      const noise: MemoryRecord[] = [];
      for (let i = 0; i < 12; i += 1) noise.push(await s.put(turn(`ceramics studio recommend museum note ${i} ceramics studio`, i, own)));
      const source = await s.put(turn("I love the museum tours.", 30, { ...own, metadata: { source: { conversationId: "conversation", sessionId: "source-a",
        turnIndex: 30, turnId: "source-a-30", speaker: "u1", role: "user", timestamp: "2023-10-04T12:00:00Z" } } }));
      const preference = await s.put(fact("u1 likes ceramics studio museum tours.", [source.id], { ...own, kind: "preference" }));
      const text = "Can you recommend a ceramics studio museum?";
      const retrieval = DEFAULT_SHAPED;
      const rows = await s.search(query(retrieval, text, 10, { ownerId: "u1" } as Partial<MemoryQuery>));
      expect(ids(rows)).not.toContain(preference.id);
      const credited = rows.find((row) => row.record.id === source.id);
      expect(credited?.signals?.factSourceFusion).toEqual({ factIds: [preference.id] });
    });

    // Controls: green at T and after.
    it("DEFAULT_SHAPED: a store with no creditable fact is byte-identical to factSourceFusion:false", async () => {
      const s = await store();
      for (let i = 0; i < 12; i += 1) await s.put(turn(`museum pottery workshop museum pottery workshop note ${i}`, i));
      for (let i = 0; i < 3; i += 1) await s.put(turn(`I went to the museum on day ${i}.`, 20 + i));
      // A fact whose source is absent folds nothing.
      await s.put(fact("Ada attended a museum pottery workshop on day 9.", ["missing-source"]));
      const on = await search(s, DEFAULT_SHAPED);
      expect(JSON.stringify(on)).toBe(JSON.stringify(await search(s, off)));
    });

    it("DEFAULT_SHAPED: factSourceFusion false, inherited and accessor are byte-identical to absent", async () => {
      const s = await store();
      await seeded(s);
      const { factSourceFusion: _drop, ...rest } = DEFAULT_SHAPED as Record<string, unknown>;
      const absent = JSON.stringify(await search(s, rest as MemoryRetrievalPolicy));
      expect(JSON.stringify(await search(s, off))).toBe(absent);
      expect(JSON.stringify(await search(s, Object.assign(Object.create({ factSourceFusion: true }) as MemoryRetrievalPolicy, rest)))).toBe(absent);
      let invoked = 0;
      const accessor = Object.defineProperty({ ...rest }, "factSourceFusion", { enumerable: true, configurable: true,
        get() { invoked += 1; return true; } }) as MemoryRetrievalPolicy;
      expect(JSON.stringify(await search(s, accessor))).toBe(absent);
      expect(invoked).toBe(0);
    });

    it("DEFAULT_SHAPED: does not surface a record OFF admission hides (other workspace, expired, superseded)", async () => {
      const s = await store();
      await seeded(s, {}, 8);
      const other = await s.put(turn("museum pottery workshop in the other workspace", 40, { workspaceId: "other" }));
      const expired = await s.put(turn("museum pottery workshop expired note", 41, { metadata: { expiresAt: "2000-01-01T00:00:00.000Z" } }));
      const old = await s.put(turn("museum pottery workshop old note", 42));
      await s.put(turn("museum pottery workshop new note", 43, { metadata: { supersedes: [old.id] } }));
      for (const id of [other.id, expired.id, old.id]) await s.put(fact("Ada museum pottery workshop fact about a hidden turn.", [id]));
      const without = await search(s, off, undefined, 50);
      const on = await search(s, DEFAULT_SHAPED, undefined, 50);
      for (const id of [other.id, expired.id, old.id]) {
        expect(ids(without)).not.toContain(id);
        expect(ids(on)).not.toContain(id);
      }
      for (const id of ids(on)) expect(ids(without)).toContain(id);
    });

    it("DEFAULT_SHAPED: a fact naming another workspace's turn folds nothing and credits nothing", async () => {
      const s = await store();
      const { sources } = await seeded(s, {}, 8);
      const other = await s.put(turn("I went to the museum in another workspace.", 50, { workspaceId: "other", scope: "workspace" }));
      const stray = await s.put(fact("Ada attended a museum pottery workshop elsewhere.", [other.id]));
      const rows = await search(s, DEFAULT_SHAPED, undefined, 50);
      expect(ids(rows)).toContain(stray.id);
      expect(ids(rows)).not.toContain(other.id);
      for (const row of rows) {
        const listed = (row.signals?.factSourceFusion as { factIds?: string[] } | undefined)?.factIds ?? [];
        expect(listed).not.toContain(stray.id);
      }
      expect(sources.length).toBe(3);
    });

    it("DEFAULT_SHAPED: explain and search report the same rows", async () => {
      const s = await store();
      await seeded(s);
      const q = query(DEFAULT_SHAPED);
      const explained = (await explainMemoryRecall(s, q)).surfaced.map((entry: { readonly recordId: string }) => entry.recordId);
      expect(explained).toEqual(ids(await s.search(q)));
    });

    it("plan path: with a closed fact F_old and an open F_new of the same family and both sources present, F_old does not outrank S_new in the returned order", async () => {
      const s = await store();
      const text = "When did Ada attend the museum pottery workshop?";
      expect(planMemoryQueryVariants(text, DEFAULT_SHAPED)).toBeDefined();
      const sourceOf = (turnIndex: number, timestamp: string) => ({ conversationId: "conversation", sessionId: "source-a", turnIndex, turnId: `source-a-${turnIndex}`, speaker: "Ada", timestamp });
      const sOld = await s.put(turn("I went to the museum in spring.", 100, { metadata: { source: sourceOf(100, "2023-04-04T12:00:00.000Z") } }));
      const sNew = await s.put(turn("I went to the museum in autumn.", 101, { metadata: { source: sourceOf(101, "2023-10-04T12:00:00.000Z") } }));
      for (let i = 0; i < 60; i += 1) await s.put(turn(`museum pottery workshop museum pottery workshop note ${i}`, i));
      const validFact = (content: string, source: MemoryRecord, object: string, close?: string) => {
        const src = sourceOf(source.metadata?.["source"] === undefined ? 0 : (source.metadata["source"] as { turnIndex: number }).turnIndex, (source.metadata!["source"] as { timestamp: string }).timestamp);
        const body: Record<string, unknown> = { version: "conversation-fact/v1", subjectId: JSON.stringify(["conversation", "participant", "ada"]), subject: "Ada",
          relation: "state:hobby", object, event: false, negated: false, assertionStatus: "asserted", participants: [{ id: "ada", name: "Ada" }],
          sourceRecordIds: [source.id], sourceTurnIds: [], sourceSpans: [] };
        const validity = buildConversationFactValidity("semantic", body, src)!;
        const closed = close === undefined ? validity : { ...validity, validTo: close, supersededBy: "later-fact", closureReason: "update" as const };
        return { ...fact(content, [source.id]), metadata: { source: src, fact: { ...body, validity: conversationFactValidityJson(closed) } } };
      };
      const fOld = await s.put(validFact("Ada attended the museum pottery workshop in spring.", sOld, "pottery", "2023-10-04T12:00:00.000Z"));
      await s.put(validFact("Ada attended the museum pottery workshop in autumn.", sNew, "ceramics"));
      const order = ids(await search(s, DEFAULT_SHAPED, text));
      const at = (id: string) => (order.includes(id) ? order.indexOf(id) : Number.POSITIVE_INFINITY);
      expect(order).toContain(sNew.id);
      expect(at(fOld.id)).toBeGreaterThanOrEqual(at(sNew.id));
    });
  });
}
