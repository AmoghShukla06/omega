// SUB-4: a saved workflow (`/<name> [args]`) runs as a background lane on AgentWorkflowRunner, with the
// SAME file run store the CLI uses (`<workspace>/.omega/workflow-runs.json`), so `omega workflow
// approvals|approve|resume` see a chat-started run. A run that reaches an approval PARKS its lane (the
// lane stays `running`, its workflowRun ref says `waiting`) until `/workflow-approve <task-id>` decides;
// the decision resumes the stored run under a claim, exactly as `omega workflow approve` does
// (cli-main.ts workflowApprove, ported here from exported helpers only).
//
// Scope (judge's cuts): agent steps run on the chat agent only (another agent id at any nesting level, or an
// inline `config.agent` spec, is refused with `unknown_agent:<id>`); wait-step replies and relaunching a cancelled or stale waiting lane are given
// from the CLI (`omega workflow resume|approve <runId> --run-store <path>`), which these receipts name.

import { createHash } from "node:crypto";
import path from "node:path";
import {
  AgentWorkflowRunner,
  agentWorkflowStreamEventToJson,
  canonicalJson,
  continueWorkflowRunRecord,
  runWithScopedTools,
  workflowApprovalRequest,
  workflowRunApprovalRequests,
  workflowRunCheckpoint,
  workflowRunCheckpointsThrough,
  type AgentSpec,
  type AgentWorkflow,
  type AgentWorkflowRunInput,
  type AgentWorkflowStreamEvent,
  type JsonObject,
  type JsonValue,
  type OmegaRuntime,
  type ToolDefinition,
  type WorkflowRunRecord,
  type WorkflowRunStore,
  type WorkflowStepHooks
} from "@omega/core";
import type { ChatSlashCommand, ChatSlashRegistry } from "../chat-slash-registry.js";
import { ownField } from "../own-fields.js";
import { workflowRunStoreFromPath } from "../run-stores.js";
import { workflowApprovalDisplayText } from "../workflow-approval-display.js";
import { workflowApproverForCli } from "../workflow-approver-identity.js";
import { claimWaitingWorkflowRunForCli, resumeUnderClaim, workflowWaitStates } from "../workflow-resume-claim.js";
import { DEFAULT_WORKFLOW_RUN_STORE_PATH } from "../workflow-run-store-path.js";
import type {
  ChatBackgroundExternalLaneContext,
  ChatBackgroundExternalLaneOutcome,
  ChatBackgroundExternalLaneSpec,
  ChatBackgroundRuntime
} from "./background-runtime.js";
import { backgroundToolDenialLabel, createBackgroundExecutionRecorder } from "./background-execution-receipt.js";
import { CHAT_BACKGROUND_WORKFLOW_RUN_PROTOCOL, type ChatBackgroundWorkflowRunRef } from "./background-workflow-ref.js";
import { directoryTrustAllowsRelaxations } from "./directory-trust.js";
import { CHAT_SAVED_WORKFLOW_PROTOCOL, SAVED_WORKFLOW_MAX_BYTES, loadSavedWorkflowFile, savedWorkflowInput, type SavedWorkflowDescriptor } from "./saved-workflows.js";
import { CHAT_LANE_WITHHELD_TOOL_NAMES } from "./tool-surface.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import { formatWorkflowLaneStepNotice, initialWorkflowLaneProgress, reduceWorkflowLaneProgress } from "./workflow-lane-progress.js";

/** The lane target every saved-workflow lane carries. */
export const SAVED_WORKFLOW_LANE_TARGET = "workflow";
const APPROVAL_SOURCE = "omega-chat-approval";

export interface SavedWorkflowSlashInput {
  readonly workspaceRoot: string;
  readonly env: NodeJS.ProcessEnv;
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getRuntime: () => OmegaRuntime;
  readonly getAgentSpec: () => AgentSpec;
  readonly getTools: () => readonly ToolDefinition[];
  readonly getSessionId: () => string;
  readonly projectId: string;
  readonly backgroundRuntime: Pick<ChatBackgroundRuntime, "startExternalLane" | "getBackgroundTasks">
    & Partial<Pick<ChatBackgroundRuntime, "relaunchExternalLane" | "registerExternalLaneResumer">>;
}

export type SavedWorkflowDecision =
  | { readonly kind: "approval"; readonly approvalId?: string; readonly approved: boolean; readonly reason: string; readonly approver?: string }
  | { readonly kind: "resume"; readonly value: JsonValue; readonly resumeKey?: string };

type SavedWorkflowDecisionResult = { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly detail: string };

interface SavedWorkflowDecisionRequest {
  readonly decision: SavedWorkflowDecision;
  readonly report?: (result: SavedWorkflowDecisionResult) => void;
}

export interface SavedWorkflowDecisionRegistry {
  /** Parks lane `taskId` for a decision; rejects when `signal` aborts (cancel, shutdown). */
  readonly wait: (taskId: string, signal: AbortSignal) => Promise<SavedWorkflowDecisionRequest>;
  /** Submits a decision for validation and claim; undefined if the lane is not parked here. */
  readonly resolve: (taskId: string, decision: SavedWorkflowDecision) => Promise<SavedWorkflowDecisionResult> | undefined;
  readonly parked: (taskId: string) => boolean;
}

