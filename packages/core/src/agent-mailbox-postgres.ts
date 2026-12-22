import { createHash } from "node:crypto";

import { canonicalJson } from "./canonical-json.js";
import { createWorkQueuePostgresEventStore } from "./harness-os/process-queue/postgres-store.js";
import {
  WorkQueueError,
  type WorkQueueLogEvent,
  type WorkQueueEventStore,
  type WorkQueueItem,
  type WorkQueuePostgresEventStoreOptions,
} from "./harness-os/process-queue/index.js";
import {
  acknowledgeAgentMailboxDelivery,
  agentMailboxDeliveryToJson,
  agentMailboxSessionToJson,
  claimAgentMailboxDelivery,
  createAgentMailboxDelivery,
  createAgentMailboxSession,
  filterAgentMailboxDeliveries,
  filterAgentMailboxSessions,
  isClaimableAgentMailboxDelivery,
  supersededAgentMailboxDeliveryIds,
  type AgentMailboxClaimOptions,
  type AgentMailboxDelivery,
  type AgentMailboxDeliveryFilter,
  type AgentMailboxDeliveryOptions,
  type AgentMailboxSession,
  type AgentMailboxSessionFilter,
  type AgentMailboxStore,
  type AgentMailboxSnapshot,
  type AgentMailboxCloseOptions,
  type CreateAgentMailboxAcknowledgementInput,
  type CreateAgentMailboxDeliveryInput,
  type CreateAgentMailboxSessionInput,
  createAgentMailboxSnapshot,
} from "./agent-mailbox.js";
import {
  applyAgentMailboxClaimTakeover,
  assertAgentMailboxAcknowledgementAuthorized,
  assertAgentMailboxSessionAcceptsDeliveries,
  type AgentMailboxAcknowledgementGuardOptions,
} from "./agent-mailbox-guards.js";
import {
  agentMailboxClaimOptionsWithPolicy,
  agentMailboxDeliveryAttemptsExhausted,
  assertAgentMailboxClaimAuthorized,
  assertAgentMailboxPeerAuthorization,
  assertAgentMailboxPolicyAdmitsDelivery,
  assertAgentMailboxSessionMayClose,
  deadLetterAgentMailboxDelivery,
} from "./agent-mailbox-policy.js";
import type { AgentEndpoint, AgentReference } from "./agent-communication.js";
import { ownField } from "./own-fields.js";
import type { JsonObject } from "./types.js";

const MAILBOX_EVENT_KIND = "agent-mailbox";
const MAILBOX_EVENT_PROTOCOL = "omega-agent-mailbox-postgres-event/v0";
const MAX_APPEND_RETRIES = 50;
const DEFAULT_RETAINED_DELIVERIES = 500;
/** Settled deliveries remembered by id and digest after their record is dropped. */
const MAX_TOMBSTONES = 10_000;
/** Events after the last snapshot before the next one replaces them. */
const SNAPSHOT_EVERY = 1_000;

export interface AgentMailboxPostgresStoreOptions
  extends Omit<WorkQueuePostgresEventStoreOptions, "streamId"> {
  /** Inject the queue event store in tests or when the host already owns a connection. */
  readonly eventStore?: WorkQueueEventStore;
  /** Shared logical stream in the work-queue event table. */
  readonly streamId?: string;
  /** Epoch milliseconds used for the queue event envelope. */
  readonly now?: () => number;
  /**
   * Settled deliveries (acknowledged, failed, cancelled, expired or re-delivered as a copy) kept in full, newest first.
   * Default 500. Older ones are dropped when the log is compacted; the last 10,000 of those still answer a resend.
   */
  readonly retainedDeliveries?: number;
}

type MailboxChange =
  | { readonly kind: "session"; readonly value: AgentMailboxSession }
  | { readonly kind: "delivery"; readonly value: AgentMailboxDelivery };

/** What is left of a dropped delivery: enough to recognise a resend and answer it. */
interface MailboxTombstone {
  readonly id: string;
  readonly digest: string;
  readonly sequence: number;
  readonly status: AgentMailboxDelivery["status"];
  readonly updatedAt: string;
}

/** The whole mailbox at one point of the log. It replaces every event before it. */
interface MailboxSnapshotState {
  readonly sessions: readonly AgentMailboxSession[];
  readonly deliveries: readonly AgentMailboxDelivery[];
  readonly tombstones: readonly MailboxTombstone[];
  /** The highest delivery sequence each session has used, so a dropped delivery's number is never used again. */
  readonly sequences: readonly (readonly [sessionId: string, sequence: number])[];
}

