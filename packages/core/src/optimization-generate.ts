import { createId } from "./id.js";
import {
  AgentOptimizer,
  type AgentOptimizationCandidate,
  type AgentOptimizationCandidateResult,
  type AgentOptimizationConstraints,
  type AgentOptimizationResult
} from "./optimization.js";
import {
  promoteOptimizerWinnerToRelease,
  type OptimizerPromotionResult,
  type PromoteOptimizerWinnerOptions
} from "./optimization-promotion.js";
import { createOmegaAdaptationPromotionGate, type OmegaAdaptationPromotionGate, type OmegaHoldoutResult } from "./adaptation-promotion-gate.js";
import { runOmegaSelfLearningReplayGate, type OmegaReplayFixture, type OmegaSelfLearningReplayGate } from "./self-learning-replay-gate.js";
import { resolveDefaultTraceSink } from "./default-trace-sink.js";
import { traceEvent } from "./tracing.js";
import type { EvalCaseResult, EvalSuite, EvalSuiteResult } from "./evals.js";
import type { SimulationScenario } from "./simulation.js";
import type { OmegaRuntime } from "./runtime.js";
import { priceTokensUsd } from "./spend-budget.js";
import type { AgentSpec, JsonObject, ModelProvider, ModelRequest, ModelResponse, TraceSink } from "./types.js";

/**
 * Generate mode of the agent optimizer (`omega optimize --generate`): instead of only scoring the candidate instructions
 * it is given, it PROPOSES new ones with a model call — reflective mutation in the style of DSPy GEPA. Each round shows
 * the proposer model the current best instructions, the fit-set cases they fail and the judges' feedback, and asks for an
 * improved instruction set. Every proposal is scored on the FIT set only; the held-out set is run once, after selection,
 * for the baseline and the selected candidate, and is reported separately (it never decides which candidate wins).
 *
 * Bounded by rounds, proposer model calls and proposer dollars (it stops cleanly at whichever comes first) and seeded:
 * the seed orders the failures shown to the proposer and sets each call's variation seed, so with a deterministic
 * (stub) proposer the same seed gives the same candidates in the same order and the same result.
 *
 * Promotion is unchanged: {@link promoteGeneratedOptimizationCandidate} runs the existing held-out adaptation gate and
 * the replay (anti-forgetting) gate, then the existing optimizer release gate.
 */
export interface GenerateOptimizationCandidatesOptions {
  /** The current instructions: the candidate every proposal descends from, and the baseline selection compares against. */
  readonly baseline: AgentOptimizationCandidate;
  /** The fit (training) suites. Proposals are scored, and the winner is selected, on these only. At least one. */
  readonly fitEvalSuites: readonly EvalSuite[];
  /** Fit-side simulation scenarios, scored with the fit suites (as in `AgentOptimizer`). Optional. */
  readonly simulationScenarios?: readonly SimulationScenario[];
  /** Held-out suites. Run once after selection, for the baseline and the selected candidate; never used to select. */
  readonly heldOutEvalSuites?: readonly EvalSuite[];
  /** The model that proposes new instructions. Called directly with one system and one user message. */
  readonly proposer: ModelProvider;
  /** The model name sent on proposer calls (`AgentSpec.model` of the proposer agent). Defaults to `proposer.id`. */
  readonly proposerModel?: string;
  /** Output-token cap for each proposer call. Omit for the provider default. */
  readonly proposerMaxOutputTokens?: number;
  /** Rounds of reflective mutation, a positive integer. @default 3 */
  readonly rounds?: number;
  /** Proposals asked for per round, a positive integer. @default 2 */
  readonly candidatesPerRound?: number;
  /** Most proposer model calls in total, a positive integer. @default rounds × candidatesPerRound */
  readonly maxModelCalls?: number;
  /**
   * Most dollars the proposer calls may spend, a positive number. A call is not started when the spend so far plus the
   * dearest call seen so far would pass it, so the spend stays within it whenever calls cost about the same. A call
   * whose cost cannot be told (see `costOf`) stops a budgeted run after that call (`unpriced-call`): an unknown cost is
   * never counted as zero. Unbounded when absent. Eval runs of the candidates are not counted (they are bounded by the
   * rounds and the suites).
   */
  readonly maxBudgetUsd?: number;
  /** Seed for the failure order and the per-call variation seed, a safe integer. @default 0 */
  readonly seed?: number;
  /** Most failures shown to the proposer per call. @default 8 */
  readonly maxFailuresInPrompt?: number;
  /**
   * Dollar cost of one proposer response, or undefined when it is unknown. Defaults to `usage.costUsd`; then the
   * response's token usage at the built-in list price of the proposer model (`proposerModel`, the provider's
   * `requestModel`, or its id); then 0 for a provider whose `billing` is `free`; then `usage.providerReportedCost`.
   */
  readonly costOf?: (response: ModelResponse) => number | undefined;
  readonly constraints?: AgentOptimizationConstraints;
  /** Eval repeats per fit case, as `AgentOptimizerOptions.repeats`. */
  readonly repeats?: number;
  readonly trace?: TraceSink;
  readonly metadata?: JsonObject;
  runtimeFactory(candidate: AgentOptimizationCandidate): OmegaRuntime | Promise<OmegaRuntime>;
}

