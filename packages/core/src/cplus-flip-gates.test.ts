// pre-default-flip gates for C+ memory (F1-F4).
// F1: refuse non-function own-data factResolveExtractor when factResolve is on.
// F2: per-agent memory.extractionModel precedes runtime.memoryModel and agent.model.
// F3: agent-spec schema and validator accept extractionModel and C+ retrieval keys.
// F4: factResolveCandidateLimit clamping/flooring/invalid bounds and no-model answerPolicy wording.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, memoryAnswerContract } from "@omega/memory";
import { assembleContextPack, type ContextAssemblyOptions } from "./contexts.js";
import { ProviderRegistry } from "./index.js";
import { OmegaRuntime } from "./runtime.js";
import { omegaAgentSpecSchema, validateAgentSpec } from "./schema.js";
import { functionModel } from "./testing/scripted-model.js";
import type { AgentSpec, ModelRequest, RuntimeContext } from "./types.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const QUESTION = "Where is Vaelor Observatory headquartered?";

async function seedPair() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-30T12:00:00.000Z"));
  const memory = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true });
  const r1 = await memory.put({
    scope: "user",
    ownerId: "u1",
    content: "Vaelor Observatory is headquartered in Oren.",
    tags: [],
    importance: 0.5,
  });
  const r2 = await memory.put({
    scope: "user",
    ownerId: "u1",
    content: "Vaelor Observatory moved its headquarters to Port Lumen.",
    tags: [],
    importance: 0.5,
  });
  return { memory, r1, r2 };
}

function makeAgent(
  memoryOverrides?: Partial<NonNullable<AgentSpec["memory"]>>,
  retrievalOverrides?: Record<string, unknown>,
): AgentSpec {
  return {
    id: "ref1378-agent",
    name: "Flip Gate Agent",
    instructions: "Answer concisely from memory.",
    model: "agent-model",
    memory: {
      enabled: true,
      scopes: ["user"],
      topK: 4,
      writeUserMessages: false,
      writeAssistantMessages: false,
      ...memoryOverrides,
      retrieval: {
        mode: "hybrid",
        ingestSeqTieBreak: true,
        ...retrievalOverrides,
      },
    },
  } as AgentSpec;
}

function makeContext(agent: AgentSpec): RuntimeContext {
  return { runId: "r1", traceId: "t1", sessionId: "s1", userId: "u1", agent };
}

describe("F1: non-function factResolveExtractor refusal", () => {
  it("refuses a string model id passed as factResolveExtractor when factResolve is on", async () => {
    const { memory } = await seedPair();
    const agent = makeAgent();
    const badOptions = {
      factResolve: true,
      factResolveExtractor: "stub-extractor-id",
    } as unknown as ContextAssemblyOptions;

    await expect(
      assembleContextPack({
        memory,
        agent,
        context: makeContext(agent),
        input: { input: QUESTION, userId: "u1" },
        options: badOptions,
      }),
    ).rejects.toThrow(/factResolveExtractor/u);
  });

  it("refuses non-function values (object, number, null) when factResolve is on, but ignores inherited or off-mode options", async () => {
    const { memory } = await seedPair();
    const agent = makeAgent();

    for (const bad of [42, null, { id: "not-a-fn" }] as const) {
      await expect(
        assembleContextPack({
          memory,
          agent,
          context: makeContext(agent),
          input: { input: QUESTION, userId: "u1" },
          options: {
            factResolve: true,
            factResolveExtractor: bad,
          } as unknown as ContextAssemblyOptions,
        }),
      ).rejects.toThrow(/factResolveExtractor/u);
    }

    // With factResolve off, a stray non-function option does not throw.
    const offPack = await assembleContextPack({
      memory,
      agent,
      context: makeContext(agent),
      input: { input: QUESTION, userId: "u1" },
      options: {
        factResolve: false,
        factResolveExtractor: "stub-id",
      } as unknown as ContextAssemblyOptions,
    });
    expect("resolvedFacts" in offPack).toBe(false);

    // Inherited or accessor factResolveExtractor is not read as own data.
    const getter = vi.fn(() => "bad-getter");
    const protoOptions = Object.assign(Object.create({ factResolveExtractor: "inherited-id" }), {
      factResolve: true,
    });
    const protoPack = await assembleContextPack({
      memory,
      agent,
      context: makeContext(agent),
      input: { input: QUESTION, userId: "u1" },
      options: protoOptions as ContextAssemblyOptions,
    });
    expect(protoPack.resolvedFactsSkipped).toBe("no-model");

    const accOptions = Object.defineProperty({ factResolve: true }, "factResolveExtractor", {
      enumerable: true,
      get: getter,
    });
    const accPack = await assembleContextPack({
      memory,
      agent,
      context: makeContext(agent),
      input: { input: QUESTION, userId: "u1" },
      options: accOptions as ContextAssemblyOptions,
    });
    expect(getter).not.toHaveBeenCalled();
    expect(accPack.resolvedFactsSkipped).toBe("no-model");
  });
});

