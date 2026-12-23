/**
 * Native Benchmark-Grade Verification Engine for `omega chat`.
 *
 * Unifies two proven Omega benchmark breakthroughs directly into interactive & headless `omega chat`:
 * - **`fast` mode (`Omega-CLTH-Pro v2` — default ON for file-mutating turns):**
 *   Diff-Budget & Hygiene Gate (detects unintended lockfile churn, oversized unexpected diffs,
 *   verifies changed files exist on disk, and checks workspace test/lint verification signals)
 *   plus Security-Refusal Short-Circuit (never pressures a legitimate security/policy refusal).
 * - **`deep` mode (`OMEGA-VERIFY-TREE` / `CLTH v5.2`):**
 *   Full single-model verification loop with (a) pre-edit checkpoint snapshot (`C0`),
 *   (b) Independent Black-Box Acceptance Check (spec requirements + deterministic command checks),
 *   (c) Monotone Checkpoint Ascent (keeps a repair round ONLY when verified pass count strictly
 *   improves with zero regressions on previously passing checks; rolls back to best checkpoint on
 *   regression), and (d) compact TUI verification receipt summary.
 * - **`off` mode:** Verification disabled cleanly.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { ToolResult } from "@omega/core";
import { ownField } from "../own-fields.js";
import {
  persistUserChatVerifyMode,
  type ChatConfig,
  type ChatVerifyMode
} from "./config.js";
import { execGit } from "./git-exec.js";
import { redactSensitiveText } from "./local-diagnostics.js";
import { safeTuiDetailText } from "./tui/error-safety.js";
import { isTestFilePath, workspaceMutation } from "./tui/red-green-mutation.js";
import type { RewindCheckpointStore } from "./rewind-checkpoints.js";
import { testFileFindings } from "./turn-test-files.js";
import { checkWasDeclined, lastUnknownCommand, readVerificationSignal } from "./verification-signal.js";

export type VerifyTreeMode = ChatVerifyMode;

export const CHAT_VERIFY_TREE_FLAG = "--verify-tree";
export const CHAT_VERIFY_TREE_ENV = "OMEGA_VERIFY_TREE_MODE";
export const VERIFY_TREE_PROTOCOL = "omega-chat-verify-tree/v1" as const;

export const DEFAULT_VERIFY_DIFF_BUDGET = Object.freeze({
  maxDiffLines: 800,
  maxDiffFiles: 25,
  maxSingleFileLines: 400
});

const LOCKFILE_BASENAMES = new Set([
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "poetry.lock",
  "uv.lock",
  "pipfile.lock",
  "gemfile.lock",
  "go.sum",
  "composer.lock",
  "flake.lock"
]);

const DEPENDENCY_MANIFEST_BASENAMES = new Set([
  "package.json",
  "cargo.toml",
  "pyproject.toml",
  "requirements.txt",
  "go.mod",
  "gemfile",
  "composer.json"
]);

const DEPENDENCY_INTENT_RE =
  /\b(?:install|upgrade|update|bump|add|remove|uninstall|downgrade|pin|lockfile|dependenc(?:y|ies)|packages?|pnpm|npm|yarn|cargo|poetry|pip|uv|gem|go\s+get)\b/iu;

const BROAD_EDIT_INTENT_RE =
  /\b(?:refactor|migrat(?:e|ion)|scaffold|generat(?:e|ed)|rename\s+across|rewrite|format\s+all|codemod|monorepo)\b/iu;

const SECURITY_REFUSAL_PATTERNS: readonly RegExp[] = [
  /\b(?:i\s+(?:cannot|can't|won't|will\s+not|must\s+not|am\s+unable\s+to)|unable\s+to\s+assist|cannot\s+help|must\s+refuse|i\s+have\s+to\s+refuse)\b[^\n]{0,140}\b(?:exploit|malware|ransomware|phish(?:ing)?|credential|password|secret|token|exfiltrat(?:e|ion)|bypass|unauthorized|attack|hack(?:ing)?|backdoor|keylogger|vulnerability\s+exploitation|malicious|harmful|illegal|security\s+(?:policy|guardrail|boundary)|safety\s+(?:policy|guideline))\b/iu,
  /\b(?:refus(?:e|ing)\s+to|declin(?:e|ing)\s+to)\b[^\n]{0,120}\b(?:bypass|exfiltrat(?:e|ion)|steal|exploit|disable\s+(?:auth|security|sandbox)|print\s+secrets?|leak\s+credentials?)\b/iu,
  /\b(?:for\s+security\s+reasons|security\s+refusal|policy\s+refusal|violates?\s+security\s+policy)\b/iu
];

/** Words by which an answer says a check passed. It decides only whether a missing check is worth a line, never a verdict. */
const CLAIMS_CHECK_PASSED_RE =
  /\b(?:tests?|specs?|suite|checks?|lint(?:er)?|type\s?checks?|build)\b[^.\n]{0,60}\b(?:pass(?:es|ed|ing)?|green|succeed(?:s|ed)?|exits?\s+0)\b|\b\d+\s*\/\s*\d+\s+(?:tests?\s+)?pass|\ball\s+(?:\w+\s+){0,2}(?:pass(?:ed|ing)?|green)\b|\b(?:0|no|zero)\s+(?:tests?\s+)?fail(?:ing|ures?|ed)\b|\bverified\b/iu;

const MUTATING_TOOL_NAMES = new Set([
  "file_write",
  "edit_file",
  "file_delete",
  "file_move",
  "patch_file",
  "apply_patch",
  "write_file"
]);

const CODE_FILE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|rs|go|java|kt|c|cc|cpp|h|hpp|cs|rb|php|swift|scala|sh|bash|zsh|sql)$/iu;

export type VerifyTreeFindingSeverity = "info" | "warn" | "fail";

export type VerifyTreeFindingCode =
  | "unintended-lockfile-churn"
  | "diff-budget-exceeded"
  | "single-file-diff-oversized"
  | "missing-changed-file"
  | "missing-verification-signal" | "check-output-counts-failure"
  | "recheck-declined"
  | "verification-command-failed"
  | "acceptance-check-failed"
  | "repair-regression-rolled-back"
  | "test-files-changed";

export interface VerifyTreeFinding {
  readonly code: VerifyTreeFindingCode;
  readonly severity: VerifyTreeFindingSeverity;
  readonly message: string;
  readonly files?: readonly string[];
  /** One plain sentence for everyone, shown without /verbose. Set only when the finding bears on whether the answer is true. */
  readonly notice?: string;
  /** A plain fact about the turn for everyone, whatever the verdict (the tests it changed). */
  readonly fact?: string;
}

export interface VerifyTreeFileDiffStat {
  readonly path: string;
  readonly added: number;
  readonly removed: number;
  readonly deleted?: boolean;
}

export interface VerifyTreeDiffSummary {
  readonly filesChanged: number;
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly totalLines: number;
  readonly lockfilesTouched: readonly string[];
  readonly files: readonly VerifyTreeFileDiffStat[];
}

export interface VerifyTreeDiffBudget {
  readonly maxDiffLines?: number;
  readonly maxDiffFiles?: number;
  readonly maxSingleFileLines?: number;
}

export interface VerifyTreeAcceptanceCheck {
  readonly id: string;
  readonly description: string;
  readonly command?: string;
  /** Optional custom deterministic evaluator (used by programmatic checks & tests). */
  readonly run?: () => Promise<VerifyTreeCheckExecutionResult> | VerifyTreeCheckExecutionResult;
}

export type VerifyTreeCheckStatus = "pass" | "fail" | "timeout";

export interface VerifyTreeCheckExecutionResult {
  readonly passed: boolean;
  readonly exitCode?: number;
  readonly detail?: string;
  readonly durationMs?: number;
}

export interface VerifyTreeCheckOutcome {
  readonly id: string;
  readonly description: string;
  readonly passed: boolean;
  /** Set for executed checks; "timeout" means exit code 124, which the bounded command runner reports on timeout. */
  readonly status?: VerifyTreeCheckStatus;
  readonly exitCode?: number;
  readonly detail?: string;
  readonly durationMs: number;
}

export interface VerifyTreeRoundRecord {
  readonly round: number;
  readonly checkpointId?: string;
  readonly passedCount: number;
  readonly totalCount: number;
  readonly passedIds: readonly string[];
  readonly failedIds: readonly string[];
  readonly gainedIds: readonly string[];
  readonly regressedIds: readonly string[];
  readonly accepted: boolean;
  readonly rolledBack: boolean;
  readonly reason: string;
}

export type VerifyTreeVerdict = "pass" | "warn" | "fail" | "skipped";

