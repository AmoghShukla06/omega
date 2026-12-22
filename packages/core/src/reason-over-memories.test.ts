import { readFile } from "node:fs/promises";
import { types } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, renderContextPack } from "@omega/memory/stores";
import * as contexts from "./contexts.js";
import { assembleContextPack, createContextVersionRecord, type ContextAssemblyOptions } from "./contexts.js";
import { createOmega } from "./framework.js";
import { omegaAgentSpecSchema, validateAgentSpec } from "./schema.js";
import { validateAgainstSchema } from "./tool-contract.js";
import { functionModel } from "./testing/scripted-model.js";
import type { AgentSpec, JsonObject, MemoryQuery, MemoryRetrievalPolicy, ModelRequest, RuntimeContext } from "./types.js";

// The constant is read through the module namespace so that the OFF cases still run (and pass)
// before the option exists; the ON cases fail on the missing export or the missing line.
const LINE = "Before you answer, work out privately: the date each relevant memory refers to (use its source time, "
  + "not its write time), which conversation it comes from, and who said it. For dated changes, use the value valid at the time asked. Use the requested short form (name, date, number or list) when it fits. Keep required units, qualifiers and reasons. Do not show this reasoning.";

const timestamp = "2026-01-01T00:00:00.000Z";
const contents = ["Caroline researched adoption agencies.", "Melanie went camping."];
const supportedQuestion = "What did Caroline research?";
const unsupportedQuestion = "What did Melanie research?";
const arm = { answerFromRecalledEvidence: true, currentDate: false } as const;

// Deterministic ids, so that two runtime runs render byte-comparable prompts.
const clock = vi.hoisted(() => ({ sequence: 0 }));
vi.mock("./id.js", () => ({ createId: (prefix: string) => `${prefix}_${clock.sequence++}`, nowIso: () => "2026-01-01T00:00:00.000Z" }));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function fixture(searchContents: (query: MemoryQuery) => readonly string[] = () => contents) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(timestamp));
  const memory = new InMemoryMemoryStore({ embedder: null });
  vi.spyOn(memory, "search").mockImplementation(async (query) => searchContents(query).map((content, index) => ({
    record: { id: `fixture-${index}`, scope: "user" as const, ownerId: "user", content, tags: [], importance: 1,
      createdAt: timestamp, updatedAt: timestamp },
    score: 1 - index / 10
  })));
  return async (options: ContextAssemblyOptions | undefined, question = supportedQuestion, retrieval: MemoryRetrievalPolicy = {}) => {
    const agent: AgentSpec = { id: "reason-over-memories", name: "Reason over memories", instructions: "Answer the question.",
      model: "unused", memory: { enabled: true, scopes: ["user"], topK: 2, retrieval } };
    const context: RuntimeContext = { runId: "run", traceId: "trace", sessionId: "session", userId: "user", agent };
    const pack = await assembleContextPack({ memory, agent, context, input: { input: question, userId: "user" },
      ...(options === undefined ? {} : { options }) });
    const record = createContextVersionRecord({ pack, agent, context, capture: "rendered" });
    return { pack, record, prompt: renderContextPack(pack) };
  };
}

/** The automatic partial-answer reply (lv7 r2 item 3), read back as the bare reply it replaces (also JSON-escaped). */
const unpartial = (text: string): string => text
  .replaceAll("Answer the part the memories support and name the part they lack (\"I have X; your Y is not in memory.\"). If they support none of it, say exactly: not in memory.", "If the memories do not contain the answer, say exactly: not in memory.")
  .replaceAll("Answer the part the memories support and name the part they lack (\\\"I have X; your Y is not in memory.\\\"). If they support none of it, say exactly: not in memory.", "If the memories do not contain the answer, say exactly: not in memory.");

/** The ON policy must be the OFF policy with one reasoning line inserted and the automatic missing-fact reply selected. */
function expectOneExtraLine(off: string | undefined, on: string | undefined): void {
  expect(off).toBeTypeOf("string");
  expect(on).toBeTypeOf("string");
  const offLines = off!.split("\n");
  const onLines = unpartial(on!).replaceAll("not in memory", "no information available").split("\n");
  expect(onLines).toHaveLength(offLines.length + 1);
  const at = onLines.indexOf(LINE);
  expect(at).toBeGreaterThanOrEqual(0);
  expect(onLines.filter((line) => line === LINE)).toHaveLength(1);
  expect([...onLines.slice(0, at), ...onLines.slice(at + 1)]).toEqual(offLines);
}

