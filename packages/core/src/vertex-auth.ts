/**
 * vertex-auth.ts — Gemini Flash on VERTEX (the cheap PRIMARY model tier, MODEL-ROUTING.md).
 *
 * Vertex authenticates with a SERVICE ACCOUNT (SA), not an API key, so `createProviderFromModel`'s API-key
 * gemini route can't reach it. This mints a Google Cloud access token from the SA key via the RS256 JWT-bearer
 * grant (no `google-auth-library` dependency — node:crypto signs it), caches it until near expiry, and hands it
 * to `ChatCompletionsCompatibleProvider`'s `token()` hook (which the provider already supports "for a refreshed
 * Vertex token"). Gemini is then reached through Vertex's OpenAI-compatible `openapi` endpoint — same request/
 * response path already real-model-proven for GPT-5.5, so only the auth is new.
 */

import { modelCallDeadlineOptions } from "./model-call-deadline.js";
import { ModelProviderHttpError, retryAfterMsFromHeaders } from "./model-provider-http-error.js";
import { createHash, sign } from "node:crypto";
import { ChatCompletionsCompatibleProvider } from "./models.js";
import type { ModelProvider } from "./types.js";

export interface ServiceAccount {
  readonly client_email: string;
  readonly private_key: string;
  readonly token_uri?: string; /** The key file's `private_key_id`. Optional; when set, a token error masks it. */ readonly private_key_id?: string;
}

/**
 * A regional route has its own durable identity for pricing, breakers and receipts. Keep the global
 * identity stable. Regional aliases gain the location too; a conflicting qualifier is refused before
 * auth or dispatch, since it could quote a different route's price. Custom aliases still require their
 * own exact price-table entry and never borrow a known model's price merely from this suffix.
 */
export function vertexGeminiProviderId(model: string, location: string, alias?: string): string {
  const id = alias ?? `vertex:${model}`;
  const at = id.lastIndexOf("@");
  const base = at === -1 ? id : id.slice(0, at);
  if (base.startsWith("vertex:") && base !== `vertex:${model}`) {
    throw new Error(`Vertex provider id '${id}' conflicts with its physical model '${model}'.`);
  }
  if (at !== -1) {
    if (id.slice(at + 1) !== location) {
      throw new Error(`Vertex provider id '${id}' conflicts with its physical location '${location}'.`);
    }
    return id;
  }
  return location === "global" ? id : `${id}@${location}`;
}

