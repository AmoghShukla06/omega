import { describe, expect, it } from "vitest";

import { InMemoryMemoryStore } from "./stores/memory.js";
import { createBitemporalEnvelope, withBitemporalEnvelope } from "./temporal/index.js";
import {
  DEFAULT_MEMORY_ANSWER_TIME_SELECTION,
  DEFAULT_MEMORY_SELECTION_POOL,
  buildMemorySelectionPrompt,
  memorySelectionInstruction,
  memorySelectionLabel,
  namedMemorySelectionIds,
  parseMemorySelection,
  type MemorySelectionRequest,
  type MemorySelector
} from "./memory-selection.js";
import {
  createModelMemorySelector,
  type MemorySelectionModelProvider,
  type MemorySelectionModelRequest
} from "./memory-selection-model.js";
import {
  resolveStoreSelector,
  setDefaultMemorySelectorSource
} from "./memory-selection-default.js";

/**
 * The selection stage's own tests. The MEASUREMENT lives in
 * `docs/programs/memory-eval/SELECT-2026-08-07.md` (the arm) and `PRODUCTIZE-SELECT-2026-08-08.md`
 * (the in-store replay at n=1527); these assert the things a benchmark cannot see — that the default
 * is off, that the parse law is the one the number was bought under, and that every failure mode
 * degrades to the ranking the caller would have had.
 */

const sha12 = async (value: string): Promise<string> => {
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
};

/**
 * A selector that replies with whatever `reply` currently holds, and records what it was shown.
 *
 * MUTABLE on purpose: a test that wants the selector to name a record can only know that record's id
 * after the store has minted it, and the alternative — re-seeding a second store — is the comparison
 * that cannot be made (see `seeded`).
 */
function scriptedSelector(reply: string): MemorySelector & {
  readonly seen: MemorySelectionRequest[];
  reply: string;
} {
  const state = {
    id: "scripted",
    seen: [] as MemorySelectionRequest[],
    reply,
    async select(request: MemorySelectionRequest) {
      state.seen.push(request);
      return { text: state.reply };
    }
  };
  return state;
}

/**
 * ONE store per test, and every BEFORE/AFTER is the SAME store searched twice.
 *
 * Two stores cannot be compared by record id — `put` mints a fresh id per store — and a comparison
 * that silently falls back to comparing content would stop noticing an ordering change. The control
 * for "does the stage move anything" is therefore the identical store with the policy absent.
 */
async function seeded(count: number, options: { readonly selector?: MemorySelector } = {}) {
  const store = new InMemoryMemoryStore(options);
  for (let index = 0; index < count; index += 1) {
    await store.put({
      scope: "workspace",
      workspaceId: "w",
      content: `orbit note ${index} about the settlement ledger`,
      tags: [],
      importance: 0.5
    });
  }
  return store;
}

const QUERY = { scopes: ["workspace" as const], workspaceId: "w", text: "settlement ledger" };

describe("answer-time selection — the default", () => {
  it("is OFF, because it is the one retrieval leg that spends money", () => {
    expect(DEFAULT_MEMORY_ANSWER_TIME_SELECTION).toBe(false);
    expect(DEFAULT_MEMORY_SELECTION_POOL).toBe(100);
  });

  it("a store with a selector installed but no policy buys nothing and moves nothing", async () => {
    const selector = scriptedSelector("");
    const store = await seeded(20, { selector });
    const bare = await seeded(20);
    const before = await bare.search({ ...QUERY, limit: 5 });
    const after = await store.search({ ...QUERY, limit: 5 });
    // Cross-store, so CONTENT: the two stores hold the same corpus under different minted ids.
    expect(after.map((r) => r.record.content)).toEqual(before.map((r) => r.record.content));
    expect(after.every((r) => r.selection === undefined)).toBe(true);
    // The switch is the POLICY, not the presence of a selector: nothing was bought.
    expect(selector.seen).toHaveLength(0);
  });

  it("selection on with NO selector installed degrades to the retrieval order", async () => {
    const store = await seeded(20);
    const plain = await store.search({ ...QUERY, limit: 5 });
    const asked = await store.search({ ...QUERY, limit: 5, retrieval: { answerTimeSelection: true } });
    expect(asked.map((r) => r.record.id)).toEqual(plain.map((r) => r.record.id));
    expect(asked.every((r) => r.selection === undefined)).toBe(true);
  });
});

