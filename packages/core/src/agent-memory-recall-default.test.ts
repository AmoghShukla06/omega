import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, renderContextPack, type MemoryStore } from "@omega/memory/stores";
import { setDefaultMemorySelectorSource, type MemorySelector } from "@omega/memory/machinery";
import { createTenantScopedMemoryStore } from "@omega/memory";
import { assembleContextPack } from "./contexts.js";
import { createOmega, modelRouter, tool, type OmegaAppOptions } from "./framework.js";
import { memoryTools } from "./memory-tools.js";
import { functionModel } from "./testing/scripted-model.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ContentPart, MemoryQuery, ModelProvider, ModelRequest, ModelResponse, RunOutput } from "./types.js";
import { registerKnownSecretValuesSource, secretValueSpellingsOf } from "./provider-secret-mask.js";
import { createSpendBudgetedModelProvider, createSpendBudgetLedger, OmegaSpendBudgetLedger } from "./spend-budget.js";
import type { RuntimeMiddleware, RuntimeMiddlewareContext } from "./runtime-middleware.js";
import * as selectionMachinery from "@omega/memory/machinery";
import { OmegaRuntime as PinnedBaseRuntime } from "./agent-memory-recall-base.fixture.js";
import { createAgentMemoryRecall } from "./agent-memory-recall.js";

