/**
 * society-tree.ts — omega-society-tree/v0
 *
 * RECURSIVE HOLONIC SOCIETY: a society can contain sub-societies (and those
 * sub-sub-societies), expand/contract dynamically, with manager/delegation
 * hierarchy + lateral peer messaging — like a human org (Koestler/PROSA).
 *
 * DEFAULT-OFF: nothing in the hot runtime imports this module. A `runSociety`
 * call is byte-identical when `runSocietyTree` is never called.
 *
 * COMPOSES (does NOT re-implement):
 *   - society-runtime.ts: runSociety, createMockDecompositionProvider,
 *     createRecordedWorkerProvider
 *   - society-default-bidder.ts: the default role bidder
 *   - agent-communication.ts: AgentSociety, AgentSocietyMember, AgentReference,
 *     AgentTask, CommunicationPolicy, createAgentTask, createAgentNegotiationMove,
 *     createAgentMessage, createAgentInteractionEvent, createAgentSociety
 *   - agent-orchestration.ts: createAgentOrchestrationPlan, createAgentOrchestrationReceipt
 *   - agent-society-session.ts: createAgentSocietySessionReceiptsFromTrace
 *
 * HOLONIC INVARIANT:
 *   asMember(node): AgentSocietyMember  — ONE projection so a sub-society plugs
 *   into the parent's existing AgentSocietyMember slot (role←charter,
 *   authority←charter.authorityScope, weight←member count).
 *
 *   parent.members ≡ leafMembers ∪ subSocieties.map(asMember)
 *
 *   The tree lives in SocietyNode.subSocieties; AgentSociety stays flat;
 *   asMember is the only bridge.
 *
 * THREE MESSAGE PLANES (kept distinct — collapsing them is an anti-pattern):
 *   delegate-down  — parent→child as AgentTask carrying a sub-Charter,
 *                    depthRemaining decremented
 *   escalate-up    — child→parent as AgentNegotiationMove kind:'escalate'
 *   lateral peer   — same-level via AgentMessage broadcast
 *
 * @module society-tree
 */

import { createSocietyDeadlineError } from "./society-deadline-error.js";
import { assertManagedSocietyMemberRoute, currentManagedMemberTaskPin, ManagedSocietyMemberModelDenied } from "./managed-member-model-scope.js";
import { createId } from "./id.js";
import { steerRun, type RunSteerOutcome } from "./run-steer.js";
import { ownField } from "./own-fields.js";
import {
  runSociety,
  createMockDecompositionProvider,
  createRecordedWorkerProvider,
  getAbortedSocietyRunResult,
  OMEGA_SOCIETY_RUNTIME_PROTOCOL,
  societyMemberSteerRunId,
} from "./society-runtime.js";
import type { SocietyRunResult, SocietyRuntimeOptions, SocietyMemberEvent } from "./society-runtime.js";

import { createCapabilityScorerProvider } from "./society-default-bidder.js";
import type { SocietyCandidate, SocietyRole } from "./society-emergence.js";
import { admittedSpecialistRoles, planGrownSpecialist, seatedMemberIds } from "./society-tree-grown-specialist.js";

import { createSocietyMeshBus, meshBusLogToJson } from "./society-mesh-bus.js";
import type { SocietySeatedMeshBus, MeshRestriction } from "./society-mesh-bus.js";
import { emptySocietyTreeNodeUsage, helperTokenBudget, isSocietyTokenBudgetStop, societyTreeNodeBudget, type SocietyTreeNodeUsage } from "./society-tree-budget.js";
import {
  coverFailedChildren, failedChildrenCharterNote, failedDelegatedChildren, partialTerminationReason, resolveSocietyTreeChildPolicy,
  uncoveredChildren, verifiedCoverIds, type SocietyTreeChildPolicy, type SocietyTreeFailedChild, type SocietyTreeFailedChildInput,
} from "./society-tree-child-policy.js";
export type { SocietyTreeChildPolicy, SocietyTreeFailedChild, SocietyTreeFailedChildInput, SocietyTreeNodeUsage };

import {
  createAgentSociety,
  createAgentTask,
  createAgentNegotiationMove,
  createAgentMessage,
} from "./agent-communication.js";
import type {
  AgentSociety,
  AgentSocietyMember,
  AgentReference,
  AgentTask,
  AgentNegotiationMove,
  AgentInteractionEventKind,
} from "./agent-communication.js";

import {
  createAgentOrchestrationPlan,
  createAgentOrchestrationReceipt,
  createAgentOrchestrationTrace,
} from "./agent-orchestration.js";

import {
  createAgentSocietySessionReceiptsFromTrace,
} from "./agent-society-session.js";

import { deriveGrowthSignals } from "./society-growth-signals.js";
import { admitGrownSpecialist, type SocietyTreeSpecialistAdmissionOptions } from "./society-tree-specialist-admission.js";
import { tokenBudgetedModelProvider } from "./society-token-budget.js";
import {
  DEFAULT_SOCIETY_MAX_SUBTASK_RUNS,
  defaultSocietyMaxWallClockMs,
  societyWallClockDefaultDiagnostic,
  type SocietyTerminationDiagnostic,
} from "./society-termination-defaults.js";
import type { SpecialistAdmissionResult } from "./specialist-admission.js";

import type { JsonObject } from "./types.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

/** Protocol id stamped on every `SocietyTreeResult`. */
export const OMEGA_SOCIETY_TREE_PROTOCOL = "omega-society-tree/v0" as const;

/** Protocol tag stamped on every durable society-tree stream event. */
export const OMEGA_SOCIETY_TREE_EVENT_PROTOCOL = "omega-society-tree-event/v0" as const;

// ---------------------------------------------------------------------------
// Extended event kinds (augment the base set)
// ---------------------------------------------------------------------------

/** Actions represented by a control event in the canonical society stream. */
export type SocietyControlAction =
  | "paused"
  | "resumed"
  | "held"
  | "released"
  | "steered"
  | "stopping"
  | "stopped"
  | "abandoned";

/** Metadata carried by an `agent.control` event. */
export interface SocietyControlEventMetadata {
  readonly action: SocietyControlAction;
  readonly actor: string;
  readonly taskId?: string;
  readonly scope: string;
  readonly reason: string;
}

/** Event kinds introduced by the recursive-tree layer. */
export type SocietyTreeEventKind =
  | AgentInteractionEventKind
  | "agent.society.expanded"
  | "agent.society.contracted"
  | "agent.task.progress"
  | "agent.control"
  | "agent.mesh.message";

/** Actions the in-process control seam emits. */
export type SocietyTreeControlAction = SocietyControlAction;

/**
 * Host-side controls for member boundaries and swarm admission. A member verb names one of the member's task ids (the
 * id its task events carry) and acts on that member: the same assignee in the same node, for its current and later
 * tasks. It returns false, and does nothing, for an id that is not a task of this live tree.
 */
export interface SocietyTreeControl {
  /** Pause one member at its next task boundary. */
  readonly pause: (taskId: string, reason?: string) => boolean;
  /** Resume a paused member. A held swarm still keeps it at the boundary. */
  readonly resume: (taskId: string, reason?: string) => boolean;
  /** Hold new member admissions while already-running members finish. */
  readonly hold: (reason?: string) => void;
  /** Release a held swarm so waiting member boundaries may proceed. */
  readonly release: (reason?: string) => void;
  /** Abort one member's running task and its later tasks without aborting its siblings. */
  readonly stop: (taskId: string, reason?: string) => boolean;
  /** Abort the whole tree using the existing run-level signal. */
  readonly stopAll: (reason?: string) => void;
  /** Queue a note for one member's next provider input through its steer lane. */
  readonly steer: (taskId: string, note: string) => Promise<RunSteerOutcome>;
  /** Return the admission reason while the swarm is held, if any. */
  readonly getWorkBlockReason: () => string | undefined;
}

type SocietyTreeControlWaiter = { readonly resolve: () => void; readonly reject: (error: unknown) => void };

interface SocietyTreeControlState {
  readonly actor: string;
  /** Paused member lanes (`laneOf`). */
  readonly paused: Set<string>;
  /** Stopped member lanes (`laneOf`) and why. */
  readonly stopReasons: Map<string, string>;
  readonly aborters: Map<string, (reason?: unknown) => void>;
  readonly waiters: Map<string, Set<SocietyTreeControlWaiter>>;
  readonly abandoned: Set<string>;
  readonly tasks: Map<string, SocietyMemberTaskLifecycleInput>;
  held: boolean;
  holdReason: string | undefined;
  active: boolean;
  defaultNodeId?: string;
  emit?: ((action: SocietyTreeControlAction, scope: "member" | "swarm", taskId?: string, reason?: string) => void) | undefined;
  abortAll?: ((reason?: string) => void) | undefined;
}

const societyTreeControlStates = new WeakMap<object, SocietyTreeControlState>();

function controlStateFor(control: SocietyTreeControl): SocietyTreeControlState {
  const existing = societyTreeControlStates.get(control);
  if (existing !== undefined) return existing;
  const state: SocietyTreeControlState = {
    actor: "user",
    paused: new Set(),
    stopReasons: new Map(),
    aborters: new Map(),
    waiters: new Map(),
    abandoned: new Set(),
    tasks: new Map(),
    held: false,
    holdReason: undefined,
    active: false,
  };
  societyTreeControlStates.set(control, state);
  return state;
}

function controlAbortError(reason: unknown = "Society member stopped."): Error {
  const error = new Error(reason instanceof Error ? reason.message : String(reason));
  error.name = "AbortError";
  return error;
}

/** A member's lane: its assignee in its node. Task ids are per subtask, so a member verb acts on the lane. */
function laneOf(task: SocietyMemberTaskLifecycleInput): string {
  return `${task.nodeId}\u0000${task.assignee}`;
}

/** Whether work waiting under `key` (a task id, or the swarm key) must stay parked. */
function parked(state: SocietyTreeControlState, key: string): boolean {
  const task = state.tasks.get(key);
  const lane = task === undefined ? undefined : laneOf(task);
  // A stopped member leaves its boundary even while held or paused, so its registration aborts it before the worker.
  if (lane !== undefined && state.stopReasons.has(lane)) return false;
  return state.held || (lane !== undefined && state.paused.has(lane));
}

function resolveControlWaiters(state: SocietyTreeControlState, key: string): void {
  if (parked(state, key)) return;
  const waiters = state.waiters.get(key);
  if (waiters === undefined) return;
  state.waiters.delete(key);
  for (const waiter of waiters) waiter.resolve();
}

function resolveLaneWaiters(state: SocietyTreeControlState, lane: string): void {
  for (const key of [...state.waiters.keys()]) {
    const task = state.tasks.get(key);
    if (task !== undefined && laneOf(task) === lane) resolveControlWaiters(state, key);
  }
}

function createSocietyTreeControlState(state: SocietyTreeControlState): SocietyTreeControl {
  const emit = (action: SocietyTreeControlAction, scope: "member" | "swarm", taskId?: string, reason?: string): void => {
    state.emit?.(action, scope, taskId, reason);
  };
  // Only a task of this live tree names a member: any other id (another run's, a finished tree's) is refused.
  const laneFor = (taskId: string): string | undefined => {
    const task = state.active ? state.tasks.get(taskId) : undefined;
    return task === undefined ? undefined : laneOf(task);
  };
  const pause = (taskId: string, reason?: string): boolean => {
    const lane = laneFor(taskId);
    if (lane === undefined) return false;
    state.paused.add(lane);
    emit("paused", "member", taskId, reason);
    return true;
  };
  const resume = (taskId: string, reason?: string): boolean => {
    const lane = laneFor(taskId);
    if (lane === undefined) return false;
    state.paused.delete(lane);
    resolveLaneWaiters(state, lane);
    emit("resumed", "member", taskId, reason);
    return true;
  };
  const hold = (reason = "held by user"): void => {
    state.held = true;
    state.holdReason = reason;
    emit("held", "swarm", undefined, reason);
  };
  const release = (reason?: string): void => {
    state.held = false;
    state.holdReason = undefined;
    for (const taskId of state.waiters.keys()) resolveControlWaiters(state, taskId);
    emit("released", "swarm", undefined, reason);
  };
  const stop = (taskId: string, reason = "stopped by user"): boolean => {
    const lane = laneFor(taskId);
    if (lane === undefined) return false;
    state.stopReasons.set(lane, reason);
    state.paused.delete(lane);
    emit("stopping", "member", taskId, reason);
    resolveLaneWaiters(state, lane);
    for (const [id, abort] of [...state.aborters]) {
      const task = state.tasks.get(id);
      if (task !== undefined && laneOf(task) === lane) abort(controlAbortError(reason));
    }
    return true;
  };
  const stopAll = (reason = "stopped by user"): void => {
    emit("stopping", "swarm", undefined, reason);
    state.abortAll?.(reason);
  };
  const steer = async (taskId: string, note: string): Promise<RunSteerOutcome> => {
    // Only a member of this tree: its lane is registered under this run's own key, never a bare task id.
    const task = state.active ? state.tasks.get(taskId) : undefined;
    if (task === undefined) return { status: "not_running", runId: taskId };
    const outcome = await steerRun(societyMemberSteerRunId(task.runId, taskId), { message: note, from: state.actor });
    // The member's own trace keeps the redacted receipt; the stream never carries the note text.
    if (outcome.status === "delivered") emit("steered", "member", taskId, "delivered");
    return outcome;
  };
  const getWorkBlockReason = (): string | undefined => {
    if (!state.held) return undefined;
    return `swarm held: ${state.holdReason ?? "held by user"}`;
  };
  return { pause, resume, hold, release, stop, stopAll, steer, getWorkBlockReason };
}

/** Create a control handle to pass as `RunSocietyTreeOptions.control`. */
export function createSocietyTreeControl(options: { readonly actor?: string } = {}): SocietyTreeControl {
  const state: SocietyTreeControlState = {
    actor: (Object.hasOwn(options, "actor") ? options.actor : undefined)?.trim() || "user",
    paused: new Set(),
    stopReasons: new Map(),
    aborters: new Map(),
    waiters: new Map(),
    abandoned: new Set(),
    tasks: new Map(),
    held: false,
    holdReason: undefined,
    active: false,
  };
  const control = createSocietyTreeControlState(state);
  societyTreeControlStates.set(control, state);
  return control;
}

/** The waiter key of tree-level work (node entry, verification, growth) parked by a swarm hold. */
const SWARM_RELEASE_KEY = "\u0000swarm";

async function awaitSocietyTreeControlBoundary(
  state: SocietyTreeControlState,
  input: SocietyMemberTaskLifecycleInput,
  signal: AbortSignal | undefined
): Promise<void> {
  state.tasks.set(input.taskId, input);
  if (!parked(state, input.taskId)) return;
  // An abort or deadline while parked returns: the runtime then settles the task as canceled and the tree reports
  // its deadline as it does for any member. Throwing here would turn a deadline into a member lifecycle failure.
  await offTurnWhilePaused(state, input, () => awaitControlRelease(state, input.taskId, signal)).catch(() => undefined);
}

/**
 * A hold parks tree-level work until `release()`; it never fails it. A rejected wait (abort, deadline, finished tree)
 * returns, and the caller's own deadline and abort checks decide what happens next.
 */
async function awaitSwarmRelease(options: RunSocietyTreeOptions): Promise<void> {
  if (options.control === undefined) return;
  const state = controlStateFor(options.control);
  if (!state.held) return;
  await awaitControlRelease(state, SWARM_RELEASE_KEY, options.signal ?? options.runtimeOptions?.signal).catch(() => undefined);
}

