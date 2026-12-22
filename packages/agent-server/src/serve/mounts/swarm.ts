import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import {
  createTenantLeaseManager,
  createTenantLeaseSqliteStore,
  createWorkQueue,
  createWorkQueueSqliteEventStore,
  shardForKey,
  type JsonObject,
  type SocietyTreeStreamEvent,
  type TenantLeaseManager,
  type TenantLeaseStore,
  type WorkQueue,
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

export type {
  SwarmBoardMemberPage,
  SwarmBoardMemberQuery,
  SwarmBoardView,
} from "./swarm-board-stream.js";

export interface SwarmHubOptions {
  readonly shardCount?: number;
  readonly ownerId?: string;
  readonly databasePath?: string;
  readonly queue?: WorkQueue;
  readonly leaseStore?: TenantLeaseStore;
  readonly now?: () => number;
  readonly operatorToken?: string;
  readonly board?: {
    readonly ringSize?: number;
    readonly queueSize?: number;
    /** Where board events persist. Defaults to `databasePath`; omitted with no database keeps memory only. */
    readonly databasePath?: string;
  };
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
  /**
   * A worker's coalesced progress for one lease. A member is shown at most one delta per
   * {@link SWARM_BOARD_MEMBER_DELTA_MS}; a faster one is not accepted, and its token count (a running total) carries
   * into the next accepted delta.
   */
  progress(input: {
    readonly swarmId: string;
    readonly leaseId: string;
    readonly fence?: number;
    readonly lastLine?: string;
    readonly toolName?: string;
    readonly tokens?: number;
  }): { readonly accepted: boolean };
  results(swarmId: string, after?: number): readonly SwarmResult[];
  appendEvent(swarmId: string, event: SocietyTreeStreamEvent): boolean;
  createEvent(input: Parameters<SwarmBoardStore["createEvent"]>[0]): SocietyTreeStreamEvent;
  subscribeEvents(swarmId: string, view: SwarmBoardView, after?: string): SwarmBoardSubscription;
  queryMembers(swarmId: string, query?: SwarmBoardMemberQuery): SwarmBoardMemberPage;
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

function publicItem(item: WorkQueueItem): SwarmWorkItem {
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
  let nextResultSequence = 0;
  const boardDatabasePath =
    options.board?.databasePath ?? (databasePath === ":memory:" ? undefined : databasePath);
  const board = createSwarmBoardStore({
    now,
    ...(options.board?.ringSize === undefined ? {} : { ringSize: options.board.ringSize }),
    ...(options.board?.queueSize === undefined ? {} : { queueSize: options.board.queueSize }),
    ...(boardDatabasePath === undefined ? {} : { databasePath: boardDatabasePath }),
  });
  /** Per live lease: when its member last showed a delta, and the running token total it reported. */
  const progressByLease = new Map<string, { at: number; tokens: number }>();
  const boardEvent = (
    swarm: string,
    kind: SocietyTreeStreamEvent["kind"],
    nodeId: string,
    metadata: JsonObject,
  ): void => {
    try {
      board.append(swarm, board.createEvent({ swarmId: swarm, kind, nodeId, metadata }));
    } catch {
      // The board is a view of the queue: a failed board write never undoes or fails the queue transition.
    }
  };
  const leasedItem = (swarm: string, leaseId: string, fence: number | undefined) => {
    const leased = queue
      .list({ state: "leased" })
      .find((candidate) => candidate.leaseId === leaseId);
    if (leased === undefined) throw new SwarmHubError("unknown_lease", 404, "Unknown swarm lease.");
    const { meta } = decodeItem(leased);
    if (meta.swarmId !== swarm)
      throw new SwarmHubError("unknown_lease", 404, "Unknown swarm lease.");
    assertOwned(swarm, shardForKey(meta.nodeId, shardCount), fence);
    return { leased, meta };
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
        if (meta.swarmId !== request.swarmId || !labelsMatch(meta.labels, request.labels ?? {}))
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
      board.ensure(id);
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
      const result = queue.enqueue(
        {
          idempotencyKey: `${id}/${nodeId}/${subtaskId}`,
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
            const { meta } = decodeItem(lease.item);
            boardEvent(id, "agent.task.progress", meta.nodeId, {
              memberId: memberOf(meta),
              taskId: lease.item.idempotencyKey,
              attempt: lease.item.attempts,
              placement: request.labels?.placement ?? "remote",
              text: `leased by ${workerId}`,
            });
            return {
              item: publicItem(lease.item),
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
      progressByLease.delete(input.leaseId);
      // The result stays in the queue; the board row only records the outcome.
      boardEvent(id, "agent.task.completed", meta.nodeId, {
        memberId: memberOf(meta),
        taskId: leased.idempotencyKey,
        ok: true,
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
      progressByLease.delete(input.leaseId);
      const line = error.slice(0, 200);
      // A retried attempt is still running work; only a settled failure fails the member.
      if (failed.state === "queued")
        boardEvent(id, "agent.task.progress", meta.nodeId, {
          memberId: memberOf(meta),
          taskId: leased.idempotencyKey,
          attempt: failed.attempts,
          text: `retrying: ${line}`,
        });
      else
        boardEvent(id, "agent.task.completed", meta.nodeId, {
          memberId: memberOf(meta),
          taskId: leased.idempotencyKey,
          ok: false,
          summary: line,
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

    progress(input): { readonly accepted: boolean } {
      const id = swarmId(input.swarmId);
      const leaseId = text(input.leaseId, "leaseId");
      const { leased, meta } = leasedItem(id, leaseId, input.fence);
      const at = now();
      const previous = progressByLease.get(leaseId);
      if (previous !== undefined && at - previous.at < SWARM_BOARD_MEMBER_DELTA_MS)
        return { accepted: false };
      const total =
        typeof input.tokens === "number" && Number.isFinite(input.tokens) && input.tokens >= 0
          ? input.tokens
          : (previous?.tokens ?? 0);
      const delta = Math.max(0, total - (previous?.tokens ?? 0));
      progressByLease.delete(leaseId);
      progressByLease.set(leaseId, { at, tokens: Math.max(total, previous?.tokens ?? 0) });
      // A lease that expires never completes; keep the map bounded by the live leases it can describe.
      if (progressByLease.size > 20_000) {
        const oldest = progressByLease.keys().next().value;
        if (oldest !== undefined) progressByLease.delete(oldest);
      }
      const line =
        typeof input.lastLine === "string" && input.lastLine.length > 0
          ? input.lastLine.slice(0, 200)
          : typeof input.toolName === "string" && input.toolName.length > 0
            ? `using ${input.toolName.slice(0, 64)}`
            : undefined;
      boardEvent(id, "agent.task.progress", meta.nodeId, {
        memberId: memberOf(meta),
        taskId: leased.idempotencyKey,
        ...(line === undefined ? {} : { text: line }),
        ...(delta > 0 ? { tokensDelta: delta } : {}),
      });
      return { accepted: true };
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
      board.close();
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
    const match = /^\/swarm\/v1\/swarms\/([^/]+)\/results$/u.exec(context.pathname);
    if (match !== null && context.method === "GET") {
      const id = decodeURIComponent(match[1]!);
      if (!hub.authorize(id, bearer(context.req)))
        throw new SwarmHubError("unauthorized", 401, "A swarm credential is required.");
      context.req.resume();
      const results = hub.results(
        id,
        Number(new URLSearchParams(context.search ?? "").get("after") ?? "-1"),
      );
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
    if (context.pathname === "/swarm/v1/progress" && context.method === "POST") {
      jsonResponse(
        context,
        200,
        hub.progress({
          swarmId: inputSwarm,
          leaseId: body.leaseId as string,
          ...(typeof body.fence === "number" ? { fence: body.fence } : {}),
          ...(typeof body.lastLine === "string" ? { lastLine: body.lastLine } : {}),
          ...(typeof body.toolName === "string" ? { toolName: body.toolName } : {}),
          ...(typeof body.tokens === "number" ? { tokens: body.tokens } : {}),
        }),
      );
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
