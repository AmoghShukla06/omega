import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import {
  OMEGA_SOCIETY_TREE_EVENT_PROTOCOL,
  canonicalJson,
  createTenantLeaseManager,
  createTenantLeaseSqliteStore,
  createWorkQueue,
  createWorkQueueSqliteEventStore,
  shardForKey,
  type JsonObject,
  type TenantLeaseManager,
  type TenantLeaseStore,
  type WorkQueue,
  type WorkQueueItem,
  type SocietyTreeStreamEvent,
  type WorkQueueItemPriority,
} from "@omega/core";
import type { ServeMount, ServeMountContext } from "./types.js";

export const SWARM_PROTOCOL = "omega-swarm/v1" as const;
export const SWARM_PREFIX = "/swarm/v1";
export const SWARM_LEASE_WAIT_MS = 25_000;
const MAX_BODY_BYTES = 1 << 20;
const SWARM_META = "__omegaSwarm";
const SWARM_AUTH_KIND = "swarm-auth";
const SHARD_PREFIX = "swarm:";

export interface SwarmDispatchInput {
  readonly swarmId: string;
  readonly nodeId: string;
  readonly subtaskId: string;
  readonly kind: string;
  readonly payload: JsonObject;
  readonly labels?: Readonly<Record<string, string>>;
  readonly squadId?: string;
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
  readonly squadId?: string;
  readonly steerNotes?: readonly string[];
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly state: WorkQueueItem["state"];
}

export interface SwarmLeaseRequest {
  readonly swarmId: string;
  readonly workerId: string;
  readonly shard?: number;
  readonly kind?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly waitMs?: number;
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

export type SwarmControlAction =
  "pause" | "resume" | "stop" | "steer" | "retry" | "reassign" | "hold" | "release";

export type SwarmControlScope = "member" | "squad" | "swarm";

export interface SwarmControlResult {
  readonly swarmId: string;
  readonly scope: SwarmControlScope;
  readonly action: SwarmControlAction;
  readonly status: "delivered" | "queued" | "not_running";
  readonly targetId?: string;
  readonly taskId?: string;
  readonly receipt: SwarmControlReceipt;
  readonly event: SocietyTreeStreamEvent;
}

export interface SwarmControlInput {
  readonly swarmId: string;
  readonly scope: SwarmControlScope;
  readonly action: SwarmControlAction;
  readonly actor?: string;
  readonly targetId?: string;
  readonly taskId?: string;
  readonly note?: string;
  readonly reason?: string;
  readonly nodeId?: string;
  readonly squadId?: string;
}

export interface SwarmControlReceipt {
  readonly id: string;
  readonly seq: number;
  readonly swarmId: string;
  readonly action: string;
  readonly actor: string;
  readonly scope: SwarmControlScope;
  readonly targetId?: string;
  readonly taskId?: string;
  readonly status: string;
  readonly reason?: string;
  readonly noteLength?: number;
  readonly noteSha256?: string;
  readonly at: string;
  readonly previousHash: string | null;
  readonly hash: string;
}

export interface SwarmControlReceiptLog {
  append(
    input: Omit<SwarmControlReceipt, "id" | "seq" | "at" | "previousHash" | "hash"> & {
      readonly at?: string;
    },
  ): SwarmControlReceipt;
  list(swarmId?: string): readonly SwarmControlReceipt[];
}

function createSwarmControlReceiptLog(): SwarmControlReceiptLog {
  const entries: SwarmControlReceipt[] = [];
  return {
    append(input) {
      const body = {
        id: `swarm-receipt-${randomBytes(12).toString("hex")}`,
        seq: entries.length + 1,
        ...input,
        at: input.at ?? new Date().toISOString(),
        previousHash: entries.at(-1)?.hash ?? null,
      } as const;
      const receipt: SwarmControlReceipt = {
        ...body,
        hash: `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}`,
      };
      entries.push(receipt);
      return receipt;
    },
    list(swarmId) {
      return swarmId === undefined
        ? [...entries]
        : entries.filter((entry) => entry.swarmId === swarmId);
    },
  };
}

export interface SwarmHubOptions {
  readonly shardCount?: number;
  readonly ownerId?: string;
  readonly databasePath?: string;
  readonly queue?: WorkQueue;
  readonly leaseStore?: TenantLeaseStore;
  readonly now?: () => number;
  readonly operatorToken?: string;
  readonly receiptLog?: SwarmControlReceiptLog;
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
    readonly leases: readonly { readonly leaseId: string; readonly fence: number }[];
  }): { readonly renewed: number; readonly lost: number };
  results(swarmId: string, after?: number): readonly SwarmResult[];
  events(swarmId: string, after?: number): readonly SocietyTreeStreamEvent[];
  receipts(swarmId: string): readonly SwarmControlReceipt[];
  control(input: SwarmControlInput): SwarmControlResult;
  authorize(swarmId: string, token: string | undefined): boolean;
  owns(swarmId: string, shard: number, fence?: number): boolean;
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
  readonly squadId?: string;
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

