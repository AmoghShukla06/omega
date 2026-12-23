/**
 * @module gateway-client
 *
 * Developer client for the Future AGI / OpenRouter-compatible Gateway control and inference APIs:
 *
 * - `getKeyInfo()` -> `GET /v1/key` (key status, expiry, model/provider scope, rate limits, budget)
 * - `listModels()` -> `GET /v1/models` (available gateway model catalogue)
 * - `batches.create/get/list/cancel` -> `/v1/batches` async batch lifecycle
 * - `createConnectLink(input)` -> `POST /agentcc/connect-links/` (end-user Hosted Connect links)
 *
 * API keys are read from `options.apiKey` or `AGENTCC_API_KEY`, registered as a WeakRef-backed
 * known-secret source ({@link registerKnownSecretValuesSource}), and masked with
 * {@link maskKnownCredentialValues} / {@link maskKnownSecretSpellings} so credentials never appear
 * in thrown errors, stack traces, or parsed error responses.
 */
import { retryAfterMsFromHeaders } from "./model-provider-http-error.js";
import { DEFAULT_ONE_KEY_GATEWAY_URL, ONE_KEY_ENV, ONE_KEY_GATEWAY_URL_ENV } from "./one-key-gateway.js";
import { ownField, regExpTest } from "./own-fields.js";
import {
  maskKnownCredentialValues,
  maskKnownSecretSpellings,
  registerKnownSecretValuesSource,
  secretValueSpellings
} from "./provider-secret-mask.js";
import type { JsonObject } from "./types.js";

/** Default hosted Future AGI Gateway API root (`https://gateway.futureagi.com/v1`). */
export const GATEWAY_CLIENT_DEFAULT_BASE_URL: string = DEFAULT_ONE_KEY_GATEWAY_URL;
/** Default per-request timeout in milliseconds. */
export const GATEWAY_CLIENT_DEFAULT_TIMEOUT_MS = 30_000;

const TIMEOUT_MAX_MS = 2_147_483_647;
const MAX_ERROR_BODY_BYTES = 1024 * 1024;
const MAX_ERROR_MESSAGE_CHARS = 300;
const MAX_MODEL_ROWS = 50_000;
const MAX_URL_CHARS = 2048;

const CONTROL_CHARS_RE = /[\x00-\x1F\x7F]/;
const SAFE_GATEWAY_CODE_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const SAFE_BATCH_ID_RE = /^[A-Za-z0-9_.:-]{1,256}$/;

/** Minimal fetch signature used by {@link createGatewayClient}; `globalThis.fetch` satisfies it. */
export type GatewayClientFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Machine-readable error codes raised by {@link GatewayClientError}. */
export type GatewayClientErrorCode =
  | "missing_api_key"
  | "invalid_api_key"
  | "invalid_url"
  | "invalid_input"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "rate_limited"
  | "bad_request"
  | "conflict"
  | "server_error"
  | "http_error"
  | "timeout"
  | "aborted"
  | "network_error"
  | "invalid_response";

/** Parameters for constructing a {@link GatewayClientError}. */
export interface GatewayClientErrorInit {
  readonly code: GatewayClientErrorCode;
  readonly message: string;
  readonly status?: number;
  readonly gatewayCode?: string;
  readonly retryAfterMs?: number;
  readonly requestId?: string;
}

/**
 * Typed, credential-masked error thrown by {@link createGatewayClient}.
 * Never retains raw credentials, raw unmasked response bodies, or raw underlying transport errors.
 */
export class GatewayClientError extends Error {
  override readonly name = "GatewayClientError";
  readonly code: GatewayClientErrorCode;
  readonly status: number;
  readonly gatewayCode?: string;
  readonly retryAfterMs?: number;
  readonly requestId?: string;

  constructor(init: GatewayClientErrorInit) {
    super(init.message);
    this.code = init.code;
    this.status = ownField(init, "status") ?? 0;
    const gatewayCode = ownField(init, "gatewayCode");
    const retryAfterMs = ownField(init, "retryAfterMs");
    const requestId = ownField(init, "requestId");
    if (gatewayCode !== undefined) this.gatewayCode = gatewayCode;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
    if (requestId !== undefined) this.requestId = requestId;
  }
}

/** Options for {@link createGatewayClient}. */
export interface GatewayClientOptions {
  /** Gateway API key (`sk-agentcc-...`). When omitted, read from `env.AGENTCC_API_KEY`. */
  readonly apiKey?: string;
  /** Environment map used when `apiKey` or `baseUrl` is omitted. Defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * Gateway API root (for example `"https://gateway.futureagi.com/v1"` or `"http://127.0.0.1:8080/v1"`).
   * Must be `https://`, or `http://` on explicit loopback (`localhost`, `127.0.0.1`, `[::1]`) only.
   */
  readonly baseUrl?: string;
  /**
   * Optional control-plane base URL used by `createConnectLink` (`POST /agentcc/connect-links/`).
   * Defaults to `baseUrl` with a trailing `/v1` segment stripped.
   */
  readonly controlPlaneUrl?: string;
  /** Default per-request timeout in milliseconds. @default 30000 */
  readonly timeoutMs?: number;
  /** Custom `fetch` implementation for hermetic testing or custom transports. Defaults to `globalThis.fetch`. */
  readonly fetch?: GatewayClientFetch;
}

/** Per-call cancellation and timeout overrides. */
export interface GatewayCallOptions {
  /** Optional abort signal to cancel this request. */
  readonly signal?: AbortSignal;
  /** Optional timeout override in milliseconds for this request. */
  readonly timeoutMs?: number;
}

