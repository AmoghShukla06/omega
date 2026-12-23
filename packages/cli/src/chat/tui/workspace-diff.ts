/**
 * The workspace diff the interactive skeptic reviews — one concern: what the workspace's files look
 * like now against the last commit, as git reports it, bounded and redacted for a model prompt.
 *
 * Why the skeptic needs it: the transcript evidence core hands a verifier keeps each tool
 * observation to a ~1,200-character excerpt and only the newest 20 messages
 * (runtime-adversarial-evidence.ts), so an edited assertion can be cut out of an edit's result or
 * scrolled out of the window entirely. Red→green evidence read from command lines cannot prove the
 * test was left alone (tamper routes kept turning up), so the skeptic reviews the change itself.
 *
 * Read-only toward the repository: `git diff`, `git ls-files` and `git rev-parse` with optional
 * locks disabled, so it never rewrites the index. Against the commit HEAD named when the turn was
 * SUBMITTED ({@link readWorkspaceBaseRevision}), not the current HEAD: an agent told to "fix it and
 * commit" would otherwise empty the diff while its red→green still held. Commit objects survive an
 * amend or a reset, so the base stays readable. Uncommitted edits that predate the turn can still
 * appear, and the text says so. Best effort — a failure yields a one-line account, never a throw.
 *
 * Known limits, each stated rather than hidden: a single file's diff over {@link FILE_DIFF_MAX_CHARS}
 * keeps its head and tail and names what it cut, so an edited assertion in the middle of a large
 * reformatted test diff can fall in the cut; gitignored files (node_modules, a venv, `.env`) never
 * appear in `git diff`, so a write there shows only as a path this turn's tools wrote that is absent
 * from the diff; and a git that does not answer within the timeout yields the one-line account.
 */
import { execFile } from "node:child_process";
import { LocalSandbox } from "@omega/core";
import { chatSandboxPolicy } from "../sandbox-policy.js"; import { CHANGED_NAMES_OPTIONS, CHAT_DIFF_LEFT_OUT, chatDiffExclusions, chatDiffPathspecs, hasChatForbiddenName } from "../diff-exclusions.js";
import { safeTuiText } from "./error-safety.js";
import { isTestVerdictPath } from "./red-green-mutation.js";

export const WORKSPACE_DIFF_MAX_CHARS = 16_000;
const FILE_DIFF_MAX_CHARS = 6_000;
const FILE_DIFF_MIN_EXCERPT_CHARS = 400;
const UNTRACKED_MAX_FILES = 20;
const UNTRACKED_FILE_MAX_BYTES = 64 * 1024;
const GIT_TIMEOUT_MS = 5_000;
/** The base revision is awaited before a turn's first run, so it gets a shorter leash. */
const BASE_REVISION_TIMEOUT_MS = 2_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const LISTED_PATHS_MAX = 60;
/**
 * Omega's own workspace state (`.omega/`: chat memory, session records, diagnostics) is never the
 * turn's work, and it and the other protected paths (`.env`, `.ssh`, `secrets`) must not be shipped into a prompt.
 */
const pathspec = (root: string): string[] => [".", ...chatDiffExclusions(root)];
const diffPathspec = async (root: string, base: string): Promise<string[]> =>
  [".", ...await chatDiffPathspecs(root, (matching) => git(root, ["diff", base, ...CHANGED_NAMES_OPTIONS, ...matching]))];

export interface WorkspaceDiffOptions {
  readonly maxChars?: number;
  /** Workspace-relative paths the turn's own tools wrote, so the skeptic can tell them from older edits. */
  readonly touchedPaths?: readonly string[];
  /**
   * The object to diff against — the commit (or, in a repository with no commit yet, the empty tree)
   * that {@link readWorkspaceBaseRevision} read when the turn was submitted. Absent ⇒ the current HEAD.
   */
  readonly baseRevision?: string;
}

interface FileDiff {
  readonly path: string;
  readonly status: "M" | "A" | "D" | "R" | "?";
  readonly text: string;
}