function awaitControlRelease(state: SocietyTreeControlState, key: string, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const waiters = state.waiters.get(key) ?? new Set<SocietyTreeControlWaiter>();
    const waiter: SocietyTreeControlWaiter = { resolve: () => { signal?.removeEventListener("abort", onAbort); resolve(); }, reject: (error) => { signal?.removeEventListener("abort", onAbort); reject(error); } };
    const onAbort = (): void => {
      waiters.delete(waiter);
      if (waiters.size === 0) state.waiters.delete(key);
      waiter.reject(controlAbortError(signal?.reason));
    };
    waiters.add(waiter);
    state.waiters.set(key, waiters);
    if (signal?.aborted === true) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function bindSocietyTreeControl(
  state: SocietyTreeControlState,
  options: RunSocietyTreeOptions,
  defaultNodeId: string,
  abortAll: (reason?: string) => void
): void {
  state.active = true;
  state.defaultNodeId = defaultNodeId;
  state.abortAll = abortAll;
  state.emit = (action, scope, taskId, reason) => {
    const task = taskId === undefined ? undefined : state.tasks.get(taskId);
    const metadata: JsonObject = {
      action,
      actor: state.actor,
      scope,
      ...(taskId !== undefined ? { taskId } : {}),
      // Board views key members by memberId; carry it once the member has reached its task boundary.
      ...(task?.assignee !== undefined ? { memberId: task.assignee } : {}),
      ...(task !== undefined ? { subtaskId: task.subtaskId } : {}),
      // The stream contract always carries a reason, so derived views never drop the event.
      reason: reason ?? "",
    };
    recordTreeEvent(options, {
      kind: "agent.control",
      nodeId: task?.nodeId ?? defaultNodeId,
      metadata,
    });
  };
  if (state.held) state.emit("held", "swarm", undefined, state.holdReason); // held before the tree started
}

function unbindSocietyTreeControl(state: SocietyTreeControlState): void {
  state.active = false;
  state.emit = undefined;
  state.abortAll = undefined;
  for (const waiters of state.waiters.values()) {
    for (const waiter of waiters) waiter.reject(controlAbortError("Society tree finished."));
  }
  state.waiters.clear();
}

/** One canonical, replayable tree progress event. `(runId, sequence)` is its stable identity. */
export type SocietyTreeStreamEvent = {
  /** Always `OMEGA_SOCIETY_TREE_EVENT_PROTOCOL`. */
  readonly protocol: typeof OMEGA_SOCIETY_TREE_EVENT_PROTOCOL;
  /** The tree run the event belongs to. */
  readonly runId: string;
  /** Monotonic, zero-based sequence within `runId`; ordering never depends on timestamps. */
  readonly sequence: number;
  /** ISO timestamp from the run's injected clock. Display metadata, not the ordering source. */
  readonly timestamp: string;
  /**
   * What happened: a base interaction event kind, or one the tree adds (`agent.society.expanded`,
   * `agent.society.contracted`, `agent.task.progress`, `agent.control`, `agent.mesh.message`).
   */
  readonly kind: SocietyTreeEventKind;
  /** The tree node the event is about. */
  readonly nodeId: string;
  /** Event details, such as the member and subtask for a task event. */
  readonly metadata?: JsonObject;
};

/**
 * A synchronous store that `runSocietyTree` appends every event to, after `traceSink` and before
 * `onEvent`. Use it to persist the event stream as it happens.
 */
export interface SocietyTreeEventJournal {
  /** Persist one event synchronously. Throwing aborts the run; async appenders are not supported. */
  append(event: SocietyTreeStreamEvent): void;
}

type SocietyTreeEventDraft = Pick<SocietyTreeStreamEvent, "kind" | "nodeId" | "metadata">;

interface SocietyTreeEventState {
  readonly runId: string;
  readonly events: SocietyTreeStreamEvent[];
  nextSequence: number;
  journalFailure?: { readonly error: unknown };
}

const eventStates = new WeakMap<RunSocietyTreeOptions, SocietyTreeEventState>();

function eventStateFor(options: RunSocietyTreeOptions, event?: SocietyTreeEventDraft): SocietyTreeEventState {
  const existing = eventStates.get(options);
  if (existing !== undefined) return existing;

  const runId = options.runId ?? event?.nodeId ?? "society-tree-standalone";
  const state: SocietyTreeEventState = { runId, events: [], nextSequence: 0 };
  eventStates.set(options, state);
  return state;
}

function throwIfJournalFailed(options: RunSocietyTreeOptions): void {
  const failure = eventStates.get(options)?.journalFailure;
  if (failure !== undefined) throw failure.error;
}

/** Progress deltas are trailing-edge throttled so a fast model stream cannot flood either board. */
export const SOCIETY_PROGRESS_COALESCE_WINDOW_MS = 120;

/** Coalesces a member's progress deltas into fewer events; `createSocietyProgressCoalescer` makes one. */
export interface SocietyProgressCoalescer {
  push(event: SocietyMemberEvent): void;
  /** Flush pending trailing deltas before a node settles. It never throws; the tree re-raises a journal failure. */
  flush(): void;
}

/**
 * Merge a member's deltas and emit them at most once per coalescing window.
 *
 * This is deliberately independent of wall-clock injection: the stream is live, so a timer is the only way to
 * release a long-running stream while it is still producing deltas. `flush` is required by the tree before a
 * member/node settles, so no text is lost even when a burst ends before the timer fires. A delta from a different
 * call of the same member flushes the pending one first, so each merged delta keeps one call's attribution.
 * Every event is delivered: a throwing observer is swallowed, as the runtime does for member events, and the tree
 * checks its journal after the flush, so a journal failure still rejects the run.
 */
export function createSocietyProgressCoalescer(emit: (event: SocietyMemberEvent) => void): SocietyProgressCoalescer {
  type Delta = Extract<SocietyMemberEvent, { kind: "member.delta" }>;
  type Pending = { event: Delta; timer: ReturnType<typeof setTimeout> };
  const pending = new Map<string, Pending>();

  const deliver = (event: SocietyMemberEvent): void => {
    try { emit(event); }
    catch { /* observational: the event is journaled before onEvent, and a journal failure is latched on the run */ }
  };
  const flushMember = (memberId: string): void => {
    const current = pending.get(memberId);
    if (current === undefined) return;
    clearTimeout(current.timer);
    pending.delete(memberId);
    deliver(current.event);
  };
  const push = (event: SocietyMemberEvent): void => {
    if (event.kind !== "member.delta") {
      // Completion/assignment must remain after the final progress event for this member.
      flushMember(event.memberId);
      deliver(event);
      return;
    }
    const current = pending.get(event.memberId);
    if (current !== undefined) {
      const previous = current.event;
      if (previous.subtaskId === event.subtaskId && previous.callKind === event.callKind
        && previous.turn === event.turn && previous.model === event.model) {
        // Deltas are text chunks: merge them, so the window bounds the event rate without losing narration.
        current.event = { ...event, text: previous.text + event.text };
        return;
      }
      flushMember(event.memberId);
    }
    let entry: Pending;
    entry = {
      event,
      timer: setTimeout(() => {
        if (pending.get(event.memberId) !== entry) return;
        pending.delete(event.memberId);
        deliver(entry.event);
      }, SOCIETY_PROGRESS_COALESCE_WINDOW_MS),
    };
    pending.set(event.memberId, entry);
  };
  const flush = (): void => {
    for (const memberId of [...pending.keys()]) flushMember(memberId);
  };
  return { push, flush };
}

/** Emit one canonical object to trace, journal, then the live hook, retaining it for the result snapshot. */
function recordTreeEvent(options: RunSocietyTreeOptions, event: SocietyTreeEventDraft, liveMetadata?: JsonObject): void {
  const state = eventStateFor(options, event);
  if (state.journalFailure !== undefined) throw state.journalFailure.error;

  const clock = options.clock ?? Date.now;
  const nowIsoFn = options.nowIso ?? (() => new Date(clock()).toISOString());
  const canonicalEvent: SocietyTreeStreamEvent = {
    protocol: OMEGA_SOCIETY_TREE_EVENT_PROTOCOL,
    runId: state.runId,
    sequence: state.nextSequence,
    timestamp: nowIsoFn(),
    ...event,
  };
  state.nextSequence += 1;
  state.events.push(canonicalEvent);

  options.traceSink?.push(canonicalEvent);
  try {
    options.journal?.append(canonicalEvent);
  } catch (error) {
    state.journalFailure = { error };
    throw error;
  }
  options.onEvent?.(liveMetadata === undefined ? canonicalEvent : { ...canonicalEvent, metadata: { ...canonicalEvent.metadata, ...liveMetadata } });
}

/** Translate a runtime member-lifecycle event → a tagged tree event so per-agent progress streams live. */
function forwardMemberEvent(options: RunSocietyTreeOptions, nodeId: string, e: SocietyMemberEvent, taskId?: string): void {
  // With a control handle, member events carry the task id the controls take, so a board can pause or stop the member.
  const task = taskId === undefined ? {} : { taskId };
  if (e.kind === "member.assigned") {
    recordTreeEvent(options, { kind: "agent.task.delegated" as SocietyTreeEventKind, nodeId, metadata: { memberId: e.memberId, subtaskId: e.subtaskId, ...task, objective: e.objective } });
  } else if (e.kind === "member.delta") {
    recordTreeEvent(options, { kind: "agent.task.progress" as SocietyTreeEventKind, nodeId, metadata: { memberId: e.memberId, subtaskId: e.subtaskId, ...task, length: e.text.length } }, { text: e.text });
  } else {
    recordTreeEvent(options, { kind: "agent.task.completed" as SocietyTreeEventKind, nodeId, metadata: { memberId: e.memberId, subtaskId: e.subtaskId, ...task, ok: e.ok, summary: e.summary } });
  }
}

// ---------------------------------------------------------------------------
// Charter — the mandate carried by every node (whole AND part)
// ---------------------------------------------------------------------------

/**
 * Charter: the mandate a node holds. Decremented depthRemaining bounds
 * recursion — a node with depthRemaining=0 CANNOT spawn sub-societies.
 */
export interface Charter {
  /** Human-readable goal for this node. */
  readonly goal: string;
  /** Conditions that mark this node's work complete. */
  readonly successCriteria: readonly string[];
  /**
   * Budget for this node:
   *   steps           — max subtask runs of this node's society (its `termination.maxSubtaskRuns`, never
   *                     above the caller's own cap); a grown helper gets half, rounded up
   *   tokens          — optional cap on the tokens of this node AND every node below it: its own worker, decomposition
   *                     and formation (`emergenceProvider`) calls, and those of its seeded teams and grown helpers,
   *                     which are charged to every ancestor. Once this node's cap or any ancestor's is spent, no call
   *                     starts in the subtree, no subtask is dispatched (`terminatedBy: "tokens:<n>"`) and no helper
   *                     grows. A child's own `tokens` is a sub-limit inside its parent's; a grown helper gets half its
   *                     parent's, rounded up, and never more than the parent has left after naming it; none grows when
   *                     nothing is left. The check is before each call, so the tree can pass a cap by one call for each
   *                     call already running. A call reporting no usage is estimated (~4 characters a token) unless its
   *                     provider is `billing: "free"`. Refused with a `workerExecutor` (its calls cannot be counted).
   *                     Not counted: your `roleBiddingModel`, `workerCriterionVerifier` and `verifyNode`, which bound
   *                     their own spend. `NodeResult.usage` reports the spend.
   *   depthRemaining  — recursion depth remaining; 0 = leaf (no sub-society)
   */
  readonly budget: {
    readonly steps: number;
    readonly tokens?: number;
    readonly depthRemaining: number;
  };
  /** What this node may decide autonomously; anything outside triggers escalate-up. */
  readonly authorityScope: readonly string[];
  /** Where to escalate when the node cannot resolve internally (null = root). */
  readonly parentEscalation?: AgentReference;
}

// ---------------------------------------------------------------------------
// NodeResult — the rolled-up output of a SocietyNode run
// ---------------------------------------------------------------------------

/**
 * The rolled-up outcome of one tree node: its merged artifact, its own flat society run, and its
 * sub-societies' results.
 */
export interface NodeResult {
  /** The merged artifact text from this node and its sub-societies. */
  readonly mergedArtifact: string;
  /** The flat SocietyRunResult from the node's base runSociety call. */
  readonly runResult: SocietyRunResult;
  /** Results from any sub-societies, keyed by their node id. */
  readonly subResults: ReadonlyMap<string, NodeResult>;
  /**
   * True when the node's own run completed and passed `verifyNode` (or a grown helper succeeded), any merge check
   * passed, and, under `childPolicy: "all"`, every delegated child team succeeded or is covered.
   */
  readonly succeeded: boolean;
  /**
   * Why this node stopped: `succeeded`, `failed`, `escalated: <why>`, `terminated: <budget or block>`,
   * `maxDepth exceeded at depth <n>`, or, when only uncovered failed children stopped it,
   * `partial: <k> of <n> delegated child teams failed: <id> ("<goal>": <its reason>), ...`.
   */
  readonly terminationReason: string;
  /**
   * The delegated child teams (`initialSubSocietyCharters`) that did not succeed, in delegation order, each with
   * what covered it, if anything. Empty when every child succeeded or the node had none.
   */
  readonly failedChildren: readonly SocietyTreeFailedChild[];
  /** The model calls and tokens of this node and of its subtree, with its own token cap. */
  readonly usage: SocietyTreeNodeUsage;
}

/** Stable, framework-neutral identity passed to each awaited node lifecycle boundary. */
export interface SocietyNodeLifecycleInput {
  /** The tree run. */
  readonly runId: string;
  /** The node starting or ending. */
  readonly nodeId: string;
  /** The parent node. Absent on the root. */
  readonly parentId?: string;
  /** The node's charter goal. */
  readonly goal: string;
  /** Zero-based depth from the root node. */
  readonly depth: number;
}

/** Terminal node states understood by durable adapters without importing managed-runtime types. */
export type SocietyNodeTerminalOutcome = "succeeded" | "failed" | "canceled";

/** Terminal lifecycle payload emitted only after all work for this node has settled. */
export interface SocietyNodeTerminalLifecycleInput extends SocietyNodeLifecycleInput {
  /** How the node ended. */
  readonly outcome: SocietyNodeTerminalOutcome;
  /** Bounded, single-line evidence suitable for a durable task/event summary. */
  readonly evidenceSummary: string;
}

/** Stable, framework-neutral identity for one actual member/subtask execution. */
export interface SocietyMemberTaskLifecycleInput {
  /** The tree run. */
  readonly runId: string;
  /** The SocietyNode that owns this member task. */
  readonly nodeId: string;
  /** Stable node-scoped identity suitable for durable idempotency. */
  readonly taskId: string;
  /** The decomposition-local identity retained for runtime correlation. */
  readonly subtaskId: string;
  /** The objective the member was given. */
  readonly objective: string;
  /** The member running the task, when known. */
  readonly assignee?: string;
  /** Stable task ids for prerequisite member tasks, when the decomposition supplies them. */
  readonly dependencies?: readonly string[];
  /** Zero-based depth of the owning SocietyNode. */
  readonly depth: number;
}

/** Terminal member-task states understood by durable adapters. */
export type SocietyMemberTaskTerminalOutcome = "completed" | "failed" | "canceled";

/** Terminal payload emitted exactly once after an actual member execution settles. */
export interface SocietyMemberTaskTerminalLifecycleInput extends SocietyMemberTaskLifecycleInput {
  /** How the member task ended. */
  readonly outcome: SocietyMemberTaskTerminalOutcome;
  /** Bounded, single-line evidence suitable for a durable task/event summary. */
  readonly evidenceSummary: string;
}

// ---------------------------------------------------------------------------
// SocietyNode — the holonic whole-AND-part
// ---------------------------------------------------------------------------

/**
 * Where a tree node is in its lifecycle: `forming`, `running`, `returning` (its result is ready),
 * `dissolved` (contracted) or `escalated` (handed a problem up).
 */
export type SocietyNodeStatus =
  | "forming"
  | "running"
  | "returning"
  | "dissolved"
  | "escalated";

/**
 * SocietyNode: the recursive unit. AgentSociety (base) remains flat and
 * immutable; recursion is carried by SocietyNode.subSocieties.
 */
export interface SocietyNode {
  /** Unique node identifier (injected, deterministic). */
  readonly id: string;
  /** This node's mandate. */
  readonly charter: Charter;
  /** The recorded flat formation; empty while no formation receipt exists. */
  readonly base: AgentSociety;
  /** The node's designated manager (projected sub-charter issuer). */
  readonly manager: AgentSocietyMember;
  /**
   * Formed leaf assignments + sub-society proxies (via asMember), including settled history.
   * Candidate templates are not assignments. Children settle before the flat formation starts,
   * so this historical union is not the concurrent direct-report count.
   * Invariant: members ≡ leafMembers ∪ subSocieties.map(asMember)
   */
  readonly members: readonly AgentSocietyMember[];
  /** Sub-societies spawned by expand(). */
  readonly subSocieties: readonly SocietyNode[];
  /** Parent node id (absent at root). */
  readonly parentId?: string;
  /** Lifecycle status. */
  readonly status: SocietyNodeStatus;
  /** Populated when status is 'returning' | 'dissolved' | 'escalated'. */
  readonly result?: NodeResult;
}

// ---------------------------------------------------------------------------
// DualLedger — Magentic-One task + progress ledgers
// ---------------------------------------------------------------------------

/** One subtask in a tree node's ledger. */
export interface SubtaskEntry {
  /** The subtask id. */
  readonly id: string;
  /** What the subtask must do. */
  readonly objective: string;
  /** The member or sub-society that owns it. */
  readonly ownerRef: AgentReference;
  /** Where the subtask is: `pending`, `delegated`, `done`, `failed` or `escalated`. */
  state: "pending" | "delegated" | "done" | "failed" | "escalated";
  /** The subtask's output, once produced. */
  artifact?: string;
}

/**
 * A tree node's two ledgers: the task ledger (charter and plan) and the progress ledger (per-subtask
 * state and stall count).
 */
export interface DualLedger {
  /** Task ledger: the charter + derived sub-plan. */
  readonly taskLedger: { charter: Charter; plan: SubtaskEntry[] };
  /** Progress ledger: per-subtask state + stall counter. */
  readonly progressLedger: { perSubtask: Map<string, SubtaskEntry>; stallCount: number };
}

// ---------------------------------------------------------------------------
// RunSocietyTreeOptions
// ---------------------------------------------------------------------------

/**
 * Options for `runSocietyTree`. Every field is optional.
 *
 * `runtimeOptions` is passed to each node's `runSociety` call, so the providers, roles and guards of
 * the flat societies go there. The fields here shape the tree: its width (`spanOfControl`), depth
 * (`maxDepth`), whole-tree wall budget (`maxWallClockMs`), cross-node mesh, event sinks and lifecycle
 * hooks.
 */
export interface RunSocietyTreeOptions {
  /** Stable run identity stamped on every event. Defaults to a fresh value from `idGen`. */
  readonly runId?: string;
  /** Read-only synchronous diagnostics. Exceptions are ignored; this is never a durability or acceptance boundary. */
  readonly onNodeDiagnostic?: (input: SocietyNodeDiagnosticInput) => void;
  /** Maximum concurrent child teams, and by default the most members a node's team grows to: any whole number, or Infinity (default 5). It never refuses declared roles. */
  readonly spanOfControl?: number;
  /** A hard limit on the roles and members of one node's team: more declared roles are refused. Unset, every declared role is seated and `maxConcurrentSubtasks` sets how many work at once. */
  readonly maxFlatRoleSlots?: number;
  /**
   * Hard recursion-depth cap (cross-check with Charter.budget.depthRemaining): any whole number, or Infinity.
   * Default: none, so the charters' depthRemaining (decremented on every delegation) bounds the recursion.
   */
  readonly maxDepth?: number;
  /**
   * One wall budget for the entire tree. Defaults to `runtimeOptions.termination.maxWallClockMs`; without
   * one, to 60 seconds (under a debate `assignmentPolicy`, 60 seconds per debate call of one subtask), raised
   * to at least 1_800_000 (30 minutes) when `runtimeOptions` sets a `workerProvider` or a `workerExecutor`.
   * When a default budget ends the tree, `SocietyTreeResult.terminationDiagnostics` holds a
   * `termination-default` entry.
   */
  readonly maxWallClockMs?: number;
  /** Host-owned admission boundary; returning a reason stops new work without changing its ledger. */
  readonly getWorkBlockReason?: () => string | undefined;
  /** Optional host-side controls for pausing, holding or stopping member work. */
  readonly control?: SocietyTreeControl;
  /** Injected clock (ms). Defaults to Date.now. */
  readonly clock?: () => number;
  /** Optional outer cancellation signal propagated to every node and member execution. */
  readonly signal?: AbortSignal;
  /** Injected ISO string generator. */
  readonly nowIso?: () => string;
  /** Injected id generator. */
  readonly idGen?: () => string;
  /** Forwarded to each runSociety call. */
  readonly runtimeOptions?: SocietyRuntimeOptions;
  /**
   * Load-bearing node-start boundary. The returned promise is awaited before this node can recurse or
   * invoke any member/provider work. Throwing rejects the tree run, allowing an adapter to fail closed
   * when it cannot durably append the node.
   */
  readonly beforeNode?: (input: SocietyNodeLifecycleInput) => void | Promise<void>;
  /**
   * Load-bearing terminal boundary. Awaited after this node settles and before its parent consumes the
   * result. Throwing rejects the tree run so terminal persistence cannot be silently lost.
   */
  readonly afterNode?: (input: SocietyNodeTerminalLifecycleInput) => void | Promise<void>;
  /**
   * Load-bearing member-task start boundary. Awaited immediately before the selected worker/provider
   * is dispatched. Throwing rejects the tree run before that member execution can begin.
   */
  readonly beforeMemberTask?: (input: SocietyMemberTaskLifecycleInput) => void | Promise<void>;
  /**
   * Load-bearing member-task terminal boundary. Awaited after execution settles and before the owning
   * SocietyNode can consolidate. Throwing rejects the tree run.
   */
  readonly afterMemberTask?: (input: SocietyMemberTaskTerminalLifecycleInput) => void | Promise<void>;
  /**
   * OPEN-MESH cross-node communication. When `enabled`, ONE shared bus is created and injected into every node: after
   * each subtask, while the run's message cap allows, its member posts its result to one member seated in another node
   * whose lane has not started, and that lane's input begins with it; a subtask that timed out, or one with no such member,
   * sends nothing. `restrict` is an optional lease-as-FILTER that BLOCKS a (from→to) channel by returning a reason (open by default). Off ⇒ no bus.
   */
  readonly mesh?: { readonly enabled?: boolean; readonly restrict?: MeshRestriction };
  /**
   * Trace sink: each expand/contract/escalate event is pushed here for
   * deterministic verification in tests.
   */
  readonly traceSink?: Array<{ kind: SocietyTreeEventKind; nodeId: string; metadata?: JsonObject }>;
  /**
   * Synchronous durability port. Events append after `traceSink` and before `onEvent`.
   * Any append failure aborts the run, including failures raised from member lifecycle callbacks.
   */
  readonly journal?: SocietyTreeEventJournal;
  /**
   * LIVE event hook (additive; default-undefined ⇒ byte-identical to before). Called synchronously at the
   * same points as `traceSink` push, as the tree forms/expands/contracts/decides — so a consumer (e.g. a
   * chat UI) can render progress incrementally during the run instead of only inspecting the trace after.
   * Each member's provider call is awaited, so these fire across event-loop turns ⇒ a live tree is feasible.
   */
  readonly onEvent?: (event: SocietyTreeStreamEvent) => void;
  /**
   * Direct child societies to attach to the root before execution. This is the
   * reusable "parallel teams" seam: callers can seed independent branches, and
   * each branch runs with its node id as `runtimeOptions.workerExecutor(...).societyId`
   * so the executor can isolate workspaces/artifacts per team. Use only for
   * branches whose write surfaces are isolated or merge-gated.
   */
  readonly initialSubSocietyCharters?: readonly Charter[];
  /**
   * What a failed delegated child team means for its parent. `"all"` (the default): the parent succeeds only when
   * every child team succeeded, or a failed or escalated one is covered, by a helper grown under the parent (its
   * charter names the failed children) that succeeded, or by the parent's `verifyNode` naming it in
   * `coveredChildren`; otherwise the parent is partial (`succeeded: false`, `terminationReason` starting
   * `partial:`). A failed child does not by itself grow a helper. `"best-effort"`: the parent's own run decides, as
   * before. Either way `NodeResult.failedChildren` lists the children that failed. Any other value throws
   * `RangeError` before any provider work.
   *
   * @default "all"
   */
  readonly childPolicy?: SocietyTreeChildPolicy;
  /**
   * An independent check of each node's answer. Without it, runSociety marks a subtask done when the
   * worker produces output, whether or not the output is right, so a wrong answer still reports
   * "completed" and the society never learns that it failed. With it, a node succeeds only when it
   * also passes verifyNode, and a failed check counts as a struggle, which grows the tree when the node's
   * `depthRemaining` is 2 or more: an add-verifier sub-society re-checks and tries to fix the answer. It
   * receives the node's goal, its artifact, its id and the depth left, and returns `ok` with an optional reason.
   * When delegated child teams of the node failed and nothing covers them yet, it also receives `failedChildren`;
   * returning their ids in `coveredChildren` with `ok: true` (and not `verified: false`) vouches that the node's
   * artifact meets their goals anyway, so they no longer make the node partial (see `childPolicy`).
   * Absent: a node's status alone decides.
   */
  readonly verifyNode?: (input: {
    readonly goal: string;
    readonly artifact: string;
    readonly nodeId: string;
    readonly depthRemaining: number;
    readonly failedChildren?: readonly SocietyTreeFailedChildInput[];
  }) => Promise<{ readonly ok: boolean; readonly reason?: string; readonly verified?: boolean; readonly coveredChildren?: readonly string[] }>;
  /**
   * Proof gate for `add-specialist` growth. When set, a helper grown for a missing capability or a repeated
   * failure class is kept only if `admitSpecialist` admits it after running its duty checks; a refused
   * helper's output is dropped and it cannot make the node succeed. Every decision is recorded in `ledger`,
   * and an `agent.society.contracted` (refused) or `agent.society.expanded` (admitted) event with
   * `trigger: "specialist-admission"` is emitted. Absent: grown helpers are kept without a proof check.
   * The admitted record's `role` is the specialist's role and its `duty` that role's description. Every
   * admitted, unretired specialist in `registry` is also offered as a standing optional role at the formation of
   * every later node, in this run and later ones (`seatAdmitted: false` turns that off).
   *
   * Whether or not this is set, an `add-specialist` growth grows a real specialist: one role for the work the
   * node left unmet (named by one call on `runtimeOptions.workerProvider`, else on a `decompositionProvider` model,
   * else the role `specialist`), bid from the whole candidate pool with the candidates the node did not seat
   * first, and a helper goal that is the unmet part of the node's goal. The `agent.society.expanded` event with
   * `trigger: "grow-on-struggle"` carries `specialistRole`, `specialistRoleDescription`, `specialistRoleSource`
   * and `outsiderIds`.
   */
  readonly specialistAdmission?: SocietyTreeSpecialistAdmissionOptions;
}

/** Canonical runtime evidence can settle before node verification, or accompany a rejected execution. */
export interface SocietyNodeDiagnosticInput {
  /** The tree run. */
  readonly runId: string;
  /** The node observed. */
  readonly nodeId: string;
  /** Its parent. Absent on the root. */
  readonly parentId?: string;
  /**
   * When the observation was made: after the node's members settled, at its terminal state, or on
   * abort.
   */
  readonly phase: "members-settled" | "terminal" | "aborted";
  /** The node's outcome, once known. */
  readonly outcome?: "succeeded" | "failed" | "canceled";
  /** The node's flat society run result, when there is one. */
  readonly runResult?: SocietyRunResult;
}

function observeNodeDiagnostic(options: RunSocietyTreeOptions, node: SocietyNode,
  phase: SocietyNodeDiagnosticInput["phase"], runResult?: SocietyRunResult,
  outcome?: SocietyNodeDiagnosticInput["outcome"]): void {
  try {
    options.onNodeDiagnostic?.({ runId: eventStateFor(options).runId, nodeId: node.id,
      ...(node.parentId !== undefined ? { parentId: node.parentId } : {}), phase,
      ...(outcome !== undefined ? { outcome } : {}), ...(runResult !== undefined ? { runResult } : {}) });
  } catch { /* Diagnostic observation cannot change execution, cancellation, or lifecycle persistence. */ }
}

// ---------------------------------------------------------------------------
// asMember — THE holonic projection (sub-society → AgentSocietyMember slot)
// ---------------------------------------------------------------------------

/**
 * asMember(node): AgentSocietyMember
 *
 * Projects a SocietyNode into the AgentSocietyMember slot of its parent.
 * This is the ONLY bridge between the tree layer and the flat AgentSociety.
 *
 * role       ← charter.goal (truncated to 64 chars)
 * authority  ← charter.authorityScope
 * weight     ← members.length (larger sub-societies carry more weight)
 * endpoint   ← { id: node.id } (the node id is the handle)
 */
export function asMember(node: SocietyNode): AgentSocietyMember {
  return {
    endpoint: { id: node.id },
    role: node.charter.goal.slice(0, 64),
    duties: [`sub-society:${node.id}`],
    authority: [...node.charter.authorityScope],
    required: true,
    weight: node.members.length,
    metadata: {
      protocol: OMEGA_SOCIETY_TREE_PROTOCOL,
      nodeId: node.id,
      depthRemaining: node.charter.budget.depthRemaining,
    } as JsonObject,
  };
}

// ---------------------------------------------------------------------------
// expand — admit a chartered child into the current child-delegation phase
// ---------------------------------------------------------------------------

/**
 * expand(node, subCharter, candidates, options)
 *
 * Spawn a sub-society for an explicit sub-charter while the concurrent child
 * phase has capacity. Templates and settled children do not consume live slots.
 *
 * FAIL-CLOSED: if depthRemaining === 0 the node CANNOT expand; returns null.
 * FAIL-CLOSED: if candidates is empty, returns null.
 *
 * Returns the new child SocietyNode (mutable form), caller must merge it into
 * the parent via addSubSociety().
 */
export function expand(
  node: SocietyNode,
  subCharter: Charter,
  candidates: readonly SocietyCandidate[],
  options: RunSocietyTreeOptions = {}
): SocietyNode | null {
  return expandNode(node, subCharter, candidates, options);
}

function expandNode(
  node: SocietyNode,
  subCharter: Charter,
  candidates: readonly SocietyCandidate[],
  options: RunSocietyTreeOptions,
  expansionMetadata?: JsonObject
): SocietyNode | null {
  // Recursion bound — hard stop
  if (subCharter.budget.depthRemaining <= 0) return null;
  if (candidates.length === 0) return null;
  if (pendingChildSocieties(node).length >= treeSpanLimit(options)) return null;

  const idGen = options.idGen ?? (() => createId("node"));
  const nowIsoFn = options.nowIso ?? (() => new Date().toISOString());

  const childId = idGen();

  // Candidates are reusable bidders, not assigned reports. The flat runtime owns
  // formation; keep an empty placeholder until its authoritative receipt exists.
  const childSociety: AgentSociety = createAgentSociety({
    id: childId,
    purpose: subCharter.goal,
    members: [],
    policy: { quorum: 1 },
    createdAt: nowIsoFn(),
  });

  const manager: AgentSocietyMember = {
    endpoint: { id: candidates[0]?.id ?? childId },
    role: "manager",
    required: true,
  };

  const childNode: SocietyNode = {
    id: childId,
    charter: subCharter,
    base: childSociety,
    manager,
    members: [...childSociety.members],
    subSocieties: [],
    parentId: node.id,
    status: "forming",
  };

  // Emit trace event
  recordTreeEvent(options, {
    kind: "agent.society.expanded",
    nodeId: childId,
    metadata: {
      ...expansionMetadata,
      parentId: node.id,
      goal: subCharter.goal,
      depthRemaining: subCharter.budget.depthRemaining,
    } as JsonObject,
  });

  return childNode;
}

// ---------------------------------------------------------------------------
// contract — collapse a dissolved/underutilized sub-society
// ---------------------------------------------------------------------------

/**
 * contract(node, subSocietyId, options)
 *
 * When a sub-society is dissolved or underutilized, collapse it — pull its
 * members up into the parent and remove the sub-society node.
 *
 * Returns the updated parent SocietyNode (immutable re-creation). Idempotent.
 */
export function contract(
  node: SocietyNode,
  subSocietyId: string,
  options: RunSocietyTreeOptions = {}
): SocietyNode {
  const target = node.subSocieties.find((s) => s.id === subSocietyId);
  if (target === undefined) return node; // idempotent

  // Pull target's leaf members into parent (exclude the asMember proxy itself)
  const promotedMembers = target.members.filter(
    (m) => !target.subSocieties.some((ss) => ss.id === m.endpoint.id)
  );

  // Remove sub-society proxy from parent members
  const filteredMembers = node.members.filter((m) => m.endpoint.id !== subSocietyId);
  const newMembers = [...filteredMembers, ...promotedMembers];

  // Remove from subSocieties list
  const newSubSocieties = node.subSocieties.filter((s) => s.id !== subSocietyId);

  // Emit trace event
  recordTreeEvent(options, {
    kind: "agent.society.contracted",
    nodeId: node.id,
    metadata: {
      collapsedSubSocietyId: subSocietyId,
      promotedMemberCount: promotedMembers.length,
    } as JsonObject,
  });

  return {
    ...node,
    members: newMembers,
    subSocieties: newSubSocieties,
  };
}

// ---------------------------------------------------------------------------
// addSubSociety — merge a child node into a parent node (holonic invariant)
// ---------------------------------------------------------------------------

/**
 * Immutably add a sub-society to a node, inserting the asMember proxy into
 * parent.members to satisfy the holonic invariant:
 *   parent.members ≡ leafMembers ∪ subSocieties.map(asMember)
 */
export function addSubSociety(parent: SocietyNode, child: SocietyNode): SocietyNode {
  return {
    ...parent,
    subSocieties: [...parent.subSocieties, child],
    members: [...parent.members, asMember(child)],
  };
}

function treeSpanLimit(options: RunSocietyTreeOptions): number {
  const span = options.spanOfControl ?? 5;
  if (!(span === Number.POSITIVE_INFINITY || (Number.isSafeInteger(span) && span >= 1))) {
    throw new RangeError("Society tree spanOfControl must be a positive safe integer.");
  }
  return span;
}

function flatRoleLimit(options: RunSocietyTreeOptions): number {
  const span = treeSpanLimit(options);
  const limit = options.maxFlatRoleSlots ?? Math.max(options.runtimeOptions?.roles?.length ?? 3, span); // every declared role has a seat; the width makes them take turns
  if (!((limit === Number.POSITIVE_INFINITY && options.maxFlatRoleSlots === undefined) || (Number.isSafeInteger(limit) && limit >= 1))) {
    throw new RangeError("Society tree maxFlatRoleSlots must be a positive safe integer.");
  }
  return limit;
}

function pendingChildSocieties(node: SocietyNode): readonly SocietyNode[] {
  return node.subSocieties.filter((child) => child.charter.budget.depthRemaining > 0
    && (child.status === "forming" || child.status === "running"));
}

function withAssignedTopology(node: SocietyNode, result: SocietyRunResult): SocietyNode {
  const formed = result.trace.events.find((event) => event.kind === "agent.society.formed"
    && event.society?.id === node.id)?.society;
  const base = formed ?? node.base;
  return { ...node, base, members: [...base.members, ...node.subSocieties.map(asMember)] };
}

// ---------------------------------------------------------------------------
// THREE MESSAGE PLANES
// ---------------------------------------------------------------------------

/**
 * delegateDown — parent→child as AgentTask carrying a sub-Charter.
 * depthRemaining is decremented; the task carries the new charter as metadata.
 *
 * This is the DELEGATE-DOWN plane: parent→child.
 * parentTaskId is carried so the chain is walkable.
 */
export function delegateDown(
  fromRef: AgentReference,
  toRef: AgentReference,
  subCharter: Charter,
  parentTaskId: string | undefined,
  nowIsoFn: () => string
): AgentTask {
  const ts = nowIsoFn();
  return createAgentTask({
    ...(parentTaskId !== undefined ? { parentTaskId } : {}),
    from: fromRef,
    to: toRef,
    objective: subCharter.goal,
    status: "proposed",
    successCriteria: [...subCharter.successCriteria],
    createdAt: ts,
    updatedAt: ts,
    metadata: {
      protocol: OMEGA_SOCIETY_TREE_PROTOCOL,
      plane: "delegate-down",
      subCharterGoal: subCharter.goal,
      depthRemaining: subCharter.budget.depthRemaining,
      authorityScope: JSON.stringify(subCharter.authorityScope),
    } as JsonObject,
  });
}

/**
 * escalateUp — child→parent when the child exceeds its authorityScope or
 * exhausts its budget. Uses AgentNegotiationMove kind:'escalate'.
 *
 * This is the ESCALATE-UP plane: child→parent.
 */
export function escalateUp(
  fromRef: AgentReference,
  toRef: AgentReference,
  reason: string,
  nowIsoFn: () => string
): AgentNegotiationMove {
  return createAgentNegotiationMove({
    from: fromRef,
    to: toRef,
    kind: "escalate",
    message: reason,
    terms: {
      protocol: OMEGA_SOCIETY_TREE_PROTOCOL,
      plane: "escalate-up",
      escalationReason: reason,
    } as JsonObject,
    timestamp: nowIsoFn(),
  });
}

/**
 * lateralPeer — same-level member-to-member message (broadcast within the node's room).
 * Cross-node lateral traffic is BLOCKED by default (fail-closed).
 *
 * This is the LATERAL PEER plane: same-level.
 */
export function lateralPeer(
  fromRef: AgentReference,
  toRef: AgentReference,
  content: string,
  nowIsoFn: () => string
): ReturnType<typeof createAgentMessage> {
  return createAgentMessage({
    from: fromRef,
    to: toRef,
    intent: "context",
    content,
    metadata: {
      protocol: OMEGA_SOCIETY_TREE_PROTOCOL,
      plane: "lateral-peer",
    } as JsonObject,
    timestamp: nowIsoFn(),
  });
}

// ---------------------------------------------------------------------------
// decideGrowth — the Struggle-Gated Growth Law ("Grow Under Pressure, Pay-As-You-Prove")
// Research synthesis: docs/programs/omega-deep-embodiment/03-society-growth-law.md
// ---------------------------------------------------------------------------

/**
 * Research-grounded ORGANIC growth decision. A node grows ONLY on a measured requisite-variety deficit
 * (it is confidently failing in a way no current member can absorb) AND when the marginal value exceeds
 * the marginal coordination cost — NEVER on a mechanical span count. Fuses Ashby (only variety absorbs
 * variety → grow on STRUGGLE), Coase/Williamson (internalize only while ΔV > λ·ΔCoord), Brooks + Dunbar
 * (quadratic comms wall n(n-1)/2 + width ceiling as the BOUND, not the trigger), and fission-over-add
 * (past the optimal size you SPLIT into summary-coordinated sub-societies rather than adding peers).
 * Pure + deterministic: same signals ⇒ same action.
 */
export type GrowthAction =
  | { readonly kind: "none"; readonly reason: string }
  | { readonly kind: "spawn-subsociety"; readonly reason: string; readonly clusterSubtaskIds: readonly string[] }
  | { readonly kind: "add-specialist"; readonly reason: string; readonly capability: string; readonly failClass?: string }
  | { readonly kind: "specialize-member"; readonly reason: string; readonly memberId: string; readonly capability: string }
  | { readonly kind: "add-verifier"; readonly reason: string; readonly targetSubtaskId: string }
  | { readonly kind: "fission"; readonly reason: string };

/**
 * What `decideGrowth` weighs: stalls, repeated failure classes, uncovered capabilities, failed
 * verifications, parallelizable clusters, span and depth limits, and the expected value against the
 * coordination cost.
 */
export interface GrowthSignals {
  /** progressLedger.stallCount — waves with no subtask completing. */
  readonly stallCount: number;
  /** termination.maxStallRounds — the stall threshold K. */
  readonly maxStallRounds: number;
  /** failReason-signature → count, over the window (the uncovered disturbance classes). */
  readonly failClassCounts: ReadonlyMap<string, number>;
  /** R — repeated-failure threshold that earns a specialist (default 3). */
  readonly repeatFailThreshold: number;
  /** Required skills with NO fitting member (set-difference vs the candidate pool). */
  readonly uncoveredCapabilities: readonly string[];
  /** A subtask a critic flagged as confident-wrong (returned done but failed verification). */
  readonly verificationFailedSubtaskId?: string;
  /** Disjoint-dependency subtask clusters (parallelizable work). */
  readonly independentClusters: readonly (readonly string[])[];
  /** Longest sequential dependency chain (high ⇒ do NOT split — sequential degrades under MAS). */
  readonly maxDepLen: number;
  /** mesh.stats().delivered this window (a COST signal, not progress). */
  readonly meshDelivered: number;
  /** Δ subtasks reaching done this window (verified progress). */
  readonly verifiedProgressDelta: number;
  /** Assigned width of the just-observed execution phase, excluding historical children/templates. */
  readonly totalSpan: number;
  /** Hard width ceiling (default 5; never exceed ~7 — Dunbar/Brooks). */
  readonly spanOfControl: number;
  /** Recursion budget remaining (0 ⇒ cannot spawn). */
  readonly depthRemaining: number;
  /** A member that keeps re-solving a class → earn a durable specialized role. */
  readonly recurringSelfSolved?: { readonly memberId: string; readonly capability: string };
  /** ΔV_expected — expected verified-subgoal gain from the action (e.g. P(stall clears)). */
  readonly expectedValueGain: number;
  /** λ — coordination-cost weight (the Coase coefficient). */
  readonly coordWeight: number;
}

/**
 * Decides how a society node should change shape after a wave. Pure: no I/O.
 *
 * The rules, in order:
 * 1. No recursion depth left: `none`.
 * 2. A subtask failed verification: `add-verifier` for it.
 * 3. Two or more independent clusters and no dependency chain longer than 1: `spawn-subsociety` for the
 *    largest cluster.
 * 4. An uncovered capability, when the node is stalled (`stallCount >= maxStallRounds`) or the value
 *    gate is open: `add-specialist`, or `fission` when the gate is closed and the span is at its limit.
 * 5. A failure class seen `repeatFailThreshold` times or more: `add-specialist` for it, or `fission` as
 *    in rule 4.
 * 6. A member that keeps solving one class: `specialize-member`.
 * 7. Stalled, and either choking (mesh traffic with no verified progress) or at the span limit:
 *    `fission`.
 * 8. Stalled on a partitionable frontier with the gate open: `spawn-subsociety`.
 * 9. Otherwise `none`.
 *
 * The value gate is open when `expectedValueGain` is greater than `coordWeight * totalSpan`.
 *
 * @param s - The node's current signals.
 * @returns The growth action, with a reason.
 */
export function decideGrowth(s: GrowthSignals): GrowthAction {
  // HARD BOUND: recursion budget (fail-closed).
  if (s.depthRemaining <= 0) return { kind: "none", reason: "depth-exhausted" };

  // Coasean marginal-value gate. Marginal coordination cost of ONE more peer = current span
  // (Brooks: peer n+1 adds n channels). Spawn/fission charges only ~1 summary edge.
  const marginalPeerCost = s.coordWeight * s.totalSpan;
  const gateOpen = s.expectedValueGain > marginalPeerCost;

  // VERIFICATION first — cheapest high-value move (MAST: confident-wrong dominates MAS failures).
  if (s.verificationFailedSubtaskId !== undefined) {
    return { kind: "add-verifier", reason: "confident-wrong: critic disagreed with a done subtask", targetSubtaskId: s.verificationFailedSubtaskId };
  }

  // PROACTIVE: decomposable fan-out → parallel sub-societies. NEVER split a long sequential chain
  // (parallelizable +81% vs sequential −70% under multi-agent, per the scaling study).
  if (s.independentClusters.length >= 2 && s.maxDepLen <= 1) {
    const cluster = [...s.independentClusters].sort((a, b) => b.length - a.length)[0];
    if (cluster !== undefined && cluster.length > 0) {
      return { kind: "spawn-subsociety", reason: "decomposable fan-out (parallelizable)", clusterSubtaskIds: cluster };
    }
  }

  const struggling = s.stallCount >= s.maxStallRounds;

  // REACTIVE: capability gap → specialist (Ashby requisite variety / Conant-Ashby good regulator).
  const firstGap = s.uncoveredCapabilities[0];
  if (firstGap !== undefined && (struggling || gateOpen)) {
    if (!gateOpen && s.totalSpan >= s.spanOfControl) {
      return { kind: "fission", reason: "capability gap but at span/cost ceiling → split first" };
    }
    return { kind: "add-specialist", reason: "uncovered disturbance class (requisite variety)", capability: firstGap };
  }

  // REACTIVE: recurring same-class failure → specialist that MODELS that class.
  for (const [failClass, count] of s.failClassCounts) {
    if (count >= s.repeatFailThreshold) {
      if (!gateOpen && s.totalSpan >= s.spanOfControl) {
        return { kind: "fission", reason: `repeated ${failClass} but at ceiling → split` };
      }
      return { kind: "add-specialist", reason: `repeated failure class ${failClass}`, capability: failClass, failClass };
    }
  }

  // EARNED specialization (response-threshold reinforcement / cumulative-culture ratchet).
  if (s.recurringSelfSolved !== undefined) {
    return { kind: "specialize-member", reason: "member repeatedly solves a class → durable role", memberId: s.recurringSelfSolved.memberId, capability: s.recurringSelfSolved.capability };
  }

  // COORDINATION-CHOKE / WIDTH CEILING → fission (the demoted spanOfControl guardrail).
  const choking = s.verifiedProgressDelta <= 0 && s.meshDelivered > 0;
  if (struggling && (choking || s.totalSpan >= s.spanOfControl)) {
    return { kind: "fission", reason: "coordination choke or width ceiling → split flat team" };
  }

  // Stalled but partitionable & the gate is open → spawn a sub-society for the frontier.
  const firstCluster = s.independentClusters[0];
  if (struggling && firstCluster !== undefined && firstCluster.length > 0 && gateOpen) {
    return { kind: "spawn-subsociety", reason: "stalled on a partitionable frontier", clusterSubtaskIds: firstCluster };
  }

  return { kind: "none", reason: gateOpen ? "no growth signal" : "marginal value < coordination cost (Coasean gate closed)" };
}

// ---------------------------------------------------------------------------
// Internal: build a minimal blocked SocietyRunResult (for error paths)
// ---------------------------------------------------------------------------

/**
 * Build a valid minimal SocietyRunResult for when runSociety throws
 * (e.g. formSociety blocked). Uses the real orchestration creators so
 * the type is always structurally correct.
 */
function buildBlockedRunResult(
  nodeId: string,
  goal: string,
  reason: string,
  nowIsoFn: () => string,
  idGen: () => string
): SocietyRunResult {
  // createAgentOrchestrationPlan requires at least one work item
  const plan = createAgentOrchestrationPlan({
    objective: goal,
    initiator: { id: nodeId, kind: "agent", agentId: nodeId },
    participants: [
      {
        endpoint: { id: nodeId, kind: "agent" as const },
        role: "integrator" as const,
        required: true,
      },
    ],
    workItems: [
      {
        id: "blocked-placeholder",
        title: "blocked",
        objective: reason.slice(0, 200),
        ownerId: nodeId,
        dependsOn: [],
        successCriteria: [],
        expectedEvidence: [`evidence:blocked`],
        priority: "normal" as const,
      },
    ],
    mergeStrategy: "owner_integrates",
    learningLoop: { mode: "off" },
    createdAt: nowIsoFn(),
  });

  const trace = createAgentOrchestrationTrace(plan);

  const receipt = createAgentOrchestrationReceipt({
    plan,
    trace,
    evidenceRefs: [],
    generatedAt: nowIsoFn(),
  });

  const societyReceiptBundle = createAgentSocietySessionReceiptsFromTrace({
    trace,
    generatedAt: nowIsoFn(),
    includeSocietyIds: [nodeId],
  });

  return {
    protocol: OMEGA_SOCIETY_RUNTIME_PROTOCOL,
    societyId: nodeId,
    goal,
    mergedArtifact: "",
    orchestrationReceipt: receipt,
    societyReceiptBundle,
    status: "failed",
    terminatedBy: reason,
    totalAttempts: 0,
    redelegatedSubtaskIds: [],
    // This node never reached decomposition, so it dispatched no lane. An empty list is the honest
    // record; anything else would let a blocked node be read as evidence that work ran.
    dispatchedSubtasks: [],
    trace,
  };
}

interface TreeExecutionBudget {
  readonly deadlineAtMs: number;
  readonly maxWallClockMs: number;
  readonly controller: AbortController;
  readonly outerSignal?: AbortSignal;
}
const treeExecutionBudgets = new WeakMap<RunSocietyTreeOptions, TreeExecutionBudget>();
/** The one specialist role each grown-specialist helper node fills, by node id (EMG-07). */
const grownSpecialistRoles = new WeakMap<RunSocietyTreeOptions, Map<string, SocietyRole>>();

/**
 * A node's role options: a grown specialist's helper fills its one specialist role; every other node also offers,
 * as standing optional roles, the specialists `specialistAdmission.registry` admitted (unless `seatAdmitted` is
 * `false`).
 */
function nodeRoleOptions(options: RunSocietyTreeOptions, nodeId: string): Pick<SocietyRuntimeOptions, "roles" | "specialistRoles"> {
  const specialistRole = grownSpecialistRoles.get(options)?.get(nodeId);
  if (specialistRole !== undefined) return { roles: [specialistRole] };
  const admission = options.specialistAdmission;
  const admitted = admission !== undefined && admission.seatAdmitted !== false ? admittedSpecialistRoles(admission.registry) : [];
  const standing = [...(options.runtimeOptions?.specialistRoles ?? []), ...admitted];
  return standing.length > 0 ? { specialistRoles: standing } : {};
}

function treeDeadlineReason(options: RunSocietyTreeOptions): string | undefined {
  const budget = treeExecutionBudgets.get(options);
  if (budget === undefined || budget.outerSignal?.aborted === true) return undefined;
  if ((options.clock ?? Date.now)() < budget.deadlineAtMs && !budget.controller.signal.aborted) return undefined;
  return `maxWallClockMs:${budget.maxWallClockMs}`;
}

/**
 * Why new work may not start. A swarm hold is never a block reason: it parks work until `release()` (members at
 * `awaitSocietyTreeControlBoundary`, tree-level work at `awaitSwarmRelease`), so a hold never fails anything.
 */
function treeWorkBlockReason(options: RunSocietyTreeOptions): string | undefined {
  return treeDeadlineReason(options)
    ?? options.getWorkBlockReason?.()
    ?? options.runtimeOptions?.getWorkBlockReason?.();
}

function blockedNodeExecution(node: SocietyNode, options: RunSocietyTreeOptions, reason: string): { node: SocietyNode; result: NodeResult } {
  const runResult = buildBlockedRunResult(node.id, node.charter.goal, reason,
    options.nowIso ?? (() => new Date().toISOString()), options.idGen ?? (() => createId("blocked")));
  const result: NodeResult = { mergedArtifact: "", runResult, subResults: new Map(), succeeded: false, terminationReason: `terminated: ${reason}`,
    failedChildren: [], usage: emptySocietyTreeNodeUsage(node.charter.budget.tokens) };
  return { node: { ...node, status: "dissolved", result }, result };
}

/** Verification cannot start or outlive the same deadline as member work. */
async function awaitTreeWork<T>(options: RunSocietyTreeOptions, work: () => Promise<T>, blocked = (reason: string): T => { throw new Error(reason); }): Promise<T> {
  await awaitSwarmRelease(options);
  const reason = treeWorkBlockReason(options);
  if (reason !== undefined) return blocked(reason);
  const signal = options.signal;
  if (signal === undefined) return work();
  throwIfSocietyTreeAborted(signal);
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([work(), new Promise<never>((_resolve, reject) => {
      abort = () => reject(societyTreeAbortError(signal));
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    })]);
  } finally {
    if (abort !== undefined) signal.removeEventListener("abort", abort);
  }
}

