// Comparing two experiments (Compare, the change-and-experiment loop): one concern. Each experiment becomes a core
// workflow eval run record (createWorkflowEvalRunRecord: one case per row, its evaluators as the judges, each row's
// stored run as the case's output and the experiment's judge scores as its results), and core's compareWorkflowEvalRuns
// compares them: its direction, changes and summary are returned as they are. Only the rows both experiments ran are
// compared, so a row added to the dataset between them is never a "better" by itself; every row is still listed, paired
// by row id. The verdict reads only the checks (experiment-compare.ts in the protocol).

import {
  canonicalJson, compareWorkflowEvalRuns, createWorkflowEvalRunRecord,
  type AgentWorkflow, type AgentWorkflowRunOutput, type JsonValue, type WorkflowEvalCaseResult, type WorkflowEvalJudgeSpec,
  type WorkflowEvalRunRecord
} from "@omega/core";
import {
  assessStudioCompareNoise, StudioProtocolError, STUDIO_EXPERIMENTS_PROTOCOL, studioCompareRowDirection, studioCompareVerdict,
  summarizeStudioCompareMetrics,
  type StudioCompareChange, type StudioCompareRow, type StudioCompareRowSide, type StudioCompareVerdict, type StudioExperiment, type StudioExperimentComparison, type StudioExperimentResult
} from "@omega/studio-protocol";
import type { StudioDatasetScope } from "../datasets/scope.js";
import type { StudioServerState } from "../routes/route.js";
import { readStudioRunTotals } from "../summary/routes.js";
import { experimentSuite } from "./evaluators.js";
import { studioExperiments } from "./store.js";

/**
 * Compares `candidateId` with `baselineId`: 404 for an unknown one; 422 across entries or datasets, or for experiments scored by
 * different checks (their verdict would be the checks', not the setting's); 409 while one runs.
 */
export async function compareStudioExperiments(state: StudioServerState, candidateId: string, baselineId: string, scope?: StudioDatasetScope): Promise<StudioExperimentComparison> {
  const experiments = studioExperiments(state.devStore);
  const candidate = onePerRow(experiments.get(candidateId, scope));
  const baseline = onePerRow(experiments.get(baselineId, scope));
  if (candidate.entryId !== baseline.entryId || candidate.dataset !== baseline.dataset) {
    throw new StudioProtocolError("invalid_experiment", "Compare experiments of one entry on one dataset.", 422, {
      baseline: { entryId: baseline.entryId, dataset: baseline.dataset }, candidate: { entryId: candidate.entryId, dataset: candidate.dataset }
    });
  }
  if (canonicalJson(baseline.evaluators as unknown as JsonValue) !== canonicalJson(candidate.evaluators as unknown as JsonValue)) {
    throw new StudioProtocolError("invalid_experiment", "Compare experiments scored by the same checks: these two were scored differently.", 422, {
      baselineId: baseline.id, candidateId: candidate.id
    });
  }
  for (const experiment of [baseline, candidate]) {
    if (experiment.status === "running") {
      throw new StudioProtocolError("experiment_running", `Experiment ${experiment.name} has not ended; compare it once it has.`, 409,
        { experimentId: experiment.id });
    }
  }
  const shared = new Set(baseline.results.map((result) => result.rowId).filter((rowId) => candidate.results.some((item) => item.rowId === rowId)));
  if (shared.size === 0) {
    const [baselineDetails, candidateDetails] = await Promise.all([
      loadRowRunDetails(state, baseline),
      loadRowRunDetails(state, candidate)
    ]);
    const rows = pairedRows(baseline, candidate, baselineDetails, candidateDetails);
    const metrics = summarizeStudioCompareMetrics(rows);
    const noise = assessStudioCompareNoise(rows);
    return {
      protocol: STUDIO_EXPERIMENTS_PROTOCOL, baselineId: baseline.id, candidateId: candidate.id, entryId: candidate.entryId, dataset: candidate.dataset,
      baselinePreset: baseline.preset, candidatePreset: candidate.preset, status: "changed", verdict: "changed",
      summary: "No shared rows between baseline and candidate experiments; showing unmatched rows.",
      improvements: 0, regressions: 0, criticalRegressions: 0, changes: [], rows, metrics, withinNoise: noise.withinNoise, noise,
      generatedAt: new Date().toISOString()
    };
  }
  const fallback = state.entries.get(candidate.entryId)?.body?.workflow;
  const [from, to, baselineDetails, candidateDetails] = await Promise.all([
    evalRunRecord(state, baseline, shared, fallback),
    evalRunRecord(state, candidate, shared, fallback),
    loadRowRunDetails(state, baseline),
    loadRowRunDetails(state, candidate)
  ]);
  const comparison = compareWorkflowEvalRuns(from, to);
  const changes = comparison.changes.map((change) => ({
    id: change.id, metric: change.metric, label: change.label, from: change.from ?? null, to: change.to ?? null,
    delta: change.delta ?? null, direction: change.direction, severity: change.severity, summary: change.summary
  }));
  const rows = pairedRows(baseline, candidate, baselineDetails, candidateDetails);
  const metrics = summarizeStudioCompareMetrics(rows);
  const noise = assessStudioCompareNoise(rows);
  return {
    protocol: STUDIO_EXPERIMENTS_PROTOCOL, baselineId: baseline.id, candidateId: candidate.id, entryId: candidate.entryId, dataset: candidate.dataset,
    baselinePreset: baseline.preset, candidatePreset: candidate.preset, status: comparison.status, verdict: verdictWithRows(changes, rows),
    summary: comparison.summary, improvements: comparison.improvements, regressions: comparison.regressions,
    criticalRegressions: comparison.criticalRegressions, changes, rows, metrics, withinNoise: noise.withinNoise, noise, generatedAt: comparison.generatedAt
  };
}

