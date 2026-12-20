import { existsSync, readdirSync, statSync, type Dirent } from "node:fs";
import path from "node:path";
import { execGit } from "./chat/git-exec.js";
import { CHAT_WORKTREE_BRANCH_PREFIX, validChatWorktreeName } from "./chat/chat-worktree.js";

const GIT_TIMEOUT_MS = 15_000;
const WORKTREE_ROOT_NAME = ".omega/worktrees";

export interface ManagedWorktree {
  readonly name: string;
  readonly branch: string;
  readonly path: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly dirty: boolean;
}

export interface WorktreeCommandIo {
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
  readonly stderr?: Pick<NodeJS.WriteStream, "write">;
}

interface RegisteredWorktree {
  readonly path: string;
  readonly branch?: string | undefined;
}

interface RepositoryWorktrees {
  readonly repo: string;
  readonly worktrees: readonly ManagedWorktree[];
}

/** `omega worktree` manages the persistent checkouts made by `omega chat --worktree`. */
export async function worktreeCommand(
  args: readonly string[],
  io: WorktreeCommandIo = { stdout: process.stdout, stderr: process.stderr },
): Promise<number> {
  const out = io.stdout ?? process.stdout;
  const err = io.stderr ?? process.stderr;
  const action = args[0] === "--help" || args[0] === "-h" ? "help" : (args[0] ?? "list");
  const parsed = parseArgs(action === "help" ? ["--help"] : args.slice(1), action);
  if (parsed.help || action === "help") {
    out.write(worktreeHelp());
    return 0;
  }
  if (parsed.error !== undefined) {
    err.write(`${parsed.error}\n`);
    return 2;
  }
  if (action !== "list" && action !== "prune") {
    err.write(`Unknown worktree command: ${action}. Use 'list' or 'prune'.\n`);
    return 2;
  }

  const discovered = await discoverManagedWorktrees(parsed.workspace);
  if ("error" in discovered) {
    err.write(`${discovered.error}\n`);
    return 2;
  }
  if (action === "list") {
    out.write(
      parsed.json ? `${JSON.stringify(discovered.worktrees, null, 2)}\n` : formatList(discovered),
    );
    return 0;
  }

  if (parsed.names.length === 0 && !parsed.all) {
    err.write("omega worktree prune requires a worktree name, or --all\n");
    return 2;
  }
  const selected = parsed.all
    ? discovered.worktrees
    : discovered.worktrees.filter((worktree) => parsed.names.includes(worktree.name));
  const selectedNames = new Set(selected.map((worktree) => worktree.name));
  const missing = parsed.names.filter((name) => !selectedNames.has(name));
  if (missing.length > 0) {
    err.write(`Unknown Omega worktree${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}\n`);
    return 2;
  }
  const dirty = selected.filter((worktree) => worktree.dirty);
  if (dirty.length > 0 && !parsed.force) {
    const names = dirty.map((worktree) => worktree.name).join(", ");
    err.write(
      `Refusing to remove dirty worktree${dirty.length === 1 ? "" : "s"}: ${names}. Re-run with --force to remove them.\n`,
    );
    return 2;
  }

  const removed: ManagedWorktree[] = [];
  const failed: Array<{ readonly worktree: ManagedWorktree; readonly reason: string }> = [];
  for (const worktree of selected) {
    try {
      await execGit(
        [
          "-C",
          discovered.repo,
          "worktree",
          "remove",
          ...(parsed.force ? ["--force"] : []),
          worktree.path,
        ],
        {
          cwd: discovered.repo,
          timeoutMs: GIT_TIMEOUT_MS,
        },
      );
      removed.push(worktree);
    } catch (error) {
      failed.push({ worktree, reason: errorText(error) });
    }
  }
  if (removed.length > 0) {
    try {
      await execGit(["-C", discovered.repo, "worktree", "prune"], {
        cwd: discovered.repo,
        timeoutMs: GIT_TIMEOUT_MS,
      });
    } catch {
      // The checkout has already been removed; stale metadata is harmless and will be retried later.
    }
  }

  if (parsed.json) {
    out.write(
      `${JSON.stringify({ removed: removed.map(worktreeJson), failed: failed.map(({ worktree, reason }) => ({ ...worktreeJson(worktree), reason })) }, null, 2)}\n`,
    );
  } else {
    for (const worktree of removed) out.write(`Removed ${worktree.name} (${worktree.path})\n`);
    for (const { worktree, reason } of failed)
      err.write(`Could not remove ${worktree.name}: ${reason}\n`);
    if (removed.length === 0 && failed.length === 0) out.write("No Omega worktrees matched.\n");
  }
  return failed.length === 0 ? 0 : 1;
}

