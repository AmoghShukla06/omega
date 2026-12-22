import type { AgentEndpoint, AgentReference } from "./agent-communication.js";
import type {
  AgentMailboxDelivery,
  AgentMailboxSession,
  AgentMailboxSessionStatus,
  CreateAgentMailboxAcknowledgementInput
} from "./agent-mailbox.js";
import type { JsonObject } from "./types.js";

/**
 * Write admission for the agent mailbox.
 *
 * The mailbox is a shared bus: any participant can address any command to it, so
 * "who is allowed to write what" cannot live in the CLI. Both built-in stores call these guards:
 * `InMemoryAgentMailboxStore` and `FileAgentMailboxStore`, which `omega agent-mailbox` uses. A custom
 * `AgentMailboxStore` enforces them only if it calls them, and nothing here shows what a hosted server enforces.
 *
 * Two invariants:
 *   1. A terminal session (closed, archived) accepts no new deliveries.
 *   2. An active claim is exclusive: only the claimant acknowledges, unless a
 *      takeover is requested explicitly and leaves a receipt.
 *
 * In both built-in stores the session's own policy adds three refusals (`agent-mailbox-policy.ts`): a
 * delivery past `maxPendingDeliveries`, a delivery whose intent is outside
 * `allowedIntentKinds`, and closing or archiving a session that sets
 * `requireAcknowledgement` while a delivery still owes its acknowledgement.
 */
export type AgentMailboxGuardCode =
  | "agent_mailbox_session_closed"
  | "agent_mailbox_session_archived"
  | "agent_mailbox_acknowledgement_not_claimant"
  | "agent_mailbox_pending_limit"
  | "agent_mailbox_intent_not_allowed"
  | "agent_mailbox_peer_not_allowed"
  | "agent_mailbox_caller_required"
  | "agent_mailbox_caller_mismatch"
  | "agent_mailbox_delivery_state_not_allowed"
  | "agent_mailbox_acknowledgements_owed";

export class AgentMailboxGuardError extends Error {
  readonly code: AgentMailboxGuardCode;
  readonly details: JsonObject;

  constructor(code: AgentMailboxGuardCode, message: string, details: JsonObject = {}) {
    super(message);
    this.name = "AgentMailboxGuardError";
    this.code = code;
    this.details = details;
  }
}

export function isAgentMailboxGuardError(value: unknown): value is AgentMailboxGuardError {
  return value instanceof AgentMailboxGuardError;
}

/** Session states that refuse new work. Terminal, not merely quiet: `paused` still accepts. */
const TERMINAL_SESSION_STATUSES: readonly AgentMailboxSessionStatus[] = ["closed", "archived"];

export function isTerminalAgentMailboxSessionStatus(status: AgentMailboxSessionStatus): boolean {
  return TERMINAL_SESSION_STATUSES.includes(status);
}

/**
 * Refuses a new delivery on a terminal session. Archive is a collaboration
 * boundary an operator relies on: work queued after it would never be claimed.
 */
export function assertAgentMailboxSessionAcceptsDeliveries(session: AgentMailboxSession): void {
  if (!isTerminalAgentMailboxSessionStatus(session.status)) {
    return;
  }
  const code: AgentMailboxGuardCode = session.status === "archived"
    ? "agent_mailbox_session_archived"
    : "agent_mailbox_session_closed";
  throw new AgentMailboxGuardError(
    code,
    `Agent mailbox session ${session.id} is ${session.status} and accepts no new deliveries. Reopen it with omega agent-mailbox close ${session.id} --status open before sending.`,
    { sessionId: session.id, sessionStatus: session.status }
  );
}

export interface AgentMailboxClaimTakeover {
  /** Why the claim is being taken from its holder. Recorded on the delivery. */
  readonly reason: string;
  readonly at?: string;
}

export interface AgentMailboxAcknowledgementGuardOptions {
  readonly takeover?: AgentMailboxClaimTakeover;
  /** Authenticated transport identity for the acknowledgement. */
  readonly caller?: AgentReference | AgentEndpoint;
  /** Require caller and acknowledgement identity to be present and equal. */
  readonly requireCaller?: boolean;
  /** A peer-policy acknowledgement must be written by the delivery recipient. */
  readonly requireRecipientMatch?: boolean;
}