export type GeneratedOptimizationStopReason = "max-rounds" | "max-model-calls" | "max-budget-usd" | "unpriced-call" | "fit-solved" | "proposer-error";

export interface GeneratedOptimizationCandidateScore {
  readonly candidateId: string;
  readonly parentCandidateId: string;
  readonly fitScore: number;
  readonly passed: boolean;
  readonly instructions: string;
}

export interface GeneratedOptimizationKeptCandidate {
  readonly candidateId: string;
  readonly fitScore: number;
  /** Changed lines of the kept candidate's instructions vs the current (baseline) instructions: `- old`, `+ new`. */
  readonly diff: readonly string[];
}

export interface GeneratedOptimizationRound {
  readonly round: number;
  readonly parentCandidateId: string;
  /** Proposals scored this round, in generation order, with their fit scores. */
  readonly generated: readonly GeneratedOptimizationCandidateScore[];
  /** Proposer calls whose reply was not scored: no improved instructions in it, or instructions already seen. */
  readonly skipped: readonly { readonly call: number; readonly reason: "no-instructions" | "duplicate" }[];
  /** The round's best proposal, when it beat the best fit score so far (at most one). */
  readonly kept: readonly GeneratedOptimizationKeptCandidate[];
  /** Best so far after this round. */
  readonly bestCandidateId: string;
  readonly bestFitScore: number;
  /** Totals so far, after this round. */
  readonly modelCalls: number;
  readonly spentUsd: number;
}

export interface GeneratedOptimizationHeldOut {
  readonly baselineCandidateId: string;
  readonly selectedCandidateId: string;
  readonly baseline: readonly EvalSuiteResult[];
  readonly selected: readonly EvalSuiteResult[];
  readonly baselineScore: number;
  readonly selectedScore: number;
}

export interface GeneratedOptimizationResult {
  /**
   * The fit-set optimization result: the baseline first, then every scored proposal in generation order, selected under
   * the constraints exactly as `AgentOptimizer` selects. This is what the release gate reads.
   */
  readonly optimization: AgentOptimizationResult;
  readonly rounds: readonly GeneratedOptimizationRound[];
  /** The baseline's fit score, then the best fit score so far after each round. */
  readonly scoreClimb: readonly number[];
  readonly stopReason: GeneratedOptimizationStopReason;
  readonly modelCalls: number;
  readonly spentUsd: number;
  /** Proposer calls whose cost could not be told (not counted in `spentUsd`). */
  readonly unpricedCalls: number;
  readonly seed: number;
  readonly bounds: { readonly rounds: number; readonly candidatesPerRound: number; readonly maxModelCalls: number; readonly maxBudgetUsd?: number };
  /** Held-out results of the baseline and the selected candidate. Absent without held-out suites. */
  readonly heldOut?: GeneratedOptimizationHeldOut;
  /** The proposer error that stopped the run, when `stopReason` is `proposer-error`. */
  readonly proposerError?: string;
}

