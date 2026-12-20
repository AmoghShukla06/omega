/**
 * `omega sessions`: local chat sessions from the command line.
 *
 *   omega sessions import --from claude-code|codex  bring another coding-agent CLI's local history in as
 *                                                   resumable Omega chat sessions (read-only on its files)
 *   omega sessions --live                           the chat sessions running on this machine, with state,
 *                                                   cost and pending approvals
 */
import { homedir } from "node:os";
import path from "node:path";
import { resolveChatUserId, resolveProjectId } from "./chat/agent-runtime.js";
import { formatLiveSessions, listLiveSessions } from "./chat/live-sessions.js";
import { openChatSessionStore } from "./chat/session-controls.js";
import {
  SESSION_IMPORT_SOURCES,
  formatSessionImportResult,
  importForeignSessions,
  isSessionImportSource,
  scanForeignSessions,
  type SessionImportSource
} from "./chat/session-import.js";
import {
  formatSessionList,
  setChatSessionArchiveState,
  type ChatSessionArchiveFilter
} from "./chat/session-controls.js";

export const SESSIONS_COMMAND_USAGE = [
  "omega sessions list [--archived|--all-sessions] [--all] [--json] [--workspace <dir>]",
  "omega sessions archive <session-id>... [--all] [--json] [--workspace <dir>]",
  "omega sessions unarchive <session-id>... [--all] [--json] [--workspace <dir>]",
  "omega sessions import --from claude-code|codex [--all] [--dry-run] [--home <dir>] [--workspace <dir>] [--json]",
  "omega sessions --live [--json]"
];

export interface SessionsCommandIo {
  readonly stdout?: { write(text: string): unknown };
  readonly stderr?: { write(text: string): unknown };
  readonly env?: NodeJS.ProcessEnv;
  readonly workspace?: string;
  readonly home?: string;
}

const SOURCE_LABELS: Readonly<Record<SessionImportSource, string>> = { "claude-code": "Claude Code", codex: "Codex" };

export function sessionsHelpText(): string {
  return [
    "omega sessions: local chat sessions",
    "",
    "Usage:",
    ...SESSIONS_COMMAND_USAGE.map((line) => `  ${line}`),
    "",
    "list    Shows active sessions by default; --archived shows archived sessions and --all-sessions shows both.",
    "archive/unarchive  Bulk archive or restore explicit session ids, or every session with --all.",
    "import  Reads the other CLI's local session files (never changes them) and saves each conversation as an",
    "        Omega chat session in this folder. By default only sessions that ran in this folder are imported;",
    "        --all imports every session. --dry-run shows what would be imported. Re-running is safe: imported",
    "        sessions are skipped, and a session you continued in Omega is never overwritten.",
    "        Open an imported session with omega chat --session <id>, or /sessions then /resume <n> in chat.",
    "--live  Lists the omega chat sessions running on this machine: state, cost so far, pending approvals,",
    "        session id and folder. In chat, /sessions live shows the same list.",
    ""
  ].join("\n");
}

export async function sessionsCommand(args: readonly string[], io: SessionsCommandIo = {}): Promise<number> {
  const out = io.stdout ?? process.stdout;
  const err = io.stderr ?? process.stderr;
  const env = io.env ?? process.env;
  const json = args.includes("--json");
  if (args.length === 0 || args.includes("--help") || args.includes("-h") || args[0] === "help") {
    out.write(sessionsHelpText());
    return 0;
  }
  const [first, ...rest] = args;
  if (first === "--live" || first === "live") {
    const extras = rest.filter((arg) => arg !== "--json");
    if (extras.length > 0) {
      return usageError(err, `omega sessions --live takes only --json (got ${extras.join(" ")}).`);
    }
    const entries = listLiveSessions({ env });
    out.write(json ? `${JSON.stringify({ liveSessions: entries })}\n` : formatLiveSessions(entries));
    return 0;
  }
  if (first === "list") {
    return runSessionList(rest, { out, err, env, json, io });
  }
  if (first === "archive" || first === "unarchive") {
    return runSessionArchive(first === "archive", rest, { out, err, env, json, io });
  }
  if (first === "import") {
    return runImport(rest, { out, err, env, json, io });
  }
  return usageError(err, `Unknown omega sessions subcommand: ${first}.`);
}

function sessionWorkspace(args: readonly string[], io: SessionsCommandIo): { readonly workspaceRoot: string; readonly rest: readonly string[] } | { readonly error: string } {
  const index = args.findIndex((arg) => arg === "--workspace" || arg.startsWith("--workspace="));
  if (index < 0) return { workspaceRoot: path.resolve(io.workspace ?? process.cwd()), rest: args };
  const arg = args[index]!;
  const value = arg.startsWith("--workspace=") ? arg.slice("--workspace=".length) : args[index + 1];
  if (value === undefined || value.startsWith("--")) return { error: "--workspace needs a value." };
  const rest = arg.startsWith("--workspace=") ? args.filter((candidate) => candidate !== arg) : args.filter((_candidate, i) => i !== index && i !== index + 1);
  return { workspaceRoot: path.resolve(value), rest };
}

