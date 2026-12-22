/**
 * How an MCP stdio server is spawned. Unix (and Windows .exe) servers spawn directly, so arguments
 * reach the server unchanged. On Windows, package-manager commands (`npx`, `npm`, `pnpm`) are .cmd or
 * .bat shims that only cmd.exe can run: those go through `cmd.exe /d /e:on /v:off /s /c` the way
 * cross-spawn 7.1.2 runs batch files. The shim path and every argument are double-quoted (a quote
 * inside an argument is doubled, never caret-escaped), so spaces stay inside one argument and cmd
 * metacharacters stay literal in both cmd.exe parses (the command line and the shim's `%*`). `%` is
 * neutralised so `%VAR%` never expands, and a CR or LF, which cmd.exe cannot escape, is refused.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

export interface McpStdioSpawnPlan {
  readonly command: string;
  readonly args: readonly string[];
  readonly windowsVerbatimArguments?: true;
}

export interface McpStdioSpawnHost {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly isFile: (candidate: string) => boolean;
  /** The server's working directory; a relative command path is resolved against it, as the spawn does. */
  readonly cwd?: string;
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/** Find the file Windows would run for `command`, trying each PATHEXT extension along PATH. */
export function resolveWindowsCommand(
  command: string,
  host: McpStdioSpawnHost,
): string | undefined {
  const extensions = (envValue(host.env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter((ext) => ext.length > 0);
  const withExtensions = (base: string): string[] =>
    path.win32.extname(base).length > 0
      ? [base, ...extensions.map((ext) => base + ext)]
      : extensions.map((ext) => base + ext);
  const hasDirectory = /[\\/]/.test(command) || /^[A-Za-z]:/.test(command);
  const directories = hasDirectory
    ? [""]
    : (envValue(host.env, "PATH") ?? "").split(";").filter((dir) => dir.length > 0);
  const base =
    host.cwd !== undefined && !path.win32.isAbsolute(command)
      ? path.win32.join(host.cwd, command)
      : command;
  for (const directory of directories) {
    for (const candidate of withExtensions(
      directory === "" ? base : path.win32.join(directory, command),
    )) {
      if (host.isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

function assertNoLineBreaks(value: string): void {
  // cmd.exe treats CR and LF as command separators and there is no way to escape them.
  if (/[\r\n]/.test(value)) {
    throw new TypeError(
      "An MCP stdio command run through cmd.exe cannot contain line breaks in its path or arguments.",
    );
  }
}

/** `%VAR%` expands even inside double quotes; `%%cd:~,%` is an empty substring that breaks the expansion. */
function escapePercent(value: string): string {
  return value.replace(/%/g, "%%cd:~,%");
}

/**
 * Quote one batch-file argument so the Microsoft C runtime parses it back verbatim: backslashes are
 * doubled only before a quote or the closing quote, and a quote is doubled, which keeps cmd.exe's
 * quote state balanced so no metacharacter is ever outside quotes.
 */
function quoteBatchArgument(arg: string): string {
  assertNoLineBreaks(arg);
  let quoted = '"';
  let backslashes = 0;
  for (const char of arg) {
    if (char === "\\") {
      backslashes += 1;
      continue;
    }
    quoted += char === '"' ? "\\".repeat(backslashes * 2) + '""' : "\\".repeat(backslashes) + char;
    backslashes = 0;
  }
  return escapePercent(`${quoted}${"\\".repeat(backslashes * 2)}"`);
}

/** Quote the resolved shim path, so cmd.exe treats it as one name even with spaces, `,`, `;` or `=`. */
function quoteBatchCommand(file: string): string {
  assertNoLineBreaks(file);
  return `"${escapePercent(file)}"`;
}

/**
 * Windows drops trailing dots and spaces from a file name, so `npx.cmd. ` runs `npx.cmd`. A loop, not
 * `/[.\s]+$/`, whose scan restarts at every dot or space and is quadratic on a long run of them.
 */
function withoutTrailingDotsAndSpace(value: string): string {
  let end = value.length;
  while (end > 0 && /[.\s]/.test(value.charAt(end - 1))) end -= 1;
  return value.slice(0, end);
}

export function mcpStdioSpawnPlan(
  command: string,
  args: readonly string[],
  host: McpStdioSpawnHost,
): McpStdioSpawnPlan {
  if (host.platform !== "win32") return { command, args };
  // Windows file names cannot contain double quotes, and cmd.exe ignores them in command names.
  const unquoted = command.replace(/"/g, "");
  const resolved = resolveWindowsCommand(unquoted, host);
  if (resolved === undefined || !/\.(cmd|bat)$/i.test(withoutTrailingDotsAndSpace(resolved)))
    return { command: resolved ?? command, args };
  const line = [
    quoteBatchCommand(path.win32.normalize(resolved)),
    ...args.map((arg) => quoteBatchArgument(arg)),
  ].join(" ");
  return {
    command: envValue(host.env, "COMSPEC") ?? "cmd.exe",
    // /e:on keeps the %cd:~,% trick working when extensions are off in the registry; /v:off stops
    // !VAR! expansion when delayed expansion is on there.
    args: ["/d", "/e:on", "/v:off", "/s", "/c", `"${line}"`],
    windowsVerbatimArguments: true,
  };
}

export function defaultMcpStdioSpawnHost(env: NodeJS.ProcessEnv, cwd?: string): McpStdioSpawnHost {
  return {
    platform: process.platform,
    env,
    isFile: (candidate) => existsSync(candidate),
    ...(cwd !== undefined ? { cwd } : {}),
  };
}

/**
 * Stop the server. On Windows the whole tree goes, so a cmd.exe shim never leaves node behind; a
 * child that already exited is never tree-killed, since its pid may belong to another process now.
 * Elsewhere its input ends and it gets SIGTERM, so it can save what it holds. One that still runs 4 seconds later is
 * killed: it would keep this process alive.
 */
export function terminateMcpStdioChild(
  child: ChildProcess,
  platform: NodeJS.Platform = process.platform,
): void {
  if (
    platform === "win32" &&
    child.pid !== undefined &&
    child.exitCode === null &&
    child.signalCode === null
  ) {
    const taskkill = spawn("taskkill.exe", ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    taskkill.once("error", () => child.kill());
    taskkill.unref();
    return;
  }
  child.stdin?.end();
  child.kill();
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, MCP_STDIO_KILL_GRACE_MS).unref();
}

const MCP_STDIO_KILL_GRACE_MS = 4_000;
