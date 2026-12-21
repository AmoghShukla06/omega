/**
 * sandbox-orphan-reap.ts — the processes a local sandbox's commands leave running. A command's shell can exit while a
 * background process it started keeps running (`sleep 300 &`); the call returns, and the process lives on in the
 * command's process group, in the session the detached spawn opened (its id is the command's pid). `LocalSandbox.dispose()`
 * kills what was left in each such group with SIGKILL, and the runtime records each process it killed as a
 * `shell.orphan_reaped` trace event: its pid and its command name, no arguments.
 *
 * When a command settles, the processes then left in its group and session are recorded with their start times;
 * `dispose()` kills only those, each by its pid and only while that pid still has the same start time, so a process that
 * reuses a pid or a group id is left alone. When every command exited cleanly with no surviving group members and no
 * background/daemonized spawn was requested, `dispose()` skips scanning the host process table entirely.
 */
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";

function shouldPreserveContainerServices(): boolean {
  return process.env.OMEGA_KEEP_CONTAINER_SERVICES === "1"
    && process.platform === "linux"
    && (existsSync("/.dockerenv") || existsSync("/run/.containerenv"));
}
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LINUX_LANDLOCK_EXEC_SCRIPT, LINUX_LANDLOCK_PYTHON_FLAGS, linuxPython3Path } from "./sandbox-linux-landlock.js";

const execFileAsync = promisify(execFile);

/** Environment variable injected into local sandbox commands so even double-fork `setsid()` daemons can be reaped cleanly. */
export const SANDBOX_REAP_TOKEN_ENV = "_OMEGA_SBX_REAP_ID";

/** Per-sandbox unique reap token used to discover detached/setsid descendants across process groups. */
const sandboxReapTokens = new WeakMap<object, string>();

/** Sandboxes that ran a command which left surviving group members or could have detached a daemon. */
const sandboxNeedsTokenScan = new WeakSet<object>();

/** Return (creating if absent) the unique reap token for `sandbox`. */
export function getSandboxReapToken(sandbox: object): string {
  let token = sandboxReapTokens.get(sandbox);
  if (token === undefined) {
    token = randomBytes(12).toString("hex");
    sandboxReapTokens.set(sandbox, token);
  }
  return token;
}

/** A process a sandbox's `dispose()` killed because a command left it running: its pid and its command name, no arguments. */
export interface SandboxReapedOrphan {
  /** The process id. */
  readonly pid: number;
  /** The program name the kernel reports for it (`sleep`), cut at its first space, or the command's program when the platform lists none. */
  readonly command: string;
}

/** A process a command left running, as seen when the command settled: its pid, its start time and its name. */
interface LeftProcess extends SandboxReapedOrphan {
  /** The start time `/proc/<pid>/stat` (Linux) or `ps lstart` (macOS/BSD) reports; a reused pid has another one. */
  readonly startTime?: string;
}

