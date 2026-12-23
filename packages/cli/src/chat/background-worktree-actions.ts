import { spawn, type ChildProcess } from "node:child_process";
import { splitEditorCommand } from "./input-source.js";
import type { ChatBackgroundWorktreeArtifact } from "./background-tasks.js";

export type BackgroundWorktreeAction = "shell" | "open";

export type BackgroundWorktreeActionResult =
  | {
      readonly ok: true;
      readonly action: BackgroundWorktreeAction;
      readonly path: string;
      readonly launcher: string;
    }
  | {
      readonly ok: false;
      readonly action: BackgroundWorktreeAction;
      readonly path?: string;
      readonly reason: string;
    };

export function formatBackgroundWorktreeAction(
  id: string,
  result: BackgroundWorktreeActionResult,
  json: boolean,
): string {
  const receipt = {
    protocol: "omega-chat-background-lane/v0",
    ok: result.ok,
    id,
    action: result.action,
    ...(result.path !== undefined ? { path: result.path } : {}),
    ...(result.ok ? { launcher: result.launcher } : { reason: result.reason }),
  };
  if (json) {
    return `${JSON.stringify({ task: receipt })}\n`;
  }
  if (!result.ok) {
    const where = result.path !== undefined ? ` for ${result.path}` : "";
    return `\n  Could not open ${result.action}${where}: ${result.reason}.\n  Next: /task ${id}\n`;
  }
  return `\n  Opened ${result.action} for ${id} in ${result.path}.\n  launcher : ${result.launcher}\n`;
}

export interface SpawnOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly detached?: boolean;
  readonly stdio?: "ignore" | "inherit";
  readonly windowsHide?: boolean;
}

/** Launch a worktree handoff without passing the path through a shell. */
export async function openBackgroundWorktreeAction(
  worktree: ChatBackgroundWorktreeArtifact | undefined,
  action: BackgroundWorktreeAction,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<BackgroundWorktreeActionResult> {
  if (worktree === undefined || worktree.path.trim().length === 0) {
    return { ok: false, action, reason: "worktree_released" };
  }
  const path = worktree.path;
  return action === "open" ? openInEditor(path, env) : openInShell(path, env, platform);
}

function openInEditor(
  path: string,
  env: NodeJS.ProcessEnv,
): Promise<BackgroundWorktreeActionResult> {
  const configured = firstNonBlank(env.VISUAL, env.EDITOR);
  if (configured === undefined) {
    return Promise.resolve({
      ok: false,
      action: "open",
      path,
      reason: 'no editor is set: set $VISUAL or $EDITOR (for example export EDITOR="code --wait")',
    });
  }
  const [executable, ...args] = splitEditorCommand(configured);
  if (executable === undefined) {
    return Promise.resolve({
      ok: false,
      action: "open",
      path,
      reason: "the editor command is empty",
    });
  }
  return spawnDetached(executable, [...args, path], { cwd: path, env }).then((result) =>
    result.ok
      ? { ok: true, action: "open" as const, path, launcher: configured }
      : { ok: false, action: "open" as const, path, reason: `${configured}: ${result.reason}` },
  );
}

function openInShell(
  path: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<BackgroundWorktreeActionResult> {
  const shell =
    firstNonBlank(env.SHELL, platform === "win32" ? env.ComSpec : undefined) ??
    (platform === "win32" ? "cmd.exe" : "/bin/sh");
  if (env.TMUX !== undefined && env.TMUX.trim().length > 0) {
    return spawnDetached("tmux", ["new-window", "-c", path, shell, "-l"], { env }).then((result) =>
      result.ok
        ? { ok: true, action: "shell" as const, path, launcher: "tmux new-window" }
        : { ok: false, action: "shell" as const, path, reason: `tmux: ${result.reason}` },
    );
  }
  if (platform === "darwin") {
    const command = `cd -- ${shellQuote(path)} && exec ${shellQuote(shell)} -l`;
    const script = `tell application "Terminal" to do script ${appleScriptString(command)}`;
    return spawnDetached("osascript", ["-e", script], { env }).then((result) =>
      result.ok
        ? { ok: true, action: "shell" as const, path, launcher: "Terminal.app" }
        : { ok: false, action: "shell" as const, path, reason: `Terminal.app: ${result.reason}` },
    );
  }
  if (platform === "win32") {
    return spawnDetached("wt.exe", ["-d", path, shell, "-l"], { env, windowsHide: true }).then(
      (result) =>
        result.ok
          ? { ok: true, action: "shell" as const, path, launcher: "Windows Terminal" }
          : {
              ok: false,
              action: "shell" as const,
              path,
              reason: `Windows Terminal: ${result.reason}`,
            },
    );
  }

  const configuredTerminal = firstNonBlank(env.OMEGA_TERMINAL, env.TERMINAL);
  if (configuredTerminal !== undefined) {
    const [executable, ...args] = splitEditorCommand(configuredTerminal);
    if (executable !== undefined) {
      return spawnDetached(executable, args, { cwd: path, env }).then((result) =>
        result.ok
          ? { ok: true, action: "shell" as const, path, launcher: configuredTerminal }
          : {
              ok: false,
              action: "shell" as const,
              path,
              reason: `${configuredTerminal}: ${result.reason}`,
            },
      );
    }
  }

  const candidates: readonly [string, readonly string[]][] = [
    ["x-terminal-emulator", ["-e", shell, "-l"]],
    ["gnome-terminal", ["--working-directory", path, "--", shell, "-l"]],
    ["konsole", ["--workdir", path, "-e", shell, "-l"]],
    ["kitty", ["--directory", path, shell, "-l"]],
    ["alacritty", ["--working-directory", path, "-e", shell, "-l"]],
  ];
  return tryTerminalCandidates(candidates, path, env);
}

async function tryTerminalCandidates(
  candidates: readonly [string, readonly string[]][],
  path: string,
  env: NodeJS.ProcessEnv,
): Promise<BackgroundWorktreeActionResult> {
  let lastReason = "no terminal launcher was found";
  for (const [executable, args] of candidates) {
    const result = await spawnDetached(executable, args, { cwd: path, env });
    if (result.ok) {
      return { ok: true, action: "shell", path, launcher: executable };
    }
    lastReason = `${executable}: ${result.reason}`;
  }
  return { ok: false, action: "shell", path, reason: lastReason };
}

/** Start `executable` detached from this process; resolves once it spawned or failed to. */
export function spawnDetached(
  executable: string,
  args: readonly string[],
  options: SpawnOptions,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(executable, [...args], {
        cwd: options.cwd,
        env: options.env,
        detached: true,
        stdio: options.stdio ?? "ignore",
        windowsHide: options.windowsHide,
      });
    } catch (error) {
      resolve({ ok: false, reason: errorMessage(error) });
      return;
    }
    let settled = false;
    child.once("error", (error) => {
      if (!settled) {
        settled = true;
        resolve({ ok: false, reason: errorMessage(error) });
      }
    });
    child.once("spawn", () => {
      if (!settled) {
        settled = true;
        child.unref();
        resolve({ ok: true });
      }
    });
  });
}

function firstNonBlank(...values: readonly (string | undefined)[]): string | undefined {
  return values.find((value) => value !== undefined && value.trim().length > 0)?.trim();
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function appleScriptString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "\\r").replace(/\n/g, "\\n")}"`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
