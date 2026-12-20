import type { AgentWorkflow, AgentWorkflowStreamEvent } from "@omega/core";
import { workflowLaneApprovalLabel } from "./workflow-lane-approval-label.js";
import { normalizeChildReasonCode } from "./child-status.js";
import type {
  ChatBackgroundWorkflowRunRef,
  ChatWorkflowLaneProgress,
  ChatWorkflowLaneStep,
  ChatWorkflowLaneStepState,
} from "./background-workflow-ref.js";

/** Same caps as `parseBackgroundWorkflowRunRef`: at most 200 step rows, strings at most 200 chars. */
const MAX_LANE_STEPS = 200;
const MAX_LANE_TEXT = 200;

/** One `pending` row per workflow node, in declaration order. */
export function initialWorkflowLaneProgress(
  workflow: Pick<AgentWorkflow, "nodes">,
  now: () => string = () => new Date().toISOString()
): ChatWorkflowLaneProgress {
  const seen = new Set<string>();
  const steps: ChatWorkflowLaneStep[] = [];
  for (const node of workflow.nodes) {
    const nodeId = clipText(node.id);
    if (nodeId.length === 0 || seen.has(nodeId) || steps.length >= MAX_LANE_STEPS) {
      continue;
    }
    seen.add(nodeId);
    const label = typeof node.label === "string" ? clipText(node.label) : "";
    steps.push({
      nodeId,
      kind: clipText(node.kind),
      ...(label.length > 0 ? { label } : {}),
      state: "pending",
    });
  }
  return { steps, supersteps: 0, updatedAt: now() };
}

/**
 * Folds one workflow stream event into the per-step view. Events forwarded from a child workflow
 * (non-empty `path`) and events that carry no step change return the same object.
 */
export function reduceWorkflowLaneProgress(
  progress: ChatWorkflowLaneProgress,
  event: AgentWorkflowStreamEvent
): ChatWorkflowLaneProgress {
  if (event.path !== undefined && event.path.length > 0) {
    return progress;
  }
  if (event.kind === "workflow.superstep.started") {
    const supersteps = typeof event.superstep === "number" && Number.isFinite(event.superstep)
      ? Math.max(progress.supersteps, Math.trunc(event.superstep))
      : progress.supersteps + 1;
    return { ...progress, supersteps, updatedAt: event.timestamp };
  }
  const state = stepStateForEvent(event);
  if (state === undefined || typeof event.nodeId !== "string" || event.nodeId.length === 0) {
    return progress;
  }
  const nodeId = clipText(event.nodeId);
  const attempts = eventAttempts(event);
  const index = progress.steps.findIndex((step) => step.nodeId === nodeId);
  if (index < 0) {
    if (progress.steps.length >= MAX_LANE_STEPS) {
      return progress;
    }
    const kind = event.nodeKind ?? event.step?.kind;
    const added: ChatWorkflowLaneStep = {
      nodeId,
      ...(kind !== undefined ? { kind: clipText(kind) } : {}),
      state,
      ...reasonCodeForEvent(event),
      ...(attempts !== undefined ? { attempts } : {}),
    };
    return { ...progress, steps: [...progress.steps, added], updatedAt: event.timestamp };
  }
  const steps = progress.steps.slice();
  const current = steps[index] as ChatWorkflowLaneStep;
  steps[index] = {
    ...current,
    state,
    ...reasonCodeForEvent(event),
    ...(attempts !== undefined ? { attempts } : {}),
  };
  return { ...progress, steps, updatedAt: event.timestamp };
}

/** A multi-line view: one header with done/total and phase, then one row per step. */
export function formatWorkflowLaneProgress(
  ref: ChatBackgroundWorkflowRunRef,
  options: { readonly indent?: string; readonly displayApprovalText?: (value: string) => string } = {}
): string {
  const indent = options.indent ?? "";
  const steps = ref.progress?.steps ?? [];
  const header = steps.length > 0
    ? `workflow ${ref.command} (${ref.workflowId}): ${settledCount(steps)}/${steps.length} steps · ${ref.phase}`
    : `workflow ${ref.command} (${ref.workflowId}): ${ref.phase}`;
  const lines = [header];
  if (ref.runId !== undefined) {
    lines.push(`  run: ${ref.runId}`);
  }
  for (const step of steps) {
    const reason = step.reasonCode === undefined ? "" : ` [${step.reasonCode}]`;
    const displayState = step.state === "waiting" ? "waiting_for_input" : step.state;
    lines.push(`  ${STATE_MARKERS[step.state]} ${stepName(step)}${step.kind !== undefined ? ` [${step.kind}]` : ""} ${displayState}${reason}${attemptsSuffix(step)}`);
  }
  for (const approval of ref.approvals ?? []) {
    lines.push(`  approval ${workflowLaneApprovalLabel(approval, options.displayApprovalText)}${approval.reason !== undefined && approval.reason.length > 0 ? `: ${oneLine(approval.reason)}` : ""}`);
  }
  if (ref.resumeKeys !== undefined && ref.resumeKeys.length > 0) {
    lines.push(`  resume keys: ${ref.resumeKeys.join(", ")}`);
  }
  return lines.map((line) => `${indent}${line}`).join("\n");
}

