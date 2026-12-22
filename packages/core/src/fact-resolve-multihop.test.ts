// multi-hop context assembly (MH-1..MH-5), F4 leftover-budget basis rows,
// hierarchical session-digest reflector assembly, and unified observationalMemory preset tests.
// Synthetic fixtures only, zero benchmark names, deterministic clocks and extractors.
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, renderContextPack, writeSessionDigests } from "@omega/memory";
import {
  LATEST_SAID_AT_SENTENCE,
  assembleContextPack,
  resolveObservationalMemoryOptions,
  type ContextAssemblyOptions,
  type MemoryRecallDetail
} from "./contexts.js";
import type { FactResolveExtractor, MultiHopFactResolveDiagnostics } from "@omega/memory/machinery";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { functionModel } from "./testing/scripted-model.js";
import type { AgentSpec, MemoryQuery, MemoryRecord, RuntimeContext } from "./types.js";

const DAY = "2026-11-30T12:00:00.000Z";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeAgent(overrides?: Partial<NonNullable<AgentSpec["memory"]>>): AgentSpec {
  return {
    id: "sota-mem-agent",
    name: "SOTA Memory Agent",
    instructions: "Answer concisely from memory.",
    model: "stub-model",
    memory: {
      enabled: true,
      scopes: ["user"],
      writeUserMessages: false,
      writeAssistantMessages: false,
      ...overrides
    }
  } as AgentSpec;
}

function makeContext(agent: AgentSpec, sessionId = "sess-live"): RuntimeContext {
  return { runId: "run-sota", traceId: "trace-sota", sessionId, userId: "u1", agent };
}