/** Rate limits reported for the active gateway key. */
export interface GatewayKeyRateLimits {
  readonly requestsPerMinute?: number | null;
  readonly tokensPerMinute?: number | null;
  readonly maxParallel?: number | null;
  readonly requestsPerDay?: number | null;
}

/** Spend budget reported for the active gateway key. */
export interface GatewayKeyBudget {
  readonly limit?: number | null;
  readonly spent?: number | null;
  readonly remaining?: number | null;
  readonly period?: string | null;
  readonly currency?: string | null;
}

/** Typed result of `GET /v1/key`. */
export interface GatewayKeyInfo {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly expiresAt: string | null;
  readonly isExpired: boolean;
  readonly allowedModels: readonly string[];
  readonly allowedProviders: readonly string[];
  readonly rateLimits: GatewayKeyRateLimits;
  readonly budget: GatewayKeyBudget;
  readonly orgId?: string;
  readonly keyPrefix?: string;
}

/** Pricing fields returned for a gateway model entry. */
export interface GatewayModelPricing {
  readonly prompt?: number | string;
  readonly completion?: number | string;
  readonly inputPerMillion?: number;
  readonly outputPerMillion?: number;
}

/** One model entry returned by `GET /v1/models`. */
export interface GatewayModelInfo {
  readonly id: string;
  readonly name?: string;
  readonly object?: string;
  readonly ownedBy?: string;
  readonly provider?: string;
  readonly created?: number;
  readonly contextLength?: number;
  readonly pricing?: GatewayModelPricing;
}

/** Result of `GET /v1/models`. */
export interface GatewayModelList {
  readonly object: string;
  readonly data: readonly GatewayModelInfo[];
}

/** One chat-completion sub-request submitted in `batches.create`. */
export type GatewayBatchRequestItem = JsonObject;

/** Input to `batches.create` (`POST /v1/batches`). */
export interface GatewayBatchCreateInput {
  /** Non-empty list of chat-completion requests to run in the batch. */
  readonly requests: readonly GatewayBatchRequestItem[];
  /** Optional concurrency limit for executing batch items. */
  readonly maxConcurrency?: number;
  /** Optional free-form JSON metadata attached to the batch. */
  readonly metadata?: JsonObject;
}

/** Query options for `batches.list` (`GET /v1/batches`). */
export interface GatewayBatchListOptions {
  /** Filter batches by lifecycle status (for example `"processing"`, `"completed"`, `"cancelled"`). */
  readonly status?: string;
  /** Maximum number of batches to return. */
  readonly limit?: number;
  /** Pagination cursor (`after` / `cursor`). */
  readonly after?: string;
}

/** Outcome of one item inside a completed or cancelled batch. */
export interface GatewayBatchItemResult {
  readonly index: number;
  readonly status: string;
  readonly response?: JsonObject;
  readonly error?: string;
  readonly cost?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

/** Aggregated batch metrics returned once a batch reaches a terminal state. */
export interface GatewayBatchSummary {
  readonly totalCost: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly completed: number;
  readonly failed: number;
  readonly cancelled: number;
}

/** Typed batch resource returned by `batches.create`, `batches.get`, `batches.list`, and `batches.cancel`. */
export interface GatewayBatch {
  readonly id: string;
  readonly status: string;
  readonly total: number;
  readonly maxConcurrency?: number;
  readonly orgId?: string;
  readonly keyId?: string;
  readonly createdAt: string | null;
  readonly completedAt: string | null;
  readonly errorCode?: string;
  readonly results?: readonly GatewayBatchItemResult[];
  readonly summary?: GatewayBatchSummary;
}

/** Paginated response returned by `batches.list`. */
export interface GatewayBatchList {
  readonly data: readonly GatewayBatch[];
  readonly hasMore: boolean;
  readonly nextCursor?: string;
}

/** Batch operations namespace exposed on {@link GatewayClient.batches}. */
export interface GatewayBatchClient {
  create(input: GatewayBatchCreateInput, options?: GatewayCallOptions): Promise<GatewayBatch>;
  get(batchId: string, options?: GatewayCallOptions): Promise<GatewayBatch>;
  list(opts?: GatewayBatchListOptions, options?: GatewayCallOptions): Promise<GatewayBatchList>;
  cancel(batchId: string, options?: GatewayCallOptions): Promise<GatewayBatch>;
}

/** Input to `createConnectLink` (`POST /agentcc/connect-links/`). */
export interface GatewayConnectLinkInput {
  /** Your application's stable identifier for the end user connecting their external account. */
  readonly externalUserId: string;
  /** Connector / MCP server id visible to your organization. */
  readonly serverId: string;
  /** Allowlisted return URL where Hosted Connect returns the connect proof. */
  readonly returnUrl: string;
  /** Optional allowlisted redirect URI shown after connection confirmation. */
  readonly successRedirectUri?: string;
}

/** Single-use end-user Hosted Connect link returned by `POST /agentcc/connect-links/`. */
export interface GatewayConnectLink {
  readonly linkId: string;
  readonly url: string;
  readonly expiresAt: string;
}

/** Developer client returned by {@link createGatewayClient}. */
export interface GatewayClient {
  /** Validated gateway API root ending in `/v1`. */
  readonly baseUrl: string;
  /** Validated control-plane base URL used for `/agentcc/connect-links/`. */
  readonly controlPlaneUrl: string;
  /** Inspect the active gateway key (`GET /v1/key`). */
  getKeyInfo(options?: GatewayCallOptions): Promise<GatewayKeyInfo>;
  /** List models visible to the active gateway key (`GET /v1/models`). */
  listModels(options?: GatewayCallOptions): Promise<GatewayModelList>;
  /** Async batch inference API (`/v1/batches`). */
  readonly batches: GatewayBatchClient;
  /** Mint an end-user Hosted Connect link (`POST /agentcc/connect-links/`). */
  createConnectLink(input: GatewayConnectLinkInput, options?: GatewayCallOptions): Promise<GatewayConnectLink>;
}

interface SecretBox {
  readonly values: readonly string[];
}

const watchedSecretBoxes = new Set<WeakRef<SecretBox>>();

function gatewayClientKnownSecretsNow(): string[] {
  const values: string[] = [];
  for (const ref of watchedSecretBoxes) {
    const box = ref.deref();
    if (box === undefined) {
      watchedSecretBoxes.delete(ref);
      continue;
    }
    values.push(...box.values);
  }
  return values;
}

function registerClientSecretBox(box: SecretBox): void {
  registerKnownSecretValuesSource(gatewayClientKnownSecretsNow);
  watchedSecretBoxes.add(new WeakRef(box));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function field(value: unknown, key: string): unknown {
  return isRecord(value) ? ownField(value, key) : undefined;
}

function stringField(value: unknown, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const entry = field(value, key);
    if (typeof entry === "string") return entry;
  }
  return undefined;
}

function nullableStringField(value: unknown, ...keys: string[]): string | null | undefined {
  for (const key of keys) {
    const entry = field(value, key);
    if (entry === null) return null;
    if (typeof entry === "string") return entry;
  }
  return undefined;
}

function numberField(value: unknown, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const entry = field(value, key);
    if (typeof entry === "number" && Number.isFinite(entry)) return entry;
  }
  return undefined;
}

