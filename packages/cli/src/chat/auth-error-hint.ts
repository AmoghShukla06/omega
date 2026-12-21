/**
 * Turn a raw provider failure into an actionable message. Common auth, plan, provider, and network
 * failures each get one plain line of "what happened" plus the ONE fix action. Raw provider
 * details are withheld: redacting free text cannot reliably delimit a multi-word secret.
 */
import { claudeCodeTurnFailure } from "./claude-code-turn-error.js";

/** Closed set shared by the decorator, gateway and notification policy. */
export const CLASSIFIED_TURN_FAILURE_HEADLINES = Object.freeze({
  revoked: "Message failed: this OAuth session was revoked or replaced.",
  auth: "Message failed: the AI provider rejected the current credential.",
  usage: "Message failed: your provider plan's usage limit has been reached.",
  quota: "Message failed: your provider account is out of credit.",
  rate: "Message failed: the AI provider is rate-limiting or overloaded right now.",
  temporary: "Message failed: the AI provider hit a temporary request error.",
  safety: "Message failed: blocked by the AI provider's safety policy.",
  stalled: "Message failed: the model stream stalled before finishing.",
  network: "Message failed: couldn't reach the AI provider.",
  interrupted: "Message failed: the connection to the AI provider dropped before the answer finished.",
  server: "Message failed: the AI provider had a server error.",
  forbidden: "Message failed: the AI provider refused access to this model.",
  unreadable: "Message failed: the AI provider sent a response Omega could not read.",
  claudeCode: "Message failed: Claude Code exited without an answer."
} as const);

export type ClassifiedTurnFailureHeadline = (typeof CLASSIFIED_TURN_FAILURE_HEADLINES)[keyof typeof CLASSIFIED_TURN_FAILURE_HEADLINES];

/** Exact first-line membership only: neither a raw suffix nor a details line grants classification. */
export function classifiedTurnFailureHeadline(firstLine: string): ClassifiedTurnFailureHeadline | undefined {
  return Object.values(CLASSIFIED_TURN_FAILURE_HEADLINES).find((headline) => headline === firstLine);
}

/** True when `code` appears as a whole number, not inside a port or an id (`:52999` is not a 529). */
/** A whole-number `code` in `message`, not one that reports a JSON parse position, line or column. */
function hasStatusCode(message: string, code: string): boolean {
  return new RegExp(`(?<!\\b(?:position|line|column)\\s*)(^|[^0-9])${code}([^0-9]|$)`, "iu").test(message);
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
    m.includes("invalid x-api-key")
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

/** True when an open stream was cut before the provider finished (undici `terminated`, core's integrity check). */
export function isStreamInterruptedError(message: string): boolean {
  const m = message.trim().toLowerCase();
  return (
    m === "terminated" ||
    m.endsWith(": terminated") ||
    m.includes("stream ended before") ||
    m.includes("stream interrupted after") ||
    m.includes("other side closed") ||
    m.includes("premature close")
  );
}

/** True when the provider answered with a 5xx server error (500, 502, 504). 503/529 stay rate-limit. */
export function isProviderServerError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    hasStatusCode(m, "500") ||
    hasStatusCode(m, "502") ||
    hasStatusCode(m, "504") ||
    m.includes("internal server error") ||
    m.includes("bad gateway") ||
    m.includes("gateway timeout")
  );
}

/** True when the provider refused this key access to the model (403 / permission_error). */
export function isProviderForbiddenError(message: string): boolean {
  const m = message.toLowerCase();
  return hasStatusCode(m, "403") || m.includes("permission_error");
}

/** True when the response body or stream data was not valid JSON. */
export function isUnreadableResponseError(message: string): boolean {
  return /\bJSON at position\b|is not valid JSON|Unexpected end of JSON input|Expected property name/u.test(message);
}

/** Where the active credential comes from, when /login cannot replace it. */
export interface TurnErrorContext {
  /** The environment variable that holds the key the provider rejected (e.g. OMEGA_MODEL_API_KEY). */
  readonly credentialEnv?: string;
}

function withDetails(lines: readonly string[]): string {
  return [...lines, "Details withheld."].join("\n");
}

/**
 * Decorate a turn-error message: what happened in plain words first, the one fix action second,
 * and the withholding notice last. Unclassified errors keep the existing model-selection action.
 */
export function decorateTurnError(message: string, context: TurnErrorContext = {}): string {
  const claudeCode = claudeCodeTurnFailure(message);
  if (claudeCode === "auth") {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.auth,
      "Fix: sign Claude Code in with `claude auth login --claudeai` (or `omega login --reuse`), then resend."
    ]);
  }
  if (isRevokedOAuthError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.revoked,
      "Fix: type /login to sign in again, then resend."
    ]);
  }
  if (isAuthError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.auth,
      context.credentialEnv !== undefined
        ? `Fix: check the key in ${context.credentialEnv}, then restart omega; /login does not replace it.`
        : "Fix: type /login to sign in again or choose an API key."
    ]);
  }
  if (isSafetyRefusalError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.safety,
      "Fix: revise the prompt to avoid restricted or policy-flagged content."
    ]);
  }
  if (isTlsCertificateVerificationError(message)) {
    return formatTlsSetupCard("turn");
  }
  if (isUsageLimitError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.usage,
      "Fix: wait for the provider's usage window to reset, or switch providers with /login."
    ]);
  }
  if (isQuotaError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.quota,
      "Fix: add credit with your provider, or switch providers with /login."
    ]);
  }
  if (isRateLimitError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.rate,
      "Fix: wait a minute and resend, or switch models with /model."
    ]);
  }
  if (isTemporaryProviderRequestError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.temporary,
      "Fix: resend the request, or switch models with /model if it keeps happening."
    ]);
  }
  if (isProviderForbiddenError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.forbidden,
      "Fix: check that your key may use this model, or choose another with /model."
    ]);
  }
  if (isStreamStallError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.stalled,
      "Fix: resend the request, or check your connection and provider status."
    ]);
  }
  if (isStreamInterruptedError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.interrupted,
      "Fix: type /retry to try again."
    ]);
  }
  if (isNetworkError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.network,
      "Fix: check your internet connection and resend."
    ]);
  }
  if (isProviderServerError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.server,
      "Fix: wait a moment and type /retry, or switch models with /model if it keeps happening."
    ]);
  }
  if (isUnreadableResponseError(message)) {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.unreadable,
      "Fix: type /retry; if it keeps happening, the endpoint may not speak the OpenAI streaming format."
    ]);
  }
  // Last before the fallback: a provider fault Claude Code relayed (429, quota) keeps its own card above.
  if (claudeCode === "exited") {
    return withDetails([
      CLASSIFIED_TURN_FAILURE_HEADLINES.claudeCode,
      "Fix: run `claude` in a terminal to check it starts and is signed in, then resend."
    ]);
  }
  return withDetails([
    "Message failed.",
    "Use /model to choose another model."
  ]);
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
