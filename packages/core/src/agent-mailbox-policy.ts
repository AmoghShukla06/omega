import type { AgentMessageIntent } from "./agent-communication.js";
import type {
  AgentMailboxClaimOptions,
  AgentMailboxDelivery,
  AgentMailboxSession,
  AgentMailboxSessionPolicy,
  AgentMailboxSessionStatus
} from "./agent-mailbox.js";
import type { AgentEndpoint, AgentReference } from "./agent-communication.js";
import { AgentMailboxGuardError, isTerminalAgentMailboxSessionStatus } from "./agent-mailbox-guards.js";
import type { JsonObject } from "./types.js";

/**
 * Enforcement of an agent mailbox session's `policy` (`AgentMailboxSessionPolicy`).
 *
 * Both built-in stores (`InMemoryAgentMailboxStore`, `FileAgentMailboxStore`) apply these rules; a custom store does not:
 *
 * - `maxPendingDeliveries`: `appendDelivery` refuses a new `queued` delivery while the session already
 *   holds that many queued, unexpired deliveries (`agent_mailbox_pending_limit`).
 * - `allowedIntentKinds`: `appendDelivery` refuses a delivery whose message intent is not listed
 *   (`agent_mailbox_intent_not_allowed`). An empty list admits no delivery.
 * - `defaultClaimLeaseMs`: the lease a claim holds when the claim sets no `leaseMs`.
 * - `maxDeliveryAttempts`: a delivery already claimed that many times is not handed out again; when a
 *   claim finds it claimable (its lease expired), the store dead-letters it: status `failed`, with
 *   `metadata.deadLetter`.
 * - `requireAcknowledgement`: closing or archiving the session is refused while a delivery with
 *   `requiresAck` is still queued or claimed and unexpired (`agent_mailbox_acknowledgements_owed`).
 *   Pausing and reopening are not.
 * - `allowedPeerEdges`: when set, only the listed directed sender-to-recipient routes are admitted. The built-in stores
 *   also require a caller identity for send, claim, acknowledgement and inbox reads; message `from`, `to` and
 *   acknowledgement `by` fields are claims, not authentication.
 *
 * A session without a policy, or a field left unset, keeps the store's plain behaviour. A stored number out of range is refused on load.
 */

/** The lease a claim holds when neither its `leaseMs` nor the session's `defaultClaimLeaseMs` is set. */
export const DEFAULT_AGENT_MAILBOX_CLAIM_LEASE_MS = 300_000;

/** Why the store dead-lettered a delivery, in `metadata.deadLetter`. */
export interface AgentMailboxDeadLetter {
  readonly reason: "max_delivery_attempts";
  readonly attempts: number;
  readonly maxDeliveryAttempts: number;
  readonly at: string;
  readonly lastClaimedBy?: string;
}

/**
 * Refuses a policy value no store could enforce: `maxPendingDeliveries` must be an integer of at least
 * 0, `defaultClaimLeaseMs` and `maxDeliveryAttempts` integers of at least 1. `subject` starts the message.
 *
 * @throws RangeError - Naming the field and the value.
 */
export function assertValidAgentMailboxSessionPolicy(policy: AgentMailboxSessionPolicy, subject = "Agent mailbox policy"): void {
  assertPolicyInteger(subject, "maxPendingDeliveries", policy.maxPendingDeliveries, 0);
  assertPolicyInteger(subject, "defaultClaimLeaseMs", policy.defaultClaimLeaseMs, 1);
  assertPolicyInteger(subject, "maxDeliveryAttempts", policy.maxDeliveryAttempts, 1);
  if (policy.allowedPeerEdges !== undefined) {
    if (!Array.isArray(policy.allowedPeerEdges)) {
      throw new RangeError(`${subject} allowedPeerEdges must be an array.`);
    }
    for (const edge of policy.allowedPeerEdges) {
      if (!isPeerId(edge?.fromId) || !isPeerId(edge?.toId)) {
        throw new RangeError(`${subject} allowedPeerEdges must contain non-empty fromId and toId strings.`);
      }
    }
  }
}

function isPeerId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function assertPolicyInteger(subject: string, name: string, value: unknown, min: number): void {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw new RangeError(`${subject} ${name} must be an integer of at least ${min}, got ${typeof value === "number" ? String(value) : JSON.stringify(value)}.`);
  }
}

/** Whether this session has an explicit caller-authenticated peer policy. */
export function agentMailboxSessionRequiresCaller(session: AgentMailboxSession): boolean {
  return session.policy?.allowedPeerEdges !== undefined;
}

