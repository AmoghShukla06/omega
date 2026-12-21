import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, createContextPackVersion, renderContextPack, summarizeContextPack } from "@omega/memory/stores";
import { memoryAnswerBasis, memoryAnswerContract } from "@omega/memory/machinery";
import { ingestMemoryConversation, type ConversationFactWriter } from "@omega/memory/ingest";
import { assembleContextPack, assembleRepairedContextPack, createContextVersionRecord, type ContextRepairPolicyResolution } from "./contexts.js";
import { agent, runAgent } from "./framework.js";
import { memoryTools } from "./memory-tools.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse, RuntimeContext } from "./types.js";

const spec: AgentSpec = {
  id: "answer-contract", name: "Answer contract", instructions: "Answer the live question.", model: "capture",
  // W-ON-1: budget-first recall is on by default and drops all entries at tiny budgets; these tests check non-budget-first record packing, so pin it off
  memory: { enabled: true, scopes: ["user"], retrieval: { answerFromRecalledEvidence: true, budgetFirstRecall: false }, topK: 2, contextBudget: 1000, writeUserMessages: false, writeAssistantMessages: false }
};
const context: RuntimeContext = { runId: "run", traceId: "trace", agent: spec, sessionId: "session", userId: "ari" };

async function fixture() {
  const memory = new InMemoryMemoryStore();
  const first = await memory.put({
    scope: "user", ownerId: "ari", kind: "preference", content: "Ari prefers chicken for dinner.", tags: [], importance: 0.8,
    metadata: { source: { timestamp: "2026-01-01", speaker: "user" }, fact: { assertionStatus: "asserted", sourceRecordIds: ["raw-food"], sourceTurnIds: ["t1"] } }
  });
  const second = await memory.put({
    scope: "user", ownerId: "ari", kind: "semantic", content: "Ari has twenty minutes and a small dinner budget.", tags: [], importance: 0.8,
    metadata: { source: { timestamp: "2026-01-02", speaker: "user" } }
  });
  const hits = [first, second].map((record) => ({ record, score: 1 }));
  const search = vi.spyOn(memory, "search").mockResolvedValue(hits);
  return { memory, hits, search };
}

function capture(searchQuery?: string): ModelProvider & { requests: ModelRequest[]; results: string[] } {
  const requests: ModelRequest[] = [];
  const results: string[] = [];
  return {
    id: "capture", supports: ["text"], requests, results,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push(request);
      const result = [...request.messages].reverse().find((message) => message.role === "tool");
      if (searchQuery !== undefined && result === undefined) {
        return { content: "", toolCalls: [{ id: "search", name: "memory_search", arguments: { query: searchQuery } }] };
      }
      if (result !== undefined) results.push(typeof result.content === "string" ? result.content : JSON.stringify(result.content));
      return { content: "A quick chicken skillet could fit the remembered chicken preference and time/budget constraints." };
    }
  };
}

