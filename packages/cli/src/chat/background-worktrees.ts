import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { mkdir, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execGit } from "./git-exec.js";
import { resolveGitStartPoint } from "./chat-worktree.js";
import { boundIdentifier, createIdentifierSuffix } from "../identifiers.js"; import { CHANGED_NAMES_OPTIONS, chatDiffPathspecs } from "./diff-exclusions.js";
import { containedWorkspaceDir } from "./contained-workspace-dir.js";
import { formatWorktreeSetupFailure, setupCreatedWorktree } from "./worktree-setup.js";

/**
 * P1 — every git call here runs OFF the event loop with a deadline (`execGit`). These functions are
 * reached from `/background coder …`, `/cancel-task`, lane settlement and `/merge-task`, all on the
 * thread that renders the TUI; the old `execFileSync` calls froze the screen for the length of a full
 * checkout, and a held lock or a blocking post-checkout hook hung it indefinitely.
 */
const GIT_METADATA_TIMEOUT_MS = 15_000;
const GIT_WORKTREE_ADD_TIMEOUT_MS = 120_000;
const GIT_WORKTREE_REMOVE_TIMEOUT_MS = 60_000;
const GIT_DIFF_TIMEOUT_MS = 30_000;
const GIT_DIFF_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

export interface ChatBackgroundWorktree {
  readonly path: string;
  readonly branch: string;
  readonly baseRef: string;
  readonly createdAt: string;
  readonly status?: string;
  readonly diffStat?: string;
  readonly diffSummary?: string;
  /** The branch tip and paths captured when the lane settled, for merge coordination. */
  readonly commit?: string;
  readonly changedPaths?: readonly string[];
  /**
   * F-TREE-08 — the dependency work this checkout started from (e.g. `bg-1 (draft)`), when it was added
   * from a commit of that work rather than from `HEAD`. Its diff is then this lane's change on top of it.
   */
  readonly baseFrom?: string;
}

export type ChatBackgroundWorktreeResult =
  | { readonly ok: true; readonly worktree: ChatBackgroundWorktree }
  | { readonly ok: false; readonly reason: string };

export interface ChatBackgroundRecoveryPatch {
  readonly path: string;
  readonly createdAt: string;
  readonly files: number;
  readonly bytes: number;
}

/** Save a lane's complete tracked and untracked diff before its checkout is reclaimed. */
export async function exportBackgroundWorktreePatch(input: {
  readonly workspaceRoot: string;
  readonly taskId: string;
  readonly worktree: Pick<ChatBackgroundWorktree, "path">;
}): Promise<ChatBackgroundRecoveryPatch | undefined> {
  try {
    // A path read back from a session record may name any folder: no git runs in one this module did not make.
    if (!isBackgroundWorktreePath(input.worktree.path) || !existsSync(input.worktree.path)) {
      return undefined;
    }
    // Patch text is kept byte for byte (a trimmed trailing blank context line corrupts the hunk), and any
    // git read that fails means no patch at all: the caller then keeps the checkout instead of deleting it.
    const tracked = await gitOutput(input.worktree.path, ["diff", "--binary", "--no-ext-diff", "HEAD", "--"], GIT_DIFF_TIMEOUT_MS, [], false);
    const untrackedList = await gitOutput(input.worktree.path, ["ls-files", "--others", "--exclude-standard", "-z"], GIT_METADATA_TIMEOUT_MS, [], false);
    if (tracked === undefined || untrackedList === undefined) {
      return undefined;
    }
    const untracked = untrackedList.split("\0").filter((file) => file.length > 0);
    const untrackedPatches = await Promise.all(untracked.map((file) =>
      gitOutput(input.worktree.path, ["diff", "--binary", "--no-ext-diff", "--no-index", "--", "/dev/null", file], GIT_DIFF_TIMEOUT_MS, [1], false)
    ));
    if (untrackedPatches.some((patch) => patch === undefined)) {
      return undefined;
    }
    const parts = [tracked, ...(untrackedPatches as string[])].filter((patch) => patch.length > 0);
    if (parts.length === 0) {
      return { path: path.join(path.resolve(input.workspaceRoot), ".omega", "background-recovery"), createdAt: new Date().toISOString(), files: 0, bytes: 0 };
    }
    const content = parts.join("");
    // The patch holds the lane's file contents: a repository that commits either folder as a link elsewhere gets
    // no patch, and the caller keeps the checkout.
    const recoveryDir = containedWorkspaceDir(input.workspaceRoot, [".omega", "background-recovery"]);
    if (recoveryDir === undefined) {
      return undefined;
    }
    const filename = `${sanitizeRefPart(input.taskId)}-${createIdentifierSuffix()}-${hashPath(input.worktree.path).slice(0, 8)}.patch`;
    const patchPath = path.join(recoveryDir, filename);
    await writeFile(patchPath, content, { encoding: "utf8", mode: 0o600, flag: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW });
    return {
      path: patchPath,
      createdAt: new Date().toISOString(),
      files: parts.length,
      bytes: Buffer.byteLength(content)
    };
  } catch {
    return undefined;
  }
}

