/**
 * Members' own copies of a society's work directory, and the merge after each wave.
 *
 * When members that change files run at the same time (`runSociety` with `maxConcurrentSubtasks` above 1, a
 * `workerExecutor` and a `workDirectory`), each subtask of a wave of two or more works in its own copy of the work
 * directory. The wave-start snapshot records every entry: a regular file by the sha256 of its bytes and its mode, a
 * symbolic link by its target, a directory by its path. After the wave each copy is read the same way and compared
 * with the snapshot, and each path that one member changed, or that every member who touched it changed the same
 * way, is brought into the work directory. A path members changed differently is a conflict: the work directory
 * keeps the bytes it had when the wave started, and each member's version is saved where a reader can find it. A
 * path the work directory itself changed during the wave is held back the same way, and so is every path under a
 * held-back path. A merge never writes through a symbolic link, and replaces a path only by a rename once its new version is whole.
 *
 * In a git repository (a `.git` at the top of the work directory) each copy is the member's own detached git worktree
 * (`git worktree add --detach --no-checkout`) at the work directory's HEAD, filled with the work directory's files as
 * the wave found them (uncommitted edits and untracked files included), with its index read from HEAD: each member
 * has its own index and HEAD, and `git status` in the copy shows what the work directory holds beyond HEAD. Only the
 * working-tree file changes are merged. A member's own commits are not carried over: its merge record names them.
 * Each worktree is removed (`git worktree remove --force`, then `git worktree prune`) whenever its copy is, however
 * the wave ends. When git cannot make a worktree (no `git`, or a repository with no commit), no copies are made and
 * the wave runs one member at a time in the work directory, which the result says. Outside a repository the copies
 * hold no `.git`; `.git` is never linked into a copy.
 *
 * Shared refs: worktrees share the repository's refs and its config. A branch, a tag or a stash a member makes in its
 * copy is made in the work directory's repository and outlives the copy, and so do the commits it points at; a
 * commit only the member's own detached HEAD pointed at stays in the object store, unreferenced, until git collects
 * it. Two members cannot make one branch name (git refuses the second), and a stash made in one copy can be popped in
 * another, where its changes then merge as that member's own. So the refs under `refs/heads`, `refs/tags` and
 * `refs/stash` are listed at the wave's start and again at its merge, and each one made, moved or deleted in between
 * is named on a merge record (`SocietyWorkDirectoryMerge.refs`): on the record of the member whose worktree has that
 * branch checked out, else of the members whose commit it points at, else of every member of the wave. Core neither
 * deletes nor restores them.
 *
 * The other skipped entries (`node_modules` by default) are linked into each copy and are read-only by convention:
 * what a member writes through the link reaches the work directory at once and is neither compared nor merged.
 * Dependencies and environments belong in a subtask of their own before the parts. A skip-named entry a member makes
 * in its copy itself, instead of the link or worktree `.git` it was given, is not merged and is named as a failed
 * path, so the run is not completed. Tool caches (`ignoreNames`) are never copied, compared or merged.
 *
 * A merged regular file (up to 1 MiB) or symbolic link that holds the absolute path of its member's copy is not
 * merged and is named as a failed path: the copy is removed after the merge, so that path would point nowhere (a
 * virtual environment or a build cache made in a copy, for example).
 *
 * Saved versions of conflicted paths are under `<conflictsDirectory>/wave-<waveIndex>/<subtask>/<path>`, with the
 * wave's index from 0 as in every record. Core never removes that folder: the host removes it once it has read it.
 * It is made under `parentDirectory`, by default the operating system's temporary directory, which a reboot or the
 * end of a container clears; a host that wants the versions to last sets `parentDirectory` to a directory that does.
 *
 * Each merge record also says what its member's copy cost (`copyBytes`, `copyMs`, `mergeMs`): the bytes of the files
 * copied into it, the time to make it and the time the merge spent on it, in milliseconds of the clock the caller
 * passes (`runSociety` passes its `clock`).
 *
 * File-system and `git` work only (`node:fs/promises`, `node:child_process`); `runSociety` decides when a wave uses
 * copies.
 *
 * @module society-work-directory
 */

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, createReadStream, type Stats } from "node:fs";
import {
  access, chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, rmdir, stat, symlink, unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path"; import { getSystemErrorMap } from "node:util";

/** How a society makes its members' own copies of its work directory. */
export interface SocietyMemberWorkDirectoryOptions {
  /**
   * Where the copies, and the folder of saved versions of conflicted paths
   * (`SocietyWorkDirectoryReport.conflictsDirectory`), are made. Default: the operating system's temporary directory
   * (`os.tmpdir()`), which a reboot or the end of a container clears, so versions saved there may be gone before anyone
   * reads them; the run's final answer calls that folder temporary. To keep the versions, set a directory that
   * outlives the run, such as one kept with the run's outputs or on a volume that outlasts the container: the
   * conflicts folder is made inside it and the run never removes it (each copy is still removed after its wave). The
   * final answer names that folder without calling it temporary or lasting: how long it lasts is the host's to know.
   */
  readonly parentDirectory?: string;
  /**
   * Entry names that are never copied, compared or merged, at any depth. Default `[".git", "node_modules"]`: a
   * repository and installed packages are large and are not the members' work. A skip-named entry a member makes in
   * its copy itself (not the link or worktree `.git` it was given) is named as a failed path of that member.
   */
  readonly skipNames?: readonly string[];
  /**
   * Tool caches: entry names that are never copied, compared or merged, at any depth, and that a member may make
   * freely. Default `["__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"]`: their bytes differ from copy
   * to copy (a compiled file records its source's path and time), so comparing them would report conflicts no member
   * made.
   */
  readonly ignoreNames?: readonly string[];
  /**
   * Default `true`: in each copy a skipped entry other than `.git` is a symbolic link to the work directory's own, so
   * a member can still use the installed packages. The link is read-only by convention: what a member writes through
   * it (an install) reaches the work directory at once and is neither compared nor merged, so dependencies are
   * installed by a subtask of their own before the parts. `false`: a copy holds no skipped entry. `.git` is never
   * linked: in a git repository each copy is its own worktree (see the module comment).
   */
  readonly linkSkipped?: boolean;
  /**
   * Most bytes of regular files the work directory may hold at a wave's start for the wave to use copies. Above it
   * the wave runs one member at a time in the work directory. Default 268,435,456 (256 MiB).
   */
  readonly maxBytes?: number;
  /** Most regular files the work directory may hold at a wave's start for the wave to use copies. Default 20,000. */
  readonly maxFiles?: number;
}

/** One path a member added, changed or deleted in its copy. */
export interface SocietyWorkDirectoryChange {
  /** The path, relative to the work directory, with `/` between its parts. */
  readonly path: string;
  /** What the member did to it. */
  readonly change: "added" | "changed" | "deleted";
}

/** A path a member changed that could not be brought into the work directory. */
export interface SocietyWorkDirectoryMergeFailure {
  /** The path, relative to the work directory. */
  readonly path: string;
  /** Why it could not be brought in. */
  readonly reason: string;
}

/** What one member's copy brought into the work directory after its wave. */
export interface SocietyWorkDirectoryMerge {
  /** The wave, from 0. */
  readonly waveIndex: number;
  /** The subtask the copy was made for. */
  readonly subtaskId: string;
  /** The member that worked in the copy. */
  readonly memberId: string;
  /** The changes brought into the work directory, by path. */
  readonly merged: readonly SocietyWorkDirectoryChange[];
  /** The paths this member changed that are conflicts (`SocietyWorkDirectoryReport.conflicts`), by path. */
  readonly conflicted: readonly string[];
  /** The paths that could not be brought in, with why. Absent when there were none. */
  readonly failed?: readonly SocietyWorkDirectoryMergeFailure[];
  /** Why this copy was not merged at all. Absent when it was. */
  readonly notMerged?: string;
  /**
   * The commits the member made in its copy, a git worktree (newest first, at most 100): they are not carried over;
   * only the copy's file changes are merged. Absent when it made none or the work directory is not a repository.
   */
  readonly commits?: readonly string[];
  /**
   * The shared refs (branches, tags, the stash) made, moved or deleted in the work directory's repository during the
   * wave that are named on this member's record (see the module comment), in ref order. They are not undone. Absent
   * when there are none, when the work directory is not a repository, or when git could not list the refs at the
   * merge.
   */
  readonly refs?: readonly SocietyWorkDirectoryRefChange[];
  /**
   * The bytes copied into this member's copy before its wave: the sum of the sizes of the regular files the copy was
   * filled with, as copied (their full size even where the file system clones a file instead of writing it again).
   * Not counted: directories and symbolic links (made, not copied), the skipped entries linked into the copy instead
   * (`skipNames` other than `.git`, `node_modules` by default), the tool caches never copied (`ignoreNames`), and in a
   * git repository the worktree's own `.git` and what git writes for the worktree in the repository. Every merge
   * record of a run has it, because a record is made only for a member that worked in a copy: a run at width 1, and a
   * wave run one member at a time in the work directory, make no copy and so no merge record.
   */
  readonly copyBytes?: number;
  /**
   * The wall time, in milliseconds, to make this member's copy before its wave (in a git repository its worktree
   * too), from the start of the copy until it was ready, read from the clock the caller passes (`runSociety`'s
   * `clock`, `Date.now` by default). The wave-start snapshot the copies are made from is not counted. Present when
   * `copyBytes` is.
   */
  readonly copyMs?: number;
  /**
   * The wall time, in milliseconds, the wave's merge spent on this member's copy, read from the same clock as
   * `copyMs`: reading the copy and comparing it with the wave-start snapshot, then bringing in, or saving as a conflict,
   * the paths taken from it (a path several members changed the same way is charged to the first of them, whose
   * version is brought in). The merge's shared steps (listing the shared refs, making the conflicts directory) are
   * charged to no member, so the records of one wave add up to a little less than the merge's wall time. Absent when
   * the copy was not merged at all because its member did not stop when its time ran out, and when the merge as a
   * whole failed (`notMerged` says which).
   */
  readonly mergeMs?: number;
}

/**
 * A shared git ref (under `refs/heads`, `refs/tags` or `refs/stash`) that was made, moved or deleted in the work
 * directory's repository while a wave's members worked in their worktrees.
 */
export interface SocietyWorkDirectoryRefChange {
  /** The full ref name, for example `refs/heads/fix`. */
  readonly ref: string;
  /** What happened to it during the wave. */
  readonly change: "created" | "moved" | "deleted";
  /** The object it named when the wave started. Absent when it was created. */
  readonly from?: string;
  /** The object it names at the merge. Absent when it was deleted. */
  readonly to?: string;
  /**
   * Why it is on this member's record: `checked-out` (the member's worktree has this branch checked out),
   * `commit` (it points at a commit the member made in its worktree), or `unattributed` (no member's worktree
   * accounts for it, as for a tag or a stash on the HEAD every copy started at, so it is on every record of the wave).
   */
  readonly attribution: "checked-out" | "commit" | "unattributed";
}

/** One member's change to a conflicted path. */
export interface SocietyWorkDirectoryConflictMember {
  /** The member. */
  readonly memberId: string;
  /** The subtask it changed the path in. */
  readonly subtaskId: string;
  /** What it did to the path. */
  readonly change: "added" | "changed" | "deleted";
  /** The sha256 of its version: a file's bytes, or a symbolic link's target. Absent for a deletion or a directory. */
  readonly sha256?: string;
  /** Where its version was saved. Absent for a deletion or a directory, and when saving it failed. */
  readonly savedPath?: string;
}

/**
 * A path two or more members of one wave changed differently. The work directory keeps the bytes the path had when
 * the wave started (or keeps it absent); no member's version is brought in.
 */
export interface SocietyWorkDirectoryConflict {
  /** The wave, from 0. */
  readonly waveIndex: number;
  /** The path, relative to the work directory. */
  readonly path: string;
  /** Every member that changed the path in the wave, in dispatch order. */
  readonly members: readonly SocietyWorkDirectoryConflictMember[];
  /** Set when the work directory itself changed at the path during the wave; then even one member's change is held back. */
  readonly taskDirectoryChanged?: true;
  /** Set when the path was held back because a path above it is a conflict: that path. */
  readonly underConflict?: string;
  /**
   * Set on the run's result when the integrator resolved the conflict: an integrating step that ran after its wave
   * itself changed the path (what the path held just before that step differs from what it held just after it), and
   * the task's completion check passed. A write by any other step does not resolve it. A path held back under a
   * conflicted path (`underConflict`) is resolved with that path. A resolved conflict does not keep the run from
   * `completed`; every other conflict does.
   */
  readonly resolved?: true;
}

/** What the members' copies of the work directory did over a run. */
export interface SocietyWorkDirectoryReport {
  /** The work directory, as given. */
  readonly path: string;
  /** One record per member copy and wave, in wave order and then dispatch order. */
  readonly merges: readonly SocietyWorkDirectoryMerge[];
  /** Every conflict, in wave order and then path order. */
  readonly conflicts: readonly SocietyWorkDirectoryConflict[];
  /** The waves that ran one member at a time in the work directory instead of in copies, with why. */
  readonly sequentialWaves: readonly { readonly waveIndex: number; readonly reason: string }[];
  /**
   * Where the members' versions of conflicted paths were saved, under `wave-<waveIndex>/<subtask>/<path>` with the
   * wave's index from 0: one folder per run, made under `memberWorkDirectories.parentDirectory` at the first conflict.
   * Absent when no wave had a conflict, or when the folder could not be made. Core never removes it: the host removes
   * it once it has read it, or keeps it with the run's outputs. At the default `parentDirectory`, the operating
   * system's temporary directory, a reboot or the end of a container clears it; to keep the versions, a host sets
   * `parentDirectory` to a directory that outlives the run. When an open conflict's version was saved, the final answer
   * names this folder right after the conflicted paths, and calls it temporary at the default location.
   */
  readonly conflictsDirectory?: string;
}

/** One entry of a snapshot. A socket, a pipe or a device is left out. */
export type SocietyWorkDirectorySnapshotEntry =
  | { readonly kind: "file"; readonly sha256: string; readonly mode: number }
  | { readonly kind: "symlink"; readonly target: string }
  | { readonly kind: "directory" };

/** A wave-start snapshot of a work directory: each entry by relative path, and where the skipped entries are. */
export interface SocietyWorkDirectorySnapshot {
  /** The work directory. */
  readonly root: string;
  /** Each entry, a directory before its contents. */
  readonly entries: ReadonlyMap<string, SocietyWorkDirectorySnapshotEntry>;
  /** The relative paths of the skipped entries found. */
  readonly skipped: readonly string[];
  /**
   * In a git repository: each shared ref (under `refs/heads`, `refs/tags` and `refs/stash`) and the object it names,
   * at the wave's start. Absent outside a repository.
   */
  readonly refs?: ReadonlyMap<string, string>;
}

/** {@link SocietyMemberWorkDirectoryOptions} with every default filled in. */
export interface ResolvedSocietyMemberWorkDirectoryOptions {
  /** Where copies are made. */
  readonly parentDirectory: string;
  /** The names never copied, compared or merged. */
  readonly skipNames: ReadonlySet<string>;
  /** The tool caches never copied, compared or merged. */
  readonly ignoreNames: ReadonlySet<string>;
  /** Whether a copy links its skipped entries. */
  readonly linkSkipped: boolean;
  /** The byte limit at a wave's start. */
  readonly maxBytes: number;
  /** The file limit at a wave's start. */
  readonly maxFiles: number;
}

/** The default `skipNames`. */
const DEFAULT_SKIP_NAMES: readonly string[] = Object.freeze([".git", "node_modules"]);
/** The default `ignoreNames`. */
const DEFAULT_IGNORE_NAMES: readonly string[] = Object.freeze(["__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"]);
/** The most bytes of a merged file read to look for its copy's own path. */
const COPY_PATH_SCAN_MAX_BYTES = 1_048_576;
/** How long one `git` command may run. */
const GIT_TIMEOUT_MS = 120_000;
/** The refs every worktree of a repository shares and a member can make or move: branches, tags and the stash. */
const SHARED_REF_PATTERNS: readonly string[] = Object.freeze(["refs/heads", "refs/tags", "refs/stash"]);
/** Git's variables that would point a command at another repository; they are left out of its environment. */
const GIT_LOCATION_VARIABLES: ReadonlySet<string> = new Set([
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX",
]);
const DEFAULT_MAX_BYTES = 268_435_456;
const DEFAULT_MAX_FILES = 20_000;

/**
 * Fills in the defaults of {@link SocietyMemberWorkDirectoryOptions}.
 *
 * @throws TypeError - When `parentDirectory` is not a non-empty string, or `skipNames` or `ignoreNames` is not a list
 * of names.
 * @throws RangeError - When `maxBytes` or `maxFiles` is not a positive whole number.
 */
export function resolveSocietyMemberWorkDirectoryOptions(
  options: SocietyMemberWorkDirectoryOptions | undefined,
): ResolvedSocietyMemberWorkDirectoryOptions {
  const parentDirectory = options?.parentDirectory ?? tmpdir();
  if (typeof parentDirectory !== "string" || parentDirectory.length === 0) {
    throw new TypeError("memberWorkDirectories.parentDirectory must be a non-empty path.");
  }
  const skipNames = options?.skipNames ?? DEFAULT_SKIP_NAMES;
  const ignoreNames = options?.ignoreNames ?? DEFAULT_IGNORE_NAMES;
  for (const [name, list] of [["skipNames", skipNames], ["ignoreNames", ignoreNames]] as const) {
    if (!Array.isArray(list) || list.some((entry) => typeof entry !== "string" || entry.length === 0 || entry.includes("/"))) {
      throw new TypeError(`memberWorkDirectories.${name} must be a list of entry names (no "/").`);
    }
  }
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxFiles = options?.maxFiles ?? DEFAULT_MAX_FILES;
  for (const [name, value] of [["maxBytes", maxBytes], ["maxFiles", maxFiles]] as const) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(`memberWorkDirectories.${name} must be a positive whole number, got ${String(value)}.`);
    }
  }
  return {
    parentDirectory,
    skipNames: new Set(skipNames),
    ignoreNames: new Set(ignoreNames),
    linkSkipped: options?.linkSkipped !== false,
    maxBytes,
    maxFiles,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Runs `git -C cwd ...args` with hooks off and without the caller's repository variables. Resolves its standard
 * output; rejects with git's first line of error text.
 */
function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !GIT_LOCATION_VARIABLES.has(key)));
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", ...args],
      { env, timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve(String(stdout));
          return;
        }
        const detail = String(stderr).trim().split("\n")[0] ?? "";
        reject(new Error(`git ${args.slice(0, 2).join(" ")} failed: ${detail.length > 0 ? detail : error.message}`));
      });
  });
}

