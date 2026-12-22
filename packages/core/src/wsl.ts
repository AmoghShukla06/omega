/**
 * Windows/WSL boundary helpers.
 *
 * Windows exposes a Linux distribution as `\\wsl$\\<distro>\\...` (or
 * `\\wsl.localhost\\<distro>\\...`). Node can open that UNC path, but a Linux
 * process launched by Windows cannot use it as its working directory. Keep the
 * host path for Node's file APIs and translate it only at the process boundary.
 */

export interface WslWorkspace {
  readonly distro: string;
  readonly windowsRoot: string;
  readonly linuxRoot: string;
}

/** How to start a process inside a WSL distribution: `wsl.exe` with the Linux working directory in its arguments. */
export interface WslProcessRoute {
  readonly command: "wsl.exe";
  readonly args: readonly string[];
  /** A local Windows cwd for wsl.exe; the Linux cwd is in `args`. */
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

interface ParsedWslPath {
  readonly distro: string;
  readonly linuxPath: string;
}

const WSL_UNC_PATTERN = /^\\\\(?:wsl\$|wsl\.localhost)[\\/]([^\\/]+)(?:[\\/](.*))?$/iu;
const WINDOWS_DRIVE_PATTERN = /^([a-z]):[\\/](.*)$/iu;

/** Parse a WSL UNC path without consulting the current operating system. */
export function parseWslUncPath(input: string): ParsedWslPath | undefined {
  const match = WSL_UNC_PATTERN.exec(input);
  if (match === null) return undefined;
  const rest = (match[2] ?? "").replaceAll("\\", "/");
  const distro = match[1];
  if (distro === undefined) return undefined;
  return {
    distro,
    linuxPath: rest.length === 0 ? "/" : `/${rest.replace(/^\/+/, "")}`,
  };
}

/** Return the WSL distribution represented by a Windows workspace, if any. */
export function wslWorkspaceForPath(
  input: string,
  platform: NodeJS.Platform = process.platform,
): WslWorkspace | undefined {
  if (platform !== "win32") return undefined;
  const parsed = parseWslUncPath(input);
  if (parsed === undefined) return undefined;
  return { distro: parsed.distro, windowsRoot: input, linuxRoot: parsed.linuxPath };
}

/**
 * Convert a host path to the path a command inside the selected WSL distro can use.
 * This is the equivalent of `wslpath -u` for WSL UNC paths and the standard mounted
 * Windows drives. Relative arguments are intentionally left alone.
 */
export function toWslPath(input: string, workspace: WslWorkspace): string {
  const parsed = parseWslUncPath(input);
  if (parsed !== undefined) {
    return parsed.distro.toLowerCase() === workspace.distro.toLowerCase()
      ? parsed.linuxPath
      : input;
  }
  const drive = WINDOWS_DRIVE_PATTERN.exec(input);
  if (drive !== null && drive[1] !== undefined && drive[2] !== undefined) {
    const rest = drive[2].replaceAll("\\", "/");
    return `/mnt/${drive[1].toLowerCase()}/${rest}`;
  }
  return input;
}

function toWslEnvironment(env: NodeJS.ProcessEnv, workspace: WslWorkspace): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).map(([key, value]) => [
      key,
      key === "PATH" || value === undefined ? value : toWslPath(value, workspace),
    ]),
  );
}

/**
 * Route a process whose cwd is a WSL UNC workspace through the matching distro.
 * Pass `platform: "win32"` in a unit test; production callers use the host platform.
 */
export function routeWslProcess(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: { readonly platform?: NodeJS.Platform; readonly hostCwd?: string } = {},
): WslProcessRoute | undefined {
  const platform = Object.hasOwn(options, "platform") ? options.platform : undefined;
  const workspace = wslWorkspaceForPath(cwd, platform ?? process.platform);
  if (workspace === undefined) return undefined;
  const hostCwd =
    (Object.hasOwn(options, "hostCwd") ? options.hostCwd : undefined) ??
    process.env.SystemRoot ??
    process.env.WINDIR ??
    process.cwd();
  return {
    command: "wsl.exe",
    args: [
      "-d",
      workspace.distro,
      "--cd",
      toWslPath(cwd, workspace),
      "--exec",
      toWslPath(command, workspace),
      ...args.map((arg) => toWslPath(arg, workspace)),
    ],
    cwd: hostCwd,
    env: toWslEnvironment(env, workspace),
  };
}
