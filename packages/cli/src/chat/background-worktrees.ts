import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execGit } from "./git-exec.js";
import { resolveGitStartPoint } from "./chat-worktree.js";
import { boundIdentifier, createIdentifierSuffix } from "../identifiers.js";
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
    if (!existsSync(input.worktree.path)) {
      return undefined;
    }
    const tracked = await gitOutput(input.worktree.path, ["diff", "--binary", "--no-ext-diff", "HEAD", "--"], GIT_DIFF_TIMEOUT_MS);
    const untrackedList = await gitOutput(input.worktree.path, ["ls-files", "--others", "--exclude-standard", "-z"], GIT_METADATA_TIMEOUT_MS);
    const untracked = (untrackedList ?? "").split("\0").filter((file) => file.length > 0);
    const untrackedPatches = await Promise.all(untracked.map((file) =>
      gitOutput(input.worktree.path, ["diff", "--binary", "--no-ext-diff", "--no-index", "--", "/dev/null", file], GIT_DIFF_TIMEOUT_MS, [1])
    ));
    const parts = [tracked ?? "", ...untrackedPatches.filter((patch): patch is string => patch !== "")]
      .filter((patch) => patch.length > 0);
    const recoveryDir = path.join(path.resolve(input.workspaceRoot), ".omega", "background-recovery");
    if (parts.length === 0) {
      return { path: recoveryDir, createdAt: new Date().toISOString(), files: 0, bytes: 0 };
    }
    const content = `${parts.join("\n")}\n`;
    await mkdir(recoveryDir, { recursive: true });
    const filename = `${sanitizeRefPart(input.taskId)}-${Date.now()}-${hashPath(input.worktree.path).slice(0, 8)}.patch`;
    const patchPath = path.join(recoveryDir, filename);
    await writeFile(patchPath, content, "utf8");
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

export interface BackgroundWorktreeChangeState {
  readonly status: string;
  readonly unmerged: boolean;
  readonly hasChanges: boolean;
}

/**
 * Inspect a checkout before removing it. A clean status is not enough: a lane can commit its work,
 * so its checkout is also protected while its HEAD is not an ancestor of the workspace HEAD.
 * `undefined` means git could not establish a safe answer and callers must keep the checkout.
 */
export async function inspectBackgroundWorktree(input: {
  readonly workspaceRoot: string;
  readonly worktree: Pick<ChatBackgroundWorktree, "path">;
}): Promise<BackgroundWorktreeChangeState | undefined> {
  if (!existsSync(input.worktree.path)) {
    return { status: "", unmerged: false, hasChanges: false };
  }
  const topLevel = await gitOutput(input.workspaceRoot, ["rev-parse", "--show-toplevel"]);
  const [status, laneHead, workspaceHead] = await Promise.all([
    gitOutput(input.worktree.path, ["status", "--porcelain=v1", "--untracked-files=all"]),
    gitOutput(input.worktree.path, ["rev-parse", "HEAD"]),
    topLevel === undefined ? Promise.resolve(undefined) : gitOutput(topLevel, ["rev-parse", "HEAD"])
  ]);
  if (status === undefined || laneHead === undefined || workspaceHead === undefined) {
    return undefined;
  }
  const unmerged = laneHead !== workspaceHead && !(await gitSucceeds(topLevel!, ["merge-base", "--is-ancestor", laneHead, workspaceHead]));
  return { status, unmerged, hasChanges: status.length > 0 || unmerged };
}