const PROPOSER_SYSTEM_PROMPT =
  "You improve the instructions (system prompt) of an AI agent by reflecting on the cases it fails. " +
  "You get its current instructions, the failing cases of its training set and the judges' feedback. " +
  "Write a complete, improved instruction set that fixes those failures without breaking what already works.";

export async function generateOptimizationCandidates(options: GenerateOptimizationCandidatesOptions): Promise<GeneratedOptimizationResult> {
  const rounds = positiveInteger(options.rounds ?? 3, "rounds");
  const candidatesPerRound = positiveInteger(options.candidatesPerRound ?? 2, "candidatesPerRound");
  const maxModelCalls = positiveInteger(options.maxModelCalls ?? rounds * candidatesPerRound, "maxModelCalls");
  const maxBudgetUsd = options.maxBudgetUsd === undefined ? undefined : positiveNumber(options.maxBudgetUsd, "maxBudgetUsd");
  const seed = options.seed ?? 0;
  if (!Number.isSafeInteger(seed)) throw new RangeError(`seed must be a safe integer; got ${String(seed)}.`);
  const maxFailuresInPrompt = positiveInteger(options.maxFailuresInPrompt ?? 8, "maxFailuresInPrompt");
  if (options.fitEvalSuites.length === 0) throw new Error("generateOptimizationCandidates requires at least one fit eval suite.");

  const trace = options.trace ?? resolveDefaultTraceSink();
  const optimizationId = createId("opt");
  const traceId = createId("trace");
  const random = mulberry32(seed);
  const costOf = options.costOf ?? ((response: ModelResponse) => defaultCostOf(options, response));

  const fitScorer = (candidate: AgentOptimizationCandidate) => scoreCandidate(options, candidate, options.fitEvalSuites, options.simulationScenarios ?? [], trace);
  await trace.record(traceEvent(traceId, optimizationId, "optimization.generate.started", {
    baselineCandidateId: options.baseline.id, seed, rounds, candidatesPerRound, maxModelCalls,
    ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
    fitEvalSuites: options.fitEvalSuites.map((suite) => suite.id),
    heldOutEvalSuites: (options.heldOutEvalSuites ?? []).length
  }));

  const baseline = await fitScorer(options.baseline);
  const results: AgentOptimizationCandidateResult[] = [baseline];
  const seen = new Set<string>([options.baseline.agent.instructions.trim()]);
  const roundReports: GeneratedOptimizationRound[] = [];
  const scoreClimb: number[] = [baseline.score];
  let best = baseline;
  let modelCalls = 0;
  let spentUsd = 0;
  let dearestCallUsd = 0;
  let unpricedCalls = 0;
  let stopReason: GeneratedOptimizationStopReason = "max-rounds";
  let proposerError: string | undefined;

  roundsLoop: for (let round = 1; round <= rounds; round += 1) {
    const parent = best;
    const failures = fitFailures(parent);
    if (failures.length === 0) {
      stopReason = "fit-solved";
      break;
    }
    const generated: GeneratedOptimizationCandidateScore[] = [];
    const roundResults: AgentOptimizationCandidateResult[] = [];
    const skipped: { call: number; reason: "no-instructions" | "duplicate" }[] = [];
    let stopped: GeneratedOptimizationStopReason | undefined;
    for (let index = 1; index <= candidatesPerRound; index += 1) {
      if (modelCalls >= maxModelCalls) {
        stopped = "max-model-calls";
        break;
      }
      if (maxBudgetUsd !== undefined && (spentUsd >= maxBudgetUsd || spentUsd + dearestCallUsd > maxBudgetUsd)) {
        stopped = "max-budget-usd";
        break;
      }
      const shown = seededShuffle(failures, random).slice(0, maxFailuresInPrompt);
      const variation = Math.floor(random() * 1_000_000_000);
      const prompt = reflectivePrompt(parent.candidate.agent.instructions, shown, failures.length, { variation, index, candidatesPerRound, round });
      modelCalls += 1;
      let response: ModelResponse;
      try {
        response = await options.proposer.generate(proposerRequest(options, prompt, variation));
      } catch (error) {
        proposerError = error instanceof Error ? error.message : String(error);
        stopped = "proposer-error";
        break;
      }
      const rawCost = costOf(response);
      const priced = typeof rawCost === "number" && Number.isFinite(rawCost);
      const cost = priced ? Math.max(0, rawCost) : 0;
      if (!priced) unpricedCalls += 1;
      spentUsd += cost;
      dearestCallUsd = Math.max(dearestCallUsd, cost);
      // An unknown cost is never counted as zero against a dollar bound: score this proposal, then stop.
      const stopAfterThisCall: GeneratedOptimizationStopReason | undefined = !priced && maxBudgetUsd !== undefined ? "unpriced-call" : undefined;
      const instructions = improvedInstructions(response);
      if (instructions === undefined || seen.has(instructions)) {
        skipped.push({ call: modelCalls, reason: instructions === undefined ? "no-instructions" : "duplicate" });
        if (stopAfterThisCall !== undefined) {
          stopped = stopAfterThisCall;
          break;
        }
        continue;
      }
      seen.add(instructions);
      const candidate: AgentOptimizationCandidate = {
        id: `generated-r${round}-c${index}`,
        agent: { ...parent.candidate.agent, instructions } satisfies AgentSpec,
        description: `Reflective mutation of ${parent.candidate.id} (round ${round}, proposal ${index}).`,
        metadata: { generated: true, round, proposal: index, parentCandidateId: parent.candidate.id, seed, variation }
      };
      const scored = await fitScorer(candidate);
      results.push(scored);
      roundResults.push(scored);
      generated.push({ candidateId: candidate.id, parentCandidateId: parent.candidate.id, fitScore: scored.score, passed: scored.passed, instructions });
      if (stopAfterThisCall !== undefined) {
        stopped = stopAfterThisCall;
        break;
      }
    }

    if (generated.length === 0 && skipped.length === 0 && stopped !== undefined && stopped !== "proposer-error") {
      stopReason = stopped;
      break roundsLoop; // the bound was reached before this round asked anything: no empty round is reported
    }
    const roundBest = roundResults.reduce<AgentOptimizationCandidateResult | undefined>((top, entry) => (top === undefined || entry.score > top.score ? entry : top), undefined);
    const kept: GeneratedOptimizationKeptCandidate[] = [];
    if (roundBest !== undefined && roundBest.score > best.score) {
      best = roundBest;
      kept.push({ candidateId: roundBest.candidate.id, fitScore: roundBest.score, diff: instructionDiff(options.baseline.agent.instructions, roundBest.candidate.agent.instructions) });
    }
    scoreClimb.push(best.score);
    const report: GeneratedOptimizationRound = {
      round, parentCandidateId: parent.candidate.id, generated, skipped, kept,
      bestCandidateId: best.candidate.id, bestFitScore: best.score, modelCalls, spentUsd
    };
    roundReports.push(report);
    await trace.record(traceEvent(traceId, optimizationId, "optimization.generate.round", {
      round, parentCandidateId: parent.candidate.id, generated: generated.map((entry) => ({ candidateId: entry.candidateId, fitScore: entry.fitScore, passed: entry.passed })),
      kept: kept.map((entry) => entry.candidateId), bestCandidateId: best.candidate.id, bestFitScore: best.score, modelCalls, spentUsd
    }));
    if (stopped !== undefined) {
      stopReason = stopped;
      break;
    }
  }

  // Selection on the FIT results only, exactly as AgentOptimizer selects (baseline first, so a tie keeps the baseline).
  const constraints = optimizationConstraintsOf(options.constraints);
  const viable = results
    .filter((result) => result.passed)
    .filter((result) => result.score >= baseline.score + constraints.minImprovement)
    .sort((left, right) => right.score - left.score);
  const selected = viable[0] ?? baseline;
  const accepted = selected.candidate.id !== baseline.candidate.id;
  const optimization: AgentOptimizationResult = {
    id: optimizationId,
    accepted,
    selected,
    baseline,
    candidates: results,
    constraints,
    metadata: { ...(options.metadata ?? {}), mode: "generate", seed, stopReason, modelCalls, spentUsd, unpricedCalls }
  };

  // Held-out: run only now, after selection, for the baseline and the selected candidate.
  let heldOut: GeneratedOptimizationHeldOut | undefined;
  if ((options.heldOutEvalSuites ?? []).length > 0) {
    const heldOutSuites = options.heldOutEvalSuites ?? [];
    const baselineHeldOut = await scoreCandidate(options, baseline.candidate, heldOutSuites, [], trace);
    const selectedHeldOut = accepted ? await scoreCandidate(options, selected.candidate, heldOutSuites, [], trace) : baselineHeldOut;
    heldOut = {
      baselineCandidateId: baseline.candidate.id,
      selectedCandidateId: selected.candidate.id,
      baseline: baselineHeldOut.evalResults,
      selected: selectedHeldOut.evalResults,
      baselineScore: baselineHeldOut.score,
      selectedScore: selectedHeldOut.score
    };
  }

  await trace.record(traceEvent(traceId, optimizationId, "optimization.generate.finished", {
    accepted, selectedCandidateId: selected.candidate.id, selectedFitScore: selected.score, baselineFitScore: baseline.score,
    stopReason, modelCalls, spentUsd, rounds: roundReports.length,
    ...(heldOut !== undefined ? { heldOutBaselineScore: heldOut.baselineScore, heldOutSelectedScore: heldOut.selectedScore } : {})
  }));

  return {
    optimization,
    rounds: roundReports,
    scoreClimb,
    stopReason,
    modelCalls,
    spentUsd,
    unpricedCalls,
    seed,
    bounds: { rounds, candidatesPerRound, maxModelCalls, ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}) },
    ...(heldOut !== undefined ? { heldOut } : {}),
    ...(proposerError !== undefined ? { proposerError } : {})
  };
}

