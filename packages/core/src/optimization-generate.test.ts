import { describe, expect, it } from "vitest";
import {
  generateOptimizationCandidates,
  promoteGeneratedOptimizationCandidate,
  OmegaRuntime,
  ProviderRegistry,
  type AgentOptimizationCandidate,
  type AgentSpec,
  type EvalSuite,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type SimulationScenario
} from "./index.js";

// `generateOptimizationCandidates` (the API behind `omega optimize --generate`) PROPOSES new instructions with a
// model call (reflective mutation: current instructions + fit-set failures + judge feedback), scores each proposal on the
// FIT set only, keeps the best, reports held-out separately, and is bounded (rounds, model calls, dollars) and seeded.

/** The agent under optimization: its answer is built from instruction tokens, so instructions alone decide each case. */
class InstructionDrivenModel implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly seen: { instructions: string; input: string }[] = [];
  constructor(readonly id: string) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const instructions = request.agent.instructions ?? "";
    const last = request.messages[request.messages.length - 1];
    const input = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
    this.seen.push({ instructions, input });
    const words = [
      instructions.includes("MENTION_SHIP") ? "ship" : undefined,
      instructions.includes("MENTION_PLAN") ? "plan" : undefined,
      instructions.includes("MENTION_RELEASE") ? "release" : undefined
    ].filter((word): word is string => word !== undefined);
    return { content: words.length ? `answer: ${words.join(" ")}` : "answer: nothing" };
  }
}

/** The proposer (reflective mutation model) stub: replies with scripted instructions, tagged with the prompt's variation seed. */
class ScriptedProposer implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly prompts: string[] = [];
  calls = 0;
  constructor(
    readonly id: string,
    private readonly script: (call: number, variation: string) => string,
    private readonly costUsd?: number
  ) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const text = request.messages.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");
    this.prompts.push(text);
    const variation = /Variation seed: (\S+)/.exec(text)?.[1] ?? "none";
    const body = this.script(this.calls, variation);
    this.calls += 1;
    return {
      content: `Here is the improved set.\n<improved_instructions>\n${body}\n</improved_instructions>`,
      ...(this.costUsd !== undefined ? { usage: { inputTokens: 10, outputTokens: 10, costUsd: this.costUsd } } : {})
    };
  }
}

const baselineAgent: AgentSpec = {
  id: "desk",
  name: "Desk",
  instructions: "Be helpful. MENTION_RELEASE",
  model: "desk-model",
  sandbox: { mode: "none" }
};
const baseline: AgentOptimizationCandidate = { id: "current", agent: baselineAgent };

const fit: EvalSuite = {
  id: "fit",
  cases: [
    { id: "ships", input: "Can this ship?", judges: [{ kind: "output.contains", params: { text: "ship" } }] },
    { id: "plans", input: "Explain the plan", judges: [{ kind: "output.contains", params: { text: "plan" } }] }
  ]
};
const heldOut: EvalSuite = {
  id: "held",
  cases: [{ id: "summary", input: "Summarize the release", judges: [{ kind: "output.contains", params: { text: "release" } }] }]
};

const conversation: SimulationScenario = {
  id: "conversation",
  judges: [{ kind: "trace.excludes", params: { kinds: ["run.failed"] } }],
  turns: [{ id: "turn-1", input: "What happens next?", judges: [{ kind: "output.contains", params: { text: "answer" } }] }]
};

function runtimeFactoryFor(model: InstructionDrivenModel) {
  return () => new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
}

