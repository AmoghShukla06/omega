/**
 * `omega update` for the installs a package manager owns: Homebrew's and npm's.
 *
 * - Homebrew (a keg at `<prefix>/Cellar/omega/<version>/` that holds Homebrew's INSTALL_RECEIPT.json): `brew update`,
 *   then `brew upgrade future-agi/tap/omega`, both with that prefix's own `brew`. Homebrew has no per-tap update, so
 *   `brew update` is the narrowest refresh it offers. The upgrade runs with HOMEBREW_NO_AUTO_UPDATE=1 (the update
 *   just ran) and HOMEBREW_NO_INSTALL_CLEANUP=1: without it Homebrew deletes the replaced keg at once, and a running
 *   omega loads its content-hashed chunks from that keg until it exits. `brew cleanup omega` removes it later.
 * - A global npm install (`<prefix>/lib/node_modules/<package>`): `npm i -g --prefix <prefix> <package>@<channel>`.
 *   The channel comes from `OMEGA_RELEASE_CHANNEL` / `releaseChannel`, or from the installed prerelease tag;
 *   stable uses npm's `latest` tag.
 * - A copy in a project's node_modules belongs to that project: omega prints the npm command and runs nothing.
 *
 * Each command is printed before it runs, and its output streams to the terminal. The result names the old version
 * and the new one, which the new install's `omega --version` reports. omega never runs sudo: when the user cannot
 * write the prefix, it prints the command and stops.
 *
 * The chat-launch refresh (`omega update --check --background`) starts only in an interactive terminal outside CI
 * (update-command.ts, maybeShowUpdateNotice). It reads the tap formula or the registry at most once a day. For a
 * global npm install it then updates in the background: it waits for the omega session that started it to exit
 * (npm deletes the replaced package, whose chunks that session still loads), takes the auto-update lock, checks
 * again that the update is still wanted, runs npm with its output in `~/.omega/auto-update.log`, and leaves a
 * notice for the next launch. While any other omega process runs from the same install (a second chat, `omega
 * serve`, a foreground `omega update`), it replaces nothing and the notice stays. `omega update` in the foreground
 * takes the same lock and runs with no time limit.
 * A Homebrew install gets only the notice in the background: `brew upgrade` also upgrades the formula's outdated
 * dependencies (a newer `node` for every formula that uses it), and `brew update` refreshes every tap and holds
 * Homebrew's lock against the user's own brew commands. A background job must not do either unasked.
 */
import { spawnSync, type StdioOptions } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import path from "node:path";
import { runRegistryRollbackNpm, runRegistryUpdateNpm } from "@omega/studio";
import { hasFlag, writeOut } from "../chat/utils.js";
import type { ChatCommandIo } from "../chat/types.js";
import { connectHomeDir } from "../connect/store.js";
import { isCiEnvironment } from "../telemetry/config.js";
import {
  autoUpdateLockPath,
  isAutoUpdateDisabled,
  isPidAlive,
  readAutoUpdateConfig,
  withAutoUpdateLock,
} from "./auto-update.js";
import { fetchHomebrewFormulaLatestVersion } from "./homebrew-formula.js";
import {
  commandLine,
  installedRegistryVersion,
  recordRegistryInstall,
  visibleText,
} from "./registry-rollback.js";
import {
  isNewerVersion,
  isValidChannel,
  readReleaseConfig,
  RELEASE_CHANNEL_ENV,
} from "./release-source.js";
import {
  persistUpdateCheckState,
  readUpdateCheckState,
  type UpdateCheckState,
} from "./start-notice.js";
import type { InstallMethod } from "./update-command.js";

export type PackageManagerInstall = Extract<
  InstallMethod,
  { readonly kind: "homebrew" | "npm-registry" }
>;

/**
 * In the background npm gets this long, below the auto-update lock's 10-minute stale limit. `omega update` in the
 * foreground has no limit: a person is watching, and killing `brew upgrade` (which may build node from source) or
 * npm part-way through would leave a half-installed CLI.
 */
export const BACKGROUND_STEP_TIMEOUT_MS = 5 * 60 * 1000;
/** The background update waits at most this long for the session that started it to exit. */
const PARENT_WAIT_MS = 12 * 60 * 60 * 1000;
const PARENT_POLL_MS = 5_000;
const AUTO_UPDATE_LOG = "auto-update.log";

