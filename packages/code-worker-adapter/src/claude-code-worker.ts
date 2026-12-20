import { spawn } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Claude Code as an external code worker.
 *
 * Omega uses a Claude Free, Pro, Max, Team or Enterprise plan only by running the user's own,
 * unmodified Claude Code binary (`claude`), which signs in through Anthropic's own flow. Omega never
 * reads, stores or forwards a Claude.ai credential, and never sends a request that presents itself as
 * Claude Code. Anthropic's page (https://code.claude.com/docs/en/legal-and-compliance, read
 * 2026-10-22) does not permit third-party developers to route requests through Free, Pro or Max plan
 * credentials, and does not prevent an end user from signing in to the unmodified Claude Code binary
 * with their own subscription.
 *
 * The launcher runs `claude -p --output-format json --permission-mode <mode>` in the worker's
 * directory with the task on standard input, and reads the one JSON result Claude Code prints.
 */

/** The `protocol` of a {@link ClaudeCodeWorkerRun}. */
export const OMEGA_CLAUDE_CODE_WORKER_RUN_PROTOCOL = "omega-claude-code-worker-run/v0" as const;

/** The command name looked up on `PATH` (`claude.exe` on Windows). */
export const CLAUDE_CODE_COMMAND = "claude";

/**
 * Claude Code's permission mode when the caller names none. In `default` Claude Code asks before a call that
 * needs approval, such as a file edit; print mode has nobody to answer, so Claude Code refuses the call,
 * and the run reports each refused call with the flags it names ({@link claudeCodeRefusalOf}).
 */
export const CLAUDE_CODE_DEFAULT_PERMISSION_MODE = "default";

/**
 * Variables removed from Claude Code's environment. With either one set, Claude Code authenticates
 * with that key or token instead of the user's own Claude sign-in, which is not what this route is for.
 */
export const CLAUDE_CODE_WORKER_REMOVED_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const;

/** At most this much of Claude Code's standard output is kept (its JSON result is far smaller). */
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
/** The last this many characters of standard error are kept for an error message. */
const STDERR_TAIL_CHARS = 4_000;

/** Where Claude Code was found, or why it was not ({@link claudeCodeNotFoundMessage}). */
export type ClaudeCodeBinaryLookup =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: string };

/** Options for {@link findClaudeCodeBinary}. */
export interface FindClaudeCodeBinaryOptions {
  /** Searched for `PATH`. Defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Defaults to `process.platform`; on `win32` the file looked for is `claude.exe`. */
  readonly platform?: NodeJS.Platform;
  /**
   * A path the caller named (`--claude-bin`). When set, only this file is checked. A relative path is
   * resolved against `process.cwd()`; `omega code-worker` resolves `--claude-bin` against its own working
   * directory before it calls this.
   */
  readonly explicitPath?: string;
}

/** The message every surface shows when Claude Code is not installed. */
export function claudeCodeNotFoundMessage(detail?: string): string {
  return [
    `Claude Code (\`claude\`) was not found${detail !== undefined ? ` (${detail})` : ""}.`,
    "Omega uses a Claude subscription only by running Claude Code itself: install Claude Code, run `claude` once",
    "to sign in with your Claude account, then retry (or pass --claude-bin <path>).",
    "To use Claude with a metered Anthropic API key instead, run `omega login claude`."
  ].join(" ");
}

function isExecutableFile(file: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (platform !== "win32") accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Find the user's Claude Code binary: the named path, else the first executable `claude` on `PATH`. */
export function findClaudeCodeBinary(options: FindClaudeCodeBinaryOptions = {}): ClaudeCodeBinaryLookup {
  const platform = options.platform ?? process.platform;
  if (options.explicitPath !== undefined) {
    const file = path.resolve(options.explicitPath);
    return isExecutableFile(file, platform)
      ? { ok: true, path: file }
      : { ok: false, reason: claudeCodeNotFoundMessage(`${file} is not an executable file`) };
  }
  const env = options.env ?? process.env;
  const name = platform === "win32" ? `${CLAUDE_CODE_COMMAND}.exe` : CLAUDE_CODE_COMMAND;
  const separator = platform === "win32" ? ";" : ":";
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const dir of pathValue.split(separator)) {
    if (dir.trim() === "") continue;
    const file = path.join(dir, name);
    if (isExecutableFile(file, platform)) return { ok: true, path: file };
  }
  return { ok: false, reason: claudeCodeNotFoundMessage("no executable `claude` on PATH") };
}