/** Options for `createServiceAccountTokenSource`. */
export interface TokenSourceOptions {
  /** The `fetch` implementation for the token exchange. When absent, the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Injectable clock (ms epoch) for caching/expiry tests. Default Date.now. */
  readonly now?: () => number;
  /**
   * The OAuth scope the access token is minted for.
   *
   * @default "https://www.googleapis.com/auth/cloud-platform"
   */
  readonly scope?: string;
  /**
   * How many seconds before a cached token expires it is refreshed.
   *
   * @default 60
   */
  readonly skewSeconds?: number;
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const VERTEX_TOKEN_SOURCE_CACHE_MAX_PER_FETCH = 64;
const vertexTokenSourcesByFetch = new WeakMap<typeof fetch, Map<string, () => Promise<string>>>();
const vertexClockIds = new WeakMap<() => number, number>();
let nextVertexClockId = 1;

function vertexClockCacheId(now: (() => number) | undefined): string {
  if (now === undefined) return "default";
  let id = vertexClockIds.get(now);
  if (id === undefined) {
    id = nextVertexClockId++;
    vertexClockIds.set(now, id);
  }
  return String(id);
}

/**
 * Mint Google Cloud access tokens from a service-account key (RS256 JWT-bearer grant), cached until near expiry.
 * Returns a getter to pass as the provider's `token()` — called per request, so a rotated token is always current.
 */
export function createServiceAccountTokenSource(sa: ServiceAccount, options: TokenSourceOptions = {}): () => Promise<string> {
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? (() => Date.now());
  const scope = options.scope ?? "https://www.googleapis.com/auth/cloud-platform";
  const skewMs = (options.skewSeconds ?? 60) * 1000;
  const tokenUri = sa.token_uri ?? "https://oauth2.googleapis.com/token";
  const keyDigest = createHash("sha256").update(sa.private_key).digest("hex");
  const cacheKey = `${sa.client_email}\0${keyDigest}\0${tokenUri}\0${scope}\0${skewMs}\0${vertexClockCacheId(options.now)}`;

  let byKey = vertexTokenSourcesByFetch.get(fetchImpl);
  if (byKey === undefined) {
    byKey = new Map();
    vertexTokenSourcesByFetch.set(fetchImpl, byKey);
  }
  const existing = byKey.get(cacheKey);
  if (existing !== undefined) return existing;

  let cached: { token: string; expiresAt: number; refreshAt: number } | undefined;
  let inFlight: Promise<string> | undefined;

  const refresh = (): Promise<string> => {
    if (inFlight !== undefined) return inFlight;
    const promise = (async (): Promise<string> => {
      const iat = Math.floor(now() / 1000);
      const exp = iat + 3600;
      const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
      const claims = base64url(JSON.stringify({ iss: sa.client_email, scope, aud: tokenUri, iat, exp }));
      const signingInput = `${header}.${claims}`;
      const signature = base64url(sign("RSA-SHA256", Buffer.from(signingInput, "utf8"), sa.private_key));
      const assertion = `${signingInput}.${signature}`;

      const res = await fetchImpl(tokenUri, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `grant_type=${encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer")}&assertion=${encodeURIComponent(assertion)}`,
      });
      if (!res.ok) {
        // A refused exchange (429, 503, ...) is a ModelProviderHttpError, so the default model retry sends the call again.
        const body = await vertexTokenErrorBody(res, sa, assertion);
        throw new ModelProviderHttpError(`vertex token exchange failed: ${res.status} ${body}${vertexTokenExchangeFix(res.status, body)}`, res.status, res.headers ? retryAfterMsFromHeaders(res.headers) : undefined);
      }
      const json = (await tokenResponseJson(res, () => new Error("vertex token exchange returned an answer that is not JSON"))) as { access_token?: string; expires_in?: number };
      if (json.access_token === undefined) throw new Error("vertex token exchange returned no access_token");
      const ttlMs = (json.expires_in ?? 3600) * 1000;
      const expiresAt = now() + ttlMs;
      // Refresh ahead of expiry while the current token is still valid so callers never stall at hourly rollover.
      const refreshLeadMs = Math.min(Math.max(skewMs * 5, 300_000), Math.floor(ttlMs * 0.25));
      const refreshAt = Math.min(expiresAt - skewMs, expiresAt - refreshLeadMs);
      cached = { token: json.access_token, expiresAt, refreshAt };
      return cached.token;
    })().finally(() => {
      if (inFlight === promise) inFlight = undefined;
    });
    inFlight = promise;
    return promise;
  };

  const source = async (): Promise<string> => {
    const current = cached;
    if (current !== undefined) {
      const t = now();
      if (t < current.expiresAt - skewMs) {
        if (t >= current.refreshAt) {
          void refresh().catch(() => {});
        }
        return current.token;
      }
    }
    return refresh();
  };

  byKey.set(cacheKey, source);
  while (byKey.size > VERTEX_TOKEN_SOURCE_CACHE_MAX_PER_FETCH) {
    const oldest = byKey.keys().next();
    if (oldest.done === true) break;
    byKey.delete(oldest.value);
  }
  return source;
}