/** Read the OS process start-time token for a single PID on macOS/BSD (`ps -o lstart=`). */
function bsdStartTime(pid: number): string | undefined {
  if (process.platform === "linux" || process.platform === "win32" || pid <= 0) return undefined;
  try {
    const out = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      timeout: 500,
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    return out.length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

/** Async version of `bsdStartTime` so dispose never blocks the event loop on macOS/BSD. */
async function bsdStartTimeAsync(pid: number): Promise<string | undefined> {
  if (process.platform === "linux" || process.platform === "win32" || pid <= 0) return undefined;
  try {
    const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      timeout: 500
    });
    const out = stdout.trim();
    return out.length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

/** A tracked non-service process group spawned by a sandbox command. */
interface TrackedGroup {
  readonly pgid: number;
  readonly command: string;
  readonly settledAtMs: number;
}

/** What each local sandbox's commands left running, recorded when each command settled. */
const leftProcesses = new WeakMap<object, LeftProcess[]>();
/** All non-service process groups spawned by a local sandbox that still had members at settle time. */
const trackedGroups = new WeakMap<object, TrackedGroup[]>();
/** What each sandbox's `dispose()` reaped, kept for the runtime to take for the run's trace. */
const sandboxReapedOrphans = new WeakMap<object, SandboxReapedOrphan[]>();

/** True while some process is in the process group `pgid`. */
function groupExists(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The first space-free part of a process name, at most 15 characters, so a name a process set for itself carries no arguments. */
function commandName(name: string): string {
  return (name.trim().split(/\s+/)[0] ?? "").slice(0, 15);
}

function parseProcStat(stat: string): { state: string; pgrp: number; session: number; startTime: string; name: string } {
  // pid (comm) state ppid pgrp session ... starttime (field 22): the name can hold spaces and parentheses, so read from its last ")".
  const close = stat.lastIndexOf(")");
  const fields = stat.slice(close + 2).split(" ");
  return { state: fields[0] ?? "", pgrp: Number(fields[2]), session: Number(fields[3]), startTime: fields[19] ?? "", name: stat.slice(stat.indexOf("(") + 1, close) };
}

/** `/proc/<pid>/stat` read as { state, pgrp, session, startTime, name }, or undefined. */
function procStat(pid: string): { state: string; pgrp: number; session: number; startTime: string; name: string } | undefined {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return undefined;
  }
  return parseProcStat(stat);
}

/** Async `/proc/<pid>/stat` read so dispose scans never block the event loop. */
async function procStatAsync(pid: string): Promise<{ state: string; pgrp: number; session: number; startTime: string; name: string } | undefined> {
  let stat: string;
  try {
    stat = await readFile(`/proc/${pid}/stat`, "utf8");
  } catch {
    return undefined;
  }
  return parseProcStat(stat);
}

/** The live processes of process group `pgid` in session `pgid` (the session the detached spawn opened). */
function groupMembers(pgid: number, program: string): LeftProcess[] {
  if (!Number.isInteger(pgid) || pgid <= 0) return [];
  if (process.platform !== "linux") {
    if (!groupExists(pgid)) return [];
    if (process.platform !== "win32") {
      try {
        const out = execFileSync("ps", ["-axo", "pid=,pgid=,comm="], {
          encoding: "utf8",
          timeout: 500,
          stdio: ["ignore", "pipe", "ignore"]
        });
        const matched: LeftProcess[] = [];
        for (const line of out.split(/\r?\n/u)) {
          const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/u);
          if (!m) continue;
          const pid = Number(m[1]);
          const procPgid = Number(m[2]);
          if (procPgid !== pgid || pid <= 0 || pid === process.pid) continue;
          const startTime = bsdStartTime(pid);
          matched.push({
            pid,
            command: commandName(path.basename(m[3]!)),
            ...(startTime !== undefined ? { startTime } : {})
          });
        }
        if (matched.length > 0) return matched;
      } catch {
        // Fall back to process-group signaling when `ps` is unavailable.
      }
    }
    return [{ pid: -pgid, command: commandName(program) }];
  }
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return [];
  }
  const members: LeftProcess[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const stat = procStat(entry);
    if (stat === undefined || stat.state === "Z" || stat.pgrp !== pgid || stat.session !== pgid) continue;
    members.push({ pid: Number(entry), command: commandName(stat.name), startTime: stat.startTime });
  }
  return members;
}

