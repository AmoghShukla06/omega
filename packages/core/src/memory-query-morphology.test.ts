import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "@omega/memory/stores";
import { runAgent } from "./framework.js";
import { memoryTools } from "./memory-tools.js";
import { SqliteMemoryStore } from "./sqlite.js";
import { functionModel } from "./testing/scripted-model.js";
import type { AgentSpec, MemoryQuery, MemoryRecord, ModelRequest } from "./types.js";

/**
 * lv7r2 item 2 (query-side morphology). The cookbook-23 shape: one session, the user states facts over turns
 * and the assistant confirms each one; then the user asks "Do I have any allergies?" with topK 5. The record that
 * answers it says "allergic", which the keyword leg's Porter stem keeps apart from "allergies". Synthetic data only.
 */

const FACTS: ReadonlyArray<readonly [user: string, restated: string]> = [
  ["My name is Dana Whitfield.", "your name is Dana Whitfield"],
  ["I live in Lisbon.", "you live in Lisbon"],
  ["I work as a marine biologist.", "you work as a marine biologist"],
  ["My daughter is called Ines and she is seven.", "your daughter Ines is seven"],
  ["I am allergic to peanuts.", "you are allergic to peanuts"],
  ["My favourite food is grilled sardines.", "your favourite food is grilled sardines"],
  ["I drive a blue hatchback.", "you drive a blue hatchback"],
  ["My dentist appointment is on Friday at 10.", "your dentist appointment is on Friday at 10"],
  ["I play the cello in a community orchestra.", "you play the cello in a community orchestra"],
  ["My sister Maya lives in Toronto.", "your sister Maya lives in Toronto"],
  ["I have a history degree from Coimbra.", "you have a history degree from Coimbra"]
];
const ALLERGY = "I am allergic to peanuts.";
const QUESTIONS = ["Do I have any allergies?", "What allergies do I have?", "Any food allergy I mentioned?"];

/** Query word, then the record word of the same family that answers it. */
const PAIRS: ReadonlyArray<readonly [query: string, record: string]> = [
  ["allergies", "allergic"], ["allergy", "allergic"], ["history", "historic"], ["histories", "historical"],
  ["economy", "economic"], ["economies", "economics"], ["strategy", "strategic"], ["photography", "photographic"],
  ["geography", "geographic"], ["anatomy", "anatomic"], ["symmetry", "symmetric"], ["melody", "melodic"],
  ["harmony", "harmonic"], ["academy", "academic"], ["telepathy", "telepathic"], ["astronomy", "astronomic"],
  ["allergic", "allergies"], ["historic", "history"], ["economic", "economy"], ["strategic", "strategy"]
];

type StoreKind = "in-memory" | "file" | "sqlite";
const STORE_KINDS: readonly StoreKind[] = ["in-memory", "file", "sqlite"];
const dirs: string[] = [];
const closers: Array<() => void> = [];

// One set clock for every write and search, so recency is the same in each comparison.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-28T12:00:00.000Z"));
});

