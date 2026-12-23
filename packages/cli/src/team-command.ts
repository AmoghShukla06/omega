/**
 * `omega team add|list`: the agents an entry's team holds on a Studio server. `list` reads GET /studio/v1/entries and
 * prints the agents of one entry; `add` is one POST /studio/v1/entries/<entry>/team, sent once and never retried, and
 * prints the server's receipt as it came, so the CLI, Studio and the server use the same words.
 */
import { InvalidResponseError, RemoteError, RemoteStatusError, segment, studioReadCommand, UsageError, type StudioReadCommand, type StudioReadContext, type StudioReadIo } from "./studio-read-remote.js";

const CONNECTION = "[--server <url> --token-file <path>]";
export const TEAM_COMMAND_USAGE = [
  `omega team add <agentId> --entry <id> [--json] ${CONNECTION}`,
  `omega team list --entry <id> [--json] ${CONNECTION}`,
  "omega team stop-reply <teamId> <messageId> [--reason <text>]"
];

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? value[key] : undefined; }
function text(value: unknown): value is string { return typeof value === "string" && value.length > 0; }

/** The server's own message for a refusal, else a plain statement of the status. */
function refusal(error: unknown): unknown {
  if (!(error instanceof RemoteStatusError) || (error.status >= 300 && error.status < 400)) return error;
  if (error.serverMessage !== undefined && error.serverMessage.length > 0) return new RemoteError(error.serverMessage);
  return new RemoteError(`${error.code === undefined ? "" : `${error.code}: `}the server refused the request (HTTP ${error.status}).`);
}

async function add(context: StudioReadContext): Promise<string> {
  const entry = context.options.get("--entry")!, agentId = context.arguments[0]!;
  const path = `/entries/${segment(entry)!}/team`;
  let answer: unknown;
  try { answer = await context.write(path, { agentId }); } catch (error) { throw refusal(error); }
  const receipt = field(answer, "receipt");
  if (!text(receipt)) throw new InvalidResponseError(`POST /studio/v1${path} answered without a receipt. Check that the URL is an Omega agent server.`);
  return context.options.has("--json") ? context.json(answer) : context.line(receipt, { cut: false });
}

async function list(context: StudioReadContext): Promise<string> {
  const entryId = context.options.get("--entry")!;
  const entries = field(await context.get("/entries"), "entries");
  if (!Array.isArray(entries)) throw new InvalidResponseError("GET /studio/v1/entries answered without a list of entries. Check that the URL is an Omega agent server.");
  const entry = entries.find((item) => field(item, "id") === entryId);
  if (entry === undefined) throw new RemoteError(`The server has no entry "${context.clip(entryId, 200)}".`);
  const raw = field(entry, "agents");
  const agents = raw === undefined ? [] : Array.isArray(raw) ? raw : undefined;
  if (agents === undefined || !agents.every((agent) => text(field(agent, "id")) && typeof field(agent, "name") === "string" && typeof field(agent, "team") === "boolean")) {
    throw new InvalidResponseError("GET /studio/v1/entries answered an entry whose agents are not a list. Check that the URL is an Omega agent server.");
  }
  if (context.options.has("--json")) return context.json({ entryId, agents });
  if (!agents.length) return "(no agents)\n";
  return agents.map((agent) => {
    const id = String(field(agent, "id")), name = String(field(agent, "name"));
    return context.line(field(agent, "team") === true ? `${id}  ${name}  on the team`
      : `${id}  ${name}  not on the team · add it: omega team add ${id} --entry ${entryId}`, { cut: false });
  }).join("");
}