/** The Homebrew keg an install's real entry path lives in. */
export interface HomebrewKeg {
  /** The Homebrew prefix (the directory above `Cellar`), whose `bin/brew` manages the keg. */
  readonly prefix: string;
  /** The keg directory's name: the formula version, with Homebrew's `_<revision>` when it has one. */
  readonly kegVersion: string;
}

/**
 * The keg holding `realEntry` when it lies at `<prefix>/Cellar/omega/<version>/…` and that keg holds Homebrew's
 * INSTALL_RECEIPT.json. The path alone is not enough: any directory can be named Cellar. A global npm install
 * under Homebrew's prefix (`<prefix>/lib/node_modules/…`) is npm's, not Homebrew's.
 */
export function homebrewKegOf(
  realEntry: string,
  exists: (file: string) => boolean = existsSync,
): HomebrewKeg | undefined {
  const parts = realEntry.replace(/\\/g, "/").split("/");
  for (let i = parts.length - 3; i >= 1; i -= 1) {
    const kegVersion = parts[i + 2];
    if (
      parts[i] !== "Cellar" ||
      parts[i + 1] !== "omega" ||
      kegVersion === undefined ||
      kegVersion.length === 0
    )
      continue;
    const cellar = parts.slice(0, i + 1).join("/");
    if (!exists(`${cellar}/omega/${kegVersion}/INSTALL_RECEIPT.json`)) return undefined;
    return { prefix: path.posix.dirname(cellar), kegVersion };
  }
  return undefined;
}

/** One command `omega update` runs for a package manager. */
export type PackageManagerStep =
  | {
      readonly tool: "brew";
      readonly brew: string;
      readonly args: readonly string[];
      readonly env: Readonly<Record<string, string>>;
    }
  | {
      readonly tool: "npm";
      readonly prefix: string;
      readonly packageName: string;
      /** npm dist-tag; omitted for the default `latest` tag. */
      readonly channel?: string;
    };

/** The commands that update `method`, or undefined for a project's own copy (omega only names that command). */
export function packageManagerSteps(
  method: PackageManagerInstall,
  channel = "latest",
): readonly PackageManagerStep[] | undefined {
  if (method.kind === "homebrew") {
    if (method.prefix === undefined) return undefined;
    const brew = path.join(method.prefix, "bin", "brew");
    return [
      { tool: "brew", brew, args: ["update"], env: {} },
      {
        tool: "brew",
        brew,
        args: ["upgrade", method.formula],
        env: { HOMEBREW_NO_AUTO_UPDATE: "1", HOMEBREW_NO_INSTALL_CLEANUP: "1" },
      },
    ];
  }
  return method.prefix === undefined
    ? undefined
    : [{
        tool: "npm",
        prefix: method.prefix,
        packageName: method.packageName,
        ...(channel === "latest" ? {} : { channel }),
      }];
}

/** The step as one line to print or paste. Pure. */
export function stepLine(
  step: PackageManagerStep,
  platform: NodeJS.Platform = process.platform,
): string {
  if (step.tool === "npm")
    return commandLine(
      ["npm", "i", "-g", "--prefix", step.prefix, `${step.packageName}@${step.channel ?? "latest"}`],
      platform,
    );
  const env = Object.entries(step.env).map(([key, value]) => `${key}=${value}`);
  return [...env, commandLine([step.brew, ...step.args], platform)].join(" ");
}

/** The command a user runs by hand for `method`, as printed in advice and notices. Pure. */
export function manualCommandFor(method: PackageManagerInstall, channel = "latest"): string {
  if (method.kind === "homebrew") return `brew upgrade ${method.formula}`;
  return method.prefix === undefined
    ? `npm install ${method.packageName}@${channel}`
    : `npm install -g ${method.packageName}@${channel}`;
}

/** Where the output of a step goes: the terminal, or an open file. */
export type StepOutput = "inherit" | { readonly fd: number };

export interface StepResult {
  readonly status: number | null;
  readonly errorCode?: string;
}

