import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemorySelector } from "./memory-selection.js";
import { FileMemoryStore, InMemoryMemoryStore, resolveMemoryRetrievalPlan, searchMemoryRecords, type MemoryStore } from "./stores/memory.js";
import type { MemoryQuery, MemoryRecord, MemoryRetrievalPolicy } from "./types.js";

const recap = "What did we talk about?";
const fixedTime = "2026-02-01T00:00:00.000Z";
const baseQuery = { text: recap, scopes: ["user"], ownerId: "ari", now: fixedTime } as const;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(fixedTime));
  let serial = 0;
  vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(
    () => `00000000-0000-4000-8000-${String(++serial).padStart(12, "0")}`
  );
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

async function seed(store: MemoryStore, sessions: number): Promise<MemoryRecord[]> {
  const written: MemoryRecord[] = [];
  for (let session = 0; session < sessions; session += 1) {
    for (let turnIndex = 0; turnIndex < 2; turnIndex += 1) {
      const content = `Kiln${session} plan step ${turnIndex} settled.`;
      written.push(await store.put({ scope: "user", ownerId: "ari", kind: "episodic", tags: [], importance: 0.3, content,
        metadata: { source: { version: "conversation-raw/v1", conversationId: `c${session}`, sessionId: `s${session}`,
          turnIndex, turnId: `s${session}:${turnIndex}`, speaker: "ari", role: "user",
          timestamp: new Date(Date.UTC(2026, 0, 1, session, turnIndex)).toISOString(),
          coordinateSystem: "stored-record", originalSpan: { start: 0, end: content.length }, participants: [] } } }));
    }
  }
  return written;
}

function countingSelector() {
  const select = vi.fn<MemorySelector["select"]>(async () => ({ text: "[m1]" }));
  return { select };
}

describe("A-02", () => {
  it("preserves an own non-enumerable recap switch when searching with the resolved strategy policy", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await seed(store, 2);
    const retrieval: MemoryRetrievalPolicy = Object.defineProperty({ mode: "keyword", strategy: "focused" },
      "sessionSummaries", { value: true, enumerable: false });
    const query: MemoryQuery = { ...baseQuery, limit: 4, retrieval };
    const direct = await store.search(query);
    expect(direct).toHaveLength(4);
    expect(direct.map((row) => row.reason)).toEqual(Array(4).fill("session-summary"));
    const plan = resolveMemoryRetrievalPlan(query);
    expect(plan).toBeDefined();
    expect.soft(plan?.policy.sessionSummaries).toBe(true);
    const planned = await store.search({ ...query, retrieval: plan!.policy });
    expect.soft(planned.map((row) => row.record.id)).toEqual(direct.map((row) => row.record.id));
  });

  it("layers only a hidden recap true: other hidden opt-ins, a hidden false and accessors are not copied", () => {
    const retrieval = Object.defineProperties({ mode: "keyword", strategy: "focused" }, {
      sessionSummaries: { value: true },
      queryCenteredWindow: { value: true },
      replyQueryGate: { get() { throw new Error("replyQueryGate accessor ran"); } }
    }) as MemoryRetrievalPolicy;
    const policy = resolveMemoryRetrievalPlan({ ...baseQuery, retrieval })!.policy;
    expect(policy.sessionSummaries).toBe(true);
    expect(Object.hasOwn(policy, "queryCenteredWindow")).toBe(false);
    const off = Object.defineProperty({ mode: "keyword", strategy: "focused" }, "sessionSummaries", { value: false }) as MemoryRetrievalPolicy;
    expect(Object.hasOwn(resolveMemoryRetrievalPlan({ ...baseQuery, retrieval: off })!.policy, "sessionSummaries")).toBe(false);
  });
});