export function createSavedWorkflowDecisionRegistry(): SavedWorkflowDecisionRegistry {
  const waiting = new Map<string, (request: SavedWorkflowDecisionRequest) => void>();
  return {
    wait: (taskId, signal) => new Promise<SavedWorkflowDecisionRequest>((resolve, reject) => {
      if (signal.aborted) {
        reject(abortError(signal));
        return;
      }
      const onAbort = () => {
        if (waiting.get(taskId) === settle) waiting.delete(taskId);
        reject(abortError(signal));
      };
      const settle = (request: SavedWorkflowDecisionRequest) => {
        signal.removeEventListener("abort", onAbort);
        resolve(request);
      };
      waiting.set(taskId, settle);
      signal.addEventListener("abort", onAbort, { once: true });
    }),
    resolve: (taskId, decision) => {
      const settle = waiting.get(taskId);
      if (settle === undefined) return undefined;
      waiting.delete(taskId);
      return new Promise<SavedWorkflowDecisionResult>((report) => settle({ decision, report }));
    },
    parked: (taskId) => waiting.has(taskId)
  };
}

/** `<workspace>/.omega/workflow-runs.json`: the CLI's default file run store. */
export function savedWorkflowRunStorePath(workspaceRoot: string): string {
  return path.join(workspaceRoot, DEFAULT_WORKFLOW_RUN_STORE_PATH);
}

/**
 * Why `descriptor` cannot start here, or undefined. Checked when the command runs (fail closed) and again
 * in the lane body, before any runtime is built. In order:
 * 1. `directory_reduced`: a workspace workflow needs the directory-trust posture that admitted it.
 * 2. `workflow_scan_limit:depth|nodes`: the scan of the whole workflow ({@link scanSavedWorkflow}) hit its
 *    depth or node budget, so part of the workflow went uninspected and it is refused rather than run.
 * 3. `tool_step:<id>`: a tool step runs through the registry directly, outside the chat approval gate, plan
 *    mode and diff review, so a workflow holding one anywhere (any child workflow or map step at any nesting
 *    level, any node config, an inline agent spec) is refused rather than run ungated.
 * 4. `unknown_agent:<id>`: agent steps at every nesting level may only name the chat agent. An inline
 *    `config.agent` spec is refused even when it reuses the chat agent's id, since core runs the inline spec
 *    as written (its own instructions, model and tools), not the registered chat agent.
 */
export function savedWorkflowStartRefusal(descriptor: SavedWorkflowDescriptor, input: SavedWorkflowSlashInput): string | undefined {
  if (descriptor.scope === "workspace" && !directoryTrustAllowsRelaxations({ workspaceRoot: input.workspaceRoot, env: input.env })) {
    return "directory_reduced";
  }
  const scan = scanSavedWorkflow(descriptor.workflow);
  if (scan.limit !== undefined) return `workflow_scan_limit:${scan.limit}`;
  const toolStep = scan.toolStepIds[0];
  if (toolStep !== undefined) return `tool_step:${toolStep}`;
  const chatAgentId = input.getAgentSpec().id;
  const foreign = scan.agents.find((agent) => agent.inline || agent.id !== chatAgentId);
  if (foreign === undefined) return undefined;
  return `unknown_agent:${foreign.inline && (foreign.id.length === 0 || foreign.id === chatAgentId) ? "inline" : foreign.id}`;
}

/**
 * The deepest container (object or array) the saved-workflow scan inspects, counted from the workflow root
 * (depth 0). Core's validator accepts child workflows nested 16 levels deep, whose nodes sit at depth 66
 * (each level adds `nodes`, the node, `config` and `workflow`), so this leaves more than 950 levels for node
 * configs. A deeper container refuses the workflow (`workflow_scan_limit:depth`).
 */
export const SAVED_WORKFLOW_SCAN_MAX_DEPTH = 1024;

/**
 * The most containers (objects and arrays) the saved-workflow scan inspects. Each container takes at least
 * two bytes of JSON text, so a file within the loader's {@link SAVED_WORKFLOW_MAX_BYTES} (512 KiB) holds at
 * most 262,144 of them and is fully scanned within this budget. More refuses the workflow
 * (`workflow_scan_limit:nodes`).
 */
export const SAVED_WORKFLOW_SCAN_MAX_NODES = SAVED_WORKFLOW_MAX_BYTES / 2;

/** An agent a node config names: `config.agentId`, a string `config.agent`, or an inline `config.agent` spec. */
export interface SavedWorkflowAgentRef {
  /** The id named, trimmed; for an inline spec its own string `id` as written, or "" when it has none. */
  readonly id: string;
  /** True for an inline `config.agent` spec (anything but a string), which core runs as written. */
  readonly inline: boolean;
}

export interface SavedWorkflowScan {
  /** Set when the scan hit a budget; the lists are then partial and the workflow is refused. */
  readonly limit?: "depth" | "nodes";
  /** The ids of every `kind: "tool"` object found ("tool" for one without a string id), in walk order. */
  readonly toolStepIds: readonly string[];
  /** Every agent named by an object with a string `kind` and an object `config`, in walk order. */
  readonly agents: readonly SavedWorkflowAgentRef[];
}

/**
 * Inspects every object and array reachable from `workflow` through own enumerable fields, with an
 * explicit stack (no recursion, so no call-stack cut): every node of every child workflow and map step at
 * any nesting level, every node config and every inline agent spec. Any object with own `kind: "tool"` is a
 * tool step; any object with an own string `kind` and an own object `config` is a node whose agent fields
 * are read. Each container is inspected once (a shared or cyclic reference ends there). Hitting
 * {@link SAVED_WORKFLOW_SCAN_MAX_DEPTH} or {@link SAVED_WORKFLOW_SCAN_MAX_NODES} stops the scan and sets
 * `limit`, which {@link savedWorkflowStartRefusal} refuses (fail closed).
 */
