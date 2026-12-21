import { canonicalJson } from "./canonical-json.js";
import { createHash, createPublicKey, timingSafeEqual } from "node:crypto";
// Removed imported CryptoJsonWebKey
import { readBoundedText, withDeadline } from "./http-limits.js";
import { activeTraceHeaders, fetchKeepingTraceOnOrigin } from "./trace-context/active-trace-headers.js";
import {
  A2A_AGENT_CARD_SIGNATURE_ALGORITHMS,
  a2aAgentCardKeyAlgorithmMessage, a2aAgentCardKeyConfigurationProblems, a2aAgentCardSignatureHeaderRefusal,
  a2aHs256SecretLengthProblem, a2aOctKeySecret, bindA2AAgentCardSigningKey,
  verifyA2AAgentCardJws
} from "./a2a-signature-keys.js";

/** Every A2A call is bounded; see {@link A2AHttpClientOptions.timeoutMs} and {@link A2AHttpClientOptions.maxResponseBytes}. */
const A2A_DEFAULT_TIMEOUT_MS = 120_000;
const A2A_DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const a2aError = (message: string): A2AClientError => new A2AClientError(message);
/** Declared extension URIs, deduplicated in order. Each must be one absolute URI with no comma, space or control character, so the header stays one list. */
function declaredA2aExtensions(list: readonly string[] | undefined): string[] {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.some((uri) => typeof uri !== "string" || !/^[A-Za-z][A-Za-z0-9+.-]*:[^\s,\x00-\x1f\x7f]+$/.test(uri))) {
    throw a2aError("A2A extensions refused: each must be an absolute URI.");
  }
  return [...new Set(list)];
}
const withA2aDeadline = <T>(label: string, timeoutMs: number, outer: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> => withDeadline(label, timeoutMs, outer, run, a2aError);
const readBoundedA2aText = (response: Response, maxBytes: number, label: string): Promise<string> => readBoundedText(response, maxBytes, label, a2aError);
import {
  agentInteractionEventToJson,
  agentMessageToJson,
  agentReference,
  agentTaskToJson,
  createAgentEndpoint,
  createAgentInteractionEvent,
  createAgentMessage,
  createAgentTask,
  type AgentEndpoint,
  type AgentInteractionEvent,
  type AgentMessage,
  type AgentReference,
  type AgentTask,
  type AgentTaskStatus,
  type InteractionTrace
} from "./agent-communication.js";
import {
  createAgentEndpointFromA2aAgentCard,
  createAgentMessageFromA2aMessage,
  createInteractionTraceFromA2aTask
} from "./agent-interaction-adapters.js";
import { createId, nowIso } from "./id.js";
import { ownField, regExpReplace, regExpTest, setOwn } from "./own-fields.js";
import {
  knownSecretValuesNow, maskKnownSecretSpellings, maskKnownSecretSpellingsInJson,
  secretValueSpellings, secretValueSpellingsOf
} from "./provider-secret-mask.js";
import { isSensitiveSecretFieldName, REDACTED_PLACEHOLDER } from "./secret-redaction.js";
import type { A2ADeliveryLedger } from "./a2a-delivery-ledger.js";
import type { ContentPart, JsonObject, JsonValue, TraceEvent, TraceSink } from "./types.js";

export type A2AJsonRpcId = string | number;
export type A2AJsonRpcMethod =
  | "message/send"
  | "message/stream"
  | "tasks/get"
  | "tasks/cancel"
  | "tasks/resubscribe"
  | "tasks/pushNotificationConfig/set"
  | "tasks/pushNotificationConfig/get"
  | "tasks/pushNotificationConfig/list"
  | "tasks/pushNotificationConfig/delete"
  | "agent/authenticatedExtendedCard"
  | "GetExtendedAgentCard";

export type A2AExtendedAgentCardMode = "json-rpc" | "legacy-json-rpc" | "http" | "legacy-http";
export type A2AAuthPolicyMode = "off" | "inspect" | "enforce";
export type A2AAuthPolicyInput = A2AAuthPolicyMode | A2AAuthPolicyOptions;
export type A2AAgentCardSignaturePolicyMode = "off" | "inspect" | "enforce";
export type A2AAgentCardSignaturePolicyInput = A2AAgentCardSignaturePolicyMode | A2AAgentCardSignaturePolicyOptions;

export interface A2AAuthPolicyOptions {
  readonly mode?: A2AAuthPolicyMode;
  readonly requireAuthentication?: boolean;
}

export interface A2AAgentCardTrustedKey {
  readonly kid: string;
  readonly key: string;
  /** Pins the key to one algorithm its material allows; without it the key verifies its whole family. */
  readonly alg?: string;
  readonly kind?: "public_key" | "secret";
  readonly expiresAt?: string;
  readonly revoked?: boolean;
  readonly trustProviderId?: string;
  readonly trustProviderUrl?: string;
}

export interface A2AAgentCardTrustProvider {
  readonly id?: string;
  readonly url?: string;
  readonly jwks?: JsonObject;
  readonly headers?: Record<string, string>;
  readonly allowedKids?: readonly string[];
  readonly allowedAlgorithms?: readonly string[];
}

export interface A2AAgentCardTrustProviderKeySummary {
  readonly kid: string;
  readonly alg?: string;
  readonly kind: "public_key" | "secret";
  readonly trustProviderId?: string;
  readonly trustProviderUrl?: string;
  readonly expiresAt?: string;
  readonly revoked?: boolean;
}

export interface A2AAgentCardTrustProviderIssue {
  readonly code:
    | "trust_provider_source_missing"
    | "trust_provider_fetch_failed"
    | "trust_provider_response_invalid"
    | "trust_provider_jwks_empty"
    | "trust_provider_jwk_invalid"
    | "trust_provider_key_not_allowed"
    | "trust_provider_algorithm_not_allowed"
    | "trust_provider_jku_not_allowed"
    | "trust_provider_redirect_refused";
  readonly message: string;
  readonly providerId?: string;
  readonly providerUrl?: string;
  readonly kid?: string;
  readonly alg?: string;
}

export interface A2AAgentCardTrustProviderResolutionReport {
  readonly ok: boolean;
  readonly providerCount: number;
  readonly resolvedKeyCount: number;
  readonly requestedKids: readonly string[];
  readonly keys: readonly A2AAgentCardTrustProviderKeySummary[];
  readonly issues: readonly A2AAgentCardTrustProviderIssue[];
}

export interface A2AAgentCardTrustProviderRotationPolicy {
  readonly minActiveKeys?: number;
  readonly minProviderCount?: number;
  readonly requireAlgorithmPins?: boolean;
  readonly renewalWindowMs?: number;
  readonly now?: string;
}

export interface A2AAgentCardTrustProviderRotationIssue {
  readonly code:
    | "trust_provider_count_low"
    | "active_key_count_low"
    | "key_expired"
    | "key_expires_soon"
    | "key_revoked"
    | "key_algorithm_unpinned";
  readonly message: string;
  readonly kid?: string;
  readonly alg?: string;
  readonly trustProviderId?: string;
  readonly trustProviderUrl?: string;
  readonly expiresAt?: string;
}

export interface A2AAgentCardTrustProviderRotationReport {
  readonly ok: boolean;
  readonly providerCount: number;
  readonly keyCount: number;
  readonly activeKeyCount: number;
  readonly expiringKeyCount: number;
  readonly policy: Required<Pick<A2AAgentCardTrustProviderRotationPolicy, "minActiveKeys" | "minProviderCount" | "requireAlgorithmPins" | "renewalWindowMs">> & { readonly now: string };
  readonly issues: readonly A2AAgentCardTrustProviderRotationIssue[];
}

export interface A2AAgentCardTrustProviderRotationSnapshot {
  readonly id: string;
  readonly observedAt: string;
  readonly ok: boolean;
  readonly peerId?: string;
  readonly cardUrl?: string;
  readonly verifiedKid?: string;
  readonly verifiedAlg?: string;
  readonly providerCount: number;
  readonly keyCount: number;
  readonly activeKeyCount: number;
  readonly expiringKeyCount: number;
  readonly issueCodes: readonly string[];
  readonly metadata?: JsonObject;
}

export type A2AAgentCardTrustProviderRotationAlertSeverity = "info" | "warning" | "critical";

export interface A2AAgentCardTrustProviderRotationAlert {
  readonly id: string;
  readonly code:
    | "rotation_not_ready"
    | "rotation_regressed"
    | "persistent_rotation_failure"
    | "keys_expiring"
    | "active_key_count_dropped"
    | "provider_count_dropped"
    | "verification_key_changed";
  readonly severity: A2AAgentCardTrustProviderRotationAlertSeverity;
  readonly message: string;
  readonly observedAt: string;
  readonly previousObservedAt?: string;
  readonly peerId?: string;
  readonly cardUrl?: string;
  readonly metadata?: JsonObject;
}

export interface A2AAgentCardTrustProviderRotationHistoryOptions {
  readonly maxSnapshots?: number;
  readonly persistentFailureThreshold?: number;
}

export interface A2AAgentCardTrustProviderRotationHistory {
  readonly status: "ready" | "at_risk" | "not_ready" | "unknown";
  readonly snapshots: readonly A2AAgentCardTrustProviderRotationSnapshot[];
  readonly consecutiveFailureCount: number;
  readonly alerts: readonly A2AAgentCardTrustProviderRotationAlert[];
  readonly latest?: A2AAgentCardTrustProviderRotationSnapshot;
  readonly previous?: A2AAgentCardTrustProviderRotationSnapshot;
}

export type A2AAgentCardTrustProviderRotationAlertSinkKind =
  | "console"
  | "webhook"
  | "team_chat"
  | "email"
  | "file"
  | "ticket"
  | "custom";
export type A2AAgentCardTrustProviderRotationAlertDeliveryCadence = "manual" | "on_change" | "hourly" | "daily" | "weekly";
export type A2AAgentCardTrustProviderRotationAlertSuppressionReason =
  | "below_min_severity"
  | "code_filtered"
  | "peer_filtered"
  | "release_filtered";

export interface A2AAgentCardTrustProviderRotationAlertSink {
  readonly id: string;
  readonly kind: A2AAgentCardTrustProviderRotationAlertSinkKind;
  readonly target?: string | undefined;
  readonly minSeverity?: A2AAgentCardTrustProviderRotationAlertSeverity | undefined;
  readonly alertCodes?: readonly A2AAgentCardTrustProviderRotationAlert["code"][] | undefined;
  readonly peerIds?: readonly string[] | undefined;
  readonly releaseIds?: readonly string[] | undefined;
  readonly cadence?: A2AAgentCardTrustProviderRotationAlertDeliveryCadence | undefined;
  readonly metadata?: JsonObject | undefined;
}

export interface A2AAgentCardTrustProviderRotationAlertDelivery {
  readonly id: string;
  readonly sinkId: string;
  readonly sinkKind: A2AAgentCardTrustProviderRotationAlertSinkKind;
  readonly target?: string | undefined;
  readonly alertId: string;
  readonly alertCode: A2AAgentCardTrustProviderRotationAlert["code"];
  readonly severity: A2AAgentCardTrustProviderRotationAlertSeverity;
  readonly peerId?: string | undefined;
  readonly cardUrl?: string | undefined;
  readonly releaseId?: string | undefined;
  readonly agentId?: string | undefined;
  readonly environment?: string | undefined;
  readonly title: string;
  readonly message: string;
  readonly dedupeKey: string;
  readonly cadence: A2AAgentCardTrustProviderRotationAlertDeliveryCadence;
  readonly createdAt: string;
  readonly metadata?: JsonObject | undefined;
}

export interface A2AAgentCardTrustProviderRotationAlertSuppression {
  readonly id: string;
  readonly sinkId: string;
  readonly alertId: string;
  readonly alertCode: A2AAgentCardTrustProviderRotationAlert["code"];
  readonly peerId?: string | undefined;
  readonly releaseId?: string | undefined;
  readonly reason: A2AAgentCardTrustProviderRotationAlertSuppressionReason;
  readonly summary: string;
}

export interface A2AAgentCardTrustProviderRotationAlertDeliveryPlan {
  readonly id: string;
  readonly generatedAt: string;
  readonly fingerprint: string;
  readonly historyId: string;
  readonly cadence: A2AAgentCardTrustProviderRotationAlertDeliveryCadence;
  readonly releaseId?: string | undefined;
  readonly agentId?: string | undefined;
  readonly environment?: string | undefined;
  readonly sinks: readonly A2AAgentCardTrustProviderRotationAlertSink[];
  readonly deliveries: readonly A2AAgentCardTrustProviderRotationAlertDelivery[];
  readonly suppressions: readonly A2AAgentCardTrustProviderRotationAlertSuppression[];
  readonly summary: JsonObject;
}

export interface A2AAgentCardTrustProviderRotationAlertDeliveryPlanOptions {
  readonly generatedAt?: string | undefined;
  readonly cadence?: A2AAgentCardTrustProviderRotationAlertDeliveryCadence | undefined;
  readonly minSeverity?: A2AAgentCardTrustProviderRotationAlertSeverity | undefined;
  readonly sinks?: readonly A2AAgentCardTrustProviderRotationAlertSink[] | undefined;
  readonly maxDeliveries?: number | undefined;
  readonly releaseId?: string | undefined;
  readonly agentId?: string | undefined;
  readonly environment?: string | undefined;
  readonly metadata?: JsonObject | undefined;
}

export interface A2AAgentCardSignatureVerificationOptions {
  /**
   * Keys by `kid`: the key's text, or `{ key, alg }` to pin it to one algorithm. Without a pin a key
   * verifies its family: RS256 and PS256 (RSA), PS256 (RSA-PSS), ES256 (P-256) or HS256 (a secret's UTF-8
   * bytes, at least 32). A key that can verify nothing throws `A2AClientError` before any request.
   */
  readonly trustedKeys?: Record<string, string | { readonly key: string; readonly alg?: string }>;
  readonly keyStore?: readonly A2AAgentCardTrustedKey[];
  readonly trustProviders?: readonly A2AAgentCardTrustProvider[];
  readonly trustProviderRotationPolicy?: A2AAgentCardTrustProviderRotationPolicy;
  readonly allowSignatureJku?: boolean;
  /**
   * With `allowSignatureJku`, the origins a signature's `jku` may name, such as `https://keys.example.com`.
   * The origins of your `trustProviders` URLs count too; a `jku` anywhere else is never fetched.
   */
  readonly allowedSignatureJkuOrigins?: readonly string[];
  readonly trustProviderFetch?: typeof fetch;
  /** Deadline for each JWKS fetch (default 120 s); the client passes its own `timeoutMs`. */
  readonly trustProviderTimeoutMs?: number;
  /** Size cap for each JWKS body (default 16 MiB); the client passes its own `maxResponseBytes`. */
  readonly trustProviderMaxBytes?: number;
  /** Aborts every in-flight JWKS fetch. */
  readonly trustProviderSignal?: AbortSignal;
  /** Sent with every key-set fetch, and only to its own origin: a redirect to another origin is refused. */
  readonly trustProviderHeaders?: Record<string, string>;
  readonly maxTrustProviderKeys?: number;
  readonly allowedAlgorithms?: readonly string[];
  readonly requireSignature?: boolean;
  readonly now?: string;
}

export interface A2AAgentCardSignaturePolicyOptions extends A2AAgentCardSignatureVerificationOptions {
  /**
   * `enforce` sends nothing until the Agent Card verifies, and refuses a card that fails or has no signature (a client
   * given only `endpointUrl` and no key or key set has no card to check, and sends unchecked: give it `agentCardUrl`);
   * `inspect` reports the check on the result and sends anyway, with a process warning when a check with a key or
   * key set fails; `off` checks nothing. Without `mode`: `enforce` when a key or key set is given (a `trustedKeys`
   * or `keyStore` key, a `trustProviders` entry, or `allowSignatureJku` with an `allowedSignatureJkuOrigins` entry),
   * otherwise `inspect`.
   */
  readonly mode?: A2AAgentCardSignaturePolicyMode;
}

export interface A2AAgentCardSignatureIssue {
  readonly code:
    | "signature_required"
    | "signature_malformed"
    | "protected_header_invalid"
    | "alg_missing"
    | "kid_missing"
    | "key_missing"
    | "key_revoked"
    | "key_expired"
    | "algorithm_not_allowed"
    | "key_algorithm_mismatch"
    | "key_kind_mismatch"
    | "unsupported_algorithm"
    | "signature_mismatch";
  readonly message: string;
  readonly kid?: string;
  readonly alg?: string;
}

export interface A2AAgentCardSignatureStatus {
  readonly index: number;
  readonly ok: boolean;
  readonly kid?: string;
  readonly alg?: string;
  readonly jku?: string;
  readonly protectedHeader?: JsonObject;
  readonly issues: readonly A2AAgentCardSignatureIssue[];
}

export interface A2AAgentCardSignatureVerificationReport {
  readonly mode: A2AAgentCardSignaturePolicyMode;
  readonly ok: boolean;
  readonly required: boolean;
  readonly signatureCount: number;
  readonly verifiedSignatureCount: number;
  readonly canonicalPayload: string;
  readonly statuses: readonly A2AAgentCardSignatureStatus[];
  readonly issues: readonly A2AAgentCardSignatureIssue[];
  readonly trustProvider?: A2AAgentCardTrustProviderResolutionReport;
  readonly trustProviderRotation?: A2AAgentCardTrustProviderRotationReport;
  readonly verifiedKid?: string;
  readonly verifiedAlg?: string;
}

export interface A2AAgentCardSecurityScheme {
  readonly id: string;
  readonly type: string;
  readonly name?: string;
  readonly in?: string;
  readonly scheme?: string;
  readonly bearerFormat?: string;
  readonly scopes: readonly string[];
  readonly raw: JsonObject;
}

export interface A2AAgentCardSecurityRequirementScheme {
  readonly schemeId: string;
  readonly scopes: readonly string[];
}

export interface A2AAgentCardSecurityRequirement {
  readonly schemes: readonly A2AAgentCardSecurityRequirementScheme[];
  readonly raw: JsonObject;
}

export interface A2AAuthProfileIssue {
  readonly code: "security_schemes_missing" | "security_requirement_unknown_scheme" | "security_requirement_invalid";
  readonly message: string;
  readonly schemeId?: string;
}

export interface A2AAgentCardAuthProfile {
  readonly schemes: readonly A2AAgentCardSecurityScheme[];
  readonly requirements: readonly A2AAgentCardSecurityRequirement[];
  readonly requiresAuthentication: boolean;
  readonly allowsAnonymous: boolean;
  readonly issues: readonly A2AAuthProfileIssue[];
}

export interface A2AAuthSchemeCredentialStatus {
  readonly schemeId: string;
  readonly satisfied: boolean;
  readonly reason: string;
  readonly credentialKind?: string;
}

export interface A2AAuthPolicyIssue {
  readonly code:
    | "agent_card_missing"
    | "authentication_required"
    | "declared_auth_not_satisfied"
    | "unsupported_auth_location"
    | "unsupported_auth_scheme";
  readonly message: string;
  readonly schemeId?: string;
}

export interface A2AAuthPolicyReport {
  readonly mode: A2AAuthPolicyMode;
  readonly operation: string;
  readonly ok: boolean;
  readonly authenticated: boolean;
  readonly required: boolean;
  readonly profile: A2AAgentCardAuthProfile;
  readonly credentialStatus: readonly A2AAuthSchemeCredentialStatus[];
  readonly satisfiedSchemeIds: readonly string[];
  readonly missingSchemeIds: readonly string[];
  readonly issues: readonly A2AAuthPolicyIssue[];
  readonly matchedRequirement?: A2AAgentCardSecurityRequirement;
}

export interface EvaluateA2AAuthPolicyInput {
  readonly headers?: Record<string, string>;
  readonly operation?: string;
  readonly policy?: A2AAuthPolicyInput;
  readonly requireAuthentication?: boolean;
}

export interface A2AJsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id: A2AJsonRpcId;
  readonly method: A2AJsonRpcMethod | string;
  readonly params?: JsonObject;
}

export interface A2AJsonRpcError {
  readonly code: number;
  readonly message: string;
  readonly data?: JsonValue;
}

export interface A2AJsonRpcResponse {
  readonly jsonrpc?: "2.0";
  readonly id?: A2AJsonRpcId | null;
  readonly result?: JsonValue;
  readonly error?: A2AJsonRpcError;
}

export interface A2AHttpClientOptions {
  /** Where to fetch the Agent Card. At `<origin>/.well-known/agent-card.json`, a 404 is retried at the legacy `agent.json`. */
  readonly agentCardUrl?: string;
  readonly endpointUrl?: string;
  readonly agentCard?: JsonObject;
  readonly local?: AgentReference | AgentEndpoint;
  readonly remote?: AgentReference | AgentEndpoint;
  /**
   * Headers for requests to the agent's endpoint. The legacy Agent Card fetch gets them only when the card
   * is on the same origin as `endpointUrl`; requestV1/streamV1 send them only to RPC. Use `agentCardHeaders` for discovery.
   */
  readonly headers?: Record<string, string>;
  /** Headers sent with the Agent Card fetch only, wherever the card is served. */
  readonly agentCardHeaders?: Record<string, string>;
  /** Auth inspection/enforcement for legacy and v1 Agent Card security declarations. */
  readonly authPolicy?: A2AAuthPolicyInput;
  /**
   * With a key or key set and a `mode` other than `off`, every call checks the Agent Card before it sends anything,
   * fetching it first when the client has none; given only `endpointUrl`, it is fetched from the endpoint's
   * `/.well-known/agent-card.json`. A call's own `signaturePolicy` replaces this one.
   * requestV1/streamV1 check an A2A 1.0 card over its signed form, with proto-presence defaults removed, and refuse a policy
   * other than off that gives no key or key set.
   */
  readonly signaturePolicy?: A2AAgentCardSignaturePolicyInput;
  readonly fetch?: typeof fetch;
  readonly trace?: TraceSink;
  readonly metadata?: JsonObject;
  /** Per call, covering the whole exchange including a stream, requestV1 and streamV1 too. Default 120000 ms. */
  readonly timeoutMs?: number;
  /** The most bytes one response (or one stream, including each frame) may carry. Default 16 MiB. */
  readonly maxResponseBytes?: number;
  /** Optional upper bound on v1 discovery freshness in milliseconds; finite and nonnegative. HTTP max-age defaults to 300000 ms; zero disables caching. */
  readonly cardCacheTtlMs?: number;
  /** Extension URIs this client supports (A2A 1.0 sections 3.2.6 and 3.3.4), sent as one `A2A-Extensions` header on every operation request but never on Agent Card discovery. requestV1/streamV1 accept a peer card's required extension only when it is listed here. A call's own `extensions` replaces this list. */
  readonly extensions?: readonly string[];
}

export interface A2AClientRequestOptions {
  /** Optional shorter whole-operation timeout for requestV1/streamV1, including discovery and body consumption; the shorter of this and the client's `timeoutMs` (default 120000 ms) applies. */
  readonly timeoutMs?: number;
  readonly rpcId?: A2AJsonRpcId;
  readonly traceId?: string;
  readonly runId?: string;
  readonly headers?: Record<string, string>;
  readonly authPolicy?: A2AAuthPolicyInput;
  readonly signaturePolicy?: A2AAgentCardSignaturePolicyInput;
  readonly signal?: AbortSignal;
  readonly metadata?: JsonObject;
  /** Extension URIs declared for this call (`A2A-Extensions`); replaces the client's `extensions`. A `headers` entry of that name wins over both. */
  readonly extensions?: readonly string[];
}

export interface A2ASendMessageInput {
  readonly content?: string | readonly ContentPart[];
  readonly parts?: readonly JsonObject[];
  readonly message?: JsonObject;
  readonly contextId?: string;
  readonly taskId?: string;
  readonly messageId?: string;
  readonly metadata?: JsonObject;
  readonly configuration?: JsonObject;
  readonly params?: JsonObject;
}

export interface A2ATaskQueryInput {
  readonly taskId: string;
  readonly contextId?: string;
  readonly historyLength?: number;
  readonly metadata?: JsonObject;
}

export interface A2APushNotificationConfigInput {
  readonly taskId: string;
  readonly pushNotificationConfig: JsonObject;
}

export interface A2APushNotificationAuthenticationInfo {
  readonly scheme: string;
  readonly credentials?: string;
}

export interface A2APushNotificationReceiverConfig {
  readonly id?: string;
  readonly taskId: string;
  readonly contextId?: string;
  readonly token?: string;
  readonly authentication?: A2APushNotificationAuthenticationInfo;
  readonly metadata?: JsonObject;
}

export interface A2APushNotificationConfigQueryInput {
  readonly taskId: string;
  readonly pushNotificationConfigId?: string;
  readonly metadata?: JsonObject;
}

export interface A2APushNotificationVerificationIssue {
  readonly code:
    | "payload_invalid"
    | "task_id_missing"
    | "unexpected_task_id"
    | "authentication_required"
    | "authentication_unconfigured"
    | "authentication_missing"
    | "authentication_scheme_mismatch"
    | "authentication_credentials_mismatch"
    | "token_missing"
    | "token_mismatch"
    | "duplicate_delivery";
  readonly message: string;
  readonly taskId?: string;
  readonly configId?: string;
}

export interface A2APushNotificationVerificationInput {
  readonly payload: JsonObject;
  readonly headers?: Record<string, string>;
  readonly configs?: readonly A2APushNotificationReceiverConfig[];
  readonly expectedTaskIds?: readonly string[];
  readonly seenDeliveryIds?: ReadonlySet<string> | readonly string[];
  /**
   * Refuse a delivery that nothing can authenticate: no config for it, or one with no `credentials` and no `token`.
   * Default `true`; `false` drops only this check (`authenticated: false`); wrong credentials, or a wrong token
   * where the config checks one (a config with `credentials` checks those, not its `token`), still fail.
   */
  readonly requireAuthentication?: boolean;
  readonly local?: AgentReference | AgentEndpoint;
  readonly remote?: AgentReference | AgentEndpoint;
  readonly endpoint?: AgentEndpoint;
  readonly traceId?: string;
  readonly metadata?: JsonObject;
}

/** The push-notification check plus the ledger that claims each valid delivery once. */
export interface A2APushNotificationVerificationWithLedgerInput extends A2APushNotificationVerificationInput {
  /** Atomically claims a valid delivery before the receiver acts on it. */
  readonly deliveryLedger: A2ADeliveryLedger;
}

export interface A2APushNotificationVerificationReport {
  readonly ok: boolean;
  readonly acknowledged: boolean;
  /** True only when the delivery's credentials or token matched the receiver config. */
  readonly authenticated: boolean;
  readonly recommendedStatus: number;
  readonly payloadKind?: "task" | "message" | "statusUpdate" | "artifactUpdate";
  readonly taskId?: string;
  readonly contextId?: string;
  readonly matchedConfigId?: string;
  readonly deliveryId?: string;
  readonly duplicate: boolean;
  readonly issues: readonly A2APushNotificationVerificationIssue[];
  readonly task?: JsonObject;
  readonly interactionTrace?: InteractionTrace;
}

export interface A2AExtendedAgentCardInput {
  readonly mode?: A2AExtendedAgentCardMode;
  readonly tenant?: string;
  readonly path?: string;
  readonly params?: JsonObject;
  readonly replaceCachedCard?: boolean;
}

export interface A2AClientExchangeResult {
  readonly request: A2AJsonRpcRequest;
  readonly responses: readonly A2AJsonRpcResponse[];
  readonly result: JsonValue | undefined;
  readonly agentCard?: JsonObject;
  readonly endpoint: AgentEndpoint;
  readonly local: AgentReference;
  readonly remote: AgentReference;
  readonly interactionTrace: InteractionTrace;
  readonly traceEvents: readonly TraceEvent[];
  readonly authPolicy?: A2AAuthPolicyReport;
  readonly agentCardSignature?: A2AAgentCardSignatureVerificationReport;
}

export interface A2AAgentCardDiscoveryResult {
  readonly card: JsonObject;
  readonly endpoint: AgentEndpoint;
  readonly signature?: A2AAgentCardSignatureVerificationReport;
}

export interface A2AAgentCardFetchResult {
  readonly mode: A2AExtendedAgentCardMode | "public";
  readonly url: string;
  readonly card: JsonObject;
  readonly endpoint: AgentEndpoint;
  readonly request?: A2AJsonRpcRequest;
  readonly response?: A2AJsonRpcResponse;
  readonly replacedCachedCard: boolean;
  readonly authPolicy?: A2AAuthPolicyReport;
  /** The check of the card this result returns. */
  readonly signature?: A2AAgentCardSignatureVerificationReport;
  /** The check of the client's Agent Card, made before the request was sent. */
  readonly agentCardSignature?: A2AAgentCardSignatureVerificationReport;
}

export interface RecordInteractionTraceOptions {
  readonly traceId?: string;
  readonly runId?: string;
}

export class A2AClientError extends Error {
  constructor(
    message: string,
    readonly details: {
      readonly status?: number;
      readonly requestSent?: boolean;
      readonly response?: A2AJsonRpcResponse;
      readonly body?: string;
      readonly authPolicy?: A2AAuthPolicyReport;
      readonly signature?: A2AAgentCardSignatureVerificationReport;
    } = {}
  ) {
    super(message);
    this.name = "A2AClientError";
  }
}

interface A2AFailureMask {
  readonly text: (value: string) => string;
  readonly json: (value: JsonValue) => JsonValue;
  readonly credentialKey: (key: string) => boolean;
}

/** Request-local snapshots only: never register a sent header as a process-wide credential. */
function createA2aFailureMask(headers: Record<string, string> = {}, card?: JsonObject): A2AFailureMask {
  const declaredHeaders = new Set(createA2AAgentCardAuthProfile(card).schemes
    .filter((scheme) => scheme.type.toLowerCase() === "apikey" && scheme.in?.toLowerCase() === "header")
    .map((scheme) => scheme.name?.toLowerCase()));
  const sentValues: string[] = [];
  for (const [name, raw] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    const authorization = lower === "authorization" || lower === "proxy-authorization";
    const cookie = lower === "cookie" || lower === "set-cookie";
    if (!authorization && !cookie && !declaredHeaders.has(lower) && !isSensitiveSecretFieldName(name)) continue;
    const value = raw.trim();
    sentValues.push(raw, value);
    if (authorization) {
      const credentials = parseAuthorizationHeader(value)?.credentials.trim();
      if (credentials !== undefined) sentValues.push(credentials);
    }
    if (cookie) {
      for (const entry of value.split(";")) {
        const equals = entry.indexOf("=");
        if (equals >= 0) sentValues.push(entry.slice(equals + 1).trim());
      }
    }
  }
  // Include the held provider/watch set at dispatch AND the live set at the diagnostic boundary.
  // A throwing/incomplete source refuses with the masker's fixed error, without retaining its cause.
  const snapshot = [...knownSecretValuesNow(), ...sentValues].filter((value) => value.length > 0);
  const valuesNow = (): string[] => [...new Set([...snapshot, ...knownSecretValuesNow()])];
  const spellingsNow = (): readonly (readonly string[])[] => {
    const values = valuesNow();
    return [secretValueSpellings(values), ...values.filter((value) => value.length < 8).map(secretValueSpellingsOf)];
  };
  // Explicitly sent short auth values have no admission floor; per-value arrays retain URI provenance.
  return {
    text: (value) => spellingsNow().reduce((text, spellings) => maskKnownSecretSpellings(text, spellings), value),
    json: (value) => spellingsNow().reduce<JsonValue>((json, spellings) => maskKnownSecretSpellingsInJson(json, spellings), value),
    credentialKey: (key) => {
      const values = valuesNow();
      // Keys use secretValueSpellings' existing 8-character floor, not the short-value diagnostic mask.
      return values.includes(key) || maskKnownSecretSpellings(key, secretValueSpellings(values)) !== key;
    }
  };
}

