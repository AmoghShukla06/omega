/**
 * `omega provider check --live`: one request with the key to the vendor's own models endpoint, to say whether the
 * vendor accepts it. It runs only when the user asks (`--live`) on a route whose baseUrl is the vendor's own host, sends the key only to that vendor's models URL
 * ({@link LIVE_CHECK_MODELS_URLS}, set in this file and not read from a route or the environment), follows no redirect, and
 * goes through the run's own model transport (`globalModelFetch()`: the global fetch with Omega's dispatcher, so a
 * proxy the run uses is used here too). The lines it returns hold the vendor's reason only as the key lines show it
 * (key shapes taken out, the key it sent taken out by value); the caller masks them again before printing.
 */
import { ANTHROPIC_MESSAGES_VERSION, globalModelFetch, normalizeOpenAIBaseUrl } from "@omega/core";
import { hasUnfilledPart } from "../connect/configured-endpoint.js";
import { VENDOR_PROFILES, normalizeAnthropicBaseUrl } from "../connect/vendor-metadata.js";
import type { ConnectVendor } from "../connect/store.js";
import { keyRefusedSentence, MODEL_NETWORK_ERROR_DOCS, modelNetworkErrorSentence, vendorLabel, vendorReplyReason } from "../model-network-error.js";

/** The vendors `--live` checks, each with its own endpoint: the only URL its key is sent to. */
export const LIVE_CHECK_MODELS_URLS = {
  anthropic: "https://api.anthropic.com/v1/models",
  openai: "https://api.openai.com/v1/models",
  openrouter: "https://openrouter.ai/api/v1/auth/key"
} as const;

export type LiveCheckVendor = keyof typeof LIVE_CHECK_MODELS_URLS;

/** Whether `--live` checks keys for `providerId` on `endpointId`: Anthropic, OpenAI, and OpenRouter API endpoints. */
export function isLiveCheckRoute(providerId: string, endpointId: string): providerId is LiveCheckVendor {
  return Object.hasOwn(LIVE_CHECK_MODELS_URLS, providerId) && endpointId === "api";
}

/**
 * The sentence that skips `--live` when the route `routeLabel` (`<provider>/<endpoint>`) does not use `vendor`'s own
 * host, or `undefined` when it does. The key goes only to {@link LIVE_CHECK_MODELS_URLS}; a route whose baseUrl names
 * another host (a gateway, a proxy, a user registry entry) holds a key meant for that host, so the check sends nothing.
 * A baseUrl that is missing or does not parse as a URL skips the check too.
 */
export function liveCheckHostMismatch(vendor: LiveCheckVendor, routeLabel: string, baseUrl: unknown): string | undefined {
  const vendorHost = new URL(LIVE_CHECK_MODELS_URLS[vendor]).host;
  const routeHost = urlHost(baseUrl);
  if (routeHost === vendorHost) return undefined;
  const where = routeHost === undefined || routeHost === "" ? "has no host Omega can read" : `points at ${routeHost}`;
  return `${routeLabel} ${where}, not ${vendorHost}, so the live check is skipped: --live sends the key only to the vendor's own host.`;
}

/** The host of `value` as a URL, or `undefined` when it is not a string that parses as one. */
function urlHost(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    return new URL(value).host;
  } catch {
    return undefined;
  }
}

/** How long the check waits for the vendor's answer. */
const LIVE_CHECK_TIMEOUT_MS = 20_000;

/** The most characters of the vendor's reply read for its reason. */
const REPLY_LIMIT = 64 * 1024;

export type LiveKeyCheck =
  | { readonly outcome: "active"; readonly status: number; readonly url: string }
  | { readonly outcome: "refused" | "unreachable" | "not-checked"; readonly line: string };

