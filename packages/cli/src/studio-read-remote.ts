/**
 * The Studio connection `omega crons`, `omega assistants`, `omega store`, `omega interrupts`, `omega approvals` and `omega prices` share;
 * only `omega interrupts resolve` and `omega approvals decide` (one POST each) and `omega prices set|rm` (one PUT or DELETE) write, each sent once and
 * never retried. It follows `omega threads`: a matched
 * pair of server and token file from the flags, else from `OMEGA_<FAMILY>_SERVER` and `OMEGA_<FAMILY>_TOKEN_FILE`,
 * else from the active profile. The highest tier with any value is the one used and must be complete; sources are
 * never mixed. The server URL, transport, byte cap and bearer masking are the ones `omega runs` uses (runs-remote.ts).
 */
import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { maskKnownSecretSpellings, secretValueSpellings } from "@omega/core";
import { captureProfileRequester, loadProfileRegistry, profileConnection, profileHome, type ProfileConnection } from "./chat/profiles.js";
import { cutForDisplay, maskForDisplay } from "./display-cut.js";
import { ownField, regExpReplace, regExpTest } from "./own-fields.js";
import { ProfileTokenFileError, readProfileTokenFile, type ProfileTokenHome } from "./profile-token-file.js";
import { bearerSource, jsonLine, RemoteError, RemoteStatusError, request, serverUrl, UsageError } from "./runs-remote.js";
import { isUnreadableTokenFile, unreadableTokenFileMessage } from "./token-file-read.js";

export { RemoteError, RemoteStatusError, UsageError };

const CAP = 1048576;
/**
 * The longest error line printed. An error's text is composed here, from fixed words, the command's own arguments and ids
 * a server answered (a server's free text goes in already clipped), so a person reads it whole, its command included; the
 * cut bounds only an outsized id.
 */
const ERROR_CUT = 4096;

/** A response the server sent in a shape the command does not accept. */
export class InvalidResponseError extends Error {}

export interface StudioReadIo { readonly stdout?: (text: string) => void; readonly stderr?: (text: string) => void }

/**
 * One action: the options that take a value, the switches that take none, and how many arguments it takes (default 0);
 * with `argumentsOptional`, it takes either that many or none, and `check` decides which forms it accepts.
 */
export interface StudioReadAction {
  readonly values: readonly string[]; readonly switches: readonly string[]; readonly arguments?: number; readonly argumentsOptional?: boolean;
}

export interface StudioReadContext {
  readonly options: ReadonlyMap<string, string>;
  /** The action's arguments, in order: exactly as many as it takes, or none when its arguments are optional. */
  readonly arguments: readonly string[];
  /** Normalized server base pathname preceding `/studio/v1` (empty string when mounted at root). */
  readonly basePath: string;
  /**
   * GET a path under `/studio/v1` (with `query` as its search parameters), with the bearer; rejects on any status but
   * 200 (a {@link RemoteStatusError}), a redirect, or more than 1 MiB.
   */
  get(path: string, query?: Readonly<Record<string, string>>, options?: { readonly errorRunHint?: boolean }): Promise<unknown>;
  /** POST a JSON body to a path under `/studio/v1`; sent once and refused like `get` (pass `acceptStatus: 201` for creates). */
  post(path: string, body: unknown, options?: { readonly acceptStatus?: number; readonly errorCode?: boolean; readonly errorMessage?: boolean }): Promise<unknown>;
  /**
   * POST a JSON body that changes something, such as a decision, to a path under `/studio/v1`, asking for the server's
   * background answer (`prefer: respond-async`): sent once and never retried. 200 and 202 are accepted; any other status
   * rejects with a {@link RemoteStatusError} that carries the server's error code when the body names one.
   */
  write(path: string, body: unknown): Promise<unknown>;
  /** Text masked (the bearer too) and made printable first, then cut to `max` characters with an ellipsis: a field of a line. */
  clip(text: string, max: number): string;
  /** PUT a JSON body to a path under `/studio/v1`; sent once, and only a 200 answer is accepted. */
  put(path: string, body: unknown, options?: { readonly errorCode?: boolean; readonly errorMessage?: boolean }): Promise<unknown>;
  /** PATCH a JSON body to a path under `/studio/v1`; sent once, and only a 200 answer is accepted. */
  patch(path: string, body: unknown, options?: { readonly errorCode?: boolean; readonly errorMessage?: boolean }): Promise<unknown>;
  /** DELETE a path under `/studio/v1` (with optional query parameters); sent once (pass `acceptStatus: 204` to accept no-content answers). */
  delete(path: string, query?: Readonly<Record<string, string>>, options?: { readonly acceptStatus?: number; readonly errorCode?: boolean; readonly errorMessage?: boolean }): Promise<unknown>;
  /** One masked JSON line. */
  json(value: unknown): string;
  /** One masked, printable line for a person, cut at 320 characters unless `cut` is false (a line meant to be copied). */
  line(text: string, options?: { readonly cut?: boolean }): string;
}

