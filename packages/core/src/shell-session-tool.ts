/**
 * shell-session-tool.ts: the baseline `shell` tool with a session. The working directory and the exported
 * variables a command leaves behind carry to the next call of the same run.
 *
 * Nothing here starts a process. Every call is still one `context.sandbox.run` of `bash -c <line>`, so the sandbox's
 * line guard, denylist, allowlist and approval, the tool's approval policy and the grant check all judge each line
 * as they judge the plain `shell`. The session is emulated: a short probe is appended to the line, it prints the
 * final directory and the exported variables after a random marker, and the tool strips that block from the output
 * and keeps what it read for the next call (as `SandboxRunCommand.cwd` and `.env`). The first line of a run that
 * passes the grant check is preceded by one probe alone, run from the sandbox root, which reads the shell's own root
 * directory and the variables it starts with; a failed one is not tried again until `restart`.
 */
import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { createBaselineBashTools, type BaselineBashToolOptions } from "./baseline-bash-tools.js";
import { resolveShellForTarget, shellExecutableForSandbox, shellResolutionTarget, type ResolvedShell } from "./shell-resolution.js";
import { declaredField } from "./declared-field.js";
import { ownOptions } from "./own-options.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import { isSensitiveSecretFieldName } from "./secret-redaction.js";
import type { JsonObject, JsonValue, Sandbox, SandboxCommandResult, SandboxRunCommand, ToolDefinition, ToolExecutionContext } from "./types.js";

/** The bounds of a shell session, as constants. The options below default to and are limited by these. */
export const SHELL_SESSION_LIMITS = Object.freeze({
  /** Default and ceiling of `maxTimeoutMs`, and its floor. */
  defaultMaxTimeoutMs: 600_000,
  minMaxTimeoutMs: 1_000,
  maxMaxTimeoutMs: 3_600_000,
  /** Default and ceiling of `maxEnvVars`. */
  defaultMaxEnvVars: 64,
  maxMaxEnvVars: 256,
  /** Default and ceiling of `maxEnvValueChars`. */
  defaultMaxEnvValueChars: 4_096,
  maxMaxEnvValueChars: 65_536,
  /** Default and ceiling of `maxSessions`. */
  defaultMaxSessions: 256,
  maxMaxSessions: 10_000,
  /** The most bytes of probe output read after a command; a longer block is not read. */
  probeMaxBytes: 256 * 1_024,
  /** The longest variable name that carries. */
  envNameMaxChars: 128
});

/** Why a shell session call or option was refused. The message does not hold the value that was refused. */
export class ShellSessionError extends Error {
  /** `invalid_option` for a bad factory option, `invalid_input` for a bad tool input. */
  readonly code: "invalid_option" | "invalid_input";

  constructor(code: "invalid_option" | "invalid_input", message: string) {
    super(message);
    this.name = "ShellSessionError";
    this.code = code;
  }
}

/** The options of {@link createShellSessionTool}. Only own properties are read. */
export interface ShellSessionToolOptions
  extends Pick<
    BaselineBashToolOptions,
    "cwd" | "loginShell" | "shell" | "shellApproval" | "permissionController" | "permissionEnforcement" | "maxOutputChars" | "defaultTimeoutMs"
  > {
  /** The most a call's `timeoutMs` may ask for, in ms (default 600000, integer 1000..3600000). */
  readonly maxTimeoutMs?: number;
  /** Carry exported variables between calls (default true). */
  readonly carryEnv?: boolean;
  /** Carry the working directory between calls (default true). */
  readonly carryCwd?: boolean;
  /** The most variables that carry (default 64, integer 0..256); more are counted in `envDropped`. */
  readonly maxEnvVars?: number;
  /** The longest value that carries, in characters (default 4096, integer 1..65536); a longer one is dropped. */
  readonly maxEnvValueChars?: number;
  /** The most sessions kept at once (default 256, integer 1..10000); the least recently used is evicted. */
  readonly maxSessions?: number;
}

