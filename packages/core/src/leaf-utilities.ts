/**
 * Helpers that `@omega/sdk`, `@omega/studio-protocol` and the deploy client import without the `@omega/core` root
 * barrel, as one entry point that loads all of them (about 270 modules) when any one is imported: secret masking and
 * redaction, trace events, the proxy-aware fetch, canonical JSON, ids, the run-control model, the workflow-run claim
 * key, breakpoint pauses and approval requests.
 *
 * Most of those modules come from `workflowRunApprovalRequests`. Every name is the same value the root exports (the
 * same module), so mixing the two import paths is safe. Node-only: the proxy-aware fetch uses `node:http`,
 * `node:https` and `node:tls`.
 */

// Loaded for its side effect: it records the `fetch` that `globalThis` holds now, so the alert webhook's DNS check
// sees the same native `fetch` as when `@omega/sdk` loaded the root barrel.
import "./native-fetch.js";

export {
  maskKnownSecretSpellings,
  maskKnownSecretSpellingsInJson,
  secretValueSpellingsOf,
} from "./provider-secret-mask.js";
export {
  isSensitiveSecretFieldName,
  REDACTED_PLACEHOLDER,
  redactSecretsInText,
} from "./secret-redaction.js";
export { traceEvent } from "./tracing.js";
export { envProxyFetch } from "./env-proxy-fetch.js";
export { canonicalJson } from "./canonical-json.js";
export { createId } from "./id.js";
export * from "./run-control.js";
export {
  WORKFLOW_RUN_CLAIM_METADATA_KEY,
  workflowRunMetadataWithoutClaim,
} from "./workflow-run-claim.js";
export { workflowRunBreakpointPause } from "./workflow-breakpoints.js";
export { workflowRunApprovalRequests } from "./workflow-runs.js";
