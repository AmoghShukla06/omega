import { LEARNING_COMMANDS, renderFamilyHelp } from "./family-command-lines.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ContinualLearningEngine,
  FileLearningArtifactReviewStore,
  FileLearningReleaseChecklistStore,
  FileLearningRunbookStore,
  FileLearningSkillStore,
  FileLearningStore,
  FileRegressionPackStore,
  FileTraceSink,
  FileWorkflowCommunicationPolicyStore,
  applyLearningArtifactReviewById,
  captureLearningFromEvalRunRecord,
  captureLearningFromTraceEvents,
  captureLearningFromTraceLearningTrend,
  captureLearningFromWorkflowEvalRunRecord,
  createId,
  createLearningArtifactPlan,
  createLearningArtifactPlanFromTraceTrendRemediationPlan,
  isLearningArtifactKind,
  learningReleaseChecklistItemRecordToJson,
  learningRunbookEntryRecordToJson,
  learningSkillRecordToJson,
  learningArtifactReviewRecordToJson,
  learningArtifactMaterializationToJson,
  learningArtifactPlanToJson,
  materializeLearningArtifactPlan,
  nowIso,
  parseAgentSpec,
  parseLearningArtifactMaterialization,
  parseLearningArtifactPlan,
  queueLearningArtifactReviews,
  summarizeLearningSkillRecord,
  summarizeTraceLearningTrend,
  summarizeTraceTrendRemediationPlan,
  workflowCommunicationPolicyRecordToJson,
  type AgentSpec,
  type EvalRegistry,
  type JsonObject,
  type LearningArtifactKind,
  type LearningArtifactMaterializedKind,
  type LearningArtifactMaterializationOptions,
  type LearningArtifactPlanOptions,
  type LearningArtifactRisk,
  type LearningFeedbackCaptureResult,
  type LearningArtifactReviewRecordFilter,
  type LearningArtifactReviewStatus,
  type LearningFeedbackOptions,
  type LearningReleaseChecklistItemFilter,
  type LearningRunbookEntryFilter,
  type LearningSkillFilter,
  type LearningArtifactMaterialization,
  type LearningArtifactPlan,
  type LearningArtifactReviewRecord,
  type MemoryRecord,
  type TraceEvent,
  type TraceLearningFeedbackOptions,
  type TraceLearningTrendOptions
} from "@omega/core";
import { openNamedMemoryFile } from "./project-memory-store.js";
import { withEvalRegistry } from "./eval-registry-store.js"; import { DEFAULT_LEARNING_REVIEW_STORE, DEFAULT_LEARNING_RUNBOOK_STORE, DEFAULT_LEARNING_SKILL_STORE } from "./skill-inventory.js";

export interface LearningCommandIo {
  readonly stdout: {
    write(chunk: string): unknown;
  };
}

const DEFAULT_LEARNING_STORE = ".omega/learning.json";
const DEFAULT_EVAL_STORE = ".omega/evals.json";
const DEFAULT_REGRESSION_STORE = ".omega/regression-packs.json";
const DEFAULT_REVIEW_STORE = DEFAULT_LEARNING_REVIEW_STORE;
const DEFAULT_RUNBOOK_STORE = DEFAULT_LEARNING_RUNBOOK_STORE;
const DEFAULT_RELEASE_CHECKLIST_STORE = ".omega/learning-release-checklist.json";
const DEFAULT_SKILL_STORE = DEFAULT_LEARNING_SKILL_STORE;
const DEFAULT_WORKFLOW_COMMUNICATION_POLICY_STORE = ".omega/workflow-communication-policies.json";
const DEFAULT_MEMORY_STORE = ".omega/memory.json";

export async function learningCommand(args: string[], io: LearningCommandIo = { stdout: process.stdout }): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help") {
    printLearningHelp(io);
    return 0;
  }

  if (command === "artifact-plan" || command === "artifacts") {
    await learningArtifactPlan(commandArgs, io);
    return 0;
  }

  if (command === "feedback-from-eval" || command === "capture-eval-run") {
    await captureLearningFeedbackFromEval(commandArgs, io);
    return 0;
  }

  if (command === "feedback-from-trace" || command === "capture-trace") {
    await captureLearningFeedbackFromTrace(commandArgs, io);
    return 0;
  }

  if (command === "feedback-from-trace-trend" || command === "trend-from-traces" || command === "capture-trace-trend") {
    await captureLearningFeedbackFromTraceTrend(commandArgs, io);
    return 0;
  }

  if (command === "materialize-plan" || command === "materialize") {
    await materializeLearningPlan(commandArgs, io);
    return 0;
  }

  if (command === "queue-reviews" || command === "review-queue") {
    await queueLearningReviews(commandArgs, io);
    return 0;
  }

  if (command === "review-list" || command === "reviews") {
    await listLearningReviews(commandArgs, io);
    return 0;
  }

  if (command === "review-approve" || command === "approve-review") {
    await reviewLearningArtifact(commandArgs, io, "approved");
    return 0;
  }

  if (command === "review-reject" || command === "reject-review") {
    await reviewLearningArtifact(commandArgs, io, "rejected");
    return 0;
  }

  if (command === "review-apply" || command === "apply-review") {
    await applyLearningReview(commandArgs, io);
    return 0;
  }

  if (command === "runbook-list" || command === "runbooks") {
    await listLearningRunbooks(commandArgs, io);
    return 0;
  }

  if (command === "release-checklist-list" || command === "release-checklist") {
    await listLearningReleaseChecklist(commandArgs, io);
    return 0;
  }

  if (command === "skill-list" || command === "skills") {
    await listLearningSkills(commandArgs, io);
    return 0;
  }

  throw new Error(`Unknown learning command: ${command}`);
}

function printLearningHelp(io: LearningCommandIo): void {
  io.stdout.write(`omega learning

Commands:
${renderFamilyHelp(LEARNING_COMMANDS)}

Feedback capture turns failed persisted eval or workflow-eval runs and runtime trace files into governed learning items with trace, judge, and tool-failure evidence.
Trace-trend feedback clusters repeated runtime failures into remediation packets, then can draft eval, regression, runbook, release checklist, and optimization review work from the same command.
The artifact plan turns a captured lesson into reviewable operational work: memory promotion, eval drafts, workflow eval drafts, regression seeds, runbooks, release checklist gates, optional skill candidates, and optimization hints.
Materialization saves selected eval and regression artifacts into the existing Omega registries while leaving memory, runbook, checklist, skill, and optimization changes as explicit review drafts.
Review queues persist those guarded drafts for human approval, and apply commands turn approved runbook/checklist/skill drafts into durable operational stores. Use --require-skill-gates to refuse learned-skill activation until permission, eval, and rollback evidence is present.
`);
}

