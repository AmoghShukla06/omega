/**
 * item 2: `omega chat --worktree <name>` starts the chat in a git worktree of this repository.
 *
 * The worktree lives at `<repo>/.omega/worktrees/<name>` on the branch `omega/worktree/<name>`. The first
 * launch makes it from the current HEAD; a later launch with the same name reopens it. Unlike the
 * `/background coder` checkouts (temporary, swept after a day), these belong to the user: Omega never
 * removes them. `git worktree remove .omega/worktrees/<name>` does, when the user is done.
 */
import { existsSync, lstatSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { execGit } from "./git-exec.js";
import { ensureOmegaDirGitignore, OMEGA_DIR_NAME } from "./omega-dir-gitignore.js";
import { formatWorktreeSetupFailure, setupCreatedWorktree } from "./worktree-setup.js";

const GIT_METADATA_TIMEOUT_MS = 15_000;
const GIT_WORKTREE_ADD_TIMEOUT_MS = 120_000;

export const CHAT_WORKTREE_FLAG = "--worktree";
export const CHAT_WORKTREE_BRANCH_PREFIX = "omega/worktree/";

export type ChatWorktreeResult =
  | { readonly ok: true; readonly name: string; readonly path: string; readonly branch: string; readonly created: boolean; readonly repo: string }
  | { readonly ok: false; readonly name: string; readonly reason: string };

/** A worktree name is one path segment of letters, digits, dot, dash or underscore (no leading dot). */
export function validChatWorktreeName(name: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/.test(name) && !name.includes("..") && !name.endsWith(".lock");
}

/** The `--worktree` value in argv (`--worktree name` or `--worktree=name`), when present. */
export function chatWorktreeArg(args: readonly string[]): { readonly present: boolean; readonly value?: string } {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === CHAT_WORKTREE_FLAG) {
      const value = args[index + 1];
      return value === undefined || value.startsWith("--") ? { present: true } : { present: true, value };
    }
    if (arg.startsWith(`${CHAT_WORKTREE_FLAG}=`)) {
      const value = arg.slice(CHAT_WORKTREE_FLAG.length + 1);
      return value.length > 0 ? { present: true, value } : { present: true };
    }
  }
  return { present: false };
}

/** argv without `--worktree <name>` and without `--workspace <dir>`, so a caller can set `--workspace` itself. */
export function withoutWorktreeAndWorkspaceArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === CHAT_WORKTREE_FLAG || arg === "--workspace") {
      const value = args[index + 1];
      if (value !== undefined && !value.startsWith("--")) index += 1;
      continue;
    }
    if (arg.startsWith(`${CHAT_WORKTREE_FLAG}=`) || arg.startsWith("--workspace=")) continue;
    out.push(arg);
  }
  return out;
}