afterEach(async () => {
  vi.useRealTimers();
  for (const close of closers.splice(0)) close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function openStore(kind: StoreKind, options: Record<string, unknown> = {}): Promise<MemoryStore> {
  if (kind === "in-memory") return new InMemoryMemoryStore(options);
  const dir = await mkdtemp(path.join(tmpdir(), "omega-qm-"));
  dirs.push(dir);
  if (kind === "file") return new FileMemoryStore(path.join(dir, "memory.json"), options);
  const store = await SqliteMemoryStore.open(path.join(dir, "memory.db"), options);
  closers.push(() => (store as unknown as { close?: () => void }).close?.());
  return store;
}

const isSelection = (request: ModelRequest) => request.agent.id === "omega-memory-selector";

/** Runs the conversation and returns the contents recalled for each question. */
async function conversation(kind: StoreKind, retrieval?: Record<string, unknown>): Promise<string[][]> {
  const store = await openStore(kind);
  const replies = FACTS.map(([, restated]) => `Noted: ${restated}.`);
  let turn = 0;
  const model = functionModel({
    id: "host",
    respond: (request) => (isSelection(request) ? "[m1] [m2] [m3] [m4] [m5]" : turn < replies.length ? replies[turn++]! : "answer")
  });
  const agent: AgentSpec = {
    id: "trip-assistant", name: "Trip assistant", model: "host", instructions: "Confirm each detail; answer from memory.",
    memory: {
      enabled: true, scopes: ["session"], writeUserMessages: true, writeAssistantMessages: true, topK: 5,
      ...(retrieval === undefined ? {} : { retrieval })
    } as unknown as AgentSpec["memory"]
  };
  const run = { sessionId: "trip-1", userId: "traveller-1" };
  for (const [user] of FACTS) await runAgent(agent, user, { providers: [model], memory: store, run });
  const recalled: string[][] = [];
  for (const question of QUESTIONS) {
    const result = await runAgent(agent, question, { providers: [model], memory: store, run });
    recalled.push((result.memoriesRecalled ?? []).map((entry) => ((entry as { record?: MemoryRecord }).record ?? (entry as unknown as MemoryRecord)).content));
  }
  return recalled;
}

describe("query morphology: an allergies question recalls the 'allergic' record among five (cookbook-23 shape)", () => {
  for (const kind of STORE_KINDS) {
    it(`recalls the allergy record for each wording; the opt-out misses the last (${kind})`, async () => {
      const on = (await conversation(kind)).map((rows) => rows.includes(ALLERGY));
      const off = (await conversation(kind, { queryMorphology: false })).map((rows) => rows.includes(ALLERGY));
      console.log(`[qmorph-core ${kind}] allergy question recall@5 on ${JSON.stringify(on)} off ${JSON.stringify(off)}`);
      expect(on).toEqual([true, true, true]);
      // The opt-out: the last wording shares only "i" with the answer, and other turns outscore it.
      expect(off[2]).toBe(false);
    }, 120_000);
  }
});

const session = (content: string, tenancy: Partial<MemoryRecord> = {}) => ({ scope: "session" as const, sessionId: "trip-1", ownerId: "traveller-1",
  agentId: "trip-assistant", ...tenancy, content, tags: ["conversation"], importance: 0.3 });
const search = (store: MemoryStore, text: string, tenancy: Record<string, string> = {}, retrieval: Record<string, unknown> = {}) =>
  store.search({ text, scopes: ["session"], sessionId: "trip-1", ownerId: tenancy.ownerId ?? "traveller-1", agentId: "trip-assistant",
    ...(tenancy.orgId === undefined ? {} : { orgId: tenancy.orgId }), limit: 5, retrieval } as unknown as MemoryQuery);

describe("query morphology: 20 inflection pairs in one session", () => {
  for (const kind of STORE_KINDS) {
    it(`recalls each pair's record at recall@5 among the session's turns (${kind})`, async () => {
      const store = await openStore(kind);
      for (const [user, restated] of FACTS) {
        await store.put(session(user));
        await store.put(session(`Noted: ${restated}.`));
      }
      for (const [, word] of PAIRS) await store.put(session(`I mentioned the ${word} part on Tuesday.`));
      let recalled = 0;
      for (const [query, word] of PAIRS) {
        const rows = await search(store, `What did I say about ${query}?`);
        if (rows.some((row) => row.record.content === `I mentioned the ${word} part on Tuesday.`)) recalled += 1;
      }
      console.log(`[qmorph-core ${kind}] inflection recall@5 ${recalled}/${PAIRS.length}`);
      expect(recalled).toBe(PAIRS.length);
    }, 60_000);
  }
});

describe("query morphology scores only records the query admits (no cross-tenant signal)", () => {
  const VARIANTS: ReadonlyArray<readonly [label: string, a: Record<string, string>, b: Record<string, string>, options: Record<string, unknown>]> = [
    ["two organizations", { orgId: "org-a" }, { orgId: "org-b" }, { tenancy: "multi-tenant" }],
    ["two owners in one organization", { orgId: "org-a", ownerId: "owner-a" }, { orgId: "org-a", ownerId: "owner-b" }, { tenancy: "multi-tenant" }]
  ];
  for (const kind of STORE_KINDS) {
    for (const [label, a, b, options] of VARIANTS) {
      it(`gives tenant A the same bytes whether or not tenant B holds variant-form records: ${label} (${kind})`, async () => {
        const store = await openStore(kind, options);
        const identity = (tenancy: Record<string, string>) => ({ identity: { orgId: tenancy.orgId } }) as unknown as Parameters<MemoryStore["put"]>[1];
        await store.put(session(ALLERGY, a), identity(a));
        await store.put(session("I have a history degree from Coimbra.", a), identity(a));
        await store.put(session("Lunch was grilled sardines.", a), identity(a));
        const alone = JSON.stringify(await search(store, "Do I have any allergies or historic interests?", a, { includeDiagnostics: true }));
        for (const word of ["allergic", "allergies", "historic", "history", "allergy"]) {
          for (let copy = 0; copy < 5; copy += 1) await store.put(session(`Tenant B note ${copy}: ${word} ${word}.`, b), identity(b));
        }
        const beside = JSON.stringify(await search(store, "Do I have any allergies or historic interests?", a, { includeDiagnostics: true }));
        expect(beside).toBe(alone);
        const rowsB = await search(store, "Do I have any allergies?", b);
        expect(rowsB.every((row) => row.record.ownerId === (b.ownerId ?? "traveller-1") && row.record.orgId === b.orgId)).toBe(true);
      }, 60_000);
    }
  }
});

describe("query morphology on the memory_search tool", () => {
  it("expands the tool's query by default and not with memoryTools({ queryMorphology: false })", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({ scope: "user", ownerId: "traveller-1", content: ALLERGY, tags: [], importance: 0.5 });
    const run = async (options: Record<string, unknown>) => {
      const search = memoryTools({ store, searchScopes: ["user"], ...options } as Parameters<typeof memoryTools>[0])[1];
      const result = await search.execute({ query: "allergies" }, { userId: "traveller-1", sessionId: "trip-1" } as unknown as Parameters<typeof search.execute>[1]);
      return JSON.stringify(result);
    };
    expect(await run({})).toContain(ALLERGY);
    expect(await run({ queryMorphology: false })).not.toContain(ALLERGY);
  });
});
