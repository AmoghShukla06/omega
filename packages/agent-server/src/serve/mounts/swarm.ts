import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import {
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
  type WorkQueueItemPriority,
  createAgentMessage,
  InMemoryAgentMailboxStore,
  PostgresAgentMailboxStore,
  type AgentMailboxDelivery,
  type AgentMailboxAcknowledgementStatus,
  type AgentMailboxPostgresStoreOptions,
  type AgentMailboxStore,
  type AgentReference,
  type CreateAgentMailboxSessionInput,
  type CreateAgentMessageInput,
} from "@omega/core";
import type { ServeMount, ServeMountContext } from "./types.js";

export const SWARM_PROTOCOL = "omega-swarm/v1" as const;
export const SWARM_PREFIX = "/swarm/v1";
export const SWARM_LEASE_WAIT_MS = 25_000;
const MAX_BODY_BYTES = 1 << 20;
export const AGENT_MAILBOX_MAX_MESSAGE_BYTES = 64 * 1024;
const DEFAULT_AGENT_MAILBOX_INBOX_SIZE = 1_000;
const DEFAULT_AGENT_MAILBOX_RATE_LIMIT = { max: 60, windowMs: 60_000 } as const;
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

export interface SwarmHubOptions {
  readonly shardCount?: number;
  readonly ownerId?: string;
  readonly databasePath?: string;
  readonly queue?: WorkQueue;
  readonly leaseStore?: TenantLeaseStore;
  readonly now?: () => number;
  readonly operatorToken?: string;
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

class AgentMailboxHttpError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "AgentMailboxHttpError";
  }
}

interface AgentMailboxSubscriber {
  readonly sessionId: string;
  readonly response: import("node:http").ServerResponse;
}

interface AgentMailboxRuntime {
  readonly store: AgentMailboxStore;
  readonly maxInboxSize: number;
  readonly rateLimit: { readonly max: number; readonly windowMs: number };
  readonly senderWindows: Map<string, { startedAt: number; count: number }>;
  readonly subscribers: Map<string, Set<AgentMailboxSubscriber>>;
  readonly ownsStore: boolean;
}

