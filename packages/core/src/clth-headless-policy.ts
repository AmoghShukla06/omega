/**
 * clth-headless-policy.ts — CLTH v3.4 Headless Autonomous Tool Policy & Turn Telemetry Extraction.
 *
 * Closes Empirical Law 4 (Headless Confirmation-Tool Trap) at the tool-schema boundary:
 *   1. In non-interactive / headless autonomous runs, completely omits interactive human-confirmation
 *      and planning tools (`omega_plan_action`, `ask_user`, `ask_human`, `request_confirmation`, etc.)
 *      from the model-visible tool schema so frontier models never stall waiting for an absent human.
 *   2. Allows parallel mutating tool execution in headless autonomous mode (disabling interactive
 *      one-action-per-turn deferrals) so frontier models can batch independent edits/checks cleanly.
 *   3. Extracts deterministic per-turn failure signatures, command families, mutation flags, and
 *      substantive verification checkpoints for closed-loop PID pacing and stall recovery.
 *
 * Purely general engineering control logic: zero model-specific or dataset-specific branches.
 */

import type { JsonValue, ToolCall, ToolResult } from "./types.js";

/**
 * Interactive confirmation / human-in-the-loop planning tools that must never be exposed in
 * non-interactive headless autonomous sessions (where no user exists to answer confirmations).
 */
export const HEADLESS_INTERACTIVE_CONFIRMATION_TOOLS: readonly string[] = Object.freeze([
  "omega_plan_action",
  "ask_user",
  "ask_human",
  "request_confirmation",
  "request_user_input",
  "confirm_action",
  "plan_action"
]);

const HEADLESS_INTERACTIVE_CONFIRMATION_SET = new Set<string>(HEADLESS_INTERACTIVE_CONFIRMATION_TOOLS);

const FILE_MUTATION_TOOLS = new Set<string>([
  "file_write",
  "edit_file",
  "file_delete",
  "file_move",
  "multi_file_patch",
  "write_file",
  "patch_file"
]);

const SHELL_EXEC_TOOLS = new Set<string>([
  "shell",
  "terminal_exec",
  "bash"
]);

/** Passive inspection / filesystem housekeeping commands that do NOT prove end-to-end verification. */
const NON_VERIFICATION_BASE_COMMANDS = new Set<string>([
  "ls",
  "ll",
  "la",
  "dir",
  "pwd",
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "echo",
  "printf",
  "cd",
  "pushd",
  "popd",
  "whoami",
  "id",
  "date",
  "uname",
  "hostname",
  "which",
  "type",
  "command",
  "env",
  "printenv",
  "export",
  "set",
  "stat",
  "wc",
  "file",
  "tree",
  "find",
  "locate",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "mkdir",
  "touch",
  "rm",
  "rmdir",
  "mv",
  "cp",
  "ln",
  "chmod",
  "chown",
  "chgrp",
  "sleep",
  "true",
  "false",
  "ps",
  "top",
  "htop",
  "df",
  "du",
  "free",
  "uptime",
  "kill",
  "pkill",
  "killall",
  "sed",
  "awk",
  "tee",
  "xargs"
]);

/** Pure read-only inspection commands (never mutate workspace deliverables when run without redirection/write flags). */
const PASSIVE_INSPECTION_BASE_COMMANDS = new Set<string>([
  "ls", "ll", "la", "dir", "pwd", "cat", "head", "tail", "less", "more", "echo", "printf",
  "whoami", "id", "date", "uname", "hostname", "which", "type", "command", "env", "printenv",
  "stat", "wc", "file", "tree", "find", "locate", "rg", "grep", "egrep", "fgrep",
  "true", "ps", "top", "htop", "df", "du", "free", "uptime", "dirname", "basename", "realpath", "readlink", "ss", "lsof"
]);

const PASSIVE_INSPECTION_GIT_SUBCOMMANDS = new Set<string>([
  "status", "diff", "log", "show", "branch", "tag", "rev-parse", "ls-files"
]);

