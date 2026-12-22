/**
 * item 3: the hand-off `/cd` uses to move a chat to another folder.
 *
 * A chat's folder is fixed for the life of its process: the tool sandbox, directory trust, project
 * instructions, memory and session stores are all built from it at launch. `/cd` therefore carries the
 * conversation into the new folder's session store, records a relaunch request here, and ends the
 * surface. When the surface has restored the terminal (line mode: after its loop; full screen: on its
 * exit path), the request runs `omega chat` again in the new folder on the carried session, with the
 * terminal handed straight to it, and this process exits with the new chat's exit code.
 */
import { spawnSync } from "node:child_process";

export interface ChatRelaunchRequest {
  /** The `omega chat` arguments (without `chat`). */
  readonly args: readonly string[];
  /** The folder the new chat runs in. */
  readonly cwd: string;
}

let pending: ChatRelaunchRequest | undefined;

export function requestChatRelaunch(request: ChatRelaunchRequest): void {
  pending = request;
}

export function pendingChatRelaunch(): ChatRelaunchRequest | undefined {
  return pending;
}

/** Return the pending request and clear it. */
export function takeChatRelaunch(): ChatRelaunchRequest | undefined {
  const request = pending;
  pending = undefined;
  return request;
}

/** The process argv that runs `omega chat <args>` again with this process's own entry point. */
export function chatRelaunchArgv(
  request: ChatRelaunchRequest,
  runtime: { readonly execPath: string; readonly argv: readonly string[]; readonly execArgv: readonly string[] } = process
): { readonly command: string; readonly args: readonly string[] } {
  const entry = runtime.argv[1];
  const viaScript = entry !== undefined && entry.length > 0 && entry !== runtime.execPath;
  return {
    command: runtime.execPath,
    args: viaScript ? [...runtime.execArgv, entry, "chat", ...request.args] : ["chat", ...request.args]
  };
}

/**
 * Run the requested chat in the foreground with this terminal and return its exit code. Synchronous on
 * purpose: by now this process has torn its own surface down, and nothing else may read the terminal.
 */
export function runChatRelaunchSync(
  request: ChatRelaunchRequest,
  options: { readonly env?: NodeJS.ProcessEnv; readonly spawn?: typeof spawnSync } = {}
): number {
  const { command, args } = chatRelaunchArgv(request);
  const spawn = options.spawn ?? spawnSync;
  try {
    const result = spawn(command, [...args], { cwd: request.cwd, stdio: "inherit", env: options.env ?? process.env });
    if (result.error !== undefined) {
      process.stderr.write(`omega chat could not start in ${request.cwd}: ${result.error.message}\n`);
      return 1;
    }
    return typeof result.status === "number" ? result.status : 1;
  } catch (error) {
    process.stderr.write(`omega chat could not start in ${request.cwd}: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
