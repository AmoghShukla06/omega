import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  OMEGA_SOCIETY_TREE_EVENT_PROTOCOL,
  type JsonObject,
  type SocietyTreeStreamEvent,
} from "@omega/core";
import {
  SocietyBoardModel,
  type SocietyBoardEvent,
  type SocietyBoardFilter,
  type SocietyBoardMember,
  type SocietyBoardSnapshot,
  type SocietyBoardStatus,
} from "@omega/studio-protocol";

/** The board stream is a view of the canonical society stream, never a second event protocol. */
export const SWARM_BOARD_PROTOCOL = "omega-swarm-board/v1" as const;
export const SWARM_BOARD_RING_SIZE = 8_192;
export const SWARM_BOARD_QUEUE_SIZE = 128;
export const SWARM_BOARD_MEMBER_DELTA_MS = 1_000;
export const SWARM_BOARD_SUMMARY_EVENTS_PER_SECOND = 20;

export type SwarmBoardView =
  | { readonly kind: "summary" }
  | { readonly kind: "squad"; readonly id: string }
  | { readonly kind: "member"; readonly id: string };

export interface SwarmBoardMemberQuery {
  readonly status?: SocietyBoardStatus;
  readonly squad?: string;
  readonly q?: string;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface SwarmBoardMemberPage {
  readonly members: readonly SocietyBoardMember[];
  readonly nextCursor: string | null;
  readonly total: number;
}

export interface SwarmBoardFrame {
  readonly id?: string;
  readonly event: string;
  readonly data: unknown;
}

export interface SwarmBoardSubscription {
  next(): Promise<SwarmBoardFrame | undefined>;
  close(): void;
}

interface BoardState {
  readonly model: SocietyBoardModel;
  readonly ring: SocietyTreeStreamEvent[];
  readonly identities: Set<string>;
  readonly nextSequenceByRun: Map<string, number>;
  readonly subscribers: Set<BoardSubscriber>;
  latestId?: string;
}

interface BoardStoreOptions {
  readonly now?: () => number;
  readonly ringSize?: number;
  readonly queueSize?: number;
  /** JSONL shard log for replay after a hub restart. Undefined keeps an in-memory test store. */
  readonly eventLogPath?: string;
}

function eventId(event: Pick<SocietyTreeStreamEvent, "runId" | "sequence">): string {
  return `${event.runId}:${event.sequence}`;
}

function memberIdOf(event: SocietyTreeStreamEvent): string | undefined {
  const metadata = event.metadata;
  if (metadata === undefined || metadata === null) return undefined;
  for (const key of ["memberId", "agentId", "taskId", "subtaskId"]) {
    const value = metadata[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function squadOf(event: SocietyTreeStreamEvent): string {
  const metadata = event.metadata;
  for (const key of ["squad", "team", "nodeId"]) {
    const value = key === "nodeId" ? event.nodeId : metadata?.[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return event.nodeId;
}

function matchesView(event: SocietyTreeStreamEvent, view: SwarmBoardView): boolean {
  if (view.kind === "summary") return true;
  if (view.kind === "member") return memberIdOf(event) === view.id;
  return squadOf(event) === view.id;
}

function isProgressDelta(event: SocietyTreeStreamEvent): boolean {
  const kind = event.kind.toLowerCase();
  return (
    kind === "agent.task.progress" ||
    kind.endsWith("task.progress") ||
    kind.endsWith("member.delta")
  );
}

function compactEvent(event: SocietyTreeStreamEvent): SocietyTreeStreamEvent {
  if (event.metadata === undefined) return event;
  const metadata = event.metadata;
  const compact: Record<string, unknown> = {};
  for (const key of [
    "memberId",
    "agentId",
    "taskId",
    "subtaskId",
    "objective",
    "role",
    "squad",
    "team",
    "placement",
    "attempt",
    "tokens",
    "tokensDelta",
    "usd",
    "usdDelta",
    "costUsd",
    "spendUsd",
    "ok",
    "success",
    "awaitingApproval",
    "overBudget",
    "budgetExceeded",
    "action",
    "reason",
    "steerId",
  ]) {
    if (Object.hasOwn(metadata, key)) compact[key] = metadata[key];
  }
  for (const key of ["text", "line", "summary", "detail", "note"]) {
    const value = metadata[key];
    if (typeof value === "string") compact[key] = value.slice(0, 512);
  }
  return { ...event, metadata: compact as JsonObject };
}

function snapshotFrame(
  swarmId: string,
  state: BoardState,
  view: SwarmBoardView,
  resync: boolean,
): SwarmBoardFrame[] {
  const snapshot = state.model.snapshot();
  const data = {
    kind: "snapshot",
    protocol: SWARM_BOARD_PROTOCOL,
    swarmId,
    view,
    latestEventId: state.latestId ?? null,
    resync,
    snapshot,
  };
  return [
    ...(resync
      ? [{ event: "resync", data: { kind: "resync", protocol: SWARM_BOARD_PROTOCOL, swarmId } }]
      : []),
    { ...(state.latestId === undefined ? {} : { id: state.latestId }), event: "snapshot", data },
  ];
}

class BoardSubscriber implements SwarmBoardSubscription {
  private readonly queue: SwarmBoardFrame[] = [];
  private readonly waiters: Array<(frame: SwarmBoardFrame | undefined) => void> = [];
  private readonly lastQueuedByMember = new Map<string, number>();
  private closed = false;
  private sentAt = 0;

  constructor(
    private readonly state: BoardState,
    private readonly swarmId: string,
    private readonly view: SwarmBoardView,
    private readonly now: () => number,
    private readonly maxQueue: number,
  ) {}

  seed(frames: readonly SwarmBoardFrame[]): void {
    this.queue.push(...frames);
  }

  publish(event: SocietyTreeStreamEvent): void {
    if (this.closed || !matchesView(event, this.view)) return;
    const memberId = memberIdOf(event);
    if (this.view.kind === "summary" && memberId !== undefined && isProgressDelta(event)) {
      const at = Date.parse(event.timestamp);
      const instant = Number.isFinite(at) ? at : this.now();
      const previous = this.lastQueuedByMember.get(memberId);
      if (previous !== undefined && instant - previous < SWARM_BOARD_MEMBER_DELTA_MS) {
        for (let index = this.queue.length - 1; index >= 0; index -= 1) {
          const frame = this.queue[index];
          if (frame?.event !== event.kind || frame?.data === undefined) continue;
          const data = frame.data as SocietyTreeStreamEvent;
          if (memberIdOf(data) === memberId) {
            this.queue[index] = {
              id: eventId(event),
              event: event.kind,
              data: compactEvent(event),
            };
            return;
          }
        }
      }
      this.lastQueuedByMember.set(memberId, instant);
    }
    if (this.queue.length >= this.maxQueue) {
      this.queue.length = 0;
      this.lastQueuedByMember.clear();
      this.queue.push(...snapshotFrame(this.swarmId, this.state, this.view, true));
    } else {
      this.queue.push({
        id: eventId(event),
        event: event.kind,
        data: this.view.kind === "summary" ? compactEvent(event) : event,
      });
    }
    this.wake();
  }

  async next(): Promise<SwarmBoardFrame | undefined> {
    while (!this.closed) {
      const frame = this.queue.shift();
      if (frame === undefined) {
        const next = await new Promise<SwarmBoardFrame | undefined>((resolve) =>
          this.waiters.push(resolve),
        );
        if (next === undefined && this.closed) return undefined;
        if (next !== undefined) return this.throttle(next);
        continue;
      }
      return this.throttle(frame);
    }
    return undefined;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.state.subscribers.delete(this);
    this.wake();
  }

  private async throttle(frame: SwarmBoardFrame): Promise<SwarmBoardFrame> {
    if (this.view.kind !== "summary") return frame;
    const interval = 1_000 / SWARM_BOARD_SUMMARY_EVENTS_PER_SECOND;
    const delay = Math.max(0, interval - (Date.now() - this.sentAt));
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    this.sentAt = Date.now();
    return frame;
  }

  private wake(): void {
    while (this.waiters.length > 0 && (this.queue.length > 0 || this.closed)) {
      const waiter = this.waiters.shift();
      if (waiter === undefined) return;
      waiter(this.closed ? undefined : this.queue.shift());
    }
  }
}

export interface SwarmBoardStore {
  ensure(swarmId: string): void;
  append(swarmId: string, event: SocietyTreeStreamEvent): boolean;
  createEvent(input: {
    readonly swarmId: string;
    readonly runId?: string;
    readonly kind: string;
    readonly nodeId: string;
    readonly metadata?: SocietyTreeStreamEvent["metadata"];
    readonly timestamp?: string;
  }): SocietyTreeStreamEvent;
  subscribe(swarmId: string, view: SwarmBoardView, after?: string): SwarmBoardSubscription;
  members(swarmId: string, query?: SwarmBoardMemberQuery): SwarmBoardMemberPage;
  snapshot(swarmId: string): SocietyBoardSnapshot;
  close(): void;
}

export function createSwarmBoardStore(options: BoardStoreOptions = {}): SwarmBoardStore {
  const now = options.now ?? Date.now;
  const ringSize = Math.max(128, Math.floor(options.ringSize ?? SWARM_BOARD_RING_SIZE));
  const queueSize = Math.max(8, Math.floor(options.queueSize ?? SWARM_BOARD_QUEUE_SIZE));
  const boards = new Map<string, BoardState>();
  const stateFor = (swarmId: string): BoardState => {
    const existing = boards.get(swarmId);
    if (existing !== undefined) return existing;
    const state: BoardState = {
      model: new SocietyBoardModel({ clock: now, watchdogClock: "events" }),
      ring: [],
      identities: new Set(),
      nextSequenceByRun: new Map(),
      subscribers: new Set(),
    };
    boards.set(swarmId, state);
    return state;
  };
  const persist = (swarmId: string, event: SocietyTreeStreamEvent): void => {
    if (options.eventLogPath === undefined) return;
    mkdirSync(dirname(options.eventLogPath), { recursive: true });
    appendFileSync(
      options.eventLogPath,
      `${JSON.stringify({ swarmId, event })}\n`,
      "utf8",
    );
  };
  const appendToState = (
    swarmId: string,
    state: BoardState,
    event: SocietyTreeStreamEvent,
    durable: boolean,
  ): boolean => {
    if (event.protocol !== OMEGA_SOCIETY_TREE_EVENT_PROTOCOL) return false;
    const identity = eventId(event);
    if (state.identities.has(identity)) return false;
    if (durable) persist(swarmId, event);
    state.identities.add(identity);
    state.nextSequenceByRun.set(
      event.runId,
      Math.max(state.nextSequenceByRun.get(event.runId) ?? 0, event.sequence + 1),
    );
    state.ring.push(event);
    while (state.ring.length > ringSize) {
      const expired = state.ring.shift();
      if (expired !== undefined) state.identities.delete(eventId(expired));
    }
    state.latestId = identity;
    state.model.apply(event as SocietyBoardEvent);
    for (const subscriber of [...state.subscribers]) subscriber.publish(event);
    return true;
  };
  if (options.eventLogPath !== undefined && existsSync(options.eventLogPath)) {
    const contents = readFileSync(options.eventLogPath, "utf8");
    for (const [lineNumber, line] of contents.split("\n").entries()) {
      if (line.trim() === "") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new Error(`Corrupt swarm board log at line ${lineNumber + 1}.`);
      }
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        typeof (parsed as { readonly swarmId?: unknown }).swarmId !== "string" ||
        typeof (parsed as { readonly event?: unknown }).event !== "object" ||
        (parsed as { readonly event?: unknown }).event === null
      ) {
        throw new Error(`Corrupt swarm board log at line ${lineNumber + 1}.`);
      }
      const record = parsed as { readonly swarmId: string; readonly event: SocietyTreeStreamEvent };
      appendToState(record.swarmId, stateFor(record.swarmId), record.event, false);
    }
  }
  const findAfter = (state: BoardState, after: string | undefined): number => {
    if (after === undefined || after === "") return -1;
    return state.ring.findIndex((event) => eventId(event) === after);
  };

  return {
    ensure(swarmId): void {
      stateFor(swarmId);
    },

    append(swarmId, event): boolean {
      return appendToState(swarmId, stateFor(swarmId), event, true);
    },

    createEvent(input): SocietyTreeStreamEvent {
      const state = stateFor(input.swarmId);
      const runId = input.runId ?? `swarm:${input.swarmId}`;
      const sequence = state.nextSequenceByRun.get(runId) ?? 0;
      state.nextSequenceByRun.set(runId, sequence + 1);
      return {
        protocol: OMEGA_SOCIETY_TREE_EVENT_PROTOCOL,
        runId,
        sequence,
        timestamp: input.timestamp ?? new Date(now()).toISOString(),
        kind: input.kind as SocietyTreeStreamEvent["kind"],
        nodeId: input.nodeId,
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      };
    },

    subscribe(swarmId, view, after): SwarmBoardSubscription {
      const state = stateFor(swarmId);
      const subscriber = new BoardSubscriber(state, swarmId, view, now, queueSize);
      state.subscribers.add(subscriber);
      const index = findAfter(state, after);
      if (after !== undefined && index < 0) {
        subscriber.seed(snapshotFrame(swarmId, state, view, true));
      } else if (after === undefined || after === "") {
        subscriber.seed(snapshotFrame(swarmId, state, view, false));
      } else {
        subscriber.seed(
          state.ring
            .slice(index + 1)
            .filter((event) => matchesView(event, view))
            .map((event) => ({
              id: eventId(event),
              event: event.kind,
              data: view.kind === "summary" ? compactEvent(event) : event,
            })),
        );
      }
      return subscriber;
    },

    members(swarmId, query = {}): SwarmBoardMemberPage {
      const state = stateFor(swarmId);
      const limit = Math.min(200, Math.max(1, Math.floor(query.limit ?? 50)));
      const offset = query.cursor === undefined || query.cursor === "" ? 0 : Number(query.cursor);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid member cursor.");
      const filter: SocietyBoardFilter = {
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(query.squad === undefined ? {} : { nodeId: query.squad }),
        ...(query.q === undefined ? {} : { text: query.q }),
      };
      const view = state.model.view({ filter, offset, rows: limit });
      return {
        members: view.rows,
        nextCursor: view.hasMore ? String(offset + view.rows.length) : null,
        total: view.totalRows,
      };
    },

    snapshot(swarmId): SocietyBoardSnapshot {
      return stateFor(swarmId).model.snapshot();
    },

    close(): void {
      for (const state of boards.values())
        for (const subscriber of [...state.subscribers]) subscriber.close();
      boards.clear();
    },
  };
}

export function parseSwarmBoardView(value: string | null): SwarmBoardView {
  if (value === null || value === "summary") return { kind: "summary" };
  if (value.startsWith("squad:") && value.length > "squad:".length)
    return { kind: "squad", id: value.slice("squad:".length) };
  if (value.startsWith("member:") && value.length > "member:".length)
    return { kind: "member", id: value.slice("member:".length) };
  throw new Error("view must be summary, squad:<id>, or member:<id>");
}
