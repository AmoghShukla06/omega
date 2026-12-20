import { readFileSync } from "node:fs";
import path from "node:path";
import { ownField, regExpTest } from "../own-fields.js";
import { connectHomeDir, isConnectVendor, type ConnectVendor } from "./store.js";

/**
 * How a provider completes OAuth when no local browser / loopback callback is available
 * (over SSH, in CI, in containers, or when `--device` / `--headless` is passed).
 *
 * - `"device-code"`: RFC 8628 Device Authorization Grant (poll token endpoint with `device_code`).
 * - `"code-paste"`: PKCE S256 authorize URL printed for the user to open on any device, then paste
 *   the returned authorization code (or `code#state`) into the terminal.
 */
export type OAuthHeadlessMode = "device-code" | "code-paste";

/** Browser OAuth response style. Most providers use authorization-code + PKCE; a few use implicit tokens. */
export type OAuthBrowserFlow = "pkce" | "implicit";

/**
 * Pinned per-provider OAuth configuration. EVERY external endpoint and public client id lives
 * ONLY here so provider updates stay a single-file edit.
 *
 * SECURITY: OAuth client IDs are public. Installed-app client secrets may be embedded here because
 * Google documents them as non-confidential; web/server client secrets must never be added. Every
 * entry honors an optional `OMEGA_OAUTH_<VENDOR>_CLIENT_ID` env override or `--client-id`.
 */
export interface ConnectOAuthProviderConfig {
  readonly vendor: ConnectVendor;
  /** Human-readable provider / subscription label shown in CLI and TUI menus. */
  readonly label?: string;
  /** Public OAuth client id. Installed-app client secrets are public by design. */
  readonly clientId: string;
  /** Optional OpenAI-compatible inference endpoint declared alongside plugin OAuth metadata. */
  readonly inferenceBaseUrl?: string;
  /** Optional model used when a config-declared provider is selected without an explicit model. */
  readonly defaultModel?: string;
  /** Optional installed-app client secret sent to the token endpoint. */
  readonly clientSecret?: string;
  /** Optional environment variable overriding `clientId`. */
  readonly clientIdEnv?: string;
  /** Optional environment variable supplying a public installed-app client secret. */
  readonly clientSecretEnv?: string;
  /** Browser PKCE S256 authorization endpoint. */
  readonly authorizeUrl: string;
  /** Token exchange and refresh endpoint. Implicit providers may leave this as their revoke endpoint. */
  readonly tokenUrl: string;
  /** Optional fallback endpoint for providers with a compatible legacy token service. */
  readonly tokenUrlFallback?: string;
  /** RFC 8414 issuer used to discover missing OAuth endpoints in a configured provider. */
  readonly issuer?: string;
  /** Endpoint used to revoke an access token on logout, when the provider supports it. */
  readonly revokeUrl?: string;
  /** RFC 8628 device authorization endpoint (for `headlessMode: "device-code"`). */
  readonly deviceAuthorizationUrl?: string;
  /** Optional second endpoint used by provider-specific device authorization flows. */
  readonly deviceTokenUrl?: string;
  /** Provider-specific device flow wire format (default: RFC 8628). */
  readonly deviceFlowStyle?: "rfc8628" | "openai-deviceauth";
  /** Optional fallback verification URL displayed during device-code login. */
  readonly verificationUri?: string;
  /** OAuth scopes requested. */
  readonly scopes: readonly string[];
  /**
   * The EXACT loopback redirect URI the provider's OAuth client is registered with. When set,
   * browser login binds 127.0.0.1 to this exact port and serves this exact path. When absent, an
   * OS-assigned port + `/callback` is used (RFC 8252).
   */
  readonly redirectUri?: string;
  /**
   * Hostname placed in the dynamic loopback redirect URI (`http://<redirectHost>:<port>/callback`)
   * when `redirectUri` is not pinned. Loopback binding still uses IPv4 `127.0.0.1`.
   */
  readonly redirectHost?: "localhost" | "127.0.0.1";
  /**
   * Redirect URI used in headless manual code-paste mode when the provider supplies a hosted
   * code-display callback page.
   */
  readonly headlessRedirectUri?: string;
  /** Additional query parameters appended to `authorizeUrl` only in headless code-paste mode. */
  readonly headlessExtraAuthorizeParams?: Readonly<Record<string, string>>;
  /** How headless / SSH / CI / container sign-in completes without a local browser. */
  readonly headlessMode?: OAuthHeadlessMode;
  /** Preferred flow in interactive desktop sessions ("browser" vs "device-code"). */
  readonly defaultFlow?: "browser" | "device-code";
  /** Browser response style; defaults to PKCE authorization code. */
  readonly browserFlow?: OAuthBrowserFlow;
  /** False for device-only providers that have no verified browser loopback PKCE endpoint (`--browser` refused). */
  readonly supportsBrowserPkce?: boolean;
  /** Query parameter name for the redirect URI in `authorizeUrl` (default: `"redirect_uri"`). */
  readonly redirectParamName?: "redirect_uri" | "callback_url";
  /** Callback path for dynamic loopback redirects (default: `/callback`). */
  readonly callbackPath?: string;
  /** Wire encoding for POST requests to `tokenUrl` (`"form"` or `"json"`; default: `"form"`). */
  readonly tokenContentType?: "form" | "json";
  /** Additional static HTTP headers sent to device-authorization and token endpoints. */
  readonly extraHeaders?: Readonly<Record<string, string>>;
  /**
   * Credential authMode persisted in `~/.omega/connect.json`:
   * - `"oauth"` (default): stores OAuth access/refresh tokens with automatic refresh.
   * - `"apiKey"`: OAuth PKCE exchanges the code for a user-owned API key (e.g. OpenRouter).
   */
  readonly resultAuthMode?: "oauth" | "apiKey";
  /** Device-code providers that bind the device grant to a PKCE S256 verifier. */
  readonly devicePkce?: boolean;
  /** Additional static query parameters appended to `authorizeUrl`. */
  readonly extraAuthorizeParams?: Readonly<Record<string, string>>;
  /** Additional static parameters sent to the token endpoint on authorization-code and refresh grants. */
  readonly extraTokenParams?: Readonly<Record<string, string>>;
  /** Dynamic-client registration endpoint. Some providers issue the client id on the OAuth callback. */
  readonly registrationUrl?: string;
  /** True when the provider supports an enterprise host override (`--enterprise-url`, `GH_HOST`, or `GITLAB_INSTANCE_URL`). */
  readonly supportsEnterpriseHost?: boolean;
  /** Short plan / program badge displayed in `/login` and docs. */
  readonly planLabel?: string;
  /** Vendor-specific terms notice shown ONLY for this vendor before OAuth sign-in. */
  readonly termsNotice?: string;
  /** Confidence in these endpoints/literals. */
  readonly confidence: "high" | "medium" | "low";
  /** True when this path is known best-effort or pilot. */
  readonly bestEffort?: boolean;
  /** Short honest caveat surfaced to the user. */
  readonly caveat?: string;
}

/**
 * OAuth / subscription provider configs. Only vendors present in this table accept `--oauth`;
 * any other vendor is refused BEFORE the terms gate with a vendor-specific message pointing to
 * `omega login <vendor> --api-key`.
 */
