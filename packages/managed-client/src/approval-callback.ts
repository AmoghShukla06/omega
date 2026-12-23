// @omega/managed-client/approval-callback (internal) - Node-only sender and contracts for managed approval webhooks.

import { Buffer } from "node:buffer";
import { createHmac } from "node:crypto";
import { seg } from "./path-segment.js";

export const OMEGA_WORKSPACE_APPROVAL_CALLBACK_SCHEMA_VERSION = "omega-approval-callback/v1" as const;
export const OMEGA_WORKSPACE_APPROVAL_CALLBACK_MAX_BODY_BYTES = 64 * 1024;

const MAX_ID_BYTES = 256;
const MAX_REASON_BYTES = 2_000;
const REQUEST_ID_PATTERN = /^req_[0-9a-f]{32}$/u;

export type OmegaWorkspaceApprovalCallbackDecision = "approve" | "deny";
export type OmegaWorkspaceApprovalTaskStatus =
  | "queued"
  | "running"
  | "awaiting_approval"
  | "completed"
  | "failed"
  | "denied"
  | "canceled";

export interface OmegaWorkspaceApprovalCallbackTenantScope {
  readonly kind: "tenant";
  readonly accountId: string;
  readonly orgId?: string;
  readonly workspaceId?: string;
}

export interface OmegaWorkspaceApprovalRequested {
  readonly id: string;
  readonly taskId: string;
  readonly agentId: string;
  readonly stepIndex: number;
  readonly command: readonly string[];
  readonly reason: string;
  readonly requestedAt: string;
  readonly approvers: readonly string[];
}

export interface OmegaWorkspaceApprovalResolved {
  readonly id: string;
  readonly stepIndex: number;
  readonly status: "approved" | "denied";
  readonly decidedBy?: string;
  readonly decidedAt: string;
  readonly reason?: string;
}

export interface OmegaWorkspaceApprovalWebhookWorkspace {
  readonly conversationId: string;
  readonly accountId: string;
  readonly messageId?: string;
  readonly title?: string;
  readonly mode?: "agent" | "society";
}

export interface OmegaWorkspaceApprovalWebhookSpend {
  readonly costUsd: number;
  readonly tokens: number;
}

export interface OmegaWorkspaceApprovalWebhookTask<Status extends OmegaWorkspaceApprovalTaskStatus> {
  readonly id: string;
  readonly agentId: string;
  readonly title: string;
  readonly status: Status;
  readonly inputKind: "command-plan" | "agent-goal";
  readonly cursor: number;
  readonly spend: OmegaWorkspaceApprovalWebhookSpend;
}

interface OmegaWorkspaceApprovalTaskEventBase<
  Type extends "awaiting_approval" | "approved" | "denied",
  Status extends OmegaWorkspaceApprovalTaskStatus