/**
 * An experiment that ran each row more than once, read as one result per row: the first scored repetition's run and output,
 * aggregated judge scores across all scored repetitions, the mean of the repetitions that were scored as its score, and passed
 * only when every repetition ran and passed. An experiment that ran each row once is returned as it is.
 */
function onePerRow(experiment: StudioExperiment): StudioExperiment {
  if (new Set(experiment.results.map((result) => result.rowId)).size === experiment.results.length) return experiment;
  const groups = new Map<string, StudioExperimentResult[]>();
  for (const result of experiment.results) groups.set(result.rowId, [...(groups.get(result.rowId) ?? []), result]);
  const results = [...groups.values()].map((items, index): StudioExperimentResult => {
    const first = items[0]!;
    const scored = items.filter((item) => item.status === "scored" && item.score !== null);
    if (scored.length === 0) return { ...first, index };
    const passed = items.every((item) => item.status === "scored" && item.passed === true);
    const representative = scored[0]!;
    const judges = aggregateJudges(scored);
    return {
      ...representative,
      index,
      status: "scored",
      score: scored.reduce((sum, item) => sum + (item.score ?? 0), 0) / scored.length,
      passed,
      judges,
      error: null
    };
  });
  return { ...experiment, results };
}

function aggregateJudges(scored: readonly StudioExperimentResult[]): StudioExperimentResult["judges"] {
  if (scored.length === 1) return scored[0]!.judges;
  const order: string[] = [];
  const byId = new Map<string, Array<StudioExperimentResult["judges"][number]>>();
  for (const item of scored) {
    for (const judge of item.judges) {
      let list = byId.get(judge.id);
      if (list === undefined) {
        list = [];
        byId.set(judge.id, list);
        order.push(judge.id);
      }
      list.push(judge);
    }
  }
  return order.map((id) => {
    const entries = byId.get(id)!;
    const head = entries[0]!;
    if (entries.length === 1) return head;
    const score = entries.reduce((sum, entry) => sum + entry.score, 0) / entries.length;
    const passed = entries.every((entry) => entry.passed);
    const passedCount = entries.filter((entry) => entry.passed).length;
    const allSameReason = entries.every((entry) => entry.reason === head.reason);
    const reason = allSameReason ? head.reason : `${passedCount}/${entries.length} repetitions passed (${head.reason})`;
    return { ...head, score, passed, reason };
  });
}