export function worktreeHelp(): string {
  return [
    "omega worktree list [--workspace <dir>] [--json]",
    "omega worktree prune <name>... [--workspace <dir>] [--force] [--json]",
    "omega worktree prune --all [--workspace <dir>] [--force] [--json]",
    "",
    "Lists and removes the persistent worktrees made by omega chat --worktree.",
    "list shows each checkout's size, age and dirty state.",
    "prune refuses dirty checkouts unless --force is supplied.",
    "",
  ].join("\n");
}

export async function discoverManagedWorktrees(
  workspaceRoot = process.cwd(),
): Promise<RepositoryWorktrees | { readonly error: string }> {
  const repo = await resolveMainRepository(workspaceRoot);
  if (repo === undefined) {
    return {
      error: `${workspaceRoot} is not inside a git repository, so there are no Omega worktrees to manage`,
    };
  }
  let listing: string;
  try {
    listing = await execGit(["-C", repo, "worktree", "list", "--porcelain"], {
      cwd: repo,
      timeoutMs: GIT_TIMEOUT_MS,
    });
  } catch (error) {
    return { error: `Could not list git worktrees: ${errorText(error)}` };
  }
  const root = path.join(repo, WORKTREE_ROOT_NAME);
  const worktrees: ManagedWorktree[] = [];
  for (const registered of parseRegisteredWorktrees(listing)) {
    const branch = registered.branch;
    if (branch === undefined || !branch.startsWith(CHAT_WORKTREE_BRANCH_PREFIX)) continue;
    const name = branch.slice(CHAT_WORKTREE_BRANCH_PREFIX.length);
    const worktreePath = path.resolve(registered.path);
    if (
      !validChatWorktreeName(name) ||
      path.dirname(worktreePath) !== path.resolve(root) ||
      !existsSync(worktreePath)
    )
      continue;
    let stats;
    try {
      stats = statSync(worktreePath);
    } catch {
      continue;
    }
    if (!stats.isDirectory()) continue;
    worktrees.push({
      name,
      branch,
      path: worktreePath,
      sizeBytes: directorySizeBytes(worktreePath),
      mtimeMs: stats.mtimeMs,
      dirty: await isDirty(worktreePath),
    });
  }
  return { repo, worktrees: worktrees.sort((a, b) => a.name.localeCompare(b.name)) };
}

function parseArgs(
  args: readonly string[],
  action: string,
): {
  readonly help: boolean;
  readonly json: boolean;
  readonly force: boolean;
  readonly all: boolean;
  readonly names: readonly string[];
  readonly workspace?: string | undefined;
  readonly error?: string;
} {
  let help = false;
  let json = false;
  let force = false;
  let all = false;
  let workspace: string | undefined;
  const names: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--all") {
      all = true;
    } else if (arg === "--workspace") {
      const value = args[++index];
      if (value === undefined || value.startsWith("-"))
        return { help, json, force, all, names, error: "--workspace requires a directory" };
      workspace = value;
    } else if (arg.startsWith("--workspace=")) {
      const value = arg.slice("--workspace=".length);
      if (value.length === 0)
        return { help, json, force, all, names, error: "--workspace requires a directory" };
      workspace = value;
    } else if (arg.startsWith("-")) {
      return {
        help,
        json,
        force,
        all,
        names,
        error: `Unknown option for omega worktree ${action}: ${arg}`,
      };
    } else {
      names.push(arg);
    }
  }
  if (action === "list" && (names.length > 0 || force || all)) {
    return {
      help,
      json,
      force,
      all,
      names,
      workspace,
      error: "omega worktree list accepts only --workspace and --json",
    };
  }
  if (action === "prune" && all && names.length > 0) {
    return {
      help,
      json,
      force,
      all,
      names,
      workspace,
      error: "omega worktree prune accepts either names or --all, not both",
    };
  }
  return { help, json, force, all, names, workspace };
}