export const CONNECT_OAUTH_PROVIDERS: Partial<Record<ConnectVendor, ConnectOAuthProviderConfig>> = {
  anthropic: {
    vendor: "anthropic",
    label: "Anthropic Claude Pro/Max",
    clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
    clientIdEnv: "OMEGA_OAUTH_ANTHROPIC_CLIENT_ID",
    authorizeUrl: "https://claude.ai/oauth/authorize",
    tokenUrl: "https://platform.claude.com/v1/oauth/token",
    tokenUrlFallback: "https://console.anthropic.com/v1/oauth/token",
    redirectHost: "localhost",
    headlessRedirectUri: "https://console.anthropic.com/oauth/code/callback",
    headlessExtraAuthorizeParams: { code: "true" },
    scopes: ["org:create_api_key", "user:profile", "user:inference"],
    headlessMode: "code-paste",
    defaultFlow: "browser",
    tokenContentType: "json",
    resultAuthMode: "oauth",
    planLabel: "Anthropic Claude Pro / Max (native subscription OAuth)",
    termsNotice:
      "Anthropic Claude Pro/Max OAuth signs in with your Claude subscription through Anthropic's official OAuth flow. " +
      "Usage is subject to Anthropic's subscription terms and plan limits.",
    confidence: "high",
    caveat: "This sign-in uses your Claude Pro/Max subscription limits rather than metered API billing."
  },
  openai: {
    vendor: "openai",
    label: "ChatGPT (OpenAI)",
    clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
    clientIdEnv: "OMEGA_OAUTH_OPENAI_CLIENT_ID",
    authorizeUrl: "https://auth.openai.com/oauth/authorize",
    tokenUrl: "https://auth.openai.com/oauth/token",
    deviceAuthorizationUrl: "https://auth.openai.com/api/accounts/deviceauth/usercode",
    deviceTokenUrl: "https://auth.openai.com/api/accounts/deviceauth/token",
    deviceFlowStyle: "openai-deviceauth",
    verificationUri: "https://auth.openai.com/codex/device",
    redirectUri: "http://localhost:1455/auth/callback",
    scopes: ["openid", "profile", "email", "offline_access"],
    headlessMode: "device-code",
    defaultFlow: "browser",
    resultAuthMode: "oauth",
    planLabel: "Sign in with ChatGPT (Plus / Pro)",
    termsNotice:
      "Sign in with ChatGPT uses your ChatGPT subscription through OpenAI's OAuth flow. " +
      "Usage is subject to OpenAI's ChatGPT subscription terms and plan rate limits, and may " +
      "be region gated. The API-key path offers metered billing and standard API data terms.",
    confidence: "high",
    bestEffort: true,
    caveat:
      "Sign in with ChatGPT routes through your ChatGPT plan limits and may be region-gated; " +
      "prefer an OpenAI API key (`omega login openai --api-key`) for metered API billing."
  },
  "openai-chatgpt": {
    vendor: "openai-chatgpt",
    label: "ChatGPT subscription (token sharing)",
    clientId: "dynamic_agent_client",
    authorizeUrl: "https://auth.openai.com/api/accounts/authorize",
    tokenUrl: "https://auth.openai.com/api/accounts/oauth/token",
    registrationUrl: "https://auth.openai.com/api/accounts/authorize",
    callbackPath: "/auth/callback",
    headlessRedirectUri: "http://127.0.0.1:1455/auth/callback",
    redirectHost: "127.0.0.1",
    scopes: ["openid", "profile", "email", "offline_access", "resource.invoke", "chatgpt.tokens.use.direct"],
    extraTokenParams: { resource: "https://api.openai.com/v1" },
    headlessMode: "code-paste",
    defaultFlow: "browser",
    resultAuthMode: "oauth",
    planLabel: "Sign in with ChatGPT (token sharing)",
    termsNotice:
      "Sign in with ChatGPT lets this user-registered Omega client use your ChatGPT subscription through OpenAI's OAuth flow. " +
      "Usage is subject to OpenAI's ChatGPT subscription terms and plan rate limits.",
    confidence: "high",
    caveat:
      "This sign-in shares a ChatGPT subscription token with Omega's user-registered client and follows OpenAI's plan limits; " +
      "use `omega login openai --api-key` for metered API billing."
  },
  "github-copilot": {
    vendor: "github-copilot",
    label: "GitHub Copilot",
    clientId: "Iv1.b507a08c87ecfe98",
    clientIdEnv: "OMEGA_OAUTH_GITHUB_CLIENT_ID",
    authorizeUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    deviceAuthorizationUrl: "https://github.com/login/device/code",
    verificationUri: "https://github.com/login/device",
    scopes: ["read:user"],
    headlessMode: "device-code",
    defaultFlow: "device-code",
    resultAuthMode: "oauth",
    supportsEnterpriseHost: true,
    planLabel: "GitHub Copilot (GitHub.com & Enterprise)",
    termsNotice:
      "GitHub Copilot OAuth signs in with your GitHub account (GitHub.com or GitHub Enterprise via " +
      "`--enterprise-url` / `GH_HOST`) using Device OAuth. Usage is governed by GitHub Copilot " +
      "subscription terms and your organization's Copilot policies. You can also authenticate with a " +
      "token via `omega login github-copilot --api-key`.",
    confidence: "high",
    caveat:
      "GitHub Enterprise Server requires `--enterprise-url <url>` or `GH_HOST=<hostname>`."
  },
  xai: {
    vendor: "xai",
    label: "xAI (Grok)",
    clientId: "b1a00492-073a-47ea-816f-4c329264a828",
    clientIdEnv: "OMEGA_OAUTH_XAI_CLIENT_ID",
    authorizeUrl: "https://auth.x.ai/oauth2/authorize",
    tokenUrl: "https://auth.x.ai/oauth2/token",
    deviceAuthorizationUrl: "https://auth.x.ai/oauth2/device/code",
    verificationUri: "https://accounts.x.ai/oauth2/device",
    redirectUri: "http://127.0.0.1:56121/callback",
    scopes: ["openid", "profile", "email", "offline_access", "grok-cli:access", "api:access"],
    headlessMode: "device-code",
    defaultFlow: "device-code",
    tokenContentType: "form",
    resultAuthMode: "oauth",
    planLabel: "xAI Grok (Device OAuth)",
    termsNotice:
      "xAI OAuth signs in with your xAI / SuperGrok account via device-code OAuth with automatic " +
      "token refresh and routes requests through xAI's CLI inference proxy. Usage is governed by " +
      "xAI's consumer subscription terms and rate limits. Use `omega login xai --api-key` for " +
      "metered xAI API billing.",
    confidence: "high",
    bestEffort: true,
    caveat:
      "xAI OAuth routes through your xAI subscription limits; an xAI API key (`omega login xai --api-key`) remains available for metered API billing."
  },
  opencode: {
    vendor: "opencode",
    label: "OpenCode",
    clientId: "opencode-cli",
    clientIdEnv: "OMEGA_OAUTH_OPENCODE_CLIENT_ID",
    authorizeUrl: "https://opencode.ai/console/login",
    tokenUrl: "https://opencode.ai/console/auth/device/token",
    deviceAuthorizationUrl: "https://opencode.ai/console/auth/device/code",
    verificationUri: "https://opencode.ai/console/device",
    scopes: [],
    headlessMode: "device-code",
    defaultFlow: "device-code",
    supportsBrowserPkce: false,
    tokenContentType: "json",
    extraHeaders: { "User-Agent": "opencode/cli" },
    resultAuthMode: "oauth",
    planLabel: "OpenCode Console (Device OAuth)",
    termsNotice:
      "OpenCode OAuth signs in with your OpenCode Console account via device-code OAuth and routes " +
      "inference through OpenCode's console endpoint under OpenCode's terms. You can also use an " +
      "OpenCode Zen API key via `omega login opencode --api-key` or import a local OpenCode login " +
      "with `omega login opencode --reuse`.",
    confidence: "high"
  },
  gitlab: {
    vendor: "gitlab",
    label: "GitLab Duo / Agent Platform",
    clientId: "fd180700a8f9c5d5557aca231632dd0611a1135a3bb510a741d5a988a3394fa7",
    clientIdEnv: "GITLAB_OAUTH_CLIENT_ID",
    authorizeUrl: "https://gitlab.com/oauth/authorize",
    tokenUrl: "https://gitlab.com/oauth/token",
    redirectUri: "http://127.0.0.1:8080/callback",
    scopes: ["api"],
    defaultFlow: "browser",
    resultAuthMode: "oauth",
    supportsEnterpriseHost: true,
    planLabel: "GitLab Duo / Agent Platform",
    termsNotice:
      "GitLab OAuth signs in with your GitLab account and routes GitLab Duo / Agent Platform requests " +
      "through GitLab's AI gateway under your GitLab subscription and organization policies. You can " +
      "also use a GitLab token via `omega login gitlab --api-key`.",
    confidence: "high",
    caveat:
      "GitLab self-managed instances need a public OAuth application with the exact callback " +
      "http://127.0.0.1:8080/callback and the `api` scope; set GITLAB_OAUTH_CLIENT_ID."
  },
  huggingface: {
    vendor: "huggingface",
    label: "Hugging Face",
    clientId: "26be6b09-91c5-47da-9861-d2d2bb7a7e36",
    clientIdEnv: "OMEGA_OAUTH_HUGGINGFACE_CLIENT_ID",
    authorizeUrl: "https://huggingface.co/oauth/authorize",
    tokenUrl: "https://huggingface.co/oauth/token",
    deviceAuthorizationUrl: "https://huggingface.co/oauth/device",
    verificationUri: "https://hf.co/oauth/device",
    scopes: ["openid", "profile", "inference-api"],
    headlessMode: "device-code",
    defaultFlow: "device-code",
    tokenContentType: "form",
    resultAuthMode: "oauth",
    planLabel: "Hugging Face Inference (Device OAuth)",
    termsNotice:
      "Hugging Face OAuth signs in with your Hugging Face account via RFC 8628 device-code OAuth " +
      "(scope `inference-api`) and routes requests through router.huggingface.co under Hugging Face's " +
      "terms. You can also use a token via `omega login huggingface --api-key` or `HF_TOKEN`.",
    confidence: "high"
  },
  qwen: {
    vendor: "qwen",
    label: "Qwen Code",
    clientId: "f0304373b74a44d2b584a3fb70ca9e56",
    clientIdEnv: "OMEGA_OAUTH_QWEN_CLIENT_ID",
    authorizeUrl: "https://chat.qwen.ai/authorize",
    tokenUrl: "https://chat.qwen.ai/api/v1/oauth2/token",
    deviceAuthorizationUrl: "https://chat.qwen.ai/api/v1/oauth2/device/code",
    verificationUri: "https://chat.qwen.ai/authorize",
    scopes: ["openid", "profile", "email", "model.completion"],
    headlessMode: "device-code",
    devicePkce: true,
    defaultFlow: "device-code",
    supportsBrowserPkce: false,
    resultAuthMode: "oauth",
    planLabel: "Qwen Code subscription (Device OAuth)",
    termsNotice:
      "Qwen OAuth signs in with your Qwen account via the official device-code flow and routes " +
      "inference through Qwen's subscription endpoint under Qwen's terms. You can also use " +
      "`omega login qwen --api-key` for a Qwen API key.",
    confidence: "high"
  },
  moonshot: {
    vendor: "moonshot",
    label: "Moonshot (Kimi)",
    clientId: "17e5f671-d194-4dfb-9706-5516cb48c098",
    clientIdEnv: "OMEGA_OAUTH_MOONSHOT_CLIENT_ID",
    authorizeUrl: "https://www.kimi.com/code/authorize_device",
    tokenUrl: "https://auth.kimi.com/api/oauth/token",
    deviceAuthorizationUrl: "https://auth.kimi.com/api/oauth/device_authorization",
    verificationUri: "https://www.kimi.com/code/authorize_device",
    scopes: [],
    headlessMode: "device-code",
    defaultFlow: "device-code",
    supportsBrowserPkce: false,
    tokenContentType: "form",
    resultAuthMode: "oauth",
    planLabel: "Kimi Code (Device OAuth)",
    termsNotice:
      "Moonshot Kimi OAuth signs in with your Kimi account via RFC 8628 device-code OAuth and " +
      "routes requests through Kimi's coding endpoint under Moonshot's subscription terms. For " +
      "metered API billing, use `omega login moonshot --api-key` (`MOONSHOT_API_KEY`).",
    confidence: "high",
    bestEffort: true,
    caveat:
      "Kimi OAuth routes to api.kimi.com/coding/v1 (default model `kimi-for-coding`); use `omega login moonshot --api-key` for api.moonshot.ai/v1."
  },
  "snowflake-cortex": {
    vendor: "snowflake-cortex",
    label: "Snowflake Cortex",
    clientId: "LOCAL_APPLICATION",
    authorizeUrl: "https://account.snowflakecomputing.com/oauth/authorize",
    tokenUrl: "https://account.snowflakecomputing.com/oauth/token-request",
    redirectHost: "127.0.0.1",
    callbackPath: "/",
    scopes: ["refresh_token"],
    defaultFlow: "browser",
    resultAuthMode: "oauth",
    extraHeaders: {
      Authorization: "Basic TE9DQUxfQVBQTElDQVRJT046TE9DQUxfQVBQTElDQVRJT04="
    },
    planLabel: "Snowflake Cortex (OAuth)",
    termsNotice:
      "Snowflake Cortex OAuth signs in to your Snowflake account and uses its Cortex service under Snowflake's subscription, account, and usage terms.",
    confidence: "high",
    caveat: "Set SNOWFLAKE_ACCOUNT or pass --account <account> so Omega can build the Snowflake account endpoint."
  },
  google: {
    vendor: "google",
    label: "Google Gemini / AI Ultra",
    // Google installed-app registrations are public, but repository secret scanning rejects the
    // published Gemini CLI registration literals. Keep them operator-configurable instead.
    clientId: "google-gemini-cli",
    clientIdEnv: "OMEGA_OAUTH_GOOGLE_CLIENT_ID",
    clientSecretEnv: "OMEGA_OAUTH_GOOGLE_CLIENT_SECRET",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scopes: [
      "https://www.googleapis.com/auth/cloud-platform",
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/userinfo.profile"
    ],
    redirectHost: "127.0.0.1",
    callbackPath: "/oauth2callback",
    headlessRedirectUri: "https://codeassist.google.com/authcode",
    extraAuthorizeParams: { access_type: "offline" },
    headlessMode: "code-paste",
    defaultFlow: "browser",
    resultAuthMode: "oauth",
    planLabel: "Google Gemini / AI Ultra subscription",
    termsNotice:
      "Sign in with Google uses your Gemini / AI Ultra subscription through Google's official OAuth " +
      "flow. Usage is subject to Google's Gemini subscription terms, plan limits, and regional availability.",
    confidence: "high",
    caveat:
      "This route uses Google's Code Assist service and your Google subscription limits; use `omega login google --api-key` for Gemini API billing."
  },
  vertex: {
    vendor: "vertex",
    label: "Google Vertex AI (gcloud ADC)",
    clientId: "google-cloud-sdk",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scopes: ["https://www.googleapis.com/auth/cloud-platform"],
    headlessMode: "device-code",
    defaultFlow: "device-code",
    supportsBrowserPkce: false,
    planLabel: "Google Vertex AI (gcloud ADC)",
    termsNotice: "Google Vertex AI sign-in uses your official gcloud Application Default Credentials and bills the Google Cloud project selected by your gcloud configuration.",
    confidence: "high"
  },
  digitalocean: {
    vendor: "digitalocean",
    label: "DigitalOcean GenAI",
    clientId: "b1a6c5158156caac821fd1b30253ca8acb52454a48fa744420e41889cb589f82",
    clientIdEnv: "OMEGA_OAUTH_DIGITALOCEAN_CLIENT_ID",
    authorizeUrl: "https://cloud.digitalocean.com/v1/oauth/authorize",
    // DigitalOcean's browser sign-in is implicit; this field is unused for login but retained for
    // the shared provider shape and token-refresh diagnostics.
    tokenUrl: "https://cloud.digitalocean.com/v1/oauth/revoke",
    revokeUrl: "https://cloud.digitalocean.com/v1/oauth/revoke",
    redirectUri: "http://localhost:1456/auth/callback",
    scopes: ["genai:read", "inference:query"],
    headlessMode: "code-paste",
    defaultFlow: "browser",
    browserFlow: "implicit",
    resultAuthMode: "oauth",
    planLabel: "DigitalOcean GenAI (subscription OAuth)",
    termsNotice:
      "DigitalOcean OAuth signs in with your DigitalOcean account and routes GenAI inference through " +
      "DigitalOcean's Gradient AI platform. Usage is subject to DigitalOcean's account, subscription, " +
      "and service limits. You can also use a DigitalOcean access token via `omega login digitalocean --api-key`.",
    confidence: "high"
  },
  openrouter: {
    vendor: "openrouter",
    label: "OpenRouter",
    clientId: "omega-cli",
    clientIdEnv: "OMEGA_OAUTH_OPENROUTER_CLIENT_ID",
    authorizeUrl: "https://openrouter.ai/auth",
    tokenUrl: "https://openrouter.ai/api/v1/auth/keys",
    scopes: [],
    headlessMode: "code-paste",
    defaultFlow: "browser",
    redirectParamName: "callback_url",
    tokenContentType: "json",
    resultAuthMode: "apiKey",
    planLabel: "OpenRouter (OAuth PKCE → API key)",
    termsNotice:
      "OpenRouter OAuth PKCE signs in through openrouter.ai/auth and exchanges the authorization code " +
      "for a user-owned OpenRouter API key stored in ~/.omega/connect.json (mode 0600). Usage is billed " +
      "directly to your OpenRouter account under OpenRouter's terms. You can also paste an existing key " +
      "with `omega login openrouter --api-key`.",
    confidence: "high"
  },
  poe: {
    vendor: "poe",
    label: "Poe",
    clientId: "client_728290227fc048cc9262091a1ea197ea",
    clientIdEnv: "OMEGA_OAUTH_POE_CLIENT_ID",
    authorizeUrl: "https://poe.com/oauth/authorize",
    tokenUrl: "https://api.poe.com/token",
    redirectHost: "127.0.0.1",
    scopes: ["apikey:create"],
    headlessMode: "code-paste",
    defaultFlow: "browser",
    resultAuthMode: "apiKey",
    planLabel: "Poe (OAuth PKCE → API key)",
    termsNotice:
      "Poe OAuth signs in through poe.com and exchanges the authorization code for a Poe API key " +
      "stored in ~/.omega/connect.json (mode 0600). Usage follows your Poe account terms and key expiry.",
    confidence: "high"
  }
};

