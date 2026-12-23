import { CONNECT_OAUTH_PROVIDERS, configuredOAuthProviderIds, configuredOAuthProviderLabel, oauthProviderVendors } from "../../connect/providers.js";
import type { ConnectVendor } from "../../connect/store.js";
import { VENDOR_PROFILES } from "../../connect/vendor-metadata.js";
import type { ReusableLoginVendor } from "../reusable-login.js";

/** OAuth / subscription provider selection actions emitted by the `/login` overlay. */
export type OAuthProviderMethod =
  | "claude-code"
  | "oauth-anthropic"
  | "oauth-openai"
  | "oauth-openai-chatgpt"
  | "oauth-github-copilot"
  | "oauth-xai"
  | "oauth-opencode"
  | "oauth-huggingface"
  | "oauth-qwen"
  | "oauth-moonshot"
  | "oauth-openrouter"
  | "oauth-google"
  | "oauth-vertex"
  | "oauth-azure"
  | "oauth-gitlab"
  | "oauth-snowflake-cortex"
  | "oauth-digitalocean"
  | "oauth-poe"
  | `oauth-config:${string}`;

/** Known actions in the `/login` overlay, including retained handlers. */
export type AuthMethod =
  | "apikey"
  | "oauth"
  | "browser-anthropic"
  | "browser-openai"
  | "gateway"
  | "reuse"
  | OAuthProviderMethod;

export type AuthMenuEntry = { readonly method: AuthMethod } | { readonly reuse: ReusableLoginVendor };
const REUSABLE_LOGIN_ORDER: readonly ReusableLoginVendor[] = ["codex", "claude-code", "github-copilot"];

/**
 * Map an `AuthMethod` that starts a direct Connect OAuth sign-in to its Connect vendor id.
 * Returns `undefined` for non-OAuth actions (`apikey`, `browser-anthropic`, `claude-code`, `gateway`, `reuse`).
 */
export function oauthMethodToVendor(method: AuthMethod): ConnectVendor | undefined {
  if (method === "oauth-anthropic") return "anthropic";
  if (method === "browser-openai" || method === "oauth-openai") return "openai";
  if (method === "oauth-openai-chatgpt") return "openai-chatgpt";
  if (method === "oauth-github-copilot") return "github-copilot";
  if (method === "oauth-xai") return "xai";
  if (method === "oauth-opencode") return "opencode";
  if (method === "oauth-huggingface") return "huggingface";
  if (method === "oauth-qwen") return "qwen";
  if (method === "oauth-moonshot") return "moonshot";
  if (method === "oauth-google") return "google";
  if (method === "oauth-vertex") return "vertex";
  if (method === "oauth-openrouter") return "openrouter";
  if (method === "oauth-azure") return "azure";
  if (method === "oauth-gitlab") return "gitlab";
  if (method === "oauth-snowflake-cortex") return "snowflake-cortex";
  if (method === "oauth-digitalocean") return "digitalocean";
  if (method === "oauth-poe") return "poe";
  if (method.startsWith("oauth-config:")) return method.slice("oauth-config:".length) as ConnectVendor;
  return undefined;
}

/** Map an OAuth-capable Connect vendor id to its TUI `OAuthProviderMethod`. */
export function vendorToOAuthMethod(vendor: ConnectVendor, env: NodeJS.ProcessEnv = process.env): OAuthProviderMethod | undefined {
  switch (vendor) {
    case "anthropic": return "oauth-anthropic";
    case "openai": return "oauth-openai";
    case "openai-chatgpt": return "oauth-openai-chatgpt";
    case "github-copilot": return "oauth-github-copilot";
    case "xai": return "oauth-xai";
    case "opencode": return "oauth-opencode";
    case "huggingface": return "oauth-huggingface";
    case "qwen": return "oauth-qwen";
    case "moonshot": return "oauth-moonshot";
    case "google": return "oauth-google";
    case "vertex": return "oauth-vertex";
    case "openrouter": return "oauth-openrouter";
    case "azure": return "oauth-azure";
    case "gitlab": return "oauth-gitlab";
    case "snowflake-cortex": return "oauth-snowflake-cortex";
    case "digitalocean": return "oauth-digitalocean";
    case "poe": return "oauth-poe";
    default: return configuredOAuthProviderIds(env).includes(vendor) ? `oauth-config:${vendor}` : undefined;
  }
}