interface NodeVerificationResult {
  readonly ok: boolean;
  readonly reason?: string;
  /** `false` when `ok` is true only because nothing could be checked (a prose answer); absent means the check ran. */
  readonly verified?: boolean;
  /** Failed delegated children this check vouches for (see `RunSocietyTreeOptions.childPolicy`). */
  readonly coveredChildren?: readonly string[];
}

async function verifyNodeArtifact(
  options: RunSocietyTreeOptions,
  input: {
    readonly goal: string;
    readonly artifact: string;
    readonly nodeId: string;
    readonly depthRemaining: number;
    readonly failedChildren?: readonly SocietyTreeFailedChildInput[];
  },
  phase: "node-output" | "post-merge"
): Promise<NodeVerificationResult> {
  let verification: NodeVerificationResult;
  try {
    verification = await awaitTreeWork(options, () => options.verifyNode!(input));
  } catch (error) {
    if (cancellationOutcomeForError(error) && treeDeadlineReason(options) === undefined) throw error;
    verification = {
      ok: false,
      reason: `verifier crashed/timed out — unconfirmed (fail-closed): ${String(error instanceof Error ? error.message : error).slice(0, 120)}`,
    };
  }

  // Keep persistence outside the verifier catch: a journal failure is a run failure, not a bad verdict.
  recordTreeEvent(options, {
    kind: "agent.negotiation.updated" as SocietyTreeEventKind,
    nodeId: input.nodeId,
    metadata: {
      kind: "verify",
      phase,
      // `verifiedOk` is a real pass only: an answer nothing could check is ok (not penalised) but not verified.
      verifiedOk: verification.ok && verification.verified !== false,
      reason: (verification.reason ?? "").slice(0, 200),
    } as JsonObject,
  });
  return verification;
}

