import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { ownField } from "../own-fields.js";
import { RedactedSecret } from "./redacted-secret.js";
import type { ConnectOAuthProviderConfig, OAuthHeadlessMode } from "./providers.js";

/**
 * OAuth 2.0 runtime for Connect providers:
 *   1. RFC 7636 + RFC 8252 Authorization Code + PKCE (S256) with localhost loopback redirect;
 *   2. RFC 8628 Device Authorization Grant for headless/SSH/CI/container sessions and device-first
 *      providers (GitHub Copilot, xAI, Google), plus OpenAI's compatible deviceauth flow;
 *   3. Headless manual PKCE code-paste fallback (Anthropic, OpenRouter, Poe);
 *   4. Automatic token refresh (form-urlencoded and JSON token endpoints) with secret-screened errors.
 *
 * Everything external is injectable (`openBrowser`, `fetch`, `now`, `sleep`, `prompt`) so every flow
 * runs deterministically offline in tests with no real browser and no network.
 */

export interface OAuthTokenResult {
  readonly accessToken: RedactedSecret;
  readonly refreshToken?: RedactedSecret;
  /** Absolute expiry (ms epoch), derived from the token response `expires_in`. */
  readonly expiresAt?: number;
  readonly scopes?: readonly string[];
  /**
   * ChatGPT/Codex account id, parsed from the OAuth `id_token` JWT claims. The ChatGPT backend
   * (chatgpt.com/backend-api) requires it as the `chatgpt-account-id` header. Non-secret (an opaque
   * account identifier); undefined for providers that don't issue it.
   */
  readonly accountId?: string;
  /** Client id issued by a dynamic registration flow and returned on the callback. */
  readonly clientId?: string;
  /** Resulting authMode to persist (`"apiKey"` for OpenRouter PKCE, else `"oauth"`). */
  readonly authMode?: "oauth" | "apiKey";
}

/** Selected OAuth flow variant for a login attempt. */
export type OAuthFlowVariant = "browser" | OAuthHeadlessMode;

/**
 * Detect whether the current process is running in a headless environment (SSH, CI, container, or
 * Linux without a display server) where a local browser loopback redirect cannot be used.
 */
export function isHeadlessEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  options?: {
    readonly platform?: NodeJS.Platform;
    readonly hasContainerMarker?: boolean;
  }
): boolean {
  if (
    Boolean(env.SSH_CONNECTION?.trim()) ||
    Boolean(env.SSH_CLIENT?.trim()) ||
    Boolean(env.SSH_TTY?.trim())
  ) {
    return true;
  }
  if (
    env.CI === "true" ||
    env.CI === "1" ||
    env.GITHUB_ACTIONS === "true" ||
    env.GITLAB_CI === "true" ||
    env.BUILDKITE === "true" ||
    env.CIRCLECI === "true" ||
    Boolean(env.JENKINS_URL?.trim()) ||
    env.CONTINUOUS_INTEGRATION === "true"
  ) {
    return true;
  }
  const hasMarker =
    options?.hasContainerMarker !== undefined
      ? options.hasContainerMarker
      : env === process.env && (existsSync("/.dockerenv") || existsSync("/run/.containerenv"));
  if (
    Boolean(env.container?.trim()) ||
    Boolean(env.KUBERNETES_SERVICE_HOST?.trim()) ||
    env.DOCKER_CONTAINER === "1" ||
    env.CODESPACES === "true" ||
    env.REMOTE_CONTAINERS === "true" ||
    hasMarker
  ) {
    return true;
  }
  const platform = options?.platform ?? process.platform;
  if (platform === "linux" && !env.DISPLAY?.trim() && !env.WAYLAND_DISPLAY?.trim()) {
    // Only treat a missing DISPLAY as headless when inspecting the live process env or an explicit platform.
    if (env === process.env || options?.platform === "linux") {
      return true;
    }
  }
  return false;
}

/**
 * Determine which OAuth flow variant to run for `provider`, honoring explicit flags, test seams,
 * and automatic headless detection over SSH, CI, and containers.
 */
export function resolveOAuthFlowVariant(
  provider: ConnectOAuthProviderConfig,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly forceBrowser?: boolean;
    readonly forceDevice?: boolean;
    readonly hasAutoCallback?: boolean;
    readonly platform?: NodeJS.Platform;
    readonly hasContainerMarker?: boolean;
  } = {}
): OAuthFlowVariant {
  const headlessMode: OAuthHeadlessMode =
    provider.headlessMode ?? (provider.deviceAuthorizationUrl !== undefined ? "device-code" : "code-paste");
  if (provider.supportsBrowserPkce === false) {
    return headlessMode;
  }
  if (options.forceDevice) {
    return headlessMode;
  }
  if (options.forceBrowser) {
    return "browser";
  }
  if (options.hasAutoCallback) {
    return "browser";
  }
  if (
    isHeadlessEnvironment(options.env ?? process.env, {
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...(options.hasContainerMarker !== undefined ? { hasContainerMarker: options.hasContainerMarker } : {})
    })
  ) {
    return headlessMode;
  }
  return provider.defaultFlow === "device-code" ? headlessMode : "browser";
}

/**
 * Extract the ChatGPT account id from an OAuth `id_token` (a JWT). Codex reads it from the nested
 * `https://api.openai.com/auth` claim. Defensive: any malformed token / missing claim returns
 * undefined (the caller proceeds without the header).
 */
export function parseChatGptAccountId(idToken: string | undefined): string | undefined {
  if (typeof idToken !== "string") {
    return undefined;
  }
  const parts = idToken.split(".");
  if (parts.length < 2 || parts[1] === undefined) {
    return undefined;
  }
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
    const auth = payload["https://api.openai.com/auth"];
    if (auth !== null && typeof auth === "object") {
      const accountId = (auth as Record<string, unknown>).chatgpt_account_id;
      if (typeof accountId === "string" && accountId.length > 0) {
        return accountId;
      }
    }
    const direct = payload.chatgpt_account_id;
    return typeof direct === "string" && direct.length > 0 ? direct : undefined;
  } catch {
    return undefined;
  }
}

