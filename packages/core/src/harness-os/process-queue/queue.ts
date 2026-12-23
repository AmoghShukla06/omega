/**
 * The durable work queue (3C.2 idempotency, 3C.4 fair scheduling, 3C.5 budget backoff).
 *
 * DESIGN LAWS this file enforces (each is tested in `harness-os-process-queue.test.ts`):
 *  - SUBMISSION DEDUPLICATION: at most ONE live (queued/leased/done)
 *    item per (tenantId, `idempotencyKey`) pair - the dedup scope is PER-TENANT, never global,
 *    so tenant A's key can never shadow (or leak A's payload to) tenant B's submission. A
 *    duplicate enqueue is a READ - it returns the existing item
 *    (`deduped: true`) and appends no event. `done` items stay in the table so late submissions
 *    still dedup. A `dead`/`failed` item RELEASES its key: no successful completion was recorded,
 *    but external effects may already have happened. Re-enqueue starts a NEW attempt lineage
 *    (fresh id, attempts reset), retaining the old audit item; handlers need external idempotency.
 *  - NO LOST UPDATE: settling (`complete`/`fail`) requires the CURRENT lease id. Unknown ids,
 *    superseded ids, and over-deadline leases each throw a distinct typed error and mutate
 *    nothing; only the expiry sweep may requeue an expired lease.
 *  - LOG BEFORE MEMORY (Article XI): every mutation appends one event to the configured backend and only then
 *    updates the in-memory table - memory can never run AHEAD of the log, so a hard kill
 *    between any two events reboots (via replay) into exactly the last durable state and can
 *    never fabricate a completion. Live mutation and rehydration share ONE reducer
 *    (`applyEvent`), so "replay reproduces exact state" holds by construction, not by luck.
 *  - NEVER SILENTLY DROPPED: a lease pick the `pressureOf` port throttles is pushed back with
 *    `notBefore = now + retryInMs` under a durable `rescheduled` event, and the scheduler moves
 *    on to the next candidate. The port stays abstract - the process kernel's budget pressure
 *    plugs in at wiring time; this module never imports kernel state.
 *
 * The scheduling DECISION lives in `scheduler.ts` (pure); this file owns state + durability.
 */

import { randomUUID } from "node:crypto";
import { closeSync, openSync, readSync, statSync } from "node:fs";

import type { JsonObject } from "../../types.js";
import { withJsonlLogLock } from "../runtime/jsonl-log-lock.js";
import { appendJsonlSync, readJsonlSync, writeBytesAtomicSync } from "../runtime/persistence.js";
import { WorkQueueError, WorkQueueLeaseExpiredError, WorkQueueStaleLeaseError, WorkQueueUnknownLeaseError } from "./errors.js";
import { OMEGA_WORK_QUEUE_EVENT_PROTOCOL, isWorkQueueEvent, type WorkQueueCheckpointEvent, type WorkQueueEvent, type WorkQueueEventType, type WorkQueueLogEvent } from "./events.js";
import { createTenantLeaseWindow } from "./lease-window.js";
import { DEFAULT_AGE_UP_MS, pickNextWorkItem, tenantKeyOf, type TenantFairnessRecord } from "./scheduler.js";
import type {
  CompleteWorkOptions,
  EnqueueWorkInput,
  EnqueueWorkResult,
  DeferWorkOptions,
  FailWorkOptions,
  LeasedWork,
  ListWorkFilter,
  ShardWorkQueue,
  WorkQueueCheckpointOptions,
  WorkQueueItem,
  WorkQueueLeaseOptions,
  WorkQueueItemPriority,
  WorkQueueOptions,
  WorkQueueTimeOptions
} from "./types.js";

/** Default visibility timeout: a worker has 30s to settle or renew before the sweep may reclaim. */
export const DEFAULT_LEASE_VISIBILITY_MS = 30_000;
/** Default retry budget: the item dead-letters when `attempts` exceeds this (strict `>`). */
export const DEFAULT_MAX_ATTEMPTS = 3;
/** Default backoff when the pressure port throttles without saying for how long. */
export const DEFAULT_THROTTLE_RETRY_MS = 1_000;
/** Default fairness window: a tenant's share counts only the leases of the last hour. */
const DEFAULT_FAIRNESS_WINDOW_MS = 3_600_000;

const PRIORITIES: readonly WorkQueueItemPriority[] = ["critical", "high", "normal", "low"];
/** States that hold the submission key. `dead`/`failed` release it; external effects are uncertain. */
/** How many times one mutation re-runs after losing an append race before the conflict is reported. */
const MAX_APPEND_RETRIES = 50;

const LIVE_STATES: ReadonlySet<string> = new Set(["queued", "leased", "done"]);
/** Refusals decided from the queue's state; on a shared log they may come from a stale copy of it. */
const STATE_REFUSALS: ReadonlySet<string> = new Set(["unknown_lease", "stale_lease", "lease_expired", "not_live"]);

/**
 * Create a work queue. With `filePath` or `eventStore` it is DURABLE: prior events are replayed on
 * construction (JSONL torn last line tolerated; parseable-but-foreign/corrupt records refuse to boot,
 * fail-closed) and every mutation appends synchronously. Without persistence it is a pure in-memory
 * fixture (Article XI: not for production state).
 */