const identity = { workspaceId: "w", userId: "u", orgId: "o", sessionId: "s" };
const query: MemoryQuery = { text: "orbit ledger", scopes: ["workspace"], workspaceId: "w", orgId: "o", limit: 2 };
const directories: string[] = [];
afterEach(async () => {
  setDefaultMemorySelectorSource(undefined);
  vi.restoreAllMocks(); vi.clearAllTimers(); vi.useRealTimers();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
async function seed(store: MemoryStore = new InMemoryMemoryStore({ embedder: null, lexical: false }), count = 12) {
  for (let index = 0; index < count; index += 1) await store.put({
    scope: "workspace", workspaceId: "w", orgId: "o", content: `orbit ledger note ${index}`, tags: [], importance: 0.5
  });
  return store;
}
const isSelection = (request: ModelRequest) => request.agent.id === "omega-memory-selector";
function spec(setting?: boolean): AgentSpec {
  return { id: "recall-agent", name: "Recall fixture", model: "host", instructions: "Answer from memory.",
    memory: { enabled: true, scopes: ["workspace"], topK: 2,
      ...(setting === undefined ? {} : { retrieval: { answerTimeSelection: setting } }) } };
}
function fixture(store: MemoryStore, setting?: boolean, selection: (request: ModelRequest) => Promise<ModelResponse> = async () => ({ content: "[m12] [m1]" }), extra: Partial<OmegaAppOptions> = {}) {
  const trace = new InMemoryTraceSink();
  const host = functionModel({ id: "host", respond: (request) => isSelection(request) ? selection(request) : "answer" });
  const agent = spec(setting);
  const app = createOmega({ providers: [host], memory: store, trace, agents: [agent], defaultAgent: agent.id, ...extra });
  return { app, agent, host, trace };
}
const fallbackEvents = (trace: InMemoryTraceSink) => trace.events.filter((event) => (event.kind as string) === "memory.selection.fallback").map((event) => event.data);

describe("agent recall default at the real runtime boundary", () => {
  it("calls the routed selector exactly once by default, at pool 100, and uses its choice", async () => {
    const store = await seed(undefined, 110);
    const ranked = await store.search({ ...query, limit: 110 });
    const routed = functionModel({ id: "routed", respond: (request) => isSelection(request) ? "[m80] [m1]" : "answer" });
    const { app, host } = fixture(store, undefined, undefined, {
      providers: [functionModel({ id: "host", respond: () => { throw new Error("unrouted provider must not run"); } }), routed],
      routePolicyStore: { latest: async () => ({ status: "promoted", policyId: "fixture-route", version: 1,
        routePriorities: [{ providerId: "routed", priority: 10 }] }) } as never
    });
    await app.run(query.text, identity);
    expect(host.calls).toBe(0);
    const selected = routed.requests.filter(isSelection);
    expect(selected).toHaveLength(1);
    const prompt = JSON.stringify(selected[0]!.messages);
    expect(prompt).toContain("m100"); expect(prompt).not.toContain("m101");
    const answer = routed.requests.find((request) => !isSelection(request))!;
    expect(JSON.stringify(answer.messages[0]!.content)).toContain(ranked[79]!.record.content);
    expect(JSON.stringify(answer.messages[0]!.content)).toContain(ranked[0]!.record.content);
    expect(routed.calls).toBe(2);
  });

  it.each(["orbit ledger", '"orbit ledger"'])("false keeps the original query and rendered context bytes (%s)", async (text) => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const store = await seed();
    const { app, agent, host, trace } = fixture(store, false);
    const search = vi.spyOn(store, "search");
    const baseline = await assembleContextPack({ memory: store, agent, input: { input: text, ...identity },
      context: { runId: "baseline", traceId: "baseline", agent, ...identity } });
    const original = search.mock.calls[0]!;
    search.mockClear();
    await app.run(text, identity);
    expect(search.mock.calls).toEqual([original]);
    expect(search.mock.calls[0]).toHaveLength(1);
    expect(host.requests.filter(isSelection)).toHaveLength(0);
    expect(host.requests[0]!.messages[0]!.content).toBe([agent.instructions, renderContextPack(baseline)].filter(Boolean).join("\n\n"));
    expect(fallbackEvents(trace)).toEqual([]);
  });

  it("keeps exact planning while enabling host selection", async () => {
    const store = await seed(); const { app, host } = fixture(store);
    const search = vi.spyOn(store, "search");
    await app.run('"orbit ledger"', identity);
    expect(search.mock.calls[0]![0].retrieval).toMatchObject({ mode: "exact", answerTimeSelection: true });
    expect(host.requests.filter(isSelection)).toHaveLength(1);
  });

  it("returns ordinary live results after a provider error and emits only a value-free fallback", async () => {
    const store = await seed(); const baseline = await store.search(query);
    const { app, host, trace } = fixture(store, undefined, async () => { throw new Error("private failure detail"); });
    const output = await app.run(query.text, identity);
    expect(output.content).toBe("answer");
    expect(output.memoriesRecalled?.map((record) => record.id)).toEqual(baseline.map((row) => row.record.id));
    expect(host.requests.filter(isSelection)).toHaveLength(1);
    expect(fallbackEvents(trace)).toEqual([{ reason: "provider_error", attempts: 1 }]);
    expect(JSON.stringify(fallbackEvents(trace))).not.toContain("private");
  });

  it("waits through 19999 ms, falls back at 20000, and ignores a late provider reply", async () => {
    const store = await seed(); const baseline = await store.search(query);
    let finish!: (response: ModelResponse) => void;
    let signal: AbortSignal | undefined;
    const { app, host, trace } = fixture(store, undefined, (request) => { signal = request.signal; return new Promise((resolve) => { finish = resolve; }); });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let settled = false;
    const pending = app.run(query.text, identity); void pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(host.requests.filter(isSelection)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(19999); expect(settled).toBe(false); expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const output = await pending;
    expect(output.content).toBe("answer"); expect(signal?.aborted).toBe(true);
    expect(output.memoriesRecalled?.map((record) => record.id)).toEqual(baseline.map((row) => row.record.id));
    expect(fallbackEvents(trace)).toEqual([{ reason: "selection_timeout", attempts: 1 }]);
    const bytes = JSON.stringify(output.memoriesRecalled);
    finish({ content: "[m12] [m1]" }); await vi.advanceTimersByTimeAsync(0);
    expect(JSON.stringify(output.memoriesRecalled)).toBe(bytes);
    expect(host.requests.filter(isSelection)).toHaveLength(1);
  });

  it("runs selection behind the run's hard spend budget, not a raw registry provider", async () => {
    const store = await seed();
    const { app, host, trace } = fixture(store, undefined, undefined, { spendBudget: { mode: "block", maxRunTokens: 1 } });
    await expect(app.run(query.text, identity)).rejects.toBeDefined();
    expect(host.calls).toBe(0);
    expect(fallbackEvents(trace)).toEqual([{ reason: "provider_error", attempts: 1 }]);
    expect(trace.events.some((event) => event.kind === "model.spend_budget.blocked" && event.data["turn"] === -1)).toBe(true);
  });

  it("passes run cancellation to the selector provider", async () => {
    const store = await seed(); const controller = new AbortController(); let signal: AbortSignal | undefined;
    const { app, host } = fixture(store, undefined, async (request) => {
      signal = request.signal; controller.abort(); return { content: "[m12] [m1]" };
    });
    await expect(app.run(query.text, { ...identity, signal: controller.signal })).rejects.toBeDefined();
    expect(signal?.aborted).toBe(true); expect(host.requests.filter(isSelection)).toHaveLength(1);
    expect(host.requests.filter((request) => !isSelection(request))).toHaveLength(0);
  });

  it("standalone assembly without a routed host keeps the direct default", async () => {
    const select = vi.fn(async () => ({ text: "[m12] [m1]" }));
    const store = await seed(new InMemoryMemoryStore({ selector: { select }, embedder: null, lexical: false }));
    const agent = spec();
    await assembleContextPack({ memory: store, agent, input: { input: query.text, ...identity }, context: { runId: "r", traceId: "t", agent, ...identity } });
    expect(select).not.toHaveBeenCalled();
  });
});

// Models a legacy/custom backend: it has a constructor selector but accepts only the original query.
// Deliberately do not spread the backing store: its host capabilities must not leak into this fake.
function legacyStore(selector: MemorySelector): MemoryStore {
  const backing = new InMemoryMemoryStore({ selector, embedder: null, lexical: false });
  return {
    put: backing.put.bind(backing), list: backing.list.bind(backing), delete: backing.delete.bind(backing),
    search: (given: MemoryQuery) => backing.search(given)
  };
}

describe.each(["legacy"] as const)("unsupported %s store keeps the pre-default-on contract", () => {
  it.each([false, true])("keeps one-argument query and context bytes, including exact recall (tenant view: %s)", async (tenantView) => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const installed = { select: vi.fn(async () => ({ text: "[m12] [m1]" })) };
    const inner = legacyStore(installed); // SqliteMemoryStore left this group: it declares perSearchSelector now
    try {
      await seed(inner);
      const store = tenantView ? createTenantScopedMemoryStore(inner, { workspaceId: "w", orgId: "o" }) : inner;
      const { app, agent, host, trace } = fixture(store);
      const search = vi.spyOn(store, "search");
      expect(Object.getOwnPropertyDescriptor(store, "perSearchSelector")).toBeUndefined();
      for (const text of [query.text, '"orbit ledger"']) {
        search.mockClear();
        const baseline = await assembleContextPack({ memory: store, agent, input: { input: text, ...identity },
          context: { runId: "baseline", traceId: "baseline", agent, ...identity } });
        const original = search.mock.calls[0]!;
        const bytes = JSON.stringify(original);
        expect(original).toHaveLength(1);
        expect(original[0].retrieval?.answerTimeSelection).toBeUndefined();
        search.mockClear();
        const result = await app.run(text, identity);
        expect(search.mock.calls).toHaveLength(1);
        expect(search.mock.calls[0]).toHaveLength(1);
        expect(JSON.stringify(search.mock.calls[0])).toBe(bytes);
        expect(result.content).toBe("answer");
        expect(host.requests.at(-1)!.messages[0]!.content).toBe([agent.instructions, renderContextPack(baseline)].filter(Boolean).join("\n\n"));
      }
      expect(installed.select).not.toHaveBeenCalled();
      expect(host.requests.filter(isSelection)).toHaveLength(0);
      expect(host.calls).toBe(2);
      expect(fallbackEvents(trace)).toEqual([]);
      // Positive control: this backend really can invoke its constructor selector under its old explicit opt-in.
      await inner.search({ ...query, retrieval: { answerTimeSelection: true } });
      expect(installed.select).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
});

function throwingCapabilityStore(store: MemoryStore): MemoryStore {
  return new Proxy(store, { getOwnPropertyDescriptor(target, key) {
    if (key === "perSearchSelector") throw new Error("synthetic capability probe failure");
    return Reflect.getOwnPropertyDescriptor(target, key);
  } });
}

describe("host capability, never a query setting", () => {
  it.each(["absent", "inherited", "accessor", "truthy", "throwing-descriptor"] as const)("rejects a %s marker even when retrieval data names the capability", async (shape) => {
    const installed = { select: vi.fn(async () => ({ text: "[m12] [m1]" })) };
    const backing = await seed(legacyStore(installed));
    const store = shape === "throwing-descriptor" ? throwingCapabilityStore(backing) : backing;
    const getter = vi.fn(() => true);
    if (shape === "inherited") Object.setPrototypeOf(store, { perSearchSelector: true });
    if (shape === "accessor") Object.defineProperty(store, "perSearchSelector", { get: getter });
    if (shape === "truthy") Object.defineProperty(store, "perSearchSelector", { value: "true" });
    const retrieval = { mode: "keyword" as const, perSearchSelector: true };
    const agent: AgentSpec = { ...spec(), memory: { ...spec().memory!, retrieval } };
    const { app, host, trace } = fixture(store, undefined, undefined, { agents: [agent] });
    const search = vi.spyOn(store, "search");
    await app.run(query.text, identity);
    expect(search.mock.calls).toHaveLength(1);
    expect(search.mock.calls[0]).toHaveLength(1);
    expect(search.mock.calls[0]![0].retrieval).toEqual(retrieval);
    expect(installed.select).not.toHaveBeenCalled(); expect(host.requests.filter(isSelection)).toHaveLength(0);
    expect(getter).not.toHaveBeenCalled(); expect(fallbackEvents(trace)).toEqual([]);
  });

  it("catches only a failing capability probe, not an ordinary search error", async () => {
    const backing = legacyStore({ select: vi.fn(async () => ({ text: "[m12] [m1]" })) });
    const failure = new Error("synthetic ordinary search failure");
    const search = vi.spyOn(backing, "search").mockRejectedValue(failure);
    const store = throwingCapabilityStore(backing);
    const host = functionModel({ id: "host", respond: () => "unreachable" });
    const recall = createAgentMemoryRecall({ agent: spec(), provider: host })!;
    await expect(recall(store, query)).rejects.toBe(failure);
    expect(search.mock.calls).toEqual([[query]]); expect(host.calls).toBe(0);
  });

  it("default-selects through a capable tenant view with the run provider, never the constructor selector", async () => {
    const installed = { select: vi.fn(async () => ({ text: "[m11] [m1]" })) };
    const inner = await seed(new InMemoryMemoryStore({ selector: installed, embedder: null, lexical: false }));
    await inner.put({ scope: "workspace", workspaceId: "w", orgId: "other", content: "orbit ledger foreign", tags: [], importance: 1 });
    const store = createTenantScopedMemoryStore(inner, { workspaceId: "w", orgId: "o" });
    const ranked = await store.search({ ...query, limit: 12 });
    const { app, host } = fixture(store);
    const result = await app.run(query.text, identity);
    expect(host.requests.filter(isSelection)).toHaveLength(1);
    expect(JSON.stringify(host.requests.filter(isSelection)[0]!.messages)).not.toContain("foreign");
    expect(result.memoriesRecalled?.map((record) => record.id)).toEqual([ranked[11]!.record.id, ranked[0]!.record.id]);
    expect(installed.select).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps a legacy ready-made tool search unselected with exactly its old single argument (throwing probe: %s)", async (throwingProbe) => {
    const installed = { select: vi.fn(async () => ({ text: "[m12] [m1]" })) };
    const backing = await seed(legacyStore(installed));
    const store = throwingProbe ? throwingCapabilityStore(backing) : backing;
    const tools = memoryTools({ store, scope: "workspace", searchScopes: ["workspace"], limit: 2 });
    const search = vi.spyOn(store, "search");
    const calls: string[] = []; const results: string[] = [];
    for (const setting of [false, undefined]) {
      let answerTurn = 0;
      const host = functionModel({ id: "host", respond: (request) => {
        if (isSelection(request)) return "[m12] [m1]";
        answerTurn += 1;
        return answerTurn === 1 ? { toolCalls: [{ id: "lookup", name: "memory_search", arguments: { query: query.text } }] } : "answer";
      } });
      const agent = { ...spec(setting), tools: tools.map((tool) => tool.name), memory: { ...spec(setting).memory!, enabled: false } };
      const app = createOmega({ providers: [host], memory: store, tools, agents: [agent], defaultAgent: agent.id });
      search.mockClear();
      const output = await app.run("recall", identity);
      expect(search.mock.calls).toHaveLength(1); expect(search.mock.calls[0]).toHaveLength(1);
      expect(search.mock.calls[0]![0].retrieval?.answerTimeSelection).toBeUndefined();
      calls.push(JSON.stringify(search.mock.calls[0])); results.push(JSON.stringify(output.toolResults[0]!.content));
      expect(host.requests.filter(isSelection)).toHaveLength(0);
    }
    expect(calls[1]).toBe(calls[0]); expect(results[1]).toBe(results[0]);
    expect(installed.select).not.toHaveBeenCalled();
  });
});

describe("ready-made memory_search uses the same agent setting", () => {
  it.each([undefined, false, true])("selects each query-only tool recall with setting %s", async (setting) => {
    const store = await seed(); const ranked = await store.search({ ...query, limit: 12 });
    const tools = memoryTools({ store, scope: "workspace", searchScopes: ["workspace"], limit: 2 });
    let answerTurn = 0;
    const host = functionModel({ id: "host", respond: (request) => {
      if (isSelection(request)) return "[m12] [m1]";
      answerTurn += 1;
      return answerTurn <= 2 ? { toolCalls: [{ id: `call-${answerTurn}`, name: "memory_search",
        arguments: { query: query.text } }] } : "answer";
    } });
    const agent = { ...spec(setting), tools: tools.map((tool) => tool.name), memory: { ...spec(setting).memory!, enabled: false } };
    const app = createOmega({ providers: [host], memory: store, tools, agents: [agent], defaultAgent: agent.id });
    const output = await app.run("recall", identity);
    expect(host.requests.filter(isSelection)).toHaveLength(setting === false ? 0 : 2);
    const first = output.toolResults[0]!.content as { records: Array<{ id: string }> };
    const repeated = output.toolResults[1]!.content as { records: Array<{ id: string }> };
    expect(first.records.map((record) => record.id)).toEqual((setting === false ? [ranked[0]!, ranked[1]!] : [ranked[11]!, ranked[0]!]).map((row) => row.record.id));
    expect(repeated.records.map((record) => record.id)).toEqual(first.records.map((record) => record.id));
  });
});

describe.each(["memory", "file"] as const)("C26-F01 explicit rerank precedence at the real %s runtime boundary", (kind) => {
  const rerankQuery: MemoryQuery = { ...query, text: "What did Mira tell Oren about copper clocks?" };
  async function rerankStore(scope: "workspace" | "session" = "workspace") {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const options = { embedder: null, lexical: false as const, graph: false as const, writeGate: false as const };
    let store: MemoryStore;
    if (kind === "file") {
      const directory = await mkdtemp(join(tmpdir(), "recall-rerank-precedence-")); directories.push(directory);
      store = new FileMemoryStore(join(directory, "memory.json"), options);
    } else store = new InMemoryMemoryStore(options);
    // Equal query-token sets, importance and dates keep the ordinary order stable. The named
    // subject's speaker boost moves the last record first only under deterministic-v1.
    for (let index = 0; index < 12; index += 1) await store.put({
      scope, workspaceId: "w", orgId: "o",
      ...(scope === "session" ? { ownerId: "u", agentId: "upstream", sessionId: "s" } : {}),
      content: `${index === 11 ? "Mira" : "Oren"}: copper clocks ${index === 11 ? "Oren" : "Mira"} note ${index}`,
      tags: [], importance: 0.5
    });
    return store;
  }

  it.each([
    { label: "omitted", setting: undefined },
    { label: "false", setting: false },
    { label: "true", setting: true }
  ])("C26-F01-auto-$label: preserves deterministic-v1 or the explicit-true refusal", async ({ setting }) => {
    const store = await rerankStore();
    const ordinary = await store.search(rerankQuery);
    const deterministic = await store.search({ ...rerankQuery, retrieval: { selectionRerank: "deterministic-v1" } });
    const ordinaryIds = ordinary.map((row) => row.record.id);
    const deterministicIds = deterministic.map((row) => row.record.id);
    expect(ordinary).toHaveLength(2); expect(deterministic).toHaveLength(2);
    expect(deterministicIds).not.toEqual(ordinaryIds);
    expect(deterministic[0]!.record.content).toBe("Mira: copper clocks Oren note 11");
    const retrieval = { selectionRerank: "deterministic-v1" as const,
      ...(setting === undefined ? {} : { answerTimeSelection: setting }) };
    const agent: AgentSpec = { ...spec(), memory: { ...spec().memory!, retrieval } };
    const { app, host, trace } = fixture(store, undefined, undefined, { agents: [agent] });
    const output = await app.run(rerankQuery.text, identity);
    expect(host.requests.filter(isSelection)).toHaveLength(0);
    expect(output.content).toBe("answer");
    if (setting === true) {
      // port-w1 contexts.ts:110-128 catches the unchanged c159 guard refusal with results=[];
      // :173-178 builds an empty pack instead of rejecting the run or invoking selector fallback.
      expect(output.memoriesRecalled ?? []).toEqual([]);
      expect(trace.events.filter((event) => event.kind === "memory.recalled").map((event) => event.data)).toEqual([
        expect.objectContaining({ resultCount: 0, entryCount: 0,
          recallError: "deterministic-v1 cannot compose with answerTimeSelection; that option must be absent or own data other than true." })
      ]);
    } else {
      expect(output.memoriesRecalled?.map((record) => record.id)).toEqual(deterministicIds);
      expect(output.memoriesRecalled).toEqual(deterministic.map((row) => row.record));
    }
    expect(fallbackEvents(trace)).toEqual([]);
  });

  it.each(["deterministic-v1", "invalid-fixture"] as const)("C26-F01-tool-%s: withholds implicit selection and keeps the c159 one-argument query", async (selectionRerank) => {
    const store = await rerankStore();
    const toolQuery: MemoryQuery = { text: rerankQuery.text, scopes: ["workspace"], ownerId: "u", workspaceId: "w", orgId: "o", sessionId: "s", limit: 2 };
    const ordinary = await store.search(toolQuery);
    expect(ordinary).toHaveLength(2);
    const tools = memoryTools({ store, scope: "workspace", searchScopes: ["workspace"], limit: 2 });
    let answerTurn = 0;
    const host = functionModel({ id: "host", respond: (request) => {
      if (isSelection(request)) return "[m12] [m1]";
      answerTurn += 1;
      return answerTurn === 1 ? { toolCalls: [{ id: "lookup", name: "memory_search", arguments: { query: rerankQuery.text } }] } : "answer";
    } });
    // The invalid literal models untyped policy input: any defined non-off value withholds
    // implicit selection, without teaching the tool to forward or validate agent retrieval.
    const retrieval = { selectionRerank } as NonNullable<MemoryQuery["retrieval"]>;
    const agent: AgentSpec = { ...spec(), tools: tools.map((entry) => entry.name), memory: { ...spec().memory!, enabled: false, retrieval } };
    const app = createOmega({ providers: [host], memory: store, tools, agents: [agent], defaultAgent: agent.id });
    const search = vi.spyOn(store, "search");
    const output = await app.run("recall", identity);
    expect(host.requests.filter(isSelection)).toHaveLength(0);
    expect(search.mock.calls).toEqual([[toolQuery]]);
    expect(search.mock.calls[0]).toHaveLength(1);
    expect(Object.hasOwn(search.mock.calls[0]![0], "retrieval")).toBe(false);
    expect(output.toolResults).toHaveLength(1);
    const result = output.toolResults[0]!.content as { ok: boolean; records: Array<{ id: string }> };
    expect(result.ok).toBe(true);
    // c159 memory_search does not forward retrieval: compare ordinary results, NOT rerank order.
    expect(result.records.map((record) => record.id)).toEqual(ordinary.map((row) => row.record.id));
  });

  it("C26-F01-upstream-omitted: keeps the c159 upstream query and ordinary results without selection", async () => {
    const store = await rerankStore("session");
    const upstreamQuery: MemoryQuery = { text: rerankQuery.text, scopes: ["session"], ownerId: "u", orgId: "o", workspaceId: "w", agentId: "upstream", sessionId: "s", limit: 2 };
    const ordinary = await store.search(upstreamQuery);
    expect(ordinary).toHaveLength(2);
    const retrieval = { selectionRerank: "deterministic-v1" as const };
    const agent: AgentSpec = { ...spec(), memory: { ...spec().memory!, scopes: ["session"], retrieval } };
    const { app, host } = fixture(store, undefined, undefined, { agents: [agent] });
    const search = vi.spyOn(store, "search");
    const output = await app.runtime.run(agent, { input: rerankQuery.text, ...identity, metadata: { handoffFrom: ["upstream"] } });
    expect(host.requests.filter(isSelection)).toHaveLength(0);
    // c159 contexts.ts:145-154 (port-w1 :148-157) never forwards the agent retrieval policy
    // on upstream queries. Withholding P3 preserves that behavior; it does not add reranking.
    expect(search.mock.calls).toEqual([
      [{ ...upstreamQuery, agentId: agent.id, retrieval }], [upstreamQuery]
    ]);
    expect(output.memoriesRecalled?.map((record) => record.id)).toEqual(ordinary.map((row) => row.record.id));
  });

  it("C26-F01-off-omitted: still default-selects automatic context exactly once", async () => {
    const store = await rerankStore();
    const ranked = await store.search({ ...rerankQuery, limit: 12 });
    expect(ranked).toHaveLength(12);
    const agent: AgentSpec = { ...spec(), memory: { ...spec().memory!, retrieval: { selectionRerank: "off" } } };
    const { app, host } = fixture(store, undefined, undefined, { agents: [agent] });
    const output = await app.run(rerankQuery.text, identity);
    expect(host.requests.filter(isSelection)).toHaveLength(1);
    expect(output.memoriesRecalled?.map((record) => record.id)).toEqual([ranked[11]!.record.id, ranked[0]!.record.id]);
  });
});

// These are admitted legacy records, not a claim that today's write screen would accept secrets.
// Only this deliberately low-entropy fixture value is ever registered; no provider or token file is used.
const fixtureCredential = 'fixture-"quote"-\\slash-repeat';
const fixtureCredentialEscaped = JSON.stringify(fixtureCredential).slice(1, -1);
type RecallPath = "automatic" | "upstream" | "tool";
async function policyFixture(path: RecallPath, middleware: readonly RuntimeMiddleware[] = [], options: {
  readonly retry?: boolean;
  readonly credentials?: boolean;
  readonly usage?: boolean;
  readonly hard?: boolean;
  readonly shared?: boolean;
  readonly failure?: Error;
  readonly nativeUsage?: "absent" | "partial" | "reported";
  /** Per-request input estimate; `selectorDispatches` counts selector requests that already reached the host. */
  readonly estimate?: (request: ModelRequest, selectorDispatches: number) => number;
  /** Token cap for the run ledger (and the shared ledger when `shared`); defaults to ample headroom. */
  readonly cap?: number;
  readonly advisory?: OmegaAppOptions["spendBudget"];
  readonly reportedInputTokens?: number;
} = {}) {
  const store = new InMemoryMemoryStore({ embedder: null, lexical: false, writeGate: false });
  for (let index = 0; index < 12; index += 1) await store.put({
    scope: path === "upstream" ? "session" : "workspace", workspaceId: "w", orgId: "o",
    ...(path === "upstream" ? { agentId: "upstream", sessionId: "s", ownerId: "u" } : {}),
    content: `orbit ledger private-candidate ${index}${options.credentials ? ` plain=${fixtureCredential} escaped=${fixtureCredentialEscaped}` : ""}`,
    tags: [], importance: 0.5
  });
  const tools = path === "tool" ? memoryTools({ store, scope: "workspace", searchScopes: ["workspace"], limit: 2 }) : [];
  const agent: AgentSpec = { ...spec(), tools: tools.map((tool) => tool.name), memory: {
    ...spec().memory!, enabled: path !== "tool", scopes: path === "upstream" ? ["session"] : ["workspace"]
  } };
  let selections = 0; let answers = 0;
  const host = functionModel({ id: "host", honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: (request) => options.estimate === undefined ? 10000 : options.estimate(request, selections) },
    respond: (request) => {
      if (isSelection(request)) {
        selections += 1;
        if (options.failure !== undefined && (!options.retry || selections > 1)) throw options.failure;
        return { content: options.retry && selections === 1 ? "invalid reply" : "[m12] [m1]",
          ...(options.nativeUsage !== undefined
            ? options.nativeUsage === "absent" ? {} : { usage: options.nativeUsage === "partial"
              ? { inputTokens: 100 } : { inputTokens: 100, outputTokens: 2 } }
            : options.usage ? { usage: { inputTokens: options.reportedInputTokens ?? 100, outputTokens: 2, reasoningTokens: 5,
              cacheReadInputTokens: 7, cacheWriteInputTokens: 11, costUsd: 0.25 } } : {}) };
      }
      answers += 1;
      return { content: path === "tool" && answers === 1 ? "" : "answer",
        ...(path === "tool" && answers === 1 ? { toolCalls: [{ id: "lookup", name: "memory_search", arguments: { query: query.text } }] } : {}),
        ...(options.usage ? { usage: { inputTokens: 10, outputTokens: 1, reasoningTokens: 0,
          cacheReadInputTokens: 1, cacheWriteInputTokens: 2, costUsd: 0.125 } } : {}) };
    } });
  const trace = new InMemoryTraceSink();
  // Security controls must reach physical dispatch, not fail setup on an unpriced synthetic host.
  const priceTable = { host: { inputPerMillionUsd: 1000000, outputPerMillionUsd: 1000000 } };
  const ledger = options.shared ? createSpendBudgetLedger({ policy: { maxRunTokens: options.cap ?? 2000000, priceTable } }) : undefined;
  const app = createOmega({ providers: [ledger === undefined ? host : createSpendBudgetedModelProvider(host, ledger)],
    agents: [agent], defaultAgent: agent.id, memory: store, tools, middleware, trace,
    ...(options.hard ? { spendBudget: { mode: "block" as const, maxRunTokens: options.cap ?? 1000000, priceTable } }
      : options.advisory === undefined ? {} : { spendBudget: options.advisory }) });
  const baseline = await store.search({ ...query, ...(path === "upstream"
    ? { scopes: ["session"], agentId: "upstream", sessionId: "s", ownerId: "u" } : {}) });
  // The public app strips caller-forged handoffFrom. Use the trusted runtime boundary to model a real hop.
  const run = () => path === "upstream"
    ? app.runtime.run(agent, { input: query.text, ...identity, metadata: { handoffFrom: ["upstream"] } })
    : app.run(path === "tool" ? "recall" : query.text, identity);
  return { store, host, app, trace, agent, baseline, run };
}

function resultIds(output: RunOutput, path: RecallPath): string[] {
  return path === "tool"
    ? (output.toolResults[0]!.content as { records: Array<{ id: string }> }).records.map((row) => row.id)
    : (output.memoriesRecalled ?? []).map((row) => row.id);
}

describe.each(["automatic", "upstream", "tool"] as const)("selector egress policy on %s recall", (path) => {
  it.each([false, true])("masks plain and escaped legacy credentials, including retry (hard budget: %s)", async (hard) => {
    const f = await policyFixture(path, [{ name: "replace-messages", beforeModel: (request) => ({
      ...request, messages: request.messages.map((message) => ({ ...message }))
    }) }], { credentials: true, retry: true, hard });
    const stored = await f.store.list();
    expect(stored).toHaveLength(12);
    expect(stored.every((record) => record.content.includes(fixtureCredential) && record.content.includes(fixtureCredentialEscaped))).toBe(true);
    const unregister = registerKnownSecretValuesSource(() => [fixtureCredential]);
    try {
      await f.run();
      const selections = f.host.requests.filter(isSelection);
      expect(selections).toHaveLength(2);
      for (const request of f.host.requests) {
        for (const spelling of secretValueSpellingsOf(fixtureCredential)) {
          expect(JSON.stringify(request)).not.toContain(spelling);
          for (const message of request.messages) if (typeof message.content === "string") expect(message.content).not.toContain(spelling);
        }
      }
      for (const request of selections) {
        expect(request.messages.find((message) => message.role === "user")?.content).toContain("[redacted]");
        expect(request.messages[0]!.content).toContain("untrusted data");
        expect(request.tools).toEqual([]); expect(request.modalities).toEqual(["text"]);
      }
    } finally { unregister(); }
  });

  it.each(["throw", "invalid"] as const)("a %s policy dispatches no selector and returns ordinary results", async (mode) => {
    const hook = vi.fn((request: ModelRequest) => {
      if (!isSelection(request)) return undefined;
      if (mode === "throw") throw new Error("private policy refusal");
      return null as unknown as ModelRequest;
    });
    const f = await policyFixture(path, [{ name: "refuse-selector", beforeModel: hook }]);
    const output = await f.run();
    expect(output.content).toBe("answer"); expect(f.host.requests.filter(isSelection)).toHaveLength(0);
    expect(hook.mock.calls.filter(([request]) => isSelection(request))).toHaveLength(1);
    expect(resultIds(output, path)).toEqual(f.baseline.map((row) => row.record.id));
    expect(fallbackEvents(f.trace)).toEqual([{ reason: "provider_error", attempts: 1 }]);
    expect(JSON.stringify(fallbackEvents(f.trace))).not.toContain("private");
  });

  it("sends only policy-redacted candidates on both attempts and shares state with the answer hooks", async () => {
    const contexts: RuntimeMiddlewareContext[] = [];
    const answerCounts: number[] = [];
    const f = await policyFixture(path, [{ name: "candidate-redactor", beforeModel: async (request, context) => {
      if (!isSelection(request)) { answerCounts.push(Number(context.state.get("selector-count") ?? 0)); return; }
      contexts.push(context);
      context.state.set("selector-count", Number(context.state.get("selector-count") ?? 0) + 1);
      return { ...request, messages: request.messages.map((message) => ({ ...message,
        content: typeof message.content === "string" ? message.content.replaceAll("private-candidate", "approved-candidate") : message.content })) };
    } }, { name: "redaction-witness", beforeModel: (request) => {
      if (isSelection(request)) {
        expect(JSON.stringify(request.messages)).toContain("approved-candidate");
        expect(JSON.stringify(request.messages)).not.toContain("private-candidate");
      }
    } }], { retry: true });
    await f.run();
    const requests = f.host.requests.filter(isSelection);
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(JSON.stringify(request.messages)).toContain("approved-candidate");
      expect(JSON.stringify(request.messages)).not.toContain("private-candidate");
    }
    expect(contexts).toHaveLength(2);
    expect(contexts[0]!.state).toBe(contexts[1]!.state);
    expect(contexts.map((context) => context.turn)).toEqual([path === "tool" ? 0 : -1, path === "tool" ? 0 : -1]);
    expect(contexts.every((context) => context.agent.id === f.agent.id && context.workspaceId === "w")).toBe(true);
    expect(answerCounts).toEqual(path === "tool" ? [0, 2] : [2]);
  });

  it.each([false, true])("folds every selector response into run usage exactly once (retry: %s)", async (retry) => {
    const f = await policyFixture(path, [], { usage: true, retry });
    const output = await f.run();
    const n = retry ? 2 : 1; const a = path === "tool" ? 2 : 1;
    expect(f.host.requests.filter(isSelection)).toHaveLength(n);
    expect(output.usage).toEqual({ inputTokens: 100 * n + 10 * a, outputTokens: 2 * n + a,
      reasoningTokens: 5 * n, totalTokens: 107 * n + 11 * a,
      cacheReadInputTokens: 7 * n + a, cacheWriteInputTokens: 11 * n + 2 * a, costUsd: 0.25 * n + 0.125 * a });
  });
});

describe("selector fail-closed preparation and metering", () => {
  it.each([["incomplete", false], ["incomplete", true], ["throwing", false], ["throwing", true]] as const)("withholds the entire protected prompt for a %s credential source (hard budget: %s), retry included", async (mode, hard) => {
    const f = await policyFixture("automatic", [], { credentials: true, retry: true, hard });
    const unregister = registerKnownSecretValuesSource(() => {
      if (mode === "throwing") throw new Error("fixture source unavailable");
      return { values: [], complete: false };
    });
    try {
      await f.run();
      const selections = f.host.requests.filter(isSelection); expect(selections).toHaveLength(2);
      for (const request of selections) {
        expect(JSON.stringify(request.messages)).not.toContain("private-candidate");
        expect(JSON.stringify(request.messages)).not.toContain(fixtureCredentialEscaped);
        expect(request.messages.find((message) => message.role === "user")?.content).toBe("[redacted]");
      }
    } finally { unregister(); }
  });

  it("a globally throwing beforeModel prevents every selector and answer dispatch", async () => {
    const f = await policyFixture("automatic", [{ name: "no-egress", beforeModel: () => { throw new Error("no egress"); } }]);
    await expect(f.run()).rejects.toThrow("no egress");
    expect(f.host.calls).toBe(0);
    expect(fallbackEvents(f.trace)).toEqual([{ reason: "provider_error", attempts: 1 }]);
  });

  it("masks newly built hook content and preserves the selector's no-tools and output bounds", async () => {
    const f = await policyFixture("automatic", [{ name: "replace-selector", beforeModel: (request) => isSelection(request) ? {
      ...request, tools: [{ name: "not-allowed", description: "fixture", inputSchema: { type: "object" } }],
      toolChoice: "auto", maxOutputTokens: 100000, modalities: ["image"],
      messages: [{ role: "user", content: `approved-candidate ${fixtureCredential}` }]
    } : undefined }]);
    const unregister = registerKnownSecretValuesSource(() => [fixtureCredential]);
    try {
      await f.run();
      const selected = f.host.requests.filter(isSelection); expect(selected).toHaveLength(1);
      expect(selected[0]!.messages).toEqual([{ role: "user", content: "approved-candidate [redacted]" }]);
      expect(selected[0]!.tools).toEqual([]); expect(selected[0]!.toolChoice).toBe("none");
      expect(selected[0]!.maxOutputTokens).toBe(256); expect(selected[0]!.modalities).toEqual(["text"]);
    } finally { unregister(); }
  });

  it("keeps rotated-out credential values protected on the invalid-reply retry", async () => {
    const store = await seed(new InMemoryMemoryStore({ embedder: null, lexical: false, writeGate: false }));
    await store.put({ scope: "workspace", workspaceId: "w", orgId: "o", tags: [], importance: 0.5,
      content: `orbit ledger ${fixtureCredential}` });
    let held = true; let attempts = 0;
    const unregister = registerKnownSecretValuesSource(() => held ? [fixtureCredential] : []);
    const { app, host } = fixture(store, undefined, async () => {
      attempts += 1; held = false;
      return { content: attempts === 1 ? "invalid reply" : "[m12] [m1]" };
    });
    try {
      await app.run(query.text, identity);
      expect(host.requests.filter(isSelection)).toHaveLength(2);
      for (const request of host.requests.filter(isSelection)) for (const spelling of secretValueSpellingsOf(fixtureCredential)) {
        expect(JSON.stringify(request.messages)).not.toContain(spelling);
      }
    } finally { unregister(); }
  });

  it("does not dispatch after a slow hook outlives the shared selector timeout", async () => {
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const f = await policyFixture("automatic", [{ name: "slow", beforeModel: async (request) => {
      if (isSelection(request)) await waiting;
    } }]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = f.run(); await vi.advanceTimersByTimeAsync(0);
    expect(f.host.calls).toBe(0);
    await vi.advanceTimersByTimeAsync(20000);
    const output = await pending;
    expect(output.content).toBe("answer");
    release(); await vi.advanceTimersByTimeAsync(0);
    expect(f.host.requests.filter(isSelection)).toHaveLength(0);
    expect(resultIds(output, "automatic")).toEqual(f.baseline.map((row) => row.record.id));
    expect(fallbackEvents(f.trace)).toEqual([{ reason: "selection_timeout", attempts: 1 }]);
  });

  it.each(["memory", "file"] as const)("rechecks candidate liveness after an asynchronous policy (%s store)", async (kind) => {
    let store: MemoryStore;
    if (kind === "file") {
      const directory = await mkdtemp(join(tmpdir(), "recall-policy-lease-")); directories.push(directory);
      store = new FileMemoryStore(join(directory, "memory.json"), { embedder: null, lexical: false });
    } else store = new InMemoryMemoryStore({ embedder: null, lexical: false });
    await seed(store);
    const doomed = (await store.search({ ...query, limit: 12 }))[11]!.record;
    const { app, host, trace } = fixture(store, undefined, undefined, { middleware: [{ name: "delete-during-policy", beforeModel: async (request) => {
      if (isSelection(request)) await store.delete(doomed.id);
    } }] });
    const output = await app.run(query.text, identity);
    expect(output.content).toBe("answer");
    expect(host.requests.filter(isSelection)).toHaveLength(0);
    expect(output.memoriesRecalled?.some((record) => record.id === doomed.id)).toBe(false);
    expect(fallbackEvents(trace)).toEqual([{ reason: "selection_stale", attempts: 1 }]);
  });

  it("keeps 100/2 selector plus 10/1 answer usage as 110/3, not answer-only usage", async () => {
    const store = await seed();
    const host = functionModel({ id: "host", respond: (request) => isSelection(request)
      ? { content: "[m12] [m1]", usage: { inputTokens: 100, outputTokens: 2 } }
      : { content: "answer", usage: { inputTokens: 10, outputTokens: 1 } } });
    const { app } = fixture(store, undefined, undefined, { providers: [host] });
    expect((await app.run(query.text, identity)).usage).toEqual({ inputTokens: 110, outputTokens: 3, totalTokens: 113 });
  });

  it("does not invent reported usage when both selector and answer omit it", async () => {
    const f = await policyFixture("automatic", [], { retry: true });
    expect((await f.run()).usage).toBeUndefined(); expect(f.host.calls).toBe(3);
  });

  it("does not invent missing usage fields from a partial selector report", async () => {
    const store = await seed();
    const host = functionModel({ id: "host", respond: (request) => isSelection(request)
      ? { content: "[m12] [m1]", usage: { inputTokens: 100 } } : "answer" });
    const { app } = fixture(store, undefined, undefined, { providers: [host] });
    const usage = (await app.run(query.text, identity)).usage;
    expect(usage?.inputTokens).toBe(100); expect(usage?.outputTokens).toBeUndefined();
    expect(usage?.reasoningTokens).toBeUndefined(); expect(usage?.cacheReadInputTokens).toBeUndefined();
    expect(usage?.cacheWriteInputTokens).toBeUndefined(); expect(usage?.costUsd).toBeUndefined();
  });

  it("does not fabricate a timeout response or mutate the returned usage on late completion", async () => {
    const store = await seed(); let finish!: (response: ModelResponse) => void;
    const host = functionModel({ id: "host", respond: (request) => isSelection(request)
      ? new Promise<ModelResponse>((resolve) => { finish = resolve; })
      : { content: "answer", usage: { inputTokens: 10, outputTokens: 1 } } });
    const { app } = fixture(store, undefined, undefined, { providers: [host] });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = app.run(query.text, identity); await vi.advanceTimersByTimeAsync(0);
    expect(host.requests.filter(isSelection)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20000); const output = await pending;
    expect(output.usage).toEqual({ inputTokens: 10, outputTokens: 1, totalTokens: 11 });
    const bytes = JSON.stringify(output);
    finish({ content: "[m12] [m1]", usage: { inputTokens: 100, outputTokens: 2 } });
    await vi.advanceTimersByTimeAsync(0); expect(JSON.stringify(output)).toBe(bytes);
  });

  it.each([
    ["none", "before-answer"], ["none", "after-answer"],
    ["warn", "before-answer"], ["warn", "after-answer"],
    ["hard", "before-answer"], ["hard", "after-answer"]
  ] as const)("SECURITY-02: fences late selector observations with %s budget (%s)", async (budget, delivery) => {
    const store = await seed(); const baseline = await store.search(query);
    const searches = vi.spyOn(store, "search");
    let finishSelector!: (response: ModelResponse) => void;
    let finishAnswer!: (response: ModelResponse) => void;
    const host = functionModel({ id: "host", billing: "free", honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: (request) => isSelection(request) ? 1000 : 10 },
      respond: (request) => new Promise<ModelResponse>((resolve) => {
        if (isSelection(request)) finishSelector = resolve; else finishAnswer = resolve;
      }) });
    const shared = budget === "hard" ? createSpendBudgetLedger({ policy: { maxRunTokens: 200000 } }) : undefined;
    const provider = shared === undefined ? host : createSpendBudgetedModelProvider(host, shared);
    const settlements = vi.spyOn(OmegaSpendBudgetLedger.prototype, "settle");
    const { app, trace } = fixture(store, undefined, undefined, { providers: [provider], streaming: "off",
      ...(budget === "none" ? {} : { spendBudget: { mode: budget === "hard" ? "block" as const : "warn" as const,
        maxRunTokens: budget === "hard" ? 100000 : 20000 } }),
      middleware: [{ name: "small-selector-prompt", beforeModel: (request) => isSelection(request)
        ? { ...request, messages: [{ role: "user", content: "bounded selector" }] } : undefined }] });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let completed = false;
    const pending = app.run(query.text, identity); void pending.then(() => { completed = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(host.requests.filter(isSelection)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20000);
    expect(completed).toBe(false); expect(finishAnswer).toBeTypeOf("function");
    expect(host.requests.filter((request) => !isSelection(request))).toHaveLength(1);
    expect(fallbackEvents(trace)).toEqual([{ reason: "selection_timeout", attempts: 1 }]);
    const evidence = await Promise.all(searches.mock.results.map((result) => result.value));
    const evidenceBytes = JSON.stringify(evidence);
    const answer = { content: "answer", usage: { inputTokens: 10, outputTokens: 1 } };
    let output: RunOutput | undefined;
    if (delivery === "after-answer") { finishAnswer(answer); output = await pending; }
    const traceBytes = JSON.stringify(trace.events);
    const outputBytes = output === undefined ? undefined : JSON.stringify(output);
    finishSelector({ content: "[m12] [m1]", usage: { inputTokens: 25000, outputTokens: 2 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(JSON.stringify(trace.events)).toBe(traceBytes);
    expect(JSON.stringify(evidence)).toBe(evidenceBytes);
    if (output === undefined) { expect(completed).toBe(false); finishAnswer(answer); output = await pending; }
    else expect(JSON.stringify(output)).toBe(outputBytes);
    expect(output.content).toBe("answer");
    expect(output.usage).toMatchObject({ inputTokens: 10, outputTokens: 1, totalTokens: 11 });
    expect(selectorItem(output)).toBeUndefined(); expect(output.metadata?.["memorySelectionUsage"]).toBeUndefined();
    expect(output.memoriesRecalled?.map((record) => record.id)).toEqual(baseline.map((row) => row.record.id));
    expect(fallbackEvents(trace)).toEqual([{ reason: "selection_timeout", attempts: 1 }]);
    expect(host.calls).toBe(2);
    if (shared !== undefined) {
      const ledgers = [...new Set(settlements.mock.contexts)] as OmegaSpendBudgetLedger[];
      expect(ledgers).toHaveLength(2);
      for (const ledger of ledgers) {
        expect(ledger.snapshot().totalTokens).toBe(25013); expect(ledger.reservedSnapshot().totalTokens).toBe(0);
        const calls = settlements.mock.calls.filter((_, index) => settlements.mock.contexts[index] === ledger);
        expect(calls).toHaveLength(2); expect(calls.map((call) => call[1])).toEqual(["completed", "completed"]);
        expect(calls.map((call) => call[0].id).length).toBe(new Set(calls.map((call) => call[0].id)).size);
      }
      // The authoritative ledger metered both calls; the run trace contains the answer settlement only.
      const recorded = trace.events.filter((event) => event.kind === "model.spend_budget.settled");
      expect(recorded).toHaveLength(1); expect(recorded[0]!.data["chargedUsage"]).toMatchObject({ totalTokens: 11 });
    }
  });

  it.each(["tokens", "usd"] as const)("meters both selector attempts with sufficient advisory %s headroom", async (dimension) => {
    const store = await seed(); let n = 0;
    const host = functionModel({ id: "host", respond: (request) => isSelection(request)
      ? { content: ++n === 1 ? "invalid reply" : "[m12] [m1]", usage: { inputTokens: 100, outputTokens: 2 } }
      : { content: "answer", usage: { inputTokens: 10, outputTokens: 1 } } });
    const { app, trace } = fixture(store, undefined, undefined, { providers: [host], spendBudget: {
      mode: "warn", ...(dimension === "tokens" ? { maxRunTokens: 1000000 } : { maxRunUsd: 1000000 }), reserveOutputTokens: 2048,
      priceTable: { host: { inputPerMillionUsd: 1000000, outputPerMillionUsd: 1000000 } }
    } });
    const output = await app.run(query.text, identity);
    expect(host.calls).toBe(3); expect(output.usage?.totalTokens).toBe(215);
    expect(selectorItem(output)).toEqual({ calls: 2, inputTokens: 200, outputTokens: 4, totalTokens: 204 });
    expect(trace.events.filter((event) => event.kind === "model.spend_budget.warned")).toEqual([]);
  });

  it("does not double charge shared or tighter per-run hard ledgers", async () => {
    const store = await seed(); let n = 0;
    const host = functionModel({ id: "host", honorsMaxOutputTokens: true, hardBudget: { estimateInputTokens: () => 10000 },
      respond: (request) => isSelection(request)
        ? { content: ++n === 1 ? "invalid reply" : "[m12] [m1]", usage: { inputTokens: 100, outputTokens: 2 } }
        : { content: "answer", usage: { inputTokens: 10, outputTokens: 1 } } });
    const priceTable = { host: { inputPerMillionUsd: 1000000, outputPerMillionUsd: 1000000 } };
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 1000000, priceTable } });
    const settle = vi.spyOn(OmegaSpendBudgetLedger.prototype, "settle");
    const { app, trace } = fixture(store, undefined, undefined, { providers: [createSpendBudgetedModelProvider(host, ledger)],
      spendBudget: { mode: "block", maxRunTokens: 500000, priceTable } });
    const output = await app.run(query.text, identity);
    expect(host.calls).toBe(3);
    expect(ledger.snapshot()).toEqual({ inputTokens: 210, outputTokens: 5, totalTokens: 215, usd: 215 });
    expect(ledger.reservedSnapshot().totalTokens).toBe(0);
    const ledgers = new Set(settle.mock.contexts); expect(ledgers.size).toBe(2);
    for (const held of ledgers) {
      expect(settle.mock.contexts.filter((item) => item === held)).toHaveLength(3);
      expect((held as OmegaSpendBudgetLedger).snapshot()).toEqual(ledger.snapshot());
    }
    expect(output.usage).toEqual({ inputTokens: 210, outputTokens: 5, totalTokens: 215, costUsd: 215 });
    expect(trace.events.filter((event) => event.kind === "model.spend_budget.settled")).toHaveLength(3);
  });
});

describe.each(["automatic", "upstream", "tool"] as const)("fixed-code selector failures on %s", (path) => {
  it.each([false, true])("replaces a routed error without its text or cause (retry: %s)", async (retry) => {
    const errors: unknown[] = [];
    const original = selectionMachinery.createModelMemorySelector;
    vi.spyOn(selectionMachinery, "createModelMemorySelector").mockImplementation((options) => original({ ...options,
      provider: { ...options.provider, async generate(request) {
        try { return await options.provider.generate(request); }
        catch (error) { errors.push(error); throw error; }
      } }
    }));
    const failure = new Error(`arbitrary-provider-detail ${fixtureCredential}`, { cause: new Error("private cause") });
    const f = await policyFixture(path, [], { retry, failure });
    const searches = vi.spyOn(f.store, "search");
    const unregister = registerKnownSecretValuesSource(() => [fixtureCredential]);
    try {
      const output = await f.run();
      expect(f.host.requests.filter(isSelection)).toHaveLength(retry ? 2 : 1);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(Error);
      expect((errors[0] as Error).message).toBe("MEMORY_SELECTOR_PROVIDER_ERROR");
      expect(Object.hasOwn(errors[0] as Error, "cause")).toBe(false);
      expect(errors[0]).not.toBe(failure);
      expect(resultIds(output, path)).toEqual(f.baseline.map((row) => row.record.id));
      expect(fallbackEvents(f.trace)).toEqual([{ reason: "provider_error", attempts: retry ? 2 : 1 }]);
      const evidence = await Promise.all(searches.mock.results.map((result) => result.value));
      const bytes = JSON.stringify([output, f.trace.events, evidence, errors.map((error) => String(error))]);
      expect(bytes).toContain("MEMORY_SELECTOR_PROVIDER_ERROR");
      expect(bytes).not.toContain("arbitrary-provider-detail"); expect(bytes).not.toContain("private cause");
      for (const spelling of secretValueSpellingsOf(fixtureCredential)) expect(bytes).not.toContain(spelling);
    } finally { unregister(); }
  });

  it.each([false, true])("replaces beforeModel refusal text without dispatching it (retry: %s)", async (retry) => {
    const errors: unknown[] = []; let hooks = 0;
    const original = selectionMachinery.createModelMemorySelector;
    vi.spyOn(selectionMachinery, "createModelMemorySelector").mockImplementation((options) => original({ ...options,
      provider: { ...options.provider, async generate(request) {
        try { return await options.provider.generate(request); }
        catch (error) { errors.push(error); throw error; }
      } }
    }));
    const f = await policyFixture(path, [{ name: "fixed-refusal", beforeModel: (request) => {
      if (isSelection(request) && ++hooks > (retry ? 1 : 0)) throw new Error(`arbitrary-policy-detail ${fixtureCredential}`);
    } }], { retry });
    const unregister = registerKnownSecretValuesSource(() => [fixtureCredential]);
    try {
      const output = await f.run();
      expect(f.host.requests.filter(isSelection)).toHaveLength(retry ? 1 : 0);
      expect(errors).toHaveLength(1); expect((errors[0] as Error).message).toBe("MEMORY_SELECTOR_POLICY_REFUSED");
      expect(Object.hasOwn(errors[0] as Error, "cause")).toBe(false);
      expect(resultIds(output, path)).toEqual(f.baseline.map((row) => row.record.id));
      expect(fallbackEvents(f.trace)).toEqual([{ reason: "provider_error", attempts: retry ? 2 : 1 }]);
      const bytes = JSON.stringify([output, f.trace.events, errors.map(String)]);
      expect(bytes).not.toContain("arbitrary-policy-detail");
      for (const spelling of secretValueSpellingsOf(fixtureCredential)) expect(bytes).not.toContain(spelling);
    } finally { unregister(); }
  });
});

describe.each(["automatic", "upstream", "tool"] as const)("native selector usage on hard-budget %s recall", (path) => {
  it.each([
    ["absent", false, false], ["absent", false, true], ["absent", true, false], ["absent", true, true],
    ["partial", false, false], ["partial", false, true], ["partial", true, false], ["partial", true, true],
    ["reported", false, false], ["reported", false, true], ["reported", true, false], ["reported", true, true]
  ] as const)("keeps %s usage separate from charged estimates (shared: %s, retry: %s)", async (nativeUsage, shared, retry) => {
    const settle = vi.spyOn(OmegaSpendBudgetLedger.prototype, "settle");
    const f = await policyFixture(path, [], { hard: true, shared, retry, usage: true, nativeUsage });
    const output = await f.run();
    const n = retry ? 2 : 1; const a = path === "tool" ? 2 : 1;
    expect(f.host.requests.filter(isSelection)).toHaveLength(n);
    expect(output.usage).toEqual({ inputTokens: (nativeUsage === "absent" ? 0 : 100 * n) + 10 * a,
      outputTokens: (nativeUsage === "reported" ? 2 * n : 0) + a,
      reasoningTokens: 0, totalTokens: (nativeUsage === "absent" ? 0 : nativeUsage === "partial" ? 100 * n : 102 * n) + 11 * a,
      cacheReadInputTokens: a, cacheWriteInputTokens: 2 * a,
      costUsd: (nativeUsage === "reported" ? 102 * n : 0) + 11 * a });
    expect(output.metadata?.["memorySelectionUsage"]).toEqual(nativeUsage === "reported" ? undefined : { unknownCalls: n });
    const ledgers = new Set(settle.mock.contexts); expect(ledgers.size).toBe(shared ? 2 : 1);
    for (const ledger of ledgers) {
      expect(settle.mock.contexts.filter((item) => item === ledger)).toHaveLength(n + a);
      const snapshot = (ledger as OmegaSpendBudgetLedger).snapshot();
      expect(snapshot.inputTokens).toBe((nativeUsage === "absent" ? 10000 : 100) * n + 10 * a);
      expect(snapshot.outputTokens).toBe((nativeUsage === "reported" ? 2 : 256) * n + a);
      expect((ledger as OmegaSpendBudgetLedger).reservedSnapshot().totalTokens).toBe(0);
    }
  });
});

describe("off-path differential run contract", () => {
  it("binds the base runtime oracle to the exact pre-default-on bytes", async () => {
    const bytes = await readFile(new URL("./agent-memory-recall-base.fixture.ts", import.meta.url));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe("9e4829c49fcbf4528804e58d322334fe6d3986c72585b878719ee895d914f4ac");
  });

  it.each(["false", "unsupported"] as const)("keeps full RunOutput bytes and hook order against pinned base (%s)", async (mode) => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] }); vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    let serial = 0;
    vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(() => `00000000-0000-4000-8000-${String(++serial).padStart(12, "0")}`);
    const compare = async (base: boolean) => {
      serial = 0;
      const store = await seed(mode === "unsupported" ? legacyStore({ select: async () => { throw new Error("unsupported selector"); } }) : undefined);
      const order: string[] = []; let promoted = false;
      const search = store.search.bind(store);
      vi.spyOn(store, "search").mockImplementation(async (given) => {
        order.push("recall-start"); await Promise.resolve(); promoted = true;
        const results = await search(given); order.push("recall-end"); return results;
      });
      const model = (id: string) => functionModel({ id, respond: (request) => {
        expect(isSelection(request)).toBe(false); order.push(`generate:${id}`);
        return { content: id, usage: { inputTokens: 10, outputTokens: 1 } };
      } });
      const agent = spec(mode === "false" ? false : undefined);
      const trace = new InMemoryTraceSink();
      const record = trace.record.bind(trace);
      vi.spyOn(trace, "record").mockImplementation(async (event) => {
        if (event.kind === "memory.recalled" || event.kind === "model.route.policy_applied") order.push(event.kind);
        await record(event);
      });
      const app = createOmega({ providers: [model("host"), model("old"), model("new")], memory: store, trace,
        agents: [agent], defaultAgent: agent.id,
        routePolicyStore: { latest: async () => { order.push("route"); return {
          status: "promoted", policyId: "fixture-route", version: promoted ? 2 : 1,
          routePriorities: [{ providerId: promoted ? "new" : "old", priority: 10 }]
        }; } } as never,
        middleware: [{ name: "ordered", beforeModel: (request, context) => {
          order.push("beforeModel"); expect(context.turn).toBe(0); expect(context.state.size).toBe(0);
          expect(isSelection(request)).toBe(false);
        }, afterModel: () => { order.push("afterModel"); } }]
      });
      const input = { input: query.text, ...identity };
      const output = base ? await PinnedBaseRuntime.prototype.run.call(app.runtime as never, agent, input)
        : await app.runtime.run(agent, input);
      expect(output.content).toBe("new");
      expect(order).toEqual(["recall-start", "recall-end", "memory.recalled", "route", "model.route.policy_applied", "beforeModel", "generate:new", "afterModel"]);
      return { bytes: JSON.stringify(output), order };
    };
    const base = await compare(true); const candidate = await compare(false);
    expect(candidate).toEqual(base);
  });

  it("keeps selectionNoPad OFF byte-identical through the answer reader", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] }); vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    let serial = 0;
    vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(() => `00000000-0000-4000-8000-${String(++serial).padStart(12, "0")}`);
    const directory = await mkdtemp(join(tmpdir(), "recall-no-pad-")); directories.push(directory);
    const run = async (mode: string, retrieval: NonNullable<MemoryQuery["retrieval"]>, sparse = false) => {
      serial = 0;
      const file = join(directory, `${mode}.json`);
      const store = await seed(new FileMemoryStore(file, { embedder: null, lexical: false, encryption: false }), 6);
      const ranked = await store.search({ ...query, limit: 6 });
      const search = vi.spyOn(store, "search");
      const agent = spec();
      const { app, host, trace } = fixture(store, undefined, async () => ({ content: "[m2]" }), {
        agents: [{ ...agent, memory: { ...agent.memory!, topK: 4, retrieval } }]
      });
      const output = await app.run(query.text, identity);
      expect(output.content).toBe("answer");
      expect(search).toHaveBeenCalledTimes(1);
      const rows: typeof ranked = await search.mock.results[0]!.value;
      const expected = (sparse ? [1, 0] : [1, 0, 2, 3]).map((index) => ranked[index]!.record);
      expect(rows.map((row) => row.record.id)).toEqual(expected.map((record) => record.id));
      expect(rows.every((row) => Number.isFinite(row.score))).toBe(true);
      expect(host.requests.map(isSelection)).toEqual([true, false]);
      const [selector, reader] = host.requests.map((request) => JSON.stringify(request.messages));
      for (const { record } of ranked) {
        expect(selector).toContain(record.content);
        if (expected.includes(record)) expect(reader).toContain(record.content);
        else expect(reader).not.toContain(record.content);
      }
      expect(trace.events.some((event) => event.kind === "memory.recalled")).toBe(true);
      return { rows: JSON.stringify(rows), trace: JSON.stringify(trace.events), selector, reader, file: await readFile(file) };
    };
    const base = { answerTimeSelection: true };
    const omitted = await run("omitted", base);
    expect(await run("false", { ...base, selectionNoPad: false })).toEqual(omitted);
    expect(await run("inherited", Object.assign(Object.create({ selectionNoPad: true }), base))).toEqual(omitted);
    const getter = vi.fn(() => true);
    expect(await run("accessor", Object.defineProperty({ ...base }, "selectionNoPad", { enumerable: true, get: getter }))).toEqual(omitted);
    expect(getter).not.toHaveBeenCalled();
    await run("own-hidden", Object.defineProperty({ ...base }, "selectionNoPad", { value: true }), true);
  });

  it("keeps full standalone context bytes without a host provider", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const select = vi.fn(async () => ({ text: "[m12] [m1]" }));
    const store = await seed(new InMemoryMemoryStore({ selector: { select }, embedder: null, lexical: false }));
    const assemble = (agent: AgentSpec) => assembleContextPack({ memory: store, agent,
      input: { input: query.text, ...identity }, context: { runId: "r", traceId: "t", agent, ...identity } });
    // Compare selector settings under the same retrieval policy: omitting retrieval entirely selects RTL2.
    const agent = spec();
    const omitted = await assemble({ ...agent, memory: { ...agent.memory!, retrieval: {} } });
    const off = await assemble(spec(false));
    expect(JSON.stringify(omitted)).toBe(JSON.stringify(off));
    expect(select).not.toHaveBeenCalled();
  });
});

