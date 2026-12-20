import { constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { ownField, regExpTest } from "../own-fields.js";
import { installedPluginRoots } from "../plugin-runtime-roots.js";

/**
 * SKILL.md skill folders (the Agent Skills layout: `<root>/<name>/SKILL.md`) for `omega chat` and `omega run`.
 * One concern: find and parse them. `learned-skills-loader.ts` puts what loads into the `load_skill` index.
 *
 * The parse and the reads mirror `parseSkillFile`, `readSkillBytes` and `loadSkills` in
 * `packages/agent-harness/src/agents/skills.ts`, which that package's entry does not export: the same front-matter
 * rules, the same link-free, size-capped reads, the same name, description and body checks, the same caps and the same
 * guidance-only prefix. Where the harness throws on a cap, this module does not: a capped folder or skill is listed as
 * skipped with the cap as its reason, because the loader that calls it must not throw.
 *
 * Roots, in precedence order (the first of a name wins; a later one is reported as shadowed). The canonical list is
 * exported below so the implementation, docs and self-description cannot drift.
 * User folders come first so a cloned repository cannot shadow the operator's own skill. Homes are read only from the
 * `env` passed in. A project folder must resolve inside the workspace. A user folder that resolves inside the workspace
 * counts as a project folder, so it follows directory trust. Project skills load only when `projectAllowed`.
 *
 * Nothing here grants anything: `allowed-tools`, `tools`, `permissions`, `approval(s)`, `network` and `shell` are read
 * as nothing and reported in `ignoredKeys`. No script a skill folder holds is run or read.
 */

/** The harness's bounds, per session (`SKILL_LIMITS` in agent-harness `skills.ts`). */
export const SKILL_FILE_LIMITS = { maxSkills: 32, maxEntriesPerDirectory: 256, maxFileBytes: 32_000, maxInstructionChars: 16_000, maxTotalChars: 64_000 } as const;
const SKILL_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** Front-matter keys other harnesses read as grants; here they are ignored and reported. */
export const SKILL_FILE_PERMISSION_KEYS: ReadonlySet<string> = new Set(["allowed-tools", "allowed_tools", "tools", "permissions", "approval", "approvals", "network", "shell"]);
/** The line every loaded skill text carries after its `[Skill: name] description` line. */
export const SKILL_FILE_GUIDANCE_LINE = "This skill is guidance only. It grants no tool, approval or permission.";

/** The skill-folder roots, in precedence order. Keep this list as the source for code, docs and self-awareness. */
export const SKILL_FILE_ROOTS = [
  { folder: "$OMEGA_HOME/skills", fallback: "~/.omega/skills", scope: "user" },
  { folder: "$CLAUDE_CONFIG_DIR/skills", fallback: "~/.claude/skills", scope: "user" },
  { folder: "<project>/.omega/skills", fallback: undefined, scope: "project" },
  { folder: "<project>/.claude/skills", fallback: undefined, scope: "project" },
  { folder: "<project>/.agents/skills", fallback: undefined, scope: "project" },
] as const;

export function skillFileRootLabel(root: (typeof SKILL_FILE_ROOTS)[number]): string {
  return root.fallback === undefined ? root.folder : `${root.folder}, else ${root.fallback}`;
}

export type SkillFileScope = "user" | "project" | "plugin";

/** The portable lock format used by vercel-labs/skills. */
export const SKILLS_LOCK_VERSION = 2 as const;
export const SKILLS_LOCK_FILENAME = "skills-lock.json" as const;

export interface SkillLockEntry {
  readonly source?: string;
  readonly sourceType?: string;
  readonly computedHash: string;
  readonly [key: string]: unknown;
}

export interface SkillLockFile {
  readonly version: number;
  readonly skills: Readonly<Record<string, SkillLockEntry>>;
}

/** One SKILL.md that loaded. */
export interface DiscoveredSkillFile {
  readonly name: string;
  readonly description: string;
  /** The guidance prefix and the body, as `load_skill` returns it. */
  readonly instructions: string;
  readonly scope: SkillFileScope;
  /** The root folder as shown: workspace-relative for project, `~`-relative or absolute for user. */
  readonly root: string;
  /** The SKILL.md path as shown, in the same form as `root`. */
  readonly source: string;
  readonly ignoredKeys: readonly string[];
}

/** A SKILL.md or a whole root that did not load, with why. */
export interface SkillFileSkip {
  /** The skill folder's name, or the root as shown when the whole root is skipped. */
  readonly name: string;
  readonly scope: SkillFileScope;
  readonly source: string;
  readonly reason: string;
}

export interface SkillFileDiscovery {
  readonly entries: readonly DiscoveredSkillFile[];
  readonly skipped: readonly SkillFileSkip[];
}

export interface DiscoverSkillFilesOptions {
  readonly workspaceRoot: string;
  readonly env: NodeJS.ProcessEnv;
  /** Directory trust for this workspace: false withholds every project-scope folder (it is not read). */
  readonly projectAllowed: boolean;
  /** Explicit session-only plugin roots; their `skills/` folders are read without changing the registry. */
  readonly pluginRoots?: readonly string[];
  /** Used only by `omega skill lock` to hash the current files before replacing the lock. */
  readonly ignoreLock?: boolean;
  /** Read installed plugins' skill folders (default true); `omega skill lock` turns it off. */
  readonly installedPlugins?: boolean;
}

/** Parse `---\nkey: value\n---\nbody`, exactly as the harness's `parseSkillFile`; fields have no prototype. */
export function parseSkillFileMirror(text: string): { readonly fields: Readonly<Record<string, string>>; readonly body: string } {
  const normalized = text.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  if (!match) throw new Error("SKILL.md must start with a --- front matter block");
  const fields = Object.create(null) as Record<string, string>;
  for (const line of match[1]!.split("\n")) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const pair = /^([A-Za-z][A-Za-z0-9_-]{0,63}):\s*(.*)$/.exec(line);
    // A continuation or list line belongs to the key above it; keep the raw text so the key is still reported.
    if (!pair) {
      const last = Object.keys(fields).at(-1);
      if (last === undefined) throw new Error(`unreadable front matter line: ${line.slice(0, 80)}`);
      fields[last] += `\n${line}`;
      continue;
    }
    fields[pair[1]!.toLowerCase()] = pair[2]!.replace(/^(["'])(.*)\1$/, "$2").trim();
  }
  return { fields, body: match[2]!.trim() };
}

/** Read one regular, link-free file without following a link swapped in after the check (the harness's flags). */
export async function readSkillFileBytes(file: string): Promise<string> {
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1) throw new Error("not a regular, singly-linked file");
  if (info.size > SKILL_FILE_LIMITS.maxFileBytes) throw new Error(`larger than ${SKILL_FILE_LIMITS.maxFileBytes} bytes`);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = await handle.stat();
    if (opened.ino !== info.ino || opened.dev !== info.dev) throw new Error("changed while it was read");
    const buffer = Buffer.alloc(SKILL_FILE_LIMITS.maxFileBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > SKILL_FILE_LIMITS.maxFileBytes) throw new Error(`larger than ${SKILL_FILE_LIMITS.maxFileBytes} bytes`);
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytesRead));
    } catch {
      throw new Error("not valid UTF-8 text");
    }
  } finally {
    await handle.close();
  }
}

