import { InMemoryMemoryStore } from "@omega/memory/stores";
import { describe, expect, it, vi } from "vitest";
import { createAgentMemoryRecall } from "./agent-memory-recall.js";
import { assembleContextPack, type ContextAssemblyOptions, type MemoryRecallDetail } from "./contexts.js";
import { createOmega } from "./index.js";
import { functionModel } from "./testing/scripted-model.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec } from "./types.js";

type Policy = NonNullable<AgentSpec["memory"]>;
const base: Policy = { enabled: true, scopes: ["workspace"] };
const text = "recall the orchard plan";
const query = { text, scopes: ["workspace"], workspaceId: "w", agentId: "a", sessionId: "s" };
// W-ON-1: the memory product defaults turn ON. Deterministic fixtures only (mocked store search, no model call).
const ON_KEYS = ["answerFromRecalledEvidence", "derivedNotes", "preferenceProfile", "jointAnswerSupport", "preferenceAnswerContract",
  "budgetFirstRecall", "sessionGroupedContext", "preferenceIntent", "predicatePairRecall", "eventRangeExecute", "termSpecificity", "rankResolution",
  "replyPromotion", "replyQueryGate", "legInterleave", "contextKeys", "gistBlend",
  "factSourceFusion", "factAugmentedKey", "gistMargin", "selectionNoPad", "queryCenteredWindow", "recencyFromValidTime",
  "supersessionDemotion", "supersessionOrder", "aggregateExpansion", "episodicContext", "sessionSummaries"] as const;
// Consumed by assembly, never copied into a store query (the existing invariant).
const ASSEMBLY_ONLY = ["derivedNotes", "preferenceProfile", "jointAnswerSupport", "preferenceAnswerContract", "budgetFirstRecall", "sessionGroupedContext"] as const;
// conversationFactValidity "auto" is ON with the profile; the other rows stay held off.
const HELD = { conversationFactValidity: "auto", selectionRerank: "off", includeDiagnostics: false } as const;
// brief: "In RUNTIME_DEFAULT_RECALL set joinCompletion: false and lexicalAssociation: false (in place)"; paired RED: contexts-default-profile.test.ts PROFILE_JOIN_LEXICAL_OFF.
const MEASURED_OFF = { joinCompletion: false, lexicalAssociation: false } as const;
const ON_PROFILE = {
  mode: "hybrid", gistRescue: true,
  ...Object.fromEntries(ON_KEYS.filter((key) => !(ASSEMBLY_ONLY as readonly string[]).includes(key)).map((key) => [key, true])),
  boundedQueryVariants: "fast", turnNeighbours: 1, rankFusion: "rrf", ...HELD, ...MEASURED_OFF
};

// The runtime default recall profile as a store query carries it (W-ON-1: every product option ON).
const rtl2 = ON_PROFILE;
const selected = { selector: expect.objectContaining({ id: "host", select: expect.any(Function) }) };

async function assemble(policy: Policy, config: {
  input?: string; options?: ContextAssemblyOptions; runBound?: boolean;
} = {}) {
  const agent: AgentSpec = { id: "a", name: "Recall", instructions: "Answer.", model: "host", memory: policy };
  const memory = new InMemoryMemoryStore(); // advertises the real perSearchSelector capability
  const search = vi.spyOn(memory, "search").mockResolvedValue([]);
  const onRecalled = vi.fn<(detail: MemoryRecallDetail) => void>();
  const recallMemory = config.runBound ? createAgentMemoryRecall({
    agent, provider: functionModel({ id: "host", respond: () => "[m1]" })
  }) : undefined;
  const pack = await assembleContextPack({
    memory, agent, context: { runId: "r", traceId: "t", sessionId: "s", agent },
    input: { input: config.input ?? text, workspaceId: "w" }, onRecalled,
    ...(config.options === undefined ? {} : { options: config.options }),
    ...(recallMemory === undefined ? {} : { recallMemory })
  });
  return { calls: search.mock.calls, pack, onRecalled };
}

