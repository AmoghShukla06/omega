import { AGENT_MAILBOX_COMMANDS, renderFamilyHelp } from "./family-command-lines.js";
import { readFile } from "node:fs/promises";
import { acknowledgeMailboxWithLockRetry } from "./agent-mailbox-ack-retry.js";
import {
  FileAgentMailboxStore,
  agentMailboxDeliveryToJson,
  agentMailboxSessionToJson,
  agentMailboxSnapshotToJson,
  summarizeAgentMailboxDelivery,
  summarizeAgentMailboxSession,
  type AgentEndpointKind,
  type AgentMailboxAcknowledgementStatus,
  type AgentMailboxDelivery,
  type AgentMailboxDeliveryStatus,
  type AgentMailboxParticipantRole,
  type AgentMailboxSession,
  type AgentMailboxSessionStatus,
  type AgentMessageIntent,
  type AgentReference,
  type CreateAgentMessageInput,
  type JsonObject,
  type JsonValue
} from "@omega/core";

export async function agentMailboxCommand(args: string[]): Promise<number> {
  const command = args[0] ?? "help";
  const commandArgs = args.slice(1);
  if (command === "help" || command === "--help" || command === "-h") {
    printAgentMailboxHelp();
    return 0;
  }
  if (command === "open" || command === "create" || command === "session") {
    return agentMailboxOpen(commandArgs);
  }
  if (command === "list" || command === "sessions") {
    return agentMailboxListSessions(commandArgs);
  }
  if (command === "get" || command === "snapshot") {
    return agentMailboxGet(commandArgs);
  }
  if (command === "send" || command === "post" || command === "message") {
    return agentMailboxSend(commandArgs);
  }
  if (command === "deliveries" || command === "list-deliveries" || command === "pending") {
    return agentMailboxListDeliveries(commandArgs);
  }
  if (command === "delivery" || command === "get-delivery") {
    return agentMailboxGetDelivery(commandArgs);
  }
  if (command === "claim" || command === "claim-next") {
    return agentMailboxClaim(commandArgs);
  }
  if (command === "ack" || command === "acknowledge" || command === "complete") {
    return agentMailboxAcknowledge(commandArgs);
  }
  if (command === "close" || command === "archive" || command === "pause" || command === "reopen") {
    return agentMailboxClose(command, commandArgs);
  }
  throw new Error(`Unknown agent-mailbox command: ${command}`);
}

async function agentMailboxOpen(args: string[]): Promise<number> {
  const objective = valueAfter(args, "--objective") ?? firstPositionalArg(args, AGENT_MAILBOX_OPEN_VALUE_FLAGS);
  if (objective === undefined) {
    throw new Error("Usage: omega agent-mailbox open --objective \"...\" [--participant main:agent:main --participant worker:agent:worker] [--store .omega/agent-mailboxes.json] [--json]");
  }
  const storePath = agentMailboxStorePath(args);
  const createdAt = valueAfter(args, "--created-at");
  const policy = agentMailboxPolicyFromArgs(args);
  const metadata = jsonObjectArg(args, "--metadata-json");
  const store = new FileAgentMailboxStore(storePath);
  const session = await store.saveSession({
    ...(valueAfter(args, "--session-id") !== undefined ? { id: valueAfter(args, "--session-id")! } : {}),
    objective,
    ...(valueAfter(args, "--status") !== undefined ? { status: agentMailboxSessionStatusFromCli(valueAfter(args, "--status")!) } : {}),
    ...(createdAt !== undefined ? { createdAt, updatedAt: createdAt } : {}),
    ...(valueAfter(args, "--conversation-id") !== undefined ? { conversationId: valueAfter(args, "--conversation-id")! } : {}),
    ...(valueAfter(args, "--task-id") !== undefined ? { taskId: valueAfter(args, "--task-id")! } : {}),
    ...(valueAfter(args, "--trace-id") !== undefined ? { traceId: valueAfter(args, "--trace-id")! } : {}),
    participants: agentMailboxParticipantsFromArgs(args),
    ...(policy !== undefined ? { policy } : {}),
    evidenceRefs: valuesAfter(args, "--evidence-ref"),
    ...(metadata !== undefined ? { metadata } : {})
  });
  const openedSnapshot = await store.snapshot(session.id, {
    ...(valueAfter(args, "--caller") !== undefined
      ? { caller: agentMailboxReference(valueAfter(args, "--caller")!, valueAfter(args, "--caller-kind")) }
      : {})
  });
  printAgentMailboxSession({ storePath, session, deliveries: openedSnapshot.deliveries, json: hasFlag(args, "--json") });
  return 0;
}

