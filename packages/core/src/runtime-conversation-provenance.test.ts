import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  NoopSandbox,
  OmegaRuntime,
  ProviderRegistry,
  type AgentSpec,
  type ModelProvider,
  type OmegaRuntimeOptions,
} from "./index.js";
import type { MemoryRecord } from "./types.js";

// runtime memory option `conversationProvenance` (own data `true` only; off by default). The automatic
// user and assistant turn writes carry the same source position the conversation-fact path writes
// (conversationId, sessionId, turnIndex, role, speaker) without a fact writer. Synthetic data only.

// Each reply names the request it answers, so no automatic write repeats an earlier text of the session.
const provider: ModelProvider = {
  id: "provenance-test-chat",
  supports: ["text"],
  async generate(request) {
    const last = [...request.messages].reverse().find((message) => message.role === "user");
    return { content: `Noted: ${String(last?.content ?? "").slice(0, 12)}` };
  },
};
const agent: AgentSpec = {
  id: "garden-agent",
  name: "Garden",
  model: provider.id,
  instructions: "Reply briefly.",
  memory: {
    enabled: true,
    scopes: ["session"],
    writeUserMessages: true,
    writeAssistantMessages: true,
    topK: 10,
  },
};

function runtime(extra: Record<string, unknown> | object = {}): OmegaRuntime {
  const memory = new InMemoryMemoryStore({ embedder: null });
  const options = Object.assign(extra, {
    memory,
    providers: new ProviderRegistry().register(provider),
    trace: new InMemoryTraceSink(),
    autoTracing: false,
    sandboxFactory: () => new NoopSandbox(),
  });
  return new OmegaRuntime(options as OmegaRuntimeOptions);
}

function source(record: MemoryRecord): Record<string, unknown> {
  return (record.metadata?.source ?? {}) as Record<string, unknown>;
}

async function twoRuns(app: OmegaRuntime, userId?: string): Promise<MemoryRecord[]> {
  await app.run(agent, {
    input: "I planted tomatoes in the garden.",
    sessionId: "s-garden",
    ...(userId === undefined ? {} : { userId }),
  });
  vi.setSystemTime(new Date("2024-03-04T09:05:00.000Z"));
  await app.run(agent, {
    input: "The basil sprouted.",
    sessionId: "s-garden",
    ...(userId === undefined ? {} : { userId }),
  });
  return [...(await app.memory.list())].sort(
    (left, right) => Number(source(left).turnIndex ?? 0) - Number(source(right).turnIndex ?? 0),
  );
}

// Only the bytes this change can touch on a written record: everything except the run's random ids and store times.
function touchedBytes(records: readonly MemoryRecord[]): string {
  return JSON.stringify(
    records
      .map((record) => {
        const { runId: _runId, ...metadata } = (record.metadata ?? {}) as Record<string, unknown>;
        return {
          content: record.content,
          scope: record.scope,
          sessionId: record.sessionId ?? null,
          ownerId: record.ownerId ?? null,
          agentId: record.agentId ?? null,
          tags: record.tags,
          importance: record.importance ?? null,
          metadata,
        };
      })
      .sort((left, right) => (left.content < right.content ? -1 : 1)),
  );
}

describe("conversationProvenance", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2024-03-04T09:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes the fact-path source position on automatic user and assistant turns without a fact writer", async () => {
    const records = await twoRuns(runtime({ conversationProvenance: true }));
    expect(records.map((record) => record.content)).toEqual([
      "I planted tomatoes in the garden.",
      "Noted: I planted to",
      "The basil sprouted.",
      "Noted: The basil sp",
    ]);
    expect(records.map((record) => source(record))).toEqual(
      [0, 1, 2, 3].map((turnIndex) =>
        expect.objectContaining({
          conversationId: "s-garden",
          sessionId: "s-garden",
          turnIndex,
          role: turnIndex % 2 === 0 ? "user" : "assistant",
          speaker: turnIndex % 2 === 0 ? "user" : "garden-agent",
        }),
      ),
    );
    expect(source(records[0]!).timestamp).toBe("2024-03-04T09:00:00.000Z");
    expect(source(records[2]!).timestamp).toBe("2024-03-04T09:05:00.000Z");
    expect(
      records.every(
        (record) => record.sessionId === "s-garden" && record.metadata?.fact === undefined,
      ),
    ).toBe(true);
  });

  it("starts each session at turn 0 on one runtime and continues a session it saw before", async () => {
    const app = runtime({ conversationProvenance: true });
    await app.run(agent, { input: "I planted tomatoes in the garden.", sessionId: "s-one" });
    await app.run(agent, { input: "The basil sprouted.", sessionId: "s-two" });
    await app.run(agent, { input: "The mint spread.", sessionId: "s-one" });
    const records = [...(await app.memory.list())];
    const indexes = (session: string) =>
      records
        .filter((record) => source(record).sessionId === session)
        .map((record) => Number(source(record).turnIndex))
        .sort((left, right) => left - right);
    expect(indexes("s-one")).toEqual([0, 1, 2, 3]);
    expect(indexes("s-two")).toEqual([0, 1]);
  });

  it("names the run's user as the user speaker when the run names one", async () => {
    const records = await twoRuns(runtime({ conversationProvenance: true }), "u-ann");
    expect(records.map((record) => source(record).speaker)).toEqual([
      "u-ann",
      "garden-agent",
      "u-ann",
      "garden-agent",
    ]);
  });

  it("matches the source a conversation fact writer path writes, field for field", async () => {
    const withWriter = await twoRuns(
      runtime({ conversationFactWriter: async () => ({ facts: [] }) }),
    );
    vi.setSystemTime(new Date("2024-03-04T09:00:00.000Z"));
    const withOption = await twoRuns(runtime({ conversationProvenance: true }));
    const shape = (record: MemoryRecord) => {
      const { turnId: _turnId, ...rest } = source(record);
      return rest;
    };
    expect(withOption.map(shape)).toEqual(withWriter.map(shape));
  });

  it("absent, false, a string, inherited or an accessor write the BASE records byte for byte", async () => {
    // Taken at BASE (7bfb5857) over the same two runs with the same clock.
    const BASE = "557c20c02972b968b66866933a8cc4f686a3281df4729e3ce395e8274327350e";
    const inherited = Object.create({ conversationProvenance: true }) as object;
    const accessor = Object.defineProperty({}, "conversationProvenance", {
      enumerable: true,
      get: () => true,
    });
    for (const extra of [
      {},
      { conversationProvenance: false },
      { conversationProvenance: "true" },
      inherited,
      accessor,
    ]) {
      vi.setSystemTime(new Date("2024-03-04T09:00:00.000Z"));
      const records = await twoRuns(runtime(extra));
      expect(records.every((record) => source(record).conversationId === undefined)).toBe(true);
      expect(createHash("sha256").update(touchedBytes(records)).digest("hex")).toBe(BASE);
    }
  });
});