/** One sign-in method available for a given model provider in the `/login` picker. */
export interface ProviderSignInMethod {
  readonly kind: "oauth" | "api-key" | "console" | "claude-code" | "gateway";
  readonly label: string;
  readonly command: string;
  /** Vendor-specific terms notice when `kind === "oauth"`; never another vendor's notice. */
  readonly termsNotice?: string;
}

/**
 * List the sign-in methods available for `vendor` (Subscription/OAuth sign-in when supported,
 * API key, optional Anthropic Console / Claude Code binary, and Future AGI AI Gateway).
 */
export function providerSignInMethods(vendor: ConnectVendor): readonly ProviderSignInMethod[] {
  const methods: ProviderSignInMethod[] = [];
  const oauth = CONNECT_OAUTH_PROVIDERS[vendor];
  const configuredLabel = configuredOAuthProviderLabel(vendor);
  if (oauth !== undefined || configuredLabel !== undefined) {
    methods.push({
      kind: "oauth",
      label: oauth?.planLabel ?? oauth?.label ?? configuredLabel ?? vendor,
      command: vendor === "snowflake-cortex"
        ? "omega auth login --snowflake-cortex --oauth --account <account>"
        : `omega auth login ${oauth !== undefined ? `--${vendor}` : `--provider ${vendor}`} --oauth`,
      ...(oauth?.termsNotice !== undefined ? { termsNotice: oauth.termsNotice } : {})
    });
  } else if (vendor === "azure") {
    methods.push({
      kind: "oauth",
      label: "Microsoft Entra ID via Azure CLI",
      command: "omega auth login --azure --reuse",
      termsNotice: AZURE_CLI_SUBSCRIPTION_MENU_ENTRY.termsNotice
    });
  }
  const profile = VENDOR_PROFILES[vendor];
  if (profile !== undefined && profile.keyless !== true && profile.authKind !== "adc") {
    methods.push({
      kind: "api-key",
      label: `${profile.label} API key`,
      command: `omega login ${vendor} --api-key`
    });
  }
  if (vendor === "anthropic") {
    methods.push({
      kind: "console",
      label: "Anthropic Console (API key)",
      command: "omega login claude"
    });
    methods.push({
      kind: "claude-code",
      label: "Claude Code local binary",
      command: "omega login --reuse"
    });
  }
  methods.push({
    kind: "gateway",
    label: "Future AGI AI Gateway",
    command: "omega login --api-key <key> --gateway-url <url>"
  });
  return methods;
}

/** The compact coverage row shown for a selected subscription/OAuth provider. */
export interface OAuthProviderCoverage {
  /** How Omega reaches the provider after sign-in. */
  readonly connection: string;
  /** The user-facing surfaces supported by the route. */
  readonly works: string;
  /** The provider or local setup constraint users should know before choosing it. */
  readonly limits: string;
}

/** Per-provider OAuth / subscription entry shown in the `/login` Subscription / OAuth sub-picker. */
export interface OAuthProviderMenuEntry {
  readonly vendor: ConnectVendor | "claude-code";
  readonly method: OAuthProviderMethod;
  readonly label: string;
  readonly planLabel: string;
  readonly hint: string;
  readonly coverage: OAuthProviderCoverage;
  readonly termsNotice: string;
}

const CLAUDE_CODE_SUBSCRIPTION_MENU_ENTRY: OAuthProviderMenuEntry = {
  vendor: "claude-code",
  method: "claude-code",
  label: "Claude Pro/Max (via local Claude Code)",
  planLabel: "Claude Pro / Max (local claude CLI)",
  hint: "Claude subscription · runs your unmodified local `claude` CLI (no token stored) · switches to claude-code",
  coverage: {
    connection: "via local Claude Code",
    works: "chat · tools · Claude models",
    limits: "requires `claude` on PATH · no Omega token"
  },
  termsNotice: ""
};

