/**
 * Filesystem side of the plugin registry: load a plugin from a directory, digest its files, and
 * read/write `<omega home>/plugins.json`.
 *
 * Kept separate from `plugin-command.ts` so the CLI verbs stay presentation-only and every other
 * surface (the chat runtime's startup resolution) reads plugins through THIS one path — there is no
 * second place that decides what "installed" means.
 */

import { createHash } from "node:crypto";
import { randomBytes } from "node:crypto";
import {
  closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, renameSync, rmSync, statSync, writeFileSync
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  EMPTY_OMEGA_PLUGIN_REGISTRY,
  OMEGA_PLUGIN_MANIFEST_FILE,
  OMEGA_PLUGIN_REGISTRY_FILE,
  OMEGA_PLUGIN_REGISTRY_PROTOCOL,
  omegaPluginIntegrity,
  parseOmegaPluginManifest,
  parseOmegaPluginRegistry,
  resolveOmegaPluginPlaceholders,
  type InstalledOmegaPlugin,
  type OmegaPluginDependencyDigest,
  type OmegaPluginFileDigest,
  type OmegaPluginIntegrity,
  type OmegaPluginIntegrityCheck,
  type OmegaPluginManifest,
  type OmegaPluginManifestParse,
  type OmegaPluginRegistry,
  withFileLock
} from "@omega/core";

import { connectHomeDir } from "./connect/store.js";
import { adaptExternalPlugin, readExternalPluginSource } from "./plugin-import.js";

/**
 * Directories the file walk never enters. `dist/` and `build/` ARE walked: a server built there is the
 * code that runs. `node_modules` has its own walk (walkPluginDependencies): the installed dependency
 * set is part of the fingerprint, and a file a server's command or args names is digested as a file too.
 */
const SKIPPED_DIRS = new Set(["node_modules", ".git", ".hg", ".svn", ".omega"]);
/** The first walk, which also skipped build output. Records without `integrity.walk` were made with it. */
const LEGACY_SKIPPED_DIRS = new Set([...SKIPPED_DIRS, "dist", "build"]);
/** Integrity walk caps — a plugin that blows past them is rejected rather than silently half-digested. */
export const OMEGA_PLUGIN_MAX_FILES = 512;
export const OMEGA_PLUGIN_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Caps of the dependency walk. Past any of them the plugin is refused (OmegaPluginDependencyLimitError):
 * a fingerprint never covers part of a tree. `depth` counts nested `node_modules` levels.
 */
export interface OmegaPluginDependencyLimits {
  readonly packages: number;
  readonly files: number;
  readonly bytes: number;
  readonly depth: number;
}

export const OMEGA_PLUGIN_DEPENDENCY_LIMITS: OmegaPluginDependencyLimits = Object.freeze({
  packages: 2_000,
  files: 20_000,
  bytes: 256 * 1024 * 1024,
  depth: 12
});

/** A plugin's `node_modules` is larger (or deeper) than the dependency walk takes: nothing is fingerprinted. */
export class OmegaPluginDependencyLimitError extends Error {
  readonly limit: keyof OmegaPluginDependencyLimits;
  readonly max: number;
  constructor(limit: keyof OmegaPluginDependencyLimits, max: number) {
    const what = limit === "packages" ? `more than ${max} installed packages`
      : limit === "files" ? `more than ${max} files in installed packages`
        : limit === "bytes" ? `installed packages over ${max} bytes`
          : `node_modules nested more than ${max} levels deep`;
    super(`plugin has ${what} under node_modules; refusing to fingerprint part of it`);
    this.name = "OmegaPluginDependencyLimitError";
    this.limit = limit;
    this.max = max;
  }
}

export type PluginLoadResult =
  | { readonly ok: true; readonly manifest: OmegaPluginManifest; readonly integrity: OmegaPluginIntegrity }
  | { readonly ok: false; readonly errors: readonly string[]; readonly error?: OmegaPluginDependencyLimitError };

/** Options for reading a plugin: the dependency walk's caps (defaults OMEGA_PLUGIN_DEPENDENCY_LIMITS). */
export interface PluginLoadOptions {
  readonly dependencyLimits?: Partial<OmegaPluginDependencyLimits>;
}