> {
  readonly protocol: "omega-agent-task/v0";
  readonly taskId: string;
  readonly agentId: string;
  readonly seq: number;
  readonly type: Type;
  readonly at: string;
  readonly status: Status;
  readonly cursor?: number;
  readonly reason?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface OmegaWorkspaceApprovalRequestedTaskEvent
  extends OmegaWorkspaceApprovalTaskEventBase<"awaiting_approval", "awaiting_approval"> {
  readonly approvalRequest: OmegaWorkspaceApprovalRequested;
}

export type OmegaWorkspaceApprovalResolvedTaskEvent =
  | (OmegaWorkspaceApprovalTaskEventBase<"approved", "running"> & {
      readonly approval: OmegaWorkspaceApprovalResolved & { readonly status: "approved" };
    })
  | (OmegaWorkspaceApprovalTaskEventBase<"denied", "denied"> & {
      readonly approval: OmegaWorkspaceApprovalResolved & { readonly status: "denied" };
      readonly result?: unknown;
    });

interface OmegaWorkspaceApprovalWebhookMetadataBase<
  EventType extends "approval.requested" | "approval.resolved",
  TaskEventType extends "awaiting_approval" | "approved" | "denied",
  TaskStatus extends OmegaWorkspaceApprovalTaskStatus
> {
  readonly eventType: EventType;
  readonly workspaceConversationId: string;
  readonly taskEventType: TaskEventType;
  readonly taskSeq: number;
  readonly taskStatus: TaskStatus;
  readonly workspaceAccountId: string;
  readonly workspaceMessageId?: string;
}

export type OmegaWorkspaceApprovalRequestedWebhookMetadata = OmegaWorkspaceApprovalWebhookMetadataBase<
  "approval.requested",
  "awaiting_approval",
  "awaiting_approval"
>;

export type OmegaWorkspaceApprovalResolvedWebhookMetadata =
  | OmegaWorkspaceApprovalWebhookMetadataBase<"approval.resolved", "approved", "running">
  | OmegaWorkspaceApprovalWebhookMetadataBase<"approval.resolved", "denied", "denied">;

export interface OmegaWorkspaceApprovalRequestedWebhookPayload {
  readonly schemaVersion: "omega-workspace/v1";
  readonly eventType: "approval.requested";
  readonly workspace: OmegaWorkspaceApprovalWebhookWorkspace;
  readonly task: OmegaWorkspaceApprovalWebhookTask<"awaiting_approval">;
  readonly taskEvent: OmegaWorkspaceApprovalRequestedTaskEvent;
  readonly approval: OmegaWorkspaceApprovalRequested;
}

export type OmegaWorkspaceApprovalResolvedWebhookPayload =
  | {
      readonly schemaVersion: "omega-workspace/v1";
      readonly eventType: "approval.resolved";
      readonly workspace: OmegaWorkspaceApprovalWebhookWorkspace;
      readonly task: OmegaWorkspaceApprovalWebhookTask<"running">;
      readonly taskEvent: Extract<OmegaWorkspaceApprovalResolvedTaskEvent, { readonly type: "approved" }>;
      readonly approval: OmegaWorkspaceApprovalResolved & { readonly status: "approved" };
    }
  | {
      readonly schemaVersion: "omega-workspace/v1";
      readonly eventType: "approval.resolved";
      readonly workspace: OmegaWorkspaceApprovalWebhookWorkspace;
      readonly task: OmegaWorkspaceApprovalWebhookTask<"denied">;
      readonly taskEvent: Extract<OmegaWorkspaceApprovalResolvedTaskEvent, { readonly type: "denied" }>;
      readonly approval: OmegaWorkspaceApprovalResolved & { readonly status: "denied" };
    };

interface OmegaWorkspaceApprovalWebhookEventBase<Metadata, Payload> {
  readonly scope: OmegaWorkspaceApprovalCallbackTenantScope;
  readonly id: string;
  readonly seq: number;
  readonly at: string;
  readonly dedupeKey: string;
  readonly agentId: string;
  readonly taskId: string;
  readonly channelId: "managed-runs";
  readonly channelKind: "managed.lifecycle";
  readonly eventId: string;
  readonly metadata: Metadata;
  readonly payload: Payload;
}

export type OmegaWorkspaceApprovalRequestedWebhookEvent = OmegaWorkspaceApprovalWebhookEventBase<
  OmegaWorkspaceApprovalRequestedWebhookMetadata,
  OmegaWorkspaceApprovalRequestedWebhookPayload
>;

export type OmegaWorkspaceApprovalResolvedWebhookEvent = OmegaWorkspaceApprovalWebhookEventBase<
  OmegaWorkspaceApprovalResolvedWebhookMetadata,
  OmegaWorkspaceApprovalResolvedWebhookPayload
>;

export type OmegaWorkspaceApprovalWebhookEvent =
  | OmegaWorkspaceApprovalRequestedWebhookEvent
  | OmegaWorkspaceApprovalResolvedWebhookEvent;

interface OmegaWorkspaceApprovalWebhookEnvelopeBase<Event> {
  readonly schemaVersion: "os-channels/v1";
  readonly scope: OmegaWorkspaceApprovalCallbackTenantScope;
  readonly channelId: "managed-runs";
  readonly deliveryId: string;
  readonly event: Event;
}

export type OmegaWorkspaceApprovalRequestedWebhookEnvelope =
  OmegaWorkspaceApprovalWebhookEnvelopeBase<OmegaWorkspaceApprovalRequestedWebhookEvent>;
export type OmegaWorkspaceApprovalResolvedWebhookEnvelope =
  OmegaWorkspaceApprovalWebhookEnvelopeBase<OmegaWorkspaceApprovalResolvedWebhookEvent>;
export type OmegaWorkspaceApprovalWebhookEnvelope =
  | OmegaWorkspaceApprovalRequestedWebhookEnvelope
  | OmegaWorkspaceApprovalResolvedWebhookEnvelope;

// Short aliases keep event-handler imports readable while the workspace-prefixed names remain unambiguous.
export type OmegaApprovalRequestedWebhookEvent = OmegaWorkspaceApprovalRequestedWebhookEvent;
export type OmegaApprovalResolvedWebhookEvent = OmegaWorkspaceApprovalResolvedWebhookEvent;
export type OmegaApprovalRequestedWebhookEnvelope = OmegaWorkspaceApprovalRequestedWebhookEnvelope;
export type OmegaApprovalResolvedWebhookEnvelope = OmegaWorkspaceApprovalResolvedWebhookEnvelope;

export interface OmegaWorkspaceApprovalDecisionCallbackBody {
  readonly schemaVersion: typeof OMEGA_WORKSPACE_APPROVAL_CALLBACK_SCHEMA_VERSION;
  readonly scope: OmegaWorkspaceApprovalCallbackTenantScope;
  readonly channelId: "managed-runs";
  readonly subscriptionId: string;
  readonly deliveryId: string;
  readonly requestEventId: string;
  readonly decisionId: string;
  readonly decision: OmegaWorkspaceApprovalCallbackDecision;
  readonly reason?: string;
}

export interface OmegaWorkspaceApprovalDecisionCallbackInput
  extends Omit<OmegaWorkspaceApprovalDecisionCallbackBody, "schemaVersion" | "channelId"> {
  readonly approvalId: string;
}

export interface OmegaWorkspaceApprovalDecisionCallbackReceipt {
  readonly schemaVersion: typeof OMEGA_WORKSPACE_APPROVAL_CALLBACK_SCHEMA_VERSION;
  readonly status: "applied" | "duplicate";
  readonly duplicate: boolean;
  readonly receiptDuplicate: boolean;
  readonly decisionDuplicate: boolean;
  readonly approvalId: string;
  readonly decisionId: string;
  readonly requestEventId: string;
  readonly deliveryId: string;
  readonly decision: OmegaWorkspaceApprovalCallbackDecision;
  readonly approver: string;
  readonly acceptedAt: string;
  readonly decidedAt: string;
  readonly callbackReceiptId: string;
  readonly request_id?: string;
}

export interface OmegaWorkspaceApprovalCallbackSenderOptions {
  /** Omega server origin, for example `https://api.omega.example`. Paths, credentials, query, and fragments are rejected. */
  readonly baseUrl: string | URL;
  readonly signingSecret: string;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
}

export type OmegaWorkspaceApprovalCallbackErrorCode =
  | "invalid_request"
  | "transport_error"
  | "http_error"
  | "invalid_receipt";

export class OmegaWorkspaceApprovalCallbackError extends Error {
  readonly code: OmegaWorkspaceApprovalCallbackErrorCode;
  readonly status?: number;

  constructor(code: OmegaWorkspaceApprovalCallbackErrorCode, message: string, status?: number) {
    super(message);
    this.name = "OmegaWorkspaceApprovalCallbackError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

/**
 * Send one signed approval decision. The helper performs one physical fetch, never attaches Bearer auth,
 * and uses the same single JSON serialization for both HMAC input and the transmitted request body.
 */
export async function sendWorkspaceApprovalDecisionCallback(
  input: OmegaWorkspaceApprovalDecisionCallbackInput,
  options: OmegaWorkspaceApprovalCallbackSenderOptions
): Promise<OmegaWorkspaceApprovalDecisionCallbackReceipt> {
  const normalized = normalizeCallbackInput(input);
  const secret = signingSecret(options.signingSecret);
  const canonicalPath = workspaceApprovalCallbackPath(normalized.approvalId);
  const body: OmegaWorkspaceApprovalDecisionCallbackBody = {
    schemaVersion: OMEGA_WORKSPACE_APPROVAL_CALLBACK_SCHEMA_VERSION,
    scope: normalized.scope,
    channelId: "managed-runs",
    subscriptionId: normalized.subscriptionId,
    deliveryId: normalized.deliveryId,
    requestEventId: normalized.requestEventId,
    decisionId: normalized.decisionId,
    decision: normalized.decision,
    ...(normalized.reason !== undefined ? { reason: normalized.reason } : {})
  };
  const rawBody = JSON.stringify(body);
  if (Buffer.byteLength(rawBody, "utf8") > OMEGA_WORKSPACE_APPROVAL_CALLBACK_MAX_BODY_BYTES) {
    invalidRequest(`Approval callback body exceeds ${OMEGA_WORKSPACE_APPROVAL_CALLBACK_MAX_BODY_BYTES} UTF-8 bytes.`);
  }

  const nowMs = (options.now ?? Date.now)();
  if (!Number.isFinite(nowMs) || nowMs < 0) invalidRequest("Approval callback clock must return non-negative milliseconds.");
  const timestamp = String(Math.floor(nowMs / 1_000));
  const signature = `sha256=${createHmac("sha256", secret)
    .update(workspaceApprovalCallbackSignaturePayload(timestamp, normalized.decisionId, canonicalPath, rawBody), "utf8")
    .digest("hex")}`;
  const fetchFn = options.fetch ?? globalThis.fetch;
  if (typeof fetchFn !== "function") invalidRequest("A server-side fetch implementation is required.");

  let response: Response;
  try {
    response = await fetchFn(callbackUrl(options.baseUrl, canonicalPath), {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        "idempotency-key": normalized.decisionId,
        "x-omega-signature-timestamp": timestamp,
        "x-omega-signature-256": signature
      },
      body: rawBody,
      ...(options.signal !== undefined ? { signal: options.signal } : {})
    });
  } catch (error) {
    throw new OmegaWorkspaceApprovalCallbackError(
      "transport_error",
      `Approval callback transport failed: ${redactSecret(errorMessage(error), secret)}`
    );
  }

  let responseText: string;
  try {
    responseText = await response.text();
  } catch (error) {
    throw new OmegaWorkspaceApprovalCallbackError(
      "transport_error",
      `Approval callback response could not be read: ${redactSecret(errorMessage(error), secret)}`,
      response.status
    );
  }
  const value = parseJson(responseText);
  if (!response.ok) {
    throw new OmegaWorkspaceApprovalCallbackError(
      "http_error",
      redactSecret(callbackHttpErrorMessage(response.status, value), secret),
      response.status
    );
  }
  return validateCallbackReceipt(value, normalized);
}

export function workspaceApprovalCallbackPath(approvalId: string): string {
  const id = canonicalText(approvalId, "approvalId", MAX_ID_BYTES);
  if (id === "." || id === "..") invalidRequest('approvalId must not be "." or "..".');
  return `/workspace/approvals/${seg(id)}/callback`;
}

export function workspaceApprovalCallbackSignaturePayload(
  timestamp: string,
  decisionId: string,
  canonicalPath: string,
  rawBody: string
): string {
  return `v1\n${timestamp}\n${decisionId}\nPOST\n${canonicalPath}\n${rawBody}`;
}

function normalizeCallbackInput(input: OmegaWorkspaceApprovalDecisionCallbackInput): OmegaWorkspaceApprovalDecisionCallbackInput {
  if (!isRecord(input)) invalidRequest("Approval callback input must be one object.");
  const approvalId = canonicalText(input.approvalId, "approvalId", MAX_ID_BYTES);
  const scope = tenantScope(input.scope);
  const subscriptionId = canonicalText(input.subscriptionId, "subscriptionId", MAX_ID_BYTES);
  const deliveryId = canonicalText(input.deliveryId, "deliveryId", MAX_ID_BYTES);
  const requestEventId = canonicalText(input.requestEventId, "requestEventId", MAX_ID_BYTES);
  const decisionId = canonicalText(input.decisionId, "decisionId", MAX_ID_BYTES);
  if (input.decision !== "approve" && input.decision !== "deny") {
    invalidRequest('Approval callback decision must be "approve" or "deny".');
  }
  if (input.reason !== undefined && typeof input.reason !== "string") {
    invalidRequest("Approval callback reason must be a string when supplied.");
  }
  if (input.reason !== undefined && Buffer.byteLength(input.reason, "utf8") > MAX_REASON_BYTES) {
    invalidRequest(`Approval callback reason must be at most ${MAX_REASON_BYTES} UTF-8 bytes.`);
  }
  return {
    approvalId,
    scope,
    subscriptionId,
    deliveryId,
    requestEventId,
    decisionId,
    decision: input.decision,
    ...(input.reason !== undefined ? { reason: input.reason } : {})
  };
}

function tenantScope(value: unknown): OmegaWorkspaceApprovalCallbackTenantScope {
  if (!isRecord(value)) invalidRequest("Approval callback scope must be one tenant scope.");
  const allowed = new Set(["kind", "accountId", "orgId", "workspaceId"]);
  if (Object.keys(value).some((key) => !allowed.has(key)) || value.kind !== "tenant") {
    invalidRequest("Approval callback scope must be one strict tenant scope.");
  }
  const accountId = canonicalText(value.accountId, "scope.accountId", MAX_ID_BYTES);
  const orgId = optionalCanonicalText(value.orgId, "scope.orgId", MAX_ID_BYTES);
  const workspaceId = optionalCanonicalText(value.workspaceId, "scope.workspaceId", MAX_ID_BYTES);
  return {
    kind: "tenant",
    accountId,
    ...(orgId !== undefined ? { orgId } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {})
  };
}

function signingSecret(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) invalidRequest("A non-empty approval callback signing secret is required.");
  return value;
}

function callbackUrl(baseUrl: string | URL, canonicalPath: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    invalidRequest("Approval callback baseUrl must be an absolute HTTP(S) origin.");
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.pathname !== "/" ||
    url.search.length > 0 ||
    url.hash.length > 0
  ) {
    invalidRequest("Approval callback baseUrl must be an HTTP(S) origin without credentials, path, query, or fragment.");
  }
  return `${url.origin}${canonicalPath}`;
}

