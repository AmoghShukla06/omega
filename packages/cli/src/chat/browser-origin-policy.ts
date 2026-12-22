import type { SurfaceBrowserOriginPolicy } from "@omega/core";

import type { ChatConfig } from "./config.js";

/**
 * Which sites the interactive chat's browser may reach, from the `browser` block of the chat config:
 * `allowedOrigins` (absent: any http(s) origin, private and loopback hosts included), `deniedOrigins` (exact origins and `*.host` patterns,
 * refused even when allowed) and `blockIpLiterals` (refuse every IP-literal host). The browser provider validates
 * and enforces them; this module only carries them from the config to the provider and to `/browser`.
 */
export interface ChatBrowserOriginPolicy {
  /** null: any http(s) origin, private and loopback hosts included. */
  readonly allowedOrigins: readonly string[] | null;
  readonly deniedOrigins: readonly string[];
  readonly blockIpLiterals: boolean;
}

export function browserOriginPolicyFromConfig(config: Pick<ChatConfig, "browser">): ChatBrowserOriginPolicy {
  const browser = config.browser;
  const allowed = browser !== undefined && Object.hasOwn(browser, "allowedOrigins") ? browser.allowedOrigins : undefined;
  return {
    allowedOrigins: allowed === undefined ? null : [...allowed],
    deniedOrigins: [...(browser?.deniedOrigins ?? [])],
    blockIpLiterals: browser?.blockIpLiterals === true
  };
}

/** Resolve the user's managed-browser attachment, preferring explicit chat config over the environment. */
export function browserCdpEndpointFromConfig(
  config: Pick<ChatConfig, "browser">,
  env: Readonly<Record<string, string | undefined>> = process.env
): string | undefined {
  if (config.browser !== undefined && Object.hasOwn(config.browser, "cdpEndpoint")) {
    const endpoint = config.browser.cdpEndpoint;
    return endpoint === undefined ? undefined : endpoint.trim() || undefined;
  }
  return env.OMEGA_BROWSER_CDP_ENDPOINT?.trim() || undefined;
}

/** The three `/browser` policy lines: allowed, denied, IP literals. */
export function describeBrowserOriginPolicy(policy: ChatBrowserOriginPolicy): string[] {
  return [
    `  Allowed origins: ${policy.allowedOrigins === null ? "any http(s) origin" : policy.allowedOrigins.length === 0 ? "none" : policy.allowedOrigins.join(", ")}`,
    `  Denied origins: ${policy.deniedOrigins.length === 0 ? "none" : policy.deniedOrigins.join(", ")}`,
    `  IP literals: ${policy.blockIpLiterals ? "blocked" : "allowed"}`
  ];
}

/** The browser options `discoverPlatformAgentTools` takes for a resolved policy; a field the config leaves unset is left out. */
export function browserPolicyOptions(policy: ChatBrowserOriginPolicy): {
  readonly browserAllowedOrigins?: readonly string[];
  readonly browserDeniedOrigins?: readonly string[];
  readonly browserBlockIpLiterals?: boolean;
} {
  return {
    ...(policy.allowedOrigins !== null ? { browserAllowedOrigins: policy.allowedOrigins } : {}),
    ...(policy.deniedOrigins.length > 0 ? { browserDeniedOrigins: policy.deniedOrigins } : {}),
    ...(policy.blockIpLiterals ? { browserBlockIpLiterals: true } : {})
  };
}

/**
 * The policy as the surface attestation states it, from the same resolved policy the browser tools receive. No
 * restriction is `unrestricted`; an allow list alone is an `allowlist` with its origins; a deny list or the
 * IP-literal block makes it `restricted`, which counts the origins and names none.
 */
export function surfaceBrowserOriginPolicy(policy: ChatBrowserOriginPolicy): SurfaceBrowserOriginPolicy {
  if (policy.deniedOrigins.length === 0 && !policy.blockIpLiterals) {
    return policy.allowedOrigins === null ? { kind: "unrestricted" } : { kind: "allowlist", origins: [...policy.allowedOrigins] };
  }
  return {
    kind: "restricted",
    allowedOriginCount: policy.allowedOrigins === null ? null : policy.allowedOrigins.length,
    deniedOriginCount: policy.deniedOrigins.length,
    ipLiteralsBlocked: policy.blockIpLiterals
  };
}
