import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  evaluateOmegaDelegatedWorkDispatchRunReceipt,
  evaluateOmegaDelegatedWorkerSupervisorPoolReceipt,
  isDelegatedWorkSession,
  isOmegaDelegatedWorkDispatchRunReceipt,
  isOmegaDelegatedWorkerSupervisorPoolEval,
  isOmegaDelegatedWorkerSupervisorPoolReceipt,
  isOmegaWorkerPatchCapture,
  omegaDelegatedWorkArtifactRecordToJson,
  type JsonObject,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaDelegatedWorkArtifactStore,
  type OmegaDelegatedWorkDispatchRunReceipt,
  type OmegaDelegatedWorkerSupervisorPoolEval,
  type OmegaWorkerPatchCapture
} from "@omega/core";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";
import { pathSegment } from "./path-segment.js";

interface DelegatedWorkServerAuth {
  readonly enabled: boolean;
  readonly headers: Record<string, string>;
}

type WorkerPoolEvalComparisonStatus = "improved" | "unchanged" | "regressed";

interface WorkerPoolEvalComparisonSide {
  readonly evalRecordId: string;
  readonly evalId: string;
  readonly status: string;
  readonly score: number;
  readonly receiptId: string;
  readonly poolId: string;
  readonly planId?: string;
  readonly sessionId?: string;
  readonly supervisorPoolRecordId?: string;
  readonly metrics: OmegaDelegatedWorkerSupervisorPoolEval["metrics"];
  readonly findings: number;
  readonly blockingFindings: number;
}

interface WorkerPoolEvalDeltas {
  readonly score: number;
  readonly workers: number;
  readonly dispatched: number;
  readonly processed: number;
  readonly acknowledged: number;
  readonly pending: number;
  readonly failed: number;
  readonly workerFailures: number;
  readonly retried: number;
  readonly completionRate: number;
  readonly acknowledgementRate: number;
  readonly nonFailureRate: number;
  readonly evidenceCoverageRate: number;
  readonly retryRate: number;
  readonly recoveryRate: number;
  readonly averageAttemptsPerWorker: number;
  readonly maxConcurrency: number;
  readonly findings: number;
  readonly blockingFindings: number;
}

interface WorkerPoolEvalComparisonFinding {
  readonly id: string;
  readonly severity: "info" | "warning" | "blocking";
  readonly metric: string;
  readonly summary: string;
}

interface WorkerPoolEvalComparison {
  readonly protocol: "omega-delegated-worker-supervisor-pool-eval-comparison/v0";
  readonly comparedAt: string;
  readonly status: WorkerPoolEvalComparisonStatus;
  readonly minimumScoreDelta: number;
  readonly baseline: WorkerPoolEvalComparisonSide;
  readonly candidate: WorkerPoolEvalComparisonSide;
  readonly deltas: WorkerPoolEvalDeltas;
  readonly findings: readonly WorkerPoolEvalComparisonFinding[];
  readonly evidenceRefs: readonly string[];
  readonly summary: string;
}

export interface DelegatedWorkEvalCommandDeps {
  readonly normalizeServerUrl: (value: string) => string;
  readonly serverAuthFromArgs: (args: string[]) => DelegatedWorkServerAuth;
  readonly postServerJson: (serverUrl: string, pathname: string, body: JsonObject, auth: DelegatedWorkServerAuth) => Promise<JsonObject>;
  readonly remoteDelegatedWorkArtifactRecordFromResponse: (response: JsonObject, pathname: string) => OmegaDelegatedWorkArtifactRecord;
  readonly writeJson: (value: unknown) => void;
  readonly printDelegatedWorkRecord: (input: {
    readonly storePath: string;
    readonly record: OmegaDelegatedWorkArtifactRecord;
    readonly json: boolean;
  }) => void;
  readonly printDelegatedWorkRemoteRecord: (input: {
    readonly serverUrl: string;
    readonly record: OmegaDelegatedWorkArtifactRecord;
    readonly json: boolean;
  }) => void;
}

const DISPATCH_RUN_EVAL_VALUE_FLAGS = [
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--store",
  "--delegated-work-store",
  "--dispatch-run-record-id",
  "--record-id",
  "--id",
  "--eval-id",
  "--eval-record-id",
  "--evaluation-record-id",
  "--evaluated-at",
  "--minimum-score",
  "--min-score",
  "--out",
  "--eval-out",
  "--artifact-out",
  "--source",
  "--tag",
  "--evidence-ref"
] as const;

