import { classifyGitRunFailure, type ReviewDiffFailureCause } from "./git-diff-failure.js";
import { execGit } from "./git-exec.js";
import { CHANGED_NAMES_OPTIONS, type chatDiffPathspecs } from "./diff-exclusions.js";

/**
 * Git-diff presets for `/review` (and `/code-review`). A premium code-review surface lets the operator
 * scope the review to a concrete diff — the working tree, the staged set, a base branch, or a single
 * commit — instead of a freeform description. This module parses the scope flags, runs the matching
 * `git diff`, and colorizes a unified diff for the terminal. Everything is fail-soft: outside a repo or
 * on any git error we return a reason and the caller falls back to the freeform review.
 */

export type ReviewDiffMode = "freeform" | "uncommitted" | "staged" | "base" | "commit";

export interface ReviewScope {
  readonly mode: ReviewDiffMode;
  /** The ref for `base`/`commit` modes (e.g. a branch or commit-ish). */
  readonly ref?: string;
  /** Any non-flag text the operator typed — a freeform focus hint that rides along with a preset. */
  readonly rest: string;
}

/**
 * Parse a `/review` argument body into a scope. Recognized flags:
 *   --uncommitted        working tree vs HEAD (default working-changes review)
 *   --staged             staged set (index vs HEAD)
 *   --base [ref]         vs a base branch (ref defaults to the repo's main/master, resolved later)
 *   --commit <ref>       a single commit
 * Anything else is treated as freeform focus text.
 */
export function parseReviewScope(body: string): ReviewScope {
  const tokens = body.trim().split(/\s+/).filter((token) => token.length > 0);
  let mode: ReviewDiffMode = "freeform";
  let ref: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === "--uncommitted" || token === "--working") {
      mode = "uncommitted";
    } else if (token === "--staged" || token === "--cached") {
      mode = "staged";
    } else if (token === "--base") {
      mode = "base";
      const next = tokens[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        ref = next;
        i += 1;
      }
    } else if (token === "--commit") {
      mode = "commit";
      const next = tokens[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        ref = next;
        i += 1;
      }
    } else if (token === "--json") {
      // Output-format flag stays on the same review scope and is not freeform focus text.
    } else {
      rest.push(token as string);
    }
  }
  return { mode, ...(ref !== undefined ? { ref } : {}), rest: rest.join(" ") };
}

export interface ReviewDiffResult {
  readonly ok: boolean;
  /**
   * OMEGA-QA-008 — WHICH failure this was, so callers can say something better than one generic
   * tail. `reason` stays a human string; `cause` is the machine discriminator.
   */
  readonly cause?: ReviewDiffFailureCause;
  /** The git argv actually run (for the receipt / transparency). */
  readonly command?: string;
  readonly diff?: string;
  /** `git diff --stat` summary line count: files changed / insertions / deletions. */
  readonly stat?: { readonly files: number; readonly insertions: number; readonly deletions: number };
  readonly reason?: string;
}

/**
 * Injectable git runner for tests. Returns stdout (or a promise of it), or throws/rejects on failure.
 */
export type GitRunner = (args: readonly string[], cwd: string) => string | Promise<string>;

/**
 * P2 — the real runner is ASYNC. `/review --staged`, `/code-review --base` and `/diff` run on the
 * thread that renders the TUI, and `execFileSync` froze it (no spinner, dropped keys) for every git
 * call — up to five `rev-parse` probes for a bare `--base`, and more to classify a failure.
 */
const defaultGitRunner: GitRunner = (args, cwd) =>
  execGit(args, {
    cwd,
    timeoutMs: 5_000,
    // A real working-tree diff can be many MB; a 1 MB cap would wrongly trip the fail-soft fallback
    // (caught in dogfood: a 132k-line diff fell back to freeform).
    maxBufferBytes: 64 * 1024 * 1024,
    // `git diff --no-index` returns 1 when it finds differences, but stdout is still the diff we need.
    ...(args.includes("--no-index") ? { allowedExitCodes: [1] } : {})
  });

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

function uncommittedGitArgs(): readonly string[] {
  return ["diff", "HEAD"];
}

function untrackedDiffArgs(path: string): readonly string[] {
  return ["diff", "--no-index", "--no-ext-diff", "--", "/dev/null", path];
}

const UNTRACKED_FILES: readonly string[] = ["ls-files", "--others", "--exclude-standard", "-z"];

/** Add the files Git has not tracked yet to a working-tree diff; `pathspecs` leaves out the same paths as in that diff. */
async function includeUntrackedDiffs(
  workspaceRoot: string,
  trackedDiff: string,
  run: GitRunner,
  pathspecs: typeof chatDiffPathspecs | undefined
): Promise<string> {
  let rawPaths: string;
  try {
    const leftOut = await pathspecs?.(workspaceRoot, async (matching) => run([...UNTRACKED_FILES, "--full-name", "--", ...matching], workspaceRoot));
    rawPaths = await run([...UNTRACKED_FILES, ...(leftOut === undefined ? [] : ["--", ...leftOut])], workspaceRoot);
  } catch {
    return trackedDiff;
  }
  if (!rawPaths.includes("\0")) return trackedDiff;
  const paths = rawPaths.split("\0").filter((path) => path.length > 0);
  if (paths.length === 0) return trackedDiff;
  const untrackedDiffs = await Promise.all(paths.map(async (path) => {
    try {
      return await run(untrackedDiffArgs(path), workspaceRoot);
    } catch {
      return "";
    }
  }));
  return [trackedDiff, ...untrackedDiffs].filter((diff) => diff.length > 0).join(trackedDiff.length > 0 ? "\n" : "");
}