/** The shared refs of the repository at `root` (see `SHARED_REF_PATTERNS`), each with the object it names. */
async function readSharedRefs(root: string): Promise<Map<string, string>> {
  const listing = await runGit(root, ["for-each-ref", "--format=%(objectname) %(refname)", ...SHARED_REF_PATTERNS]);
  const refs = new Map<string, string>();
  for (const line of listing.split("\n")) {
    const space = line.indexOf(" ");
    if (space > 0) refs.set(line.slice(space + 1).trim(), line.slice(0, space));
  }
  return refs;
}

/** The last part of a relative path. */
function entryName(relative: string): string {
  return relative.slice(relative.lastIndexOf("/") + 1);
}

/** The absolute path of a relative snapshot path under `root`. */
function under(root: string, relative: string): string {
  return join(root, ...relative.split("/"));
}

async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** `lstat`, or undefined when nothing is at `path` (or a parent of it is not a directory). */
async function lstatIfPresent(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return undefined;
    throw error;
  }
}

/** Reads one entry without following a symbolic link; undefined when there is none (or it is a socket, pipe or device). */
async function readEntry(path: string): Promise<SocietyWorkDirectorySnapshotEntry | undefined> {
  const info = await lstatIfPresent(path);
  if (info === undefined) return undefined;
  if (info.isSymbolicLink()) return { kind: "symlink", target: await readlink(path) };
  if (info.isDirectory()) return { kind: "directory" };
  if (info.isFile()) return { kind: "file", sha256: await sha256OfFile(path), mode: info.mode & 0o777 };
  return undefined;
}

