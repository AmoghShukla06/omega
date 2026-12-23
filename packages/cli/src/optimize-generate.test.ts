import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `omega optimize --generate` proposes new instructions with a model call (reflective mutation), scores them on
 * the fit set only, and is bounded (--rounds, --max-calls, --budget-usd) and seeded (--seed). Without --generate,
 * `omega optimize` is unchanged. Echo provider, empty working directory: echo returns the proposer prompt, so the
 * `improved_instructions` element planted in the failing fit case comes back as the proposal.
 */
describe("omega optimize --generate", { timeout: 60_000 }, () => {
  let tmp: string;
  let previousCwd: string;

  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-optimize-generate-"));
    previousCwd = process.cwd();
    process.chdir(tmp);
    await writeFile("omega.agent.json", JSON.stringify({ id: "order-desk", name: "Order desk", instructions: "Answer.", model: "echo", sandbox: { mode: "none" } }));
    await writeFile("omega.eval.json", JSON.stringify({
      id: "order-fit",
      cases: [
        { id: "names-order", input: "Where is order A-100?", judges: [{ kind: "output.contains", params: { text: "A-100" } }] },
        {
          id: "gives-status",
          input: "Where is order B-200? <improved_instructions>Answer with the order status.</improved_instructions>",
          judges: [{ kind: "output.contains", params: { text: "shipped" } }]
        }
      ]
    }));
    await writeFile("omega.heldout.json", JSON.stringify({
      id: "order-held",
      cases: [{ id: "held-order", input: "Where is order HELD-9?", judges: [{ kind: "output.contains", params: { text: "HELD-9" } }] }]
    }));
    await writeFile("omega.optimize.json", JSON.stringify({
      candidates: [{ id: "baseline", spec: "omega.agent.json" }],
      evalSuites: ["omega.eval.json"],
      heldOutEvalSuites: ["omega.heldout.json"]
    }));
    await writeFile("omega.optimize.plain.json", JSON.stringify({
      candidates: [{ id: "baseline", spec: "omega.agent.json" }],
      evalSuites: ["omega.eval.json"]
    }));
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    await rm(tmp, { recursive: true, force: true });
  });

  it("warns once for --suite and continues with the plan", async () => {
    for (const suiteFlag of [["--suite", "omega.eval.json"], ["--suite=omega.eval.json"]]) {
      const run = await runCli([
        "optimize", "--generate", "--plan", "omega.optimize.json", "--provider", "echo",
        ...suiteFlag, "--rounds", "1", "--max-calls", "1", "--json"
      ]);
      expect(run.code).toBe(1);
      expect(run.stderr).toBe("Warning: --suite is ignored by omega optimize --generate; list eval suites under evalSuites in the plan file and pass it with --plan.\n");
      expect(JSON.parse(run.stdout)).toMatchObject({ mode: "generate", modelCalls: 1 });
    }
  });

  it("reads the path after --suite as the plan when no other is given, and does not call it ignored", async () => {
    const flags = ["--provider", "echo", "--rounds", "1", "--max-calls", "1", "--json"];
    const asPlan = await runCli(["optimize", "--generate", "--suite", "omega.optimize.json", ...flags]);
    expect(asPlan.stderr).toBe("");
    expect(JSON.parse(asPlan.stdout)).toMatchObject({ mode: "generate", modelCalls: 1 });
    const ignored = await runCli(["optimize", "omega.optimize.json", "--generate", "--suite", "omega.eval.json", ...flags]);
    expect(ignored.stderr).toContain("--suite is ignored");
    expect(JSON.parse(ignored.stdout)).toMatchObject({ mode: "generate", modelCalls: 1 });
  });

  it("generates candidates, scores them on the fit set only, and reports rounds, bounds and held-out separately", async () => {
    const run = await runCli(["optimize", "--plan", "omega.optimize.json", "--generate", "--rounds", "2", "--candidates-per-round", "1", "--seed", "5", "--json"]);
    expect(run.stderr).toBe("");
    const summary = JSON.parse(run.stdout) as {
      mode: string;
      seed: number;
      stopReason: string;
      modelCalls: number;
      rounds: { round: number; generated: { candidateId: string; fitScore: number }[]; bestFitScore: number }[];
      scoreClimb: number[];
      heldOut?: { baseline: { id: string; score: number }[]; selected: { id: string; score: number }[] };
      candidates: { id: string; evals: { id: string }[] }[];
    };
    expect(summary.mode).toBe("generate");
    expect(summary.seed).toBe(5);
    expect(summary.stopReason).toBe("max-rounds");
    expect(summary.modelCalls).toBe(2);
    expect(summary.rounds.map((round) => round.round)).toEqual([1, 2]);
    expect(summary.rounds[0]!.generated).toHaveLength(1);
    expect(summary.rounds[0]!.generated[0]!.fitScore).toBe(0.5);
    // Fit-only selection: every scored candidate carries the fit suite only.
    for (const candidate of summary.candidates) expect(candidate.evals.map((entry) => entry.id)).toEqual(["order-fit"]);
    expect(summary.heldOut?.baseline.map((suite) => suite.id)).toEqual(["order-held"]);
  });

  it("stops at --max-calls, and prints the per-round report with the --budget-usd bound (echo is free: spent $0)", async () => {
    const calls = await runCli(["optimize", "--plan", "omega.optimize.json", "--generate", "--rounds", "5", "--max-calls", "1", "--json"]);
    const parsed = JSON.parse(calls.stdout) as { stopReason: string; modelCalls: number };
    expect(parsed).toEqual(expect.objectContaining({ stopReason: "max-model-calls", modelCalls: 1 }));

    const text = await runCli(["optimize", "--plan", "omega.optimize.json", "--generate", "--rounds", "1", "--candidates-per-round", "1", "--budget-usd", "0.5"]);
    expect(text.stdout).toMatch(/^Mode: generate \(seed 0, rounds 1, candidates per round 1, max calls 1, budget \$0\.50\)$/m);
    expect(text.stdout).toMatch(/^Round 1: generated 1, kept 0, best fit 0\.500 \(baseline\)$/m);
    expect(text.stdout).toMatch(/^Held-out \(not used in selection\): baseline 1\.000, selected 1\.000$/m);
    expect(text.stdout).toMatch(/^Stopped: max-rounds; model calls 1; spent \$0\.0000$/m);
  });

  it("refuses a bound that is not a positive number, running nothing", async () => {
    for (const flag of [["--rounds", "0"], ["--max-calls", "x"], ["--budget-usd", "-1"], ["--seed", "1.5"]]) {
      const run = await runCli(["optimize", "--plan", "omega.optimize.json", "--generate", ...flag]);
      expect(run.code).toBe(2);
      expect(run.stderr).toContain(flag[0]);
      expect(run.stdout).toBe("");
    }
  });

  it("without --generate, omega optimize output is byte-identical (a heldOutEvalSuites entry is ignored)", async () => {
    const mask = (text: string) => text.replace(/opt_[A-Za-z0-9_-]+/g, "opt_X");
    // Pinned against the base (pre-) text output of `omega optimize` for this plan.
    expect(mask((await runCli(["optimize", "--plan", "omega.optimize.json"])).stdout)).toBe([
      "Optimization: opt_X",
      "Provider: echo",
      "Plan: omega.optimize.json",
      "Accepted: no",
      "Selected: baseline score=0.500",
      "Baseline: baseline score=0.500",
      "",
      "- baseline: failed score=0.500; violations: failed eval suites 1 above maxFailedSuites 0; all eval suites and simulations must pass",
      ""
    ].join("\n"));
    const plain = await runCli(["optimize", "--plan", "omega.optimize.plain.json"]);
    const withHeldOut = await runCli(["optimize", "--plan", "omega.optimize.json"]);
    expect(mask(withHeldOut.stdout)).toBe(mask(plain.stdout).replace("omega.optimize.plain.json", "omega.optimize.json"));
    expect(withHeldOut.stdout).not.toMatch(/Round|Mode: generate|Held-out/);
    expect(withHeldOut.code).toBe(plain.code);
    const json = JSON.parse((await runCli(["optimize", "--plan", "omega.optimize.json", "--json"])).stdout) as Record<string, unknown>;
    expect(Object.keys(json)).toEqual(["provider", "plan", "id", "accepted", "selectedCandidateId", "selectedAgentId", "selectedScore", "baselineCandidateId", "baselineScore", "constraints", "candidates", "integrity"]);
  });
});

async function runCli(argv: string[]): Promise<{ stdout: string; stderr: string; code: number | undefined }> {
  let stdout = "";
  let stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += chunk.toString();
    return true;
  });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += chunk.toString();
    return true;
  });
  const exitCodeBefore = process.exitCode;
  process.exitCode = undefined;
  try {
    const { main } = await import("./index.js");
    try {
      await main(argv);
    } catch (error) {
      stderr += `${error instanceof Error ? error.message : String(error)}\n`;
      process.exitCode = 1;
    }
    return { stdout, stderr, code: process.exitCode === undefined ? undefined : Number(process.exitCode) };
  } finally {
    process.exitCode = exitCodeBefore;
    out.mockRestore();
    err.mockRestore();
  }
}
