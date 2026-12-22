// Scoring an experiment's runs with Omega's own workflow evals: one concern. The experiment is a core
// `WorkflowEvalSuite` (one case per dataset row, the evaluators as its judges), validated by core's
// `assertWorkflowEvalSuite`. Each row's stored run is scored by core's `evaluateWorkflowJudge`, the judge
// `WorkflowEvalRunner` and `app.evaluateWorkflow` use, with the same weighted average and pass rule (score
// at least 1 and no required judge failed). Only deterministic judges that read the run are allowed
// (protocol `STUDIO_EXPERIMENT_JUDGE_KINDS`), so a score never depends on a model or a trace. An evaluator that
// declares `usesReference` (output.exact, output.contains) is that judge with the row's reference output, read as
// text (`studioReferenceText`), as its `params.text`: per row, so each row is scored against its own reference.

import {
  assertWorkflowEvalSuite, evaluateWorkflowJudge,
  type AgentSpec, type AgentWorkflow, type AgentWorkflowRunOutput, type WorkflowEvalJudgeResult, type WorkflowEvalJudgeSpec, type WorkflowEvalSuite
} from "@omega/core";
import {
  invalidExperiment, studioEvaluatorUsesReference, studioReferenceText,
  type JsonValue, type StudioDatasetRow, type StudioExperimentEvaluator, type StudioExperimentJudgeKind, type StudioExperimentJudgeScore
} from "@omega/studio-protocol";

/** The pass threshold of a row (core's default `passThreshold`). */
const PASS_THRESHOLD = 1;

export interface StudioRowScore {
  readonly score: number;
  readonly passed: boolean;
  readonly judges: readonly StudioExperimentJudgeScore[];
}

/** The experiment as a core workflow eval suite: 422 naming what core refused. */
export function experimentSuite(id: string, rows: readonly StudioDatasetRow[], evaluators: readonly StudioExperimentEvaluator[]): WorkflowEvalSuite {
  const suite: WorkflowEvalSuite = {
    id, passThreshold: PASS_THRESHOLD, judges: evaluators.map((evaluator) => judgeSpec(evaluator)), cases: rows.map((row) => ({ id: row.id, input: row.input }))
  };
  try { assertWorkflowEvalSuite(suite); }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const paramMatch = /^\$\.judges\[(\d+)\]\.params\.(?!mode\b)/.exec(message);
    if (paramMatch !== null) {
      const index = Number(paramMatch[1]);
      const evaluator = evaluators[index];
      if (evaluator !== undefined) checkParams(evaluator, `$.evaluators[${index}].params`);
    }
    throw invalidExperiment("$.evaluators", message);
  }
  return suite;
}

/**
 * Checks every evaluator's settings before any row runs: first against the params its kind takes (`JUDGE_PARAMS`),
 * so a misspelled or missing setting is a 422 naming it instead of a default that fails every row; then core reads
 * them, scoring an empty run, and a setting core cannot use is a 422 at that evaluator's params.
 */
export function checkEvaluators(evaluators: readonly StudioExperimentEvaluator[], workflow: AgentWorkflow): void {
  evaluators.forEach((evaluator, index) => {
    checkParams(evaluator, `$.evaluators[${index}].params`);
    try { evaluateWorkflowJudge(judgeSpec(evaluator), workflow, EMPTY_RUN, []); }
    catch (error) { throw invalidExperiment(`$.evaluators[${index}].params`, error instanceof Error ? error.message : String(error)); }
  });
}

type ParamType = "text" | "names" | "count" | "mode" | "status";
interface JudgeParams {
  /** Every param the kind reads, and its type. */
  readonly takes: Readonly<Record<string, ParamType>>;
  /** At least one of these must be given (the thing the judge checks for); absent: none is required. */
  readonly needs?: readonly string[];
}

// The params each experiment judge kind reads in core's scoreWorkflowJudge (packages/core/src/workflow-evals.ts), with
// the documented optional ones (docs production/evals.md): workflow.status `status` (default succeeded), the sequence
// `mode` (default subsequence), regex `flags`, and `max` (default 1) of the max_* kinds.
const JUDGE_PARAMS: Readonly<Record<StudioExperimentJudgeKind, JudgeParams>> = {
  "output.contains": { takes: { text: "names", all: "names", any: "names" }, needs: ["text", "all", "any"] },
  "output.exact": { takes: { text: "text" }, needs: ["text"] },
  "output.regex": { takes: { pattern: "text", flags: "text" }, needs: ["pattern"] },
  "workflow.status": { takes: { status: "status" } },
  "workflow.no_failed_steps": { takes: {} },
  "workflow.node.completed": { takes: { ids: "names", id: "names", nodes: "names" }, needs: ["ids", "id", "nodes"] },
  "workflow.node.sequence": { takes: { ids: "names", nodes: "names", mode: "mode" }, needs: ["ids", "nodes"] },
  "workflow.agent.called": { takes: { ids: "names", id: "names", agents: "names" }, needs: ["ids", "id", "agents"] },
  "workflow.agent.sequence": { takes: { ids: "names", agents: "names", mode: "mode" }, needs: ["ids", "agents"] },
  "workflow.tool.called": { takes: { names: "names", name: "names", tools: "names" }, needs: ["names", "name", "tools"] },
  "workflow.max_supersteps": { takes: { max: "count" } },
  "workflow.max_duration_ms": { takes: { max: "count" } }
};
const RUN_STATUSES: Readonly<Record<AgentWorkflowRunOutput["status"], true>> = { succeeded: true, failed: true, refused: true, waiting: true };
const MODES = ["subsequence", "prefix", "exact"];
const TYPE_WORDS: Readonly<Record<ParamType, string>> = {
  text: "must be a string",
  names: "must be a string or a non-empty list of strings",
  count: "must be a number of at least 0",
  mode: `must be one of ${MODES.join(", ")}`,
  status: `must be a run status: ${Object.keys(RUN_STATUSES).join(", ")}`
};