describe("reasonOverMemories: OFF is byte-identical to omitted", () => {
  const variants: ReadonlyArray<readonly [string, () => ContextAssemblyOptions]> = [
    ["own false", () => ({ ...arm, reasonOverMemories: false } as ContextAssemblyOptions)],
    ["own string \"true\"", () => ({ ...arm, reasonOverMemories: "true" } as unknown as ContextAssemblyOptions)],
    ["inherited true", () => Object.assign(Object.create({ reasonOverMemories: true }) as object, arm) as ContextAssemblyOptions],
    ["own number 1", () => ({ ...arm, reasonOverMemories: 1 } as unknown as ContextAssemblyOptions)]
  ];

  for (const question of [supportedQuestion, unsupportedQuestion]) {
    for (const [name, make] of variants) {
      it(`${name} (${question}): pack, answerPolicy, rendered context and version hash equal omitted`, async () => {
        const assemble = fixture();
        const omitted = await assemble({ ...arm }, question);
        const variant = await assemble(make(), question);
        expect(variant.pack).toEqual(omitted.pack);
        expect(variant.pack.answerPolicy).toBe(omitted.pack.answerPolicy);
        expect(variant.prompt).toBe(omitted.prompt);
        expect(variant.pack.version).toEqual(omitted.pack.version);
        expect(variant.record).toEqual(omitted.record);
        expect(variant.pack.answerPolicy).not.toContain(LINE);
      });
    }
  }

  it("a throwing accessor is never invoked and equals omitted", async () => {
    const assemble = fixture();
    const getter = vi.fn(() => { throw new Error("reasonOverMemories getter ran"); });
    const omitted = await assemble({ ...arm });
    const accessor = await assemble(Object.defineProperty({ ...arm }, "reasonOverMemories", { enumerable: true, get: getter }));
    expect(getter).not.toHaveBeenCalled();
    expect(accessor.pack).toEqual(omitted.pack);
    expect(accessor.prompt).toBe(omitted.prompt);
    expect(accessor.pack.version).toEqual(omitted.pack.version);
  });

  it("an accessor that would answer true does not opt in", async () => {
    const assemble = fixture();
    const omitted = await assemble({ ...arm });
    const accessor = await assemble(Object.defineProperty({ ...arm }, "reasonOverMemories", { enumerable: true, get: () => true }));
    expect(accessor.prompt).toBe(omitted.prompt);
    expect(accessor.pack.version).toEqual(omitted.pack.version);
  });

  it("the option never reaches the store query", async () => {
    const search = vi.fn((_query: MemoryQuery) => contents);
    const assemble = fixture(search);
    await assemble({ ...arm });
    await assemble({ ...arm, reasonOverMemories: true } as ContextAssemblyOptions);
    expect(search).toHaveBeenCalledTimes(2);
    expect(search.mock.calls[1]).toEqual(search.mock.calls[0]);
    expect(JSON.stringify(search.mock.calls[1])).not.toContain("reasonOverMemories");
  });
});

describe("reasonOverMemories: ON adds exactly the hidden-reasoning line", () => {
  it("exports the pinned constant", () => {
    expect((contexts as Record<string, unknown>)["REASON_OVER_MEMORIES_LINE"]).toBe(LINE);
  });

  it("own data true with the answer arm on and supported recall: exactly one extra line, nothing else changes", async () => {
    const assemble = fixture();
    const off = await assemble({ ...arm });
    const on = await assemble({ ...arm, reasonOverMemories: true } as ContextAssemblyOptions);
    expect(off.pack.answerPolicy).toContain("answerPolicyGate: evidence");
    expectOneExtraLine(off.pack.answerPolicy, on.pack.answerPolicy);
    expect(on.pack.entries).toEqual(off.pack.entries);
    expect(on.pack.blocks).toEqual(off.pack.blocks);
    expect(on.pack.omitted).toBe(off.pack.omitted);
    expect(on.prompt).toContain(LINE);
    expect(on.record.version.answerPolicy).toBe(on.pack.answerPolicy);
    expect(on.record.rendered).toBe(on.prompt);
    // The line is part of the hashed policy, so the version id moves with it.
    expect(on.pack.version.id).not.toBe(off.pack.version.id);
  });

  it("own non-enumerable data true also opts in", async () => {
    const assemble = fixture();
    const off = await assemble({ ...arm });
    const on = await assemble(Object.defineProperty({ ...arm }, "reasonOverMemories", { value: true, enumerable: false }));
    expectOneExtraLine(off.pack.answerPolicy, on.pack.answerPolicy);
  });

  it("the line is appended once, before the recall note and the source-basis rows", async () => {
    const assemble = fixture();
    const on = await assemble({ ...arm, reasonOverMemories: true } as ContextAssemblyOptions);
    const lines = on.pack.answerPolicy!.split("\n");
    const at = lines.indexOf(LINE);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(lines.lastIndexOf(LINE)).toBe(at);
    expect(lines.findIndex((line) => line.startsWith("Source basis for selected records"))).toBeGreaterThan(at);
  });

  it("with the answer arm OFF the option changes nothing", async () => {
    const assemble = fixture();
    const omitted = await assemble({ currentDate: false });
    const on = await assemble({ currentDate: false, reasonOverMemories: true } as ContextAssemblyOptions);
    expect(on.pack).toEqual(omitted.pack);
    expect(on.prompt).toBe(omitted.prompt);
    expect(on.pack.answerPolicy).toBeUndefined();
    const offByFlag = await assemble({ ...arm, answerFromRecalledEvidence: false, reasonOverMemories: true } as ContextAssemblyOptions);
    expect(offByFlag.prompt).toBe(omitted.prompt);
  });

  it("with answerContract false the option changes nothing", async () => {
    const assemble = fixture();
    const omitted = await assemble({ ...arm, answerContract: false });
    const on = await assemble({ ...arm, answerContract: false, reasonOverMemories: true } as ContextAssemblyOptions);
    expect(on.pack).toEqual(omitted.pack);
    expect(on.pack.answerPolicy).toBeUndefined();
  });

  it("grounded-no-support keeps its rules and also carries the line (dates and speakers matter for refusing)", async () => {
    const assemble = fixture();
    const off = await assemble({ ...arm, strictAnswerSupport: true }, unsupportedQuestion);
    const on = await assemble({ ...arm, strictAnswerSupport: true, reasonOverMemories: true } as ContextAssemblyOptions, unsupportedQuestion);
    expect(off.pack.answerPolicy).toContain("answerPolicyGate: grounded-no-support");
    expect(on.pack.answerPolicy).toContain("If the memories do not contain the answer, say exactly: not in memory.");
    expectOneExtraLine(off.pack.answerPolicy, on.pack.answerPolicy);
  });

  it("a reasoned automatic zero-hit question renders a scoped abstention", async () => {
    const assemble = fixture(() => []);
    const options = arm;
    const off = await assemble({ ...options, reasonOverMemories: false }, "Where did Torvi park?");
    const on = await assemble({ ...options, reasonOverMemories: true }, "Where did Torvi park?");
    expect(on.prompt).toContain("reply exactly: not in memory");
    expect(off.prompt).not.toContain("not in memory");
    expect(on.pack.entries).toEqual(off.pack.entries);
    expect(on.pack.totalEstimatedTokens).toBe(Math.ceil(on.prompt.length / 4));
    const task = await assemble({ ...options, reasonOverMemories: true }, "Draft a packing checklist.");
    expect(task.prompt).not.toContain("not in memory");
  });

  it("an explicit factual mode keeps its restrictions on an empty advice question", async () => {
    const { pack } = await fixture(() => [])({ ...arm, reasonOverMemories: true, answerContract: "factual-recall" }, "What should I do this weekend?");
    expect(pack.answerPolicy).toContain("Do not offer speculative personal inferences or recommendations.");
    expect(pack.answerPolicy).not.toContain("reply exactly: not in memory");
  });

  it("a failed search, a hit dropped by selection, and a tight empty budget are not abstentions", async () => {
    const question = "Where did Torvi park?";
    const on = { ...arm, reasonOverMemories: true };
    const failed = await fixture(() => { throw new Error("synthetic offline store"); })(on, question);
    expect(failed.prompt).toContain("Recall was incomplete");
    const dropped = await fixture(() => ["Torvi parked at the quay."])({ ...on, maxEntries: 0 }, question);
    const tiny = await fixture(() => [])({ ...on, tokenBudget: 1 }, question);
    for (const result of [failed, dropped, tiny]) {
      expect(result.pack.entries).toHaveLength(0);
      expect(result.prompt).not.toContain("not in memory");
    }
  });

  it("the current-date prefix still precedes the policy", async () => {
    const assemble = fixture();
    const off = await assemble({ answerFromRecalledEvidence: true, currentDate: "2026-01-02" });
    const on = await assemble({ answerFromRecalledEvidence: true, currentDate: "2026-01-02", reasonOverMemories: true } as ContextAssemblyOptions);
    expect(on.pack.answerPolicy!.startsWith("Current date (UTC): 2026-01-02.\n")).toBe(true);
    expectOneExtraLine(off.pack.answerPolicy, on.pack.answerPolicy);
  });
});

