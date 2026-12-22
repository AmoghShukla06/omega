/**
 * Git-backed branch store (`omega-git-branch-store/v0`).
 *
 * The materialization layer for `evolveBranchPopulation`: every agent-type VARIANT is a real git branch in
 * a dedicated population repo, and reproduction forks a child branch off a parent — grafting in the
 * parent's traits plus any newly-forged capabilities. Reproduction is FAIL-CLOSED: a capability is
 * committed into the child branch ONLY if its verify command passes in the child's worktree; an
 * unverified trait is dropped, never propagated. So the population's genealogy is real git history and no
 * branch ever inherits code that doesn't work.
 *
 * SAFETY: operate on a DEDICATED population repo (an isolated dir / clone), NOT the live working tree — git
 * worktree checkouts switch files and the worktree-staleness hazard is real. Verified winners are promoted
 * to the canonical repo separately via the merge-back gate. Each variant gets its own worktree so variants
 * can be evaluated in parallel without checkout contention. `pathFor(branchRef)` gives the evaluator the
 * dir to run a variant's evaluation in.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { BranchStore, BranchVariant } from "./evolutionary-branch-population.js";
import { isSafeRelativePath } from "./code-merge-back.js";

function resolveUnderWorktree(worktree: string, rel: string): string {
  if (!isSafeRelativePath(rel)) {
    throw new Error(`unsafe capability path: ${rel}`);
  }
  const root = resolve(worktree);
  const full = resolve(root, rel);
  if (full !== root && !full.startsWith(root + "/")) {
    throw new Error(`capability path escapes worktree: ${rel}`);
  }
  return full;
}

function scrubbedVerifyEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TERM"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

export const OMEGA_GIT_BRANCH_STORE_PROTOCOL = "omega-git-branch-store/v0" as const;

export interface CapabilityArtifact {
  readonly files: readonly { readonly path: string; readonly content: string }[];
  /** Command that must exit 0 in the child worktree for the capability to be committed (fail-closed if absent? no — see resolver). */
  readonly verifyCommand?: string;
}

export interface CapabilityResolver {
  /** Resolve a capability id to its forged files + verify command. Return undefined to skip an unknown id. */
  resolve(capabilityId: string): CapabilityArtifact | undefined | Promise<CapabilityArtifact | undefined>;
}

export interface GitBranchStoreOptions {
  /** A DEDICATED population git repo (NOT the live working tree). */
  readonly repoDir: string;
  /** Where per-variant worktrees are created (one dir per branch). */
  readonly worktreeRoot: string;
  readonly resolveCapability: CapabilityResolver;
  readonly runTimeoutMs?: number;
  /** Require a verify command on every grafted capability (default true — unverifiable traits are dropped). */
  readonly requireVerify?: boolean;
  /**
   * Run verify commands in a login shell (`bash -lc`), which sources the user's profile (nvm, pyenv
   * and other PATH changes). Default false: `bash -c`, so a verdict does not depend on whose profile
   * ran it.
   */
  readonly loginShell?: boolean;
}

export interface GitBranchStore extends BranchStore {
  /** The worktree dir for a branch ref — where its variant's evaluation runs. */
  pathFor(branchRef: string): string | undefined;
  /** Capabilities that were DROPPED (verify failed / unresolved) during reproduction, by child branch. */
  readonly dropped: ReadonlyMap<string, readonly string[]>;
  /** Remove all created worktrees (best-effort). */
  cleanup(): void;
}

function git(repoDir: string, args: string[], timeout: number): string {
  return String(
    execFileSync("git", ["-C", repoDir, "-c", "user.email=omega@local", "-c", "user.name=omega", ...args], {
      timeout,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    })
  );
}

function sanitizeBranch(id: string): string {
  return id.replace(/[^a-zA-Z0-9._/-]/g, "-");
}

