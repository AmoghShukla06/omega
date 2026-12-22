// `omega serve token`: the bearer token file that `omega serve --token-file` reads, and the token's digest for
// OMEGA_SERVE_TOKEN (a container, `docker run -e`, an orchestrator secret). It uses the server's own token functions
// (resolveServeToken): the file is created owner-only (0600) when it is missing and reused when present, and only the
// sha256 digest is printed. The bearer token stays in the file.

import path from "node:path";
import { resolveServeToken, ServeTokenError } from "@omega/agent-server";
import { environmentSecretValues } from "./connect/known-secret-values.js";
import { readStoredSecretValues } from "./connect/stored-secret-values.js";
import { outputSpellingsOf } from "./environment-variable-name.js";
import { sharedTokenFileWarning } from "./serve-token-file-mode.js";

/** Where `omega serve token` keeps the bearer token, relative to the current directory, unless --file names another. */
export const DEFAULT_SERVE_TOKEN_FILE = path.join(".omega", "serve", "token");

export const SERVE_TOKEN_USAGE = "omega serve token [--file <path>] [--json]";

export interface ServeTokenIo {
  readonly print: (line: string) => void;
  readonly printError: (line: string) => void;
}

const DEFAULT_IO: ServeTokenIo = {
  print: (line) => { process.stdout.write(`${line}\n`); },
  printError: (line) => { process.stderr.write(`${line}\n`); }
};

export function serveTokenHelp(): string {
  return [
    SERVE_TOKEN_USAGE,
    "",
    `Create a bearer token file for omega serve (default ${DEFAULT_SERVE_TOKEN_FILE}), owner-only (0600), or reuse the`,
    "file when it exists, and print only the token's digest, sha256:<64 hex digits>. Give the digest to the server as",
    "OMEGA_SERVE_TOKEN (for example docker run -e OMEGA_SERVE_TOKEN=<digest>); clients send the bearer token from the",
    "file. The bearer token is not printed, also not with --json. OMEGA_SERVE_TOKEN in this environment is not used as",
    "the token. Refused (exit 1, nothing on standard output): a file that holds a digest instead of a bearer token, and a",
    "line the CLI would print masked: a credential-named variable in this shell (OMEGA_SERVE_TOKEN, TOKEN_DIGEST, ...) that",
    "holds the digest, or a local credential store that is there but cannot be read. A reused file that group or others can",
    "read gets a warning on standard error.",
    "",
    "Options:",
    `  --file <path>   the token file (default ${DEFAULT_SERVE_TOKEN_FILE} in the current directory)`,
    "  --json          print { \"file\": <absolute path>, \"digest\": \"sha256:...\" }"
  ].join("\n");
}

interface ServeTokenArgs {
  readonly file: string;
  readonly json: boolean;
}

function parseServeTokenArgs(args: readonly string[]): ServeTokenArgs {
  let file: string | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = equals > 0 ? arg.slice(0, equals) : arg;
    if (name === "--json") {
      if (equals > 0) throw new Error("--json takes no value");
      json = true;
      continue;
    }
    if (name === "--file") {
      if (file !== undefined) throw new Error("--file is given more than once");
      const value = equals > 0 ? arg.slice(equals + 1) : args[++index];
      if (value === undefined || value === "" || (equals < 0 && value.startsWith("-"))) throw new Error("--file requires a path");
      file = value;
      continue;
    }
    throw new Error(`unknown option ${JSON.stringify(arg)}. ${SERVE_TOKEN_USAGE}`);
  }
  return { file: file ?? DEFAULT_SERVE_TOKEN_FILE, json };
}

/**
 * The credential-named variables (environmentSecretValues: token, secret, password, apikey in the name, 8+ characters)
 * whose value the CLI's output masking would find in `line`, by name; their values are never returned.
 */
function credentialVariablesIn(line: string, env: NodeJS.ProcessEnv): string[] {
  return Object.entries(env)
    .filter(([name, value]) => value !== undefined && environmentSecretValues({ [name]: value }, true)
      .some((held) => held.length >= 8 && outputSpellingsOf(held).some((spelling) => line.includes(spelling))))
    .map(([name]) => name)
    .sort();
}

/**
 * Why the CLI's output masking would change `line`, or undefined when it prints it as it is. The masker replaces every
 * credential variable's value and every key saved in the connect store, and when that store is there but cannot be
 * read it replaces every long letter-and-digit run, the digest's hex included. A digest printed as [redacted] with exit
 * 0 is useless to a script, so these are refused instead.
 */
function maskedLineReason(line: string, env: NodeJS.ProcessEnv): string | undefined {
  const variables = credentialVariablesIn(line, env);
  if (variables.length > 0) {
    const names = variables.join(", ");
    return `${names} in this shell ${variables.length === 1 ? "holds" : "hold"} what this command would print (this file's digest), and the CLI hides the values of credential variables in what it prints. Unset ${names} and run it again.`;
  }
  const stored = readStoredSecretValues(env);
  if (stored.unreadable) {
    return `the local credential store (connect.json) is there but cannot be used (${stored.reason ?? "not readable"}), so the CLI would print the digest as sha256:[redacted]. Fix or move that file and run it again.`;
  }
  if (stored.values.some((value) => outputSpellingsOf(value).some((spelling) => line.includes(spelling)))) {
    return "a key saved in the local credential store equals what this command would print, and the CLI hides saved keys in what it prints.";
  }
  return undefined;
}

/** Prints the token file's digest (0), or why it could not (1, on standard error); the token itself is not printed. */
export function serveTokenCommand(args: readonly string[], io: ServeTokenIo = DEFAULT_IO, cwd = process.cwd()): number {
  if (args.includes("--help") || args.includes("-h")) {
    io.print(serveTokenHelp());
    return 0;
  }
  try {
    const parsed = parseServeTokenArgs(args);
    // env: {} so a token in this shell's OMEGA_SERVE_TOKEN is neither read nor taken for the file's.
    const resolved = resolveServeToken({ tokenFile: path.resolve(cwd, parsed.file), createTokenFile: true, env: {} });
    // `omega serve --token-file` also takes a file that holds only a digest; clients then have no bearer token to send.
    // Own-property read: a polluted Object.prototype cannot supply a token (check:no-proto-reads).
    const token = Object.hasOwn(resolved, "token") ? resolved.token : undefined;
    if (token === undefined) {
      throw new Error(`The token file ${resolved.file ?? parsed.file} holds a digest, not a bearer token: clients need the bearer token. Give a file that holds the token, or a new path.`);
    }
    const line = parsed.json ? JSON.stringify({ file: resolved.file, digest: resolved.digest }) : resolved.digest;
    // The CLI's output masking would print this line changed ([redacted]); refuse instead of printing a value a script
    // cannot use.
    const masked = maskedLineReason(line, process.env);
    if (masked !== undefined) throw new Error(masked);
    const warning = sharedTokenFileWarning(resolved);
    if (warning !== undefined) io.printError(`omega serve token: ${warning}`);
    io.print(line);
    return 0;
  } catch (error) {
    io.printError(`omega serve token: ${error instanceof ServeTokenError || error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