/** The `session` field of a result: counts and the working directory. It holds no variable name or value. */
export interface ShellSessionState {
  /** The working directory the next call starts in, relative to the sandbox root. */
  readonly cwd: string;
  /** How many variables carry to the next call. */
  readonly envCarried: number;
  /** Whether this call changed the session. False when the command exited early, timed out or left no readable probe, or when the run's first probe could not be read. */
  readonly updated: boolean;
  /** True when the command ended outside the sandbox root; the working directory was left as it was. */
  readonly cwdRefused?: true;
  /** How many variables did not carry because of `maxEnvVars` or `maxEnvValueChars`. */
  readonly envDropped?: number;
}

/** What {@link createShellSessionTool} returns. */
export interface ShellSessionToolkit {
  /** The `shell` tool with a session: same name, approval, grant check and output handling as the baseline `shell`. */
  readonly tool: ToolDefinition;
  /** Closes a run's session when the run ends. Register it in the runtime's `middleware`. */
  readonly middleware: RuntimeMiddleware;
  /** Discards the session of `runId`; true when there was one. */
  close(runId: string): boolean;
  /** How many sessions are open. */
  readonly size: number;
}

const BLOCKED_NAMES: ReadonlySet<string> = new Set([
  "PATH", "HOME", "PWD", "OLDPWD", "SHLVL", "_", "IFS", "ENV", "BASH_ENV", "CDPATH", "GLOBIGNORE", "SHELLOPTS", "BASHOPTS", "PS4",
  "PROMPT_COMMAND", "__proto__"
]);
const BLOCKED_PREFIXES: readonly string[] = ["BASH_FUNC_", "LD_", "DYLD_"];
const ALLOWLIST_REFUSAL = "Sandbox command is not in commandAllowlist";
const BASELINE_TIMEOUT_MS = 30_000;
const DECLARE_PREFIX = "declare -";
const EXPORT_PREFIX = "export ";
/** The most flag letters read after `declare -` (bash prints a few, such as `x`, `rx`, `ix`). */
const MAX_DECLARE_FLAGS = 8;
/** How the sandbox's bounded capture marks the bytes it dropped (`sandbox-output-capture.ts`). */
const OMISSION_PREFIX = "\n[omega sandbox: ";

interface Session {
  cwd: string;
  /** Whether the first probe of the run was tried; a failed one is not tried again until `restart`. */
  baselineTried: boolean;
  /** The sandbox root as the shell sees it (`pwd -P` from "."), from the first probe; undefined until it has been read. */
  shellRoot: string | undefined;
  /** name -> sha256 of the value, from the first probe of the run; undefined until it has run. */
  baseline: Map<string, string> | undefined;
  /** name -> value of the variables that carry now. */
  carried: Map<string, string>;
  /** The sandbox refused the probe; this session runs lines as the plain `shell` does. */
  probeRefused: boolean;
  chain: Promise<unknown>;
}

interface ProbeRead {
  readonly cwd: string;
  /** Every readable exported name with its value. */
  readonly env: Map<string, string>;
}

/**
 * The `shell` tool with a session, and the middleware that closes it when a run ends. Each call is one
 * `sandbox.run`; the directory and variables a command leaves behind are read back by a probe appended to the line
 * and passed to the next call. Calls of one run run one after the other. See {@link ShellSessionToolOptions}.
 */
