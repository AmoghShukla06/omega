// Copies of one approval step can share an approval ID (parallel reviews in a child workflow). Only a bound ID
// (`approval:v1:...`) names one of them, and Core refuses a stored bound ID once that approval is no longer pending. So
// Studio keeps such a decision under its own metadata key, never in `workflowApprovals`, and records on the run which
// copy the shared ID named, so that the ID cannot decide the copy left.

import type {
  JsonObject,
  JsonValue,
  WorkflowApprovalRequest,
  WorkflowRunRecord,
} from "@omega/core";
import { ownField } from "../own-fields.js";

/** Run metadata that holds the decisions `workflowApprovals` cannot, by bound ID. Server-owned; never executed. */
export const STUDIO_BOUND_APPROVALS = "studioBoundApprovals";
/** Core's run metadata: the one approval each shared approval ID may name (`workflowApprovalRequest`). */
const ALIAS_RECEIPTS = "workflowApprovalAliasReceipts";

interface BoundApproval extends JsonObject {
  readonly approvalId: string;
  readonly decision: JsonValue;
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isBoundApproval = (entry: [string, JsonValue]): entry is [string, BoundApproval] =>
  isObject(entry[1]) &&
  typeof ownField(entry[1], "approvalId") === "string" &&
  ownField(entry[1], "decision") !== undefined;

/** The decisions a run keeps by bound ID. */
export function boundApprovals(metadata: unknown): ReadonlyMap<string, BoundApproval> {
  const kept = isObject(metadata) ? ownField(metadata, STUDIO_BOUND_APPROVALS) : undefined;
  return new Map(Object.entries(isObject(kept) ? kept : {}).filter(isBoundApproval));
}

export function withBoundApproval(
  metadata: JsonObject,
  gate: WorkflowApprovalRequest,
  decision: JsonValue,
): JsonObject {
  const kept = Object.fromEntries(boundApprovals(metadata));
  return {
    ...metadata,
    [STUDIO_BOUND_APPROVALS]: { ...kept, [gate.id]: { approvalId: gate.approvalId, decision } },
  };
}

/** The record metadata that stops a shared approval ID from deciding another copy. The first copy an ID named is kept. */
export function boundApprovalReceipts(
  record: WorkflowRunRecord,
  input: { readonly metadata?: JsonObject },
): JsonObject {
  const saved =
    record.metadata === undefined ? undefined : ownField(record.metadata, ALIAS_RECEIPTS);
  const receipts = {
    ...Object.fromEntries(
      [...boundApprovals(input.metadata)].map(([id, { approvalId }]) => [approvalId, id]),
    ),
    ...(isObject(saved) ? saved : {}),
  };
  return Object.keys(receipts).length === 0 ? {} : { [ALIAS_RECEIPTS]: receipts };
}