function labelsMatch(
  actual: Readonly<Record<string, string>>,
  wanted: Readonly<Record<string, string>>,
): boolean {
  return Object.entries(wanted).every(([key, value]) => actual[key] === value);
}

function shardKey(swarm: string, shard: number): string {
  return `${SHARD_PREFIX}${swarm}#${shard}`;
}

function tokenDigest(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function isLoopbackHost(value: string): boolean {
  const host = value
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, "");
  return (
    host === "localhost" ||
    host === "::1" ||
    host === "::ffff:127.0.0.1" ||
    /^127(?:\.\d{1,3}){3}$/u.test(host)
  );
}

function swarmRequestIsSecure(req: IncomingMessage): boolean {
  if ((req.socket as unknown as { readonly encrypted?: boolean } | undefined)?.encrypted === true)
    return true;
  const hostHeader = req.headers?.host;
  if (typeof hostHeader !== "string" || hostHeader.length === 0) return true;
  const host = hostHeader.startsWith("[")
    ? hostHeader.slice(1, hostHeader.indexOf("]") === -1 ? undefined : hostHeader.indexOf("]"))
    : hostHeader.split(":", 1)[0];
  return host === undefined || isLoopbackHost(host);
}

function idempotencyKey(input: SwarmDispatchInput): string {
  return `${input.swarmId}/${input.nodeId}/${input.subtaskId}`;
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
      ...(input.squadId === undefined ? {} : { squadId: input.squadId }),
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
      ...(meta.squadId === undefined ? {} : { squadId: text(meta.squadId, "squadId") }),
    },
    payload,
  };
}