async function agentMailboxListSessions(args: string[]): Promise<number> {
  const storePath = agentMailboxStorePath(args);
  const sessions = await new FileAgentMailboxStore(storePath).listSessions({
    ...(valueAfter(args, "--status") !== undefined ? { status: agentMailboxSessionStatusFromCli(valueAfter(args, "--status")!) } : {}),
    ...(valueAfter(args, "--participant-id") !== undefined ? { participantId: valueAfter(args, "--participant-id")! } : {}),
    ...(valueAfter(args, "--role") !== undefined ? { role: agentMailboxRoleFromCli(valueAfter(args, "--role")!) } : {}),
    ...(valueAfter(args, "--conversation-id") !== undefined ? { conversationId: valueAfter(args, "--conversation-id")! } : {}),
    ...(valueAfter(args, "--task-id") !== undefined ? { taskId: valueAfter(args, "--task-id")! } : {}),
    ...(valueAfter(args, "--trace-id") !== undefined ? { traceId: valueAfter(args, "--trace-id")! } : {}),
    ...(optionalInt(args, "--limit") !== undefined ? { limit: optionalInt(args, "--limit")! } : {})
  });
  printAgentMailboxSessionList({ storePath, sessions, json: hasFlag(args, "--json") });
  return 0;
}

async function agentMailboxGet(args: string[]): Promise<number> {
  const storePath = agentMailboxStorePath(args);
  const sessionId = agentMailboxSessionIdFromArgs(args, AGENT_MAILBOX_GET_VALUE_FLAGS);
  const snapshot = await new FileAgentMailboxStore(storePath).snapshot(sessionId, {
    ...(valueAfter(args, "--caller") !== undefined
      ? { caller: agentMailboxReference(valueAfter(args, "--caller")!, valueAfter(args, "--caller-kind")) }
      : {})
  });
  if (hasFlag(args, "--json")) {
    writeJson({ storePath, snapshot: agentMailboxSnapshotToJson(snapshot) });
  } else {
    printAgentMailboxSession({ storePath, session: snapshot.session, deliveries: snapshot.deliveries, json: false });
  }
  return 0;
}

async function agentMailboxSend(args: string[]): Promise<number> {
  const storePath = agentMailboxStorePath(args);
  const store = new FileAgentMailboxStore(storePath);
  const sessionId = agentMailboxSessionIdFromArgs(args, AGENT_MAILBOX_SEND_VALUE_FLAGS);
  const session = await store.getSession(sessionId);
  if (session === undefined) {
    throw new Error(`Agent mailbox session not found: ${sessionId}`);
  }
  const message = await agentMailboxMessageFromArgs(args, session);
  const delivery = await store.appendDelivery({
    ...(valueAfter(args, "--delivery-id") !== undefined ? { id: valueAfter(args, "--delivery-id")! } : {}),
    sessionId,
    message,
    ...(valueAfter(args, "--created-at") !== undefined ? { createdAt: valueAfter(args, "--created-at")! } : {}),
    ...(valueAfter(args, "--available-at") !== undefined ? { availableAt: valueAfter(args, "--available-at")! } : {}),
    ...(valueAfter(args, "--expires-at") !== undefined ? { expiresAt: valueAfter(args, "--expires-at")! } : {}),
    ...(valueAfter(args, "--parent-delivery-id") !== undefined ? { parentDeliveryId: valueAfter(args, "--parent-delivery-id")! } : {}),
    ...(valueAfter(args, "--thread-id") !== undefined ? { threadId: valueAfter(args, "--thread-id")! } : {}),
    requiresAck: !hasFlag(args, "--no-ack"),
    ...(valueAfter(args, "--expected-response-by") !== undefined ? { expectedResponseBy: valueAfter(args, "--expected-response-by")! } : {}),
    evidenceRefs: valuesAfter(args, "--evidence-ref"),
    ...(jsonObjectArg(args, "--metadata-json") !== undefined ? { metadata: jsonObjectArg(args, "--metadata-json")! } : {})
  }, {
    ...(valueAfter(args, "--caller") !== undefined ? { caller: agentMailboxReference(valueAfter(args, "--caller")!, valueAfter(args, "--caller-kind")) } : {})
  });
  printAgentMailboxDelivery({ storePath, delivery, json: hasFlag(args, "--json") });
  return 0;
}

async function agentMailboxListDeliveries(args: string[]): Promise<number> {
  const storePath = agentMailboxStorePath(args);
  const statusValues = valuesAfter(args, "--status").map(agentMailboxDeliveryStatusFromCli);
  const deliveries = await new FileAgentMailboxStore(storePath).listDeliveries({
    ...(valueAfter(args, "--session-id") !== undefined ? { sessionId: valueAfter(args, "--session-id")! } : {}),
    ...(statusValues.length > 0 ? { statuses: statusValues } : {}),
    ...(valueAfter(args, "--from") !== undefined ? { fromId: valueAfter(args, "--from")! } : {}),
    ...(valueAfter(args, "--from-id") !== undefined ? { fromId: valueAfter(args, "--from-id")! } : {}),
    ...(valueAfter(args, "--to") !== undefined ? { toId: valueAfter(args, "--to")! } : {}),
    ...(valueAfter(args, "--to-id") !== undefined ? { toId: valueAfter(args, "--to-id")! } : {}),
    ...(valueAfter(args, "--participant-id") !== undefined ? { participantId: valueAfter(args, "--participant-id")! } : {}),
    ...(valueAfter(args, "--claimed-by") !== undefined ? { claimedById: valueAfter(args, "--claimed-by")! } : {}),
    ...(valueAfter(args, "--intent") !== undefined ? { intent: agentMessageIntentFromCli(valueAfter(args, "--intent")!) } : {}),
    ...(valueAfter(args, "--task-id") !== undefined ? { taskId: valueAfter(args, "--task-id")! } : {}),
    ...(valueAfter(args, "--conversation-id") !== undefined ? { conversationId: valueAfter(args, "--conversation-id")! } : {}),
    ...(valueAfter(args, "--thread-id") !== undefined ? { threadId: valueAfter(args, "--thread-id")! } : {}),
    ...(hasFlag(args, "--available") || hasFlag(args, "--pending") ? { availableOnly: true } : {}),
    ...(hasFlag(args, "--include-expired") ? { includeExpired: true } : {}),
    ...(valueAfter(args, "--now") !== undefined ? { now: valueAfter(args, "--now")! } : {}),
    ...(optionalInt(args, "--limit") !== undefined ? { limit: optionalInt(args, "--limit")! } : {})
  }, {
    ...(valueAfter(args, "--caller") !== undefined
      ? { caller: agentMailboxReference(valueAfter(args, "--caller")!, valueAfter(args, "--caller-kind")) }
      : {})
  });
  printAgentMailboxDeliveryList({ storePath, deliveries, json: hasFlag(args, "--json") });
  return 0;
}