/** Ordered list of Connect vendors that support OAuth / subscription sign-in. */
export const CONNECT_OAUTH_VENDORS: readonly ConnectVendor[] = [
  "anthropic",
  "openai",
  "openai-chatgpt",
  "google",
  "vertex",
  "github-copilot",
  "openrouter",
  "xai",
  "gitlab",
  "qwen",
  "moonshot",
  "huggingface",
  "opencode",
  "snowflake-cortex",
  "digitalocean",
  "poe"
];

/**
 * Normalize a GitHub Enterprise Server URL or hostname (from `--enterprise-url` or `GH_HOST`)
 * to its HTTPS origin + bare hostname. Rejects non-http(s) schemes and returns `undefined` for
 * github.com or empty values.
 */
export function normalizeSnowflakeAccount(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) {
    throw new Error("Snowflake account is required. Pass --account <account> or set SNOWFLAKE_ACCOUNT.");
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try { parsed = new URL(withScheme); }
  catch { throw new Error(`Invalid Snowflake account "${trimmed}".`); }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) && !parsed.hostname.toLowerCase().endsWith(".snowflakecomputing.com")) {
    throw new Error(`Invalid Snowflake account "${trimmed}".`);
  }
  if (parsed.pathname !== "/" || parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new Error(`Invalid Snowflake account "${trimmed}".`);
  }
  let host = parsed.hostname.toLowerCase();
  host = host.replace(/\.snowflakecomputing\.com$/u, "");
  if (!/^[a-z0-9](?:[a-z0-9_.-]*[a-z0-9])?$/u.test(host)) {
    throw new Error(`Invalid Snowflake account "${trimmed}".`);
  }
  return host;
}