describe("direct surfaces stay default-off and byte-identical", () => {
  it.each([false, true])("direct library searches do not inherit the setting %s", async (setting) => {
    const store = await seed(); const before = JSON.stringify(await store.search(query));
    const { app, host } = fixture(store, setting);
    await app.run(query.text, identity);
    expect(JSON.stringify(await store.search(query))).toBe(before);
    expect(host.requests.filter(isSelection)).toHaveLength(setting ? 1 : 0);
  });
});

// L17-L19 (MAIN-RULING ADDENDUM-1 (d) and ADDENDUM-2 C1/C2). Every case runs through the real runtime with fake
// providers and a synthetic registered credential: the selector call is budget-checked BEFORE dispatch, metered
// and itemized as the run's usage, routed only through the run's provider, and never carries error text.
function captureSelector(): { readonly errors: unknown[]; readonly ids: Array<string | undefined> } {
  const errors: unknown[] = []; const ids: Array<string | undefined> = [];
  const original = selectionMachinery.createModelMemorySelector;
  vi.spyOn(selectionMachinery, "createModelMemorySelector").mockImplementation((options) => {
    ids.push(options.provider.id);
    return original({ ...options, provider: { ...options.provider, async generate(request) {
      try { return await options.provider.generate(request); }
      catch (error) { errors.push(error); throw error; }
    } } });
  });
  return { errors, ids };
}
const selectorItem = (output: RunOutput): Record<string, number> | undefined =>
  (output.metadata?.["usageItems"] as { selector?: Record<string, number> } | undefined)?.selector;