async function agentMailboxGetDelivery(args: string[]): Promise<number> {
  const storePath = agentMailboxStorePath(args);
  const deliveryId = valueAfter(args, "--delivery-id") ??
    valueAfter(args, "--id") ??
    firstPositionalArg(args, AGENT_MAILBOX_DELIVERY_GET_VALUE_FLAGS);
  if (deliveryId === undefined) {
    throw new Error("Usage: omega agent-mailbox delivery <deliveryId> [--store .omega/agent-mailboxes.json] [--json]");
  }
  const delivery = await new FileAgentMailboxStore(storePath).getDelivery(deliveryId, {
    ...(valueAfter(args, "--caller") !== undefined
      ? { caller: agentMailboxReference(valueAfter(args, "--caller")!, valueAfter(args, "--caller-kind")) }
      : {})
  });
  if (delivery === undefined) {
    throw new Error(`Agent mailbox delivery not found: ${deliveryId}`);
  }
  printAgentMailboxDelivery({ storePath, delivery, json: hasFlag(args, "--json") });
  return 0;
}

async function agentMailboxClaim(args: string[]): Promise<number> {
  const storePath = agentMailboxStorePath(args);
  const sessionId = agentMailboxSessionIdFromArgs(args, AGENT_MAILBOX_CLAIM_VALUE_FLAGS);
  const toId = valueAfter(args, "--to") ?? valueAfter(args, "--to-id") ?? valueAfter(args, "--worker") ?? valueAfter(args, "--worker-id");
  if (toId === undefined) {
    throw new Error("Usage: omega agent-mailbox claim <sessionId> --to <participantId> [--claimer <id>] [--lease-ms 300000] [--json]");
  }
  const claimerId = valueAfter(args, "--claimer") ?? valueAfter(args, "--claimer-id") ?? toId;
  const delivery = await new FileAgentMailboxStore(storePath).claimNextDelivery({
    sessionId,
    toId,
    ...(valueAfter(args, "--intent") !== undefined ? { intent: agentMessageIntentFromCli(valueAfter(args, "--intent")!) } : {}),
    ...(valueAfter(args, "--thread-id") !== undefined ? { threadId: valueAfter(args, "--thread-id")! } : {}),
    ...(valueAfter(args, "--now") !== undefined ? { now: valueAfter(args, "--now")! } : {})
  }, agentMailboxReference(claimerId, valueAfter(args, "--claimer-kind")), {
    ...(optionalInt(args, "--lease-ms") !== undefined ? { leaseMs: optionalInt(args, "--lease-ms")! } : {}),
    ...(valueAfter(args, "--now") !== undefined ? { now: valueAfter(args, "--now")! } : {}),
    ...(jsonObjectArg(args, "--metadata-json") !== undefined ? { metadata: jsonObjectArg(args, "--metadata-json")! } : {}),
    ...(valueAfter(args, "--caller") !== undefined ? { caller: agentMailboxReference(valueAfter(args, "--caller")!, valueAfter(args, "--caller-kind")) } : {})
  });
  if (delivery === undefined) {
    if (hasFlag(args, "--json")) {
      writeJson({ storePath, claimed: false, sessionId, toId });
    } else {
      process.stdout.write(`No claimable mailbox delivery for ${toId} in ${sessionId}.\n`);
    }
    return hasFlag(args, "--check") ? 1 : 0;
  }
  if (hasFlag(args, "--json")) {
    writeJson({ storePath, claimed: true, delivery: agentMailboxDeliveryToJson(delivery) });
  } else {
    printAgentMailboxDelivery({ storePath, delivery, json: false });
  }
  return 0;
}