export interface PromoteGeneratedCandidateOptions extends PromoteOptimizerWinnerOptions {
  /** Thresholds of the held-out adaptation gate. Defaults are the gate's own: no regression, net improvement ≥ 1. */
  readonly heldOutGate?: { readonly maxRegressions?: number; readonly minNetImprovement?: number };
  /** Share of replayed fit competencies (cases the baseline passed) that may regress. @default 0 */
  readonly maxReplayRegressionFraction?: number;
}

export interface GeneratedCandidatePromotionResult extends OptimizerPromotionResult {
  readonly heldOutGate?: OmegaAdaptationPromotionGate;
  readonly replayGate?: OmegaSelfLearningReplayGate;
}

/**
 * Promote a generated candidate through the existing gates, unchanged: the held-out adaptation gate (improves on the
 * held-out cases, none regresses), the replay gate (no fit case the baseline passed now fails), then the optimizer
 * release gate (`promoteOptimizerWinnerToRelease`). Fails closed: no held-out set, or any gate rejecting, blocks.
 */
export function promoteGeneratedOptimizationCandidate(
  result: GeneratedOptimizationResult,
  options: PromoteGeneratedCandidateOptions = {}
): GeneratedCandidatePromotionResult {
  const optimization = result.optimization;
  if (!optimization.accepted) return promoteOptimizerWinnerToRelease(optimization, options);
  const base = {
    accepted: optimization.accepted,
    optimizationId: optimization.id,
    selectedCandidateId: optimization.selected.candidate.id,
    baselineCandidateId: optimization.baseline.candidate.id,
    selectedScore: optimization.selected.score,
    baselineScore: optimization.baseline.score,
    violations: optimization.selected.violations
  } as const;
  if (result.heldOut === undefined) {
    return { ...base, status: "blocked", reason: "A generated candidate is promoted only on held-out evidence; this run had no held-out eval suites." };
  }

  const heldOutGate = createOmegaAdaptationPromotionGate({
    baseline: holdoutResults(result.heldOut.baseline),
    candidate: holdoutResults(result.heldOut.selected),
    ...(options.heldOutGate?.maxRegressions !== undefined ? { maxRegressions: options.heldOutGate.maxRegressions } : {}),
    ...(options.heldOutGate?.minNetImprovement !== undefined ? { minNetImprovement: options.heldOutGate.minNetImprovement } : {}),
    candidateLabel: optimization.selected.candidate.id,
    ...(options.createdAt !== undefined ? { at: options.createdAt } : {})
  });

  const selectedFit = new Map(caseEntries(optimization.selected.evalResults).map(([key, entry]) => [key, entry]));
  const replaySet: OmegaReplayFixture[] = caseEntries(optimization.baseline.evalResults)
    .filter(([, entry]) => entry.passed)
    .map(([key, entry]) => ({ fixtureId: key, capability: entry.suiteId, label: key, kind: "regression-suite", sourceLoopId: optimization.id, evalSuiteId: entry.suiteId, sourceTaskId: entry.caseId }));
  const replayGate = runOmegaSelfLearningReplayGate({
    replaySet,
    evaluate: (fixture) => {
      const entry = selectedFit.get(fixture.fixtureId);
      return entry === undefined ? { passed: false } : { passed: entry.passed, score: entry.score };
    },
    ...(options.maxReplayRegressionFraction !== undefined ? { maxRegressionFraction: options.maxReplayRegressionFraction } : {}),
    candidateLabel: optimization.selected.candidate.id,
    ...(options.createdAt !== undefined ? { at: options.createdAt } : {})
  });

  if (heldOutGate.decision !== "promote" || replayGate.decision !== "promote") {
    const reasons = [
      ...(heldOutGate.decision !== "promote" ? [`held-out gate rejected: ${heldOutGate.reasons.join("; ")}`] : []),
      ...(replayGate.decision !== "promote" ? [`replay gate rejected: ${replayGate.reasons.join("; ")}`] : [])
    ];
    return { ...base, status: "blocked", reason: reasons.join(" "), heldOutGate, replayGate };
  }
  return { ...promoteOptimizerWinnerToRelease(optimization, options), heldOutGate, replayGate };
}

