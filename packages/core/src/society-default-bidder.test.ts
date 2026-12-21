import { describe, expect, it } from "vitest";
import { formSociety } from "./society-emergence.js";
import {
  contentStems,
  createCapabilityScorerProvider,
  createDefaultBidder,
  createModelBidderProvider,
  parseBatchScores,
  scoreCapabilityFit
} from "./society-default-bidder.js";
import { functionModel } from "./testing/scripted-model.js";
import { createSpendBudgetLedger, createSpendBudgetedModelProvider, spendBudgetLedgerForProvider } from "./spend-budget.js";
import { runSociety } from "./society-runtime.js";

const CANDIDATES = [
  { id: "t:researcher", name: "Researcher", capabilities: "Investigates, reads, gathers evidence, verifies facts." },
  { id: "t:implementer", name: "Implementer", capabilities: "Executes changes: writes files, runs commands, builds artifacts." },
  { id: "t:critic", name: "Critic", capabilities: "Adversarially reviews work, finds flaws, verifies against the goal." }
];
const ROLES = [
  { name: "researcher", description: "Gathers information and explores the problem space", required: true },
  { name: "implementer", description: "Implements the solution based on research", required: true },
  { name: "critic", description: "Reviews and critiques the implementation for correctness", required: true }
];

describe("capability scorer", () => {
  it("ignores stop words and stems agent nouns", () => {
    expect([...contentStems("The reviewer reviews the work for all of the tasks")]).toEqual(["review"]);
  });

  it("scores a role named like the candidate far above one that merely shares a sentence", () => {
    const own = scoreCapabilityFit(ROLES[2]!, CANDIDATES[2]!);
    const other = scoreCapabilityFit(ROLES[2]!, CANDIDATES[0]!);
    expect(own.fitScore).toBeGreaterThanOrEqual(60);
    expect(other.fitScore).toBeLessThan(own.fitScore - 40);
  });

  it("a description full of stop words matches nothing", () => {
    expect(scoreCapabilityFit({ name: "x", description: "the and for with that this" }, { id: "a", name: "A", capabilities: "the and for with that this" }).fitScore).toBe(0);
  });

  it("with no injected provider formSociety staffs one distinct member per role", async () => {
    const plan = await formSociety({ goal: "g", candidates: CANDIDATES, roles: ROLES, distinctMembers: true });
    expect(plan.providerId).toBe("capability-scorer");
    expect(plan.assignments.map((a) => [a.roleName, a.candidateId])).toEqual([
      ["researcher", "t:researcher"], ["implementer", "t:implementer"], ["critic", "t:critic"]
    ]);
  });

  it("spreading is only a preference: more roles than candidates still fills every role", async () => {
    const plan = await formSociety({ goal: "g", candidates: CANDIDATES.slice(0, 2), roles: ROLES, distinctMembers: true });
    expect(plan.status).toBe("formed");
    expect(plan.assignments).toHaveLength(3);
  });

  it("without distinctMembers a flat bidder piles every role on the first candidate (the spread is what separates them)", async () => {
    const flat = { id: "flat", supports: ["text" as const], generate: async () => ({ content: '{"fitScore":50,"rationale":"x"}' }) };
    const piled = await formSociety({ goal: "g", candidates: CANDIDATES, roles: ROLES, provider: flat });
    expect(new Set(piled.assignments.map((a) => a.candidateId)).size).toBe(1);
    const spread = await formSociety({ goal: "g", candidates: CANDIDATES, roles: ROLES, provider: flat, distinctMembers: true });
    expect(new Set(spread.assignments.map((a) => a.candidateId)).size).toBe(3);
  });

  it("provider answers parse back through the market", async () => {
    const reply = await createCapabilityScorerProvider().generate({
      agent: { id: "a", name: "a", instructions: "", model: "m" },
      messages: [{ role: "user", content: "GOAL: g\nROLE: critic\nROLE DESCRIPTION: reviews work\nCANDIDATE: Critic\nCANDIDATE ID: t:critic\nCANDIDATE CAPABILITIES: reviews" }],
      tools: [], modalities: ["text"]
    });
    expect(JSON.parse(reply.content as string).fitScore).toBeGreaterThanOrEqual(60);
  });
});

