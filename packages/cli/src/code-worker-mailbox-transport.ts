import {
  FileAgentMailboxStore,
  type AgentMailboxAcknowledgementGuardOptions,
  type AgentMailboxClaimOptions,
  type AgentMailboxDelivery,
  type AgentMailboxDeliveryFilter,
  type AgentMailboxSnapshot,
  type AgentReference,
  type CreateAgentMailboxAcknowledgementInput,
  type JsonObject
} from "@omega/core";
import {
  acknowledgeRemoteAgentMailboxDelivery,
  claimRemoteAgentMailboxDelivery,
  getRemoteAgentMailboxSnapshot,
  type OmegaCliServerAuth
} from "./omega-server-client.js";
import { acknowledgeMailboxWithLockRetry } from "./agent-mailbox-ack-retry.js";

export type CodeWorkerMailboxTransport =
  | { readonly kind: "file"; readonly mailboxStorePath: string }
  | { readonly kind: "server"; readonly serverUrl: string; readonly auth: OmegaCliServerAuth };

export function codeWorkerMailboxTransportToJson(transport: CodeWorkerMailboxTransport): JsonObject {
  return transport.kind === "server"
    ? { serverUrl: transport.serverUrl }
    : { mailboxStorePath: transport.mailboxStorePath };
}

export async function claimCodeWorkerMailboxDelivery(
  transport: CodeWorkerMailboxTransport,
  sessionId: string,
  filter: AgentMailboxDeliveryFilter,
  claimer: AgentReference,
  options: AgentMailboxClaimOptions
): Promise<AgentMailboxDelivery | undefined> {
  if (transport.kind === "server") {
    return claimRemoteAgentMailboxDelivery(transport.serverUrl, transport.auth, sessionId, {
      to: filter.toId,
      threadId: filter.threadId,
      now: filter.now,
      claimer,
      leaseMs: options.leaseMs,
      metadata: options.metadata
    });
  }
  return new FileAgentMailboxStore(transport.mailboxStorePath).claimNextDelivery(
    filter,
    claimer,
    options
  );
}

export async function acknowledgeCodeWorkerMailboxDelivery(
  transport: CodeWorkerMailboxTransport,
  deliveryId: string,
  acknowledgement: CreateAgentMailboxAcknowledgementInput,
  options: Pick<AgentMailboxAcknowledgementGuardOptions, "caller"> = {}
): Promise<AgentMailboxDelivery> {
  if (transport.kind === "server") {
    return acknowledgeRemoteAgentMailboxDelivery(transport.serverUrl, transport.auth, deliveryId, toJsonObject(acknowledgement));
  }
  return acknowledgeMailboxWithLockRetry(() =>
    new FileAgentMailboxStore(transport.mailboxStorePath).acknowledgeDelivery(
      deliveryId,
      acknowledgement,
      options
    )
  );
}

export async function codeWorkerMailboxSnapshot(
  transport: CodeWorkerMailboxTransport,
  sessionId: string,
  options: { readonly caller?: AgentReference } = {}
): Promise<AgentMailboxSnapshot> {
  if (transport.kind === "server") {
    return getRemoteAgentMailboxSnapshot(transport.serverUrl, transport.auth, sessionId);
  }
  return new FileAgentMailboxStore(transport.mailboxStorePath).snapshot(sessionId, options);
}

function toJsonObject(value: unknown): JsonObject {
  const parsed = JSON.parse(JSON.stringify(value)) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error("Expected JSON object.");
  }
  return parsed;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