const command: StudioReadCommand = {
  family: "team",
  noun: "Team",
  env: { server: "OMEGA_TEAM_SERVER", tokenFile: "OMEGA_TEAM_TOKEN_FILE" },
  usage: TEAM_COMMAND_USAGE,
  actions: {
    add: { values: ["--entry"], switches: [], arguments: 1 },
    list: { values: ["--entry"], switches: [] }
  },
  check(action, options, args) {
    const entry = options.get("--entry");
    if (entry === undefined || segment(entry) === undefined) throw new UsageError("--entry is required: the id of the entry whose team it is, one URL path segment.");
    if (action === "add" && (args[0] === undefined || args[0].trim().length === 0 || args[0].length > 200)) throw new UsageError("The agent id is 1 to 200 characters, not blank.");
  },
  run(action, context) { return action === "add" ? add(context) : list(context); }
};

export function teamCommand(args: readonly string[], io: StudioReadIo | TeamCommandIo = {}): Promise<number> {
  if (args[0] === "stop-reply") return stopReplyCommand(args, io);
  return studioReadCommand(command, args, io as StudioReadIo);
}

import type { OmegaClient, OmegaTeamRoomReply, OmegaTeamStopReplyResult } from "@omega/managed-client";
import { OmegaAccountStore } from "./account/session-store.js";
import { maskCaughtErrorText, maskEchoedSpan, sanitizedTerminalText } from "./environment-variable-name.js";

/** The usage lines `omega team --help` and the complete reference print. */
export const TEAM_USAGE = ["omega team stop-reply <teamId> <messageId> [--reason <text>]"] as const;

/** Injected IO so the command is drivable in a test with no TTY, no network and no home dir. */
export interface TeamCommandIo {
  readonly stdout?: NodeJS.WritableStream;
  readonly stderr?: NodeJS.WritableStream;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  readonly store?: OmegaAccountStore;
}

class TeamUsageError extends Error {}

/** `omega team --help`. */
export function teamHelp(): string {
  return [
    "omega team",
    "",
    "Act on an agent team's room on your Omega server.",
    "",
    "Usage:",
    ...TEAM_USAGE.map((line) => `  ${line}`),
    "",
    "stop-reply stops one agent's reply while it is still answering. The agent stays in the team and the other",
    "agents' replies keep going. The room shows the reply as stopped, with who stopped it and the reason.",
    "",
    "Options:",
    "  --reason <text>  why you stopped it, at most 280 characters; shown with the stopped reply",
    "",
    "It uses your account session: run `omega account login`, or set OMEGA_ACCOUNT_TOKEN with OMEGA_SERVER_URL.",
    "Exit codes: 0 stopped, 1 refused by the server or not signed in, 2 a usage error."
  ].join("\n");
}

/** `omega team <command>`. */
async function stopReplyCommand(args: readonly string[], options?: TeamCommandIo | StudioReadIo): Promise<number> {
  const io = options ?? {};
  const [command, ...rest] = args;
  if (command === undefined || command === "help" || asksForHelp(args)) {
    write(io, `${teamHelp()}\n`);
    return 0;
  }
  try {
    if (command === "stop-reply") return await stopReply(rest, io);
    throw new TeamUsageError(`Unknown team command: ${command}. Run omega team --help.`);
  } catch (error) {
    if (error instanceof TeamUsageError) {
      writeErr(io, `${maskEchoedSpan(error.message)}\n`);
      return 2;
    }
    throw error;
  }
}

/** `--help` or `-h` anywhere, except as the value of `--reason` (`--reason -h` is a reason, not a help request). */
function asksForHelp(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--reason") index += 1;
    else if (arg === "--help" || arg === "-h") return true;
  }
  return false;
}

interface StopReplyArgs {
  readonly teamId: string;
  readonly messageId: string;
  readonly reason?: string;
}