interface A2aPeerKeyShape {
  readonly fields?: Readonly<Record<string, A2aPeerKeyShape>>;
  readonly items?: A2aPeerKeyShape;
}
const a2aApplicationKeys: A2aPeerKeyShape = {};
function a2aPeerKeyFields(names: string, children: Readonly<Record<string, A2aPeerKeyShape>> = {}): A2aPeerKeyShape {
  return { fields: { ...Object.fromEntries(names.split(" ").filter(Boolean).map((key) => [key, a2aApplicationKeys])), ...children } };
}

// Follow only the structural positions read by a2aV1StreamResult, a2aV1TraceFrame and the
// legacy trace adapters. Metadata, DataPart data and unknown fields stay application-owned
// all the way down, even when their descendants look exactly like protocol objects.
const a2aPeerFileKeys = a2aPeerKeyFields("uri url bytes raw data mimeType mime_type mediaType name");
const a2aPeerPartKeys = a2aPeerKeyFields("kind type text data uri url bytes raw mimeType mime_type mediaType name metadata", {
  file: a2aPeerFileKeys
});
const a2aPeerMessageKeys = a2aPeerKeyFields(
  "kind id messageId taskId contextId role timestamp createdAt conversationId intent content artifactIds traceRefs metadata",
  { parts: { items: a2aPeerPartKeys }, artifacts: { items: a2aPeerKeyFields("id artifactId") } }
);
const a2aPeerStatusKeys = a2aPeerKeyFields("state timestamp metadata", { message: a2aPeerMessageKeys });
const a2aPeerArtifactKeys = a2aPeerKeyFields("kind id artifactId name description metadata", { parts: { items: a2aPeerPartKeys } });
const a2aPeerTaskKeys = a2aPeerKeyFields("kind id taskId contextId state objective description metadata", {
  status: a2aPeerStatusKeys, history: { items: a2aPeerMessageKeys }, artifacts: { items: a2aPeerArtifactKeys }
});
const a2aPeerStatusUpdateKeys = a2aPeerKeyFields("kind taskId contextId final metadata", { status: a2aPeerStatusKeys });
const a2aPeerArtifactUpdateKeys = a2aPeerKeyFields("kind taskId contextId append lastChunk metadata", { artifact: a2aPeerArtifactKeys });
const a2aPeerV1Keys = a2aPeerKeyFields("", {
  task: a2aPeerTaskKeys, message: a2aPeerMessageKeys,
  statusUpdate: a2aPeerStatusUpdateKeys, artifactUpdate: a2aPeerArtifactUpdateKeys
});
const a2aPeerLegacyKeys: A2aPeerKeyShape = { fields: {
  ...ownField(a2aPeerMessageKeys, "fields"), ...ownField(a2aPeerTaskKeys, "fields"),
  ...ownField(a2aPeerStatusUpdateKeys, "fields"), ...ownField(a2aPeerArtifactUpdateKeys, "fields"),
  message: a2aPeerMessageKeys
} };

// TraceEvent.data is an interaction record, but its metadata and content payload maps
// are not schema positions. In particular, a DataPart mapped to payload stays untrusted.
const a2aTraceReferenceKeys = a2aPeerKeyFields("id kind agentId name");
const a2aTraceContentKeys = a2aPeerKeyFields("type text url data mimeType imageDetail filename name payload metadata");
const a2aTraceMessageKeys = a2aPeerKeyFields(
  "id conversationId taskId intent contentSummary artifactRefs traceRefs timestamp metadata",
  { from: a2aTraceReferenceKeys, to: a2aTraceReferenceKeys, content: { items: a2aTraceContentKeys } }
);
const a2aTraceTaskKeys = a2aPeerKeyFields("id objective status expectedEvidence createdAt updatedAt metadata", {
  from: a2aTraceReferenceKeys, to: a2aTraceReferenceKeys
});
const a2aTraceEventKeys = a2aPeerKeyFields("id traceId runId kind timestamp", {
  data: a2aPeerKeyFields("id kind timestamp metadata", { message: a2aTraceMessageKeys, task: a2aTraceTaskKeys })
});

/** Preserve structural keys only in their schema positions; never drop a credential-key entry or its masked value. */
function maskA2aPeerKeys(value: JsonValue, mask: A2AFailureMask, shape: A2aPeerKeyShape): JsonValue {
  if (Array.isArray(value)) return value.map((item) => maskA2aPeerKeys(item, mask, ownField(shape, "items") ?? a2aApplicationKeys));
  if (value === null || typeof value !== "object") return value;
  const fields = ownField(shape, "fields");
  const occupied = new Set(Object.keys(value));
  let redactedIndex = 0;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    const child = fields === undefined ? undefined : ownField(fields, key);
    const credential = child === undefined && mask.credentialKey(key);
    let safeKey = key;
    if (credential) {
      do {
        safeKey = redactedIndex === 0 ? REDACTED_PLACEHOLDER : `${REDACTED_PLACEHOLDER}:${redactedIndex}`;
        redactedIndex += 1;
      } while (occupied.has(safeKey));
      occupied.add(safeKey);
    }
    const safeValue = maskA2aPeerKeys(item, mask, child ?? a2aApplicationKeys);
    // Collectors otherwise retain their pre-existing success-value behavior, byte-for-byte.
    return [safeKey, credential ? mask.json(safeValue) : safeValue];
  }));
}

/** A sink may finish later, but cannot hold the stream reader or start another event after cancellation. */
async function recordA2aStreamTraceEvent(sink: TraceSink, event: TraceEvent, mask: A2AFailureMask, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([aborted, Promise.resolve().then(() => {
      signal.throwIfAborted();
      const safe = mask.json(maskA2aPeerKeys({ ...event }, mask, a2aTraceEventKeys)) as unknown as TraceEvent;
      signal.throwIfAborted();
      return sink.record(safe);
    })]);
  } finally { signal.removeEventListener("abort", onAbort); }
}

/** Failed tasks are results, not RPC errors. Sanitize their copies without changing dispatch or retry semantics. */
function maskA2aFailureResponse(response: A2AJsonRpcResponse, mask: A2AFailureMask): A2AJsonRpcResponse {
  const result = objectValue(response.result);
  const failed = (optionalString(objectValue(result === undefined ? undefined : ownField(result, "status"))?.state) ?? optionalString(result?.state)) === "failed";
  if (!failed && response.error === undefined) return response;
  return {
    ...response,
    ...(failed && response.result !== undefined ? { result: mask.json(response.result) } : {}),
    ...(response.error !== undefined ? {
      error: {
        ...response.error,
        message: mask.text(response.error.message),
        ...(response.error.data !== undefined ? { data: mask.json(response.error.data) } : {})
      }
    } : {})
  };
}

/** Per-dispatch diagnostic state; never shared across concurrent calls. */
interface A2ARpcFailureTrace {
  kind: "transport" | "http" | "parse" | "json-rpc";
  status?: number;
  /** The bounded HTTP body, or the most recent SSE data frame. */
  body?: string;
}

interface A2ACachedAgentCard {
  readonly card: JsonObject;
  readonly url: string;
  readonly expiresAt: number;
  readonly cacheControl?: string;
  readonly etag?: string;
  readonly lastModified?: string;
}

function a2aCardValidators(cached: A2ACachedAgentCard | undefined, url: string): Record<string, string> {
  if (cached === undefined || ownField(cached, "url") !== url) return {};
  const etag = ownField(cached, "etag");
  const modified = ownField(cached, "lastModified");
  return { ...(etag !== undefined ? { "If-None-Match": etag } : {}), ...(modified !== undefined ? { "If-Modified-Since": modified } : {}) };
}

function a2aCardCache(response: Response, card: JsonObject, url: string, previous?: A2ACachedAgentCard, ttlLimit?: number): A2ACachedAgentCard | undefined {
  const revalidated = response.status === 304 ? previous : undefined;
  const cacheControl = response.headers.get("cache-control") ?? (revalidated === undefined ? undefined : ownField(revalidated, "cacheControl"));
  const directives = (cacheControl ?? "").split(",").map((value) => value.trim().toLowerCase());
  const has = (name: string): boolean => directives.some((value) => value.split("=", 1)[0]?.trim() === name);
  if (has("no-store") || ttlLimit === 0) return undefined;
  const maxAge = directives.find((value) => value.split("=", 1)[0]?.trim() === "max-age");
  const seconds = maxAge === undefined ? "300" : regExpReplace(maxAge.slice(maxAge.indexOf("=") + 1).trim(), /^"(.*)"$/, "$1");
  const duration = regExpTest(/^\d+$/, seconds) && Number.isSafeInteger(Number(seconds)) ? Number(seconds) * 1000 : 0;
  const age = Number(response.headers.get("age") ?? "0");
  const lifetime = has("no-cache") ? 0 : Math.max(0, Math.min(duration, ttlLimit ?? Infinity) - (Number.isFinite(age) && age > 0 ? age * 1000 : 0));
  const etag = response.headers.get("etag") ?? (revalidated === undefined ? undefined : ownField(revalidated, "etag"));
  const lastModified = response.headers.get("last-modified") ?? (revalidated === undefined ? undefined : ownField(revalidated, "lastModified"));
  return { card, url, expiresAt: Date.now() + lifetime,
    ...(cacheControl !== undefined ? { cacheControl } : {}), ...(etag !== undefined ? { etag } : {}),
    ...(lastModified !== undefined ? { lastModified } : {}) };
}


const A2A_TRUST_PROVIDER_MIN_TTL_MS = 5 * 60_000;
const A2A_TRUST_PROVIDER_STALE_IF_ERROR_MS = 15 * 60_000;
const A2A_TRUST_PROVIDER_UNKNOWN_KID_REFETCH_MS = 5_000;
const A2A_SIGNATURE_VERDICT_CACHE_MAX = 512;

interface A2ATrustProviderCacheEntry {
  readonly jwks: JsonObject;
  readonly fetchedAt: number;
  readonly expiresAt: number;
  readonly staleUntil: number;
  lastUnknownKidRefetchAt?: number;
}

type A2ATrustProviderFetchOutcome =
  | { readonly ok: true; readonly jwks: JsonObject; readonly expiresAt: number; readonly staleUntil: number }
  | { readonly refused: string }
  | { readonly status: number }
  | { readonly error: unknown };

interface A2ATrustProviderCache {
  readonly keySets: Map<string, A2ATrustProviderCacheEntry>;
  readonly inFlight: Map<string, Promise<A2ATrustProviderFetchOutcome>>;
  readonly verdicts: Map<string, { readonly report: A2AAgentCardSignatureVerificationReport; readonly expiresAt: number }>;
}

function createA2ATrustProviderCache(): A2ATrustProviderCache {
  return { keySets: new Map(), inFlight: new Map(), verdicts: new Map() };
}

function parseCacheControlSeconds(header: string | null, directive: string): number | undefined {
  if (!header) return undefined;
  for (const part of header.split(",")) {
    const trimmed = part.trim().toLowerCase();
    if (!trimmed.startsWith(`${directive}=`)) continue;
    const raw = regExpReplace(trimmed.slice(directive.length + 1).trim(), /^"(.*)"$/, "$1");
    if (regExpTest(/^\d+$/, raw)) {
      const n = Number(raw);
      if (Number.isSafeInteger(n) && n >= 0) return n;
    }
  }
  return undefined;
}

function a2aLegacyStreamReachedTerminal(responses: readonly A2AJsonRpcResponse[]): boolean {
  if (responses.length === 0) return false;
  const terminalLegacyStates = new Set([
    "completed", "failed", "canceled", "rejected", "input-required", "auth-required",
    "TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED",
    "TASK_STATE_INPUT_REQUIRED", "TASK_STATE_AUTH_REQUIRED"
  ]);
  for (let i = responses.length - 1; i >= 0; i -= 1) {
    const response = responses[i]!;
    if (response.error !== undefined) return true;
    const result = objectValue(response.result);
    if (result === undefined) continue;
    if (result.final === true) return true;
    const kind = optionalString(result.kind);
    if (kind === "message" || (optionalString(result.role) !== undefined && Array.isArray(result.parts))) return true;
    const status = objectValue(ownField(result, "status"));
    const state = optionalString(status?.state);
    if (state !== undefined && terminalLegacyStates.has(state)) return true;
    const nestedTask = objectValue(result.task);
    const nestedState = optionalString(objectValue(nestedTask === undefined ? undefined : ownField(nestedTask, "status"))?.state);
    if (nestedState !== undefined && terminalLegacyStates.has(nestedState)) return true;
  }
  return false;
}

export class A2AHttpClient {
  private readonly fetchImpl: typeof fetch;
  // Explicitly supplied and authenticated extended cards are not public discovery cache entries.
  private agentCardValue: JsonObject | undefined;
  private endpointValue: AgentEndpoint | undefined;
  private cardCacheValue: A2ACachedAgentCard | undefined;
  private v1CardValue: A2ACachedAgentCard | undefined;
  private readonly trustProviderCache: A2ATrustProviderCache = createA2ATrustProviderCache();
  private cardFetchInFlight: { readonly url: string; readonly promise: Promise<{ readonly card: JsonObject; readonly response: Response; readonly url: string }> } | undefined;
  private v1CardFetchInFlight: { readonly url: string; readonly promise: Promise<{ readonly card: JsonObject; readonly discovered: Response }> } | undefined;

  constructor(private readonly options: A2AHttpClientOptions = {}) {
    assertA2AAgentCardConfiguredKeys(options.signaturePolicy);
    this.fetchImpl = options.fetch ?? fetch;
    this.agentCardValue = options.agentCard;
  }

  private timeoutMs(): number {
    return this.options.timeoutMs ?? A2A_DEFAULT_TIMEOUT_MS;
  }

  private maxBytes(): number {
    return this.options.maxResponseBytes ?? A2A_DEFAULT_MAX_RESPONSE_BYTES;
  }

  /** An error body for a message: bounded, and cut to what an operator reads. */
  private async boundedText(response: Response, label: string): Promise<string> {
    return (await readBoundedA2aText(response, this.maxBytes(), label)).slice(0, 2000);
  }

  async fetchAgentCard(options: A2AClientRequestOptions = {}): Promise<A2AAgentCardDiscoveryResult> {
    assertA2AAgentCardConfiguredKeys(options.signaturePolicy);
    if (this.agentCardValue !== undefined) {
      return this.cardResult(this.agentCardValue, options);
    }
    const cached = this.cardCacheValue;
    if (cached !== undefined && (ownField(cached, "expiresAt") ?? 0) > Date.now()) {
      return this.cardResult(ownField(cached, "card")!, options);
    }
    // A key or key set says the card must verify: given only endpointUrl, the card is the endpoint's well-known one.
    const endpointCardUrl = this.options.agentCardUrl === undefined ? this.endpointAgentCardUrl(options) : undefined;
    const cardUrl = this.options.agentCardUrl ?? endpointCardUrl
      ?? (cached !== undefined && this.options.endpointUrl !== undefined ? a2aAgentCardUrl(this.options.endpointUrl) : undefined);
    if (cardUrl === undefined) {
      throw new A2AClientError("A2A agentCardUrl or agentCard is required before discovery.");
    }
    const fetchCard = async (initialUrl: string, signal: AbortSignal): Promise<{ response: Response; url: string }> => {
      let url = initialUrl;
      for (let redirects = 0; ; redirects += 1) {
        const response = await this.fetchImpl(url, {
          method: "GET",
          redirect: "manual",
          headers: { ...this.agentCardFetchHeaders(url, options.headers), ...a2aCardValidators(cached, url) },
          signal
        });
        // A browser hides a manual redirect's target, so its origin cannot be checked: refuse it.
        if (response.type === "opaqueredirect") {
          throw new A2AClientError("A2A agent card fetch got a redirect whose target this runtime hides; configure the card's final URL.");
        }
        if (![301, 302, 303, 307, 308].includes(response.status)) return { response, url };
        const location = response.headers.get("location");
        if (location === null) return { response, url };
        await response.body?.cancel().catch(() => undefined);
        const next = new URL(location, url);
        if (next.origin !== new URL(url).origin) {
          throw new A2AClientError("A2A agent card fetch refused a cross-origin redirect.");
        }
        if (redirects >= 10) throw new A2AClientError("A2A agent card fetch followed too many redirects.");
        url = next.href;
      }
    };
    const runCardFetch = (): Promise<{ readonly card: JsonObject; readonly response: Response; readonly url: string }> => {
      if (options.signal === undefined && this.cardFetchInFlight?.url === cardUrl) {
        return this.cardFetchInFlight.promise;
      }
      const promise = withA2aDeadline("A2A agent card fetch", this.timeoutMs(), options.signal, async (signal) => {
        // Rediscover temporary redirect targets; validators and 304 reuse belong only to cached.url.
        let { response, url } = await fetchCard(cardUrl, signal);
        // Peers on an A2A version before 0.3 serve the card only at the legacy well-known path.
        const legacyUrl = legacyAgentCardUrlFor(url);
        if (response.status === 404 && legacyUrl !== undefined) {
          await response.body?.cancel().catch(() => undefined);
          ({ response, url } = await fetchCard(legacyUrl, signal));
        }
        if (response.status === 304 && cached !== undefined && ownField(cached, "url") === url) {
          return { card: ownField(cached, "card")!, response, url };
        }
        if (!response.ok) {
          throw new A2AClientError(`A2A agent card fetch failed with HTTP ${response.status}.`, {
            status: response.status,
            body: await this.boundedText(response, "A2A agent card error body")
          });
        }
        return { card: await readJsonObject(response, "A2A agent card", this.maxBytes()), response, url };
      });
      if (options.signal === undefined) {
        const entry = { url: cardUrl, promise };
        this.cardFetchInFlight = entry;
        // then(clear, clear) observes the rejection; a bare finally() would spawn an unhandled rejected promise.
        const clear = () => { if (this.cardFetchInFlight === entry) this.cardFetchInFlight = undefined; };
        void promise.then(clear, clear);
      }
      return promise;
    };
    const fetched = await runCardFetch().catch((error: unknown) => {
      // Your own abort stays your abort; any other failure of an endpoint-derived fetch names where the card was looked for.
      throw endpointCardUrl === undefined || options.signal?.aborted === true ? error : a2aEndpointCardFetchError(endpointCardUrl, error);
    });
    const { card, response, url } = fetched;
    const result = await this.cardResult(card, options);
    this.cardCacheValue = a2aCardCache(response, card, url, cached);
    return result;
  }

  async fetchExtendedAgentCard(
    input: A2AExtendedAgentCardInput = {},
    options: A2AClientRequestOptions = {}
  ): Promise<A2AAgentCardFetchResult> {
    const context = await this.exchangeContext(options);
    const authPolicy = this.authPolicyReport(context, "GetExtendedAgentCard", options, true);
    const mode = input.mode ?? "json-rpc";
    if (mode === "http" || mode === "legacy-http") {
      const url = extendedAgentCardHttpUrl(context.url, input);
      this.warnInspectSent(context, "GetExtendedAgentCard", options);
      const payload = await withA2aDeadline("A2A extended Agent Card fetch", this.timeoutMs(), options.signal, async (signal) => {
        const response = await fetchKeepingTraceOnOrigin(this.fetchImpl, url, {
          method: "GET",
          headers: this.withExtensions(this.headers({
            Accept: "application/a2a+json, application/json"
          }, options.headers), options.extensions),
          signal
        });
        if (!response.ok) {
          throw new A2AClientError(`A2A extended Agent Card fetch failed with HTTP ${response.status}.`, {
            status: response.status,
            body: await this.boundedText(response, "A2A extended Agent Card error body")
          });
        }
        return await readJsonObject(response, "A2A extended Agent Card response", this.maxBytes());
      });
      const card = agentCardPayload(payload, "A2A extended Agent Card response");
      const signature = await this.signaturePolicyReport(card, options);
      return this.agentCardFetchResult(card, {
        mode,
        url,
        replaceCachedCard: input.replaceCachedCard !== false,
        ...(authPolicy !== undefined ? { authPolicy } : {}),
        ...(signature !== undefined ? { signature } : {}),
        ...(context.signature !== undefined ? { agentCardSignature: context.signature } : {})
      });
    }

    const method: A2AJsonRpcMethod = mode === "legacy-json-rpc" ? "agent/authenticatedExtendedCard" : "GetExtendedAgentCard";
    const request = this.jsonRpcRequest(method, compactJson({
      tenant: input.tenant,
      ...(input.params ?? {})
    }), options.rpcId);
    this.warnInspectSent(context, "GetExtendedAgentCard", options);
    const response = await this.rpc(request, context, options);
    const card = agentCardPayload(response.result, `A2A ${method} result`);
    const signature = await this.signaturePolicyReport(card, options);
    return this.agentCardFetchResult(card, {
      mode,
      url: context.url,
      request,
      response,
      replaceCachedCard: input.replaceCachedCard !== false,
      ...(authPolicy !== undefined ? { authPolicy } : {}),
      ...(signature !== undefined ? { signature } : {}),
      ...(context.signature !== undefined ? { agentCardSignature: context.signature } : {})
    });
  }

  async sendMessage(input: A2ASendMessageInput, options: A2AClientRequestOptions = {}): Promise<A2AClientExchangeResult> {
    const context = await this.exchangeContext(options);
    const authPolicy = this.authPolicyReport(context, "message/send", options);
    const message = this.requestMessage(input);
    const params = this.messageParams(message, input);
    const request = this.jsonRpcRequest("message/send", params, options.rpcId);
    this.warnInspectSent(context, "message/send", options);
    const response = await this.rpc(request, context, options);
    return this.exchangeResult(request, [response], context, message, options, authPolicy);
  }

  async streamMessage(input: A2ASendMessageInput, options: A2AClientRequestOptions = {}): Promise<A2AClientExchangeResult> {
    this.requireStreaming(this.agentCardValue);
    const context = await this.exchangeContext(options);
    this.requireStreaming(ownField(context, "card"));
    const authPolicy = this.authPolicyReport(context, "message/stream", options);
    const message = this.requestMessage(input);
    const params = this.messageParams(message, input);
    const request = this.jsonRpcRequest("message/stream", params, options.rpcId);
    this.warnInspectSent(context, "message/stream", options);
    const responses = await this.streamRpc(request, context, options);
    if (!a2aLegacyStreamReachedTerminal(responses)) {
      throw new A2AClientError("A2A stream ended before reaching a terminal or interrupted task state.");
    }
    return this.exchangeResult(request, responses, context, message, options, authPolicy);
  }

  /**
   * Incremental, secret-masked results using native JSON-RPC params. Legacy methods yield result
   * objects; v1 methods yield validated StreamResponse unions. Discovery and dispatch are lazy.
   * Each iterator owns its deadline and request; return() also interrupts a pending next().
   */
  streamEvents(
    method: "message/stream" | "tasks/resubscribe" | "SendStreamingMessage" | "SubscribeToTask",
    params: JsonObject,
    options: A2AClientRequestOptions = {}
  ): AsyncIterableIterator<JsonObject> {
    const controller = new AbortController();
    const iterator = this.incrementalEvents(method, params, options, controller);
    return {
      [Symbol.asyncIterator]() { return this; },
      next: () => iterator.next(),
      return: async () => { controller.abort(); return iterator.return(undefined); }
    };
  }

  private async *incrementalEvents(
    method: "message/stream" | "tasks/resubscribe" | "SendStreamingMessage" | "SubscribeToTask",
    params: JsonObject,
    options: A2AClientRequestOptions,
    controller: AbortController
  ): AsyncGenerator<JsonObject, void, unknown> {
    const outer = ownField(options, "signal");
    const signal = controller.signal;
    const onAbort = (): void => controller.abort(outer?.reason);
    const v1 = method === "SendStreamingMessage" || method === "SubscribeToTask";
    const request: A2AJsonRpcRequest = { jsonrpc: "2.0", id: ownField(options, "rpcId") ?? createId("a2a_rpc"), method, params };
    const timeoutMs = ownField(options, "timeoutMs");
    const traceId = ownField(options, "traceId") ?? createId("interaction_trace_a2a");
    const runId = ownField(options, "runId");
    const headers = ownField(options, "headers");
    const authPolicy = ownField(options, "authPolicy");
    const signaturePolicy = ownField(options, "signaturePolicy");
    const metadata = ownField(options, "metadata");
    // Spreading the caller loses non-enumerable fields and class getters, including enforcement policies.
    const forwarded: A2AClientRequestOptions = {
      ...(timeoutMs !== undefined ? { timeoutMs } : {}), traceId,
      ...(runId !== undefined ? { runId } : {}), ...(headers !== undefined ? { headers } : {}),
      ...(authPolicy !== undefined ? { authPolicy } : {}), ...(signaturePolicy !== undefined ? { signaturePolicy } : {}),
      ...(metadata !== undefined ? { metadata } : {}), rpcId: request.id, signal
    };
    const seen = new Set<string>();
    let context: A2AExchangeContext | undefined;
    let mask: A2AFailureMask | undefined;
    const failure: A2ARpcFailureTrace = { kind: "transport" };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let timeout = 0;
    try {
      timeout = v1 ? this.v1Timeout(forwarded) : Math.min(this.timeoutMs(), timeoutMs ?? Infinity);
      if (!Number.isFinite(timeout) || timeout <= 0) throw a2aError("A2A invalid stream timeout.");
      timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
      if (outer?.aborted) onAbort();
      outer?.addEventListener("abort", onAbort, { once: true });
      signal.throwIfAborted();
      if (method === "SendStreamingMessage" || method === "SubscribeToTask") {
        for await (const result of this.streamV1WithContext(method, params, forwarded, (prepared) => {
          const endpoint = createAgentEndpointFromA2aAgentCard(prepared.card);
          context = { card: prepared.card, url: prepared.url, endpoint,
            local: agentReference(ownField(this.options, "local") ?? defaultLocalEndpoint()),
            remote: agentReference(ownField(this.options, "remote") ?? endpoint) };
          const headerRecord: Record<string, string> = {};
          prepared.headers.forEach((value, key) => { headerRecord[key] = value; });
          mask = createA2aFailureMask(headerRecord, prepared.card);
        })) {
          signal.throwIfAborted();
          const frame = await this.incrementalFrame(result, request, context!, mask!, forwarded, traceId, seen, true, signal);
          signal.throwIfAborted();
          yield frame;
        }
        return;
      }
      this.requireStreaming(this.agentCardValue);
      context = await this.exchangeContext(forwarded);
      this.requireStreaming(ownField(context, "card"));
      this.authPolicyReport(context, method, forwarded);
      const headers = this.withExtensions(this.headers({ Accept: "text/event-stream", "Content-Type": "application/json" }, ownField(forwarded, "headers")), ownField(forwarded, "extensions"));
      mask = createA2aFailureMask(headers, ownField(context, "card"));
      signal.throwIfAborted();
      this.warnInspectSent(context, method, forwarded);
      const response = await fetchKeepingTraceOnOrigin(this.fetchImpl, context.url, {
        method: "POST", headers, body: JSON.stringify(request), signal
      });
      setOwn(failure, "status", response.status);
      failure.kind = response.ok ? "parse" : "http";
      if (!response.ok) {
        // The reader owns cancellation even when a fetch fake or peer body ignores the signal.
        const decoder = new TextDecoder();
        let body = "";
        if (response.body !== null) {
          for await (const bytes of a2aV1Chunks(response, this.maxBytes(), signal, `A2A ${method} error body`)) body += decoder.decode(bytes, { stream: true });
        }
        failure.body = body + decoder.decode();
        throw new A2AClientError(`A2A ${method} failed with HTTP ${response.status}.`, {
          status: response.status, body: mask.text(failure.body).slice(0, 2000)
        });
      }
      for await (const responseItem of streamA2ASseResponsesWithMask(response, this.maxBytes(), mask, (data) => { failure.body = data; }, signal)) {
        failure.kind = ownField(responseItem, "error") !== undefined ? "json-rpc" : "parse";
        assertJsonRpcResponseMatches(responseItem, request, mask);
        assertJsonRpcResponseOk(responseItem);
        const result = objectValue(ownField(responseItem, "result"));
        if (result === undefined) throw a2aError("A2A invalid stream result.");
        const frame = await this.incrementalFrame(result, request, context, mask, forwarded, traceId, seen, false, signal);
        signal.throwIfAborted();
        yield frame;
      }
    } catch (error) {
      const mapped = timedOut && !outer?.aborted
        ? new A2AClientError(v1 ? "A2A v1 stream timed out." : `A2A ${method} timed out after ${timeout} ms.`, error instanceof A2AClientError ? error.details : {}) : error;
      if (v1) throw this.v1Failure(mapped, error instanceof A2AClientError
        ? ownField(error.details, "requestSent") ?? false : context !== undefined);
      if (context !== undefined && mask !== undefined) await this.recordRpcFailure(request, context, forwarded, mask, failure, mapped, signal);
      throw mapped;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      outer?.removeEventListener("abort", onAbort);
      controller.abort();
    }
  }

