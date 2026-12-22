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

  describe("alwaysKinds and the answer contract", () => {
    const rule = { kind: "procedural", scope: "agent", agentId: AGENT.id, content: "Always use the approved release checklist.", tags: [], importance: 0.8 } as const;
    const fact = { kind: "semantic", scope: "agent", agentId: AGENT.id, content: "The weather station code is KX41.", tags: [], importance: 0.5 } as const;
    const assemble = (memory: InMemoryMemoryStore, input: string, policy: Partial<NonNullable<AgentSpec["memory"]>>, options?: Parameters<typeof assembleContextPack>[0]["options"]) => assembleContextPack({
      agent: { ...AGENT, memory: { enabled: true, scopes: ["agent"], ...policy } },
      memory,
      input: { input },
      context: { sessionId: "s-1" },
      ...(options === undefined ? {} : { options }),
    });
    const contents = (pack: Awaited<ReturnType<typeof assemble>>) => pack.entries.map(({ record }) => record.content);
    // The policy ends with one basis row per recalled record; record ids differ between stores, dates do not matter here.
    const contract = (pack: Awaited<ReturnType<typeof assemble>>) => pack.answerPolicy?.replaceAll(/mem:[\w-]+/gu, "mem:id").replaceAll(/\d{4}-\d\d-\d\dT[\d:.]+Z/gu, "time");

    it.each([
      ["no budget", undefined],
      ["a budget", { tokenBudget: 2_000 }],
      ["a tight budget", { tokenBudget: 120 }],
      ["strict abstention", { strictAbstention: true }],
      ["an explicit answer mode", { answerContract: "question-sensitive" as const }],
    ])("a pinned rule leaves an unrelated question's contract as it is without the pin (%s)", async (_name, options) => {
      const store = new InMemoryMemoryStore();
      const empty = new InMemoryMemoryStore();
      await store.put(rule);
      const pinned = await assemble(store, "What is 2+2?", { alwaysKinds: ["procedural"] }, options);
      expect(contents(pinned)).toEqual([rule.content]);
      expect(contract(pinned)).toBe(contract(await assemble(empty, "What is 2+2?", {}, options)));
      expect(pinned.answerPolicy ?? "").not.toContain("answerPolicyGate");
    });

    it("recalled evidence still switches the contract, with or without the pin", async () => {
      const store = new InMemoryMemoryStore();
      await store.put(rule);
      await store.put(fact);
      const recall = { kinds: ["semantic" as const] };
      const pinned = await assemble(store, "What is the weather station code?", { ...recall, alwaysKinds: ["procedural"] });
      expect(contents(pinned)).toEqual([rule.content, fact.content]);
      expect(pinned.answerPolicy).toContain("answerPolicyGate: evidence");
      expect(pinned.answerPolicy).toContain(`mem:${pinned.entries[1]!.record.id}`);
      expect(pinned.answerPolicy).not.toContain(`mem:${pinned.entries[0]!.record.id}`);
      expect(contract(pinned)).toBe(contract(await assemble(store, "What is the weather station code?", recall)));
      // Room for both rows but not for the contract: the evidence is served without it, never cut to the pinned rule alone.
      const tight = await assemble(store, "What is the weather station code?", { ...recall, alwaysKinds: ["procedural"] }, { tokenBudget: 200 });
      expect(contents(tight)).toEqual([rule.content, fact.content]);
      expect(tight).toMatchObject({ answerPolicySkipped: "budget" });
    });

    it("a pinned rule the question asks about is evidence, as it is without the pin", async () => {
      const store = new InMemoryMemoryStore();
      await store.put(rule);
      const question = "Which release checklist is approved?";
      const pinned = await assemble(store, question, { alwaysKinds: ["procedural"] });
      expect(contents(pinned)).toEqual([rule.content]);
      expect(pinned.answerPolicy).toContain("answerPolicyGate: evidence");
      expect(contract(pinned)).toBe(contract(await assemble(store, question, {})));
    });

    it("a pinned rule never reaches the fact extractor", async () => {
      const store = new InMemoryMemoryStore();
      await store.put(rule);
      const seen: string[] = [];
      const extractor = async (input: { readonly records: readonly { readonly content: string }[] }) => {
        seen.push(...input.records.map(({ content }) => content));
        return { claims: [] };
      };
      await assemble(store, "What is 2+2?", { alwaysKinds: ["procedural"] }, { factResolve: true, factResolveExtractor: extractor } as never);
      expect(seen).toEqual([]);
    });

    it("keeps a superseded rule out, whatever kind replaced it", async () => {
      const store = new InMemoryMemoryStore();
      const old = await store.put(rule);
      await store.put({ ...rule, kind: "semantic", content: "Use the short checklist for hotfixes.", metadata: { supersedes: [old.id] } });
      const pinned = await assemble(store, "What is 2+2?", { alwaysKinds: ["procedural"] });
      expect(contents(pinned)).not.toContain(rule.content);
      const learned = new InMemoryMemoryStore();
      const first = await learned.put({ ...rule, tags: ["learned"] });
      await learned.put({ ...rule, content: "Use the new checklist.", tags: ["learned"], metadata: { supersedes: [first.id] } });
      const both = await assemble(learned, "What is 2+2?", { alwaysKinds: ["procedural"] }, { includeLearnedRules: true });
      expect(contents(both)).toEqual(["Use the new checklist."]);
      expect(both.standingDirectives).toContain("Use the new checklist.");
      expect(both.standingDirectives).not.toContain(rule.content);
    });

    it("leaves a playbook its outcomes demoted or archived out of ranked recall and out of the pinned rows", async () => {
      for (const status of ["promoted", "demoted", "archived"] as const) {
        const store = new InMemoryMemoryStore();
        await store.put({ ...rule, content: "Playbook: publish the weather station release.", metadata: { ingest: { omegaLiving: { kind: "procedural_playbook", playbook: { id: "p1", slug: "publish-weather", steps: ["publish"], status } } } } });
        const offered = status === "promoted" ? 1 : 0;
        expect((await assemble(store, "How do I publish the weather station release?", {})).entries, status).toHaveLength(offered);
        expect((await assemble(store, "What is 2+2?", { alwaysKinds: ["procedural"] })).entries, status).toHaveLength(offered);
      }
    });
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