async function agentMailboxAcknowledge(args: string[]): Promise<number> {
  const storePath = agentMailboxStorePath(args);
  const deliveryId = valueAfter(args, "--delivery-id") ??
    valueAfter(args, "--id") ??
    firstPositionalArg(args, AGENT_MAILBOX_ACK_VALUE_FLAGS);
  if (deliveryId === undefined) {
    throw new Error("Usage: omega agent-mailbox ack <deliveryId> --by <participantId> [--status handled] [--json]");
  }
  const by = valueAfter(args, "--by") ?? valueAfter(args, "--by-id") ?? valueAfter(args, "--claimer");
  if (by === undefined) {
    throw new Error("omega agent-mailbox ack requires --by <participantId>.");
  }
  // `--takeover` alone is the switch; a value after it counts as the reason only when it is not the next flag.
  const takeoverShortValue = valueAfter(args, "--takeover");
  const takeoverReason = valueAfter(args, "--takeover-reason") ??
    (takeoverShortValue !== undefined && !takeoverShortValue.startsWith("--") ? takeoverShortValue : undefined);
  if (hasFlag(args, "--takeover") && takeoverReason === undefined) {
    throw new Error("omega agent-mailbox ack --takeover requires a reason: --takeover-reason \"...\".");
  }
  const delivery = await acknowledgeMailboxWithLockRetry(() =>
    new FileAgentMailboxStore(agentMailboxStorePath(args)).acknowledgeDelivery(deliveryId, {
      by: agentMailboxReference(by, valueAfter(args, "--by-kind")),
      status: agentMailboxAcknowledgementStatusFromCli(valueAfter(args, "--status") ?? "handled"),
      ...(valueAfter(args, "--at") !== undefined ? { at: valueAfter(args, "--at")! } : {}),
      ...(valueAfter(args, "--summary") !== undefined ? { summary: valueAfter(args, "--summary")! } : {}),
      evidenceRefs: valuesAfter(args, "--evidence-ref"),
      artifactRefs: valuesAfter(args, "--artifact-ref"),
      ...(jsonObjectArg(args, "--metadata-json") !== undefined ? { metadata: jsonObjectArg(args, "--metadata-json")! } : {})
    }, {
      ...(takeoverReason !== undefined ? { takeover: { reason: takeoverReason } } : {}),
      ...(valueAfter(args, "--caller") !== undefined ? { caller: agentMailboxReference(valueAfter(args, "--caller")!, valueAfter(args, "--caller-kind")) } : {})
    })
  );
  printAgentMailboxDelivery({ storePath, delivery, json: hasFlag(args, "--json") });
  return delivery.status === "failed" || delivery.status === "blocked" ? (hasFlag(args, "--check") ? 1 : 0) : 0;
}

async function agentMailboxClose(command: string, args: string[]): Promise<number> {
  const storePath = agentMailboxStorePath(args);
  const sessionId = agentMailboxSessionIdFromArgs(args, AGENT_MAILBOX_CLOSE_VALUE_FLAGS);
  const status = valueAfter(args, "--status") !== undefined
    ? agentMailboxSessionStatusFromCli(valueAfter(args, "--status")!)
    : command === "archive"
      ? "archived"
      : command === "pause"
        ? "paused"
        : command === "reopen"
          ? "open"
          : "closed";
  const store = new FileAgentMailboxStore(storePath);
  const session = await store.closeSession(sessionId, {
    status,
    ...(valueAfter(args, "--updated-at") !== undefined ? { updatedAt: valueAfter(args, "--updated-at")! } : {}),
    evidenceRefs: valuesAfter(args, "--evidence-ref"),
    ...(jsonObjectArg(args, "--metadata-json") !== undefined ? { metadata: jsonObjectArg(args, "--metadata-json")! } : {})
  });
  // A transition receipt must summarize the deliveries that are actually stored.
  // Printing the session alone summarized an empty array and reported 0/0/0.
  const snapshot = await store.snapshot(session.id, {
    ...(valueAfter(args, "--caller") !== undefined
      ? { caller: agentMailboxReference(valueAfter(args, "--caller")!, valueAfter(args, "--caller-kind")) }
      : {})
  });
  printAgentMailboxSession({ storePath, session, deliveries: snapshot.deliveries, json: hasFlag(args, "--json") });
  return 0;
}

const AGENT_MAILBOX_OPEN_VALUE_FLAGS = [
  "--store",
  "--mailbox-store",
  "--session-id",
  "--objective",
  "--status",
  "--created-at",
  "--conversation-id",
  "--task-id",
  "--trace-id",
  "--participant",
  "--main",
  "--main-id",
  "--worker",
  "--worker-id",
  "--worker-capability",
  "--reviewer",
  "--reviewer-id",
  "--max-pending",
  "--claim-lease-ms",
  "--max-attempts",
  "--allowed-intent",
  "--evidence-ref",
  "--metadata-json",
  "--policy-metadata-json",
  "--peer-edge",
  "--caller",
  "--caller-kind"
] as const;

const AGENT_MAILBOX_GET_VALUE_FLAGS = [
  "--store",
  "--mailbox-store",
  "--session-id",
  "--id",
  "--caller",
  "--caller-kind"
] as const;