/**
 * Create a git-backed branch store. `fork` makes a real child branch off the parent's branch, writes +
 * VERIFIES each added capability in the child's worktree, commits only the ones that pass, and returns the
 * child branch ref. Fail-closed and deterministic given a deterministic resolver/verify.
 */
export function createGitBranchStore(options: GitBranchStoreOptions): GitBranchStore {
  const timeout = options.runTimeoutMs ?? 120_000;
  const requireVerify = options.requireVerify ?? true;
  const shellFlag = options.loginShell === true ? "-lc" : "-c";
  const worktreeByBranch = new Map<string, string>();
  const dropped = new Map<string, readonly string[]>();
  mkdirSync(options.worktreeRoot, { recursive: true });

  return {
    dropped,
    pathFor(branchRef: string): string | undefined {
      return worktreeByBranch.get(branchRef);
    },
    async fork(parent: BranchVariant, childId: string, addedCapabilities: readonly string[]): Promise<string> {
      const childBranch = sanitizeBranch(childId);
      const parentBranch = sanitizeBranch(parent.branchRef);
      // The child id names a checkout directory: it must stay under the worktree root before git touches it.
      if (!isSafeRelativePath(childBranch)) throw new Error(`unsafe branch id: ${childId}`);
      const worktree = join(options.worktreeRoot, childBranch);
      // Fresh child branch off the parent, in its own worktree.
      try { git(options.repoDir, ["worktree", "remove", worktree, "--force"], timeout); } catch { /* none yet */ }
      git(options.repoDir, ["worktree", "add", "-f", "-b", childBranch, worktree, parentBranch], timeout);
      worktreeByBranch.set(childBranch, worktree);

      const droppedHere: string[] = [];
      for (const capId of addedCapabilities) {
        const artifact = await Promise.resolve(options.resolveCapability.resolve(capId)).catch(() => undefined);
        if (artifact === undefined || artifact.files.length === 0) { droppedHere.push(capId); continue; }
        if (requireVerify && (!artifact.verifyCommand || artifact.verifyCommand.trim().length === 0)) {
          droppedHere.push(capId);
          continue;
        }
        // Reject the entire artifact if any file path escapes the worktree.
        let safeFiles: { readonly dest: string; readonly content: string }[];
        try {
          safeFiles = artifact.files.map((f) => ({ dest: resolveUnderWorktree(worktree, f.path), content: f.content }));
        } catch {
          droppedHere.push(capId);
          continue;
        }
        // write the capability's files into the worktree
        for (const f of safeFiles) {
          mkdirSync(dirname(f.dest), { recursive: true });
          writeFileSync(f.dest, f.content);
        }
        // verify IN the child worktree with a scrubbed environment; on failure, drop the capability's files (fail-closed)
        if (artifact.verifyCommand && artifact.verifyCommand.trim().length > 0) {
          let ok = true;
          try {
            execFileSync("bash", [shellFlag, artifact.verifyCommand], { cwd: worktree, timeout, env: scrubbedVerifyEnv(), stdio: ["ignore", "pipe", "pipe"] });
          } catch { ok = false; }
          if (!ok) {
            for (const f of safeFiles) { try { rmSync(f.dest, { force: true }); } catch { /* ignore */ } }
            droppedHere.push(capId);
          }
        }
      }
      dropped.set(childBranch, droppedHere);
      // Commit whatever verified (allow-empty so the branch always has a reproduction commit).
      git(worktree, ["add", "-A"], timeout);
      git(worktree, ["commit", "--allow-empty", "-m", `reproduce ${childBranch} from ${parentBranch} (+${addedCapabilities.length - droppedHere.length} verified caps)`], timeout);
      return childBranch;
    },
    cleanup(): void {
      for (const wt of worktreeByBranch.values()) {
        try { git(options.repoDir, ["worktree", "remove", wt, "--force"], timeout); } catch { /* best-effort */ }
        try { rmSync(wt, { recursive: true, force: true }); } catch { /* best-effort */ }
      }
    }
  };
}