function errorResponse(context: ServeMountContext, error: unknown): void {
  if (error instanceof AgentMailboxHttpError) {
    context.sendError(error.status, error.code, error.message, {
      ...context.cors,
      "cache-control": "no-store",
    });
    return;
  }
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

function mailboxIdentity(context: ServeMountContext): AgentReference {
  const principal = context.principal;
  if (principal === undefined)
    throw new AgentMailboxHttpError("unauthorized", 401, "An authenticated principal is required.");
  if (principal.kind === "token") return { id: "principal:token", kind: "system" };
  if (principal.kind === "service") return { id: "principal:service", kind: "system" };
  return {
    id: principal.id,
    kind:
      principal.kind === "user" ? "human" : principal.kind === "channel" ? "tool" : "remote_agent",
  };
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function requiredTextValue(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 4096) {
    throw new AgentMailboxHttpError("invalid_request", 400, `Invalid ${field}.`);
  }
  return value.trim();
}

function mailboxReference(value: unknown, field: string): AgentReference {
  if (typeof value === "string") return { id: requiredTextValue(value, field) };
  const object = objectValue(value);
  if (object === undefined || typeof object.id !== "string") {
    throw new AgentMailboxHttpError("invalid_request", 400, `Invalid ${field}.`);
  }
  const id = requiredTextValue(object.id, field);
  return typeof object.kind === "string"
    ? { id, kind: object.kind as NonNullable<AgentReference["kind"]> }
    : { id };
}

function mailboxPathId(pathname: string, prefix: string, suffix = ""): string | undefined {
  if (!pathname.startsWith(prefix) || !pathname.endsWith(suffix)) return undefined;
  const encoded = pathname.slice(prefix.length, pathname.length - suffix.length);
  return encoded.length === 0 || encoded.includes("/") ? undefined : decodeURIComponent(encoded);
}

function consumeMailboxRate(runtime: AgentMailboxRuntime, senderId: string, now: number): void {
  const current = runtime.senderWindows.get(senderId);
  if (current === undefined || now - current.startedAt >= runtime.rateLimit.windowMs) {
    runtime.senderWindows.set(senderId, { startedAt: now, count: 1 });
    return;
  }
  if (current.count >= runtime.rateLimit.max) {
    throw new AgentMailboxHttpError(
      "rate_limited",
      429,
      "The sender mailbox rate limit has been exceeded.",
    );
  }
  current.count += 1;
}

function publishMailbox(
  runtime: AgentMailboxRuntime,
  sessionId: string,
  event: string,
  value: unknown,
  id?: string,
): void {
  const subscribers = runtime.subscribers.get(sessionId);
  if (subscribers === undefined) return;
  const frame = `${id === undefined ? "" : `id: ${id}\\n`}event: ${event}\\ndata: ${JSON.stringify(value)}\\n\\n`;
  for (const subscriber of subscribers) {
    try {
      subscriber.response.write(frame);
    } catch {
      subscribers.delete(subscriber);
    }
  }
  if (subscribers.size === 0) runtime.subscribers.delete(sessionId);
}

function mailboxInputFromBody(body: Record<string, unknown>): Record<string, unknown> {
  const nested = objectValue(body.message);
  return nested ?? body;
}

function mailboxError(error: unknown): AgentMailboxHttpError | undefined {
  if (error instanceof AgentMailboxHttpError) return error;
  if (
    typeof error === "object" &&
    error !== null &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    const code = (error as { code: string }).code;
    if (code.startsWith("agent_mailbox_"))
      return new AgentMailboxHttpError(
        code,
        code === "agent_mailbox_caller_required" ? 401 : 409,
        error instanceof Error ? error.message : code,
      );
  }
  if (error instanceof Error && /not found/i.test(error.message))
    return new AgentMailboxHttpError("not_found", 404, error.message);
  if (error instanceof Error && /required|invalid|must be/i.test(error.message))
    return new AgentMailboxHttpError("invalid_request", 400, error.message);
  return undefined;
}

async function handleAgentMailbox(
  context: ServeMountContext,
  runtime: AgentMailboxRuntime,
): Promise<void> {
  try {
    const identity = mailboxIdentity(context);
    const path = context.pathname;
    if (path === "/agent-mailboxes" && context.method === "POST") {
      const body = await readJson(context.req);
      const session = await runtime.store.saveSession(
        body as unknown as CreateAgentMailboxSessionInput,
      );
      publishMailbox(runtime, session.id, "session", session);
      jsonResponse(context, 201, { agentMailbox: session });
      return;
    }

    const eventsId = mailboxPathId(path, "/agent-mailboxes/", "/events");
    if (eventsId !== undefined && context.method === "GET") {
      context.req.resume();
      const snapshot = await runtime.store.snapshot(eventsId);
      const header = context.req.headers["last-event-id"];
      const after = Number.parseInt(typeof header === "string" ? header : "-1", 10);
      if (context.res.headersSent === false) {
        context.res.writeHead(200, {
          ...context.cors,
          "cache-control": "no-store",
          "content-type": "text/event-stream",
          connection: "keep-alive",
        });
      }
      if (!Number.isFinite(after) || after < 0)
        context.res.write(`event: snapshot\\ndata: ${JSON.stringify(snapshot)}\\n\\n`);
      for (const delivery of snapshot.deliveries) {
        if (delivery.sequence > after)
          context.res.write(
            `id: ${delivery.sequence}\\nevent: delivery\\ndata: ${JSON.stringify(delivery)}\\n\\n`,
          );
      }
      const subscriber: AgentMailboxSubscriber = { sessionId: eventsId, response: context.res };
      const subscribers = runtime.subscribers.get(eventsId) ?? new Set<AgentMailboxSubscriber>();
      subscribers.add(subscriber);
      runtime.subscribers.set(eventsId, subscribers);
      context.req.once("close", () => {
        subscribers.delete(subscriber);
        if (subscribers.size === 0) runtime.subscribers.delete(eventsId);
      });
      return;
    }

    const snapshotId = mailboxPathId(path, "/agent-mailboxes/");
    if (snapshotId !== undefined && context.method === "GET") {
      context.req.resume();
      jsonResponse(context, 200, { snapshot: await runtime.store.snapshot(snapshotId) });
      return;
    }

    const sendMatch = /^\/agent-mailboxes\/([^/]+)\/deliveries$/u.exec(path);
    if (sendMatch !== null && context.method === "POST") {
      const sessionId = decodeURIComponent(sendMatch[1]!);
      const body = await readJson(context.req);
      const input = mailboxInputFromBody(body);
      const target = mailboxReference(input.to ?? body.to, "to");
      if (!Object.hasOwn(input, "content") && !Object.hasOwn(body, "content"))
        throw new AgentMailboxHttpError(
          "invalid_request",
          400,
          "A mailbox message requires content.",
        );
      const untrusted = { ...input };
      delete untrusted.from;
      delete untrusted.to;
      const message = createAgentMessage({
        ...(untrusted as unknown as CreateAgentMessageInput),
        from: identity,
        to: target,
        intent:
          typeof input.intent === "string"
            ? (input.intent as CreateAgentMessageInput["intent"])
            : "request",
        content: (input.content ?? body.content) as CreateAgentMessageInput["content"],
      });
      const contentBytes = Buffer.byteLength(JSON.stringify(message.content) ?? "", "utf8");
      if (contentBytes > AGENT_MAILBOX_MAX_MESSAGE_BYTES)
        throw new AgentMailboxHttpError(
          "message_too_large",
          413,
          "Mailbox messages are limited to 64 KiB.",
        );
      consumeMailboxRate(runtime, identity.id, Date.now());
      const pending = await runtime.store.listDeliveries({
        toId: target.id,
        statuses: ["queued", "claimed"],
        limit: runtime.maxInboxSize + 1,
      });
      if (pending.length >= runtime.maxInboxSize)
        throw new AgentMailboxHttpError("inbox_full", 429, "The recipient inbox is full.");
      const delivery = await runtime.store.appendDelivery({
        sessionId,
        message,
        ...(typeof body.id === "string" ? { id: body.id } : {}),
        ...(typeof body.deliveryId === "string" ? { id: body.deliveryId } : {}),
        ...(typeof body.createdAt === "string" ? { createdAt: body.createdAt } : {}),
        ...(typeof body.availableAt === "string" ? { availableAt: body.availableAt } : {}),
        ...(typeof body.expiresAt === "string" ? { expiresAt: body.expiresAt } : {}),
        ...(typeof body.parentDeliveryId === "string"
          ? { parentDeliveryId: body.parentDeliveryId }
          : {}),
        ...(typeof body.threadId === "string" ? { threadId: body.threadId } : {}),
        requiresAck: body.requiresAck !== false,
        ...(objectValue(body.metadata) === undefined
          ? {}
          : { metadata: objectValue(body.metadata) as JsonObject }),
      });
      publishMailbox(runtime, sessionId, "delivery", delivery, String(delivery.sequence));
      jsonResponse(context, 201, { delivery });
      return;
    }

    const claimMatch = /^\/agent-mailboxes\/([^/]+)\/claim$/u.exec(path);
    if (claimMatch !== null && context.method === "POST") {
      const sessionId = decodeURIComponent(claimMatch[1]!);
      const body = await readJson(context.req);
      const delivery = await runtime.store.claimNextDelivery(
        {
          sessionId,
          toId: identity.id,
          ...(typeof body.intent === "string"
            ? { intent: body.intent as AgentMailboxDelivery["message"]["intent"] }
            : {}),
          ...(typeof body.threadId === "string" ? { threadId: body.threadId } : {}),
        },
        identity,
        {
          caller: identity,
          ...(typeof body.leaseMs === "number" ? { leaseMs: body.leaseMs } : {}),
        },
      );
      if (delivery !== undefined)
        publishMailbox(runtime, sessionId, "delivery", delivery, String(delivery.sequence));
      jsonResponse(
        context,
        200,
        delivery === undefined ? { claimed: false, sessionId } : { claimed: true, delivery },
      );
      return;
    }

    const ackMatch = /^\/agent-mailbox-deliveries\/([^/]+)\/ack$/u.exec(path);
    if (ackMatch !== null && context.method === "POST") {
      const deliveryId = decodeURIComponent(ackMatch[1]!);
      const body = await readJson(context.req);
      const acknowledgement = {
        status:
          typeof body.status === "string"
            ? (body.status as AgentMailboxAcknowledgementStatus)
            : "handled",
        by: identity,
        ...(typeof body.at === "string" ? { at: body.at } : {}),
        ...(typeof body.summary === "string" ? { summary: body.summary } : {}),
        ...(Array.isArray(body.evidenceRefs)
          ? {
              evidenceRefs: body.evidenceRefs.filter(
                (value): value is string => typeof value === "string",
              ),
            }
          : {}),
        ...(Array.isArray(body.artifactRefs)
          ? {
              artifactRefs: body.artifactRefs.filter(
                (value): value is string => typeof value === "string",
              ),
            }
          : {}),
        ...(objectValue(body.metadata) === undefined
          ? {}
          : { metadata: objectValue(body.metadata) as JsonObject }),
      };
      const delivery = await runtime.store.acknowledgeDelivery(deliveryId, acknowledgement, {
        caller: identity,
      });
      publishMailbox(runtime, delivery.sessionId, "delivery", delivery, String(delivery.sequence));
      jsonResponse(context, 200, { delivery });
      return;
    }
    throw new AgentMailboxHttpError("not_found", 404, "Agent mailbox route not found.");
  } catch (error) {
    context.req.resume();
    errorResponse(context, mailboxError(error) ?? error);
  }
}

async function handleSwarm(
  context: ServeMountContext,
  hub: SwarmHub,
  operatorToken: string | undefined,
  mailbox: AgentMailboxRuntime,
): Promise<void> {
  if (
    context.pathname === "/agent-mailboxes" ||
    context.pathname.startsWith("/agent-mailboxes/") ||
    context.pathname.startsWith("/agent-mailbox-deliveries/")
  ) {
    await handleAgentMailbox(context, mailbox);
    return;
  }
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
  readonly mailboxStore?: AgentMailboxStore;
  readonly mailboxPostgres?: AgentMailboxPostgresStoreOptions;
  readonly mailboxMaxInboxSize?: number;
  readonly mailboxRateLimit?: { readonly max: number; readonly windowMs?: number };
}

export function createSwarmMount(options: SwarmMountOptions = {}): {
  readonly mount: ServeMount;
  readonly hub: SwarmHub;
  readonly mailboxStore: AgentMailboxStore;
  close(): void;
} {
  const hub = createSwarmHub(options);
  const mailboxStore =
    options.mailboxStore ??
    (options.mailboxPostgres === undefined
      ? new InMemoryAgentMailboxStore()
      : new PostgresAgentMailboxStore(options.mailboxPostgres));
  const ownsMailboxStore = options.mailboxStore === undefined;
  const maxInboxSize =
    Number.isSafeInteger(options.mailboxMaxInboxSize) && options.mailboxMaxInboxSize! > 0
      ? options.mailboxMaxInboxSize!
      : DEFAULT_AGENT_MAILBOX_INBOX_SIZE;
  const configuredRate = options.mailboxRateLimit ?? DEFAULT_AGENT_MAILBOX_RATE_LIMIT;
  const rateLimit = {
    max:
      Number.isSafeInteger(configuredRate.max) && configuredRate.max > 0
        ? configuredRate.max
        : DEFAULT_AGENT_MAILBOX_RATE_LIMIT.max,
    windowMs:
      Number.isFinite(configuredRate.windowMs) && configuredRate.windowMs! > 0
        ? configuredRate.windowMs!
        : DEFAULT_AGENT_MAILBOX_RATE_LIMIT.windowMs,
  };
  const mailbox: AgentMailboxRuntime = {
    store: mailboxStore,
    maxInboxSize,
    rateLimit,
    senderWindows: new Map(),
    subscribers: new Map(),
    ownsStore: ownsMailboxStore,
  };
  const mount: ServeMount = {
    name: "swarm",
    matches: ({ method, pathname }) =>
      pathname.startsWith(`${SWARM_PREFIX}/`) ||
      pathname === "/agent-mailboxes" ||
      pathname.startsWith("/agent-mailboxes/") ||
      pathname.startsWith("/agent-mailbox-deliveries/") ||
      (method === "POST" && pathname === "/runs/claim-next"),
    access: ({ pathname }) =>
      pathname.startsWith("/agent-mailboxes") ||
      pathname.startsWith("/agent-mailbox-deliveries") ||
      pathname === "/runs/claim-next"
        ? "token"
        : "open",
    handle: (context) => handleSwarm(context, hub, options.operatorToken, mailbox),
  };
  return {
    mount,
    hub,
    mailboxStore,
    close: () => {
      hub.close();
      if (mailbox.ownsStore) mailbox.store.close?.();
    },
  };
}

export const swarmMount: ServeMount = createSwarmMount().mount;