const AGENT_MAILBOX_SEND_VALUE_FLAGS = [
  "--store",
  "--mailbox-store",
  "--session-id",
  "--delivery-id",
  "--from",
  "--from-id",
  "--from-kind",
  "--to",
  "--to-id",
  "--to-kind",
  "--intent",
  "--content",
  "--content-json",
  "--content-file",
  "--message-file",
  "--message-id",
  "--conversation-id",
  "--task-id",
  "--created-at",
  "--timestamp",
  "--available-at",
  "--expires-at",
  "--parent-delivery-id",
  "--thread-id",
  "--expected-response-by",
  "--priority",
  "--confidentiality",
  "--context-ref",
  "--memory-ref",
  "--artifact-ref",
  "--trace-ref",
  "--evidence-ref",
  "--metadata-json",
  "--message-metadata-json",
  "--caller",
  "--caller-kind"
] as const;

const AGENT_MAILBOX_DELIVERY_GET_VALUE_FLAGS = [
  "--store",
  "--mailbox-store",
  "--delivery-id",
  "--id",
  "--caller",
  "--caller-kind"
] as const;

const AGENT_MAILBOX_CLAIM_VALUE_FLAGS = [
  "--store",
  "--mailbox-store",
  "--session-id",
  "--id",
  "--to",
  "--to-id",
  "--worker",
  "--worker-id",
  "--claimer",
  "--claimer-id",
  "--claimer-kind",
  "--lease-ms",
  "--intent",
  "--thread-id",
  "--now",
  "--metadata-json",
  "--caller",
  "--caller-kind"
] as const;

const AGENT_MAILBOX_ACK_VALUE_FLAGS = [
  "--store",
  "--mailbox-store",
  "--delivery-id",
  "--id",
  "--by",
  "--by-id",
  "--by-kind",
  "--claimer",
  "--status",
  "--at",
  "--summary",
  "--evidence-ref",
  "--artifact-ref",
  "--takeover",
  "--takeover-reason",
  "--metadata-json",
  "--caller",
  "--caller-kind"
] as const;

const AGENT_MAILBOX_CLOSE_VALUE_FLAGS = [
  "--store",
  "--mailbox-store",
  "--session-id",
  "--id",
  "--status",
  "--updated-at",
  "--evidence-ref",
  "--metadata-json",
  "--caller",
  "--caller-kind"
] as const;

function agentMailboxStorePath(args: string[]): string {
  return valueAfter(args, "--store") ??
    valueAfter(args, "--mailbox-store") ??
    ".omega/agent-mailboxes.json";
}

export function agentMailboxSessionIdFromArgs(args: string[], valueFlags: readonly string[]): string {
  const sessionId = valueAfter(args, "--session-id") ??
    valueAfter(args, "--id") ??
    firstPositionalArg(args, valueFlags);
  if (sessionId === undefined) {
    throw new Error("Agent mailbox session id is required.");
  }
  return sessionId;
}

export function agentMailboxParticipantsFromArgs(args: string[]): Array<{
  readonly endpoint: AgentReference;
  readonly role: AgentMailboxParticipantRole;
  readonly required?: boolean;
  readonly capabilities?: readonly string[];
}> {
  const participants: Array<{
    readonly endpoint: AgentReference;
    readonly role: AgentMailboxParticipantRole;
    readonly required?: boolean;
    readonly capabilities?: readonly string[];
  }> = [];
  for (const value of valuesAfter(args, "--participant")) {
    participants.push(agentMailboxParticipantFromCli(value));
  }
  const mainId = valueAfter(args, "--main") ?? valueAfter(args, "--main-id") ?? "agent:main";
  if (!participants.some((participant) => participant.endpoint.id === mainId)) {
    participants.push({
      endpoint: agentMailboxReference(mainId, "agent"),
      role: "main",
      required: true
    });
  }
  for (const workerId of uniqueStrings([...valuesAfter(args, "--worker"), ...valuesAfter(args, "--worker-id")])) {
    participants.push({
      endpoint: agentMailboxReference(workerId, "subagent"),
      role: "worker",
      capabilities: valuesAfter(args, "--worker-capability")
    });
  }
  for (const reviewerId of uniqueStrings([...valuesAfter(args, "--reviewer"), ...valuesAfter(args, "--reviewer-id")])) {
    participants.push({
      endpoint: agentMailboxReference(reviewerId, "agent"),
      role: "reviewer"
    });
  }
  return participants;
}

function agentMailboxParticipantFromCli(value: string): {
  readonly endpoint: AgentReference;
  readonly role: AgentMailboxParticipantRole;
  readonly required?: boolean;
  readonly capabilities?: readonly string[];
} {
  const separator = value.indexOf(":");
  if (separator <= 0 || separator === value.length - 1) {
    throw new Error(`Invalid --participant value: ${value}. Expected role:participantId.`);
  }
  const role = agentMailboxRoleFromCli(value.slice(0, separator));
  const id = value.slice(separator + 1);
  return {
    endpoint: agentMailboxReference(id, agentMailboxDefaultKindForRole(role)),
    role
  };
}

/**
 * The session policy the open flags set: `--max-pending`, `--require-ack` or `--no-require-ack`,
 * `--claim-lease-ms`, `--max-attempts`, each `--allowed-intent`, and `--policy-metadata-json`.
 * `undefined` when none is given. The file store the command opens enforces every field, as both built-in stores do
 * (`agent-mailbox-policy.ts` in `@omega/core`); `omega delegated-work dispatch-plan` and `dispatch-run` merge the same flags over
 * the plan's own `policy`.
 */