/** Absolute path of the installed-plugin registry (honours `OMEGA_HOME` through `connectHomeDir`). */
export function pluginRegistryPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), OMEGA_PLUGIN_REGISTRY_FILE);
}

/** The running CLI version, used for `engines.omega`. Falls back to a dev marker off a package tree. */
export function omegaCliVersion(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of [path.join(here, "..", "package.json"), path.join(here, "package.json")]) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.length > 0) return parsed.version;
    } catch {
      // try the next candidate
    }
  }
  return "0.0.0-dev";
}

function walkPluginFiles(
  root: string,
  skipped: ReadonlySet<string> = SKIPPED_DIRS
): { readonly files: OmegaPluginFileDigest[]; readonly moduleDirs: string[]; readonly error?: string } {
  const files: OmegaPluginFileDigest[] = [];
  // Every `node_modules` the walk skips, at any depth (`dist/node_modules` too): the dependency walk takes them.
  const moduleDirs: string[] = [];
  let totalBytes = 0;
  const stack: string[] = [root];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries: readonly string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry);
      let info;
      try {
        info = statSync(abs);
      } catch {
        continue;
      }
      if (info.isDirectory()) {
        if (!skipped.has(entry)) stack.push(abs);
        else if (entry === "node_modules") moduleDirs.push(abs);
        continue;
      }
      if (!info.isFile()) continue;
      if (files.length >= OMEGA_PLUGIN_MAX_FILES) {
        return { files, moduleDirs, error: `plugin contains more than ${OMEGA_PLUGIN_MAX_FILES} files; refusing to install` };
      }
      totalBytes += info.size;
      if (totalBytes > OMEGA_PLUGIN_MAX_BYTES) {
        return { files, moduleDirs, error: `plugin exceeds ${OMEGA_PLUGIN_MAX_BYTES} bytes; refusing to install` };
      }
      const digest = digestFile(root, abs, info.size);
      if (digest !== undefined) files.push(digest);
    }
  }
  return { files, moduleDirs };
}

function digestFile(root: string, abs: string, size: number): OmegaPluginFileDigest | undefined {
  let bytes: Buffer;
  try {
    bytes = readFileSync(abs);
  } catch {
    return undefined;
  }
  return {
    path: path.relative(root, abs).split(path.sep).join("/"),
    bytes: size,
    sha256: createHash("sha256").update(bytes).digest("hex")
  };
}

/**
 * Tool state inside a `node_modules` directory, not package code: it changes on every install (pnpm's
 * `.modules.yaml` records when it pruned) without changing what runs, so it is not fingerprinted.
 */
const DEPENDENCY_STATE_ENTRIES = new Set([
  ".cache", ".modules.yaml", ".package-lock.json", ".yarn-state.yml", ".yarn-integrity", ".pnpm-workspace-state.json", ".pnpm-workspace-state-v1.json"
]);

/**
 * The plugin's installed dependency set. Every entry of each `node_modules` directory is one line
 * (an `@scope/` directory holds packages; a dot-directory such as pnpm's `.pnpm` store or `.bin` is
 * walked like a package, so the files a pnpm link points at are hashed where they sit): its path, its
 * `package.json` name and version, and a sha256 over every file inside it (path, size, content), its
 * own nested `node_modules` walked the same way, one level deeper. Only DEPENDENCY_STATE_ENTRIES are
 * left out. Nothing is followed through a symbolic link: a link (a package, a file, or a
 * `node_modules` itself) is recorded by its target text, and no file outside the plugin is read.
 * `moduleDirs` are the `node_modules` directories the file walk found and skipped (default: the one at
 * the plugin's root). The installed files are hashed rather than a lockfile's integrity hashes because a
 * lockfile says what was meant to be installed, not what is on disk; a lockfile at the plugin's root is
 * a plugin file and is digested by the file walk. Throws OmegaPluginDependencyLimitError past a cap
 * (directories and links count as files). A plugin without `node_modules` has zero packages.
 */