// The agent spec path: the runtime assembles with no options, so only memory.retrieval can opt in.
// Read like the answer arm: an own data boolean on the assembly options wins, else own data on the retrieval policy.
// W-ON-1: the ON default recall as a store query carries it: no assembly-only key, no limit.
const ASSEMBLY_ONLY_KEYS = ["reasonOverMemories", "derivedNotes", "preferenceProfile", "jointAnswerSupport", "preferenceAnswerContract", "budgetFirstRecall", "sessionGroupedContext"];
const { limit: _profileLimit, ...profileKeys } = contexts.RUNTIME_DEFAULT_RECALL;
const STORE_PROFILE = Object.fromEntries(Object.entries(profileKeys).filter(([key]) => !ASSEMBLY_ONLY_KEYS.includes(key)));
const retrievalPolicy = (value: object) => value as MemoryRetrievalPolicy;
// sessionGroupedContext is pinned off: a non-plain (inherited-prototype) policy is not assembly-only, so it would not get the default profile that the plain policy gets.
const agentArm = { answerFromRecalledEvidence: true, sessionGroupedContext: false } as const;
// The runtime default profile turns reasonOverMemories ON, so an assembly-only policy without the key carries the line;
// an OFF baseline on the agent path is an own data false.
const agentOff = { ...agentArm, reasonOverMemories: false } as const;
const dateOff: ContextAssemblyOptions = { currentDate: false };

