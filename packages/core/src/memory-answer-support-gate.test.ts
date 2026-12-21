import { afterEach, describe, expect, it, vi } from "vitest";
import { contextPackVersionToJson, createContextPackVersion, InMemoryMemoryStore, renderContextPack } from "@omega/memory/stores";
import { memoryAnswerContract, memoryRecallEvidenceNote, type MemoryAnswerMode } from "@omega/memory/machinery";
import { assembleContextPack, assembleRepairedContextPack, createContextVersionRecord, REASON_OVER_MEMORIES_LINE, type ContextAssemblyOptions, type ContextRepairPolicyResolution, type MemoryRecallDetail } from "./contexts.js";
import { memoryTools } from "./memory-tools.js";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelRequest, RuntimeContext, ToolExecutionContext } from "./types.js";

const clock = vi.hoisted(() => ({ sequence: 0 }));
vi.mock("./id.js", () => ({ createId: (prefix: string) => `${prefix}_${clock.sequence++}`, nowIso: () => "2026-01-01T00:00:00.000Z" }));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
const refusal = "If the memories do not contain the answer, say exactly: not in memory.";
const spec: AgentSpec = { id: "support-gate", name: "Support gate", instructions: "Answer the live question.", model: "capture",
  memory: { enabled: true, scopes: ["user"], topK: 2, writeUserMessages: false, writeAssistantMessages: false } };
const context: RuntimeContext = { runId: "run", traceId: "trace", agent: spec, sessionId: "session", userId: "ari" };
const on: ContextAssemblyOptions = { answerFromRecalledEvidence: true, currentDate: false };
const question = "Where did Morgan study?";

async function fixture() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  const memory = new InMemoryMemoryStore({ embedder: null });
  const unrelated = await memory.put({ scope: "user", ownerId: "ari", content: "Ari studied physics in Paris.", importance: 0.8, tags: [] });
  const supported = await memory.put({ scope: "user", ownerId: "ari", content: "Morgan studied physics in London.", importance: 0.7, tags: [] });
  const hits = [unrelated, supported].map((record, index) => ({ record, score: 1 - index / 10, reason: "fixture recall" }));
  const search = vi.spyOn(memory, "search").mockResolvedValue(hits);
  return { memory, hits, search, request: { memory, agent: spec, context, input: { input: question, userId: "ari" } } };
}

function invalidOptions(): object[] {
  return [{}, { answerFromRecalledEvidence: false }, { answerFromRecalledEvidence: "true" }, { answerFromRecalledEvidence: 1 },
    { answerFromRecalledEvidence: null }, Object.create({ answerFromRecalledEvidence: true }),
    Object.defineProperty({}, "answerFromRecalledEvidence", { enumerable: true, get: () => true }),
    Object.defineProperty({}, "answerFromRecalledEvidence", { enumerable: true, get: () => { throw new Error("opt-in getter ran"); } })];
}

function expectGrounded(policy: string | undefined, expectedRefusal = refusal) {
  expect(policy).toContain("answerPolicyGate: grounded-no-support");
  expect(policy).toContain(expectedRefusal);
  expect(policy).not.toContain("For a supported inference or recommendation");
  expect(policy).not.toContain("Mode: question-sensitive");
  expect(policy).not.toContain("evidence-first");
}

// The spec has no retrieval policy, so the runtime default recall applies, and it reasons over memories (the hidden-reasoning line).
function emptyPolicy(mode: MemoryAnswerMode = "question-sensitive", failed = false): string {
  return [memoryAnswerContract(mode), REASON_OVER_MEMORIES_LINE, failed
    ? "Recall was incomplete because a search failed; do not infer absence from this recall."
    : memoryRecallEvidenceNote(false),
  "Source basis for selected records (bounded metadata, not additional memories; omitted basis stays unknown):"].join("\n");
}

