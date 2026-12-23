import { spawn } from "node:child_process";
import { routeWslProcess } from "@omega/core";

/**
 * Run `git` OFF the event loop, with a hard deadline.
 *
 * The chat surfaces used `execFileSync("git", …)` for background-lane worktrees and `/review`
 * diffs. In the TUI that call runs on the same thread that renders Ink and reads keys, so a full
 * checkout, a large diff, a held `index.lock` or a slow post-checkout hook froze the screen and
 * dropped keystrokes — with no timeout at all on the worktree path.
 *
 * `execGit` spawns git asynchronously in its own process group. On the deadline the WHOLE group is
 * killed (a hook's children included) and the promise rejects at once, without waiting for pipes a
 * surviving grandchild could hold open. It rejects like `execFileSync` throws, so a caller's
 * fail-soft `try/catch` keeps its shape.
 */

export interface GitExecOptions {
  readonly cwd: string;
  /** Hard deadline for the whole command. */
  readonly timeoutMs: number;
  /** Stdout beyond this many bytes is an error, as with `execFileSync`'s `maxBuffer`. */
  readonly maxBufferBytes?: number;
  /** Extra environment for this git call only, such as `GIT_INDEX_FILE` for a scratch index. */
  readonly env?: Readonly<Record<string, string>>;
  /** Exit codes that still return stdout, such as `git diff --no-index` returning 1 for differences. */
  readonly allowedExitCodes?: readonly number[];
}

export class GitExecError extends Error {
  constructor(
    message: string,
    readonly timedOut: boolean,
    readonly exitCode: number | undefined,
    readonly stderr: string
  ) {
    super(message);
    this.name = "GitExecError";
  }
}

const DEFAULT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const STDERR_CAP_BYTES = 16 * 1024;

export function execGit(args: readonly string[], options: GitExecOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const detached = process.platform !== "win32";
    const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    // Windows cannot give a Linux process a `\\wsl$` cwd. Route Git through the matching
    // distribution and translate path arguments at the process boundary instead.
    const env = { ...process.env, ...options.env, GIT_TERMINAL_PROMPT: "0" };
    const routed = routeWslProcess("git", args, options.cwd, env);
    const child = spawn(routed?.command ?? "git", routed === undefined ? [...args] : [...routed.args], {
      cwd: routed?.cwd ?? options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      detached,
      // Never stop to ask for credentials: nobody can answer a prompt from here.
      env: routed?.env ?? env
    });
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = "";
    let settled = false;
    const label = `git ${args.join(" ")}`;

    const killGroup = (): void => {
      try {
        if (detached && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    };
    const settle = (error: GitExecError | Error | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error !== undefined) {
        reject(error);
        return;
      }
      resolve(Buffer.concat(stdout).toString("utf8"));
    };
    const timer = setTimeout(() => {
      killGroup();
      child.stdout.destroy();
      child.stderr.destroy();
      settle(new GitExecError(`timed out after ${Math.max(1, Math.round(options.timeoutMs / 1000))}s — ${label}`, true, undefined, stderr));
    }, options.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBufferBytes) {
        killGroup();
        settle(new GitExecError(`output exceeded ${maxBufferBytes} bytes — ${label}`, false, undefined, stderr));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < STDERR_CAP_BYTES) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => settle(error));
    child.on("close", (code, signal) => {
      if (code === 0 || (code !== null && options.allowedExitCodes?.includes(code) === true)) {
        settle(undefined);
        return;
      }
      // The cause leads, so a caller that truncates the message still shows it.
      const detail = stderr.trim().split("\n")[0] ?? "";
      settle(new GitExecError(
        `${detail.length > 0 ? detail : `exited ${code ?? signal ?? "unknown"}`} — ${label}`,
        false,
        code ?? undefined,
        stderr
      ));
    });
  });
}
