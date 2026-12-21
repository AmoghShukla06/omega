/**
 * The single switch for a local-only session. It is deliberately environment-based so every
 * process started by Omega (including detached helpers) sees the same boundary.
 */
export const LOCAL_ONLY_ENV = "OMEGA_LOCAL_ONLY";

const FALSY_VALUES = new Set(["", "0", "false", "off", "no"]);

export function isLocalOnlyMode(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const value = env[LOCAL_ONLY_ENV]?.trim().toLowerCase();
  return value !== undefined && !FALSY_VALUES.has(value);
}

const LOCAL_ONLY_REMOTE_TOOL_NAMES = new Set([
  "fetch_url",
  "web_fetch",
  "web_fetch_many",
  "web_search",
]);

/** Remove the built-in tools whose executor can contact a remote service. */
export function filterLocalOnlyTools<T extends { readonly name: string }>(
  tools: readonly T[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): T[] {
  if (!isLocalOnlyMode(env)) return [...tools];
  return tools.filter(
    (tool) => !LOCAL_ONLY_REMOTE_TOOL_NAMES.has(tool.name) && !tool.name.startsWith("browser_"),
  );
}