const WORKER_POOL_EVAL_VALUE_FLAGS = [
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--store",
  "--delegated-work-store",
  "--worker-pool-record-id",
  "--supervisor-pool-record-id",
  "--pool-record-id",
  "--record-id",
  "--id",
  "--eval-id",
  "--eval-record-id",
  "--evaluation-record-id",
  "--evaluated-at",
  "--minimum-score",
  "--min-score",
  "--out",
  "--eval-out",
  "--artifact-out",
  "--source",
  "--tag",
  "--evidence-ref"
] as const;

const WORKER_POOL_EVAL_COMPARE_VALUE_FLAGS = [
  "--store",
  "--delegated-work-store",
  "--baseline",
  "--baseline-eval-record-id",
  "--baseline-record-id",
  "--from",
  "--candidate",
  "--candidate-eval-record-id",
  "--candidate-record-id",
  "--to",
  "--minimum-score-delta",
  "--min-score-delta",
  "--out",
  "--check"
] as const;

export async function delegatedWorkDispatchRunEvalCommand(
  args: string[],
  deps: DelegatedWorkEvalCommandDeps
): Promise<number> {
  const remoteServerUrl = valueAfter(args, "--server") ?? valueAfter(args, "--server-url");
  if (remoteServerUrl !== undefined) {
    return delegatedWorkDispatchRunEvalRemote(args, remoteServerUrl, deps);
  }
  const storePath = delegatedWorkStorePath(args);
  const recordId = dispatchRunEvalRecordId(args);
  if (recordId === undefined) {
    throw new Error("Usage: omega delegated-work dispatch-run-eval <dispatchRunRecordId> [--store .omega/delegated-work.json] [--minimum-score 1] [--out .omega/dispatch-run.eval.json] [--check] [--json]");
  }
  return withDelegatedWorkArtifactStore(storePath, async (store) => {
    const record = await store.get(recordId);
    if (record === undefined) {
      throw new Error(`Delegated-work dispatch-run record not found: ${recordId}`);
    }
    if (!isOmegaDelegatedWorkDispatchRunReceipt(record.artifact)) {
      throw new Error(`Delegated-work record is ${record.kind}, expected dispatch_run_receipt: ${recordId}`);
    }
    const minimumScore = optionalFloat(args, "--minimum-score") ?? optionalFloat(args, "--min-score");
    const dispatchRunRecordRef = `omega://delegated-work-artifact-records/${record.id}`;
    const patchCaptures = await patchCapturesForDispatchRun(store, record.artifact);
    const evaluation = evaluateOmegaDelegatedWorkDispatchRunReceipt(record.artifact, cleanCliJson({
      ...(valueAfter(args, "--eval-id") !== undefined ? { evalId: valueAfter(args, "--eval-id")! } : {}),
      ...(valueAfter(args, "--evaluated-at") !== undefined ? { evaluatedAt: valueAfter(args, "--evaluated-at")! } : {}),
      dispatchRunRecordId: record.id,
      dispatchRunRecordRef,
      ...(patchCaptures.length > 0 ? { patchCaptures } : {}),
      ...(minimumScore !== undefined ? { minimumScore } : {}),
      evidenceRefs: valuesAfter(args, "--evidence-ref"),
      metadata: {
        source: "omega-cli",
        surface: "delegated-work-dispatch-run-eval",
        dispatchRunRecordId: record.id
      }
    }) as Parameters<typeof evaluateOmegaDelegatedWorkDispatchRunReceipt>[1]);
    const evalRecord = await store.save({
      artifact: evaluation,
      ...((valueAfter(args, "--eval-record-id") ?? valueAfter(args, "--evaluation-record-id")) !== undefined
        ? { id: (valueAfter(args, "--eval-record-id") ?? valueAfter(args, "--evaluation-record-id"))! }
        : {}),
      source: valueAfter(args, "--source") ?? "omega-cli:delegated-work-dispatch-run-eval",
      tags: uniqueCliStrings([
        "dispatch-run-eval",
        "manager-dispatch",
        ...valuesAfter(args, "--tag")
      ]),
      metadata: {
        dispatchRunRecordId: record.id,
        dispatchRunReceiptId: record.artifact.receiptId,
        source: "omega-cli",
        surface: "delegated-work-dispatch-run-eval"
      }
    });
    const outPath = evalArtifactOutPath(args);
    if (outPath !== undefined) {
      await writeJsonFile(outPath, evaluation);
    }
    printDelegatedWorkEvalCommandResult({
      deps,
      json: hasFlag(args, "--json"),
      storePath,
      record: evalRecord,
      evaluation,
      ...(outPath !== undefined ? { outPath } : {})
    });
    return hasFlag(args, "--check") && evaluation.status === "failed" ? 1 : 0;
  });
}