async function learningArtifactPlan(args: string[], io: LearningCommandIo): Promise<void> {
  const learningItemId = valueAfter(args, "--learning-id") ?? firstPositionalArg(args, LEARNING_ARTIFACT_PLAN_VALUE_FLAGS);
  if (!learningItemId) {
    throw new Error("Usage: omega learning artifact-plan <learningItemId> --spec omega.agent.json");
  }

  const specPath = valueAfter(args, "--spec");
  if (!specPath) {
    throw new Error("omega learning artifact-plan requires --spec omega.agent.json");
  }

  const agent = await readAgentSpec(specPath);
  const storePath = valueAfter(args, "--store") ?? DEFAULT_LEARNING_STORE;
  const store = new FileLearningStore(storePath);
  const items = await store.list(agent.id);
  const item = items.find((candidate) => candidate.id === learningItemId) ?? (await store.list()).find((candidate) => candidate.id === learningItemId);
  if (item === undefined) {
    throw new Error(`Learning item not found: ${learningItemId}`);
  }

  const options: LearningArtifactPlanOptions = compactOptions({
    input: valueAfter(args, "--input"),
    workflowId: valueAfter(args, "--workflow-id"),
    releaseId: valueAfter(args, "--release-id"),
    ownerId: valueAfter(args, "--owner-id"),
    includeOptionalArtifacts: hasFlag(args, "--include-optional-artifacts"),
    metadata: {
      source: "omega-cli",
      store: storePath
    }
  });
  const plan = createLearningArtifactPlan(agent, item, options);
  const planJson = learningArtifactPlanToJson(plan);
  const outputPath = valueAfter(args, "--out");
  if (outputPath !== undefined) {
    await writeJsonFile(outputPath, planJson);
  }

  output(io, args, {
    store: storePath,
    spec: specPath,
    learningItem: item,
    plan: planJson,
    ...(outputPath !== undefined ? { out: outputPath } : {})
  }, [
    `learning artifact plan ${plan.id}`,
    `risk: ${plan.risk}`,
    `gates: ${plan.gates.join(", ")}`,
    ...plan.items.map((planItem) => `- ${planItem.kind}: ${planItem.title}${planItem.requiredBeforePromotion ? " (required)" : ""}`)
  ]);
}

async function captureLearningFeedbackFromEval(args: string[], io: LearningCommandIo): Promise<void> {
  const runId = valueAfter(args, "--run-id") ?? valueAfter(args, "--eval-run-id") ?? firstPositionalArg(args, LEARNING_FEEDBACK_VALUE_FLAGS);
  if (!runId) {
    throw new Error("Usage: omega learning feedback-from-eval <evalRunId> --spec omega.agent.json");
  }

  const specPath = valueAfter(args, "--spec");
  if (!specPath) {
    throw new Error("omega learning feedback-from-eval requires --spec omega.agent.json");
  }

  const agent = await readAgentSpec(specPath);
  const evalStorePath = valueAfter(args, "--eval-store") ?? DEFAULT_EVAL_STORE;
  const storePath = valueAfter(args, "--store") ?? DEFAULT_LEARNING_STORE;
  const learningStore = new FileLearningStore(storePath);
  const engine = new ContinualLearningEngine({
    store: learningStore,
    writeMemory: learningFeedbackMemoryRecord
  });
  const options = compactFeedbackOptions({
    includePassedCases: hasFlag(args, "--include-passed-cases"),
    maxCases: limitAfter(args, "--limit"),
    ownerId: valueAfter(args, "--owner-id"),
    releaseId: valueAfter(args, "--release-id"),
    tags: valuesAfter(args, "--tag"),
    source: "omega-cli",
    metadata: {
      source: "omega-cli",
      evalStore: evalStorePath
    }
  });

  const { evalRun, workflowEvalRun } = await withEvalRegistry(evalStorePath, async (evals) => {
    const evalRun = await evals.getRun(runId);
    const workflowEvalRun = evalRun === undefined ? await evals.getWorkflowRun(runId) : undefined;
    return { evalRun, workflowEvalRun };
  });
  if (evalRun === undefined && workflowEvalRun === undefined) {
    throw new Error(`Eval run not found: ${runId}`);
  }

  const capture = evalRun !== undefined
    ? await captureLearningFromEvalRunRecord(agent, engine, evalRun, options)
    : await captureLearningFromWorkflowEvalRunRecord(agent, engine, workflowEvalRun!, options);
  const outputPath = valueAfter(args, "--out");
  const json = {
    spec: specPath,
    evalStore: evalStorePath,
    store: storePath,
    capture
  };
  if (outputPath !== undefined) {
    await writeJsonFile(outputPath, json);
  }

  output(io, args, {
    ...json,
    ...(outputPath !== undefined ? { out: outputPath } : {})
  }, [
    `learning feedback ${capture.sourceRunId}`,
    `source: ${capture.sourceKind}`,
    `experiences: ${capture.experiences.length}`,
    `items: ${capture.items.length}`,
    ...capture.items.map((item) => `- ${item.id}: ${item.status} ${item.content.slice(0, 96)}`)
  ]);
}

async function captureLearningFeedbackFromTrace(args: string[], io: LearningCommandIo): Promise<void> {
  const traceId = valueAfter(args, "--trace-id") ?? firstPositionalArg(args, LEARNING_TRACE_FEEDBACK_VALUE_FLAGS);
  if (!traceId) {
    throw new Error("Usage: omega learning feedback-from-trace <traceId> --spec omega.agent.json --trace-file .omega/traces/run.json");
  }

  const specPath = valueAfter(args, "--spec");
  if (!specPath) {
    throw new Error("omega learning feedback-from-trace requires --spec omega.agent.json");
  }

  const agent = await readAgentSpec(specPath);
  const storePath = valueAfter(args, "--store") ?? DEFAULT_LEARNING_STORE;
  const traceEvents = await readTraceEventsForLearning(args, [traceId, ...traceIdValuesAfter(args, "--related-trace-id")]);
  if (traceEvents.events.length === 0) {
    throw new Error(`No trace events found for ${traceEvents.traceIds.join(", ")} in ${traceEvents.traceFile}`);
  }

  const learningStore = new FileLearningStore(storePath);
  const engine = new ContinualLearningEngine({
    store: learningStore,
    writeMemory: learningFeedbackMemoryRecord
  });
  const options = compactTraceFeedbackOptions({
    includePassedCases: hasFlag(args, "--include-passed-cases"),
    maxCases: limitAfter(args, "--limit"),
    agentId: agent.id,
    workflowId: valueAfter(args, "--workflow-id"),
    ownerId: valueAfter(args, "--owner-id"),
    releaseId: valueAfter(args, "--release-id"),
    tags: valuesAfter(args, "--tag"),
    source: "omega-cli",
    metadata: {
      source: "omega-cli",
      sourceKind: "trace",
      traceFile: traceEvents.traceFile,
      requestedTraceIds: [...traceEvents.traceIds]
    }
  });
  const capture = await captureLearningFromTraceEvents(agent, engine, traceId, traceEvents.events, options);
  const artifacts = await planLearningFeedbackArtifacts(args, agent, capture, compactJsonObject({
    traceFile: traceEvents.traceFile,
    requestedTraceIds: [...traceEvents.traceIds]
  }));
  const outputPath = valueAfter(args, "--out");
  const json = learningFeedbackCaptureCommandJson({
    spec: specPath,
    store: storePath,
    traceFile: traceEvents.traceFile,
    traceIds: traceEvents.traceIds,
    capture,
    artifacts,
    ...(outputPath !== undefined ? { out: outputPath } : {})
  });
  if (outputPath !== undefined) {
    await writeJsonFile(outputPath, json);
  }

  output(io, args, json, [
    `trace learning feedback ${capture.sourceTraceId ?? traceId}`,
    `source: ${capture.sourceKind}`,
    `trace events: ${traceEvents.events.length}`,
    `experiences: ${capture.experiences.length}`,
    `items: ${capture.items.length}`,
    artifacts.artifactPlans.length > 0 ? `artifact plans: ${artifacts.artifactPlans.length}` : undefined,
    artifacts.materializations.length > 0 ? `materializations: ${artifacts.materializations.length}` : undefined,
    artifacts.reviews.length > 0 ? `reviews queued: ${artifacts.reviews.length}` : undefined,
    ...capture.items.map((item) => `- ${item.id}: ${item.status} ${item.content.slice(0, 96)}`)
  ].filter(isDefined));
}