/**
 * The permission modes the launcher passes to Claude Code as `--permission-mode`. `auto` is not one of
 * them: in it a classifier approves tool calls outside Omega's approval gate. `dontAsk` needs no opt-in:
 * in it Claude Code denies every tool call that is not pre-approved.
 */
export const CLAUDE_CODE_PERMISSION_MODES = ["default", "plan", "dontAsk", "acceptEdits", "bypassPermissions"] as const;

/** One of {@link CLAUDE_CODE_PERMISSION_MODES}. */
export type ClaudeCodePermissionMode = (typeof CLAUDE_CODE_PERMISSION_MODES)[number];

/**
 * The two modes in which Claude Code acts without asking, each with the opt-in it needs, spelled as the
 * `omega code-worker` flag (`allowAcceptEdits` and `allowBypassPermissions` in code). Naming the mode is
 * never enough on its own, and only the caller's own arguments give an opt-in.
 */
export const CLAUDE_CODE_PERMISSION_OPT_INS = {
  acceptEdits: "--allow-accept-edits",
  bypassPermissions: "--allow-bypass-permissions"
} as const;

/** The permission settings of one run ({@link claudeCodePermissionModeProblem}). */
export interface ClaudeCodePermissionOptions {
  /** Passed as `--permission-mode`; defaults to {@link CLAUDE_CODE_DEFAULT_PERMISSION_MODE}. */
  readonly permissionMode?: ClaudeCodePermissionMode;
  /** The opt-in for `acceptEdits` (`--allow-accept-edits`): Claude Code edits files without asking. */
  readonly allowAcceptEdits?: boolean;
  /** The opt-in for `bypassPermissions` (`--allow-bypass-permissions`): Claude Code runs every tool without asking. */
  readonly allowBypassPermissions?: boolean;
}

const ACCEPTED_PERMISSION_MODES =
  "default, plan, dontAsk, acceptEdits (with --allow-accept-edits) or bypassPermissions (with --allow-bypass-permissions)";

/** Why `auto` is refused: who approves a tool call in it. */
const AUTO_MODE_REASON = "in it a classifier approves tool calls outside Omega's approval gate";

/**
 * Why a run may not use the permission mode it asks for, or `undefined` when it may: the mode is not one
 * of {@link CLAUDE_CODE_PERMISSION_MODES} (for `auto`, the message says why), or it is `acceptEdits` or
 * `bypassPermissions` without its own opt-in ({@link CLAUDE_CODE_PERMISSION_OPT_INS}).
 */
export function claudeCodePermissionModeProblem(options: ClaudeCodePermissionOptions): string | undefined {
  const mode: string = options.permissionMode ?? CLAUDE_CODE_DEFAULT_PERMISSION_MODE;
  if (mode === "auto") {
    return `Claude Code permission mode "auto" is not one Omega runs: ${AUTO_MODE_REASON}. Use ${ACCEPTED_PERMISSION_MODES}.`;
  }
  if (!(CLAUDE_CODE_PERMISSION_MODES as readonly string[]).includes(mode)) { // the mode is not repeated: it may be a key typed in its place
    return `The Claude Code permission mode given (not shown) is not one Omega runs; use ${ACCEPTED_PERMISSION_MODES}.`;
  }
  if (mode === "acceptEdits" && options.allowAcceptEdits !== true) {
    return "--permission-mode acceptEdits lets Claude Code edit files without asking; add --allow-accept-edits to allow that.";
  }
  if (mode === "bypassPermissions" && options.allowBypassPermissions !== true) {
    return "--permission-mode bypassPermissions lets Claude Code run every tool, shell commands included, without " +
      "asking; add --allow-bypass-permissions to allow that.";
  }
  return undefined;
}

