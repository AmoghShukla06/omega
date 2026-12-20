import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { assembleContextPack, type ContextAssemblyOptions } from "./contexts.js";
import type { AgentSpec, MemoryPolicy } from "./types.js";

const policy: MemoryPolicy = { enabled: true, scopes: ["global"] };
const phrase = "amber lighthouse";

function fixture() {
  const memory = new InMemoryMemoryStore({ embedder: null, lexical: false, selector: null });
  const search = vi.spyOn(memory, "search"); // Call through to the real store.
  const assemble = (memoryPolicy: MemoryPolicy, options: ContextAssemblyOptions = {}) => {
    const agent: AgentSpec = { id: "a", name: "Recall", model: "echo", instructions: "Recall facts.", memory: memoryPolicy };
    return assembleContextPack({ agent, memory, options, input: { input: phrase },
      context: { agent, sessionId: "s", runId: "r", traceId: "t" } });
  };
  return { memory, search, assemble };
}

describe("budget-first assembly activation", () => {
  it.each(["contextBudget", "tokenBudget"] as const)("INHERITED_BUDGET_STAYS_OFF (%s)", async (key) => {
    const { assemble, search } = fixture();
    const configured = { ...policy, budgetFirstRecall: true };
    const inherited = { [key]: 1200 };
    const pack = key === "contextBudget"
      ? await assemble(Object.assign(Object.create(inherited), configured))
      : await assemble({ ...configured, contextBudget: 1800 }, Object.create(inherited));
    expect(search.mock.calls[0]![0].limit).toBe(12); // Inactive, no retrieval policy: RUNTIME_DEFAULT_RECALL's limit.
    expect(pack.tokenBudget).toBe(1200); // Keep the inactive packer's ordinary property read.
  });

  it.each(["contextBudget", "tokenBudget"] as const)("ACCESSOR_BUDGET_IS_READ_ONLY_AT_LEGACY_PACK_TIME (%s)", async (key) => {
    const { assemble, search } = fixture();
    const get = vi.fn(() => search.mock.calls.length === 0 ? 1800 : 1200);
    const configured = { ...policy, budgetFirstRecall: true };
    const pack = key === "contextBudget"
      ? await assemble(Object.defineProperty(configured, key, { get }))
      : await assemble({ ...configured, contextBudget: 2400 }, Object.defineProperty({}, key, { get }));
    expect(search.mock.calls[0]![0].limit).toBe(12); // Inactive, no retrieval policy: RUNTIME_DEFAULT_RECALL's limit.
    expect(get).toHaveBeenCalledTimes(1);
    expect(pack.tokenBudget).toBe(1200);
  });

  it.each(["inherited", "accessor"] as const)("NESTED_FLAG_REQUIRES_OWN_DATA_RETRIEVAL_CARRIER (%s)", async (kind) => {
    const { assemble, search } = fixture();
    const retrieval = { mode: "keyword" as const, budgetFirstRecall: true };
    const get = vi.fn(() => retrieval);
    const configured = { ...policy, contextBudget: 1200 };
    const carrier: MemoryPolicy = kind === "inherited"
      ? Object.assign(Object.create({ retrieval }), configured)
      : Object.defineProperty(configured, "retrieval", { get });
    await assemble(carrier, { budgetFirstRecall: false });
    const baselineReads = get.mock.calls.length;
    get.mockClear();
    await assemble(carrier);
    const query = search.mock.calls[1]![0];
    // RTL2: an inherited or accessor retrieval is no policy, so the search uses RUNTIME_DEFAULT_RECALL.
    expect(query.limit).toBe(20); // W-ON-1: the default profile has budgetFirstRecall ON, so contextBudget 1200 scales the limit to floor(1200 / 60).
    expect(query.retrieval?.mode).toBe("hybrid");
    expect(Object.hasOwn(query.retrieval!, "budgetFirstRecall")).toBe(false);
    expect(get).toHaveBeenCalledTimes(baselineReads); // No new carrier read for activation.
  });

  it.each(["own", "inherited"] as const)("OFF_SEARCH_READS_MODE_WITH_ORIGINAL_RECEIVER (%s)", async (kind) => {
    const { memory, assemble, search } = fixture();
    const saved = await memory.put({ scope: "global", content: phrase, tags: [], importance: 0.5 });
    const retrieval = { budgetFirstRecall: false };
    const get = vi.fn(function (this: object) {
      if (this !== retrieval || search.mock.calls.length === 0) throw new Error("unexpected mode read");
      return "exact";
    });
    const receiver = kind === "own" ? retrieval : {};
    Object.defineProperty(receiver, "mode", { get });
    if (kind === "inherited") Object.setPrototypeOf(retrieval, receiver);
    const pack = await assemble({ ...policy, retrieval, contextBudget: 1200 });
    expect(pack.entries.map(({ record }) => record.id)).toEqual([saved.id]);
    expect(get).toHaveBeenCalled();
    expect(Object.hasOwn(search.mock.calls[0]![0].retrieval!, "budgetFirstRecall")).toBe(false);
  });
});