/** Validate one parsed SKILL.md in the harness's order; returns the error text, or the accepted fields. */
export function checkSkillFile(parsed: { readonly fields: Readonly<Record<string, string>>; readonly body: string }):
  | { readonly ok: true; readonly name: string; readonly description: string; readonly body: string; readonly ignoredKeys: readonly string[] }
  | { readonly ok: false; readonly reason: string } {
  const field = (key: string): string | undefined => {
    const value = ownField(parsed.fields, key);
    return typeof value === "string" ? value : undefined;
  };
  const name = field("name") ?? "";
  if (!regExpTest(SKILL_NAME, name)) return { ok: false, reason: "name must be 1-64 of a-z, 0-9, '_' or '-'" };
  const description = (field("description") ?? "").replace(/\s+/g, " ").trim();
  if (!description || description.length > 500) return { ok: false, reason: "description must be 1-500 characters" };
  if (!parsed.body) return { ok: false, reason: "instructions are empty" };
  if (parsed.body.length > SKILL_FILE_LIMITS.maxInstructionChars) return { ok: false, reason: `instructions exceed ${SKILL_FILE_LIMITS.maxInstructionChars} characters` };
  const ignoredKeys = Object.keys(parsed.fields).filter((key) => SKILL_FILE_PERMISSION_KEYS.has(key)).sort();
  return { ok: true, name, description, body: parsed.body, ignoredKeys };
}