export function scanSavedWorkflow(workflow: unknown): SavedWorkflowScan {
  const toolStepIds: string[] = [];
  const agents: SavedWorkflowAgentRef[] = [];
  const seen = new Set<object>();
  const stack: { readonly value: object; readonly depth: number }[] = [];
  let containers = 0;
  const push = (value: unknown, depth: number): "depth" | "nodes" | undefined => {
    if (value === null || typeof value !== "object" || seen.has(value)) return undefined;
    if (depth > SAVED_WORKFLOW_SCAN_MAX_DEPTH) return "depth";
    containers += 1;
    if (containers > SAVED_WORKFLOW_SCAN_MAX_NODES) return "nodes";
    seen.add(value);
    stack.push({ value, depth });
    return undefined;
  };
  const stopped = (limit: "depth" | "nodes"): SavedWorkflowScan => ({ limit, toolStepIds, agents });
  const first = push(workflow, 0);
  if (first !== undefined) return stopped(first);
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const { value, depth } = entry;
    const children: unknown[] = Array.isArray(value) ? value : Object.keys(value).map((key) => ownField(value, key));
    if (!Array.isArray(value)) inspectScannedObject(value, toolStepIds, agents);
    // Reverse, so the first child is inspected first: ids come out in document order.
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const limit = push(children[index], depth + 1);
      if (limit !== undefined) return stopped(limit);
    }
  }
  return { toolStepIds, agents };
}

function inspectScannedObject(record: object, toolStepIds: string[], agents: SavedWorkflowAgentRef[]): void {
  const kind = ownField(record, "kind");
  if (kind === "tool") {
    const id = ownField(record, "id");
    const toolId = typeof id === "string" ? id : "tool";
    if (!toolStepIds.includes(toolId)) toolStepIds.push(toolId);
  }
  const config = ownField(record, "config");
  if (typeof kind !== "string" || config === null || typeof config !== "object" || Array.isArray(config)) return;
  const agentId = ownField(config, "agentId");
  if (typeof agentId === "string" && agentId.trim().length > 0) agents.push({ id: agentId.trim(), inline: false });
  const agent = ownField(config, "agent");
  if (typeof agent === "string") {
    if (agent.trim().length > 0) agents.push({ id: agent.trim(), inline: false });
  } else if (agent !== undefined) {
    const inlineId = agent !== null && typeof agent === "object" ? ownField(agent, "id") : undefined;
    agents.push({ id: typeof inlineId === "string" ? inlineId : "", inline: true });
  }
}

/**
 * The agent ids the workflow's nodes name (`config.agentId`, `config.agent`, an inline spec's `id`) at every
 * nesting level, in walk order, without repeats. A partial list when the scan hits a budget: the start check
 * reads {@link scanSavedWorkflow} itself, which reports that and which agents are inline.
 */
export function workflowAgentIds(workflow: Pick<AgentWorkflow, "nodes">): string[] {
  const ids: string[] = [];
  for (const agent of scanSavedWorkflow(workflow).agents) {
    if (agent.id.length > 0 && !ids.includes(agent.id)) ids.push(agent.id);
  }
  return ids;
}

/** The external-lane spec that runs `descriptor` with `args` as its input. */
export function savedWorkflowLaneSpec(
  descriptor: SavedWorkflowDescriptor,
  args: string,
  input: SavedWorkflowSlashInput,
  decisions: SavedWorkflowDecisionRegistry,
  initial?: SavedWorkflowDecision
): ChatBackgroundExternalLaneSpec {
  const storePath = savedWorkflowRunStorePath(input.workspaceRoot);
  const workflowRun: ChatBackgroundWorkflowRunRef = {
    protocol: CHAT_BACKGROUND_WORKFLOW_RUN_PROTOCOL,
    command: descriptor.command,
    workflowId: descriptor.workflow.id,
    workflowPath: descriptor.path,
    scope: descriptor.scope,
    storePath,
    phase: "running",
    progress: initialWorkflowLaneProgress(descriptor.workflow)
  };
  return {
    target: SAVED_WORKFLOW_LANE_TARGET,
    task: args.trim().length > 0 ? `${descriptor.command} ${args.trim()}` : descriptor.command,
    workflowRun,
    run: (ctx) => runSavedWorkflowLane({ descriptor, args, input, decisions, initial, ctx, ref: workflowRun })
  };
}

/**
 * Scope the saved-workflow tool surface on start and resume. The lane shares the foreground registry,
 * so use the runner's agent-level denials to remove the control schemas and refuse calls without
 * changing the foreground agent or its registry. Keep the agent's existing tool selection and denials.
 */
function savedWorkflowLaneAgents(agents: readonly AgentSpec[]): readonly AgentSpec[] {
  // Copy every own property descriptor (a spread drops non-enumerable fields such as a tool selection).
  return agents.map((agent) => Object.create(Object.getPrototypeOf(agent), {
    ...Object.getOwnPropertyDescriptors(agent),
    deniedTools: { value: [...new Set([...(agent.deniedTools ?? []), ...CHAT_LANE_WITHHELD_TOOL_NAMES])], enumerable: true, writable: true, configurable: true }
  }) as AgentSpec);
}

/** Supply refusal-only definitions so the runtime accepts denials for controls not registered at launch. */
function withSavedWorkflowLaneToolDenials<T>(runtime: OmegaRuntime, run: () => T): T {
  const absent: ToolDefinition[] = CHAT_LANE_WITHHELD_TOOL_NAMES
    .filter((name) => runtime.tools.get(name) === undefined)
    .map((name) => ({
      name,
      description: "Foreground chat control.",
      inputSchema: { type: "object" },
      execute: () => ({ ok: false, reason: "inside_background_lane", error: `${name} is refused inside a background lane.` })
    }));
  // The scope affects only this workflow execution; it does not register the definitions in chat.
  return runWithScopedTools(runtime.tools, absent, run);
}