const AZURE_CLI_SUBSCRIPTION_MENU_ENTRY: OAuthProviderMenuEntry = {
  vendor: "azure",
  method: "oauth-azure",
  label: "Azure OpenAI / AI Services (Azure CLI)",
  planLabel: "Microsoft Entra ID via Azure CLI",
  hint: "official Azure CLI token · run `az login` first · resource from AZURE_OPENAI_ENDPOINT or AZURE_OPENAI_RESOURCE",
  coverage: {
    connection: "via local Azure CLI",
    works: "chat · tools · Azure deployments",
    limits: "requires `az login` · your Azure resource"
  },
  termsNotice: "Azure CLI signs in with your Microsoft Entra ID session and sends a bearer token to your Azure OpenAI or AI Services resource. Usage follows your Azure subscription, resource configuration, and Microsoft terms."
};

export function oauthProviderMenuEntries(env: NodeJS.ProcessEnv = process.env): readonly OAuthProviderMenuEntry[] {
  return [
    CLAUDE_CODE_SUBSCRIPTION_MENU_ENTRY,
    ...oauthProviderVendors(env).flatMap((vendor) => {
    const cfg = CONNECT_OAUTH_PROVIDERS[vendor];
    const method = vendorToOAuthMethod(vendor, env);
    if (cfg === undefined && configuredOAuthProviderLabel(vendor, env) === undefined) return [];
    const flowSummary = cfg === undefined
      ? "Browser PKCE / Device code"
      : cfg.vendor === "vertex"
        ? "gcloud ADC import"
      : cfg.headlessMode === "device-code"
        ? cfg.defaultFlow === "device-code"
          ? "Device OAuth / Browser PKCE"
          : "Browser PKCE / Device code"
        : "Browser PKCE / Code paste";
    const label = cfg?.label ?? configuredOAuthProviderLabel(vendor, env) ?? vendor;
    const planLabel = cfg?.planLabel ?? label;
    return [
      {
        vendor,
        method: method!,
        label,
        planLabel,
        hint: `${planLabel} · ${flowSummary} · or API key / Future AGI AI Gateway`,
        coverage: {
          connection: vendor === "openrouter" || vendor === "poe"
            ? "direct OAuth → user-owned API key"
            : cfg?.vendor === "vertex"
              ? "gcloud ADC import"
              : "direct OAuth",
          works: `${vendor === "openrouter" ? "routed" : label} chat · tools · models`,
          limits: vendor === "openai"
            ? "ChatGPT plan limits and availability apply"
            : vendor === "github-copilot"
              ? "account and organization policy apply"
              : vendor === "google"
                ? "Gemini AI Ultra access applies"
                : vendor === "moonshot"
                  ? "Kimi Code access applies"
                  : vendor === "huggingface"
                    ? "Inference access applies"
                    : vendor === "opencode"
                      ? "OpenCode Console access applies"
                      : vendor === "openrouter"
                        ? "OpenRouter balance applies"
                        : "provider access and plan limits apply"
        },
        termsNotice: cfg?.termsNotice ?? ""
      }
    ];
    }),
    AZURE_CLI_SUBSCRIPTION_MENU_ENTRY
  ];
}

export const OAUTH_PROVIDER_MENU_ENTRIES: readonly OAuthProviderMenuEntry[] = oauthProviderMenuEntries();

/**
 * Shared menu-offering rule for the full-screen `/login` menu and `/import agents` guidance.
 * Offers API key, Subscription / OAuth (native Anthropic OAuth, local Claude Code, and direct OAuth providers),
 * Anthropic Console, Future AGI AI Gateway, and read-only reuse of an existing CLI or editor login.
 */
export function authMenuOffers(entry: AuthMenuEntry): boolean {
  if ("reuse" in entry) return true;
  if (entry.method === "browser-openai") return false;
  return entry.method !== "reuse" || REUSABLE_LOGIN_ORDER.some((reuse) => authMenuOffers({ reuse }));
}

export const AUTH_MENU_REUSABLE_LOGINS: readonly ReusableLoginVendor[] =
  REUSABLE_LOGIN_ORDER.filter((reuse) => authMenuOffers({ reuse }));