function sameEntry(left: SocietyWorkDirectorySnapshotEntry | undefined, right: SocietyWorkDirectorySnapshotEntry | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  if (left.kind === "file") return right.kind === "file" && left.sha256 === right.sha256 && left.mode === right.mode;
  if (left.kind === "symlink") return right.kind === "symlink" && left.target === right.target;
  return right.kind === "directory";
}

/**
 * Walks `root` without following symbolic links, leaving out `ignoreNames` and listing `skipNames` as skipped. With
 * `limits`, stops with an error once the regular files pass either limit.
 */
async function walk(
  root: string,
  names: Pick<ResolvedSocietyMemberWorkDirectoryOptions, "skipNames" | "ignoreNames">,
  limits?: { readonly maxBytes: number; readonly maxFiles: number },
): Promise<{ readonly entries: Map<string, SocietyWorkDirectorySnapshotEntry>; readonly skipped: string[] }> {
  const entries = new Map<string, SocietyWorkDirectorySnapshotEntry>();
  const skipped: string[] = [];
  let files = 0;
  let bytes = 0;
  const visit = async (directory: string, prefix: string): Promise<void> => {
    const listing = (await readdir(directory)).sort();
    for (const name of listing) {
      const relative = prefix.length === 0 ? name : `${prefix}/${name}`;
      if (names.ignoreNames.has(name)) continue;
      if (names.skipNames.has(name)) {
        skipped.push(relative);
        continue;
      }
      const path = join(directory, name);
      const info = await lstat(path);
      if (info.isSymbolicLink()) {
        entries.set(relative, { kind: "symlink", target: await readlink(path) });
      } else if (info.isDirectory()) {
        entries.set(relative, { kind: "directory" });
        await visit(path, relative);
      } else if (info.isFile()) {
        files += 1;
        bytes += info.size;
        if (limits !== undefined && files > limits.maxFiles) {
          throw new Error(`the work directory holds more than maxFiles (${limits.maxFiles}) files`);
        }
        if (limits !== undefined && bytes > limits.maxBytes) {
          throw new Error(`the work directory holds more than maxBytes (${limits.maxBytes}) bytes of files`);
        }
        entries.set(relative, { kind: "file", sha256: await sha256OfFile(path), mode: info.mode & 0o777 });
      }
    }
  };
  await visit(root, "");
  return { entries, skipped };
}