export function createShellSessionTool(options: ShellSessionToolOptions = {}): ShellSessionToolkit {
  const own = ownOptions(options, "createShellSessionTool options");
  const bool = (name: keyof ShellSessionToolOptions): boolean | undefined => {
    const value: unknown = own[name];
    if (value === undefined) return undefined;
    if (typeof value !== "boolean") throw new TypeError(`createShellSessionTool: ${name} must be true or false.`);
    return value;
  };
  const integer = (name: keyof ShellSessionToolOptions, min: number, max: number): number | undefined => {
    const value: unknown = own[name];
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      throw new ShellSessionError("invalid_option", `Invalid option ${name}: out of range.`);
    }
    return value;
  };

  const maxTimeoutMs = integer("maxTimeoutMs", SHELL_SESSION_LIMITS.minMaxTimeoutMs, SHELL_SESSION_LIMITS.maxMaxTimeoutMs) ?? SHELL_SESSION_LIMITS.defaultMaxTimeoutMs;
  const carryEnv = bool("carryEnv") ?? true;
  const carryCwd = bool("carryCwd") ?? true;
  const maxEnvVars = integer("maxEnvVars", 0, SHELL_SESSION_LIMITS.maxMaxEnvVars) ?? SHELL_SESSION_LIMITS.defaultMaxEnvVars;
  const maxEnvValueChars = integer("maxEnvValueChars", 1, SHELL_SESSION_LIMITS.maxMaxEnvValueChars) ?? SHELL_SESSION_LIMITS.defaultMaxEnvValueChars;
  const maxSessions = integer("maxSessions", 1, SHELL_SESSION_LIMITS.maxMaxSessions) ?? SHELL_SESSION_LIMITS.defaultMaxSessions;

  const loginShell = bool("loginShell");
  const configuredShell = own.shell as ResolvedShell | undefined;
  const resolveConfiguredShell = (target: "local" | "sandbox"): ResolvedShell => configuredShell ?? resolveShellForTarget({}, target);
  const maxOutputChars = integer("maxOutputChars", 1_000, 1_000_000);
  const defaultTimeoutMs = integer("defaultTimeoutMs", 1, maxTimeoutMs);
  const cwdOption: unknown = own.cwd;
  if (cwdOption !== undefined && (typeof cwdOption !== "string" || cwdOption.length === 0)) {
    throw new ShellSessionError("invalid_option", "Invalid option cwd: expected a non-empty path.");
  }
  const baseCwd = typeof cwdOption === "string" ? cwdOption : ".";
  const bashFlag = loginShell === false ? "-c" : "-lc";

  const shellOptions: BaselineBashToolOptions = {
    ...(typeof cwdOption === "string" ? { cwd: cwdOption } : {}),
    ...(loginShell !== undefined ? { loginShell } : {}),
    ...(configuredShell !== undefined ? { shell: configuredShell } : {}),
    ...(own.shellApproval !== undefined ? { shellApproval: own.shellApproval } : {}),
    ...(own.permissionController !== undefined ? { permissionController: own.permissionController } : {}),
    ...(own.permissionEnforcement !== undefined ? { permissionEnforcement: own.permissionEnforcement } : {}),
    ...(maxOutputChars !== undefined ? { maxOutputChars } : {}),
    ...(defaultTimeoutMs !== undefined ? { defaultTimeoutMs } : {}),
    allowNetwork: false
  };
  const baseShell = createBaselineBashTools(shellOptions).find((tool) => tool.name === "shell");
  if (baseShell === undefined) throw new ShellSessionError("invalid_option", "The baseline shell tool is unavailable.");

  const sessions = new Map<string, Session>();
  const wantsProbe = carryEnv || carryCwd;

  const touch = (runId: string): Session => {
    const existing = sessions.get(runId);
    if (existing !== undefined) {
      sessions.delete(runId); // most recently used last
      sessions.set(runId, existing);
      return existing;
    }
    while (sessions.size >= maxSessions) {
      const oldest = sessions.keys().next();
      if (oldest.done === true) break;
      sessions.delete(oldest.value);
    }
    const created: Session = { cwd: baseCwd, baselineTried: false, shellRoot: undefined, baseline: undefined, carried: new Map(), probeRefused: false, chain: Promise.resolve() };
    sessions.set(runId, created);
    return created;
  };

  const inputSchema: JsonObject = {
    type: "object",
    properties: {
      ...((baseShell.inputSchema.properties ?? {}) as JsonObject),
      restart: { type: "boolean", description: "Reset the working directory and variables to the start of the run. With no command, only the reset happens." }
    },
    additionalProperties: false
  };

  const execute = async (input: JsonObject, context: ToolExecutionContext): Promise<JsonValue> => {
    const restart = declaredField(input, "restart");
    if (restart !== undefined && typeof restart !== "boolean") throw new ShellSessionError("invalid_input", "Input restart must be true or false.");
    const timeout = declaredField(input, "timeoutMs");
    if (timeout !== undefined && (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 1 || timeout > maxTimeoutMs)) {
      throw new ShellSessionError("invalid_input", "Input timeoutMs is out of range.");
    }
    const command = declaredField(input, "command");
    if (command !== undefined && typeof command !== "string") throw new ShellSessionError("invalid_input", "Input command must be a string.");
    if (restart !== true && (command === undefined || command.length === 0)) throw new ShellSessionError("invalid_input", "Input command is required.");

    const session = touch(context.runId);
    const turn = session.chain.then(
      () => runCall(session, input, context, restart === true, command),
      () => runCall(session, input, context, restart === true, command)
    );
    session.chain = turn.catch(() => undefined);
    return turn;
  };

  const runCall = async (session: Session, input: JsonObject, context: ToolExecutionContext, restart: boolean, command: string | undefined): Promise<JsonValue> => {
    if (restart) {
      session.cwd = baseCwd;
      session.baselineTried = false;
      session.shellRoot = undefined;
      session.baseline = undefined;
      session.carried = new Map();
      session.probeRefused = false;
      if (command === undefined || command.length === 0) return { restarted: true };
    }
    const sandbox = context.sandbox;
    const target = shellResolutionTarget(sandbox);
    const shellExecutable = shellExecutableForSandbox(resolveConfiguredShell(target), target);
    const explicitCwd = declaredField(input, "cwd");
    const callCwd = typeof explicitCwd === "string" && explicitCwd.length > 0 ? explicitCwd : session.cwd;
    const probing = (): boolean => wantsProbe && !session.probeRefused;

    let read: ProbeRead | undefined;
    const marker = `__OMEGA_SESSION_${randomUUID().replaceAll("-", "")}`;
    const runPlain = (cmd: SandboxRunCommand): Promise<SandboxCommandResult> => sandbox.run(withCarriedEnv(cmd, session));
    const run = async (cmd: SandboxRunCommand): Promise<SandboxCommandResult> => {
      const line = cmd.args?.[1];
      if (cmd.command !== shellExecutable || cmd.args?.length !== 2 || typeof line !== "string" || !probing()) return runPlain(cmd);
      const shellPath = cmd.args[0] as string;
      // Here the grant check has passed: the first probe runs only for a line that is about to run.
      if (!session.baselineTried) {
        const started = Date.now();
        await readBaseline(session, sandbox, cmd, shellExecutable);
        // The line's timeout was set from the run's deadline before the probe ran: take the probe's time out of it.
        const timeoutMs = cmd.timeoutMs;
        if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) cmd = { ...cmd, timeoutMs: Math.max(1, timeoutMs - (Date.now() - started)) };
      }
      if (!probing()) return runPlain(cmd);
      const probed: SandboxRunCommand = { ...cmd, args: [shellPath, probeScript(line, marker, carryEnv)] };
      let result: SandboxCommandResult;
      try {
        result = await runPlain(probed);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith(ALLOWLIST_REFUSAL)) {
          // The guard refused before anything ran: run the line as the plain shell would, and stop probing this run.
          session.probeRefused = true;
          return runPlain(cmd);
        }
        stripFromError(error, marker);
        throw error;
      }
      const split = splitProbe(result, marker);
      read = split.read;
      return split.result;
    };

    const proxied = new Proxy(sandbox, {
      get(target, property): unknown {
        if (property === "run") return run;
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      }
    }) as Sandbox;

    const result = await baseShell.execute({ ...input, cwd: callCwd }, { ...context, sandbox: proxied });

    let updated = false;
    let cwdRefused = false;
    let envDropped = 0;
    if (read !== undefined && (session.shellRoot !== undefined || session.baseline !== undefined)) {
      updated = true;
      if (carryCwd && !(typeof explicitCwd === "string" && explicitCwd.length > 0)) {
        const next = relativeCwd(session.shellRoot, read.cwd);
        if (next === "refused") cwdRefused = true;
        else if (next !== undefined) session.cwd = next;
      }
      if (carryEnv && session.baseline !== undefined) {
        const carried = new Map<string, string>();
        for (const name of [...read.env.keys()].sort()) {
          if (!carriesName(name)) continue;
          const value = read.env.get(name) as string;
          if (session.baseline.get(name) === digest(value)) continue;
          if (value.length > maxEnvValueChars || carried.size >= maxEnvVars) { envDropped += 1; continue; }
          carried.set(name, value);
        }
        session.carried = carried;
      }
    }
    const state: ShellSessionState = {
      cwd: session.cwd,
      envCarried: session.carried.size,
      updated,
      ...(cwdRefused ? { cwdRefused: true as const } : {}),
      ...(envDropped > 0 ? { envDropped } : {})
    };
    if (result === null || typeof result !== "object" || Array.isArray(result)) return result;
    return { ...result, session: { ...state } };
  };

  /**
   * Runs the probe alone once, from the sandbox root, and keeps the root as the shell sees it and the names and
   * digests of what the shell starts with. Tried once per run (until `restart`), whatever its outcome; its timeout is
   * at most the line's own, which already holds the run's deadline.
   */
  const readBaseline = async (
    session: Session,
    sandbox: Sandbox,
    line: SandboxRunCommand,
    shellExecutable: string,
  ): Promise<void> => {
    session.baselineTried = true;
    const marker = `__OMEGA_SESSION_${randomUUID().replaceAll("-", "")}`;
    const lineTimeout = line.timeoutMs;
    const timeoutMs = typeof lineTimeout === "number" && lineTimeout > 0 ? Math.min(BASELINE_TIMEOUT_MS, maxTimeoutMs, lineTimeout) : Math.min(BASELINE_TIMEOUT_MS, maxTimeoutMs);
    try {
      const cmd: SandboxRunCommand = {
        command: shellExecutable,
        args: [bashFlag, probeScript("", marker, carryEnv)],
        cwd: ".",
        timeoutMs,
        ...(line.signal !== undefined ? { signal: line.signal } : {})
      };
      const result = await sandbox.run(cmd);
      const read = splitProbe(result, marker).read;
      if (read !== undefined) {
        session.shellRoot = read.cwd;
        if (carryEnv) session.baseline = new Map([...read.env].map(([name, value]) => [name, digest(value)]));
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith(ALLOWLIST_REFUSAL)) session.probeRefused = true;
    }
  };

  const tool: ToolDefinition = { ...baseShell, inputSchema, execute };
  const middleware: RuntimeMiddleware = {
    name: "shell-session",
    afterAgent: ({ context }) => {
      sessions.delete(context.runId);
    }
  };
  return {
    tool,
    middleware,
    close: (runId: string): boolean => sessions.delete(runId),
    get size(): number {
      return sessions.size;
    }
  };
}

