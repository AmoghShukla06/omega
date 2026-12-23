/**
 * Kill-tree (W2-05) — find and honestly stop the governed shell children an interrupted turn (or a
 * `/processes` row kill) leaves running.
 *
 * WHY this exists: the sandbox spawns every governed command DETACHED (its own process group), and
 * the chat turn's abort signal does not reach an in-flight `sandbox.run` — so Esc used to abort the
 * model stream while the spawned `sleep 300`/`pnpm test` kept spending. This module discovers those
 * children from the live process table, SIGTERMs their process groups, verifies after a short grace,
 * and SIGKILLs stragglers — returning REAL counts so the interrupt receipt ("killed 2 processes")
 * is true by construction.
 *
 * Shape: the parsing/selection/counting logic is pure (unit-testable on fixture tables); the two
 * effectful edges — reading the process table and sending signals — are injectable via `KillTreeIo`,
 * with thin real defaults (`ps`, `process.kill`). No engine imports, no network.
 *
 * Attribution: every sandbox child is a detached direct child of THIS process — including background
 * lanes' commands, which an Esc aimed at the ACTIVE turn must NOT kill. Callers therefore pass the
 * active turn's in-flight command lines as `commandHints`; only children whose command line matches
 * a hint are targeted. (`/processes` row kill targets one explicit pid instead, so it needs no hints.)
 */
import { execFile, execFileSync } from "node:child_process";

/** One row of the live process table (the subset the kill-tree needs). */
export interface PsProcessRow {
  readonly pid: number;
  readonly pgid: number;
  readonly ppid: number;
  readonly command: string;
}

/** Injectable effect seams; every field has a real default (ps / process.kill / setTimeout). */
export interface KillTreeIo {
  /**
   * Read the live process table (default: async `ps -axo pid=,pgid=,ppid=,command=`; [] on win32/error). A caller that
   * goes on to end the commands itself passes {@link readProcessTable}: once a shell is gone, a child that left its
   * group can no longer be found.
   */
  readonly listProcessTable?: () => readonly PsProcessRow[] | Promise<readonly PsProcessRow[]>;
  /** Send a signal (default `process.kill`); MUST throw for a dead pid so signal-0 aliveness works. */
  readonly kill?: (pid: number, signal: NodeJS.Signals | 0) => void;
  readonly sleep?: (ms: number) => Promise<void>;
  /** How long SIGTERM gets before SIGKILL escalation (default 500ms — Esc should feel immediate). */
  readonly graceMs?: number;
}

/** Honest counts from one sweep: what was targeted, what was actually alive and killed, what resisted. */
export interface KillTreeResult {
  /** Distinct process groups targeted (one per governed child). */
  readonly targetedGroups: number;
  /** Processes (group members) that were ALIVE when SIGTERM landed — SIGKILL guarantees the stragglers. */
  readonly killedProcesses: number;
  /** Groups that survived the grace period and were escalated to SIGKILL. */
  readonly escalatedGroups: number;
}

const DEFAULT_GRACE_MS = 500;

/** Tool names whose in-flight call means a governed shell child may be running. */
const GOVERNED_SHELL_TOOL_NAMES: ReadonlySet<string> = new Set(["shell", "terminal_exec", "bash", "run_command", "exec"]);

/**
 * Parse `ps -axo pid=,pgid=,ppid=,command=` output. Pure and forgiving: malformed lines are skipped,
 * the command keeps its internal spaces.
 */
export function parsePsProcessTable(text: string): PsProcessRow[] {
  const rows: PsProcessRow[] = [];
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (match === null) {
      continue;
    }
    rows.push({
      pid: Number.parseInt(match[1]!, 10),
      pgid: Number.parseInt(match[2]!, 10),
      ppid: Number.parseInt(match[3]!, 10),
      command: match[4]!.trim()
    });
  }
  return rows;
}

