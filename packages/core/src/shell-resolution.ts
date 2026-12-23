/** Resolve the POSIX shell used by Omega's shell-evaluating surfaces. */
import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";
import { shellProgramName } from "./shell-line-wrappers.js";

/** The shells Omega can run commands with. */
export const SUPPORTED_SHELL_NAMES = ["bash", "zsh"] as const;
/** One of {@link SUPPORTED_SHELL_NAMES}. */
export type SupportedShellName = (typeof SUPPORTED_SHELL_NAMES)[number];
/** Where a shell choice came from: the Omega override, the login shell, or the bash default. */
export type ShellResolutionSource = "OMEGA_SHELL" | "SHELL" | "default";

/** The shell a command runs with, and where that choice came from. */
export interface ResolvedShell {
  readonly name: SupportedShellName;
  /** The executable as it should be passed to spawn (a name or an absolute path). */
  readonly executable: string;
  readonly source: ShellResolutionSource;
}

/** Options for {@link resolveShell}: the environment to read, this process's by default, and the executable check. */
export interface ShellResolutionOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** Test seam for executable lookup; production checks the executable on PATH or at its path. */
  readonly hasExecutable?: (executable: string) => boolean;
}

/** The execution target matters because a host login shell path is not a path inside a container. */
export type ShellExecutionTarget = "local" | "sandbox";

/** Whether a sandbox runs its shell on this host (`local`) or inside the sandbox. */
export function shellResolutionTarget(sandbox: {
  readonly mode: string;
  readonly shellExecutionTarget?: unknown;
}): ShellExecutionTarget {
  return sandbox.mode === "local" && sandbox.shellExecutionTarget !== "sandbox"
    ? "local"
    : "sandbox";
}

/** Thrown when the chosen shell is not bash or zsh (`unsupported`), or is not an executable file (`missing`). */
export class ShellResolutionError extends Error {
  readonly code: "unsupported" | "missing";
  readonly source: Exclude<ShellResolutionSource, "default"> | "default";
  readonly candidate: string;

  constructor(
    code: "unsupported" | "missing",
    source: Exclude<ShellResolutionSource, "default"> | "default",
    candidate: string,
    message: string,
  ) {
    super(message);
    this.name = "ShellResolutionError";
    this.code = code;
    this.source = source;
    this.candidate = candidate;
  }
}

const DEFAULT_SHELL = "bash";

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// The guard's own normalizer: a spelling it did not read as a shell would skip the command denylist.
function shellName(executable: string): SupportedShellName | undefined {
  const normalized = shellProgramName(executable);
  return (SUPPORTED_SHELL_NAMES as readonly string[]).includes(normalized)
    ? (normalized as SupportedShellName)
    : undefined;
}

function executableOnPath(executable: string, env: NodeJS.ProcessEnv): boolean {
  if (executable.includes("/") || executable.includes("\\")) {
    return isExecutableFile(executable);
  }
  // Resolve against the environment supplied by the caller. In particular, a sandbox may provide
  // a deliberately filtered PATH that must not be replaced by the host process's PATH.
  const searchPath = env.PATH ?? "";
  const extensions =
    process.platform === "win32"
      ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .filter((extension) => extension.length > 0)
      : [""];
  return searchPath.split(path.delimiter).some((directory) => {
    if (directory.length === 0) return false;
    return [executable, ...extensions.map((extension) => `${executable}${extension}`)].some(
      (candidate) => isExecutableFile(path.join(directory, candidate)),
    );
  });
}

function checkedShell(
  candidate: string,
  source: ShellResolutionSource,
  hasExecutable: (executable: string) => boolean,
): ResolvedShell {
  const trimmed = candidate.trim();
  const name = shellName(trimmed);
  if (trimmed.length === 0 || name === undefined) {
    throw new ShellResolutionError(
      "unsupported",
      source,
      candidate,
      `Unsupported shell ${JSON.stringify(candidate)} from ${source}. Omega supports bash and zsh; set OMEGA_SHELL to /bin/bash or /bin/zsh.`,
    );
  }
  if (!hasExecutable(trimmed)) {
    throw new ShellResolutionError(
      "missing",
      source,
      trimmed,
      `Shell ${JSON.stringify(trimmed)} from ${source} was not found or is not executable. Install ${name}, set OMEGA_SHELL to an executable bash/zsh path, or unset OMEGA_SHELL.`,
    );
  }
  return { name, executable: trimmed, source };
}

/**
 * Select the shell used for commands that evaluate POSIX syntax.
 *
 * OMEGA_SHELL is an explicit override and therefore fails loudly when it is unsupported or missing. A
 * supported SHELL is honored next; an unrelated login shell (fish, Nushell, PowerShell, and so on) is
 * outside this slice and falls back to bash. The fallback is still checked so a broken installation gets
 * an actionable error instead of an opaque spawn failure.
 */
export function resolveShell(options: ShellResolutionOptions = {}): ResolvedShell {
  const env = options.env ?? process.env;
  const hasExecutable =
    options.hasExecutable ?? ((executable: string) => executableOnPath(executable, env));
  const override = env.OMEGA_SHELL?.trim();
  if (override !== undefined && override.length > 0) {
    return checkedShell(override, "OMEGA_SHELL", hasExecutable);
  }
  const loginShell = env.SHELL?.trim();
  if (loginShell !== undefined && loginShell.length > 0 && shellName(loginShell) !== undefined) {
    return checkedShell(loginShell, "SHELL", hasExecutable);
  }
  return checkedShell(DEFAULT_SHELL, "default", hasExecutable);
}

/**
 * Convert a host-resolved shell into the command name a non-local sandbox can resolve itself.
 * Host absolute paths (for example `/bin/zsh` on macOS) are not valid paths in Docker or remote
 * sandboxes. An explicit OMEGA_SHELL override is carried by portable name; an ambient SHELL
 * preference deliberately remains the sandbox-safe bash default.
 */
export function resolveShellForTarget(
  options: ShellResolutionOptions = {},
  target: ShellExecutionTarget = "local",
): ResolvedShell {
  if (target === "local") return resolveShell(options);
  // The shell is installed in the sandbox, not necessarily on the host. Keep syntax/source
  // validation, but defer executable presence to the sandbox's own spawn and policy checks.
  return resolveShell({ ...options, hasExecutable: () => true });
}

/** The executable to run: the resolved one locally; in a sandbox, bash, or the shell the Omega override names. */
export function shellExecutableForSandbox(
  shell: ResolvedShell,
  target: ShellExecutionTarget,
): string {
  if (target === "local") return shell.executable;
  // A host's SHELL is not evidence that the same shell exists in a Docker or remote
  // sandbox. Keep the portable name only for the explicit Omega override; the
  // ambient login-shell preference remains the sandbox-safe bash default.
  return shell.source === "OMEGA_SHELL" ? shell.name : DEFAULT_SHELL;
}

/** One line naming the shell, its executable and where the choice came from. */
export function shellResolutionDescription(shell: ResolvedShell): string {
  return `${shell.name} (${shell.executable}, from ${shell.source})`;
}

/** The message to show for an error from {@link resolveShell}. */
export function shellResolutionErrorDescription(error: unknown): string {
  return error instanceof ShellResolutionError
    ? error.message
    : error instanceof Error
      ? error.message
      : String(error);
}