async function resolveMainRepository(workspaceRoot: string): Promise<string | undefined> {
  const workspace = path.resolve(workspaceRoot);
  let repo: string;
  try {
    repo = (
      await execGit(["-C", workspace, "rev-parse", "--show-toplevel"], {
        cwd: workspace,
        timeoutMs: GIT_TIMEOUT_MS,
      })
    ).trim();
    const commonDir = (
      await execGit(["-C", repo, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
        cwd: repo,
        timeoutMs: GIT_TIMEOUT_MS,
      })
    ).trim();
    return path.basename(commonDir) === ".git" ? path.dirname(commonDir) : repo;
  } catch {
    return undefined;
  }
}

function parseRegisteredWorktrees(listing: string): RegisteredWorktree[] {
  const worktrees: RegisteredWorktree[] = [];
  let currentPath: string | undefined;
  let currentBranch: string | undefined;
  const push = (): void => {
    if (currentPath !== undefined) worktrees.push({ path: currentPath, branch: currentBranch });
  };
  for (const line of listing.split("\n")) {
    if (line.startsWith("worktree ")) {
      push();
      currentPath = line.slice("worktree ".length);
      currentBranch = undefined;
    } else if (line.startsWith("branch ") && currentPath !== undefined) {
      currentBranch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
    }
  }
  push();
  return worktrees;
}

async function isDirty(worktreePath: string): Promise<boolean> {
  try {
    const status = await execGit(
      ["-C", worktreePath, "status", "--porcelain", "--untracked-files=all"],
      { cwd: worktreePath, timeoutMs: GIT_TIMEOUT_MS },
    );
    return status.trim().length > 0;
  } catch {
    return true;
  }
}

function directorySizeBytes(root: string): number {
  let total = 0;
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop()!;
    let entries: readonly Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        pending.push(entryPath);
      } else if (entry.isFile()) {
        try {
          total += statSync(entryPath).size;
        } catch {
          // A concurrently removed file should not make listing fail.
        }
      }
    }
  }
  return total;
}

function formatList(discovered: RepositoryWorktrees): string {
  if (discovered.worktrees.length === 0)
    return `No Omega worktrees under ${path.join(discovered.repo, WORKTREE_ROOT_NAME)}.\n`;
  return discovered.worktrees
    .map((worktree) => {
      const age = formatAge(Date.now() - worktree.mtimeMs);
      return `${worktree.name}\t${formatBytes(worktree.sizeBytes)}\t${age} old\t${worktree.dirty ? "dirty" : "clean"}\t${worktree.path}\n`;
    })
    .join("");
}

function worktreeJson(worktree: ManagedWorktree): Record<string, unknown> {
  return {
    name: worktree.name,
    branch: worktree.branch,
    path: worktree.path,
    sizeBytes: worktree.sizeBytes,
    mtime: new Date(worktree.mtimeMs).toISOString(),
    ageMs: Math.max(0, Date.now() - worktree.mtimeMs),
    dirty: worktree.dirty,
  };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = -1;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

function formatAge(ageMs: number): string {
  const minutes = Math.max(0, Math.floor(ageMs / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/\s+/g, " ")
    .slice(0, 240);
}
