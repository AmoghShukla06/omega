/**
 * Turn a raw provider failure into an actionable message. Common auth, plan, provider, and network
 * failures each get one plain line of "what happened" plus the ONE fix action. Raw provider
 * details are withheld except for a short, redacted reason on entitlement failures.
 */
import { managedRefusalAdvice } from "./managed-settings.js";
import { isModelUnavailableError } from "./model-unavailable-error.js";
import { safeTuiDetailText } from "./tui/error-safety.js";

export { isModelUnavailableError };

/** Closed set shared by the decorator, gateway and notification policy. */
export const CLASSIFIED_TURN_FAILURE_HEADLINES = Object.freeze({
  revoked: "Message failed: this OAuth session was revoked or replaced.",
  auth: "Message failed: the AI provider rejected the current credential.",
  entitlement: "Message failed: your account is not allowed to use this model or route.",
  model: "Message failed: this model is not available on your account.",
  usage: "Message failed: your provider plan's usage limit has been reached.",
  quota: "Message failed: your provider account is out of credit.",
  rate: "Message failed: the AI provider is rate-limiting or overloaded right now.",
  temporary: "Message failed: the AI provider hit a temporary request error.",
  reasoningRepetition: "Message failed: the provider stopped reasoning after detecting repeated text.",
  safety: "Message failed: blocked by the AI provider's safety policy.",
  stalled: "Message failed: the model stream stalled before finishing.",
  network: "Message failed: couldn't reach the AI provider."
} as const);

export type ClassifiedTurnFailureHeadline = (typeof CLASSIFIED_TURN_FAILURE_HEADLINES)[keyof typeof CLASSIFIED_TURN_FAILURE_HEADLINES];

/** Exact first-line membership only: neither a raw suffix nor a details line grants classification. */
export function classifiedTurnFailureHeadline(firstLine: string): ClassifiedTurnFailureHeadline | undefined {
  return Object.values(CLASSIFIED_TURN_FAILURE_HEADLINES).find((headline) => headline === firstLine);
}

/** True when `code` appears as a whole number, not inside a port or an id (`:52999` is not a 529). */
function hasStatusCode(message: string, code: string): boolean {
  return new RegExp(`(^|[^0-9])${code}([^0-9]|$)`).test(message);
}

/** True when a turn-error message looks like a provider AUTH failure (401 / invalid credentials). */
export function isAuthError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    hasStatusCode(m, "401") ||
    m.includes("authentication_error") ||
    m.includes("invalid authentication") ||
    m.includes("invalid api key") ||
    m.includes("unauthorized") ||
    m.includes("invalid x-api-key") ||
    m.includes("were signed out or removed") ||
    m.includes("signed out — /login")
  );
}

/** True when an account, workspace, license, or model route is not permitted. Never treats this as a bad API key. */
export function isEntitlementError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    hasStatusCode(m, "403") ||
    m.includes("forbidden") ||
    m.includes("license") ||
    m.includes("licence") ||
    m.includes("entitl") ||
    // A 400 or 422 that names something "not allowed" refused the request (a parameter), not the account.
    (m.includes("not allowed") && !hasStatusCode(m, "400") && !hasStatusCode(m, "422")) ||
    m.includes("workspace policy") ||
    m.includes("organization policy") ||
    m.includes("organisation policy") ||
    m.includes("org policy")
  );
}

/** True when OAuth was explicitly invalidated, rather than merely rejected as an unknown 401. */
export function isRevokedOAuthError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    m.includes("token_revoked") ||
    m.includes("invalidated oauth token") ||
    m.includes("oauth token revoked") ||
    m.includes("oauth session revoked")
  );
}

/** True when a subscription/account usage window is exhausted until a provider reset. */
export function isUsageLimitError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    m.includes("usage_limit_reached") ||
    m.includes("usage limit reached") ||
    m.includes("usage limit has been reached") ||
    m.includes("plan usage limit")
  );
}

