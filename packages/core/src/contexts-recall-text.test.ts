import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, renderContextPack, type ContextPack } from "@omega/memory/stores";
import { InMemoryMemoryStore as RunStore } from "@omega/memory";
import { assembleContextPack, type ContextAssemblyOptions, type MemoryRecallDetail } from "./contexts.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { agent as defineAgent, createOmega } from "./framework.js";
import type { AgentSpec, ModelProvider, ModelRequest, RunInput, RuntimeContext } from "./types.js";

// ContextAssemblyOptions.recallText (and RunInput.recallText) give recall and the support gate the bare
// question when the caller wraps it in a prompt template. Synthetic fixtures only: an in-memory store, a faked clock.
const WRAPPED = "You are a helpful assistant. Answer Rules: answer in one sentence and cite the record. Question: Where does Priya work?";
const BARE = "Where does Priya work?";

const agent: AgentSpec = { id: "a", name: "Helper", instructions: "Answer the question.", model: "capture",
  memory: { enabled: true, scopes: ["workspace"], retrieval: { answerFromRecalledEvidence: true }, topK: 2, contextBudget: 1000, writeUserMessages: false, writeAssistantMessages: false } };
const context: RuntimeContext = { runId: "run", traceId: "trace", agent, sessionId: "session", workspaceId: "w" };

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

async function fixture(content = "Priya works at the Harbor Street bakery.") {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2024-03-01T12:00:00Z"));
  const memory = new InMemoryMemoryStore();
  // A pinned id keeps the rendered pack bytes stable across stores and arms.
  const record = { ...await memory.put({ scope: "workspace", workspaceId: "w", agentId: "a", content, tags: [], importance: 0.5 }), id: "record-priya" };
  const search = vi.spyOn(memory, "search").mockResolvedValue([{ record, score: 1 }]);
  const details: MemoryRecallDetail[] = [];
  const assemble = (options?: Record<string, unknown>, input: string = WRAPPED): Promise<ContextPack> => assembleContextPack({
    memory, agent, context, input: { input, workspaceId: "w" }, onRecalled: (detail) => { details.push(detail); },
    ...(options === undefined ? {} : { options: options as ContextAssemblyOptions })
  });
  return { memory, search, details, assemble };
}

/** The support gate verdict the answer policy carries ("answerPolicyGate: <verdict>"), or undefined when it has none. */
const gateOf = (pack: ContextPack): string | undefined => /answerPolicyGate: (\S+)/u.exec(pack.answerPolicy ?? "")?.[1];
const searchTexts = (search: { mock: { calls: unknown[][] } }): string[] => search.mock.calls.map((call) => String((call[0] as { text?: unknown }).text));
/** Only the bytes this option could touch: the recall query, the search texts, the gate verdict and the rendered pack. */
function touchedBytes(pack: ContextPack, texts: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify({ query: pack.query, texts, gate: gateOf(pack) ?? null, rendered: renderContextPack(pack) })).digest("hex");
}