function withCarriedEnv(cmd: SandboxRunCommand, session: Session): SandboxRunCommand {
  if (session.carried.size === 0) return cmd;
  const env: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [name, value] of Object.entries(cmd.env ?? {})) env[name] = value;
  for (const [name, value] of session.carried) env[name] = value;
  return { ...cmd, env };
}

/** The line, then (outside its control) the status kept, a marker, the directory and the exports, and the line's exit status. */
function probeScript(line: string, marker: string, withEnv: boolean): string {
  const lines = [];
  if (line.length > 0) lines.push(line);
  lines.push("__omega_status=$?", `echo ${marker}_BEGIN`, "pwd -P");
  if (withEnv) lines.push("export -p");
  lines.push(`echo ${marker}_END`, 'exit "$__omega_status"');
  return lines.join("\n");
}

/** Removes the probe block from a result's output and reads it when it is whole. */
function splitProbe(result: SandboxCommandResult, marker: string): { result: SandboxCommandResult; read: ProbeRead | undefined } {
  const begin = `${marker}_BEGIN`;
  const index = result.stdout.lastIndexOf(begin);
  if (index === -1) {
    // The sandbox dropped the middle of the output and BEGIN with it, but the tail can still hold the end of the
    // block (exported values and END): keep the output up to the sandbox's omission line and drop the tail. The
    // first omission line is taken, so a value in the tail that looks like one cannot move the cut past the real one.
    const end = result.stdout.lastIndexOf(`${marker}_END`);
    if (end === -1) return { result, read: undefined };
    const omission = result.stdout.indexOf(OMISSION_PREFIX);
    if (omission === -1 || omission > end) return { result: cutStdout(result, 0), read: undefined };
    const omissionEnd = result.stdout.indexOf("]\n", omission);
    const cut = omissionEnd === -1 || omissionEnd > end ? omission : omissionEnd + 2;
    return { result: cutStdout(result, cut), read: undefined };
  }
  const block = result.stdout.slice(index);
  const stripped = cutStdout(result, index);
  const whole = result.timedOut !== true && result.cancelled !== true && result.truncated !== true;
  if (!whole || Buffer.byteLength(block, "utf8") > SHELL_SESSION_LIMITS.probeMaxBytes) return { result: stripped, read: undefined };
  return { result: stripped, read: parseProbe(block, marker) };
}