/**
 * A claim is active while it is held and unexpired. An expired lease is already
 * reclaimable by anyone (`isClaimableAgentMailboxDelivery`), but acknowledging is
 * not claiming: the honest path after expiry is to re-claim, then acknowledge, so
 * the stored `claimedBy` always agrees with `acknowledgement.by`.
 */
export function agentMailboxClaimHolderId(delivery: AgentMailboxDelivery): string | undefined {
  return delivery.claimedBy?.id;
}

/**
 * Refuses an acknowledgement written by an agent that does not hold the claim.
 * Participant membership is not authority over another worker's claimed work.
 */
export function assertAgentMailboxAcknowledgementAuthorized(
  delivery: AgentMailboxDelivery,
  acknowledgement: CreateAgentMailboxAcknowledgementInput,
  options: AgentMailboxAcknowledgementGuardOptions = {}
): void {
  const byId = agentMailboxAcknowledgerId(acknowledgement.by);
  const callerId = options.caller?.id;
  if (options.requireCaller === true && callerId === undefined) {
    throw new AgentMailboxGuardError(
      "agent_mailbox_caller_required",
      `Agent mailbox delivery ${delivery.id} requires an authenticated caller for acknowledgement; --by is not authentication.`,
      { deliveryId: delivery.id, action: "acknowledge" }
    );
  }
  if (callerId !== undefined && callerId !== byId) {
    throw new AgentMailboxGuardError(
      "agent_mailbox_caller_mismatch",
      `Agent mailbox acknowledgement caller ${callerId} does not match acknowledgement identity ${byId}.`,
      { deliveryId: delivery.id, caller: callerId, acknowledgedBy: byId, action: "acknowledge" }
    );
  }
  if (options.requireRecipientMatch === true && byId !== delivery.message.to.id) {
    throw new AgentMailboxGuardError(
      "agent_mailbox_peer_not_allowed",
      `Agent mailbox delivery ${delivery.id} may only be acknowledged by its recipient ${delivery.message.to.id}; ${byId} is not the recipient.`,
      { deliveryId: delivery.id, recipient: delivery.message.to.id, acknowledgedBy: byId, action: "acknowledge" }
    );
  }
  const holderId = agentMailboxClaimHolderId(delivery);
  if (holderId === undefined || byId === holderId) {
    return;
  }
  if (options.takeover !== undefined && options.takeover.reason.trim().length > 0) {
    return;
  }
  throw new AgentMailboxGuardError(
    "agent_mailbox_acknowledgement_not_claimant",
    `Agent mailbox delivery ${delivery.id} is claimed by ${holderId}; ${byId} cannot acknowledge it. Claim it first, or pass an explicit takeover reason.`,
    { deliveryId: delivery.id, claimedBy: holderId, acknowledgedBy: byId }
  );
}

/**
 * Rewrites the claim so a taken-over delivery is self-consistent: the new holder
 * is the acknowledger and the receipt says who it was taken from and why.
 * A record whose `claimedBy` disagrees with `acknowledgement.by` is unreadable.
 */
export function applyAgentMailboxClaimTakeover(
  delivery: AgentMailboxDelivery,
  acknowledgement: CreateAgentMailboxAcknowledgementInput,
  takeover: AgentMailboxClaimTakeover
): AgentMailboxDelivery {
  const holderId = agentMailboxClaimHolderId(delivery);
  const byId = agentMailboxAcknowledgerId(acknowledgement.by);
  if (holderId === undefined || holderId === byId) {
    return delivery;
  }
  const at = takeover.at ?? acknowledgement.at ?? new Date().toISOString();
  return {
    ...delivery,
    claimedBy: agentMailboxTakeoverReference(acknowledgement.by),
    claimedAt: at,
    metadata: {
      ...(delivery.metadata ?? {}),
      claimTakeover: {
        from: holderId,
        to: byId,
        reason: takeover.reason,
        at
      }
    }
  };
}

function agentMailboxAcknowledgerId(by: AgentReference | AgentEndpoint): string {
  return by.id;
}

function agentMailboxTakeoverReference(by: AgentReference | AgentEndpoint): AgentReference {
  const reference: Record<string, unknown> = { id: by.id, kind: by.kind };
  if (by.name !== undefined) reference.name = by.name;
  if (by.agentId !== undefined) reference.agentId = by.agentId;
  return reference as unknown as AgentReference;
}
