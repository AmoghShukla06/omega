import { execFileSync } from "node:child_process";
import { readdirSync, rmdirSync, rmSync, statSync, type Dirent } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * W2-00 — orphaned background-worktree sweep.
 *
 * Background lanes check out isolated git worktrees under `$TMPDIR/omega-chat-worktrees/…` (one
 * ~136MB checkout per lane). Crashed processes and interrupted tests leak them — observed: 83GB /
 * 307 abandoned checkouts. This module decides, PURELY (directory list + durable lane records in,
 * delete-list out), which checkouts are safe to reclaim; a thin runner applies the decision through
 * injected fs effects so the logic stays unit-testable without touching disk.
 *
 * A directory is ORPHANED only when BOTH hold:
 *   (a) no durable lane record references it, or every record that does is settled
 *       (done / failed / cancelled) — records still `running` or resumable (`stale`) always protect;
 *   (b) its mtime is older than the age threshold (default 24h, env `OMEGA_WORKTREE_SWEEP_MAX_AGE_H`).
 * Conservative by construction: other live sessions sharing the durable store surface as
 * running/stale records, and nothing younger than the threshold is ever touched.
 */

export const WORKTREE_SWEEP_MAX_AGE_ENV = "OMEGA_WORKTREE_SWEEP_MAX_AGE_H";
export const DEFAULT_WORKTREE_SWEEP_MAX_AGE_HOURS = 24;

/** One enumerated checkout directory under the worktree root. */
export interface WorktreeSweepCandidate {
  readonly path: string;
  readonly mtimeMs: number;
  /** A dirty or unmerged checkout is never an orphan, even when it is old. */
  readonly hasChanges?: boolean;
}

export type WorktreeSweepLaneStatus = "running" | "done" | "failed" | "stale" | "cancelled";

/** The sweep-relevant projection of a durable background-lane record. */
export interface WorktreeSweepLaneRecord {
  readonly status: WorktreeSweepLaneStatus;
  readonly worktreePath?: string;
  /** Set after the lane's checkout diff was durably exported (or proven clean). */
  readonly recoveryPatchPath?: string;
}

/** Resolve the orphan age threshold: `OMEGA_WORKTREE_SWEEP_MAX_AGE_H` (positive hours, fractions ok), default 24h. */
export function resolveWorktreeSweepMaxAgeMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[WORKTREE_SWEEP_MAX_AGE_ENV];
  if (raw !== undefined && raw.trim().length > 0) {
    const hours = Number(raw);
    if (Number.isFinite(hours) && hours > 0) {
      return hours * 60 * 60 * 1000;
    }
  }
  return DEFAULT_WORKTREE_SWEEP_MAX_AGE_HOURS * 60 * 60 * 1000;
}

/**
 * Pure decision: which candidates are orphaned and safe to delete. A candidate survives when it is
 * younger than `maxAgeMs`, has uncommitted/unmerged changes, OR any running/stale lane record references it
 * (path-equal, or one path contains the other, so a protected checkout also protects its parent session directory).
 */
export function selectOrphanedWorktrees(input: {
  readonly candidates: readonly WorktreeSweepCandidate[];
  readonly records: readonly WorktreeSweepLaneRecord[];
  readonly nowMs: number;
  readonly maxAgeMs: number;
}): WorktreeSweepCandidate[] {
  const heldPaths: string[] = [];
  for (const record of input.records) {
    if (record.worktreePath === undefined) {
      continue;
    }
    if (record.status !== "running" && record.status !== "stale" && record.recoveryPatchPath !== undefined) {
      continue; // terminal lanes release only after their diff was exported (or proven clean)
    }
    heldPaths.push(path.resolve(record.worktreePath));
  }
  return input.candidates.filter((candidate) => {
    if (candidate.hasChanges !== false) {
      return false; // dirty or unknown work is never disposable
    }
    if (input.nowMs - candidate.mtimeMs < input.maxAgeMs) {
      return false; // too young — a live lane we cannot see may still be inside
    }
    const resolved = path.resolve(candidate.path);
    return !heldPaths.some((held) => pathsOverlap(held, resolved));
  });
}

/** True when the paths are equal or one contains the other (separator-boundary safe). */
function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
}

/** Injected fs effects — the runner never touches the filesystem directly. */
export interface WorktreeSweepFsIo {
  /** Enumerate checkout directories under the worktree root (may throw; the caller treats that as a failed sweep). */
  readonly listCandidates: () => readonly WorktreeSweepCandidate[];
  /** Recursive size of a directory in bytes (for the receipt line). */
  readonly directorySizeBytes: (dirPath: string) => number;
  /** Delete one checkout directory; MUST throw on failure so the runner can count it and retry next sweep. */
  readonly removeDirectory: (dirPath: string) => void;
  /** Optional one-shot cleanup after any removal (e.g. `git worktree prune`); best-effort. */
  readonly finalize?: () => void;
}

export interface WorktreeSweepOutcome {
  readonly removedCount: number;
  readonly removedBytes: number;
  /** Orphans whose deletion failed this pass (still on disk; the next sweep retries them). */
  readonly failedCount: number;
  /** Old dirty/unmerged checkouts deliberately preserved for operator review. */
  readonly protectedCount?: number;
  readonly protectedPaths?: readonly string[];
}

/**
 * Apply the pure decision through injected fs effects. Individual delete failures are counted, never
 * thrown — a checkout held open by a live process simply waits for the next sweep. `listCandidates`
 * failures DO propagate: the caller reports one non-fatal note and moves on.
 */
