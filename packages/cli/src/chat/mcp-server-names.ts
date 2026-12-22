/**
 * MCP server names: the tool-name prefix a name gives, and the names that cannot be loaded side by side.
 * A leaf module (no imports), so the config command and the chat bridge share one rule.
 */

/**
 * The LIVE tool-name prefix core gives a server's bridged tools. The bridge asks for
 * `${server.name}_` but core's `normalizeMcpToolName` rewrites every character outside
 * `[A-Za-z0-9_.-]` to `_` on the FINAL name (server "café" bridges tools as
 * `caf__<tool>`, not `café_<tool>`), so every prefix match against live tool names must use this
 * normalized form — raw-name matching silently misses exotic server names.
 */
export function mcpServerToolPrefix(serverName: string): string {
  return `${serverName.replace(/[^A-Za-z0-9_.-]/g, "_")}_`;
}

/** Live server state is kept by lower-cased name, so the prefix is compared the same way. */
const clashKey = (name: string): string => mcpServerToolPrefix(name.trim()).toLowerCase();

/** The first of `others` that `name` cannot be loaded next to; the same name exactly is not a clash. */
export function clashingMcpServerName(name: string, others: readonly string[]): string | undefined {
  const key = clashKey(name);
  return others.find((other) => other !== name && clashKey(other) === key);
}

/** The servers to leave out, each with the earlier server that already has its tool-name prefix. */
export function mcpServerNameClashes<T extends { readonly name: string }>(
  servers: readonly T[],
): ReadonlyMap<T, T> {
  const first = new Map<string, T>();
  const leftOut = new Map<T, T>();
  for (const server of servers) {
    const key = clashKey(server.name);
    const kept = first.get(key);
    if (kept === undefined) first.set(key, server);
    else leftOut.set(server, kept);
  }
  return leftOut;
}

/** Whether two names are the same once letter case is ignored. */
export function sameMcpServerNameIgnoringCase(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

/**
 * The server a typed name means: the exact name when there is one, else the only one that matches
 * without letter case. When several match that way it is none of them, so no command acts on the wrong one.
 */
export function findMcpServerByName<T extends { readonly name: string }>(
  servers: readonly T[],
  typed: string,
): T | undefined {
  const name = typed.trim();
  const exact =
    servers.find((server) => server.name === typed) ??
    servers.find((server) => server.name === name);
  if (exact !== undefined) return exact;
  const matches = servers.filter((server) => sameMcpServerNameIgnoringCase(server.name, name));
  return matches.length === 1 ? matches[0] : undefined;
}

/** Why `name` cannot be used next to `other`, as the end of a sentence that names `name`. */
export function mcpNameClashReason(
  name: string,
  other: string,
  quote: (name: string) => string,
): string {
  if (name === other) return "another server has the same name";
  return sameMcpServerNameIgnoringCase(name, other)
    ? `${quote(other)} has the same name apart from capital letters`
    : `its tools would be named like those of ${quote(other)} (${mcpServerToolPrefix(name)}<tool>)`;
}

/** The sentence for a server that is left out because `other` is loaded, or already configured. */
export function mcpNameClashNote(name: string, other: string): string {
  return `"${name}" cannot be used next to "${other}": ${mcpNameClashReason(name, other, (quoted) => `"${quoted}"`)}`;
}
