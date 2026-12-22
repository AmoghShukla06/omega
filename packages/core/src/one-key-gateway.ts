/**
 * @module one-key-gateway
 *
 * One Gateway API key for model calls (ONE-KEY, mock-first). The key is a Future AGI Gateway API key
 * (`sk-agentcc-...`, created on Gateway > API Keys), read from `AGENTCC_API_KEY` and from no other variable. With it set,
 * a `createProviderFromModel` call that passes no `apiKey`, for a vendor with no key of its own set, goes to the gateway's
 * OpenAI-compatible Chat Completions endpoint with that key, and the gateway calls the vendor. A vendor's own key always
 * wins, and with no key nothing changes. `oneKey: false` turns the route off; `oneKey: true` forces it.
 *
 * Model ids: the gateway's catalogue (`GET <base>/models`) is the authority, and Core never sends an id it made up.
 * - `futureagi:<catalogue-id>` sends the catalogue id exactly as written (`futureagi:google/gemini-2.5-flash` sends
 *   `google/gemini-2.5-flash`) and reads no catalogue.
 * - A `vendor:model` call the key routes on its own looks for `<vendor>/<model>` in the catalogue (`claude:` as
 *   `anthropic/`, `gemini:` as `google/`, `grok:` as `xai/`; see {@link oneKeyCatalogueCandidate}) and is sent only when
 *   that exact id is listed. Otherwise it throws `ONE_KEY_MODEL_NOT_IN_CATALOGUE` and sends nothing.
 * - `azure:` never goes through the gateway, forced or not: a deployment name is not a catalogue id. `bedrock:` goes only
 *   with `oneKey: true`: its own AWS keys can sit in shared profile files that no variable names.
 *
 * Refusals are typed and value-free, and carry a `code` to branch on: the key is checked before anything is sent
 * (`ONE_KEY_NOT_A_GATEWAY_KEY`), a catalogue read maps 401 `invalid_api_key` and 403 `key_scope_denied`
 * ({@link OneKeyGatewayError}), and a gateway refusal of a chat call carries its HTTP status, the gateway's `error.code`
 * and a retry class ({@link OneKeyGatewayRefusalError}). Core's provider retry and in-flight re-send never re-send a
 * no-retry code, and the one-key route never falls back to its vendor route.
 *
 * Each gateway attempt snapshots a validated key from the call's env (`options.env`, else `process.env`): it is
 * retained only for that attempt and its in-flight re-send, never in a provider id, error, log, retry callback or cache, which is keyed by the
 * base URL and a salted one-way fingerprint of the key. A key in `process.env` is a known credential value through the
 * credential-name env scan, exactly like a vendor key; one in `options.env` is added as a known value source when the
 * route is built; and a gateway error body that quotes the key is masked before anything reads it.
 */
import { createHmac, randomBytes } from "node:crypto";
import { VERTEX_CREDENTIAL_ENV_KEYS } from "./vertex-credentials.js";
import { maskKnownCredentialValues, maskKnownSecretSpellings, registerKnownSecretValuesSource, secretValueSpellings } from "./provider-secret-mask.js";
import { ModelProviderHttpError, modelRequestDispatchState, retryAfterMsFromHeaders } from "./model-provider-http-error.js";
import { parseGatewayAdmissionRefusal, type GatewayAdmissionRefusal } from "./gateway-admission-refusal.js";
import { DEFAULT_MODEL_MAX_RETRY_AFTER_MS } from "./model-retry.js";
import { ownField } from "./own-fields.js";
import { markCoreRefusal } from "./refusal-provenance.js";
import type { ModelProviderBillingSource } from "./types.js";
import { readOneKeyGatewayEvidence, carryOneKeyGatewayEvidence, startOneKeyGatewayAttempt, isOneKeyReplayForbidden, captureOneKeyGatewayEvidence, captureOneKeyGatewayDiagnosticMask, withOneKeyGatewayEvidence, oneKeyGatewayFailure, type OneKeyGatewayEvidence } from "./one-key-gateway-evidence.js";
import { OneKeyGatewayOutcomeUnknownError } from "./one-key-gateway-outcome.js";
export { OneKeyGatewayOutcomeUnknownError } from "./one-key-gateway-outcome.js";
export { readOneKeyGatewayEvidence, type OneKeyGatewayEvidence } from "./one-key-gateway-evidence.js";

type Env = Readonly<Record<string, string | undefined>>;

/** Keep the sent credential in the masker only during synchronous initial-header capture, even after env rotation. */
function captureGatewayAnswer(response: Response, key: string, final = false): OneKeyGatewayEvidence {
  const dispose = registerKnownSecretValuesSource(() => [key]);
  try {
    return captureOneKeyGatewayEvidence(response, final);
  } finally {
    dispose();
  }
}

/** The variable the one key is read from: a Future AGI Gateway API key, under the name the Future AGI console prints. */
export const ONE_KEY_ENV = "AGENTCC_API_KEY";

/**
 * The variable that replaces the gateway URL (the API root, ending `/v1`): https, or http only on a loopback host given
 * explicitly (`localhost`, `127.0.0.1`, `[::1]`), with no user name, password, query or fragment.
 */
export const ONE_KEY_GATEWAY_URL_ENV = "AGENTCC_BASE_URL";

/**
 * The hosted Future AGI gateway's OpenAI-compatible API root: requests go to `<url>/chat/completions` and the catalogue
 * is `<url>/models`. The official hosted URL, set by the main ruling recorded in LANE-CALL-ONEKEY-KEY-ENV-AND-BASE-r1
 * AMEND-1; `AGENTCC_BASE_URL` overrides it.
 */
export const DEFAULT_ONE_KEY_GATEWAY_URL: string = "https://gateway.futureagi.com/v1";

/** What {@link resolveOneKeyGateway} reports. It never holds the key; baseUrl is the validated API root (no user name, password, query or fragment). */
export interface OneKeyGatewayResolution {
  /** A gateway key is set and the gateway URL is usable, so a call with no key of its own goes through the gateway. */
  configured: boolean;
  /** The gateway API root calls go to when `configured`, else `undefined`. */
  baseUrl: string | undefined;
  /**
   * Why `configured` is false; absent when it is true. `key_not_set`: `AGENTCC_API_KEY` is unset or blank.
   * `not_a_gateway_key`: it fails the gateway prefix, visible-ASCII suffix or 16-character minimum check.
   * `base_url_refused`: `AGENTCC_BASE_URL` is set to a URL the route refuses.
   */
  reason?: "key_not_set" | "not_a_gateway_key" | "base_url_refused";
}

/**
 * Whether the one key routes calls in `env`, and where to. `configured` is true only when `AGENTCC_API_KEY` holds a
 * gateway key and the gateway URL is usable.
 *
 * `configured: false` does not always mean nothing happens. With a key that is not a gateway key, or a refused
 * `AGENTCC_BASE_URL`, `createProviderFromModel` throws (naming the variable, never echoing its value) for every call the
 * one key would route: a vendor the gateway serves, with no key of its own, no `apiKey` and no `oneKey: false`. It never
 * falls back to the vendor route, which has no key to send. A vendor's own key, an explicit `apiKey`, `oneKey: false`,
 * `azure:` and an unforced `bedrock:` call are not affected.
 */
export function resolveOneKeyGateway(env: Readonly<Record<string, string | undefined>>): OneKeyGatewayResolution {
  const key = readKeyState(env);
  if (key.state === "unset") return { configured: false, baseUrl: undefined, reason: "key_not_set" };
  if (key.state === "not-a-gateway-key") return { configured: false, baseUrl: undefined, reason: "not_a_gateway_key" };
  const baseUrl = gatewayBaseUrl(env);
  return baseUrl === undefined ? { configured: false, baseUrl: undefined, reason: "base_url_refused" } : { configured: true, baseUrl };
}

/** The `code` of every typed one-key error; shared with Studio, frozen at runtime. */
export const ONE_KEY_ERROR_CODES = Object.freeze([
  "ONE_KEY_NOT_A_GATEWAY_KEY",
  "ONE_KEY_INVALID",
  "ONE_KEY_SCOPE_DENIED",
  "ONE_KEY_MODEL_NOT_IN_CATALOGUE",
  "ONE_KEY_CATALOGUE_UNAVAILABLE",
  "ONE_KEY_GATEWAY_REFUSED"
] as const);
export type OneKeyErrorCode = (typeof ONE_KEY_ERROR_CODES)[number];