async function captureLearningFeedbackFromTraceTrend(args: string[], io: LearningCommandIo): Promise<void> {
  const specPath = valueAfter(args, "--spec");
  if (!specPath) {
    throw new Error("omega learning feedback-from-trace-trend requires --spec omega.agent.json");
  }

  const primaryTraceId = firstPositionalArg(args, LEARNING_TRACE_TREND_VALUE_FLAGS);
  const requestedTraceIds = uniqueStrings([
    ...(primaryTraceId !== undefined ? [primaryTraceId] : []),
    ...traceIdValuesAfter(args, "--trace-id"),
    ...traceIdValuesAfter(args, "--trace-ids"),
    ...traceIdValuesAfter(args, "--related-trace-id")
  ]);
  const agent = await readAgentSpec(specPath);
  const storePath = valueAfter(args, "--store") ?? DEFAULT_LEARNING_STORE;
  const traceEvents = await readTraceEventsForLearning(args, requestedTraceIds);
  if (traceEvents.events.length === 0) {
    throw new Error(`No trace events found in ${traceEvents.traceFile}`);
  }

  const learningStore = new FileLearningStore(storePath);
  const engine = new ContinualLearningEngine({
    store: learningStore,
    writeMemory: learningFeedbackMemoryRecord
  });
  const options = compactTraceTrendOptions({
    includePassedCases: hasFlag(args, "--include-passed-cases"),
    maxCases: limitAfter(args, "--limit"),
    agentId: agent.id,
    workflowId: valueAfter(args, "--workflow-id"),
    ownerId: valueAfter(args, "--owner-id"),
    releaseId: valueAfter(args, "--release-id"),
    tags: valuesAfter(args, "--tag"),
    source: "omega-cli",
    minOccurrences: numberAfter(args, "--min-occurrences") ?? numberAfter(args, "--min-repeated"),
    maxGroups: numberAfter(args, "--max-groups"),
    metadata: {
      source: "omega-cli",
      sourceKind: "trace_trend",
      traceFile: traceEvents.traceFile,
      requestedTraceIds: [...traceEvents.traceIds]
    }
  });
  const capture = await captureLearningFromTraceLearningTrend(agent, engine, traceEvents.events, options);
  const artifacts = await planLearningFeedbackArtifacts(args, agent, capture, compactJsonObject({
    traceFile: traceEvents.traceFile,
    requestedTraceIds: [...traceEvents.traceIds],
    traceLearningTrendId: capture.traceLearningTrend?.id,
    traceTrendRemediationPlanId: capture.traceTrendRemediationPlan?.id
  }));
  const outputPath = valueAfter(args, "--out");
  const json = learningFeedbackCaptureCommandJson({
    spec: specPath,
    store: storePath,
    traceFile: traceEvents.traceFile,
    traceIds: traceEvents.traceIds,
    capture,
    artifacts,
    ...(capture.traceLearningTrend !== undefined ? { trendSummary: summarizeTraceLearningTrend(capture.traceLearningTrend) } : {}),
    ...(capture.traceTrendRemediationPlan !== undefined ? { remediationSummary: summarizeTraceTrendRemediationPlan(capture.traceTrendRemediationPlan) } : {}),
    ...(outputPath !== undefined ? { out: outputPath } : {})
  });
  if (outputPath !== undefined) {
    await writeJsonFile(outputPath, json);
  }

  output(io, args, json, [
    `trace trend learning feedback ${capture.sourceRunId}`,
    `trace events: ${traceEvents.events.length}`,
    `trend groups: ${capture.traceLearningTrend?.repeatedGroups ?? 0}`,
    `critical groups: ${capture.traceLearningTrend?.criticalGroups ?? 0}`,
    `remediation actions: ${capture.traceTrendRemediationPlan?.actions.length ?? 0}`,
    `experiences: ${capture.experiences.length}`,
    `items: ${capture.items.length}`,
    artifacts.artifactPlans.length > 0 ? `artifact plans: ${artifacts.artifactPlans.length}` : undefined,
    artifacts.materializations.length > 0 ? `materializations: ${artifacts.materializations.length}` : undefined,
    artifacts.reviews.length > 0 ? `reviews queued: ${artifacts.reviews.length}` : undefined,
    ...(capture.traceTrendRemediationPlan?.actions.slice(0, 8).map((action) => `- ${action.kind}: ${action.title}`) ?? [])
  ].filter(isDefined));
}