/** Make (or reopen) the named worktree of the repository that holds `workspaceRoot`. Never throws. */
export async function prepareChatWorktree(input: { readonly workspaceRoot: string; readonly name: string }): Promise<ChatWorktreeResult> {
  const name = input.name.trim();
  if (!validChatWorktreeName(name)) {
    return { ok: false, name, reason: `"${input.name}" is not a worktree name: use letters, digits, dot, dash or underscore (up to 64), not starting with a dot` };
  }
  const repo = await git(input.workspaceRoot, ["rev-parse", "--show-toplevel"]);
  if (repo === undefined) {
    return { ok: false, name, reason: `${input.workspaceRoot} is not inside a git repository, so there is nothing to make a worktree of` };
  }
  // A worktree of a worktree belongs to the main checkout: resolve to it so names stay in one place.
  const commonDir = await git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const mainRepo = commonDir !== undefined && path.basename(commonDir) === ".git" ? path.dirname(commonDir) : repo;
  const worktreePath = path.join(mainRepo, ".omega", "worktrees", name);
  const branch = `${CHAT_WORKTREE_BRANCH_PREFIX}${name}`;
  const registered = await registeredWorktrees(mainRepo);
  if (registered.has(path.resolve(worktreePath)) && existsSync(worktreePath)) {
    return { ok: true, name, path: worktreePath, branch: registered.get(path.resolve(worktreePath)) ?? branch, created: false, repo: mainRepo };
  }
  if (existsSync(worktreePath)) {
    return { ok: false, name, reason: `${worktreePath} exists but is not a git worktree; move it away or pick another name` };
  }
  // A repository can commit `.omega` as a link to anywhere: never make a checkout through one. In a real
  // `.omega/`, write its self-ignoring `.gitignore` first so the new checkout never shows in `git status`.
  const omegaDir = path.join(mainRepo, OMEGA_DIR_NAME);
  if (!isRealDirectoryOrAbsent(omegaDir)) {
    return { ok: false, name, reason: `${omegaDir} is not a plain folder (a link?), so no worktree is made through it` };
  }
  ensureOmegaDirGitignore(omegaDir);
  const branchExists = (await git(mainRepo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])) !== undefined;
  try {
    // Drop stale registrations (a worktree folder deleted by hand) so the add below is not refused.
    await git(mainRepo, ["worktree", "prune"]);
    const addArgs = branchExists
      ? ["-C", mainRepo, "worktree", "add", worktreePath, branch]
      : ["-C", mainRepo, "worktree", "add", "-b", branch, worktreePath, "HEAD"];
    await execGit(addArgs, { cwd: mainRepo, timeoutMs: GIT_WORKTREE_ADD_TIMEOUT_MS });
  } catch (error) {
    return { ok: false, name, reason: `git worktree add failed: ${errorText(error)}` };
  }
  const setup = await setupCreatedWorktree({
    sourceRoot: mainRepo,
    worktreeRoot: worktreePath,
    branch,
    created: true
  });
  if (!setup.ok) {
    await removeCreatedChatWorktree(mainRepo, worktreePath, branch);
    return { ok: false, name, reason: formatWorktreeSetupFailure(setup) };
  }
  return { ok: true, name, path: worktreePath, branch, created: true, repo: mainRepo };
}

/** The one line a chat prints when it starts in a worktree. */
export function formatChatWorktreeNotice(result: Extract<ChatWorktreeResult, { ok: true }>): string {
  return `${result.created ? "Made" : "Reopened"} worktree ${result.name} at ${result.path} (branch ${result.branch}). Remove it when done: git worktree remove ${path.relative(result.repo, result.path) || result.path}\n`;
}

async function registeredWorktrees(repo: string): Promise<Map<string, string | undefined>> {
  const out = new Map<string, string | undefined>();
  const listing = await git(repo, ["worktree", "list", "--porcelain"]);
  if (listing === undefined) return out;
  let current: string | undefined;
  for (const line of listing.split("\n")) {
    if (line.startsWith("worktree ")) {
      current = path.resolve(line.slice("worktree ".length));
      out.set(current, undefined);
    } else if (line.startsWith("branch ") && current !== undefined) {
      out.set(current, line.slice("branch ".length).replace(/^refs\/heads\//, ""));
    }
  }
  return out;
}

async function git(cwd: string, args: readonly string[]): Promise<string | undefined> {
  try {
    return (await execGit(["-C", cwd, ...args], { cwd, timeoutMs: GIT_METADATA_TIMEOUT_MS })).trim();
  } catch {
    return undefined;
  }
}

async function removeCreatedChatWorktree(repo: string, worktreePath: string, branch: string): Promise<void> {
  await execGit(["-C", repo, "worktree", "remove", "--force", worktreePath], { cwd: repo, timeoutMs: GIT_WORKTREE_ADD_TIMEOUT_MS }).catch(() => undefined);
  if (existsSync(worktreePath)) await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
  await execGit(["-C", repo, "branch", "-D", branch], { cwd: repo, timeoutMs: GIT_METADATA_TIMEOUT_MS }).catch(() => undefined);
  await execGit(["-C", repo, "worktree", "prune"], { cwd: repo, timeoutMs: GIT_METADATA_TIMEOUT_MS }).catch(() => undefined);
}

function isRealDirectoryOrAbsent(dir: string): boolean {
  try {
    return lstatSync(dir).isDirectory();
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  }
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 200);
}