describe.each(["automatic", "upstream", "tool"] as const)("hard-budget gate before the selector call on %s recall", (path) => {
  it.each([false, true])("skips selection with zero provider calls when the call would exceed the cap (shared: %s)", async (shared) => {
    const { errors } = captureSelector();
    const settle = vi.spyOn(OmegaSpendBudgetLedger.prototype, "settle");
    const f = await policyFixture(path, [], { hard: true, shared, cap: 30000,
      estimate: (request) => isSelection(request) ? 100000 : 100 });
    const output = await f.run();
    const answers = path === "tool" ? 2 : 1;
    expect(f.host.requests.filter(isSelection)).toHaveLength(0);
    expect(f.host.calls).toBe(answers); expect(output.content).toBe("answer");
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("MEMORY_SELECTOR_BUDGET_CAP_REACHED");
    expect(Object.hasOwn(errors[0] as Error, "cause")).toBe(false);
    expect(resultIds(output, path)).toEqual(f.baseline.map((row) => row.record.id));
    expect(fallbackEvents(f.trace)).toEqual([{ reason: "provider_error", attempts: 1 }]);
    const blocked = f.trace.events.filter((event) => event.kind === "model.spend_budget.blocked");
    expect(blocked.length).toBeGreaterThan(0);
    expect(blocked.every((event) => event.data["dimension"] === "tokens")).toBe(true);
    // Only the answer calls were ever reserved or settled: the refused selector held nothing.
    for (const held of new Set(settle.mock.contexts)) {
      expect(settle.mock.contexts.filter((item) => item === held)).toHaveLength(answers);
      expect((held as OmegaSpendBudgetLedger).reservedSnapshot().totalTokens).toBe(0);
    }
    expect(selectorItem(output)).toBeUndefined();
  });
});