/**
 * What `relative` under `root` holds now, read as a snapshot reads it, without following a symbolic link: a file by
 * its sha256 and mode, a link by its target, a directory as such; undefined when nothing is there.
 *
 * @throws Error - When it cannot be read.
 */
export async function readSocietyWorkDirectoryPath(
  root: string,
  relative: string,
): Promise<SocietyWorkDirectorySnapshotEntry | undefined> {
  return readEntry(under(root, relative));
}

/** Whether two readings of one directory found the same entries, and the same skipped ones. */
function sameWalk(left: Pick<SocietyWorkDirectorySnapshot, "entries" | "skipped">, right: Pick<SocietyWorkDirectorySnapshot, "entries" | "skipped">): boolean {
  return left.entries.size === right.entries.size && left.skipped.length === right.skipped.length
    && left.skipped.every((relative, index) => relative === right.skipped[index])
    && [...left.entries].every(([relative, entry]) => sameEntry(entry, right.entries.get(relative)));
}

/** Whether two snapshot entries hold the same thing (undefined: nothing is there). */
export function sameSocietyWorkDirectoryEntry(
  left: SocietyWorkDirectorySnapshotEntry | undefined,
  right: SocietyWorkDirectorySnapshotEntry | undefined,
): boolean {
  return sameEntry(left, right);
}

/**
 * Snapshots a work directory at a wave's start; in a git repository, its shared refs too.
 *
 * @throws Error - When `root` is not a directory, when it is over `maxBytes` or `maxFiles`, when it cannot be read,
 * or, in a git repository, when git cannot list its refs.
 */
export async function snapshotSocietyWorkDirectory(
  root: string,
  options: ResolvedSocietyMemberWorkDirectoryOptions,
): Promise<SocietyWorkDirectorySnapshot> {
  if (!(await stat(root)).isDirectory()) throw new Error(`the work directory ${root} is not a directory`);
  const { entries, skipped } = await walk(root, options, options);
  // Every worktree shares these refs: what they are now, to name each one a member makes or moves during the wave.
  const refs = skipped.includes(".git") ? await readSharedRefs(root) : undefined;
  return { root, entries, skipped, ...(refs !== undefined ? { refs } : {}) };
}

