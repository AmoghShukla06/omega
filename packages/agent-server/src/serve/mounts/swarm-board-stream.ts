import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import {
  OMEGA_SOCIETY_TREE_EVENT_PROTOCOL,
  type JsonObject,
  type SocietyTreeStreamEvent,
} from "@omega/core";
import {
  SocietyBoardModel,
  type SocietyBoardEvent,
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
/** A viewer that keeps overflowing gets at most one fresh snapshot per interval, not one per overflow. */
export const SWARM_BOARD_RESYNC_INTERVAL_MS = 1_000;
const TEXT_CAP = 1_024;
/** Bulky result fields stay in the queue and artifacts; a board row only needs what the board shows. */
const BULKY_KEYS = new Set(["result", "output", "transcript", "messages"]);
const TOKEN_KEYS = ["tokensDelta", "tokenDelta", "tokens"] as const;
const USD_KEYS = ["usdDelta", "costUsd", "spendUsd", "usd"] as const;
const BOARD_STATUSES: ReadonlySet<string> = new Set<SocietyBoardStatus>([
  "running",
  "paused",
  "awaiting_approval",
  "over_budget",
  "stalled",
  "ok",
  "failed",
  "stopping",
  "stopped",
  "abandoned",
]);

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

/** One SSE frame: a canonical event, or a `snapshot` (optionally after a `resync` marker). */
export interface SwarmBoardFrame {
  readonly id?: string;
  readonly event: string;
  readonly data: unknown;
}

export interface SwarmBoardSubscription {
  next(): Promise<SwarmBoardFrame | undefined>;
  close(): void;
}

export interface SwarmBoardStoreOptions {
  readonly now?: () => number;
  readonly ringSize?: number;
  readonly queueSize?: number;
  /** SQLite file that keeps the board events next to the shard's queue. Undefined keeps memory only. */
  readonly databasePath?: string;
}

export interface SwarmBoardStore {
  ensure(swarmId: string): void;
  append(swarmId: string, event: SocietyTreeStreamEvent): boolean;
  createEvent(input: {
    readonly swarmId: string;
    readonly runId?: string;
    readonly kind: SocietyTreeStreamEvent["kind"];
    readonly nodeId: string;
    readonly metadata?: SocietyTreeStreamEvent["metadata"];
    readonly timestamp?: string;
  }): SocietyTreeStreamEvent;
  subscribe(swarmId: string, view: SwarmBoardView, after?: string): SwarmBoardSubscription;
  members(swarmId: string, query?: SwarmBoardMemberQuery): SwarmBoardMemberPage;
  snapshot(swarmId: string): SocietyBoardSnapshot;
  close(): void;
}

function eventId(event: Pick<SocietyTreeStreamEvent, "runId" | "sequence">): string {
  return `${event.runId}:${event.sequence}`;
}

function textOf(metadata: SocietyTreeStreamEvent["metadata"], key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function memberIdOf(event: SocietyTreeStreamEvent): string | undefined {
  const metadata = event.metadata;
  return (
    textOf(metadata, "memberId") ??
    textOf(metadata, "agentId") ??
    textOf(metadata, "taskId") ??
    textOf(metadata, "subtaskId")
  );
}

function matchesView(event: SocietyTreeStreamEvent, view: SwarmBoardView): boolean {
  if (view.kind === "summary") return true;
  if (view.kind === "member") return memberIdOf(event) === view.id;
  return event.nodeId === view.id;
}

function isProgressDelta(event: SocietyTreeStreamEvent): boolean {
  const kind = event.kind.toLowerCase();
  return kind.endsWith("task.progress") || kind.endsWith("member.delta");
}

/**
 * The stored form of an event: bulky result fields are dropped and long text is cut. A cut keeps a digest of the
 * whole value, so two different long requests never look the same to the approval fingerprint.
 */
function boardEvent(event: SocietyTreeStreamEvent): SocietyTreeStreamEvent {
  const metadata = event.metadata;
  if (metadata === undefined || metadata === null) return event;
  let changed = false;
  const compact: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (BULKY_KEYS.has(key)) {
      changed = true;
    } else if (typeof value === "string" && value.length > TEXT_CAP) {
      const digest = createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
      compact[key] = `${value.slice(0, TEXT_CAP)}… [sha256:${digest}]`;
      changed = true;
    } else {
      compact[key] = value;
    }
  }
  return changed ? { ...event, metadata: compact as JsonObject } : event;
}

function firstNumber(metadata: JsonObject, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = metadata[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

/** Folds a superseded progress delta into the newer one, so coalescing never loses a field or spend. */
function mergeProgress(
  older: SocietyTreeStreamEvent,
  newer: SocietyTreeStreamEvent,
): SocietyTreeStreamEvent {
  const before = older.metadata ?? {};
  const metadata: Record<string, unknown> = { ...before, ...newer.metadata };
  for (const [keys, total] of [
    [TOKEN_KEYS, "tokensDelta"],
    [USD_KEYS, "usdDelta"],
  ] as const) {
    const carried = firstNumber(before, keys);
    if (carried === undefined) continue;
    const current = firstNumber(newer.metadata ?? {}, keys) ?? 0;
    for (const key of keys) delete metadata[key];
    metadata[total] = carried + current;
  }
  return { ...newer, metadata: metadata as JsonObject };
}

/** A fixed-size ring of the newest canonical events, for Last-Event-ID resume. */
class EventRing {
  private readonly items: SocietyTreeStreamEvent[] = [];
  private start = 0;

  constructor(private readonly capacity: number) {}

  push(event: SocietyTreeStreamEvent): void {
    if (this.items.length < this.capacity) {
      this.items.push(event);
      return;
    }
    this.items[this.start] = event;
    this.start = (this.start + 1) % this.capacity;
  }

  /** Events after `id`, oldest first; undefined when `id` has left the ring. */
  after(id: string): SocietyTreeStreamEvent[] | undefined {
    const size = this.items.length;
    for (let back = 0; back < size; back += 1) {
      const index = (this.start + size - 1 - back) % size;
      if (eventId(this.items[index]!) !== id) continue;
      const out: SocietyTreeStreamEvent[] = [];
      for (let step = size - back; step < size; step += 1)
        out.push(this.items[(this.start + step) % size]!);
      return out;
    }
    return undefined;
  }
}

interface BoardState {
  readonly swarmId: string;
  readonly model: SocietyBoardModel;
  readonly ring: EventRing;
  /** The newest sequence applied per run: anything at or below it is a duplicate. */
  readonly appliedByRun: Map<string, number>;
  readonly nextSequenceByRun: Map<string, number>;
  readonly subscribers: Set<BoardSubscriber>;
  latestId?: string;
  /** Events stored since the last stored snapshot. */
  logged: number;
}

/** What a restarted hub needs besides the newest events: the folded board up to `eventSeq`. */
interface StoredBoard {
  readonly eventSeq: number;
  readonly snapshot: SocietyBoardSnapshot;
  readonly appliedByRun: readonly (readonly [string, number])[];
  readonly nextSequenceByRun: readonly (readonly [string, number])[];
  readonly latestId?: string;
}

function snapshotForView(state: BoardState, view: SwarmBoardView): SocietyBoardSnapshot {
  const full = state.model.snapshot();
  if (view.kind === "summary") return full;

  const members = full.members.filter((member) =>
    view.kind === "member" ? member.id === view.id : member.nodeId === view.id,
  );
  const memberIds = new Set(members.map((member) => member.id));
  const latest = (values: readonly string[]): string | null =>
    values.length === 0
      ? null
      : values.reduce((current, value) => (value > current ? value : current));
  const earliest = (values: readonly string[]): string | null =>
    values.length === 0
      ? null
      : values.reduce((current, value) => (value < current ? value : current));
  const progressAt = latest(
    members.flatMap((member) =>
      member.lines.filter((line) => line.kind === "progress").map((line) => line.at),
    ),
  );
  return {
    ...full,
    order: members.map((member) => member.id),
    members,
    needsYou: full.needsYou.filter((id) => memberIds.has(id)),
    ...(full.approvals === undefined
      ? {}
      : { approvals: full.approvals.filter((approval) => memberIds.has(approval.memberId)) }),
    lastProgressAt: progressAt,
    latestEventAt: latest(members.map((member) => member.lastEventAt)),
    swarmAlarm: null,
    totals: {
      ...full.totals,
      startedAt: earliest(members.map((member) => member.firstEventAt)),
      tokens: members.reduce((total, member) => total + member.spend.tokens, 0),
      usd: members.reduce((total, member) => total + member.spend.usd, 0),
      done: members.filter((member) => member.status === "ok").length,
      failed: members.filter((member) => member.status === "failed").length,
    },
  };
}

function snapshotFrames(
  state: BoardState,
  view: SwarmBoardView,
  resync: boolean,
): SwarmBoardFrame[] {
  const snapshot: SwarmBoardFrame = {
    ...(state.latestId === undefined ? {} : { id: state.latestId }),
    event: "snapshot",
    data: {
      kind: "snapshot",
      protocol: SWARM_BOARD_PROTOCOL,
      swarmId: state.swarmId,
      view,
      resync,
      latestEventId: state.latestId ?? null,
      snapshot: snapshotForView(state, view),
    },
  };
  if (!resync) return [snapshot];
  return [
    {
      event: "resync",
      data: { kind: "resync", protocol: SWARM_BOARD_PROTOCOL, swarmId: state.swarmId },
    },
    snapshot,
  ];
}

/**
 * One viewer's bounded queue. A summary viewer keeps only the newest queued delta per member and is paced at
 * {@link SWARM_BOARD_SUMMARY_EVENTS_PER_SECOND}. A queue that fills is dropped for a `resync` and a fresh snapshot,
 * built when the viewer next reads, so a slow viewer never costs the writer a snapshot.
 */
class BoardSubscriber implements SwarmBoardSubscription {
  private readonly queue: SwarmBoardFrame[] = [];
  private readonly queuedDelta = new Map<string, SwarmBoardFrame>();
  private pendingSnapshot: "open" | "resync" | undefined;
  private waiter: (() => void) | undefined;
  private closed = false;
  private sentAt = Number.NEGATIVE_INFINITY;
  private snapshotAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly state: BoardState,
    private readonly view: SwarmBoardView,
    private readonly maxQueue: number,
  ) {}

  open(backlog: readonly SocietyTreeStreamEvent[] | undefined): void {
    if (backlog === undefined) {
      this.pendingSnapshot = "open";
      return;
    }
    for (const event of backlog) this.publish(event);
  }

  resyncNow(): void {
    this.pendingSnapshot = "resync";
  }

  publish(event: SocietyTreeStreamEvent): void {
    // A pending snapshot is built from the model at read time, so it already holds this event.
    if (this.closed || this.pendingSnapshot !== undefined || !matchesView(event, this.view)) return;
    let data = event;
    const memberId = this.view.kind === "summary" ? memberIdOf(event) : undefined;
    const coalesce = memberId !== undefined && isProgressDelta(event);
    if (coalesce) {
      const queued = this.queuedDelta.get(memberId);
      if (queued !== undefined) {
        // Drop the older delta and append the merged one, so ids stay in order for Last-Event-ID.
        this.queue.splice(this.queue.indexOf(queued), 1);
        data = mergeProgress(queued.data as SocietyTreeStreamEvent, event);
      }
    }
    if (this.queue.length >= this.maxQueue) {
      this.queue.length = 0;
      this.queuedDelta.clear();
      this.pendingSnapshot = "resync";
    } else {
      const frame = { id: eventId(event), event: event.kind, data };
      this.queue.push(frame);
      if (coalesce) this.queuedDelta.set(memberId, frame);
    }
    this.wake();
  }

  async next(): Promise<SwarmBoardFrame | undefined> {
    while (!this.closed) {
      if (this.pendingSnapshot === "resync") {
        const wait = this.snapshotAt + SWARM_BOARD_RESYNC_INTERVAL_MS - Date.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        if (this.closed) break;
      }
      if (this.pendingSnapshot !== undefined) {
        const resync = this.pendingSnapshot === "resync";
        this.queue.push(...snapshotFrames(this.state, this.view, resync));
        this.pendingSnapshot = undefined;
        if (resync) this.snapshotAt = Date.now();
      }
      const frame = this.queue.shift();
      if (frame !== undefined) {
        const memberId = memberIdOf(frame.data as SocietyTreeStreamEvent);
        if (memberId !== undefined && this.queuedDelta.get(memberId) === frame)
          this.queuedDelta.delete(memberId);
        await this.pace();
        return frame;
      }
      await new Promise<void>((resolve) => {
        this.waiter = resolve;
      });
    }
    return undefined;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.queue.length = 0;
    this.queuedDelta.clear();
    this.state.subscribers.delete(this);
    this.wake();
  }

  private async pace(): Promise<void> {
    if (this.view.kind !== "summary") return;
    const gap = 1_000 / SWARM_BOARD_SUMMARY_EVENTS_PER_SECOND;
    const delay = this.sentAt + gap - Date.now();
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    this.sentAt = Date.now();
  }

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = undefined;
    waiter?.();
  }
}

interface BoardLog {
  append(swarmId: string, event: SocietyTreeStreamEvent): void;
  boards(): Iterable<{ readonly swarmId: string; readonly board: StoredBoard }>;
  events(): Iterable<{
    readonly seq: number;
    readonly swarmId: string;
    readonly event: SocietyTreeStreamEvent;
  }>;
  /** Keep `board` for everything stored so far and drop all but the newest `keep` events. */
  compact(swarmId: string, board: Omit<StoredBoard, "eventSeq">, keep: number): void;
  close(): void;
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
  close(): void;
}

/** Board events live in the hub's SQLite file beside the queue, so a restarted hub replays the same board. */
function openBoardLog(databasePath: string): BoardLog {
  if (databasePath !== ":memory:") mkdirSync(dirname(databasePath), { recursive: true });
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
    readonly DatabaseSync: new (path: string, options?: { timeout?: number }) => SqliteDatabase;
  };
  const db = new DatabaseSync(databasePath, { timeout: 5_000 });
  // The board is a view the hub can redo from its results; it does not wait for the disk on every progress line.
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec(`CREATE TABLE IF NOT EXISTS omega_swarm_board_events (
    event_seq INTEGER PRIMARY KEY AUTOINCREMENT,
    swarm_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    UNIQUE (swarm_id, run_id, sequence)
  );
  CREATE INDEX IF NOT EXISTS omega_swarm_board_events_by_swarm ON omega_swarm_board_events (swarm_id, event_seq);
  CREATE TABLE IF NOT EXISTS omega_swarm_board_snapshots (swarm_id TEXT PRIMARY KEY, board_json TEXT NOT NULL)`);
  const insert = db.prepare(
    "INSERT OR IGNORE INTO omega_swarm_board_events (swarm_id, run_id, sequence, payload_json) VALUES (?, ?, ?, ?)",
  );
  const all = db.prepare(
    "SELECT event_seq, swarm_id, payload_json FROM omega_swarm_board_events ORDER BY event_seq ASC",
  );
  const newest = db.prepare(
    "SELECT event_seq FROM omega_swarm_board_events WHERE swarm_id = ? ORDER BY event_seq DESC LIMIT 1 OFFSET ?",
  );
  const seqAt = (swarmId: string, back: number): number =>
    Number((newest.all(swarmId, back)[0] as { event_seq?: number } | undefined)?.event_seq ?? 0);
  return {
    append(swarmId, event): void {
      insert.run(swarmId, event.runId, event.sequence, JSON.stringify(event));
    },
    *boards() {
      for (const row of db
        .prepare("SELECT swarm_id, board_json FROM omega_swarm_board_snapshots")
        .all() as { swarm_id: string; board_json: string }[])
        yield { swarmId: row.swarm_id, board: JSON.parse(row.board_json) as StoredBoard };
    },
    compact(swarmId, board, keep): void {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare(
          "INSERT OR REPLACE INTO omega_swarm_board_snapshots (swarm_id, board_json) VALUES (?, ?)",
        ).run(swarmId, JSON.stringify({ ...board, eventSeq: seqAt(swarmId, 0) }));
        db.prepare(
          "DELETE FROM omega_swarm_board_events WHERE swarm_id = ? AND event_seq <= ?",
        ).run(swarmId, seqAt(swarmId, keep));
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    *events() {
      for (const row of all.all() as {
        event_seq: number;
        swarm_id: string;
        payload_json: string;
      }[]) {
        let event: unknown;
        try {
          event = JSON.parse(row.payload_json);
        } catch {
          event = undefined;
        }
        if (event === null || typeof event !== "object" || Array.isArray(event))
          throw new Error(`Corrupt swarm board event ${row.event_seq}.`);
        yield {
          seq: row.event_seq,
          swarmId: row.swarm_id,
          event: event as SocietyTreeStreamEvent,
        };
      }
    },
    close(): void {
      db.close();
    },
  };
}

export function createSwarmBoardStore(options: SwarmBoardStoreOptions = {}): SwarmBoardStore {
  const now = options.now ?? Date.now;
  const ringSize = Math.max(128, Math.floor(options.ringSize ?? SWARM_BOARD_RING_SIZE));
  const queueSize = Math.max(8, Math.floor(options.queueSize ?? SWARM_BOARD_QUEUE_SIZE));
  const boards = new Map<string, BoardState>();
  const log = options.databasePath === undefined ? undefined : openBoardLog(options.databasePath);
  const stateFor = (swarmId: string): BoardState => {
    const existing = boards.get(swarmId);
    if (existing !== undefined) return existing;
    const state: BoardState = {
      swarmId,
      model: new SocietyBoardModel({ clock: now, watchdogClock: "events" }),
      ring: new EventRing(ringSize),
      appliedByRun: new Map(),
      nextSequenceByRun: new Map(),
      subscribers: new Set(),
      logged: 0,
    };
    boards.set(swarmId, state);
    return state;
  };
  const apply = (state: BoardState, input: SocietyTreeStreamEvent, durable: boolean): boolean => {
    if (input.protocol !== OMEGA_SOCIETY_TREE_EVENT_PROTOCOL) return false;
    if (!Number.isSafeInteger(input.sequence) || input.sequence < 0) return false;
    const applied = state.appliedByRun.get(input.runId);
    if (applied !== undefined && input.sequence <= applied) return false;
    const event = boardEvent(input);
    if (durable) log?.append(state.swarmId, event);
    state.appliedByRun.set(event.runId, event.sequence);
    state.nextSequenceByRun.set(
      event.runId,
      Math.max(state.nextSequenceByRun.get(event.runId) ?? 0, event.sequence + 1),
    );
    state.ring.push(event);
    state.latestId = eventId(event);
    state.model.apply(event as SocietyBoardEvent);
    for (const subscriber of state.subscribers) subscriber.publish(event);
    state.logged += 1;
    // The log holds a snapshot and at most about two rings of events, however long the swarm runs. A large board waits
    // for more events, so a snapshot's cost stays spread over the events that made it.
    if (
      durable &&
      log !== undefined &&
      state.logged >= Math.max(ringSize, 2 * state.model.members.size)
    )
      compact(state, log);
    return true;
  };
  const compact = (state: BoardState, to: BoardLog): void => {
    state.logged = 0;
    try {
      to.compact(
        state.swarmId,
        {
          snapshot: state.model.snapshot(),
          appliedByRun: [...state.appliedByRun],
          nextSequenceByRun: [...state.nextSequenceByRun],
          ...(state.latestId === undefined ? {} : { latestId: state.latestId }),
        },
        ringSize,
      );
    } catch {
      // The events are all still stored; the next full ring compacts them.
    }
  };
  const folded = new Map<string, number>();
  for (const { swarmId, board } of log?.boards() ?? []) {
    const state = stateFor(swarmId);
    state.model.restore(board.snapshot);
    for (const [run, sequence] of board.appliedByRun) state.appliedByRun.set(run, sequence);
    for (const [run, sequence] of board.nextSequenceByRun)
      state.nextSequenceByRun.set(run, sequence);
    if (board.latestId !== undefined) state.latestId = board.latestId;
    folded.set(swarmId, board.eventSeq);
  }
  for (const { seq, swarmId, event } of log?.events() ?? []) {
    const state = stateFor(swarmId);
    // The snapshot already holds an older event: it only refills the ring that resumes viewers.
    if (seq <= (folded.get(swarmId) ?? 0)) state.ring.push(event);
    else apply(state, event, false);
  }

  return {
    ensure(swarmId): void {
      stateFor(swarmId);
    },

    append(swarmId, event): boolean {
      return apply(stateFor(swarmId), event, true);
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
        kind: input.kind,
        nodeId: input.nodeId,
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      };
    },

    subscribe(swarmId, view, after): SwarmBoardSubscription {
      const state = stateFor(swarmId);
      const subscriber = new BoardSubscriber(state, view, queueSize);
      if (after === undefined || after === "") {
        subscriber.open(undefined);
      } else {
        const backlog = state.ring.after(after);
        // An id that has left the ring (or was never issued) cannot resume without a gap: start from a snapshot.
        // A summary viewer's ids skip the deltas it coalesced, so it replays only when it already holds the newest.
        if (backlog === undefined || (view.kind === "summary" && backlog.length > 0))
          subscriber.resyncNow();
        else subscriber.open(backlog);
      }
      state.subscribers.add(subscriber);
      return subscriber;
    },

    members(swarmId, query = {}): SwarmBoardMemberPage {
      const state = stateFor(swarmId);
      const limit = Math.min(200, Math.max(1, Math.floor(query.limit ?? 50)));
      const offset = query.cursor === undefined || query.cursor === "" ? 0 : Number(query.cursor);
      if (!Number.isSafeInteger(offset) || offset < 0)
        throw new RangeError("Invalid member cursor.");
      const status = Object.hasOwn(query, "status") ? query.status : undefined;
      const view = state.model.view({
        filter: {
          ...(status === undefined ? {} : { status }),
          ...(query.squad === undefined ? {} : { nodeId: query.squad }),
          ...(query.q === undefined ? {} : { text: query.q }),
        },
        offset,
        rows: limit,
      });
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
      log?.close();
    },
  };
}

