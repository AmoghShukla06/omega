import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { slashToken } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

/** The state directory used by chat stores when state is not kept in the project. */
export const CHAT_STATE_DIR_ENV = "OMEGA_STATE_DIR";
/** Kept for compatibility with the short-lived pre-release state-dir switch. */
export const LEGACY_CHAT_STATE_DIR_ENV = "OMEGA_CHAT_STATE_DIR";

export interface ChatStateLocation {
  readonly directory: string;
  readonly source: "workspace" | "legacy-env" | "env" | "xdg" | "config";
  readonly projectKey?: string;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

function projectKey(workspaceRoot: string): string {
  return createHash("sha256").update(path.resolve(workspaceRoot)).digest("hex").slice(0, 16);
}

/**
 * Resolve the directory containing the chat's per-project stores. `OMEGA_CHAT_STATE_DIR` remains a
 * direct directory for backwards compatibility. The public `OMEGA_STATE_DIR`, XDG state directory,
 * and user config are roots and get a stable project key so two projects never share a transcript.
 */
export function resolveChatStateLocation(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  configuredStateDir?: string,
): ChatStateLocation {
  const legacy = nonEmpty(env[LEGACY_CHAT_STATE_DIR_ENV]);
  if (legacy !== undefined) {
    return { directory: path.resolve(legacy), source: "legacy-env" };
  }
  const explicit = nonEmpty(env[CHAT_STATE_DIR_ENV]);
  if (explicit !== undefined) {
    const key = projectKey(workspaceRoot);
    return {
      directory: path.join(path.resolve(explicit), "projects", key),
      source: "env",
      projectKey: key,
    };
  }
  const configured = nonEmpty(configuredStateDir);
  if (configured !== undefined) {
    const key = projectKey(workspaceRoot);
    return {
      directory: path.join(path.resolve(configured), "projects", key),
      source: "config",
      projectKey: key,
    };
  }
  const xdg = nonEmpty(env.XDG_STATE_HOME);
  if (xdg !== undefined) {
    const key = projectKey(workspaceRoot);
    return {
      directory: path.join(path.resolve(xdg), "omega", "projects", key),
      source: "xdg",
      projectKey: key,
    };
  }
  return { directory: path.join(path.resolve(workspaceRoot), ".omega"), source: "workspace" };
}

export function resolveChatStateDirectory(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  configuredStateDir?: string,
): string {
  return resolveChatStateLocation(workspaceRoot, env, configuredStateDir).directory;
}

/**
 * Make a user-configured state directory visible to old path consumers that only accept an env.
 * Explicit environment choices always win. The returned object is safe for injected test IO and
 * never mutates process.env.
 */
export function withConfiguredChatStateDirectory<T extends { readonly env?: NodeJS.ProcessEnv }>(
  io: T,
  workspaceRoot: string,
  configuredStateDir?: string,
): T {
  const baseEnv = io.env ?? process.env;
  if (
    nonEmpty(baseEnv[CHAT_STATE_DIR_ENV]) !== undefined ||
    nonEmpty(baseEnv[LEGACY_CHAT_STATE_DIR_ENV]) !== undefined ||
    nonEmpty(baseEnv.XDG_STATE_HOME) !== undefined ||
    nonEmpty(configuredStateDir) === undefined
  ) {
    return io;
  }
  const environment = {
    ...baseEnv,
    [LEGACY_CHAT_STATE_DIR_ENV]: resolveChatStateDirectory(workspaceRoot, {}, configuredStateDir),
  };
  return { ...io, env: environment };
}

const SHAREABLE_TOP_LEVEL = new Set([
  ".gitignore",
  "team-policy.md",
  "skills",
  "slash-commands",
  "first-run.json",
  "first-run-evidence.json",
  "framework",
]);

function shouldCopyEntry(name: string, parentName: string): boolean {
  if (parentName !== "agents") return !SHAREABLE_TOP_LEVEL.has(name);
  // Agent definitions are authored project files. Runtime subdirectories below agents are state.
  return !name.endsWith(".json") && !name.endsWith(".md");
}

function copyStateEntry(
  source: string,
  target: string,
  parentName: string,
  copied: string[],
  skipped: string[],
): void {
  const name = path.basename(source);
  if (!shouldCopyEntry(name, parentName)) return;
  if (existsSync(target)) {
    skipped.push(path.relative(path.dirname(source), source));
    return;
  }
  const info = statSync(source);
  if (info.isDirectory()) {
    mkdirSync(target, { recursive: true, mode: 0o700 });
    for (const child of readdirSync(source)) {
      copyStateEntry(path.join(source, child), path.join(target, child), name, copied, skipped);
    }
    copied.push(path.relative(path.dirname(source), source));
    return;
  }
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  copyFileSync(source, target);
  copied.push(path.relative(path.dirname(source), source));
}

export interface ChatStateMoveResult {
  readonly ok: boolean;
  readonly source: string;
  readonly target: string;
  readonly copied: readonly string[];
  readonly skipped: readonly string[];
  readonly error?: string;
}

/** Copy private project state to the configured user-level location without deleting the source. */
export function copyWorkspaceChatState(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  configuredStateDir?: string,
): ChatStateMoveResult {
  const source = path.join(path.resolve(workspaceRoot), ".omega");
  const target = resolveChatStateDirectory(workspaceRoot, env, configuredStateDir);
  const copied: string[] = [];
  const skipped: string[] = [];
  if (resolveChatStateLocation(workspaceRoot, env, configuredStateDir).source === "workspace") {
    return {
      ok: false,
      source,
      target,
      copied,
      skipped,
      error: "configure OMEGA_STATE_DIR, XDG_STATE_HOME, or chat.stateDir first",
    };
  }
  if (target === source || target.startsWith(`${source}${path.sep}`)) {
    return {
      ok: false,
      source,
      target,
      copied,
      skipped,
      error: "the configured state directory is inside the project .omega directory",
    };
  }
  if (!existsSync(source) || !statSync(source).isDirectory()) {
    return { ok: true, source, target, copied, skipped };
  }
  try {
    mkdirSync(target, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(source)) {
      copyStateEntry(path.join(source, name), path.join(target, name), "", copied, skipped);
    }
    return { ok: true, source, target, copied, skipped };
  } catch (error) {
    return {
      ok: false,
      source,
      target,
      copied,
      skipped,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface ChatStateSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly workspaceRoot: string;
  readonly configuredStateDir?: string;
}

export function createStateSlashCommand<Ctx>(
  input: ChatStateSlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/state",
    summary: "show or copy project chat state",
    source: "builtin",
    acceptsArgs: true,
    match: (line) => slashToken(line) === "/state",
    run: (line) => {
      const args = line.trim().split(/\s+/u).slice(1);
      const json = input.json || args.includes("--json");
      const extras = args.filter((arg) => arg !== "--json");
      const location = resolveChatStateLocation(
        input.workspaceRoot,
        input.io.env ?? process.env,
        input.configuredStateDir,
      );
      if (extras.length > 1 || (extras.length === 1 && extras[0] !== "move")) {
        const error = {
          protocol: "omega-chat-command-error/v0",
          token: "/state",
          reason: "unexpected-arguments",
          args: extras.join(" "),
          valid: ["move", "--json"],
        };
        writeOut(
          input.io,
          json
            ? `${JSON.stringify({ commandError: error })}\n`
            : "  Command not run: /state accepts only `move` and `--json`.\n",
        );
        return;
      }
      if (extras[0] !== "move") {
        const record = {
          protocol: "omega-chat-state/v0",
          directory: location.directory,
          source: location.source,
          projectKey: location.projectKey,
        };
        writeOut(
          input.io,
          json
            ? `${JSON.stringify({ state: record })}\n`
            : `\n  state: ${location.directory} (${location.source})\n\n`,
        );
        return;
      }
      const result = copyWorkspaceChatState(
        input.workspaceRoot,
        input.io.env ?? process.env,
        input.configuredStateDir,
      );
      const record = { protocol: "omega-chat-state-move/v0", ...result };
      writeOut(
        input.io,
        json
          ? `${JSON.stringify({ stateMove: record })}\n`
          : `\n  ${result.ok ? "Copied" : "State copy failed"} chat state to ${result.target}.${result.error === undefined ? "" : ` ${result.error}`}\n\n`,
      );
    },
  };
}