describe("reasonOverMemories: on the agent's memory.retrieval", () => {
  it("AGENT_OWN_DATA_TRUE_ADDS_THE_LINE: answer arm and reasonOverMemories on the retrieval policy", async () => {
    const assemble = fixture();
    const off = await assemble(dateOff, supportedQuestion, retrievalPolicy({ ...agentOff }));
    const on = await assemble(dateOff, supportedQuestion, retrievalPolicy({ ...agentArm, reasonOverMemories: true }));
    expect(off.pack.answerPolicy).toContain("answerPolicyGate: evidence");
    expectOneExtraLine(off.pack.answerPolicy, on.pack.answerPolicy);
    expect(on.pack.entries).toEqual(off.pack.entries);
    expect(on.prompt).toContain(LINE);
  });

  it("AGENT_OWN_DATA_TRUE_GROUNDED_NO_SUPPORT: the agent value also reaches the refusal contract", async () => {
    const assemble = fixture();
    const off = await assemble({ ...dateOff, strictAnswerSupport: true }, unsupportedQuestion, retrievalPolicy({ ...agentOff }));
    const on = await assemble({ ...dateOff, strictAnswerSupport: true }, unsupportedQuestion,
      retrievalPolicy({ ...agentArm, reasonOverMemories: true }));
    expect(off.pack.answerPolicy).toContain("answerPolicyGate: grounded-no-support");
    expectOneExtraLine(off.pack.answerPolicy, on.pack.answerPolicy);
  });

  it("AGENT_NON_ENUMERABLE_DATA_TRUE_ADDS_THE_LINE", async () => {
    const assemble = fixture();
    const off = await assemble(dateOff, supportedQuestion, retrievalPolicy({ ...agentOff }));
    const on = await assemble(dateOff, supportedQuestion,
      retrievalPolicy(Object.defineProperty({ ...agentArm }, "reasonOverMemories", { value: true, enumerable: false })));
    expectOneExtraLine(off.pack.answerPolicy, on.pack.answerPolicy);
  });

  it("OPTIONS_OVERRIDE_AGENT: own options false wins over agent true; options true wins over agent absent or false", async () => {
    const assemble = fixture();
    const off = await assemble(dateOff, supportedQuestion, retrievalPolicy({ ...agentOff }));
    const offWins = await assemble({ ...dateOff, reasonOverMemories: false } as ContextAssemblyOptions, supportedQuestion,
      retrievalPolicy({ ...agentArm, reasonOverMemories: true }));
    expect(offWins.pack.answerPolicy).toBe(off.pack.answerPolicy);
    expect(offWins.prompt).toBe(off.prompt);
    // Agent absent is the ON default: options true equals it.
    const overAbsent = await assemble({ ...dateOff, reasonOverMemories: true } as ContextAssemblyOptions, supportedQuestion,
      retrievalPolicy({ ...agentArm }));
    expectOneExtraLine(off.pack.answerPolicy, overAbsent.pack.answerPolicy);
    const overFalse = await assemble({ ...dateOff, reasonOverMemories: true } as ContextAssemblyOptions, supportedQuestion,
      retrievalPolicy({ ...agentArm, reasonOverMemories: false }));
    expectOneExtraLine(off.pack.answerPolicy, overFalse.pack.answerPolicy);
  });

  it("OPTIONS_INVALID_FALLS_BACK_TO_AGENT: a non-boolean or accessor option is absent, so the agent value applies", async () => {
    const assemble = fixture();
    const off = await assemble(dateOff, supportedQuestion, retrievalPolicy({ ...agentOff }));
    const getter = vi.fn(() => false);
    for (const options of [
      { ...dateOff, reasonOverMemories: "false" } as unknown as ContextAssemblyOptions,
      Object.defineProperty({ ...dateOff }, "reasonOverMemories", { enumerable: true, get: getter }) as ContextAssemblyOptions
    ]) {
      const on = await assemble(options, supportedQuestion, retrievalPolicy({ ...agentArm, reasonOverMemories: true }));
      expectOneExtraLine(off.pack.answerPolicy, on.pack.answerPolicy);
    }
    expect(getter).not.toHaveBeenCalled();
  });

  it("AGENT_WITHOUT_ANSWER_ARM_CHANGES_NOTHING: reasonOverMemories alone never enables the arm or the contract", async () => {
    const assemble = fixture();
    // W-ON-1: the answer arm is ON by default, so an assembly-only policy with only reasonOverMemories gets the default arm,
    // and the "never enables" intent is pinned with an own data false on the arm.
    const omitted = await assemble(dateOff, supportedQuestion, retrievalPolicy({ answerFromRecalledEvidence: false }));
    expect(omitted.pack.answerPolicy).toBeUndefined();
    const defaulted = await assemble(dateOff, supportedQuestion, retrievalPolicy({ reasonOverMemories: true }));
    expect(defaulted.pack.answerPolicy).toEqual(expect.any(String));
    const on = await assemble(dateOff, supportedQuestion, retrievalPolicy({ answerFromRecalledEvidence: false, reasonOverMemories: true }));
    expect(on.pack.answerPolicy).toBeUndefined();
    expect(on.prompt).toBe(omitted.prompt);
  });

  const agentNotOwnTrue: ReadonlyArray<readonly [string, (getter: () => unknown) => object]> = [
    ["own false", () => ({ ...agentArm, reasonOverMemories: false })],
    ["own string \"true\"", () => ({ ...agentArm, reasonOverMemories: "true" })],
    ["own number 1", () => ({ ...agentArm, reasonOverMemories: 1 })],
    ["own null", () => ({ ...agentArm, reasonOverMemories: null })],
    ["inherited true", () => Object.assign(Object.create({ reasonOverMemories: true }) as object, agentArm)],
    ["accessor", (getter) => Object.defineProperty({ ...agentArm }, "reasonOverMemories", { enumerable: true, get: getter })]
  ];
  for (const [name, make] of agentNotOwnTrue) {
    // Own false is OFF; a policy with a non-plain prototype is a ranking policy, which gets no default profile, so it is OFF too.
    // Any other shape is not an own data value on a plain assembly-only policy, so the runtime default profile (ON) applies.
    const isOff = name === "own false" || name.startsWith("inherited");
    it(isOff ? `AGENT_OFF_${name}: no line and the accessor is never invoked`
      : `AGENT_DEFAULT_${name}: not own data, so the ON default applies and the accessor is never invoked`, async () => {
      const assemble = fixture();
      const getter = vi.fn(() => false);
      const expected = await assemble(dateOff, supportedQuestion, retrievalPolicy(isOff ? { ...agentOff } : { ...agentArm }));
      const variant = await assemble(dateOff, supportedQuestion, retrievalPolicy(make(getter)));
      expect(variant.pack.answerPolicy).toBe(expected.pack.answerPolicy);
      expect(variant.prompt).toBe(expected.prompt);
      if (isOff) expect(variant.pack.answerPolicy).not.toContain(LINE);
      else expect(variant.pack.answerPolicy).toContain(LINE);
      expect(getter).not.toHaveBeenCalled();
    });
  }
});