/** Test seams for {@link runPackageManagerUpdate}; production runs brew and npm for real. */
export interface PackageManagerSeams {
  /** The latest published version (default: the tap formula, or registry.npmjs.org). */
  readonly fetchLatestVersion?: (target: {
    readonly kind: "npm-registry" | "homebrew";
    readonly packageName?: string;
    readonly formula?: string;
    /** npm dist-tag to query; omitted for the default `latest` tag. */
    readonly channel?: string;
  }) => Promise<string | undefined>;
  /** Run one step (default: the prefix's own brew, or npm through @omega/studio's runRegistryUpdateNpm). */
  readonly runStep?: (
    step: PackageManagerStep,
    output: StepOutput,
    env: NodeJS.ProcessEnv,
    timeoutMs: number | undefined,
  ) => StepResult;
  /** Restore a failed global npm update to the version recorded before it ran (default: npm install of that version). */
  readonly restoreStep?: (
    step: Extract<PackageManagerStep, { readonly tool: "npm" }>,
    version: string,
    output: StepOutput,
    env: NodeJS.ProcessEnv,
    timeoutMs: number | undefined,
  ) => StepResult;
  /** The version `<bin> --version` reports (default: runs it). */
  readonly probeVersion?: (omegaBin: string, env: NodeJS.ProcessEnv) => string | undefined;
  /** Can the user write this directory (default: access W_OK)? */
  readonly writable?: (dir: string) => boolean;
  /** Resolves true once the session that started this process exits, false when it outlives the wait. */
  readonly waitForLauncherExit?: () => Promise<boolean>;
  /** Pids of other processes running this install (default: {@link otherInstallProcesses}); undefined when unknown. */
  readonly otherInstallProcesses?: (method: PackageManagerInstall) => readonly number[] | undefined;
  readonly platform?: NodeJS.Platform;
}

