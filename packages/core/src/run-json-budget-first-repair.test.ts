import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { createOmega, jsonObjectOutput } from "./framework.js";
import type { MemoryPolicy, ModelProvider } from "./types.js";

async function repairSearchLimits(memory: MemoryPolicy, seen: Array<MemoryPolicy | undefined> = []) {
  const store = new InMemoryMemoryStore({ embedder: null, selector: null, lexical: null, graph: false });
  const search = vi.spyOn(store, "search").mockResolvedValue([]);
  const replies = ["not JSON", '{"ok":true}'];
  const provider: ModelProvider = { id: "repair", supports: ["text"], async generate(request) {
    seen.push(request.agent.memory);
    const content = replies.shift();
    if (content === undefined) throw new Error("Unexpected third model call");
    return { content };
  } };
  const app = createOmega({ providers: [provider], memory: store, agents: [{
    id: "repair", name: "Repair", instructions: "Answer JSON", model: provider.id, memory, sandbox: { mode: "none" }
  }] });
  const result = await app.runJson("Go", { sessionId: "budget-repair", output: jsonObjectOutput({ ok: "boolean" }) });
  expect(result.repairs).toBe(1);
  expect(result.value).toEqual({ ok: true });
  // User writes are enabled, but the repair instruction is not a real user message.
  expect(result.run.memoriesWritten.map((record) => record.content)).toEqual(['{"ok":true}']);
  return search.mock.calls.map(([query]) => query.limit);
}

function policy(sourceTimestampsPresent: boolean): MemoryPolicy {
  return { enabled: true, scopes: ["session"], writeUserMessages: true, writeAssistantMessages: true,
    retrieval: { answerTimeSelection: false }, contextBudget: 1200, ...(sourceTimestampsPresent ? { sourceTimestamps: false } : {}) };
}

describe("budget-first recall during runJson repair", () => {
  it.each([false, true])("OFF_REPAIR_NEVER_READS_BUDGET_FIRST_ACCESSOR (sourceTimestamps present: %s)", async (present) => {
    const getter = vi.fn(() => true);
    const memory = Object.defineProperty(policy(present), "budgetFirstRecall", { enumerable: true, get: getter });
    expect(await repairSearchLimits(memory)).toEqual([8, 8]);
    expect(getter).not.toHaveBeenCalled();
  });

  it.each(["contextBudget", "retrieval"] as const)("OFF_REPAIR_DOES_NOT_LAUNDER_ACTIVATION_INPUT (%s)", async (key) => {
    const memory = key === "contextBudget"
      ? Object.defineProperty({ ...policy(false), budgetFirstRecall: true }, key, { enumerable: true, get: () => 1200 })
      : Object.defineProperty(policy(false), key, { enumerable: true, get: () => ({ budgetFirstRecall: true, answerTimeSelection: false }) });
    // RTL2: an accessor retrieval counts as absent, so both turns use the default profile (never the accessor's own flag).
    // W-ON-1: the default profile has budgetFirstRecall ON, so contextBudget 1200 scales the limit to 20.
    expect(await repairSearchLimits(memory)).toEqual(key === "retrieval" ? [20, 20] : [8, 8]);
  });

  it("ON_REPAIR_RETAINS_NON_ENUMERABLE_NESTED_CARRIER_AND_BUDGET", async () => {
    const memory = Object.defineProperties(policy(false), {
      contextBudget: { value: 1200, enumerable: false },
      retrieval: { value: { budgetFirstRecall: true, answerTimeSelection: false }, enumerable: false }
    });
    expect(await repairSearchLimits(memory)).toEqual([20, 20]);
  });

  it.each([false, true])("ON_REPAIR_RETAINS_NON_ENUMERABLE_BUDGET_FIRST (sourceTimestamps present: %s)", async (present) => {
    const memory = Object.defineProperty(policy(present), "budgetFirstRecall", { value: true });
    expect(await repairSearchLimits(memory)).toEqual([20, 20]);
  });

  it("BFR-R4-OFF-REPAIR-DESCRIPTORS: an inactive repair keeps contextBudget a writable own data property", async () => {
    const key = "contextBudget";
    const value = 1200;
    const getter = vi.fn(() => value);
    const memory = Object.defineProperty({ ...policy(false), budgetFirstRecall: false }, key, { enumerable: true, configurable: true, get: getter });
    const seen: Array<MemoryPolicy | undefined> = [];
    expect(await repairSearchLimits(memory, seen)).toEqual([8, 8]);
    expect(seen).toHaveLength(2);
    const repaired = seen[1]!;
    expect(repaired.writeUserMessages).toBe(false);
    // As the shipped spread did: the field is read once and becomes a writable own data value.
    const descriptor = Object.getOwnPropertyDescriptor(repaired, key)!;
    expect(Object.hasOwn(descriptor, "value")).toBe(true);
    expect(descriptor).toMatchObject({ value, writable: true, enumerable: true, configurable: true });
    expect(Object.getOwnPropertyDescriptor(repaired, "budgetFirstRecall")).toMatchObject({ value: false, writable: true });
  });

  it("BFR-R4-OFF-REPAIR-DESCRIPTORS: an inactive repair drops an accessor retrieval without reading it (RTL2)", async () => {
    const getter = vi.fn(() => ({ answerTimeSelection: false }));
    const memory = Object.defineProperty({ ...policy(false), budgetFirstRecall: false }, "retrieval", { enumerable: true, configurable: true, get: getter });
    const seen: Array<MemoryPolicy | undefined> = [];
    // An accessor retrieval is no policy in assembly, so both turns use RUNTIME_DEFAULT_RECALL; the repair copy agrees.
    expect(await repairSearchLimits(memory, seen)).toEqual([12, 12]);
    expect(getter).not.toHaveBeenCalled();
    expect(seen).toHaveLength(2);
    const repaired = seen[1]!;
    expect(repaired.writeUserMessages).toBe(false);
    expect(Object.getOwnPropertyDescriptor(repaired, "retrieval")).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(repaired, "budgetFirstRecall")).toMatchObject({ value: false, writable: true });
  });
});