/** The text `load_skill` returns for a skill file: the harness's guidance prefix, then the body. */
export function skillFileInstructions(name: string, description: string, body: string): string {
  return `[Skill: ${name}] ${description}\n${SKILL_FILE_GUIDANCE_LINE}\n${body}`;
}

const LOCK_EXCLUDED_FILES = new Set(["metadata.json"]);
const LOCK_EXCLUDED_DIRECTORIES = new Set([".git", "__pycache__", "__pypackages__"]);
const LOCK_HASH_RE = /^[a-f0-9]{64}$/;
const MAX_LOCK_FILES = 4096;

export interface SkillFileHashInput {
  readonly path: string;
  readonly content: Buffer;
}

function normalizeLockContent(content: Buffer): Buffer {
  if (content.includes(0) || !content.includes("\r\n")) return content;
  return Buffer.from(content.toString("latin1").replaceAll("\r\n", "\n"), "latin1");
}

/** Vercel skills-lock.json v2's portable folder hash. */
export function hashSkillFiles(files: readonly SkillFileHashInput[]): string {
  const normalized = files.map((file) => ({
    path: Buffer.from(file.path.replaceAll("\\", "/"), "utf8"),
    content: normalizeLockContent(file.content)
  }));
  normalized.sort((a, b) => Buffer.compare(a.path, b.path));
  const hash = createHash("sha256");
  for (const file of normalized) {
    hash.update(file.path);
    hash.update(Buffer.from([0]));
    hash.update(String(file.content.length), "ascii");
    hash.update(Buffer.from([0]));
    hash.update(file.content);
  }
  return hash.digest("hex");
}

/** Hash the files in one skill folder, using the v2 exclusions and symlink rules. */
export async function computeSkillFolderHash(skillFolder: string): Promise<string> {
  const root = await realpath(skillFolder);
  const files: SkillFileHashInput[] = [];
  const visited = new Set<string>();
  const collect = async (current: string, relativeRoot: string): Promise<void> => {
    const currentReal = await realpath(current);
    if (!inside(root, currentReal) || visited.has(currentReal)) return;
    visited.add(currentReal);
    const children = await readdir(current, { withFileTypes: true });
    for (const child of children) {
      const relativePath = relativeRoot.length > 0 ? `${relativeRoot}/${child.name}` : child.name;
      if (LOCK_EXCLUDED_FILES.has(child.name)) continue;
      if (child.isDirectory() || child.isSymbolicLink() && (await stat(path.join(current, child.name)).catch(() => undefined))?.isDirectory()) {
        if (LOCK_EXCLUDED_DIRECTORIES.has(child.name)) continue;
        await collect(path.join(current, child.name), relativePath);
        continue;
      }
      if (!child.isFile() && !child.isSymbolicLink()) continue;
      const full = path.join(current, child.name);
      const fileReal = await realpath(full).catch(() => undefined);
      if (fileReal === undefined || !inside(root, fileReal)) continue;
      const content = await readFile(full);
      files.push({ path: relativePath, content });
      if (files.length > MAX_LOCK_FILES) throw new Error(`skill folder has more than ${MAX_LOCK_FILES} files`);
    }
  };
  await collect(root, "");
  return hashSkillFiles(files);
}