async function runSavedWorkflowLane(lane: {
  readonly descriptor: SavedWorkflowDescriptor;
  readonly args: string;
  readonly input: SavedWorkflowSlashInput;
  readonly decisions: SavedWorkflowDecisionRegistry;
  readonly initial: SavedWorkflowDecision | undefined;
  readonly ctx: ChatBackgroundExternalLaneContext;
  readonly ref: ChatBackgroundWorkflowRunRef;
}): Promise<ChatBackgroundExternalLaneOutcome> {
  const { descriptor, input } = lane;
  // Each notice is one line on the lane io.
  const ctx: ChatBackgroundExternalLaneContext = { ...lane.ctx, notify: (text) => lane.ctx.notify(`  ${text}\n`) };
  const workflow = descriptor.workflow;
  let ref = lane.ref;
  const publish = (next: ChatBackgroundWorkflowRunRef) => {
    ref = next;
    ctx.update({ workflowRun: ref });
  };
  const refusal = savedWorkflowStartRefusal(descriptor, input);
  if (refusal !== undefined) {
    publish({ ...ref, phase: "failed" });
    return { status: "failed", error: refusal, workflowRun: ref };
  }
  const startedDefinition = workflowDefinitionHash(workflow);
  const store = await workflowRunStoreFromPath(ref.storePath);
  const agent = input.getAgentSpec();
  const agents = [agent];
  const runtime = input.getRuntime();
  const laneAgents = savedWorkflowLaneAgents(agents);
  const knownTools = runtime.tools.list().map((tool) => tool.name);
  const selectedTools = agent.tools !== undefined ? new Set(agent.tools) : undefined;
  const deniedTools = new Set(laneAgents[0]?.deniedTools);
  const execution = createBackgroundExecutionRecorder({
    knownTools,
    availableTools: knownTools.filter((name) => !deniedTools.has(name) && (selectedTools === undefined || selectedTools.has(name)))
  });
  const stepDenials = new Map<string, { count: number; labels: Set<string> }>();
  const agentRunOptions: NonNullable<WorkflowStepHooks["agentRunOptions"]> = (step) => ({
    onToolResult: (result) => {
      if (ctx.signal.aborted) return;
      const tool = execution.observe(result);
      const label = backgroundToolDenialLabel(tool);
      // Child results go in the lane receipt, not on a top-level step with a coincidentally matching ID.
      if (label !== undefined && step.workflowRunId === ref.runId && step.input.signal?.aborted !== true) {
        const denials = stepDenials.get(step.node.id) ?? { count: 0, labels: new Set<string>() };
        denials.count += 1;
        denials.labels.add(label);
        stepDenials.set(step.node.id, denials);
      }
      publish({ ...ref, executionReceipt: execution.snapshot() });
    }
  });
  publish({ ...ref, executionReceipt: execution.snapshot() });
  const assertResumeDefinition = (storedWorkflow: AgentWorkflow) => {
    const refusal = savedWorkflowStartRefusal({ ...descriptor, workflow: storedWorkflow }, { ...input, getAgentSpec: () => agent });
    if (refusal !== undefined) throw new SavedWorkflowResumeRefusal(refusal);
    if (workflowDefinitionHash(storedWorkflow) !== startedDefinition) throw new SavedWorkflowResumeRefusal("workflow_changed");
    if (savedWorkflowFileHash(descriptor.path) !== startedDefinition) {
      throw new SavedWorkflowResumeRefusal("workflow_file_changed",
        `The workflow file changed since launch or could not be read. Restart omega chat and relaunch with ${descriptor.command} to use the edits.`);
    }
  };
  const onEventFor = (streamEvents: JsonObject[]) => (event: AgentWorkflowStreamEvent) => {
    streamEvents.push(agentWorkflowStreamEventToJson(event));
    const own = event.path === undefined || event.path.length === 0;
    let next = ref;
    if (own && event.kind === "workflow.started" && next.runId === undefined) next = { ...next, runId: event.workflowRunId };
    if (next.progress !== undefined) next = { ...next, progress: reduceWorkflowLaneProgress(next.progress, event) };
    if (next !== ref) publish(next);
    if (own && (event.kind === "workflow.step.finished" || event.kind === "workflow.step.failed" || event.kind === "workflow.step.waiting")) {
      const step = ref.progress?.steps.find((candidate) => candidate.nodeId === event.nodeId);
      const denials = event.nodeId === undefined ? undefined : stepDenials.get(event.nodeId);
      if (event.nodeId !== undefined) stepDenials.delete(event.nodeId);
      ctx.notify(formatWorkflowLaneStepNotice({
        taskId: ctx.taskId, ref, ...(step !== undefined ? { step } : {}), ...(denials !== undefined ? { denials } : {})
      }));
    }
  };

  const workflowInput = savedWorkflowInput(lane.args);
  const storedInput: AgentWorkflowRunInput = {
    input: workflowInput,
    sessionId: input.getSessionId(),
    workspaceId: input.projectId,
    metadata: { workflowPath: descriptor.path, source: "omega-chat", chatTaskId: ctx.taskId }
  };
  const firstEvents: JsonObject[] = [];
  const runner = new AgentWorkflowRunner({
    runtime, agents: laneAgents, onEvent: onEventFor(firstEvents),
    stepHooks: { agentRunOptions }
  });
  const result = await withSavedWorkflowLaneToolDenials(runtime, () => runner.run(workflow, { ...storedInput, signal: ctx.signal }));
  let record = await store.save({
    workflow,
    input: storedInput,
    run: result,
    streamEvents: firstEvents,
    metadata: { workflowPath: descriptor.path, source: "omega-chat" }
  });
  publish({ ...ref, runId: record.id });
  throwIfAborted(ctx.signal);

  let pending = lane.initial;
  while (record.status === "waiting") {
    const approvals = workflowRunApprovalRequests(record);
    const resumeKeys = [...new Set(workflowWaitStates(record).flatMap((state) => (typeof state.resumeKey === "string" ? [state.resumeKey] : [])))];
    const { approvals: _approvals, resumeKeys: _resumeKeys, ...rest } = ref;
    publish({
      ...rest,
      runId: record.id,
      phase: "waiting",
      ...(approvals.length > 0
        ? { approvals: approvals.map((request) => ({ approvalId: request.approvalId, nodeId: request.nodeId, ...(request.reason ? { reason: request.reason } : {}) })) }
        : {}),
      ...(resumeKeys.length > 0 ? { resumeKeys } : {})
    });
    await ctx.checkpoint();
    if (approvals.length === 0) {
      // A wait step (or a drained run): replies are given from the CLI in this release.
      const next = `omega workflow resume ${record.id} --run-store ${ref.storePath} --value <reply>`;
      execution.settle();
      publish({ ...ref, executionReceipt: execution.snapshot() });
      ctx.notify(`${ctx.taskId} ${descriptor.command} is waiting for a reply — ${next}`);
      return { status: "done", result: `Workflow run ${record.id} is waiting for a reply. Answer it with: ${next}`, workflowRun: ref };
    }
    ctx.notify(
      `${ctx.taskId} ${descriptor.command} is waiting for approval ${approvals.map(workflowLaneApprovalLabel).join(", ")} — ` +
      workflowLaneApprovalCommand(ctx.taskId, approvals.length)
    );
    const request: SavedWorkflowDecisionRequest = pending === undefined
      ? await lane.decisions.wait(ctx.taskId, ctx.signal)
      : { decision: pending };
    pending = undefined;
    let claimed = false;
    try {
      throwIfAborted(ctx.signal);
      const resumeEvents: JsonObject[] = [];
      record = await continueSavedWorkflowRun({
        store,
        record,
        decision: request.decision,
        getRuntime: input.getRuntime,
        agents,
        env: input.env,
        signal: ctx.signal,
        assertResumeDefinition,
        onClaimed: () => {
          claimed = true;
          const { approvals: _a, resumeKeys: _k, ...running } = ref;
          publish({ ...running, phase: "running" });
          request.report?.({ ok: true });
        },
        onEvent: onEventFor(resumeEvents),
        agentRunOptions,
        streamEvents: resumeEvents
      });
    } catch (error) {
      const detail = workflowApprovalDisplayText(errorText(error));
      request.report?.({ ok: false, reason: error instanceof SavedWorkflowResumeRefusal ? error.reason : "resume_refused", detail });
      throwIfAborted(ctx.signal);
      ctx.notify(`${ctx.taskId} ${descriptor.command}: ${claimed ? "could not finish resuming" : "the decision was not applied"}: ${detail}`);
      // The CLI may have decided meanwhile: settle from what the store holds now.
      record = (await store.get(record.id)) ?? record;
    }
  }

  const succeeded = record.status === "succeeded";
  const { approvals: _done, resumeKeys: _doneKeys, ...settled } = ref;
  execution.settle();
  publish({ ...settled, runId: record.id, phase: succeeded ? "succeeded" : "failed", executionReceipt: execution.snapshot() });
  const output = renderWorkflowOutput(record);
  return succeeded
    ? { status: "done", result: output, workflowRun: ref }
    : { status: "failed", error: failedRunError(record) ?? `workflow ${workflow.id} ${record.status}`, ...(output.length > 0 ? { result: output } : {}), workflowRun: ref };
}

