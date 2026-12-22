/**
 * item 2: the live view of running local chat sessions (`omega sessions --live`, `/sessions live`).
 *
 * Each running `omega chat` (line mode or full screen) keeps one small JSON file under the Omega home,
 * `live-sessions/<pid>.json`, with its folder, session, state, cost so far and pending approvals. The file
 * is rewritten when one of those changes and removed when the chat exits. A reader lists the files and drops
 * any whose process is gone (a crash leaves its file behind; the next listing deletes it).
 *
 * Local machine only: nothing here is sent anywhere, and no prompt or reply text is written.
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import { ownField } from "../own-fields.js";

export const LIVE_SESSION_PROTOCOL = "omega-live-session/v1";

export type LiveSessionState = "starting" | "idle" | "working" | "waiting-approval";

export interface LiveSessionEntry {
  readonly protocol: typeof LIVE_SESSION_PROTOCOL;
  readonly pid: number;
  readonly sessionId: string;
  /** Address used by the durable local chat mailbox; normally the current session id. */
  readonly mailboxAddress: string;
  readonly workspace: string;
  readonly surface: "line" | "fullscreen";
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly state: LiveSessionState;
  readonly costUsd: number;
  readonly costPriced: boolean;
  readonly pendingApprovals: number;
  /** A 0600 local socket for automation to submit prompts without typing into the composer. */
  readonly controlSocket?: string;
  readonly model?: string;
  /** Set when the chat runs in a worktree it was started with (`omega chat --worktree <name>`). */
  readonly worktree?: string;
  /** False when this surface asks its approvals inline and does not count them (line mode). */
  readonly approvalsTracked?: false;
}

export interface LiveSessionUpdate {
  readonly sessionId?: string;
  readonly mailboxAddress?: string;
  readonly state?: LiveSessionState;
  readonly costUsd?: number;
  readonly costPriced?: boolean;
  readonly pendingApprovals?: number;
  readonly model?: string;
}

export interface LiveSessionHandle {
  readonly file: string;
  update(change: LiveSessionUpdate): void;
  /** Count one more (+1) or one fewer (-1) pending approval. */
  approval(delta: 1 | -1): void;
  close(): void;
}

export function liveSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), "live-sessions");
}

export interface RegisterLiveSessionInput {
  readonly sessionId: string;
  readonly workspace: string;
  readonly surface: LiveSessionEntry["surface"];
  readonly env?: NodeJS.ProcessEnv;
  readonly pid?: number;
  readonly now?: () => Date;
  readonly model?: string;
  readonly mailboxAddress?: string;
  readonly controlSocket?: string;
  readonly worktree?: string;
  readonly approvalsTracked?: boolean;
}

/**
 * Write this chat's entry and return the handle that keeps it current. Never throws: a chat whose Omega home
 * cannot be written runs exactly as before and is simply missing from the live view.
 */
export function registerLiveSession(input: RegisterLiveSessionInput): LiveSessionHandle {
  const env = input.env ?? process.env;
  const pid = input.pid ?? process.pid;
  const now = input.now ?? (() => new Date());
  const dir = liveSessionsDir(env);
  const file = path.join(dir, `${pid}.json`);
  const startedAt = now().toISOString();
  const worktree = input.worktree ?? /[\\/]\.omega[\\/]worktrees[\\/]([^\\/]+)$/.exec(path.resolve(input.workspace))?.[1];
  let entry: LiveSessionEntry = {
    protocol: LIVE_SESSION_PROTOCOL,
    pid,
    sessionId: input.sessionId,
    mailboxAddress: input.mailboxAddress ?? input.sessionId,
    workspace: path.resolve(input.workspace),
    surface: input.surface,
    startedAt,
    updatedAt: startedAt,
    state: "starting",
    costUsd: 0,
    costPriced: false,
    pendingApprovals: 0,
    ...(input.controlSocket !== undefined ? { controlSocket: input.controlSocket } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(worktree !== undefined ? { worktree } : {}),
    ...(input.approvalsTracked === false ? { approvalsTracked: false as const } : {})
  };
  let closed = false;
  const write = (): void => {
    if (closed) return;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      renameSync(temp, file);
    } catch {
      // The live view is a convenience: a failed write never affects the chat.
    }
  };
  const apply = (change: LiveSessionUpdate): void => {
    const changedSessionId = ownField(change, "sessionId");
    const next: LiveSessionEntry = {
      ...entry,
      ...(changedSessionId !== undefined ? { sessionId: changedSessionId } : {}),
      mailboxAddress: change.mailboxAddress ?? (changedSessionId ?? entry.mailboxAddress),
      ...(change.state !== undefined ? { state: change.state } : {}),
      ...(change.costUsd !== undefined && Number.isFinite(change.costUsd) ? { costUsd: change.costUsd } : {}),
      ...(change.costPriced !== undefined ? { costPriced: change.costPriced } : {}),
      ...(change.pendingApprovals !== undefined ? { pendingApprovals: Math.max(0, change.pendingApprovals) } : {}),
      ...(change.model !== undefined ? { model: change.model } : {})
    };
    const effectiveState: LiveSessionState = next.pendingApprovals > 0 ? "waiting-approval" : next.state === "waiting-approval" ? "working" : next.state;
    const candidate = { ...next, state: effectiveState };
    if (sameEntry(candidate, entry)) return;
    entry = { ...candidate, updatedAt: now().toISOString() };
    write();
  };
  write();
  return {
    file,
    update: apply,
    approval(delta) {
      apply({ pendingApprovals: entry.pendingApprovals + delta });
    },
    close() {
      if (closed) return;
      closed = true;
      try { rmSync(file, { force: true }); } catch { /* already gone */ }
    }
  };
}