  private async incrementalFrame(
    result: JsonObject, request: A2AJsonRpcRequest, context: A2AExchangeContext, mask: A2AFailureMask,
    options: A2AClientRequestOptions, traceId: string, seen: Set<string>, v1: boolean, signal: AbortSignal
  ): Promise<JsonObject> {
    const safe = mask.json(maskA2aPeerKeys(result, mask, v1 ? a2aPeerV1Keys : a2aPeerLegacyKeys)) as JsonObject;
    const sink = ownField(this.options, "trace");
    if (sink === undefined) return safe;
    const requestMessage = objectValue(ownField(ownField(request, "params") ?? {}, "message"));
    const traceResult = v1 ? a2aV1TraceFrame(safe) : safe;
    // The collecting mapper reads update.message into synthetic task history, not a flat message itself.
    const traceResponse = Array.isArray(ownField(traceResult, "parts")) && typeof ownField(traceResult, "role") === "string"
      ? { ...traceResult, message: traceResult } : traceResult;
    const trace = createInteractionTraceFromA2aExchange({
      request, responses: [{ result: traceResponse }],
      local: context.local, remote: context.remote, endpoint: context.endpoint, traceId,
      ...(requestMessage !== undefined ? { requestMessage } : {}),
      metadata: compactJson({ ...(ownField(this.options, "metadata") ?? {}), ...(ownField(options, "metadata") ?? {}) })
    });
    // Snapshot histories can replay earlier messages. Emit their original mapping once, but retain
    // changed artifact/message content. A frame's delegation is not a new delegation of the task.
    const events = trace.events.filter((event) => {
      // A standalone artifact is synthesized as completed by the collecting mapper; a live
      // stream still needs its terminal status frame, even when an artifact says lastChunk.
      if (ownField(traceResult, "kind") === "artifact-update" && event.kind === "agent.task.completed") return false;
      const message = ownField(event, "message");
      const task = ownField(event, "task");
      const key = JSON.stringify([event.kind, message !== undefined
        ? [ownField(message, "id"), ownField(message, "taskId"), ownField(message, "from"), ownField(message, "to"),
          ownField(message, "content"), ownField(message, "metadata")]
        : [task !== undefined ? ownField(task, "id") : undefined,
          event.kind === "agent.task.completed" && task !== undefined ? ownField(task, "status") : undefined]]);
      // Equal append payloads are distinct deltas; only snapshot/history replay is redundant.
      const append = ownField(traceResult, "kind") === "artifact-update" && ownField(traceResult, "append") === true
        && ownField(ownField(event, "metadata") ?? {}, "source") === "artifact";
      if (seen.has(key) && !append) return false;
      seen.add(key);
      return true;
    });
    await recordInteractionTraceToTraceSink({ ...trace, events }, {
      record: (event) => recordA2aStreamTraceEvent(sink, event, mask, signal)
    }, { traceId, runId: ownField(options, "runId") ?? String(request.id) });
    return safe;
  }

  async getTask(input: A2ATaskQueryInput, options: A2AClientRequestOptions = {}): Promise<A2AClientExchangeResult> {
    const context = await this.exchangeContext(options);
    const authPolicy = this.authPolicyReport(context, "tasks/get", options);
    const request = this.jsonRpcRequest("tasks/get", compactJson({
      ...taskIdParams(input),
      contextId: input.contextId,
      historyLength: input.historyLength
    }), options.rpcId);
    this.warnInspectSent(context, "tasks/get", options);
    const response = await this.rpc(request, context, options);
    return this.exchangeResult(request, [response], context, undefined, options, authPolicy);
  }

  async cancelTask(input: A2ATaskQueryInput, options: A2AClientRequestOptions = {}): Promise<A2AClientExchangeResult> {
    const context = await this.exchangeContext(options);
    const authPolicy = this.authPolicyReport(context, "tasks/cancel", options);
    const request = this.jsonRpcRequest("tasks/cancel", taskIdParams(input), options.rpcId);
    this.warnInspectSent(context, "tasks/cancel", options);
    const response = await this.rpc(request, context, options);
    return this.exchangeResult(request, [response], context, undefined, options, authPolicy);
  }

  async resubscribeTask(input: A2ATaskQueryInput, options: A2AClientRequestOptions = {}): Promise<A2AClientExchangeResult> {
    this.requireStreaming(this.agentCardValue);
    const context = await this.exchangeContext(options);
    this.requireStreaming(ownField(context, "card"));
    const authPolicy = this.authPolicyReport(context, "tasks/resubscribe", options);
    const request = this.jsonRpcRequest("tasks/resubscribe", taskIdParams(input), options.rpcId);
    this.warnInspectSent(context, "tasks/resubscribe", options);
    const responses = await this.streamRpc(request, context, options);
    return this.exchangeResult(request, responses, context, undefined, options, authPolicy);
  }

  async setPushNotificationConfig(
    input: A2APushNotificationConfigInput,
    options: A2AClientRequestOptions = {}
  ): Promise<A2AClientExchangeResult> {
    const context = await this.exchangeContext(options);
    const authPolicy = this.authPolicyReport(context, "tasks/pushNotificationConfig/set", options);
    const request = this.jsonRpcRequest("tasks/pushNotificationConfig/set", compactJson({
      taskId: input.taskId,
      pushNotificationConfig: input.pushNotificationConfig
    }), options.rpcId);
    this.warnInspectSent(context, "tasks/pushNotificationConfig/set", options);
    const response = await this.rpc(request, context, options);
    return this.exchangeResult(request, [response], context, undefined, options, authPolicy);
  }

  async getPushNotificationConfig(
    input: A2APushNotificationConfigQueryInput,
    options: A2AClientRequestOptions = {}
  ): Promise<A2AClientExchangeResult> {
    const context = await this.exchangeContext(options);
    const authPolicy = this.authPolicyReport(context, "tasks/pushNotificationConfig/get", options);
    const request = this.jsonRpcRequest("tasks/pushNotificationConfig/get", pushNotificationConfigQueryParams(input), options.rpcId);
    this.warnInspectSent(context, "tasks/pushNotificationConfig/get", options);
    const response = await this.rpc(request, context, options);
    return this.exchangeResult(request, [response], context, undefined, options, authPolicy);
  }

  async listPushNotificationConfigs(
    input: A2APushNotificationConfigQueryInput,
    options: A2AClientRequestOptions = {}
  ): Promise<A2AClientExchangeResult> {
    const context = await this.exchangeContext(options);
    const authPolicy = this.authPolicyReport(context, "tasks/pushNotificationConfig/list", options);
    const request = this.jsonRpcRequest("tasks/pushNotificationConfig/list", taskIdParams(input), options.rpcId);
    this.warnInspectSent(context, "tasks/pushNotificationConfig/list", options);
    const response = await this.rpc(request, context, options);
    return this.exchangeResult(request, [response], context, undefined, options, authPolicy);
  }

  async deletePushNotificationConfig(
    input: A2APushNotificationConfigQueryInput,
    options: A2AClientRequestOptions = {}
  ): Promise<A2AClientExchangeResult> {
    if (input.pushNotificationConfigId === undefined) {
      throw new A2AClientError("A2A push notification config deletion requires pushNotificationConfigId.");
    }
    const context = await this.exchangeContext(options);
    const authPolicy = this.authPolicyReport(context, "tasks/pushNotificationConfig/delete", options);
    const request = this.jsonRpcRequest("tasks/pushNotificationConfig/delete", pushNotificationConfigQueryParams(input), options.rpcId);
    this.warnInspectSent(context, "tasks/pushNotificationConfig/delete", options);
    const response = await this.rpc(request, context, options);
    return this.exchangeResult(request, [response], context, undefined, options, authPolicy);
  }

  /**
   * Raw A2A 1.0 calls, without legacy normalization, redirects, fallback or retries.
   * The first `supportedInterfaces` entry with protocolBinding JSONRPC or HTTP+JSON at protocolVersion 1.0 that passes the
   * checks (origin, credentials in its URL, an empty or non-string tenant) is used. One that fails is skipped and gets nothing;
   * when none passes, the call is refused before it is sent with the first failing entry's refusal.
   * HTTP+JSON maps each method onto its section 11.3 route with `application/a2a+json`, and its google.rpc.Status
   * errors onto the JSON-RPC error codes. An interface tenant is sent as `params.tenant` over JSONRPC and as the
   * leading path segment over HTTP+JSON; a caller `params.tenant` that differs is refused before the request.
   * Discovery uses only agentCardHeaders; RPC uses client headers then per-call headers (case-insensitive).
   * Both force A2A-Version: 1.0. Auth policies use normalized declarations. A signature policy with a key or key set checks the
   * card over its A2A 1.0 section 8.4.1 form (proto-presence defaults removed) on every call; one with no key or key set is refused.
   * CancelTask, ListTasks and the four push config methods have their result checked before it is returned:
   * a Task, a task page, a push config, a config page or `{}`. A malformed result is refused without its text.
   */
  async requestV1(method: "SendMessage" | "GetTask" | "CancelTask" | "ListTasks" | "CreateTaskPushNotificationConfig" | "GetTaskPushNotificationConfig" | "ListTaskPushNotificationConfigs" | "DeleteTaskPushNotificationConfig", params: JsonObject, options: A2AClientRequestOptions = {}): Promise<JsonValue> {
    let requestSent = false;
    let responseStatus: number | undefined;
    try {
      return await withA2aDeadline("A2A v1 operation", this.v1Timeout(options), options.signal, async (signal) => {
        const { url, headers, rest, interfaceTenant } = await this.v1Context(options, signal);
        const id = options.rpcId ?? createId("a2a_rpc");
        const sent = a2aV1Params(params, interfaceTenant);
        const route = rest ? a2aV1RestRoute(method, sent, url) : undefined;
        if (route !== undefined && route.body === undefined) headers.delete("Content-Type");
        const body = route === undefined ? JSON.stringify({ jsonrpc: "2.0", id, method, params: sent }) : route.body === undefined ? undefined : JSON.stringify(route.body);
        signal.throwIfAborted();
        requestSent = true;
        const response = await this.fetchImpl(route?.href ?? url, {
          method: route?.verb ?? "POST", headers, ...(body !== undefined ? { body } : {}), redirect: "manual", signal
        });
        responseStatus = response.status;
        if (route !== undefined) return a2aV1MethodResult(method, await this.v1RestJson(response, signal, id, method === "DeleteTaskPushNotificationConfig"));
        return a2aV1MethodResult(method, a2aV1Result(await this.v1Json(response, signal, id), id, response.status));
      });
    } catch (error) { throw this.v1Failure(error, requestSent, responseStatus); }
  }

  /** Validated A2A 1.0 StreamResponse objects. Breaking iteration cancels the body; no partial legacy traces or retries are produced. */
  async *streamV1(method: "SendStreamingMessage" | "SubscribeToTask", params: JsonObject, options: A2AClientRequestOptions = {}): AsyncIterable<JsonObject> {
    yield* this.streamV1WithContext(method, params, options);
  }

  private async *streamV1WithContext(
    method: "SendStreamingMessage" | "SubscribeToTask", params: JsonObject, options: A2AClientRequestOptions,
    onContext?: (context: { url: string; headers: Headers; card: JsonObject }) => void
  ): AsyncIterable<JsonObject> {
    let requestSent = false;
    let responseStatus: number | undefined;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    try {
      const timeout = this.v1Timeout(options);
      timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
      if (options.signal?.aborted) onAbort();
      options.signal?.addEventListener("abort", onAbort, { once: true });
      const signal = controller.signal;
      const sentMessage = objectValue(params.message);
      const identity: A2aV1StreamIdentity = {
        taskId: optionalString(method === "SubscribeToTask" ? params.id : sentMessage?.taskId),
        contextId: optionalString(sentMessage?.contextId ?? params.contextId)
      };
      if (method === "SubscribeToTask" && !identity.taskId) throw a2aError("A2A v1 invalid task id.");
      this.requireStreaming(this.agentCardValue, true);
      const { url, headers, card, rest, interfaceTenant } = await this.v1Context(options, signal, true);
      const id = options.rpcId ?? createId("a2a_rpc");
      const sent = a2aV1Params(params, interfaceTenant);
      const route = rest ? a2aV1RestRoute(method, sent, url) : undefined;
      onContext?.({ url: route?.href ?? url, headers, card });
      headers.set("Accept", "text/event-stream");
      const request = { jsonrpc: "2.0", id, method, params: sent };
      signal.throwIfAborted();
      requestSent = true;
      const response = await this.fetchImpl(route?.href ?? url, {
        method: "POST", headers, body: JSON.stringify(route === undefined ? request : route.body ?? {}), redirect: "manual", signal
      });
      responseStatus = response.status;
      if (route !== undefined && (!response.ok || response.redirected || regExpTest(/json/i, response.headers.get("content-type") ?? ""))) {
        await this.v1RestJson(response, signal, id, false);
        throw a2aError("A2A v1 invalid stream response.");
      }
      if (route === undefined && (!response.ok || response.redirected || response.headers.get("content-type")?.includes("application/json"))) {
        a2aV1Result(await this.v1Json(response, signal, id), id, response.status);
        throw a2aError("A2A v1 invalid stream response.");
      }
      for await (const data of streamA2aV1Data(response, this.maxBytes(), signal)) {
        let payload: JsonObject | undefined;
        try { payload = objectValue(JSON.parse(data) as JsonValue); } catch { /* Never retain untrusted frame text. */ }
        if (!payload) throw a2aError("A2A v1 invalid stream response.");
        // A2A 1.0 section 11.7: an HTTP+JSON frame is the StreamResponse itself, or a section 11.6 error body after the headers.
        if (route !== undefined && ownField(payload, "error") !== undefined) throw a2aV1RestError(payload, id, response.status, true);
        const result = a2aV1StreamResult(route !== undefined ? payload : a2aV1Result(payload, id, response.status), identity, method);
        yield result;
        if (result.message !== undefined || a2aV1TerminalStates.has(identity.state ?? "")) return;
      }
      if (!identity.started || !a2aV1StoppedStates.has(identity.state ?? "")) throw a2aError("A2A v1 invalid incomplete stream.");
    } catch (error) {
      throw this.v1Failure(timedOut && !options.signal?.aborted ? a2aError("A2A v1 stream timed out.") : error, requestSent, responseStatus);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      controller.abort();
    }
  }

  private requireStreaming(card: JsonObject | undefined, v1 = false): void {
    if (card === undefined) return; // Direct-URL legacy calls have no advertised capabilities to check.
    const capabilities = objectValue(ownField(card, "capabilities"));
    if (ownField(capabilities ?? {}, "streaming") !== true) {
      throw new A2AClientError(`A2A${v1 ? " v1" : ""} streaming not supported.`, { requestSent: false });
    }
  }

  private v1Timeout(options: A2AClientRequestOptions): number {
    const timeout = Math.min(this.options.timeoutMs ?? A2A_DEFAULT_TIMEOUT_MS, options.timeoutMs ?? Infinity);
    if (!Number.isFinite(timeout) || timeout <= 0) throw a2aError("A2A v1 invalid timeout.");
    return timeout;
  }

  private v1Failure(error: unknown, requestSent: boolean, status?: number): A2AClientError {
    const rpc = error instanceof A2AClientError ? error.details.response?.error?.code : undefined;
    // Refresh on the next explicit operation, never replay a possibly effectful send.
    if (rpc === -32009 || rpc === -32601 || (error instanceof A2AClientError && error.message === "A2A v1 interface refused.")) this.v1CardValue = undefined;
    return new A2AClientError(error instanceof A2AClientError ? error.message : "A2A v1 transport error.", {
      ...(status !== undefined ? { status } : {}),
      ...(error instanceof A2AClientError ? error.details : {}), requestSent
    });
  }

  private async v1Json(response: Response, signal: AbortSignal, rpcId?: A2AJsonRpcId): Promise<JsonObject> {
    try {
      if (response.redirected || response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
        void response.body?.cancel().catch(() => undefined);
        throw a2aError("A2A v1 HTTP error.");
      }
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let text = "";
      for await (const bytes of a2aV1Chunks(response, this.maxBytes(), signal)) text += decoder.decode(bytes, { stream: true });
      let payload: JsonObject | undefined;
      try { payload = objectValue(JSON.parse(text + decoder.decode()) as JsonValue); } catch { /* No raw peer diagnostics. */ }
      if (!payload) throw a2aError("A2A v1 invalid JSON response.");
      const error = objectValue(payload.error);
      const rpcError = rpcId !== undefined && payload.jsonrpc === "2.0" && payload.id === rpcId && payload.result === undefined &&
        error !== undefined && Number.isInteger(error.code) && typeof error.message === "string";
      if (!response.ok && !rpcError) throw a2aError("A2A v1 HTTP error.");
      return payload;
    } catch (error) {
      throw new A2AClientError(error instanceof A2AClientError ? error.message : "A2A v1 transport error.", { status: response.status });
    }
  }

  /** An HTTP+JSON answer: a 2xx JSON object (bodyless only where `{}` is the result), or a section 11.6 error mapped onto its JSON-RPC code. */
  private async v1RestJson(response: Response, signal: AbortSignal, rpcId: A2AJsonRpcId, emptyResult: boolean): Promise<JsonObject> {
    let payload: JsonObject | undefined;
    try {
      if (response.redirected || response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
        void response.body?.cancel().catch(() => undefined);
        throw a2aError("A2A v1 HTTP error.");
      }
      if (response.body === null || (emptyResult && response.status === 204)) {
        void response.body?.cancel().catch(() => undefined);
        if (emptyResult && response.ok) return {};
        throw a2aError(response.ok ? "A2A v1 invalid JSON response." : "A2A v1 HTTP error.");
      }
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let text = "";
      for await (const bytes of a2aV1Chunks(response, this.maxBytes(), signal)) text += decoder.decode(bytes, { stream: true });
      text += decoder.decode();
      if (emptyResult && response.ok && text === "") return {};
      try { payload = objectValue(JSON.parse(text) as JsonValue); } catch { /* No raw peer diagnostics. */ }
      if (!payload) throw a2aError(response.ok ? "A2A v1 invalid JSON response." : "A2A v1 HTTP error.");
      // A 2xx body that carries `error` is an error, as on the JSON-RPC path, and is not returned as a result.
      if (response.ok && ownField(payload, "error") === undefined) return payload;
    } catch (error) {
      throw new A2AClientError(error instanceof A2AClientError ? error.message : "A2A v1 transport error.", { status: response.status });
    }
    throw a2aV1RestError(payload, rpcId, response.status, response.ok);
  }

  private async v1Context(options: A2AClientRequestOptions, signal: AbortSignal, streaming = false): Promise<{
    url: string; headers: Headers; card: JsonObject; rest: boolean; interfaceTenant: string | undefined;
  }> {
    // A per-call key that verifies nothing is refused before any request, the card fetch included, as on the legacy path.
    assertA2AAgentCardConfiguredKeys(options.signaturePolicy);
    // A 1.0 card is checked with the keys the policy gives; a policy with none has nothing to check it with and is refused.
    const signaturePolicy = normalizeA2AAgentCardSignaturePolicy(options.signaturePolicy ?? this.options.signaturePolicy);
    if (signaturePolicy.mode !== "off" && !a2aAgentCardSignatureKeysGiven(signaturePolicy))
      throw a2aError("A2A v1 signaturePolicy gives no key or key set; request refused.");
    const base = new URL(this.options.endpointUrl ?? this.options.agentCardUrl ?? "");
    const cardUrl = this.options.agentCardUrl ?? a2aAgentCardUrl(base.href);
    const checked = (raw: string): string => {
      const url = new URL(raw, cardUrl);
      const localHttp = base.protocol === "http:" && ["localhost", "127.0.0.1"].includes(base.hostname);
      if (url.origin !== base.origin || url.username || url.password || base.username || base.password ||
        (url.protocol !== "https:" && !localHttp)) throw a2aError("A2A v1 destination refused.");
      return url.href;
    };
    checked(cardUrl);
    signal.throwIfAborted();
    const ttl = ownField(this.options, "cardCacheTtlMs");
    if (ttl !== undefined && (!Number.isFinite(ttl) || ttl < 0)) throw a2aError("A2A v1 invalid card cache TTL.");
    const callerHeaders = [this.options.headers, options.headers].flatMap((source) => Object.entries(source ?? {}));
    const headers = new Headers({ Accept: "application/json", "Content-Type": "application/json" });
    for (const [name, value] of callerHeaders) headers.set(name, value);
    const cardHeaders = new Headers({ Accept: "application/json" });
    for (const [name, value] of Object.entries(this.options.agentCardHeaders ?? {})) cardHeaders.set(name, value);
    for (const requestHeaders of [cardHeaders, headers]) requestHeaders.set("A2A-Version", "1.0");
    const declared = declaredA2aExtensions(options.extensions ?? this.options.extensions);
    if (declared.length > 0 && !headers.has("A2A-Extensions")) headers.set("A2A-Extensions", declared.join(", "));
    const discoveryUrl = checked(cardUrl);
    const cached = this.v1CardValue;
    let card = this.agentCardValue ?? (cached !== undefined && (ownField(cached, "expiresAt") ?? 0) > Date.now() ? ownField(cached, "card") : undefined);
    let discovered: Response | undefined;
    if (card === undefined) {
      if (this.v1CardFetchInFlight?.url === discoveryUrl && options.signal === undefined) {
        const shared = await this.v1CardFetchInFlight.promise;
        card = shared.card;
        discovered = shared.discovered;
      } else {
        for (const [name, value] of Object.entries(a2aCardValidators(cached, discoveryUrl))) cardHeaders.set(name, value);
        const promise = (async () => {
          const resp = await this.fetchImpl(discoveryUrl, { method: "GET", headers: cardHeaders, redirect: "manual", signal });
          const parsed = resp.status === 304 && !resp.redirected && cached !== undefined && ownField(cached, "url") === discoveryUrl
            ? ownField(cached, "card")! : await this.v1Json(resp, signal);
          return { card: parsed, discovered: resp };
        })();
        if (options.signal === undefined) {
          const entry = { url: discoveryUrl, promise };
          this.v1CardFetchInFlight = entry;
          const clear = () => { if (this.v1CardFetchInFlight === entry) this.v1CardFetchInFlight = undefined; };
          void promise.then(clear, clear);
        }
        const shared = await promise;
        card = shared.card;
        discovered = shared.discovered;
      }
    }
    const signatureFailed = signaturePolicy.mode !== "off" && !ownField(await a2aVerifyAgentCardSignatures(card, {
      ...signaturePolicy, trustProviderFetch: this.fetchImpl, trustProviderTimeoutMs: this.v1Timeout(options),
      trustProviderMaxBytes: this.maxBytes(), trustProviderSignal: signal
    }, a2aV1AgentCardSignaturePayload(card), this.trustProviderCache), "ok");
    // Fixed text only: the report holds the card and its kids, which the peer controls.
    if (signatureFailed && signaturePolicy.mode === "enforce") throw a2aError("A2A v1 Agent Card signature check failed; request refused.");
    const extensions = ownField(objectValue(ownField(card, "capabilities")) ?? {}, "extensions");
    // A required extension is refused unless this client declares its URI (it then sends it in A2A-Extensions).
    if (extensions !== undefined && (!Array.isArray(extensions) || extensions.some((item) => ownField(objectValue(item) ?? {}, "required") &&
      !declared.includes(optionalString(ownField(objectValue(item) ?? {}, "uri")) ?? "")))) throw a2aError("A2A v1 required extensions refused.");
    // Card order is the preference: the first JSONRPC or HTTP+JSON 1.0 entry that passes the origin, credential and tenant
    // checks is selected. Nothing is sent to an entry that fails one; when none passes, the first such entry's refusal is thrown.
    let entry: JsonObject | undefined;
    let url = "";
    let tenant: string | undefined;
    let refusal: unknown;
    for (const item of arrayValue(ownField(card, "supportedInterfaces")).map(objectValue)) {
      if (item === undefined || !["JSONRPC", "HTTP+JSON"].includes(optionalString(ownField(item, "protocolBinding")) ?? "") ||
        !regExpTest(/^1\.0(?:\.\d+)?$/, optionalString(ownField(item, "protocolVersion")) ?? "")) continue;
      // A2A 1.0 section 3.1.3: a request's tenant matches the selected interface's tenant when the interface sets one.
      const given = ownField(item, "tenant");
      const raw = optionalString(ownField(item, "url"));
      try {
        if ((given !== undefined && (typeof given !== "string" || given === "")) || !raw) throw a2aError("A2A v1 interface refused.");
        url = checked(raw);
      } catch (error) {
        if (refusal === undefined) refusal = error;
        continue;
      }
      entry = item;
      tenant = typeof given === "string" ? given : undefined;
      break;
    }
    if (entry === undefined) throw refusal ?? a2aError("A2A v1 interface refused.");
    const rest = ownField(entry, "protocolBinding") === "HTTP+JSON";
    // A2A 1.0 section 14.1.1: application/a2a+json is the HTTP+JSON media type; a caller's own Accept or Content-Type stays.
    if (rest) for (const [name, value] of [["Accept", "application/a2a+json, application/json"], ["Content-Type", "application/a2a+json"]] as const)
      if (!callerHeaders.some(([given]) => given.toLowerCase() === name.toLowerCase())) headers.set(name, value);
    if (discovered !== undefined) this.v1CardValue = a2aCardCache(discovered, card, discoveryUrl, cached, ttl);
    const policy = normalizeA2AAuthPolicy(ownField(options, "authPolicy") ?? ownField(this.options, "authPolicy"));
    if (ownField(policy, "mode") !== "off") {
      const headerRecord: Record<string, string> = {};
      headers.forEach((value, key) => { headerRecord[key] = value; });
      const report = evaluateA2AAuthPolicy(card, { policy, headers: headerRecord });
      // Do not expose peer-controlled scheme names or raw declarations in the v1 error surface.
      if (ownField(policy, "mode") === "enforce" && ownField(report, "ok") !== true)
        throw a2aError("A2A v1 auth policy rejected request.");
    }
    // A stream call to a card without streaming is refused here, so a refused stream call emits no inspect warning.
    if (streaming) this.requireStreaming(card, true);
    if (signatureFailed) {
      process.emitWarning(
        "An A2A v1 call is sent although the Agent Card's signature check failed, because signaturePolicy mode is \"inspect\"; " +
          "under mode \"enforce\", the default with a key or key set, such a card is refused before anything is sent.",
        { code: A2A_SIGNATURE_INSPECT_WARNING_CODE }
      );
    }
    return { url, headers, card, rest, interfaceTenant: typeof tenant === "string" ? tenant : undefined };
  }
  private async rpc(
    request: A2AJsonRpcRequest,
    context: A2AExchangeContext,
    options: A2AClientRequestOptions
  ): Promise<A2AJsonRpcResponse> {
    const headers = this.withExtensions(this.headers({ Accept: "application/json", "Content-Type": "application/json" }, options.headers), options.extensions);
    const mask = createA2aFailureMask(headers, ownField(context, "card"));
    const failure: A2ARpcFailureTrace = { kind: "transport" };
    try {
      return await withA2aDeadline(`A2A ${request.method}`, this.timeoutMs(), options.signal, async (signal) => {
        const response = await fetchKeepingTraceOnOrigin(this.fetchImpl, context.url, {
          method: "POST",
          headers,
          body: JSON.stringify(request),
          signal
        });
        failure.status = response.status;
        failure.kind = response.ok ? "parse" : "http";
        if (!response.ok) {
          failure.body = await readBoundedA2aText(response, this.maxBytes(), `A2A ${request.method} error body`);
          throw new A2AClientError(`A2A ${request.method} failed with HTTP ${response.status}.`, {
            status: response.status,
            body: mask.text(failure.body).slice(0, 2000)
          });
        }
        const payload = await readJsonObject(response, `A2A ${request.method} response`, this.maxBytes(), mask.text, (text) => { failure.body = text; });
        const parsed = maskA2aFailureResponse(jsonRpcResponse(payload), mask);
        failure.kind = parsed.error !== undefined ? "json-rpc" : "parse";
        assertJsonRpcResponseMatches(parsed, request, mask);
        assertJsonRpcResponseOk(parsed);
        return parsed;
      });
    } catch (error) {
      await this.recordRpcFailure(request, context, options, mask, failure, error);
      throw error;
    }
  }

  private async streamRpc(
    request: A2AJsonRpcRequest,
    context: A2AExchangeContext,
    options: A2AClientRequestOptions
  ): Promise<A2AJsonRpcResponse[]> {
    const headers = this.withExtensions(this.headers({ Accept: "text/event-stream", "Content-Type": "application/json" }, options.headers), options.extensions);
    const mask = createA2aFailureMask(headers, ownField(context, "card"));
    const failure: A2ARpcFailureTrace = { kind: "transport" };
    try {
      return await withA2aDeadline(`A2A ${request.method}`, this.timeoutMs(), options.signal, async (signal) => {
        const response = await fetchKeepingTraceOnOrigin(this.fetchImpl, context.url, {
          method: "POST",
          headers,
          body: JSON.stringify(request),
          signal
        });
        failure.status = response.status;
        failure.kind = response.ok ? "parse" : "http";
        if (!response.ok) {
          failure.body = await readBoundedA2aText(response, this.maxBytes(), `A2A ${request.method} error body`);
          throw new A2AClientError(`A2A ${request.method} failed with HTTP ${response.status}.`, {
            status: response.status,
            body: mask.text(failure.body).slice(0, 2000)
          });
        }
        const responses: A2AJsonRpcResponse[] = [];
        for await (const item of streamA2ASseResponsesWithMask(response, this.maxBytes(), mask, (data) => { failure.body = data; })) {
          failure.kind = item.error !== undefined ? "json-rpc" : "parse";
          assertJsonRpcResponseMatches(item, request, mask);
          assertJsonRpcResponseOk(item);
          const result = ownField(item, "result");
          responses.push(result === undefined ? item : { ...item, result: maskA2aPeerKeys(result, mask, a2aPeerLegacyKeys) });
        }
        return responses;
      });
    } catch (error) {
      await this.recordRpcFailure(request, context, options, mask, failure, error);
      throw error;
    }
  }

  private async recordRpcFailure(
    request: A2AJsonRpcRequest,
    context: A2AExchangeContext,
    options: A2AClientRequestOptions,
    mask: A2AFailureMask,
    failure: A2ARpcFailureTrace,
    error: unknown,
    signal?: AbortSignal
  ): Promise<void> {
    const sink = ownField(this.options, "trace");
    if (sink === undefined || signal?.aborted) return;
    try {
      const message = objectValue(request.params?.message);
      const metadata = mask.json(compactJson({
        ...(this.options.metadata ?? {}),
        ...(options.metadata ?? {}),
        rpcMethod: request.method,
        rpcId: String(request.id),
        exchange: {
          // Mask before clipping, so a credential crossing the boundary cannot leak a prefix.
          request: mask.text(JSON.stringify(request)).slice(0, 2000),
          response: compactJson({
            status: ownField(failure, "status"),
            body: failure.body !== undefined ? mask.text(failure.body).slice(0, 2000) : undefined
          }),
          error: compactJson({
            kind: failure.kind,
            message: error instanceof Error ? mask.text(error.message).slice(0, 500) : undefined
          })
        }
      })) as JsonObject;
      // This is a local failed attempt, not a fabricated JSON-RPC response. Use the same
      // task mapping and sink path as successful exchanges, with an explicit failed status.
      const task = mask.json(compactJson({
        id: optionalString(request.params?.id) ?? optionalString(request.params?.taskId) ?? optionalString(message?.taskId) ?? createId("task_a2a"),
        contextId: optionalString(request.params?.contextId) ?? optionalString(message?.contextId),
        status: { state: "failed" }
      })) as JsonObject;
      const trace = createInteractionTraceFromA2aTask(task, {
        local: context.local,
        remote: context.remote,
        endpoint: context.endpoint,
        objective: `Execute remote A2A ${request.method}.`,
        ...(options.traceId !== undefined ? { traceId: options.traceId } : {}),
        metadata
      });
      await recordInteractionTraceToTraceSink(trace, signal === undefined ? sink : {
        record: (event) => recordA2aStreamTraceEvent(sink, event, mask, signal)
      }, {
        ...(options.traceId !== undefined ? { traceId: options.traceId } : {}),
        runId: options.runId ?? String(request.id)
      });
    } catch {
      // A failing sink or diagnostic masker must not replace the original RPC failure.
    }
  }

