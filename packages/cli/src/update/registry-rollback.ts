/**
 * `omega update` and `omega update rollback` for a copy installed from a package registry.
 *
 * npm owns those files, so `omega update` never replaces them; it prints the npm command. Before it does, it
 * records the package, the version that is installed and the npm prefix that owns it, in
 * `<omega home>/registry-install-history.json` (the last five, newest last). `omega update rollback` reads that
 * record and, with `--yes`, runs npm for that version as an argument list with no shell. Like `omega update`, npm
 * fills a new copy beside the installed one, which takes its place only once it starts (staged-install.ts).
 *
 * Only a global install, laid out as `<prefix>/lib/node_modules/<package>` (or `<prefix>/node_modules/<package>`
 * on Windows), has a prefix; a copy inside a project's own node_modules is not recorded and not rolled back here.
 *
 * The record is a file in the user's home, so it is checked again when it is read: every entry must name this
 * CLI's own package, a plain registry name, an exact version and an absolute prefix, the same checks the spawn
 * point (`runRegistryRollbackNpm`) makes. One entry that fails refuses the whole file, and nothing from it is
 * printed as a command. Every command line that is printed is shell-quoted, with control characters escaped.
 */
import { runRegistryRollbackNpm } from "@omega/studio";
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import { regExpTest } from "../own-fields.js";
import { withAutoUpdateLock } from "./auto-update.js";
import { changedInstall, installStagedNpm, leftoverNote, lockRefusal, missingPackageNote, npmLowSpaceReason, npmPackageDir, type StagedInstallSeams } from "./staged-install.js";

const HISTORY_FILE = "registry-install-history.json";
const MAX_ENTRIES = 5;
const NPM_TIMEOUT_MS = 5 * 60 * 1000;

/** One install `omega update` saw: what was installed, and which npm prefix owns it. */
export interface RegistryInstallEntry {
  readonly packageName: string;
  readonly version: string;
  readonly prefix: string;
  readonly recordedAt: number;
}

/** The history file, under the per-user omega home (honors OMEGA_HOME). */
export function registryHistoryPath(env: NodeJS.ProcessEnv): string {
  return path.join(connectHomeDir(env), HISTORY_FILE);
}

/** The npm prefix that owns the global install whose package directory is `packageRoot`; undefined when it is not one. */
export function npmPrefixOf(packageRoot: string, packageName: string): string | undefined {
  let real: string;
  try {
    real = realpathSync(packageRoot);
  } catch {
    return undefined;
  }
  let modules = real;
  for (let up = 0; up < packageName.split("/").length; up += 1) modules = path.dirname(modules);
  if (path.basename(modules) !== "node_modules" || path.join(modules, ...packageName.split("/")) !== real) return undefined;
  const parent = path.dirname(modules);
  if (path.basename(parent) === "lib") return path.dirname(parent);
  return process.platform === "win32" ? parent : undefined;
}