/** Read-only check runners (only when paired with no write operators/flags in the command). */
const PURE_VERIFICATION_RUNNERS = new Set<string>([
  "pytest", "py.test", "vitest", "jest", "mocha", "ava", "ctest", "gtest",
  "diff", "cmp", "sha256sum", "md5sum", "shasum", "cksum",
  "tsc", "mypy", "pyright", "flake8", "eslint"
]);

function shellCommandHasWriteOperators(command: string): boolean {
  return /(?:>>?|<<|\btee\b|\brm\b|\bmv\b|\bcp\b|\btouch\b|\bmkdir\b|\bchmod\b|\bchown\b|\bchgrp\b|\bln\b|\bsed\s+-i\b|\bperl\b|\bruby\b|\bdd\b|\bpatch\b|\binstall\b|-delete\b|-exec(?:dir)?\b|-fprint)/u.test(command);
}

function isPurelyInspectionOrVerificationStage(stage: string): boolean {
  const { base, sub } = extractLeadingExecutableAndSub(stage);
  if (base === "git") return PASSIVE_INSPECTION_GIT_SUBCOMMANDS.has(sub);
  if (base === "find") return !/\s(?:-(?:delete|exec|execdir|fprint0?|fprintf|fls))\b/u.test(stage);
  if (base === "cargo") return sub === "test" || sub === "check" || sub === "clippy";
  if (base === "go") return sub === "test" || sub === "vet";
  if (base === "npm" || base === "pnpm" || base === "yarn" || base === "bun") {
    return /^(?:test|lint|typecheck|check|vitest|jest)\b/u.test(sub) ||
      /^\s*(?:npm|pnpm|yarn|bun)\s+run\s+(?:test|lint|typecheck|check|verify)\b/iu.test(stage);
  }
  if (base === "ruff") return sub === "check";
  if (base === "curl" || base === "wget") {
    return !/\s(?:-[oOT]|--output|--output-document|--remote-name|--upload-file|-d\b|--data|-X\s*(?:POST|PUT|DELETE|PATCH))\b/u.test(stage);
  }
  return PASSIVE_INSPECTION_BASE_COMMANDS.has(base) || PURE_VERIFICATION_RUNNERS.has(base);
}

function isPurelyInspectionOrVerificationShell(command: string): boolean {
  const trimmed = stripHeredocBodies(command).trim();
  if (trimmed.length === 0) return false;
  if (shellCommandHasWriteOperators(trimmed)) return false;
  const segments = trimmed
    .split(/(?:&&|\|\||;|\n)/u)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.startsWith("#"));
  if (segments.length === 0) return false;
  return segments.every((seg) => {
    const stages = seg.split("|").map((p) => p.trim()).filter((p) => p.length > 0);
    return stages.length > 0 && stages.every(isPurelyInspectionOrVerificationStage);
  });
}

const NON_VERIFICATION_GIT_SUBCOMMANDS = new Set<string>([
  "status",
  "diff",
  "log",
  "show",
  "branch",
  "add",
  "commit",
  "checkout",
  "switch",
  "stash",
  "reset",
  "clean",
  "init",
  "config",
  "remote",
  "fetch",
  "pull",
  "push",
  "tag",
  "rev-parse",
  "ls-files"
]);

/** Explicit verification / test / build / check verbs recognized inside compound commands too. */
const VERIFICATION_COMMAND_RE =
  /\b(?:pytest|py\.test|unittest|nosetests|vitest|jest|mocha|ava|tap|ctest|gtest|cargo\s+(?:test|check|build|run)|go\s+(?:test|build|vet|run)|(?:npm|pnpm|yarn|bun)\s+(?:test|run\s+(?:test|build|check|verify|lint|typecheck)|build)|make(?:\s+test|\s+check|\s+all)?|cmake\s+--build|ninja|meson\s+(?:compile|test)|gradle\s+(?:test|check|build)|mvn\s+(?:test|verify|package)|dotnet\s+(?:test|build)|rspec|phpunit|mix\s+test|stack\s+test|cabal\s+test|dune\s+runtest|ocamlbuild|coqc|lean|gcc|g\+\+|clang|clang\+\+|rustc|javac|tsc|mypy|pyright|ruff|flake8|eslint|diff|cmp|sha256sum|md5sum|curl|wget|sqlite3|psql|mysql|redis-cli|nc|ncat|openssl\s+verify)\b/iu;