export interface RunOAuthLoginOptions {
  readonly provider: ConnectOAuthProviderConfig;
  /** Opens the system browser to the authorize URL. Tests inject a no-op (or a driver that calls back). */
  readonly openBrowser?: (
    url: string
  ) =>
    | void
    | boolean
    | { readonly opened: boolean; readonly errorCode?: string }
    | Promise<void | boolean | { readonly opened: boolean; readonly errorCode?: string }>;
  /** Injected for tests; defaults to global fetch. */
  readonly fetch?: typeof fetch;
  /** Injected for tests; defaults to Date.now — pass a fixed value for determinism. */
  readonly now?: () => number;
  /** Write progress/paste-URL to the user. */
  readonly log?: (line: string) => void;
  /** Loopback bind host (always 127.0.0.1 literal per RFC 8252; overridable only for tests). */
  readonly host?: string;
  /** Milliseconds to wait for the browser callback before giving up. */
  readonly timeoutMs?: number;
  /** Test seam: instead of opening a browser + waiting, drive the callback directly with this code/state. */
  readonly autoCallback?: (authorizeUrl: string, redirectUri: string) => {
    code?: string;
    state?: string;
    clientId?: string;
    accessToken?: string;
    expiresIn?: number;
  };
  /**
   * Stops a waiting login: the loopback callback listener closes, nothing is exchanged, and the login
   * rejects with {@link OAuthLoginCancelledError}. The chat TUI's Esc and `/login cancel` use this.
   */
  readonly signal?: AbortSignal;
}

export interface DevicePromptInfo {
  readonly userCode: string;
  readonly verificationUri: string;
  readonly verificationUriComplete?: string;
  readonly expiresIn: number;
}

export interface RunDeviceCodeLoginOptions {
  readonly provider: ConnectOAuthProviderConfig;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (line: string) => void;
  readonly onDevicePrompt?: (info: DevicePromptInfo) => void | Promise<void>;
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
  /** Stops a waiting device login: polling and the wait between polls end, and the login rejects with {@link OAuthLoginCancelledError}. */
  readonly signal?: AbortSignal;
}

export interface RunCodePasteLoginOptions {
  readonly provider: ConnectOAuthProviderConfig;
  readonly prompt: (question: string) => Promise<string>;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

/** PKCE material for one login attempt. */
export interface PkceMaterial {
  readonly verifier: string;
  readonly challenge: string;
  readonly state: string;
}

/** Generate PKCE verifier/challenge (S256) + a CSRF state, all base64url. */
export function generatePkce(): PkceMaterial {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(32).toString("base64url");
  return { verifier, challenge, state };
}

/** Build the authorize URL with all PKCE + redirect params for `provider`. */
export function buildAuthorizeUrl(
  provider: ConnectOAuthProviderConfig,
  redirectUri: string,
  pkce: PkceMaterial,
  extraParams?: Readonly<Record<string, string>>
): string {
  const url = new URL(provider.authorizeUrl);
  if (provider.redirectParamName === "callback_url") {
    // OpenRouter PKCE uses `callback_url` + `code_challenge` + `code_challenge_method=S256`.
    // Embed `state` in the callback URL so OpenRouter returns it on redirect for CSRF validation.
    const callbackWithState = new URL(redirectUri);
    if (!callbackWithState.searchParams.has("state")) {
      callbackWithState.searchParams.set("state", pkce.state);
    }
    url.searchParams.set("callback_url", callbackWithState.toString());
    url.searchParams.set("code_challenge", pkce.challenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("state", pkce.state);
  } else {
    url.searchParams.set("client_id", provider.clientId);
    url.searchParams.set("response_type", provider.browserFlow === "implicit" ? "token" : "code");
    url.searchParams.set("redirect_uri", redirectUri);
    if (provider.scopes.length > 0) {
      url.searchParams.set("scope", provider.scopes.join(" "));
    }
    url.searchParams.set("state", pkce.state);
    if (provider.browserFlow !== "implicit") {
      url.searchParams.set("code_challenge", pkce.challenge);
      url.searchParams.set("code_challenge_method", "S256");
    }
  }
  if (provider.extraAuthorizeParams !== undefined) {
    for (const [k, v] of Object.entries(provider.extraAuthorizeParams)) {
      url.searchParams.set(k, v);
    }
  }
  if (extraParams !== undefined) {
    for (const [k, v] of Object.entries(extraParams)) {
      url.searchParams.set(k, v);
    }
  }
  return url.toString();
}

/** Timing-safe equality for state validation (length-guarded). */
export function safeStateEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) {
    return false;
  }
  return timingSafeEqual(ab, bb);
}

/**
 * Parse user input pasted during headless code-paste OAuth login. Accepts:
 *  - a full callback URL (`http://.../callback?code=...&state=...`)
 *  - Anthropic's `code#state` paste format
 *  - a bare authorization code
 */
export function parsePastedOAuthCode(raw: string): { readonly code: string; readonly state?: string; readonly clientId?: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { code: "" };
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const code = parsed.searchParams.get("code")?.trim() ?? "";
      const state = parsed.searchParams.get("state")?.trim() || undefined;
      const clientId = parsed.searchParams.get("client_id")?.trim() || undefined;
      return { code, ...(state !== undefined ? { state } : {}), ...(clientId !== undefined ? { clientId } : {}) };
    } catch {
      // Fall through to delimiter / bare code parsing.
    }
  }
  const hashIdx = trimmed.indexOf("#");
  if (hashIdx > 0) {
    const code = trimmed.slice(0, hashIdx).trim();
    const state = trimmed.slice(hashIdx + 1).trim() || undefined;
    return { code, ...(state !== undefined ? { state } : {}) };
  }
  return { code: trimmed };
}

/**
 * Send a token request to the provider's primary endpoint, falling back only when the primary
 * endpoint is unavailable. This keeps old public OAuth hosts usable during provider migrations.
 */
async function fetchTokenEndpoint(
  provider: ConnectOAuthProviderConfig,
  fetchImpl: typeof fetch,
  init: RequestInit
): Promise<Response> {
  const response = await fetchImpl(provider.tokenUrl, init);
  if (!response.ok && provider.tokenUrlFallback !== undefined && (response.status === 404 || response.status === 405)) {
    return await fetchImpl(provider.tokenUrlFallback, init);
  }
  return response;
}