function isEntry(value: unknown): value is RegistryInstallEntry {
  if (value === null || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return typeof item["packageName"] === "string" && typeof item["version"] === "string" && typeof item["prefix"] === "string" && typeof item["recordedAt"] === "number";
}

// The spawn point's own checks (packages/studio/src/module-scope.ts, runRegistryRollbackNpm); keep them equal.
const PLAIN_PACKAGE_NAME = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u;
const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/u;
// C0 and C1 controls and DEL (Cc), and the bidirectional marks and overrides that reorder what a terminal shows.
const CONTROL = /[\p{Cc}\p{Bidi_Control}]/u;
const CONTROL_ALL = new RegExp(CONTROL.source, "gu");

/**
 * Why omega will not use a recorded entry for the package it runs as, or undefined when it will. The reason
 * never repeats the entry's text, so a hostile value is not printed.
 */
function registryEntryProblem(entry: RegistryInstallEntry, packageName: string): string | undefined {
  if (entry.packageName !== packageName) return `an entry for a package other than ${packageName}`;
  if (!regExpTest(PLAIN_PACKAGE_NAME, entry.packageName)) return "a package name that is not a plain registry name";
  if (!regExpTest(EXACT_VERSION, entry.version)) return "a version that is not an exact version";
  if (!path.isAbsolute(entry.prefix) || regExpTest(CONTROL, entry.prefix)) return "an npm prefix that is not an absolute path";
  return undefined;
}

/** The UTF-8 bytes of `char` as `\xHH` escapes. */
function hexEscape(char: string): string {
  return [...Buffer.from(char, "utf8")].map((byte) => `\\x${byte.toString(16).padStart(2, "0")}`).join("");
}

/** Text from outside omega (npm's stderr, a program's output, a path) made safe to print: control characters shown as `\xHH`. */
export function visibleText(text: string): string {
  return text.replace(CONTROL_ALL, hexEscape);
}

/**
 * One argument quoted for a POSIX shell: bare when it holds only characters no shell treats specially, otherwise
 * in single quotes. An argument with a control character uses `$'…'` (POSIX.1-2024, bash, zsh, ksh) with the
 * character as `\xHH`, so it shows up visibly and still pastes back as the same bytes.
 */
function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9@%+:,./_-][A-Za-z0-9@%+=:,./_-]*$/u.test(arg)) return arg;
  if (!CONTROL.test(arg)) return `'${arg.replaceAll("'", "'\\''")}'`;
  return `$'${[...arg].map((char) => (CONTROL.test(char) ? hexEscape(char) : char === "\\" || char === "'" ? `\\${char}` : char)).join("")}'`;
}

/** The recorded installs, oldest first; empty when there is no file or it is not ours. */
export function readRegistryHistory(env: NodeJS.ProcessEnv): RegistryInstallEntry[] {
  try {
    const parsed = JSON.parse(readFileSync(registryHistoryPath(env), "utf8")) as Record<string, unknown>;
    const entries = parsed["entries"];
    return Array.isArray(entries) ? entries.filter(isEntry).slice(-MAX_ENTRIES) : [];
  } catch {
    return [];
  }
}

/**
 * Record the install that is running now, unless it is the newest entry already, or an entry a rollback would
 * refuse (a version that is not exact, say). Best effort: false when nothing was written.
 */
export function recordRegistryInstall(env: NodeJS.ProcessEnv, entry: Omit<RegistryInstallEntry, "recordedAt">, now: number = Date.now()): boolean {
  if (registryEntryProblem({ ...entry, recordedAt: now }, entry.packageName) !== undefined) return false;
  try {
    const entries = readRegistryHistory(env);
    const last = entries[entries.length - 1];
    if (last !== undefined && last.packageName === entry.packageName && last.version === entry.version && last.prefix === entry.prefix) return false;
    const file = registryHistoryPath(env);
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid.toString(36)}`;
    writeFileSync(tmp, `${JSON.stringify({ entries: [...entries, { ...entry, recordedAt: now }].slice(-MAX_ENTRIES) })}\n`, { mode: 0o600 });
    renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

/** The argument list of the npm command a rollback runs. */
export function npmRollbackArgs(entry: RegistryInstallEntry): string[] {
  return ["i", "-g", "--prefix", entry.prefix, `${entry.packageName}@${entry.version}`];
}

/**
 * One argument quoted for Windows (cmd.exe and PowerShell): bare when it holds no space or shell metacharacter
 * (backslash and `:` are plain there), otherwise in double quotes. cmd.exe has no single quotes, so the POSIX form
 * would pass literal quote characters to npm. The prefix is checked absolute and free of control characters on read.
 */
function windowsQuote(arg: string): string {
  if (/^[A-Za-z0-9@+=:,./\\_-]+$/u.test(arg)) return arg; // `%` expands variables in cmd.exe, so it is quoted
  return `"${arg.replaceAll("\"", "\"\"")}"`;
}