export interface HeadlessToolFilterOptions {
  /** When true, strips interactive confirmation/planning tools from model-visible schemas. */
  readonly enabled: boolean;
  /** Optional additional interactive tool names to omit in headless autonomous sessions. */
  readonly extraExcludedTools?: Iterable<string>;
}

export interface PidObservedToolItem {
  readonly call: ToolCall;
  readonly result: ToolResult;
  readonly isError: boolean;
  readonly isReadOnly: boolean;
}

export interface PidExtractedTurnTelemetry {
  readonly commandFamily?: string;
  readonly failureSignature?: string;
  readonly verifiedCheckpoint: boolean;
  readonly mutatedWorkspace: boolean;
}

function ownProp(obj: unknown, key: string): unknown {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj) || !Object.hasOwn(obj, key)) {
    return undefined;
  }
  return Object.getOwnPropertyDescriptor(obj, key)?.value;
}

/** True when `toolName` is an interactive human-confirmation / planning tool inappropriate for headless runs. */
export function isHeadlessConfirmationTool(
  toolName: string,
  extraExcluded?: Iterable<string>
): boolean {
  const normalized = toolName.trim().toLowerCase();
  if (HEADLESS_INTERACTIVE_CONFIRMATION_SET.has(normalized)) return true;
  if (extraExcluded !== undefined) {
    for (const item of extraExcluded) {
      if (item.trim().toLowerCase() === normalized) return true;
    }
  }
  return false;
}

/**
 * Filter model-facing tool schemas for headless autonomous execution, preserving exact order
 * for KV-cache prefix stability while omitting interactive confirmation/planning tools.
 */
export function filterHeadlessAutonomousTools<T extends { readonly name: string }>(
  tools: readonly T[],
  options: HeadlessToolFilterOptions
): T[] {
  if (!options.enabled) return [...tools];
  return tools.filter((tool) => !isHeadlessConfirmationTool(tool.name, options.extraExcludedTools));
}

/**
 * Interactive confirmation-audit sessions enforce one mutating action per turn; headless
 * autonomous sessions allow frontier models to batch parallel mutating tool calls cleanly.
 */
export function shouldDeferParallelMutations(options: {
  readonly completionAuditActive: boolean;
  readonly headlessAutonomous: boolean;
}): boolean {
  return options.completionAuditActive && !options.headlessAutonomous;
}

function extractLeadingExecutableAndSub(command: string): { readonly base: string; readonly sub: string } {
  const cleaned = command.trim().replace(/\s+/gu, " ");
  // Strip leading env assignments (`FOO=1 BAR=2 cmd ...`) and wrappers (`timeout 30`, `env`, `sudo`, `nice`).
  const rawTokens = cleaned.split(" ").filter((t) => t.length > 0);
  let idx = 0;
  while (idx < rawTokens.length) {
    const tok = rawTokens[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx += 1;
      continue;
    }
    const baseTok = tok.includes("/") ? tok.slice(tok.lastIndexOf("/") + 1) : tok;
    if (baseTok === "env" || baseTok === "sudo" || baseTok === "nice" || baseTok === "nohup") {
      idx += 1;
      continue;
    }
    if (baseTok === "timeout" && idx + 1 < rawTokens.length) {
      idx += 2;
      continue;
    }
    break;
  }
  const head = rawTokens[idx] ?? "shell";
  const base = (head.includes("/") ? head.slice(head.lastIndexOf("/") + 1) : head).toLowerCase();
  const nextTok = rawTokens[idx + 1] ?? "";
  const sub = /^[A-Za-z0-9_-]{1,24}$/u.test(nextTok) ? nextTok.toLowerCase() : "";
  return { base, sub };
}