const PROC_SCAN_BATCH_SIZE = 32;

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Async version of `groupMembers` used by `reapLocalSandboxCommandGroups`. */
async function groupMembersAsync(pgid: number, program: string): Promise<LeftProcess[]> {
  if (!Number.isInteger(pgid) || pgid <= 0) return [];
  if (process.platform !== "linux") {
    if (!groupExists(pgid)) return [];
    if (process.platform !== "win32") {
      try {
        const { stdout } = await execFileAsync("ps", ["-axo", "pid=,pgid=,comm="], {
          encoding: "utf8",
          timeout: 500
        });
        const matched: LeftProcess[] = [];
        for (const line of stdout.split(/\r?\n/u)) {
          const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/u);
          if (!m) continue;
          const pid = Number(m[1]);
          const procPgid = Number(m[2]);
          if (procPgid !== pgid || pid <= 0 || pid === process.pid) continue;
          const startTime = await bsdStartTimeAsync(pid);
          matched.push({
            pid,
            command: commandName(path.basename(m[3]!)),
            ...(startTime !== undefined ? { startTime } : {})
          });
        }
        if (matched.length > 0) return matched;
      } catch {
        // Fall back to process-group signaling when `ps` is unavailable.
      }
    }
    return [{ pid: -pgid, command: commandName(program) }];
  }
  let entries: string[];
  try {
    entries = await readdir("/proc");
  } catch {
    return [];
  }
  const pids = entries.filter((entry) => /^\d+$/.test(entry));
  const members: LeftProcess[] = [];
  for (let i = 0; i < pids.length; i += PROC_SCAN_BATCH_SIZE) {
    const batch = pids.slice(i, i + PROC_SCAN_BATCH_SIZE);
    const stats = await Promise.all(batch.map((entry) => procStatAsync(entry)));
    for (let j = 0; j < batch.length; j += 1) {
      const stat = stats[j];
      if (stat === undefined || stat.state === "Z" || stat.pgrp !== pgid || stat.session !== pgid) continue;
      members.push({ pid: Number(batch[j]), command: commandName(stat.name), startTime: stat.startTime });
    }
    if (i + PROC_SCAN_BATCH_SIZE < pids.length) {
      await yieldEventLoop();
    }
  }
  return members;
}

/**
 * Notes a command `sandbox` spawned detached (its pid is its process group's id). Returns the function to call when the
 * command settles: it records the processes then left in the group, the only ones `dispose()` may kill.
 */
export function trackLocalSandboxCommandGroup(sandbox: object, pgid: number, program: string, _commandLine?: string): () => void {
  sandboxNeedsTokenScan.add(sandbox);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    if (!groupExists(pgid)) return;
    sandboxNeedsTokenScan.add(sandbox);
    const baseName = commandName(path.basename(program));
    const members = groupMembers(pgid, path.basename(program));
    if (members.length > 0) {
      leftProcesses.set(sandbox, [...(leftProcesses.get(sandbox) ?? []), ...members]);
      trackedGroups.set(sandbox, [
        ...(trackedGroups.get(sandbox) ?? []),
        { pgid, command: baseName, settledAtMs: Date.now() }
      ]);
    }
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Async discovery of live processes carrying `<variable>=<token>` (the sandbox's reap token by default) without blocking the event loop. */
async function tokenMembersAsync(token: string, variable: string = SANDBOX_REAP_TOKEN_ENV): Promise<LeftProcess[]> {
  if (token.length === 0 || process.platform === "win32") return [];
  const needle = `${variable}=${token}`;
  if (process.platform === "linux") {
    let entries: string[];
    try {
      entries = await readdir("/proc");
    } catch {
      return [];
    }
    const candidatePids: string[] = [];
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid <= 0 || pid === process.pid) continue;
      candidatePids.push(entry);
    }
    const members: LeftProcess[] = [];
    for (let i = 0; i < candidatePids.length; i += PROC_SCAN_BATCH_SIZE) {
      const batch = candidatePids.slice(i, i + PROC_SCAN_BATCH_SIZE);
      const found = await Promise.all(
        batch.map(async (entry): Promise<LeftProcess | undefined> => {
          let envText: string;
          try {
            envText = await readFile(`/proc/${entry}/environ`, "utf8");
          } catch {
            return undefined;
          }
          if (!envText.includes(needle)) return undefined;
          if (!envText.split("\0").includes(needle)) return undefined;
          const stat = await procStatAsync(entry);
          if (stat === undefined || stat.state === "Z") return undefined;
          return { pid: Number(entry), command: commandName(stat.name), startTime: stat.startTime };
        })
      );
      for (const item of found) {
        if (item !== undefined) members.push(item);
      }
      if (i + PROC_SCAN_BATCH_SIZE < candidatePids.length) {
        await yieldEventLoop();
      }
    }
    return members;
  }
  // macOS / BSD: single async `ps eww` call per dispose, only when a background/detached command was started.
  try {
    const { stdout } = await execFileAsync("ps", ["eww", "-ax", "-o", "pid=,lstart=,comm=,command="], {
      encoding: "utf8",
      timeout: 1000
    });
    const matched: LeftProcess[] = [];
    for (const line of stdout.split(/\r?\n/u)) {
      if (!line.includes(needle)) continue;
      const m = line.trim().match(/^(\d+)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+(\S+)\s+(.*)$/u);
      if (!m) continue;
      const pid = Number(m[1]);
      if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
      const rest = m[4]!;
      const idx = rest.indexOf(needle);
      if (idx < 0) continue;
      const before = idx > 0 ? rest[idx - 1] : " ";
      const after = idx + needle.length < rest.length ? rest[idx + needle.length] : " ";
      if (before !== " " && before !== "\t") continue;
      if (after !== " " && after !== "\t") continue;
      matched.push({
        pid,
        command: commandName(path.basename(m[3]! || "orphan")),
        startTime: m[2]!.trim()
      });
    }
    return matched;
  } catch {
    return [];
  }
}