// Candidates and roles that share no words, so the local scorer cannot tell them apart and the model must.
const VAGUE_CANDIDATES = [
  { id: "t:one", name: "Unit One", capabilities: "handles things" },
  { id: "t:two", name: "Unit Two", capabilities: "handles other things" },
  { id: "t:three", name: "Unit Three", capabilities: "handles stuff" }
];
const VAGUE_ROLES = [
  { name: "alpha", description: "do the first duty", required: true },
  { name: "beta", description: "do the second duty", required: true },
  { name: "gamma", description: "do the third duty", required: true }
];

describe("model bidder", () => {
  it("never calls the model for a roster the local scorer decides", async () => {
    const model = functionModel({ id: "bid-model", respond: () => { throw new Error("must not be asked"); } });
    const plan = await formSociety({ goal: "g", candidates: CANDIDATES, roles: ROLES, provider: createModelBidderProvider(model, { candidates: CANDIDATES }), distinctMembers: true });
    expect(model.requests).toHaveLength(0);
    expect(plan.assignments.map((a) => a.candidateId)).toEqual(["t:researcher", "t:implementer", "t:critic"]);
  });

  it("asks the model once per UNDECIDED role (not once per pair) and uses its scores", async () => {
    const model = functionModel({
      id: "bid-model",
      respond: (request) => {
        const text = String(request.messages[0]?.content);
        const role = /^ROLE: (.*)$/m.exec(text)![1];
        const favourite = role === "alpha" ? "t:three" : role === "beta" ? "t:one" : "t:two";
        return JSON.stringify({ scores: VAGUE_CANDIDATES.map((c) => ({ id: c.id, fitScore: c.id === favourite ? 90 : 10, rationale: "m" })) });
      }
    });
    const plan = await formSociety({ goal: "g", candidates: VAGUE_CANDIDATES, roles: VAGUE_ROLES, provider: createModelBidderProvider(model, { candidates: VAGUE_CANDIDATES }) });
    expect(model.requests).toHaveLength(3);
    expect(model.requests.every((r) => r.agent.model === "bid-model")).toBe(true);
    expect(plan.assignments.map((a) => [a.roleName, a.candidateId])).toEqual([["alpha", "t:three"], ["beta", "t:one"], ["gamma", "t:two"]]);
  });

  it("a mixed roster asks only about the role the scorer cannot decide", async () => {
    const roster = [...CANDIDATES, { id: "t:x", name: "Unit X", capabilities: "handles things" }];
    const roles = [ROLES[2]!, { name: "omega", description: "do the last duty", required: true }];
    const model = functionModel({ id: "m", respond: () => JSON.stringify({ scores: roster.map((c) => ({ id: c.id, fitScore: c.id === "t:x" ? 80 : 5, rationale: "m" })) }) });
    const plan = await formSociety({ goal: "g", candidates: roster, roles, provider: createModelBidderProvider(model, { candidates: roster }) });
    expect(model.requests).toHaveLength(1);
    expect(String(model.requests[0]!.messages[0]!.content)).toContain("ROLE: omega");
    expect(plan.assignments.map((a) => [a.roleName, a.candidateId])).toEqual([["critic", "t:critic"], ["omega", "t:x"]]);
  });

  it("falls back per bid to the scorer, and says so, when the model fails or skips a candidate", async () => {
    const broken = functionModel({ id: "broken", respond: () => new Error("quota") });
    const plan = await formSociety({ goal: "g", candidates: VAGUE_CANDIDATES, roles: VAGUE_ROLES, provider: createModelBidderProvider(broken, { candidates: VAGUE_CANDIDATES }), distinctMembers: true });
    expect(plan.status).toBe("formed");
    expect(plan.bids.every((b) => b.rationale.includes("capability scorer used (the model call failed: quota)"))).toBe(true);
    expect(plan.assignments).toHaveLength(3);

    const partial = functionModel({ id: "partial", respond: () => JSON.stringify({ scores: [{ id: "t:three", fitScore: 99, rationale: "m" }] }) });
    const second = await formSociety({ goal: "g", candidates: VAGUE_CANDIDATES, roles: [VAGUE_ROLES[0]!], provider: createModelBidderProvider(partial, { candidates: VAGUE_CANDIDATES }) });
    expect(second.bids.find((b) => b.candidateId === "t:one")!.rationale).toContain("the model left this candidate out");
    expect(second.assignments[0]).toMatchObject({ candidateId: "t:three", fitScore: 99 });
  });

  it("an aborted call is not swallowed into a fallback", async () => {
    const controller = new AbortController();
    const hung = { id: "hung", supports: ["text" as const], generate: async () => { controller.abort(new Error("stop")); throw new Error("aborted"); } };
    const bidder = createModelBidderProvider(hung, { candidates: VAGUE_CANDIDATES });
    await expect(bidder.generate({ agent: { id: "a", name: "a", instructions: "", model: "m" }, messages: [{ role: "user", content: "GOAL: g\nROLE: alpha\nROLE DESCRIPTION: do the first duty\nCANDIDATE ID: t:one" }], tools: [], modalities: ["text"], signal: controller.signal })).rejects.toThrow("aborted");
  });

  it("parseBatchScores clamps, reads fenced JSON and drops junk", () => {
    const rows = parseBatchScores('```json\n{"scores":[{"id":"a","fitScore":140},{"id":"b","fitScore":"30","rationale":"r"},{"fitScore":5},{"id":"c","fitScore":"x"}]}\n```');
    expect([...rows.entries()]).toEqual([["a", { fitScore: 100, rationale: "" }], ["b", { fitScore: 30, rationale: "r" }]]);
    expect(parseBatchScores("no json").size).toBe(0);
  });

  it("createDefaultBidder is the scorer without a model and the model bidder with one", () => {
    expect(createDefaultBidder(undefined, { candidates: CANDIDATES }).id).toBe("capability-scorer");
    expect(createDefaultBidder(functionModel({ id: "m", respond: () => "" }), { candidates: CANDIDATES }).id).toBe("model-bidder:m");
  });
});