export function walkPluginDependencies(
  root: string,
  limits: OmegaPluginDependencyLimits = OMEGA_PLUGIN_DEPENDENCY_LIMITS,
  moduleDirs?: readonly string[]
): OmegaPluginDependencyDigest {
  const lines: string[] = [];
  const count = { packages: 0, files: 0, bytes: 0 };
  const rootAbs = path.resolve(root);
  const rel = (abs: string) => path.relative(rootAbs, abs).split(path.sep).join("/");
  const entry = () => {
    count.files += 1;
    if (count.files > limits.files) throw new OmegaPluginDependencyLimitError("files", limits.files);
  };
  const linkLine = (abs: string): string => {
    let target = "";
    try { target = readlinkSync(abs); } catch { /* an unreadable link is recorded with no target */ }
    return `${rel(abs)}\u0000link\u0000${target}`;
  };
  const packageDirs = (modules: string): string[] => {
    const found: string[] = [];
    for (const name of sortedEntries(modules)) {
      if (DEPENDENCY_STATE_ENTRIES.has(name)) continue;
      const abs = path.join(modules, name);
      if (name.startsWith("@") && isPlainDirectory(abs)) {
        for (const scoped of sortedEntries(abs)) found.push(path.join(abs, scoped));
      } else found.push(abs);
    }
    return found;
  };
  const visitModules = (modules: string, depth: number): void => {
    let info;
    try { info = lstatSync(modules); } catch { return; }
    if (info.isSymbolicLink()) { lines.push(linkLine(modules)); return; }
    if (!info.isDirectory()) { lines.push(`${rel(modules)}\u0000not-a-directory\u0000${info.size}`); return; }
    if (depth > limits.depth) throw new OmegaPluginDependencyLimitError("depth", limits.depth);
    for (const dir of packageDirs(modules)) {
      count.packages += 1;
      if (count.packages > limits.packages) throw new OmegaPluginDependencyLimitError("packages", limits.packages);
      let dirInfo;
      try { dirInfo = lstatSync(dir); } catch { continue; }
      if (dirInfo.isSymbolicLink()) { lines.push(linkLine(dir)); continue; }
      if (!dirInfo.isDirectory()) {
        entry();
        lines.push(`${rel(dir)}\u0000file\u0000${hashFile(dir, dirInfo.size)}`);
        continue;
      }
      const files: string[] = [];
      const nested: string[] = [];
      const stack: string[] = [dir];
      while (stack.length > 0) {
        const current = stack.pop() as string;
        for (const name of sortedEntries(current)) {
          const abs = path.join(current, name);
          let entryInfo;
          try { entryInfo = lstatSync(abs); } catch { continue; }
          entry();
          if (entryInfo.isSymbolicLink()) { files.push(linkLine(abs)); continue; }
          if (entryInfo.isDirectory()) {
            if (name === "node_modules") nested.push(abs);
            else stack.push(abs);
            continue;
          }
          if (!entryInfo.isFile()) continue;
          files.push(`${rel(abs)}\u0000${hashFile(abs, entryInfo.size)}`);
        }
      }
      files.sort();
      const { name, version } = packageIdentity(dir);
      lines.push(`${rel(dir)}\u0000${name}@${version}\u0000${createHash("sha256").update(files.join("\n")).digest("hex")}`);
      for (const modules of nested.sort()) visitModules(modules, depth + 1);
    }
  };
  // A file's size and sha256, read through one descriptor and never past the byte cap (a file that
  // grows after it was listed is refused, not read whole).
  const hashFile = (abs: string, listed: number): string => {
    let fd: number;
    try { fd = openSync(abs, "r"); } catch { return "unreadable"; }
    try {
      const size = fstatSync(fd).size;
      count.bytes += Math.max(size, listed);
      if (count.bytes > limits.bytes) throw new OmegaPluginDependencyLimitError("bytes", limits.bytes);
      const hash = createHash("sha256");
      const chunk = Buffer.alloc(Math.min(Math.max(size, 1), 1024 * 1024));
      let read = 0;
      for (;;) {
        const n = readSync(fd, chunk, 0, chunk.length, null);
        if (n === 0) break;
        read += n;
        if (read > size) throw new OmegaPluginDependencyLimitError("bytes", limits.bytes);
        hash.update(chunk.subarray(0, n));
      }
      return `${read}\u0000${hash.digest("hex")}`;
    } finally {
      closeSync(fd);
    }
  };
  const starts = moduleDirs === undefined ? [path.join(rootAbs, "node_modules")] : [...moduleDirs].map((dir) => path.resolve(dir)).sort();
  for (const modules of starts) visitModules(modules, 1);
  lines.sort();
  return { packages: count.packages, files: count.files, sha256: createHash("sha256").update(lines.join("\n")).digest("hex") };
}