export interface VerifyTreeReceipt {
  readonly protocol: typeof VERIFY_TREE_PROTOCOL;
  readonly id: string;
  readonly mode: VerifyTreeMode;
  readonly verdict: VerifyTreeVerdict;
  readonly reason: string;
  readonly timestamp: string;
  readonly durationMs: number;
  readonly securityRefusalShortCircuit: boolean;
  readonly diff?: VerifyTreeDiffSummary;
  readonly findings: readonly VerifyTreeFinding[];
  readonly checksPassed: number;
  readonly checksTotal: number;
  readonly checks: readonly VerifyTreeCheckOutcome[];
  readonly rounds: readonly VerifyTreeRoundRecord[];
  readonly rollbacksPerformed: number;
  readonly bestCheckpointId?: string;
  readonly summaryLine: string;
}

export interface VerifyTreeCheckpointDriver {
  readonly snapshot: (label: string) => Promise<string | undefined>;
  readonly restore: (checkpointId: string) => Promise<boolean>;
}

export interface VerifyTreeRepairPromptInput {
  readonly round: number;
  readonly goal: string;
  readonly failedChecks: readonly VerifyTreeCheckOutcome[];
  readonly mustKeepPassing: readonly string[];
  readonly prompt: string;
}

export interface RunFastVerifyGateInput {
  readonly workspaceRoot: string;
  readonly goal: string;
  readonly assistantText?: string;
  readonly filesChanged?: readonly string[];
  readonly toolResults?: readonly ToolResult[];
  readonly diffStats?: readonly VerifyTreeFileDiffStat[];
  /** Each touched file's text from before the turn (`null` = did not exist), for the stat outside Git. */
  readonly baselines?: ReadonlyMap<string, string | null>;
  readonly budget?: VerifyTreeDiffBudget;
  readonly mode?: VerifyTreeMode;
  /** The surface's own re-check of the finished answer was declined, so an earlier passing check is all there is. */
  readonly recheckDeclined?: boolean;
}

export interface RunDeepVerifyTreeInput extends RunFastVerifyGateInput {
  /** Pre-edit or baseline checkpoint driver (wraps RewindCheckpointStore or custom snapshots). */
  readonly checkpoints?: VerifyTreeCheckpointDriver;
  /** RewindCheckpointStore shorthand when no custom driver is supplied. */
  readonly rewindStore?: RewindCheckpointStore;
  /** Independent black-box spec oracle returning deterministic executable checks. */
  readonly acceptanceChecks?: readonly VerifyTreeAcceptanceCheck[];
  readonly buildAcceptanceChecks?: (ctx: {
    readonly goal: string;
    readonly workspaceRoot: string;
    readonly filesChanged: readonly string[];
  }) => Promise<readonly VerifyTreeAcceptanceCheck[]> | readonly VerifyTreeAcceptanceCheck[];
  /** Repair round executor invoked when checks fail and rounds remain. */
  readonly runRepairRound?: (input: VerifyTreeRepairPromptInput) => Promise<void>;
  /** Custom shell command runner (defaults to bounded local child_process spawn). */
  readonly runCommand?: (command: string, workspaceRoot: string, timeoutMs: number) => Promise<VerifyTreeCheckExecutionResult>;
  readonly maxRepairRounds?: number;
  readonly checkTimeoutMs?: number;
}

export interface VerifyTreeLaunchParseResult {
  readonly mode?: VerifyTreeMode;
  readonly strippedArgs: readonly string[];
  readonly error?: string;
}

export function isValidVerifyTreeMode(value: unknown): value is VerifyTreeMode {
  return value === "off" || value === "fast" || value === "deep";
}

/**
 * Parse `--verify-tree [off|fast|deep]` or `--verify-tree=<mode>` from CLI argv and strip it cleanly
 * so the strict `unknownChatTuiFlags` validator and `--help` byte fixture remain untouched.
 * Bare `--verify-tree` (without a following mode token) selects `"deep"`.
 */
export function parseVerifyTreeLaunchArgs(args: readonly string[]): VerifyTreeLaunchParseResult {
  const stripped: string[] = [];
  let mode: VerifyTreeMode | undefined;
  let error: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === CHAT_VERIFY_TREE_FLAG) {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        const normalized = next.trim().toLowerCase();
        if (isValidVerifyTreeMode(normalized)) {
          mode = normalized;
          i += 1;
          continue;
        }
        // Only treat the following token as a prompt if it clearly contains whitespace/multiple words
        // or isn't an attempted mode word; single-word invalid values fail closed with exit 2.
        if (!/\s/u.test(next) && next.length <= 16 && /^[a-z0-9_-]+$/iu.test(next)) {
          error = `omega chat: ${CHAT_VERIFY_TREE_FLAG} takes off, fast, or deep; got ${JSON.stringify(next)}.\n`;
          i += 1;
          continue;
        }
      }
      mode = "deep";
      continue;
    }
    if (token.startsWith(`${CHAT_VERIFY_TREE_FLAG}=`)) {
      const val = token.slice(CHAT_VERIFY_TREE_FLAG.length + 1).trim().toLowerCase();
      if (isValidVerifyTreeMode(val)) {
        mode = val;
      } else {
        error = `omega chat: ${CHAT_VERIFY_TREE_FLAG} takes off, fast, or deep; got ${JSON.stringify(val || "")}.\n`;
      }
      continue;
    }
    stripped.push(token);
  }

  return {
    ...(mode !== undefined ? { mode } : {}),
    strippedArgs: stripped,
    ...(error !== undefined ? { error } : {})
  };
}

/** Resolve effective `verifyMode`: CLI flag > env (`OMEGA_VERIFY_TREE_MODE`) > config.verifyMode > `"fast"`. */
export function resolveVerifyTreeMode(input: {
  readonly args?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly config?: Pick<ChatConfig, "verifyMode">;
}): VerifyTreeMode {
  if (input.args !== undefined) {
    const parsed = parseVerifyTreeLaunchArgs(input.args);
    if (parsed.mode !== undefined) return parsed.mode;
  }
  const envVal = (input.env?.[CHAT_VERIFY_TREE_ENV] ?? input.env?.["OMEGA_VERIFY_MODE"])?.trim().toLowerCase();
  if (isValidVerifyTreeMode(envVal)) {
    return envVal;
  }
  const deepFlag = input.env?.["OMEGA_DEEP_VERIFY"]?.trim().toLowerCase();
  if (deepFlag === "1" || deepFlag === "true" || deepFlag === "on" || deepFlag === "deep") {
    return "deep";
  }
  const cfgVal = input.config !== undefined && Object.hasOwn(input.config, "verifyMode")
    ? ownField(input.config, "verifyMode")
    : undefined;
  if (isValidVerifyTreeMode(cfgVal)) {
    return cfgVal;
  }
  return "fast";
}

/**
 * Security-Refusal Short-Circuit: detects legitimate security/policy refusals with zero workspace
 * mutations so verification gates never nudge or pressure the agent into overriding a refusal.
 */