function publicItem(
  item: WorkQueueItem,
  override?: { readonly nodeId?: string; readonly squadId?: string },
  steerNotes?: readonly string[],
): SwarmWorkItem {
  const { meta, payload } = decodeItem(item);
  return {
    id: item.id,
    idempotencyKey: item.idempotencyKey,
    swarmId: meta.swarmId,
    nodeId: override?.nodeId ?? meta.nodeId,
    subtaskId: meta.subtaskId,
    kind: item.kind,
    payload,
    labels: meta.labels,
    ...(override?.squadId === undefined && meta.squadId === undefined
      ? {}
      : { squadId: override?.squadId ?? meta.squadId }),
    ...(steerNotes === undefined || steerNotes.length === 0 ? {} : { steerNotes: [...steerNotes] }),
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

function requestActor(req: IncomingMessage, body: JsonObject): string {
  const header = req.headers["x-omega-actor"];
  return typeof header === "string" && header.trim().length > 0
    ? header
    : typeof body.actor === "string" && body.actor.trim().length > 0
      ? body.actor
      : "operator";
}

async function readJson(req: IncomingMessage): Promise<JsonObject> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_BODY_BYTES)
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

function resultFromItem(item: WorkQueueItem, sequence: number, at: number): SwarmResult {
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

const CONTROL_EVENT_ACTION: Readonly<
  Record<
    SwarmControlAction,
    "paused" | "resumed" | "stopping" | "stopped" | "steered" | "held" | "released"
  >
> = {
  pause: "paused",
  resume: "resumed",
  stop: "stopped",
  steer: "steered",
  retry: "resumed",
  reassign: "steered",
  hold: "held",
  release: "released",
};

function controlScope(input: SwarmControlInput): SwarmControlScope {
  if (input.scope === "member" && input.targetId === undefined)
    throw new SwarmHubError("invalid_request", 400, "A member target is required.");
  if (input.scope === "squad" && input.targetId === undefined)
    throw new SwarmHubError("invalid_request", 400, "A squad target is required.");
  if (input.scope === "swarm" && input.targetId !== undefined)
    throw new SwarmHubError("invalid_request", 400, "A swarm control cannot have a target.");
  return input.scope;
}

function controlNote(input: SwarmControlInput): string | undefined {
  const value = input.note ?? input.reason;
  return value === undefined ? undefined : text(value, "note", 8_192);
}

export function createSwarmHub(options: SwarmHubOptions = {}): SwarmHub {
  const shardCount = Math.max(1, Math.min(10_000, Math.floor(options.shardCount ?? 1)));
  const now = options.now ?? Date.now;
  const ownerId = text(options.ownerId ?? `omega-serve-${process.pid}`, "ownerId");
  const databasePath = options.databasePath;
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
  const tokens = new Map<string, string>();
  const authDigests = new Map<string, string>();
  const resultWaiters = new Map<string, Set<() => void>>();
  const resultSequences = new Map<string, number>();
  const controlEvents = new Map<string, SocietyTreeStreamEvent[]>();
  const controlSequences = new Map<string, number>();
  const pausedMembers = new Set<string>();
  const stoppedMembers = new Set<string>();
  const pausedSquads = new Set<string>();
  const stoppedSquads = new Set<string>();
  const heldSwarms = new Set<string>();
  const steeringNotes = new Map<string, string[]>();
  const assignments = new Map<string, { readonly nodeId?: string; readonly squadId?: string }>();
  const memberAssignments = new Map<
    string,
    { readonly nodeId?: string; readonly squadId?: string }
  >();
  const receiptLog = options.receiptLog ?? createSwarmControlReceiptLog();
  let nextResultSequence = 0;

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
  const memberKey = (swarm: string, target: string): string => `${swarm}/${target}`;
  const effectiveAssignment = (
    item: WorkQueueItem,
    meta: SwarmMeta,
  ): { readonly nodeId: string; readonly squadId: string } => {
    const override =
      assignments.get(item.idempotencyKey) ??
      memberAssignments.get(memberKey(meta.swarmId, meta.subtaskId));
    return {
      nodeId: override?.nodeId ?? meta.nodeId,
      squadId: override?.squadId ?? meta.squadId ?? meta.nodeId,
    };
  };
  const isBlocked = (swarm: string, item: WorkQueueItem, meta: SwarmMeta): boolean => {
    const assignment = effectiveAssignment(item, meta);
    return (
      heldSwarms.has(swarm) ||
      stoppedMembers.has(memberKey(swarm, meta.subtaskId)) ||
      pausedMembers.has(memberKey(swarm, meta.subtaskId)) ||
      pausedSquads.has(memberKey(swarm, assignment.squadId)) ||
      stoppedSquads.has(memberKey(swarm, assignment.squadId))
    );
  };
  const locate = (
    swarm: string,
    target: string,
    squad?: boolean,
  ): readonly {
    readonly item: WorkQueueItem;
    readonly shard: number;
    readonly meta: SwarmMeta;
    readonly assignment: { readonly nodeId: string; readonly squadId: string };
  }[] => {
    const found: {
      readonly item: WorkQueueItem;
      readonly shard: number;
      readonly meta: SwarmMeta;
      readonly assignment: { readonly nodeId: string; readonly squadId: string };
    }[] = [];
    for (let shard = 0; shard < shardCount; shard += 1) {
      for (const item of queue.list({ tenantId: shardKey(swarm, shard) })) {
        const { meta } = decodeItem(item);
        if (meta.swarmId !== swarm) continue;
        const assignment = effectiveAssignment(item, meta);
        const matches = squad
          ? assignment.squadId === target || assignment.nodeId === target
          : target.length === 0 ||
            item.id === target ||
            item.idempotencyKey === target ||
            meta.subtaskId === target;
        if (matches) found.push({ item, shard, meta, assignment });
      }
    }
    return found;
  };
  const takeNotes = (item: WorkQueueItem): readonly string[] | undefined => {
    const { meta } = decodeItem(item);
    const key = memberKey(meta.swarmId, meta.subtaskId);
    const notes = steeringNotes.get(key);
    if (notes !== undefined) steeringNotes.delete(key);
    return notes;
  };
  const findCandidate = (
    request: SwarmLeaseRequest,
    shards: readonly number[],
  ):
    | { readonly item: WorkQueueItem; readonly shard: number; readonly fence: number }
    | undefined => {
    for (const shard of shards) {
      let fence: number;
      try {
        fence = ensureOwnership(request.swarmId, shard);
      } catch (error) {
        if (error instanceof SwarmHubError && error.code === "shard_not_owned") continue;
        throw error;
      }
      const candidates = queue.list({
        tenantId: shardKey(request.swarmId, shard),
        ...(request.kind === undefined ? {} : { kind: request.kind }),
      });
      for (const item of candidates) {
        if (item.state !== "queued") continue;
        const { meta } = decodeItem(item);
        if (
          meta.swarmId !== request.swarmId ||
          !labelsMatch(meta.labels, request.labels ?? {}) ||
          isBlocked(request.swarmId, item, meta)
        )
          continue;
        return { item, shard, fence };
      }
    }
    return undefined;
  };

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
      const squadId = input.squadId === undefined ? undefined : text(input.squadId, "squadId");
      const shard = shardForKey(nodeId, shardCount);
      const fence = ensureOwnership(id, shard);
      const result = queue.enqueue(
        {
          idempotencyKey: `${id}/${nodeId}/${subtaskId}`,
          kind,
          payload: encodePayload(
            {
              ...input,
              swarmId: id,
              nodeId,
              subtaskId,
              kind,
              payload: input.payload,
              ...(squadId === undefined ? {} : { squadId }),
            },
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
      const deadline =
        now() +
        Math.min(
          SWARM_LEASE_WAIT_MS,
          Math.max(0, Math.floor(request.waitMs ?? SWARM_LEASE_WAIT_MS)),
        );
      while (true) {
        const candidate = findCandidate({ ...request, swarmId: id, workerId }, wantedShards);
        if (candidate !== undefined) {
          const lease = queue.lease(workerId, {
            tenantId: shardKey(id, candidate.shard),
            ...(request.kind === undefined ? {} : { kind: request.kind }),
            idempotencyKey: candidate.item.idempotencyKey,
            now: now(),
            fenceFor: () => ({ epoch: candidate.fence, shard: candidate.shard }),
          });
          if (lease !== undefined) {
            const leasedMeta = decodeItem(lease.item).meta;
            const leasedAssignment = effectiveAssignment(lease.item, leasedMeta);
            return {
              item: publicItem(lease.item, leasedAssignment, takeNotes(lease.item)),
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
    },

    renew(input): WorkQueueItem {
      const id = swarmId(input.swarmId);
      // The shard is recovered from the leased item, so a caller never has to send an untrusted shard id.
      const leased = queue
        .list({ state: "leased" })
        .find((candidate) => candidate.leaseId === input.leaseId);
      if (leased === undefined)
        throw new SwarmHubError("unknown_lease", 404, "Unknown swarm lease.");
      const { meta } = decodeItem(leased);
      if (meta.swarmId !== id)
        throw new SwarmHubError("unknown_lease", 404, "Unknown swarm lease.");
      const shard = shardForKey(meta.nodeId, shardCount);
      assertOwned(id, shard, input.fence);
      return queue.renewLease(input.leaseId, { now: now() });
    },

    complete(input): WorkQueueItem {
      const id = swarmId(input.swarmId);
      const leased = queue
        .list({ state: "leased" })
        .find((candidate) => candidate.leaseId === input.leaseId);
      if (leased === undefined)
        throw new SwarmHubError("unknown_lease", 404, "Unknown swarm lease.");
      const { meta } = decodeItem(leased);
      if (meta.swarmId !== id)
        throw new SwarmHubError("unknown_lease", 404, "Unknown swarm lease.");
      const shard = shardForKey(meta.nodeId, shardCount);
      assertOwned(id, shard, input.fence);
      const done = queue.complete(input.leaseId, {
        now: now(),
        ...(input.result === undefined ? {} : { result: input.result }),
      });
      wake(id);
      return done;
    },

    fail(input): WorkQueueItem {
      const id = swarmId(input.swarmId);
      const error = text(input.error, "error", 4096);
      const leased = queue
        .list({ state: "leased" })
        .find((candidate) => candidate.leaseId === input.leaseId);
      if (leased === undefined)
        throw new SwarmHubError("unknown_lease", 404, "Unknown swarm lease.");
      const { meta } = decodeItem(leased);
      if (meta.swarmId !== id)
        throw new SwarmHubError("unknown_lease", 404, "Unknown swarm lease.");
      const shard = shardForKey(meta.nodeId, shardCount);
      assertOwned(id, shard, input.fence);
      const retryable =
        input.retryable === true &&
        ["lease_expired", "worker_lost", "worker_revoked"].some((reason) => error.includes(reason));
      const failed = queue.fail(input.leaseId, error, {
        now: now(),
        retryable,
        ...(input.retryInMs === undefined ? {} : { retryInMs: input.retryInMs }),
      });
      wake(id);
      return failed;
    },

    heartbeat(input): { readonly renewed: number; readonly lost: number } {
      const id = swarmId(input.swarmId);
      const workerId = text(input.workerId, "workerId");
      let renewed = 0;
      let lost = 0;
      for (const lease of input.leases) {
        try {
          const item = queue
            .list({ state: "leased" })
            .find((candidate) => candidate.leaseId === lease.leaseId);
          if (item === undefined) {
            lost += 1;
            continue;
          }
          const { meta } = decodeItem(item);
          if (meta.swarmId !== id) {
            lost += 1;
            continue;
          }
          const shard = shardForKey(meta.nodeId, shardCount);
          assertOwned(id, shard, lease.fence);
          // Heartbeats stay in memory; a takeover gives live leases a fresh grace window instead.
          queue.heartbeat(lease.leaseId, { now: now() });
          renewed += 1;
        } catch {
          lost += 1;
        }
      }
      void workerId;
      return { renewed, lost };
    },

    results(inputSwarmId, after = -1): readonly SwarmResult[] {
      const id = swarmId(inputSwarmId);
      const out: SwarmResult[] = [];
      for (let shard = 0; shard < shardCount; shard += 1) {
        for (const item of queue.list({ tenantId: shardKey(id, shard) })) {
          if (item.state !== "done" && item.state !== "failed" && item.state !== "dead") continue;
          let sequence = resultSequences.get(item.id);
          if (sequence === undefined) {
            sequence = nextResultSequence++;
            resultSequences.set(item.id, sequence);
          }
          if (sequence <= after) continue;
          out.push(resultFromItem(item, sequence, now()));
        }
      }
      return out;
    },

    events(inputSwarmId, after = -1): readonly SocietyTreeStreamEvent[] {
      const id = swarmId(inputSwarmId);
      return (controlEvents.get(id) ?? []).filter((event) => event.sequence > after);
    },

    receipts(inputSwarmId): readonly SwarmControlReceipt[] {
      return receiptLog.list(swarmId(inputSwarmId));
    },

    control(input): SwarmControlResult {
      const id = swarmId(input.swarmId);
      const scope = controlScope({ ...input, swarmId: id });
      if (!(input.action in CONTROL_EVENT_ACTION))
        throw new SwarmHubError("invalid_request", 400, "Unknown swarm control action.");
      const action = input.action;
      if (
        (scope === "swarm" && action !== "hold" && action !== "release") ||
        (scope !== "swarm" && (action === "hold" || action === "release"))
      ) {
        throw new SwarmHubError(
          "invalid_request",
          400,
          `${action} is not valid for ${scope} control.`,
        );
      }
      const actor = text(input.actor ?? "operator", "actor", 128);
      const targetId = input.targetId === undefined ? undefined : text(input.targetId, "targetId");
      const note = controlNote(input);
      const reason = note ?? `${action} requested by ${actor}`;
      const located = targetId === undefined ? [] : locate(id, targetId, scope === "squad");
      const memberTargets =
        scope === "member"
          ? [
              ...new Set([
                ...(targetId === undefined ? [] : [targetId]),
                ...located.map(({ meta }) => meta.subtaskId),
              ]),
            ]
          : located.map(({ meta }) => meta.subtaskId);
      let status: SwarmControlResult["status"] = "delivered";
      const affected =
        scope === "swarm" ||
        located.length > 0 ||
        action === "pause" ||
        action === "resume" ||
        action === "stop" ||
        action === "steer" ||
        action === "hold" ||
        action === "release";

      if (action === "hold" || action === "release") {
        if (scope !== "swarm")
          throw new SwarmHubError("invalid_request", 400, `${action} is only valid for a swarm.`);
        if (action === "hold") heldSwarms.add(id);
        else heldSwarms.delete(id);
        wake(id);
      } else if (action === "pause" || action === "resume") {
        const targetSet =
          scope === "member" ? memberTargets : scope === "squad" ? [targetId!] : [id];
        const destination = action === "pause" ? pausedMembers : pausedMembers;
        if (scope === "squad") {
          if (action === "pause") pausedSquads.add(memberKey(id, targetId!));
          else pausedSquads.delete(memberKey(id, targetId!));
        } else if (scope === "swarm") {
          if (action === "pause") heldSwarms.add(id);
          else heldSwarms.delete(id);
        } else {
          for (const target of targetSet) {
            if (action === "pause") destination.add(memberKey(id, target));
            else destination.delete(memberKey(id, target));
          }
        }
        if (action === "resume") wake(id);
      } else if (action === "stop") {
        if (scope === "swarm") {
          heldSwarms.add(id);
          for (const item of locate(id, "", false)) {
            if (item.item.state !== "leased" || item.item.leaseId === undefined) continue;
            try {
              queue.fail(item.item.leaseId, "worker_revoked", { now: now(), retryable: false });
            } catch {
              /* takeover won the lease */
            }
          }
        } else if (scope === "squad") {
          stoppedSquads.add(memberKey(id, targetId!));
          for (const item of located) {
            if (item.item.state !== "leased" || item.item.leaseId === undefined) continue;
            try {
              queue.fail(item.item.leaseId, "worker_revoked", { now: now(), retryable: false });
            } catch {
              /* takeover won the lease */
            }
          }
        } else {
          for (const target of memberTargets) stoppedMembers.add(memberKey(id, target));
          for (const item of located) {
            if (item.item.state !== "leased" || item.item.leaseId === undefined) continue;
            try {
              queue.fail(item.item.leaseId, "worker_revoked", { now: now(), retryable: false });
            } catch {
              /* takeover won the lease */
            }
          }
        }
        wake(id);
      } else if (action === "steer") {
        if (note === undefined)
          throw new SwarmHubError("invalid_request", 400, "A steer note is required.");
        const targets =
          scope === "member" ? memberTargets : located.map(({ meta }) => meta.subtaskId);
        if (scope === "swarm")
          throw new SwarmHubError(
            "invalid_request",
            400,
            "Steer requires a member or squad target.",
          );
        for (const target of targets) {
          const key = memberKey(id, target);
          const notes = steeringNotes.get(key) ?? [];
          notes.push(note);
          steeringNotes.set(key, notes);
        }
        if (targets.length === 0) status = "queued";
      } else if (action === "retry") {
        if (scope === "swarm")
          throw new SwarmHubError(
            "invalid_request",
            400,
            "Retry requires a member or squad target.",
          );
        if (located.length === 0) status = "not_running";
        for (const target of located) {
          if (target.item.state === "done") continue;
          if (target.item.state === "leased" && target.item.leaseId !== undefined) {
            try {
              queue.fail(target.item.leaseId, "worker_revoked", { now: now(), retryable: false });
            } catch {
              continue;
            }
          }
          const current = queue.get(target.item.id);
          if (current === undefined || (current.state !== "failed" && current.state !== "dead"))
            continue;
          const inputForQueue: SwarmDispatchInput = {
            swarmId: id,
            nodeId: target.assignment.nodeId,
            subtaskId: target.meta.subtaskId,
            kind: current.kind,
            payload: decodeItem(current).payload,
            labels: target.meta.labels,
            squadId: target.assignment.squadId,
            maxAttempts: current.maxAttempts,
          };
          queue.enqueue(
            {
              idempotencyKey: current.idempotencyKey,
              kind: current.kind,
              payload: encodePayload(inputForQueue, target.meta.labels),
              tenantId: shardKey(id, target.shard),
              maxAttempts: current.maxAttempts,
            },
            { now: now() },
          );
        }
        wake(id);
      } else if (action === "reassign") {
        const nodeId = input.nodeId === undefined ? undefined : text(input.nodeId, "nodeId");
        const squadId = input.squadId === undefined ? undefined : text(input.squadId, "squadId");
        if (nodeId === undefined && squadId === undefined)
          throw new SwarmHubError("invalid_request", 400, "reassign needs nodeId or squadId.");
        if (scope === "swarm")
          throw new SwarmHubError(
            "invalid_request",
            400,
            "Reassign requires a member or squad target.",
          );
        const targets =
          located.length === 0 && targetId !== undefined
            ? [{ item: undefined, meta: { subtaskId: targetId } as SwarmMeta }]
            : located;
        for (const target of targets) {
          const assignment = {
            ...(nodeId === undefined ? {} : { nodeId }),
            ...(squadId === undefined ? {} : { squadId }),
          };
          const key = target.item?.idempotencyKey;
          if (key === undefined)
            memberAssignments.set(memberKey(id, target.meta.subtaskId), assignment);
          else assignments.set(key, assignment);
        }
        if (targets.length === 0) status = "not_running";
      }

      if (!affected && status === "delivered") status = "not_running";
      const eventTarget = targetId ?? (scope === "swarm" ? "swarm" : "unknown");
      const eventList = controlEvents.get(id) ?? [];
      const sequence = controlSequences.get(id) ?? 0;
      const event: SocietyTreeStreamEvent = {
        protocol: OMEGA_SOCIETY_TREE_EVENT_PROTOCOL,
        runId: id,
        sequence,
        timestamp: new Date(now()).toISOString(),
        kind: "agent.control",
        nodeId: located[0]?.assignment.nodeId ?? input.nodeId ?? eventTarget,
        metadata: {
          action: CONTROL_EVENT_ACTION[action],
          actor,
          scope,
          ...(scope === "member" && targetId !== undefined ? { taskId: targetId } : {}),
          reason,
          ...(action === "retry" ? { requestedAction: action } : {}),
          ...(action === "reassign"
            ? {
                requestedAction: action,
                nodeId: input.nodeId ?? null,
                squadId: input.squadId ?? null,
              }
            : {}),
        },
      };
      eventList.push(event);
      controlEvents.set(id, eventList);
      controlSequences.set(id, sequence + 1);
      const targetFields = targetId === undefined ? {} : { targetId };
      const taskFields = scope === "member" && targetId !== undefined ? { taskId: targetId } : {};
      const receiptNoteFields =
        action === "steer" && note !== undefined
          ? {
              noteLength: note.length,
              noteSha256: `sha256:${createHash("sha256").update(note).digest("hex")}`,
            }
          : {};
      const receipt = receiptLog.append({
        swarmId: id,
        action,
        actor,
        scope,
        ...targetFields,
        ...taskFields,
        ...receiptNoteFields,
        status,
        reason: action === "steer" ? "steer note queued" : reason,
        at: event.timestamp,
      });
      return {
        swarmId: id,
        scope,
        action,
        status,
        ...targetFields,
        ...taskFields,
        receipt,
        event,
      };
    },

    authorize(inputSwarmId, token): boolean {
      const id = swarmId(inputSwarmId);
      return token !== undefined && authDigestFor(id) === tokenDigest(token);
    },

    owns(inputSwarmId, shard, fence): boolean {
      const id = swarmId(inputSwarmId);
      return shard >= 0 && shard < shardCount && owned(id, shard, fence);
    },

    close(): void {
      manager.close();
      if (options.queue === undefined) queue.close?.();
      if (options.leaseStore === undefined) leaseStore.close();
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

async function handleSwarm(
  context: ServeMountContext,
  hub: SwarmHub,
  operatorToken: string | undefined,
): Promise<void> {
  const headers = { ...context.cors, "cache-control": "no-store" };
  try {
    if (!swarmRequestIsSecure(context.req))
      throw new SwarmHubError(
        "insecure_transport",
        400,
        "Swarm requests require HTTPS off loopback.",
      );
    if (context.pathname === "/swarm/v1/swarms" && context.method === "POST") {
      if (context.principal?.kind !== "token" && bearer(context.req) !== operatorToken)
        throw new SwarmHubError("unauthorized", 401, "A hub operator credential is required.");
      const body = await readJson(context.req);
      const created = hub.createSwarm(
        body.swarmId as string,
        typeof body.token === "string" ? body.token : undefined,
      );
      jsonResponse(context, 201, created);
      return;
    }
    const streamMatch = /^\/swarm\/v1\/swarms\/([^/]+)\/(results|events|stream|receipts)$/u.exec(
      context.pathname,
    );
    if (streamMatch !== null && context.method === "GET") {
      const id = decodeURIComponent(streamMatch[1]!);
      if (!hub.authorize(id, bearer(context.req)))
        throw new SwarmHubError("unauthorized", 401, "A swarm credential is required.");
      context.req.resume();
      const after = Number(new URLSearchParams(context.search ?? "").get("after") ?? "-1");
      if (streamMatch[2] === "receipts") {
        jsonResponse(context, 200, { receipts: hub.receipts(id) });
        return;
      }
      const records = streamMatch[2] === "results" ? hub.results(id, after) : hub.events(id, after);
      if (context.res.headersSent === false)
        context.res.writeHead(200, {
          ...headers,
          "content-type": "text/event-stream",
          connection: "keep-alive",
        });
      for (const record of records) {
        const kind = streamMatch[2] === "results" ? "result" : "event";
        const sequence = record.sequence;
        context.res.write(`id: ${sequence}\nevent: ${kind}\ndata: ${JSON.stringify(record)}\n\n`);
      }
      context.res.end();
      return;
    }
    const controlMatch =
      /^\/swarm\/v1\/swarms\/([^/]+)\/(members|squads)\/([^/]+)\/(pause|resume|stop|steer|retry|reassign)$/u.exec(
        context.pathname,
      );
    const swarmControlMatch = /^\/swarm\/v1\/swarms\/([^/]+)\/(hold|release)$/u.exec(
      context.pathname,
    );
    if (context.method === "POST" && (controlMatch !== null || swarmControlMatch !== null)) {
      const match = controlMatch ?? swarmControlMatch!;
      const id = decodeURIComponent(match[1]!);
      if (!hub.authorize(id, bearer(context.req)))
        throw new SwarmHubError("unauthorized", 401, "A swarm credential is required.");
      const body = await readJson(context.req);
      const scope: SwarmControlScope =
        controlMatch === null ? "swarm" : controlMatch[2] === "members" ? "member" : "squad";
      const targetId = controlMatch === null ? undefined : decodeURIComponent(controlMatch[3]!);
      const action = (
        controlMatch === null ? swarmControlMatch![2] : controlMatch[4]
      ) as SwarmControlAction;
      const result = hub.control({
        swarmId: id,
        scope,
        action,
        ...(targetId === undefined ? {} : { targetId }),
        actor: requestActor(context.req, body),
        ...(typeof body.note === "string" ? { note: body.note } : {}),
        ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
        ...(typeof body.nodeId === "string" ? { nodeId: body.nodeId } : {}),
        ...(typeof body.squadId === "string" ? { squadId: body.squadId } : {}),
      });
      jsonResponse(context, 200, result);
      return;
    }
    if (!context.pathname.startsWith(`${SWARM_PREFIX}/`)) {
      const body = await readJson(context.req);
      const worker = typeof body.workerId === "string" ? body.workerId : "compat-worker";
      if (context.principal?.kind !== "token")
        throw new SwarmHubError("unauthorized", 401, "The serve credential is required.");
      const claimed = await hub.lease({
        swarmId: typeof body.swarmId === "string" ? body.swarmId : "default",
        workerId: worker,
        waitMs: typeof body.waitMs === "number" ? body.waitMs : 0,
      });
      jsonResponse(context, 200, { record: claimed === undefined ? null : claimed.item.payload });
      return;
    }
    const body = await readJson(context.req);
    const inputSwarm = body.swarmId;
    if (typeof inputSwarm !== "string" || !hub.authorize(inputSwarm, bearer(context.req)))
      throw new SwarmHubError("unauthorized", 401, "A swarm credential is required.");
    if (context.pathname === "/swarm/v1/lease" && context.method === "POST") {
      const lease = await hub.lease({
        swarmId: inputSwarm,
        workerId: body.workerId as string,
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
        leases: leases as { readonly leaseId: string; readonly fence: number }[],
      });
      jsonResponse(context, 200, heartbeat);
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
}

export function createSwarmMount(options: SwarmMountOptions = {}): {
  readonly mount: ServeMount;
  readonly hub: SwarmHub;
  close(): void;
} {
  const hub = createSwarmHub(options);
  const mount: ServeMount = {
    name: "swarm",
    matches: ({ method, pathname }) =>
      pathname.startsWith(`${SWARM_PREFIX}/`) ||
      (method === "POST" && pathname === "/runs/claim-next"),
    access: ({ pathname }) => (pathname === "/runs/claim-next" ? "token" : "open"),
    handle: (context) => handleSwarm(context, hub, options.operatorToken),
  };
  return { mount, hub, close: () => hub.close() };
}

export const swarmMount: ServeMount = createSwarmMount().mount;
