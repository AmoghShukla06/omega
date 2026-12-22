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

/** Why an upgrade leaves a project file as it is. */
export type ProjectDataHold = "folder-not-trusted" | "tracked-by-git";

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

/** Whether git tracks `filePath`. In a repository where git cannot answer (no git, a repository git refuses to read), the file counts as tracked. */
function trackedByGit(filePath: string, env: NodeJS.ProcessEnv): boolean {
  const directory = realPathOr(path.dirname(path.resolve(filePath)));
  let at = directory;
  while (!existsSync(path.join(at, ".git"))) {
    const above = path.dirname(at);
    if (above === at) return false;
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
    return true;
  } catch (error) {
    const answered = error as { readonly status?: unknown };
    return !(Object.hasOwn(answered, "status") && answered.status === 1); // 1: git answered, and the file is not in the index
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
  return trackedByGit(filePath, env) ? "tracked-by-git" : undefined;
}

/** The one line that says why the memory file was left as it is, and what to do. */
export function memoryEncryptionHoldNotice(filePath: string, hold: ProjectDataHold): string {
  const relative = path.relative(process.cwd(), path.resolve(filePath));
  const name =
    relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
      ? relative
      : path.resolve(filePath);
  return hold === "folder-not-trusted"
    ? `[omega] ${name} is not encrypted, and Omega changes no file in a folder you have not trusted, so its memory is not used. To back it up, encrypt it and use it, trust the folder: omega permissions trust-directory trusted`
    : `[omega] ${name} is not encrypted and git tracks it, so its memory is not used: encrypted with this machine's key, nobody else who pulls it could read it. To encrypt it anyway, run once with OMEGA_MEMORY_FILE_ENCRYPTION=true. To keep it to yourself, run git rm --cached on it first.`;
}