describe("B-cost-1", () => {
  it("adds no selector calls for a recap with pinned aggregate expansion in memory and file stores", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omega-sesssum-fix2-"));
    try {
      const options = { embedder: null, graph: false, lexical: false } as const;
      const stores = {
        InMemoryMemoryStore: new InMemoryMemoryStore(options),
        FileMemoryStore: new FileMemoryStore(join(directory, "memory.json"), options)
      };
      for (const [name, store] of Object.entries(stores)) {
        await seed(store, 2);
        const exactPhrase = await store.put({ scope: "user", ownerId: "ari", tags: [], importance: 0.3,
          content: "Talk gently near the kiln." });
        // The stripped pass matches the phrase “talk”; the full question has no positive match.
        const query = (sessionSummaries: boolean): MemoryQuery => ({ ...baseQuery, limit: 1,
          retrieval: { mode: "hybrid", keywordWeight: 0, importanceWeight: 0, recencyWeight: 0, decayWeight: 0,
            aggregateExpansion: true, strategy: "aggregate", selectionPool: 2, answerTimeSelection: true, sessionSummaries } });
        const off = countingSelector(), on = countingSelector();
        const offRows = await store.search(query(false), { selector: off });
        const onRows = await store.search(query(true), { selector: on });
        expect(offRows.map((row) => row.record.id), name).toEqual([exactPhrase.id]);
        expect.soft(onRows.map((row) => row.record.id), name).toEqual([exactPhrase.id]);
        expect(off.select, name).not.toHaveBeenCalled();
        expect.soft(on.select.mock.calls.length, name).toBe(off.select.mock.calls.length);

        const widened = countingSelector();
        const filled = await store.search({ ...query(true), limit: 8 }, { selector: widened, pickLimit: 3 });
        expect.soft(filled, name).toHaveLength(3);
        expect.soft(filled[0]?.record.id, name).toBe(exactPhrase.id);
        expect.soft(filled.slice(1).map((row) => row.reason), name).toEqual(["session-summary", "session-summary"]);
        expect.soft(widened.select, name).not.toHaveBeenCalled();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("B-cost-3", () => {
  it("uses the inner recap limit for a synchronous search during outer scoring", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    // round 2 (R2): searchMemoryRecords states no tenancy, so its recap rows need the org on both sides.
    const records = (await seed(store, 4)).map((record) => ({ ...record, orgId: "acme" }));
    const inner: MemoryQuery = { ...baseQuery, orgId: "acme", limit: 8, retrieval: { mode: "keyword", sessionSummaries: true } };
    const standalone = searchMemoryRecords(records, inner);
    expect(standalone).toHaveLength(8);
    expect(standalone.every((row) => row.reason === "session-summary")).toBe(true);
    const nested: string[][] = [];
    const retrieval: MemoryRetrievalPolicy = Object.defineProperty({ mode: "hybrid", strategy: "off",
      answerTimeSelection: true, selectionPool: 4 }, "tagWeight", {
      get() {
        nested.push(searchMemoryRecords(records, inner).map((row) => row.record.id));
        return 1;
      }
    });
    await store.search({ ...baseQuery, text: "settled", limit: 8, retrieval }, { selector: countingSelector(), pickLimit: 3 });
    expect(nested.length).toBeGreaterThan(0);
    expect([...new Set(nested.map((ids) => ids.length))]).toEqual([8]);
    expect(nested.every((ids) => ids.every((id, index) => id === standalone[index]?.record.id))).toBe(true);
  });
});

describe("P3 recap diagnostic", () => {
  it("gives recap rows appended after aggregate fusion the fused rows' aggregateExpansion", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omega-sesssum-fix3-"));
    try {
      const options = { embedder: null, graph: false, lexical: false } as const;
      const stores = {
        InMemoryMemoryStore: new InMemoryMemoryStore(options),
        FileMemoryStore: new FileMemoryStore(join(directory, "memory.json"), options)
      };
      for (const [name, store] of Object.entries(stores)) {
        const turns = await seed(store, 2);
        const query: MemoryQuery = { ...baseQuery, limit: 8,
          retrieval: { mode: "hybrid", keywordWeight: 0, importanceWeight: 0, recencyWeight: 0, decayWeight: 0,
            aggregateExpansion: true, strategy: "aggregate", sessionSummaries: true } };
        // No ranked match: every row is a recap row, with the second query and nothing added.
        const recapOnly = await store.search(query);
        expect(recapOnly.map((row) => row.reason), name).toEqual(Array(4).fill("session-summary"));
        const second = recapOnly[0]?.aggregateExpansion;
        expect(second, name).toEqual({ query: expect.any(String), added: [] });
        for (const row of recapOnly) expect(row.aggregateExpansion, name).toEqual(second);

        const exactPhrase = await store.put({ scope: "user", ownerId: "ari", tags: [], importance: 0.3,
          content: "Talk gently near the kiln." });
        const rows = await store.search(query);
        expect(rows[0]?.record.id, name).toBe(exactPhrase.id);
        expect(rows.slice(1).map((row) => row.reason), name).toEqual(Array(4).fill("session-summary"));
        const fused = rows[0]?.aggregateExpansion;
        expect(fused?.added, name).toEqual([exactPhrase.id]);
        for (const row of rows) expect(row.aggregateExpansion, name).toEqual(fused);
        expect(turns.map((turn) => turn.id).filter((id) => fused?.added.includes(id)), name).toEqual([]);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
