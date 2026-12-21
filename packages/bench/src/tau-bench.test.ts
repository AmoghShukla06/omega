import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  OMEGA_TAU_BENCH_REFERENCE_EVIDENCE_PROTOCOL,
  OMEGA_TAU_BENCH_REFERENCE_MANIFEST_PROTOCOL,
  createTauBenchReferenceGateResult,
  TAU_BENCH_BUILTIN_AGENT_LABEL,
  TAU_BENCH_OMEGA_AGENT_LABEL,
  TAU_BENCH_OMEGA_RUNNER,
  createTauBenchReferenceRunManifest,
  importTauBenchReferenceRunEvidence
} from "./index.js";

describe("tau-bench agent route", () => {
  const fixed = {
    domains: ["retail", "airline", "telecom"] as const,
    agentLlm: "futureagi/omega-frontier",
    userLlm: "openai/gpt-5.2",
    numTrials: 4,
    saveToPrefix: "omega-tau",
    datasetVersion: "1746a25"
  };

  it("keeps the default llm_agent manifest id and labels it as tau2's baseline, not Omega", () => {
    const manifest = createTauBenchReferenceRunManifest(fixed);
    // The id main produced for this input before the agent route existed: existing manifests keep their ids.
    expect(manifest.id).toBe("tau_ref_manifest_42f83568c3557d0b");
    expect(manifest).toMatchObject({
      agent: "llm_agent",
      agentRoute: "tau2-builtin",
      agentLabel: TAU_BENCH_BUILTIN_AGENT_LABEL,
      omegaAgentFlag: "--agent omega"
    });
    expect(TAU_BENCH_BUILTIN_AGENT_LABEL).toBe("tau2 built-in baseline agent (not Omega)");
    expect(manifest.commands[0]?.command.slice(0, 2)).toEqual(["tau2", "run"]);
  });

  it("plans the Omega route through the tau2 bridge runner and labels it as Omega", () => {
    const manifest = createTauBenchReferenceRunManifest({
      agent: "omega",
      agentLlm: "openai/gpt-5.5",
      userLlm: "openai/gpt-4.1",
      numTrials: 2,
      taskIds: ["t-1"],
      saveToPrefix: "omega-tau"
    });
    expect(manifest).toMatchObject({
      agent: "omega",
      agentRoute: "omega",
      agentLabel: TAU_BENCH_OMEGA_AGENT_LABEL,
      domains: ["telecom"],
      executable: "node",
      integrity: { leaderboardComparableCandidate: false, commandIsDryPlan: true }
    });
    expect(manifest.omegaAgentFlag).toBeUndefined();
    expect(manifest.commands).toEqual([{
      domain: "telecom",
      command: [
        "node", TAU_BENCH_OMEGA_RUNNER,
        "--tau2-checkout", "research/repos/tau2-bench",
        "--agent-llm", "openai/gpt-5.5",
        "--user-llm", "openai/gpt-4.1",
        "--num-trials", "2",
        "--task-split-name", "base",
        "--task-ids", "t-1",
        "--label", "omega-tau_telecom"
      ]
    }]);
    expect(manifest.commands[0]?.command).not.toContain("llm_agent");
    expect(manifest.id).not.toBe(createTauBenchReferenceRunManifest({ ...fixed, domains: ["telecom"] }).id);
  });

  it("refuses Omega-route domains and options the bridge does not run", () => {
    expect(() => createTauBenchReferenceRunManifest({ agent: "omega", agentLlm: "m", userLlm: "u", domains: ["retail"] }))
      .toThrow(/covers the telecom domain only/);
    expect(() => createTauBenchReferenceRunManifest({ agent: "omega", agentLlm: "m", userLlm: "u", seed: 1 }))
      .toThrow(/does not take seed/);
    expect(() => createTauBenchReferenceRunManifest({ agentLlm: "m", userLlm: "u", tau2Checkout: "x" }))
      .toThrow(/only to the Omega route/);
  });
});

