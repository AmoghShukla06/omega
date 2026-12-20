/**
 * `omega sessions`: local chat sessions from the command line.
 *
 *   omega sessions import --from claude-code|codex  bring another coding-agent CLI's local history in as
 *                                                   resumable Omega chat sessions (read-only on its files)
 *   omega sessions list --all-projects               list saved chats from every known workspace
 *   omega sessions --live                           the chat sessions running on this machine, with state,
 *                                                   cost and pending approvals
 */
import { homedir } from "node:os";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { resolveChatUserId, resolveProjectId } from "./chat/agent-runtime.js";
import { formatLiveSessions, listLiveSessions } from "./chat/live-sessions.js";
import { listChatSessionRecords, eraseChatSessions } from "./chat-session-erasure.js";
import { formatSessionListEverywhere, listChatSessionsEverywhere, openChatSessionStore, restoreTranscript, resolveSessionStorePath } from "./chat/session-controls.js";
import { fileTuiInputHistoryStore, tuiInputHistoryFilePath } from "./chat/tui/input-history-store.js";
import {
  SESSION_IMPORT_SOURCES,
  formatSessionImportResult,
  importForeignSessions,
  isSessionImportSource,
  scanForeignSessions,
  type SessionImportSource
} from "./chat/session-import.js";

export const SESSIONS_COMMAND_USAGE = [
  "omega sessions list --all-projects [--json] [--all]",
  "omega sessions import --from claude-code|codex [--all] [--dry-run] [--home <dir>] [--workspace <dir>] [--json]",
  "omega sessions rm <session-id> --confirm [--workspace <dir>] [--json]",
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
    "import  Reads the other CLI's local session files (never changes them) and saves each conversation as an",
    "        Omega chat session in this folder. By default only sessions that ran in this folder are imported;",
    "        --all imports every session. --dry-run shows what would be imported. Re-running is safe: imported",
    "        sessions are skipped, and a session you continued in Omega is never overwritten.",
    "        Open an imported session with omega chat --session <id>, or /sessions then /resume <n> in chat.",
    "rm      Permanently removes one saved chat session and its prompts from input history. Requires --confirm.",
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
  if (first === "list" || first === "ls") {
    const allProjects = rest.includes("--all-projects") || rest.includes("--everywhere");
    const extras = rest.filter((arg) => arg !== "--json" && arg !== "--all" && arg !== "--all-projects" && arg !== "--everywhere");
    if (!allProjects || extras.length > 0) {
      return usageError(err, "omega sessions list requires --all-projects and accepts only --json and --all.");
    }
    const entries = await listChatSessionsEverywhere({
      env,
      ...(io.workspace !== undefined ? { currentWorkspaceRoot: io.workspace } : {})
    });
    out.write(formatSessionListEverywhere(entries, json, rest.includes("--all") ? {} : { limit: 20 }));
    return 0;
  }
  if (first === "import") {
    return runImport(rest, { out, err, env, json, io });
  }
  if (first === "rm" || first === "delete") {
    return runRemove(rest, { out, err, env, json, io });
  }
  return usageError(err, `Unknown omega sessions subcommand: ${first}.`);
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
  const store = openChatSessionStore(chatArgs, workspaceRoot, {}, ctx.env);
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

async function runRemove(
  args: readonly string[],
  ctx: { readonly out: { write(text: string): unknown }; readonly err: { write(text: string): unknown }; readonly env: NodeJS.ProcessEnv; readonly json: boolean; readonly io: SessionsCommandIo }
): Promise<number> {
  const values: string[] = [];
  let confirmed = false;
  let workspace: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--json") continue;
    if (arg === "--confirm") {
      confirmed = true;
      continue;
    }
    if (arg === "--workspace") {
      workspace = args[++index];
      if (workspace === undefined || workspace.startsWith("--")) return usageError(ctx.err, "omega sessions rm --workspace needs a directory.");
      continue;
    }
    if (arg.startsWith("--")) return usageError(ctx.err, `Unknown option for omega sessions rm: ${arg}.`);
    values.push(arg);
  }
  if (values.length !== 1) return usageError(ctx.err, "omega sessions rm needs exactly one <session-id>.");
  if (!confirmed) return usageError(ctx.err, "omega sessions rm requires --confirm. Nothing was erased.");
  const workspaceRoot = path.resolve(workspace ?? ctx.io.workspace ?? process.cwd());
  const sessionId = values[0]!;
  const storePath = resolveSessionStorePath([], workspaceRoot, ctx.env);
  const projectId = resolveProjectId([], workspaceRoot);
  const userId = resolveChatUserId([]);
  const records = (await listChatSessionRecords(storePath)).filter((record) =>
    record.metadata?.chatSessionId === sessionId &&
    record.metadata?.projectId === projectId &&
    (userId === undefined || record.metadata?.userId === userId)
  );
  if (records.length === 0) {
    const body = { ok: false, sessionId, reason: "not_found" as const };
    ctx.out.write(ctx.json ? `${JSON.stringify({ sessionDelete: body })}\n` : `session ${sessionId} was not found\n`);
    return 1;
  }
  const receiptDir = path.join(path.dirname(storePath), "erase-receipts");
  await mkdir(receiptDir, { recursive: true });
  const receipts = await eraseChatSessions(storePath, records, receiptDir, { reason: "session deletion", requestedBy: "omega sessions rm" });
  const prompts = records.flatMap((record) => restoreTranscript(record)
    .filter((message) => message.role === "user")
    .map((message) => typeof message.content === "string" ? message.content : undefined)
    .filter((content): content is string => content !== undefined && content.length > 0));
  fileTuiInputHistoryStore(tuiInputHistoryFilePath(ctx.env)).remove(prompts);
  const receipt = { ok: receipts.every((row) => row.verified), sessionId, removed: receipts.length, verified: receipts.filter((row) => row.verified).length };
  ctx.out.write(ctx.json ? `${JSON.stringify({ sessionDelete: receipt })}\n` : `deleted session ${sessionId} · ${receipt.verified}/${receipt.removed} verified\n`);
  return receipt.ok ? 0 : 1;
}

function usageError(err: { write(text: string): unknown }, message: string): number {
  err.write(`${message}\n${SESSIONS_COMMAND_USAGE.map((line) => `  ${line}`).join("\n")}\n`);
  return 2;
}