/** A directory's entries in a stable order (code-unit order, as the lines are sorted); none when it cannot be read. */
function sortedEntries(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** A real directory, not a symbolic link to one. */
function isPlainDirectory(abs: string): boolean {
  try {
    return lstatSync(abs).isDirectory();
  } catch {
    return false;
  }
}

/** A package's `package.json` name and version, as own string fields; `?` for either when it has none. */
function packageIdentity(dir: string): { readonly name: string; readonly version: string } {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { name: "?", version: "?" };
    const name = Object.hasOwn(parsed, "name") ? (parsed as Record<string, unknown>)["name"] : undefined;
    const version = Object.hasOwn(parsed, "version") ? (parsed as Record<string, unknown>)["version"] : undefined;
    return { name: typeof name === "string" ? name : "?", version: typeof version === "string" ? version : "?" };
  } catch {
    return { name: "?", version: "?" };
  }
}

/**
 * Files inside the plugin that a contributed server's `command` or `args` names, such as
 * `node_modules/acme-server/index.js`: digested even where the walk does not go.
 */
function serverEntryFiles(root: string, manifest: OmegaPluginManifest, seen: ReadonlySet<string>): OmegaPluginFileDigest[] {
  const entries: OmegaPluginFileDigest[] = [];
  const rootAbs = path.resolve(root);
  for (const server of manifest.contributes.mcpServers) {
    for (const value of [server.command, ...(server.args ?? [])]) {
      if (value === undefined || value.startsWith("-")) continue;
      const abs = path.resolve(rootAbs, resolveOmegaPluginPlaceholders(value, { pluginRoot: rootAbs, config: {} }));
      const rel = path.relative(rootAbs, abs);
      if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) continue;
      const key = rel.split(path.sep).join("/");
      if (seen.has(key) || entries.some((entry) => entry.path === key)) continue;
      let info;
      try {
        info = statSync(abs);
      } catch {
        continue;
      }
      if (!info.isFile()) continue;
      const digest = digestFile(rootAbs, abs, info.size);
      if (digest !== undefined) entries.push(digest);
    }
  }
  return entries;
}

/**
 * Read + validate a plugin directory. Fail-closed: a manifest that does not parse, or a tree that
 * exceeds the walk caps, yields errors and NOTHING is installed.
 */
export function loadPluginFromDirectory(root: string, options: PluginLoadOptions = {}): PluginLoadResult {
  return loadPlugin(root, false, false, true, options);
}

/**
 * Recompute a plugin's integrity from disk so `verify` can compare it to what install recorded. With
 * `legacyWalk`, it digests the tree as the first walk did (no `dist/`, `build/` or server entries), to
 * check a record made before `walk: 2`; only that walk runs, so a build output larger than the new
 * walk's caps does not make a still-matching legacy plugin unreadable.
 */
export function recomputePluginIntegrity(
  root: string,
  options: { readonly legacyWalk?: boolean; readonly legacyDigest?: boolean; readonly withoutDependencies?: boolean } = {}
): PluginLoadResult {
  return loadPlugin(root, options.legacyWalk === true, options.legacyDigest === true, options.withoutDependencies !== true);
}

