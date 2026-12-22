import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, assembleContextPack, type AgentSpec, type MemoryQuery, type MemoryRecord, type MemorySearchResult } from "./index.js";

// (fi-security F1): context assembly moves and cuts reason "session-summary" rows only when the request's
// sessionSummaries switch is on. Synthetic fixture: a custom port that emits recap rows whatever the query asks, so
// with the switch off the pack keeps the store's order and count (the bytes of the base, which had no recap step).
const recap = "What did we talk about?";
const sessionId = "today";
const userId = "pat";
const stamp = "2026-02-01T00:00:00.000Z";

type Lane = readonly (readonly [id: string, reason: string])[];

const record = (id: string, agentId: string): MemoryRecord => ({
  id, scope: "session", kind: "episodic", agentId, sessionId, ownerId: userId,
  content: `Ledger entry ${id} filed.`, tags: [], importance: 0.5, createdAt: stamp, updatedAt: stamp
});

/** A custom port: it returns its script for the agent, recap reasons included, and ignores the query's switch. */
class CustomPort extends InMemoryMemoryStore {
  readonly queries: MemoryQuery[] = [];
  constructor(private readonly script: Readonly<Record<string, Lane>>) { super(); }
  override async search(query: MemoryQuery): Promise<MemorySearchResult[]> {
    this.queries.push(query);
    const agentId = query.agentId ?? "";
    return (this.script[agentId] ?? []).map(([id, reason], rank) => ({ record: record(id, agentId), score: reason === "session-summary" ? 0 : 1 - rank / 1000, reason }));
  }
}

function agent(retrieval?: Record<string, unknown>): AgentSpec {
  return { id: "back", name: "Back", instructions: "Use citations.", model: "echo",
    memory: { enabled: true, scopes: ["session"], contextBudget: 12_000, ...(retrieval === undefined ? {} : { retrieval }) } };
}

async function ids(memory: CustomPort, spec: AgentSpec, handoffFrom: readonly string[] = [], options?: { maxEntries?: number; tokenBudget?: number; budgetFirstRecall?: boolean }) {
  return (await rows(memory, spec, handoffFrom, options)).map(({ id }) => id);
}

async function rows(memory: CustomPort, spec: AgentSpec, handoffFrom: readonly string[] = [], options?: { maxEntries?: number; tokenBudget?: number; budgetFirstRecall?: boolean }) {
  const pack = await assembleContextPack({ memory, agent: spec,
    input: { input: recap, userId, ...(handoffFrom.length === 0 ? {} : { metadata: { handoffFrom: [...handoffFrom] } }) },
    context: { runId: "run", traceId: "trace", sessionId, agent: spec },
    ...(options === undefined ? {} : { options }) });
  return pack.entries.map(({ record: { id, agentId } }) => ({ id, agentId }));
}

const summary = "session-summary", ranked = "keyword match";

describe("F1: the recap reorder and cut read the sessionSummaries switch", () => {
  it("RED: switch off (own false) and a port emitting recap rows first: the store's order is kept", async () => {
    const memory = new CustomPort({ back: [["R1", summary], ["A", ranked], ["R2", summary], ["B", ranked]] });
    expect(await ids(memory, agent({ sessionSummaries: false }))).toEqual(["R1", "A", "R2", "B"]);
    expect(memory.queries[0]?.retrieval?.sessionSummaries).toBe(false);
  });

  it("RED: switch off under an explicit ranking policy with no recap key: the store's order is kept", async () => {
    const memory = new CustomPort({ back: [["R1", summary], ["A", ranked], ["B", ranked]] });
    expect(await ids(memory, agent({ mode: "keyword" }))).toEqual(["R1", "A", "B"]);
  });

  it("RED: switch off on the budget-first path: recap rows are not cut to the pick's room", async () => {
    const lane: Lane = [...Array.from({ length: 12 }, (_, index) => [`n${index + 1}`, ranked] as const), ["R1", summary], ["R2", summary]];
    const memory = new CustomPort({ back: lane });
    const off = await ids(memory, agent({ sessionSummaries: false, selectionPool: 13 }), [], { budgetFirstRecall: true, tokenBudget: 12_000 });
    expect(off).toEqual(lane.map(([id]) => id));
  });

  it("RED: switch off in a handoff: a ranked upstream copy does not replace the main search's recap-reason copy", async () => {
    const memory = new CustomPort({ back: [["X", summary]], front: [["X", ranked], ["A", ranked]] });
    const kept = await rows(memory, agent({ sessionSummaries: false }), ["front"]);
    expect(memory.queries.map((query) => query.agentId)).toEqual(["back", "front"]);
    expect(kept).toEqual([{ id: "X", agentId: "back" }, { id: "A", agentId: "front" }]);
  });

  it("control: switch on (the runtime default) still puts ranked rows before recap rows", async () => {
    const memory = new CustomPort({ back: [["R1", summary], ["A", ranked], ["R2", summary], ["B", ranked]] });
    expect(await ids(memory, agent())).toEqual(["A", "B", "R1", "R2"]);
    expect(memory.queries[0]?.retrieval?.sessionSummaries).toBe(true);
  });

  it("control: switch on in a handoff: the ranked upstream copy replaces the recap copy", async () => {
    const memory = new CustomPort({ back: [["X", summary]], front: [["X", ranked], ["A", ranked]] });
    expect(await rows(memory, agent(), ["front"])).toEqual([{ id: "X", agentId: "front" }, { id: "A", agentId: "front" }]);
  });
});
