import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createArtifactFs,
  type ArtifactFS,
  createTenantLeaseManager,
  createTenantLeaseSqliteStore,
  createWorkQueue,
  createWorkQueueSqliteEventStore,
  shardForKey,
  type JsonObject,
  type SocietyTreeStreamEvent,
  type TenantLeaseManager,
  type TenantLeaseStore,
  type ShardWorkQueue,
  type WorkQueueItem,
  type WorkQueueItemPriority,
} from "@omega/core";
import {
  SWARM_BOARD_MEMBER_DELTA_MS,
  createSwarmBoardStore,
  parseSwarmBoardMemberQuery,
  parseSwarmBoardView,
  writeSwarmBoardStream,
  type SwarmBoardMemberPage,
  type SwarmBoardMemberQuery,
  type SwarmBoardStore,
  type SwarmBoardSubscription,
  type SwarmBoardView,
} from "./swarm-board-stream.js";
import {
  SWARM_MEMBER_ACTIONS,
  SWARM_SWARM_ACTIONS,
  SwarmControlLedger,
  type SwarmControlAction,
  type SwarmControlMember,
  type SwarmControlReceipt,
  type SwarmControlScope,
  type SwarmControlStatus,
  type SwarmParking,
  type SwarmSteerNote,
} from "./swarm-control.js";
import { createAgentMailboxRoutes, type AgentMailboxRoutesOptions } from "./swarm-mailbox.js";
import { SwarmDatabase, SwarmResultStore, type SwarmSettledItem } from "./swarm-state.js";
import type { ServeMount, ServeMountContext } from "./types.js";

export type {
  SwarmControlAction,
  SwarmControlReceipt,
  SwarmControlScope,
  SwarmControlStatus,
  SwarmSteerNote,
} from "./swarm-control.js";

export const SWARM_PROTOCOL = "omega-swarm/v1" as const;
export const SWARM_PREFIX = "/swarm/v1";
export const SWARM_LEASE_WAIT_MS = 25_000;
const MAX_BODY_BYTES = 1 << 20;
/** A worker's transcript upload is the one larger body: up to 8 Mi characters, JSON-escaped. */
const MAX_TRANSCRIPT_BODY_BYTES = 32 << 20;
const PROGRESS_LINE_CHARS = 200;
/**
 * A worker sends a member's progress at most once per {@link SWARM_BOARD_MEMBER_DELTA_MS}; the hub stores and shows at
 * most two in that window, so network jitter never drops an update while a faster sender is still answered but not stored.
 */
const PROGRESS_MIN_GAP_MS = SWARM_BOARD_MEMBER_DELTA_MS / 2;
/** The latest progress is kept for this many members across all swarms, oldest dropped first. */
const MAX_PROGRESS_MEMBERS = 50_000;
const SWARM_META = "__omegaSwarm";
const SWARM_AUTH_KIND = "swarm-auth";
const SHARD_PREFIX = "swarm:";
/** `lastError` of a member an operator stopped: its board row is the control event, not a failure. */
const STOPPED = "stopped_by_operator";
/** How often the hub sweeps the leases of its shards, so a dead worker is noticed while nobody polls. */
const SWEEP_MS = 1_000;
/** The queue drops its settled history (the results keep it) after this many, or after a minute with any history. */
const CHECKPOINT_SETTLED = 1_000;
const CHECKPOINT_MS = 60_000;

export interface SwarmDispatchInput {
  readonly swarmId: string;
  readonly nodeId: string;
  readonly subtaskId: string;
  readonly kind: string;
  readonly payload: JsonObject;
  readonly labels?: Readonly<Record<string, string>>;
  readonly priority?: WorkQueueItemPriority;
  readonly maxAttempts?: number;
}

export interface SwarmWorkItem {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly swarmId: string;
  readonly nodeId: string;
  readonly subtaskId: string;
  readonly kind: string;
  readonly payload: JsonObject;
  readonly labels: Readonly<Record<string, string>>;
  /** Operator steer notes for this member. Each stays with the hub until a heartbeat acknowledges its id. */
  readonly steerNotes?: readonly SwarmSteerNote[];
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly state: WorkQueueItem["state"];
}

export interface SwarmDemandEntry {
  readonly requires: Readonly<Record<string, string>>;
  readonly queued: number;
  readonly leased: number;
}

export interface SwarmLeaseRequest {
  readonly swarmId: string;
  readonly workerId: string;
  readonly shard?: number;
  readonly kind?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly waitMs?: number;
  /** False for a worker that cannot take a note once a member runs; the hub then refuses to steer that member. */
  readonly steerable?: boolean;
  /** Ends the wait when the caller has gone away, so no work is leased to nobody. */
  readonly signal?: AbortSignal;
}

export interface SwarmLease {
  readonly item: SwarmWorkItem;
  readonly leaseId: string;
  readonly leaseExpiresAt: number;
  readonly fence: number;
  readonly shard: number;
}

export interface SwarmResult {
  readonly sequence: number;
  readonly swarmId: string;
  readonly taskId: string;
  readonly status: "done" | "failed" | "dead";
  readonly at: number;
  readonly result?: JsonObject;
  readonly error?: string;
}

export type {
  SwarmBoardMemberPage,
  SwarmBoardMemberQuery,
  SwarmBoardView,
} from "./swarm-board-stream.js";

export interface SwarmHeartbeat {
  readonly renewed: number;
  readonly lost: number;
  /** Leases the worker no longer holds (stopped, retried, reassigned or expired): abort their members. */
  readonly lostLeases?: readonly string[];
  /** Unacknowledged steer notes for live leases, by lease id: fold them into each member's next input, then ack them. */
  readonly steer?: Readonly<Record<string, readonly SwarmSteerNote[]>>;
}

/** One operator verb. A member target is a subtask id, idempotency key or item id; a squad is `labels.squad` or the node. */
export interface SwarmControlInput {
  readonly swarmId: string;
  readonly scope: SwarmControlScope;
  readonly action: SwarmControlAction;
  readonly actor: string;
  readonly targetId?: string;
  readonly note?: string;
  readonly reason?: string;
  /** Narrows a member named by its subtask id to one node: subtask ids are only unique within their node. */
  readonly nodeId?: string;
  /** For reassign: labels merged over the member's, so a different worker pool takes it. */
  readonly labels?: Readonly<Record<string, string>>;
}

export interface SwarmControlResult {
  readonly swarmId: string;
  readonly scope: SwarmControlScope;
  readonly action: SwarmControlAction;
  readonly status: SwarmControlStatus;
  readonly targetId?: string;
  readonly members: readonly string[];
  readonly receipt: SwarmControlReceipt;
  readonly events: readonly SocietyTreeStreamEvent[];
}

export interface SwarmHubOptions {
  readonly shardCount?: number;
  readonly ownerId?: string;
  readonly databasePath?: string;
  readonly queue?: ShardWorkQueue;
  readonly leaseStore?: TenantLeaseStore;
  readonly now?: () => number;
  readonly operatorToken?: string;
  /** Where worker transcripts are stored. Default: next to `databasePath`, else a temporary directory removed on close. */
  readonly artifacts?: ArtifactFS;
  readonly board?: {
    readonly ringSize?: number;
    readonly queueSize?: number;
    /** Where board events persist. Defaults to `databasePath`; omitted with no database keeps memory only. */
    readonly databasePath?: string;
  };
}

/** The latest coalesced progress a worker reported for one leased member. */
export interface SwarmProgress {
  readonly swarmId: string;
  readonly taskId: string;
  readonly workerId: string;
  readonly status: "running" | "completed" | "failed";
  readonly lastLine?: string;
  readonly toolName?: string;
  readonly tokens?: { readonly input: number; readonly output: number };
  readonly at: number;
}

/** Fields a worker sends for the lease it holds; the hub refuses them once the lease is gone. */
export interface SwarmHeldLease {
  readonly swarmId: string;
  readonly workerId: string;
  readonly leaseId: string;
  readonly fence: number;
}