/** Exchange an authorization code for tokens (or a user-owned API key for OpenRouter/Poe) at the provider's token endpoint. */
export async function exchangeCodeForTokens(options: {
  readonly provider: ConnectOAuthProviderConfig;
  readonly code: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly state?: string;
  readonly clientId?: string;
  readonly expectedNonce?: string;
  readonly fetch: typeof fetch;
  readonly now: () => number;
}): Promise<OAuthTokenResult> {
  const useJson = options.provider.tokenContentType === "json";
  let headers: Record<string, string>;
  let body: string;

  const extraHeaders = options.provider.extraHeaders ?? {};
  if (options.provider.vendor === "openrouter") {
    headers = { ...extraHeaders, "content-type": "application/json", accept: "application/json" };
    body = JSON.stringify({
      code: options.code,
      code_verifier: options.verifier,
      code_challenge_method: "S256"
    });
  } else if (useJson) {
    headers = { ...extraHeaders, "content-type": "application/json", accept: "application/json" };
    body = JSON.stringify({
      grant_type: "authorization_code",
      code: options.code,
      client_id: options.clientId ?? options.provider.clientId,
      redirect_uri: options.redirectUri,
      code_verifier: options.verifier,
      ...(options.provider.clientSecret !== undefined ? { client_secret: options.provider.clientSecret } : {}),
      ...(options.state !== undefined ? { state: options.state } : {}),
      ...(options.provider.extraTokenParams ?? {})
    });
  } else {
    headers = { ...extraHeaders, "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
    body = new URLSearchParams({
      grant_type: "authorization_code",
      code: options.code,
      client_id: options.clientId ?? options.provider.clientId,
      redirect_uri: options.redirectUri,
      code_verifier: options.verifier,
      ...(options.provider.clientSecret !== undefined ? { client_secret: options.provider.clientSecret } : {}),
      ...(options.provider.extraTokenParams ?? {})
    }).toString();
  }

  const response = await fetchTokenEndpoint(options.provider, options.fetch, {
    method: "POST",
    headers,
    body
  });
  if (!response.ok) {
    const secrets = [
      options.code,
      options.verifier,
      ...(options.provider.clientSecret !== undefined ? [options.provider.clientSecret] : [])
    ];
    const detail = await safeText(response, secrets);
    throw new OAuthError(`token exchange failed: ${response.status} ${detail}`, response.status);
  }
  const json = (await tokenResponseJson(
    response,
    () => new OAuthError("token exchange returned a response that is not JSON.", response.status)
  )) as Record<string, unknown>;
  if (typeof json.error === "string" && json.error.length > 0 && typeof json.access_token !== "string" && typeof json.key !== "string") {
    const desc = typeof json.error_description === "string" ? ` (${json.error_description})` : "";
    throw new OAuthError(`token exchange failed: ${json.error}${desc}`, response.status);
  }
  return tokenResultFromResponse(
    json,
    options.now,
    options.provider.resultAuthMode,
    options.clientId,
    options.expectedNonce
  );
}

/** Refresh an OAuth token (rotating refresh tokens are persisted by the caller, atomically). */
export async function refreshTokens(options: {
  readonly provider: ConnectOAuthProviderConfig;
  readonly refreshToken: string;
  readonly fetch: typeof fetch;
  readonly now: () => number;
  readonly signal?: AbortSignal;
}): Promise<OAuthTokenResult> {
  options.signal?.throwIfAborted();
  const useJson = options.provider.tokenContentType === "json";
  const extraHeaders = options.provider.extraHeaders ?? {};
  const headers: Record<string, string> = useJson
    ? { ...extraHeaders, "content-type": "application/json", accept: "application/json" }
    : { ...extraHeaders, "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
  const body = useJson
    ? JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: options.refreshToken,
        client_id: options.provider.clientId,
        ...(options.provider.clientSecret !== undefined ? { client_secret: options.provider.clientSecret } : {}),
        ...(options.provider.extraTokenParams ?? {})
      })
    : new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: options.refreshToken,
        client_id: options.provider.clientId,
        ...(options.provider.clientSecret !== undefined ? { client_secret: options.provider.clientSecret } : {}),
        ...(options.provider.extraTokenParams ?? {})
      }).toString();

  const response = await fetchTokenEndpoint(options.provider, options.fetch, {
    method: "POST",
    headers,
    body,
    ...(options.signal !== undefined ? { signal: options.signal } : {})
  });
  if (!response.ok) {
    const secrets = [
      options.refreshToken,
      ...(options.provider.clientSecret !== undefined ? [options.provider.clientSecret] : [])
    ];
    const detail = await safeText(response, secrets);
    // invalid_grant ⇒ the session is dead; the caller must re-login (never a silent stale retry).
    throw new OAuthError(`token refresh failed: ${response.status} ${detail}`, response.status);
  }
  const json = (await tokenResponseJson(
    response,
    () => new OAuthError("token refresh returned a response that is not JSON.", response.status)
  )) as Record<string, unknown>;
  if (typeof json.error === "string" && json.error.length > 0 && typeof json.access_token !== "string") {
    const desc = typeof json.error_description === "string" ? ` (${json.error_description})` : "";
    throw new OAuthError(`token refresh failed: ${json.error}${desc}`, response.status);
  }
  return tokenResultFromResponse(json, options.now, options.provider.resultAuthMode);
}

/** Revoke a provider token during logout when the provider exposes a revocation endpoint. */
export async function revokeOAuthToken(options: {
  readonly provider: ConnectOAuthProviderConfig;
  readonly accessToken: string;
  readonly fetch?: typeof fetch;
}): Promise<void> {
  const revokeUrl = options.provider.revokeUrl;
  if (revokeUrl === undefined) return;
  const fetchImpl = options.fetch ?? fetch;
  const response = await fetchImpl(revokeUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${options.accessToken}`,
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json"
    },
    body: new URLSearchParams({ token: options.accessToken }).toString()
  });
  if (!response.ok) {
    const detail = await safeText(response, [options.accessToken]);
    throw new OAuthError(`token revocation failed: ${response.status} ${detail}`, response.status);
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

function validateLoopbackRedirectUri(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new OAuthError(`OAuth loopback redirectUri is not a valid URL: "${raw}".`);
  }
  if (
    parsed.protocol !== "http:" ||
    !isLoopbackHost(parsed.hostname) ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new OAuthError(
      `OAuth loopback redirectUri must use http:// with a loopback host (127.0.0.1, localhost, or [::1]); got "${raw}".`
    );
  }
  return parsed;
}