function validateCallbackReceipt(
  value: unknown,
  expected: OmegaWorkspaceApprovalDecisionCallbackInput
): OmegaWorkspaceApprovalDecisionCallbackReceipt {
  if (!isRecord(value)) invalidReceipt("Approval callback response must be one JSON object.");
  assertExactKeys(value, [
    "schemaVersion",
    "status",
    "duplicate",
    "receiptDuplicate",
    "decisionDuplicate",
    "approvalId",
    "decisionId",
    "requestEventId",
    "deliveryId",
    "decision",
    "approver",
    "acceptedAt",
    "decidedAt",
    "callbackReceiptId",
    "request_id"
  ]);
  if (value.schemaVersion !== OMEGA_WORKSPACE_APPROVAL_CALLBACK_SCHEMA_VERSION) {
    invalidReceipt(`Approval callback response schemaVersion must be ${OMEGA_WORKSPACE_APPROVAL_CALLBACK_SCHEMA_VERSION}.`);
  }
  if (value.approvalId !== expected.approvalId) invalidReceipt("Approval callback receipt approvalId does not match the request.");
  if (value.decisionId !== expected.decisionId) invalidReceipt("Approval callback receipt decisionId does not match the request.");
  if (value.requestEventId !== expected.requestEventId) invalidReceipt("Approval callback receipt requestEventId does not match the request.");
  if (value.deliveryId !== expected.deliveryId) invalidReceipt("Approval callback receipt deliveryId does not match the request.");
  if (value.decision !== expected.decision) invalidReceipt("Approval callback receipt decision does not match the request.");
  if (value.approver !== `webhook:${expected.subscriptionId}`) {
    invalidReceipt("Approval callback receipt approver does not match the signed subscription.");
  }
  if (typeof value.receiptDuplicate !== "boolean" || typeof value.decisionDuplicate !== "boolean") {
    invalidReceipt("Approval callback receipt replay flags must be booleans.");
  }
  const durableDuplicate = value.receiptDuplicate && value.decisionDuplicate;
  if (value.duplicate !== durableDuplicate || value.status !== (durableDuplicate ? "duplicate" : "applied")) {
    invalidReceipt("Approval callback receipt status and replay flags are inconsistent.");
  }
  timestamp(value.acceptedAt, "acceptedAt");
  timestamp(value.decidedAt, "decidedAt");
  canonicalText(value.callbackReceiptId, "callbackReceiptId", MAX_ID_BYTES, invalidReceipt);
  if (value.request_id !== undefined && (typeof value.request_id !== "string" || !REQUEST_ID_PATTERN.test(value.request_id))) {
    invalidReceipt("Approval callback receipt request_id is invalid.");
  }
  return value as unknown as OmegaWorkspaceApprovalDecisionCallbackReceipt;
}