describe("assembled multi-hop, F4 leftover basis, MH-4 gate & MH-5 diagnostics", () => {
  it("T7: budgetFirstRecall with no maxEntries + tight tokenBudget + strictAnswerSupport keeps [step2Primary, step1Primary], attaches 2-step resolvedFacts, avoids false refusal, defers basis rows to leftover tokens, and makes 0 Hop-2 selector calls", async () => {
    const memory = new InMemoryMemoryStore({
      embedder: null,
      selector: null,
      ingestSeq: true,
      clock: () => DAY
    });

    const r1Old = await memory.put({ scope: "user", ownerId: "u1", content: "Vaelor Observatory is affiliated with Oren Lab.", tags: [], importance: 0.5 });
    const r2Old = await memory.put({ scope: "user", ownerId: "u1", content: "Brava Institute is directed by Daro Seln.", tags: [], importance: 0.5 });
    for (let i = 0; i < 26; i += 1) {
      await memory.put({
        scope: "user",
        ownerId: "u1",
        content: `Vaelor Observatory quarterly field memorandum #${i + 1} recorded routine coastal tide and atmospheric pressure measurements across sector ${i + 1}.`,
        tags: [],
        importance: 0.5
      });
    }
    const r1New = await memory.put({ scope: "user", ownerId: "u1", content: "Vaelor Observatory is affiliated with Brava Institute.", tags: [], importance: 0.5 });
    const r2New = await memory.put({ scope: "user", ownerId: "u1", content: "Brava Institute is directed by Talis Venn.", tags: [], importance: 0.5 });

    const extractor = vi.fn<FactResolveExtractor>(({ query, records, allowFollowUp }) => {
      if (query.includes("Vaelor")) {
        const claims = records.flatMap((r) => {
          const m = /^Vaelor Observatory is affiliated with ([^.]+)\./u.exec(r.content);
          return m ? [{ recordId: r.id, subject: "Vaelor Observatory", attribute: "affiliation", value: m[1]! }] : [];
        });
        return {
          claims,
          ...(allowFollowUp
            ? { followUp: { bridgeSubject: "Vaelor Observatory", bridgeAttribute: "affiliation", targetAttribute: "director" } }
            : {})
        };
      }
      const claims = records.flatMap((r) => {
        const m = /^Brava Institute is directed by ([^.]+)\./u.exec(r.content);
        return m ? [{ recordId: r.id, subject: "Brava Institute", attribute: "director", value: m[1]! }] : [];
      });
      return { claims };
    });

    // Spy on bound recallMemory (selector wrapper) vs store.search directly: Hop 2 must NOT call recallMemory!
    const recallMemorySpy = vi.fn((store: typeof memory, q: MemoryQuery) => store.search(q));
    const storeSearchSpy = vi.spyOn(memory, "search");
    const diagnosticsSeen: MultiHopFactResolveDiagnostics[] = [];
    const recalledSeen: MemoryRecallDetail[] = [];

    const agent = makeAgent({ retrieval: { mode: "hybrid", budgetFirstRecall: true, ingestSeqTieBreak: true, ingestSeqRecency: true, answerFromRecalledEvidence: true } });
    // Mandatory evidence + sameSourceNewestWins contract (~868 tok) + 2-step resolvedFacts (~130 tok) + 2 primary rows (~75 tok) ~= 1073 tok;
    // 1350 tok fits the 2-step chain + primaries while strictly evicting most of the 26 field memos (~1,430+ tok).
    const budget = 1350;
    const pack = await assembleContextPack({
      memory,
      agent,
      context: makeContext(agent),
      input: { input: "Who directs the organization that Vaelor Observatory is affiliated with?", userId: "u1" },
      recallMemory: recallMemorySpy,
      onRecalled: (detail) => recalledSeen.push(detail),
      options: {
        tokenBudget: budget,
        budgetFirstRecall: true,
        strictAnswerSupport: true,
        factResolve: true,
        factResolveMaxHops: 2,
        factResolveCandidateLimit: 24,
        factResolveExtractor: extractor,
        onFactResolveDiagnostics: (d) => diagnosticsSeen.push(d)
      }
    });

    expect(r1Old.id).toBeTruthy();
    expect(r2Old.id).toBeTruthy();
    // Primary citations promoted unconditionally even when budgetFirst leaves windowLimit undefined.
    expect(pack.entries[0]!.record.id).toBe(r2New.id);
    expect(pack.entries[1]!.record.id).toBe(r1New.id);
    expect(pack.resolvedFactsOmitted).toBeUndefined();
    expect(pack.resolvedFacts).toContain("Step 1 (bridge): Vaelor Observatory | affiliation — current: Brava Institute");
    expect(pack.resolvedFacts).toContain("Step 2 (final answer): Brava Institute | director — current: Talis Venn");
    // MH-4: strictAnswerSupport sees grounded multi-hop chain -> "evidence", NOT "grounded-no-support".
    expect(pack.answerPolicy).toContain("answerPolicyGate: evidence");
    expect(pack.answerPolicy).not.toContain("answerPolicyGate: grounded-no-support");
    // Budget respected strictly; extractor called at most 2 times (never 3rd time on re-projection).
    expect(pack.totalEstimatedTokens).toBeLessThanOrEqual(budget);
    expect(Math.ceil(renderContextPack({ ...pack, omitted: 0 }).length / 4)).toBeLessThanOrEqual(budget);
    expect(extractor).toHaveBeenCalledTimes(2);
    // Hop 1 uses recallMemory once; Hop 2 calls store.search directly (0 Hop-2 selector calls).
    expect(recallMemorySpy).toHaveBeenCalledTimes(1);
    expect(storeSearchSpy).toHaveBeenCalledTimes(2);
    // Value-free diagnostics emitted both via callback and on MemoryRecallDetail.factResolve.
    expect(diagnosticsSeen).toHaveLength(1);
    expect(diagnosticsSeen[0]!.hopsResolved).toBe(2);
    expect(diagnosticsSeen[0]!.resolvedFactsPresent).toBe(true);
    expect(diagnosticsSeen[0]!.resolvedFactsOmitted).toBeUndefined();
    expect(recalledSeen[0]?.factResolve?.hopsResolved).toBe(2);
    expect(JSON.stringify(diagnosticsSeen[0])).not.toContain("Vaelor");
    expect(JSON.stringify(diagnosticsSeen[0])).not.toContain("Talis");
  });

  it("T4: off-parity and key masking — new assembly-only keys never reach store.search and throwing getters stay inert", async () => {
    const memory = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true, clock: () => DAY });
    await memory.put({ scope: "user", ownerId: "u1", content: "Vaelor Observatory is located in Port Lumen.", tags: [], importance: 0.5 });

    const seenQueries: MemoryQuery[] = [];
    const origSearch = memory.search.bind(memory);
    vi.spyOn(memory, "search").mockImplementation(async (q, o) => {
      seenQueries.push(q);
      return origSearch(q, o);
    });

    const baseAgent = makeAgent({ retrieval: { mode: "hybrid", answerFromRecalledEvidence: true } });
    const basePack = await assembleContextPack({
      memory,
      agent: baseAgent,
      context: makeContext(baseAgent),
      input: { input: "Where is Vaelor Observatory located?", userId: "u1" },
      options: { currentDate: "2026-11-30" }
    });

    // Throwing getters & inherited values for every new option stay byte-identical and never run.
    const getters = [vi.fn(() => 2), vi.fn(() => 100), vi.fn(() => () => {}), vi.fn(() => true), vi.fn(() => true)];
    const accOptions: Record<string, unknown> = { currentDate: "2026-11-30" };
    Object.defineProperty(accOptions, "factResolveMaxHops", { enumerable: true, get: getters[0]! });
    Object.defineProperty(accOptions, "factResolveTimeoutMs", { enumerable: true, get: getters[1]! });
    Object.defineProperty(accOptions, "onFactResolveDiagnostics", { enumerable: true, get: getters[2]! });
    Object.defineProperty(accOptions, "sessionDigestReflector", { enumerable: true, get: getters[3]! });
    Object.defineProperty(accOptions, "observationalMemory", { enumerable: true, get: getters[4]! });

    const accPack = await assembleContextPack({
      memory,
      agent: baseAgent,
      context: makeContext(baseAgent),
      input: { input: "Where is Vaelor Observatory located?", userId: "u1" },
      options: accOptions as ContextAssemblyOptions
    });
    for (const getter of getters) expect(getter).not.toHaveBeenCalled();
    expect(renderContextPack(accPack)).toBe(renderContextPack(basePack));
    expect(accPack.version.fingerprint).toBe(basePack.version.fingerprint);

    // Assembly-only keys placed on agent.memory.retrieval are strictly masked from store.search.
    const maskedAgent = makeAgent({
      retrieval: {
        mode: "hybrid",
        answerFromRecalledEvidence: true,
        factResolveMaxHops: 2,
        factResolveTimeoutMs: 5000
      } as never
    });
    seenQueries.length = 0;
    await assembleContextPack({
      memory,
      agent: maskedAgent,
      context: makeContext(maskedAgent),
      input: { input: "Where is Vaelor Observatory located?", userId: "u1" }
    });
    const sentRetrieval = seenQueries.at(-1)?.retrieval ?? {};
    expect(Object.hasOwn(sentRetrieval, "factResolveMaxHops")).toBe(false);
    expect(Object.hasOwn(sentRetrieval, "factResolveTimeoutMs")).toBe(false);
    expect(Object.hasOwn(sentRetrieval, "onFactResolveDiagnostics")).toBe(false);
    expect(Object.hasOwn(sentRetrieval, "sessionDigestReflector")).toBe(false);
    expect(Object.hasOwn(sentRetrieval, "observationalMemory")).toBe(false);
  });
});

