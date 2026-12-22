import { InMemoryMemoryStore } from "@omega/memory/stores";
import { describe, expect, it, vi } from "vitest";
import { createAgentMemoryRecall } from "./agent-memory-recall.js";
import { assembleContextPack, RUNTIME_DEFAULT_RECALL, type ContextAssemblyOptions, type MemoryRecallDetail } from "./contexts.js";
import { functionModel } from "./testing/scripted-model.js";
import type { AgentSpec } from "./types.js";

type Policy = NonNullable<AgentSpec["memory"]>;
const base: Policy = { enabled: true, scopes: ["workspace"] };
const COUNT = "How many different museums did I visit across my trips?";
const MUSEUMS = ["the Louvre in Paris", "the Prado in Madrid", "the Uffizi in Florence", "the Met in New York", "the Tate Modern in London"];
const FRAMES = [
  "How many different years did I count across my life? A different one each time.",
  "I wonder how many different things I did across my life in total.",
  "Across my years I count many different days, how many in total?",
  "How many different books did I read in total across my summers?",
  "How many different friends did I meet across my summers in total?",
  "Different weeks across my life, how many did I plan in total?",
  "How many different cities did I live in across my life in total?",
  "In total how many different meals did I eat across my summers?",
  "How many different songs did I sing across my summers in total?",
  "How many different hats did I wear across my summers in total?",
  "Across my life how many different walks did I take in total?",
  "In total, how many different lakes did I swim in across my summers?"
];
const hasExpansion = (retrieval: unknown): boolean => {
  const descriptor = Object.getOwnPropertyDescriptor(retrieval ?? {}, "aggregateExpansion");
  return descriptor !== undefined && "value" in descriptor && descriptor.value === true;
};

async function assemble(policy: Policy, config: { input?: string; options?: ContextAssemblyOptions; runBound?: boolean; memory?: InMemoryMemoryStore; mock?: boolean } = {}) {
  const agent: AgentSpec = { id: "a", name: "Recall", instructions: "Answer.", model: "host", memory: policy };
  const memory = config.memory ?? new InMemoryMemoryStore();
  const search = config.mock === false ? vi.spyOn(memory, "search") : vi.spyOn(memory, "search").mockResolvedValue([]);
  const onRecalled = vi.fn<(detail: MemoryRecallDetail) => void>();
  const recallMemory = config.runBound ? createAgentMemoryRecall({ agent, provider: functionModel({ id: "host", respond: () => "[m1]" }) }) : undefined;
  const pack = await assembleContextPack({
    memory, agent, context: { runId: "r", traceId: "t", sessionId: "s", agent },
    input: { input: config.input ?? "recall the orchard plan", workspaceId: "w" }, onRecalled,
    ...(config.options === undefined ? {} : { options: config.options }),
    ...(recallMemory === undefined ? {} : { recallMemory })
  });
  return { calls: search.mock.calls, pack, onRecalled };
}

async function seeded(): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore({ selector: null } as never);
  for (const [index, museum] of MUSEUMS.entries()) {
    await store.put({ scope: "workspace", workspaceId: "w", content: `One of the museums I went to was ${museum}, number ${index}.`, tags: [], importance: 0.5 } as never);
  }
  for (const frame of FRAMES) await store.put({ scope: "workspace", workspaceId: "w", content: frame, tags: [], importance: 0.5 } as never);
  return store;
}
const museumsIn = (pack: { entries: readonly { record: { content: string } }[] }): number => pack.entries.filter(({ record }) => record.content.includes("museums I went to")).length;