/** The result with its stdout cut at `at`, and the dropped bytes taken off `stdoutTotalBytes`. */
function cutStdout(result: SandboxCommandResult, at: number): SandboxCommandResult {
  const dropped = result.stdout.slice(at);
  return {
    ...result,
    stdout: result.stdout.slice(0, at),
    ...(result.stdoutTotalBytes !== undefined ? { stdoutTotalBytes: Math.max(0, result.stdoutTotalBytes - Buffer.byteLength(dropped, "utf8")) } : {})
  };
}

/** An error that carries a result keeps no probe block in it either. */
function stripFromError(error: unknown, marker: string): void {
  if (error === null || typeof error !== "object") return;
  const held: unknown = (error as { result?: unknown }).result;
  if (held === null || typeof held !== "object" || typeof (held as { stdout?: unknown }).stdout !== "string") return;
  try {
    Object.defineProperty(error, "result", { value: splitProbe(held as SandboxCommandResult, marker).result, configurable: true, writable: true, enumerable: false });
  } catch {
    // A frozen error cannot be edited; the probe block stays where the sandbox put it.
  }
}

/** Reads `BEGIN\n<cwd>\n<export -p>END\n`; undefined when anything is not as the probe prints it. */
function parseProbe(block: string, marker: string): ProbeRead | undefined {
  const begin = `${marker}_BEGIN\n`;
  const end = `${marker}_END\n`;
  if (!block.startsWith(begin) || !block.endsWith(end)) return undefined;
  const body = block.slice(begin.length, block.length - end.length);
  const newline = body.indexOf("\n");
  if (newline <= 0) return undefined;
  const cwd = body.slice(0, newline);
  const env = parseExports(body.slice(newline + 1));
  return env === undefined ? undefined : { cwd, env };
}