// ---------------------------------------------------------------------------
// runNodeTree — execute a single SocietyNode (depth-first recursion)
// ---------------------------------------------------------------------------

async function runNodeTree(
  node: SocietyNode,
  candidates: readonly SocietyCandidate[],
  policy: {
    readonly quorum?: number;
    readonly tenantId?: string;
  },
  options: RunSocietyTreeOptions,
  currentDepth: number
): Promise<{ node: SocietyNode; result: NodeResult }> {
  const lifecycleInput: SocietyNodeLifecycleInput = {
    runId: eventStateFor(options).runId,
    nodeId: node.id,
    ...(node.parentId !== undefined ? { parentId: node.parentId } : {}),
    goal: node.charter.goal,
    depth: currentDepth,
  };

  // This is a load-bearing persist-before-dispatch boundary. A rejected append never reaches node work.
  await options.beforeNode?.(lifecycleInput);

  let execution: { node: SocietyNode; result: NodeResult };
  try {
    execution = await executeNodeTree(node, candidates, policy, options, currentDepth);
  } catch (error) {
    observeNodeDiagnostic(options, node, "aborted", getAbortedSocietyRunResult(error, node.id),
      cancellationOutcomeForError(error) ? "canceled" : "failed");
    await options.afterNode?.({
      ...lifecycleInput,
      outcome: cancellationOutcomeForError(error) ? "canceled" : "failed",
      evidenceSummary: boundedEvidenceSummary(error instanceof Error ? error.message : String(error)),
    });
    throw error;
  }

  await options.afterNode?.({
    ...lifecycleInput,
    outcome: terminalOutcomeForResult(execution.result),
    evidenceSummary: evidenceSummaryForResult(execution.result),
  });
  observeNodeDiagnostic(options, execution.node, "terminal", execution.result.runResult,
    terminalOutcomeForResult(execution.result));
  return execution;
}

