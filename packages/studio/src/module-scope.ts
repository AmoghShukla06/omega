// Where the code omega runs may come from: one concern, and the one place in the published CLI that
// loads a module, or starts JavaScript in another thread or process, by a name or path computed at run
// time. scripts/release/load-sites.mjs reads the built release and refuses any such site outside this
// module, so a new caller cannot bypass it; the bundle's guard (packages/cli/scripts/held-name-guard.cjs)
// refuses, at run time, any bare name a file of omega's package would resolve outside that package.
//
// Seven sources, each its own function (omega files, rollback previous bin, user paths/modules, project deps, workspace checkout, published core bridge, hubNodeCommand), and nothing else:
//   - omega's own files: inside the installed package that holds the calling module, found from the
//     caller's import.meta.url by its nearest package.json (MAX_HOPS levels at most), never by walking the
//     user's directories; symlinks are resolved and a path that leaves the package is refused (a script of
//     the package, a shell script of the package such as omega update's swap helper, the package's bin);
//   - the copy of that package `omega update --yes` kept beside it (`.<name>.previous`), only by its own bin:
//     `omega update rollback` asks it for its version before swapping it back in;
//   - the user's own modules and commands: a path or file URL the user named (a project entry, a
//     kit module), a bare name resolved from the directory the user works in, never from where omega is
//     installed, or a capability pack's doctor or eval command, which the user opts into with
//     --run-doctor/--run-eval, run in the pack's directory;
//   - a dependency a project declares (its package.json names it), resolved from that project as the
//     project's own code would resolve it (Node's algorithm from the project's directory, so a hoisted
//     install in a directory above it counts, as it would for the project);
//   - the Omega checkout this code is built in: only when omega's own package is packages/<name> of an
//     Omega workspace, a positive signal no planted directory can give an installed package.
//   - the exact published core coordinate, from already-admitted project entries (the bridge below).
// Installed sources never load the third-party-held scope. Workspace-core reuse additionally needs
// a trusted native origin; checkout markers never authorize a project-candidate import.
//
// Inside the protected Studio worker (ledger L01/L07, caller-guard B2) every public executable helper below
// refuses as its FIRST statement, before it reads an argument: there, caller references, anchors and callbacks
// carry no authority. The worker's own loads use the capability-gated private routes (importAdmittedModule,
// importProjectDependencyWithAuthority), which the bootstrap broker mediates by location with exact bytes.
// Outside the worker (the omega CLI and its parent processes) the helpers behave as before; the KI-09 static
// sink rule still classifies their callers.

import {
  execFile, execFileSync, fork, spawn, spawnSync,
  type ChildProcess, type ExecFileException, type ExecFileOptions, type ExecFileSyncOptions, type ForkOptions, type SpawnOptions, type SpawnSyncOptions
} from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker, type WorkerOptions } from "node:worker_threads";
import { refusePublicHelperInWorker, requireBootstrapCapability } from "./boundary/private-runtime-bridge.js";
import type { BootstrapCapability } from "./boundary/contracts.js";
import { admittedProjectCoreRoot } from "./worker/project-core-entry-scope.js";
import type { StudioWorkerStartup } from "./worker/ipc.js";
import type { RegisteredWorkerCore } from "./worker/core-origin.js";
import { resolutionNeutralStartupToken } from "./worker/launch-policy.js";

/** The npm scope the workspace packages are named under, which a third party holds on the public registry. */
export const HELD_SCOPE = "@omega/";
/** How far above the calling module its package.json may be (a bundle chunk: 1; a workspace dist file: 3). */
export const MAX_HOPS = 4;
/** The commands {@link checkoutCommand} runs, and only in an Omega checkout. */
export const CHECKOUT_COMMANDS = ["pnpm"] as const;

export class ModuleScopeError extends Error {
  override readonly name = "ModuleScopeError";
  /** ERR_OMEGA_HELD_NAME for a name under the held scope (the bundle's guard uses the same code), else ERR_OMEGA_MODULE_SCOPE. */
  readonly code: "ERR_OMEGA_MODULE_SCOPE" | "ERR_OMEGA_HELD_NAME";
  constructor(message: string, code: "ERR_OMEGA_MODULE_SCOPE" | "ERR_OMEGA_HELD_NAME" = "ERR_OMEGA_MODULE_SCOPE") {
    super(message);
    this.code = code;
  }
}

export interface OwnPackage {
  /** The package's real directory. */
  readonly root: string;
  readonly manifest: Readonly<Record<string, unknown>>;
}

/** A process to start: what child_process.spawn takes. */
export interface ProcessCommand {
  readonly command: string;
  readonly args: readonly string[];
}

function real(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

function inside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function readManifest(file: string): Record<string, unknown> {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new ModuleScopeError(`omega cannot read the package manifest ${file}; reinstall omega.`);
  }
  if (json === null || typeof json !== "object" || Array.isArray(json)) throw new ModuleScopeError(`${file} is not a JSON object; reinstall omega.`);
  return json as Record<string, unknown>;
}

function fileOf(anchor: string | URL): string {
  return real(fileURLToPath(anchor));
}