/** What the caller passes on to Claude Code ({@link claudeCodeWorkerArgs}). */
export interface ClaudeCodeWorkerArgsOptions extends ClaudeCodePermissionOptions {
  /** Passed as `--model` (a Claude Code model alias or full model name). */
  readonly model?: string;
  /** Passed as `--max-turns`. */
  readonly maxTurns?: number;
  /** Passed as `--resume` to continue a prior Claude Code session. */
  readonly resumeSessionId?: string;
}

/**
 * The arguments Omega gives Claude Code: print mode, a JSON result, and always an explicit permission
 * mode, which Claude Code ranks above its own `defaultMode` setting and a mode carried from a parent
 * session. Throws {@link claudeCodePermissionModeProblem}'s reason when the mode may not be used.
 */
export function claudeCodeWorkerArgs(options: ClaudeCodeWorkerArgsOptions = {}): string[] {
  const problem = claudeCodePermissionModeProblem(options);
  if (problem !== undefined) throw new Error(problem);
  return [
    "-p",
    "--output-format",
    "json",
    "--permission-mode",
    options.permissionMode ?? CLAUDE_CODE_DEFAULT_PERMISSION_MODE,
    ...(options.model !== undefined ? ["--model", options.model] : []),
    ...(options.maxTurns !== undefined ? ["--max-turns", String(options.maxTurns)] : []),
    ...(options.resumeSessionId !== undefined ? ["--resume", options.resumeSessionId] : [])
  ];
}

/** A copy of `env` without {@link CLAUDE_CODE_WORKER_REMOVED_ENV}. */
export function claudeCodeWorkerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env };
  for (const name of CLAUDE_CODE_WORKER_REMOVED_ENV) delete copy[name];
  return copy;
}

/**
 * One tool call Claude Code refused, from its result's `permission_denials`. Only the tool, its id and
 * what it pointed at are kept; the rest of the tool's input (such as the text a `Write` would write) is not.
 */
export interface ClaudeCodePermissionDenial {
  readonly toolName: string;
  readonly toolUseId?: string;
  /** The file, command, URL, pattern or query the call named, cut to 200 characters. */
  readonly target?: string;
}

/** Token counters Claude Code reports for the completed session. */
export interface ClaudeCodeUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheCreationInputTokens?: number;
  readonly cacheReadInputTokens?: number;
}

/** A provider usage limit that can be retried after its reset window. */
export interface ClaudeCodeUsageLimit {
  /** The reset value reported by Claude Code, such as an ISO timestamp or `in 2 hours`. */
  readonly resetAt?: string;
  /** The provider's message, kept so a receipt explains why the run stopped. */
  readonly message: string;
}

/** The fields Omega reads from Claude Code's JSON result. */
export interface ClaudeCodeResult {
  readonly subtype: string;
  readonly isError: boolean;
  readonly result?: string;
  readonly numTurns?: number;
  readonly sessionId?: string;
  readonly totalCostUsd?: number;
  /** Context and output token counters from Claude Code, when present. */
  readonly usage?: ClaudeCodeUsage;
  /** A limit response that can be resumed after its reset window. */
  readonly usageLimit?: ClaudeCodeUsageLimit;
  /** The tool calls Claude Code refused under the run's permission mode; absent when there were none. */
  readonly permissionDenials?: readonly ClaudeCodePermissionDenial[];
}

/** The input fields that say what a refused call pointed at, in the order they are looked for. */
const DENIAL_TARGET_FIELDS = ["file_path", "notebook_path", "path", "command", "url", "pattern", "query"] as const;
const MAX_TARGET_CHARS = 200;

function denialFromObject(value: unknown): ClaudeCodePermissionDenial | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.tool_name !== "string") return undefined;
  const input = record.tool_input !== null && typeof record.tool_input === "object" && !Array.isArray(record.tool_input)
    ? record.tool_input as Record<string, unknown>
    : {};
  const raw = DENIAL_TARGET_FIELDS.map((field) => input[field]).find((item): item is string => typeof item === "string" && item !== "");
  const target = raw !== undefined && raw.length > MAX_TARGET_CHARS ? `${raw.slice(0, MAX_TARGET_CHARS)}…` : raw;
  return {
    toolName: record.tool_name,
    ...(typeof record.tool_use_id === "string" ? { toolUseId: record.tool_use_id } : {}),
    ...(target !== undefined ? { target } : {})
  };
}