/** One member's copy of the work directory. */
export interface SocietyWorkDirectoryCopy {
  /** The copy's path. */
  readonly path: string;
  /**
   * What the copy was given under a skipped name, by relative path: a link to the work directory's entry, or the
   * worktree's own `.git`. Anything else under a skipped name in the copy is the member's own and is not merged.
   */
  readonly given: ReadonlyMap<string, SocietyWorkDirectorySnapshotEntry>;
  /** Set when the copy is a git worktree: the repository it belongs to (the work directory) and the HEAD it started at. */
  readonly worktree?: { readonly repository: string; readonly head: string };
  /** The bytes of the regular files copied into it (see `SocietyWorkDirectoryMerge.copyBytes`). Set on every copy made. */
  readonly copyBytes?: number;
  /** The milliseconds it took to make (see `SocietyWorkDirectoryMerge.copyMs`). Set on every copy made. */
  readonly copyMs?: number;
}

/**
 * Removes a member's copy, and its git worktree when it is one, read-only folders in it included. Never throws: a copy
 * that cannot be removed is left behind, and a worktree git cannot remove is pruned once its folder is gone.
 */
export async function removeSocietyWorkDirectoryCopy(copy: SocietyWorkDirectoryCopy): Promise<void> {
  const ignore = (): void => undefined;
  if (copy.worktree !== undefined) {
    await runGit(copy.worktree.repository, ["worktree", "remove", "--force", copy.path]).then(ignore, ignore);
  }
  const remove = (): Promise<void> => rm(copy.path, { recursive: true, force: true, maxRetries: 2 });
  try {
    // A read-only folder a member made keeps what is in it until it can be written again.
    await remove().catch(() => makeFoldersWritable(copy.path).then(remove));
  } catch {
    // A copy left on disk loses no work: its changes were merged or recorded first.
  }
  if (copy.worktree !== undefined) await runGit(copy.worktree.repository, ["worktree", "prune"]).then(ignore, ignore);
}

/** Lets their owner change `directory` and every folder in it. A symbolic link is never followed. */
async function makeFoldersWritable(directory: string): Promise<void> {
  const info = await lstatIfPresent(directory);
  if (info?.isDirectory() !== true) return;
  await chmod(directory, (info.mode & 0o777) | 0o700);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) await makeFoldersWritable(join(directory, entry.name));
  }
}

/**
 * Makes one member's copy of the snapshotted work directory under `parentDirectory`: in a git repository a detached
 * worktree at HEAD (see the module comment); then its directories, its regular files (cloned where the file system
 * can, else copied) with their modes, its symbolic links as links, and, with `linkSkipped`, a link to each skipped
 * entry other than `.git`.
 *
 * @param now - The clock `copyMs` is read from, in milliseconds. Default `Date.now`; `runSociety` passes its `clock`.
 * @returns The copy, with the bytes of the regular files copied into it and the milliseconds it took to make.
 * @throws Error - When the copy cannot be made (a worktree included); a partial copy is removed first.
 */
export async function createSocietyWorkDirectoryCopy(
  snapshot: SocietyWorkDirectorySnapshot,
  options: ResolvedSocietyMemberWorkDirectoryOptions,
  now: () => number = Date.now,
): Promise<SocietyWorkDirectoryCopy> {
  const startedAt = now();
  const path = await mkdtemp(join(options.parentDirectory, "omega-society-copy-"));
  const given = new Map<string, SocietyWorkDirectorySnapshotEntry>();
  const repository = snapshot.skipped.includes(".git") ? snapshot.root : undefined;
  let head = "";
  let copyBytes = 0;
  try {
    if (repository !== undefined) {
      // Its own index and HEAD: a worktree with nothing checked out, filled below with the work directory's files.
      await runGit(repository, ["worktree", "add", "--detach", "--no-checkout", path, "HEAD"]);
      head = (await runGit(path, ["rev-parse", "HEAD"])).trim();
      const dotGit = await readEntry(join(path, ".git"));
      if (dotGit !== undefined) given.set(".git", dotGit);
    }
    for (const [relative, entry] of snapshot.entries) {
      const target = under(path, relative);
      if (entry.kind === "directory") {
        await mkdir(target);
      } else if (entry.kind === "symlink") {
        await symlink(entry.target, target);
      } else {
        await copyFile(under(snapshot.root, relative), target, fsConstants.COPYFILE_FICLONE);
        await chmod(target, entry.mode);
        // Its size as copied, cloned or not: what this member's copy cost in bytes.
        copyBytes += (await lstat(target)).size;
      }
    }
    // The index from HEAD, so `git status` in the copy shows the work directory's own changes; the files stay as copied.
    if (repository !== undefined) await runGit(path, ["read-tree", "HEAD"]);
    if (options.linkSkipped) {
      for (const relative of snapshot.skipped) {
        if (entryName(relative) === ".git") continue;
        const target = under(snapshot.root, relative);
        await symlink(target, under(path, relative));
        given.set(relative, { kind: "symlink", target });
      }
    }
    return {
      path,
      given,
      ...(repository !== undefined ? { worktree: { repository, head } } : {}),
      copyBytes,
      copyMs: Math.max(0, now() - startedAt),
    };
  } catch (error) {
    await removeSocietyWorkDirectoryCopy({ path, given, ...(repository !== undefined ? { worktree: { repository, head } } : {}) });
    throw error;
  }
}

/** One member's copy to merge after its wave. */
export interface SocietyWorkDirectoryCopyToMerge {
  /** The subtask the copy was made for. */
  readonly subtaskId: string;
  /** The member that worked in it. */
  readonly memberId: string;
  /** The copy. */
  readonly copy: SocietyWorkDirectoryCopy;
  /** Set to leave the copy unmerged, with why. */
  readonly notMerged?: string;
  /** What the copy held when its changes were shown for approval: a copy that holds anything else is not merged. */
  readonly expected?: SocietyWorkDirectorySnapshot;
}

/** The commits a member made in its worktree copy, newest first (at most 100); empty when none, or when git cannot say. */
async function memberCommits(copy: SocietyWorkDirectoryCopy): Promise<string[]> {
  if (copy.worktree === undefined || copy.worktree.head.length === 0) return [];
  return runGit(copy.path, ["rev-list", "--max-count=100", `${copy.worktree.head}..HEAD`]).then(
    (listing) => listing.split("\n").map((line) => line.trim()).filter((line) => line.length > 0),
    () => [],
  );
}

/**
 * The shared refs made, moved or deleted since the wave's start (`before`), by the index in `copies` of each member
 * whose record names them: the member whose worktree has the branch checked out, else the members whose commits
 * (`commits`, by the same index) it points at, else every member of the wave. Empty when git cannot list the refs now.
 */
