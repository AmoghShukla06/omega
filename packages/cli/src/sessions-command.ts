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
import { formatLiveSessions, listLiveSessions, liveSessionListing, sendLiveSessionMessage, type LiveSessionEntry } from "./chat/live-sessions.js";
import { omegaToolCallContext, processAncestry, type ProcessEntry } from "./chat/tool-call-ancestry.js";
import { openChatSessionStore } from "./chat/session-controls.js";
import {
  SESSION_IMPORT_SOURCES,
  formatSessionImportResult,
  importForeignSessions,
  isSessionImportSource,
  scanForeignSessions,
  type SessionImportSource
} from "./chat/session-import.js";

export const SESSIONS_COMMAND_USAGE = [
  "omega sessions import --from claude-code|codex [--all] [--dry-run] [--home <dir>] [--workspace <dir>] [--json]",
  "omega sessions --live [--json]",
  "omega sessions inspect <session-id> [--workspace <dir>] [--json]",
  "omega sessions message <session-id> --text <message> [--workspace <dir>] [--json]"
];

export interface SessionsCommandIo {
  readonly stdout?: { write(text: string): unknown };
  readonly stderr?: { write(text: string): unknown };
  readonly env?: NodeJS.ProcessEnv;
  readonly workspace?: string;
  readonly home?: string;
  /** Test seam: the processes above this one (tool-call-ancestry.ts). */
  readonly ancestry?: () => readonly ProcessEntry[] | undefined;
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
    "--live  Lists the omega chat sessions running on this machine: state, cost so far, pending approvals,",
    "        session id and folder. In chat, /sessions live shows the same list.",
    "inspect  Shows the latest prompt and reply for one running session (only when it opted into messaging).",
    "message  Sends a prompt to an opted-in session in the same workspace; it becomes that chat's next turn.",
    "         Start the receiver with omega chat --session-messaging. Messages use its normal approval rules.",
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
    out.write(json ? `${JSON.stringify({ liveSessions: entries.map(liveSessionListing) })}\n` : formatLiveSessions(entries));
    return 0;
  }
  if (first === "import") {
    return runImport(rest, { out, err, env, json, io });
  }
  if (first === "inspect") {
    return runInspect(rest, { out, err, env, json, io });
  }
  if (first === "message" || first === "send") {
    return runMessage(rest, { out, err, env, json, io });
  }
  return usageError(err, `Unknown omega sessions subcommand: ${first}.`);
}

function parseSessionTarget(args: readonly string[], command: string, defaultWorkspace = process.cwd()): { readonly id?: string; readonly text?: string; readonly workspace: string; readonly error?: string } {
  let id: string | undefined;
  let text: string | undefined;
  let workspace: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--json") continue;
    if (arg === "--workspace" || arg === "--text") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) return { workspace: defaultWorkspace, error: `${arg} needs a value.` };
      if (arg === "--workspace") workspace = value; else text = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--workspace=")) { workspace = arg.slice("--workspace=".length); continue; }
    if (arg.startsWith("--text=")) { text = arg.slice("--text=".length); continue; }
    if (arg.startsWith("--")) return { workspace: workspace ?? defaultWorkspace, error: `Unknown option: ${arg}` };
    if (id === undefined) id = arg;
    else return { workspace: workspace ?? defaultWorkspace, error: `Unexpected argument: ${arg}` };
  }
  if (id === undefined) return { workspace: workspace ?? defaultWorkspace, error: `omega sessions ${command} needs a session id.` };
  if (command === "message" && text === undefined) return { id, workspace: workspace ?? defaultWorkspace, error: "omega sessions message needs --text <message>." };
  return { id, ...(text !== undefined ? { text } : {}), workspace: workspace ?? defaultWorkspace };
}

function findSession(entries: readonly LiveSessionEntry[], id: string, workspace: string): LiveSessionEntry | undefined {
  const root = path.resolve(workspace);
  return entries.find((entry) => entry.sessionId === id && path.resolve(entry.workspace) === root);
}

/**
 * Under an Omega tool call (a model's own shell) the target must live in the caller's own workspace: `--workspace`
 * cannot point a model at chats elsewhere. The same check `omega permissions trust-directory` makes.
 */
function toolCallWorkspaceRefusal(parsed: { readonly workspace: string }, ctx: { readonly env: NodeJS.ProcessEnv; readonly io: SessionsCommandIo }): string | undefined {
  const own = path.resolve(ctx.io.workspace ?? process.cwd());
  if (path.resolve(parsed.workspace) === own) return undefined;
  const underToolCall = omegaToolCallContext(ctx.env, (ctx.io.ancestry ?? processAncestry)());
  return underToolCall === undefined ? undefined : `Running under an Omega tool call (${underToolCall}), so only chats in ${own} can be reached; --workspace is for your own terminal.`;
}

async function runInspect(args: readonly string[], ctx: { readonly out: { write(text: string): unknown }; readonly err: { write(text: string): unknown }; readonly env: NodeJS.ProcessEnv; readonly json: boolean; readonly io: SessionsCommandIo }): Promise<number> {
  const parsed = parseSessionTarget(args, "inspect", ctx.io.workspace ?? process.cwd());
  if (parsed.error !== undefined || parsed.id === undefined) return usageError(ctx.err, parsed.error ?? "Invalid session.");
  const refusal = toolCallWorkspaceRefusal(parsed, ctx);
  if (refusal !== undefined) return usageError(ctx.err, refusal);
  const entry = findSession(listLiveSessions({ env: ctx.env }), parsed.id, parsed.workspace);
  if (entry === undefined) return usageError(ctx.err, `Running session not found in ${path.resolve(parsed.workspace)}: ${parsed.id}`);
  if (entry.messaging !== true) return usageError(ctx.err, `Session ${parsed.id} has not opted in; restart it with omega chat --session-messaging.`);
  if (ctx.json) {
    ctx.out.write(`${JSON.stringify({ liveSession: entry })}\n`);
  } else {
    ctx.out.write(`Session ${entry.sessionId} (${entry.workspace})\n\nLatest prompt:\n${entry.lastPrompt ?? "(none)"}\n\nLatest reply:\n${entry.lastReply ?? "(none)"}\n`);
  }
  return 0;
}

async function runMessage(args: readonly string[], ctx: { readonly out: { write(text: string): unknown }; readonly err: { write(text: string): unknown }; readonly env: NodeJS.ProcessEnv; readonly json: boolean; readonly io: SessionsCommandIo }): Promise<number> {
  const parsed = parseSessionTarget(args, "message", ctx.io.workspace ?? process.cwd());
  if (parsed.error !== undefined || parsed.id === undefined || parsed.text === undefined) return usageError(ctx.err, parsed.error ?? "Invalid message.");
  const refusal = toolCallWorkspaceRefusal(parsed, ctx);
  if (refusal !== undefined) return usageError(ctx.err, refusal);
  const entry = findSession(listLiveSessions({ env: ctx.env }), parsed.id, parsed.workspace);
  if (entry === undefined) return usageError(ctx.err, `Running session not found in ${path.resolve(parsed.workspace)}: ${parsed.id}`);
  try {
    const message = sendLiveSessionMessage({ target: entry, text: parsed.text, workspace: parsed.workspace, env: ctx.env });
    ctx.out.write(ctx.json ? `${JSON.stringify({ sent: message })}\n` : `Sent to ${message.toSessionId}.\n`);
    return 0;
  } catch (error) {
    return usageError(ctx.err, error instanceof Error ? error.message : String(error));
  }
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