async function materializeLearningPlan(args: string[], io: LearningCommandIo): Promise<void> {
  const planPath = valueAfter(args, "--plan") ?? firstPositionalArg(args, LEARNING_MATERIALIZE_VALUE_FLAGS);
  if (!planPath) {
    throw new Error("Usage: omega learning materialize-plan <artifact-plan.json>");
  }

  const evalStorePath = valueAfter(args, "--eval-store") ?? DEFAULT_EVAL_STORE;
  const regressionStorePath = valueAfter(args, "--regression-store") ?? DEFAULT_REGRESSION_STORE;
  const plan = parseLearningArtifactPlan(JSON.parse(await readFile(planPath, "utf8")) as unknown);
  const selectedKinds = valuesAfter(args, "--kind").map(parseLearningArtifactKind);
  const materialization = await withEvalRegistry(evalStorePath, async (evalRegistry) =>
    materializeLearningArtifactPlan(plan, compactMaterializationOptions({
      evalRegistry,
      regressionPackStore: new FileRegressionPackStore(regressionStorePath),
      selectedItemIds: valuesAfter(args, "--item-id"),
      selectedKinds,
      ownerId: valueAfter(args, "--owner-id"),
      authorId: valueAfter(args, "--author-id"),
      reviewerId: valueAfter(args, "--reviewer-id"),
      releaseId: valueAfter(args, "--release-id"),
      environment: valueAfter(args, "--environment"),
      forceNewVersion: hasFlag(args, "--force-new-version"),
      saveWithoutReview: hasFlag(args, "--save-without-review"),
      metadata: {
        source: "omega-cli",
        plan: planPath,
        evalStore: evalStorePath,
        regressionStore: regressionStorePath
      }
    }))
  );
  const materializationJson = learningArtifactMaterializationToJson(materialization);
  const outputPath = valueAfter(args, "--out");
  if (outputPath !== undefined) {
    await writeJsonFile(outputPath, materializationJson);
  }

  output(io, args, {
    plan: planPath,
    evalStore: evalStorePath,
    regressionStore: regressionStorePath,
    materialization: materializationJson,
    ...(outputPath !== undefined ? { out: outputPath } : {})
  }, [
    `learning materialization ${materialization.id}`,
    `saved: ${materialization.summary.saved ?? 0}`,
    `drafted: ${materialization.summary.drafted ?? 0}`,
    `skipped: ${materialization.summary.skipped ?? 0}`,
    ...materialization.records.map((record) =>
      `- ${record.status} ${record.artifactKind}: ${record.suiteId ?? record.packId ?? record.id ?? record.itemId}${record.reason ? ` (${record.reason})` : ""}`
    )
  ]);
}

async function queueLearningReviews(args: string[], io: LearningCommandIo): Promise<void> {
  const materializationPath = valueAfter(args, "--materialization") ?? firstPositionalArg(args, LEARNING_REVIEW_QUEUE_VALUE_FLAGS);
  if (!materializationPath) {
    throw new Error("Usage: omega learning queue-reviews <materialization.json>");
  }
  const reviewStorePath = valueAfter(args, "--review-store") ?? DEFAULT_REVIEW_STORE;
  const materialization = parseLearningArtifactMaterialization(JSON.parse(await readFile(materializationPath, "utf8")) as unknown);
  const selectedArtifactKinds = valuesAfter(args, "--artifact-kind").map(parseLearningArtifactMaterializedKind);
  const store = new FileLearningArtifactReviewStore(reviewStorePath);
  const reviews = await queueLearningArtifactReviews(materialization, store, {
    selectedItemIds: valuesAfter(args, "--item-id"),
    selectedArtifactKinds,
    metadata: {
      source: "omega-cli",
      materialization: materializationPath
    },
    ...optionalString("ownerId", valueAfter(args, "--owner-id"))
  });

  output(io, args, {
    materialization: materializationPath,
    reviewStore: reviewStorePath,
    reviews: reviews.map(learningArtifactReviewRecordToJson)
  }, [
    `queued learning reviews: ${reviews.length}`,
    ...reviews.map((review) => `- ${review.id}: ${review.artifactKind} (${review.status})`)
  ]);
}

async function listLearningReviews(args: string[], io: LearningCommandIo): Promise<void> {
  const reviewStorePath = valueAfter(args, "--review-store") ?? DEFAULT_REVIEW_STORE;
  const store = new FileLearningArtifactReviewStore(reviewStorePath);
  const filter = compactReviewFilter({
    status: parseOptionalReviewStatus(valueAfter(args, "--status")),
    artifactKind: parseOptionalLearningArtifactMaterializedKind(valueAfter(args, "--artifact-kind")),
    planItemKind: parseOptionalLearningArtifactKind(valueAfter(args, "--kind")),
    agentId: valueAfter(args, "--agent-id"),
    learningItemId: valueAfter(args, "--learning-id"),
    ownerId: valueAfter(args, "--owner-id"),
    tag: valueAfter(args, "--tag"),
    limit: numberAfter(args, "--limit")
  });
  const reviews = await store.list(filter);

  output(io, args, {
    reviewStore: reviewStorePath,
    reviews: reviews.map(learningArtifactReviewRecordToJson)
  }, [
    `learning reviews: ${reviews.length}`,
    ...reviews.map((review) => `- ${review.id}: ${review.status} ${review.artifactKind} ${review.learningItemId}`)
  ]);
}

async function reviewLearningArtifact(args: string[], io: LearningCommandIo, status: "approved" | "rejected"): Promise<void> {
  const reviewId = valueAfter(args, "--review-id") ?? firstPositionalArg(args, LEARNING_REVIEW_DECISION_VALUE_FLAGS);
  if (!reviewId) {
    throw new Error(`Usage: omega learning ${status === "approved" ? "review-approve" : "review-reject"} <reviewId>`);
  }
  const reviewStorePath = valueAfter(args, "--review-store") ?? DEFAULT_REVIEW_STORE;
  const store = new FileLearningArtifactReviewStore(reviewStorePath);
  const review = await store.review(reviewId, {
    status,
    metadata: {
      source: "omega-cli"
    },
    ...optionalString("reviewerId", valueAfter(args, "--reviewer-id")),
    ...optionalString("reviewNotes", valueAfter(args, "--notes"))
  });

  output(io, args, {
    reviewStore: reviewStorePath,
    review: learningArtifactReviewRecordToJson(review)
  }, [
    `learning review ${review.id}`,
    `status: ${review.status}`,
    `artifact: ${review.artifactKind}`
  ]);
}

