import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, renderContextPack } from "@omega/memory/stores";
import {
  assembleContextPack,
  assembleRepairedContextPack,
  createContextVersionRecord,
  type ContextAssemblyOptions,
  type ContextRepairPolicyResolution
} from "./contexts.js";
import { factResolveExtractorFromProvider } from "./memory-extraction-provider.js";
import { functionModel } from "./testing/scripted-model.js";
import type { AgentSpec, MemoryQuery, ModelRequest, RuntimeContext } from "./types.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function seedStore() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-30T12:00:00.000Z"));
  const memory = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true });
  const r1 = await memory.put({ scope: "user", ownerId: "u1", content: "The headquarters of Vaelor Observatory is located in Oren.", tags: [], importance: 0.5 });
  const r2 = await memory.put({ scope: "user", ownerId: "u1", content: "Vaelor Observatory maintains its headquarters in Brava.", tags: [], importance: 0.5 });
  const r3 = await memory.put({ scope: "user", ownerId: "u1", content: "Official filings list Port Lumen as the headquarters of Vaelor Observatory.", tags: [], importance: 0.5 });
  return { memory, r1, r2, r3 };
}

function makeAgent(retrieval?: AgentSpec["memory"] extends { retrieval?: infer R } ? R : never): AgentSpec {
  return {
    id: "fact-resolve-agent",
    name: "Fact resolve agent",
    instructions: "Answer from memory.",
    model: "unused",
    memory: {
      enabled: true,
      scopes: ["user"],
      topK: 10,
      ...(retrieval === undefined ? {} : { retrieval })
    }
  };
}