async function runSessionList(args: readonly string[], ctx: { readonly out: { write(text: string): unknown }; readonly err: { write(text: string): unknown }; readonly env: NodeJS.ProcessEnv; readonly json: boolean; readonly io: SessionsCommandIo }): Promise<number> {
  const parsed = sessionWorkspace(args, ctx.io);
  if ("error" in parsed) return usageError(ctx.err, parsed.error);
  const unknown = parsed.rest.filter((arg) => !["--json", "--all", "--archived", "--all-sessions"].includes(arg));
  if (unknown.length > 0) return usageError(ctx.err, `Unknown option for omega sessions list: ${unknown.join(" ")}.`);
  const store = openChatSessionStore([], parsed.workspaceRoot);
  const records = await store.list();
  const archiveFilter: ChatSessionArchiveFilter = parsed.rest.includes("--all-sessions") ? "all" : parsed.rest.includes("--archived") ? "archived" : "active";
  ctx.out.write(formatSessionList(records, resolveProjectId([], parsed.workspaceRoot), "", ctx.json, {
    archiveFilter,
    ...(parsed.rest.includes("--all") ? {} : { limit: 20 })
  }));
  return 0;
}

async function runSessionArchive(archived: boolean, args: readonly string[], ctx: { readonly out: { write(text: string): unknown }; readonly err: { write(text: string): unknown }; readonly env: NodeJS.ProcessEnv; readonly json: boolean; readonly io: SessionsCommandIo }): Promise<number> {
  const parsed = sessionWorkspace(args, ctx.io);
  if ("error" in parsed) return usageError(ctx.err, parsed.error);
  const ids = parsed.rest.filter((arg) => arg !== "--json" && arg !== "--all");
  if (ids.length === 0 && !parsed.rest.includes("--all")) {
    return usageError(ctx.err, `omega sessions ${archived ? "archive" : "unarchive"} needs a session id or --all.`);
  }
  const store = openChatSessionStore([], parsed.workspaceRoot);
  const records = await store.list();
  const result = await setChatSessionArchiveState(store, records, resolveProjectId([], parsed.workspaceRoot), parsed.rest.includes("--all") ? undefined : ids, archived, resolveChatUserId([]));
  if (ctx.json) {
    ctx.out.write(`${JSON.stringify({ sessions: { operation: archived ? "archive" : "unarchive", ...result } })}\n`);
  } else {
    ctx.out.write(`sessions ${archived ? "archived" : "unarchived"}: ${result.updated.length}${result.missing.length > 0 ? ` · not found: ${result.missing.join(", ")}` : ""}\n`);
  }
  return result.missing.length > 0 ? 1 : 0;
}

async function runImport(
  args: readonly string[],
  ctx: { readonly out: { write(text: string): unknown }; readonly err: { write(text: string): unknown }; readonly env: NodeJS.ProcessEnv; readonly json: boolean; readonly io: SessionsCommandIo }
): Promise<number> {
  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--json" || arg === "--all" || arg === "--dry-run") {
      switches.add(arg);
      continue;
    }
    if (arg === "--from" || arg === "--home" || arg === "--workspace") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        return usageError(ctx.err, `${arg} needs a value.`);
      }
      values.set(arg, value);
      index += 1;
      continue;
    }
    const eq = /^(--from|--home|--workspace)=(.+)$/.exec(arg);
    if (eq !== null) {
      values.set(eq[1]!, eq[2]!);
      continue;
    }
    return usageError(ctx.err, `Unknown option for omega sessions import: ${arg}.`);
  }
  const from = values.get("--from");
  if (!isSessionImportSource(from)) {
    return usageError(ctx.err, from === undefined
      ? `omega sessions import needs --from ${SESSION_IMPORT_SOURCES.join("|")}.`
      : `omega sessions import cannot read "${from}". It reads: ${SESSION_IMPORT_SOURCES.join(", ")}.`);
  }
  const workspaceRoot = path.resolve(values.get("--workspace") ?? ctx.io.workspace ?? process.cwd());
  const homeFlag = values.get("--home");
  const home = homeFlag !== undefined ? path.resolve(homeFlag) : ctx.io.home ?? homedir();
  const scan = scanForeignSessions(from, { home, homeExplicit: homeFlag !== undefined || ctx.io.home !== undefined, env: ctx.env });
  const chatArgs: string[] = [];
  const store = openChatSessionStore(chatArgs, workspaceRoot);
  const userId = resolveChatUserId(chatArgs);
  const result = await importForeignSessions({
    source: from,
    scan,
    store,
    projectId: resolveProjectId(chatArgs, workspaceRoot),
    workspaceRoot,
    all: switches.has("--all"),
    dryRun: switches.has("--dry-run"),
    ...(userId !== undefined ? { userId } : {})
  });
  if (ctx.json) {
    ctx.out.write(`${JSON.stringify({ sessionsImport: { ...result, workspace: workspaceRoot } })}\n`);
  } else {
    ctx.out.write(formatSessionImportResult(result, SOURCE_LABELS[from]));
  }
  return result.landed.some((row) => row.outcome === "failed") ? 1 : 0;
}

function usageError(err: { write(text: string): unknown }, message: string): number {
  err.write(`${message}\n${SESSIONS_COMMAND_USAGE.map((line) => `  ${line}`).join("\n")}\n`);
  return 2;
}