/** Resolve the `/models` check URL for an explicit custom base URL (`ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL`). */
export function liveCheckCustomModelsUrl(vendor: LiveCheckVendor, baseUrl: unknown): string | undefined {
  if (typeof baseUrl !== "string" || baseUrl.trim().length === 0) return undefined;
  try {
    const parsed = new URL(baseUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (vendor === "anthropic") {
      return `${normalizeAnthropicBaseUrl(baseUrl)}/v1/models`;
    }
    if (vendor === "openrouter") {
      return `${normalizeOpenAIBaseUrl(baseUrl)}/auth/key`;
    }
    return `${normalizeOpenAIBaseUrl(baseUrl)}/models`;
  } catch {
    return undefined;
  }
}

/**
 * Sends `GET <models URL>` for `vendor` with the key `key()` returns, and reads the answer (a `route` whose baseUrl is
 * not the vendor's own host is not checked and nothing is sent unless `allowCustomBaseUrl` is set from an explicit
 * `ANTHROPIC_BASE_URL`/`OPENAI_BASE_URL` override, see {@link liveCheckHostMismatch}): a 2xx is active; a 401 or
 * 403 is refused, with the status and the vendor's reason (`fix` says what to do); no answer is unreachable, with the
 * run's "Could not reach <host>" sentence; any other status is not checked.
 */
export async function liveKeyCheck(
  vendor: LiveCheckVendor,
  key: () => string,
  fix: string,
  route: { readonly label: string; readonly baseUrl: unknown; readonly allowCustomBaseUrl?: boolean }
): Promise<LiveKeyCheck> {
  let url: string;
  if (route.allowCustomBaseUrl === true) {
    const customUrl = liveCheckCustomModelsUrl(vendor, route.baseUrl);
    if (customUrl === undefined) {
      return { outcome: "not-checked", line: liveCheckHostMismatch(vendor, route.label, route.baseUrl) ?? `${route.label} has an invalid custom base URL.` };
    }
    url = customUrl;
  } else {
    const mismatch = liveCheckHostMismatch(vendor, route.label, route.baseUrl);
    if (mismatch !== undefined) return { outcome: "not-checked", line: mismatch };
    url = LIVE_CHECK_MODELS_URLS[vendor];
  }
  const name = vendorLabel(vendor) ?? vendor;
  const sent = key();
  const headers: Record<string, string> = vendor === "anthropic"
    ? { "x-api-key": sent, "anthropic-version": ANTHROPIC_MESSAGES_VERSION }
    : { authorization: `Bearer ${sent}` };
  let response: Response;
  try {
    response = await globalModelFetch()(url, { method: "GET", headers, redirect: "manual", signal: AbortSignal.timeout(LIVE_CHECK_TIMEOUT_MS) });
  } catch (error) {
    return { outcome: "unreachable", line: unreachableLine(error, new URL(url).host) };
  }
  if (response.status >= 200 && response.status < 300) {
    await response.body?.cancel().catch(() => undefined);
    return { outcome: "active", status: response.status, url };
  }
  const reason = vendorReplyReason(withoutKey(await replyText(response), sent));
  if (response.status === 401 || response.status === 403) {
    return { outcome: "refused", line: keyRefusedSentence(name, response.status, reason, fix) };
  }
  const detail = reason === undefined ? String(response.status) : `${response.status}: ${reason}`;
  return { outcome: "not-checked", line: `${name} answered ${detail}, so the key was not checked. Run the check again later.` };
}

/** The run's "Could not reach <host> (<code>)" sentence; a timeout or another failure names the host the same way. */
function unreachableLine(error: unknown, host: string): string {
  const sentence = modelNetworkErrorSentence(error);
  if (sentence !== undefined) return sentence;
  const why = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
    ? `no answer in ${LIVE_CHECK_TIMEOUT_MS / 1000} s`
    : "the request failed";
  return `Could not reach ${host} (${why}). Check your network or proxy, then run again. See ${MODEL_NETWORK_ERROR_DOCS}.`;
}

/** The reply's text, at most {@link REPLY_LIMIT} characters; an unreadable body is empty. */
async function replyText(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, REPLY_LIMIT);
  } catch {
    return "";
  }
}

/** `text` with every copy of the key that was sent replaced by `[redacted]`. */
function withoutKey(text: string, key: string): string {
  return key.length >= 4 ? text.split(key).join("[redacted]") : text;
}

export type VendorApiKeyVerification =
  | { readonly status: "verified"; readonly httpStatus: number; readonly url: string }
  | { readonly status: "rejected"; readonly httpStatus: number; readonly reason?: string; readonly url: string }
  | { readonly status: "offline"; readonly reason: string; readonly url?: string }
  | { readonly status: "unsupported"; readonly reason: string; readonly note?: string };

/** Verification endpoint for a vendor's API key (OpenRouter uses /api/v1/key; others use their models endpoint). */
export function vendorApiKeyCheckEndpoint(vendor: ConnectVendor): { readonly url: string; readonly authHeader: "anthropic" | "bearer" } | undefined {
  if (vendor === "openrouter") {
    return { url: "https://openrouter.ai/api/v1/key", authHeader: "bearer" };
  }
  if (vendor === "anthropic") {
    return { url: LIVE_CHECK_MODELS_URLS.anthropic, authHeader: "anthropic" };
  }
  if (vendor === "openai") {
    return { url: LIVE_CHECK_MODELS_URLS.openai, authHeader: "bearer" };
  }
  const profile = VENDOR_PROFILES[vendor];
  if (profile === undefined || profile.keyless === true || profile.baseUrl === undefined) {
    return undefined;
  }
  // `https://{resource}.openai.azure.com` names no host: the key is not sent until the user's own address is known.
  if (hasUnfilledPart(profile.baseUrl)) return undefined;
  return { url: `${normalizeOpenAIBaseUrl(profile.baseUrl)}/models`, authHeader: "bearer" };
}