/**
 * Reads the output of `export -p`. Bash prints `declare -x NAME="value"`; zsh prints portable
 * assignments such as `export NAME='value'` (and may print exported arrays, which are skipped).
 * Undefined means the probe was not wholly readable. Entries it cannot safely carry are skipped.
 */
function parseExports(text: string): Map<string, string> | undefined {
  const env = new Map<string, string>();
  let position = 0;
  while (position < text.length) {
    if (text.startsWith(EXPORT_PREFIX, position)) {
      const lineEnd = text.indexOf("\n", position);
      if (lineEnd === -1) return undefined;
      const parsed = parsePortableExport(text.slice(position, lineEnd));
      if (parsed !== undefined && validName(parsed.name)) env.set(parsed.name, parsed.value);
      position = lineEnd + 1;
      continue;
    }
    if (!text.startsWith(DECLARE_PREFIX, position)) return undefined;
    position += DECLARE_PREFIX.length;
    let exported = false;
    let flags = 0;
    while (position < text.length && flags < MAX_DECLARE_FLAGS && text[position] !== " ") {
      const code = text.charCodeAt(position);
      if (code < 97 || code > 122) return undefined; // flags are lowercase letters
      if (code === 120) exported = true; // "x"
      position += 1;
      flags += 1;
    }
    if (!exported || text[position] !== " ") return undefined;
    position += 1;
    let nameEnd = position;
    while (nameEnd < text.length && text[nameEnd] !== "=" && text[nameEnd] !== "\n") nameEnd += 1;
    if (nameEnd >= text.length) return undefined;
    const name = text.slice(position, nameEnd);
    position = nameEnd;
    if (text[position] === "\n") { position += 1; continue; } // exported without a value
    position += 1; // "="
    if (text[position] === "$" && text[position + 1] === "'") {
      // ANSI-C quoting (control characters in the value): not carried.
      position += 2;
      for (;;) {
        if (position >= text.length) return undefined;
        const char = text[position] as string;
        position += 1;
        if (char === "\\") position += 1;
        else if (char === "'") break;
      }
      if (text[position] !== "\n") return undefined;
      position += 1;
      continue;
    }
    if (text[position] !== '"') return undefined;
    position += 1;
    let value = "";
    for (;;) {
      if (position >= text.length) return undefined;
      const char = text[position] as string;
      position += 1;
      if (char === "\\") {
        if (position >= text.length) return undefined;
        value += text[position] as string;
        position += 1;
      } else if (char === '"') break;
      else value += char;
    }
    if (text[position] !== "\n") return undefined;
    position += 1;
    if (validName(name)) env.set(name, value);
  }
  return env;
}