async function applyLearningReview(args: string[], io: LearningCommandIo): Promise<void> {
  const reviewId = valueAfter(args, "--review-id") ?? firstPositionalArg(args, LEARNING_REVIEW_APPLY_VALUE_FLAGS);
  if (!reviewId) {
    throw new Error("Usage: omega learning review-apply <reviewId>");
  }
  const reviewStorePath = valueAfter(args, "--review-store") ?? DEFAULT_REVIEW_STORE;
  const runbookStorePath = valueAfter(args, "--runbook-store") ?? DEFAULT_RUNBOOK_STORE;
  const releaseChecklistStorePath = valueAfter(args, "--release-checklist-store") ?? DEFAULT_RELEASE_CHECKLIST_STORE;
  const skillStorePath = valueAfter(args, "--skill-store") ?? DEFAULT_SKILL_STORE;
  const workflowCommunicationPolicyStorePath =
    valueAfter(args, "--workflow-communication-policy-store") ??
    valueAfter(args, "--communication-policy-store") ??
    DEFAULT_WORKFLOW_COMMUNICATION_POLICY_STORE;
  const memoryStorePath = valueAfter(args, "--memory-store") ?? DEFAULT_MEMORY_STORE;
  const evalStorePath = valueAfter(args, "--eval-store") ?? DEFAULT_EVAL_STORE;
  const regressionStorePath = valueAfter(args, "--regression-store") ?? DEFAULT_REGRESSION_STORE;
  const application = await withEvalRegistry(evalStorePath, async (evalRegistry) => applyLearningArtifactReviewById(new FileLearningArtifactReviewStore(reviewStorePath), reviewId, {
    evalRegistry,
    regressionPackStore: new FileRegressionPackStore(regressionStorePath),
    runbookStore: new FileLearningRunbookStore(runbookStorePath),
    memoryStore: openNamedMemoryFile(memoryStorePath),
    releaseChecklistStore: new FileLearningReleaseChecklistStore(releaseChecklistStorePath),
    learningSkillStore: new FileLearningSkillStore(skillStorePath),
    workflowCommunicationPolicyStore: new FileWorkflowCommunicationPolicyStore(workflowCommunicationPolicyStorePath),
    requireSkillPromotionReady: hasFlag(args, "--require-skill-gates") || hasFlag(args, "--require-skill-promotion-ready"),
    ...optionalString("appliedBy", valueAfter(args, "--applied-by") ?? valueAfter(args, "--reviewer-id")),
    ...optionalString("reviewNotes", valueAfter(args, "--notes")),
    metadata: {
      source: "omega-cli",
      runbookStore: runbookStorePath,
      releaseChecklistStore: releaseChecklistStorePath,
      skillStore: skillStorePath,
      workflowCommunicationPolicyStore: workflowCommunicationPolicyStorePath,
      memoryStore: memoryStorePath,
      evalStore: evalStorePath,
      regressionStore: regressionStorePath
    }
  }));

  output(io, args, {
    reviewStore: reviewStorePath,
    evalStore: evalStorePath,
    regressionStore: regressionStorePath,
    runbookStore: runbookStorePath,
    releaseChecklistStore: releaseChecklistStorePath,
    skillStore: skillStorePath,
    workflowCommunicationPolicyStore: workflowCommunicationPolicyStorePath,
    memoryStore: memoryStorePath,
    application: {
      ...application,
      ...(application.runbookEntry !== undefined ? { runbookEntry: learningRunbookEntryRecordToJson(application.runbookEntry) } : {}),
      ...(application.releaseChecklistItem !== undefined
        ? { releaseChecklistItem: learningReleaseChecklistItemRecordToJson(application.releaseChecklistItem) }
        : {}),
      ...(application.learningSkill !== undefined ? { learningSkill: learningSkillRecordToJson(application.learningSkill) } : {}),
      ...(application.workflowCommunicationPolicy !== undefined
        ? { workflowCommunicationPolicy: workflowCommunicationPolicyRecordToJson(application.workflowCommunicationPolicy) }
        : {}),
      ...(application.learningSkillPromotion !== undefined ? { learningSkillPromotion: application.learningSkillPromotion } : {}),
      ...(application.regressionPacks !== undefined ? { regressionPacks: application.regressionPacks } : {}),
      ...(application.review !== undefined ? { review: learningArtifactReviewRecordToJson(application.review) } : {})
    }
  }, [
    `learning review apply ${application.reviewId}`,
    `status: ${application.status}`,
    `artifact: ${application.artifactKind}`,
    ...(application.recordId !== undefined ? [`record: ${application.recordId}`] : []),
    ...(application.learningSkillPromotion !== undefined
      ? [`skill promotion: ${application.learningSkillPromotion.ready ? "ready" : `${application.learningSkillPromotion.pending} gate(s) pending`}`]
      : []),
    ...(application.reason !== undefined ? [`reason: ${application.reason}`] : [])
  ]);
}

async function listLearningRunbooks(args: string[], io: LearningCommandIo): Promise<void> {
  const runbookStorePath = valueAfter(args, "--runbook-store") ?? DEFAULT_RUNBOOK_STORE;
  const store = new FileLearningRunbookStore(runbookStorePath);
  const filter = compactRunbookFilter({
    agentId: valueAfter(args, "--agent-id"),
    learningItemId: valueAfter(args, "--learning-id"),
    ownerId: valueAfter(args, "--owner-id"),
    tag: valueAfter(args, "--tag"),
    limit: numberAfter(args, "--limit")
  });
  const runbooks = await store.list(filter);

  output(io, args, {
    runbookStore: runbookStorePath,
    runbooks: runbooks.map(learningRunbookEntryRecordToJson)
  }, [
    `learning runbooks: ${runbooks.length}`,
    ...runbooks.map((runbook) => `- ${runbook.id}: ${runbook.heading}`)
  ]);
}

async function listLearningReleaseChecklist(args: string[], io: LearningCommandIo): Promise<void> {
  const releaseChecklistStorePath = valueAfter(args, "--release-checklist-store") ?? DEFAULT_RELEASE_CHECKLIST_STORE;
  const store = new FileLearningReleaseChecklistStore(releaseChecklistStorePath);
  const filter = compactReleaseChecklistFilter({
    releaseId: valueAfter(args, "--release-id"),
    agentId: valueAfter(args, "--agent-id"),
    learningItemId: valueAfter(args, "--learning-id"),
    gate: valueAfter(args, "--gate"),
    risk: parseOptionalLearningArtifactRisk(valueAfter(args, "--risk")),
    ownerId: valueAfter(args, "--owner-id"),
    tag: valueAfter(args, "--tag"),
    limit: numberAfter(args, "--limit")
  });
  const checklistItems = await store.list(filter);

  output(io, args, {
    releaseChecklistStore: releaseChecklistStorePath,
    checklistItems: checklistItems.map(learningReleaseChecklistItemRecordToJson)
  }, [
    `learning release checklist items: ${checklistItems.length}`,
    ...checklistItems.map((item) => `- ${item.id}: ${item.gate} (${item.risk})`)
  ]);
}

async function listLearningSkills(args: string[], io: LearningCommandIo): Promise<void> {
  const skillStorePath = valueAfter(args, "--skill-store") ?? DEFAULT_SKILL_STORE;
  const store = new FileLearningSkillStore(skillStorePath);
  const filter = compactSkillFilter({
    agentId: valueAfter(args, "--agent-id"),
    learningItemId: valueAfter(args, "--learning-id"),
    skillName: valueAfter(args, "--skill-name"),
    ownerId: valueAfter(args, "--owner-id"),
    tag: valueAfter(args, "--tag"),
    limit: numberAfter(args, "--limit")
  });
  const skills = await store.list(filter);

  output(io, args, {
    skillStore: skillStorePath,
    skills: skills.map(learningSkillRecordToJson),
    summaries: skills.map(summarizeLearningSkillRecord)
  }, [
    `learning skills: ${skills.length}`,
    ...skills.map((skill) => {
      const summary = summarizeLearningSkillRecord(skill);
      const sandboxMode = typeof summary.sandboxMode === "string" ? summary.sandboxMode : undefined;
      const sandboxNetwork = typeof summary.sandboxNetwork === "string" ? summary.sandboxNetwork : undefined;
      const sandbox = summary.sandboxRequired === true
        ? ` sandbox=${sandboxMode ?? "unknown"}${sandboxNetwork ? `/${sandboxNetwork}` : ""}${summary.sandboxMaterialized === true ? "" : ":pending"}`
        : "";
      return `- ${skill.id}: ${skill.skillName} (${skill.manifest.version})${sandbox}`;
    })
  ]);
}