describe("reasonOverMemories: an assembly-only retrieval key that never reaches the store", () => {
  async function recalled(retrieval: object, options?: ContextAssemblyOptions) {
    const memory = new InMemoryMemoryStore({ embedder: null });
    const search = vi.spyOn(memory, "search").mockResolvedValue([]);
    const agent: AgentSpec = { id: "rom-keys", name: "ROM keys", instructions: "Answer.", model: "unused",
      memory: { enabled: true, scopes: ["user"], retrieval: retrievalPolicy(retrieval) } };
    await assembleContextPack({ memory, agent, context: { runId: "r", traceId: "t", sessionId: "s", agent },
      input: { input: "recall the orchard plan", userId: "user" }, ...(options === undefined ? {} : { options }) });
    expect(search).toHaveBeenCalledTimes(1);
    return search.mock.calls[0]![0];
  }

  it("ASSEMBLY_ONLY_KEEPS_RTL2: a plain policy of only assembly keys including reasonOverMemories keeps hybrid, gistRescue and limit 10", async () => {
    const rtl2 = STORE_PROFILE; // W-ON-1: the default profile, as a store query carries it
    for (const [retrieval, expected] of [
      [{ reasonOverMemories: true }, rtl2],
      [{ reasonOverMemories: false }, rtl2],
      [{ answerFromRecalledEvidence: true, reasonOverMemories: true }, rtl2],
      [{ answerFromRecalledEvidence: true, strictAnswerSupport: true, budgetFirstRecall: false, reasonOverMemories: true },
        rtl2],
      [Object.create(null, { reasonOverMemories: { value: true, enumerable: true } }) as object, rtl2]
    ] as const) {
      const query = await recalled(retrieval);
      expect(query.retrieval).toStrictEqual(expected);
      expect(query.limit).toBe(12);
    }
  });

  it("ASSEMBLY_ONLY_ACCESSOR_KEY: an accessor reasonOverMemories counts by key only and its getter never runs", async () => {
    const getter = vi.fn(() => { throw new Error("reasonOverMemories getter ran"); });
    const query = await recalled(Object.defineProperty({ ...agentArm }, "reasonOverMemories", { enumerable: true, get: getter }));
    expect(query.retrieval).toStrictEqual(STORE_PROFILE); // W-ON-1: the default profile already carries the ON arm
    expect(query.limit).toBe(12);
    expect(getter).not.toHaveBeenCalled();
  });

  it("EXPLICIT_POLICY_MASKS_IT: a ranking policy keeps its keys but never forwards reasonOverMemories", async () => {
    for (const [retrieval, options, expected] of [
      [{ mode: "keyword", reasonOverMemories: true }, undefined, { mode: "keyword" }],
      [{ mode: "keyword", answerFromRecalledEvidence: true, reasonOverMemories: true }, undefined,
        { mode: "keyword", answerFromRecalledEvidence: true }],
      [{ mode: "keyword", reasonOverMemories: true, strictAnswerSupport: true, budgetFirstRecall: false }, undefined, { mode: "keyword" }],
      [{ mode: "keyword", reasonOverMemories: true, strictAnswerSupport: false }, undefined, { mode: "keyword" }],
      // With an options answer override the policy is copied (the withAnswerFlag path).
      [{ mode: "keyword", reasonOverMemories: true }, { answerFromRecalledEvidence: true }, { mode: "keyword", answerFromRecalledEvidence: true }],
      [{ mode: "keyword", reasonOverMemories: true }, { answerFromRecalledEvidence: false }, { mode: "keyword", answerFromRecalledEvidence: false }]
    ] as const) {
      const query = await recalled(retrieval, options as ContextAssemblyOptions | undefined);
      expect(query.retrieval).toStrictEqual(expected);
      expect(Object.hasOwn(query.retrieval!, "reasonOverMemories")).toBe(false);
      expect(query.limit).toBe(8);
    }
  });

  it("EXPLICIT_POLICY_MASKS_ACCESSOR: an accessor reasonOverMemories on a ranking policy is dropped without a read", async () => {
    const getter = vi.fn(() => { throw new Error("reasonOverMemories getter ran"); });
    const deferredAnswer = vi.fn(() => true);
    for (const retrieval of [
      Object.defineProperty({ mode: "keyword" }, "reasonOverMemories", { enumerable: true, get: getter }),
      // An accessor answer flag takes the deferring withAnswerFlag copy; reasonOverMemories is still dropped.
      Object.defineProperties({ mode: "keyword" }, {
        answerFromRecalledEvidence: { enumerable: true, get: deferredAnswer },
        reasonOverMemories: { enumerable: true, get: getter }
      })
    ]) {
      const query = await recalled(retrieval);
      expect(Object.hasOwn(query.retrieval!, "reasonOverMemories")).toBe(false);
      expect(query.retrieval!.mode).toBe("keyword");
    }
    expect(getter).not.toHaveBeenCalled();
    expect(deferredAnswer).not.toHaveBeenCalled();
  });
  it("EXPLICIT_POLICY_MASK_STAYS_PLAIN: with an unrelated accessor, the masked query is a plain object, not a Proxy", async () => {
    const mode = vi.fn(() => "keyword");
    const query = await recalled(Object.defineProperty({ predicatePairRecall: true, reasonOverMemories: false }, "mode",
      { enumerable: true, configurable: true, get: mode }));
    expect(types.isProxy(query.retrieval)).toBe(false);
    expect(Object.hasOwn(query.retrieval!, "reasonOverMemories")).toBe(false);
    expect(Object.getOwnPropertyDescriptor(query.retrieval!, "predicatePairRecall")).toEqual(
      { value: true, enumerable: true, writable: true, configurable: true });
    expect(mode).not.toHaveBeenCalled();
    expect(query.retrieval!.mode).toBe("keyword");
  });

  it("EXPLICIT_POLICY_MASKS_CLASS_INSTANCE: an exotic policy never shows reasonOverMemories to the store", async () => {
    class Policy { mode = "keyword" as const; reasonOverMemories = true; get gistRescue(): boolean { return this.mode === "keyword"; } }
    const query = await recalled(new Policy());
    expect(Object.hasOwn(query.retrieval!, "reasonOverMemories")).toBe(false);
    expect(Reflect.get(query.retrieval!, "reasonOverMemories")).toBeUndefined();
    expect(query.retrieval!.mode).toBe("keyword");
    expect(query.retrieval!.gistRescue).toBe(true);
  });
});