  private async exchangeResult(
    request: A2AJsonRpcRequest,
    responses: readonly A2AJsonRpcResponse[],
    context: A2AExchangeContext,
    requestMessage: JsonObject | undefined,
    options: A2AClientRequestOptions,
    authPolicy: A2AAuthPolicyReport | undefined
  ): Promise<A2AClientExchangeResult> {
    const result = responses.at(-1)?.result;
    const interactionTrace = createInteractionTraceFromA2aExchange({
      request,
      responses,
      local: context.local,
      remote: context.remote,
      endpoint: context.endpoint,
      ...(requestMessage !== undefined ? { requestMessage } : {}),
      ...(options.traceId !== undefined ? { traceId: options.traceId } : {}),
      metadata: compactJson({
        ...(this.options.metadata ?? {}),
        ...(options.metadata ?? {})
      })
    });
    const traceEvents = await recordInteractionTraceToTraceSink(
      interactionTrace,
      this.options.trace,
      {
        ...(options.traceId !== undefined ? { traceId: options.traceId } : {}),
        runId: options.runId ?? String(request.id)
      }
    );
    return {
      request,
      responses,
      result,
      ...(context.card !== undefined ? { agentCard: context.card } : {}),
      endpoint: context.endpoint,
      local: context.local,
      remote: context.remote,
      interactionTrace,
      traceEvents,
      ...(authPolicy !== undefined ? { authPolicy } : {}),
      ...(context.signature !== undefined ? { agentCardSignature: context.signature } : {})
    };
  }

  private requestMessage(input: A2ASendMessageInput): JsonObject {
    if (input.message !== undefined) {
      return compactJson({
        ...input.message,
        messageId: optionalString(input.message.messageId) ?? optionalString(input.message.id) ?? input.messageId ?? createId("a2a_msg"),
        contextId: optionalString(input.message.contextId) ?? input.contextId,
        taskId: optionalString(input.message.taskId) ?? input.taskId,
        metadata: compactJson({
          ...(objectValue(input.message.metadata) ?? {}),
          ...(input.metadata ?? {})
        })
      });
    }
    return compactJson({
      kind: "message",
      messageId: input.messageId ?? createId("a2a_msg"),
      role: "user",
      contextId: input.contextId,
      taskId: input.taskId,
      parts: input.parts !== undefined ? input.parts.map((part) => ({ ...part })) : contentToA2aParts(input.content ?? ""),
      metadata: input.metadata
    });
  }

  private messageParams(message: JsonObject, input: A2ASendMessageInput): JsonObject {
    return compactJson({
      message,
      configuration: input.configuration,
      ...(input.params ?? {})
    });
  }

  private jsonRpcRequest(method: A2AJsonRpcMethod, params: JsonObject, rpcId: A2AJsonRpcId | undefined): A2AJsonRpcRequest {
    return {
      jsonrpc: "2.0",
      id: rpcId ?? createId("a2a_rpc"),
      method,
      params
    };
  }

  private async exchangeContext(options: A2AClientRequestOptions): Promise<A2AExchangeContext> {
    assertA2AAgentCardConfiguredKeys(options.signaturePolicy);
    // With a key or key set the card is fetched and checked before anything is sent, from endpointUrl's well-known URL when
    // no card or card URL is given; without one, a client given only endpointUrl sends unchecked, as before.
    const cardResult =
      this.agentCardValue !== undefined || this.cardCacheValue !== undefined || this.options.agentCardUrl !== undefined || this.endpointAgentCardUrl(options) !== undefined
        ? await this.fetchAgentCard(options)
        : undefined;
    const card = cardResult?.card ?? this.agentCardValue;
    const endpoint = cardResult?.endpoint ?? this.endpointValue ?? referenceEndpoint(this.options.remote) ?? createAgentEndpoint({
      id: "a2a:remote-agent",
      kind: "remote_agent",
      name: "A2A Remote Agent",
      transports: ["a2a"]
    });
    this.endpointValue = endpoint;
    // The endpoint's own URL falls back to the card's address when the card names no service; JSON-RPC
    // must never be posted to the card URL, so that fallback is not a service URL.
    const fromEndpoint = a2aServiceUrlFromEndpoint(endpoint);
    const url = this.options.endpointUrl ?? a2aServiceUrl(card) ?? (fromEndpoint !== this.options.agentCardUrl ? fromEndpoint : undefined);
    if (url === undefined) {
      throw new A2AClientError("A2A endpoint URL is required; set endpointUrl or provide an Agent Card with url.");
    }
    return {
      card,
      endpoint,
      url,
      ...(cardResult?.signature !== undefined ? { signature: cardResult.signature } : {}),
      local: agentReference(this.options.local ?? defaultLocalEndpoint()),
      remote: agentReference(this.options.remote ?? endpoint)
    };
  }

  private async cardResult(card: JsonObject, options: A2AClientRequestOptions = {}): Promise<A2AAgentCardDiscoveryResult> {
    const signature = await this.signaturePolicyReport(card, options);
    const endpoint = this.endpointFromCard(card);
    this.endpointValue = endpoint;
    return {
      card,
      endpoint,
      ...(signature !== undefined ? { signature } : {})
    };
  }

  private agentCardFetchResult(card: JsonObject, options: {
    readonly mode: A2AAgentCardFetchResult["mode"];
    readonly url: string;
    readonly replaceCachedCard: boolean;
    readonly request?: A2AJsonRpcRequest;
    readonly response?: A2AJsonRpcResponse;
    readonly authPolicy?: A2AAuthPolicyReport;
    readonly signature?: A2AAgentCardSignatureVerificationReport;
    readonly agentCardSignature?: A2AAgentCardSignatureVerificationReport;
  }): A2AAgentCardFetchResult {
    const signature = options.signature;
    const endpoint = this.endpointFromCard(card);
    if (options.replaceCachedCard) {
      this.agentCardValue = card;
      this.endpointValue = endpoint;
    }
    return {
      mode: options.mode,
      url: options.url,
      card,
      endpoint,
      ...(options.request !== undefined ? { request: options.request } : {}),
      ...(options.response !== undefined ? { response: options.response } : {}),
      replacedCachedCard: options.replaceCachedCard,
      ...(options.authPolicy !== undefined ? { authPolicy: options.authPolicy } : {}),
      ...(signature !== undefined ? { signature } : {}),
      ...(options.agentCardSignature !== undefined ? { agentCardSignature: options.agentCardSignature } : {})
    };
  }

  private endpointFromCard(card: JsonObject): AgentEndpoint {
    return createAgentEndpointFromA2aAgentCard(card, {
      ...(this.options.agentCardUrl !== undefined ? { cardUrl: this.options.agentCardUrl } : {}),
      ...(this.options.metadata !== undefined ? { metadata: this.options.metadata } : {})
    });
  }

  private headers(base: Record<string, string>, requestHeaders: Record<string, string> | undefined): Record<string, string> {
    // The calling tool's span goes only where the configured headers go: the endpoint, and a card on its origin.
    // It replaces a configured trace header of any letter case, and a per-request one of any case replaces it.
    const trace = activeTraceHeaders();
    const request = requestHeaders ?? {};
    const without = (headers: Record<string, string>, names: readonly string[]) =>
      Object.fromEntries(Object.entries(headers).filter(([name]) => !names.includes(name.toLowerCase())));
    const own = Object.keys(trace).filter((name) => !Object.keys(request).some((key) => key.toLowerCase() === name));
    return {
      ...without({ ...base, ...(this.options.headers ?? {}) }, Object.keys(trace)),
      ...Object.fromEntries(own.map((name) => [name, trace[name]!])),
      ...request
    };
  }

  /** A2A 1.0 sections 3.2.6 and 9.2/11.2: one comma-separated A2A-Extensions field on operation requests, never on card discovery. A header already set by name wins. */
  private withExtensions(headers: Record<string, string>, extensions: readonly string[] | undefined): Record<string, string> {
    const declared = declaredA2aExtensions(extensions ?? this.options.extensions);
    return declared.length === 0 || Object.keys(headers).some((name) => name.toLowerCase() === "a2a-extensions")
      ? headers : { ...headers, "A2A-Extensions": declared.join(", ") };
  }

  /**
   * Headers for the public Agent Card fetch. The configured and per-request headers are meant for
   * the agent's endpoint, so they go with the card fetch only when the card is served from the
   * configured `endpointUrl`'s origin; `agentCardHeaders` always go.
   */
  private agentCardFetchHeaders(cardUrl: string, requestHeaders: Record<string, string> | undefined): Record<string, string> {
    const base = { Accept: "application/json" };
    const endpointUrl = this.options.endpointUrl;
    const sameOrigin = endpointUrl !== undefined && urlOrigin(endpointUrl) !== undefined && urlOrigin(endpointUrl) === urlOrigin(cardUrl);
    return {
      ...(sameOrigin ? this.headers(base, requestHeaders) : base),
      ...(this.options.agentCardHeaders ?? {})
    };
  }

  private authPolicyReport(
    context: A2AExchangeContext,
    operation: string,
    options: A2AClientRequestOptions,
    requireAuthentication = false
  ): A2AAuthPolicyReport | undefined {
    const policy = normalizeA2AAuthPolicy(options.authPolicy ?? this.options.authPolicy);
    if (policy.mode === "off") {
      return undefined;
    }
    const report = evaluateA2AAuthPolicy(context.card, {
      headers: this.headers({}, options.headers),
      operation,
      policy,
      requireAuthentication
    });
    if (policy.mode === "enforce" && !report.ok) {
      throw new A2AClientError(`A2A auth policy rejected ${operation}: ${report.issues.map((issue) => issue.message).join("; ")}`, {
        authPolicy: report
      });
    }
    return report;
  }

  /**
   * Under mode "inspect" with a key or key set, a call about to be sent after a failed card check emits a process warning that
   * names the call, the kid and the reason. It runs just before the request, so a call refused first (by its auth policy, say)
   * sends nothing and warns nothing.
   */
  private warnInspectSent(context: A2AExchangeContext, operation: string, options: A2AClientRequestOptions): void {
    const checked = context.signature;
    if (checked !== undefined && !checked.ok && checked.mode === "inspect" && this.signatureKeysGiven(options)) {
      process.emitWarning(
        `A2A ${operation} is sent although the Agent Card's signature check failed, because signaturePolicy mode is "inspect": ` +
          `${a2aAgentCardSignatureReportMessages(checked).join("; ")} The report is on the result as agentCardSignature; ` +
          "under mode \"enforce\", the default with a key or key set, such a card is refused before anything is sent.",
        { code: A2A_SIGNATURE_INSPECT_WARNING_CODE }
      );
    }
  }

  /** Whether the call's signature policy (the call's own, else the client's) gives a key or key set and checks anything. */
  private signatureKeysGiven(options: A2AClientRequestOptions): boolean {
    const policy = options.signaturePolicy ?? this.options.signaturePolicy;
    return policy !== undefined && typeof policy !== "string" && policy.mode !== "off" && a2aAgentCardSignatureKeysGiven(policy);
  }

  /** endpointUrl's well-known Agent Card URL, when the call's policy gives a key or key set; otherwise none. */
  private endpointAgentCardUrl(options: A2AClientRequestOptions): string | undefined {
    const endpointUrl = this.options.endpointUrl;
    return endpointUrl !== undefined && this.signatureKeysGiven(options) ? a2aAgentCardUrl(endpointUrl) : undefined;
  }

  private async signaturePolicyReport(
    card: JsonObject | undefined,
    options: A2AClientRequestOptions
  ): Promise<A2AAgentCardSignatureVerificationReport | undefined> {
    const policy = normalizeA2AAgentCardSignaturePolicy(options.signaturePolicy ?? this.options.signaturePolicy);
    if (policy.mode === "off") {
      return undefined;
    }
    const report = await a2aVerifyAgentCardSignatures(card, {
      ...policy,
      trustProviderFetch: this.fetchImpl,
      trustProviderTimeoutMs: this.timeoutMs(),
      trustProviderMaxBytes: this.maxBytes(),
      ...(options.signal !== undefined ? { trustProviderSignal: options.signal } : {})
    }, undefined, this.trustProviderCache);
    if (policy.mode === "enforce" && !report.ok) {
      throw new A2AClientError(`A2A Agent Card signature policy rejected card: ${a2aAgentCardSignatureReportMessages(report).join("; ")}`, {
        signature: report
      });
    }
    return report;
  }
}

const a2aV1TerminalStates = new Set(["COMPLETED", "FAILED", "CANCELED", "REJECTED"].map((state) => `TASK_STATE_${state}`));
const a2aV1StoppedStates = new Set([...a2aV1TerminalStates, "TASK_STATE_INPUT_REQUIRED", "TASK_STATE_AUTH_REQUIRED"]);
const a2aV1States = new Set([...a2aV1StoppedStates, "TASK_STATE_SUBMITTED", "TASK_STATE_WORKING"]);
interface A2aV1StreamIdentity {
  taskId: string | undefined;
  contextId: string | undefined;
  started?: boolean;
  state?: string;
}

function a2aV1Result(payload: JsonObject, id: A2AJsonRpcId, status: number): JsonValue {
  const error = objectValue(payload.error);
  if (payload.jsonrpc !== "2.0" || payload.id !== id || (payload.result !== undefined) === (payload.error !== undefined) ||
    (payload.error !== undefined && (!error || !Number.isInteger(error.code) || typeof error.message !== "string")))
    throw new A2AClientError("A2A v1 invalid response.", { status });
  if (error) throw new A2AClientError("A2A v1 RPC error.", { status,
    response: { jsonrpc: "2.0", id, error: { code: error.code as number, message: "Remote RPC error." } } });
  return payload.result!;
}

/** The params a v1 call sends: the selected interface's tenant is added, and a caller tenant that differs is refused before egress. */
function a2aV1Params(params: JsonObject, tenant: string | undefined): JsonObject {
  if (tenant === undefined) return params;
  const given = ownField(params, "tenant");
  if (given !== undefined && given !== tenant) throw a2aError("A2A v1 tenant refused.");
  return { ...params, tenant };
}

/**
 * The A2A 1.0 section 11.3 HTTP+JSON route of a v1 method. Path fields leave the parameters; POST sends the rest as its
 * body, GET and DELETE send scalar fields as camelCase query keys (section 11.5). A tenant is the leading path segment,
 * as in the proto's `/{tenant}/...` bindings. A missing path field or a nested query value is refused before egress.
 */
function a2aV1RestRoute(method: string, params: JsonObject, base: string): { href: string; verb: "GET" | "POST" | "DELETE"; body?: JsonObject } {
  const invalid = (): never => { throw a2aError("A2A v1 invalid request parameters."); };
  // encodeURIComponent keeps "." and "..", which URL resolution would turn into a move out of the interface path.
  const encoded = (value: JsonValue | undefined): string =>
    typeof value === "string" && value !== "" && value !== "." && value !== ".." ? encodeURIComponent(value) : invalid();
  const segment = (key: string): string => encoded(ownField(params, key));
  const tenant = ownField(params, "tenant");
  const prefix = tenant === undefined ? "" : `/${encoded(tenant)}`;
  const route = ((): { verb: "GET" | "POST" | "DELETE"; path: string; keys: string[] } => {
    switch (method) {
      case "SendMessage": return { verb: "POST", path: "/message:send", keys: [] };
      case "SendStreamingMessage": return { verb: "POST", path: "/message:stream", keys: [] };
      case "GetTask": return { verb: "GET", path: `/tasks/${segment("id")}`, keys: ["id"] };
      case "CancelTask": return { verb: "POST", path: `/tasks/${segment("id")}:cancel`, keys: ["id"] };
      case "SubscribeToTask": return { verb: "POST", path: `/tasks/${segment("id")}:subscribe`, keys: ["id"] };
      case "ListTasks": return { verb: "GET", path: "/tasks", keys: [] };
      case "CreateTaskPushNotificationConfig": return { verb: "POST", path: `/tasks/${segment("taskId")}/pushNotificationConfigs`, keys: ["taskId"] };
      case "ListTaskPushNotificationConfigs": return { verb: "GET", path: `/tasks/${segment("taskId")}/pushNotificationConfigs`, keys: ["taskId"] };
      case "GetTaskPushNotificationConfig":
        return { verb: "GET", path: `/tasks/${segment("taskId")}/pushNotificationConfigs/${segment("id")}`, keys: ["taskId", "id"] };
      case "DeleteTaskPushNotificationConfig":
        return { verb: "DELETE", path: `/tasks/${segment("taskId")}/pushNotificationConfigs/${segment("id")}`, keys: ["taskId", "id"] };
      default: return invalid();
    }
  })();
  // Object.fromEntries defines each key as an own field, so a "__proto__" key stays data.
  const fields = Object.fromEntries(Object.entries(params).filter(([key]) => key !== "tenant" && !route.keys.includes(key))) as JsonObject;
  const url = new URL(base);
  url.pathname = `${regExpReplace(url.pathname, /\/+$/, "")}${prefix}${route.path}`;
  url.hash = "";
  if (route.verb === "POST") return { href: url.href, verb: route.verb, body: fields };
  for (const [key, value] of Object.entries(fields)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (typeof item === "string") url.searchParams.append(key, item);
      else if (typeof item === "number" && Number.isFinite(item)) url.searchParams.append(key, String(item));
      else if (typeof item === "boolean") url.searchParams.append(key, item ? "true" : "false");
      else invalid();
    }
  }
  return { href: url.href, verb: route.verb };
}

/** A2A 1.0 sections 5.4 and 11.6: each ErrorInfo reason (domain a2a-protocol.org) and its JSON-RPC code. */
const a2aV1RestReasons: Readonly<Record<string, number>> = {
  TASK_NOT_FOUND: -32001, TASK_NOT_CANCELABLE: -32002, PUSH_NOTIFICATION_NOT_SUPPORTED: -32003, UNSUPPORTED_OPERATION: -32004,
  CONTENT_TYPE_NOT_SUPPORTED: -32005, INVALID_AGENT_RESPONSE: -32006, EXTENDED_AGENT_CARD_NOT_CONFIGURED: -32007,
  EXTENSION_SUPPORT_REQUIRED: -32008, VERSION_NOT_SUPPORTED: -32009
};
/** The google.rpc.Code names that carry a JSON-RPC standard error when no A2A reason is given. */
const a2aV1RestStatuses: Readonly<Record<string, number>> = { INVALID_ARGUMENT: -32602, UNIMPLEMENTED: -32601, INTERNAL: -32603 };

/**
 * A section 11.6 error body (`{error:{code,status,message,details}}`) as the same A2AClientError the JSON-RPC path raises
 * for its code, with the peer's message and details withheld. A body that is not one, or names no known reason or
 * status, keeps only its HTTP status. Outside a stream frame or a 2xx body, `error.code` must equal the HTTP status.
 */
function a2aV1RestError(payload: JsonObject | undefined, rpcId: A2AJsonRpcId, status: number, frame = false): A2AClientError {
  const error = objectValue(payload === undefined ? undefined : ownField(payload, "error"));
  const code = error === undefined ? undefined : ownField(error, "code");
  const details = error === undefined ? undefined : ownField(error, "details");
  const valid = error !== undefined && Number.isInteger(code) && (frame || code === status) &&
    typeof ownField(error, "message") === "string" && (details === undefined || Array.isArray(details));
  const info = valid && Array.isArray(details) ? details.map(objectValue).find((item) => item !== undefined &&
    ownField(item, "@type") === "type.googleapis.com/google.rpc.ErrorInfo" && ownField(item, "domain") === "a2a-protocol.org") : undefined;
  const reason = info === undefined ? undefined : optionalString(ownField(info, "reason"));
  const name = valid && error !== undefined ? optionalString(ownField(error, "status")) : undefined;
  const rpc = !valid ? undefined
    : reason !== undefined ? ownField(a2aV1RestReasons, reason)
    : name !== undefined ? ownField(a2aV1RestStatuses, name) : undefined;
  if (rpc === undefined) return new A2AClientError("A2A v1 HTTP error.", { status });
  return new A2AClientError("A2A v1 RPC error.", { status,
    response: { jsonrpc: "2.0", id: rpcId, error: { code: rpc, message: "Remote RPC error." } } });
}

/**
 * The result shape each A2A 1.0 task operation answers with, checked before requestV1 returns it.
 * SendMessage and GetTask results pass through unchanged. Every peer field is read as an own field.
 */
function a2aV1MethodResult(method: string, result: JsonValue): JsonValue {
  const invalid = (): never => { throw a2aError(`A2A v1 invalid ${method} response.`); };
  const text = (value: JsonObject, key: string): boolean => {
    const field = ownField(value, key);
    return typeof field === "string" && field !== "";
  };
  const items = (value: JsonValue | undefined, key: string): JsonValue[] => {
    const field = ownField(objectValue(value) ?? invalid(), key);
    return Array.isArray(field) ? field : invalid();
  };
  const task = (value: JsonValue | undefined): void => {
    const item = objectValue(value) ?? invalid();
    const state = ownField(objectValue(ownField(item, "status")) ?? invalid(), "state");
    if (!text(item, "id") || typeof state !== "string" || !a2aV1States.has(state)) invalid();
  };
  const optionalText = (value: JsonObject, key: string): boolean => {
    const field = ownField(value, key);
    return field === undefined || typeof field === "string";
  };
  const config = (value: JsonValue | undefined): void => {
    const item = objectValue(value) ?? invalid();
    if (!text(item, "url") || !optionalText(item, "taskId") || !optionalText(item, "id")) invalid();
  };
  switch (method) {
    case "CancelTask":
      task(result);
      break;
    case "ListTasks": {
      items(result, "tasks").forEach((item) => task(item));
      const page = result as JsonObject;
      if (typeof ownField(page, "nextPageToken") !== "string" || !Number.isInteger(ownField(page, "pageSize")) ||
        !Number.isInteger(ownField(page, "totalSize"))) invalid();
      break;
    }
    case "CreateTaskPushNotificationConfig":
    case "GetTaskPushNotificationConfig":
      config(result);
      break;
    case "ListTaskPushNotificationConfigs": {
      const page = objectValue(result) ?? invalid();
      const configs = ownField(page, "configs");
      if (configs !== undefined && !Array.isArray(configs)) invalid();
      (Array.isArray(configs) ? configs : []).forEach((item) => config(item));
      if (!optionalText(page, "nextPageToken")) invalid();
      break;
    }
    case "DeleteTaskPushNotificationConfig": {
      const empty = objectValue(result);
      if (empty === undefined || Object.keys(empty).length !== 0) invalid();
      break;
    }
  }
  return result;
}

function a2aV1StreamResult(raw: JsonValue, identity: A2aV1StreamIdentity, method: string): JsonObject {
  const invalid = (): never => { throw a2aError("A2A v1 invalid stream response."); };
  const result = objectValue(raw) ?? invalid();
  const arms = ["task", "message", "statusUpdate", "artifactUpdate"].filter((key) => result[key] !== undefined);
  if (arms.length !== 1) invalid();
  const arm = arms[0]!;
  const value = objectValue(result[arm]) ?? invalid();
  if ((!identity.started && arm !== "task" && arm !== "message") ||
    (identity.started && (arm === "task" || arm === "message")) || (method === "SubscribeToTask" && arm === "message")) invalid();
  const taskId = optionalString(arm === "task" ? value.id : value.taskId);
  const contextId = optionalString(value.contextId);
  if (!contextId || (identity.contextId && identity.contextId !== contextId) ||
    (arm !== "message" && !taskId) || (identity.taskId && taskId !== identity.taskId)) invalid();
  const parts = (rawParts: JsonValue | undefined): void => {
    if (!Array.isArray(rawParts) || rawParts.length === 0 || rawParts.some((part) => !objectValue(part))) invalid();
  };
  const message = (rawMessage: JsonValue | undefined): void => {
    const item = objectValue(rawMessage) ?? invalid();
    if (!optionalString(item.messageId) || !["ROLE_USER", "ROLE_AGENT"].includes(String(item.role)) ||
      (item.contextId !== undefined && item.contextId !== contextId) || (item.taskId !== undefined && item.taskId !== taskId)) invalid();
    parts(item.parts);
  };
  const artifact = (rawArtifact: JsonValue | undefined): void => {
    const item = objectValue(rawArtifact) ?? invalid();
    if (!optionalString(item.artifactId)) invalid();
    parts(item.parts);
  };
  if (arm === "message") message(value);
  if (arm === "task" || arm === "statusUpdate") {
    const status = objectValue(ownField(value, "status")) ?? invalid();
    if (typeof status.state !== "string" || !a2aV1States.has(status.state)) invalid();
    if (status.message !== undefined) message(status.message);
    identity.state = status.state as string;
  }
  if (arm === "task" && value.artifacts !== undefined) {
    if (!Array.isArray(value.artifacts)) invalid();
    (value.artifacts as JsonValue[]).forEach(artifact);
  }
  if (arm === "artifactUpdate") {
    artifact(value.artifact);
    if ([value.append, value.lastChunk].some((flag) => flag !== undefined && typeof flag !== "boolean")) invalid();
  }
  identity.taskId = taskId;
  identity.contextId = contextId;
  identity.started = true;
  return result;
}