describe("runtime default memory recall", () => {
  it("NO_RETRIEVAL_GETS_RTL2", async () => {
    const ownUndefined = Object.defineProperty({ ...base }, "retrieval", { value: undefined });
    for (const policy of [base, ownUndefined]) {
      expect((await assemble(policy)).calls).toStrictEqual([[{ ...query, retrieval: rtl2, limit: 12 }]]);
    }
  });

  it("EMPTY_RETRIEVAL_OBJECT_IS_TODAY", async () => {
    const explicit = await assemble({ ...base, retrieval: {} });
    expect(explicit.calls).toStrictEqual([[{ ...query, retrieval: {}, limit: 8 }]]);
    expect(explicit.onRecalled).toHaveBeenCalledWith(expect.objectContaining({ mode: "keyword" }));
    const omitted = await assemble(base);
    expect(omitted.calls).toStrictEqual([[{ ...query, retrieval: rtl2, limit: 12 }]]);
  });

  it("PER_FIELD_OPT_OUT", async () => {
    for (const retrieval of [{ gistRescue: false }, { mode: "keyword" }] as const) {
      const explicit = await assemble({ ...base, retrieval: { ...retrieval } });
      expect(explicit.calls).toStrictEqual([[{ ...query, retrieval, limit: 8 }]]);
    }
    // Dropping the last explicit field is not the same as dropping the entire policy object.
    expect((await assemble(base)).calls).toStrictEqual([[{ ...query, retrieval: rtl2, limit: 12 }]]);
  });

  it("TOPK_AND_MAXENTRIES_PRECEDENCE", async () => {
    for (const [policy, options, limit] of [
      [{ ...base, topK: 5 }, {}, 5], [base, { maxEntries: 6 }, 6],
      [{ ...base, topK: 5 }, { maxEntries: 6 }, 5]
    ] as const) {
      const explicit = await assemble({ ...policy, retrieval: {} }, { options });
      expect(explicit.calls).toStrictEqual([[{ ...query, retrieval: {}, limit }]]);
      expect((await assemble(policy, { options })).calls).toStrictEqual([[{ ...query, retrieval: rtl2, limit }]]);
    }
  });

  it("EXACT_PLAN_STILL_WINS", async () => {
    const quoted = { input: `"${text}"` };
    const explicit = await assemble({ ...base, retrieval: { mode: "keyword", gistRescue: true } }, quoted);
    expect(explicit.calls).toStrictEqual([[{ ...query, retrieval: { mode: "exact" }, limit: 8 }]]);
    const omitted = await assemble(base, quoted);
    expect(omitted.calls).toStrictEqual([[{ ...query, retrieval: { mode: "exact" }, limit: 12 }]]);
    expect(omitted.onRecalled).toHaveBeenCalledWith(expect.objectContaining({ mode: "exact" }));
  });

  it("INHERITED_OR_ACCESSOR_RETRIEVAL_IS_ABSENT", async () => {
    const config = { runBound: true, options: { answerContract: "question-sensitive" } } as const;
    const optOut = { mode: "keyword", answerTimeSelection: false, answerFromRecalledEvidence: true } as const;
    // Own data may disable the recall seam and enable answer rendering, even on an empty pack.
    const explicit = await assemble({ ...base, retrieval: optOut }, config);
    expect(explicit.calls).toStrictEqual([[{ ...query, retrieval: optOut, limit: 8 }]]);
    expect(explicit.pack.answerPolicy).toEqual(expect.any(String));

    const getter = vi.fn(() => { throw new Error("retrieval getter must not run"); });
    const inherited = Object.setPrototypeOf({ ...base }, { retrieval: optOut });
    const accessor = Object.defineProperty({ ...base }, "retrieval", { get: getter, enumerable: true });
    for (const policy of [accessor, inherited]) {
      const memory = new InMemoryMemoryStore();
      const search = vi.spyOn(memory, "search").mockResolvedValue([]);
      const host = functionModel({ id: "host", respond: () => "answer" });
      const app = createOmega({ providers: [host], memory });
      const agent = { id: "a", name: "Recall", instructions: "Answer.", model: "host", memory: policy };
      await app.runtime.run(agent, { input: text, workspaceId: "w", sessionId: "s" });
      expect(search.mock.calls).toStrictEqual([[{ ...query, retrieval: { ...rtl2, answerTimeSelection: true }, limit: 12 }, selected]]);
      const direct = await assemble(policy, { options: config.options });
      expect(getter).not.toHaveBeenCalled();
      expect(direct.calls).toStrictEqual([[{ ...query, retrieval: rtl2, limit: 12 }]]);
      expect(direct.onRecalled).toHaveBeenCalledWith(expect.objectContaining({ mode: "hybrid" }));
      // W-ON-1: the answer arm is ON by default, so an absent (inherited/accessor) policy renders the contract.
      expect(direct.pack.answerPolicy).toEqual(expect.any(String));
    }
  });

  it("SELECTION_UNCHANGED", async () => {
    const explicit = await assemble({ ...base, retrieval: {} }, { runBound: true });
    expect(explicit.calls).toStrictEqual([[{ ...query, retrieval: { answerTimeSelection: true }, limit: 8 }, selected]]);
    const omitted = await assemble(base, { runBound: true });
    expect(omitted.calls).toStrictEqual([[{ ...query, retrieval: { ...rtl2, answerTimeSelection: true }, limit: 12 }, selected]]);
  });

  it("RUNTIME_DEFAULT_RECALL_WITHOUT_EMBEDDER_FALLS_BACK", async () => {
    // No embedder on the store and none installed by default: the default hybrid recall must
    // complete the run, recall what keyword recall recalls, and emit no error event.
    async function run(retrieval?: Policy["retrieval"]) {
      const memory = new InMemoryMemoryStore({ embedder: null });
      for (const [content, importance] of [
        ["The orchard plan: plant pears along the north wall.", 0.4],
        ["Recall that the orchard plan budget is 900 euros.", 0.9],
        ["The orchard has twelve apple trees.", 0.6],
        ["Lunch is paella on Friday.", 0.5]
      ] as const) await memory.put({ scope: "workspace", workspaceId: "w", tags: [], content, importance });
      const search = vi.spyOn(memory, "search");
      const trace = new InMemoryTraceSink();
      const host = functionModel({ id: "host", respond: () => "answer" });
      const app = createOmega({ providers: [host], memory, trace });
      const agent: AgentSpec = { id: "a", name: "Recall", instructions: "Answer.", model: "host",
        memory: { ...base, ...(retrieval === undefined ? {} : { retrieval }) } };
      const output = await app.runtime.run(agent, { input: text, workspaceId: "w", sessionId: "s" });
      const searches = await Promise.allSettled(search.mock.results.map((result) => result.value));
      return { output, trace, sent: search.mock.calls.map(([query]) => query.retrieval), searches };
    }
    const fallback = await run();
    const keyword = await run({ mode: "keyword" });
    expect(fallback.sent).toStrictEqual([{ ...rtl2, answerTimeSelection: true }]);
    expect(keyword.sent).toStrictEqual([{ mode: "keyword", answerTimeSelection: true }]);
    for (const arm of [fallback, keyword]) {
      expect(arm.output.content).toBe("answer");
      expect(arm.searches.map((result) => result.status)).toStrictEqual(["fulfilled"]);
      const failures = arm.trace.events.filter((event) => /error|fail/i.test(event.kind as string));
      expect(failures).toStrictEqual([]);
      const recalled = arm.trace.events.filter((event) => event.kind === "memory.recalled");
      expect(recalled).toHaveLength(1);
      expect(recalled[0]?.data).not.toHaveProperty("recallError");
    }
    const ids = (arm: typeof fallback) => (arm.output.memoriesRecalled ?? []).map((record) => record.content).sort();
    expect(ids(fallback)).toHaveLength(3);
    expect(ids(fallback)).toStrictEqual(ids(keyword));
  });
});