describe("reasonOverMemories: runtime path (createOmega, the agent spec alone)", () => {
  // One seeded store for every run of a test: record ids are random per store, and the runs write nothing.
  async function runtime() {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(timestamp));
    const memory = new InMemoryMemoryStore({ embedder: null });
    await memory.put({ scope: "user", ownerId: "user", content: contents[0]!, importance: 1, tags: [] });
    const search = vi.spyOn(memory, "search");
    return async (retrieval: object) => {
      clock.sequence = 0;
      search.mockClear();
      const requests: ModelRequest[] = [];
      const host = functionModel({ id: "host", respond: (request) => { requests.push(request); return "Adoption agencies."; } });
      const agent: AgentSpec = { id: "rom-runtime", name: "ROM runtime", instructions: "Answer the question.", model: "host",
        memory: { enabled: true, scopes: ["user"], topK: 2, writeUserMessages: false, writeAssistantMessages: false,
          retrieval: retrievalPolicy(retrieval) } };
      const app = createOmega({ providers: [host], memory, agents: [agent], defaultAgent: agent.id });
      await app.run(supportedQuestion, { userId: "user", sessionId: "session" });
      expect(requests).toHaveLength(1);
      const system = requests[0]!.messages.filter((message) => message.role === "system").map((message) => JSON.stringify(message.content));
      return { system: system.join("\n"), queries: search.mock.calls.map(([query]) => query) };
    };
  }

  it("RUNTIME_AGENT_SPEC_REACHES_THE_SYSTEM_MESSAGE: ON adds the line; false is byte-identical to omitted", async () => {
    // answerTimeSelection: false keeps the single model call the answer turn (no selector call).
    const policy = { answerFromRecalledEvidence: true, answerTimeSelection: false };
    const systemMessages = await runtime();
    const omitted = await systemMessages({ ...policy });
    const off = await systemMessages({ ...policy, reasonOverMemories: false });
    const on = await systemMessages({ ...policy, reasonOverMemories: true });
    expect(omitted.system).toContain("Memory answer contract");
    expect(omitted.system).not.toContain(LINE);
    expect(off.system).toBe(omitted.system);
    expect(on.system).toContain(LINE);
    expect(unpartial(on.system.replace(`${LINE}\\n`, "")).replaceAll("not in memory", "no information available")).toBe(omitted.system);
    // The store query is the same in all three runs and never carries the key.
    expect(on.queries).toStrictEqual(omitted.queries);
    expect(off.queries).toStrictEqual(omitted.queries);
    expect(JSON.stringify(on.queries)).not.toContain("reasonOverMemories");
  });

  it("RUNTIME_AGENT_WITHOUT_IT_IS_UNCHANGED: no retrieval key, no line", async () => {
    const plain = await (await runtime())({ answerTimeSelection: false });
    expect(plain.system).not.toContain(LINE);
    expect(plain.system).not.toContain("Memory answer contract");
  });
});

// The gated mode: "question-type" adds the line iff the frozen question-type route (temporal > aggregate > as-of)
// sends the recall query to the reasoning step. Routed it is byte-identical to true; unrouted, to omitted.
const routedQuestions = ["When did I move to Lisbon?", "Which cities have I visited?"] as const;
const unroutedQuestion = "What is my dog's name?";
const questionType = "question-type";