export function agentMailboxPolicyFromArgs(args: string[]): AgentMailboxSession["policy"] {
  const maxPendingDeliveries = optionalInt(args, "--max-pending");
  const defaultClaimLeaseMs = optionalInt(args, "--claim-lease-ms");
  const maxDeliveryAttempts = optionalInt(args, "--max-attempts");
  const allowedIntentKinds = valuesAfter(args, "--allowed-intent").map(agentMessageIntentFromCli);
  const allowedPeerEdges = valuesAfter(args, "--peer-edge").map(agentMailboxPeerEdgeFromCli);
  const metadata = jsonObjectArg(args, "--policy-metadata-json");
  if (
    maxPendingDeliveries === undefined &&
    defaultClaimLeaseMs === undefined &&
    maxDeliveryAttempts === undefined &&
    allowedIntentKinds.length === 0 &&
    allowedPeerEdges.length === 0 &&
    !hasFlag(args, "--require-ack") &&
    !hasFlag(args, "--no-require-ack") &&
    metadata === undefined
  ) {
    return undefined;
  }
  return {
    ...(maxPendingDeliveries !== undefined ? { maxPendingDeliveries } : {}),
    ...(hasFlag(args, "--require-ack") ? { requireAcknowledgement: true } : {}),
    ...(hasFlag(args, "--no-require-ack") ? { requireAcknowledgement: false } : {}),
    ...(defaultClaimLeaseMs !== undefined ? { defaultClaimLeaseMs } : {}),
    ...(maxDeliveryAttempts !== undefined ? { maxDeliveryAttempts } : {}),
    ...(allowedIntentKinds.length > 0 ? { allowedIntentKinds } : {}),
    ...(allowedPeerEdges.length > 0 ? { allowedPeerEdges } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

async function agentMailboxMessageFromArgs(args: string[], session: AgentMailboxSession): Promise<CreateAgentMessageInput> {
  const messageFile = valueAfter(args, "--message-file");
  if (messageFile !== undefined) {
    const parsed = await readJsonFile(messageFile);
    if (!isJsonObject(parsed)) {
      throw new Error(`Agent mailbox message file must contain a JSON object: ${messageFile}`);
    }
    return parsed as unknown as CreateAgentMessageInput;
  }
  const fromId = valueAfter(args, "--from") ?? valueAfter(args, "--from-id");
  const toId = valueAfter(args, "--to") ?? valueAfter(args, "--to-id");
  if (fromId === undefined || toId === undefined) {
    throw new Error("omega agent-mailbox send requires --from <id> and --to <id>.");
  }
  const content = await agentMailboxContentFromArgs(args);
  const metadata = jsonObjectArg(args, "--message-metadata-json") ?? jsonObjectArg(args, "--metadata-json");
  const conversationId = valueAfter(args, "--conversation-id") ?? session.conversationId;
  const taskId = valueAfter(args, "--task-id") ?? session.taskId;
  const timestamp = valueAfter(args, "--timestamp") ?? valueAfter(args, "--created-at");
  return {
    ...(valueAfter(args, "--message-id") !== undefined ? { id: valueAfter(args, "--message-id")! } : {}),
    ...(conversationId !== undefined ? { conversationId } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
    from: agentMailboxReference(fromId, valueAfter(args, "--from-kind")),
    to: agentMailboxReference(toId, valueAfter(args, "--to-kind")),
    intent: agentMessageIntentFromCli(valueAfter(args, "--intent") ?? "request"),
    content,
    ...(valueAfter(args, "--priority") !== undefined ? { priority: agentMessagePriorityFromCli(valueAfter(args, "--priority")!) } : {}),
    ...(valueAfter(args, "--confidentiality") !== undefined ? { confidentiality: agentMessageConfidentialityFromCli(valueAfter(args, "--confidentiality")!) } : {}),
    contextRefs: valuesAfter(args, "--context-ref"),
    memoryRefs: valuesAfter(args, "--memory-ref"),
    artifactRefs: valuesAfter(args, "--artifact-ref"),
    traceRefs: valuesAfter(args, "--trace-ref"),
    ...(timestamp !== undefined ? { timestamp } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

export async function agentMailboxContentFromArgs(args: string[]): Promise<string | JsonValue> {
  if (hasFlag(args, "--stdin")) {
    return readStdin();
  }
  const contentJson = valueAfter(args, "--content-json");
  if (contentJson !== undefined) {
    return jsonValue(JSON.parse(contentJson) as unknown);
  }
  const contentFile = valueAfter(args, "--content-file");
  if (contentFile !== undefined) {
    return readFile(contentFile, "utf8");
  }
  const content = valueAfter(args, "--content");
  if (content !== undefined) {
    return content;
  }
  throw new Error("omega agent-mailbox send requires --content, --content-json, --content-file, --stdin, or --message-file.");
}

export function agentMailboxPeerEdgeFromCli(value: string): { readonly fromId: string; readonly toId: string } {
  const separator = value.indexOf("->");
  if (separator <= 0 || separator === value.length - 2) {
    throw new Error(`Invalid --peer-edge value: ${value}. Expected sender->recipient.`);
  }
  const fromId = value.slice(0, separator).trim();
  const toId = value.slice(separator + 2).trim();
  if (!fromId || !toId) {
    throw new Error(`Invalid --peer-edge value: ${value}. Expected sender->recipient.`);
  }
  return { fromId, toId };
}

export function agentMailboxReference(id: string, kindValue: string | undefined): AgentReference {
  const kind = kindValue !== undefined ? agentEndpointKindFromCli(kindValue) : undefined;
  return {
    id,
    ...(kind !== undefined ? { kind } : {}),
    ...(id.startsWith("agent:") || id.startsWith("subagent:")
      ? { agentId: id.slice(id.indexOf(":") + 1) }
      : {})
  };
}

export function agentMailboxDefaultKindForRole(role: AgentMailboxParticipantRole): AgentEndpointKind {
  if (role === "worker") return "subagent";
  if (role === "human") return "human";
  if (role === "tool") return "tool";
  return "agent";
}

export function agentEndpointKindFromCli(value: string): AgentEndpointKind {
  const normalized = value.trim().replace(/-/g, "_");
  if (
    normalized === "agent" ||
    normalized === "workflow_node" ||
    normalized === "subagent" ||
    normalized === "remote_agent" ||
    normalized === "human" ||
    normalized === "tool" ||
    normalized === "system"
  ) {
    return normalized;
  }
  throw new Error(`Unsupported agent endpoint kind: ${value}`);
}

function agentMailboxSessionStatusFromCli(value: string): AgentMailboxSessionStatus {
  const normalized = value.trim().replace(/-/g, "_");
  if (normalized === "open" || normalized === "paused" || normalized === "closed" || normalized === "archived") {
    return normalized;
  }
  throw new Error(`Unsupported agent mailbox session status: ${value}`);
}

export function agentMailboxRoleFromCli(value: string): AgentMailboxParticipantRole {
  const normalized = value.trim().replace(/-/g, "_");
  if (
    normalized === "main" ||
    normalized === "worker" ||
    normalized === "reviewer" ||
    normalized === "integrator" ||
    normalized === "observer" ||
    normalized === "tool" ||
    normalized === "human" ||
    normalized === "custom"
  ) {
    return normalized;
  }
  throw new Error(`Unsupported agent mailbox participant role: ${value}`);
}

function agentMailboxDeliveryStatusFromCli(value: string): AgentMailboxDeliveryStatus {
  const normalized = value.trim().replace(/-/g, "_");
  if (
    normalized === "queued" ||
    normalized === "claimed" ||
    normalized === "acknowledged" ||
    normalized === "blocked" ||
    normalized === "failed" ||
    normalized === "cancelled" ||
    normalized === "expired"
  ) {
    return normalized;
  }
  throw new Error(`Unsupported agent mailbox delivery status: ${value}`);
}

export function agentMailboxAcknowledgementStatusFromCli(value: string): AgentMailboxAcknowledgementStatus {
  const normalized = value.trim().replace(/-/g, "_");
  if (normalized === "received" || normalized === "handled" || normalized === "declined" || normalized === "blocked" || normalized === "failed") {
    return normalized;
  }
  throw new Error(`Unsupported agent mailbox acknowledgement status: ${value}`);
}

export function agentMessageIntentFromCli(value: string): AgentMessageIntent {
  const normalized = value.trim().replace(/-/g, "_");
  if (
    normalized === "request" ||
    normalized === "response" ||
    normalized === "handoff" ||
    normalized === "delegation" ||
    normalized === "status" ||
    normalized === "approval" ||
    normalized === "context" ||
    normalized === "negotiation" ||
    normalized === "event"
  ) {
    return normalized;
  }
  throw new Error(`Unsupported agent message intent: ${value}`);
}

export function agentMessagePriorityFromCli(value: string): "low" | "normal" | "high" | "urgent" {
  if (value === "low" || value === "normal" || value === "high" || value === "urgent") {
    return value;
  }
  throw new Error(`Unsupported agent message priority: ${value}`);
}

export function agentMessageConfidentialityFromCli(value: string): "public" | "internal" | "confidential" | "restricted" {
  if (value === "public" || value === "internal" || value === "confidential" || value === "restricted") {
    return value;
  }
  throw new Error(`Unsupported agent message confidentiality: ${value}`);
}

export function printAgentMailboxDelivery(input: {
  readonly storePath: string;
  readonly delivery: AgentMailboxDelivery;
  readonly json: boolean;
}): void {
  if (input.json) {
    writeJson({
      storePath: input.storePath,
      delivery: agentMailboxDeliveryToJson(input.delivery),
      summary: summarizeAgentMailboxDelivery(input.delivery)
    });
    return;
  }
  const summary = summarizeAgentMailboxDelivery(input.delivery);
  process.stdout.write([
    `Mailbox delivery: ${input.delivery.id}`,
    `Session: ${input.delivery.sessionId}`,
    `Status: ${input.delivery.status}`,
    `Route: ${summary.fromId} -> ${summary.toId}`,
    `Intent: ${input.delivery.message.intent}`,
    `Summary: ${summary.contentSummary}`,
    `Store: ${input.storePath}`
  ].join("\n") + "\n");
}

export function agentMailboxDeliveryTask(delivery: AgentMailboxDelivery, session: AgentMailboxSession, args: string[]): string {
  const override = valueAfter(args, "--task");
  if (override !== undefined) {
    return override;
  }
  const prefix = valueAfter(args, "--task-prefix");
  const content = agentMailboxContentText(delivery.message.content);
  const parts = [
    prefix,
    `Mailbox objective: ${session.objective}`,
    delivery.message.taskId !== undefined ? `Work item: ${delivery.message.taskId}` : undefined,
    delivery.threadId !== undefined ? `Thread: ${delivery.threadId}` : undefined,
    content
  ].filter((part): part is string => part !== undefined && part.trim() !== "");
  return parts.join("\n\n");
}

export function agentMailboxContentText(content: AgentMailboxDelivery["message"]["content"]): string {
  if (typeof content === "string") {
    return content;
  }
  return JSON.stringify(content, null, 2);
}

function printAgentMailboxSession(input: {
  readonly storePath: string;
  readonly session: AgentMailboxSession;
  /** Required: a summary computed over a defaulted empty array reports a false zero state. */
  readonly deliveries: readonly AgentMailboxDelivery[];
  readonly json: boolean;
}): void {
  if (input.json) {
    writeJson({
      storePath: input.storePath,
      session: agentMailboxSessionToJson(input.session),
      summary: summarizeAgentMailboxSession(input.session, input.deliveries)
    });
    return;
  }
  const summary = summarizeAgentMailboxSession(input.session, input.deliveries);
  process.stdout.write([
    `Mailbox session: ${input.session.id}`,
    `Status: ${input.session.status}`,
    `Objective: ${input.session.objective}`,
    `Participants: ${input.session.participants.map((participant) => `${participant.role}:${participant.endpoint.id}`).join(", ")}`,
    `Deliveries: ${summary.deliveryCount} (${summary.pendingCount} queued, ${summary.claimedCount} claimed, ${summary.acknowledgedCount} acknowledged)`,
    `Store: ${input.storePath}`
  ].join("\n") + "\n");
}

function printAgentMailboxSessionList(input: {
  readonly storePath: string;
  readonly sessions: readonly AgentMailboxSession[];
  readonly json: boolean;
}): void {
  if (input.json) {
    writeJson({
      storePath: input.storePath,
      sessions: input.sessions.map(agentMailboxSessionToJson)
    });
    return;
  }
  if (input.sessions.length === 0) {
    process.stdout.write(`No mailbox sessions in ${input.storePath}.\n`);
    return;
  }
  process.stdout.write(input.sessions.map((session) => `${session.id}\t${session.status}\t${session.objective}`).join("\n") + "\n");
}

function printAgentMailboxDeliveryList(input: {
  readonly storePath: string;
  readonly deliveries: readonly AgentMailboxDelivery[];
  readonly json: boolean;
}): void {
  if (input.json) {
    writeJson({
      storePath: input.storePath,
      deliveries: input.deliveries.map(agentMailboxDeliveryToJson),
      summaries: input.deliveries.map((delivery) => summarizeAgentMailboxDelivery(delivery))
    });
    return;
  }
  if (input.deliveries.length === 0) {
    process.stdout.write(`No mailbox deliveries in ${input.storePath}.\n`);
    return;
  }
  process.stdout.write(input.deliveries.map((delivery) => {
    const summary = summarizeAgentMailboxDelivery(delivery);
    return `${delivery.id}\t${delivery.sessionId}#${delivery.sequence}\t${delivery.status}\t${summary.fromId}->${summary.toId}\t${summary.contentSummary}`;
  }).join("\n") + "\n");
}

function printAgentMailboxHelp(): void {
  process.stdout.write(`omega agent-mailbox

Commands:
${renderFamilyHelp(AGENT_MAILBOX_COMMANDS)}

The mailbox is Omega's neutral agent-to-agent session bus. It stores durable sessions, ordered message deliveries, worker claims, acknowledgements, evidence refs, and snapshots. Runtime adapters can map terminal workers, remote peers, humans, or tools onto the same protocol without product-specific core primitives.
`);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

function firstPositionalArg(args: readonly string[], valueFlags: readonly string[] = []): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) {
      continue;
    }
    if (arg.startsWith("-")) {
      if (valueFlags.includes(arg)) {
        index += 1;
      }
      continue;
    }
    return arg;
  }
  return undefined;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function optionalInt(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (!value) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function jsonObjectArg(args: readonly string[], flag: string): JsonObject | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = JSON.parse(value) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error(`${flag} must be a JSON object.`);
  }
  return parsed;
}

function jsonValue(value: unknown): JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(jsonValue);
  }
  if (isJsonObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonValue(item)]));
  }
  throw new Error("Expected JSON value.");
}

async function readJsonFile(filePath: string): Promise<unknown> {
  return JSON.parse(await readFile(filePath, "utf8")) as unknown;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