interface VertexGeminiProviderRouteOptions {
  /** The Google Cloud project id that Vertex AI calls are billed to. */
  readonly project: string;
  /** e.g. "global" (where the newest Gemini 3.x lives) or a region like "us-central1". */
  readonly location: string;
  /** e.g. "gemini-3.5-flash". */
  readonly model: string;
  /**
   * The Vertex AI API version in the endpoint URL. Gemini 3 models need `"v1"`.
   *
   * @default "v1"
   */
  readonly apiVersion?: string;
  /**
   * How hard Gemini thinks, sent as `reasoning_effort` (for example `"low"`, `"medium"` or `"high"`).
   * Pass `""` to turn thinking off.
   *
   * `""` sends `extra_body.google.thinking_config.thinking_budget: 0`, the only form this endpoint
   * honours. Leaving `reasoning_effort` out does not stop thinking: the model thinks at its default
   * budget inside `max_tokens`, which can crowd out a short answer. No `reasoning_effort` value turns it
   * off either: `"none"` is rejected with HTTP 400, and `"minimal"` or `"low"` still spend a few hundred
   * thinking tokens.
   *
   * @default "high"
   */
  readonly reasoningEffort?: string;
  /**
   * How images a tool returns (a screenshot, a rendered page) reach the model. The OpenAI-style endpoint
   * has no image slot in a `tool` message, so each tool response is sent as text, followed by one `user`
   * message holding the images. Every Gemini model on Vertex reads images, so this is the default and
   * the provider reports `toolResultMedia: ["image"]`.
   *
   * @default "user-message"
   */
  readonly toolResultImageBridge?: "user-message";
  /**
   * The idle limit of one call, in milliseconds: the call is aborted when Vertex has sent nothing for this long (no
   * response headers yet, or no new part of the answer); an answer that keeps arriving is never cut. A value of 0 or
   * less turns it off.
   *
   * @default 300000
   */
  readonly timeoutMs?: number;
  /**
   * The wall-clock limit of one call, in milliseconds, its answer included: the call is aborted once it has run this
   * long. When absent, or 0 or less, there is none.
   */
  readonly totalTimeoutMs?: number;
  /**
   * The `fetch` implementation for model calls and token exchange. When absent, model calls use the global
   * `fetch` as it is when the provider is built, sent through the undici global dispatcher with no 300 s limit
   * (`globalModelFetch()`), and the token exchange uses the global `fetch`.
   */
  readonly fetch?: typeof fetch;
}

/**
 * Credentials: a `serviceAccount` key (tokens are minted from it) or a `tokenSource` that returns a
 * bearer token per request (for example a refresher you own, or a test double). At least one is
 * required; when `tokenSource` is set it is used and `serviceAccount` is not needed.
 */
export type VertexGeminiProviderOptions = VertexGeminiProviderRouteOptions & (
  | {
      /** A service-account key (`client_email`, `private_key`) that access tokens are minted from and cached until they expire. */
      readonly serviceAccount: ServiceAccount;
      /** Returns a bearer token for each request. When set, it is used and `serviceAccount` is not needed. */
      readonly tokenSource?: () => Promise<string>;
    }
  | {
      /** A service-account key (`client_email`, `private_key`) that access tokens are minted from and cached until they expire. */
      readonly serviceAccount?: ServiceAccount;
      /** Returns a bearer token for each request. When set, it is used and `serviceAccount` is not needed. */
      readonly tokenSource: () => Promise<string>;
    }
);

/**
 * A Gemini provider on VERTEX — the cheap PRIMARY tier. Reuses {@link ChatCompletionsCompatibleProvider} against
 * Vertex's OpenAI-compatible `openapi` endpoint with a rotating SA access token.
 */
export function createVertexGeminiProvider(options: VertexGeminiProviderOptions): ModelProvider {
  if (options.tokenSource === undefined && options.serviceAccount === undefined) {
    throw new Error("createVertexGeminiProvider needs a serviceAccount or a tokenSource to authenticate with Vertex.");
  }
  const token = guardVertexTokenSource(
    options.tokenSource ?? createServiceAccountTokenSource(options.serviceAccount!, options.fetch !== undefined ? { fetch: options.fetch } : {}),
    options.tokenSource !== undefined ? "tokenSource" : "serviceAccount", "createVertexGeminiProvider");
  // The global endpoint has no region prefix; regional endpoints use `${region}-aiplatform.googleapis.com`.
  const host = options.location === "global" ? "aiplatform.googleapis.com" : `${options.location}-aiplatform.googleapis.com`;
  const apiVersion = options.apiVersion ?? "v1";
  const baseUrl = `https://${host}/${apiVersion}/${vertexPath(options.project, options.location)}/endpoints/openapi`;
  // FULL CAPABILITY: no output cap (chatBody sets no max_tokens) + full context + full thinking (reasoning_effort
  // defaults to "high" so Gemini 3.x uses its full reasoning budget). reasoningEffort:"" opts out FOR REAL —
  // thinking_budget 0 via extra_body — because omitting reasoning_effort leaves default thinking on, competing
  // with the visible answer for max_tokens (see the option's doc above for the measured failure).
  const reasoningEffort = options.reasoningEffort ?? "high";
  return new ChatCompletionsCompatibleProvider({
    id: vertexGeminiProviderId(options.model, options.location),
    model: `google/${options.model}`,
    baseUrl,
    token,
    ...(reasoningEffort.length > 0
      ? { reasoningEffort }
      : { extraBody: { google: { thinking_config: { thinking_budget: 0 } } } }),
    // The same spelling, available PER REQUEST. Construction-time `reasoningEffort: ""` turns thinking
    // off for the whole provider; a caller that needs one specific turn not to think — the runtime's
    // final-response retry, whose only job is to WRITE the answer inside `max_tokens` — sets
    // `reasoningEffort: ""` on that request and the provider applies this. Without it that request
    // merely omits `reasoning_effort` and Gemini thinks at its default budget anyway (WB-EE5-001).
    requestThinkingDisableExtraBody: { google: { thinking_config: { thinking_budget: 0 } } },
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    ...modelCallDeadlineOptions(options),
    // Gemini 3.x 400s a replayed tool turn when any function call lacks a thought_signature — including the
    // ones the model leaves unsigned (parallel siblings) and the ones Omega synthesizes itself (workflow
    // organism entry, society/handoff/forge). Fill those gaps with Google's bypass sentinel; real signatures
    // captured off the wire are always replayed verbatim ahead of the fallback.
    thoughtSignatureFallback: true,
    // Every Gemini model on Vertex reads images, so a tool's screenshot reaches the model.
    toolResultImageBridge: options.toolResultImageBridge ?? "user-message",
    // ...and a PDF sent as an image_url data URL (the compatible endpoint refuses a file part).
    pdfAsImageUrl: true,
  });
}