const SOCIETY_NODE_EVIDENCE_SUMMARY_MAX_CHARS = 1_200;

function boundedEvidenceSummary(value: string): string {
  const compact = value.replace(/\s+/g, " ").trim();
  if (compact.length <= SOCIETY_NODE_EVIDENCE_SUMMARY_MAX_CHARS) return compact;
  return `${compact.slice(0, SOCIETY_NODE_EVIDENCE_SUMMARY_MAX_CHARS - 3)}...`;
}

function evidenceSummaryForResult(result: NodeResult): string {
  const artifact = boundedEvidenceSummary(result.mergedArtifact);
  return artifact.length > 0
    ? boundedEvidenceSummary(`${result.terminationReason}: ${artifact}`)
    : boundedEvidenceSummary(result.terminationReason);
}

function terminalOutcomeForResult(result: NodeResult): SocietyNodeTerminalOutcome {
  if (result.succeeded) return "succeeded";
  const reason = result.terminationReason.trim().toLowerCase();
  return /^(?:terminated:\s*)?(?:canceled|cancelled|aborted)(?:$|[:\s])/.test(reason)
    ? "canceled"
    : "failed";
}

function cancellationOutcomeForError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { readonly name?: unknown; readonly code?: unknown };
  return candidate.name === "AbortError"
    || candidate.code === "ABORT_ERR"
    || candidate.code === "task_canceled";
}

function societyTreeAbortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const error = new Error(
    reason instanceof Error
      ? reason.message
      : typeof reason === "string" && reason.length > 0
        ? reason
        : "Society tree run aborted."
  );
  error.name = "AbortError";
  return error;
}

function throwIfSocietyTreeAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw societyTreeAbortError(signal);
}