export function normalizeEnterpriseHost(raw: string | undefined, defaultHost = "github.com"): { readonly origin: string; readonly host: string } | undefined {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`Invalid enterprise URL "${trimmed}". Pass a hostname or https:// URL (e.g. https://github.company.example).`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported enterprise URL scheme "${parsed.protocol}". Use https://.`);
  }
  const host = parsed.host.toLowerCase();
  const normalizedDefaultHost = defaultHost.toLowerCase().replace(/^www\./u, "");
  if (host === normalizedDefaultHost || host === `www.${normalizedDefaultHost}`) {
    return undefined;
  }
  return { origin: `${parsed.protocol}//${host}`, host };
}

interface ConfiguredOAuthProviderEntry {
  readonly id: string;
  readonly label?: string;
  readonly planLabel?: string;
  readonly baseUrl?: string;
  readonly defaultModel?: string;
  readonly kind?: "anthropic" | "openai-compatible";
  readonly oauth: Record<string, unknown>;
}

function configuredProvidersFile(env: NodeJS.ProcessEnv): string {
  const explicit = env.OMEGA_PROVIDERS_FILE?.trim();
  if (explicit) return path.resolve(explicit);
  // Keep this reader aligned with connectHomeDir without making provider discovery depend on a
  // provider store instance. `connectHomeDir` also applies the active Omega profile.
  return path.join(connectHomeDir(env), "providers.json");
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function ownProp(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" ? ownField(value, key) : undefined;
}

const CONFIGURED_OAUTH_PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/u;
const LOOPBACK_REDIRECT_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
/**
 * Built-in vendor aliases, reserved Omega chat backend names (matching model-registry-overlay.ts),
 * and Object.prototype keys that a config/plugin OAuth provider ID must never claim.
 */
const RESERVED_OAUTH_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
  // Reserved Omega chat backends (model-registry-overlay.ts:RESERVED_BACKEND_NAMES)
  "gateway",
  "vertex",
  "echo",
  "injected",
  "claude-code",
  // Built-in vendor aliases (vendor-metadata.ts:VENDOR_PROFILES[*].aliases)
  "claude",
  "codex",
  "gpt",
  "chatgpt-subscription",
  "gemini",
  "grok",
  "dashscope",
  "alibaba",
  "tongyi",
  "kimi",
  "glm",
  "zhipu",
  "nim",
  "nemotron",
  "togetherai",
  "fireworksai",
  "pplx",
  "sonar",
  "lm-studio",
  "lms",
  "hf",
  "solar",
  "jamba",
  "deep-infra",
  "sambanova-cloud",
  "aiml",
  "naver",
  "clovastudio",
  "hyperclova",
  "copilot",
  "github",
  "vertex-ai",
  "gcp-vertex",
  "azure-openai",
  "azure-ai",
  "do-genai",
  "do-ai"
]);

