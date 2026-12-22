/**
 * What an MCP server entry must be before a command saves it. One set of rules for `omega mcp add`,
 * `connect` and `add-json` and for `/mcp add`. Every message names the field, and never repeats a value
 * that may be a credential. A leaf module (no imports).
 */

/** Why `url` cannot be a server's address, or undefined when it can. `<placeholder>` parts are left for `omega doctor`. */
export function mcpUrlProblem(url: string, field = "--url"): string | undefined {
  const address = url.trim();
  if (!/^(?:https?|wss?):\/\//iu.test(address)) {
    const scheme = /^([a-z][a-z0-9+.-]*):(?!\d)/iu.exec(address)?.[1];
    return scheme === undefined
      ? `${field} takes an http:// or https:// address; start it with https:// (or http:// for a local server)`
      : `${field} takes an http:// or https:// address, or ws:// or wss:// for a WebSocket server, not ${scheme}:`;
  }
  return URL.canParse(address) || /[<>{}]/u.test(address)
    ? undefined
    : `${field} is not a complete address, such as https://example.com/mcp`;
}

/** Why the values of a repeated `KEY=VALUE` flag cannot be used, or undefined when they can. `KEY=` (an empty value) is fine. */
export function mcpKeyValueProblem(args: readonly string[], flag: string): string | undefined {
  const malformed = args.some((arg, at) => arg === flag && !/^[^=]+=/u.test(args[at + 1] ?? ""));
  return malformed
    ? `${flag} takes KEY=VALUE, and one ${flag} has no KEY= in front of its value`
    : undefined;
}

const isText = (value: unknown): boolean =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean";

/** The first field of an `add-json` entry that has the wrong type, or undefined. Numbers and booleans in `env` and `headers` become text. */
export function mcpJsonEntryProblem(entry: Readonly<Record<string, unknown>>): string | undefined {
  const { command, trusted } = entry;
  if (command !== undefined && typeof command !== "string") return '"command" must be a string';
  if (command?.trim() === "") return '"command" is empty';
  for (const field of ["args", "enabledTools", "disabledTools", "nonSecretHeaders"]) {
    const list = entry[field];
    if (
      list !== undefined &&
      !(Array.isArray(list) && list.every((item) => typeof item === "string"))
    ) {
      return `"${field}" must be a list of strings`;
    }
  }
  for (const field of ["env", "headers"]) {
    const map = entry[field];
    if (map === undefined) continue;
    if (map === null || typeof map !== "object" || Array.isArray(map)) {
      return `"${field}" must be an object of KEY: "value" pairs`;
    }
    const wrong = Object.entries(map).find(([, value]) => !isText(value));
    if (wrong !== undefined) return `"${field}.${wrong[0]}" must be a string`;
  }
  return trusted !== undefined && typeof trusted !== "boolean"
    ? '"trusted" must be true or false'
    : undefined;
}