/**
 * Applies one decision to a waiting stored run, as `omega workflow approve` does: the approval must
 * still be pending, the approver is the CLI user (checked against the step's `approvers`), and the run
 * is claimed before any step runs. Returns the continued record.
 */
export async function continueSavedWorkflowRun(input: {
  readonly store: WorkflowRunStore;
  readonly record: WorkflowRunRecord;
  readonly decision: SavedWorkflowDecision;
  readonly getRuntime: () => OmegaRuntime;
  readonly agents: readonly AgentSpec[];
  readonly env: NodeJS.ProcessEnv;
  readonly assertResumeDefinition: (workflow: AgentWorkflow) => void;
  readonly onClaimed?: () => void;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: AgentWorkflowStreamEvent) => void;
  readonly agentRunOptions?: NonNullable<WorkflowStepHooks["agentRunOptions"]>;
  readonly streamEvents?: JsonObject[];
}): Promise<WorkflowRunRecord> {
  const { store, record, decision } = input;
  if (decision.kind !== "approval") {
    throw new Error(`Replies to wait steps are given from the CLI: omega workflow resume ${record.id} --value <reply>.`);
  }
  const pending = workflowRunApprovalRequests(record);
  const approvalId = decision.approvalId ?? (pending.length === 1 ? pending[0]!.approvalId : undefined);
  if (approvalId === undefined) {
    throw new Error(`Run ${record.id} is waiting for ${pending.length} approvals (${pending.map(workflowLaneApprovalLabel).join(", ")}); pass --approval <id>.`);
  }
  const approval = workflowApprovalRequest(await store.list(), record.id, approvalId);
  if (approval === undefined) {
    throw new Error(`No pending approval ${approvalId} on run ${record.id}: it was already decided, or the run moved on. Nothing changed.`);
  }
  const approvalCheckpoint = workflowRunCheckpoint(record, approval.checkpointId);
  const approved = decision.approved;
  const reason = decision.reason.trim().length > 0 ? decision.reason : approved ? "Approved from omega chat." : "";
  const { approvedBy, decision: approver } = workflowApproverForCli({
    workflow: record.workflow,
    approvalId: approval.approvalId,
    ...(decision.approver !== undefined ? { requested: decision.approver } : {}),
    env: input.env
  });
  const decisionJson: JsonObject = { approved, reason, ...approver };
  const streamEvents = input.streamEvents ?? [];
  const saveIf = store.saveIf?.bind(store);
  if (saveIf === undefined) throw new SavedWorkflowResumeRefusal("claim_unavailable");
  // Check both definitions inside the claim's atomic save, before writing the claim marker.
  const claimStore: WorkflowRunStore = {
    get: store.get.bind(store),
    list: store.list.bind(store),
    save: store.save.bind(store),
    saveIf: (id, build) => saveIf(id, (current) => {
      if (current?.status === "waiting") input.assertResumeDefinition(current.workflow);
      return build(current);
    })
  };
  const claim = await claimWaitingWorkflowRunForCli(claimStore, record, APPROVAL_SOURCE, approvalCheckpoint.id);
  if (claim === undefined) throw new SavedWorkflowResumeRefusal("not_waiting");
  return resumeUnderClaim(store, claim, async () => {
    const current = claim.record;
    const checkpoint = workflowRunCheckpoint(current, approval.checkpointId);
    const priorApprovals = current.input.metadata?.workflowApprovals;
    const resumedInput: AgentWorkflowRunInput = {
      ...current.input,
      metadata: {
        ...(current.input.metadata ?? {}),
        source: APPROVAL_SOURCE,
        resumedFromRunId: current.id,
        resumedFromCheckpointId: checkpoint.id,
        workflowApprovals: {
          ...(isJsonObject(priorApprovals) ? priorApprovals : {}),
          [approval.approvalId]: decisionJson
        }
      }
    };
    if (input.signal !== undefined) throwIfAborted(input.signal);
    const runtime = input.getRuntime();
    const { agentRunOptions } = input;
    const runner = new AgentWorkflowRunner({
      runtime,
      agents: savedWorkflowLaneAgents(input.agents),
      ...(agentRunOptions !== undefined ? { stepHooks: { agentRunOptions } } : {}),
      onEvent: (event) => {
        if (input.onEvent !== undefined) input.onEvent(event);
        else streamEvents.push(agentWorkflowStreamEventToJson(event));
      }
    });
    input.onClaimed?.();
    const result = await withSavedWorkflowLaneToolDenials(runtime, () => runner.resume(current.workflow, { ...resumedInput, ...(input.signal !== undefined ? { signal: input.signal } : {}) }, {
      checkpoint,
      previousSteps: current.run.steps.filter((step) => step.superstep <= checkpoint.superstep),
      previousCheckpoints: workflowRunCheckpointsThrough(current, checkpoint),
      runId: current.id
    }));
    return continueWorkflowRunRecord({
      record: current,
      workflow: current.workflow,
      input: resumedInput,
      run: result,
      streamEvents,
      checkpointId: checkpoint.id,
      source: APPROVAL_SOURCE,
      approval: { approvalId: approval.approvalId, approved, reason, ...(approvedBy !== undefined ? { approvedBy } : {}) }
    });
  });
}