describe("model bidder under a hard spend budget", () => {
  it("rides on the worker's ledger: the bidder is bound to it and its calls are charged there", async () => {
    let calls = 0;
    let planCalls = 0;
    const raw = {
      id: "metered",
      supports: ["text" as const],
      billing: "free" as const,
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 5 },
      generate: async (request: { messages: { content: unknown }[] }) => {
        calls += 1;
        const text = request.messages.map((m) => String(m.content)).join("\n");
        // EMG-05: runSociety plans with the society planner.
        if (text.includes("You are the planner for a society of agents")) {
          planCalls += 1;
          return { content: JSON.stringify({ mode: "society", rationale: "two duties", subtasks: [
            { id: "s1", objective: "first duty", role: "explore", dependsOn: [], successCriterion: "done" },
            { id: "s2", objective: "second duty", role: "implement", dependsOn: [], successCriterion: "done" }
          ] }), usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
        }
        if (text.includes("Score every candidate")) {
          return { content: JSON.stringify({ scores: VAGUE_CANDIDATES.map((c) => ({ id: c.id, fitScore: c.id === "t:one" ? 90 : 10, rationale: "m" })) }), usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
        }
        return { content: "done", usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
      }
    };
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 10_000, reserveOutputTokens: 5 } });
    const worker = createSpendBudgetedModelProvider(raw as never, ledger);
    const bidder = createModelBidderProvider(worker, { candidates: VAGUE_CANDIDATES });
    expect(spendBudgetLedgerForProvider(bidder)).toBe(ledger);

    const result = await runSociety("g", VAGUE_CANDIDATES, { societyId: "budgeted-bids" }, {
      roles: VAGUE_ROLES.slice(0, 2),
      decompositionProvider: worker,
      workerProvider: worker,
      maxPeerRounds: 0
    });
    expect(result.status).toBe("completed");
    const bidCalls = 2; // one per undecided role
    expect(planCalls).toBe(1);
    expect(calls).toBe(planCalls + bidCalls + 2); // the plan, the bids, then one worker call per subtask
    expect(ledger.snapshot().totalTokens).toBe(calls * 10);
  });

  it("stems long trailing-digit strings in linear time without regex backtracking", () => {
    const tenThousandZeros = "0".repeat(10_000);
    const prefixed = `worker${tenThousandZeros}`;
    const start = performance.now();
    const stems = contentStems(`${tenThousandZeros} ${prefixed} analyst123 architecture`);
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(200);
    expect(stems.has(tenThousandZeros)).toBe(true);
    expect(stems.has(prefixed)).toBe(true);
    expect(stems.has("analyst123")).toBe(true);
    expect(stems.has("archit")).toBe(true);
  });
});
