import { DEFAULT_RECALL_RETRIEVAL } from "@omega/memory";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { describe, expect, it, vi } from "vitest";
import { assembleContextPack, RUNTIME_DEFAULT_RECALL } from "./contexts.js";
import type { AgentSpec, MemoryQuery } from "./types.js";

// the runtime default recall profile turns off the two recall paths whose store defaults are
// off after a measured loss, and a policy that sets only an ingest-sequence tie-break keeps the profile.
// Deterministic fixtures only: the store search is mocked and no model is called.
type Policy = NonNullable<AgentSpec["memory"]>;
const base: Policy = { enabled: true, scopes: ["workspace"] };

async function storeQuery(retrieval?: object): Promise<MemoryQuery> {
  const policy: Policy =
    retrieval === undefined ? base : { ...base, retrieval: retrieval as never };
  const agent: AgentSpec = {
    id: "a",
    name: "Recall",
    instructions: "Answer.",
    model: "host",
    memory: policy,
  };
  const memory = new InMemoryMemoryStore();
  const search = vi.spyOn(memory, "search").mockResolvedValue([]);
  await assembleContextPack({
    memory,
    agent,
    context: { runId: "r", traceId: "t", sessionId: "s", agent },
    input: { input: "recall the orchard plan", workspaceId: "w" },
  });
  expect(search).toHaveBeenCalledTimes(1);
  return search.mock.calls[0]![0];
}

describe("runtime default recall profile", () => {
  it("PROFILE_JOIN_LEXICAL_OFF: the profile sets joinCompletion and lexicalAssociation to false", () => {
    expect(RUNTIME_DEFAULT_RECALL.joinCompletion).toBe(false);
    expect(RUNTIME_DEFAULT_RECALL.lexicalAssociation).toBe(false);
    expect(DEFAULT_RECALL_RETRIEVAL.joinCompletion).toBe(false);
    expect(DEFAULT_RECALL_RETRIEVAL.lexicalAssociation).toBe(false);
  });

  it("PROFILE_JOIN_LEXICAL_OFF: an agent with no retrieval policy sends both as false to the store", async () => {
    const query = await storeQuery();
    expect(query.retrieval?.joinCompletion).toBe(false);
    expect(query.retrieval?.lexicalAssociation).toBe(false);
    // The rest of the profile still reaches the store.
    expect(query.retrieval).toMatchObject({
      mode: "hybrid",
      gistBlend: true,
      factSourceFusion: true,
      gistRescue: true,
      minScore: 0.25,
    });
    expect(query.limit).toBe(12);
  });

  it("RECALL_MIN_SCORE: weak positive matches stay out, while an explicit floor remains configurable", async () => {
    const memory = new InMemoryMemoryStore();
    const record = await memory.put({
      scope: "workspace",
      workspaceId: "w",
      content: "a weakly related memory",
      tags: [],
      importance: 0.1,
    });
    const weak = { record, score: 0.1 };
    const search = vi.spyOn(memory, "search").mockImplementation(async (query) =>
      (query.retrieval?.minScore ?? 0) >= weak.score ? [] : [weak],
    );
    const agent: AgentSpec = {
      id: "a",
      name: "Recall",
      instructions: "Answer.",
      model: "host",
      memory: base,
    };

    const pack = await assembleContextPack({
      memory,
      agent,
      context: { runId: "r", traceId: "t", sessionId: "s", agent },
      input: { input: "weak memory", workspaceId: "w" },
    });

    expect(search.mock.calls[0]![0].retrieval?.minScore).toBe(0.25);
    expect(pack.entries).toHaveLength(0);
    expect(await storeQuery({ minScore: 0.01 })).toMatchObject({ retrieval: { minScore: 0.01 } });
  });

  for (const key of ["ingestSeqTieBreak", "ingestSeqRecency"] as const) {
    it(`TIE_BREAK_KEEPS_PROFILE: a policy with only ${key} keeps the default profile and adds the key`, async () => {
      const profile = await storeQuery();
      const query = await storeQuery({ [key]: true });
      expect(query.limit).toBe(12);
      expect(query.retrieval?.mode).toBe("hybrid");
      expect(query.retrieval).toEqual({ ...profile.retrieval, [key]: true });
    });
  }

  it("TIE_BREAK_KEEPS_PROFILE: both keys with an assembly-only key keep the profile; an own false is forwarded", async () => {
    const profile = await storeQuery();
    const query = await storeQuery({
      ingestSeqTieBreak: true,
      ingestSeqRecency: false,
      derivedNotes: true,
    });
    expect(query.limit).toBe(12);
    expect(query.retrieval).toEqual({
      ...profile.retrieval,
      ingestSeqTieBreak: true,
      ingestSeqRecency: false,
    });
  });

  it("TIE_BREAK_KEEPS_PROFILE: an accessor is not invoked and does not reach the store", async () => {
    const profile = await storeQuery();
    const read = vi.fn(() => true);
    const query = await storeQuery(
      Object.defineProperty({}, "ingestSeqTieBreak", { get: read, enumerable: true }),
    );
    expect(read).not.toHaveBeenCalled();
    expect(query.limit).toBe(12);
    expect(query.retrieval).toEqual(profile.retrieval);
  });

  it("GUARD: a ranking key next to the tie-break replaces the profile", async () => {
    const query = await storeQuery({ ingestSeqTieBreak: true, mode: "keyword" });
    expect(query.limit).toBe(8);
    expect(query.retrieval?.mode).toBe("keyword");
    expect(query.retrieval?.gistBlend).toBeUndefined();
  });
});