describe("assembly-only retrieval keys keep the runtime default", () => {
  const contract = { answerContract: "question-sensitive" } as const;

  it("BUDGET_FIRST_ALONE_KEEPS_RTL2", async () => {
    // No finite budget: the flag is inert and recall is the default.
    const inert = await assemble({ ...base, retrieval: { budgetFirstRecall: true } });
    expect(inert.calls).toStrictEqual([[{ ...query, retrieval: rtl2, limit: 12 }]]);
    expect(inert.onRecalled).toHaveBeenCalledWith(expect.objectContaining({ mode: "hybrid" }));
    // A small budget still widens from the default limit of 10, never from 8.
    const small = await assemble({ ...base, contextBudget: 300, retrieval: { budgetFirstRecall: true } });
    expect(small.calls).toStrictEqual([[{ ...query, retrieval: rtl2, limit: 12 }]]);
    // A larger budget widens recall to floor(budget / 60), as the top-level flag does.
    const wide = await assemble({ ...base, contextBudget: 1800, retrieval: { budgetFirstRecall: true } });
    expect(wide.calls).toStrictEqual([[{ ...query, retrieval: rtl2, limit: 30 }]]);
    const topLevel = await assemble({ ...base, contextBudget: 1800, budgetFirstRecall: true });
    expect(wide.calls).toStrictEqual(topLevel.calls);
  });

  it("ANSWER_FLAG_ALONE_KEEPS_RTL2", async () => {
    const nested = await assemble({ ...base, retrieval: { answerFromRecalledEvidence: true } }, { options: contract });
    expect(nested.calls).toStrictEqual([[{ ...query, retrieval: { ...rtl2, answerFromRecalledEvidence: true }, limit: 12 }]]);
    expect(nested.onRecalled).toHaveBeenCalledWith(expect.objectContaining({ mode: "hybrid" }));
    // The answer arm still turns on, exactly as the assembly override does.
    expect(nested.pack.answerPolicy).toEqual(expect.any(String));
    const override = await assemble(base, { options: { ...contract, answerFromRecalledEvidence: true } });
    expect(nested.calls).toStrictEqual(override.calls);
    expect(nested.pack.answerPolicy).toBe(override.pack.answerPolicy);
    const off = await assemble({ ...base, retrieval: { answerFromRecalledEvidence: false } }, { options: contract });
    expect(off.calls).toStrictEqual([[{ ...query, retrieval: { ...rtl2, answerFromRecalledEvidence: false }, limit: 12 }]]);
    expect(off.pack.answerPolicy).toBeUndefined();
  });

  it("STRICT_SUPPORT_ALONE_KEEPS_RTL2", async () => {
    for (const strictAnswerSupport of [true, false]) {
      const strict = await assemble({ ...base, retrieval: { strictAnswerSupport } });
      expect(strict.calls).toStrictEqual([[{ ...query, retrieval: rtl2, limit: 12 }]]);
      expect(strict.onRecalled).toHaveBeenCalledWith(expect.objectContaining({ mode: "hybrid" }));
    }
  });

  it("ALL_ASSEMBLY_KEYS_TOGETHER_KEEP_RTL2", async () => {
    const retrieval = { budgetFirstRecall: true, answerFromRecalledEvidence: true, strictAnswerSupport: true };
    const all = await assemble({ ...base, contextBudget: 1800, retrieval }, { options: contract });
    expect(all.calls).toStrictEqual([[{ ...query, retrieval: { ...rtl2, answerFromRecalledEvidence: true }, limit: 30 }]]);
    expect(all.pack.answerPolicy).toEqual(expect.any(String));
  });

  it("ASSEMBLY_KEY_WITH_RANKING_KEY_IS_EXPLICIT", async () => {
    const small = await assemble({ ...base, contextBudget: 300, retrieval: { budgetFirstRecall: true, mode: "keyword" } });
    expect(small.calls).toStrictEqual([[{ ...query, retrieval: { mode: "keyword" }, limit: 8 }]]);
    const wide = await assemble({ ...base, contextBudget: 1800, retrieval: { budgetFirstRecall: true, mode: "keyword" } });
    expect(wide.calls).toStrictEqual([[{ ...query, retrieval: { mode: "keyword" }, limit: 30 }]]);
    const answer = { answerFromRecalledEvidence: true, gistRescue: false } as const;
    const answered = await assemble({ ...base, retrieval: answer }, { options: contract });
    expect(answered.calls).toStrictEqual([[{ ...query, retrieval: answer, limit: 8 }]]);
    expect(answered.onRecalled).toHaveBeenCalledWith(expect.objectContaining({ mode: "keyword" }));
    expect(answered.pack.answerPolicy).toEqual(expect.any(String));
    const strict = await assemble({ ...base, retrieval: { strictAnswerSupport: true, mode: "hybrid" } });
    expect(strict.calls).toStrictEqual([[{ ...query, retrieval: { mode: "hybrid" }, limit: 8 }]]);
    // An inherited ranking key under assembly-only own keys is not treated as an empty policy.
    const inheritedRanking = Object.setPrototypeOf({ budgetFirstRecall: true }, { mode: "keyword" }) as Policy["retrieval"];
    const layered = await assemble({ ...base, retrieval: inheritedRanking! });
    expect(layered.calls[0]?.[0]).toMatchObject({ limit: 8 });
    expect(layered.onRecalled).toHaveBeenCalledWith(expect.objectContaining({ mode: "keyword" }));
  });

  it("EMPTY_OBJECT_STAYS_EXPLICIT", async () => {
    const explicit = await assemble({ ...base, retrieval: {} });
    expect(explicit.calls).toStrictEqual([[{ ...query, retrieval: {}, limit: 8 }]]);
    expect(explicit.onRecalled).toHaveBeenCalledWith(expect.objectContaining({ mode: "keyword" }));
  });

  it("ACCESSOR_OR_INHERITED_ASSEMBLY_RETRIEVAL_IS_ABSENT", async () => {
    const getter = vi.fn(() => { throw new Error("retrieval getter must not run"); });
    const assemblyOnly = { budgetFirstRecall: true, answerFromRecalledEvidence: true };
    const inherited = Object.setPrototypeOf({ ...base, contextBudget: 300 }, { retrieval: assemblyOnly }) as Policy;
    const accessor = Object.defineProperty({ ...base, contextBudget: 300 }, "retrieval", { get: getter, enumerable: true });
    for (const policy of [inherited, accessor]) {
      const absent = await assemble(policy, { options: contract });
      expect(getter).not.toHaveBeenCalled();
      expect(absent.calls).toStrictEqual([[{ ...query, retrieval: rtl2, limit: 12 }]]);
      // W-ON-1: the answer arm is ON by default, so an absent (inherited/accessor) policy renders the contract.
      expect(absent.pack.answerPolicy).toEqual(expect.any(String));
    }
  });
});