interface LoadedSkillLock {
  readonly file: string;
  readonly entries: Readonly<Record<string, SkillLockEntry>>;
  readonly error?: string;
  /** A v1 lock (older vercel-labs/skills) has no portable hashes: it neither verifies nor withholds anything. */
  readonly legacy?: true;
}

function lockKeyVariants(workspaceRoot: string, folder: string, name: string): string[] {
  const relativeFolder = path.relative(workspaceRoot, folder).split(path.sep).join("/");
  return [relativeFolder, `./${relativeFolder}`, `${relativeFolder}/SKILL.md`, name, path.basename(folder)];
}

function readLockEntry(lock: LoadedSkillLock, workspaceRoot: string, folder: string, name: string): SkillLockEntry | undefined {
  for (const key of lockKeyVariants(workspaceRoot, folder, name)) {
    const entry = lock.entries[key];
    if (entry !== undefined) return entry;
  }
  return undefined;
}

async function readSkillLock(file: string): Promise<LoadedSkillLock | undefined> {
  const raw = await readFile(file, "utf8").catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (raw === undefined) return undefined;
  try {
    const parsed = JSON.parse(raw) as { readonly version?: unknown; readonly skills?: unknown };
    if (parsed.version === 1) return { file, entries: {}, legacy: true };
    if (parsed.version !== SKILLS_LOCK_VERSION || parsed.skills === null || typeof parsed.skills !== "object" || Array.isArray(parsed.skills)) {
      return { file, entries: {}, error: `unsupported or malformed lock (expected version ${SKILLS_LOCK_VERSION})` };
    }
    const entries: Record<string, SkillLockEntry> = {};
    for (const [key, value] of Object.entries(parsed.skills)) {
      if (value === null || typeof value !== "object" || Array.isArray(value) || typeof (value as { computedHash?: unknown }).computedHash !== "string") {
        return { file, entries: {}, error: `entry '${key}' has no computedHash` };
      }
      entries[key] = value as SkillLockEntry;
    }
    return { file, entries };
  } catch {
    return { file, entries: {}, error: "the file is not valid JSON" };
  }
}

async function readSkillLocks(files: readonly string[]): Promise<readonly LoadedSkillLock[]> {
  const locks: LoadedSkillLock[] = [];
  for (const file of files) {
    const lock = await readSkillLock(file);
    if (lock !== undefined && lock.legacy !== true) locks.push(lock);
  }
  return locks;
}

async function lockPathsFor(workspaceRoot: string, candidate: RootCandidate): Promise<readonly string[]> {
  if (candidate.scope === "project") {
    return [path.join(workspaceRoot, ".omega", SKILLS_LOCK_FILENAME), path.join(workspaceRoot, SKILLS_LOCK_FILENAME)];
  }
  return [path.join(path.dirname(candidate.dir), SKILLS_LOCK_FILENAME), path.join(candidate.dir, SKILLS_LOCK_FILENAME)];
}

async function checkSkillLock(
  locks: readonly LoadedSkillLock[],
  workspaceRoot: string,
  folder: string,
  name: string
): Promise<string | undefined> {
  if (locks.length === 0) return undefined;
  const invalid = locks.find((lock) => lock.error !== undefined);
  if (invalid !== undefined) return `${path.basename(invalid.file)} is invalid: ${invalid.error}`;
  const matching = locks.find((lock) => readLockEntry(lock, workspaceRoot, folder, name) !== undefined);
  if (matching === undefined) {
    // A lock lists what its tool installed into `.agents/skills`; hand-written folders elsewhere are not its business.
    return lockGovernsUnlisted(folder) ? `not listed in ${path.basename(locks[0]!.file)}; run \`omega skill lock\` to record it` : undefined;
  }
  const entry = readLockEntry(matching, workspaceRoot, folder, name)!;
  if (!LOCK_HASH_RE.test(entry.computedHash)) return `${path.basename(matching.file)} has an invalid computedHash`;
  const actual = await computeSkillFolderHash(folder);
  return actual === entry.computedHash
    ? undefined
    : `does not match ${path.basename(matching.file)} (expected ${entry.computedHash.slice(0, 12)}…, found ${actual.slice(0, 12)}…)`;
}