/**
 * How Core's provider retry and in-flight re-send treat a refusal. `no-retry`: neither re-sends it.
 * `retry-after`: sent again after the gateway's `Retry-After`; spend velocity additionally requires the filled-window metadata.
 * `backoff`: sent again with the default backoff. `conditional-in-flight`: sent again once, after `Retry-After`, only
 * when the gateway says the shortfall is a reservation still in flight. `retryable-fails-closed`: sent again with the
 * default backoff, and when the retries run out the call fails; the one-key route never falls back to its vendor route.
 */
export type OneKeyRetryClass = "no-retry" | "retry-after" | "backoff" | "conditional-in-flight" | "retryable-fails-closed";

/** The `error.metadata.reason` values of the gateway's 401 `invalid_api_key` that an error carries; any other is dropped. */
export const ONE_KEY_AUTH_REASONS = Object.freeze(["missing_api_key", "future_agi_api_key", "not_a_gateway_key", "unknown_api_key"] as const);
export type OneKeyAuthReason = (typeof ONE_KEY_AUTH_REASONS)[number];

const AUTH_REASONS: ReadonlySet<string> = new Set(ONE_KEY_AUTH_REASONS);

/** The prefix every Future AGI Gateway API key starts with. */
const GATEWAY_KEY_PREFIX = "sk-agentcc-";

/** What each typed error says. None holds a key, a URL override or a response body. */
export const ONE_KEY_MESSAGES: Readonly<Record<OneKeyErrorCode, string>> = Object.freeze({
  ONE_KEY_NOT_A_GATEWAY_KEY: `${ONE_KEY_ENV} is set but is not a gateway key. Gateway keys start with ${GATEWAY_KEY_PREFIX} and are created on Gateway > API Keys.`,
  ONE_KEY_INVALID: "The gateway did not accept this key. Check it on Gateway > API Keys.",
  ONE_KEY_SCOPE_DENIED: "This is an EE agent key; use a Gateway API key.",
  ONE_KEY_MODEL_NOT_IN_CATALOGUE: "This model is not in the gateway catalogue for this key. Use futureagi:<catalogue-id> with an id listed by GET /v1/models.",
  ONE_KEY_CATALOGUE_UNAVAILABLE: "The gateway model catalogue could not be read.",
  ONE_KEY_GATEWAY_REFUSED: "The gateway refused this request."
});

/** What {@link OneKeyGatewayError} is built from. */
export interface OneKeyGatewayErrorInit {
  readonly code: Exclude<OneKeyErrorCode, "ONE_KEY_GATEWAY_REFUSED">;
  /** The HTTP status of the gateway answer behind the error, when there was one. */
  readonly status?: number | undefined;
  /** The gateway's `error.code`, when it sent one Core maps. */
  readonly gatewayCode?: string | undefined;
  readonly reason?: OneKeyAuthReason | undefined;
  /** For `ONE_KEY_MODEL_NOT_IN_CATALOGUE`: the model spec, and the catalogue id Core looked for. */
  readonly spec?: string | undefined;
  readonly candidate?: string | undefined;
  /** Public catalogue header diagnostics only; never registered as chat-dispatch authority. */
  readonly gatewayEvidence?: OneKeyGatewayEvidence | undefined;
}

/**
 * A refusal Core raises itself, before or instead of a chat call: the key is not a gateway key, the catalogue answered
 * 401 `invalid_api_key` or 403 `key_scope_denied` or could not be read, or the model is not in it. Nothing was sent to a
 * model, and Core never sends the call again (`replaySafe: false`).
 */
export class OneKeyGatewayError extends Error {
  readonly name = "OneKeyGatewayError";
  readonly code: Exclude<OneKeyErrorCode, "ONE_KEY_GATEWAY_REFUSED">;
  readonly status: number | undefined;
  readonly gatewayCode: string | undefined;
  readonly reason: OneKeyAuthReason | undefined;
  readonly spec: string | undefined;
  readonly candidate: string | undefined;
  readonly retry: OneKeyRetryClass = "no-retry";
  /** The retry layers read this: nothing here is sent again. */
  readonly replaySafe = false as const;
  declare readonly gatewayEvidence?: OneKeyGatewayEvidence;

  constructor(init: OneKeyGatewayErrorInit) {
    super(
      init.code === "ONE_KEY_MODEL_NOT_IN_CATALOGUE"
        ? `${ONE_KEY_MESSAGES[init.code]} Spec '${init.spec ?? ""}': the catalogue does not list '${init.candidate ?? ""}'.`
        : ONE_KEY_MESSAGES[init.code]
    );
    this.code = init.code;
    this.status = ownField(init, "status");
    this.gatewayCode = init.gatewayCode;
    this.reason = init.reason;
    this.spec = init.spec;
    this.candidate = init.candidate;
    // Preserve the public r6d header snapshot, but do NOT register a catalogue error in the
    // private chat-evidence map. Admission policy and chat-dispatch provenance are distinct.
    if (init.gatewayEvidence !== undefined) Object.defineProperty(this, "gatewayEvidence", {
      value: Object.freeze({ ...init.gatewayEvidence }), enumerable: true
    });
  }
}

/** What {@link OneKeyGatewayRefusalError} is built from. */
export interface OneKeyGatewayRefusalInit {
  readonly providerId: string;
  readonly status: number;
  readonly gatewayCode: string;
  readonly code: "ONE_KEY_INVALID" | "ONE_KEY_SCOPE_DENIED" | "ONE_KEY_GATEWAY_REFUSED";
  readonly retry: OneKeyRetryClass;
  readonly reason?: OneKeyAuthReason | undefined;
  readonly retryAfterMs?: number | undefined;
  readonly admissionRefusal?: GatewayAdmissionRefusal | undefined;
  readonly gatewayEvidence?: OneKeyGatewayEvidence | undefined;
  /** True when Core already sent the call again once (the in-flight re-send): what came back is final. */
  readonly final?: boolean | undefined;
}

/**
 * The gateway's refusal of a chat call, mapped by its `error.code` (never by `error.type`). A
 * {@link ModelProviderHttpError}, so `status`, `retryAfterMs` and a gateway admission refusal read as on every other
 * route. `retry` is the declared class, not permission to resend. `no-retry`, `conditional-in-flight`, final answers,
 * and captured true/unknown dispatch carry `replaySafe: false`. Other classes still require captured non-dispatch
 * before the gateway transport's retry or failover layers can send again.
 */
export class OneKeyGatewayRefusalError extends ModelProviderHttpError {
  readonly name = "OneKeyGatewayRefusalError";
  readonly code: "ONE_KEY_INVALID" | "ONE_KEY_SCOPE_DENIED" | "ONE_KEY_GATEWAY_REFUSED";
  readonly gatewayCode: string;
  readonly retry: OneKeyRetryClass;
  readonly reason: OneKeyAuthReason | undefined;
  declare readonly replaySafe?: false;

  constructor(init: OneKeyGatewayRefusalInit) {
    super(
      init.code === "ONE_KEY_GATEWAY_REFUSED"
        ? `${ONE_KEY_MESSAGES[init.code]} (${init.status} ${init.gatewayCode} for '${init.providerId}')${init.gatewayCode === "gateway_timeout" && init.retry === "no-retry" ? "; check whether it was applied before retrying." : init.gatewayCode === "managed_spend_velocity" && init.retry === "retry-after" ? "; retry later on the same billing source." : ""}`
        : ONE_KEY_MESSAGES[init.code],
      init.status,
      init.retryAfterMs,
      undefined,
      init.admissionRefusal,
      init.gatewayEvidence
    );
    this.code = init.code;
    this.gatewayCode = init.gatewayCode;
    this.retry = init.retry;
    this.reason = init.reason;
    // The retry label describes the refusal; only captured non-dispatch can authorize a resend.
    if (init.final === true || init.retry === "no-retry" || init.retry === "conditional-in-flight"
      || (init.gatewayEvidence !== undefined && init.gatewayEvidence.dispatched !== false)) this.replaySafe = false;
  }
}

/** Untyped one-key HTTP failure. False headers also release replay after a failed body read. */
class OneKeyGatewayNoCodeError extends ModelProviderHttpError {
  readonly name = "OneKeyGatewayNoCodeError";
  // No gateway code was supplied: retain replay metadata without inventing a typed refusal code.
  readonly retry: "backoff" | "no-retry";

