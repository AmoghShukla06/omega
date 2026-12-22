import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, memoryCallerQuery, searchAdmittedMemory, type MemoryStore } from "./stores/memory.js";
import type { MemorySelector } from "./memory-selection.js";
import type { MemoryQuery, MemoryRecord, MemoryRetrievalPolicy } from "./types.js";

// Session-summary rows fill only the caller's final cut (the query limit, or a host pickLimit below a widened
// limit), never the deeper selection pool. A topic-free recap therefore reaches the answer-time selector exactly
// when it would with sessionSummaries off. Synthetic fixture: invented sessions, three raw turns each.
const recap = "What did we talk about?";
const SESSIONS = 12;
const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

async function seed(store: MemoryStore): Promise<MemoryRecord[]> {
  const written: MemoryRecord[] = [];
  for (let session = 0; session < SESSIONS; session += 1) {
    for (let turnIndex = 0; turnIndex < 3; turnIndex += 1) {
      const content = `topic${session} step ${turnIndex} settled.`;
      written.push(await store.put({ scope: "user", ownerId: "ari", kind: "episodic", tags: [], importance: 0.3, content,
        metadata: { source: { version: "conversation-raw/v1", conversationId: `c${session}`, sessionId: `s${session}`, turnIndex,
          turnId: `s${session}:${turnIndex}`, speaker: "ari", role: "user", timestamp: `2026-01-02T10:0${turnIndex}:00.000Z`,
          coordinateSystem: "stored-record", originalSpan: { start: 0, end: content.length }, participants: [] } } }));
    }
  }
  return written;
}

function counting(): { selector: MemorySelector; calls: () => number } {
  let calls = 0;
  return { selector: { select: async () => { calls += 1; return { text: "[m1]" }; } }, calls: () => calls };
}

const base = (limit: number, retrieval: MemoryRetrievalPolicy): MemoryQuery =>
  ({ text: recap, scopes: ["user"], ownerId: "ari", limit, retrieval: { mode: "keyword", answerTimeSelection: true, ...retrieval } });

async function file(): Promise<FileMemoryStore> {
  const directory = await mkdtemp(join(tmpdir(), "omega-sesssum-cost-"));
  directories.push(directory);
  return new FileMemoryStore(join(directory, "memory.json"));
}

describe("session summaries stay inside the caller's final cut", () => {
  it.each([
    ["InMemoryMemoryStore", async () => new InMemoryMemoryStore({ embedder: null })],
    ["FileMemoryStore", file]
  ] as const)("%s: a recap at the default selection pool adds no selector call and still supplements", async (_name, open) => {
    const store = await open();
    await seed(store);
    for (const answerFromRecalledEvidence of [false, true]) {
      const off = counting(), on = counting();
      const offRows = await store.search(base(10, { sessionSummaries: false, answerFromRecalledEvidence }), { selector: off.selector });
      const onRows = await store.search(base(10, { sessionSummaries: true, answerFromRecalledEvidence }), { selector: on.selector });
      expect(offRows).toHaveLength(0);
      expect(on.calls()).toBe(off.calls());
      expect(onRows.length).toBeGreaterThan(0);
      expect(onRows.length).toBeLessThanOrEqual(10);
      expect(onRows.every((row) => row.reason === "session-summary")).toBe(true);
    }
  });

  it("a widened budget-first search caps summary rows at the host pickLimit", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await seed(store);
    const pick = 4;
    const off = counting(), on = counting();
    const query = (sessionSummaries: boolean) => base(30, { sessionSummaries, answerFromRecalledEvidence: true, selectionPool: pick + 1 });
    await store.search(query(false), { selector: off.selector, pickLimit: pick });
    const onRows = await store.search(query(true), { selector: on.selector, pickLimit: pick });
    expect(on.calls()).toBe(off.calls());
    expect(onRows.length).toBeGreaterThan(0);
    expect(onRows.length).toBeLessThanOrEqual(pick);
  });

  it("searchAdmittedMemory (the shared backend seam) caps summary rows at the query limit", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const records = await seed(store);
    const off = counting(), on = counting();
    // round 2 (R2): as a backend does, the query its single-org memoryCallerQuery checked (a stated tenancy).
    await searchAdmittedMemory(records, records, memoryCallerQuery(base(10, { sessionSummaries: false }), "single-org"), { selector: off.selector });
    const onRows = await searchAdmittedMemory(records, records, memoryCallerQuery(base(10, { sessionSummaries: true }), "single-org"), { selector: on.selector });
    expect(on.calls()).toBe(off.calls());
    expect(onRows.length).toBeGreaterThan(0);
    expect(onRows.length).toBeLessThanOrEqual(10);
  });
});
