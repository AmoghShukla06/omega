import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, createContextPackVersion, renderContextPack, type ContextPack } from "@omega/memory/stores";
import { memoryAnswerBasis } from "@omega/memory/machinery";
import { assembleContextPack, assembleRepairedContextPack, createContextVersionRecord, type ContextAssemblyOptions, type ContextRepairPolicyResolution } from "./contexts.js";
import type { AgentSpec, RuntimeContext } from "./types.js";

const agent: AgentSpec = { id: "a", name: "Museum", instructions: "Answer the question.", model: "capture",
  memory: { enabled: true, scopes: ["workspace"], retrieval: { answerFromRecalledEvidence: true }, topK: 2, contextBudget: 1000, writeUserMessages: false, writeAssistantMessages: false } };
const context: RuntimeContext = { runId: "run", traceId: "trace", agent, sessionId: "session", workspaceId: "w" };
const line = "Current date (UTC): 2024-03-01.";

async function fixture() {
  const memory = new InMemoryMemoryStore();
  const first = await memory.put({ scope: "workspace", workspaceId: "w", agentId: "a", content: "Ada visited the museum.", tags: [], importance: 0.5,
    metadata: { source: { timestamp: "2023-10-04", speaker: "Ada" }, fact: { eventTime: { value: "2023-10-03", granularity: "day" } } } });
  const second = await memory.put({ scope: "workspace", workspaceId: "w", agentId: "a", content: "Bora took the museum course.", tags: [], importance: 0.5,
    metadata: { source: { timestamp: "2023-10-05", speaker: "Bora" } } });
  const hits = [first, second].map((record) => ({ record, score: 1 }));
  const search = vi.spyOn(memory, "search").mockResolvedValue(hits);
  const request = { memory, agent, context, input: { input: "Which museum did Ada visit?", workspaceId: "w" } };
  return { memory, hits, search, request };
}
function accounting(pack: ContextPack) {
  // The omitted-memories notice is outside the budget: the reported size leaves it out.
  expect(pack.totalEstimatedTokens).toBe(Math.ceil(renderContextPack({ ...pack, omitted: 0 }).length / 4));
  expect(pack.overflowTokens).toBe(Number.isFinite(pack.tokenBudget) ? Math.max(0, pack.totalEstimatedTokens - pack.tokenBudget) : 0);
  expect(pack.version).toEqual(createContextPackVersion(pack));
  expect(pack.version.answerPolicy).toBe(pack.answerPolicy);
}
function membership(a: ContextPack, b: ContextPack) {
  expect(a.entries).toEqual(b.entries);
  expect(a.blocks).toEqual(b.blocks);
  expect(a.version.refs).toEqual(b.version.refs);
  expect(a.omitted).toBe(b.omitted);
}

