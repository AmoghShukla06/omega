// where the fact-resolve extractor model comes from when `factResolve` is on. The explicit
// `factResolveExtractor` override wins; without it the host's configured memory model is used, then
// the agent's own model; with neither, fact resolution is skipped and the pack says so with a
// value-free marker. No vendor model is named anywhere on this path.
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, renderContextPack } from "@omega/memory/stores";
import { assembleContextPack, type ContextAssemblyOptions, type ContextAssemblyRequest } from "./contexts.js";
import { functionModel } from "./testing/scripted-model.js";
import type { AgentSpec, ModelRequest, RuntimeContext } from "./types.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const QUESTION = "Where is the headquarters of Vaelor Observatory?";

async function seed() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-30T12:00:00.000Z"));
  const memory = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true });
  const r1 = await memory.put({ scope: "user", ownerId: "u1", content: "The headquarters of Vaelor Observatory is in Oren.", tags: [], importance: 0.5 });
  const r2 = await memory.put({ scope: "user", ownerId: "u1", content: "The headquarters of Vaelor Observatory moved to Port Lumen.", tags: [], importance: 0.5 });
  return { memory, r1, r2 };
}

function agent(): AgentSpec {
  return {
    id: "fact-resolve-model-agent",
    name: "Fact resolve model agent",
    instructions: "Answer from memory.",
    model: "agent-model",
    memory: { enabled: true, scopes: ["user"], topK: 4, retrieval: { mode: "hybrid", ingestSeqTieBreak: true } }
  };
}

function claimsModel(id: string, seen: ModelRequest[], ids: { r1: string; r2: string }) {
  return functionModel({
    id,
    respond: (request) => {
      seen.push(request);
      return JSON.stringify({ claims: [
        { recordId: ids.r1, subject: "Vaelor Observatory", attribute: "headquarters", value: "Oren" },
        { recordId: ids.r2, subject: "Vaelor Observatory", attribute: "headquarters", value: "Port Lumen" }
      ] });
    }
  });
}

async function assemble(memory: InMemoryMemoryStore, extra: Partial<ContextAssemblyRequest>, options: ContextAssemblyOptions = { factResolve: true }) {
  const spec = agent();
  const context: RuntimeContext = { runId: "r1", traceId: "t1", sessionId: "s1", userId: "u1", agent: spec };
  return assembleContextPack({ memory, agent: spec, context, input: { input: QUESTION, userId: "u1" }, options, ...extra } as ContextAssemblyRequest);
}

describe("fact-resolve extractor model resolution", () => {
  it("uses the configured memory model when factResolve is on and no factResolveExtractor is given", async () => {
    const { memory, r1, r2 } = await seed();
    const seen: ModelRequest[] = [];
    const agentSeen: ModelRequest[] = [];
    const pack = await assemble(memory, { memoryModel: claimsModel("memory-model", seen, { r1: r1.id, r2: r2.id }), agentModel: claimsModel("agent-model", agentSeen, { r1: r1.id, r2: r2.id }) });
    expect(seen).toHaveLength(1);
    expect(agentSeen).toHaveLength(0);
    expect(seen[0]!.temperature).toBe(0);
    expect(pack.resolvedFacts).toContain(`current: Port Lumen (newest; [mem:${r2.id}], seq=2)`);
    expect(pack.resolvedFactsSkipped).toBeUndefined();
    expect(renderContextPack(pack).indexOf("Resolved facts")).toBeLessThan(renderContextPack(pack).indexOf("Relevant memory"));
  });

  it("falls back to the agent's own model when no memory model is configured", async () => {
    const { memory, r1, r2 } = await seed();
    const agentSeen: ModelRequest[] = [];
    const pack = await assemble(memory, { agentModel: claimsModel("agent-model", agentSeen, { r1: r1.id, r2: r2.id }) });
    expect(agentSeen).toHaveLength(1);
    expect(pack.resolvedFacts).toContain(`current: Port Lumen (newest; [mem:${r2.id}], seq=2)`);
  });

  it("skips fact resolution and marks the pack when no model can be resolved, and calls no model", async () => {
    const { memory } = await seed();
    const pack = await assemble(memory, {});
    expect(pack.resolvedFacts).toBeUndefined();
    expect(pack.resolvedFactsSkipped).toBe("no-model");
    expect(pack.entries.length).toBeGreaterThan(0);
    // The skip marker is value-free: it names no model, record or text.
    expect(JSON.stringify(pack.resolvedFactsSkipped)).toBe("\"no-model\"");
    // Off (no factResolve) carries no marker at all.
    const off = await assemble(memory, {}, {});
    expect("resolvedFactsSkipped" in off).toBe(false);
  });

  it("the explicit factResolveExtractor override wins over the memory and agent models", async () => {
    const { memory, r1, r2 } = await seed();
    const seen: ModelRequest[] = [];
    const agentSeen: ModelRequest[] = [];
    const extractor = vi.fn(() => ({ claims: [
      { recordId: r1.id, subject: "Vaelor Observatory", attribute: "headquarters", value: "Oren" },
      { recordId: r2.id, subject: "Vaelor Observatory", attribute: "headquarters", value: "Port Lumen" }
    ] }));
    const pack = await assemble(memory,
      { memoryModel: claimsModel("memory-model", seen, { r1: r1.id, r2: r2.id }), agentModel: claimsModel("agent-model", agentSeen, { r1: r1.id, r2: r2.id }) },
      { factResolve: true, factResolveExtractor: extractor });
    expect(extractor).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(0);
    expect(agentSeen).toHaveLength(0);
    expect(pack.resolvedFacts).toContain("current: Port Lumen");
  });

  it("reads memoryModel and agentModel as own data only, honours factResolve from the agent's retrieval policy, and keeps every fact-resolve key out of store queries", async () => {
    const { memory, r1, r2 } = await seed();
    const getter = vi.fn(() => { throw new Error("memoryModel getter ran"); });
    const agentSeen: ModelRequest[] = [];
    const queries: unknown[] = [];
    const search = memory.search.bind(memory);
    vi.spyOn(memory, "search").mockImplementation(async (query, options) => { queries.push(query); return search(query, options); });
    const spec = agent();
    const onPolicy: AgentSpec = { ...spec, memory: { ...spec.memory!, retrieval: { ...spec.memory!.retrieval, factResolve: true } } };
    const context: RuntimeContext = { runId: "r1", traceId: "t1", sessionId: "s1", userId: "u1", agent: onPolicy };
    // An accessor memoryModel is not a configured model: it is not evaluated, and the agent's own model is used.
    const request = Object.defineProperty({ memory, agent: onPolicy, context, input: { input: QUESTION, userId: "u1" }, agentModel: claimsModel("agent-model", agentSeen, { r1: r1.id, r2: r2.id }) }, "memoryModel", { enumerable: true, get: getter });
    const pack = await assembleContextPack(request as ContextAssemblyRequest);
    expect(getter).not.toHaveBeenCalled();
    expect(agentSeen).toHaveLength(1);
    expect(pack.resolvedFacts).toContain("current: Port Lumen");
    const skipped = await assembleContextPack({ memory, agent: onPolicy, context, input: { input: QUESTION, userId: "u1" } });
    expect(skipped.resolvedFactsSkipped).toBe("no-model");
    expect(queries.length).toBeGreaterThan(0);
    for (const query of queries) {
      const text = JSON.stringify(query);
      for (const key of ["factResolve", "factResolveExtractor", "factResolveCandidateLimit", "memoryModel", "agentModel"]) expect(text).not.toContain(`"${key}"`);
    }
  });
});