async function patchCapturesForDispatchRun(
  store: OmegaDelegatedWorkArtifactStore,
  receipt: OmegaDelegatedWorkDispatchRunReceipt
): Promise<OmegaWorkerPatchCapture[]> {
  const patchRecordIds = new Set<string>();
  for (const delegatedWorkRecordId of receipt.delegatedWorkRecordIds) {
    const record = await store.get(delegatedWorkRecordId);
    if (record !== undefined && isDelegatedWorkSession(record.artifact)) {
      for (const patchRef of record.artifact.patchRefs) {
        const recordId = delegatedWorkArtifactRecordIdFromUri(patchRef);
        if (recordId !== undefined) {
          patchRecordIds.add(recordId);
        }
      }
    }
  }
  const captures: OmegaWorkerPatchCapture[] = [];
  for (const recordId of patchRecordIds) {
    const record = await store.get(recordId);
    if (record !== undefined && isOmegaWorkerPatchCapture(record.artifact)) {
      captures.push(record.artifact);
    }
  }
  return captures;
}

function delegatedWorkArtifactRecordIdFromUri(value: string): string | undefined {
  const prefix = "omega://delegated-work-artifact-records/";
  return value.startsWith(prefix) ? value.slice(prefix.length) : undefined;
}

export async function delegatedWorkWorkerPoolEvalCommand(
  args: string[],
  deps: DelegatedWorkEvalCommandDeps
): Promise<number> {
  const remoteServerUrl = valueAfter(args, "--server") ?? valueAfter(args, "--server-url");
  if (remoteServerUrl !== undefined) {
    return delegatedWorkWorkerPoolEvalRemote(args, remoteServerUrl, deps);
  }
  const storePath = delegatedWorkStorePath(args);
  const recordId = workerPoolEvalRecordId(args);
  if (recordId === undefined) {
    throw new Error("Usage: omega delegated-work worker-pool-eval <workerPoolRecordId> [--store .omega/delegated-work.json] [--minimum-score 0.9] [--out .omega/worker-pool.eval.json] [--check] [--json]");
  }
  return withDelegatedWorkArtifactStore(storePath, async (store) => {
    const record = await store.get(recordId);
    if (record === undefined) {
      throw new Error(`Delegated-work worker supervisor pool record not found: ${recordId}`);
    }
    if (!isOmegaDelegatedWorkerSupervisorPoolReceipt(record.artifact)) {
      throw new Error(`Delegated-work record is ${record.kind}, expected worker_supervisor_pool_receipt: ${recordId}`);
    }
    const minimumScore = optionalFloat(args, "--minimum-score") ?? optionalFloat(args, "--min-score");
    const supervisorPoolRecordRef = `omega://delegated-work-artifact-records/${record.id}`;
    const evaluation = evaluateOmegaDelegatedWorkerSupervisorPoolReceipt(record.artifact, cleanCliJson({
      ...(valueAfter(args, "--eval-id") !== undefined ? { evalId: valueAfter(args, "--eval-id")! } : {}),
      ...(valueAfter(args, "--evaluated-at") !== undefined ? { evaluatedAt: valueAfter(args, "--evaluated-at")! } : {}),
      supervisorPoolRecordId: record.id,
      supervisorPoolRecordRef,
      ...(minimumScore !== undefined ? { minimumScore } : {}),
      evidenceRefs: valuesAfter(args, "--evidence-ref"),
      metadata: {
        source: "omega-cli",
        surface: "delegated-work-worker-pool-eval",
        supervisorPoolRecordId: record.id
      }
    }) as Parameters<typeof evaluateOmegaDelegatedWorkerSupervisorPoolReceipt>[1]);
    const evalRecord = await store.save({
      artifact: evaluation,
      ...((valueAfter(args, "--eval-record-id") ?? valueAfter(args, "--evaluation-record-id")) !== undefined
        ? { id: (valueAfter(args, "--eval-record-id") ?? valueAfter(args, "--evaluation-record-id"))! }
        : {}),
      source: valueAfter(args, "--source") ?? "omega-cli:delegated-work-worker-pool-eval",
      tags: uniqueCliStrings([
        "worker-pool-eval",
        "worker-supervisor-pool",
        "manager-dispatch",
        ...valuesAfter(args, "--tag")
      ]),
      metadata: {
        supervisorPoolRecordId: record.id,
        supervisorPoolReceiptId: record.artifact.receiptId,
        poolId: record.artifact.poolId,
        source: "omega-cli",
        surface: "delegated-work-worker-pool-eval"
      }
    });
    const outPath = evalArtifactOutPath(args);
    if (outPath !== undefined) {
      await writeJsonFile(outPath, evaluation);
    }
    printDelegatedWorkEvalCommandResult({
      deps,
      json: hasFlag(args, "--json"),
      storePath,
      record: evalRecord,
      evaluation,
      ...(outPath !== undefined ? { outPath } : {})
    });
    return hasFlag(args, "--check") && evaluation.status === "failed" ? 1 : 0;
  });
}

