/**
 * How an MCP stdio server is spawned. Unix (and Windows .exe) servers spawn directly, so arguments
 * reach the server unchanged. On Windows, package-manager commands (`npx`, `npm`, `pnpm`) are .cmd or
 * .bat shims that only cmd.exe can run: those go through `cmd.exe /d /s /c` with every part quoted
 * and escaped the way cross-spawn does, so spaces stay inside one argument and cmd metacharacters
 * (`& | ^ % < >`) stay literal instead of splitting or chaining commands.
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
}

const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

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
  for (const directory of directories) {
    for (const candidate of withExtensions(
      directory === "" ? command : path.win32.join(directory, command),
    )) {
      if (host.isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

function escapeCmdArgument(arg: string, doubleEscape: boolean): string {
  // https://qntm.org/cmd: double backslashes that precede a quote or the end, escape quotes, wrap,
  // then caret-escape cmd metacharacters (twice when a node_modules/.bin shim re-parses `%*`).
  let quoted = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  quoted = `"${quoted}"`.replace(CMD_META, "^$1");
  return doubleEscape ? quoted.replace(CMD_META, "^$1") : quoted;
}

export function mcpStdioSpawnPlan(
  command: string,
  args: readonly string[],
  host: McpStdioSpawnHost,
): McpStdioSpawnPlan {
  if (host.platform !== "win32") return { command, args };
  const resolved = resolveWindowsCommand(command, host);
  if (resolved === undefined || !/\.(cmd|bat)$/i.test(resolved))
    return { command: resolved ?? command, args };
  const doubleEscape = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(resolved);
  const line = [
    path.win32.normalize(resolved).replace(CMD_META, "^$1"),
    ...args.map((arg) => escapeCmdArgument(arg, doubleEscape)),
  ].join(" ");
  return {
    command: envValue(host.env, "COMSPEC") ?? "cmd.exe",
    args: ["/d", "/s", "/c", `"${line}"`],
    windowsVerbatimArguments: true,
  };
}

export function defaultMcpStdioSpawnHost(env: NodeJS.ProcessEnv): McpStdioSpawnHost {
  return { platform: process.platform, env, isFile: (candidate) => existsSync(candidate) };
}

/**
 * Stop the server. On Windows the whole tree goes, so a cmd.exe shim never leaves node behind; a
 * child that already exited is never tree-killed, since its pid may belong to another process now.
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
  child.kill();
}