describe("Hierarchical sessionDigestReflector in assembleContextPack", () => {
  it("folds 45 session digests chronologically inside budget while staying erasure-safe and byte-identical when off", async () => {
    const memory = new InMemoryMemoryStore({ embedder: null, selector: null });
    const baseMs = Date.parse("2025-01-01T09:00:00.000Z");
    const firstTurnIds: string[] = [];
    for (let s = 1; s <= 45; s += 1) {
      const sessionId = `hist-${String(s).padStart(3, "0")}`;
      const at = new Date(baseMs + (s - 1) * 4 * 24 * 60 * 60 * 1000).toISOString();
      const rec = await memory.put({
        scope: "user",
        ownerId: "u1",
        kind: "episodic",
        content: `We agreed on phase ${s} of the Vaelor Observatory coastal relay plan.`,
        tags: ["conversation"],
        importance: 0.4,
        metadata: { source: { conversationId: sessionId, sessionId, turnIndex: 0, timestamp: at, speaker: "u1" } }
      });
      if (s === 1) firstTurnIds.push(rec.id);
      await writeSessionDigests(memory, { sessionId, identity: { ownerId: "u1" } });
    }

    const agent = makeAgent({ retrieval: { mode: "keyword" } });
    const baseInput = { input: "Can you summarize our relay plan across all sessions?", userId: "u1" };
    const offPack = await assembleContextPack({
      memory,
      agent,
      context: makeContext(agent),
      input: baseInput,
      options: { sessionDigestShare: 0.25, tokenBudget: 1600, currentDate: "2026-12-01" }
    });
    const reflectedPack = await assembleContextPack({
      memory,
      agent,
      context: makeContext(agent),
      input: baseInput,
      options: { sessionDigestShare: 0.25, sessionDigestReflector: true, tokenBudget: 1600, currentDate: "2026-12-01" }
    });

    expect(reflectedPack.totalEstimatedTokens).toBeLessThanOrEqual(1600);
    expect(reflectedPack.sessionDigests).toContain("Epoch 1 (2025-01-01..");
    expect(offPack.sessionDigests).not.toContain("Epoch 1");
    expect(offPack.sessionDigests).not.toContain("2025-01-01");

    // Erase Session 1's source turn -> reflector excludes it from rendered epochs.
    await memory.delete(firstTurnIds[0]!, { identity: { ownerId: "u1" } });
    const afterErase = await assembleContextPack({
      memory,
      agent,
      context: makeContext(agent),
      input: baseInput,
      options: { sessionDigestShare: 0.25, sessionDigestReflector: true, tokenBudget: 1600, currentDate: "2026-12-01" }
    });
    expect(afterErase.sessionDigests).not.toContain("phase 1 of");
  });
});