function readPluginManifest(root: string): OmegaPluginManifestParse {
  const manifestPath = path.join(root, OMEGA_PLUGIN_MANIFEST_FILE);
  if (existsSync(manifestPath)) {
    try {
      return parseOmegaPluginManifest(JSON.parse(readFileSync(manifestPath, "utf8")));
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return { ok: false, errors: [`cannot read ${manifestPath}: ${reason}`] };
    }
  }
  const external = readExternalPluginSource(root);
  if (external !== undefined) return adaptExternalPlugin(root, external);
  return {
    ok: false,
    errors: [`cannot read ${manifestPath}: no omega.plugin.json or supported Claude Code, Codex or Gemini CLI manifest was found`]
  };
}

function loadPlugin(root: string, legacyWalk: boolean, legacyDigest = false, withDependencies = true, options: PluginLoadOptions = {}): PluginLoadResult {
  const parsed = readPluginManifest(root);
  if (!parsed.ok) return { ok: false, errors: parsed.errors };

  const walked = walkPluginFiles(root, legacyWalk ? LEGACY_SKIPPED_DIRS : SKIPPED_DIRS);
  if (walked.error !== undefined) return { ok: false, errors: [walked.error] };

  // A stdio command that points INSIDE the plugin must actually exist — otherwise the failure only
  // shows up as a mysterious dead MCP server at the next chat startup.
  const missing: string[] = [];
  for (const server of parsed.manifest.contributes.mcpServers) {
    const command = server.command;
    if (command === undefined) continue;
    if (!command.includes("/")) continue;
    const abs = path.resolve(root, command);
    try {
      if (!statSync(abs).isFile()) missing.push(command);
    } catch {
      missing.push(command);
    }
  }
  if (missing.length > 0) {
    return { ok: false, errors: missing.map((c) => `contributes.mcpServers command "${c}" does not exist in the plugin`)};
  }

  if (legacyWalk) return { ok: true, manifest: parsed.manifest, integrity: omegaPluginIntegrity(parsed.manifest, walked.files, { legacyDigest }) };
  const files = [...walked.files, ...serverEntryFiles(root, parsed.manifest, new Set(walked.files.map((f) => f.path)))];
  if (!withDependencies) {
    return { ok: true, manifest: parsed.manifest, integrity: { ...omegaPluginIntegrity(parsed.manifest, files, { legacyDigest }), walk: 2 } };
  }
  const given = Object.hasOwn(options, "dependencyLimits") ? options.dependencyLimits ?? {} : {};
  const limits: OmegaPluginDependencyLimits = { ...OMEGA_PLUGIN_DEPENDENCY_LIMITS, ...given };
  let dependencies: OmegaPluginDependencyDigest;
  try {
    dependencies = walkPluginDependencies(root, limits, walked.moduleDirs);
  } catch (error) {
    if (error instanceof OmegaPluginDependencyLimitError) return { ok: false, errors: [error.message], error };
    throw error;
  }
  return { ok: true, manifest: parsed.manifest, integrity: { ...omegaPluginIntegrity(parsed.manifest, files, { legacyDigest, dependencies }), walk: 2 } };
}

/** A record made by the first walk, which left `dist/` and `build/` out of the fingerprint. */
export function isLegacyPluginIntegrity(plugin: InstalledOmegaPlugin): boolean {
  return plugin.integrity.walk !== 2;
}

/** A record made before installed dependencies were fingerprinted; it verifies without them until re-recorded. */
export function isLegacyDependencyRecord(plugin: InstalledOmegaPlugin): boolean {
  return !Object.hasOwn(plugin.integrity, "dependencies") || plugin.integrity.dependencies === undefined;
}

/** A record whose manifest digest hashed only the top-level keys; it verifies against that digest until re-recorded. */
export function isLegacyManifestDigest(plugin: InstalledOmegaPlugin): boolean {
  return plugin.integrity.digest !== 2;
}

/**
 * Re-digest an installed plugin and say whether the tree on disk is still the one the operator
 * approved at install. This is the function that makes the recorded fingerprint MEAN something at load
 * time rather than only when a human runs `omega plugins verify`.
 *
 * Reads the filesystem, so it lives here; the decision about what a result implies lives in core.
 */
