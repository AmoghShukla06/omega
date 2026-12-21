// One status vocabulary everywhere (UX spec §8.2): every status is an icon, a word and a colour token. Node
// statuses and run statuses share the words; internal names never reach a label.

import type { StudioInterrupt, StudioInterruptResolution, StudioRunStatus, StudioRunView } from "@omega/studio-protocol/client";

export type NodeStatus = "not-run" | "running" | "done" | "failed" | "waiting" | "paused" | "interrupted" | "cancelled";
export const NODE_STATUSES: readonly NodeStatus[] = ["not-run", "running", "done", "failed", "waiting", "paused", "interrupted", "cancelled"];

export type StatusIcon = "none" | "dot" | "check" | "cross" | "hand" | "pause" | "broken" | "stop" | "wait";
export type StatusTone = "muted" | "info" | "success" | "error" | "warning";

export interface StatusLook {
  readonly word: string;
  readonly icon: StatusIcon;
  readonly tone: StatusTone;
}

export const NODE_STATUS_LOOK: Readonly<Record<NodeStatus, StatusLook>> = {
  "not-run": { word: "Not run", icon: "none", tone: "muted" },
  running: { word: "Running", icon: "dot", tone: "info" },
  done: { word: "Done", icon: "check", tone: "success" },
  failed: { word: "Failed", icon: "cross", tone: "error" },
  waiting: { word: "Waiting for you", icon: "hand", tone: "warning" },
  paused: { word: "Paused", icon: "pause", tone: "warning" },
  interrupted: { word: "Interrupted", icon: "broken", tone: "warning" },
  cancelled: { word: "Stopped", icon: "stop", tone: "muted" }
};

/** A run's status as the run bar shows it: `starting` before the server has answered. */
export type RunPhase = StudioRunStatus | "starting";

const RUN_STATUS_NODE: Readonly<Record<RunPhase, NodeStatus>> = {
  starting: "running",
  running: "running",
  succeeded: "done",
  failed: "failed",
  refused: "cancelled", // a refusal is a stop, not an error: neutral, not red
  waiting: "waiting",
  paused: "paused",
  interrupted: "interrupted",
  cancelled: "cancelled",
  queued: "not-run"
};

/** A run that waits to start (a delay, a busy thread, or no free slot): no node has run yet. */
const QUEUED_LOOK: StatusLook = { word: "Queued", icon: "wait", tone: "muted" };

/**
 * A run that ended refused: a stop, not an error, so neutral like a cancel, but in its own word. A view that
 * reads the run's steps says Rejected for a person's rejection (runLook); one that has the status alone says Refused.
 */
const REFUSED_LOOK: StatusLook = { word: "Refused", icon: "stop", tone: "muted" };

/** A run that failed because a required approval was rejected: its own word, not a generic failure. */
export const REJECTED_LOOK: StatusLook = { word: "Rejected", icon: "cross", tone: "error" };

/** The approval whose rejection failed the run (its failed step's `approval_rejected` metadata), or undefined. */
export function rejectedGate(view: Pick<StudioRunView, "steps"> | undefined): { readonly nodeId: string; readonly approvalId: string } | undefined {
  const step = view?.steps.filter((item) => item.status === "failed" && approvalRejection(item.metadata) !== undefined).at(-1);
  const approvalId = approvalRejection(step?.metadata);
  return step === undefined || approvalId === undefined ? undefined : { nodeId: step.nodeId, approvalId };
}

/**
 * The decision that rejected `gate`: the reject resolution of the approval interrupt for exactly its approval id (an
 * approval interrupt's key) on its node; none when that decision is missing, never another approval's.
 */
export function gateRejection(
  gate: { readonly nodeId: string; readonly approvalId: string }, decisions: readonly StudioInterrupt[]
): StudioInterruptResolution | undefined {
  return decisions.filter((item) => item.kind === "approval" && item.key === gate.approvalId && item.nodeId === gate.nodeId
    && item.resolution?.decision === "reject").at(-1)?.resolution ?? undefined;
}

/** Whether a failed step's metadata says a person's reject of its approval stopped it (`approval_rejected`). */
export function isApprovalRejection(metadata: unknown): boolean {
  return approvalRejection(metadata) !== undefined;
}

function approvalRejection(metadata: unknown): string | undefined {
  if (typeof metadata !== "object" || metadata === null) return undefined;
  const failure = Object.hasOwn(metadata, "failure") ? (metadata as { failure?: unknown }).failure : undefined;
  const approvalId = Object.hasOwn(metadata, "approvalId") ? (metadata as { approvalId?: unknown }).approvalId : undefined;
  return failure === "approval_rejected" && typeof approvalId === "string" ? approvalId : undefined;
}

/** A node's look in a run: Rejected for the approval step a person rejected, else the status's own. */
export function nodeLook(status: NodeStatus, nodeId: string, rejected: ReadonlySet<string> | undefined): StatusLook {
  return status === "failed" && rejected?.has(nodeId) === true ? REJECTED_LOOK : NODE_STATUS_LOOK[status];
}

export function runStatusLook(status: RunPhase): StatusLook {
  return status === "queued" ? QUEUED_LOOK : status === "refused" ? REFUSED_LOOK : NODE_STATUS_LOOK[RUN_STATUS_NODE[status]];
}

/**
 * Whether a person's rejection ended the run: it failed, or it ended refused, at a step whose approval was rejected.
 * Either way it reads Rejected, with who rejected it and why, not Cancelled or a bare Failed.
 */
export function isRejectedRun(status: RunPhase | undefined, view: Pick<StudioRunView, "steps"> | undefined): boolean {
  return (status === "failed" || status === "refused") && rejectedGate(view) !== undefined;
}

/** A run's one status, as the run bar and the phone's Now at strip both say it: Rejected for a run a rejected approval ended. */
export function runLook(status: RunPhase, view: Pick<StudioRunView, "steps"> | undefined): StatusLook {
  return isRejectedRun(status, view) ? REJECTED_LOOK : runStatusLook(status);
}

/** Whether the run is executing or waits to start (Cancel is its action). */
export function isRunExecuting(status: RunPhase): boolean {
  return status === "running" || status === "starting" || status === "queued";
}

/** Whether ⌘. ends it: Cancel while it executes, Stop while it is paused (the pause bar's Stop). */
export function isRunStoppable(status: RunPhase): boolean {
  return isRunExecuting(status) || status === "paused";
}

/** Whether Continue finishes it from its last checkpoint. */
export function isRunContinuable(status: RunPhase): boolean {
  return status === "interrupted" || status === "paused";
}

/**
 * A bridged agent's turn cut off while it waited on its own question (its last checkpoint waits). omega dev refuses its
 * Continue, which would send the turn's first message as the answer: answering the question is what carries it on.
 */
export function awaitsBridgeAnswer(view: StudioRunView | undefined): boolean {
  if (view === undefined || view.status !== "interrupted") return false;
  const last = view.checkpoints.at(-1);
  if (last === undefined || last.phase !== "waiting") return false;
  const bridge = Object.hasOwn(last.state, "bridge") ? last.state.bridge : undefined;
  return bridge !== null && typeof bridge === "object" && !Array.isArray(bridge);
}
