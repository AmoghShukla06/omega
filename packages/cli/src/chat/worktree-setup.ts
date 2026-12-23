import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, cp, lstat, mkdir, readFile, readdir, symlink } from "node:fs/promises";
import path from "node:path";
import { isProviderCredentialEnvName, isSensitiveSecretFieldName } from "@omega/core";
import { execGit } from "./git-exec.js";
import { directoryTrustAllowsRelaxations } from "./directory-trust.js";
import { HOOK_ENV_ALLOWLIST, runWorkspaceLifecycleHooks } from "./lifecycle-hooks.js";

export const WORKTREE_SETUP_CONFIG_PATH = ".omega/worktree.json";
const MAX_CONFIG_BYTES = 64 * 1024;
const SETUP_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_OUTPUT_BYTES = 64 * 1024;

// The setup command is repository code, like a WorktreeCreate hook, so it gets the same allowlisted
// environment plus what a package manager needs to install. Nothing else from the host passes through:
// not Omega's own tokens and keys, not provider or server credentials.
const SETUP_ENV_NAMES: readonly string[] = Object.freeze([
  ...HOOK_ENV_ALLOWLIST,
  "PNPM_HOME",
  "COREPACK_HOME",
]);
const SETUP_ENV_WINDOWS_NAMES: readonly string[] = Object.freeze([
  "SystemRoot",
  "COMSPEC",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "PATHEXT",
]);
const SETUP_ENV_PREFIXES: readonly string[] = Object.freeze(["LC_", "npm_config_"]);

/**
 * npm also takes credentials from its own config names: `_auth`, `_authToken`, `_password` and every other
 * `_` setting, a client `key`, an `otp`, any registry-scoped `//host/:` setting, and a proxy or registry URL
 * that carries a user name and password. None of them reaches the setup command.
 */
function isNpmCredential(name: string, value: string): boolean {
  if (!name.toLowerCase().startsWith("npm_config_")) return false;
  const setting = name.slice("npm_config_".length).toLowerCase();
  return (
    setting.startsWith("_") ||
    setting.includes(":") ||
    setting === "key" ||
    setting === "otp" ||
    /\/\/[^/@\s]*@/u.test(value)
  );
}

/** The environment a worktree setup command runs with. */
export function buildWorktreeSetupEnv(
  sourceEnv: NodeJS.ProcessEnv,
  workspaceRoot: string,
): NodeJS.ProcessEnv {
  const windows = process.platform === "win32";
  const listed = new Set(
    (windows ? [...SETUP_ENV_NAMES, ...SETUP_ENV_WINDOWS_NAMES] : SETUP_ENV_NAMES).map((name) =>
      windows ? name.toUpperCase() : name,
    ),
  );
  const clean = Object.create(null) as NodeJS.ProcessEnv;
  for (const key of Object.keys(sourceEnv)) {
    if (!Object.hasOwn(sourceEnv, key)) continue;
    const value = sourceEnv[key];
    if (typeof value !== "string") continue;
    const name = windows ? key.toUpperCase() : key;
    const allowed =
      listed.has(name) ||
      SETUP_ENV_PREFIXES.some((prefix) =>
        windows ? name.startsWith(prefix.toUpperCase()) : name.startsWith(prefix),
      );
    if (
      !allowed ||
      isSensitiveSecretFieldName(key) ||
      isProviderCredentialEnvName(key) ||
      isNpmCredential(key, value)
    )
      continue;
    clean[key] = value;
  }
  clean.OMEGA_WORKSPACE_ROOT = path.resolve(workspaceRoot);
  return clean;
}

export interface WorktreeSetupConfig {
  readonly copy: readonly string[];
  readonly link: readonly string[];
  readonly submodules: boolean;
  readonly setup?: string | readonly string[];
}

export interface WorktreeSetupResult {
  readonly ok: boolean;
  readonly copied: readonly string[];
  readonly linked: readonly string[];
  readonly submodules: boolean;
  readonly setupRan: boolean;
  readonly hookRan: boolean;
  readonly skipped: boolean;
  readonly errors: readonly string[];
}

type WorktreeSetupInput = {
  readonly sourceRoot: string;
  readonly worktreeRoot: string;
  readonly branch: string;
  readonly created: boolean;
  readonly trusted?: boolean;
  readonly env?: NodeJS.ProcessEnv;
};

const EMPTY_RESULT: WorktreeSetupResult = Object.freeze({
  ok: true,
  copied: [],
  linked: [],
  submodules: false,
  setupRan: false,
  hookRan: false,
  skipped: false,
  errors: [],
});

/**
 * Apply the optional, repository-owned setup manifest to a newly-created worktree.
 * Existing worktrees are intentionally left alone: setup is a create-time operation, not an install hook.
 */
