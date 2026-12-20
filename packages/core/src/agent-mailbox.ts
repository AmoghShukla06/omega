import { createHash } from "node:crypto";
import { ownField } from "./own-fields.js";
// Enforcement of the session policy (agent-mailbox-policy.ts).
import {
  DEFAULT_AGENT_MAILBOX_CLAIM_LEASE_MS,
  agentMailboxClaimOptionsWithPolicy,
  agentMailboxDeliveryAttemptsExhausted,
  assertAgentMailboxPolicyAdmitsDelivery,
  assertAgentMailboxSessionMayClose,
  assertStoredAgentMailboxSessionPolicy,
  assertValidAgentMailboxSessionPolicy,
  deadLetterAgentMailboxDelivery
} from "./agent-mailbox-policy.js";
import { claimNextFromMailboxState, getMailboxCacheState, persistMailboxMutations, sessionActiveDeliveriesFromState, sessionDeliveriesFromState, syncMailboxForRead, syncMailboxForWrite, type MailboxCodec, type MailboxFileState, type MailboxStoreSnapshotPayload } from "./agent-mailbox-wal.js";
import { withFileStoreLock } from "./file-store-lock.js";
import { createId } from "./id.js";
import {
  agentInteractionEventToJson,
  agentMessageToJson,
  agentReference,
  createAgentInteractionEvent,
  createAgentMessage,
  type AgentEndpoint,
  type AgentInteractionEvent,
  type AgentMessage,
  type AgentMessageIntent,
  type AgentReference,
  type CreateAgentMessageInput
} from "./agent-communication.js";
import type { JsonObject } from "./types.js";

import {
  applyAgentMailboxClaimTakeover,
  assertAgentMailboxAcknowledgementAuthorized,
  assertAgentMailboxSessionAcceptsDeliveries,
  type AgentMailboxAcknowledgementGuardOptions
} from "./agent-mailbox-guards.js";

export const OMEGA_AGENT_MAILBOX_SESSION_PROTOCOL = "omega-agent-mailbox-session/v0" as const;
export const OMEGA_AGENT_MAILBOX_DELIVERY_PROTOCOL = "omega-agent-mailbox-delivery/v0" as const;
export const OMEGA_AGENT_MAILBOX_SNAPSHOT_PROTOCOL = "omega-agent-mailbox-snapshot/v0" as const;

export type AgentMailboxSessionStatus = "open" | "paused" | "closed" | "archived";
export type AgentMailboxParticipantRole = "main" | "worker" | "reviewer" | "integrator" | "observer" | "tool" | "human" | "custom";
export type AgentMailboxDeliveryStatus = "queued" | "claimed" | "acknowledged" | "blocked" | "failed" | "cancelled" | "expired";
export type AgentMailboxAcknowledgementStatus = "received" | "handled" | "declined" | "blocked" | "failed";