/** Folds one stream frame into a viewer's board model: a snapshot replaces it, an event applies to it. */
export function foldSwarmBoardFrame(model: SocietyBoardModel, frame: SwarmBoardFrame): void {
  if (frame.event === "resync") return;
  if (frame.event === "snapshot") {
    model.restore((frame.data as { readonly snapshot: SocietyBoardSnapshot }).snapshot);
    return;
  }
  model.apply(frame.data as SocietyBoardEvent);
}

export function parseSwarmBoardView(value: string | null): SwarmBoardView {
  if (value === null || value === "summary") return { kind: "summary" };
  if (value.startsWith("squad:") && value.length > "squad:".length)
    return { kind: "squad", id: value.slice("squad:".length) };
  if (value.startsWith("member:") && value.length > "member:".length)
    return { kind: "member", id: value.slice("member:".length) };
  throw new RangeError("view must be summary, squad:<id>, or member:<id>.");
}

export function parseSwarmBoardMemberQuery(params: URLSearchParams): SwarmBoardMemberQuery {
  const status = params.get("status");
  if (status !== null && !BOARD_STATUSES.has(status))
    throw new RangeError("Invalid member status.");
  const limitText = params.get("limit");
  const limit = limitText === null ? undefined : Number(limitText);
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 200))
    throw new RangeError("limit must be an integer from 1 to 200.");
  const cursor = params.get("cursor");
  if (cursor !== null && !/^\d{1,15}$/u.test(cursor))
    throw new RangeError("cursor must be a non-negative integer.");
  const squad = params.get("squad");
  const q = params.get("q");
  return {
    ...(status === null ? {} : { status: status as SocietyBoardStatus }),
    ...(squad === null ? {} : { squad }),
    ...(q === null ? {} : { q }),
    ...(cursor === null ? {} : { cursor }),
    ...(limit === undefined ? {} : { limit }),
  };
}