function isAllowedConfiguredOAuthProviderId(id: string): boolean {
  if (!regExpTest(CONFIGURED_OAUTH_PROVIDER_ID_PATTERN, id)) return false;
  const lower = id.toLowerCase();
  if (isConnectVendor(lower)) return false;
  if (Object.hasOwn(CONNECT_OAUTH_PROVIDERS, lower)) return false;
  if (RESERVED_OAUTH_PROVIDER_IDS.has(lower)) return false;
  return true;
}

function assertHttpsOAuthUrl(
  raw: string,
  field: string,
  vendor: string,
  options: { readonly allowQueryAndHash?: boolean } = {}
): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`OAuth ${field} for "${vendor}" is not a valid URL.`);
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
    throw new Error(
      `OAuth ${field} for "${vendor}" must use https:// without embedded credentials (got "${parsed.protocol}").`
    );
  }
  if (options.allowQueryAndHash === false && (parsed.search !== "" || parsed.hash !== "")) {
    throw new Error(`OAuth ${field} for "${vendor}" must not contain query parameters or fragments.`);
  }
  return raw;
}

function assertLoopbackRedirectUri(raw: string, vendor: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`OAuth redirectUri for "${vendor}" is not a valid URL.`);
  }
  if (
    parsed.protocol !== "http:" ||
    !LOOPBACK_REDIRECT_HOSTS.has(parsed.hostname.toLowerCase()) ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new Error(
      `OAuth redirectUri for "${vendor}" must use http:// with a loopback host (127.0.0.1, localhost, or [::1]).`
    );
  }
  return raw;
}

function normalizeOAuthIssuer(raw: string, vendor: string): string {
  const validated = assertHttpsOAuthUrl(raw, "issuer", vendor, { allowQueryAndHash: false });
  const parsed = new URL(validated);
  const normalizedPath = parsed.pathname.replace(/\/+$/u, "");
  return `${parsed.origin}${normalizedPath}`;
}

function configuredOAuthEntries(env: NodeJS.ProcessEnv = process.env): readonly ConfiguredOAuthProviderEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configuredProvidersFile(env), "utf8")) as unknown;
  } catch {
    return [];
  }
  const root = recordValue(parsed);
  if (root === undefined) return [];
  const rawProviders = ownProp(root, "providers");
  const entries: Array<{ readonly id?: unknown; readonly value: unknown }> = Array.isArray(rawProviders)
    ? rawProviders.map((value) => ({ value, id: ownProp(recordValue(value), "id") }))
    : recordValue(rawProviders) !== undefined
      ? Object.entries(recordValue(rawProviders)!).map(([id, value]) => ({ id, value }))
      : [];
  const result: ConfiguredOAuthProviderEntry[] = [];
  const seen = new Set<string>();
  for (const item of entries) {
    const value = recordValue(item.value);
    const id = nonEmptyString(item.id ?? ownProp(value, "id"));
    const oauth = recordValue(ownProp(value, "oauth"));
    if (id === undefined || oauth === undefined || !isAllowedConfiguredOAuthProviderId(id) || seen.has(id.toLowerCase())) continue;
    const clientId = nonEmptyString(ownProp(oauth, "clientId") ?? ownProp(oauth, "client_id"));
    const issuer = nonEmptyString(ownProp(oauth, "issuer"));
    const authorizeUrl = nonEmptyString(
      ownProp(oauth, "authorizeUrl") ?? ownProp(oauth, "authorizationEndpoint") ?? ownProp(oauth, "authorization_endpoint")
    );
    const tokenUrl = nonEmptyString(
      ownProp(oauth, "tokenUrl") ?? ownProp(oauth, "tokenEndpoint") ?? ownProp(oauth, "token_endpoint")
    );
    if (clientId === undefined || (issuer === undefined && (authorizeUrl === undefined || tokenUrl === undefined))) continue;
    seen.add(id.toLowerCase());
    const label = nonEmptyString(ownProp(value, "label"));
    const planLabel = nonEmptyString(ownProp(value, "planLabel"));
    const baseUrl = nonEmptyString(ownProp(value, "baseUrl"));
    const defaultModel = nonEmptyString(ownProp(value, "defaultModel"));
    const rawKind = ownProp(value, "kind");
    const kind = rawKind === "anthropic" || rawKind === "openai-compatible" ? rawKind : undefined;
    result.push({
      id,
      ...(label !== undefined ? { label } : {}),
      ...(planLabel !== undefined ? { planLabel } : {}),
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(defaultModel !== undefined ? { defaultModel } : {}),
      ...(kind !== undefined ? { kind } : {}),
      oauth
    });
  }
  return result;
}

/** Config-declared OAuth provider ids from `~/.omega/providers.json` (or `OMEGA_PROVIDERS_FILE`). */
export function configuredOAuthProviderIds(env: NodeJS.ProcessEnv = process.env): readonly ConnectVendor[] {
  return configuredOAuthEntries(env).map((entry) => entry.id as ConnectVendor);
}