export interface StudioReadCommand {
  /** The family, such as `crons`: its usage lines start `omega <family>`. */
  readonly family: string;
  /** The capitalised noun of transport errors, such as `Cron`. */
  readonly noun: string;
  /** The environment pair, spelled out so the env reference finds each name: `OMEGA_CRONS_SERVER` and its token file. */
  readonly env: { readonly server: string; readonly tokenFile: string };
  readonly usage: readonly string[]; /** Lines `--help` prints after the connection sentence. */ readonly notes?: readonly string[];
  readonly actions: Readonly<Record<string, StudioReadAction>>;
  /** Checks the parsed options and arguments; throws a {@link UsageError} before any token read or request. */
  check(action: string, options: ReadonlyMap<string, string>, args: readonly string[]): void;
  /** Reads what the action needs and returns the whole stdout text. */
  run(action: string, context: StudioReadContext): Promise<string>;
  /** A new file the action writes its output to instead of stdout (private, created exclusively, never through a link). */
  output?(action: string, options: ReadonlyMap<string, string>): string | undefined;
}

function env(key: string): string | undefined { return Object.hasOwn(process.env, key) ? ownField(process.env, key) : undefined; }
function requireValue(ok: unknown, message: string): asserts ok { if (!ok) throw new UsageError(message); }
function printable(text: string): string { return regExpReplace(text, /[\p{C}\p{Zl}\p{Zp}]/gu, " "); }

/** A whole number option from `min` to `max`, or `fallback` when it was not given. */
export function wholeOption(options: ReadonlyMap<string, string>, name: string, fallback: number, min: number, max: number, message: string): number {
  const raw = options.get(name);
  if (raw === undefined) return fallback;
  requireValue(regExpTest(/^\d+(?![\s\S])/, raw) && Number.isSafeInteger(Number(raw)) && Number(raw) >= min && Number(raw) <= max, message);
  return Number(raw);
}

/** A path segment the URL parser keeps as written. */
export function segment(id: string): string | undefined {
  if (id === "" || id === "." || id === ".." || id.length > 4096) return undefined;
  try { return encodeURIComponent(id); } catch { return undefined; }
}

