import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/core";
import { forgetUserFactsReport, planForgetTargets, rememberVerifiedUserFact } from "./memory-operator.js";

// /forget must also erase lessons that /dream or /evolve wrote in their own words.
const ctx = { projectId: "proj-ref-2172", agentId: "chat", sessionId: "sess-1" };

async function seedFact(store: InMemoryMemoryStore, fact: string): Promise<string> {
  const remembered = await rememberVerifiedUserFact(store, fact, ctx, "command");
  expect(remembered.ok).toBe(true);
  return remembered.id!;
}

function lesson(store: InMemoryMemoryStore, content: string, tags: string[], source: string) {
  return store.put({
    scope: "workspace",
    workspaceId: ctx.projectId,
    agentId: ctx.agentId,
    kind: "procedural",
    content,
    tags,
    importance: 0.8,
    metadata: { source }
  });
}

describe("/forget cascades to paraphrased derived lessons", () => {
  it("after /dream: erases a lesson that paraphrases the fact but keeps its identifier, and names it in preview and receipt", async () => {
    const store = new InMemoryMemoryStore();
    const factId = await seedFact(store, "Store pears for agent a7 in the pantry bay ZK-4127");
    const derived = await lesson(
      store,
      "[Cross-session procedural lesson] Agent a7's pears belong in pantry bay ZK-4127; check that bay first.",
      ["cross-session", "dream-lesson", "pantry"],
      "dreaming-engine"
    );
    const unrelated = await lesson(
      store,
      "[Cross-session procedural lesson] Sweep the pantry bay ZK-9001 every Friday.",
      ["cross-session", "dream-lesson", "pantry"],
      "dreaming-engine"
    );

    const plan = await planForgetTargets(store, "pantry bay ZK-4127", ctx);
    expect(plan.derived.map((r) => r.id)).toEqual([derived.id]);

    const report = await forgetUserFactsReport(store, "pantry bay ZK-4127", ctx);
    expect(report.failed).toEqual([]);
    expect(report.erased.map((e) => e.content)).toContain(derived.content);
    expect(await store.get(factId)).toBeUndefined();
    expect(await store.get(derived.id)).toBeUndefined();
    expect(await store.get(unrelated.id)).toBeDefined();
    const remaining = (await store.list()).map((r) => r.content).join("\n");
    expect(remaining).not.toContain("ZK-4127");
  });

  it("after /evolve: erases a lesson that rewords the fact without an identifier, but keeps a lesson that only shares the topic", async () => {
    const store = new InMemoryMemoryStore();
    const factId = await seedFact(store, "Spare house keys are hidden under the blue flowerpot by the garage");
    const derived = await lesson(
      store,
      "Lesson: the spare house keys are kept under the blue flowerpot next to the garage.",
      ["lesson", "evolve"],
      "evolve"
    );
    const topical = await lesson(store, "Lesson: always return house keys to the hook after use.", ["lesson", "evolve"], "evolve");

    const report = await forgetUserFactsReport(store, "spare house keys", ctx);
    expect(report.erased.map((e) => e.content)).toContain(derived.content);
    expect(await store.get(factId)).toBeUndefined();
    expect(await store.get(derived.id)).toBeUndefined();
    expect(await store.get(topical.id)).toBeDefined();
    const remaining = (await store.list()).map((r) => r.content.toLowerCase()).join("\n");
    expect(remaining).not.toContain("flowerpot");
  });

  it("does not cascade to lessons when /forget matched no fact", async () => {
    const store = new InMemoryMemoryStore();
    const kept = await lesson(store, "Pantry bay ZK-4127 holds pears.", ["lesson"], "dreaming-engine");
    const report = await forgetUserFactsReport(store, "pantry bay ZK-4127", ctx);
    expect(report.erased).toEqual([]);
    expect(await store.get(kept.id)).toBeDefined();
  });
});
