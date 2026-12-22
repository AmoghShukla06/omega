/**
 * Whether an automatic upgrade may change a file in a project folder. A project can be a repository someone just cloned, so its `.omega/` files are
 * changed only in a folder the person trusted, and a memory file that git tracks is not encrypted: the key stays on this machine, and nobody else who
 * pulls the file could read it. Files of the Omega home directory are the user's own and are not held.
 *
 * No `@omega/core` import: the chat fast start reads this before it loads anything else.
 */
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { directoryTrustAllowsRelaxations } from "./chat/directory-trust.js";
import { connectBaseHomeDir, connectHomeDir } from "./connect/store.js";

/** Why an upgrade leaves a project file as it is. `git-cannot-tell`: a repository git could not be asked about, taken as one that tracks the file. */
export type ProjectDataHold = "folder-not-trusted" | "tracked-by-git" | "git-cannot-tell";

/** What a command does with a memory file it leaves as it is. */
export type HeldMemoryUse = "not-used" | "read-only" | "read-only-from-next-start";

const GIT_CHECK_TIMEOUT_MS = 5_000;

function realPathOr(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function isInside(file: string, directory: string): boolean {
  const relative = path.relative(directory, file);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/** The folder whose `.omega/` holds `filePath`; undefined for the Omega home and for a file outside any `.omega/`. */
function projectFolderOf(filePath: string, env: NodeJS.ProcessEnv): string | undefined {
  const file = path.resolve(filePath);
  const real = path.join(realPathOr(path.dirname(file)), path.basename(file));
  for (const home of [connectHomeDir(env), connectBaseHomeDir(env)]) {
    if (isInside(file, path.resolve(home)) || isInside(real, realPathOr(home))) return undefined;
  }
  for (let at = path.dirname(file); at !== path.dirname(at); at = path.dirname(at)) {
    if (path.basename(at) === ".omega") return path.dirname(at);
  }
  return undefined;
}

/**
 * Whether git tracks `filePath`: undefined when it does not. The repository is the one whose `.git` is in a folder above the file, so one whose git
 * folder is kept elsewhere (`--git-dir` with `--work-tree`) is not seen.
 */
function trackedByGit(
  filePath: string,
  env: NodeJS.ProcessEnv,
): Exclude<ProjectDataHold, "folder-not-trusted"> | undefined {
  const directory = realPathOr(path.dirname(path.resolve(filePath)));
  let at = directory;
  while (!existsSync(path.join(at, ".git"))) {
    const above = path.dirname(at);
    if (above === at) return undefined;
    at = above;
  }
  // GIT_DIR and its like would point git at another repository.
  const gitEnv: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(env).filter(([name]) => !name.startsWith("GIT_")),
  );
  try {
    execFileSync(
      "git",
      [
        "--no-optional-locks",
        "--literal-pathspecs",
        "-c",
        "core.fsmonitor=false",
        "ls-files",
        "--error-unmatch",
        "--",
        path.basename(filePath),
      ],
      { cwd: directory, env: gitEnv, stdio: "ignore", timeout: GIT_CHECK_TIMEOUT_MS },
    );
    return "tracked-by-git";
  } catch (error) {
    const answered = error as { readonly status?: unknown };
    const untracked = Object.hasOwn(answered, "status") && answered.status === 1; // git answered, and the file is not in its index
    return untracked ? undefined : "git-cannot-tell";
  }
}

/** Why the project chat config at `filePath` may not be rewritten now, or undefined when it may. */
export function projectConfigHold(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): ProjectDataHold | undefined {
  const folder = projectFolderOf(filePath, env);
  return folder === undefined || directoryTrustAllowsRelaxations({ workspaceRoot: folder, env })
    ? undefined
    : "folder-not-trusted";
}

/** Why the memory file at `filePath` may not be encrypted now, or undefined when it may. `OMEGA_MEMORY_FILE_ENCRYPTION=true` asks for a tracked one. */
export function memoryEncryptionHold(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): ProjectDataHold | undefined {
  const held = projectConfigHold(filePath, env);
  if (held !== undefined) return held;
  if (
    Object.hasOwn(env, "OMEGA_MEMORY_FILE_ENCRYPTION") &&
    env.OMEGA_MEMORY_FILE_ENCRYPTION?.trim().toLowerCase() === "true"
  )
    return undefined;
  return trackedByGit(filePath, env);
}

/** Whether `filePath` is a file git tracks in a folder that is not trusted: it came with the folder, and is not rewritten. */
export function cameWithUntrustedFolder(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    projectConfigHold(filePath, env) !== undefined && trackedByGit(filePath, env) !== undefined
  );
}

const USE_SENTENCE: Readonly<Record<HeldMemoryUse, string>> = {
  "not-used": "Its memory is not used.",
  "read-only": "Its memory is read, but nothing new is saved in it.",
  "read-only-from-next-start":
    "This session does not use its memory; from the next start on it is read, but nothing new is saved in it.",
};

/** The one line that says why the memory file was left as it is, what that means now, and every step that changes it. */
export function memoryEncryptionHoldNotice(
  filePath: string,
  hold: ProjectDataHold,
  use: HeldMemoryUse,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const file = path.resolve(filePath);
  const here = realPathOr(process.cwd());
  const relative = path.relative(process.cwd(), file);
  const inside = relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  const shown = inside ? relative : file;
  const folder = realPathOr(projectFolderOf(file, env) ?? path.dirname(file));
  const git = hold === "folder-not-trusted" ? trackedByGit(file, env) : hold;
  const why =
    git === "tracked-by-git"
      ? " and git tracks it"
      : git === "git-cannot-tell"
        ? ", and git could not say whether it tracks it"
        : "";
  const trust =
    hold === "folder-not-trusted"
      ? `trust the folder with \`omega permissions trust-directory trusted\`${folder === here ? "" : ` (run it in ${folder})`}`
      : undefined;
  const save = `either run \`omega memory list --store ${/\s/u.test(shown) ? JSON.stringify(shown) : shown}\` once with OMEGA_MEMORY_FILE_ENCRYPTION=true (nobody else who pulls the file can read it then), or keep it to yourself with \`git rm --cached\``;
  const steps =
    git === undefined
      ? `To back it up, encrypt it and use it in full, ${trust}.`
      : trust === undefined
        ? `To save in it too, ${save}.`
        : `To use it in full, ${trust}, and then ${save}.`;
  return `[omega] ${shown} is not encrypted${why}. ${USE_SENTENCE[use]} ${steps}`;
}