  constructor(status: number, retryAfterMs: number | undefined, readonly replaySafe: boolean, gatewayEvidence: OneKeyGatewayEvidence, maskedBody: string, providerId: string, generic = false) {
    super(
      replaySafe || generic
        ? `Model provider ${providerId} failed: ${status} ${maskedBody}${replaySafe ? "" : "; check whether it was applied before retrying."}`
        : `The gateway request failed (${status}); check whether it was applied before retrying.`,
      status,
      retryAfterMs,
      undefined,
      undefined,
      gatewayEvidence
    );
    this.retry = replaySafe ? "backoff" : "no-retry";
  }
}

/**
 * Whether a one-key error forbids cross-provider failover. The code's declared policy, not the received status,
 * decides; a spend-velocity refusal also vetoes when its metadata/header condition made it no-retry.
 * No-code HTTP failures veto when their header-only replay decision is terminal.
 * Every key/catalogue/model error is terminal too. Same-provider retries are separate; retryable refusals may
 * use a provider list explicitly supplied by the caller, never an implicit credential or provider chain.
 * The context-free form retains its error-only classification. Dispatch decisions must supply billing:
 * spend velocity permits only managed-to-managed, never caller or unknown (including an absent target).
 */
export function isOneKeyFailoverForbidden(
  error: unknown,
  billing?: { readonly from: ModelProviderBillingSource | undefined; readonly to: ModelProviderBillingSource | undefined }
): boolean {
  const dispatched = modelRequestDispatchState(error, true);
  return isOneKeyReplayForbidden(error) || dispatched === true || dispatched === "unknown"
    || error instanceof OneKeyGatewayError
    || error instanceof OneKeyGatewayOutcomeUnknownError
    || (error instanceof OneKeyGatewayNoCodeError && !error.replaySafe)
    || (error instanceof OneKeyGatewayRefusalError && (
      FAILOVER_FORBIDDEN_GATEWAY_CODES.has(error.gatewayCode)
      || ((error.gatewayCode === "managed_spend_velocity" || error.gatewayCode === "gateway_timeout") && error.retry === "no-retry")
      || (error.gatewayCode === "managed_spend_velocity" && billing !== undefined && (billing.from !== "managed" || billing.to !== "managed"))
    ));
}

/**
 * The gateway's chat refusals, by the received (status, error.code) tuple and Core's retry class.
 * An unknown code or mismatched tuple is untyped and cannot be automatically replayed.
 */
interface ChatRefusalRule {
  readonly status: number;
  readonly code: OneKeyGatewayRefusalInit["code"];
  readonly retry: OneKeyRetryClass;
}

/**
 * Current gateway error.code -> documented status and retry policy (chat and the two catalogue auth codes).
 * Conditional policies describe eligibility, not permission to retry every instance: in-flight credits require
 * both metadata fields; spend velocity requires filled-window metadata and positive Retry-After.
 * gateway_timeout never authorizes automatic replay. The shared wire code does not prove that work
 * was unapplied; the response-header replay exception is limited to answers without a code.
 */
export const ONE_KEY_REFUSAL_CODES = Object.freeze({
  invalid_api_key: Object.freeze({ status: 401, retry: "no-retry" as const }),
  key_scope_denied: Object.freeze({ status: 403, retry: "no-retry" as const }),
  permission_denied: Object.freeze({ status: 403, retry: "no-retry" as const }),
  future_agi_credits_off: Object.freeze({ status: 403, retry: "no-retry" as const }),
  managed_credits_exhausted: Object.freeze({ status: 402, retry: "no-retry" as const }),
  managed_credits_insufficient: Object.freeze({ status: 402, retry: "conditional-in-flight" as const }),
  agent_budget_exhausted: Object.freeze({ status: 402, retry: "no-retry" as const }),
  budget_exceeded: Object.freeze({ status: 429, retry: "no-retry" as const }),
  org_budget_exceeded: Object.freeze({ status: 429, retry: "no-retry" as const }),
  managed_spend_velocity: Object.freeze({ status: 429, retry: "retry-after" as const }),
  rate_limit_exceeded: Object.freeze({ status: 429, retry: "backoff" as const }),
  managed_billing_unavailable: Object.freeze({ status: 503, retry: "retryable-fails-closed" as const }),
  // Gateway contracts r2 and r3 current rows. Further contract rows extend this table and its derived consumers.
  agent_call_cap_exceeded: Object.freeze({ status: 402, retry: "no-retry" as const }),
  call_cap_unenforceable: Object.freeze({ status: 402, retry: "no-retry" as const }),
  agent_run_stopped: Object.freeze({ status: 402, retry: "no-retry" as const }),
  budget_state_unavailable: Object.freeze({ status: 503, retry: "backoff" as const }),
  managed_spend_paused: Object.freeze({ status: 402, retry: "no-retry" as const }),
  payment_required: Object.freeze({ status: 402, retry: "no-retry" as const }),
  budget_throttled: Object.freeze({ status: 429, retry: "retry-after" as const }),
  key_list_not_loaded: Object.freeze({ status: 503, retry: "backoff" as const }),
  model_not_permitted: Object.freeze({ status: 403, retry: "no-retry" as const }),
  managed_router_unbounded: Object.freeze({ status: 403, retry: "no-retry" as const }),
  unsupported_field_for_managed: Object.freeze({ status: 400, retry: "no-retry" as const }),
  unsupported_routing_field: Object.freeze({ status: 400, retry: "no-retry" as const }),
  agent_key_budget_exhausted: Object.freeze({ status: 402, retry: "no-retry" as const }),
  token_rate_limit_exceeded: Object.freeze({ status: 429, retry: "backoff" as const }),
  usage_paused: Object.freeze({ status: 429, retry: "no-retry" as const }),
  quota_exceeded: Object.freeze({ status: 429, retry: "no-retry" as const }),
  usage_unavailable: Object.freeze({ status: 400, retry: "no-retry" as const }),
  provider_busy: Object.freeze({ status: 503, retry: "retry-after" as const }),
  idempotency_in_progress: Object.freeze({ status: 409, retry: "retry-after" as const }),
  idempotency_key_reused: Object.freeze({ status: 422, retry: "no-retry" as const }),
  managed_models_disabled: Object.freeze({ status: 404, retry: "no-retry" as const }),
  deferred_run_unavailable: Object.freeze({ status: 400, retry: "no-retry" as const }),
  model_not_found: Object.freeze({ status: 404, retry: "no-retry" as const }),
  gateway_timeout: Object.freeze({ status: 504, retry: "no-retry" as const }),
  model_expired: Object.freeze({ status: 410, retry: "no-retry" as const }),
  no_provider_matches: Object.freeze({ status: 404, retry: "no-retry" as const }),
  provider_preference_unavailable: Object.freeze({ status: 400, retry: "no-retry" as const }),
  model_ambiguous: Object.freeze({ status: 400, retry: "no-retry" as const }),
  no_auto_candidate: Object.freeze({ status: 400, retry: "no-retry" as const }),
  omega_default_unroutable: Object.freeze({ status: 400, retry: "no-retry" as const }),
  route_hint_unsupported: Object.freeze({ status: 400, retry: "no-retry" as const }),
  routing_field_not_yet_supported: Object.freeze({ status: 400, retry: "no-retry" as const }),
  invalid_provider_preference: Object.freeze({ status: 400, retry: "no-retry" as const }),
  invalid_routing_field: Object.freeze({ status: 400, retry: "no-retry" as const }),
  extra_body_conflict: Object.freeze({ status: 400, retry: "no-retry" as const }),
  invalid_extra_body: Object.freeze({ status: 400, retry: "no-retry" as const }),
  provider_not_found: Object.freeze({ status: 404, retry: "no-retry" as const }),
  // Gateway contract r4 additions; all forbid retry and cross-provider failover.
  managed_model_unpriced: Object.freeze({ status: 403, retry: "no-retry" as const }),
  managed_model_ambiguous: Object.freeze({ status: 400, retry: "no-retry" as const }),
  managed_resource_unsupported: Object.freeze({ status: 400, retry: "no-retry" as const })
});

// One source of status/retry truth: the internal mapping is derived from the public frozen contract.
const CHAT_REFUSALS: ReadonlyMap<string, ChatRefusalRule> = new Map<string, ChatRefusalRule>(
  Object.entries(ONE_KEY_REFUSAL_CODES).map(([gatewayCode, rule]): [string, ChatRefusalRule] => [gatewayCode, {
    ...rule,
    code: gatewayCode === "invalid_api_key" ? "ONE_KEY_INVALID" : gatewayCode === "key_scope_denied" ? "ONE_KEY_SCOPE_DENIED" : "ONE_KEY_GATEWAY_REFUSED"
  }])
);