/**
 * Refuses a caller that is not the identity it is trying to act as. This is deliberately separate from
 * the message envelope: adapters must pass the identity they authenticated, rather than letting `--from`
 * or `--by` serve as authentication.
 */
export function assertAgentMailboxCallerMatches(
  expectedId: string,
  caller: AgentReference | AgentEndpoint | undefined,
  action: "send" | "claim" | "acknowledge" | "read",
  required: boolean
): void {
  if (caller === undefined) {
    if (required) {
      throw new AgentMailboxGuardError(
        "agent_mailbox_caller_required",
        `Agent mailbox ${action} requires an authenticated caller; the requested identity is not authentication.`,
        { action, expected: expectedId }
      );
    }
    return;
  }
  if (caller.id !== expectedId) {
    throw new AgentMailboxGuardError(
      "agent_mailbox_caller_mismatch",
      `Agent mailbox ${action} caller ${caller.id} does not match requested identity ${expectedId}.`,
      { action, caller: caller.id, expected: expectedId }
    );
  }
}

/**
 * Enforces a session's directed peer policy and authenticated sender. An explicitly empty edge list
 * admits no route. The recipient is checked even when the sender is a listed participant.
 */
export function assertAgentMailboxPeerEdgeAllowed(
  session: AgentMailboxSession,
  fromId: string,
  toId: string
): void {
  const edges = session.policy?.allowedPeerEdges;
  if (edges === undefined) return;
  const participantIds = new Set(session.participants.map((participant) => participant.endpoint.id));
  if (!participantIds.has(fromId) || !participantIds.has(toId) || !edges.some((edge) => edge.fromId === fromId && edge.toId === toId)) {
    throw new AgentMailboxGuardError(
      "agent_mailbox_peer_not_allowed",
      `Agent mailbox session ${session.id} does not allow the peer edge ${fromId} -> ${toId}.`,
      { sessionId: session.id, fromId, toId, allowedPeerEdges: edges.map((edge) => `${edge.fromId}->${edge.toId}`) }
    );
  }
}

export function assertAgentMailboxPeerAuthorization(
  session: AgentMailboxSession,
  fromId: string,
  toId: string,
  caller: AgentReference | AgentEndpoint | undefined
): void {
  if (!agentMailboxSessionRequiresCaller(session)) return;
  assertAgentMailboxCallerMatches(fromId, caller, "send", true);
  assertAgentMailboxPeerEdgeAllowed(session, fromId, toId);
}

/**
 * Protects inbox reads in a peer-policy session. A message's `to` field is a
 * routing claim, so the caller must authenticate as that recipient before the
 * delivery can be returned.
 */
export function assertAgentMailboxInboxReadAuthorized(
  session: AgentMailboxSession,
  recipientId: string,
  caller: AgentReference | AgentEndpoint | undefined
): void {
  if (!agentMailboxSessionRequiresCaller(session)) return;
  assertAgentMailboxCallerMatches(recipientId, caller, "read", true);
  if (!session.participants.some((participant) => participant.endpoint.id === recipientId)) {
    throw new AgentMailboxGuardError(
      "agent_mailbox_peer_not_allowed",
      `Agent mailbox session ${session.id} does not list ${recipientId} as a participant.`,
      { sessionId: session.id, participantId: recipientId, action: "read" }
    );
  }
}

/** Refuses an unscoped or cross-participant inbox filter in a protected session. */
export function assertAgentMailboxInboxReadFilterAuthorized(
  session: AgentMailboxSession,
  filter: { readonly toId?: string; readonly participantId?: string },
  caller: AgentReference | AgentEndpoint | undefined
): void {
  if (!agentMailboxSessionRequiresCaller(session)) return;
  const callerId = caller?.id;
  if (callerId === undefined) {
    assertAgentMailboxCallerMatches(filter.toId ?? session.id, caller, "read", true);
    return;
  }
  if (filter.toId !== undefined && filter.toId !== callerId) {
    assertAgentMailboxCallerMatches(filter.toId, caller, "read", true);
  }
  if (filter.participantId !== undefined && filter.participantId !== callerId) {
    assertAgentMailboxCallerMatches(filter.participantId, caller, "read", true);
  }
  assertAgentMailboxInboxReadAuthorized(session, callerId, caller);
}

/**
 * A protected session accepts only a fresh queued delivery through append. Claims and
 * acknowledgements have dedicated operations, so an authenticated sender cannot forge either
 * state by appending a pre-built delivery record.
 */