/**
 * A mailbox store backed by the work queue's PostgreSQL append-if-current log.
 *
 * Each event carries complete post-mutation session/delivery snapshots. Replicas
 * refresh the tail before a write and retry a failed CAS against the new state,
 * so a concurrent claim can never be delivered twice.
 *
 * Every {@link SNAPSHOT_EVERY} events one snapshot replaces the log before it and
 * drops the oldest settled deliveries, so memory and the log follow the live mail,
 * not all mail ever sent.
 */
export class PostgresAgentMailboxStore implements AgentMailboxStore {
  private readonly eventStore: WorkQueueEventStore;
  private readonly streamId: string;
  private readonly now: () => number;
  private readonly sessions = new Map<string, AgentMailboxSession>();
  private readonly deliveries = new Map<string, AgentMailboxDelivery>();
  private readonly tombstones = new Map<string, MailboxTombstone>();
  private readonly sequences = new Map<string, number>();
  private readonly retained: number;
  private eventsSinceSnapshot = 0;
  private nextSequence = 0;
  private lastSequence = -1;
  private closed = false;

  constructor(options: AgentMailboxPostgresStoreOptions) {
    this.streamId = options.streamId ?? "agent-mailboxes";
    this.eventStore =
      options.eventStore ??
      createWorkQueuePostgresEventStore({ ...options, streamId: this.streamId });
    this.now = options.now ?? Date.now;
    this.retained = options.retainedDeliveries ?? DEFAULT_RETAINED_DELIVERIES;
    if (!Number.isSafeInteger(this.retained) || this.retained < 0)
      throw new RangeError("retainedDeliveries must be a non-negative integer.");
    this.ingest(this.eventStore.load());
  }

  async saveSession(
    input: CreateAgentMailboxSessionInput | AgentMailboxSession,
  ): Promise<AgentMailboxSession> {
    return this.mutate(() => {
      const session = isStoredSession(input)
        ? agentMailboxSessionToJson(input)
        : createAgentMailboxSession(input);
      const current = this.sessions.get(session.id);
      if (current !== undefined) {
        if (current.fingerprint !== session.fingerprint) {
          throw new Error(
            `Agent mailbox session identity conflict for ${session.id}: existing fingerprint ${current.fingerprint} differs from ${session.fingerprint}.`,
          );
        }
        return { result: current, changes: [] };
      }
      return { result: session, changes: [{ kind: "session", value: session }] };
    });
  }

  async getSession(id: string): Promise<AgentMailboxSession | undefined> {
    this.refresh();
    return this.sessions.get(id);
  }

  async listSessions(filter?: AgentMailboxSessionFilter): Promise<AgentMailboxSession[]> {
    this.refresh();
    return filterAgentMailboxSessions(Array.from(this.sessions.values()), filter);
  }

  async closeSession(
    id: string,
    options: AgentMailboxCloseOptions = {},
  ): Promise<AgentMailboxSession> {
    return this.mutate(() => {
      const current = this.requireSession(id);
      const status = ownField(options, "status") ?? "closed";
      assertAgentMailboxSessionMayClose(
        current,
        status,
        this.deliveriesForSession(id),
        options.updatedAt ?? new Date(this.now()).toISOString(),
        supersededAgentMailboxDeliveryIds(this.deliveries.values()),
      );
      const updated: AgentMailboxSession = {
        ...current,
        status,
        updatedAt: options.updatedAt ?? new Date(this.now()).toISOString(),
        evidenceRefs: Array.from(
          new Set([...current.evidenceRefs, ...(options.evidenceRefs ?? [])]),
        ),
        ...(options.metadata === undefined
          ? {}
          : { metadata: { ...(current.metadata ?? {}), ...options.metadata } }),
      };
      return { result: updated, changes: [{ kind: "session", value: updated }] };
    });
  }