// Derive terminal codes from the same frozen contract consumers read. New no-retry rows cannot miss the veto.
// Preserve the existing stricter in-flight and billing policies even though they permit same-provider retries.
const FAILOVER_FORBIDDEN_GATEWAY_CODES: ReadonlySet<string> = new Set(
  Object.entries(ONE_KEY_REFUSAL_CODES)
    .filter(([, rule]) => rule.retry === "no-retry" || rule.retry === "conditional-in-flight" || rule.retry === "retryable-fails-closed")
    .map(([code]) => code)
);

/** The wait before the in-flight re-send when the gateway names none (it sends `Retry-After: 2`). */
const IN_FLIGHT_DEFAULT_WAIT_MS = 2_000;

/** `vendor:` prefixes the catalogue lists under another vendor name. Core-side lookups keep the spec's own prefix. */
const GATEWAY_VENDOR_ALIASES: Readonly<Record<string, string>> = Object.freeze({ claude: "anthropic", gemini: "google", grok: "xai" });

/**
 * The catalogue id a `vendor:model` call looks for: `<vendor>/<model>`, with the vendor lower-cased and an alias prefix
 * under its vendor's name (`claude:` as `anthropic/`, `gemini:` as `google/`, `grok:` as `xai/`). It is only a lookup
 * key: the call is sent only when the catalogue lists exactly this id.
 */
export function oneKeyCatalogueCandidate(vendor: string, model: string): string {
  const id = vendor.toLowerCase();
  return `${Object.hasOwn(GATEWAY_VENDOR_ALIASES, id) ? GATEWAY_VENDOR_ALIASES[id]! : id}/${model}`;
}

/**
 * The variables the routes outside `models.ts`'s own tables read a vendor's credential from, each list copied from the
 * read itself: `azure:` (azure-openai-provider.ts), `bedrock:` (bedrock-provider.ts and the AWS chain in
 * aws-credentials.ts), `vertex:` and `vertex-anthropic:` (vertex-credentials.ts), `cohere:` (its key, then the Cohere
 * SDK's), `sap-ai-core:` and `watsonx:` (Omega's name, then langchain-ibm's `WATSONX_APIKEY`). One of them set means the
 * vendor's own credential is configured, and its route wins. `ollama:` has no row: a local endpoint never goes through
 * the gateway. The one-key tests hold every row to those reads, not to `NATIVE_PROTOCOL_VENDOR_INFO`, whose `requiredEnv`
 * names only the first watsonx variable.
 */
export const ONE_KEY_OWN_ROUTE_KEY_ENV: Readonly<Record<string, readonly string[]>> = Object.freeze({
  azure: Object.freeze(["AZURE_OPENAI_API_KEY"]),
  bedrock: Object.freeze([
    "AWS_BEARER_TOKEN_BEDROCK",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_PROFILE",
    "AWS_SHARED_CREDENTIALS_FILE",
    "AWS_CONFIG_FILE"
  ]),
  vertex: VERTEX_CREDENTIAL_ENV_KEYS,
  "vertex-anthropic": VERTEX_CREDENTIAL_ENV_KEYS,
  cohere: Object.freeze(["COHERE_API_KEY", "CO_API_KEY"]),
  "sap-ai-core": Object.freeze(["AICORE_SERVICE_KEY"]),
  watsonx: Object.freeze(["WATSONX_AI_APIKEY", "WATSONX_APIKEY"])
});

/**
 * `vendor:` prefixes the gateway serves only with `oneKey: true`. `bedrock:`: when no variable is set, the AWS chain
 * signs with the static keys of a profile in the shared files (`~/.aws/credentials`, `~/.aws/config`), which no env
 * check can see. So without `oneKey: true` a Bedrock call keeps its own route, and the user's own AWS account pays for
 * it. This is fail-closed, and nothing reads a file when a provider is built.
 */
const ONE_KEY_FORCED_ONLY_VENDORS: ReadonlySet<string> = new Set(["bedrock"]);

/**
 * `vendor:` prefixes that never go through the gateway on their own or with `oneKey: true`. `azure:` names a deployment,
 * which is not a public catalogue id; a managed Azure-backed model is called as `futureagi:<catalogue-id>`.
 */
const ONE_KEY_NEVER_VENDORS: ReadonlySet<string> = new Set(["azure"]);

/** The spec prefix that always goes through the gateway, with the catalogue id after it sent as written. */
const EXPLICIT_VENDOR = "futureagi";

/** The longest catalogue id Core sends or keeps from a catalogue. */
const MAX_CATALOGUE_ID_LENGTH = 256;

/** At most this many catalogue rows are read. */
const MAX_CATALOGUE_ROWS = 50_000;

/** Whether `url` (a base URL) points at this machine. A URL that does not parse, such as a template, is not. */
export function isLoopbackBaseUrl(url: string): boolean {
  try {
    return isLoopbackHost(new URL(url.trim()).hostname);
  } catch {
    return false;
  }
}

/** Any host on this machine: what keeps a local endpoint (`ollama:`, a loopback catalog route) off the gateway. */
function isLoopbackHost(hostname: string): boolean {
  const host = (hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname).toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "0.0.0.0") return true;
  const parts = host.split(".");
  return parts.length === 4 && parts[0] === "127" && parts.every((part) => part.length > 0 && part.length <= 3 && [...part].every((char) => char >= "0" && char <= "9"));
}

/** The only hosts the gateway key may be sent to over plain http: the three loopback names, given explicitly. */
function isGatewayLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

/** What `createProviderFromModel` passes to {@link oneKeyGatewayRoute}. */
export interface OneKeyRouteOptions {
  readonly apiKey?: string;
  readonly env?: Record<string, string | undefined>;
  readonly oneKey?: boolean;
}

/**
 * Whether, and how, the one in-flight re-send may happen: `false` when the call's retry is off (`retry: false` or
 * `OMEGA_MODEL_RETRY=off`), else the call's own retry `sleep` and `maxRetryAfterMs`.
 */
export type OneKeyInFlightRetry = false | { readonly sleep?: (ms: number) => Promise<void>; readonly maxRetryAfterMs?: number };

/** The gateway leg {@link oneKeyGatewayRoute} chose. It holds no key: `token` reads it for each request. */
export interface OneKeyGatewayRoute {
  /** The lower-case `vendor:` prefix of the spec (`claude` stays `claude`, `futureagi` for the explicit form), for Core-side lookups. */
  readonly vendor: string;
  /** The model part of the spec, as written. */
  readonly model: string;
  /** The model id sent on the wire: the catalogue id as written, or the candidate a catalogue read must list. */
  readonly gatewayModel: string;
  /** True when `gatewayModel` must be listed by the catalogue before the call is sent (every form but `futureagi:`). */
  readonly catalogue: boolean;
  /** The gateway API root. */
  readonly baseUrl: string;
  /** The one key, read from the call's env when a request is sent. */
  readonly token: () => string;
  /** `base` with the catalogue check, the refusal mapping and error-body masking of this route (see {@link oneKeyGatewayFetch}). */
  readonly fetch: (base: typeof fetch, retry: OneKeyInFlightRetry) => typeof fetch;
}

/**
 * The gateway leg for `modelSpec`, or `undefined` when the call keeps its vendor route.
 *
 * `futureagi:<catalogue-id>` always goes through the gateway, with the id checked (non-empty, no whitespace or control
 * characters, at most 256 characters) and sent as written; `oneKey: false` or an `apiKey` with it throws `TypeError`.
 *
 * Any other spec keeps its vendor route for `oneKey: false`, an explicit `apiKey`, no key set, a vendor the gateway does
 * not serve (`vendorKeyEnv` returns `undefined`), `azure:`, a forced-only vendor (`bedrock:`) without `oneKey: true`, or
 * the vendor's own key set (one of the variables `vendorKeyEnv` names is non-empty). `oneKey: true` skips the forced-only
 * and own-key checks and throws instead of returning `undefined` for the other cases. Only after all of these does a key
 * that is not a gateway key throw `ONE_KEY_NOT_A_GATEWAY_KEY`, and a refused `AGENTCC_BASE_URL` throw: so both throw only
 * for a call the one key would route. The spec is read as `buildProviderFromModel` reads it (a bare model means OpenAI);
 * an empty model returns `undefined` so the caller's own error is thrown.
 */