describe("F2: per-agent memory.extractionModel precedence in OmegaRuntime", () => {
  it("prefers agent.memory.extractionModel over runtime.memoryModel and agent.model, with own-data fallback", async () => {
    const { memory, r1, r2 } = await seedPair();
    const extractionSeen: ModelRequest[] = [];
    const runtimeMemSeen: ModelRequest[] = [];
    const agentSeen: ModelRequest[] = [];

    const claimsPayload = JSON.stringify({
      claims: [
        {
          recordId: r1.id,
          subject: "Vaelor Observatory",
          attribute: "headquarters",
          value: "Oren",
        },
        {
          recordId: r2.id,
          subject: "Vaelor Observatory",
          attribute: "headquarters",
          value: "Port Lumen",
        },
      ],
    });

    const providers = new ProviderRegistry()
      .register(
        functionModel({
          id: "agent-extraction-model",
          respond: (req) => {
            extractionSeen.push(req);
            return claimsPayload;
          },
        }),
      )
      .register(
        functionModel({
          id: "runtime-memory-model",
          respond: (req) => {
            runtimeMemSeen.push(req);
            return claimsPayload;
          },
        }),
      )
      .register(
        functionModel({
          id: "agent-model",
          respond: (req) => {
            agentSeen.push(req);
            return "Port Lumen";
          },
        }),
      );

    const runtime = new OmegaRuntime({
      providers,
      memory,
      memoryModel: "runtime-memory-model",
      autoTracing: false,
    });

    // 1. Registered agent.memory.extractionModel wins over runtime.memoryModel.
    const withExtraction = makeAgent(
      { extractionModel: "agent-extraction-model" },
      { factResolve: true },
    );
    await runtime.run(withExtraction, { input: QUESTION, userId: "u1", sessionId: "s-f2-1" });
    expect(extractionSeen).toHaveLength(1);
    expect(runtimeMemSeen).toHaveLength(0);
    expect(agentSeen).toHaveLength(1);
    expect(JSON.stringify(agentSeen[0]!.messages)).toContain("Resolved facts");
    expect(JSON.stringify(agentSeen[0]!.messages)).toContain("Port Lumen");

    // 2. Unregistered agent.memory.extractionModel falls back to runtime.memoryModel.
    extractionSeen.length = 0;
    runtimeMemSeen.length = 0;
    agentSeen.length = 0;
    const withMissingExtraction = makeAgent(
      { extractionModel: "unregistered-model" },
      { factResolve: true },
    );
    await runtime.run(withMissingExtraction, {
      input: QUESTION,
      userId: "u1",
      sessionId: "s-f2-2",
    });
    expect(extractionSeen).toHaveLength(0);
    expect(runtimeMemSeen).toHaveLength(1);
    expect(agentSeen).toHaveLength(1);

    // 3. Accessor extractionModel is not evaluated; falls back to runtime.memoryModel.
    extractionSeen.length = 0;
    runtimeMemSeen.length = 0;
    agentSeen.length = 0;
    const getter = vi.fn(() => "agent-extraction-model");
    const accMemory = Object.defineProperty(
      {
        enabled: true,
        scopes: ["user"],
        topK: 4,
        writeUserMessages: false,
        writeAssistantMessages: false,
        retrieval: { mode: "hybrid", factResolve: true },
      },
      "extractionModel",
      { enumerable: true, get: getter },
    );
    const accAgent = { ...makeAgent(), memory: accMemory } as unknown as AgentSpec;
    await runtime.run(accAgent, { input: QUESTION, userId: "u1", sessionId: "s-f2-3" });
    expect(getter).not.toHaveBeenCalled();
    expect(extractionSeen).toHaveLength(0);
    expect(runtimeMemSeen).toHaveLength(1);
  });
});