async function sharedRefChangesByMember(
  root: string,
  before: ReadonlyMap<string, string>,
  copies: readonly SocietyWorkDirectoryCopyToMerge[],
  commits: ReadonlyMap<number, readonly string[]>,
): Promise<Map<number, SocietyWorkDirectoryRefChange[]>> {
  const byMember = new Map<number, SocietyWorkDirectoryRefChange[]>();
  const now = await readSharedRefs(root).then((listed) => listed, () => undefined);
  if (now === undefined) return byMember;
  const changedRefs = [...new Set([...before.keys(), ...now.keys()])]
    .filter((ref) => before.get(ref) !== now.get(ref)).sort();
  if (changedRefs.length === 0) return byMember;
  // The branch each member's worktree has checked out; none while its HEAD is detached, as it was given.
  const checkedOut: (string | undefined)[] = [];
  for (const entry of copies) {
    checkedOut.push(entry.copy.worktree === undefined
      ? undefined
      : await runGit(entry.copy.path, ["symbolic-ref", "-q", "HEAD"]).then((name) => name.trim(), () => undefined));
  }
  const everyMember = copies.map((_entry, member) => member);
  for (const ref of changedRefs) {
    const from = before.get(ref);
    const to = now.get(ref);
    let attribution: SocietyWorkDirectoryRefChange["attribution"] = "checked-out";
    let members = everyMember.filter((member) => checkedOut[member] === ref);
    if (members.length === 0 && to !== undefined) {
      attribution = "commit";
      members = everyMember.filter((member) => (commits.get(member) ?? []).includes(to));
    }
    if (members.length === 0) {
      attribution = "unattributed";
      members = everyMember;
    }
    const record: SocietyWorkDirectoryRefChange = {
      ref,
      change: from === undefined ? "created" : to === undefined ? "deleted" : "moved",
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
      attribution,
    };
    for (const member of members) {
      const list = byMember.get(member) ?? [];
      list.push(record);
      byMember.set(member, list);
    }
  }
  return byMember;
}

/** The paths a file in `copy` must not hold: the copy's path as given and as resolved. */
async function copyPathNeedles(copy: string): Promise<string[]> {
  const resolved = await realpath(copy);
  return resolved === copy ? [copy] : [copy, resolved];
}

/** Whether a member's version of `relative` holds its copy's own path (a file is read up to the scan limit). */
async function holdsCopyPath(copy: string, relative: string, after: SocietyWorkDirectorySnapshotEntry | undefined,
  needles: readonly string[]): Promise<boolean> {
  if (after === undefined || after.kind === "directory") return false;
  if (after.kind === "symlink") {
    const target = after.target;
    return needles.some((needle) => target.includes(needle));
  }
  const path = under(copy, relative);
  if ((await lstat(path)).size > COPY_PATH_SCAN_MAX_BYTES) return false;
  const bytes = await readFile(path);
  return needles.some((needle) => bytes.includes(Buffer.from(needle)));
}

/** The nearest path above `relative` that is in `held`, if any. */
function heldAncestor(relative: string, held: ReadonlySet<string>): string | undefined {
  const parts = relative.split("/");
  for (let index = parts.length - 1; index >= 1; index--) {
    const ancestor = parts.slice(0, index).join("/");
    if (held.has(ancestor)) return ancestor;
  }
  return undefined;
}

interface MemberChange {
  readonly member: number;
  readonly change: SocietyWorkDirectoryChange["change"];
  readonly after: SocietyWorkDirectorySnapshotEntry | undefined;
}

/**
 * Makes sure every parent of `relative` under `root` is a real directory: with `create`, a missing one is made;
 * without it, a missing one returns false (there is nothing to delete). A parent that is a symbolic link or a file
 * refuses the path, so nothing is ever written or deleted through a link.
 */
async function ensureRealParents(root: string, relative: string, create: boolean): Promise<boolean> {
  const parts = relative.split("/");
  for (let index = 1; index < parts.length; index++) {
    const path = join(root, ...parts.slice(0, index));
    const info = await lstatIfPresent(path);
    if (info === undefined) {
      if (!create) return false;
      await mkdir(path);
    } else if (!info.isDirectory()) {
      throw new Error(`${parts.slice(0, index).join("/")} is not a directory in the work directory`);
    }
  }
  return true;
}

/** Why a file-system call failed, in the system's own words and without the paths it names; other errors as they are. */
function systemReason(error: unknown): string {
  const errno = (error as { readonly errno?: unknown } | null)?.errno;
  return (typeof errno === "number" ? getSystemErrorMap().get(errno)?.[1] : undefined) ?? errorMessage(error);
}

/**
 * Throws when the work directory's own permissions refuse a change of `relative`: a folder that cannot be written, or
 * a file that cannot be and that the change would write (a rename alone would replace a read-only file).
 */
async function refuseUnwritable(root: string, relative: string, before: SocietyWorkDirectorySnapshotEntry | undefined,
  after: SocietyWorkDirectorySnapshotEntry | undefined): Promise<void> {
  const cannotWrite = (what: string) => (error: unknown): never => {
    throw new Error(`${what} cannot be written: ${systemReason(error)}`);
  };
  let folder = root;
  for (const part of relative.split("/").slice(0, -1)) {
    const next = join(folder, part);
    if ((await lstatIfPresent(next))?.isDirectory() !== true) break;
    folder = next;
  }
  await access(folder, fsConstants.W_OK).catch(cannotWrite("its folder in the work directory"));
  if (before?.kind === "file" && after?.kind === "file") {
    await access(under(root, relative), fsConstants.W_OK).catch(cannotWrite("the file in the work directory"));
  }
}

/**
 * Brings one member's version of `relative` into the work directory, which holds `before` there. The new version is
 * made under a temporary name in the same directory, a file is checked against the sha256 it was read with, and only
 * then is it renamed into place: until that rename the work directory keeps what it had, whatever fails.
 */
