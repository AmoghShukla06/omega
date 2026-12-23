import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  generateOptimizationCandidates,
  parseEvalSuite,
  promoteGeneratedOptimizationCandidate,
  summarizeGeneratedOptimizationResult,
  summarizeOptimizationResult,
  type AgentOptimizationCandidate,
  type AgentOptimizationConstraints,
  type EvalSuite,
  type GeneratedOptimizationResult,
  type InMemoryTraceSink,
  type JsonObject,
  type ModelProvider,
  type OmegaRuntime,
  type SimulationScenario,
  type TraceSink
} from "@omega/core";
import { withMaskedEvidenceIntegrity } from "./environment-variable-name.js"; import { fileReadReason } from "./file-read-reason.js"; import { readJsonInput } from "./run-spec-file.js";

/**
 * `omega optimize --generate`: reflective candidate generation. The plan's first candidate is the current
 * instructions; the proposer (the --provider model) proposes improved instructions from the fit-set failures; each
 * proposal is scored on the plan's `evalSuites` (the fit set) only; the plan's optional `heldOutEvalSuites` are run
 * after selection and reported separately. Bounded by --rounds, --max-calls and --budget-usd; seeded by --seed.
 * Without --generate, `omega optimize` does not load this module and is unchanged.
 */
export interface OptimizeGenerateBounds {
  readonly rounds: number;
  readonly candidatesPerRound: number;
  readonly maxModelCalls?: number;
  readonly maxBudgetUsd?: number;
  readonly seed: number;
}

/** Flags of generate mode that take a value (so a value is never read as the plan path). */
export const OPTIMIZE_GENERATE_VALUE_FLAGS = ["--rounds", "--candidates-per-round", "--max-calls", "--budget-usd", "--seed"] as const;

export function optimizeGenerateBoundsFromArgs(
  args: readonly string[]
): { readonly ok: true; readonly bounds: OptimizeGenerateBounds; readonly valueFlags: readonly string[]; readonly warning?: string } | { readonly ok: false; readonly message: string } {
  try {
    const suiteWarning = args.some((arg) => arg === "--suite" || arg.startsWith("--suite="))
      ? "Warning: --suite is ignored by omega optimize --generate; list eval suites under evalSuites in the plan file and pass it with --plan."
      : undefined;
    const rounds = integerFlag(args, "--rounds", 1) ?? 3;
    const candidatesPerRound = integerFlag(args, "--candidates-per-round", 1) ?? 2;
    const maxModelCalls = integerFlag(args, "--max-calls", 1);
    const seed = integerFlag(args, "--seed", Number.MIN_SAFE_INTEGER) ?? 0;
    const budget = flagValue(args, "--budget-usd");
    let maxBudgetUsd: number | undefined;
    if (budget !== undefined) {
      maxBudgetUsd = Number(budget);
      if (budget.trim() === "" || !Number.isFinite(maxBudgetUsd) || maxBudgetUsd <= 0) {
        throw new Error(`--budget-usd must be a positive number of dollars; got ${budget}.`);
      }
    }
    return {
      ok: true,
      valueFlags: OPTIMIZE_GENERATE_VALUE_FLAGS,
      bounds: { rounds, candidatesPerRound, seed, ...(maxModelCalls !== undefined ? { maxModelCalls } : {}), ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}) },
      ...(suiteWarning === undefined ? {} : { warning: suiteWarning })
    };
  } catch (error) {
    return { ok: false, message: `omega optimize --generate: ${error instanceof Error ? error.message : String(error)} Nothing was run.` };
  }
}

export interface OptimizeGenerateSpecInput {
  readonly args: readonly string[];
  readonly planPath: string;
  readonly plan: {
    readonly candidates: readonly AgentOptimizationCandidate[];
    readonly evalSuites: readonly EvalSuite[];
    readonly simulationScenarios: readonly SimulationScenario[];
    readonly constraints?: AgentOptimizationConstraints;
    readonly metadata?: JsonObject;
  };
  readonly bounds: OptimizeGenerateBounds;
  readonly providerId: string;
  readonly proposer: ModelProvider;
  readonly repeats?: number;
  /** The sink the run records to (teed to the default trace egress by the caller). */
  readonly trace: TraceSink;
  /** The in-memory sink behind `trace`, written to --trace-out. */
  readonly traceEvents: InMemoryTraceSink;
  readonly runtimeFactory: () => OmegaRuntime;
}