/** True when account-level quota or credit is exhausted (an immediate retry won't help). */
export function isQuotaError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    isUsageLimitError(message) ||
    m.includes("insufficient_quota") ||
    m.includes("insufficient quota") ||
    m.includes("exceeded your current quota") ||
    m.includes("quota exhausted") ||
    m.includes("quota_exhausted") ||
    m.includes("out of credit") ||
    m.includes("credit balance") ||
    m.includes("billing") ||
    m.includes("payment required") ||
    hasStatusCode(m, "402")
  );
}

/** True when the provider is rate-limiting or overloaded (transient — waiting helps). */
export function isRateLimitError(message: string): boolean {
  if (isModelUnavailableError(message)) return false;
  const m = message.toLowerCase();
  return (
    hasStatusCode(m, "429") ||
    m.includes("rate limit") ||
    m.includes("rate-limit") ||
    m.includes("rate_limit") ||
    m.includes("too many requests") ||
    m.includes("overloaded") ||
    hasStatusCode(m, "503") ||
    hasStatusCode(m, "529") ||
    m.includes("service unavailable") ||
    m.includes("temporarily unavailable")
  );
}

/** True when a provider stopped its reasoning stream after detecting repeated text. */
export function isReasoningRepetitionError(message: string): boolean {
  const m = message.toLowerCase();
  const hasReasoning = m.includes("reasoning");
  const hasRepetition = m.includes("repetition") || m.includes("repeated") || m.includes("short-phrase");
  const hasAbort = /\b(?:abort(?:ed|s)?|stop(?:ped|s)?|terminat(?:ed|es)|fail(?:ed|ure)|detect(?:ed|ion)|fired)\b/u.test(m);
  return hasReasoning && hasRepetition && hasAbort;
}

/** True when the provider says the request hit a temporary processing error. */
export function isTemporaryProviderRequestError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    m.includes("retry your request") ||
    (m.includes("error occurred while processing your request") && m.includes("request id"))
  );
}

/** True when the provider blocked the message under its safety, cyber, or content policy (M10K-005). */
export function isSafetyRefusalError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    m.includes("cyber safeguards") ||
    m.includes("claude refusal") ||
    m.includes("safety policy") ||
    m.includes("safety filter") ||
    m.includes("content_policy") ||
    m.includes("content policy") ||
    m.includes("content_filter") ||
    m.includes("usage policy") ||
    m.includes("flagged this message") ||
    m.includes("blocked by safety") ||
    /\brefusal\s*\(/i.test(message)
  );
}

/** True when a streaming model response stalled before completing (M10K-005). */
export function isStreamStallError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    m.includes("stream stalled") ||
    m.includes("model stream stalled") ||
    m.includes("stalled while")
  );
}

/** Certificate verification codes that waiting cannot repair with the current trust store. */
const DETERMINISTIC_TLS_VERIFICATION_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

function hasTlsCertificateVerificationMessage(message: string): boolean {
  return TLS_CERTIFICATE_VERIFICATION_MESSAGES.some((pattern) => regExpTest(pattern, message));
}

/** True when the provider endpoint's certificate cannot be verified with the current trust store. */
export function isTlsCertificateVerificationError(error: unknown): boolean {
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  while (pending.length > 0 && seen.size < 32) {
    const current = pending.shift();
    if (typeof current === "string") {
      if (hasTlsCertificateVerificationMessage(current)) return true;
      continue;
    }
    if (current === null || (typeof current !== "object" && typeof current !== "function")) continue;
    if (seen.has(current)) continue;
    seen.add(current);
    const code = readTlsErrorProperty(current, "code");
    if (typeof code === "string" && DETERMINISTIC_TLS_VERIFICATION_CODES.has(code.toUpperCase())) return true;
    const message = readTlsErrorProperty(current, "message");
    if (typeof message === "string" && (DETERMINISTIC_TLS_VERIFICATION_CODES.has(message.toUpperCase()) || hasTlsCertificateVerificationMessage(message))) return true;
    const cause = readTlsErrorProperty(current, "cause");
    if (cause !== undefined) pending.push(cause);
  }
  return false;
}