async function executeNodeTree(
  node: SocietyNode,
  candidates: readonly SocietyCandidate[],
  policy: {
    readonly quorum?: number;
    readonly tenantId?: string;
  },
  options: RunSocietyTreeOptions,
  currentDepth: number
): Promise<{ node: SocietyNode; result: NodeResult }> {
  const clock = options.clock ?? Date.now;
  const nowIsoFn = options.nowIso ?? (() => new Date(clock()).toISOString());
  const idGen = options.idGen ?? (() => createId("node"));
  const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY; // unset: the charters' depthRemaining bounds the recursion
  const signal = options.signal ?? options.runtimeOptions?.signal;
  // A held swarm admits no new node: it waits here until release, then the deadline and abort checks below apply.
  await awaitSwarmRelease(options);
  if (treeDeadlineReason(options) === undefined) throwIfSocietyTreeAborted(signal);
  const entryBlockReason = treeWorkBlockReason(options);
  if (entryBlockReason !== undefined) return blockedNodeExecution(node, options, entryBlockReason);

  // Recursion guard (belt-and-suspenders beyond depthRemaining)
  if (currentDepth > maxDepth) {
    const escalationMove = escalateUp(
      node.manager.endpoint,
      node.charter.parentEscalation ?? { id: "root" },
      `maxDepth exceeded at depth ${currentDepth}`,
      nowIsoFn
    );

    recordTreeEvent(options, {
      kind: "agent.negotiation.updated" as SocietyTreeEventKind,
      nodeId: node.id,
      metadata: {
        escalationReason: "maxDepth",
        escalationMoveId: escalationMove.id,
      } as JsonObject,
    });

    const failResult: NodeResult = {
      mergedArtifact: "",
      runResult: buildBlockedRunResult(
        node.id,
        node.charter.goal,
        `maxDepth exceeded at depth ${currentDepth}`,
        nowIsoFn,
        idGen
      ),
      subResults: new Map(),
      succeeded: false,
      terminationReason: `maxDepth exceeded at depth ${currentDepth}`,
      failedChildren: [],
      usage: emptySocietyTreeNodeUsage(node.charter.budget.tokens),
    };
    return {
      node: { ...node, status: "escalated", result: failResult },
      result: failResult,
    };
  }

  // A template pool is not an assigned team. Width alone cannot invent a valid
  // partition of the goal or its criteria; only explicit/struggle-derived charters run.
  const spanOfControl = treeSpanLimit(options);
  const currentNode = node;
  // This node's entry in the tree's token ledger: its calls and its children's are charged to it and its ancestors.
  const tokenBudget = societyTreeNodeBudget(options, node.id, node.parentId, node.charter.budget.tokens);

  // Run sub-societies depth-first BEFORE executing this node's own runSociety
  const subResults = new Map<string, NodeResult>();
  let updatedNode = currentNode;

  // PARALLEL SUB-SOCIETIES (the "teams work concurrently like a human team on one shared project" model):
  // sub-societies run CONCURRENTLY (they share the container + the mesh and coordinate via it — announce-
  // before-edit — instead of serializing). Each runNodeTree manages its OWN internal state; the only shared
  // surfaces are the traceSink (append-only log), the mesh bus (designed for concurrent messaging) and the
  // workspace (coordinated by the agents). We run them with Promise.all, then MERGE results sequentially
  // (the merge mutates subResults/updatedNode with no concurrency, so it is race-free).
  const activeSubs = pendingChildSocieties(currentNode);
  if (activeSubs.length > spanOfControl) {
    throw new RangeError("Society tree child phase exceeds spanOfControl.");
  }
  for (const subSociety of activeSubs) {
    const delegateTask = delegateDown(
      updatedNode.manager.endpoint,
      { id: subSociety.id },
      subSociety.charter,
      undefined,
      nowIsoFn
    );
    recordTreeEvent(options, {
      kind: "agent.task.delegated" as SocietyTreeEventKind,
      nodeId: subSociety.id,
      metadata: {
        fromId: updatedNode.manager.endpoint.id,
        taskId: delegateTask.id,
        depthRemaining: subSociety.charter.budget.depthRemaining,
      } as JsonObject,
    });
  }
  const finishedSubs = await Promise.all(
    activeSubs.map((subSociety) => runNodeTree(subSociety, candidates, policy, options, currentDepth + 1))
  );
  for (let i = 0; i < activeSubs.length; i++) {
    const subSociety = activeSubs[i]!;
    const { node: finishedSub, result: subResult } = finishedSubs[i]!;
    subResults.set(subSociety.id, subResult);
    // contract the sub-society if dissolved/failed
    if (finishedSub.status === "dissolved" || !subResult.succeeded) {
      updatedNode = contract(updatedNode, subSociety.id, options);
    } else {
      // Replace sub-society in the tree with its finished version
      updatedNode = {
        ...updatedNode,
        subSocieties: updatedNode.subSocieties.map((s) =>
          s.id === finishedSub.id ? finishedSub : s
        ),
      };
    }
  }
  // Delegated children that failed (F-TREE-03): they make this node partial unless something covers them.
  const childPolicy = resolveSocietyTreeChildPolicy(options.childPolicy);
  let failedChildren = failedDelegatedChildren(activeSubs.map((child, i) => ({
    id: child.id, goal: child.charter.goal, status: finishedSubs[i]!.node.status,
    succeeded: finishedSubs[i]!.result.succeeded, terminationReason: finishedSubs[i]!.result.terminationReason,
  })));
  const failedChildInputs = (): { failedChildren?: SocietyTreeFailedChildInput[] } => {
    const open = uncoveredChildren(failedChildren);
    return open.length > 0 ? { failedChildren: open.map(({ nodeId, goal, outcome, terminationReason }) => ({ nodeId, goal, outcome, terminationReason })) } : {};
  };

  // Now execute this node's own runSociety (the flat base unit)
  const configuredMemberLifecycle = options.runtimeOptions?.memberTaskLifecycle;
  const controlState = options.control === undefined ? undefined : controlStateFor(options.control);
  let memberLifecycleFailure: { readonly error: unknown } | undefined;
  /** This node's member task ids by subtask, learned at each task's boundary (only with a control handle). */
  const controlTaskIds = new Map<string, string>();
  const memberTaskControl = controlState === undefined ? undefined : {
    register: (input: SocietyMemberTaskLifecycleInput, abort: (reason?: unknown) => void): void => {
      controlState.tasks.set(input.taskId, input);
      controlState.aborters.set(input.taskId, abort);
      const reason = controlState.stopReasons.get(laneOf(input));
      if (reason !== undefined) abort(controlAbortError(reason));
    },
    unregister: (input: SocietyMemberTaskLifecycleInput): void => {
      controlState.aborters.delete(input.taskId);
    },
    abandoned: (input: SocietyMemberTaskLifecycleInput): void => {
      controlState.abandoned.add(input.taskId);
      controlState.emit?.("abandoned", "member", input.taskId, "member ignored abort");
    },
  };
  const hasMemberLifecycle = configuredMemberLifecycle?.beforeTask !== undefined
    || configuredMemberLifecycle?.afterTask !== undefined
    || options.beforeMemberTask !== undefined
    || options.afterMemberTask !== undefined
    || controlState !== undefined;
  const memberTaskLifecycle: SocietyRuntimeOptions["memberTaskLifecycle"] = hasMemberLifecycle
    ? {
        runId: eventStateFor(options).runId,
        nodeId: updatedNode.id,
        depth: currentDepth,
        ...(configuredMemberLifecycle?.beforeTask !== undefined || options.beforeMemberTask !== undefined || controlState !== undefined
          ? {
              beforeTask: async (input: SocietyMemberTaskLifecycleInput): Promise<void> => {
                try {
                  if (controlState !== undefined) {
                    controlTaskIds.set(input.subtaskId, input.taskId);
                    await awaitSocietyTreeControlBoundary(controlState, input, signal);
                  }
                  await configuredMemberLifecycle?.beforeTask?.(input);
                  await options.beforeMemberTask?.(input);
                } catch (error) {
                  memberLifecycleFailure ??= { error };
                  throw error;
                }
              },
            }
          : {}),
        ...(configuredMemberLifecycle?.afterTask !== undefined || options.afterMemberTask !== undefined || controlState !== undefined
          ? {
              afterTask: async (input: SocietyMemberTaskTerminalLifecycleInput): Promise<void> => {
                try {
                  await configuredMemberLifecycle?.afterTask?.(input);
                  await options.afterMemberTask?.(input);
                } catch (error) {
                  memberLifecycleFailure ??= { error };
                  throw error;
                } finally {
                  if (controlState !== undefined) {
                    // The runtime emitted `abandoned` when its bounded abort drain expired; otherwise a task of a
                    // stopped member settles as stopped. The member stays stopped, so its later tasks abort too.
                    if (!controlState.abandoned.delete(input.taskId)) {
                      const reason = controlState.stopReasons.get(laneOf(input));
                      if (reason !== undefined) controlState.emit?.("stopped", "member", input.taskId, reason);
                    }
                  }
                }
              },
            }
          : {}),
      }
    : undefined;
  // No injected bidder: leave it to runSociety, which bids with the node's own model or the capability scorer.
  // Only the root asks the model to bid (one call per role); a helper node's bids stay local so a 25-node tree
  // does not multiply its model calls by the roster size.
  const nodeEmergenceProvider = options.runtimeOptions?.emergenceProvider ?? (currentDepth > 0 ? createCapabilityScorerProvider() : undefined);
  const runtimeOptions: SocietyRuntimeOptions = {
    ...options.runtimeOptions, ...(options.nodeWorkDirectory !== undefined ? await nodeWorkDirectoryOf(options, updatedNode, currentDepth) : {}),
    successCriteria: updatedNode.charter.successCriteria,
    ...nodeRoleOptions(options, updatedNode.id),
    getWorkBlockReason: () => treeWorkBlockReason(options) ?? tokenBudget?.blockReason(),
    termination: {
      ...options.runtimeOptions?.termination,
      maxWallClockMs: Math.min(options.runtimeOptions?.termination?.maxWallClockMs ?? Infinity,
        Math.max(0, (treeExecutionBudgets.get(options)?.deadlineAtMs ?? Infinity) - clock())),
      // The charter's step budget is the node's subtask-run cap (never raised above the caller's own cap).
      maxSubtaskRuns: charterSubtaskRunCap(updatedNode.charter, options.runtimeOptions?.termination?.maxSubtaskRuns),
    },
    ...(subResults.size > 0 ? {
      childHandoffs: activeSubs.map((child) => {
        const result = subResults.get(child.id)!;
        return {
          runId: eventStateFor(options).runId,
          nodeId: child.id,
          goal: child.charter.goal,
          successCriteria: child.charter.successCriteria,
          runStatus: result.runResult.status,
          succeeded: result.succeeded,
          terminationReason: result.terminationReason,
          artifact: result.mergedArtifact,
        };
      }),
    } : {}),
    // Every model call is counted on the tree ledger (society-tree-budget.ts). The tree's own capability scorer is
    // not a model and is not counted.
    ...(nodeEmergenceProvider !== undefined
      ? { emergenceProvider: options.runtimeOptions?.emergenceProvider !== undefined ? tokenBudgetedModelProvider(nodeEmergenceProvider, tokenBudget) : nodeEmergenceProvider }
      : {}),
    ...(options.runtimeOptions?.workerProvider !== undefined
      ? { workerProvider: tokenBudgetedModelProvider(options.runtimeOptions.workerProvider, tokenBudget) }
      : {}),
    ...(options.runtimeOptions?.decompositionProvider !== undefined
      ? { decompositionProvider: tokenBudgetedModelProvider(options.runtimeOptions.decompositionProvider, tokenBudget) }
      : {}),
    clock,
    nowIso: nowIsoFn,
    idGen,
    ...(signal !== undefined ? { signal } : {}),
    ...(memberTaskLifecycle !== undefined ? { memberTaskLifecycle } : {}),
    ...(memberTaskControl !== undefined ? { memberTaskControl } : {}),
  };

  let runResult: SocietyRunResult;
  let escalated = false;
  let escalationReason = "";
  const progress = createSocietyProgressCoalescer((event) => forwardMemberEvent(options, updatedNode.id, event, controlTaskIds.get(event.subtaskId)));

  try {
    // A node whose chain already spent its tokens (a sibling, a child or an ancestor spent them) starts nothing.
    const blockReason = treeWorkBlockReason(options) ?? tokenBudget.blockReason();
    runResult = blockReason !== undefined
      ? buildBlockedRunResult(updatedNode.id, updatedNode.charter.goal, blockReason, nowIsoFn, idGen)
      : await runSociety(
      updatedNode.charter.goal,
      candidates,
      {
        societyId: updatedNode.id,
        ...(policy.quorum !== undefined ? { quorum: policy.quorum } : {}),
        ...(policy.tenantId !== undefined ? { tenantId: policy.tenantId } : {}),
      },
      // Inject the per-agent live stream → tagged to this node id → through the trailing-edge coalescer.
      { ...runtimeOptions, onMemberEvent: (e) => progress.push(e), ...swarmRunGate(options) }
    );
    // A short stream can end before the timer fires. Never let its final delta disappear from the replayable stream.
    progress.flush();
  } catch (err) {
    // Flush on failure too, then let the existing journal failure path decide whether to reject the run.
    progress.flush();
    // Member lifecycle boundaries are durability barriers, not ordinary society execution failures.
    // Preserve the original adapter rejection instead of translating it into a soft escalation result.
    if (memberLifecycleFailure !== undefined) throw memberLifecycleFailure.error;
    if (err instanceof ManagedSocietyMemberModelDenied) throw err;
    if (cancellationOutcomeForError(err) && treeDeadlineReason(options) === undefined) throw err;
    // runSociety treats member-event consumers as observational and swallows their throws. Re-surface a
    // latched journal error before translating ordinary society failures into an escalation result.
    throwIfJournalFailed(options);
    // formSociety blocked or other hard error → escalate-up. A call refused by the token ledger is a spent budget.
    const spentTokens = isSocietyTokenBudgetStop(err) ? tokenBudget.blockReason() : undefined;
    escalationReason = treeDeadlineReason(options) ?? spentTokens ?? (err instanceof Error ? err.message : String(err));
    escalated = treeDeadlineReason(options) === undefined && spentTokens === undefined;

    const escalationMove = escalateUp(
      updatedNode.manager.endpoint,
      updatedNode.charter.parentEscalation ?? { id: "root" },
      escalationReason,
      nowIsoFn
    );
    recordTreeEvent(options, {
      kind: "agent.negotiation.updated" as SocietyTreeEventKind,
      nodeId: updatedNode.id,
      metadata: {
        escalationReason,
        kind: "escalate",
        escalationMoveId: escalationMove.id,
      } as JsonObject,
    });

    // Only our own deadline may consume the runtime's authoritative abort snapshot.
    // User cancellation and failed durability barriers still reject above. The
    // snapshot includes settled evidence but is never a completed society result.
    const settledBeforeDeadline = treeDeadlineReason(options) !== undefined ? getAbortedSocietyRunResult(err, updatedNode.id) : undefined;
    runResult = settledBeforeDeadline ?? buildBlockedRunResult(
      updatedNode.id,
      updatedNode.charter.goal,
      escalationReason,
      nowIsoFn,
      idGen
    );
  }
  throwIfJournalFailed(options);

  observeNodeDiagnostic(options, updatedNode, "members-settled", runResult);
  updatedNode = withAssignedTopology(updatedNode, runResult);

  // NOTE: a previous "authority breach detection" here escalated whenever NONE of the goal's words
  // literally appeared in charter.authorityScope (a bag-of-words match). That is not authority
  // reasoning — it escalated valid goals to nobody and returned zero output (observed live: the root
  // goal "Build a module…" shares no exact word with ["plan","implement","test",…] so it always
  // escalated). Real escalation already fires for genuine inability: runSociety THROWS (formSociety
  // blocked / required role unfilled) in the catch above. A merely "failed" runResult (some subtasks
  // failed) is reported honestly as a failed node + rolled-up partial artifact, NOT a fake escalation.

  // ORGANIC GROW-ON-STRUGGLE (the Struggle-Gated Growth Law): if this node did NOT fully succeed and it
  // still has recursion budget, decide FROM REAL STRUGGLE SIGNALS whether to grow — and if so, spawn a
  // focused sub-society to tackle the unmet goal (it tried, got stuck, calls in a sub-team). decideGrowth
  // is the research-grounded gate (requisite-variety trigger + Coasean marginal-value + Brooks/Dunbar
  // bound); growth fires on NEED, never a mechanical count. Default-safe: when the node succeeded or has
  // no depth, no growth fires and behavior is unchanged.
  // INDEPENDENT VERIFICATION (the confident-wrong fix): runSociety's "completed" only means the worker
  // PRODUCED output — not that it's correct. An injected verifyNode independently judges the node's
  // deliverable; a FAILED verification is a struggle signal (even when status === "completed"), so the
  // society GROWS a verifier sub-society instead of declaring a wrong answer done.
  const ownArtifactSoFar = [runResult.mergedArtifact, ...[...subResults.values()].map((r) => r.mergedArtifact)]
    .filter((a) => a.length > 0)
    .join("\n---\n");
  let verifiedOk = true;
  let verifyReason: string | undefined;
  if (options.verifyNode !== undefined && !escalated) {
    const verification = await verifyNodeArtifact(options, {
      goal: updatedNode.charter.goal,
      artifact: ownArtifactSoFar,
      nodeId: updatedNode.id,
      depthRemaining: updatedNode.charter.budget.depthRemaining,
      ...failedChildInputs(),
    }, "node-output");
    verifiedOk = verification.ok;
    verifyReason = verification.reason;
    failedChildren = coverFailedChildren(failedChildren, verifiedCoverIds(verification), { coveredBy: "verifyNode" });
  }

  let grownChildSucceeded = false;
  // A node grows a helper only with budget left: steps above 0 and its token budget (if any) not spent.
  if (treeWorkBlockReason(options) === undefined && tokenBudget?.blockReason() === undefined && !escalated
    && updatedNode.charter.budget.steps > 0 && (runResult.status !== "completed" || !verifiedOk)
    && updatedNode.charter.budget.depthRemaining > 0) {
    const meshDelivered = options.runtimeOptions?.meshBus?.stats().delivered ?? 0;
    const maxStallRounds = options.runtimeOptions?.termination?.maxStallRounds ?? 3;
    const redelegated = runResult.redelegatedSubtaskIds.length;
    // A non-completed OR unverified node IS struggling — surface it as a failure class so the
    // requisite-variety trigger fires. decideGrowth still bounds the response: fission at the span
    // ceiling, depth cap on recursion, Coasean gate on peers.
    const failClassCounts = new Map<string, number>();
    if (redelegated > 0) failClassCounts.set("redelegated-incomplete", redelegated);
    if (runResult.status === "failed") failClassCounts.set("goal-unmet", Math.max(1, maxStallRounds));
    else if (runResult.status === "partial") failClassCounts.set("partial-coverage", 1);
    if (!verifiedOk) failClassCounts.set("verification-failed", 1);
    // Derive the requisite-variety signals from what the run actually produced: the incomplete
    // frontier's dependency clusters + chain, roles that failed after redelegation, and members
    // that repeatedly solved a role. decideGrowth still bounds the response.
    const derivedGrowth = deriveGrowthSignals({
      trace: runResult.trace,
      redelegatedSubtaskIds: runResult.redelegatedSubtaskIds,
    });
    const growthSignals: GrowthSignals = {
      // a 'failed' node is fully stalled; an unverified-but-completed node made progress but is wrong.
      stallCount: runResult.status === "failed" ? maxStallRounds : 1,
      maxStallRounds,
      failClassCounts,
      repeatFailThreshold: 1,
      uncoveredCapabilities: derivedGrowth.uncoveredCapabilities,
      // A failed verification is the highest-value growth lever (add-verifier, MAST): route it explicitly.
      ...(!verifiedOk ? { verificationFailedSubtaskId: updatedNode.id } : {}),
      independentClusters: derivedGrowth.independentClusters,
      maxDepLen: derivedGrowth.maxDepLen,
      ...(derivedGrowth.recurringSelfSolved !== undefined ? { recurringSelfSolved: derivedGrowth.recurringSelfSolved } : {}),
      meshDelivered,
      verifiedProgressDelta: runResult.status === "completed" ? 1 : 0,
      totalSpan: updatedNode.base.members.length,
      spanOfControl: flatRoleLimit(options),
      depthRemaining: updatedNode.charter.budget.depthRemaining,
      expectedValueGain: 1,
      coordWeight: 0.5,
    };
    const growth = decideGrowth(growthSignals);
    if (growth.kind !== "none") {
      const struggleNote = verifiedOk ? `${growth.kind}: ${growth.reason}` : `verification failed: ${(verifyReason ?? "incomplete/incorrect").slice(0, 160)}`;
      // Under childPolicy "all" the helper is chartered for the failed children by name, so its success covers them.
      const namedChildren = childPolicy === "all" ? uncoveredChildren(failedChildren) : [];
      // A grown specialist (EMG-07): a role for the unmet work, bid from the full pool (outsiders first), and a
      // sub-goal that is the unmet part, not the whole goal.
      const specialistModel = runtimeOptions.workerProvider ?? (runtimeOptions.decompositionProvider?.id === "mock-decomposition-provider"
        ? undefined
        : runtimeOptions.decompositionProvider);
      // Name the role only when a helper can be added at all (expandNode's own bounds: depth left, a candidate,
      // span); otherwise the naming call would buy nothing.
      const helperCanGrow = updatedNode.charter.budget.depthRemaining - 1 > 0 && candidates.length > 0 &&
        pendingChildSocieties(updatedNode).length < treeSpanLimit(options);
      const specialist = growth.kind === "add-specialist" && helperCanGrow
        ? await onTreeStep(options, signal, () => planGrownSpecialist({
          goal: updatedNode.charter.goal,
          runResult,
          ...(verifyReason !== undefined && !verifiedOk ? { verifyReason } : {}),
          capability: growth.capability,
          candidates,
          ...(specialistModel !== undefined ? { model: specialistModel } : {}),
          ...(options.runtimeOptions?.roleBiddingTimeoutMs !== undefined ? { timeoutMs: options.runtimeOptions.roleBiddingTimeoutMs } : {}),
          ...(signal !== undefined ? { signal } : {}),
        }))
        : undefined;
      const helpCandidates = specialist?.pool ?? candidates;
      // The helper is never wider than its parent: half its steps, rounded up; half its tokens,
      // clipped to what the parent has left after the naming call (none left, or a stopped run: no helper); the tree's one
      // deadline; the parent's runtime options (tools, approval, tenant, shared memory) and its authorityScope.
      const helperTokens = specialist === null ? 0 : helperTokenBudget(updatedNode.charter.budget.tokens, tokenBudget);
      const helpCharter: Charter = {
        goal: (specialist?.subGoal ?? `Resolve the unmet goal (the team struggled — ${struggleNote}): ${updatedNode.charter.goal}`)
          + (namedChildren.length > 0 ? ` ${failedChildrenCharterNote(namedChildren)}` : ""),
        successCriteria: updatedNode.charter.successCriteria,
        budget: {
          steps: Math.max(1, Math.ceil(updatedNode.charter.budget.steps / 2)),
          ...(helperTokens !== undefined ? { tokens: helperTokens } : {}),
          depthRemaining: updatedNode.charter.budget.depthRemaining - 1,
        },
        authorityScope: updatedNode.charter.authorityScope,
        parentEscalation: updatedNode.manager.endpoint,
      };
      const helpChild = helperTokens === 0 ? null : expandNode(updatedNode, helpCharter, helpCandidates, options, {
        growth: growth.kind,
        reason: growth.reason,
        trigger: "grow-on-struggle",
        ...(specialist
          ? {
              specialistRole: specialist.role.name,
              specialistRoleDescription: specialist.role.description,
              specialistRoleSource: specialist.roleSource,
              ...(specialist.roleFallbackReason !== undefined ? { specialistRoleFallbackReason: specialist.roleFallbackReason } : {}),
              outsiderIds: [...specialist.outsiderIds],
            }
          : {}),
      });
      if (helpChild !== null) {
        if (specialist) {
          const roles = grownSpecialistRoles.get(options) ?? new Map<string, SocietyRole>();
          roles.set(helpChild.id, specialist.role);
          grownSpecialistRoles.set(options, roles);
        }
        updatedNode = addSubSociety(updatedNode, helpChild);
        const delegateTask = delegateDown(updatedNode.manager.endpoint, { id: helpChild.id }, helpCharter, undefined, nowIsoFn);
        recordTreeEvent(options, {
          kind: "agent.task.delegated" as SocietyTreeEventKind,
          nodeId: helpChild.id,
          metadata: { fromId: updatedNode.manager.endpoint.id, taskId: delegateTask.id, trigger: "grow-on-struggle" } as JsonObject,
        });
        const { node: finishedHelp, result: helpResult } = await runNodeTree(helpChild, helpCandidates, policy, options, currentDepth + 1);
        subResults.set(helpChild.id, helpResult);
        grownChildSucceeded = helpResult.succeeded;
        if (growth.kind === "add-specialist" && options.specialistAdmission !== undefined) {
          let admission: SpecialistAdmissionResult;
          try {
            admission = await awaitTreeWork(options, () => admitGrownSpecialist(options.specialistAdmission!, {
              ...(signal !== undefined ? { signal } : {}),
              helperNodeId: helpChild.id,
              parentNodeId: updatedNode.id,
              capability: growth.capability,
              ...(growth.failClass !== undefined ? { failClass: growth.failClass } : {}),
              ...(specialist ? { role: specialist.role.name, roleDescription: specialist.role.description } : {}),
              seatedCandidateIds: seatedMemberIds(helpResult.runResult),
              reason: growth.reason,
              goal: updatedNode.charter.goal,
              artifact: helpResult.mergedArtifact,
            }, updatedNode.manager.endpoint.id, updatedNode.id), (reason) => skippedTreeStep(options, signal, { admitted: false, reason: `refused: ${reason}` }));
          } catch (error) {
            if (treeDeadlineReason(options) === undefined) throw error;
            admission = { admitted: false, reason: `refused: ${treeDeadlineReason(options)}` };
          }
          recordTreeEvent(options, {
            kind: (admission.admitted ? "agent.society.expanded" : "agent.society.contracted") as SocietyTreeEventKind,
            nodeId: helpChild.id,
            metadata: {
              trigger: "specialist-admission",
              admitted: admission.admitted,
              reason: admission.reason,
              seatedCandidateIds: seatedMemberIds(helpResult.runResult),
              ...(admission.decision !== undefined ? { decisionId: admission.decision.id } : {}),
            } as JsonObject,
          });
          if (!admission.admitted) {
            // An unproven specialist's work is not kept: it neither joins the roll-up nor rescues the node.
            subResults.delete(helpChild.id);
            grownChildSucceeded = false;
            updatedNode = {
              ...updatedNode,
              subSocieties: updatedNode.subSocieties.filter((child) => child.id !== helpChild.id),
              members: updatedNode.members.filter((member) => member.endpoint.id !== helpChild.id),
            };
          }
        }
        updatedNode = {
          ...updatedNode,
          subSocieties: updatedNode.subSocieties.map((sub) => (sub.id === finishedHelp.id ? finishedHelp : sub)),
        };
        if (grownChildSucceeded) {
          failedChildren = coverFailedChildren(failedChildren, new Set(namedChildren.map((child) => child.nodeId)), { coveredBy: "helper", coveredByNodeId: helpChild.id });
        }
      }
    }
  }

  // Roll-up: merge sub-society artifacts into this node's merged artifact
  const subArtifacts = [...subResults.values()]
    .map((r) => r.mergedArtifact)
    .filter((a) => a.length > 0);

  const combinedArtifact = [runResult.mergedArtifact, ...subArtifacts]
    .filter((a) => a.length > 0)
    .join("\n---\n");

  let finalJoinVerifiedOk = true;
  if (options.verifyNode !== undefined && subArtifacts.length > 0) {
    const finalVerification = await verifyNodeArtifact(options, {
      goal: updatedNode.charter.goal,
      artifact: combinedArtifact,
      nodeId: updatedNode.id,
      depthRemaining: updatedNode.charter.budget.depthRemaining,
      ...failedChildInputs(),
    }, "post-merge");
    finalJoinVerifiedOk = finalVerification.ok;
    failedChildren = coverFailedChildren(failedChildren, verifiedCoverIds(finalVerification), { coveredBy: "verifyNode" });
  }

  // Determine success from the REAL runSociety status (all subtasks reached 'done' ⇒ 'completed'),
  // NOT a bag-of-words presence check of the success criteria's first words in the artifact (which
  // was theater — it could pass on junk output and fail on correct output that paraphrased the goal).
  // A node SUCCEEDS only if its own verified output completed OR a grown helper succeeded, and any
  // parent/child artifact join independently passed verification. A helper cannot bless a bad merge.
  const ownSucceeded = treeDeadlineReason(options) === undefined && !escalated
    && finalJoinVerifiedOk
    && ((runResult.status === "completed" && verifiedOk) || grownChildSucceeded);
  // Under childPolicy "all" an uncovered failed delegated child makes the node partial (F-TREE-03).
  const openChildren = childPolicy === "all" ? uncoveredChildren(failedChildren) : [];
  const succeeded = ownSucceeded && openChildren.length === 0;

  const terminalBlockReason = treeDeadlineReason(options) ?? (succeeded ? undefined : treeWorkBlockReason(options));
  const terminationReason = terminalBlockReason !== undefined
    ? `terminated: ${terminalBlockReason}`
    : escalated
    ? `escalated: ${escalationReason}`
    : runResult.terminatedBy !== undefined
      ? `terminated: ${runResult.terminatedBy}`
      : succeeded
        ? "succeeded"
        : ownSucceeded
          ? partialTerminationReason(openChildren, activeSubs.length)
          : "failed";

  const nodeResult: NodeResult = {
    mergedArtifact: combinedArtifact,
    runResult,
    subResults,
    succeeded,
    terminationReason,
    failedChildren,
    usage: tokenBudget.usage(),
  };

  const finalStatus: SocietyNodeStatus = escalated
    ? "escalated"
    : succeeded
      ? "returning"
      : "dissolved";

  const finalNode: SocietyNode = {
    ...withAssignedTopology(updatedNode, runResult),
    status: finalStatus,
    result: nodeResult,
  };

  return { node: finalNode, result: nodeResult };
}