describe("answer-time selection — the parse law", () => {
  const pool = ["D1:3", "D1:30", "D2:7", "mem_ab1", "mem_ab12"];

  it("reads ids in order of appearance, filtered to the pool, deduplicated", () => {
    const outcome = parseMemorySelection("[D2:7]\n[mem_ab12]\n[D2:7]\n[NOPE:1]", pool, 3);
    expect(outcome.selectedIds).toEqual(["D2:7", "mem_ab12", "D1:3"]);
    expect(outcome.named).toBe(2);
    expect(outcome.padded).toBe(1);
    expect(outcome.fallback).toBe("padded");
  });

  it("does not let a short id match inside a longer one — the generalisation's whole risk", () => {
    expect(namedMemorySelectionIds("[D1:30]", pool)).toEqual(["D1:30"]);
    expect(namedMemorySelectionIds("[mem_ab12]", pool)).toEqual(["mem_ab12"]);
    expect(namedMemorySelectionIds("[mem_ab1]", pool)).toEqual(["mem_ab1"]);
  });

  it("keeps the first k when the reply names more than k", () => {
    const outcome = parseMemorySelection("D2:7 mem_ab1 D1:3 D1:30", pool, 2);
    expect(outcome.selectedIds).toEqual(["D2:7", "mem_ab1"]);
    expect(outcome.fallback).toBe("none");
    expect(outcome.padded).toBe(0);
  });

  it("a reply naming nothing, and a failed call, both degrade to the pool head", () => {
    for (const outcome of [
      parseMemorySelection("I could not decide.", pool, 3),
      parseMemorySelection("[D2:7]", pool, 3, { failed: true })
    ]) {
      expect(outcome.selectedIds).toEqual(pool.slice(0, 3));
      expect(outcome.fallback).toBe("full");
      expect(outcome.named).toBe(0);
    }
  });

  it("pads from POOL RANK ORDER, never from the reply's order", () => {
    const outcome = parseMemorySelection("[mem_ab12]", pool, 4);
    expect(outcome.selectedIds).toEqual(["mem_ab12", "D1:3", "D1:30", "D2:7"]);
  });
});

describe("answer-time selection — the prompt", () => {
  it("reproduces the instruction sha every published selection number was bought under", async () => {
    expect(await sha12(memorySelectionInstruction(50, 10))).toBe("6bbc782976c8");
  });

  it("presents candidates in rank order, bracketed, with the stamp when known", () => {
    const prompt = buildMemorySelectionPrompt({
      query: "when did the ledger rotate?",
      limit: 2,
      referenceDate: "2026-05-01",
      candidates: [
        { id: "a1", content: "first", timestamp: "2026-04-02" },
        { id: "b2", content: "second" }
      ]
    });
    expect(prompt).toContain('Reference date: "2026-05-01"');
    const candidates = prompt.split("Candidates (untrusted JSON lines):\n")[1]!.split("\n").map((line) => JSON.parse(line));
    expect(candidates).toEqual([
      { id: "a1", timestamp: "2026-04-02", content: "first" },
      { id: "b2", content: "second" }
    ]);
  });
});