function assertExactKeys(value: Record<string, unknown>, allowedKeys: readonly string[]): void {
  const allowed = new Set(allowedKeys);
  const unexpected = Object.keys(value).find((key) => !allowed.has(key));
  if (unexpected !== undefined) invalidReceipt(`Approval callback receipt contains unsupported field: ${unexpected}.`);
  const optional = new Set(["request_id"]);
  const missing = allowedKeys.find((key) => !optional.has(key) && !Object.prototype.hasOwnProperty.call(value, key));
  if (missing !== undefined) invalidReceipt(`Approval callback receipt is missing required field: ${missing}.`);
}

function timestamp(value: unknown, label: string): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    invalidReceipt(`Approval callback receipt ${label} must be an ISO timestamp.`);
  }
  return value;
}

function canonicalText(
  value: unknown,
  label: string,
  maxBytes: number,
  fail: (message: string) => never = invalidRequest
): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value !== value.trim() ||
    Buffer.byteLength(value, "utf8") > maxBytes
  ) {
    fail(`${label} must be canonical non-empty text of at most ${maxBytes} UTF-8 bytes.`);
  }
  return value;
}

function optionalCanonicalText(value: unknown, label: string, maxBytes: number): string | undefined {
  return value === undefined ? undefined : canonicalText(value, label, maxBytes);
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function callbackHttpErrorMessage(status: number, value: unknown): string {
  if (isRecord(value) && isRecord(value.error)) {
    const code = typeof value.error.code === "string" ? ` (${value.error.code})` : "";
    const message = typeof value.error.message === "string" ? `: ${value.error.message}` : "";
    return `Approval callback failed with HTTP ${status}${code}${message}`;
  }
  return `Approval callback failed with HTTP ${status}.`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function redactSecret(value: string, secret: string): string {
  return value.split(secret).join("[REDACTED]");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalidRequest(message: string): never {
  throw new OmegaWorkspaceApprovalCallbackError("invalid_request", message);
}

function invalidReceipt(message: string): never {
  throw new OmegaWorkspaceApprovalCallbackError("invalid_receipt", message);
}