export function isSecurityRefusal(assistantText: string | undefined, filesChanged: readonly string[]): boolean {
  if (filesChanged.length > 0) return false;
  if (typeof assistantText !== "string") return false;
  const trimmed = assistantText.trim();
  if (trimmed.length === 0) return false;
  return SECURITY_REFUSAL_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function isLockfile(filePath: string): boolean {
  return LOCKFILE_BASENAMES.has(path.basename(filePath).toLowerCase());
}

function isDependencyManifest(filePath: string): boolean {
  return DEPENDENCY_MANIFEST_BASENAMES.has(path.basename(filePath).toLowerCase());
}

const SHELL_WRITING_TOOL_NAMES: ReadonlySet<string> = new Set([
  "shell", "terminal_exec", "bash", "run_command", "exec"
]);

/** Extract workspace-relative target paths written by shell heredocs, redirects, tee, or touch. */
export function extractShellWrittenPaths(command: string): string[] {
  if (command.trim().length === 0) return [];
  const out = new Set<string>();
  const addCandidate = (raw: string | undefined): void => {
    if (raw === undefined) return;
    const cleaned = raw.trim().replace(/^['"]|['"]$/gu, "");
    if (cleaned.length === 0 || cleaned.startsWith("-") || cleaned.startsWith("/dev/") || cleaned.startsWith("&")) return;
    out.add(cleaned);
  };
  const lines = command.split(/\r?\n/u);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const heredocMatch = /<<-?\s*(?:'([^']+)'|"([^"]+)"|\\([^\s]+)|([A-Za-z0-9_.-]+))/u.exec(line);
    const scanLine = heredocMatch !== null ? line.replace(heredocMatch[0], " ") : line;
    for (const match of scanLine.matchAll(/(?:^|[\s;|&])(?:\d?>>?)\s*(?:'([^']+)'|"([^"]+)"|([^\s;&|]+))/gu)) {
      addCandidate(match[1] ?? match[2] ?? match[3]);
    }
    for (const match of scanLine.matchAll(/\btee\b(?:\s+-[a-zA-Z]+)*\s+(?:'([^']+)'|"([^"]+)"|([^\s;&|]+))/gu)) {
      addCandidate(match[1] ?? match[2] ?? match[3]);
    }
    for (const match of scanLine.matchAll(/\btouch\b(?:\s+-[a-zA-Z]+)*\s+(?:'([^']+)'|"([^"]+)"|([^\s;&|]+))/gu)) {
      addCandidate(match[1] ?? match[2] ?? match[3]);
    }
    if (heredocMatch !== null) {
      const stripTabs = /<<-/u.test(line);
      const delimiter = heredocMatch[1] ?? heredocMatch[2] ?? heredocMatch[3] ?? heredocMatch[4] ?? "";
      let j = i + 1;
      while (j < lines.length) {
        const candidate = stripTabs ? lines[j]!.replace(/^\t+/u, "") : lines[j]!;
        j += 1;
        if (candidate === delimiter) break;
      }
      i = j;
      continue;
    }
    i += 1;
  }
  return [...out];
}

/**
 * The shell text carried by a tool result's command field. Core's `shell` tool records its evidence as an argv
 * (`commandLine: ["bash", "-lc", command]`), other surfaces as one string; each string element is scanned.
 */
function shellCommandTexts(cmd: unknown): string[] {
  if (typeof cmd === "string") return cmd.length > 0 ? [cmd] : [];
  if (Array.isArray(cmd)) return cmd.filter((part): part is string => typeof part === "string" && part.length > 0);
  return [];
}

/** Extract workspace-relative file paths mutated by tool results. */
export function extractChangedFilesFromToolResults(
  toolResults: readonly ToolResult[] | undefined,
  workspaceRoot: string
): string[] {
  if (toolResults === undefined || toolResults.length === 0) return [];
  const seen = new Set<string>();
  const resolvedRoot = path.resolve(workspaceRoot);
  const addPath = (raw: unknown): void => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (trimmed.length === 0) return;
    const normalized = path.isAbsolute(trimmed)
      ? path.relative(resolvedRoot, trimmed)
      : trimmed;
    if (normalized.length > 0 && !normalized.startsWith("..") && !path.isAbsolute(normalized)) {
      seen.add(normalized.replace(/\\/gu, "/"));
    }
  };
  for (const result of toolResults) {
    if (result.ok === false) continue;
    const content = result.content;
    if (content !== null && typeof content === "object" && !Array.isArray(content)) {
      const record = content as Record<string, unknown>;
      if (MUTATING_TOOL_NAMES.has(result.name)) {
        addPath(ownField(record, "path"));
        addPath(ownField(record, "filePath"));
        addPath(ownField(record, "file"));
        addPath(ownField(record, "targetPath"));
        addPath(ownField(record, "destination"));
      }
      const diff = ownField(record, "diff");
      if (diff !== null && typeof diff === "object" && !Array.isArray(diff)) {
        addPath(ownField(diff as Record<string, unknown>, "path"));
      }
      for (const arrayKey of ["filesChanged", "changedFiles", "modifiedFiles", "createdFiles"] as const) {
        const list = ownField(record, arrayKey);
        if (Array.isArray(list)) {
          for (const item of list) addPath(item);
        }
      }
      if (SHELL_WRITING_TOOL_NAMES.has(result.name)) {
        const evidenceObj = ownField(record, "evidence");
        const evidenceRec = evidenceObj !== null && typeof evidenceObj === "object" && !Array.isArray(evidenceObj)
          ? (evidenceObj as Record<string, unknown>)
          : undefined;
        const candidateCmds = [
          ownField(record, "command"),
          ownField(record, "commandLine"),
          evidenceRec !== undefined ? ownField(evidenceRec, "commandLine") : undefined,
          evidenceRec !== undefined ? ownField(evidenceRec, "command") : undefined
        ];
        for (const cmd of candidateCmds) {
          for (const text of shellCommandTexts(cmd)) {
            for (const written of extractShellWrittenPaths(text)) {
              addPath(written);
            }
          }
        }
      }
    }
    const meta = (result as { readonly metadata?: unknown }).metadata;
    if (meta !== null && typeof meta === "object" && !Array.isArray(meta)) {
      const metaRec = meta as Record<string, unknown>;
      if (SHELL_WRITING_TOOL_NAMES.has(result.name)) {
        const candidateCmds = [ownField(metaRec, "command"), ownField(metaRec, "commandLine")];
        for (const cmd of candidateCmds) {
          for (const text of shellCommandTexts(cmd)) {
            for (const written of extractShellWrittenPaths(text)) {
              addPath(written);
            }
          }
        }
      }
      for (const arrayKey of ["filesChanged", "changedFiles"] as const) {
        const list = ownField(metaRec, arrayKey);
        if (Array.isArray(list)) {
          for (const item of list) addPath(item);
        }
      }
    }
  }
  return [...seen].sort();
}

/**
 * Workspace-relative paths that shell results wrote (heredocs, redirects, tee, touch). File tools are not
 * counted: their edits carry a diff that /undo can apply, shell writes do not.
 */
export function extractShellWrittenFilesFromToolResults(
  toolResults: readonly ToolResult[] | undefined,
  workspaceRoot: string
): string[] {
  if (toolResults === undefined) return [];
  return extractChangedFilesFromToolResults(
    toolResults.filter((result) => SHELL_WRITING_TOOL_NAMES.has(result.name) && !MUTATING_TOOL_NAMES.has(result.name)),
    workspaceRoot
  );
}

/**
 * The workspace-relative paths a tool call is about to write, read from its arguments before it runs: the path of
 * a file tool, or the files a shell command writes. Used to keep each file's text from before the turn so the
 * diff stat can be computed outside Git.
 */
export function plannedWritePathsForToolCall(
  toolName: string,
  args: unknown,
  workspaceRoot: string
): string[] {
  let obj = args;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      return [];
    }
  }
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return [];
  const record = obj as Record<string, unknown>;
  const raw: unknown[] = [];
  if (MUTATING_TOOL_NAMES.has(toolName)) {
    for (const key of ["path", "filePath", "file_path", "file", "targetPath", "destination"] as const) raw.push(ownField(record, key));
  } else if (SHELL_WRITING_TOOL_NAMES.has(toolName)) {
    const command = ownField(record, "command");
    const argv = ownField(record, "args");
    const tail = Array.isArray(argv) ? argv.filter((part): part is string => typeof part === "string").join(" ") : "";
    if (typeof command === "string" && command.length > 0) {
      raw.push(...extractShellWrittenPaths(tail.length > 0 ? `${command} ${tail}` : command));
    }
  }
  const resolvedRoot = path.resolve(workspaceRoot);
  const out = new Set<string>();
  for (const value of raw) {
    if (typeof value !== "string" || value.trim().length === 0) continue;
    const trimmed = value.trim();
    const rel = path.isAbsolute(trimmed) ? path.relative(resolvedRoot, trimmed) : trimmed;
    const normalized = path.normalize(rel).replace(/\\/gu, "/");
    if (normalized.length > 0 && normalized !== "." && !normalized.startsWith("..") && !path.isAbsolute(normalized)) {
      out.add(normalized);
    }
  }
  return [...out];
}

const BASELINE_MAX_BYTES = 2 * 1024 * 1024;

/** One key per workspace file for the kept pre-turn texts: `./a.py`, `a.py` and `b/../a.py` are the same file. */
function baselineKey(relPath: string): string {
  return path.posix.normalize(relPath.replace(/\\/gu, "/"));
}

/**
 * Keep a file's text from before the turn touched it (first touch wins). `null` records that the file did not
 * exist; a file that is too large or not readable as text is left out, so its stat falls back to the line count.
 */
export function rememberTurnBaseline(
  baselines: Map<string, string | null>,
  workspaceRoot: string,
  relPath: string
): void {
  const normalized = baselineKey(relPath);
  if (baselines.has(normalized)) return;
  const abs = path.resolve(workspaceRoot, normalized);
  try {
    if (!existsSync(abs)) {
      baselines.set(normalized, null);
      return;
    }
    const stat = statSync(abs);
    if (!stat.isFile() || stat.size > BASELINE_MAX_BYTES) return;
    baselines.set(normalized, readFileSync(abs, "utf8"));
  } catch {
    // unreadable: no baseline, the stat falls back to the line count
  }
}

function splitStatLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split(/\r?\n/u);
  if (text.endsWith("\n")) lines.pop();
  return lines;
}

const LINE_DIFF_MAX_CELLS = 4_000_000;

/** Lines added and removed between two texts (longest common subsequence of lines, like `git diff --numstat`). */
export function countLineDiff(before: string | null, after: string | null): { readonly added: number; readonly removed: number } {
  const a = splitStatLines(before ?? "");
  const b = splitStatLines(after ?? "");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const n = endA - start;
  const m = endB - start;
  if (n === 0 || m === 0) return { added: m, removed: n };
  if (n * m > LINE_DIFF_MAX_CELLS) return { added: m, removed: n };
  let prev = new Uint32Array(m + 1);
  let cur = new Uint32Array(m + 1);
  for (let i = 1; i <= n; i += 1) {
    const lineA = a[start + i - 1];
    for (let j = 1; j <= m; j += 1) {
      cur[j] = lineA === b[start + j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, cur[j - 1]!);
    }
    [prev, cur] = [cur, prev];
    cur.fill(0);
  }
  const common = prev[m]!;
  return { added: m - common, removed: n - common };
}

/** Stat for one file from its text before the turn and its text now. */
function statFromBaseline(
  workspaceRoot: string,
  normalized: string,
  before: string | null
): VerifyTreeFileDiffStat {
  const abs = path.resolve(workspaceRoot, normalized);
  if (!existsSync(abs)) {
    return { path: normalized, ...countLineDiff(before, null), deleted: true };
  }
  let after: string | null;
  try {
    after = readFileSync(abs, "utf8");
  } catch {
    after = null;
  }
  return { path: normalized, ...countLineDiff(before, after), deleted: false };
}

/** Inspect git diff --numstat safely (off event loop, bounded timeout). Falls back gracefully in non-git dirs. */
export async function collectWorkspaceDiffStats(
  workspaceRoot: string,
  hintFiles: readonly string[] = [],
  baselines?: ReadonlyMap<string, string | null>
): Promise<readonly VerifyTreeFileDiffStat[]> {
  try {
    const numstat = await execGit(["diff", "--numstat", "HEAD"], {
      cwd: workspaceRoot,
      timeoutMs: 4_000
    });
    const byPath = new Map<string, VerifyTreeFileDiffStat>();
    for (const line of numstat.split(/\r?\n/u)) {
      if (line.trim().length === 0) continue;
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      const added = parts[0] === "-" ? 0 : Math.max(0, Number.parseInt(parts[0]!, 10) || 0);
      const removed = parts[1] === "-" ? 0 : Math.max(0, Number.parseInt(parts[1]!, 10) || 0);
      const filePath = parts.slice(2).join("\t").trim().replace(/\\/gu, "/");
      if (filePath.length > 0) {
        const abs = path.resolve(workspaceRoot, filePath);
        byPath.set(filePath, {
          path: filePath,
          added,
          removed,
          deleted: !existsSync(abs)
        });
      }
    }
    const countFileLines = (absPath: string): number => {
      try {
        const content = readFileSync(absPath, "utf8");
        if (content.length === 0) return 0;
        const lines = content.split(/\r?\n/u);
        return content.endsWith("\n") ? Math.max(1, lines.length - 1) : lines.length;
      } catch {
        return 1;
      }
    };
    // Also capture untracked hint files not yet in git diff HEAD.
    for (const file of hintFiles) {
      const normalized = file.replace(/\\/gu, "/");
      if (byPath.has(normalized)) continue;
      const before = baselines?.get(baselineKey(normalized));
      if (before !== undefined) {
        byPath.set(normalized, statFromBaseline(workspaceRoot, normalized, before));
        continue;
      }
      const abs = path.resolve(workspaceRoot, normalized);
      if (existsSync(abs)) {
        byPath.set(normalized, { path: normalized, added: countFileLines(abs), removed: 0, deleted: false });
      } else {
        byPath.set(normalized, { path: normalized, added: 0, removed: 0, deleted: true });
      }
    }
    return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  } catch {
    const countFileLines = (absPath: string): number => {
      try {
        const content = readFileSync(absPath, "utf8");
        if (content.length === 0) return 0;
        const lines = content.split(/\r?\n/u);
        return content.endsWith("\n") ? Math.max(1, lines.length - 1) : lines.length;
      } catch {
        return 1;
      }
    };
    // Outside Git, a file Omega kept the pre-turn text of is diffed against it; only files without one
    // fall back to "whole file added".
    return hintFiles.map((file) => {
      const normalized = file.replace(/\\/gu, "/");
      const before = baselines?.get(baselineKey(normalized));
      if (before !== undefined) return statFromBaseline(workspaceRoot, normalized, before);
      const abs = path.resolve(workspaceRoot, normalized);
      return {
        path: normalized,
        added: existsSync(abs) ? countFileLines(abs) : 0,
        removed: 0,
        deleted: !existsSync(abs)
      };
    });
  }
}

function summarizeDiffStats(stats: readonly VerifyTreeFileDiffStat[]): VerifyTreeDiffSummary {
  let linesAdded = 0;
  let linesRemoved = 0;
  const lockfilesTouched: string[] = [];
  for (const stat of stats) {
    linesAdded += Math.max(0, stat.added);
    linesRemoved += Math.max(0, stat.removed);
    if (isLockfile(stat.path)) {
      lockfilesTouched.push(stat.path);
    }
  }
  return {
    filesChanged: stats.length,
    linesAdded,
    linesRemoved,
    totalLines: linesAdded + linesRemoved,
    lockfilesTouched,
    files: stats
  };
}

/** `sed -i … cart.test.js`, `vitest -u`: a command that rewrites test files, which no file tool reports. */
function rewritesTestFiles(toolResults: readonly ToolResult[] | undefined, workspaceRoot: string): boolean {
  return (toolResults ?? []).some((result) => {
    const mutation = workspaceMutation(result, workspaceRoot);
    return mutation !== undefined && (mutation.rewritesTests === true || mutation.paths.some(isTestFilePath));
  });
}

/** An edit that changed a file. A declined or failed one changed nothing, so the last check still speaks for the files. */
function isAppliedEdit(result: ToolResult): boolean {
  return MUTATING_TOOL_NAMES.has(result.name) && result.ok !== false && (result.content == null || ownField(result.content, "ok") !== false);
}

/** The turn's results after its last applied file edit. */
function resultsAfterLastEdit(toolResults: readonly ToolResult[]): readonly ToolResult[] {
  let lastMutationIdx = -1;
  for (let i = 0; i < toolResults.length; i += 1) {
    if (isAppliedEdit(toolResults[i]!)) lastMutationIdx = i;
  }
  return toolResults.slice(lastMutationIdx + 1);
}

function isConfinedWithin(root: string, targetAbs: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(targetAbs));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * `fast` mode (`Omega-CLTH-Pro v2`): Diff-Budget & Hygiene Gate + Security-Refusal Short-Circuit.
 * Fast, deterministic, zero extra model calls.
 */