function readTlsErrorProperty(error: object | Function, key: string): unknown {
  try {
    return (error as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/** The same redacted setup card is used by turn failures and startup/hydration failures. */
export function formatTlsSetupCard(scope: "turn" | "startup", code?: string): string {
  const startup = scope === "startup";
  const lines = [
    `${startup ? "Startup failed" : "Message failed"}: Omega could not verify the selected provider endpoint's TLS certificate.`,
    `Fix: install the provider's root CA in the system trust store, or set NODE_EXTRA_CA_CERTS to a CA bundle path, then ${startup ? "start omega again" : "resend"}.`,
    "Details withheld."
  ];
  if (code !== undefined) lines.push(`[${code}]`);
  return lines.join("\n");
}

/** True when the failure never reached the provider (DNS/socket/timeout — a local network problem). */
export function isNetworkError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    isStreamStallError(message) ||
    m.includes("econnrefused") ||
    m.includes("econnreset") ||
    m.includes("etimedout") ||
    m.includes("enotfound") ||
    m.includes("eai_again") ||
    m.includes("epipe") ||
    m.includes("fetch failed") ||
    m.includes("socket hang up") ||
    m.includes("network error") ||
    m.includes("network timeout") ||
    m.includes("network failure") ||
    m.includes("timed out")
  );
}

const PROVIDER_REASON_KEYS = ["message", "detail", "reason", "description"] as const;

function providerReasonFromPayload(value: unknown, depth = 0): string | undefined {
  if (depth > 4 || value === null) return undefined;
  if (typeof value === "string") return value.trim() || undefined;
  if (typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const reason = providerReasonFromPayload(item, depth + 1);
      if (reason !== undefined) return reason;
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  for (const key of ["error", "errors"] as const) {
    const reason = providerReasonFromPayload(record[key], depth + 1);
    if (reason !== undefined) return reason;
  }
  for (const key of PROVIDER_REASON_KEYS) {
    const candidate = record[key];
    if (typeof candidate === "string" && candidate.trim().length > 0) return candidate.trim();
  }
  return undefined;
}

/**
 * Provider-written text as one display line: saved keys and credential-named environment values are masked in the whole
 * text, before it is cut to `maxChars`, so a cut never leaves part of one.
 */
function providerDisplayText(text: string, maxChars: number): string {
  return safeTuiDetailText(maskEchoedValue(safeTuiDetailText(text, Number.POSITIVE_INFINITY)), maxChars);
}

/** Extract only a provider's reason field; never render a request or the raw error envelope. */
function providerReasonExcerpt(message: string): string {
  const start = message.indexOf("{");
  const end = message.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const reason = providerReasonFromPayload(JSON.parse(message.slice(start, end + 1)));
      if (reason !== undefined) return providerDisplayText(reason, 160);
    } catch {
      // Fall through to the first-line fallback for non-JSON provider errors.
    }
  }

  const firstLine = message.split(/\r?\n/u).find((line) => line.trim().length > 0) ?? "";
  const reason = firstLine
    .replace(/^Model provider \S+ failed:\s*/iu, "")
    .replace(/^(?:HTTP\s*)?\d{3}\s*/iu, "")
    .replace(/^[:,-]\s*/u, "")
    .trim();
  return providerDisplayText(
    reason.length > 0 && !/^[{[]/u.test(reason) ? reason : "the provider did not include a readable reason",
    160,
  );
}


export interface ProviderUsageStatus {
  readonly limitRequests?: number;
  readonly remainingRequests?: number;
  readonly limitTokens?: number;
  readonly remainingTokens?: number;
  readonly resetAtMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function finiteNonNegative(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function providerPayload(message: string): unknown {
  const start = message.indexOf("{");
  if (start < 0) return undefined;
  try {
    return JSON.parse(message.slice(start)) as unknown;
  } catch {
    return undefined;
  }
}

export interface ProviderTurnDiagnostic {
  readonly route: string;
  readonly status: number;
  readonly cause: string;
  readonly next: string;
}

function ownErrorField(error: unknown, key: string): unknown {
  if (error === null || typeof error !== "object") return undefined;
  try {
    return Object.prototype.hasOwnProperty.call(error, key) ? (error as Record<string, unknown>)[key] : undefined;
  } catch {
    return undefined;
  }
}

function isAsciiDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

function isAsciiWordChar(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isSpaceChar(ch: string | undefined): boolean {
  return ch !== undefined && ch.trim() === "";
}

function extractStatusFromMessage(message: string): number | undefined {
  const lower = message.toLowerCase();
  const keywords = ["failed", "status code", "status"] as const;
  let i = 0;
  while (i < lower.length) {
    let matchedLen = 0;
    for (const keyword of keywords) {
      if (
        lower.startsWith(keyword, i) &&
        !isAsciiWordChar(lower[i - 1]) &&
        !isAsciiWordChar(lower[i + keyword.length])
      ) {
        matchedLen = keyword.length;
        break;
      }
    }
    if (matchedLen === 0) {
      i += 1;
      continue;
    }
    let pos = i + matchedLen;
    while (pos < lower.length && isSpaceChar(lower[pos])) pos += 1;
    if (pos < lower.length && (lower[pos] === ":" || lower[pos] === "=")) {
      pos += 1;
      while (pos < lower.length && isSpaceChar(lower[pos])) pos += 1;
    }
    if (
      pos + 3 <= lower.length &&
      isAsciiDigit(lower[pos]) &&
      isAsciiDigit(lower[pos + 1]) &&
      isAsciiDigit(lower[pos + 2]) &&
      !isAsciiWordChar(lower[pos + 3])
    ) {
      return Number(lower.slice(pos, pos + 3));
    }
    i = Math.max(i + matchedLen, pos);
  }
  return undefined;
}

function providerRouteFromMessage(message: string): string | undefined {
  const prefix = "model provider";
  const lower = message.toLowerCase();
  if (!lower.startsWith(prefix)) return undefined;
  let start = prefix.length;
  while (start < message.length && isSpaceChar(message[start])) start += 1;
  if (start === prefix.length) return undefined;
  let lineEnd = message.length;
  const lf = message.indexOf("\n", start);
  const cr = message.indexOf("\r", start);
  if (lf >= 0 && lf < lineEnd) lineEnd = lf;
  if (cr >= 0 && cr < lineEnd) lineEnd = cr;
  let searchFrom = start;
  while (searchFrom < lineEnd) {
    const failedIdx = lower.indexOf("failed:", searchFrom);
    if (failedIdx < 0 || failedIdx >= lineEnd) return undefined;
    let end = failedIdx;
    while (end > start && isSpaceChar(message[end - 1])) end -= 1;
    if (end < failedIdx && end > start) {
      return message.slice(start, end);
    }
    searchFrom = failedIdx + 1;
  }
  return undefined;
}

function providerStatus(error: unknown, message: string): number | undefined {
  for (const key of ["status", "statusCode", "httpStatus"]) {
    const value = ownErrorField(error, key);
    if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599) return value;
  }
  return extractStatusFromMessage(message);
}

function providerRoute(error: unknown, message: string): string {
  const explicit = ["route", "providerId", "provider", "id"]
    .map((key) => ownErrorField(error, key))
    .find((value): value is string => typeof value === "string" && value.trim().length > 0);
  const fromMessage = providerRouteFromMessage(message);
  const raw = (explicit ?? fromMessage ?? "unknown").trim().replace(/\s+/g, " ");
  const url = /(?:^|:)(https?):\/\/([^/?#\s]+)/iu.exec(raw);
  if (url !== null) {
    const rawHost = url[2] ?? "unknown";
    const atIdx = rawHost.lastIndexOf("@");
    const host = atIdx >= 0 ? `[redacted]@${rawHost.slice(atIdx + 1)}` : rawHost;
    return `${url[1]}://${host}`.slice(0, 100);
  }
  const queryIdx = raw.indexOf("?");
  const hashIdx = raw.indexOf("#");
  const stripAt = queryIdx >= 0 && hashIdx >= 0 ? Math.min(queryIdx, hashIdx) : Math.max(queryIdx, hashIdx);
  const withoutQueryOrHash = stripAt >= 0 ? raw.slice(0, stripAt) : raw;
  const safeRoute = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/u.exec(withoutQueryOrHash);
  return safeRoute?.[0] ?? "custom";
}

function providerDiagnosticCause(status: number, message: string): Pick<ProviderTurnDiagnostic, "cause" | "next"> {
  if (isRevokedOAuthError(message) || isAuthError(message) || status === 401) {
    return { cause: "authentication", next: "reauthenticate with /login or check the API key" };
  }
  if (status === 403) {
    return { cause: "access_denied", next: "check provider entitlement or workspace policy" };
  }
  if (isUsageLimitError(message)) {
    return { cause: "usage_limit", next: "wait for the usage window to reset or switch providers" };
  }
  if (isQuotaError(message) || status === 402) {
    return { cause: "quota", next: "top up provider credit or switch providers" };
  }
  if (isRateLimitError(message) || status === 429 || status === 503 || status === 529) {
    return { cause: "rate_limit", next: "wait for the provider to recover, then resend" };
  }
  if (isNetworkError(message)) {
    return { cause: "network", next: "check the endpoint and network, then resend" };
  }
  if (status === 404) {
    return { cause: "model_or_endpoint_not_found", next: "check the model name and base URL" };
  }
  if (status === 400 || status === 422) {
    return { cause: "invalid_request", next: "check the request and provider configuration" };
  }
  if (isTemporaryProviderRequestError(message) || status === 408 || status >= 500) {
    return { cause: "temporary_provider_error", next: "retry after checking provider status" };
  }
  return { cause: "provider_error", next: "check the provider status and base URL" };
}

/**
 * Build a small, safe diagnosis from typed HTTP metadata and the provider route prefix.
 * Provider response bodies stay withheld; only the status, route label and a fixed action cross
 * the terminal boundary. This also works for custom providers because it does not use a vendor list.
 */
export function providerTurnDiagnostic(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : String(error ?? "");
  const status = providerStatus(error, message);
  if (status === undefined) return undefined;
  const classification = providerDiagnosticCause(status, message);
  const diagnostic: ProviderTurnDiagnostic = {
    route: providerRoute(error, message),
    status,
    ...classification
  };
  return `Diagnosis: route=${diagnostic.route} · status=HTTP ${diagnostic.status} · cause=${diagnostic.cause} · next=${diagnostic.next}`;
}

function bodyUsageStatus(message: string, now: number): ProviderUsageStatus | undefined {
  const payload = providerPayload(message);
  if (!isRecord(payload)) return undefined;
  let limitRequests: number | undefined;
  let remainingRequests: number | undefined;
  let limitTokens: number | undefined;
  let remainingTokens: number | undefined;
  let resetAtMs: number | undefined;
  const visit = (value: unknown, depth: number): void => {
    if (depth > 8 || !isRecord(value)) return;
    for (const [key, child] of Object.entries(value)) {
      const name = key.toLowerCase().replace(/[- ]/g, "_");
      const number = finiteNonNegative(child);
      if (number !== undefined) {
        if (name.includes("remaining") && name.includes("request")) remainingRequests ??= number;
        else if (name.includes("limit") && name.includes("request")) limitRequests ??= number;
        else if (name.includes("remaining") && name.includes("token")) remainingTokens ??= number;
        else if (name.includes("limit") && name.includes("token")) limitTokens ??= number;
        else if (name === "resets_in_seconds" || name === "reset_in_seconds" || name === "retry_after") resetAtMs ??= now + number * 1000;
      } else if (typeof child === "string" && (name === "reset_at" || name === "resets_at" || name === "reset")) {
        const parsed = Date.parse(child);
        if (Number.isFinite(parsed)) resetAtMs ??= parsed;
      }
      visit(child, depth + 1);
    }
  };
  visit(payload, 0);
  if (limitRequests === undefined && remainingRequests === undefined && limitTokens === undefined && remainingTokens === undefined && resetAtMs === undefined) return undefined;
  return {
    ...(limitRequests !== undefined ? { limitRequests } : {}),
    ...(remainingRequests !== undefined ? { remainingRequests } : {}),
    ...(limitTokens !== undefined ? { limitTokens } : {}),
    ...(remainingTokens !== undefined ? { remainingTokens } : {}),
    ...(resetAtMs !== undefined ? { resetAtMs } : {})
  };
}

function mergeProviderUsage(left: ProviderUsageStatus | undefined, right: ProviderUsageStatus | undefined): ProviderUsageStatus | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return {
    ...(left.limitRequests !== undefined || right.limitRequests !== undefined ? { limitRequests: left.limitRequests ?? right.limitRequests } : {}),
    ...(left.remainingRequests !== undefined || right.remainingRequests !== undefined ? { remainingRequests: left.remainingRequests ?? right.remainingRequests } : {}),
    ...(left.limitTokens !== undefined || right.limitTokens !== undefined ? { limitTokens: left.limitTokens ?? right.limitTokens } : {}),
    ...(left.remainingTokens !== undefined || right.remainingTokens !== undefined ? { remainingTokens: left.remainingTokens ?? right.remainingTokens } : {}),
    ...(left.resetAtMs !== undefined || right.resetAtMs !== undefined ? { resetAtMs: left.resetAtMs ?? right.resetAtMs } : {})
  };
}

/** Extract value-free allowance/reset facts from a provider error or its JSON body. */
export function providerUsageStatusFromError(error: unknown, now: number = Date.now()): ProviderUsageStatus | undefined {
  const message = typeof error === "string" ? error : error instanceof Error ? error.message : undefined;
  const typed = isRecord(error) && isRecord(error.rateLimit) ? error.rateLimit : undefined;
  const typedLimitRequests = typed === undefined ? undefined : finiteNonNegative(typed.limitRequests);
  const typedRemainingRequests = typed === undefined ? undefined : finiteNonNegative(typed.remainingRequests);
  const typedLimitTokens = typed === undefined ? undefined : finiteNonNegative(typed.limitTokens);
  const typedRemainingTokens = typed === undefined ? undefined : finiteNonNegative(typed.remainingTokens);
  const typedResetAtMs = typed === undefined ? undefined : finiteNonNegative(typed.resetAtMs);
  const typedStatus = typed === undefined ? undefined : {
    ...(typedLimitRequests !== undefined ? { limitRequests: typedLimitRequests } : {}),
    ...(typedRemainingRequests !== undefined ? { remainingRequests: typedRemainingRequests } : {}),
    ...(typedLimitTokens !== undefined ? { limitTokens: typedLimitTokens } : {}),
    ...(typedRemainingTokens !== undefined ? { remainingTokens: typedRemainingTokens } : {}),
    ...(typedResetAtMs !== undefined ? { resetAtMs: typedResetAtMs } : {})
  } satisfies ProviderUsageStatus;
  return mergeProviderUsage(typedStatus, message === undefined ? undefined : bodyUsageStatus(message, now));
}

/** A short provider explanation is useful; credentials and bearer values are not. */
function providerShortMessage(message: string): string | undefined {
  const payload = providerPayload(message);
  if (!isRecord(payload)) return undefined;
  let found: string | undefined;
  const visit = (value: unknown, depth: number): void => {
    if (found !== undefined || depth > 8 || !isRecord(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (key.toLowerCase() === "message" && typeof child === "string" && child.trim() !== "") {
        found = child;
        return;
      }
      visit(child, depth + 1);
      if (found !== undefined) return;
    }
  };
  visit(payload, 0);
  if (found === undefined) return undefined;
  return providerDisplayText(found.trim(), 180);
}

export function formatProviderUsageStatus(status: ProviderUsageStatus, now: number = Date.now()): string {
  const allowances: string[] = [];
  if (status.remainingRequests !== undefined) allowances.push(`${status.remainingRequests}${status.limitRequests !== undefined ? ` of ${status.limitRequests}` : ""} requests remaining`);
  if (status.remainingTokens !== undefined) allowances.push(`${status.remainingTokens}${status.limitTokens !== undefined ? ` of ${status.limitTokens}` : ""} tokens remaining`);
  const reset = status.resetAtMs !== undefined && Number.isFinite(status.resetAtMs)
    ? `reset at ${new Date(status.resetAtMs).toISOString()}${status.resetAtMs > now ? "" : " (now)"}`
    : undefined;
  return [...allowances, reset].filter((part): part is string => part !== undefined).join(" · ");
}

function withDetails(lines: readonly string[], message?: string, status?: ProviderUsageStatus): string {
  const extras: string[] = [];
  if (message !== undefined) {
    const provider = providerShortMessage(message);
    if (provider !== undefined) extras.push(`Provider: ${provider}`);
  }
  const usage = status ?? (message === undefined ? undefined : providerUsageStatusFromError(message));
  if (usage !== undefined) {
    const summary = formatProviderUsageStatus(usage);
    if (summary !== "") extras.push(`Allowance: ${summary}`);
  }
  return [...lines, ...extras, "Details withheld."].join("\n");
}

/**
 * Decorate a turn-error message: what happened in plain words first, the one fix action second,
 * and the withholding notice last. Unclassified errors keep the existing model-selection action.
 * A rejected or revoked credential shows none of the provider's text.
 */
export function decorateTurnError(message: string, metadata?: ProviderUsageStatus): string {
  const status = mergeProviderUsage(metadata, providerUsageStatusFromError(message));
  const managedAdvice = managedRefusalAdvice(message);
  if (managedAdvice !== undefined) {
    return withDetails([
      "Message failed: blocked by managed policy.",
      `Fix: ${managedAdvice}`
    ], undefined, status);
  }
  if (isRevokedOAuthError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.revoked,
      "Fix: type /login to sign in again, then resend."
    ], undefined, status);
  }
  if (isAuthError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.auth,
      "Fix: type /login to sign in again or choose an API key."
    ], undefined, status);
  }
  if (isSafetyRefusalError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.safety,
      "Fix: revise the prompt to avoid restricted or policy-flagged content."
    ], message, status);
  }
  if (isEntitlementError(message)) {
    return [
      CLASSIFIED_TURN_FAILURE_HEADLINES.entitlement,
      "Fix: check your plan or workspace admin policy, pick another model, or use another sign-in.",
      `Provider reason: ${providerReasonExcerpt(message)}`
    ].join("\n");
  }
  if (isTlsCertificateVerificationError(message)) {
    return formatTlsSetupCard("turn");
  }
  if (isModelUnavailableError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.model,
      "Fix: pick another model with /model, or check that your account's plan includes this one."
    ]);
  }
  if (isUsageLimitError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.usage,
      "Fix: wait for the provider's usage window to reset, or switch providers with /login."
    ], message, status);
  }
  if (isQuotaError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.quota,
      "Fix: add credit with your provider, or switch providers with /login."
    ], message, status);
  }
  if (isRateLimitError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.rate,
      "Fix: wait a minute and resend, or switch models with /model."
    ], message, status);
  }
  if (isReasoningRepetitionError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.reasoningRepetition,
      "Fix: retry without replayed reasoning, or type /new for a fresh conversation; switch models with /model if it repeats."
    ]);
  }
  if (isTemporaryProviderRequestError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.temporary,
      "Fix: resend the request, or switch models with /model if it keeps happening."
    ], message, status);
  }
  if (isStreamStallError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.stalled,
      "Fix: resend the request, or check your connection and provider status."
    ], message, status);
  }
  if (isNetworkError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.network,
      "Fix: check your internet connection and resend."
    ], message, status);
  }
  return withDetails([
    "Message failed.",
    "Use /model to choose another model."
  ], message, status);
}

// The certificate-verification messages, tested with the RegExp method captured when own-fields.ts loaded, so a
// replaced RegExp.prototype.test cannot decide which hint is shown. Declared last so the lines above keep their numbers.
const TLS_CERTIFICATE_VERIFICATION_MESSAGES: readonly RegExp[] = [
  /\b(?:CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|DEPTH_ZERO_SELF_SIGNED_CERT|ERR_TLS_CERT_ALTNAME_INVALID|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|UNABLE_TO_VERIFY_LEAF_SIGNATURE)\b/iu,
  /certificate (?:has expired|is not yet valid|verify failed|verification failed)/iu,
  /self[- ]signed certificate/iu,
  /unable to (?:get local issuer certificate|verify (?:the )?(?:first )?certificate)/iu,
  /hostname\/(?:ip )?does not match certificate/iu
];
import { regExpTest } from "../own-fields.js";
import { maskEchoedValue } from "../environment-variable-name.js";