export async function optimizeGenerateSpec(input: OptimizeGenerateSpecInput): Promise<number> {
  // Output flags are read before any proposer call, so a missing value fails before anything is spent.
  const traceOut = flagValue(input.args, "--trace-out");
  const selectedOut = flagValue(input.args, "--selected-out");
  const heldOutEvalSuites = await loadHeldOutEvalSuites(input.planPath);
  const baseline = input.plan.candidates[0];
  if (baseline === undefined) throw new Error("Optimization plan requires at least one candidate.");
  const result = await generateOptimizationCandidates({
    baseline,
    fitEvalSuites: input.plan.evalSuites,
    simulationScenarios: input.plan.simulationScenarios,
    ...(heldOutEvalSuites.length ? { heldOutEvalSuites } : {}),
    proposer: input.proposer,
    rounds: input.bounds.rounds,
    candidatesPerRound: input.bounds.candidatesPerRound,
    ...(input.bounds.maxModelCalls !== undefined ? { maxModelCalls: input.bounds.maxModelCalls } : {}),
    ...(input.bounds.maxBudgetUsd !== undefined ? { maxBudgetUsd: input.bounds.maxBudgetUsd } : {}),
    seed: input.bounds.seed,
    ...(input.plan.constraints !== undefined ? { constraints: input.plan.constraints } : {}),
    ...(input.repeats !== undefined ? { repeats: input.repeats } : {}),
    trace: input.trace,
    metadata: { ...(input.plan.metadata ?? {}), planPath: input.planPath, provider: input.providerId },
    runtimeFactory: input.runtimeFactory
  });
  const promotion = promoteGeneratedOptimizationCandidate(result);

  if (traceOut) {
    await mkdir(path.dirname(traceOut), { recursive: true });
    await writeFile(traceOut, `${JSON.stringify(input.traceEvents.events, null, 2)}\n`, "utf8");
  }
  if (selectedOut) {
    await mkdir(path.dirname(selectedOut), { recursive: true });
    await writeFile(selectedOut, `${JSON.stringify(result.optimization.selected.candidate.agent, null, 2)}\n`, "utf8");
  }

  const promotionJson: JsonObject = {
    status: promotion.status,
    ...(promotion.reason !== undefined ? { reason: promotion.reason } : {}),
    ...(promotion.heldOutGate !== undefined ? { heldOutGate: promotion.heldOutGate.decision } : {}),
    ...(promotion.replayGate !== undefined ? { replayGate: promotion.replayGate.decision } : {})
  };
  if (input.args.includes("--json")) {
    process.stdout.write(`${JSON.stringify(withMaskedEvidenceIntegrity({
      provider: input.providerId,
      plan: input.planPath,
      ...(traceOut ? { traceOut } : {}),
      ...(selectedOut ? { selectedOut } : {}),
      ...summarizeOptimizationResult(result.optimization),
      ...summarizeGeneratedOptimizationResult(result),
      promotion: promotionJson
    }), null, 2)}\n`);
  } else {
    process.stdout.write(`${generateReportLines(input, result, promotionJson, { traceOut, selectedOut, extraCandidates: input.plan.candidates.length - 1 }).join("\n")}\n`);
  }
  return result.optimization.selected.passed ? 0 : 1;
}