describe("assembleContextPack opt-in factResolve", () => {
  it("resolves current vs history queries via factResolveExtractorFromProvider (T=0) and aligns contract/header", async () => {
    const { memory, r1, r2, r3 } = await seedStore();
    const seenRequests: ModelRequest[] = [];
    const provider = functionModel({
      id: "extractor-t0",
      respond: (req) => {
        seenRequests.push(req);
        return JSON.stringify({
          claims: [
            { recordId: r1.id, subject: "Vaelor Observatory", attribute: "headquarters", value: "Oren", cardinality: "single" },
            { recordId: r2.id, subject: "Vaelor Observatory", attribute: "headquarters", value: "Brava", cardinality: "single" },
            { recordId: r3.id, subject: "Vaelor Observatory", attribute: "headquarters", value: "Port Lumen", cardinality: "single" }
          ]
        });
      }
    });
    const extractor = factResolveExtractorFromProvider(provider);
    const agent = makeAgent({ mode: "hybrid", termSpecificity: true, ingestSeqTieBreak: true, answerFromRecalledEvidence: true });
    const context: RuntimeContext = { runId: "r1", traceId: "t1", sessionId: "s1", userId: "u1", agent };

    // Current-state query -> resolves newest by ingestSeq.
    const currentPack = await assembleContextPack({
      memory,
      agent,
      context,
      input: { input: "What is the headquarters of Vaelor Observatory?", userId: "u1" },
      options: { factResolve: true, factResolveExtractor: extractor, tokenBudget: Number.POSITIVE_INFINITY }
    });
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]!.temperature).toBe(0);
    expect(seenRequests[0]!.maxOutputTokens).toBe(512);
    expect(currentPack.resolvedFacts).toContain(`current: Port Lumen (newest; [mem:${r3.id}], seq=3)`);
    expect(currentPack.resolvedFacts).toContain(`superseded: Brava ([mem:${r2.id}], seq=2), Oren ([mem:${r1.id}], seq=1)`);

    const renderedCurrent = renderContextPack(currentPack);
    expect(renderedCurrent).toContain("For same-key, same-source updates, the newest record is current unless the question asks for history or past values");
    expect(renderedCurrent).toContain("same-source updates: newest is current; across sources a conflict is flagged; a multi-valued fact keeps every listed value"); // Research ruling: on the C+ path the header reads "same-source updates: newest is current; across sources a conflict is flagged"; ruling: "a multi-valued fact keeps every listed value".
    expect(renderedCurrent.indexOf("Resolved facts")).toBeLessThan(renderedCurrent.indexOf("Relevant memory"));

    // Historical query -> retains all older values oldest-to-newest.
    const historyPack = await assembleContextPack({
      memory,
      agent,
      context,
      input: { input: "What was the original headquarters of Vaelor Observatory?", userId: "u1" },
      options: { factResolve: true, factResolveExtractor: extractor, tokenBudget: Number.POSITIVE_INFINITY }
    });
    expect(historyPack.resolvedFacts).toContain("Resolved fact history");
    expect(historyPack.resolvedFacts).toContain(`Oren ([mem:${r1.id}], seq=1) [earliest] -> Brava ([mem:${r2.id}], seq=2) -> Port Lumen ([mem:${r3.id}], seq=3) [latest]`);
  });

  it("works on legacy packs (answerFromRecalledEvidence: false) and on assembleRepairedContextPack", async () => {
    const { memory, r1, r3 } = await seedStore();
    const extractor = () => ({
      claims: [
        { recordId: r1.id, subject: "Vaelor Observatory", attribute: "headquarters", value: "Oren" },
        { recordId: r3.id, subject: "Vaelor Observatory", attribute: "headquarters", value: "Port Lumen" }
      ]
    });
    const agent = makeAgent({ mode: "keyword" });
    const context: RuntimeContext = { runId: "r2", traceId: "t2", sessionId: "s2", userId: "u1", agent };

    const legacyPack = await assembleContextPack({
      memory,
      agent,
      context,
      input: { input: "What is the headquarters of Vaelor Observatory?", userId: "u1" },
      options: { answerFromRecalledEvidence: false, factResolve: true, factResolveExtractor: extractor }
    });
    expect(legacyPack.resolvedFacts).toContain("Port Lumen");
    expect(renderContextPack(legacyPack)).toContain("Resolved facts");

    const preferred = createContextVersionRecord({ pack: legacyPack, agent, context });
    const repairPolicy: ContextRepairPolicyResolution = {
      preferred,
      policy: {
        id: "rp_1",
        policyId: "pol_1",
        version: 1,
        status: "promoted",
        scope: { agentId: agent.id },
        preferredContextRecordId: preferred.id,
        createdAt: "2026-11-30T12:00:00.000Z",
        updatedAt: "2026-11-30T12:00:00.000Z"
      } as unknown as ContextRepairPolicyResolution["policy"]
    };
    const repaired = await assembleRepairedContextPack({
      memory,
      agent,
      context,
      input: { input: "What is the headquarters of Vaelor Observatory?", userId: "u1" },
      repairPolicy,
      options: { answerFromRecalledEvidence: true, factResolve: true, factResolveExtractor: extractor }
    });
    expect(repaired.pack.resolvedFacts).toContain("Port Lumen");
  });

  it("stays byte-identical when off, does not invoke accessors/extractors, masks keys from store search, and enforces tokenBudget", async () => {
    const { memory, r1, r3 } = await seedStore();
    const queries: MemoryQuery[] = [];
    const origSearch = memory.search.bind(memory);
    vi.spyOn(memory, "search").mockImplementation(async (query, sel) => {
      queries.push(query);
      return origSearch(query, sel);
    });

    const extractor = vi.fn(() => ({
      claims: [
        { recordId: r1.id, subject: "Vaelor Observatory", attribute: "headquarters", value: "Oren" },
        { recordId: r3.id, subject: "Vaelor Observatory", attribute: "headquarters", value: "Port Lumen" }
      ]
    }));
    const agent = makeAgent({ mode: "keyword", answerFromRecalledEvidence: true, factResolve: true });
    const context: RuntimeContext = { runId: "r3", traceId: "t3", sessionId: "s3", userId: "u1", agent };
    const input = { input: "What is the headquarters of Vaelor Observatory?", userId: "u1" };

    // No extractor -> off and byte-identical.
    const off = await assembleContextPack({ memory, agent: makeAgent({ mode: "keyword", answerFromRecalledEvidence: true }), context, input });
    const noExtractor = await assembleContextPack({ memory, agent, context, input });
    expect(noExtractor.resolvedFacts).toBeUndefined();
    expect(renderContextPack(noExtractor)).toBe(renderContextPack(off));
    expect(Object.hasOwn(queries.at(-1)!.retrieval ?? {}, "factResolve")).toBe(false);
    expect(Object.hasOwn(queries.at(-1)!.retrieval ?? {}, "factResolveExtractor")).toBe(false);

    // Throwing accessor on factResolve stays off without invoking getter or extractor.
    const getter = vi.fn(() => { throw new Error("factResolve getter ran"); });
    const accOptions = Object.defineProperty({ factResolveExtractor: extractor }, "factResolve", {
      enumerable: true,
      get: getter
    }) as ContextAssemblyOptions;
    const accPack = await assembleContextPack({
      memory,
      agent: makeAgent({ mode: "keyword", answerFromRecalledEvidence: true }),
      context,
      input,
      options: accOptions
    });
    expect(getter).not.toHaveBeenCalled();
    expect(extractor).not.toHaveBeenCalled();
    expect(renderContextPack(accPack)).toBe(renderContextPack(off));

    // Inherited true stays off.
    const inheritedOptions = Object.assign(Object.create({ factResolve: true }), { factResolveExtractor: extractor });
    const inhPack = await assembleContextPack({
      memory,
      agent: makeAgent({ mode: "keyword", answerFromRecalledEvidence: true }),
      context,
      input,
      options: inheritedOptions
    });
    expect(extractor).not.toHaveBeenCalled();
    expect(renderContextPack(inhPack)).toBe(renderContextPack(off));

    // A tokenBudget too tight for even one resolved group in its share omits resolvedFacts and reports resolvedFactsOmitted: "budget".
    // (at the off pack's size the section's reserved share holds it; see fact-resolve-assembly-budget.test.ts.)
    const tightPack = await assembleContextPack({
      memory,
      agent,
      context,
      input,
      options: { factResolve: true, factResolveExtractor: extractor, tokenBudget: 40 }
    });
    expect(extractor).toHaveBeenCalledTimes(1);
    expect(tightPack.resolvedFacts).toBeUndefined();
    expect(tightPack.resolvedFactsOmitted).toBe("budget");
  });
});