/** A JSON summary of a generate run: the per-round report, bounds, stop reason and the separate held-out scores. */
export function summarizeGeneratedOptimizationResult(result: GeneratedOptimizationResult): JsonObject {
  return {
    mode: "generate",
    seed: result.seed,
    bounds: { ...result.bounds },
    stopReason: result.stopReason,
    modelCalls: result.modelCalls,
    spentUsd: result.spentUsd,
    unpricedCalls: result.unpricedCalls,
    ...(result.proposerError !== undefined ? { proposerError: result.proposerError } : {}),
    scoreClimb: [...result.scoreClimb],
    rounds: result.rounds.map((round) => ({
      round: round.round,
      parentCandidateId: round.parentCandidateId,
      generated: round.generated.map((entry) => ({ candidateId: entry.candidateId, fitScore: entry.fitScore, passed: entry.passed })),
      skipped: round.skipped.map((entry) => ({ ...entry })),
      kept: round.kept.map((entry) => ({ candidateId: entry.candidateId, fitScore: entry.fitScore, diff: [...entry.diff] })),
      bestCandidateId: round.bestCandidateId,
      bestFitScore: round.bestFitScore,
      modelCalls: round.modelCalls,
      spentUsd: round.spentUsd
    })),
    ...(result.heldOut !== undefined
      ? {
          heldOut: {
            usedInSelection: false,
            baselineCandidateId: result.heldOut.baselineCandidateId,
            selectedCandidateId: result.heldOut.selectedCandidateId,
            baselineScore: result.heldOut.baselineScore,
            selectedScore: result.heldOut.selectedScore,
            baseline: result.heldOut.baseline.map(suiteSummary),
            selected: result.heldOut.selected.map(suiteSummary)
          }
        }
      : {})
  };
}