describe("tau-bench reference harness", () => {
  it("creates dry tau2 run manifests for repeated core-domain runs", () => {
    const manifest = createTauBenchReferenceRunManifest({
      domains: ["retail", "airline", "telecom"],
      agentLlm: "futureagi/omega-frontier",
      userLlm: "openai/gpt-5.2",
      numTrials: 4,
      maxConcurrency: 6,
      seed: 300,
      saveToPrefix: "omega-tau",
      datasetVersion: "1746a25"
    });

    expect(manifest).toMatchObject({
      protocol: OMEGA_TAU_BENCH_REFERENCE_MANIFEST_PROTOCOL,
      agentLlm: "futureagi/omega-frontier",
      userLlm: "openai/gpt-5.2",
      numTrials: 4,
      passK: [1, 2, 3, 4],
      integrity: {
        commandIsDryPlan: true,
        allCoreDomainsIncluded: true,
        leaderboardComparableCandidate: true,
        benchmarkPrivate: true
      }
    });
    expect(manifest.commands).toHaveLength(3);
    expect(manifest.commands.find((command) => command.domain === "airline")?.command).toEqual([
      "tau2",
      "run",
      "--domain",
      "airline",
      "--agent",
      "llm_agent",
      "--agent-llm",
      "futureagi/omega-frontier",
      "--user",
      "user_simulator",
      "--user-llm",
      "openai/gpt-5.2",
      "--num-trials",
      "4",
      "--task-split-name",
      "base",
      "--max-concurrency",
      "6",
      "--seed",
      "300",
      "--save-to",
      "omega-tau_airline"
    ]);
  });

  it("imports tau results without copying raw transcripts and gates pass^k", async () => {
    const runDir = await createTauResultsFixture("retail", [
      { taskId: "task-a", rewards: [1, 1, 1, 1] },
      { taskId: "task-b", rewards: [1, 0, 1, 0] }
    ]);

    const evidence = await importTauBenchReferenceRunEvidence({ paths: [runDir] });
    expect(evidence).toMatchObject({
      protocol: OMEGA_TAU_BENCH_REFERENCE_EVIDENCE_PROTOCOL,
      summary: {
        sourceKind: "tau-results",
        domains: ["retail"],
        taskCount: 2,
        totalSimulations: 8,
        evaluatedSimulations: 8,
        resolvedTrials: 6,
        unresolvedTrials: 2,
        successRate: 0.75,
        averageReward: 0.75,
        benchmarkPrivate: true
      },
      integrity: {
        taskContentRedacted: true,
        privateInputsRedacted: true,
        transcriptsRedacted: true,
        rawMessagesImported: false,
        rawTicksImported: false,
        resultArtifactsHashed: true
      }
    });
    expect(evidence.summary.passAtK["1"]).toBeCloseTo(0.75);
    expect(evidence.summary.passAtK["4"]).toBeCloseTo(0.5);
    expect(JSON.stringify(evidence)).not.toContain("PRIVATE CUSTOMER TRANSCRIPT");

    const gate = createTauBenchReferenceGateResult(evidence, {
      minPassAtK: { "1": 0.7, "4": 0.5 },
      minTrials: 8,
      requiredDomains: ["retail"],
      maxInfrastructureErrors: 0
    });
    expect(gate.passed).toBe(true);
    expect(gate.evalResult.metadata).toMatchObject({
      source: "tau-bench-reference",
      benchmark: "tau-bench",
      benchmarkId: "tau-bench",
      datasetName: "tau-bench",
      domains: ["retail"],
      passAtK: {
        "1": expect.any(Number),
        "4": expect.any(Number)
      }
    });
  });

  it("fails gates on missing core domains and infrastructure errors", async () => {
    const runDir = await createTauResultsFixture("airline", [
      { taskId: "task-a", rewards: [1, 1, 1, 1] },
      { taskId: "task-b", rewards: [1, 1, 1, 1], infraTrials: [3] }
    ]);
    const evidence = await importTauBenchReferenceRunEvidence({ paths: [runDir] });
    const gate = createTauBenchReferenceGateResult(evidence, {
      requireCoreDomains: true,
      maxInfrastructureErrors: 0,
      requireDatasetPinned: true
    });

    expect(gate.passed).toBe(false);
    expect(gate.reasons).toEqual(expect.arrayContaining([
      expect.stringContaining("infrastructure errors"),
      expect.stringContaining("core domains")
    ]));
  });

  it("imports leaderboard submission metrics as normalized pass^k evidence", async () => {
    const submissionPath = await createTauSubmissionFixture();
    const evidence = await importTauBenchReferenceRunEvidence({
      paths: [submissionPath],
      datasetVersion: "v1.0.0"
    });

    expect(evidence.summary).toMatchObject({
      sourceKind: "leaderboard-submission",
      domains: ["airline", "retail", "telecom"],
      allCoreDomainsPresent: true,
      datasetVersion: "v1.0.0",
      totalSimulations: 0,
      passAtK: {
        "1": expect.any(Number),
        "4": expect.any(Number)
      }
    });
    expect(evidence.summary.passAtK["1"]).toBeCloseTo((0.75 + 0.65 + 0.55) / 3);
    expect(evidence.summary.passAtK["4"]).toBeCloseTo((0.51 + 0.43 + 0.31) / 3);
    const gate = createTauBenchReferenceGateResult(evidence, {
      minPassAtK: { "4": 0.4 },
      requireCoreDomains: true,
      requireDatasetPinned: true,
      maxIntegrityViolations: 0
    });
    expect(gate.passed).toBe(true);
  });

  it("requires at least one import path", async () => {
    await expect(importTauBenchReferenceRunEvidence({ paths: [] })).rejects.toThrow("at least one");
  });
});