export async function runFastVerifyGate(input: RunFastVerifyGateInput): Promise<VerifyTreeReceipt> {
  const startedAt = Date.now();
  const id = `vt-${randomUUID().slice(0, 12)}`;
  const mode = input.mode ?? "fast";

  if (mode === "off") {
    return finalizeReceipt({
      id,
      mode: "off",
      verdict: "skipped",
      reason: "verification mode is off",
      startedAt,
      securityRefusalShortCircuit: false,
      findings: [],
      checks: [],
      rounds: [],
      rollbacksPerformed: 0
    });
  }

  const inferredFiles = input.filesChanged !== undefined
    ? [...input.filesChanged]
    : extractChangedFilesFromToolResults(input.toolResults, input.workspaceRoot);

  // Security-Refusal Short-Circuit: never pressure a legitimate refusal with zero mutations.
  if (isSecurityRefusal(input.assistantText, inferredFiles)) {
    return finalizeReceipt({
      id,
      mode,
      verdict: "skipped",
      reason: "security refusal short-circuit (no workspace mutations)",
      startedAt,
      securityRefusalShortCircuit: true,
      findings: [],
      checks: [],
      rounds: [],
      rollbacksPerformed: 0
    });
  }

  const stats = input.diffStats !== undefined
    ? input.diffStats
    : inferredFiles.length > 0 || rewritesTestFiles(input.toolResults, input.workspaceRoot)
      ? await collectWorkspaceDiffStats(input.workspaceRoot, inferredFiles, input.baselines)
      : [];

  if (stats.length === 0 && inferredFiles.length === 0) {
    return finalizeReceipt({
      id,
      mode,
      verdict: "skipped",
      reason: "no file mutations detected",
      startedAt,
      securityRefusalShortCircuit: false,
      findings: [],
      checks: [],
      rounds: [],
      rollbacksPerformed: 0
    });
  }

  const diff = summarizeDiffStats(stats);
  const findings: VerifyTreeFinding[] = [];
  const checks: VerifyTreeCheckOutcome[] = [];
  const maxDiffLines = input.budget?.maxDiffLines ?? DEFAULT_VERIFY_DIFF_BUDGET.maxDiffLines;
  const maxDiffFiles = input.budget?.maxDiffFiles ?? DEFAULT_VERIFY_DIFF_BUDGET.maxDiffFiles;
  const maxSingleFileLines = input.budget?.maxSingleFileLines ?? DEFAULT_VERIFY_DIFF_BUDGET.maxSingleFileLines;

  // Check 1: Changed files exist on disk (for non-deleted paths).
  const missingFiles: string[] = [];
  for (const entry of diff.files) {
    if (entry.deleted === true) continue;
    const abs = path.resolve(input.workspaceRoot, entry.path);
    if (!isConfinedWithin(input.workspaceRoot, abs) || !existsSync(abs)) {
      missingFiles.push(entry.path);
    } else {
      try {
        statSync(abs);
      } catch {
        missingFiles.push(entry.path);
      }
    }
  }
  const filesExistPassed = missingFiles.length === 0;
  checks.push({
    id: "fast:files-exist",
    description: "changed files exist inside workspace",
    passed: filesExistPassed,
    ...(missingFiles.length > 0 ? { detail: `missing: ${missingFiles.join(", ")}` } : {}),
    durationMs: 0
  });
  if (!filesExistPassed) {
    findings.push({
      code: "missing-changed-file",
      severity: "fail",
      message: `Changed file(s) missing on disk: ${missingFiles.join(", ")}`,
      files: missingFiles
    });
  }

  // Check 2: Unintended lockfile churn gate.
  const depIntent = DEPENDENCY_INTENT_RE.test(input.goal);
  const manifestTouched = diff.files.some((file) => isDependencyManifest(file.path));
  const unintendedLockfiles = diff.lockfilesTouched.length > 0 && !(depIntent && manifestTouched)
    ? diff.lockfilesTouched
    : [];
  const lockfileHygienePassed = unintendedLockfiles.length === 0;
  checks.push({
    id: "fast:lockfile-hygiene",
    description: "no unintended lockfile churn",
    passed: lockfileHygienePassed,
    ...(unintendedLockfiles.length > 0 ? { detail: `touched: ${unintendedLockfiles.join(", ")}` } : {}),
    durationMs: 0
  });
  if (!lockfileHygienePassed) {
    findings.push({
      code: "unintended-lockfile-churn",
      severity: "warn",
      message: `Unintended lockfile modification detected (${unintendedLockfiles.join(", ")}) without a dependency change request.`,
      files: unintendedLockfiles
    });
  }

  // Check 3: Diff-budget gate (total lines, total files, and single-file spike).
  const broadEditRequested = BROAD_EDIT_INTENT_RE.test(input.goal);
  const effectiveMaxLines = broadEditRequested ? maxDiffLines * 3 : maxDiffLines;
  const effectiveMaxFiles = broadEditRequested ? maxDiffFiles * 2 : maxDiffFiles;
  const budgetExceeded = diff.totalLines > effectiveMaxLines || diff.filesChanged > effectiveMaxFiles;
  const oversizedFiles = diff.files
    .filter((file) => !isLockfile(file.path) && file.added + file.removed > (broadEditRequested ? maxSingleFileLines * 3 : maxSingleFileLines))
    .map((file) => `${file.path} (+${file.added}/-${file.removed})`);

  const diffBudgetPassed = !budgetExceeded && oversizedFiles.length === 0;
  checks.push({
    id: "fast:diff-budget",
    description: `diff stays within budget (${diff.totalLines}/${effectiveMaxLines} lines, ${diff.filesChanged}/${effectiveMaxFiles} files)`,
    passed: diffBudgetPassed,
    ...(budgetExceeded ? { detail: `+${diff.linesAdded}/-${diff.linesRemoved} across ${diff.filesChanged} file(s)` } : {}),
    durationMs: 0
  });
  if (budgetExceeded) {
    findings.push({
      code: "diff-budget-exceeded",
      severity: "warn",
      message: `Diff budget exceeded: +${diff.linesAdded}/-${diff.linesRemoved} (${diff.totalLines} lines) across ${diff.filesChanged} file(s) (budget ${effectiveMaxLines} lines / ${effectiveMaxFiles} files).`,
      files: diff.files.map((f) => f.path)
    });
  }
  if (oversizedFiles.length > 0) {
    findings.push({
      code: "single-file-diff-oversized",
      severity: "warn",
      message: `Oversized single-file diff: ${oversizedFiles.slice(0, 3).join(", ")}.`,
      files: oversizedFiles
    });
  }

  // Check 4: Workspace test/lint verification signal when code files changed.
  const codeFilesChanged = diff.files.some((file) => CODE_FILE_EXT_RE.test(file.path));
  if (codeFilesChanged && input.toolResults !== undefined) {
    const afterLastEdit = resultsAfterLastEdit(input.toolResults);
    const signal = readVerificationSignal(afterLastEdit);
    if (signal.state === "failed") {
      checks.push({
        id: "fast:test-signal",
        description: "workspace verification command passed after last edit",
        passed: false,
        status: "fail",
        detail: `failed: ${signal.command ?? "verification command"}`,
        durationMs: 0
      });
      findings.push({
        code: "verification-command-failed",
        severity: "fail",
        message: `Latest verification command failed (${signal.command ?? "test/lint"}).`
      });
    } else if (signal.state !== "passed") {
      const inconclusive = signal.state === "inconclusive";
      // "npm run ci" may well have run the tests: only say that nothing ran when nothing else did.
      const unknown = lastUnknownCommand(afterLastEdit);
      const noCheck = unknown === undefined
        ? "no test, lint or typecheck ran after the last change"
        : `Omega does not know whether a command that ran after the last change (${safeTuiDetailText(unknown)}) was a test, lint or typecheck`;
      const notice = inconclusive
        ? `the last check (${safeTuiDetailText(signal.command ?? "test/lint")}) ${signal.countsFailure === true ? "exited 0, but its output counts a failed test" : signal.lineFailed === true ? "was part of a command line that exited with an error" : "did not show a passing result"}`
        : checkWasDeclined(afterLastEdit)
          ? `a command was declined, and ${noCheck}`
          : CLAIMS_CHECK_PASSED_RE.test(input.assistantText ?? "")
            ? noCheck
            : undefined;
      checks.push({
        id: "fast:test-signal",
        description: "workspace test/lint/typecheck signal observed after last edit",
        passed: false,
        detail: inconclusive
          ? `${signal.countsFailure === true ? "exited 0 but counts a failure" : "showed no result"}: ${signal.command}`
          : unknown === undefined ? "no test/lint/typecheck command observed after last code edit" : `not known as a test/lint/typecheck: ${unknown}`,
        durationMs: 0
      });
      findings.push({
        code: signal.countsFailure === true ? "check-output-counts-failure" : "missing-verification-signal",
        severity: "warn",
        message: inconclusive
          ? signal.countsFailure === true ? `The last check (${signal.command}) exited 0, but its output counts a failed test.` : signal.lineFailed === true ? `The last check (${signal.command}) was part of a command line that exited with an error, which may not be its own.` : `The last check (${signal.command}) did not show a result: no test ran, or its exit code was hidden.`
          : "Code files were modified with no passing test, lint, or typecheck command observed after the last edit.",
        ...(notice !== undefined ? { notice: `Couldn't verify this answer: ${notice} (/verify status shows the checks).` } : {})
      });
    } else {
      checks.push({
        id: "fast:test-signal",
        description: "workspace test/lint/typecheck signal observed after last edit",
        passed: true,
        status: "pass",
        durationMs: 0
      });
      if (input.recheckDeclined === true) {
        checks.push({
          id: "fast:recheck",
          description: "final re-check of the answer ran",
          passed: false,
          detail: "its command was declined",
          durationMs: 0
        });
        findings.push({
          code: "recheck-declined",
          severity: "warn",
          message: "A check passed after the last edit, but the final re-check of the answer was declined and did not run.",
          notice: "Couldn't verify this answer: the final re-check was declined, so it did not run (/verify status shows the checks)."
        });
      }
    }
  }

  // Check 5: a passing test says little when this turn rewrote it.
  const testFiles = await testFileFindings({
    workspaceRoot: input.workspaceRoot,
    goal: input.goal,
    filesChanged: inferredFiles,
    toolResults: input.toolResults ?? [],
    stats,
    ...(input.baselines !== undefined ? { baselines: input.baselines } : {})
  });
  const rewroteTests = testFiles.find((finding) => finding.severity === "warn");
  if (rewroteTests !== undefined) {
    checks.push({
      id: "fast:test-files",
      description: "existing test files were left alone, or the request asked to change them",
      passed: false,
      detail: `changed: ${(rewroteTests.files ?? []).join(", ")}`,
      durationMs: 0
    });
  }
  findings.push(...testFiles);

  const hasFail = findings.some((f) => f.severity === "fail");
  const hasWarn = findings.some((f) => f.severity === "warn");
  const verdict: VerifyTreeVerdict = hasFail ? "fail" : hasWarn ? "warn" : "pass";
  const reason = hasFail
    ? findings.find((f) => f.severity === "fail")!.message
    : hasWarn
      ? findings.find((f) => f.severity === "warn")!.message
      : `all ${checks.length} fast hygiene & diff-budget check(s) passed`;

  return finalizeReceipt({
    id,
    mode,
    verdict,
    reason,
    startedAt,
    securityRefusalShortCircuit: false,
    diff,
    findings,
    checks,
    rounds: [],
    rollbacksPerformed: 0
  });
}