describe("product answer subject support gate", () => {
  it("OFF_PACK_AND_TRACE_UNCHANGED: omitted, false, inherited, accessor and invalid opt-ins preserve all bytes", async () => {
    const { memory, request } = await fixture();
    const before = JSON.stringify(await memory.list());
    const snapshot = async (options?: ContextAssemblyOptions) => {
      const events: MemoryRecallDetail[] = [];
      const pack = await assembleContextPack({ ...request, ...(options === undefined ? {} : { options }), onRecalled: (detail) => events.push(detail) });
      return JSON.stringify({ pack, prompt: renderContextPack(pack), events, store: await memory.list() });
    };
    const baseline = await snapshot();
    // W-ON-1: the arm is ON by default; an own data false is the OFF pin, every ignored (inherited, accessor, non-boolean) value is the default.
    const optOut = await snapshot({ answerFromRecalledEvidence: false });
    for (const options of invalidOptions()) {
      const ownFalse = Object.getOwnPropertyDescriptor(options, "answerFromRecalledEvidence")?.value === false;
      expect(await snapshot(options)).toBe(ownFalse ? optOut : baseline);
    }
    const run = async (retrieval?: object) => {
      clock.sequence = 0;
      const trace = new InMemoryTraceSink();
      const requests: ModelRequest[] = [];
      const agent: AgentSpec = { ...spec, memory: { ...spec.memory!, ...(retrieval === undefined ? {} : { retrieval }) } };
      const providers = new ProviderRegistry().register({ id: "capture", supports: ["text"], generate: async (request: ModelRequest) => { requests.push(request); return { content: "no information available" }; } });
      await new OmegaRuntime({ providers, memory, trace }).run(agent, { input: question, userId: "ari", sessionId: "session" });
      return JSON.stringify({ events: trace.events, messages: requests.map((request) => request.messages), store: await memory.list() });
    };
    // A plain policy whose only own key is the opt-in keeps the runtime default, so compare it with retrieval omitted;
    // any other policy is explicit, so compare it under the same recall: the omitted opt-in, `retrieval: {}`.
    const runtimeBaseline = await run({});
    const runtimeDefault = await run();
    const optInOnly = (policy: object) => Object.getPrototypeOf(policy) === Object.prototype && Reflect.ownKeys(policy).length > 0;
    // W-ON-1: an own data false opts out of the arm only (it keeps the default recall), so compare it with its own pin.
    const runtimeOptOut = await run({ answerFromRecalledEvidence: false });
    const ownFalse = (policy: object) => Object.getOwnPropertyDescriptor(policy, "answerFromRecalledEvidence")?.value === false;
    for (const policy of invalidOptions()) expect(await run(policy)).toBe(ownFalse(policy) ? runtimeOptOut : optInOnly(policy) ? runtimeDefault : runtimeBaseline);
    expect(JSON.stringify(await memory.list())).toBe(before);
  });

  it("OFF_PACK_AND_TRACE_UNCHANGED_RUNTIME_DEFAULT: omitted retrieval (RTL2 hybrid default) adds no answer gate", async () => {
    const { memory } = await fixture();
    const run = async (retrieval?: object) => {
      clock.sequence = 0;
      const trace = new InMemoryTraceSink();
      const requests: ModelRequest[] = [];
      const agent: AgentSpec = { ...spec, memory: { ...spec.memory!, ...(retrieval === undefined ? {} : { retrieval }) } };
      const providers = new ProviderRegistry().register({ id: "capture", supports: ["text"], generate: async (request: ModelRequest) => { requests.push(request); return { content: "no information available" }; } });
      await new OmegaRuntime({ providers, memory, trace }).run(agent, { input: question, userId: "ari", sessionId: "session" });
      return { events: trace.events, messages: requests.map((request) => request.messages), store: await memory.list() };
    };
    // W-ON-1: omitted retrieval now enables the answer arm, so the default-recall comparison pins the arm and session grouping off with own data false.
    const explicit = await run({}), defaulted = await run({ answerFromRecalledEvidence: false, sessionGroupedContext: false });
    const recalled = (events: typeof explicit.events) => events.find((event) => event.kind === "memory.recalled")!.data as { mode?: unknown };
    expect(recalled(explicit.events).mode).toBe("keyword");
    expect(recalled(defaulted.events).mode).toBe("hybrid");
    // Only the recall mode differs: the same prompt bytes, store and trace, with no grounded answer gate.
    expect(JSON.stringify(defaulted.messages)).toBe(JSON.stringify(explicit.messages));
    expect(JSON.stringify(defaulted.messages)).not.toContain("answerPolicyGate");
    expect(JSON.stringify(defaulted.store)).toBe(JSON.stringify(explicit.store));
    expect(JSON.stringify(defaulted.events).replace('"mode":"hybrid"', '"mode":"keyword"')).toBe(JSON.stringify(explicit.events));
  });

  it("ON_UNSUPPORTED_SUBJECT_USES_GROUNDED_CONTRACT: only the admitted window counts, not full recall or blocks", async () => {
    const { memory, request, hits } = await fixture();
    const block = await memory.createBlock({ label: "Background", content: hits[1]!.record.content, scope: "user", ownerId: "ari", agentIds: [spec.id], readOnly: true });
    const agent = { ...spec, memory: { ...spec.memory!, sharedBlockIds: [block.id] } };
    const off = await assembleContextPack({ ...request, agent, options: { ...on, maxEntries: 1, answerContract: false } });
    const pack = await assembleContextPack({ ...request, agent, options: { ...on, maxEntries: 1 } });
    expectGrounded(pack.answerPolicy);
    expect(pack.entries).toEqual(off.entries);
    expect(pack.blocks).toEqual(off.blocks);
    expect(pack.version.refs).toEqual(off.version.refs);
    expect(pack.omitted).toBe(1);
    expect(pack.version.answerPolicy).toBe(pack.answerPolicy);
    expect(contextPackVersionToJson(pack.version).answerPolicy).toBe(pack.answerPolicy);
    expect(pack.version).toEqual(createContextPackVersion(pack));
    expect(pack.version.id).not.toBe(off.version.id);
    // The omitted-memories notice is outside the budget: the reported size leaves it out.
    expect(pack.totalEstimatedTokens).toBe(Math.ceil(renderContextPack({ ...pack, omitted: 0 }).length / 4));
  });

  it("EMPTY_BLOCK_ONLY_PRESERVES_BASE_POLICY: strict-budget blocks do not enable the gate", async () => {
    const { memory, request, hits } = await fixture();
    const block = await memory.createBlock({ label: "Background", content: hits[1]!.record.content, scope: "user", ownerId: "ari", agentIds: [spec.id], readOnly: true });
    const agent = { ...spec, memory: { ...spec.memory!, sharedBlockIds: [block.id] } };
    const options = { ...on, tokenBudget: 1, strictBudget: true };
    const off = await assembleContextPack({ ...request, agent, options: { ...options, answerContract: false } });
    const pack = await assembleContextPack({ ...request, agent, options });
    expect(pack.entries).toEqual([]);
    expect(pack.blocks).toEqual(off.blocks);
    expect(pack.version.refs).toEqual(off.version.refs);
    expect(pack.omitted).toBe(2);
    expect(pack.answerPolicy).toBe(emptyPolicy());
    expect(renderContextPack(pack)).toBe(renderContextPack({ ...off, answerPolicy: emptyPolicy() }));
    expect(pack.version).toEqual(createContextPackVersion(pack));
    // The omitted-memories notice is outside the budget: the reported size leaves it out.
    expect(pack.totalEstimatedTokens).toBe(Math.ceil(renderContextPack({ ...pack, omitted: 0 }).length / 4));
    expect(pack.overflowTokens).toBe(pack.totalEstimatedTokens - 1);
  });

  it.each([
    { name: "successful empty recall with reasoning disabled", options: { reasonOverMemories: false } },
    { name: "zero token budget", options: { tokenBudget: 0, strictBudget: true } },
    { name: "strict budget excludes all records", options: { strictBudget: true, tokenBudget: 1 } },
    { name: "zero entry limit", options: { maxEntries: 0 } }
  ])("EMPTY_AUTOMATIC_PRESERVES_BASE_BYTES: $name", async ({ name, options }) => {
    const { request, search } = await fixture();
    if (name === "successful empty recall with reasoning disabled") search.mockResolvedValue([]);
    const baseline = await assembleContextPack({ ...request, options: { ...on, ...options, answerContract: false } });
    const pack = await assembleContextPack({ ...request, options: { ...on, ...options } });
    expect(pack.entries).toEqual([]);
    expect(pack.answerPolicy).toBeUndefined();
    expect(pack.version.answerPolicy).toBeUndefined();
    // The budget dropped every record, so the context still says so (outside the budget). Without a budget (an entry limit) nothing was omitted due to budget.
    expect(renderContextPack(pack)).toBe(options.tokenBudget === undefined || pack.omitted === 0 ? "" : `Memory context:\nOmitted memories due to budget: ${pack.omitted}`);
    if (options.tokenBudget !== undefined) expect(pack.omitted).toBe(2);
    expect(pack.totalEstimatedTokens).toBe(0);
    expect(pack.overflowTokens).toBe(0);
    expect(JSON.stringify(pack)).toBe(JSON.stringify(baseline));
  });

  it("EMPTY_FAILED_RECALL_PRESERVES_BASE_POLICY: automatic failure does not enable the gate", async () => {
    const { request, search } = await fixture();
    search.mockRejectedValueOnce(new Error("fixture failure"));
    const pack = await assembleContextPack({ ...request, options: on });
    const policy = emptyPolicy("question-sensitive", true);
    expect(pack.entries).toEqual([]);
    expect(pack.answerPolicy).toBe(policy);
    expect(renderContextPack(pack)).toBe(`Memory context:\n${policy}`);
    expect(pack.totalEstimatedTokens).toBe(Math.ceil(renderContextPack(pack).length / 4));
    expect(pack.version).toEqual(createContextPackVersion(pack));
  });

  it.each(["question-sensitive", "factual-recall", "supported-inference"] as const)("explicit %s cannot bypass unsupported nonempty recall", async (answerContract) => {
    const { request } = await fixture();
    const pack = await assembleContextPack({ ...request, options: { ...on, maxEntries: 1, answerContract } });
    expectGrounded(pack.answerPolicy, "If the memories do not contain the answer, say exactly: no information available.");
  });

  it.each((["question-sensitive", "factual-recall", "supported-inference"] as const).flatMap((answerContract) => [
    { answerContract, name: "empty recall", options: {} },
    { answerContract, name: "zero token budget", options: { tokenBudget: 0, strictBudget: true } },
    { answerContract, name: "strict budget", options: { strictBudget: true, tokenBudget: 1 } },
    { answerContract, name: "failed recall", options: {} }
  ]))("EMPTY_EXPLICIT_PRESERVES_BASE_BYTES: $answerContract / $name", async ({ answerContract, name, options }) => {
    const { request, search } = await fixture();
    if (name === "empty recall") search.mockResolvedValueOnce([]);
    if (name === "failed recall") search.mockRejectedValueOnce(new Error("fixture failure"));
    const pack = await assembleContextPack({ ...request, options: { ...on, ...options, answerContract } });
    const policy = emptyPolicy(answerContract, name === "failed recall");
    const rendered = `Memory context:\n${policy}`;
    const total = Math.ceil(rendered.length / 4);
    expect(pack.entries).toEqual([]);
    expect(pack.blocks).toEqual([]);
    expect(pack.answerPolicy).toBe(policy);
    expect(pack.version.answerPolicy).toBe(policy);
    // A budget that dropped every record adds the omitted line after the policy; it is outside the budget, so `total` leaves it out.
    expect(renderContextPack(pack)).toBe(options.tokenBudget === undefined ? rendered : `${rendered}\nOmitted memories due to budget: ${pack.omitted}`);
    if (options.tokenBudget !== undefined) expect(pack.omitted).toBe(2);
    expect(pack.totalEstimatedTokens).toBe(total);
    expect(pack.overflowTokens).toBe(Math.max(0, total - pack.tokenBudget));
    expect(pack.version).toEqual(createContextPackVersion(pack));
  });

  it("ignores attachment transport descriptors when gating supported input", async () => {
    const { request } = await fixture();
    const pack = await assembleContextPack({ ...request, input: { ...request.input, input: [
      { type: "text" as const, text: question },
      { type: "image" as const, mimeType: "image/png", data: "fixture" }
    ] }, options: on });
    expect(pack.answerPolicy).toContain("answerPolicyGate: evidence");
  });

  it("OFF accessor sanitization does not eagerly invoke unrelated retrieval getters", async () => {
    const { request } = await fixture();
    const unrelated = vi.fn(() => { throw new Error("unrelated getter ran"); });
    const flag = vi.fn(() => { throw new Error("opt-in getter ran"); });
    const retrieval = Object.defineProperties({}, {
      answerFromRecalledEvidence: { enumerable: true, get: flag },
      unusedOption: { enumerable: true, get: unrelated }
    });
    const pack = await assembleContextPack({ ...request, agent: { ...spec, memory: { ...spec.memory!, retrieval } } });
    expect(pack.answerPolicy).toBeUndefined();
    expect(unrelated).not.toHaveBeenCalled();
    expect(flag).not.toHaveBeenCalled();
  });

  it("ON_SUPPORTED_SUBJECT_KEEPS_EVIDENCE_CONTRACT and hashes the audit marker", async () => {
    const { request } = await fixture();
    const pack = await assembleContextPack({ ...request, options: on });
    expect(pack.answerPolicy).toContain("answerPolicyGate: evidence");
    expect(pack.answerPolicy).toContain(memoryAnswerContract("question-sensitive", true));
    expect(pack.version.answerPolicy).toBe(pack.answerPolicy);
    expect(createContextPackVersion({ ...pack, answerPolicy: pack.answerPolicy!.replace("answerPolicyGate: evidence", "answerPolicyGate: grounded-no-support") }).id).not.toBe(pack.version.id);
  });

  it.each([true, false])("ON_CONTRACT_KEEPS_EXACT_REFUSAL_SENTENCE (supported=%s)", async (supported) => {
    const { request } = await fixture();
    const pack = await assembleContextPack({ ...request, options: { ...on, maxEntries: supported ? 2 : 1 } });
    // With evidence, the automatic mode asks for the supported part and keeps the exact reply for none of it (lv7 r2).
    expect(pack.answerPolicy).toContain(supported ? "Answer the part the memories support and name the part they lack (\"I have X; your Y is not in memory.\"). If they support none of it, say exactly: not in memory." : refusal);
  });

  it("gates against RUN INPUT text, including structured input, rather than a search keyword", async () => {
    const { request } = await fixture();
    const pack = await assembleContextPack({ ...request, input: { ...request.input, input: [{ type: "text" as const, text: question }] }, options: { ...on, maxEntries: 1 } });
    expectGrounded(pack.answerPolicy);
  });

  it("repaired contexts gate only admitted pinned records and keep evidence and citations unchanged", async () => {
    const { request } = await fixture();
    const preferredPack = await assembleContextPack({ ...request, options: { ...on, maxEntries: 1, answerContract: false } });
    const preferred = createContextVersionRecord({ pack: preferredPack, agent: spec, context });
    const repairPolicy: ContextRepairPolicyResolution = { preferred, policy: {
      id: "repair-record", policyId: "repair-policy", version: 1, status: "promoted", fingerprint: "fixture",
      applicationId: "application", rehearsalId: "rehearsal", planId: "plan", comparisonId: "comparison",
      before: "before", after: preferred.id, candidateContextRecordId: preferred.id, rollbackContextRecordId: "before",
      decision: "promote_candidate", applied: true, applyReady: true, dryRun: false, evidenceRefs: [], policyPatch: {}, tags: [],
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
    } };
    const off = await assembleRepairedContextPack({ ...request, repairPolicy, options: { ...on, answerContract: false } });
    const result = await assembleRepairedContextPack({ ...request, repairPolicy, options: on });
    expectGrounded(result.pack.answerPolicy);
    expect(result.pack.entries).toEqual(off.pack.entries);
    expect(result.pack.version.refs).toEqual(off.pack.version.refs);
    expect(result.repairPolicy).toEqual(off.repairPolicy);
  });

  it("tool notes defer support to the live question, never treating keyword-query support as answer support", async () => {
    const { memory } = await fixture();
    const toolContext = context as ToolExecutionContext;
    const tool = memoryTools({ store: memory, answerFromRecalledEvidence: true })[1];
    const keyword = await tool.execute({ query: "physics" }, toolContext) as { note: string; facts: string[] };
    const absent = await tool.execute({ query: "unrelated keyword" }, toolContext) as { note: string; facts: string[] };
    expect(keyword.note).toBe(absent.note);
    // Unlike assembly, this port has no live question. Keep its existing question-sensitive
    // contract rather than silently routing a keyword query (or imposing a factual-only mode).
    expect(keyword.note).toContain(memoryAnswerContract());
    expect(keyword.note).toContain("unrelated hits do not justify an answer");
    expect(keyword.note).not.toContain("answerPolicyGate:"); // No live question in ToolExecutionContext: no invented audit decision.
    expect(keyword.facts).toEqual(absent.facts);
    const baseline = await memoryTools({ store: memory })[1].execute({ query: "physics" }, toolContext);
    for (const flag of invalidOptions()) {
      const options = Object.defineProperties({ store: memory }, Object.getOwnPropertyDescriptors(flag));
      if (Object.getPrototypeOf(flag)?.answerFromRecalledEvidence === true) Object.setPrototypeOf(options, Object.getPrototypeOf(flag));
      expect(await memoryTools(options)[1].execute({ query: "physics" }, toolContext)).toEqual(baseline);
    }
  });
});

// the runtime gate reads the run input; its opening word is not a required subject.
describe("lead words in the run input", () => {
  it.each(["Hey, where did Morgan study?", "Currently, where did Morgan study?", "Remind me where Morgan studied"])(
    "LEAD_WORD_KEEPS_EVIDENCE_CONTRACT: %s", async (input) => {
      const { request } = await fixture();
      const pack = await assembleContextPack({ ...request, input: { ...request.input, input }, options: on });
      expect(pack.answerPolicy).toContain("answerPolicyGate: evidence");
    });

  it("LEAD_WORD_NO_SUPPORT_STAYS_GROUNDED: the opener does not stand in for a missing subject", async () => {
    const { request } = await fixture();
    const pack = await assembleContextPack({ ...request, input: { ...request.input, input: "Hey, where did Morgan study?" }, options: { ...on, maxEntries: 1 } });
    expectGrounded(pack.answerPolicy);
  });
});