/** Read the real process table. Returns [] on win32 (no detached spawns there) or any ps failure. */
export function readProcessTable(): PsProcessRow[] {
  if (process.platform === "win32") {
    return [];
  }
  try {
    const out = execFileSync("ps", ["-axo", "pid=,pgid=,ppid=,command="], {
      encoding: "utf8",
      timeout: 2_000,
      maxBuffer: 4 * 1024 * 1024
    });
    return parsePsProcessTable(out);
  } catch {
    return [];
  }
}

/** Read the process table without blocking the TUI event loop. */
export async function readProcessTableAsync(): Promise<PsProcessRow[]> {
  if (process.platform === "win32") {
    return [];
  }
  return new Promise((resolve) => {
    execFile("ps", ["-axo", "pid=,pgid=,ppid=,command="], {
      encoding: "utf8",
      timeout: 2_000,
      maxBuffer: 4 * 1024 * 1024
    }, (error, stdout) => {
      resolve(error === null ? parsePsProcessTable(stdout) : []);
    });
  });
}

/**
 * The command-line hint for a governed shell tool call's spawned child, or undefined for any other
 * tool. `shell {command}` spawns `bash -lc <command>`; `terminal_exec {command,args}` spawns the
 * argv directly — both leave the hint verbatim in the child's ps command line.
 */
export function governedShellCommandHint(toolName: string, args: unknown): string | undefined {
  if (!GOVERNED_SHELL_TOOL_NAMES.has(toolName)) {
    return undefined;
  }
  let obj = args;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      return undefined;
    }
  }
  if (typeof obj !== "object" || obj === null) {
    return undefined;
  }
  const command = (obj as { command?: unknown }).command;
  if (typeof command !== "string" || command.trim().length === 0) {
    return undefined;
  }
  const argv = (obj as { args?: unknown }).args;
  const tail = Array.isArray(argv) ? argv.filter((a): a is string => typeof a === "string").join(" ") : "";
  return tail.length > 0 ? `${command} ${tail}` : command;
}

/** Does a child's ps command line correspond to a hint (the two canonical spawn shapes + a long-hint fallback)? */
function commandMatchesHint(childCommand: string, hint: string): boolean {
  if (hint.length === 0) {
    return false;
  }
  return (
    childCommand === hint ||
    childCommand === `bash -lc ${hint}` ||
    (hint.length >= 8 && childCommand.includes(hint))
  );
}

/**
 * Select the governed shell children of `rootPid`: DIRECT children that lead their OWN process group
 * (the sandbox spawns detached, so each governed command is a group leader; MCP stdio servers and
 * other in-group children are excluded by construction). With non-empty `commandHints`, only children
 * whose command line matches a hint qualify — a background lane's shell child (same spawn shape,
 * different command) survives an Esc aimed at the active turn.
 */
export function selectGovernedShellChildren(
  rows: readonly PsProcessRow[],
  opts: { readonly rootPid: number; readonly commandHints?: readonly string[] }
): PsProcessRow[] {
  const hints = (opts.commandHints ?? []).filter((h) => h.length > 0);
  return rows.filter(
    (row) =>
      row.ppid === opts.rootPid &&
      row.pgid === row.pid &&
      row.pid !== opts.rootPid &&
      (hints.length === 0 || hints.some((hint) => commandMatchesHint(row.command, hint)))
  );
}

/** All pids belonging to the given process groups (leaders included even when absent from the table). */
export function collectProcessGroupMembers(rows: readonly PsProcessRow[], leaders: readonly number[]): number[] {
  const leaderSet = new Set(leaders);
  const members = new Set<number>(leaders);
  for (const row of rows) {
    if (leaderSet.has(row.pgid)) {
      members.add(row.pid);
    }
  }
  return [...members];
}