function sameEntry(left: LiveSessionEntry, right: LiveSessionEntry): boolean {
  return left.sessionId === right.sessionId && left.mailboxAddress === right.mailboxAddress && left.state === right.state && left.costUsd === right.costUsd &&
    left.costPriced === right.costPriced && left.pendingApprovals === right.pendingApprovals && left.model === right.model;
}

/** True when a process with this pid is running (a permission error still means it exists). */
export function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

/**
 * The running chat sessions on this machine, newest first. Entries whose process is gone are removed
 * (unless `prune` is false) and never listed.
 */
export function listLiveSessions(options: {
  readonly env?: NodeJS.ProcessEnv;
  readonly isAlive?: (pid: number) => boolean;
  readonly prune?: boolean;
} = {}): LiveSessionEntry[] {
  const dir = liveSessionsDir(options.env ?? process.env);
  const isAlive = options.isAlive ?? processIsAlive;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: LiveSessionEntry[] = [];
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    const file = path.join(dir, name);
    const entry = readEntry(file);
    if (entry === undefined || !isAlive(entry.pid)) {
      if (options.prune !== false) {
        try { rmSync(file, { force: true }); } catch { /* another reader removed it */ }
      }
      continue;
    }
    out.push(entry);
  }
  return out.sort((left, right) => right.startedAt.localeCompare(left.startedAt));
}

function readEntry(file: string): LiveSessionEntry | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    // Own fields only: a file under the Omega home is data, never a prototype to inherit from.
    const parsed = Object.assign(Object.create(null), raw) as Partial<LiveSessionEntry>;
    const sessionId = ownField(parsed, "sessionId");
    if (parsed.protocol !== LIVE_SESSION_PROTOCOL) return undefined;
    if (typeof parsed.pid !== "number" || typeof sessionId !== "string" || typeof parsed.workspace !== "string") return undefined;
    return {
      protocol: LIVE_SESSION_PROTOCOL,
      pid: parsed.pid,
      sessionId,
      mailboxAddress: typeof parsed.mailboxAddress === "string" ? parsed.mailboxAddress : sessionId,
      workspace: parsed.workspace,
      surface: ownField(parsed, "surface") === "fullscreen" ? "fullscreen" : "line",
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
      state: isState(parsed.state) ? parsed.state : "idle",
      costUsd: typeof parsed.costUsd === "number" && Number.isFinite(parsed.costUsd) ? parsed.costUsd : 0,
      costPriced: parsed.costPriced === true,
      pendingApprovals: typeof parsed.pendingApprovals === "number" && parsed.pendingApprovals > 0 ? Math.floor(parsed.pendingApprovals) : 0,
      ...(typeof parsed.controlSocket === "string" ? { controlSocket: parsed.controlSocket } : {}),
      ...(typeof parsed.model === "string" ? { model: parsed.model } : {}),
      ...(typeof parsed.worktree === "string" ? { worktree: parsed.worktree } : {}),
      ...(parsed.approvalsTracked === false ? { approvalsTracked: false as const } : {})
    };
  } catch {
    return undefined;
  }
}

function isState(value: unknown): value is LiveSessionState {
  return value === "starting" || value === "idle" || value === "working" || value === "waiting-approval";
}