/** Changed lines between two instruction texts (`- removed`, `+ added`), at most `maxLines`, then a count of the rest. */
export function instructionDiff(before: string, after: string, maxLines = 12): string[] {
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const lines: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i += 1;
      j += 1;
    } else if (j >= b.length || (i < a.length && lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) {
      lines.push(`- ${a[i]!}`);
      i += 1;
    } else {
      lines.push(`+ ${b[j]!}`);
      j += 1;
    }
  }
  return lines.length > maxLines ? [...lines.slice(0, maxLines), `… ${lines.length - maxLines} more changed line(s)`] : lines;
}

async function scoreCandidate(
  options: GenerateOptimizationCandidatesOptions,
  candidate: AgentOptimizationCandidate,
  evalSuites: readonly EvalSuite[],
  simulationScenarios: readonly SimulationScenario[],
  trace: TraceSink
): Promise<AgentOptimizationCandidateResult> {
  // One-candidate AgentOptimizer run: the same eval, repeats and constraint logic as the scoring mode.
  const run = await new AgentOptimizer({
    candidates: [candidate],
    evalSuites,
    simulationScenarios,
    ...(options.constraints !== undefined ? { constraints: options.constraints } : {}),
    ...(options.repeats !== undefined ? { repeats: options.repeats } : {}),
    trace,
    runtimeFactory: options.runtimeFactory
  }).run();
  return run.baseline;
}