describe("W-ON-1 product defaults turn ON", () => {
  it("NO_RETRIEVAL_SENDS_THE_FULL_ON_PROFILE", async () => {
    expect((await assemble(base)).calls).toStrictEqual([[{ ...query, retrieval: ON_PROFILE, limit: 12 }]]);
  });

  it("EVERY_ON_KEY_OPTS_OUT_BY_AN_OWN_DATA_FALSE", async () => {
    for (const key of ON_KEYS) {
      const out = await assemble({ ...base, retrieval: { [key]: false } as Policy["retrieval"] & object });
      if (key === "answerFromRecalledEvidence" || key === "sessionSummaries") {
        // These isolated switches retain the rest of the profile and travel to the store.
        expect(out.calls, key).toStrictEqual([[{ ...query, retrieval: { ...ON_PROFILE, [key]: false }, limit: 12 }]]);
      } else if ((ASSEMBLY_ONLY as readonly string[]).includes(key)) {
        // Assembly-only: the default ranking stays, only that key is off.
        expect(out.calls[0]?.[0]?.retrieval, key).toMatchObject({ mode: "hybrid", gistRescue: true });
      } else {
        expect(out.calls, key).toStrictEqual([[{ ...query, retrieval: { [key]: false }, limit: 8 }]]);
      }
    }
    for (const retrieval of [{ boundedQueryVariants: "off" }, { rankFusion: false }, { turnNeighbours: 2 }] as const) {
      expect((await assemble({ ...base, retrieval })).calls).toStrictEqual([[{ ...query, retrieval, limit: 8 }]]);
    }
  });

  it("ASSEMBLY_KEYS_FOLLOW_THE_DEFAULT_AND_OPT_OUT", async () => {
    // answerFromRecalledEvidence ON by default: the answer contract renders without any opt-in.
    const options = { answerContract: "question-sensitive" } as const; // an empty recall only renders the policy when asked
    expect((await assemble(base, { options })).pack.answerPolicy).toEqual(expect.any(String));
    expect((await assemble({ ...base, retrieval: { answerFromRecalledEvidence: false } }, { options })).pack.answerPolicy).toBeUndefined();
    // budgetFirstRecall ON by default: a finite budget widens recall; own false keeps the plain limit.
    expect((await assemble({ ...base, contextBudget: 1800 })).calls[0]?.[0]?.limit).toBe(30);
    expect((await assemble({ ...base, contextBudget: 1800, retrieval: { budgetFirstRecall: false } })).calls[0]?.[0]?.limit).toBe(12);
    expect((await assemble({ ...base, contextBudget: 1800, budgetFirstRecall: false })).calls[0]?.[0]?.limit).toBe(12);
  });

  it("HELD_ROWS_STAY_OFF_AND_OWN_DATA_STILL_WINS", async () => {
    const sent = (await assemble(base)).calls[0]![0].retrieval as Record<string, unknown>;
    for (const [key, value] of Object.entries(HELD)) expect(sent[key], key).toBe(value);
    expect(sent).not.toHaveProperty("reasonOverMemories");
  });
});
