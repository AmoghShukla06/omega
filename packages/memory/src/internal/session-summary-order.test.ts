import { describe, expect, it } from "vitest";

import { InMemoryMemoryStore } from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";
import { sessionSummaryIndex } from "./session-summary.js";

// Deterministic choice of recap rows: same-ordinal ties, streams outnumbering slots, and the singular recap's session
// match. Evidence class: deterministic synthetic fixtures; no model call.

const RECAP = "What did we talk about?";

function turn(id: string, conversationId: string, turnIndex: number, timestamp: string, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return { id, scope: "workspace", workspaceId: "w", kind: "episodic", content: `${conversationId} ${turnIndex}`, tags: [], importance: 0,
    createdAt: "2026-06-01T00:00:00.000Z", updatedAt: "2026-06-01T00:00:00.000Z", ...extra,
    metadata: { source: { conversationId, sessionId: conversationId, turnIndex, turnId: `${conversationId}-${turnIndex}`,
      speaker: "Ada", timestamp } } };
}

function recap(records: readonly MemoryRecord[], slots: number, text = RECAP, sessionId?: string): string[] {
  const index = sessionSummaryIndex(text, sessionId);
  expect(index).toBeDefined();
  for (const record of records) index!.add(record);
  return index!.support([], slots).map((record) => record.id);
}

describe("session-summary same-ordinal ties", () => {
  // Ids sort against time: a random-id tie-break picks the later copy.
  const early = turn("zz-early", "kiln", 0, "2026-01-01T10:00:00.000Z");
  const late = turn("aa-late", "kiln", 0, "2026-01-01T11:00:00.000Z");
  const closeEarly = turn("zz-close-early", "kiln", 3, "2026-01-01T12:00:00.000Z");
  const closeLate = turn("aa-close-late", "kiln", 3, "2026-01-01T13:00:00.000Z");

  it("breaks an opening tie by conversation time, not by record id, in either insertion order", () => {
    expect(recap([early, late, closeEarly], 1)).toEqual(["zz-early"]);
    expect(recap([late, early, closeEarly], 1)).toEqual(["zz-early"]);
  });

  it("breaks a closing tie by conversation time, not by record id, in either insertion order", () => {
    expect(recap([early, closeEarly, closeLate], 2)).toEqual(["zz-early", "zz-close-early"]);
    expect(recap([early, closeLate, closeEarly], 2)).toEqual(["zz-early", "zz-close-early"]);
  });

  it("falls back to createdAt when the source timestamp is not parseable, then to the id", () => {
    const a = turn("zz-a", "kiln", 0, "not a time", { createdAt: "2026-01-01T00:00:00.000Z" });
    const b = turn("aa-b", "kiln", 0, "not a time", { createdAt: "2026-02-01T00:00:00.000Z" });
    expect(recap([b, a], 1)).toEqual(["zz-a"]);
    const c = turn("bb-c", "kiln", 0, "2026-01-01T00:00:00.000Z");
    const d = turn("aa-d", "kiln", 0, "2026-01-01T00:00:00.000Z");
    expect(recap([c, d], 1)).toEqual(["aa-d"]);
  });
});

describe("session-summary stream choice when streams outnumber slots", () => {
  // Stream keys sort a < b < c while conversation time runs a (oldest) to c (newest): key order and recency disagree.
  const streams = ["a-oldest", "b-middle", "c-newest"].map((conversationId, rank) => [
    turn(`${conversationId}-open`, conversationId, 0, `2026-0${rank + 1}-01T10:00:00.000Z`),
    turn(`${conversationId}-close`, conversationId, 1, `2026-0${rank + 1}-01T11:00:00.000Z`)
  ] as const).flat();

  it("keeps the newest streams' openings, not the first stream keys", () => {
    expect(recap(streams, 2)).toEqual(["c-newest-open", "b-middle-open"]);
  });

  it("distributes every opening first, then the newest closings", () => {
    expect(recap(streams, 4)).toEqual(["c-newest-open", "b-middle-open", "a-oldest-open", "c-newest-close"]);
  });

  it("does not depend on insertion order", () => {
    expect(recap([...streams].reverse(), 4)).toEqual(recap(streams, 4));
  });
});

describe("singular recap session match", () => {
  it("accepts a turn whose store sessionId is the caller's session, when the source session label differs", () => {
    const records = [0, 1, 2].map((turnIndex) => turn(`today-${turnIndex}`, "ingested-label", turnIndex,
      `2026-01-01T10:0${turnIndex}:00.000Z`, { sessionId: "today" }));
    expect(recap(records, 4, "Recap this session", "today")).toEqual(["today-0", "today-2"]);
    expect(recap(records, 4, "Recap this session", "other")).toEqual([]);
  });

  it("serves the singular recap through store.search for a session-scoped ingest under another source label", async () => {
    const memory = new InMemoryMemoryStore({ embedder: null });
    // a recap row needs an exact owner, so the turns and the query name one.
    const put = (turnIndex: number, sessionId: string) => memory.put({ scope: "session", sessionId, ownerId: "ada", kind: "episodic",
      content: `Kiln note ${turnIndex}.`, tags: [], importance: 0, metadata: { source: { conversationId: "import",
        sessionId: "ingested-label", turnIndex, turnId: `import-${turnIndex}`, speaker: "Ada",
        timestamp: `2026-01-01T10:0${turnIndex}:00.000Z` } } });
    const opening = await put(0, "today");
    await put(1, "today");
    const closing = await put(2, "today");
    await put(0, "yesterday");
    const rows = await memory.search({ text: "Recap this session", scopes: ["session"], sessionId: "today", ownerId: "ada",
      retrieval: { mode: "keyword", sessionSummaries: true } });
    expect(rows.map((row) => row.record.id)).toEqual([opening.id, closing.id]);
    expect(rows.every((row) => row.reason === "session-summary")).toBe(true);
  });
});
