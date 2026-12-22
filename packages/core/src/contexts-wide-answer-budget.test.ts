import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, renderContextPack } from "@omega/memory/stores";
import { assembleContextPack, type ContextAssemblyOptions } from "./contexts.js";
import type { AgentSpec, MemoryQuery, MemoryRecord, MemorySearchResult } from "./types.js";

/**
 * option 2: ContextAssemblyOptions.wideAnswerBudget. Budget-first recall asks the store for up to
 * 200 candidates, but the store's bounded variant pool holds 50 ("fast") whatever the limit. With
 * wideAnswerBudget, budget-first recall sets retrieval.variantPoolFollowsLimit on its store query, so the
 * store's pool follows the full candidate limit. Off by default. Every record below is synthetic.
 */

class RecordingStore extends InMemoryMemoryStore {
  readonly queries: MemoryQuery[] = [];
  readonly served: number[] = [];
  override async search(
    query: MemoryQuery,
    selection?: Parameters<InMemoryMemoryStore["search"]>[1],
  ): Promise<MemorySearchResult[]> {
    this.queries.push(query);
    const rows = await super.search(query, selection);
    this.served.push(rows.length);
    return rows;
  }
}

async function museumStore(count: number, distinct = false): Promise<RecordingStore> {
  const store = new RecordingStore({ embedder: null });
  for (let index = 0; index < count; index += 1) {
    // distinct: a strictly different importance per record, so no two scores tie and the order is stable.
    await store.put({
      scope: "workspace",
      workspaceId: "w",
      content: `Ada visited museum number ${index} in the old town`,
      tags: [],
      importance: distinct ? 0.05 + index * 0.01 : 0.5,
    } as Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">);
  }
  return store;
}

// An own retrieval policy with budget-first recall and fast bounded variants. contextBudget 12000 asks for 200 candidates.
const agent: AgentSpec = {
  id: "wide",
  name: "Wide",
  model: "host",
  instructions: "Answer from memory.",
  memory: {
    enabled: true,
    scopes: ["workspace"],
    contextBudget: 12000,
    retrieval: { mode: "hybrid", boundedQueryVariants: "fast", budgetFirstRecall: true },
  },
};
// No own retrieval policy: the runtime default recall, whose budgetFirstRecall is also on.
const defaultAgent: AgentSpec = {
  id: "wide-default",
  name: "Wide default",
  model: "host",
  instructions: "Answer from memory.",
  memory: { enabled: true, scopes: ["workspace"], contextBudget: 12000 },
};

async function assemble(
  store: RecordingStore,
  options?: ContextAssemblyOptions,
  spec: AgentSpec = agent,
) {
  return assembleContextPack({
    agent: spec,
    memory: store,
    input: { input: "How many museums did Ada visit?", workspaceId: "w" },
    context: { agent: spec, sessionId: "s", runId: "r", traceId: "t", workspaceId: "w" },
    ...(options === undefined ? {} : { options }),
  });
}

const own = (value: unknown, key: string): PropertyDescriptor | undefined =>
  value !== null && typeof value === "object"
    ? Object.getOwnPropertyDescriptor(value, key)
    : undefined;

describe("ContextAssemblyOptions.wideAnswerBudget", () => {
  it("RED: budget-first recall passes its full candidate limit through to the store's variant pool", async () => {
    const store = await museumStore(90);
    await assemble(store, { wideAnswerBudget: true } as ContextAssemblyOptions);
    expect(store.queries[0]!.limit).toBe(200);
    expect(own(store.queries[0]!.retrieval, "variantPoolFollowsLimit")?.value).toBe(true);
    expect(store.served[0]).toBe(90);
  });

  it("guard: without the option the query carries no variantPoolFollowsLimit and the pool stays at 50", async () => {
    const store = await museumStore(90);
    await assemble(store);
    expect(store.queries[0]!.limit).toBe(200);
    expect(own(store.queries[0]!.retrieval, "variantPoolFollowsLimit")).toBeUndefined();
    expect(store.served[0]).toBe(50);
  });

  it("RED: the runtime default recall (no own policy) also sets variantPoolFollowsLimit on its budget-first query", async () => {
    const store = await museumStore(20);
    await assemble(store, { wideAnswerBudget: true } as ContextAssemblyOptions, defaultAgent);
    expect(store.queries[0]!.limit).toBe(200);
    expect(own(store.queries[0]!.retrieval, "variantPoolFollowsLimit")?.value).toBe(true);
  });

  it("guard: without budget-first recall the option sets nothing", async () => {
    const store = await museumStore(20);
    await assemble(store, {
      wideAnswerBudget: true,
      budgetFirstRecall: false,
    } as ContextAssemblyOptions);
    expect(own(store.queries[0]!.retrieval, "variantPoolFollowsLimit")).toBeUndefined();
  });

  it("guard: an accessor wideAnswerBudget is not invoked and does not opt in", async () => {
    const store = await museumStore(20);
    const options = {} as ContextAssemblyOptions;
    let reads = 0;
    Object.defineProperty(options, "wideAnswerBudget", {
      get: () => {
        reads += 1;
        return true;
      },
      enumerable: true,
    });
    await assemble(store, options);
    expect(own(store.queries[0]!.retrieval, "variantPoolFollowsLimit")).toBeUndefined();
    expect(reads).toBe(0);
  });

  it("RED: a frozen own policy gets the flag on a copy and is not mutated", async () => {
    const store = await museumStore(20);
    const retrieval = {
      mode: "hybrid",
      boundedQueryVariants: "fast",
      budgetFirstRecall: true,
    } as const;
    const spec: AgentSpec = { ...agent, memory: { ...agent.memory!, retrieval } };
    Object.freeze(retrieval);
    await assemble(store, { wideAnswerBudget: true } as ContextAssemblyOptions, spec);
    expect(own(store.queries[0]!.retrieval, "variantPoolFollowsLimit")?.value).toBe(true);
    expect(Object.keys(retrieval)).toEqual(["mode", "boundedQueryVariants", "budgetFirstRecall"]);
  });

  it("guard: options off, the rendered pack is byte-identical to BASE", async () => {
    const store = await museumStore(90, true);
    const pack = await assemble(store);
    // Dates are the wall clock and record ids are random (the pack version hashes them); every other byte of the rendered pack is hashed.
    const text = renderContextPack(pack)
      .replace(/\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z)?/gu, "<date>")
      .replace(/mem_[0-9a-f-]+/gu, "<id>")
      .replace(/ctxv_[0-9a-f]+/gu, "<version>");
    expect(createHash("sha256").update(text).digest("hex")).toBe(
      "f784f4fd909daaa4a9f627352364b72d53ba9d5a9e28acb1e2b06f57f041b12a",
    );
  });
});