interface CliTraceLearningEvents {
  readonly traceFile: string;
  readonly traceIds: readonly string[];
  readonly events: readonly TraceEvent[];
}

interface LearningFeedbackArtifactCommandResult {
  readonly artifactPlans: readonly LearningArtifactPlan[];
  readonly materializations: readonly LearningArtifactMaterialization[];
  readonly reviews: readonly LearningArtifactReviewRecord[];
  readonly artifactPlanOut?: string;
  readonly materializationOut?: string;
  readonly reviewStore?: string;
}

async function readTraceEventsForLearning(args: readonly string[], requestedTraceIds: readonly string[]): Promise<CliTraceLearningEvents> {
  const traceFile = valueAfter(args, "--trace-file") ?? valueAfter(args, "--trace-store");
  if (traceFile === undefined) {
    throw new Error("Trace learning requires --trace-file .omega/traces/run.json");
  }

  const trace = new FileTraceSink(traceFile);
  const traceIds = uniqueStrings(requestedTraceIds.map((traceId) => traceId.trim()).filter((traceId) => traceId.length > 0));
  const events = traceIds.length > 0
    ? (await Promise.all(traceIds.map((traceId) => trace.list(traceId)))).flat()
    : await trace.list();
  const maxEvents = numberAfter(args, "--max-events");
  const limitedEvents = maxEvents !== undefined ? events.slice(0, maxEvents) : events;

  return {
    traceFile,
    traceIds: traceIds.length > 0 ? traceIds : uniqueStrings(limitedEvents.map((event) => event.traceId)),
    events: limitedEvents
  };
}

async function planLearningFeedbackArtifacts(
  args: readonly string[],
  agent: AgentSpec,
  capture: LearningFeedbackCaptureResult,
  metadata: JsonObject
): Promise<LearningFeedbackArtifactCommandResult> {
  const materialize = hasFlag(args, "--materialize") || hasFlag(args, "--materialize-learning") || hasFlag(args, "--queue-reviews");
  const queueReviews = hasFlag(args, "--queue-reviews") || hasFlag(args, "--queue-learning-reviews");
  const artifactPlanOut = valueAfter(args, "--artifact-plan-out") ?? valueAfter(args, "--learning-artifact-plan-out") ?? valueAfter(args, "--plan-out");
  const materializationOut = valueAfter(args, "--materialization-out") ?? valueAfter(args, "--learning-materialization-out");
  const shouldPlan = hasFlag(args, "--plan-artifacts") || hasFlag(args, "--plan") || artifactPlanOut !== undefined || materialize || queueReviews;
  if (!shouldPlan) {
    return { artifactPlans: [], materializations: [], reviews: [] };
  }

  const planOptions = compactOptions({
    input: valueAfter(args, "--input"),
    workflowId: valueAfter(args, "--workflow-id") ?? capture.workflowId,
    releaseId: valueAfter(args, "--release-id"),
    ownerId: valueAfter(args, "--owner-id"),
    includeOptionalArtifacts: hasFlag(args, "--include-optional-artifacts"),
    metadata: {
      source: "omega-cli",
      sourceKind: `${capture.sourceKind}_learning_feedback`,
      tags: valuesAfter(args, "--tag"),
      ...metadata
    }
  });
  const artifactPlans: LearningArtifactPlan[] = capture.items.map((item) => createLearningArtifactPlan(agent, item, planOptions));
  if (capture.traceTrendRemediationPlan !== undefined) {
    artifactPlans.push(createLearningArtifactPlanFromTraceTrendRemediationPlan(agent, capture.traceTrendRemediationPlan, planOptions));
  }

  if (artifactPlanOut !== undefined) {
    await writeJsonFile(artifactPlanOut, {
      artifactPlans: artifactPlans.map(learningArtifactPlanToJson)
    });
  }

  const materializations: LearningArtifactMaterialization[] = [];
  if (materialize || queueReviews) {
    const evalStorePath = valueAfter(args, "--eval-store") ?? DEFAULT_EVAL_STORE;
    const regressionStorePath = valueAfter(args, "--regression-store") ?? DEFAULT_REGRESSION_STORE;
    const selectedKinds = valuesAfter(args, "--kind").map(parseLearningArtifactKind);
    for (const plan of artifactPlans) {
      materializations.push(await withEvalRegistry(evalStorePath, async (evalRegistry) =>
        materializeLearningArtifactPlan(plan, compactMaterializationOptions({
          evalRegistry,
          regressionPackStore: new FileRegressionPackStore(regressionStorePath),
          selectedItemIds: valuesAfter(args, "--item-id"),
          selectedKinds,
          ownerId: valueAfter(args, "--owner-id"),
          authorId: valueAfter(args, "--author-id"),
          reviewerId: valueAfter(args, "--reviewer-id"),
          releaseId: valueAfter(args, "--release-id"),
          environment: valueAfter(args, "--environment"),
          forceNewVersion: hasFlag(args, "--force-new-version"),
          saveWithoutReview: hasFlag(args, "--save-without-review"),
          metadata: {
            source: "omega-cli",
            sourceKind: `${capture.sourceKind}_learning_feedback`,
            ...metadata
          }
        }))
      ));
    }

    if (materializationOut !== undefined) {
      await writeJsonFile(materializationOut, {
        materializations: materializations.map(learningArtifactMaterializationToJson)
      });
    }
  }

  const reviews: LearningArtifactReviewRecord[] = [];
  const reviewStore = queueReviews ? (valueAfter(args, "--learning-review-store") ?? valueAfter(args, "--review-store") ?? DEFAULT_REVIEW_STORE) : undefined;
  if (queueReviews && reviewStore !== undefined) {
    const selectedArtifactKinds = valuesAfter(args, "--artifact-kind").map(parseLearningArtifactMaterializedKind);
    const store = new FileLearningArtifactReviewStore(reviewStore);
    for (const materialization of materializations) {
      reviews.push(...await queueLearningArtifactReviews(materialization, store, {
        selectedItemIds: valuesAfter(args, "--item-id"),
        selectedArtifactKinds,
        metadata: {
          source: "omega-cli",
          sourceKind: `${capture.sourceKind}_learning_feedback`,
          ...metadata
        },
        ...optionalString("ownerId", valueAfter(args, "--owner-id"))
      }));
    }
  }

  return {
    artifactPlans,
    materializations,
    reviews,
    ...(artifactPlanOut !== undefined ? { artifactPlanOut } : {}),
    ...(materializationOut !== undefined ? { materializationOut } : {}),
    ...(reviewStore !== undefined ? { reviewStore } : {})
  };
}