describe("reasonOverMemories: \"question-type\" gates the line on the frozen question route", () => {
  for (const question of routedQuestions) {
    it(`QT_ROUTED_OPTIONS_EQUALS_TRUE (${question}): pack, policy, prompt and version equal own true`, async () => {
      const assemble = fixture();
      const on = await assemble({ ...arm, reasonOverMemories: true } as ContextAssemblyOptions, question);
      const gated = await assemble({ ...arm, reasonOverMemories: questionType } as unknown as ContextAssemblyOptions, question);
      expect(on.pack.answerPolicy).toContain(LINE);
      expect(gated.pack).toEqual(on.pack);
      expect(gated.pack.answerPolicy).toBe(on.pack.answerPolicy);
      expect(gated.prompt).toBe(on.prompt);
      expect(gated.pack.version).toEqual(on.pack.version);
      expect(gated.record).toEqual(on.record);
    });

    it(`QT_ROUTED_AGENT_EQUALS_TRUE (${question}): on memory.retrieval it equals own true there`, async () => {
      const assemble = fixture();
      const on = await assemble(dateOff, question, retrievalPolicy({ ...agentArm, reasonOverMemories: true }));
      const gated = await assemble(dateOff, question, retrievalPolicy({ ...agentArm, reasonOverMemories: questionType }));
      expect(on.prompt).toContain(LINE);
      expect(gated.pack.answerPolicy).toBe(on.pack.answerPolicy);
      expect(gated.prompt).toBe(on.prompt);
      expect(gated.pack.version).toEqual(on.pack.version);
    });
  }

  it("QT_UNROUTED_EQUALS_OMITTED: an unrouted question is byte-identical to omitted (options and agent)", async () => {
    const assemble = fixture();
    const omitted = await assemble({ ...arm }, unroutedQuestion);
    const gated = await assemble({ ...arm, reasonOverMemories: questionType } as unknown as ContextAssemblyOptions, unroutedQuestion);
    expect(gated.pack).toEqual(omitted.pack);
    expect(gated.prompt).toBe(omitted.prompt);
    expect(gated.pack.version).toEqual(omitted.pack.version);
    expect(gated.record).toEqual(omitted.record);
    // On the agent path omitted is the ON default; an unrouted "question-type" equals own false.
    const agentOmitted = await assemble(dateOff, unroutedQuestion, retrievalPolicy({ ...agentOff }));
    const agentGated = await assemble(dateOff, unroutedQuestion, retrievalPolicy({ ...agentArm, reasonOverMemories: questionType }));
    expect(agentGated.prompt).toBe(agentOmitted.prompt);
    expect(agentGated.pack.version).toEqual(agentOmitted.pack.version);
  });

  it("QT_OPTIONS_OVERRIDE_AGENT: options \"question-type\" beats agent true on an unrouted question; options false beats agent \"question-type\"", async () => {
    const assemble = fixture();
    const omitted = await assemble(dateOff, unroutedQuestion, retrievalPolicy({ ...agentOff }));
    const gatedWins = await assemble({ ...dateOff, reasonOverMemories: questionType } as unknown as ContextAssemblyOptions, unroutedQuestion,
      retrievalPolicy({ ...agentArm, reasonOverMemories: true }));
    expect(gatedWins.prompt).toBe(omitted.prompt);
    const routedOff = await assemble(dateOff, routedQuestions[0], retrievalPolicy({ ...agentOff }));
    const falseWins = await assemble({ ...dateOff, reasonOverMemories: false } as ContextAssemblyOptions, routedQuestions[0],
      retrievalPolicy({ ...agentArm, reasonOverMemories: questionType }));
    expect(falseWins.prompt).toBe(routedOff.prompt);
  });

  const offShapes: ReadonlyArray<readonly [string, (getter: () => unknown) => object]> = [
    ["own \"yes\"", () => ({ reasonOverMemories: "yes" })],
    ["own \"Question-Type\"", () => ({ reasonOverMemories: "Question-Type" })],
    ["own \" question-type\"", () => ({ reasonOverMemories: " question-type" })],
    ["own number 1", () => ({ reasonOverMemories: 1 })],
    ["own object", () => ({ reasonOverMemories: { mode: questionType } })],
    ["own String object", () => ({ reasonOverMemories: new String(questionType) })],
    ["inherited \"question-type\"", () => Object.create({ reasonOverMemories: questionType }) as object],
    ["accessor \"question-type\"", (getter) => Object.defineProperty({}, "reasonOverMemories", { enumerable: true, get: getter })]
  ];
  for (const [name, make] of offShapes) {
    for (const where of ["options", "agent"] as const) {
      // On the agent path a plain assembly-only policy gets the ON default; an inherited shape is a ranking policy and stays OFF.
      const offLike = where === "options" || name.startsWith("inherited");
      const title = offLike ? `QT_OFF_${where}_${name}: a routed question stays byte-identical to omitted and no accessor runs`
        : `QT_DEFAULT_${where}_${name}: a routed question equals omitted (the ON default) and no accessor runs`;
      it(title, async () => {
        const assemble = fixture();
        const getter = vi.fn(() => questionType);
        const question = routedQuestions[0];
        const omitted = where === "options" ? await assemble({ ...arm }, question)
          : await assemble(dateOff, question, retrievalPolicy(offLike ? { ...agentOff } : { ...agentArm }));
        const variant = where === "options"
          ? await assemble(Object.assign(make(getter), arm) as ContextAssemblyOptions, question)
          : await assemble(dateOff, question, retrievalPolicy(Object.assign(make(getter), agentArm)));
        expect(variant.pack.answerPolicy).toBe(omitted.pack.answerPolicy);
        expect(variant.prompt).toBe(omitted.prompt);
        expect(variant.pack.version).toEqual(omitted.pack.version);
        if (offLike) expect(variant.pack.answerPolicy ?? "").not.toContain(LINE);
        else expect(variant.pack.answerPolicy).toContain(LINE);
        expect(getter).not.toHaveBeenCalled();
      });
    }
  }

  it("QT_NEVER_REACHES_THE_STORE: the string value is masked from every store query, like true", async () => {
    for (const question of [routedQuestions[0], unroutedQuestion]) {
      const search = vi.fn((_query: MemoryQuery) => contents);
      const assemble = fixture(search);
      await assemble({ ...arm }, question);
      await assemble({ ...arm, reasonOverMemories: questionType } as unknown as ContextAssemblyOptions, question);
      await assemble(dateOff, question, retrievalPolicy({ ...agentArm, reasonOverMemories: questionType }));
      await assemble(dateOff, question, retrievalPolicy({ mode: "keyword", ...agentArm, reasonOverMemories: questionType }));
      expect(search).toHaveBeenCalledTimes(4);
      expect(search.mock.calls[1]).toEqual(search.mock.calls[0]);
      const agentQuery = search.mock.calls[2]![0];
      expect(agentQuery.retrieval).toStrictEqual(STORE_PROFILE); // W-ON-1: the default profile already carries the ON arm
      // topK 2 from the fixture: the assembly-only policy keeps the RTL2 ranking keys, and topK sets the limit.
      expect(agentQuery.limit).toBe(2);
      expect(search.mock.calls[3]![0].retrieval).toStrictEqual({ mode: "keyword", answerFromRecalledEvidence: true });
      expect(JSON.stringify(search.mock.calls)).not.toContain("reasonOverMemories");
      expect(JSON.stringify(search.mock.calls)).not.toContain(questionType);
    }
  });

  it("QT_RUNTIME_AGENT_SPEC: createOmega + app.run with only the agent spec; routed equals true, unrouted equals omitted", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(timestamp));
    const memory = new InMemoryMemoryStore({ embedder: null });
    await memory.put({ scope: "user", ownerId: "user", content: "I moved to Lisbon in 2023 and my dog is called Rex.", importance: 1, tags: [] });
    const search = vi.spyOn(memory, "search");
    const run = async (retrieval: object, question: string) => {
      clock.sequence = 0;
      search.mockClear();
      const requests: ModelRequest[] = [];
      const host = functionModel({ id: "host", respond: (request) => { requests.push(request); return "Lisbon."; } });
      const agent: AgentSpec = { id: "romq-runtime", name: "ROMQ runtime", instructions: "Answer the question.", model: "host",
        memory: { enabled: true, scopes: ["user"], topK: 2, writeUserMessages: false, writeAssistantMessages: false,
          retrieval: retrievalPolicy(retrieval) } };
      const app = createOmega({ providers: [host], memory, agents: [agent], defaultAgent: agent.id });
      await app.run(question, { userId: "user", sessionId: "session" });
      expect(requests).toHaveLength(1);
      const system = requests[0]!.messages.filter((message) => message.role === "system").map((message) => JSON.stringify(message.content));
      return { system: system.join("\n"), queries: search.mock.calls.map(([query]) => query) };
    };
    const policy = { answerFromRecalledEvidence: true, answerTimeSelection: false };
    for (const question of routedQuestions) {
      const on = await run({ ...policy, reasonOverMemories: true }, question);
      const gated = await run({ ...policy, reasonOverMemories: questionType }, question);
      expect(on.system).toContain(LINE);
      expect(gated.system).toBe(on.system);
      expect(gated.queries).toStrictEqual(on.queries);
    }
    const omitted = await run({ ...policy }, unroutedQuestion);
    const gated = await run({ ...policy, reasonOverMemories: questionType }, unroutedQuestion);
    expect(omitted.system).toContain("Memory answer contract");
    expect(gated.system).toBe(omitted.system);
    expect(gated.queries).toStrictEqual(omitted.queries);
    expect(JSON.stringify(gated.queries)).not.toContain("reasonOverMemories");
  });

  it("QT_SCHEMA: the agent-spec schema accepts \"question-type\" and booleans, and rejects any other string", async () => {
    const defs = omegaAgentSpecSchema.$defs as unknown as Record<string, JsonObject>;
    const check = (value: unknown) => validateAgainstSchema({ reasonOverMemories: value } as JsonObject, defs["MemoryRetrievalPolicy"]!);
    for (const value of [questionType, true, false]) expect(check(value)).toEqual({ valid: true, errors: [] });
    for (const value of ["yes", "Question-Type", "always", 1]) {
      const result = check(value);
      expect(result.valid).toBe(false);
      expect(result.errors.every((error) => error.path.includes("reasonOverMemories"))).toBe(true);
    }
    expect(validateAgentSpec({ id: "a", name: "A", instructions: "x", model: "echo", tools: [],
      memory: { enabled: true, scopes: ["user"], retrieval: { reasonOverMemories: questionType } } })).toEqual({ ok: true, issues: [] });
    // The published JSON Schema carries the same property.
    const published = JSON.parse(await readFile(new URL("../../../schemas/agent-spec.schema.json", import.meta.url), "utf8")) as
      { $defs: Record<string, { properties: Record<string, unknown> }> };
    expect(published.$defs["MemoryRetrievalPolicy"]!.properties["reasonOverMemories"])
      .toEqual((defs["MemoryRetrievalPolicy"]!["properties"] as Record<string, unknown>)["reasonOverMemories"]);
    expect(JSON.stringify(published.$defs["MemoryRetrievalPolicy"]!.properties["reasonOverMemories"])).toContain(questionType);
  });

  it("QT_ROUTE_ON_THE_MAIN_ENTRY: the route function is a product export of @omega/memory", async () => {
    const main = await import("@omega/memory") as Record<string, unknown>;
    const route = main["memoryQuestionReasoningRoute"] as ((question: string) => { routed: boolean; rule: string }) | undefined;
    expect(route).toBeTypeOf("function");
    expect(route!(routedQuestions[0])).toEqual({ routed: true, rule: "temporal" });
    expect(route!(routedQuestions[1]).routed).toBe(true);
    expect(route!(unroutedQuestion)).toEqual({ routed: false, rule: "none" });
  });
});