export function createWorkQueue(options: WorkQueueOptions = {}): ShardWorkQueue {
  const filePath = options.filePath;
  const eventStore = options.eventStore;
  if (filePath !== undefined && eventStore !== undefined) {
    throw new WorkQueueError("invalid_argument", "WorkQueue cannot use both filePath and eventStore persistence.");
  }
  const clock = options.now ?? Date.now;
  const leaseVisibilityMs = positiveMs(options.leaseVisibilityMs ?? DEFAULT_LEASE_VISIBILITY_MS, "leaseVisibilityMs", false);
  const ageUpMs = positiveMs(options.ageUpMs ?? DEFAULT_AGE_UP_MS, "ageUpMs", true);
  const streamId = nonEmptyText(options.streamId ?? "default", "streamId");
  const takeoverEpoch = options.shardEpoch !== undefined;
  const shardEpoch = nonEmptyText(options.shardEpoch ?? randomUUID(), "shardEpoch");
  const leaseHistorySize = positiveInteger(options.leaseHistorySize ?? 10_000, "leaseHistorySize");
  const groupCommitSize = positiveInteger(options.groupCommitSize ?? 100, "groupCommitSize");
  const defaultSettledRetentionMs = nonNegativeMs(options.settledEventRetentionMs ?? 0, "settledEventRetentionMs");
  const defaultThrottleRetryMs = positiveMs(options.defaultThrottleRetryMs ?? DEFAULT_THROTTLE_RETRY_MS, "defaultThrottleRetryMs", false);
  const tenantWeights = options.tenantWeights;
  const configuredWindowMs = positiveMs(options.fairnessWindowMs ?? DEFAULT_FAIRNESS_WINDOW_MS, "fairnessWindowMs", true);
  // `Infinity` keeps the lifetime ledger: every lease since the log began counts.
  const fairnessWindowMs = configuredWindowMs === Number.POSITIVE_INFINITY ? undefined : configuredWindowMs;
  if (options.durable !== undefined && typeof options.durable !== "boolean") {
    throw new WorkQueueError("invalid_argument", `durable must be a boolean, got ${String(options.durable)}.`);
  }
  const durableAppends = options.durable !== false;
  const pressureOf = options.pressureOf;
  const mintItemId = options.mintItemId ?? (() => `work-${randomUUID()}`);
  const mintLeaseId = options.mintLeaseId ?? (() => `lease-${randomUUID()}`);

  /** Item table, keyed by id; insertion order = first `enqueued` order (stable under replay). */
  const items = new Map<string, WorkQueueItem>();
  /** O(1) state-indexed item ids so lease/sweep/list never scan thousands of completed items. */
  const itemsByState: Record<WorkQueueItem["state"], Set<string>> = {
    queued: new Set(),
    leased: new Set(),
    done: new Set(),
    failed: new Set(),
    dead: new Set()
  };
  /** Item ids per state and tenant, so one tenant's list, lease and sweep never read another tenant's items. */
  const idsByTenant = new Map<string, Set<string>>();
  /**
   * Per tenant, no lease expires before this instant: a sweep before it has nothing to do. Only a sweep raises it, so
   * a heartbeat that extends a lease leaves it early (one wasted scan), never late.
   */
  const earliestExpiry = new Map<string | undefined, number>();
  /** Tenant-scoped dedup scope -> the single live item holding it (see `dedupScopeKey`). */
  const liveByKey = new Map<string, string>();
  /** A bounded recent lease window; lease epochs keep old tokens distinguishable without an unbounded Set. */
  const issuedLeases = new Set<string>();
  const issuedLeaseOrder: string[] = [];
  const leasePrefix = `omega-lease:${shardEpoch}:`;

  function rememberIssuedLease(leaseId: string): void {
    if (issuedLeases.has(leaseId)) return;
    issuedLeases.add(leaseId);
    issuedLeaseOrder.push(leaseId);
    while (issuedLeaseOrder.length > leaseHistorySize) {
      const expired = issuedLeaseOrder.shift();
      if (expired !== undefined) issuedLeases.delete(expired);
    }
  }

  function wasIssuedLease(leaseId: string): boolean {
    // The bounded history is intentional: once a token falls out of the window it is
    // indistinguishable from an unknown token after compaction or a long-running swarm.
    return issuedLeases.has(leaseId);
  }
  /** Currently-held lease -> item id. */
  const currentLease = new Map<string, string>();
  /** Tenant fairness ledger consumed by the pure scheduler; rebuilt identically by replay. */
  const fairness = new Map<string, TenantFairnessRecord>();
  /** Lease instants per tenant inside the window, kept only when `fairnessWindowMs` is set (rebuilt by replay). */
  const leaseWindow = fairnessWindowMs !== undefined ? createTenantLeaseWindow(fairnessWindowMs) : undefined;
  const events: WorkQueueEvent[] = [];
  const itemOrder = new Map<string, number>();
  let nextItemOrder = 0;
  let queuedOrderDirty = false;
  let nextSeq = 0;
  /** Events this queue has stored itself; tells sharedLog whether a mutation wrote anything. */
  let appendCount = 0;
  /** Set when a conditional append came back with the newer events already applied. */
  let caughtUp = false;
  /**
   * A store that can append-if-current answers a stale writer with the newer events in the same round
   * trip, so a mutation runs on what this queue already holds and reads the log only when it is behind.
   */
  const appendIfCurrent = eventStore?.appendIfCurrent !== undefined ? eventStore.appendIfCurrent.bind(eventStore) : undefined;
  let lastFileOffset = 0;
  let lastFileIno: bigint | undefined;

  /** Clear state superseded by a compact checkpoint. */
  function resetState(): void {
    items.clear();
    for (const ids of Object.values(itemsByState)) ids.clear();
    idsByTenant.clear();
    earliestExpiry.clear();
    liveByKey.clear();
    currentLease.clear();
    fairness.clear();
    leaseWindow?.clear?.();
    issuedLeases.clear();
    issuedLeaseOrder.length = 0;
    itemOrder.clear();
    nextItemOrder = 0;
    queuedOrderDirty = false;
  }

  function applyItem(item: WorkQueueItem): void {
    const previous = items.get(item.id);
    if (previous === undefined) {
      itemOrder.set(item.id, nextItemOrder++);
    } else if (previous.state !== item.state) {
      itemsByState[previous.state].delete(item.id);
      const scope = tenantStateKey(previous.state, ownField(previous, "tenantId"));
      const ids = idsByTenant.get(scope);
      if (ids?.delete(item.id) === true && ids.size === 0) idsByTenant.delete(scope);
      if (item.state === "queued") queuedOrderDirty = true;
    }
    if (previous?.leaseId !== undefined && previous.leaseId !== item.leaseId) currentLease.delete(previous.leaseId);
    items.set(item.id, item);
    itemsByState[item.state].add(item.id);
    const tenant = ownField(item, "tenantId");
    const scope = tenantStateKey(item.state, tenant);
    const ids = idsByTenant.get(scope);
    if (ids === undefined) idsByTenant.set(scope, new Set([item.id]));
    else ids.add(item.id);
    if (item.state === "leased" && item.leaseExpiresAt !== undefined) {
      earliestExpiry.set(tenant, Math.min(earliestExpiry.get(tenant) ?? Number.POSITIVE_INFINITY, item.leaseExpiresAt));
    }
    if (item.leaseId !== undefined) currentLease.set(item.leaseId, item.id);
    const key = dedupScopeKey(item.idempotencyKey, tenant);
    if (LIVE_STATES.has(item.state)) liveByKey.set(key, item.id);
    else if (liveByKey.get(key) === item.id) liveByKey.delete(key);
  }

  /** The ONE reducer: both live mutation (after append) and boot replay go through here. */
  function applyEvent(event: WorkQueueLogEvent): void {
    if (event.type === "checkpoint") {
      // Another writer's checkpoint cannot know the heartbeats this queue holds in memory: keep the later deadline.
      const deadlines = new Map([...currentLease].map(([leaseId, id]) => [leaseId, items.get(id)?.leaseExpiresAt ?? 0]));
      resetState();
      for (const item of event.items) {
        const deadline = item.leaseId === undefined ? undefined : deadlines.get(item.leaseId);
        applyItem(deadline === undefined || deadline <= (item.leaseExpiresAt ?? 0) ? item : { ...item, leaseExpiresAt: deadline });
      }
      for (const leaseId of event.recentLeaseIds ?? []) rememberIssuedLease(leaseId);
      fairness.clear();
      for (const entry of event.fairness ?? []) {
        fairness.set(entry.tenant, { count: entry.count, lastServedAt: entry.lastServedAt });
      }
      if (leaseWindow !== undefined) {
        for (const item of event.items) {
          if (item.state === "leased" && item.leaseId !== undefined) leaseWindow.add(tenantKeyOf(item), event.at);
        }
      }
      return;
    }
    applyItem(event.item);
    if (event.type === "leased" && event.leaseId !== undefined) {
      rememberIssuedLease(event.leaseId);
      const tenant = tenantKeyOf(event.item);
      const record = fairness.get(tenant);
      fairness.set(tenant, { count: (record?.count ?? 0) + 1, lastServedAt: event.at });
      leaseWindow?.add(tenant, event.at);
    }
  }

  // --- rehydrate (replay): boot state IS replayed state -----------------------------------
  /** Keep one applied event; a checkpoint, this queue's or another writer's, stands for every event before it. */
  function remember(event: WorkQueueLogEvent): void {
    if (event.type === "checkpoint") events.length = 0;
    else events.push(event);
    nextSeq = Math.max(nextSeq, event.seq + 1);
  }
  /** Apply events from the shared event store that this queue has not seen (all, at boot). */
  function ingest(loaded: readonly unknown[]): void {
    for (const [index, record] of loaded.entries()) {
      if (!isWorkQueueEvent(record)) {
        throw new WorkQueueError("corrupt_event_log", `Work-queue event store has a non-event record at index ${index}; refusing to boot on corrupt or foreign data.`, { index });
      }
      if (record.streamId !== undefined && record.streamId !== streamId) continue;
      if (record.seq < nextSeq) continue;
      applyEvent(record);
      remember(record);
    }
  }
  /** Read only newly-appended newline-delimited JSONL records past `lastFileOffset` (O(delta) vs O(file)). */
  function refreshFileIncremental(pathStr: string): void {
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(pathStr, { bigint: true });
    } catch {
      return;
    }
    const size = Number(st.size);
    if (lastFileIno !== undefined && st.ino === lastFileIno && size === lastFileOffset) {
      return;
    }
    if (lastFileIno !== undefined && st.ino === lastFileIno && size > lastFileOffset) {
      const deltaBytes = size - lastFileOffset;
      const buf = Buffer.allocUnsafe(deltaBytes);
      const fd = openSync(pathStr, "r");
      try {
        let totalRead = 0;
        while (totalRead < deltaBytes) {
          const n = readSync(fd, buf, totalRead, deltaBytes - totalRead, lastFileOffset + totalRead);
          if (n <= 0) break;
          totalRead += n;
        }
        const chunk = buf.subarray(0, totalRead);
        const lastNewline = chunk.lastIndexOf(0x0a);
        if (lastNewline < 0) {
          return; // partial line still being written
        }
        const completeText = chunk.subarray(0, lastNewline + 1).toString("utf8");
        const lines = completeText.split("\n");
        const parsedRecords: unknown[] = [];
        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          if (trimmed.length === 0) continue;
          try {
            parsedRecords.push(JSON.parse(trimmed));
          } catch {
            // Fall back to canonical readJsonlSync on unexpected tail corruption.
            const full = readJsonlSync<unknown>(pathStr);
            ingest(full.records);
            lastFileOffset = size;
            lastFileIno = st.ino;
            return;
          }
        }
        ingest(parsedRecords);
        lastFileOffset += lastNewline + 1;
        return;
      } finally {
        closeSync(fd);
      }
    }
    const full = readJsonlSync<unknown>(pathStr);
    ingest(full.records);
    lastFileOffset = full.skipped > 0 ? Math.max(0, size - 1) : size;
    lastFileIno = st.ino;
  }
  /** Catch up with other writers: only the events after the last one this queue applied. */
  function refresh(): void {
    if (eventStore !== undefined) ingest(eventStore.loadAfter?.(nextSeq - 1) ?? eventStore.load());
    else if (filePath !== undefined) refreshFileIncremental(filePath);
  }
  if (eventStore !== undefined) {
    ingest(eventStore.load());
  } else if (filePath !== undefined) {
    // The size is taken before the read, so an event another process appends in between is read again, never missed.
    const before = statSync(filePath, { bigint: true, throwIfNoEntry: false });
    const loaded = readJsonlSync<unknown>(filePath);
    for (const [index, record] of loaded.records.entries()) {
      if (!isWorkQueueEvent(record)) {
        throw new WorkQueueError("corrupt_event_log", `Work-queue event log ${filePath} has a non-event record at line index ${index}; refusing to boot on a corrupt or foreign file.`, { filePath, index });
      }
      if (record.streamId !== undefined && record.streamId !== streamId) continue;
      applyEvent(record);
      remember(record);
    }
    lastFileIno = before?.ino;
    lastFileOffset = Math.max(0, Number(before?.size ?? 0n) - (loaded.skipped > 0 ? 1 : 0));
  }

  /** A takeover gets a fresh in-memory grace window for leases that were already past their old deadline. */
  function giveTakeoverGrace(): void {
    const takeoverAt = clock();
    if (typeof takeoverAt !== "number" || !Number.isFinite(takeoverAt)) return;
    for (const id of [...itemsByState.leased]) {
      const item = items.get(id);
      if (item === undefined || item.leaseExpiresAt === undefined || takeoverAt <= item.leaseExpiresAt) continue;
      applyItem({ ...item, leaseExpiresAt: takeoverAt + leaseVisibilityMs });
    }
  }
  // An explicit epoch is the handoff signal. Ordinary reopens omit it and must replay
  // byte-for-byte; a new owner supplies its epoch (or asks outright) and gets a bounded grace window.
  if (options.takeoverGrace ?? takeoverEpoch) giveTakeoverGrace();

  /**
   * The fairness ledger the scheduler sees at `at`: the lifetime ledger, or, with `fairnessWindowMs`,
   * each tenant's lease count within `(at - fairnessWindowMs, at]`. `lastServedAt` is kept as is.
   */
  function fairnessAt(at: number): ReadonlyMap<string, TenantFairnessRecord> {
    if (leaseWindow === undefined) return fairness;
    const windowed = new Map<string, TenantFairnessRecord>();
    for (const [tenant, record] of fairness) {
      windowed.set(tenant, { ...record, count: leaseWindow.count(tenant, at) });
    }
    return windowed;
  }

  /** Append (durably first), then apply to memory, in that order - see LOG BEFORE MEMORY. */
  function recordBatch(batch: readonly WorkQueueLogEvent[]): void {
    if (batch.length === 0) return;
    for (let offset = 0; offset < batch.length; offset += groupCommitSize) {
      const chunk = batch.slice(offset, offset + groupCommitSize);
      if (appendIfCurrent !== undefined && chunk.length === 1) {
        const event = chunk[0]!;
        const result = appendIfCurrent(event, nextSeq - 1);
        if (!result.appended) {
          ingest(result.newer);
          caughtUp = true;
          throw new WorkQueueError("append_conflict", `Work-queue event ${event.seq} was not stored: the log holds newer events.`, { seq: event.seq });
        }
      } else if (eventStore !== undefined) {
        if (chunk.length > 1 && eventStore.appendBatch !== undefined) eventStore.appendBatch(chunk);
        else if (eventStore.appendBatch !== undefined) eventStore.appendBatch(chunk);
        else for (const event of chunk) eventStore.append(event);
      } else if (filePath !== undefined) {
        for (const event of chunk) {
          appendJsonlSync(filePath, event, { durable: durableAppends, separateUnterminatedTail: true });
        }
        try {
          const st = statSync(filePath, { bigint: true });
          lastFileIno = st.ino;
          lastFileOffset = Number(st.size);
        } catch {
          // Fallback to full check on next refresh.
        }
      }
      for (const event of chunk) {
        applyEvent(event);
        remember(event);
        appendCount += 1;
      }
    }
  }

  function record(
    type: WorkQueueEventType,
    item: WorkQueueItem,
    at: number,
    extra: { workerId?: string; leaseId?: string; error?: string; reason?: string } = {}
  ): void {
    const event: WorkQueueEvent = {
      protocol: OMEGA_WORK_QUEUE_EVENT_PROTOCOL,
      seq: nextSeq,
      type,
      at,
      streamId,
      itemId: item.id,
      item,
      ...(extra.workerId !== undefined ? { workerId: extra.workerId } : {}),
      ...(extra.leaseId !== undefined ? { leaseId: extra.leaseId } : {}),
      ...(extra.error !== undefined ? { error: extra.error } : {}),
      ...(extra.reason !== undefined ? { reason: extra.reason } : {})
    };
    recordBatch([event]);
  }

  /**
   * Run one mutation on a log other writers share. When its append collides with another writer's
   * event, replay what that writer stored and run the mutation again against the fresh state, so a
   * race ends in a dedupe or a typed stale-lease error instead of a raw database error. Bounded.
   */
  function sharedLog<T>(mutation: () => T): T {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return mutation();
      } catch (error) {
        if (eventStore === undefined || !(error instanceof WorkQueueError) || error.code !== "append_conflict" || attempt >= MAX_APPEND_RETRIES) throw error;
        refresh();
      }
    }
  }

  /** Read the log; true when other writers had stored events this queue had not applied. */
  function refreshFoundNewer(): boolean {
    const before = nextSeq;
    refresh();
    return nextSeq !== before;
  }

  /**
   * sharedLog for a store with `appendIfCurrent`: ONE round trip per operation in the common case.
   * The mutation runs on the state this queue holds. Its first append checks that state against the log
   * and, when it is behind, applies the newer events and re-runs. An outcome that appended nothing (a
   * dedupe, an empty lease, a lease refusal) is only as fresh as the last read, so it is confirmed with
   * one read and re-run when the log had moved.
   */
  function sharedLogOneTrip<T>(mutation: () => T): T {
    for (let attempt = 1; ; attempt += 1) {
      const appendsBefore = appendCount;
      caughtUp = false;
      let out: T;
      try {
        out = mutation();
      } catch (error) {
        if (!(error instanceof WorkQueueError) || attempt >= MAX_APPEND_RETRIES) throw error;
        if (error.code === "append_conflict") {
          if (!caughtUp) refresh();
          continue;
        }
        if (appendCount === appendsBefore && STATE_REFUSALS.has(error.code) && refreshFoundNewer()) continue;
        throw error;
      }
      if (appendCount === appendsBefore && attempt < MAX_APPEND_RETRIES && refreshFoundNewer()) continue;
      return out;
    }
  }

  /** Resolve the operation instant: explicit `now` (validated) or the injected clock. */
  function atOf(timeOptions?: WorkQueueTimeOptions): number {
    const at = timeOptions?.now ?? clock();
    if (typeof at !== "number" || !Number.isFinite(at)) {
      throw new WorkQueueError("invalid_argument", `"now" must be a finite epoch-ms number, got ${String(at)}.`);
    }
    return at;
  }

  /** Drop the per-lease + scheduling fields when an item changes hands or settles. */
  function stripLease(item: WorkQueueItem): Omit<WorkQueueItem, "leaseId" | "leaseExpiresAt" | "notBefore" | "leaseFence"> {
    const { leaseId: _leaseId, leaseExpiresAt: _leaseExpiresAt, notBefore: _notBefore, leaseFence: _leaseFence, ...rest } = item;
    return rest;
  }

  /**
   * Find the item a lease currently holds, or throw the precise typed error. Fail-closed on
   * expiry: past the deadline the sweep may re-lease the item at any instant, so the holder
   * may neither complete nor fail it.
   */
  function resolveCurrentLease(leaseId: string, operation: string, at: number): WorkQueueItem {
    if (typeof leaseId !== "string" || leaseId.length === 0) {
      throw new WorkQueueError("invalid_argument", `Cannot ${operation}: leaseId must be a non-empty string.`);
    }
    const itemId = currentLease.get(leaseId);
    const item = itemId === undefined ? undefined : items.get(itemId);
    if (item === undefined || item.leaseId !== leaseId || item.state !== "leased") {
      if (wasIssuedLease(leaseId)) {
        throw new WorkQueueStaleLeaseError(leaseId, operation);
      }
      throw new WorkQueueUnknownLeaseError(leaseId, operation);
    }
    if (item.leaseExpiresAt !== undefined && at > item.leaseExpiresAt) {
      throw new WorkQueueLeaseExpiredError(leaseId, operation, item.leaseExpiresAt, at);
    }
    return item;
  }

  /** The queued or leased item an operator acts on by its id; no lease token is needed, so an expired one is no obstacle. */
  function resolveLiveItem(itemId: string, operation: string, reason: string): WorkQueueItem {
    if (typeof reason !== "string" || reason.trim().length === 0) {
      throw new WorkQueueError("invalid_argument", `${operation}() requires a non-empty reason.`);
    }
    const item = items.get(itemId);
    if (item === undefined || (item.state !== "queued" && item.state !== "leased")) {
      throw new WorkQueueError("not_live", `Cannot ${operation} work item ${String(itemId)}: it is not queued or leased.`, { itemId: String(itemId) });
    }
    return item;
  }

  /** Return every over-deadline lease (of one tenant, when given) to `queued` (attempts+1) or dead-letter it. */
  function sweepExpiredLeases(at: number, tenantId?: string): WorkQueueItem[] {
    const due = new Set<string | undefined>();
    for (const [tenant, bound] of earliestExpiry) {
      if (at > bound && (tenantId === undefined || tenant === tenantId)) due.add(tenant);
    }
    if (due.size === 0) return [];
    for (const tenant of due) earliestExpiry.delete(tenant);
    const affected: WorkQueueItem[] = [];
    const pending: WorkQueueEvent[] = [];
    for (const id of tenantId === undefined ? itemsByState.leased : idsByTenant.get(tenantStateKey("leased", tenantId)) ?? []) {
      const item = items.get(id);
      if (item === undefined || item.state !== "leased" || item.leaseExpiresAt === undefined) continue;
      const tenant = ownField(item, "tenantId");
      // Expired leases count too: when the append below collides with another writer, the next sweep still finds them.
      if (due.has(tenant)) earliestExpiry.set(tenant, Math.min(earliestExpiry.get(tenant) ?? Number.POSITIVE_INFINITY, item.leaseExpiresAt));
      if (at <= item.leaseExpiresAt) continue;
      const attempts = item.attempts + 1;
      const error = `lease expired at ${item.leaseExpiresAt} (visibility timeout)`;
      const dead = attempts > item.maxAttempts;
      const next: WorkQueueItem = { ...stripLease(item), state: dead ? "dead" : "queued", attempts, lastError: error };
      pending.push({
        protocol: OMEGA_WORK_QUEUE_EVENT_PROTOCOL,
        seq: nextSeq + pending.length,
        type: dead ? "dead_lettered" : "expired",
        at,
        streamId,
        itemId: next.id,
        item,
        leaseId: item.leaseId,
        error,
        reason: dead ? "retries_exhausted" : "lease_expired"
      } as WorkQueueEvent);
      affected.push(next);
    }
    recordBatch(pending.map((event, index) => ({ ...event, item: affected[index]! })));
    return affected;
  }

  function compactQueue(options?: WorkQueueCheckpointOptions): WorkQueueCheckpointEvent {
    const at = atOf(options);
    const retention = nonNegativeMs(options?.settledEventRetentionMs ?? defaultSettledRetentionMs, "settledEventRetentionMs");
    const cutoff = at - retention;
    const lastAtByItem = new Map<string, number>();
    for (const event of events) lastAtByItem.set(event.itemId, event.at);
    const retainedItems = [...items.values()].filter((item) =>
      item.state === "queued" || item.state === "leased" || (lastAtByItem.get(item.id) ?? item.enqueueAt) >= cutoff || options?.keep?.(item) === true
    );
    const checkpoint: WorkQueueCheckpointEvent = {
      protocol: OMEGA_WORK_QUEUE_EVENT_PROTOCOL,
      seq: nextSeq,
      type: "checkpoint",
      at,
      streamId,
      items: retainedItems,
      recentLeaseIds: [...issuedLeaseOrder],
      fairness: [...fairness.entries()].map(([tenant, value]) => ({ tenant, ...value }))
    };
    if (eventStore?.replace !== undefined) {
      eventStore.replace([checkpoint]);
      resetState();
      applyEvent(checkpoint);
      remember(checkpoint);
      appendCount += 1;
      return checkpoint;
    }
    if (filePath !== undefined) {
      writeBytesAtomicSync(filePath, Buffer.from(`${JSON.stringify(checkpoint)}\n`, "utf8"), { durable: durableAppends });
      resetState();
      applyEvent(checkpoint);
      remember(checkpoint);
      appendCount += 1;
      try {
        const st = statSync(filePath, { bigint: true });
        lastFileIno = st.ino;
        lastFileOffset = Number(st.size);
      } catch {
        lastFileOffset = 0;
      }
      return checkpoint;
    }
    recordBatch([checkpoint]);
    return checkpoint;
  }

  const queue: ShardWorkQueue = {
    enqueue(input: EnqueueWorkInput, timeOptions?: WorkQueueTimeOptions): EnqueueWorkResult {
      validateEnqueueInput(input);
      const at = atOf(timeOptions);
      const liveId = liveByKey.get(dedupScopeKey(input.idempotencyKey, ownField(input, "tenantId"))); // an inherited tenant never dedupes into its items
      if (liveId !== undefined) {
        const existing = items.get(liveId);
        if (existing !== undefined) {
          return { item: existing, deduped: true }; // a read: no event, no second effect
        }
      }
      const id = mintItemId();
      if (items.has(id)) {
        throw new WorkQueueError("invalid_argument", `mintItemId produced a duplicate item id: ${id}.`, { id });
      }
      const item: WorkQueueItem = {
        id,
        idempotencyKey: input.idempotencyKey,
        kind: input.kind,
        payload: input.payload,
        priority: input.priority ?? "normal",
        state: "queued",
        attempts: 0,
        maxAttempts: input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
        enqueueAt: at,
        ...(ownField(input, "processId") !== undefined ? { processId: ownField(input, "processId")! } : {}),
        ...(ownField(input, "tenantId") !== undefined ? { tenantId: ownField(input, "tenantId")! } : {}),
        ...(input.notBefore !== undefined ? { notBefore: input.notBefore } : {})
      };
      record("enqueued", item, at);
      return { item, deduped: false };
    },

    lease(workerId: string, leaseOptions?: WorkQueueLeaseOptions): LeasedWork | undefined {
      if (typeof workerId !== "string" || workerId.trim().length === 0) {
        throw new WorkQueueError("invalid_argument", "workerId must be a non-empty string.");
      }
      validateLeaseScope(leaseOptions);
      const at = atOf(leaseOptions);
      sweepExpiredLeases(at, scopeTenant(leaseOptions));
      // A throttled pick is only rescheduled, which leaves the fairness ledger as it is: read it once.
      const ledger = fairnessAt(at);
      // Each throttled pick gets a future notBefore, shrinking the eligible set: terminates.
      for (;;) {
        let candidates: WorkQueueItem[];
        if (leaseOptions?.idempotencyKey !== undefined && scopeTenant(leaseOptions) !== undefined) {
          const singleId = liveByKey.get(dedupScopeKey(leaseOptions.idempotencyKey, scopeTenant(leaseOptions)));
          const single = singleId === undefined ? undefined : items.get(singleId);
          candidates = single !== undefined && single.state === "queued" && inLeaseScope(single, leaseOptions) ? [single] : [];
        } else {
          candidates = [];
          const tenant = scopeTenant(leaseOptions);
          for (const id of tenant === undefined ? itemsByState.queued : idsByTenant.get(tenantStateKey("queued", tenant)) ?? []) {
            const item = items.get(id);
            if (item !== undefined && inLeaseScope(item, leaseOptions)) {
              candidates.push(item);
            }
          }
          if (queuedOrderDirty && candidates.length > 1) {
            candidates.sort((a, b) => (itemOrder.get(a.id) ?? 0) - (itemOrder.get(b.id) ?? 0));
          }
        }
        const pick = pickNextWorkItem(candidates, ledger, {
          now: at,
          ageUpMs,
          ...(tenantWeights !== undefined ? { tenantWeights } : {})
        });
        if (pick === undefined) {
          return undefined;
        }
        const signal = pressureOf?.(pick);
        if (signal !== undefined && signal.throttled) {
          const retryInMs =
            signal.retryInMs !== undefined && Number.isFinite(signal.retryInMs) && signal.retryInMs > 0
              ? signal.retryInMs
              : defaultThrottleRetryMs;
          record("rescheduled", { ...pick, notBefore: at + retryInMs }, at, { reason: "budget_pressure" });
          continue;
        }
        const mintedLeaseId = mintLeaseId();
        const leaseId = `${leasePrefix}${mintedLeaseId}`;
        if (issuedLeases.has(leaseId)) {
          throw new WorkQueueError("invalid_argument", `mintLeaseId produced a duplicate lease id: ${mintedLeaseId}.`, { leaseId });
        }
        // The caller's fence rides the `leased` event itself: no second event, and a replay of the log reads it.
        // An append conflict re-runs this whole lease, hook included, so the hook must be free of side effects.
        const fence = leaseOptions?.fenceFor?.(pick);
        if (fence !== undefined && (typeof fence !== "object" || fence === null || Array.isArray(fence))) {
          throw new WorkQueueError("invalid_argument", "lease fenceFor must return a JSON object or undefined.");
        }
        const leased: WorkQueueItem = {
          ...stripLease(pick),
          state: "leased",
          leaseId,
          leaseExpiresAt: at + leaseVisibilityMs,
          ...(fence !== undefined ? { leaseFence: fence } : {})
        };
        record("leased", leased, at, { workerId, leaseId });
        return { item: leased, leaseId };
      }
    },

    renewLease(leaseId: string, timeOptions?: WorkQueueTimeOptions): WorkQueueItem {
      const at = atOf(timeOptions);
      const item = resolveCurrentLease(leaseId, "renew", at);
      const renewed: WorkQueueItem = { ...item, leaseExpiresAt: Math.max(item.leaseExpiresAt!, at + leaseVisibilityMs) };
      record("lease_renewed", renewed, at, { leaseId });
      return renewed;
    },

    heartbeat(leaseId: string, timeOptions?: WorkQueueTimeOptions): WorkQueueItem {
      const at = atOf(timeOptions);
      const item = resolveCurrentLease(leaseId, "heartbeat", at);
      const renewed: WorkQueueItem = { ...item, leaseExpiresAt: Math.max(item.leaseExpiresAt!, at + leaseVisibilityMs) };
      applyItem(renewed);
      return renewed;
    },

    complete(leaseId: string, timeOptions?: CompleteWorkOptions): WorkQueueItem {
      const result = timeOptions?.result;
      if (result !== undefined && (typeof result !== "object" || result === null || Array.isArray(result))) {
        throw new WorkQueueError("invalid_argument", "complete() result must be a JSON object.");
      }
      const at = atOf(timeOptions);
      const item = resolveCurrentLease(leaseId, "complete", at);
      const done: WorkQueueItem = { ...stripLease(item), state: "done", ...(result !== undefined ? { result } : {}) };
      record("completed", done, at, { leaseId });
      return done;
    },

    fail(leaseId: string, error: string, failOptions?: FailWorkOptions): WorkQueueItem {
      if (typeof error !== "string" || error.trim().length === 0) {
        throw new WorkQueueError("invalid_argument", "fail() requires a non-empty error message.");
      }
      const at = atOf(failOptions);
      const item = resolveCurrentLease(leaseId, "fail", at);
      const attempts = item.attempts + 1;
      const retryable = failOptions?.retryable ?? true;
      const base = stripLease(item);
      if (!retryable) {
        // The worker's verdict is authoritative: permanent, key released, no retry.
        const next: WorkQueueItem = { ...base, state: "failed", attempts, lastError: error };
        record("failed", next, at, { leaseId, error });
        return next;
      }
      if (attempts > item.maxAttempts) {
        const next: WorkQueueItem = { ...base, state: "dead", attempts, lastError: error };
        record("dead_lettered", next, at, { leaseId, error, reason: "retries_exhausted" });
        return next;
      }
      const retryInMs = failOptions?.retryInMs;
      if (retryInMs !== undefined && (!Number.isFinite(retryInMs) || retryInMs < 0)) {
        throw new WorkQueueError("invalid_argument", `retryInMs must be a finite number >= 0, got ${String(retryInMs)}.`);
      }
      const next: WorkQueueItem = {
        ...base,
        state: "queued",
        attempts,
        lastError: error,
        ...(retryInMs !== undefined ? { notBefore: at + retryInMs } : {})
      };
      record("failed", next, at, { leaseId, error });
      return next;
    },

    defer(leaseId: string, reason: string, deferOptions?: DeferWorkOptions): WorkQueueItem {
      if (typeof reason !== "string" || reason.trim().length === 0) {
        throw new WorkQueueError("invalid_argument", "defer() requires a non-empty reason.");
      }
      const at = atOf(deferOptions);
      const item = resolveCurrentLease(leaseId, "defer", at);
      const retryInMs = deferOptions?.retryInMs;
      if (retryInMs !== undefined && (!Number.isFinite(retryInMs) || retryInMs < 0)) {
        throw new WorkQueueError("invalid_argument", `retryInMs must be a finite number >= 0, got ${String(retryInMs)}.`);
      }
      const next: WorkQueueItem = {
        ...stripLease(item),
        state: "queued",
        lastError: reason,
        ...(retryInMs !== undefined ? { notBefore: at + retryInMs } : {})
      };
      record("rescheduled", next, at, { leaseId, error: reason, reason: "worker_deferred" });
      return next;
    },

    requeue(itemId: string, reason: string, requeueOptions?: WorkQueueTimeOptions & { readonly payload?: JsonObject }): WorkQueueItem {
      const at = atOf(requeueOptions);
      const item = resolveLiveItem(itemId, "requeue", reason);
      const next: WorkQueueItem = {
        ...stripLease(item),
        state: "queued",
        lastError: reason,
        ...(requeueOptions?.payload !== undefined ? { payload: requeueOptions.payload } : {})
      };
      record("rescheduled", next, at, { ...(item.leaseId !== undefined ? { leaseId: item.leaseId } : {}), error: reason, reason: "requeued" });
      return next;
    },

    cancel(itemId: string, reason: string, cancelOptions?: WorkQueueTimeOptions): WorkQueueItem {
      const at = atOf(cancelOptions);
      const item = resolveLiveItem(itemId, "cancel", reason);
      const next: WorkQueueItem = { ...stripLease(item), state: "failed", lastError: reason };
      record("failed", next, at, { ...(item.leaseId !== undefined ? { leaseId: item.leaseId } : {}), error: reason, reason: "canceled" });
      return next;
    },

    expireLeases(expireOptions?: WorkQueueTimeOptions & { readonly tenantId?: string }): readonly WorkQueueItem[] {
      return sweepExpiredLeases(atOf(expireOptions), scopeTenant(expireOptions));
    },

    get(id: string): WorkQueueItem | undefined {
      return items.get(id);
    },

    getByLease(leaseId: string): WorkQueueItem | undefined {
      const itemId = currentLease.get(leaseId);
      return itemId === undefined ? undefined : items.get(itemId);
    },

    getLiveByIdempotencyKey(idempotencyKey: string, tenantId?: string): WorkQueueItem | undefined {
      const liveId = liveByKey.get(dedupScopeKey(idempotencyKey, tenantId));
      return liveId === undefined ? undefined : items.get(liveId);
    },

    list(filter?: ListWorkFilter): readonly WorkQueueItem[] {
      const tenant = scopeTenant(filter);
      const source: Iterable<WorkQueueItem> =
        filter?.state !== undefined
          ? (function* () {
              const ids = tenant === undefined ? itemsByState[filter.state!] : idsByTenant.get(tenantStateKey(filter.state!, tenant));
              if (ids === undefined) return;
              for (const id of ids) {
                const item = items.get(id);
                if (item !== undefined) yield item;
              }
            })()
          : items.values();
      const out: WorkQueueItem[] = [];
      for (const item of source) {
        if (
          (filter?.state === undefined || item.state === filter.state) &&
          (tenant === undefined || ownField(item, "tenantId") === tenant) &&
          (filter?.kind === undefined || item.kind === filter.kind)
        ) {
          out.push(item);
        }
      }
      return out;
    },

    listDead(): readonly WorkQueueItem[] {
      const out: WorkQueueItem[] = [];
      for (const id of itemsByState.dead) {
        const item = items.get(id);
        if (item !== undefined && item.state === "dead") out.push(item);
      }
      return out.sort((a, b) => a.enqueueAt - b.enqueueAt);
    },

    listEvents(): readonly WorkQueueEvent[] {
      return events.slice();
    },

    size(): number {
      return items.size;
    },

    refresh,

    checkpoint: compactQueue,
    compact: compactQueue,

    close(): void {
      eventStore?.close?.();
    }
  };
  // Every mutation goes through sharedLog; lease() also looks at the shared log first, so a worker sees
  // work another process enqueued after this queue opened.
  if (filePath !== undefined) {
    // A JSONL log is shared by every queue (and process) opened on it: reads first catch up with the log, and
    // each mutation runs inside a cross-process critical section on `<file>.lock` and on the log's identity lock (so hard-link names share it) after catching up, so two
    // queues never append conflicting events (the second enqueue of one key dedupes instead of queueing twice).
    const locked = <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A): R => withJsonlLogLock(filePath, (lockPath) => new WorkQueueError("lock_timeout", `Could not lock work-queue log ${lockPath} within 30000 ms.`, { lockPath }), () => { refresh(); return fn(...args); });
    const fresh = <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A): R => { refresh(); return fn(...args); };
    return {
      ...queue,
      enqueue: locked(queue.enqueue),
      lease: locked(queue.lease),
      renewLease: locked(queue.renewLease),
      heartbeat: locked(queue.heartbeat),
      complete: locked(queue.complete),
      fail: locked(queue.fail),
      defer: locked(queue.defer),
      requeue: locked(queue.requeue),
      cancel: locked(queue.cancel),
      expireLeases: locked(queue.expireLeases),
      get: fresh(queue.get),
      getByLease: fresh(queue.getByLease),
      getLiveByIdempotencyKey: fresh(queue.getLiveByIdempotencyKey),
      list: fresh(queue.list),
      listDead: fresh(queue.listDead),
      listEvents: fresh(queue.listEvents),
      size: fresh(queue.size),
      checkpoint: locked(queue.checkpoint),
      compact: locked(queue.compact)
    };
  }
  // Catch up first, then replace the log; a writer that appended in between makes the store refuse, and this tries again.
  const compactShared = (options?: WorkQueueCheckpointOptions): WorkQueueCheckpointEvent => sharedLog(() => { refresh(); return queue.checkpoint(options); });
  if (appendIfCurrent !== undefined) {
    return {
      ...queue,
      enqueue: (input, options) => sharedLogOneTrip(() => queue.enqueue(input, options)),
      lease: (workerId, options) => sharedLogOneTrip(() => queue.lease(workerId, options)),
      // A peer may have renewed the same token: a stale deadline refuses before any append, and
      // sharedLogOneTrip re-reads and retries such a refusal (STATE_REFUSALS).
      renewLease: (leaseId, options) => sharedLogOneTrip(() => queue.renewLease(leaseId, options)),
      heartbeat: (leaseId, options) => sharedLogOneTrip(() => queue.heartbeat(leaseId, options)),
      complete: (leaseId, options) => sharedLogOneTrip(() => queue.complete(leaseId, options)),
      fail: (leaseId, error, options) => sharedLogOneTrip(() => queue.fail(leaseId, error, options)),
      defer: (leaseId, reason, options) => sharedLogOneTrip(() => queue.defer(leaseId, reason, options)),
      requeue: (itemId, reason, options) => sharedLogOneTrip(() => queue.requeue(itemId, reason, options)),
      cancel: (itemId, reason, options) => sharedLogOneTrip(() => queue.cancel(itemId, reason, options)),
      expireLeases: (options) => sharedLogOneTrip(() => queue.expireLeases(options)),
      checkpoint: compactShared,
      compact: compactShared
    };
  }
  return {
    ...queue,
    enqueue: (input, options) => sharedLog(() => { refresh(); return queue.enqueue(input, options); }),
    lease: (workerId, options) => sharedLog(() => { refresh(); return queue.lease(workerId, options); }),
    // A peer may have renewed the same token. Refresh BEFORE expiry validation: a stale
    // deadline rejects before append, so append-conflict recovery alone cannot catch up.
    renewLease: (leaseId, options) => sharedLog(() => { refresh(); return queue.renewLease(leaseId, options); }),
    heartbeat: (leaseId, options) => sharedLog(() => { refresh(); return queue.heartbeat(leaseId, options); }),
    complete: (leaseId, options) => sharedLog(() => { refresh(); return queue.complete(leaseId, options); }),
    fail: (leaseId, error, options) => sharedLog(() => { refresh(); return queue.fail(leaseId, error, options); }),
    defer: (leaseId, reason, options) => sharedLog(() => { refresh(); return queue.defer(leaseId, reason, options); }),
    requeue: (itemId, reason, options) => sharedLog(() => { refresh(); return queue.requeue(itemId, reason, options); }),
    cancel: (itemId, reason, options) => sharedLog(() => { refresh(); return queue.cancel(itemId, reason, options); }),
    expireLeases: (options) => sharedLog(() => queue.expireLeases(options)),
    checkpoint: compactShared,
    compact: compactShared
  };
}