/** A one-line notice for a step change (or, without a step, the run's phase). */
export function formatWorkflowLaneStepNotice(input: {
  readonly taskId: string;
  readonly ref: ChatBackgroundWorkflowRunRef;
  readonly step?: ChatWorkflowLaneStep;
  readonly denials?: { readonly count: number; readonly labels: ReadonlySet<string> };
}): string {
  const steps = input.ref.progress?.steps ?? [];
  const count = steps.length > 0 ? ` (${settledCount(steps)}/${steps.length} steps)` : "";
  if (input.step === undefined) {
    return `${input.taskId} ${input.ref.command}: workflow ${input.ref.phase}${count}`;
  }
  const displayState = input.step.state === "waiting" ? "waiting_for_input" : input.step.state;
  const notice = `${input.taskId} ${input.ref.command}: step ${stepName(input.step)} ${displayState}${attemptsSuffix(input.step)}${count}`;
  if (input.denials === undefined) return notice;
  const { count: deniedCount, labels } = input.denials;
  const shown = [...labels].slice(0, 4);
  if (labels.size > shown.length) shown.push(`+${labels.size - shown.length} more`);
  return `${notice} · ${deniedCount} ${deniedCount === 1 ? "tool" : "tools"} denied: ${shown.join(", ")} · /task ${input.taskId} for details`;
}

const STATE_MARKERS: Readonly<Record<ChatWorkflowLaneStepState, string>> = {
  pending: "·",
  running: ">",
  retrying: "~",
  waiting: "?",
  waiting_for_input: "?",
  timed_out: "⌛",
  failed_early: "x",
  done: "+",
  failed: "x",
  skipped: "-",
};

function stepStateForEvent(event: AgentWorkflowStreamEvent): ChatWorkflowLaneStepState | undefined {
  switch (event.kind) {
    case "workflow.step.started":
      return "running";
    case "workflow.step.retrying":
      return "retrying";
    case "workflow.step.waiting":
      return "waiting_for_input";
    case "workflow.step.failed": {
      const reason = normalizeChildReasonCode(event.metadata?.reasonCode);
      if (reason === "timeout" || reason === "timed_out" || reason === "deadline_exceeded") return "timed_out";
      if (reason === "before_start" || reason === "failed_early") return "failed_early";
      return "failed";
    }
    case "workflow.step.finished": {
      const status = event.step?.status;
      if (status === "skipped") return "skipped";
      if (status === "failed") return "failed";
      if (status === "waiting") return "waiting_for_input";
      return "done";
    }
    default:
      return undefined;
  }
}

function reasonCodeForEvent(event: AgentWorkflowStreamEvent): { readonly reasonCode?: string } {
  const code = normalizeChildReasonCode(event.metadata?.reasonCode);
  return code === undefined ? {} : { reasonCode: code };
}

function eventAttempts(event: AgentWorkflowStreamEvent): number | undefined {
  const value = event.step?.attempts ?? event.attempt;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;
}

/** Done and skipped steps both count as settled in the done/total figure. */
export function workflowLaneSettledSteps(steps: readonly ChatWorkflowLaneStep[]): number {
  return settledCount(steps);
}

function settledCount(steps: readonly ChatWorkflowLaneStep[]): number {
  return steps.filter((step) => step.state === "done" || step.state === "skipped").length;
}

function stepName(step: ChatWorkflowLaneStep): string {
  return oneLine(step.label !== undefined && step.label.length > 0 ? step.label : step.nodeId);
}

function attemptsSuffix(step: ChatWorkflowLaneStep): string {
  return step.attempts !== undefined && step.attempts > 0
    ? ` (${step.attempts} ${step.attempts === 1 ? "attempt" : "attempts"})`
    : "";
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function clipText(value: string): string {
  const text = oneLine(value);
  return text.length > MAX_LANE_TEXT ? text.slice(0, MAX_LANE_TEXT) : text;
}