interface RowRunDetails {
  readonly input?: JsonValue;
  readonly costUsd: number | null;
  readonly totalTokens: number | null;
  readonly durationMs: number | null;
}

/** Loads per-row run inputs and resource metrics (cost, tokens, duration) for an experiment's results. */
async function loadRowRunDetails(state: StudioServerState, experiment: StudioExperiment): Promise<Map<string, RowRunDetails>> {
  const entries = await Promise.all(experiment.results.map(async (result): Promise<readonly [string, RowRunDetails]> => {
    if (result.runId === null) {
      return [result.rowId, { costUsd: null, totalTokens: null, durationMs: null }];
    }
    const stored = await state.devStore.runs.get(result.runId);
    let costUsd: number | null = null;
    let totalTokens: number | null = null;
    let durationMs: number | null = null;
    try {
      const read = await readStudioRunTotals(state, result.runId);
      costUsd = read.totals.cost.usd;
      totalTokens = read.totals.tokens.reportedCalls > 0 ? read.totals.tokens.total : null;
      if (read.totals.startedAt !== null || read.totals.wallMs > 0) durationMs = read.totals.wallMs;
    } catch {
      /* run totals unavailable; fall back to stored workflow run timestamps */
    }
    if (durationMs === null && stored?.run !== undefined) {
      const started = Date.parse(stored.run.startedAt);
      const ended = Date.parse(stored.run.endedAt);
      if (Number.isFinite(started) && Number.isFinite(ended) && ended >= started) {
        durationMs = ended - started;
      }
    }
    return [result.rowId, {
      ...(stored?.input !== undefined && Object.hasOwn(stored.input, "input") ? { input: stored.input.input as JsonValue } : {}),
      costUsd,
      totalTokens,
      durationMs
    }];
  }));
  return new Map(entries);
}

/**
 * Every row of either experiment, in the baseline's order then the candidate's own, with each side's run, score,
 * kept output, per-run cost/tokens/duration, row input, score delta, and the row's reference output.
 */
function pairedRows(
  baseline: StudioExperiment, candidate: StudioExperiment,
  baselineDetails: ReadonlyMap<string, RowRunDetails>, candidateDetails: ReadonlyMap<string, RowRunDetails>
): StudioCompareRow[] {
  const ids = [...new Set([...baseline.results, ...candidate.results].map((result) => result.rowId))];
  return ids.map((rowId) => {
    const was = baseline.results.find((result) => result.rowId === rowId);
    const ran = candidate.results.find((result) => result.rowId === rowId);
    const beforeDetails = baselineDetails.get(rowId);
    const afterDetails = candidateDetails.get(rowId);
    const before = side(was, beforeDetails);
    const after = side(ran, afterDetails);
    // The reference as the candidate ran it, else as the baseline did (a row edited between them reads the newer).
    const kept = [ran, was].find((result) => result !== undefined && Object.hasOwn(result, "reference"));
    const input = afterDetails !== undefined && Object.hasOwn(afterDetails, "input")
      ? afterDetails.input
      : beforeDetails !== undefined && Object.hasOwn(beforeDetails, "input")
        ? beforeDetails.input
        : undefined;
    const scoreDelta = before !== null && after !== null && typeof before.score === "number" && typeof after.score === "number"
      ? Math.round((after.score - before.score) * 1e6) / 1e6
      : null;
    return {
      rowId, baseline: before, candidate: after, direction: studioCompareRowDirection(before, after),
      ...(kept === undefined ? {} : { reference: kept.reference as JsonValue }),
      ...(input === undefined ? {} : { input }),
      scoreDelta
    };
  });
}

function side(result: StudioExperimentResult | undefined, details: RowRunDetails | undefined): StudioCompareRowSide | null {
  if (result === undefined) return null;
  return {
    runId: result.runId, passed: result.passed, score: result.score,
    ...(Object.hasOwn(result, "output") ? { output: result.output as JsonValue } : {}),
    costUsd: details?.costUsd ?? null,
    totalTokens: details?.totalTokens ?? null,
    durationMs: details?.durationMs ?? null
  };
}

