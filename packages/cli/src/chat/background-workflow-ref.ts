import { ownCopy } from "../own-fields.js";
import { normalizeChildReasonCode, type ChildStatusState } from "./child-status.js";
import { parseBackgroundExecutionReceipt, type BackgroundExecutionReceipt } from "./background-execution-receipt.js";

export const CHAT_BACKGROUND_WORKFLOW_RUN_PROTOCOL = "omega-chat-background-workflow-run/v1";

export type ChatWorkflowLaneStepState = "pending" | "running" | "retrying" | "waiting" | "waiting_for_input" | "timed_out" | "failed_early" | "done" | "failed" | "skipped";

export interface ChatWorkflowLaneStep {
  readonly nodeId: string;
  readonly kind?: string;
  readonly label?: string;
  readonly state: ChatWorkflowLaneStepState;
  readonly reasonCode?: string;
  readonly attempts?: number;
}

export interface ChatWorkflowLaneProgress {
  readonly steps: readonly ChatWorkflowLaneStep[];
  readonly supersteps: number;
  readonly updatedAt: string;
}

export interface ChatBackgroundWorkflowRunRef {
  readonly protocol: typeof CHAT_BACKGROUND_WORKFLOW_RUN_PROTOCOL;
  readonly command: string;
  readonly workflowId: string;
  readonly workflowPath: string;
  readonly scope: "workspace" | "user";
  readonly storePath: string;
  readonly runId?: string;
  readonly phase: "running" | "waiting" | "succeeded" | "failed";
  readonly approvals?: readonly { readonly approvalId: string; readonly nodeId: string; readonly reason?: string }[];
  readonly resumeKeys?: readonly string[];
  readonly progress?: ChatWorkflowLaneProgress;
  readonly executionReceipt?: BackgroundExecutionReceipt;
}

const MAX_STRING = 200;
const MAX_STEPS = 200;
const MAX_LIST = 50;
const STEP_STATES: readonly ChatWorkflowLaneStepState[] = ["pending", "running", "retrying", "waiting", "waiting_for_input", "timed_out", "failed_early", "done", "failed", "skipped"];
const PHASES: readonly ChatBackgroundWorkflowRunRef["phase"][] = ["running", "waiting", "succeeded", "failed"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value.slice(0, MAX_STRING) : undefined;
}

/** Paths can exceed the generic string cap; keep them whole up to a larger bound. */
function pathStr(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 4_096 ? value : undefined;
}

// Each parser reads a persisted record's own fields only, on a null-prototype copy (ownCopy): an inherited field (a
// polluted Object.prototype) would otherwise name the run store, the run id or the approvals a restored lane acts on.
function parseStep(input: unknown): ChatWorkflowLaneStep | undefined {
  if (!isRecord(input)) return undefined;
  const value = ownCopy(input);
  const nodeId = str(value.nodeId);
  const state = STEP_STATES.find((candidate) => candidate === value.state);
  if (nodeId === undefined || state === undefined) return undefined;
  const kind = str(value.kind);
  const label = str(value.label);
  const attempts =
    typeof value.attempts === "number" && Number.isInteger(value.attempts) && value.attempts >= 0 ? value.attempts : undefined;
  const reasonCode = normalizeChildReasonCode(value.reasonCode);
  return {
    nodeId,
    ...(kind === undefined ? {} : { kind }),
    ...(label === undefined ? {} : { label }),
    state,
    ...(reasonCode === undefined ? {} : { reasonCode }),
    ...(attempts === undefined ? {} : { attempts }),
  };
}

function parseProgress(input: unknown): ChatWorkflowLaneProgress | undefined {
  if (!isRecord(input)) return undefined;
  const value = ownCopy(input);
  if (!Array.isArray(value.steps)) return undefined;
  const steps = value.steps
    .slice(0, MAX_STEPS)
    .map(parseStep)
    .filter((step): step is ChatWorkflowLaneStep => step !== undefined);
  const supersteps =
    typeof value.supersteps === "number" && Number.isInteger(value.supersteps) && value.supersteps >= 0 ? value.supersteps : 0;
  const updatedAt = str(value.updatedAt) ?? new Date(0).toISOString();
  return { steps, supersteps, updatedAt };
}

/** Whitelists a persisted workflow-run ref: at most 200 steps, strings at most 200 chars. */
export function parseBackgroundWorkflowRunRef(input: unknown): ChatBackgroundWorkflowRunRef | undefined {
  if (!isRecord(input)) return undefined;
  const value = ownCopy(input);
  if (value.protocol !== CHAT_BACKGROUND_WORKFLOW_RUN_PROTOCOL) return undefined;
  const command = str(value.command);
  const workflowId = str(value.workflowId);
  const workflowPath = pathStr(value.workflowPath);
  const storePath = pathStr(value.storePath);
  const scope = value.scope === "workspace" || value.scope === "user" ? value.scope : undefined;
  const phase = PHASES.find((candidate) => candidate === value.phase);
  if (
    command === undefined ||
    workflowId === undefined ||
    workflowPath === undefined ||
    storePath === undefined ||
    scope === undefined ||
    phase === undefined
  ) {
    return undefined;
  }
  const runId = str(value.runId);
  const approvals = Array.isArray(value.approvals)
    ? value.approvals
        .slice(0, MAX_LIST)
        .flatMap((entry) => {
          if (!isRecord(entry)) return [];
          const approval = ownCopy(entry);
          const approvalId = str(approval.approvalId);
          const nodeId = str(approval.nodeId);
          if (approvalId === undefined || nodeId === undefined) return [];
          const reason = str(approval.reason);
          return [{ approvalId, nodeId, ...(reason === undefined ? {} : { reason }) }];
        })
    : undefined;
  const resumeKeys = Array.isArray(value.resumeKeys)
    ? value.resumeKeys.slice(0, MAX_LIST).flatMap((entry) => {
        const key = str(entry);
        return key === undefined ? [] : [key];
      })
    : undefined;
  const progress = parseProgress(value.progress);
  const executionReceipt = parseBackgroundExecutionReceipt(value.executionReceipt);
  return {
    protocol: CHAT_BACKGROUND_WORKFLOW_RUN_PROTOCOL,
    command,
    workflowId,
    workflowPath,
    scope,
    storePath,
    ...(runId === undefined ? {} : { runId }),
    phase,
    ...(approvals === undefined ? {} : { approvals }),
    ...(resumeKeys === undefined ? {} : { resumeKeys }),
    ...(progress === undefined ? {} : { progress }),
    ...(executionReceipt === undefined ? {} : { executionReceipt }),
  };
}