function nullableNumberField(value: unknown, ...keys: string[]): number | null | undefined {
  for (const key of keys) {
    const entry = field(value, key);
    if (entry === null) return null;
    if (typeof entry === "number" && Number.isFinite(entry)) return entry;
  }
  return undefined;
}

function stringArrayField(value: unknown, ...keys: string[]): string[] {
  for (const key of keys) {
    const entry = field(value, key);
    if (Array.isArray(entry)) {
      return entry.filter((item): item is string => typeof item === "string");
    }
  }
  return [];
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

function validateGatewayRootUrl(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > MAX_URL_CHARS || regExpTest(CONTROL_CHARS_RE, trimmed) || trimmed.includes("?") || trimmed.includes("#")) {
    throw new GatewayClientError({
      code: "invalid_url",
      message: `${label} must be an https URL (or http on localhost, 127.0.0.1, or [::1]) with no credentials, query, or fragment.`
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new GatewayClientError({
      code: "invalid_url",
      message: `${label} must be a valid https URL (or http on loopback).`
    });
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") {
    throw new GatewayClientError({
      code: "invalid_url",
      message: `${label} must not include userinfo, query parameters, or fragments.`
    });
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) {
    throw new GatewayClientError({
      code: "invalid_url",
      message: `${label} must use https:// (plain http:// is allowed only on localhost, 127.0.0.1, or [::1]).`
    });
  }
  let normalized = trimmed;
  while (normalized.endsWith("/")) normalized = normalized.slice(0, -1);
  return normalized;
}

function validateRedirectUrl(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > MAX_URL_CHARS || regExpTest(CONTROL_CHARS_RE, trimmed) || trimmed.includes("\\") || trimmed.includes("#")) {
    throw new GatewayClientError({
      code: "invalid_url",
      message: `${label} must be an absolute https URL (or loopback http URL) with no fragment or control characters.`
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new GatewayClientError({
      code: "invalid_url",
      message: `${label} must be a valid absolute URL.`
    });
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.hash !== "") {
    throw new GatewayClientError({
      code: "invalid_url",
      message: `${label} must not include userinfo or fragments.`
    });
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) {
    throw new GatewayClientError({
      code: "invalid_url",
      message: `${label} must use https:// (plain http:// is allowed only on loopback).`
    });
  }
  return trimmed;
}

function validateTimeoutMs(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > TIMEOUT_MAX_MS) {
    throw new GatewayClientError({
      code: "invalid_input",
      message: `${label} must be a positive integer up to ${TIMEOUT_MAX_MS} ms.`
    });
  }
  return value;
}

function validateBatchId(batchId: unknown): string {
  if (typeof batchId !== "string" || !regExpTest(SAFE_BATCH_ID_RE, batchId) || batchId === "." || batchId.includes("..")) {
    throw new GatewayClientError({
      code: "invalid_input",
      message: "batchId must be a non-empty identifier without path separators or traversal segments."
    });
  }
  return batchId;
}

function maskGatewayText(text: string, spellings: readonly string[], rawSecrets: readonly string[]): string {
  try {
    let masked = spellings.length > 0 ? maskKnownSecretSpellings(text, spellings) : text;
    masked = maskKnownCredentialValues(masked);
    for (const secret of rawSecrets) {
      if (secret !== "" && masked.includes(secret)) {
        return "Gateway response details withheld.";
      }
      let encoded: string | undefined;
      try {
        encoded = encodeURIComponent(secret);
      } catch {
        encoded = undefined;
      }
      if (encoded !== undefined && encoded !== "" && masked.toLowerCase().includes(encoded.toLowerCase())) {
        return "Gateway response details withheld.";
      }
    }
    return masked;
  } catch {
    return "Gateway response details withheld.";
  }
}

async function readBoundedText(response: Response, maxBytes: number): Promise<{ readonly text: string; readonly complete: boolean }> {
  if (response.body === null) {
    try {
      const text = await response.text();
      return { text: text.length > maxBytes ? text.slice(0, maxBytes) : text, complete: text.length <= maxBytes };
    } catch {
      return { text: "", complete: false };
    }
  }
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = response.body.getReader();
  } catch {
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
      if (bytes > maxBytes) {
        return { text, complete: false };
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } catch {
    return { text: "", complete: false };
  } finally {
    if (!complete) void reader.cancel().catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {
      /* reader lock already released */
    }
  }
}

function httpErrorCode(status: number): GatewayClientErrorCode {
  if (status === 400 || status === 422) return "bad_request";
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limited";
  if (status >= 500 && status <= 599) return "server_error";
  return "http_error";
}

function parseMaskedErrorEnvelope(maskedBody: string): { readonly gatewayCode?: string; readonly detail?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(maskedBody);
  } catch {
    return {};
  }
  const errorNode = field(parsed, "error");
  const source = isRecord(errorNode) ? errorNode : parsed;
  const rawCode = stringField(source, "code") ?? stringField(parsed, "code");
  const gatewayCode = rawCode !== undefined && regExpTest(SAFE_GATEWAY_CODE_RE, rawCode) ? rawCode : undefined;
  const rawDetail = isRecord(errorNode)
    ? stringField(errorNode, "message", "detail")
    : typeof errorNode === "string"
      ? errorNode
      : stringField(parsed, "message", "detail");
  const detail = rawDetail !== undefined && rawDetail.trim() !== ""
    ? rawDetail.trim().slice(0, MAX_ERROR_MESSAGE_CHARS)
    : undefined;
  return {
    ...(gatewayCode !== undefined ? { gatewayCode } : {}),
    ...(detail !== undefined ? { detail } : {})
  };
}

function parseKeyInfo(parsed: unknown): GatewayKeyInfo {
  if (!isRecord(parsed)) {
    throw new GatewayClientError({ code: "invalid_response", message: "Gateway GET /v1/key returned a non-object response." });
  }
  const nestedData = field(parsed, "data");
  const root = isRecord(nestedData) ? nestedData : parsed;

  const id = stringField(root, "id", "key_id", "keyId") ?? "";
  const name = stringField(root, "name", "label") ?? "";
  const isActive = field(root, "is_active") ?? field(root, "isActive");
  const rawStatus = stringField(root, "status");
  const status = rawStatus ?? (isActive === false ? "inactive" : "active");
  const expiresAt = nullableStringField(root, "expires_at", "expiresAt") ?? null;

  const explicitExpired = field(root, "is_expired") ?? field(root, "isExpired");
  const parsedExpiry = expiresAt !== null ? Date.parse(expiresAt) : Number.NaN;
  const isExpired = typeof explicitExpired === "boolean"
    ? explicitExpired
    : status === "expired" || (Number.isFinite(parsedExpiry) && parsedExpiry <= Date.now());

  const allowedModels = stringArrayField(root, "allowed_models", "allowedModels");
  const allowedProviders = stringArrayField(root, "allowed_providers", "allowedProviders");

  const rateLimitObj = field(root, "rate_limits") ?? field(root, "rateLimits");
  const requestsPerMinute = nullableNumberField(rateLimitObj, "requests_per_minute", "requestsPerMinute", "rpm")
    ?? nullableNumberField(root, "rpm_limit", "requests_per_minute", "requestsPerMinute");
  const tokensPerMinute = nullableNumberField(rateLimitObj, "tokens_per_minute", "tokensPerMinute", "tpm")
    ?? nullableNumberField(root, "tpm_limit", "tokens_per_minute", "tokensPerMinute");
  const maxParallel = nullableNumberField(rateLimitObj, "max_parallel", "maxParallel")
    ?? nullableNumberField(root, "max_parallel", "maxParallel");
  const requestsPerDay = nullableNumberField(rateLimitObj, "requests_per_day", "requestsPerDay", "rpd")
    ?? nullableNumberField(root, "rpd_limit", "requests_per_day", "requestsPerDay");

  const rateLimits: GatewayKeyRateLimits = {
    ...(requestsPerMinute !== undefined ? { requestsPerMinute } : {}),
    ...(tokensPerMinute !== undefined ? { tokensPerMinute } : {}),
    ...(maxParallel !== undefined ? { maxParallel } : {}),
    ...(requestsPerDay !== undefined ? { requestsPerDay } : {})
  };

  const budgetObj = field(root, "budget");
  const limit = nullableNumberField(budgetObj, "limit", "limit_usd", "limitUsd")
    ?? nullableNumberField(root, "limit", "budget_limit");
  const spent = nullableNumberField(budgetObj, "spent", "spent_usd", "spentUsd", "usage")
    ?? nullableNumberField(root, "usage", "spent", "budget_spent");
  let remaining = nullableNumberField(budgetObj, "remaining", "remaining_usd", "remainingUsd", "limit_remaining")
    ?? nullableNumberField(root, "limit_remaining", "budget_remaining");
  if (remaining === undefined && typeof limit === "number" && typeof spent === "number") {
    remaining = Math.max(0, Number((limit - spent).toFixed(12)));
  }
  const period = nullableStringField(budgetObj, "period", "reset_period")
    ?? nullableStringField(root, "limit_reset");
  const currency = nullableStringField(budgetObj, "currency");

  const budget: GatewayKeyBudget = {
    ...(limit !== undefined ? { limit } : {}),
    ...(spent !== undefined ? { spent } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(period !== undefined ? { period } : {}),
    ...(currency !== undefined ? { currency } : {})
  };

  const orgId = stringField(root, "org_id", "orgId");
  const keyPrefix = stringField(root, "key_prefix", "keyPrefix");

  return {
    id,
    name,
    status,
    expiresAt,
    isExpired,
    allowedModels,
    allowedProviders,
    rateLimits,
    budget,
    ...(orgId !== undefined ? { orgId } : {}),
    ...(keyPrefix !== undefined ? { keyPrefix } : {})
  };
}

function parseModelList(parsed: unknown): GatewayModelList {
  if (!isRecord(parsed)) {
    throw new GatewayClientError({ code: "invalid_response", message: "Gateway GET /v1/models returned a non-object response." });
  }
  const rows = field(parsed, "data");
  if (!Array.isArray(rows)) {
    throw new GatewayClientError({ code: "invalid_response", message: "Gateway GET /v1/models response is missing a data array." });
  }
  const models: GatewayModelInfo[] = [];
  for (const row of rows.slice(0, MAX_MODEL_ROWS)) {
    const id = stringField(row, "id");
    if (id === undefined || id === "") continue;
    const name = stringField(row, "name");
    const object = stringField(row, "object");
    const ownedBy = stringField(row, "owned_by", "ownedBy");
    const provider = stringField(row, "provider");
    const created = numberField(row, "created");
    const contextLength = numberField(row, "context_length", "contextLength");
    const rawPricing = field(row, "pricing");
    let pricing: GatewayModelPricing | undefined;
    if (isRecord(rawPricing)) {
      const prompt = field(rawPricing, "prompt");
      const completion = field(rawPricing, "completion");
      const inputPerMillion = numberField(rawPricing, "input_per_million", "inputPerMillion");
      const outputPerMillion = numberField(rawPricing, "output_per_million", "outputPerMillion");
      pricing = {
        ...(typeof prompt === "string" || typeof prompt === "number" ? { prompt } : {}),
        ...(typeof completion === "string" || typeof completion === "number" ? { completion } : {}),
        ...(inputPerMillion !== undefined ? { inputPerMillion } : {}),
        ...(outputPerMillion !== undefined ? { outputPerMillion } : {})
      };
    }
    models.push({
      id,
      ...(name !== undefined ? { name } : {}),
      ...(object !== undefined ? { object } : {}),
      ...(ownedBy !== undefined ? { ownedBy } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(created !== undefined ? { created } : {}),
      ...(contextLength !== undefined ? { contextLength } : {}),
      ...(pricing !== undefined ? { pricing } : {})
    });
  }
  return {
    object: stringField(parsed, "object") ?? "list",
    data: models
  };
}

function parseBatch(
  parsed: unknown,
  maskText: (raw: string) => string
): GatewayBatch {
  if (!isRecord(parsed)) {
    throw new GatewayClientError({ code: "invalid_response", message: "Gateway batch endpoint returned a non-object response." });
  }
  const id = stringField(parsed, "batch_id", "batchId", "id");
  const status = stringField(parsed, "status");
  if (id === undefined || id === "" || status === undefined || status === "") {
    throw new GatewayClientError({ code: "invalid_response", message: "Gateway batch response is missing id or status." });
  }
  const total = numberField(parsed, "total") ?? 0;
  const maxConcurrency = numberField(parsed, "max_concurrency", "maxConcurrency");
  const orgId = stringField(parsed, "org_id", "orgId");
  const keyId = stringField(parsed, "key_id", "keyId");
  const createdAt = nullableStringField(parsed, "created_at", "createdAt") ?? null;
  const completedAt = nullableStringField(parsed, "completed_at", "completedAt") ?? null;
  const errorCode = stringField(parsed, "error_code", "errorCode");

  const rawResults = field(parsed, "results");
  let results: GatewayBatchItemResult[] | undefined;
  if (Array.isArray(rawResults)) {
    results = [];
    for (let index = 0; index < rawResults.length; index += 1) {
      const item = rawResults[index];
      if (!isRecord(item)) continue;
      const itemIndex = numberField(item, "index") ?? index;
      const itemStatus = stringField(item, "status") ?? "unknown";
      const rawResponse = field(item, "response");
      const rawFailure = stringField(item, "error");
      const maskedFailure = rawFailure !== undefined ? maskText(rawFailure) : undefined;
      const cost = numberField(item, "cost");
      const inputTokens = numberField(item, "input_tokens", "inputTokens");
      const outputTokens = numberField(item, "output_tokens", "outputTokens");
      results.push({
        index: itemIndex,
        status: itemStatus,
        ...(isRecord(rawResponse) ? { response: rawResponse as JsonObject } : {}),
        ...(maskedFailure !== undefined ? { error: maskedFailure } : {}),
        ...(cost !== undefined ? { cost } : {}),
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {})
      });
    }
  }

  const rawSummary = field(parsed, "summary");
  let summary: GatewayBatchSummary | undefined;
  if (isRecord(rawSummary)) {
    summary = {
      totalCost: numberField(rawSummary, "total_cost", "totalCost") ?? 0,
      totalInputTokens: numberField(rawSummary, "total_input_tokens", "totalInputTokens") ?? 0,
      totalOutputTokens: numberField(rawSummary, "total_output_tokens", "totalOutputTokens") ?? 0,
      completed: numberField(rawSummary, "completed") ?? 0,
      failed: numberField(rawSummary, "failed") ?? 0,
      cancelled: numberField(rawSummary, "cancelled") ?? 0
    };
  }

  return {
    id,
    status,
    total,
    ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
    ...(orgId !== undefined ? { orgId } : {}),
    ...(keyId !== undefined ? { keyId } : {}),
    createdAt,
    completedAt,
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(results !== undefined ? { results } : {}),
    ...(summary !== undefined ? { summary } : {})
  };
}

function parseBatchList(parsed: unknown, maskText: (raw: string) => string): GatewayBatchList {
  if (!isRecord(parsed)) {
    throw new GatewayClientError({ code: "invalid_response", message: "Gateway GET /v1/batches returned a non-object response." });
  }
  const rows = field(parsed, "data") ?? field(parsed, "batches");
  if (!Array.isArray(rows)) {
    throw new GatewayClientError({ code: "invalid_response", message: "Gateway GET /v1/batches response is missing a data array." });
  }
  const data = rows.map((row) => parseBatch(row, maskText));
  const hasMore = (field(parsed, "has_more") ?? field(parsed, "hasMore")) === true;
  const nextCursor = stringField(parsed, "next_cursor", "nextCursor", "last_id", "lastId");
  return {
    data,
    hasMore,
    ...(nextCursor !== undefined ? { nextCursor } : {})
  };
}

function parseConnectLink(parsed: unknown): GatewayConnectLink {
  if (!isRecord(parsed)) {
    throw new GatewayClientError({ code: "invalid_response", message: "Connect link endpoint returned a non-object response." });
  }
  const linkId = stringField(parsed, "link_id", "linkId");
  const url = stringField(parsed, "url");
  const expiresAt = stringField(parsed, "expires_at", "expiresAt");
  if (linkId === undefined || linkId === "" || url === undefined || url === "" || expiresAt === undefined || expiresAt === "") {
    throw new GatewayClientError({ code: "invalid_response", message: "Connect link response is missing link_id, url, or expires_at." });
  }
  return { linkId, url, expiresAt };
}

/**
 * Create a typed Future AGI / OpenRouter-compatible Gateway developer client.
 *
 * Reads credentials from `options.apiKey` or `AGENTCC_API_KEY` (via `options.env` or `process.env`),
 * enforces strict HTTPS/loopback URL validation, registers the key with Omega's credential masker,
 * and exposes `getKeyInfo`, `listModels`, `batches`, and `createConnectLink`.
 */
export function createGatewayClient(options: GatewayClientOptions = {}): GatewayClient {
  if (!isRecord(options)) {
    throw new GatewayClientError({ code: "invalid_input", message: "createGatewayClient requires an options object." });
  }

  const envOption = ownField(options, "env");
  if (envOption !== undefined && !isRecord(envOption)) {
    throw new GatewayClientError({ code: "invalid_input", message: "createGatewayClient: env must be an object." });
  }
  const env: Readonly<Record<string, string | undefined>> = envOption !== undefined
    ? (envOption as Readonly<Record<string, string | undefined>>)
    : typeof process !== "undefined"
      ? process.env
      : {};

  const explicitApiKey = ownField(options, "apiKey");
  const envApiKey = ownField(env, ONE_KEY_ENV);
  const rawApiKey = explicitApiKey !== undefined ? explicitApiKey : envApiKey;
  if (typeof rawApiKey !== "string" || rawApiKey.trim() === "") {
    throw new GatewayClientError({
      code: "missing_api_key",
      message: `Gateway API key is required. Pass apiKey or set ${ONE_KEY_ENV}.`
    });
  }
  const apiKey = rawApiKey.trim();
  if (regExpTest(CONTROL_CHARS_RE, apiKey)) {
    throw new GatewayClientError({
      code: "invalid_api_key",
      message: "Gateway API key must not contain control characters."
    });
  }

  const rawSecrets = [...new Set(rawApiKey === apiKey ? [apiKey] : [apiKey, rawApiKey])];
  const secretBox: SecretBox = { values: Object.freeze(rawSecrets) };
  registerClientSecretBox(secretBox);
  const keySpellings = secretValueSpellings(rawSecrets);
  const maskText = (text: string): string => maskGatewayText(text, keySpellings, rawSecrets);

  const explicitBaseUrl = ownField(options, "baseUrl");
  const envBaseUrl = ownField(env, ONE_KEY_GATEWAY_URL_ENV);
  const rawBaseUrl = explicitBaseUrl !== undefined
    ? explicitBaseUrl
    : typeof envBaseUrl === "string" && envBaseUrl.trim() !== ""
      ? envBaseUrl
      : GATEWAY_CLIENT_DEFAULT_BASE_URL;
  if (typeof rawBaseUrl !== "string") {
    throw new GatewayClientError({ code: "invalid_url", message: "baseUrl must be a string." });
  }
  const validatedBase = validateGatewayRootUrl(rawBaseUrl, explicitBaseUrl !== undefined ? "baseUrl" : ONE_KEY_GATEWAY_URL_ENV);
  const apiV1Base = validatedBase.endsWith("/v1") ? validatedBase : `${validatedBase}/v1`;

  const explicitControlPlaneUrl = ownField(options, "controlPlaneUrl");
  let controlPlaneUrl: string;
  if (explicitControlPlaneUrl !== undefined) {
    if (typeof explicitControlPlaneUrl !== "string") {
      throw new GatewayClientError({ code: "invalid_url", message: "controlPlaneUrl must be a string." });
    }
    controlPlaneUrl = validateGatewayRootUrl(explicitControlPlaneUrl, "controlPlaneUrl");
  } else {
    controlPlaneUrl = validatedBase.endsWith("/v1") ? validatedBase.slice(0, -3) : validatedBase;
  }

  const rawTimeout = ownField(options, "timeoutMs");
  const defaultTimeoutMs = rawTimeout !== undefined
    ? validateTimeoutMs(rawTimeout, "timeoutMs")
    : GATEWAY_CLIENT_DEFAULT_TIMEOUT_MS;

  const customFetch = ownField(options, "fetch");
  if (customFetch !== undefined && typeof customFetch !== "function") {
    throw new GatewayClientError({ code: "invalid_input", message: "fetch must be a function." });
  }
  const fetcher: GatewayClientFetch = customFetch !== undefined
    ? (customFetch as GatewayClientFetch)
    : (input, init) => globalThis.fetch(input, init);

  const isSignalAborted = (sig: AbortSignal | undefined): boolean => sig?.aborted === true;

  async function requestJson(
    method: "GET" | "POST",
    url: string,
    body?: JsonObject,
    callOptions?: GatewayCallOptions
  ): Promise<unknown> {
    // Keep secretBox strongly reachable for the lifetime of every client method.
    void secretBox;
    const callerSignal = callOptions !== undefined ? ownField(callOptions, "signal") : undefined;
    const callTimeout = callOptions !== undefined ? ownField(callOptions, "timeoutMs") : undefined;
    const timeoutMs = callTimeout !== undefined ? validateTimeoutMs(callTimeout, "timeoutMs") : defaultTimeoutMs;

    if (isSignalAborted(callerSignal)) {
      throw new GatewayClientError({
        code: "aborted",
        status: 0,
        message: "Gateway request was aborted."
      });
    }

    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = callerSignal !== undefined ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;

    const headers: Record<string, string> = {
      authorization: `Bearer ${apiKey}`,
      accept: "application/json"
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json; charset=utf-8";
    }

    let response: Response;
    try {
      response = await fetcher(url, {
        method,
        headers,
        redirect: "error",
        signal,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
    } catch {
      if (isSignalAborted(callerSignal)) {
        throw new GatewayClientError({
          code: "aborted",
          status: 0,
          message: "Gateway request was aborted."
        });
      }
      if (timeoutSignal.aborted) {
        throw new GatewayClientError({
          code: "timeout",
          status: 0,
          message: `Gateway request timed out after ${timeoutMs} ms.`
        });
      }
      throw new GatewayClientError({
        code: "network_error",
        status: 0,
        message: "Gateway network request failed."
      });
    }

    const requestId = response.headers.get("x-request-id") ?? response.headers.get("x-agentcc-request-id") ?? undefined;
    const maskedRequestId = requestId !== undefined ? maskText(requestId) : undefined;

    if (!response.ok) {
      const rawErrorBody = await readBoundedText(response, MAX_ERROR_BODY_BYTES);
      const maskedBody = maskText(rawErrorBody.text);
      const parsedError = parseMaskedErrorEnvelope(maskedBody);
      const code = httpErrorCode(response.status);
      const retryAfterMs = retryAfterMsFromHeaders(response.headers);
      const summary = parsedError.detail !== undefined
        ? `Gateway request failed (${response.status}): ${parsedError.detail}`
        : `Gateway request failed with HTTP ${response.status}.`;
      throw new GatewayClientError({
        code,
        status: response.status,
        message: maskText(summary),
        ...(parsedError.gatewayCode !== undefined ? { gatewayCode: maskText(parsedError.gatewayCode) } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        ...(maskedRequestId !== undefined ? { requestId: maskedRequestId } : {})
      });
    }

    let rawText: string;
    try {
      rawText = await response.text();
    } catch {
      if (isSignalAborted(callerSignal)) {
        throw new GatewayClientError({ code: "aborted", status: 0, message: "Gateway request was aborted." });
      }
      if (timeoutSignal.aborted) {
        throw new GatewayClientError({ code: "timeout", status: 0, message: `Gateway request timed out after ${timeoutMs} ms.` });
      }
      throw new GatewayClientError({ code: "invalid_response", status: response.status, message: "Failed to read gateway response body." });
    }

    try {
      return JSON.parse(rawText);
    } catch {
      throw new GatewayClientError({
        code: "invalid_response",
        status: response.status,
        message: "Gateway returned invalid JSON.",
        ...(maskedRequestId !== undefined ? { requestId: maskedRequestId } : {})
      });
    }
  }

  const batches: GatewayBatchClient = {
    async create(input: GatewayBatchCreateInput, callOptions?: GatewayCallOptions): Promise<GatewayBatch> {
      if (!isRecord(input)) {
        throw new GatewayClientError({ code: "invalid_input", message: "batches.create requires an input object." });
      }
      const requests = ownField(input, "requests");
      if (!Array.isArray(requests) || requests.length === 0) {
        throw new GatewayClientError({ code: "invalid_input", message: "batches.create requires a non-empty requests array." });
      }
      for (const item of requests) {
        if (!isRecord(item)) {
          throw new GatewayClientError({ code: "invalid_input", message: "batches.create requests entries must be JSON objects." });
        }
      }
      const maxConcurrency = ownField(input, "maxConcurrency");
      if (maxConcurrency !== undefined && (typeof maxConcurrency !== "number" || !Number.isSafeInteger(maxConcurrency) || maxConcurrency <= 0)) {
        throw new GatewayClientError({ code: "invalid_input", message: "batches.create maxConcurrency must be a positive integer." });
      }
      const metadata = ownField(input, "metadata");
      if (metadata !== undefined && !isRecord(metadata)) {
        throw new GatewayClientError({ code: "invalid_input", message: "batches.create metadata must be a JSON object." });
      }
      const payload: JsonObject = {
        requests: requests as JsonObject[],
        ...(maxConcurrency !== undefined ? { max_concurrency: maxConcurrency } : {}),
        ...(metadata !== undefined ? { metadata: metadata as JsonObject } : {})
      };
      const response = await requestJson("POST", `${apiV1Base}/batches`, payload, callOptions);
      return parseBatch(response, maskText);
    },

    async get(batchId: string, callOptions?: GatewayCallOptions): Promise<GatewayBatch> {
      const id = validateBatchId(batchId);
      const response = await requestJson("GET", `${apiV1Base}/batches/${encodeURIComponent(id)}`, undefined, callOptions);
      return parseBatch(response, maskText);
    },

    async list(opts?: GatewayBatchListOptions, callOptions?: GatewayCallOptions): Promise<GatewayBatchList> {
      const url = new URL(`${apiV1Base}/batches`);
      if (opts !== undefined) {
        if (!isRecord(opts)) {
          throw new GatewayClientError({ code: "invalid_input", message: "batches.list options must be an object." });
        }
        const status = ownField(opts, "status");
        if (status !== undefined) {
          if (typeof status !== "string" || status.trim() === "") {
            throw new GatewayClientError({ code: "invalid_input", message: "batches.list status must be a non-empty string." });
          }
          url.searchParams.set("status", status.trim());
        }
        const limit = ownField(opts, "limit");
        if (limit !== undefined) {
          if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit <= 0) {
            throw new GatewayClientError({ code: "invalid_input", message: "batches.list limit must be a positive integer." });
          }
          url.searchParams.set("limit", String(limit));
        }
        const after = ownField(opts, "after");
        if (after !== undefined) {
          if (typeof after !== "string" || after.trim() === "") {
            throw new GatewayClientError({ code: "invalid_input", message: "batches.list after must be a non-empty string." });
          }
          url.searchParams.set("after", after.trim());
        }
      }
      const response = await requestJson("GET", url.toString(), undefined, callOptions);
      return parseBatchList(response, maskText);
    },

    async cancel(batchId: string, callOptions?: GatewayCallOptions): Promise<GatewayBatch> {
      const id = validateBatchId(batchId);
      const response = await requestJson("POST", `${apiV1Base}/batches/${encodeURIComponent(id)}/cancel`, undefined, callOptions);
      return parseBatch(response, maskText);
    }
  };

  return {
    baseUrl: apiV1Base,
    controlPlaneUrl,
    async getKeyInfo(callOptions?: GatewayCallOptions): Promise<GatewayKeyInfo> {
      const response = await requestJson("GET", `${apiV1Base}/key`, undefined, callOptions);
      return parseKeyInfo(response);
    },
    async listModels(callOptions?: GatewayCallOptions): Promise<GatewayModelList> {
      const response = await requestJson("GET", `${apiV1Base}/models`, undefined, callOptions);
      return parseModelList(response);
    },
    batches,
    async createConnectLink(input: GatewayConnectLinkInput, callOptions?: GatewayCallOptions): Promise<GatewayConnectLink> {
      if (!isRecord(input)) {
        throw new GatewayClientError({ code: "invalid_input", message: "createConnectLink requires an input object." });
      }
      const externalUserId = ownField(input, "externalUserId");
      if (typeof externalUserId !== "string" || externalUserId.trim() === "") {
        throw new GatewayClientError({ code: "invalid_input", message: "createConnectLink requires a non-empty externalUserId." });
      }
      const serverId = ownField(input, "serverId");
      if (typeof serverId !== "string" || serverId.trim() === "") {
        throw new GatewayClientError({ code: "invalid_input", message: "createConnectLink requires a non-empty serverId." });
      }
      const rawReturnUrl = ownField(input, "returnUrl");
      if (typeof rawReturnUrl !== "string") {
        throw new GatewayClientError({ code: "invalid_url", message: "createConnectLink requires a returnUrl string." });
      }
      const returnUrl = validateRedirectUrl(rawReturnUrl, "returnUrl");
      const rawSuccessRedirectUri = ownField(input, "successRedirectUri");
      let successRedirectUri: string | undefined;
      if (rawSuccessRedirectUri !== undefined) {
        if (typeof rawSuccessRedirectUri !== "string") {
          throw new GatewayClientError({ code: "invalid_url", message: "successRedirectUri must be a string." });
        }
        successRedirectUri = validateRedirectUrl(rawSuccessRedirectUri, "successRedirectUri");
      }
      const payload: JsonObject = {
        external_user_id: externalUserId.trim(),
        server_id: serverId.trim(),
        return_url: returnUrl,
        ...(successRedirectUri !== undefined ? { success_redirect_uri: successRedirectUri } : {})
      };
      const response = await requestJson("POST", `${controlPlaneUrl}/agentcc/connect-links/`, payload, callOptions);
      return parseConnectLink(response);
    }
  };
}