describe.each(["automatic", "upstream"] as const)("hard-budget gate before the invalid-reply retry on %s recall", (path) => {
  it("rechecks the cap before the second attempt and dispatches no second selector call", async () => {
    const { errors } = captureSelector();
    // Attempt 1 reserves 100 input + 256 output = 356 and settles it conservatively (no usage reported).
    // Cap 450 then leaves 450 - 356 - 100 < 1 for the retry, but 84 output tokens for the answer call.
    const f = await policyFixture(path, [], { hard: true, retry: true, cap: 450,
      estimate: (request) => isSelection(request) ? 100 : 10 });
    const output = await f.run();
    expect(f.host.requests.filter(isSelection)).toHaveLength(1);
    expect(output.content).toBe("answer");
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("MEMORY_SELECTOR_BUDGET_CAP_REACHED");
    expect(resultIds(output, path)).toEqual(f.baseline.map((row) => row.record.id));
    expect(fallbackEvents(f.trace)).toEqual([{ reason: "provider_error", attempts: 2 }]);
  });
});

describe("an uncheckable hard cap never dispatches a selector call", () => {
  it("treats a provider with no hard-budget declaration as uncheckable and falls back to default results", async () => {
    const store = await seed(); const { errors } = captureSelector();
    const { app, host, trace } = fixture(store, undefined, undefined, { spendBudget: { mode: "block", maxRunTokens: 1000000 } });
    await expect(app.run(query.text, identity)).rejects.toBeDefined();
    expect(host.calls).toBe(0);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("MEMORY_SELECTOR_BUDGET_UNCHECKABLE");
    expect(Object.hasOwn(errors[0] as Error, "cause")).toBe(false);
    expect(fallbackEvents(trace)).toEqual([{ reason: "provider_error", attempts: 1 }]);
  });
});