export async function prepareBackgroundWorktree(input: {
  readonly workspaceRoot: string;
  readonly sessionId: string;
  readonly taskId: string;
  /** Deadline for `git worktree add` (checkout + hooks). Defaults to 120 s. */
  readonly timeoutMs?: number;
  /**
   * F-TREE-08 — add the checkout from this commit (a dependent lane's base, from
   * `commitTaskTreeLaneBase`) instead of `HEAD`; `from` names the work it holds.
   */
  readonly base?: { readonly commit: string; readonly from: string };
  /** Operator-selected base ref. It may be local or remote and is fetched when it is not cached. */
  readonly baseRef?: string;
}): Promise<ChatBackgroundWorktreeResult> {
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/u.test(input.taskId)) {
    return { ok: false, reason: "invalid_task_id" };
  }
  const topLevel = await gitOutput(input.workspaceRoot, ["rev-parse", "--show-toplevel"]);
  if (topLevel === undefined) {
    return { ok: false, reason: "not_git_workspace" };
  }
  let startPoint = input.base?.commit ?? "HEAD";
  let baseRef = (await gitOutput(topLevel, ["rev-parse", "--short", startPoint])) ?? startPoint;
  if (input.baseRef !== undefined) {
    const resolved = await resolveGitStartPoint(topLevel, input.baseRef);
    if (!resolved.ok) return { ok: false, reason: resolved.reason };
    startPoint = resolved.commit;
    baseRef = resolved.display;
  }
  const safeSession = sanitizeRefPart(input.sessionId);
  const branch = `omega/chat/${safeSession}/${input.taskId}-${createIdentifierSuffix()}`;
  const root = path.join(
    worktreeBucket(),
    hashPath(topLevel),
    safeSession,
    input.taskId
  );
  if (existsSync(root)) {
    return { ok: false, reason: "worktree_path_exists" };
  }
  try {
    await mkdir(path.dirname(root), { recursive: true });
    await execGit(["-C", topLevel, "worktree", "add", "-b", branch, root, startPoint], {
      cwd: topLevel,
      timeoutMs: input.timeoutMs ?? GIT_WORKTREE_ADD_TIMEOUT_MS
    });
  } catch (error) {
    // A failed or timed-out add can leave a half-made checkout and its branch behind; release both
    // so the lane degrades cleanly and a retry is not refused with `worktree_path_exists`.
    await removeBackgroundWorktree({ workspaceRoot: topLevel, worktree: { path: root, branch } }).catch(() => false);
    return { ok: false, reason: errorSummary(error) };
  }
  const setup = await setupCreatedWorktree({
    sourceRoot: topLevel,
    worktreeRoot: root,
    branch,
    created: true
  });
  if (!setup.ok) {
    await removeBackgroundWorktree({ workspaceRoot: topLevel, worktree: { path: root, branch } }).catch(() => false);
    return { ok: false, reason: formatWorktreeSetupFailure(setup) };
  }
  return {
    ok: true,
    worktree: {
      path: root,
      branch,
      baseRef,
      createdAt: new Date().toISOString(),
      ...(input.base !== undefined ? { baseFrom: input.base.from } : {})
    }
  };
}

