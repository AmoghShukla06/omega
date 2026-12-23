import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { OmegaApp, RuntimeMiddleware, ToolDefinition } from "@omega/core";
import { ownField, regExpReplace, regExpTest, splitLiteral } from "../own-fields.js";
import { countsAsReadOnlyTool } from "./approval-tool-source.js";
import { execGit } from "./git-exec.js";

/** Protocol version stamped onto structured rewind checkpoint & diff receipts. */
export const REWIND_CHECKPOINT_PROTOCOL = "omega-chat-rewind-checkpoint/v1";

const DEFAULT_GIT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_CHECKPOINTS = 50;
const GIT_BATCH_SIZE = 64;
const MAX_MANIFEST_FILES = 5_000;
const MAX_MANIFEST_FILE_BYTES = 8 * 1024 * 1024;
const MAX_MANIFEST_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_UNIFIED_DIFF_CHARS = 32_000;
const MAX_LCS_LINES = 1_500;
const MAX_BLOB_BUFFER_BYTES = 32 * 1024 * 1024;
const STDERR_CAP_BYTES = 16 * 1024;

const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:/u;
const BACKSLASH_PATTERN = /\\/gu;
const TRAILING_SLASH_PATTERN = /\/+$/u;

/** Directories excluded from non-git manifest snapshots and untracked deletion sweeps. */
const IGNORED_WORKSPACE_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  ".omega",
  ".cache",
  ".next",
  ".nuxt",
  ".pnpm-store",
  ".svelte-kit",
  ".turbo",
  ".venv",
  ".yarn",
  "__pycache__",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "out",
  "target",
  "vendor",
  "venv"
]);

/** Reserved top-level or nested path segments that rewind checkpoints never touch. */
const RESERVED_SEGMENTS = new Set([".git", ".omega"]);

export type RewindConfinementReason =
  | "invalid-path"
  | "absolute-path"
  | "path-traversal"
  | "reserved-path"
  | "symlink-escape";

export class RewindWorkspaceConfinementError extends Error {
  readonly targetPath: string;
  readonly reason: RewindConfinementReason;

  constructor(
    targetPath: string,
    reason: RewindConfinementReason,
    message: string
  ) {
    super(message);
    this.name = "RewindWorkspaceConfinementError";
    this.targetPath = targetPath;
    this.reason = reason;
  }
}

export interface WorkspaceConfinedPath {
  readonly canonicalRoot: string;
  readonly relativePath: string;
  readonly absolutePath: string;
}

export interface AssertWorkspaceConfinedOptions {
  readonly rejectSymlinkLeaf?: boolean;
}

export interface RewindCheckpointRecord {
  readonly id: string;
  readonly backend: "git" | "manifest";
  readonly treeOid?: string;
  readonly turnIndex: number;
  readonly createdAt: string;
  readonly label?: string;
  readonly fileCount: number;
  readonly baselineUntrackedCount: number;
}

export interface RewindFileDiffEntry {
  readonly path: string;
  /**
   * Effect of restoring the checkpoint onto the current workspace:
   * - "added": file existed in checkpoint and was deleted later (will be recreated)
   * - "modified": file content differs from checkpoint (will be restored)
   * - "deleted": file was created after checkpoint outside baseline untracked files (will be removed)
   */
  readonly change: "added" | "modified" | "deleted";
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly binary: boolean;
  readonly unifiedDiff: string;
}

export interface RewindDiffSummary {
  readonly protocol: typeof REWIND_CHECKPOINT_PROTOCOL;
  readonly checkpointId: string;
  readonly backend: "git" | "manifest";
  readonly treeOid?: string;
  readonly turnIndex: number;
  readonly added: readonly string[];
  readonly modified: readonly string[];
  readonly deleted: readonly string[];
  readonly preservedUntracked: readonly string[];
  /** Changed since the checkpoint, but not by a path the agent named, so left alone without `includeUnscoped`. */
  readonly notRestoredByDefault: readonly string[];
  readonly totalFilesChanged: number;
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly entries: readonly RewindFileDiffEntry[];
  readonly unifiedDiff: string;
}

export interface RewindRestoreResult {
  readonly applied: boolean;
  readonly dryRun: boolean;
  readonly checkpoint?: RewindCheckpointRecord;
  readonly diff?: RewindDiffSummary;
  /** Files of `diff` whose restore also removes a change this chat did not make: another window's or an editor's. */
  readonly outsideChanges?: readonly string[];
  readonly reason?: "no-checkpoints" | "no-file-changes" | "invalid-turns" | "confinement-error" | "error";
  readonly error?: string;
}

export interface CaptureCheckpointOptions {
  readonly turnNumber?: number;
  readonly label?: string;
  readonly managedPaths?: readonly string[];
}

export interface RestoreRewindOptions {
  readonly dryRun?: boolean;
  readonly trimTurns?: boolean;
  /** After a mutation with unknown paths, also restore every change outside the paths the agent named. */
  readonly includeUnscoped?: boolean;
}

export interface RewindCheckpointStoreOptions {
  readonly workspaceRoot: string;
  readonly maxCheckpoints?: number;
  readonly timeoutMs?: number;
  readonly now?: () => Date;
}

export interface RewindCheckpointStore {
  readonly workspaceRoot: string;
  beginTurn(turnNumber?: number): void;
  ensureCheckpointForActiveTurn(options?: { readonly label?: string }): Promise<RewindCheckpointRecord | undefined>;
  captureCheckpoint(options?: CaptureCheckpointOptions): Promise<RewindCheckpointRecord>;
  trackManagedPath(candidatePath: string): void;
  /** A mutating tool ran whose written paths are unknown (a shell command, a tool without a path argument). */
  noteUntrackedMutation?(): void;
  /** Before one of this chat's writes: what changed in its files since its last one came from outside. */
  noteOutsideChanges?(): Promise<void>;
  /** After one of this chat's writes: what its files hold now is its own. */
  acceptOwnChanges?(): Promise<void>;
  previewRewind(turnsAgo: number, options?: Pick<RestoreRewindOptions, "includeUnscoped">): Promise<RewindRestoreResult>;
  restoreRewind(turnsAgo: number, options?: RestoreRewindOptions): Promise<RewindRestoreResult>;
  redoLastRestore?(): Promise<RewindRestoreResult>;
  dropRecentTurns(count: number): void;
  listCheckpoints(): readonly RewindCheckpointRecord[];
  clear(): void;
}

interface GitBlobEntry {
  readonly oid: string;
  readonly mode: "100644" | "100755";
}

interface ManifestFileEntry {
  readonly content: Buffer;
  readonly mode: "100644" | "100755";
}

interface InternalGitSnapshot {
  readonly kind: "git";
  readonly id: string;
  readonly turnIndex: number;
  readonly createdAt: string;
  readonly label?: string;
  readonly treeOid: string;
  readonly gitTopLevel: string;
  readonly entries: ReadonlyMap<string, GitBlobEntry>;
  readonly baselineUntracked: ReadonlySet<string>;
}

interface InternalManifestSnapshot {
  readonly kind: "manifest";
  readonly id: string;
  readonly turnIndex: number;
  readonly createdAt: string;
  readonly label?: string;
  readonly entries: ReadonlyMap<string, ManifestFileEntry>;
  readonly baselineUntracked: ReadonlySet<string>;
  readonly explicitScopeOnly: boolean;
}

type InternalSnapshot = InternalGitSnapshot | InternalManifestSnapshot;

interface TurnSlot {
  readonly turnIndex: number;
  snapshot?: InternalSnapshot;
  /** Files changed from outside this chat after `snapshot` was taken. */
  outsideChanges?: Set<string>;
  /** This chat changed files after `snapshot` without saying which: a shell command, or a restore of what one wrote. */
  unknownWrites?: boolean;
  /** The capture in progress. Calls that run together share it, so none replaces the files as they were before the turn. */
  capturing?: Promise<InternalSnapshot> | undefined;
}