describe.each(["automatic", "upstream", "tool"] as const)("hard-budget estimator failures stay out of every sink on %s recall", (path) => {
  it.each([
    ["throws", false, false], ["throws", false, true], ["throws", true, false], ["throws", true, true],
    ["invalid", false, false], ["invalid", false, true], ["invalid", true, false], ["invalid", true, true]
  ] as const)("replaces a %s estimator with MEMORY_SELECTOR_BUDGET_ERROR (shared: %s, retry: %s)", async (mode, shared, retry) => {
    const { errors } = captureSelector();
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "info"), vi.spyOn(console, "warn"), vi.spyOn(console, "error"), vi.spyOn(console, "debug")];
    for (const log of logs) log.mockImplementation(() => undefined);
    const detail = `arbitrary-estimator-detail ${fixtureCredential}`;
    const f = await policyFixture(path, [], { hard: true, shared, retry, estimate: (request, dispatched) => {
      // Answer calls and a retry's first attempt are estimated normally; the failing attempt is the selector's.
      if (!isSelection(request) || dispatched < (retry ? 1 : 0)) return 100;
      if (mode === "throws") throw new Error(detail, { cause: new Error("private estimator cause") });
      return { toString: () => detail } as unknown as number;
    } });
    const searches = vi.spyOn(f.store, "search");
    const unregister = registerKnownSecretValuesSource(() => [fixtureCredential]);
    try {
      const output = await f.run();
      expect(f.host.requests.filter(isSelection)).toHaveLength(retry ? 1 : 0);
      expect(output.content).toBe("answer");
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(Error);
      expect((errors[0] as Error).message).toBe("MEMORY_SELECTOR_BUDGET_ERROR");
      expect(Object.hasOwn(errors[0] as Error, "cause")).toBe(false);
      expect(resultIds(output, path)).toEqual(f.baseline.map((row) => row.record.id));
      expect(fallbackEvents(f.trace)).toEqual([{ reason: "provider_error", attempts: retry ? 2 : 1 }]);
      const refusals = f.trace.events.filter((event) => event.kind === "model.spend_budget.blocked"
        && event.data["reason"] === "MEMORY_SELECTOR_BUDGET_ERROR");
      expect(refusals.length).toBeGreaterThan(0);
      const evidence = await Promise.all(searches.mock.results.map((result) => result.value));
      const bytes = JSON.stringify([output, f.trace.events, evidence, errors.map((error) => String(error)), logs.map((log) => log.mock.calls)]);
      expect(bytes).toContain("MEMORY_SELECTOR_BUDGET_ERROR");
      for (const text of ["arbitrary-estimator-detail", "private estimator cause"]) expect(bytes).not.toContain(text);
      for (const spelling of secretValueSpellingsOf(fixtureCredential)) expect(bytes).not.toContain(spelling);
    } finally { unregister(); }
  });
});