interface FitFailure {
  readonly suiteId: string;
  readonly caseId: string;
  readonly input: string;
  readonly output: string;
  readonly score: number;
  readonly feedback: readonly string[];
}

function fitFailures(result: AgentOptimizationCandidateResult): FitFailure[] {
  const failures: FitFailure[] = [];
  for (const suite of result.evalResults) {
    for (const caseResult of suite.caseResults) {
      if (caseResult.passed) continue;
      failures.push({
        suiteId: suite.id,
        caseId: caseResult.id,
        input: clip(textOf(caseResult.input)),
        output: clip(textOf((caseResult.output as { readonly content?: unknown } | undefined)?.content ?? "")),
        score: caseResult.score,
        feedback: caseResult.judgeResults.filter((judge) => !judge.passed).map((judge) => `${judge.kind}: ${clip(judge.reason, 300)}`)
      });
    }
  }
  for (const simulation of result.simulationResults) {
    if (simulation.passed) continue;
    failures.push({ suiteId: "simulation", caseId: simulation.id, input: "(simulated conversation)", output: "", score: simulation.score, feedback: [`simulation ${simulation.id} failed`] });
  }
  return failures;
}

function reflectivePrompt(
  instructions: string,
  failures: readonly FitFailure[],
  totalFailures: number,
  call: { readonly variation: number; readonly index: number; readonly candidatesPerRound: number; readonly round: number }
): string {
  const shown = failures.map((failure, position) => [
    `Failure ${position + 1}: suite ${failure.suiteId}, case ${failure.caseId} (score ${failure.score.toFixed(3)})`,
    `Input: ${failure.input}`,
    `Agent output: ${failure.output || "(empty)"}`,
    "Judge feedback:",
    ...(failure.feedback.length ? failure.feedback.map((line) => `- ${line}`) : ["- (no failing judge reported a reason)"])
  ].join("\n"));
  return [
    "Current instructions:",
    '"""',
    instructions,
    '"""',
    "",
    `The agent fails ${totalFailures} case(s) of its training set${failures.length < totalFailures ? `; ${failures.length} are shown` : ""}:`,
    "",
    shown.join("\n\n"),
    "",
    "Write the complete improved instruction set: keep what works, fix what the feedback shows is wrong, and do not mention these specific cases.",
    "Reply with the full improved instructions inside one improved_instructions XML element.",
    `Variation seed: ${call.variation} (proposal ${call.index} of ${call.candidatesPerRound}, round ${call.round})`
  ].join("\n");
}