  async appendDelivery(
    input: CreateAgentMailboxDeliveryInput | AgentMailboxDelivery,
    options: AgentMailboxDeliveryOptions = {},
  ): Promise<AgentMailboxDelivery> {
    return this.mutate(() => {
      const session = this.requireSession(input.sessionId);
      assertAgentMailboxSessionAcceptsDeliveries(session);
      const sequence = input.sequence ?? this.nextDeliverySequence(session.id);
      const delivery = isStoredDelivery(input)
        ? agentMailboxDeliveryToJson(input)
        : createAgentMailboxDelivery({ ...input, sequence });
      assertAgentMailboxPeerAuthorization(
        session,
        delivery.message.from.id,
        delivery.message.to.id,
        options.caller,
      );
      const current = this.deliveries.get(delivery.id);
      if (current !== undefined) {
        if (current.fingerprint !== delivery.fingerprint) {
          throw new Error(
            `Agent mailbox delivery identity conflict for ${delivery.id}: existing fingerprint ${current.fingerprint} differs from ${delivery.fingerprint}.`,
          );
        }
        return { result: current, changes: [] };
      }
      const settled = this.tombstones.get(delivery.id);
      if (settled !== undefined) {
        if (settled.digest !== deliveryDigest(delivery))
          throw new Error(
            `Agent mailbox delivery identity conflict for ${delivery.id}: a different delivery with this id was already settled.`,
          );
        const { sequence: used, status, updatedAt } = settled;
        return { result: { ...delivery, sequence: used, status, updatedAt }, changes: [] };
      }
      assertAgentMailboxPolicyAdmitsDelivery(
        session,
        delivery,
        this.deliveriesForSession(session.id),
        options.caller,
      );
      const touched = { ...session, updatedAt: delivery.updatedAt };
      return {
        result: delivery,
        changes: [
          { kind: "session", value: touched },
          { kind: "delivery", value: delivery },
        ],
      };
    });
  }

  async getDelivery(id: string): Promise<AgentMailboxDelivery | undefined> {
    this.refresh();
    return this.deliveries.get(id);
  }

  /** True when this id is a settled delivery whose record was dropped: appending it again sends nothing. */
  async hasSettledDelivery(id: string): Promise<boolean> {
    this.refresh();
    return this.tombstones.has(id);
  }

  async listDeliveries(filter?: AgentMailboxDeliveryFilter): Promise<AgentMailboxDelivery[]> {
    this.refresh();
    return filterAgentMailboxDeliveries(Array.from(this.deliveries.values()), filter);
  }

  async claimNextDelivery(
    filter: AgentMailboxDeliveryFilter,
    claimer: AgentReference | AgentEndpoint,
    options: AgentMailboxClaimOptions = {},
  ): Promise<AgentMailboxDelivery | undefined> {
    return this.mutate(() => {
      const sessionId = ownField(filter, "sessionId");
      const session = sessionId === undefined ? undefined : this.requireSession(sessionId);
      if (session !== undefined)
        assertAgentMailboxClaimAuthorized(session, filter.toId, claimer.id, options.caller);
      const now = options.now ?? new Date(this.now()).toISOString();
      const superseded = supersededAgentMailboxDeliveryIds(this.deliveries.values());
      const candidates = filterAgentMailboxDeliveries(Array.from(this.deliveries.values()), {
        ...filter,
        now,
        availableOnly: true,
      }).filter(
        (delivery) =>
          isClaimableAgentMailboxDelivery(delivery, now) && !superseded.has(delivery.id),
      );
      const changed: AgentMailboxDelivery[] = [];
      let claimed: AgentMailboxDelivery | undefined;
      for (const candidate of candidates) {
        const owner = this.requireSession(candidate.sessionId);
        assertAgentMailboxClaimAuthorized(
          owner,
          candidate.message.to.id,
          claimer.id,
          options.caller,
        );
        if (agentMailboxDeliveryAttemptsExhausted(owner, candidate)) {
          changed.push(
            deadLetterAgentMailboxDelivery(candidate, owner.policy!.maxDeliveryAttempts!, now),
          );
          continue;
        }
        claimed = claimAgentMailboxDelivery(
          candidate,
          claimer,
          agentMailboxClaimOptionsWithPolicy(owner, { ...options, now }),
        );
        changed.push(claimed);
        break;
      }
      const changes: MailboxChange[] = [];
      for (const delivery of changed) {
        const owner = this.requireSession(delivery.sessionId);
        changes.push(
          { kind: "session", value: { ...owner, updatedAt: delivery.updatedAt } },
          { kind: "delivery", value: delivery },
        );
      }
      return { result: claimed, changes };
    });
  }