/**
 * Removes a background worktree checkout + its `omega/chat/*` branch. Best-effort and fail-soft:
 * `git worktree remove --force` first (unregisters it), then a plain `rm -rf` fallback so a broken
 * registration can't strand 136MB on disk, then `git worktree prune` to drop stale metadata.
 * Every checkout this module creates MUST eventually pass through here (merge, cancel, or the
 * age sweep below) — the missing removal path is exactly what filled a 926GB disk with leaked
 * checkouts before this existed.
 */
export async function removeBackgroundWorktree(input: {
  readonly workspaceRoot: string;
  readonly worktree: Pick<ChatBackgroundWorktree, "path" | "branch">;
}): Promise<boolean> {
  const topLevel = await gitOutput(input.workspaceRoot, ["rev-parse", "--show-toplevel"]);
  if (topLevel === undefined) {
    return false;
  }
  // Only a checkout this module made for this repository is ever removed; a path read back from a session
  // record is not trusted to say so.
  if (!(await isInsideBucket(path.join(worktreeBucket(), hashPath(topLevel)), input.worktree.path))) {
    return false;
  }
  let removed = false;
  try {
    await execGit(["-C", topLevel, "worktree", "remove", "--force", input.worktree.path], {
      cwd: topLevel,
      timeoutMs: GIT_WORKTREE_REMOVE_TIMEOUT_MS
    });
    removed = true;
  } catch {
    // Unregistered or half-deleted → fall through to the filesystem removal.
  }
  if (existsSync(input.worktree.path)) {
    try {
      await rm(input.worktree.path, { recursive: true, force: true });
      removed = true;
    } catch {
      // Still in use (e.g. a live process cwd) — the sweep gets another chance later.
    }
  }
  if (input.worktree.branch.startsWith("omega/chat/")) {
    await gitOutput(topLevel, ["branch", "-D", input.worktree.branch]);
  }
  await gitOutput(topLevel, ["worktree", "prune"]);
  return removed;
}

/**
 * Reclaims ABANDONED background worktrees for this repo (crashed sessions, interrupted tests,
 * never-merged lanes): removes every sibling under this repo's tmpdir bucket older than
 * `maxAgeMs` (default 24h). Runs at background-runtime startup; returns how many were removed.
 */
export async function sweepStaleBackgroundWorktrees(input: {
  readonly workspaceRoot: string;
  readonly maxAgeMs?: number;
}): Promise<number> {
  const topLevel = await gitOutput(input.workspaceRoot, ["rev-parse", "--show-toplevel"]);
  if (topLevel === undefined) {
    return 0;
  }
  const bucket = path.join(worktreeBucket(), hashPath(topLevel));
  if (!existsSync(bucket)) {
    return 0;
  }
  const cutoff = Date.now() - (input.maxAgeMs ?? 24 * 60 * 60 * 1000);
  let removedCount = 0;
  let entries: readonly string[];
  try {
    entries = await readdir(bucket);
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const candidate = path.join(bucket, entry);
    try {
      if ((await stat(candidate)).mtimeMs >= cutoff) {
        continue;
      }
    } catch {
      continue;
    }
    try {
      await execGit(["-C", topLevel, "worktree", "remove", "--force", candidate], {
        cwd: topLevel,
        timeoutMs: GIT_WORKTREE_REMOVE_TIMEOUT_MS
      });
    } catch {
      // Session buckets nest task dirs (not worktree roots themselves) — plain removal handles both.
    }
    try {
      await rm(candidate, { recursive: true, force: true });
      removedCount += 1;
    } catch {
      // Busy — next sweep.
    }
  }
  await gitOutput(topLevel, ["worktree", "prune"]);
  return removedCount;
}