function objectField(value: unknown, ...names: readonly string[]): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  return names.map((name) => record[name]).find((item) => item !== undefined);
}

function numberField(value: unknown, ...names: readonly string[]): number | undefined {
  const raw = objectField(value, ...names);
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

function usageFromObject(value: unknown): ClaudeCodeUsage | undefined {
  const usage = {
    ...(numberField(value, "input_tokens", "inputTokens") !== undefined
      ? { inputTokens: numberField(value, "input_tokens", "inputTokens") }
      : {}),
    ...(numberField(value, "output_tokens", "outputTokens") !== undefined
      ? { outputTokens: numberField(value, "output_tokens", "outputTokens") }
      : {}),
    ...(numberField(value, "cache_creation_input_tokens", "cacheCreationInputTokens") !== undefined
      ? { cacheCreationInputTokens: numberField(value, "cache_creation_input_tokens", "cacheCreationInputTokens") }
      : {}),
    ...(numberField(value, "cache_read_input_tokens", "cacheReadInputTokens") !== undefined
      ? { cacheReadInputTokens: numberField(value, "cache_read_input_tokens", "cacheReadInputTokens") }
      : {})
  } satisfies ClaudeCodeUsage;
  return Object.keys(usage).length > 0 ? usage : undefined;
}

function usageLimitFromObject(record: Record<string, unknown>, resultText: string | undefined): ClaudeCodeUsageLimit | undefined {
  const error = record.error;
  const errorMessage = typeof objectField(error, "message", "detail") === "string"
    ? objectField(error, "message", "detail") as string
    : undefined;
  const message = [resultText, errorMessage].filter((item): item is string => item !== undefined && item.trim() !== "").join(" ");
  const lower = message.toLowerCase();
  const explicit = record.usage_limit_reached === true || record.usageLimitReached === true ||
    record.rate_limit_reached === true || record.rateLimitReached === true;
  const indicated = explicit || /(?:you(?:'ve| have)\s+hit|usage\s+limit|rate\s+limit|plan\s+limit|limit\s+(?:reached|exceeded)|too\s+many\s+requests|\b429\b)/u.test(lower);
  if (!indicated) return undefined;
  const limitMessage = message === "" ? "Claude Code reported a usage limit." : message;
  const rawReset = objectField(record, "reset_at", "resetAt", "rate_limit_reset_at", "rateLimitResetAt", "retry_after", "retryAfter");
  const resetFromField = typeof rawReset === "string" || typeof rawReset === "number" ? String(rawReset) : undefined;
  const resetFromMessage = /\b(?:resets?|reset(?:s)?\s+at|retry(?:ing)?\s+after)\s+([^.!?\n]+)/iu.exec(limitMessage)?.[1]?.trim().replace(/^at\s+/iu, "");
  return {
    message: limitMessage,
    ...(resetFromField !== undefined ? { resetAt: resetFromField } : resetFromMessage !== undefined ? { resetAt: resetFromMessage } : {})
  };
}

function resultFromObject(value: unknown): ClaudeCodeResult | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.type !== "result" || typeof record.subtype !== "string") return undefined;
  const denials = Array.isArray(record.permission_denials)
    ? record.permission_denials.map(denialFromObject).filter((item): item is ClaudeCodePermissionDenial => item !== undefined)
    : [];
  const resultText = typeof record.result === "string" ? record.result : undefined;
  const usage = usageFromObject(record.usage);
  const usageLimit = usageLimitFromObject(record, resultText);
  return {
    subtype: record.subtype,
    isError: record.is_error === true,
    ...(resultText !== undefined ? { result: resultText } : {}),
    ...(typeof record.num_turns === "number" ? { numTurns: record.num_turns } : {}),
    ...(typeof record.session_id === "string" ? { sessionId: record.session_id } : {}),
    ...(typeof record.total_cost_usd === "number" ? { totalCostUsd: record.total_cost_usd } : {}),
    ...(usage !== undefined ? { usage } : {}),
    ...(usageLimit !== undefined ? { usageLimit } : {}),
    ...(denials.length > 0 ? { permissionDenials: denials } : {})
  };
}

/** Claude Code's `--output-format json` result, or `undefined` when the output holds none. */
export function parseClaudeCodeResult(stdout: string): ClaudeCodeResult | undefined {
  const tryParse = (text: string): ClaudeCodeResult | undefined => {
    try {
      return resultFromObject(JSON.parse(text) as unknown);
    } catch {
      return undefined;
    }
  };
  const whole = tryParse(stdout.trim());
  if (whole !== undefined) return whole;
  const lines = stdout.split(/\r?\n/u);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!.trim();
    if (line.startsWith("{")) {
      const parsed = tryParse(line);
      if (parsed !== undefined) return parsed;
    }
  }
  return undefined;
}