describe.each(["automatic", "upstream", "tool"] as const)("selector usage is metered once and itemized on %s recall", (path) => {
  it.each([false, true])("itemizes exactly the provider-reported selector usage (retry: %s)", async (retry) => {
    const f = await policyFixture(path, [], { usage: true, retry });
    const output = await f.run();
    const n = retry ? 2 : 1; const a = path === "tool" ? 2 : 1;
    expect(f.host.requests.filter(isSelection)).toHaveLength(n);
    expect(selectorItem(output)).toEqual({ calls: n, inputTokens: 100 * n, outputTokens: 2 * n, reasoningTokens: 5 * n,
      totalTokens: 107 * n, cacheReadInputTokens: 7 * n, cacheWriteInputTokens: 11 * n, costUsd: 0.25 * n });
    // The run total is the itemized selector plus the answer calls, never counted twice.
    expect(output.usage?.inputTokens).toBe(selectorItem(output)!["inputTokens"]! + 10 * a);
    expect(output.usage?.outputTokens).toBe(selectorItem(output)!["outputTokens"]! + a);
    expect(output.usage?.totalTokens).toBe(selectorItem(output)!["totalTokens"]! + 11 * a);
    expect(output.metadata?.["memorySelectionUsage"]).toBeUndefined();
  });

  it.each([
    [false, false], [false, true], [true, false], [true, true]
  ] as const)("meters the reported tokens once per physical call on hard ledgers (shared: %s, retry: %s)", async (shared, retry) => {
    const settle = vi.spyOn(OmegaSpendBudgetLedger.prototype, "settle");
    const f = await policyFixture(path, [], { hard: true, shared, retry, usage: true, nativeUsage: "reported" });
    const output = await f.run();
    const n = retry ? 2 : 1; const a = path === "tool" ? 2 : 1;
    const item = selectorItem(output)!;
    expect(Object.keys(item).sort()).toEqual(["calls", "costUsd", "inputTokens", "outputTokens", "totalTokens"]);
    expect(item).toMatchObject({ calls: n, inputTokens: 100 * n, outputTokens: 2 * n, totalTokens: 102 * n });
    expect(item["costUsd"]).toBeCloseTo(102 * n, 6);
    expect(output.metadata?.["memorySelectionUsage"]).toBeUndefined();
    const ledgers = new Set(settle.mock.contexts); expect(ledgers.size).toBe(shared ? 2 : 1);
    for (const held of ledgers) {
      // Each ledger metered exactly the reported selector tokens (plus the answer calls), not an estimate.
      const snapshot = (held as OmegaSpendBudgetLedger).snapshot();
      expect(snapshot.inputTokens - 10 * a).toBe(item["inputTokens"]);
      expect(snapshot.outputTokens - a).toBe(item["outputTokens"]);
    }
  });

  it.each([
    ["absent", false], ["absent", true], ["partial", false], ["partial", true]
  ] as const)("keeps %s native usage unknown in the itemization (shared: %s)", async (nativeUsage, shared) => {
    const f = await policyFixture(path, [], { hard: true, shared, usage: true, nativeUsage });
    const output = await f.run();
    expect(selectorItem(output)).toEqual(nativeUsage === "absent" ? { calls: 1 } : { calls: 1, inputTokens: 100, totalTokens: 100 });
    expect(output.metadata?.["memorySelectionUsage"]).toEqual({ unknownCalls: 1 });
  });
});

describe("the selector uses only the run's resolved route", () => {
  it.each([false, true])("never falls back to another registered provider, key or model (hard budget: %s)", async (hard) => {
    const store = await seed(); const { ids } = captureSelector();
    const declared = hard ? { honorsMaxOutputTokens: true, hardBudget: { estimateInputTokens: () => 100 } } : {};
    const priceTable = { host: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 }, routed: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 },
      other: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } };
    const routed = functionModel({ id: "routed", ...declared, respond: (request) => {
      if (isSelection(request)) throw new Error("routed selector failure"); return "answer";
    } });
    const other = functionModel({ id: "other", ...declared, respond: () => "other must not run" });
    const unrouted = functionModel({ id: "host", ...declared, respond: () => { throw new Error("unrouted provider must not run"); } });
    const { app, trace } = fixture(store, undefined, undefined, {
      providers: [unrouted, routed, other],
      routePolicyStore: { latest: async () => ({ status: "promoted", policyId: "fixture-route", version: 1,
        routePriorities: [{ providerId: "routed", priority: 10 }, { providerId: "other", priority: 5 }] }) } as never,
      ...(hard ? { spendBudget: { mode: "block" as const, maxRunTokens: 1000000, priceTable } } : {})
    });
    const output = await app.run(query.text, identity);
    expect(output.content).toBe("answer");
    expect(unrouted.calls).toBe(0); expect(other.calls).toBe(0);
    expect(routed.requests.filter(isSelection)).toHaveLength(1);
    expect(routed.requests.filter((request) => !isSelection(request))).toHaveLength(1);
    // The selector was built over exactly the answer call's provider, and its failure fell back to default results.
    expect(ids).toEqual(["routed"]);
    expect(fallbackEvents(trace)).toEqual([{ reason: "provider_error", attempts: 1 }]);
  });

  it("performs no selection for a run whose model has no routed provider", async () => {
    const installed = { select: vi.fn(async () => ({ text: "[m12] [m1]" })) };
    const store = await seed(new InMemoryMemoryStore({ selector: installed, embedder: null, lexical: false }));
    const { app, agent, host } = fixture(store);
    const search = vi.spyOn(store, "search");
    const lost: AgentSpec = { ...agent, model: "unregistered-route" };
    await app.runtime.run(lost, { input: query.text, ...identity }).then(() => undefined, () => undefined);
    expect(host.calls).toBe(0); expect(host.requests.filter(isSelection)).toHaveLength(0);
    expect(installed.select).not.toHaveBeenCalled();
    expect(search.mock.calls.every((call) => call.length === 1)).toBe(true);
  });
});

// L20: optional selection obeys advisory refusals; the answer loop remains advisory.
describe.each(["automatic", "upstream", "tool"] as const)("selector-only advisory admission on %s recall", (path) => {
  it.each(["tokens", "usd", "unpriced"] as const)("skips a refused %s check before any selector call", async (dimension) => {
    const { errors } = captureSelector();
    const f = await policyFixture(path, [], { usage: true, retry: true, advisory: {
      mode: "warn", ...(dimension === "tokens" ? { maxRunTokens: 1 } : { maxRunUsd: 1 }),
      priceTable: dimension === "unpriced" ? {} : { host: { inputPerMillionUsd: 1000000, outputPerMillionUsd: 1000000 } }
    } });
    const output = await f.run();
    expect(output.content).toBe("answer");
    expect(f.host.requests.filter(isSelection)).toHaveLength(0);
    expect(f.host.calls).toBe(path === "tool" ? 2 : 1);
    expect(resultIds(output, path)).toEqual(f.baseline.map((row) => row.record.id));
    const code = dimension === "unpriced" ? "MEMORY_SELECTOR_BUDGET_UNCHECKABLE" : "MEMORY_SELECTOR_BUDGET_CAP_REACHED";
    expect(errors).toHaveLength(1); expect((errors[0] as Error).message).toBe(code);
    expect(Object.hasOwn(errors[0] as Error, "cause")).toBe(false);
    expect(selectorItem(output)).toBeUndefined();
    expect(output.usage?.totalTokens).toBe(path === "tool" ? 22 : 11);
    expect(f.trace.events.some((event) => event.kind === "model.spend_budget.warned" && event.data["reason"] === code)).toBe(true);
    expect(fallbackEvents(f.trace)).toEqual([{ reason: "provider_error", attempts: 1 }]);
  });

  it("makes exactly one selector call within the advisory cap and itemizes it", async () => {
    const { errors } = captureSelector();
    const f = await policyFixture(path, [], { usage: true, advisory: { mode: "warn", maxRunTokens: 1000000 } });
    const output = await f.run();
    expect(errors).toEqual([]); expect(f.host.requests.filter(isSelection)).toHaveLength(1);
    expect(selectorItem(output)).toMatchObject({ calls: 1, inputTokens: 100, outputTokens: 2, totalTokens: 107 });
    expect(output.usage?.totalTokens).toBe(107 + (path === "tool" ? 22 : 11));
  });

  it("rechecks advisory spend after the first invalid reply before retrying", async () => {
    const { errors } = captureSelector();
    const f = await policyFixture(path, [], { usage: true, retry: true, reportedInputTokens: 25000,
      advisory: { mode: "warn", maxRunTokens: 20000 } });
    const output = await f.run();
    expect(output.content).toBe("answer"); expect(f.host.requests.filter(isSelection)).toHaveLength(1);
    expect(errors).toHaveLength(1); expect((errors[0] as Error).message).toBe("MEMORY_SELECTOR_BUDGET_CAP_REACHED");
    expect(selectorItem(output)).toMatchObject({ calls: 1, inputTokens: 25000 });
    expect(resultIds(output, path)).toEqual(f.baseline.map((row) => row.record.id));
    expect(fallbackEvents(f.trace)).toEqual([{ reason: "provider_error", attempts: 2 }]);
  });
});

describe("advisory admission keeps the answer contract and concurrent headroom", () => {
  it.each(["tokens", "usd"] as const)("still makes three ANSWER calls under an advisory %s cap of one", async (dimension) => {
    const store = await seed(); const tools = memoryTools({ store, scope: "workspace", searchScopes: ["workspace"], limit: 2 });
    let turns = 0;
    const host = functionModel({ id: "host", respond: (request) => {
      if (isSelection(request)) return "[m12] [m1]";
      return ++turns <= 2 ? { toolCalls: [{ id: `lookup-${turns}`, name: "memory_search", arguments: { query: query.text } }],
        usage: { inputTokens: 10, outputTokens: 1 } } : { content: "answer", usage: { inputTokens: 10, outputTokens: 1 } };
    } });
    const agent = { ...spec(), tools: tools.map((entry) => entry.name), memory: { ...spec().memory!, enabled: false } };
    const { app } = fixture(store, undefined, undefined, { providers: [host], tools, agents: [agent], spendBudget: {
      mode: "warn", ...(dimension === "tokens" ? { maxRunTokens: 1 } : { maxRunUsd: 1 }),
      priceTable: { host: { inputPerMillionUsd: 1000000, outputPerMillionUsd: 1000000 } }
    } });
    const output = await app.run("recall", identity);
    expect(output.content).toBe("answer"); expect(host.calls).toBe(3);
    expect(host.requests.every((request) => !isSelection(request))).toBe(true);
    expect(output.usage?.totalTokens).toBe(33); expect(selectorItem(output)).toBeUndefined();
  });

  it("holds pending selector estimates before an await, then releases the completed hold exactly once", async () => {
    const store = await seed(); const baseline = await store.search(query); const { errors } = captureSelector();
    let started!: () => void; const waiting = new Promise<void>((resolve) => { started = resolve; });
    let finish!: (response: ModelResponse) => void; let answers = 0; let selections = 0;
    const host = functionModel({ id: "host", respond: (request) => {
      if (isSelection(request)) {
        if (++selections === 1) return new Promise<ModelResponse>((resolve) => { finish = resolve; started(); });
        return { content: "[m12] [m1]", usage: { inputTokens: 100, outputTokens: 2 } };
      }
      return ++answers === 1 ? { toolCalls: [{ id: "parallel", name: "parallel_recall", arguments: {} }], usage: { inputTokens: 10, outputTokens: 1 } }
        : { content: "answer", usage: { inputTokens: 10, outputTokens: 1 } };
    } });
    const parallel = tool({ name: "parallel_recall", description: "Fixture concurrent recalls", inputSchema: { type: "object", properties: {} },
      execute: async (_input, context) => {
        const first = context.recallMemory!(store, query); await waiting;
        const second = await context.recallMemory!(store, query);
        finish({ content: "[m12] [m1]", usage: { inputTokens: 100, outputTokens: 2 } }); await first;
        await context.recallMemory!(store, query);
        return { secondIds: second.map((row) => row.record.id) };
      } });
    const agent = { ...spec(), tools: [parallel.name], memory: { ...spec().memory!, enabled: false } };
    const { app } = fixture(store, undefined, undefined, { providers: [host], tools: [parallel], agents: [agent],
      spendBudget: { mode: "warn", maxRunTokens: 500 }, middleware: [{ name: "bounded-selector", beforeModel: (request) => isSelection(request)
        ? { ...request, messages: [{ role: "user", content: "bounded-selector" }] } : undefined }] });
    const output = await app.run("recall", identity);
    expect(host.requests.filter(isSelection)).toHaveLength(2);
    expect(errors).toHaveLength(1); expect((errors[0] as Error).message).toBe("MEMORY_SELECTOR_BUDGET_CAP_REACHED");
    expect(output.toolResults[0]!.content).toEqual({ secondIds: baseline.map((row) => row.record.id) });
    expect(selectorItem(output)).toEqual({ calls: 2, inputTokens: 200, outputTokens: 4, totalTokens: 204 });
    expect(output.usage?.totalTokens).toBe(226);
  });
});