export function oneKeyGatewayRoute(
  modelSpec: string,
  options: OneKeyRouteOptions,
  vendorKeyEnv: (vendor: string) => readonly string[] | undefined
): OneKeyGatewayRoute | undefined {
  const sep = modelSpec.indexOf(":");
  const vendor = (sep > 0 ? modelSpec.slice(0, sep) : "openai").toLowerCase();
  const model = sep > 0 ? modelSpec.slice(sep + 1) : modelSpec;
  if (model.length === 0) return undefined;
  const env: Env = options.env ?? (typeof process !== "undefined" ? process.env : {});
  if (vendor === EXPLICIT_VENDOR) return explicitRoute(modelSpec, model, options, env);
  if (options.oneKey === false) return undefined;
  const forced = options.oneKey === true;
  // The caller's own apiKey only: one only Object.prototype holds never takes the call off the gateway route.
  if (ownField(options, "apiKey") !== undefined) {
    if (forced) {
      throw new TypeError("createProviderFromModel: oneKey: true sends the call with the gateway key, so apiKey cannot apply. Pass one of them.");
    }
    return undefined;
  }
  const key = readKeyState(env);
  if (key.state === "unset") {
    if (forced) throw markCoreRefusal(new Error(`createProviderFromModel: oneKey: true needs a Gateway API key: set ${ONE_KEY_ENV}.`), "setup");
    return undefined;
  }
  const keyEnv = vendorKeyEnv(vendor);
  if (keyEnv === undefined) {
    if (forced) throw new TypeError(`createProviderFromModel: '${vendor}:' has no gateway route, so oneKey: true cannot apply.`);
    return undefined;
  }
  if (ONE_KEY_NEVER_VENDORS.has(vendor)) {
    if (forced) {
      throw new TypeError(
        `createProviderFromModel: '${vendor}:' names a deployment, not a gateway catalogue id, so oneKey: true cannot apply. Use ${EXPLICIT_VENDOR}:<catalogue-id>.`
      );
    }
    return undefined;
  }
  if (!forced && ONE_KEY_FORCED_ONLY_VENDORS.has(vendor)) return undefined;
  if (!forced && keyEnv.some((name) => isSet(env[name]))) return undefined;
  if (key.state === "not-a-gateway-key") throw markCoreRefusal(new OneKeyGatewayError({ code: "ONE_KEY_NOT_A_GATEWAY_KEY" }), "setup");
  const baseUrl = requireGatewayBaseUrl(env);
  return gatewayRoute(modelSpec, vendor, model, oneKeyCatalogueCandidate(vendor, model), true, baseUrl, env);
}

/** The `futureagi:<catalogue-id>` leg: the id as written, no catalogue read, no vendor rule. */
function explicitRoute(modelSpec: string, id: string, options: OneKeyRouteOptions, env: Env): OneKeyGatewayRoute {
  if (options.oneKey === false) {
    throw new TypeError(`createProviderFromModel: '${EXPLICIT_VENDOR}:' always goes through the gateway, so oneKey: false cannot apply.`);
  }
  if (ownField(options, "apiKey") !== undefined) {
    throw new TypeError(`createProviderFromModel: '${EXPLICIT_VENDOR}:' sends the call with the gateway key in ${ONE_KEY_ENV}, so apiKey cannot apply.`);
  }
  if (id.length > MAX_CATALOGUE_ID_LENGTH || /[\s\p{Cc}]/u.test(id)) {
    throw new TypeError(
      `createProviderFromModel: '${EXPLICIT_VENDOR}:' takes a gateway catalogue id (an id listed by GET /v1/models) with no whitespace or control characters, at most ${MAX_CATALOGUE_ID_LENGTH} characters.`
    );
  }
  const key = readKeyState(env);
  if (key.state === "unset") throw markCoreRefusal(new Error(`createProviderFromModel: '${EXPLICIT_VENDOR}:' needs a Gateway API key: set ${ONE_KEY_ENV}.`), "setup");
  if (key.state === "not-a-gateway-key") throw markCoreRefusal(new OneKeyGatewayError({ code: "ONE_KEY_NOT_A_GATEWAY_KEY" }), "setup");
  return gatewayRoute(modelSpec, EXPLICIT_VENDOR, id, id, false, requireGatewayBaseUrl(env), env);
}

function gatewayRoute(
  modelSpec: string,
  vendor: string,
  model: string,
  gatewayModel: string,
  catalogue: boolean,
  baseUrl: string,
  env: Env
): OneKeyGatewayRoute {
  watchOneKeyEnv(env);
  return {
    vendor,
    model,
    gatewayModel,
    catalogue,
    baseUrl,
    token: () => readOneKey(env),
    fetch: (base, retry) => oneKeyGatewayFetch(base, { modelSpec, gatewayModel, catalogue, baseUrl, env, retry })
  };
}

function isSet(value: string | undefined): value is string {
  return value !== undefined && value !== "";
}

type KeyState = { readonly state: "unset" } | { readonly state: "not-a-gateway-key" } | { readonly state: "key"; readonly key: string };

/** The trimmed key: gateway prefix, a visible-ASCII suffix, and at least 16 characters (the source-mask floor). */
function readKeyState(env: Env): KeyState {
  const raw = env[ONE_KEY_ENV];
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value === "") return { state: "unset" };
  return value.length >= 16 && /^sk-agentcc-[\x21-\x7E]+$/.test(value) ? { state: "key", key: value } : { state: "not-a-gateway-key" };
}

/** The gateway key for a request about to be sent; throws, sending nothing, when it is gone or is not a gateway key. */
function readOneKey(env: Env): string {
  const key = readKeyState(env);
  if (key.state === "key") return key.key;
  if (key.state === "not-a-gateway-key") throw markCoreRefusal(new OneKeyGatewayError({ code: "ONE_KEY_NOT_A_GATEWAY_KEY" }), "setup"); // core's key refusal
  throw markCoreRefusal(new Error(`The gateway key is no longer set: set ${ONE_KEY_ENV} and send the request again.`), "setup");
}

/** The gateway API root for `env` without trailing slashes, or `undefined` for an override the route refuses. */
function gatewayBaseUrl(env: Env): string | undefined {
  const override = env[ONE_KEY_GATEWAY_URL_ENV]?.trim();
  let root = override === undefined || override === "" ? DEFAULT_ONE_KEY_GATEWAY_URL : override;
  // A bare `?` or `#` parses to an empty query or fragment, which the checks below cannot see, yet `<root>/chat/completions`
  // would then put the path in the query or drop it: refuse either character anywhere.
  if (root.includes("?") || root.includes("#")) return undefined;
  let url: URL;
  try {
    url = new URL(root);
  } catch {
    return undefined;
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") return undefined;
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isGatewayLoopbackHost(url.hostname))) return undefined;
  while (root.endsWith("/")) root = root.slice(0, -1);
  return root;
}

function requireGatewayBaseUrl(env: Env): string {
  const baseUrl = gatewayBaseUrl(env);
  if (baseUrl === undefined) {
    throw new Error(
      `createProviderFromModel: ${ONE_KEY_GATEWAY_URL_ENV} must be an https URL (http only on localhost, 127.0.0.1 or [::1]) with no user name, password, query or fragment.`
    );
  }
  return baseUrl;
}

/** The one key as the env holds it, and trimmed when that differs: every spelling a gateway answer could quote. */
function oneKeyValuesOf(env: Env): string[] {
  const raw = env[ONE_KEY_ENV];
  if (typeof raw !== "string") return [];
  const trimmed = raw.trim();
  if (trimmed === "") return [];
  return trimmed === raw ? [raw] : [trimmed, raw];
}

// The envs gateway providers read the one key from, each read again whenever a request is masked. Weak, so an env
// object a session dropped is not kept alive by this module.
const watchedEnvs = new Set<WeakRef<Env>>();
const watched = new WeakSet<Env>();

/** The one key of every watched env, as it is now: a known-credential source for the provider masks. */
function oneKeyValuesNow(): string[] {
  const values: string[] = [];
  for (const ref of watchedEnvs) {
    const env = ref.deref();
    if (env === undefined) {
      watchedEnvs.delete(ref);
      continue;
    }
    values.push(...oneKeyValuesOf(env));
  }
  return values;
}

function watchOneKeyEnv(env: Env): void {
  // The source registry is a Set, so this one function is held once; adding it on each build also restores it after
  // `resetKnownSecretValuesSourcesForTests`.
  registerKnownSecretValuesSource(oneKeyValuesNow);
  if (watched.has(env)) return;
  watched.add(env);
  watchedEnvs.add(new WeakRef(env));
}

/** How long a catalogue read is reused for the same gateway and key. */
export const ONE_KEY_CATALOGUE_TTL_MS = 300_000;