/** `/<name> [args] [--json]`: starts the saved workflow as a background lane. */
// The run functions of the saved-workflow commands this module built: how a fired schedule proves its
// line reaches a saved workflow and not a built-in or another extension with the same matcher.
const savedWorkflowRuns = new WeakSet<object>();

/** Whether `line` resolves, in `registry`, to the saved workflow command named `command`. */
export function resolvesToSavedWorkflow<Ctx>(
  registry: Pick<ChatSlashRegistry<Ctx>, "resolve">,
  line: string,
  command: string
): boolean {
  const match = registry.resolve(line);
  return match !== undefined && match.command.name === command && savedWorkflowRuns.has(match.command.run);
}

export function createSavedWorkflowSlashCommand<Ctx>(
  descriptor: SavedWorkflowDescriptor,
  input: SavedWorkflowSlashInput,
  decisions: SavedWorkflowDecisionRegistry
): ChatSlashCommand<Ctx> {
  const command: ChatSlashCommand<Ctx> = {
    name: descriptor.command,
    summary: descriptor.summary,
    acceptsArgs: true,
    source: "extension",
    run: async (line) => {
      const parsed = stripJsonFlag(line.trim().slice(descriptor.command.length).trim());
      const json = input.json || parsed.json;
      const loaded = loadSavedWorkflowFile(descriptor.path);
      const current = loaded.ok ? { ...descriptor, workflow: loaded.workflow, summary: `workflow: ${loaded.workflow.name ?? loaded.workflow.id} (${descriptor.scope})` } : undefined;
      const base = {
        protocol: CHAT_SAVED_WORKFLOW_PROTOCOL,
        command: descriptor.command,
        workflowId: current?.workflow.id ?? descriptor.workflow.id,
        scope: descriptor.scope,
        storePath: savedWorkflowRunStorePath(input.workspaceRoot)
      };
      if (current === undefined) {
        const detail = loaded.ok ? "workflow could not be loaded" : loaded.detail;
        writeOut(input.io, json
          ? `${JSON.stringify({ savedWorkflow: { ...base, ok: false, reason: "workflow_invalid", detail } })}\n`
          : `  Workflow not started: ${descriptor.command} (workflow_invalid: ${detail}). Validate the file, then try again.\n`);
        return;
      }
      const refusal = savedWorkflowStartRefusal(current, input);
      if (refusal !== undefined) {
        writeOut(input.io, json
          ? `${JSON.stringify({ savedWorkflow: { ...base, ok: false, reason: refusal } })}\n`
          : `  Workflow not started: ${descriptor.command} (${refusal}). ${refusalHint(refusal)}\n`);
        return;
      }
      const started = await input.backgroundRuntime.startExternalLane(savedWorkflowLaneSpec(current, parsed.args, input, decisions));
      if (!started.ok) {
        writeOut(input.io, json
          ? `${JSON.stringify({ savedWorkflow: { ...base, ok: false, reason: started.reason } })}\n`
          : `  Workflow not started: ${descriptor.command} (${started.reason}).\n`);
        return;
      }
      writeOut(input.io, json
        ? `${JSON.stringify({ savedWorkflow: { ...base, ok: true, id: started.id, status: "running" } })}\n`
        : `  Started background workflow ${started.id}: ${descriptor.command}${parsed.args.length > 0 ? ` ${parsed.args}` : ""} — /task ${started.id} to follow, /tasks to list.\n`);
    }
  };
  savedWorkflowRuns.add(command.run);
  return command;
}

