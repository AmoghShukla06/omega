// Societies (an Omega-only view): one concern, the society's typed projection. A `society` entry runs a society
// tree (`runSocietyTree` from @omega/core) inside a Studio run. Every event the tree journals reaches the run's
// durable log as `custom` data named `omega.society` (an `event` frame keeps core's `sequence`, contiguous from 0),
// beside what Studio observed without deciding anything: the candidates (`start`), each role bid the bidding model
// returned (`bid`), each node's roster once its members settle (`formed`, from the runtime's own formation record)
// and the end (`end`). `foldStudioSociety` turns the first N frames into the society as it was then.
//
// Browser-safe: no Node or `@omega/core` imports at runtime (core types only).

import type { Charter, RunSocietyTreeOptions, SocietyCandidate, SocietyTreeResult, SocietyTreeStreamEvent } from "@omega/core";
import { isJsonObject, type JsonObject } from "./json.js";

export const STUDIO_SOCIETY_ENTRY_KIND = "society";
/** The name society frames carry in the `custom` stream mode. */
export const STUDIO_SOCIETY_EVENT_NAME = "omega.society";
export const STUDIO_SOCIETY_PROTOCOL = "studio-society/1" as const;
export const STUDIO_SOCIETY_FRAME_TYPES = ["start", "event", "bid", "formed", "end"] as const;
export type StudioSocietyFrameType = (typeof STUDIO_SOCIETY_FRAME_TYPES)[number];
export type StudioSocietyBidOutcome = "bid" | "abstained" | "failed";

interface FrameBase {
  readonly protocol: typeof STUDIO_SOCIETY_PROTOCOL;
  /** The society execution; a run continued after a crash runs its society again under a new one. */
  readonly society: string;
  /** 1, 2, 3, ... over every frame of one execution (the scrubber's positions). */
  readonly frame: number;
  /** The `sequence` of the last core event before this frame (-1 before the first). */
  readonly after: number;
}

/** The society starting: its root goal, its root node's id when the policy names it, and every candidate member. */
export interface StudioSocietyStartFrame extends FrameBase {
  readonly type: "start";
  readonly goal: string;
  readonly rootNodeId: string | null;
  readonly candidates: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}

/** One event the tree journaled, as core recorded it (`sequence` is core's: 0, 1, 2, ... within `runId`). */
export interface StudioSocietyEventFrame extends FrameBase {
  readonly type: "event";
  readonly runId: string;
  readonly sequence: number;
  readonly timestamp: string;
  readonly kind: string;
  readonly nodeId: string;
  /** Core's metadata; null when it had none, or when it was too large for a frame (then `metadataLeftOut` is its size). */
  readonly metadata: JsonObject | null;
  readonly metadataLeftOut?: number;
}

/** One role bid the society's bidding model returned (or abstained on, or failed). */
export interface StudioSocietyBidFrame extends FrameBase {
  readonly type: "bid";
  /** The node forming (by its goal); null when two nodes share the goal. */
  readonly nodeId: string | null;
  readonly goal: string;
  readonly role: string;
  readonly memberId: string;
  readonly outcome: StudioSocietyBidOutcome;
  readonly fitScore: number | null;
  readonly rationale: string | null;
}

/** A node's roster as the runtime formed it (its `agent.society.formed` record), once its members settled. */
export interface StudioSocietyFormedFrame extends FrameBase {
  readonly type: "formed";
  readonly nodeId: string;
  readonly members: ReadonlyArray<{ readonly memberId: string; readonly role: string }>;
}

export interface StudioSocietyEndFrame extends FrameBase {
  readonly type: "end";
  readonly succeeded: boolean;
  readonly reason: string | null;
  /** Core events journaled. */
  readonly events: number;
}

export type StudioSocietyFrame = StudioSocietyStartFrame | StudioSocietyEventFrame | StudioSocietyBidFrame | StudioSocietyFormedFrame | StudioSocietyEndFrame;