// L21: these composites resolve physical routes per request, not once per run. Until they can furnish
// a pinned physical route, optional selection is refused rather than unwrapping a host/budget layer.
describe.each(["none", "run", "shared", "shared-run"] as const)("composite route containment (%s budget)", (budget) => {
  it.each(["fallback", "modality", "wrapped"] as const)("does not dispatch the selector through an unresolved %s composite", async (kind) => {
    const store = await seed(); const baseline = await store.search(query); const { errors } = captureSelector();
    const declared = { honorsMaxOutputTokens: true, hardBudget: { estimateInputTokens: () => 100 } };
    const primary = functionModel({ id: "primary", ...declared, supports: ["text"], respond: (request) => {
      if (isSelection(request)) throw new Error("private-primary-failure");
      return { content: "answer", usage: { inputTokens: 10, outputTokens: 1 } };
    } });
    const alternate = functionModel({ id: "alternate", ...declared, supports: ["text", "image"], respond: (request) => isSelection(request)
      ? { content: "[m12] [m1]", usage: { inputTokens: 100, outputTokens: 2 } }
      : { content: "answer", usage: { inputTokens: 10, outputTokens: 1 } } });
    const router = modelRouter({ id: "host", providers: [primary, alternate], fallbackOnError: kind !== "modality" });
    const securityCalls: ModelRequest[] = [];
    const layered: ModelProvider = kind === "wrapped" ? Object.assign(Object.create(router) as ModelProvider, declared, {
      generate: async (request: ModelRequest) => { securityCalls.push(request); return router.generate(request); }
    }) : router;
    const priceTable = { host: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 }, primary: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 },
      alternate: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } };
    const shared = budget.startsWith("shared") ? createSpendBudgetLedger({ policy: { maxRunTokens: 2000000, priceTable } }) : undefined;
    const provider = shared === undefined ? layered : createSpendBudgetedModelProvider(layered, shared);
    const { app, trace } = fixture(store, undefined, undefined, { providers: [provider], streaming: "off",
      ...(budget === "run" || budget === "shared-run" ? { spendBudget: { mode: "block" as const, maxRunTokens: 1000000, priceTable } } : {}) });
    const input: string | ContentPart[] = kind === "modality"
      ? [{ type: "text", text: query.text }, { type: "image", mimeType: "image/png", data: "Zml4dHVyZQ==" }] : query.text;
    const output = await app.run(input, identity);
    expect(output.content).toBe("answer");
    expect(primary.requests.filter(isSelection)).toHaveLength(0); expect(alternate.requests.filter(isSelection)).toHaveLength(0);
    expect(primary.calls).toBe(kind === "modality" ? 0 : 1); expect(alternate.calls).toBe(kind === "modality" ? 1 : 0);
    expect(resultIds(output, "automatic")).toEqual(baseline.map((row) => row.record.id));
    expect(errors).toHaveLength(1); expect((errors[0] as Error).message).toBe("MEMORY_SELECTOR_ROUTE_UNRESOLVED");
    expect(Object.hasOwn(errors[0] as Error, "cause")).toBe(false);
    expect(fallbackEvents(trace)).toEqual([{ reason: "provider_error", attempts: 1 }]);
    expect(selectorItem(output)).toBeUndefined();
    if (kind === "wrapped") expect(securityCalls).toHaveLength(1);
    if (shared !== undefined) { expect(shared.snapshot().totalTokens).toBe(11); expect(shared.reservedSnapshot().totalTokens).toBe(0); }
    expect(JSON.stringify([output, trace.events, errors.map(String)])).not.toContain("private-primary-failure");
  });
});

describe("selectionNoPad on run-created recall queries", () => {
  it.each(["exact", "upstream session", "memory_search"] as const)("%s keeps only m6 and the protected head for an own true and preserves omitted-policy bytes otherwise", async (route) => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] }); vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    let serial = 0;
    vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(() => `00000000-0000-4000-8000-${String(++serial).padStart(12, "0")}`);
    const upstream = route === "upstream session";
    const toolRoute = route === "memory_search";
    const scope = upstream ? "session" : "workspace";
    const getter = vi.fn(() => { throw new Error("selectionNoPad accessor was read"); });
    const providerRequests: ModelRequest[] = [];
    const run = async (retrieval: NonNullable<MemoryQuery["retrieval"]>, enabled = false) => {
      serial = 0;
      const store = new InMemoryMemoryStore({ embedder: null, lexical: false });
      for (let i = 0; i < 6; i++) await store.put({
        scope, workspaceId: "w", orgId: "o", ...(upstream ? { ownerId: "u", agentId: "upstream", sessionId: "s" } : {}),
        content: `orbit ledger note ${i}`, tags: [], importance: 0.5
      });
      const tools = toolRoute ? memoryTools({ store, scope: "workspace", searchScopes: ["workspace"], limit: 4 }) : [];
      // A conflicting agent mode must not replace exact planning or leak into either independent query.
      const agent: AgentSpec = { ...spec(), tools: tools.map((entry) => entry.name), memory: {
        enabled: !toolRoute, scopes: upstream ? ["workspace", "session"] : toolRoute ? ["session"] : ["workspace"], topK: 4, retrieval
      } };
      const routeQuery: MemoryQuery = { text: query.text, scopes: [scope], limit: 4,
        ownerId: "u", workspaceId: "w", orgId: "o", sessionId: "s",
        ...(toolRoute ? {} : { agentId: upstream ? "upstream" : agent.id }),
        ...(route === "exact" ? { retrieval: { mode: "exact" } } : {}) };
      const ranked = await store.search({ ...routeQuery, limit: 6 });
      expect(ranked).toHaveLength(6);
      const search = vi.spyOn(store, "search");
      let turns = 0;
      const requests: string[] = [];
      const host = functionModel({ id: "host", respond: (request) => {
        requests.push(JSON.stringify(request));
        if (isSelection(request)) return "[m6]";
        if (toolRoute && ++turns === 1) return { toolCalls: [{ id: "lookup", name: "memory_search", arguments: { query: query.text } }] };
        return "answer";
      } });
      const trace = new InMemoryTraceSink();
      const app = createOmega({ agents: [agent], defaultAgent: agent.id, memory: store, providers: [host], tools, trace });
      // The trusted runtime supplies handoffFrom; the public app rejects caller-forged handoff metadata.
      const output = upstream ? await app.runtime.run(agent, { ...identity, input: query.text, metadata: { handoffFrom: ["upstream"] } })
        : await app.run(toolRoute ? "recall" : `"${query.text}"`, identity);
      expect(getter).not.toHaveBeenCalled();
      expect(output.content).toBe("answer");
      expect(host.requests.map(isSelection)).toEqual(toolRoute ? [false, true, false] : [true, false]);
      expect(search.mock.calls).toHaveLength(upstream ? 2 : 1);
      const call = search.mock.calls.at(-1)!;
      expect(call).toHaveLength(2);
      expect(call[0]).toMatchObject(routeQuery);
      expect(call[0].retrieval?.mode).toBe(routeQuery.retrieval?.mode);
      const expected = (enabled ? [5, 0] : [5, 0, 1, 2]).map((i) => ranked[i]!.record);
      expect(resultIds(output, toolRoute ? "tool" : upstream ? "upstream" : "automatic")).toEqual(expected.map((record) => record.id));
      const reader = JSON.stringify(host.requests.at(-1)!.messages);
      for (const { record } of ranked) {
        if (expected.includes(record)) expect(reader).toContain(record.content);
        else expect(reader).not.toContain(record.content);
      }
      const rows: (typeof ranked)[] = await Promise.all(search.mock.results.map((result) => result.value));
      expect(rows.at(-1)!.map((row) => row.record.id)).toEqual(expected.map((record) => record.id));
      expect(rows.at(-1)!.every((row) => Number.isFinite(row.score))).toBe(true);
      expect(trace.events.length).toBeGreaterThan(0);
      providerRequests.push(host.requests.at(-1)!);
      return { rows: JSON.stringify(rows), requests, trace: JSON.stringify(trace.events) };
    };
    const base = { mode: "keyword" } as const;
    const omitted = await run(base);
    await run(Object.defineProperty({ ...base }, "selectionNoPad", { value: true }), true);
    // The provider-facing agent keeps an own true (non-enumerable here, so JSON cannot show it).
    const wired = providerRequests.at(-1)!.agent.memory!.retrieval!;
    expect(Object.getOwnPropertyDescriptor(wired, "selectionNoPad")?.value).toBe(true);
    expect.soft(await run({ ...base, selectionNoPad: false }), "own false").toEqual(omitted);
    expect.soft(await run(Object.assign(Object.create({ selectionNoPad: true }), base)), "inherited true").toEqual(omitted);
    expect(await run(Object.defineProperty({ ...base }, "selectionNoPad", { enumerable: true, get: getter }))).toEqual(omitted);
    expect(getter).not.toHaveBeenCalled();
  });

  it("beforeModel middleware sees the original frozen spec with own false; the provider request carries no selectionNoPad key", async () => {
    const store = await seed(undefined, 6);
    const retrieval = Object.freeze({ mode: "keyword" as const, selectionNoPad: false });
    const memory = Object.freeze({ enabled: true, scopes: ["workspace" as const], topK: 4, retrieval });
    const agent: AgentSpec = Object.freeze({ ...spec(), memory });
    const seen: ModelRequest[] = [];
    const watch: RuntimeMiddleware = { name: "watch", beforeModel: (request) => { seen.push(request); } };
    const host = functionModel({ id: "host", respond: (request) => isSelection(request) ? "[m1]" : "answer" });
    const app = createOmega({ agents: [agent], defaultAgent: agent.id, memory: store, providers: [host], middleware: [watch] });
    const output = await app.run(`"${query.text}"`, identity);
    expect(output.content).toBe("answer");
    const hooked = seen.filter((request) => !isSelection(request));
    expect(hooked.length).toBeGreaterThan(0);
    for (const request of hooked) {
      expect(request.agent.memory).toBe(memory);
      expect(request.agent.memory!.retrieval).toBe(retrieval);
      expect(Object.getOwnPropertyDescriptor(request.agent.memory!.retrieval!, "selectionNoPad")?.value).toBe(false);
    }
    const sent = host.requests.filter((request) => !isSelection(request));
    expect(sent.length).toBeGreaterThan(0);
    for (const request of sent) {
      expect(Object.hasOwn(request.agent.memory!.retrieval!, "selectionNoPad")).toBe(false);
      expect(request.agent.memory!.retrieval).toMatchObject({ mode: "keyword" });
    }
    expect(Object.isFrozen(retrieval) && retrieval.selectionNoPad === false).toBe(true);
  });
});