describe("F3: AgentSpec schema and validator accept extractionModel and C+ retrieval keys", () => {
  it("exposes extractionModel and C+ retrieval keys in omegaAgentSpecSchema and schemas/agent-spec.schema.json", async () => {
    const defs = omegaAgentSpecSchema.$defs as Record<
      string,
      { properties: Record<string, unknown>; additionalProperties?: boolean }
    >;
    expect(defs.MemoryPolicy!.properties).toHaveProperty("extractionModel");
    for (const key of [
      "factResolve",
      "factResolveCandidateLimit",
      "ingestSeqTieBreak",
      "ingestSeqRecency",
      "gistBlend",
    ]) {
      expect(defs.MemoryRetrievalPolicy!.properties).toHaveProperty(key);
    }
    expect(defs.MemoryRetrievalPolicy!.additionalProperties).toBe(false);

    const root = path.resolve(process.cwd(), "../..");
    const published = JSON.parse(
      await readFile(path.join(root, "schemas/agent-spec.schema.json"), "utf8"),
    ) as typeof omegaAgentSpecSchema;
    expect(published).toEqual(omegaAgentSpecSchema);

    const validSpec = {
      id: "cplus-schema-agent",
      name: "C+ Schema Agent",
      instructions: "Answer from memory.",
      model: "agent-model",
      tools: [],
      memory: {
        enabled: true,
        scopes: ["user"],
        extractionModel: "extractor-model",
        retrieval: {
          mode: "hybrid",
          factResolve: true,
          factResolveCandidateLimit: 24,
          ingestSeqTieBreak: true,
          ingestSeqRecency: true,
          gistBlend: true,
        },
      },
    };
    expect(validateAgentSpec(validSpec)).toEqual({ ok: true, issues: [] });

    const badExtraction = validateAgentSpec({
      ...validSpec,
      memory: { ...validSpec.memory, extractionModel: 123 },
    });
    expect(badExtraction.ok).toBe(false);
    expect(badExtraction.issues.map((issue) => issue.path)).toContain("$.memory.extractionModel");
  });
});

describe("F4: factResolveCandidateLimit bounds and no-model answerPolicy wording", () => {
  it("clamps candidateLimit at 64, floors non-integers, and ignores <1 / NaN / Infinity", async () => {
    const { memory, r1, r2 } = await seedPair();
    const extractor = vi.fn(() => ({
      claims: [
        {
          recordId: r1.id,
          subject: "Vaelor Observatory",
          attribute: "headquarters",
          value: "Oren",
        },
        {
          recordId: r2.id,
          subject: "Vaelor Observatory",
          attribute: "headquarters",
          value: "Port Lumen",
        },
      ],
    }));
    const searchSpy = vi.spyOn(memory, "search");
    const agent = makeAgent(undefined, { mode: "hybrid" });

    async function searchLimitFor(candidateLimit: unknown): Promise<number | undefined> {
      searchSpy.mockClear();
      await assembleContextPack({
        memory,
        agent,
        context: makeContext(agent),
        input: { input: QUESTION, userId: "u1" },
        options: {
          factResolve: true,
          factResolveExtractor: extractor,
          factResolveCandidateLimit: candidateLimit as number,
        },
      });
      return searchSpy.mock.calls[0]?.[0].limit;
    }

    expect(await searchLimitFor(100)).toBe(64);
    expect(await searchLimitFor(12.9)).toBe(12);
    expect(await searchLimitFor(0)).toBe(4);
    expect(await searchLimitFor(-5)).toBe(4);
    expect(await searchLimitFor(Number.NaN)).toBe(4);
    expect(await searchLimitFor(Number.POSITIVE_INFINITY)).toBe(4);
  });

  it("omits sameSourceNewestWins contract wording when factResolve is on but no model resolves", async () => {
    const { memory } = await seedPair();
    const agent = makeAgent();

    const skippedPack = await assembleContextPack({
      memory,
      agent,
      context: makeContext(agent),
      input: { input: QUESTION, userId: "u1" },
      options: { factResolve: true, answerFromRecalledEvidence: true },
    });
    const offPack = await assembleContextPack({
      memory,
      agent,
      context: makeContext(agent),
      input: { input: QUESTION, userId: "u1" },
      options: { answerFromRecalledEvidence: true },
    });

    expect(skippedPack.resolvedFactsSkipped).toBe("no-model");
    const withNewestWins = memoryAnswerContract("factual-recall", false, {
      sameSourceNewestWins: true,
    });
    const withoutNewestWins = memoryAnswerContract("factual-recall");
    expect(withNewestWins).not.toBe(withoutNewestWins);
    const newestOnlyLine = withNewestWins
      .split("\n")
      .find((line) => !withoutNewestWins.split("\n").includes(line));
    expect(newestOnlyLine).toBeTruthy();
    expect(skippedPack.answerPolicy).not.toContain(newestOnlyLine!);
    expect(skippedPack.answerPolicy).toBe(offPack.answerPolicy);
  });
});