/** Metadata shared by the incremental board and the canonical society stream. */
export interface SocietyBoardEventMetadata extends JsonObject {
  readonly memberId?: string;
  readonly agentId?: string;
  readonly taskId?: string;
  readonly subtaskId?: string;
  readonly objective?: string;
  readonly role?: string;
  readonly team?: string;
  readonly squad?: string;
  readonly text?: string;
  readonly line?: string;
  readonly summary?: string;
  readonly detail?: string;
  readonly note?: string;
  readonly reason?: string;
  readonly action?: string;
  readonly control?: string;
  readonly placement?: string;
  readonly driver?: string;
  readonly host?: string;
  readonly steerId?: string;
  readonly attempt?: number;
  readonly tokens?: number;
  readonly tokensDelta?: number;
  readonly tokenDelta?: number;
  readonly usd?: number;
  readonly usdDelta?: number;
  readonly costUsd?: number;
  readonly spendUsd?: number;
  readonly budgetUsd?: number;
  readonly spendCapUsd?: number;
  readonly capUsd?: number;
  readonly ok?: boolean;
  readonly success?: boolean;
  readonly awaitingApproval?: boolean;
  readonly overBudget?: boolean;
  readonly budgetExceeded?: boolean;
}

/** A board accepts the canonical event plus the control kind introduced by the board protocol. */
export type SocietyBoardEvent = Omit<SocietyTreeStreamEvent, "kind" | "metadata"> & {
  readonly kind: string;
  readonly metadata?: SocietyBoardEventMetadata | null;
};

/** The society step's output: how the society ended. */
export interface StudioSocietyResult {
  readonly protocol: typeof STUDIO_SOCIETY_PROTOCOL;
  readonly society: string;
  readonly runId: string;
  readonly rootNodeId: string;
  readonly succeeded: boolean;
  readonly reason: string;
  readonly mergedArtifact: string;
  readonly events: number;
  readonly metrics: { readonly totalNodes: number; readonly maxDepthReached: number; readonly totalEscalations: number };
}

/** The society frame a `custom` mode frame carries, validated; undefined for any other frame or a malformed one. */
export function studioSocietyFrameOfFrame(frame: { readonly mode: string; readonly data: unknown }): StudioSocietyFrame | undefined {
  if (frame.mode !== "custom" || !isRecord(frame.data) || frame.data.name !== STUDIO_SOCIETY_EVENT_NAME) return undefined;
  return parseStudioSocietyFrame(frame.data.data);
}