export async function summarizeBackgroundWorktree(worktree: ChatBackgroundWorktree): Promise<ChatBackgroundWorktree> {
  if (!isBackgroundWorktreePath(worktree.path)) {
    return worktree;
  }
  const [status, diffStat, diff, commit, changed, untracked] = await Promise.all([
    gitOutput(worktree.path, ["status", "--short", "--untracked-files=normal"]),
    gitOutput(worktree.path, ["diff", "--stat", "HEAD"], GIT_DIFF_TIMEOUT_MS),
    gitOutput(worktree.path, ["diff", "--color=never", "HEAD", "--", ".", ...await chatDiffPathspecs(worktree.path, (matching) => gitOutput(worktree.path, ["diff", "HEAD", ...CHANGED_NAMES_OPTIONS, ...matching], GIT_DIFF_TIMEOUT_MS, [], false))], GIT_DIFF_TIMEOUT_MS),
    gitOutput(worktree.path, ["rev-parse", "HEAD"]),
    gitOutput(worktree.path, ["diff", "--name-only", "HEAD"], GIT_DIFF_TIMEOUT_MS),
    gitOutput(worktree.path, ["ls-files", "--others", "--exclude-standard"])
  ]);
  return {
    ...worktree,
    status: status ?? "",
    diffStat: diffStat ?? "",
    diffSummary: truncate(diff ?? "", 6000),
    ...(commit !== undefined ? { commit } : {}),
    changedPaths: uniquePaths([changed, untracked])
  };
}

function uniquePaths(values: readonly (string | undefined)[]): readonly string[] {
  return [...new Set(values.flatMap((value) => value === undefined ? [] : value.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean)))];
}

async function gitOutput(
  cwd: string,
  args: readonly string[],
  timeoutMs: number = GIT_METADATA_TIMEOUT_MS,
  allowedExitCodes: readonly number[] = [],
  trim = true
): Promise<string | undefined> {
  try {
    const output = await execGit(["-C", cwd, ...args], {
      cwd,
      timeoutMs,
      maxBufferBytes: GIT_DIFF_MAX_BUFFER_BYTES,
      ...(allowedExitCodes.length > 0 ? { allowedExitCodes } : {})
    });
    return trim ? output.trim() : output;
  } catch {
    return undefined;
  }
}

function sanitizeRefPart(value: string): string {
  const safe = value
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const readable = safe.length > 0 ? safe : "session";
  // Keep a deterministic digest at the end. Truncating only the readable prefix made distinct
  // UUID-backed sessions share one checkout path (and branch) once their ids exceeded 48 chars.
  return boundIdentifier(readable, 48);
}

function worktreeBucket(): string {
  return path.join(tmpdir(), "omega-chat-worktrees");
}

/**
 * Whether `candidate` could be a checkout this module made: an absolute path, spelled without `.` or
 * `..` segments, strictly inside the worktree area. A path read back from a session record can say
 * anything, so it must pass this before git runs in it or a removal reaches it.
 */
function isBackgroundWorktreePath(candidate: string): boolean {
  return path.isAbsolute(candidate) && path.resolve(candidate) === candidate && isStrictlyInside(worktreeBucket(), candidate);
}

function isStrictlyInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** `candidate` is strictly inside `bucket` as spelled and, when it exists, by real path too. */
async function isInsideBucket(bucket: string, candidate: string): Promise<boolean> {
  if (!isBackgroundWorktreePath(candidate) || !isStrictlyInside(bucket, candidate)) return false;
  const real = await realpath(candidate).catch(() => undefined);
  if (real === undefined) return true;
  const realBucket = await realpath(bucket).catch(() => undefined);
  return realBucket !== undefined && isStrictlyInside(realBucket, real);
}

function hashPath(value: string): string {
  return createHash("sha1").update(path.resolve(value)).digest("hex").slice(0, 12);
}

function truncate(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars)}\n... truncated ...`;
}

function errorSummary(error: unknown): string {
  if (error instanceof Error) {
    return error.message.slice(0, 160);
  }
  return String(error).slice(0, 160);
}