function learningFeedbackCaptureCommandJson(input: {
  readonly spec: string;
  readonly store: string;
  readonly traceFile: string;
  readonly traceIds: readonly string[];
  readonly capture: LearningFeedbackCaptureResult;
  readonly artifacts: LearningFeedbackArtifactCommandResult;
  readonly trendSummary?: JsonObject;
  readonly remediationSummary?: JsonObject;
  readonly out?: string;
}): JsonObject {
  return compactJsonObject({
    spec: input.spec,
    store: input.store,
    traceFile: input.traceFile,
    traceIds: input.traceIds,
    capture: input.capture as unknown,
    trend: input.capture.traceLearningTrend as unknown,
    trendSummary: input.trendSummary,
    remediationPlan: input.capture.traceTrendRemediationPlan as unknown,
    remediationSummary: input.remediationSummary,
    artifactPlans: input.artifacts.artifactPlans.map(learningArtifactPlanToJson),
    materializations: input.artifacts.materializations.map(learningArtifactMaterializationToJson),
    reviews: input.artifacts.reviews.map(learningArtifactReviewRecordToJson),
    artifactPlanOut: input.artifacts.artifactPlanOut,
    materializationOut: input.artifacts.materializationOut,
    reviewStore: input.artifacts.reviewStore,
    out: input.out,
    summary: compactJsonObject({
      sourceKind: input.capture.sourceKind,
      sourceRunId: input.capture.sourceRunId,
      sourceTraceId: input.capture.sourceTraceId,
      trendId: input.capture.traceLearningTrend?.id,
      trendGroups: input.capture.traceLearningTrend?.repeatedGroups,
      criticalTrendGroups: input.capture.traceLearningTrend?.criticalGroups,
      remediationPlanId: input.capture.traceTrendRemediationPlan?.id,
      remediationActions: input.capture.traceTrendRemediationPlan?.actions.length,
      remediationRisk: input.capture.traceTrendRemediationPlan?.risk,
      experiences: input.capture.experiences.length,
      items: input.capture.items.length,
      artifactPlans: input.artifacts.artifactPlans.length,
      materializations: input.artifacts.materializations.length,
      reviews: input.artifacts.reviews.length
    })
  });
}

async function readAgentSpec(specPath: string): Promise<AgentSpec> {
  const parsed = JSON.parse(await readFile(specPath, "utf8")) as unknown;
  return parseAgentSpec(parsed);
}

function output(io: LearningCommandIo, args: string[], json: unknown, lines: readonly string[]): void {
  if (hasFlag(args, "--json")) {
    io.stdout.write(`${JSON.stringify(json, null, 2)}\n`);
    return;
  }
  io.stdout.write(`${lines.join("\n")}\n`);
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

/** A case limit: absent is no cap, 0 is none; anything that is not a whole number >= 0 is an error (never silently "everything"). */
function limitAfter(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(value.trim())) {
    throw new RangeError(`${flag} must be a whole number >= 0, got "${value}".`);
  }
  return Number.parseInt(value, 10);
}

function numberAfter(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function firstPositionalArg(args: readonly string[], valueFlags: readonly string[] = []): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      if (valueFlags.includes(arg)) {
        index += 1;
      }
      continue;
    }
    return arg;
  }
  return undefined;
}

function compactOptions(value: {
  readonly input: string | undefined;
  readonly workflowId: string | undefined;
  readonly releaseId: string | undefined;
  readonly ownerId: string | undefined;
  readonly includeOptionalArtifacts: boolean;
  readonly metadata: JsonObject;
}): LearningArtifactPlanOptions {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as unknown as LearningArtifactPlanOptions;
}

function compactMaterializationOptions(value: {
  readonly evalRegistry: EvalRegistry;
  readonly regressionPackStore: FileRegressionPackStore;
  readonly selectedItemIds: readonly string[];
  readonly selectedKinds: readonly LearningArtifactKind[];
  readonly ownerId: string | undefined;
  readonly authorId: string | undefined;
  readonly reviewerId: string | undefined;
  readonly releaseId: string | undefined;
  readonly environment: string | undefined;
  readonly forceNewVersion: boolean;
  readonly saveWithoutReview: boolean;
  readonly metadata: JsonObject;
}): LearningArtifactMaterializationOptions {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined && (!Array.isArray(item) || item.length > 0))
  ) as unknown as LearningArtifactMaterializationOptions;
}

function compactFeedbackOptions(value: {
  readonly includePassedCases: boolean;
  readonly maxCases: number | undefined;
  readonly ownerId: string | undefined;
  readonly releaseId: string | undefined;
  readonly tags: readonly string[];
  readonly source: string;
  readonly metadata: JsonObject;
}): LearningFeedbackOptions {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined && (!Array.isArray(item) || item.length > 0))
  ) as unknown as LearningFeedbackOptions;
}

function compactTraceFeedbackOptions(value: {
  readonly includePassedCases: boolean;
  readonly maxCases: number | undefined;
  readonly agentId: string | undefined;
  readonly workflowId: string | undefined;
  readonly ownerId: string | undefined;
  readonly releaseId: string | undefined;
  readonly tags: readonly string[];
  readonly source: string;
  readonly metadata: JsonObject;
}): TraceLearningFeedbackOptions {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined && (!Array.isArray(item) || item.length > 0))
  ) as unknown as TraceLearningFeedbackOptions;
}

function compactTraceTrendOptions(value: {
  readonly includePassedCases: boolean;
  readonly maxCases: number | undefined;
  readonly agentId: string | undefined;
  readonly workflowId: string | undefined;
  readonly ownerId: string | undefined;
  readonly releaseId: string | undefined;
  readonly tags: readonly string[];
  readonly source: string;
  readonly minOccurrences: number | undefined;
  readonly maxGroups: number | undefined;
  readonly metadata: JsonObject;
}): TraceLearningTrendOptions {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined && (!Array.isArray(item) || item.length > 0))
  ) as unknown as TraceLearningTrendOptions;
}

function compactJsonObject(value: Record<string, unknown>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))];
}

function traceIdValuesAfter(args: readonly string[], flag: string): string[] {
  return valuesAfter(args, flag)
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}

function parseLearningArtifactKind(value: string): LearningArtifactKind {
  if (!isLearningArtifactKind(value)) {
    throw new Error(`Unsupported learning artifact kind: ${value}`);
  }
  return value;
}

