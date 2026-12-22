import { workflowRunMetadataWithoutClaim } from "@omega/core/leaf-utilities"; import type { AgentWorkflowRunOutput, JsonObject } from "@omega/core";
import type { StudioRunStatus } from "./run.js";

/**
 * Request-metadata namespaces Studio publishes on a newly started run, not all execution context. `channelHeldByStop`
 * (`{ admittedAt, heldAt, releasedAt }`, ISO times) is kept only on a run omega serve's own channel client started after
 * a deployment stop held its message; Studio drops it from every other start. `channelDelivery`
 * (`{ slackRetry?, duplicatesDropped? }`) follows the same rule.
 */
export const PUBLISHED_REQUEST_METADATA_KEYS = Object.freeze(["a2aTask", "channelHeldByStop", "channelStartedBy", "channelDelivery"] as const);

/** Copy only own allowlisted request fields; omitted namespaces produce no public metadata. */
export function publishedRequestMetadata(requestMetadata: JsonObject | undefined): JsonObject | undefined {
  if (requestMetadata === undefined) return undefined;
  const published: JsonObject = {};
  for (const key of PUBLISHED_REQUEST_METADATA_KEYS) {
    if (!Object.hasOwn(requestMetadata, key)) continue;
    const value = requestMetadata[key];
    if (value !== undefined) published[key] = value;
  }
  return Object.keys(published).length === 0 ? undefined : published;
}

function ownDataValue(record: unknown, key: string): unknown {
  if (typeof record !== "object" || record === null) return undefined;
  const field = Object.getOwnPropertyDescriptor(record, key);
  return field !== undefined && Object.hasOwn(field, "value") ? field.value : undefined;
}

const REFUSAL_KINDS: readonly unknown[] = ["policy", "setup", "trust", "limit", "auth", "input"];

/** A runner result's terminal refusal in its exact shape (own data fields, each in its type), or undefined without a known kind. */
function publishedRefusal(value: unknown): JsonObject | undefined {
  const kind = ownDataValue(value, "kind");
  if (!REFUSAL_KINDS.includes(kind)) return undefined;
  const refusal: JsonObject = { kind: kind as string };
  for (const key of ["code", "cause", "next", "docs"]) {
    const field = ownDataValue(value, key);
    if (typeof field === "string") refusal[key] = field;
  }
  const retryable = ownDataValue(value, "retryable");
  if (typeof retryable === "boolean") refusal.retryable = retryable;
  return refusal;
}

/**
 * Publish record metadata, not execution input. On a failed, refused or cancelled view the refusal namespace
 * is reserved: old records may have copied caller data into either metadata bag. Only a failed or refused
 * runner result's dedicated terminal field can publish a refusal (its kind and envelope fields); cancellation is Studio's decision.
 */
export function publicRunMetadata(metadata: JsonObject | undefined, status: StudioRunStatus, run?: AgentWorkflowRunOutput): JsonObject | undefined {
  const published = workflowRunMetadataWithoutClaim(metadata);
  const ended = status === "failed" || status === "refused";
  if (!ended && status !== "cancelled") return published;
  const refusal = ended && ownDataValue(run, "status") === status ? publishedRefusal(ownDataValue(run, "refusal")) : undefined;
  if (refusal !== undefined) return { ...published, refusal };
  if (published === undefined || !Object.hasOwn(published, "refusal")) return published;
  const clean = { ...published };
  delete clean.refusal;
  return Object.keys(clean).length > 0 ? clean : undefined;
}