/** All direct OAuth providers, built-ins first and config declarations after them. */
export function oauthProviderVendors(env: NodeJS.ProcessEnv = process.env): readonly ConnectVendor[] {
  return [...CONNECT_OAUTH_VENDORS, ...configuredOAuthProviderIds(env)];
}

/** Non-secret display metadata for a config-declared OAuth provider. */
export function configuredOAuthProviderLabel(vendor: ConnectVendor, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const entry = configuredOAuthEntries(env).find((candidate) => candidate.id === vendor);
  return entry?.planLabel ?? entry?.label;
}

function configuredOAuthProvider(vendor: ConnectVendor, env: NodeJS.ProcessEnv): ConfiguredOAuthProviderEntry | undefined {
  return configuredOAuthEntries(env).find((entry) => entry.id === vendor);
}

function configuredOAuthConfig(
  entry: ConfiguredOAuthProviderEntry,
  endpointOverrides?: Readonly<Pick<ConnectOAuthProviderConfig, "authorizeUrl" | "tokenUrl" | "deviceAuthorizationUrl">>,
  discovered?: Readonly<Record<string, unknown>>
): ConnectOAuthProviderConfig {
  const oauth = entry.oauth;
  const copyString = (key: string): string | undefined => nonEmptyString(ownProp(oauth, key));
  const rawIssuer = copyString("issuer");
  const issuer = rawIssuer !== undefined ? assertHttpsOAuthUrl(rawIssuer, "issuer", entry.id, { allowQueryAndHash: false }) : undefined;
  const rawAuthorizeUrl = endpointOverrides?.authorizeUrl
    ?? nonEmptyString(ownProp(oauth, "authorizeUrl") ?? ownProp(oauth, "authorizationEndpoint") ?? ownProp(oauth, "authorization_endpoint"))
    ?? nonEmptyString(ownProp(discovered, "authorization_endpoint"))
    ?? "";
  const authorizeUrl = rawAuthorizeUrl.length > 0 ? assertHttpsOAuthUrl(rawAuthorizeUrl, "authorizeUrl", entry.id) : "";
  const rawTokenUrl = endpointOverrides?.tokenUrl
    ?? nonEmptyString(ownProp(oauth, "tokenUrl") ?? ownProp(oauth, "tokenEndpoint") ?? ownProp(oauth, "token_endpoint"))
    ?? nonEmptyString(ownProp(discovered, "token_endpoint"))
    ?? "";
  const tokenUrl = rawTokenUrl.length > 0 ? assertHttpsOAuthUrl(rawTokenUrl, "tokenUrl", entry.id) : "";
  const rawDeviceAuthorizationUrl = endpointOverrides?.deviceAuthorizationUrl
    ?? nonEmptyString(ownProp(oauth, "deviceAuthorizationUrl") ?? ownProp(oauth, "device_authorization_endpoint") ?? ownProp(oauth, "device_endpoint"))
    ?? nonEmptyString(ownProp(discovered, "device_authorization_endpoint"));
  const deviceAuthorizationUrl =
    rawDeviceAuthorizationUrl !== undefined
      ? assertHttpsOAuthUrl(rawDeviceAuthorizationUrl, "deviceAuthorizationUrl", entry.id)
      : undefined;
  const rawVerificationUri = copyString("verificationUri");
  const verificationUri =
    rawVerificationUri !== undefined ? assertHttpsOAuthUrl(rawVerificationUri, "verificationUri", entry.id) : undefined;
  const rawRevokeUrl = copyString("revokeUrl") ?? nonEmptyString(ownProp(discovered, "revocation_endpoint"));
  const revokeUrl = rawRevokeUrl !== undefined ? assertHttpsOAuthUrl(rawRevokeUrl, "revokeUrl", entry.id) : undefined;
  const rawRedirectUri = copyString("redirectUri");
  const redirectUri = rawRedirectUri !== undefined ? assertLoopbackRedirectUri(rawRedirectUri, entry.id) : undefined;
  const rawHeadlessRedirectUri = copyString("headlessRedirectUri");
  const headlessRedirectUri =
    rawHeadlessRedirectUri !== undefined
      ? assertHttpsOAuthUrl(rawHeadlessRedirectUri, "headlessRedirectUri", entry.id)
      : undefined;
  const scopesRaw = ownProp(oauth, "scopes") ?? ownProp(oauth, "scope") ?? ownProp(discovered, "scopes_supported");
  const scopes = Array.isArray(scopesRaw)
    ? scopesRaw.filter((scope): scope is string => typeof scope === "string" && scope.trim().length > 0).map((scope) => scope.trim())
    : typeof scopesRaw === "string" ? scopesRaw.split(/\s+/u).filter(Boolean) : [];
  const flow = nonEmptyString(ownProp(oauth, "flow") ?? ownProp(oauth, "defaultFlow"))?.toLowerCase();
  const hasDevice = deviceAuthorizationUrl !== undefined;
  const headlessMode = flow === "browser" ? (hasDevice ? "device-code" : "code-paste") : flow === "device" || hasDevice ? "device-code" : "code-paste";
  const defaultFlow = flow === "device" ? "device-code" : "browser";
  const redirectHost = copyString("redirectHost");
  const headlessExtraAuthorizeParams = recordValue(ownProp(oauth, "headlessExtraAuthorizeParams"));
  const extraHeaders = recordValue(ownProp(oauth, "extraHeaders"));
  const extraAuthorizeParams = recordValue(ownProp(oauth, "extraAuthorizeParams"));
  const termsNotice = copyString("termsNotice");
  return {
    vendor: entry.id as ConnectVendor,
    label: entry.label ?? entry.id,
    ...(entry.baseUrl !== undefined ? { inferenceBaseUrl: entry.baseUrl } : {}),
    ...(entry.defaultModel !== undefined ? { defaultModel: entry.defaultModel } : {}),
    clientId: nonEmptyString(ownProp(oauth, "clientId") ?? ownProp(oauth, "client_id"))!,
    ...(issuer !== undefined ? { issuer } : {}),
    authorizeUrl,
    tokenUrl,
    ...(deviceAuthorizationUrl !== undefined ? { deviceAuthorizationUrl } : {}),
    ...(revokeUrl !== undefined ? { revokeUrl } : {}),
    ...(verificationUri !== undefined ? { verificationUri } : {}),
    ...(redirectUri !== undefined ? { redirectUri } : {}),
    ...(redirectHost === "localhost" || redirectHost === "127.0.0.1" ? { redirectHost: redirectHost as "localhost" | "127.0.0.1" } : {}),
    ...(headlessRedirectUri !== undefined ? { headlessRedirectUri } : {}),
    ...(headlessExtraAuthorizeParams !== undefined ? { headlessExtraAuthorizeParams: headlessExtraAuthorizeParams as Record<string, string> } : {}),
    scopes,
    headlessMode,
    defaultFlow,
    supportsBrowserPkce: ownProp(oauth, "supportsBrowserPkce") !== false,
    ...(ownProp(oauth, "redirectParamName") === "callback_url" ? { redirectParamName: "callback_url" as const } : {}),
    ...(ownProp(oauth, "tokenContentType") === "json" ? { tokenContentType: "json" as const } : {}),
    ...(extraHeaders !== undefined ? { extraHeaders: extraHeaders as Record<string, string> } : {}),
    ...(ownProp(oauth, "resultAuthMode") === "apiKey" ? { resultAuthMode: "apiKey" as const } : {}),
    ...(extraAuthorizeParams !== undefined ? { extraAuthorizeParams: extraAuthorizeParams as Record<string, string> } : {}),
    ...(entry.planLabel !== undefined ? { planLabel: entry.planLabel } : {}),
    ...(termsNotice !== undefined ? { termsNotice } : {}),
    confidence: "medium"
  } as ConnectOAuthProviderConfig;
}

