import type { ConnectVendor } from "./store.js";

/**
 * How a provider completes OAuth when no local browser / loopback callback is available
 * (over SSH, in CI, in containers, or when `--device` / `--headless` is passed).
 *
 * - `"device-code"`: RFC 8628 Device Authorization Grant (poll token endpoint with `device_code`).
 * - `"code-paste"`: PKCE S256 authorize URL printed for the user to open on any device, then paste
 *   the returned authorization code (or `code#state`) into the terminal.
 */
export type OAuthHeadlessMode = "device-code" | "code-paste";

/**
 * Pinned per-provider OAuth configuration. EVERY external endpoint and public client id lives
 * ONLY here so provider updates stay a single-file edit.
 *
 * SECURITY: NEVER embed OAuth client secrets here. Every entry uses a public PKCE / Device OAuth
 * client id (and honors an optional `OMEGA_OAUTH_<VENDOR>_CLIENT_ID` env override or `--client-id`).
 */
export interface ConnectOAuthProviderConfig {
  readonly vendor: ConnectVendor;
  /** Human-readable provider / subscription label shown in CLI and TUI menus. */
  readonly label?: string;
  /** Public OAuth client id (never a client secret). */
  readonly clientId: string;
  /** Optional environment variable overriding `clientId`. */
  readonly clientIdEnv?: string;
  /** Browser PKCE S256 authorization endpoint. */
  readonly authorizeUrl: string;
  /** Token exchange and refresh endpoint. */
  readonly tokenUrl: string;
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
  /** False for device-only providers that have no verified browser loopback PKCE endpoint (`--browser` refused). */
  readonly supportsBrowserPkce?: boolean;
  /** Query parameter name for the redirect URI in `authorizeUrl` (default: `"redirect_uri"`). */
  readonly redirectParamName?: "redirect_uri" | "callback_url";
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
  /** Additional static query parameters appended to `authorizeUrl`. */
  readonly extraAuthorizeParams?: Readonly<Record<string, string>>;
  /** True when the provider supports an enterprise host override (`--enterprise-url` / `GH_HOST`). */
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
  google: {
    vendor: "google",
    label: "Google Gemini (AI Ultra — pilot)",
    clientId: "omega-gemini-cli",
    clientIdEnv: "OMEGA_OAUTH_GOOGLE_CLIENT_ID",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    deviceAuthorizationUrl: "https://oauth2.googleapis.com/device/code",
    verificationUri: "https://www.google.com/device",
    scopes: ["openid", "email", "https://www.googleapis.com/auth/generative-language"],
    extraAuthorizeParams: { access_type: "offline", prompt: "consent" },
    headlessMode: "device-code",
    defaultFlow: "browser",
    resultAuthMode: "oauth",
    planLabel: "Google Gemini AI Ultra (pilot)",
    termsNotice:
      "Google Gemini OAuth (pilot, Sign in with Google / ai.dev/connect) is covered by Google's " +
      "Unpaid Services Terms: prompts and code sent through this sign-in may be logged for training " +
      "and product improvement by Google. Use `omega login google --api-key` with a paid " +
      "Gemini API key (or Vertex AI) for paid data terms.",
    confidence: "high",
    bestEffort: true,
    caveat:
      "Pilot: Google's Unpaid Services Terms apply (prompts/code may be logged for training). Use `omega login google --api-key` for paid data terms."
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
  }
};

/** Ordered list of Connect vendors that support OAuth / subscription sign-in. */
export const CONNECT_OAUTH_VENDORS: readonly ConnectVendor[] = [
  "openai",
  "github-copilot",
  "xai",
  "opencode",
  "huggingface",
  "moonshot",
  "openrouter",
  "google"
];

/**
 * Normalize a GitHub Enterprise Server URL or hostname (from `--enterprise-url` or `GH_HOST`)
 * to its HTTPS origin + bare hostname. Rejects non-http(s) schemes and returns `undefined` for
 * github.com or empty values.
 */
export function normalizeEnterpriseHost(raw: string | undefined): { readonly origin: string; readonly host: string } | undefined {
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
  if (host === "github.com" || host === "www.github.com") {
    return undefined;
  }
  return { origin: `${parsed.protocol}//${host}`, host };
}

/**
 * Resolve the effective OAuth provider configuration for `vendor`, applying any env/flag
 * public `clientId` override and (for GitHub Copilot) any GitHub Enterprise host override
 * (`--enterprise-url` or `GH_HOST`).
 */
export function resolveOAuthProviderConfig(
  vendor: ConnectVendor,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly clientId?: string;
    readonly enterpriseUrl?: string;
  } = {}
): ConnectOAuthProviderConfig | undefined {
  const base = CONNECT_OAUTH_PROVIDERS[vendor];
  if (base === undefined) return undefined;

  const env = options.env ?? process.env;
  const envClientId = base.clientIdEnv !== undefined ? env[base.clientIdEnv]?.trim() : undefined;
  const clientId =
    options.clientId?.trim() ||
    (envClientId && envClientId.length > 0 ? envClientId : undefined) ||
    base.clientId;

  let resolved: ConnectOAuthProviderConfig = clientId !== base.clientId ? { ...base, clientId } : base;

  if (base.supportsEnterpriseHost) {
    const rawHost = options.enterpriseUrl?.trim() || env["GH_HOST"]?.trim();
    const enterprise = normalizeEnterpriseHost(rawHost);
    if (enterprise !== undefined) {
      resolved = {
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
export function oauthTermsNoticeForVendor(vendor: ConnectVendor): string | undefined {
  return CONNECT_OAUTH_PROVIDERS[vendor]?.termsNotice;
}

/**
 * Built-in client IDs that no provider has registered (Google today, because Gemini CLI's client
 * requires an embedded client_secret). Sending one upstream fails as `invalid_client`, so OAuth
 * sign-in for Google needs the user's own client ID from `--client-id` or `OMEGA_OAUTH_GOOGLE_CLIENT_ID`.
 */
const UNREGISTERED_PLACEHOLDER_CLIENT_IDS: ReadonlySet<string> = new Set(["omega-gemini-cli"]);

/** True when `config` still holds a built-in placeholder client ID: neither `--client-id` nor `config.clientIdEnv` gave one. */
export function isPlaceholderOAuthClientId(config: ConnectOAuthProviderConfig): boolean {
  return UNREGISTERED_PLACEHOLDER_CLIENT_IDS.has(config.clientId.trim());
}

/** True when `vendor` has an OAuth provider whose resolved client ID (honoring `--client-id` and `clientIdEnv`) is not a placeholder. */
export function hasUsableOAuthClient(
  vendor: ConnectVendor,
  options: { readonly env?: NodeJS.ProcessEnv; readonly clientId?: string } = {}
): boolean {
  const base = CONNECT_OAUTH_PROVIDERS[vendor];
  if (base === undefined) return false;
  try {
    const resolved = resolveOAuthProviderConfig(vendor, options);
    return resolved !== undefined && !isPlaceholderOAuthClientId(resolved);
  } catch {
    return !isPlaceholderOAuthClientId(base);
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
  return undefined;
}