function parseStopReply(args: readonly string[]): StopReplyArgs {
  const positionals: string[] = [];
  let reason: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--reason" || arg.startsWith("--reason=")) {
      if (reason !== undefined) throw new TeamUsageError("Give --reason once.");
      const value = arg === "--reason" ? args[(index += 1)] : arg.slice("--reason=".length);
      if (value === undefined) throw new TeamUsageError("Missing value for --reason.");
      reason = value;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") throw new TeamUsageError(`Unknown option for omega team stop-reply: ${arg}. Run omega team --help.`);
    positionals.push(arg);
  }
  const [teamId, messageId, extra] = positionals;
  if (teamId === undefined || messageId === undefined || teamId.trim() === "" || messageId.trim() === "") {
    throw new TeamUsageError(`A team id and a message id are required: ${TEAM_USAGE[0]}`);
  }
  if (extra !== undefined) throw new TeamUsageError(`Unexpected argument: ${extra}. Usage: ${TEAM_USAGE[0]}`);
  return { teamId, messageId, ...(reason !== undefined ? { reason } : {}) };
}

async function stopReply(args: readonly string[], io: TeamCommandIo | StudioReadIo): Promise<number> {
  const parsed = parseStopReply(args);
  const tio = io as TeamCommandIo;
  const store = tio.store ?? new OmegaAccountStore({ ...(tio.env !== undefined ? { env: tio.env } : {}) });
  const session = await store.load();
  if (session === undefined) {
    writeErr(io, "Not signed in. Run `omega account login`.\n");
    return 1;
  }
  const managed = await import("@omega/managed-client");
  const client: OmegaClient = new managed.OmegaClient({
    baseUrl: session.serverUrl,
    bearer: session.token.reveal(),
    ...(tio.fetch !== undefined ? { fetch: tio.fetch } : {})
  });
  let answer: OmegaTeamStopReplyResult;
  try {
    answer = await client.teams.stopReply(parsed.teamId, parsed.messageId, {
      ...(parsed.reason !== undefined ? { reason: parsed.reason } : {})
    });
  } catch (error) {
    const refusal = managed.readTeamStopReplyRefusal(error);
    if (refusal !== undefined) {
      writeErr(io, `${line(maskCaughtErrorText(error, refusal.message))}\n`);
      return 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    writeErr(io, `Could not stop the reply on ${maskEchoedSpan(session.serverUrl)}: ${line(maskCaughtErrorText(error, message))}\n`);
    return 1;
  }
  write(io, `Stopped ${agentName(answer.reply)}'s reply.\n`);
  const given = parsed.reason?.trim();
  if (given !== undefined && given.length > 0) {
    // The server's normalized reason (scrubbed, trimmed) when it answered one, else what was given.
    const shown = answer.reply?.stopped?.reason ?? answer.record?.reason ?? given;
    write(io, `Reason: ${line(maskEchoedSpan(shown))}\n`);
  }
  return 0;
}

/**
 * The agent's display name from the room row. Rows name their author as `author.name` (or `author.display`); a few
 * shapes use a flat `agentName`/`authorName`. Falls back to "the agent" when the row names none.
 */
function agentName(reply: OmegaTeamRoomReply | undefined): string {
  const author = reply?.author;
  const fromAuthor = typeof author === "object" && author !== null
    ? firstText((author as Record<string, unknown>).name, (author as Record<string, unknown>).display)
    : firstText(author);
  const name = fromAuthor ?? firstText(reply?.agentName, reply?.authorName);
  return name === undefined ? "the agent" : line(maskEchoedSpan(name));
}

function firstText(...values: readonly unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

/** One terminal-safe line: escape sequences and control characters removed, line breaks folded to spaces. */
function line(text: string): string {
  return sanitizedTerminalText(text).replace(/\s+/g, (space) => (/[\r\n]/.test(space) ? " " : space)).trim();
}

function write(io: TeamCommandIo | StudioReadIo, text: string): void {
  if (typeof io.stdout === "function") io.stdout(text);
  else (io.stdout ?? process.stdout).write(text);
}

function writeErr(io: TeamCommandIo | StudioReadIo, text: string): void {
  if (typeof io.stderr === "function") io.stderr(text);
  else (io.stderr ?? process.stderr).write(text);
}