/** The reader, not a cooperative peer body, owns cancellation and the byte budget. */
async function* a2aV1Chunks(response: Response, maxBytes: number, signal: AbortSignal, label = "A2A v1 response"): AsyncIterable<Uint8Array> {
  if (!response.body) throw a2aError(`${label} did not include a readable body.`);
  const reader = response.body.getReader();
  const cancel = (): void => { void reader.cancel().catch(() => undefined); };
  let total = 0;
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (signal.aborted) cancel();
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return;
      total += value.byteLength;
      if (total > maxBytes) throw a2aError(`${label} is larger than ${maxBytes} bytes.`);
      yield value;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

async function* streamA2aV1Data(response: Response, maxBytes: number, signal: AbortSignal): AsyncIterable<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const encoder = new TextEncoder();
  let buffer = "";
  let trailingCr = false;
  for await (const bytes of a2aV1Chunks(response, maxBytes, signal)) {
    let text = decoder.decode(bytes, { stream: true });
    if (trailingCr && text) { if (text.startsWith("\n")) text = text.slice(1); trailingCr = false; }
    if (text) trailingCr = text.endsWith("\r");
    buffer += text.replace(/\r\n?/g, "\n");
    const events = splitSseEvents(buffer);
    buffer = events.remainder;
    if (encoder.encode(buffer).byteLength > maxBytes) throw a2aError("A2A v1 SSE frame is larger than its byte limit.");
    for (const block of events.blocks) {
      if (encoder.encode(block).byteLength > maxBytes) throw a2aError("A2A v1 SSE frame is larger than its byte limit.");
      const lines = block.split("\n").filter((line) => line === "data" || line.startsWith("data:"));
      if (lines.length) yield lines.map((line) => line.slice(5).replace(/^ /, "")).join("\n");
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) throw a2aError("A2A v1 invalid incomplete SSE frame.");
}

/** Adapt only protocol fields for the legacy trace mapper; the delivered v1 union stays intact. */
function a2aV1TraceFrame(result: JsonObject): JsonObject {
  const message = (value: JsonObject): JsonObject => ({ ...value,
    role: ownField(value, "role") === "ROLE_AGENT" ? "agent" : "user" });
  const status = (value: JsonObject): JsonObject => {
    const nested = objectValue(ownField(value, "message"));
    const state = regExpReplace(regExpReplace(optionalString(ownField(value, "state")) ?? "", /^TASK_STATE_/, "").toLowerCase(), /_/g, "-");
    return { ...value, state,
      ...(nested !== undefined ? { message: message(nested) } : {}) };
  };
  for (const [arm, kind] of [["task", "task"], ["statusUpdate", "status-update"], ["artifactUpdate", "artifact-update"], ["message", "message"]] as const) {
    const value = objectValue(ownField(result, arm));
    if (value === undefined) continue;
    if (arm === "message") return { ...message(value), kind };
    const rawStatus = objectValue(ownField(value, "status"));
    const history = ownField(value, "history");
    return { ...value, kind, ...(rawStatus !== undefined ? { status: status(rawStatus) } : {}),
      ...(Array.isArray(history) ? { history: history.map((item) => {
        const entry = objectValue(item);
        return entry !== undefined ? message(entry) : item;
      }) } : {}) };
  }
  return result;
}

interface A2AExchangeContext {
  readonly card: JsonObject | undefined;
  readonly endpoint: AgentEndpoint;
  readonly url: string;
  readonly signature?: A2AAgentCardSignatureVerificationReport;
  readonly local: AgentReference;
  readonly remote: AgentReference;
}

const A2A_AGENT_CARD_PATH = "/.well-known/agent-card.json";
const A2A_LEGACY_AGENT_CARD_PATH = "/.well-known/agent.json";

/** The Agent Card URL for an agent's base URL: `<origin>/.well-known/agent-card.json` (A2A 0.3 and later). */
export function a2aAgentCardUrl(baseUrl: string): string {
  return wellKnownUrl(baseUrl, A2A_AGENT_CARD_PATH);
}

/** The pre-0.3 Agent Card URL, `<origin>/.well-known/agent.json`; card discovery falls back to it on a 404. */
export function a2aLegacyAgentCardUrl(baseUrl: string): string {
  return wellKnownUrl(baseUrl, A2A_LEGACY_AGENT_CARD_PATH);
}

function wellKnownUrl(baseUrl: string, pathname: string): string {
  const url = new URL(baseUrl);
  url.pathname = pathname;
  url.search = "";
  url.hash = "";
  return url.toString();
}

/** The legacy card URL to retry when `cardUrl` is the current well-known path; otherwise undefined. */
function legacyAgentCardUrlFor(cardUrl: string): string | undefined {
  try {
    const url = new URL(cardUrl);
    return url.pathname === A2A_AGENT_CARD_PATH ? a2aLegacyAgentCardUrl(cardUrl) : undefined;
  } catch {
    return undefined;
  }
}

function urlOrigin(value: string): string | undefined {
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}

export function createA2AAgentCardAuthProfile(card: JsonObject | undefined): A2AAgentCardAuthProfile {
  if (card === undefined) {
    return {
      schemes: [],
      requirements: [],
      requiresAuthentication: false,
      allowsAnonymous: true,
      issues: []
    };
  }
  const issues: A2AAuthProfileIssue[] = [];
  const rawSchemes = objectValue(ownField(card, "securitySchemes"));
  const schemes = rawSchemes === undefined
    ? []
    : Object.entries(rawSchemes)
      .map(([id, value]) => objectValue(value) === undefined ? undefined : a2aSecurityScheme(id, objectValue(value)!))
      .filter((value): value is A2AAgentCardSecurityScheme => value !== undefined);
  const schemeIds = new Set(schemes.map((scheme) => ownField(scheme, "id")));
  const v1Requirements = ownField(card, "securityRequirements");
  const security = v1Requirements === undefined ? ownField(card, "security") : v1Requirements;
  if (security !== undefined && !Array.isArray(security)) issues.push({
    code: "security_requirement_invalid", message: "Agent Card security requirements must be an array."
  });
  const rawSecurity = arrayValue(security);
  const requirements: A2AAgentCardSecurityRequirement[] = [];
  if (rawSecurity.length > 0 && rawSchemes === undefined) {
    issues.push({
      code: "security_schemes_missing",
      message: "Agent Card declares security requirements without securitySchemes."
    });
  }
  for (const [index, item] of rawSecurity.entries()) {
    const object = objectValue(item);
    if (object === undefined) {
      issues.push({
        code: "security_requirement_invalid",
        message: `Agent Card security requirement at index ${index} must be an object.`
      });
      continue;
    }
    const wrapped = v1Requirements === undefined ? undefined : ownField(object, "schemes");
    const entries = wrapped === undefined ? object : objectValue(wrapped);
    if (entries === undefined) {
      issues.push({ code: "security_requirement_invalid", message: `Agent Card security requirement at index ${index} has an invalid schemes map.` });
      continue;
    }
    const requirementSchemes = Object.entries(entries).map(([schemeId, value]) => {
      const list = objectValue(value);
      const scopes = v1Requirements !== undefined && list !== undefined ? ownField(list, "list") ?? [] : value;
      if (v1Requirements !== undefined && (!Array.isArray(scopes) || scopes.some((scope) => typeof scope !== "string"))) {
        issues.push({ code: "security_requirement_invalid", schemeId, message: `Agent Card security requirement for ${schemeId} has invalid scopes.` });
      }
      if (!schemeIds.has(schemeId)) {
        issues.push({
          code: "security_requirement_unknown_scheme",
          schemeId,
          message: `Agent Card security requirement references unknown scheme ${schemeId}.`
        });
      }
      return {
        schemeId,
        scopes: stringArray(scopes)
      };
    });
    requirements.push({
      schemes: requirementSchemes,
      raw: object
    });
  }
  return {
    schemes,
    requirements,
    requiresAuthentication: requirements.length > 0 && requirements.every((requirement) => requirement.schemes.length > 0),
    allowsAnonymous: requirements.length === 0 || requirements.some((requirement) => requirement.schemes.length === 0),
    issues
  };
}

export function evaluateA2AAuthPolicy(
  card: JsonObject | undefined,
  input: EvaluateA2AAuthPolicyInput = {}
): A2AAuthPolicyReport {
  const policy = normalizeA2AAuthPolicy(input.policy);
  const operation = input.operation ?? "a2a.operation";
  const profile = createA2AAgentCardAuthProfile(card);
  const credentialStatus = profile.schemes.map((scheme) => a2aAuthSchemeCredentialStatus(scheme, input.headers));
  const satisfiedSchemeIds = credentialStatus.filter((status) => status.satisfied).map((status) => status.schemeId);
  const satisfied = new Set(satisfiedSchemeIds);
  const nonAnonymousRequirements = profile.requirements.filter((requirement) => requirement.schemes.length > 0);
  const matchedRequirement = nonAnonymousRequirements.find((requirement) =>
    requirement.schemes.every((scheme) => satisfied.has(scheme.schemeId))
  );
  const requireAuthentication = input.requireAuthentication === true || policy.requireAuthentication === true;
  const required = requireAuthentication || profile.requiresAuthentication;
  const issues: A2AAuthPolicyIssue[] = profile.issues.map((issue) => ({
    code: issue.code === "security_requirement_unknown_scheme" ? "unsupported_auth_scheme" : "declared_auth_not_satisfied",
    message: issue.message,
    ...(issue.schemeId !== undefined ? { schemeId: issue.schemeId } : {})
  }));

  if (card === undefined && requireAuthentication) {
    issues.push({
      code: "agent_card_missing",
      message: `A2A ${operation} requires authentication policy enforcement, but no Agent Card is available.`
    });
  }
  if (requireAuthentication && nonAnonymousRequirements.length === 0) {
    issues.push({
      code: "authentication_required",
      message: `A2A ${operation} requires authentication, but the Agent Card declares no non-anonymous security requirement.`
    });
  }
  if (required && matchedRequirement === undefined && nonAnonymousRequirements.length > 0) {
    issues.push({
      code: "declared_auth_not_satisfied",
      message: `A2A ${operation} credentials do not satisfy any Agent Card security requirement.`
    });
  }
  for (const status of credentialStatus) {
    if (!status.satisfied && requiredSchemeIds(nonAnonymousRequirements).has(status.schemeId)) {
      const scheme = profile.schemes.find((candidate) => candidate.id === status.schemeId);
      if (scheme?.type.toLowerCase() === "apikey" && scheme.in !== undefined && scheme.in.toLowerCase() !== "header") {
        issues.push({
          code: "unsupported_auth_location",
          schemeId: status.schemeId,
          message: `A2A auth scheme ${status.schemeId} uses ${scheme.in} API key credentials; Omega client enforcement currently verifies header credentials before dispatch.`
        });
      } else if (isUnsupportedA2AAuthScheme(scheme)) {
        issues.push({
          code: "unsupported_auth_scheme",
          schemeId: status.schemeId,
          message: `A2A auth scheme ${status.schemeId} uses unsupported type ${scheme?.type ?? "unknown"}.`
        });
      }
    }
  }
  const missingSchemeIds = matchedRequirement === undefined && nonAnonymousRequirements.length > 0
    ? smallestMissingRequirement(nonAnonymousRequirements, satisfied)
    : [];
  const dedupedIssues = dedupeA2AAuthPolicyIssues(issues);
  return {
    mode: policy.mode,
    operation,
    ok: dedupedIssues.length === 0 && (!required || matchedRequirement !== undefined),
    authenticated: matchedRequirement !== undefined,
    required,
    profile,
    credentialStatus,
    satisfiedSchemeIds,
    missingSchemeIds,
    issues: dedupedIssues,
    ...(matchedRequirement !== undefined ? { matchedRequirement } : {})
  };
}

export function canonicalizeA2AAgentCardForSignature(card: JsonObject): string {
  const { signatures: _signatures, ...unsigned } = card;
  return canonicalA2AJson(unsigned as JsonValue);
}

/**
 * A2A 1.0 section 8.4.1 / specification/a2a.proto: the listed implicit (proto-presence) defaults of each message are dropped
 * when empty; REQUIRED and `optional` fields keep explicit values, and message presence and opaque Struct/map values survive.
 * Kept in step with `presence` in packages/agent-server/src/serve/mounts/a2a-card.ts, which signs with it (core cannot
 * import agent-server): each entry is [fields dropped when empty, child message type by field ("*" for every map value)].
 */
const a2aV1CardPresenceTable: Record<string, readonly [string, Record<string, string>]> = {
  card: ["securitySchemes securityRequirements", { capabilities: "capabilities", supportedInterfaces: "interface", skills: "skill", securitySchemes: "securityMap", securityRequirements: "requirement" }],
  capabilities: ["extensions", { extensions: "extension" }], interface: ["tenant", {}],
  extension: ["uri description required", {}], skill: ["examples inputModes outputModes securityRequirements", { securityRequirements: "requirement" }],
  requirement: ["schemes", { schemes: "scopeMap" }], scopeMap: ["", { "*": "stringList" }], stringList: ["list", {}],
  securityMap: ["", { "*": "security" }],
  security: ["", { apiKeySecurityScheme: "api", httpAuthSecurityScheme: "http", oauth2SecurityScheme: "oauth", openIdConnectSecurityScheme: "oidc", mtlsSecurityScheme: "mtls" }],
  api: ["description", {}], http: ["description bearerFormat", {}], oidc: ["description", {}], mtls: ["description", {}],
  oauth: ["description oauth2MetadataUrl", { flows: "flows" }],
  flows: ["", { authorizationCode: "code", clientCredentials: "token", deviceCode: "token", implicit: "implicit", password: "password" }],
  code: ["refreshUrl pkceRequired", {}], token: ["refreshUrl", {}],
  implicit: ["authorizationUrl refreshUrl scopes", {}], password: ["tokenUrl refreshUrl scopes", {}]
};
const A2A_V1_CARD_PRESENCE: ReadonlyMap<string, readonly [readonly string[], ReadonlyMap<string, string>]> = new Map(
  Object.entries(a2aV1CardPresenceTable).map(([type, [dropped, children]]) =>
    [type, [dropped === "" ? [] : dropped.split(" "), new Map(Object.entries(children))]] as const)
);

function a2aV1CardPresenceForm(value: JsonValue, type: string): JsonValue {
  if (Array.isArray(value)) return value.map((item) => a2aV1CardPresenceForm(item, type));
  const rule = A2A_V1_CARD_PRESENCE.get(type);
  const record = objectValue(value);
  if (record === undefined || rule === undefined) return value;
  const [dropped, children] = rule;
  return Object.fromEntries(Object.entries(record).flatMap(([key, item]): [string, JsonValue][] => {
    const nested = objectValue(item);
    const empty = item === "" || item === false || item === 0 || (Array.isArray(item) ? item.length === 0 : nested !== undefined && Object.keys(nested).length === 0);
    if (empty && dropped.includes(key)) return [];
    return [[key, a2aV1CardPresenceForm(item, children.get(key) ?? children.get("*") ?? "")]];
  }));
}

/** What an A2A 1.0 card's signatures sign: the card without `signatures`, in its section 8.4.1 form, as RFC 8785 JSON. */
function a2aV1AgentCardSignaturePayload(card: JsonObject): string {
  const { signatures: _signatures, ...unsigned } = card;
  return canonicalA2AJson(a2aV1CardPresenceForm(unsigned, "card"));
}

export function createA2AAgentCardJwsSigningInput(card: JsonObject, protectedHeader: JsonObject): string {
  return `${base64UrlEncode(JSON.stringify(protectedHeader))}.${base64UrlEncode(canonicalizeA2AAgentCardForSignature(card))}`;
}

/**
 * Verify a card's signatures with local keys only (`trustedKeys`, `keyStore`). A configured key that can
 * verify nothing (by its material, `kind` and `alg`) throws `A2AClientError`, as the client does.
 */
export function verifyA2AAgentCardSignatures(
  card: JsonObject | undefined,
  input: A2AAgentCardSignatureVerificationOptions | A2AAgentCardSignaturePolicyInput = {}
): A2AAgentCardSignatureVerificationReport {
  assertA2AAgentCardConfiguredKeys(input);
  return verifyA2AAgentCardSignaturesWithKeys(card, normalizeA2AAgentCardSignaturePolicy(input));
}

/**
 * The check itself, over keys already judged: your configured keys, then any a key set resolved. `payload` replaces the
 * signed payload (the A2A 1.0 client passes the card's section 8.4.1 form); by default it is the card without `signatures`.
 */
function verifyA2AAgentCardSignaturesWithKeys(
  card: JsonObject | undefined,
  policy: Required<Pick<A2AAgentCardSignaturePolicyOptions, "mode" | "requireSignature">> & A2AAgentCardSignatureVerificationOptions,
  payload?: string
): A2AAgentCardSignatureVerificationReport {
  const required = policy.requireSignature === true || policy.mode === "enforce";
  if (card === undefined) {
    return {
      mode: policy.mode,
      ok: !required,
      required,
      signatureCount: 0,
      verifiedSignatureCount: 0,
      canonicalPayload: "",
      statuses: [],
      issues: required ? [{
        code: "signature_required",
        message: "A2A Agent Card signature is required, but no Agent Card is available."
      }] : []
    };
  }
  const canonicalPayload = payload ?? canonicalizeA2AAgentCardForSignature(card);
  const rawSignatures = arrayValue(card.signatures);
  const statuses = rawSignatures.map((signature, index) =>
    verifyA2AAgentCardSignature(card, signature, index, canonicalPayload, policy)
  );
  const verified = statuses.filter((status) => status.ok);
  const issues: A2AAgentCardSignatureIssue[] = [];
  if (rawSignatures.length === 0 && required) {
    issues.push({
      code: "signature_required",
      message: "A2A Agent Card signature is required, but the card does not include signatures."
    });
  }
  issues.push(...statuses.flatMap((status) => status.issues));
  const dedupedIssues = dedupeA2AAgentCardSignatureIssues(issues);
  const accepted = rawSignatures.length === 0 ? !required : verified.length > 0;
  return {
    mode: policy.mode,
    ok: accepted,
    required,
    signatureCount: rawSignatures.length,
    verifiedSignatureCount: verified.length,
    canonicalPayload,
    statuses,
    issues: dedupedIssues,
    ...(verified[0]?.kid !== undefined ? { verifiedKid: verified[0].kid } : {}),
    ...(verified[0]?.alg !== undefined ? { verifiedAlg: verified[0].alg } : {})
  };
}

/** Verify a card's signatures with local keys and the key sets of `trustProviders` (and `jku`); refuses configured keys as `verifyA2AAgentCardSignatures` does, before any fetch. */
export async function verifyA2AAgentCardSignaturesWithTrustProviders(
  card: JsonObject | undefined,
  input: A2AAgentCardSignatureVerificationOptions | A2AAgentCardSignaturePolicyInput = {}
): Promise<A2AAgentCardSignatureVerificationReport> {
  return await a2aVerifyAgentCardSignatures(card, input);
}

/** `verifyA2AAgentCardSignaturesWithTrustProviders`, with `payload` in place of the default signed payload. */
async function a2aVerifyAgentCardSignatures(
  card: JsonObject | undefined,
  input: A2AAgentCardSignatureVerificationOptions | A2AAgentCardSignaturePolicyInput,
  payload?: string,
  cache?: A2ATrustProviderCache
): Promise<A2AAgentCardSignatureVerificationReport> {
  assertA2AAgentCardConfiguredKeys(input);
  const policy = normalizeA2AAgentCardSignaturePolicy(input);
  const now = Date.now();
  let verdictKey: string | undefined;
  const canCacheVerdict = cache !== undefined && card !== undefined
    && policy.trustProviderRotationPolicy === undefined
    && (policy.keyStore === undefined || policy.keyStore.length === 0)
    && policy.trustedKeys === undefined;
  if (canCacheVerdict) {
    const signatureRefs = a2aAgentCardSignatureHeaderRefs(card);
    const kids = uniqueStrings(signatureRefs.map((ref) => ref.kid));
    // Every policy input that can change the verdict is part of the key: whole provider entries (inline jwks,
    // headers, allowedKids, allowedAlgorithms), shared provider headers and the key cap. The key is a digest only.
    const providerKeys = (policy.trustProviders ?? []).map((p) => ({
      id: ownField(p, "id") ?? null,
      url: ownField(p, "url") ?? null,
      jwks: ownField(p, "jwks") ?? null,
      headers: ownField(p, "headers") ?? null,
      allowedKids: ownField(p, "allowedKids") ?? null,
      allowedAlgorithms: ownField(p, "allowedAlgorithms") ?? null
    }));
    verdictKey = createHash("sha256").update(canonicalJson({
      card,
      payload: payload ?? null,
      kids,
      mode: policy.mode,
      requireSignature: policy.requireSignature,
      allowedAlgorithms: policy.allowedAlgorithms ?? null,
      providers: providerKeys,
      allowSignatureJku: policy.allowSignatureJku === true,
      allowedSignatureJkuOrigins: policy.allowedSignatureJkuOrigins ?? null,
      trustProviderHeaders: policy.trustProviderHeaders ?? null,
      maxTrustProviderKeys: policy.maxTrustProviderKeys ?? null,
      now: policy.now ?? null
    })).digest("hex");
    const cachedVerdict = cache.verdicts.get(verdictKey);
    if (cachedVerdict !== undefined && now < cachedVerdict.expiresAt) {
      cache.verdicts.delete(verdictKey);
      cache.verdicts.set(verdictKey, cachedVerdict);
      return cachedVerdict.report;
    }
  }
  const trustResolution = await resolveA2AAgentCardTrustProviderKeyStore(card, policy, cache);
  const rotation = policy.trustProviderRotationPolicy !== undefined
    ? evaluateA2AAgentCardTrustProviderRotationPolicy(trustResolution.report, policy.trustProviderRotationPolicy)
    : undefined;
  // Keys you configure come first, so a key set (or a jku) cannot take over a kid you pinned yourself.
  const keyStore = [
    ...(policy.keyStore ?? []),
    ...a2aTrustedKeyRecords(policy.trustedKeys),
    ...trustResolution.keyStore
  ];
  // A key set's keys are the publisher's data: one that verifies nothing is reported per signature, never thrown.
  const report = verifyA2AAgentCardSignaturesWithKeys(card, {
    ...policy,
    ...(keyStore.length > 0 ? { keyStore } : {})
  }, payload);
  const trustReported = trustResolution.report.providerCount > 0 || trustResolution.report.issues.length > 0;
  const finalReport: A2AAgentCardSignatureVerificationReport = {
    ...report,
    ok: report.ok && (rotation?.ok ?? true),
    ...(trustReported ? { trustProvider: trustResolution.report } : {}),
    ...(rotation !== undefined ? { trustProviderRotation: rotation } : {})
  };
  if (verdictKey !== undefined && cache !== undefined && finalReport.ok) {
    const expiresAt = trustResolution.minExpiresAt ?? (Date.now() + A2A_TRUST_PROVIDER_MIN_TTL_MS);
    if (expiresAt > Date.now()) {
      cache.verdicts.delete(verdictKey);
      cache.verdicts.set(verdictKey, { report: finalReport, expiresAt });
      if (cache.verdicts.size > A2A_SIGNATURE_VERDICT_CACHE_MAX) {
        cache.verdicts.delete(cache.verdicts.keys().next().value!);
      }
    }
  }
  return finalReport;
}

export async function resolveA2AAgentCardTrustProviders(
  card: JsonObject | undefined,
  input: A2AAgentCardSignatureVerificationOptions | A2AAgentCardSignaturePolicyInput = {}
): Promise<A2AAgentCardTrustProviderResolutionReport> {
  const policy = normalizeA2AAgentCardSignaturePolicy(input);
  const resolution = await resolveA2AAgentCardTrustProviderKeyStore(card, policy);
  return resolution.report;
}

export function evaluateA2AAgentCardTrustProviderRotationPolicy(
  report: A2AAgentCardTrustProviderResolutionReport,
  policy: A2AAgentCardTrustProviderRotationPolicy = {}
): A2AAgentCardTrustProviderRotationReport {
  const normalizedPolicy = normalizeA2AAgentCardTrustProviderRotationPolicy(policy);
  const nowMs = Date.parse(normalizedPolicy.now);
  const renewalDeadlineMs = nowMs + normalizedPolicy.renewalWindowMs;
  const issues: A2AAgentCardTrustProviderRotationIssue[] = [];
  if (report.providerCount < normalizedPolicy.minProviderCount) {
    issues.push({
      code: "trust_provider_count_low",
      message: `A2A Agent Card trust provider policy requires at least ${normalizedPolicy.minProviderCount} provider(s), but ${report.providerCount} resolved.`
    });
  }
  let activeKeyCount = 0;
  let expiringKeyCount = 0;
  for (const key of report.keys) {
    const expiresAtMs = key.expiresAt !== undefined ? Date.parse(key.expiresAt) : undefined;
    const common = {
      kid: key.kid,
      ...(key.alg !== undefined ? { alg: key.alg } : {}),
      ...(key.trustProviderId !== undefined ? { trustProviderId: key.trustProviderId } : {}),
      ...(key.trustProviderUrl !== undefined ? { trustProviderUrl: key.trustProviderUrl } : {}),
      ...(key.expiresAt !== undefined ? { expiresAt: key.expiresAt } : {})
    };
    if (key.revoked === true) {
      issues.push({
        code: "key_revoked",
        ...common,
        message: `A2A Agent Card trust provider key ${key.kid} is revoked.`
      });
      continue;
    }
    if (expiresAtMs !== undefined && expiresAtMs <= nowMs) {
      issues.push({
        code: "key_expired",
        ...common,
        message: `A2A Agent Card trust provider key ${key.kid} expired at ${key.expiresAt}.`
      });
      continue;
    }
    activeKeyCount += 1;
    if (expiresAtMs !== undefined && normalizedPolicy.renewalWindowMs > 0 && expiresAtMs <= renewalDeadlineMs) {
      expiringKeyCount += 1;
      issues.push({
        code: "key_expires_soon",
        ...common,
        message: `A2A Agent Card trust provider key ${key.kid} expires at ${key.expiresAt}, inside the renewal window.`
      });
    }
    if (normalizedPolicy.requireAlgorithmPins && key.alg === undefined) {
      issues.push({
        code: "key_algorithm_unpinned",
        ...common,
        message: `A2A Agent Card trust provider key ${key.kid} is missing an algorithm pin.`
      });
    }
  }
  if (activeKeyCount < normalizedPolicy.minActiveKeys) {
    issues.push({
      code: "active_key_count_low",
      message: `A2A Agent Card trust provider policy requires at least ${normalizedPolicy.minActiveKeys} active key(s), but ${activeKeyCount} are active.`
    });
  }
  const dedupedIssues = dedupeA2AAgentCardTrustProviderRotationIssues(issues);
  return {
    ok: report.ok && dedupedIssues.length === 0,
    providerCount: report.providerCount,
    keyCount: report.resolvedKeyCount,
    activeKeyCount,
    expiringKeyCount,
    policy: normalizedPolicy,
    issues: dedupedIssues
  };
}

export function createA2AAgentCardTrustProviderRotationSnapshot(input: {
  readonly report: A2AAgentCardSignatureVerificationReport;
  readonly observedAt?: string;
  readonly peerId?: string;
  readonly cardUrl?: string;
  readonly metadata?: JsonObject;
}): A2AAgentCardTrustProviderRotationSnapshot {
  const trustProvider = input.report.trustProvider;
  const rotation = input.report.trustProviderRotation;
  const issueCodes = uniqueStrings([
    ...input.report.issues.map((issue) => issue.code),
    ...(trustProvider?.issues ?? []).map((issue) => issue.code),
    ...(rotation?.issues ?? []).map((issue) => issue.code)
  ]);
  return {
    id: createId("a2a_trust_rotation"),
    observedAt: input.observedAt ?? nowIso(),
    ok: input.report.ok,
    ...(input.peerId !== undefined ? { peerId: input.peerId } : {}),
    ...(input.cardUrl !== undefined ? { cardUrl: input.cardUrl } : {}),
    ...(input.report.verifiedKid !== undefined ? { verifiedKid: input.report.verifiedKid } : {}),
    ...(input.report.verifiedAlg !== undefined ? { verifiedAlg: input.report.verifiedAlg } : {}),
    providerCount: rotation?.providerCount ?? trustProvider?.providerCount ?? 0,
    keyCount: rotation?.keyCount ?? trustProvider?.resolvedKeyCount ?? 0,
    activeKeyCount: rotation?.activeKeyCount ?? trustProvider?.resolvedKeyCount ?? 0,
    expiringKeyCount: rotation?.expiringKeyCount ?? 0,
    issueCodes,
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
  };
}

export function createA2AAgentCardTrustProviderRotationHistory(
  snapshots: readonly A2AAgentCardTrustProviderRotationSnapshot[],
  options: A2AAgentCardTrustProviderRotationHistoryOptions = {}
): A2AAgentCardTrustProviderRotationHistory {
  const ordered = [...snapshots].sort((left, right) => Date.parse(left.observedAt) - Date.parse(right.observedAt));
  const maxSnapshots = positiveIntegerOrDefault(options.maxSnapshots, ordered.length > 0 ? ordered.length : 1);
  const retained = ordered.slice(-maxSnapshots);
  const latest = retained.at(-1);
  const previous = retained.at(-2);
  const consecutiveFailureCount = countTrailingA2ATrustRotationFailures(retained);
  const alerts = latest !== undefined
    ? createA2AAgentCardTrustProviderRotationAlerts(latest, previous, consecutiveFailureCount, options)
    : [];
  const status = latest === undefined
    ? "unknown"
    : !latest.ok
      ? "not_ready"
      : alerts.some((alert) => alert.severity === "warning" || alert.severity === "critical")
        ? "at_risk"
        : "ready";
  return {
    status,
    snapshots: retained,
    consecutiveFailureCount,
    alerts,
    ...(latest !== undefined ? { latest } : {}),
    ...(previous !== undefined ? { previous } : {})
  };
}

export function createA2AAgentCardTrustProviderRotationAlertDeliveryPlan(
  history: A2AAgentCardTrustProviderRotationHistory,
  options: A2AAgentCardTrustProviderRotationAlertDeliveryPlanOptions = {}
): A2AAgentCardTrustProviderRotationAlertDeliveryPlan {
  const generatedAt = options.generatedAt ?? nowIso();
  const cadence = options.cadence ?? "manual";
  const sinks = normalizeA2ATrustRotationAlertSinks(options);
  const deliveries: A2AAgentCardTrustProviderRotationAlertDelivery[] = [];
  const suppressions: A2AAgentCardTrustProviderRotationAlertSuppression[] = [];
  for (const alert of history.alerts) {
    for (const sink of sinks) {
      const suppressionReason = a2aTrustRotationAlertSuppressionReason(alert, sink, options);
      if (suppressionReason !== undefined) {
        suppressions.push(a2aTrustRotationAlertSuppression(alert, sink, suppressionReason, options.releaseId));
        continue;
      }
      deliveries.push(a2aTrustRotationAlertDelivery(alert, sink, cadence, generatedAt, options));
    }
  }
  const limitedDeliveries = options.maxDeliveries !== undefined && options.maxDeliveries > 0
    ? deliveries.slice(0, options.maxDeliveries)
    : deliveries;
  const historyId = a2aTrustRotationHistoryId(history);
  const summary = a2aTrustRotationAlertDeliverySummary(history, sinks, limitedDeliveries, suppressions);
  const fingerprint = a2aStableFingerprint(compactJson({
    historyId,
    historyStatus: history.status,
    releaseId: options.releaseId,
    agentId: options.agentId,
    environment: options.environment,
    cadence,
    sinks: sinks.map(a2aTrustRotationAlertSinkFingerprintShape),
    deliveries: limitedDeliveries.map((delivery) => delivery.dedupeKey),
    suppressions: suppressions.map((suppression) => `${suppression.sinkId}:${suppression.alertCode}:${suppression.reason}`),
    summary
  }));
  return {
    id: `a2a_trust_rotation_alert_plan_${fingerprint.slice(0, 16)}`,
    generatedAt,
    fingerprint,
    historyId,
    cadence,
    ...(options.releaseId !== undefined ? { releaseId: options.releaseId } : {}),
    ...(options.agentId !== undefined ? { agentId: options.agentId } : {}),
    ...(options.environment !== undefined ? { environment: options.environment } : {}),
    sinks,
    deliveries: limitedDeliveries,
    suppressions,
    summary
  };
}

export function summarizeA2AAgentCardTrustProviderRotationAlertDeliveryPlan(
  plan: A2AAgentCardTrustProviderRotationAlertDeliveryPlan
): JsonObject {
  return compactJson({
    id: plan.id,
    generatedAt: plan.generatedAt,
    fingerprint: plan.fingerprint,
    historyId: plan.historyId,
    cadence: plan.cadence,
    releaseId: plan.releaseId,
    agentId: plan.agentId,
    environment: plan.environment,
    sinks: plan.sinks.length,
    deliveries: plan.deliveries.length,
    suppressions: plan.suppressions.length,
    summary: plan.summary,
    topDeliveries: plan.deliveries.slice(0, 10).map((delivery) => compactJson({
      id: delivery.id,
      sinkId: delivery.sinkId,
      sinkKind: delivery.sinkKind,
      severity: delivery.severity,
      alertCode: delivery.alertCode,
      peerId: delivery.peerId,
      releaseId: delivery.releaseId,
      title: delivery.title
    }))
  });
}

export function formatA2AAgentCardTrustProviderRotationAlertDeliveryPlan(
  plan: A2AAgentCardTrustProviderRotationAlertDeliveryPlan
): string {
  return [
    `A2A trust rotation alert delivery plan: ${plan.deliveries.length} deliveries, ${plan.suppressions.length} suppressed`,
    `History: ${plan.historyId}`,
    `Cadence: ${plan.cadence}`,
    plan.releaseId !== undefined ? `Release: ${plan.releaseId}` : undefined,
    `Sinks: ${plan.sinks.map((sink) => `${sink.id}:${sink.kind}`).join(", ") || "none"}`,
    ...plan.deliveries.slice(0, 12).map((delivery) =>
      `- ${delivery.severity.toUpperCase()} ${delivery.sinkKind} ${delivery.peerId ?? "unknown-peer"}: ${delivery.title}`
    )
  ].filter((line): line is string => line !== undefined).join("\n");
}

export function verifyA2APushNotification(
  input: A2APushNotificationVerificationInput
): A2APushNotificationVerificationReport {
  const parsed = parseA2APushNotificationPayload(input.payload);
  const issues: A2APushNotificationVerificationIssue[] = [...parsed.issues];
  const taskId = parsed.taskId;
  const contextId = parsed.contextId;
  const matchedConfig = taskId !== undefined ? matchA2APushReceiverConfig(taskId, contextId, input.configs) : undefined;
  const expectedTaskIds = new Set(input.expectedTaskIds ?? input.configs?.map((config) => config.taskId) ?? []);
  if (taskId !== undefined && expectedTaskIds.size > 0 && !expectedTaskIds.has(taskId)) {
    issues.push({
      code: "unexpected_task_id",
      taskId,
      message: `A2A push notification task ${taskId} was not expected by this receiver.`
    });
  }
  if (taskId !== undefined && input.configs !== undefined && input.configs.length > 0 && matchedConfig === undefined) {
    issues.push({
      code: "unexpected_task_id",
      taskId,
      message: `A2A push notification task ${taskId} did not match any registered push receiver config.`
    });
  }
  const authentication = verifyA2APushAuthentication(input.headers, matchedConfig, input.requireAuthentication !== false);
  issues.push(...authentication.issues);
  const deliveryId = a2aPushDeliveryId(input.payload, input.headers);
  const duplicate = deliveryId !== undefined && hasSeenDeliveryId(input.seenDeliveryIds, deliveryId);
  if (duplicate) {
    issues.push({
      code: "duplicate_delivery",
      ...(taskId !== undefined ? { taskId } : {}),
      ...(matchedConfig?.id !== undefined ? { configId: matchedConfig.id } : {}),
      message: `A2A push notification delivery ${deliveryId} was already processed.`
    });
  }
  const blockingIssues = issues.filter((issue) => issue.code !== "duplicate_delivery");
  const ok = blockingIssues.length === 0 && !duplicate;
  const task = parsed.task;
  const interactionTrace = task !== undefined && blockingIssues.length === 0
    ? createInteractionTraceFromA2aTask(task, {
      local: input.local ?? defaultLocalEndpoint(),
      remote: input.remote ?? createAgentEndpoint({
        id: "a2a:push-sender",
        kind: "remote_agent",
        agentId: "a2a-push-sender",
        name: "A2A Push Sender",
        transports: ["a2a"]
      }),
      ...(input.endpoint !== undefined ? { endpoint: input.endpoint } : {}),
      ...(input.traceId !== undefined ? { traceId: input.traceId } : {}),
      metadata: compactJson({
        protocol: "a2a",
        pushNotification: true,
        ...(deliveryId !== undefined ? { deliveryId } : {}),
        ...(matchedConfig?.id !== undefined ? { pushConfigId: matchedConfig.id } : {}),
        ...(input.metadata ?? {})
      })
    })
    : undefined;
  return {
    ok,
    acknowledged: blockingIssues.length === 0,
    authenticated: authentication.authenticated,
    recommendedStatus: blockingIssues.length === 0 ? 202 : 401,
    ...(parsed.payloadKind !== undefined ? { payloadKind: parsed.payloadKind } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
    ...(contextId !== undefined ? { contextId } : {}),
    ...(matchedConfig?.id !== undefined ? { matchedConfigId: matchedConfig.id } : {}),
    ...(deliveryId !== undefined ? { deliveryId } : {}),
    duplicate,
    issues: dedupeA2APushVerificationIssues(issues),
    ...(task !== undefined ? { task } : {}),
    ...(interactionTrace !== undefined ? { interactionTrace } : {})
  };
}

/** Verify and atomically claim a valid push before any caller acts on it. */
export async function verifyA2APushNotificationWithLedger(
  input: A2APushNotificationVerificationWithLedgerInput
): Promise<A2APushNotificationVerificationReport> {
  const report = verifyA2APushNotification(input);
  if (!report.ok || report.taskId === undefined || report.deliveryId === undefined) return report;
  if (await input.deliveryLedger.claim(report.taskId, report.deliveryId)) return report;
  const duplicateIssue: A2APushNotificationVerificationIssue = {
    code: "duplicate_delivery",
    taskId: report.taskId,
    ...(report.matchedConfigId !== undefined ? { configId: report.matchedConfigId } : {}),
    message: `A2A push notification delivery ${report.deliveryId} was already processed.`
  };
  return {
    ...report,
    ok: false,
    duplicate: true,
    issues: dedupeA2APushVerificationIssues([...report.issues, duplicateIssue])
  };
}

export async function recordInteractionTraceToTraceSink(
  trace: InteractionTrace,
  sink: TraceSink | undefined,
  options: RecordInteractionTraceOptions = {}
): Promise<TraceEvent[]> {
  const traceId = options.traceId ?? trace.id;
  const runId = options.runId ?? trace.taskId ?? trace.id;
  const events = trace.events.map((event) => interactionEventToTraceEvent(event, traceId, runId));
  if (sink !== undefined) {
    for (const event of events) {
      await sink.record(event);
    }
  }
  return events;
}

export function createInteractionTraceFromA2aExchange(input: {
  readonly request: A2AJsonRpcRequest;
  readonly responses: readonly A2AJsonRpcResponse[];
  readonly local: AgentReference | AgentEndpoint;
  readonly remote: AgentReference | AgentEndpoint;
  readonly endpoint?: AgentEndpoint;
  readonly requestMessage?: JsonObject;
  readonly traceId?: string;
  readonly metadata?: JsonObject;
}): InteractionTrace {
  const local = agentReference(input.local);
  const remote = agentReference(input.remote);
  const mask = createA2aFailureMask();
  const responseResults = input.responses.map((response) => maskA2aFailureResponse(response, mask).result)
    .filter((value): value is JsonValue => value !== undefined);
  const task = latestA2aTask(responseResults) ?? syntheticA2aTaskFromExchange(input.request, responseResults, input.requestMessage);
  if (task !== undefined) {
    return createInteractionTraceFromA2aTask(task, {
      local,
      remote,
      ...(input.endpoint !== undefined ? { endpoint: input.endpoint } : {}),
      ...(input.traceId !== undefined ? { traceId: input.traceId } : {}),
      metadata: compactJson({
        rpcMethod: input.request.method,
        rpcId: String(input.request.id),
        ...(input.metadata ?? {})
      })
    });
  }

  const startedAt = nowIso();
  const taskRecord = createAgentTask({
    id: optionalString(input.requestMessage?.taskId) ?? createId("task_a2a"),
    from: local,
    to: remote,
    objective: summarizeA2aClientMessage(input.requestMessage) ?? `Execute remote A2A ${input.request.method}.`,
    status: "succeeded",
    expectedEvidence: ["a2a.message"],
    createdAt: startedAt,
    updatedAt: startedAt,
    metadata: compactJson({
      protocol: "a2a",
      rpcMethod: input.request.method,
      rpcId: String(input.request.id),
      ...(input.metadata ?? {})
    })
  });
  const events: AgentInteractionEvent[] = [
    createAgentInteractionEvent("agent.task.delegated", {
      task: taskRecord,
      metadata: { protocol: "a2a" }
    })
  ];
  if (input.requestMessage !== undefined) {
    events.push(createAgentInteractionEvent("agent.message.sent", {
      message: createAgentMessageFromA2aMessage(input.requestMessage, {
        local,
        remote,
        taskId: taskRecord.id,
        intent: "delegation",
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
      }),
      metadata: { protocol: "a2a" }
    }));
  }
  for (const message of responseResults.map(objectValue).filter((value): value is JsonObject => value !== undefined && isA2aMessage(value))) {
    events.push(createAgentInteractionEvent("agent.message.sent", {
      message: createAgentMessageFromA2aMessage(message, {
        local,
        remote,
        taskId: taskRecord.id,
        intent: "response",
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
      }),
      metadata: { protocol: "a2a" }
    }));
  }
  events.push(createAgentInteractionEvent("agent.task.completed", {
    task: taskRecord,
    metadata: { protocol: "a2a" }
  }));
  return {
    id: input.traceId ?? createId("interaction_trace_a2a"),
    ...(optionalString(input.requestMessage?.contextId) !== undefined ? { conversationId: optionalString(input.requestMessage?.contextId)! } : {}),
    taskId: taskRecord.id,
    endpoints: [input.endpoint, referenceEndpoint(local), referenceEndpoint(remote)].filter((value): value is AgentEndpoint => value !== undefined),
    events,
    startedAt,
    endedAt: nowIso(),
    metadata: compactJson({
      protocol: "a2a",
      rpcMethod: input.request.method,
      rpcId: String(input.request.id),
      responseCount: input.responses.length,
      ...(input.metadata ?? {})
    })
  };
}

export async function parseA2ASseResponses(response: Response): Promise<A2AJsonRpcResponse[]> {
  const items: A2AJsonRpcResponse[] = [];
  for await (const item of streamA2ASseResponses(response)) {
    items.push(item);
  }
  return items;
}

export async function* streamA2ASseResponses(response: Response, maxBytes = A2A_DEFAULT_MAX_RESPONSE_BYTES): AsyncIterable<A2AJsonRpcResponse> {
  yield* streamA2ASseResponsesWithMask(response, maxBytes, createA2aFailureMask());
}

async function* streamA2ASseResponsesWithMask(response: Response, maxBytes: number, mask: A2AFailureMask, onData?: (data: string) => void, signal?: AbortSignal): AsyncIterable<A2AJsonRpcResponse> {
  if (response.body === null) {
    throw new A2AClientError("A2A SSE response did not include a readable body.", { status: response.status });
  }
  const reader = response.body.getReader();
  const cancel = (): void => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  let buffer = "";
  let streamed = 0;
  try {
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) {
        break;
      }
      streamed += value.byteLength;
      if (streamed > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new A2AClientError(`A2A SSE stream is larger than ${maxBytes} bytes.`, { status: response.status });
      }
      buffer += decoder.decode(value, { stream: true });
      const events = splitSseEvents(buffer);
      buffer = events.remainder;
      for (const block of events.blocks) {
        signal?.throwIfAborted();
        const parsed = parseSseBlock(block, mask, onData);
        if (parsed !== undefined) {
          yield parsed;
        }
      }
    }
    buffer += decoder.decode();
    const finalEvents = splitSseEvents(`${buffer}\n\n`);
    for (const block of finalEvents.blocks) {
      signal?.throwIfAborted();
      const parsed = parseSseBlock(block, mask, onData);
      if (parsed !== undefined) {
        yield parsed;
      }
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    if (signal !== undefined) cancel();
    reader.releaseLock();
  }
}

function interactionEventToTraceEvent(event: AgentInteractionEvent, traceId: string, runId: string): TraceEvent {
  return {
    id: event.id,
    traceId,
    runId,
    kind: event.kind,
    timestamp: event.timestamp,
    data: agentInteractionEventTraceData(event)
  };
}

function agentInteractionEventTraceData(event: AgentInteractionEvent): JsonObject {
  const data = agentInteractionEventToJson(event);
  return compactJson({
    ...data,
    ...(event.message !== undefined ? { message: agentMessageToJson(event.message) } : {}),
    ...(event.task !== undefined ? { task: agentTaskToJson(event.task) } : {})
  });
}

function latestA2aTask(values: readonly JsonValue[]): JsonObject | undefined {
  const tasks = values.map(objectValue).filter((value): value is JsonObject => value !== undefined && isA2aTask(value));
  return tasks.at(-1);
}

function syntheticA2aTaskFromExchange(
  request: A2AJsonRpcRequest,
  results: readonly JsonValue[],
  requestMessage: JsonObject | undefined
): JsonObject | undefined {
  const updates = results.map(objectValue).filter((value): value is JsonObject => value !== undefined);
  const params = objectValue(request.params);
  const requestTaskId = firstString([
    optionalString(params?.id),
    optionalString(params?.taskId)
  ]);
  if (updates.length === 0 && requestMessage === undefined && requestTaskId === undefined) {
    return undefined;
  }
  const taskId = firstString([
    optionalString(requestMessage?.taskId),
    requestTaskId,
    ...updates.flatMap((update) => [
      optionalString(update.taskId),
      optionalString(update.id)
    ])
  ]) ?? createId("task_a2a");
  const contextId = firstString([
    optionalString(requestMessage?.contextId),
    ...updates.map((update) => optionalString(update.contextId))
  ]);
  const status = syntheticA2aStatus(updates);
  const history = [
    requestMessage,
    ...updates.flatMap((update) => {
      const status = objectValue(update.status);
      const statusMessage = objectValue(status?.message);
      const message = objectValue(update.message);
      return [statusMessage, message];
    })
  ].filter((value): value is JsonObject => value !== undefined);
  const artifacts = updates.flatMap((update) => [
    ...arrayValue(update.artifacts).map(objectValue).filter((item): item is JsonObject => item !== undefined),
    objectValue(update.artifact)
  ]).filter((value): value is JsonObject => value !== undefined);

  return compactJson({
    id: taskId,
    contextId,
    status,
    history,
    artifacts,
    metadata: {
      protocol: "a2a",
      rpcMethod: request.method,
      rpcId: String(request.id)
    }
  });
}

function syntheticA2aStatus(updates: readonly JsonObject[]): JsonObject {
  const state = firstString(updates.flatMap((update) => [
    optionalString(objectValue(update.status)?.state),
    optionalString(update.state)
  ]));
  return {
    state: state ?? (updates.some((update) => optionalString(update.kind)?.includes("status")) ? "working" : "completed"),
    timestamp: nowIso()
  };
}

function isA2aTask(value: JsonObject): boolean {
  return (
    (optionalString(value.id) !== undefined || optionalString(value.taskId) !== undefined) &&
    (objectValue(value.status) !== undefined ||
      optionalString(value.state) !== undefined ||
      Array.isArray(value.history) ||
      Array.isArray(value.artifacts))
  );
}

function isA2aMessage(value: JsonObject): boolean {
  return Array.isArray(value.parts) && optionalString(value.role) !== undefined;
}

function taskIdParams(input: { readonly taskId: string; readonly metadata?: JsonObject }): JsonObject {
  return compactJson({
    id: input.taskId,
    metadata: input.metadata
  });
}

function pushNotificationConfigQueryParams(input: A2APushNotificationConfigQueryInput): JsonObject {
  return compactJson({
    ...taskIdParams(input),
    pushNotificationConfigId: input.pushNotificationConfigId
  });
}

function parseA2APushNotificationPayload(payload: JsonObject): {
  readonly payloadKind?: "task" | "message" | "statusUpdate" | "artifactUpdate";
  readonly taskId?: string;
  readonly contextId?: string;
  readonly task?: JsonObject;
  readonly issues: readonly A2APushNotificationVerificationIssue[];
} {
  const entries = (["task", "message", "statusUpdate", "artifactUpdate"] as const)
    .map((key) => ({ key, value: objectValue(payload[key]) }))
    .filter((entry): entry is { key: "task" | "message" | "statusUpdate" | "artifactUpdate"; value: JsonObject } => entry.value !== undefined);
  if (entries.length !== 1) {
    return {
      issues: [{
        code: "payload_invalid",
        message: `A2A push notification payload must contain exactly one of task, message, statusUpdate, or artifactUpdate; found ${entries.length}.`
      }]
    };
  }
  const entry = entries[0]!;
  const task = a2aPushPayloadTask(entry.key, entry.value);
  const taskId = optionalString(task?.id) ?? optionalString(task?.taskId);
  const contextId = optionalString(task?.contextId);
  const issues: A2APushNotificationVerificationIssue[] = [];
  if (taskId === undefined) {
    issues.push({
      code: "task_id_missing",
      message: "A2A push notification payload must include a task id."
    });
  }
  return {
    payloadKind: entry.key,
    ...(taskId !== undefined ? { taskId } : {}),
    ...(contextId !== undefined ? { contextId } : {}),
    ...(task !== undefined ? { task } : {}),
    issues
  };
}

function a2aPushPayloadTask(kind: "task" | "message" | "statusUpdate" | "artifactUpdate", value: JsonObject): JsonObject | undefined {
  if (kind === "task") {
    return value;
  }
  const taskId = firstString([
    optionalString(value.taskId),
    optionalString(value.id)
  ]);
  const contextId = optionalString(value.contextId);
  if (kind === "message") {
    return compactJson({
      id: taskId,
      contextId,
      status: { state: "working", timestamp: nowIso() },
      history: [value],
      metadata: { protocol: "a2a", pushPayloadKind: kind }
    });
  }
  if (kind === "statusUpdate") {
    const status = objectValue(value.status) ?? compactJson({
      state: optionalString(value.state) ?? "working",
      timestamp: optionalString(value.timestamp) ?? nowIso()
    });
    const statusMessage = objectValue(status.message);
    return compactJson({
      id: taskId,
      contextId,
      status,
      history: statusMessage !== undefined ? [statusMessage] : [],
      metadata: compactJson({
        protocol: "a2a",
        pushPayloadKind: kind,
        final: value.final === true
      })
    });
  }
  const artifact = objectValue(value.artifact);
  return compactJson({
    id: taskId,
    contextId,
    status: {
      state: value.lastChunk === true ? "completed" : "working",
      timestamp: optionalString(value.timestamp) ?? nowIso()
    },
    artifacts: artifact !== undefined ? [artifact] : [],
    metadata: compactJson({
      protocol: "a2a",
      pushPayloadKind: kind,
      append: value.append === true,
      lastChunk: value.lastChunk === true
    })
  });
}

function matchA2APushReceiverConfig(
  taskId: string,
  contextId: string | undefined,
  configs: readonly A2APushNotificationReceiverConfig[] | undefined
): A2APushNotificationReceiverConfig | undefined {
  return configs?.find((config) => config.taskId === taskId && (config.contextId === undefined || contextId === undefined || config.contextId === contextId));
}

/**
 * Check a push delivery's credentials against the matched receiver config. A config whose
 * `authentication` names only a scheme carries nothing to compare with, so it authenticates nothing:
 * its `token`, when it has one, is checked instead, and `requireAuthentication` refuses it otherwise.
 * Every secret comparison is constant-time.
 */
function verifyA2APushAuthentication(
  headers: Record<string, string> | undefined,
  config: A2APushNotificationReceiverConfig | undefined,
  requireAuthentication: boolean
): { readonly issues: A2APushNotificationVerificationIssue[]; readonly authenticated: boolean } {
  const issues: A2APushNotificationVerificationIssue[] = [];
  const auth = config?.authentication;
  const token = config?.token;
  const where = {
    ...(config?.taskId !== undefined ? { taskId: config.taskId } : {}),
    ...(config?.id !== undefined ? { configId: config.id } : {})
  };
  if (auth !== undefined) {
    const authorization = normalizedHeaders(headers).get("authorization");
    if (authorization === undefined) {
      issues.push({ code: "authentication_missing", ...where, message: "A2A push notification is missing Authorization credentials." });
      return { issues, authenticated: false };
    }
    const parsed = parseAuthorizationHeader(authorization);
    if (parsed?.scheme.toLowerCase() !== auth.scheme.toLowerCase()) {
      issues.push({
        code: "authentication_scheme_mismatch",
        ...where,
        message: `A2A push notification used auth scheme ${parsed?.scheme ?? "<missing>"}, expected ${auth.scheme}.`
      });
    }
    if (auth.credentials !== undefined) {
      if (parsed === undefined || !a2aSecretEquals(parsed.credentials, auth.credentials)) {
        issues.push({
          code: "authentication_credentials_mismatch",
          ...where,
          message: "A2A push notification Authorization credentials did not match the receiver config."
        });
      }
      return { issues, authenticated: issues.length === 0 };
    }
    if (token === undefined) {
      if (requireAuthentication) {
        issues.push({
          code: "authentication_unconfigured",
          ...where,
          message: `A2A push receiver config names the ${auth.scheme} scheme but holds no credentials or token to check the delivery against, so it cannot authenticate it.`
        });
      }
      return { issues, authenticated: false };
    }
  }
  if (token !== undefined) {
    const received = a2aPushToken(headers);
    if (received === undefined) {
      issues.push({ code: "token_missing", ...where, message: "A2A push notification is missing the expected receiver token." });
    } else if (!a2aSecretEquals(received, token)) {
      issues.push({ code: "token_mismatch", ...where, message: "A2A push notification receiver token did not match the registered config." });
    }
    return { issues, authenticated: issues.length === 0 };
  }
  if (requireAuthentication) {
    issues.push({
      code: "authentication_required",
      message: "A2A push notification receiver requires authentication, but no receiver config credentials were available."
    });
  }
  return { issues, authenticated: false };
}

/** Constant-time equality for a received secret: both sides are hashed first, so length leaks nothing. */
function a2aSecretEquals(received: string, expected: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();
  return timingSafeBufferEqual(digest(received), digest(expected));
}

function parseAuthorizationHeader(value: string): { readonly scheme: string; readonly credentials: string } | undefined {
  const separator = value.indexOf(" ");
  if (separator <= 0) {
    return undefined;
  }
  return {
    scheme: value.slice(0, separator),
    credentials: value.slice(separator + 1)
  };
}

function a2aPushToken(headers: Record<string, string> | undefined): string | undefined {
  const normalized = normalizedHeaders(headers);
  const explicit = normalized.get("x-a2a-push-token") ?? normalized.get("x-omega-a2a-push-token");
  if (explicit !== undefined) {
    return explicit;
  }
  const authorization = normalized.get("authorization");
  const parsed = authorization !== undefined ? parseAuthorizationHeader(authorization) : undefined;
  return parsed?.scheme.toLowerCase() === "bearer" ? parsed.credentials : undefined;
}

function a2aPushDeliveryId(payload: JsonObject, headers: Record<string, string> | undefined): string | undefined {
  const normalized = normalizedHeaders(headers);
  return firstString([
    normalized.get("x-a2a-delivery-id"),
    normalized.get("x-a2a-event-id"),
    normalized.get("x-request-id"),
    optionalString(payload.deliveryId),
    optionalString(payload.eventId),
    optionalString(objectValue(payload.metadata)?.deliveryId),
    optionalString(objectValue(payload.metadata)?.eventId)
  ]);
}

function hasSeenDeliveryId(seen: ReadonlySet<string> | readonly string[] | undefined, deliveryId: string): boolean {
  if (seen === undefined) {
    return false;
  }
  return "has" in seen ? seen.has(deliveryId) : seen.includes(deliveryId);
}

function dedupeA2APushVerificationIssues(
  issues: readonly A2APushNotificationVerificationIssue[]
): A2APushNotificationVerificationIssue[] {
  const seen = new Set<string>();
  const result: A2APushNotificationVerificationIssue[] = [];
  for (const issue of issues) {
    const key = `${issue.code}:${issue.taskId ?? ""}:${issue.configId ?? ""}:${issue.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(issue);
    }
  }
  return result;
}

function agentCardPayload(value: JsonValue | undefined, label: string): JsonObject {
  const object = objectValue(value);
  if (object === undefined) {
    throw new A2AClientError(`${label} must contain an Agent Card object.`);
  }
  const result = objectValue(object.result);
  if (result !== undefined) {
    return result;
  }
  const card = objectValue(object.card) ?? objectValue(object.agentCard);
  if (card !== undefined) {
    return card;
  }
  return object;
}

function extendedAgentCardHttpUrl(serviceUrl: string, input: A2AExtendedAgentCardInput): string {
  const path = input.path ?? (input.mode === "legacy-http" ? "agent/authenticatedExtendedCard" : "extendedAgentCard");
  const url = new URL(serviceUrl);
  const basePath = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
  url.pathname = normalizeUrlPath(`${basePath}${path.replace(/^\/+/, "")}`);
  url.search = "";
  url.hash = "";
  if (input.tenant !== undefined) {
    url.searchParams.set("tenant", input.tenant);
  }
  return url.toString();
}

function normalizeUrlPath(value: string): string {
  return value.replace(/\/+/g, "/");
}

function contentToA2aParts(content: string | readonly ContentPart[]): JsonObject[] {
  if (typeof content === "string") {
    return [{ kind: "text", text: content }];
  }
  return content.map((part) => {
    if (part.type === "text") {
      return compactJson({
        kind: "text",
        text: part.text,
        mediaType: part.mimeType,
        metadata: part.metadata
      });
    }
    if (part.type === "search_result") {
      return compactJson({
        kind: "text",
        text: part.content.map((block) => block.text).join("\n"),
        metadata: part.metadata
      });
    }
    if (part.type === "event") {
      return compactJson({
        kind: "data",
        data: { name: part.name, payload: part.payload },
        mediaType: part.mimeType,
        metadata: part.metadata
      });
    }
    const filename = optionalString(part.metadata?.filename) ?? optionalString(part.metadata?.name);
    return compactJson({
      kind: "file",
      mediaType: part.mimeType,
      filename,
      uri: part.url,
      url: part.url,
      raw: part.data,
      file: compactJson({
        mimeType: part.mimeType,
        mediaType: part.mimeType,
        filename,
        uri: part.url,
        url: part.url,
        bytes: part.data,
        raw: part.data
      }),
      metadata: part.metadata
    });
  });
}

function splitSseEvents(buffer: string): { blocks: string[]; remainder: string } {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const parts = normalized.split("\n\n");
  const remainder = parts.pop() ?? "";
  return {
    blocks: parts.filter((part) => part.trim() !== ""),
    remainder
  };
}

function parseSseBlock(block: string, mask: A2AFailureMask, onData?: (data: string) => void): A2AJsonRpcResponse | undefined {
  const data = block
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trimStart())
    .join("\n")
    .trim();
  if (!data || data === "[DONE]") {
    return undefined;
  }
  onData?.(data);
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new A2AClientError("A2A SSE event data is not valid JSON.", { body: mask.text(data).slice(0, 500) });
  }
  return maskA2aFailureResponse(jsonRpcResponse(parsed), mask);
}

function jsonRpcResponse(value: unknown): A2AJsonRpcResponse {
  if (!isObject(value)) {
    throw new A2AClientError("A2A response must be a JSON-RPC object.");
  }
  const error = objectValue(value.error);
  return {
    ...(value.jsonrpc === "2.0" ? { jsonrpc: "2.0" as const } : {}),
    ...(typeof value.id === "string" || typeof value.id === "number" || value.id === null ? { id: value.id } : {}),
    ...(value.result !== undefined ? { result: value.result } : {}),
    ...(error !== undefined ? { error: jsonRpcError(error) } : {})
  };
}

function jsonRpcError(value: JsonObject): A2AJsonRpcError {
  return {
    code: typeof value.code === "number" ? value.code : -32000,
    message: optionalString(value.message) ?? "A2A JSON-RPC error.",
    ...(value.data !== undefined ? { data: value.data } : {})
  };
}

/**
 * A reply must answer THIS request: it carries a result or an error, and its id is the request's id
 * (JSON-RPC 2.0; an error reply to an unreadable request may carry a null or absent id).
 */
function assertJsonRpcResponseMatches(response: A2AJsonRpcResponse, request: A2AJsonRpcRequest, mask: A2AFailureMask): void {
  const failure = (message: string): A2AClientError => new A2AClientError(mask.text(message), {
    response: mask.json(response as unknown as JsonValue) as unknown as A2AJsonRpcResponse
  });
  if (response.result === undefined && response.error === undefined) {
    throw failure(`A2A ${request.method} response carries neither a result nor an error.`);
  }
  const anonymousError = response.error !== undefined && (response.id === undefined || response.id === null);
  if (!anonymousError && response.id !== request.id) {
    throw failure(`A2A ${request.method} response id ${JSON.stringify(response.id)} does not match the request id ${JSON.stringify(request.id)}.`);
  }
}

function assertJsonRpcResponseOk(response: A2AJsonRpcResponse): void {
  if (response.error !== undefined) {
    throw new A2AClientError(`A2A JSON-RPC error ${response.error.code}: ${response.error.message}`, { response });
  }
}

async function readJsonObject(response: Response, label: string, maxBytes: number, maskDiagnostic?: (text: string) => string, onText?: (text: string) => void): Promise<JsonObject> {
  const text = await readBoundedA2aText(response, maxBytes, label);
  onText?.(text);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new A2AClientError(`${label} is not valid JSON.`, { status: response.status, body: (maskDiagnostic?.(text) ?? text).slice(0, 500) });
  }
  if (!isObject(value)) {
    throw new A2AClientError(`${label} must be a JSON object.`, { status: response.status });
  }
  return value;
}

function defaultLocalEndpoint(): AgentEndpoint {
  return createAgentEndpoint({
    id: "omega:a2a-client",
    kind: "agent",
    agentId: "omega-a2a-client",
    name: "Omega A2A Client",
    transports: ["a2a"]
  });
}

function referenceEndpoint(ref: AgentReference | AgentEndpoint | undefined): AgentEndpoint | undefined {
  if (ref === undefined) {
    return undefined;
  }
  const normalized = agentReference(ref);
  return createAgentEndpoint({
    id: normalized.id,
    kind: normalized.kind ?? "remote_agent",
    ...(normalized.agentId !== undefined ? { agentId: normalized.agentId } : {}),
    ...(normalized.name !== undefined ? { name: normalized.name } : {})
  });
}

function a2aServiceUrl(card: JsonObject | undefined): string | undefined {
  if (card === undefined) {
    return undefined;
  }
  return optionalString(card.url) ?? optionalString(card.endpoint) ?? optionalString(card.serviceEndpoint) ?? a2aLegacyInterfaceUrl(card);
}

function a2aServiceUrlFromEndpoint(endpoint: AgentEndpoint): string | undefined {
  return optionalString(endpoint.metadata?.serviceUrl) ?? optionalString(endpoint.metadata?.url);
}

function summarizeA2aClientMessage(message: JsonObject | undefined): string | undefined {
  if (message === undefined) {
    return undefined;
  }
  for (const part of arrayValue(message.parts).map(objectValue).filter((value): value is JsonObject => value !== undefined)) {
    const text = optionalString(part.text);
    if (text !== undefined) {
      return text.slice(0, 240);
    }
  }
  return optionalString(message.content)?.slice(0, 240);
}

function normalizeA2AAuthPolicy(policy: A2AAuthPolicyInput | undefined): Required<A2AAuthPolicyOptions> {
  if (policy === undefined) {
    return { mode: "off", requireAuthentication: false };
  }
  if (typeof policy === "string") {
    return { mode: policy, requireAuthentication: false };
  }
  return {
    mode: policy.mode ?? "inspect",
    requireAuthentication: policy.requireAuthentication === true
  };
}

function normalizeA2AAgentCardSignaturePolicy(
  policy: A2AAgentCardSignatureVerificationOptions | A2AAgentCardSignaturePolicyInput | undefined
): Required<Pick<A2AAgentCardSignaturePolicyOptions, "mode" | "requireSignature">> & A2AAgentCardSignatureVerificationOptions {
  if (policy === undefined) {
    return { mode: "off", requireSignature: false };
  }
  if (typeof policy === "string") {
    return { mode: policy, requireSignature: policy === "enforce" };
  }
  const options = policy as A2AAgentCardSignaturePolicyOptions;
  return {
    ...policy,
    // A key or key set says the card must verify, so without `mode` it enforces; without one, inspect.
    mode: options.mode ?? (a2aAgentCardSignatureKeysGiven(policy) ? "enforce" : "inspect"),
    requireSignature: policy.requireSignature === true
  };
}

/**
 * Whether signature options give a key or key set: a `trustedKeys` entry or `keyStore` key, a `trustProviders` entry, or
 * `allowSignatureJku` with an `allowedSignatureJkuOrigins` entry (a jku it may fetch). An empty map or list gives none.
 */
function a2aAgentCardSignatureKeysGiven(policy: A2AAgentCardSignatureVerificationOptions): boolean {
  const trustedKeys = a2aTrustedKeyMap(policy.trustedKeys);
  return (trustedKeys !== undefined && Object.getOwnPropertyNames(trustedKeys).length > 0) ||
    (Array.isArray(policy.keyStore) && policy.keyStore.length > 0) ||
    (Array.isArray(policy.trustProviders) && policy.trustProviders.length > 0) ||
    (policy.allowSignatureJku === true && Array.isArray(policy.allowedSignatureJkuOrigins) && policy.allowedSignatureJkuOrigins.length > 0);
}

/** The process warning a call emits when it sends after a failed card check under mode "inspect" with a key or key set. */
const A2A_SIGNATURE_INSPECT_WARNING_CODE = "OMEGA_A2A_SIGNATURE_INSPECT_SENT";

/**
 * A failed fetch of the card a key or key set must check, when it came from endpointUrl's well-known URL: the refusal names
 * that URL (origin and path only, never userinfo or a query) and the fetch's own reason, with the userinfo and the query of
 * each URL written with exactly two slashes (`scheme://user@host`, `//user@host`) in that reason redacted (Node's fetch quotes a URL that has userinfo), and keeps its status and body.
 */
function a2aEndpointCardFetchError(cardUrl: string, error: unknown): A2AClientError {
  const url = new URL(cardUrl);
  const reason = a2aRedactUrlCredentials(error instanceof Error ? error.message : String(error));
  const details = error instanceof A2AClientError ? error.details : {};
  return new A2AClientError(
    `A2A signaturePolicy gives a key or key set, so the Agent Card is checked before anything is sent; with no agentCardUrl or agentCard, ` +
      `it was fetched from endpointUrl's well-known card URL, ${url.origin}${url.pathname} (and ${url.origin}${A2A_LEGACY_AGENT_CARD_PATH} ` +
      `after a 404), and the fetch failed: ${reason}`,
    details
  );
}

/** `text` with the userinfo (to the last `@` before the first `/`, `?`, `#` or space), query and fragment of each URL written with exactly two slashes (`scheme://` or `//`, then the userinfo or host) redacted; `http:u:pw@host`, `http:///u:pw@host` and `http:\\u:pw@host` keep their userinfo. */
function a2aRedactUrlCredentials(text: string): string {
  return regExpReplace( // the method captured at load (P-POLL B2.5, R57-1): a replaced RegExp.prototype method never skips the redaction
    text,
    /(?:\b([a-z][a-z0-9+.-]*:)|(?<![\w:/]))\/\/([^\s/?#]*@)?([^\s?#]*)(\?[^\s#]*)?(#\S*)?/gi,
    (_match, scheme: string | undefined, userinfo: string | undefined, rest: string, query: string | undefined, fragment: string | undefined) =>
      `${scheme ?? ""}//${userinfo !== undefined ? "<redacted>@" : ""}${rest}` +
      `${query !== undefined ? "?<redacted>" : ""}${fragment !== undefined ? "#<redacted>" : ""}`
  );
}

function normalizeA2AAgentCardTrustProviderRotationPolicy(
  policy: A2AAgentCardTrustProviderRotationPolicy
): Required<Pick<A2AAgentCardTrustProviderRotationPolicy, "minActiveKeys" | "minProviderCount" | "requireAlgorithmPins" | "renewalWindowMs">> & { readonly now: string } {
  return {
    minActiveKeys: positiveIntegerOrDefault(policy.minActiveKeys, 1),
    minProviderCount: positiveIntegerOrDefault(policy.minProviderCount, 1),
    requireAlgorithmPins: policy.requireAlgorithmPins === true,
    renewalWindowMs: nonNegativeIntegerOrDefault(policy.renewalWindowMs, 0),
    now: policy.now ?? nowIso()
  };
}

interface A2AAgentCardSignatureHeaderRef {
  readonly kid?: string;
  readonly alg?: string;
  readonly jku?: string;
}

interface A2AAgentCardTrustProviderKeyStoreResolution {
  readonly keyStore: readonly A2AAgentCardTrustedKey[];
  readonly report: A2AAgentCardTrustProviderResolutionReport;
  readonly minExpiresAt?: number;
}

async function resolveA2AAgentCardTrustProviderKeyStore(
  card: JsonObject | undefined,
  options: Required<Pick<A2AAgentCardSignaturePolicyOptions, "mode" | "requireSignature">> & A2AAgentCardSignatureVerificationOptions,
  cache?: A2ATrustProviderCache
): Promise<A2AAgentCardTrustProviderKeyStoreResolution> {
  const signatureRefs = a2aAgentCardSignatureHeaderRefs(card);
  const requestedKids = uniqueStrings(signatureRefs.map((ref) => ref.kid));
  const configuredProviders = options.trustProviders ?? [];
  const jku = options.allowSignatureJku === true
    ? signatureJkuTrustProviders(signatureRefs, configuredProviders, options.allowedSignatureJkuOrigins)
    : { providers: [], refused: [] };
  const providers = [...configuredProviders, ...jku.providers];
  if (providers.length === 0 && jku.refused.length === 0) {
    return {
      keyStore: [],
      report: {
        ok: true,
        providerCount: 0,
        resolvedKeyCount: 0,
        requestedKids,
        keys: [],
        issues: []
      }
    };
  }

  const keyStore: A2AAgentCardTrustedKey[] = [];
  const issues: A2AAgentCardTrustProviderIssue[] = [...jku.refused];
  const maxKeys = positiveIntegerOrDefault(options.maxTrustProviderKeys, 256);
  let minExpiresAt: number | undefined;
  for (const provider of providers) {
    const providerId = provider.id ?? provider.url ?? "inline-jwks";
    let jwks: JsonObject | undefined = provider.jwks;
    if (jwks === undefined && provider.url === undefined) {
      issues.push({
        code: "trust_provider_source_missing",
        providerId,
        message: `A2A Agent Card trust provider ${providerId} must include a JWKS object or URL.`
      });
      continue;
    }
    if (jwks === undefined && provider.url !== undefined) {
      const url = provider.url;
      const reqHeaders: Record<string, string> = {
        Accept: "application/json",
        ...(options.trustProviderHeaders ?? {}),
        ...(provider.headers ?? {})
      };
      const cacheKey = cache === undefined ? undefined
        : JSON.stringify([url, Object.entries(reqHeaders).sort(([a], [b]) => a.localeCompare(b))]);
      const now = Date.now();
      const cached = cacheKey !== undefined ? cache!.keySets.get(cacheKey) : undefined;
      const cachedHasAllKids = cached !== undefined && requestedKids.every((kid) =>
        arrayValue(cached.jwks.keys).some((k) => optionalString(objectValue(k)?.kid) === kid)
      );
      const unknownKidRefetch = cached !== undefined && requestedKids.length > 0 && !cachedHasAllKids
        && (cached.lastUnknownKidRefetchAt === undefined || now - cached.lastUnknownKidRefetchAt >= A2A_TRUST_PROVIDER_UNKNOWN_KID_REFETCH_MS);

      if (cached !== undefined && now < cached.expiresAt && !unknownKidRefetch) {
        jwks = cached.jwks;
        minExpiresAt = minExpiresAt === undefined ? cached.expiresAt : Math.min(minExpiresAt, cached.expiresAt);
      } else {
        if (unknownKidRefetch && cached !== undefined) {
          cached.lastUnknownKidRefetchAt = now;
        }
        const runFetch = async (): Promise<A2ATrustProviderFetchOutcome> => {
          try {
            return await withA2aDeadline(`A2A Agent Card trust provider ${providerId}`, options.trustProviderTimeoutMs ?? A2A_DEFAULT_TIMEOUT_MS, cache !== undefined ? undefined : options.trustProviderSignal, async (signal) => {
              const fetched = await fetchA2AKeySet(options.trustProviderFetch ?? fetch, url, reqHeaders, signal);
              if ("refused" in fetched) return fetched;
              const response = fetched.response;
              if (!response.ok) return { status: response.status } as const;
              const body = await readJsonObject(response, `A2A Agent Card trust provider ${providerId}`, options.trustProviderMaxBytes ?? A2A_DEFAULT_MAX_RESPONSE_BYTES);
              const cc = response.headers.get("cache-control");
              const maxAgeSec = parseCacheControlSeconds(cc, "max-age");
              const staleSec = parseCacheControlSeconds(cc, "stale-if-error");
              const fetchedAt = Date.now();
              const ttlMs = maxAgeSec !== undefined ? Math.max(maxAgeSec * 1000, A2A_TRUST_PROVIDER_MIN_TTL_MS) : A2A_TRUST_PROVIDER_MIN_TTL_MS;
              const staleMs = staleSec !== undefined ? Math.max(staleSec * 1000, A2A_TRUST_PROVIDER_STALE_IF_ERROR_MS) : A2A_TRUST_PROVIDER_STALE_IF_ERROR_MS;
              const expiresAt = fetchedAt + ttlMs;
              const staleUntil = expiresAt + staleMs;
              if (cacheKey !== undefined && cache !== undefined) {
                cache.keySets.set(cacheKey, { jwks: body, fetchedAt, expiresAt, staleUntil });
              }
              return { ok: true, jwks: body, expiresAt, staleUntil } as const;
            });
          } catch (error) {
            return { error } as const;
          }
        };

        let outcomePromise: Promise<A2ATrustProviderFetchOutcome>;
        if (cacheKey !== undefined && cache !== undefined) {
          const existing = cache.inFlight.get(cacheKey);
          if (existing !== undefined) {
            outcomePromise = existing;
          } else {
            outcomePromise = runFetch();
            cache.inFlight.set(cacheKey, outcomePromise);
            const clear = () => { if (cache.inFlight.get(cacheKey) === outcomePromise) cache.inFlight.delete(cacheKey); };
            void outcomePromise.then(clear, clear);
          }
        } else {
          outcomePromise = runFetch();
        }

        const outcome = await outcomePromise;
        if ("ok" in outcome && outcome.ok) {
          jwks = outcome.jwks;
          minExpiresAt = minExpiresAt === undefined ? outcome.expiresAt : Math.min(minExpiresAt, outcome.expiresAt);
        } else if ("refused" in outcome) {
          issues.push({
            code: "trust_provider_redirect_refused",
            providerId,
            providerUrl: provider.url,
            message: `A2A Agent Card trust provider ${providerId} ${outcome.refused}`
          });
          continue;
        } else if (cached !== undefined && Date.now() <= cached.staleUntil) {
          // Stale-if-error: serve cached key set within bounded window during transient key-server outages.
          jwks = cached.jwks;
          minExpiresAt = minExpiresAt === undefined ? cached.staleUntil : Math.min(minExpiresAt, cached.staleUntil);
        } else if ("status" in outcome) {
          issues.push({
            code: "trust_provider_fetch_failed",
            providerId,
            providerUrl: provider.url,
            message: `A2A Agent Card trust provider ${providerId} returned HTTP ${outcome.status}.`
          });
          continue;
        } else if ("error" in outcome) {
          const error = outcome.error;
          issues.push({
            code: "trust_provider_fetch_failed",
            providerId,
            providerUrl: provider.url,
            message: `A2A Agent Card trust provider ${providerId} could not be fetched: ${error instanceof Error ? error.message : String(error)}`
          });
          continue;
        }
      }
    }
    const keys = arrayValue(jwks?.keys).map(objectValue).filter((value): value is JsonObject => value !== undefined);
    if (keys.length === 0) {
      issues.push({
        code: "trust_provider_jwks_empty",
        providerId,
        ...(provider.url !== undefined ? { providerUrl: provider.url } : {}),
        message: `A2A Agent Card trust provider ${providerId} did not return any JWKS keys.`
      });
      continue;
    }
    for (const jwk of keys) {
      if (keyStore.length >= maxKeys) {
        break;
      }
      const resolved = a2aTrustedKeyFromJwk(jwk, provider, providerId, requestedKids, options.allowedAlgorithms);
      if (resolved.key !== undefined) {
        keyStore.push(resolved.key);
      }
      issues.push(...resolved.issues);
    }
  }

  const summaries = keyStore.map((key) => ({
    kid: key.kid,
    ...(key.alg !== undefined ? { alg: key.alg } : {}),
    kind: key.kind ?? "public_key",
    ...(key.trustProviderId !== undefined ? { trustProviderId: key.trustProviderId } : {}),
    ...(key.trustProviderUrl !== undefined ? { trustProviderUrl: key.trustProviderUrl } : {}),
    ...(key.expiresAt !== undefined ? { expiresAt: key.expiresAt } : {}),
    ...(key.revoked !== undefined ? { revoked: key.revoked } : {})
  }));
  const dedupedIssues = dedupeA2AAgentCardTrustProviderIssues(issues);
  return {
    keyStore,
    ...(minExpiresAt !== undefined ? { minExpiresAt } : {}),
    report: {
      ok: dedupedIssues.length === 0,
      providerCount: providers.length,
      resolvedKeyCount: keyStore.length,
      requestedKids,
      keys: summaries,
      issues: dedupedIssues
    }
  };
}

/**
 * GET a key set, following redirects by hand so your headers stay on the origin you configured or
 * listed: a redirect to another origin, or one whose target the runtime hides, is refused before a
 * second request; a same-origin redirect keeps the headers (that origin is the one you listed).
 */
async function fetchA2AKeySet(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal
): Promise<{ readonly response: Response } | { readonly refused: string }> {
  const listedOrigin = new URL(url).origin;
  let current = url;
  for (let redirects = 0; ; redirects += 1) {
    const response = await fetchImpl(current, { method: "GET", redirect: "manual", headers, signal });
    // A browser hides a manual redirect's target, so its origin cannot be checked.
    if (response.type === "opaqueredirect") {
      return { refused: "was redirected to a target this runtime hides; it was not followed. Configure the key set's final URL." };
    }
    const location = [301, 302, 303, 307, 308].includes(response.status) ? response.headers.get("location") : null;
    if (location === null) return { response };
    await response.body?.cancel().catch(() => undefined);
    const next = new URL(location, current);
    if (next.origin !== listedOrigin) {
      return { refused: `was redirected from ${listedOrigin} to another origin, ${next.origin}; it was not followed, so no request or header went there.` };
    }
    if (redirects >= 10) return { refused: "followed too many redirects." };
    current = next.href;
  }
}

function a2aAgentCardSignatureHeaderRefs(card: JsonObject | undefined): A2AAgentCardSignatureHeaderRef[] {
  if (card === undefined) {
    return [];
  }
  const refs: A2AAgentCardSignatureHeaderRef[] = [];
  for (const signature of arrayValue(card.signatures)) {
    const protectedValue = optionalString(objectValue(signature)?.protected);
    if (protectedValue === undefined) {
      continue;
    }
    try {
      const header = readBase64UrlJsonObject(protectedValue);
      // A signature refused on its header alone names no key to load and no key set to fetch.
      if (a2aAgentCardSignatureHeaderRefusal(header, objectValue(signature)?.header) !== undefined) {
        continue;
      }
      refs.push(compactJson({
        kid: optionalString(header.kid),
        alg: optionalString(header.alg),
        jku: optionalString(header.jku)
      }) as A2AAgentCardSignatureHeaderRef);
    } catch {
      continue;
    }
  }
  return refs;
}

/**
 * The key sets the card's signatures name in `jku`. The card is not verified yet, so its `jku` is fetched
 * only on an origin you listed (`allowedSignatureJkuOrigins`) or one of your trust providers' origins;
 * any other `jku` gets no request at all, and so none of your headers.
 */
function signatureJkuTrustProviders(
  refs: readonly A2AAgentCardSignatureHeaderRef[],
  configuredProviders: readonly A2AAgentCardTrustProvider[],
  allowedOrigins: readonly string[] | undefined
): { readonly providers: A2AAgentCardTrustProvider[]; readonly refused: A2AAgentCardTrustProviderIssue[] } {
  const configuredUrls = new Set(configuredProviders.map((provider) => provider.url).filter((url): url is string => url !== undefined));
  const listedOrigins = new Set([
    ...(allowedOrigins ?? []).map(urlOrigin),
    ...[...configuredUrls].map(urlOrigin)
  ].filter((origin): origin is string => origin !== undefined && origin !== "null"));
  const providers: A2AAgentCardTrustProvider[] = [];
  const refused: A2AAgentCardTrustProviderIssue[] = [];
  for (const url of uniqueStrings(refs.map((ref) => ref.jku)).filter((value) => !configuredUrls.has(value))) {
    const origin = urlOrigin(url);
    if (origin === undefined || origin === "null" || !listedOrigins.has(origin)) {
      refused.push({
        code: "trust_provider_jku_not_allowed",
        providerId: `signature-jku:${url}`,
        providerUrl: url,
        message: `A2A Agent Card signature names jku ${url}, whose origin is not in allowedSignatureJkuOrigins or a trust provider's; it was not fetched.`
      });
      continue;
    }
    providers.push({ id: `signature-jku:${url}`, url });
  }
  return { providers, refused };
}

/** Where a key set's `oct` key keeps its secret: the bytes its `k` decodes to. Module-private, so no configured key carries one. */
const A2A_KEY_SET_SECRET: unique symbol = Symbol("a2a.keySetSecret");

/** A key a key set resolved; an `oct` key's secret is its bytes, never its `key` text. */
interface A2AAgentCardKeySetKey extends A2AAgentCardTrustedKey {
  readonly [A2A_KEY_SET_SECRET]?: Buffer;
}

function a2aTrustedKeyFromJwk(
  jwk: JsonObject,
  provider: A2AAgentCardTrustProvider,
  providerId: string,
  requestedKids: readonly string[],
  allowedAlgorithms: readonly string[] | undefined
): { readonly key?: A2AAgentCardKeySetKey; readonly issues: readonly A2AAgentCardTrustProviderIssue[] } {
  const kid = optionalString(jwk.kid);
  const alg = optionalString(jwk.alg);
  const expiresAt = jwkExpiresAt(jwk);
  const revoked = jwk.revoked === true;
  const issues: A2AAgentCardTrustProviderIssue[] = [];
  const providerUrl = provider.url;
  if (kid === undefined) {
    return {
      issues: [{
        code: "trust_provider_jwk_invalid",
        providerId,
        ...(providerUrl !== undefined ? { providerUrl } : {}),
        message: `A2A Agent Card trust provider ${providerId} returned a JWK without kid.`
      }]
    };
  }
  if (requestedKids.length > 0 && !requestedKids.includes(kid)) {
    return { issues: [] };
  }
  if (provider.allowedKids !== undefined && !provider.allowedKids.includes(kid)) {
    return {
      issues: [{
        code: "trust_provider_key_not_allowed",
        providerId,
        ...(providerUrl !== undefined ? { providerUrl } : {}),
        kid,
        ...(alg !== undefined ? { alg } : {}),
        message: `A2A Agent Card trust provider ${providerId} returned disallowed kid ${kid}.`
      }]
    };
  }
  if (alg !== undefined && provider.allowedAlgorithms !== undefined && !provider.allowedAlgorithms.includes(alg)) {
    issues.push({
      code: "trust_provider_algorithm_not_allowed",
      providerId,
      ...(providerUrl !== undefined ? { providerUrl } : {}),
      kid,
      alg,
      message: `A2A Agent Card trust provider ${providerId} returned kid ${kid} with disallowed algorithm ${alg}.`
    });
  }
  if (alg !== undefined && allowedAlgorithms !== undefined && !allowedAlgorithms.includes(alg)) {
    issues.push({
      code: "trust_provider_algorithm_not_allowed",
      providerId,
      ...(providerUrl !== undefined ? { providerUrl } : {}),
      kid,
      alg,
      message: `A2A Agent Card trust provider ${providerId} returned kid ${kid} with algorithm ${alg}, which is not allowed by policy.`
    });
  }
  if (issues.length > 0) {
    return { issues };
  }
  const kty = optionalString(jwk.kty);
  try {
    if (kty === "RSA" || kty === "EC") {
      const key = createPublicKey({ key: jwk as unknown as any, format: "jwk" })
        .export({ type: "spki", format: "pem" })
        .toString();
      return {
        key: {
          kid,
          key,
          kind: "public_key",
          ...(alg !== undefined ? { alg } : {}),
          ...(expiresAt !== undefined ? { expiresAt } : {}),
          ...(revoked ? { revoked } : {}),
          trustProviderId: providerId,
          ...(providerUrl !== undefined ? { trustProviderUrl: providerUrl } : {})
        },
        issues: []
      };
    }
    if (kty === "oct") {
      const encoded = optionalString(jwk.k);
      // The key is the bytes `k` decodes to, carried as bytes: read as UTF-8 text, a random key would change.
      const secret = encoded !== undefined ? a2aOctKeySecret(encoded) : undefined;
      // The publisher's data, not your configuration: a secret too short for HS256 is skipped and reported.
      const tooShort = secret !== undefined ? a2aHs256SecretLengthProblem(kid, secret.length) : undefined;
      if (tooShort !== undefined) {
        return {
          issues: [{
            code: "trust_provider_jwk_invalid",
            providerId,
            ...(providerUrl !== undefined ? { providerUrl } : {}),
            kid,
            ...(alg !== undefined ? { alg } : {}),
            message: `A2A Agent Card trust provider ${providerId} returned an oct key that was skipped: ${tooShort}`
          }]
        };
      }
      if (secret !== undefined) {
        return {
          key: {
            kid,
            key: "", // the key is its bytes, below; as text it binds to nothing
            [A2A_KEY_SET_SECRET]: secret,
            kind: "secret",
            ...(alg !== undefined ? { alg } : {}),
            ...(expiresAt !== undefined ? { expiresAt } : {}),
            ...(revoked ? { revoked } : {}),
            trustProviderId: providerId,
            ...(providerUrl !== undefined ? { trustProviderUrl: providerUrl } : {})
          },
          issues: []
        };
      }
    }
  } catch (error) {
    return {
      issues: [{
        code: "trust_provider_jwk_invalid",
        providerId,
        ...(providerUrl !== undefined ? { providerUrl } : {}),
        kid,
        ...(alg !== undefined ? { alg } : {}),
        message: `A2A Agent Card trust provider ${providerId} returned kid ${kid} that could not be imported: ${error instanceof Error ? error.message : String(error)}`
      }]
    };
  }
  return {
    issues: [{
      code: "trust_provider_jwk_invalid",
      providerId,
      ...(providerUrl !== undefined ? { providerUrl } : {}),
      kid,
      ...(alg !== undefined ? { alg } : {}),
      message: `A2A Agent Card trust provider ${providerId} returned kid ${kid} with unsupported kty ${kty ?? "<missing>"}.`
    }]
  };
}

function verifyA2AAgentCardSignature(
  card: JsonObject,
  value: JsonValue,
  index: number,
  canonicalPayload: string,
  options: Required<Pick<A2AAgentCardSignaturePolicyOptions, "mode" | "requireSignature">> & A2AAgentCardSignatureVerificationOptions
): A2AAgentCardSignatureStatus {
  const signature = objectValue(value);
  if (signature === undefined) {
    return a2aSignatureStatus(index, false, undefined, undefined, undefined, undefined, [{
      code: "signature_malformed",
      message: `A2A Agent Card signature at index ${index} must be an object.`
    }]);
  }
  const protectedValue = optionalString(signature.protected);
  const signatureValue = optionalString(signature.signature);
  if (protectedValue === undefined || signatureValue === undefined) {
    return a2aSignatureStatus(index, false, undefined, undefined, undefined, undefined, [{
      code: "signature_malformed",
      message: `A2A Agent Card signature at index ${index} must include protected and signature fields.`
    }]);
  }
  let protectedHeader: JsonObject;
  try {
    protectedHeader = readBase64UrlJsonObject(protectedValue);
  } catch {
    return a2aSignatureStatus(index, false, undefined, undefined, undefined, undefined, [{
      code: "protected_header_invalid",
      message: `A2A Agent Card signature at index ${index} has an invalid protected header.`
    }]);
  }
  const headerRefusal = a2aAgentCardSignatureHeaderRefusal(protectedHeader, signature.header);
  if (headerRefusal !== undefined) {
    // Refused unread: no key lookup, and the report repeats none of the header (its kid may be huge).
    return a2aSignatureStatus(index, false, undefined, undefined, undefined, undefined, [{
      code: "protected_header_invalid",
      message: `A2A Agent Card signature at index ${index} ${headerRefusal}; it is refused.`
    }]);
  }
  const alg = optionalString(protectedHeader.alg);
  const kid = optionalString(protectedHeader.kid);
  const jku = optionalString(protectedHeader.jku);
  const issues: A2AAgentCardSignatureIssue[] = [];
  if (alg === undefined) {
    issues.push({
      code: "alg_missing",
      message: `A2A Agent Card signature at index ${index} is missing protected alg.`
    });
  }
  if (kid === undefined) {
    issues.push({
      code: "kid_missing",
      message: `A2A Agent Card signature at index ${index} is missing protected kid.`
    });
  }
  if (alg !== undefined && options.allowedAlgorithms !== undefined && !options.allowedAlgorithms.includes(alg)) {
    issues.push({
      code: "algorithm_not_allowed",
      alg,
      ...(kid !== undefined ? { kid } : {}),
      message: `A2A Agent Card signature algorithm ${alg} is not allowed.`
    });
  }
  if (alg !== undefined && !A2A_AGENT_CARD_SIGNATURE_ALGORITHMS.includes(alg)) {
    issues.push({
      code: "unsupported_algorithm",
      alg,
      ...(kid !== undefined ? { kid } : {}),
      message: `A2A Agent Card signature algorithm ${alg} is not supported by Omega verification; it verifies HS256, RS256, PS256 and ES256.`
    });
  }
  const trustedKey = kid !== undefined ? a2aTrustedKey(kid, options) : undefined;
  // The key decides which algorithms it verifies; the signature's header never does.
  const binding = trustedKey !== undefined
    ? bindA2AAgentCardSigningKey(trustedKey, (trustedKey as A2AAgentCardKeySetKey)[A2A_KEY_SET_SECRET])
    : undefined;
  if (kid !== undefined && trustedKey === undefined) {
    issues.push({
      code: "key_missing",
      kid,
      ...(alg !== undefined ? { alg } : {}),
      message: `No trusted Agent Card signature key is available for kid ${kid}.`
    });
  }
  if (trustedKey?.revoked === true) {
    issues.push({
      code: "key_revoked",
      kid: trustedKey.kid,
      ...(alg !== undefined ? { alg } : {}),
      message: `Trusted Agent Card signature key ${trustedKey.kid} is revoked.`
    });
  }
  if (trustedKey?.expiresAt !== undefined && Date.parse(trustedKey.expiresAt) <= Date.parse(options.now ?? nowIso())) {
    issues.push({
      code: "key_expired",
      kid: trustedKey.kid,
      ...(alg !== undefined ? { alg } : {}),
      message: `Trusted Agent Card signature key ${trustedKey.kid} expired at ${trustedKey.expiresAt}.`
    });
  }
  if (trustedKey !== undefined && binding?.kindProblem !== undefined) {
    issues.push({
      code: "key_kind_mismatch",
      kid: trustedKey.kid,
      ...(alg !== undefined ? { alg } : {}),
      message: binding.kindProblem
    });
  } else if (trustedKey !== undefined && binding !== undefined && alg !== undefined && A2A_AGENT_CARD_SIGNATURE_ALGORITHMS.includes(alg) && !binding.algorithms.includes(alg)) {
    issues.push({
      code: "key_algorithm_mismatch",
      kid: trustedKey.kid,
      alg,
      message: a2aAgentCardKeyAlgorithmMessage(trustedKey.kid, alg, binding, trustedKey.alg)
    });
  }
  if (issues.length > 0 || alg === undefined || trustedKey === undefined || binding === undefined) {
    return a2aSignatureStatus(index, false, alg, kid, jku, protectedHeader, issues);
  }
  const signingInput = `${protectedValue}.${base64UrlEncode(canonicalPayload)}`;
  let ok = false;
  try {
    ok = verifyA2AAgentCardJws(alg, binding, signingInput, base64UrlDecode(signatureValue));
  } catch {
    ok = false;
  }
  return a2aSignatureStatus(index, ok, alg, kid, jku, protectedHeader, ok ? [] : [{
    code: "signature_mismatch",
    ...(kid !== undefined ? { kid } : {}),
    alg,
    message: `A2A Agent Card signature for kid ${kid} did not verify.`
  }]);
}

function a2aSignatureStatus(
  index: number,
  ok: boolean,
  alg: string | undefined,
  kid: string | undefined,
  jku: string | undefined,
  protectedHeader: JsonObject | undefined,
  issues: readonly A2AAgentCardSignatureIssue[]
): A2AAgentCardSignatureStatus {
  return {
    index,
    ok,
    ...(kid !== undefined ? { kid } : {}),
    ...(alg !== undefined ? { alg } : {}),
    ...(jku !== undefined ? { jku } : {}),
    ...(protectedHeader !== undefined ? { protectedHeader } : {}),
    issues
  };
}

function a2aTrustedKey(
  kid: string,
  options: A2AAgentCardSignatureVerificationOptions
): A2AAgentCardTrustedKey | undefined {
  const explicit = Array.isArray(options.keyStore) ? options.keyStore.find((key) => key.kid === kid) : undefined;
  if (explicit !== undefined) {
    return explicit;
  }
  // No kind: the material decides. A readable PEM key is a public key, any other text an HS256 secret (its UTF-8 bytes, 32 or more); a key that verifies nothing was refused at configuration.
  // Only the map's own entries are keys: a kid such as "__proto__" or "constructor" finds none, and neither does any kid in a trustedKeys that is not a map of keys.
  const records = a2aTrustedKeyMap(options.trustedKeys);
  return records !== undefined && Object.prototype.hasOwnProperty.call(records, kid) ? a2aTrustedKeyRecord(kid, records[kid]) : undefined;
}

/**
 * `trustedKeys` as the map of keys by kid it is: an object whose own entries are the keys. Absent (undefined or null), or
 * not such an object (an array, a string, a Map), it maps no kid; a value of that second kind is refused at configuration.
 */
function a2aTrustedKeyMap(records: unknown): Record<string, unknown> | undefined {
  return a2aIsKeyMap(records) ? records : undefined;
}

function a2aIsKeyMap(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && Object.prototype.toString.call(value) === "[object Object]";
}

/** A `trustedKeys` entry as a key: its text, or `{ key, alg }` for a key pinned to one algorithm; any other value is material that is not a string. */
function a2aTrustedKeyRecord(kid: string, value: unknown): A2AAgentCardTrustedKey {
  if (!isObject(value)) {
    return { kid, key: value as string };
  }
  return { kid, key: value.key as string, ...(value.alg !== undefined ? { alg: value.alg as string } : {}) };
}

/** Every own entry of `trustedKeys`, enumerable or not: the same entries a kid can find. */
function a2aTrustedKeyRecords(records: A2AAgentCardSignatureVerificationOptions["trustedKeys"]): A2AAgentCardTrustedKey[] {
  const map = a2aTrustedKeyMap(records);
  if (map === undefined) {
    return [];
  }
  return Object.getOwnPropertyNames(map).map((kid) => a2aTrustedKeyRecord(kid, map[kid]));
}

/**
 * A key you configure that can verify nothing is a configuration error (see
 * a2aAgentCardKeyConfigurationProblems for each way): the client and both verify functions refuse it
 * before any request or key lookup. So is a `trustedKeys` that is not a map of keys by kid, or a `keyStore`
 * that is not an array: none of their entries would be a key.
 */
function assertA2AAgentCardConfiguredKeys(policy: A2AAgentCardSignatureVerificationOptions | A2AAgentCardSignaturePolicyInput | undefined): void {
  if (policy === undefined || typeof policy === "string") {
    return;
  }
  const trustedKeys: unknown = policy.trustedKeys;
  const keyStore: unknown = policy.keyStore;
  const problems = [
    ...(trustedKeys !== undefined && trustedKeys !== null && !a2aIsKeyMap(trustedKeys)
      ? [`trustedKeys is ${a2aValueKind(trustedKeys)}, not an object that maps each kid to its key, so none of its entries is a key`]
      : []),
    ...(keyStore !== undefined && keyStore !== null && !Array.isArray(keyStore)
      ? [`keyStore is ${a2aValueKind(keyStore)}, not an array of keys, so none of its entries is a key`]
      : []),
    ...a2aAgentCardKeyConfigurationProblems([...(Array.isArray(keyStore) ? keyStore as A2AAgentCardTrustedKey[] : []), ...a2aTrustedKeyRecords(policy.trustedKeys)])
  ];
  if (problems.length > 0) {
    throw new A2AClientError(`A2A signature keys that verify nothing: ${problems.join("; ")}`);
  }
}

/** What kind of value a misplaced option is, for its configuration error; never the value itself, which may be a key. */
function a2aValueKind(value: unknown): string {
  if (Array.isArray(value)) {
    return "an array";
  }
  if (typeof value !== "object" || value === null) {
    return `a ${typeof value}`;
  }
  const tag = Object.prototype.toString.call(value).slice(8, -1);
  return tag === "Object" ? "an object" : `${/^[AEIOU]/.test(tag) ? "an" : "a"} ${tag}`;
}

function readBase64UrlJsonObject(value: string): JsonObject {
  const parsed = JSON.parse(base64UrlDecode(value).toString("utf8")) as unknown;
  if (!isObject(parsed)) {
    throw new Error("Expected base64url JSON object.");
  }
  return parsed;
}

function dedupeA2AAgentCardSignatureIssues(
  issues: readonly A2AAgentCardSignatureIssue[]
): A2AAgentCardSignatureIssue[] {
  const seen = new Set<string>();
  const result: A2AAgentCardSignatureIssue[] = [];
  for (const issue of issues) {
    const key = `${issue.code}:${issue.kid ?? ""}:${issue.alg ?? ""}:${issue.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(issue);
    }
  }
  return result;
}

function dedupeA2AAgentCardTrustProviderIssues(
  issues: readonly A2AAgentCardTrustProviderIssue[]
): A2AAgentCardTrustProviderIssue[] {
  const seen = new Set<string>();
  const result: A2AAgentCardTrustProviderIssue[] = [];
  for (const issue of issues) {
    const key = `${issue.code}:${issue.providerId ?? ""}:${issue.providerUrl ?? ""}:${issue.kid ?? ""}:${issue.alg ?? ""}:${issue.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(issue);
    }
  }
  return result;
}

function dedupeA2AAgentCardTrustProviderRotationIssues(
  issues: readonly A2AAgentCardTrustProviderRotationIssue[]
): A2AAgentCardTrustProviderRotationIssue[] {
  const seen = new Set<string>();
  const result: A2AAgentCardTrustProviderRotationIssue[] = [];
  for (const issue of issues) {
    const key = `${issue.code}:${issue.trustProviderId ?? ""}:${issue.trustProviderUrl ?? ""}:${issue.kid ?? ""}:${issue.alg ?? ""}:${issue.expiresAt ?? ""}:${issue.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(issue);
    }
  }
  return result;
}

function createA2AAgentCardTrustProviderRotationAlerts(
  latest: A2AAgentCardTrustProviderRotationSnapshot,
  previous: A2AAgentCardTrustProviderRotationSnapshot | undefined,
  consecutiveFailureCount: number,
  options: A2AAgentCardTrustProviderRotationHistoryOptions
): A2AAgentCardTrustProviderRotationAlert[] {
  const alerts: A2AAgentCardTrustProviderRotationAlert[] = [];
  if (!latest.ok) {
    alerts.push(a2aTrustRotationAlert("rotation_not_ready", "critical", latest, previous, "A2A Agent Card trust-provider rotation is not ready."));
  }
  if (previous?.ok === true && !latest.ok) {
    alerts.push(a2aTrustRotationAlert("rotation_regressed", "critical", latest, previous, "A2A Agent Card trust-provider rotation regressed from ready to not ready."));
  }
  const persistentThreshold = positiveIntegerOrDefault(options.persistentFailureThreshold, 2);
  if (!latest.ok && consecutiveFailureCount >= persistentThreshold) {
    alerts.push(a2aTrustRotationAlert("persistent_rotation_failure", "critical", latest, previous, `A2A Agent Card trust-provider rotation has failed for ${consecutiveFailureCount} consecutive observations.`));
  }
  if (latest.expiringKeyCount > 0) {
    alerts.push(a2aTrustRotationAlert("keys_expiring", latest.ok ? "warning" : "critical", latest, previous, `A2A Agent Card trust-provider rotation has ${latest.expiringKeyCount} key(s) inside the renewal window.`));
  }
  if (previous !== undefined && latest.activeKeyCount < previous.activeKeyCount) {
    alerts.push(a2aTrustRotationAlert("active_key_count_dropped", latest.ok ? "warning" : "critical", latest, previous, `A2A Agent Card active trust-provider key count dropped from ${previous.activeKeyCount} to ${latest.activeKeyCount}.`));
  }
  if (previous !== undefined && latest.providerCount < previous.providerCount) {
    alerts.push(a2aTrustRotationAlert("provider_count_dropped", latest.ok ? "warning" : "critical", latest, previous, `A2A Agent Card trust-provider count dropped from ${previous.providerCount} to ${latest.providerCount}.`));
  }
  if (previous?.verifiedKid !== undefined && latest.verifiedKid !== undefined && previous.verifiedKid !== latest.verifiedKid) {
    alerts.push(a2aTrustRotationAlert("verification_key_changed", "info", latest, previous, `A2A Agent Card verified key changed from ${previous.verifiedKid} to ${latest.verifiedKid}.`));
  }
  return dedupeA2AAgentCardTrustProviderRotationAlerts(alerts);
}

function a2aTrustRotationAlert(
  code: A2AAgentCardTrustProviderRotationAlert["code"],
  severity: A2AAgentCardTrustProviderRotationAlertSeverity,
  latest: A2AAgentCardTrustProviderRotationSnapshot,
  previous: A2AAgentCardTrustProviderRotationSnapshot | undefined,
  message: string
): A2AAgentCardTrustProviderRotationAlert {
  return {
    id: createId("a2a_trust_rotation_alert"),
    code,
    severity,
    message,
    observedAt: latest.observedAt,
    ...(previous !== undefined ? { previousObservedAt: previous.observedAt } : {}),
    ...(latest.peerId !== undefined ? { peerId: latest.peerId } : {}),
    ...(latest.cardUrl !== undefined ? { cardUrl: latest.cardUrl } : {}),
    metadata: compactJson({
      latestSnapshotId: latest.id,
      ...(previous !== undefined ? { previousSnapshotId: previous.id } : {}),
      latestIssueCodes: [...latest.issueCodes]
    })
  };
}

function countTrailingA2ATrustRotationFailures(snapshots: readonly A2AAgentCardTrustProviderRotationSnapshot[]): number {
  let count = 0;
  for (let index = snapshots.length - 1; index >= 0; index -= 1) {
    if (snapshots[index]?.ok === true) {
      break;
    }
    count += 1;
  }
  return count;
}

function dedupeA2AAgentCardTrustProviderRotationAlerts(
  alerts: readonly A2AAgentCardTrustProviderRotationAlert[]
): A2AAgentCardTrustProviderRotationAlert[] {
  const seen = new Set<string>();
  const result: A2AAgentCardTrustProviderRotationAlert[] = [];
  for (const alert of alerts) {
    const key = `${alert.code}:${alert.severity}:${alert.peerId ?? ""}:${alert.cardUrl ?? ""}:${alert.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(alert);
    }
  }
  return result;
}

function normalizeA2ATrustRotationAlertSinks(
  options: A2AAgentCardTrustProviderRotationAlertDeliveryPlanOptions
): A2AAgentCardTrustProviderRotationAlertSink[] {
  const sinks = options.sinks !== undefined && options.sinks.length > 0
    ? options.sinks
    : [{ id: "console", kind: "console" }] satisfies readonly A2AAgentCardTrustProviderRotationAlertSink[];
  return sinks.map((sink, index) => compactJson({
    id: sink.id || `sink_${index + 1}`,
    kind: sink.kind,
    target: sink.target,
    minSeverity: sink.minSeverity ?? options.minSeverity ?? "warning",
    alertCodes: sink.alertCodes !== undefined ? [...sink.alertCodes] : undefined,
    peerIds: sink.peerIds !== undefined ? [...sink.peerIds] : undefined,
    releaseIds: sink.releaseIds !== undefined ? [...sink.releaseIds] : undefined,
    cadence: sink.cadence ?? options.cadence ?? "manual",
    metadata: sink.metadata
  }) as unknown as A2AAgentCardTrustProviderRotationAlertSink);
}

function a2aTrustRotationAlertSuppressionReason(
  alert: A2AAgentCardTrustProviderRotationAlert,
  sink: A2AAgentCardTrustProviderRotationAlertSink,
  options: A2AAgentCardTrustProviderRotationAlertDeliveryPlanOptions
): A2AAgentCardTrustProviderRotationAlertSuppressionReason | undefined {
  if (a2aTrustRotationAlertSeverityRank(alert.severity) < a2aTrustRotationAlertSeverityRank(sink.minSeverity ?? options.minSeverity ?? "warning")) {
    return "below_min_severity";
  }
  if (sink.alertCodes !== undefined && !sink.alertCodes.includes(alert.code)) {
    return "code_filtered";
  }
  if (sink.peerIds !== undefined && (alert.peerId === undefined || !sink.peerIds.includes(alert.peerId))) {
    return "peer_filtered";
  }
  if (sink.releaseIds !== undefined && (options.releaseId === undefined || !sink.releaseIds.includes(options.releaseId))) {
    return "release_filtered";
  }
  return undefined;
}

function a2aTrustRotationAlertDelivery(
  alert: A2AAgentCardTrustProviderRotationAlert,
  sink: A2AAgentCardTrustProviderRotationAlertSink,
  cadence: A2AAgentCardTrustProviderRotationAlertDeliveryCadence,
  createdAt: string,
  options: A2AAgentCardTrustProviderRotationAlertDeliveryPlanOptions
): A2AAgentCardTrustProviderRotationAlertDelivery {
  const effectiveCadence = sink.cadence ?? cadence;
  const dedupeKey = a2aStableFingerprint(compactJson({
    sinkId: sink.id,
    alertCode: alert.code,
    severity: alert.severity,
    observedAt: alert.observedAt,
    previousObservedAt: alert.previousObservedAt,
    peerId: alert.peerId,
    cardUrl: alert.cardUrl,
    releaseId: options.releaseId
  }));
  const peerRef = alert.peerId ?? alert.cardUrl ?? "unknown-peer";
  const title = `${alert.severity.toUpperCase()} ${alert.code} for ${peerRef}`;
  const message = [
    alert.message,
    `Peer: ${peerRef}`,
    options.releaseId !== undefined ? `Release: ${options.releaseId}` : undefined,
    options.agentId !== undefined ? `Agent: ${options.agentId}` : undefined,
    options.environment !== undefined ? `Environment: ${options.environment}` : undefined,
    `Observed: ${alert.observedAt}`,
    alert.previousObservedAt !== undefined ? `Previous: ${alert.previousObservedAt}` : undefined,
    alert.cardUrl !== undefined ? `Card: ${alert.cardUrl}` : undefined
  ].filter((line): line is string => line !== undefined).join("\n");
  return compactJson({
    id: `a2a_trust_rotation_delivery_${dedupeKey.slice(0, 16)}`,
    sinkId: sink.id,
    sinkKind: sink.kind,
    target: sink.target,
    alertId: alert.id,
    alertCode: alert.code,
    severity: alert.severity,
    peerId: alert.peerId,
    cardUrl: alert.cardUrl,
    releaseId: options.releaseId,
    agentId: options.agentId,
    environment: options.environment,
    title,
    message,
    dedupeKey,
    cadence: effectiveCadence,
    createdAt,
    metadata: compactJson({
      ...(alert.metadata ?? {}),
      ...(options.metadata ?? {}),
      observedAt: alert.observedAt,
      previousObservedAt: alert.previousObservedAt
    })
  }) as unknown as A2AAgentCardTrustProviderRotationAlertDelivery;
}

function a2aTrustRotationAlertSuppression(
  alert: A2AAgentCardTrustProviderRotationAlert,
  sink: A2AAgentCardTrustProviderRotationAlertSink,
  reason: A2AAgentCardTrustProviderRotationAlertSuppressionReason,
  releaseId: string | undefined
): A2AAgentCardTrustProviderRotationAlertSuppression {
  const fingerprint = a2aStableFingerprint(compactJson({
    sinkId: sink.id,
    alertCode: alert.code,
    severity: alert.severity,
    observedAt: alert.observedAt,
    peerId: alert.peerId,
    cardUrl: alert.cardUrl,
    releaseId,
    reason
  }));
  return compactJson({
    id: `a2a_trust_rotation_suppression_${fingerprint.slice(0, 16)}`,
    sinkId: sink.id,
    alertId: alert.id,
    alertCode: alert.code,
    peerId: alert.peerId,
    releaseId,
    reason,
    summary: `${alert.code} suppressed for sink ${sink.id}: ${reason}.`
  }) as unknown as A2AAgentCardTrustProviderRotationAlertSuppression;
}

function a2aTrustRotationAlertDeliverySummary(
  history: A2AAgentCardTrustProviderRotationHistory,
  sinks: readonly A2AAgentCardTrustProviderRotationAlertSink[],
  deliveries: readonly A2AAgentCardTrustProviderRotationAlertDelivery[],
  suppressions: readonly A2AAgentCardTrustProviderRotationAlertSuppression[]
): JsonObject {
  return compactJson({
    historyStatus: history.status,
    snapshots: history.snapshots.length,
    alerts: history.alerts.length,
    consecutiveFailureCount: history.consecutiveFailureCount,
    sinks: sinks.length,
    deliveries: deliveries.length,
    suppressions: suppressions.length,
    criticalDeliveries: deliveries.filter((delivery) => delivery.severity === "critical").length,
    warningDeliveries: deliveries.filter((delivery) => delivery.severity === "warning").length,
    infoDeliveries: deliveries.filter((delivery) => delivery.severity === "info").length,
    rotationNotReadyDeliveries: deliveries.filter((delivery) => delivery.alertCode === "rotation_not_ready").length,
    persistentFailureDeliveries: deliveries.filter((delivery) => delivery.alertCode === "persistent_rotation_failure").length,
    keyExpiryDeliveries: deliveries.filter((delivery) => delivery.alertCode === "keys_expiring").length,
    peers: uniqueStrings(deliveries.map((delivery) => delivery.peerId)).length,
    releases: uniqueStrings(deliveries.map((delivery) => delivery.releaseId)).length
  });
}

function a2aTrustRotationAlertSinkFingerprintShape(sink: A2AAgentCardTrustProviderRotationAlertSink): JsonObject {
  return compactJson({
    id: sink.id,
    kind: sink.kind,
    target: sink.target,
    minSeverity: sink.minSeverity,
    alertCodes: sink.alertCodes !== undefined ? [...sink.alertCodes] : undefined,
    peerIds: sink.peerIds !== undefined ? [...sink.peerIds] : undefined,
    releaseIds: sink.releaseIds !== undefined ? [...sink.releaseIds] : undefined,
    cadence: sink.cadence,
    metadata: sink.metadata
  });
}

function a2aTrustRotationHistoryId(history: A2AAgentCardTrustProviderRotationHistory): string {
  const fingerprint = a2aStableFingerprint(compactJson({
    status: history.status,
    consecutiveFailureCount: history.consecutiveFailureCount,
    snapshots: history.snapshots.map((snapshot) => compactJson({
      id: snapshot.id,
      observedAt: snapshot.observedAt,
      ok: snapshot.ok,
      peerId: snapshot.peerId,
      cardUrl: snapshot.cardUrl,
      verifiedKid: snapshot.verifiedKid,
      verifiedAlg: snapshot.verifiedAlg,
      providerCount: snapshot.providerCount,
      keyCount: snapshot.keyCount,
      activeKeyCount: snapshot.activeKeyCount,
      expiringKeyCount: snapshot.expiringKeyCount,
      issueCodes: [...snapshot.issueCodes]
    })),
    alerts: history.alerts.map((alert) => compactJson({
      code: alert.code,
      severity: alert.severity,
      observedAt: alert.observedAt,
      previousObservedAt: alert.previousObservedAt,
      peerId: alert.peerId,
      cardUrl: alert.cardUrl
    }))
  }));
  return `a2a_trust_rotation_history_${fingerprint.slice(0, 16)}`;
}

function a2aTrustRotationAlertSeverityRank(severity: A2AAgentCardTrustProviderRotationAlertSeverity): number {
  switch (severity) {
    case "critical":
      return 3;
    case "warning":
      return 2;
    case "info":
      return 1;
  }
}

function a2aAgentCardSignatureReportMessages(report: A2AAgentCardSignatureVerificationReport): string[] {
  const messages = [
    ...report.issues.map((issue) => issue.message),
    ...(report.trustProvider?.issues ?? []).map((issue) => issue.message),
    ...(report.trustProviderRotation?.issues ?? []).map((issue) => issue.message)
  ].filter((message) => message.trim() !== "");
  return messages.length > 0 ? messages : ["A2A Agent Card signature or trust-provider policy failed."];
}

function canonicalA2AJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalA2AJson(item)).join(",")}]`;
  }
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalA2AJson(value[key]!)}`)
    .join(",")}}`;
}

function a2aStableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(canonicalA2AJson(value)).digest("hex");
}

function base64UrlEncode(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

function base64UrlDecode(value: string): Buffer {
  return Buffer.from(value, "base64url");
}

function timingSafeBufferEqual(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right);
}

function a2aAuthUrl(value: JsonValue | undefined, httpsOnly = false): boolean {
  if (typeof value !== "string" || !regExpTest(/^https?:\/\//i, value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || (!httpsOnly && url.protocol === "http:");
  } catch { return false; }
}

/** A2A v1 section 4.5: OAuthFlows is a oneof, and each arm requires URLs and a scopes map. */
function a2aV1OAuthFlowsValid(flows: JsonObject | undefined): boolean {
  if (flows === undefined) return false;
  const arms = Object.keys(flows);
  if (arms.length !== 1) return false;
  const arm = arms[0]!;
  const requiredUrls = arm === "authorizationCode" ? ["authorizationUrl", "tokenUrl"]
    : arm === "clientCredentials" || arm === "password" ? ["tokenUrl"]
    : arm === "implicit" ? ["authorizationUrl"]
    : arm === "deviceCode" ? ["deviceAuthorizationUrl", "tokenUrl"] : [];
  const flow = objectValue(ownField(flows, arm));
  if (requiredUrls.length === 0 || flow === undefined) return false;
  const scopes = objectValue(ownField(flow, "scopes"));
  return scopes !== undefined && Object.values(scopes).every((value) => typeof value === "string")
    && requiredUrls.every((field) => a2aAuthUrl(ownField(flow, field)));
}

function a2aSecurityScheme(id: string, raw: JsonObject): A2AAgentCardSecurityScheme {
  const variants = [
    ["apiKeySecurityScheme", "apiKey"], ["httpAuthSecurityScheme", "http"],
    ["oauth2SecurityScheme", "oauth2"], ["openIdConnectSecurityScheme", "openIdConnect"],
    ["mtlsSecurityScheme", "mutualTLS"]
  ] as const;
  const arms = variants.filter(([key]) => ownField(raw, key) !== undefined);
  const keys = Object.keys(raw);
  const union = arms.length > 0 || keys.some((key) => key.endsWith("SecurityScheme"));
  const arm = arms.length === 1 && keys.length === 1 && ownField(raw, "type") === undefined ? arms[0] : undefined;
  const nested = arm === undefined ? undefined : objectValue(ownField(raw, arm[0]));
  const fields = nested ?? raw;
  const type = union ? (nested !== undefined && arm !== undefined ? arm[1] : "unknown") : optionalString(ownField(raw, "type")) ?? "unknown";
  const flows = objectValue(ownField(fields, "flows"));
  const name = optionalString(ownField(fields, "name"));
  const location = optionalString(ownField(fields, nested === undefined ? "in" : "location"));
  const scheme = optionalString(ownField(fields, "scheme"));
  const bearerFormat = optionalString(ownField(fields, "bearerFormat"));
  const invalidV1 = nested !== undefined && (
    (type === "http" && scheme === undefined)
    || (type === "oauth2" && !a2aV1OAuthFlowsValid(flows))
    || (type === "openIdConnect" && !a2aAuthUrl(ownField(fields, "openIdConnectUrl"), true))
  );
  return {
    id,
    type: invalidV1 ? "unknown" : type,
    ...(name !== undefined ? { name } : {}),
    ...(location !== undefined ? { in: location } : {}),
    ...(scheme !== undefined ? { scheme } : {}),
    ...(bearerFormat !== undefined ? { bearerFormat } : {}),
    scopes: uniqueStrings([
      ...stringArray(ownField(fields, "scopes")),
      ...Object.values(flows ?? {}).flatMap((flow) => stringArray(ownField(objectValue(flow) ?? {}, "scopes")))
    ]),
    raw
  };
}

function a2aAuthSchemeCredentialStatus(
  scheme: A2AAgentCardSecurityScheme,
  headers: Record<string, string> | undefined
): A2AAuthSchemeCredentialStatus {
  const headerMap = normalizedHeaders(headers);
  const type = scheme.type.toLowerCase();
  if (type === "http") {
    const authorization = headerMap.get("authorization");
    // RFC 7235 section 2.1: auth-scheme is an RFC 7230 token; a malformed declared or presented scheme never matches.
    // Validate the original strings first: Unicode case folding can turn a non-token (e.g. U+212A) into ASCII.
    const token = (value: string | undefined) => value !== undefined && regExpTest(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, value);
    const declared = ownField(scheme, "scheme");
    const httpScheme = token(declared) ? declared!.toLowerCase() : undefined;
    const parsed = authorization === undefined ? undefined : parseAuthorizationHeader(authorization);
    const matches = httpScheme !== undefined && token(parsed?.scheme) && parsed?.scheme.toLowerCase() === httpScheme
      && (parsed?.credentials.trim().length ?? 0) > 0;
    if (httpScheme === "bearer") {
      return {
        schemeId: scheme.id,
        satisfied: matches,
        credentialKind: "authorization.bearer",
        reason: matches ? "Authorization bearer token present." : "Missing Authorization bearer token."
      };
    }
    if (httpScheme === "basic") {
      return {
        schemeId: scheme.id,
        satisfied: matches,
        credentialKind: "authorization.basic",
        reason: matches ? "Authorization basic credential present." : "Missing Authorization basic credential."
      };
    }
    // Other schemes (Digest, custom tokens): only a header naming that same scheme, with credentials, satisfies it.
    return {
      schemeId: scheme.id,
      satisfied: httpScheme !== undefined && matches,
      credentialKind: "authorization",
      reason: matches ? "Authorization credential for the declared scheme present." : "Missing Authorization credential for the declared HTTP scheme."
    };
  }
  if (type === "oauth2" || type === "openidconnect") {
    const authorization = headerMap.get("authorization");
    return {
      schemeId: scheme.id,
      satisfied: authorization?.toLowerCase().startsWith("bearer ") === true,
      credentialKind: "authorization.bearer",
      reason: authorization === undefined ? "Missing OAuth bearer token." : "OAuth bearer token present."
    };
  }
  if (type === "apikey") {
    const location = scheme.in?.toLowerCase();
    if (location === "header") {
      const headerName = scheme.name?.toLowerCase();
      const present = headerName !== undefined && headerMap.has(headerName);
      return {
        schemeId: scheme.id,
        satisfied: present,
        credentialKind: "api_key.header",
        reason: present ? `API key header ${scheme.name} present.` : `Missing API key header ${scheme.name ?? "<unnamed>"}.`
      };
    }
    return {
      schemeId: scheme.id,
      satisfied: false,
      credentialKind: location !== undefined ? `api_key.${location}` : "api_key",
      reason: `API key location ${location ?? "<missing>"} is not verified by the header-only A2A client policy.`
    };
  }
  if (type === "mutualtls") {
    return {
      schemeId: scheme.id,
      satisfied: false,
      credentialKind: "mutual_tls",
      reason: "mTLS credentials are negotiated below the fetch header layer and are not visible to Omega client policy enforcement."
    };
  }
  return {
    schemeId: scheme.id,
    satisfied: false,
    reason: `Unsupported A2A auth scheme type ${scheme.type}.`
  };
}

function isUnsupportedA2AAuthScheme(scheme: A2AAgentCardSecurityScheme | undefined): boolean {
  if (scheme === undefined) {
    return true;
  }
  return !["http", "oauth2", "openidconnect", "apikey", "mutualtls"].includes(scheme.type.toLowerCase());
}

function requiredSchemeIds(requirements: readonly A2AAgentCardSecurityRequirement[]): Set<string> {
  return new Set(requirements.flatMap((requirement) => requirement.schemes.map((scheme) => scheme.schemeId)));
}

function smallestMissingRequirement(
  requirements: readonly A2AAgentCardSecurityRequirement[],
  satisfiedSchemeIds: ReadonlySet<string>
): string[] {
  const missing = requirements
    .map((requirement) => requirement.schemes.map((scheme) => scheme.schemeId).filter((schemeId) => !satisfiedSchemeIds.has(schemeId)))
    .filter((items) => items.length > 0)
    .sort((left, right) => left.length - right.length);
  return uniqueStrings(missing[0] ?? []);
}

function dedupeA2AAuthPolicyIssues(issues: readonly A2AAuthPolicyIssue[]): A2AAuthPolicyIssue[] {
  const seen = new Set<string>();
  const result: A2AAuthPolicyIssue[] = [];
  for (const issue of issues) {
    const key = `${issue.code}:${issue.schemeId ?? ""}:${issue.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(issue);
    }
  }
  return result;
}

