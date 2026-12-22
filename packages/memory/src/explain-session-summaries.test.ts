import { describe, expect, it } from "vitest";

import { explainMemoryRecall } from "./memory-explain.js";
import { InMemoryMemoryStore } from "./stores/memory.js";
import type { MemoryQuery, MemoryRetrievalPolicy } from "./types.js";

// explainMemoryRecall must run the same recall as search: the session-summary switch counts only as an own DATA
// property (kept when non-enumerable), and an accessor is not invoked. Evidence class: deterministic synthetic fixtures.

async function store(): Promise<InMemoryMemoryStore> {
  const memory = new InMemoryMemoryStore({ embedder: null });
  for (const conversationId of ["kiln", "sloop"]) {
    for (let turnIndex = 0; turnIndex < 3; turnIndex += 1) {
      await memory.put({ scope: "workspace", workspaceId: "w", ownerId: "ada", kind: "episodic", content: `${conversationId} turn ${turnIndex} notes.`,
        tags: [], importance: 0, metadata: { source: { conversationId, sessionId: conversationId, turnIndex,
          turnId: `${conversationId}-${turnIndex}`, speaker: "Ada", timestamp: `2026-01-0${turnIndex + 1}T00:00:00Z` } } });
    }
  }
  return memory;
}

function query(retrieval: MemoryRetrievalPolicy): MemoryQuery {
  return { text: "What did we talk about?", scopes: ["workspace"], workspaceId: "w", ownerId: "ada", retrieval }; // a recap row needs an exact owner
}

describe("explain and search agree on sessionSummaries", () => {
  it("a plain own true surfaces the same recap rows in both", async () => {
    const memory = await store();
    const searched = (await memory.search(query({ mode: "keyword", sessionSummaries: true }))).map((row) => row.record.id);
    const explained = (await explainMemoryRecall(memory, query({ mode: "keyword", sessionSummaries: true }))).surfaced.map((row) => row.recordId);
    expect(searched.length).toBeGreaterThan(0);
    expect(explained).toEqual(searched);
  });

  it("an accessor sessionSummaries is read by neither: explain does not invoke it and surfaces what search surfaces", async () => {
    const memory = await store();
    let reads = 0;
    const retrieval = (): MemoryRetrievalPolicy => {
      const policy: MemoryRetrievalPolicy = { mode: "keyword" };
      Object.defineProperty(policy, "sessionSummaries", { get: () => { reads += 1; return true; }, enumerable: true, configurable: true });
      return policy;
    };
    const searched = (await memory.search(query(retrieval()))).map((row) => row.record.id);
    reads = 0;
    const explained = (await explainMemoryRecall(memory, query(retrieval()))).surfaced.map((row) => row.recordId);
    expect(reads).toBe(0);
    expect(searched).toEqual([]);
    expect(explained).toEqual(searched);
  });

  it("a non-enumerable own data true is kept by explain, as search reads it", async () => {
    const memory = await store();
    const retrieval = (): MemoryRetrievalPolicy => {
      const policy: MemoryRetrievalPolicy = { mode: "keyword" };
      Object.defineProperty(policy, "sessionSummaries", { value: true, enumerable: false, writable: true, configurable: true });
      return policy;
    };
    const searched = (await memory.search(query(retrieval()))).map((row) => row.record.id);
    const explained = (await explainMemoryRecall(memory, query(retrieval()))).surfaced.map((row) => row.recordId);
    expect(searched.length).toBeGreaterThan(0);
    expect(explained).toEqual(searched);
  });
});