/**
 * The token endpoint's error body, screened and cut by core's shared token-endpoint screen (token-endpoint-error-body.ts
 * screenedTokenErrorBody, as the watsonx IAM and SAP AI Core token exchanges use it): at most 64 KiB is read; every
 * credential value the process knows is masked in the whole text before any cut; then every spelling of the request's
 * own secrets is masked, given as known values: the key's own text (whole and line by line), the signed assertion (whole,
 * and its payload and signature segments on their own) and the client e-mail; then every secret shape; then the text is
 * cut to 500 characters and marked ` [truncated]`, with no start of a value left where a cut ends inside it. A body that
 * still holds a request secret in any letter case is withheld (`[body withheld]`). The assertion's header segment is not
 * a known value: it is the constant RS256 header every such assertion shares, so it is not distinctive. A body that cannot
 * be read is `<unreadable>`.
 */
async function vertexTokenErrorBody(res: Response, sa: ServiceAccount, assertion: string): Promise<string> {
  const key = String(sa.private_key);
  const keyLines = key.split(/\r?\n|\\r?\\n/).map((line) => line.trim()).filter((line) => line.length > 0 && !line.startsWith("-----"));
  const [, payload = "", signature = ""] = assertion.split(".");
  // The key's id names the key: a refusal that quotes it (a disabled or deleted key) shows it masked.
  const keyId = typeof sa.private_key_id === "string" && sa.private_key_id.length > 0 ? [sa.private_key_id] : [];
  const body = await screenedTokenErrorBody(res, [key, ...keyLines, assertion, payload, signature, String(sa.client_email), ...keyId]);
  return body === TOKEN_ERROR_BODY_UNREADABLE ? "<unreadable>" : body;
}

/**
 * The one action that answers a refused token exchange, as a sentence that starts with a space: a busy endpoint asks for
 * another run, a clock Google reads as wrong asks for the right time, a refused key asks for a new key, and any other
 * status asks for Google's token endpoint as the key's `token_uri`.
 */
function vertexTokenExchangeFix(status: number, body: string): string {
  if (status === 429 || status >= 500) return " Google's token endpoint did not take the request; run again in a minute.";
  if (status === 400 || status === 401 || status === 403) {
    if (/\b(?:iat|exp)\b|timeframe|short-lived/iu.test(body)) return " Fix: set this machine's clock to the correct time, then run again.";
    return " Google refused this service-account key (deleted, disabled or not a real key). Fix: create a new key with `gcloud iam service-accounts keys create` and use that key file in place of this one.";
  }
  return " Fix: set the key's token_uri to Google's token endpoint, https://oauth2.googleapis.com/token, or remove it.";
}

// Imported last so the cited lines above keep their numbers.
import { TOKEN_ERROR_BODY_UNREADABLE, screenedTokenErrorBody, tokenResponseJson } from "./token-endpoint-error-body.js";
import { guardVertexTokenSource } from "./vertex-token-guard.js";
import { vertexPath } from "./path-segment.js";