function proposerRequest(options: GenerateOptimizationCandidatesOptions, prompt: string, variation: number): ModelRequest {
  const agent: AgentSpec = {
    id: "omega-optimize-proposer",
    name: "Omega optimize instruction proposer",
    instructions: PROPOSER_SYSTEM_PROMPT,
    model: options.proposerModel ?? options.proposer.id
  };
  return {
    agent,
    messages: [
      { role: "system", content: PROPOSER_SYSTEM_PROMPT },
      { role: "user", content: prompt }
    ],
    tools: [],
    modalities: ["text"],
    seed: variation,
    ...(options.proposerMaxOutputTokens !== undefined ? { maxOutputTokens: options.proposerMaxOutputTokens } : {})
  };
}

/** The last `improved_instructions` element of the reply, trimmed; undefined when there is none or it is empty. */
function improvedInstructions(response: ModelResponse): string | undefined {
  const text = textOf(response.content);
  const matches = [...text.slice(0, text.lastIndexOf("</improved_instructions>") + 24).matchAll(/<improved_instructions>([\s\S]*?)<\/improved_instructions>/g)];
  const body = matches[matches.length - 1]?.[1]?.trim();
  return body === undefined || body.length === 0 ? undefined : body;
}

function holdoutResults(suites: readonly EvalSuiteResult[]): Record<string, OmegaHoldoutResult> {
  return Object.fromEntries(caseEntries(suites).map(([key, entry]) => [key, { passed: entry.passed, score: entry.score }]));
}

function caseEntries(suites: readonly EvalSuiteResult[]): [string, { suiteId: string; caseId: string; passed: boolean; score: number }][] {
  return suites.flatMap((suite) => suite.caseResults.map((caseResult: EvalCaseResult) => [
    `${suite.id}/${caseResult.id}`,
    { suiteId: suite.id, caseId: caseResult.id, passed: caseResult.passed, score: caseResult.score }
  ] as [string, { suiteId: string; caseId: string; passed: boolean; score: number }]));
}

function suiteSummary(suite: EvalSuiteResult): JsonObject {
  return { id: suite.id, passed: suite.passed, score: suite.score, passedCases: suite.passedCases, failedCases: suite.failedCases };
}

function optimizationConstraintsOf(constraints: AgentOptimizationConstraints = {}): Required<AgentOptimizationConstraints> {
  // The defaults of AgentOptimizer's normalizeConstraints.
  return {
    minScore: constraints.minScore ?? 0,
    minImprovement: constraints.minImprovement ?? 0,
    requireAllPassed: constraints.requireAllPassed ?? true,
    maxFailedSuites: constraints.maxFailedSuites ?? 0,
    maxFailedScenarios: constraints.maxFailedScenarios ?? 0
  };
}

function defaultCostOf(options: GenerateOptimizationCandidatesOptions, response: ModelResponse): number | undefined {
  const usage = response.usage;
  if (usage?.costUsd !== undefined) return usage.costUsd;
  if (usage?.inputTokens !== undefined || usage?.outputTokens !== undefined) {
    const output = (usage.outputTokens ?? 0) + (usage.reasoningTokens ?? 0); // reasoning is billed as output
    for (const model of [options.proposerModel, options.proposer.requestModel, options.proposer.id]) {
      if (model === undefined) continue;
      const usd = priceTokensUsd(usage.inputTokens ?? 0, output, model);
      if (usd !== undefined) return usd;
    }
  }
  if (options.proposer.billing === "free") return 0;
  return usage?.providerReportedCost;
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "")).join("");
  }
  return value === undefined || value === null ? "" : JSON.stringify(value);
}

function clip(text: string, max = 600): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer; got ${String(value)}.`);
  return value;
}

function positiveNumber(value: number, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new RangeError(`${name} must be a positive number; got ${String(value)}.`);
  return value;
}

/** Seeded PRNG (mulberry32): the same seed gives the same sequence. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededShuffle<T>(items: readonly T[], random: () => number): T[] {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [copy[index], copy[swap]] = [copy[swap]!, copy[index]!];
  }
  return copy;
}