  async acknowledgeDelivery(
    id: string,
    acknowledgement: CreateAgentMailboxAcknowledgementInput,
    options: AgentMailboxAcknowledgementGuardOptions = {},
  ): Promise<AgentMailboxDelivery> {
    return this.mutate(() => {
      const current = this.requireDelivery(id);
      const session = this.requireSession(current.sessionId);
      assertAgentMailboxAcknowledgementAuthorized(current, acknowledgement, {
        ...options,
        requireCaller: session.policy?.allowedPeerEdges !== undefined,
        requireRecipientMatch: session.policy?.allowedPeerEdges !== undefined,
      });
      const acknowledged = acknowledgeAgentMailboxDelivery(
        options.takeover === undefined
          ? current
          : applyAgentMailboxClaimTakeover(current, acknowledgement, options.takeover),
        acknowledgement,
      );
      return {
        result: acknowledged,
        changes: [
          { kind: "session", value: { ...session, updatedAt: acknowledged.updatedAt } },
          { kind: "delivery", value: acknowledged },
        ],
      };
    });
  }

  async snapshot(sessionId: string): Promise<AgentMailboxSnapshot> {
    this.refresh();
    const session = this.requireSession(sessionId);
    return createAgentMailboxSnapshot(session, this.deliveriesForSession(sessionId));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.eventStore.close?.();
  }

  private async mutate<T>(
    operation: () => { readonly result: T; readonly changes: readonly MailboxChange[] },
  ): Promise<T> {
    for (let attempt = 0; attempt < MAX_APPEND_RETRIES; attempt += 1) {
      this.refresh();
      this.compactWhenDue();
      const outcome = operation();
      if (outcome.changes.length === 0) return outcome.result;
      const event = this.eventFor({ changes: outcome.changes });
      try {
        if (this.eventStore.appendIfCurrent === undefined) {
          this.eventStore.append(event);
        } else {
          const answer = this.eventStore.appendIfCurrent(event, this.lastSequence);
          if (!answer.appended) {
            this.ingest(answer.newer);
            continue;
          }
        }
        this.ingest([event]);
        return outcome.result;
      } catch (error) {
        if (!isAppendConflict(error)) throw error;
        this.refresh();
      }
    }
    throw new WorkQueueError(
      "append_conflict",
      "Agent mailbox write lost too many concurrent updates.",
    );
  }

  /** Replace the log with one snapshot of what is still worth keeping. A replica that wrote in between goes first. */
  private compactWhenDue(): void {
    if (this.eventsSinceSnapshot < SNAPSHOT_EVERY) return;
    const event = this.eventFor({ snapshot: this.keep() });
    try {
      if (this.eventStore.replace !== undefined) this.eventStore.replace([event]);
      else this.eventStore.append(event);
    } catch (error) {
      if (!isAppendConflict(error)) throw error;
      this.refresh(); // that writer's events are now ours; the next write tries again
      return;
    }
    this.ingest([event]);
  }

  /** The state without its oldest settled deliveries, each of which leaves a tombstone. */
  private keep(): MailboxSnapshotState {
    const now = this.now();
    const superseded = supersededAgentMailboxDeliveryIds(this.deliveries.values());
    const settled = [...this.deliveries.values()]
      .filter(
        ({ id, status, expiresAt }) =>
          (status !== "queued" && status !== "claimed") ||
          superseded.has(id) ||
          (expiresAt !== undefined && Date.parse(expiresAt) <= now),
      )
      .sort((left, right) => Date.parse(left.updatedAt) - Date.parse(right.updatedAt));
    const dropped = new Map<string, AgentMailboxDelivery>();
    for (const delivery of settled.slice(0, Math.max(0, settled.length - this.retained))) {
      const original = delivery.parentDeliveryId;
      // A copy outlives the original it replaced: without the copy, the original would be handed out again.
      if (original !== undefined && superseded.has(original) && !dropped.has(original)) continue;
      dropped.set(delivery.id, delivery);
    }
    const tombstones = [
      ...this.tombstones.values(),
      ...[...dropped.values()].map((delivery): MailboxTombstone => {
        const { id, sequence, status, updatedAt } = delivery;
        return { id, digest: deliveryDigest(delivery), sequence, status, updatedAt };
      }),
    ];
    return {
      sessions: [...this.sessions.values()],
      deliveries: [...this.deliveries.values()].filter(({ id }) => !dropped.has(id)),
      tombstones: tombstones.slice(-MAX_TOMBSTONES),
      sequences: [...this.sequences],
    };
  }