describe("runtime default recall: aggregateExpansion", () => {
  it("DEFAULT_PROFILE_HAS_AGGREGATE_EXPANSION", () => {
    expect((RUNTIME_DEFAULT_RECALL as unknown as Record<string, unknown>)["aggregateExpansion"]).toBe(true);
  });

  it("DEFAULT_QUERY_CARRIES_AGGREGATE_EXPANSION", async () => {
    for (const runBound of [false, true]) {
      const { calls } = await assemble(base, { runBound });
      expect(calls).toHaveLength(1);
      expect(hasExpansion(calls[0]![0].retrieval)).toBe(true);
    }
  });

  it("DEFAULT_AGENT_COUNTING_QUESTION_SERVES_EVERY_SESSION", async () => {
    const store = await seeded();
    const on = await assemble(base, { input: COUNT, memory: store, mock: false });
    expect(museumsIn(on.pack as never)).toBe(5);
    // OFF precondition: the opt-out (profile spread without limit, key false, topK 10) serves at most three.
    const { limit: _limit, ...profile } = RUNTIME_DEFAULT_RECALL;
    const off = await assemble({ ...base, topK: RUNTIME_DEFAULT_RECALL.limit, retrieval: { ...profile, aggregateExpansion: false } as never }, { input: COUNT, memory: store, mock: false });
    expect(museumsIn(off.pack as never)).toBeLessThanOrEqual(3);
  });

  it("ASSEMBLY_ONLY_POLICY_KEEPS_AGGREGATE_EXPANSION", async () => {
    const { calls } = await assemble({ ...base, retrieval: { derivedNotes: false } });
    expect(calls).toHaveLength(1);
    expect(hasExpansion(calls[0]![0].retrieval)).toBe(true);
    expect(Object.getOwnPropertyDescriptor(calls[0]![0].retrieval, "derivedNotes")).toBeUndefined();
  });
});

describe("runtime default recall: aggregateExpansion controls", () => {
  it("a cross-tenant museum record is not served under the default", async () => {
    const store = await seeded();
    await store.put({ scope: "workspace", workspaceId: "other", content: "One of the museums I went to was the Hermitage in Petersburg.", tags: [], importance: 0.5 } as never);
    const { pack } = await assemble(base, { input: COUNT, memory: store, mock: false });
    expect(pack.entries.every(({ record }) => (record as { workspaceId?: string }).workspaceId === "w")).toBe(true);
    expect(pack.entries.some(({ record }) => record.content.includes("Hermitage"))).toBe(false);
  });

  it("pack entries and the onRecalled detail carry no expansion query text", async () => {
    const store = await seeded();
    const { pack, onRecalled } = await assemble(base, { input: COUNT, memory: store, mock: false });
    expect(JSON.stringify(pack.entries)).not.toContain("museums visit trips");
    expect(JSON.stringify(onRecalled.mock.calls)).not.toContain("museums visit trips");
  });

  it("a quoted question still gets { mode: \"exact\" } with no aggregateExpansion key", async () => {
    const { calls } = await assemble(base, { input: `"${COUNT}"` });
    expect(calls[0]![0].retrieval).toStrictEqual({ mode: "exact" });
  });

  it("a non-aggregate question and a frame-only question are identical to the profile with the key false", async () => {
    const store = await seeded();
    const { limit: _limit, ...profile } = RUNTIME_DEFAULT_RECALL;
    for (const input of ["When did I go to the Louvre?", "How many in total?"]) {
      const on = await assemble(base, { input, memory: store, mock: false });
      const off = await assemble({ ...base, topK: RUNTIME_DEFAULT_RECALL.limit, retrieval: { ...profile, aggregateExpansion: false } as never }, { input, memory: store, mock: false });
      expect(on.pack.entries.map(({ record }) => record.id)).toEqual(off.pack.entries.map(({ record }) => record.id));
    }
  });

  it("embedder query calls are equal ON and OFF for a counting question", async () => {
    const run = async (aggregateExpansion: boolean) => {
      const queries: string[] = [];
      const embedder = { id: "count", dimensions: 2, embed: async (texts: readonly string[]) => { queries.push(...texts); return texts.map(() => [1, 0]); } };
      const store = new InMemoryMemoryStore({ selector: null, embedder } as never);
      for (const museum of MUSEUMS) await store.put({ scope: "workspace", workspaceId: "w", content: `One of the museums I went to was ${museum}.`, tags: [], importance: 0.5 } as never);
      queries.length = 0;
      const { limit: _limit, ...profile } = RUNTIME_DEFAULT_RECALL;
      await assemble({ ...base, topK: 10, retrieval: { ...profile, aggregateExpansion } as never }, { input: COUNT, memory: store, mock: false });
      return queries.length;
    };
    expect(await run(true)).toBe(await run(false));
  });
});