function sseFrame(frame: SwarmBoardFrame): string {
  const id = frame.id === undefined ? "" : `id: ${frame.id.replace(/[\r\n]/gu, "")}\n`;
  const event = /^[A-Za-z0-9._-]+$/u.test(frame.event) ? frame.event : "message";
  return `${id}event: ${event}\ndata: ${JSON.stringify(frame.data)}\n\n`;
}

/** Writes a subscription as SSE until the client goes away, waiting for drain so a slow socket queues upstream. */
export async function writeSwarmBoardStream(
  response: ServerResponse,
  headers: Readonly<Record<string, string>>,
  subscription: SwarmBoardSubscription,
): Promise<void> {
  let ended = false;
  const close = (): void => {
    ended = true;
    subscription.close();
  };
  response.once("close", close);
  if (!response.headersSent) {
    response.writeHead(200, {
      ...headers,
      "cache-control": "no-cache, no-store",
      "content-type": "text/event-stream; charset=utf-8",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
  }
  const heartbeat = setInterval(() => {
    if (!ended && !response.destroyed && !response.writableEnded) response.write(": heartbeat\n\n");
  }, 15_000);
  heartbeat.unref();
  try {
    while (!ended && !response.destroyed && !response.writableEnded) {
      const frame = await subscription.next();
      if (frame === undefined) break;
      if (!response.write(sseFrame(frame)) && !ended)
        await new Promise<void>((resolve) => {
          const done = (): void => {
            response.off("drain", done);
            response.off("close", done);
            resolve();
          };
          response.once("drain", done);
          response.once("close", done);
        });
    }
  } finally {
    clearInterval(heartbeat);
    subscription.close();
    response.off("close", close);
    if (!response.destroyed && !response.writableEnded) response.end();
  }
}