/** The same command as one line, for printing: each argument quoted for the platform it will be pasted into. */
export function npmRollbackLine(entry: RegistryInstallEntry, platform: NodeJS.Platform = process.platform): string {
  return commandLine(["npm", ...npmRollbackArgs(entry)], platform);
}

/** A command and its arguments as one line to print or paste, each argument quoted for `platform`'s shell. */
export function commandLine(argv: readonly string[], platform: NodeJS.Platform = process.platform): string {
  return argv.map(platform === "win32" ? windowsQuote : shellQuote).join(" ");
}

export type RegistryRollbackOutcome =
  | { readonly kind: "nothing-recorded" }
  /** The history file holds an entry omega will not use; nothing from it is run or printed as a command. */
  | { readonly kind: "bad-record"; readonly file: string; readonly problem: string }
  | { readonly kind: "prefix-mismatch"; readonly recordedPrefix: string }
  | { readonly kind: "dry-run"; readonly entry: RegistryInstallEntry }
  | { readonly kind: "unsupported-platform"; readonly entry: RegistryInstallEntry }
  | { readonly kind: "npm-failed"; readonly entry: RegistryInstallEntry; readonly line: string; readonly changed?: string }
  /** The new copy was not put in place; `line` says why. */
  | { readonly kind: "refused"; readonly entry: RegistryInstallEntry; readonly line: string; readonly oldCopyKept: boolean; readonly changed?: string }
  | { readonly kind: "rolled-back"; readonly entry: RegistryInstallEntry; readonly missing?: string; readonly leftover?: string };

/** The version a rollback goes back to: the newest recorded one for this package that is not the running version. */
export function pickRollbackTarget(
  entries: readonly RegistryInstallEntry[],
  packageName: string,
  runningVersion: string | undefined,
  prefix: string
): { readonly entry?: RegistryInstallEntry; readonly otherPrefix?: string } {
  const named = entries.filter((entry) => entry.packageName === packageName && entry.version !== runningVersion);
  const match = [...named].reverse().find((entry) => entry.prefix === prefix);
  if (match !== undefined) return { entry: match };
  const other = named[named.length - 1];
  return other === undefined ? {} : { otherPrefix: other.prefix };
}

function lastErrorLine(stderr: string): string {
  const lines = stderr.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
  const npmLines = lines.filter((line) => /^npm (error|ERR!)/u.test(line));
  return npmLines[0] ?? lines[lines.length - 1] ?? "npm exited without a message";
}