export interface SkillLockWriteResult {
  readonly file: string;
  readonly skills: number;
  readonly skipped: readonly SkillFileSkip[];
}

/** Folders under `.agents/skills`, where skills CLIs install, are the ones a lock must list. */
function lockGovernsUnlisted(folder: string): boolean {
  const parent = path.dirname(folder);
  return path.basename(parent) === "skills" && path.basename(path.dirname(parent)) === ".agents";
}

/** An entry `omega skill lock` wrote: a local entry whose source is the project skill folder itself. */
function isOmegaLockEntry(entry: SkillLockEntry): boolean {
  return entry.sourceType === "local" && typeof entry.source === "string"
    && SKILL_FILE_ROOTS.some((root) => root.scope === "project" && entry.source!.startsWith(`${root.folder.replace("<project>/", "")}/`));
}

/**
 * Record the current project skill folders in the project's v2 lock. Entries another tool wrote (vercel-labs/skills
 * name-keyed installs with their source, ref and commit) are kept as they are; Omega adds and refreshes its own.
 */
export async function writeSkillLock(options: { readonly workspaceRoot: string }): Promise<SkillLockWriteResult> {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const file = path.join(workspaceRoot, SKILLS_LOCK_FILENAME);
  const existing = await readSkillLock(file);
  if (existing?.error !== undefined || existing?.legacy === true) {
    throw new Error(`${SKILLS_LOCK_FILENAME} is not a v2 lock this can update (${existing.error ?? "version 1"}); it was left as it is`);
  }
  const foreign = Object.fromEntries(Object.entries(existing?.entries ?? {}).filter(([, entry]) => !isOmegaLockEntry(entry)));
  // A project lock must never copy a user's ambient skill paths, or installed plugins, into a repository file.
  const discovered = await discoverSkillFiles({ workspaceRoot, env: {}, projectAllowed: true, ignoreLock: true, installedPlugins: false });
  const skills: Record<string, SkillLockEntry> = { ...foreign };
  const foreignLock: LoadedSkillLock = { file, entries: foreign };
  let recorded = 0;
  for (const entry of discovered.entries.filter((candidate) => candidate.scope === "project")) {
    const folder = path.dirname(path.resolve(workspaceRoot, entry.source));
    if (readLockEntry(foreignLock, workspaceRoot, folder, entry.name) !== undefined) continue;
    const source = path.relative(workspaceRoot, folder).split(path.sep).join("/");
    skills[lockGovernsUnlisted(folder) ? entry.name : source] = { source, sourceType: "local", computedHash: await computeSkillFolderHash(folder) };
    recorded += 1;
  }
  await mkdir(workspaceRoot, { recursive: true });
  // Written beside and renamed into place, so a link a repository planted at the lock path is replaced, not written through.
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ version: SKILLS_LOCK_VERSION, skills }, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  await rename(temporary, file);
  return { file, skills: recorded, skipped: discovered.skipped };
}

interface RootCandidate {
  readonly scope: SkillFileScope;
  readonly dir: string;
  /** Explicit --plugin-dir roots are opt-in and are not gated by workspace trust. */
  readonly explicit?: boolean;
}

function inside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  // `..config` is a child; only a `..` path component leaves the parent.
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function absoluteHome(env: NodeJS.ProcessEnv): string | undefined {
  const home = env["HOME"]?.trim();
  return home && path.isAbsolute(home) ? home : undefined;
}