/** Run the full loopback PKCE or implicit login and return tokens. Throws OAuthError on failure. */
export async function runOAuthLogin(options: RunOAuthLoginOptions): Promise<OAuthTokenResult> {
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? (() => epochNow());
  const host = options.host ?? "127.0.0.1";
  if (!isLoopbackHost(host)) {
    throw new OAuthError(
      `OAuth loopback host must be a loopback address (127.0.0.1, localhost, or ::1); got "${host}".`
    );
  }
  const log = options.log ?? (() => undefined);
  const pkce = generatePkce();
  if (options.signal?.aborted === true) {
    throw new OAuthLoginCancelledError();
  }

  // A provider may pin the EXACT redirect its OAuth client is registered with (fixed port+path, e.g.
  // Codex's http://localhost:1455/auth/callback); otherwise an OS-assigned port + /callback (RFC 8252).
  // A pinned port already in use surfaces as a bind error.
  const fixed = options.provider.redirectUri !== undefined ? validateLoopbackRedirectUri(options.provider.redirectUri) : undefined;
  const rawRedirectHost = options.provider.redirectHost ?? host;
  if (!isLoopbackHost(rawRedirectHost)) {
    throw new OAuthError(
      `OAuth loopback redirectHost must be a loopback address (127.0.0.1, localhost, or [::1]); got "${rawRedirectHost}".`
    );
  }
  // Bind IPv4 loopback (127.0.0.1) first, and when the registered redirect host is `localhost`,
  // also bind IPv6 loopback (`::1`, ipv6Only) on the same port. If `::1` fails with EADDRINUSE,
  // fail closed (close IPv4 and refuse with port_in_use) so another process on [::1] cannot
  // intercept the browser's OAuth callback; only EAFNOSUPPORT/EADDRNOTAVAIL falls back to IPv4.
  const bindHost = host.trim() === "[::1]" ? "::1" : host.trim();
  const bindPort = fixed !== undefined && fixed.port !== "" ? Number(fixed.port) : 0;
  const callbackPath = fixed?.pathname ?? options.provider.callbackPath ?? "/callback";
  const hasDeviceFlow = options.provider.deviceAuthorizationUrl !== undefined;
  const { server, port } = await startLoopbackServer(bindHost, bindPort, hasDeviceFlow);
  const redirectHost = rawRedirectHost.trim() === "::1" ? "[::1]" : rawRedirectHost.trim();
  const wantsDualStack =
    (fixed !== undefined ? fixed.hostname.toLowerCase() === "localhost" : redirectHost.toLowerCase() === "localhost") &&
    bindHost === "127.0.0.1";
  let companionServer: Server | undefined;
  if (wantsDualStack) {
    try {
      companionServer = await startCompanionIpv6LoopbackServer(port, hasDeviceFlow);
    } catch (error) {
      server.close();
      server.closeAllConnections?.();
      server.unref();
      throw error;
    }
  }
  const servers: readonly Server[] = companionServer !== undefined ? [server, companionServer] : [server];
  const redirectUri =
    fixed !== undefined
      ? fixed.port !== ""
        ? fixed.toString()
        : `http://${fixed.hostname}:${port}${callbackPath}${fixed.search}`
      : `http://${redirectHost}:${port}${callbackPath}`;
  const dynamic = dynamicOpenAiChatGptParams(options.provider);
  const authorizeUrl = buildAuthorizeUrl(options.provider, redirectUri, pkce, dynamic.params);

  try {
    // Attach the loopback callback listener BEFORE calling openBrowser so fast redirects arriving
    // while openBrowser is still resolving are never dropped or stalled.
    const callbackPromise:
      | Promise<
          | { accessToken: string; state: string; expiresIn?: number }
          | { code: string; state: string; clientId?: string }
        >
      | undefined = options.autoCallback
      ? undefined
      : options.provider.browserFlow === "implicit"
        ? waitForImplicitCallback(servers, options.timeoutMs ?? 300_000, callbackPath, pkce.state, options.signal)
        : waitForCallback(servers, options.timeoutMs ?? 300_000, callbackPath, options.signal);
    callbackPromise?.catch(() => undefined);

    // Always open the browser + print the paste-fallback URL first (the smooth path). The
    // `autoCallback` test seam then drives the callback directly instead of waiting on a real browser.
    log(`Opening your browser to authorize. If it doesn't open, paste this URL:\n  ${authorizeUrl}\n`);
    let browserNotOpened = false;
    try {
      const openResult = await options.openBrowser?.(authorizeUrl);
      if (
        openResult === false ||
        (openResult !== undefined && typeof openResult === "object" && openResult !== null && openResult.opened === false)
      ) {
        browserNotOpened = true;
      }
    } catch {
      browserNotOpened = true;
    }
    if (browserNotOpened) {
      log(
        `Note: could not open a browser automatically. Open the URL above in your browser${hasDeviceFlow ? ", or cancel and retry with --device" : ""}.\n`
      );
    }

    const awaitCallback = async <T>(promise: Promise<T>): Promise<T> => {
      try {
        return await promise;
      } catch (error) {
        if (browserNotOpened && error instanceof OAuthError && (Object.hasOwn(error, "status") ? error.status : undefined) === 408) {
          throw new OAuthError(
            "could not open a browser and timed out waiting for the browser callback.",
            408,
            "browser_not_opened"
          );
        }
        throw error;
      }
    };

    if (options.provider.browserFlow === "implicit") {
      const callback = options.autoCallback
        ? options.autoCallback(authorizeUrl, redirectUri)
        : await awaitCallback(callbackPromise!);
      const accessToken = "accessToken" in callback ? callback.accessToken : undefined;
      const state = callback.state;
      const expiresIn = "expiresIn" in callback ? callback.expiresIn : undefined;
      if (!accessToken) {
        throw new OAuthError("authorization was not completed (no access token).");
      }
      if (!state || !safeStateEqual(state, pkce.state)) {
        throw new OAuthError("state mismatch — possible CSRF; aborting.");
      }
      return tokenResultFromResponse(
        { access_token: accessToken, expires_in: expiresIn ?? 60 * 60 * 24 * 30 },
        now,
        options.provider.resultAuthMode
      );
    }
    const callback = options.autoCallback
      ? options.autoCallback(authorizeUrl, redirectUri)
      : await awaitCallback(callbackPromise!);
    const code = "code" in callback ? callback.code : undefined;
    const state = callback.state;
    const callbackClientId = "clientId" in callback ? callback.clientId : undefined;
    if (options.provider.vendor === "openai-chatgpt" && callbackClientId === undefined) {
      throw new OAuthError("OpenAI ChatGPT sign-in did not return the issued client ID.");
    }
    if (!code) {
      throw new OAuthError("authorization was not completed (no code).");
    }
    if (!state || !safeStateEqual(state, pkce.state)) {
      throw new OAuthError("state mismatch — possible CSRF; aborting.");
    }
    return await exchangeCodeForTokens({
      provider: options.provider,
      code,
      verifier: pkce.verifier,
      redirectUri,
      state,
      ...(callbackClientId !== undefined ? { clientId: callbackClientId } : {}),
      ...(dynamic.nonce !== undefined ? { expectedNonce: dynamic.nonce } : {}),
      fetch: fetchImpl,
      now
    });
  } finally {
    for (const s of servers) {
      s.close();
      s.closeAllConnections?.();
      s.unref();
    }
  }
}

/**
 * Run an RFC 8628 Device Authorization Grant flow (used by GitHub Copilot, xAI, and headless
 * OpenAI/Google logins over SSH, CI, and containers).
 */