/** Resolve a config-declared provider, performing RFC 8414 discovery for issuer-only entries. */
export async function resolveOAuthProviderConfigAsync(
  vendor: ConnectVendor,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly clientId?: string;
    readonly enterpriseUrl?: string;
    readonly fetch?: typeof fetch;
    readonly oauthEndpoints?: Readonly<Pick<ConnectOAuthProviderConfig, "authorizeUrl" | "tokenUrl" | "deviceAuthorizationUrl">>;
    readonly account?: string;
  } = {}
): Promise<ConnectOAuthProviderConfig | undefined> {
  const immediate = resolveOAuthProviderConfig(vendor, options);
  if (immediate !== undefined) return immediate;
  const env = options.env ?? process.env;
  const entry = configuredOAuthProvider(vendor, env);
  const rawIssuer = entry !== undefined ? nonEmptyString(ownProp(entry.oauth, "issuer")) : undefined;
  if (entry === undefined || rawIssuer === undefined) return undefined;
  const expectedIssuer = normalizeOAuthIssuer(rawIssuer, vendor);
  const issuer = new URL(expectedIssuer);
  const issuerPath = issuer.pathname.replace(/\/+$/u, "");
  const metadataUrls =
    issuerPath.length > 0
      ? [
          `${issuer.origin}/.well-known/oauth-authorization-server${issuerPath}`,
          `${issuer.origin}${issuerPath}/.well-known/openid-configuration`
        ]
      : [
          `${issuer.origin}/.well-known/oauth-authorization-server`,
          `${issuer.origin}/.well-known/openid-configuration`
        ];
  const fetchImpl = options.fetch ?? fetch;
  let metadata: Record<string, unknown> | undefined;
  let lastStatus = "";
  for (const metadataUrl of metadataUrls) {
    const response = await fetchImpl(metadataUrl, { headers: { accept: "application/json" } });
    lastStatus = String(response.status);
    if (!response.ok) continue;
    const value = await response.json() as unknown;
    metadata = recordValue(value);
    if (metadata !== undefined) break;
  }
  if (metadata === undefined) {
    throw new Error(`OAuth discovery failed for ${vendor} (${lastStatus || "no response"}).`);
  }
  const rawMetadataIssuer = nonEmptyString(ownProp(metadata, "issuer"));
  if (rawMetadataIssuer === undefined) {
    throw new Error(`OAuth discovery for ${vendor} did not return a matching issuer (RFC 8414 §3.3).`);
  }
  if (normalizeOAuthIssuer(rawMetadataIssuer, vendor) !== expectedIssuer) {
    throw new Error(
      `OAuth discovery issuer mismatch for ${vendor}: expected "${expectedIssuer}", got "${rawMetadataIssuer}".`
    );
  }
  const discovered = configuredOAuthConfig(entry, options.oauthEndpoints, metadata);
  if (discovered.authorizeUrl.length === 0 || discovered.tokenUrl.length === 0) {
    throw new Error(`OAuth discovery for ${vendor} did not provide authorization_endpoint and token_endpoint.`);
  }
  return options.clientId?.trim() && options.clientId.trim() !== discovered.clientId
    ? { ...discovered, clientId: options.clientId.trim() }
    : discovered;
}

/**
 * Resolve the effective OAuth provider configuration for `vendor`, applying any env/flag
 * public `clientId` override and any supported enterprise host override (`--enterprise-url`, `GH_HOST`,
 * or `GITLAB_INSTANCE_URL`).
 */
export function resolveOAuthProviderConfig(
  vendor: ConnectVendor,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly clientId?: string;
    readonly enterpriseUrl?: string;
    /** Endpoints discovered during login and persisted as non-secret credential metadata. */
    readonly oauthEndpoints?: Readonly<Pick<ConnectOAuthProviderConfig, "authorizeUrl" | "tokenUrl" | "deviceAuthorizationUrl">>;
    readonly account?: string;
  } = {}
): ConnectOAuthProviderConfig | undefined {
  const env = options.env ?? process.env;
  const builtIn = Object.hasOwn(CONNECT_OAUTH_PROVIDERS, vendor) ? CONNECT_OAUTH_PROVIDERS[vendor] : undefined;
  const configured =
    builtIn === undefined && isAllowedConfiguredOAuthProviderId(vendor) ? configuredOAuthProvider(vendor, env) : undefined;
  const base = builtIn ?? (configured === undefined ? undefined : configuredOAuthConfig(configured, options.oauthEndpoints));
  if (base === undefined) return undefined;

  // An issuer-only declaration is completed by resolveOAuthProviderConfigAsync before a login.
  // Keeping this synchronous resolver strict prevents an incomplete config from reaching a flow.
  if (base.authorizeUrl.length === 0 || base.tokenUrl.length === 0) return undefined;

  const envClientId = base.clientIdEnv !== undefined ? env[base.clientIdEnv]?.trim() : undefined;
  const envClientSecret = base.clientSecretEnv !== undefined ? env[base.clientSecretEnv]?.trim() : undefined;
  const clientId =
    options.clientId?.trim() ||
    (envClientId && envClientId.length > 0 ? envClientId : undefined) ||
    base.clientId;

  let resolved: ConnectOAuthProviderConfig;
  if (clientId !== base.clientId) {
    // A caller-supplied client id is a different registration; never pair it with Google's
    // built-in installed-app secret.
    const withoutBuiltInSecret = Object.fromEntries(
      Object.entries(base).filter(([key]) => key !== "clientSecret")
    ) as ConnectOAuthProviderConfig;
    resolved = {
      ...withoutBuiltInSecret,
      clientId,
      ...(envClientSecret !== undefined && envClientSecret.length > 0 ? { clientSecret: envClientSecret } : {})
    };
  } else {
    resolved = envClientSecret !== undefined && envClientSecret.length > 0
      ? { ...base, clientSecret: envClientSecret }
      : base;
  }

  if (vendor === "snowflake-cortex") {
    const account = normalizeSnowflakeAccount(options.account ?? env["SNOWFLAKE_ACCOUNT"]);
    resolved = {
      ...resolved,
      authorizeUrl: `https://${account}.snowflakecomputing.com/oauth/authorize`,
      tokenUrl: `https://${account}.snowflakecomputing.com/oauth/token-request`
    };
  }

  if (base.supportsEnterpriseHost) {
    const rawHost = vendor === "gitlab"
      ? options.enterpriseUrl?.trim() || env["GITLAB_HOST"]?.trim() || env["GITLAB_INSTANCE_URL"]?.trim()
      : options.enterpriseUrl?.trim() || env["GH_HOST"]?.trim();
    const enterprise = normalizeEnterpriseHost(rawHost, vendor === "gitlab" ? "gitlab.com" : "github.com");
    if (enterprise !== undefined) {
      resolved = vendor === "gitlab"
        ? {
            ...resolved,
            authorizeUrl: `${enterprise.origin}/oauth/authorize`,
            tokenUrl: `${enterprise.origin}/oauth/token`
          }
        : {
            ...resolved,
            authorizeUrl: `${enterprise.origin}/login/oauth/authorize`,
            tokenUrl: `${enterprise.origin}/login/oauth/access_token`,
            deviceAuthorizationUrl: `${enterprise.origin}/login/device/code`,
            verificationUri: `${enterprise.origin}/login/device`
          };
    }
  }

  return resolved;
}