/** The roots from `env` alone (not `os.homedir()`), and a skip for a relative CLAUDE_CONFIG_DIR. */
function rootCandidates(workspaceRoot: string, env: NodeJS.ProcessEnv, pluginRoots: readonly string[] = [], installedPlugins = true): { readonly roots: readonly RootCandidate[]; readonly skipped: readonly SkillFileSkip[] } {
  const roots: RootCandidate[] = pluginRoots.map((root) => ({ scope: "plugin" as const, dir: path.join(path.resolve(root), "skills"), explicit: true }));
  const skipped: SkillFileSkip[] = [];
  const home = absoluteHome(env);
  const skillFolder = SKILL_FILE_ROOTS[0].folder.split("/").at(-1)!;
  const omegaHome = env["OMEGA_HOME"]?.trim();
  const isolatedOmegaHome = Boolean(omegaHome)
    && (home === undefined || path.resolve(omegaHome!) !== path.resolve(home, ".omega"));
  if (omegaHome) roots.push({ scope: SKILL_FILE_ROOTS[0].scope, dir: path.join(path.resolve(omegaHome), skillFolder) });
  else if (home !== undefined) roots.push({ scope: SKILL_FILE_ROOTS[0].scope, dir: path.join(home, ".omega", skillFolder) });
  const claudeConfig = env["CLAUDE_CONFIG_DIR"]?.trim();
  if (claudeConfig) {
    if (path.isAbsolute(claudeConfig)) roots.push({ scope: SKILL_FILE_ROOTS[1].scope, dir: path.join(claudeConfig, skillFolder) });
    else skipped.push({ name: "CLAUDE_CONFIG_DIR", scope: "user", source: `CLAUDE_CONFIG_DIR=${claudeConfig.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 120)}`, reason: "CLAUDE_CONFIG_DIR is not an absolute path, so its skills folder is not read" });
  } else if (home !== undefined && !isolatedOmegaHome) {
    // M10K-008 / SC-015 — when OMEGA_HOME is explicitly pointed at an isolated directory (outside
    // $HOME/.omega), do not leak the host user's ambient ~/.claude/skills into the session unless
    // CLAUDE_CONFIG_DIR was explicitly provided.
    roots.push({ scope: SKILL_FILE_ROOTS[1].scope, dir: path.join(home, ".claude", skillFolder) });
  }
  // Installed foreign plugins are already fingerprint-verified by `omega plugins add`; their skill
  // folders use the same guidance-only loader as native SKILL.md files, without repository trust.
  for (const plugin of installedPlugins ? installedPluginRoots(env, { includeNeedsConfig: true }) : []) {
    roots.push({ scope: "user", dir: path.join(plugin.root, "skills") });
  }
  for (const root of SKILL_FILE_ROOTS.slice(2)) {
    roots.push({ scope: root.scope, dir: path.join(workspaceRoot, root.folder.replace("<project>/", "")) });
  }
  return { roots, skipped };
}

function errorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Find and parse the SKILL.md folders of the configured roots. It does not throw: an unreadable root, entry or file, and every
 * cap, is a skip with its reason. A dot-folder, a plain file in a root and a folder with no SKILL.md are passed over
 * without a line, as the harness does.
 */
export async function discoverSkillFiles(options: DiscoverSkillFilesOptions): Promise<SkillFileDiscovery> {
  const entries: DiscoveredSkillFile[] = [];
  const skipped: SkillFileSkip[] = [];
  try {
    await discoverInto(options, entries, skipped);
  } catch (error) {
    skipped.push({ name: "skill folders", scope: "user", source: "skill folders", reason: `the skill folders could not be read (${errorCode(error) ?? "unexpected error"})` });
  }
  return { entries, skipped };
}