export interface SwarmHub {
  readonly shardCount: number;
  readonly ownerId: string;
  createSwarm(
    swarmId: string,
    token?: string,
  ): { readonly swarmId: string; readonly token: string };
  enqueue(input: SwarmDispatchInput): {
    readonly item: SwarmWorkItem;
    readonly deduped: boolean;
    readonly shard: number;
  };
  lease(request: SwarmLeaseRequest): Promise<SwarmLease | undefined>;
  renew(input: {
    readonly swarmId: string;
    readonly leaseId: string;
    readonly fence: number;
  }): WorkQueueItem;
  complete(input: {
    readonly swarmId: string;
    readonly leaseId: string;
    readonly fence: number;
    readonly result?: JsonObject;
  }): WorkQueueItem;
  fail(input: {
    readonly swarmId: string;
    readonly leaseId: string;
    readonly fence: number;
    readonly error: string;
    readonly retryable?: boolean;
    readonly retryInMs?: number;
  }): WorkQueueItem;
  heartbeat(input: {
    readonly swarmId: string;
    readonly workerId: string;
    readonly leases: readonly {
      readonly leaseId: string;
      readonly fence: number;
      /** Ids of the steer notes the member's input now holds. */
      readonly ack?: readonly number[];
    }[];
  }): SwarmHeartbeat;
  results(swarmId: string, after?: number): readonly SwarmResult[];
  appendEvent(swarmId: string, event: SocietyTreeStreamEvent): boolean;
  createEvent(input: Parameters<SwarmBoardStore["createEvent"]>[0]): SocietyTreeStreamEvent;
  subscribeEvents(swarmId: string, view: SwarmBoardView, after?: string): SwarmBoardSubscription;
  queryMembers(swarmId: string, query?: SwarmBoardMemberQuery): SwarmBoardMemberPage;
  /** Apply one operator verb to the swarm's leases; it emits `agent.control` and writes a chained receipt. */
  control(input: SwarmControlInput): SwarmControlResult;
  /** The planner stopped waiting for this member: end it as `stop` does. False when it is not queued or running. */
  cancel(swarmId: string, idempotencyKey: string): boolean;
  /** The swarm's `agent.control` events, for its board. */
  controlEvents(swarmId: string, after?: number): readonly SocietyTreeStreamEvent[];
  receipts(swarmId: string): readonly SwarmControlReceipt[];
  authorize(swarmId: string, token: string | undefined): boolean;
  /** Whether any swarm has this token: enough to read a request's body, never enough to act on a swarm. */
  knowsToken(token: string | undefined): boolean;
  /** Live queue pressure grouped by each item's `requires` labels, for the worker pool reconciler. */
  demand(swarmId: string): readonly SwarmDemandEntry[];
  /** Workers that hold a live lease: a pool that shrinks must not end these. */
  busyWorkers(swarmId: string): readonly string[];
  owns(swarmId: string, shard: number, fence?: number): boolean;
  /**
   * Record a worker's coalesced progress for a member it holds and show it on the board as one delta. A running update
   * less than half a second after the last one is not accepted; its token counts (running totals) carry into the next.
   */
  progress(input: SwarmHeldLease & Omit<SwarmProgress, "swarmId" | "taskId" | "workerId" | "at">): {
    readonly accepted: boolean;
    readonly progress: SwarmProgress;
  };
  /** The latest progress of every member of a swarm that reported any. */
  progressOf(swarmId: string): readonly SwarmProgress[];
  /** Store a member's transcript for the worker that holds it; returns the artifact id. */
  storeTranscript(
    input: SwarmHeldLease & { readonly content: string },
  ): Promise<{ readonly artifactId: string; readonly sha256: string; readonly sizeBytes: number }>;
  /** A stored transcript of this swarm, or undefined when the swarm stored none under that id. */
  readTranscript(swarmId: string, artifactId: string): Promise<string | undefined>;
  close(): void;
}

class SwarmHubError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "SwarmHubError";
  }
}

interface SwarmMeta {
  readonly swarmId: string;
  readonly nodeId: string;
  readonly subtaskId: string;
  readonly labels: Readonly<Record<string, string>>;
}

type EncodedPayload = JsonObject & { readonly [SWARM_META]: JsonObject };

function own<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && Object.hasOwn(descriptor, "value")
    ? descriptor.value
    : undefined;
}

function text(value: unknown, field: string, max = 256): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > max ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new SwarmHubError("invalid_request", 400, `Invalid ${field}.`);
  }
  return value.trim();
}

function swarmId(value: unknown): string {
  const id = text(value, "swarmId", 128);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(id))
    throw new SwarmHubError("invalid_request", 400, "Invalid swarmId.");
  return id;
}

function shardOf(value: unknown, shardCount: number): number {
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) >= shardCount) {
    throw new SwarmHubError("invalid_request", 400, "Invalid shard.");
  }
  return value as number;
}

function labelsOf(value: unknown): Readonly<Record<string, string>> {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new SwarmHubError("invalid_request", 400, "labels must be an object.");
  const labels: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (
      !/^[A-Za-z0-9_.-]{1,64}$/u.test(key) ||
      typeof raw !== "string" ||
      raw.length > 256 ||
      /[\u0000-\u001f\u007f]/u.test(raw)
    ) {
      throw new SwarmHubError("invalid_request", 400, "Invalid labels.");
    }
    labels[key] = raw;
  }
  return labels;
}

function squadOf(meta: SwarmMeta): string {
  return meta.labels.squad ?? meta.nodeId;
}

/**
 * Labels that describe a member rather than the machine it needs: a worker that names one takes only members that
 * match, and a worker that names none takes any. Every other label on an item is a requirement.
 */
const DESCRIPTIVE_LABELS: ReadonlySet<string> = new Set(["role", "squad"]);

/** The labels an item requires of its worker: all but the descriptive ones. */
function requiredLabels(
  labels: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.entries(labels).filter(([key]) => !DESCRIPTIVE_LABELS.has(key)));
}

function labelsMatch(
  item: Readonly<Record<string, string>>,
  offered: Readonly<Record<string, string>>,
): boolean {
  // A worker takes an item when it carries every label the item requires and names no different value for the rest.
  return Object.entries(item).every(([key, value]) =>
    offered[key] === undefined ? DESCRIPTIVE_LABELS.has(key) : offered[key] === value,
  );
}

function shardKey(swarm: string, shard: number): string {
  return `${SHARD_PREFIX}${swarm}#${shard}`;
}