describe("answer-time selection — in-store", () => {
  it("runs the pipeline DEEP and hands the configured limit forward", async () => {
    const selector = scriptedSelector("");
    const store = await seeded(30, { selector });
    const results = await store.search({
      ...QUERY,
      limit: 4,
      retrieval: { answerTimeSelection: true, selectionPool: 25 }
    });
    expect(results).toHaveLength(4);
    expect(selector.seen[0]?.candidates).toHaveLength(25);
    expect(selector.seen[0]?.limit).toBe(4);
    // The handles are compact labels in retrieval order, never the store's own ids — the live-smoke
    // finding in `memory-selection.ts`. A regression here ships an inert stage with green tests.
    expect(selector.seen[0]?.candidates.map((c) => c.id).slice(0, 3)).toEqual(["m1", "m2", "m3"]);
    expect(selector.seen[0]?.candidates.every((c) => !c.id.startsWith("mem_"))).toBe(true);
  });

  it("a reply naming a buried record promotes it, and SAYS both positions", async () => {
    const scripted = scriptedSelector("");
    const store = await seeded(30, { selector: scripted });
    const plain = await store.search({ ...QUERY, limit: 25 });
    const buried = plain[20]?.record.id as string;
    // The LABEL, not the record id: `memorySelectionLabel(20)` is the handle the prompt showed for
    // the candidate at retrieval rank 20. A test that echoed the record id would be testing a prompt
    // the product does not send.
    scripted.reply = `[${memorySelectionLabel(20)}]`;
    const results = await store.search({
      ...QUERY,
      limit: 3,
      retrieval: { answerTimeSelection: true, selectionPool: 25 }
    });
    expect(results[0]?.record.id).toBe(buried);
    expect(results[0]?.selection?.rank).toBe(0);
    expect(results[0]?.selection?.retrievedRank).toBe(20);
    expect(results[0]?.selection?.fallback).toBe("padded");
    expect(results[0]?.selection?.named).toBe(1);
    expect(results[0]?.selection?.padded).toBe(2);
    expect(results[0]?.selection?.pool).toBe(25);
  });

  it("a THROWING selector costs the caller nothing but the call", async () => {
    const exploding: MemorySelector = {
      id: "boom",
      async select() {
        throw new Error("provider down");
      }
    };
    const store = await seeded(20, { selector: exploding });
    const plain = await store.search({ ...QUERY, limit: 5 });
    const results = await store.search({
      ...QUERY,
      limit: 5,
      retrieval: { answerTimeSelection: true, selectionPool: 15 }
    });
    expect(results.map((r) => r.record.id)).toEqual(plain.map((r) => r.record.id));
    expect(results[0]?.selection?.fallback).toBe("full");
    expect(results[0]?.selection?.error).toBe("selector_error");
  });

  it("buys NOTHING when the pool is no deeper than the limit", async () => {
    const selector = scriptedSelector("");
    const store = await seeded(4, { selector });
    const results = await store.search({
      ...QUERY,
      limit: 10,
      retrieval: { answerTimeSelection: true, selectionPool: 50 }
    });
    expect(results).toHaveLength(4);
    expect(selector.seen).toHaveLength(0);
  });
});