/** At most this many catalogues (gateway and key pairs) are kept; the oldest goes first. */
const CATALOGUE_CACHE_MAX_ENTRIES = 16;

const CATALOGUE_NEGATIVE_TTL_MIN_MS = 1_000;
const CATALOGUE_NEGATIVE_TTL_DEFAULT_MS = 1_500;
const CATALOGUE_NEGATIVE_TTL_MAX_MS = 2_000;
// A throttled (429) or timed-out (408) catalogue read is retried up to twice with jittered backoff (a herd's
// throttled /models must not fail the model call). A 5xx or transport failure stays one GET /models (the FIX4d retention
// contract); single-flight coalescing, stale-while-revalidate and the bounded negative cache protect the gateway under load.
const CATALOGUE_MAX_RETRIES = 2;
const CATALOGUE_RETRY_BASE_MS = 20;

// The cache key holds the base URL and an HMAC of the key under a salt drawn once per process: never the key, and
// nothing that could be checked against a guessed key outside this process.
const FINGERPRINT_SALT = randomBytes(32);
const catalogues = new Map<string, { readonly ids: ReadonlySet<string>; readonly expiresAt: number }>();
const catalogueInFlight = new Map<string, Promise<ReadonlySet<string>>>();
const catalogueNegativeCache = new Map<string, { readonly error: Error; readonly expiresAt: number }>();

/** Empties the catalogue cache, so a test that counts catalogue reads does not see an earlier test's read. */
export function resetOneKeyCatalogueCacheForTests(): void {
  catalogues.clear();
  catalogueInFlight.clear();
  catalogueNegativeCache.clear();
}

function catalogueCacheKey(baseUrl: string, key: string): string {
  return `${baseUrl}\n${createHmac("sha256", FINGERPRINT_SALT).update(key).digest("hex")}`;
}

function raceCatalogueAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted === true) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => { reject(signal.reason); };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error); }
    );
  });
}

function isRetryableCatalogueFailure(error: unknown): boolean {
  if (!(error instanceof OneKeyGatewayError) || error.code !== "ONE_KEY_CATALOGUE_UNAVAILABLE") return false;
  return error.status === 408 || error.status === 429; // a 5xx, a transport failure or any other status: no second read
}

function evictOldestIfOverCap<V>(map: Map<string, V>): void {
  while (map.size > CATALOGUE_CACHE_MAX_ENTRIES) {
    const oldest = map.keys().next();
    if (oldest.done === true) break;
    map.delete(oldest.value);
  }
}

function startCatalogueRefresh(cacheKey: string, base: typeof fetch, baseUrl: string, key: string): Promise<ReadonlySet<string>> {
  const existing = catalogueInFlight.get(cacheKey);
  if (existing !== undefined) return existing;
  let promise!: Promise<ReadonlySet<string>>;
  promise = (async () => {
    let lastRetryAfterMs: number | undefined;
    try {
      const ids = await readCatalogueWithRetryAndMeta(base, baseUrl, key, (ms) => { lastRetryAfterMs = ms; });
      catalogueNegativeCache.delete(cacheKey);
      catalogues.set(cacheKey, { ids, expiresAt: Date.now() + ONE_KEY_CATALOGUE_TTL_MS });
      evictOldestIfOverCap(catalogues);
      return ids;
    } catch (error) {
      if (error instanceof OneKeyGatewayError && error.code === "ONE_KEY_CATALOGUE_UNAVAILABLE") {
        const negTtl = lastRetryAfterMs !== undefined
          ? Math.max(CATALOGUE_NEGATIVE_TTL_MIN_MS, Math.min(lastRetryAfterMs, CATALOGUE_NEGATIVE_TTL_MAX_MS))
          : CATALOGUE_NEGATIVE_TTL_DEFAULT_MS;
        catalogueNegativeCache.set(cacheKey, { error, expiresAt: Date.now() + negTtl });
        evictOldestIfOverCap(catalogueNegativeCache);
      }
      throw error;
    } finally {
      if (catalogueInFlight.get(cacheKey) === promise) catalogueInFlight.delete(cacheKey);
    }
  })();
  // Suppress unhandled rejection if all callers abort before the shared refresh rejects.
  promise.catch(() => {});
  catalogueInFlight.set(cacheKey, promise);
  return promise;
}

async function readCatalogueWithRetryAndMeta(
  base: typeof fetch,
  baseUrl: string,
  key: string,
  onRetryAfter: (ms: number | undefined) => void
): Promise<ReadonlySet<string>> {
  let attempt = 0;
  for (;;) {
    const outcome = await readCatalogueOnce(base, baseUrl, key);
    if (outcome.ok) return outcome.ids;
    onRetryAfter(outcome.retryAfterMs);
    if (attempt >= CATALOGUE_MAX_RETRIES || !isRetryableCatalogueFailure(outcome.error)) {
      throw outcome.error;
    }
    const baseDelay = outcome.retryAfterMs !== undefined
      ? Math.min(outcome.retryAfterMs, 100)
      : CATALOGUE_RETRY_BASE_MS * (2 ** attempt);
    const jittered = Math.max(1, Math.floor(baseDelay * (0.5 + Math.random())));
    attempt += 1;
    await new Promise<void>((resolve) => setTimeout(resolve, jittered));
  }
}

/** The ids the gateway lists for `key`, from the cache while it is fresh, stale-while-revalidate after TTL, else from `GET <baseUrl>/models`. */
async function gatewayCatalogue(base: typeof fetch, baseUrl: string, key: string, signal: AbortSignal | undefined): Promise<ReadonlySet<string>> {
  if (signal?.aborted === true) throw signal.reason;
  const cacheKey = catalogueCacheKey(baseUrl, key);
  const now = Date.now();
  const cached = catalogues.get(cacheKey);
  if (cached !== undefined) {
    if (cached.expiresAt > now) return cached.ids;
    // Stale-while-revalidate: keep serving the stale catalogue while one background refresh runs.
    const neg = catalogueNegativeCache.get(cacheKey);
    if (neg === undefined || neg.expiresAt <= now) {
      if (neg !== undefined) catalogueNegativeCache.delete(cacheKey);
      void startCatalogueRefresh(cacheKey, base, baseUrl, key).catch(() => {});
    }
    return cached.ids;
  }
  const neg = catalogueNegativeCache.get(cacheKey);
  if (neg !== undefined) {
    if (neg.expiresAt > now) throw neg.error;
    catalogueNegativeCache.delete(cacheKey);
  }
  const promise = startCatalogueRefresh(cacheKey, base, baseUrl, key);
  return raceCatalogueAbort(promise, signal);
}

/**
 * One catalogue read. `redirect: "error"`, so the key is never sent on to wherever a redirect points. 401
 * `invalid_api_key` is `ONE_KEY_INVALID`, 403 `key_scope_denied` is `ONE_KEY_SCOPE_DENIED`, and every other failure
 * (another status, a body that is not a model list, a transport error, a redirect) is `ONE_KEY_CATALOGUE_UNAVAILABLE`.
 * An abort is thrown as it came. No message carries the body.
 */
type CatalogueReadOutcome =
  | { readonly ok: true; readonly ids: ReadonlySet<string> }
  | { readonly ok: false; readonly error: Error; readonly retryAfterMs: number | undefined };

async function readCatalogueOnce(base: typeof fetch, baseUrl: string, key: string): Promise<CatalogueReadOutcome> {
  let response: Response;
  try {
    response = await base(`${baseUrl}/models`, {
      method: "GET",
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      redirect: "error"
    });
  } catch {
    return { ok: false, error: new OneKeyGatewayError({ code: "ONE_KEY_CATALOGUE_UNAVAILABLE" }), retryAfterMs: undefined };
  }
  // Snapshot public diagnostics before body reads can mutate headers. Do not capture this
  // control-plane response in the private chat registry or publish an attempt observation.
  const dispose = registerKnownSecretValuesSource(() => [key]);
  let gatewayEvidence: OneKeyGatewayEvidence;
  try { gatewayEvidence = readOneKeyGatewayEvidence(response.headers); }
  finally { dispose(); }
  const retryAfterMs = response.ok ? undefined : retryAfterMsFromHeaders(response.headers);
  const body = response.ok ? undefined : await readGatewayErrorBody(response);
  const text = body === undefined ? await response.text().catch(() => undefined) : body.complete ? body.text : undefined;
  if (!response.ok) {
    const answer = text === undefined ? undefined : gatewayErrorOf(text);
    if (answer?.accepted === true && answer.code === "invalid_api_key" && response.status === 401) {
      return { ok: false, error: markCoreRefusal(new OneKeyGatewayError({ code: "ONE_KEY_INVALID", status: response.status, gatewayCode: answer.code, reason: authReasonOf(answer.reason), gatewayEvidence }), "setup"), retryAfterMs: undefined }; // key refusal
    }
    if (answer?.accepted === true && answer.code === "key_scope_denied" && response.status === 403) {
      return { ok: false, error: markCoreRefusal(new OneKeyGatewayError({ code: "ONE_KEY_SCOPE_DENIED", status: response.status, gatewayCode: answer.code, gatewayEvidence }), "setup"), retryAfterMs: undefined }; // key refusal
    }
    return { ok: false, error: new OneKeyGatewayError({ code: "ONE_KEY_CATALOGUE_UNAVAILABLE", status: response.status, gatewayEvidence }), retryAfterMs };
  }
  const ids = text === undefined ? undefined : catalogueIdsOf(text);
  if (ids === undefined) {
    return { ok: false, error: new OneKeyGatewayError({ code: "ONE_KEY_CATALOGUE_UNAVAILABLE", status: response.status, gatewayEvidence }), retryAfterMs: undefined };
  }
  return { ok: true, ids };
}