export async function runDeviceCodeLogin(options: RunDeviceCodeLoginOptions): Promise<OAuthTokenResult> {
  const deviceUrl = options.provider.deviceAuthorizationUrl;
  if (!deviceUrl) {
    throw new OAuthError(`device-code flow is not configured for ${options.provider.vendor}.`);
  }
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? (() => epochNow());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const log = options.log ?? (() => undefined);
  // Every wait (the start request, each poll, each pause between polls) races the cancel signal, so a
  // cancelled device login stops at once instead of polling on until the code expires.
  const cancelled = cancellation(options.signal);
  const untilCancelled = <T>(work: Promise<T>): Promise<T> => (cancelled === undefined ? work : Promise.race([work, cancelled]));
  const fetchSignal = options.signal !== undefined ? { signal: options.signal } : {};

  const isOpenAiDeviceAuth = options.provider.deviceFlowStyle === "openai-deviceauth";
  const useJson = options.provider.tokenContentType === "json" || isOpenAiDeviceAuth;
  const extraHeaders = options.provider.extraHeaders ?? {};
  const devicePkce = options.provider.devicePkce === true ? generatePkce() : undefined;
  const requestHeaders: Record<string, string> = {
    ...extraHeaders,
    "content-type": useJson ? "application/json" : "application/x-www-form-urlencoded",
    accept: "application/json"
  };
  const scopeStr = options.provider.scopes.length > 0 ? options.provider.scopes.join(" ") : undefined;
  const startBody = isOpenAiDeviceAuth
    ? JSON.stringify({ client_id: options.provider.clientId })
    : useJson
      ? JSON.stringify({
          client_id: options.provider.clientId,
          ...(scopeStr !== undefined ? { scope: scopeStr } : {}),
          ...(devicePkce !== undefined ? { code_challenge: devicePkce.challenge, code_challenge_method: "S256" } : {})
        })
      : new URLSearchParams({
          client_id: options.provider.clientId,
          ...(scopeStr !== undefined ? { scope: scopeStr } : {}),
          ...(devicePkce !== undefined ? { code_challenge: devicePkce.challenge, code_challenge_method: "S256" } : {})
        }).toString();
  const startResp = await untilCancelled(fetchImpl(deviceUrl, {
    method: "POST",
    headers: requestHeaders,
    body: startBody,
    ...fetchSignal
  }));
  if (!startResp.ok) {
    const detail = await safeText(startResp, []);
    throw new OAuthError(`device authorization failed: ${startResp.status} ${detail}`, startResp.status);
  }
  const started = (await tokenResponseJson(
    startResp,
    () => new OAuthError("device authorization returned a response that is not JSON.", startResp.status)
  )) as Record<string, unknown>;

  const deviceCode =
    typeof started.device_code === "string"
      ? started.device_code
      : typeof started.device_auth_id === "string"
        ? started.device_auth_id
        : "";
  const userCode = typeof started.user_code === "string" ? started.user_code : "";
  const rawVerificationUri =
    typeof started.verification_uri === "string" && started.verification_uri.length > 0
      ? started.verification_uri
      : options.provider.verificationUri ?? "";
  const verificationUri = resolveVerificationUri(rawVerificationUri, deviceUrl);
  const rawVerificationUriComplete =
    typeof started.verification_uri_complete === "string" && started.verification_uri_complete.length > 0
      ? started.verification_uri_complete
      : undefined;
  const verificationUriComplete =
    rawVerificationUriComplete !== undefined ? resolveVerificationUri(rawVerificationUriComplete, deviceUrl) : undefined;
  const expiresAt =
    typeof started.expires_at === "string" ? Date.parse(started.expires_at) : Number.NaN;
  const expiresInFromTimestamp = Number.isFinite(expiresAt) && expiresAt > now()
    ? Math.ceil((expiresAt - now()) / 1000)
    : undefined;
  const expiresIn =
    typeof started.expires_in === "number" && Number.isFinite(started.expires_in) && started.expires_in > 0
      ? started.expires_in
      : expiresInFromTimestamp ?? 900;
  const rawInterval =
    typeof started.interval === "number" && Number.isFinite(started.interval) && started.interval > 0
      ? started.interval
      : typeof started.interval === "string" && Number.isFinite(Number(started.interval)) && Number(started.interval) > 0
        ? Number(started.interval)
        : 5;

  if (!deviceCode || !userCode || !verificationUri) {
    throw new OAuthError("device authorization response was missing device_code, user_code, or verification_uri.");
  }

  const promptInfo: DevicePromptInfo = {
    userCode,
    verificationUri,
    ...(verificationUriComplete !== undefined ? { verificationUriComplete } : {}),
    expiresIn
  };
  await options.onDevicePrompt?.(promptInfo);

  const lines = [
    `To sign in with ${options.provider.label ?? options.provider.vendor} (headless / device flow):`,
    `  1. Open: ${verificationUriComplete ?? verificationUri}`,
    `  2. Enter code: ${userCode}`,
    `Waiting for authorization (expires in ${Math.round(expiresIn / 60)} min)...\n`
  ];
  log(lines.join("\n"));

  let intervalMs = options.pollIntervalMs ?? Math.max(50, rawInterval * 1000);
  const deadline = now() + (options.timeoutMs ?? expiresIn * 1000);
  const pollUrl = options.provider.deviceTokenUrl ?? options.provider.tokenUrl;
  const deviceRedirectUri = `${new URL(deviceUrl).origin}/deviceauth/callback`;

  while (now() < deadline) {
    const pollBody = isOpenAiDeviceAuth
      ? JSON.stringify({ device_auth_id: deviceCode, user_code: userCode })
      : useJson
        ? JSON.stringify({
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            device_code: deviceCode,
            client_id: options.provider.clientId,
            ...(devicePkce !== undefined ? { code_verifier: devicePkce.verifier } : {})
          })
        : new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            device_code: deviceCode,
            client_id: options.provider.clientId,
            ...(devicePkce !== undefined ? { code_verifier: devicePkce.verifier } : {})
          }).toString();
    const pollResp = await untilCancelled(fetchImpl(pollUrl, {
      method: "POST",
      headers: requestHeaders,
      body: pollBody,
      ...fetchSignal
    }));

    let data: Record<string, unknown> | undefined;
    if (pollResp.ok) {
      data = (await tokenResponseJson(
        pollResp,
        () => new OAuthError("device token poll returned a response that is not JSON.", pollResp.status)
      )) as Record<string, unknown>;
    } else {
      // RFC 8628 returns 400 JSON with `error: "authorization_pending"` or `"slow_down"`.
      // OpenAI's deviceauth endpoint uses 403/404 while the user is still authorizing.
      const pollSecrets = [
        deviceCode,
        userCode,
        ...(devicePkce !== undefined ? [devicePkce.verifier] : [])
      ];
      const rawText = await safeText(pollResp, pollSecrets);
      if (isOpenAiDeviceAuth && (pollResp.status === 403 || pollResp.status === 404)) {
        await untilCancelled(sleep(intervalMs));
        continue;
      }
      try {
        const parsed = JSON.parse(rawText) as unknown;
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          data = parsed as Record<string, unknown>;
        }
      } catch {
        // Non-JSON HTTP failure
      }
      if (data === undefined) {
        throw new OAuthError(`device token polling failed: ${pollResp.status} ${rawText}`, pollResp.status);
      }
    }

    if (data === undefined) {
      throw new OAuthError("device token polling returned no response data.");
    }

    if (
      isOpenAiDeviceAuth &&
      typeof data.authorization_code === "string" &&
      data.authorization_code.trim().length > 0 &&
      typeof data.code_verifier === "string" &&
      data.code_verifier.trim().length > 0
    ) {
      return await exchangeCodeForTokens({
        provider: options.provider,
        code: data.authorization_code,
        verifier: data.code_verifier,
        redirectUri: deviceRedirectUri,
        fetch: fetchImpl,
        now
      });
    }
    if (typeof data.access_token === "string" && data.access_token.trim().length > 0) {
      return tokenResultFromResponse(data, now, options.provider.resultAuthMode);
    }

    const rawError = data.error;
    const errCode =
      typeof rawError === "string"
        ? rawError
        : rawError !== null && typeof rawError === "object" && typeof (rawError as Record<string, unknown>).code === "string"
          ? String((rawError as Record<string, unknown>).code)
          : "";
    if (errCode === "authorization_pending" || errCode === "deviceauth_authorization_pending") {
      await untilCancelled(sleep(intervalMs));
      continue;
    }
    if (errCode === "slow_down") {
      intervalMs += 5_000;
      await untilCancelled(sleep(intervalMs));
      continue;
    }
    if (errCode === "expired_token") {
      throw new OAuthError("device authorization code expired; restart login to get a fresh code.", 400);
    }
    if (errCode === "access_denied") {
      throw new OAuthError("device authorization was declined by the user.", 403);
    }
    const desc =
      typeof data.error_description === "string"
        ? ` (${data.error_description})`
        : rawError !== null && typeof rawError === "object" && typeof (rawError as Record<string, unknown>).message === "string"
          ? ` (${String((rawError as Record<string, unknown>).message)})`
          : "";
    throw new OAuthError(`device token polling failed: ${errCode || "unknown_error"}${desc}`, pollResp.status);
  }

  throw new OAuthError("timed out waiting for device authorization approval.", 408);
}