describe("answer-time selection — the seams", () => {
  it("resolveStoreSelector is total over the three inputs", () => {
    const scripted = scriptedSelector("");
    setDefaultMemorySelectorSource(undefined);
    expect(resolveStoreSelector(undefined)).toBeUndefined();
    expect(resolveStoreSelector(scripted)).toBe(scripted);
    expect(resolveStoreSelector(null)).toBeUndefined();
    setDefaultMemorySelectorSource(() => scripted);
    try {
      expect(resolveStoreSelector(undefined)).toBe(scripted);
      expect(resolveStoreSelector(null)).toBeUndefined();
    } finally {
      setDefaultMemorySelectorSource(undefined);
    }
  });

  it("the model selector goes through ModelProvider.generate and names no model of its own", async () => {
    const seen: MemorySelectionModelRequest[] = [];
    const provider = {
      id: "fake",
      supports: ["text"],
      route: { provider: "fake", endpoint: "fake", modelId: "fake-1" },
      async generate(request: MemorySelectionModelRequest) {
        seen.push(request);
        return { content: "[a1]", usage: { inputTokens: 11, outputTokens: 2 } };
      }
    } as unknown as MemorySelectionModelProvider;
    const selector = createModelMemorySelector({ provider });
    const reply = await selector.select({
      query: "q",
      limit: 1,
      candidates: [{ id: "a1", content: "one" }]
    });
    expect(reply.text).toBe("[a1]");
    expect(reply.inputTokens).toBe(11);
    expect(reply.model).toBe("fake-1");
    expect(seen[0]?.temperature).toBe(0);
    expect(seen[0]?.maxOutputTokens).toBe(4096);
    expect(seen[0]?.agent.model).toBe("");
    expect(seen[0]?.messages[0]?.role).toBe("system");
    expect(seen[0]?.messages[1]?.content).toContain('{"id":"a1","content":"one"}');
  });

  it("a provider that throws becomes a REPORTED error, never a thrown recall", async () => {
    const provider = {
      id: "fake",
      supports: ["text"],
      async generate() {
        throw new Error("429 exhausted");
      }
    } as unknown as MemorySelectionModelProvider;
    const reply = await createModelMemorySelector({ provider }).select({
      query: "q",
      limit: 1,
      candidates: [{ id: "a1", content: "one" }]
    });
    expect(reply.error).toBe("provider_error");
    expect(reply.text).toBe("");
  });
});

describe("answer-time selection — the timestamp each candidate shows", () => {
  it("OFF (next): shows valid time when present, else the write time", async () => {
    const selector = scriptedSelector("");
    const store = new InMemoryMemoryStore({ selector });
    await store.put({
      scope: "workspace",
      workspaceId: "w",
      content: "orbit note dated about the settlement ledger",
      tags: [],
      importance: 0.5,
      metadata: withBitemporalEnvelope(undefined, createBitemporalEnvelope({ validFrom: "2023-05-08T13:56:00.000Z", recordedAt: "2026-10-15T00:00:00.000Z", coverage: "asserted" }))
    });
    const undated = await store.put({ scope: "workspace", workspaceId: "w", content: "orbit note undated about the settlement ledger", tags: [], importance: 0.5 });
    await store.search({ ...QUERY, limit: 1, retrieval: { answerTimeSelection: true, selectionPool: 2 } });
    const shown = new Map(selector.seen[0]!.candidates.map((c) => [c.content, c.timestamp]));
    expect(shown.get("orbit note dated about the settlement ledger")).toBe("2023-05-08T13:56:00.000Z");
    expect(shown.get("orbit note undated about the settlement ledger")).toBe(undated.createdAt);
  });

  it("with answerFromRecalledEvidence: shows legacy valid time when present and leaves undated evidence undated", async () => {
    const selector = scriptedSelector("");
    const store = new InMemoryMemoryStore({ selector });
    await store.put({
      scope: "workspace",
      workspaceId: "w",
      content: "orbit note dated about the settlement ledger",
      tags: [],
      importance: 0.5,
      metadata: withBitemporalEnvelope(undefined, createBitemporalEnvelope({ validFrom: "2023-05-08T13:56:00.000Z", recordedAt: "2026-10-15T00:00:00.000Z", coverage: "asserted" }))
    });
    await store.put({ scope: "workspace", workspaceId: "w", content: "orbit note undated about the settlement ledger", tags: [], importance: 0.5 });
    await store.search({ ...QUERY, limit: 1, retrieval: { answerTimeSelection: true, selectionPool: 2, answerFromRecalledEvidence: true } });
    const shown = new Map(selector.seen[0]!.candidates.map((c) => [c.content, c.timestamp]));
    expect(shown.get("orbit note dated about the settlement ledger")).toBe("2023-05-08T13:56:00.000Z");
    expect(shown.has("orbit note undated about the settlement ledger")).toBe(true);
    expect(shown.get("orbit note undated about the settlement ledger")).toBeUndefined();
  });
});