/** Validate a construction duration: finite (or Infinity when allowed) and > 0. */
function nonEmptyText(value: string, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new WorkQueueError("invalid_argument", `${name} must be a non-empty string.`);
  }
  return value.trim();
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new WorkQueueError("invalid_argument", `${name} must be an integer >= 1, got ${String(value)}.`);
  }
  return value;
}

function nonNegativeMs(value: number, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new WorkQueueError("invalid_argument", `${name} must be a finite number >= 0, got ${String(value)}.`);
  }
  return value;
}

function positiveMs(value: number, name: string, allowInfinity: boolean): number {
  const finiteOk = Number.isFinite(value) || (allowInfinity && value === Number.POSITIVE_INFINITY);
  if (typeof value !== "number" || !finiteOk || value <= 0) {
    throw new WorkQueueError("invalid_argument", `${name} must be a positive number${allowInfinity ? " (Infinity allowed)" : ""}, got ${String(value)}.`);
  }
  return value;
}

function validateLeaseScope(options: WorkQueueLeaseOptions | undefined): void {
  if (options?.kind !== undefined && options.kind.trim().length === 0) {
    throw new WorkQueueError("invalid_argument", "lease kind scope must be a non-empty string when provided.");
  }
  if (scopeTenant(options) !== undefined && scopeTenant(options)!.trim().length === 0) {
    throw new WorkQueueError("invalid_argument", "lease tenantId scope must be a non-empty string when provided.");
  }
  if (options?.idempotencyKey !== undefined && options.idempotencyKey.trim().length === 0) {
    throw new WorkQueueError("invalid_argument", "lease idempotencyKey scope must be a non-empty string when provided.");
  }
  if (options?.fenceFor !== undefined && typeof options.fenceFor !== "function") {
    throw new WorkQueueError("invalid_argument", "lease fenceFor must be a function when provided.");
  }
}