/**
 * Run a headless manual PKCE S256 code-paste flow (for providers like Anthropic and OpenRouter
 * when running over SSH, in CI, in a container, or when `--headless` / `--device` is requested).
 */
export async function runCodePasteLogin(options: RunCodePasteLoginOptions): Promise<OAuthTokenResult> {
  // Implicit providers cannot return a code for a user to paste. Keep the shared headless
  // selection, but use the loopback fragment bridge instead of prompting for a nonexistent code.
  if (options.provider.browserFlow === "implicit") {
    return await runOAuthLogin({
      provider: options.provider,
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.log !== undefined ? { log: options.log } : {})
    });
  }
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? (() => epochNow());
  const log = options.log ?? (() => undefined);
  const pkce = generatePkce();
  const redirectUri =
    options.provider.headlessRedirectUri ??
    options.provider.redirectUri ??
    "http://127.0.0.1:1455/callback";
  const dynamic = dynamicOpenAiChatGptParams(options.provider);
  const authorizeUrl = buildAuthorizeUrl(
    options.provider,
    redirectUri,
    pkce,
    { ...dynamic.params, ...(options.provider.headlessExtraAuthorizeParams ?? {}) }
  );

  log(
    `To sign in with ${options.provider.label ?? options.provider.vendor} (headless / code-paste flow):\n` +
      `  1. Open this URL in any browser:\n  ${authorizeUrl}\n` +
      `  2. Complete sign-in and paste the authorization code (or full redirect URL) below.\n`
  );

  const pasted = await options.prompt("Paste the authorization code (or redirect URL): ");
  const { code, state, clientId } = parsePastedOAuthCode(pasted);
  if (!code) {
    throw new OAuthError("authorization was not completed (no code pasted).");
  }
  if (state !== undefined && !safeStateEqual(state, pkce.state)) {
    throw new OAuthError("state mismatch — possible CSRF; aborting.");
  }
  if (options.provider.vendor === "openai-chatgpt" && clientId === undefined) {
    throw new OAuthError("OpenAI ChatGPT sign-in did not return the issued client ID.");
  }
  return await exchangeCodeForTokens({
    provider: options.provider,
    code,
    verifier: pkce.verifier,
    redirectUri,
    ...(state !== undefined ? { state } : { state: pkce.state }),
    ...(clientId !== undefined ? { clientId } : {}),
    ...(dynamic.nonce !== undefined ? { expectedNonce: dynamic.nonce } : {}),
    fetch: fetchImpl,
    now
  });
}

/** Error carrying an optional HTTP status (e.g. 403 region-gate or 408 timeout). */
export type OAuthErrorCode =
  | "port_in_use"
  | "browser_not_opened"
  | "code_expired"
  | "refused_by_vendor"
  | "network";

export class OAuthError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: OAuthErrorCode
  ) {
    super(message);
    this.name = "OAuthError";
  }
}

/** A login stopped through its `signal` (the chat TUI's Esc or `/login cancel`): nothing was exchanged or stored. */
export class OAuthLoginCancelledError extends OAuthError {
  constructor() {
    super("login cancelled; nothing was stored.");
    this.name = "OAuthLoginCancelledError";
  }
}

/** True for a login that ended because its `signal` was aborted. */
export function isOAuthLoginCancelled(error: unknown): boolean {
  return error instanceof OAuthLoginCancelledError;
}

/** A promise that rejects with {@link OAuthLoginCancelledError} once `signal` aborts (undefined without a signal). */
function cancellation(signal: AbortSignal | undefined): Promise<never> | undefined {
  if (signal === undefined) {
    return undefined;
  }
  const cancelled = new Promise<never>((_resolve, reject) => {
    if (signal.aborted) {
      reject(new OAuthLoginCancelledError());
      return;
    }
    signal.addEventListener("abort", () => reject(new OAuthLoginCancelledError()), { once: true });
  });
  // A login that finishes first never awaits this; it must not surface as an unhandled rejection later.
  cancelled.catch(() => undefined);
  return cancelled;
}