function git(root: string, args: readonly string[], timeout = GIT_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["--no-optional-locks", "-c", "core.quotepath=off", ...args], {
      cwd: root,
      timeout,
      maxBuffer: GIT_MAX_BUFFER,
      encoding: "utf8",
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat", LC_ALL: "C" },
    }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

/** A hard bound that keeps both ends and says exactly how much was cut. */
function excerpt(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const marker = `\n[… ${text.length - limit} chars of this file's diff omitted …]\n`;
  const head = Math.ceil((limit - marker.length) * 0.7);
  const tail = Math.max(0, limit - marker.length - head);
  return `${text.slice(0, head)}${marker}${tail > 0 ? text.slice(-tail) : ""}`;
}

function trackedFileDiffs(patch: string): FileDiff[] {
  return patch.split(/^(?=diff --git )/mu).filter((chunk) => chunk.startsWith("diff --git ")).map((chunk) => {
    const header = /^diff --git a\/(.+?) b\/(.+)$/mu.exec(chunk);
    const status = /^deleted file mode/mu.test(chunk) ? "D"
      : /^new file mode/mu.test(chunk) ? "A"
        : /^rename from/mu.test(chunk) ? "R"
          : "M";
    return { path: header?.[2] ?? header?.[1] ?? "?", status, text: chunk.trimEnd() };
  });
}

async function untrackedFileDiffs(
  root: string,
  rank: (file: string) => number,
): Promise<{ readonly diffs: FileDiff[]; readonly unshown: number }> {
  const listed = (await git(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...pathspec(root)]))
    .split("\0").filter((entry) => entry.length > 0 && !hasChatForbiddenName(entry))
    // Ranked BEFORE the cap, so a new conftest.py or snapshot is never the 21st file left unread.
    .map((file, index) => ({ file, index }))
    .sort((left, right) => rank(left.file) - rank(right.file) || left.index - right.index)
    .map(({ file }) => file);
  const diffs: FileDiff[] = [];
  // Read as `file_read` reads, so an untracked link to a protected path or out of the workspace shows no contents.
  const sandbox = new LocalSandbox(chatSandboxPolicy(root));
  for (const file of listed.slice(0, UNTRACKED_MAX_FILES)) {
    let body: string;
    try {
      const bytes = Buffer.from(await sandbox.readFileBytes(file));
      body = bytes.includes(0)
        ? "(binary file)"
        : bytes.subarray(0, UNTRACKED_FILE_MAX_BYTES).toString("utf8").split("\n").map((line) => `+${line}`).join("\n")
          + (bytes.length > UNTRACKED_FILE_MAX_BYTES ? `\n[… ${bytes.length - UNTRACKED_FILE_MAX_BYTES} bytes omitted …]` : "");
    } catch {
      body = "(unreadable)";
    }
    diffs.push({ path: file, status: "?", text: `diff --git a/${file} b/${file}\nuntracked file\n--- /dev/null\n+++ b/${file}\n${body}` });
  }
  return { diffs, unshown: Math.max(0, listed.length - UNTRACKED_MAX_FILES) };
}

/**
 * What the skeptic's diff is anchored to: the commit HEAD names now, read when a turn is submitted.
 * In a repository with no commit yet it is the empty tree, so a first commit made during the turn
 * still shows every file it added. `undefined` outside a repository or when git does not answer —
 * the diff then falls back to the current HEAD.
 */
export async function readWorkspaceBaseRevision(root: string | undefined): Promise<string | undefined> {
  if (root === undefined || root.length === 0) return undefined;
  try {
    if ((await git(root, ["rev-parse", "--is-inside-work-tree"], BASE_REVISION_TIMEOUT_MS)).trim() !== "true") return undefined;
  } catch {
    return undefined;
  }
  try {
    const head = (await git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], BASE_REVISION_TIMEOUT_MS)).trim();
    if (head.length > 0) return head;
  } catch {
    // No commit yet (an unborn branch): fall through to the empty tree.
  }
  try {
    const emptyTree = (await git(root, ["hash-object", "-t", "tree", "/dev/null"], BASE_REVISION_TIMEOUT_MS)).trim();
    return emptyTree.length > 0 ? emptyTree : undefined;
  } catch {
    return undefined;
  }
}

async function currentHead(root: string): Promise<string | undefined> {
  try {
    const head = (await git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).trim();
    return head.length > 0 ? head : undefined;
  } catch {
    return undefined;
  }
}

/** How {@link readWorkspaceDiff} starts its placeholder when git cannot produce a diff. */
const WORKSPACE_DIFF_UNAVAILABLE_PREFIX = "(No workspace diff:";

/**
 * True when {@link readWorkspaceDiff} produced an actual diff (possibly an empty one) for the skeptic.
 * False for no workspace root or a placeholder: then the skeptic judged from transcript excerpts only,
 * which is not enough for red→green to waive the fresh-context critic.
 */
export function workspaceDiffReviewable(diff: string | undefined): boolean {
  return diff !== undefined && !diff.startsWith(WORKSPACE_DIFF_UNAVAILABLE_PREFIX);
}

/**
 * The redacted workspace diff for the skeptic, or `undefined` without a workspace root. Test, snapshot
 * and runner-config files come first, then the files the turn wrote, then the rest; every changed
 * path is listed even when its hunks do not fit.
 */