export function pluginIntegrityCheck(plugin: InstalledOmegaPlugin): OmegaPluginIntegrityCheck {
  let recomputed: PluginLoadResult;
  try {
    recomputed = recomputePluginIntegrity(plugin.root, {
      legacyWalk: isLegacyPluginIntegrity(plugin), legacyDigest: isLegacyManifestDigest(plugin), withoutDependencies: isLegacyDependencyRecord(plugin)
    });
  } catch (err) {
    return { status: "unreadable", detail: maskCaughtErrorText(err, err instanceof Error ? err.message : String(err)) };
  }
  if (!recomputed.ok) return { status: "unreadable", detail: recomputed.errors.join("; ") };
  if (recomputed.integrity.fingerprint !== plugin.integrity.fingerprint && !matchesEarlierManifestForm(plugin, recomputed)) {
    return { status: "drifted", recorded: plugin.integrity.fingerprint, actual: recomputed.integrity.fingerprint };
  }
  return { status: "ok" };
}

/** Read the installed-plugin registry. A missing/corrupt file reads as EMPTY, never as a throw. */
export function readPluginRegistry(
  env: NodeJS.ProcessEnv = process.env,
  onFailure?: (reason: string) => void
): OmegaPluginRegistry {
  const file = pluginRegistryPath(env);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    // A missing registry is the normal no-plugins state. Other read or parse failures must remain
    // fail-soft for startup, but callers that show an extension report need to know that the file
    // was present and unusable rather than treating it as an empty install.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      onFailure?.(error instanceof SyntaxError ? "it is not valid JSON" : `it could not be read (${(error as NodeJS.ErrnoException).code ?? "unexpected error"})`);
    }
    return EMPTY_OMEGA_PLUGIN_REGISTRY;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    onFailure?.("it is not a registry object");
    return EMPTY_OMEGA_PLUGIN_REGISTRY;
  }
  const record = raw as Record<string, unknown>;
  if (record["protocol"] !== OMEGA_PLUGIN_REGISTRY_PROTOCOL) {
    onFailure?.("it uses an unsupported registry protocol");
    return EMPTY_OMEGA_PLUGIN_REGISTRY;
  }
  if (!Array.isArray(record["plugins"])) {
    onFailure?.("its plugins field is not an array");
    return EMPTY_OMEGA_PLUGIN_REGISTRY;
  }
  const registry = parseOmegaPluginRegistry(raw, (value) => {
    const parsed = parseOmegaPluginManifest(value);
    return parsed.ok ? parsed.manifest : undefined;
  });
  if (registry.plugins.length < record["plugins"].length) {
    onFailure?.(`${record["plugins"].length - registry.plugins.length} of ${record["plugins"].length} entries are invalid`);
  }
  return registry;
}

/**
 * Read the registry for a change that will WRITE it back. A missing file is an empty registry; a file that
 * is corrupt, from another protocol, or holds entries this version cannot read is refused, because writing
 * back a lenient read would silently drop every plugin the operator installed.
 */
export function readPluginRegistryForUpdate(env: NodeJS.ProcessEnv = process.env): OmegaPluginRegistry {
  const file = pluginRegistryPath(env);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return EMPTY_OMEGA_PLUGIN_REGISTRY;
    throw error;
  }
  const refuse = (why: string): never => {
    throw new Error(`Refusing to change the plugin registry ${file}: ${why}. Nothing was written. Move the file aside (or fix it) and retry.`);
  };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return refuse("it is not valid JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return refuse("it is not a registry object");
  const entries = (raw as { plugins?: unknown }).plugins;
  const parsed = readPluginRegistry(env);
  if (parsed === EMPTY_OMEGA_PLUGIN_REGISTRY) {
    return refuse("it is from another protocol version or is malformed");
  }
  if (Array.isArray(entries) && parsed.plugins.length < entries.length) return refuse(`${entries.length - parsed.plugins.length} of its ${entries.length} entries cannot be read by this version`);
  return parsed;
}

/**
 * Change the registry under a lock file, so two `omega plugins` processes never lose each other's update:
 * read (strictly), apply `mutate`, write atomically. `mutate` returns the registry to write, or `undefined`
 * to write nothing, plus a result handed back to the caller.
 */
