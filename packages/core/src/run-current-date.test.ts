import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { agent as defineAgent, createOmega, runAgent } from "./framework.js";
import type { AgentSpec, ModelProvider, ModelRequest, RunInput } from "./types.js";

// A run's answer date: `RunInput.currentDate` reaches the memory answer policy's "Current date (UTC)" line and nothing else.
// Deterministic fixtures only: an in-memory store, a stub model adapter that captures its request, a faked wall clock.
const WALL_CLOCK = "2024-03-01T12:00:00.000Z";
const WALL_DAY = "2024-03-01";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const agent: AgentSpec = {
  id: "ana-helper", name: "Ana helper", instructions: "Answer from memory.", model: "capture",
  // No own retrieval policy: the runtime default profile (answer policy on) applies.
  memory: { enabled: true, scopes: ["user"], writeUserMessages: false, writeAssistantMessages: false }
};

async function fixture() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(WALL_CLOCK));
  const store = new InMemoryMemoryStore({ embedder: null, lexical: null, selector: null, graph: false });
  await store.put({ scope: "user", ownerId: "ana", content: "Ana started the pottery class last week.", tags: [], importance: 0.8 });
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = { id: "capture", supports: ["text"], async generate(request) { requests.push(request); return { content: "ok" }; } };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), memory: store });
  return { store, provider, requests, runtime, search: vi.spyOn(store, "search") };
}

/** One run per entry of `extras` against ONE store (so record ids and timestamps match), each with its own captured request. */
async function captureAll(...extras: Record<string, unknown>[]): Promise<{ system: string; messages: string }[]> {
  const { runtime, requests } = await fixture();
  const captured: { system: string; messages: string }[] = [];
  for (const extra of extras) {
    requests.length = 0;
    await runtime.run(agent, { input: "When did Ana start the class?", userId: "ana", sessionId: "session-ana", ...extra } as RunInput);
    expect(requests).toHaveLength(1);
    const messages = requests[0]!.messages;
    captured.push({ system: messages.filter((message) => message.role === "system").map((message) => String(message.content)).join("\n"), messages: JSON.stringify(messages) });
  }
  return captured;
}
const capture = async (extra: Record<string, unknown> = {}) => (await captureAll(extra))[0]!;