function stripHeredocBodies(command: string): string {
  const lines = command.split(/\r?\n/u);
  const kept: string[] = [];
  let activeDelimiter: string | undefined;
  for (const line of lines) {
    if (activeDelimiter !== undefined) {
      if (line.trim() === activeDelimiter) {
        activeDelimiter = undefined;
      }
      continue;
    }
    kept.push(line);
    const heredocMatch = line.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/u);
    if (heredocMatch?.[1] !== undefined) {
      activeDelimiter = heredocMatch[1];
    }
  }
  return kept.join("\n");
}

/**
 * Determine whether a shell command constitutes a substantive build/test/execution verification
 * check (as opposed to trivial passive listing/file-copying/housekeeping).
 */
export function isSubstantiveVerificationCommand(command: string): boolean {
  const trimmed = stripHeredocBodies(command).trim();
  if (trimmed.length === 0) return false;
  // Split chained shell segments (`&&`, `;`) and inspect segments; ignore pure redirections/heredocs writing files.
  const segments = trimmed
    .split(/(?:&&|\|\||;|\n)/u)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.startsWith("#"));
  if (segments.length === 0) return false;

  // Evaluate segments from last to first: a trailing `cd ... && pytest` or `make && ./run_test` is substantive.
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i]!;
    // Writing a file via `cat <<EOF > file` or `echo ... > file` is a mutation, not a verification.
    if (/^(?:cat|echo|printf)\b.*(?:<<|>)/u.test(seg)) continue;
    if (VERIFICATION_COMMAND_RE.test(seg)) return true;

    const { base, sub } = extractLeadingExecutableAndSub(seg);
    if (base === "git") {
      if (sub.length > 0 && !NON_VERIFICATION_GIT_SUBCOMMANDS.has(sub)) return true;
      continue;
    }
    if (NON_VERIFICATION_BASE_COMMANDS.has(base)) continue;
    // Running a compiled binary (`./prog`), interpreter (`python3`, `node`, `bash`, `sh`, `perl`, `ruby`, `java`, `Rscript`),
    // or domain CLI tool counts as an executed verification check.
    if (
      seg.startsWith("./") ||
      /^(?:python|python3|node|tsx|ts-node|deno|bun|bash|sh|zsh|ruby|perl|php|java|rscript|julia|octave|lua|awk)$/u.test(base) ||
      base.length >= 2
    ) {
      return true;
    }
  }
  return false;
}

function extractCommandFamily(call: ToolCall): string {
  const args = call.arguments;
  if (SHELL_EXEC_TOOLS.has(call.name)) {
    const cmd = ownProp(args, "command");
    if (typeof cmd === "string" && cmd.trim().length > 0) {
      const { base, sub } = extractLeadingExecutableAndSub(cmd);
      return (sub.length > 0 ? `${base} ${sub}` : base).slice(0, 48);
    }
  }
  const pathArg = ownProp(args, "path") ?? ownProp(args, "filePath");
  if (typeof pathArg === "string" && pathArg.trim().length > 0) {
    return `${call.name}:${pathArg.trim().slice(0, 48)}`;
  }
  return call.name;
}