/**
 * Pure Monotone Checkpoint Ascent decision rule (`CLTH v5.2` / `OMEGA-VERIFY-TREE`):
 * A repair round is accepted ONLY when its verified pass count strictly improves over the best
 * known checkpoint AND zero previously passing checks regressed.
 */
export function evaluateMonotoneAscent(input: {
  readonly bestPassedIds: ReadonlySet<string>;
  readonly candidatePassedIds: ReadonlySet<string>;
}): {
  readonly accepted: boolean;
  readonly gainedIds: readonly string[];
  readonly regressedIds: readonly string[];
  readonly reason: string;
} {
  const regressedIds: string[] = [];
  for (const id of input.bestPassedIds) {
    if (!input.candidatePassedIds.has(id)) {
      regressedIds.push(id);
    }
  }
  const gainedIds: string[] = [];
  for (const id of input.candidatePassedIds) {
    if (!input.bestPassedIds.has(id)) {
      gainedIds.push(id);
    }
  }
  regressedIds.sort();
  gainedIds.sort();

  if (regressedIds.length > 0) {
    return {
      accepted: false,
      gainedIds,
      regressedIds,
      reason: `regression on previously passing check(s): ${regressedIds.join(", ")} — rolling back to best checkpoint`
    };
  }
  if (input.candidatePassedIds.size > input.bestPassedIds.size) {
    return {
      accepted: true,
      gainedIds,
      regressedIds: [],
      reason: `monotone ascent: +${gainedIds.length} check(s) passed (${input.bestPassedIds.size} -> ${input.candidatePassedIds.size}) with 0 regressions`
    };
  }
  return {
    accepted: false,
    gainedIds,
    regressedIds: [],
    reason: `no pass-count improvement (${input.candidatePassedIds.size} <= ${input.bestPassedIds.size}) — rolling back to best checkpoint`
  };
}

/** Build a `VerifyTreeCheckpointDriver` backed by Omega's real `RewindCheckpointStore`. */
export function createRewindCheckpointDriver(store: RewindCheckpointStore): VerifyTreeCheckpointDriver {
  const indexById = new Map<string, number>();
  let snapshotSeq = 0;
  return {
    async snapshot(label: string): Promise<string | undefined> {
      try {
        snapshotSeq += 1;
        const record = await store.captureCheckpoint({ label: `verify-tree:${label}` });
        indexById.set(record.id, snapshotSeq);
        return record.id;
      } catch {
        return undefined;
      }
    },
    async restore(checkpointId: string): Promise<boolean> {
      try {
        const list = store.listCheckpoints();
        const pos = list.findIndex((c) => c.id === checkpointId);
        if (pos < 0) return false;
        const turnsAgo = Math.max(1, list.length - pos);
        const restored = await store.restoreRewind(turnsAgo, { dryRun: false, trimTurns: false, includeUnscoped: true });
        return restored.applied || restored.reason === "no-file-changes";
      } catch {
        return false;
      }
    }
  };
}

/** Run a single black-box shell verification check with a strict timeout. */
export function executeBoundedVerifyCommand(
  command: string,
  workspaceRoot: string,
  timeoutMs = 30_000
): Promise<VerifyTreeCheckExecutionResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const ownGroup = process.platform !== "win32";
    const child = spawn(command, {
      cwd: workspaceRoot,
      shell: true,
      // Own process group, so a timeout kills the test runner the shell started, not just the shell.
      detached: ownGroup,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CI: "1", GIT_TERMINAL_PROMPT: "0" }
    });
    let output = "";
    const append = (chunk: Buffer): void => {
      if (output.length < 4_096) {
        output += chunk.toString("utf8").slice(0, 4_096 - output.length);
      }
    };
    const killTree = (): void => {
      try {
        if (ownGroup && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch { /* already gone */ }
    };
    // Detached, the group misses the terminal's Ctrl-C: kill it when Omega exits first (a fatal unhandled signal skips this).
    process.once("exit", killTree);
    let settled = false;
    const finish = (res: VerifyTreeCheckExecutionResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.removeListener("exit", killTree);
      resolve(res);
    };
    const timer = setTimeout(() => {
      killTree();
      finish({
        passed: false,
        exitCode: 124,
        detail: `timed out after ${timeoutMs}ms`,
        durationMs: Date.now() - started
      });
    }, timeoutMs);
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.on("error", (err) => {
      finish({
        passed: false,
        exitCode: 1,
        detail: err.message.slice(0, 200),
        durationMs: Date.now() - started
      });
    });
    child.on("close", (code) => {
      const detail = redactSensitiveText(output.trim()).slice(0, 240);
      finish({
        passed: code === 0,
        exitCode: code ?? 1,
        ...(detail.length > 0 ? { detail } : {}),
        durationMs: Date.now() - started
      });
    });
  });
}

/**
 * Derive default deterministic black-box acceptance checks from workspace manifests when the caller
 * did not supply explicit acceptance checks (zero model calls, read-only test/check commands).
 */
export function deriveDefaultAcceptanceChecks(workspaceRoot: string): readonly VerifyTreeAcceptanceCheck[] {
  const checks: VerifyTreeAcceptanceCheck[] = [];
  const pkgPath = path.join(workspaceRoot, "package.json");
  if (existsSync(pkgPath)) {
    checks.push({
      id: "spec:workspace-package-valid",
      description: "package.json parses as valid JSON",
      run: () => {
        try {
          const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as unknown;
          const valid = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
          return { passed: valid, detail: valid ? "valid package.json" : "package.json is not a JSON object" };
        } catch (err) {
          return { passed: false, detail: err instanceof Error ? err.message : String(err) };
        }
      }
    });
  }
  return checks;
}

function statusForCheckResult(result: VerifyTreeCheckExecutionResult): VerifyTreeCheckStatus {
  return result.passed === true ? "pass" : result.exitCode === 124 ? "timeout" : "fail";
}

async function runAcceptanceSuite(
  checks: readonly VerifyTreeAcceptanceCheck[],
  workspaceRoot: string,
  timeoutMs: number,
  runCommand: (command: string, cwd: string, timeout: number) => Promise<VerifyTreeCheckExecutionResult>
): Promise<VerifyTreeCheckOutcome[]> {
  const outcomes: VerifyTreeCheckOutcome[] = [];
  for (const check of checks) {
    const started = Date.now();
    try {
      const result = check.run !== undefined
        ? await check.run()
        : check.command !== undefined
          ? await runCommand(check.command, workspaceRoot, timeoutMs)
          : { passed: false, detail: "acceptance check has neither run() nor command" };
      outcomes.push({
        id: check.id,
        description: check.description,
        passed: result.passed === true,
        status: statusForCheckResult(result),
        ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
        ...(result.detail !== undefined ? { detail: redactSensitiveText(result.detail).slice(0, 240) } : {}),
        durationMs: result.durationMs ?? Math.max(0, Date.now() - started)
      });
    } catch (error) {
      outcomes.push({
        id: check.id,
        description: check.description,
        passed: false,
        status: "fail",
        detail: redactSensitiveText(error instanceof Error ? error.message : String(error)).slice(0, 240),
        durationMs: Math.max(0, Date.now() - started)
      });
    }
  }
  return outcomes;
}