/** Return the vendor-specific OAuth terms notice for `vendor`, or `undefined` if OAuth is unsupported. */
export function oauthTermsNoticeForVendor(vendor: ConnectVendor, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const builtIn = Object.hasOwn(CONNECT_OAUTH_PROVIDERS, vendor) ? CONNECT_OAUTH_PROVIDERS[vendor] : undefined;
  if (builtIn !== undefined) return builtIn.termsNotice;
  if (!isAllowedConfiguredOAuthProviderId(vendor)) return undefined;
  const configuredNotice = ownProp(configuredOAuthProvider(vendor, env)?.oauth, "termsNotice");
  return typeof configuredNotice === "string" ? configuredNotice : undefined;
}

/** Built-in client IDs that must never be sent upstream. */
const UNREGISTERED_PLACEHOLDER_CLIENT_IDS: ReadonlySet<string> = new Set(["google-gemini-cli"]);

/** True when `config` still holds a built-in placeholder client ID: neither `--client-id` nor `config.clientIdEnv` gave one. */
export function isPlaceholderOAuthClientId(config: ConnectOAuthProviderConfig): boolean {
  return UNREGISTERED_PLACEHOLDER_CLIENT_IDS.has(config.clientId.trim());
}

/** True when `vendor` has an OAuth provider whose resolved client ID (honoring `--client-id` and `clientIdEnv`) is not a placeholder. */
export function hasUsableOAuthClient(
  vendor: ConnectVendor,
  options: { readonly env?: NodeJS.ProcessEnv; readonly clientId?: string } = {}
): boolean {
  const base = CONNECT_OAUTH_PROVIDERS[vendor] ?? configuredOAuthProvider(vendor, options.env ?? process.env);
  if (base === undefined) return false;
  try {
    const resolved = resolveOAuthProviderConfig(vendor, options);
    if (resolved !== undefined) return !isPlaceholderOAuthClientId(resolved);
    return configuredOAuthProvider(vendor, options.env ?? process.env) !== undefined;
  } catch {
    return true;
  }
}

/** The refusal for a sign-in that would send a placeholder client ID upstream. */
export function placeholderOAuthClientIdRefusal(config: ConnectOAuthProviderConfig, vendor: string): string {
  const envHint = config.clientIdEnv !== undefined ? ` or set \`${config.clientIdEnv}\`` : "";
  return (
    `OAuth sign-in for ${vendor} needs your own registered public OAuth client ID (Omega has no registered public client for it yet). ` +
    `Pass \`--client-id <id>\`${envHint}, or use \`omega login ${vendor} --api-key\`.\n`
  );
}

/** Required `anthropic-beta` token enabling OAuth Bearer requests on Anthropic's Messages API. */
export const ANTHROPIC_OAUTH_BETA = "oauth-2025-04-20";

/** OpenCode Console endpoint queried (best-effort) after device OAuth login to capture the user's org ID. */
export const OPENCODE_CONSOLE_ORGS_URL = "https://opencode.ai/console/api/orgs";

/** Provider-specific inference overrides required when authenticating with an OAuth token instead of an API key. */
export interface OAuthInferenceRoute {
  readonly baseUrl?: string;
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  readonly defaultModel?: string;
}

/**
 * Single source of truth for OAuth-only inference routing (base URL, required headers, and default
 * model) shared by `connect/backend.ts` and `providers/resolve-selection.ts`.
 */
export function resolveOAuthInferenceRoute(
  vendor: ConnectVendor,
  env: NodeJS.ProcessEnv = process.env,
  meta?: Readonly<Record<string, string>>
): OAuthInferenceRoute | undefined {
  if (vendor === "xai") {
    const version = (Object.hasOwn(env, "OMEGA_XAI_CLIENT_VERSION") ? env["OMEGA_XAI_CLIENT_VERSION"]?.trim() : undefined) || "1.0.112";
    return {
      baseUrl: "https://cli-chat-proxy.grok.com/v1",
      defaultHeaders: {
        "x-grok-client-version": version,
        "x-grok-client-identifier": "grok-shell",
        "user-agent": `xai-grok-workspace/${version}`,
        "x-xai-token-auth": "xai-grok-cli"
      }
    };
  }
  if (vendor === "opencode") {
    const envOrg = Object.hasOwn(env, "OMEGA_OPENCODE_ORG_ID") ? env["OMEGA_OPENCODE_ORG_ID"]?.trim() : undefined;
    const metaOrg = meta !== undefined && Object.hasOwn(meta, "opencodeOrgId") ? meta["opencodeOrgId"]?.trim() : undefined;
    const orgId = envOrg || metaOrg;
    return {
      baseUrl: "https://opencode.ai/inference/openai/v1",
      defaultHeaders: {
        "user-agent": "opencode/cli",
        ...(orgId ? { "x-opencode-org-id": orgId } : {})
      }
    };
  }
  if (vendor === "google") {
    return {
      baseUrl: "https://cloudcode-pa.googleapis.com/v1internal",
      defaultModel: "gemini-3.5-flash-lite",
      defaultHeaders: {
        "x-goog-api-client": "gl-node/omega",
        "user-agent": "omega"
      }
    };
  }
  if (vendor === "snowflake-cortex") {
    const rawAccount = meta?.["snowflakeAccount"] ?? env["SNOWFLAKE_ACCOUNT"];
    if (rawAccount === undefined || rawAccount.trim().length === 0) return undefined;
    const account = normalizeSnowflakeAccount(rawAccount);
    return { baseUrl: `https://${account}.snowflakecomputing.com/api/v2/cortex/v1` };
  }
  if (vendor === "digitalocean") {
    return {
      baseUrl: "https://inference.do-ai.run/v1"
    };
  }
  if (vendor === "moonshot") {
    return {
      baseUrl: "https://api.kimi.com/coding/v1",
      defaultModel: "kimi-for-coding",
      defaultHeaders: {
        "x-msh-platform": "kimi_cli",
        "x-msh-version": "1.0.0",
        "user-agent": "KimiCLI/1.0.0"
      }
    };
  }
  if (vendor === "qwen") {
    return {
      baseUrl: "https://api.qwen.ai/compatible-mode/v1",
      defaultModel: "qwen3.8-max"
    };
  }
  return undefined;
}