async function createTauResultsFixture(
  domain: string,
  tasks: Array<{ readonly taskId: string; readonly rewards: readonly number[]; readonly infraTrials?: readonly number[] }>
): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "omega-tau-results-"));
  await mkdir(root, { recursive: true });
  const simulations = tasks.flatMap((task) => task.rewards.map((reward, index) => {
    const trial = index + 1;
    const infrastructureError = task.infraTrials?.includes(trial) === true;
    return {
      id: `${task.taskId}-${trial}`,
      task_id: task.taskId,
      trial,
      reward_info: infrastructureError ? undefined : { reward },
      termination_reason: infrastructureError ? "infrastructure_error" : reward === 1 ? "agent_stop" : "max_steps",
      agent_cost: 0.1,
      user_cost: 0.05,
      duration: 12 + trial,
      messages: [
        {
          role: "user",
          content: "PRIVATE CUSTOMER TRANSCRIPT"
        }
      ]
    };
  }));
  await writeFile(path.join(root, "results.json"), JSON.stringify({
    info: {
      git_commit: "1746a25",
      num_trials: 4,
      max_steps: 200,
      max_errors: 10,
      seed: 300,
      agent_info: {
        implementation: "llm_agent",
        llm: "futureagi/omega-frontier",
        llm_args: {}
      },
      user_info: {
        implementation: "user_simulator",
        llm: "openai/gpt-5.2",
        llm_args: {}
      },
      environment_info: {
        domain_name: domain
      }
    },
    tasks: tasks.map((task) => ({ id: task.taskId, instruction: "PRIVATE TASK CONTENT" })),
    simulations
  }), "utf8");
  return root;
}

async function createTauSubmissionFixture(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "omega-tau-submission-"));
  const submissionPath = path.join(root, "submission.json");
  await writeFile(submissionPath, JSON.stringify({
    model_name: "Omega Frontier",
    model_organization: "Future AGI",
    submitting_organization: "Future AGI",
    submission_date: "2026-06-04",
    results: {
      retail: { pass_1: 75, pass_2: 65, pass_3: 58, pass_4: 51 },
      airline: { pass_1: 65, pass_2: 56, pass_3: 49, pass_4: 43 },
      telecom: { pass_1: 55, pass_2: 45, pass_3: 37, pass_4: 31 }
    },
    methodology: {
      tau2_bench_version: "v1.0.0",
      user_simulator: "openai/gpt-5.2",
      verification: {
        modified_prompts: false,
        omitted_questions: false
      }
    }
  }), "utf8");
  return submissionPath;
}