/** One run of {@link runClaudeCodeWorker}: the binary, the task and where it runs. */
export interface RunClaudeCodeWorkerInput extends ClaudeCodeWorkerArgsOptions {
  /** The Claude Code binary, from {@link findClaudeCodeBinary}. */
  readonly binary: string;
  /** The task, written to Claude Code's standard input. */
  readonly task: string;
  /** Claude Code's working directory. */
  readonly cwd: string;
  /** The environment it starts from (minus {@link CLAUDE_CODE_WORKER_REMOVED_ENV}). Defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Aborting it stops Claude Code (SIGTERM). */
  readonly signal?: AbortSignal;
}

/**
 * How a run ended: `success` when Claude Code exited 0 with a `success` result and refused no tool call;
 * `refused` when it refused at least one tool call under the run's permission mode, whatever it reported
 * after; `failed` otherwise, including a run that never started.
 */
export type ClaudeCodeWorkerRunStatus = "success" | "refused" | "failed";

/** A tool call Claude Code refused, and the wider mode it names ({@link claudeCodeRefusalOf}). */
export interface ClaudeCodeRefusal {
  readonly tool: string;
  /** What the call pointed at ({@link ClaudeCodePermissionDenial.target}). */
  readonly target?: string;
  /**
   * The wider mode the refusal names. In `default`, `plan` and `dontAsk`: `acceptEdits` for an `Edit`,
   * `MultiEdit`, `Write` or `NotebookEdit` call inside the working directory or with no path, and
   * `bypassPermissions` for any other call. In `acceptEdits`: `bypassPermissions` for every call. Absent
   * in `bypassPermissions`: no Omega flag widens it. Under the named mode a deny rule, a hook or a path
   * Claude Code protects can still refuse the call.
   */
  readonly allowedBy?: "acceptEdits" | "bypassPermissions";
  /** The `omega code-worker` flags that select {@link ClaudeCodeRefusal.allowedBy} with its opt-in. */
  readonly optIn?: string;
}

/** The last observable state of the external Claude Code process. */
export type ClaudeCodeHealthState = "running" | "stalled" | "limit-reached" | "exited";

export interface ClaudeCodeHealth {
  readonly state: ClaudeCodeHealthState;
  readonly detail?: string;
}

/** What {@link runClaudeCodeWorker} reports: the command it ran, Claude Code's exit code and its result. */
export interface ClaudeCodeWorkerRun {
  readonly protocol: typeof OMEGA_CLAUDE_CODE_WORKER_RUN_PROTOCOL;
  /** Health state captured at process completion; `running` is used while constructing a run snapshot. */
  readonly health: ClaudeCodeHealth;
  /** How the run ended ({@link ClaudeCodeWorkerRunStatus}). */
  readonly status: ClaudeCodeWorkerRunStatus;
  /** True only when {@link ClaudeCodeWorkerRun.status} is `success`. */
  readonly ok: boolean;
  readonly binary: string;
  /** The arguments Claude Code got; empty when it was not started. */
  readonly args: readonly string[];
  readonly cwd: string;
  /** The `--permission-mode` the run asked for. */
  readonly permissionMode: string;
  /** Claude Code's exit code; `null` when it did not start or was stopped by a signal. */
  readonly exitCode: number | null;
  readonly result?: ClaudeCodeResult;
  /** The tool calls Claude Code refused, each with the wider mode it names; present when the status is `refused`. */
  readonly refusals?: readonly ClaudeCodeRefusal[];
  /** Why the run is not ok, in words a user can act on. */
  readonly reason?: string;
  /** The end of Claude Code's standard error, when it wrote any. */
  readonly stderrTail?: string;
}