function tokenResultFromResponse(
  json: Record<string, unknown>,
  now: () => number,
  resultAuthMode?: "oauth" | "apiKey",
  clientId?: string,
  expectedNonce?: string
): OAuthTokenResult {
  const accessToken =
    typeof json.access_token === "string" && json.access_token.trim().length > 0
      ? json.access_token.trim()
      : typeof json.key === "string" && json.key.trim().length > 0
        ? json.key.trim()
        : typeof json.api_key === "string" && json.api_key.trim().length > 0
          ? json.api_key.trim()
          : undefined;
  if (accessToken === undefined) {
    throw new OAuthError("token response had no access_token.");
  }
  const refreshToken =
    typeof json.refresh_token === "string" && json.refresh_token.trim().length > 0
      ? json.refresh_token.trim()
      : undefined;
  const expiresIn =
    typeof json.expires_in === "number" && Number.isFinite(json.expires_in)
      ? json.expires_in
      : typeof json.api_key_expires_in === "number" && Number.isFinite(json.api_key_expires_in)
        ? json.api_key_expires_in
      : typeof json.expires_in === "string" && Number.isFinite(Number(json.expires_in))
        ? Number(json.expires_in)
        : undefined;
  const scope = typeof json.scope === "string" ? json.scope.split(/\s+/).filter(Boolean) : undefined;
  const idToken = typeof json.id_token === "string" ? json.id_token : undefined;
  if (expectedNonce !== undefined) {
    validateOpenAiChatGptIdToken(idToken, expectedNonce, clientId);
    if (scope === undefined || !scope.includes("chatgpt.tokens.use.direct")) {
      throw new OAuthError("OpenAI ChatGPT sign-in finished without token sharing permission.");
    }
  }
  const accountId = parseChatGptAccountId(idToken);
  const effectiveAuthMode = resultAuthMode ?? (typeof json.key === "string" && typeof json.access_token !== "string" ? "apiKey" : "oauth");
  return {
    accessToken: new RedactedSecret(accessToken, effectiveAuthMode === "apiKey" ? "oauth-apiKey" : "oauth-access"),
    ...(refreshToken !== undefined ? { refreshToken: new RedactedSecret(refreshToken, "oauth-refresh") } : {}),
    ...(expiresIn !== undefined ? { expiresAt: now() + expiresIn * 1000 } : {}),
    ...(scope !== undefined ? { scopes: scope } : {}),
    ...(accountId !== undefined ? { accountId } : {}),
    ...(clientId !== undefined ? { clientId } : {}),
    authMode: effectiveAuthMode
  };
}

/**
 * Start a one-shot loopback server bound to `host`. `port` 0 = OS-assigned (RFC 8252 §8.3); a fixed
 * port is used when the provider pins an exact redirect (e.g. Codex's 1455) — a bind error there means
 * the port is already taken (e.g. the official CLI is mid-login), surfaced to the caller.
 */
async function startLoopbackServer(
  host: string,
  port = 0,
  hasDeviceFlow = false
): Promise<{ server: Server; port: number }> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        reject(
          new OAuthError(
            `OAuth callback port ${port} is already in use${hasDeviceFlow ? "; close the other sign-in or retry with --device" : "; close the process using that port and retry"}.`,
            undefined,
            "port_in_use"
          )
        );
        return;
      }
      reject(err);
    });
    server.listen(port, host, () => {
      const address = server.address() as AddressInfo | null;
      if (address === null) {
        reject(new OAuthError("could not bind loopback server"));
        return;
      }
      resolve({ server, port: address.port });
    });
  });
}

/**
 * Bind companion IPv6 loopback (`::1`, ipv6Only) on the same port for `localhost` redirects.
 * Fails closed on `EADDRINUSE` so another process on `[::1]:port` cannot intercept the callback;
 * ignores only `EAFNOSUPPORT` / `EADDRNOTAVAIL` on IPv4-only hosts without IPv6 loopback.
 */
async function startCompanionIpv6LoopbackServer(
  port: number,
  hasDeviceFlow: boolean
): Promise<Server | undefined> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", (err: NodeJS.ErrnoException) => {
      server.close();
      if (err.code === "EAFNOSUPPORT" || err.code === "EADDRNOTAVAIL") {
        resolve(undefined);
        return;
      }
      if (err.code === "EADDRINUSE") {
        reject(
          new OAuthError(
            `OAuth callback port ${port} is already in use on IPv6 loopback (::1)${hasDeviceFlow ? "; close the other sign-in or retry with --device" : "; close the process using that port and retry"}.`,
            undefined,
            "port_in_use"
          )
        );
        return;
      }
      reject(err);
    });
    server.listen({ port, host: "::1", ipv6Only: true }, () => {
      resolve(server);
    });
  });
}

/**
 * Resolve when the browser hits the callback path; reject on timeout, or with {@link OAuthLoginCancelledError} when
 * `signal` aborts (the caller's `finally` then closes the listener). Writes a "close this tab" page.
 */
function waitForCallback(servers: readonly Server[], timeoutMs: number, callbackPath = "/callback", signal?: AbortSignal): Promise<{ code: string; state: string; clientId?: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new OAuthError(`timed out waiting for the browser callback after ${Math.round(timeoutMs / 1000)}s.`, 408, "code_expired"));
    }, timeoutMs);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new OAuthLoginCancelledError());
    };
    if (signal?.aborted === true) {
      onAbort();
    } else {
      signal?.addEventListener("abort", onAbort, { once: true });
    }
    const onClose = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onRequest: RequestListener = (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== callbackPath) {
        res.writeHead(404, { connection: "close" });
        res.end();
        return;
      }
      const settleAfterResponse = (body: string, onDone: () => void): void => {
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          onDone();
        };
        if (res.destroyed) {
          finish();
          return;
        }
        res.once("close", finish);
        res.once("error", finish);
        res.end(body, finish);
      };
      const errParam = url.searchParams.get("error");
      if (errParam) {
        res.writeHead(400, { "content-type": "text/html", connection: "close" });
        const body = "<html><body><h3>Authorization cancelled.</h3><p>You can close this tab and return to your terminal.</p></body></html>";
        if (settled) {
          res.end(body);
          return;
        }
        settled = true;
        clearTimeout(timer);
        settleAfterResponse(body, () => reject(new OAuthError(`authorization failed: ${errParam}`, 403, "refused_by_vendor")));
        return;
      }
      const code = url.searchParams.get("code") ?? "";
      const state = url.searchParams.get("state") ?? "";
      const clientId = url.searchParams.get("client_id")?.trim() || undefined;
      res.writeHead(200, { "content-type": "text/html", connection: "close" });
      const body = "<html><body><h3>Omega is connected.</h3><p>You can close this tab and return to your terminal.</p></body></html>";
      if (settled) {
        res.end(body);
        return;
      }
      settled = true;
      clearTimeout(timer);
      settleAfterResponse(body, () => {
        if (!code) {
          reject(new OAuthError("callback had no authorization code."));
          return;
        }
        resolve({ code, state, ...(clientId !== undefined ? { clientId } : {}) });
      });
    };
    for (const server of servers) {
      server.once("close", onClose);
      server.on("request", onRequest);
    }
  });
}