/** The table `omega sessions --live` and `/sessions live` print. */
export function formatLiveSessions(entries: readonly LiveSessionEntry[], options: { readonly currentPid?: number; readonly now?: Date } = {}): string {
  if (entries.length === 0) {
    return "No Omega chat sessions are running on this machine.\n";
  }
  const now = options.now ?? new Date();
  const rows = entries.map((entry) => {
    const cost = entry.costPriced ? `$${entry.costUsd.toFixed(entry.costUsd < 1 ? 4 : 2)}` : entry.costUsd > 0 ? `$${entry.costUsd.toFixed(4)}` : "—";
    const approvals = entry.approvalsTracked === false ? "inline" : entry.pendingApprovals > 0 ? `${entry.pendingApprovals} waiting` : "none";
    const mark = entry.pid === options.currentPid ? "*" : " ";
    const address = entry.mailboxAddress === entry.sessionId ? entry.sessionId : `${entry.sessionId} [${entry.mailboxAddress}]`;
    return `${mark} ${String(entry.pid).padEnd(7)} ${entry.state.padEnd(16)} ${cost.padEnd(9)} ${approvals.padEnd(10)} ${since(entry.startedAt, now).padEnd(8)} ${address}  ${entry.workspace}${entry.worktree !== undefined ? ` (worktree ${entry.worktree})` : ""}`;
  });
  return [
    `Running chat sessions on this machine (${entries.length}):`,
    `  ${"PID".padEnd(7)} ${"STATE".padEnd(16)} ${"COST".padEnd(9)} ${"APPROVALS".padEnd(10)} ${"UP".padEnd(8)} SESSION  FOLDER`,
    ...rows,
    ...(options.currentPid !== undefined && entries.some((entry) => entry.pid === options.currentPid) ? ["  * this chat"] : []),
    ...(entries.some((entry) => entry.approvalsTracked === false) ? ["  inline: a line-mode chat asks for approval in its own terminal"] : []),
    ""
  ].join("\n");
}

/**
 * A continuously refreshed dashboard for supervising independent local chats. Waiting approvals stay at the top,
 * and every row includes a copyable command that resumes the exact session in its workspace.
 */
export function formatLiveSessionsWatch(
  entries: readonly LiveSessionEntry[],
  options: { readonly currentPid?: number; readonly now?: Date; readonly intervalMs?: number } = {}
): string {
  const now = options.now ?? new Date();
  const ordered = [...entries].sort(compareLiveSessionAttention);
  const interval = Math.max(1, Math.round((options.intervalMs ?? 2_000) / 1_000));
  const lines = [
    `Omega live sessions (${ordered.length})`,
    `Waiting on you first · refreshes every ${interval}s · Ctrl-C to exit`,
    ""
  ];
  if (ordered.length === 0) {
    lines.push("No Omega chat sessions are running on this machine.");
  } else {
    lines.push("  STATE              UP       COST       APPROVALS    FOLDER");
    for (const entry of ordered) {
      const cost = entry.costPriced ? `$${entry.costUsd.toFixed(entry.costUsd < 1 ? 4 : 2)}` : entry.costUsd > 0 ? `$${entry.costUsd.toFixed(4)}` : "—";
      const approvals = entry.approvalsTracked === false ? "inline" : entry.pendingApprovals > 0 ? `${entry.pendingApprovals} waiting` : "none";
      const mark = entry.pid === options.currentPid ? "*" : " ";
      lines.push(`${mark} ${entry.state.padEnd(18)} ${since(entry.startedAt, now).padEnd(8)} ${cost.padEnd(10)} ${approvals.padEnd(12)} ${entry.workspace}`);
      lines.push(`    cd ${shellQuote(entry.workspace)} && omega chat --resume ${shellQuote(entry.sessionId)}`);
    }
  }
  lines.push("", "Changes are read from each chat's local live-session file; no chat content is shown.", "");
  return lines.join("\n");
}

function compareLiveSessionAttention(left: LiveSessionEntry, right: LiveSessionEntry): number {
  const rank = (entry: LiveSessionEntry): number => entry.pendingApprovals > 0 || entry.state === "waiting-approval"
    ? 0
    : entry.state === "working"
      ? 1
      : entry.state === "starting"
        ? 2
        : 3;
  return rank(left) - rank(right) || right.updatedAt.localeCompare(left.updatedAt) || right.startedAt.localeCompare(left.startedAt);
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function since(iso: string, now: Date): string {
  const started = Date.parse(iso);
  if (!Number.isFinite(started)) return "?";
  const seconds = Math.max(0, Math.round((now.getTime() - started) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}