/** The tools that edit a file, which `acceptEdits` lets Claude Code use inside its working directory. */
const FILE_EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

function isInside(dir: string, file: string): boolean {
  const relative = path.relative(dir, path.resolve(dir, file));
  // `..x` (a file named so) is inside; `..` and `../x` are not.
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** The real path of `file`, through its nearest existing ancestor (a file to be written may not exist yet). */
function realPath(file: string): string {
  const missing: string[] = [];
  let current = path.resolve(file);
  for (;;) {
    try {
      return path.join(realpathSync(current), ...missing.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(file);
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * The wider mode a refused call names: in `default`, `plan` and `dontAsk`, `acceptEdits` for an `Edit`,
 * `MultiEdit`, `Write` or `NotebookEdit` call inside `cwd` (as given or by real path) or with no path, and
 * `bypassPermissions` for any other call; in `acceptEdits`, `bypassPermissions` for every call; in
 * `bypassPermissions`, none. A named mode comes with its flags (`--permission-mode acceptEdits
 * --allow-accept-edits` or `--permission-mode bypassPermissions --allow-bypass-permissions`), and under it a
 * deny rule, a hook or a path Claude Code protects can still refuse the call.
 */
export function claudeCodeRefusalOf(denial: ClaudeCodePermissionDenial, permissionMode: string, cwd: string): ClaudeCodeRefusal {
  const base = { tool: denial.toolName, ...(denial.target !== undefined ? { target: denial.target } : {}) };
  if (permissionMode === "bypassPermissions") return base;
  const editInside = FILE_EDIT_TOOLS.has(denial.toolName) &&
    permissionMode !== "acceptEdits" &&
    (denial.target === undefined || isInside(cwd, denial.target) || isInside(realPath(cwd), realPath(path.resolve(cwd, denial.target))));
  const allowedBy = editInside ? "acceptEdits" : "bypassPermissions";
  return { ...base, allowedBy, optIn: `--permission-mode ${allowedBy} ${CLAUDE_CODE_PERMISSION_OPT_INS[allowedBy]}` };
}

/**
 * One line per refusal: the call, then the flags of the mode it names, which Claude Code's deny rules,
 * hooks and protected paths can still override; or, under `bypassPermissions`, that no Omega flag allows it.
 */
export function claudeCodeRefusalLines(refusals: readonly ClaudeCodeRefusal[]): string[] {
  return refusals.map((refusal) => {
    const call = refusal.target !== undefined ? `${refusal.tool} ${JSON.stringify(refusal.target)}` : refusal.tool;
    return refusal.optIn !== undefined
      ? `${call}: run again with ${refusal.optIn} to allow it (a deny rule, a hook or a path Claude Code protects can still refuse it)`
      : `${call}: no Omega flag allows it (Claude Code refused it under bypassPermissions, for example through a deny rule, a hook or a path it protects)`;
  });
}

function refusalReason(refusals: readonly ClaudeCodeRefusal[], permissionMode: string): string {
  const count = refusals.length;
  return `Claude Code refused ${count} tool call${count === 1 ? "" : "s"} under --permission-mode ${permissionMode}: ` +
    `${claudeCodeRefusalLines(refusals).join("; ")}.`;
}

/** Run the user's Claude Code once on a task and return what it reported. Never throws. */
export function runClaudeCodeWorker(input: RunClaudeCodeWorkerInput): Promise<ClaudeCodeWorkerRun> {
  const permissionMode: string = input.permissionMode ?? CLAUDE_CODE_DEFAULT_PERMISSION_MODE;
  const problem = claudeCodePermissionModeProblem(input);
  if (problem !== undefined) {
    return Promise.resolve({
      protocol: OMEGA_CLAUDE_CODE_WORKER_RUN_PROTOCOL,
      health: { state: "exited", detail: "Claude Code was not started." },
      status: "failed",
      ok: false,
      binary: input.binary,
      args: [],
      cwd: input.cwd,
      permissionMode,
      exitCode: null,
      reason: problem
    });
  }
  const args = claudeCodeWorkerArgs(input);
  const base = {
    protocol: OMEGA_CLAUDE_CODE_WORKER_RUN_PROTOCOL,
    health: { state: "running" as const },
    binary: input.binary,
    args,
    cwd: input.cwd,
    permissionMode
  } as const;
  return new Promise((resolve) => {
    let stdout = "";
    let stdoutBytes = 0;
    let stderr = "";
    let settled = false;
    const finish = (run: ClaudeCodeWorkerRun): void => {
      if (settled) return;
      settled = true;
      input.signal?.removeEventListener("abort", onAbort);
      resolve(run);
    };
    const child = spawn(input.binary, args, {
      cwd: input.cwd,
      env: claudeCodeWorkerEnv(input.env ?? process.env),
      stdio: ["pipe", "pipe", "pipe"]
    });
    const onAbort = (): void => { child.kill("SIGTERM"); };
    if (input.signal?.aborted === true) onAbort();
    input.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBytes += Buffer.byteLength(chunk);
      if (stdoutBytes <= MAX_STDOUT_BYTES) stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-STDERR_TAIL_CHARS);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      const reason = error.code === "ENOENT" || error.code === "EACCES"
        ? claudeCodeNotFoundMessage(`${input.binary}: ${error.code}`)
        : `Claude Code could not start: ${error.message}`;
      finish({
        ...base,
        health: { state: "exited", detail: reason },
        status: "failed",
        ok: false,
        exitCode: null,
        reason
      });
    });
    child.on("close", (code, signal) => {
      const result = parseClaudeCodeResult(stdout);
      const stderrTail = stderr.trim();
      const refusals = (result?.permissionDenials ?? []).map((denial) => claudeCodeRefusalOf(denial, permissionMode, input.cwd));
      const succeeded = code === 0 && result !== undefined && result.subtype === "success" && !result.isError;
      const status: ClaudeCodeWorkerRunStatus = refusals.length > 0 ? "refused" : succeeded ? "success" : "failed";
      const usageLimit = result?.usageLimit;
      const failure = usageLimit !== undefined
        ? `Claude Code reached its usage limit${usageLimit.resetAt !== undefined ? `; it resets ${usageLimit.resetAt}` : ""}.`
        : signal !== null
          ? `Claude Code was stopped by ${signal}.`
          : result === undefined
            ? `Claude Code exited ${code ?? "without a code"} and printed no JSON result.` +
              " If it is not signed in, run `claude` once and sign in, then retry."
            : `Claude Code reported ${result.subtype}${result.result !== undefined ? `: ${result.result}` : "."}`;
      const reason = status === "success"
        ? undefined
        : status === "refused"
          ? `${refusalReason(refusals, permissionMode)}${succeeded ? "" : ` ${failure}`}`
          : failure;
      const health: ClaudeCodeHealth = usageLimit !== undefined
        ? { state: "limit-reached", detail: failure }
        : signal !== null
          ? { state: "stalled", detail: failure }
          : { state: "exited", detail: status === "success" ? "Claude Code completed the task." : failure };
      finish({
        ...base,
        health,
        status,
        ok: status === "success",
        exitCode: code,
        ...(result !== undefined ? { result } : {}),
        ...(refusals.length > 0 ? { refusals } : {}),
        ...(reason !== undefined ? { reason } : {}),
        ...(stderrTail.length > 0 ? { stderrTail } : {})
      });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(input.task);
  });
}