export function assertAgentMailboxDeliveryIsFreshForAppend(
  session: AgentMailboxSession,
  delivery: AgentMailboxDelivery
): void {
  if (!agentMailboxSessionRequiresCaller(session)) return;
  const hasClaim = delivery.claimedBy !== undefined
    || delivery.claimedAt !== undefined
    || delivery.claimExpiresAt !== undefined;
  if (delivery.status === "queued" && !hasClaim && delivery.acknowledgement === undefined) return;
  throw new AgentMailboxGuardError(
    "agent_mailbox_delivery_state_not_allowed",
    `Agent mailbox session ${session.id} accepts only fresh queued deliveries; claims and acknowledgements must use their dedicated operations.`,
    {
      sessionId: session.id,
      deliveryId: delivery.id,
      status: delivery.status,
      hasClaim,
      hasAcknowledgement: delivery.acknowledgement !== undefined,
      action: "append"
    }
  );
}

/**
 * Refuses a new delivery the session's policy does not admit. `sessionDeliveries` are the deliveries
 * the session already holds; the new delivery's `createdAt` is the time expiry is judged at.
 *
 * @throws AgentMailboxGuardError - `agent_mailbox_intent_not_allowed`, `agent_mailbox_pending_limit` or a peer-policy code.
 */
export function assertAgentMailboxClaimAuthorized(
  session: AgentMailboxSession,
  recipientId: string | undefined,
  claimerId: string,
  caller: AgentReference | AgentEndpoint | undefined
): void {
  if (!agentMailboxSessionRequiresCaller(session)) return;
  if (recipientId === undefined) {
    throw new AgentMailboxGuardError(
      "agent_mailbox_peer_not_allowed",
      `Agent mailbox session ${session.id} requires a recipient identity for a policy-protected claim.`,
      { sessionId: session.id, action: "claim" }
    );
  }
  assertAgentMailboxCallerMatches(recipientId, caller, "claim", true);
  if (claimerId !== recipientId) {
    throw new AgentMailboxGuardError(
      "agent_mailbox_caller_mismatch",
      `Agent mailbox claim identity ${claimerId} does not match recipient ${recipientId}.`,
      { sessionId: session.id, claimer: claimerId, recipient: recipientId, action: "claim" }
    );
  }
  if (!session.participants.some((participant) => participant.endpoint.id === recipientId)) {
    throw new AgentMailboxGuardError(
      "agent_mailbox_peer_not_allowed",
      `Agent mailbox session ${session.id} does not list ${recipientId} as a participant.`,
      { sessionId: session.id, participantId: recipientId, action: "claim" }
    );
  }
}

export function assertAgentMailboxPolicyAdmitsDelivery(
  session: AgentMailboxSession,
  delivery: AgentMailboxDelivery,
  sessionDeliveries: readonly AgentMailboxDelivery[],
  caller?: AgentReference | AgentEndpoint
): void {
  const policy = session.policy;
  if (policy === undefined) return;
  assertAgentMailboxDeliveryIsFreshForAppend(session, delivery);
  assertAgentMailboxPeerAuthorization(session, delivery.message.from.id, delivery.message.to.id, caller);
  const intent: AgentMessageIntent = delivery.message.intent;
  const allowed = policy.allowedIntentKinds;
  if (allowed !== undefined && !allowed.includes(intent)) {
    throw new AgentMailboxGuardError(
      "agent_mailbox_intent_not_allowed",
      `Agent mailbox session ${session.id} allows only ${allowed.length > 0 ? allowed.join(", ") : "no"} intents (allowedIntentKinds); delivery ${delivery.id} has intent ${intent}.`,
      { sessionId: session.id, deliveryId: delivery.id, intent, allowedIntentKinds: [...allowed] }
    );
  }
  const max = policy.maxPendingDeliveries;
  if (max === undefined || delivery.status !== "queued") return;
  const pending = sessionDeliveries.filter((item) => item.status === "queued" && !isExpiredAt(item, delivery.createdAt)).length;
  if (pending >= max) {
    throw new AgentMailboxGuardError(
      "agent_mailbox_pending_limit",
      `Agent mailbox session ${session.id} already holds ${pending} queued deliver${pending === 1 ? "y" : "ies"}, its maxPendingDeliveries ${max}; delivery ${delivery.id} was not queued. Claim or acknowledge queued work first.`,
      { sessionId: session.id, deliveryId: delivery.id, pending, maxPendingDeliveries: max }
    );
  }
}