function generateReportLines(
  input: OptimizeGenerateSpecInput,
  result: GeneratedOptimizationResult,
  promotion: JsonObject,
  extra: { readonly traceOut: string | undefined; readonly selectedOut: string | undefined; readonly extraCandidates: number }
): string[] {
  const { bounds } = result;
  const lines: string[] = [
    `Optimization: ${result.optimization.id}`,
    `Mode: generate (seed ${result.seed}, rounds ${bounds.rounds}, candidates per round ${bounds.candidatesPerRound}, max calls ${bounds.maxModelCalls}, budget ${bounds.maxBudgetUsd !== undefined ? `$${bounds.maxBudgetUsd.toFixed(2)}` : "unbounded"})`,
    `Provider: ${input.providerId}`,
    `Plan: ${input.planPath}`,
    ...(extra.extraCandidates > 0 ? [`Note: generate mode starts from the plan's first candidate; ${extra.extraCandidates} other candidate(s) are not used.`] : []),
    ""
  ];
  for (const round of result.rounds) {
    lines.push(`Round ${round.round}: generated ${round.generated.length}, kept ${round.kept.length}, best fit ${round.bestFitScore.toFixed(3)} (${round.bestCandidateId})`);
    for (const entry of round.generated) {
      lines.push(`  - ${entry.candidateId}: fit ${entry.fitScore.toFixed(3)} ${entry.passed ? "passed" : "failed"}`);
    }
    for (const entry of round.skipped) lines.push(`  - call ${entry.call}: skipped (${entry.reason})`);
    for (const entry of round.kept) {
      lines.push(`  kept ${entry.candidateId} (fit ${entry.fitScore.toFixed(3)}), diff vs current instructions:`);
      for (const line of entry.diff) lines.push(`      ${line}`);
    }
  }
  lines.push(
    `Score climb: ${result.scoreClimb.map((score) => score.toFixed(3)).join(" -> ")}`,
    `Stopped: ${result.stopReason}; model calls ${result.modelCalls}; spent $${result.spentUsd.toFixed(4)}${result.unpricedCalls > 0 ? ` (+${result.unpricedCalls} unpriced call(s))` : ""}${result.proposerError !== undefined ? `; proposer error: ${result.proposerError}` : ""}`,
    `Accepted: ${result.optimization.accepted ? "yes" : "no"}`,
    `Selected: ${result.optimization.selected.candidate.id} fit score=${result.optimization.selected.score.toFixed(3)}`,
    `Baseline: ${result.optimization.baseline.candidate.id} fit score=${result.optimization.baseline.score.toFixed(3)}`
  );
  if (result.heldOut !== undefined) {
    lines.push(`Held-out (not used in selection): baseline ${result.heldOut.baselineScore.toFixed(3)}, selected ${result.heldOut.selectedScore.toFixed(3)}`);
  } else {
    lines.push("Held-out: none (add heldOutEvalSuites to the plan; promotion needs held-out evidence)");
  }
  lines.push(`Promotion gate: ${String(promotion.status)}${typeof promotion.reason === "string" ? ` (${promotion.reason})` : ""}`);
  if (extra.traceOut) lines.push(`Trace events: ${extra.traceOut}`);
  if (extra.selectedOut) lines.push(`Selected spec: ${extra.selectedOut}`);
  return lines;
}

async function loadHeldOutEvalSuites(planPath: string): Promise<EvalSuite[]> {
  const raw = (await readJsonInput(planPath, "omega optimize")) as { readonly heldOutEvalSuites?: unknown };
  const entries = Array.isArray(raw.heldOutEvalSuites) ? raw.heldOutEvalSuites.filter((item): item is string => typeof item === "string" && item.trim() !== "") : [];
  const planDir = path.dirname(path.resolve(planPath));
  return Promise.all(entries.map(async (entry) => {
    const filePath = path.isAbsolute(entry) ? entry : path.resolve(planDir, entry);
    return parseEvalSuite(await readHeldOutEvalSuiteJson(filePath, entry));
  }));
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") return undefined;
    if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
    if (arg === flag) {
      const value = args[index + 1];
      if (value === undefined || (value.startsWith("--") && value !== "--")) throw new Error(`${flag} needs a value.`);
      return value;
    }
  }
  return undefined;
}

function integerFlag(args: readonly string[], flag: string, min: number): number | undefined {
  const value = flagValue(args, flag);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!/^-?\d+$/.test(value.trim()) || !Number.isSafeInteger(parsed) || parsed < min) {
    throw new Error(`${flag} must be ${min >= 1 ? "a positive integer" : "an integer"}; got ${value}.`);
  }
  return parsed;
}

async function readHeldOutEvalSuiteJson(filePath: string, entry: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    throw new Error(`Held-out eval suite ${entry} (listed in heldOutEvalSuites) could not be read: ${fileReadReason(error)}.`);
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/u, "")) as unknown;
  } catch {
    throw new Error(`Held-out eval suite ${entry} is not valid JSON.`);
  }
}