  private eventFor(
    body:
      | { readonly changes: readonly MailboxChange[] }
      | { readonly snapshot: MailboxSnapshotState },
  ): WorkQueueLogEvent {
    const seq = this.nextSequence;
    const payload = { protocol: MAILBOX_EVENT_PROTOCOL, ...body } as unknown as JsonObject;
    const item: WorkQueueItem = {
      id: `mailbox-event-${seq}`,
      idempotencyKey: `agent-mailbox-event/${seq}`,
      kind: MAILBOX_EVENT_KIND,
      payload,
      priority: "normal",
      state: "queued",
      attempts: 0,
      maxAttempts: 1,
      enqueueAt: this.now(),
    };
    return {
      protocol: "omega-work-queue-event/v0",
      seq,
      type: "enqueued",
      at: this.now(),
      itemId: item.id,
      item,
      streamId: this.streamId,
    };
  }

  private ingest(events: readonly WorkQueueLogEvent[]): void {
    for (const event of events) {
      if (event.streamId !== undefined && event.streamId !== this.streamId) continue;
      if (event.seq <= this.lastSequence) continue;
      this.lastSequence = Math.max(this.lastSequence, event.seq);
      this.nextSequence = this.lastSequence + 1;
      const payload = event.type === "checkpoint" ? undefined : event.item.payload;
      if (payload === undefined || payload.protocol !== MAILBOX_EVENT_PROTOCOL) continue;
      this.eventsSinceSnapshot += 1;
      if (payload.snapshot !== undefined)
        this.restore(payload.snapshot as unknown as MailboxSnapshotState);
      else if (Array.isArray(payload.changes)) this.apply(payload.changes);
    }
  }

  private restore(snapshot: MailboxSnapshotState): void {
    for (const map of [this.sessions, this.deliveries, this.tombstones, this.sequences])
      map.clear();
    this.eventsSinceSnapshot = 0;
    this.apply([
      ...snapshot.sessions.map((value) => ({ kind: "session", value })),
      ...snapshot.deliveries.map((value) => ({ kind: "delivery", value })),
    ]);
    for (const tombstone of snapshot.tombstones) this.tombstones.set(tombstone.id, tombstone);
    for (const [sessionId, sequence] of snapshot.sequences) this.sequences.set(sessionId, sequence);
  }

  private refresh(): void {
    if (this.closed) throw new Error("Agent mailbox store is closed.");
    const events = this.eventStore.loadAfter?.(this.lastSequence) ?? this.eventStore.load();
    this.ingest(events);
  }

  private apply(changes: readonly unknown[]): void {
    for (const entry of changes) {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
      const change = entry as { readonly kind?: unknown; readonly value?: unknown };
      if (change.kind === "session" && isStoredSession(change.value))
        this.sessions.set(change.value.id, agentMailboxSessionToJson(change.value));
      if (change.kind === "delivery" && isStoredDelivery(change.value)) {
        const { id, sessionId, sequence } = change.value;
        this.deliveries.set(id, agentMailboxDeliveryToJson(change.value));
        this.sequences.set(sessionId, Math.max(sequence, this.sequences.get(sessionId) ?? 0));
      }
    }
  }

  private requireSession(id: string): AgentMailboxSession {
    const session = this.sessions.get(id);
    if (session === undefined) throw new Error(`Agent mailbox session not found: ${id}`);
    return session;
  }

  private requireDelivery(id: string): AgentMailboxDelivery {
    const delivery = this.deliveries.get(id);
    if (delivery === undefined) throw new Error(`Agent mailbox delivery not found: ${id}`);
    return delivery;
  }

  private deliveriesForSession(sessionId: string): AgentMailboxDelivery[] {
    return filterAgentMailboxDeliveries(Array.from(this.deliveries.values()), {
      sessionId,
      includeExpired: true,
    });
  }

  private nextDeliverySequence(sessionId: string): number {
    return (this.sequences.get(sessionId) ?? 0) + 1;
  }
}

export function createAgentMailboxPostgresStore(
  options: AgentMailboxPostgresStoreOptions,
): PostgresAgentMailboxStore {
  return new PostgresAgentMailboxStore(options);
}

/** Who sent what to whom, where: equal for a resend, different for another message under the same id. */
function deliveryDigest({ sessionId, message }: AgentMailboxDelivery): string {
  return createHash("sha256")
    .update(canonicalJson([sessionId, message.from.id, message.to.id, message.content]))
    .digest("hex");
}

function isStoredSession(value: unknown): value is AgentMailboxSession {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { protocol?: unknown }).protocol === "omega-agent-mailbox-session/v0"
  );
}

function isStoredDelivery(value: unknown): value is AgentMailboxDelivery {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { protocol?: unknown }).protocol === "omega-agent-mailbox-delivery/v0"
  );
}

function isAppendConflict(error: unknown): boolean {
  return error instanceof WorkQueueError && error.code === "append_conflict";
}