function parseOptionalLearningArtifactKind(value: string | undefined): LearningArtifactKind | undefined {
  return value === undefined ? undefined : parseLearningArtifactKind(value);
}

function parseLearningArtifactMaterializedKind(value: string): LearningArtifactMaterializedKind {
  if (!isLearningArtifactMaterializedKind(value)) {
    throw new Error(`Unsupported learning materialized artifact kind: ${value}`);
  }
  return value;
}

function parseOptionalLearningArtifactMaterializedKind(value: string | undefined): LearningArtifactMaterializedKind | undefined {
  return value === undefined ? undefined : parseLearningArtifactMaterializedKind(value);
}

function parseOptionalReviewStatus(value: string | undefined): LearningArtifactReviewStatus | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value !== "pending" && value !== "approved" && value !== "rejected" && value !== "applied") {
    throw new Error(`Unsupported learning artifact review status: ${value}`);
  }
  return value;
}

function parseOptionalLearningArtifactRisk(value: string | undefined): LearningArtifactRisk | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value !== "low" && value !== "medium" && value !== "high") {
    throw new Error(`Unsupported learning artifact risk: ${value}`);
  }
  return value;
}

function compactReviewFilter(value: {
  readonly status: LearningArtifactReviewStatus | undefined;
  readonly artifactKind: LearningArtifactMaterializedKind | undefined;
  readonly planItemKind: LearningArtifactKind | undefined;
  readonly agentId: string | undefined;
  readonly learningItemId: string | undefined;
  readonly ownerId: string | undefined;
  readonly tag: string | undefined;
  readonly limit: number | undefined;
}): LearningArtifactReviewRecordFilter {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as unknown as LearningArtifactReviewRecordFilter;
}

function compactRunbookFilter(value: {
  readonly agentId: string | undefined;
  readonly learningItemId: string | undefined;
  readonly ownerId: string | undefined;
  readonly tag: string | undefined;
  readonly limit: number | undefined;
}): LearningRunbookEntryFilter {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as unknown as LearningRunbookEntryFilter;
}

function compactReleaseChecklistFilter(value: {
  readonly releaseId: string | undefined;
  readonly agentId: string | undefined;
  readonly learningItemId: string | undefined;
  readonly gate: string | undefined;
  readonly risk: LearningArtifactRisk | undefined;
  readonly ownerId: string | undefined;
  readonly tag: string | undefined;
  readonly limit: number | undefined;
}): LearningReleaseChecklistItemFilter {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as unknown as LearningReleaseChecklistItemFilter;
}

function compactSkillFilter(value: {
  readonly agentId: string | undefined;
  readonly learningItemId: string | undefined;
  readonly skillName: string | undefined;
  readonly ownerId: string | undefined;
  readonly tag: string | undefined;
  readonly limit: number | undefined;
}): LearningSkillFilter {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as unknown as LearningSkillFilter;
}

function optionalString(key: string, value: string | undefined): Record<string, string> {
  return value === undefined ? {} : { [key]: value };
}

async function learningFeedbackMemoryRecord(record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">): Promise<MemoryRecord> {
  const timestamp = nowIso();
  return {
    ...record,
    id: createId("mem"),
    createdAt: timestamp,
    updatedAt: timestamp
  };
}

function isLearningArtifactMaterializedKind(value: string): value is LearningArtifactMaterializedKind {
  return [
    "memory_promotion",
    "eval_suite",
    "workflow_eval_suite",
    "regression_pack",
    "runbook_entry",
    "release_checklist_item",
    "skill_candidate",
    "optimization_hint",
    "workflow_communication_policy"
  ].includes(value);
}

async function writeJsonFile(outputPath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

const LEARNING_ARTIFACT_PLAN_VALUE_FLAGS = [
  "--learning-id",
  "--spec",
  "--store",
  "--workflow-id",
  "--release-id",
  "--owner-id",
  "--input",
  "--out"
];

const LEARNING_FEEDBACK_VALUE_FLAGS = [
  "--run-id",
  "--eval-run-id",
  "--learning-id",
  "--spec",
  "--store",
  "--eval-store",
  "--release-id",
  "--owner-id",
  "--limit",
  "--tag",
  "--out"
];

const LEARNING_TRACE_FEEDBACK_VALUE_FLAGS = [
  "--trace-id",
  "--related-trace-id",
  "--trace-file",
  "--trace-store",
  "--spec",
  "--store",
  "--workflow-id",
  "--release-id",
  "--owner-id",
  "--limit",
  "--max-events",
  "--tag",
  "--input",
  "--artifact-plan-out",
  "--learning-artifact-plan-out",
  "--plan-out",
  "--materialization-out",
  "--learning-materialization-out",
  "--eval-store",
  "--regression-store",
  "--kind",
  "--artifact-kind",
  "--item-id",
  "--author-id",
  "--reviewer-id",
  "--environment",
  "--learning-review-store",
  "--review-store",
  "--out"
];

const LEARNING_TRACE_TREND_VALUE_FLAGS = [
  "--trace-id",
  "--trace-ids",
  "--related-trace-id",
  "--trace-file",
  "--trace-store",
  "--spec",
  "--store",
  "--workflow-id",
  "--release-id",
  "--owner-id",
  "--limit",
  "--max-events",
  "--min-occurrences",
  "--min-repeated",
  "--max-groups",
  "--tag",
  "--input",
  "--artifact-plan-out",
  "--learning-artifact-plan-out",
  "--plan-out",
  "--materialization-out",
  "--learning-materialization-out",
  "--eval-store",
  "--regression-store",
  "--kind",
  "--artifact-kind",
  "--item-id",
  "--author-id",
  "--reviewer-id",
  "--environment",
  "--learning-review-store",
  "--review-store",
  "--out"
];

const LEARNING_MATERIALIZE_VALUE_FLAGS = [
  "--plan",
  "--eval-store",
  "--regression-store",
  "--kind",
  "--item-id",
  "--owner-id",
  "--author-id",
  "--reviewer-id",
  "--release-id",
  "--environment",
  "--out"
];

const LEARNING_REVIEW_QUEUE_VALUE_FLAGS = [
  "--materialization",
  "--review-store",
  "--artifact-kind",
  "--item-id",
  "--owner-id"
];

const LEARNING_REVIEW_DECISION_VALUE_FLAGS = [
  "--review-id",
  "--review-store",
  "--reviewer-id",
  "--notes"
];

const LEARNING_REVIEW_APPLY_VALUE_FLAGS = [
  "--review-id",
  "--review-store",
  "--runbook-store",
  "--release-checklist-store",
  "--skill-store",
  "--memory-store",
  "--eval-store",
  "--regression-store",
  "--workflow-communication-policy-store",
  "--communication-policy-store",
  "--applied-by",
  "--reviewer-id",
  "--notes"
];