function extractSalientErrorLine(result: ToolResult): string {
  const parts: string[] = [];
  if (typeof result.error === "string" && result.error.trim().length > 0) {
    parts.push(result.error.trim());
  }
  const content: JsonValue | undefined = result.content;
  if (typeof content === "string" && content.trim().length > 0) {
    parts.push(content.trim());
  } else if (content !== null && typeof content === "object" && !Array.isArray(content)) {
    for (const key of ["error", "stderr", "stdout"]) {
      const val = ownProp(content, key);
      if (typeof val === "string" && val.trim().length > 0) parts.push(val.trim());
    }
    const exitCode = ownProp(content, "exitCode");
    if (typeof exitCode === "number" && exitCode !== 0 && parts.length === 0) {
      parts.push(`exitCode=${exitCode}`);
    }
  }
  const joined = parts.join("\n").trim();
  if (joined.length === 0) return "tool_error";
  const lines = joined.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
  const salient = lines.find((l) =>
    /\b(?:error|failed|fail|exception|traceback|assertion|cannot|denied|not found|syntax|undefined|segfault|panic|refused|timeout)\b/iu.test(l)
  );
  const picked = salient ?? lines[lines.length - 1] ?? lines[0]!;
  return picked.slice(0, 120);
}

/**
 * Deterministically extract CLTH v3.4 turn telemetry (`commandFamily`, `failureSignature`,
 * `verifiedCheckpoint`, `mutatedWorkspace`) from a turn's settled tool outcomes.
 */
export function extractTurnTelemetryForPid(
  observed: readonly PidObservedToolItem[]
): PidExtractedTurnTelemetry {
  if (observed.length === 0) {
    return { verifiedCheckpoint: false, mutatedWorkspace: false };
  }

  let firstErrorFamily: string | undefined;
  let firstFailureSignature: string | undefined;
  let lastFamily: string | undefined;
  let mutatedWorkspace = false;
  let sawVerificationAtIndex = -1;
  let lastMutationAtIndex = -1;
  let anyError = false;

  for (let i = 0; i < observed.length; i += 1) {
    const item = observed[i]!;
    const family = extractCommandFamily(item.call);
    lastFamily = family;

    if (item.isError) {
      anyError = true;
      if (firstFailureSignature === undefined) {
        firstErrorFamily = family;
        firstFailureSignature = `${family}: ${extractSalientErrorLine(item.result)}`;
      }
      continue;
    }

    if (FILE_MUTATION_TOOLS.has(item.call.name)) {
      mutatedWorkspace = true;
      lastMutationAtIndex = i;
      continue;
    }

    if (SHELL_EXEC_TOOLS.has(item.call.name)) {
      const cmd = ownProp(item.call.arguments, "command");
      const cmdStr = typeof cmd === "string" ? cmd : "";
      const isVerif = isSubstantiveVerificationCommand(cmdStr);
      if (isVerif) {
        sawVerificationAtIndex = i;
      }
      if (!item.isReadOnly) {
        // Pure inspection commands (`ls`, `cat`, `git status`, ...) and non-writing verification checks
        // clear or preserve verification rather than re-dirtying `mutatedSinceLastVerification`.
        if (!isPurelyInspectionOrVerificationShell(cmdStr)) {
          mutatedWorkspace = true;
          if (!isVerif) {
            lastMutationAtIndex = i;
          }
        }
      }
    } else if (!item.isReadOnly) {
      mutatedWorkspace = true;
      lastMutationAtIndex = i;
    }
  }

  // A turn counts as a verified checkpoint when no tool failed AND a substantive verification
  // command passed at or after the last explicit file mutation in the same turn.
  const verifiedCheckpoint = !anyError && sawVerificationAtIndex >= 0 && sawVerificationAtIndex >= lastMutationAtIndex;
  const commandFamily = firstErrorFamily ?? lastFamily;

  return {
    ...(commandFamily !== undefined ? { commandFamily } : {}),
    ...(firstFailureSignature !== undefined ? { failureSignature: firstFailureSignature } : {}),
    verifiedCheckpoint,
    mutatedWorkspace
  };
}

/**
 * True when a shell command explicitly detaches a long-running service into its own session
 * (e.g., `setsid ...`, `systemctl start`, `service ... start`, `supervisorctl start`, or `screen -d -m` / `tmux new -d`)
 * so headless exit cleanup must NOT reap it.
 */
