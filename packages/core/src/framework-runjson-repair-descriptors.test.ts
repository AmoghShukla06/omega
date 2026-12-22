import { InMemoryMemoryStore } from "@omega/memory/stores";
import { describe, expect, it, vi } from "vitest";
import { createOmega } from "./framework.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { AgentSpec } from "./types.js";

// A sourceTimestamps descriptor used to select a different repair-copy path.
// Exercise both policy shapes through an actual invalid reply and repair.
describe.each([false, true])("runJson retrieval repair (owns sourceTimestamps: %s)", (ownsSourceTime) => {
  async function repair(retrieval: PropertyDescriptor) {
    const policy: NonNullable<AgentSpec["memory"]> = { enabled: true, scopes: ["session"], writeUserMessages: true };
    if (ownsSourceTime) Object.defineProperty(policy, "sourceTimestamps", { value: true });
    Object.defineProperty(policy, "retrieval", retrieval);
    const store = new InMemoryMemoryStore();
    const search = vi.spyOn(store, "search").mockResolvedValue([]);
    const model = scriptedModel({ turns: ["not JSON", '{"ok":true}'] });
    const app = createOmega({ memory: store, providers: [model], agents: [
      { id: "repair", name: "Repair", instructions: "Return JSON.", model: model.id, memory: policy }
    ] });
    const result = await app.runJson("Recall the orchard plan.", { output: { type: "object" }, sessionId: "session" });
    expect(result.repairs).toBe(1);
    expect(result.json).toStrictEqual({ ok: true });
    const repaired = model.requests[1]!.agent.memory!;
    expect(repaired.writeUserMessages).toBe(false);
    return {
      descriptor: Object.getOwnPropertyDescriptor(repaired, "retrieval"),
      queries: search.mock.calls.map(([{ retrieval, limit }]) => ({ retrieval, limit }))
    };
  }

  // W-ON-1: an absent (accessor-dropped) retrieval policy gets the full ON recall profile, as a store query carries it.
  // brief: "In RUNTIME_DEFAULT_RECALL set joinCompletion: false and lexicalAssociation: false (in place)"; paired RED: contexts-default-profile.test.ts PROFILE_JOIN_LEXICAL_OFF.
  const rtl2 = { retrieval: { mode: "hybrid", gistRescue: true, answerTimeSelection: true, answerFromRecalledEvidence: true,
    aggregateExpansion: true, boundedQueryVariants: "fast", contextKeys: true, conversationFactValidity: "auto", episodicContext: true, eventRangeExecute: true,
    factAugmentedKey: true, factSourceFusion: true, gistBlend: true, gistMargin: true, includeDiagnostics: false, joinCompletion: false,
    legInterleave: true, lexicalAssociation: false, predicatePairRecall: true, preferenceIntent: true, queryCenteredWindow: true,
    rankFusion: "rrf", rankResolution: true, recencyFromValidTime: true, replyPromotion: true, replyQueryGate: true,
    selectionNoPad: true, selectionRerank: "off", sessionSummaries: true, supersessionDemotion: true, supersessionOrder: true, termSpecificity: true,
    turnNeighbours: 1 }, limit: 12 };
  it("does not invoke a throwing retrieval getter after invalid JSON", async () => {
    const get = vi.fn(() => { throw new Error("retrieval getter ran"); });
    const { descriptor, queries } = await repair({ enumerable: true, get });
    expect(get).not.toHaveBeenCalled();
    expect(descriptor).toBeUndefined();
    expect(queries).toStrictEqual([rtl2, rtl2]);
  });

  it("drops a setter-only retrieval accessor instead of copying it as undefined data", async () => {
    const set = vi.fn();
    const { descriptor, queries } = await repair({ enumerable: true, set });
    expect(set).not.toHaveBeenCalled();
    expect(descriptor).toBeUndefined();
    expect(queries).toStrictEqual([rtl2, rtl2]);
  });

  it("keeps a non-enumerable empty retrieval opt-out at eight results during repair", async () => {
    const optOut = { value: {}, enumerable: false, configurable: false, writable: false };
    const { descriptor, queries } = await repair(optOut);
    const explicit = { retrieval: { answerTimeSelection: true }, limit: 8 };
    expect(queries).toStrictEqual([explicit, explicit]);
    expect(descriptor).toStrictEqual(optOut);
  });
});

// The repair copy reads one policy object. An option getter that swaps agent.memory mid-copy must not
// make the copy take later options, or the retrieval opt-out, from the replacement.
describe("runJson repair copy of a replaced policy", () => {
  it("copies every option from the policy it started with", async () => {
    const store = new InMemoryMemoryStore();
    vi.spyOn(store, "search").mockResolvedValue([]);
    const model = scriptedModel({ turns: ["not JSON", '{"ok":true}'] });
    const replacement = { enabled: true, scopes: ["session"], writeUserMessages: true,
      label: "replacement", topK: 9, retrieval: {} } as NonNullable<AgentSpec["memory"]>;
    let swaps = 0;
    const original = { enabled: true, scopes: ["session"], writeUserMessages: true,
      // Only the repair copy reads this unknown option; it fires after the first model request.
      get label() {
        const holder = model.requests[0]?.agent as { memory?: unknown } | undefined;
        if (model.requests.length === 1 && holder !== undefined && swaps === 0) { swaps += 1; holder.memory = replacement; }
        return "original";
      },
      topK: 4, retrieval: { mode: "keyword" } } as unknown as NonNullable<AgentSpec["memory"]>;
    const app = createOmega({ memory: store, providers: [model], agents: [
      { id: "repair", name: "Repair", instructions: "Return JSON.", model: model.id, memory: original }
    ] });
    const result = await app.runJson("Recall the orchard plan.", { output: { type: "object" }, sessionId: "session" });
    expect(result.repairs).toBe(1);
    expect(swaps).toBe(1);
    const repaired = model.requests[1]!.agent.memory as unknown as Record<string, unknown>;
    expect({ ...repaired }).toStrictEqual({ enabled: true, scopes: ["session"], writeUserMessages: false,
      label: "original", topK: 4, retrieval: { mode: "keyword" } });
  });
});