/** A field of a plain object (own data and own-prototype fields only), else `undefined`. */
function objectField(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? ownField(value, key) : undefined;
}

/** The ids of an OpenAI-style model list (`{ data: [{ id }] }`), or `undefined` when the text is not one. */
function catalogueIdsOf(text: string): ReadonlySet<string> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const data = objectField(parsed, "data");
  if (!Array.isArray(data)) return undefined;
  const ids = new Set<string>();
  for (const row of data.slice(0, MAX_CATALOGUE_ROWS)) {
    const id = objectField(row, "id");
    if (typeof id === "string" && id.length > 0 && id.length <= MAX_CATALOGUE_ID_LENGTH) ids.add(id);
  }
  return ids;
}

/** A refusal is classified only from a complete body of at most 8 MiB (UTF-8 wire bytes). */
const MAX_GATEWAY_ERROR_BYTES = 8 * 1024 * 1024;
async function readGatewayErrorBody(response: Response): Promise<{ text: string; complete: boolean }> {
  if (response.body === null) return { text: "", complete: true };
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = response.body.getReader();
  } catch {
    // A consumed/locked injected response is incomplete too, never a status-only replay grant.
    return { text: "", complete: false };
  }
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  let complete = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        complete = true;
        return { text: text + decoder.decode(), complete: true };
      }
      bytes += chunk.value.byteLength;
      if (bytes > MAX_GATEWAY_ERROR_BYTES) return { text: "", complete: false };
      text += decoder.decode(chunk.value, { stream: true });
    }
  } catch {
    // A truncated body could have contained a code; it cannot borrow the no-code replay exception.
    return { text: "", complete: false };
  } finally {
    if (!complete) void reader.cancel().catch(() => undefined);
    try { reader.releaseLock(); } catch { /* a cancelled read may still own the lock */ }
  }
}

// Only the original eight r1 codes accept a flat body, and only when no error key is present.
const FLAT_GATEWAY_CODES: ReadonlySet<string> = new Set([
  "managed_credits_exhausted", "managed_credits_insufficient", "agent_budget_exhausted",
  "budget_exceeded", "org_budget_exceeded", "managed_spend_velocity", "rate_limit_exceeded", "managed_billing_unavailable"
]);

/** Parsed identity plus wire-shape eligibility; an unusable nonempty code remains terminal. */
interface GatewayErrorAnswer {
  readonly code: string;
  readonly accepted: boolean;
  readonly limitSource: unknown;
  readonly remedyHint: unknown;
  readonly reason: unknown;
}

function gatewayErrorOf(text: string): GatewayErrorAnswer | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const hasEnvelope = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && Object.hasOwn(parsed, "error");
  const error = hasEnvelope ? objectField(parsed, "error") : parsed;
  let code = objectField(error, "code");
  let accepted = hasEnvelope || (typeof code === "string" && FLAT_GATEWAY_CODES.has(code));
  if (hasEnvelope && (typeof code !== "string" || code === "")) {
    const flatCode = objectField(parsed, "code");
    if (typeof flatCode === "string" && flatCode !== "") {
      code = flatCode;
      accepted = false;
    }
  }
  if (typeof code !== "string") return undefined;
  const metadata = objectField(error, "metadata");
  return { code, accepted, limitSource: objectField(metadata, "limit_source"), remedyHint: objectField(metadata, "remedy_hint"), reason: objectField(metadata, "reason") };
}

function authReasonOf(value: unknown): OneKeyAuthReason | undefined {
  return typeof value === "string" && AUTH_REASONS.has(value) ? (value as OneKeyAuthReason) : undefined;
}

/** The gateway spend-window contract emits positive integer delta-seconds, not vendor reset/ms headers. */
function spendWindowRetryAfterMs(headers: Headers): number | undefined {
  const value = headers.get("retry-after")?.trim();
  if (value === undefined || !/^[0-9]+$/.test(value)) return undefined;
  const ms = Number(value) * 1000;
  return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
}

interface GatewayFetchContext {
  readonly modelSpec: string;
  readonly gatewayModel: string;
  readonly catalogue: boolean;
  readonly baseUrl: string;
  readonly env: Env;
  readonly retry: OneKeyInFlightRetry;
}

/**
 * `base` for one gateway route. Before a call that needs it, the catalogue must list `gatewayModel` exactly, or
 * `ONE_KEY_MODEL_NOT_IN_CATALOGUE` is thrown and nothing is sent. Every request goes with `redirect: "error"`. An answer
 * that is not ok (except 304, whose `Response` cannot carry a body) is read once, with every spelling of the key masked:
 * a refusal {@link CHAT_REFUSALS} lists becomes {@link OneKeyGatewayRefusalError}. A no-code 408/429/5xx is replayable
 * only with captured dispatched:false; a missing request id or body fields never establish non-dispatch. Other
 * complete unknown/mismatched refusals are terminal with masked diagnostics. A failed body cannot revoke authoritative
 * false headers. The one exception sent again here is `managed_credits_insufficient` with
 * `limit_source: agentcc_in_flight` and `remedy_hint: retry`: once, after `Retry-After` (2 s when absent; never past the
 * call's `maxRetryAfterMs`), unless the call's retry is off; whatever comes back then is final.
 */
// Core installs this wrapper only for its selected one-key route. Capturing each response below records
// explicit transport provenance; neither a provider-id string nor a generic vendor header can opt in.
function oneKeyGatewayFetch(base: typeof fetch, context: GatewayFetchContext): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const key = readOneKey(context.env);
    // Keep both the sent and raw env spellings across rotation while this response is processed.
    // Known sources are still read when a diagnostic is masked; never register the snapshot globally.
    const diagnosticSpellings = secretValueSpellings([...new Set([key, ...oneKeyValuesOf(context.env)])]);
    const maskDiagnostic = (text: string): string => maskKnownCredentialValues(maskKnownSecretSpellings(text, diagnosticSpellings));
    // Ignore the provider's earlier token read: catalogue, chat, masker and resend share this snapshot.
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set("authorization", `Bearer ${key}`);
    const signal = init?.signal ?? undefined;
    if (context.catalogue) {
      const ids = await gatewayCatalogue(base, context.baseUrl, key, signal);
      if (!ids.has(context.gatewayModel)) {
        throw markCoreRefusal(new OneKeyGatewayError({ code: "ONE_KEY_MODEL_NOT_IN_CATALOGUE", spec: context.modelSpec, candidate: context.gatewayModel }), "setup"); // key refusal
      }
    }
    const sent: RequestInit = { ...init, headers, redirect: "error" };
    const resendable = sent.body === undefined || sent.body === null || typeof sent.body === "string";
    let sends = 0;
    const send = async (): Promise<Response> => {
      // No chat attempt exists during key/catalogue admission. Publish synchronously at the
      // physical send boundary, before fetch can settle, throw or synchronously trigger abort.
      signal?.throwIfAborted();
      const final = sends++ > 0;
      const attempt = startOneKeyGatewayAttempt(maskDiagnostic);
      let response: Response;
      try {
        response = await base(input, sent);
      } catch (error) {
        throw attempt.failure(gatewayPreHeaderError(error));
      }
      try {
        const evidence = captureGatewayAnswer(response, key, final);
        captureOneKeyGatewayDiagnosticMask(response, maskDiagnostic);
        attempt.response(evidence);
        return await settleGatewayAnswer(response, context, key, signal,
          resendable && !final ? send : undefined, final, maskDiagnostic, attempt);
      } catch (error) {
        // Includes response processing and a nested resend. Never replace an authoritative
        // resend error with this attempt's earlier false proof.
        throw attempt.failure(error);
      }
    };
    return send();
  }) as typeof fetch;
}