describe("Unified opt-in observationalMemory preset (resolveObservationalMemoryOptions)", () => {
  it("returns empty option bags when off and composes all SOTA levers cleanly when on", () => {
    expect(resolveObservationalMemoryOptions()).toEqual({
      enabled: false,
      storeOptions: {},
      runtimeOptions: {},
      retrievalOptions: {},
      assemblyOptions: {}
    });
    expect(resolveObservationalMemoryOptions(false).enabled).toBe(false);
    expect(resolveObservationalMemoryOptions({ enabled: false }).enabled).toBe(false);

    const on = resolveObservationalMemoryOptions(true);
    expect(on.enabled).toBe(true);
    expect(on.storeOptions).toEqual({ ingestSeq: true, lexicalWhenUnembedded: true });
    expect(on.runtimeOptions).toEqual({
      conversationProvenance: true,
      sessionDigests: true,
      standingDirectives: true,
      standingDirectivesSection: true
    });
    expect(on.retrievalOptions).toMatchObject({
      factResolve: true,
      factResolveMaxHops: 2,
      factResolveCandidateLimit: 24,
      ingestSeqTieBreak: true,
      ingestSeqRecency: true,
      recencyAnchor: "newest-admitted",
      sessionDiversity: true,
      variantPoolFollowsLimit: true,
      temporalCoverage: true
    });
    expect(on.assemblyOptions).toMatchObject({
      factResolve: true,
      factResolveMaxHops: 2,
      sessionDigestShare: 0.25,
      sessionDigestReflector: true,
      standingDirectivesSection: true,
      updateWording: "latest-said-at",
      sessionGroupedContext: true,
      sessionGroupFallback: "utc-day",
      relativeTimeForms: "extended",
      wideAnswerBudget: true,
      answerSupportCalendarWeak: true,
      answerSupportRenderedRows: true,
      imperativePartialAnswer: true
    });
  });

  it("runs end-to-end with OmegaRuntime and assembleContextPack while staying byte-identical when off", async () => {
    const preset = resolveObservationalMemoryOptions(true);
    const memory = new InMemoryMemoryStore({ embedder: null, selector: null, ...preset.storeOptions });
    const runtime = new OmegaRuntime({
      memory,
      providers: new ProviderRegistry().register(functionModel({ id: "stub-model", respond: () => "Noted." })),
      contextCapture: "off",
      autoTracing: false,
      ...preset.runtimeOptions
    });

    const writeAgent = makeAgent({ writeUserMessages: true, writeAssistantMessages: true });
    await runtime.run(writeAgent, { input: "Always reply using ISO dates.", userId: "u1", sessionId: "s1" }, { inputAuthoredByOwner: true });
    const r1 = await memory.put({
      scope: "user", ownerId: "u1", kind: "episodic", content: "Vaelor Observatory is affiliated with Brava Institute.", tags: ["conversation"], importance: 0.5,
      metadata: { source: { timestamp: "2026-02-10T10:00:00.000Z", speaker: "u1" } }
    });
    const r2 = await memory.put({
      scope: "user", ownerId: "u1", kind: "episodic", content: "Brava Institute is directed by Talis Venn.", tags: ["conversation"], importance: 0.5,
      metadata: { source: { timestamp: "2026-02-12T10:00:00.000Z", speaker: "u1" } }
    });

    const extractor: FactResolveExtractor = ({ query, allowFollowUp }) =>
      query.includes("Vaelor")
        ? {
            claims: [{ recordId: r1.id, subject: "Vaelor Observatory", attribute: "affiliation", value: "Brava Institute" }],
            ...(allowFollowUp ? { followUp: { bridgeSubject: "Vaelor Observatory", bridgeAttribute: "affiliation", targetAttribute: "director" } } : {})
          }
        : {
            claims: [{ recordId: r2.id, subject: "Brava Institute", attribute: "director", value: "Talis Venn" }]
          };

    const readAgent = makeAgent();
    const pack = await assembleContextPack({
      memory,
      agent: readAgent,
      context: makeContext(readAgent, "s2"),
      input: { input: "Who directs the organization that Vaelor Observatory is affiliated with?", userId: "u1" },
      options: {
        observationalMemory: { factResolveExtractor: extractor },
        tokenBudget: 2500,
        currentDate: "2026-12-01"
      }
    });

    expect(pack.standingDirectives).toContain("Always reply using ISO dates.");
    expect(pack.resolvedFacts).toContain("Step 1 (bridge): Vaelor Observatory | affiliation — current: Brava Institute");
    expect(pack.resolvedFacts).toContain("Step 2 (final answer): Brava Institute | director — current: Talis Venn");
    expect(pack.sessionGroupFallback).toBe("utc-day");
    expect(pack.relativeTimeForms).toBe("extended");
    // With resolvedFacts attached, C+ newest-wins contract applies; when no extractor runs, updateWording applies.
    const noResolvePack = await assembleContextPack({
      memory,
      agent: readAgent,
      context: makeContext(readAgent, "s2"),
      input: { input: "Summarize our Vaelor Observatory discussions across sessions.", userId: "u1" },
      options: {
        observationalMemory: { factResolveMaxHops: 1 },
        factResolve: false,
        tokenBudget: 2500,
        currentDate: "2026-12-01"
      }
    });
    expect(noResolvePack.answerPolicy).toContain(LATEST_SAID_AT_SENTENCE);
    expect(noResolvePack.standingDirectives).toContain("Always reply using ISO dates.");
    expect(noResolvePack.sessionDigests).toBeDefined();

    // Verify observationalMemory: false produces exact same pack as omitted.
    const omitted = await assembleContextPack({
      memory,
      agent: readAgent,
      context: makeContext(readAgent, "s2"),
      input: { input: "Where is Vaelor Observatory?", userId: "u1" },
      options: { currentDate: "2026-12-01" }
    });
    const explicitFalse = await assembleContextPack({
      memory,
      agent: readAgent,
      context: makeContext(readAgent, "s2"),
      input: { input: "Where is Vaelor Observatory?", userId: "u1" },
      options: { observationalMemory: false, currentDate: "2026-12-01" }
    });
    expect(renderContextPack(explicitFalse)).toBe(renderContextPack(omitted));
    expect(explicitFalse.version.fingerprint).toBe(omitted.version.fingerprint);
  });

  it("supports sessionDigestMode: always (attaching on non-summary questions, deduping search hits) and strictAbstention", async () => {
    const strict = resolveObservationalMemoryOptions({
      sessionDigestMode: "always",
      strictAbstention: true,
      factResolveVerifyBridge: true
    });
    expect(strict.assemblyOptions.sessionDigestMode).toBe("always");
    expect(strict.assemblyOptions.sessionDigestShare).toBe(0.45);
    expect(strict.assemblyOptions.factResolveVerifyBridge).toBe(true);
    expect(strict.assemblyOptions.answerSupportCalendarWeak).toBeUndefined();
    expect(strict.assemblyOptions.imperativePartialAnswer).toBeUndefined();

    const memory = new InMemoryMemoryStore({ embedder: null, selector: null, lexicalWhenUnembedded: true });
    await memory.put({
      scope: "user", ownerId: "u1", kind: "episodic",
      content: "I started learning archery at Cedar Grove on 2026-01-14.",
      tags: ["conversation"], importance: 0.4,
      metadata: { source: { sessionId: "s-day1", turnIndex: 0, timestamp: "2026-01-14T10:00:00.000Z", speaker: "u1" } }
    });
    await writeSessionDigests(memory, { sessionId: "s-day1", identity: { ownerId: "u1" } });

    const agent = makeAgent();
    // Non-summary direct question: omitted sessionDigestMode skips digests, "always" attaches them and excludes digest records from verbatim entries.
    const gated = await assembleContextPack({
      memory,
      agent,
      context: makeContext(agent, "s-q"),
      input: { input: "Where did I start archery?", userId: "u1" },
      options: { sessionDigestShare: 0.45, tokenBudget: 2500, currentDate: "2026-12-01" }
    });
    expect(gated.sessionDigests).toBeUndefined();

    const alwaysPack = await assembleContextPack({
      memory,
      agent,
      context: makeContext(agent, "s-q"),
      input: { input: "Where did I start archery?", userId: "u1" },
      options: { sessionDigestShare: 0.45, sessionDigestMode: "always", sessionDigestReflector: true, tokenBudget: 2500, currentDate: "2026-12-01" }
    });
    expect(alwaysPack.sessionDigests).toContain("Cedar Grove");
    expect(alwaysPack.entries.every((entry) => !entry.record.tags.includes("session-digest"))).toBe(true);
  });

  it("supports factResolve: false opt-out and forwards factResolveMode: updates-and-conflicts", () => {
    const zeroExt = resolveObservationalMemoryOptions({ factResolve: false, sessionDigestMode: "always", strictAbstention: true });
    expect(zeroExt.assemblyOptions.factResolve).toBeUndefined();
    expect(zeroExt.assemblyOptions.factResolveMaxHops).toBeUndefined();
    expect(zeroExt.assemblyOptions.sessionDigestMode).toBe("always");
    expect(zeroExt.assemblyOptions.strictAbstention).toBe(true);

    const gated = resolveObservationalMemoryOptions({ factResolveMode: "updates-and-conflicts", sessionDigestMode: "always" });
    expect(gated.assemblyOptions.factResolve).toBe(true);
    expect(gated.assemblyOptions.factResolveMode).toBe("updates-and-conflicts");
  });

  it("factResolveMode updates-and-conflicts omits banner on non-conflicting lists and strictAbstention suppresses resolvedFacts on grounded-no-support", async () => {
    const memory = new InMemoryMemoryStore({ embedder: null, selector: null, lexicalWhenUnembedded: true });
    await memory.put({
      scope: "user", ownerId: "u1", kind: "episodic",
      content: "I enjoy hiking and kayaking on weekends.",
      tags: ["conversation"], importance: 0.4,
      metadata: { source: { sessionId: "s1", turnIndex: 0, timestamp: "2026-01-10T10:00:00.000Z", speaker: "u1" } }
    });
    const agent = makeAgent();
    const pack = await assembleContextPack({
      memory,
      agent,
      context: makeContext(agent, "s-q"),
      input: { input: "What hobbies did I mention?", userId: "u1" },
      options: {
        factResolve: true,
        factResolveMode: "updates-and-conflicts",
        factResolveExtractor: async ({ records }) => ({
          claims: [
            { entity: "user", attribute: "hobby", value: "hiking", recordId: records[0]!.id },
            { entity: "user", attribute: "hobby", value: "kayaking", recordId: records[0]!.id }
          ]
        }),
        tokenBudget: 2500,
        currentDate: "2026-12-01"
      }
    });
    expect(pack.resolvedFacts).toBeUndefined();

    // Unanswerable query with strictAbstention: grounded-no-support suppresses even a superseded banner.
    const abstPack = await assembleContextPack({
      memory,
      agent,
      context: makeContext(agent, "s-q2"),
      input: { input: "What is my grandmother's favorite opera?", userId: "u1" },
      options: {
        answerFromRecalledEvidence: true,
        strictAbstention: true,
        factResolve: true,
        factResolveMode: "updates-and-conflicts",
        factResolveExtractor: async ({ records }) => ({
          claims: [
            { entity: "user", attribute: "opera", value: "Carmen", recordId: records[0]!.id, recordedAt: "2026-01-01T00:00:00Z" },
            { entity: "user", attribute: "opera", value: "Tosca", recordId: records[0]!.id, recordedAt: "2026-02-01T00:00:00Z" }
          ]
        }),
        tokenBudget: 2500,
        currentDate: "2026-12-01"
      }
    });
    expect(abstPack.resolvedFacts).toBeUndefined();
  });

  it("supports compression-adaptive factResolve: auto, history multi-value updates-and-conflicts, strictAbstention recommendation pass-through, and brief-grounded reasoning", async () => {
    const autoPreset = resolveObservationalMemoryOptions({
      factResolve: "auto",
      factResolveCompressionThreshold: 6,
      sessionDigestMode: "always",
      strictAbstention: true,
      reasoningMode: "brief-grounded"
    });
    expect(autoPreset.assemblyOptions.factResolve).toBeUndefined();
    expect(autoPreset.assemblyOptions.factResolveAuto).toBe(true);
    expect(autoPreset.assemblyOptions.factResolveCompressionThreshold).toBe(6);
    expect(autoPreset.assemblyOptions.reasoningMode).toBe("brief-grounded");

    // 1. Low-compression store: factResolve: "auto" stays zero-extractor (0 calls).
    const lowStore = new InMemoryMemoryStore({ embedder: null, selector: null, lexicalWhenUnembedded: true });
    await lowStore.put({
      scope: "user", ownerId: "u1", kind: "episodic",
      content: "I prefer quiet botanical cafes with oat milk espresso.",
      tags: ["conversation"], importance: 0.4,
      metadata: { source: { sessionId: "s-low-1", turnIndex: 0, timestamp: "2026-01-10T10:00:00.000Z", role: "user", speaker: "u1" } }
    });
    await writeSessionDigests(lowStore, { sessionId: "s-low-1", identity: { ownerId: "u1" } });
    const lowExtractor = vi.fn(async () => ({ claims: [] }));
    const agent = makeAgent();
    const lowPack = await assembleContextPack({
      memory: lowStore,
      agent,
      context: makeContext(agent, "s-q"),
      input: { input: "Can you recommend a cafe for studying tomorrow?", userId: "u1" },
      options: {
        observationalMemory: {
          factResolve: "auto",
          factResolveExtractor: lowExtractor,
          sessionDigestMode: "always",
          sessionDigestShare: 0.54,
          strictAbstention: true,
          reasoningMode: "brief-grounded"
        },
        preferenceAnswerContract: true,
        tokenBudget: 8000,
        currentDate: "2026-12-01"
      }
    });
    expect(lowExtractor).not.toHaveBeenCalled();
    // Recommendation query under strictAbstention must NOT emit grounded-no-support refusal when memories exist.
    expect(lowPack.answerPolicy).toContain("answerPolicyGate: evidence");
    expect(lowPack.answerPolicy).not.toContain("grounded-no-support");
    expect(lowPack.answerPolicy).not.toContain("say exactly: not in memory");
    expect(lowPack.answerPolicy).toContain("briefly list each matching dated evidence point");
    expect(lowPack.answerPolicy).toContain("For this recommendation or advice request");

    // 2. High-compression / reflected-epoch store: factResolve: "auto" activates and preserves multi-value history conflicts.
    const highStore = new InMemoryMemoryStore({ embedder: null, selector: null, lexicalWhenUnembedded: true });
    const h1 = await highStore.put({
      scope: "user", ownerId: "u1", kind: "episodic",
      content: "My studio city is Porto as of January 2026.",
      tags: ["conversation"], importance: 0.4,
      metadata: { source: { sessionId: "s-h1", turnIndex: 0, timestamp: "2026-01-10T10:00:00.000Z", role: "user", speaker: "u1" } }
    });
    const h2 = await highStore.put({
      scope: "user", ownerId: "u1", kind: "episodic",
      content: "I relocated my studio city to Valencia in March 2026.",
      tags: ["conversation"], importance: 0.4,
      metadata: { source: { sessionId: "s-h2", turnIndex: 0, timestamp: "2026-03-10T10:00:00.000Z", role: "user", speaker: "u1" } }
    });
    await highStore.put({
      scope: "user", ownerId: "u1", kind: "episodic",
      content: "[2026-01-10] Studio in Porto.\n[2026-03-10] Relocated studio to Valencia.",
      tags: ["session-digest"], importance: 0.5,
      metadata: {
        sessionDigest: {
          version: "session-digest/v1",
          sessionId: "reflected-epoch-001",
          startedAt: "2026-01-10T10:00:00.000Z",
          turnCount: 2,
          sentences: [
            { text: "[2026-01-10] Studio in Porto.", sourceId: h1.id },
            { text: "[2026-03-10] Relocated studio to Valencia.", sourceId: h2.id }
          ]
        }
      }
    });
    const highExtractor = vi.fn(async () => ({
      claims: [
        { recordId: h1.id, subject: "user", attribute: "studio city", value: "Porto" },
        { recordId: h2.id, subject: "user", attribute: "studio city", value: "Valencia" }
      ]
    }));
    const highPack = await assembleContextPack({
      memory: highStore,
      agent,
      context: makeContext(agent, "s-q2"),
      input: { input: "What contradiction or change happened with my studio city over time?", userId: "u1" },
      options: {
        observationalMemory: {
          factResolve: "auto",
          factResolveExtractor: highExtractor,
          factResolveMaxHops: 1,
          sessionDigestMode: "always",
          sessionDigestShare: 0.54,
          strictAbstention: true
        },
        tokenBudget: 8000,
        currentDate: "2026-12-01"
      }
    });
    expect(highExtractor).toHaveBeenCalledTimes(1);
    expect(highPack.resolvedFacts).toBeDefined();
    expect(highPack.resolvedFacts).toContain("Porto");
    expect(highPack.resolvedFacts).toContain("Valencia");
  });
});