type TakenSlot = TurnSlot & { readonly snapshot: InternalSnapshot };

interface GitRepoContext {
  readonly gitTopLevel: string;
  readonly workspacePrefix: string;
}

const appCheckpointStores = new WeakMap<object, RewindCheckpointStore>();

/** Bind a rewind checkpoint store to an OmegaApp instance so slash composition shares it. */
export function bindRewindCheckpointStoreToApp(app: OmegaApp, store: RewindCheckpointStore): void {
  appCheckpointStores.set(app, store);
}

/** Look up the rewind checkpoint store bound to an OmegaApp, if any. */
export function rewindCheckpointStoreForApp(app: OmegaApp | undefined): RewindCheckpointStore | undefined {
  return app === undefined ? undefined : appCheckpointStores.get(app);
}

function canonicalWorkspaceRoot(workspaceRoot: string): string {
  const resolved = path.resolve(workspaceRoot);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isPathInsideRoot(canonicalRoot: string, candidateAbs: string): boolean {
  if (candidateAbs === canonicalRoot) {
    return true;
  }
  const prefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : `${canonicalRoot}${path.sep}`;
  if (!candidateAbs.startsWith(prefix)) {
    return false;
  }
  const rel = path.relative(canonicalRoot, candidateAbs);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function resolveDeepestRealpath(absPath: string): string {
  const missingTail: string[] = [];
  let cursor = path.resolve(absPath);
  for (;;) {
    try {
      const real = realpathSync(cursor);
      return missingTail.length === 0 ? real : path.resolve(real, ...missingTail.reverse());
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return path.resolve(absPath);
      }
      missingTail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function normalizeRelativeWorkspacePath(rawPath: string): string {
  if (typeof rawPath !== "string" || rawPath.length === 0 || rawPath.includes("\u0000")) {
    throw new RewindWorkspaceConfinementError(String(rawPath), "invalid-path", "Checkpoint path must be a non-empty relative path without NUL bytes.");
  }
  if (path.isAbsolute(rawPath) || rawPath.startsWith("/") || rawPath.startsWith("\\") || regExpTest(WINDOWS_DRIVE_PATTERN, rawPath)) {
    throw new RewindWorkspaceConfinementError(rawPath, "absolute-path", `Checkpoint path must stay relative to workspace root: ${rawPath}`);
  }
  const slashNormalized = regExpReplace(regExpReplace(rawPath, BACKSLASH_PATTERN, "/"), TRAILING_SLASH_PATTERN, "");
  if (slashNormalized.length === 0) {
    throw new RewindWorkspaceConfinementError(rawPath, "invalid-path", "Checkpoint path must name a file inside the workspace root.");
  }
  const segments = splitLiteral(slashNormalized, "/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === ".") {
      throw new RewindWorkspaceConfinementError(rawPath, "invalid-path", `Checkpoint path contains invalid segment: ${rawPath}`);
    }
    if (segment === "..") {
      throw new RewindWorkspaceConfinementError(rawPath, "path-traversal", `Checkpoint path escapes workspace root: ${rawPath}`);
    }
    if (RESERVED_SEGMENTS.has(segment)) {
      throw new RewindWorkspaceConfinementError(rawPath, "reserved-path", `Checkpoint path targets reserved directory: ${rawPath}`);
    }
  }
  return segments.join("/");
}

/**
 * Validate that `candidatePath` is a safe workspace-relative path with no traversal,
 * no reserved `.git`/`.omega` segments, and no symlink escaping `workspaceRoot`.
 */
export function assertWorkspaceConfinedPath(
  workspaceRoot: string,
  candidatePath: string,
  options?: AssertWorkspaceConfinedOptions
): WorkspaceConfinedPath {
  const canonicalRoot = canonicalWorkspaceRoot(workspaceRoot);
  const relativePath = normalizeRelativeWorkspacePath(candidatePath);
  const segments = splitLiteral(relativePath, "/");
  const rejectSymlinkLeaf = options !== undefined && ownField(options, "rejectSymlinkLeaf") === true;

  let cursor = canonicalRoot;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    cursor = path.join(cursor, segment);
    const isLeaf = index === segments.length - 1;
    let stat;
    try {
      stat = lstatSync(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        break;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      let resolvedTarget: string;
      try {
        resolvedTarget = realpathSync(cursor);
      } catch {
        const rawTarget = readlinkSync(cursor);
        resolvedTarget = resolveDeepestRealpath(path.resolve(path.dirname(cursor), rawTarget));
      }
      if (!isPathInsideRoot(canonicalRoot, resolvedTarget)) {
        throw new RewindWorkspaceConfinementError(
          relativePath,
          "symlink-escape",
          `Refused symlink escaping workspace root: ${relativePath}`
        );
      }
      if (rejectSymlinkLeaf && isLeaf) {
        throw new RewindWorkspaceConfinementError(
          relativePath,
          "symlink-escape",
          `Refused to modify through symlink target: ${relativePath}`
        );
      }
      if (!isLeaf) {
        // Also reject symlinked parent directories on write so restore cannot redirect writes.
        if (rejectSymlinkLeaf) {
          throw new RewindWorkspaceConfinementError(
            relativePath,
            "symlink-escape",
            `Refused to traverse symlinked directory during restore: ${relativePath}`
          );
        }
      }
    }
  }

  const absolutePath = path.resolve(canonicalRoot, ...segments);
  if (!isPathInsideRoot(canonicalRoot, absolutePath)) {
    throw new RewindWorkspaceConfinementError(relativePath, "path-traversal", `Resolved path escapes workspace root: ${relativePath}`);
  }
  return { canonicalRoot, relativePath, absolutePath };
}

function tryConfineWorkspacePath(
  canonicalRoot: string,
  candidatePath: string,
  rejectSymlinkLeaf: boolean
): WorkspaceConfinedPath | undefined {
  try {
    return assertWorkspaceConfinedPath(canonicalRoot, candidatePath, { rejectSymlinkLeaf });
  } catch {
    return undefined;
  }
}

function execGitBuffer(args: readonly string[], options: { readonly cwd: string; readonly timeoutMs: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const detached = process.platform !== "win32";
    const child = spawn("git", [...args], {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      detached,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" }
    });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let stderr = "";
    let settled = false;

    const killGroup = (): void => {
      try {
        if (detached && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    };
    const settle = (error: Error | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error !== undefined) {
        reject(error);
        return;
      }
      resolve(Buffer.concat(chunks));
    };
    const timer = setTimeout(() => {
      killGroup();
      child.stdout.destroy();
      child.stderr.destroy();
      settle(new Error(`git ${args[0] ?? ""} timed out after ${options.timeoutMs}ms`));
    }, options.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BLOB_BUFFER_BYTES) {
        killGroup();
        settle(new Error(`git output exceeded ${MAX_BLOB_BUFFER_BYTES} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < STDERR_CAP_BYTES) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => settle(error));
    child.on("close", (code) => {
      if (code === 0) {
        settle(undefined);
        return;
      }
      settle(new Error(stderr.trim() || `git ${args[0] ?? ""} exited with code ${code ?? "unknown"}`));
    });
  });
}

async function detectGitRepo(canonicalRoot: string, timeoutMs: number): Promise<GitRepoContext | undefined> {
  try {
    const inside = (await execGit(["--no-optional-locks", "rev-parse", "--is-inside-work-tree"], {
      cwd: canonicalRoot,
      timeoutMs
    })).trim();
    if (inside !== "true") {
      return undefined;
    }
    const topRaw = (await execGit(["--no-optional-locks", "rev-parse", "--show-toplevel"], {
      cwd: canonicalRoot,
      timeoutMs
    })).trim();
    if (topRaw.length === 0) {
      return undefined;
    }
    const gitTopLevel = canonicalWorkspaceRoot(topRaw);
    if (!isPathInsideRoot(gitTopLevel, canonicalRoot)) {
      return undefined;
    }
    const rel = path.relative(gitTopLevel, canonicalRoot);
    const workspacePrefix = rel.length === 0 ? "" : regExpReplace(rel, BACKSLASH_PATTERN, "/");
    return { gitTopLevel, workspacePrefix };
  } catch {
    return undefined;
  }
}

async function listGitFiles(canonicalRoot: string, extraArgs: readonly string[], timeoutMs: number): Promise<string[]> {
  const raw = await execGit(["--no-optional-locks", "-c", "core.quotepath=off", "ls-files", ...extraArgs, "-z"], {
    cwd: canonicalRoot,
    timeoutMs
  });
  if (raw.length === 0) {
    return [];
  }
  const results: string[] = [];
  for (const entry of splitLiteral(raw, "\u0000")) {
    if (entry.length === 0) continue;
    const normalized = regExpReplace(entry, BACKSLASH_PATTERN, "/");
    const segments = splitLiteral(normalized, "/");
    if (segments.some((segment) => RESERVED_SEGMENTS.has(segment))) continue;
    results.push(normalized);
  }
  return results;
}

function fileModeForStat(mode: number): "100644" | "100755" {
  return (mode & 0o111) !== 0 ? "100755" : "100644";
}

function walkWorkspaceRegularFiles(canonicalRoot: string): string[] {
  const collected: string[] = [];
  const visit = (dirAbs: string, relPrefix: string): void => {
    if (collected.length >= MAX_MANIFEST_FILES) return;
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (collected.length >= MAX_MANIFEST_FILES) return;
      if (IGNORED_WORKSPACE_DIRS.has(entry.name)) continue;
      const rel = relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;
      const abs = path.join(dirAbs, entry.name);
      let stat;
      try {
        stat = lstatSync(abs);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) {
        // Never traverse symlinks during non-git workspace walk.
        continue;
      }
      if (stat.isDirectory()) {
        visit(abs, rel);
      } else if (stat.isFile()) {
        collected.push(rel);
      }
    }
  };
  visit(canonicalRoot, "");
  return collected;
}

function isBinaryBuffer(buffer: Buffer): boolean {
  const sampleLen = Math.min(buffer.length, 8192);
  for (let index = 0; index < sampleLen; index += 1) {
    if (buffer[index] === 0) {
      return true;
    }
  }
  return false;
}

function splitLinesForDiff(text: string): string[] {
  if (text.length === 0) return [];
  const lines = splitLiteral(text, "\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

interface DiffOp {
  readonly kind: "equal" | "remove" | "add";
  readonly line: string;
}

function computeLineDiffOps(beforeLines: readonly string[], afterLines: readonly string[]): DiffOp[] {
  const n = beforeLines.length;
  const m = afterLines.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return afterLines.map((line) => ({ kind: "add", line }));
  if (m === 0) return beforeLines.map((line) => ({ kind: "remove", line }));

  // Trim identical prefix and suffix to keep DP matrix tiny on typical edits.
  let prefix = 0;
  const minLen = Math.min(n, m);
  while (prefix < minLen && beforeLines[prefix] === afterLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    beforeLines[n - 1 - suffix] === afterLines[m - 1 - suffix]
  ) {
    suffix += 1;
  }

  const midBefore = beforeLines.slice(prefix, n - suffix);
  const midAfter = afterLines.slice(prefix, m - suffix);
  const ops: DiffOp[] = [];
  for (let index = 0; index < prefix; index += 1) {
    ops.push({ kind: "equal", line: beforeLines[index]! });
  }

  if (midBefore.length * midAfter.length > MAX_LCS_LINES * MAX_LCS_LINES) {
    for (const line of midBefore) ops.push({ kind: "remove", line });
    for (const line of midAfter) ops.push({ kind: "add", line });
  } else {
    const rows = midBefore.length;
    const cols = midAfter.length;
    const width = cols + 1;
    const dp = new Int32Array((rows + 1) * width);
    for (let i = rows - 1; i >= 0; i -= 1) {
      const a = midBefore[i]!;
      const rowOffset = i * width;
      const nextRowOffset = (i + 1) * width;
      for (let j = cols - 1; j >= 0; j -= 1) {
        if (a === midAfter[j]!) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
        } else {
          const down = dp[nextRowOffset + j]!;
          const right = dp[rowOffset + j + 1]!;
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < rows && j < cols) {
      if (midBefore[i] === midAfter[j]) {
        ops.push({ kind: "equal", line: midBefore[i]! });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!) {
        ops.push({ kind: "remove", line: midBefore[i]! });
        i += 1;
      } else {
        ops.push({ kind: "add", line: midAfter[j]! });
        j += 1;
      }
    }
    while (i < rows) {
      ops.push({ kind: "remove", line: midBefore[i]! });
      i += 1;
    }
    while (j < cols) {
      ops.push({ kind: "add", line: midAfter[j]! });
      j += 1;
    }
  }

  for (let index = n - suffix; index < n; index += 1) {
    ops.push({ kind: "equal", line: beforeLines[index]! });
  }
  return ops;
}

function buildUnifiedFileDiff(
  relPath: string,
  change: "added" | "modified" | "deleted",
  currentBytes: Buffer | undefined,
  targetBytes: Buffer | undefined
): RewindFileDiffEntry {
  const binary =
    (currentBytes !== undefined && isBinaryBuffer(currentBytes)) ||
    (targetBytes !== undefined && isBinaryBuffer(targetBytes));
  const fromHeader = change === "added" ? "/dev/null" : `a/${relPath}`;
  const toHeader = change === "deleted" ? "/dev/null" : `b/${relPath}`;

  if (binary) {
    return {
      path: relPath,
      change,
      linesAdded: 0,
      linesRemoved: 0,
      binary: true,
      unifiedDiff: `--- ${fromHeader}\n+++ ${toHeader}\nBinary files differ`
    };
  }

  const beforeLines = currentBytes === undefined ? [] : splitLinesForDiff(currentBytes.toString("utf8"));
  const afterLines = targetBytes === undefined ? [] : splitLinesForDiff(targetBytes.toString("utf8"));
  const ops = computeLineDiffOps(beforeLines, afterLines);

  let linesAdded = 0;
  let linesRemoved = 0;
  for (const op of ops) {
    if (op.kind === "add") linesAdded += 1;
    else if (op.kind === "remove") linesRemoved += 1;
  }

  const contextLines = 3;
  const changedIndexes: number[] = [];
  for (let index = 0; index < ops.length; index += 1) {
    if (ops[index]!.kind !== "equal") changedIndexes.push(index);
  }

  if (changedIndexes.length === 0) {
    return {
      path: relPath,
      change,
      linesAdded: 0,
      linesRemoved: 0,
      binary: false,
      unifiedDiff: ""
    };
  }

  // Group changed indices into unified hunks with 3 lines of surrounding context.
  const ranges: Array<[number, number]> = [];
  for (const idx of changedIndexes) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const previous = ranges[ranges.length - 1];
    if (previous !== undefined && start <= previous[1] + 1) {
      previous[1] = Math.max(previous[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const out: string[] = [`--- ${fromHeader}`, `+++ ${toHeader}`];
  for (const [start, end] of ranges) {
    let oldLine = 1;
    let newLine = 1;
    for (let index = 0; index < start; index += 1) {
      const kind = ops[index]!.kind;
      if (kind !== "add") oldLine += 1;
      if (kind !== "remove") newLine += 1;
    }
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let index = start; index <= end; index += 1) {
      const op = ops[index]!;
      if (op.kind === "equal") {
        oldCount += 1;
        newCount += 1;
        body.push(` ${op.line}`);
      } else if (op.kind === "remove") {
        oldCount += 1;
        body.push(`-${op.line}`);
      } else {
        newCount += 1;
        body.push(`+${op.line}`);
      }
    }
    const oldStart = oldCount === 0 ? 0 : oldLine;
    const newStart = newCount === 0 ? 0 : newLine;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...body);
  }

  return {
    path: relPath,
    change,
    linesAdded,
    linesRemoved,
    binary: false,
    unifiedDiff: out.join("\n")
  };
}

function toPublicRecord(snapshot: InternalSnapshot): RewindCheckpointRecord {
  return {
    id: snapshot.id,
    backend: snapshot.kind,
    ...(snapshot.kind === "git" ? { treeOid: snapshot.treeOid } : {}),
    turnIndex: snapshot.turnIndex,
    createdAt: snapshot.createdAt,
    ...(snapshot.label !== undefined ? { label: snapshot.label } : {}),
    fileCount: snapshot.entries.size,
    baselineUntrackedCount: snapshot.baselineUntracked.size
  };
}

function removeEmptyParentDirectories(canonicalRoot: string, fileAbsPath: string): void {
  let cursor = path.dirname(fileAbsPath);
  while (cursor !== canonicalRoot && isPathInsideRoot(canonicalRoot, cursor)) {
    try {
      const stat = lstatSync(cursor);
      if (stat.isSymbolicLink() || !stat.isDirectory()) break;
      const children = readdirSync(cursor);
      if (children.length > 0) break;
      rmdirSync(cursor);
    } catch {
      break;
    }
    cursor = path.dirname(cursor);
  }
}

function normalizeManagedCandidateToRelative(canonicalRoot: string, candidatePath: string): string | undefined {
  if (typeof candidatePath !== "string" || candidatePath.length === 0 || candidatePath.includes("\u0000")) {
    return undefined;
  }
  if (path.isAbsolute(candidatePath)) {
    const resolved = path.resolve(candidatePath);
    if (!isPathInsideRoot(canonicalRoot, resolved) || resolved === canonicalRoot) {
      return undefined;
    }
    const rel = regExpReplace(path.relative(canonicalRoot, resolved), BACKSLASH_PATTERN, "/");
    return tryConfineWorkspacePath(canonicalRoot, rel, false)?.relativePath;
  }
  return tryConfineWorkspacePath(canonicalRoot, candidatePath, false)?.relativePath;
}

/**
 * Create a workspace-confined file checkpoint store for `/rewind`.
 * Uses git object storage + a temporary `GIT_INDEX_FILE` (`git write-tree`) inside git repositories,
 * and falls back to an in-memory file manifest snapshot outside git repositories.
 */
export function createRewindCheckpointStore(options: RewindCheckpointStoreOptions): RewindCheckpointStore {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const maxCheckpoints = Math.max(1, Math.trunc(options.maxCheckpoints ?? DEFAULT_MAX_CHECKPOINTS));
  const timeoutMs = Math.max(1_000, Math.trunc(options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS));
  const now = options.now ?? (() => new Date());

  const turnSlots: TurnSlot[] = [];
  const sessionManagedPaths = new Set<string>();
  const explicitlyTrackedPaths = new Set<string>();
  // Set once a mutating tool ran whose written paths are unknown (shell redirects, heredocs, scripts, cp/mv, sed -i).
  // Its writes cannot be told apart from the user's own edits, so a restore reports them and leaves them alone
  // unless the caller asks for `includeUnscoped`.
  let untrackedMutationSeen = false;
  // Every content each tracked file had through this chat, as hashes: any other content came from outside.
  const ownContents = new Map<string, Set<string>>();
  // The tracked files already compared across the checkpoints taken before their first write.
  const comparedPaths = new Set<string>();
  // Set once a tool named a path no checkpoint holds: outside the workspace, or untracked before the session.
  // Its write is known, so it does not widen the scope of the paths the agent named; on its own it names nothing to restore.
  let unheldWriteSeen = false;
  const initialBaselineUntracked = new Set<string>();
  let baselineInitialized = false;
  let nextTurnIndex = 0;

  const pruneOldSlots = (): void => {
    if (turnSlots.length > maxCheckpoints) {
      turnSlots.splice(0, turnSlots.length - maxCheckpoints);
    }
  };

  const readSnapshotBytes = async (snapshot: InternalSnapshot, relPath: string): Promise<{ readonly bytes: Buffer; readonly mode: "100644" | "100755" } | undefined> => {
    if (snapshot.kind === "manifest") {
      const entry = snapshot.entries.get(relPath);
      return entry === undefined ? undefined : { bytes: entry.content, mode: entry.mode };
    }
    const entry = snapshot.entries.get(relPath);
    if (entry === undefined) return undefined;
    const bytes = await execGitBuffer(["--no-optional-locks", "cat-file", "blob", entry.oid], {
      cwd: snapshot.gitTopLevel,
      timeoutMs
    });
    return { bytes, mode: entry.mode };
  };

  const contentHash = (bytes: Buffer | undefined): string => bytes === undefined ? "absent" : createHash("sha256").update(bytes).digest("hex");

  const currentHash = (relPath: string): string | undefined => {
    const confined = tryConfineWorkspacePath(canonicalWorkspaceRoot(workspaceRoot), relPath, true);
    if (confined === undefined) return undefined;
    try {
      return contentHash(readFileSync(confined.absolutePath));
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? contentHash(undefined) : undefined;
    }
  };

  const takenSlots = (): readonly TakenSlot[] => turnSlots.filter((slot): slot is TakenSlot => slot.snapshot !== undefined);

  const differs = (a: InternalSnapshot, b: InternalSnapshot, relPath: string): boolean => {
    if (a.kind === "git" && b.kind === "git") return a.entries.get(relPath)?.oid !== b.entries.get(relPath)?.oid;
    if (a.kind === "manifest" && b.kind === "manifest") return contentHash(a.entries.get(relPath)?.content) !== contentHash(b.entries.get(relPath)?.content);
    return false; // the folder became a repository, or stopped being one: the two cannot be compared
  };

  /**
   * For a file this chat has not written with a file tool: the checkpoints it changed after, from outside. It changed
   * between two checkpoints without this chat unless the turn of the first one may have written it (`unknownWrites`).
   * `untilNow` also looks at what the file holds now.
   */
  const slotsChangedOutside = async (relPath: string, untilNow: boolean): Promise<readonly TakenSlot[]> => {
    const slots = takenSlots();
    const newest = slots.at(-1);
    if (newest === undefined) return [];
    const changedNow = untilNow && newest.unknownWrites !== true
      && contentHash((await readSnapshotBytes(newest.snapshot, relPath))?.bytes) !== currentHash(relPath);
    const found: TakenSlot[] = changedNow ? [newest] : [];
    let outside = changedNow;
    for (let index = slots.length - 2; index >= 0; index -= 1) {
      const slot = slots[index]!;
      outside ||= slot.unknownWrites !== true && differs(slot.snapshot, slots[index + 1]!.snapshot, relPath);
      if (outside && (changedNow || differs(slot.snapshot, newest.snapshot, relPath))) found.push(slot);
    }
    return found;
  };

  /** Removes turn slots. What their turns may have written is still in the files, so the last checkpoint left takes that over. */
  const removeSlots = (from: number): void => {
    const removed = turnSlots.splice(from);
    const last = takenSlots().at(-1);
    if (last !== undefined && removed.some((slot) => slot.unknownWrites === true)) last.unknownWrites = true;
  };

  /** The tracked files whose content this chat did not produce, with that content. */
  const outsideContents = async (): Promise<ReadonlyMap<string, string>> => {
    const found = new Map<string, string>();
    for (const relPath of explicitlyTrackedPaths) {
      if (!comparedPaths.has(relPath)) {
        comparedPaths.add(relPath);
        for (const slot of await slotsChangedOutside(relPath, false)) (slot.outsideChanges ??= new Set()).add(relPath);
      }
      const current = currentHash(relPath);
      if (current === undefined) continue;
      let own = ownContents.get(relPath);
      if (own === undefined) {
        // Its first write: the checkpoint has the content from before it. A file the checkpoint left out has no such record.
        const snapshot = turnSlots.at(-1)?.snapshot;
        const before = snapshot === undefined ? undefined : await readSnapshotBytes(snapshot, relPath);
        own = new Set([before === undefined ? current : contentHash(before.bytes)]);
        ownContents.set(relPath, own);
      }
      if (!own.has(current)) found.set(relPath, current);
    }
    return found;
  };

  let lastPreRestoreSnapshot: InternalSnapshot | undefined;
  // The scope of that restore, so /redo checks and re-applies the same paths.
  let lastRestoreIncludedUnscoped = false;
  // The workspace right after the restore. /redo refuses when the workspace drifted from it, so
  // re-applying the backup never overwrites or deletes work done after the rewind.
  let lastPostRestoreSnapshot: InternalSnapshot | undefined;

  const captureSnapshotInternal = async (
    turnIndex: number,
    captureOptions?: CaptureCheckpointOptions
  ): Promise<InternalSnapshot> => {
    const canonicalRoot = canonicalWorkspaceRoot(workspaceRoot);
    const id = `cp-${randomUUID()}`;
    const createdAt = now().toISOString();
    const label = captureOptions?.label;
    const explicitManaged = captureOptions?.managedPaths;

    // Validate all explicitly supplied managed paths up front (throws on traversal / symlink escape).
    const validatedExplicitManaged: string[] = [];
    if (explicitManaged !== undefined) {
      for (const candidate of explicitManaged) {
        const confined = assertWorkspaceConfinedPath(canonicalRoot, candidate, { rejectSymlinkLeaf: true });
        validatedExplicitManaged.push(confined.relativePath);
        sessionManagedPaths.add(confined.relativePath);
      }
    }

    const gitRepo = await detectGitRepo(canonicalRoot, timeoutMs);
    if (gitRepo !== undefined) {
      const trackedFiles = await listGitFiles(canonicalRoot, [], timeoutMs);
      const untrackedFiles = await listGitFiles(canonicalRoot, ["--others", "--exclude-standard"], timeoutMs);
      const explicitSet = new Set(validatedExplicitManaged);

      if (!baselineInitialized) {
        for (const rel of untrackedFiles) {
          if (!explicitSet.has(rel) && !sessionManagedPaths.has(rel)) {
            initialBaselineUntracked.add(rel);
          }
        }
        baselineInitialized = true;
      }

      // Any untracked file that was NOT pre-existing at session start (or was explicitly managed)
      // becomes part of session-managed scope for this and subsequent checkpoints.
      const baselineUntracked = new Set<string>();
      for (const rel of untrackedFiles) {
        if (initialBaselineUntracked.has(rel) && !explicitSet.has(rel) && !sessionManagedPaths.has(rel)) {
          baselineUntracked.add(rel);
        } else {
          sessionManagedPaths.add(rel);
        }
      }

      const candidatePaths = new Set<string>([
        ...trackedFiles,
        ...sessionManagedPaths,
        ...validatedExplicitManaged
      ]);
      const sortedCandidates = [...candidatePaths].sort();

      const filesToHash: Array<{ readonly relPath: string; readonly absPath: string; readonly repoRelPath: string; readonly mode: "100644" | "100755" }> = [];
      for (const relPath of sortedCandidates) {
        const confined = tryConfineWorkspacePath(canonicalRoot, relPath, true);
        if (confined === undefined) {
          continue;
        }
        let stat;
        try {
          stat = lstatSync(confined.absolutePath);
        } catch {
          continue;
        }
        if (stat.isSymbolicLink() || !stat.isFile()) {
          continue;
        }
        const repoRelPath = gitRepo.workspacePrefix.length === 0
          ? confined.relativePath
          : `${gitRepo.workspacePrefix}/${confined.relativePath}`;
        filesToHash.push({
          relPath: confined.relativePath,
          absPath: confined.absolutePath,
          repoRelPath,
          mode: fileModeForStat(stat.mode)
        });
      }

      const entries = new Map<string, GitBlobEntry>();
      const tempIndexPath = path.join(tmpdir(), `omega-rewind-index-${randomUUID()}`);
      try {
        for (let offset = 0; offset < filesToHash.length; offset += GIT_BATCH_SIZE) {
          const batch = filesToHash.slice(offset, offset + GIT_BATCH_SIZE);
          const hashOutput = await execGit(
            ["--no-optional-locks", "hash-object", "-w", "--", ...batch.map((item) => item.absPath)],
            { cwd: gitRepo.gitTopLevel, timeoutMs }
          );
          const oids = splitLiteral(hashOutput.trim(), "\n").filter((line) => line.length > 0);
          if (oids.length !== batch.length) {
            throw new Error(`git hash-object returned ${oids.length} OIDs for ${batch.length} files.`);
          }
          const cacheInfoArgs: string[] = ["--no-optional-locks", "update-index", "--add"];
          for (let idx = 0; idx < batch.length; idx += 1) {
            const item = batch[idx]!;
            const oid = oids[idx]!.trim();
            entries.set(item.relPath, { oid, mode: item.mode });
            cacheInfoArgs.push("--cacheinfo", item.mode, oid, item.repoRelPath);
          }
          await execGit(cacheInfoArgs, {
            cwd: gitRepo.gitTopLevel,
            timeoutMs,
            env: { GIT_INDEX_FILE: tempIndexPath }
          });
        }

        const treeOid = (await execGit(["--no-optional-locks", "write-tree"], {
          cwd: gitRepo.gitTopLevel,
          timeoutMs,
          env: { GIT_INDEX_FILE: tempIndexPath }
        })).trim();

        return {
          kind: "git",
          id,
          turnIndex,
          createdAt,
          ...(label !== undefined ? { label } : {}),
          treeOid,
          gitTopLevel: gitRepo.gitTopLevel,
          entries,
          baselineUntracked
        };
      } finally {
        try {
          rmSync(tempIndexPath, { force: true });
        } catch {
          // Best-effort cleanup of temp index.
        }
      }
    }

    // Non-git fallback: capture bounded in-memory file manifest of workspace-confined files.
    const explicitScopeOnly = explicitManaged !== undefined && explicitManaged.length > 0;
    const allWalkedFiles = walkWorkspaceRegularFiles(canonicalRoot);
    const scopePaths = explicitScopeOnly
      ? [...new Set([...validatedExplicitManaged, ...sessionManagedPaths])].sort()
      : [...new Set([...allWalkedFiles, ...sessionManagedPaths])].sort();
    const scopeSet = new Set(scopePaths);
    const baselineUntracked = new Set<string>();
    if (explicitScopeOnly) {
      for (const rel of allWalkedFiles) {
        if (!scopeSet.has(rel)) {
          baselineUntracked.add(rel);
        }
      }
    }
    const entries = new Map<string, ManifestFileEntry>();
    let totalBytes = 0;
    for (const relPath of scopePaths) {
      const confined = tryConfineWorkspacePath(canonicalRoot, relPath, true);
      if (confined === undefined) continue;
      let stat;
      try {
        stat = lstatSync(confined.absolutePath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      if (stat.size > MAX_MANIFEST_FILE_BYTES || totalBytes + stat.size > MAX_MANIFEST_TOTAL_BYTES) continue;
      const content = readFileSync(confined.absolutePath);
      totalBytes += content.length;
      entries.set(confined.relativePath, {
        content,
        mode: fileModeForStat(stat.mode)
      });
    }

    return {
      kind: "manifest",
      id,
      turnIndex,
      createdAt,
      ...(label !== undefined ? { label } : {}),
      entries,
      baselineUntracked,
      explicitScopeOnly
    };
  };

  const resolveCurrentWorkspacePaths = async (
    canonicalRoot: string,
    snapshot: InternalSnapshot
  ): Promise<{ readonly currentPaths: ReadonlySet<string>; readonly preservedUntracked: readonly string[] }> => {
    const preserved = new Set<string>();
    const currentPaths = new Set<string>();

    if (snapshot.kind === "git") {
      const tracked = await listGitFiles(canonicalRoot, [], timeoutMs);
      const untracked = await listGitFiles(canonicalRoot, ["--others", "--exclude-standard"], timeoutMs);
      for (const rel of tracked) {
        currentPaths.add(rel);
      }
      for (const rel of untracked) {
        if (snapshot.baselineUntracked.has(rel) && !snapshot.entries.has(rel)) {
          preserved.add(rel);
          continue;
        }
        currentPaths.add(rel);
      }
      for (const rel of snapshot.entries.keys()) {
        const confined = tryConfineWorkspacePath(canonicalRoot, rel, false);
        if (confined !== undefined && existsSync(confined.absolutePath)) {
          currentPaths.add(rel);
        }
      }
    } else {
      const walked = walkWorkspaceRegularFiles(canonicalRoot);
      for (const rel of walked) {
        if (snapshot.baselineUntracked.has(rel) && !snapshot.entries.has(rel)) {
          preserved.add(rel);
          continue;
        }
        if (snapshot.explicitScopeOnly && !snapshot.entries.has(rel) && !sessionManagedPaths.has(rel)) {
          preserved.add(rel);
          continue;
        }
        currentPaths.add(rel);
      }
    }

    return {
      currentPaths,
      preservedUntracked: [...preserved].sort()
    };
  };

  const computeDiff = async (
    canonicalRoot: string,
    snapshot: InternalSnapshot,
    includeUnscoped: boolean
  ): Promise<{ readonly diff: RewindDiffSummary; readonly targetContents: ReadonlyMap<string, { readonly bytes: Buffer; readonly mode: "100644" | "100755" }> }> => {
    const { currentPaths, preservedUntracked } = await resolveCurrentWorkspacePaths(canonicalRoot, snapshot);
    const unionPaths = [...new Set([...snapshot.entries.keys(), ...currentPaths])].sort();

    const added: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];
    const notRestoredByDefault: string[] = [];
    const entries: RewindFileDiffEntry[] = [];
    const targetContents = new Map<string, { readonly bytes: Buffer; readonly mode: "100644" | "100755" }>();

    let totalLinesAdded = 0;
    let totalLinesRemoved = 0;

    for (const relPath of unionPaths) {
      // Never touch or delete user-edited/user-created files outside agent-managed paths when
      // explicit agent-managed paths have been tracked during the session.
      if (explicitlyTrackedPaths.size > 0 && !untrackedMutationSeen && !explicitlyTrackedPaths.has(relPath)) {
        continue;
      }
      const inSnapshot = snapshot.entries.has(relPath);
      const confined = assertWorkspaceConfinedPath(canonicalRoot, relPath, { rejectSymlinkLeaf: true });

      let existsNow = false;
      let currentBytes: Buffer | undefined;
      try {
        const stat = lstatSync(confined.absolutePath);
        if (stat.isSymbolicLink()) {
          throw new RewindWorkspaceConfinementError(relPath, "symlink-escape", `Refused symlink target during diff: ${relPath}`);
        }
        if (stat.isFile()) {
          existsNow = true;
          currentBytes = readFileSync(confined.absolutePath);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
          throw error;
        }
      }

      if ((untrackedMutationSeen || unheldWriteSeen) && !includeUnscoped && !explicitlyTrackedPaths.has(relPath)) {
        const snapFile = await readSnapshotBytes(snapshot, relPath);
        const changed = snapFile === undefined
          ? existsNow && !snapshot.baselineUntracked.has(relPath)
          : currentBytes === undefined || !currentBytes.equals(snapFile.bytes);
        if (changed) notRestoredByDefault.push(relPath);
        continue;
      }

      if (inSnapshot && !existsNow) {
        const snapFile = await readSnapshotBytes(snapshot, relPath);
        if (snapFile === undefined) continue;
        targetContents.set(relPath, snapFile);
        const fileDiff = buildUnifiedFileDiff(relPath, "added", undefined, snapFile.bytes);
        added.push(relPath);
        entries.push(fileDiff);
        totalLinesAdded += fileDiff.linesAdded;
        totalLinesRemoved += fileDiff.linesRemoved;
      } else if (!inSnapshot && existsNow) {
        // Extra defense: never delete a file present in the snapshot's baseline untracked set.
        if (snapshot.baselineUntracked.has(relPath)) {
          continue;
        }
        const fileDiff = buildUnifiedFileDiff(relPath, "deleted", currentBytes, undefined);
        deleted.push(relPath);
        entries.push(fileDiff);
        totalLinesAdded += fileDiff.linesAdded;
        totalLinesRemoved += fileDiff.linesRemoved;
      } else if (inSnapshot && existsNow && currentBytes !== undefined) {
        const snapFile = await readSnapshotBytes(snapshot, relPath);
        if (snapFile === undefined) continue;
        if (Buffer.compare(currentBytes, snapFile.bytes) === 0) {
          continue;
        }
        targetContents.set(relPath, snapFile);
        const fileDiff = buildUnifiedFileDiff(relPath, "modified", currentBytes, snapFile.bytes);
        modified.push(relPath);
        entries.push(fileDiff);
        totalLinesAdded += fileDiff.linesAdded;
        totalLinesRemoved += fileDiff.linesRemoved;
      }
    }

    let combinedDiff = entries
      .map((entry) => entry.unifiedDiff)
      .filter((chunk) => chunk.length > 0)
      .join("\n");
    if (combinedDiff.length > MAX_UNIFIED_DIFF_CHARS) {
      const omitted = combinedDiff.length - MAX_UNIFIED_DIFF_CHARS;
      combinedDiff = `${combinedDiff.slice(0, MAX_UNIFIED_DIFF_CHARS)}\n[... ${omitted} chars omitted ...]`;
    }

    const diff: RewindDiffSummary = {
      protocol: REWIND_CHECKPOINT_PROTOCOL,
      checkpointId: snapshot.id,
      backend: snapshot.kind,
      ...(snapshot.kind === "git" ? { treeOid: snapshot.treeOid } : {}),
      turnIndex: snapshot.turnIndex,
      added,
      modified,
      deleted,
      preservedUntracked,
      notRestoredByDefault,
      totalFilesChanged: entries.length,
      linesAdded: totalLinesAdded,
      linesRemoved: totalLinesRemoved,
      entries,
      unifiedDiff: combinedDiff
    };
    return { diff, targetContents };
  };

  const resolveTargetSlot = (turnsAgo: number): { readonly targetIndex: number; readonly snapshot?: InternalSnapshot } | undefined => {
    if (!Number.isSafeInteger(turnsAgo) || turnsAgo < 1) {
      return undefined;
    }
    if (turnSlots.length === 0) {
      return undefined;
    }
    const targetIndex = Math.max(0, turnSlots.length - turnsAgo);
    for (let index = targetIndex; index < turnSlots.length; index += 1) {
      const candidate = turnSlots[index]?.snapshot;
      if (candidate !== undefined) {
        return { targetIndex, snapshot: candidate };
      }
    }
    return { targetIndex };
  };

  /** After a shell command, or a restore or redo that also wrote files no file tool of this chat wrote. */
  const noteUnknownWrites = (): void => {
    const last = takenSlots().at(-1);
    if (untrackedMutationSeen && last !== undefined) last.unknownWrites = true;
  };

  const runRestoreOrPreview = async (
    turnsAgo: number,
    restoreOptions?: RestoreRewindOptions
  ): Promise<RewindRestoreResult> => {
    const dryRun = restoreOptions !== undefined && ownField(restoreOptions, "dryRun") === true;
    const trimTurns = restoreOptions !== undefined && ownField(restoreOptions, "trimTurns") === true;
    const includeUnscoped = restoreOptions !== undefined && ownField(restoreOptions, "includeUnscoped") === true;

    if (!Number.isSafeInteger(turnsAgo) || turnsAgo < 1) {
      return { applied: false, dryRun, reason: "invalid-turns" };
    }
    if (turnSlots.length === 0) {
      return { applied: false, dryRun, reason: "no-checkpoints" };
    }
    const resolved = resolveTargetSlot(turnsAgo);
    if (resolved === undefined) {
      return { applied: false, dryRun, reason: "no-checkpoints" };
    }
    if (resolved.snapshot === undefined) {
      return { applied: false, dryRun, reason: "no-file-changes" };
    }

    const canonicalRoot = canonicalWorkspaceRoot(workspaceRoot);
    try {
      const { diff, targetContents } = await computeDiff(canonicalRoot, resolved.snapshot, includeUnscoped);
      const checkpoint = toPublicRecord(resolved.snapshot);
      const latest = await outsideContents();
      const target = turnSlots.find((slot) => slot.snapshot === resolved.snapshot);
      const outside: string[] = [];
      for (const { path: file } of diff.entries) {
        const named = explicitlyTrackedPaths.has(file)
          ? target?.outsideChanges?.has(file) === true || latest.has(file)
          : (await slotsChangedOutside(file, true)).some((slot) => slot === target);
        if (named) outside.push(file);
      }
      const outsideChanges = outside.length > 0 ? { outsideChanges: outside } : {};

      if (dryRun) {
        return {
          applied: false,
          dryRun: true,
          checkpoint,
          diff,
          ...outsideChanges
        };
      }
      // Nothing to write: keep the backup of an earlier restore, so /redo can still re-apply it.
      if (diff.entries.length === 0) {
        return { applied: false, dryRun: false, checkpoint, diff, reason: "no-file-changes" };
      }

      // Preflight confinement verification on every path before mutating a single byte.
      const resolvedMutations: Array<{ readonly entry: RewindFileDiffEntry; readonly confined: WorkspaceConfinedPath }> = [];
      for (const entry of diff.entries) {
        const confined = assertWorkspaceConfinedPath(canonicalRoot, entry.path, { rejectSymlinkLeaf: true });
        resolvedMutations.push({ entry, confined });
      }

      // Capture a pre-restore backup snapshot before mutating files so the restore can be redone.
      lastPostRestoreSnapshot = undefined;
      lastPreRestoreSnapshot = await captureSnapshotInternal(resolved.snapshot.turnIndex, {
        label: `pre-rewind-backup-${resolved.snapshot.id}`
      });
      lastRestoreIncludedUnscoped = includeUnscoped;

      for (const { entry, confined } of resolvedMutations) {
        if (entry.change === "deleted") {
          if (resolved.snapshot.baselineUntracked.has(entry.path)) {
            continue;
          }
          try {
            const stat = lstatSync(confined.absolutePath);
            if (stat.isSymbolicLink()) {
              throw new RewindWorkspaceConfinementError(entry.path, "symlink-escape", `Refused to unlink symlink: ${entry.path}`);
            }
            unlinkSync(confined.absolutePath);
            removeEmptyParentDirectories(canonicalRoot, confined.absolutePath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
              throw error;
            }
          }
        } else {
          const snapFile = targetContents.get(entry.path);
          if (snapFile === undefined) continue;
          // Ensure parent directories exist and remain strictly confined.
          const parentDir = path.dirname(confined.absolutePath);
          mkdirSync(parentDir, { recursive: true });
          // Re-verify confinement right before writing.
          assertWorkspaceConfinedPath(canonicalRoot, entry.path, { rejectSymlinkLeaf: true });
          writeFileSync(confined.absolutePath, snapFile.bytes);
          if (process.platform !== "win32" && snapFile.mode === "100755") {
            try {
              chmodSync(confined.absolutePath, 0o755);
            } catch {
              // Best-effort executable bit restore.
            }
          }
        }
      }

      lastPostRestoreSnapshot = await captureSnapshotInternal(resolved.snapshot.turnIndex, {
        label: `post-rewind-${resolved.snapshot.id}`
      });

      // The restore is this chat's own change too.
      for (const { path: file } of diff.entries) {
        const own = ownContents.get(file);
        if (own !== undefined) own.add(contentHash(targetContents.get(file)?.bytes));
      }
      if (includeUnscoped) noteUnknownWrites();
      if (trimTurns) removeSlots(resolved.targetIndex);

      return {
        applied: true,
        dryRun: false,
        checkpoint,
        diff,
        ...outsideChanges
      };
    } catch (error) {
      if (error instanceof RewindWorkspaceConfinementError) {
        return {
          applied: false,
          dryRun,
          reason: "confinement-error",
          error: error.message
        };
      }
      return {
        applied: false,
        dryRun,
        reason: "error",
        error: error instanceof Error ? error.message : String(error)
      };
    }
  };

  return {
    workspaceRoot,
    beginTurn(turnNumber?: number): void {
      const turnIndex = turnNumber !== undefined && Number.isSafeInteger(turnNumber) && turnNumber >= 0
        ? turnNumber
        : nextTurnIndex;
      nextTurnIndex = Math.max(nextTurnIndex + 1, turnIndex + 1);
      // A new turn may write files; re-applying a pre-rewind backup afterwards would clobber that work.
      lastPreRestoreSnapshot = undefined;
      lastPostRestoreSnapshot = undefined;
      turnSlots.push({ turnIndex });
      pruneOldSlots();
    },
    async ensureCheckpointForActiveTurn(ensureOptions?: { readonly label?: string }): Promise<RewindCheckpointRecord | undefined> {
      if (turnSlots.length === 0) {
        this.beginTurn();
      }
      const active = turnSlots[turnSlots.length - 1]!;
      if (active.snapshot !== undefined) {
        return toPublicRecord(active.snapshot);
      }
      const label = ensureOptions?.label;
      active.capturing ??= captureSnapshotInternal(
        active.turnIndex,
        label !== undefined ? { label } : undefined
      ).finally(() => {
        active.capturing = undefined;
      });
      active.snapshot = await active.capturing;
      return toPublicRecord(active.snapshot);
    },
    async captureCheckpoint(captureOptions?: CaptureCheckpointOptions): Promise<RewindCheckpointRecord> {
      const explicitTurn = captureOptions?.turnNumber;
      const turnIndex = explicitTurn !== undefined && Number.isSafeInteger(explicitTurn) && explicitTurn >= 0
        ? explicitTurn
        : nextTurnIndex;
      nextTurnIndex = Math.max(nextTurnIndex + 1, turnIndex + 1);
      const snapshot = await captureSnapshotInternal(turnIndex, captureOptions);
      lastPreRestoreSnapshot = undefined;
      lastPostRestoreSnapshot = undefined;
      turnSlots.push({ turnIndex, snapshot });
      pruneOldSlots();
      return toPublicRecord(snapshot);
    },
    trackManagedPath(candidatePath: string): void {
      const canonicalRoot = canonicalWorkspaceRoot(workspaceRoot);
      const rel = normalizeManagedCandidateToRelative(canonicalRoot, candidatePath);
      if (rel !== undefined && !initialBaselineUntracked.has(rel)) {
        sessionManagedPaths.add(rel);
        explicitlyTrackedPaths.add(rel);
        // A shell command this chat ran after the newest checkpoint may have changed the file, so count from what it holds
        // now. Without one, the checkpoint tells what the file held (`outsideContents`).
        const current = takenSlots().at(-1)?.unknownWrites === true && !ownContents.has(rel) ? currentHash(rel) : undefined;
        if (current !== undefined) ownContents.set(rel, new Set([current]));
      } else {
        unheldWriteSeen = true;
      }
    },
    noteUntrackedMutation(): void {
      untrackedMutationSeen = true;
      noteUnknownWrites();
    },
    async noteOutsideChanges(): Promise<void> {
      for (const [relPath, content] of await outsideContents()) {
        // The checkpoints taken so far lack it; a later one holds it.
        for (const slot of turnSlots) {
          if (slot.snapshot !== undefined) (slot.outsideChanges ??= new Set()).add(relPath);
        }
        ownContents.get(relPath)?.add(content);
      }
    },
    async acceptOwnChanges(): Promise<void> {
      for (const [relPath, content] of await outsideContents()) ownContents.get(relPath)?.add(content);
    },
    async previewRewind(turnsAgo: number, previewOptions?: Pick<RestoreRewindOptions, "includeUnscoped">): Promise<RewindRestoreResult> {
      return await runRestoreOrPreview(turnsAgo, { ...previewOptions, dryRun: true });
    },
    async restoreRewind(turnsAgo: number, restoreOptions?: RestoreRewindOptions): Promise<RewindRestoreResult> {
      return await runRestoreOrPreview(turnsAgo, restoreOptions);
    },
    async redoLastRestore(): Promise<RewindRestoreResult> {
      if (lastPreRestoreSnapshot === undefined) {
        return { applied: false, dryRun: false, reason: "no-checkpoints" };
      }
      const canonicalRoot = canonicalWorkspaceRoot(workspaceRoot);
      const snapshot = lastPreRestoreSnapshot;
      try {
        if (lastPostRestoreSnapshot !== undefined) {
          const drift = await computeDiff(canonicalRoot, lastPostRestoreSnapshot, lastRestoreIncludedUnscoped);
          if (drift.diff.entries.length > 0) {
            return {
              applied: false,
              dryRun: false,
              reason: "error",
              error: `files changed since /rewind (${drift.diff.entries.map((entry) => entry.path).join(", ")}); redo refused so that work is kept`
            };
          }
        }
        const { diff, targetContents } = await computeDiff(canonicalRoot, snapshot, lastRestoreIncludedUnscoped);
        const checkpoint = toPublicRecord(snapshot);
        for (const entry of diff.entries) {
          assertWorkspaceConfinedPath(canonicalRoot, entry.path, { rejectSymlinkLeaf: true });
        }
        for (const entry of diff.entries) {
          const confined = assertWorkspaceConfinedPath(canonicalRoot, entry.path, { rejectSymlinkLeaf: true });
          if (entry.change === "deleted") {
            try {
              unlinkSync(confined.absolutePath);
              removeEmptyParentDirectories(canonicalRoot, confined.absolutePath);
            } catch (error) {
              if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
            }
          } else {
            const snapFile = targetContents.get(entry.path);
            if (snapFile === undefined) continue;
            mkdirSync(path.dirname(confined.absolutePath), { recursive: true });
            writeFileSync(confined.absolutePath, snapFile.bytes);
            if (process.platform !== "win32" && snapFile.mode === "100755") {
              try { chmodSync(confined.absolutePath, 0o755); } catch { /* best effort */ }
            }
          }
        }
        lastPreRestoreSnapshot = undefined;
        lastPostRestoreSnapshot = undefined;
        if (lastRestoreIncludedUnscoped) noteUnknownWrites();
        return { applied: true, dryRun: false, checkpoint, diff };
      } catch (error) {
        return {
          applied: false,
          dryRun: false,
          reason: error instanceof RewindWorkspaceConfinementError ? "confinement-error" : "error",
          error: error instanceof Error ? error.message : String(error)
        };
      }
    },
    dropRecentTurns(count: number): void {
      if (!Number.isSafeInteger(count) || count <= 0) return;
      removeSlots(Math.max(0, turnSlots.length - count));
    },
    listCheckpoints(): readonly RewindCheckpointRecord[] {
      const records: RewindCheckpointRecord[] = [];
      for (const slot of turnSlots) {
        if (slot.snapshot !== undefined) {
          records.push(toPublicRecord(slot.snapshot));
        }
      }
      return records;
    },
    clear(): void {
      turnSlots.length = 0;
      sessionManagedPaths.clear();
      explicitlyTrackedPaths.clear();
      ownContents.clear();
      comparedPaths.clear();
      untrackedMutationSeen = false;
      unheldWriteSeen = false;
      initialBaselineUntracked.clear();
      baselineInitialized = false;
      lastPreRestoreSnapshot = undefined;
      lastPostRestoreSnapshot = undefined;
      nextTurnIndex = 0;
    }
  };
}

export interface RewindCheckpointMiddlewareOptions {
  readonly store: RewindCheckpointStore;
  readonly tools: readonly ToolDefinition[];
  readonly excludedAgentIds?: ReadonlySet<string>;
}

const PATH_ARGUMENT_KEYS = ["path", "filePath", "file_path", "targetPath"] as const;

/**
 * Runtime middleware that opens a turn slot before each chat agent run and captures a
 * pre-mutation workspace checkpoint right before the first non-read-only tool call executes.
 */
export function createRewindCheckpointMiddleware(options: RewindCheckpointMiddlewareOptions): RuntimeMiddleware {
  const toolsByName = new Map<string, ToolDefinition>();
  for (const tool of options.tools) {
    toolsByName.set(tool.name, tool);
  }
  const excluded = options.excludedAgentIds;
  // Writes of this chat that are running now: a parallel one must not read as a change from outside.
  let writing = 0;

  return {
    name: "rewind-file-checkpoints",
    editsArguments: false,
    beforeAgent(invocation) {
      if (excluded?.has(invocation.agentId) === true) {
        return undefined;
      }
      try {
        options.store.beginTurn();
      } catch {
        // Checkpoint bookkeeping must never abort a turn.
      }
      return undefined;
    },
    async beforeTool(call, context) {
      if (excluded?.has(context.agent.id) === true) {
        return undefined;
      }
      const tool = toolsByName.get(call.name);
      if (tool !== undefined && countsAsReadOnlyTool(tool)) {
        return undefined;
      }
      try {
        if (writing === 0) await options.store.noteOutsideChanges?.();
        await options.store.ensureCheckpointForActiveTurn({ label: call.name });
        const args = ownField(call, "arguments");
        let trackedAny = false;
        if (args !== null && typeof args === "object" && !Array.isArray(args)) {
          for (const key of PATH_ARGUMENT_KEYS) {
            const candidate = ownField(args as Record<string, unknown>, key);
            if (typeof candidate === "string" && candidate.length > 0) {
              options.store.trackManagedPath(candidate);
              trackedAny = true;
            }
          }
        }
        // A mutating call with no path argument (shell, terminal_exec, most MCP tools) may write anywhere.
        if (!trackedAny) options.store.noteUntrackedMutation?.();
        // Records what a newly tracked file held at this checkpoint, also when the call is then declined and never runs.
        else if (writing === 0) await options.store.noteOutsideChanges?.();
      } catch {
        // Best-effort checkpoint capture never crashes tool execution.
      }
      return undefined;
    },
    // Innermost, after any approval: the file can change from outside while its card is open.
    async wrapToolExecution(call, next, context) {
      const tool = toolsByName.get(call.name);
      if (excluded?.has(context.agent.id) === true || (tool !== undefined && countsAsReadOnlyTool(tool))) {
        return await next();
      }
      if (writing === 0) await options.store.noteOutsideChanges?.().catch(() => undefined);
      writing += 1;
      try {
        return await next();
      } finally {
        writing -= 1;
        await options.store.acceptOwnChanges?.().catch(() => undefined);
      }
    }
  };
}