/**
 * A node's subtask-run cap: its charter's `budget.steps`, bounded by the caller's own `maxSubtaskRuns`, or by
 * the runtime's default cap when the caller sets none.
 */
function charterSubtaskRunCap(charter: Charter, configured: number | undefined): number {
  return Math.min(charter.budget.steps, configured ?? DEFAULT_SOCIETY_MAX_SUBTASK_RUNS);
}

function validateCharterBudget(charter: Charter): void {
  for (const field of ["steps", "tokens", "depthRemaining"] as const) {
    const value = charter.budget[field];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new RangeError(`Society charter budget.${field} must be a non-negative safe integer.`);
    }
  }
}

// ---------------------------------------------------------------------------
// runSocietyTree — the public entry point (mirrors runAgent/runSociety ergonomics)
// ---------------------------------------------------------------------------

/**
 * The result of `runSocietyTree`: the root node and its rolled-up result, the root's interaction trace,
 * every event in order, tree metrics, and mesh traffic when the mesh was on.
 */
export interface SocietyTreeResult {
  /** Always `OMEGA_SOCIETY_TREE_PROTOCOL`. */
  readonly protocol: typeof OMEGA_SOCIETY_TREE_PROTOCOL;
  /** Stable identity shared by this result and every event in `events`. */
  readonly runId: string;
  /** Complete, sequence-ordered event snapshot across the root and every sub-society. */
  readonly events: readonly SocietyTreeStreamEvent[];
  /** The fully-executed root SocietyNode. */
  readonly rootNode: SocietyNode;
  /** The rolled-up NodeResult from the root. */
  readonly rootResult: NodeResult;
  /**
   * The flat interaction trace from the root node's runSociety.
   * Sub-society traces live in rootResult.subResults[*].runResult.trace.
   */
  readonly trace: SocietyRunResult["trace"];
  /** The model calls and tokens of the whole tree: the root's `usage` (its `subtree*` fields cover every node). */
  readonly usage: SocietyTreeNodeUsage;
  /**
   * The tree that RAN, counted from the `agent.society.expanded` events: a run that grew 24 helpers three levels
   * deep reports 25 nodes and depth 3 whether or not the settled children were contracted away afterwards.
   */
  readonly metrics: {
    readonly totalNodes: number;
    readonly maxDepthReached: number;
    readonly totalEscalations: number;
  };
  /**
   * The shape of `rootNode` when the run ended. Settled children are contracted out of it, so this can be far
   * smaller than `metrics` (a succeeded 25-node run leaves 1 node at depth 0).
   */
  readonly contractedMetrics: {
    readonly totalNodes: number;
    readonly maxDepthReached: number;
  };
  /**
   * Present when a default budget, not one the caller set, ended the tree: today a default
   * `maxWallClockMs` (`code: "termination-default"`, `guard: "maxWallClockMs"`).
   */
  readonly terminationDiagnostics?: readonly SocietyTerminationDiagnostic[];
  /**
   * Open-mesh cross-node traffic (present only when options.mesh.enabled). A message goes only to a member
   * seated in another node with a lane still to run; `read` counts the ones a lane's input contained and
   * `unread` the ones no lane read (for example, the recipient's node stopped before that lane).
   */
  readonly mesh?: {
    readonly stats: {
      readonly delivered: number;
      readonly blocked: number;
      readonly crossNode: number;
      readonly read: number;
      readonly unread: number;
    };
    readonly log: JsonObject;
  };
}

/**
 * runSocietyTree — execute a holonic multi-society tree depth-first.
 *
 * Each node runs `runSociety` as its base unit; sub-society SocietyRunResults
 * roll up into the parent NodeResult. Recursion is bounded by
 * Charter.budget.depthRemaining (decremented on delegate-down) and maxDepth.
 *
 * Zero-spend determinism: inject mock providers via runtimeOptions.
 *
 * @param rootCharter  - The root mandate.
 * @param candidates   - Candidate agents (pool shared across all nodes).
 * @param policy       - Society policy (quorum, tenantId, societyId).
 * @param options      - Clock/idGen/spanOfControl/maxDepth/event sinks.
 *
 * @returns The tree result. `rootResult.succeeded` and `rootResult.mergedArtifact` carry the outcome;
 * `rootResult.failedChildren` lists the seeded teams that failed, and `usage` the model calls and tokens.
 * @throws RangeError - When `maxWallClockMs` is not an integer from 0 to 2147483647, when `childPolicy`
 * is not `"all"` or `"best-effort"`, or when the declared roles, the survival capacity or
 * `initialSubSocietyCharters` exceed the tree's width limits.
 * @throws TypeError - When a supplied `policy.societyId` is not a non-empty string.
 * @throws Error - Whatever a `beforeNode`, `afterNode`, `beforeMemberTask` or `afterMemberTask` hook or
 * the `journal` throws; these hooks are load-bearing and stop the run.
 *
 * @example
 * ```ts
 * import { runSocietyTree } from "@omega/core";
 *
 * const result = await runSocietyTree(
 *   { goal: "Choose a vendor", successCriteria: ["a recommendation"],
 *     budget: { steps: 8, depthRemaining: 2 }, authorityScope: ["recommend"] },
 *   candidates,
 *   { societyId: "vendor-choice" },
 *   { initialSubSocietyCharters: vendorCharters, runtimeOptions: { decompositionProvider: planner, workerProvider: model } }
 * );
 * console.log(result.metrics.totalNodes, result.rootResult.mergedArtifact);
 * ```
 * Recipe 49 (`examples/cookbook/49-society-tree-and-elastic-workers`) runs a tree keyless.
 */
export async function runSocietyTree(
  rootCharter: Charter,
  candidates: readonly SocietyCandidate[],
  policy: {
    readonly quorum?: number;
    readonly tenantId?: string;
    readonly societyId?: string;
  } = {},
  options: RunSocietyTreeOptions = {}
): Promise<SocietyTreeResult> {
  if (societyRunStartsInsideTurn(options, options.runtimeOptions?.runLimiter)) return runSocietyTree(rootCharter, candidates, policy, inheritedSocietyTreeOptions(options)); const pin = currentManagedMemberTaskPin();
  if (pin === undefined) return runSocietyTreeImpl(rootCharter, candidates, policy, options);
  return pin.runRoot(() => {
    const snapshot = { ...options };
    if (snapshot.runtimeOptions !== undefined) {
      const runtimeOptions = { ...snapshot.runtimeOptions };
      assertManagedSocietyMemberRoute(pin, runtimeOptions);
      return runSocietyTreeImpl(rootCharter, candidates, policy, { ...snapshot, runtimeOptions });
    }
    return runSocietyTreeImpl(rootCharter, candidates, policy, snapshot);
  });
}