export async function delegatedWorkWorkerPoolEvalCompareCommand(
  args: string[],
  deps: DelegatedWorkEvalCommandDeps
): Promise<number> {
  const storePath = delegatedWorkStorePath(args);
  const [baselineRecordId, candidateRecordId] = workerPoolEvalCompareRecordIds(args);
  if (baselineRecordId === undefined || candidateRecordId === undefined) {
    throw new Error("Usage: omega delegated-work worker-pool-eval-compare --baseline <evalRecordId> --candidate <evalRecordId> [--store .omega/delegated-work.json] [--minimum-score-delta 0.001] [--out .omega/worker-pool.eval.compare.json] [--check] [--require-improvement] [--json]");
  }
  const minimumScoreDelta = optionalFloat(args, "--minimum-score-delta") ??
    optionalFloat(args, "--min-score-delta") ??
    0.001;
  const comparison = await withDelegatedWorkArtifactStore(storePath, async (store) => {
    const baselineRecord = await store.get(baselineRecordId);
    if (baselineRecord === undefined) {
      throw new Error(`Baseline worker-pool eval record not found: ${baselineRecordId}`);
    }
    if (!isOmegaDelegatedWorkerSupervisorPoolEval(baselineRecord.artifact)) {
      throw new Error(`Delegated-work record is ${baselineRecord.kind}, expected worker_supervisor_pool_eval: ${baselineRecordId}`);
    }
    const candidateRecord = await store.get(candidateRecordId);
    if (candidateRecord === undefined) {
      throw new Error(`Candidate worker-pool eval record not found: ${candidateRecordId}`);
    }
    if (!isOmegaDelegatedWorkerSupervisorPoolEval(candidateRecord.artifact)) {
      throw new Error(`Delegated-work record is ${candidateRecord.kind}, expected worker_supervisor_pool_eval: ${candidateRecordId}`);
    }
    return compareWorkerPoolEvals({
      baselineRecord,
      baseline: baselineRecord.artifact,
      candidateRecord,
      candidate: candidateRecord.artifact,
      minimumScoreDelta
    });
  });
  const outPath = evalArtifactOutPath(args);
  if (outPath !== undefined) {
    await writeJsonFile(outPath, comparison);
  }
  if (hasFlag(args, "--json")) {
    deps.writeJson({
      storePath,
      ...(outPath !== undefined ? { out: outPath } : {}),
      comparison
    });
  } else {
    process.stdout.write([
      `Worker-pool eval comparison: ${comparison.status}`,
      `Baseline: ${comparison.baseline.evalRecordId} score=${comparison.baseline.score}`,
      `Candidate: ${comparison.candidate.evalRecordId} score=${comparison.candidate.score}`,
      `Score delta: ${comparison.deltas.score}`,
      `Summary: ${comparison.summary}`,
      outPath !== undefined ? `Artifact: ${outPath}` : undefined
    ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  }
  const checkFailed = hasFlag(args, "--check") && (
    comparison.status === "regressed" ||
    (hasFlag(args, "--require-improvement") && comparison.status !== "improved")
  );
  return checkFailed ? 1 : 0;
}

function workerPoolEvalCompareRecordIds(args: readonly string[]): [string | undefined, string | undefined] {
  const positional = positionalArgs(args, WORKER_POOL_EVAL_COMPARE_VALUE_FLAGS);
  return [
    valueAfter(args, "--baseline") ??
      valueAfter(args, "--baseline-eval-record-id") ??
      valueAfter(args, "--baseline-record-id") ??
      valueAfter(args, "--from") ??
      positional[0],
    valueAfter(args, "--candidate") ??
      valueAfter(args, "--candidate-eval-record-id") ??
      valueAfter(args, "--candidate-record-id") ??
      valueAfter(args, "--to") ??
      positional[1]
  ];
}

function compareWorkerPoolEvals(input: {
  readonly baselineRecord: OmegaDelegatedWorkArtifactRecord;
  readonly baseline: OmegaDelegatedWorkerSupervisorPoolEval;
  readonly candidateRecord: OmegaDelegatedWorkArtifactRecord;
  readonly candidate: OmegaDelegatedWorkerSupervisorPoolEval;
  readonly minimumScoreDelta: number;
}): WorkerPoolEvalComparison {
  const deltas = workerPoolEvalDeltas(input.baseline, input.candidate);
  const blockingFindingsDelta = candidateBlockingFindings(input.candidate) - candidateBlockingFindings(input.baseline);
  const regressed =
    deltas.score < -input.minimumScoreDelta ||
    input.candidate.status === "failed" && input.baseline.status !== "failed" ||
    blockingFindingsDelta > 0 ||
    deltas.failed > 0 ||
    deltas.workerFailures > 0 ||
    deltas.completionRate < 0 ||
    deltas.acknowledgementRate < 0;
  const improved =
    !regressed &&
    deltas.score >= input.minimumScoreDelta &&
    input.candidate.status !== "failed" &&
    blockingFindingsDelta <= 0;
  const status = regressed ? "regressed" : improved ? "improved" : "unchanged";
  const findings = workerPoolEvalComparisonFindings(input.baseline, input.candidate, deltas, input.minimumScoreDelta, blockingFindingsDelta);
  return {
    protocol: "omega-delegated-worker-supervisor-pool-eval-comparison/v0",
    comparedAt: new Date().toISOString(),
    status,
    minimumScoreDelta: input.minimumScoreDelta,
    baseline: workerPoolEvalComparisonSide(input.baselineRecord, input.baseline),
    candidate: workerPoolEvalComparisonSide(input.candidateRecord, input.candidate),
    deltas,
    findings,
    evidenceRefs: uniqueCliStrings([
      `omega://delegated-work-artifact-records/${input.baselineRecord.id}`,
      `omega://delegated-work-artifact-records/${input.candidateRecord.id}`,
      ...input.baseline.evidenceRefs,
      ...input.candidate.evidenceRefs
    ]),
    summary: `${status}: candidate ${input.candidate.evalId} score ${input.candidate.score.toFixed(3)} vs baseline ${input.baseline.evalId} score ${input.baseline.score.toFixed(3)} (delta ${deltas.score.toFixed(3)}).`
  };
}

function workerPoolEvalComparisonSide(
  record: OmegaDelegatedWorkArtifactRecord,
  evaluation: OmegaDelegatedWorkerSupervisorPoolEval
): WorkerPoolEvalComparisonSide {
  return {
    evalRecordId: record.id,
    evalId: evaluation.evalId,
    status: evaluation.status,
    score: evaluation.score,
    receiptId: evaluation.receiptId,
    poolId: evaluation.poolId,
    ...(evaluation.planId !== undefined ? { planId: evaluation.planId } : {}),
    ...(evaluation.sessionId !== undefined ? { sessionId: evaluation.sessionId } : {}),
    ...(evaluation.supervisorPoolRecordId !== undefined ? { supervisorPoolRecordId: evaluation.supervisorPoolRecordId } : {}),
    metrics: evaluation.metrics,
    findings: evaluation.findings.length,
    blockingFindings: candidateBlockingFindings(evaluation)
  };
}

function workerPoolEvalDeltas(
  baseline: OmegaDelegatedWorkerSupervisorPoolEval,
  candidate: OmegaDelegatedWorkerSupervisorPoolEval
): WorkerPoolEvalDeltas {
  return {
    score: roundedDelta(candidate.score, baseline.score),
    workers: candidate.metrics.workers - baseline.metrics.workers,
    dispatched: candidate.metrics.dispatched - baseline.metrics.dispatched,
    processed: candidate.metrics.processed - baseline.metrics.processed,
    acknowledged: candidate.metrics.acknowledged - baseline.metrics.acknowledged,
    pending: candidate.metrics.pending - baseline.metrics.pending,
    failed: candidate.metrics.failed - baseline.metrics.failed,
    workerFailures: candidate.metrics.workerFailures - baseline.metrics.workerFailures,
    retried: candidate.metrics.retried - baseline.metrics.retried,
    completionRate: roundedDelta(candidate.metrics.completionRate, baseline.metrics.completionRate),
    acknowledgementRate: roundedDelta(candidate.metrics.acknowledgementRate, baseline.metrics.acknowledgementRate),
    nonFailureRate: roundedDelta(candidate.metrics.nonFailureRate, baseline.metrics.nonFailureRate),
    evidenceCoverageRate: roundedDelta(candidate.metrics.evidenceCoverageRate, baseline.metrics.evidenceCoverageRate),
    retryRate: roundedDelta(candidate.metrics.retryRate, baseline.metrics.retryRate),
    recoveryRate: roundedDelta(candidate.metrics.recoveryRate, baseline.metrics.recoveryRate),
    averageAttemptsPerWorker: roundedDelta(candidate.metrics.averageAttemptsPerWorker, baseline.metrics.averageAttemptsPerWorker),
    maxConcurrency: candidate.metrics.maxConcurrency - baseline.metrics.maxConcurrency,
    findings: candidate.findings.length - baseline.findings.length,
    blockingFindings: candidateBlockingFindings(candidate) - candidateBlockingFindings(baseline)
  };
}

function workerPoolEvalComparisonFindings(
  baseline: OmegaDelegatedWorkerSupervisorPoolEval,
  candidate: OmegaDelegatedWorkerSupervisorPoolEval,
  deltas: WorkerPoolEvalDeltas,
  minimumScoreDelta: number,
  blockingFindingsDelta: number
): WorkerPoolEvalComparisonFinding[] {
  const findings: WorkerPoolEvalComparisonFinding[] = [];
  const add = (id: string, severity: "info" | "warning" | "blocking", metric: string, summary: string): void => {
    findings.push({ id, severity, metric, summary });
  };
  if (deltas.score >= minimumScoreDelta) {
    add("worker_pool_eval_score_improved", "info", "score", `Candidate score improved by ${deltas.score.toFixed(3)}.`);
  } else if (deltas.score < -minimumScoreDelta) {
    add("worker_pool_eval_score_regressed", "blocking", "score", `Candidate score regressed by ${Math.abs(deltas.score).toFixed(3)}.`);
  }
  if (candidate.status === "failed" && baseline.status !== "failed") {
    add("worker_pool_eval_candidate_failed", "blocking", "status", "Candidate worker-pool eval failed while the baseline did not.");
  }
  if (blockingFindingsDelta > 0) {
    add("worker_pool_eval_blocking_findings_regressed", "blocking", "blockingFindings", `Candidate added ${blockingFindingsDelta} blocking finding${blockingFindingsDelta === 1 ? "" : "s"}.`);
  }
  if (deltas.failed > 0 || deltas.workerFailures > 0) {
    add("worker_pool_eval_failures_regressed", "blocking", "workerFailures", "Candidate introduced additional failed work or worker-failure signals.");
  }
  if (deltas.completionRate < 0) {
    add("worker_pool_eval_completion_regressed", "blocking", "completionRate", `Candidate completion rate regressed by ${Math.abs(deltas.completionRate).toFixed(3)}.`);
  }
  if (deltas.acknowledgementRate < 0) {
    add("worker_pool_eval_acknowledgement_regressed", "blocking", "acknowledgementRate", `Candidate acknowledgement rate regressed by ${Math.abs(deltas.acknowledgementRate).toFixed(3)}.`);
  }
  if (deltas.retryRate > 0) {
    add("worker_pool_eval_retry_rate_increased", "warning", "retryRate", `Candidate retry rate increased by ${deltas.retryRate.toFixed(3)}.`);
  }
  if (findings.length === 0) {
    add("worker_pool_eval_no_material_change", "info", "score", "Candidate matched the baseline within comparison thresholds.");
  }
  return findings;
}

function candidateBlockingFindings(evaluation: OmegaDelegatedWorkerSupervisorPoolEval): number {
  return evaluation.findings.filter((finding) => finding.severity === "blocking").length;
}

function roundedDelta(candidate: number, baseline: number): number {
  return Number((candidate - baseline).toFixed(6));
}

async function delegatedWorkDispatchRunEvalRemote(
  args: string[],
  serverUrlInput: string,
  deps: DelegatedWorkEvalCommandDeps
): Promise<number> {
  const serverUrl = deps.normalizeServerUrl(serverUrlInput);
  const auth = deps.serverAuthFromArgs(args);
  const recordId = dispatchRunEvalRecordId(args);
  if (recordId === undefined) {
    throw new Error("Usage: omega delegated-work dispatch-run-eval <dispatchRunRecordId> --server http://127.0.0.1:8787 [--minimum-score 1] [--out .omega/dispatch-run.eval.json] [--check] [--json]");
  }
  const minimumScore = optionalFloat(args, "--minimum-score") ?? optionalFloat(args, "--min-score");
  const pathname = `/delegated-work-artifacts/${pathSegment(recordId)}/dispatch-run-eval`;
  const response = await deps.postServerJson(
    serverUrl,
    pathname,
    cleanCliJson({
      ...(valueAfter(args, "--eval-id") !== undefined ? { evalId: valueAfter(args, "--eval-id")! } : {}),
      ...((valueAfter(args, "--eval-record-id") ?? valueAfter(args, "--evaluation-record-id")) !== undefined
        ? { evalRecordId: (valueAfter(args, "--eval-record-id") ?? valueAfter(args, "--evaluation-record-id"))! }
        : {}),
      ...(valueAfter(args, "--evaluated-at") !== undefined ? { evaluatedAt: valueAfter(args, "--evaluated-at")! } : {}),
      ...(minimumScore !== undefined ? { minimumScore } : {}),
      evidenceRefs: valuesAfter(args, "--evidence-ref"),
      source: valueAfter(args, "--source") ?? "omega-cli:delegated-work-dispatch-run-eval",
      tags: uniqueCliStrings([
        "dispatch-run-eval",
        "manager-dispatch",
        ...valuesAfter(args, "--tag")
      ]),
      metadata: {
        source: "omega-cli",
        surface: "delegated-work-dispatch-run-eval",
        dispatchRunRecordId: recordId
      }
    }),
    auth
  );
  const record = deps.remoteDelegatedWorkArtifactRecordFromResponse(response, pathname);
  const outPath = evalArtifactOutPath(args);
  if (outPath !== undefined) {
    await writeJsonFile(outPath, record.artifact);
  }
  printDelegatedWorkEvalCommandResult({
    deps,
    json: hasFlag(args, "--json"),
    serverUrl,
    record,
    evaluation: record.artifact,
    ...(outPath !== undefined ? { outPath } : {})
  });
  return hasFlag(args, "--check") && record.status === "failed" ? 1 : 0;
}

async function delegatedWorkWorkerPoolEvalRemote(
  args: string[],
  serverUrlInput: string,
  deps: DelegatedWorkEvalCommandDeps
): Promise<number> {
  const serverUrl = deps.normalizeServerUrl(serverUrlInput);
  const auth = deps.serverAuthFromArgs(args);
  const recordId = workerPoolEvalRecordId(args);
  if (recordId === undefined) {
    throw new Error("Usage: omega delegated-work worker-pool-eval <workerPoolRecordId> --server http://127.0.0.1:8787 [--minimum-score 0.9] [--out .omega/worker-pool.eval.json] [--check] [--json]");
  }
  const minimumScore = optionalFloat(args, "--minimum-score") ?? optionalFloat(args, "--min-score");
  const pathname = `/delegated-work-artifacts/${pathSegment(recordId)}/worker-pool-eval`;
  const response = await deps.postServerJson(
    serverUrl,
    pathname,
    cleanCliJson({
      ...(valueAfter(args, "--eval-id") !== undefined ? { evalId: valueAfter(args, "--eval-id")! } : {}),
      ...((valueAfter(args, "--eval-record-id") ?? valueAfter(args, "--evaluation-record-id")) !== undefined
        ? { evalRecordId: (valueAfter(args, "--eval-record-id") ?? valueAfter(args, "--evaluation-record-id"))! }
        : {}),
      ...(valueAfter(args, "--evaluated-at") !== undefined ? { evaluatedAt: valueAfter(args, "--evaluated-at")! } : {}),
      ...(minimumScore !== undefined ? { minimumScore } : {}),
      evidenceRefs: valuesAfter(args, "--evidence-ref"),
      source: valueAfter(args, "--source") ?? "omega-cli:delegated-work-worker-pool-eval",
      tags: uniqueCliStrings([
        "worker-pool-eval",
        "worker-supervisor-pool",
        "manager-dispatch",
        ...valuesAfter(args, "--tag")
      ]),
      metadata: {
        source: "omega-cli",
        surface: "delegated-work-worker-pool-eval",
        supervisorPoolRecordId: recordId
      }
    }),
    auth
  );
  const record = deps.remoteDelegatedWorkArtifactRecordFromResponse(response, pathname);
  const outPath = evalArtifactOutPath(args);
  if (outPath !== undefined) {
    await writeJsonFile(outPath, record.artifact);
  }
  printDelegatedWorkEvalCommandResult({
    deps,
    json: hasFlag(args, "--json"),
    serverUrl,
    record,
    evaluation: record.artifact,
    ...(outPath !== undefined ? { outPath } : {})
  });
  return hasFlag(args, "--check") && record.status === "failed" ? 1 : 0;
}

function dispatchRunEvalRecordId(args: readonly string[]): string | undefined {
  return valueAfter(args, "--dispatch-run-record-id") ??
    valueAfter(args, "--record-id") ??
    valueAfter(args, "--id") ??
    firstPositionalArg(args, DISPATCH_RUN_EVAL_VALUE_FLAGS);
}

function workerPoolEvalRecordId(args: readonly string[]): string | undefined {
  return valueAfter(args, "--worker-pool-record-id") ??
    valueAfter(args, "--supervisor-pool-record-id") ??
    valueAfter(args, "--pool-record-id") ??
    valueAfter(args, "--record-id") ??
    valueAfter(args, "--id") ??
    firstPositionalArg(args, WORKER_POOL_EVAL_VALUE_FLAGS);
}

function evalArtifactOutPath(args: readonly string[]): string | undefined {
  return valueAfter(args, "--out") ??
    valueAfter(args, "--eval-out") ??
    valueAfter(args, "--artifact-out");
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function printDelegatedWorkEvalCommandResult(input: {
  readonly deps: DelegatedWorkEvalCommandDeps;
  readonly json: boolean;
  readonly record: OmegaDelegatedWorkArtifactRecord;
  readonly evaluation: unknown;
  readonly storePath?: string;
  readonly serverUrl?: string;
  readonly outPath?: string;
}): void {
  if (input.json) {
    input.deps.writeJson({
      ...(input.storePath !== undefined ? { storePath: input.storePath } : {}),
      ...(input.serverUrl !== undefined ? { serverUrl: input.serverUrl } : {}),
      ...(input.outPath !== undefined ? { out: input.outPath } : {}),
      record: omegaDelegatedWorkArtifactRecordToJson(input.record),
      evaluation: input.evaluation
    });
    return;
  }
  if (input.serverUrl !== undefined) {
    input.deps.printDelegatedWorkRemoteRecord({ serverUrl: input.serverUrl, record: input.record, json: false });
    if (input.outPath !== undefined) {
      process.stdout.write(`Artifact: ${input.outPath}\n`);
    }
    return;
  }
  input.deps.printDelegatedWorkRecord({ storePath: input.storePath ?? ".omega/delegated-work.json", record: input.record, json: false });
  if (input.outPath !== undefined) {
    process.stdout.write(`Artifact: ${input.outPath}\n`);
  }
}

function delegatedWorkStorePath(args: readonly string[]): string {
  return valueAfter(args, "--store") ??
    valueAfter(args, "--delegated-work-store") ??
    ".omega/delegated-work.json";
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function firstPositionalArg(args: readonly string[], valueFlags: readonly string[] = []): string | undefined {
  return positionalArgs(args, valueFlags)[0];
}

function positionalArgs(args: readonly string[], valueFlags: readonly string[] = []): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      if (valueFlags.includes(arg)) {
        index += 1;
      }
      continue;
    }
    values.push(arg);
  }
  return values;
}

function optionalFloat(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (!value) {
    return undefined;
  }
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function uniqueCliStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function cleanCliJson(value: Record<string, unknown>): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}