export async function setupCreatedWorktree(
  input: WorktreeSetupInput,
): Promise<WorktreeSetupResult> {
  if (!input.created) return EMPTY_RESULT;

  // Setup commands and WorktreeCreate hooks are executable project code. They only run when the
  // source workspace has an explicit trusted-directory decision; a first launch can trust it and
  // retry the worktree from the normal chat flow without silently executing repository code.
  const trusted =
    input.trusted ??
    directoryTrustAllowsRelaxations({
      workspaceRoot: input.sourceRoot,
      ...(input.env !== undefined ? { env: input.env } : {}),
    });
  if (!trusted) {
    return { ...EMPTY_RESULT, skipped: true };
  }

  const loaded = await loadWorktreeSetupConfig(input.sourceRoot);
  if (loaded.error !== undefined) return failedResult(loaded.error);
  const config = loaded.config ?? { copy: [], link: [], submodules: false };
  const copied: string[] = [];
  const linked: string[] = [];
  const errors: string[] = [];
  let setupRan = false;

  try {
    for (const pattern of config.copy) {
      const matches = await expandEntries(input.sourceRoot, pattern);
      if (matches.length === 0) throw new Error(`copy pattern "${pattern}" matched no files`);
      for (const source of matches) {
        const relative = path.relative(input.sourceRoot, source);
        const target = confinedPath(input.worktreeRoot, relative);
        await mkdir(path.dirname(target), { recursive: true });
        await cp(source, target, { recursive: true, errorOnExist: true, force: false });
        copied.push(relative);
      }
    }

    for (const pattern of config.link) {
      const matches = await expandEntries(input.sourceRoot, pattern);
      if (matches.length === 0) throw new Error(`link pattern "${pattern}" matched no files`);
      for (const source of matches) {
        const relative = path.relative(input.sourceRoot, source);
        const target = confinedPath(input.worktreeRoot, relative);
        await mkdir(path.dirname(target), { recursive: true });
        await symlink(source, target, (await lstat(source)).isDirectory() ? "dir" : "file");
        linked.push(relative);
      }
    }

    if (config.submodules) {
      await execGit(["-C", input.worktreeRoot, "submodule", "update", "--init", "--recursive"], {
        cwd: input.worktreeRoot,
        timeoutMs: SETUP_TIMEOUT_MS,
      });
    }

    if (config.setup !== undefined) {
      // A repo-owned command (and every install script it runs) sees only the allowlisted environment.
      await runSetupCommand(
        config.setup,
        input.worktreeRoot,
        buildWorktreeSetupEnv(input.env ?? process.env, input.sourceRoot),
      );
      setupRan = true;
    }
  } catch (error) {
    errors.push(errorSummary(error));
  }

  let hookRan = false;
  if (errors.length === 0) {
    const hook = await runWorkspaceLifecycleHooks({
      workspaceRoot: input.sourceRoot,
      event: "WorktreeCreate",
      trusted,
      ...(input.env !== undefined ? { env: input.env } : {}),
      hookCwd: input.worktreeRoot,
      worktreePath: input.worktreeRoot,
      worktreeBranch: input.branch,
      worktreeCreated: true,
    });
    hookRan = hook.outcomes.length > 0;
    if (hook.blocked) errors.push(hook.blockReason ?? "WorktreeCreate hook blocked setup.");
    for (const outcome of hook.outcomes) {
      if (outcome.outcome === "error" || outcome.outcome === "timeout") {
        errors.push(outcome.error ?? `WorktreeCreate hook ${outcome.outcome}.`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    copied,
    linked,
    submodules: config.submodules,
    setupRan,
    hookRan,
    skipped: false,
    errors,
  };
}

export function formatWorktreeSetupFailure(result: WorktreeSetupResult): string {
  return result.errors.length === 0
    ? "worktree setup failed"
    : `worktree setup failed: ${result.errors.join("; ")}`;
}

async function loadWorktreeSetupConfig(
  root: string,
): Promise<{ readonly config?: WorktreeSetupConfig; readonly error?: string }> {
  const file = path.join(root, WORKTREE_SETUP_CONFIG_PATH);
  let raw: string;
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_CONFIG_BYTES) {
      return {
        error: `${WORKTREE_SETUP_CONFIG_PATH} must be a regular file under ${MAX_CONFIG_BYTES} bytes`,
      };
    }
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return {};
    return { error: `${WORKTREE_SETUP_CONFIG_PATH} could not be read: ${errorSummary(error)}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { error: `${WORKTREE_SETUP_CONFIG_PATH} is invalid JSON: ${errorSummary(error)}` };
  }
  if (!isPlainObject(parsed))
    return { error: `${WORKTREE_SETUP_CONFIG_PATH} must contain a JSON object` };
  const allowed = new Set(["copy", "link", "submodules", "setup"]);
  const unsupported = Object.keys(parsed).find((key) => !allowed.has(key));
  if (unsupported !== undefined)
    return { error: `${WORKTREE_SETUP_CONFIG_PATH} contains unsupported field "${unsupported}"` };

  const copy = parsePathList(parsed.copy, "copy");
  const link = parsePathList(parsed.link, "link");
  if (copy.error !== undefined) return { error: copy.error };
  if (link.error !== undefined) return { error: link.error };
  if (parsed.submodules !== undefined && typeof parsed.submodules !== "boolean") {
    return { error: `${WORKTREE_SETUP_CONFIG_PATH}.submodules must be a boolean` };
  }
  const setup = parsed.setup;
  if (setup !== undefined && !isCommand(setup)) {
    return { error: `${WORKTREE_SETUP_CONFIG_PATH}.setup must be a command string or argv array` };
  }
  return {
    config: {
      copy: copy.paths,
      link: link.paths,
      submodules: parsed.submodules === true,
      ...(setup !== undefined ? { setup: setup as string | readonly string[] } : {}),
    },
  };
}

function parsePathList(
  value: unknown,
  field: string,
): { readonly paths: readonly string[]; readonly error?: string } {
  if (value === undefined) return { paths: [] };
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== "string" || item.length === 0)
  ) {
    return {
      paths: [],
      error: `${WORKTREE_SETUP_CONFIG_PATH}.${field} must be an array of non-empty paths`,
    };
  }
  for (const item of value) {
    if (!isSafeRelativePattern(item))
      return {
        paths: [],
        error: `${WORKTREE_SETUP_CONFIG_PATH}.${field} contains an unsafe path "${item}"`,
      };
  }
  return { paths: value };
}

function isCommand(value: unknown): value is string | readonly string[] {
  return (
    (typeof value === "string" && value.trim().length > 0) ||
    (Array.isArray(value) &&
      value.length > 0 &&
      value.every((item) => typeof item === "string" && item.length > 0))
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeRelativePattern(value: string): boolean {
  if (
    value.startsWith("/") ||
    path.isAbsolute(value) ||
    value.split(/[\\/]/u).some((part) => part === "..")
  )
    return false;
  return value !== "." && value !== "";
}

async function expandEntries(root: string, pattern: string): Promise<readonly string[]> {
  const normalized = pattern.replaceAll("\\", "/");
  const parts = normalized.split("/");
  const wildcardIndex = parts.findIndex((part) => part.includes("*") || part.includes("?"));
  if (wildcardIndex < 0) {
    const file = confinedPath(root, normalized);
    try {
      await access(file, constants.F_OK);
      return [file];
    } catch {
      return [];
    }
  }
  if (parts.slice(wildcardIndex + 1).some((part) => part.includes("*") || part.includes("?"))) {
    throw new Error(`pattern "${pattern}" has more than one wildcard segment`);
  }
  const parent = parts.slice(0, wildcardIndex).join("/") || ".";
  const directory = confinedPath(root, parent);
  const matcher = globRegex(parts[wildcardIndex]!);
  let names: readonly string[];
  try {
    names = await readdir(directory);
  } catch {
    return [];
  }
  return names
    .filter((name) => matcher.test(name))
    .map((name) => confinedPath(root, path.posix.join(parent, name)));
}

function globRegex(pattern: string): RegExp {
  let source = "^";
  for (const char of pattern)
    source += char === "*" ? ".*" : char === "?" ? "." : escapeRegex(char);
  return new RegExp(`${source}$`, "u");
}

function escapeRegex(value: string): string {
  return /[.+^${}()|[\]\\]/u.test(value) ? `\\${value}` : value;
}

function confinedPath(root: string, relative: string): string {
  const resolvedRoot = path.resolve(root);
  const candidate = path.resolve(resolvedRoot, relative);
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
  if (candidate !== resolvedRoot && !candidate.startsWith(prefix))
    throw new Error(`path escapes worktree: ${relative}`);
  return candidate;
}

function runSetupCommand(
  command: string | readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const argv = Array.isArray(command) ? [...command] : undefined;
    const file = argv === undefined ? "/bin/sh" : argv[0]!;
    const args = argv === undefined ? ["-c", command as string] : argv.slice(1);
    const child = spawn(file, args, {
      cwd,
      env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    const output: Buffer[] = [];
    let bytes = 0;
    const capture = (chunk: Buffer): void => {
      if (bytes >= MAX_OUTPUT_BYTES) return;
      const room = MAX_OUTPUT_BYTES - bytes;
      const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
      bytes += slice.length;
      output.push(slice);
    };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    let settled = false;
    const timer = setTimeout(() => {
      try {
        if (process.platform !== "win32" && child.pid !== undefined)
          process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        /* process already exited */
      }
      finish(new Error(`setup command timed out after ${SETUP_TIMEOUT_MS}ms`));
    }, SETUP_TIMEOUT_MS);
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error !== undefined) reject(error);
      else resolve();
    };
    child.on("error", (error) => finish(error));
    child.on("close", (code, signal) => {
      if (code === 0) return finish();
      const detail = Buffer.concat(output)
        .toString("utf8")
        .trim()
        .replace(/\s+/gu, " ")
        .slice(0, 240);
      finish(
        new Error(
          `setup command exited ${code ?? signal ?? "unknown"}${detail.length > 0 ? `: ${detail}` : ""}`,
        ),
      );
    });
  });
}

function failedResult(error: string): WorktreeSetupResult {
  return {
    ok: false,
    copied: [],
    linked: [],
    submodules: false,
    setupRan: false,
    hookRan: false,
    skipped: false,
    errors: [error],
  };
}

function errorSummary(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/\s+/gu, " ")
    .slice(0, 300);
}
