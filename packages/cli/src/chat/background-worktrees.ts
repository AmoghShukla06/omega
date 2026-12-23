import { createHash } from "node:crypto";
import { constants, existsSync, realpathSync } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, readlink, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execGit } from "./git-exec.js";
import { resolveGitStartPoint } from "./chat-worktree.js";
import { boundIdentifier, createIdentifierSuffix } from "../identifiers.js"; import { ownField } from "../own-fields.js"; import { chatDiffExclusions } from "./diff-exclusions.js"; import { recordedDiffParts } from "./background-worktree-base.js"; import type { ChatBackgroundMergeReceipt } from "./background-tasks.js";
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
/** A longer list of changed files (a lane that left a dependency folder unignored) is recorded by folder instead. */
const MAX_STATUS_CHARS = 16_000;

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

/** The saved patch's path, when it holds changes and is still the file this module wrote for this workspace. */
export function savedRecoveryPatchPath(workspaceRoot: string, patch: ChatBackgroundRecoveryPatch | undefined): string | undefined {
  if (patch === undefined || !(patch.files > 0) || typeof patch.path !== "string") return undefined;
  // It is read back from a session record, which can name any path.
  const inside = path.dirname(patch.path) === path.join(path.resolve(workspaceRoot), ".omega", "background-recovery");
  return inside && /^[A-Za-z0-9._-]+\.patch$/u.test(path.basename(patch.path)) && existsSync(patch.path) ? patch.path : undefined;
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

/** The directory that holds every lane checkout of this repository, or undefined outside a git repository. */
export async function backgroundWorktreeBucket(workspaceRoot: string): Promise<string | undefined> {
  const topLevel = await gitOutput(workspaceRoot, ["rev-parse", "--show-toplevel"]);
  return topLevel === undefined ? undefined : path.join(worktreeBucket(), hashPath(topLevel));
}

/** The directory name a session's checkouts sit under, inside the repository's bucket. */
export function backgroundWorktreeSessionDirName(sessionId: string): string {
  return sanitizeRefPart(sessionId);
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

/** `recordedDiffParts` reads the file names back, whatever prefixes git is set to print. */
const DIFF_FOR_RECORD = ["diff", "--color=never", "--src-prefix=a/", "--dst-prefix=b/"] as const;

/**
 * What the lane changed: its status, stat and diff, new files included, tracked changes first. The diff goes into a
 * model prompt, so it leaves out the content of chat's protected paths; the status and the stat still name those files.
 */
export async function summarizeBackgroundWorktree(worktree: ChatBackgroundWorktree): Promise<ChatBackgroundWorktree> {
  if (!isBackgroundWorktreePath(worktree.path)) {
    return worktree;
  }
  const [everyFile, trackedStat, trackedDiff, commit, changed, untracked] = await Promise.all([
    gitOutput(worktree.path, ["status", "--short", "--untracked-files=all"]),
    gitOutput(worktree.path, ["diff", "--stat", "HEAD"], GIT_DIFF_TIMEOUT_MS),
    gitOutput(worktree.path, [...DIFF_FOR_RECORD, "HEAD", "--", ".", ...chatDiffExclusions(worktree.path)], GIT_DIFF_TIMEOUT_MS),
    gitOutput(worktree.path, ["rev-parse", "HEAD"]),
    gitOutput(worktree.path, ["diff", "--name-only", "HEAD"], GIT_DIFF_TIMEOUT_MS),
    gitOutput(worktree.path, ["ls-files", "--others", "--exclude-standard"])
  ]);
  const listed = everyFile !== undefined && everyFile.length <= MAX_STATUS_CHARS;
  const added = listed && /^\?\? /mu.test(everyFile) ? await newFilesDiff(worktree.path) : undefined;
  return {
    ...worktree,
    status: (listed ? everyFile : await gitOutput(worktree.path, ["status", "--short", "--untracked-files=normal"])) ?? "",
    diffStat: added?.stat ?? trackedStat ?? "",
    diffSummary: truncate([trackedDiff, added?.diff].filter((part) => part !== undefined && part.length > 0).join("\n"), 6000),
    ...(commit !== undefined ? { commit } : {}),
    changedPaths: uniquePaths([changed, untracked])
  };
}

/**
 * `git diff` leaves untracked files out. A copy of the checkout's index with those files marked as intended to be
 * added shows them, and leaves the lane's own index as it is. Undefined when git cannot do it.
 */
async function newFilesDiff(checkout: string): Promise<{ readonly stat: string | undefined; readonly diff: string | undefined } | undefined> {
  const index = await gitOutput(checkout, ["rev-parse", "--git-path", "index"]);
  if (index === undefined) return undefined;
  const scratchIndex = path.join(tmpdir(), `omega-lane-diff-${createIdentifierSuffix()}.index`);
  const env = { GIT_INDEX_FILE: scratchIndex };
  try {
    await copyFile(path.resolve(checkout, index), scratchIndex);
    if (await gitOutput(checkout, ["add", "--intent-to-add", "--", "."], GIT_DIFF_TIMEOUT_MS, [], true, env) === undefined) return undefined;
    const [stat, diff] = await Promise.all([
      gitOutput(checkout, ["diff", "--stat", "HEAD"], GIT_DIFF_TIMEOUT_MS, [], true, env),
      // Against the index, only the files just marked count as added.
      gitOutput(checkout, [...DIFF_FOR_RECORD, "--diff-filter=A", "--", ".", ...chatDiffExclusions(checkout)], GIT_DIFF_TIMEOUT_MS, [], true, env)
    ]);
    return { stat, diff };
  } catch {
    return undefined;
  } finally {
    await rm(scratchIndex, { force: true }).catch(() => undefined);
  }
}

/**
 * Which files the lane changed since it started, committed or not, and which of them the workspace's repository does
 * not hold yet. A file counts as merged when both sides are the same, when merging the lane's version in would change
 * nothing, or when the two conflict and this or an earlier merge turn settled it by writing the file. `edited` says
 * whether this turn wrote any of the lane's files. Undefined when git cannot tell. Paths are from the repository root.
 */
export async function compareLaneWithWorkspace(input: {
  readonly workspaceRoot: string;
  readonly worktree: Pick<ChatBackgroundWorktree, "path" | "baseRef">;
  /** The files the merge turn wrote, as this workspace's file tools name them. */
  readonly written: readonly string[];
  /** The receipts of the lane's earlier merge turns. */
  readonly earlier: readonly ChatBackgroundMergeReceipt[];
}): Promise<{ readonly changed: readonly string[]; readonly pending: readonly string[]; readonly edited: boolean } | undefined> {
  const { path: checkout, baseRef } = input.worktree;
  if (!isBackgroundWorktreePath(checkout)) return undefined;
  const topLevel = await gitOutput(input.workspaceRoot, ["rev-parse", "--show-toplevel"]);
  if (topLevel === undefined) return undefined;
  const lines = async (args: readonly string[]): Promise<readonly string[]> =>
    (await execGit(["-C", checkout, ...args], { cwd: checkout, timeoutMs: GIT_DIFF_TIMEOUT_MS, maxBufferBytes: GIT_DIFF_MAX_BUFFER_BYTES })).split("\0").filter((file) => file.length > 0);
  try {
    const [tracked, added] = await Promise.all([
      lines(["diff", "--name-only", "--no-renames", "-z", baseRef]),
      lines(["ls-files", "--others", "--exclude-standard", "-z"])
    ]);
    const changed = [...new Set([...tracked, ...added])].sort();
    const written = repositoryPaths(input.workspaceRoot, topLevel, input.written);
    const settled = await settledFiles(input.workspaceRoot, topLevel, input.earlier);
    const pending: string[] = [];
    for (const file of changed) {
      const state = await laneFileInWorkspace(checkout, baseRef, topLevel, file);
      if (state === "missing" || (state === "conflict" && !written.has(file) && !settled.has(file))) pending.push(file);
    }
    return { changed, pending, edited: changed.some((file) => written.has(file)) };
  } catch {
    return undefined;
  }
}

function repositoryPaths(workspaceRoot: string, topLevel: string, files: readonly string[]): ReadonlySet<string> {
  const workspace = realpathSync(workspaceRoot);
  const top = realpathSync(topLevel);
  return new Set(files.map((file) => path.relative(top, path.resolve(workspace, file)).split(path.sep).join("/")));
}

/** The hash a merge receipt keeps of what a file held before the merge turn wrote it. */
export function mergeTextHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * The files that earlier merge turns settled, from the repository root: a turn wrote the file, and its receipt did not
 * name it as left out. A file that is back to what it held before that turn, as after `/undo` or `/rewind`, is not
 * settled any more.
 */
async function settledFiles(workspaceRoot: string, topLevel: string, earlier: readonly ChatBackgroundMergeReceipt[]): Promise<ReadonlySet<string>> {
  const before = new Map<string, string | undefined>();
  for (const receipt of earlier) {
    for (const edit of receipt.edits) {
      const [file] = repositoryPaths(workspaceRoot, topLevel, [edit.path]);
      if (!before.has(file!)) before.set(file!, edit.action === "created" ? "absent" : ownField(edit, "beforeSha256"));
    }
    for (const file of receipt.pending ?? []) before.delete(file);
  }
  const settled = await Promise.all([...before].map(async ([file, hash]) => {
    const now = await readFile(path.join(topLevel, file), "utf8").then(mergeTextHash, () => "absent");
    return hash === undefined || hash === now ? [] : [file];
  }));
  return new Set(settled.flat());
}

/**
 * The same for a lane whose checkout is gone. Only its recorded status and diff are left, so a file counts as merged
 * when a merge turn wrote it and the diff held all of its change, or when the lane deleted it and it is gone here too.
 */
export async function compareRecordWithWorkspace(input: {
  readonly workspaceRoot: string;
  readonly worktree: Pick<ChatBackgroundWorktree, "diffSummary">;
  /** The recorded status's paths, from the repository root. */
  readonly changed: readonly string[];
  /** The files this merge turn wrote, and the receipts of the earlier ones. */
  readonly written: readonly string[];
  readonly earlier: readonly ChatBackgroundMergeReceipt[];
}): Promise<{ readonly changed: readonly string[]; readonly pending: readonly string[]; readonly edited: boolean } | undefined> {
  const topLevel = await gitOutput(input.workspaceRoot, ["rev-parse", "--show-toplevel"]);
  if (topLevel === undefined) return undefined;
  const now = repositoryPaths(input.workspaceRoot, topLevel, input.written);
  const settled = await settledFiles(input.workspaceRoot, topLevel, input.earlier);
  const parts = recordedDiffParts(input.worktree.diffSummary);
  const pending = input.changed.filter((file) => {
    const part = parts.get(file);
    if (part === undefined || part.endsWith("\n... truncated ...") || /^Binary files .* differ$/mu.test(part)) return true;
    if (/^deleted file mode /mu.test(part)) return existsSync(path.join(topLevel, file));
    return !now.has(file) && !settled.has(file);
  });
  return { changed: input.changed, pending, edited: input.changed.some((file) => now.has(file)) };
}

async function laneFileInWorkspace(checkout: string, baseRef: string, topLevel: string, file: string): Promise<"merged" | "conflict" | "missing"> {
  const [lane, own] = await Promise.all([fileState(path.join(checkout, file)), fileState(path.join(topLevel, file))]);
  if (lane === undefined || own === undefined) return lane === own ? "merged" : "missing";
  if (lane.mode !== own.mode || lane.content === undefined || own.content === undefined) return "missing";
  if (lane.content.equals(own.content)) return "merged";
  if (lane.mode === "link" || lane.content.includes(0) || own.content.includes(0)) return "conflict";
  const scratch = path.join(tmpdir(), `omega-lane-merge-${createIdentifierSuffix()}`);
  try {
    await writeFile(scratch, await execGit(["-C", checkout, "show", `${baseRef}:${file}`], { cwd: checkout, timeoutMs: GIT_DIFF_TIMEOUT_MS, maxBufferBytes: GIT_DIFF_MAX_BUFFER_BYTES }));
    // It fails on a conflict, and `show` fails on a file that is new in the lane, so the two versions have no base.
    const merged = await execGit(["merge-file", "-p", path.join(topLevel, file), scratch, path.join(checkout, file)], { cwd: topLevel, timeoutMs: GIT_DIFF_TIMEOUT_MS, maxBufferBytes: GIT_DIFF_MAX_BUFFER_BYTES });
    return merged === own.content.toString("utf8") ? "merged" : "missing";
  } catch {
    return "conflict";
  } finally {
    await rm(scratch, { force: true }).catch(() => undefined);
  }
}

/** Undefined when there is no such file; `content` is undefined for what is neither a file nor a link. */
async function fileState(file: string): Promise<{ readonly mode: "file" | "executable" | "link" | "other"; readonly content: Buffer | undefined } | undefined> {
  const stats = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
  if (stats === undefined) return undefined;
  if (stats.isSymbolicLink()) return { mode: "link", content: Buffer.from(await readlink(file)) };
  if (!stats.isFile()) return { mode: "other", content: undefined };
  return { mode: (stats.mode & 0o100) !== 0 ? "executable" : "file", content: await readFile(file) };
}

/** The real path of a lane's checkout, when it exists and is one of `bucketDir`'s: a stored record can name any path. */
export function laneCheckoutPath(checkout: string, bucketDir: string | undefined): string | undefined {
  if (bucketDir === undefined) return undefined;
  try {
    const real = realpathSync(checkout);
    return real.startsWith(realpathSync(bucketDir) + path.sep) ? real : undefined;
  } catch {
    return undefined;
  }
}

function uniquePaths(values: readonly (string | undefined)[]): readonly string[] {
  return [...new Set(values.flatMap((value) => value === undefined ? [] : value.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean)))];
}

async function gitOutput(
  cwd: string,
  args: readonly string[],
  timeoutMs: number = GIT_METADATA_TIMEOUT_MS,
  allowedExitCodes: readonly number[] = [],
  trim = true,
  env?: Readonly<Record<string, string>>
): Promise<string | undefined> {
  try {
    const output = await execGit(["-C", cwd, ...args], {
      cwd,
      timeoutMs,
      maxBufferBytes: GIT_DIFF_MAX_BUFFER_BYTES,
      ...(allowedExitCodes.length > 0 ? { allowedExitCodes } : {}),
      ...(env !== undefined ? { env } : {})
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