interface PortableExport {
  readonly name: string;
  readonly value: string;
}

/** Parse one zsh `export NAME=value` record without evaluating its value. */
function parsePortableExport(line: string): PortableExport | undefined {
  const assignment = line.slice(EXPORT_PREFIX.length);
  if (assignment.startsWith("-T ")) return undefined;
  const equals = assignment.indexOf("=");
  if (equals <= 0) return undefined;
  const name = assignment.slice(0, equals);
  if (!validName(name)) return undefined;
  const raw = assignment.slice(equals + 1);
  if (raw.startsWith("$'")) return undefined;
  let value = "";
  let position = 0;
  while (position < raw.length) {
    const char = raw[position] as string;
    if (char === "'") {
      position += 1;
      const end = raw.indexOf("'", position);
      if (end === -1) return undefined;
      value += raw.slice(position, end);
      position = end + 1;
      continue;
    }
    if (char === '"') {
      position += 1;
      for (;;) {
        if (position >= raw.length) return undefined;
        const quoted = raw[position];
        position += 1;
        if (quoted === '"') break;
        if (quoted === "\\") {
          if (position >= raw.length) return undefined;
          value += raw[position];
          position += 1;
        } else {
          value += quoted;
        }
      }
      continue;
    }
    if (char === "\\") {
      position += 1;
      if (position >= raw.length) return undefined;
      value += raw[position];
      position += 1;
      continue;
    }
    if (/\s/u.test(char)) return undefined;
    value += char;
    position += 1;
  }
  return { name, value };
}

/** 1..128 characters of letters, digits and `_`, with no leading digit (a character loop, no pattern). */
function validName(name: string): boolean {
  if (name.length === 0 || name.length > SHELL_SESSION_LIMITS.envNameMaxChars) return false;
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    const letter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
    const digit = code >= 48 && code <= 57;
    if (!letter && !(digit && index > 0)) return false;
  }
  return true;
}

/** Whether a variable the probe read may carry: not a secret, not a name that steers the shell or the loader. */
function carriesName(name: string): boolean {
  if (!validName(name) || BLOCKED_NAMES.has(name)) return false;
  if (BLOCKED_PREFIXES.some((prefix) => name.startsWith(prefix))) return false;
  return !isSensitiveSecretFieldName(name);
}

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * The probed directory relative to the sandbox root as the same shell printed it (`pwd -P` from "."), so a container
 * path is compared with a container path; "refused" when it is outside, undefined when the root was not read.
 */
function relativeCwd(shellRoot: string | undefined, probed: string): string | "refused" | undefined {
  if (shellRoot === undefined) return undefined;
  const next = posix.relative(shellRoot, probed);
  if (next === "") return ".";
  if (posix.isAbsolute(next) || next === ".." || next.startsWith("../")) return "refused";
  return next;
}
