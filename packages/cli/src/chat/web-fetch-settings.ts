import { DEFAULT_WEB_FETCH_USER_AGENT } from "@omega/core";

export const OMEGA_WEB_FETCH_USER_AGENT_ENV = "OMEGA_WEB_FETCH_USER_AGENT" as const;

/** Return a safe operator-supplied web_fetch identity, or the honest built-in default when unset/invalid. */
export function webFetchUserAgentFromEnv(env: Record<string, string | undefined>): string {
  const configured = env[OMEGA_WEB_FETCH_USER_AGENT_ENV]?.trim();
  return configured !== undefined &&
    configured.length > 0 &&
    configured.length <= 256 &&
    /^[\x20-\x7e]+$/u.test(configured)
    ? configured
    : DEFAULT_WEB_FETCH_USER_AGENT;
}