export function runWorktreeSweep(input: {
  readonly records: readonly WorktreeSweepLaneRecord[];
  readonly maxAgeMs: number;
  readonly nowMs?: number;
  readonly fs: WorktreeSweepFsIo;
}): WorktreeSweepOutcome {
  const nowMs = input.nowMs ?? Date.now();
  const candidates = input.fs.listCandidates();
  const orphans = selectOrphanedWorktrees({
    candidates,
    records: input.records,
    nowMs,
    maxAgeMs: input.maxAgeMs
  });
  const protectedCount = candidates.filter((candidate) =>
    candidate.hasChanges === true && nowMs - candidate.mtimeMs >= input.maxAgeMs
  ).length;
  let removedCount = 0;
  let removedBytes = 0;
  let failedCount = 0;
  for (const orphan of orphans) {
    let sizeBytes = 0;
    try {
      sizeBytes = input.fs.directorySizeBytes(orphan.path);
    } catch {
      // Size is receipt garnish — an unreadable subtree must not block the reclaim.
    }
    try {
      input.fs.removeDirectory(orphan.path);
      removedCount += 1;
      removedBytes += sizeBytes;
    } catch {
      failedCount += 1;
    }
  }
  if (removedCount > 0) {
    try {
      input.fs.finalize?.();
    } catch {
      // Metadata cleanup is best-effort.
    }
  }
  return { removedCount, removedBytes, failedCount, ...(protectedCount > 0 ? { protectedCount } : {}) };
}

/** The shared worktree root every `prepareBackgroundWorktree` checkout lives under. */
export function defaultWorktreeSweepRoot(): string {
  return path.join(tmpdir(), "omega-chat-worktrees");
}

/**
 * Real fs effects for the sweep. Layout under the root is `<repo-hash>/<session>/<taskId>`; the
 * task directories (depth 3) are the checkouts, so those are the candidates. After deleting a
 * checkout, now-empty session/bucket parents are pruned; `finalize` runs `git worktree prune` on
 * the current workspace so this repo's stale registrations go too.
 */
export function createWorktreeSweepFsIo(options: {
  readonly rootDir?: string;
  readonly workspaceRoot?: string;
} = {}): WorktreeSweepFsIo {
  const rootDir = path.resolve(options.rootDir ?? defaultWorktreeSweepRoot());
  return {
    listCandidates: () => {
      const candidates: WorktreeSweepCandidate[] = [];
      for (const bucket of listSubdirectories(rootDir)) {
        for (const session of listSubdirectories(bucket)) {
          for (const checkout of listSubdirectories(session)) {
            try {
              candidates.push({
                path: checkout,
                mtimeMs: statSync(checkout).mtimeMs,
                // A failed inspection is treated as dirty; deleting an unknown checkout is never safe.
                hasChanges: options.workspaceRoot === undefined
                  ? false
                  : inspectWorktreeChanges(options.workspaceRoot, checkout) ?? true
              });
            } catch {
              // Raced away between readdir and stat — skip.
            }
          }
        }
      }
      return candidates;
    },
    directorySizeBytes: (dirPath) => directorySizeBytes(dirPath),
    removeDirectory: (dirPath) => {
      const resolved = path.resolve(dirPath);
      if (!resolved.startsWith(rootDir + path.sep)) {
        throw new Error(`refusing to delete outside worktree root: ${resolved}`);
      }
      rmSync(resolved, { recursive: true, force: true });
      removeEmptyParents(resolved, rootDir);
    },
    finalize: () => {
      if (options.workspaceRoot === undefined) {
        return;
      }
      try {
        execFileSync("git", ["-C", options.workspaceRoot, "worktree", "prune"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"]
        });
      } catch {
        // Not a git workspace / git unavailable — nothing to prune.
      }
    }
  };
}

function inspectWorktreeChanges(workspaceRoot: string, checkout: string): boolean | undefined {
  try {
    const run = (args: readonly string[]): string => execFileSync("git", ["-C", checkout, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();
    const status = run(["status", "--porcelain=v1", "--untracked-files=all"]);
    const laneHead = run(["rev-parse", "HEAD"]);
    const workspaceHead = execFileSync("git", ["-C", workspaceRoot, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();
    let unmerged = false;
    if (laneHead !== workspaceHead) {
      try {
        execFileSync("git", ["-C", workspaceRoot, "merge-base", "--is-ancestor", laneHead, workspaceHead], {
          stdio: ["ignore", "pipe", "pipe"]
        });
      } catch {
        unmerged = true;
      }
    }
    return status.length > 0 || unmerged;
  } catch {
    // If git cannot establish a safe answer, preserve the checkout rather than deleting it.
    return undefined;
  }
}

function listSubdirectories(dirPath: string): string[] {
  try {
    return readdirSync(dirPath, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(dirPath, entry.name));
  } catch {
    return []; // missing root or unreadable level — nothing to enumerate
  }
}

function directorySizeBytes(dirPath: string): number {
  let total = 0;
  let entries: readonly Dirent[];
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return total;
  }
  for (const entry of entries) {
    const entryPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += directorySizeBytes(entryPath);
    } else if (entry.isFile()) {
      try {
        total += statSync(entryPath).size;
      } catch {
        // Raced away — skip.
      }
    }
  }
  return total;
}

/** Prune now-empty session/bucket directories after a checkout is deleted (never the root itself). */
function removeEmptyParents(deletedPath: string, rootDir: string): void {
  let parent = path.dirname(deletedPath);
  while (parent !== rootDir && parent.startsWith(rootDir + path.sep)) {
    try {
      rmdirSync(parent); // non-recursive: only succeeds when empty
    } catch {
      return; // non-empty or busy — stop climbing
    }
    parent = path.dirname(parent);
  }
}
