import { CONNECT_OAUTH_PROVIDERS, CONNECT_OAUTH_VENDORS } from "../../connect/providers.js";
import type { ConnectVendor } from "../../connect/store.js";
import { VENDOR_PROFILES } from "../../connect/vendor-metadata.js";
import type { ReusableLoginVendor } from "../reusable-login.js";

/** OAuth / subscription provider selection actions emitted by the `/login` overlay. */
export type OAuthProviderMethod =
  | "claude-code"
  | "oauth-openai"
  | "oauth-github-copilot"
  | "oauth-xai"
  | "oauth-opencode"
  | "oauth-huggingface"
  | "oauth-moonshot"
  | "oauth-openrouter"
  | "oauth-google";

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
const REUSABLE_LOGIN_ORDER: readonly ReusableLoginVendor[] = ["codex"];

/**
 * Map an `AuthMethod` that starts a direct Connect OAuth sign-in to its Connect vendor id.
 * Returns `undefined` for non-OAuth actions (`apikey`, `browser-anthropic`, `claude-code`, `gateway`, `reuse`).
 */
export function oauthMethodToVendor(method: AuthMethod): ConnectVendor | undefined {
  if (method === "browser-openai" || method === "oauth-openai") return "openai";
  if (method === "oauth-github-copilot") return "github-copilot";
  if (method === "oauth-xai") return "xai";
  if (method === "oauth-opencode") return "opencode";
  if (method === "oauth-huggingface") return "huggingface";
  if (method === "oauth-moonshot") return "moonshot";
  if (method === "oauth-google") return "google";
  if (method === "oauth-openrouter") return "openrouter";
  return undefined;
}

/** Map an OAuth-capable Connect vendor id to its TUI `OAuthProviderMethod`. */
export function vendorToOAuthMethod(vendor: ConnectVendor): OAuthProviderMethod | undefined {
  switch (vendor) {
    case "openai": return "oauth-openai";
    case "github-copilot": return "oauth-github-copilot";
    case "xai": return "oauth-xai";
    case "opencode": return "oauth-opencode";
    case "huggingface": return "oauth-huggingface";
    case "moonshot": return "oauth-moonshot";
    case "google": return "oauth-google";
    case "openrouter": return "oauth-openrouter";
    default: return undefined;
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
  if (oauth !== undefined) {
    methods.push({
      kind: "oauth",
      label: oauth.planLabel ?? oauth.label ?? vendor,
      command: `omega auth login --${vendor} --oauth`,
      ...(oauth.termsNotice !== undefined ? { termsNotice: oauth.termsNotice } : {})
    });
  }
  const profile = VENDOR_PROFILES[vendor];
  if (profile.keyless !== true) {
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

export const OAUTH_PROVIDER_MENU_ENTRIES: readonly OAuthProviderMenuEntry[] = [
  CLAUDE_CODE_SUBSCRIPTION_MENU_ENTRY,
  ...CONNECT_OAUTH_VENDORS.flatMap((vendor) => {
    const cfg = CONNECT_OAUTH_PROVIDERS[vendor];
    const method = vendorToOAuthMethod(vendor);
    if (cfg === undefined || method === undefined) return [];
    const flowSummary =
      cfg.headlessMode === "device-code"
        ? cfg.defaultFlow === "device-code"
          ? "Device OAuth / Browser PKCE"
          : "Browser PKCE / Device code"
        : "Browser PKCE / Code paste";
    const pilotTag = cfg.vendor === "google" ? " · Unpaid Services Terms (training)" : "";
    return [
      {
        vendor,
        method,
        label: cfg.label ?? vendor,
        planLabel: cfg.planLabel ?? cfg.label ?? vendor,
        hint: `${cfg.planLabel ?? cfg.label ?? vendor} · ${flowSummary}${pilotTag} · or API key / Future AGI AI Gateway`,
        coverage: {
          connection: vendor === "openrouter"
            ? "direct OAuth → user-owned API key"
            : "direct OAuth",
          works: `${vendor === "openrouter" ? "routed" : cfg.label ?? vendor} chat · tools · models`,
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
        termsNotice: cfg.termsNotice ?? ""
      }
    ];
  })
];

/**
 * Shared menu-offering rule for the full-screen `/login` menu and `/import agents` guidance.
 * Offers API key, Subscription / OAuth (Claude Code local CLI + 8 direct OAuth providers),
 * Anthropic Console, and Future AGI AI Gateway. Reuse stays hidden in the menu until proven end-to-end.
 */
export function authMenuOffers(entry: AuthMenuEntry): boolean {
  if ("reuse" in entry) return entry.reuse !== "codex";
  if (entry.method === "browser-openai") return false;
  return entry.method !== "reuse" || REUSABLE_LOGIN_ORDER.some((reuse) => authMenuOffers({ reuse }));
}

export const AUTH_MENU_REUSABLE_LOGINS: readonly ReusableLoginVendor[] =
  REUSABLE_LOGIN_ORDER.filter((reuse) => authMenuOffers({ reuse }));