/** Run one step with real brew or npm; `timeoutMs` undefined means no limit. */
export function defaultRunStep(
  step: PackageManagerStep,
  output: StepOutput,
  env: NodeJS.ProcessEnv,
  timeoutMs: number | undefined,
): StepResult {
  const stdio: StdioOptions = output === "inherit" ? "inherit" : ["ignore", output.fd, output.fd];
  const limit = timeoutMs === undefined ? {} : { timeout: timeoutMs };
  if (step.tool === "npm") {
    const result = runRegistryUpdateNpm(step.prefix, step.packageName, {
      env: { ...env },
      stdio,
      ...limit,
    }, step.channel);
    return {
      status: result.status,
      ...(result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
    };
  }
  const result = spawnSync(step.brew, [...step.args], {
    env: { ...env, ...step.env },
    stdio,
    shell: false,
    ...limit,
  });
  const errorCode =
    result.error === undefined
      ? undefined
      : ((result.error as NodeJS.ErrnoException).code ?? "failed");
  return { status: result.status, ...(errorCode === undefined ? {} : { errorCode }) };
}

function defaultRestoreStep(
  step: Extract<PackageManagerStep, { readonly tool: "npm" }>,
  version: string,
  output: StepOutput,
  env: NodeJS.ProcessEnv,
  timeoutMs: number | undefined,
): StepResult {
  const stdio: StdioOptions = output === "inherit" ? "inherit" : ["ignore", output.fd, output.fd];
  const limit = timeoutMs === undefined ? {} : { timeout: timeoutMs };
  try {
    const result = runRegistryRollbackNpm(step.prefix, step.packageName, version, {
      env: { ...env },
      stdio,
      ...limit,
    });
    return {
      status: result.status,
      ...(result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
    };
  } catch {
    return { status: null, errorCode: "invalid-version" };
  }
}

function defaultProbeVersion(
  omegaBin: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (!existsSync(omegaBin)) return undefined;
  const win32 = platform === "win32";
  // cmd expands %VAR% even inside quotes, and a quote would end the quoted path early.
  if (win32 && /["%]/u.test(omegaBin)) return undefined;
  // npm creates omega.cmd on Windows; a cmd shim runs through cmd.exe, quoted so a path with
  // spaces (a two-word profile folder) stays one argument.
  const probe = spawnSync(
    win32 ? (env.ComSpec ?? process.env.ComSpec ?? "cmd.exe") : omegaBin,
    win32 ? ["/d", "/s", "/c", `""${omegaBin}" --version"`] : ["--version"],
    {
      env: { ...env },
      encoding: "utf8",
      shell: false,
      ...(win32 ? { windowsVerbatimArguments: true } : {}),
      timeout: 30_000,
    },
  );
  if (probe.status !== 0) return undefined;
  return /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/u.exec(probe.stdout ?? "")?.[1];
}

function defaultWritable(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Wait for the process that spawned this one to exit: it is reparented, or its pid is gone. */
export async function waitForLauncherExit(): Promise<boolean> {
  const launcher = process.ppid;
  const deadline = Date.now() + PARENT_WAIT_MS;
  while (Date.now() < deadline) {
    if (process.ppid !== launcher || !isPidAlive(launcher)) return true;
    await new Promise((resolve) => setTimeout(resolve, PARENT_POLL_MS));
  }
  return false;
}

async function fetchLatestPublishedVersion(target: {
  readonly kind: "npm-registry" | "homebrew";
  readonly packageName?: string;
  readonly formula?: string;
  readonly channel?: string;
}): Promise<string | undefined> {
  if (target.kind === "homebrew") return fetchHomebrewFormulaLatestVersion(target.formula);
  const pkg = target.packageName ?? "@future-agi/omega";
  const tag = target.channel ?? "latest";
  try {
    const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(pkg)}/${encodeURIComponent(tag)}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as unknown;
    if (data !== null && typeof data === "object" && Object.hasOwn(data, "version")) {
      const version = (data as Record<string, unknown>)["version"];
      if (typeof version === "string" && version.trim().length > 0) return version.trim();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function configuredNpmChannel(env: NodeJS.ProcessEnv): string | undefined {
  const config = readReleaseConfig(env);
  for (const raw of [env[RELEASE_CHANNEL_ENV], config.releaseChannel]) {
    const channel = raw?.trim();
    if (isValidChannel(channel)) return channel === "stable" ? "latest" : channel;
  }
  return undefined;
}

function prereleaseNpmChannel(version: string | undefined): string | undefined {
  const match = version === undefined ? undefined : /^\d+(?:\.\d+){2}-([0-9A-Za-z]+)/u.exec(version);
  return match?.[1]?.toLowerCase();
}

/** The npm dist-tag to update, preserving configured or prerelease channels instead of forcing `latest`. */
export function npmUpdateChannel(
  method: PackageManagerInstall,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (method.kind === "homebrew") return "latest";
  return configuredNpmChannel(env) ?? prereleaseNpmChannel(method.version) ?? "latest";
}

function latestFor(
  method: PackageManagerInstall,
  seams: PackageManagerSeams,
  channel = "latest",
): Promise<string | undefined> {
  const lookup = seams.fetchLatestVersion ?? fetchLatestPublishedVersion;
  return lookup(
    method.kind === "homebrew"
      ? { kind: "homebrew", formula: method.formula }
      : {
          kind: "npm-registry",
          packageName: method.packageName,
          ...(channel === "latest" ? {} : { channel }),
        },
  );
}

/** The directory the package manager writes, which the user must be able to write. */
function managedDir(method: PackageManagerInstall, platform: NodeJS.Platform): string | undefined {
  if (method.prefix === undefined) return undefined;
  if (method.kind === "homebrew") return path.join(method.prefix, "Cellar");
  return platform === "win32"
    ? path.join(method.prefix, "node_modules")
    : path.join(method.prefix, "lib", "node_modules");
}

/** The omega command the package manager links, which reports the version it installed. */
function omegaBinOf(method: PackageManagerInstall, platform: NodeJS.Platform): string | undefined {
  if (method.prefix === undefined) return undefined;
  return platform === "win32"
    ? path.join(method.prefix, "omega.cmd")
    : path.join(method.prefix, "bin", "omega");
}

/**
 * Pids of other Omega processes whose command line names one of these install paths. Reads /proc on Linux and `ps`
 * on macOS; undefined when the process table cannot be read. An unknown process table is treated as busy by callers.
 */
function otherProcessesForMarkers(
  markers: readonly string[],
  platform: NodeJS.Platform = process.platform,
  self: number = process.pid,
): readonly number[] | undefined {
  const runsThisInstall = (command: string): boolean =>
    markers.some((marker) => {
      const at = command.indexOf(marker);
      if (at < 0) return false;
      const next = command[at + marker.length];
      return marker.endsWith(path.sep) || next === undefined || next === " ";
    });
  const table = processTable(platform);
  if (table === undefined) return undefined;
  return table
    .filter(([pid, command]) => pid !== self && runsThisInstall(command))
    .map(([pid]) => pid);
}

/**
 * Pids of other processes that run omega from this install: their command line names the install's `bin/omega` or
 * its package directory. npm deletes the replaced package, and such a process still loads content-hashed chunks
 * from it. Reads /proc on Linux and `ps` on macOS; undefined when the process table cannot be read.
 */
export function otherInstallProcesses(
  method: PackageManagerInstall,
  platform: NodeJS.Platform = process.platform,
  self: number = process.pid,
): readonly number[] | undefined {
  if (method.prefix === undefined) return undefined;
  const bin = platform === "win32" ? path.join(method.prefix, "omega.cmd") : path.join(method.prefix, "bin", "omega");
  const packageDir =
    method.kind === "npm-registry"
      ? path.join(
          method.prefix,
          platform === "win32" ? "node_modules" : path.join("lib", "node_modules"),
          method.packageName,
        )
      : path.join(method.prefix, "Cellar", "omega");
  return otherProcessesForMarkers([bin, `${packageDir}${path.sep}`], platform, self);
}

/** Pids recorded by standalone bundle launchers; process.title can hide their paths from the process table. */
function bundleSessionMarkers(installDir: string, self: number): readonly number[] | undefined {
  const markerDir = path.join(installDir, ".omega-sessions");
  let entries: string[];
  try {
    entries = readdirSync(markerDir);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
  }
  return entries
    .map((entry) => /^\d+$/u.test(entry) ? Number(entry) : undefined)
    .filter((pid): pid is number => pid !== undefined && pid !== self && isPidAlive(pid));
}

/** Pids of other processes running a standalone bundle from `installDir`. */
export function otherBundleProcesses(
  installDir: string,
  platform: NodeJS.Platform = process.platform,
  self: number = process.pid,
): readonly number[] | undefined {
  const markers = bundleSessionMarkers(installDir, self);
  if (markers === undefined) return undefined;
  const listed = otherProcessesForMarkers(
    [path.join(installDir, "omega.mjs"), path.join(installDir, "omega-launch.cjs")],
    platform,
    self,
  );
  if (listed === undefined) return markers.length > 0 ? markers : undefined;
  return [...new Set([...markers, ...listed])];
}

function processTable(platform: NodeJS.Platform): Array<[number, string]> | undefined {
  try {
    if (platform === "linux") {
      const rows: Array<[number, string]> = [];
      for (const entry of readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          rows.push([
            Number(entry),
            readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0").join(" ").trim(),
          ]);
        } catch {
          // the process exited while the table was read
        }
      }
      return rows;
    }
    if (platform === "darwin") {
      const ps = spawnSync("/bin/ps", ["-A", "-o", "pid=,command="], {
        encoding: "utf8",
        timeout: 10_000,
      });
      if (ps.status !== 0 || typeof ps.stdout !== "string") return undefined;
      return ps.stdout
        .split("\n")
        .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
        .filter((match): match is RegExpExecArray => match !== null)
        .map((match): [number, string] => [Number(match[1]), match[2] ?? ""]);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** The version in the installed manifest of a global npm install, read from disk now; undefined when unreadable. */
function installedNpmVersion(
  method: PackageManagerInstall,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (method.kind !== "npm-registry" || method.prefix === undefined) return undefined;
  return installedRegistryVersion(method.prefix, method.packageName, platform);
}

function installedBy(method: PackageManagerInstall): "homebrew" | "npm" {
  return method.kind === "homebrew" ? "homebrew" : "npm";
}

/** The advice for an install `omega update` does not run a command for. Pure. */
export function packageManagerAdvice(method: PackageManagerInstall): string {
  const version = method.version !== undefined ? ` ${method.version}` : "";
  if (method.kind === "homebrew") {
    return `omega update — installed by Homebrew (${method.formula}${version}), but omega could not find the Homebrew prefix that owns it.\n  update with: \`brew update && brew upgrade ${method.formula}\`.\n`;
  }
  return `omega update — installed by npm in a project's node_modules (${method.packageName}${version}); that project owns it, so omega changes nothing.\n  update with: \`npm install ${method.packageName}@latest\` in that project.\n`;
}

/**
 * `omega update [--check | --yes]` and the detached `--check --background` refresh for a Homebrew or npm install.
 * Running `omega update` is the consent, as with `brew upgrade` itself, so `--yes` is accepted and not required.
 */
export async function runPackageManagerUpdate(input: {
  readonly args: readonly string[];
  readonly io: ChatCommandIo;
  readonly env: NodeJS.ProcessEnv;
  readonly method: PackageManagerInstall;
  readonly seams?: PackageManagerSeams;
}): Promise<number> {
  const { args, io, env, method } = input;
  const seams = input.seams ?? {};
  if (hasFlag(args, "--background")) return runBackgroundRefresh(env, method, seams);
  if (hasFlag(args, "--check")) return runCheck(io, env, method, seams);
  return runUpdate(io, env, method, seams, hasFlag(args, "--yes") || hasFlag(args, "-y"));
}

async function runCheck(
  io: ChatCommandIo,
  env: NodeJS.ProcessEnv,
  method: PackageManagerInstall,
  seams: PackageManagerSeams,
): Promise<number> {
  const channel = npmUpdateChannel(method, env);
  const latest = await latestFor(method, seams, channel);
  if (latest === undefined) {
    writeOut(
      io,
      "omega update — couldn't check for the latest version (offline or registry unreachable).\n",
    );
    return 1;
  }
  const current = method.version;
  const updateAvailable = current !== undefined && isNewerVersion(current, latest);
  persistUpdateCheckState(
    withSkipped(
      {
        lastCheck: Date.now(),
        latestVersion: latest,
        updateAvailable,
        installedBy: installedBy(method),
        ...(method.kind === "npm-registry" && channel !== "latest" ? { updateChannel: channel } : {}),
      },
      env,
    ),
    env,
  );
  if (!updateAvailable) {
    writeOut(io, `omega update — up to date (${current ?? latest})${method.kind === "npm-registry" ? ` (channel ${channel})` : ""}.\n`);
    return 0;
  }
  const route =
    packageManagerSteps(method, channel) === undefined
      ? `\`${manualCommandFor(method, channel)}\``
      : `\`omega update\` (it runs \`${manualCommandFor(method, channel)}\`)`;
  writeOut(
    io,
    `omega update — ${latest} is available (you have ${current})${method.kind === "npm-registry" ? ` on npm channel ${channel}` : ""}.\n  update with: ${route}.\n`,
  );
  return 0;
}

async function runUpdate(
  io: ChatCommandIo,
  env: NodeJS.ProcessEnv,
  method: PackageManagerInstall,
  seams: PackageManagerSeams,
  yes: boolean,
): Promise<number> {
  const channel = npmUpdateChannel(method, env);
  const steps = packageManagerSteps(method, channel);
  if (steps === undefined) {
    // Advice only. `--yes` asked for a change that did not happen, so it exits 1.
    writeOut(io, packageManagerAdvice(method));
    return yes ? 1 : 0;
  }
  const platform = seams.platform ?? process.platform;
  const owner = method.kind === "homebrew" ? "Homebrew" : "npm";
  if (platform === "win32" && method.kind === "homebrew") {
    writeOut(
      io,
      `omega update — running ${owner} from here is not supported on Windows. Run it yourself:\n${steps.map((step) => `  ${stepLine(step, platform)}\n`).join("")}`,
    );
    return 1;
  }
  const dir = managedDir(method, platform);
  if (dir !== undefined && !(seams.writable ?? defaultWritable)(dir)) {
    writeOut(
      io,
      `omega update — you cannot write ${visibleText(dir)}, and omega never runs sudo. Run it yourself:\n${steps.map((step) => `  ${stepLine(step, platform)}\n`).join("")}`,
    );
    return 1;
  }
  const current = method.version;
  const latest = await latestFor(method, seams, channel);
  if (latest !== undefined && current !== undefined && !isNewerVersion(current, latest)) {
    persistUpdateCheckState(
      {
        lastCheck: Date.now(),
        latestVersion: latest,
        updateAvailable: false,
        installedBy: installedBy(method),
        ...(method.kind === "npm-registry" && channel !== "latest" ? { updateChannel: channel } : {}),
      },
      env,
    );
    writeOut(io, `omega update — ✓ already up to date (omega ${current})${method.kind === "npm-registry" ? ` (channel ${channel})` : ""}.\n`);
    return 0;
  }
  writeOut(
    io,
    `omega update — installed by ${owner}${current !== undefined ? ` (omega ${current})` : ""}${method.kind === "npm-registry" ? ` (channel ${channel})` : ""}; updating with ${owner}:\n`,
  );
  if (method.kind === "npm-registry" && method.prefix !== undefined && current !== undefined) {
    recordRegistryInstall(env, {
      packageName: method.packageName,
      version: current,
      prefix: method.prefix,
    }); // for `omega update rollback`
  }
  const run = seams.runStep ?? defaultRunStep;
  // The background update takes the same lock, so the two never run the package manager on one install at once.
  const locked = await withAutoUpdateLock(env, async () => {
    for (const step of steps) {
      const line = stepLine(step, platform);
      writeOut(io, `  $ ${line}\n`);
      const result = run(step, "inherit", env, undefined);
      if (result.errorCode !== undefined || result.status !== 0) {
        const why =
          result.errorCode !== undefined
            ? `could not start: ${result.errorCode}`
            : `exit ${result.status ?? "signal"}`;
        let recovery = "";
        if (method.kind === "npm-registry" && current !== undefined && step.tool === "npm") {
          const restored = (seams.restoreStep ?? defaultRestoreStep)(step, current, "inherit", env, undefined);
          recovery =
            restored.errorCode === undefined && restored.status === 0
              ? ` omega ${current} was restored.`
              : ` omega ${current} could not be restored; check the install.`;
        }
        const outcome =
          recovery !== ""
            ? `${recovery}${steps.length > 1 ? " Nothing after it ran." : ""}`
            : ` omega ${current ?? ""} is still installed${steps.length > 1 ? "; nothing after it ran" : ""}.`;
        writeOut(io, `  ✗ \`${line}\` failed (${why}).${outcome}\n`);
        return false;
      }
    }
    return true;
  });
  if (!locked.acquired) {
    writeOut(
      io,
      `  ✗ another omega update is running (${visibleText(autoUpdateLockPath(env))}); nothing ran. Run \`omega update\` again when it finishes.\n`,
    );
    return 1;
  }
  if (!locked.value) return 1;
  const bin = omegaBinOf(method, platform);
  const found =
    (method.kind === "npm-registry" && platform === "win32" ? installedNpmVersion(method, platform) : undefined) ??
    (bin === undefined ? undefined : (seams.probeVersion ?? defaultProbeVersion)(bin, env, platform));
  if (found === undefined) {
    writeOut(
      io,
      method.kind === "npm-registry" && platform === "win32"
        ? "  ! npm finished, but the installed package manifest did not report a version. Check the install with `omega doctor`.\n"
        : `  ! ${owner} finished, but \`${bin ?? "omega"} --version\` did not report a version. Check the install with \`omega doctor\`.\n`,
    );
    return 1;
  }
  persistUpdateCheckState(
    {
      lastCheck: Date.now(),
      latestVersion: found,
      updateAvailable: false,
      installedBy: installedBy(method),
    },
    env,
  );
  if (current !== undefined && found === current) {
    writeOut(io, `  ✓ already up to date (omega ${found}).\n`);
    return 0;
  }
  writeOut(io, `  ✓ updated omega ${current ?? "(unknown)"} → ${found}.\n`);
  if (method.kind === "homebrew") {
    writeOut(
      io,
      `  the replaced version stays in Homebrew's Cellar until \`brew cleanup omega\`.\n`,
    );
  } else if (current !== undefined) {
    writeOut(io, `  \`omega update rollback --yes\` puts ${current} back.\n`);
  }
  writeOut(io, "  restart omega to use the new version.\n");
  return 0;
}

/** Keep the version the user rolled back from, so a later check does not forget it. */
function withSkipped(state: UpdateCheckState, env: NodeJS.ProcessEnv): UpdateCheckState {
  const skippedVersion = readUpdateCheckState(env)?.skippedVersion;
  return skippedVersion === undefined ? state : { ...state, skippedVersion };
}

/** Why the background refresh does not update this install by itself, or undefined when it may. */
export function backgroundUpdateRefusal(
  method: PackageManagerInstall,
  latest: string,
  env: NodeJS.ProcessEnv,
  context: {
    readonly skippedVersion?: string;
    readonly platform: NodeJS.Platform;
    readonly writable: (dir: string) => boolean;
  },
): string | undefined {
  if (method.kind === "homebrew") return "Homebrew installs update only when asked";
  if (method.prefix === undefined) return "a project's own copy is the project's";
  if (isAutoUpdateDisabled(env, readAutoUpdateConfig(env)))
    return "automatic updates are turned off";
  if (isCiEnvironment(env)) return "CI";
  if (context.platform === "win32") return "Windows";
  if (latest === context.skippedVersion) return `the user rolled back from ${latest}`;
  const dir = managedDir(method, context.platform);
  if (dir === undefined || !context.writable(dir)) return "the npm prefix is not writable";
  return undefined;
}

/**
 * The detached launch refresh. It records what it saw for the next launch's notice and, for a global npm install
 * whose user did not opt out, installs the new version once the launching session has exited. Silent; exits 0.
 */
async function runBackgroundRefresh(
  env: NodeJS.ProcessEnv,
  method: PackageManagerInstall,
  seams: PackageManagerSeams,
): Promise<number> {
  const prior = readUpdateCheckState(env);
  const channel = npmUpdateChannel(method, env);
  const latest = await latestFor(method, seams, channel);
  if (latest === undefined) {
    persistUpdateCheckState({ ...(prior ?? {}), lastCheck: Date.now() }, env); // keep the daily cadence and the notice
    return 0;
  }
  const current = method.version;
  const updateAvailable = current !== undefined && isNewerVersion(current, latest);
  const skippedVersion = prior?.skippedVersion;
  const checked: UpdateCheckState = {
    lastCheck: Date.now(),
    latestVersion: latest,
    updateAvailable,
    installedBy: installedBy(method),
    ...(method.kind === "npm-registry" && channel !== "latest" ? { updateChannel: channel } : {}),
    ...(skippedVersion !== undefined ? { skippedVersion } : {}),
  };
  persistUpdateCheckState(checked, env);
  if (!updateAvailable || current === undefined) return 0;
  const platform = seams.platform ?? process.platform;
  const refusal = backgroundUpdateRefusal(method, latest, env, {
    ...(skippedVersion !== undefined ? { skippedVersion } : {}),
    platform,
    writable: seams.writable ?? defaultWritable,
  });
  const steps = packageManagerSteps(method, channel);
  if (refusal !== undefined || steps === undefined) return 0;
  if (!(await (seams.waitForLauncherExit ?? waitForLauncherExit)())) return 0;
  // An unreadable process table counts as busy. Checked before the lock too, so a long `omega update` keeps its lock.
  const othersRunning = (): boolean =>
    ((seams.otherInstallProcesses ?? otherInstallProcesses)(method)?.length ?? 1) > 0;
  if (othersRunning()) return 0;
  const locked = await withAutoUpdateLock(env, async () => {
    // The wait can last hours. Decide again from what is true now: the user may have updated or rolled back by
    // hand, or turned automatic updates off, since this process started.
    const before = installedNpmVersion(method, platform);
    const skippedNow = readUpdateCheckState(env)?.skippedVersion;
    const refusedNow = backgroundUpdateRefusal(method, latest, env, {
      ...(skippedNow !== undefined ? { skippedVersion: skippedNow } : {}),
      platform,
      writable: seams.writable ?? defaultWritable,
    });
    if (
      before === undefined ||
      !isNewerVersion(before, latest) ||
      refusedNow !== undefined ||
      othersRunning()
    )
      return undefined;
    if (method.kind === "npm-registry" && method.prefix !== undefined) {
      recordRegistryInstall(env, {
        packageName: method.packageName,
        version: before,
        prefix: method.prefix,
      });
    }
    const logFile = path.join(connectHomeDir(env), AUTO_UPDATE_LOG);
    let fd: number | undefined;
    try {
      fd = openSync(logFile, "w", 0o600);
      const run = seams.runStep ?? defaultRunStep;
      for (const step of steps) {
        const result = run(step, { fd }, env, BACKGROUND_STEP_TIMEOUT_MS);
        if (result.errorCode !== undefined || result.status !== 0) return undefined;
      }
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    const bin = omegaBinOf(method, platform);
    const after =
      (method.kind === "npm-registry" && platform === "win32" ? installedNpmVersion(method, platform) : undefined) ??
      (bin === undefined ? undefined : (seams.probeVersion ?? defaultProbeVersion)(bin, env, platform));
    return after === undefined ? undefined : { from: before, to: after };
  });
  const moved = locked.acquired ? locked.value : undefined;
  if (moved === undefined || moved.to === moved.from) return 0; // the notice stays
  persistUpdateCheckState(
    {
      lastCheck: Date.now(),
      latestVersion: moved.to,
      updateAvailable: false,
      installedBy: installedBy(method),
      ...(method.kind === "npm-registry" && channel !== "latest" ? { updateChannel: channel } : {}),
      autoUpdatedFrom: moved.from,
      autoUpdatedTo: moved.to,
    },
    env,
  );
  return 0;
}