function paramFits(type: ParamType, value: JsonValue | undefined): boolean {
  switch (type) {
    case "text": return typeof value === "string";
    case "names": return typeof value === "string" || (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string"));
    case "count": return typeof value === "number" && Number.isFinite(value) && value >= 0;
    case "mode": return typeof value === "string" && MODES.includes(value);
    case "status": return typeof value === "string" && Object.hasOwn(RUN_STATUSES, value);
  }
}

const words = (keys: readonly string[]) => keys.length < 2 ? keys.join("") : `${keys.slice(0, -1).join(", ")} or ${keys.at(-1)}`;

/**
 * Params every kind may carry that no judge reads: `description`, the note `omega evaluators list` shows for a stored
 * evaluator (packages/cli/src/evaluators-command.ts), which a pushed registry judge keeps.
 */
const NOTE_PARAMS: Readonly<Record<string, ParamType>> = { description: "text" };

/** A param the kind does not read, of the wrong type, or the one it checks for missing: a 422 naming it. */
function checkParams(evaluator: StudioExperimentEvaluator, path: string): void {
  if (!Object.hasOwn(JUDGE_PARAMS, evaluator.kind)) return;
  const spec = JUDGE_PARAMS[evaluator.kind];
  const params = evaluator.params ?? {};
  const takes = Object.keys(spec.takes);
  for (const key of Object.keys(params)) {
    const type = Object.hasOwn(spec.takes, key) ? spec.takes[key] : Object.hasOwn(NOTE_PARAMS, key) ? NOTE_PARAMS[key] : undefined;
    if (type === undefined) {
      throw invalidExperiment(`${path}.${key}`, takes.length === 0
        ? `${evaluator.kind} takes no params`
        : `${evaluator.kind} does not read ${JSON.stringify(key)}; it takes ${words(takes)}`);
    }
    if (!paramFits(type, params[key])) throw invalidExperiment(`${path}.${key}`, TYPE_WORDS[type]);
  }
  // A reference check's expected text is each row's reference output, so its params give none.
  if (spec.needs !== undefined && !studioEvaluatorUsesReference(evaluator) && !spec.needs.some((key) => Object.hasOwn(params, key))) {
    throw invalidExperiment(path, `${evaluator.kind} needs ${words(spec.needs)}`);
  }
}

/**
 * Scores one run with every judge of the suite, or with `judges` when given (a row's own: `rowJudges`), under the
 * suite's pass threshold.
 */
export function scoreRun(
  suite: WorkflowEvalSuite, workflow: AgentWorkflow, run: AgentWorkflowRunOutput, agents: readonly AgentSpec[] = [],
  judges: readonly WorkflowEvalJudgeSpec[] = suite.judges ?? []
): StudioRowScore {
  const results = judges.map((judge) => evaluateWorkflowJudge(judge, workflow, run, [], agents));
  const score = weightedAverage(results);
  const passed = score >= (suite.passThreshold ?? PASS_THRESHOLD) && results.every((result) => !result.required || result.passed);
  return {
    score, passed,
    judges: results.map((result) => ({
      id: result.id, kind: result.kind as StudioExperimentJudgeScore["kind"], score: result.score, passed: result.passed,
      required: result.required, weight: result.weight, reason: result.reason
    }))
  };
}

/** Some evaluator scores against each row's reference output. */
export function usesReference(evaluators: readonly StudioExperimentEvaluator[]): boolean {
  return evaluators.some(studioEvaluatorUsesReference);
}

/** The judges one row is scored by: each evaluator, a reference check holding the row's `reference` as its text. */
export function rowJudges(evaluators: readonly StudioExperimentEvaluator[], reference: JsonValue): WorkflowEvalJudgeSpec[] {
  return evaluators.map((evaluator) => judgeSpec(evaluator, studioReferenceText(reference)));
}

// Core's judge spec: provenance and `usesReference` are Studio's. A reference check with no row (the suite, the
// settings check) holds empty text, which core accepts for both kinds.
function judgeSpec(evaluator: StudioExperimentEvaluator, reference = ""): WorkflowEvalJudgeSpec {
  const { usesReference: _uses, source: _source, ...judge } = evaluator;
  if (!studioEvaluatorUsesReference(evaluator)) return judge as WorkflowEvalJudgeSpec;
  return { ...judge, params: { ...(judge.params ?? {}), text: reference } } as WorkflowEvalJudgeSpec;
}

// As core's WorkflowEvalRunner: the weighted average, the plain average when no judge has weight, 1 with no judges.
function weightedAverage(results: readonly WorkflowEvalJudgeResult[]): number {
  if (results.length === 0) return 1;
  const total = results.reduce((sum, result) => sum + result.weight, 0);
  if (total <= 0) return results.reduce((sum, result) => sum + result.score, 0) / results.length;
  return results.reduce((sum, result) => sum + result.score * result.weight, 0) / total;
}

const EPOCH = new Date(0).toISOString();
const EMPTY_RUN: AgentWorkflowRunOutput = {
  id: "studio-experiment-check", workflowId: "studio-experiment-check", traceId: "studio-experiment-check", status: "succeeded",
  startedAt: EPOCH, endedAt: EPOCH, supersteps: 0, output: null, steps: [], checkpoints: []
};
