/**
 * tool-call-ancestry — whether this process runs under an Omega tool call (lead ruling on L02-F01b open question 2).
 *
 * `omega permissions trust-directory` refuses to run under one, so a model cannot trust the directory it was told to
 * distrust: not through a shell tool, and not through a pseudo-terminal (`script`) that gives the command the terminal
 * its other check asks for. Three signals, any one refuses (the third: the parent chain cannot be read on Unix):
 *
 * - the environment marker {@link OMEGA_TOOL_CALL_ENV}, which Omega's local tool sandboxes set on every command they run
 *   (chat, its background lanes, `omega web`, `omega code-worker`, the tool forge: {@link omegaToolCallEnv});
 * - a process above this one, pid 1 included, that is Omega (`omega`, or Node running the CLI's entry file or its launcher) or a
 *   process sandbox (`bwrap`, `firejail`, `nsjail`), found by walking the parent chain ({@link processAncestry}). Omega's launcher waiting on the Omega it restarted for a proxy names itself `omega-launcher`, and is neither.
 *
 * NOT A SECURITY BOUNDARY. This stops a model-initiated or accidental change. Code that already runs with your shell
 * rights, as a trusted session's commands do, can double-fork so Omega is no longer its ancestor, unset the variable,
 * or edit the trust files directly. The trust log is hash-chained and keyed: an edit made without the key breaks the
 * chain and every directory then runs reduced, but the key is a file your account can read, so the log is
 * tamper-evident, not tamper-proof. On Windows no process table is read, so only the marker is checked.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** Set on every command an Omega local tool sandbox runs; the value names the surface (`omega chat`, `omega web`, ...). */
export const OMEGA_TOOL_CALL_ENV = "OMEGA_TOOL_CALL";

/** The marker a surface's sandbox policy adds to its `env`; the value is one of {@link OMEGA_TOOL_CALL_SURFACES}. */
export function omegaToolCallEnv(surface: OmegaToolCallSurface): Readonly<Record<string, string>> {
  return { [OMEGA_TOOL_CALL_ENV]: surface };
}

/** One process in a parent chain. */
export interface ProcessEntry {
  readonly pid: number;
  readonly ppid: number;
  /** The command line, as `ps -o command=` prints it (arguments joined by spaces). */
  readonly command: string;
}