describe("generateOptimizationCandidates (omega optimize --generate)", () => {
  it("selects on the FIT set only; held-out is run after selection and reported separately", async () => {
    const model = new InstructionDrivenModel("desk-model");
    // A wins the fit set but forgets the release; B keeps the release but only half-wins the fit set.
    const proposer = new ScriptedProposer("proposer", (call) => (call === 0 ? "Answer briefly. MENTION_SHIP MENTION_PLAN" : "Answer briefly. MENTION_SHIP MENTION_RELEASE"));
    const result = await generateOptimizationCandidates({
      baseline,
      fitEvalSuites: [fit],
      heldOutEvalSuites: [heldOut],
      proposer,
      rounds: 1,
      candidatesPerRound: 2,
      seed: 1,
      runtimeFactory: runtimeFactoryFor(model)
    });

    expect(result.rounds).toHaveLength(1);
    const round = result.rounds[0]!;
    expect(round.generated.map((entry) => entry.fitScore)).toEqual([1, 0.5]);
    expect(result.optimization.accepted).toBe(true);
    expect(result.optimization.selected.candidate.agent.instructions).toBe("Answer briefly. MENTION_SHIP MENTION_PLAN");
    // Every candidate's evalResults are fit-only.
    for (const candidate of result.optimization.candidates) {
      expect(candidate.evalResults.map((suite) => suite.id)).toEqual(["fit"]);
    }
    // Held-out ran only for the baseline and the already-selected candidate, never for B.
    const heldOutRuns = model.seen.filter((entry) => entry.input.includes("Summarize the release")).map((entry) => entry.instructions);
    expect(heldOutRuns.sort()).toEqual(["Answer briefly. MENTION_SHIP MENTION_PLAN", "Be helpful. MENTION_RELEASE"]);
    // The proposer never saw a held-out case.
    expect(proposer.prompts.join("\n")).not.toContain("Summarize the release");
    // The reflective prompt shows the current instructions, the failures and their feedback.
    expect(proposer.prompts[0]).toContain("Be helpful. MENTION_RELEASE");
    expect(proposer.prompts[0]).toContain("Explain the plan");
    expect(proposer.prompts[0]).toMatch(/output\.contains/);
    // Held-out is reported on its own.
    expect(result.heldOut?.baseline.map((suite) => [suite.id, suite.score])).toEqual([["held", 1]]);
    expect(result.heldOut?.selected.map((suite) => [suite.id, suite.score])).toEqual([["held", 0]]);
    // Per round: the score climb and a short diff of each kept candidate vs the current instructions.
    expect(result.scoreClimb).toEqual([0, 1]);
    expect(round.bestFitScore).toBe(1);
    expect(round.kept.map((entry) => entry.candidateId)).toEqual([round.generated[0]!.candidateId]);
    expect(round.kept[0]!.diff).toEqual(["- Be helpful. MENTION_RELEASE", "+ Answer briefly. MENTION_SHIP MENTION_PLAN"]);
  });

  it("promotion refuses a generated candidate that loses held-out cases, and promotes one that wins without regressions", async () => {
    const model = new InstructionDrivenModel("desk-model");
    const losing = await generateOptimizationCandidates({
      baseline,
      fitEvalSuites: [fit],
      heldOutEvalSuites: [heldOut],
      proposer: new ScriptedProposer("proposer", () => "MENTION_SHIP MENTION_PLAN"),
      rounds: 1,
      candidatesPerRound: 1,
      runtimeFactory: runtimeFactoryFor(model)
    });
    expect(losing.optimization.accepted).toBe(true);
    const refused = promoteGeneratedOptimizationCandidate(losing, { createdAt: "2026-11-29T00:00:00.000Z" });
    expect(refused.status).toBe("blocked");
    expect(refused.heldOutGate?.decision).toBe("reject");
    expect(refused.heldOutGate?.regressed).toEqual(["held/summary"]);
    expect(refused.promotedRelease).toBeUndefined();

    const heldOutWithPlan: EvalSuite = {
      ...heldOut,
      cases: [...heldOut.cases, { id: "plan-ready", input: "Is the plan ready?", judges: [{ kind: "output.contains", params: { text: "plan" } }] }]
    };
    const winning = await generateOptimizationCandidates({
      baseline,
      fitEvalSuites: [fit],
      heldOutEvalSuites: [heldOutWithPlan],
      // The existing optimizer release policy also requires passing simulation evidence.
      simulationScenarios: [conversation],
      proposer: new ScriptedProposer("proposer", () => "MENTION_SHIP MENTION_PLAN MENTION_RELEASE"),
      rounds: 1,
      candidatesPerRound: 1,
      runtimeFactory: runtimeFactoryFor(model)
    });
    const promoted = promoteGeneratedOptimizationCandidate(winning, { createdAt: "2026-11-29T00:00:00.000Z" });
    expect(promoted.heldOutGate?.decision).toBe("promote");
    expect(promoted.replayGate?.decision).toBe("promote");
    expect(promoted.reason).toBeUndefined();
    expect(promoted.status).toBe("promoted");

    // No held-out set: a generated candidate cannot be promoted (fail closed).
    const noHeldOut = await generateOptimizationCandidates({
      baseline,
      fitEvalSuites: [fit],
      proposer: new ScriptedProposer("proposer", () => "MENTION_SHIP MENTION_PLAN"),
      rounds: 1,
      candidatesPerRound: 1,
      runtimeFactory: runtimeFactoryFor(model)
    });
    expect(noHeldOut.heldOut).toBeUndefined();
    expect(promoteGeneratedOptimizationCandidate(noHeldOut).status).toBe("blocked");
  });

  it("promotion refuses a generated candidate that wins held-out but loses a fit case the baseline passed (replay gate)", async () => {
    const model = new InstructionDrivenModel("desk-model");
    const fitWithRelease: EvalSuite = {
      ...fit,
      cases: [...fit.cases, { id: "release-note", input: "Write the release note", judges: [{ kind: "output.contains", params: { text: "release" } }] }]
    };
    const heldOutPlan: EvalSuite = {
      id: "held",
      cases: [{ id: "plan-ready", input: "Is the plan ready?", judges: [{ kind: "output.contains", params: { text: "plan" } }] }]
    };
    const result = await generateOptimizationCandidates({
      baseline,
      fitEvalSuites: [fitWithRelease],
      heldOutEvalSuites: [heldOutPlan],
      simulationScenarios: [conversation],
      constraints: { requireAllPassed: false, maxFailedSuites: 1 },
      proposer: new ScriptedProposer("proposer", () => "MENTION_SHIP MENTION_PLAN"),
      rounds: 1,
      candidatesPerRound: 1,
      runtimeFactory: runtimeFactoryFor(model)
    });
    expect(result.optimization.accepted).toBe(true);
    expect(result.optimization.selected.evalResults[0]!.score).toBeCloseTo(2 / 3, 10);
    const refused = promoteGeneratedOptimizationCandidate(result, { createdAt: "2026-11-29T00:00:00.000Z" });
    expect(refused.heldOutGate?.decision).toBe("promote");
    expect(refused.replayGate?.decision).toBe("reject");
    expect(refused.replayGate?.regressedCapabilities).toEqual(["fit"]);
    expect(refused.status).toBe("blocked");
    expect(refused.reason).toMatch(/replay gate rejected/);
    expect(refused.promotedRelease).toBeUndefined();
  });

  it("stops a budgeted run after a call whose cost cannot be told, never counting it as zero", async () => {
    const model = new InstructionDrivenModel("desk-model");
    const proposer = new ScriptedProposer("unpriced-proposer", (call) => `MENTION_RELEASE variant ${call}`);
    const result = await generateOptimizationCandidates({
      baseline,
      fitEvalSuites: [fit],
      proposer,
      rounds: 5,
      candidatesPerRound: 1,
      maxBudgetUsd: 1,
      runtimeFactory: runtimeFactoryFor(model)
    });
    expect(proposer.calls).toBe(1);
    expect(result.unpricedCalls).toBe(1);
    expect(result.stopReason).toBe("unpriced-call");
    expect(result.rounds).toHaveLength(1);
    expect(result.rounds[0]!.generated).toHaveLength(1);
  });

  it("stops cleanly at max rounds", async () => {
    const model = new InstructionDrivenModel("desk-model");
    const proposer = new ScriptedProposer("proposer", (call) => (call === 0 ? "MENTION_SHIP" : `MENTION_RELEASE try ${call}`));
    const result = await generateOptimizationCandidates({
      baseline,
      fitEvalSuites: [fit],
      proposer,
      rounds: 2,
      candidatesPerRound: 1,
      runtimeFactory: runtimeFactoryFor(model)
    });
    expect(result.rounds).toHaveLength(2);
    expect(result.modelCalls).toBe(2);
    expect(proposer.calls).toBe(2);
    expect(result.stopReason).toBe("max-rounds");
  });

  it("stops cleanly at max model calls, mid-round", async () => {
    const model = new InstructionDrivenModel("desk-model");
    const proposer = new ScriptedProposer("proposer", (call) => `MENTION_RELEASE variant ${call}`);
    const result = await generateOptimizationCandidates({
      baseline,
      fitEvalSuites: [fit],
      proposer,
      rounds: 5,
      candidatesPerRound: 2,
      maxModelCalls: 3,
      runtimeFactory: runtimeFactoryFor(model)
    });
    expect(proposer.calls).toBe(3);
    expect(result.modelCalls).toBe(3);
    expect(result.rounds).toHaveLength(2);
    expect(result.rounds[1]!.generated).toHaveLength(1);
    expect(result.stopReason).toBe("max-model-calls");
  });

  it("stops cleanly before a call would exceed the dollar budget", async () => {
    const model = new InstructionDrivenModel("desk-model");
    const proposer = new ScriptedProposer("proposer", (call) => `MENTION_RELEASE variant ${call}`, 0.4);
    const result = await generateOptimizationCandidates({
      baseline,
      fitEvalSuites: [fit],
      proposer,
      rounds: 10,
      candidatesPerRound: 1,
      maxBudgetUsd: 1,
      runtimeFactory: runtimeFactoryFor(model)
    });
    expect(proposer.calls).toBe(2);
    expect(result.spentUsd).toBeCloseTo(0.8, 10);
    expect(result.spentUsd).toBeLessThanOrEqual(1);
    expect(result.stopReason).toBe("max-budget-usd");
  });

  it("refuses bounds that are not positive", async () => {
    const model = new InstructionDrivenModel("desk-model");
    const proposer = new ScriptedProposer("proposer", () => "MENTION_SHIP");
    const base = { baseline, fitEvalSuites: [fit], proposer, runtimeFactory: runtimeFactoryFor(model) };
    await expect(generateOptimizationCandidates({ ...base, rounds: 0 })).rejects.toThrow(/rounds/);
    await expect(generateOptimizationCandidates({ ...base, maxModelCalls: -1 })).rejects.toThrow(/maxModelCalls/);
    await expect(generateOptimizationCandidates({ ...base, maxBudgetUsd: Number.NaN })).rejects.toThrow(/maxBudgetUsd/);
    expect(proposer.calls).toBe(0);
  });

  it("with a stub model the same seed gives the same candidate order and result; another seed varies", async () => {
    const run = async (seed: number) => {
      const model = new InstructionDrivenModel("desk-model");
      const proposer = new ScriptedProposer("proposer", (call, variation) => `${call % 2 === 0 ? "MENTION_SHIP" : "MENTION_PLAN"} v${variation}`);
      const result = await generateOptimizationCandidates({
        baseline,
        fitEvalSuites: [fit],
        proposer,
        rounds: 2,
        candidatesPerRound: 2,
        seed,
        runtimeFactory: runtimeFactoryFor(model)
      });
      return {
        prompts: proposer.prompts,
        order: result.optimization.candidates.map((candidate) => [candidate.candidate.id, candidate.candidate.agent.instructions, candidate.score]),
        selected: result.optimization.selected.candidate.agent.instructions,
        climb: result.scoreClimb,
        rounds: result.rounds.map((round) => ({ ...round, generated: round.generated.map((entry) => ({ ...entry })) }))
      };
    };
    const first = await run(7);
    const second = await run(7);
    const other = await run(8);
    expect(second).toEqual(first);
    expect(first.order.length).toBeGreaterThan(1);
    expect(other.order.map((entry) => entry[1])).not.toEqual(first.order.map((entry) => entry[1]));
  });
});