describe("bounded current-date answer header", () => {
  it("renders once after the heading without changing evidence or search inputs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2024-03-01T12:00:00Z"));
    try {
      const { request, hits, search } = await fixture();
      const off = await assembleContextPack({ ...request, options: { tokenBudget: Infinity, currentDate: false } });
      const on = await assembleContextPack({ ...request, options: { tokenBudget: Infinity } });
      expect(renderContextPack(on)).toContain(`Memory context:\n${line}\n`);
      expect(renderContextPack(on).split("Current date (UTC):")).toHaveLength(2);
      expect(renderContextPack(on).length - renderContextPack(off).length).toBe(32);
      expect(on.answerPolicy).toBe(`${line}\n${off.answerPolicy}`);
      expect(on.entries.map((e) => e.record)).toEqual(hits.map((h) => h.record));
      membership(on, off);
      expect(search.mock.calls[0]).toEqual(search.mock.calls[1]);
      expect(on.generatedAt).toBe(off.generatedAt);
      accounting(on);
      const historical = await assembleContextPack({ ...request, options: { tokenBudget: Infinity, currentDate: "2023-10-04" } });
      expect(historical.answerPolicy).toBe(`Current date (UTC): 2023-10-04.\n${off.answerPolicy}`);
      expect(historical.generatedAt).toBe(on.generatedAt);
      expect(historical.version.id).not.toBe(on.version.id);
      membership(historical, off);
      expect(search.mock.calls[2]![0]).toEqual({ ...search.mock.calls[0]![0], now: "2023-10-04" });
      expect(search.mock.calls[2]![0]).not.toHaveProperty("asOf");
      accounting(historical);
    } finally { vi.useRealTimers(); }
  });

  it("omits invalid explicit dates instead of falling back and ignores non-data overrides", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2024-03-01T12:00:00Z"));
    try {
      const { request } = await fixture();
      const off = await assembleContextPack({ ...request, options: { tokenBudget: Infinity, currentDate: false } });
      for (const currentDate of ["2023-02-29", "2024-04-31", "2024-3-1", "2024-03-01T00:00:00Z", "", "0999-01-01", "2024-03-01\n"]) {
        const actual = await assembleContextPack({ ...request, options: { tokenBudget: Infinity, currentDate } });
        expect(actual.answerPolicy).toBe(off.answerPolicy);
        membership(actual, off);
      }
      const getter = vi.fn(() => { throw new Error("date accessor"); });
      const inherited = Object.assign(Object.create({ currentDate: "2023-10-04" }), { tokenBudget: Infinity }) as ContextAssemblyOptions;
      const accessor = Object.defineProperty({ tokenBudget: Infinity }, "currentDate", { get: getter });
      const absent = await assembleContextPack({ ...request, options: { tokenBudget: Infinity } });
      expect((await assembleContextPack({ ...request, options: inherited })).answerPolicy).toBe(absent.answerPolicy);
      expect((await assembleContextPack({ ...request, options: accessor })).answerPolicy).not.toContain("2023-10-04.\n");
      expect(getter).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it.each([false, true])("fits the complete date before optional basis, strict=%s", async (strictBudget) => {
    const { request } = await fixture();
    // measured without the record dates, the pack's lowest priority part, which the budgets below leave no room for.
    const off = await assembleContextPack({ ...request, options: { tokenBudget: Infinity, strictBudget, currentDate: false, recordTimes: false } });
    let mandatory = off.answerPolicy!;
    for (const { citation, record } of off.entries) mandatory = mandatory.replace(`\n${JSON.stringify({ citation, ...memoryAnswerBasis(record) })}`, "");
    const mandatoryChars = renderContextPack({ ...off, answerPolicy: mandatory }).length;
    const fittingBudget = Math.ceil((mandatoryChars + 32) / 4);
    const fitting = await assembleContextPack({ ...request, options: { tokenBudget: fittingBudget, strictBudget, currentDate: "2024-03-01" } });
    expect(fitting.answerPolicy).toBe(`${line}\n${mandatory}`);
    membership(fitting, off);
    expect(fitting.overflowTokens).toBe(0);
    accounting(fitting);
    const below = await assembleContextPack({ ...request, options: { tokenBudget: fittingBudget - 1, strictBudget, currentDate: "2024-03-01" } });
    expect(below.answerPolicy).toBe(mandatory);
    expect(below.answerPolicy).not.toContain("Current date");
    membership(below, off);
    expect(below.overflowTokens).toBe(0);
    accounting(below);
  });

  it.each([false, true])("never increases mandatory group/block overflow, strict=%s", async (strictBudget) => {
    const { request, memory, hits, search } = await fixture();
    const group = { anchorId: hits[0]!.record.id, recordIds: hits.map((h) => h.record.id) };
    search.mockResolvedValue(hits.map((hit) => ({ ...hit, dialogueGroup: group })));
    const block = await memory.createBlock({ label: "Museum", content: "Keep source dates separate from event dates.", scope: "workspace", workspaceId: "w", agentIds: [agent.id], readOnly: true });
    for (const sharedBlockIds of [[], [block.id]]) {
      // W-ON-1: budget-first recall is on by default and drops all entries at tokenBudget 1; pin it off to keep the non-strict "keeps 2 entries" overflow check
      const selectedAgent: AgentSpec = { ...agent, memory: { ...agent.memory!, sharedBlockIds, retrieval: { answerFromRecalledEvidence: true, budgetFirstRecall: false } } };
      const opts = { tokenBudget: 1, strictBudget, answerContract: "question-sensitive" as const };
      const off = await assembleContextPack({ ...request, agent: selectedAgent, options: { ...opts, currentDate: false } });
      const on = await assembleContextPack({ ...request, agent: selectedAgent, options: { ...opts, currentDate: "2024-03-01" } });
      expect(on.answerPolicy).toBe(off.answerPolicy);
      expect(on.answerPolicy).not.toContain("Current date");
      expect(on.overflowTokens).toBe(off.overflowTokens);
      expect(on.entries.length).toBe(strictBudget ? 0 : 2);
      membership(on, off);
      accounting(on);
    }
  });

  it("keeps disabled/empty automatic recall lean and budgets explicit empty policy", async () => {
    const { request, search } = await fixture();
    const disabled = await assembleContextPack({ ...request, agent: { ...agent, memory: { enabled: false, scopes: [] } }, options: { currentDate: "2024-03-01" } });
    expect(renderContextPack(disabled)).toBe("");
    expect(disabled.version.refs).toEqual([]);
    search.mockResolvedValue([]);
    const automatic = await assembleContextPack({ ...request, options: { tokenBudget: Infinity, currentDate: "2024-03-01" } });
    expect(automatic.answerPolicy).toContain("reply exactly: not in memory");
    expect(automatic.answerPolicy).not.toContain(line);
    expect(automatic.version.refs).toEqual([]);
    accounting(automatic);
    for (const options of [{ tokenBudget: Infinity, reasonOverMemories: false }, { tokenBudget: 0 }, { answerContract: false as const }]) {
      const empty = await assembleContextPack({ ...request, options: { ...options, currentDate: "2024-03-01" } });
      expect(renderContextPack(empty)).toBe("");
      expect(empty.version.refs).toEqual([]);
    }
    const explicit = await assembleContextPack({ ...request, options: { tokenBudget: Infinity, answerContract: "question-sensitive", currentDate: "2024-03-01" } });
    expect(explicit.answerPolicy?.startsWith(`${line}\n`)).toBe(true);
    expect(explicit.version.refs).toEqual([]);
    accounting(explicit);
    const zero = await assembleContextPack({ ...request, options: { tokenBudget: 0, answerContract: "question-sensitive", currentDate: "2024-03-01" } });
    const off = await assembleContextPack({ ...request, options: { tokenBudget: 0, answerContract: "question-sensitive", currentDate: false } });
    expect(zero.answerPolicy).toBe(off.answerPolicy);
    expect(zero.overflowTokens).toBe(off.overflowTokens);
    accounting(zero);
  });

  it("uses the same single date helper on repaired recall and preserves its budget and refs", async () => {
    const { request } = await fixture();
    for (const tokenBudget of [Infinity, 1]) {
      const preferredPack = await assembleContextPack({ ...request, options: { tokenBudget, answerContract: false } });
      const preferred = createContextVersionRecord({ pack: preferredPack, agent, context });
      const repairPolicy: ContextRepairPolicyResolution = { preferred, policy: {
        id: "repair-record", policyId: "repair-policy", version: 1, status: "promoted", fingerprint: "fixture",
        applicationId: "application", rehearsalId: "rehearsal", planId: "plan", comparisonId: "comparison",
        before: "before", after: preferred.id, candidateContextRecordId: preferred.id, rollbackContextRecordId: "before",
        decision: "promote_candidate", applied: true, applyReady: true, dryRun: false, evidenceRefs: [], policyPatch: {}, tags: [],
        createdAt: "2024-03-01T00:00:00.000Z", updatedAt: "2024-03-01T00:00:00.000Z"
      } };
      const off = (await assembleRepairedContextPack({ ...request, repairPolicy, options: { currentDate: false } })).pack;
      const on = (await assembleRepairedContextPack({ ...request, repairPolicy, options: { currentDate: "2023-10-04" } })).pack;
      membership(on, off);
      expect(on.tokenBudget).toBe(tokenBudget);
      if (tokenBudget === Infinity) expect(on.answerPolicy).toBe(`Current date (UTC): 2023-10-04.\n${off.answerPolicy}`);
      else {
        expect(on.answerPolicy).toBe(off.answerPolicy);
        expect(on.overflowTokens).toBe(off.overflowTokens);
      }
      accounting(on);
    }
  });
});