/** The claim options with the session's `defaultClaimLeaseMs` filled in when the claim sets no `leaseMs`. */
export function agentMailboxClaimOptionsWithPolicy(
  session: AgentMailboxSession | undefined,
  options: AgentMailboxClaimOptions
): AgentMailboxClaimOptions {
  const lease = session?.policy?.defaultClaimLeaseMs;
  return options.leaseMs === undefined && lease !== undefined ? { ...options, leaseMs: lease } : options;
}

/** Whether the delivery has used every attempt its session's `maxDeliveryAttempts` allows. */
export function agentMailboxDeliveryAttemptsExhausted(session: AgentMailboxSession | undefined, delivery: AgentMailboxDelivery): boolean {
  const max = session?.policy?.maxDeliveryAttempts;
  return max !== undefined && delivery.attempts >= max;
}

/** The delivery dead-lettered at `now`: status `failed`, the reason in `metadata.deadLetter`. */
export function deadLetterAgentMailboxDelivery(
  delivery: AgentMailboxDelivery,
  maxDeliveryAttempts: number,
  now: string
): AgentMailboxDelivery {
  const deadLetter: AgentMailboxDeadLetter = {
    reason: "max_delivery_attempts",
    attempts: delivery.attempts,
    maxDeliveryAttempts,
    at: now,
    ...(delivery.claimedBy !== undefined ? { lastClaimedBy: delivery.claimedBy.id } : {})
  };
  return {
    ...delivery,
    status: "failed",
    updatedAt: now,
    metadata: { ...(delivery.metadata ?? {}), deadLetter: deadLetter as unknown as JsonObject }
  };
}

/**
 * Refuses to close or archive a session whose policy sets `requireAcknowledgement` while a delivery still
 * owes its acknowledgement: `requiresAck` is true, it is queued or claimed, it has not expired at `now`,
 * and worker recovery has not re-delivered it as a copy (`superseded`; the copy owes instead).
 *
 * @throws AgentMailboxGuardError - `agent_mailbox_acknowledgements_owed`, listing the delivery ids.
 */
export function assertAgentMailboxSessionMayClose(
  session: AgentMailboxSession,
  status: AgentMailboxSessionStatus,
  sessionDeliveries: readonly AgentMailboxDelivery[],
  now: string,
  superseded: ReadonlySet<string> = new Set()
): void {
  if (session.policy?.requireAcknowledgement !== true || !isTerminalAgentMailboxSessionStatus(status)) return;
  const owed = sessionDeliveries
    .filter((item) => item.requiresAck && (item.status === "queued" || item.status === "claimed"))
    .filter((item) => !isExpiredAt(item, now) && !superseded.has(item.id))
    .map((item) => item.id);
  if (owed.length === 0) return;
  throw new AgentMailboxGuardError(
    "agent_mailbox_acknowledgements_owed",
    `Agent mailbox session ${session.id} requires acknowledgements (requireAcknowledgement) and ${owed.length} deliver${owed.length === 1 ? "y" : "ies"} still owe${owed.length === 1 ? "s" : ""} one: ${owed.join(", ")}. Acknowledge each (handled, declined or failed) before the session is ${status}.`,
    { sessionId: session.id, status, owed }
  );
}

function isExpiredAt(delivery: AgentMailboxDelivery, now: string): boolean {
  if (delivery.expiresAt === undefined) return false;
  const expires = Date.parse(delivery.expiresAt);
  const at = Date.parse(now);
  return Number.isFinite(expires) && Number.isFinite(at) && expires <= at;
}

/**
 * Refuses to load a stored session whose policy holds a number outside its range, as `createAgentMailboxSession`
 * refuses to create one: a session object given to `saveSession`, or a session read from a `FileAgentMailboxStore`
 * file (one written before that check, or edited by hand). Such a number is never used; `maxDeliveryAttempts: 0`
 * would dead-letter every delivery on its first claim.
 *
 * @returns The session, unchanged.
 * @throws RangeError - `Agent mailbox session <id> was refused on load: its stored policy <field> must be ...`.
 */
export function assertStoredAgentMailboxSessionPolicy(session: AgentMailboxSession): AgentMailboxSession {
  if (session.policy !== undefined) {
    assertValidAgentMailboxSessionPolicy(session.policy, `Agent mailbox session ${session.id} was refused on load: its stored policy`);
  }
  return session;
}