describe("RunInput.currentDate: the run's answer date", () => {
  it("RUN_DATE_REACHES_THE_ANSWER_POLICY: a calendar day sets the memory context's current date", async () => {
    const { system } = await capture({ currentDate: "2023-06-27" });
    expect(system).toContain("Current date (UTC): 2023-06-27.");
    expect(system).not.toContain(`Current date (UTC): ${WALL_DAY}`);
  });

  it("RUN_DATE_ISO_TIMESTAMP_IS_ITS_UTC_DAY: an ISO timestamp with an offset canonicalises to its UTC day", async () => {
    const { system } = await capture({ currentDate: "2023-06-27T22:10:00-05:00" });
    expect(system).toContain("Current date (UTC): 2023-06-28.");
    expect(system.split("Current date (UTC):")).toHaveLength(2);
  });

  it("RUN_DATE_ABSENT_KEEPS_THE_WALL_CLOCK: no currentDate prints the wall-clock day, as before", async () => {
    const [absent, same, undefinedValue] = await captureAll({}, { currentDate: WALL_DAY }, { currentDate: undefined });
    expect(absent!.system).toContain(`Current date (UTC): ${WALL_DAY}.`);
    expect(same!.messages).toBe(absent!.messages);
    expect(undefinedValue!.messages).toBe(absent!.messages);
  });

  it("RUN_DATE_INVALID_IS_REFUSED_BEFORE_ANY_MODEL_CALL: a malformed value throws a typed, value-free error", async () => {
    for (const bad of ["27/06/2023", "", 20230627, { day: "2023-06-27" }, "2023-02-29", "2023-06-27T25:00:00Z", "2023-06-27T10:00:00", " 2023-06-27", null, false]) {
      const { runtime, requests, search } = await fixture();
      const run = runtime.run(agent, { input: "When?", userId: "ana", currentDate: bad } as unknown as RunInput);
      await expect(run).rejects.toBeInstanceOf(TypeError);
      await expect(run).rejects.toMatchObject({ name: "InvalidRunCurrentDateError", code: "invalid_run_current_date" });
      await run.catch((error: Error) => { expect(error.message).not.toContain("27/06"); expect(error.message).not.toContain("20230627"); });
      expect(requests).toHaveLength(0);
      expect(search).not.toHaveBeenCalled();
    }
  });

  it("RUN_DATE_NEVER_READ_FROM_OBJECT_PROTOTYPE: a value only Object.prototype holds is not the run's", async () => {
    const getter = vi.fn(() => "2023-06-27");
    Object.defineProperty(Object.prototype, "currentDate", { get: getter, configurable: true });
    try {
      const polluted = await capture();
      expect(getter).not.toHaveBeenCalled();
      expect(polluted.system).toContain(`Current date (UTC): ${WALL_DAY}.`);
    } finally { delete (Object.prototype as { currentDate?: unknown }).currentDate; }
  });

  it("RUN_DATE_CHANGES_ONLY_THE_DATE_LINE: the request differs from the wall-clock request in that one line", async () => {
    const [base, dated] = (await captureAll({}, { currentDate: "2023-06-27" })) as [{ system: string; messages: string }, { system: string; messages: string }];
    const baseLines = base.system.split("\n");
    const datedLines = dated.system.split("\n");
    expect(datedLines).toHaveLength(baseLines.length);
    const differing = baseLines.flatMap((line, index) => line === datedLines[index] ? [] : [[line, datedLines[index]]]);
    expect(differing).toEqual([[`Current date (UTC): ${WALL_DAY}.`, "Current date (UTC): 2023-06-27."]]);
    // Everything that is not the system text (user turn, history) is identical.
    expect(JSON.parse(dated.messages).filter((m: { role: string }) => m.role !== "system")).toEqual(JSON.parse(base.messages).filter((m: { role: string }) => m.role !== "system"));
  });

  it("RUN_DATE_LEAVES_RECALL_AND_WRITES_ALONE: the search query and the written records do not depend on it", async () => {
    const seen: Array<{ queries: Record<string, unknown>[]; records: unknown[] }> = [];
    for (const extra of [{}, { currentDate: "2023-06-27" }]) {
      const { runtime, store, search } = await fixture();
      const put = vi.spyOn(store, "put");
      const writing: AgentSpec = { ...agent, memory: { ...agent.memory!, writeUserMessages: true } };
      await runtime.run(writing, { input: "When did Ana start the class?", userId: "ana", sessionId: "session-ana", ...extra } as RunInput);
      const records = put.mock.calls.map(([record]) => JSON.parse(JSON.stringify(record, (key, value) => key === "runId" ? undefined : value)) as unknown);
      seen.push({ queries: search.mock.calls.map(([query]) => query as unknown as Record<string, unknown>), records });
    }
    expect(seen[1]!.records).toEqual(seen[0]!.records);
    expect(seen[1]!.queries).toEqual(seen[0]!.queries.map((query) => ({ ...query, now: "2023-06-27" })));
  });

  it("RUN_DATE_TRAVELS_THROUGH_PUBLIC_ENTRIES: app.run, app.run options and runAgent forward it", async () => {
    const { store, provider, requests } = await fixture();
    const app = createOmega({ providers: [provider], memory: store, agents: [defineAgent({ id: agent.id, name: agent.name, instructions: agent.instructions, model: "capture", memory: agent.memory! })], defaultAgent: agent.id });
    await app.run({ input: "When did Ana start the class?", userId: "ana", currentDate: "2023-06-27" } as RunInput);
    await app.run("When did Ana start the class?", { userId: "ana", currentDate: "2023-06-28" });
    await runAgent({ name: "Ana helper", instructions: "Answer from memory.", model: "capture", memory: agent.memory }, "When did Ana start the class?", { providers: [provider], memory: store, run: { userId: "ana", currentDate: "2023-06-29" } });
    const dates = requests.map((request) => /Current date \(UTC\): (\S+)\./u.exec(request.messages.map((message) => String(message.content)).join("\n"))?.[1]);
    expect(dates).toEqual(["2023-06-27", "2023-06-28", "2023-06-29"]);
    await expect(app.run("When did Ana start the class?", { userId: "ana", currentDate: "27/06/2023" })).rejects.toMatchObject({ code: "invalid_run_current_date" });
    expect(requests).toHaveLength(3);
  });
  it("RUN_DATE_REACHES_A_ROUTED_HANDOFF_TARGET: the target's memory context answers on the run's day", async () => {
    const { store, requests } = await fixture();
    const model: ModelProvider = { id: "capture", supports: ["text"], async generate(request) {
      requests.push(request);
      return request.agent.id === "triage" ? { content: "Passing on.", handoff: { toAgentId: "desk", reason: "memory question" } } : { content: "ok" };
    } };
    const app = createOmega({ providers: [model], memory: store, defaultAgent: "triage", agents: [
      defineAgent({ id: "triage", name: "Triage", instructions: "Route.", model: "capture", handoffs: ["desk"] }),
      defineAgent({ id: "desk", name: "Desk", instructions: "Answer from memory.", model: "capture", memory: agent.memory! })
    ] });
    const output = await app.run("When did Ana start the class?", { userId: "ana", currentDate: "2023-06-27", maxHandoffs: 1 });
    expect(output.agentId).toBe("desk");
    const target = requests.find((request) => request.agent.id === "desk")!;
    expect(target.messages.map((message) => String(message.content)).join("\n")).toContain("Current date (UTC): 2023-06-27.");
  });
  it("RUN_DATE_OPTIONS_ONLY_CALL: a currentDate that is the only run option is an option, not an agent id or a run input", async () => {
    const { store, provider, requests } = await fixture();
    const app = createOmega({ providers: [provider], memory: store, agents: [defineAgent({ id: agent.id, name: agent.name, instructions: agent.instructions, model: "capture", memory: agent.memory! }), defineAgent({ id: "other", name: "Other", instructions: "x", model: "capture" })], defaultAgent: agent.id });
    await app.run("When did Ana start the class?", { currentDate: "2023-06-27", userId: "ana" });
    await app.run("When did Ana start the class?", { currentDate: "2023-06-28" });
    const dates = requests.map((request) => /Current date \(UTC\): (\S+)\./u.exec(request.messages.map((message) => String(message.content)).join("\n"))?.[1]);
    expect(dates[0]).toBe("2023-06-27");
    expect(requests).toHaveLength(2);
    expect(requests[1]!.agent.id).toBe(agent.id);
  });

  it("RUN_DATE_NULL_IS_REFUSED_NOT_DROPPED: a null in app.run options is not an absent date", async () => {
    const { store, provider, requests } = await fixture();
    const app = createOmega({ providers: [provider], memory: store, agents: [defineAgent({ id: agent.id, name: agent.name, instructions: agent.instructions, model: "capture", memory: agent.memory! })], defaultAgent: agent.id });
    await expect(app.run("When did Ana start the class?", { userId: "ana", currentDate: null } as unknown as { currentDate: string })).rejects.toMatchObject({ code: "invalid_run_current_date" });
    await expect(app.run({ input: "When did Ana start the class?", userId: "ana", currentDate: "2023-06-27" }, { currentDate: null } as unknown as { currentDate: string })).rejects.toMatchObject({ code: "invalid_run_current_date" });
    expect(requests).toHaveLength(0);
  });

  it("RUN_DATE_LEAVES_ASSEMBLY_OPTIONS_TO_OWN_FIELDS: a polluted Object.prototype changes no recall limit when a date is set", async () => {
    const limits: unknown[] = [];
    for (const extra of [{}, { currentDate: "2023-06-27" }]) {
      const { runtime, search } = await fixture();
      Object.defineProperty(Object.prototype, "maxEntries", { value: 1, configurable: true, writable: true });
      Object.defineProperty(Object.prototype, "tokenBudget", { value: 1, configurable: true, writable: true });
      try {
        await runtime.run(agent, { input: "When did Ana start the class?", userId: "ana", sessionId: "session-ana", ...extra } as RunInput);
      } finally { delete (Object.prototype as { maxEntries?: unknown }).maxEntries; delete (Object.prototype as { tokenBudget?: unknown }).tokenBudget; }
      limits.push(search.mock.calls.map(([query]) => (query as { limit?: number }).limit));
    }
    expect(limits[1]).toEqual(limits[0]);
  });
});