/** A society frame, validated field by field; undefined when the value is not one. */
export function parseStudioSocietyFrame(value: unknown): StudioSocietyFrame | undefined {
  if (!isRecord(value) || value.protocol !== STUDIO_SOCIETY_PROTOCOL || !text(value.society)) return undefined;
  if (!count(value.frame, 1) || !count(value.after, -1)) return undefined;
  const base = { protocol: STUDIO_SOCIETY_PROTOCOL, society: value.society, frame: value.frame as number, after: value.after as number };
  switch (value.type) {
    case "start": {
      const { goal, rootNodeId, candidates } = value;
      if (typeof goal !== "string" || !nullableText(rootNodeId) || !Array.isArray(candidates)) return undefined;
      if (!candidates.every((item) => isRecord(item) && text(item.id) && typeof item.name === "string")) return undefined;
      return { ...base, type: "start", goal, rootNodeId: rootNodeId as string | null,
        candidates: candidates.map((item) => ({ id: item.id as string, name: item.name as string })) };
    }
    case "event": {
      const { runId, sequence, timestamp, kind, nodeId, metadata, metadataLeftOut } = value;
      if (!text(runId) || !count(sequence, 0) || typeof timestamp !== "string" || !text(kind) || !text(nodeId)) return undefined;
      if (metadata !== null && !isJsonObject(metadata)) return undefined;
      if (metadataLeftOut !== undefined && (metadata !== null || !count(metadataLeftOut, 1))) return undefined;
      return { ...base, type: "event", runId, sequence: sequence as number, timestamp, kind, nodeId, metadata: metadata as JsonObject | null,
        ...(metadataLeftOut === undefined ? {} : { metadataLeftOut: metadataLeftOut as number }) };
    }
    case "bid": {
      const { nodeId, goal, role, memberId, outcome, fitScore, rationale } = value;
      if (!nullableText(nodeId) || typeof goal !== "string" || !text(role) || !text(memberId) || !nullableText(rationale)) return undefined;
      if (outcome !== "bid" && outcome !== "abstained" && outcome !== "failed") return undefined;
      if (fitScore !== null && (typeof fitScore !== "number" || !Number.isFinite(fitScore))) return undefined;
      if ((outcome === "bid") !== (fitScore !== null)) return undefined;
      return { ...base, type: "bid", nodeId: nodeId as string | null, goal, role, memberId, outcome, fitScore: fitScore as number | null,
        rationale: rationale as string | null };
    }
    case "formed": {
      const { nodeId, members } = value;
      if (!text(nodeId) || !Array.isArray(members) || !members.every((item) => isRecord(item) && text(item.memberId) && text(item.role))) return undefined;
      return { ...base, type: "formed", nodeId, members: members.map((item) => ({ memberId: item.memberId as string, role: item.role as string })) };
    }
    case "end": {
      const { succeeded, reason, events } = value;
      if (typeof succeeded !== "boolean" || !nullableText(reason) || !count(events, 0)) return undefined;
      return { ...base, type: "end", succeeded, reason: reason as string | null, events: events as number };
    }
    default:
      return undefined;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value !== "";
const nullableText = (value: unknown): boolean => value === null || typeof value === "string";
const count = (value: unknown, min: number): boolean => Number.isSafeInteger(value) && (value as number) >= min;

// --- Folding frames into the society as it was ---

/** One message a member sent or got: a task given, a piece of its answer, a task done, a mesh message. */
export interface StudioSocietyMessage {
  readonly frame: number;
  readonly sequence: number;
  readonly kind: string;
  readonly nodeId: string;
  readonly subtaskId: string | null;
  readonly text: string | null;
  readonly ok: boolean | null;
  /** The other end: the member a mesh message came from or went to, else the node. */
  readonly counterpart: string;
}

export interface StudioSocietyBid {
  readonly frame: number;
  readonly nodeId: string | null;
  readonly role: string;
  readonly outcome: StudioSocietyBidOutcome;
  readonly fitScore: number | null;
  readonly rationale: string | null;
}

export interface StudioSocietyMemberFold {
  readonly memberId: string;
  readonly name: string | null;
  /** Its role in the latest roster that has it; null until a roster names it. */
  readonly role: string | null;
  readonly roles: ReadonlyArray<{ readonly nodeId: string; readonly role: string }>;
  readonly bids: readonly StudioSocietyBid[];
  /** The tasks it holds now (given and not yet done), oldest first: one member can work in several societies at once. */
  readonly holding: ReadonlyArray<{ readonly nodeId: string; readonly subtaskId: string | null; readonly objective: string | null }>;
  /** Oldest first. */
  readonly messages: readonly StudioSocietyMessage[];
  readonly tasks: { readonly given: number; readonly completed: number; readonly failed: number };
  /** Characters of answer text it streamed. */
  readonly outputCharacters: number;
}

export interface StudioSocietyNodeFold {
  readonly nodeId: string;
  readonly parentId: string | null;
  readonly goal: string | null;
  readonly depthRemaining: number | null;
  /** `contracted` once an `agent.society.contracted` event named it. */
  readonly status: "active" | "contracted";
  /** The last check of its answer (`agent.negotiation.updated` verify), or null. */
  readonly verified: boolean | null;
  readonly members: ReadonlyArray<{ readonly memberId: string; readonly role: string }> | null;
  readonly firstFrame: number;
  readonly lastFrame: number;
}

export interface StudioSocietyFold {
  readonly society: string | null;
  readonly goal: string | null;
  readonly rootNodeId: string | null;
  /** In the order they appeared. */
  readonly nodes: readonly StudioSocietyNodeFold[];
  readonly members: readonly StudioSocietyMemberFold[];
  /** Roles in the order rosters first named them (the lanes, left to right). */
  readonly roles: readonly string[];
  /** Frames folded (of the current execution) and core events among them. */
  readonly frames: number;
  readonly events: number;
  readonly lastSequence: number;
  /** Whether the events' sequences ran 0, 1, 2, ... with none missing. */
  readonly contiguous: boolean;
  readonly ended: boolean;
  readonly succeeded: boolean | null;
  readonly reason: string | null;
}

interface MutableMember {
  memberId: string;
  name: string | null;
  role: string | null;
  roles: Array<{ nodeId: string; role: string }>;
  bids: StudioSocietyBid[];
  holding: Array<{ nodeId: string; subtaskId: string | null; objective: string | null }>;
  messages: StudioSocietyMessage[];
  tasks: { given: number; completed: number; failed: number };
  outputCharacters: number;
}

interface MutableNode {
  nodeId: string;
  parentId: string | null;
  goal: string | null;
  depthRemaining: number | null;
  status: "active" | "contracted";
  verified: boolean | null;
  members: Array<{ memberId: string; role: string }> | null;
  firstFrame: number;
  lastFrame: number;
}

interface FoldSnapshot {
  readonly position: number;
  readonly society: string | null;
  /** Shares each member's append-only `messages` array with the live state; `messageLengths` marks its end here. */
  readonly state: FoldState;
  readonly messageLengths: ReadonlyMap<string, number>;
}

/** How a society fold model keeps checkpoints for the scrubber. */
export interface StudioSocietyFoldModelOptions {
  /** Checkpoint interval for scrubber restores. Larger values use less memory. */
  readonly snapshotEvery?: number;
  /**
   * Maximum number of checkpoints retained, in addition to the live state. A full set thins to every other checkpoint
   * and doubles the interval, so the checkpoints always span the whole log.
   */
  readonly maxSnapshots?: number;
}

/**
 * Incremental society fold shared by the live screen and scrubber.
 *
 * Appending frames applies only the new frames. Scrubbing restores the closest retained checkpoint and
 * replays its short suffix, rather than folding the complete prefix on every slider movement.
 */
export class StudioSocietyFoldModel {
  private readonly firstSnapshotEvery: number;
  private snapshotEvery: number;
  private readonly maxSnapshots: number;
  private items: readonly StudioSocietyFrame[] = [];
  private applied = 0;
  private society: string | null = null;
  private state: FoldState = freshState();
  private snapshots: FoldSnapshot[] = [];

  public constructor(options: StudioSocietyFoldModelOptions = {}) {
    this.firstSnapshotEvery = Math.max(1, Math.floor(options.snapshotEvery ?? 256));
    this.snapshotEvery = this.firstSnapshotEvery;
    this.maxSnapshots = Math.max(1, Math.floor(options.maxSnapshots ?? 64));
  }

  public get size(): number { return this.applied; }

  public setItems(items: readonly StudioSocietyFrame[]): this {
    const changedPrefix = this.items.length > 0 &&
      (items.length < this.applied || items[0] !== this.items[0] || items[this.applied - 1] !== this.items[this.applied - 1]);
    if (changedPrefix) this.reset();
    this.items = items;
    for (let index = this.applied; index < items.length; index += 1) {
      this.apply(items[index]!);
      this.applied = index + 1;
      if (this.applied % this.snapshotEvery === 0) this.saveSnapshot();
    }
    return this;
  }

  public at(position: number): StudioSocietyFold {
    const target = Math.max(0, Math.min(this.applied, Math.floor(position)));
    if (target === this.applied) return foldOf(this.society, this.state);
    const checkpoint = [...this.snapshots].reverse().find((entry) => entry.position <= target);
    let state = checkpoint === undefined ? freshState() : cloneState(checkpoint.state, checkpoint.messageLengths);
    let society = checkpoint?.society ?? null;
    const start = checkpoint?.position ?? 0;
    for (let index = start; index < target; index += 1) {
      const frame = this.items[index]!;
      if (frame.society !== society) { society = frame.society; state = freshState(); }
      if (frame.frame <= state.lastFrame) continue;
      state.lastFrame = frame.frame;
      state.frames += 1;
      applyFrame(state, frame);
    }
    return foldOf(society, state);
  }

  private apply(frame: StudioSocietyFrame): void {
    if (frame.society !== this.society) { this.society = frame.society; this.state = freshState(); }
    if (frame.frame <= this.state.lastFrame) return;
    this.state.lastFrame = frame.frame;
    this.state.frames += 1;
    applyFrame(this.state, frame);
  }

  private saveSnapshot(): void {
    // Messages are append-only, so a checkpoint keeps each member's array by reference and its length, not a copy:
    // 64 checkpoints of a 5,000-member run cost 64 small maps, not 64 copies of every message.
    const messageLengths = new Map([...this.state.members].map(([id, member]) => [id, member.messages.length] as const));
    this.snapshots.push({ position: this.applied, society: this.society, state: cloneState(this.state, "share"), messageLengths });
    if (this.snapshots.length > this.maxSnapshots) {
      this.snapshots = this.snapshots.filter((_, index) => index % 2 === 1);
      this.snapshotEvery *= 2;
    }
  }

  private reset(): void {
    this.items = [];
    this.applied = 0;
    this.society = null;
    this.state = freshState();
    this.snapshots = [];
    this.snapshotEvery = this.firstSnapshotEvery;
  }
}

/** Folds society frames in order. A frame of a new execution starts over; one already folded is skipped. */
export function foldStudioSociety(frames: Iterable<StudioSocietyFrame>): StudioSocietyFold {
  const items = [...frames];
  return new StudioSocietyFoldModel({ snapshotEvery: Math.max(items.length, 1) }).setItems(items).at(items.length);
}

function freshState() {
  return {
    lastFrame: 0, frames: 0, events: 0, lastSequence: -1, contiguous: true, goal: null as string | null, rootNodeId: null as string | null,
    nodes: new Map<string, MutableNode>(), members: new Map<string, MutableMember>(), roles: [] as string[],
    end: undefined as StudioSocietyEndFrame | undefined
  };
}
type FoldState = ReturnType<typeof freshState>;

/** A copy of the fold state. Messages are shared (`"share"`, for a checkpoint) or cut to a checkpoint's lengths. */
function cloneState(source: FoldState, messages: "share" | ReadonlyMap<string, number>): FoldState {
  const nodes = new Map<string, MutableNode>();
  for (const [id, nodeValue] of source.nodes) {
    nodes.set(id, { ...nodeValue, members: nodeValue.members?.map((item) => ({ ...item })) ?? null });
  }
  const members = new Map<string, MutableMember>();
  for (const [id, memberValue] of source.members) {
    members.set(id, {
      ...memberValue,
      roles: memberValue.roles.map((item) => ({ ...item })),
      bids: memberValue.bids.map((item) => ({ ...item })),
      holding: memberValue.holding.map((item) => ({ ...item })),
      messages: messages === "share" ? memberValue.messages : memberValue.messages.slice(0, messages.get(id) ?? memberValue.messages.length),
      tasks: { ...memberValue.tasks }
    });
  }
  return {
    ...source,
    nodes,
    members,
    roles: [...source.roles],
    end: source.end === undefined ? undefined : { ...source.end }
  };
}

function foldOf(society: string | null, state: FoldState): StudioSocietyFold {
  const roots = [...state.nodes.values()].filter((nodeValue) => nodeValue.parentId === null);
  return {
    society,
    goal: state.goal,
    rootNodeId: state.rootNodeId ?? roots[0]?.nodeId ?? null,
    nodes: [...state.nodes.values()].map((nodeValue) => ({
      ...nodeValue,
      members: nodeValue.members?.map((item) => ({ ...item })) ?? null
    })),
    members: [...state.members.values()].map((memberValue) => ({
      ...memberValue,
      roles: memberValue.roles.map((item) => ({ ...item })),
      bids: memberValue.bids.map((item) => ({ ...item })),
      holding: memberValue.holding.map((item) => ({ ...item })),
      // Message objects are never changed after they are folded, so the view shares them.
      messages: memberValue.messages.slice(),
      tasks: { ...memberValue.tasks }
    })),
    roles: [...state.roles],
    frames: state.frames,
    events: state.events,
    lastSequence: state.lastSequence,
    contiguous: state.contiguous,
    ended: state.end !== undefined,
    succeeded: state.end?.succeeded ?? null,
    reason: state.end?.reason ?? null
  };
}

function applyFrame(state: FoldState, frame: StudioSocietyFrame): void {
  if (frame.type === "start") {
    state.goal = frame.goal;
    state.rootNodeId = frame.rootNodeId;
    if (frame.rootNodeId !== null) node(state, frame.rootNodeId, frame.frame);
    for (const candidate of frame.candidates) member(state, candidate.id).name = candidate.name;
  } else if (frame.type === "bid") {
    const { nodeId, role, outcome, fitScore, rationale } = frame;
    const bidder = member(state, frame.memberId);
    bidder.bids.push({ frame: frame.frame, nodeId, role, outcome, fitScore, rationale });
  } else if (frame.type === "formed") {
    node(state, frame.nodeId, frame.frame).members = frame.members.map((item) => ({ ...item }));
    for (const { memberId, role } of frame.members) {
      const formed = member(state, memberId);
      formed.role = role;
      const previous = formed.roles.findIndex((item) => item.nodeId === frame.nodeId);
      if (previous >= 0) formed.roles[previous] = { nodeId: frame.nodeId, role };
      else formed.roles.push({ nodeId: frame.nodeId, role });
      if (!state.roles.includes(role)) state.roles.push(role);
    }
  } else if (frame.type === "end") {
    state.end = frame;
  } else {
    applyEvent(state, frame);
  }
}

function applyEvent(state: FoldState, frame: StudioSocietyEventFrame): void {
  state.events += 1;
  if (frame.sequence !== state.lastSequence + 1) state.contiguous = false;
  state.lastSequence = Math.max(state.lastSequence, frame.sequence);
  const meta = frame.metadata ?? {};
  const parentId = frame.kind === "agent.society.expanded" && typeof meta.parentId === "string" && meta.parentId !== frame.nodeId ? meta.parentId : null;
  if (parentId !== null) node(state, parentId, frame.frame);
  const at = node(state, frame.nodeId, frame.frame);
  if (frame.kind === "agent.society.expanded") {
    if (parentId !== null) at.parentId = parentId;
    if (typeof meta.goal === "string") at.goal = meta.goal;
    if (typeof meta.depthRemaining === "number") at.depthRemaining = meta.depthRemaining;
  } else if (frame.kind === "agent.society.contracted") {
    at.status = "contracted";
  } else if (frame.kind === "agent.negotiation.updated" && typeof meta.verifiedOk === "boolean") {
    at.verified = meta.verifiedOk;
  }
  const memberId = typeof meta.memberId === "string" ? meta.memberId : undefined;
  const subtaskId = typeof meta.subtaskId === "string" ? meta.subtaskId : null;
  const message = (who: string, kind: string, words: string | null, ok: boolean | null, counterpart: string) => {
    const m = member(state, who);
    m.messages.push({ frame: frame.frame, sequence: frame.sequence, kind, nodeId: frame.nodeId, subtaskId, text: words, ok, counterpart });
    return m;
  };
  if (frame.kind === "agent.task.delegated" && memberId !== undefined) {
    const objective = typeof meta.objective === "string" ? meta.objective : null;
    const m = message(memberId, frame.kind, objective, null, frame.nodeId);
    m.holding.push({ nodeId: frame.nodeId, subtaskId, objective });
    m.tasks.given += 1;
  } else if (frame.kind === "agent.task.delegated" && typeof meta.fromId === "string") {
    message(meta.fromId, frame.kind, typeof meta.goal === "string" ? meta.goal : at.goal, null, frame.nodeId);
  } else if (frame.kind === "agent.task.progress" && memberId !== undefined) {
    const words = typeof meta.text === "string" ? meta.text : null;
    const m = message(memberId, frame.kind, words, null, frame.nodeId);
    m.outputCharacters += words?.length ?? 0;
  } else if (frame.kind === "agent.task.completed" && memberId !== undefined) {
    const ok = typeof meta.ok === "boolean" ? meta.ok : null;
    const m = message(memberId, frame.kind, typeof meta.summary === "string" ? meta.summary : null, ok, frame.nodeId);
    for (let index = m.holding.length - 1; index >= 0; index -= 1) {
      const held = m.holding[index]!;
      if (held.nodeId === frame.nodeId && held.subtaskId === subtaskId) m.holding.splice(index, 1);
    }
    if (ok === false) m.tasks.failed += 1;
    else m.tasks.completed += 1;
  } else if (frame.kind === "agent.mesh.message" && typeof meta.from === "string" && typeof meta.to === "string") {
    const words = typeof meta.content === "string" ? meta.content : null;
    message(meta.from, frame.kind, words, null, meta.to);
    if (meta.to !== meta.from) message(meta.to, frame.kind, words, null, meta.from);
  }
}

function node(state: FoldState, nodeId: string, frame: number): MutableNode {
  const known = state.nodes.get(nodeId);
  if (known !== undefined) { known.lastFrame = frame; return known; }
  const made: MutableNode = {
    nodeId, parentId: null, goal: nodeId === state.rootNodeId ? state.goal : null, depthRemaining: null, status: "active", verified: null,
    members: null, firstFrame: frame, lastFrame: frame
  };
  state.nodes.set(nodeId, made);
  return made;
}

function member(state: FoldState, memberId: string): MutableMember {
  const known = state.members.get(memberId);
  if (known !== undefined) return known;
  const made: MutableMember = {
    memberId, name: null, role: null, roles: [], bids: [], holding: [], messages: [], tasks: { given: 0, completed: 0, failed: 0 },
    outputCharacters: 0
  };
  state.members.set(memberId, made);
  return made;
}

// --- Declaring a society entry in a project module (defineStudioEntry, in tree.ts, brands it) ---

/** What a society entry's `run` is given. */
export interface StudioSocietyRunContext {
  /**
   * Runs `runSocietyTree(rootCharter, candidates, policy, options)` with Studio watching: every journaled event (and
   * each role bid and roster) becomes a `custom` frame of the run, so the society evolves live on the page and
   * replays after a restart. Studio adds a journal, observes the bidding model and the node diagnostics, and passes
   * the run's signal; it decides nothing. The caller's own journal, `onEvent` and `onNodeDiagnostic` still get theirs.
   */
  runSociety(
    rootCharter: Charter, candidates: readonly SocietyCandidate[], policy?: Parameters<typeof import("@omega/core").runSocietyTree>[2],
    options?: RunSocietyTreeOptions
  ): Promise<SocietyTreeResult>;
  /** Aborted when the run is cancelled; the society stops at its next member task. */
  readonly signal: AbortSignal | undefined;
}

export interface StudioSocietyEntryDefinition<Input extends JsonObject = JsonObject> {
  readonly kind: typeof STUDIO_SOCIETY_ENTRY_KIND;
  /** Shown on the canvas and the entries home (default: the manifest label, else "Society"). */
  readonly name?: string;
  readonly description?: string;
  /** Runs one society for the run's input (a JSON object) and returns its result. */
  readonly run: (input: Input, context: StudioSocietyRunContext) => Promise<SocietyTreeResult>;
}