export function isExplicitDetachedServiceCommand(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed.length === 0) return false;
  return /\b(?:setsid|systemctl\s+(?:start|restart|enable)|service\s+\S+\s+(?:start|restart)|supervisorctl\s+(?:start|restart)|tmux\s+new(?:-session)?\b[^;&|]*-d\b|screen\s+-[A-Za-z]*d[A-Za-z]*m\b|pm2\s+(?:start|restart))\b/u.test(
    trimmed
  );
}

export interface TrackedChildProcessGroup {
  readonly pgid: number;
  readonly label: string;
  readonly detachedService: boolean;
}

export interface HeadlessReapSummary {
  readonly reapedPgidCount: number;
  readonly reapedPgids: readonly number[];
  readonly skippedDetachedServices: number;
}

/**
 * CLTH v3.5 Clean-Exit Orphan Child-Process Reaper for headless autonomous runs.
 * Tracks spawned non-service child process groups and cleanly reaps lingering test/dev
 * subprocesses at final exit (`SIGTERM` -> bounded grace -> `SIGKILL`), while preserving any
 * explicitly detached running service so downstream verifiers never hang on stale port/CPU locks.
 */
export class HeadlessChildProcessReaper {
  private readonly groups = new Map<number, TrackedChildProcessGroup>();

  /** Register a spawned child process group (pgid > 0). */
  trackGroup(input: {
    readonly pgid: number;
    readonly label: string;
    readonly command?: string;
    readonly detachedService?: boolean;
  }): void {
    if (!Number.isSafeInteger(input.pgid) || input.pgid <= 0) return;
    const detachedService =
      input.detachedService === true ||
      (typeof input.command === "string" && isExplicitDetachedServiceCommand(input.command));
    this.groups.set(input.pgid, {
      pgid: input.pgid,
      label: input.label,
      detachedService
    });
  }

  /** Remove a process group that already exited cleanly. */
  untrackGroup(pgid: number): void {
    this.groups.delete(pgid);
  }

  /** Current tracked group snapshot. */
  tracked(): readonly TrackedChildProcessGroup[] {
    return [...this.groups.values()];
  }

  /**
   * Reap all lingering non-service tracked process groups on POSIX hosts (`SIGTERM` -> bounded
   * grace wait -> `SIGKILL`). Explicitly detached services are skipped cleanly.
   */
  async reapAll(options: { readonly graceMs?: number } = {}): Promise<HeadlessReapSummary> {
    const snapshot = [...this.groups.values()];
    this.groups.clear();
    if (snapshot.length === 0 || process.platform === "win32") {
      return {
        reapedPgidCount: 0,
        reapedPgids: [],
        skippedDetachedServices: snapshot.filter((g) => g.detachedService).length
      };
    }

    const graceMs = Math.max(0, Math.min(2_000, Math.floor(options.graceMs ?? 150)));
    let skippedDetachedServices = 0;
    const activeNonService: number[] = [];

    const groupAlive = (pgid: number): boolean => {
      try {
        process.kill(-pgid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
      }
    };

    for (const entry of snapshot) {
      if (entry.detachedService) {
        skippedDetachedServices += 1;
        continue;
      }
      if (!groupAlive(entry.pgid)) continue;
      try {
        process.kill(-entry.pgid, "SIGTERM");
        activeNonService.push(entry.pgid);
      } catch {
        // Already exited.
      }
    }

    if (activeNonService.length > 0 && graceMs > 0) {
      const deadline = Date.now() + graceMs;
      while (Date.now() < deadline && activeNonService.some(groupAlive)) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }

    for (const pgid of activeNonService) {
      if (!groupAlive(pgid)) continue;
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        // Already exited.
      }
    }

    return {
      reapedPgidCount: activeNonService.length,
      reapedPgids: activeNonService,
      skippedDetachedServices
    };
  }
}