/** The base URL variable the backend honors for `vendor`'s API key (see connect/backend.ts). */
const VENDOR_BASE_URL_ENV: Partial<Record<ConnectVendor, { readonly name: string; readonly vendor: LiveCheckVendor }>> = {
  anthropic: { name: "ANTHROPIC_BASE_URL", vendor: "anthropic" },
  openai: { name: "OPENAI_BASE_URL", vendor: "openai" }
};

/**
 * Why the check is skipped when `env` points `vendor` at another host with `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL`
 * (a proxy, a gateway, a local relay), or `undefined` when no override is set. The key is meant for that host and
 * is never sent to the vendor's own host ({@link liveCheckHostMismatch}).
 */
function vendorBaseUrlOverride(vendor: ConnectVendor, env: NodeJS.ProcessEnv | undefined): string | undefined {
  const entry = VENDOR_BASE_URL_ENV[vendor];
  if (entry === undefined) return undefined;
  const value = env?.[entry.name]?.trim();
  if (value === undefined || value.length === 0) return undefined;
  return liveCheckHostMismatch(entry.vendor, entry.name, value);
}

/**
 * Validate a vendor API key with one lightweight authenticated GET request. Never logs or echoes the key.
 * Honors `OMEGA_OFFLINE=1` by returning `{ status: "offline" }` without making a network request, and skips the
 * request (`{ status: "unsupported" }`) when `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` points the vendor at another
 * host. A 401 is a rejected key; a 403 is not verified (`offline`), since a valid restricted key can get one.
 */
export async function verifyVendorApiKey(
  vendor: ConnectVendor,
  rawKey: string,
  options: { readonly env?: NodeJS.ProcessEnv; readonly fetch?: typeof fetch } = {}
): Promise<VendorApiKeyVerification> {
  const endpoint = vendorApiKeyCheckEndpoint(vendor);
  if (endpoint === undefined) {
    const reason = `${vendor} has no fixed address its API key can be checked at`;
    // A local server has none either, but a key is optional there; here the user should know the key was only stored.
    return { status: "unsupported", reason, ...(hasUnfilledPart(VENDOR_PROFILES[vendor]?.baseUrl) ? { note: `The ${vendor} API key was not checked: ${reason}.` } : {}) };
  }
  const override = vendorBaseUrlOverride(vendor, options.env);
  if (override !== undefined) {
    return { status: "unsupported", reason: override };
  }
  if (options.env?.OMEGA_OFFLINE === "1") {
    return { status: "offline", reason: "OMEGA_OFFLINE=1", url: endpoint.url };
  }
  const key = rawKey.trim();
  const headers: Record<string, string> = endpoint.authHeader === "anthropic"
    ? { "x-api-key": key, "anthropic-version": ANTHROPIC_MESSAGES_VERSION }
    : { authorization: `Bearer ${key}` };
  const doFetch = options.fetch ?? globalModelFetch();
  let response: Response;
  try {
    response = await doFetch(endpoint.url, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(LIVE_CHECK_TIMEOUT_MS)
    });
  } catch (error) {
    const why = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
      ? `timed out after ${LIVE_CHECK_TIMEOUT_MS / 1000} s`
      : "network unreachable";
    return { status: "offline", reason: why, url: endpoint.url };
  }
  if (response.status >= 200 && response.status < 300) {
    await response.body?.cancel().catch(() => undefined);
    return { status: "verified", httpStatus: response.status, url: endpoint.url };
  }
  const reason = vendorReplyReason(withoutKey(await replyText(response), key));
  if (response.status === 401) {
    return { status: "rejected", httpStatus: response.status, ...(reason !== undefined ? { reason } : {}), url: endpoint.url };
  }
  if (response.status === 403) {
    // A 403 can be a valid key without permission for this endpoint (an OpenAI restricted key that may not list
    // models), so it is not proof the key is bad: the key is kept, unverified.
    const why = reason === undefined ? "HTTP 403" : `HTTP 403: ${reason}`;
    return { status: "offline", reason: `${why}; the key may lack permission for this check`, url: endpoint.url };
  }
  return {
    status: "offline",
    reason: reason === undefined ? `HTTP ${response.status}` : `HTTP ${response.status}: ${reason}`,
    url: endpoint.url
  };
}