function inLeaseScope(item: WorkQueueItem, options: WorkQueueLeaseOptions | undefined): boolean {
  return (
    (options?.kind === undefined || item.kind === options.kind) &&
    (scopeTenant(options) === undefined || ownField(item, "tenantId") === scopeTenant(options)) &&
    (options?.idempotencyKey === undefined || item.idempotencyKey === options.idempotencyKey)
  );
}

/**
 * The dedup scope for a submission: the idempotency guarantee is PER-TENANT, never global.
 * Two tenants may reuse the same `idempotencyKey` for two DIFFERENT effects; only a
 * same-tenant duplicate is a read. Untenanted items share one scope (`null`), so legacy
 * untenanted submitters deduplicate against queued/leased/done items among themselves. JSON encoding keeps the two
 * halves unambiguous for arbitrary key/tenant text.
 */
function dedupScopeKey(idempotencyKey: string, tenantId: string | undefined): string {
  return JSON.stringify([tenantId ?? null, idempotencyKey]);
}

function tenantStateKey(state: WorkQueueItem["state"], tenantId: string | undefined): string {
  return tenantId === undefined ? state : `${state}:${tenantId}`;
}

/** Fail-closed input validation: a malformed submission is rejected before any state changes. */
function validateEnqueueInput(input: EnqueueWorkInput): void {
  const bad = (message: string, details?: JsonObject): never => {
    throw new WorkQueueError("invalid_work_item", message, details);
  };
  if (typeof input !== "object" || input === null) {
    bad("enqueue input must be an object.");
  }
  if (typeof input.idempotencyKey !== "string" || input.idempotencyKey.trim().length === 0) {
    bad("idempotencyKey must be a non-empty string.");
  }
  if (typeof input.kind !== "string" || input.kind.trim().length === 0) {
    bad("kind must be a non-empty string.");
  }
  if (typeof input.payload !== "object" || input.payload === null || Array.isArray(input.payload)) {
    bad("payload must be a JSON object.");
  }
  if (input.priority !== undefined && !PRIORITIES.includes(input.priority)) {
    bad(`priority must be one of ${PRIORITIES.join(", ")}.`, { priority: String(input.priority) });
  }
  if (input.maxAttempts !== undefined && (!Number.isInteger(input.maxAttempts) || input.maxAttempts < 1)) {
    bad(`maxAttempts must be an integer >= 1, got ${String(input.maxAttempts)}.`);
  }
  if (input.notBefore !== undefined && (typeof input.notBefore !== "number" || !Number.isFinite(input.notBefore))) {
    bad("notBefore must be a finite epoch-ms number.");
  }
  for (const field of ["processId", "tenantId"] as const) {
    const value = restrictingField(input, field, "The work queue submission"); // the submission's own field only: enqueue reads no other; one only a Proxy's get trap answers is refused
    if (value !== undefined && (typeof value !== "string" || value.trim().length === 0)) {
      bad(`${field}, when present, must be a non-empty string.`);
    }
  }
}

/**
 * The tenant a list filter or lease scope names, as the caller's object (or its own class or base object) holds it: a
 * tenantId only Object.prototype holds is absent, so it neither scopes a list or lease to that tenant nor dedupes a
 * submission into its items (P-POLL, B2 verify repair H3). One only a Proxy's get trap answers is refused.
 */
function scopeTenant(scope: { readonly tenantId?: string } | undefined): string | undefined {
  return scope === undefined || scope === null ? undefined : restrictingField(scope, "tenantId", "The work queue scope");
}
import { ownField } from "../../own-fields.js";
// Lead ruling 192 (PPOLL-DECLARED): a submission's tenant and process, and a list or lease scope's tenant, read by rule R
// (declared-field.ts restrictingField): one only a Proxy's get trap answers is refused, never read as absent, which would
// store acme's submission untenanted (so another caller's submission of the same key dedupes onto acme's payload) or
// scope a list or lease to every tenant.
import { restrictingField } from "../../declared-field.js";