describe("recallText: recall and the support gate read the bare question", () => {
  it("RECALL_TEXT_IS_THE_RECALL_QUERY: recall searches with recallText, not the wrapped input", async () => {
    const { search, assemble } = await fixture();
    const pack = await assemble({ tokenBudget: Infinity, recallText: BARE });
    expect(search).toHaveBeenCalled();
    expect(searchTexts(search).every((text) => text === BARE)).toBe(true);
    expect(pack.query).toBe(BARE);
  });

  it("RECALL_TEXT_IS_THE_GATE_SUBJECT: the gate anchors only Priya, so the Priya record is evidence", async () => {
    const wrapped = await (await fixture()).assemble({ tokenBudget: Infinity });
    // The template's multi-word heading (Answer Rules) is an anchor the record lacks (single-word sentence openers like Question: are ignored under).
    expect(gateOf(wrapped)).toBe("grounded-no-support");
    const bare = await (await fixture()).assemble({ tokenBudget: Infinity, recallText: BARE });
    expect(gateOf(bare)).toBe("evidence");
    // Priya is the anchor: a record without Priya is not support for the bare question.
    const other = await (await fixture("Answer Rules and Question are the two sections of the handbook.")).assemble({ tokenBudget: Infinity, recallText: BARE });
    expect(gateOf(other)).toBe("grounded-no-support");
  });

  it("RECALL_TEXT_ABSENT_IS_BYTE_IDENTICAL: no recallText keeps the BASE bytes for a pinned fixture", async () => {
    const { search, assemble, details } = await fixture();
    const pack = await assemble({ tokenBudget: Infinity });
    // Pinned for the Answer Rules heading fixture after ignored single-word sentence-opening cues.
    // Re-pinned: recordTimes is off by default (no t= rows or t= legend in the pack).
    expect(touchedBytes(pack, searchTexts(search))).toBe("a19b56adf9628c96b06f8c57353a78df889ae452e8fbdced315b27a4fc1b0404");
    expect(details).toHaveLength(1);
    expect(details[0]).not.toHaveProperty("recallTextIgnored");
  });

  it("RECALL_TEXT_ACCESSOR_NOT_INVOKED: an accessor or inherited recallText is not read, and the pack matches absent", async () => {
    const absentFixture = await fixture();
    const absent = await absentFixture.assemble({ tokenBudget: Infinity });
    const getter = vi.fn(() => BARE);
    const accessorFixture = await fixture();
    const accessor = await accessorFixture.assemble(Object.defineProperty({ tokenBudget: Infinity }, "recallText", { get: getter, enumerable: true }));
    expect(getter).not.toHaveBeenCalled();
    expect(touchedBytes(accessor, searchTexts(accessorFixture.search))).toBe(touchedBytes(absent, searchTexts(absentFixture.search)));
    expect(accessorFixture.details[0]).toHaveProperty("recallTextIgnored", true);
    const inheritedFixture = await fixture();
    const inherited = await inheritedFixture.assemble(Object.assign(Object.create({ recallText: BARE }) as object, { tokenBudget: Infinity }));
    expect(touchedBytes(inherited, searchTexts(inheritedFixture.search))).toBe(touchedBytes(absent, searchTexts(absentFixture.search)));
    expect(inheritedFixture.details[0]).not.toHaveProperty("recallTextIgnored");
  });

  it("RECALL_TEXT_INVALID_IS_IGNORED_AND_COUNTED: a non-string, blank or over-bound value is ignored with a value-free diagnostic", async () => {
    const absentFixture = await fixture();
    const absent = await absentFixture.assemble({ tokenBudget: Infinity });
    const expected = touchedBytes(absent, searchTexts(absentFixture.search));
    for (const recallText of ["", "   \n", 42, null, ["Where does Priya work?"], "P".repeat(12_001)]) {
      const invalid = await fixture();
      const pack = await invalid.assemble({ tokenBudget: Infinity, recallText });
      expect(touchedBytes(pack, searchTexts(invalid.search))).toBe(expected);
      expect(invalid.details).toHaveLength(1);
      expect(invalid.details[0]).toHaveProperty("recallTextIgnored", true);
      expect(JSON.stringify(invalid.details[0])).not.toContain("PPPP");
    }
    const atBound = await fixture();
    const bounded = `${BARE} ${"x".repeat(12_000 - BARE.length - 1)}`;
    const pack = await atBound.assemble({ tokenBudget: Infinity, recallText: bounded });
    expect(pack.query).toBe(bounded);
    expect(atBound.details[0]).not.toHaveProperty("recallTextIgnored");
  });
});

describe("RunInput.recallText: the runtime threads it into assembly", () => {
  it("RUN_RECALL_TEXT_REACHES_RECALL: recall searches with recallText while the model receives the full input", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2024-03-01T12:00:00Z"));
    const store = new RunStore({ embedder: null, lexical: null, selector: null, graph: false });
    await store.put({ scope: "user", ownerId: "priya", content: "Priya works at the Harbor Street bakery.", tags: [], importance: 0.8 });
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = { id: "capture", supports: ["text"], async generate(request) { requests.push(request); return { content: "ok" }; } };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), memory: store });
    const search = vi.spyOn(store, "search");
    const runAgent: AgentSpec = { id: "helper", name: "Helper", instructions: "Answer from memory.", model: "capture",
      memory: { enabled: true, scopes: ["user"], writeUserMessages: false, writeAssistantMessages: false } };
    await runtime.run(runAgent, { input: WRAPPED, recallText: BARE, userId: "priya", sessionId: "s" } as RunInput);
    expect(search).toHaveBeenCalled();
    expect(searchTexts(search).some((text) => text.includes("Rules"))).toBe(false);
    expect(searchTexts(search)).toContain(BARE);
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests[0]!.messages)).toContain(WRAPPED);
  });
});

describe("recallText through app.run", () => {
  it("APP_RUN_RECALL_TEXT_REACHES_RECALL: the run input and an options object holding only recallText both reach recall", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2024-03-01T12:00:00Z"));
    const store = new RunStore({ embedder: null, lexical: null, selector: null, graph: false });
    await store.put({ scope: "user", ownerId: "priya", content: "Priya works at the Harbor Street bakery.", tags: [], importance: 0.8 });
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = { id: "capture", supports: ["text"], async generate(request) { requests.push(request); return { content: "ok" }; } };
    const memory = { enabled: true, scopes: ["user" as const], writeUserMessages: false, writeAssistantMessages: false };
    const app = createOmega({ providers: [provider], memory: store, agents: [defineAgent({ id: "helper", name: "Helper", instructions: "Answer from memory.", model: "capture", memory })], defaultAgent: "helper" });
    const search = vi.spyOn(store, "search");
    await app.run({ input: WRAPPED, recallText: BARE, userId: "priya" } as RunInput);
    expect(searchTexts(search)).toContain(BARE);
    expect(searchTexts(search).some((text) => text.includes("Rules"))).toBe(false);
    search.mockClear();
    // An options object whose only key is recallText is read as run options, not as a run value.
    await app.run(WRAPPED, { recallText: BARE });
    expect(searchTexts(search)).toContain(BARE);
    expect(searchTexts(search).some((text) => text.includes("Rules"))).toBe(false);
    expect(requests).toHaveLength(2);
    for (const request of requests) expect(JSON.stringify(request.messages)).toContain(WRAPPED);
  });
});