async function settleGatewayAnswer(
  response: Response,
  context: GatewayFetchContext,
  key: string,
  signal: AbortSignal | undefined,
  resend: (() => Promise<Response>) | undefined,
  final: boolean,
  maskDiagnostic: (text: string) => string,
  attempt: ReturnType<typeof startOneKeyGatewayAttempt>
): Promise<Response> {
  const gatewayEvidence = captureGatewayAnswer(response, key, final);
  captureOneKeyGatewayDiagnosticMask(response, maskDiagnostic);
  if (response.ok || response.status === 304) {
    return completeGatewaySuccess(response, signal, attempt);
  }
  const body = await readGatewayErrorBody(response);
  const masked = maskKnownSecretSpellings(body.text, secretValueSpellings([...new Set([key, ...oneKeyValuesOf(context.env)])]));
  let malformed = false;
  if (body.complete) {
    try { JSON.parse(masked); } catch { malformed = true; }
  }
  if (!body.complete || malformed) {
    // Header proof survives reset, failed read AND parse failure on any HTTP status.
    // Do not invent a terminal code from an unreadable body. True/unknown and final sends still veto.
    const replaySafe = !final && gatewayEvidence.dispatched === false;
    throw new OneKeyGatewayNoCodeError(response.status, retryAfterMsFromHeaders(response.headers),
      replaySafe, attempt.settled(true), masked, context.modelSpec);
  }
  const answer = gatewayErrorOf(masked);
  const rule = answer?.accepted === true ? CHAT_REFUSALS.get(answer.code) : undefined;
  if (answer !== undefined && rule !== undefined && rule.status === response.status) {
    const retryAfterMs = answer.code === "managed_spend_velocity"
      ? spendWindowRetryAfterMs(response.headers)
      : retryAfterMsFromHeaders(response.headers);
    // A filled spend window is the only retryable velocity variant. Cap reasons remain terminal even if
    // a malformed producer attaches conflicting retry metadata. Do not infer eligibility from status/prose.
    const retryClass: OneKeyRetryClass = answer.code === "managed_spend_velocity" && !(
      answer.limitSource === "agentcc_spend_guard" && answer.remedyHint === "retry" && retryAfterMs !== undefined
      && answer.reason !== "request_exceeds_minute_cap" && answer.reason !== "request_exceeds_hour_cap"
      && answer.reason !== "new_org_daily_cap"
    ) ? "no-retry" : rule.retry;
    const retry = context.retry;
    if (gatewayEvidence.dispatched === false && !final && resend !== undefined && retry !== false && rule.retry === "conditional-in-flight" && answer.limitSource === "agentcc_in_flight" && answer.remedyHint === "retry") {
      const waitMs = retryAfterMs ?? IN_FLIGHT_DEFAULT_WAIT_MS;
      const asked = retry.maxRetryAfterMs;
      const maxWaitMs = asked !== undefined && Number.isFinite(asked) && asked >= 0 ? asked : DEFAULT_MODEL_MAX_RETRY_AFTER_MS;
      if (waitMs <= maxWaitMs) {
        // Headers have already released this attempt; complete refusal classification permits
        // this particular internal resend. Other active attempts still veto at the shared gate.
        attempt.settled(true);
        if (isOneKeyReplayForbidden(response)) throw new Error("Gateway replay forbidden by an active attempt.");
        try {
          await sleepUnlessAborted(retry.sleep ?? defaultSleep, waitMs, signal);
          // A sleep may resolve concurrently with cancellation; still do not send another request.
          if (signal?.aborted === true) throw signal.reason;
        } catch (error) {
          // Only the wait is covered: once resend starts, the earlier false no longer proves no work.
          throw oneKeyGatewayFailure(error, gatewayEvidence);
        }
        if (isOneKeyReplayForbidden(response)) throw new Error("Gateway replay forbidden by an active attempt.");
        return await resend();
      }
    }
    const refusalKind = rule.code !== "ONE_KEY_GATEWAY_REFUSED" ? "setup" : response.status === 403 && (answer.code === "permission_denied" || answer.code === "model_not_permitted") ? "policy" : undefined; // others transient
    const refusal = new OneKeyGatewayRefusalError({
      providerId: context.modelSpec,
      status: response.status,
      gatewayCode: answer.code,
      code: rule.code,
      retry: retryClass,
      reason: rule.code === "ONE_KEY_INVALID" ? authReasonOf(answer.reason) : undefined,
      retryAfterMs,
      admissionRefusal: parseGatewayAdmissionRefusal(response.status, masked),
      gatewayEvidence: attempt.settled(!final && retryClass !== "no-retry" && retryClass !== "conditional-in-flight"),
      final
    });
    throw refusalKind === undefined ? refusal : markCoreRefusal(refusal, refusalKind);
  }
  if (body.complete && (answer === undefined || answer.code === "") && (response.status === 408 || response.status === 429 || (response.status >= 500 && response.status <= 599))) {
    // Only the final response headers are authoritative. Missing/invalid/combined dispatched values are unknown.
    // Neither a missing request-id nor body dispatch claims prove that no work happened.
    const replaySafe = !final && gatewayEvidence.dispatched === false;
    throw new OneKeyGatewayNoCodeError(response.status, retryAfterMsFromHeaders(response.headers), replaySafe, attempt.settled(replaySafe), masked, context.modelSpec);
  }
  // Complete generic 400s remain terminal to routers, retries, failover and tool-choice recovery.
  // Only runtime context refit may consume this non-final authoritative-false capability;
  // diagnostic matching/trimming is still required there. It never clears the shared policy veto.
  const contextRefit = response.status === 400 && (answer === undefined || answer.code === "")
    && gatewayEvidence.dispatched === false && !final ? "http400-authoritative-false" as const : undefined;
  throw new OneKeyGatewayNoCodeError(response.status, retryAfterMsFromHeaders(response.headers), false,
    attempt.settled(false, contextRefit), masked, context.modelSpec, true);
}

/** Forward successful bodies without prefetch/buffering and bind errors to transport provenance.
 * False headers already released the provisional veto; body completion is NOT replay authority.
 * True/unknown evidence and the final-resend limit survive reset, cancellation and normal EOF.
 */
function completeGatewaySuccess(
  response: Response,
  signal: AbortSignal | undefined,
  attempt: ReturnType<typeof startOneKeyGatewayAttempt>
): Response {
  signal?.throwIfAborted();
  if (response.body === null) {
    attempt.settled(true);
    return response;
  }
  if (response.bodyUsed) throw new Error("Gateway response body was already consumed.");
  const reader = response.body.getReader(); // Locked bodies throw while the send still owns the error.
  let ended = false;
  const release = (): void => {
    try { reader.releaseLock(); } catch { /* cancellation may still have a read pending */ }
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        signal?.throwIfAborted();
        const next = await reader.read();
        if (ended) return; // A cancelled pending read may resolve done:true; that is NOT EOF.
        signal?.throwIfAborted();
        if (next.done) {
          ended = true;
          release();
          attempt.settled(true); // Preserve header/final authority; EOF adds no new replay permission.
          controller.close();
        } else controller.enqueue(next.value);
      } catch (error) {
        if (ended) return;
        ended = true;
        controller.error(attempt.failure(error));
        release();
      }
    },
    async cancel(reason) {
      ended = true; // Set before cancel resolves any in-flight reader.read().
      try { await reader.cancel(reason); }
      catch (error) { throw attempt.failure(error); }
      finally { release(); }
    }
  }, { highWaterMark: 0 });
  return carryOneKeyGatewayEvidence(response, new Response(body, {
    status: response.status, statusText: response.statusText, headers: response.headers
  }));
}

/** No received response is not evidence of no dispatch; preserve a typed, fresh terminal outcome. */
function gatewayPreHeaderError(_error: unknown): OneKeyGatewayOutcomeUnknownError {
  return new OneKeyGatewayOutcomeUnknownError();
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** `sleep(ms)`, cut short by `signal`: an abort is thrown as its reason. */
async function sleepUnlessAborted(sleep: (ms: number) => Promise<void>, ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return sleep(ms);
  if (signal.aborted) throw signal.reason;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([sleep(ms), aborted]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}