/** The experiment over `rows` as a core workflow eval run record. */
async function evalRunRecord(
  state: StudioServerState, experiment: StudioExperiment, rows: ReadonlySet<string>, fallback: AgentWorkflow | undefined
): Promise<WorkflowEvalRunRecord> {
  const results = experiment.results.filter((result) => rows.has(result.rowId));
  const stored = await Promise.all(results.map((result) => result.runId === null ? undefined : state.devStore.runs.get(result.runId)));
  const syntheticLocalWorkflow: AgentWorkflow | undefined = experiment.preset?.id === "local-cli"
    ? {
      id: experiment.entryId,
      name: experiment.name,
      entryNodeIds: ["input"],
      outputNodeId: "output",
      nodes: [{ id: "input", kind: "input" }, { id: "output", kind: "output" }],
      edges: [{ id: "input-output", source: "input", target: "output" }]
    }
    : undefined;
  const workflow = stored.find((record) => record !== undefined)?.workflow ?? fallback ?? syntheticLocalWorkflow;
  if (workflow === undefined) {
    throw new StudioProtocolError("invalid_experiment", `Experiment ${experiment.name} has no run left to compare.`, 422, { experimentId: experiment.id });
  }
  const inputs: JsonValue[] = results.map((_result, index) => (stored[index]?.input.input ?? null) as JsonValue);
  const suite = experimentSuite(`experiments-${experiment.dataset}`, results.map((result, index) => ({
    id: result.rowId, input: inputs[index] ?? null, output: null, source: null, createdAt: null
  })), experiment.evaluators);
  const judgeSpecs = (suite.judges ?? []) as readonly WorkflowEvalJudgeSpec[];
  const caseResults: WorkflowEvalCaseResult[] = results.map((result, index) => {
    const output = stored[index]?.run ?? notRun(experiment, result, workflow);
    return {
      id: result.rowId, input: inputs[index] ?? null, passed: result.passed === true, score: result.score ?? 0, workflowRunId: output.id,
      traceId: output.traceId, traceIds: [output.traceId], output, judgeSpecs,
      judgeResults: result.judges.map((judge) => ({
        id: judge.id, kind: judge.kind, passed: judge.passed, score: judge.score, weight: judge.weight, required: judge.required, reason: judge.reason
      })),
      traceEvents: []
    };
  });
  const passedCases = caseResults.filter((item) => item.passed).length;
  const score = caseResults.length === 0 ? 0 : caseResults.reduce((sum, item) => sum + item.score, 0) / caseResults.length;
  return createWorkflowEvalRunRecord({
    suite, workflow, label: experiment.name,
    result: {
      id: experiment.id, name: experiment.name, workflowId: workflow.id, passed: passedCases === caseResults.length, score, passedCases,
      failedCases: caseResults.length - passedCases, caseResults
    }
  });
}

/** A row whose run never started (or is gone): a failed case with no steps. */
function notRun(experiment: StudioExperiment, result: StudioExperimentResult, workflow: AgentWorkflow): AgentWorkflowRunOutput {
  const id = `${experiment.id}-${result.rowId}-not-run`;
  return {
    id, workflowId: workflow.id, traceId: id, status: "failed", startedAt: experiment.createdAt, endedAt: experiment.createdAt,
    supersteps: 0, output: null, steps: [], checkpoints: []
  };
}

/** Combines aggregate check changes with paired row directions so offsetting per-row changes read `mixed` instead of `same`. */
function verdictWithRows(
  changes: readonly Pick<StudioCompareChange, "metric" | "direction">[],
  rows: readonly Pick<StudioCompareRow, "direction">[]
): StudioCompareVerdict {
  const aggregate = studioCompareVerdict(changes);
  const rowBetter = rows.some((row) => row.direction === "improved");
  const rowWorse = rows.some((row) => row.direction === "regressed");
  if ((rowBetter && rowWorse) || (aggregate === "better" && rowWorse) || (aggregate === "worse" && rowBetter)) return "mixed";
  if (aggregate !== "same") return aggregate;
  if (rowBetter) return "better";
  if (rowWorse) return "worse";
  return rows.some((row) => row.direction === "changed") ? "changed" : "same";
}