async function runSocietyTreeImpl(
  rootCharter: Charter,
  candidates: readonly SocietyCandidate[],
  policy: NonNullable<Parameters<typeof runSocietyTree>[2]>,
  options: RunSocietyTreeOptions
): Promise<SocietyTreeResult> {
  const clock = options.clock ?? Date.now;
  const nowIsoFn = options.nowIso ?? (() => new Date(clock()).toISOString());
  const idGen = options.idGen ?? (() => createId("node"));
  const signal = options.signal ?? options.runtimeOptions?.signal;
  throwIfSocietyTreeAborted(signal);

  validateCharterBudget(rootCharter);
  for (const child of options.initialSubSocietyCharters ?? []) validateCharterBudget(child);
  resolveSocietyTreeChildPolicy(options.childPolicy);
  if (options.runtimeOptions?.workerExecutor !== undefined
    && [rootCharter, ...(options.initialSubSocietyCharters ?? [])].some((charter) => charter.budget.tokens !== undefined)) {
    throw new RangeError(
      "Society charter budget.tokens cannot be enforced with a workerExecutor: the tree cannot count the model calls " +
      "it makes. Use a workerProvider, or bound the executor's own calls with a spend-budgeted provider."
    );
  }
  const configuredCap = options.runtimeOptions?.termination?.maxSubtaskRuns;
  if (configuredCap !== undefined && (!Number.isSafeInteger(configuredCap) || configuredCap < 0)) {
    throw new RangeError("Society termination.maxSubtaskRuns must be a non-negative safe integer.");
  }

  // When neither is set: 30 minutes with a worker (a 60 s tree could never give one member its 180 s
  // perSubtaskMs), else the flat runtime's placeholder default, 60 s scaled per debate call under "debate".
  const wallClockIsDefault = options.maxWallClockMs === undefined
    && options.runtimeOptions?.termination?.maxWallClockMs === undefined;
  const maxWallClockMs = options.maxWallClockMs ?? options.runtimeOptions?.termination?.maxWallClockMs
    ?? defaultSocietyMaxWallClockMs({
      ...(options.runtimeOptions?.assignmentPolicy !== undefined ? { assignmentPolicy: options.runtimeOptions.assignmentPolicy } : {}),
      ...(options.runtimeOptions?.debateFanOut !== undefined ? { debateFanOut: options.runtimeOptions.debateFanOut } : {}),
      ...(options.runtimeOptions?.debateRounds !== undefined ? { debateRounds: options.runtimeOptions.debateRounds } : {}),
      candidateCount: candidates.length,
      hasWorker: options.runtimeOptions?.workerProvider !== undefined || options.runtimeOptions?.workerExecutor !== undefined
    });
  if (!Number.isSafeInteger(maxWallClockMs) || maxWallClockMs < 0 || maxWallClockMs > 2_147_483_647) {
    throw new RangeError("Society tree maxWallClockMs must be an integer between 0 and 2147483647.");
  }
  const spanOfControl = treeSpanLimit(options);
  const maxFlatRoleSlots = flatRoleLimit(options);
  const flatLimitName = options.maxFlatRoleSlots === undefined ? "spanOfControl" : "maxFlatRoleSlots";
  // The default flat runtime has three role slots. Never truncate declared roles or the candidate
  // pool: only a limit the host set itself refuses them, before any provider work.
  if ((options.runtimeOptions?.roles?.length ?? 3) > maxFlatRoleSlots) {
    throw new RangeError("Society tree flat role phase exceeds maxFlatRoleSlots.");
  }
  const survival = options.runtimeOptions?.societyLearning?.survivalPressure;
  if (options.runtimeOptions?.societyLearning?.enabled !== false && survival !== undefined && survival !== false && survival.enabled !== false && survival.carryingCapacity !== undefined) {
    const capacity = Math.max(1, Math.floor(survival.carryingCapacity));
    if (!Number.isFinite(capacity) || capacity > maxFlatRoleSlots) {
      throw new RangeError(`Society tree enabled survival capacity exceeds ${flatLimitName} or is not finite.`);
    }
  }
  // A seed runs at min(its depth, the root's - 1). One with no depth left would be dropped by expand;
  // refuse it before any provider work rather than run the tree without the team the caller asked for.
  (options.initialSubSocietyCharters ?? []).forEach((child, index) => {
    if (Math.min(child.budget.depthRemaining, rootCharter.budget.depthRemaining - 1) <= 0) {
      throw new RangeError(
        `Society tree initialSubSocietyCharters[${index}] (${JSON.stringify(child.goal)}) has no depth left: ` +
        `it runs at min(its depthRemaining ${child.budget.depthRemaining}, the root's depthRemaining ` +
        `${rootCharter.budget.depthRemaining} - 1), which must be at least 1.`
      );
    }
  });
  const seededChildCount = candidates.length === 0 ? 0 : (options.initialSubSocietyCharters ?? []).length;
  if (seededChildCount > spanOfControl) {
    throw new RangeError("Society tree initial child phase exceeds spanOfControl; provide a bounded charter hierarchy.");
  }
  const deadlineAtMs = clock() + maxWallClockMs;

  // Run identity is independent from the durable/logical society identity: the same society may run
  // repeatedly, and each invocation needs an isolated event sequence for replay and journaling.
  const declaredSocietyId = ownField(policy, "societyId");
  if (declaredSocietyId !== undefined && (typeof declaredSocietyId !== "string" || declaredSocietyId.trim().length === 0)) {
    throw new TypeError("policy.societyId must be a non-empty string when supplied.");
  }
  const runId = options.runId ?? idGen();
  const rootId = declaredSocietyId ?? idGen();

  // OPEN MESH: one shared bus for the WHOLE tree (any→any across nodes). Roster = the full candidate
  // pool (sub-societies are staffed from it): the ids a node may address. Recipients are not picked from
  // it: each node seats its pending lanes on the bus, and a sender reaches a member seated in ANOTHER node
  // whose lane has not started (society-mesh-bus.ts `recipients`). `restrict` blocks specific channels
  // (lease as filter); with none, all channels are open. Off ⇒ no bus, byte-identical behavior.
  let meshBus: SocietySeatedMeshBus | undefined;
  // Mesh delivery is part of the same canonical tree stream as lifecycle events.
  let meshEmitOptions: RunSocietyTreeOptions | undefined;
  if (options.mesh?.enabled === true) {
    let meshCounter = 0;
    meshBus = createSocietyMeshBus({
      roster: candidates.map((c) => c.id),
      ...(options.mesh.restrict !== undefined ? { restrict: options.mesh.restrict } : {}),
      nowIso: nowIsoFn,
      idGen: () => `mesh-${(meshCounter += 1)}`,
      onDelivered: (message) => {
        recordTreeEvent(meshEmitOptions ?? options, {
          kind: "agent.mesh.message",
          nodeId: message.nodeFrom ?? rootId,
          metadata: {
            from: message.from,
            to: message.to,
            ...(message.nodeTo !== undefined ? { nodeTo: message.nodeTo } : {}),
            content: message.content.slice(0, 200),
            crossNode: message.crossNode,
          } as JsonObject,
        });
      },
    });
  }
  const optionsWithMesh: RunSocietyTreeOptions = meshBus !== undefined
    ? {
        ...options,
        runtimeOptions: {
          ...options.runtimeOptions,
          meshBus,
          meshRoster: candidates.map((c) => c.id),
        },
      }
    : options;
  meshEmitOptions = optionsWithMesh;

  // No candidate has been assigned yet. The designated manager can delegate
  // charters, while actual flat membership comes from runSociety's formation receipt.
  const rootSociety: AgentSociety = createAgentSociety({
    id: rootId,
    purpose: rootCharter.goal,
    members: [],
    policy: {
      quorum: policy.quorum ?? 1,
    },
    createdAt: nowIsoFn(),
  });

  const rootManager: AgentSocietyMember = {
    endpoint: { id: candidates[0]?.id ?? rootId },
    role: "manager",
    required: true,
  };

  let rootNode: SocietyNode = {
    id: rootId,
    charter: rootCharter,
    base: rootSociety,
    manager: rootManager,
    members: [...rootSociety.members],
    subSocieties: [],
    status: "forming",
  };

  const deadlineController = new AbortController();
  const runController = new AbortController();
  const normalizedOptions: RunSocietyTreeOptions = {
    ...optionsWithMesh,
    signal: runController.signal,
    runId,
    idGen,
    clock,
    nowIso: nowIsoFn,
  };
  const runEventState: SocietyTreeEventState = { runId, events: [], nextSequence: 0 };
  eventStates.set(normalizedOptions, runEventState);
  const controlState = normalizedOptions.control === undefined ? undefined : controlStateFor(normalizedOptions.control);
  if (controlState !== undefined) {
    bindSocietyTreeControl(controlState, normalizedOptions, rootId, (reason) => {
      runController.abort(controlAbortError(reason ?? "stopped by user"));
    });
  }
  meshEmitOptions = normalizedOptions;
  for (const seedCharter of options.initialSubSocietyCharters ?? []) {
    const boundedDepthRemaining = Math.min(
      seedCharter.budget.depthRemaining,
      Math.max(0, rootCharter.budget.depthRemaining - 1)
    );
    const childCharter: Charter = {
      ...seedCharter,
      budget: {
        ...seedCharter.budget,
        depthRemaining: boundedDepthRemaining,
      },
      parentEscalation: seedCharter.parentEscalation ?? rootManager.endpoint,
    };
    const childNode = expand(rootNode, childCharter, candidates, normalizedOptions);
    if (childNode !== null) {
      rootNode = addSubSociety(rootNode, childNode);
    }
  }

  // Share one deadline across formation, children, parent, and repair. User cancellation
  // retains rejection semantics; deadline expiry produces an honest failed result.
  const onOuterAbort = (): void => runController.abort(signal?.reason);
  const onDeadline = (): void => {
    deadlineController.abort();
    runController.abort(createSocietyDeadlineError(maxWallClockMs));
  };
  signal?.addEventListener("abort", onOuterAbort, { once: true });
  if (signal?.aborted) onOuterAbort();
  const timer = setTimeout(onDeadline, Math.max(0, deadlineAtMs - clock()));
  treeExecutionBudgets.set(normalizedOptions, { deadlineAtMs, maxWallClockMs, controller: deadlineController,
    ...(signal !== undefined ? { outerSignal: signal } : {}) });
  let execution: { node: SocietyNode; result: NodeResult };
  try {
    execution = await runNodeTree(
    rootNode,
    candidates,
    {
      ...(policy.quorum !== undefined ? { quorum: policy.quorum } : {}),
      ...(policy.tenantId !== undefined ? { tenantId: policy.tenantId } : {}),
    },
    normalizedOptions,
    0
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onOuterAbort);
    if (controlState !== undefined) unbindSocietyTreeControl(controlState);
    // The result is final, so nothing the tree started may outlive it. A peer negotiation the dispatch stopped
    // waiting for (society-runtime.ts, peerWaitMs) kept running, and billing, after the caller had the answer, and
    // held `omega society run --route tree` open past its time limit. A deadline or the caller's abort keeps its reason.
    runController.abort(societyTreeFinishedError());
  }
  const { node: finishedRoot, result: rootResult } = execution;

  // Tree shape metrics
  function countNodes(n: SocietyNode): number {
    return 1 + n.subSocieties.reduce((sum, s) => sum + countNodes(s), 0);
  }
  function maxDepthOf(n: SocietyNode, depth = 0): number {
    if (n.subSocieties.length === 0) return depth;
    return Math.max(...n.subSocieties.map((s) => maxDepthOf(s, depth + 1)));
  }
  function countEscalations(r: NodeResult): number {
    const selfEsc = r.terminationReason.startsWith("escalated:") ? 1 : 0;
    const subEsc = [...r.subResults.values()].reduce(
      (sum, sr) => sum + countEscalations(sr),
      0
    );
    return selfEsc + subEsc;
  }

  const ranMetrics = ranTreeMetrics(finishedRoot.id, runEventState.events);
  const contractedMetrics = { totalNodes: countNodes(finishedRoot), maxDepthReached: maxDepthOf(finishedRoot) };
  // A default budget that ended the tree is named, so the caller knows which setting to raise.
  const terminationDiagnostics: SocietyTerminationDiagnostic[] = wallClockIsDefault && !rootResult.succeeded
    && (clock() >= deadlineAtMs || deadlineController.signal.aborted)
    ? [societyWallClockDefaultDiagnostic(maxWallClockMs, "RunSocietyTreeOptions.maxWallClockMs")]
    : [];
  return {
    protocol: OMEGA_SOCIETY_TREE_PROTOCOL,
    runId,
    events: [...runEventState.events],
    rootNode: finishedRoot,
    rootResult,
    trace: rootResult.runResult.trace,
    usage: rootResult.usage,
    metrics: {
      totalNodes: ranMetrics.totalNodes,
      maxDepthReached: ranMetrics.maxDepthReached,
      totalEscalations: countEscalations(rootResult),
    },
    contractedMetrics,
    ...(terminationDiagnostics.length > 0 ? { terminationDiagnostics } : {}),
    ...(meshBus !== undefined
      ? { mesh: { stats: meshBus.stats(), log: meshBusLogToJson(meshBus) } }
      : {}),
  };
}

/** The reason runSocietyTree's run signal carries when it stops the calls still running once its result is final. */
function societyTreeFinishedError(): Error {
  const error = new Error("Society tree finished: a call still running when its result was final is stopped.");
  error.name = "AbortError";
  return error;
}

/** Node count and depth of the tree that ran, from its `agent.society.expanded` events (parent via `metadata.parentId`, else the root). */
function ranTreeMetrics(rootId: string, events: readonly SocietyTreeStreamEvent[]): { totalNodes: number; maxDepthReached: number } {
  const parentOf = new Map<string, string>();
  for (const event of events) {
    if (event.kind !== "agent.society.expanded" || event.nodeId === undefined || event.nodeId === rootId) continue;
    const parentId = (event.metadata as JsonObject | undefined)?.["parentId"];
    parentOf.set(event.nodeId, typeof parentId === "string" ? parentId : rootId);
  }
  const depthOf = (id: string): number => {
    let depth = 0;
    for (let cursor = parentOf.get(id); cursor !== undefined && depth <= parentOf.size; cursor = parentOf.get(cursor)) depth += 1;
    return depth;
  };
  let maxDepthReached = 0;
  for (const id of parentOf.keys()) maxDepthReached = Math.max(maxDepthReached, depthOf(id));
  return { totalNodes: 1 + parentOf.size, maxDepthReached };
}

// ---------------------------------------------------------------------------
// Re-export mock providers for zero-spend tests
// ---------------------------------------------------------------------------

export {
  createMockDecompositionProvider,
  createRecordedWorkerProvider,
};
export type { SocietyCandidate, SocietyRunResult, SocietyRuntimeOptions };

/** `nodeWorkDirectory`, merged into the `RunSocietyTreeOptions` declared above (declared here so the cited lines keep their numbers). */
export interface RunSocietyTreeOptions {
  /**
   * The work directory of each node, when nodes must not share one. Asked once per node, after the node's child teams
   * have settled and before the node's own `runSociety`, with the node's lifecycle input. A result replaces
   * `runtimeOptions.workDirectory` (and, when given, `runtimeOptions.memberWorkDirectories`) for that node only;
   * `undefined` keeps `runtimeOptions` as given. Unset, every node gets `runtimeOptions` as given. A hook that throws
   * rejects the tree run.
   */
  readonly nodeWorkDirectory?: (input: SocietyNodeLifecycleInput) => SocietyNodeWorkDirectory | undefined | Promise<SocietyNodeWorkDirectory | undefined>;
}

/** One node's own work directory, from {@link RunSocietyTreeOptions.nodeWorkDirectory}. */
export interface SocietyNodeWorkDirectory {
  /** The node's `workDirectory`. */
  readonly workDirectory: string;
  /** The node's `memberWorkDirectories`; absent keeps `runtimeOptions.memberWorkDirectories`. */
  readonly memberWorkDirectories?: SocietyRuntimeOptions["memberWorkDirectories"];
}

/** The work-directory options `nodeWorkDirectory` gives one node, or none. */
async function nodeWorkDirectoryOf(options: RunSocietyTreeOptions, node: SocietyNode, depth: number): Promise<Pick<SocietyRuntimeOptions, "workDirectory" | "memberWorkDirectories">> {
  const chosen = await options.nodeWorkDirectory!({
    runId: eventStateFor(options).runId,
    nodeId: node.id,
    ...(node.parentId !== undefined ? { parentId: node.parentId } : {}),
    goal: node.charter.goal,
    depth,
  });
  if (chosen === undefined) return {};
  return { workDirectory: chosen.workDirectory, ...(chosen.memberWorkDirectories !== undefined ? { memberWorkDirectories: chosen.memberWorkDirectories } : {}) };
}

/** A tree started from inside a member's work: it takes that member's run's limiter and admission. */
function inheritedSocietyTreeOptions(options: RunSocietyTreeOptions): RunSocietyTreeOptions {
  const limiter = options.runtimeOptions?.runLimiter ?? currentSocietyRunLimiter();
  const parentAdmission = currentSocietyRunAdmission();
  return nestedSocietyRunOptions({
    ...options,
    ...(parentAdmission !== undefined ? { getWorkBlockReason: () => parentAdmission() ?? options.getWorkBlockReason?.() } : {}),
    ...(limiter !== undefined ? { runtimeOptions: { ...options.runtimeOptions, runLimiter: limiter } } : {}),
  });
}

/** The tree's hold, as a step that waits for a turn of the run-wide limit sees it. */
function swarmGateOf(options: RunSocietyTreeOptions): SocietyRunGate | undefined {
  if (options.control === undefined) return undefined;
  const state = controlStateFor(options.control);
  return { held: () => state.held, released: () => awaitSwarmRelease(options) };
}
/** The hold a node's own run waits on before its planning calls; nothing without a control. */
function swarmRunGate(options: RunSocietyTreeOptions): { readonly [SOCIETY_RUN_GATE]?: SocietyRunGate } {
  const gate = swarmGateOf(options);
  return gate === undefined ? {} : { [SOCIETY_RUN_GATE]: gate };
}
/** What a step the run no longer starts gives instead (`value`); a cancel rejects. */
function skippedTreeStep<T>(options: RunSocietyTreeOptions, signal: AbortSignal | undefined, value: T): T {
  if (treeDeadlineReason(options) === undefined) throwIfSocietyTreeAborted(signal);
  return value;
}
/**
 * Tree-level work that calls a model: `awaitTreeWork` on a turn of the run-wide limit, when the tree has one. `null`
 * when the run no longer starts work once the step may start (its budget is spent, or its time is up): only this step
 * is skipped, and the nodes keep what they finished. A cancel rejects, as anywhere in the tree.
 */
async function onTreeStep<T>(options: RunSocietyTreeOptions, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T | null> {
  const limiter = options.runtimeOptions?.runLimiter;
  const step = (): Promise<T | null> => awaitTreeWork<T | null>(options, work, () => skippedTreeStep(options, signal, null));
  try {
    if (limiter === undefined) return await step();
    return await onSocietyRunTurn({ limiter, gate: swarmGateOf(options), signal, blockReason: () => treeWorkBlockReason(options) }, step);
  } catch (error) {
    if (signal?.aborted !== true) throw error;
    // The run's own deadline ends the wait, or the call itself, through the same signal as a cancel does.
    if (treeDeadlineReason(options) !== undefined) return null;
    throw societyTreeAbortError(signal);
  }
}
/**
 * A member the user paused gives its place in the width back until it is resumed, then takes one again, in order. One
 * stopped meanwhile takes none: it starts no work.
 */
async function offTurnWhilePaused(state: SocietyTreeControlState, input: SocietyMemberTaskLifecycleInput, wait: () => Promise<void>): Promise<void> {
  if (!state.paused.has(laneOf(input))) return wait();
  const takeTurnBack = giveBackSocietyRunTurn();
  await wait();
  if (!state.stopReasons.has(laneOf(input))) await takeTurnBack();
}
// Imports for the run-wide member limit, at the end so the lines above do not move.
import {
  currentSocietyRunAdmission,
  currentSocietyRunLimiter,
  giveBackSocietyRunTurn,
  nestedSocietyRunOptions,
  onSocietyRunTurn,
  SOCIETY_RUN_GATE,
  type SocietyRunGate,
  societyRunStartsInsideTurn,
} from "./society-run-limiter.js";

/**
 * Whether `taskId` names a task of the live tree `control` is bound to: the ids its member verbs take. It only reads,
 * so a host with several live trees can find every tree that knows an id before it acts on one of them.
 */
export function societyTreeControlHasTask(control: SocietyTreeControl, taskId: string): boolean {
  const state = societyTreeControlStates.get(control);
  return state?.active === true && state.tasks.has(taskId);
}