/** Reads one process from `/proc` (Linux) or `ps` (macOS and other Unix); `undefined` when it cannot be read. */
export function readProcessEntry(pid: number): ProcessEntry | undefined {
  try {
    const procStat = `/proc/${pid}/stat`;
    if (existsSync(procStat)) {
      const stat = readFileSync(procStat, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      const command = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter((part) => part.length > 0).join(" ");
      return Number.isInteger(ppid) ? { pid, ppid, command } : undefined;
    }
    const line = execFileSync("ps", ["-o", "ppid=", "-o", "command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const match = /^(\d+)\s+([\s\S]*)$/.exec(line);
    return match === null ? undefined : { pid, ppid: Number(match[1]), command: match[2] ?? "" };
  } catch {
    return undefined;
  }
}

/**
 * The processes above `pid`, parent first, up to the first one that cannot be read, pid 1 included (in a container
 * Omega can be pid 1). `undefined` when even the parent cannot be read, on a Unix host: the caller cannot tell what
 * started it. `[]` on Windows, which has no process table here.
 */
export function processAncestry(
  pid: number = process.pid,
  read: (pid: number) => ProcessEntry | undefined = readProcessEntry,
  platform: NodeJS.Platform = process.platform
): readonly ProcessEntry[] | undefined {
  if (platform === "win32") return [];
  const self = read(pid);
  if (self === undefined) return undefined;
  const chain: ProcessEntry[] = [];
  let next = self.ppid;
  for (let depth = 0; depth < 64 && next >= 1; depth += 1) {
    const entry = read(next);
    if (entry === undefined) break;
    chain.push(entry);
    next = entry.ppid;
  }
  return chain;
}

const OMEGA_ENTRY = /(?:^|\/)(?:omega(?:\.m?js)?|omega-launch\.cjs|packages\/cli\/(?:dist|src)\/(?:index|cli-main)\.[cm]?[jt]s|@omega\/cli\/dist\/(?:index|cli-main)\.[cm]?js)$/;
const INTERPRETER = /^(?:node|nodejs|tsx|bun)(?:\d+(?:\.\d+)*)?$/;
const SANDBOX_PROGRAMS: ReadonlySet<string> = new Set(["bwrap", "firejail", "nsjail"]);

/** Interpreter options that take a value (`node --import tsx script.js`), skipped to find the script. */
const OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set(["--import", "-r", "--require", "--loader", "--experimental-loader", "--conditions", "-C", "--env-file"]);

/**
 * What an ancestor is, or `undefined`: `omega` when its program is `omega`, or an interpreter (`node`, `tsx`, `bun`)
 * whose script is the Omega CLI (`omega`, or the CLI's entry file); `sandbox` when its program is a process sandbox.
 * Only the program and the script count, never a later word, so `npm exec omega ...` (whose script is npm) and a
 * prompt that mentions omega do not.
 */
export function classifyAncestor(command: string): "omega" | "sandbox" | undefined {
  const words = command.trim().split(/\s+/);
  const first = words[0] ?? "";
  const program = path.basename(first);
  if (SANDBOX_PROGRAMS.has(program)) return "sandbox";
  if (program === "omega" || OMEGA_ENTRY.test(first)) return "omega";
  if (!INTERPRETER.test(program)) return undefined;
  const script = interpreterScript(words);
  return script !== undefined && OMEGA_ENTRY.test(script) ? "omega" : undefined;
}

/**
 * The script an interpreter's command line runs: its first word that is neither an option nor an option's value. A bare
 * number after another `--option` is that option's value (`node --max-old-space-size 4096 <script>`).
 */
function interpreterScript(words: readonly string[]): string | undefined {
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index] ?? "";
    if (OPTIONS_WITH_VALUE.has(word)) {
      index += 1;
      continue;
    }
    const previous = words[index - 1] ?? "";
    if (/^\d+$/.test(word) && previous.startsWith("--") && !previous.includes("=")) continue;
    if (!word.startsWith("-")) return word;
  }
  return undefined;
}

/**
 * How a refusal names an ancestor: the base name of its program, and of an interpreter's script, never an argument
 * (`node index.js`, `omega`, `bwrap`). A command line can carry a credential (`omega code-worker chat --api-key <key>`,
 * `bwrap --setenv NAME VALUE`), and the refusal is printed where a model reads it, as a tool's result.
 */
export function ancestorLabel(command: string): string {
  const words = command.trim().split(/\s+/);
  const program = path.basename(words[0] ?? "");
  const script = INTERPRETER.test(program) ? interpreterScript(words) : undefined;
  return script === undefined ? program : `${program} ${path.basename(script)}`;
}

/** Why this process counts as running under an Omega tool call, or `undefined` when it does not. */
export function omegaToolCallContext(
  env: NodeJS.ProcessEnv,
  ancestry: readonly ProcessEntry[] | undefined
): string | undefined {
  const marker = env[OMEGA_TOOL_CALL_ENV];
  if (marker !== undefined && marker.length > 0) return `${OMEGA_TOOL_CALL_ENV}${OMEGA_TOOL_CALL_SURFACES.has(marker) ? `=${marker}` : ""} is set, which Omega sets on the commands its tools run`;
  if (ancestry === undefined) return "the processes that started it cannot be read, so it cannot rule out an Omega tool call";
  for (const entry of ancestry) {
    const kind = classifyAncestor(entry.command);
    if (kind !== undefined) return `${kind === "omega" ? "an Omega process" : "a process sandbox"} started it (pid ${entry.pid}: ${ancestorLabel(entry.command)})`;
  }
  return undefined;
}

/** The surfaces whose sandboxes set {@link OMEGA_TOOL_CALL_ENV}, and so the only values a refusal prints. */
export const OMEGA_TOOL_CALL_SURFACES: ReadonlySet<string> = new Set(["omega chat", "omega chat --forge-tools", "omega web", "omega code-worker"]);

/** A value {@link omegaToolCallEnv} sets. Any other value (set by hand, or by a script) is named only as "set". */
export type OmegaToolCallSurface = "omega chat" | "omega chat --forge-tools" | "omega web" | "omega code-worker";