export async function updatePluginRegistry<T>(
  env: NodeJS.ProcessEnv,
  mutate: (registry: OmegaPluginRegistry) => { readonly registry?: OmegaPluginRegistry | undefined; readonly result: T }
): Promise<T> {
  const file = pluginRegistryPath(env);
  mkdirSync(path.dirname(file), { recursive: true });
  return withFileLock(`${file}.lock`, async () => {
    const outcome = mutate(readPluginRegistryForUpdate(env));
    if (outcome.registry !== undefined) writePluginRegistry(outcome.registry, env);
    return outcome.result;
  });
}

/** Write the registry with 0600 permissions (it records absolute paths and config variable names). */
export function writePluginRegistry(registry: OmegaPluginRegistry, env: NodeJS.ProcessEnv = process.env): void {
  const file = pluginRegistryPath(env);
  mkdirSync(path.dirname(file), { recursive: true });
  // Through a temp file and a rename, so a crash or a full disk mid-write leaves the old registry whole
  // instead of a half-written one, which would read as an EMPTY registry and drop every installed plugin.
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(registry, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** Build the record `omega plugins add` stores. */
export function installedPluginRecord(options: {
  readonly root: string;
  readonly manifest: OmegaPluginManifest;
  readonly integrity: OmegaPluginIntegrity;
  readonly enabled: boolean;
  readonly now: string;
}): InstalledOmegaPlugin {
  return {
    id: options.manifest.id,
    version: options.manifest.version,
    root: options.root,
    enabled: options.enabled,
    installedAt: options.now,
    source: { kind: "local", path: options.root },
    manifest: options.manifest,
    integrity: options.integrity
  };
}

/** The `omega chat --plugin-dir` folders as enabled plugins for one session, the first folder for each id. The registry is neither read nor written. */
export function sessionPluginRecords(roots: readonly string[]): {
  readonly plugins: readonly InstalledOmegaPlugin[];
  readonly failed: readonly { readonly root: string; readonly errors: readonly string[] }[];
} {
  const plugins: InstalledOmegaPlugin[] = [];
  const failed: { root: string; errors: readonly string[] }[] = [];
  for (const root of roots) {
    const loaded = loadPluginFromDirectory(root);
    const first = loaded.ok ? plugins.find((plugin) => plugin.id === loaded.manifest.id) : undefined;
    if (first !== undefined) {
      failed.push({ root, errors: [`${first.root} has the same plugin id, ${first.id}, and is used`] });
    } else if (loaded.ok) {
      plugins.push(installedPluginRecord({ root, manifest: loaded.manifest, integrity: loaded.integrity, enabled: true, now: new Date().toISOString() }));
    } else failed.push({ root, errors: loaded.errors });
  }
  return { plugins, failed };
}
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "./environment-variable-name.js";

/**
 * Whether the record was made from this same tree by a build that wrote the manifest's `commands` another way: an
 * empty list was hashed, or the key was only noted as declared and not loaded. Every form is hashed together with the
 * digest of `omega.plugin.json` itself, so a changed manifest or file matches none of them. Prompt commands start from
 * the recorded manifest, so commands that were not loaded at approval stay unloaded until the plugin is added again.
 */
function matchesEarlierManifestForm(plugin: InstalledOmegaPlugin, current: Extract<PluginLoadResult, { ok: true }>): boolean {
  const { manifest, integrity } = current;
  const dependencies = Object.hasOwn(integrity, "dependencies") ? integrity.dependencies : undefined;
  const options = { legacyDigest: isLegacyManifestDigest(plugin), ...(dependencies === undefined ? {} : { dependencies }) };
  const notLoaded: OmegaPluginManifest = {
    ...manifest,
    contributes: { ...manifest.contributes, commands: [] },
    unsupportedContributions: [...new Set([...manifest.unsupportedContributions, "commands"])].sort()
  };
  return [
    omegaPluginIntegrity(manifest, integrity.files, { ...options, emptyCommands: true }),
    omegaPluginIntegrity(notLoaded, integrity.files, options)
  ].some((form) => form.fingerprint === plugin.integrity.fingerprint);
}
