/**
 * Pure parser for the in-chat `/mcp add` command (Phase MCP slice 1). Turns the raw arg list (everything
 * after `/mcp add`) into a real `McpServerEntry`, OR a friendly error string. Kept pure + standalone so it
 * is unit-testable without the TUI: the live controller calls this, then writes the entry through the SAME
 * `addMcpServer` writer the `omega mcp add` CLI uses.
 *
 * Supported forms:
 *   /mcp add <name> <command> [args…] [--cwd DIR] [--env K=V …]  → stdio transport
 *   /mcp add <name> --url <url> [--header K=V …] [--token-env VAR]  → http (Streamable-HTTP) transport
 *
 * Governance: the caller forces `trusted:false` (gated) — an arbitrary server typed in-chat must NOT inherit
 * a permissive default; its tools require approval.
 */
import type { McpServerEntry } from "../mcp-command.js";
import { mcpUrlProblem } from "../mcp-entry-check.js";
import { isValidMcpAuthHeader, isValidMcpAuthPrefix, type ChatMcpServerConfig } from "./config.js";

export type McpAddParse =
  | { readonly ok: true; readonly entry: McpServerEntry & Pick<ChatMcpServerConfig, "authHeader" | "authPrefix"> }
  | { readonly ok: false; readonly error: string };

const USAGE =
  "usage: /mcp add <name> <command> [args…] [--cwd DIR] [--env K=V] [-- <args…>] | /mcp add <name> --url <url> [--header K=V] [--token-env VAR [--token-header <name>] [--token-prefix <text>]]";

/** Parse `argv` = the tokens AFTER `/mcp add`. */
export function parseMcpAddArgs(argv: readonly string[]): McpAddParse {
  const positional: string[] = [];
  const env: Record<string, string> = {};
  const headers: Record<string, string> = {};
  let cwd: string | undefined;
  let url: string | undefined;
  let authTokenEnv: string | undefined;
  let authHeader: string | undefined;
  let authPrefix: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") {
      // Everything after a literal `--` is positional passthrough (server args that start with `--`).
      positional.push(...argv.slice(i + 1));
      break;
    }
    // `--json` is the chat surface's output flag, not an MCP server argument. It is handled by
    // the surrounding slash-command registry; accept it here so line mode and TUI share a parser.
    if (arg === "--json") continue;
    if (arg === "--url") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return fail(`--url needs a URL. ${USAGE}`);
      url = value;
      i += 1;
      continue;
    }
    if (arg === "--cwd") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return fail(`${arg} needs a directory. ${USAGE}`);
      cwd = value;
      i += 1;
      continue;
    }
    if (arg === "--token-env") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return fail(`--token-env needs a variable name. ${USAGE}`);
      authTokenEnv = value;
      i += 1;
      continue;
    }
    if (arg === "--token-header" || arg === "--token-prefix") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return fail(`${arg} needs a value. ${USAGE}`);
      if (!(arg === "--token-header" ? isValidMcpAuthHeader(value) : isValidMcpAuthPrefix(value))) {
        return fail(`${arg} is invalid: use a permitted HTTP header name or a printable ASCII prefix of at most 32 characters.`);
      }
      if (arg === "--token-header") authHeader = value;
      else authPrefix = value;
      i += 1;
      continue;
    }
    if (arg === "--env" || arg === "--header") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return fail(`${arg} needs K=V. ${USAGE}`);
      const eq = value.indexOf("=");
      if (eq <= 0) return fail(`${arg} expects K=V, and one value has no K= in front.`);
      const key = value.slice(0, eq);
      const val = value.slice(eq + 1);
      if (arg === "--env") env[key] = val;
      else headers[key] = val;
      i += 1;
      continue;
    }
    if (arg.startsWith("--")) return fail(`unknown flag ${arg}. ${USAGE}`);
    positional.push(arg);
  }

  const name = positional[0];
  if (name === undefined || name.trim().length === 0) return fail(`a server name is required. ${USAGE}`);
  const rest = positional.slice(1);
  if ((authHeader !== undefined || authPrefix !== undefined) && (!url || !authTokenEnv)) {
    return fail("--token-header / --token-prefix require both --url and --token-env.");
  }

  if (url !== undefined) {
    const problem = mcpUrlProblem(url);
    if (problem !== undefined) return fail(`${problem}.`);
    if (rest.length > 0) return fail("a --url (http) server takes no command; remove the extra arguments.");
    if (cwd !== undefined) return fail("--cwd applies to local stdio servers, not --url servers.");
    const entry: McpServerEntry = {
      name,
      url,
      trusted: false,
      ...(authTokenEnv !== undefined ? { authTokenEnv } : {}),
      ...(authHeader !== undefined ? { authHeader } : {}),
      ...(authPrefix !== undefined ? { authPrefix } : {}),
      ...(Object.keys(headers).length > 0 ? { headers } : {})
    };
    return { ok: true, entry };
  }

  const command = rest[0];
  if (command === undefined) return fail(`a command (or --url) is required. ${USAGE}`);
  if (authTokenEnv !== undefined || Object.keys(headers).length > 0) {
    return fail("--header / --token-env apply to --url (http) servers only.");
  }
  const args = rest.slice(1);
  const entry: McpServerEntry = {
    name,
    command,
    trusted: false,
    ...(args.length > 0 ? { args } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {})
  };
  return { ok: true, entry };
}

function fail(error: string): McpAddParse {
  return { ok: false, error };
}