/**
 * Serve DigitalOcean's implicit-flow callback page and receive the fragment via a local POST.
 * Fragments are not sent in HTTP requests, so the page must forward them explicitly.
 */
function waitForImplicitCallback(
  servers: readonly Server[],
  timeoutMs: number,
  callbackPath: string,
  expectedState: string,
  signal?: AbortSignal
): Promise<{ accessToken: string; state: string; expiresIn?: number }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new OAuthError(`timed out waiting for the browser callback after ${Math.round(timeoutMs / 1000)}s.`, 408, "code_expired"));
    }, timeoutMs);
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new OAuthLoginCancelledError());
    };
    if (signal?.aborted === true) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    const onClose = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onRequest: RequestListener = (req, res) => {
      const reqUrl = ownField(req, "url");
      const url = new URL(typeof reqUrl === "string" ? reqUrl : "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === callbackPath) {
        res.writeHead(200, { "content-type": "text/html", connection: "close" });
        res.end(
          "<!doctype html><meta charset=\"utf-8\"><title>Omega sign-in</title>" +
          "<p>Completing DigitalOcean sign-in…</p><script>" +
          "const p=new URLSearchParams(location.hash.slice(1));" +
          "fetch('/auth/token',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(Object.fromEntries(p))})" +
          ".then(r=>document.body.innerHTML=r.ok?'<p>Omega is connected. You can close this tab.</p>':'<p>Sign-in failed. Return to the terminal.</p>')" +
          ".catch(()=>document.body.innerHTML='<p>Sign-in failed. Return to the terminal.</p>');" +
          "</script>"
        );
        return;
      }
      if (req.method !== "POST" || url.pathname !== "/auth/token") {
        res.writeHead(404, { connection: "close" });
        res.end("Not found");
        return;
      }
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      req.on("data", (chunk: Buffer) => {
        if (totalBytes + chunk.byteLength <= 65_536) {
          chunks.push(chunk);
          totalBytes += chunk.byteLength;
        }
      });
      req.on("end", () => {
        let payload: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
          payload = parsed as Record<string, unknown>;
        } catch {
          res.writeHead(400, { "content-type": "application/json", connection: "close" });
          res.end(JSON.stringify({ error: "invalid callback payload" }));
          return;
        }
        const accessToken = typeof payload.access_token === "string" ? payload.access_token.trim() : "";
        const state = typeof payload.state === "string" ? payload.state : "";
        const error = typeof payload.error_description === "string" ? payload.error_description : typeof payload.error === "string" ? payload.error : "";
        const rawExpires = typeof payload.expires_in === "number" ? payload.expires_in : typeof payload.expires_in === "string" ? Number(payload.expires_in) : undefined;
        if (error || !accessToken || !state || !safeStateEqual(state, expectedState)) {
          const message = error || (!state || !safeStateEqual(state, expectedState) ? "Invalid OAuth state" : "Missing access token");
          res.writeHead(400, { "content-type": "application/json", connection: "close" });
          res.end(JSON.stringify({ error: message }));
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new OAuthError(message, 400));
          }
          return;
        }
        res.writeHead(200, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ ok: true }));
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const expiresIn = typeof rawExpires === "number" && Number.isFinite(rawExpires) && rawExpires > 0 ? rawExpires : undefined;
          if (expiresIn === undefined) resolve({ accessToken, state });
          else resolve({ accessToken, state, expiresIn });
        }
      });
    };
    for (const server of servers) {
      server.once("close", onClose);
      server.on("request", onRequest);
    }
  });
}

async function safeText(response: Response, secretValues: readonly string[]): Promise<string> {
  // The request's own secret values, then secret shapes, are screened out before the cut (token-error-body.ts);
  // a body that cannot be read gives a constant text.
  // Known values come from this request only (no stored or environment values are read here).
  return await screenedTokenErrorText(
    response, secretValues, 500);
}

/** Resolve relative device verification URIs (e.g. OpenCode's `/console/device`) against the device endpoint origin. */
function resolveVerificationUri(raw: string, baseUrl: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  try {
    return new URL(trimmed, baseUrl).href;
  } catch {
    return trimmed;
  }
}

/** Epoch ms without Date.now in a way that's still injectable in tests (real path uses Date). */
function epochNow(): number {
  return new Date().getTime();
}

function dynamicOpenAiChatGptParams(provider: ConnectOAuthProviderConfig): {
  readonly params: Readonly<Record<string, string>>;
  readonly nonce?: string;
} {
  if (provider.vendor !== "openai-chatgpt") return { params: {} };
  const nonce = randomBytes(32).toString("base64url");
  const hostId = `urn:uuid:${randomBytes(16).toString("hex")}`;
  return {
    nonce,
    params: {
      agent_name_hint: "Omega",
      ext_agent_host_id: hostId,
      resource: "https://api.openai.com/v1",
      nonce
    }
  };
}

function validateOpenAiChatGptIdToken(idToken: string | undefined, expectedNonce: string, clientId?: string): void {
  if (idToken === undefined) throw new OAuthError("OpenAI ChatGPT sign-in did not return an ID token.");
  const parts = idToken.split(".");
  if (parts.length < 2) throw new OAuthError("OpenAI ChatGPT sign-in returned an invalid ID token.");
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
    if (payload.nonce !== expectedNonce) throw new OAuthError("OpenAI ChatGPT ID token nonce did not match this sign-in attempt.");
    if (clientId !== undefined) {
      const audience = payload.aud;
      const validAudience = typeof audience === "string"
        ? audience === clientId
        : Array.isArray(audience) && audience.includes(clientId);
      if (!validAudience) throw new OAuthError("OpenAI ChatGPT ID token audience did not match the issued client.");
    }
    if (typeof payload.sub !== "string" || payload.sub.trim().length === 0) {
      throw new OAuthError("OpenAI ChatGPT ID token has no subject.");
    }
  } catch (error) {
    if (error instanceof OAuthError) throw error;
    throw new OAuthError("OpenAI ChatGPT sign-in returned an invalid ID token.");
  }
}

// Token endpoint error bodies are screened, then cut for display. Imported last (hoisted) so the lines above keep their numbers.
import { screenedTokenErrorText, tokenResponseJson } from "./token-error-body.js";
