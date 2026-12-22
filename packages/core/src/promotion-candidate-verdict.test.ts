import { describe, expect, it } from "vitest";
import {
  createGroundTruthReceipt,
  createPromotionDecision,
  type PromotionCandidateVerdictInput,
} from "./harness-os-contracts.js";
import { decidePromotion } from "./harness-os-promotion-kernel.js";
import { createPromotionLedger } from "./harness-os/runtime/promotion-ledger.js";
import {
  createReleasePromotionGate,
  extractReleaseCandidateVerdict,
} from "./harness-os/runtime/release-gate.js";
import { AgentOptimizer, type AgentOptimizationResult } from "./optimization.js";
import { promoteOptimizerWinnerToRelease } from "./optimization-promotion.js";
import {
  createAgentReleaseRecord,
  createPromotedAgentReleaseRecord,
  OMEGA_AGENT_RELEASE_POLICIES,
  type AgentReleaseCreateInput,
  type AgentReleasePolicy,
} from "./releases.js";
import { OmegaRuntime } from "./runtime.js";
import {
  ProviderRegistry,
  type AgentSpec,
  type EvalSuite,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "./index.js";

function passingReceipt(subjectId: string) {
  return createGroundTruthReceipt({
    status: "passed",
    generatedAt: "2026-12-22T12:00:00.000Z",
    subject: { kind: "release", id: subjectId },
    verifier: {
      id: "independent-eval-verifier",
      kind: "benchmark",
      trustTier: "medium",
      independent: true,
    },
    checks: [
      {
        id: "eval-check",
        status: "passed",
        assertions: ["candidate cleared bar against baseline"],
        oracleKind: "benchmark",
        trustTier: "medium",
      },
    ],
  });
}

const AT = "2026-12-22T12:00:00.000Z";

function agentFor(id: string): AgentSpec {
  return {
    id: "support-agent",
    name: "Support Agent",
    model: `static-${id}`,
    instructions: "Answer.",
    sandbox: { mode: "none" },
  };
}

function scored(id: string, score: number): AgentOptimizationResult["selected"] {
  return {
    candidate: { id, agent: agentFor(id) },
    score,
    passed: true,
    evalResults: [],
    simulationResults: [],
    violations: [],
  };
}

function optimization(
  baseline: AgentOptimizationResult["baseline"],
  selected: AgentOptimizationResult["selected"],
  constraints: unknown,
): AgentOptimizationResult {
  return {
    id: "opt_1",
    accepted: selected !== baseline,
    selected,
    baseline,
    candidates: [baseline, selected],
    ...(constraints !== undefined ? { constraints } : {}),
  } as AgentOptimizationResult;
}

// No attached contract is required, so a release with only an optimizer result is ready.
const POLICY: AgentReleasePolicy = {
  ...OMEGA_AGENT_RELEASE_POLICIES.development,
  id: "optimizer-only",
  requireContract: false,
};

function releaseFor(optimizationResult: AgentOptimizationResult) {
  return createAgentReleaseRecord(
    {
      agent: agentFor("v1"),
      policy: POLICY,
      environment: "development",
      createdBy: "optimizer-bot",
      optimizationResult,
    },
    { createdAt: AT },
  );
}

describe("PromotionDecision candidateVerdict (score, bar, baseline)", () => {
  it("records candidateVerdict with computed delta and synthesized summary on createPromotionDecision", () => {
    const decision = createPromotionDecision({
      decision: "promote",
      subject: { kind: "release", id: "rel_cand_v1" },
      reason: "Candidate v1 cleared the evaluation bar.",
      groundTruthReceipts: [passingReceipt("rel_cand_v1")],
      candidateVerdict: {
        candidateId: "v1",
        score: 0.92,
        bar: 0.85,
        barLabel: "baseline + minImprovement",
        baseline: { id: "v0", score: 0.77 },
        won: true,
      },
    });

    expect(decision.candidateVerdict).toEqual({
      candidateId: "v1",
      score: 0.92,
      bar: 0.85,
      barLabel: "baseline + minImprovement",
      baseline: { id: "v0", score: 0.77 },
      delta: 0.15,
      won: true,
      summary:
        "Candidate v1 won with score 0.92 against bar 0.85 (baseline + minImprovement) (baseline v0: 0.77, delta +0.15).",
    });
  });

  it("synthesizes a non-winning summary when won is false and respects explicit summary", () => {
    const missed = createPromotionDecision({
      decision: "reject",
      subject: { kind: "release", id: "rel_cand_v2" },
      reason: "Candidate did not beat baseline.",
      candidateVerdict: {
        candidateId: "v2",
        score: 0.72,
        bar: 0.8,
        baseline: { id: "v0", score: 0.75 },
        won: false,
      },
    });
    expect(missed.candidateVerdict).toEqual({
      candidateId: "v2",
      score: 0.72,
      bar: 0.8,
      baseline: { id: "v0", score: 0.75 },
      delta: -0.03,
      won: false,
      summary:
        "Candidate v2 did not clear bar 0.8 with score 0.72 (baseline v0: 0.75, delta -0.03).",
    });

    const custom = createPromotionDecision({
      decision: "promote",
      subject: { kind: "release", id: "rel_cand_v3" },
      reason: "Promoted",
      groundTruthReceipts: [passingReceipt("rel_cand_v3")],
      candidateVerdict: {
        candidateId: "v3",
        score: 0.95,
        bar: 0.9,
        baseline: { id: "v0", score: 0.8 },
        won: true,
        summary: "v3 beat v0 by +0.15 and cleared the 0.9 bar.",
      },
    });
    expect(custom.candidateVerdict?.summary).toBe("v3 beat v0 by +0.15 and cleared the 0.9 bar.");
  });

  it("fails closed on malformed candidateVerdict inputs and ignores prototype-inherited fields", () => {
    const base = {
      decision: "reject" as const,
      subject: { kind: "release", id: "rel_bad" },
      reason: "bad verdict",
    };

    expect(() =>
      createPromotionDecision({
        ...base,
        candidateVerdict: {
          candidateId: "   ",
          score: 0.9,
          bar: 0.8,
          baseline: { id: "v0", score: 0.7 },
          won: true,
        },
      }),
    ).toThrow(/candidateVerdict\.candidateId/);

    expect(() =>
      createPromotionDecision({
        ...base,
        candidateVerdict: {
          candidateId: "v1",
          score: Number.NaN,
          bar: 0.8,
          baseline: { id: "v0", score: 0.7 },
          won: true,
        },
      }),
    ).toThrow(/candidateVerdict\.score/);

    expect(() =>
      createPromotionDecision({
        ...base,
        candidateVerdict: {
          candidateId: "v1",
          score: 0.9,
          bar: Number.POSITIVE_INFINITY,
          baseline: { id: "v0", score: 0.7 },
          won: true,
        },
      }),
    ).toThrow(/candidateVerdict\.bar/);

    expect(() =>
      createPromotionDecision({
        ...base,
        candidateVerdict: {
          candidateId: "v1",
          score: 0.9,
          bar: 0.8,
          baseline: { id: "", score: 0.7 },
          won: true,
        },
      }),
    ).toThrow(/candidateVerdict\.baseline\.id/);

    const proto = Object.prototype as Record<string, unknown>;
    proto.candidateId = "polluted-v1";
    try {
      expect(() =>
        createPromotionDecision({
          ...base,
          candidateVerdict: {
            score: 1,
            bar: 0.5,
            baseline: { id: "v0", score: 0.2 },
            won: true,
          } as unknown as PromotionCandidateVerdictInput,
        }),
      ).toThrow(/candidateVerdict\.candidateId/);
    } finally {
      delete proto.candidateId;
    }
  });

  it("forwards candidateVerdict through decidePromotion", () => {
    const decision = decidePromotion({
      subject: { kind: "release", id: "rel_policy_v1" },
      producer: { id: "optimizer-agent", kind: "agent" },
      receipts: [passingReceipt("rel_policy_v1")],
      candidateVerdict: {
        candidateId: "v1",
        score: 0.91,
        bar: 0.85,
        barLabel: "minScore",
        baseline: { id: "v0", score: 0.8 },
        won: true,
      },
    });

    expect(decision.decision).toBe("promote");
    expect(decision.candidateVerdict).toMatchObject({
      candidateId: "v1",
      score: 0.91,
      bar: 0.85,
      barLabel: "minScore",
      baseline: { id: "v0", score: 0.8 },
      delta: 0.11,
      won: true,
    });
  });

  it("populates candidateVerdict automatically on release promotion gate decisions from AgentOptimizer runs", async () => {
    const baselineAgent: AgentSpec = {
      id: "support-agent",
      name: "Support Agent",
      model: "static-v0",
      instructions: "Baseline prompt.",
      sandbox: { mode: "none" },
    };
    const improvedAgent: AgentSpec = {
      id: "support-agent",
      name: "Support Agent",
      model: "static-v1",
      instructions: "Improved prompt.",
      sandbox: { mode: "none" },
    };
    const suite: EvalSuite = {
      id: "support-suite",
      cases: [
        {
          id: "c1",
          input: "refund?",
          judges: [{ kind: "output.contains", params: { text: "APPROVED" } }],
        },
        {
          id: "c2",
          input: "status?",
          judges: [{ kind: "output.contains", params: { text: "ACTIVE" } }],
        },
      ],
    };

    class ScriptedProvider implements ModelProvider {
      readonly supports = ["text"] as const;
      constructor(
        readonly id: string,
        private readonly responder: (prompt: string) => string,
      ) {}
      async generate(request: ModelRequest): Promise<ModelResponse> {
        const prompt = request.messages.at(-1)?.content ?? "";
        return { content: this.responder(prompt) };
      }
    }

    const optimizer = new AgentOptimizer({
      candidates: [
        { id: "v0", agent: baselineAgent },
        { id: "v1", agent: improvedAgent },
      ],
      evalSuites: [suite],
      simulationScenarios: [
        {
          id: "support-sim",
          turns: [
            {
              id: "t1",
              input: "status?",
              judges: [{ kind: "output.contains", params: { text: "ACTIVE" } }],
            },
          ],
        },
      ],
      constraints: { minScore: 0.75, minImprovement: 0.25, requireAllPassed: true },
      runtimeFactory: (candidate) => {
        const providers = new ProviderRegistry().register(
          new ScriptedProvider(candidate.agent.model, (prompt) =>
            candidate.id === "v1"
              ? prompt.includes("refund")
                ? "APPROVED"
                : "ACTIVE"
              : prompt.includes("refund")
                ? "APPROVED"
                : "WRONG",
          ),
        );
        return new OmegaRuntime({ providers });
      },
    });

    const optResult = await optimizer.run();
    expect(optResult.accepted).toBe(true);
    expect(optResult.baseline.score).toBe(0.25);
    expect(optResult.selected.score).toBe(1);

    const now = () => "2026-12-22T12:30:00.000Z";
    const ledger = createPromotionLedger(now);
    const promotionGate = createReleasePromotionGate({
      ledger,
      nowIso: now,
    });

    const promoted = promoteOptimizerWinnerToRelease(optResult, {
      environment: "staging",
      createdBy: "optimizer-bot",
      promotedBy: "release-operator",
      createdAt: "2026-12-22T12:25:00.000Z",
      promotedAt: "2026-12-22T12:30:00.000Z",
      promotionGate,
    });

    expect(promoted.status).toBe("promoted");
    expect(promoted.promotionDecisionId).toBeDefined();
    expect(ledger.size()).toBe(1);

    const recorded = ledger.list()[0]!.decision;
    expect(recorded.id).toBe(promoted.promotionDecisionId);
    expect(recorded.decision).toBe("promote");
    expect(recorded.candidateVerdict).toEqual({
      candidateId: "v1",
      score: 1,
      bar: 0.75,
      barLabel: "minScore",
      baseline: { id: "v0", score: 0.25 },
      delta: 0.75,
      won: true,
      summary:
        "Candidate v1 won with score 1 against bar 0.75 (minScore) (baseline v0: 0.25, delta +0.75).",
    });
  });

  it("says a kept baseline was kept, not that it missed the bar", () => {
    const baseline = scored("v0", 0.9);
    const release = releaseFor({
      ...optimization(baseline, baseline, { minScore: 0.5, minImprovement: 0 }),
      candidates: [
        baseline,
        { ...scored("v1", 0.99), passed: false, violations: ["a check failed"] },
      ],
    });
    const ledger = createPromotionLedger(() => AT);
    const promoted = createPromotedAgentReleaseRecord(release, {
      promotedBy: "release-operator",
      promotedAt: AT,
      promotionGate: createReleasePromotionGate({ ledger, nowIso: () => AT }),
    });
    expect(promoted.status).toBe("promoted");
    const verdict = ledger.list()[0]!.decision.candidateVerdict;
    expect(verdict).toMatchObject({
      candidateId: "v0",
      score: 0.9,
      bar: 0.9,
      delta: 0,
      won: false,
    });
    expect(verdict?.summary).toBe(
      "Baseline v0 was kept with score 0.9; no other candidate was accepted in its place. The bar was 0.9 (baseline + minImprovement).",
    );
  });

  it("does not blame the bar when a candidate that reached it was not accepted", () => {
    const decision = createPromotionDecision({
      decision: "reject",
      subject: { kind: "release", id: "rel_not_accepted" },
      reason: "Another check decided.",
      candidateVerdict: {
        candidateId: "v1",
        score: 0.9,
        bar: 0.8,
        baseline: { id: "v0", score: 0.7 },
        won: false,
      },
    });
    expect(decision.candidateVerdict?.summary).toBe(
      "Candidate v1 was not accepted, although its score 0.9 reached bar 0.8 (baseline v0: 0.7, delta +0.2).",
    );
  });

  it("writes the numbers in the summary without floating-point noise and keeps the exact bar", () => {
    const release = releaseFor(
      optimization(scored("v0", 0.1), scored("v1", 0.9), { minScore: 0, minImprovement: 0.2 }),
    );
    const verdict = decidePromotion({
      subject: { kind: "release", id: release.id },
      producer: { id: "optimizer-agent", kind: "agent" },
      receipts: [passingReceipt(release.id)],
      candidateVerdict: extractReleaseCandidateVerdict(release)!,
    }).candidateVerdict;
    expect(verdict?.bar).toBe(0.1 + 0.2);
    expect(verdict?.summary).toBe(
      "Candidate v1 won with score 0.9 against bar 0.3 (baseline + minImprovement) (baseline v0: 0.1, delta +0.8).",
    );
  });

  it("keeps the exact numbers when rounding would make a missed bar look reached", () => {
    const decision = createPromotionDecision({
      decision: "reject",
      subject: { kind: "release", id: "rel_near_miss" },
      reason: "Missed the bar.",
      candidateVerdict: {
        candidateId: "v1",
        score: 0.3,
        bar: 0.1 + 0.2,
        baseline: { id: "v0", score: 0.1 },
        won: false,
      },
    });
    expect(decision.candidateVerdict?.summary).toBe(
      "Candidate v1 did not clear bar 0.30000000000000004 with score 0.3 (baseline v0: 0.1, delta +0.2).",
    );
  });

  it.each([
    ["no constraints", undefined],
    ["empty constraints", {}],
    ["only one of the two limits", { minScore: 0.5 }],
    ["a limit that is not finite", { minScore: 0.5, minImprovement: Number.POSITIVE_INFINITY }],
  ])(
    "creates the release without a verdict for an optimizer result with %s",
    (_label, constraints) => {
      const agentResult = optimization(scored("v0", 0.4), scored("v1", 0.9), constraints);
      const release = releaseFor(agentResult);
      const evidence = release.evidence.find((item) => item.kind === "optimization_run");
      expect(evidence).toMatchObject({ status: "accepted", score: 0.9 });
      expect(evidence).not.toHaveProperty("metadata");
      expect(extractReleaseCandidateVerdict(release)).toBeUndefined();

      const workflow = (id: string) => ({ id, workflow: { id, name: id, nodes: [], edges: [] } });
      const workflowRelease = createAgentReleaseRecord({
        agent: agentFor("v1"),
        workflowOptimizationResult: {
          ...agentResult,
          selected: { ...agentResult.selected, candidate: workflow("v1") },
          baseline: { ...agentResult.baseline, candidate: workflow("v0") },
        } as unknown as NonNullable<AgentReleaseCreateInput["workflowOptimizationResult"]>,
      });
      const workflowEvidence = workflowRelease.evidence.find(
        (item) => item.kind === "workflow_optimization_run",
      );
      expect(workflowEvidence?.metadata).toEqual({
        selectedWorkflowId: "v1",
        baselineWorkflowId: "v0",
        accepted: true,
      });
    },
  );

  it("extractReleaseCandidateVerdict returns undefined when a release has no optimization verdict", () => {
    const release = createAgentReleaseRecord({
      agent: { id: "plain-agent", name: "Plain", model: "static:v0", instructions: "Hello" },
    });
    expect(extractReleaseCandidateVerdict(release)).toBeUndefined();
  });
});