export async function readWorkspaceDiff(root: string | undefined, options: WorkspaceDiffOptions = {}): Promise<string | undefined> {
  if (root === undefined || root.length === 0) return undefined;
  const maxChars = options.maxChars ?? WORKSPACE_DIFF_MAX_CHARS;
  const unavailable = (reason: string): string =>
    `${WORKSPACE_DIFF_UNAVAILABLE_PREFIX} ${reason}. Review the recorded tool calls and observations instead.)`;
  try {
    // Outside a repository `git diff` silently switches to comparing paths, so ask first.
    if ((await git(root, ["rev-parse", "--is-inside-work-tree"])).trim() !== "true") return unavailable("the workspace is not a git work tree");
  } catch {
    return unavailable("the workspace is not a git repository");
  }
  const base = options.baseRevision ?? "HEAD";
  const touched = new Set(options.touchedPaths ?? []);
  const rankPath = (file: string): number => (isTestVerdictPath(file) ? 0 : touched.has(file) ? 1 : 2);
  let tracked: FileDiff[];
  let untracked: { readonly diffs: FileDiff[]; readonly unshown: number };
  try {
    tracked = trackedFileDiffs(await git(root, ["diff", base, "--no-color", "--no-ext-diff", "--no-textconv", "--relative", "-M", "--", ...await diffPathspec(root, base)]));
    untracked = await untrackedFileDiffs(root, rankPath);
  } catch {
    return unavailable("git could not produce it (no commit yet, or the diff is too large)");
  }
  const head = options.baseRevision !== undefined ? await currentHead(root) : undefined;
  const headMoved = options.baseRevision !== undefined && head !== undefined && head !== options.baseRevision;
  const baseLabel = options.baseRevision === undefined ? "the last commit" : "the commit the turn started from";
  const files = [...tracked, ...untracked.diffs]
    .map((file, index) => ({ file, index }))
    .sort((left, right) => rankPath(left.file.path) - rankPath(right.file.path) || left.index - right.index)
    .map(({ file }) => file);
  const headMovedLine = headMoved
    ? `HEAD moved during the turn (${shortRevision(options.baseRevision)} → ${shortRevision(head)}): work committed during the turn still appears in this diff.`
    : undefined;
  if (files.length === 0) {
    return [`(No changes against ${baseLabel}, and no untracked files.)`, ...(headMovedLine !== undefined ? [headMovedLine] : [])].join("\n");
  }

  const listing = files.slice(0, LISTED_PATHS_MAX).map((file) => `${file.status} ${file.path}`).join(", ")
    + (files.length > LISTED_PATHS_MAX ? `, … ${files.length - LISTED_PATHS_MAX} more` : "")
    + (untracked.unshown > 0 ? ` (+${untracked.unshown} untracked files not shown)` : "");
  const shown = new Set(files.map((file) => file.path));
  const writtenButAbsent = [...touched].filter((file) => !shown.has(file));
  const lines = [
    options.baseRevision === undefined
      ? "Changes against the last commit (HEAD); edits made before this turn can appear here too."
      : `Changes against the commit the turn started from (${shortRevision(options.baseRevision)}); uncommitted edits made before this turn can appear here too.`,
    ...(headMovedLine !== undefined ? [headMovedLine] : []),
    `Changes under protected paths are left out: ${CHAT_DIFF_LEFT_OUT}.`,
    `Changed paths (M modified, A added, D deleted, R renamed, ? untracked): ${listing}`,
    ...(touched.size > 0 ? [`Paths this turn's tools wrote: ${[...touched].slice(0, LISTED_PATHS_MAX).join(", ")}`] : []),
    ...(writtenButAbsent.length > 0
      ? [`Written this turn but absent from this diff (unchanged, gitignored or outside the repository; check them in the tool record): ${writtenButAbsent.slice(0, LISTED_PATHS_MAX).join(", ")}`]
      : []),
  ];
  let used = lines.join("\n").length;
  const omitted: string[] = [];
  for (const file of files) {
    // A file that does not fit whole is shown in part while a useful excerpt still fits.
    const room = Math.min(FILE_DIFF_MAX_CHARS, maxChars - used - 1);
    if (room < FILE_DIFF_MIN_EXCERPT_CHARS && file.text.length > room) {
      omitted.push(file.path);
      continue;
    }
    const text = excerpt(file.text, room);
    lines.push(text);
    used += text.length + 1;
  }
  if (omitted.length > 0) lines.push(`[diff not shown for ${omitted.length} file(s), over the budget: ${omitted.slice(0, LISTED_PATHS_MAX).join(", ")}]`);
  return safeTuiText(lines.join("\n"));
}

function shortRevision(revision: string | undefined): string {
  return revision === undefined ? "?" : revision.slice(0, 12);
}