/**
 * Cleanly reaps lingering non-service child processes spawned by sandbox commands:
 *   1. Fast path: when no tracked process group has survivors and no command could have detached a daemon,
 *      returns immediately without scanning `/proc` or spawning `ps`.
 *   2. Otherwise, asynchronously discovers lingering group members and env-tagged `setsid()` daemons,
 *      sends `SIGTERM` (up to a bounded 150ms grace window), then escalates to `SIGKILL` in a bounded
 *      re-scan loop so grandchildren spawned during the `SIGTERM` grace window are also killed.
 */
export async function reapLocalSandboxCommandGroups(sandbox: object): Promise<void> {
  if (shouldPreserveContainerServices()) {
    leftProcesses.delete(sandbox);
    trackedGroups.delete(sandbox);
    sandboxNeedsTokenScan.delete(sandbox);
    return;
  }
  const left = leftProcesses.get(sandbox) ?? [];
  const groups = trackedGroups.get(sandbox) ?? [];
  const needsTokenScan = sandboxNeedsTokenScan.has(sandbox);
  const token = needsTokenScan ? sandboxReapTokens.get(sandbox) : undefined;
  leftProcesses.delete(sandbox);
  trackedGroups.delete(sandbox);
  sandboxNeedsTokenScan.delete(sandbox);
  if (left.length === 0 && groups.length === 0 && token === undefined) return;

  const discoverTargets = async (includeRecorded: boolean): Promise<Map<number, LeftProcess>> => {
    const map = new Map<number, LeftProcess>();
    if (includeRecorded) {
      for (const entry of left) {
        map.set(entry.pid, entry);
      }
    }
    if (process.platform !== "win32") {
      for (const group of groups) {
        if (!groupExists(group.pgid)) continue;
        for (const member of await groupMembersAsync(group.pgid, group.command)) {
          if (!map.has(member.pid)) {
            map.set(member.pid, member);
          }
        }
      }
      if (token !== undefined) {
        for (const member of await tokenMembersAsync(token)) {
          if (!map.has(member.pid)) {
            map.set(member.pid, member);
          }
        }
      }
    }
    return map;
  };

  const targetsByPid = await discoverTargets(true);
  if (targetsByPid.size === 0 && groups.every((g) => !groupExists(g.pgid))) return;

  const signaled = new Map<number, LeftProcess>();
  const reapedByPid = new Map<number, SandboxReapedOrphan>();

  const matchesIdentity = async (entry: LeftProcess): Promise<boolean> => {
    if (entry.pid === 0 || entry.pid === process.pid) return false;
    if (entry.pid < 0) return groupExists(-entry.pid);
    if (entry.startTime !== undefined) {
      if (process.platform === "linux") {
        const stat = await procStatAsync(String(entry.pid));
        return stat !== undefined && stat.state !== "Z" && stat.startTime === entry.startTime;
      }
      const current = await bsdStartTimeAsync(entry.pid);
      return current !== undefined && current === entry.startTime;
    }
    return isPidAlive(entry.pid);
  };

  const recordReaped = (entry: LeftProcess): void => {
    const pid = entry.pid < 0 ? -entry.pid : entry.pid;
    if (!reapedByPid.has(pid)) {
      reapedByPid.set(pid, { pid, command: entry.command });
    }
  };

  for (const entry of targetsByPid.values()) {
    if (!(await matchesIdentity(entry))) continue;
    try {
      process.kill(entry.pid, "SIGTERM");
    } catch {
      continue;
    }
    signaled.set(entry.pid, entry);
    recordReaped(entry);
  }
  // Also signal tracked process groups with SIGTERM so any member spawned between discovery & kill gets SIGTERM.
  if (process.platform !== "win32") {
    for (const group of groups) {
      if (!groupExists(group.pgid)) continue;
      try {
        process.kill(-group.pgid, "SIGTERM");
      } catch {
        // Group already empty.
      }
    }
  }

  const stillAlive = async (entry: LeftProcess): Promise<boolean> => {
    if (!(await matchesIdentity(entry))) return false;
    return entry.pid < 0 ? groupExists(-entry.pid) : isPidAlive(entry.pid);
  };

  if (signaled.size > 0) {
    const deadline = Date.now() + 150;
    while (Date.now() < deadline) {
      let anyAlive = false;
      for (const entry of signaled.values()) {
        if (await stillAlive(entry)) {
          anyAlive = true;
          break;
        }
      }
      if (!anyAlive) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  // Escalation & re-scan loop: catches grandchildren forked during the SIGTERM grace window
  // AND ensures SIGKILL reaches every surviving group member or env-tagged setsid daemon.
  for (let round = 0; round < 5; round += 1) {
    const fresh = await discoverTargets(false);
    let killedAny = false;
    for (const [pid, entry] of fresh) {
      if (!signaled.has(pid)) {
        signaled.set(pid, entry);
      }
    }
    for (const entry of signaled.values()) {
      if (!(await stillAlive(entry))) continue;
      try {
        process.kill(entry.pid, "SIGKILL");
        killedAny = true;
        recordReaped(entry);
      } catch {
        // Already exited between check and signal.
      }
    }
    if (process.platform !== "win32") {
      for (const group of groups) {
        if (!groupExists(group.pgid)) continue;
        try {
          process.kill(-group.pgid, "SIGKILL");
          killedAny = true;
        } catch {
          // Group already gone.
        }
      }
    }
    if (!killedAny && fresh.size === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  const reaped = [...reapedByPid.values()];
  if (reaped.length > 0) sandboxReapedOrphans.set(sandbox, [...(sandboxReapedOrphans.get(sandbox) ?? []), ...reaped]);
}

/** The processes `sandbox.dispose()` reaped since the last call (the runtime records each as `shell.orphan_reaped`). */
export function takeSandboxReapedOrphans(sandbox: unknown): readonly SandboxReapedOrphan[] {
  if (sandbox === null || typeof sandbox !== "object") return [];
  const reaped = sandboxReapedOrphans.get(sandbox) ?? [];
  sandboxReapedOrphans.delete(sandbox);
  return reaped;
}

/**
 * The variable naming one command, set when the command's read-only paths are put back after it. Its process group is killed
 * when its first process exits; a process it started in a session of its own (`setsid`) leaves that group but keeps this
 * variable, and {@link endSandboxCommandProcesses} finds it by it. On Linux {@link withSandboxCommandReaper} ends every process
 * the command started, or the run says it could not.
 */
export const SANDBOX_COMMAND_TOKEN_ENV = "_OMEGA_SBX_CMD_ID";

/** A fresh token for one command's {@link SANDBOX_COMMAND_TOKEN_ENV}. */
export function newSandboxCommandToken(): string {
  return randomBytes(12).toString("hex");
}

/** Supervised commands by token: `true` once the supervisor ended by a signal, before it could confirm that everything had ended. */
const supervisedCommands = new Map<string, boolean>();

/**
 * Kills (SIGKILL) every live process carrying this command's token, again until none is left or a bounded number of rounds pass.
 * Resolves `false` when the command ran under {@link SANDBOX_COMMAND_REAPER_SCRIPT} and that supervisor did not confirm that
 * everything the command started had ended (it was killed, or killed itself, first); `true` otherwise.
 */
export async function endSandboxCommandProcesses(token: string): Promise<boolean> {
  const unconfirmed = supervisedCommands.get(token) === true;
  supervisedCommands.delete(token);
  for (let round = 0; round < 5; round += 1) {
    const members = await tokenMembersAsync(token, SANDBOX_COMMAND_TOKEN_ENV);
    if (members.length === 0) break;
    for (const member of members) {
      try {
        process.kill(member.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !unconfirmed;
}

/**
 * Linux: the command run under a small `python3` that is its child subreaper (`PR_SET_CHILD_SUBREAPER`). Whatever a process the
 * command leaves behind does (a session of its own, a cleared environment, a double fork), it is re-parented to this one, which
 * kills every process left once the command has exited, then exits as the command did (`128 + n` for signal n). On SIGTERM (the
 * sandbox's timeout or cancel, sent to the whole group) the command keeps its grace for a second, then everything is killed.
 *
 * Its first argument is `scope` when the command is the Landlock activator itself (which sets no-new-privs anyway): with Landlock
 * ABI 6+ this process then enters a domain holding only the signal scope, and the command a domain nested in it, so the command
 * cannot signal this process, and `kill(-1, SIGKILL)` from it reaches exactly the processes the command started, all at once, so
 * a fork chain cannot outrun it. It is used only once a process forked outside the domain is seen to be out of its reach.
 * Otherwise the children are killed one by one, and a chain that keeps forking can outlast that; after two seconds this process
 * kills itself, as it does on any error once the command runs. It ends by a signal only then, or when something else killed
 * it: either way the run raises a violation ({@link sandboxCommandSupervision}).
 */
export const SANDBOX_COMMAND_REAPER_SCRIPT = [
  "import ctypes, os, signal, struct, sys, time",
  "libc = ctypes.CDLL(None, use_errno=True)",
  "if libc.prctl(36, 1, 0, 0, 0) != 0:",
  "    sys.stderr.write('omega-sandbox: cannot become the command subreaper\\n')",
  "    sys.exit(126)",
  "me = os.getpid()",
  "def domain():",
  "    attr = struct.pack('<QQQ', 0, 0, 2)",
  "    fd = libc.syscall(444, ctypes.c_char_p(attr), len(attr), 0)",
  "    if fd < 0:",
  "        return False",
  "    try:",
  "        return libc.prctl(38, 1, 0, 0, 0) == 0 and libc.syscall(446, fd, 0) == 0",
  "    finally:",
  "        os.close(fd)",
  "def scoped():",
  "    if sys.argv[1] != 'scope' or libc.syscall(444, 0, 0, 1) < 6:",
  "        return False",
  "    r, w = os.pipe()",
  "    outside = os.fork()",
  "    if outside == 0:",
  "        os.close(w)",
  "        os.read(r, 1)",
  "        os._exit(0)",
  "    os.close(r)",
  "    try:",
  "        if not domain():",
  "            return False",
  "        os.kill(outside, 0)",
  "        return False",
  "    except PermissionError:",
  "        return True",
  "    finally:",
  "        os.close(w)",
  "        os.waitpid(outside, 0)",
  "scope = scoped()",
  "def children():",
  "    found = []",
  "    for entry in os.listdir('/proc'):",
  "        try:",
  "            with open(f'/proc/{entry}/stat') as stat:",
  "                if int(stat.read().rsplit(')', 1)[1].split()[1]) == me:",
  "                    found.append(int(entry))",
  "        except (OSError, ValueError, IndexError):",
  "            pass",
  "    return found",
  "def end():",
  "    deadline = time.monotonic() + 2",
  "    while True:",
  "        for pid in [-1] if scope else children():",
  "            try:",
  "                os.kill(pid, signal.SIGKILL)",
  "            except OSError:",
  "                pass",
  "        try:",
  "            while os.waitpid(-1, os.WNOHANG)[0] > 0:",
  "                pass",
  "        except ChildProcessError:",
  "            return",
  "        if time.monotonic() > deadline:",
  "            os.kill(me, signal.SIGKILL)",
  "        time.sleep(0.01)",
  "def stop(*_):",
  "    end()",
  "    os._exit(143)",
  "signal.signal(signal.SIGALRM, stop)",
  "signal.signal(signal.SIGTERM, lambda *_: signal.setitimer(signal.ITIMER_REAL, 1.0))",
  "pid = os.fork()",
  "if pid == 0:",
  "    try:",
  "        if scope and not domain():",
  "            os._exit(126)",
  "        os.execvp(sys.argv[2], sys.argv[2:])",
  "    except OSError as error:",
  "        sys.stderr.write(f'{sys.argv[2]}: {error.strerror}\\n')",
  "        os._exit(127)",
  "sys.excepthook = lambda *_: os.kill(me, signal.SIGKILL)",
  "status = os.waitpid(pid, 0)[1]",
  "signal.setitimer(signal.ITIMER_REAL, 0)",
  "end()",
  "sys.exit(128 + os.WTERMSIG(status) if os.WIFSIGNALED(status) else os.WEXITSTATUS(status))",
].join("\n");

/**
 * The command under {@link SANDBOX_COMMAND_REAPER_SCRIPT} when it has a command token (its read-only paths are put back after
 * it) on Linux with `python3`; otherwise as it is, and the process group and the token are what end its processes.
 */
export function withSandboxCommandReaper<T extends { readonly command: string; readonly args: readonly string[] }>(confined: T, commandToken: string | undefined): T {
  const python = commandToken !== undefined && process.platform === "linux" ? linuxPython3Path() : undefined;
  if (python === undefined) return confined;
  const scope = confined.args[2] === "-c" && confined.args[3] === LINUX_LANDLOCK_EXEC_SCRIPT ? "scope" : "-";
  return { ...confined, command: python, args: [...LINUX_LANDLOCK_PYTHON_FLAGS, "-c", SANDBOX_COMMAND_REAPER_SCRIPT, scope, confined.command, ...confined.args] };
}

/**
 * The spawn options for a command {@link withSandboxCommandReaper} wrapped: after SIGTERM the group gets SIGKILL only after 5 s,
 * time for the supervisor's own grace and sweep, and the way the supervisor ended is recorded for
 * {@link endSandboxCommandProcesses}. Nothing for any other command.
 */
export function sandboxCommandSupervision(
  confined: { readonly args: readonly string[] },
  commandToken: string | undefined
): { readonly killGraceMs?: number; readonly onExit?: (signal: NodeJS.Signals | null) => void } {
  if (commandToken === undefined || confined.args[3] !== SANDBOX_COMMAND_REAPER_SCRIPT) return {};
  supervisedCommands.set(commandToken, false);
  return { killGraceMs: 5_000, onExit: (signal) => { if (signal !== null) supervisedCommands.set(commandToken, true); } };
}