export interface AgentMailboxParticipant {
  readonly endpoint: AgentReference;
  readonly role: AgentMailboxParticipantRole;
  readonly required?: boolean;
  readonly capabilities?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface AgentMailboxSessionPolicy {
  readonly maxPendingDeliveries?: number;
  readonly requireAcknowledgement?: boolean;
  readonly defaultClaimLeaseMs?: number;
  readonly maxDeliveryAttempts?: number;
  readonly allowedIntentKinds?: readonly AgentMessageIntent[];
  readonly metadata?: JsonObject;
}

export interface AgentMailboxSession {
  readonly protocol: typeof OMEGA_AGENT_MAILBOX_SESSION_PROTOCOL;
  readonly id: string;
  readonly fingerprint: string;
  readonly status: AgentMailboxSessionStatus;
  readonly objective: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly conversationId?: string;
  readonly taskId?: string;
  readonly traceId?: string;
  readonly participants: readonly AgentMailboxParticipant[];
  readonly policy?: AgentMailboxSessionPolicy;
  readonly evidenceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface CreateAgentMailboxParticipantInput {
  readonly endpoint: AgentReference | AgentEndpoint;
  readonly role: AgentMailboxParticipantRole;
  readonly required?: boolean;
  readonly capabilities?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface CreateAgentMailboxSessionInput {
  readonly id?: string;
  readonly status?: AgentMailboxSessionStatus;
  readonly objective: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly conversationId?: string;
  readonly taskId?: string;
  readonly traceId?: string;
  readonly participants: readonly CreateAgentMailboxParticipantInput[];
  readonly policy?: AgentMailboxSessionPolicy;
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface AgentMailboxAcknowledgement {
  readonly status: AgentMailboxAcknowledgementStatus;
  readonly by: AgentReference;
  readonly at: string;
  readonly summary?: string;
  readonly evidenceRefs: readonly string[];
  readonly artifactRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface CreateAgentMailboxAcknowledgementInput {
  readonly status: AgentMailboxAcknowledgementStatus;
  readonly by: AgentReference | AgentEndpoint;
  readonly at?: string;
  readonly summary?: string;
  readonly evidenceRefs?: readonly string[];
  readonly artifactRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface AgentMailboxDelivery {
  readonly protocol: typeof OMEGA_AGENT_MAILBOX_DELIVERY_PROTOCOL;
  readonly id: string;
  readonly fingerprint: string;
  readonly sessionId: string;
  readonly sequence: number;
  readonly status: AgentMailboxDeliveryStatus;
  readonly message: AgentMessage;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly availableAt?: string;
  readonly expiresAt?: string;
  readonly parentDeliveryId?: string;
  readonly threadId?: string;
  readonly requiresAck: boolean;
  readonly expectedResponseBy?: string;
  readonly attempts: number;
  readonly claimedBy?: AgentReference;
  readonly claimedAt?: string;
  readonly claimExpiresAt?: string;
  readonly acknowledgement?: AgentMailboxAcknowledgement;
  readonly evidenceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface CreateAgentMailboxDeliveryInput {
  readonly id?: string;
  readonly sessionId: string;
  readonly sequence?: number;
  readonly status?: AgentMailboxDeliveryStatus;
  readonly message: AgentMessage | CreateAgentMessageInput;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly availableAt?: string;
  readonly expiresAt?: string;
  readonly parentDeliveryId?: string;
  readonly threadId?: string;
  readonly requiresAck?: boolean;
  readonly expectedResponseBy?: string;
  readonly attempts?: number;
  readonly claimedBy?: AgentReference | AgentEndpoint;
  readonly claimedAt?: string;
  readonly claimExpiresAt?: string;
  readonly acknowledgement?: AgentMailboxAcknowledgement | CreateAgentMailboxAcknowledgementInput;
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface AgentMailboxSessionFilter {
  readonly status?: AgentMailboxSessionStatus;
  readonly participantId?: string;
  readonly role?: AgentMailboxParticipantRole;
  readonly conversationId?: string;
  readonly taskId?: string;
  readonly traceId?: string;
  readonly limit?: number;
}

export interface AgentMailboxDeliveryFilter {
  readonly sessionId?: string;
  readonly status?: AgentMailboxDeliveryStatus;
  readonly statuses?: readonly AgentMailboxDeliveryStatus[];
  readonly fromId?: string;
  readonly toId?: string;
  readonly participantId?: string;
  readonly claimedById?: string;
  readonly intent?: AgentMessageIntent;
  readonly taskId?: string;
  readonly conversationId?: string;
  readonly threadId?: string;
  readonly availableOnly?: boolean;
  readonly includeExpired?: boolean;
  readonly now?: string;
  readonly limit?: number;
}

export interface AgentMailboxClaimOptions {
  readonly leaseMs?: number;
  readonly now?: string;
  readonly metadata?: JsonObject;
}

export interface AgentMailboxCloseOptions {
  readonly status?: Extract<AgentMailboxSessionStatus, "closed" | "archived" | "paused" | "open">;
  readonly updatedAt?: string;
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface AgentMailboxSessionSummary {
  readonly id: string;
  readonly status: AgentMailboxSessionStatus;
  readonly objective: string;
  readonly participantCount: number;
  readonly roles: readonly AgentMailboxParticipantRole[];
  readonly deliveryCount: number;
  readonly pendingCount: number;
  readonly claimedCount: number;
  readonly blockedCount: number;
  readonly failedCount: number;
  readonly acknowledgedCount: number;
  readonly lastSequence: number;
  readonly updatedAt: string;
}

export interface AgentMailboxDeliverySummary {
  readonly id: string;
  readonly sessionId: string;
  readonly sequence: number;
  readonly status: AgentMailboxDeliveryStatus;
  readonly intent: AgentMessageIntent;
  readonly fromId: string;
  readonly toId: string;
  readonly contentSummary: string;
  readonly requiresAck: boolean;
  readonly attempts: number;
  readonly claimExpired: boolean;
  readonly updatedAt: string;
}

export interface AgentMailboxSnapshot {
  readonly protocol: typeof OMEGA_AGENT_MAILBOX_SNAPSHOT_PROTOCOL;
  readonly id: string;
  readonly generatedAt: string;
  readonly session: AgentMailboxSession;
  readonly summary: AgentMailboxSessionSummary;
  readonly deliveries: readonly AgentMailboxDelivery[];
  readonly metadata?: JsonObject;
}

export interface AgentMailboxStore {
  saveSession(input: CreateAgentMailboxSessionInput | AgentMailboxSession): Promise<AgentMailboxSession>;
  getSession(id: string): Promise<AgentMailboxSession | undefined>;
  listSessions(filter?: AgentMailboxSessionFilter): Promise<AgentMailboxSession[]>;
  closeSession(id: string, options?: AgentMailboxCloseOptions): Promise<AgentMailboxSession>;
  appendDelivery(input: CreateAgentMailboxDeliveryInput | AgentMailboxDelivery): Promise<AgentMailboxDelivery>;
  getDelivery(id: string): Promise<AgentMailboxDelivery | undefined>;
  listDeliveries(filter?: AgentMailboxDeliveryFilter): Promise<AgentMailboxDelivery[]>;
  claimNextDelivery(filter: AgentMailboxDeliveryFilter, claimer: AgentReference | AgentEndpoint, options?: AgentMailboxClaimOptions): Promise<AgentMailboxDelivery | undefined>;
  acknowledgeDelivery(
    id: string,
    acknowledgement: CreateAgentMailboxAcknowledgementInput,
    options?: AgentMailboxAcknowledgementGuardOptions
  ): Promise<AgentMailboxDelivery>;
  snapshot(sessionId: string): Promise<AgentMailboxSnapshot>;
}

interface AgentMailboxStorePayload {
  readonly version: 1;
  readonly sessions: readonly AgentMailboxSession[];
  readonly deliveries: readonly AgentMailboxDelivery[];
}

export class InMemoryAgentMailboxStore implements AgentMailboxStore {
  private readonly sessions = new Map<string, AgentMailboxSession>();
  private readonly deliveries = new Map<string, AgentMailboxDelivery>();

  async saveSession(input: CreateAgentMailboxSessionInput | AgentMailboxSession): Promise<AgentMailboxSession> {
    const session = normalizeAgentMailboxSession(input);
    const current = this.sessions.get(session.id);
    if (current !== undefined) {
      assertAgentMailboxSessionIdentity(current, session);
      return current;
    }
    this.sessions.set(session.id, session);
    return session;
  }

  async getSession(id: string): Promise<AgentMailboxSession | undefined> {
    return this.sessions.get(id);
  }

  async listSessions(filter?: AgentMailboxSessionFilter): Promise<AgentMailboxSession[]> {
    return filterAgentMailboxSessions(Array.from(this.sessions.values()), filter);
  }

  async closeSession(id: string, options: AgentMailboxCloseOptions = {}): Promise<AgentMailboxSession> {
    const current = this.requireSession(id);
    assertCloseAllowedByPolicy(current, options, Array.from(this.deliveries.values()));
    const updated = closeAgentMailboxSession(current, options);
    this.sessions.set(id, updated);
    return updated;
  }

  async appendDelivery(input: CreateAgentMailboxDeliveryInput | AgentMailboxDelivery): Promise<AgentMailboxDelivery> {
    const sessionId = isAgentMailboxDelivery(input) ? input.sessionId : input.sessionId;
    assertAgentMailboxSessionAcceptsDeliveries(this.requireSession(sessionId));
    const delivery = normalizeAgentMailboxDelivery(withDeliverySequence(input, nextDeliverySequence(this.deliveriesForSession(sessionId))));
    const current = this.deliveries.get(delivery.id);
    if (current !== undefined) {
      assertAgentMailboxDeliveryIdentity(current, delivery);
      return current;
    }
    assertAgentMailboxPolicyAdmitsDelivery(this.requireSession(sessionId), delivery, this.deliveriesForSession(sessionId));
    this.deliveries.set(delivery.id, delivery);
    this.touchSession(sessionId, delivery.updatedAt);
    return delivery;
  }

  async getDelivery(id: string): Promise<AgentMailboxDelivery | undefined> {
    return this.deliveries.get(id);
  }

  async listDeliveries(filter?: AgentMailboxDeliveryFilter): Promise<AgentMailboxDelivery[]> {
    return filterAgentMailboxDeliveries(Array.from(this.deliveries.values()), filter);
  }

  async claimNextDelivery(
    filter: AgentMailboxDeliveryFilter,
    claimer: AgentReference | AgentEndpoint,
    options: AgentMailboxClaimOptions = {}
  ): Promise<AgentMailboxDelivery | undefined> {
    const { claimed, changed } = claimNextFromStore(this.sessions, this.deliveries.values(), filter, claimer, options);
    for (const delivery of changed) {
      this.deliveries.set(delivery.id, delivery);
      this.touchSession(delivery.sessionId, delivery.updatedAt);
    }
    return claimed;
  }

  async acknowledgeDelivery(
    id: string,
    acknowledgement: CreateAgentMailboxAcknowledgementInput,
    options: AgentMailboxAcknowledgementGuardOptions = {}
  ): Promise<AgentMailboxDelivery> {
    const current = this.requireDelivery(id);
    assertAgentMailboxAcknowledgementAuthorized(current, acknowledgement, options);
    const acknowledged = acknowledgeAgentMailboxDelivery(
      options.takeover === undefined ? current : applyAgentMailboxClaimTakeover(current, acknowledgement, options.takeover),
      acknowledgement
    );
    this.deliveries.set(id, acknowledged);
    this.touchSession(acknowledged.sessionId, acknowledged.updatedAt);
    return acknowledged;
  }

  async snapshot(sessionId: string): Promise<AgentMailboxSnapshot> {
    const session = this.requireSession(sessionId);
    return createAgentMailboxSnapshot(session, this.deliveriesForSession(sessionId));
  }

  private requireSession(id: string): AgentMailboxSession {
    const session = this.sessions.get(id);
    if (session === undefined) {
      throw new Error(`Agent mailbox session not found: ${id}`);
    }
    return session;
  }

  private requireDelivery(id: string): AgentMailboxDelivery {
    const delivery = this.deliveries.get(id);
    if (delivery === undefined) {
      throw new Error(`Agent mailbox delivery not found: ${id}`);
    }
    return delivery;
  }

  private deliveriesForSession(sessionId: string): AgentMailboxDelivery[] {
    return filterAgentMailboxDeliveries(Array.from(this.deliveries.values()), { sessionId });
  }

  private touchSession(sessionId: string, updatedAt: string): void {
    const current = this.requireSession(sessionId);
    this.sessions.set(sessionId, { ...current, updatedAt });
  }
}

export class FileAgentMailboxStore implements AgentMailboxStore {
  private static readonly codec: MailboxCodec = {
    isSession: isAgentMailboxSession,
    isDelivery: isAgentMailboxDelivery,
    normalizeSession: normalizeAgentMailboxSession,
    normalizeDelivery: normalizeAgentMailboxDelivery,
    assertSessionIdentity: assertAgentMailboxSessionIdentity,
    assertDeliveryIdentity: assertAgentMailboxDeliveryIdentity,
    sessionToJson: agentMailboxSessionToJson,
    deliveryToJson: agentMailboxDeliveryToJson,
    encodeSnapshot(sessions, deliveries, walEpoch): MailboxStoreSnapshotPayload {
      const payload: AgentMailboxStorePayload = {
        version: 1,
        sessions: sortedAgentMailboxSessions(sessions).map(agentMailboxSessionToJson),
        deliveries: sortedAgentMailboxDeliveries(deliveries).map(agentMailboxDeliveryToJson)
      };
      return walEpoch !== undefined ? { ...payload, walEpoch } : payload;
    },
    filterDeliveries: filterAgentMailboxDeliveries,
    isClaimable: isClaimableAgentMailboxDelivery,
    claimDelivery: claimAgentMailboxDelivery,
    claimOptionsWithPolicy: agentMailboxClaimOptionsWithPolicy,
    isAttemptsExhausted: agentMailboxDeliveryAttemptsExhausted,
    deadLetterDelivery: deadLetterAgentMailboxDelivery
  };

  constructor(private readonly filePath: string) {}

  async saveSession(input: CreateAgentMailboxSessionInput | AgentMailboxSession): Promise<AgentMailboxSession> {
    return this.withLockedState(async (state) => {
      const session = normalizeAgentMailboxSession(input);
      const current = state.sessions.get(session.id);
      if (current !== undefined) {
        assertAgentMailboxSessionIdentity(current, session);
        return current;
      }
      await persistMailboxMutations(this.filePath, state, { sessions: [session] }, FileAgentMailboxStore.codec);
      return session;
    });
  }

  async getSession(id: string): Promise<AgentMailboxSession | undefined> {
    const view = await this.readState();
    return view.sessions.get(id);
  }

  async listSessions(filter?: AgentMailboxSessionFilter): Promise<AgentMailboxSession[]> {
    const view = await this.readState();
    return filterAgentMailboxSessions(Array.from(view.sessions.values()), filter);
  }

  async closeSession(id: string, options: AgentMailboxCloseOptions = {}): Promise<AgentMailboxSession> {
    return this.withLockedState(async (state) => {
      const current = this.requireSession(state, id);
      const targetStatus = ownField(options, "status") ?? "closed";
      const policyDeliveries = current.policy?.requireAcknowledgement === true
        ? sessionActiveDeliveriesFromState(state, id)
        : [];
      assertAgentMailboxSessionMayClose(
        current,
        targetStatus,
        policyDeliveries,
        options.updatedAt ?? new Date().toISOString(),
        state.supersededIds
      );
      const updated = closeAgentMailboxSession(current, options);
      await persistMailboxMutations(this.filePath, state, { sessions: [updated] }, FileAgentMailboxStore.codec);
      return updated;
    });
  }

  async appendDelivery(input: CreateAgentMailboxDeliveryInput | AgentMailboxDelivery): Promise<AgentMailboxDelivery> {
    return this.withLockedState(async (state) => {
      const sessionId = input.sessionId;
      const session = this.requireSession(state, sessionId);
      assertAgentMailboxSessionAcceptsDeliveries(session);
      const nextSequence = (state.sessionMaxSeq.get(sessionId) ?? 0) + 1;
      const delivery = normalizeAgentMailboxDelivery(withDeliverySequence(input, nextSequence));
      const current = state.deliveries.get(delivery.id);
      if (current !== undefined) {
        assertAgentMailboxDeliveryIdentity(current, delivery);
        return current;
      }
      const policyDeliveries = session.policy !== undefined ? sessionActiveDeliveriesFromState(state, sessionId) : [];
      assertAgentMailboxPolicyAdmitsDelivery(session, delivery, policyDeliveries);
      await persistMailboxMutations(
        this.filePath,
        state,
        { sessionTouches: [[sessionId, delivery.updatedAt]], deliveries: [delivery] },
        FileAgentMailboxStore.codec
      );
      return delivery;
    });
  }

  async getDelivery(id: string): Promise<AgentMailboxDelivery | undefined> {
    const view = await this.readState();
    return view.deliveries.get(id);
  }

  async listDeliveries(filter?: AgentMailboxDeliveryFilter): Promise<AgentMailboxDelivery[]> {
    const view = await this.readState();
    const sessionId = filter !== undefined ? ownField(filter, "sessionId") : undefined;
    const candidates = sessionId !== undefined
      ? sessionDeliveriesFromState(view, sessionId) : Array.from(view.deliveries.values());
    return filterAgentMailboxDeliveries(candidates, filter);
  }

  async claimNextDelivery(
    filter: AgentMailboxDeliveryFilter,
    claimer: AgentReference | AgentEndpoint,
    options: AgentMailboxClaimOptions = {}
  ): Promise<AgentMailboxDelivery | undefined> {
    return this.withLockedState(async (state) => {
      const { claimed, changed } = claimNextFromMailboxState(state, filter, claimer, options, FileAgentMailboxStore.codec);
      if (changed.length === 0) {
        return undefined;
      }
      const touched = new Map<string, string>();
      for (const delivery of changed) {
        this.requireSession(state, delivery.sessionId);
        touched.set(delivery.sessionId, delivery.updatedAt);
      }
      await persistMailboxMutations(
        this.filePath,
        state,
        { sessionTouches: Array.from(touched.entries()), deliveries: changed },
        FileAgentMailboxStore.codec
      );
      return claimed;
    });
  }

  async acknowledgeDelivery(
    id: string,
    acknowledgement: CreateAgentMailboxAcknowledgementInput,
    options: AgentMailboxAcknowledgementGuardOptions = {}
  ): Promise<AgentMailboxDelivery> {
    return this.withLockedState(async (state) => {
      const current = this.requireDelivery(state, id);
      assertAgentMailboxAcknowledgementAuthorized(current, acknowledgement, options);
      const acknowledged = acknowledgeAgentMailboxDelivery(
        options.takeover === undefined ? current : applyAgentMailboxClaimTakeover(current, acknowledgement, options.takeover),
        acknowledgement
      );
      this.requireSession(state, acknowledged.sessionId);
      await persistMailboxMutations(
        this.filePath,
        state,
        { sessionTouches: [[acknowledged.sessionId, acknowledged.updatedAt]], deliveries: [acknowledged] },
        FileAgentMailboxStore.codec
      );
      return acknowledged;
    });
  }

  async snapshot(sessionId: string): Promise<AgentMailboxSnapshot> {
    const view = await this.readState();
    return createAgentMailboxSnapshot(this.requireSession(view, sessionId), sessionDeliveriesFromState(view, sessionId));
  }

  /** Synchronize incremental WAL state for read-only callers. */
  private async readState(): Promise<MailboxFileState> {
    return syncMailboxForRead(this.filePath, FileAgentMailboxStore.codec);
  }

  /** Serialize state sync and persistence under the cross-process file lock. */
  private async withLockedState<T>(fn: (state: MailboxFileState) => Promise<T>): Promise<T> {
    return withFileStoreLock(this.filePath, "agent mailbox store", async () => {
      const state = getMailboxCacheState(this.filePath);
      state.writeInFlight = true;
      try {
        await syncMailboxForWrite(this.filePath, FileAgentMailboxStore.codec);
        return await fn(state);
      } finally {
        state.writeInFlight = false;
      }
    });
  }

  private requireSession(state: MailboxFileState, id: string): AgentMailboxSession {
    const session = state.sessions.get(id);
    if (session === undefined) {
      throw new Error(`Agent mailbox session not found: ${id}`);
    }
    return session;
  }

  private requireDelivery(state: MailboxFileState, id: string): AgentMailboxDelivery {
    const delivery = state.deliveries.get(id);
    if (delivery === undefined) {
      throw new Error(`Agent mailbox delivery not found: ${id}`);
    }
    return delivery;
  }
}

export function createAgentMailboxSession(input: CreateAgentMailboxSessionInput): AgentMailboxSession {
  const createdAt = input.createdAt ?? new Date().toISOString();
  const participants = normalizeParticipants(input.participants);
  if (participants.length === 0) {
    throw new Error("Agent mailbox session requires at least one participant.");
  }
  if (input.policy !== undefined) {
    assertValidAgentMailboxSessionPolicy(input.policy);
  }
  const identity = cleanObject({
    objective: requiredText(input.objective, "objective"),
    conversationId: optionalText(input.conversationId),
    taskId: optionalText(input.taskId),
    traceId: optionalText(input.traceId),
    participants,
    policy: input.policy,
    createdAt
  });
  const fingerprint = stableFingerprint(identity);
  return cleanObject({
    protocol: OMEGA_AGENT_MAILBOX_SESSION_PROTOCOL,
    id: optionalText(input.id) ?? `ambs-${fingerprint.slice(0, 16)}`,
    fingerprint,
    status: input.status ?? "open",
    objective: requiredText(input.objective, "objective"),
    createdAt,
    updatedAt: input.updatedAt ?? createdAt,
    conversationId: optionalText(input.conversationId),
    taskId: optionalText(input.taskId),
    traceId: optionalText(input.traceId),
    participants,
    policy: input.policy !== undefined ? normalizeAgentMailboxSessionPolicy(input.policy) : undefined,
    evidenceRefs: uniqueStrings(input.evidenceRefs ?? []),
    metadata: input.metadata
  }) as AgentMailboxSession;
}

export function createAgentMailboxDelivery(input: CreateAgentMailboxDeliveryInput): AgentMailboxDelivery {
  const createdAt = input.createdAt ?? new Date().toISOString();
  const message = normalizeAgentMessage(input.message);
  const sequence = Math.max(1, Math.floor(input.sequence ?? 1));
  const identity = cleanObject({
    sessionId: requiredText(input.sessionId, "sessionId"),
    sequence,
    message: agentMessageToJson(message),
    createdAt,
    parentDeliveryId: optionalText(input.parentDeliveryId),
    threadId: optionalText(input.threadId),
    availableAt: optionalText(input.availableAt),
    expiresAt: optionalText(input.expiresAt),
    requiresAck: input.requiresAck ?? true,
    expectedResponseBy: optionalText(input.expectedResponseBy)
  });
  const fingerprint = stableFingerprint(identity);
  return cleanObject({
    protocol: OMEGA_AGENT_MAILBOX_DELIVERY_PROTOCOL,
    id: optionalText(input.id) ?? `ambd-${fingerprint.slice(0, 16)}`,
    fingerprint,
    sessionId: requiredText(input.sessionId, "sessionId"),
    sequence,
    status: input.status ?? "queued",
    message,
    createdAt,
    updatedAt: input.updatedAt ?? createdAt,
    availableAt: optionalText(input.availableAt),
    expiresAt: optionalText(input.expiresAt),
    parentDeliveryId: optionalText(input.parentDeliveryId),
    threadId: optionalText(input.threadId),
    requiresAck: input.requiresAck ?? true,
    expectedResponseBy: optionalText(input.expectedResponseBy),
    attempts: Math.max(0, Math.floor(input.attempts ?? 0)),
    claimedBy: input.claimedBy !== undefined ? agentReference(input.claimedBy) : undefined,
    claimedAt: optionalText(input.claimedAt),
    claimExpiresAt: optionalText(input.claimExpiresAt),
    acknowledgement: input.acknowledgement !== undefined ? normalizeAgentMailboxAcknowledgement(input.acknowledgement) : undefined,
    evidenceRefs: uniqueStrings(input.evidenceRefs ?? []),
    metadata: input.metadata
  }) as AgentMailboxDelivery;
}

export function agentMailboxSessionToJson(session: AgentMailboxSession): AgentMailboxSession {
  return cleanObject({
    protocol: session.protocol,
    id: session.id,
    fingerprint: session.fingerprint,
    status: session.status,
    objective: session.objective,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    conversationId: session.conversationId,
    taskId: session.taskId,
    traceId: session.traceId,
    participants: session.participants.map(agentMailboxParticipantToJson),
    policy: session.policy !== undefined ? normalizeAgentMailboxSessionPolicy(session.policy) : undefined,
    evidenceRefs: [...session.evidenceRefs],
    metadata: session.metadata
  }) as AgentMailboxSession;
}

export function agentMailboxDeliveryToJson(delivery: AgentMailboxDelivery): AgentMailboxDelivery {
  return cleanObject({
    protocol: delivery.protocol,
    id: delivery.id,
    fingerprint: delivery.fingerprint,
    sessionId: delivery.sessionId,
    sequence: delivery.sequence,
    status: delivery.status,
    message: agentMessageToJson(delivery.message),
    createdAt: delivery.createdAt,
    updatedAt: delivery.updatedAt,
    availableAt: delivery.availableAt,
    expiresAt: delivery.expiresAt,
    parentDeliveryId: delivery.parentDeliveryId,
    threadId: delivery.threadId,
    requiresAck: delivery.requiresAck,
    expectedResponseBy: delivery.expectedResponseBy,
    attempts: delivery.attempts,
    claimedBy: delivery.claimedBy,
    claimedAt: delivery.claimedAt,
    claimExpiresAt: delivery.claimExpiresAt,
    acknowledgement: delivery.acknowledgement !== undefined ? agentMailboxAcknowledgementToJson(delivery.acknowledgement) : undefined,
    evidenceRefs: [...delivery.evidenceRefs],
    metadata: delivery.metadata
  }) as AgentMailboxDelivery;
}

export function agentMailboxSnapshotToJson(snapshot: AgentMailboxSnapshot): AgentMailboxSnapshot {
  return cleanObject({
    protocol: snapshot.protocol,
    id: snapshot.id,
    generatedAt: snapshot.generatedAt,
    session: agentMailboxSessionToJson(snapshot.session),
    summary: snapshot.summary,
    deliveries: snapshot.deliveries.map(agentMailboxDeliveryToJson),
    metadata: snapshot.metadata
  }) as AgentMailboxSnapshot;
}

export function summarizeAgentMailboxSession(
  session: AgentMailboxSession,
  deliveries: readonly AgentMailboxDelivery[] = []
): AgentMailboxSessionSummary {
  const ownDeliveries = deliveries.filter((delivery) => delivery.sessionId === session.id);
  return {
    id: session.id,
    status: session.status,
    objective: session.objective,
    participantCount: session.participants.length,
    roles: uniqueStrings(session.participants.map((participant) => participant.role)) as AgentMailboxParticipantRole[],
    deliveryCount: ownDeliveries.length,
    pendingCount: ownDeliveries.filter((delivery) => delivery.status === "queued").length,
    claimedCount: ownDeliveries.filter((delivery) => delivery.status === "claimed").length,
    blockedCount: ownDeliveries.filter((delivery) => delivery.status === "blocked").length,
    failedCount: ownDeliveries.filter((delivery) => delivery.status === "failed").length,
    acknowledgedCount: ownDeliveries.filter((delivery) => delivery.status === "acknowledged").length,
    lastSequence: ownDeliveries.reduce((max, delivery) => Math.max(max, delivery.sequence), 0),
    updatedAt: session.updatedAt
  };
}

export function summarizeAgentMailboxDelivery(delivery: AgentMailboxDelivery, now = new Date().toISOString()): AgentMailboxDeliverySummary {
  return {
    id: delivery.id,
    sessionId: delivery.sessionId,
    sequence: delivery.sequence,
    status: delivery.status,
    intent: delivery.message.intent,
    fromId: delivery.message.from.id,
    toId: delivery.message.to.id,
    contentSummary: delivery.message.contentSummary ?? "",
    requiresAck: delivery.requiresAck,
    attempts: delivery.attempts,
    claimExpired: delivery.status === "claimed" && isIsoAtOrBefore(delivery.claimExpiresAt, now),
    updatedAt: delivery.updatedAt
  };
}

export function filterAgentMailboxSessions(
  sessions: readonly AgentMailboxSession[],
  filter: AgentMailboxSessionFilter = {}
): AgentMailboxSession[] {
  const filtered = sortedAgentMailboxSessions(sessions).filter((session) => {
    if (filter.status !== undefined && session.status !== filter.status) return false;
    if (filter.conversationId !== undefined && session.conversationId !== filter.conversationId) return false;
    if (filter.taskId !== undefined && session.taskId !== filter.taskId) return false;
    if (filter.traceId !== undefined && session.traceId !== filter.traceId) return false;
    if (filter.participantId !== undefined && !session.participants.some((participant) => participant.endpoint.id === filter.participantId)) return false;
    if (filter.role !== undefined && !session.participants.some((participant) => participant.role === filter.role)) return false;
    return true;
  });
  return applyLimit(filtered, filter.limit);
}

export function filterAgentMailboxDeliveries(
  deliveries: readonly AgentMailboxDelivery[],
  filter: AgentMailboxDeliveryFilter = {}
): AgentMailboxDelivery[] {
  const now = filter.now ?? new Date().toISOString();
  const statuses = uniqueStrings([...(filter.statuses ?? []), ...(filter.status !== undefined ? [filter.status] : [])]);
  const filtered = sortedAgentMailboxDeliveries(deliveries).filter((delivery) => {
    if (filter.sessionId !== undefined && delivery.sessionId !== filter.sessionId) return false;
    if (statuses.length > 0 && !statuses.includes(delivery.status)) return false;
    if (filter.fromId !== undefined && delivery.message.from.id !== filter.fromId) return false;
    if (filter.toId !== undefined && delivery.message.to.id !== filter.toId) return false;
    if (filter.participantId !== undefined && delivery.message.from.id !== filter.participantId && delivery.message.to.id !== filter.participantId) return false;
    if (filter.claimedById !== undefined && delivery.claimedBy?.id !== filter.claimedById) return false;
    if (filter.intent !== undefined && delivery.message.intent !== filter.intent) return false;
    if (filter.taskId !== undefined && delivery.message.taskId !== filter.taskId) return false;
    if (filter.conversationId !== undefined && delivery.message.conversationId !== filter.conversationId) return false;
    if (filter.threadId !== undefined && delivery.threadId !== filter.threadId) return false;
    if (filter.availableOnly === true && !isAgentMailboxDeliveryAvailable(delivery, now)) return false;
    if (filter.includeExpired !== true && delivery.expiresAt !== undefined && isIsoAtOrBefore(delivery.expiresAt, now)) return false;
    return true;
  });
  return applyLimit(filtered, filter.limit);
}

/**
 * Ids of deliveries that worker recovery re-delivered as a copy (`applyOmegaWorkerRecoveryPlan`
 * writes `metadata.recoveryRedeliveredFrom` on the copy). `claimNextDelivery` never hands such an
 * original out again, even when its claim has expired: the copy carries the work. The original is
 * kept unchanged for the audit trail and can still be acknowledged.
 */
export function supersededAgentMailboxDeliveryIds(deliveries: Iterable<AgentMailboxDelivery>): Set<string> {
  const superseded = new Set<string>();
  for (const delivery of deliveries) {
    const from = delivery.metadata?.recoveryRedeliveredFrom;
    if (typeof from === "string" && delivery.parentDeliveryId === from) superseded.add(from);
  }
  return superseded;
}

export function isClaimableAgentMailboxDelivery(delivery: AgentMailboxDelivery, now = new Date().toISOString()): boolean {
  if (!isAgentMailboxDeliveryAvailable(delivery, now)) {
    return false;
  }
  if (delivery.status === "queued") {
    return true;
  }
  return delivery.status === "claimed" && isIsoAtOrBefore(delivery.claimExpiresAt, now);
}

export function claimAgentMailboxDelivery(
  delivery: AgentMailboxDelivery,
  claimer: AgentReference | AgentEndpoint,
  options: AgentMailboxClaimOptions = {}
): AgentMailboxDelivery {
  const now = options.now ?? new Date().toISOString();
  const leaseMs = Math.max(1, Math.floor(options.leaseMs ?? DEFAULT_AGENT_MAILBOX_CLAIM_LEASE_MS));
  return cleanObject({
    ...delivery,
    status: "claimed",
    updatedAt: now,
    attempts: delivery.attempts + 1,
    claimedBy: agentReference(claimer),
    claimedAt: now,
    claimExpiresAt: new Date(Date.parse(now) + leaseMs).toISOString(),
    metadata: mergeMetadata(delivery.metadata, options.metadata)
  }) as AgentMailboxDelivery;
}

export function acknowledgeAgentMailboxDelivery(
  delivery: AgentMailboxDelivery,
  acknowledgement: CreateAgentMailboxAcknowledgementInput
): AgentMailboxDelivery {
  const ack = normalizeAgentMailboxAcknowledgement(acknowledgement);
  return cleanObject({
    ...delivery,
    status: deliveryStatusFromAcknowledgement(ack.status),
    updatedAt: ack.at,
    acknowledgement: ack,
    evidenceRefs: uniqueStrings([...delivery.evidenceRefs, ...ack.evidenceRefs, ...ack.artifactRefs])
  }) as AgentMailboxDelivery;
}

export function createAgentMailboxSnapshot(
  session: AgentMailboxSession,
  deliveries: readonly AgentMailboxDelivery[],
  options: { readonly generatedAt?: string; readonly metadata?: JsonObject } = {}
): AgentMailboxSnapshot {
  const ownDeliveries = filterAgentMailboxDeliveries(deliveries, { sessionId: session.id, includeExpired: true });
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const snapshotId = `ambsnp-${stableFingerprint({ sessionId: session.id, generatedAt, deliveries: ownDeliveries.map((delivery) => delivery.id) }).slice(0, 16)}`;
  return cleanObject({
    protocol: OMEGA_AGENT_MAILBOX_SNAPSHOT_PROTOCOL,
    id: snapshotId,
    generatedAt,
    session,
    summary: summarizeAgentMailboxSession(session, ownDeliveries),
    deliveries: ownDeliveries,
    metadata: options.metadata
  }) as AgentMailboxSnapshot;
}

export function agentMailboxDeliveryToInteractionEvent(delivery: AgentMailboxDelivery): AgentInteractionEvent {
  return createAgentInteractionEvent("agent.message.sent", {
    id: `interaction_${delivery.id}`,
    timestamp: delivery.message.timestamp,
    message: delivery.message,
    metadata: cleanObject({
      mailboxProtocol: delivery.protocol,
      mailboxSessionId: delivery.sessionId,
      mailboxDeliveryId: delivery.id,
      mailboxSequence: delivery.sequence,
      mailboxStatus: delivery.status,
      parentDeliveryId: delivery.parentDeliveryId,
      threadId: delivery.threadId
    }) as JsonObject
  });
}

export function agentMailboxDeliveryInteractionEventToJson(delivery: AgentMailboxDelivery): JsonObject {
  return agentInteractionEventToJson(agentMailboxDeliveryToInteractionEvent(delivery));
}

export function isAgentMailboxSession(value: unknown): value is AgentMailboxSession {
  return isJsonObject(value)
    && value.protocol === OMEGA_AGENT_MAILBOX_SESSION_PROTOCOL
    && typeof value.id === "string"
    && typeof value.fingerprint === "string"
    && isAgentMailboxSessionStatus(value.status)
    && typeof value.objective === "string"
    && typeof value.createdAt === "string"
    && typeof value.updatedAt === "string"
    && (value.conversationId === undefined || typeof value.conversationId === "string")
    && (value.taskId === undefined || typeof value.taskId === "string")
    && (value.traceId === undefined || typeof value.traceId === "string")
    && Array.isArray(value.participants)
    && value.participants.every(isAgentMailboxParticipant)
    && (value.policy === undefined || isJsonObject(value.policy))
    && Array.isArray(value.evidenceRefs)
    && value.evidenceRefs.every((ref) => typeof ref === "string")
    && (value.metadata === undefined || isJsonObject(value.metadata));
}

export function isAgentMailboxDelivery(value: unknown): value is AgentMailboxDelivery {
  return isJsonObject(value)
    && value.protocol === OMEGA_AGENT_MAILBOX_DELIVERY_PROTOCOL
    && typeof value.id === "string"
    && typeof value.fingerprint === "string"
    && typeof value.sessionId === "string"
    && typeof value.sequence === "number"
    && isAgentMailboxDeliveryStatus(value.status)
    && isAgentMessage(value.message)
    && typeof value.createdAt === "string"
    && typeof value.updatedAt === "string"
    && (value.availableAt === undefined || typeof value.availableAt === "string")
    && (value.expiresAt === undefined || typeof value.expiresAt === "string")
    && (value.parentDeliveryId === undefined || typeof value.parentDeliveryId === "string")
    && (value.threadId === undefined || typeof value.threadId === "string")
    && typeof value.requiresAck === "boolean"
    && (value.expectedResponseBy === undefined || typeof value.expectedResponseBy === "string")
    && typeof value.attempts === "number"
    && (value.claimedBy === undefined || isAgentReference(value.claimedBy))
    && (value.claimedAt === undefined || typeof value.claimedAt === "string")
    && (value.claimExpiresAt === undefined || typeof value.claimExpiresAt === "string")
    && (value.acknowledgement === undefined || isAgentMailboxAcknowledgement(value.acknowledgement))
    && Array.isArray(value.evidenceRefs)
    && value.evidenceRefs.every((ref) => typeof ref === "string")
    && (value.metadata === undefined || isJsonObject(value.metadata));
}

function normalizeAgentMailboxSession(input: CreateAgentMailboxSessionInput | AgentMailboxSession): AgentMailboxSession {
  if (isAgentMailboxSession(input)) {
    const session = agentMailboxSessionToJson(input);
    if (session.fingerprint !== agentMailboxSessionFingerprint(session)) {
      throw new Error(`Agent mailbox session fingerprint mismatch for ${session.id}.`);
    }
    return assertStoredAgentMailboxSessionPolicy(session);
  }
  return createAgentMailboxSession(input);
}

function normalizeAgentMailboxDelivery(input: CreateAgentMailboxDeliveryInput | AgentMailboxDelivery): AgentMailboxDelivery {
  if (isAgentMailboxDelivery(input)) {
    const delivery = agentMailboxDeliveryToJson(input);
    if (delivery.fingerprint !== agentMailboxDeliveryFingerprint(delivery)) {
      throw new Error(`Agent mailbox delivery fingerprint mismatch for ${delivery.id}.`);
    }
    return delivery;
  }
  return createAgentMailboxDelivery(input);
}

function normalizeAgentMessage(input: AgentMessage | CreateAgentMessageInput): AgentMessage {
  if (isAgentMessage(input)) {
    return createAgentMessage({
      ...input,
      id: input.id,
      timestamp: input.timestamp
    });
  }
  return createAgentMessage(input);
}

function normalizeAgentMailboxAcknowledgement(input: AgentMailboxAcknowledgement | CreateAgentMailboxAcknowledgementInput): AgentMailboxAcknowledgement {
  if (isAgentMailboxAcknowledgement(input)) {
    return agentMailboxAcknowledgementToJson(input);
  }
  return cleanObject({
    status: input.status,
    by: agentReference(input.by),
    at: input.at ?? new Date().toISOString(),
    summary: optionalText(input.summary),
    evidenceRefs: uniqueStrings(input.evidenceRefs ?? []),
    artifactRefs: uniqueStrings(input.artifactRefs ?? []),
    metadata: input.metadata
  }) as AgentMailboxAcknowledgement;
}

function normalizeAgentMailboxSessionPolicy(policy: AgentMailboxSessionPolicy): AgentMailboxSessionPolicy {
  return cleanObject({
    maxPendingDeliveries: policy.maxPendingDeliveries,
    requireAcknowledgement: policy.requireAcknowledgement,
    defaultClaimLeaseMs: policy.defaultClaimLeaseMs,
    maxDeliveryAttempts: policy.maxDeliveryAttempts,
    allowedIntentKinds: policy.allowedIntentKinds !== undefined ? [...policy.allowedIntentKinds] : undefined,
    metadata: policy.metadata
  }) as AgentMailboxSessionPolicy;
}

function normalizeParticipants(participants: readonly CreateAgentMailboxParticipantInput[]): AgentMailboxParticipant[] {
  const byId = new Map<string, AgentMailboxParticipant>();
  for (const participant of participants) {
    const normalized = cleanObject({
      endpoint: agentReference(participant.endpoint),
      role: participant.role,
      required: participant.required,
      capabilities: participant.capabilities !== undefined ? [...participant.capabilities] : undefined,
      metadata: participant.metadata
    }) as AgentMailboxParticipant;
    const existing = byId.get(normalized.endpoint.id);
    if (existing === undefined) {
      byId.set(normalized.endpoint.id, normalized);
    }
  }
  return Array.from(byId.values()).sort((left, right) => left.endpoint.id.localeCompare(right.endpoint.id));
}

function agentMailboxParticipantToJson(participant: AgentMailboxParticipant): AgentMailboxParticipant {
  return cleanObject({
    endpoint: agentReference(participant.endpoint),
    role: participant.role,
    required: participant.required,
    capabilities: participant.capabilities !== undefined ? [...participant.capabilities] : undefined,
    metadata: participant.metadata
  }) as AgentMailboxParticipant;
}

function agentMailboxAcknowledgementToJson(acknowledgement: AgentMailboxAcknowledgement): AgentMailboxAcknowledgement {
  return cleanObject({
    status: acknowledgement.status,
    by: agentReference(acknowledgement.by),
    at: acknowledgement.at,
    summary: acknowledgement.summary,
    evidenceRefs: [...acknowledgement.evidenceRefs],
    artifactRefs: [...acknowledgement.artifactRefs],
    metadata: acknowledgement.metadata
  }) as AgentMailboxAcknowledgement;
}

/**
 * One claim over a store's records, under each session's policy: the first claimable, unsuperseded delivery
 * matching `filter` that still has attempts left is claimed (its lease defaulting to the session's
 * `defaultClaimLeaseMs`); each claimable delivery before it that has used its `maxDeliveryAttempts` is
 * dead-lettered instead. `changed` lists every record to write back, the claimed one last.
 */
function claimNextFromStore(
  sessions: ReadonlyMap<string, AgentMailboxSession>,
  deliveries: Iterable<AgentMailboxDelivery>,
  filter: AgentMailboxDeliveryFilter,
  claimer: AgentReference | AgentEndpoint,
  options: AgentMailboxClaimOptions
): { readonly claimed: AgentMailboxDelivery | undefined; readonly changed: readonly AgentMailboxDelivery[] } {
  const all = Array.from(deliveries);
  const now = options.now ?? new Date().toISOString();
  const superseded = supersededAgentMailboxDeliveryIds(all);
  const candidates = filterAgentMailboxDeliveries(all, { ...filter, now, availableOnly: true })
    .filter((delivery) => isClaimableAgentMailboxDelivery(delivery, now) && !superseded.has(delivery.id));
  const changed: AgentMailboxDelivery[] = [];
  for (const candidate of candidates) {
    const session = sessions.get(candidate.sessionId);
    if (agentMailboxDeliveryAttemptsExhausted(session, candidate)) {
      changed.push(deadLetterAgentMailboxDelivery(candidate, session!.policy!.maxDeliveryAttempts!, now));
      continue;
    }
    const claimed = claimAgentMailboxDelivery(candidate, claimer, agentMailboxClaimOptionsWithPolicy(session, { ...options, now }));
    changed.push(claimed);
    return { claimed, changed };
  }
  return { claimed: undefined, changed };
}

function assertCloseAllowedByPolicy(
  session: AgentMailboxSession,
  options: AgentMailboxCloseOptions,
  deliveries: readonly AgentMailboxDelivery[]
): void {
  assertAgentMailboxSessionMayClose(
    session,
    ownField(options, "status") ?? "closed",
    deliveries.filter((delivery) => delivery.sessionId === session.id),
    options.updatedAt ?? new Date().toISOString(),
    supersededAgentMailboxDeliveryIds(deliveries)
  );
}

function closeAgentMailboxSession(session: AgentMailboxSession, options: AgentMailboxCloseOptions): AgentMailboxSession {
  const updatedAt = options.updatedAt ?? new Date().toISOString();
  return cleanObject({
    ...session,
    status: options.status ?? "closed",
    updatedAt,
    evidenceRefs: uniqueStrings([...session.evidenceRefs, ...(options.evidenceRefs ?? [])]),
    metadata: mergeMetadata(session.metadata, options.metadata)
  }) as AgentMailboxSession;
}

function withDeliverySequence(
  input: CreateAgentMailboxDeliveryInput | AgentMailboxDelivery,
  sequence: number
): CreateAgentMailboxDeliveryInput | AgentMailboxDelivery {
  if (isAgentMailboxDelivery(input)) {
    return input;
  }
  if (input.sequence !== undefined) {
    return input;
  }
  return { ...input, sequence };
}

function nextDeliverySequence(deliveries: readonly AgentMailboxDelivery[]): number {
  return deliveries.reduce((max, delivery) => Math.max(max, delivery.sequence), 0) + 1;
}

function isAgentMailboxDeliveryAvailable(delivery: AgentMailboxDelivery, now: string): boolean {
  if (delivery.availableAt !== undefined && !isIsoAtOrBefore(delivery.availableAt, now)) {
    return false;
  }
  if (delivery.expiresAt !== undefined && isIsoAtOrBefore(delivery.expiresAt, now)) {
    return false;
  }
  return delivery.status === "queued" || delivery.status === "claimed";
}

function deliveryStatusFromAcknowledgement(status: AgentMailboxAcknowledgementStatus): AgentMailboxDeliveryStatus {
  if (status === "blocked") return "blocked";
  if (status === "failed") return "failed";
  if (status === "declined") return "cancelled";
  return "acknowledged";
}

function agentMailboxSessionFingerprint(session: AgentMailboxSession): string {
  return stableFingerprint(cleanObject({
    objective: session.objective,
    conversationId: session.conversationId,
    taskId: session.taskId,
    traceId: session.traceId,
    participants: session.participants.map(agentMailboxParticipantToJson),
    policy: session.policy,
    createdAt: session.createdAt
  }));
}

function agentMailboxDeliveryFingerprint(delivery: AgentMailboxDelivery): string {
  return stableFingerprint(cleanObject({
    sessionId: delivery.sessionId,
    sequence: delivery.sequence,
    message: agentMessageToJson(delivery.message),
    createdAt: delivery.createdAt,
    parentDeliveryId: delivery.parentDeliveryId,
    threadId: delivery.threadId,
    availableAt: delivery.availableAt,
    expiresAt: delivery.expiresAt,
    requiresAck: delivery.requiresAck,
    expectedResponseBy: delivery.expectedResponseBy
  }));
}

function assertAgentMailboxSessionIdentity(current: AgentMailboxSession, next: AgentMailboxSession): void {
  if (current.fingerprint !== next.fingerprint) {
    throw new Error(`Agent mailbox session identity conflict for ${next.id}: existing fingerprint ${current.fingerprint} differs from ${next.fingerprint}.`);
  }
}

function assertAgentMailboxDeliveryIdentity(current: AgentMailboxDelivery, next: AgentMailboxDelivery): void {
  if (current.fingerprint !== next.fingerprint) {
    throw new Error(`Agent mailbox delivery identity conflict for ${next.id}: existing fingerprint ${current.fingerprint} differs from ${next.fingerprint}.`);
  }
}

function sortedAgentMailboxSessions<T extends AgentMailboxSession>(sessions: readonly T[]): T[] {
  return [...sessions].sort((left, right) => {
    if (left.createdAt !== right.createdAt) return left.createdAt.localeCompare(right.createdAt);
    return left.id.localeCompare(right.id);
  });
}

function sortedAgentMailboxDeliveries<T extends AgentMailboxDelivery>(deliveries: readonly T[]): T[] {
  return [...deliveries].sort((left, right) => {
    if (left.sessionId !== right.sessionId) return left.sessionId.localeCompare(right.sessionId);
    if (left.sequence !== right.sequence) return left.sequence - right.sequence;
    if (left.createdAt !== right.createdAt) return left.createdAt.localeCompare(right.createdAt);
    return left.id.localeCompare(right.id);
  });
}

function applyLimit<T>(records: readonly T[], limit: number | undefined): T[] {
  if (limit === undefined) {
    return [...records];
  }
  const normalized = Math.max(0, Math.floor(limit));
  return normalized === 0 ? [] : [...records].slice(-normalized);
}

function mergeMetadata(base: JsonObject | undefined, next: JsonObject | undefined): JsonObject | undefined {
  if (base === undefined && next === undefined) {
    return undefined;
  }
  return cleanObject({
    ...(base ?? {}),
    ...(next ?? {})
  }) as JsonObject;
}

function stableFingerprint(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (isJsonObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function requiredText(value: string, label: string): string {
  const text = optionalText(value);
  if (text === undefined) {
    throw new Error(`Agent mailbox ${label} is required.`);
  }
  return text;
}

function optionalText(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function isIsoAtOrBefore(value: string | undefined, now: string): boolean {
  if (value === undefined) {
    return false;
  }
  const left = Date.parse(value);
  const right = Date.parse(now);
  return Number.isFinite(left) && Number.isFinite(right) && left <= right;
}

function isAgentMailboxParticipant(value: unknown): value is AgentMailboxParticipant {
  return isJsonObject(value)
    && isAgentReference(value.endpoint)
    && isAgentMailboxParticipantRole(value.role)
    && (value.required === undefined || typeof value.required === "boolean")
    && (value.capabilities === undefined || (Array.isArray(value.capabilities) && value.capabilities.every((capability) => typeof capability === "string")))
    && (value.metadata === undefined || isJsonObject(value.metadata));
}

function isAgentMailboxAcknowledgement(value: unknown): value is AgentMailboxAcknowledgement {
  return isJsonObject(value)
    && isAgentMailboxAcknowledgementStatus(value.status)
    && isAgentReference(value.by)
    && typeof value.at === "string"
    && (value.summary === undefined || typeof value.summary === "string")
    && Array.isArray(value.evidenceRefs)
    && value.evidenceRefs.every((ref) => typeof ref === "string")
    && Array.isArray(value.artifactRefs)
    && value.artifactRefs.every((ref) => typeof ref === "string")
    && (value.metadata === undefined || isJsonObject(value.metadata));
}

function isAgentReference(value: unknown): value is AgentReference {
  return isJsonObject(value)
    && typeof value.id === "string"
    && (value.kind === undefined || typeof value.kind === "string")
    && (value.agentId === undefined || typeof value.agentId === "string")
    && (value.name === undefined || typeof value.name === "string");
}

function isAgentMessage(value: unknown): value is AgentMessage {
  return isJsonObject(value)
    && typeof value.id === "string"
    && (value.conversationId === undefined || typeof value.conversationId === "string")
    && (value.taskId === undefined || typeof value.taskId === "string")
    && isAgentReference(value.from)
    && isAgentReference(value.to)
    && typeof value.intent === "string"
    && "content" in value
    && typeof value.timestamp === "string"
    && (value.contentSummary === undefined || typeof value.contentSummary === "string")
    && (value.metadata === undefined || isJsonObject(value.metadata));
}

function isAgentMailboxSessionStatus(value: unknown): value is AgentMailboxSessionStatus {
  return value === "open" || value === "paused" || value === "closed" || value === "archived";
}

function isAgentMailboxParticipantRole(value: unknown): value is AgentMailboxParticipantRole {
  return value === "main" ||
    value === "worker" ||
    value === "reviewer" ||
    value === "integrator" ||
    value === "observer" ||
    value === "tool" ||
    value === "human" ||
    value === "custom";
}

function isAgentMailboxDeliveryStatus(value: unknown): value is AgentMailboxDeliveryStatus {
  return value === "queued" ||
    value === "claimed" ||
    value === "acknowledged" ||
    value === "blocked" ||
    value === "failed" ||
    value === "cancelled" ||
    value === "expired";
}

function isAgentMailboxAcknowledgementStatus(value: unknown): value is AgentMailboxAcknowledgementStatus {
  return value === "received" || value === "handled" || value === "declined" || value === "blocked" || value === "failed";
}

function cleanObject<T = JsonObject>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)) as unknown as T;
  }
  if (!isJsonObject(value)) {
    return value as T;
  }
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .map(([key, item]) => [key, cleanObject(item)]);
  return Object.fromEntries(entries) as T;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