/** Writes a new private (0600) file: created exclusively and never through a symbolic link, so an existing path is refused. */
async function writeNewPrivateFile(path: string, text: string): Promise<void> {
  let handle;
  try { handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (error) {
    const code = error instanceof Error && Object.hasOwn(error, "code") ? ownField(error, "code") : undefined;
    throw code === "EEXIST" || code === "ELOOP" ? new UsageError("--out must name a new file; an existing path is refused.")
      : new RemoteError("Could not create the --out file; check its folder.");
  }
  try { await handle.chmod(0o600); await handle.writeFile(text, "utf8"); }
  catch { throw new RemoteError("Could not write the --out file."); }
  finally { await handle.close(); }
}

/** Runs one Studio command. Usage errors exit 2 before any token read or request; transport and response errors exit 1. */
export async function studioReadCommand(command: StudioReadCommand, args: readonly string[], io: StudioReadIo = {}): Promise<number> {
  const stdout = (Object.hasOwn(io, "stdout") ? ownField(io, "stdout") : undefined) ?? ((text: string) => void process.stdout.write(text));
  const stderr = (Object.hasOwn(io, "stderr") ? ownField(io, "stderr") : undefined) ?? ((text: string) => void process.stderr.write(text));
  let spellings: readonly string[] = [], bearer: RegExp | undefined, bearerAll: RegExp | undefined;
  const redact = (s: string) => bearerAll ? regExpReplace(maskKnownSecretSpellings(s, spellings), bearerAll, "[redacted]") : s;
  const human = (s: string) => cutForDisplay(printable(maskForDisplay(redact(s))), 320);
  const delimiter = args.indexOf("--"), optionArgs = delimiter < 0 ? args : args.slice(0, delimiter);
  if (!args.length || args[0] === "help" || optionArgs.includes("--help") || optionArgs.includes("-h")) {
    const notes = (Object.hasOwn(command, "notes") ? ownField(command, "notes") : undefined) ?? [];
    stdout(`${command.usage.join("\n")}\nConnection precedence uses matched pairs: --server and --token-file, then ${command.env.server} and ${command.env.tokenFile}, then the active profile server and token. A partial chosen pair fails; sources are never mixed. Requests time out after 30 s; each response is bounded to 1 MiB.\n${notes.map((line) => `${line}\n`).join("")}`);
    return 0;
  }
  try {
    const action = args[0]!;
    requireValue(Object.hasOwn(command.actions, action), `Unknown ${command.family} action: use ${Object.keys(command.actions).join(", ")}.`);
    const spec = command.actions[action]!;
    const values = ["--server", "--token-file", ...spec.values], switches = ["--json", ...spec.switches];
    const options = new Map<string, string>(), positional: string[] = [];
    const takes = (Object.hasOwn(spec, "arguments") ? ownField(spec, "arguments") : undefined) ?? 0;
    const takesMessage = takes === 0 ? `omega ${command.family} ${action} takes no arguments.`
      : `omega ${command.family} ${action} takes ${takes === 1 ? "one argument" : `${takes} arguments`}.`;
    for (let i = 1; i < args.length; i++) {
      const arg = args[i]!;
      // After `--`, every word is an argument, so one may start with a dash.
      if (takes > 0 && arg === "--") { positional.push(...args.slice(i + 1)); break; }
      if (takes > 0 && !arg.startsWith("-")) { positional.push(arg); continue; }
      requireValue(arg.startsWith("-"), takesMessage);
      requireValue((values.includes(arg) || switches.includes(arg)) && !options.has(arg), `Unknown or repeated option for omega ${command.family} ${action}: ${arg}.`);
      const value = switches.includes(arg) ? "true" : args[++i];
      requireValue(value !== undefined && value.length > 0 && !value.startsWith("--"), `Missing value for ${arg}.`);
      options.set(arg, value);
    }
    const optional = Object.hasOwn(spec, "argumentsOptional") && ownField(spec, "argumentsOptional") === true;
    requireValue(positional.length === takes || (optional && positional.length === 0), takesMessage);
    command.check(action, options, positional);

    // Resolve a whole tier before any token read or request. A complete higher pair ignores lower tiers.
    const flags = [options.get("--server"), options.get("--token-file")] as const;
    const environment = [env(command.env.server), env(command.env.tokenFile)] as const;
    let connection: ProfileConnection | undefined;
    let profileHomes: ProfileTokenHome[] = [];
    if ([...flags, ...environment].every((value) => value === undefined)) {
      const snapshot = { ...process.env }, requester = captureProfileRequester(snapshot);
      // An unknown active profile has no fallback, and cannot break an explicit connection.
      try { connection = profileConnection(snapshot, requester.name, requester); } catch { connection = undefined; }
      if (connection !== undefined && Object.hasOwn(connection, "tokenFile")) {
        const names = new Set(["default", requester.name]);
        for (const record of loadProfileRegistry(snapshot).profiles) {
          const name = Object.hasOwn(record, "name") ? ownField(record, "name") : undefined;
          if (typeof name === "string") names.add(name.toLowerCase());
        }
        profileHomes = [...names].map((name) => ({ home: profileHome(snapshot, name), active: name === requester.name, isDefault: name === "default" }));
      }
    }
    const profilePair = [connection !== undefined && Object.hasOwn(connection, "studioServer") ? ownField(connection, "studioServer") : undefined,
      connection !== undefined && Object.hasOwn(connection, "tokenFile") ? ownField(connection, "tokenFile") : undefined] as const;
    const tier = flags.some((value) => value !== undefined) ? flags : environment.some((value) => value !== undefined) ? environment : profilePair;
    const [raw, tokenFile] = tier;
    requireValue(raw && tokenFile, `Use matched pairs: --server and --token-file, or ${command.env.server} and ${command.env.tokenFile}, or the active profile server and token. Do not mix sources.`);
    const url = serverUrl(raw);
    let token: string;
    try { token = (tier === profilePair ? await readProfileTokenFile(tokenFile, { profileHomes }) : await readFile(tokenFile, "utf8")).trim(); }
    catch (error) {
      if (error instanceof ProfileTokenFileError) throw new UsageError(error.message);
      if (tier !== profilePair && isUnreadableTokenFile(error)) throw new UsageError(unreadableTokenFileMessage(tier === flags ? "--token-file" : command.env.tokenFile));
      throw error;
    }
    requireValue(regExpTest(/^[A-Za-z0-9._~+\/-]{20,}=*(?![\s\S])/, token), "Token file must contain one RFC 6750 bearer token of at least 20 characters.");
    spellings = secretValueSpellings([token]);
    bearer = new RegExp(bearerSource(token)); bearerAll = new RegExp(bearer.source, "g");
    let base = regExpReplace(url.pathname, /\/+$/, "");
    if (base.endsWith("/studio/v1")) base = base.slice(0, -"/studio/v1".length);

    const target = (path: string, query: Readonly<Record<string, string>> = {}) => {
      const located = new URL(url.href);
      located.pathname = `${base}/studio/v1${path}`;
      for (const key of Object.keys(query)) located.searchParams.set(key, ownField(query, key)!);
      return located;
    };
    const out = await command.run(action, {
      options,
      arguments: positional,
      basePath: base,
      get: (path, query, options) => request(target(path, query), token, { noun: command.noun, ...options }),
      post: (path, body, reqOptions) => request(target(path), token, { body: JSON.stringify(body), noun: command.noun, respondAsync: false, ...reqOptions }),
      write: (path, body) => request(target(path), token, { body: JSON.stringify(body), noun: command.noun, errorCode: true }),
      put: (path, body, reqOptions) => request(target(path), token, { method: "PUT", body: JSON.stringify(body), noun: command.noun, ...reqOptions }),
      patch: (path, body, reqOptions) => request(target(path), token, { method: "PATCH", body: JSON.stringify(body), noun: command.noun, ...reqOptions }),
      delete: (path, query, reqOptions) => request(target(path, query), token, { method: "DELETE", noun: command.noun, ...reqOptions }),
      json: (value) => jsonLine(value, token, redact),
      clip: (text, max) => cutForDisplay(printable(maskForDisplay(redact(text))), max, "…"),
      line: (text, options) => `${options !== undefined && Object.hasOwn(options, "cut") && ownField(options, "cut") === false ? printable(maskForDisplay(redact(text))) : human(text)}\n`
    });
    // Check the whole final output, never splicing into it: a residual bearer or an oversize result writes nothing.
    if (regExpTest(bearer, out)) throw new RemoteError(`${command.noun} output withheld: it would contain the bearer token.`);
    if (Buffer.byteLength(out, "utf8") > CAP) throw new RemoteError(`${command.noun} output exceeds 1 MiB; nothing was written.`);
    const destination = command.output?.(action, options);
    if (destination === undefined) stdout(out);
    else await writeNewPrivateFile(destination, out);
    return 0;
  } catch (error) {
    const code = error instanceof UsageError ? "invalid_request" : error instanceof InvalidResponseError ? "invalid_response" : "request_failed";
    const known = error instanceof UsageError || error instanceof RemoteError || error instanceof InvalidResponseError;
    const message = known ? error.message : `${command.noun} request failed, timed out, or returned invalid JSON; check the connection and token file.`;
    stderr(`error: ${code}: ${cutForDisplay(printable(maskForDisplay(redact(message))), ERROR_CUT)}\n`);
    return error instanceof UsageError ? 2 : 1;
  }
}