function gitArgsForScope(scope: ReviewScope): readonly string[] | undefined {
  switch (scope.mode) {
    case "uncommitted":
      return uncommittedGitArgs();
    case "staged":
      return ["diff", "--cached"];
    case "base":
      // `<base>...HEAD` shows what HEAD adds relative to the merge-base — the standard PR diff.
      return scope.ref !== undefined ? ["diff", `${scope.ref}...HEAD`] : undefined;
    case "commit":
      return scope.ref !== undefined ? ["diff", `${scope.ref}~1`, scope.ref] : undefined;
    case "freeform":
    default:
      return undefined;
  }
}

/**
 * Compute the diff for a preset scope. `base` mode with no ref resolves the repo's default branch
 * (origin/HEAD → main → master). Fail-soft: any error returns `{ ok: false, reason }`. `pathspecs`
 * gives the git pathspecs of a diff; one for a model prompt leaves out chat's protected paths.
 */
export async function computeReviewDiff(
  workspaceRoot: string,
  scope: ReviewScope,
  run: GitRunner = defaultGitRunner,
  pathspecs?: typeof chatDiffPathspecs
): Promise<ReviewDiffResult> {
  if (scope.mode === "freeform") {
    return { ok: false, cause: "no-scope", reason: "no diff scope" };
  }
  let effectiveScope = scope;
  if (scope.mode === "base" && scope.ref === undefined) {
    const base = await resolveDefaultBaseRef(workspaceRoot, run);
    if (base === undefined) {
      return { ok: false, cause: "unresolved-base", reason: "could not resolve a default base branch; pass --base <ref>" };
    }
    effectiveScope = { ...scope, ref: base };
  }
  const withPathspecs = async (diffArgs: readonly string[]): Promise<readonly string[]> => pathspecs === undefined ? diffArgs : [...diffArgs, "--", ...await pathspecs(workspaceRoot, async (matching) => run([...diffArgs, ...CHANGED_NAMES_OPTIONS, ...matching], workspaceRoot))];
  const scopeArgs = gitArgsForScope(effectiveScope), args = scopeArgs && await withPathspecs(scopeArgs);
  if (args === undefined) {
    return { ok: false, cause: "missing-ref", reason: `scope '${scope.mode}' needs a ref` };
  }
  try {
    let diff = await run(args, workspaceRoot);
    if (effectiveScope.mode === "uncommitted") {
      diff = await includeUntrackedDiffs(workspaceRoot, diff, run, pathspecs);
    }
    const stat = computeStat(diff);
    return { ok: true, command: `git ${args.join(" ")}`, diff, stat };
  } catch {
    // In a newly initialized repository with no commits yet, HEAD is unborn: diff against git's empty tree.
    if (effectiveScope.mode === "uncommitted") {
      let hasHead = false;
      try {
        await run(["rev-parse", "--verify", "--quiet", "HEAD"], workspaceRoot);
        hasHead = true;
      } catch {
        hasHead = false;
      }
      if (!hasHead) {
        try {
          await run(["rev-parse", "--is-inside-work-tree"], workspaceRoot);
          let diff = await run(await withPathspecs(["diff", EMPTY_TREE]), workspaceRoot);
          diff = await includeUntrackedDiffs(workspaceRoot, diff, run, pathspecs);
          const stat = computeStat(diff);
          return { ok: true, command: `git diff ${EMPTY_TREE}`, diff, stat };
        } catch {
          // Fall through to normal failure classification.
        }
      }
    }
    // The runner discards stderr, so establish the cause by probing rather than guessing.
    const cause = await classifyGitRunFailure(workspaceRoot, run);
    return { ok: false, cause, command: `git ${args.join(" ")}`, reason: `git ${args.join(" ")} failed` };
  }
}

async function resolveDefaultBaseRef(workspaceRoot: string, run: GitRunner): Promise<string | undefined> {
  for (const candidate of ["origin/HEAD", "main", "master", "origin/main", "origin/master"]) {
    try {
      await run(["rev-parse", "--verify", "--quiet", candidate], workspaceRoot);
      return candidate;
    } catch {
      // try next
    }
  }
  return undefined;
}

/** Count changed files / +lines / -lines from a unified diff body (no extra git call). */
export function computeStat(diff: string): { files: number; insertions: number; deletions: number } {
  let files = 0;
  let insertions = 0;
  let deletions = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      files += 1;
    } else if (line.startsWith("+") && !line.startsWith("+++")) {
      insertions += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      deletions += 1;
    }
  }
  return { files, insertions, deletions };
}

/** Colorize a unified diff for the terminal: green additions, red deletions, dim hunk/file headers. */
export function colorizeUnifiedDiff(diff: string, color: boolean): string {
  if (!color) {
    return diff;
  }
  const green = "\x1b[32m";
  const red = "\x1b[31m";
  const dim = "\x1b[90m";
  const cyan = "\x1b[36m";
  const reset = "\x1b[0m";
  return diff
    .split("\n")
    .map((line) => {
      if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git ") || line.startsWith("index ")) {
        return `${dim}${line}${reset}`;
      }
      if (line.startsWith("@@")) {
        return `${cyan}${line}${reset}`;
      }
      if (line.startsWith("+")) {
        return `${green}${line}${reset}`;
      }
      if (line.startsWith("-")) {
        return `${red}${line}${reset}`;
      }
      return line;
    })
    .join("\n");
}