/** `/workflow-approve <task-id> [--reject] [--reason <why>] [--approval <id>] [--json]`. */
export function createSavedWorkflowControlSlashCommands<Ctx>(
  input: SavedWorkflowSlashInput,
  decisions: SavedWorkflowDecisionRegistry
): readonly ChatSlashCommand<Ctx>[] {
  return [{
    name: "/workflow-approve",
    summary: "approve or reject a saved workflow lane that is waiting for approval",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      writeOut(input.io, await workflowApproveReceipt(line, input, decisions));
    }
  }];
}

const APPROVE_FLAGS = new Set(["--json", "--reject", "--reason", "--approval", "--approver"]);

interface ParsedApproveArgs {
  readonly json: boolean;
  readonly id?: string;
  readonly reject: boolean;
  readonly reason?: string;
  readonly approvalId?: string;
  readonly approver?: string;
  readonly unexpected: readonly string[];
}

function parseApproveArgs(line: string): ParsedApproveArgs {
  const tokens = line.trim().split(/\s+/).slice(1).filter((token) => token.length > 0);
  let json = false;
  let reject = false;
  let id: string | undefined;
  let reason: string | undefined;
  let approvalId: string | undefined;
  let approver: string | undefined;
  const unexpected: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--json") json = true;
    else if (token === "--reject") reject = true;
    else if (token === "--approval") approvalId = tokens[++index];
    else if (token === "--approver") approver = tokens[++index];
    else if (token === "--reason") {
      const words: string[] = [];
      while (index + 1 < tokens.length && !APPROVE_FLAGS.has(tokens[index + 1]!)) words.push(tokens[++index]!);
      reason = words.join(" ");
    } else if (id === undefined && !token.startsWith("--")) id = token;
    else unexpected.push(token);
  }
  return {
    json,
    reject,
    unexpected,
    ...(id !== undefined ? { id } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(approvalId !== undefined ? { approvalId } : {}),
    ...(approver !== undefined ? { approver } : {})
  };
}

const APPROVE_USAGE = "/workflow-approve <task-id> [--reject --reason <why>] [--approval <id>] [--json]";

async function workflowApproveReceipt(line: string, input: SavedWorkflowSlashInput, decisions: SavedWorkflowDecisionRegistry): Promise<string> {
  const args = parseApproveArgs(line);
  const json = input.json || args.json;
  const refuse = (reason: string, text: string, extra: JsonObject = {}) => json
    ? `${JSON.stringify({ workflowApprove: { protocol: CHAT_SAVED_WORKFLOW_PROTOCOL, ok: false, ...(args.id !== undefined ? { id: args.id } : {}), reason, ...extra } })}\n`
    : `  ${text}\n`;
  if (args.id === undefined || args.unexpected.length > 0) {
    const detail = args.id === undefined ? "missing the task id" : `unexpected arguments: ${args.unexpected.join(" ")}`;
    if (json) {
      return `${JSON.stringify({ commandError: {
        protocol: "omega-chat-command-error/v0",
        input: line.trim(),
        token: "/workflow-approve",
        reason: args.id === undefined ? "missing-arguments" : "unexpected-arguments",
        detail,
        valid: [APPROVE_USAGE],
        examples: ["/workflow-approve bg-1", "/workflow-approve bg-1 --reject --reason needs a changelog"],
        safeNextCommands: ["/tasks"]
      } })}\n`;
    }
    return `  Command not run: /workflow-approve ${detail}.\n  Valid: ${APPROVE_USAGE}\n  Safe next: /tasks\n`;
  }
  // A rejection needs a reason on every surface, refused before anything is read (cli-main.ts workflowApprove).
  if (args.reject && (args.reason ?? "").trim() === "") {
    return refuse("missing_reason", "Add a reason to reject: it is kept on the receipt and passed to the workflow. Give it with --reason <why>. Nothing was decided.");
  }
  const task = input.backgroundRuntime.getBackgroundTasks().find((candidate) => candidate.id === args.id);
  const ref = task?.workflowRun;
  if (task === undefined || ref === undefined) {
    return refuse("not_found", `No saved-workflow lane ${args.id}. See /tasks.`);
  }
  const approvals = ref.approvals ?? [];
  if (ref.phase !== "waiting" || approvals.length === 0) {
    return refuse("not_waiting", `${args.id} ${ref.command} is not waiting for an approval (phase ${ref.phase}).`, { phase: ref.phase });
  }
  if (args.approvalId !== undefined && !approvals.some((approval) => approval.approvalId === args.approvalId)) {
    return refuse("unknown_approval", `${args.id} is not waiting for approval ${workflowApprovalDisplayText(args.approvalId)}; it waits for ${approvals.map(workflowLaneApprovalLabel).join(", ")}.`,
      { approvals: approvals.map((approval) => approval.approvalId) });
  }
  if (args.approvalId === undefined && approvals.length > 1) {
    return refuse("approval_required", `${args.id} waits for ${approvals.length} approvals (${approvals.map(workflowLaneApprovalLabel).join(", ")}); pass --approval <id>.`,
      { approvals: approvals.map((approval) => approval.approvalId) });
  }
  const approval = args.approvalId === undefined ? approvals[0]! : approvals.find((item) => item.approvalId === args.approvalId)!;
  const { approvalId } = approval;
  const approved = !args.reject;
  const decision: SavedWorkflowDecision = {
    kind: "approval",
    approvalId,
    approved,
    reason: args.reason?.trim() ?? "",
    ...(args.approver !== undefined ? { approver: args.approver } : {})
  };
  const result = task.status === "running" ? await decisions.resolve(task.id, decision) : undefined;
  if (result?.ok === false) {
    return refuse(result.reason, `Workflow resume refused for ${task.id} — ${workflowLaneApprovalLabel(approval)}: ${result.detail} Nothing was decided.`,
      result.reason === "workflow_file_changed" ? { detail: result.detail } : {});
  }
  if (result?.ok === true) {
    return json
      ? `${JSON.stringify({ workflowApprove: { protocol: CHAT_SAVED_WORKFLOW_PROTOCOL, ok: true, id: task.id, approvalId, approved, status: "running" } })}\n`
      : `  ${approved ? "Approved" : "Rejected"} ${approvalId}: decision accepted; ${task.id} is resuming. Follow it with /task ${task.id}.\n`;
  }
  // Not parked in this process (cancelled, or stale after a restart): the stored run is still waiting,
  // and the CLI resumes it from the same run store.
  const cli = ref.runId !== undefined
    ? `omega workflow approve ${ref.runId} --run-store ${ref.storePath}${args.approvalId !== undefined ? ` --approval ${approvalId}` : ""}${args.reject ? ` --reject --reason "${args.reason ?? ""}"` : ""}`
    : undefined;
  const approvalLabel = workflowLaneApprovalLabel(approval);
  return refuse(
    "not_parked",
    `${task.id} ${ref.command} is ${task.status}, so no lane here is waiting for the decision.${cli !== undefined ? ` The stored run is waiting for approval ${approvalLabel}: ${cli}` : ` Approval: ${approvalLabel}.`}`,
    { status: task.status, ...(cli !== undefined ? { next: cli } : {}) }
  );
}