/** All transitive descendants of the given roots in one pre-signal process-table snapshot. */
export function collectProcessDescendants(rows: readonly PsProcessRow[], roots: readonly number[]): number[] {
  const rootSet = new Set(roots.filter((pid) => Number.isInteger(pid) && pid > 0));
  const descendants = new Set<number>();
  let parents = [...rootSet];
  while (parents.length > 0) {
    const parentSet = new Set(parents);
    parents = [];
    for (const row of rows) {
      if (!parentSet.has(row.ppid) || rootSet.has(row.pid) || descendants.has(row.pid)) {
        continue;
      }
      descendants.add(row.pid);
      parents.push(row.pid);
    }
  }
  return [...descendants];
}

function defaultKill(pid: number, signal: NodeJS.Signals | 0): void {
  process.kill(pid, signal);
}

/**
 * SIGTERM the given process groups and their detached descendants, wait the grace period, then
 * SIGKILL any survivor. `descendantPids` is a pre-signal snapshot: it closes the POSIX gap where a
 * child calls `setsid` and escapes its parent's process group before Esc reaches the group.
 * `killedProcesses` counts every targeted pid alive when SIGTERM landed — every one is either dead
 * by the grace check or covered by the uncatchable SIGKILL, so the count is honest.
 */
export async function killProcessGroups(
  leaders: readonly number[],
  rows: readonly PsProcessRow[],
  io: KillTreeIo = {},
  descendantPids: readonly number[] = []
): Promise<KillTreeResult> {
  const kill = io.kill ?? defaultKill;
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const graceMs = io.graceMs ?? DEFAULT_GRACE_MS;
  const uniqueLeaders = [...new Set(leaders)].filter((pid) => Number.isInteger(pid) && pid > 0);
  const alive = (pid: number): boolean => {
    try {
      kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** Signal the whole group; fall back to the leader pid when the group is already gone. */
  const signalGroup = (leader: number, signal: NodeJS.Signals): void => {
    try {
      kill(-leader, signal);
    } catch {
      try {
        kill(leader, signal);
      } catch {
        // already exited — the aliveness accounting (not this send) decides the counts.
      }
    }
  };

  const memberOf = new Map<number, number[]>();
  const groupMembers = new Set<number>();
  for (const leader of uniqueLeaders) {
    const members = collectProcessGroupMembers(rows, [leader]);
    memberOf.set(leader, members);
    for (const pid of members) {
      groupMembers.add(pid);
    }
  }
  const detachedDescendants = [
    ...new Set(descendantPids.filter((pid) => Number.isInteger(pid) && pid > 0 && !groupMembers.has(pid)))
  ];
  const targetedPids = [...new Set([...groupMembers, ...detachedDescendants])];
  const aliveBefore = new Set<number>();
  for (const pid of targetedPids) {
    if (alive(pid)) {
      aliveBefore.add(pid);
    }
  }
  if (aliveBefore.size === 0) {
    return { targetedGroups: uniqueLeaders.length, killedProcesses: 0, escalatedGroups: 0 };
  }

  for (const leader of uniqueLeaders) {
    signalGroup(leader, "SIGTERM");
  }
  for (const pid of detachedDescendants) {
    if (aliveBefore.has(pid)) {
      try {
        kill(pid, "SIGTERM");
      } catch {
        // died as part of its parent's group — the aliveness accounting decides the count.
      }
    }
  }
  await sleep(graceMs);

  const survivors = new Set([...aliveBefore].filter(alive));
  let escalatedGroups = 0;
  if (survivors.size > 0) {
    for (const [leader, members] of memberOf) {
      if (members.some((pid) => survivors.has(pid))) {
        escalatedGroups += 1;
        signalGroup(leader, "SIGKILL");
      }
    }
    for (const pid of survivors) {
      try {
        kill(pid, "SIGKILL");
      } catch {
        // died between the grace check and now — fine.
      }
    }
  }
  return { targetedGroups: uniqueLeaders.length, killedProcesses: aliveBefore.size, escalatedGroups };
}

/**
 * The interrupt-site entry point: discover the governed shell children matching the active turn's
 * in-flight command hints and kill their trees. No hints or no matches ⇒ a zero result with NO
 * signals sent (never guess at targets). With a table that is read at once, SIGTERM is sent before
 * this returns; with an async one, only after the read.
 */
export async function killGovernedShellTree(opts: {
  readonly rootPid: number;
  readonly commandHints: readonly string[];
  readonly io?: KillTreeIo;
}): Promise<KillTreeResult> {
  const io = opts.io ?? {};
  const hints = opts.commandHints.filter((h) => h.length > 0);
  if (hints.length === 0) {
    return { targetedGroups: 0, killedProcesses: 0, escalatedGroups: 0 };
  }
  const table = (io.listProcessTable ?? readProcessTableAsync)();
  const rows = table instanceof Promise ? await table : table;
  const targets = selectGovernedShellChildren(rows, { rootPid: opts.rootPid, commandHints: hints });
  if (targets.length === 0) {
    return { targetedGroups: 0, killedProcesses: 0, escalatedGroups: 0 };
  }
  const leaders = targets.map((target) => target.pid);
  const descendants = collectProcessDescendants(rows, leaders);
  return killProcessGroups(leaders, rows, io, descendants);
}

/** Convenience for the `/processes` snapshot: the live governed shell children (no hint filter). */
export function listGovernedShellChildren(opts: {
  readonly rootPid: number;
  readonly listProcessTable?: () => readonly PsProcessRow[];
}): PsProcessRow[] {
  const rows = opts.listProcessTable !== undefined ? [...opts.listProcessTable()] : readProcessTable();
  return selectGovernedShellChildren(rows, { rootPid: opts.rootPid });
}

/** Async counterpart used by the live process panel. */
export async function listGovernedShellChildrenAsync(opts: {
  readonly rootPid: number;
  readonly listProcessTable?: () => readonly PsProcessRow[] | Promise<readonly PsProcessRow[]>;
}): Promise<PsProcessRow[]> {
  const rows = opts.listProcessTable !== undefined
    ? [...await opts.listProcessTable()]
    : await readProcessTableAsync();
  return selectGovernedShellChildren(rows, { rootPid: opts.rootPid });
}

/**
 * Compose the interrupt salvage line with the kill-tree's REAL count:
 * `⊘ interrupted — killed 2 processes · kept 1 finished tool result · …`. Zero killed ⇒ unchanged.
 */
export function withKilledProcesses(salvageNote: string, killedProcesses: number): string {
  if (killedProcesses <= 0) {
    return salvageNote;
  }
  const segment = `killed ${killedProcesses} process${killedProcesses === 1 ? "" : "es"}`;
  const prefix = "⊘ interrupted — ";
  return salvageNote.startsWith(prefix)
    ? `${prefix}${segment} · ${salvageNote.slice(prefix.length)}`
    : `${salvageNote} · ${segment}`;
}

/**
 * For a process that is about to exit: SIGKILL the servers it started in its own process group (MCP servers over
 * stdio), with everything they started, before it returns. A child that leads its own group is left alone: a
 * tool's command is ended by its turn, and a background update or telemetry flush outlives the process on purpose.
 */
export function killOwnGroupChildrenNow(
  rootPid: number = process.pid,
  io: Pick<KillTreeIo, "kill"> & { readonly listProcessTable?: () => readonly PsProcessRow[] } = {},
): void {
  const rows = [...(io.listProcessTable ?? readProcessTable)()];
  const kill = io.kill ?? defaultKill;
  const group = rows.find((row) => row.pid === rootPid)?.pgid;
  const servers = rows.filter((row) => row.ppid === rootPid && row.pgid === group).map((row) => row.pid);
  for (const pid of [...collectProcessDescendants(rows, servers), ...servers]) {
    try {
      kill(pid, "SIGKILL");
    } catch {
      // already exited
    }
  }
}