describe("memory answer contract on shipped core surfaces", () => {
  it("delivers consistent grounding and source basis; memory_search defers to the initial exact reply", async () => {
    const { memory, hits, search } = await fixture();
    const provider = capture("chicken dinner"); // A keyword query is not the user's answer intent.
    const put = vi.spyOn(memory, "put");
    const tools = memoryTools({ store: memory, answerFromRecalledEvidence: true });
    await runAgent(agent({ ...spec, tools }), "Can you suggest a quick inexpensive dinner?", {
      providers: [provider], memory, run: { userId: "ari", sessionId: "session" }
    });
    const initial = provider.requests[0]!.messages.map((m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n");
    const returned = JSON.parse(provider.results[0]!) as {
      note: string; facts: string[]; records: Array<{ id: string; fact: string; basis: string; sourceTime?: string; assertionStatus?: string }>;
    };
    expect(initial).toContain(memoryAnswerContract("question-sensitive", true));
    expect(returned.note).toContain(memoryAnswerContract());
    expect(returned.note).toContain("If the system answer contract specifies an exact missing-fact reply, use its wording.");
    expect(returned.note).toContain("Related evidence was recalled; it may not answer the live question.");
    expect(initial).toContain("not a stored fact");
    for (const { record } of hits) {
      expect(initial).toContain(record.content);
      expect(initial).toContain(JSON.stringify({ citation: `mem:${record.id}`, ...memoryAnswerBasis(record) }));
      expect(returned.records.find((item) => item.id === record.id)).toMatchObject({ id: record.id, fact: record.content, ...memoryAnswerBasis(record) });
    }
    expect(returned.facts).toEqual(hits.map(({ record }) => record.content));
    expect(returned.records[0]).toMatchObject({ basis: "derived", assertionStatus: "asserted", sourceTime: "2026-01-01" });
    expect(search.mock.calls.every(([query]) => query.ownerId === "ari")).toBe(true);
    expect(put).not.toHaveBeenCalled();
    expect(await memory.list()).toHaveLength(2);
    expect(String(tools[0].description)).toContain("explicit user confirmation");
  });

  it("bounds a fifty-repeat fact through stored support, automatic context and the search-tool prompt", async () => {
    const memory = new InMemoryMemoryStore({ embedder: null });
    const factWriter: ConversationFactWriter = async (window) => {
      const source = window.sources.at(-1)!;
      return { facts: [{ subject: "Ari", subjectId: "ari", relation: "prefers", object: "tea",
        content: "Ari prefers tea.", kind: "preference", assertionStatus: "asserted", negated: false, event: false,
        supports: [{ recordId: source.recordId, start: source.start, end: source.end, quote: source.content }] }] };
    };
    let afterEight = "";
    const single: AgentSpec = { ...spec, memory: { ...spec.memory!, topK: 1, contextBudget: 1200 } };
    const search = vi.spyOn(memory, "search");
    let lastPack: Awaited<ReturnType<typeof assembleContextPack>> | undefined;
    for (let turnIndex = 0; turnIndex < 50; turnIndex++) {
      await ingestMemoryConversation({ conversationId: "tea-history", sessionId: "source",
        binding: { scope: "user", ownerId: "ari" }, participants: [{ id: "ari", name: "Ari" }],
        turns: [{ turnId: `tea-${turnIndex}`, turnIndex, speaker: "ari", role: "user", content: "I prefer tea." }]
      }, { store: memory, factWriter });
      if (turnIndex !== 7 && turnIndex !== 49) continue;
      const storedFacts = (await memory.list()).filter((record) => record.metadata?.fact !== undefined);
      expect(storedFacts).toHaveLength(1);
      const record = storedFacts[0]!;
      expect(record.metadata?.fact).toMatchObject({ sourceRecordIds: expect.any(Array),
        sourceTurnIds: Array.from({ length: 8 }, (_, index) => `tea-${index}`) });
      const basis = memoryAnswerBasis(record);
      expect(basis.sourceRecordIds).toHaveLength(3);
      expect(basis.sourceTurnIds).toEqual(["tea-0", "tea-1", "tea-2"]);
      search.mockResolvedValue([{ record, score: 1 }]);
      lastPack = await assembleContextPack({ memory, agent: single, context,
        input: { input: "What drink do I prefer?", userId: "ari" } });
      const rendered = renderContextPack(lastPack);
      expect(lastPack.answerPolicy).toContain(JSON.stringify({ citation: `mem:${record.id}`, ...basis }));
      expect(lastPack.totalEstimatedTokens).toBe(Math.ceil(rendered.length / 4));
      expect(lastPack.totalEstimatedTokens).toBeLessThanOrEqual(1200);
      expect(lastPack.overflowTokens).toBe(0);
      if (turnIndex === 7) afterEight = rendered;
      else expect(rendered).toBe(afterEight);
    }
    expect(await memory.list()).toHaveLength(51); // Fifty raw turns still exist beside one fact.
    const provider = capture("tea");
    await runAgent(agent({ ...single, tools: memoryTools({ store: memory, answerFromRecalledEvidence: true }) }), "What drink do I prefer?", {
      providers: [provider], memory, run: { userId: "ari", sessionId: "session" }
    });
    const initial = provider.requests[0]!.messages.map((m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n");
    expect(initial).toContain(renderContextPack(lastPack!));
    expect(initial).not.toContain('"tea-49"');
    const returned = JSON.parse(provider.results[0]!) as { records: Array<{ sourceRecordIds: string[]; sourceTurnIds: string[] }> };
    expect(returned.records).toHaveLength(1);
    expect(returned.records[0]!.sourceRecordIds).toHaveLength(3);
    expect(returned.records[0]!.sourceTurnIds).toEqual(["tea-0", "tea-1", "tea-2"]);
  });

  it.each([false, true])("admits dynamic provenance only inside the complete-render budget (strict=%s)", async (strictBudget) => {
    const { memory, hits, search } = await fixture();
    const hit = hits[0]!;
    const record = { ...hit.record, metadata: { ...hit.record.metadata, fact: { assertionStatus: "asserted",
      sourceRecordIds: Array.from({ length: 50 }, (_, index) => `raw-${index}`),
      sourceTurnIds: Array.from({ length: 50 }, (_, index) => `turn-${index}`)
    } } };
    search.mockResolvedValue([{ ...hit, record }]);
    const request = { memory, agent: spec, context, input: { input: "chicken", userId: "ari" } };
    const full = await assembleContextPack({ ...request, options: { tokenBudget: Infinity, strictBudget } });
    const row = JSON.stringify({ citation: `mem:${record.id}`, ...memoryAnswerBasis(record) });
    expect(full.answerPolicy).toContain(row);
    expect(row).not.toContain('"raw-3"');
    const tightBudget = Math.ceil((renderContextPack(full).length - row.length - 1) / 4);
    const tight = await assembleContextPack({ ...request, options: { tokenBudget: tightBudget, strictBudget } });
    expect(tight.entries).toEqual(full.entries);
    expect(tight.version.refs).toEqual(full.version.refs);
    expect(tight.answerPolicy).toContain(memoryAnswerContract());
    expect(tight.answerPolicy).not.toContain(row);
    expect(tight.totalEstimatedTokens).toBe(Math.ceil(renderContextPack(tight).length / 4));
    expect(tight.totalEstimatedTokens).toBeLessThanOrEqual(tightBudget);
    expect(tight.overflowTokens).toBe(0);
    const fitting = await assembleContextPack({ ...request, options: { tokenBudget: full.totalEstimatedTokens, strictBudget } });
    expect(fitting.answerPolicy).toContain(row);
    expect(fitting.overflowTokens).toBe(0);
    expect(fitting.totalEstimatedTokens).toBe(full.totalEstimatedTokens);

    // Legacy metadata cannot evade the finite row allowance by putting all bytes into one ID.
    const oversized = { ...record, metadata: { fact: { sourceRecordIds: ["x".repeat(3000)] } } };
    search.mockResolvedValue([{ ...hit, record: oversized }]);
    const bounded = await assembleContextPack({ ...request, options: { tokenBudget: Infinity, strictBudget } });
    expect(bounded.entries[0]!.record.id).toBe(record.id);
    expect(bounded.answerPolicy).not.toContain("x".repeat(3000));
    expect(bounded.answerPolicy).toContain("omitted basis stays unknown");
  });

  it("attaches policy after record selection without moving IDs/text/order or altering exact retrieval", async () => {
    const { memory, hits, search } = await fixture();
    const exact: AgentSpec = { ...spec, memory: { ...spec.memory!, retrieval: { answerFromRecalledEvidence: true, mode: "exact", strategy: "off" } } };
    const request = { memory, agent: exact, context, input: { input: "chicken", userId: "ari" } };
    const off = await assembleContextPack({ ...request, options: { tokenBudget: 1, answerContract: false } });
    const on = await assembleContextPack({ ...request, options: { tokenBudget: 1 } });
    expect(on.entries).toEqual(off.entries);
    expect(on.entries.map(({ record }) => record.id)).toEqual([hits[0]!.record.id]);
    expect(on.omitted).toBe(off.omitted);
    expect(on.totalEstimatedTokens).toBeGreaterThan(off.totalEstimatedTokens);
    expect(on.blocks).toEqual(off.blocks);
    expect(on.version.refs).toEqual(off.version.refs);
    expect(on.version.answerPolicy).toBe(on.answerPolicy);
    expect(on.version.id).not.toBe(off.version.id);
    expect(renderContextPack(on)).toContain(memoryAnswerContract());
    expect(renderContextPack(off)).not.toContain("Memory answer contract");
    expect(on.answerPolicy).not.toContain(hits[1]!.record.id);
    for (const [query] of search.mock.calls) {
      expect(query).toMatchObject({ ownerId: "ari", sessionId: "session", scopes: ["user"], retrieval: { answerFromRecalledEvidence: true, mode: "exact", strategy: "off" } });
    }
    const factual = await assembleContextPack({ ...request, options: { answerContract: "factual-recall" } });
    expect(renderContextPack(factual)).toContain(memoryAnswerContract("factual-recall"));
    expect(factual.entries).toEqual(hits.map(({ record }) => record).map((record) => expect.objectContaining({ record })));
  });

  it.each(["fitting", "already-overflowing"] as const)("accounts for the complete policy rendering on a %s evidence pack", async (state) => {
    const { memory, hits } = await fixture();
    const request = { memory, agent: spec, context, input: { input: "chicken", userId: "ari" } };
    // the budget is the evidence without the record dates, the lowest priority part, so neither pack below has room for them.
    const all = await assembleContextPack({ ...request, options: { tokenBudget: Number.POSITIVE_INFINITY, answerContract: false, recordTimes: false } });
    const tokenBudget = state === "fitting" ? Math.ceil(renderContextPack(all).length / 4) : 1;
    const off = await assembleContextPack({ ...request, options: { tokenBudget, answerContract: false } });
    const on = await assembleContextPack({ ...request, options: { tokenBudget } });
    expect(off.totalEstimatedTokens <= tokenBudget).toBe(state === "fitting");
    expect(off).toHaveProperty("overflowTokens", Math.max(0, off.totalEstimatedTokens - tokenBudget));
    expect(on.entries).toEqual(off.entries);
    expect(on.entries.map(({ record }) => record.id)).toEqual(
      hits.slice(0, state === "fitting" ? 2 : 1).map(({ record }) => record.id)
    );
    expect(on.omitted).toBe(off.omitted);
    expect(on.tokenBudget).toBe(off.tokenBudget);

    // The omitted-memories notice is outside the budget: the reported size leaves it out.
    const rendered = renderContextPack({ ...on, omitted: 0 });
    const totalEstimatedTokens = Math.ceil(rendered.length / 4);
    const overflowTokens = Math.max(0, totalEstimatedTokens - tokenBudget);
    expect(on.totalEstimatedTokens).toBe(totalEstimatedTokens);
    expect(on).toHaveProperty("overflowTokens", overflowTokens);
    expect(overflowTokens).toBeGreaterThan(Math.max(0, off.totalEstimatedTokens - tokenBudget));
    expect(summarizeContextPack(on)).toMatchObject({ totalEstimatedTokens, tokenBudget, overflowTokens });
    expect(on.version.totalEstimatedTokens).toBe(totalEstimatedTokens);
    expect(on.version.refs.filter((ref) => ref.kind === "record")).toEqual(off.version.refs.filter((ref) => ref.kind === "record"));
    expect(on.version.refs).toEqual(off.version.refs);
    expect(on.blocks).toEqual(off.blocks);
    expect(on.answerPolicy).toContain(memoryAnswerContract());
    expect(on.version.answerPolicy).toBe(on.answerPolicy);
    expect(rendered).toContain(`Memory context:\n${on.answerPolicy}\n`);
    // One separator plus the policy bytes; cumulative rounding, not a rounded per-block estimate.
    const offRendered = renderContextPack({ ...off, omitted: 0 });
    expect(rendered.length).toBe(offRendered.length + on.answerPolicy!.length + 1);
    expect(totalEstimatedTokens).toBe(Math.ceil((offRendered.length + on.answerPolicy!.length + 1) / 4));
    expect(createContextPackVersion({ ...on, answerPolicy: `${on.answerPolicy}!` }).id).not.toBe(on.version.id);
  });

  it("counts policy-only rendering and reports its overflow without manufacturing evidence", async () => {
    const { memory, search } = await fixture();
    search.mockResolvedValue([]);
    const request = { memory, agent: spec, context, input: { input: "unknown", userId: "ari" } };
    const off = await assembleContextPack({ ...request, options: { tokenBudget: 0, answerContract: false } });
    const automatic = await assembleContextPack({ ...request, options: { tokenBudget: 0 } });
    expect(automatic).toMatchObject({ entries: [], blocks: [], totalEstimatedTokens: 0 });
    expect(automatic.answerPolicy).toBeUndefined();
    expect(renderContextPack(automatic)).toBe("");
    const on = await assembleContextPack({ ...request, options: { tokenBudget: 0, answerContract: "question-sensitive" } });
    expect(renderContextPack(off)).toBe("");
    expect(on.entries).toEqual(off.entries);
    expect(on.omitted).toBe(0);
    expect(on.tokenBudget).toBe(0);
    const totalEstimatedTokens = Math.ceil(renderContextPack(on).length / 4);
    expect(on.blocks).toEqual([]);
    expect(on.answerPolicy).toContain(memoryAnswerContract());
    expect(totalEstimatedTokens).toBe(Math.ceil(("Memory context:\n".length + on.answerPolicy!.length) / 4));
    expect(on.totalEstimatedTokens).toBe(totalEstimatedTokens);
    expect(on).toHaveProperty("overflowTokens", totalEstimatedTokens);
    expect(summarizeContextPack(on)).toMatchObject({ totalEstimatedTokens, overflowTokens: totalEstimatedTokens });
    expect(on.version.refs).toEqual([]);
    expect(on.version.answerPolicy).toBe(on.answerPolicy);
  });

  it("reports zero overflow for an unbounded policy-bearing pack", async () => {
    const { memory, hits } = await fixture();
    const on = await assembleContextPack({ memory, agent: spec, context, input: { input: "chicken", userId: "ari" }, options: { tokenBudget: Number.POSITIVE_INFINITY } });
    expect(on.entries.map(({ record }) => record.id)).toEqual(hits.map(({ record }) => record.id));
    expect(on.totalEstimatedTokens).toBe(Math.ceil(renderContextPack(on).length / 4));
    expect(on.tokenBudget).toBe(Number.POSITIVE_INFINITY);
    expect(on).toHaveProperty("overflowTokens", 0);
    expect(summarizeContextPack(on)).toMatchObject({ totalEstimatedTokens: on.totalEstimatedTokens, tokenBudget: "unbounded", overflowTokens: 0 });
  });

  it.each([
    { strictBudget: false, answerContract: false as const },
    { strictBudget: true, answerContract: false as const },
    { strictBudget: false, answerContract: "question-sensitive" as const },
    { strictBudget: true, answerContract: "question-sensitive" as const }
  ])("forwards strict=$strictBudget with contract=$answerContract through real assembly", async ({ strictBudget, answerContract }) => {
    for (const withSharedBlock of [false, true]) {
      const { memory, hits, search } = await fixture();
      const group = { anchorId: hits[0]!.record.id, recordIds: hits.map(({ record }) => record.id) };
      const rows = hits.map((hit) => ({ ...hit, dialogueGroup: group }));
      search.mockResolvedValue(rows);
      const shared = withSharedBlock ? await memory.createBlock({
        label: "Required context", content: "Keep the remembered source distinct from an inference.",
        scope: "user", ownerId: "ari", agentIds: [spec.id], readOnly: true
      }) : undefined;
      const selectedAgent: AgentSpec = { ...spec, memory: { ...spec.memory!,
        ...(shared === undefined ? {} : { sharedBlockIds: [shared.id] })
      } };
      const request = { memory, agent: selectedAgent, context, input: { input: "chicken", userId: "ari" } };
      const options = { tokenBudget: 1, maxEntries: 2, strictBudget, answerContract };
      const pack = await assembleContextPack({ ...request, options });
      const expectedIds = strictBudget ? [] : group.recordIds;
      expect(pack.entries.map(({ record }) => record.id)).toEqual(expectedIds);
      expect(pack.entries.length).toBeLessThanOrEqual(2);
      expect(pack.omitted).toBe(strictBudget ? 2 : 0);
      expect(pack.blocks.map(({ block }) => block.id)).toEqual(shared === undefined ? [] : [shared.id]);
      expect(pack.version.refs.filter((ref) => ref.kind === "block").map((ref) => ref.id)).toEqual(shared === undefined ? [] : [shared.id]);
      if (answerContract === false) expect(pack.answerPolicy).toBeUndefined();
      else expect(pack.answerPolicy).toContain(memoryAnswerContract());
      const total = Math.ceil(renderContextPack({ ...pack, omitted: 0 }).length / 4);
      expect(pack.totalEstimatedTokens).toBe(total);
      expect(pack.overflowTokens).toBe(Math.max(0, total - 1));
      expect(pack.version).toEqual(createContextPackVersion(pack));
      expect(summarizeContextPack(pack)).toMatchObject({ totalEstimatedTokens: total, overflowTokens: Math.max(0, total - 1) });
      if (withSharedBlock || answerContract !== false) expect(pack.overflowTokens).toBeGreaterThan(0);
      else if (strictBudget) expect(pack.overflowTokens).toBe(0);

      // A two-record group never receives the first-group fallback when only one slot is available.
      const oneSlot = await assembleContextPack({ ...request, options: { ...options, maxEntries: 1 } });
      expect(oneSlot.entries).toEqual([]);
      expect(oneSlot.omitted).toBe(2);
      expect(oneSlot.totalEstimatedTokens).toBe(Math.ceil(renderContextPack({ ...oneSlot, omitted: 0 }).length / 4));
      expect(oneSlot.overflowTokens).toBe(Math.max(0, oneSlot.totalEstimatedTokens - 1));
      expect(oneSlot.version).toEqual(createContextPackVersion(oneSlot));

      // With no evidence, mandatory blocks still count and never masquerade as recalled records.
      search.mockResolvedValue([]);
      const empty = await assembleContextPack({ ...request, options });
      expect(empty.entries).toEqual([]);
      expect(empty.omitted).toBe(0);
      expect(empty.blocks.map(({ block }) => block.id)).toEqual(pack.blocks.map(({ block }) => block.id));
      expect(empty.totalEstimatedTokens).toBe(Math.ceil(renderContextPack(empty).length / 4));
      expect(empty.overflowTokens).toBe(Math.max(0, empty.totalEstimatedTokens - 1));
      expect(empty.version).toEqual(createContextPackVersion(empty));
    }
  });

  it("forwards strict record packing on repaired context without hiding mandatory policy overflow", async () => {
    const { memory, hits } = await fixture();
    const request = { memory, agent: spec, context, input: { input: "chicken", userId: "ari" } };
    const preferredPack = await assembleContextPack({ ...request, options: { tokenBudget: 1, answerContract: false } });
    const preferred = createContextVersionRecord({ pack: preferredPack, agent: spec, context });
    const repairPolicy: ContextRepairPolicyResolution = { preferred, policy: {
      id: "repair-record", policyId: "repair-policy", version: 1, status: "promoted", fingerprint: "fixture",
      applicationId: "application", rehearsalId: "rehearsal", planId: "plan", comparisonId: "comparison",
      before: "before", after: preferred.id, candidateContextRecordId: preferred.id, rollbackContextRecordId: "before",
      decision: "promote_candidate", applied: true, applyReady: true, dryRun: false,
      evidenceRefs: [], policyPatch: {}, tags: [], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
    } };
    for (const strictBudget of [false, true]) {
      for (const answerContract of [false, "question-sensitive"] as const) {
        const { pack, repairPolicy: citation } = await assembleRepairedContextPack({ ...request, repairPolicy, options: { strictBudget, answerContract } });
        expect(pack.entries.map(({ record }) => record.id)).toEqual(strictBudget ? [] : [hits[0]!.record.id]);
        expect(pack.omitted).toBe(strictBudget ? 1 : 0);
        expect(citation?.missingRefs).toBe(0);
        expect(pack.tokenBudget).toBe(1);
        expect(pack.totalEstimatedTokens).toBe(Math.ceil(renderContextPack({ ...pack, omitted: 0 }).length / 4));
        expect(pack.overflowTokens).toBe(Math.max(0, pack.totalEstimatedTokens - 1));
        expect(pack.version).toEqual(createContextPackVersion(pack));
        expect(pack.blocks).toEqual([]);
        expect(pack.version.refs.every((ref) => ref.kind === "record")).toBe(true);
        if (answerContract === false) expect(pack.answerPolicy).toBeUndefined();
        else expect(pack.version.answerPolicy).toBe(pack.answerPolicy);
        if (answerContract !== false) expect(pack.overflowTokens).toBeGreaterThan(0);
      }
    }
  });

  it("does not make unknown personal facts known just because an unrelated hit exists", async () => {
    const { memory } = await fixture();
    const provider = capture("exact birthdate");
    await runAgent(agent({ ...spec, memory: { enabled: false, scopes: [] }, tools: memoryTools({ store: memory, answerFromRecalledEvidence: true }) }), "What is my exact birthdate?", {
      providers: [provider], memory, run: { userId: "ari", sessionId: "birthdate" }
    });
    const returned = JSON.parse(provider.results[0]!) as { note: string; facts: string[] };
    expect(returned.facts).toHaveLength(2);
    expect(returned.note).toContain("unrelated hits do not justify an answer");
    expect(returned.note).toContain("Unsupported birthdates, ages, biography, locations and preferences remain unknown");
    expect(returned.note).not.toContain("never say you have no information");
  });

  it("labels an empty search as no relevant recall, not as nothing stored", async () => {
    const { memory, search } = await fixture();
    search.mockResolvedValue([]);
    const provider = capture("favourite colour");
    await runAgent(agent({ ...spec, tools: memoryTools({ store: memory, answerFromRecalledEvidence: true }) }), "What is my favourite colour?", {
      providers: [provider], memory, run: { userId: "ari", sessionId: "empty" }
    });
    const returned = JSON.parse(provider.results[0]!) as { note: string; facts: string[]; records: unknown[] };
    expect(returned.note).toContain("No relevant memories were recalled by this search; this does not mean nothing is stored.");
    expect(returned.note).not.toContain("Nothing is stored about this yet.");
    expect(returned.facts).toEqual([]);
    expect(returned.records).toEqual([]);
    expect(await memory.list()).toHaveLength(2);
    const initial = provider.requests[0]!.messages.map((m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n");
    // Successful empty automatic recall stays empty: injecting policy here bloats a coding turn
    // before any search tool runs. The later tool result still carries its truthful no-recall note.
    expect(initial).not.toContain("No relevant memories were recalled by this search");
    expect(initial).not.toContain("Memory answer contract");
    expect(initial).not.toContain("Source basis for selected records");
  });

  it("allows explicit factual tools and does not inject policy when agent memory is disabled", async () => {
    const { memory } = await fixture();
    const provider = capture("chicken");
    await runAgent(agent({ ...spec, memory: { enabled: false, scopes: [] }, tools: memoryTools({ store: memory, answerFromRecalledEvidence: true, answerContract: "factual-recall" }) }), "What do you recall?", {
      providers: [provider], memory, run: { userId: "ari", sessionId: "factual" }
    });
    expect((JSON.parse(provider.results[0]!) as { note: string }).note).toContain(memoryAnswerContract("factual-recall"));
    const disabled = await assembleContextPack({ memory, agent: { ...spec, memory: { enabled: false, scopes: [] } }, context, input: { input: "hello", userId: "ari" } });
    expect(renderContextPack(disabled)).toBe("");
  });
});
