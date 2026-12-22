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