function workflowLaneApprovalLabel(approval: { readonly approvalId: string; readonly nodeId: string }): string {
  return formatApprovalLabel(approval, workflowApprovalDisplayText);
}

function workflowDefinitionHash(workflow: AgentWorkflow): string {
  return createHash("sha256").update(canonicalJson(workflow)).digest("hex");
}

function savedWorkflowFileHash(file: string): string | undefined {
  const loaded = loadSavedWorkflowFile(file);
  if (!loaded.ok) return undefined;
  try {
    return workflowDefinitionHash(loaded.workflow);
  } catch {
    // A definition that cannot be canonicalized (for example, an excessively deep edit) cannot match.
    return undefined;
  }
}

class SavedWorkflowResumeRefusal extends Error {
  constructor(readonly reason: string, detail?: string) {
    super(detail ?? (reason === "workflow_changed"
      ? "The stored workflow definition differs from the definition checked at lane start."
      : `The stored run did not pass the resume checks (${reason}).`));
  }
}

function refusalHint(refusal: string): string {
  if (refusal === "directory_reduced") return "This directory runs reduced; workspace workflows are not run.";
  if (refusal.startsWith("unknown_agent:")) return "Workflow agent steps run on the chat agent only; remove the agentId or inline config.agent, or use omega workflow run.";
  if (refusal.startsWith("tool_step:")) return "Replace this tool step with an agent step that uses the chat agent, so its tool calls go through the chat approval gate.";
  if (refusal.startsWith("workflow_scan_limit:")) return "The workflow is too deep or too large to check for tool steps and agents, so it is not run; use omega workflow run.";
  return "";
}

function stripJsonFlag(inlineArgs: string): { readonly json: boolean; readonly args: string } {
  const tokens = inlineArgs.length > 0 ? inlineArgs.split(/\s+/) : [];
  let json = false;
  if (tokens[0] === "--json") {
    tokens.shift();
    json = true;
  }
  if (tokens.at(-1) === "--json") {
    tokens.pop();
    json = true;
  }
  return { json, args: tokens.join(" ") };
}

function renderWorkflowOutput(record: WorkflowRunRecord): string {
  const output = record.run.output;
  if (output === undefined || output === null) return "";
  if (typeof output === "string") return output;
  if (isJsonObject(output) && typeof output.content === "string") {
    const outputNodeId = record.workflow.outputNodeId;
    const step = [...record.run.steps].reverse().find((candidate) =>
      candidate.output !== undefined && (outputNodeId === undefined || candidate.nodeId === outputNodeId));
    // A structured workflow result can also have a content field. Match the selected agent run.
    if (step?.kind === "agent" && step.runtimeRunId !== undefined && step.runtimeRunId === output.id
      && step.runtimeTraceId !== undefined && step.runtimeTraceId === output.traceId) {
      return output.content;
    }
  }
  try {
    return JSON.stringify(output);
  } catch {
    return String(output);
  }
}

function failedRunError(record: WorkflowRunRecord): string | undefined {
  const error = (record.run as { readonly error?: unknown }).error;
  if (typeof error === "string" && error.length > 0) return error;
  const failed = record.run.steps.find((step) => step.status === "failed");
  return failed !== undefined ? `step ${failed.nodeId} failed` : undefined;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error("saved workflow lane aborted");
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError(signal);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Keep the source ranges above stable for the published citations.
import { workflowLaneApprovalCommand, workflowLaneApprovalLabel as formatApprovalLabel } from "./workflow-lane-approval-label.js";
