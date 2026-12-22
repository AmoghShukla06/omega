import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { assembleContextPack, maybeRunMemoryConsolidation } from "./contexts.js";
import type { AgentSpec } from "./types.js";

const AGENT: AgentSpec = {
  id: "social-post-agent",
  name: "Social Post Agent",
  role: "writer",
  instructions: "Draft social posts.",
  memory: {
    enabled: true,
    scopes: ["agent"],
  },
};

describe("standing learned rules recall without keyword overlap and opt-in consolidation", () => {
  it("surfaces promoted learned rules in the context pack even with zero keyword overlap", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({
      kind: "procedural",
      scope: "agent",
      agentId: AGENT.id,
      content: "No emoji in hooks.",
      tags: ["learned", "style"],
      importance: 0.9,
    });

    const plain = await assembleContextPack({
      agent: AGENT,
      memory: store,
      input: { input: "Draft a quarterly product release summary." },
      context: { sessionId: "s-1" },
    });
    expect(plain.standingDirectives).toBeUndefined();

    const withRules = await assembleContextPack({
      agent: AGENT,
      memory: store,
      input: { input: "Draft a quarterly product release summary." },
      context: { sessionId: "s-1" },
      options: { includeLearnedRules: true },
    });
    expect(withRules.standingDirectives).toBeDefined();
    expect(withRules.standingDirectives).toContain("No emoji in hooks.");
  });

  it("surfaces configured alwaysKinds without keyword overlap and preserves tenant isolation", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({ kind: "procedural", scope: "agent", agentId: AGENT.id, content: "Always use the approved release checklist.", tags: [], importance: 0.8 });
    await store.put({ kind: "semantic", scope: "agent", agentId: "other-agent", content: "Do not leak this rule.", tags: [], importance: 1 });
    const pack = await assembleContextPack({
      agent: { ...AGENT, memory: { enabled: true, scopes: ["agent"], alwaysKinds: ["procedural"] } },
      memory: store,
      input: { input: "Write a quarterly weather summary." },
      context: { sessionId: "s-1" },
    });
    expect(pack.standingDirectives).toBeUndefined();
    expect(pack.entries.map(({ record }) => record.content)).toContain("Always use the approved release checklist.");
    expect(pack.entries.map(({ record }) => record.content)).not.toContain("Do not leak this rule.");
  });

  it("caps alwaysKinds rows and keeps them additive to ranked recall", async () => {
    const store = new InMemoryMemoryStore();
    for (let i = 0; i < 50; i += 1) {
      await store.put({ kind: "procedural", scope: "agent", agentId: AGENT.id, content: `Procedure ${i}: format the changelog before tagging.`, tags: [], importance: 0.5 });
    }
    await store.put({ kind: "semantic", scope: "agent", agentId: AGENT.id, content: "The weather station code is KX41.", tags: [], importance: 0.5 });
    const assemble = (memory: AgentSpec["memory"]) => assembleContextPack({
      agent: { ...AGENT, memory },
      memory: store,
      input: { input: "What is the weather station code?" },
      context: { sessionId: "s-1" },
    });
    // Always-rows carry an infinite score; ranked rows keep their retrieval score.
    const alwaysRows = (pack: Awaited<ReturnType<typeof assemble>>) => pack.entries.filter(({ score }) => score === Number.POSITIVE_INFINITY).length;

    const ranked = await assemble({ enabled: true, scopes: ["agent"], topK: 8 });
    expect(ranked.entries.map(({ record }) => record.content)).toContain("The weather station code is KX41.");

    const withTopK = await assemble({ enabled: true, scopes: ["agent"], alwaysKinds: ["procedural"], topK: 8 });
    expect(withTopK.entries.map(({ record }) => record.content)).toContain("The weather station code is KX41.");
    expect(alwaysRows(withTopK)).toBe(8);
    expect(withTopK.entries.length - alwaysRows(withTopK)).toBe(ranked.entries.length);

    const unbounded = await assemble({ enabled: true, scopes: ["agent"], alwaysKinds: ["procedural"] });
    expect(unbounded.entries.map(({ record }) => record.content)).toContain("The weather station code is KX41.");
    expect(alwaysRows(unbounded)).toBe(8);
  });

  it("runs bounded DreamingEngine consolidation once threshold and cooldown interval are met", async () => {
    const store = new InMemoryMemoryStore();
    for (let i = 0; i < 4; i += 1) {
      await store.put({
        kind: "episodic",
        scope: "agent",
        agentId: AGENT.id,
        content: `Release checklist step ${i}: verify build artifacts and changelog before publishing.`,
        tags: ["release", "checklist"],
        importance: 0.7,
      });
    }

    let now = 10_000;
    const skipped = await maybeRunMemoryConsolidation(store, { minRecords: 10, nowMs: () => now });
    expect(skipped).toBeUndefined();

    const ran = await maybeRunMemoryConsolidation(store, {
      minRecords: 3,
      minIntervalMs: 5_000,
      nowMs: () => now,
    });
    expect(ran).toBeDefined();
    expect(ran?.dreamId).toBeTruthy();

    now += 1_000;
    const throttled = await maybeRunMemoryConsolidation(store, {
      minRecords: 3,
      minIntervalMs: 5_000,
      nowMs: () => now,
    });
    expect(throttled).toBeUndefined();

    now += 10_000;
    const pack = await assembleContextPack({
      agent: AGENT,
      memory: store,
      input: { input: "Prepare release notes" },
      context: { sessionId: "s-2" },
      options: { autoConsolidate: { minRecords: 3, minIntervalMs: 5_000, nowMs: () => now } },
    });
    expect(pack.query).toBeTruthy();
  });
});