function normalizedHeaders(headers: Record<string, string> | undefined): Map<string, string> {
  const result = new Map<string, string>();
  for (const [key, value] of Object.entries(headers ?? {})) {
    result.set(key.toLowerCase(), value);
  }
  return result;
}

function stringArray(value: JsonValue | undefined): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
  }
  if (isObject(value)) {
    return Object.keys(value).filter((key) => key.trim() !== "");
  }
  return [];
}

function uniqueStrings(values: readonly (string | undefined)[]): string[] {
  return [...new Set(values.filter((value): value is string => value !== undefined && value.trim() !== ""))];
}

function positiveIntegerOrDefault(value: number | undefined, fallback: number): number {
  return Number.isInteger(value) && value !== undefined && value > 0 ? value : fallback;
}

function nonNegativeIntegerOrDefault(value: number | undefined, fallback: number): number {
  return Number.isInteger(value) && value !== undefined && value >= 0 ? value : fallback;
}

function jwkExpiresAt(jwk: JsonObject): string | undefined {
  const expiresAt = optionalString(jwk.expiresAt);
  if (expiresAt !== undefined) {
    return expiresAt;
  }
  const exp = typeof jwk.exp === "number" ? jwk.exp : undefined;
  return exp !== undefined && Number.isFinite(exp) ? new Date(exp * 1000).toISOString() : undefined;
}