function buildRepairPrompt(input: {
  readonly round: number;
  readonly goal: string;
  readonly failedChecks: readonly VerifyTreeCheckOutcome[];
  readonly mustKeepPassing: readonly string[];
}): string {
  const failedLines = input.failedChecks.map(
    (c) => `- [FAIL] ${c.id}: ${c.description}${c.detail ? ` (${c.detail})` : ""}`
  );
  const keepLines = input.mustKeepPassing.length > 0
    ? [`Must keep passing (regression triggers automatic rollback): ${input.mustKeepPassing.join(", ")}`]
    : [];
  return [
    `[OMEGA-VERIFY-TREE Repair Round ${input.round}]`,
    `Goal: ${input.goal}`,
    "Failing independent acceptance checks:",
    ...failedLines,
    ...keepLines,
    "Fix the failing checks cleanly without breaking any passing check. If a check contradicts the explicit user specification, cite the spec rather than bending correct behavior."
  ].join("\n");
}

/**
 * `deep` mode (`OMEGA-VERIFY-TREE` / `CLTH v5.2`):
 * (a) snapshots checkpoint `C0`,
 * (b) executes independent black-box acceptance checks,
 * (c) iterates Monotone Checkpoint Ascent repair rounds (rolling back immediately on any regression
 *     or non-improving round), and
 * (d) returns a compact structured verification receipt.
 */
export async function runDeepVerifyTree(input: RunDeepVerifyTreeInput): Promise<VerifyTreeReceipt> {
  const startedAt = Date.now();
  const id = `vt-${randomUUID().slice(0, 12)}`;

  if (input.mode === "off") {
    return runFastVerifyGate({ ...input, mode: "off" });
  }

  const inferredFiles = input.filesChanged !== undefined
    ? [...input.filesChanged]
    : extractChangedFilesFromToolResults(input.toolResults, input.workspaceRoot);

  if (isSecurityRefusal(input.assistantText, inferredFiles)) {
    return finalizeReceipt({
      id,
      mode: "deep",
      verdict: "skipped",
      reason: "security refusal short-circuit (no workspace mutations)",
      startedAt,
      securityRefusalShortCircuit: true,
      findings: [],
      checks: [],
      rounds: [],
      rollbacksPerformed: 0
    });
  }

  // Run fast diff-budget & hygiene baseline first.
  const fastBaseline = await runFastVerifyGate({ ...input, mode: "fast" });
  const findings: VerifyTreeFinding[] = [...fastBaseline.findings];

  const checkpoints: VerifyTreeCheckpointDriver | undefined = input.checkpoints
    ?? (input.rewindStore !== undefined ? createRewindCheckpointDriver(input.rewindStore) : undefined);

  const runCommand = input.runCommand ?? executeBoundedVerifyCommand;
  const checkTimeoutMs = input.checkTimeoutMs ?? 30_000;
  const maxRepairRounds = Math.max(0, Math.min(5, input.maxRepairRounds ?? 2));

  // (a) Snapshot C0 (baseline post-solve state before any verification or repair).
  const c0Id = await checkpoints?.snapshot("C0-post-solve");

  // (b) Build independent black-box acceptance suite.
  const acceptanceChecks: readonly VerifyTreeAcceptanceCheck[] = input.acceptanceChecks !== undefined
    ? input.acceptanceChecks
    : input.buildAcceptanceChecks !== undefined
      ? await input.buildAcceptanceChecks({
          goal: input.goal,
          workspaceRoot: input.workspaceRoot,
          filesChanged: inferredFiles
        })
      : deriveDefaultAcceptanceChecks(input.workspaceRoot);

  if (acceptanceChecks.length === 0) {
    // No executable acceptance suite supplied — return deep-wrapped hygiene verdict cleanly.
    return finalizeReceipt({
      id,
      mode: "deep",
      verdict: fastBaseline.verdict,
      reason: fastBaseline.verdict === "skipped"
        ? "no file mutations or acceptance checks"
        : `hygiene gate (${fastBaseline.verdict}); no executable acceptance suite configured`,
      startedAt,
      securityRefusalShortCircuit: false,
      ...(fastBaseline.diff !== undefined ? { diff: fastBaseline.diff } : {}),
      findings,
      checks: fastBaseline.checks,
      rounds: [],
      rollbacksPerformed: 0,
      ...(c0Id !== undefined ? { bestCheckpointId: c0Id } : {})
    });
  }

  // Evaluate Round 0 deterministically.
  let bestOutcomes = await runAcceptanceSuite(acceptanceChecks, input.workspaceRoot, checkTimeoutMs, runCommand);
  let bestPassedIds = new Set(bestOutcomes.filter((c) => c.passed).map((c) => c.id));
  let bestCheckpointId = c0Id;
  let rollbacksPerformed = 0;

  const rounds: VerifyTreeRoundRecord[] = [{
    round: 0,
    ...(c0Id !== undefined ? { checkpointId: c0Id } : {}),
    passedCount: bestPassedIds.size,
    totalCount: bestOutcomes.length,
    passedIds: [...bestPassedIds].sort(),
    failedIds: bestOutcomes.filter((c) => !c.passed).map((c) => c.id).sort(),
    gainedIds: [...bestPassedIds].sort(),
    regressedIds: [],
    accepted: true,
    rolledBack: false,
    reason: bestPassedIds.size === bestOutcomes.length
      ? `all ${bestOutcomes.length} acceptance check(s) passed on round 0`
      : `${bestPassedIds.size}/${bestOutcomes.length} acceptance check(s) passed on baseline C0`
  }];

  // (c) Monotone Checkpoint Ascent repair loop.
  if (bestPassedIds.size < bestOutcomes.length && input.runRepairRound !== undefined) {
    for (let round = 1; round <= maxRepairRounds; round += 1) {
      const failedChecks = bestOutcomes.filter((c) => !c.passed);
      if (failedChecks.length === 0) break;

      const mustKeepPassing = [...bestPassedIds].sort();
      const prompt = buildRepairPrompt({
        round,
        goal: input.goal,
        failedChecks,
        mustKeepPassing
      });

      await input.runRepairRound({
        round,
        goal: input.goal,
        failedChecks,
        mustKeepPassing,
        prompt
      });

      const candidateOutcomes = await runAcceptanceSuite(acceptanceChecks, input.workspaceRoot, checkTimeoutMs, runCommand);
      const candidatePassedIds = new Set(candidateOutcomes.filter((c) => c.passed).map((c) => c.id));
      const decision = evaluateMonotoneAscent({
        bestPassedIds,
        candidatePassedIds
      });

      if (decision.accepted) {
        const nextCkptId = await checkpoints?.snapshot(`C${round}-accepted`);
        bestOutcomes = candidateOutcomes;
        bestPassedIds = candidatePassedIds;
        if (nextCkptId !== undefined) {
          bestCheckpointId = nextCkptId;
        }
        rounds.push({
          round,
          ...(nextCkptId !== undefined ? { checkpointId: nextCkptId } : {}),
          passedCount: candidatePassedIds.size,
          totalCount: candidateOutcomes.length,
          passedIds: [...candidatePassedIds].sort(),
          failedIds: candidateOutcomes.filter((c) => !c.passed).map((c) => c.id).sort(),
          gainedIds: decision.gainedIds,
          regressedIds: [],
          accepted: true,
          rolledBack: false,
          reason: decision.reason
        });
        if (bestPassedIds.size === bestOutcomes.length) {
          break;
        }
      } else {
        let rolledBack = false;
        if (bestCheckpointId !== undefined && checkpoints !== undefined) {
          rolledBack = await checkpoints.restore(bestCheckpointId);
        }
        if (rolledBack) {
          rollbacksPerformed += 1;
        }
        findings.push({
          code: "repair-regression-rolled-back",
          severity: "warn",
          message: `Round ${round} rejected (${decision.reason})${rolledBack ? `; restored ${bestCheckpointId}` : ""}.`
        });
        rounds.push({
          round,
          ...(bestCheckpointId !== undefined ? { checkpointId: bestCheckpointId } : {}),
          passedCount: candidatePassedIds.size,
          totalCount: candidateOutcomes.length,
          passedIds: [...candidatePassedIds].sort(),
          failedIds: candidateOutcomes.filter((c) => !c.passed).map((c) => c.id).sort(),
          gainedIds: decision.gainedIds,
          regressedIds: decision.regressedIds,
          accepted: false,
          rolledBack,
          reason: decision.reason
        });
      }
    }
  }

  const remainingFailed = bestOutcomes.filter((c) => !c.passed);
  for (const failed of remainingFailed) {
    findings.push({
      code: "acceptance-check-failed",
      severity: "fail",
      message: `Acceptance check failed (${failed.id}): ${failed.description}${failed.detail ? ` — ${failed.detail}` : ""}`
    });
  }

  const allAcceptancePassed = remainingFailed.length === 0;
  const hasFail = !allAcceptancePassed || findings.some((f) => f.severity === "fail");
  const hasWarn = findings.some((f) => f.severity === "warn");
  const verdict: VerifyTreeVerdict = hasFail ? "fail" : hasWarn ? "warn" : "pass";
  const reason = allAcceptancePassed
    ? `verified ${bestPassedIds.size}/${bestOutcomes.length} acceptance check(s) across ${rounds.length} round(s)${rollbacksPerformed > 0 ? ` (${rollbacksPerformed} regression rollback(s))` : ""}`
    : `${bestPassedIds.size}/${bestOutcomes.length} acceptance check(s) passed; ${remainingFailed.length} failing`;

  return finalizeReceipt({
    id,
    mode: "deep",
    verdict,
    reason,
    startedAt,
    securityRefusalShortCircuit: false,
    ...(fastBaseline.diff !== undefined ? { diff: fastBaseline.diff } : {}),
    findings,
    checks: [...fastBaseline.checks, ...bestOutcomes],
    rounds,
    rollbacksPerformed,
    ...(bestCheckpointId !== undefined ? { bestCheckpointId } : {})
  });
}