/** The installed package that holds the module at `anchor` (pass `import.meta.url`). */
export function ownPackage(anchor: string | URL): OwnPackage {
  const file = fileOf(anchor);
  let dir = path.dirname(file);
  for (let hop = 0; hop <= MAX_HOPS; hop += 1) {
    const manifest = path.join(dir, "package.json");
    if (existsSync(manifest)) return { root: dir, manifest: readManifest(manifest) };
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new ModuleScopeError(`omega found no package manifest within ${MAX_HOPS} levels above ${file}; reinstall omega.`);
}

/** `target`'s real path, when it exists and is inside `root` (symlinks resolved); refused otherwise. */
function ownExisting(root: string, target: string, what: string): string {
  if (!existsSync(target)) throw new ModuleScopeError(`${what} ${target} is missing from omega's package; reinstall omega.`);
  const resolved = real(target);
  if (!inside(root, resolved)) throw new ModuleScopeError(`${what} ${target} is outside omega's package ${root} (it is ${resolved}).`);
  return resolved;
}

function nearAnchor(anchor: string | URL, relative: string): string {
  if (path.isAbsolute(relative) || /^[a-z][a-z0-9+.-]*:/i.test(relative)) throw new ModuleScopeError(`${relative} is not a path relative to omega's own module.`);
  return path.resolve(path.dirname(fileOf(anchor)), relative);
}

/** A file of the caller's own package, by a path relative to the calling module (as `new URL(relative, import.meta.url)`). */
export function ownFile(anchor: string | URL, relative: string): string {
  const { root } = ownPackage(anchor);
  const target = nearAnchor(anchor, relative);
  if (!inside(root, target)) throw new ModuleScopeError(`${relative} is outside omega's package ${root}.`);
  return ownExisting(root, target, "The file");
}

/** The first of `candidates` (relative to the calling module) that exists in the caller's own package. */
export function firstOwnFile(anchor: string | URL, candidates: readonly string[]): string | undefined {
  const { root } = ownPackage(anchor);
  for (const relative of candidates) {
    const target = nearAnchor(anchor, relative);
    if (existsSync(target) && inside(root, real(target))) return real(target);
  }
  return undefined;
}

/** A file of the caller's own package, by a path relative to the package root (a file its manifest ships). */
export function ownPackageFile(anchor: string | URL, relative: string): string {
  const { root } = ownPackage(anchor);
  if (path.isAbsolute(relative)) throw new ModuleScopeError(`${relative} is not a path inside omega's package.`);
  const target = path.resolve(root, relative);
  if (!inside(root, target)) throw new ModuleScopeError(`${relative} is outside omega's package ${root}.`);
  return ownExisting(root, target, "The file");
}

/** `script` itself, when it is a file of the caller's own package; refused otherwise. */
export function ownScript(anchor: string | URL, script: string): string {
  return ownExisting(ownPackage(anchor).root, script, "The script");
}

/** Fork a script of the caller's own package (child_process.fork). */
export function forkOwnScript(anchor: string | URL, script: string, args: readonly string[], options: ForkOptions): ChildProcess {
  refusePublicHelperInWorker("forkOwnScript");
  return fork(ownScript(anchor, script), [...args], options);
}

/**
 * Run a POSIX shell script of the caller's own package with `sh` (omega update's swap helper); any other file
 * is refused. The script's own commands are read at release time (scripts/release/shell-load-sites.mjs).
 */
export function execOwnShellScript(
  anchor: string | URL, script: string, args: readonly string[], options: Omit<ExecFileOptions, "encoding">,
  callback: (error: ExecFileException | null, stdout: string, stderr: string) => void
): ChildProcess {
  refusePublicHelperInWorker("execOwnShellScript");
  return execFile("sh", [ownScript(anchor, script), ...args], { ...options, encoding: "utf8" }, callback);
}

/** The command that runs a script of the caller's own package with this Node. */
export function ownNodeCommand(anchor: string | URL, script: string, args: readonly string[]): ProcessCommand {
  return { command: process.execPath, args: [ownScript(anchor, script), ...args] };
}

function omegaBin(manifest: Readonly<Record<string, unknown>>): unknown {
  return typeof manifest["bin"] === "string" ? manifest["bin"] : (manifest["bin"] as Record<string, unknown> | undefined)?.["omega"];
}

/** The command that runs omega itself (its package's `omega` bin) with this Node. */
export function ownCliCommand(anchor: string | URL, args: readonly string[]): ProcessCommand {
  const bin = omegaBin(ownPackage(anchor).manifest);
  if (typeof bin !== "string") throw new ModuleScopeError("omega's package manifest names no `omega` bin; reinstall omega.");
  return { command: process.execPath, args: [ownPackageFile(anchor, bin), ...args] };
}

/** Where `omega update --yes` keeps the package directory it replaced: its hidden sibling `.<name>.previous`. Pure. */
export function keptPackageDir(packageDir: string): string {
  const resolved = path.resolve(packageDir);
  return path.join(path.dirname(resolved), `.${path.basename(resolved)}.previous`);
}

/**
 * The command that runs, with this Node, the `omega` bin of the copy `omega update --yes` kept beside the
 * caller's own package ({@link keptPackageDir}); `dir` must be that directory. It must be a real directory (not
 * a link) holding the same package, and its bin a file inside it, symlinks resolved; anything else is refused.
 * Like {@link currentProcessCommand} it is taken where omega left it: under `node_modules/@omega/` in the
 * installers' layout, which a held-path check would refuse.
 */
export function keptPackageCommand(anchor: string | URL, dir: string, args: readonly string[]): ProcessCommand {
  const own = ownPackage(anchor);
  const kept = keptPackageDir(own.root);
  const asked = path.resolve(dir);
  if (path.join(real(path.dirname(asked)), path.basename(asked)) !== kept) throw new ModuleScopeError(`${dir} is not the copy of omega kept beside omega's package (${kept}).`);
  if (!lstatSync(kept, { throwIfNoEntry: false })?.isDirectory()) throw new ModuleScopeError(`${kept} is not a directory, so it is not a copy of omega that omega update kept.`);
  const manifest = readManifest(path.join(kept, "package.json"));
  const name = own.manifest["name"];
  if (typeof name !== "string" || manifest["name"] !== name) throw new ModuleScopeError(`${kept} holds ${String(manifest["name"])}, not omega's package ${String(name)}.`);
  const bin = omegaBin(manifest);
  const target = typeof bin === "string" && !path.isAbsolute(bin) ? path.resolve(kept, bin) : undefined;
  const file = target !== undefined && existsSync(target) ? real(target) : undefined;
  if (file === undefined || !inside(kept, file) || !lstatSync(file).isFile()) throw new ModuleScopeError(`${kept} has no \`omega\` bin file inside it.`);
  return { command: process.execPath, args: [file, ...args] };
}

/** Run {@link keptPackageCommand} and wait for it: its stdout (throws on a non-zero exit, as execFileSync does). */
export function runKeptPackageSync(anchor: string | URL, dir: string, args: readonly string[], options: Omit<ExecFileSyncOptions, "encoding"> = {}): string {
  refusePublicHelperInWorker("runKeptPackageSync");
  const plan = keptPackageCommand(anchor, dir, args);
  return execFileSync(plan.command, [...plan.args], { ...options, encoding: "utf8" });
}

/**
 * The command that runs again the program this process was started as (`process.argv[1]`, which omega's
 * launcher points at its own entry): a detached refresh, or the command a service file it writes runs. It
 * is the program already running, so it is taken as it is: the installer's own copy of omega lives in a
 * directory named after the workspace package (`node_modules/@omega/cli`), which a held-path check would refuse.
 */
export function currentProcessCommand(args: readonly string[]): ProcessCommand {
  const entry = process.argv[1];
  if (entry === undefined || entry.length === 0) throw new ModuleScopeError("This process was not started from a script, so omega cannot run it again.");
  return { command: process.execPath, args: [path.resolve(entry), ...args] };
}

/** The published name to use instead of a held one, from this release's identity (its manifest's `omegaRelease`). */
function publishedInstead(name: string): string | undefined {
  const short = /^@omega\/([a-z0-9][a-z0-9-]*)/.exec(name);
  if (short === null) return undefined;
  try {
    const release = ownPackage(import.meta.url).manifest["omegaRelease"] as { readonly published?: Readonly<Record<string, unknown>> } | undefined;
    const published = release?.published?.[short[1]!];
    return typeof published === "string" ? `${published}${name.slice(short[0].length)}` : undefined;
  } catch {
    return undefined;
  }
}

/** The bundle guard's refusal, word for word, so a user sees one message whichever layer refused. */
function refuseHeldName(name: string): void {
  if (!name.startsWith(HELD_SCOPE)) return;
  const instead = publishedInstead(name);
  throw new ModuleScopeError(`omega refused to load "${name}": the @omega npm scope belongs to an unrelated third party, so no Omega release loads a package under it. ` +
    (instead === undefined ? "Omega's own packages are published under the scope named in this CLI's install instructions." : `Use ${instead} instead.`), "ERR_OMEGA_HELD_NAME");
}

/** Refuse a file inside a package under the held scope (the scope named by `HELD_SCOPE`), however it was named. */
export function refuseHeldPath(file: string): string {
  const segments = path.resolve(file).split(path.sep);
  for (let index = 0; index + 1 < segments.length; index += 1) {
    if (segments[index] === "node_modules" && `${segments[index + 1]}/` === HELD_SCOPE) {
      throw new ModuleScopeError(`omega refused to load ${file}: it is a file of a package under the @omega npm scope, which an unrelated third party holds.`, "ERR_OMEGA_HELD_NAME");
    }
  }
  return file;
}

const SCRIPT_FILE = /\.(?:[cm]?js|[cm]?ts|tsx|jsx)$/;

/**
 * The URL of a module the user named: a file URL as given; a path (absolute, `./`, `../`, or a
 * file name with a script extension) against `cwd`; a bare package name resolved from `cwd`, never from
 * where omega is installed.
 */
export function userModuleUrl(reference: string, cwd: string): string {
  // Check the scheme the WHATWG URL parser would see: it drops ASCII tab and newline anywhere and leading C0 controls or spaces.
  // Also strip leading JavaScript whitespace (\s covers U+00A0, U+FEFF and the rest of trim()'s set): stricter than either alone.
  if (/^data:/i.test(reference.replace(/[\t\n\r]/g, "").replace(/^[\u0000-\u0020\s]+/, ""))) {
    throw new ModuleScopeError("omega refused to load an inline module; name a file or package instead.");
  }
  let file: string;
  if (reference.startsWith("file:")) file = fileURLToPath(reference);
  else if (path.isAbsolute(reference) || reference.startsWith(".") || SCRIPT_FILE.test(reference)) file = path.resolve(cwd, reference);
  else {
    refuseHeldName(reference);
    try {
      file = createRequire(path.join(path.resolve(cwd), "package.json")).resolve(reference);
    } catch (error) {
      throw new ModuleScopeError(`omega could not find the package "${reference}" from ${cwd} (${error instanceof Error ? error.message.split("\n")[0] : String(error)}). ` +
        "Install it there, or name its module by path.");
    }
  }
  return pathToFileURL(refuseHeldPath(file)).href;
}

/** Import a module the user named (see {@link userModuleUrl}). */
export async function importUserModule(reference: string, cwd: string): Promise<Readonly<Record<string, unknown>>> {
  refusePublicHelperInWorker("importUserModule");
  return await import(userModuleUrl(reference, cwd)) as Readonly<Record<string, unknown>>;
}

/**
 * Worker-private: import a module the bootstrap broker admits by location (the protected-imports route). Only
 * with this worker's bootstrap capability; a forged capability is refused before the URL is read. The broker's
 * hooks re-check the canonical location and supply exactly the verified bytes.
 */
export async function importAdmittedModule(capability: BootstrapCapability, url: string): Promise<Readonly<Record<string, unknown>>> {
  requireBootstrapCapability(capability);
  if (typeof url !== "string" || new URL(url).protocol !== "file:") throw new ModuleScopeError("Studio imports only admitted module files.");
  return await import(url) as Readonly<Record<string, unknown>>;
}

/**
 * Run a capability pack's doctor or eval command through the shell, in the pack's directory, when the user
 * asked for it (`omega capability-packs install --run-doctor/--run-eval`): the command they gave with
 * `--doctor-command`/`--eval-command`, or else omega's default for that kind of pack, which runs the pack's
 * own scripts (`bun run skill:check`, `memory-pack skillpack doctor`, ...). The user opted in to running the
 * pack's code; the shell finds the command on their PATH, and omega names no module for it.
 */
export function spawnUserShellCommand(command: string, cwd: string, options: Omit<SpawnOptions, "cwd" | "shell"> = {}): ChildProcess {
  refusePublicHelperInWorker("spawnUserShellCommand");
  if (command.trim().length === 0) throw new ModuleScopeError("There is no command to run.");
  return spawn(command, { ...options, cwd, shell: true });
}

/** The command that runs a script the user named, with this Node. */
export function userNodeCommand(script: string, args: readonly string[], cwd: string): ProcessCommand {
  return { command: process.execPath, args: [refuseHeldPath(path.resolve(cwd, script)), ...args] };
}

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"] as const;

/**
 * The entry file of `name`, when the project whose package.json is `manifestFile` declares it: resolved
 * from that project, as the project's own code would (Node's algorithm from the project's directory, so a
 * hoisted install above it counts, as it does for the project). undefined when it is not declared or not
 * installed; a file under the held scope is refused.
 */
export function resolveProjectDependency(manifestFile: string, name: string): string | undefined {
  refuseHeldName(name);
  if (!existsSync(manifestFile)) return undefined;
  let manifest: Record<string, unknown>;
  try {
    manifest = readManifest(manifestFile);
  } catch {
    return undefined;
  }
  const declared = DEPENDENCY_FIELDS.some((field) => {
    const specs = manifest[field];
    return specs !== null && typeof specs === "object" && (specs as Record<string, unknown>)[name] !== undefined;
  });
  if (!declared) return undefined;
  try {
    return refuseHeldPath(createRequire(manifestFile).resolve(name));
  } catch (error) {
    if (error instanceof ModuleScopeError) throw error;
    return undefined;
  }
}

function manifestName(file: string): string | undefined {
  try {
    const name = readManifest(file)["name"];
    return typeof name === "string" ? name : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Omega checkout the calling module is built in: its own package is `<root>/packages/<name>` of a
 * workspace with pnpm-workspace.yaml and the `@omega/cli` and `@omega/core` packages.
 * undefined for any built or installed omega, whatever directories surround it.
 */
export function omegaCheckoutRoot(anchor: string | URL): string | undefined {
  const own = ownPackage(anchor);
  const packages = path.dirname(own.root);
  if (path.basename(packages) !== "packages") return undefined;
  const root = path.dirname(packages);
  const name = own.manifest["name"];
  if (typeof name !== "string" || !name.startsWith(HELD_SCOPE)) return undefined;
  if (!existsSync(path.join(root, "pnpm-workspace.yaml"))) return undefined;
  if (manifestName(path.join(root, "packages", "cli", "package.json")) !== "@omega/cli") return undefined;
  if (manifestName(path.join(root, "packages", "core", "package.json")) !== "@omega/core") return undefined;
  return root;
}

/** The command that runs `args` with this Node in the Omega checkout the caller is built in; refused anywhere else. */
export function checkoutNodeCommand(anchor: string | URL, args: readonly string[]): ProcessCommand & { readonly root: string } {
  const root = omegaCheckoutRoot(anchor);
  if (root === undefined) throw new ModuleScopeError("This omega is not built in an Omega checkout, so it does not run the checkout's scripts.");
  return { root, command: process.execPath, args: [...args] };
}

/** The command that runs `args` with this Node for a verified or downloaded Hub entry root; held paths are refused. */
export function hubNodeCommand(hubRoot: string, args: readonly string[]): ProcessCommand {
  refusePublicHelperInWorker("hubNodeCommand");
  if (typeof hubRoot !== "string" || hubRoot.trim().length === 0) {
    throw new ModuleScopeError("hubNodeCommand requires a non-empty Hub root directory.");
  }
  refuseHeldPath(path.resolve(hubRoot));
  return { command: process.execPath, args: [...args] };
}

/**
 * One of {@link CHECKOUT_COMMANDS}, to run with the Omega checkout the caller is built in as its working
 * directory (`root`); refused anywhere else, so no package manager ever runs in a directory a user (or a
 * stranger's files above it) supplies. Started here, by {@link spawnInCheckout} or {@link runInCheckoutSync}.
 */
export function checkoutCommand(
  anchor: string | URL, command: (typeof CHECKOUT_COMMANDS)[number], args: readonly string[]
): ProcessCommand & { readonly root: string } {
  if (!(CHECKOUT_COMMANDS as readonly string[]).includes(command)) throw new ModuleScopeError(`omega runs only ${CHECKOUT_COMMANDS.join(", ")} in its checkout, not ${command}.`);
  const root = omegaCheckoutRoot(anchor);
  if (root === undefined) throw new ModuleScopeError(`This omega is not built in an Omega checkout, so it does not run ${command} there.`);
  return { root, command, args: [...args] };
}

/** Start {@link checkoutCommand} in the checkout. */
export function spawnInCheckout(
  anchor: string | URL, command: (typeof CHECKOUT_COMMANDS)[number], args: readonly string[], options: Omit<SpawnOptions, "cwd"> = {}
): { readonly root: string; readonly child: ChildProcess } {
  refusePublicHelperInWorker("spawnInCheckout");
  const plan = checkoutCommand(anchor, command, args);
  return { root: plan.root, child: spawn(plan.command, [...plan.args], { ...options, cwd: plan.root }) };
}

/** Run {@link checkoutCommand} in the checkout and wait for it (throws on a non-zero exit, as execFileSync does). */
export function runInCheckoutSync(
  anchor: string | URL, command: (typeof CHECKOUT_COMMANDS)[number], args: readonly string[], options: Omit<ExecFileSyncOptions, "cwd"> = {}
): { readonly root: string } {
  refusePublicHelperInWorker("runInCheckoutSync");
  const plan = checkoutCommand(anchor, command, args);
  execFileSync(plan.command, [...plan.args], { ...options, cwd: plan.root });
  return { root: plan.root };
}

/**
 * The one npm command `omega update rollback` runs for a registry install: `npm i -g --prefix <prefix> <name>@<version>`,
 * as an argument list (using cmd.exe only for the Windows npm.cmd shim). `prefix` must be an absolute path, and the package spec a plain registry
 * name and exact version (no URL, path, tag or flag), so nothing a record file holds can make npm run anything else.
 * Returns npm's exit status, its stderr and a launch error code, never throwing for a failed install.
 */
export function runRegistryRollbackNpm(
  prefix: string, packageName: string, version: string, options: Omit<SpawnSyncOptions, "shell" | "cwd" | "encoding"> = {}
): { readonly status: number | null; readonly stderr: string; readonly errorCode?: string } {
  refusePublicHelperInWorker("runRegistryRollbackNpm");
  if (!path.isAbsolute(prefix) || prefix.includes("\0")) throw new ModuleScopeError("A registry rollback needs an absolute npm prefix.");
  if (!/^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u.test(packageName)) throw new ModuleScopeError("A registry rollback needs a plain package name.");
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/u.test(version)) throw new ModuleScopeError("A registry rollback needs an exact version.");
  return runGlobalNpmInstall(prefix, `${packageName}@${version}`, options);
}

/**
 * The one npm command `omega update` runs for a global registry install: `npm i -g --prefix <prefix> <name>@<tag>`,
 * as an argument list (using cmd.exe only for the Windows npm.cmd shim), with the checks {@link runRegistryRollbackNpm}
 * makes. The tag is validated like an npm dist-tag before it reaches the child process. Returns npm's exit status, its
 * stderr (empty when `options.stdio` sends it elsewhere) and a launch error code, never throwing for a failed install.
 */
export function runRegistryUpdateNpm(
  prefix: string, packageName: string,
  options: Omit<SpawnSyncOptions, "shell" | "cwd" | "encoding"> = {},
  tag = "latest",
): { readonly status: number | null; readonly stderr: string; readonly errorCode?: string } {
  refusePublicHelperInWorker("runRegistryUpdateNpm");
  if (!path.isAbsolute(prefix) || prefix.includes("\0")) throw new ModuleScopeError("A registry update needs an absolute npm prefix.");
  if (!/^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u.test(packageName)) throw new ModuleScopeError("A registry update needs a plain package name.");
  if (!/^[a-z0-9][a-z0-9._-]*$/iu.test(tag)) throw new ModuleScopeError("A registry update needs a plain npm dist-tag.");
  return runGlobalNpmInstall(prefix, `${packageName}@${tag}`, options);
}

function windowsCmdArg(arg: string): string {
  return /^[A-Za-z0-9@+=:,./\\_-]+$/u.test(arg) ? arg : `"${arg}"`;
}

function runGlobalNpmInstall(
  prefix: string, spec: string, options: Omit<SpawnSyncOptions, "shell" | "cwd" | "encoding">
): { readonly status: number | null; readonly stderr: string; readonly errorCode?: string } {
  const args = ["i", "-g", "--prefix", prefix, spec];
  const win32 = process.platform === "win32";
  // cmd expands %VAR% even inside quotes, and a quote would end the quoted prefix early.
  if (win32 && /["%]/u.test(prefix)) throw new ModuleScopeError("The npm prefix contains a character cmd.exe cannot pass safely (\" or %).");
  // npm installs a .cmd shim on Windows. Run it the way Node runs shell:true on Windows
  // (cmd /d /s /c "<line>", verbatim) so a prefix with spaces reaches npm intact; the validated
  // package spec and quoted prefix stay arguments rather than becoming shell syntax.
  const command = win32 ? `"${["npm.cmd", ...args].map(windowsCmdArg).join(" ")}"` : undefined;
  const result = spawnSync(
    win32 ? (process.env.ComSpec ?? "cmd.exe") : "npm",
    win32 ? ["/d", "/s", "/c", command!] : args,
    {
      ...options,
      shell: false,
      ...(win32 ? { windowsVerbatimArguments: true } : {}),
      encoding: "utf8",
      cwd: prefix,
    },
  );
  const code = result.error === undefined ? undefined : (result.error as NodeJS.ErrnoException).code ?? "failed";
  return { status: result.status, stderr: result.stderr ?? "", ...(code === undefined ? {} : { errorCode: code }) };
}

/**
 * Start a worker thread on source held in a string (no module file is loaded by name). Refusal-only inside the
 * protected Studio worker (ledger L07): a Studio-initiated helper thread is refused before it is created.
 */
export function startInlineWorker(source: string, options: Omit<WorkerOptions, "eval"> = {}): Worker {
  refusePublicHelperInWorker("startInlineWorker");
  return new Worker(source, { ...options, eval: true });
}

// Source literals, not project/manifest/env configuration. The CI drift test binds the
// published name to coordinates.mjs. The workspace name is never imported by this bridge.
export const PUBLISHED_CORE = "@future-agi/omega-core";
const WORKSPACE_CORE = "@omega/core";

/** Worker-private route, not a project resolver. The caller passes its OWN import.meta.resolve
 * closure after checking its native core-origin basename. That closure retains the static import's
 * parent and active Node conditions; CommonJS resolution or this module's import.meta would not.
 * Resolution alone never imports a project candidate. */
export function resolveWorkerCoreUrl(resolveFromOrigin: (specifier: string) => string): string {
  const url = resolveFromOrigin(WORKSPACE_CORE);
  if (new URL(url).protocol !== "file:") throw new ModuleScopeError("Studio could not resolve its native worker core.");
  return url;
}

/** Only core-origin's native-file path calls this with its own resolved URL. Keep the computed
 * import() HERE so the bundle load-sites post-check attributes it to the vouched loader.
 * The caller must verify the namespace's registration binding before retaining any native origin. */
export async function loadWorkerCoreNamespace(url: string): Promise<unknown> {
  // core-origin calls this while the runtime's own static graph evaluates, before the bootstrap seam opens and
  // before any user code exists; once the seam is open it is a refused public helper in the protected worker.
  refusePublicHelperInWorker("loadWorkerCoreNamespace", true);
  if (new URL(url).protocol !== "file:") throw new ModuleScopeError("Studio could not load its native worker core.");
  return import(url);
}

// What tsx's preload saw when this worker started. tsx 4.22.3 reads its tsconfig when it registers
// (dist/register-D_B8UL5H.mjs createData; dist/register-BnTWPeIB.mjs loadTsconfig, getTsconfig, findUp): the file
// TSX_TSCONFIG_PATH names, else the first tsconfig.json walking up from process.cwd(). Its loader only reads the
// environment and never changes directory. This module evaluates in the worker's static import graph after that
// preload and before any IPC handler can set or delete a variable, so later process state cannot move this view.
// Every TSX_ name counts, not only the one 4.22.3 reads: a project's tsx is any 4.x, not only the version read here.
const TSX_STARTUP: { readonly cwd: string; readonly tsxEnvironment: boolean } | undefined = (() => {
  try {
    return Object.freeze({ cwd: process.cwd(), tsxEnvironment: Object.keys(process.env).some((name) => /^TSX_/i.test(name)) });
  } catch { return undefined; }
})();

// tsx remaps a bare specifier through tsconfig compilerOptions.paths/baseUrl (dist/register-D_B8UL5H.mjs
// resolveTsPaths); allowJs can also remap this module's file-URL import from .js/.mjs to a TypeScript sibling. The
// verified resolver adds no export condition (it passes Node's context through) and otherwise defers to Node. An entry's
// own core specifier resolves to the target this module computes only while no TSX_ variable was set at startup and
// EVERY ancestor tsconfig.json of both the startup cwd and the entry, through the filesystem root, is absent or a strict
// JSON object whose text names none of paths, baseUrl, allowJs or extends and has no backslash (an escape could spell one;
// the text decides, not a parser). Do not stop at a clean nearer config: per-file discovery can skip it for a higher one.
// An extends chain is refused, never followed; unreadable, non-regular or invalid JSON configs also refuse.
// A tsx-namespace query propagates to child resolutions, so those distinct core instances remain outside honest-specifier coverage.
function tsxKeepsCoreSpecifiers(entry: string): boolean {
  if (TSX_STARTUP === undefined || TSX_STARTUP.tsxEnvironment) return false;
  return [TSX_STARTUP.cwd, path.dirname(entry)].every((from) => {
    for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
      const config = path.join(dir, "tsconfig.json");
      if (lstatSync(config, { throwIfNoEntry: false }) !== undefined) {
        // tsx stats through a link; a dangling one throws here rather than being skipped.
        if (!statSync(config).isFile()) return false;
        const text = readFileSync(config, "utf8");
        if (/\\|paths|baseurl|allowjs|extends/i.test(text)) return false;
        const parsed: unknown = JSON.parse(text);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
      }
      if (path.dirname(dir) === dir) return true;
    }
  });
}

// Studio's own TypeScript loader, as worker/typescript.ts starts it: execArgv ["--import", U], U the file URL of the tsx
// the project declares, resolved from the project by resolveProjectDependency. The worker recomputes U from the
// admitted root with that same function: the startup only names a loader, it never permits one. A different U (another
// tsx copy, or a root that resolves another tsx) is refused, and so is a tsx that could remap the core specifier.
function studioTsxLoader(root: string, entry: string, loader: string | undefined): boolean {
  if (loader === undefined) return false;
  const tsx = resolveProjectDependency(path.join(root, "package.json"), "tsx");
  return tsx !== undefined && loader === pathToFileURL(tsx).href && tsxKeepsCoreSpecifiers(entry);
}

// Use the parent's actual fork inputs, not mutable post-preload/manifest process state. C3-B:
// admission-time only, in a quiescent local developer workspace. A concurrent writer can change
// selection between check and load; this check does not prevent it. The one preload admitted is
// Studio's own tsx pair (studioTsxLoader), judged with TSX_STARTUP and the tsconfig files as they are now.
function projectCoreNativeLaunch(startup: StudioWorkerStartup | undefined, root: string, entry: string): ReadonlySet<string> | undefined {
  try {
    if (startup === undefined || !Array.isArray(startup.execArgv) ||
        !startup.execArgv.every((arg) => typeof arg === "string") || typeof startup.nodeOptions !== "string" ||
        (startup.preserveSymlinks !== "" && startup.preserveSymlinks !== "0") ||
        (startup.preserveSymlinksMain !== "" && startup.preserveSymlinksMain !== "0")) return undefined;
    // Quoted/escaped options and unknown flags (including every other preload/loader and preservation
    // mode) remain unsupported. Do not remove them to manufacture an identity match.
    if (/["'\\\t\r\n]/.test(startup.nodeOptions)) return undefined;
    const conditions = new Set(["node", "import", "node-addons", "module-sync"]);
    let studioLoader = false;
    for (const args of [startup.nodeOptions.split(" ").filter((arg) => arg !== ""), startup.execArgv]) {
      for (let index = 0; index < args.length; index++) {
        const arg = args[index]!;
        let condition: string | undefined;
        // Only in the fork's argv, where spawn.ts puts it, and only once: a user's --import of the same loader
        // (NODE_OPTIONS, or a second pair carried from the parent's own flags) is not Studio's. --import=U is one token
        // and falls through to the refusal below.
        if (arg === "--import" && args === startup.execArgv) {
          if (studioLoader || !studioTsxLoader(root, entry, args[++index])) return undefined;
          studioLoader = true;
          continue;
        }
        if (arg === "--conditions" || arg === "-C") condition = args[++index];
        else if (arg.startsWith("--conditions=")) condition = arg.slice("--conditions=".length);
        else if (arg.startsWith("-C=")) condition = arg.slice(3);
        // The parent and G1 share one neutral-option table, including Node's source restrictions.
        else if (resolutionNeutralStartupToken(arg, args !== startup.execArgv)) continue;
        else return undefined;
        if (condition === undefined || condition === "" || condition.startsWith("-")) return undefined;
        // Node adds repeated conditions; commas are literal characters, not a list separator.
        conditions.add(condition);
      }
    }
    return conditions;
  } catch { return undefined; }
}

// Bridge export targets only; both paths have already been canonicalized. Two-dot-prefixed
// filenames are not parent segments. Leave the shared inside helper's other boundaries unchanged.
function insideProjectCoreTarget(packageRoot: string, resolved: string): boolean {
  const relative = path.relative(packageRoot, resolved);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

// Never normalize away an intermediate location in a link. Only the shortest relative spelling
// (or its exact absolute spelling) is supported; out/../back and case aliases are not evidence.
function projectCoreLinkTarget(link: string): string {
  const raw = readlinkSync(link);
  const target = path.resolve(path.dirname(link), raw);
  if (raw !== target && raw !== path.relative(path.dirname(link), target)) throw new Error();
  return target;
}

// Component-by-component traversal, with bounded links wholly inside one admitted boundary.
// Directory entry spelling is checked as well as realpath so a case-insensitive volume does not
// turn a case-variant coordinate into the exact published coordinate. Never leave and re-enter.
function projectCorePath(root: string, target: string, allowLinks: boolean): string {
  if (!insideProjectCoreTarget(root, target)) throw new Error();
  let pending = path.relative(root, target).split(path.sep).filter(Boolean);
  let cursor = root;
  const links = new Set<string>();
  while (pending.length > 0) {
    const part = pending.shift()!;
    if (part === "." || part === ".." || !readdirSync(cursor).includes(part)) throw new Error();
    const next = path.join(cursor, part);
    const stat = lstatSync(next);
    if (stat.isSymbolicLink()) {
      if (!allowLinks || links.has(next) || links.size >= 32) throw new Error();
      links.add(next);
      const destination = projectCoreLinkTarget(next);
      if (!insideProjectCoreTarget(root, destination)) throw new Error();
      pending = [...path.relative(root, destination).split(path.sep).filter(Boolean), ...pending];
      cursor = root;
    } else {
      if (pending.length > 0 && !stat.isDirectory()) throw new Error();
      cursor = next;
    }
  }
  if (realpathSync(cursor) !== cursor) throw new Error();
  return cursor;
}

// The first selected slot only, inside the admitted project. An unsafe nearer node_modules or
// scope is a refusal, never a reason to search a different hoisted copy. Above-project hoisting
// has no grant here (resolveProjectDependency's separate general contract is unchanged).
function projectCoreSlot(root: string, file: string, name: typeof PUBLISHED_CORE | typeof WORKSPACE_CORE): string | undefined {
  let dir = path.dirname(file);
  for (;;) {
    if (!insideProjectCoreTarget(root, dir)) throw new Error();
    if (path.basename(dir) !== "node_modules") {
      const modules = path.join(dir, "node_modules");
      if (lstatSync(modules, { throwIfNoEntry: false }) !== undefined) {
        projectCorePath(root, modules, false);
        if (!lstatSync(modules).isDirectory()) throw new Error();
        const scope = path.join(modules, name.split("/")[0]!);
        if (lstatSync(scope, { throwIfNoEntry: false }) !== undefined) {
          projectCorePath(modules, scope, false);
          if (!lstatSync(scope).isDirectory()) throw new Error();
          const slot = path.join(modules, name);
          if (lstatSync(slot, { throwIfNoEntry: false }) !== undefined) {
            if (!readdirSync(scope).includes(path.basename(slot))) throw new Error();
            return slot;
          }
        }
      }
    }
    if (dir === root) return undefined;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error();
    dir = parent;
  }
}

function publishedProjectCore(root: string, slot: string): { readonly root: string; readonly version?: string } {
  if (!lstatSync(slot).isSymbolicLink()) {
    const resolved = projectCorePath(root, slot, false);
    if (!lstatSync(resolved).isDirectory()) throw new Error();
    return { root: resolved };
  }
  const modules = path.dirname(path.dirname(slot));
  const store = projectCorePath(modules, path.join(modules, ".pnpm"), false);
  if (!lstatSync(store).isDirectory()) throw new Error();
  const destination = projectCoreLinkTarget(slot);
  if (!insideProjectCoreTarget(root, destination) || !insideProjectCoreTarget(store, destination)) throw new Error();
  const parts = path.relative(store, destination).split(path.sep);
  if (parts.length !== 4 || parts[1] !== "node_modules" || parts.slice(2).join("/") !== PUBLISHED_CORE) throw new Error();
  // Parse name, version and peer suffix separately; equality, not a .pnpm substring, is authority.
  // Q3 admits only the empty peer suffix. A guessed/truncated nonempty peer suffix would
  // admit another coordinate and is deliberately refused.
  const coordinate = /^(@[^+@()]+\+[^@()]+)@([^()]+)(\(.*\))?$/.exec(parts[0]!);
  const version = coordinate?.[2];
  if (coordinate?.[1] !== PUBLISHED_CORE.replace("/", "+") || coordinate[3] !== undefined ||
      version === undefined || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(version)) throw new Error();
  if (parts[0] !== `${PUBLISHED_CORE.replace("/", "+")}@${version}`) throw new Error();
  // Exactly one slot-to-store link. Any intermediate symlink, even one re-entering the store,
  // is outside this Q3 grammar. Both resolved identities must still be under the project root.
  const resolved = projectCorePath(store, destination, false);
  if (!lstatSync(resolved).isDirectory() || realpathSync(slot) !== resolved ||
      !insideProjectCoreTarget(root, realpathSync(store))) throw new Error();
  return { root: resolved, version };
}

// The same supported export/condition selection for A and B. Returning no target preserves
// published missing/older-core skips; B requires a selected target and cannot use that skip.
function projectCoreRootExport(packageRoot: string, launch: ReadonlySet<string> | undefined, version?: string): string | undefined {
  const manifestFile = projectCorePath(packageRoot, path.join(packageRoot, "package.json"), true);
  if (!lstatSync(manifestFile).isFile()) throw new Error();
  const manifest: unknown = JSON.parse(readFileSync(manifestFile, "utf8"));
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error();
  const record = manifest as Record<string, unknown>;
  if (version !== undefined && record["version"] !== version) throw new Error();
  const exports = record["exports"];
  if (exports !== undefined && typeof exports !== "string" &&
      (exports === null || typeof exports !== "object" || Array.isArray(exports))) throw new Error();
  const map = typeof exports === "object" && exports !== null ? exports as Record<string, unknown> : undefined;
  const keys = map === undefined ? [] : Object.keys(map);
  const subpaths = keys.filter((key) => key.startsWith("."));
  if (subpaths.length > 0 && subpaths.length !== keys.length) throw new Error();
  // No subpath keys means root condition-object sugar, not a missing legacy root. Preserve
  // insertion order by validating the original object through the same path as { ".": entry }.
  const entry = typeof exports === "string" ? exports : subpaths.length > 0 ? map?.["."] : map;
  // Manifest-name aliases retain coordinate authority. Missing/main-only roots are visible
  // skips, not permission to try another published instance outside the selected slot.
  if (entry === undefined) return undefined;
  if (entry === null || (typeof entry !== "string" && typeof entry !== "object") || Array.isArray(entry)) throw new Error();
  const target = typeof entry === "string" ? entry : (entry as Record<string, unknown>)["import"];
  // Empty/default-only/nested unsupported conditional roots cannot masquerade as old cores.
  // The string check below also refuses a missing import target, before any legacy skip.
  if (typeof target !== "string" || !target.startsWith("./") || /[\\%?#]/.test(target)) throw new Error();
  if (target.slice(2).split("/").some((part) => part === ".." || part === "." || part.toLowerCase() === "node_modules" || part === "")) throw new Error();
  if (typeof entry !== "string") {
    if (launch === undefined || Object.keys(entry).some((condition) => /^(?:0|[1-9]\d*)$/.test(condition))) throw new Error();
    // Node visits object properties in insertion order, not --conditions order. Active
    // types is executable, not a declaration-only exception. Keep the older conservative
    // refusal for differing earlier non-types branches, even when currently inactive.
    let selectedTarget: unknown;
    for (const [condition, value] of Object.entries(entry)) {
      if (condition === "import") { selectedTarget = target; break; }
      if (condition === "types" && !launch.has("types")) continue;
      if (value !== target) throw new Error();
      if (condition === "default" || launch.has(condition)) { selectedTarget = value; break; }
    }
    if (selectedTarget !== target) throw new Error();
  }
  const resolved = projectCorePath(packageRoot, path.join(packageRoot, target), true);
  if (!insideProjectCoreTarget(packageRoot, resolved) || !lstatSync(resolved).isFile()) throw new Error();
  // Preserve safe legacy string-root skips AFTER safety checks, not as an escape hatch.
  return typeof entry === "string" ? undefined : pathToFileURL(resolved).href;
}

// Internal, entry-admitted routes: A imports its confined published instance; B returns only
// the retained already-registered native worker namespace. No origin is accepted over IPC.
// Public entry point: refused inside the protected worker (the worker uses the capability route below).
export async function importProjectDependency(
  fromEntryUrl: string, startup?: StudioWorkerStartup, workerCore?: RegisteredWorkerCore
): Promise<readonly Readonly<Record<string, unknown>>[]> {
  refusePublicHelperInWorker("importProjectDependency");
  return projectDependencyNamespaces(fromEntryUrl, startup, workerCore);
}

/** Worker-private project-core route: the same unchanged G1 checks, only with this worker's bootstrap capability.
 * The optional status distinguishes an absent project copy from a selected legacy copy we must not import.
 */
export async function importProjectDependencyWithAuthority(
  capability: BootstrapCapability, fromEntryUrl: string, startup?: StudioWorkerStartup, workerCore?: RegisteredWorkerCore,
  status?: { skippedProjectCore: boolean }
): Promise<readonly Readonly<Record<string, unknown>>[]> {
  requireBootstrapCapability(capability);
  return projectDependencyNamespaces(fromEntryUrl, startup, workerCore, status);
}

async function projectDependencyNamespaces(
  fromEntryUrl: string, startup?: StudioWorkerStartup, workerCore?: RegisteredWorkerCore,
  status?: { skippedProjectCore: boolean }
): Promise<readonly Readonly<Record<string, unknown>>[]> {
  try {
    const url = new URL(fromEntryUrl);
    if (url.protocol !== "file:" || url.host !== "" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") throw new Error();
    const file = realpathSync(fileURLToPath(url));
    const root = admittedProjectCoreRoot(pathToFileURL(file).href);
    if (root === undefined || !inside(root, file) || !lstatSync(file).isFile()) throw new Error();
    // After admission: Studio's tsx pair is recomputed from this root and entry. Never throws; undefined refuses
    // wherever a launch is needed (a conditional root export, a workspace link), exactly as before.
    const launch = projectCoreNativeLaunch(startup, root, file);
    const namespaces = new Set<Readonly<Record<string, unknown>>>();
    const slot = projectCoreSlot(root, file, PUBLISHED_CORE);
    let publishedUrl: string | undefined;
    let publishedAliasMatched = false;
    if (slot !== undefined) {
      if (lstatSync(slot).isSymbolicLink() && launch !== undefined && workerCore !== undefined &&
          workerCore.origin.mode === "native-esm" && workerCore.namespace !== undefined) {
        const destination = projectCoreLinkTarget(slot);
        if (insideProjectCoreTarget(root, destination)) {
          let candidateRoot: string | undefined;
          try { candidateRoot = projectCorePath(root, destination, false); } catch { candidateRoot = undefined; }
          if (candidateRoot !== undefined && lstatSync(candidateRoot, { throwIfNoEntry: false })?.isDirectory() && realpathSync(slot) === candidateRoot) {
            const manifestFile = projectCorePath(candidateRoot, path.join(candidateRoot, "package.json"), false);
            const manifest: unknown = JSON.parse(readFileSync(manifestFile, "utf8"));
            if (manifest !== null && typeof manifest === "object" && !Array.isArray(manifest) &&
                Object.hasOwn(manifest, "name") && (manifest as Record<string, unknown>)["name"] === WORKSPACE_CORE &&
                projectCoreRootExport(candidateRoot, launch) === workerCore.origin.url) {
              namespaces.add(workerCore.namespace);
              publishedAliasMatched = true;
            }
          }
        }
      }
      if (!publishedAliasMatched) {
        const selected = publishedProjectCore(root, slot);
        publishedUrl = projectCoreRootExport(selected.root, launch, selected.version);
      }
    }
    // Validate both fixed coordinates before importing A: a co-installed published instance
    // cannot bypass B's native-origin requirement or cause effects before a B refusal.
    // Ignore unrelated non-link internal copies. A genuine workspace link is not a new import
    // permit: it can only reuse the worker's retained registered instance under native semantics.
    const workspace = projectCoreSlot(root, file, WORKSPACE_CORE);
    if (workspace !== undefined && lstatSync(workspace).isSymbolicLink()) {
      if (launch === undefined || workerCore === undefined || workerCore.origin.mode !== "native-esm" ||
          workerCore.namespace === undefined) throw new Error();
      const destination = projectCoreLinkTarget(workspace);
      // One slot link to a canonical directory. Reject intermediate links, loops, case aliases
      // and leave/re-enter spellings before reading the candidate manifest. The target may be
      // outside the project only because the final identity must equal the trusted native URL.
      const packageRoot = projectCorePath(path.parse(destination).root, destination, false);
      if (!lstatSync(packageRoot).isDirectory() || realpathSync(workspace) !== packageRoot) throw new Error();
      const resolvedUrl = projectCoreRootExport(packageRoot, launch);
      if (resolvedUrl === undefined || resolvedUrl !== workerCore.origin.url) throw new Error();
      // No import, namespace probing or duplicate registration on this path. worker-main seeded
      // its deduplication set with this same namespace before the first project entry evaluates.
      namespaces.add(workerCore.namespace);
    }
    if (publishedUrl !== undefined) {
      // A is independent of the worker core; the caller registers this exact namespace in
      // its awaited all-entries barrier before entry/companion evaluation. The set also
      // deduplicates an A namespace that is already the retained B namespace.
      namespaces.add(await import(publishedUrl) as Readonly<Record<string, unknown>>);
    }
    // Report only after all checks/imports succeed; a refused copy is never a legacy warning.
    if (status !== undefined) status.skippedProjectCore = slot !== undefined && !publishedAliasMatched && publishedUrl === undefined;
    return [...namespaces];
  } catch {
    throw new ModuleScopeError("Studio refused this project's own Omega core (the @omega/core or @future-agi/omega-core in the project's node_modules). Studio loads that copy only when it can confirm it is the Omega core this omega serve or omega dev runs, or a published copy that passes Studio's checks, and it could not confirm either here (or could not check the project's node_modules safely). Serve the project with the omega that created it, or remove the project's node_modules copy of the core.");
  }
}