function firstString(values: readonly (string | undefined)[]): string | undefined {
  return values.find((value) => value !== undefined && value.trim() !== "");
}

function optionalString(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function arrayValue(value: JsonValue | undefined): JsonValue[] {
  return Array.isArray(value) ? value : [];
}

function objectValue(value: JsonValue | undefined): JsonObject | undefined {
  return isObject(value) ? value : undefined;
}

function isObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function compactJson(value: Record<string, JsonValue | undefined>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

/**
 * An A2A 1.0 card has no top-level `url`; it lists `supportedInterfaces`, each with a
 * `protocolBinding` and a `protocolVersion`. This client speaks A2A 0.3 JSON-RPC (`message/send`,
 * `kind`-tagged parts), so it takes a JSONRPC interface at protocol 0.3. A card that lists
 * interfaces but no such one is refused here, before anything is sent, instead of posting 0.3
 * requests to a 1.0 endpoint that would answer "method not found" or 404.
 */
function a2aLegacyInterfaceUrl(card: JsonObject): string | undefined {
  const interfaces = arrayValue(card.supportedInterfaces).map(objectValue).filter((value): value is JsonObject => value !== undefined);
  if (interfaces.length === 0) {
    return undefined;
  }
  const legacy = interfaces.find((entry) =>
    optionalString(entry.protocolBinding)?.toUpperCase() === "JSONRPC" &&
    (optionalString(entry.protocolVersion) ?? "").startsWith("0.3") &&
    optionalString(entry.url) !== undefined
  );
  if (legacy !== undefined) {
    return optionalString(legacy.url);
  }
  const listed = interfaces.map((entry) => `${optionalString(entry.protocolBinding) ?? "?"} ${optionalString(entry.protocolVersion) ?? "?"}`).join(", ");
  throw new A2AClientError(
    `The Agent Card lists no A2A 0.3 JSON-RPC interface (it lists ${listed}). This client speaks A2A 0.3: ` +
      "ask the agent to serve a 0.3 JSONRPC interface (in @a2a-js/sdk 1.x, legacyCompat), or set endpointUrl."
  );
}