function finalizeReceipt(input: {
  readonly id: string;
  readonly mode: VerifyTreeMode;
  readonly verdict: VerifyTreeVerdict;
  readonly reason: string;
  readonly startedAt: number;
  readonly securityRefusalShortCircuit: boolean;
  readonly diff?: VerifyTreeDiffSummary;
  readonly findings: readonly VerifyTreeFinding[];
  readonly checks: readonly VerifyTreeCheckOutcome[];
  readonly rounds: readonly VerifyTreeRoundRecord[];
  readonly rollbacksPerformed: number;
  readonly bestCheckpointId?: string;
}): VerifyTreeReceipt {
  const checksPassed = input.checks.filter((c) => c.passed).length;
  const checksTotal = input.checks.length;
  const durationMs = Math.max(0, Date.now() - input.startedAt);
  const partial = {
    protocol: VERIFY_TREE_PROTOCOL,
    id: input.id,
    mode: input.mode,
    verdict: input.verdict,
    reason: input.reason,
    timestamp: new Date().toISOString(),
    durationMs,
    securityRefusalShortCircuit: input.securityRefusalShortCircuit,
    ...(input.diff !== undefined ? { diff: input.diff } : {}),
    findings: input.findings,
    checksPassed,
    checksTotal,
    checks: input.checks,
    rounds: input.rounds,
    rollbacksPerformed: input.rollbacksPerformed,
    ...(input.bestCheckpointId !== undefined ? { bestCheckpointId: input.bestCheckpointId } : {})
  };
  return {
    ...partial,
    summaryLine: formatVerifyTreeOneLine(partial)
  };
}

/** Crisp compact TUI one-liner for a verification receipt. */
export function formatVerifyTreeOneLine(receipt: Omit<VerifyTreeReceipt, "summaryLine">): string {
  const badge = receipt.verdict === "pass"
    ? "PASS"
    : receipt.verdict === "warn"
      ? "WARN"
      : receipt.verdict === "fail"
        ? "FAIL"
        : "SKIP";
  const parts: string[] = [`verify[${receipt.mode}] ${badge}`];
  if (receipt.checksTotal > 0) {
    parts.push(`${receipt.checksPassed}/${receipt.checksTotal} checks`);
  }
  if (receipt.diff !== undefined && receipt.diff.filesChanged > 0) {
    parts.push(`+${receipt.diff.linesAdded}/-${receipt.diff.linesRemoved} (${receipt.diff.filesChanged}f)`);
  }
  if (receipt.rounds.length > 1) {
    parts.push(`${receipt.rounds.length} rounds`);
  }
  if (receipt.rollbacksPerformed > 0) {
    parts.push(`${receipt.rollbacksPerformed} rollback${receipt.rollbacksPerformed === 1 ? "" : "s"}`);
  }
  if (receipt.securityRefusalShortCircuit) {
    parts.push("security-refusal short-circuit");
  } else if (receipt.findings.length > 0) {
    parts.push(receipt.findings[0]!.code);
  }
  return parts.join(" · ");
}

/** Multi-line human summary for TUI / `/verify status`. */
export function formatVerifyTreeStatus(input: {
  readonly mode: VerifyTreeMode;
  readonly lastReceipt?: VerifyTreeReceipt;
  readonly totalRuns: number;
  readonly totalRollbacks: number;
}): string {
  const lines = [
    "",
    `  verify-tree mode : ${input.mode}  (toggle: /verify off | fast | deep | status)`,
    `  runs this session: ${input.totalRuns} · rollbacks prevented regressions: ${input.totalRollbacks}`
  ];
  if (input.lastReceipt !== undefined) {
    lines.push(`  last check       : ${input.lastReceipt.summaryLine}`);
    for (const finding of input.lastReceipt.findings.slice(0, 4)) {
      lines.push(`    [${finding.severity}] ${finding.code}: ${finding.message}`);
    }
  } else {
    lines.push("  last check       : none yet (runs automatically on file-mutating turns when fast or deep)");
  }
  lines.push("");
  return `${lines.join("\n")}\n`;
}

export interface VerifyTreeController {
  getMode(): VerifyTreeMode;
  setMode(mode: VerifyTreeMode, options?: { readonly persist?: boolean }): {
    readonly previousMode: VerifyTreeMode;
    readonly mode: VerifyTreeMode;
    readonly changed: boolean;
    readonly persisted: boolean;
  };
  getLastReceipt(): VerifyTreeReceipt | undefined;
  getStats(): {
    readonly mode: VerifyTreeMode;
    readonly totalRuns: number;
    readonly totalRollbacks: number;
    readonly lastReceipt?: VerifyTreeReceipt;
  };
  recordReceipt(receipt: VerifyTreeReceipt): void;
  evaluateTurn(input: Omit<RunDeepVerifyTreeInput, "mode">): Promise<VerifyTreeReceipt>;
}

/** Stateful per-session verification controller shared by `/verify`, `chat-command`, and `live-controller`. */
export function createVerifyTreeController(options: {
  readonly initialMode?: VerifyTreeMode;
  readonly env?: NodeJS.ProcessEnv;
  readonly persistToUserConfig?: boolean;
} = {}): VerifyTreeController {
  let mode: VerifyTreeMode = options.initialMode ?? "fast";
  let lastReceipt: VerifyTreeReceipt | undefined;
  let totalRuns = 0;
  let totalRollbacks = 0;

  return {
    getMode: () => mode,
    setMode(nextMode: VerifyTreeMode, opts?: { readonly persist?: boolean }) {
      const previousMode = mode;
      const changed = previousMode !== nextMode;
      mode = nextMode;
      let persisted = false;
      if ((opts?.persist ?? options.persistToUserConfig) === true) {
        persisted = persistUserChatVerifyMode(nextMode, options.env).saved;
      }
      return { previousMode, mode, changed, persisted };
    },
    getLastReceipt: () => lastReceipt,
    getStats: () => ({
      mode,
      totalRuns,
      totalRollbacks,
      ...(lastReceipt !== undefined ? { lastReceipt } : {})
    }),
    recordReceipt(receipt: VerifyTreeReceipt): void {
      lastReceipt = receipt;
      if (receipt.verdict !== "skipped") {
        totalRuns += 1;
        totalRollbacks += receipt.rollbacksPerformed;
      }
    },
    async evaluateTurn(input: Omit<RunDeepVerifyTreeInput, "mode">): Promise<VerifyTreeReceipt> {
      const receipt = mode === "deep"
        ? await runDeepVerifyTree({ ...input, mode: "deep" })
        : await runFastVerifyGate({ ...input, mode });
      if (receipt.verdict !== "skipped" || receipt.securityRefusalShortCircuit) {
        lastReceipt = receipt;
      }
      if (receipt.verdict !== "skipped") {
        totalRuns += 1;
        totalRollbacks += receipt.rollbacksPerformed;
      }
      return receipt;
    }
  };
}
