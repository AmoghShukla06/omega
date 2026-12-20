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
import { formatLiveSessions, formatLiveSessionsWatch, listLiveSessions } from "./chat/live-sessions.js";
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
  "omega sessions import --from claude-code|codex|antigravity [--all] [--dry-run] [--home <dir>] [--workspace <dir>] [--json]",
  "omega sessions --live [--json] [--watch]"
];

export interface SessionsWatchOptions {
  readonly signal?: AbortSignal;
  readonly intervalMs?: number;
  readonly sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

export interface SessionsCommandIo {
  readonly stdout?: { write(text: string): unknown; readonly isTTY?: boolean };
  readonly stderr?: { write(text: string): unknown };
  readonly env?: NodeJS.ProcessEnv;
  readonly workspace?: string;
  readonly home?: string;
  /** Test seam for the long-running live dashboard. Normal callers use process signals. */
  readonly watch?: SessionsWatchOptions;
}

const SOURCE_LABELS: Readonly<Record<SessionImportSource, string>> = { "claude-code": "Claude Code", codex: "Codex", antigravity: "Antigravity" };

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
    "        sessions are skipped, and a session you continued in Omega is never overwritten. Antigravity reads readable CLI transcripts only.",
    "        Open an imported session with omega chat --session <id>, or /sessions then /resume <n> in chat.",
    "--live  Lists the omega chat sessions running on this machine: state, cost so far, pending approvals,",
    "        session id and folder. --watch keeps a full-screen dashboard refreshed, with waiting approvals first",
    "        and a copyable command to resume each chat. In chat, /sessions live shows the same one-shot list.",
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
    const watch = rest.includes("--watch");
    const extras = rest.filter((arg) => arg !== "--json" && arg !== "--watch");
    if (extras.length > 0) {
      return usageError(err, `omega sessions --live takes only --json and --watch (got ${extras.join(" ")}).`);
    }
    if (watch && json) {
      return usageError(err, "omega sessions --live cannot combine --json and --watch.");
    }
    if (watch) return runLiveSessionsWatch({ env, out, io });
    const entries = listLiveSessions({ env });
    out.write(json ? `${JSON.stringify({ liveSessions: entries })}\n` : formatLiveSessions(entries));
    return 0;
  }
  if (first === "import") {
    return runImport(rest, { out, err, env, json, io });
  }
  return usageError(err, `Unknown omega sessions subcommand: ${first}.`);
}

const LIVE_SESSIONS_WATCH_INTERVAL_MS = 2_000;

async function runLiveSessionsWatch(ctx: {
  readonly env: NodeJS.ProcessEnv;
  readonly out: { write(text: string): unknown; readonly isTTY?: boolean };
  readonly io: SessionsCommandIo;
}): Promise<number> {
  const supplied = ctx.io.watch;
  const controller = supplied?.signal === undefined ? new AbortController() : undefined;
  let received: "SIGINT" | "SIGTERM" | undefined;
  const onSigint = () => { received ??= "SIGINT"; controller?.abort(); };
  const onSigterm = () => { received ??= "SIGTERM"; controller?.abort(); };
  if (controller !== undefined) {
    process.once("SIGINT", onSigint);
    process.once("SIGTERM", onSigterm);
  }
  try {
    await watchLiveSessions({
      env: ctx.env,
      out: ctx.out,
      signal: supplied?.signal ?? controller!.signal,
      intervalMs: supplied?.intervalMs ?? LIVE_SESSIONS_WATCH_INTERVAL_MS,
      ...(supplied?.sleep !== undefined ? { sleep: supplied.sleep } : {}),
      clearScreen: ctx.out.isTTY === true
    });
  } finally {
    if (controller !== undefined) {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
    }
  }
  return received === "SIGTERM" ? 143 : received === "SIGINT" ? 130 : 0;
}

interface LiveSessionsWatchIo {
  readonly env: NodeJS.ProcessEnv;
  readonly out: { write(text: string): unknown; readonly isTTY?: boolean };
  readonly signal: AbortSignal;
  readonly intervalMs: number;
  readonly sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  readonly clearScreen: boolean;
}

export async function watchLiveSessions(options: LiveSessionsWatchIo): Promise<void> {
  const wait = options.sleep ?? sleepFor;
  while (!options.signal.aborted) {
    const entries = listLiveSessions({ env: options.env });
    const frame = formatLiveSessionsWatch(entries, { intervalMs: options.intervalMs, currentPid: process.pid });
    options.out.write(`${options.clearScreen ? "\\u001b[2J\\u001b[H" : ""}${frame}`);
    await wait(options.intervalMs, options.signal);
  }
}

function sleepFor(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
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