async function applyChange(root: string, copy: string, relative: string, change: MemberChange,
  before: SocietyWorkDirectorySnapshotEntry | undefined): Promise<void> {
  const destination = under(root, relative);
  const after = change.after;
  if (after === undefined) {
    if (!(await ensureRealParents(root, relative, false))) return;
    const current = await readEntry(destination);
    if (current === undefined) return;
    if (current.kind === "directory") {
      // A directory is removed only once it is empty: a held-back path in it, or a skipped entry, keeps it.
      try {
        await rmdir(destination);
      } catch (error) {
        if (errorCode(error) !== "ENOTEMPTY" && errorCode(error) !== "EEXIST") throw error;
        throw new Error("it still holds entries that were not deleted, so it was kept");
      }
      return;
    }
    await unlink(destination);
    return;
  }
  await ensureRealParents(root, relative, true);
  await refuseUnwritable(root, relative, before, after);
  const temporary = join(dirname(destination), `.omega-apply-${randomBytes(8).toString("hex")}`);
  try {
    try {
      if (after.kind === "directory") await mkdir(temporary);
      else if (after.kind === "symlink") await symlink(after.target, temporary);
      else {
        await copyFile(under(copy, relative), temporary, fsConstants.COPYFILE_EXCL);
        await chmod(temporary, after.mode);
      }
    } catch (error) {
      throw new Error(`the new version could not be written to its folder: ${systemReason(error)}`);
    }
    if (after.kind === "file" && (await sha256OfFile(temporary)) !== after.sha256) {
      throw new Error("the copy changed while its changes were brought in, so this version was not");
    }
    const current = await readEntry(destination);
    if (!sameEntry(current, before)) throw new Error("it changed in the work directory while the new version was written");
    if (current?.kind === "directory") await rmdir(destination);
    else if (current !== undefined && after.kind === "directory") await unlink(destination);
    await rename(temporary, destination);
  } catch (error) {
    await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/** Saves one member's version of a conflicted path under `directory`; undefined when there is nothing to save. */
async function saveVersion(directory: string, waveIndex: number, subtaskId: string, copy: string, relative: string,
  after: SocietyWorkDirectorySnapshotEntry | undefined): Promise<string | undefined> {
  if (after === undefined || after.kind === "directory") return undefined;
  const destination = join(directory, `wave-${waveIndex}`, encodeURIComponent(subtaskId), ...relative.split("/"));
  try {
    await mkdir(dirname(destination), { recursive: true });
    if (after.kind === "symlink") await symlink(after.target, destination);
    else await copyFile(under(copy, relative), destination);
    return destination;
  } catch {
    // The conflict is still recorded with the member and its sha256; only the saved copy is missing.
    return undefined;
  }
}

function depth(relative: string): number {
  return relative.split("/").length;
}

/**
 * Merges a wave's member copies into the work directory; see the module comment. Never throws for one path: a path
 * that cannot be brought in is listed in its member's `failed`. `conflictsDirectory` is the run's directory for saved
 * versions when an earlier wave made one. `now` is the clock each record's `mergeMs` is read from, in milliseconds
 * (default `Date.now`; `runSociety` passes its `clock`); each record also carries its copy's `copyBytes` and `copyMs`.
 * With `dryRun` nothing is written and no version is saved: the records say what the merge would bring in, hold back
 * and fail on, as far as the paths and their permissions tell (a full disk shows only in the merge itself).
 *
 * @returns The merge record of each copy (in the order given), the wave's conflicts (by path), and the directory the
 * saved versions are in (made on the first conflict).
 */
export async function mergeSocietyWorkDirectoryCopies(input: {
  readonly snapshot: SocietyWorkDirectorySnapshot;
  readonly copies: readonly SocietyWorkDirectoryCopyToMerge[];
  readonly waveIndex: number;
  readonly options: ResolvedSocietyMemberWorkDirectoryOptions;
  readonly conflictsDirectory?: string;
  readonly now?: () => number;
  readonly dryRun?: boolean;
}): Promise<{
  readonly merges: SocietyWorkDirectoryMerge[];
  readonly conflicts: SocietyWorkDirectoryConflict[];
  readonly conflictsDirectory?: string;
}> {
  const { snapshot, copies, waveIndex, options } = input;
  const root = snapshot.root;
  const clock = input.now ?? Date.now;
  // The time the merge spends on each member's copy (`mergeMs`), by the member's index in `copies`.
  const spentMs = new Map<number, number>();
  const spend = (member: number, since: number): void => {
    spentMs.set(member, (spentMs.get(member) ?? 0) + Math.max(0, clock() - since));
  };
  // Own option only: an inherited one must not turn an apply into a dry run.
  const dryRun = Object.hasOwn(input, "dryRun") && input.dryRun === true;
  const notMerged = new Map<number, string>();
  const byPath = new Map<string, MemberChange[]>();
  const merged = new Map<number, SocietyWorkDirectoryChange[]>();
  const conflicted = new Map<number, string[]>();
  const failed = new Map<number, SocietyWorkDirectoryMergeFailure[]>();
  const commits = new Map<number, string[]>();
  const needles = new Map<number, string[]>();
  const conflicts: SocietyWorkDirectoryConflict[] = [];
  const push = <T>(map: Map<number, T[]>, member: number, value: T): void => {
    const list = map.get(member) ?? [];
    list.push(value);
    map.set(member, list);
  };
  for (const [member, copy] of copies.entries()) {
    if (copy.notMerged !== undefined) {
      notMerged.set(member, copy.notMerged);
      continue;
    }
    const readStartedAt = clock();
    let after: Map<string, SocietyWorkDirectorySnapshotEntry>;
    try {
      const walked = await walk(copy.copy.path, options);
      if (copy.expected !== undefined && !sameWalk(walked, copy.expected)) {
        notMerged.set(member, "its copy changed after its changes were shown, so nothing from it was merged");
        spend(member, readStartedAt);
        continue;
      }
      after = walked.entries;
      // A skip-named entry the member made itself (not the link or the worktree .git it was given) is never merged.
      for (const relative of walked.skipped) {
        const given = copy.copy.given.get(relative);
        if (given !== undefined && sameEntry(await readEntry(under(copy.copy.path, relative)), given)) continue;
        const name = entryName(relative);
        push(failed, member, {
          path: relative,
          reason: `the member made this ${name} in its copy; entries named ${name} are never merged, so it was not brought in`,
        });
      }
      needles.set(member, await copyPathNeedles(copy.copy.path));
    } catch (error) {
      notMerged.set(member, `its copy could not be read, so nothing from it was merged: ${errorMessage(error)}`);
      spend(member, readStartedAt);
      continue;
    }
    const made = await memberCommits(copy.copy);
    if (made.length > 0) commits.set(member, made);
    for (const relative of new Set([...snapshot.entries.keys(), ...after.keys()])) {
      const before = snapshot.entries.get(relative);
      const now = after.get(relative);
      if (sameEntry(before, now)) continue;
      const change: SocietyWorkDirectoryChange["change"] = before === undefined ? "added" : now === undefined ? "deleted" : "changed";
      const changes = byPath.get(relative) ?? [];
      changes.push({ member, change, after: now });
      byPath.set(relative, changes);
    }
    spend(member, readStartedAt);
  }
  // Worktrees share the repository's refs: each one made, moved or deleted during the wave is named (module comment).
  const refChanges = snapshot.refs !== undefined
    ? await sharedRefChangesByMember(root, snapshot.refs, copies, commits)
    : new Map<number, SocietyWorkDirectoryRefChange[]>();

  const held: {
    readonly path: string;
    readonly changes: readonly MemberChange[];
    readonly taskDirectoryChanged: boolean;
    readonly underConflict?: string;
  }[] = [];
  const heldPaths = new Set<string>();
  const hold = (path: string, changes: readonly MemberChange[], taskDirectoryChanged: boolean, underConflict?: string): void => {
    held.push({ path, changes, taskDirectoryChanged, ...(underConflict !== undefined ? { underConflict } : {}) });
    heldPaths.add(path);
  };

  // Deletions first, deepest first; then additions and changes, shallowest first (a directory before its contents).
  const paths = [...byPath.keys()];
  const deletions = paths.filter((path) => byPath.get(path)!.every((change) => change.after === undefined))
    .sort((left, right) => depth(right) - depth(left) || (left < right ? 1 : left > right ? -1 : 0));
  const deleted = new Set(deletions);
  const writes = paths.filter((path) => !deleted.has(path))
    .sort((left, right) => depth(left) - depth(right) || (left < right ? -1 : left > right ? 1 : 0));
  // A path members changed differently is a conflict; found before anything is applied, so the paths under it are held too.
  const toApply: string[] = [];
  for (const path of [...deletions, ...writes]) {
    const changes = byPath.get(path)!;
    if (!changes.every((change) => sameEntry(change.after, changes[0]!.after))) hold(path, changes, false);
    else toApply.push(path);
  }
  for (const path of toApply) {
    const changes = byPath.get(path)!;
    const first = changes[0]!;
    const ancestor = heldAncestor(path, heldPaths);
    if (ancestor !== undefined) {
      hold(path, changes, false, ancestor);
      continue;
    }
    // The time spent on this path is spent on the copy its version is taken from: the first member's (mergeMs).
    const applyStartedAt = clock();
    try {
      // The work directory itself must still hold what it held at the wave's start.
      if (!sameEntry(await readEntry(under(root, path)), snapshot.entries.get(path))) {
        hold(path, changes, true);
        continue;
      }
      // A version that points into its member's copy would point nowhere once the copy is removed.
      const copy = copies[first.member]!.copy.path;
      if (await holdsCopyPath(copy, path, first.after, needles.get(first.member) ?? [copy])) {
        for (const change of changes) {
          push(failed, change.member, {
            path,
            reason: `it holds the path of the member's copy (${copy}), which is removed after the merge, so it was not brought in`,
          });
        }
        continue;
      }
      if (dryRun) await refuseUnwritable(root, path, snapshot.entries.get(path), first.after);
      else await applyChange(root, copy, path, first, snapshot.entries.get(path));
      for (const change of changes) push(merged, change.member, { path, change: change.change });
    } catch (error) {
      for (const change of changes) push(failed, change.member, { path, reason: systemReason(error) });
    } finally {
      spend(first.member, applyStartedAt);
    }
  }

  let conflictsDirectory = input.conflictsDirectory;
  for (const conflict of held.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))) {
    if (conflictsDirectory === undefined && !dryRun) {
      try {
        conflictsDirectory = await mkdtemp(join(options.parentDirectory, "omega-society-conflicts-"));
      } catch {
        // Without a directory the members' versions are not saved; the conflict still names each one.
      }
    }
    const members: SocietyWorkDirectoryConflictMember[] = [];
    for (const change of conflict.changes) {
      const copy = copies[change.member]!;
      const after = change.after;
      const sha256 = after?.kind === "file"
        ? after.sha256
        : after?.kind === "symlink" ? createHash("sha256").update(after.target).digest("hex") : undefined;
      const saveStartedAt = clock();
      const savedPath = conflictsDirectory !== undefined && !dryRun
        ? await saveVersion(conflictsDirectory, waveIndex, copy.subtaskId, copy.copy.path, conflict.path, after)
        : undefined;
      spend(change.member, saveStartedAt);
      members.push({
        memberId: copy.memberId,
        subtaskId: copy.subtaskId,
        change: change.change,
        ...(sha256 !== undefined ? { sha256 } : {}),
        ...(savedPath !== undefined ? { savedPath } : {}),
      });
      push(conflicted, change.member, conflict.path);
    }
    conflicts.push({
      waveIndex,
      path: conflict.path,
      members,
      ...(conflict.taskDirectoryChanged ? { taskDirectoryChanged: true as const } : {}),
      ...(conflict.underConflict !== undefined ? { underConflict: conflict.underConflict } : {}),
    });
  }

  const byPathOrder = (left: { readonly path: string }, right: { readonly path: string }): number =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
  const merges = copies.map((copy, member): SocietyWorkDirectoryMerge => {
    const memberFailed = failed.get(member);
    const reason = notMerged.get(member);
    const memberCommitList = commits.get(member);
    const memberRefChanges = refChanges.get(member);
    const memberMergeMs = spentMs.get(member);
    return {
      waveIndex,
      subtaskId: copy.subtaskId,
      memberId: copy.memberId,
      merged: (merged.get(member) ?? []).sort(byPathOrder),
      conflicted: (conflicted.get(member) ?? []).sort(),
      ...(memberFailed !== undefined ? { failed: memberFailed.sort(byPathOrder) } : {}),
      ...(reason !== undefined ? { notMerged: reason } : {}),
      ...(memberCommitList !== undefined ? { commits: memberCommitList } : {}),
      ...(memberRefChanges !== undefined ? { refs: memberRefChanges } : {}),
      ...(copy.copy.copyBytes !== undefined ? { copyBytes: copy.copy.copyBytes } : {}),
      ...(copy.copy.copyMs !== undefined ? { copyMs: copy.copy.copyMs } : {}),
      // Absent for a copy left unmerged because its member did not stop in time: the merge never read it.
      ...(memberMergeMs !== undefined ? { mergeMs: memberMergeMs } : {}),
    };
  });
  return { merges, conflicts, ...(conflictsDirectory !== undefined ? { conflictsDirectory } : {}) };
}