function tokenDigest(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function isLoopbackAddress(address: string | undefined): boolean {
  return (
    address !== undefined &&
    (address === "::1" || /^(?:::ffff:)?127(?:\.\d{1,3}){3}$/u.test(address))
  );
}

const FORWARDING_HEADERS = [
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
];

/**
 * Whether the bearer token crossed the network encrypted, as far as this server can prove it: TLS ended here, or the
 * peer is this machine and no proxy stands in between, or the operator serves an `https:` public origin and its proxy
 * says the client used https. The Host header proves nothing: the caller writes it.
 */
function swarmRequestIsSecure(req: IncomingMessage, publicOrigin: string | undefined): boolean {
  const socket = req.socket as
    | { readonly encrypted?: boolean; readonly remoteAddress?: string }
    | undefined;
  if (socket?.encrypted === true) return true;
  const headers = req.headers ?? {};
  if (!FORWARDING_HEADERS.some((name) => Object.hasOwn(headers, name)))
    return isLoopbackAddress(socket?.remoteAddress);
  return (
    publicOrigin?.startsWith("https:") === true &&
    Object.hasOwn(headers, "x-forwarded-proto") &&
    String(headers["x-forwarded-proto"])
      .split(",")
      .every((hop) => hop.trim().toLowerCase() === "https")
  );
}

function encodePayload(
  input: SwarmDispatchInput,
  labels: Readonly<Record<string, string>>,
): EncodedPayload {
  if (Object.hasOwn(input.payload, SWARM_META))
    throw new SwarmHubError("invalid_request", 400, "payload uses a reserved swarm field.");
  return {
    ...input.payload,
    [SWARM_META]: {
      swarmId: input.swarmId,
      nodeId: input.nodeId,
      subtaskId: input.subtaskId,
      labels,
    } as unknown as JsonObject,
  };
}

function decodeItem(item: WorkQueueItem): {
  readonly meta: SwarmMeta;
  readonly payload: JsonObject;
} {
  const raw = item.payload[SWARM_META];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    throw new SwarmHubError("corrupt_item", 500, "Swarm work item metadata is invalid.");
  const meta = raw as Partial<SwarmMeta>;
  if (
    typeof meta.swarmId !== "string" ||
    typeof meta.nodeId !== "string" ||
    typeof meta.subtaskId !== "string" ||
    meta.labels === undefined
  ) {
    throw new SwarmHubError("corrupt_item", 500, "Swarm work item metadata is invalid.");
  }
  const payload = { ...item.payload };
  delete payload[SWARM_META];
  return {
    meta: {
      swarmId: meta.swarmId,
      nodeId: meta.nodeId,
      subtaskId: meta.subtaskId,
      labels: labelsOf(meta.labels),
    },
    payload,
  };
}

/** A board member is one node's subtask: subtask ids repeat across nodes, so the node is part of the id. */
function memberOf(meta: SwarmMeta): string {
  return `${meta.nodeId}/${meta.subtaskId}`;
}

function publicItem(
  item: WorkQueueItem,
  steerNotes: readonly SwarmSteerNote[] = [],
): SwarmWorkItem {
  const { meta, payload } = decodeItem(item);
  return {
    id: item.id,
    idempotencyKey: item.idempotencyKey,
    swarmId: meta.swarmId,
    nodeId: meta.nodeId,
    subtaskId: meta.subtaskId,
    kind: item.kind,
    payload,
    labels: meta.labels,
    ...(steerNotes.length === 0 ? {} : { steerNotes: [...steerNotes] }),
    attempts: item.attempts,
    maxAttempts: item.maxAttempts,
    state: item.state,
  };
}

function bearer(req: IncomingMessage): string | undefined {
  const authorization = req.headers.authorization;
  if (typeof authorization !== "string") return undefined;
  const match = /^Bearer ([^\s]+)$/u.exec(authorization);
  return match?.[1];
}

async function readJson(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<JsonObject> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes)
      throw new SwarmHubError("body_too_large", 413, "Request body is too large.");
    chunks.push(bytes);
  }
  if (size === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  } catch {
    throw new SwarmHubError("invalid_request", 400, "Request body is not valid JSON.");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    throw new SwarmHubError("invalid_request", 400, "Request body must be an object.");
  return parsed as JsonObject;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resultOf({ item, sequence, at }: SwarmSettledItem): SwarmResult {
  const { meta } = decodeItem(item);
  return {
    sequence,
    swarmId: meta.swarmId,
    taskId: item.idempotencyKey,
    status: item.state === "done" ? "done" : item.state === "dead" ? "dead" : "failed",
    at,
    ...(item.result === undefined ? {} : { result: item.result }),
    ...(item.lastError === undefined ? {} : { error: item.lastError }),
  };
}

/** The hub's file holds members' prompts, results and mail, so only the server's own user may read it. */
function keepPrivate(file: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  try {
    closeSync(openSync(file, "wx", 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // By path: closing a descriptor on a file SQLite has open would drop this process's locks on it.
    chmodSync(file, 0o600);
  }
}

export function createSwarmHub(options: SwarmHubOptions = {}): SwarmHub {
  const shardCount = Math.max(1, Math.min(10_000, Math.floor(options.shardCount ?? 1)));
  const now = options.now ?? Date.now;
  const ownerId = text(
    (Object.hasOwn(options, "ownerId") ? options.ownerId : undefined) ??
      `omega-serve-${process.pid}`,
    "ownerId",
  );
  const databasePath = options.databasePath;
  if (databasePath !== undefined && databasePath !== ":memory:") keepPrivate(databasePath);
  const queueStore =
    options.queue === undefined && databasePath !== undefined
      ? createWorkQueueSqliteEventStore({ databasePath })
      : undefined;
  const leaseStore =
    options.leaseStore ??
    (databasePath === undefined
      ? createTenantLeaseSqliteStore({ databasePath: ":memory:" })
      : createTenantLeaseSqliteStore({ databasePath }));
  const queue =
    options.queue ??
    createWorkQueue({
      takeoverGrace: true,
      ...(queueStore === undefined ? {} : { eventStore: queueStore }),
    });
  const manager: TenantLeaseManager = createTenantLeaseManager({
    store: leaseStore,
    ownerId,
    clock: now,
  });
  const database = new SwarmDatabase(databasePath);
  const results = new SwarmResultStore(database);
  const tokens = new Map<string, string>();
  const authDigests = new Map<string, string>();
  const resultWaiters = new Map<string, Set<() => void>>();
  /** Settled items the queue still holds whose result is kept, so each is looked at once. */
  const kept = new Set<string>();
  let settledSinceCheckpoint = 0;
  let checkpointAt = now();
  /** Per member: its latest progress, and the running token total its current lease reported (the board adds growth). */
  const progressByItem = new Map<
    string,
    { readonly progress: SwarmProgress; readonly leaseId: string; readonly tokens: number }
  >();
  let artifactDir: string | undefined;
  let artifactStore = options.artifacts;
  const artifacts = (): ArtifactFS => {
    if (artifactStore !== undefined) return artifactStore;
    const root =
      databasePath !== undefined && databasePath !== ":memory:"
        ? `${databasePath}.artifacts`
        : (artifactDir = mkdtempSync(path.join(tmpdir(), "omega-swarm-artifacts-")));
    mkdirSync(root, { recursive: true, mode: 0o700 });
    return (artifactStore = createArtifactFs({ root }));
  };
  // The lease a worker names must still be live, in its swarm, under the shard fence it was issued with.
  const heldLease = (
    input: Omit<SwarmHeldLease, "workerId">,
  ): { readonly item: WorkQueueItem; readonly meta: SwarmMeta } => {
    const id = swarmId(input.swarmId);
    const leaseId = text(input.leaseId, "leaseId");
    if (!Number.isInteger(input.fence))
      throw new SwarmHubError("invalid_request", 400, "fence must be an integer.");
    const item = queue.getByLease(leaseId);
    if (item === undefined) throw new SwarmHubError("unknown_lease", 404, "Unknown swarm lease.");
    const { meta } = decodeItem(item);
    if (meta.swarmId !== id) throw new SwarmHubError("unknown_lease", 404, "Unknown swarm lease.");
    assertOwned(id, shardForKey(meta.nodeId, shardCount), input.fence);
    if (item.leaseExpiresAt !== undefined && now() > item.leaseExpiresAt)
      throw new SwarmHubError("lease_expired", 409, "The swarm lease has expired.");
    return { item, meta };
  };
  const boardDatabasePath =
    options.board?.databasePath ?? (databasePath === ":memory:" ? undefined : databasePath);
  const board = createSwarmBoardStore({
    now,
    ...(options.board?.ringSize === undefined ? {} : { ringSize: options.board.ringSize }),
    ...(options.board?.queueSize === undefined ? {} : { queueSize: options.board.queueSize }),
    ...(boardDatabasePath === undefined ? {} : { databasePath: boardDatabasePath }),
  });
  // Control events are minted by the board, so they continue the swarm's one run and sequence with its task events.
  const ledger = new SwarmControlLedger(database, (input) => board.createEvent(input));
  const boardEvent = (
    swarm: string,
    kind: SocietyTreeStreamEvent["kind"],
    nodeId: string,
    metadata: JsonObject,
  ): boolean => {
    try {
      return board.append(swarm, board.createEvent({ swarmId: swarm, kind, nodeId, metadata }));
    } catch {
      // The board is a view of the queue: a failed board write never undoes or fails the queue transition.
      return false;
    }
  };

  const owned = (swarm: string, shard: number, fence?: number): boolean => {
    const current = leaseStore.read(shardKey(swarm, shard));
    return current?.ownerId === ownerId && (fence === undefined || current.token === fence);
  };
  const assertOwned = (swarm: string, shard: number, fence?: number): number => {
    const current = leaseStore.read(shardKey(swarm, shard));
    if (current?.ownerId !== ownerId)
      throw new SwarmHubError("shard_not_owned", 409, "This server does not own the swarm shard.");
    if (fence !== undefined && current.token !== fence)
      throw new SwarmHubError("stale_fence", 409, "The swarm shard fence is stale.");
    return current.token;
  };
  const ensureOwnership = (swarm: string, shard: number): number => {
    const key = shardKey(swarm, shard);
    const current = leaseStore.read(key);
    if (current?.ownerId === ownerId && manager.isHeld(key)) return current.token;
    if (manager.tryAcquire(key) === undefined)
      throw new SwarmHubError("shard_not_owned", 409, "This server does not own the swarm shard.");
    return assertOwned(swarm, shard);
  };
  const authDigestFor = (swarm: string): string | undefined => {
    const local = authDigests.get(swarm);
    if (local !== undefined) return local;
    for (let shard = 0; shard < shardCount; shard += 1) {
      const entries = leaseStore.readFenced(shardKey(swarm, shard));
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const payload = entries[index]?.payload;
        if (
          payload !== null &&
          typeof payload === "object" &&
          !Array.isArray(payload) &&
          (payload as Record<string, unknown>).kind === SWARM_AUTH_KIND &&
          (payload as Record<string, unknown>).swarmId === swarm &&
          typeof (payload as Record<string, unknown>).tokenDigest === "string"
        ) {
          const digest = (payload as Record<string, unknown>).tokenDigest as string;
          authDigests.set(swarm, digest);
          return digest;
        }
      }
    }
    return undefined;
  };
  const rememberToken = (swarm: string, token: string): void => {
    const digest = tokenDigest(token);
    authDigests.set(swarm, digest);
    results.setToken(swarm, digest);
    for (let shard = 0; shard < shardCount; shard += 1) {
      const key = shardKey(swarm, shard);
      if (!manager.isHeld(key)) continue;
      const entries = leaseStore.readFenced(key);
      const current = entries[entries.length - 1]?.payload;
      if (
        current !== null &&
        typeof current === "object" &&
        !Array.isArray(current) &&
        (current as Record<string, unknown>).kind === SWARM_AUTH_KIND &&
        (current as Record<string, unknown>).tokenDigest === digest
      )
        return;
      try {
        manager.write(key, { kind: SWARM_AUTH_KIND, swarmId: swarm, tokenDigest: digest });
      } catch {
        // Ownership may move between the check and the append. The next owner can still read the prior digest.
      }
      return;
    }
  };
  const wake = (swarm: string): void => {
    const waiters = resultWaiters.get(swarm);
    if (waiters === undefined) return;
    resultWaiters.delete(swarm);
    for (const resolve of waiters) resolve();
  };
  const waitForWork = (swarm: string, timeoutMs: number): Promise<void> => {
    if (timeoutMs <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const waiters = resultWaiters.get(swarm) ?? new Set<() => void>();
      waiters.add(resolve);
      resultWaiters.set(swarm, waiters);
      void wait(timeoutMs).then(() => {
        if (!waiters.delete(resolve)) return;
        if (waiters.size === 0) resultWaiters.delete(swarm);
        resolve();
      });
    });
  };
  /** Show a settled member's end on the board; the hub's timer retries one whose write failed. */
  const boardSettled = ({ sequence, item }: SwarmSettledItem): void => {
    const { meta } = decodeItem(item);
    const written = boardEvent(meta.swarmId, "agent.task.completed", meta.nodeId, {
      memberId: memberOf(meta),
      taskId: item.idempotencyKey,
      ok: item.state === "done",
      ...(item.state === "done" ? {} : { summary: (item.lastError ?? "failed").slice(0, 200) }),
    });
    if (written) results.boarded(sequence);
  };
  /**
   * Keep what a settled member leaves behind: its result first, then its board row, so a crash in between shows it
   * late, never not at all. Safe to repeat.
   */
  const settle = (item: WorkQueueItem): void => {
    kept.add(item.id);
    const { meta } = decodeItem(item);
    const stopped = item.lastError === STOPPED;
    const added = results.add({ ...meta, squad: squadOf(meta) }, item, now(), stopped);
    if (added === undefined) return;
    settledSinceCheckpoint += 1;
    ledger.settle(meta.swarmId, item.idempotencyKey);
    if (!stopped) boardSettled(added);
    wake(meta.swarmId);
  };
  const shardOfTenant = (tenantId: string): { readonly swarm: string; readonly shard: number } => {
    const at = tenantId.lastIndexOf("#");
    return {
      swarm: tenantId.slice(SHARD_PREFIX.length, at),
      shard: Number(tenantId.slice(at + 1)),
    };
  };
  const tenantOf = (item: WorkQueueItem): string | undefined =>
    Object.hasOwn(item, "tenantId") ? item.tenantId : undefined;
  const ownsItem = (item: WorkQueueItem): boolean => {
    const tenantId = tenantOf(item);
    if (tenantId?.startsWith(SHARD_PREFIX) !== true) return false;
    const { swarm, shard } = shardOfTenant(tenantId);
    return owned(swarm, shard);
  };
  /** Settled items of the shards this server owns whose result is not kept yet: a crash or another path left them. */
  const settleUnkept = (tenantId?: string): void => {
    const latest = new Map<string, WorkQueueItem>();
    for (const state of ["done", "failed", "dead"] as const)
      for (const item of queue.list({ state, ...(tenantId === undefined ? {} : { tenantId }) })) {
        if (kept.has(item.id)) continue;
        const key = JSON.stringify([tenantOf(item), item.idempotencyKey]);
        const other = latest.get(key);
        // An older attempt's end says nothing about a member that ran again since.
        if (
          queue.getLiveByIdempotencyKey(item.idempotencyKey, tenantOf(item))?.id !== undefined &&
          state !== "done"
        )
          kept.add(item.id);
        else if (other === undefined || other.enqueueAt <= item.enqueueAt) {
          if (other !== undefined) kept.add(other.id);
          latest.set(key, item);
        } else kept.add(item.id);
      }
    for (const item of latest.values()) if (ownsItem(item)) settle(item);
  };
  const boardRetry = (item: WorkQueueItem): void => {
    const { meta } = decodeItem(item);
    boardEvent(meta.swarmId, "agent.task.progress", meta.nodeId, {
      memberId: memberOf(meta),
      taskId: item.idempotencyKey,
      attempt: item.attempts,
      text: `retrying: ${(item.lastError ?? "").slice(0, 200)}`,
    });
  };
  /**
   * Take back the expired leases of one owned shard. Only its owner may: heartbeats live in the owner's memory, so to
   * any other server every live lease looks expired.
   */
  const sweep = (swarm: string, shard: number): void => {
    const swept = queue.expireLeases({ now: now(), tenantId: shardKey(swarm, shard) });
    for (const item of swept) {
      if (item.state === "dead") settle(item);
      else boardRetry(item);
    }
    if (swept.length > 0) wake(swarm);
  };
  // Settled work leaves the queue once its result is kept, so its memory and its log follow the live work only.
  const checkpoint = (): void => {
    settleUnkept();
    queue.checkpoint({ now: now(), keep: (item) => !kept.has(item.id) && !results.has(item.id) });
    for (const id of kept) if (queue.get(id) === undefined) kept.delete(id);
    settledSinceCheckpoint = 0;
    checkpointAt = now();
  };
  const checkpointWhenDue = (): void => {
    if (options.queue !== undefined) return; // the caller's queue: its owner compacts it
    const settled =
      settledSinceCheckpoint >= CHECKPOINT_SETTLED && 2 * settledSinceCheckpoint >= queue.size();
    if (settled || (now() - checkpointAt >= CHECKPOINT_MS && queue.listEvents().length > 0))
      checkpoint();
  };
  const findCandidate = (
    request: SwarmLeaseRequest,
    shards: readonly number[],
  ):
    | { readonly item: WorkQueueItem; readonly shard: number; readonly fence: number }
    | undefined => {
    let parking: SwarmParking | undefined;
    for (const shard of shards) {
      let fence: number;
      try {
        fence = ensureOwnership(request.swarmId, shard);
      } catch (error) {
        if (error instanceof SwarmHubError && error.code === "shard_not_owned") continue;
        throw error;
      }
      sweep(request.swarmId, shard);
      const candidates = queue.list({
        state: "queued",
        tenantId: shardKey(request.swarmId, shard),
        ...(request.kind === undefined ? {} : { kind: request.kind }),
      });
      if (candidates.length === 0) continue;
      parking ??= ledger.parking(request.swarmId);
      if (parking.held || parking.stopped) return undefined;
      const at = now();
      for (const item of candidates) {
        if (item.notBefore !== undefined && item.notBefore > at) continue;
        const { meta } = decodeItem(item);
        if (
          !labelsMatch(meta.labels, request.labels ?? {}) ||
          parking.members.has(item.idempotencyKey) ||
          parking.squads.has(squadOf(meta))
        )
          continue;
        return { item, shard, fence };
      }
    }
    return undefined;
  };

  interface Located {
    readonly item: WorkQueueItem;
    readonly shard: number;
    readonly meta: SwarmMeta;
  }
  /** Every queued or leased member of a swarm. */
  const liveMembers = (swarm: string): readonly Located[] => {
    const out: Located[] = [];
    for (let shard = 0; shard < shardCount; shard += 1)
      for (const state of ["queued", "leased"] as const)
        for (const item of queue.list({ state, tenantId: shardKey(swarm, shard) }))
          out.push({ item, shard, meta: decodeItem(item).meta });
    return out;
  };
  // The newest item of each member the target names: its live one, else the one it settled with.
  // A member is named by its idempotency key, item id, or subtask id (with its node when two nodes share one).
  const locate = (
    swarm: string,
    scope: "member" | "squad",
    target: string,
    nodeId?: string,
  ): readonly Located[] => {
    const latest = new Map<string, Located>();
    for (const { item } of results.find(swarm, scope, target, nodeId)) {
      const { meta } = decodeItem(item);
      latest.set(item.idempotencyKey, { item, shard: shardForKey(meta.nodeId, shardCount), meta });
    }
    for (const entry of liveMembers(swarm)) {
      const { item, meta } = entry;
      if (
        scope === "squad"
          ? squadOf(meta) === target
          : item.idempotencyKey === target ||
            item.id === target ||
            memberOf(meta) === target ||
            (meta.subtaskId === target && (nodeId === undefined || meta.nodeId === nodeId))
      )
        latest.set(item.idempotencyKey, entry);
    }
    const found = [...latest.values()];
    if (scope === "member" && found.length > 1)
      throw new SwarmHubError(
        "ambiguous_member",
        409,
        "Several nodes have this member; name its node.",
      );
    return found;
  };
  const isLive = ({ item }: Located): boolean => item.state === "queued" || item.state === "leased";
  /** Whether the member can still take a steer note: a worker that runs it must have said it can. */
  const steerable = ({ item }: Located): boolean => item.leaseFence?.steerable !== false;
  // End a live member as failed, never retryable: a leased one loses its lease (its worker sees that on its next
  // heartbeat). One queue event, under the shard fence, and an expired lease is no obstacle.
  const stopMember = (swarm: string, entry: Located): void => {
    const fence = ensureOwnership(swarm, entry.shard);
    settle(queue.cancel(entry.item.id, STOPPED, { now: now() }));
    assertOwned(swarm, entry.shard, fence);
  };
  // Run the member again under its same idempotency key and node (so the same shard), optionally relabelled. A live
  // member goes back to the queue as the same item in one event, so its planner keeps waiting for the one result; a
  // settled one starts a new item.
  const rerun = (
    swarm: string,
    entry: Located,
    reason: string,
    labels = entry.meta.labels,
  ): void => {
    const fence = ensureOwnership(swarm, entry.shard);
    const { payload: input } = decodeItem(entry.item);
    const { idempotencyKey, kind, priority, maxAttempts } = entry.item;
    const payload = encodePayload({ ...entry.meta, kind, payload: input }, labels);
    if (isLive(entry)) queue.requeue(entry.item.id, reason, { now: now(), payload });
    else {
      results.forget(swarm, idempotencyKey);
      queue.enqueue(
        {
          idempotencyKey,
          kind,
          payload,
          tenantId: shardKey(swarm, entry.shard),
          priority,
          maxAttempts,
        },
        { now: now() },
      );
    }
    assertOwned(swarm, entry.shard, fence);
  };
  /**
   * What one verb will do: the members it reaches, what it parks (stored with its receipt), and its queue changes
   * (made after the receipt).
   */
  const planControl = (
    swarm: string,
    input: SwarmControlInput,
    entries: readonly Located[],
  ): {
    readonly status: SwarmControlStatus;
    readonly reached: readonly Located[];
    readonly park?: () => void;
    readonly change?: (entry: Located) => void;
  } => {
    const live = entries.filter(isLive);
    const reaching = (
      members: readonly Located[],
      plan: { readonly park?: () => void; readonly change?: (entry: Located) => void },
      status: SwarmControlStatus = "delivered",
    ) =>
      members.length === 0
        ? { status: "not_running" as const, reached: [] }
        : { status, reached: members, ...plan };
    switch (input.action) {
      case "hold":
        return {
          status: "delivered",
          reached: [],
          park: () => ledger.park(swarm, "held", "", true),
        };
      case "release":
        return {
          status: "delivered",
          reached: [],
          park: () => {
            ledger.park(swarm, "held", "", false);
            ledger.park(swarm, "stopped", "", false);
          },
        };
      case "pause":
      case "resume": {
        const on = input.action === "pause";
        return reaching(live, {
          park: () => {
            if (input.scope === "squad") ledger.park(swarm, "squad", input.targetId!, on);
            else for (const { item } of live) ledger.park(swarm, "member", item.idempotencyKey, on);
          },
        });
      }
      case "stop": {
        const change = (entry: Located): void => stopMember(swarm, entry);
        if (input.scope !== "swarm") return reaching(live, { change });
        // The stored stop refuses new work and new leases everywhere; a shard another server owns is emptied by it.
        return {
          status: "delivered",
          reached: live,
          park: () => ledger.park(swarm, "stopped", "", true),
          change: (entry) => {
            if (owned(swarm, entry.shard)) change(entry);
          },
        };
      }
      case "steer": {
        const able = live.filter(steerable);
        if (live.length > 0 && able.length === 0)
          throw new SwarmHubError(
            "steer_unsupported",
            409,
            "The worker running this member cannot take a steer note.",
          );
        return reaching(
          able,
          {
            park: () => {
              for (const { item } of able)
                ledger.queueSteer(swarm, item.idempotencyKey, input.note!, input.actor);
            },
          },
          "queued",
        );
      }
      case "retry":
      case "reassign": {
        const { action, labels } = input;
        return reaching(
          entries.filter(({ item }) => item.state !== "done"),
          {
            change: (entry) => {
              if (entry.item.state === "queued" && action === "retry") return;
              rerun(
                swarm,
                entry,
                action === "retry" ? "retried_by_operator" : "reassigned_by_operator",
                labels === undefined ? entry.meta.labels : { ...entry.meta.labels, ...labels },
              );
            },
          },
        );
      }
    }
  };

  /**
   * What no request does by itself: notice dead workers, finish a stop on this server's shards, keep results another
   * path left behind, retry board rows, and compact the queue.
   */
  const tend = (): void => {
    queue.refresh();
    const tenants = new Set<string>();
    for (const state of ["queued", "leased", "done", "failed", "dead"] as const)
      for (const item of queue.list({ state })) {
        const tenantId = tenantOf(item);
        if (tenantId?.startsWith(SHARD_PREFIX) === true && !kept.has(item.id))
          tenants.add(tenantId);
      }
    for (const tenantId of tenants) {
      const { swarm, shard } = shardOfTenant(tenantId);
      if (!Number.isInteger(shard) || shard < 0 || shard >= shardCount) continue;
      if (!owned(swarm, shard) && manager.tryAcquire(tenantId) === undefined) continue;
      sweep(swarm, shard);
      if (ledger.stopped(swarm))
        for (const entry of liveMembers(swarm)) if (entry.shard === shard) stopMember(swarm, entry);
    }
    settleUnkept();
    for (const row of results.unboarded()) if (ownsItem(row.item)) boardSettled(row);
    checkpointWhenDue();
  };
  const tender = setInterval(() => {
    try {
      tend();
    } catch {
      // A busy database or a shard that moved: the next turn tries again.
    }
  }, SWEEP_MS);
  tender.unref();

  for (let shard = 0; shard < shardCount; shard += 1) {
    // A server starts by attempting every shard. A second server can still acquire a shard after its
    // first owner releases or expires; lease() re-checks the store on every poll.
    manager.tryAcquire(shardKey("default", shard));
  }
  manager.startHeartbeat();

  return {
    shardCount,
    ownerId,

    createSwarm(inputSwarmId, inputToken): { readonly swarmId: string; readonly token: string } {
      const id = swarmId(inputSwarmId);
      const existing = tokens.get(id);
      const token =
        inputToken === undefined && existing !== undefined
          ? existing
          : inputToken === undefined
            ? randomBytes(24).toString("base64url")
            : text(inputToken, "token", 512);
      tokens.set(id, token);
      board.ensure(id);
      ledger.park(id, "stopped", "", false); // a new run of a stopped swarm starts open
      for (let shard = 0; shard < shardCount; shard += 1) manager.tryAcquire(shardKey(id, shard));
      rememberToken(id, token);
      return { swarmId: id, token };
    },

    enqueue(input): {
      readonly item: SwarmWorkItem;
      readonly deduped: boolean;
      readonly shard: number;
    } {
      const id = swarmId(input.swarmId);
      const nodeId = text(input.nodeId, "nodeId");
      const subtaskId = text(input.subtaskId, "subtaskId");
      const kind = text(input.kind, "kind");
      if (
        input.payload === null ||
        typeof input.payload !== "object" ||
        Array.isArray(input.payload)
      )
        throw new SwarmHubError("invalid_request", 400, "payload must be an object.");
      const labels = labelsOf(input.labels);
      const shard = shardForKey(nodeId, shardCount);
      const fence = ensureOwnership(id, shard);
      const idempotencyKey = `${id}/${nodeId}/${subtaskId}`;
      // A done member stays done after the queue forgot it: the same key never runs twice.
      const done = results.done(id, idempotencyKey);
      if (done !== undefined) return { item: publicItem(done.item), deduped: true, shard };
      if (ledger.stopped(id))
        throw new SwarmHubError("swarm_stopped", 409, "This swarm is stopped; release it first.");
      if (queue.getLiveByIdempotencyKey(idempotencyKey, shardKey(id, shard)) === undefined)
        results.forget(id, idempotencyKey);
      const result = queue.enqueue(
        {
          idempotencyKey,
          kind,
          payload: encodePayload(
            { ...input, swarmId: id, nodeId, subtaskId, kind, payload: input.payload },
            labels,
          ),
          tenantId: shardKey(id, shard),
          ...(input.priority === undefined ? {} : { priority: input.priority }),
          ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
        },
        { now: now() },
      );
      // Verify after the append as well: a takeover cannot make a stale writer appear authoritative.
      assertOwned(id, shard, fence);
      if (!result.deduped)
        boardEvent(id, "agent.task.delegated", nodeId, {
          memberId: `${nodeId}/${subtaskId}`,
          taskId: result.item.idempotencyKey,
          objective: kind,
          ...(labels.role === undefined ? {} : { role: labels.role }),
          ...(labels.placement === undefined ? {} : { placement: labels.placement }),
        });
      wake(id);
      return { item: publicItem(result.item), deduped: result.deduped, shard };
    },

    async lease(request): Promise<SwarmLease | undefined> {
      const id = swarmId(request.swarmId);
      const workerId = text(request.workerId, "workerId");
      const wantedShards =
        request.shard === undefined
          ? Array.from({ length: shardCount }, (_, index) => index)
          : [shardOf(request.shard, shardCount)];
      const waitMs = request.waitMs === undefined ? SWARM_LEASE_WAIT_MS : request.waitMs;
      if (typeof waitMs !== "number" || !Number.isFinite(waitMs))
        throw new SwarmHubError("invalid_request", 400, "waitMs must be a number.");
      const deadline = now() + Math.min(SWARM_LEASE_WAIT_MS, Math.max(0, Math.floor(waitMs)));
      while (request.signal?.aborted !== true) {
        const candidate = findCandidate({ ...request, swarmId: id, workerId }, wantedShards);
        if (candidate !== undefined) {
          const lease = queue.lease(workerId, {
            tenantId: shardKey(id, candidate.shard),
            ...(request.kind === undefined ? {} : { kind: request.kind }),
            idempotencyKey: candidate.item.idempotencyKey,
            now: now(),
            fenceFor: () => ({
              epoch: candidate.fence,
              shard: candidate.shard,
              worker: workerId,
              ...(request.steerable === false ? { steerable: false } : {}),
            }),
          });
          if (lease !== undefined) {
            const { meta } = decodeItem(lease.item);
            boardEvent(id, "agent.task.progress", meta.nodeId, {
              memberId: memberOf(meta),
              taskId: lease.item.idempotencyKey,
              attempt: lease.item.attempts,
              placement: request.labels?.placement ?? "remote",
              text: `leased by ${workerId}`,
            });
            return {
              item: publicItem(lease.item, ledger.pendingSteer(id, lease.item.idempotencyKey)),
              leaseId: lease.leaseId,
              leaseExpiresAt: lease.item.leaseExpiresAt!,
              fence: candidate.fence,
              shard: candidate.shard,
            };
          }
          continue;
        }
        const remaining = Math.max(0, deadline - now());
        if (remaining === 0) return undefined;
        await waitForWork(id, Math.min(remaining, 250));
      }
      return undefined;
    },

    renew(input): WorkQueueItem {
      const { item } = heldLease(input);
      return queue.renewLease(item.leaseId!, { now: now() });
    },

    complete(input): WorkQueueItem {
      const { item } = heldLease(input);
      const done = queue.complete(item.leaseId!, {
        now: now(),
        ...(input.result === undefined ? {} : { result: input.result }),
      });
      settle(done);
      checkpointWhenDue();
      return done;
    },

    fail(input): WorkQueueItem {
      const error = text(input.error, "error", 4096);
      const { item, meta } = heldLease(input);
      const retryable =
        input.retryable === true &&
        ["lease_expired", "worker_lost", "worker_revoked"].some((reason) => error.includes(reason));
      const failed = queue.fail(item.leaseId!, error, {
        now: now(),
        retryable,
        ...(input.retryInMs === undefined ? {} : { retryInMs: input.retryInMs }),
      });
      // A retried attempt is still running work; only a settled failure fails the member.
      if (failed.state === "queued") {
        boardRetry(failed);
        wake(meta.swarmId);
      } else {
        settle(failed);
        checkpointWhenDue();
      }
      return failed;
    },

    heartbeat(input): SwarmHeartbeat {
      const id = swarmId(input.swarmId);
      const workerId = text(input.workerId, "workerId");
      let renewed = 0;
      const lostLeases: string[] = [];
      const steer: Record<string, readonly SwarmSteerNote[]> = {};
      for (const lease of input.leases) {
        if (
          lease === null ||
          typeof lease !== "object" ||
          !Number.isInteger(lease.fence) ||
          (lease.ack !== undefined &&
            !(Array.isArray(lease.ack) && lease.ack.every((ack) => Number.isSafeInteger(ack))))
        )
          throw new SwarmHubError("invalid_request", 400, "Invalid lease in the heartbeat.");
      }
      for (const lease of input.leases) {
        try {
          const { item } = heldLease({ swarmId: id, leaseId: lease.leaseId, fence: lease.fence });
          // Heartbeats stay in memory; a takeover gives live leases a fresh grace window instead.
          queue.heartbeat(lease.leaseId, { now: now() });
          renewed += 1;
          if (lease.ack !== undefined) ledger.ackSteer(id, item.idempotencyKey, lease.ack);
          const notes = ledger.pendingSteer(id, item.idempotencyKey);
          if (notes.length > 0) steer[lease.leaseId] = notes;
        } catch {
          lostLeases.push(lease.leaseId);
        }
      }
      void workerId;
      return {
        renewed,
        lost: lostLeases.length,
        ...(lostLeases.length === 0 ? {} : { lostLeases }),
        ...(Object.keys(steer).length === 0 ? {} : { steer }),
      };
    },

    results(inputSwarmId, after = -1): readonly SwarmResult[] {
      const id = swarmId(inputSwarmId);
      if (!Number.isSafeInteger(after))
        throw new SwarmHubError("invalid_request", 400, "after must be an integer.");
      for (let shard = 0; shard < shardCount; shard += 1) settleUnkept(shardKey(id, shard));
      return results.after(id, after).map(resultOf);
    },

    appendEvent(inputSwarmId, event): boolean {
      return board.append(swarmId(inputSwarmId), event);
    },

    createEvent(input): SocietyTreeStreamEvent {
      return board.createEvent({ ...input, swarmId: swarmId(input.swarmId) });
    },

    subscribeEvents(inputSwarmId, view, after): SwarmBoardSubscription {
      return board.subscribe(swarmId(inputSwarmId), view, after);
    },

    queryMembers(inputSwarmId, query = {}): SwarmBoardMemberPage {
      return board.members(swarmId(inputSwarmId), query);
    },

    control(input): SwarmControlResult {
      const id = swarmId(input.swarmId);
      const scope = input.scope;
      const action = input.action;
      const allowed = scope === "swarm" ? SWARM_SWARM_ACTIONS : SWARM_MEMBER_ACTIONS;
      if ((scope !== "member" && scope !== "squad" && scope !== "swarm") || !allowed.has(action))
        throw new SwarmHubError("invalid_request", 400, `${action} is not a ${scope} control.`);
      const targetId =
        scope === "swarm"
          ? undefined
          : text(input.targetId, scope === "squad" ? "squad" : "member");
      const note = action === "steer" ? text(input.note, "note", 8_192) : undefined;
      const reason = input.reason === undefined ? undefined : text(input.reason, "reason", 1_024);
      const labels = input.labels === undefined ? undefined : labelsOf(input.labels);
      if (action === "reassign" && (labels === undefined || Object.keys(labels).length === 0))
        throw new SwarmHubError("invalid_request", 400, "reassign needs the labels to move to.");
      const actor = text(input.actor, "actor", 256);
      const nodeId =
        scope === "member" && input.nodeId !== undefined ? text(input.nodeId, "nodeId") : undefined;
      // An expired lease nobody swept yet is not running: take it back first, so the verb acts on what is true now.
      for (let shard = 0; shard < shardCount; shard += 1) if (owned(id, shard)) sweep(id, shard);
      settleUnkept();
      const entries =
        targetId === undefined
          ? action === "stop"
            ? liveMembers(id)
            : []
          : locate(id, scope as "member" | "squad", targetId, nodeId);
      const { status, reached, park, change } = planControl(
        id,
        {
          ...input,
          actor,
          ...(targetId === undefined ? {} : { targetId }),
          ...(note === undefined ? {} : { note }),
          ...(labels === undefined ? {} : { labels }),
        },
        entries,
      );
      const members: SwarmControlMember[] = reached.map(({ item, meta }) => ({
        memberId: memberOf(meta),
        subtaskId: meta.subtaskId,
        taskId: item.idempotencyKey,
        nodeId: meta.nodeId,
        squad: squadOf(meta),
      }));
      // A control that changes the queue needs the shard: refuse it before anything is written down.
      if (change !== undefined && scope !== "swarm")
        for (const entry of reached) ensureOwnership(id, entry.shard);
      const recorded = ledger.record(
        {
          swarmId: id,
          scope,
          action,
          actor,
          status,
          ...(targetId === undefined ? {} : { targetId }),
          members,
          ...(reason === undefined ? {} : { reason }),
          ...(note === undefined ? {} : { note }),
          at: new Date(now()).toISOString(),
        },
        park,
      );
      if (change !== undefined) for (const entry of reached) change(entry);
      for (const event of recorded.events) {
        try {
          board.append(id, event);
        } catch {
          // The receipt is the record of the control; a failed board write never fails it.
        }
      }
      wake(id);
      checkpointWhenDue();
      return {
        swarmId: id,
        scope,
        action,
        status,
        ...(targetId === undefined ? {} : { targetId }),
        members: members.map((member) => member.taskId),
        receipt: recorded.receipt,
        events: recorded.events,
      };
    },

    cancel(inputSwarmId, idempotencyKey): boolean {
      const id = swarmId(inputSwarmId);
      if (!liveMembers(id).some(({ item }) => item.idempotencyKey === idempotencyKey)) return false;
      const { status } = this.control({
        swarmId: id,
        scope: "member",
        action: "stop",
        actor: "planner",
        targetId: idempotencyKey,
        reason: "the planner stopped waiting",
      });
      return status === "delivered";
    },

    controlEvents(inputSwarmId, after = -1): readonly SocietyTreeStreamEvent[] {
      return ledger.events(swarmId(inputSwarmId), after);
    },

    receipts(inputSwarmId): readonly SwarmControlReceipt[] {
      return ledger.receipts(swarmId(inputSwarmId));
    },

    authorize(inputSwarmId, token): boolean {
      const id = swarmId(inputSwarmId);
      return token !== undefined && authDigestFor(id) === tokenDigest(token);
    },

    knowsToken(token): boolean {
      return token !== undefined && results.hasToken(tokenDigest(token));
    },

    demand(inputSwarmId): readonly SwarmDemandEntry[] {
      const id = swarmId(inputSwarmId);
      const groups = new Map<
        string,
        { requires: Readonly<Record<string, string>>; queued: number; leased: number }
      >();
      for (let shard = 0; shard < shardCount; shard += 1) {
        for (const state of ["queued", "leased"] as const) {
          for (const item of queue.list({ tenantId: shardKey(id, shard), state })) {
            const requires = requiredLabels(decodeItem(item).meta.labels);
            const key = JSON.stringify(
              Object.entries(requires).sort(([a], [b]) => a.localeCompare(b)),
            );
            const group = groups.get(key) ?? { requires, queued: 0, leased: 0 };
            group[state] += 1;
            groups.set(key, group);
          }
        }
      }
      return [...groups.values()];
    },

    busyWorkers(inputSwarmId): readonly string[] {
      const id = swarmId(inputSwarmId);
      const workers = new Set<string>();
      for (let shard = 0; shard < shardCount; shard += 1)
        for (const { leaseFence } of queue.list({ tenantId: shardKey(id, shard), state: "leased" }))
          if (typeof leaseFence?.worker === "string") workers.add(leaseFence.worker);
      return [...workers];
    },

    owns(inputSwarmId, shard, fence): boolean {
      const id = swarmId(inputSwarmId);
      return shard >= 0 && shard < shardCount && owned(id, shard, fence);
    },

    progress(input) {
      const { item, meta } = heldLease(input);
      if (!["running", "completed", "failed"].includes(input.status))
        throw new SwarmHubError("invalid_request", 400, "Invalid progress status.");
      const last = progressByItem.get(item.id);
      const previous = last?.progress;
      const at = now();
      if (
        previous !== undefined &&
        input.status === "running" &&
        previous.status === "running" &&
        at - previous.at < PROGRESS_MIN_GAP_MS
      )
        return { accepted: false, progress: previous };
      const lastLine =
        typeof input.lastLine === "string"
          ? input.lastLine
              .replace(/[\u0000-\u001f\u007f]+/gu, " ")
              .trim()
              .slice(0, PROGRESS_LINE_CHARS)
          : undefined;
      const tokens = input.tokens;
      if (
        tokens !== undefined &&
        (tokens === null ||
          typeof tokens !== "object" ||
          !Number.isSafeInteger(tokens.input) ||
          !Number.isSafeInteger(tokens.output) ||
          tokens.input < 0 ||
          tokens.output < 0)
      )
        throw new SwarmHubError("invalid_request", 400, "Invalid progress tokens.");
      const progress: SwarmProgress = {
        swarmId: meta.swarmId,
        taskId: item.idempotencyKey,
        workerId: text(input.workerId, "workerId"),
        status: input.status,
        ...(lastLine === undefined || lastLine.length === 0 ? {} : { lastLine }),
        ...(input.toolName === undefined
          ? {}
          : { toolName: text(input.toolName, "toolName", 128) }),
        ...(tokens === undefined ? {} : { tokens: { input: tokens.input, output: tokens.output } }),
        at,
      };
      // Token counts are running totals for this lease; the board adds only their growth, so a retry adds its own spend.
      const reported = last?.leaseId === input.leaseId ? last.tokens : 0;
      const total =
        tokens === undefined ? reported : Math.max(reported, tokens.input + tokens.output);
      progressByItem.delete(item.id);
      progressByItem.set(item.id, { progress, leaseId: input.leaseId, tokens: total });
      if (progressByItem.size > MAX_PROGRESS_MEMBERS)
        progressByItem.delete(progressByItem.keys().next().value!);
      const line =
        progress.lastLine ??
        (progress.toolName === undefined ? undefined : `using ${progress.toolName}`);
      boardEvent(meta.swarmId, "agent.task.progress", meta.nodeId, {
        memberId: memberOf(meta),
        taskId: item.idempotencyKey,
        ...(line === undefined ? {} : { text: line }),
        ...(total > reported ? { tokensDelta: total - reported } : {}),
      });
      return { accepted: true, progress };
    },

    progressOf(inputSwarmId): readonly SwarmProgress[] {
      const id = swarmId(inputSwarmId);
      return [...progressByItem.values()]
        .map(({ progress }) => progress)
        .filter((progress) => progress.swarmId === id);
    },

    async storeTranscript(input) {
      const { meta } = heldLease(input);
      if (typeof input.content !== "string")
        throw new SwarmHubError("invalid_request", 400, "content must be a string.");
      const ref = await artifacts().put(input.content, {
        kind: "text",
        mediaType: "text/plain; charset=utf-8",
        label: "worker-transcript",
      });
      results.addTranscript(meta.swarmId, ref);
      return {
        artifactId: ref.id,
        sha256: ref.sha256 ?? "",
        sizeBytes: ref.sizeBytes ?? Buffer.byteLength(input.content),
      };
    },

    async readTranscript(inputSwarmId, artifactId) {
      const ref = results.transcript(swarmId(inputSwarmId), artifactId);
      return ref === undefined ? undefined : artifacts().getText(ref);
    },

    close(): void {
      clearInterval(tender);
      manager.close();
      board.close();
      database.close();
      if (options.queue === undefined) queue.close?.();
      if (options.leaseStore === undefined) leaseStore.close();
      if (artifactDir !== undefined) rmSync(artifactDir, { recursive: true, force: true });
    },
  };
}

function jsonResponse(context: ServeMountContext, status: number, value: unknown): void {
  context.sendJson(status, value, false, { ...context.cors, "cache-control": "no-store" });
}

function errorResponse(context: ServeMountContext, error: unknown): void {
  if (error instanceof SwarmHubError) {
    context.sendError(error.status, error.code, error.message, {
      ...context.cors,
      "cache-control": "no-store",
    });
    return;
  }
  context.sendError(500, "server_error", "Swarm operation failed.", {
    ...context.cors,
    "cache-control": "no-store",
  });
}

const CONTROL_ROUTE =
  /^\/swarm\/v1\/swarms\/([^/]+)\/(?:(members|squads)\/([^/]+)\/(pause|resume|stop|steer|retry|reassign)|(hold|release|stop))$/u;
const RECEIPTS_ROUTE = /^\/swarm\/v1\/swarms\/([^/]+)\/receipts$/u;

/** The request's authenticated principal; an inherited one is never a caller. */
function principalOf(context: ServeMountContext): ServeMountContext["principal"] {
  return Object.hasOwn(context, "principal") ? context.principal : undefined;
}

/** Whether the request carries the serve credential. A hub with no operator token admits only the token principal. */
function isOperator(context: ServeMountContext, operatorToken: string | undefined): boolean {
  return (
    principalOf(context)?.kind === "token" ||
    (operatorToken !== undefined && bearer(context.req) === operatorToken)
  );
}

/**
 * Who may steer a swarm: the operator (the serve credential), or a signed-in user named as an approver. A worker's
 * swarm token is never enough, and the actor is taken from the credential, never from the request.
 */
function controlActor(
  context: ServeMountContext,
  operatorToken: string | undefined,
  approvers: readonly string[],
): string {
  const principal = principalOf(context);
  if (principal?.kind === "user") {
    if (approvers.includes(principal.id)) return principal.id;
    throw new SwarmHubError("forbidden", 403, "Only a named approver may control a swarm.");
  }
  if (isOperator(context, operatorToken)) return "operator";
  throw new SwarmHubError("unauthorized", 401, "A hub operator credential is required.");
}

async function handleSwarm(
  context: ServeMountContext,
  hub: SwarmHub,
  operatorToken: string | undefined,
  approvers: readonly string[],
  publicOrigin: string | undefined,
): Promise<void> {
  const headers = { ...context.cors, "cache-control": "no-store" };
  try {
    if (!swarmRequestIsSecure(context.req, publicOrigin))
      throw new SwarmHubError(
        "insecure_transport",
        400,
        "Swarm requests need HTTPS off loopback. Behind a TLS proxy, set the server's public origin to its https:// URL and have the proxy send X-Forwarded-Proto.",
      );
    const demandMatch = /^\/swarm\/v1\/swarms\/([^/]+)\/demand$/u.exec(context.pathname);
    if (demandMatch !== null && context.method === "GET") {
      const id = decodeURIComponent(demandMatch[1]!);
      if (!hub.authorize(id, bearer(context.req)))
        throw new SwarmHubError("unauthorized", 401, "A swarm credential is required.");
      context.req.resume();
      jsonResponse(context, 200, { demand: hub.demand(id), busyWorkers: hub.busyWorkers(id) });
      return;
    }
    if (context.pathname === "/swarm/v1/swarms" && context.method === "POST") {
      if (!isOperator(context, operatorToken))
        throw new SwarmHubError("unauthorized", 401, "A hub operator credential is required.");
      const body = await readJson(context.req);
      const token = Object.hasOwn(body, "token") ? body.token : undefined;
      const created = hub.createSwarm(
        body.swarmId as string,
        typeof token === "string" ? token : undefined,
      );
      jsonResponse(context, 201, created);
      return;
    }
    const enqueueMatch = /^\/swarm\/v1\/swarms\/([^/]+)\/enqueue$/u.exec(context.pathname);
    if (enqueueMatch !== null && context.method === "POST") {
      if (!isOperator(context, operatorToken))
        throw new SwarmHubError("unauthorized", 401, "A hub operator credential is required.");
      const body = await readJson(context.req);
      const labels = body.labels === undefined ? undefined : labelsOf(body.labels);
      const input = {
        swarmId: decodeURIComponent(enqueueMatch[1]!),
        nodeId: body.nodeId,
        subtaskId: body.subtaskId,
        kind: body.kind,
        payload: body.payload,
        ...(labels === undefined ? {} : { labels }),
        ...(body.priority === undefined ? {} : { priority: body.priority }),
        ...(body.maxAttempts === undefined ? {} : { maxAttempts: body.maxAttempts }),
      } as SwarmDispatchInput;
      if (
        input.payload === null ||
        typeof input.payload !== "object" ||
        Array.isArray(input.payload)
      )
        throw new SwarmHubError("invalid_request", 400, "payload must be an object.");
      jsonResponse(context, 202, hub.enqueue(input));
      return;
    }
    const control = context.method === "POST" ? CONTROL_ROUTE.exec(context.pathname) : null;
    if (control !== null) {
      const actor = controlActor(context, operatorToken, approvers);
      const body = await readJson(context.req);
      const member = control[2] === undefined ? undefined : decodeURIComponent(control[3]!);
      const result = hub.control({
        swarmId: decodeURIComponent(control[1]!),
        scope: control[2] === undefined ? "swarm" : control[2] === "members" ? "member" : "squad",
        action: (control[4] ?? control[5]) as SwarmControlAction,
        actor,
        ...(member === undefined ? {} : { targetId: member }),
        ...(typeof body.note === "string" ? { note: body.note } : {}),
        ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
        ...(typeof body.nodeId === "string" ? { nodeId: body.nodeId } : {}),
        ...(body.labels === undefined ? {} : { labels: labelsOf(body.labels) }),
      });
      jsonResponse(context, 200, result);
      return;
    }
    const receipts = context.method === "GET" ? RECEIPTS_ROUTE.exec(context.pathname) : null;
    if (receipts !== null) {
      controlActor(context, operatorToken, approvers);
      context.req.resume();
      jsonResponse(context, 200, { receipts: hub.receipts(decodeURIComponent(receipts[1]!)) });
      return;
    }
    const match = /^\/swarm\/v1\/swarms\/([^/]+)\/results$/u.exec(context.pathname);
    if (match !== null && context.method === "GET") {
      const id = decodeURIComponent(match[1]!);
      if (!hub.authorize(id, bearer(context.req)))
        throw new SwarmHubError("unauthorized", 401, "A swarm credential is required.");
      context.req.resume();
      const after = new URLSearchParams(context.search ?? "").get("after");
      const results = hub.results(id, after === null || after.trim() === "" ? -1 : Number(after));
      if (context.res.headersSent === false)
        context.res.writeHead(200, {
          ...headers,
          "content-type": "text/event-stream",
          connection: "keep-alive",
        });
      for (const result of results)
        context.res.write(
          `id: ${result.sequence}\nevent: result\ndata: ${JSON.stringify(result)}\n\n`,
        );
      context.res.end();
      return;
    }
    const boardMatch = /^\/swarm\/v1\/swarms\/([^/]+)\/(events|members)$/u.exec(context.pathname);
    if (boardMatch !== null && context.method === "GET") {
      const id = decodeURIComponent(boardMatch[1]!);
      if (!hub.authorize(id, bearer(context.req)))
        throw new SwarmHubError("unauthorized", 401, "A swarm credential is required.");
      context.req.resume();
      const params = new URLSearchParams(context.search ?? "");
      let view: SwarmBoardView | undefined;
      let query: SwarmBoardMemberQuery | undefined;
      try {
        if (boardMatch[2] === "events") view = parseSwarmBoardView(params.get("view"));
        else query = parseSwarmBoardMemberQuery(params);
      } catch (error) {
        throw new SwarmHubError("invalid_request", 400, (error as Error).message);
      }
      if (view === undefined) {
        jsonResponse(context, 200, hub.queryMembers(id, query));
        return;
      }
      const header = context.req.headers["last-event-id"];
      const after = typeof header === "string" && header.trim() !== "" ? header.trim() : undefined;
      await writeSwarmBoardStream(context.res, headers, hub.subscribeEvents(id, view, after));
      return;
    }
    // A caller without any swarm's token is refused before its body is read; the body then names the swarm.
    if (!hub.knowsToken(bearer(context.req)))
      throw new SwarmHubError("unauthorized", 401, "A swarm credential is required.");
    const body = await readJson(
      context.req,
      context.pathname === "/swarm/v1/artifacts" ? MAX_TRANSCRIPT_BODY_BYTES : MAX_BODY_BYTES,
    );
    const inputSwarm = body.swarmId;
    if (typeof inputSwarm !== "string" || !hub.authorize(inputSwarm, bearer(context.req)))
      throw new SwarmHubError("unauthorized", 401, "A swarm credential is required.");
    if (context.pathname === "/swarm/v1/lease" && context.method === "POST") {
      const gone = new AbortController();
      context.res.once("close", () => gone.abort());
      const lease = await hub.lease({
        swarmId: inputSwarm,
        workerId: body.workerId as string,
        signal: gone.signal,
        ...(body.steerable === false ? { steerable: false } : {}),
        ...(body.shard === undefined ? {} : { shard: body.shard as number }),
        ...(body.kind === undefined ? {} : { kind: body.kind as string }),
        ...(body.labels === undefined ? {} : { labels: labelsOf(body.labels) }),
        ...(body.waitMs === undefined ? {} : { waitMs: body.waitMs as number }),
      });
      jsonResponse(context, 200, {
        lease: lease === undefined ? null : { ...lease, item: { ...lease.item } },
      });
      return;
    }
    if (context.pathname === "/swarm/v1/renew" && context.method === "POST") {
      const item = hub.renew({
        swarmId: inputSwarm,
        leaseId: body.leaseId as string,
        fence: body.fence as number,
      });
      jsonResponse(context, 200, { item: publicItem(item) });
      return;
    }
    if (context.pathname === "/swarm/v1/complete" && context.method === "POST") {
      const item = hub.complete({
        swarmId: inputSwarm,
        leaseId: body.leaseId as string,
        fence: body.fence as number,
        ...(body.result === undefined ? {} : { result: body.result as JsonObject }),
      });
      jsonResponse(context, 200, { item: publicItem(item) });
      return;
    }
    if (context.pathname === "/swarm/v1/fail" && context.method === "POST") {
      const item = hub.fail({
        swarmId: inputSwarm,
        leaseId: body.leaseId as string,
        fence: body.fence as number,
        error: body.error as string,
        ...(body.retryable === undefined ? {} : { retryable: body.retryable as boolean }),
        ...(body.retryInMs === undefined ? {} : { retryInMs: body.retryInMs as number }),
      });
      jsonResponse(context, 200, { item: publicItem(item) });
      return;
    }
    if (context.pathname === "/swarm/v1/heartbeat" && context.method === "POST") {
      const leases = Array.isArray(body.leases) ? body.leases : [];
      const heartbeat = hub.heartbeat({
        swarmId: inputSwarm,
        workerId: body.workerId as string,
        leases: leases as unknown as Parameters<SwarmHub["heartbeat"]>[0]["leases"],
      });
      jsonResponse(context, 200, heartbeat);
      return;
    }
    if (
      (context.pathname === "/swarm/v1/progress" || context.pathname === "/swarm/v1/artifacts") &&
      context.method === "POST"
    ) {
      const held: SwarmHeldLease = {
        swarmId: inputSwarm,
        workerId: body.workerId as string,
        leaseId: body.leaseId as string,
        fence: body.fence as number,
      };
      if (context.pathname === "/swarm/v1/artifacts") {
        jsonResponse(
          context,
          201,
          await hub.storeTranscript({ ...held, content: body.content as string }),
        );
        return;
      }
      const answer = hub.progress({
        ...held,
        status: (Object.hasOwn(body, "status")
          ? body.status
          : undefined) as SwarmProgress["status"],
        ...(body.lastLine === undefined ? {} : { lastLine: body.lastLine as string }),
        ...(body.toolName === undefined ? {} : { toolName: body.toolName as string }),
        ...(body.tokens === undefined
          ? {}
          : { tokens: body.tokens as unknown as NonNullable<SwarmProgress["tokens"]> }),
      });
      jsonResponse(context, 200, answer);
      return;
    }
    throw new SwarmHubError("not_found", 404, "Swarm route not found.");
  } catch (error) {
    context.req.resume();
    errorResponse(context, error);
  }
}

export interface SwarmMountOptions extends SwarmHubOptions {
  readonly operatorToken?: string;
  /** Signed-in users who may control a swarm, besides the operator credential. */
  readonly approvers?: readonly string[];
  /**
   * The origin workers reach this server at, read per request. An `https:` one says a TLS proxy stands in front, and
   * only then is that proxy's `X-Forwarded-Proto` believed. Without it, only loopback requests may be plain http.
   */
  readonly publicOrigin?: () => string | undefined;
  /** The /agent-mailboxes routes; their log defaults to the hub's SQLite file. */
  readonly mailbox?: AgentMailboxRoutesOptions;
}

export function createSwarmMount(options: SwarmMountOptions = {}): {
  readonly mount: ServeMount;
  readonly hub: SwarmHub;
  readonly mailbox: ReturnType<typeof createAgentMailboxRoutes>;
  close(): void;
} {
  const hub = createSwarmHub(options);
  const mailbox = createAgentMailboxRoutes({
    ...(options.databasePath === undefined ? {} : { databasePath: options.databasePath }),
    ...options.mailbox,
  });
  const mount: ServeMount = {
    name: "swarm",
    matches: ({ pathname }) => pathname.startsWith(`${SWARM_PREFIX}/`) || mailbox.matches(pathname),
    // The mailbox routes take the serve credential; the hub routes a swarm bearer.
    access: ({ pathname }) => (mailbox.matches(pathname) ? "token" : "open"),
    handle: (context) =>
      mailbox.matches(context.pathname)
        ? mailbox.handle(context)
        : handleSwarm(
            context,
            hub,
            options.operatorToken,
            options.approvers ?? [],
            options.publicOrigin?.(),
          ),
  };
  return {
    mount,
    hub,
    mailbox,
    close: () => {
      mailbox.close();
      hub.close();
    },
  };
}

export const swarmMount: ServeMount = createSwarmMount().mount;
