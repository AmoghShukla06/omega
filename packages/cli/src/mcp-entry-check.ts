/**
 * What an MCP server entry must be before a command saves it. One set of rules for `omega mcp add`,
 * `connect` and `add-json` and for `/mcp add`. Every message names the field, and never repeats a value
 * that may be a credential. A leaf module (no imports).
 */

/** Why `url` cannot be a server's address, or undefined when it can. `<placeholder>` parts are left for `omega doctor`. */
export function mcpUrlProblem(url: string): string | undefined {
  const address = url.trim();
  if (!/^https?:\/\//iu.test(address)) {
    const scheme = /^([a-z][a-z0-9+.-]*):(?!\d)/iu.exec(address)?.[1];
    return scheme === undefined
      ? "--url takes an http:// or https:// address; start it with https:// (or http:// for a local server)"
      : `--url takes an http:// or https:// address, not ${scheme}:`;
  }
  return URL.canParse(address) || /[<>{}]/u.test(address)
    ? undefined
    : "--url is not a complete address, such as https://example.com/mcp";
}

/** Why the values of a repeated `KEY=VALUE` flag cannot be used, or undefined when they can. `KEY=` (an empty value) is fine. */
export function mcpKeyValueProblem(args: readonly string[], flag: string): string | undefined {
  const malformed = args.some((arg, at) => arg === flag && !/^[^=]+=/u.test(args[at + 1] ?? ""));
  return malformed
    ? `${flag} takes KEY=VALUE, and one ${flag} has no KEY= in front of its value`
    : undefined;
}

export interface McpJsonEntryFields {
  readonly command: string;
  readonly args?: string[];
  readonly env?: Record<string, string>;
  readonly trusted?: true;
}

/** The fields of an `add-json` object, or the one that has the wrong type. Numbers and booleans in `env` become text. */
export function mcpJsonEntryFields(
  parsed: Readonly<Record<string, unknown>>,
): { readonly fields: McpJsonEntryFields } | { readonly problem: string } {
  const { command, args, env, trusted } = parsed;
  if (typeof command !== "string") return { problem: 'add-json requires a "command" string' };
  if (command.trim() === "") return { problem: '"command" is empty' };
  if (
    args !== undefined &&
    !(Array.isArray(args) && args.every((arg) => typeof arg === "string"))
  ) {
    return { problem: '"args" must be a list of strings' };
  }
  if (env !== undefined && (env === null || typeof env !== "object" || Array.isArray(env))) {
    return { problem: '"env" must be an object of KEY: "value" pairs' };
  }
  if (trusted !== undefined && typeof trusted !== "boolean")
    return { problem: '"trusted" must be true or false' };
  const variables = Object.entries(env ?? {});
  const wrong = variables.find(
    ([, value]) =>
      typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean",
  );
  if (wrong !== undefined) return { problem: `"env.${wrong[0]}" must be a string` };
  return {
    fields: {
      command,
      ...(args !== undefined ? { args: [...(args as string[])] } : {}),
      ...(env !== undefined
        ? { env: Object.fromEntries(variables.map(([key, value]) => [key, String(value)])) }
        : {}),
      ...(trusted === true ? { trusted: true } : {}),
    },
  };
}