/** Run (or, without `yes`, only describe) the rollback. `prefix` is the prefix that owns the running install. */
export async function rollbackRegistryInstall(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly packageName: string;
  readonly runningVersion: string | undefined;
  readonly prefix: string;
  readonly yes: boolean;
  readonly seams?: StagedInstallSeams;
}): Promise<RegistryRollbackOutcome> {
  const { env, packageName, runningVersion, prefix, yes } = input;
  const entries = readRegistryHistory(env);
  for (const recorded of entries) {
    const problem = registryEntryProblem(recorded, packageName);
    if (problem !== undefined) return { kind: "bad-record", file: registryHistoryPath(env), problem };
  }
  const target = pickRollbackTarget(entries, packageName, runningVersion, prefix);
  if (target.entry === undefined) {
    return target.otherPrefix === undefined ? { kind: "nothing-recorded" } : { kind: "prefix-mismatch", recordedPrefix: target.otherPrefix };
  }
  const entry = target.entry;
  if (!yes) return { kind: "dry-run", entry };
  if (process.platform === "win32") return { kind: "unsupported-platform", entry };
  // The lock `omega update` and the background update take, so none of them replaces the copy another one installs.
  const locked = await withAutoUpdateLock(env, () => installStagedNpm({
    prefix: entry.prefix,
    packageName: entry.packageName,
    env,
    acceptMissing: true,
    ...(input.seams === undefined ? {} : { seams: input.seams }),
    runNpm: (stagingPrefix, npmEnv) => {
      try {
        const npm = runRegistryRollbackNpm(stagingPrefix, entry.packageName, entry.version, { env: { ...npmEnv }, timeout: NPM_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
        if (npm.errorCode !== undefined) return `could not run npm: ${npm.errorCode}`;
        return npm.status === 0 ? undefined : lastErrorLine(npm.stderr);
      } catch (error) {
        return error instanceof Error ? error.message : "npm was not run";
      }
    }
  }));
  // Someone may have installed another version while this ran; then say which one, not that nothing changed.
  const now = runningVersion === undefined ? undefined : changedInstall(npmPackageDir(entry.prefix, entry.packageName), runningVersion);
  const changed = now === undefined ? {} : { changed: now };
  if (!locked.acquired) {
    const line = lockRefusal(env, locked.writeError, () => npmLowSpaceReason(entry.prefix, entry.packageName, env, input.seams?.freeBytes));
    return { kind: "refused", entry, line, oldCopyKept: true, ...changed };
  }
  const result = locked.value;
  if (!result.ok) return { kind: result.npmFailed ? "npm-failed" : "refused", entry, line: result.reason, oldCopyKept: result.oldCopyKept, ...changed };
  if (result.version !== entry.version) return { kind: "refused", entry, line: `npm installed ${result.version}, not ${entry.version}`, oldCopyKept: true };
  const { missing, leftover } = result;
  return { kind: "rolled-back", entry, ...(missing === undefined ? {} : { missing }), ...(leftover === undefined ? {} : { leftover }) };
}

/** The text and exit code for an outcome. Pure. */
export function renderRegistryRollback(outcome: RegistryRollbackOutcome, packageName: string): readonly [string, number] {
  switch (outcome.kind) {
    case "nothing-recorded":
      return [`omega update rollback — \`omega update\` has not recorded an earlier version of ${packageName} for this install, so there is nothing to roll back to. Install one by hand: npm i -g ${packageName}@<version>\n`, 1];
    case "bad-record":
      return [
        `omega update rollback — the install record ${visibleText(outcome.file)} holds ${outcome.problem}, which omega will not use, so nothing was run.\n` +
          "  Delete the file (the next `omega update` records again), then install the version you want with npm.\n",
        1
      ];
    case "prefix-mismatch":
      return [`omega update rollback — the earlier version was recorded for the npm prefix ${visibleText(outcome.recordedPrefix)}, not the prefix that owns this install, so nothing was run.\n`, 1];
    case "dry-run":
      return [`omega update rollback — roll back to ${outcome.entry.version}.\n  will run: ${npmRollbackLine(outcome.entry)}\n  npm fills a new copy beside the installed one, which it replaces once it starts.\n  dry run: add --yes to run it.\n`, 0];
    case "unsupported-platform":
      return [`omega update rollback — running npm from here is not supported on Windows. Run it yourself:\n  ${npmRollbackLine(outcome.entry)}\n`, 1];
    case "npm-failed":
      return [`omega update rollback — npm failed: ${visibleText(outcome.line)}\n  ${outcome.changed ?? "the installed version is unchanged"}; to run npm by hand:\n  ${npmRollbackLine(outcome.entry)}\n`, 1];
    case "refused":
      return [`omega update rollback — not rolled back to ${outcome.entry.version}: ${visibleText(outcome.line)}.\n${outcome.oldCopyKept ? `  ${outcome.changed ?? "the installed version is unchanged"}.\n` : ""}`, 1];
    case "rolled-back":
      return [`omega update rollback — rolled back to ${outcome.entry.version} (omega --version confirms it).\n${outcome.missing === undefined ? "" : `  ! ${missingPackageNote(outcome.missing, npmRollbackLine(outcome.entry))}`}${outcome.leftover === undefined ? "" : `  ! ${leftoverNote(commandLine(["sudo", "rm", "-rf", outcome.leftover]))}`}`, 0];
  }
}
