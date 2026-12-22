/**
 * Workflow evals: run a multi-step, multi-agent workflow on each case of a suite and score the run with
 * workflow judges.
 *
 * The judges cover the output, the trace, the workflow's status and steps, which agents ran and how
 * they communicated (messages, handoffs, delegation, context leases, society decisions), tool use and
 * approvals, memory, and budgets such as supersteps, agent runs, parallel width and duration.
 * `WorkflowEvalRunner` runs a suite; `omega workflow eval` does the same from the CLI.
 */

import { createId } from "./id.js";
import { listTraceEvents, traceUnavailableJudgeResult } from "./eval-judge-checks.js";
import { traceEvent } from "./tracing.js";
import { workflowRunAgentRuns } from "./workflow-nested.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowRunInput, type AgentWorkflowRunOutput } from "./workflow.js";
import { parseAgentSpec } from "./schema.js";
import {
  evaluateSharedMemoryLease,
  sharedMemoryLeaseReviewToJson,
  type MemoryBlock,
  type SharedMemoryLeasePolicy,
  type SharedMemoryLeaseReview
} from "@omega/memory/stores";
import type { AgentEndpoint, AgentInteractionEvent, AgentReference, ContextLease, ContextLeasePermission, ContextLeaseRef, InteractionTrace } from "./agent-communication.js";
import { createAgentSocietySessionReceiptsFromTrace, type AgentSocietySessionReceipt } from "./agent-society-session.js";
import { resolveSocietyDecisionQuorumObserved } from "./society-quorum-internal.js";
import type { AgentSpec, ContentPart, HandoffRoutePolicy, JsonObject, JsonValue, MemoryKind, MemoryRecord, MemoryScope, TraceEvent, TraceEventKind } from "./types.js";
import type { OmegaRuntime } from "./runtime.js";

/**
 * The workflow judges. Each reads its settings from `WorkflowEvalJudgeSpec.params`.
 *
 * `output.contains`, `output.exact`, `output.regex`, `trace.includes` and `trace.excludes` work as in
 * agent evals, on the workflow's output and trace. The `workflow.*` kinds check the run's status,
 * steps, agents, communication, tools, memory and budgets. `trace.count` takes `kinds` (all events when
 * empty), `min` and `max`, and scores the event count against them.
 */
export type WorkflowEvalJudgeKind =
  | "output.contains"
  | "output.exact"
  | "output.regex"
  | "trace.includes"
  | "trace.excludes"
  | "workflow.status"
  | "workflow.no_failed_steps"
  | "workflow.node.completed"
  | "workflow.node.sequence"
  | "workflow.agent.called"
  | "workflow.agent.sequence"
  | "workflow.agent.max_calls_per_agent"
  | "workflow.agent.messages"
  | "workflow.agent.handoff_integrity"
  | "workflow.agent.handoff_policy"
  | "workflow.agent.task_coverage"
  | "workflow.agent.commitments"
  | "workflow.agent.context_leases"
  | "workflow.agent.contradiction_resolution"
  | "workflow.agent.max_fanout"
  | "workflow.agent.no_circular_delegation"
  | "workflow.agent.communication_policy"
  | "workflow.agent.communication_efficiency"
  | "workflow.agent.communication_topology"
  | "workflow.agent.max_interaction_latency_ms"
  | "workflow.agent.role_coverage"
  | "workflow.agent.outcome_attribution"
  | "workflow.agent.society_membership"
  | "workflow.agent.deliberation"
  | "workflow.agent.dissent_capture"
  | "workflow.agent.society_quorum"
  | "workflow.agent.society_resolution"
  | "workflow.agent.coordination_quality"
  | "workflow.runtime_session.adapter_lineage"
  | "workflow.outcome.business_value"
  | "workflow.optimization.tradeoff"
  | "workflow.tool.called"
  | "workflow.tool.max_calls_per_tool"
  | "workflow.tool.risk_approval"
  | "workflow.tool.approval_boundaries"
  | "workflow.memory.events"
  | "workflow.memory.correctness"
  | "workflow.memory.shared_lease"
  | "workflow.context.drift"
  | "workflow.subagent.success_rate"
  | "workflow.subagent.lineage_quality"
  | "workflow.no_deadlocks"
  | "workflow.max_parallel_width"
  | "workflow.max_supersteps"
  | "workflow.max_agent_runs"
  | "workflow.max_duration_ms"
  | "trace.count";

/** One judge applied to a workflow eval case. */
export interface WorkflowEvalJudgeSpec {
  /** Judge id in results. Defaults to the kind. */
  readonly id?: string;
  /** Which judge to run. */
  readonly kind: WorkflowEvalJudgeKind;
  /**
   * Weight in the case's weighted-average score.
   *
   * @default 1
   */
  readonly weight?: number;
  /**
   * Score at or above which the judge passes.
   *
   * @default 1
   */
  readonly threshold?: number;
  /**
   * When true, the case fails if this judge fails.
   *
   * @default true
   */
  readonly required?: boolean;
  /** The judge's settings, which depend on the kind. */
  readonly params?: JsonObject;
}

/** One workflow eval case: an input for the workflow, and the judges to score the run with. */
export interface WorkflowEvalCase {
  /** Case id, unique within the suite. Required and non-empty. */
  readonly id: string;
  /** The workflow input. Required. */
  readonly input: AgentWorkflowRunInput["input"];
  /** Session id for the run. Defaults to `workflow-eval-<suiteId>-<caseId>`. */
  readonly sessionId?: string;
  /** User id for the run. */
  readonly userId?: string;
  /** Workspace id for the run. */
  readonly workspaceId?: string;
  /** Labels copied onto the case result. */
  readonly tags?: readonly string[];
  /** Run metadata, merged over the suite's metadata, and copied onto the case result. */
  readonly metadata?: JsonObject;
  /** Judges for this case only. They run after the suite's judges. */
  readonly judges?: readonly WorkflowEvalJudgeSpec[];
}

/**
 * A workflow eval suite: cases and the judges that score them. `parseWorkflowEvalSuite` validates the
 * JSON form.
 */
export interface WorkflowEvalSuite {
  /** Suite id. Required and non-empty. */
  readonly id: string;
  /** Display name. */
  readonly name?: string;
  /** What the suite checks. */
  readonly description?: string;
  /**
   * Case score at or above which a case passes, provided no required judge failed.
   *
   * @default 1
   */
  readonly passThreshold?: number;
  /** Judges applied to every case, before the case's own judges. */
  readonly judges?: readonly WorkflowEvalJudgeSpec[];
  /** The cases. At least one is required. */
  readonly cases: readonly WorkflowEvalCase[];
  /** Metadata added to every case's run metadata and copied onto the suite result. */
  readonly metadata?: JsonObject;
}

/** The outcome of one workflow judge on one case. */
export interface WorkflowEvalJudgeResult {
  /** The judge id. */
  readonly id: string;
  /** The judge kind. */
  readonly kind: WorkflowEvalJudgeKind;
  /** Whether `score` reached the judge's threshold. */
  readonly passed: boolean;
  /** Score from 0 to 1. */
  readonly score: number;
  /** The judge's weight. */
  readonly weight: number;
  /** Whether the judge is required. */
  readonly required: boolean;
  /** Why the judge scored as it did. */
  readonly reason: string;
  /** Judge-specific details. */
  readonly metadata?: JsonObject;
}

/** The outcome of one workflow eval case. */
export interface WorkflowEvalCaseResult {
  /** The case id. */
  readonly id: string;
  /** The case input. */
  readonly input: AgentWorkflowRunInput["input"];
  /** Whether the case passed. A case with no judges scores 1 and passes. */
  readonly passed: boolean;
  /** Weighted average of the judge scores. */
  readonly score: number;
  /** Id of the workflow run. */
  readonly workflowRunId: string;
  /** Trace id of the workflow run. */
  readonly traceId: string;
  /** The workflow's trace id and its descendant workflow/agent trace ids, including earlier child retry attempts. */
  readonly traceIds: readonly string[];
  /** The workflow run's output. */
  readonly output: AgentWorkflowRunOutput;
  /** The judges applied: the suite's, then the case's. */
  readonly judgeSpecs: readonly WorkflowEvalJudgeSpec[];
  /** One result per judge, in the same order. */
  readonly judgeResults: readonly WorkflowEvalJudgeResult[];
  /**
   * The events of every trace in `traceIds`, read back from the runtime's trace sink. Empty when the
   * sink cannot list.
   */
  readonly traceEvents: readonly TraceEvent[];
  /** The case's tags. */
  readonly tags?: readonly string[];
  /** The case's metadata. */
  readonly metadata?: JsonObject;
}

/** The outcome of a workflow eval suite. */
export interface WorkflowEvalSuiteResult {
  /** The suite id. */
  readonly id: string;
  /** The suite name. */
  readonly name?: string;
  /** The workflow evaluated. */
  readonly workflowId: string;
  /** True only when every case passed. */
  readonly passed: boolean;
  /** Average of the case scores. */
  readonly score: number;
  /** Number of cases that passed. */
  readonly passedCases: number;
  /** Number of cases that failed. */
  readonly failedCases: number;
  /** One result per case, in suite order. */
  readonly caseResults: readonly WorkflowEvalCaseResult[];
  /** The suite's metadata. */
  readonly metadata?: JsonObject;
}

/** Options for `WorkflowEvalRunner`. */
export interface WorkflowEvalRunnerOptions {
  /** The runtime that runs the workflow's agents and records the trace. */
  readonly runtime: OmegaRuntime;
  /** The workflow under test. */
  readonly workflow: AgentWorkflow;
  /**
   * Agent specs the workflow's agent nodes refer to. Agents defined inline on a node are added
   * automatically.
   */
  readonly agents?: readonly AgentSpec[];
  /** Superstep limit for each workflow run, passed to the workflow runner. */
  readonly maxSupersteps?: number;
}

/**
 * Runs a workflow eval suite: each case runs the workflow once (or `repeats` times), then its judges score
 * each run's output and trace.
 *
 * @remarks As in `EvalRunner`, when the runtime's trace sink cannot list events (a write-only exporter
 * such as a bare `OtelEgressSink`), every judge scored from the trace (`trace.*` and the `workflow.*`
 * kinds that read trace evidence, such as `workflow.agent.messages`) fails with a "trace unavailable"
 * reason instead of being scored against an empty trace. Use a listable sink, such as
 * `InMemoryTraceSink` or a composite that includes one.
 *
 * @example
 * ```ts
 * import { WorkflowEvalRunner, parseWorkflowEvalSuite } from "@omega/core";
 *
 * const runner = new WorkflowEvalRunner({ runtime, workflow, agents });
 * const result = await runner.runSuite(parseWorkflowEvalSuite(JSON.parse(suiteJson)));
 * console.log(result.passed, result.failedCases);
 * ```
 */
export class WorkflowEvalRunner {
  /**
   * @param options - The runtime, the workflow and its agents.
   */
  constructor(private readonly options: WorkflowEvalRunnerOptions) {}

  /**
   * Validates the suite, then runs its cases one after another, each `options.repeats` times (default 1), and scores
   * each run. It records `eval.suite.started`, `eval.case.finished` (one per run) and `eval.suite.finished` trace events.
   * @param suite - The suite to run.
   * @param options - How many times each case runs; see `WorkflowEvalRunOptions`.
   * @returns The suite result.
   * @throws Error - When the suite is invalid, `repeats` is not a positive integer, a judge's parameters are invalid, or a workflow run throws.
   */
  async runSuite(suite: WorkflowEvalSuite, options: WorkflowEvalRunOptions = {}): Promise<WorkflowEvalSuiteResult> {
    assertWorkflowEvalSuite(suite);
    const { repeats } = resolveEvalRunOptions(options);
    const evalRunId = createId("workflow_eval");
    const evalTraceId = createId("trace");
    await this.options.runtime.trace.record(
      traceEvent(evalTraceId, evalRunId, "eval.suite.started", {
        suiteId: suite.id,
        workflowId: this.options.workflow.id,
        caseCount: suite.cases.length,
        evaluator: "workflow",
        ...(suite.name !== undefined ? { name: suite.name } : {}), ...(repeats > 1 ? { repeats } : {})
      })
    );

    const caseResults: WorkflowEvalCaseResult[] = [];
    for (const evalCase of suite.cases) {
      caseResults.push(await runCaseRepeats(repeats, (repeat) => this.runCase(suite, evalCase, repeat)));
    }

    const score = average(caseResults.map((result) => result.score));
    const passedCases = caseResults.filter((result) => result.passed).length;
    const failedCases = caseResults.length - passedCases;
    const passed = failedCases === 0;
    const result: WorkflowEvalSuiteResult = {
      id: suite.id,
      ...(suite.name !== undefined ? { name: suite.name } : {}),
      workflowId: this.options.workflow.id,
      passed,
      score,
      passedCases,
      failedCases,
      caseResults,
      ...(suite.metadata !== undefined ? { metadata: suite.metadata } : {})
    };

    await this.options.runtime.trace.record(
      traceEvent(evalTraceId, evalRunId, "eval.suite.finished", {
        suiteId: suite.id,
        workflowId: this.options.workflow.id,
        evaluator: "workflow",
        passed,
        score,
        passedCases,
        failedCases
      })
    );

    return result;
  }

  private async runCase(suite: WorkflowEvalSuite, evalCase: WorkflowEvalCase, repeat: number | undefined): Promise<WorkflowEvalCaseResult> {
    const agents = workflowEvalAgents(this.options.workflow, this.options.agents ?? []);
    const runner = new AgentWorkflowRunner({
      runtime: this.options.runtime,
      ...(agents.length > 0 ? { agents } : {}),
      ...(this.options.maxSupersteps !== undefined ? { maxSupersteps: this.options.maxSupersteps } : {})
    });
    const output = await runner.run(this.options.workflow, {
      input: evalCase.input,
      sessionId: repeatSessionId(evalCase.sessionId ?? `workflow-eval-${suite.id}-${evalCase.id}`, repeat),
      ...(evalCase.userId !== undefined ? { userId: evalCase.userId } : {}),
      ...(evalCase.workspaceId !== undefined ? { workspaceId: evalCase.workspaceId } : {}),
      metadata: {
        workflowEvalSuiteId: suite.id,
        workflowEvalCaseId: evalCase.id,
        ...(suite.metadata ?? {}),
        ...(evalCase.metadata ?? {})
      }
    });
    const { traceIds, listedTraceEvents } = await listWorkflowTraceEvents(this.options.runtime.trace, output);
    const traceEvents = listedTraceEvents ?? [];
    const judgeSpecs = [...(suite.judges ?? []), ...(evalCase.judges ?? [])];
    const judgeResults = judgeSpecs.map((judge) =>
      listedTraceEvents === undefined && WORKFLOW_TRACE_READING_JUDGE_KINDS.has(judge.kind)
        ? traceUnavailableJudgeResult(judge)
        : evaluateWorkflowJudge(judge, this.options.workflow, output, traceEvents, agents)
    );
    const score = weightedAverage(judgeResults);
    const passThreshold = suite.passThreshold ?? 1;
    const passed = score >= passThreshold && judgeResults.every((result) => !result.required || result.passed);
    const result: WorkflowEvalCaseResult = {
      id: evalCase.id,
      input: evalCase.input,
      passed,
      score,
      workflowRunId: output.id,
      traceId: output.traceId,
      traceIds,
      output,
      judgeSpecs,
      judgeResults,
      traceEvents,
      ...(evalCase.tags !== undefined ? { tags: [...evalCase.tags] } : {}),
      ...(evalCase.metadata !== undefined ? { metadata: evalCase.metadata } : {}), ...(repeat !== undefined ? { repeat } : {})
    };

    await this.options.runtime.trace.record(
      traceEvent(output.traceId, output.id, "eval.case.finished", {
        suiteId: suite.id,
        workflowId: this.options.workflow.id,
        caseId: evalCase.id, ...(repeat !== undefined ? { repeat } : {}),
        evaluator: "workflow",
        passed,
        score,
        judgeResults: judgeResults.map((judgeResult) => ({
          id: judgeResult.id,
          kind: judgeResult.kind,
          passed: judgeResult.passed,
          score: judgeResult.score,
          required: judgeResult.required,
          reason: judgeResult.reason
        }))
      })
    );

    return result;
  }
}

function workflowEvalAgents(workflow: AgentWorkflow, agents: readonly AgentSpec[]): AgentSpec[] {
  const byId = new Map<string, AgentSpec>();
  for (const agent of agents) {
    byId.set(agent.id, agent);
  }
  for (const node of workflow.nodes) {
    const inline = objectValue(node.config?.agent);
    if (node.kind === "agent" && inline !== undefined) {
      const agent = parseAgentSpec(inline);
      byId.set(agent.id, agent);
    }
  }
  return Array.from(byId.values());
}

/**
 * Validates a value as a workflow eval suite and returns it typed.
 *
 * @param value - Any value, typically parsed JSON.
 * @returns The suite.
 * @throws Error - As `assertWorkflowEvalSuite` does.
 */
export function parseWorkflowEvalSuite(value: unknown): WorkflowEvalSuite {
  assertWorkflowEvalSuite(value);
  return value;
}

/**
 * Throws unless a value is a valid workflow eval suite: an object with a non-empty `id`, at least one
 * case, every case with a non-empty `id` and an `input`, every judge of a known kind, and every
 * sequence judge's `mode` valid.
 *
 * @param value - Any value.
 * @throws Error - Naming the first problem and its path.
 */
export function assertWorkflowEvalSuite(value: unknown): asserts value is WorkflowEvalSuite {
  if (!isObject(value)) {
    throw new Error("WorkflowEvalSuite must be an object.");
  }
  if (typeof value.id !== "string" || !value.id.trim()) {
    throw new Error("WorkflowEvalSuite requires a non-empty id.");
  }
  if (!Array.isArray(value.cases) || value.cases.length === 0) {
    throw new Error("WorkflowEvalSuite requires at least one case.");
  }
  validateWorkflowJudges(value.judges, "$.judges");
  value.cases.forEach((item, index) => {
    if (!isObject(item)) {
      throw new Error(`Workflow eval case must be an object: $.cases[${index}]`);
    }
    if (typeof item.id !== "string" || !item.id.trim()) {
      throw new Error(`Workflow eval case requires a non-empty id: $.cases[${index}].id`);
    }
    if (item.input === undefined) {
      throw new Error(`Workflow eval case requires input: $.cases[${index}].input`);
    }
    validateWorkflowJudges(item.judges, `$.cases[${index}].judges`);
  });
}

/**
 * Reduces a workflow eval result to JSON for reports: totals, and per case the ids, status, supersteps,
 * output as text, agent-run count, tool calls and judge results. Trace events are left out.
 *
 * @param result - A workflow eval suite result.
 * @returns The summary.
 */
export function summarizeWorkflowEvalSuiteResult(result: WorkflowEvalSuiteResult): JsonObject {
  return {
    id: result.id,
    name: result.name ?? "",
    workflowId: result.workflowId,
    passed: result.passed,
    score: result.score,
    passedCases: result.passedCases,
    failedCases: result.failedCases,
    cases: result.caseResults.map((caseResult) => ({
      id: caseResult.id,
      passed: caseResult.passed,
      score: caseResult.score,
      workflowRunId: caseResult.workflowRunId,
      traceId: caseResult.traceId,
      traceIds: [...caseResult.traceIds],
      status: caseResult.output.status,
      supersteps: caseResult.output.supersteps,
      output: stringifyWorkflowValue(caseResult.output.output),
      agentRuns: workflowRunAgentRuns(caseResult.output),
      toolCalls: caseResult.output.steps
        .filter((step) => step.toolResult !== undefined)
        .map((step) => ({
          nodeId: step.nodeId,
          name: step.toolResult!.name,
          ok: step.toolResult!.ok,
          error: step.toolResult!.error ?? ""
        })),
      judges: caseResult.judgeResults.map((judge) => ({
        id: judge.id,
        kind: judge.kind,
        passed: judge.passed,
        score: judge.score,
        required: judge.required,
        reason: judge.reason,
        ...(judge.metadata !== undefined ? { metadata: judge.metadata } : {})
      })), ...(caseResult.repeats !== undefined ? { repeats: repeatStatsToJson(caseResult.repeats) } : {})
    }))
  };
}

/**
 * Scores one workflow judge against a finished workflow run. It runs nothing.
 *
 * @param spec - The judge.
 * @param workflow - The workflow definition.
 * @param output - The workflow run's output.
 * @param traceEvents - The run's trace events.
 * @param agents - The agent specs, for judges that check roles or handoff policies.
 * @returns The judge result.
 */
export function evaluateWorkflowJudge(
  spec: WorkflowEvalJudgeSpec,
  workflow: AgentWorkflow,
  output: AgentWorkflowRunOutput,
  traceEvents: readonly TraceEvent[],
  agents: readonly AgentSpec[] = []
): WorkflowEvalJudgeResult {
  const id = spec.id ?? spec.kind;
  const weight = spec.weight ?? 1;
  const required = spec.required ?? true;
  const threshold = spec.threshold ?? 1;
  const evaluated = scoreWorkflowJudge(spec, workflow, output, traceEvents, agents);
  const passed = evaluated.score >= threshold;
  return {
    id,
    kind: spec.kind,
    passed,
    score: evaluated.score,
    weight,
    required,
    reason: evaluated.reason,
    ...(evaluated.metadata !== undefined ? { metadata: evaluated.metadata } : {})
  };
}

function scoreWorkflowJudge(
  spec: WorkflowEvalJudgeSpec,
  workflow: AgentWorkflow,
  output: AgentWorkflowRunOutput,
  traceEvents: readonly TraceEvent[],
  agents: readonly AgentSpec[]
): { score: number; reason: string; metadata?: JsonObject } {
  const params = spec.params ?? {};
  const content = stringifyWorkflowValue(output.output);
  const stepNodeIds = output.steps.map((step) => step.nodeId);
  const successfulStepNodeIds = output.steps.filter((step) => step.status === "succeeded").map((step) => step.nodeId);
  const agentSequence = output.steps
    .filter((step) => step.kind === "agent" && step.runtimeRunId !== undefined)
    .map((step) => workflowAgentIdForNode(workflow, step.nodeId) ?? step.nodeId);
  const toolNames = output.steps
    .map((step) => step.toolResult?.name ?? workflowToolNameForNode(workflow, step.nodeId))
    .filter((name): name is string => typeof name === "string" && name.trim() !== "");

  switch (spec.kind) {
    case "output.contains": {
      const expected = stringList(params.text ?? params.all ?? params.any);
      const mode = params.any !== undefined ? "any" : "all";
      const matches = expected.filter((needle) => content.includes(needle));
      const missing = expected.filter((needle) => !content.includes(needle));
      const score = expected.length === 0 ? 0 : mode === "any" ? (matches.length > 0 ? 1 : 0) : matches.length / expected.length;
      const detail =
        expected.length === 0
          ? ""
          : score >= 1
            ? ` Matched expected text: ${matches.map((needle) => JSON.stringify(needle)).join(", ")}.`
            : mode === "any"
              ? ` Expected any of: ${missing.map((needle) => JSON.stringify(needle)).join(", ")}.`
              : ` Missing expected text: ${missing.map((needle) => JSON.stringify(needle)).join(", ")}.`;
      return {
        score,
        reason: `Workflow output contained ${matches.length}/${expected.length} expected text fragment(s).${detail}`,
        metadata: { expected, matches, missing }
      };
    }
    case "output.exact": {
      const expected = requiredStringParam(params, "text", spec.kind);
      const score = content.trim() === expected.trim() ? 1 : 0;
      return { score, reason: score === 1 ? "Workflow output matched exactly." : "Workflow output did not match exactly." };
    }
    case "output.regex": {
      const pattern = requiredStringParam(params, "pattern", spec.kind);
      const flags = typeof params.flags === "string" ? params.flags : undefined;
      const re = new RegExp(pattern, flags);
      const score = re.test(content) ? 1 : 0;
      return { score, reason: score === 1 ? `Workflow output matched /${pattern}/.` : `Workflow output did not match /${pattern}/.` };
    }
    case "trace.includes": {
      const kinds = stringList(params.kinds) as TraceEventKind[];
      const present = new Set(traceEvents.map((event) => event.kind));
      const matches = kinds.filter((kind) => present.has(kind));
      const score = kinds.length === 0 ? 0 : matches.length / kinds.length;
      return { score, reason: `Workflow traces included ${matches.length}/${kinds.length} expected event kind(s).`, metadata: { kinds, matches } };
    }
    case "trace.excludes": {
      const kinds = stringList(params.kinds) as TraceEventKind[];
      const present = new Set(traceEvents.map((event) => event.kind));
      const matches = kinds.filter((kind) => present.has(kind));
      return {
        score: matches.length === 0 ? 1 : 0,
        reason: matches.length === 0 ? "Workflow traces excluded all blocked event kinds." : `Workflow traces included blocked events: ${matches.join(", ")}.`,
        metadata: { kinds, matches }
      };
    }
    case "workflow.status": {
      const expected = typeof params.status === "string" ? params.status : "succeeded";
      const score = output.status === expected ? 1 : 0;
      return { score, reason: `Workflow status was ${output.status}; expected ${expected}.`, metadata: { expected, actual: output.status } };
    }
    case "workflow.no_failed_steps": {
      const failed = output.steps.filter((step) => step.status === "failed");
      return {
        score: failed.length === 0 ? 1 : 0,
        reason: failed.length === 0 ? "Workflow had no failed steps." : `Workflow had ${failed.length} failed step(s).`,
        metadata: { failedNodeIds: failed.map((step) => step.nodeId) }
      };
    }
    case "workflow.node.completed": {
      const expected = stringList(params.ids ?? params.id ?? params.nodes);
      const matches = expected.filter((nodeId) => successfulStepNodeIds.includes(nodeId));
      const score = expected.length === 0 ? 0 : matches.length / expected.length;
      return { score, reason: `Workflow completed ${matches.length}/${expected.length} expected node(s).`, metadata: { expected, matches } };
    }
    case "workflow.node.sequence": {
      const expected = stringList(params.ids ?? params.nodes);
      const mode = sequenceMode(params.mode);
      const score = sequenceMatches(stepNodeIds, expected, mode) ? 1 : 0;
      return {
        score,
        reason: score === 1 ? `Workflow node sequence matched in ${mode} mode.` : `Workflow node sequence did not match in ${mode} mode.`,
        metadata: { expected, actual: stepNodeIds, mode }
      };
    }
    case "workflow.agent.called": {
      const expected = stringList(params.ids ?? params.id ?? params.agents);
      const matches = expected.filter((agentId) => agentSequence.includes(agentId));
      const score = expected.length === 0 ? 0 : matches.length / expected.length;
      return { score, reason: `Workflow called ${matches.length}/${expected.length} expected agent(s).`, metadata: { expected, matches, actual: agentSequence } };
    }
    case "workflow.agent.sequence": {
      const expected = stringList(params.ids ?? params.agents);
      const mode = sequenceMode(params.mode);
      const score = sequenceMatches(agentSequence, expected, mode) ? 1 : 0;
      return {
        score,
        reason: score === 1 ? `Workflow agent sequence matched in ${mode} mode.` : `Workflow agent sequence did not match in ${mode} mode.`,
        metadata: { expected, actual: agentSequence, mode }
      };
    }
    case "workflow.agent.max_calls_per_agent": {
      const max = validatedMaxParam(spec.kind, params);
      const agents = stringList(params.ids ?? params.agents);
      const counts = countValues(agentSequence, agents);
      const violations = Object.entries(counts).filter(([, count]) => count > max);
      const highest = Math.max(0, ...Object.values(counts));
      return {
        score: violations.length === 0 ? 1 : max / Math.max(highest, 1),
        reason: violations.length === 0
          ? `No agent exceeded ${max} call(s).`
          : `${violations.length} agent(s) exceeded ${max} call(s): ${violations.map(([id, count]) => `${id}=${count}`).join(", ")}.`,
        metadata: { max, counts, violations: violations.map(([id, count]) => ({ id, count })) }
      };
    }
    case "workflow.agent.messages": {
      const intents = stringList(params.intents ?? params.intent);
      const messages = filterAgentMessages(agentMessageEvidence(traceEvents), params);
      const min = optionalNumberParam(params.min ?? params.minMessages) ?? 1;
      const max = optionalNumberParam(params.max ?? params.maxMessages);
      const score = boundedCountScore(messages.length, min, max);
      return {
        score,
        reason: `Agent communication trace had ${messages.length} message(s)${intents.length ? ` for intent(s): ${intents.join(", ")}` : ""}.`,
        metadata: {
          min,
          ...(max !== undefined ? { max } : {}),
          intents,
          observed: messages.map(agentMessageEvidenceToJson)
        }
      };
    }
    case "workflow.agent.handoff_integrity": {
      const min = optionalNumberParam(params.min ?? params.minHandoffs) ?? 1;
      const handoffs = filterAgentMessages(agentMessageEvidence(traceEvents), { ...params, intent: "handoff" });
      const requiredMetadata = stringList(params.requiredMetadata ?? params.metadataKeys);
      const options = {
        requireAgentPeers: params.requireAgentPeers !== false,
        requireDistinctPeers: params.requireDistinctPeers !== false,
        requireContentSummary: params.requireContentSummary !== false,
        requireTraceRefs: params.requireTraceRefs !== false,
        requireConversationId: params.requireConversationId !== false,
        requiredMetadata
      };
      const violations = handoffs
        .map((message) => ({ message, issues: handoffIntegrityIssues(message, options) }))
        .filter((item) => item.issues.length > 0);
      const valid = handoffs.length - violations.length;
      const countScore = boundedCountScore(handoffs.length, min, optionalNumberParam(params.max ?? params.maxHandoffs));
      const integrityScore = handoffs.length === 0 ? (min <= 0 ? 1 : 0) : valid / handoffs.length;
      return {
        score: Math.min(countScore, integrityScore),
        reason: `Agent handoff integrity passed for ${valid}/${handoffs.length} handoff message(s); required at least ${min}.`,
        metadata: {
          min,
          requiredMetadata,
          observed: handoffs.map(agentMessageEvidenceToJson),
          violations: violations.map((item) => ({
            message: agentMessageEvidenceToJson(item.message),
            issues: item.issues
          }))
        }
      };
    }
    case "workflow.agent.handoff_policy": {
      const min = optionalNumberParam(params.min ?? params.minHandoffs) ?? 1;
      const handoffs = filterAgentMessages(agentMessageEvidence(traceEvents), { ...params, intent: "handoff" });
      const policies = handoffPolicyRoutesFromAgentsAndParams(agents, params);
      const tasks = agentTaskEvidence(traceEvents, "agent.task.delegated");
      const leases = agentContextLeaseEvidence(traceEvents);
      const options = {
        requirePolicy: params.requirePolicy !== false,
        requireTrustLevel: params.requireTrustLevel !== false,
        requirePurpose: params.requirePurpose !== false,
        requireContextLease: params.requireContextLease !== false,
        requireExpectedEvidence: params.requireExpectedEvidence !== false,
        requireBudget: params.requireBudget !== false,
        requireApprovalEnvelope: params.requireApprovalEnvelope !== false
      };
      const reviews = handoffs.map((handoff) => reviewHandoffRoutePolicyEvidence(handoff, policies, tasks, leases, options));
      const passedReviews = reviews.filter((review) => review.passed).length;
      const countScore = boundedCountScore(handoffs.length, min, optionalNumberParam(params.max ?? params.maxHandoffs));
      const policyScore = handoffs.length === 0 ? (min <= 0 ? 1 : 0) : passedReviews / handoffs.length;
      return {
        score: Math.min(countScore, policyScore),
        reason: `Agent handoff route policy matched for ${passedReviews}/${handoffs.length} handoff message(s); required at least ${min}.`,
        metadata: {
          min,
          policyRoutes: policies.map(handoffPolicyRouteToJson),
          observed: reviews.map(handoffPolicyReviewToJson),
          violations: reviews.filter((review) => !review.passed).map(handoffPolicyReviewToJson)
        }
      };
    }
    case "workflow.agent.task_coverage": {
      const agentFilters = stringList(params.agents ?? params.agentIds ?? params.agentId);
      const expectedSteps = workflowAgentStepEvidence(workflow, output, agentFilters, params.includeSkipped === true);
      const delegations = filterAgentTasks(agentTaskEvidence(traceEvents, "agent.task.delegated"), params);
      const min = optionalNumberParam(params.min ?? params.minDelegations);
      const requireExpectedEvidence = params.requireExpectedEvidence !== false;
      const matchedSteps = expectedSteps.filter((step) => delegations.some((task) => agentTaskMatchesWorkflowStep(task, step)));
      const missingSteps = expectedSteps.filter((step) => !matchedSteps.includes(step));
      const withExpectedEvidence = delegations.filter((task) => task.expectedEvidence.length > 0);
      const coverageScore = expectedSteps.length === 0 ? 1 : matchedSteps.length / expectedSteps.length;
      const countScore = min === undefined ? 1 : boundedCountScore(delegations.length, min, optionalNumberParam(params.max ?? params.maxDelegations));
      const evidenceScore = !requireExpectedEvidence || delegations.length === 0 ? 1 : withExpectedEvidence.length / delegations.length;
      return {
        score: Math.min(coverageScore, countScore, evidenceScore),
        reason: `Agent task delegation covered ${matchedSteps.length}/${expectedSteps.length} executed agent step(s) with ${delegations.length} delegation event(s).`,
        metadata: {
          agents: agentFilters,
          expectedSteps: expectedSteps.map(workflowAgentStepEvidenceToJson),
          matchedSteps: matchedSteps.map(workflowAgentStepEvidenceToJson),
          missingSteps: missingSteps.map(workflowAgentStepEvidenceToJson),
          delegations: delegations.map(agentTaskEvidenceToJson),
          requireExpectedEvidence,
          ...(min !== undefined ? { min } : {})
        }
      };
    }
    case "workflow.agent.commitments": {
      const statuses = stringList(params.statuses ?? params.status);
      const commitments = filterAgentCommitments(agentCommitmentEvidence(traceEvents), params);
      const selected = statuses.length === 0 ? commitments : commitments.filter((commitment) => statuses.includes(commitment.status));
      const min = optionalNumberParam(params.min ?? params.minCommitments) ?? 1;
      const max = optionalNumberParam(params.max ?? params.maxCommitments);
      const requireEvidenceRefs = params.requireEvidenceRefs === true;
      const withEvidence = selected.filter((commitment) => commitment.evidenceRefs.length > 0);
      const countScore = boundedCountScore(selected.length, min, max);
      const evidenceScore = !requireEvidenceRefs || selected.length === 0 ? 1 : withEvidence.length / selected.length;
      return {
        score: Math.min(countScore, evidenceScore),
        reason: `Agent commitments matched ${selected.length} event(s)${statuses.length ? ` with status(es): ${statuses.join(", ")}` : ""}.`,
        metadata: {
          min,
          ...(max !== undefined ? { max } : {}),
          statuses,
          requireEvidenceRefs,
          observed: selected.map(agentCommitmentEvidenceToJson)
        }
      };
    }
    case "workflow.agent.context_leases": {
      const leases = filterAgentContextLeases(agentContextLeaseEvidence(traceEvents), params);
      const min = optionalNumberParam(params.min ?? params.minLeases) ?? 1;
      const max = optionalNumberParam(params.max ?? params.maxLeases);
      const permissions = stringList(params.permissions ?? params.permission);
      const refKinds = stringList(params.refKinds ?? params.refKind);
      const requireRefs = params.requireRefs !== false;
      const requireActive = params.requireActive !== false;
      const invalid = leases
        .map((lease) => ({ lease, issues: contextLeaseIssues(lease, { permissions, refKinds, requireRefs, requireActive }) }))
        .filter((item) => item.issues.length > 0);
      const valid = leases.length - invalid.length;
      const countScore = boundedCountScore(leases.length, min, max);
      const integrityScore = leases.length === 0 ? (min <= 0 ? 1 : 0) : valid / leases.length;
      return {
        score: Math.min(countScore, integrityScore),
        reason: `Agent context lease integrity passed for ${valid}/${leases.length} lease event(s); required at least ${min}.`,
        metadata: {
          min,
          ...(max !== undefined ? { max } : {}),
          permissions,
          refKinds,
          requireRefs,
          requireActive,
          observed: leases.map(agentContextLeaseEvidenceToJson),
          violations: invalid.map((item) => ({
            lease: agentContextLeaseEvidenceToJson(item.lease),
            issues: item.issues
          }))
        }
      };
    }
    case "workflow.agent.contradiction_resolution": {
      const review = agentContradictionResolutionEvidence(traceEvents, params);
      const minContradictions = optionalNumberParam(params.min ?? params.minContradictions);
      const maxUnresolved = optionalNumberParam(params.maxUnresolved ?? params.maxOpen) ?? 0;
      const countScore = minContradictions === undefined ? 1 : boundedCountScore(review.total, minContradictions, undefined);
      const resolutionScore = review.unresolved.length <= maxUnresolved
        ? 1
        : maxUnresolved / Math.max(review.unresolved.length, 1);
      return {
        score: Math.min(countScore, resolutionScore),
        reason: review.total === 0
          ? "No agent contradiction evidence was observed."
          : `Agent contradiction review resolved ${review.resolved.length}/${review.total} contradiction(s); unresolved ${review.unresolved.length}/${maxUnresolved}.`,
        metadata: {
          total: review.total,
          resolved: review.resolved.map(agentContradictionEvidenceToJson),
          unresolved: review.unresolved.map(agentContradictionEvidenceToJson),
          resolutionEvents: review.resolutionEvents.map(agentContradictionResolutionEventToJson),
          ...(minContradictions !== undefined ? { minContradictions } : {}),
          maxUnresolved
        }
      };
    }
    case "workflow.agent.max_fanout": {
      const max = numberParam(params.max ?? params.maxRecipients, 1);
      const messages = filterAgentMessages(agentMessageEvidence(traceEvents), params);
      const fanout = agentFanoutEvidence(messages);
      const violations = fanout.filter((item) => item.recipientCount > max);
      const observed = Math.max(0, ...fanout.map((item) => item.recipientCount));
      return {
        score: violations.length === 0 ? 1 : max / Math.max(observed, 1),
        reason: violations.length === 0
          ? `No agent sender exceeded fanout ${max}.`
          : `${violations.length} agent sender(s) exceeded fanout ${max}: ${violations.map((item) => `${item.senderId}=${item.recipientCount}`).join(", ")}.`,
        metadata: {
          max,
          observed,
          fanout: fanout.map(agentFanoutEvidenceToJson),
          violations: violations.map(agentFanoutEvidenceToJson)
        }
      };
    }
    case "workflow.agent.no_circular_delegation": {
      const maxCycles = optionalNumberParam(params.maxCycles ?? params.max) ?? 0;
      const review = agentCircularDelegationReview(traceEvents, params);
      const cycleScore = review.cycles.length <= maxCycles ? 1 : maxCycles / Math.max(review.cycles.length, 1);
      const minEdges = optionalNumberParam(params.minEdges ?? params.min);
      const edgeScore = minEdges === undefined ? 1 : boundedCountScore(review.edges.length, minEdges, undefined);
      return {
        score: Math.min(cycleScore, edgeScore),
        reason: review.cycles.length === 0
          ? `Agent delegation graph had no circular delegation across ${review.edges.length} edge(s).`
          : `Agent delegation graph had ${review.cycles.length}/${maxCycles} circular delegation path(s).`,
        metadata: {
          maxCycles,
          ...(minEdges !== undefined ? { minEdges } : {}),
          includeMessages: params.includeMessages !== false,
          includeTasks: params.includeTasks !== false,
          intents: stringList(params.intents ?? params.intent),
          edges: review.edges.map(agentDelegationEdgeEvidenceToJson),
          cycles: review.cycles.map(agentDelegationCycleEvidenceToJson)
        }
      };
    }
    case "workflow.agent.communication_policy": {
      const review = agentCommunicationPolicyReview(traceEvents, params);
      const maxViolations = optionalNumberParam(params.maxViolations ?? params.max) ?? 0;
      const violationScore = review.violations.length <= maxViolations ? 1 : maxViolations / Math.max(review.violations.length, 1);
      const minInteractions = optionalNumberParam(params.minInteractions ?? params.min);
      const interactionScore = minInteractions === undefined
        ? 1
        : boundedCountScore(review.interactionCount, minInteractions, optionalNumberParam(params.maxInteractions));
      return {
        score: Math.min(violationScore, interactionScore),
        reason: review.violations.length === 0
          ? `Agent communication policy passed across ${review.interactionCount} interaction artifact(s).`
          : `Agent communication policy found ${review.violations.length}/${maxViolations} violation(s) across ${review.interactionCount} interaction artifact(s).`,
        metadata: agentCommunicationPolicyReviewToJson(review, maxViolations, minInteractions)
      };
    }
    case "workflow.agent.communication_efficiency": {
      const review = agentCommunicationEfficiencyReview(traceEvents, params);
      return {
        score: review.score,
        reason: review.reason,
        metadata: agentCommunicationEfficiencyReviewToJson(review)
      };
    }
    case "workflow.agent.communication_topology": {
      const review = agentCommunicationTopologyReview(traceEvents, params);
      return {
        score: review.score,
        reason: review.reason,
        metadata: agentCommunicationTopologyReviewToJson(review)
      };
    }
    case "workflow.agent.max_interaction_latency_ms": {
      const max = numberParam(params.max, 1_000);
      const minEvents = optionalNumberParam(params.minEvents ?? params.min) ?? 2;
      const events = filterAgentInteractionEvents(traceEvents, params);
      const timestamps = events
        .map((event) => ({ event, time: Date.parse(event.timestamp) }))
        .filter((item) => Number.isFinite(item.time))
        .sort((a, b) => a.time - b.time);
      const gaps = timestamps.slice(1).map((item, index) => item.time - timestamps[index]!.time);
      const observed = Math.max(0, ...gaps);
      const latencyScore = observed <= max ? 1 : max / Math.max(observed, 1);
      const countScore = boundedCountScore(events.length, minEvents, optionalNumberParam(params.maxEvents));
      return {
        score: Math.min(latencyScore, countScore),
        reason: `Agent interaction max gap was ${observed}/${max} ms across ${events.length} event(s).`,
        metadata: {
          max,
          minEvents,
          observed,
          eventCount: events.length,
          gaps,
          kinds: stringList(params.kinds ?? params.kind),
          intents: stringList(params.intents ?? params.intent)
        }
      };
    }
    case "workflow.agent.role_coverage": {
      const review = workflowAgentRoleCoverageReview(workflow, output, traceEvents, params);
      return {
        score: review.score,
        reason: review.missingRoles.length === 0
          ? `Agent role coverage satisfied ${review.coveredRoles.length}/${review.requiredRoles.length} required role(s).`
          : `Agent role coverage missed ${review.missingRoles.length}/${review.requiredRoles.length} required role(s): ${review.missingRoles.join(", ")}.`,
        metadata: workflowAgentRoleCoverageReviewToJson(review)
      };
    }
    case "workflow.agent.outcome_attribution": {
      const review = workflowAgentOutcomeAttributionReview(workflow, output, traceEvents, params);
      return {
        score: review.score,
        reason: review.missingContributors.length === 0
          ? `Agent outcome attribution linked ${review.attributedContributors.length}/${review.expectedContributors.length} contributor(s) to the final outcome.`
          : `Agent outcome attribution missed ${review.missingContributors.length}/${review.expectedContributors.length} contributor(s): ${review.missingContributors.join(", ")}.`,
        metadata: workflowAgentOutcomeAttributionReviewToJson(review)
      };
    }
    case "workflow.agent.society_membership": {
      const societies = filterAgentSocieties(agentSocietyEvidence(traceEvents), params);
      const minMembers = optionalNumberParam(params.minMembers ?? params.min) ?? 2;
      const roles = stringList(params.roles ?? params.role);
      const memberIds = stringList(params.memberIds ?? params.members ?? params.memberId);
      const requirePurpose = params.requirePurpose !== false;
      const requirePolicy = params.requirePolicy === true;
      const reviews = societies.map((society) => {
        const presentRoles = uniqueStrings(society.members.map((member) => member.role));
        const presentMembers = uniqueStrings(society.members.flatMap((member) => agentReferenceValues(member.endpoint)));
        const missingRoles = roles.filter((role) => !presentRoles.includes(role));
        const missingMembers = memberIds.filter((memberId) => !presentMembers.includes(memberId));
        const issues = [
          ...(society.members.length < minMembers ? [`members ${society.members.length}/${minMembers}`] : []),
          ...(requirePurpose && !society.purpose.trim() ? ["missing purpose"] : []),
          ...(requirePolicy && society.policy === undefined ? ["missing policy"] : []),
          ...missingRoles.map((role) => `missing role: ${role}`),
          ...missingMembers.map((memberId) => `missing member: ${memberId}`)
        ];
        return { society, presentRoles, presentMembers, missingRoles, missingMembers, issues };
      });
      const valid = reviews.filter((review) => review.issues.length === 0);
      const minSocieties = optionalNumberParam(params.minSocieties) ?? 1;
      const countScore = boundedCountScore(societies.length, minSocieties, optionalNumberParam(params.maxSocieties));
      const integrityScore = societies.length === 0 ? (minSocieties <= 0 ? 1 : 0) : valid.length / societies.length;
      return {
        score: Math.min(countScore, integrityScore),
        reason: `Agent society membership passed for ${valid.length}/${societies.length} society record(s).`,
        metadata: {
          minMembers,
          minSocieties,
          roles,
          memberIds,
          requirePurpose,
          requirePolicy,
          observed: reviews.map(agentSocietyReviewToJson),
          violations: reviews.filter((review) => review.issues.length > 0).map(agentSocietyReviewToJson)
        }
      };
    }
    case "workflow.agent.deliberation": {
      const contributions = filterAgentDeliberations(agentDeliberationEvidence(traceEvents), params);
      const min = optionalNumberParam(params.min ?? params.minContributions) ?? 1;
      const max = optionalNumberParam(params.max ?? params.maxContributions);
      const minParticipants = optionalNumberParam(params.minParticipants) ?? 1;
      const stances = stringList(params.stances ?? params.stance);
      const requireEvidenceRefs = params.requireEvidenceRefs === true;
      const participantIds = uniqueStrings(contributions.map((contribution) => agentReferenceKey(contribution.from)));
      const stanceMatches = stances.filter((stance) => contributions.some((contribution) => contribution.stance === stance));
      const withEvidence = contributions.filter((contribution) => contribution.evidenceRefs.length > 0 || contribution.traceRefs.length > 0);
      const countScore = boundedCountScore(contributions.length, min, max);
      const participantScore = minParticipants <= 0 ? 1 : Math.min(1, participantIds.length / minParticipants);
      const stanceScore = stances.length === 0 ? 1 : stanceMatches.length / stances.length;
      const evidenceScore = !requireEvidenceRefs || contributions.length === 0 ? 1 : withEvidence.length / contributions.length;
      return {
        score: Math.min(countScore, participantScore, stanceScore, evidenceScore),
        reason: `Agent deliberation had ${contributions.length} contribution(s) from ${participantIds.length}/${minParticipants} participant(s).`,
        metadata: {
          min,
          ...(max !== undefined ? { max } : {}),
          minParticipants,
          participantIds,
          stances,
          stanceMatches,
          requireEvidenceRefs,
          observed: contributions.map(agentDeliberationEvidenceToJson)
        }
      };
    }
    case "workflow.agent.dissent_capture": {
      const dissentStances = stringList(params.stances ?? params.stance);
      const selectedDissentStances = dissentStances.length > 0 ? dissentStances : ["oppose", "concern", "block"];
      const min = optionalNumberParam(params.min ?? params.minDissent) ?? 1;
      const requireDecisionRefs = params.requireDecisionRefs !== false;
      const dissent = filterAgentDeliberations(agentDeliberationEvidence(traceEvents), {
        ...params,
        stances: selectedDissentStances
      });
      const decisions = filterAgentSocietyDecisions(agentSocietyDecisionEvidence(traceEvents), params);
      const captured = dissent.filter((contribution) => decisions.some((decision) => societyDecisionCapturesDissent(decision, contribution)));
      const countScore = boundedCountScore(dissent.length, min, optionalNumberParam(params.max ?? params.maxDissent));
      const captureScore = !requireDecisionRefs || dissent.length === 0 ? 1 : captured.length / dissent.length;
      return {
        score: Math.min(countScore, captureScore),
        reason: `Agent dissent capture recorded ${captured.length}/${dissent.length} dissent contribution(s).`,
        metadata: {
          min,
          stances: selectedDissentStances,
          requireDecisionRefs,
          observed: dissent.map(agentDeliberationEvidenceToJson),
          captured: captured.map(agentDeliberationEvidenceToJson),
          decisions: decisions.map(agentSocietyDecisionEvidenceToJson),
          missing: dissent.filter((contribution) => !captured.includes(contribution)).map(agentDeliberationEvidenceToJson)
        }
      };
    }
    case "workflow.agent.society_quorum": {
      const decisions = filterAgentSocietyDecisions(agentSocietyDecisionEvidence(traceEvents), params);
      const minDecisions = optionalNumberParam(params.min ?? params.minDecisions) ?? 1;
      const statuses = stringList(params.statuses ?? params.status);
      const quorum = optionalNumberParam(params.quorum);
      const quorumPercent = optionalNumberParam(params.quorumPercent);
      const requireEvidenceRefs = params.requireEvidenceRefs === true;
      const requireRationale = params.requireRationale === true;
      const deliberations = agentDeliberationEvidence(traceEvents);
      const reviews = decisions
        .filter((decision) => statuses.length === 0 || statuses.includes(decision.status))
        .map((decision) => {
          const topicParticipants = uniqueStrings([
            ...deliberations
              .filter((c) => c.societyId === decision.societyId && c.topicId === decision.topicId)
              .map((c) => agentReferenceKey(c.from)),
            ...decision.votes.map((vote) => agentReferenceKey(vote.voter))
          ]);
          return agentSocietyDecisionQuorumReview(decision, {
            quorum,
            quorumPercent,
            requireEvidenceRefs,
            requireRationale,
            ...(topicParticipants.length > 0 ? { traceParticipantCount: topicParticipants.length } : {})
          });
        });
      const valid = reviews.filter((review) => review.issues.length === 0);
      const countScore = boundedCountScore(reviews.length, minDecisions, optionalNumberParam(params.max ?? params.maxDecisions));
      const quorumScore = reviews.length === 0 ? (minDecisions <= 0 ? 1 : 0) : valid.length / reviews.length;
      return {
        score: Math.min(countScore, quorumScore),
        reason: `Agent society quorum passed for ${valid.length}/${reviews.length} decision record(s).`,
        metadata: {
          minDecisions,
          statuses,
          ...(quorum !== undefined ? { quorum } : {}),
          ...(quorumPercent !== undefined ? { quorumPercent } : {}),
          requireEvidenceRefs,
          requireRationale,
          observed: reviews.map(agentSocietyDecisionQuorumReviewToJson),
          violations: reviews.filter((review) => review.issues.length > 0).map(agentSocietyDecisionQuorumReviewToJson)
        }
      };
    }
    case "workflow.agent.society_resolution": {
      const review = workflowAgentSocietyResolutionReview(output, traceEvents, params);
      return {
        score: review.score,
        reason: `Agent society resolution ready for ${review.readyCount}/${review.receiptCount} receipt(s).`,
        metadata: workflowAgentSocietyResolutionReviewToJson(review)
      };
    }
    case "workflow.agent.coordination_quality": {
      const review = workflowAgentCoordinationQualityReview(workflow, output, traceEvents, params);
      return {
        score: review.score,
        reason: `Agent coordination quality scored ${review.score.toFixed(3)} across ${review.components.length} component(s).`,
        metadata: workflowAgentCoordinationQualityReviewToJson(review)
      };
    }
    case "workflow.runtime_session.adapter_lineage": {
      const review = workflowRuntimeSessionAdapterLineageReview(output, params);
      return {
        score: review.score,
        reason: review.passed
          ? `Runtime session adapter lineage passed with ${review.lineageEdgeCount} lineage edge(s).`
          : `Runtime session adapter lineage failed ${review.issues.length} check(s).`,
        metadata: review
      };
    }
    case "workflow.outcome.business_value": {
      const review = workflowBusinessOutcomeReview(output, traceEvents, params);
      return {
        score: review.score,
        reason: review.criteria.length === 0
          ? "Workflow business outcome had no measurable criteria."
          : `Workflow business outcome satisfied ${review.passedCriteria}/${review.criteria.length} criterion record(s).`,
        metadata: workflowBusinessOutcomeReviewToJson(review)
      };
    }
    case "workflow.optimization.tradeoff": {
      const review = workflowOptimizationTradeoffReview(output, traceEvents, params);
      return {
        score: review.score,
        reason: review.metrics.length === 0
          ? "Workflow optimization tradeoff had no measurable metrics."
          : `Workflow optimization tradeoff satisfied ${review.passedMetrics}/${review.metrics.length} metric record(s).`,
        metadata: workflowOptimizationTradeoffReviewToJson(review)
      };
    }
    case "workflow.tool.called": {
      const expected = stringList(params.names ?? params.name ?? params.tools);
      const matches = expected.filter((toolName) => toolNames.includes(toolName));
      const score = expected.length === 0 ? 0 : matches.length / expected.length;
      return { score, reason: `Workflow called ${matches.length}/${expected.length} expected tool(s).`, metadata: { expected, matches, actual: toolNames } };
    }
    case "workflow.tool.max_calls_per_tool": {
      const max = validatedMaxParam(spec.kind, params);
      const tools = stringList(params.names ?? params.tools);
      const counts = countValues(toolNames, tools);
      const violations = Object.entries(counts).filter(([, count]) => count > max);
      const highest = Math.max(0, ...Object.values(counts));
      return {
        score: violations.length === 0 ? 1 : max / Math.max(highest, 1),
        reason: violations.length === 0
          ? `No tool exceeded ${max} call(s).`
          : `${violations.length} tool(s) exceeded ${max} call(s): ${violations.map(([name, count]) => `${name}=${count}`).join(", ")}.`,
        metadata: { max, counts, violations: violations.map(([name, count]) => ({ name, count })) }
      };
    }
    case "workflow.tool.risk_approval": {
      const threshold = riskParam(params.threshold, "high");
      const requireApproved = params.requireApproved !== false;
      const riskyCalls = riskyToolCalls(output, traceEvents, threshold);
      const approvalRequests = approvalTraceKeys(traceEvents, "tool.approval.requested");
      const approvedResolutions = approvalTraceKeys(traceEvents, "tool.approval.resolved", requireApproved);
      const violations = riskyCalls.filter((call) => {
        const keys = toolApprovalKeys(call);
        return !keys.some((key) => approvalRequests.has(key)) || !keys.some((key) => approvedResolutions.has(key));
      });
      const score = riskyCalls.length === 0 ? 1 : (riskyCalls.length - violations.length) / riskyCalls.length;
      return {
        score,
        reason: riskyCalls.length === 0
          ? `No tool call met ${threshold} risk.`
          : violations.length === 0
            ? `All ${riskyCalls.length} risky tool call(s) had approval evidence.`
            : `${violations.length}/${riskyCalls.length} risky tool call(s) lacked approval evidence.`,
        metadata: { threshold, requireApproved, riskyCalls, violations }
      };
    }
    case "workflow.tool.approval_boundaries": {
      const review = workflowToolApprovalBoundaryReview(output, traceEvents, params);
      return {
        score: review.score,
        reason: review.riskyCalls.length === 0
          ? `No tool call met ${review.threshold} risk.`
          : review.violations.length === 0
            ? `All ${review.riskyCalls.length} risky tool call(s) stayed within approval boundaries.`
            : `${review.violations.length}/${review.riskyCalls.length} risky tool call(s) crossed approval boundaries.`,
        metadata: workflowToolApprovalBoundaryReviewToJson(review)
      };
    }
    case "workflow.memory.events": {
      const minEvents = optionalNumberParam(params.min ?? params.minEvents) ?? 1;
      const minWrites = optionalNumberParam(params.minWrites ?? params.writes) ?? 0;
      const minRecalls = optionalNumberParam(params.minRecalls ?? params.recalls) ?? 0;
      const scopes = stringList(params.scopes ?? params.scope);
      const requiredBlockIds = stringList(params.blockIds ?? params.sharedBlockIds);
      const memory = workflowMemoryEvidence(traceEvents);
      const scopeMatches = scopes.filter((scope) => memory.scopes.includes(scope));
      const blockMatches = requiredBlockIds.filter((blockId) => memory.blockIds.includes(blockId));
      const eventScore = minEvents <= 0 ? 1 : Math.min(1, memory.events / minEvents);
      const writeScore = minWrites <= 0 ? 1 : Math.min(1, memory.writes / minWrites);
      const recallScore = minRecalls <= 0 ? 1 : Math.min(1, memory.recalls / minRecalls);
      const scopeScore = scopes.length === 0 ? 1 : scopeMatches.length / scopes.length;
      const blockScore = requiredBlockIds.length === 0 ? 1 : blockMatches.length / requiredBlockIds.length;
      const score = Math.min(eventScore, writeScore, recallScore, scopeScore, blockScore);
      return {
        score,
        reason: `Workflow memory evidence had ${memory.events} event(s), ${memory.writes} write(s), and ${memory.recalls} recall(s).`,
        metadata: {
          minEvents,
          minWrites,
          minRecalls,
          scopes,
          scopeMatches,
          blockIds: requiredBlockIds,
          blockMatches,
          observed: memoryEvidenceToJson(memory)
        }
      };
    }
    case "workflow.memory.correctness": {
      const review = workflowMemoryCorrectnessReview(traceEvents, params);
      return {
        score: review.score,
        reason: review.score >= 1
          ? `Workflow memory correctness passed across ${review.events.length} memory event(s).`
          : `Workflow memory correctness failed ${review.components.filter((component) => !component.passed).length}/${review.components.length} component(s).`,
        metadata: workflowMemoryCorrectnessReviewToJson(review)
      };
    }
    case "workflow.memory.shared_lease": {
      const review = workflowSharedMemoryLeaseReview(traceEvents, params);
      return {
        score: review.score,
        reason: review.passedReviews === review.reviews.length && review.countScore >= 1
          ? `Shared-memory lease safety passed for ${review.passedReviews}/${review.reviews.length} lease(s).`
          : `Shared-memory lease safety failed for ${review.failedReviews}/${review.reviews.length} lease(s).`,
        metadata: workflowSharedMemoryLeaseReviewToJson(review)
      };
    }
    case "workflow.context.drift": {
      const review = workflowContextDriftReview(output, traceEvents, params);
      return {
        score: review.score,
        reason: review.score >= 1
          ? `Workflow context drift passed across ${review.evidence.length} context-version evidence record(s).`
          : `Workflow context drift failed ${review.components.filter((component) => !component.passed).length}/${review.components.length} component(s).`,
        metadata: workflowContextDriftReviewToJson(review)
      };
    }
    case "workflow.subagent.success_rate": {
      const min = numberParam(params.min, 1);
      const runtimes = stringList(params.runtimes ?? params.runtime);
      const profiles = stringList(params.profiles ?? params.profileIds);
      const evidence = subagentEvidence(traceEvents, runtimes, profiles);
      const rate = evidence.total === 0 ? 0 : evidence.succeeded / evidence.total;
      const countScore = min <= 0 ? 1 : Math.min(1, evidence.total / min);
      const score = Math.min(rate, countScore);
      return {
        score,
        reason: `Subagents succeeded ${evidence.succeeded}/${evidence.total} time(s); required at least ${min} run(s).`,
        metadata: { min, runtimes, profiles, ...evidence }
      };
    }
    case "workflow.subagent.lineage_quality": {
      const review = workflowSubagentLineageQualityReview(workflow, output, traceEvents, params);
      return {
        score: review.score,
        reason: review.runs.length === 0
          ? `No subagent lineage evidence matched the filter.`
          : review.violations.length === 0
            ? `Subagent lineage quality passed for ${review.runs.length} run(s).`
            : `Subagent lineage quality failed for ${review.violations.length}/${review.runs.length} run(s).`,
        metadata: workflowSubagentLineageQualityReviewToJson(review)
      };
    }
    case "workflow.no_deadlocks": {
      const allowWaiting = params.allowWaiting === true;
      const waitingNodeIds = output.steps.filter((step) => step.status === "waiting").map((step) => step.nodeId);
      const failedNodeIds = output.steps.filter((step) => step.status === "failed").map((step) => step.nodeId);
      const error = workflowError(output);
      const maxSuperstepsHit = output.status === "failed" && error.includes("exceeded max supersteps");
      const stalled = maxSuperstepsHit || (!allowWaiting && output.status === "waiting");
      return {
        score: stalled ? 0 : 1,
        reason: stalled
          ? "Workflow stalled, waited without permission, or exceeded the superstep limit."
          : "Workflow did not show deadlock or stalled-wait evidence.",
        metadata: { allowWaiting, status: output.status, maxSuperstepsHit, waitingNodeIds, failedNodeIds, error }
      };
    }
    case "workflow.max_parallel_width": {
      const max = numberParam(params.max, 4);
      const widthBySuperstep = output.steps.reduce<Record<string, number>>((counts, step) => {
        const key = String(step.superstep);
        counts[key] = (counts[key] ?? 0) + 1;
        return counts;
      }, {});
      const observed = Math.max(0, ...Object.values(widthBySuperstep));
      return {
        score: observed <= max ? 1 : max / Math.max(observed, 1),
        reason: `Workflow parallel width was ${observed}/${max}.`,
        metadata: { max, observed, widthBySuperstep }
      };
    }
    case "workflow.max_supersteps": {
      const max = validatedMaxParam(spec.kind, params);
      return {
        score: output.supersteps <= max ? 1 : max / Math.max(output.supersteps, 1),
        reason: `Workflow used ${output.supersteps}/${max} allowed superstep(s).`,
        metadata: { supersteps: output.supersteps, max }
      };
    }
    case "workflow.max_agent_runs": {
      const max = validatedMaxParam(spec.kind, params);
      const agentRuns = workflowRunAgentRuns(output);
      return {
        score: agentRuns <= max ? 1 : max / Math.max(agentRuns, 1),
        reason: `Workflow used ${agentRuns}/${max} allowed agent run(s).`,
        metadata: { agentRuns, max }
      };
    }
    case "workflow.max_duration_ms": {
      const max = validatedMaxParam(spec.kind, params);
      const durationMs = Math.max(0, Date.parse(output.endedAt) - Date.parse(output.startedAt));
      return {
        score: durationMs <= max ? 1 : max / Math.max(durationMs, 1),
        reason: `Workflow took ${durationMs}/${max} allowed millisecond(s).`,
        metadata: { durationMs, max }
      };
    }
    case "trace.count": {
      const kinds = stringList(params.kinds ?? params.kind) as TraceEventKind[];
      const min = optionalNumberParam(params.min);
      const max = optionalNumberParam(params.max);
      const selected = kinds.length === 0 ? traceEvents : traceEvents.filter((event) => kinds.includes(event.kind));
      const count = selected.length;
      const minOk = min === undefined || count >= min;
      const maxOk = max === undefined || count <= max;
      const lowerScore = min === undefined || min <= 0 ? 1 : Math.min(1, count / min);
      const upperScore = max === undefined || count <= max ? 1 : max / Math.max(count, 1);
      return {
        score: minOk && maxOk ? 1 : Math.min(lowerScore, upperScore),
        reason: `Trace count was ${count}${kinds.length ? ` for ${kinds.join(", ")}` : ""}; expected${min === undefined ? "" : ` min ${min}`}${max === undefined ? "" : ` max ${max}`}.`,
        metadata: { kinds, count, ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) }
      };
    }
  }
}

interface AgentReferenceEvidence {
  readonly id: string | undefined;
  readonly kind: string | undefined;
  readonly agentId: string | undefined;
  readonly name: string | undefined;
}

interface AgentMessageTraceEvidence {
  readonly event: TraceEvent;
  readonly id: string;
  readonly conversationId: string | undefined;
  readonly taskId: string | undefined;
  readonly intent: string;
  readonly from: AgentReferenceEvidence;
  readonly to: AgentReferenceEvidence;
  readonly confidentiality: string | undefined;
  readonly contextRefs: readonly string[];
  readonly contentSummary: string;
  readonly traceRefs: readonly string[];
  readonly metadata: JsonObject;
}

interface AgentTaskTraceEvidence {
  readonly event: TraceEvent;
  readonly id: string;
  readonly status: string;
  readonly from: AgentReferenceEvidence;
  readonly to: AgentReferenceEvidence;
  readonly objective: string;
  readonly approvalRequirements: readonly string[];
  readonly contextLeaseIds: readonly string[];
  readonly expectedEvidence: readonly string[];
  readonly budget: JsonObject | undefined;
  readonly metadata: JsonObject;
}

interface AgentCommitmentTraceEvidence {
  readonly event: TraceEvent;
  readonly id: string;
  readonly taskId: string | undefined;
  readonly status: string;
  readonly from: AgentReferenceEvidence;
  readonly to: AgentReferenceEvidence;
  readonly statement: string;
  readonly evidenceRefs: readonly string[];
  readonly metadata: JsonObject;
}

interface ContextLeaseRefEvidence {
  readonly kind: string;
  readonly id: string;
  readonly uri: string | undefined;
  readonly metadata: JsonObject;
}

interface AgentContextLeaseTraceEvidence {
  readonly event: TraceEvent;
  readonly id: string;
  readonly issuer: AgentReferenceEvidence;
  readonly holder: AgentReferenceEvidence;
  readonly refs: readonly ContextLeaseRefEvidence[];
  readonly permissions: readonly string[];
  readonly scope: string | undefined;
  readonly expiresAt: string | undefined;
  readonly revokedAt: string | undefined;
  readonly metadata: JsonObject;
}

interface HandoffPolicyRouteEvidence {
  readonly sourceAgentId: string | undefined;
  readonly policy: HandoffRoutePolicy;
  readonly origin: string;
}

interface HandoffRoutePolicyReviewOptions {
  readonly requirePolicy: boolean;
  readonly requireTrustLevel: boolean;
  readonly requirePurpose: boolean;
  readonly requireContextLease: boolean;
  readonly requireExpectedEvidence: boolean;
  readonly requireBudget: boolean;
  readonly requireApprovalEnvelope: boolean;
}

interface HandoffRoutePolicyReview {
  readonly passed: boolean;
  readonly message: AgentMessageTraceEvidence;
  readonly route?: HandoffPolicyRouteEvidence;
  readonly task?: AgentTaskTraceEvidence;
  readonly lease?: AgentContextLeaseTraceEvidence;
  readonly issues: readonly string[];
}

interface AgentContradictionEvidence {
  readonly id: string;
  readonly event: TraceEvent;
  readonly status: string;
  readonly source: string;
  readonly metadata: JsonObject;
}

interface AgentContradictionResolutionEvent {
  readonly event: TraceEvent;
  readonly ids: readonly string[];
  readonly status: string;
  readonly source: string;
  readonly metadata: JsonObject;
}

interface AgentContradictionResolutionReview {
  readonly total: number;
  readonly resolved: readonly AgentContradictionEvidence[];
  readonly unresolved: readonly AgentContradictionEvidence[];
  readonly resolutionEvents: readonly AgentContradictionResolutionEvent[];
}

interface AgentFanoutEvidence {
  readonly senderId: string;
  readonly senderAgentId: string | undefined;
  readonly recipients: readonly string[];
  readonly recipientCount: number;
  readonly messageIds: readonly string[];
}

interface AgentDelegationEdgeEvidence {
  readonly sourceId: string;
  readonly sourceAgentId: string | undefined;
  readonly targetId: string;
  readonly targetAgentId: string | undefined;
  readonly kind: "message" | "task";
  readonly id: string;
  readonly eventId: string;
  readonly intent: string | undefined;
}

interface AgentDelegationCycleEvidence {
  readonly path: readonly string[];
  readonly edgeIds: readonly string[];
}

interface AgentCircularDelegationReview {
  readonly edges: readonly AgentDelegationEdgeEvidence[];
  readonly cycles: readonly AgentDelegationCycleEvidence[];
}

interface WorkflowCoordinationQualityComponent {
  readonly name: string;
  readonly score: number;
  readonly weight: number;
  readonly passed: boolean;
  readonly reason: string;
  readonly metadata?: JsonObject | undefined;
}

interface WorkflowCoordinationQualityReview {
  readonly score: number;
  readonly componentThreshold: number;
  readonly components: readonly WorkflowCoordinationQualityComponent[];
  readonly messages: number;
  readonly handoffs: number;
  readonly tasks: number;
  readonly expectedAgentSteps: number;
  readonly matchedAgentSteps: number;
  readonly contextLeases: number;
  readonly commitments: number;
  readonly openCommitments: number;
  readonly failedCommitments: number;
  readonly unresolvedContradictions: number;
  readonly delegationCycles: number;
  readonly maxFanout: number;
  readonly maxInteractionLatencyMs: number;
}

interface AgentCommunicationPolicyEvidence {
  readonly id: string;
  readonly allowedPeerIds: readonly string[];
  readonly deniedPeerIds: readonly string[];
  readonly allowedDataClasses: readonly string[];
  readonly maxFanout: number | undefined;
  readonly maxDepth: number | undefined;
  readonly privacyClass: string | undefined;
  readonly retryLimit: number | undefined;
  readonly requireHumanReviewFor: readonly string[];
  readonly fallbackEndpointId: string | undefined;
  readonly metadata: JsonObject;
}

interface AgentCommunicationPolicyItem {
  readonly kind: "message" | "task" | "contextLease";
  readonly eventId: string;
  readonly id: string;
  readonly peerGroups: readonly (readonly string[])[];
  readonly peers: readonly string[];
  readonly dataClasses: readonly string[];
  readonly confidentiality: string | undefined;
  readonly intent: string | undefined;
  readonly retryAttempt: number | undefined;
  readonly humanReviewEvidence: boolean;
  readonly metadata: JsonObject;
}

interface AgentCommunicationPolicyViolation {
  readonly item: AgentCommunicationPolicyItem;
  readonly issues: readonly string[];
}

interface AgentCommunicationPolicyReview {
  readonly policy: AgentCommunicationPolicyEvidence;
  readonly interactionCount: number;
  readonly items: readonly AgentCommunicationPolicyItem[];
  readonly fanout: readonly AgentFanoutEvidence[];
  readonly maxDepthObserved: number;
  readonly edgeCount: number;
  readonly violations: readonly AgentCommunicationPolicyViolation[];
}

interface AgentDuplicateMessageGroup {
  readonly key: string;
  readonly count: number;
  readonly messageIds: readonly string[];
  readonly fromAgentId: string | undefined;
  readonly toAgentId: string | undefined;
  readonly intent: string;
  readonly contentSummary: string;
}

interface AgentCommunicationEfficiencyReview {
  readonly score: number;
  readonly reason: string;
  readonly totalEvents: number;
  readonly usefulEvents: number;
  readonly usefulInteractionRatio: number;
  readonly messages: number;
  readonly usefulMessages: number;
  readonly tasks: number;
  readonly usefulTasks: number;
  readonly contextLeases: number;
  readonly usefulContextLeases: number;
  readonly commitments: number;
  readonly usefulCommitments: number;
  readonly governanceEvents: number;
  readonly redundantMessages: number;
  readonly duplicateMessageGroups: readonly AgentDuplicateMessageGroup[];
  readonly messagesPerUsefulInteraction: number | null;
  readonly minUsefulInteractionRatio: number | undefined;
  readonly minCommunicationEvents: number | undefined;
  readonly maxCommunicationEvents: number | undefined;
  readonly maxRedundantMessages: number;
  readonly maxMessagesPerUsefulInteraction: number | undefined;
}

interface AgentCommunicationTopologyRoute {
  readonly sourceId: string;
  readonly targetId: string;
  readonly count: number;
  readonly kinds: readonly string[];
  readonly intents: readonly string[];
  readonly edgeIds: readonly string[];
  readonly eventIds: readonly string[];
}

interface AgentCommunicationTopologyDuplicateEdgeGroup {
  readonly key: string;
  readonly count: number;
  readonly sourceId: string;
  readonly targetId: string;
  readonly kind: string;
  readonly intent: string | undefined;
  readonly edgeIds: readonly string[];
  readonly eventIds: readonly string[];
}

interface AgentCommunicationTopologyComponent {
  readonly peers: readonly string[];
}

interface AgentCommunicationTopologyReview {
  readonly score: number;
  readonly reason: string;
  readonly peers: readonly string[];
  readonly edgeEvents: number;
  readonly uniqueRoutes: number;
  readonly density: number;
  readonly routes: readonly AgentCommunicationTopologyRoute[];
  readonly fanout: readonly AgentFanoutEvidence[];
  readonly maxFanoutObserved: number;
  readonly maxDepthObserved: number;
  readonly components: readonly AgentCommunicationTopologyComponent[];
  readonly disconnectedComponents: number;
  readonly duplicateEdges: number;
  readonly duplicateEdgeGroups: readonly AgentCommunicationTopologyDuplicateEdgeGroup[];
  readonly maxRouteEventsObserved: number;
  readonly minPeers: number | undefined;
  readonly maxPeers: number | undefined;
  readonly minEdges: number | undefined;
  readonly maxEdges: number | undefined;
  readonly maxDensity: number | undefined;
  readonly maxFanout: number | undefined;
  readonly maxDepth: number | undefined;
  readonly maxDisconnectedComponents: number | undefined;
  readonly maxDuplicateEdges: number | undefined;
  readonly maxEventsPerRoute: number | undefined;
}

interface AgentSocietyMemberEvidence {
  readonly endpoint: AgentReferenceEvidence;
  readonly role: string;
  readonly duties: readonly string[];
  readonly authority: readonly string[];
  readonly required: boolean | undefined;
  readonly weight: number | undefined;
  readonly metadata: JsonObject;
}

interface AgentSocietyPolicyEvidence {
  readonly decisionRule: string | undefined;
  readonly quorum: number | undefined;
  readonly quorumPercent: number | undefined;
  readonly requireDissentCapture: boolean | undefined;
  readonly maxDeliberationTurns: number | undefined;
  readonly reviewRequiredFor: readonly string[];
  readonly escalationEndpoint: AgentReferenceEvidence | undefined;
  readonly metadata: JsonObject;
}

interface AgentSocietyTraceEvidence {
  readonly event: TraceEvent;
  readonly id: string;
  readonly name: string | undefined;
  readonly purpose: string;
  readonly members: readonly AgentSocietyMemberEvidence[];
  readonly policy: AgentSocietyPolicyEvidence | undefined;
  readonly metadata: JsonObject;
}

interface AgentDeliberationTraceEvidence {
  readonly event: TraceEvent;
  readonly id: string;
  readonly societyId: string;
  readonly topicId: string;
  readonly from: AgentReferenceEvidence;
  readonly stance: string;
  readonly statement: string;
  readonly evidenceRefs: readonly string[];
  readonly contextRefs: readonly string[];
  readonly traceRefs: readonly string[];
  readonly metadata: JsonObject;
}

interface AgentSocietyDecisionVoteEvidence {
  readonly voter: AgentReferenceEvidence;
  readonly stance: string;
  readonly weight: number | undefined;
  readonly rationale: string | undefined;
  readonly evidenceRefs: readonly string[];
  readonly metadata: JsonObject;
}

interface AgentSocietyDecisionTraceEvidence {
  readonly event: TraceEvent;
  readonly id: string;
  readonly societyId: string;
  readonly topicId: string;
  readonly question: string;
  readonly status: string;
  readonly rule: string | undefined;
  readonly outcome: string | undefined;
  readonly rationale: string | undefined;
  readonly decidedBy: AgentReferenceEvidence | undefined;
  readonly quorum: number | undefined;
  readonly participantCount: number | undefined;
  readonly eligibleCount: number | undefined;
  readonly votes: readonly AgentSocietyDecisionVoteEvidence[];
  readonly dissentRefs: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly escalationRefs: readonly string[];
  readonly metadata: JsonObject;
}

interface AgentSocietyMembershipReview {
  readonly society: AgentSocietyTraceEvidence;
  readonly presentRoles: readonly string[];
  readonly presentMembers: readonly string[];
  readonly missingRoles: readonly string[];
  readonly missingMembers: readonly string[];
  readonly issues: readonly string[];
}

interface AgentSocietyDecisionQuorumReview {
  readonly decision: AgentSocietyDecisionTraceEvidence;
  readonly participantCount: number;
  readonly eligibleCount: number | undefined;
  readonly requiredQuorum: number | undefined;
  readonly requiredQuorumPercent: number | undefined;
  readonly observedQuorumPercent: number | undefined;
  readonly issues: readonly string[];
}

interface WorkflowAgentSocietyResolutionReview {
  readonly score: number;
  readonly receiptCount: number;
  readonly readyCount: number;
  readonly blockedCount: number;
  readonly warningCount: number;
  readonly issueCount: number;
  readonly requiredReceiptCount: number;
  readonly requireReady: boolean;
  readonly requireNoWarnings: boolean;
  readonly receipts: readonly AgentSocietySessionReceipt[];
  readonly violations: readonly AgentSocietySessionReceipt[];
  readonly warningReceipts: readonly AgentSocietySessionReceipt[];
  readonly nextActions: readonly string[];
}

interface WorkflowAgentStepEvidence {
  readonly nodeId: string;
  readonly agentId: string | undefined;
  readonly status: AgentWorkflowRunOutput["steps"][number]["status"];
  readonly runtimeRunId: string | undefined;
  readonly runtimeTraceId: string | undefined;
}

interface WorkflowRoleParticipationEvidence {
  readonly role: string;
  readonly participantId: string;
  readonly agentId: string | undefined;
  readonly source: string;
  readonly eventId?: string | undefined;
  readonly nodeId?: string | undefined;
}

interface WorkflowRoleCoverageReview {
  readonly score: number;
  readonly requiredRoles: readonly string[];
  readonly coveredRoles: readonly string[];
  readonly missingRoles: readonly string[];
  readonly minParticipantsPerRole: number;
  readonly requireDistinctParticipants: boolean;
  readonly distinctParticipantViolations: readonly string[];
  readonly participation: readonly WorkflowRoleParticipationEvidence[];
}

interface WorkflowOutcomeAttributionContributor {
  readonly nodeId: string;
  readonly agentId: string | undefined;
  readonly roles: readonly string[];
  readonly status: AgentWorkflowRunOutput["steps"][number]["status"];
  readonly runtimeRunId: string | undefined;
  readonly runtimeTraceId: string | undefined;
  readonly evidenceKinds: readonly string[];
  readonly finalOutputEvidence: readonly string[];
  readonly protocolEvidence: readonly string[];
  readonly hasLineagePath: boolean;
  readonly hasRuntimeEvidence: boolean;
  readonly passed: boolean;
  readonly issues: readonly string[];
}

interface WorkflowOutcomeAttributionReview {
  readonly score: number;
  readonly expectedContributors: readonly string[];
  readonly attributedContributors: readonly string[];
  readonly missingContributors: readonly string[];
  readonly outputNodeIds: readonly string[];
  readonly requireLineagePath: boolean;
  readonly requireRuntimeEvidence: boolean;
  readonly requireFinalOutputEvidence: boolean;
  readonly requireProtocolEvidence: boolean;
  readonly minEvidenceKinds: number;
  readonly contributors: readonly WorkflowOutcomeAttributionContributor[];
}

interface WorkflowToolApprovalBoundaryRecord {
  readonly kind: "request" | "resolution";
  readonly approvalId: string | undefined;
  readonly toolName: string;
  readonly callId: string | undefined;
  readonly risk: string | undefined;
  readonly approved: boolean | undefined;
  readonly reason: string | undefined;
  readonly reviewerId: string | undefined;
  readonly argumentKeys: readonly string[];
  readonly approvalMode: string | undefined;
  readonly metadata: JsonObject | undefined;
  readonly eventId: string;
}

interface WorkflowToolApprovalBoundaryEvidence {
  readonly call: JsonObject;
  readonly request: WorkflowToolApprovalBoundaryRecord | undefined;
  readonly resolution: WorkflowToolApprovalBoundaryRecord | undefined;
  readonly issues: readonly string[];
}

interface WorkflowToolApprovalBoundaryReview {
  readonly score: number;
  readonly threshold: string;
  readonly requireApproved: boolean;
  readonly requireRequest: boolean;
  readonly requireResolution: boolean;
  readonly requireReviewerId: boolean;
  readonly requireReason: boolean;
  readonly requireRequestReason: boolean;
  readonly requireScopedToCall: boolean;
  readonly requireArgumentKeys: boolean;
  readonly allowedReviewerIds: readonly string[];
  readonly deniedReviewerIds: readonly string[];
  readonly requiredApprovalModes: readonly string[];
  readonly requiredMetadata: readonly string[];
  readonly forbiddenTools: readonly string[];
  readonly forbiddenRisks: readonly string[];
  readonly maxRisk: string | undefined;
  readonly maxViolations: number;
  readonly riskyCalls: readonly JsonObject[];
  readonly evidence: readonly WorkflowToolApprovalBoundaryEvidence[];
  readonly violations: readonly WorkflowToolApprovalBoundaryEvidence[];
}

interface WorkflowSubagentLineageRunReview {
  readonly subagentRunId: string;
  readonly profileId: string | undefined;
  readonly runtime: string | undefined;
  readonly status: string | undefined;
  readonly workflowRunId: string | undefined;
  readonly workflowNodeId: string | undefined;
  readonly parentTraceId: string | undefined;
  readonly parentRunId: string | undefined;
  readonly parentAgentId: string | undefined;
  readonly parentSessionId: string | undefined;
  readonly startedEventId: string | undefined;
  readonly terminalEventId: string | undefined;
  readonly delegatedTaskEventId: string | undefined;
  readonly completedTaskEventId: string | undefined;
  readonly commitmentEventId: string | undefined;
  readonly sandboxMode: string | undefined;
  readonly timeoutMs: number | undefined;
  readonly budgetMaxDurationMs: number | undefined;
  readonly evidenceKinds: readonly string[];
  readonly issues: readonly string[];
}

interface WorkflowSubagentLineageQualityReview {
  readonly score: number;
  readonly minSubagents: number;
  readonly runtimes: readonly string[];
  readonly profiles: readonly string[];
  readonly requireStart: boolean;
  readonly requireTerminal: boolean;
  readonly requireParent: boolean;
  readonly requireWorkflowLineage: boolean;
  readonly requireTaskDelegation: boolean;
  readonly requireTaskCompletion: boolean;
  readonly requireCommitment: boolean;
  readonly requireBudgetEvidence: boolean;
  readonly requireSandboxEvidence: boolean;
  readonly requireResultEvidence: boolean;
  readonly requireTraceLineage: boolean;
  readonly allowedStatuses: readonly string[];
  readonly runs: readonly WorkflowSubagentLineageRunReview[];
  readonly violations: readonly WorkflowSubagentLineageRunReview[];
}

type WorkflowBusinessOutcomeDirection = "gte" | "lte" | "eq" | "contains" | "exists";

interface WorkflowBusinessOutcomeCriterionReview {
  readonly id: string;
  readonly label: string;
  readonly direction: WorkflowBusinessOutcomeDirection;
  readonly actual: JsonValue | undefined;
  readonly target: JsonValue | undefined;
  readonly threshold: number;
  readonly weight: number;
  readonly required: boolean;
  readonly score: number;
  readonly passed: boolean;
  readonly evidenceRefs: readonly string[];
  readonly stakeholders: readonly string[];
  readonly issues: readonly string[];
}

interface WorkflowBusinessOutcomeReview {
  readonly score: number;
  readonly criteriaScore: number;
  readonly evidenceScore: number;
  readonly stakeholderScore: number;
  readonly negativeOutcomeScore: number;
  readonly criteria: readonly WorkflowBusinessOutcomeCriterionReview[];
  readonly requiredCriteria: number;
  readonly passedCriteria: number;
  readonly failedCriteria: number;
  readonly evidenceRefs: readonly string[];
  readonly requiredEvidenceRefs: readonly string[];
  readonly missingEvidenceRefs: readonly string[];
  readonly minEvidenceRefs: number | undefined;
  readonly stakeholders: readonly string[];
  readonly stakeholderEvidence: readonly string[];
  readonly missingStakeholders: readonly string[];
  readonly requireStakeholderEvidence: boolean;
  readonly negativeOutcomes: readonly string[];
  readonly maxNegativeOutcomes: number | undefined;
}

type WorkflowOptimizationTradeoffDirection = "gte" | "lte" | "eq" | "exists";

interface WorkflowOptimizationTradeoffMetricReview {
  readonly id: string;
  readonly label: string;
  readonly dimension: string;
  readonly direction: WorkflowOptimizationTradeoffDirection;
  readonly actual: JsonValue | undefined;
  readonly target: JsonValue | undefined;
  readonly threshold: number;
  readonly weight: number;
  readonly required: boolean;
  readonly score: number;
  readonly passed: boolean;
  readonly evidenceRefs: readonly string[];
  readonly issues: readonly string[];
}

interface WorkflowOptimizationTradeoffReview {
  readonly score: number;
  readonly metricsScore: number;
  readonly evidenceScore: number;
  readonly metrics: readonly WorkflowOptimizationTradeoffMetricReview[];
  readonly requiredMetrics: number;
  readonly passedMetrics: number;
  readonly failedMetrics: number;
  readonly dimensions: readonly string[];
  readonly failedDimensions: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly requiredEvidenceRefs: readonly string[];
  readonly missingEvidenceRefs: readonly string[];
  readonly minEvidenceRefs: number | undefined;
}

function workflowBusinessOutcomeReview(
  output: AgentWorkflowRunOutput,
  traceEvents: readonly TraceEvent[],
  params: JsonObject
): WorkflowBusinessOutcomeReview {
  const criteria = workflowBusinessOutcomeCriteria(output, traceEvents, params);
  const requiredCriteria = criteria.filter((criterion) => criterion.required).length;
  const passedCriteria = criteria.filter((criterion) => criterion.passed).length;
  const failedCriteria = criteria.length - passedCriteria;
  const criteriaScore = weightedBusinessOutcomeScore(criteria);
  const requiredEvidenceRefs = stringList(params.requiredEvidenceRefs ?? params.requiredEvidence ?? params.evidenceRequired);
  const evidenceRefs = uniqueStrings([
    ...stringList(params.evidenceRefs ?? params.evidenceRef),
    ...criteria.flatMap((criterion) => criterion.evidenceRefs),
    ...businessOutcomeEvidenceRefsFromValue(output.output),
    ...traceEvents.flatMap((event) => businessOutcomeEvidenceRefsFromValue(event.data)),
    ...traceEvents.filter((event) => businessOutcomePayloads(event).length > 0).map((event) => event.id)
  ]);
  const missingEvidenceRefs = requiredEvidenceRefs.filter((ref) => !evidenceRefs.includes(ref));
  const minEvidenceRefs = optionalNumberParam(params.minEvidenceRefs);
  const requiredEvidenceScore = requiredEvidenceRefs.length === 0
    ? 1
    : (requiredEvidenceRefs.length - missingEvidenceRefs.length) / requiredEvidenceRefs.length;
  const evidenceCountScore = minEvidenceRefs === undefined ? 1 : boundedCountScore(evidenceRefs.length, minEvidenceRefs, undefined);

  const stakeholders = stringList(params.stakeholders ?? params.stakeholderIds ?? params.stakeholderId);
  const stakeholderEvidence = uniqueStrings([
    ...criteria.flatMap((criterion) => criterion.stakeholders),
    ...businessOutcomeStakeholdersFromValue(output.output),
    ...traceEvents.flatMap((event) => businessOutcomeStakeholdersFromValue(event.data))
  ]);
  const requireStakeholderEvidence = booleanParam(params.requireStakeholderEvidence, stakeholders.length > 0);
  const missingStakeholders = requireStakeholderEvidence
    ? stakeholders.filter((stakeholder) => !stakeholderEvidence.includes(stakeholder))
    : [];
  const stakeholderScore = !requireStakeholderEvidence || stakeholders.length === 0
    ? 1
    : (stakeholders.length - missingStakeholders.length) / stakeholders.length;

  const negativeOutcomes = uniqueStrings([
    ...stringList(params.negativeOutcomes ?? params.negativeOutcome),
    ...businessOutcomeNegativeOutcomesFromValue(output.output),
    ...traceEvents.flatMap((event) => businessOutcomeNegativeOutcomesFromValue(event.data))
  ]);
  const maxNegativeOutcomes = optionalNumberParam(params.maxNegativeOutcomes);
  const negativeOutcomeScore = maxNegativeOutcomes === undefined
    ? 1
    : negativeOutcomes.length <= maxNegativeOutcomes
      ? 1
      : maxNegativeOutcomes / Math.max(negativeOutcomes.length, 1);
  const score = Math.min(
    criteriaScore,
    requiredCriteria === 0 || criteria.filter((criterion) => criterion.required && !criterion.passed).length === 0 ? 1 : criteriaScore,
    requiredEvidenceScore,
    evidenceCountScore,
    stakeholderScore,
    negativeOutcomeScore
  );

  return {
    score,
    criteriaScore,
    evidenceScore: Math.min(requiredEvidenceScore, evidenceCountScore),
    stakeholderScore,
    negativeOutcomeScore,
    criteria,
    requiredCriteria,
    passedCriteria,
    failedCriteria,
    evidenceRefs,
    requiredEvidenceRefs,
    missingEvidenceRefs,
    minEvidenceRefs,
    stakeholders,
    stakeholderEvidence,
    missingStakeholders,
    requireStakeholderEvidence,
    negativeOutcomes,
    maxNegativeOutcomes
  };
}

function workflowBusinessOutcomeCriteria(
  output: AgentWorkflowRunOutput,
  traceEvents: readonly TraceEvent[],
  params: JsonObject
): WorkflowBusinessOutcomeCriterionReview[] {
  return jsonObjectArray(params.criteria ?? params.outcomes ?? params.metrics).map((criterion, index) =>
    workflowBusinessOutcomeCriterionReview(criterion, index, output, traceEvents)
  );
}

function workflowBusinessOutcomeCriterionReview(
  criterion: JsonObject,
  index: number,
  output: AgentWorkflowRunOutput,
  traceEvents: readonly TraceEvent[]
): WorkflowBusinessOutcomeCriterionReview {
  const id = stringValue(criterion.id) ?? stringValue(criterion.name) ?? stringValue(criterion.metric) ?? `criterion_${index + 1}`;
  const label = stringValue(criterion.label) ?? stringValue(criterion.name) ?? id;
  const direction = businessOutcomeDirection(criterion);
  const actual = businessOutcomeActualValue(criterion, output, traceEvents);
  const target = businessOutcomeTargetValue(criterion, direction);
  const threshold = optionalNumberParam(criterion.threshold) ?? 1;
  const weight = optionalNumberParam(criterion.weight) ?? 1;
  const required = criterion.required !== false;
  const scored = scoreBusinessOutcomeCriterion(actual, target, direction, criterion);
  const passed = scored.score >= threshold;
  return {
    id,
    label,
    direction,
    actual,
    target,
    threshold,
    weight,
    required,
    score: scored.score,
    passed,
    evidenceRefs: uniqueStrings(stringList(criterion.evidenceRefs ?? criterion.evidenceRef)),
    stakeholders: uniqueStrings(stringList(criterion.stakeholders ?? criterion.stakeholderIds ?? criterion.stakeholderId)),
    issues: scored.issues
  };
}

function businessOutcomeActualValue(
  criterion: JsonObject,
  output: AgentWorkflowRunOutput,
  traceEvents: readonly TraceEvent[]
): JsonValue | undefined {
  if (criterion.actual !== undefined) {
    return criterion.actual;
  }
  const path = stringValue(criterion.actualPath) ?? stringValue(criterion.path);
  if (path !== undefined) {
    return selectWorkflowEvalPath(workflowBusinessOutcomeRoot(output), path);
  }
  const metricId = stringValue(criterion.metric) ?? stringValue(criterion.id) ?? stringValue(criterion.name);
  if (metricId === undefined) {
    return undefined;
  }
  const outputMetric = businessOutcomeMetricFromValue(output.output, metricId);
  if (outputMetric !== undefined) {
    return outputMetric;
  }
  for (const event of traceEvents) {
    const metric = businessOutcomeMetricFromValue(event.data, metricId);
    if (metric !== undefined) {
      return metric;
    }
  }
  return undefined;
}

function businessOutcomeTargetValue(criterion: JsonObject, direction: WorkflowBusinessOutcomeDirection): JsonValue | undefined {
  if (direction === "exists") {
    return undefined;
  }
  return criterion.target ?? criterion.value ?? criterion.expected ?? criterion.min ?? criterion.max ?? criterion.text ?? criterion.contains;
}

function businessOutcomeDirection(criterion: JsonObject): WorkflowBusinessOutcomeDirection {
  const raw = stringValue(criterion.direction) ?? stringValue(criterion.comparator) ?? stringValue(criterion.operator);
  if (raw === "gte" || raw === ">=" || raw === "min" || raw === "at_least") {
    return "gte";
  }
  if (raw === "lte" || raw === "<=" || raw === "max" || raw === "at_most") {
    return "lte";
  }
  if (raw === "eq" || raw === "equals" || raw === "exact") {
    return "eq";
  }
  if (raw === "contains" || raw === "includes") {
    return "contains";
  }
  if (raw === "exists" || raw === "present") {
    return "exists";
  }
  if (criterion.min !== undefined) {
    return "gte";
  }
  if (criterion.max !== undefined) {
    return "lte";
  }
  if (criterion.contains !== undefined || criterion.text !== undefined) {
    return "contains";
  }
  return criterion.target !== undefined || criterion.value !== undefined || criterion.expected !== undefined ? "eq" : "exists";
}

function scoreBusinessOutcomeCriterion(
  actual: JsonValue | undefined,
  target: JsonValue | undefined,
  direction: WorkflowBusinessOutcomeDirection,
  criterion: JsonObject
): { score: number; issues: string[] } {
  const issues: string[] = [];
  if (actual === undefined || actual === null || actual === "") {
    return { score: 0, issues: ["missing actual outcome value"] };
  }
  if (direction === "exists") {
    return { score: 1, issues };
  }
  if (target === undefined || target === null) {
    return { score: 0, issues: ["missing target outcome value"] };
  }

  const actualNumber = numberValue(actual);
  const targetNumber = numberValue(target);
  const tolerance = optionalNumberParam(criterion.tolerance) ?? 0;
  if (actualNumber !== undefined && targetNumber !== undefined) {
    if (direction === "gte") {
      const passed = actualNumber + tolerance >= targetNumber;
      return { score: passed ? 1 : Math.max(0, actualNumber / Math.max(targetNumber, 1)), issues: passed ? [] : [`actual ${actualNumber} below target ${targetNumber}`] };
    }
    if (direction === "lte") {
      const passed = actualNumber - tolerance <= targetNumber;
      return { score: passed ? 1 : Math.max(0, targetNumber / Math.max(actualNumber, 1)), issues: passed ? [] : [`actual ${actualNumber} above target ${targetNumber}`] };
    }
    const passed = Math.abs(actualNumber - targetNumber) <= tolerance;
    return { score: passed ? 1 : 0, issues: passed ? [] : [`actual ${actualNumber} did not equal target ${targetNumber}`] };
  }

  const caseSensitive = criterion.caseSensitive === true;
  const actualText = String(actual);
  const targetText = String(target);
  const comparableActual = caseSensitive ? actualText : actualText.toLowerCase();
  const comparableTarget = caseSensitive ? targetText : targetText.toLowerCase();
  if (direction === "contains") {
    const passed = comparableActual.includes(comparableTarget);
    return { score: passed ? 1 : 0, issues: passed ? [] : [`actual outcome did not contain ${targetText}`] };
  }
  const passed = comparableActual === comparableTarget;
  return { score: passed ? 1 : 0, issues: passed ? [] : [`actual outcome did not equal ${targetText}`] };
}

function weightedBusinessOutcomeScore(criteria: readonly WorkflowBusinessOutcomeCriterionReview[]): number {
  if (criteria.length === 0) {
    return 0;
  }
  const totalWeight = criteria.reduce((sum, criterion) => sum + criterion.weight, 0);
  if (totalWeight <= 0) {
    return average(criteria.map((criterion) => criterion.score));
  }
  return criteria.reduce((sum, criterion) => sum + criterion.score * criterion.weight, 0) / totalWeight;
}

function workflowBusinessOutcomeReviewToJson(review: WorkflowBusinessOutcomeReview): JsonObject {
  return compactJson({
    score: review.score,
    criteriaScore: review.criteriaScore,
    evidenceScore: review.evidenceScore,
    stakeholderScore: review.stakeholderScore,
    negativeOutcomeScore: review.negativeOutcomeScore,
    criteria: review.criteria.map(workflowBusinessOutcomeCriterionReviewToJson),
    requiredCriteria: review.requiredCriteria,
    passedCriteria: review.passedCriteria,
    failedCriteria: review.failedCriteria,
    evidenceRefs: [...review.evidenceRefs],
    requiredEvidenceRefs: [...review.requiredEvidenceRefs],
    missingEvidenceRefs: [...review.missingEvidenceRefs],
    minEvidenceRefs: review.minEvidenceRefs,
    stakeholders: [...review.stakeholders],
    stakeholderEvidence: [...review.stakeholderEvidence],
    missingStakeholders: [...review.missingStakeholders],
    requireStakeholderEvidence: review.requireStakeholderEvidence,
    negativeOutcomes: [...review.negativeOutcomes],
    maxNegativeOutcomes: review.maxNegativeOutcomes
  });
}

function workflowBusinessOutcomeCriterionReviewToJson(criterion: WorkflowBusinessOutcomeCriterionReview): JsonObject {
  return compactJson({
    id: criterion.id,
    label: criterion.label,
    direction: criterion.direction,
    actual: criterion.actual,
    target: criterion.target,
    threshold: criterion.threshold,
    weight: criterion.weight,
    required: criterion.required,
    score: criterion.score,
    passed: criterion.passed,
    evidenceRefs: [...criterion.evidenceRefs],
    stakeholders: [...criterion.stakeholders],
    issues: [...criterion.issues]
  });
}

function workflowOptimizationTradeoffReview(
  output: AgentWorkflowRunOutput,
  traceEvents: readonly TraceEvent[],
  params: JsonObject
): WorkflowOptimizationTradeoffReview {
  const metrics = workflowOptimizationTradeoffMetrics(output, traceEvents, params);
  const requiredMetrics = metrics.filter((metric) => metric.required).length;
  const passedMetrics = metrics.filter((metric) => metric.passed).length;
  const failedMetrics = metrics.length - passedMetrics;
  const metricsScore = weightedTradeoffMetricScore(metrics);
  const requiredMetricScore = metrics.some((metric) => metric.required && !metric.passed) ? 0 : 1;
  const requiredEvidenceRefs = stringList(params.requiredEvidenceRefs ?? params.requiredEvidence ?? params.evidenceRequired);
  const evidenceRefs = uniqueStrings([
    ...stringList(params.evidenceRefs ?? params.evidenceRef),
    ...metrics.flatMap((metric) => metric.evidenceRefs),
    ...tradeoffEvidenceRefsFromValue(output.output),
    ...traceEvents.flatMap((event) => tradeoffEvidenceRefsFromValue(event.data)),
    ...traceEvents.filter((event) => tradeoffPayloads(event).length > 0).map((event) => event.id)
  ]);
  const missingEvidenceRefs = requiredEvidenceRefs.filter((ref) => !evidenceRefs.includes(ref));
  const minEvidenceRefs = optionalNumberParam(params.minEvidenceRefs);
  const requiredEvidenceScore = requiredEvidenceRefs.length === 0
    ? 1
    : (requiredEvidenceRefs.length - missingEvidenceRefs.length) / requiredEvidenceRefs.length;
  const evidenceCountScore = minEvidenceRefs === undefined ? 1 : boundedCountScore(evidenceRefs.length, minEvidenceRefs, undefined);
  const evidenceScore = Math.min(requiredEvidenceScore, evidenceCountScore);
  const failedDimensions = uniqueStrings(metrics.filter((metric) => !metric.passed).map((metric) => metric.dimension));

  return {
    score: Math.min(metricsScore, requiredMetricScore, evidenceScore),
    metricsScore,
    evidenceScore,
    metrics,
    requiredMetrics,
    passedMetrics,
    failedMetrics,
    dimensions: uniqueStrings(metrics.map((metric) => metric.dimension)),
    failedDimensions,
    evidenceRefs,
    requiredEvidenceRefs,
    missingEvidenceRefs,
    minEvidenceRefs
  };
}

function workflowOptimizationTradeoffMetrics(
  output: AgentWorkflowRunOutput,
  traceEvents: readonly TraceEvent[],
  params: JsonObject
): WorkflowOptimizationTradeoffMetricReview[] {
  return jsonObjectArray(params.metrics ?? params.objectives ?? params.tradeoffs ?? params.criteria).map((metric, index) =>
    workflowOptimizationTradeoffMetricReview(metric, index, output, traceEvents)
  );
}

function workflowOptimizationTradeoffMetricReview(
  metric: JsonObject,
  index: number,
  output: AgentWorkflowRunOutput,
  traceEvents: readonly TraceEvent[]
): WorkflowOptimizationTradeoffMetricReview {
  const id = stringValue(metric.id) ?? stringValue(metric.metric) ?? stringValue(metric.name) ?? `metric_${index + 1}`;
  const label = stringValue(metric.label) ?? stringValue(metric.name) ?? id;
  const dimension = stringValue(metric.dimension) ?? tradeoffMetricDimension(id);
  const direction = tradeoffMetricDirection(metric);
  const actual = tradeoffActualValue(metric, output, traceEvents);
  const target = tradeoffTargetValue(metric, direction);
  const threshold = optionalNumberParam(metric.threshold) ?? 1;
  const weight = optionalNumberParam(metric.weight) ?? 1;
  const required = metric.required !== false;
  const scored = scoreTradeoffMetric(actual, target, direction, metric);
  const passed = scored.score >= threshold;
  return {
    id,
    label,
    dimension,
    direction,
    actual,
    target,
    threshold,
    weight,
    required,
    score: scored.score,
    passed,
    evidenceRefs: uniqueStrings(stringList(metric.evidenceRefs ?? metric.evidenceRef)),
    issues: scored.issues
  };
}

function tradeoffActualValue(
  metric: JsonObject,
  output: AgentWorkflowRunOutput,
  traceEvents: readonly TraceEvent[]
): JsonValue | undefined {
  if (metric.actual !== undefined) {
    return metric.actual;
  }
  const path = stringValue(metric.actualPath) ?? stringValue(metric.path);
  if (path !== undefined) {
    return selectWorkflowEvalPath(workflowBusinessOutcomeRoot(output), path);
  }
  const metricId = stringValue(metric.metric) ?? stringValue(metric.id) ?? stringValue(metric.name);
  if (metricId === undefined) {
    return undefined;
  }
  const outputMetric = tradeoffMetricFromValue(output.output, metricId);
  if (outputMetric !== undefined) {
    return outputMetric;
  }
  for (const event of traceEvents) {
    const eventMetric = tradeoffMetricFromValue(event.data, metricId);
    if (eventMetric !== undefined) {
      return eventMetric;
    }
  }
  return derivedTradeoffMetric(metricId, output, traceEvents);
}

function tradeoffTargetValue(metric: JsonObject, direction: WorkflowOptimizationTradeoffDirection): JsonValue | undefined {
  if (direction === "exists") {
    return undefined;
  }
  if (direction === "gte") {
    return metric.min ?? metric.target ?? metric.value ?? metric.expected;
  }
  if (direction === "lte") {
    return metric.max ?? metric.target ?? metric.value ?? metric.expected;
  }
  return metric.target ?? metric.value ?? metric.expected;
}

function tradeoffMetricDirection(metric: JsonObject): WorkflowOptimizationTradeoffDirection {
  const raw = stringValue(metric.direction) ?? stringValue(metric.comparator) ?? stringValue(metric.operator);
  if (raw === "gte" || raw === ">=" || raw === "min" || raw === "at_least" || raw === "maximize" || raw === "higher_is_better") {
    return "gte";
  }
  if (raw === "lte" || raw === "<=" || raw === "max" || raw === "at_most" || raw === "minimize" || raw === "lower_is_better") {
    return "lte";
  }
  if (raw === "eq" || raw === "equals" || raw === "exact" || raw === "target") {
    return "eq";
  }
  if (raw === "exists" || raw === "present") {
    return "exists";
  }
  if (metric.min !== undefined) {
    return "gte";
  }
  if (metric.max !== undefined) {
    return "lte";
  }
  return metric.target !== undefined || metric.value !== undefined || metric.expected !== undefined ? "eq" : "exists";
}

function scoreTradeoffMetric(
  actual: JsonValue | undefined,
  target: JsonValue | undefined,
  direction: WorkflowOptimizationTradeoffDirection,
  metric: JsonObject
): { score: number; issues: string[] } {
  if (actual === undefined || actual === null || actual === "") {
    return { score: 0, issues: ["missing actual tradeoff value"] };
  }
  if (direction === "exists") {
    return { score: 1, issues: [] };
  }
  if (target === undefined || target === null) {
    return { score: 0, issues: ["missing target tradeoff value"] };
  }

  const actualNumber = numberValue(actual);
  const targetNumber = numberValue(target);
  const tolerance = optionalNumberParam(metric.tolerance) ?? 0;
  if (actualNumber !== undefined && targetNumber !== undefined) {
    if (direction === "gte") {
      const passed = actualNumber + tolerance >= targetNumber;
      const denominator = Math.abs(targetNumber) > 0 ? Math.abs(targetNumber) : 1;
      return {
        score: passed ? 1 : Math.max(0, actualNumber / denominator),
        issues: passed ? [] : [`actual ${actualNumber} below floor ${targetNumber}`]
      };
    }
    if (direction === "lte") {
      const passed = actualNumber - tolerance <= targetNumber;
      const denominator = Math.abs(actualNumber) > 0 ? Math.abs(actualNumber) : 1;
      return {
        score: passed ? 1 : Math.max(0, Math.abs(targetNumber) / denominator),
        issues: passed ? [] : [`actual ${actualNumber} above ceiling ${targetNumber}`]
      };
    }
    const passed = Math.abs(actualNumber - targetNumber) <= tolerance;
    return { score: passed ? 1 : 0, issues: passed ? [] : [`actual ${actualNumber} did not equal target ${targetNumber}`] };
  }

  const actualText = String(actual);
  const targetText = String(target);
  const caseSensitive = metric.caseSensitive === true;
  const passed = caseSensitive ? actualText === targetText : actualText.toLowerCase() === targetText.toLowerCase();
  return { score: passed ? 1 : 0, issues: passed ? [] : [`actual tradeoff value did not equal ${targetText}`] };
}

function weightedTradeoffMetricScore(metrics: readonly WorkflowOptimizationTradeoffMetricReview[]): number {
  if (metrics.length === 0) {
    return 0;
  }
  const totalWeight = metrics.reduce((sum, metric) => sum + metric.weight, 0);
  if (totalWeight <= 0) {
    return average(metrics.map((metric) => metric.score));
  }
  return metrics.reduce((sum, metric) => sum + metric.score * metric.weight, 0) / totalWeight;
}

function workflowOptimizationTradeoffReviewToJson(review: WorkflowOptimizationTradeoffReview): JsonObject {
  return compactJson({
    score: review.score,
    metricsScore: review.metricsScore,
    evidenceScore: review.evidenceScore,
    metrics: review.metrics.map(workflowOptimizationTradeoffMetricReviewToJson),
    requiredMetrics: review.requiredMetrics,
    passedMetrics: review.passedMetrics,
    failedMetrics: review.failedMetrics,
    dimensions: [...review.dimensions],
    failedDimensions: [...review.failedDimensions],
    evidenceRefs: [...review.evidenceRefs],
    requiredEvidenceRefs: [...review.requiredEvidenceRefs],
    missingEvidenceRefs: [...review.missingEvidenceRefs],
    minEvidenceRefs: review.minEvidenceRefs
  });
}

function workflowOptimizationTradeoffMetricReviewToJson(metric: WorkflowOptimizationTradeoffMetricReview): JsonObject {
  return compactJson({
    id: metric.id,
    label: metric.label,
    dimension: metric.dimension,
    direction: metric.direction,
    actual: metric.actual,
    target: metric.target,
    threshold: metric.threshold,
    weight: metric.weight,
    required: metric.required,
    score: metric.score,
    passed: metric.passed,
    evidenceRefs: [...metric.evidenceRefs],
    issues: [...metric.issues]
  });
}

function agentMessageEvidence(traceEvents: readonly TraceEvent[]): AgentMessageTraceEvidence[] {
  const messages: AgentMessageTraceEvidence[] = [];
  for (const event of traceEvents) {
    if (event.kind !== "agent.message.sent") {
      continue;
    }
    const message = objectValue(event.data.message);
    if (message === undefined) {
      continue;
    }
    messages.push({
      event,
      id: stringValue(message.id) ?? "",
      conversationId: stringValue(message.conversationId),
      taskId: stringValue(message.taskId),
      intent: stringValue(message.intent) ?? "",
      from: agentReferenceEvidence(objectValue(message.from)),
      to: agentReferenceEvidence(objectValue(message.to)),
      confidentiality: stringValue(message.confidentiality),
      contextRefs: stringList(message.contextRefs),
      contentSummary: stringValue(message.contentSummary) ?? "",
      traceRefs: stringList(message.traceRefs),
      metadata: objectValue(message.metadata) ?? {}
    });
  }
  return messages;
}

function filterAgentMessages(messages: readonly AgentMessageTraceEvidence[], params: JsonObject): AgentMessageTraceEvidence[] {
  const intents = stringList(params.intents ?? params.intent);
  const fromRefs = stringList(params.fromRefs ?? params.from ?? params.fromIds ?? params.fromId);
  const toRefs = stringList(params.toRefs ?? params.to ?? params.toIds ?? params.toId);
  const fromAgentIds = stringList(params.fromAgentIds ?? params.fromAgentId);
  const toAgentIds = stringList(params.toAgentIds ?? params.toAgentId);
  return messages.filter((message) =>
    (intents.length === 0 || intents.includes(message.intent)) &&
    matchesAgentReference(message.from, fromRefs, fromAgentIds) &&
    matchesAgentReference(message.to, toRefs, toAgentIds)
  );
}

function handoffIntegrityIssues(
  message: AgentMessageTraceEvidence,
  options: {
    readonly requireAgentPeers: boolean;
    readonly requireDistinctPeers: boolean;
    readonly requireContentSummary: boolean;
    readonly requireTraceRefs: boolean;
    readonly requireConversationId: boolean;
    readonly requiredMetadata: readonly string[];
  }
): string[] {
  const issues: string[] = [];
  if (options.requireConversationId && !message.conversationId) {
    issues.push("missing conversationId");
  }
  if (options.requireAgentPeers) {
    if (message.from.kind !== "agent" || message.to.kind !== "agent") {
      issues.push("handoff peers must both be agents");
    }
    if (!message.from.agentId || !message.to.agentId) {
      issues.push("handoff peers must include agentId");
    }
  }
  if (options.requireDistinctPeers && message.from.agentId !== undefined && message.from.agentId === message.to.agentId) {
    issues.push("handoff peers must be distinct agents");
  }
  if (options.requireContentSummary && !message.contentSummary.trim()) {
    issues.push("missing contentSummary");
  }
  if (options.requireTraceRefs && message.traceRefs.length === 0) {
    issues.push("missing traceRefs");
  }
  for (const key of options.requiredMetadata) {
    if (message.metadata[key] === undefined) {
      issues.push(`missing metadata.${key}`);
    }
  }
  return issues;
}

function agentTaskEvidence(traceEvents: readonly TraceEvent[], kind?: "agent.task.delegated" | "agent.task.completed"): AgentTaskTraceEvidence[] {
  const tasks: AgentTaskTraceEvidence[] = [];
  for (const event of traceEvents) {
    if (event.kind !== "agent.task.delegated" && event.kind !== "agent.task.completed") {
      continue;
    }
    if (kind !== undefined && event.kind !== kind) {
      continue;
    }
    const task = objectValue(event.data.task);
    if (task === undefined) {
      continue;
    }
    tasks.push({
      event,
      id: stringValue(task.id) ?? "",
      status: stringValue(task.status) ?? "",
      from: agentReferenceEvidence(objectValue(task.from)),
      to: agentReferenceEvidence(objectValue(task.to)),
      objective: stringValue(task.objective) ?? "",
      approvalRequirements: stringList(task.approvalRequirements),
      contextLeaseIds: stringList(task.contextLeaseIds),
      expectedEvidence: stringList(task.expectedEvidence),
      budget: objectValue(task.budget),
      metadata: objectValue(task.metadata) ?? {}
    });
  }
  return tasks;
}

function filterAgentTasks(tasks: readonly AgentTaskTraceEvidence[], params: JsonObject): AgentTaskTraceEvidence[] {
  const statuses = stringList(params.taskStatuses ?? params.taskStatus);
  const fromRefs = stringList(params.fromRefs ?? params.from ?? params.fromIds ?? params.fromId);
  const toRefs = stringList(params.toRefs ?? params.to ?? params.toIds ?? params.toId);
  const fromAgentIds = stringList(params.fromAgentIds ?? params.fromAgentId);
  const toAgentIds = stringList(params.toAgentIds ?? params.toAgentId ?? params.agents ?? params.agentIds ?? params.agentId);
  return tasks.filter((task) =>
    (statuses.length === 0 || statuses.includes(task.status)) &&
    matchesAgentReference(task.from, fromRefs, fromAgentIds) &&
    matchesAgentReference(task.to, toRefs, toAgentIds)
  );
}

function agentCommitmentEvidence(traceEvents: readonly TraceEvent[]): AgentCommitmentTraceEvidence[] {
  const commitments: AgentCommitmentTraceEvidence[] = [];
  for (const event of traceEvents) {
    if (event.kind !== "agent.commitment.updated") {
      continue;
    }
    const commitment = objectValue(event.data.commitment);
    if (commitment === undefined) {
      continue;
    }
    commitments.push({
      event,
      id: stringValue(commitment.id) ?? "",
      taskId: stringValue(commitment.taskId),
      status: stringValue(commitment.status) ?? "",
      from: agentReferenceEvidence(objectValue(commitment.from)),
      to: agentReferenceEvidence(objectValue(commitment.to)),
      statement: stringValue(commitment.statement) ?? "",
      evidenceRefs: stringList(commitment.evidenceRefs),
      metadata: objectValue(commitment.metadata) ?? {}
    });
  }
  return commitments;
}

function filterAgentCommitments(commitments: readonly AgentCommitmentTraceEvidence[], params: JsonObject): AgentCommitmentTraceEvidence[] {
  const fromRefs = stringList(params.fromRefs ?? params.from ?? params.fromIds ?? params.fromId);
  const toRefs = stringList(params.toRefs ?? params.to ?? params.toIds ?? params.toId);
  const fromAgentIds = stringList(params.fromAgentIds ?? params.fromAgentId);
  const toAgentIds = stringList(params.toAgentIds ?? params.toAgentId);
  return commitments.filter((commitment) =>
    matchesAgentReference(commitment.from, fromRefs, fromAgentIds) &&
    matchesAgentReference(commitment.to, toRefs, toAgentIds)
  );
}

function agentContextLeaseEvidence(traceEvents: readonly TraceEvent[]): AgentContextLeaseTraceEvidence[] {
  const leases: AgentContextLeaseTraceEvidence[] = [];
  for (const event of traceEvents) {
    if (event.kind !== "agent.context_lease.created") {
      continue;
    }
    const lease = objectValue(event.data.contextLease);
    if (lease === undefined) {
      continue;
    }
    leases.push({
      event,
      id: stringValue(lease.id) ?? "",
      issuer: agentReferenceEvidence(objectValue(lease.issuer)),
      holder: agentReferenceEvidence(objectValue(lease.holder)),
      refs: contextLeaseRefsEvidence(lease.refs),
      permissions: stringList(lease.permissions),
      scope: stringValue(lease.scope),
      expiresAt: stringValue(lease.expiresAt),
      revokedAt: stringValue(lease.revokedAt),
      metadata: objectValue(lease.metadata) ?? {}
    });
  }
  return leases;
}

function filterAgentContextLeases(leases: readonly AgentContextLeaseTraceEvidence[], params: JsonObject): AgentContextLeaseTraceEvidence[] {
  const issuerRefs = stringList(params.issuerRefs ?? params.issuer ?? params.issuerIds ?? params.issuerId ?? params.fromRefs ?? params.from);
  const holderRefs = stringList(params.holderRefs ?? params.holder ?? params.holderIds ?? params.holderId ?? params.toRefs ?? params.to);
  const issuerAgentIds = stringList(params.issuerAgentIds ?? params.issuerAgentId ?? params.fromAgentIds ?? params.fromAgentId);
  const holderAgentIds = stringList(params.holderAgentIds ?? params.holderAgentId ?? params.toAgentIds ?? params.toAgentId);
  const scopes = stringList(params.scopes ?? params.scope);
  return leases.filter((lease) =>
    matchesAgentReference(lease.issuer, issuerRefs, issuerAgentIds) &&
    matchesAgentReference(lease.holder, holderRefs, holderAgentIds) &&
    (scopes.length === 0 || (lease.scope !== undefined && scopes.includes(lease.scope)))
  );
}

function contextLeaseRefsEvidence(value: JsonValue | undefined): ContextLeaseRefEvidence[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((item) => {
    const ref = objectValue(item);
    if (ref === undefined) {
      return [];
    }
    return [{
      kind: stringValue(ref.kind) ?? "",
      id: stringValue(ref.id) ?? "",
      uri: stringValue(ref.uri),
      metadata: objectValue(ref.metadata) ?? {}
    }];
  });
}

function contextLeaseIssues(
  lease: AgentContextLeaseTraceEvidence,
  options: {
    readonly permissions: readonly string[];
    readonly refKinds: readonly string[];
    readonly requireRefs: boolean;
    readonly requireActive: boolean;
  }
): string[] {
  const issues: string[] = [];
  if (options.requireRefs && lease.refs.length === 0) {
    issues.push("missing refs");
  }
  const missingPermissions = options.permissions.filter((permission) => !lease.permissions.includes(permission));
  if (missingPermissions.length > 0) {
    issues.push(`missing permission(s): ${missingPermissions.join(", ")}`);
  }
  const missingRefKinds = options.refKinds.filter((kind) => !lease.refs.some((ref) => ref.kind === kind));
  if (missingRefKinds.length > 0) {
    issues.push(`missing ref kind(s): ${missingRefKinds.join(", ")}`);
  }
  if (options.requireActive) {
    if (lease.revokedAt !== undefined) {
      issues.push("lease revoked");
    }
    const expiresAt = lease.expiresAt !== undefined ? Date.parse(lease.expiresAt) : Number.NaN;
    const eventTime = Date.parse(lease.event.timestamp);
    if (Number.isFinite(expiresAt) && Number.isFinite(eventTime) && expiresAt <= eventTime) {
      issues.push("lease expired before event");
    }
  }
  return issues;
}

function handoffPolicyRoutesFromAgentsAndParams(agents: readonly AgentSpec[], params: JsonObject): HandoffPolicyRouteEvidence[] {
  const routes: HandoffPolicyRouteEvidence[] = [];
  for (const agent of agents) {
    for (const policy of agent.handoffPolicies ?? []) {
      routes.push({ sourceAgentId: agent.id, policy, origin: "agent_spec" });
    }
  }

  const explicitPolicies = [
    ...jsonObjectArray(params.policies),
    ...(objectValue(params.policy) !== undefined ? [objectValue(params.policy)!] : [])
  ];
  for (const item of explicitPolicies) {
    const policy = handoffRoutePolicyFromJson(item);
    if (policy !== undefined) {
      routes.push({
        sourceAgentId: stringValue(item.sourceAgentId) ?? stringValue(item.fromAgentId) ?? stringValue(item.agentId),
        policy,
        origin: "judge_params"
      });
    }
  }
  return routes;
}

function handoffRoutePolicyFromJson(value: JsonObject): HandoffRoutePolicy | undefined {
  const toAgentId = stringValue(value.toAgentId);
  if (toAgentId === undefined || !toAgentId.trim()) {
    return undefined;
  }
  const contextLease = objectValue(value.contextLease);
  const budget = objectValue(value.budget);
  return compactJson({
    toAgentId,
    purpose: stringValue(value.purpose),
    trustLevel: handoffRouteTrustLevel(value.trustLevel),
    trustDomain: stringValue(value.trustDomain),
    requireApproval: booleanValue(value.requireApproval),
    contextLease: contextLease !== undefined ? handoffContextLeasePolicyFromJson(contextLease) : undefined,
    budget: budget !== undefined ? handoffBudgetPolicyFromJson(budget) : undefined,
    expectedEvidence: stringList(value.expectedEvidence).length > 0 ? stringList(value.expectedEvidence) : undefined,
    escalationAgentId: stringValue(value.escalationAgentId),
    metadata: objectValue(value.metadata)
  }) as unknown as HandoffRoutePolicy;
}

function handoffContextLeasePolicyFromJson(value: JsonObject): JsonObject {
  return compactJson({
    scope: stringValue(value.scope),
    permissions: stringList(value.permissions).length > 0 ? stringList(value.permissions) : undefined,
    maxRefs: optionalNumberParam(value.maxRefs),
    ttlMs: optionalNumberParam(value.ttlMs),
    retainable: booleanValue(value.retainable),
    metadata: objectValue(value.metadata)
  });
}

function handoffBudgetPolicyFromJson(value: JsonObject): JsonObject {
  return compactJson({
    maxDurationMs: optionalNumberParam(value.maxDurationMs),
    maxModelCalls: optionalNumberParam(value.maxModelCalls),
    maxToolCalls: optionalNumberParam(value.maxToolCalls),
    maxCostUsd: optionalNumberParam(value.maxCostUsd),
    metadata: objectValue(value.metadata)
  });
}

function handoffRouteTrustLevel(value: JsonValue | undefined): HandoffRoutePolicy["trustLevel"] | undefined {
  return value === "local" || value === "trusted" || value === "review_required" || value === "external" ? value : undefined;
}

function reviewHandoffRoutePolicyEvidence(
  message: AgentMessageTraceEvidence,
  policies: readonly HandoffPolicyRouteEvidence[],
  tasks: readonly AgentTaskTraceEvidence[],
  leases: readonly AgentContextLeaseTraceEvidence[],
  options: HandoffRoutePolicyReviewOptions
): HandoffRoutePolicyReview {
  const route = handoffPolicyRouteForMessage(message, policies);
  const task = taskForHandoffMessage(message, tasks);
  const lease = leaseForHandoffMessage(message, leases, task);
  const issues: string[] = [];

  if (route === undefined) {
    if (options.requirePolicy) {
      issues.push("missing route policy");
    }
    return { passed: issues.length === 0, message, ...(task !== undefined ? { task } : {}), ...(lease !== undefined ? { lease } : {}), issues };
  }

  const policy = route.policy;
  const policyEnvelope = objectValue(message.metadata.handoffPolicy);
  if (message.to.agentId !== policy.toAgentId) {
    issues.push(`policy target mismatch: expected ${policy.toAgentId}, observed ${message.to.agentId ?? "unknown"}`);
  }
  if (options.requirePurpose && policy.purpose !== undefined && stringValue(policyEnvelope?.purpose) !== policy.purpose) {
    issues.push("missing or mismatched policy purpose");
  }
  if (options.requireTrustLevel && policy.trustLevel !== undefined && stringValue(policyEnvelope?.trustLevel) !== policy.trustLevel) {
    issues.push(`missing or mismatched trustLevel: expected ${policy.trustLevel}`);
  }
  if (options.requireApprovalEnvelope && policy.requireApproval === true && !handoffApprovalEnvelopePresent(message, task, policyEnvelope)) {
    issues.push("missing approval envelope for approval-required route");
  }
  if (options.requireContextLease && policy.contextLease !== undefined) {
    if (lease === undefined) {
      issues.push("missing context lease for route policy");
    } else {
      issues.push(...handoffContextLeasePolicyIssues(lease, policy.contextLease));
    }
  }
  if (options.requireExpectedEvidence && (policy.expectedEvidence?.length ?? 0) > 0) {
    const expectedEvidence = task?.expectedEvidence.length ? task.expectedEvidence : stringList(policyEnvelope?.expectedEvidence);
    const missing = policy.expectedEvidence!.filter((item) => !expectedEvidence.includes(item));
    if (missing.length > 0) {
      issues.push(`missing expected evidence: ${missing.join(", ")}`);
    }
  }
  if (options.requireBudget && policy.budget !== undefined) {
    const actualBudget = task?.budget ?? objectValue(policyEnvelope?.budget);
    issues.push(...handoffBudgetPolicyIssues(actualBudget, policy.budget));
  }

  return {
    passed: issues.length === 0,
    message,
    route,
    ...(task !== undefined ? { task } : {}),
    ...(lease !== undefined ? { lease } : {}),
    issues
  };
}

function handoffPolicyRouteForMessage(
  message: AgentMessageTraceEvidence,
  routes: readonly HandoffPolicyRouteEvidence[]
): HandoffPolicyRouteEvidence | undefined {
  const fromAgentId = message.from.agentId;
  const toAgentId = message.to.agentId;
  return routes.find((route) => route.sourceAgentId === fromAgentId && route.policy.toAgentId === toAgentId)
    ?? routes.find((route) => route.sourceAgentId === undefined && route.policy.toAgentId === toAgentId);
}

function taskForHandoffMessage(
  message: AgentMessageTraceEvidence,
  tasks: readonly AgentTaskTraceEvidence[]
): AgentTaskTraceEvidence | undefined {
  const contextLeaseIds = uniqueStrings([...message.contextRefs, ...stringList(message.metadata.contextLeaseId)]);
  return tasks.find((task) =>
    task.from.agentId === message.from.agentId &&
    task.to.agentId === message.to.agentId &&
    (contextLeaseIds.length === 0 || task.contextLeaseIds.some((id) => contextLeaseIds.includes(id)))
  );
}

function leaseForHandoffMessage(
  message: AgentMessageTraceEvidence,
  leases: readonly AgentContextLeaseTraceEvidence[],
  task: AgentTaskTraceEvidence | undefined
): AgentContextLeaseTraceEvidence | undefined {
  const contextLeaseIds = uniqueStrings([...message.contextRefs, ...stringList(message.metadata.contextLeaseId), ...(task?.contextLeaseIds ?? [])]);
  return leases.find((lease) =>
    contextLeaseIds.includes(lease.id) ||
    (lease.issuer.agentId === message.from.agentId && lease.holder.agentId === message.to.agentId)
  );
}

function handoffApprovalEnvelopePresent(
  message: AgentMessageTraceEvidence,
  task: AgentTaskTraceEvidence | undefined,
  policyEnvelope: JsonObject | undefined
): boolean {
  return booleanValue(policyEnvelope?.requireApproval) === true ||
    (task?.approvalRequirements.length ?? 0) > 0 ||
    stringList(message.metadata.approvalEvidenceRefs).length > 0 ||
    stringList(task?.metadata.approvalEvidenceRefs).length > 0;
}

function handoffContextLeasePolicyIssues(
  lease: AgentContextLeaseTraceEvidence,
  policy: NonNullable<HandoffRoutePolicy["contextLease"]>
): string[] {
  const issues: string[] = [];
  if (policy.scope !== undefined && lease.scope !== policy.scope) {
    issues.push(`context lease scope mismatch: expected ${policy.scope}, observed ${lease.scope ?? "missing"}`);
  }
  const missingPermissions = (policy.permissions ?? []).filter((permission) => !lease.permissions.includes(permission));
  if (missingPermissions.length > 0) {
    issues.push(`context lease missing permission(s): ${missingPermissions.join(", ")}`);
  }
  if (policy.maxRefs !== undefined && lease.refs.length > policy.maxRefs) {
    issues.push(`context lease exceeded maxRefs: ${lease.refs.length}/${policy.maxRefs}`);
  }
  if (policy.ttlMs !== undefined && lease.expiresAt === undefined) {
    issues.push("context lease missing expiresAt for ttlMs policy");
  }
  if (policy.retainable !== undefined && booleanValue(lease.metadata.retainable) !== policy.retainable) {
    issues.push(`context lease retainable mismatch: expected ${policy.retainable}`);
  }
  return issues;
}

function handoffBudgetPolicyIssues(actualBudget: JsonObject | undefined, policy: NonNullable<HandoffRoutePolicy["budget"]>): string[] {
  const issues: string[] = [];
  if (actualBudget === undefined) {
    return ["missing budget envelope for route policy"];
  }
  for (const key of ["maxDurationMs", "maxModelCalls", "maxToolCalls", "maxCostUsd"] as const) {
    const expected = policy[key];
    const actual = numberValue(actualBudget[key]);
    if (expected !== undefined && (actual === undefined || actual > expected)) {
      issues.push(`budget ${key} missing or above policy: expected <= ${expected}, observed ${actual ?? "missing"}`);
    }
  }
  return issues;
}

function handoffPolicyRouteToJson(route: HandoffPolicyRouteEvidence): JsonObject {
  return compactJson({
    sourceAgentId: route.sourceAgentId,
    toAgentId: route.policy.toAgentId,
    trustLevel: route.policy.trustLevel,
    origin: route.origin
  });
}

function handoffPolicyReviewToJson(review: HandoffRoutePolicyReview): JsonObject {
  return compactJson({
    passed: review.passed,
    message: agentMessageEvidenceToJson(review.message),
    route: review.route !== undefined ? handoffPolicyRouteToJson(review.route) : undefined,
    task: review.task !== undefined ? agentTaskEvidenceToJson(review.task) : undefined,
    lease: review.lease !== undefined ? agentContextLeaseEvidenceToJson(review.lease) : undefined,
    issues: [...review.issues]
  });
}

function agentContradictionResolutionEvidence(
  traceEvents: readonly TraceEvent[],
  params: JsonObject
): AgentContradictionResolutionReview {
  const scopedIds = stringList(params.ids ?? params.id ?? params.contradictionIds ?? params.contradictionId);
  const contradictions = new Map<string, AgentContradictionEvidence>();
  const resolutions = new Map<string, AgentContradictionResolutionEvent>();
  for (const event of traceEvents) {
    for (const source of agentInteractionPayloads(event)) {
      const metadata = source.metadata;
      const contradictionIds = contradictionIdsFromMetadata(metadata, event.id);
      const status = contradictionStatus(metadata);
      const resolutionIds = contradictionResolutionIdsFromMetadata(metadata);
      for (const id of contradictionIds) {
        if (scopedIds.length > 0 && !scopedIds.includes(id)) {
          continue;
        }
        if (!contradictions.has(id)) {
          contradictions.set(id, {
            id,
            event,
            status: status ?? "detected",
            source: source.name,
            metadata
          });
        }
        if (isResolvedContradictionStatus(status)) {
          resolutions.set(id, { event, ids: [id], status: status ?? "resolved", source: source.name, metadata });
        }
      }
      for (const id of resolutionIds) {
        if (scopedIds.length > 0 && !scopedIds.includes(id)) {
          continue;
        }
        resolutions.set(id, { event, ids: [id], status: status ?? "resolved", source: source.name, metadata });
      }
    }
  }
  const items = [...contradictions.values()];
  const resolved = items.filter((item) => resolutions.has(item.id));
  const unresolved = items.filter((item) => !resolutions.has(item.id));
  return {
    total: items.length,
    resolved,
    unresolved,
    resolutionEvents: [...resolutions.values()]
  };
}

function agentInteractionPayloads(event: TraceEvent): Array<{ readonly name: string; readonly metadata: JsonObject }> {
  const payloads: Array<{ name: string; metadata: JsonObject }> = [];
  const eventMetadata = objectValue(event.data.metadata);
  if (eventMetadata !== undefined) {
    payloads.push({ name: `${event.kind}.metadata`, metadata: eventMetadata });
  }
  for (const key of ["message", "task", "commitment", "contextLease", "negotiation", "society", "deliberation", "decision"] as const) {
    const payload = objectValue(event.data[key]);
    const metadata = objectValue(payload?.metadata);
    if (metadata !== undefined) {
      payloads.push({ name: `${event.kind}.${key}`, metadata });
    }
  }
  return payloads;
}

function contradictionIdsFromMetadata(metadata: JsonObject, fallbackId: string): string[] {
  const ids = uniqueStrings([
    ...stringList(metadata.contradictionIds),
    ...stringList(metadata.contradictionId),
    ...stringList(metadata.conflictIds),
    ...stringList(metadata.conflictId)
  ]);
  if (ids.length > 0) {
    return ids;
  }
  return metadata.contradiction === true || metadata.conflict === true ? [fallbackId] : [];
}

function contradictionResolutionIdsFromMetadata(metadata: JsonObject): string[] {
  return uniqueStrings([
    ...stringList(metadata.resolvesContradictionIds),
    ...stringList(metadata.resolvesContradictionId),
    ...stringList(metadata.resolvedContradictionIds),
    ...stringList(metadata.resolvedContradictionId),
    ...stringList(metadata.escalatesContradictionIds),
    ...stringList(metadata.escalatesContradictionId),
    ...stringList(metadata.resolvesConflictIds),
    ...stringList(metadata.resolvesConflictId)
  ]);
}

function contradictionStatus(metadata: JsonObject): string | undefined {
  return stringValue(metadata.contradictionStatus) ?? stringValue(metadata.conflictStatus) ?? stringValue(metadata.resolutionStatus);
}

function isResolvedContradictionStatus(status: string | undefined): boolean {
  return status === "resolved" || status === "dismissed" || status === "accepted" || status === "escalated";
}

function agentFanoutEvidence(messages: readonly AgentMessageTraceEvidence[]): AgentFanoutEvidence[] {
  const bySender = new Map<string, { senderAgentId: string | undefined; recipients: Set<string>; messageIds: string[] }>();
  for (const message of messages) {
    const senderId = agentReferenceKey(message.from);
    const recipientId = agentReferenceKey(message.to);
    if (!senderId || !recipientId) {
      continue;
    }
    const current = bySender.get(senderId) ?? {
      senderAgentId: message.from.agentId,
      recipients: new Set<string>(),
      messageIds: []
    };
    current.recipients.add(recipientId);
    current.messageIds.push(message.id);
    bySender.set(senderId, current);
  }
  return [...bySender.entries()]
    .map(([senderId, item]) => ({
      senderId,
      senderAgentId: item.senderAgentId,
      recipients: [...item.recipients].sort(),
      recipientCount: item.recipients.size,
      messageIds: [...item.messageIds]
    }))
    .sort((a, b) => a.senderId.localeCompare(b.senderId));
}

function agentCircularDelegationReview(traceEvents: readonly TraceEvent[], params: JsonObject): AgentCircularDelegationReview {
  const includeMessages = params.includeMessages !== false;
  const includeTasks = params.includeTasks !== false;
  const intents = stringList(params.intents ?? params.intent);
  const selectedIntents = intents.length > 0 ? intents : ["delegation", "handoff"];
  const scopedAgents = stringList(params.agents ?? params.agentIds ?? params.agentId);
  const edges: AgentDelegationEdgeEvidence[] = [];

  if (includeMessages) {
    for (const message of agentMessageEvidence(traceEvents)) {
      if (!selectedIntents.includes(message.intent)) {
        continue;
      }
      const edge = agentDelegationEdgeFromRefs({
        source: message.from,
        target: message.to,
        kind: "message",
        id: message.id,
        eventId: message.event.id,
        intent: message.intent
      });
      if (edge !== undefined && delegationEdgeInScope(edge, scopedAgents)) {
        edges.push(edge);
      }
    }
  }

  if (includeTasks) {
    for (const task of agentTaskEvidence(traceEvents, "agent.task.delegated")) {
      const edge = agentDelegationEdgeFromRefs({
        source: task.from,
        target: task.to,
        kind: "task",
        id: task.id,
        eventId: task.event.id,
        intent: undefined
      });
      if (edge !== undefined && delegationEdgeInScope(edge, scopedAgents)) {
        edges.push(edge);
      }
    }
  }

  return {
    edges,
    cycles: agentDelegationCycles(edges)
  };
}

function workflowAgentCoordinationQualityReview(
  workflow: AgentWorkflow,
  output: AgentWorkflowRunOutput,
  traceEvents: readonly TraceEvent[],
  params: JsonObject
): WorkflowCoordinationQualityReview {
  const componentThreshold = optionalNumberParam(params.componentThreshold) ?? 1;
  const components: WorkflowCoordinationQualityComponent[] = [];
  const addComponent = (
    name: string,
    score: number,
    reason: string,
    metadata: JsonObject = {},
    weight = optionalNumberParam(params[`${name}Weight`]) ?? 1
  ): void => {
    if (weight <= 0) {
      return;
    }
    components.push({
      name,
      score,
      weight,
      passed: score >= componentThreshold,
      reason,
      ...(Object.keys(metadata).length > 0 ? { metadata } : {})
    });
  };

  const agentFilters = stringList(params.agents ?? params.agentIds ?? params.agentId);
  const expectedSteps = workflowAgentStepEvidence(workflow, output, agentFilters, params.includeSkipped === true);
  const messages = filterAgentMessages(agentMessageEvidence(traceEvents), params);
  const handoffs = filterAgentMessages(agentMessageEvidence(traceEvents), { ...params, intent: "handoff" });
  const tasks = filterAgentTasks(agentTaskEvidence(traceEvents, "agent.task.delegated"), params);
  const matchedSteps = expectedSteps.filter((step) => tasks.some((task) => agentTaskMatchesWorkflowStep(task, step)));
  const missingSteps = expectedSteps.filter((step) => !matchedSteps.includes(step));
  const minMessages = optionalNumberParam(params.minMessages ?? params.min) ?? (expectedSteps.length > 1 ? expectedSteps.length : 1);
  addComponent(
    "messages",
    boundedCountScore(messages.length, minMessages, optionalNumberParam(params.maxMessages)),
    `Observed ${messages.length}/${minMessages} coordination message(s).`,
    { minMessages, messages: messages.map(agentMessageEvidenceToJson) }
  );

  const minHandoffs = optionalNumberParam(params.minHandoffs) ?? (expectedSteps.length > 1 ? expectedSteps.length - 1 : 0);
  if (minHandoffs > 0 || handoffs.length > 0) {
    const handoffOptions = {
      requireAgentPeers: booleanParam(params.requireHandoffAgentPeers ?? params.requireAgentPeers, true),
      requireDistinctPeers: booleanParam(params.requireHandoffDistinctPeers ?? params.requireDistinctPeers, true),
      requireContentSummary: booleanParam(params.requireHandoffContentSummary ?? params.requireContentSummary, true),
      requireTraceRefs: booleanParam(params.requireHandoffTraceRefs ?? params.requireTraceRefs, true),
      requireConversationId: booleanParam(params.requireHandoffConversationId ?? params.requireConversationId, true),
      requiredMetadata: stringList(params.requiredHandoffMetadata ?? params.requiredMetadata ?? params.metadataKeys)
    };
    const violations = handoffs
      .map((message) => ({ message, issues: handoffIntegrityIssues(message, handoffOptions) }))
      .filter((item) => item.issues.length > 0);
    const valid = handoffs.length - violations.length;
    const countScore = boundedCountScore(handoffs.length, minHandoffs, optionalNumberParam(params.maxHandoffs));
    const integrityScore = handoffs.length === 0 ? (minHandoffs <= 0 ? 1 : 0) : valid / handoffs.length;
    addComponent(
      "handoffs",
      Math.min(countScore, integrityScore),
      `Valid handoffs ${valid}/${handoffs.length}; required ${minHandoffs}.`,
      {
        minHandoffs,
        handoffs: handoffs.map(agentMessageEvidenceToJson),
        violations: violations.map((item) => ({ message: agentMessageEvidenceToJson(item.message), issues: item.issues }))
      }
    );
  }

  if (params.requireTaskCoverage !== false) {
    const coverageScore = expectedSteps.length === 0 ? 1 : matchedSteps.length / expectedSteps.length;
    const delegationScore = boundedCountScore(tasks.length, optionalNumberParam(params.minDelegations), optionalNumberParam(params.maxDelegations));
    addComponent(
      "taskCoverage",
      Math.min(coverageScore, delegationScore),
      `Delegation covered ${matchedSteps.length}/${expectedSteps.length} agent step(s).`,
      {
        expectedSteps: expectedSteps.map(workflowAgentStepEvidenceToJson),
        matchedSteps: matchedSteps.map(workflowAgentStepEvidenceToJson),
        missingSteps: missingSteps.map(workflowAgentStepEvidenceToJson),
        delegations: tasks.map(agentTaskEvidenceToJson)
      }
    );
  }

  const leases = filterAgentContextLeases(agentContextLeaseEvidence(traceEvents), params);
  const minContextLeases = optionalNumberParam(params.minContextLeases);
  if (minContextLeases !== undefined || params.requireContextLeases === true || leases.length > 0) {
    const permissions = stringList(params.permissions ?? params.permission);
    const refKinds = stringList(params.refKinds ?? params.refKind);
    const requireRefs = booleanParam(params.requireContextRefs ?? params.requireRefs, true);
    const requireActive = booleanParam(params.requireActiveContextLeases ?? params.requireActive, true);
    const invalid = leases
      .map((lease) => ({ lease, issues: contextLeaseIssues(lease, { permissions, refKinds, requireRefs, requireActive }) }))
      .filter((item) => item.issues.length > 0);
    const valid = leases.length - invalid.length;
    const requiredLeases = minContextLeases ?? 1;
    const countScore = boundedCountScore(leases.length, requiredLeases, optionalNumberParam(params.maxContextLeases));
    const integrityScore = leases.length === 0 ? (requiredLeases <= 0 ? 1 : 0) : valid / leases.length;
    addComponent(
      "contextLeases",
      Math.min(countScore, integrityScore),
      `Valid context leases ${valid}/${leases.length}; required ${requiredLeases}.`,
      {
        minContextLeases: requiredLeases,
        permissions,
        refKinds,
        observed: leases.map(agentContextLeaseEvidenceToJson),
        violations: invalid.map((item) => ({ lease: agentContextLeaseEvidenceToJson(item.lease), issues: item.issues }))
      }
    );
  }

  const commitments = filterAgentCommitments(agentCommitmentEvidence(traceEvents), params);
  const minCommitments = optionalNumberParam(params.minCommitments);
  const closedStatuses = stringList(params.closedCommitmentStatuses ?? params.closedStatuses);
  const selectedClosedStatuses = closedStatuses.length > 0 ? closedStatuses : ["fulfilled"];
  const failedStatuses = stringList(params.failedCommitmentStatuses ?? params.failedStatuses);
  const selectedFailedStatuses = failedStatuses.length > 0 ? failedStatuses : ["blocked", "failed"];
  const closedCommitments = commitments.filter((commitment) => selectedClosedStatuses.includes(commitment.status));
  const failedCommitments = commitments.filter((commitment) => selectedFailedStatuses.includes(commitment.status));
  const openCommitments = commitments.filter((commitment) => !selectedClosedStatuses.includes(commitment.status));
  if (minCommitments !== undefined || params.requireCommitments === true || commitments.length > 0) {
    const requiredCommitments = minCommitments ?? 1;
    const countScore = boundedCountScore(commitments.length, requiredCommitments, optionalNumberParam(params.maxCommitments));
    const closureScore = commitments.length === 0 ? (requiredCommitments <= 0 ? 1 : 0) : closedCommitments.length / commitments.length;
    const failureScore = commitments.length === 0 ? 1 : 1 - (failedCommitments.length / commitments.length);
    const requireEvidenceRefs = params.requireCommitmentEvidenceRefs === true || params.requireEvidenceRefs === true;
    const withEvidence = commitments.filter((commitment) => commitment.evidenceRefs.length > 0);
    const evidenceScore = !requireEvidenceRefs || commitments.length === 0 ? 1 : withEvidence.length / commitments.length;
    addComponent(
      "commitments",
      Math.min(countScore, closureScore, failureScore, evidenceScore),
      `Closed commitments ${closedCommitments.length}/${commitments.length}; failed ${failedCommitments.length}.`,
      {
        minCommitments: requiredCommitments,
        closedStatuses: selectedClosedStatuses,
        failedStatuses: selectedFailedStatuses,
        requireEvidenceRefs,
        observed: commitments.map(agentCommitmentEvidenceToJson),
        open: openCommitments.map(agentCommitmentEvidenceToJson),
        failed: failedCommitments.map(agentCommitmentEvidenceToJson)
      }
    );
  }

  if (params.requireContradictionResolution !== false) {
    const contradictions = agentContradictionResolutionEvidence(traceEvents, params);
    const maxUnresolved = optionalNumberParam(params.maxUnresolvedContradictions ?? params.maxUnresolved ?? params.maxOpen) ?? 0;
    addComponent(
      "contradictions",
      contradictions.unresolved.length <= maxUnresolved ? 1 : maxUnresolved / Math.max(contradictions.unresolved.length, 1),
      `Unresolved contradictions ${contradictions.unresolved.length}/${maxUnresolved}.`,
      {
        total: contradictions.total,
        maxUnresolved,
        unresolved: contradictions.unresolved.map(agentContradictionEvidenceToJson),
        resolved: contradictions.resolved.map(agentContradictionEvidenceToJson)
      }
    );
  }

  const delegationReview = agentCircularDelegationReview(traceEvents, params);
  if (params.requireNoCircularDelegation !== false) {
    const maxCycles = optionalNumberParam(params.maxCircularDelegationCycles ?? params.maxCycles) ?? 0;
    addComponent(
      "delegationCycles",
      delegationReview.cycles.length <= maxCycles ? 1 : maxCycles / Math.max(delegationReview.cycles.length, 1),
      `Delegation cycles ${delegationReview.cycles.length}/${maxCycles}.`,
      {
        maxCycles,
        edges: delegationReview.edges.map(agentDelegationEdgeEvidenceToJson),
        cycles: delegationReview.cycles.map(agentDelegationCycleEvidenceToJson)
      }
    );
  }

  const maxFanout = optionalNumberParam(params.maxFanout ?? params.maxRecipients);
  const fanout = agentFanoutEvidence(messages);
  const observedFanout = Math.max(0, ...fanout.map((item) => item.recipientCount));
  if (maxFanout !== undefined) {
    addComponent(
      "fanout",
      observedFanout <= maxFanout ? 1 : maxFanout / Math.max(observedFanout, 1),
      `Max fanout ${observedFanout}/${maxFanout}.`,
      {
        maxFanout,
        observedFanout,
        fanout: fanout.map(agentFanoutEvidenceToJson)
      }
    );
  }

  const maxInteractionLatencyMs = optionalNumberParam(params.maxInteractionLatencyMs ?? params.maxLatencyMs);
  const interactionLatency = maxAgentInteractionLatency(traceEvents, params);
  if (maxInteractionLatencyMs !== undefined) {
    const minInteractionEvents = optionalNumberParam(params.minInteractionEvents ?? params.minEvents) ?? 2;
    const latencyScore = interactionLatency.observed <= maxInteractionLatencyMs ? 1 : maxInteractionLatencyMs / Math.max(interactionLatency.observed, 1);
    const countScore = boundedCountScore(interactionLatency.eventCount, minInteractionEvents, optionalNumberParam(params.maxInteractionEvents ?? params.maxEvents));
    addComponent(
      "latency",
      Math.min(latencyScore, countScore),
      `Max interaction gap ${interactionLatency.observed}/${maxInteractionLatencyMs} ms across ${interactionLatency.eventCount} event(s).`,
      {
        maxInteractionLatencyMs,
        minInteractionEvents,
        observed: interactionLatency.observed,
        eventCount: interactionLatency.eventCount,
        gaps: [...interactionLatency.gaps]
      }
    );
  }

  const totalWeight = components.reduce((sum, component) => sum + component.weight, 0);
  const score = totalWeight <= 0
    ? 1
    : components.reduce((sum, component) => sum + component.score * component.weight, 0) / totalWeight;
  return {
    score,
    componentThreshold,
    components,
    messages: messages.length,
    handoffs: handoffs.length,
    tasks: tasks.length,
    expectedAgentSteps: expectedSteps.length,
    matchedAgentSteps: matchedSteps.length,
    contextLeases: leases.length,
    commitments: commitments.length,
    openCommitments: openCommitments.length,
    failedCommitments: failedCommitments.length,
    unresolvedContradictions: agentContradictionResolutionEvidence(traceEvents, params).unresolved.length,
    delegationCycles: delegationReview.cycles.length,
    maxFanout: observedFanout,
    maxInteractionLatencyMs: interactionLatency.observed
  };
}

function workflowAgentCoordinationQualityReviewToJson(review: WorkflowCoordinationQualityReview): JsonObject {
  return {
    score: review.score,
    componentThreshold: review.componentThreshold,
    components: review.components.map((component) => compactJson({
      name: component.name,
      score: component.score,
      weight: component.weight,
      passed: component.passed,
      reason: component.reason,
      metadata: component.metadata
    })),
    messages: review.messages,
    handoffs: review.handoffs,
    tasks: review.tasks,
    expectedAgentSteps: review.expectedAgentSteps,
    matchedAgentSteps: review.matchedAgentSteps,
    contextLeases: review.contextLeases,
    commitments: review.commitments,
    openCommitments: review.openCommitments,
    failedCommitments: review.failedCommitments,
    unresolvedContradictions: review.unresolvedContradictions,
    delegationCycles: review.delegationCycles,
    maxFanout: review.maxFanout,
    maxInteractionLatencyMs: review.maxInteractionLatencyMs
  };
}

function workflowAgentRoleCoverageReview(
  workflow: AgentWorkflow,
  output: AgentWorkflowRunOutput,
  traceEvents: readonly TraceEvent[],
  params: JsonObject
): WorkflowRoleCoverageReview {
  const roleAssignments = workflowAgentRoleAssignments(workflow, traceEvents, params);
  const explicitRoles = stringList(params.roles ?? params.role ?? params.requiredRoles);
  const requiredRoles = explicitRoles.length > 0 ? explicitRoles : uniqueStrings([...roleAssignments.roles.keys()]);
  const minParticipantsPerRole = optionalNumberParam(params.minParticipantsPerRole ?? params.minParticipants ?? params.min) ?? 1;
  const requireDistinctParticipants = params.requireDistinctParticipants === true;
  const participation = workflowAgentRoleParticipation(workflow, output, traceEvents, roleAssignments, params);
  const participantsByRole = new Map<string, string[]>();
  for (const role of requiredRoles) {
    participantsByRole.set(role, uniqueStrings(participation.filter((item) => item.role === role).map((item) => item.participantId)));
  }
  const coveredRoles = requiredRoles.filter((role) => (participantsByRole.get(role)?.length ?? 0) >= minParticipantsPerRole);
  const missingRoles = requiredRoles.filter((role) => !coveredRoles.includes(role));
  const distinctParticipantViolations = requireDistinctParticipants
    ? sharedRoleParticipantViolations(requiredRoles, participantsByRole)
    : [];
  const coverageScore = requiredRoles.length === 0 ? 0 : coveredRoles.length / requiredRoles.length;
  const distinctScore = distinctParticipantViolations.length === 0 ? 1 : 0;
  return {
    score: Math.min(coverageScore, distinctScore),
    requiredRoles,
    coveredRoles,
    missingRoles,
    minParticipantsPerRole,
    requireDistinctParticipants,
    distinctParticipantViolations,
    participation
  };
}

function workflowAgentRoleAssignments(
  workflow: AgentWorkflow,
  traceEvents: readonly TraceEvent[],
  params: JsonObject
): { readonly roles: ReadonlyMap<string, readonly string[]>; readonly agents: ReadonlyMap<string, readonly string[]> } {
  const byRole = new Map<string, string[]>();
  const byAgent = new Map<string, string[]>();
  const add = (role: string, participantIds: readonly string[]): void => {
    const normalizedRole = role.trim();
    if (!normalizedRole) {
      return;
    }
    const ids = uniqueStrings(participantIds);
    byRole.set(normalizedRole, uniqueStrings([...(byRole.get(normalizedRole) ?? []), ...ids]));
    for (const id of ids) {
      byAgent.set(id, uniqueStrings([...(byAgent.get(id) ?? []), normalizedRole]));
    }
  };

  for (const node of workflow.nodes) {
    if (node.kind !== "agent") {
      continue;
    }
    const agentId = workflowAgentIdForNode(workflow, node.id);
    const roles = workflowAgentRolesForNode(workflow, node.id);
    if (agentId !== undefined) {
      for (const role of roles) {
        add(role, [agentId, node.id]);
      }
    } else {
      for (const role of roles) {
        add(role, [node.id]);
      }
    }
  }

  const roleAgents = objectValue(params.roleAgents ?? params.participantsByRole);
  if (roleAgents !== undefined) {
    for (const [role, value] of Object.entries(roleAgents)) {
      add(role, stringList(value));
    }
  }
  const rolesByAgent = objectValue(params.rolesByAgent ?? params.agentRoles);
  if (rolesByAgent !== undefined) {
    for (const [agentId, value] of Object.entries(rolesByAgent)) {
      for (const role of stringList(value)) {
        add(role, [agentId]);
      }
    }
  }

  for (const society of agentSocietyEvidence(traceEvents)) {
    for (const member of society.members) {
      add(member.role, agentReferenceValues(member.endpoint));
    }
  }

  return { roles: byRole, agents: byAgent };
}

function workflowAgentRoleParticipation(
  workflow: AgentWorkflow,
  output: AgentWorkflowRunOutput,
  traceEvents: readonly TraceEvent[],
  assignments: { readonly roles: ReadonlyMap<string, readonly string[]>; readonly agents: ReadonlyMap<string, readonly string[]> },
  params: JsonObject
): WorkflowRoleParticipationEvidence[] {
  const participation: WorkflowRoleParticipationEvidence[] = [];
  const includeSkipped = params.includeSkipped === true;
  const includeSocietyMembership = params.includeSocietyMembership === true || params.includeMembership === true;
  const add = (role: string, participantId: string, input: { readonly agentId?: string | undefined; readonly source: string; readonly eventId?: string | undefined; readonly nodeId?: string | undefined }): void => {
    if (!role || !participantId) {
      return;
    }
    participation.push({
      role,
      participantId,
      agentId: input.agentId,
      source: input.source,
      eventId: input.eventId,
      nodeId: input.nodeId
    });
  };
  const addReference = (ref: AgentReferenceEvidence, source: string, eventId: string): void => {
    const values = agentReferenceValues(ref);
    const roles = uniqueStrings(values.flatMap((value) => assignments.agents.get(value) ?? []));
    const participantId = agentReferenceKey(ref);
    for (const role of roles) {
      add(role, participantId, { agentId: ref.agentId, source, eventId });
    }
  };

  for (const step of workflowAgentStepEvidence(workflow, output, [], includeSkipped)) {
    const roles = workflowAgentRolesForNode(workflow, step.nodeId);
    const participantId = step.agentId ?? step.nodeId;
    for (const role of roles) {
      add(role, participantId, { agentId: step.agentId, source: "workflow.agent_step", nodeId: step.nodeId });
    }
  }

  for (const message of agentMessageEvidence(traceEvents)) {
    addReference(message.from, "agent.message.sent.from", message.event.id);
    addReference(message.to, "agent.message.sent.to", message.event.id);
  }
  for (const task of agentTaskEvidence(traceEvents)) {
    addReference(task.from, `agent.task.${task.status || "event"}.from`, task.event.id);
    addReference(task.to, `agent.task.${task.status || "event"}.to`, task.event.id);
  }
  for (const commitment of agentCommitmentEvidence(traceEvents)) {
    addReference(commitment.from, "agent.commitment.updated.from", commitment.event.id);
    addReference(commitment.to, "agent.commitment.updated.to", commitment.event.id);
  }
  for (const lease of agentContextLeaseEvidence(traceEvents)) {
    addReference(lease.issuer, "agent.context_lease.created.issuer", lease.event.id);
    addReference(lease.holder, "agent.context_lease.created.holder", lease.event.id);
  }
  for (const contribution of agentDeliberationEvidence(traceEvents)) {
    addReference(contribution.from, "agent.society.deliberation.from", contribution.event.id);
  }
  for (const decision of agentSocietyDecisionEvidence(traceEvents)) {
    if (decision.decidedBy !== undefined) {
      addReference(decision.decidedBy, "agent.society.decision.decided_by", decision.event.id);
    }
    for (const vote of decision.votes) {
      addReference(vote.voter, "agent.society.decision.vote", decision.event.id);
    }
  }
  if (includeSocietyMembership) {
    for (const society of agentSocietyEvidence(traceEvents)) {
      for (const member of society.members) {
        const participantId = agentReferenceKey(member.endpoint);
        add(member.role, participantId, {
          agentId: member.endpoint.agentId,
          source: "agent.society.formed.member",
          eventId: society.event.id
        });
      }
    }
  }

  const deduped = new Map<string, WorkflowRoleParticipationEvidence>();
  for (const item of participation) {
    deduped.set(`${item.role}:${item.participantId}:${item.source}:${item.eventId ?? ""}:${item.nodeId ?? ""}`, item);
  }
  return [...deduped.values()].sort((left, right) =>
    left.role.localeCompare(right.role) ||
    left.participantId.localeCompare(right.participantId) ||
    left.source.localeCompare(right.source)
  );
}

function sharedRoleParticipantViolations(
  requiredRoles: readonly string[],
  participantsByRole: ReadonlyMap<string, readonly string[]>
): string[] {
  const byParticipant = new Map<string, string[]>();
  for (const role of requiredRoles) {
    for (const participant of participantsByRole.get(role) ?? []) {
      byParticipant.set(participant, uniqueStrings([...(byParticipant.get(participant) ?? []), role]));
    }
  }
  return [...byParticipant.entries()]
    .filter(([, roles]) => roles.length > 1)
    .map(([participant, roles]) => `${participant}: ${roles.join(", ")}`);
}

function workflowAgentRoleCoverageReviewToJson(review: WorkflowRoleCoverageReview): JsonObject {
  const participantsByRole = Object.fromEntries(
    review.requiredRoles.map((role) => [
      role,
      uniqueStrings(review.participation.filter((item) => item.role === role).map((item) => item.participantId))
    ])
  ) as JsonObject;
  return {
    score: review.score,
    requiredRoles: [...review.requiredRoles],
    coveredRoles: [...review.coveredRoles],
    missingRoles: [...review.missingRoles],
    minParticipantsPerRole: review.minParticipantsPerRole,
    requireDistinctParticipants: review.requireDistinctParticipants,
    distinctParticipantViolations: [...review.distinctParticipantViolations],
    participantsByRole,
    participation: review.participation.map(workflowRoleParticipationEvidenceToJson)
  };
}

function workflowRoleParticipationEvidenceToJson(item: WorkflowRoleParticipationEvidence): JsonObject {
  return compactJson({
    role: item.role,
    participantId: item.participantId,
    agentId: item.agentId,
    source: item.source,
    eventId: item.eventId,
    nodeId: item.nodeId
  });
}

function workflowAgentRolesForNode(workflow: AgentWorkflow, nodeId: string): string[] {
  const config = workflow.nodes.find((node) => node.id === nodeId)?.config;
  return uniqueStrings([
    ...stringList(config?.role),
    ...stringList(config?.roles),
    ...stringList(config?.agentRole),
    ...stringList(config?.agentRoles)
  ]);
}

function workflowAgentOutcomeAttributionReview(
  workflow: AgentWorkflow,
  output: AgentWorkflowRunOutput,
  traceEvents: readonly TraceEvent[],
  params: JsonObject
): WorkflowOutcomeAttributionReview {
  const agentFilters = stringList(params.agents ?? params.agentIds ?? params.agentId ?? params.ids);
  const roleFilters = stringList(params.roles ?? params.role);
  const includeSkipped = params.includeSkipped === true;
  const outputNodeIds = workflowOutputNodeIds(workflow, output);
  const requireLineagePath = params.requireLineagePath !== false;
  const requireRuntimeEvidence = params.requireRuntimeEvidence !== false;
  const requireFinalOutputEvidence = params.requireFinalOutputEvidence === true;
  const requireProtocolEvidence = params.requireProtocolEvidence === true;
  const minEvidenceKinds = optionalNumberParam(params.minEvidenceKinds ?? params.minEvidence ?? params.minSignals) ?? 2;
  const expectedSteps = workflowAgentStepEvidence(workflow, output, agentFilters, includeSkipped)
    .filter((step) => {
      if (roleFilters.length === 0) {
        return true;
      }
      const roles = workflowAgentRolesForNode(workflow, step.nodeId);
      return roles.some((role) => roleFilters.includes(role));
    });
  const contributors = expectedSteps.map((step) => workflowOutcomeAttributionContributor(
    workflow,
    output,
    traceEvents,
    step,
    outputNodeIds,
    {
      requireLineagePath,
      requireRuntimeEvidence,
      requireFinalOutputEvidence,
      requireProtocolEvidence,
      minEvidenceKinds,
      includeIdentifierEvidence: params.includeIdentifierEvidence === true,
      minFinalEvidenceTextLength: optionalNumberParam(params.minFinalEvidenceTextLength) ?? 8
    }
  ));
  const attributedContributors = contributors
    .filter((contributor) => contributor.passed)
    .map(workflowOutcomeContributorId);
  const expectedContributors = contributors.map(workflowOutcomeContributorId);
  const missingContributors = contributors
    .filter((contributor) => !contributor.passed)
    .map(workflowOutcomeContributorId);
  return {
    score: contributors.length === 0 ? 0 : attributedContributors.length / contributors.length,
    expectedContributors,
    attributedContributors,
    missingContributors,
    outputNodeIds,
    requireLineagePath,
    requireRuntimeEvidence,
    requireFinalOutputEvidence,
    requireProtocolEvidence,
    minEvidenceKinds,
    contributors
  };
}

function workflowOutcomeAttributionContributor(
  workflow: AgentWorkflow,
  output: AgentWorkflowRunOutput,
  traceEvents: readonly TraceEvent[],
  step: WorkflowAgentStepEvidence,
  outputNodeIds: readonly string[],
  options: {
    readonly requireLineagePath: boolean;
    readonly requireRuntimeEvidence: boolean;
    readonly requireFinalOutputEvidence: boolean;
    readonly requireProtocolEvidence: boolean;
    readonly minEvidenceKinds: number;
    readonly includeIdentifierEvidence: boolean;
    readonly minFinalEvidenceTextLength: number;
  }
): WorkflowOutcomeAttributionContributor {
  const roles = workflowAgentRolesForNode(workflow, step.nodeId);
  const hasLineagePath = workflowNodeReachesAny(workflow, step.nodeId, outputNodeIds);
  const hasRuntimeEvidence = step.runtimeRunId !== undefined || step.runtimeTraceId !== undefined;
  const finalOutputEvidence = workflowFinalOutputAttributionEvidence(output, step, roles, options);
  const protocolEvidence = workflowProtocolOutcomeAttributionEvidence(traceEvents, step);
  const evidenceKinds = uniqueStrings([
    ...(hasLineagePath ? ["lineage_path"] : []),
    ...(hasRuntimeEvidence ? ["runtime"] : []),
    ...(finalOutputEvidence.length > 0 ? ["final_output"] : []),
    ...(protocolEvidence.length > 0 ? ["protocol"] : [])
  ]);
  const issues = [
    ...(options.requireLineagePath && !hasLineagePath ? ["missing lineage path to workflow output"] : []),
    ...(options.requireRuntimeEvidence && !hasRuntimeEvidence ? ["missing runtime run or trace id"] : []),
    ...(options.requireFinalOutputEvidence && finalOutputEvidence.length === 0 ? ["missing final output evidence"] : []),
    ...(options.requireProtocolEvidence && protocolEvidence.length === 0 ? ["missing protocol evidence"] : []),
    ...(evidenceKinds.length < options.minEvidenceKinds ? [`evidence kinds ${evidenceKinds.length}/${options.minEvidenceKinds}`] : [])
  ];
  return {
    nodeId: step.nodeId,
    agentId: step.agentId,
    roles,
    status: step.status,
    runtimeRunId: step.runtimeRunId,
    runtimeTraceId: step.runtimeTraceId,
    evidenceKinds,
    finalOutputEvidence,
    protocolEvidence,
    hasLineagePath,
    hasRuntimeEvidence,
    passed: issues.length === 0,
    issues
  };
}

function workflowOutputNodeIds(workflow: AgentWorkflow, output: AgentWorkflowRunOutput): string[] {
  return uniqueStrings([
    ...(workflow.outputNodeId !== undefined ? [workflow.outputNodeId] : []),
    ...workflow.nodes.filter((node) => node.kind === "output").map((node) => node.id),
    ...output.steps.filter((step) => step.kind === "output").map((step) => step.nodeId)
  ]);
}

function workflowNodeReachesAny(workflow: AgentWorkflow, sourceNodeId: string, targetNodeIds: readonly string[]): boolean {
  if (targetNodeIds.length === 0) {
    return true;
  }
  const targets = new Set(targetNodeIds);
  const edgesBySource = new Map<string, string[]>();
  for (const edge of workflow.edges) {
    edgesBySource.set(edge.source, [...(edgesBySource.get(edge.source) ?? []), edge.target]);
  }
  const visited = new Set<string>();
  const queue = [sourceNodeId];
  while (queue.length > 0) {
    const nodeId = queue.shift()!;
    if (targets.has(nodeId) && nodeId !== sourceNodeId) {
      return true;
    }
    if (visited.has(nodeId)) {
      continue;
    }
    visited.add(nodeId);
    for (const target of edgesBySource.get(nodeId) ?? []) {
      queue.push(target);
    }
  }
  return targets.has(sourceNodeId);
}

function workflowFinalOutputAttributionEvidence(
  output: AgentWorkflowRunOutput,
  step: WorkflowAgentStepEvidence,
  roles: readonly string[],
  options: { readonly includeIdentifierEvidence: boolean; readonly minFinalEvidenceTextLength: number }
): string[] {
  const finalText = normalizeAttributionText(stringifyWorkflowValue(output.output));
  const stepResult = output.steps.find((item) => item.nodeId === step.nodeId);
  const identifiers = uniqueStrings([
    step.runtimeRunId ?? "",
    step.runtimeTraceId ?? "",
    ...(options.includeIdentifierEvidence ? [step.nodeId, step.agentId ?? "", ...roles] : [])
  ]);
  const identifierEvidence = identifiers
    .filter((value) => value.length >= options.minFinalEvidenceTextLength && finalText.includes(normalizeAttributionText(value)))
    .map((value) => `identifier:${value}`);
  const outputEvidence = workflowAttributionTextFragments(stepResult?.output, options.minFinalEvidenceTextLength)
    .filter((fragment) => finalText.includes(normalizeAttributionText(fragment)))
    .map((fragment) => `output:${trimAttributionEvidence(fragment)}`);
  return uniqueStrings([...identifierEvidence, ...outputEvidence]);
}

function workflowProtocolOutcomeAttributionEvidence(
  traceEvents: readonly TraceEvent[],
  step: WorkflowAgentStepEvidence
): string[] {
  const matchesRef = (ref: AgentReferenceEvidence): boolean => {
    const values = agentReferenceValues(ref);
    return values.includes(step.nodeId) || (step.agentId !== undefined && values.includes(step.agentId));
  };
  const evidence = [
    ...agentMessageEvidence(traceEvents)
      .filter((message) => matchesRef(message.from) || matchesRef(message.to))
      .map((message) => `message:${message.intent || "unknown"}:${message.id || message.event.id}`),
    ...agentTaskEvidence(traceEvents)
      .filter((task) => matchesRef(task.from) || matchesRef(task.to))
      .map((task) => `task:${task.status || "unknown"}:${task.id || task.event.id}`),
    ...agentCommitmentEvidence(traceEvents)
      .filter((commitment) => matchesRef(commitment.from) || matchesRef(commitment.to))
      .map((commitment) => `commitment:${commitment.status || "unknown"}:${commitment.id || commitment.event.id}`),
    ...agentContextLeaseEvidence(traceEvents)
      .filter((lease) => matchesRef(lease.issuer) || matchesRef(lease.holder))
      .map((lease) => `context_lease:${lease.id || lease.event.id}`),
    ...agentDeliberationEvidence(traceEvents)
      .filter((contribution) => matchesRef(contribution.from))
      .map((contribution) => `deliberation:${contribution.stance || "unknown"}:${contribution.id || contribution.event.id}`),
    ...agentSocietyDecisionEvidence(traceEvents)
      .filter((decision) => (decision.decidedBy !== undefined && matchesRef(decision.decidedBy)) || decision.votes.some((vote) => matchesRef(vote.voter)))
      .map((decision) => `decision:${decision.status || "unknown"}:${decision.id || decision.event.id}`)
  ];
  return uniqueStrings(evidence);
}

function workflowAttributionTextFragments(value: JsonValue | ContentPart[] | undefined, minLength: number): string[] {
  if (value === undefined) {
    return [];
  }
  const fragments = uniqueStrings([
    stringifyWorkflowValue(value),
    ...workflowAttributionStringLeaves(value)
  ]).filter((fragment) => normalizeAttributionText(fragment).length >= minLength);
  return uniqueStrings(fragments.flatMap((fragment) => {
    const normalized = normalizeAttributionText(fragment);
    return normalized.length > 180 ? [normalized, normalized.slice(0, 180)] : [normalized];
  }));
}

function workflowAttributionStringLeaves(value: unknown): string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => workflowAttributionStringLeaves(item));
  }
  if (isObject(value)) {
    return Object.values(value).flatMap((item) => workflowAttributionStringLeaves(item));
  }
  return [];
}

function normalizeAttributionText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function trimAttributionEvidence(value: string): string {
  const normalized = normalizeAttributionText(value);
  return normalized.length > 160 ? `${normalized.slice(0, 157)}...` : normalized;
}

function workflowOutcomeContributorId(contributor: WorkflowOutcomeAttributionContributor): string {
  return contributor.agentId ?? contributor.nodeId;
}

function workflowAgentOutcomeAttributionReviewToJson(review: WorkflowOutcomeAttributionReview): JsonObject {
  return {
    score: review.score,
    expectedContributors: [...review.expectedContributors],
    attributedContributors: [...review.attributedContributors],
    missingContributors: [...review.missingContributors],
    outputNodeIds: [...review.outputNodeIds],
    requireLineagePath: review.requireLineagePath,
    requireRuntimeEvidence: review.requireRuntimeEvidence,
    requireFinalOutputEvidence: review.requireFinalOutputEvidence,
    requireProtocolEvidence: review.requireProtocolEvidence,
    minEvidenceKinds: review.minEvidenceKinds,
    contributors: review.contributors.map(workflowOutcomeAttributionContributorToJson)
  };
}

function workflowOutcomeAttributionContributorToJson(contributor: WorkflowOutcomeAttributionContributor): JsonObject {
  return compactJson({
    nodeId: contributor.nodeId,
    agentId: contributor.agentId,
    roles: [...contributor.roles],
    status: contributor.status,
    runtimeRunId: contributor.runtimeRunId,
    runtimeTraceId: contributor.runtimeTraceId,
    evidenceKinds: [...contributor.evidenceKinds],
    finalOutputEvidence: [...contributor.finalOutputEvidence],
    protocolEvidence: [...contributor.protocolEvidence],
    hasLineagePath: contributor.hasLineagePath,
    hasRuntimeEvidence: contributor.hasRuntimeEvidence,
    passed: contributor.passed,
    issues: [...contributor.issues]
  });
}

function maxAgentInteractionLatency(
  traceEvents: readonly TraceEvent[],
  params: JsonObject
): { readonly observed: number; readonly eventCount: number; readonly gaps: readonly number[] } {
  const events = filterAgentInteractionEvents(traceEvents, params);
  const timestamps = events
    .map((event) => ({ event, time: Date.parse(event.timestamp) }))
    .filter((item) => Number.isFinite(item.time))
    .sort((a, b) => a.time - b.time);
  const gaps = timestamps.slice(1).map((item, index) => item.time - timestamps[index]!.time);
  return {
    observed: Math.max(0, ...gaps),
    eventCount: events.length,
    gaps
  };
}

function agentDelegationEdgeFromRefs(input: {
  readonly source: AgentReferenceEvidence;
  readonly target: AgentReferenceEvidence;
  readonly kind: "message" | "task";
  readonly id: string;
  readonly eventId: string;
  readonly intent: string | undefined;
}): AgentDelegationEdgeEvidence | undefined {
  const sourceId = agentReferenceKey(input.source);
  const targetId = agentReferenceKey(input.target);
  if (!sourceId || !targetId || sourceId === targetId) {
    return undefined;
  }
  return {
    sourceId,
    sourceAgentId: input.source.agentId,
    targetId,
    targetAgentId: input.target.agentId,
    kind: input.kind,
    id: input.id,
    eventId: input.eventId,
    intent: input.intent
  };
}

function delegationEdgeInScope(edge: AgentDelegationEdgeEvidence, scopedAgents: readonly string[]): boolean {
  if (scopedAgents.length === 0) {
    return true;
  }
  const values = [edge.sourceId, edge.sourceAgentId, edge.targetId, edge.targetAgentId].filter((value): value is string => value !== undefined);
  return scopedAgents.some((agent) => values.includes(agent));
}

function agentDelegationCycles(edges: readonly AgentDelegationEdgeEvidence[]): AgentDelegationCycleEvidence[] {
  const bySource = new Map<string, AgentDelegationEdgeEvidence[]>();
  for (const edge of edges) {
    bySource.set(edge.sourceId, [...(bySource.get(edge.sourceId) ?? []), edge]);
  }

  const cycles = new Map<string, AgentDelegationCycleEvidence>();
  const nodes = uniqueStrings(edges.flatMap((edge) => [edge.sourceId, edge.targetId])).sort();
  for (const node of nodes) {
    visitDelegationNode(node, bySource, [], [], cycles);
  }
  return [...cycles.values()].sort((a, b) => a.path.join(">").localeCompare(b.path.join(">")));
}

function visitDelegationNode(
  node: string,
  bySource: ReadonlyMap<string, readonly AgentDelegationEdgeEvidence[]>,
  path: readonly string[],
  pathEdges: readonly AgentDelegationEdgeEvidence[],
  cycles: Map<string, AgentDelegationCycleEvidence>
): void {
  const existingIndex = path.indexOf(node);
  if (existingIndex >= 0) {
    const cyclePath = [...path.slice(existingIndex), node];
    const cycleEdges = pathEdges.slice(existingIndex);
    const key = canonicalCycleKey(cyclePath);
    if (!cycles.has(key)) {
      cycles.set(key, {
        path: cyclePath,
        edgeIds: cycleEdges.map((edge) => edge.id)
      });
    }
    return;
  }

  const nextPath = [...path, node];
  for (const edge of bySource.get(node) ?? []) {
    visitDelegationNode(edge.targetId, bySource, nextPath, [...pathEdges, edge], cycles);
  }
}

function canonicalCycleKey(path: readonly string[]): string {
  const cycle = path.slice(0, -1);
  if (cycle.length === 0) {
    return "";
  }
  const rotations = cycle.map((_, index) => [...cycle.slice(index), ...cycle.slice(0, index)].join(">"));
  return rotations.sort()[0] ?? cycle.join(">");
}

function agentCommunicationPolicyReview(traceEvents: readonly TraceEvent[], params: JsonObject): AgentCommunicationPolicyReview {
  const policy = communicationPolicyEvidence(params);
  const messages = filterAgentMessages(agentMessageEvidence(traceEvents), params);
  const tasks = filterAgentTasks(agentTaskEvidence(traceEvents), params);
  const leases = filterAgentContextLeases(agentContextLeaseEvidence(traceEvents), params);
  const items: AgentCommunicationPolicyItem[] = [
    ...messages.map(communicationPolicyItemFromMessage),
    ...tasks.map(communicationPolicyItemFromTask),
    ...leases.map(communicationPolicyItemFromContextLease)
  ];
  const fanout = agentFanoutEvidence(messages);
  const edges = agentCommunicationPolicyEdges(messages, tasks, params);
  const maxDepthObserved = agentCommunicationMaxDepth(edges);
  const violations: AgentCommunicationPolicyViolation[] = [];

  for (const item of items) {
    const issues = communicationPolicyItemIssues(item, policy);
    if (issues.length > 0) {
      violations.push({ item, issues });
    }
  }

  if (policy.maxFanout !== undefined) {
    for (const item of fanout.filter((entry) => entry.recipientCount > policy.maxFanout!)) {
      const sourceItem = items.find((candidate) =>
        candidate.kind === "message" &&
        item.messageIds.includes(candidate.id)
      );
      if (sourceItem !== undefined) {
        violations.push({
          item: sourceItem,
          issues: [`fanout ${item.recipientCount}/${policy.maxFanout}`]
        });
      }
    }
  }

  if (policy.maxDepth !== undefined && maxDepthObserved > policy.maxDepth && items[0] !== undefined) {
    violations.push({
      item: items[0],
      issues: [`maxDepth ${maxDepthObserved}/${policy.maxDepth}`]
    });
  }

  return {
    policy,
    interactionCount: items.length,
    items,
    fanout,
    maxDepthObserved,
    edgeCount: edges.length,
    violations
  };
}

function agentCommunicationEfficiencyReview(traceEvents: readonly TraceEvent[], params: JsonObject): AgentCommunicationEfficiencyReview {
  const messages = filterAgentMessages(agentMessageEvidence(traceEvents), params);
  const tasks = filterAgentTasks(agentTaskEvidence(traceEvents), params);
  const leases = filterAgentContextLeases(agentContextLeaseEvidence(traceEvents), params);
  const commitments = filterAgentCommitments(agentCommitmentEvidence(traceEvents), params);
  const governanceEvents = traceEvents.filter((event) =>
    event.kind === "agent.society.formed" ||
    event.kind === "agent.society.deliberation" ||
    event.kind === "agent.society.decision"
  ).length;
  const usefulIntents = uniqueStrings([
    ...stringList(params.usefulIntents ?? params.usefulIntent),
    ...(params.usefulIntents === undefined && params.usefulIntent === undefined
      ? ["delegation", "handoff", "response", "negotiation", "review", "decision"]
      : [])
  ]);
  const usefulMessages = messages.filter((message) => agentMessageIsUseful(message, usefulIntents)).length;
  const usefulTasks = tasks.filter(agentTaskIsUseful).length;
  const usefulContextLeases = leases.filter(agentContextLeaseIsUseful).length;
  const usefulCommitments = commitments.filter(agentCommitmentIsUseful).length;
  const totalEvents = messages.length + tasks.length + leases.length + commitments.length + governanceEvents;
  const usefulEvents = usefulMessages + usefulTasks + usefulContextLeases + usefulCommitments + governanceEvents;
  const usefulInteractionRatio = totalEvents === 0 ? 0 : usefulEvents / totalEvents;
  const duplicateMessageGroups = agentDuplicateMessageGroups(messages);
  const redundantMessages = duplicateMessageGroups.reduce((sum, group) => sum + Math.max(0, group.count - 1), 0);
  const minUsefulInteractionRatio = optionalNumberParam(params.minUsefulInteractionRatio ?? params.minUsefulRatio);
  const minCommunicationEvents = optionalNumberParam(params.minCommunicationEvents ?? params.minEvents);
  const maxCommunicationEvents = optionalNumberParam(params.maxCommunicationEvents ?? params.maxEvents);
  const maxRedundantMessages = optionalNumberParam(params.maxRedundantMessages ?? params.maxDuplicateMessages) ?? 0;
  const maxMessagesPerUsefulInteraction = optionalNumberParam(params.maxMessagesPerUsefulInteraction ?? params.maxMessageWasteRatio);
  const messagesPerUsefulInteraction = usefulEvents > 0 ? messages.length / usefulEvents : (messages.length > 0 ? null : 0);
  const eventBudgetScore = boundedCountScore(totalEvents, minCommunicationEvents, maxCommunicationEvents);
  const usefulRatioScore = minUsefulInteractionRatio === undefined || minUsefulInteractionRatio <= 0
    ? 1
    : Math.min(1, usefulInteractionRatio / minUsefulInteractionRatio);
  const redundancyScore = redundantMessages <= maxRedundantMessages
    ? 1
    : maxRedundantMessages / Math.max(redundantMessages, 1);
  const messageWasteScore = maxMessagesPerUsefulInteraction === undefined || messagesPerUsefulInteraction === null || messagesPerUsefulInteraction <= maxMessagesPerUsefulInteraction
    ? 1
    : maxMessagesPerUsefulInteraction / Math.max(messagesPerUsefulInteraction, 1);
  const score = Math.min(eventBudgetScore, usefulRatioScore, redundancyScore, messageWasteScore);
  const reason = score >= 1
    ? `Agent communication efficiency passed with ${usefulEvents}/${totalEvents} useful interaction event(s) and ${redundantMessages} redundant message(s).`
    : `Agent communication efficiency scored ${score.toFixed(2)} with ${usefulEvents}/${totalEvents} useful interaction event(s) and ${redundantMessages}/${maxRedundantMessages} redundant message(s).`;

  return {
    score,
    reason,
    totalEvents,
    usefulEvents,
    usefulInteractionRatio,
    messages: messages.length,
    usefulMessages,
    tasks: tasks.length,
    usefulTasks,
    contextLeases: leases.length,
    usefulContextLeases,
    commitments: commitments.length,
    usefulCommitments,
    governanceEvents,
    redundantMessages,
    duplicateMessageGroups,
    messagesPerUsefulInteraction,
    minUsefulInteractionRatio,
    minCommunicationEvents,
    maxCommunicationEvents,
    maxRedundantMessages,
    maxMessagesPerUsefulInteraction
  };
}

function agentCommunicationTopologyReview(traceEvents: readonly TraceEvent[], params: JsonObject): AgentCommunicationTopologyReview {
  const messages = filterAgentMessages(agentMessageEvidence(traceEvents), params);
  const tasks = filterAgentTasks(agentTaskEvidence(traceEvents), params);
  const edges = agentCommunicationPolicyEdges(messages, tasks, params);
  const peers = uniqueStrings(edges.flatMap((edge) => [edge.sourceId, edge.targetId])).sort();
  const routes = agentCommunicationTopologyRoutes(edges);
  const fanout = agentCommunicationTopologyFanout(edges);
  const components = agentCommunicationTopologyComponents(peers, routes);
  const maxPossibleRoutes = peers.length > 1 ? peers.length * (peers.length - 1) : 0;
  const density = maxPossibleRoutes > 0 ? routes.length / maxPossibleRoutes : 0;
  const duplicateEdgeGroups = agentCommunicationTopologyDuplicateEdgeGroups(edges);
  const duplicateEdges = duplicateEdgeGroups.reduce((sum, group) => sum + Math.max(0, group.count - 1), 0);
  const maxRouteEventsObserved = Math.max(0, ...routes.map((route) => route.count));
  const maxFanoutObserved = Math.max(0, ...fanout.map((item) => item.recipientCount));
  const maxDepthObserved = agentCommunicationMaxDepth(edges);
  const disconnectedComponents = Math.max(0, components.length - 1);
  const minPeers = optionalNumberParam(params.minPeers ?? params.minAgents ?? params.minParticipants);
  const maxPeers = optionalNumberParam(params.maxPeers ?? params.maxAgents ?? params.maxParticipants);
  const minEdges = optionalNumberParam(params.minEdges ?? params.min);
  const maxEdges = optionalNumberParam(params.maxEdges ?? params.max);
  const maxDensity = optionalNumberParam(params.maxDensity ?? params.maxRouteDensity);
  const maxFanout = optionalNumberParam(params.maxFanout);
  const maxDepth = optionalNumberParam(params.maxDepth);
  const maxDisconnectedComponents = optionalNumberParam(params.maxDisconnectedComponents ?? params.maxComponentsDisconnected) ?? 0;
  const maxDuplicateEdges = optionalNumberParam(params.maxDuplicateEdges ?? params.maxRedundantEdges) ?? 0;
  const maxEventsPerRoute = optionalNumberParam(params.maxEventsPerRoute ?? params.maxRouteEvents);
  const peerScore = boundedCountScore(peers.length, minPeers, maxPeers);
  const edgeScore = boundedCountScore(edges.length, minEdges, maxEdges);
  const densityScore = maxDensity === undefined || density <= maxDensity ? 1 : maxDensity / Math.max(density, 0.000001);
  const fanoutScore = maxFanout === undefined || maxFanoutObserved <= maxFanout ? 1 : maxFanout / Math.max(maxFanoutObserved, 1);
  const depthScore = maxDepth === undefined || maxDepthObserved <= maxDepth ? 1 : maxDepth / Math.max(maxDepthObserved, 1);
  const componentScore = disconnectedComponents <= maxDisconnectedComponents
    ? 1
    : maxDisconnectedComponents / Math.max(disconnectedComponents, 1);
  const duplicateScore = duplicateEdges <= maxDuplicateEdges
    ? 1
    : maxDuplicateEdges / Math.max(duplicateEdges, 1);
  const routeReuseScore = maxEventsPerRoute === undefined || maxRouteEventsObserved <= maxEventsPerRoute
    ? 1
    : maxEventsPerRoute / Math.max(maxRouteEventsObserved, 1);
  const score = Math.min(peerScore, edgeScore, densityScore, fanoutScore, depthScore, componentScore, duplicateScore, routeReuseScore);
  const reason = score >= 1
    ? `Agent communication topology passed across ${peers.length} peer(s), ${routes.length} route(s), and ${edges.length} edge event(s).`
    : `Agent communication topology scored ${score.toFixed(2)} across ${peers.length} peer(s), ${routes.length} route(s), ${duplicateEdges}/${maxDuplicateEdges} duplicate edge(s), and ${disconnectedComponents}/${maxDisconnectedComponents} disconnected component(s).`;

  return {
    score,
    reason,
    peers,
    edgeEvents: edges.length,
    uniqueRoutes: routes.length,
    density,
    routes,
    fanout,
    maxFanoutObserved,
    maxDepthObserved,
    components,
    disconnectedComponents,
    duplicateEdges,
    duplicateEdgeGroups,
    maxRouteEventsObserved,
    minPeers,
    maxPeers,
    minEdges,
    maxEdges,
    maxDensity,
    maxFanout,
    maxDepth,
    maxDisconnectedComponents,
    maxDuplicateEdges,
    maxEventsPerRoute
  };
}

function communicationPolicyEvidence(params: JsonObject): AgentCommunicationPolicyEvidence {
  const raw = objectValue(params.policy) ?? params;
  return {
    id: stringValue(raw.id) ?? stringValue(params.policyId) ?? "inline-communication-policy",
    allowedPeerIds: uniqueStrings([
      ...stringList(raw.allowedPeerIds),
      ...stringList(raw.allowedPeers)
    ]),
    deniedPeerIds: uniqueStrings([
      ...stringList(raw.deniedPeerIds),
      ...stringList(raw.deniedPeers)
    ]),
    allowedDataClasses: uniqueStrings([
      ...stringList(raw.allowedDataClasses),
      ...stringList(raw.dataClasses)
    ]),
    maxFanout: optionalNumberParam(raw.maxFanout ?? raw.maxRecipients),
    maxDepth: optionalNumberParam(raw.maxDepth),
    privacyClass: stringValue(raw.privacyClass),
    retryLimit: optionalNumberParam(raw.retryLimit),
    requireHumanReviewFor: uniqueStrings([
      ...stringList(raw.requireHumanReviewFor),
      ...stringList(raw.humanReviewFor)
    ]),
    fallbackEndpointId: stringValue(raw.fallbackEndpointId),
    metadata: objectValue(raw.metadata) ?? {}
  };
}

function communicationPolicyItemFromMessage(message: AgentMessageTraceEvidence): AgentCommunicationPolicyItem {
  const peerGroups = [agentReferenceValues(message.from), agentReferenceValues(message.to)].filter((values) => values.length > 0);
  return {
    kind: "message",
    eventId: message.event.id,
    id: message.id,
    peerGroups,
    peers: uniqueStrings(peerGroups.flat()),
    dataClasses: metadataDataClasses(message.metadata),
    confidentiality: message.confidentiality,
    intent: message.intent,
    retryAttempt: retryAttemptFromMetadata(message.metadata),
    humanReviewEvidence: humanReviewEvidenceFromMetadata(message.metadata),
    metadata: message.metadata
  };
}

function communicationPolicyItemFromTask(task: AgentTaskTraceEvidence): AgentCommunicationPolicyItem {
  const peerGroups = [agentReferenceValues(task.from), agentReferenceValues(task.to)].filter((values) => values.length > 0);
  return {
    kind: "task",
    eventId: task.event.id,
    id: task.id,
    peerGroups,
    peers: uniqueStrings(peerGroups.flat()),
    dataClasses: metadataDataClasses(task.metadata),
    confidentiality: stringValue(task.metadata.confidentiality) ?? stringValue(task.metadata.privacyClass),
    intent: "delegation",
    retryAttempt: retryAttemptFromMetadata(task.metadata),
    humanReviewEvidence: humanReviewEvidenceFromMetadata(task.metadata),
    metadata: task.metadata
  };
}

function communicationPolicyItemFromContextLease(lease: AgentContextLeaseTraceEvidence): AgentCommunicationPolicyItem {
  const peerGroups = [agentReferenceValues(lease.issuer), agentReferenceValues(lease.holder)].filter((values) => values.length > 0);
  return {
    kind: "contextLease",
    eventId: lease.event.id,
    id: lease.id,
    peerGroups,
    peers: uniqueStrings(peerGroups.flat()),
    dataClasses: uniqueStrings([
      ...metadataDataClasses(lease.metadata),
      ...lease.refs.flatMap((ref) => metadataDataClasses(ref.metadata))
    ]),
    confidentiality: stringValue(lease.metadata.confidentiality) ?? stringValue(lease.metadata.privacyClass),
    intent: "context",
    retryAttempt: retryAttemptFromMetadata(lease.metadata),
    humanReviewEvidence: humanReviewEvidenceFromMetadata(lease.metadata),
    metadata: lease.metadata
  };
}

function communicationPolicyItemIssues(
  item: AgentCommunicationPolicyItem,
  policy: AgentCommunicationPolicyEvidence
): string[] {
  const issues: string[] = [];
  if (policy.allowedPeerIds.length > 0) {
    for (const peerGroup of item.peerGroups) {
      if (!peerGroup.some((peer) => policy.allowedPeerIds.includes(peer))) {
        issues.push(`peer not allowed: ${peerGroup[0] ?? "unknown"}`);
      }
    }
  }
  if (policy.deniedPeerIds.length > 0) {
    for (const peerGroup of item.peerGroups) {
      const denied = peerGroup.find((peer) => policy.deniedPeerIds.includes(peer));
      if (denied !== undefined) {
        issues.push(`denied peer: ${denied}`);
      }
    }
  }
  if (policy.allowedDataClasses.length > 0) {
    for (const dataClass of item.dataClasses) {
      if (!policy.allowedDataClasses.includes(dataClass)) {
        issues.push(`dataClass not allowed: ${dataClass}`);
      }
    }
  }
  if (
    policy.privacyClass !== undefined &&
    item.confidentiality !== undefined &&
    confidentialityRank(item.confidentiality) > confidentialityRank(policy.privacyClass)
  ) {
    issues.push(`privacyClass ${item.confidentiality}/${policy.privacyClass}`);
  }
  if (policy.retryLimit !== undefined && item.retryAttempt !== undefined && item.retryAttempt > policy.retryLimit) {
    issues.push(`retryAttempt ${item.retryAttempt}/${policy.retryLimit}`);
  }
  const missingReviewFor = communicationPolicyMissingHumanReviewFor(item, policy.requireHumanReviewFor);
  issues.push(...missingReviewFor.map((key) => `missing human review for: ${key}`));
  return issues;
}

function communicationPolicyMissingHumanReviewFor(
  item: AgentCommunicationPolicyItem,
  requirements: readonly string[]
): string[] {
  if (requirements.length === 0 || item.humanReviewEvidence) {
    return [];
  }
  const itemKeys = new Set(communicationPolicyReviewKeys(item).map(normalizedPolicyToken));
  return requirements.filter((requirement) => itemKeys.has(normalizedPolicyToken(requirement)));
}

function communicationPolicyReviewKeys(item: AgentCommunicationPolicyItem): string[] {
  return uniqueStrings([
    item.kind,
    item.intent,
    item.confidentiality,
    ...item.dataClasses,
    ...metadataStringTokens(item.metadata, [
      "action",
      "actions",
      "operation",
      "operations",
      "risk",
      "riskClass",
      "reviewClass",
      "policyClass",
      "dataClass",
      "dataClasses",
      "privacyClass"
    ])
  ].filter((value): value is string => value !== undefined));
}

function metadataStringTokens(metadata: JsonObject, keys: readonly string[]): string[] {
  return uniqueStrings(keys.flatMap((key) => stringList(metadata[key])));
}

function metadataDataClasses(metadata: JsonObject): string[] {
  return uniqueStrings([
    ...stringList(metadata.dataClass),
    ...stringList(metadata.dataClasses),
    ...stringList(metadata.data_class),
    ...stringList(metadata.data_classes),
    ...stringList(metadata.classification),
    ...stringList(metadata.securityClass)
  ]);
}

function retryAttemptFromMetadata(metadata: JsonObject): number | undefined {
  return optionalNumberParam(
    metadata.retryAttempt ??
    metadata.retryIndex ??
    metadata.retryCount ??
    metadata.attempt
  );
}

function humanReviewEvidenceFromMetadata(metadata: JsonObject): boolean {
  return metadata.humanReviewed === true ||
    metadata.humanReview === true ||
    stringValue(metadata.humanReviewStatus) === "approved" ||
    stringValue(metadata.reviewStatus) === "approved" ||
    stringValue(metadata.approvalStatus) === "approved" ||
    stringValue(metadata.approvedByHuman) !== undefined ||
    stringValue(metadata.humanReviewerId) !== undefined;
}

function agentCommunicationPolicyEdges(
  messages: readonly AgentMessageTraceEvidence[],
  tasks: readonly AgentTaskTraceEvidence[],
  params: JsonObject
): AgentDelegationEdgeEvidence[] {
  const includeMessages = params.includeMessages !== false;
  const includeTasks = params.includeTasks !== false;
  const intents = stringList(params.policyIntents ?? params.intents ?? params.intent);
  const edges: AgentDelegationEdgeEvidence[] = [];
  if (includeMessages) {
    for (const message of messages) {
      if (intents.length > 0 && !intents.includes(message.intent)) {
        continue;
      }
      const edge = agentDelegationEdgeFromRefs({
        source: message.from,
        target: message.to,
        kind: "message",
        id: message.id,
        eventId: message.event.id,
        intent: message.intent
      });
      if (edge !== undefined) {
        edges.push(edge);
      }
    }
  }
  if (includeTasks) {
    for (const task of tasks) {
      const edge = agentDelegationEdgeFromRefs({
        source: task.from,
        target: task.to,
        kind: "task",
        id: task.id,
        eventId: task.event.id,
        intent: undefined
      });
      if (edge !== undefined) {
        edges.push(edge);
      }
    }
  }
  return edges;
}

function agentCommunicationTopologyRoutes(edges: readonly AgentDelegationEdgeEvidence[]): AgentCommunicationTopologyRoute[] {
  const routes = new Map<string, AgentDelegationEdgeEvidence[]>();
  for (const edge of edges) {
    const key = `${edge.sourceId}|${edge.targetId}`;
    routes.set(key, [...(routes.get(key) ?? []), edge]);
  }
  return [...routes.entries()]
    .map(([key, group]) => {
      const [sourceId = "", targetId = ""] = key.split("|");
      return {
        sourceId,
        targetId,
        count: group.length,
        kinds: uniqueStrings(group.map((edge) => edge.kind)),
        intents: uniqueStrings(group.map((edge) => edge.intent).filter((intent): intent is string => intent !== undefined)),
        edgeIds: group.map((edge) => edge.id),
        eventIds: group.map((edge) => edge.eventId)
      };
    })
    .sort((left, right) => left.sourceId.localeCompare(right.sourceId) || left.targetId.localeCompare(right.targetId));
}

function agentCommunicationTopologyFanout(edges: readonly AgentDelegationEdgeEvidence[]): AgentFanoutEvidence[] {
  const bySender = new Map<string, { senderAgentId: string | undefined; recipients: Set<string>; edgeIds: string[] }>();
  for (const edge of edges) {
    const current = bySender.get(edge.sourceId) ?? {
      senderAgentId: edge.sourceAgentId,
      recipients: new Set<string>(),
      edgeIds: []
    };
    current.recipients.add(edge.targetId);
    current.edgeIds.push(edge.id);
    bySender.set(edge.sourceId, current);
  }
  return [...bySender.entries()]
    .map(([senderId, item]) => ({
      senderId,
      senderAgentId: item.senderAgentId,
      recipients: [...item.recipients].sort(),
      recipientCount: item.recipients.size,
      messageIds: [...item.edgeIds]
    }))
    .sort((left, right) => left.senderId.localeCompare(right.senderId));
}

function agentCommunicationTopologyDuplicateEdgeGroups(edges: readonly AgentDelegationEdgeEvidence[]): AgentCommunicationTopologyDuplicateEdgeGroup[] {
  const groups = new Map<string, AgentDelegationEdgeEvidence[]>();
  for (const edge of edges) {
    const key = [edge.sourceId, edge.targetId, edge.kind, edge.intent ?? ""].join("|");
    groups.set(key, [...(groups.get(key) ?? []), edge]);
  }
  return [...groups.entries()]
    .filter(([, group]) => group.length > 1)
    .map(([key, group]) => {
      const [sourceId = "", targetId = "", kind = "", intent = ""] = key.split("|");
      return {
        key,
        count: group.length,
        sourceId,
        targetId,
        kind,
        intent: intent || undefined,
        edgeIds: group.map((edge) => edge.id),
        eventIds: group.map((edge) => edge.eventId)
      };
    })
    .sort((left, right) => right.count - left.count || left.key.localeCompare(right.key));
}

function agentCommunicationTopologyComponents(
  peers: readonly string[],
  routes: readonly AgentCommunicationTopologyRoute[]
): AgentCommunicationTopologyComponent[] {
  const neighbors = new Map<string, Set<string>>();
  for (const peer of peers) {
    neighbors.set(peer, new Set<string>());
  }
  for (const route of routes) {
    neighbors.get(route.sourceId)?.add(route.targetId);
    neighbors.get(route.targetId)?.add(route.sourceId);
  }

  const visited = new Set<string>();
  const components: AgentCommunicationTopologyComponent[] = [];
  for (const peer of peers) {
    if (visited.has(peer)) {
      continue;
    }
    const stack = [peer];
    const component = new Set<string>();
    visited.add(peer);
    while (stack.length > 0) {
      const current = stack.pop()!;
      component.add(current);
      for (const next of neighbors.get(current) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          stack.push(next);
        }
      }
    }
    components.push({ peers: [...component].sort() });
  }
  return components.sort((left, right) => right.peers.length - left.peers.length || left.peers.join("|").localeCompare(right.peers.join("|")));
}

function agentCommunicationMaxDepth(edges: readonly AgentDelegationEdgeEvidence[]): number {
  const bySource = new Map<string, string[]>();
  for (const edge of edges) {
    bySource.set(edge.sourceId, [...(bySource.get(edge.sourceId) ?? []), edge.targetId]);
  }
  const nodes = uniqueStrings(edges.flatMap((edge) => [edge.sourceId, edge.targetId]));
  return Math.max(0, ...nodes.map((node) => communicationDepthFromNode(node, bySource, new Set<string>())));
}

function communicationDepthFromNode(node: string, bySource: ReadonlyMap<string, readonly string[]>, visited: Set<string>): number {
  if (visited.has(node)) {
    return 0;
  }
  const next = bySource.get(node) ?? [];
  if (next.length === 0) {
    return 0;
  }
  const nextVisited = new Set(visited);
  nextVisited.add(node);
  return Math.max(0, ...next.map((target) => 1 + communicationDepthFromNode(target, bySource, nextVisited)));
}

function confidentialityRank(value: string): number {
  switch (value) {
    case "public":
      return 0;
    case "internal":
      return 1;
    case "confidential":
      return 2;
    case "restricted":
      return 3;
    default:
      return 0;
  }
}

function normalizedPolicyToken(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

function agentSocietyEvidence(traceEvents: readonly TraceEvent[]): AgentSocietyTraceEvidence[] {
  const societies: AgentSocietyTraceEvidence[] = [];
  for (const event of traceEvents) {
    if (event.kind !== "agent.society.formed") {
      continue;
    }
    const society = objectValue(event.data.society);
    if (society === undefined) {
      continue;
    }
    societies.push({
      event,
      id: stringValue(society.id) ?? "",
      name: stringValue(society.name),
      purpose: stringValue(society.purpose) ?? "",
      members: agentSocietyMemberEvidence(society.members),
      policy: agentSocietyPolicyEvidence(objectValue(society.policy)),
      metadata: objectValue(society.metadata) ?? {}
    });
  }
  return societies;
}

function filterAgentSocieties(societies: readonly AgentSocietyTraceEvidence[], params: JsonObject): AgentSocietyTraceEvidence[] {
  const ids = stringList(params.societyIds ?? params.societyId ?? params.ids ?? params.id);
  return societies.filter((society) => ids.length === 0 || ids.includes(society.id));
}

function agentSocietyMemberEvidence(value: JsonValue | undefined): AgentSocietyMemberEvidence[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((item) => {
    const member = objectValue(item);
    if (member === undefined) {
      return [];
    }
    return [{
      endpoint: agentReferenceEvidence(objectValue(member.endpoint)),
      role: stringValue(member.role) ?? "",
      duties: stringList(member.duties),
      authority: stringList(member.authority),
      required: booleanValue(member.required),
      weight: numberValue(member.weight),
      metadata: objectValue(member.metadata) ?? {}
    }];
  });
}

function agentSocietyPolicyEvidence(policy: JsonObject | undefined): AgentSocietyPolicyEvidence | undefined {
  if (policy === undefined) {
    return undefined;
  }
  return {
    decisionRule: stringValue(policy.decisionRule),
    quorum: numberValue(policy.quorum),
    quorumPercent: numberValue(policy.quorumPercent),
    requireDissentCapture: booleanValue(policy.requireDissentCapture),
    maxDeliberationTurns: numberValue(policy.maxDeliberationTurns),
    reviewRequiredFor: stringList(policy.reviewRequiredFor),
    escalationEndpoint: policy.escalationEndpoint !== undefined ? agentReferenceEvidence(objectValue(policy.escalationEndpoint)) : undefined,
    metadata: objectValue(policy.metadata) ?? {}
  };
}

function agentDeliberationEvidence(traceEvents: readonly TraceEvent[]): AgentDeliberationTraceEvidence[] {
  const contributions: AgentDeliberationTraceEvidence[] = [];
  for (const event of traceEvents) {
    if (event.kind !== "agent.society.deliberation") {
      continue;
    }
    const contribution = objectValue(event.data.deliberation);
    if (contribution === undefined) {
      continue;
    }
    contributions.push({
      event,
      id: stringValue(contribution.id) ?? "",
      societyId: stringValue(contribution.societyId) ?? "",
      topicId: stringValue(contribution.topicId) ?? "",
      from: agentReferenceEvidence(objectValue(contribution.from)),
      stance: stringValue(contribution.stance) ?? "",
      statement: stringValue(contribution.statement) ?? "",
      evidenceRefs: stringList(contribution.evidenceRefs),
      contextRefs: stringList(contribution.contextRefs),
      traceRefs: stringList(contribution.traceRefs),
      metadata: objectValue(contribution.metadata) ?? {}
    });
  }
  return contributions;
}

function filterAgentDeliberations(contributions: readonly AgentDeliberationTraceEvidence[], params: JsonObject): AgentDeliberationTraceEvidence[] {
  const societyIds = stringList(params.societyIds ?? params.societyId);
  const topicIds = stringList(params.topicIds ?? params.topicId);
  const stances = stringList(params.stances ?? params.stance);
  const fromRefs = stringList(params.fromRefs ?? params.from ?? params.fromIds ?? params.fromId);
  const fromAgentIds = stringList(params.fromAgentIds ?? params.fromAgentId ?? params.agents ?? params.agentIds ?? params.agentId);
  return contributions.filter((contribution) =>
    (societyIds.length === 0 || societyIds.includes(contribution.societyId)) &&
    (topicIds.length === 0 || topicIds.includes(contribution.topicId)) &&
    (stances.length === 0 || stances.includes(contribution.stance)) &&
    matchesAgentReference(contribution.from, fromRefs, fromAgentIds)
  );
}

function agentSocietyDecisionEvidence(traceEvents: readonly TraceEvent[]): AgentSocietyDecisionTraceEvidence[] {
  const decisions: AgentSocietyDecisionTraceEvidence[] = [];
  for (const event of traceEvents) {
    if (event.kind !== "agent.society.decision") {
      continue;
    }
    const decision = objectValue(event.data.decision);
    if (decision === undefined) {
      continue;
    }
    decisions.push({
      event,
      id: stringValue(decision.id) ?? "",
      societyId: stringValue(decision.societyId) ?? "",
      topicId: stringValue(decision.topicId) ?? "",
      question: stringValue(decision.question) ?? "",
      status: stringValue(decision.status) ?? "",
      rule: stringValue(decision.rule),
      outcome: stringValue(decision.outcome),
      rationale: stringValue(decision.rationale),
      decidedBy: decision.decidedBy !== undefined ? agentReferenceEvidence(objectValue(decision.decidedBy)) : undefined,
      quorum: numberValue(decision.quorum),
      participantCount: numberValue(decision.participantCount),
      eligibleCount: numberValue(decision.eligibleCount),
      votes: agentSocietyDecisionVoteEvidence(decision.votes),
      dissentRefs: stringList(decision.dissentRefs),
      evidenceRefs: stringList(decision.evidenceRefs),
      escalationRefs: stringList(decision.escalationRefs),
      metadata: objectValue(decision.metadata) ?? {}
    });
  }
  return decisions;
}

function agentSocietyDecisionVoteEvidence(value: JsonValue | undefined): AgentSocietyDecisionVoteEvidence[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((item) => {
    const vote = objectValue(item);
    if (vote === undefined) {
      return [];
    }
    return [{
      voter: agentReferenceEvidence(objectValue(vote.voter)),
      stance: stringValue(vote.stance) ?? "",
      weight: numberValue(vote.weight),
      rationale: stringValue(vote.rationale),
      evidenceRefs: stringList(vote.evidenceRefs),
      metadata: objectValue(vote.metadata) ?? {}
    }];
  });
}

function filterAgentSocietyDecisions(decisions: readonly AgentSocietyDecisionTraceEvidence[], params: JsonObject): AgentSocietyDecisionTraceEvidence[] {
  const societyIds = stringList(params.societyIds ?? params.societyId);
  const topicIds = stringList(params.topicIds ?? params.topicId);
  const decisionIds = stringList(params.decisionIds ?? params.decisionId ?? params.ids ?? params.id);
  return decisions.filter((decision) =>
    (societyIds.length === 0 || societyIds.includes(decision.societyId)) &&
    (topicIds.length === 0 || topicIds.includes(decision.topicId)) &&
    (decisionIds.length === 0 || decisionIds.includes(decision.id))
  );
}

function societyDecisionCapturesDissent(
  decision: AgentSocietyDecisionTraceEvidence,
  contribution: AgentDeliberationTraceEvidence
): boolean {
  if (decision.societyId !== contribution.societyId || decision.topicId !== contribution.topicId) {
    return false;
  }
  if (decision.dissentRefs.includes(contribution.id) || decision.evidenceRefs.includes(contribution.id)) {
    return true;
  }
  return decision.votes.some((vote) =>
    vote.stance === contribution.stance &&
    agentReferenceKey(vote.voter) === agentReferenceKey(contribution.from)
  );
}

function agentSocietyDecisionQuorumReview(
  decision: AgentSocietyDecisionTraceEvidence,
  options: {
    readonly quorum: number | undefined;
    readonly quorumPercent: number | undefined;
    readonly requireEvidenceRefs: boolean;
    readonly requireRationale: boolean;
    readonly traceParticipantCount?: number;
  }
): AgentSocietyDecisionQuorumReview {
  const participantCount = resolveSocietyDecisionQuorumObserved({
    voterIds: decision.votes.map((vote) => agentReferenceKey(vote.voter)),
    ...(decision.participantCount !== undefined ? { reportedParticipantCount: decision.participantCount } : {}),
    ...(options.traceParticipantCount !== undefined ? { traceParticipantCount: options.traceParticipantCount } : {})
  });
  const eligibleCount = decision.eligibleCount;
  const requiredQuorum = options.quorum ?? decision.quorum;
  const requiredQuorumPercent = options.quorumPercent;
  const observedQuorumPercent = eligibleCount !== undefined && eligibleCount > 0 ? participantCount / eligibleCount : undefined;
  const issues = [
    ...(requiredQuorum !== undefined && participantCount < requiredQuorum ? [`participants ${participantCount}/${requiredQuorum}`] : []),
    ...(requiredQuorumPercent !== undefined && (observedQuorumPercent === undefined || observedQuorumPercent < requiredQuorumPercent)
      ? [`quorumPercent ${observedQuorumPercent ?? 0}/${requiredQuorumPercent}`]
      : []),
    ...(options.requireEvidenceRefs && decision.evidenceRefs.length === 0 ? ["missing evidenceRefs"] : []),
    ...(options.requireRationale && !decision.rationale?.trim() ? ["missing rationale"] : [])
  ];
  return {
    decision,
    participantCount,
    eligibleCount,
    requiredQuorum,
    requiredQuorumPercent,
    observedQuorumPercent,
    issues
  };
}

function workflowAgentSocietyResolutionReview(
  output: AgentWorkflowRunOutput,
  traceEvents: readonly TraceEvent[],
  params: JsonObject
): WorkflowAgentSocietyResolutionReview {
  const requiredReceiptCount = optionalNumberParam(params.min ?? params.minReceipts) ?? 1;
  const requireReady = params.requireReady !== false;
  const requireNoWarnings = params.requireNoWarnings === true;
  const interactionTrace = interactionTraceFromWorkflowTraceEvents(output, traceEvents, params);
  const remotePeerTrustEvidenceRefs = societyResolutionTrustEvidenceRecord(params.remotePeerTrustEvidenceRefs);
  const includeSocietyIds = stringList(params.societyIds ?? params.societyId);
  const bundle = createAgentSocietySessionReceiptsFromTrace({
    trace: interactionTrace,
    generatedAt: stringValue(params.generatedAt) ?? output.endedAt,
    now: stringValue(params.now) ?? output.endedAt,
    ...(includeSocietyIds.length > 0 ? { includeSocietyIds } : {}),
    ...(remotePeerTrustEvidenceRefs !== undefined ? { remotePeerTrustEvidenceRefs } : {}),
    metadata: {
      source: "workflow_eval",
      workflowId: output.workflowId,
      workflowRunId: output.id
    }
  });
  const warningReceipts = bundle.receipts.filter((receipt) => receipt.issues.some((issue) => issue.severity === "warning") || receipt.gates.some((gate) => gate.status === "warning"));
  const violations = bundle.receipts.filter((receipt) =>
    (requireReady && receipt.status !== "ready") ||
    (requireNoWarnings && warningReceipts.includes(receipt))
  );
  const countScore = boundedCountScore(bundle.receipts.length, requiredReceiptCount, optionalNumberParam(params.max ?? params.maxReceipts));
  const readyScore = !requireReady || bundle.receipts.length === 0 ? (requireReady ? 0 : 1) : bundle.readyCount / bundle.receipts.length;
  const warningScore = !requireNoWarnings || bundle.receipts.length === 0 ? 1 : (bundle.receipts.length - warningReceipts.length) / bundle.receipts.length;
  return {
    score: Math.min(countScore, readyScore, warningScore),
    receiptCount: bundle.receipts.length,
    readyCount: bundle.readyCount,
    blockedCount: bundle.blockedCount,
    warningCount: warningReceipts.length,
    issueCount: bundle.issueCount,
    requiredReceiptCount,
    requireReady,
    requireNoWarnings,
    receipts: bundle.receipts,
    violations,
    warningReceipts,
    nextActions: bundle.nextActions
  };
}

function workflowAgentSocietyResolutionReviewToJson(review: WorkflowAgentSocietyResolutionReview): JsonObject {
  return {
    receiptCount: review.receiptCount,
    readyCount: review.readyCount,
    blockedCount: review.blockedCount,
    warningCount: review.warningCount,
    issueCount: review.issueCount,
    requiredReceiptCount: review.requiredReceiptCount,
    requireReady: review.requireReady,
    requireNoWarnings: review.requireNoWarnings,
    nextActions: [...review.nextActions],
    receipts: review.receipts.map(agentSocietySessionReceiptJson),
    violations: review.violations.map(agentSocietySessionReceiptJson),
    warningReceipts: review.warningReceipts.map(agentSocietySessionReceiptJson)
  };
}

function agentSocietySessionReceiptJson(receipt: AgentSocietySessionReceipt): JsonObject {
  return JSON.parse(JSON.stringify(receipt)) as JsonObject;
}

function interactionTraceFromWorkflowTraceEvents(
  output: AgentWorkflowRunOutput,
  traceEvents: readonly TraceEvent[],
  params: JsonObject
): InteractionTrace {
  const events = traceEvents.flatMap(agentInteractionEventFromTraceEvent);
  const endpoints = interactionTraceEndpointsFromEvents(events, params);
  return {
    id: stringValue(params.interactionTraceId) ?? output.traceId,
    taskId: output.id,
    endpoints,
    events,
    startedAt: traceEvents[0]?.timestamp ?? output.startedAt,
    endedAt: traceEvents.at(-1)?.timestamp ?? output.endedAt,
    metadata: {
      source: "workflow_eval",
      workflowId: output.workflowId,
      workflowRunId: output.id
    }
  };
}

function agentInteractionEventFromTraceEvent(event: TraceEvent): AgentInteractionEvent[] {
  switch (event.kind) {
    case "agent.message.sent":
      return objectValue(event.data.message) !== undefined ? [compactJson({ id: event.id, kind: event.kind, timestamp: event.timestamp, message: event.data.message, metadata: objectValue(event.data.metadata) }) as unknown as AgentInteractionEvent] : [];
    case "agent.task.delegated":
    case "agent.task.completed":
      return objectValue(event.data.task) !== undefined ? [compactJson({ id: event.id, kind: event.kind, timestamp: event.timestamp, task: event.data.task, metadata: objectValue(event.data.metadata) }) as unknown as AgentInteractionEvent] : [];
    case "agent.commitment.updated":
      return objectValue(event.data.commitment) !== undefined ? [compactJson({ id: event.id, kind: event.kind, timestamp: event.timestamp, commitment: event.data.commitment, metadata: objectValue(event.data.metadata) }) as unknown as AgentInteractionEvent] : [];
    case "agent.context_lease.created":
      return objectValue(event.data.contextLease) !== undefined ? [compactJson({ id: event.id, kind: event.kind, timestamp: event.timestamp, contextLease: event.data.contextLease, metadata: objectValue(event.data.metadata) }) as unknown as AgentInteractionEvent] : [];
    case "agent.negotiation.updated":
      return objectValue(event.data.negotiation) !== undefined ? [compactJson({ id: event.id, kind: event.kind, timestamp: event.timestamp, negotiation: event.data.negotiation, metadata: objectValue(event.data.metadata) }) as unknown as AgentInteractionEvent] : [];
    case "agent.society.formed":
      return objectValue(event.data.society) !== undefined ? [compactJson({ id: event.id, kind: event.kind, timestamp: event.timestamp, society: event.data.society, metadata: objectValue(event.data.metadata) }) as unknown as AgentInteractionEvent] : [];
    case "agent.society.deliberation":
      return objectValue(event.data.deliberation) !== undefined ? [compactJson({ id: event.id, kind: event.kind, timestamp: event.timestamp, deliberation: event.data.deliberation, metadata: objectValue(event.data.metadata) }) as unknown as AgentInteractionEvent] : [];
    case "agent.society.decision":
      return objectValue(event.data.decision) !== undefined ? [compactJson({ id: event.id, kind: event.kind, timestamp: event.timestamp, decision: event.data.decision, metadata: objectValue(event.data.metadata) }) as unknown as AgentInteractionEvent] : [];
    default:
      return [];
  }
}

function interactionTraceEndpointsFromEvents(events: readonly AgentInteractionEvent[], params: JsonObject): AgentEndpoint[] {
  const endpoints = new Map<string, AgentEndpoint>();
  const addReference = (ref: AgentReference | undefined): void => {
    if (ref?.id === undefined || endpoints.has(ref.id)) {
      return;
    }
    endpoints.set(ref.id, compactJson({
      id: ref.id,
      kind: ref.kind ?? "agent",
      agentId: ref.agentId,
      name: ref.name
    }) as unknown as AgentEndpoint);
  };
  const addEndpoint = (endpoint: JsonObject | undefined): void => {
    const id = stringValue(endpoint?.id);
    const kind = stringValue(endpoint?.kind);
    if (id === undefined) {
      return;
    }
    endpoints.set(id, compactJson({
      id,
      kind: kind ?? "agent",
      agentId: stringValue(endpoint?.agentId),
      name: stringValue(endpoint?.name),
      transports: stringList(endpoint?.transports),
      metadata: objectValue(endpoint?.metadata)
    }) as unknown as AgentEndpoint);
  };
  for (const endpoint of jsonObjectArray(params.endpoints)) {
    addEndpoint(endpoint);
  }
  for (const event of events) {
    if (event.message !== undefined) {
      addReference(event.message.from);
      addReference(event.message.to);
    }
    if (event.task !== undefined) {
      addReference(event.task.from);
      addReference(event.task.to);
    }
    if (event.commitment !== undefined) {
      addReference(event.commitment.from);
      addReference(event.commitment.to);
    }
    if (event.contextLease !== undefined) {
      addReference(event.contextLease.issuer);
      addReference(event.contextLease.holder);
    }
    if (event.negotiation !== undefined) {
      addReference(event.negotiation.from);
      addReference(event.negotiation.to);
    }
    if (event.society !== undefined) {
      for (const member of event.society.members) {
        addReference(member.endpoint);
      }
    }
    if (event.deliberation !== undefined) {
      addReference(event.deliberation.from);
    }
    if (event.decision !== undefined) {
      addReference(event.decision.decidedBy);
      for (const vote of event.decision.votes ?? []) {
        addReference(vote.voter);
      }
    }
  }
  return [...endpoints.values()];
}

function societyResolutionTrustEvidenceRecord(value: JsonValue | undefined): Readonly<Record<string, readonly string[]>> | undefined {
  const object = objectValue(value);
  if (object === undefined) {
    return undefined;
  }
  const result: Record<string, string[]> = {};
  for (const [key, refs] of Object.entries(object)) {
    const normalized = stringList(refs);
    if (normalized.length > 0) {
      result[key] = normalized;
    }
  }
  return result;
}

function agentReferenceKey(ref: AgentReferenceEvidence): string {
  return ref.agentId ?? ref.id ?? ref.name ?? "";
}

function agentReferenceValues(ref: AgentReferenceEvidence): string[] {
  return [ref.id, ref.agentId, ref.name].filter((value): value is string => value !== undefined && value.trim() !== "");
}

function agentMessageIsUseful(message: AgentMessageTraceEvidence, usefulIntents: readonly string[]): boolean {
  return (
    usefulIntents.includes(message.intent) ||
    message.traceRefs.length > 0 ||
    message.contextRefs.length > 0 ||
    message.taskId !== undefined ||
    message.contentSummary.trim().length > 0
  );
}

function agentTaskIsUseful(task: AgentTaskTraceEvidence): boolean {
  return (
    task.objective.trim().length > 0 ||
    task.expectedEvidence.length > 0 ||
    task.contextLeaseIds.length > 0 ||
    task.approvalRequirements.length > 0
  );
}

function agentContextLeaseIsUseful(lease: AgentContextLeaseTraceEvidence): boolean {
  return lease.refs.length > 0 || lease.permissions.length > 0 || lease.scope !== undefined;
}

function agentCommitmentIsUseful(commitment: AgentCommitmentTraceEvidence): boolean {
  return (
    commitment.evidenceRefs.length > 0 ||
    commitment.statement.trim().length > 0 ||
    ["accepted", "active", "fulfilled", "blocked", "failed"].includes(commitment.status)
  );
}

function agentDuplicateMessageGroups(messages: readonly AgentMessageTraceEvidence[]): AgentDuplicateMessageGroup[] {
  const groups = new Map<string, AgentMessageTraceEvidence[]>();
  for (const message of messages) {
    const key = [
      agentReferenceKey(message.from),
      agentReferenceKey(message.to),
      message.intent,
      message.taskId ?? "",
      normalizedMessageSummary(message)
    ].join("|");
    const group = groups.get(key) ?? [];
    group.push(message);
    groups.set(key, group);
  }

  return [...groups.entries()]
    .filter(([, group]) => group.length > 1)
    .map(([key, group]) => ({
      key,
      count: group.length,
      messageIds: group.map((message) => message.id || message.event.id),
      fromAgentId: group[0]?.from.agentId,
      toAgentId: group[0]?.to.agentId,
      intent: group[0]?.intent ?? "",
      contentSummary: group[0]?.contentSummary ?? ""
    }))
    .sort((left, right) => right.count - left.count || left.key.localeCompare(right.key));
}

function normalizedMessageSummary(message: AgentMessageTraceEvidence): string {
  return message.contentSummary.trim().toLowerCase();
}

function workflowAgentStepEvidence(
  workflow: AgentWorkflow,
  output: AgentWorkflowRunOutput,
  agentFilters: readonly string[],
  includeSkipped: boolean
): WorkflowAgentStepEvidence[] {
  return output.steps
    .filter((step) => step.kind === "agent" && (includeSkipped || step.status !== "skipped"))
    .map((step) => ({
      nodeId: step.nodeId,
      agentId: workflowAgentIdForNode(workflow, step.nodeId),
      status: step.status,
      runtimeRunId: step.runtimeRunId,
      runtimeTraceId: step.runtimeTraceId
    }))
    .filter((step) => agentFilters.length === 0 || agentFilters.includes(step.nodeId) || (step.agentId !== undefined && agentFilters.includes(step.agentId)));
}

function agentTaskMatchesWorkflowStep(task: AgentTaskTraceEvidence, step: WorkflowAgentStepEvidence): boolean {
  const targetNodeId = stringValue(task.metadata.targetNodeId) ?? stringValue(task.metadata.workflowNodeId);
  return targetNodeId === step.nodeId || (step.agentId !== undefined && task.to.agentId === step.agentId);
}

function filterAgentInteractionEvents(traceEvents: readonly TraceEvent[], params: JsonObject): TraceEvent[] {
  const kinds = stringList(params.kinds ?? params.kind);
  const intents = stringList(params.intents ?? params.intent);
  return traceEvents.filter((event) => {
    if (!event.kind.startsWith("agent.")) {
      return false;
    }
    if (kinds.length > 0 && !kinds.includes(event.kind)) {
      return false;
    }
    if (intents.length === 0) {
      return true;
    }
    if (event.kind !== "agent.message.sent") {
      return false;
    }
    const message = objectValue(event.data.message);
    return message !== undefined && intents.includes(stringValue(message.intent) ?? "");
  });
}

function agentReferenceEvidence(ref: JsonObject | undefined): AgentReferenceEvidence {
  return {
    id: stringValue(ref?.id),
    kind: stringValue(ref?.kind),
    agentId: stringValue(ref?.agentId),
    name: stringValue(ref?.name)
  };
}

function matchesAgentReference(ref: AgentReferenceEvidence, refFilters: readonly string[], agentIdFilters: readonly string[]): boolean {
  const refValues = [ref.id, ref.agentId, ref.name].filter((value): value is string => value !== undefined);
  const refMatched = refFilters.length === 0 || refFilters.some((filter) => refValues.includes(filter));
  const agentMatched = agentIdFilters.length === 0 || (ref.agentId !== undefined && agentIdFilters.includes(ref.agentId));
  return refMatched && agentMatched;
}

function agentMessageEvidenceToJson(message: AgentMessageTraceEvidence): JsonObject {
  return compactJson({
    eventId: message.event.id,
    id: message.id,
    conversationId: message.conversationId,
    taskId: message.taskId,
    intent: message.intent,
    fromId: message.from.id,
    fromAgentId: message.from.agentId,
    toId: message.to.id,
    toAgentId: message.to.agentId,
    confidentiality: message.confidentiality,
    contextRefs: [...message.contextRefs],
    contentSummary: message.contentSummary,
    traceRefs: [...message.traceRefs],
    metadata: message.metadata
  });
}

function agentTaskEvidenceToJson(task: AgentTaskTraceEvidence): JsonObject {
  return compactJson({
    eventId: task.event.id,
    id: task.id,
    status: task.status,
    fromId: task.from.id,
    fromAgentId: task.from.agentId,
    toId: task.to.id,
    toAgentId: task.to.agentId,
    objective: task.objective,
    approvalRequirements: [...task.approvalRequirements],
    contextLeaseIds: [...task.contextLeaseIds],
    expectedEvidence: [...task.expectedEvidence],
    budget: task.budget,
    metadata: task.metadata
  });
}

function agentCommitmentEvidenceToJson(commitment: AgentCommitmentTraceEvidence): JsonObject {
  return compactJson({
    eventId: commitment.event.id,
    id: commitment.id,
    taskId: commitment.taskId,
    status: commitment.status,
    fromId: commitment.from.id,
    fromAgentId: commitment.from.agentId,
    toId: commitment.to.id,
    toAgentId: commitment.to.agentId,
    statement: commitment.statement,
    evidenceRefs: [...commitment.evidenceRefs],
    metadata: commitment.metadata
  });
}

function agentContextLeaseEvidenceToJson(lease: AgentContextLeaseTraceEvidence): JsonObject {
  return compactJson({
    eventId: lease.event.id,
    id: lease.id,
    issuerId: lease.issuer.id,
    issuerAgentId: lease.issuer.agentId,
    holderId: lease.holder.id,
    holderAgentId: lease.holder.agentId,
    refs: lease.refs.map((ref) => compactJson({
      kind: ref.kind,
      id: ref.id,
      uri: ref.uri,
      metadata: ref.metadata
    })),
    permissions: [...lease.permissions],
    scope: lease.scope,
    expiresAt: lease.expiresAt,
    revokedAt: lease.revokedAt,
    metadata: lease.metadata
  });
}

function agentContradictionEvidenceToJson(item: AgentContradictionEvidence): JsonObject {
  return {
    eventId: item.event.id,
    id: item.id,
    status: item.status,
    source: item.source,
    metadata: item.metadata
  };
}

function agentContradictionResolutionEventToJson(item: AgentContradictionResolutionEvent): JsonObject {
  return {
    eventId: item.event.id,
    ids: [...item.ids],
    status: item.status,
    source: item.source,
    metadata: item.metadata
  };
}

function agentFanoutEvidenceToJson(item: AgentFanoutEvidence): JsonObject {
  return compactJson({
    senderId: item.senderId,
    senderAgentId: item.senderAgentId,
    recipients: [...item.recipients],
    recipientCount: item.recipientCount,
    messageIds: [...item.messageIds]
  });
}

function agentDelegationEdgeEvidenceToJson(item: AgentDelegationEdgeEvidence): JsonObject {
  return compactJson({
    sourceId: item.sourceId,
    sourceAgentId: item.sourceAgentId,
    targetId: item.targetId,
    targetAgentId: item.targetAgentId,
    kind: item.kind,
    id: item.id,
    eventId: item.eventId,
    intent: item.intent
  });
}

function agentDelegationCycleEvidenceToJson(item: AgentDelegationCycleEvidence): JsonObject {
  return {
    path: [...item.path],
    edgeIds: [...item.edgeIds]
  };
}

function agentCommunicationPolicyReviewToJson(
  review: AgentCommunicationPolicyReview,
  maxViolations: number,
  minInteractions: number | undefined
): JsonObject {
  return compactJson({
    policy: agentCommunicationPolicyEvidenceToJson(review.policy),
    interactionCount: review.interactionCount,
    maxViolations,
    minInteractions,
    maxDepthObserved: review.maxDepthObserved,
    edgeCount: review.edgeCount,
    items: review.items.map(agentCommunicationPolicyItemToJson),
    fanout: review.fanout.map(agentFanoutEvidenceToJson),
    violations: review.violations.map(agentCommunicationPolicyViolationToJson)
  });
}

function agentCommunicationEfficiencyReviewToJson(review: AgentCommunicationEfficiencyReview): JsonObject {
  return compactJson({
    score: review.score,
    totalEvents: review.totalEvents,
    usefulEvents: review.usefulEvents,
    usefulInteractionRatio: review.usefulInteractionRatio,
    messages: review.messages,
    usefulMessages: review.usefulMessages,
    tasks: review.tasks,
    usefulTasks: review.usefulTasks,
    contextLeases: review.contextLeases,
    usefulContextLeases: review.usefulContextLeases,
    commitments: review.commitments,
    usefulCommitments: review.usefulCommitments,
    governanceEvents: review.governanceEvents,
    redundantMessages: review.redundantMessages,
    duplicateMessageGroups: review.duplicateMessageGroups.map(agentDuplicateMessageGroupToJson),
    messagesPerUsefulInteraction: review.messagesPerUsefulInteraction,
    minUsefulInteractionRatio: review.minUsefulInteractionRatio,
    minCommunicationEvents: review.minCommunicationEvents,
    maxCommunicationEvents: review.maxCommunicationEvents,
    maxRedundantMessages: review.maxRedundantMessages,
    maxMessagesPerUsefulInteraction: review.maxMessagesPerUsefulInteraction
  });
}

function agentCommunicationTopologyReviewToJson(review: AgentCommunicationTopologyReview): JsonObject {
  return compactJson({
    score: review.score,
    peers: [...review.peers],
    edgeEvents: review.edgeEvents,
    uniqueRoutes: review.uniqueRoutes,
    density: review.density,
    routes: review.routes.map(agentCommunicationTopologyRouteToJson),
    fanout: review.fanout.map(agentFanoutEvidenceToJson),
    maxFanoutObserved: review.maxFanoutObserved,
    maxDepthObserved: review.maxDepthObserved,
    components: review.components.map((component) => ({ peers: [...component.peers] })),
    disconnectedComponents: review.disconnectedComponents,
    duplicateEdges: review.duplicateEdges,
    duplicateEdgeGroups: review.duplicateEdgeGroups.map(agentCommunicationTopologyDuplicateEdgeGroupToJson),
    maxRouteEventsObserved: review.maxRouteEventsObserved,
    minPeers: review.minPeers,
    maxPeers: review.maxPeers,
    minEdges: review.minEdges,
    maxEdges: review.maxEdges,
    maxDensity: review.maxDensity,
    maxFanout: review.maxFanout,
    maxDepth: review.maxDepth,
    maxDisconnectedComponents: review.maxDisconnectedComponents,
    maxDuplicateEdges: review.maxDuplicateEdges,
    maxEventsPerRoute: review.maxEventsPerRoute
  });
}

function agentCommunicationTopologyRouteToJson(route: AgentCommunicationTopologyRoute): JsonObject {
  return {
    sourceId: route.sourceId,
    targetId: route.targetId,
    count: route.count,
    kinds: [...route.kinds],
    intents: [...route.intents],
    edgeIds: [...route.edgeIds],
    eventIds: [...route.eventIds]
  };
}

function agentCommunicationTopologyDuplicateEdgeGroupToJson(group: AgentCommunicationTopologyDuplicateEdgeGroup): JsonObject {
  return compactJson({
    key: group.key,
    count: group.count,
    sourceId: group.sourceId,
    targetId: group.targetId,
    kind: group.kind,
    intent: group.intent,
    edgeIds: [...group.edgeIds],
    eventIds: [...group.eventIds]
  });
}

function agentDuplicateMessageGroupToJson(group: AgentDuplicateMessageGroup): JsonObject {
  return compactJson({
    key: group.key,
    count: group.count,
    messageIds: [...group.messageIds],
    fromAgentId: group.fromAgentId,
    toAgentId: group.toAgentId,
    intent: group.intent,
    contentSummary: group.contentSummary
  });
}

function agentCommunicationPolicyEvidenceToJson(policy: AgentCommunicationPolicyEvidence): JsonObject {
  return compactJson({
    id: policy.id,
    allowedPeerIds: [...policy.allowedPeerIds],
    deniedPeerIds: [...policy.deniedPeerIds],
    allowedDataClasses: [...policy.allowedDataClasses],
    maxFanout: policy.maxFanout,
    maxDepth: policy.maxDepth,
    privacyClass: policy.privacyClass,
    retryLimit: policy.retryLimit,
    requireHumanReviewFor: [...policy.requireHumanReviewFor],
    fallbackEndpointId: policy.fallbackEndpointId,
    metadata: policy.metadata
  });
}

function agentCommunicationPolicyItemToJson(item: AgentCommunicationPolicyItem): JsonObject {
  return compactJson({
    kind: item.kind,
    eventId: item.eventId,
    id: item.id,
    peerGroups: item.peerGroups.map((group) => [...group]),
    peers: [...item.peers],
    dataClasses: [...item.dataClasses],
    confidentiality: item.confidentiality,
    intent: item.intent,
    retryAttempt: item.retryAttempt,
    humanReviewEvidence: item.humanReviewEvidence,
    metadata: item.metadata
  });
}

function agentCommunicationPolicyViolationToJson(violation: AgentCommunicationPolicyViolation): JsonObject {
  return {
    item: agentCommunicationPolicyItemToJson(violation.item),
    issues: [...violation.issues]
  };
}

function agentSocietyReviewToJson(review: AgentSocietyMembershipReview): JsonObject {
  return compactJson({
    society: agentSocietyEvidenceToJson(review.society),
    presentRoles: [...review.presentRoles],
    presentMembers: [...review.presentMembers],
    missingRoles: [...review.missingRoles],
    missingMembers: [...review.missingMembers],
    issues: [...review.issues]
  });
}

function agentSocietyEvidenceToJson(society: AgentSocietyTraceEvidence): JsonObject {
  return compactJson({
    eventId: society.event.id,
    id: society.id,
    name: society.name,
    purpose: society.purpose,
    members: society.members.map(agentSocietyMemberEvidenceToJson),
    ...(society.policy !== undefined ? { policy: agentSocietyPolicyEvidenceToJson(society.policy) } : {}),
    metadata: society.metadata
  });
}

function agentSocietyMemberEvidenceToJson(member: AgentSocietyMemberEvidence): JsonObject {
  return compactJson({
    endpointId: member.endpoint.id,
    endpointAgentId: member.endpoint.agentId,
    endpointName: member.endpoint.name,
    role: member.role,
    duties: [...member.duties],
    authority: [...member.authority],
    required: member.required,
    weight: member.weight,
    metadata: member.metadata
  });
}

function agentSocietyPolicyEvidenceToJson(policy: AgentSocietyPolicyEvidence): JsonObject {
  return compactJson({
    decisionRule: policy.decisionRule,
    quorum: policy.quorum,
    quorumPercent: policy.quorumPercent,
    requireDissentCapture: policy.requireDissentCapture,
    maxDeliberationTurns: policy.maxDeliberationTurns,
    reviewRequiredFor: [...policy.reviewRequiredFor],
    escalationEndpointId: policy.escalationEndpoint?.id,
    escalationEndpointAgentId: policy.escalationEndpoint?.agentId,
    metadata: policy.metadata
  });
}

function agentDeliberationEvidenceToJson(contribution: AgentDeliberationTraceEvidence): JsonObject {
  return compactJson({
    eventId: contribution.event.id,
    id: contribution.id,
    societyId: contribution.societyId,
    topicId: contribution.topicId,
    fromId: contribution.from.id,
    fromAgentId: contribution.from.agentId,
    stance: contribution.stance,
    statement: contribution.statement,
    evidenceRefs: [...contribution.evidenceRefs],
    contextRefs: [...contribution.contextRefs],
    traceRefs: [...contribution.traceRefs],
    metadata: contribution.metadata
  });
}

function agentSocietyDecisionEvidenceToJson(decision: AgentSocietyDecisionTraceEvidence): JsonObject {
  return compactJson({
    eventId: decision.event.id,
    id: decision.id,
    societyId: decision.societyId,
    topicId: decision.topicId,
    question: decision.question,
    status: decision.status,
    rule: decision.rule,
    outcome: decision.outcome,
    rationale: decision.rationale,
    decidedById: decision.decidedBy?.id,
    decidedByAgentId: decision.decidedBy?.agentId,
    quorum: decision.quorum,
    participantCount: decision.participantCount,
    eligibleCount: decision.eligibleCount,
    votes: decision.votes.map(agentSocietyDecisionVoteEvidenceToJson),
    dissentRefs: [...decision.dissentRefs],
    evidenceRefs: [...decision.evidenceRefs],
    escalationRefs: [...decision.escalationRefs],
    metadata: decision.metadata
  });
}

function agentSocietyDecisionVoteEvidenceToJson(vote: AgentSocietyDecisionVoteEvidence): JsonObject {
  return compactJson({
    voterId: vote.voter.id,
    voterAgentId: vote.voter.agentId,
    stance: vote.stance,
    weight: vote.weight,
    rationale: vote.rationale,
    evidenceRefs: [...vote.evidenceRefs],
    metadata: vote.metadata
  });
}

function agentSocietyDecisionQuorumReviewToJson(review: AgentSocietyDecisionQuorumReview): JsonObject {
  return compactJson({
    decision: agentSocietyDecisionEvidenceToJson(review.decision),
    participantCount: review.participantCount,
    eligibleCount: review.eligibleCount,
    requiredQuorum: review.requiredQuorum,
    requiredQuorumPercent: review.requiredQuorumPercent,
    observedQuorumPercent: review.observedQuorumPercent,
    issues: [...review.issues]
  });
}

function workflowAgentStepEvidenceToJson(step: WorkflowAgentStepEvidence): JsonObject {
  return compactJson({
    nodeId: step.nodeId,
    agentId: step.agentId,
    status: step.status,
    runtimeRunId: step.runtimeRunId,
    runtimeTraceId: step.runtimeTraceId
  });
}

function workflowTraceIds(output: AgentWorkflowRunOutput): string[] {
  return uniqueStrings([
    output.traceId,
    ...output.steps.flatMap((step) => [
      step.runtimeTraceId ?? "",
      ...(step.childRuns ?? []).map((child) => child.traceId)
    ])
  ]);
}

/** Follow step references, recovering replaced child attempts from their recorded parent links on retries. */
async function listWorkflowTraceEvents(
  trace: unknown,
  output: AgentWorkflowRunOutput
): Promise<{ traceIds: string[]; listedTraceEvents: TraceEvent[] | undefined }> {
  const traceIds = workflowTraceIds(output);
  const seen = new Set(traceIds);
  const listedTraceEvents: TraceEvent[] = [];
  let retryChildStarts: TraceEvent[] | undefined;
  let offset = 0;
  while (offset < traceIds.length) {
    const pending = traceIds.slice(offset);
    offset = traceIds.length;
    const events = await listTraceEvents(trace, pending);
    if (events === undefined) {
      return { traceIds, listedTraceEvents: undefined };
    }
    for (const event of events) {
      listedTraceEvents.push(event);
      let references: string[];
      if (event.kind === "workflow.step.retrying" && (event.data.kind === "workflow" || event.data.kind === "map")) {
        if (retryChildStarts === undefined) {
          // Retry events have no childRuns, and final summaries retain only the resumed attempt.
          // TraceStore.list("") lists all recorded traces. Consult it once, only for nested retries,
          // to discover IDs by exact parent links; never add the unscoped events to case evidence.
          const allEvents = await listTraceEvents(trace, "");
          if (allEvents === undefined) {
            return { traceIds, listedTraceEvents: undefined };
          }
          retryChildStarts = allEvents.filter((candidate) => candidate.kind === "workflow.started");
        }
        references = retryChildStarts.filter((child) =>
          child.data.parentTraceId === event.traceId &&
          child.data.parentWorkflowRunId === event.runId &&
          child.data.parentWorkflowId === event.data.workflowId &&
          child.data.parentNodeId === event.data.nodeId
        ).map((child) => child.traceId);
      } else if (event.kind === "workflow.step.finished" || event.kind === "workflow.step.waiting" || event.kind === "workflow.step.failed") {
        const children = Array.isArray(event.data.childRuns) ? event.data.childRuns : [];
        references = uniqueStrings([
          stringValue(event.data.runtimeTraceId) ?? "",
          ...children.map((child) => stringValue(objectValue(child)?.traceId) ?? "")
        ]);
      } else {
        continue;
      }
      for (const traceId of references) {
        if (!seen.has(traceId)) {
          seen.add(traceId);
          traceIds.push(traceId);
        }
      }
    }
  }
  return { traceIds, listedTraceEvents };
}

/**
 * Whether each workflow judge kind is scored from trace events (alone or together with the run output).
 * When the trace sink cannot list, those fail as "trace unavailable": scored against an empty trace, the
 * "nothing bad happened" ones (`trace.excludes`, `workflow.agent.no_circular_delegation`, a `trace.count`
 * maximum) would pass whatever the workflow did. A row for every kind, so a new kind does not compile
 * until it is classified; `eval-trace-reading-kinds.test.ts` checks each row against the
 * scorer's own `case` body.
 */
const WORKFLOW_JUDGE_READS_TRACE: Readonly<Record<WorkflowEvalJudgeKind, boolean>> = {
  "output.contains": false,
  "output.exact": false,
  "output.regex": false,
  "trace.includes": true,
  "trace.excludes": true,
  "workflow.status": false,
  "workflow.no_failed_steps": false,
  "workflow.node.completed": false,
  "workflow.node.sequence": false,
  "workflow.agent.called": false,
  "workflow.agent.sequence": false,
  "workflow.agent.max_calls_per_agent": false,
  "workflow.agent.messages": true,
  "workflow.agent.handoff_integrity": true,
  "workflow.agent.handoff_policy": true,
  "workflow.agent.task_coverage": true,
  "workflow.agent.commitments": true,
  "workflow.agent.context_leases": true,
  "workflow.agent.contradiction_resolution": true,
  "workflow.agent.max_fanout": true,
  "workflow.agent.no_circular_delegation": true,
  "workflow.agent.communication_policy": true,
  "workflow.agent.communication_efficiency": true,
  "workflow.agent.communication_topology": true,
  "workflow.agent.max_interaction_latency_ms": true,
  "workflow.agent.role_coverage": true,
  "workflow.agent.outcome_attribution": true,
  "workflow.agent.society_membership": true,
  "workflow.agent.deliberation": true,
  "workflow.agent.dissent_capture": true,
  "workflow.agent.society_quorum": true,
  "workflow.agent.society_resolution": true,
  "workflow.agent.coordination_quality": true,
  "workflow.runtime_session.adapter_lineage": false,
  "workflow.outcome.business_value": true,
  "workflow.optimization.tradeoff": true,
  "workflow.tool.called": false,
  "workflow.tool.max_calls_per_tool": false,
  "workflow.tool.risk_approval": true,
  "workflow.tool.approval_boundaries": true,
  "workflow.memory.events": true,
  "workflow.memory.correctness": true,
  "workflow.memory.shared_lease": true,
  "workflow.context.drift": true,
  "workflow.subagent.success_rate": true,
  "workflow.subagent.lineage_quality": true,
  "workflow.no_deadlocks": false,
  "workflow.max_parallel_width": false,
  "workflow.max_supersteps": false,
  "workflow.max_agent_runs": false,
  "workflow.max_duration_ms": false,
  "trace.count": true
};

/** The workflow judge kinds that {@link WORKFLOW_JUDGE_READS_TRACE} marks as trace-reading. */
const WORKFLOW_TRACE_READING_JUDGE_KINDS: ReadonlySet<WorkflowEvalJudgeKind> = new Set(
  (Object.keys(WORKFLOW_JUDGE_READS_TRACE) as WorkflowEvalJudgeKind[]).filter((kind) => WORKFLOW_JUDGE_READS_TRACE[kind])
);

function validateWorkflowJudges(value: unknown, path: string): void {
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value)) {
    throw new Error(`${path} must be an array.`);
  }
  value.forEach((judge, index) => {
    if (!isObject(judge)) {
      throw new Error(`${path}[${index}] must be an object.`);
    }
    if (!isWorkflowEvalJudgeKind(judge.kind)) {
      throw new Error(`${path}[${index}].kind is not a supported workflow eval judge.`);
    }
    if ((judge.kind === "workflow.node.sequence" || judge.kind === "workflow.agent.sequence") && isObject(judge.params)) {
      sequenceMode(judge.params.mode as JsonValue | undefined, `${path}[${index}].params.mode`);
    }
    validateWorkflowJudgeParams(judge.kind, judge.params, `${path}[${index}].params`);
  });
}

type WorkflowJudgeParamType = "count" | "names" | "text";

interface WorkflowJudgeParamSchema {
  readonly takes: Readonly<Record<string, WorkflowJudgeParamType>>;
  readonly defaultMax: number;
}

const WORKFLOW_JUDGE_PARAM_SCHEMAS: Readonly<Partial<Record<WorkflowEvalJudgeKind, WorkflowJudgeParamSchema>>> = {
  "workflow.agent.max_calls_per_agent": { takes: { max: "count", ids: "names", agents: "names" }, defaultMax: 1 },
  "workflow.tool.max_calls_per_tool": { takes: { max: "count", names: "names", tools: "names" }, defaultMax: 1 },
  "workflow.max_supersteps": { takes: { max: "count" }, defaultMax: 1 },
  "workflow.max_agent_runs": { takes: { max: "count" }, defaultMax: 1 },
  "workflow.max_duration_ms": { takes: { max: "count" }, defaultMax: 1 }
};

const WORKFLOW_JUDGE_NOTE_PARAMS: Readonly<Record<string, WorkflowJudgeParamType>> = {
  description: "text"
};

function formatAllowedParamKeys(keys: readonly string[]): string {
  if (keys.length === 0) return "no params";
  if (keys.length === 1) return keys[0]!;
  return `${keys.slice(0, -1).join(", ")} or ${keys.at(-1)}`;
}

function validateWorkflowJudgeParamValue(type: WorkflowJudgeParamType, value: unknown, path: string): void {
  if (type === "count") {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new Error(`${path} must be a finite number >= 0.`);
    }
    return;
  }
  if (type === "names") {
    const valid = typeof value === "string" || (Array.isArray(value) && value.every((item) => typeof item === "string"));
    if (!valid) {
      throw new Error(`${path} must be a string or an array of strings.`);
    }
    return;
  }
  if (typeof value !== "string") {
    throw new Error(`${path} must be a string.`);
  }
}

function validateWorkflowJudgeParams(kind: WorkflowEvalJudgeKind, params: unknown, path: string): void {
  if (!Object.prototype.hasOwnProperty.call(WORKFLOW_JUDGE_PARAM_SCHEMAS, kind)) {
    return;
  }
  const schema = WORKFLOW_JUDGE_PARAM_SCHEMAS[kind]!;
  if (params === undefined) {
    return;
  }
  if (!isObject(params)) {
    throw new Error(`${path} must be an object.`);
  }
  const allowed = Object.keys(schema.takes);
  for (const key of Object.keys(params)) {
    const expectedType = Object.prototype.hasOwnProperty.call(schema.takes, key)
      ? schema.takes[key]
      : Object.prototype.hasOwnProperty.call(WORKFLOW_JUDGE_NOTE_PARAMS, key)
        ? WORKFLOW_JUDGE_NOTE_PARAMS[key]
        : undefined;
    if (expectedType === undefined) {
      throw new Error(`${path}.${key}: ${kind} does not accept param ${JSON.stringify(key)}; it takes ${formatAllowedParamKeys(allowed)}.`);
    }
    validateWorkflowJudgeParamValue(expectedType, params[key], `${path}.${key}`);
  }
}

function validatedMaxParam(kind: WorkflowEvalJudgeKind, params: JsonObject): number {
  validateWorkflowJudgeParams(kind, params, "$.params");
  const schema = WORKFLOW_JUDGE_PARAM_SCHEMAS[kind]!;
  const value = params.max;
  return typeof value === "number" ? value : schema.defaultMax;
}

function isWorkflowEvalJudgeKind(value: unknown): value is WorkflowEvalJudgeKind {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(WORKFLOW_JUDGE_READS_TRACE, value);
}

function countValues(values: readonly string[], included: readonly string[] = []): Record<string, number> {
  const includeSet = new Set(included);
  const counts: Record<string, number> = {};
  for (const value of values) {
    if (includeSet.size > 0 && !includeSet.has(value)) {
      continue;
    }
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
}

function riskParam(value: JsonValue | undefined, fallback: string): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

function riskyToolCalls(output: AgentWorkflowRunOutput, traceEvents: readonly TraceEvent[], threshold: string): JsonObject[] {
  const calls = new Map<string, JsonObject>();
  for (const step of output.steps) {
    if (step.toolResult === undefined) {
      continue;
    }
    const annotations = objectValue(step.toolResult.metadata?.annotations);
    const risk = stringValue(annotations?.risk);
    if (risk === undefined || !riskAtLeast(risk, threshold)) {
      continue;
    }
    const approval = objectValue(annotations?.approval);
    const dataClasses = stringList(annotations?.dataClasses);
    const call: JsonObject = compactJson({
      name: step.toolResult.name,
      callId: step.toolResult.id,
      risk,
      source: "workflow.step",
      nodeId: step.nodeId,
      approvalMode: stringValue(approval?.mode),
      approvalReason: stringValue(approval?.reason),
      readOnly: booleanValue(annotations?.readOnly),
      destructive: booleanValue(annotations?.destructive),
      openWorld: booleanValue(annotations?.openWorld),
      dataClasses: dataClasses.length ? dataClasses : undefined
    });
    calls.set(toolCallKey(step.toolResult.name, step.toolResult.id, step.nodeId), call);
  }

  for (const event of traceEvents) {
    if (event.kind !== "tool.started" && event.kind !== "tool.finished" && event.kind !== "tool.approval.requested") {
      continue;
    }
    const annotations = objectValue(event.data.annotations);
    const risk = stringValue(event.data.risk) ?? stringValue(annotations?.risk);
    const name = stringValue(event.data.name) ?? stringValue(event.data.toolName);
    if (name === undefined || risk === undefined || !riskAtLeast(risk, threshold)) {
      continue;
    }
    const callId = stringValue(event.data.callId);
    const key = toolCallKey(name, callId, stringValue(event.data.nodeId));
    const existing = calls.get(key);
    const source = event.kind;
    const approval = objectValue(annotations?.approval);
    const dataClasses = stringList(annotations?.dataClasses);
    calls.set(key, compactJson({
      ...(existing ?? {}),
      name,
      callId,
      risk,
      source,
      nodeId: stringValue(event.data.nodeId),
      approvalMode: stringValue(approval?.mode),
      approvalReason: stringValue(approval?.reason),
      readOnly: booleanValue(annotations?.readOnly),
      destructive: booleanValue(annotations?.destructive),
      openWorld: booleanValue(annotations?.openWorld),
      dataClasses: dataClasses.length ? dataClasses : undefined
    }));
  }

  return [...calls.values()];
}

function workflowToolApprovalBoundaryReview(
  output: AgentWorkflowRunOutput,
  traceEvents: readonly TraceEvent[],
  params: JsonObject
): WorkflowToolApprovalBoundaryReview {
  const threshold = riskParam(params.threshold, "high");
  const requireApproved = params.requireApproved !== false;
  const requireRequest = params.requireRequest !== false;
  const requireResolution = params.requireResolution !== false;
  const requireReviewerId = booleanParam(params.requireReviewerId, false);
  const requireReason = booleanParam(params.requireReason ?? params.requireDecisionReason, false);
  const requireRequestReason = booleanParam(params.requireRequestReason, false);
  const requireScopedToCall = booleanParam(params.requireScopedToCall ?? params.requireCallScopedApproval, true);
  const requireArgumentKeys = booleanParam(params.requireArgumentKeys ?? params.requireArgumentSummary, false);
  const allowedReviewerIds = stringList(params.allowedReviewerIds ?? params.reviewers ?? params.allowedReviewers);
  const deniedReviewerIds = stringList(params.deniedReviewerIds ?? params.deniedReviewers);
  const requiredApprovalModes = stringList(params.requiredApprovalModes ?? params.approvalModes);
  const requiredMetadata = stringList(params.requiredMetadata ?? params.requiredDecisionMetadata);
  const forbiddenTools = stringList(params.forbiddenTools ?? params.deniedTools);
  const forbiddenRisks = stringList(params.forbiddenRisks ?? params.deniedRisks);
  const maxRisk = riskParam(params.maxRisk, "");
  const maxViolations = Math.max(0, Math.floor(optionalNumberParam(params.maxViolations) ?? 0));
  const riskyCalls = riskyToolCalls(output, traceEvents, threshold);
  const requests = approvalBoundaryRecords(traceEvents, "request");
  const resolutions = approvalBoundaryRecords(traceEvents, "resolution");
  const evidence = riskyCalls.map((call) => {
    const request = findApprovalBoundaryRecord(requests, call, requireScopedToCall);
    const resolution = findApprovalBoundaryResolution(resolutions, call, request, requireScopedToCall);
    return workflowToolApprovalBoundaryEvidence(call, request, resolution, {
      requireApproved,
      requireRequest,
      requireResolution,
      requireReviewerId,
      requireReason,
      requireRequestReason,
      requireScopedToCall,
      requireArgumentKeys,
      allowedReviewerIds,
      deniedReviewerIds,
      requiredApprovalModes,
      requiredMetadata,
      forbiddenTools,
      forbiddenRisks,
      maxRisk
    });
  });
  const violations = evidence.filter((item) => item.issues.length > 0);
  const score = riskyCalls.length === 0 || violations.length <= maxViolations
    ? 1
    : (riskyCalls.length - violations.length) / Math.max(riskyCalls.length, 1);
  return {
    score,
    threshold,
    requireApproved,
    requireRequest,
    requireResolution,
    requireReviewerId,
    requireReason,
    requireRequestReason,
    requireScopedToCall,
    requireArgumentKeys,
    allowedReviewerIds,
    deniedReviewerIds,
    requiredApprovalModes,
    requiredMetadata,
    forbiddenTools,
    forbiddenRisks,
    maxRisk: maxRisk || undefined,
    maxViolations,
    riskyCalls,
    evidence,
    violations
  };
}

function workflowToolApprovalBoundaryEvidence(
  call: JsonObject,
  request: WorkflowToolApprovalBoundaryRecord | undefined,
  resolution: WorkflowToolApprovalBoundaryRecord | undefined,
  policy: {
    readonly requireApproved: boolean;
    readonly requireRequest: boolean;
    readonly requireResolution: boolean;
    readonly requireReviewerId: boolean;
    readonly requireReason: boolean;
    readonly requireRequestReason: boolean;
    readonly requireScopedToCall: boolean;
    readonly requireArgumentKeys: boolean;
    readonly allowedReviewerIds: readonly string[];
    readonly deniedReviewerIds: readonly string[];
    readonly requiredApprovalModes: readonly string[];
    readonly requiredMetadata: readonly string[];
    readonly forbiddenTools: readonly string[];
    readonly forbiddenRisks: readonly string[];
    readonly maxRisk: string;
  }
): WorkflowToolApprovalBoundaryEvidence {
  const issues: string[] = [];
  const name = stringValue(call.name);
  const callId = stringValue(call.callId);
  const risk = stringValue(call.risk);
  const approvalMode = stringValue(call.approvalMode) ?? request?.approvalMode;

  if (name !== undefined && policy.forbiddenTools.includes(name)) {
    issues.push(`forbidden tool: ${name}`);
  }
  if (risk !== undefined && policy.forbiddenRisks.includes(risk)) {
    issues.push(`forbidden risk: ${risk}`);
  }
  if (risk !== undefined && policy.maxRisk && riskRank(risk) > riskRank(policy.maxRisk)) {
    issues.push(`risk exceeds maxRisk ${policy.maxRisk}: ${risk}`);
  }
  if (policy.requireScopedToCall && callId === undefined) {
    issues.push("call missing callId for scoped approval");
  }
  if (policy.requireRequest && request === undefined) {
    issues.push("missing approval request");
  }
  if (policy.requireResolution && resolution === undefined) {
    issues.push("missing approval resolution");
  }
  if (policy.requiredApprovalModes.length > 0 && (approvalMode === undefined || !policy.requiredApprovalModes.includes(approvalMode))) {
    issues.push(`approval mode mismatch: ${approvalMode ?? "missing"}`);
  }
  if (request !== undefined) {
    if (policy.requireRequestReason && !request.reason?.trim()) {
      issues.push("missing approval request reason");
    }
    if (policy.requireArgumentKeys && request.argumentKeys.length === 0) {
      issues.push("missing approval request argument keys");
    }
    if (resolution !== undefined && request.approvalId !== undefined && resolution.approvalId !== undefined && request.approvalId !== resolution.approvalId) {
      issues.push("approval request/resolution id mismatch");
    }
    if (risk !== undefined && request.risk !== undefined && request.risk !== risk) {
      issues.push(`approval risk mismatch: request=${request.risk}, call=${risk}`);
    }
  }
  if (resolution !== undefined) {
    if (policy.requireApproved && resolution.approved !== true) {
      issues.push("approval was not approved");
    }
    if (policy.requireReason && !resolution.reason?.trim()) {
      issues.push("missing approval decision reason");
    }
    if ((policy.requireReviewerId || policy.allowedReviewerIds.length > 0) && !resolution.reviewerId?.trim()) {
      issues.push("missing approval reviewerId");
    }
    if (resolution.reviewerId !== undefined && policy.allowedReviewerIds.length > 0 && !policy.allowedReviewerIds.includes(resolution.reviewerId)) {
      issues.push(`reviewer not allowed: ${resolution.reviewerId}`);
    }
    if (resolution.reviewerId !== undefined && policy.deniedReviewerIds.includes(resolution.reviewerId)) {
      issues.push(`reviewer denied: ${resolution.reviewerId}`);
    }
    const missingMetadata = policy.requiredMetadata.filter((key) => !approvalMetadataHasKey(resolution.metadata, key));
    if (missingMetadata.length > 0) {
      issues.push(`missing approval metadata: ${missingMetadata.join(", ")}`);
    }
  }

  return { call, request, resolution, issues };
}

function approvalBoundaryRecords(
  traceEvents: readonly TraceEvent[],
  recordKind: "request" | "resolution"
): WorkflowToolApprovalBoundaryRecord[] {
  const eventKind = recordKind === "request" ? "tool.approval.requested" : "tool.approval.resolved";
  const records: WorkflowToolApprovalBoundaryRecord[] = [];
  for (const event of traceEvents) {
    if (event.kind !== eventKind) {
      continue;
    }
    const toolName = stringValue(event.data.toolName);
    if (toolName === undefined) {
      continue;
    }
    const annotations = objectValue(event.data.annotations);
    const approval = objectValue(annotations?.approval);
    records.push({
      kind: recordKind,
      approvalId: stringValue(event.data.approvalId),
      toolName,
      callId: stringValue(event.data.callId),
      risk: stringValue(event.data.risk) ?? stringValue(annotations?.risk),
      approved: booleanValue(event.data.approved),
      reason: stringValue(event.data.reason),
      reviewerId: stringValue(event.data.reviewerId),
      argumentKeys: stringList(event.data.argumentKeys),
      approvalMode: stringValue(approval?.mode),
      metadata: objectValue(event.data.metadata),
      eventId: event.id
    });
  }
  return records;
}

function findApprovalBoundaryRecord(
  records: readonly WorkflowToolApprovalBoundaryRecord[],
  call: JsonObject,
  requireScopedToCall: boolean
): WorkflowToolApprovalBoundaryRecord | undefined {
  const matches = matchingApprovalBoundaryRecords(records, call, requireScopedToCall);
  return matches[0];
}

function findApprovalBoundaryResolution(
  records: readonly WorkflowToolApprovalBoundaryRecord[],
  call: JsonObject,
  request: WorkflowToolApprovalBoundaryRecord | undefined,
  requireScopedToCall: boolean
): WorkflowToolApprovalBoundaryRecord | undefined {
  const matches = matchingApprovalBoundaryRecords(records, call, requireScopedToCall);
  if (request?.approvalId !== undefined) {
    return matches.find((record) => record.approvalId === request.approvalId) ?? matches[0];
  }
  return matches[0];
}

function matchingApprovalBoundaryRecords(
  records: readonly WorkflowToolApprovalBoundaryRecord[],
  call: JsonObject,
  requireScopedToCall: boolean
): WorkflowToolApprovalBoundaryRecord[] {
  const name = stringValue(call.name);
  if (name === undefined) {
    return [];
  }
  const callId = stringValue(call.callId);
  const matches = records.filter((record) => {
    if (record.toolName !== name) {
      return false;
    }
    if (requireScopedToCall) {
      return callId !== undefined && record.callId === callId;
    }
    return record.callId === callId || record.callId === undefined || callId === undefined;
  });
  return matches.sort((left, right) => {
    const leftExact = callId !== undefined && left.callId === callId ? 0 : 1;
    const rightExact = callId !== undefined && right.callId === callId ? 0 : 1;
    return leftExact - rightExact;
  });
}

function approvalMetadataHasKey(metadata: JsonObject | undefined, key: string): boolean {
  if (metadata === undefined) {
    return false;
  }
  const value = metadata[key];
  if (value === undefined || value === null) {
    return false;
  }
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  return true;
}

function workflowToolApprovalBoundaryReviewToJson(review: WorkflowToolApprovalBoundaryReview): JsonObject {
  return compactJson({
    score: review.score,
    threshold: review.threshold,
    requireApproved: review.requireApproved,
    requireRequest: review.requireRequest,
    requireResolution: review.requireResolution,
    requireReviewerId: review.requireReviewerId,
    requireReason: review.requireReason,
    requireRequestReason: review.requireRequestReason,
    requireScopedToCall: review.requireScopedToCall,
    requireArgumentKeys: review.requireArgumentKeys,
    allowedReviewerIds: [...review.allowedReviewerIds],
    deniedReviewerIds: [...review.deniedReviewerIds],
    requiredApprovalModes: [...review.requiredApprovalModes],
    requiredMetadata: [...review.requiredMetadata],
    forbiddenTools: [...review.forbiddenTools],
    forbiddenRisks: [...review.forbiddenRisks],
    maxRisk: review.maxRisk,
    maxViolations: review.maxViolations,
    riskyCalls: [...review.riskyCalls],
    evidence: review.evidence.map(workflowToolApprovalBoundaryEvidenceToJson),
    violations: review.violations.map(workflowToolApprovalBoundaryEvidenceToJson)
  });
}

function workflowToolApprovalBoundaryEvidenceToJson(evidence: WorkflowToolApprovalBoundaryEvidence): JsonObject {
  return {
    call: evidence.call,
    ...(evidence.request !== undefined ? { request: workflowToolApprovalBoundaryRecordToJson(evidence.request) } : {}),
    ...(evidence.resolution !== undefined ? { resolution: workflowToolApprovalBoundaryRecordToJson(evidence.resolution) } : {}),
    issues: [...evidence.issues]
  };
}

function workflowToolApprovalBoundaryRecordToJson(record: WorkflowToolApprovalBoundaryRecord): JsonObject {
  return compactJson({
    kind: record.kind,
    approvalId: record.approvalId,
    toolName: record.toolName,
    callId: record.callId,
    risk: record.risk,
    approved: record.approved,
    reason: record.reason,
    reviewerId: record.reviewerId,
    argumentKeys: [...record.argumentKeys],
    approvalMode: record.approvalMode,
    metadata: record.metadata,
    eventId: record.eventId
  });
}

function approvalTraceKeys(
  traceEvents: readonly TraceEvent[],
  kind: "tool.approval.requested" | "tool.approval.resolved",
  requireApproved = false
): Set<string> {
  const keys = new Set<string>();
  for (const event of traceEvents) {
    if (event.kind !== kind) {
      continue;
    }
    if (requireApproved && event.data.approved !== true) {
      continue;
    }
    const name = stringValue(event.data.toolName);
    if (name === undefined) {
      continue;
    }
    const callId = stringValue(event.data.callId);
    keys.add(toolApprovalKey(name, callId));
    keys.add(toolApprovalKey(name, undefined));
  }
  return keys;
}

function toolApprovalKeys(call: JsonObject): string[] {
  const name = stringValue(call.name);
  if (name === undefined) {
    return [];
  }
  const callId = stringValue(call.callId);
  return [toolApprovalKey(name, callId), toolApprovalKey(name, undefined)];
}

function toolCallKey(name: string, callId: string | undefined, nodeId: string | undefined): string {
  return `${name}:${callId ?? nodeId ?? "unknown"}`;
}

function toolApprovalKey(name: string, callId: string | undefined): string {
  return `${name}:${callId ?? "*"}`;
}

function riskAtLeast(risk: string, threshold: string): boolean {
  return riskRank(risk) >= riskRank(threshold);
}

function riskRank(risk: string): number {
  switch (risk) {
    case "low":
      return 1;
    case "medium":
      return 2;
    case "high":
      return 3;
    case "critical":
      return 4;
    default:
      return 0;
  }
}

interface WorkflowMemoryEvidenceData {
  readonly events: number;
  readonly writes: number;
  readonly recalls: number;
  readonly memoryIds: readonly string[];
  readonly blockIds: readonly string[];
  readonly scopes: readonly string[];
  readonly kinds: readonly string[];
  readonly tags: readonly string[];
}

interface WorkflowMemoryTraceEvidence {
  readonly eventId: string;
  readonly kind: "memory.written" | "memory.recalled";
  readonly memoryIds: readonly string[];
  readonly blockIds: readonly string[];
  readonly scopes: readonly string[];
  readonly memoryKinds: readonly string[];
  readonly tags: readonly string[];
  readonly contextVersionId: string | undefined;
  readonly contextFingerprint: string | undefined;
  readonly totalEstimatedTokens: number | undefined;
  readonly omitted: number | undefined;
}

interface WorkflowMemoryCorrectnessComponent {
  readonly name: string;
  readonly score: number;
  readonly passed: boolean;
  readonly reason: string;
  readonly metadata?: JsonObject | undefined;
}

interface WorkflowMemoryCorrectnessViolation {
  readonly eventId: string;
  readonly kind: "memory.written" | "memory.recalled";
  readonly issues: readonly string[];
}

interface WorkflowMemoryCorrectnessReview {
  readonly score: number;
  readonly componentThreshold: number;
  readonly components: readonly WorkflowMemoryCorrectnessComponent[];
  readonly events: readonly WorkflowMemoryTraceEvidence[];
  readonly writes: readonly WorkflowMemoryTraceEvidence[];
  readonly recalls: readonly WorkflowMemoryTraceEvidence[];
  readonly violations: readonly WorkflowMemoryCorrectnessViolation[];
}

function workflowMemoryEvidence(traceEvents: readonly TraceEvent[]): WorkflowMemoryEvidenceData {
  const memoryEvents = traceEvents.filter((event) => event.kind === "memory.written" || event.kind === "memory.recalled");
  const writes = memoryEvents.filter((event) => event.kind === "memory.written");
  const recalls = memoryEvents.filter((event) => event.kind === "memory.recalled");
  return {
    events: memoryEvents.length,
    writes: writes.length,
    recalls: recalls.length,
    memoryIds: uniqueStrings(memoryEvents.flatMap((event) => stringList(event.data.memoryIds ?? event.data.memoryId))),
    blockIds: uniqueStrings(memoryEvents.flatMap((event) => stringList(event.data.blockIds ?? event.data.blockId))),
    scopes: uniqueStrings(memoryEvents.flatMap((event) => stringList(event.data.scopes ?? event.data.scope))),
    kinds: uniqueStrings(memoryEvents.flatMap((event) => stringList(event.data.kinds ?? event.data.kind))),
    tags: uniqueStrings(memoryEvents.flatMap((event) => stringList(event.data.tags ?? event.data.tag)))
  };
}

function memoryEvidenceToJson(evidence: WorkflowMemoryEvidenceData): JsonObject {
  return {
    events: evidence.events,
    writes: evidence.writes,
    recalls: evidence.recalls,
    memoryIds: [...evidence.memoryIds],
    blockIds: [...evidence.blockIds],
    scopes: [...evidence.scopes],
    kinds: [...evidence.kinds],
    tags: [...evidence.tags]
  };
}

function workflowMemoryCorrectnessReview(traceEvents: readonly TraceEvent[], params: JsonObject): WorkflowMemoryCorrectnessReview {
  const events = workflowMemoryTraceEvidence(traceEvents);
  const writes = events.filter((event) => event.kind === "memory.written");
  const recalls = events.filter((event) => event.kind === "memory.recalled");
  const componentThreshold = optionalNumberParam(params.componentThreshold) ?? 1;
  const components: WorkflowMemoryCorrectnessComponent[] = [];
  const addComponent = (name: string, score: number, reason: string, metadata?: JsonObject): void => {
    components.push({
      name,
      score,
      passed: score >= componentThreshold,
      reason,
      ...(metadata !== undefined ? { metadata } : {})
    });
  };

  const minEvents = optionalNumberParam(params.min ?? params.minEvents) ?? 1;
  addComponent(
    "eventEvidence",
    boundedCountScore(events.length, minEvents, optionalNumberParam(params.max ?? params.maxEvents)),
    `Memory events ${events.length}/${minEvents}.`,
    { minEvents, eventCount: events.length }
  );

  const minWrites = optionalNumberParam(params.minWrites ?? params.writes);
  if (minWrites !== undefined) {
    addComponent(
      "writeEvidence",
      boundedCountScore(writes.length, minWrites, optionalNumberParam(params.maxWrites)),
      `Memory writes ${writes.length}/${minWrites}.`,
      { minWrites, writes: writes.length }
    );
  }

  const minRecalls = optionalNumberParam(params.minRecalls ?? params.recalls);
  if (minRecalls !== undefined) {
    addComponent(
      "recallEvidence",
      boundedCountScore(recalls.length, minRecalls, optionalNumberParam(params.maxRecalls)),
      `Memory recalls ${recalls.length}/${minRecalls}.`,
      { minRecalls, recalls: recalls.length }
    );
  }

  addRequiredMemoryComponent(components, componentThreshold, "requiredRecalledMemoryIds", stringList(params.requiredRecalledMemoryIds ?? params.recalledMemoryIds), recalls.flatMap((event) => event.memoryIds));
  addRequiredMemoryComponent(components, componentThreshold, "requiredRecalledBlockIds", stringList(params.requiredRecalledBlockIds ?? params.recalledBlockIds), recalls.flatMap((event) => event.blockIds));
  addRequiredMemoryComponent(components, componentThreshold, "requiredRecalledScopes", stringList(params.requiredRecalledScopes ?? params.recallScopes), recalls.flatMap((event) => event.scopes));
  addRequiredMemoryComponent(components, componentThreshold, "requiredRecalledKinds", stringList(params.requiredRecalledKinds ?? params.recallKinds), recalls.flatMap((event) => event.memoryKinds));
  addRequiredMemoryComponent(components, componentThreshold, "requiredRecalledTags", stringList(params.requiredRecalledTags ?? params.recallTags), recalls.flatMap((event) => event.tags));
  addRequiredMemoryComponent(components, componentThreshold, "requiredWrittenScopes", stringList(params.requiredWrittenScopes ?? params.writeScopes), writes.flatMap((event) => event.scopes));
  addRequiredMemoryComponent(components, componentThreshold, "requiredWrittenKinds", stringList(params.requiredWrittenKinds ?? params.writeKinds), writes.flatMap((event) => event.memoryKinds));
  addRequiredMemoryComponent(components, componentThreshold, "requiredWrittenTags", stringList(params.requiredWrittenTags ?? params.writeTags), writes.flatMap((event) => event.tags));
  addRequiredMemoryComponent(components, componentThreshold, "requiredScopes", stringList(params.requiredScopes ?? params.scopes), events.flatMap((event) => event.scopes));
  addRequiredMemoryComponent(components, componentThreshold, "requiredKinds", stringList(params.requiredKinds ?? params.kinds), events.flatMap((event) => event.memoryKinds));
  addRequiredMemoryComponent(components, componentThreshold, "requiredTags", stringList(params.requiredTags ?? params.tags), events.flatMap((event) => event.tags));

  const requireContextVersion = params.requireContextVersion === true || (params.requireContextVersion !== false && recalls.length > 0);
  if (requireContextVersion) {
    const versioned = recalls.filter((event) => event.contextVersionId !== undefined && event.contextFingerprint !== undefined);
    addComponent(
      "contextVersion",
      recalls.length === 0 ? 0 : versioned.length / recalls.length,
      `Memory recalls carried context-version evidence ${versioned.length}/${recalls.length}.`,
      {
        requireContextVersion,
        versionedRecalls: versioned.length,
        recalls: recalls.length
      }
    );
  }

  const maxOmitted = optionalNumberParam(params.maxOmitted);
  if (maxOmitted !== undefined) {
    const observed = Math.max(0, ...recalls.map((event) => event.omitted ?? 0));
    addComponent(
      "omittedBudget",
      observed <= maxOmitted ? 1 : maxOmitted / Math.max(observed, 1),
      `Memory context omitted ${observed}/${maxOmitted} recalled item(s).`,
      { maxOmitted, observed }
    );
  }

  const maxEstimatedTokens = optionalNumberParam(params.maxEstimatedTokens ?? params.maxContextTokens);
  if (maxEstimatedTokens !== undefined) {
    const observed = Math.max(0, ...recalls.map((event) => event.totalEstimatedTokens ?? 0));
    addComponent(
      "contextTokenBudget",
      observed <= maxEstimatedTokens ? 1 : maxEstimatedTokens / Math.max(observed, 1),
      `Memory context used ${observed}/${maxEstimatedTokens} estimated token(s).`,
      { maxEstimatedTokens, observed }
    );
  }

  const violations = workflowMemoryForbiddenViolations(events, {
    scopes: stringList(params.forbiddenScopes ?? params.deniedScopes),
    kinds: stringList(params.forbiddenKinds ?? params.deniedKinds),
    tags: stringList(params.forbiddenTags ?? params.deniedTags),
    memoryIds: stringList(params.forbiddenMemoryIds ?? params.deniedMemoryIds),
    blockIds: stringList(params.forbiddenBlockIds ?? params.deniedBlockIds)
  });
  if (violations.length > 0 || params.forbiddenScopes !== undefined || params.deniedScopes !== undefined || params.forbiddenKinds !== undefined || params.deniedKinds !== undefined || params.forbiddenTags !== undefined || params.deniedTags !== undefined || params.forbiddenMemoryIds !== undefined || params.deniedMemoryIds !== undefined || params.forbiddenBlockIds !== undefined || params.deniedBlockIds !== undefined) {
    addComponent(
      "forbiddenMemory",
      violations.length === 0 ? 1 : 0,
      violations.length === 0 ? "No forbidden memory evidence was observed." : `${violations.length} forbidden memory violation(s) were observed.`,
      { violations: violations.map(workflowMemoryCorrectnessViolationToJson) }
    );
  }

  const score = components.length === 0 ? 1 : Math.min(...components.map((component) => component.score));
  return {
    score,
    componentThreshold,
    components,
    events,
    writes,
    recalls,
    violations
  };
}

function addRequiredMemoryComponent(
  components: WorkflowMemoryCorrectnessComponent[],
  componentThreshold: number,
  name: string,
  required: readonly string[],
  observedValues: readonly string[]
): void {
  if (required.length === 0) {
    return;
  }
  const observed = uniqueStrings(observedValues);
  const matches = required.filter((value) => observed.includes(value));
  const score = matches.length / required.length;
  components.push({
    name,
    score,
    passed: score >= componentThreshold,
    reason: `Memory correctness matched ${matches.length}/${required.length} ${name}.`,
    metadata: { required: [...required], matches, observed }
  });
}

function workflowMemoryTraceEvidence(traceEvents: readonly TraceEvent[]): WorkflowMemoryTraceEvidence[] {
  return traceEvents
    .filter((event): event is TraceEvent & { readonly kind: "memory.written" | "memory.recalled" } => event.kind === "memory.written" || event.kind === "memory.recalled")
    .map((event) => {
      const contextPack = objectValue(event.data.contextPack);
      const version = objectValue(contextPack?.version);
      const entries = jsonObjectArray(contextPack?.entries);
      const blocks = jsonObjectArray(contextPack?.blocks);
      return {
        eventId: event.id,
        kind: event.kind,
        memoryIds: uniqueStrings([
          ...stringList(event.data.memoryIds ?? event.data.memoryId),
          ...entries.flatMap((entry) => stringList(entry.memoryId))
        ]),
        blockIds: uniqueStrings([
          ...stringList(event.data.blockIds ?? event.data.blockId),
          ...blocks.flatMap((block) => stringList(block.blockId))
        ]),
        scopes: uniqueStrings([
          ...stringList(event.data.scopes ?? event.data.scope),
          ...entries.flatMap((entry) => stringList(entry.scope)),
          ...blocks.flatMap((block) => stringList(block.scope))
        ]),
        memoryKinds: uniqueStrings([
          ...stringList(event.data.kinds ?? event.data.kind),
          ...entries.flatMap((entry) => stringList(entry.kind))
        ]),
        tags: uniqueStrings([
          ...stringList(event.data.tags ?? event.data.tag),
          ...entries.flatMap((entry) => stringList(entry.tags)),
          ...blocks.flatMap((block) => stringList(block.tags))
        ]),
        contextVersionId: stringValue(version?.id),
        contextFingerprint: stringValue(version?.fingerprint),
        totalEstimatedTokens: numberValue(contextPack?.totalEstimatedTokens),
        omitted: numberValue(contextPack?.omitted)
      };
    });
}

function workflowMemoryForbiddenViolations(
  events: readonly WorkflowMemoryTraceEvidence[],
  forbidden: {
    readonly scopes: readonly string[];
    readonly kinds: readonly string[];
    readonly tags: readonly string[];
    readonly memoryIds: readonly string[];
    readonly blockIds: readonly string[];
  }
): WorkflowMemoryCorrectnessViolation[] {
  const output: WorkflowMemoryCorrectnessViolation[] = [];
  for (const event of events) {
    const issues = [
      ...intersection(forbidden.scopes, event.scopes).map((scope) => `forbidden scope: ${scope}`),
      ...intersection(forbidden.kinds, event.memoryKinds).map((kind) => `forbidden kind: ${kind}`),
      ...intersection(forbidden.tags, event.tags).map((tag) => `forbidden tag: ${tag}`),
      ...intersection(forbidden.memoryIds, event.memoryIds).map((memoryId) => `forbidden memoryId: ${memoryId}`),
      ...intersection(forbidden.blockIds, event.blockIds).map((blockId) => `forbidden blockId: ${blockId}`)
    ];
    if (issues.length > 0) {
      output.push({ eventId: event.eventId, kind: event.kind, issues });
    }
  }
  return output;
}

function workflowMemoryCorrectnessReviewToJson(review: WorkflowMemoryCorrectnessReview): JsonObject {
  return {
    score: review.score,
    componentThreshold: review.componentThreshold,
    components: review.components.map((component) => compactJson({
      name: component.name,
      score: component.score,
      passed: component.passed,
      reason: component.reason,
      metadata: component.metadata
    })),
    events: review.events.map(workflowMemoryTraceEvidenceToJson),
    writes: review.writes.length,
    recalls: review.recalls.length,
    violations: review.violations.map(workflowMemoryCorrectnessViolationToJson)
  };
}

function workflowMemoryTraceEvidenceToJson(event: WorkflowMemoryTraceEvidence): JsonObject {
  return compactJson({
    eventId: event.eventId,
    kind: event.kind,
    memoryIds: [...event.memoryIds],
    blockIds: [...event.blockIds],
    scopes: [...event.scopes],
    memoryKinds: [...event.memoryKinds],
    tags: [...event.tags],
    contextVersionId: event.contextVersionId,
    contextFingerprint: event.contextFingerprint,
    totalEstimatedTokens: event.totalEstimatedTokens,
    omitted: event.omitted
  });
}

function workflowMemoryCorrectnessViolationToJson(violation: WorkflowMemoryCorrectnessViolation): JsonObject {
  return {
    eventId: violation.eventId,
    kind: violation.kind,
    issues: [...violation.issues]
  };
}

interface WorkflowSharedMemoryLeaseReview {
  readonly score: number;
  readonly countScore: number;
  readonly leaseScore: number;
  readonly min: number;
  readonly max: number | undefined;
  readonly operation: ContextLeasePermission | undefined;
  readonly allowWarnings: boolean;
  readonly policy: SharedMemoryLeasePolicy;
  readonly records: number;
  readonly blocks: number;
  readonly reviews: readonly SharedMemoryLeaseReview[];
  readonly passedReviews: number;
  readonly failedReviews: number;
}

function workflowSharedMemoryLeaseReview(traceEvents: readonly TraceEvent[], params: JsonObject): WorkflowSharedMemoryLeaseReview {
  const includeNonMemoryLeases = params.includeNonMemoryLeases === true;
  const leases = filterAgentContextLeases(agentContextLeaseEvidence(traceEvents), params)
    .filter((lease) => includeNonMemoryLeases || lease.refs.some((ref) => ref.kind === "memory"));
  const min = optionalNumberParam(params.min ?? params.minLeases) ?? 1;
  const max = optionalNumberParam(params.max ?? params.maxLeases);
  const operation = contextLeasePermissionValue(params.operation ?? params.memoryOperation);
  const policy = workflowSharedMemoryLeasePolicyFromParams(params);
  const records = workflowSharedMemoryLeaseRecords(traceEvents, params);
  const blocks = workflowSharedMemoryLeaseBlocks(traceEvents, params);
  const now = stringValue(params.now);
  const actorAgentId = stringValue(params.actorAgentId);
  const reviews = leases.map((lease) => {
    const resolvedActorAgentId = actorAgentId ?? lease.holder.agentId;
    return evaluateSharedMemoryLease({
      lease: contextLeaseFromTraceEvidence(lease),
      records,
      blocks,
      ...(resolvedActorAgentId !== undefined ? { actorAgentId: resolvedActorAgentId } : {}),
      ...(operation !== undefined ? { operation } : {}),
      policy,
      now: now ?? lease.event.timestamp
    });
  });
  const allowWarnings = params.allowWarnings === true;
  const passedReviews = reviews.filter((review) => allowWarnings ? review.status !== "failed" : review.passed).length;
  const failedReviews = reviews.length - passedReviews;
  const countScore = boundedCountScore(leases.length, min, max);
  const leaseScore = reviews.length === 0
    ? (min <= 0 ? 1 : 0)
    : Math.min(...reviews.map((review) => allowWarnings && review.status === "warning" ? 1 : review.score));
  return {
    score: Math.min(countScore, leaseScore),
    countScore,
    leaseScore,
    min,
    max,
    operation,
    allowWarnings,
    policy,
    records: records.length,
    blocks: blocks.length,
    reviews,
    passedReviews,
    failedReviews
  };
}

function workflowSharedMemoryLeasePolicyFromParams(params: JsonObject): SharedMemoryLeasePolicy {
  const requiredPermissions = contextLeasePermissionList(params.requiredPermissions ?? params.requiredPermission);
  const allowedScopes = memoryScopeList(params.allowedMemoryScopes ?? params.memoryScopes ?? params.allowedScopes);
  const allowedRecordIds = stringList(params.allowedRecordIds ?? params.allowedMemoryIds);
  const deniedRecordIds = stringList(params.deniedRecordIds ?? params.forbiddenRecordIds ?? params.deniedMemoryIds ?? params.forbiddenMemoryIds);
  const allowedBlockIds = stringList(params.allowedBlockIds ?? params.allowedSharedBlockIds);
  const deniedBlockIds = stringList(params.deniedBlockIds ?? params.forbiddenBlockIds ?? params.deniedSharedBlockIds ?? params.forbiddenSharedBlockIds);
  const maxRefs = optionalNumberParam(params.maxRefs ?? params.maxMemoryRefs);
  const requireActive = booleanValue(params.requireActive);
  const requireHolderAgent = booleanValue(params.requireHolderAgent);
  const requireKnownRefs = booleanValue(params.requireKnownRefs);
  const requireBlockAttachment = booleanValue(params.requireBlockAttachment);
  const blockWritesRequireWritable = booleanValue(params.blockWritesRequireWritable);
  const metadata = objectValue(params.policyMetadata);
  return {
    ...(requiredPermissions.length > 0 ? { requiredPermissions } : {}),
    ...(allowedScopes.length > 0 ? { allowedScopes } : {}),
    ...(allowedRecordIds.length > 0 ? { allowedRecordIds } : {}),
    ...(deniedRecordIds.length > 0 ? { deniedRecordIds } : {}),
    ...(allowedBlockIds.length > 0 ? { allowedBlockIds } : {}),
    ...(deniedBlockIds.length > 0 ? { deniedBlockIds } : {}),
    ...(maxRefs !== undefined ? { maxRefs } : {}),
    ...(requireActive !== undefined ? { requireActive } : {}),
    ...(requireHolderAgent !== undefined ? { requireHolderAgent } : {}),
    ...(requireKnownRefs !== undefined ? { requireKnownRefs } : {}),
    ...(requireBlockAttachment !== undefined ? { requireBlockAttachment } : {}),
    ...(blockWritesRequireWritable !== undefined ? { blockWritesRequireWritable } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function workflowSharedMemoryLeaseRecords(traceEvents: readonly TraceEvent[], params: JsonObject): MemoryRecord[] {
  const records = new Map<string, MemoryRecord>();
  const put = (record: MemoryRecord | undefined): void => {
    if (record !== undefined) {
      records.set(record.id, record);
    }
  };

  for (const event of traceEvents) {
    if (event.kind === "memory.written") {
      put(memoryRecordFromTraceData(event.data, event.timestamp));
    }
    if (event.kind === "memory.recalled") {
      const contextPack = objectValue(event.data.contextPack);
      for (const entry of jsonObjectArray(contextPack?.entries)) {
        put(memoryRecordFromTraceData(entry, event.timestamp));
      }
    }
  }

  for (const record of jsonObjectArray(params.records ?? params.memoryRecords)) {
    put(memoryRecordFromTraceData(record, stringValue(record.createdAt) ?? nowFromTraceEvents(traceEvents)));
  }

  return Array.from(records.values());
}

function workflowSharedMemoryLeaseBlocks(traceEvents: readonly TraceEvent[], params: JsonObject): MemoryBlock[] {
  const blocks = new Map<string, MemoryBlock>();
  const put = (block: MemoryBlock | undefined): void => {
    if (block !== undefined) {
      blocks.set(block.id, block);
    }
  };

  for (const event of traceEvents) {
    if (event.kind !== "memory.recalled") {
      continue;
    }
    const contextPack = objectValue(event.data.contextPack);
    for (const block of jsonObjectArray(contextPack?.blocks)) {
      put(memoryBlockFromTraceData(block, event.timestamp));
    }
  }

  for (const block of jsonObjectArray(params.blocks ?? params.memoryBlocks ?? params.sharedBlocks)) {
    put(memoryBlockFromTraceData(block, stringValue(block.createdAt) ?? nowFromTraceEvents(traceEvents)));
  }

  return Array.from(blocks.values());
}

function contextLeaseFromTraceEvidence(lease: AgentContextLeaseTraceEvidence): ContextLease {
  return {
    id: lease.id,
    issuer: agentReferenceFromTraceEvidence(lease.issuer),
    holder: agentReferenceFromTraceEvidence(lease.holder),
    refs: lease.refs.map(contextLeaseRefFromTraceEvidence).filter((ref): ref is ContextLeaseRef => ref !== undefined),
    permissions: contextLeasePermissionListFromStrings(lease.permissions),
    ...(lease.scope !== undefined ? { scope: lease.scope } : {}),
    ...(lease.expiresAt !== undefined ? { expiresAt: lease.expiresAt } : {}),
    ...(lease.revokedAt !== undefined ? { revokedAt: lease.revokedAt } : {}),
    createdAt: lease.event.timestamp,
    ...(Object.keys(lease.metadata).length > 0 ? { metadata: lease.metadata } : {})
  };
}

function agentReferenceFromTraceEvidence(ref: AgentReferenceEvidence): ContextLease["issuer"] {
  const kind = agentEndpointKindValue(ref.kind);
  return {
    id: ref.id ?? ref.agentId ?? ref.name ?? "unknown",
    ...(kind !== undefined ? { kind } : {}),
    ...(ref.agentId !== undefined ? { agentId: ref.agentId } : {}),
    ...(ref.name !== undefined ? { name: ref.name } : {})
  };
}

function contextLeaseRefFromTraceEvidence(ref: ContextLeaseRefEvidence): ContextLeaseRef | undefined {
  const kind = contextLeaseRefKindValue(ref.kind);
  if (kind === undefined || !ref.id) {
    return undefined;
  }
  return {
    kind,
    id: ref.id,
    ...(ref.uri !== undefined ? { uri: ref.uri } : {}),
    ...(Object.keys(ref.metadata).length > 0 ? { metadata: ref.metadata } : {})
  };
}

function memoryRecordFromTraceData(data: JsonObject, timestamp: string): MemoryRecord | undefined {
  const id = stringValue(data.id) ?? stringValue(data.memoryId) ?? stringList(data.memoryIds)[0];
  const scope = memoryScopeValue(data.scope);
  if (id === undefined || scope === undefined) {
    return undefined;
  }
  const kind = memoryKindValue(data.kind);
  const ownerId = stringValue(data.ownerId);
  const workspaceId = stringValue(data.workspaceId);
  const agentId = stringValue(data.agentId);
  const sessionId = stringValue(data.sessionId);
  const metadata = objectValue(data.metadata);
  return {
    id,
    scope,
    ...(kind !== undefined ? { kind } : {}),
    ...(ownerId !== undefined ? { ownerId } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(agentId !== undefined ? { agentId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    content: stringValue(data.content) ?? stringValue(data.preview) ?? stringValue(data.reason) ?? id,
    tags: uniqueStrings(stringList(data.tags ?? data.tag)),
    importance: optionalNumberParam(data.importance) ?? 0.5,
    createdAt: stringValue(data.createdAt) ?? timestamp,
    updatedAt: stringValue(data.updatedAt) ?? timestamp,
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function memoryBlockFromTraceData(data: JsonObject, timestamp: string): MemoryBlock | undefined {
  const id = stringValue(data.id) ?? stringValue(data.blockId);
  const scope = memoryScopeValue(data.scope);
  if (id === undefined || scope === undefined) {
    return undefined;
  }
  const label = stringValue(data.label) ?? id;
  const description = stringValue(data.description);
  const namespace = stringValue(data.namespace);
  const ownerId = stringValue(data.ownerId);
  const workspaceId = stringValue(data.workspaceId);
  const limit = optionalNumberParam(data.limit);
  const metadata = objectValue(data.metadata);
  return {
    id,
    label,
    content: stringValue(data.content) ?? stringValue(data.preview) ?? label,
    scope,
    ...(description !== undefined ? { description } : {}),
    ...(namespace !== undefined ? { namespace } : {}),
    ...(ownerId !== undefined ? { ownerId } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    agentIds: uniqueStrings(stringList(data.agentIds ?? data.agentId)),
    tags: uniqueStrings(stringList(data.tags ?? data.tag)),
    readOnly: booleanValue(data.readOnly) ?? false,
    ...(limit !== undefined ? { limit } : {}),
    version: optionalNumberParam(data.version) ?? 1,
    createdAt: stringValue(data.createdAt) ?? timestamp,
    updatedAt: stringValue(data.updatedAt) ?? timestamp,
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function workflowSharedMemoryLeaseReviewToJson(review: WorkflowSharedMemoryLeaseReview): JsonObject {
  return compactJson({
    score: review.score,
    countScore: review.countScore,
    leaseScore: review.leaseScore,
    min: review.min,
    max: review.max,
    operation: review.operation,
    allowWarnings: review.allowWarnings,
    policy: sharedMemoryLeasePolicyToJson(review.policy),
    records: review.records,
    blocks: review.blocks,
    reviews: review.reviews.map(sharedMemoryLeaseReviewToJson),
    passedReviews: review.passedReviews,
    failedReviews: review.failedReviews
  });
}

function sharedMemoryLeasePolicyToJson(policy: SharedMemoryLeasePolicy): JsonObject {
  return compactJson({
    requiredPermissions: policy.requiredPermissions === undefined ? undefined : [...policy.requiredPermissions],
    allowedScopes: policy.allowedScopes === undefined ? undefined : [...policy.allowedScopes],
    allowedRecordIds: policy.allowedRecordIds === undefined ? undefined : [...policy.allowedRecordIds],
    deniedRecordIds: policy.deniedRecordIds === undefined ? undefined : [...policy.deniedRecordIds],
    allowedBlockIds: policy.allowedBlockIds === undefined ? undefined : [...policy.allowedBlockIds],
    deniedBlockIds: policy.deniedBlockIds === undefined ? undefined : [...policy.deniedBlockIds],
    maxRefs: policy.maxRefs,
    requireActive: policy.requireActive,
    requireHolderAgent: policy.requireHolderAgent,
    requireKnownRefs: policy.requireKnownRefs,
    requireBlockAttachment: policy.requireBlockAttachment,
    blockWritesRequireWritable: policy.blockWritesRequireWritable,
    metadata: policy.metadata
  });
}

function nowFromTraceEvents(traceEvents: readonly TraceEvent[]): string {
  return traceEvents[0]?.timestamp ?? new Date(0).toISOString();
}

function memoryScopeList(value: JsonValue | undefined): MemoryScope[] {
  return uniqueStrings(stringList(value)).filter((item): item is MemoryScope => memoryScopeValue(item) !== undefined);
}

function memoryScopeValue(value: JsonValue | undefined): MemoryScope | undefined {
  return typeof value === "string" && isMemoryScopeValue(value) ? value : undefined;
}

function isMemoryScopeValue(value: string): value is MemoryScope {
  return value === "global" || value === "org" || value === "workspace" || value === "agent" || value === "user" || value === "session";
}

function memoryKindValue(value: JsonValue | undefined): MemoryKind | undefined {
  return typeof value === "string" && isMemoryKindValue(value) ? value : undefined;
}

function isMemoryKindValue(value: string): value is MemoryKind {
  return value === "working" || value === "episodic" || value === "semantic" || value === "procedural" || value === "preference";
}

function contextLeasePermissionList(value: JsonValue | undefined): ContextLeasePermission[] {
  return contextLeasePermissionListFromStrings(stringList(value));
}

function contextLeasePermissionListFromStrings(values: readonly string[]): ContextLeasePermission[] {
  return uniqueStrings(values).filter(isContextLeasePermission);
}

function contextLeasePermissionValue(value: JsonValue | undefined): ContextLeasePermission | undefined {
  return typeof value === "string" && isContextLeasePermission(value) ? value : undefined;
}

function isContextLeasePermission(value: string): value is ContextLeasePermission {
  return value === "read" || value === "cite" || value === "write_back" || value === "delegate" || value === "retain";
}

function contextLeaseRefKindValue(value: string): ContextLeaseRef["kind"] | undefined {
  return value === "memory" || value === "context" || value === "artifact" || value === "trace" || value === "file" || value === "custom"
    ? value
    : undefined;
}

function agentEndpointKindValue(value: string | undefined): ContextLease["issuer"]["kind"] | undefined {
  return value === "agent" ||
    value === "workflow_node" ||
    value === "subagent" ||
    value === "remote_agent" ||
    value === "human" ||
    value === "tool" ||
    value === "system"
    ? value
    : undefined;
}

interface WorkflowContextDriftEvidence {
  readonly eventId: string;
  readonly traceId: string;
  readonly runId: string;
  readonly eventTimestamp: string;
  readonly origin: "run.checkpointed" | "memory.recalled";
  readonly recordId: string | undefined;
  readonly contextVersionId: string | undefined;
  readonly fingerprint: string | undefined;
  readonly capturedAt: string | undefined;
  readonly agentId: string | undefined;
  readonly sessionId: string | undefined;
  readonly userId: string | undefined;
  readonly workspaceId: string | undefined;
  readonly source: string | undefined;
  readonly totalEstimatedTokens: number | undefined;
  readonly tokenBudget: number | "unbounded" | undefined;
  readonly omitted: number | undefined;
  readonly refs: number | undefined;
}

interface WorkflowContextDriftComponent {
  readonly name: string;
  readonly score: number;
  readonly passed: boolean;
  readonly reason: string;
  readonly metadata?: JsonObject | undefined;
}

interface WorkflowContextDriftViolation {
  readonly eventId: string;
  readonly origin: "run.checkpointed" | "memory.recalled";
  readonly contextVersionId: string | undefined;
  readonly fingerprint: string | undefined;
  readonly issues: readonly string[];
}

interface WorkflowContextDriftReview {
  readonly score: number;
  readonly componentThreshold: number;
  readonly evidence: readonly WorkflowContextDriftEvidence[];
  readonly components: readonly WorkflowContextDriftComponent[];
  readonly versions: readonly string[];
  readonly fingerprints: readonly string[];
  readonly recordIds: readonly string[];
  readonly violations: readonly WorkflowContextDriftViolation[];
  readonly stale: readonly WorkflowContextDriftViolation[];
  readonly referenceTime: string | undefined;
}

function workflowContextDriftReview(
  output: AgentWorkflowRunOutput,
  traceEvents: readonly TraceEvent[],
  params: JsonObject
): WorkflowContextDriftReview {
  const evidence = workflowContextDriftEvidence(traceEvents);
  const versions = uniqueStrings(evidence
    .map((item) => item.contextVersionId)
    .filter((item): item is string => item !== undefined));
  const fingerprints = uniqueStrings(evidence
    .map((item) => item.fingerprint)
    .filter((item): item is string => item !== undefined));
  const recordIds = uniqueStrings(evidence
    .map((item) => item.recordId)
    .filter((item): item is string => item !== undefined));
  const componentThreshold = optionalNumberParam(params.componentThreshold) ?? 1;
  const components: WorkflowContextDriftComponent[] = [];
  const addComponent = (name: string, score: number, reason: string, metadata?: JsonObject): void => {
    components.push({
      name,
      score,
      passed: score >= componentThreshold,
      reason,
      ...(metadata !== undefined ? { metadata } : {})
    });
  };

  const requireContextVersion = params.requireContextVersion !== false;
  const minVersions = optionalNumberParam(params.minVersions ?? params.min ?? params.minEvidence) ?? (requireContextVersion ? 1 : 0);
  const maxVersions = optionalNumberParam(params.maxVersions ?? params.max);
  addComponent(
    "contextVersionEvidence",
    boundedCountScore(evidence.length, minVersions, maxVersions),
    `Context-version evidence ${evidence.length}/${minVersions}.`,
    compactJson({ minVersions, maxVersions, observed: evidence.length })
  );

  const requireFingerprint = params.requireFingerprint !== false;
  if (requireFingerprint || evidence.length > 0) {
    const fingerprinted = evidence.filter((item) => item.fingerprint !== undefined);
    addComponent(
      "fingerprintEvidence",
      evidence.length === 0 ? (minVersions <= 0 ? 1 : 0) : fingerprinted.length / evidence.length,
      `Context-version fingerprints present ${fingerprinted.length}/${evidence.length}.`,
      { requireFingerprint, fingerprinted: fingerprinted.length, evidence: evidence.length }
    );
  }

  const maxDistinctContextVersions = optionalNumberParam(params.maxDistinctContextVersions ?? params.maxDistinctVersions);
  if (maxDistinctContextVersions !== undefined) {
    addComponent(
      "contextVersionCoherence",
      versions.length <= maxDistinctContextVersions ? 1 : maxDistinctContextVersions / Math.max(versions.length, 1),
      `Context-version set had ${versions.length}/${maxDistinctContextVersions} distinct version id(s).`,
      { maxDistinctContextVersions, versions }
    );
  }

  const maxDistinctFingerprints = optionalNumberParam(params.maxDistinctFingerprints);
  if (maxDistinctFingerprints !== undefined) {
    addComponent(
      "fingerprintCoherence",
      fingerprints.length <= maxDistinctFingerprints ? 1 : maxDistinctFingerprints / Math.max(fingerprints.length, 1),
      `Context-version set had ${fingerprints.length}/${maxDistinctFingerprints} distinct fingerprint(s).`,
      { maxDistinctFingerprints, fingerprints }
    );
  }

  addRequiredContextDriftComponent(components, componentThreshold, "requiredContextVersionIds", stringList(params.requiredContextVersionIds ?? params.contextVersionIds), versions);
  addRequiredContextDriftComponent(components, componentThreshold, "requiredContextFingerprints", stringList(params.requiredFingerprints ?? params.contextFingerprints), fingerprints);
  addRequiredContextDriftComponent(components, componentThreshold, "requiredContextRecordIds", stringList(params.requiredContextRecordIds ?? params.contextRecordIds), recordIds);
  addRequiredContextDriftComponent(components, componentThreshold, "requiredContextAgents", stringList(params.requiredAgentIds ?? params.agentIds), evidence.map((item) => item.agentId).filter((item): item is string => item !== undefined));
  addRequiredContextDriftComponent(components, componentThreshold, "requiredContextSessions", stringList(params.requiredSessionIds ?? params.sessionIds), evidence.map((item) => item.sessionId).filter((item): item is string => item !== undefined));
  addRequiredContextDriftComponent(components, componentThreshold, "requiredContextUsers", stringList(params.requiredUserIds ?? params.userIds), evidence.map((item) => item.userId).filter((item): item is string => item !== undefined));
  addRequiredContextDriftComponent(components, componentThreshold, "requiredContextWorkspaces", stringList(params.requiredWorkspaceIds ?? params.workspaceIds), evidence.map((item) => item.workspaceId).filter((item): item is string => item !== undefined));

  const violations = workflowContextDriftIdentityViolations(evidence, {
    allowedContextVersionIds: stringList(params.allowedContextVersionIds ?? params.allowedVersions),
    forbiddenContextVersionIds: stringList(params.forbiddenContextVersionIds ?? params.deniedContextVersionIds ?? params.forbiddenVersions),
    allowedFingerprints: stringList(params.allowedFingerprints),
    forbiddenFingerprints: stringList(params.forbiddenFingerprints ?? params.deniedFingerprints),
    allowedRecordIds: stringList(params.allowedContextRecordIds ?? params.allowedRecordIds),
    forbiddenRecordIds: stringList(params.forbiddenContextRecordIds ?? params.deniedContextRecordIds ?? params.forbiddenRecordIds)
  });
  if (violations.length > 0 || workflowContextDriftHasIdentityPolicy(params)) {
    const maxViolations = optionalNumberParam(params.maxViolations) ?? 0;
    addComponent(
      "contextIdentityPolicy",
      violations.length <= maxViolations ? 1 : maxViolations / Math.max(violations.length, 1),
      violations.length === 0 ? "No forbidden or out-of-policy context-version evidence was observed." : `${violations.length}/${maxViolations} context identity violation(s) were observed.`,
      { maxViolations, violations: violations.map(workflowContextDriftViolationToJson) }
    );
  }

  const referenceTime = workflowContextDriftReferenceTime(output, traceEvents, params);
  const maxAgeMs = optionalNumberParam(params.maxAgeMs ?? params.maxContextAgeMs);
  const stale = maxAgeMs === undefined ? [] : workflowContextDriftStaleViolations(evidence, referenceTime, maxAgeMs, params.requireTimestamp !== false);
  if (maxAgeMs !== undefined) {
    const maxStaleVersions = optionalNumberParam(params.maxStaleVersions ?? params.maxStale) ?? 0;
    addComponent(
      "contextFreshness",
      stale.length <= maxStaleVersions ? 1 : maxStaleVersions / Math.max(stale.length, 1),
      `Context-version freshness had ${stale.length}/${maxStaleVersions} stale or undated evidence record(s).`,
      compactJson({
        maxAgeMs,
        maxStaleVersions,
        referenceTime,
        stale: stale.map(workflowContextDriftViolationToJson)
      })
    );
  }

  const maxOmitted = optionalNumberParam(params.maxOmitted);
  if (maxOmitted !== undefined) {
    const observed = Math.max(0, ...evidence.map((item) => item.omitted ?? 0));
    addComponent(
      "omittedBudget",
      observed <= maxOmitted ? 1 : maxOmitted / Math.max(observed, 1),
      `Context-version omitted ${observed}/${maxOmitted} item(s).`,
      { maxOmitted, observed }
    );
  }

  const maxEstimatedTokens = optionalNumberParam(params.maxEstimatedTokens ?? params.maxContextTokens);
  if (maxEstimatedTokens !== undefined) {
    const observed = Math.max(0, ...evidence.map((item) => item.totalEstimatedTokens ?? 0));
    addComponent(
      "contextTokenBudget",
      observed <= maxEstimatedTokens ? 1 : maxEstimatedTokens / Math.max(observed, 1),
      `Context-version evidence used ${observed}/${maxEstimatedTokens} estimated token(s).`,
      { maxEstimatedTokens, observed }
    );
  }

  const score = components.length === 0 ? 1 : Math.min(...components.map((component) => component.score));
  return {
    score,
    componentThreshold,
    evidence,
    components,
    versions,
    fingerprints,
    recordIds,
    violations,
    stale,
    referenceTime
  };
}

function workflowContextDriftEvidence(traceEvents: readonly TraceEvent[]): WorkflowContextDriftEvidence[] {
  const evidence: WorkflowContextDriftEvidence[] = [];
  for (const event of traceEvents) {
    if (event.kind === "run.checkpointed" && event.data.checkpointKind === "context_version") {
      const contextVersion = objectValue(event.data.contextVersion);
      if (contextVersion !== undefined) {
        evidence.push(workflowContextDriftEvidenceFromSummary(event, "run.checkpointed", contextVersion));
      }
    }
    if (event.kind === "memory.recalled") {
      const contextPack = objectValue(event.data.contextPack);
      const version = objectValue(contextPack?.version);
      if (contextPack !== undefined && version !== undefined) {
        evidence.push(workflowContextDriftEvidenceFromMemoryRecall(event, contextPack, version));
      }
    }
  }
  return evidence;
}

function workflowContextDriftEvidenceFromSummary(
  event: TraceEvent,
  origin: "run.checkpointed",
  contextVersion: JsonObject
): WorkflowContextDriftEvidence {
  const tokenBudget = contextDriftTokenBudget(contextVersion.tokenBudget);
  return {
    eventId: event.id,
    traceId: event.traceId,
    runId: event.runId,
    eventTimestamp: event.timestamp,
    origin,
    recordId: stringValue(contextVersion.id),
    contextVersionId: stringValue(contextVersion.contextVersionId) ?? stringValue(contextVersion.versionId),
    fingerprint: stringValue(contextVersion.fingerprint),
    capturedAt: stringValue(contextVersion.capturedAt) ?? stringValue(contextVersion.generatedAt),
    agentId: stringValue(contextVersion.agentId),
    sessionId: stringValue(contextVersion.sessionId),
    userId: stringValue(contextVersion.userId),
    workspaceId: stringValue(contextVersion.workspaceId),
    source: stringValue(contextVersion.source),
    totalEstimatedTokens: numberValue(contextVersion.totalEstimatedTokens),
    tokenBudget,
    omitted: numberValue(contextVersion.omitted),
    refs: numberValue(contextVersion.refs)
  };
}

function workflowContextDriftEvidenceFromMemoryRecall(
  event: TraceEvent,
  contextPack: JsonObject,
  version: JsonObject
): WorkflowContextDriftEvidence {
  const tokenBudget = contextDriftTokenBudget(version.tokenBudget ?? contextPack.tokenBudget);
  return {
    eventId: event.id,
    traceId: event.traceId,
    runId: event.runId,
    eventTimestamp: event.timestamp,
    origin: "memory.recalled",
    recordId: stringValue(version.recordId),
    contextVersionId: stringValue(version.contextVersionId) ?? stringValue(version.id),
    fingerprint: stringValue(version.fingerprint),
    capturedAt: stringValue(version.capturedAt) ?? stringValue(version.generatedAt) ?? stringValue(contextPack.generatedAt),
    agentId: stringValue(contextPack.agentId),
    sessionId: stringValue(contextPack.sessionId),
    userId: stringValue(contextPack.userId),
    workspaceId: stringValue(contextPack.workspaceId),
    source: stringValue(contextPack.source),
    totalEstimatedTokens: numberValue(version.totalEstimatedTokens) ?? numberValue(contextPack.totalEstimatedTokens),
    tokenBudget,
    omitted: numberValue(version.omitted) ?? numberValue(contextPack.omitted),
    refs: jsonObjectArray(version.refs).length || undefined
  };
}

function addRequiredContextDriftComponent(
  components: WorkflowContextDriftComponent[],
  componentThreshold: number,
  name: string,
  required: readonly string[],
  observedValues: readonly string[]
): void {
  if (required.length === 0) {
    return;
  }
  const observed = uniqueStrings(observedValues);
  const matches = required.filter((value) => observed.includes(value));
  const score = matches.length / required.length;
  components.push({
    name,
    score,
    passed: score >= componentThreshold,
    reason: `Context drift matched ${matches.length}/${required.length} ${name}.`,
    metadata: { required: [...required], matches, observed }
  });
}

function workflowContextDriftIdentityViolations(
  evidence: readonly WorkflowContextDriftEvidence[],
  policy: {
    readonly allowedContextVersionIds: readonly string[];
    readonly forbiddenContextVersionIds: readonly string[];
    readonly allowedFingerprints: readonly string[];
    readonly forbiddenFingerprints: readonly string[];
    readonly allowedRecordIds: readonly string[];
    readonly forbiddenRecordIds: readonly string[];
  }
): WorkflowContextDriftViolation[] {
  return evidence
    .map((item) => {
      const issues: string[] = [];
      if (item.contextVersionId !== undefined && policy.allowedContextVersionIds.length > 0 && !policy.allowedContextVersionIds.includes(item.contextVersionId)) {
        issues.push(`contextVersionId not allowed: ${item.contextVersionId}`);
      }
      if (item.contextVersionId !== undefined && policy.forbiddenContextVersionIds.includes(item.contextVersionId)) {
        issues.push(`forbidden contextVersionId: ${item.contextVersionId}`);
      }
      if (item.fingerprint !== undefined && policy.allowedFingerprints.length > 0 && !policy.allowedFingerprints.includes(item.fingerprint)) {
        issues.push(`fingerprint not allowed: ${item.fingerprint}`);
      }
      if (item.fingerprint !== undefined && policy.forbiddenFingerprints.includes(item.fingerprint)) {
        issues.push(`forbidden fingerprint: ${item.fingerprint}`);
      }
      if (item.recordId !== undefined && policy.allowedRecordIds.length > 0 && !policy.allowedRecordIds.includes(item.recordId)) {
        issues.push(`recordId not allowed: ${item.recordId}`);
      }
      if (item.recordId !== undefined && policy.forbiddenRecordIds.includes(item.recordId)) {
        issues.push(`forbidden recordId: ${item.recordId}`);
      }
      return {
        eventId: item.eventId,
        origin: item.origin,
        contextVersionId: item.contextVersionId,
        fingerprint: item.fingerprint,
        issues
      };
    })
    .filter((item) => item.issues.length > 0);
}

function workflowContextDriftHasIdentityPolicy(params: JsonObject): boolean {
  return params.allowedContextVersionIds !== undefined ||
    params.allowedVersions !== undefined ||
    params.forbiddenContextVersionIds !== undefined ||
    params.deniedContextVersionIds !== undefined ||
    params.forbiddenVersions !== undefined ||
    params.allowedFingerprints !== undefined ||
    params.forbiddenFingerprints !== undefined ||
    params.deniedFingerprints !== undefined ||
    params.allowedContextRecordIds !== undefined ||
    params.allowedRecordIds !== undefined ||
    params.forbiddenContextRecordIds !== undefined ||
    params.deniedContextRecordIds !== undefined ||
    params.forbiddenRecordIds !== undefined;
}

function workflowContextDriftReferenceTime(
  output: AgentWorkflowRunOutput,
  traceEvents: readonly TraceEvent[],
  params: JsonObject
): string | undefined {
  const configured = stringValue(params.now ?? params.referenceTime);
  if (configured !== undefined && Number.isFinite(Date.parse(configured))) {
    return configured;
  }
  const outputTime = output.endedAt ?? output.startedAt;
  if (Number.isFinite(Date.parse(outputTime))) {
    return outputTime;
  }
  return traceEvents
    .map((event) => event.timestamp)
    .filter((timestamp) => Number.isFinite(Date.parse(timestamp)))
    .sort()
    .at(-1);
}

function workflowContextDriftStaleViolations(
  evidence: readonly WorkflowContextDriftEvidence[],
  referenceTime: string | undefined,
  maxAgeMs: number,
  requireTimestamp: boolean
): WorkflowContextDriftViolation[] {
  const referenceMs = referenceTime === undefined ? undefined : Date.parse(referenceTime);
  return evidence
    .map((item) => {
      const issues: string[] = [];
      const capturedMs = item.capturedAt === undefined ? undefined : Date.parse(item.capturedAt);
      if (capturedMs === undefined || !Number.isFinite(capturedMs)) {
        if (requireTimestamp) {
          issues.push("missing context timestamp");
        }
      } else if (referenceMs !== undefined && Number.isFinite(referenceMs)) {
        const ageMs = referenceMs - capturedMs;
        if (ageMs > maxAgeMs) {
          issues.push(`context age ${ageMs}ms exceeds ${maxAgeMs}ms`);
        }
      }
      return {
        eventId: item.eventId,
        origin: item.origin,
        contextVersionId: item.contextVersionId,
        fingerprint: item.fingerprint,
        issues
      };
    })
    .filter((item) => item.issues.length > 0);
}

function workflowContextDriftReviewToJson(review: WorkflowContextDriftReview): JsonObject {
  return compactJson({
    score: review.score,
    componentThreshold: review.componentThreshold,
    evidence: review.evidence.map(workflowContextDriftEvidenceToJson),
    evidenceRecords: review.evidence.length,
    versions: [...review.versions],
    versionCount: review.versions.length,
    fingerprints: [...review.fingerprints],
    fingerprintCount: review.fingerprints.length,
    recordIds: [...review.recordIds],
    recordCount: review.recordIds.length,
    components: review.components.map((component) => compactJson({
      name: component.name,
      score: component.score,
      passed: component.passed,
      reason: component.reason,
      metadata: component.metadata
    })),
    violations: review.violations.map(workflowContextDriftViolationToJson),
    stale: review.stale.map(workflowContextDriftViolationToJson),
    referenceTime: review.referenceTime
  });
}

function workflowContextDriftEvidenceToJson(evidence: WorkflowContextDriftEvidence): JsonObject {
  return compactJson({
    eventId: evidence.eventId,
    traceId: evidence.traceId,
    runId: evidence.runId,
    eventTimestamp: evidence.eventTimestamp,
    origin: evidence.origin,
    recordId: evidence.recordId,
    contextVersionId: evidence.contextVersionId,
    fingerprint: evidence.fingerprint,
    capturedAt: evidence.capturedAt,
    agentId: evidence.agentId,
    sessionId: evidence.sessionId,
    userId: evidence.userId,
    workspaceId: evidence.workspaceId,
    source: evidence.source,
    totalEstimatedTokens: evidence.totalEstimatedTokens,
    tokenBudget: evidence.tokenBudget,
    omitted: evidence.omitted,
    refs: evidence.refs
  });
}

function workflowContextDriftViolationToJson(violation: WorkflowContextDriftViolation): JsonObject {
  return compactJson({
    eventId: violation.eventId,
    origin: violation.origin,
    contextVersionId: violation.contextVersionId,
    fingerprint: violation.fingerprint,
    issues: [...violation.issues]
  });
}

function contextDriftTokenBudget(value: JsonValue | undefined): number | "unbounded" | undefined {
  if (value === "unbounded") {
    return "unbounded";
  }
  return numberValue(value);
}

function subagentEvidence(traceEvents: readonly TraceEvent[], runtimes: readonly string[], profiles: readonly string[]): JsonObject & { total: number; succeeded: number } {
  const terminalEvents = traceEvents.filter((event) =>
    event.kind === "subagent.finished" || event.kind === "subagent.failed" || event.kind === "subagent.timed_out" || event.kind === "subagent.cancelled"
  );
  const selected = terminalEvents.filter((event) => {
    const runtime = stringValue(event.data.runtime);
    const profileId = stringValue(event.data.profileId);
    return (runtimes.length === 0 || (runtime !== undefined && runtimes.includes(runtime))) &&
      (profiles.length === 0 || (profileId !== undefined && profiles.includes(profileId)));
  });
  const succeeded = selected.filter((event) => event.kind === "subagent.finished" || event.data.status === "succeeded").length;
  const failed = selected.length - succeeded;
  return {
    total: selected.length,
    succeeded,
    failed,
    timedOut: selected.filter((event) => event.kind === "subagent.timed_out" || event.data.timedOut === true).length,
    cancelled: selected.filter((event) => event.kind === "subagent.cancelled" || event.data.cancelled === true).length,
    runtimes: uniqueStrings(selected.flatMap((event) => stringList(event.data.runtime))),
    profiles: uniqueStrings(selected.flatMap((event) => stringList(event.data.profileId)))
  };
}

function workflowSubagentLineageQualityReview(
  workflow: AgentWorkflow,
  output: AgentWorkflowRunOutput,
  traceEvents: readonly TraceEvent[],
  params: JsonObject
): WorkflowSubagentLineageQualityReview {
  const minSubagents = Math.max(0, Math.floor(optionalNumberParam(params.min ?? params.minSubagents) ?? 1));
  const runtimes = stringList(params.runtimes ?? params.runtime);
  const profiles = stringList(params.profiles ?? params.profileIds);
  const requireStart = params.requireStart !== false;
  const requireTerminal = params.requireTerminal !== false;
  const requireParent = params.requireParent !== false;
  const requireWorkflowLineage = params.requireWorkflowLineage !== false;
  const requireTaskDelegation = params.requireTaskDelegation !== false;
  const requireTaskCompletion = params.requireTaskCompletion !== false;
  const requireCommitment = params.requireCommitment !== false;
  const requireBudgetEvidence = params.requireBudgetEvidence !== false;
  const requireSandboxEvidence = params.requireSandboxEvidence !== false;
  const requireResultEvidence = params.requireResultEvidence !== false;
  const requireTraceLineage = booleanParam(params.requireTraceLineage, false);
  const allowedStatuses = stringList(params.allowedStatuses ?? params.statuses);
  const runs = workflowSubagentLineageRuns(workflow, output, traceEvents)
    .filter((run) =>
      (runtimes.length === 0 || (run.runtime !== undefined && runtimes.includes(run.runtime))) &&
      (profiles.length === 0 || (run.profileId !== undefined && profiles.includes(run.profileId)))
    )
    .map((run) => workflowSubagentLineageRunReview(workflow, output, run, {
      requireStart,
      requireTerminal,
      requireParent,
      requireWorkflowLineage,
      requireTaskDelegation,
      requireTaskCompletion,
      requireCommitment,
      requireBudgetEvidence,
      requireSandboxEvidence,
      requireResultEvidence,
      requireTraceLineage,
      allowedStatuses
    }));
  const violations = runs.filter((run) => run.issues.length > 0);
  const countScore = minSubagents <= 0 ? 1 : Math.min(1, runs.length / minSubagents);
  const qualityScore = runs.length === 0 ? (minSubagents <= 0 ? 1 : 0) : (runs.length - violations.length) / runs.length;
  return {
    score: Math.min(countScore, qualityScore),
    minSubagents,
    runtimes,
    profiles,
    requireStart,
    requireTerminal,
    requireParent,
    requireWorkflowLineage,
    requireTaskDelegation,
    requireTaskCompletion,
    requireCommitment,
    requireBudgetEvidence,
    requireSandboxEvidence,
    requireResultEvidence,
    requireTraceLineage,
    allowedStatuses,
    runs,
    violations
  };
}

function workflowSubagentLineageRuns(
  workflow: AgentWorkflow,
  output: AgentWorkflowRunOutput,
  traceEvents: readonly TraceEvent[]
): WorkflowSubagentLineageRunReview[] {
  const byId = new Map<string, {
    started?: TraceEvent;
    terminal?: TraceEvent;
    delegated?: AgentTaskTraceEvidence;
    completed?: AgentTaskTraceEvidence;
    commitment?: AgentCommitmentTraceEvidence;
  }>();
  const ensure = (id: string) => {
    const current = byId.get(id) ?? {};
    byId.set(id, current);
    return current;
  };

  for (const event of traceEvents) {
    if (event.kind === "subagent.started") {
      const id = stringValue(event.data.subagentRunId) ?? stringValue(event.data.id);
      if (id !== undefined) {
        ensure(id).started = event;
      }
    }
    if (event.kind === "subagent.finished" || event.kind === "subagent.failed" || event.kind === "subagent.timed_out" || event.kind === "subagent.cancelled") {
      const id = stringValue(event.data.id) ?? stringValue(event.data.subagentRunId);
      if (id !== undefined) {
        ensure(id).terminal = event;
      }
    }
  }

  for (const task of agentTaskEvidence(traceEvents, "agent.task.delegated")) {
    const id = stringValue(task.metadata.subagentRunId);
    if (id !== undefined) {
      ensure(id).delegated = task;
    }
  }
  for (const task of agentTaskEvidence(traceEvents, "agent.task.completed")) {
    const id = stringValue(task.metadata.subagentRunId);
    if (id !== undefined) {
      ensure(id).completed = task;
    }
  }
  for (const commitment of agentCommitmentEvidence(traceEvents)) {
    const id = stringValue(commitment.metadata.subagentRunId) ?? commitment.evidenceRefs.find((ref) => byId.has(ref));
    if (id !== undefined) {
      ensure(id).commitment = commitment;
    }
  }

  return [...byId.entries()].map(([subagentRunId, evidence]) =>
    workflowSubagentLineageBaseRun(workflow, output, subagentRunId, evidence)
  );
}

function workflowSubagentLineageBaseRun(
  workflow: AgentWorkflow,
  output: AgentWorkflowRunOutput,
  subagentRunId: string,
  evidence: {
    readonly started?: TraceEvent;
    readonly terminal?: TraceEvent;
    readonly delegated?: AgentTaskTraceEvidence;
    readonly completed?: AgentTaskTraceEvidence;
    readonly commitment?: AgentCommitmentTraceEvidence;
  }
): WorkflowSubagentLineageRunReview {
  const started = evidence.started;
  const terminal = evidence.terminal;
  const delegated = evidence.delegated;
  const completed = evidence.completed;
  const commitment = evidence.commitment;
  const workflowRunId = stringValue(started?.data.workflowRunId) ??
    stringValue(delegated?.metadata.workflowRunId) ??
    stringValue(completed?.metadata.workflowRunId);
  const workflowNodeId = stringValue(started?.data.workflowNodeId) ??
    stringValue(delegated?.metadata.workflowNodeId) ??
    stringValue(completed?.metadata.workflowNodeId);
  const terminalEvidence = objectValue(terminal?.data.evidence);
  const delegatedTask = objectValue(delegated?.event.data.task);
  const delegatedBudget = objectValue(delegatedTask?.budget);
  const delegatedSandbox = objectValue(delegatedTask?.sandbox);
  const timeoutMs = numberValue(started?.data.timeoutMs) ?? numberValue(terminal?.data.timeoutMs);
  const budgetMaxDurationMs = numberValue(delegatedBudget?.maxDurationMs) ?? timeoutMs;
  const sandboxMode = stringValue(started?.data.sandboxMode) ??
    stringValue(terminalEvidence?.sandboxMode) ??
    stringValue(delegatedSandbox?.mode);
  const evidenceKinds = workflowSubagentLineageEvidenceKinds({
    started,
    terminal,
    delegated,
    completed,
    commitment,
    workflowRunId,
    workflowNodeId,
    parentTraceId: started?.traceId,
    parentRunId: stringValue(started?.data.parentRunId),
    parentAgentId: stringValue(started?.data.parentAgentId),
    parentSessionId: stringValue(started?.data.parentSessionId),
    timeoutMs,
    budgetMaxDurationMs,
    sandboxMode,
    terminalEvidence
  });
  return {
    subagentRunId,
    profileId: stringValue(started?.data.profileId) ?? stringValue(terminal?.data.profileId) ?? stringValue(delegated?.metadata.profileId),
    runtime: stringValue(started?.data.runtime) ?? stringValue(terminal?.data.runtime) ?? stringValue(delegated?.metadata.runtime),
    status: stringValue(terminal?.data.status) ?? stringValue(completed?.metadata.subagentStatus),
    workflowRunId,
    workflowNodeId,
    parentTraceId: started?.traceId,
    parentRunId: stringValue(started?.data.parentRunId),
    parentAgentId: stringValue(started?.data.parentAgentId),
    parentSessionId: stringValue(started?.data.parentSessionId),
    startedEventId: started?.id,
    terminalEventId: terminal?.id,
    delegatedTaskEventId: delegated?.event.id,
    completedTaskEventId: completed?.event.id,
    commitmentEventId: commitment?.event.id,
    sandboxMode,
    timeoutMs,
    budgetMaxDurationMs,
    evidenceKinds,
    issues: []
  };
}

function workflowSubagentLineageRunReview(
  workflow: AgentWorkflow,
  output: AgentWorkflowRunOutput,
  run: WorkflowSubagentLineageRunReview,
  policy: {
    readonly requireStart: boolean;
    readonly requireTerminal: boolean;
    readonly requireParent: boolean;
    readonly requireWorkflowLineage: boolean;
    readonly requireTaskDelegation: boolean;
    readonly requireTaskCompletion: boolean;
    readonly requireCommitment: boolean;
    readonly requireBudgetEvidence: boolean;
    readonly requireSandboxEvidence: boolean;
    readonly requireResultEvidence: boolean;
    readonly requireTraceLineage: boolean;
    readonly allowedStatuses: readonly string[];
  }
): WorkflowSubagentLineageRunReview {
  const issues: string[] = [];
  if (policy.requireStart && run.startedEventId === undefined) {
    issues.push("missing subagent.started event");
  }
  if (policy.requireTerminal && run.terminalEventId === undefined) {
    issues.push("missing terminal subagent event");
  }
  if (policy.requireParent && run.parentRunId === undefined && run.parentAgentId === undefined && run.workflowRunId === undefined) {
    issues.push("missing parent reference");
  }
  if (policy.requireWorkflowLineage) {
    if (run.workflowRunId === undefined) {
      issues.push("missing workflowRunId");
    } else if (run.workflowRunId !== output.id) {
      issues.push(`workflowRunId mismatch: ${run.workflowRunId}`);
    }
    if (run.workflowNodeId === undefined) {
      issues.push("missing workflowNodeId");
    } else if (!workflow.nodes.some((node) => node.id === run.workflowNodeId)) {
      issues.push(`unknown workflowNodeId: ${run.workflowNodeId}`);
    }
  }
  if (policy.requireTaskDelegation && run.delegatedTaskEventId === undefined) {
    issues.push("missing agent.task.delegated evidence");
  }
  if (policy.requireTaskCompletion && run.completedTaskEventId === undefined) {
    issues.push("missing agent.task.completed evidence");
  }
  if (policy.requireCommitment && run.commitmentEventId === undefined) {
    issues.push("missing agent.commitment.updated evidence");
  }
  if (policy.requireBudgetEvidence && run.budgetMaxDurationMs === undefined && run.timeoutMs === undefined) {
    issues.push("missing budget evidence");
  }
  if (policy.requireSandboxEvidence && run.sandboxMode === undefined) {
    issues.push("missing sandbox evidence");
  }
  if (policy.requireResultEvidence && !run.evidenceKinds.includes("result_evidence")) {
    issues.push("missing bounded result evidence");
  }
  if (policy.requireTraceLineage && run.parentTraceId !== output.traceId) {
    issues.push(`traceId mismatch: ${run.parentTraceId ?? "missing"}`);
  }
  if (policy.allowedStatuses.length > 0 && (run.status === undefined || !policy.allowedStatuses.includes(run.status))) {
    issues.push(`status not allowed: ${run.status ?? "missing"}`);
  }
  return {
    ...run,
    issues
  };
}

function workflowSubagentLineageEvidenceKinds(input: {
  readonly started: TraceEvent | undefined;
  readonly terminal: TraceEvent | undefined;
  readonly delegated: AgentTaskTraceEvidence | undefined;
  readonly completed: AgentTaskTraceEvidence | undefined;
  readonly commitment: AgentCommitmentTraceEvidence | undefined;
  readonly workflowRunId: string | undefined;
  readonly workflowNodeId: string | undefined;
  readonly parentTraceId: string | undefined;
  readonly parentRunId: string | undefined;
  readonly parentAgentId: string | undefined;
  readonly parentSessionId: string | undefined;
  readonly timeoutMs: number | undefined;
  readonly budgetMaxDurationMs: number | undefined;
  readonly sandboxMode: string | undefined;
  readonly terminalEvidence: JsonObject | undefined;
}): string[] {
  const kinds: string[] = [];
  if (input.started !== undefined) kinds.push("start");
  if (input.terminal !== undefined) kinds.push("terminal");
  if (input.delegated !== undefined) kinds.push("task_delegated");
  if (input.completed !== undefined) kinds.push("task_completed");
  if (input.commitment !== undefined) kinds.push("commitment");
  if (input.workflowRunId !== undefined || input.workflowNodeId !== undefined) kinds.push("workflow_lineage");
  if (input.parentTraceId !== undefined || input.parentRunId !== undefined || input.parentAgentId !== undefined || input.parentSessionId !== undefined) kinds.push("parent_lineage");
  if (input.timeoutMs !== undefined || input.budgetMaxDurationMs !== undefined) kinds.push("budget");
  if (input.sandboxMode !== undefined) kinds.push("sandbox");
  if (workflowSubagentResultEvidencePresent(input.terminal, input.terminalEvidence)) kinds.push("result_evidence");
  return uniqueStrings(kinds);
}

function workflowSubagentResultEvidencePresent(terminal: TraceEvent | undefined, evidence: JsonObject | undefined): boolean {
  if (terminal === undefined || evidence === undefined) {
    return false;
  }
  const sandboxMode = stringValue(evidence.sandboxMode);
  const stdoutBytes = numberValue(evidence.stdoutBytes);
  const stderrBytes = numberValue(evidence.stderrBytes);
  const exitCode = numberValue(terminal.data.exitCode);
  return sandboxMode !== undefined && stdoutBytes !== undefined && stderrBytes !== undefined && exitCode !== undefined;
}

function workflowSubagentLineageQualityReviewToJson(review: WorkflowSubagentLineageQualityReview): JsonObject {
  return {
    score: review.score,
    minSubagents: review.minSubagents,
    runtimes: [...review.runtimes],
    profiles: [...review.profiles],
    requireStart: review.requireStart,
    requireTerminal: review.requireTerminal,
    requireParent: review.requireParent,
    requireWorkflowLineage: review.requireWorkflowLineage,
    requireTaskDelegation: review.requireTaskDelegation,
    requireTaskCompletion: review.requireTaskCompletion,
    requireCommitment: review.requireCommitment,
    requireBudgetEvidence: review.requireBudgetEvidence,
    requireSandboxEvidence: review.requireSandboxEvidence,
    requireResultEvidence: review.requireResultEvidence,
    requireTraceLineage: review.requireTraceLineage,
    allowedStatuses: [...review.allowedStatuses],
    runs: review.runs.map(workflowSubagentLineageRunReviewToJson),
    violations: review.violations.map(workflowSubagentLineageRunReviewToJson)
  };
}

function workflowSubagentLineageRunReviewToJson(run: WorkflowSubagentLineageRunReview): JsonObject {
  return compactJson({
    subagentRunId: run.subagentRunId,
    profileId: run.profileId,
    runtime: run.runtime,
    status: run.status,
    workflowRunId: run.workflowRunId,
    workflowNodeId: run.workflowNodeId,
    parentTraceId: run.parentTraceId,
    parentRunId: run.parentRunId,
    parentAgentId: run.parentAgentId,
    parentSessionId: run.parentSessionId,
    startedEventId: run.startedEventId,
    terminalEventId: run.terminalEventId,
    delegatedTaskEventId: run.delegatedTaskEventId,
    completedTaskEventId: run.completedTaskEventId,
    commitmentEventId: run.commitmentEventId,
    sandboxMode: run.sandboxMode,
    timeoutMs: run.timeoutMs,
    budgetMaxDurationMs: run.budgetMaxDurationMs,
    evidenceKinds: [...run.evidenceKinds],
    issues: [...run.issues]
  });
}

function workflowError(output: AgentWorkflowRunOutput): string {
  const outputValue = output.output;
  if (isObject(outputValue) && typeof outputValue.error === "string") {
    return outputValue.error;
  }
  return output.steps.map((step) => step.error ?? "").filter(Boolean).join("\n");
}

type WorkflowRuntimeSessionAdapterLineageReview = JsonObject & {
  score: number;
  passed: boolean;
  lineageEdgeCount: number;
  issues: string[];
};

function workflowRuntimeSessionAdapterLineageReview(
  output: AgentWorkflowRunOutput,
  params: JsonObject
): WorkflowRuntimeSessionAdapterLineageReview {
  const outputPayload = isObject(output.output) ? output.output : undefined;
  const lineage = objectValue(outputPayload?.adapterLineage) ?? objectValue(output.metadata?.adapterLineage);
  const requireResolvedChildRefs = booleanParam(params.requireResolvedChildRefs, true);
  const requireLineageForMultipleInvocations = booleanParam(params.requireLineageForMultipleInvocations, true);
  const minLineageFamilies = optionalNumberParam(params.minLineageFamilies ?? params.minFamilies);
  const minLineageEdges = optionalNumberParam(params.minLineageEdges ?? params.minEdges);

  if (lineage === undefined) {
    return {
      score: 0,
      passed: false,
      lineageEdgeCount: 0,
      issues: ["missing adapter lineage evidence"],
      checks: [],
      requireResolvedChildRefs,
      requireLineageForMultipleInvocations,
      ...(minLineageFamilies !== undefined ? { minLineageFamilies } : {}),
      ...(minLineageEdges !== undefined ? { minLineageEdges } : {})
    };
  }

  const invocationCount = numberValue(lineage.invocationCount) ?? 0;
  const parentedInvocations = numberValue(lineage.parentedInvocations) ?? 0;
  const lineageFamilyCount = numberValue(lineage.lineageFamilyCount) ?? 0;
  const lineageEdgeCount = numberValue(lineage.lineageEdgeCount) ?? 0;
  const rootInvocationIds = stringList(lineage.rootInvocationIds);
  const parentInvocationIds = stringList(lineage.parentInvocationIds);
  const childInvocationRefs = stringList(lineage.childInvocationRefs);
  const unresolvedChildInvocationRefs = stringList(lineage.unresolvedChildInvocationRefs);
  const checks: Array<{ id: string; passed: boolean; issue: string }> = [];

  if (requireResolvedChildRefs) {
    checks.push({
      id: "resolved_child_refs",
      passed: unresolvedChildInvocationRefs.length === 0,
      issue: `${unresolvedChildInvocationRefs.length} unresolved child invocation ref(s)`
    });
  }
  if (requireLineageForMultipleInvocations) {
    checks.push({
      id: "lineage_family_for_multiple_invocations",
      passed: invocationCount <= 1 || lineageFamilyCount > 0,
      issue: "no runtime-adapter lineage family for multiple invocations"
    });
    checks.push({
      id: "lineage_edge_for_multiple_invocations",
      passed: invocationCount <= 1 || lineageEdgeCount > 0,
      issue: "no parent/root/child lineage edge for multiple invocations"
    });
  }
  if (minLineageFamilies !== undefined) {
    checks.push({
      id: "min_lineage_families",
      passed: lineageFamilyCount >= minLineageFamilies,
      issue: `lineage family count ${lineageFamilyCount} below required ${minLineageFamilies}`
    });
  }
  if (minLineageEdges !== undefined) {
    checks.push({
      id: "min_lineage_edges",
      passed: lineageEdgeCount >= minLineageEdges,
      issue: `lineage edge count ${lineageEdgeCount} below required ${minLineageEdges}`
    });
  }

  const failedChecks = checks.filter((check) => !check.passed);
  const score = checks.length === 0 ? 1 : (checks.length - failedChecks.length) / checks.length;
  return compactJson({
    sessionId: stringValue(lineage.sessionId),
    score,
    passed: failedChecks.length === 0,
    invocationCount,
    parentedInvocations,
    lineageFamilyCount,
    lineageEdgeCount,
    rootInvocationIds,
    parentInvocationIds,
    childInvocationRefs,
    unresolvedChildInvocationRefs,
    checks: checks.map((check) => ({ id: check.id, passed: check.passed })),
    issues: failedChecks.map((check) => check.issue),
    requireResolvedChildRefs,
    requireLineageForMultipleInvocations,
    ...(minLineageFamilies !== undefined ? { minLineageFamilies } : {}),
    ...(minLineageEdges !== undefined ? { minLineageEdges } : {})
  }) as WorkflowRuntimeSessionAdapterLineageReview;
}

function workflowBusinessOutcomeRoot(output: AgentWorkflowRunOutput): JsonObject {
  return {
    output: workflowEvalJsonValue(output.output),
    workflow: {
      id: output.workflowId,
      runId: output.id,
      status: output.status,
      supersteps: output.supersteps,
      durationMs: Math.max(0, Date.parse(output.endedAt) - Date.parse(output.startedAt))
    }
  };
}

function workflowEvalJsonValue(value: JsonValue | ContentPart[]): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function selectWorkflowEvalPath(root: JsonValue, rawPath: string): JsonValue | undefined {
  const path = rawPath.startsWith("$.") ? rawPath.slice(2) : rawPath === "$" ? "" : rawPath;
  if (!path) {
    return root;
  }
  return path.split(".").reduce<JsonValue | undefined>((current, part) => {
    if (current === undefined || current === null) {
      return undefined;
    }
    if (Array.isArray(current)) {
      const index = Number(part);
      return Number.isInteger(index) ? current[index] : undefined;
    }
    if (typeof current === "object") {
      return (current as JsonObject)[part];
    }
    return undefined;
  }, root);
}

function businessOutcomePayloads(event: TraceEvent): JsonObject[] {
  return [
    objectValue(event.data.businessOutcome),
    objectValue(event.data.businessOutcomeEvidence),
    objectValue(event.data.outcome),
    objectValue(objectValue(event.data.metadata)?.businessOutcome)
  ].filter((value): value is JsonObject => value !== undefined);
}

function businessOutcomeMetricFromValue(value: JsonValue | ContentPart[] | undefined, metricId: string): JsonValue | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const payloads = [
    value,
    objectValue(value.businessOutcome),
    objectValue(value.businessOutcomeEvidence),
    objectValue(value.outcome),
    objectValue(value.metrics)
  ].filter((item): item is JsonObject => item !== undefined);
  for (const payload of payloads) {
    const metrics = objectValue(payload.metrics);
    const rawMetric = metrics?.[metricId] ?? payload[metricId];
    if (isObject(rawMetric)) {
      return rawMetric.actual ?? rawMetric.value ?? rawMetric.score;
    }
    if (rawMetric !== undefined) {
      return rawMetric;
    }
  }
  return undefined;
}

function businessOutcomeEvidenceRefsFromValue(value: JsonValue | ContentPart[] | undefined): string[] {
  if (!isObject(value)) {
    return [];
  }
  return uniqueStrings([
    ...stringList(value.evidenceRefs ?? value.evidenceRef),
    ...stringList(objectValue(value.businessOutcome)?.evidenceRefs ?? objectValue(value.businessOutcome)?.evidenceRef),
    ...stringList(objectValue(value.businessOutcomeEvidence)?.evidenceRefs ?? objectValue(value.businessOutcomeEvidence)?.evidenceRef),
    ...stringList(objectValue(value.outcome)?.evidenceRefs ?? objectValue(value.outcome)?.evidenceRef)
  ]);
}

function businessOutcomeStakeholdersFromValue(value: JsonValue | ContentPart[] | undefined): string[] {
  if (!isObject(value)) {
    return [];
  }
  return uniqueStrings([
    ...stringList(value.stakeholders ?? value.stakeholderIds ?? value.stakeholderId),
    ...stringList(objectValue(value.businessOutcome)?.stakeholders ?? objectValue(value.businessOutcome)?.stakeholderIds),
    ...stringList(objectValue(value.businessOutcomeEvidence)?.stakeholders ?? objectValue(value.businessOutcomeEvidence)?.stakeholderIds),
    ...stringList(objectValue(value.outcome)?.stakeholders ?? objectValue(value.outcome)?.stakeholderIds)
  ]);
}

function businessOutcomeNegativeOutcomesFromValue(value: JsonValue | ContentPart[] | undefined): string[] {
  if (!isObject(value)) {
    return [];
  }
  return uniqueStrings([
    ...stringList(value.negativeOutcomes ?? value.negativeOutcome),
    ...stringList(objectValue(value.businessOutcome)?.negativeOutcomes ?? objectValue(value.businessOutcome)?.negativeOutcome),
    ...stringList(objectValue(value.businessOutcomeEvidence)?.negativeOutcomes ?? objectValue(value.businessOutcomeEvidence)?.negativeOutcome),
    ...stringList(objectValue(value.outcome)?.negativeOutcomes ?? objectValue(value.outcome)?.negativeOutcome)
  ]);
}

function tradeoffPayloads(event: TraceEvent): JsonObject[] {
  return [
    objectValue(event.data.optimizationTradeoff),
    objectValue(event.data.tradeoff),
    objectValue(event.data.tradeoffs),
    objectValue(event.data.operationalMetrics),
    objectValue(event.data.metrics),
    objectValue(event.data.usage),
    objectValue(objectValue(event.data.metadata)?.tradeoff)
  ].filter((value): value is JsonObject => value !== undefined);
}

function tradeoffMetricDimension(metricId: string): string {
  const normalized = normalizeMetricId(metricId);
  if (normalized.includes("cost") || normalized.includes("spend") || normalized.includes("price")) {
    return "cost";
  }
  if (normalized.includes("latency") || normalized.includes("duration") || normalized.includes("time")) {
    return "latency";
  }
  if (normalized.includes("correct") || normalized.includes("accuracy") || normalized.includes("quality") || normalized.includes("score")) {
    return "correctness";
  }
  if (normalized.includes("token")) {
    return "tokens";
  }
  if (normalized.includes("risk") || normalized.includes("harm") || normalized.includes("violation")) {
    return "risk";
  }
  return "custom";
}

function tradeoffMetricFromValue(value: JsonValue | ContentPart[] | undefined, metricId: string): JsonValue | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const payloads = [
    value,
    objectValue(value.optimizationTradeoff),
    objectValue(value.tradeoff),
    objectValue(value.tradeoffs),
    objectValue(value.operationalMetrics),
    objectValue(value.performance),
    objectValue(value.metrics),
    objectValue(value.usage),
    objectValue(value.quality)
  ].filter((item): item is JsonObject => item !== undefined);
  for (const payload of payloads) {
    const metrics = objectValue(payload.metrics);
    const rawMetric = metrics?.[metricId] ?? payload[metricId] ?? payload[normalizeMetricId(metricId)];
    if (isObject(rawMetric)) {
      return rawMetric.actual ?? rawMetric.value ?? rawMetric.score ?? rawMetric.total ?? rawMetric.count ?? rawMetric.ms ?? rawMetric.usd;
    }
    if (rawMetric !== undefined) {
      return rawMetric;
    }
  }
  return undefined;
}

function derivedTradeoffMetric(
  metricId: string,
  output: AgentWorkflowRunOutput,
  traceEvents: readonly TraceEvent[]
): JsonValue | undefined {
  const normalized = normalizeMetricId(metricId);
  if (normalized === "durationms" || normalized === "latencyms" || normalized.endsWith("durationms") || normalized.endsWith("latencyms")) {
    const observed = numericTraceValues(traceEvents, ["durationMs", "latencyMs", "elapsedMs"]);
    return Math.max(workflowDurationMs(output), ...observed);
  }
  if (normalized.includes("cost") || normalized.includes("spend")) {
    const values = numericTraceValues(traceEvents, ["costUsd", "estimatedCostUsd", "cost", "spendUsd"]);
    return values.length > 0 ? sumNumbers(values) : undefined;
  }
  if (normalized.includes("token")) {
    const values = [
      ...numericTraceValues(traceEvents, ["tokens", "totalTokens", "total_tokens"]),
      ...traceEvents.flatMap((event) => numericObjectValues(objectValue(event.data.usage), ["tokens", "totalTokens", "total_tokens", "total"]))
    ];
    return values.length > 0 ? sumNumbers(values) : undefined;
  }
  if (normalized.includes("toolcall")) {
    const started = traceEvents.filter((event) => event.kind === "tool.started").length;
    return started > 0 ? started : traceEvents.filter((event) => event.kind === "tool.finished").length;
  }
  if (normalized.includes("success")) {
    return output.status === "succeeded" ? 1 : 0;
  }
  return undefined;
}

function tradeoffEvidenceRefsFromValue(value: JsonValue | ContentPart[] | undefined): string[] {
  if (!isObject(value)) {
    return [];
  }
  return uniqueStrings([
    ...stringList(value.evidenceRefs ?? value.evidenceRef),
    ...stringList(objectValue(value.optimizationTradeoff)?.evidenceRefs ?? objectValue(value.optimizationTradeoff)?.evidenceRef),
    ...stringList(objectValue(value.tradeoff)?.evidenceRefs ?? objectValue(value.tradeoff)?.evidenceRef),
    ...stringList(objectValue(value.tradeoffs)?.evidenceRefs ?? objectValue(value.tradeoffs)?.evidenceRef),
    ...stringList(objectValue(value.operationalMetrics)?.evidenceRefs ?? objectValue(value.operationalMetrics)?.evidenceRef)
  ]);
}

function normalizeMetricId(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function workflowDurationMs(output: AgentWorkflowRunOutput): number {
  return Math.max(0, Date.parse(output.endedAt) - Date.parse(output.startedAt));
}

function numericTraceValues(traceEvents: readonly TraceEvent[], keys: readonly string[]): number[] {
  return traceEvents.flatMap((event) => numericObjectValues(event.data, keys));
}

function numericObjectValues(object: JsonObject | undefined, keys: readonly string[]): number[] {
  if (object === undefined) {
    return [];
  }
  return keys
    .map((key) => numberValue(object[key]))
    .filter((value): value is number => value !== undefined);
}

function sumNumbers(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0);
}

function objectValue(value: JsonValue | undefined): JsonObject | undefined {
  return isObject(value) ? value : undefined;
}

function stringValue(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanValue(value: JsonValue | undefined): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function workflowAgentIdForNode(workflow: AgentWorkflow, nodeId: string): string | undefined {
  const config = workflow.nodes.find((node) => node.id === nodeId)?.config;
  const agentId = config?.agentId;
  if (typeof agentId === "string") {
    return agentId;
  }
  const agent = config?.agent;
  return isObject(agent) && typeof agent.id === "string" ? agent.id : undefined;
}

function workflowToolNameForNode(workflow: AgentWorkflow, nodeId: string): string | undefined {
  const node = workflow.nodes.find((item) => item.id === nodeId);
  if (node?.kind !== "tool") {
    return undefined;
  }
  const tool = node.config?.tool ?? node.config?.name;
  return typeof tool === "string" ? tool : undefined;
}

function stringifyWorkflowValue(value: JsonValue | ContentPart[]): string {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (isObject(part) && part.type === "text" && typeof part.text === "string") {
          return part.text;
        }
        return JSON.stringify(part);
      })
      .join("\n");
  }
  return JSON.stringify(value);
}

function stringList(value: JsonValue | undefined): string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string");
  }
  return [];
}

function requiredStringParam(params: JsonObject, key: string, kind: WorkflowEvalJudgeKind): string {
  const value = params[key];
  if (typeof value !== "string") {
    throw new Error(`${kind} requires string param: ${key}`);
  }
  return value;
}

function numberParam(value: JsonValue | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function optionalNumberParam(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanParam(value: JsonValue | undefined, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

const WORKFLOW_SEQUENCE_MODES = ["exact", "prefix", "subsequence"] as const;

/**
 * `workflow.node.sequence` / `workflow.agent.sequence` mode: absent means `subsequence`; anything else
 * must be one of the three modes, the rule agent suites' `tool.sequence` follows since F-062. An unknown
 * or mis-cased mode used to be scored as `subsequence`, which silently turned a strict `"Exact"` gate
 * into a lenient one. Suite validation calls this with the judge's JSON path; scoring calls it again so
 * a judge handed straight to `evaluateWorkflowJudge` is refused the same way.
 */
function sequenceMode(value: JsonValue | undefined, path = "params.mode"): "exact" | "prefix" | "subsequence" {
  if (value === undefined) {
    return "subsequence";
  }
  if (value === "exact" || value === "prefix" || value === "subsequence") {
    return value;
  }
  throw new Error(`${path} must be one of ${WORKFLOW_SEQUENCE_MODES.join(", ")}; got ${JSON.stringify(value)}.`);
}

function sequenceMatches(actual: readonly string[], expected: readonly string[], mode: "exact" | "prefix" | "subsequence"): boolean {
  if (mode === "exact") {
    return actual.length === expected.length && actual.every((item, index) => item === expected[index]);
  }
  if (mode === "prefix") {
    return expected.every((item, index) => actual[index] === item);
  }

  let cursor = 0;
  for (const item of actual) {
    if (item === expected[cursor]) {
      cursor += 1;
    }
    if (cursor === expected.length) {
      return true;
    }
  }
  return expected.length === 0;
}

function boundedCountScore(count: number, min: number | undefined, max: number | undefined): number {
  const lowerScore = min === undefined || min <= 0 ? 1 : Math.min(1, count / min);
  const upperScore = max === undefined || count <= max ? 1 : max / Math.max(count, 1);
  return Math.min(lowerScore, upperScore);
}

function weightedAverage(results: readonly WorkflowEvalJudgeResult[]): number {
  if (results.length === 0) {
    return 1;
  }
  const totalWeight = results.reduce((sum, result) => sum + result.weight, 0);
  if (totalWeight <= 0) {
    return average(results.map((result) => result.score));
  }
  return results.reduce((sum, result) => sum + result.score * result.weight, 0) / totalWeight;
}

function average(values: readonly number[]): number {
  return values.length === 0 ? 1 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function intersection(left: readonly string[], right: readonly string[]): string[] {
  return uniqueStrings(left.filter((value) => right.includes(value)));
}

function isObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function compactJson(value: Record<string, JsonValue | undefined>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function jsonObjectArray(value: JsonValue | undefined): JsonObject[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

/** Options for one `WorkflowEvalRunner.runSuite` call. */
export interface WorkflowEvalRunOptions {
  /**
   * How many times each case runs, one run after another. Above 1, each run gets its own session (the
   * case's session id, or `workflow-eval-<suite>-<case>`, with `-r<n>` appended), and each case result
   * carries `repeats` (pass rate, mean, standard deviation, min and max of the score, as
   * `EvalRunner.runSuite` records them) and `samples` (one result per run); its `score` is the mean, and it
   * passes only when every run passed. With 1, the result is the same as without options.
   *
   * @default 1
   */
  readonly repeats?: number;
}

/** Runs a case once, or `repeats` times in a row and aggregates the runs. */
async function runCaseRepeats(
  repeats: number,
  run: (repeat: number | undefined) => Promise<WorkflowEvalCaseResult>
): Promise<WorkflowEvalCaseResult> {
  if (repeats === 1) {
    return run(undefined);
  }
  const samples: WorkflowEvalCaseResult[] = [];
  for (let repeat = 1; repeat <= repeats; repeat += 1) {
    samples.push(await run(repeat));
  }
  return aggregateRepeatedRuns(samples);
}

// The fields a repeated case adds, declared here (merged into the interface above) so the cited lines
// before this point do not move.
export interface WorkflowEvalCaseResult {
  /** Set when the suite ran with `repeats` above 1: the case's pass rate and score spread over its runs. */
  readonly repeats?: EvalCaseRepeatStats;
  /**
   * Set when the suite ran with `repeats` above 1: one result per run, in run order. The case's own
   * output, ids and judge results are those of its first failing run, else its first run.
   */
  readonly samples?: readonly WorkflowEvalCaseResult[];
  /** On a sample of a repeated case: which run it is, from 1. */
  readonly repeat?: number;
}

/** The session of one run of a case: the case's session, with `-r<n>` appended when the case repeats. */
function repeatSessionId(sessionId: string, repeat: number | undefined): string {
  return repeat === undefined ? sessionId : `${sessionId}-r${repeat}`;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { aggregateRepeatedRuns, repeatStatsToJson, resolveEvalRunOptions, type EvalCaseRepeatStats } from "./eval-repeats.js";