/** True/false when the checkout can be inspected; undefined is an intentionally conservative unknown. */
export async function backgroundWorktreeHasChanges(input: {
  readonly workspaceRoot: string;
  readonly worktree: Pick<ChatBackgroundWorktree, "path">;
}): Promise<boolean | undefined> {
  return (await inspectBackgroundWorktree(input))?.hasChanges;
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
    tmpdir(),
    "omega-chat-worktrees",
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
    await removeBackgroundWorktree({ workspaceRoot: topLevel, worktree: { path: root, branch }, discardChanges: true }).catch(() => false);
    return { ok: false, reason: errorSummary(error) };
  }
  const setup = await setupCreatedWorktree({
    sourceRoot: topLevel,
    worktreeRoot: root,
    branch,
    created: true
  });
  if (!setup.ok) {
    await removeBackgroundWorktree({ workspaceRoot: topLevel, worktree: { path: root, branch }, discardChanges: true }).catch(() => false);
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
 * clean checkouts are removed with `git worktree remove --force` first (then a filesystem fallback),
 * while dirty or unmerged checkouts are retained unless `discardChanges` is explicitly true.
 * `git worktree prune` drops stale metadata after a successful removal.
 */
export async function removeBackgroundWorktree(input: {
  readonly workspaceRoot: string;
  readonly worktree: Pick<ChatBackgroundWorktree, "path" | "branch">;
  /** Explicit operator opt-in to discard uncommitted or unmerged lane work. */
  readonly discardChanges?: boolean;
}): Promise<boolean> {
  const topLevel = await gitOutput(input.workspaceRoot, ["rev-parse", "--show-toplevel"]);
  if (topLevel === undefined) {
    return false;
  }
  if (!input.discardChanges && existsSync(input.worktree.path)) {
    const changes = await backgroundWorktreeHasChanges({ workspaceRoot: topLevel, worktree: input.worktree });
    if (changes !== false) {
      return false;
    }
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
 * Reclaims ABANDONED clean background worktrees for this repo (crashed sessions, interrupted tests,
 * never-merged lanes): removes old session buckets only when every checkout is clean and merged into
 * the workspace. Dirty, unmerged, or uninspectable lanes stay on disk for review.
 */
export async function sweepStaleBackgroundWorktrees(input: {
  readonly workspaceRoot: string;
  readonly maxAgeMs?: number;
}): Promise<number> {
  const topLevel = await gitOutput(input.workspaceRoot, ["rev-parse", "--show-toplevel"]);
  if (topLevel === undefined) {
    return 0;
  }
  const bucket = path.join(tmpdir(), "omega-chat-worktrees", hashPath(topLevel));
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
    // A session directory contains one checkout per task. Keep the whole session when any checkout
    // has uncommitted or unmerged work; the next sweep can retry after the user reviews it.
    let hasChanges = false;
    let checkoutDirs: readonly string[];
    try {
      checkoutDirs = (await readdir(candidate)).map((taskId) => path.join(candidate, taskId));
    } catch {
      continue;
    }
    for (const checkout of checkoutDirs) {
      try {
        if (!(await stat(checkout)).isDirectory()) continue;
      } catch {
        hasChanges = true;
        break;
      }
      const state = await inspectBackgroundWorktree({ workspaceRoot: topLevel, worktree: { path: checkout } });
      if (state === undefined || state.hasChanges) {
        hasChanges = true;
        break;
      }
    }
    if (hasChanges) {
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
  const [status, diffStat, diff] = await Promise.all([
    gitOutput(worktree.path, ["status", "--short", "--untracked-files=normal"]),
    gitOutput(worktree.path, ["diff", "--stat", "HEAD"], GIT_DIFF_TIMEOUT_MS),
    gitOutput(worktree.path, ["diff", "--color=never", "HEAD"], GIT_DIFF_TIMEOUT_MS)
  ]);
  return {
    ...worktree,
    status: status ?? "",
    diffStat: diffStat ?? "",
    diffSummary: truncate(diff ?? "", 6000)
  };
}

async function gitOutput(
  cwd: string,
  args: readonly string[],
  timeoutMs: number = GIT_METADATA_TIMEOUT_MS,
  allowedExitCodes: readonly number[] = []
): Promise<string | undefined> {
  try {
    return (await execGit(["-C", cwd, ...args], {
      cwd,
      timeoutMs,
      maxBufferBytes: GIT_DIFF_MAX_BUFFER_BYTES,
      ...(allowedExitCodes.length > 0 ? { allowedExitCodes } : {})
    })).trim();
  } catch {
    return undefined;
  }
}

async function gitSucceeds(cwd: string, args: readonly string[]): Promise<boolean> {
  try {
    await execGit(["-C", cwd, ...args], { cwd, timeoutMs: GIT_METADATA_TIMEOUT_MS });
    return true;
  } catch {
    return false;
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