async function discoverInto(options: DiscoverSkillFilesOptions, entries: DiscoveredSkillFile[], skipped: SkillFileSkip[]): Promise<void> {
  const workspace = path.resolve(options.workspaceRoot);
  const workspaceReal = await realpath(workspace).catch(() => workspace);
  const home = absoluteHome(options.env);
  const shown = (scope: SkillFileScope, dir: string): string => {
    if (scope === "project") {
      if (inside(workspace, dir)) return path.relative(workspace, dir) || ".";
      if (inside(workspaceReal, dir)) return path.relative(workspaceReal, dir) || ".";
      return dir;
    }
    return home !== undefined && inside(home, dir) && dir !== home ? `~/${path.relative(home, dir).split(path.sep).join("/")}` : dir;
  };
  const candidates = rootCandidates(workspace, options.env, options.pluginRoots, options.installedPlugins !== false);
  skipped.push(...candidates.skipped);
  const owner = new Map<string, string>();
  const seenRoots = new Set<string>();
  let totalChars = 0;
  let capReason: string | undefined;

  for (const candidate of candidates.roots) {
    // A project folder is not looked at while directory trust withholds the project.
    if (candidate.scope === "project" && !options.projectAllowed && candidate.explicit !== true) continue;
    const early = shown(candidate.scope, candidate.dir);
    let info;
    try {
      info = await lstat(candidate.dir);
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      skipped.push({ name: early, scope: candidate.scope, source: early, reason: `the folder could not be read (${code ?? "unexpected error"})` });
      continue;
    }
    // The checks that refuse a root come before the same-folder check, so a refused root hides no later one.
    if (info.isSymbolicLink()) { skipped.push({ name: early, scope: candidate.scope, source: early, reason: "the folder is a link; links are not followed" }); continue; }
    if (!info.isDirectory()) { skipped.push({ name: early, scope: candidate.scope, source: early, reason: "not a folder" }); continue; }
    let real: string;
    try {
      real = await realpath(candidate.dir);
    } catch (error) {
      skipped.push({ name: early, scope: candidate.scope, source: early, reason: `the folder could not be read (${errorCode(error) ?? "unexpected error"})` });
      continue;
    }
    // A user folder inside the workspace is the repository's: it follows directory trust like a project folder.
    const scope: SkillFileScope = candidate.scope === "user" && inside(workspaceReal, real) ? "project" : candidate.scope;
    if (scope === "project" && !options.projectAllowed && candidate.explicit !== true) continue;
    const label = shown(scope, candidate.dir);
    const locks = options.ignoreLock === true ? [] : await readSkillLocks(await lockPathsFor(workspace, candidate));
    const skipRoot = (reason: string): void => { skipped.push({ name: label, scope, source: label, reason }); };
    if (candidate.scope === "project" && !inside(workspaceReal, real)) { skipRoot("the folder resolves outside this workspace (through a link), so it is not read"); continue; }
    if (seenRoots.has(real)) continue;
    seenRoots.add(real);
    let children;
    try {
      children = (await readdir(real, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    } catch (error) {
      skipRoot(`the folder could not be read (${errorCode(error) ?? "unexpected error"})`);
      continue;
    }
    if (children.length > SKILL_FILE_LIMITS.maxEntriesPerDirectory) { skipRoot(`the folder has more than ${SKILL_FILE_LIMITS.maxEntriesPerDirectory} entries, so none of its skills is read`); continue; }

    for (const child of children) {
      if (child.name.startsWith(".")) continue;
      const folder = path.join(real, child.name);
      const source = `${label}/${child.name}/SKILL.md`;
      const skip = (reason: string): void => { skipped.push({ name: child.name, scope, source, reason }); };
      if (child.isSymbolicLink()) {
        // The harness passes over a linked entry; a linked skill folder is named here so `/skills` says why it is out.
        const target = await stat(folder).catch(() => undefined);
        if (target?.isDirectory() === true) skip("the skill folder is a link; links are not followed");
        continue;
      }
      if (!child.isDirectory()) continue;
      let text: string;
      try {
        text = await readSkillFileBytes(path.join(folder, "SKILL.md"));
      } catch (error) {
        const code = errorCode(error);
        if (code === "ENOENT") continue;
        skip(code !== undefined ? `the file could not be read (${code})` : error instanceof Error ? error.message : String(error));
        continue;
      }
      let parsed: ReturnType<typeof parseSkillFileMirror>;
      try {
        parsed = parseSkillFileMirror(text);
      } catch (error) {
        skip(error instanceof Error ? error.message : String(error));
        continue;
      }
      const checked = checkSkillFile(parsed);
      if (!checked.ok) { skip(checked.reason); continue; }
      const first = owner.get(checked.name);
      if (first !== undefined) { skip(`shadowed by ${first}`); continue; }
      if (locks.length > 0) {
        let lockReason: string | undefined;
        try {
          lockReason = await checkSkillLock(locks, workspace, folder, checked.name);
        } catch (error) {
          lockReason = `could not verify ${SKILLS_LOCK_FILENAME} (${errorCode(error) ?? "unreadable skill files"})`;
        }
        if (lockReason !== undefined) { skip(`skill lock: ${lockReason}`); continue; }
      }
      if (capReason === undefined && entries.length >= SKILL_FILE_LIMITS.maxSkills) capReason = `more than ${SKILL_FILE_LIMITS.maxSkills} skills`;
      if (capReason === undefined && totalChars + checked.body.length > SKILL_FILE_LIMITS.maxTotalChars) capReason = `skills exceed ${SKILL_FILE_LIMITS.maxTotalChars} instruction characters in total`;
      if (capReason !== undefined) { skip(capReason); continue; }
      totalChars += checked.body.length;
      owner.set(checked.name, source);
      entries.push({
        name: checked.name,
        description: checked.description,
        instructions: skillFileInstructions(checked.name, checked.description, checked.body),
        scope,
        root: label,
        source,
        ignoredKeys: checked.ignoredKeys
      });
    }
  }
}

/** A project SKILL.md that directory trust withholds: named by its folder and path; the file is not opened. */
export interface WithheldSkillFile {
  readonly name: string;
  readonly scope: "project";
  readonly source: string;
}

/**
 * The project skill folders directory trust withholds, for `/skills`: each `<root>/<folder>/SKILL.md` that is a regular
 * file, named by its folder and shown path. No SKILL.md is opened, so no name or description from one is shown and none
 * reaches the model. A root that is a link, resolves outside the workspace or holds more than the entry cap is passed
 * over, as are dot-folders and linked folders. A user root inside the workspace counts as a project root, as in
 * `discoverSkillFiles`. It does not throw.
 */
export async function listWithheldProjectSkillFiles(options: { readonly workspaceRoot: string; readonly env: NodeJS.ProcessEnv }): Promise<readonly WithheldSkillFile[]> {
  const listed: WithheldSkillFile[] = [];
  try {
    const workspace = path.resolve(options.workspaceRoot);
    const workspaceReal = await realpath(workspace).catch(() => workspace);
    const seen = new Set<string>();
    for (const candidate of rootCandidates(workspace, options.env).roots) {
      const info = await lstat(candidate.dir).catch(() => undefined);
      if (info === undefined || info.isSymbolicLink() || !info.isDirectory()) continue;
      const real = await realpath(candidate.dir).catch(() => undefined);
      // A user root outside the workspace loads in every trust state, so it is not withheld.
      if (real === undefined || !inside(workspaceReal, real) || seen.has(real)) continue;
      seen.add(real);
      const label = inside(workspace, candidate.dir) ? path.relative(workspace, candidate.dir) || "." : path.relative(workspaceReal, real) || ".";
      const children = await readdir(real, { withFileTypes: true }).catch(() => undefined);
      if (children === undefined || children.length > SKILL_FILE_LIMITS.maxEntriesPerDirectory) continue;
      for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
        if (child.name.startsWith(".") || child.isSymbolicLink() || !child.isDirectory()) continue;
        const file = await lstat(path.join(real, child.name, "SKILL.md")).catch(() => undefined);
        if (file === undefined || !file.isFile()) continue;
        listed.push({ name: child.name, scope: "project", source: `${label}/${child.name}/SKILL.md` });
      }
    }
  } catch {
    // Listing what is withheld is best effort; the skills stay withheld either way.
  }
  return listed;
}
