import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat, mkdir, readFile as readFileFromDisk, rename, unlink, writeFile as writeFileToDisk } from "node:fs/promises";
import path from "node:path";
import type {
  LocalSandbox,
  Sandbox,
  SandboxDirectoryEntry
} from "@omega/core";
import {
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import { textAndBytes } from "./utils.js";

const FILE_MENTION_MAX_LINES = 400;
const DIR_MENTION_MAX_ENTRIES = 60;
const WORKSPACE_MAP_MAX_ENTRIES = 160;
const WORKSPACE_MAP_COLLECT_LIMIT = 240;
const WORKSPACE_MAP_MAX_SYMBOL_FILES = 80;
const WORKSPACE_MAP_MAX_SYMBOLS = 240;
const WORKSPACE_MAP_MAX_SYMBOL_FILE_CHARS = 200_000;
const WORKSPACE_INDEX_FILE = ".omega/workspace-index.json";
const WORKSPACE_INDEX_PROTOCOL = "omega-workspace-inventory/v1" as const;
const WORKSPACE_INDEX_MAX_ENTRIES = 10_000;
const WORKSPACE_INDEX_MAX_DEPTH = 5;
const WORKSPACE_INDEX_MAX_FILE_BYTES = 2 * 1024 * 1024;
const WORKSPACE_INDEX_MAX_TOTAL_READ_BYTES = 64 * 1024 * 1024;
const WORKSPACE_INDEX_MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;
const WORKSPACE_INDEX_MAX_PATH_CHARS = 1_024;
const WORKSPACE_INDEX_DIRECTORY_DEADLINE_MS = 1_000;
const WORKSPACE_INDEX_MAX_SYMBOL_FILES = 240;
const WORKSPACE_INDEX_MAX_SYMBOLS = 1_200;
export const LOAD_PROMPT_MAX_LINES = 2_000;
export const LOAD_PROMPT_MAX_CHARS = 120_000;

interface ChatContextIo {
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
}

export interface ChatPinnedContext {
  readonly path: string;
  readonly mode: "editable" | "read-only";
  readonly addedAt: string;
}

export interface ChatPinContextResult {
  readonly added: Array<{ path: string; mode: ChatPinnedContext["mode"]; readonly readOnlyFallback?: boolean }>;
  readonly failed: Array<{ path: string; error: string }>;
  readonly total: number;
}

export interface ChatWorkspaceInventoryStatus {
  readonly status: "warming" | "ready";
  readonly source: "empty" | "persistent" | "memory";
  readonly scanInProgress: boolean;
  readonly indexedAt?: string;
  readonly scannedEntries: number;
  readonly changedPaths: number;
  readonly removedPaths: number;
  readonly ignoredPaths: number;
  readonly truncated: boolean;
  /** True when the bounded traversal intentionally stopped at the depth limit. */
  readonly depthLimited: boolean;
}

export interface ChatWorkspaceMap {
  readonly protocol: "omega-chat-workspace-map/v0";
  readonly entries: readonly string[];
  readonly symbols: readonly ChatWorkspaceSymbol[];
  readonly impact?: ReturnType<typeof workspaceSymbolImpact>;
  readonly query?: ChatWorkspaceMapQuery;
  readonly inventory?: ChatWorkspaceInventoryStatus;
  readonly omitted: readonly ChatWorkspaceMapOmission[];
  readonly repairLinks: readonly ChatWorkspaceMapRepairLink[];
  readonly generatedAt: string;
  readonly truncated: boolean;
}

export interface ChatWorkspaceMapQuery {
  readonly input: string;
  readonly normalized: string;
  readonly totalEntries: number;
  readonly totalSymbols: number;
  readonly matchedEntries: number;
  readonly matchedSymbols: number;
}

export interface ChatWorkspaceSymbol {
  readonly path: string;
  readonly language: string;
  readonly kind: "class" | "function" | "method" | "type" | "interface" | "const";
  readonly name: string;
  readonly line: number;
  readonly signature: string;
}

export interface ChatWorkspaceMapOmission {
  readonly kind: "entry-limit" | "symbol-file-limit" | "symbol-limit" | "large-file";
  readonly reason: string;
  readonly count: number;
}

export interface ChatWorkspaceMapRepairLink {
  readonly id: string;
  readonly effect: "refresh" | "inspect" | "pin" | "narrow";
  readonly command: string;
  readonly reason: string;
  readonly path?: string;
}

export function isWorkspaceMapAutoContextPath(
  candidate: string,
  options: { readonly rejectWhitespace?: boolean } = {}
): boolean {
  if (candidate.trim().length === 0 || candidate.includes("\0")) {
    return false;
  }
  if (options.rejectWhitespace === true && /\s/u.test(candidate)) {
    return false;
  }
  const segments = candidate.replace(/\\/g, "/").toLowerCase().split("/");
  return !segments.some((segment) => isUnsafeWorkspaceMapAutoContextSegment(segment));
}

function isUnsafeWorkspaceMapAutoContextSegment(segment: string): boolean {
  if (segment.length === 0 || segment === "..") {
    return true;
  }
  if (segment.startsWith(".")) {
    return true;
  }
  if (segment.endsWith(".egg-info") || segment.endsWith(".dist-info")) {
    return true;
  }
  return segment === "node_modules" ||
    segment === "bower_components" ||
    segment === "site-packages" ||
    segment === "dist-packages" ||
    segment === "__pycache__" ||
    segment === "venv" ||
    segment === "env" ||
    segment === "virtualenv" ||
    segment === "dist" ||
    segment === "build" ||
    segment === "coverage" ||
    segment === "target" ||
    segment === "out" ||
    segment === "vendor" ||
    segment === "third_party" ||
    segment === "generated" ||
    segment === "__generated__" ||
    segment === "gen" ||
    segment === "secrets";
}

type LoadedPromptResult =
  | { readonly ok: true; readonly prompt: string; readonly chars: number; readonly lines: number }
  | {
      readonly ok: false;
      readonly error: string;
      readonly reason?: "prompt_too_large";
      readonly chars?: number;
      readonly lines?: number;
      readonly limits?: {
        readonly maxChars: typeof LOAD_PROMPT_MAX_CHARS;
        readonly maxLines: typeof LOAD_PROMPT_MAX_LINES;
      };
    };

export async function handlePinCommand(
  paths: readonly string[],
  mode: ChatPinnedContext["mode"],
  pins: ChatPinnedContext[],
  sandbox: LocalSandbox,
  io: ChatContextIo,
  json: boolean,
  options: { readonly workflow?: ChatWorkflowCockpitSummary } = {}
): Promise<void> {
  const metadata = options.workflow !== undefined ? { workflow: options.workflow } : {};
  const workflow = options.workflow !== undefined
    ? `\n    workflow ${formatWorkflowCockpitSummary(options.workflow)}`
    : "";
  if (paths.length === 0) {
    writeOut(io, json
      ? `${JSON.stringify({ pin: { ok: false, reason: "missing_path", ...metadata } })}\n`
      : `\n  /${mode === "read-only" ? "read-only" : "add"} <path...> — pin files or directories into future turns.${workflow}\n`);
    return;
  }
  const result = await pinContextPaths(paths, mode, pins, sandbox);
  if (json) {
    writeOut(io, `${JSON.stringify({ pin: { ...result, ...metadata } })}\n`);
    return;
  }
  const ok = result.added.map((pin) => `    ✓ ${pin.mode.padEnd(9)} ${pin.path}${pin.readOnlyFallback === true ? " (read-only: /add-dir grants read access only)" : ""}`).join("\n");
  const bad = result.failed.map((item) => `    ⚠ ${item.path}: ${item.error}`).join("\n");
  writeOut(io, `\n  pinned context (${result.total} total):\n${[ok, bad, workflow].filter(Boolean).join("\n")}\n`);
}

function resolveRealPathBestEffort(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function isPinnedPathWritable(rel: string, sandbox: LocalSandbox): boolean {
  const describeConfinement = (sandbox as Partial<LocalSandbox>).describeConfinement;
  if (typeof describeConfinement !== "function") {
    return true;
  }
  const confinement = describeConfinement.call(sandbox).fileTools;
  const baseRoot = confinement.writableRoots[0];
  if (baseRoot === undefined) {
    return false;
  }
  const target = resolveRealPathBestEffort(path.resolve(baseRoot, rel));
  return confinement.writableRoots.some((root) => {
    const resolvedRoot = resolveRealPathBestEffort(root);
    return target === resolvedRoot || target.startsWith(`${resolvedRoot}${path.sep}`);
  });
}

export async function pinContextPaths(
  paths: readonly string[],
  mode: ChatPinnedContext["mode"],
  pins: ChatPinnedContext[],
  sandbox: LocalSandbox
): Promise<ChatPinContextResult> {
  const added: Array<{ path: string; mode: ChatPinnedContext["mode"]; readonly readOnlyFallback?: boolean }> = [];
  const failed: Array<{ path: string; error: string }> = [];
  for (const rel of paths) {
    try {
      await validateContextPath(rel, sandbox);
      const downgraded = mode === "editable" && !isPinnedPathWritable(rel, sandbox);
      const effectiveMode: ChatPinnedContext["mode"] = downgraded ? "read-only" : mode;
      const existingIndex = pins.findIndex((pin) => pin.path === rel);
      const pin: ChatPinnedContext = { path: rel, mode: effectiveMode, addedAt: new Date().toISOString() };
      if (existingIndex >= 0) {
        pins.splice(existingIndex, 1, pin);
      } else {
        pins.push(pin);
      }
      added.push({ path: rel, mode: effectiveMode, ...(downgraded ? { readOnlyFallback: true } : {}) });
    } catch (error) {
      failed.push({ path: rel, error: (error instanceof Error ? error.message : String(error)).slice(0, 120) });
    }
  }
  return { added, failed, total: pins.length };
}

export function handleDropPinnedContext(
  target: string,
  pins: ChatPinnedContext[],
  json: boolean,
  options: { readonly workflow?: ChatWorkflowCockpitSummary } = {}
): string {
  const metadata = options.workflow !== undefined ? { workflow: options.workflow } : {};
  const workflow = options.workflow !== undefined
    ? `\n  Workflow: ${formatWorkflowCockpitSummary(options.workflow)}`
    : "";
  const trimmed = target.trim();
  if (trimmed.length === 0) {
    return json
      ? `${JSON.stringify({ drop: { ok: false, reason: "missing_target", ...metadata } })}\n`
      : `\n  /drop <path|all> — remove pinned context.${workflow}\n`;
  }
  if (trimmed === "all") {
    const removed = pins.length;
    pins.length = 0;
    return json
      ? `${JSON.stringify({ drop: { removed, remaining: 0, ...metadata } })}\n`
      : `\n  Dropped all pinned context (${removed} item${removed === 1 ? "" : "s"}).${workflow}\n`;
  }
  const before = pins.length;
  for (let index = pins.length - 1; index >= 0; index -= 1) {
    if (pins[index]?.path === trimmed) {
      pins.splice(index, 1);
    }
  }
  const removed = before - pins.length;
  return json
    ? `${JSON.stringify({ drop: { path: trimmed, removed, remaining: pins.length, ...metadata } })}\n`
    : removed > 0
      ? `\n  Dropped ${trimmed} from pinned context. ${pins.length} item(s) remain.${workflow}\n`
      : `\n  ${trimmed} was not pinned.${workflow}\n`;
}

export async function applyPinnedContext(
  input: string,
  pins: readonly ChatPinnedContext[],
  sandbox: LocalSandbox
): Promise<{ readonly input: string; readonly notices: readonly string[] }> {
  if (pins.length === 0) {
    return { input, notices: [] };
  }
  const blocks: string[] = [];
  const notices: string[] = [];
  for (const pin of pins) {
    try {
      blocks.push(await renderPinnedContextBlock(pin, sandbox));
    } catch (error) {
      blocks.push(`<pinned-error path="${pin.path}" mode="${pin.mode}">${(error instanceof Error ? error.message : String(error)).slice(0, 160)}</pinned-error>`);
    }
  }
  notices.push(`  ↳ pinned context: ${pins.length} item${pins.length === 1 ? "" : "s"}`);
  return {
    input: `${input}\n\nPinned context:\n${blocks.join("\n\n")}`,
    notices
  };
}

export async function handleListCommand(
  rel: string,
  sandbox: LocalSandbox,
  io: ChatContextIo,
  json: boolean
): Promise<void> {
  try {
    const entries = await sandbox.listFiles(rel);
    if (json) {
      writeOut(io, `${JSON.stringify({ ls: { path: rel, entries } })}\n`);
      return;
    }
    const shown = entries.slice(0, 80);
    const more = entries.length > shown.length ? `\n    … ${entries.length - shown.length} more` : "";
    writeOut(io, `\n  ${rel} (${entries.length} ${entries.length === 1 ? "entry" : "entries"}):\n    ${shown.join("\n    ")}${more}\n`);
  } catch (error) {
    const detail = (error instanceof Error ? error.message : String(error)).slice(0, 120);
    writeOut(io, json
      ? `${JSON.stringify({ ls: { path: rel, error: detail } })}\n`
      : `\n  ⚠ could not list ${rel}: ${detail}\n`);
  }
}

interface WorkspaceIndexEntry {
  readonly path: string;
  readonly kind: SandboxDirectoryEntry["kind"];
  readonly size?: number;
  readonly modifiedAt?: string;
  readonly hash?: string;
  readonly ignored: boolean;
  readonly symbols?: readonly ChatWorkspaceSymbol[];
  readonly symbolOmission?: "large-file" | "symbol-file-limit" | "symbol-limit";
}

interface WorkspaceIndexDocument {
  readonly protocol: typeof WORKSPACE_INDEX_PROTOCOL;
  readonly indexedAt: string;
  readonly entries: readonly WorkspaceIndexEntry[];
  readonly truncated: boolean;
  readonly depthLimited?: boolean;
  readonly scan: WorkspaceScanStats;
}

interface WorkspaceInventorySnapshot {
  readonly entries: readonly WorkspaceIndexEntry[];
  readonly status: ChatWorkspaceInventoryStatus;
}

interface WorkspaceScanStats {
  readonly scannedEntries: number;
  readonly changedPaths: number;
  readonly removedPaths: number;
  readonly ignoredPaths: number;
  readonly truncated: boolean;
  readonly depthLimited: boolean;
}

interface WorkspaceSnapshotOptions {
  readonly waitForReady?: boolean;
  readonly refresh?: boolean;
  readonly signal?: AbortSignal;
}

class WorkspaceIndexTooLargeError extends Error {
  constructor() {
    super("Workspace inventory state is too large to load safely.");
    this.name = "WorkspaceIndexTooLargeError";
  }
}

const workspaceInventories = new WeakMap<object, WorkspaceInventory>();

function supportsWorkspaceInventoryPersistence(sandbox: Sandbox): boolean {
  return typeof sandbox.readFile === "function" && typeof sandbox.writeFile === "function";
}

function workspaceStateRoot(sandbox: Sandbox): string | undefined {
  const describeConfinement = (sandbox as Sandbox & {
    readonly describeConfinement?: () => { readonly root?: unknown };
  }).describeConfinement;
  if (typeof describeConfinement !== "function") return undefined;
  try {
    const root = describeConfinement.call(sandbox).root;
    return typeof root === "string" && path.isAbsolute(root) ? realpathSync(root) : undefined;
  } catch {
    return undefined;
  }
}

async function validateWorkspaceIndexDiskPath(root: string): Promise<void> {
  const directory = path.join(root, ".omega");
  const directoryStat = await lstat(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
    throw new Error("Workspace inventory state directory is not a real directory.");
  }
  try {
    const fileStat = await lstat(path.join(directory, "workspace-index.json"));
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
      throw new Error("Workspace inventory state file is not a real regular file.");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function readWorkspaceIndexFromDisk(filePath: string): Promise<string> {
  const fileStat = await lstat(filePath);
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
    throw new Error("Workspace inventory state file is not a real regular file.");
  }
  if (fileStat.size > WORKSPACE_INDEX_MAX_DOCUMENT_BYTES) throw new WorkspaceIndexTooLargeError();
  return readFileFromDisk(filePath, "utf8");
}

async function readWorkspaceIndexFromSandbox(sandbox: Sandbox): Promise<string> {
  if (typeof sandbox.readFileBytes === "function") {
    const bytes = await sandbox.readFileBytes(WORKSPACE_INDEX_FILE, WORKSPACE_INDEX_MAX_DOCUMENT_BYTES + 1);
    if (bytes.byteLength > WORKSPACE_INDEX_MAX_DOCUMENT_BYTES) throw new WorkspaceIndexTooLargeError();
    return Buffer.from(bytes).toString("utf8");
  }
  const content = await sandbox.readFile(WORKSPACE_INDEX_FILE);
  if (Buffer.byteLength(content, "utf8") > WORKSPACE_INDEX_MAX_DOCUMENT_BYTES) {
    throw new WorkspaceIndexTooLargeError();
  }
  return content;
}

async function readWorkspaceIndex(sandbox: Sandbox): Promise<string> {
  const root = workspaceStateRoot(sandbox);
  if (root !== undefined) {
    try {
      await validateWorkspaceIndexDiskPath(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  try {
    return await readWorkspaceIndexFromSandbox(sandbox);
  } catch (error) {
    if (error instanceof WorkspaceIndexTooLargeError) throw error;
    if (root === undefined) throw error;
    return readWorkspaceIndexFromDisk(path.join(root, WORKSPACE_INDEX_FILE));
  }
}

async function prepareWorkspaceIndexDirectory(sandbox: Sandbox): Promise<void> {
  if (!supportsWorkspaceInventoryPersistence(sandbox)) return;
  const root = workspaceStateRoot(sandbox);
  if (root === undefined) return;
  try {
    const directory = path.join(root, ".omega");
    await mkdir(directory, { recursive: true });
    const directoryStat = await lstat(directory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
      throw new Error("Workspace inventory state directory is not a real directory.");
    }
  } catch {
    // Read-only workspaces and malformed state remain usable in memory; persistence will fail closed.
  }
}

async function writeWorkspaceIndex(sandbox: Sandbox, content: string): Promise<void> {
  if (Buffer.byteLength(content, "utf8") > WORKSPACE_INDEX_MAX_DOCUMENT_BYTES) {
    throw new WorkspaceIndexTooLargeError();
  }
  const root = workspaceStateRoot(sandbox);
  if (root !== undefined) {
    try {
      await validateWorkspaceIndexDiskPath(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  try {
    await sandbox.writeFile(WORKSPACE_INDEX_FILE, content);
    return;
  } catch (error) {
    if (root === undefined) throw error;
    const directory = path.join(root, ".omega");
    await mkdir(directory, { recursive: true });
    const directoryStat = await lstat(directory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
      throw new Error("Workspace inventory state directory is not a real directory.");
    }
    const indexPath = path.join(directory, "workspace-index.json");
    try {
      const fileStat = await lstat(indexPath);
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
        throw new Error("Workspace inventory state file is not a real regular file.");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const temporaryPath = `${indexPath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      // O_EXCL prevents a pre-created temporary symlink from being followed. Renaming the verified
      // temporary file replaces a leaf symlink itself rather than writing through it.
      await writeFileToDisk(temporaryPath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
      await rename(temporaryPath, indexPath);
    } finally {
      await unlink(temporaryPath).catch(() => undefined);
    }
  }
}

function validWorkspaceIndexPath(candidate: unknown): candidate is string {
  if (typeof candidate !== "string" || candidate.length === 0 || candidate.length > WORKSPACE_INDEX_MAX_PATH_CHARS || /[\u0000-\u001f\u007f]/u.test(candidate)) return false;
  // Persisted paths are workspace-relative on every platform. Reject drive-qualified and
  // UNC/absolute spellings before normalizing separators so an index cannot manufacture a
  // path that a Windows sandbox would interpret outside its root.
  if (path.isAbsolute(candidate) || /^[A-Za-z]:/u.test(candidate) || candidate.startsWith("\\\\")) return false;
  const normalized = candidate.replace(/\\/g, "/");
  return normalized.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function validWorkspaceIndexTimestamp(value: unknown): value is string {
  return typeof value === "string" &&
    value.length <= 64 &&
    !/[\u0000-\u001f\u007f]/u.test(value) &&
    !Number.isNaN(Date.parse(value));
}

function validWorkspaceIndexSymbol(value: unknown): value is ChatWorkspaceSymbol {
  if (value === null || typeof value !== "object") return false;
  const symbol = value as Partial<ChatWorkspaceSymbol>;
  return typeof symbol.path === "string" && typeof symbol.language === "string" &&
    symbol.path.length <= WORKSPACE_INDEX_MAX_PATH_CHARS && symbol.language.length <= 32 &&
    !/[\u0000-\u001f\u007f]/u.test(symbol.language) &&
    (symbol.kind === "class" || symbol.kind === "function" || symbol.kind === "method" || symbol.kind === "type" || symbol.kind === "interface" || symbol.kind === "const") &&
    typeof symbol.name === "string" && symbol.name.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(symbol.name) &&
    typeof symbol.line === "number" && Number.isSafeInteger(symbol.line) && symbol.line > 0 &&
    typeof symbol.signature === "string" && symbol.signature.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(symbol.signature) && validWorkspaceIndexPath(symbol.path);
}

function validWorkspaceIndexEntry(value: unknown): value is WorkspaceIndexEntry {
  if (value === null || typeof value !== "object") return false;
  const entry = value as Partial<WorkspaceIndexEntry>;
  return validWorkspaceIndexPath(entry.path) &&
    (entry.kind === "file" || entry.kind === "directory" || entry.kind === "symlink" || entry.kind === "other") &&
    typeof entry.ignored === "boolean" &&
    (entry.size === undefined || (Number.isSafeInteger(entry.size) && entry.size >= 0)) &&
    (entry.modifiedAt === undefined || (typeof entry.modifiedAt === "string" && entry.modifiedAt.length <= 64)) &&
    (entry.hash === undefined || (typeof entry.hash === "string" && entry.hash.length <= 96)) &&
    (entry.symbolOmission === undefined || entry.symbolOmission === "large-file" || entry.symbolOmission === "symbol-file-limit" || entry.symbolOmission === "symbol-limit") &&
    (entry.symbols === undefined || (Array.isArray(entry.symbols) && entry.symbols.length <= WORKSPACE_INDEX_MAX_SYMBOLS &&
      entry.symbols.every((symbol) => validWorkspaceIndexSymbol(symbol) && symbol.path === entry.path)));
}

function validWorkspaceScanStats(value: unknown): value is WorkspaceScanStats {
  if (value === null || typeof value !== "object") return false;
  const stats = value as Record<string, unknown>;
  return typeof stats.scannedEntries === "number" && Number.isSafeInteger(stats.scannedEntries) && stats.scannedEntries >= 0 &&
    typeof stats.changedPaths === "number" && Number.isSafeInteger(stats.changedPaths) && stats.changedPaths >= 0 &&
    typeof stats.removedPaths === "number" && Number.isSafeInteger(stats.removedPaths) && stats.removedPaths >= 0 &&
    typeof stats.ignoredPaths === "number" && Number.isSafeInteger(stats.ignoredPaths) && stats.ignoredPaths >= 0 &&
    typeof stats.truncated === "boolean" &&
    (stats.depthLimited === undefined || typeof stats.depthLimited === "boolean");
}

function sameWorkspaceFileMetadata(left: WorkspaceIndexEntry | undefined, right: WorkspaceIndexEntry): boolean {
  return left !== undefined &&
    left.kind === right.kind &&
    left.size === right.size &&
    left.modifiedAt === right.modifiedAt &&
    left.ignored === right.ignored;
}

function workspaceChildPath(parent: string, name: string): string {
  return parent === "." ? name : `${parent}/${name}`;
}

async function listWorkspaceDirectory(
  sandbox: Sandbox,
  dir: string,
  maxEntries: number
): Promise<{ readonly entries: readonly SandboxDirectoryEntry[]; readonly complete: boolean }> {
  if (typeof sandbox.listEntriesBounded === "function") {
    const listing = await sandbox.listEntriesBounded(dir, {
      maxEntries,
      maxFileMetadataEntries: maxEntries,
      deadlineAtMs: Date.now() + WORKSPACE_INDEX_DIRECTORY_DEADLINE_MS
    });
    return {
      entries: [...listing.entries].sort((left, right) => left.name.localeCompare(right.name)),
      complete: listing.complete && !listing.truncated
    };
  }
  if (typeof sandbox.listEntries === "function") {
    const entries = [...await sandbox.listEntries(dir, { maxFileMetadataEntries: maxEntries })]
      .sort((left, right) => left.name.localeCompare(right.name));
    return { entries, complete: entries.length <= maxEntries };
  }
  const names = [...await sandbox.listFiles(dir)].sort((left, right) => left.localeCompare(right));
  const complete = names.length <= maxEntries;
  const entries: SandboxDirectoryEntry[] = [];
  for (const name of names.slice(0, maxEntries)) {
    const child = workspaceChildPath(dir, name);
    let kind: SandboxDirectoryEntry["kind"] = "file";
    try {
      await sandbox.listFiles(child);
      kind = "directory";
    } catch {
      // A name that cannot be listed is treated as a file; read errors are handled by the scanner.
    }
    entries.push({ name, kind });
  }
  return { entries, complete };
}

function hashWorkspaceBytes(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

async function readWorkspaceFileForIndex(
  sandbox: Sandbox,
  filePath: string,
  knownSize?: number
): Promise<{ readonly hash?: string; readonly text?: string; readonly bytes: number }> {
  if (typeof sandbox.readFileBytes === "function") {
    const bytes = await sandbox.readFileBytes(filePath, WORKSPACE_INDEX_MAX_FILE_BYTES + 1);
    const complete = bytes.byteLength <= WORKSPACE_INDEX_MAX_FILE_BYTES;
    return {
      ...(complete ? { hash: hashWorkspaceBytes(bytes) } : { hash: `metadata:${bytes.byteLength}:truncated` }),
      ...(bytes.includes(0) ? {} : { text: Buffer.from(bytes).toString("utf8") }),
      bytes: bytes.byteLength
    };
  }
  // The legacy text-only sandbox API has no bounded read primitive. Metadata is enough to
  // preserve the large-file omission without loading an arbitrarily large file into memory.
  if (knownSize !== undefined && knownSize > WORKSPACE_INDEX_MAX_FILE_BYTES) {
    return { hash: `metadata:${knownSize}:truncated`, bytes: knownSize };
  }
  const text = await sandbox.readFile(filePath);
  const bytes = Buffer.byteLength(text, "utf8");
  return {
    ...(bytes <= WORKSPACE_INDEX_MAX_FILE_BYTES ? { hash: hashWorkspaceBytes(Buffer.from(text, "utf8")) } : { hash: `metadata:${bytes}:truncated` }),
    ...(text.includes("\0") ? {} : { text }),
    bytes
  };
}

class WorkspaceInventory {
  private readonly persistent: boolean;
  private loaded = false;
  private hasPersistentIndex = false;
  private indexedAt: string | undefined;
  private entries = new Map<string, WorkspaceIndexEntry>();
  private truncated = false;
  private depthLimited = false;
  private stats: WorkspaceScanStats = {
    scannedEntries: 0,
    changedPaths: 0,
    removedPaths: 0,
    ignoredPaths: 0,
    truncated: false,
    depthLimited: false
  };
  private scanRequested = false;
  private scanPromise: Promise<void> | undefined;
  private scanAbortController: AbortController | undefined;

  constructor(private readonly sandbox: Sandbox) {
    this.persistent = supportsWorkspaceInventoryPersistence(sandbox);
  }

  async snapshot(options: WorkspaceSnapshotOptions = {}): Promise<WorkspaceInventorySnapshot> {
    await this.load();
    await prepareWorkspaceIndexDirectory(this.sandbox);
    if (options.refresh) this.scanRequested = false;
    // A turn's signal must not cancel the session-wide scan. An already-aborted request simply
    // observes the current inventory; the next request can start a fresh scan.
    if (!this.scanRequested && options.signal?.aborted !== true) this.startScan();
    if (options.waitForReady && this.scanPromise !== undefined) {
      await this.waitForScan(options.signal);
    }
    return this.currentSnapshot();
  }

  async waitForScan(signal?: AbortSignal): Promise<void> {
    const scan = this.scanPromise;
    if (scan === undefined || signal?.aborted === true) return;
    if (signal === undefined) {
      await scan;
      return;
    }
    await Promise.race([
      scan,
      new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      })
    ]);
  }

  cancelScan(): void {
    this.scanAbortController?.abort();
  }

  scanPromiseIsIdle(): boolean {
    return this.scanPromise === undefined;
  }

  private currentSnapshot(): WorkspaceInventorySnapshot {
    const scanInProgress = this.scanPromise !== undefined;
    const source: ChatWorkspaceInventoryStatus["source"] = this.entries.size > 0
      ? (this.hasPersistentIndex ? "persistent" : "memory")
      : "empty";
    return {
      entries: [...this.entries.values()].sort((left, right) => left.path.localeCompare(right.path)),
      status: {
        status: scanInProgress ? "warming" : "ready",
        source,
        scanInProgress,
        ...(this.indexedAt !== undefined ? { indexedAt: this.indexedAt } : {}),
        scannedEntries: this.stats.scannedEntries,
        changedPaths: this.stats.changedPaths,
        removedPaths: this.stats.removedPaths,
        ignoredPaths: this.stats.ignoredPaths,
        truncated: this.truncated,
        depthLimited: this.depthLimited
      }
    };
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.persistent) return;
    try {
      const parsed: unknown = JSON.parse(await readWorkspaceIndex(this.sandbox));
      if (parsed === null || typeof parsed !== "object") return;
      const document = parsed as Partial<WorkspaceIndexDocument>;
      if (document.protocol !== WORKSPACE_INDEX_PROTOCOL || !Array.isArray(document.entries) || document.entries.length > WORKSPACE_INDEX_MAX_ENTRIES) return;
      const validEntries = document.entries.filter(validWorkspaceIndexEntry).map((entry) => {
        // Ignore decisions are defense-in-depth: the index is workspace state and can be edited
        // independently of this process. Recompute the policy before a warm map is exposed.
        if (entry.ignored || isWorkspaceMapAutoContextPath(entry.path)) return entry;
        return { ...entry, ignored: true };
      });
      const scan = validWorkspaceScanStats(document.scan) ? document.scan : undefined;
      this.entries = new Map(validEntries.map((entry) => [entry.path, entry]));
      this.indexedAt = validWorkspaceIndexTimestamp(document.indexedAt) ? document.indexedAt : undefined;
      this.truncated = document.truncated === true;
      this.depthLimited = document.depthLimited === true || scan?.depthLimited === true;
      this.hasPersistentIndex = true;
      this.stats = scan ?? {
        scannedEntries: this.entries.size,
        changedPaths: 0,
        removedPaths: 0,
        ignoredPaths: this.countIgnored(),
        truncated: this.truncated,
        depthLimited: this.depthLimited
      };
    } catch {
      // A missing or partially written index is a cold start; the scan repairs it.
    }
  }

  private countIgnored(): number {
    return [...this.entries.values()].filter((entry) => entry.ignored).length;
  }

  private startScan(): void {
    this.scanRequested = true;
    if (this.scanPromise !== undefined) return;
    const controller = new AbortController();
    this.scanAbortController = controller;
    const scan = this.scan(controller.signal)
      .catch(() => {
        // A failed or cancelled scan must be retryable without requiring /map-refresh.
        this.scanRequested = false;
      })
      .finally(() => {
        this.scanPromise = undefined;
        this.scanAbortController = undefined;
      });
    this.scanPromise = scan;
  }

  private async scan(signal?: AbortSignal): Promise<void> {
    const previous = this.entries;
    const next = new Map<string, WorkspaceIndexEntry>();
    const stack: Array<{ readonly dir: string; readonly depth: number }> = [{ dir: ".", depth: 0 }];
    let totalReadBytes = 0;
    let changedPaths = 0;
    let truncated = false;
    let depthLimited = false;
    let scanIncomplete = false;
    let symbolFiles = 0;
    let symbolCount = 0;
    const observedPaths = new Set<string>();
    const preservePrefixes = new Set<string>();
    const checkCancelled = (): void => {
      if (signal?.aborted) throw new DOMException("Workspace inventory scan cancelled", "AbortError");
    };
    const preserveCurrentAndPending = (currentDir: string): void => {
      preservePrefixes.add(currentDir);
      for (const pending of stack) preservePrefixes.add(pending.dir);
    };
    const isPreservedPath = (candidate: string): boolean => [...preservePrefixes].some((prefix) =>
      prefix === "." || candidate === prefix || candidate.startsWith(`${prefix}/`)
    );

    while (stack.length > 0) {
      checkCancelled();
      const current = stack.shift()!;
      if (next.size >= WORKSPACE_INDEX_MAX_ENTRIES) {
        truncated = true;
        preserveCurrentAndPending(current.dir);
        break;
      }
      let children: readonly SandboxDirectoryEntry[];
      try {
        const listing = await listWorkspaceDirectory(
          this.sandbox,
          current.dir,
          Math.max(1, WORKSPACE_INDEX_MAX_ENTRIES - next.size)
        );
        children = listing.entries;
        if (!listing.complete) {
          scanIncomplete = true;
          truncated = true;
          preservePrefixes.add(current.dir);
        }
      } catch {
        scanIncomplete = true;
        truncated = true;
        preservePrefixes.add(current.dir);
        continue;
      }
      for (const child of children) {
        checkCancelled();
        if (next.size >= WORKSPACE_INDEX_MAX_ENTRIES) {
          truncated = true;
          preserveCurrentAndPending(current.dir);
          break;
        }
        const relativePath = workspaceChildPath(current.dir, child.name);
        if (!validWorkspaceIndexPath(relativePath)) {
          scanIncomplete = true;
          truncated = true;
          preservePrefixes.add(current.dir);
          continue;
        }
        observedPaths.add(relativePath);
        const ignored = !isWorkspaceMapAutoContextPath(relativePath);
        const entry: WorkspaceIndexEntry = {
          path: relativePath,
          kind: child.kind,
          ...(child.size !== undefined ? { size: child.size } : {}),
          ...(child.modifiedAt !== undefined ? { modifiedAt: child.modifiedAt } : {}),
          ignored
        };
        if (child.kind === "directory") {
          next.set(relativePath, entry);
          if (!ignored && current.depth < WORKSPACE_INDEX_MAX_DEPTH) {
            stack.push({ dir: relativePath, depth: current.depth + 1 });
          } else if (!ignored && current.depth >= WORKSPACE_INDEX_MAX_DEPTH) {
            // The depth cap is intentional. Preserve only this unvisited subtree so an
            // unrelated incomplete directory cannot disable pruning everywhere.
            depthLimited = true;
            preservePrefixes.add(relativePath);
          }
          continue;
        }
        if (child.kind !== "file" || ignored) {
          next.set(relativePath, entry);
          continue;
        }
        const old = previous.get(relativePath);
        if (sameWorkspaceFileMetadata(old, entry) && old?.hash !== undefined && (entry.size !== undefined || entry.modifiedAt !== undefined)) {
          next.set(relativePath, old);
          continue;
        }
        changedPaths += 1;
        let indexed = entry;
        try {
          const read = await readWorkspaceFileForIndex(this.sandbox, relativePath, entry.size);
          totalReadBytes += read.bytes;
          const symbols = read.text !== undefined && read.text.length <= WORKSPACE_MAP_MAX_SYMBOL_FILE_CHARS &&
            symbolFiles < WORKSPACE_INDEX_MAX_SYMBOL_FILES && symbolCount < WORKSPACE_INDEX_MAX_SYMBOLS
            ? extractWorkspaceSymbols(relativePath, languageForPath(relativePath) ?? "", read.text)
            : [];
          if (languageForPath(relativePath) !== undefined && read.text === undefined && read.bytes > WORKSPACE_MAP_MAX_SYMBOL_FILE_CHARS) {
            indexed = { ...indexed, ...(read.hash !== undefined ? { hash: read.hash } : {}), symbolOmission: "large-file" };
          } else if (languageForPath(relativePath) !== undefined && read.text !== undefined) {
            if (read.text.length > WORKSPACE_MAP_MAX_SYMBOL_FILE_CHARS) {
              indexed = { ...indexed, ...(read.hash !== undefined ? { hash: read.hash } : {}), symbolOmission: "large-file" };
            } else if (symbolFiles >= WORKSPACE_INDEX_MAX_SYMBOL_FILES) {
              indexed = { ...indexed, ...(read.hash !== undefined ? { hash: read.hash } : {}), symbolOmission: "symbol-file-limit" };
            } else if (symbolCount + symbols.length > WORKSPACE_INDEX_MAX_SYMBOLS) {
              indexed = { ...indexed, ...(read.hash !== undefined ? { hash: read.hash } : {}), symbolOmission: "symbol-limit" };
            } else {
              symbolFiles += 1;
              symbolCount += symbols.length;
              indexed = { ...indexed, ...(read.hash !== undefined ? { hash: read.hash } : {}), symbols };
            }
          } else {
            indexed = { ...indexed, ...(read.hash !== undefined ? { hash: read.hash } : {}) };
          }
        } catch {
          // Keep metadata for a file that disappeared or is unreadable; its path was observed,
          // so an unreadable file does not make sibling deletions unsafe to prune.
        }
        next.set(relativePath, indexed);
        if (totalReadBytes >= WORKSPACE_INDEX_MAX_TOTAL_READ_BYTES) {
          truncated = true;
          preserveCurrentAndPending(current.dir);
          break;
        }
      }
      if (next.size >= WORKSPACE_INDEX_MAX_ENTRIES || totalReadBytes >= WORKSPACE_INDEX_MAX_TOTAL_READ_BYTES) {
        truncated = true;
        preserveCurrentAndPending(current.dir);
        break;
      }
    }

    const indexedAt = new Date().toISOString();
    // Preserve only paths below directories that were not fully observed. A failed or
    // budget-limited subtree stays intact, while fully listed siblings still prune deletions.
    for (const [candidate, entry] of previous) {
      if (!observedPaths.has(candidate) && !next.has(candidate) && isPreservedPath(candidate)) {
        next.set(candidate, entry);
      }
    }
    const boundedEntries = [...next.values()]
      .sort((left, right) => left.path.localeCompare(right.path))
      .slice(0, WORKSPACE_INDEX_MAX_ENTRIES);
    const bounded = new Map(boundedEntries.map((entry) => [entry.path, entry]));
    const removedPaths = [...previous.keys()].filter((candidate) => !bounded.has(candidate) && !isPreservedPath(candidate)).length;
    this.entries = bounded;
    this.indexedAt = indexedAt;
    this.truncated = truncated || scanIncomplete;
    this.depthLimited = depthLimited;
    this.stats = {
      scannedEntries: bounded.size,
      changedPaths,
      removedPaths,
      ignoredPaths: this.countIgnored(),
      truncated: this.truncated,
      depthLimited: this.depthLimited
    };
    if (this.persistent) {
      const document: WorkspaceIndexDocument = {
        protocol: WORKSPACE_INDEX_PROTOCOL,
        indexedAt,
        entries: [...bounded.values()],
        truncated: this.truncated,
        depthLimited: this.depthLimited,
        scan: this.stats
      };
      try {
        await writeWorkspaceIndex(this.sandbox, `${JSON.stringify(document)}\n`);
        this.hasPersistentIndex = true;
      } catch {
        // The map remains useful in memory when the workspace is read-only, but it is no
        // longer accurate to claim that the current snapshot is persistent.
        this.hasPersistentIndex = false;
      }
    }
  }
}

function workspaceInventoryFor(sandbox: Sandbox): WorkspaceInventory {
  const existing = workspaceInventories.get(sandbox);
  if (existing !== undefined) return existing;
  const inventory = new WorkspaceInventory(sandbox);
  workspaceInventories.set(sandbox, inventory);
  return inventory;
}

export async function flushWorkspaceInventories(
  sandbox: Sandbox,
  options: { readonly timeoutMs?: number } = {}
): Promise<void> {
  const inventory = workspaceInventories.get(sandbox);
  if (inventory === undefined) return;
  const pending = inventory.waitForScan();
  const timeoutMs = Math.max(0, options.timeoutMs ?? 2_000);
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    pending,
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, timeoutMs);
      timer.unref?.();
    })
  ]);
  if (timer !== undefined) clearTimeout(timer);
  if (timedOut) {
    // Dispose is bounded by the TUI's exit deadline. Cancel only this session's scan rather
    // than interrupting another chat runtime that happens to be closing concurrently.
    inventory.cancelScan();
  }
}

async function workspaceSourcesFromInventory(
  sandbox: Sandbox,
  entries: readonly WorkspaceIndexEntry[]
): Promise<Map<string, string>> {
  const sources = new Map<string, string>();
  let symbolFiles = 0;
  for (const entry of entries) {
    if (entry.ignored || !isWorkspaceMapAutoContextPath(entry.path) || entry.kind !== "file" || languageForPath(entry.path) === undefined) continue;
    let raw: string | undefined;
    try {
      if (typeof sandbox.readFileBytes === "function") {
        const bytes = await sandbox.readFileBytes(entry.path, WORKSPACE_MAP_MAX_SYMBOL_FILE_CHARS + 1);
        if (bytes.length <= WORKSPACE_MAP_MAX_SYMBOL_FILE_CHARS && !bytes.includes(0)) {
          raw = Buffer.from(bytes).toString("utf8");
        }
      } else {
        const candidate = await sandbox.readFile(entry.path);
        if (candidate.length <= WORKSPACE_MAP_MAX_SYMBOL_FILE_CHARS && !candidate.includes("\0")) raw = candidate;
      }
    } catch {
      continue;
    }
    symbolFiles += 1;
    if (raw !== undefined) sources.set(entry.path, raw);
    if (symbolFiles >= WORKSPACE_MAP_MAX_SYMBOL_FILES) break;
  }
  return sources;
}

async function workspaceMapFromInventory(
  sandbox: Sandbox,
  snapshot: WorkspaceInventorySnapshot,
  queryInput?: string
): Promise<ChatWorkspaceMap> {
  const allEntries = snapshot.entries.filter((entry) => !entry.ignored && isWorkspaceMapAutoContextPath(entry.path)).map((entry) => entry.path);
  const filtered = allEntries.slice(0, WORKSPACE_MAP_MAX_ENTRIES);
  const symbols = snapshot.entries.filter((entry) => !entry.ignored && isWorkspaceMapAutoContextPath(entry.path)).flatMap((entry) => entry.symbols ?? []);
  const query = normalizeWorkspaceMapQuery(queryInput);
  const matchedEntries = query !== undefined
    ? rankWorkspaceMapEntries(filtered, query).slice(0, WORKSPACE_MAP_MAX_ENTRIES)
    : filtered;
  const matchedSymbols = query !== undefined
    ? rankWorkspaceMapSymbols(symbols, query).slice(0, WORKSPACE_MAP_MAX_SYMBOLS)
    : symbols.slice(0, WORKSPACE_MAP_MAX_SYMBOLS);
  const sources = query !== undefined ? await workspaceSourcesFromInventory(sandbox, snapshot.entries) : new Map<string, string>();
  const omitted: ChatWorkspaceMapOmission[] = [];
  const omittedByKind = new Map<ChatWorkspaceMapOmission["kind"], number>();
  for (const entry of snapshot.entries) {
    if (entry.symbolOmission !== undefined) {
      omittedByKind.set(entry.symbolOmission, (omittedByKind.get(entry.symbolOmission) ?? 0) + 1);
    }
  }
  if (snapshot.entries.filter((entry) => !entry.ignored).length > filtered.length || snapshot.status.truncated) {
    omitted.push({ kind: "entry-limit", reason: "workspace map entry list capped; use /ls <dir> for details", count: 1 });
  }
  for (const kind of ["large-file", "symbol-file-limit", "symbol-limit"] as const) {
    const count = omittedByKind.get(kind) ?? 0;
    if (count > 0) omitted.push({ kind, reason: "workspace inventory omitted bounded symbol metadata", count });
  }
  const allOmitted = omitted;
  return {
    protocol: "omega-chat-workspace-map/v0",
    entries: matchedEntries,
    symbols: matchedSymbols,
    ...(query !== undefined ? { impact: workspaceSymbolImpact(symbols, sources, query.input) } : {}),
    ...(query !== undefined
      ? {
          query: {
            input: query.input,
            normalized: query.normalized,
            totalEntries: filtered.length,
            totalSymbols: symbols.length,
            matchedEntries: matchedEntries.length,
            matchedSymbols: matchedSymbols.length
          }
        }
      : {}),
    inventory: snapshot.status,
    omitted: allOmitted,
    repairLinks: workspaceMapRepairLinks(matchedEntries, matchedSymbols, allOmitted, query?.input),
    generatedAt: snapshot.status.indexedAt ?? new Date().toISOString(),
    truncated: snapshot.status.truncated || allEntries.length > filtered.length
  };
}

async function buildLegacyWorkspaceMap(sandbox: LocalSandbox, queryInput?: string): Promise<ChatWorkspaceMap> {
  const entries = await collectWorkspaceMapEntries(sandbox, ".", 0, []);
  const filtered = entries.slice(0, WORKSPACE_MAP_MAX_ENTRIES);
  const sources = new Map<string, string>();
  const { symbols, omitted } = await collectWorkspaceSymbols(sandbox, filtered, queryInput?.trim() ? sources : undefined);
  const query = normalizeWorkspaceMapQuery(queryInput);
  const matchedEntries = query !== undefined
    ? rankWorkspaceMapEntries(filtered, query).slice(0, WORKSPACE_MAP_MAX_ENTRIES)
    : filtered;
  const matchedSymbols = query !== undefined
    ? rankWorkspaceMapSymbols(symbols, query).slice(0, WORKSPACE_MAP_MAX_SYMBOLS)
    : symbols;
  const entryOmitted = entries.length > filtered.length
    ? [{
        kind: "entry-limit" as const,
        reason: "workspace map entry list capped; use /ls <dir> for details",
        count: entries.length - filtered.length
      }]
    : [];
  const allOmitted = [...entryOmitted, ...omitted];
  return {
    protocol: "omega-chat-workspace-map/v0",
    entries: matchedEntries,
    symbols: matchedSymbols,
    ...(query !== undefined ? { impact: workspaceSymbolImpact(symbols, sources, query.input) } : {}),
    ...(query !== undefined
      ? {
          query: {
            input: query.input,
            normalized: query.normalized,
            totalEntries: filtered.length,
            totalSymbols: symbols.length,
            matchedEntries: matchedEntries.length,
            matchedSymbols: matchedSymbols.length
          }
        }
      : {}),
    omitted: allOmitted,
    repairLinks: workspaceMapRepairLinks(matchedEntries, matchedSymbols, allOmitted, query?.input),
    generatedAt: new Date().toISOString(),
    truncated: entries.length > filtered.length
  };
}

export async function buildWorkspaceMap(
  sandbox: LocalSandbox,
  queryInput?: string,
  options: { readonly waitForInventory?: boolean; readonly refresh?: boolean; readonly signal?: AbortSignal } = {}
): Promise<ChatWorkspaceMap> {
  if (!supportsWorkspaceInventoryPersistence(sandbox)) {
    return buildLegacyWorkspaceMap(sandbox, queryInput);
  }
  const snapshot = await workspaceInventoryFor(sandbox).snapshot({
    waitForReady: options.waitForInventory !== false,
    ...(options.refresh !== undefined ? { refresh: options.refresh } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {})
  });
  if (options.waitForInventory === false && snapshot.entries.length === 0 && snapshot.status.source === "empty") {
    // Keep the first cold map useful while the persistent inventory warms. The bounded legacy view is
    // only a cold-start fallback; later maps consume the saved index and never rediscover the tree here.
    const coldMap = await buildLegacyWorkspaceMap(sandbox, queryInput);
    return { ...coldMap, inventory: snapshot.status };
  }
  return workspaceMapFromInventory(sandbox, snapshot, queryInput);
}

export async function searchWorkspaceInventory(
  sandbox: Sandbox,
  queryInput: string,
  pathInput?: string,
  maxHits = 50,
  signal?: AbortSignal
): Promise<{
  readonly query: string;
  readonly path: string;
  readonly matches: readonly WorkspaceIndexEntry[];
  readonly total: number;
  readonly truncated: boolean;
  readonly inventory: ChatWorkspaceInventoryStatus;
}> {
  const snapshot = await workspaceInventoryFor(sandbox).snapshot({
    waitForReady: false,
    ...(signal !== undefined ? { signal } : {})
  });
  const query = queryInput.trim().toLowerCase();
  const prefix = pathInput?.trim().replace(/\\/g, "/").replace(/^\.\//u, "") ?? "";
  const matches = snapshot.entries
    .filter((entry) => !entry.ignored && isWorkspaceMapAutoContextPath(entry.path) && (prefix.length === 0 || entry.path === prefix || entry.path.startsWith(`${prefix}/`)))
    .filter((entry) => entry.path.toLowerCase().includes(query))
    .sort((left, right) => left.path.localeCompare(right.path));
  const bounded = Number.isFinite(maxHits)
    ? Math.max(1, Math.min(200, Math.floor(maxHits)))
    : 50;
  return {
    query: queryInput,
    path: pathInput?.trim() ?? ".",
    matches: matches.slice(0, bounded),
    total: matches.length,
    truncated: matches.length > bounded || snapshot.status.truncated,
    inventory: snapshot.status
  };
}

export function formatWorkspaceMap(
  map: ChatWorkspaceMap,
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary
): string {
  if (json) {
    return `${JSON.stringify({ map: { ...map, ...(workflow !== undefined ? { workflow } : {}) } })}\n`;
  }
  const rows = map.entries.slice(0, 80).map((entry) => `    ${entry}`).join("\n");
  const more = map.entries.length > 80 ? `\n    … ${map.entries.length - 80} more` : "";
  const symbolRows = map.symbols.slice(0, 32).map((symbol) => `    ${symbol.path}:${symbol.line}  ${symbol.kind} ${symbol.name}`).join("\n");
  const symbolMore = map.symbols.length > 32 ? `\n    … ${map.symbols.length - 32} more symbols` : "";
  const truncated = map.truncated ? "\n    (workspace map capped; use /ls <dir> for details)" : "";
  const query = map.query !== undefined
    ? `\n  query: ${map.query.input} (${map.query.matchedEntries}/${map.query.totalEntries} entries · ${map.query.matchedSymbols}/${map.query.totalSymbols} symbols matched)`
    : "";
  const inventory = map.inventory !== undefined
    ? `\n  inventory: ${map.inventory.status}${map.inventory.scanInProgress ? " (background scan)" : ""} · ${map.inventory.source} · ${map.inventory.scannedEntries} paths`
    : "";
  const omitted = map.omitted.length > 0
    ? `\n    (${map.omitted.map((item) => `${item.count} ${item.kind}`).join(", ")} omitted)`
    : "";
  const repairs = map.repairLinks.slice(0, 5).map((link) => `    ${link.command.padEnd(24)} ${link.reason}`).join("\n");
  const workflowLine = workflow !== undefined
    ? `\n  Workflow: ${formatWorkflowCockpitSummary(workflow)}`
    : "";
  return `\n  workspace map (${map.entries.length} entries · ${map.symbols.length} symbols · ${map.generatedAt.slice(0, 10)}):${inventory}${query}${workflowLine}\n${rows}${more}${truncated}${symbolRows.length > 0 ? `\n  symbols:\n${symbolRows}${symbolMore}` : ""}${omitted}${repairs.length > 0 ? `\n  repair links:\n${repairs}` : ""}\n`;
}

export async function loadPromptFromFile(rel: string, sandbox: LocalSandbox): Promise<LoadedPromptResult> {
  if (rel.length === 0) {
    return { ok: false, error: "/load <path> — load a workspace file as the next prompt." };
  }
  try {
    const raw = await sandbox.readFile(rel);
    const lines = countTextLines(raw);
    if (raw.length > LOAD_PROMPT_MAX_CHARS || lines > LOAD_PROMPT_MAX_LINES) {
      return {
        ok: false,
        reason: "prompt_too_large",
        error: `file exceeds prompt load limit: ${raw.length} chars / ${lines} lines (max ${LOAD_PROMPT_MAX_CHARS} chars / ${LOAD_PROMPT_MAX_LINES} lines)`,
        chars: raw.length,
        lines,
        limits: {
          maxChars: LOAD_PROMPT_MAX_CHARS,
          maxLines: LOAD_PROMPT_MAX_LINES
        }
      };
    }
    return { ok: true, prompt: raw, chars: raw.length, lines };
  } catch (error) {
    return { ok: false, error: `could not load ${rel}: ${(error instanceof Error ? error.message : String(error)).slice(0, 160)}` };
  }
}

export async function handleSaveLatestAssistant(
  rel: string,
  latestAssistantMessage: string,
  sandbox: LocalSandbox,
  io: ChatContextIo,
  json: boolean,
  options: {
    readonly workflow?: ChatWorkflowCockpitSummary;
    readonly force?: boolean;
    readonly recordUndo?: (delta: { readonly path: string; readonly before: string | null; readonly beforeBytes?: Uint8Array; readonly after: string }) => void;
  } = {}
): Promise<void> {
  const metadata = options.workflow !== undefined ? { workflow: options.workflow } : {};
  const workflow = options.workflow !== undefined
    ? `\n  Workflow: ${formatWorkflowCockpitSummary(options.workflow)}`
    : "";
  if (rel.length === 0) {
    writeOut(io, json
      ? `${JSON.stringify({ save: { ok: false, reason: "missing_path", ...metadata } })}\n`
      : `\n  /save <path> [--force] — save the latest assistant reply inside the workspace.${workflow}\n`);
    return;
  }
  if (latestAssistantMessage.length === 0) {
    writeOut(io, json
      ? `${JSON.stringify({ save: { ok: false, reason: "no_assistant_reply", ...metadata } })}\n`
      : `\n  Nothing to save yet (no completed assistant reply).${workflow}\n`);
    return;
  }
  let previousContent: ReturnType<typeof textAndBytes> | undefined;
  try {
    previousContent = textAndBytes(await sandbox.readFileBytes(rel));
  } catch {
    previousContent = undefined;
  }
  if (previousContent !== undefined && options.force !== true) {
    writeOut(io, json
      ? `${JSON.stringify({ save: { ok: false, path: rel, reason: "file_exists", error: `${rel} already exists; pass --force to overwrite.`, ...metadata } })}\n`
      : `\n  Refused to overwrite existing file ${rel}. Pass \`/save ${rel} --force\` to replace it.${workflow}\n`);
    return;
  }
  try {
    await sandbox.writeFile(rel, latestAssistantMessage);
    if (previousContent !== undefined) {
      options.recordUndo?.({ path: rel, before: previousContent.text, ...(previousContent.bytes !== undefined ? { beforeBytes: previousContent.bytes } : {}), after: latestAssistantMessage });
    }
    writeOut(io, json
      ? `${JSON.stringify({ save: { ok: true, path: rel, chars: latestAssistantMessage.length, ...(previousContent !== undefined ? { replaced: true, undoAvailable: options.recordUndo !== undefined } : {}), ...metadata } })}\n`
      : `\n  Saved latest assistant reply to ${rel} (${latestAssistantMessage.length} chars).${previousContent !== undefined && options.recordUndo !== undefined ? " Run /undo to restore the previous file." : ""}${workflow}\n`);
  } catch (error) {
    const detail = (error instanceof Error ? error.message : String(error)).slice(0, 160);
    writeOut(io, json
      ? `${JSON.stringify({ save: { ok: false, path: rel, error: detail, ...metadata } })}\n`
      : `\n  ⚠ could not save ${rel}: ${detail}${workflow}\n`);
  }
}

async function validateContextPath(rel: string, sandbox: LocalSandbox): Promise<void> {
  try {
    await sandbox.readFile(rel);
    return;
  } catch (error) {
    if (!isDirectoryError(error)) {
      throw error;
    }
  }
  await sandbox.listFiles(rel);
}

async function renderPinnedContextBlock(pin: ChatPinnedContext, sandbox: LocalSandbox): Promise<string> {
  try {
    const raw = await sandbox.readFile(pin.path);
    const lines = raw.split("\n");
    const truncated = lines.length > FILE_MENTION_MAX_LINES;
    const shown = truncated ? lines.slice(0, FILE_MENTION_MAX_LINES).join("\n") : raw;
    return `<pinned-file path="${pin.path}" mode="${pin.mode}"${truncated ? ` truncated="first-${FILE_MENTION_MAX_LINES}-lines"` : ""}>\n${shown}\n</pinned-file>`;
  } catch (error) {
    if (!isDirectoryError(error)) {
      throw error;
    }
  }
  const entries = await sandbox.listFiles(pin.path);
  const shown = entries.slice(0, DIR_MENTION_MAX_ENTRIES);
  const more = entries.length > DIR_MENTION_MAX_ENTRIES ? `\n… (${entries.length - DIR_MENTION_MAX_ENTRIES} more)` : "";
  return `<pinned-dir path="${pin.path}" mode="${pin.mode}">\n${shown.join("\n")}${more}\n</pinned-dir>`;
}

async function collectWorkspaceMapEntries(
  sandbox: LocalSandbox,
  dir: string,
  depth: number,
  out: string[]
): Promise<string[]> {
  if (depth > 4 || out.length >= WORKSPACE_MAP_COLLECT_LIMIT) {
    return out;
  }
  let entries: string[];
  try {
    entries = await sandbox.listFiles(dir);
  } catch {
    return out;
  }
  for (const entry of entries.sort()) {
    const rel = dir === "." ? entry : `${dir}/${entry}`;
    if (!isWorkspaceMapAutoContextPath(rel)) {
      continue;
    }
    out.push(rel);
    if (out.length >= WORKSPACE_MAP_COLLECT_LIMIT) {
      break;
    }
    try {
      await sandbox.listFiles(rel);
      await collectWorkspaceMapEntries(sandbox, rel, depth + 1, out);
    } catch {
      // File, not directory (or inaccessible); already recorded.
    }
  }
  return out;
}

async function collectWorkspaceSymbols(
  sandbox: LocalSandbox,
  entries: readonly string[],
  sources?: Map<string, string>
): Promise<{ readonly symbols: readonly ChatWorkspaceSymbol[]; readonly omitted: readonly ChatWorkspaceMapOmission[] }> {
  const symbols: ChatWorkspaceSymbol[] = [];
  const omitted: ChatWorkspaceMapOmission[] = [];
  let symbolFiles = 0;
  let symbolFileLimitOmitted = 0;
  for (const entry of entries) {
    const language = languageForPath(entry);
    if (language === undefined) {
      continue;
    }
    if (symbolFiles >= WORKSPACE_MAP_MAX_SYMBOL_FILES) {
      symbolFileLimitOmitted += 1;
      continue;
    }
    let raw: string;
    try {
      raw = await sandbox.readFile(entry);
    } catch {
      continue;
    }
    symbolFiles += 1;
    if (raw.length > WORKSPACE_MAP_MAX_SYMBOL_FILE_CHARS) {
      omitted.push({
        kind: "large-file",
        reason: "file skipped for symbol extraction because it exceeds the map symbol byte budget",
        count: 1
      });
      continue;
    }
    sources?.set(entry, raw);
    for (const symbol of extractWorkspaceSymbols(entry, language, raw)) {
      if (symbols.length >= WORKSPACE_MAP_MAX_SYMBOLS) {
        omitted.push({
          kind: "symbol-limit",
          reason: "workspace symbol list capped; narrow with /ls and @file line ranges",
          count: 1
        });
        return { symbols, omitted: appendSymbolFileLimitOmission(omitted, symbolFileLimitOmitted) };
      }
      symbols.push(symbol);
    }
  }
  return { symbols, omitted: appendSymbolFileLimitOmission(omitted, symbolFileLimitOmitted) };
}

function workspaceSymbolImpact(
  symbols: readonly ChatWorkspaceSymbol[],
  sources: ReadonlyMap<string, string>,
  target: string
) {
  const definitions = symbols.filter((symbol) => symbol.name === target);
  const paths = new Set(definitions.map((symbol) => symbol.path));
  const references: Array<{ path: string; line: number; column: number; name: string; candidates: readonly ChatWorkspaceSymbol[]; ambiguous: boolean }> = [];
  scan: for (const [path, raw] of sources) {
    if (definitions.length === 0) break;
    const lines = raw.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      for (const match of (lines[index] ?? "").matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
        const name = match[1]!;
        if (name !== target && !paths.has(path)) continue;
        const candidates = symbols.filter((symbol) => symbol.name === name);
        if (candidates.length === 0 || candidates.some((symbol) => symbol.path === path && symbol.line === index + 1)) continue;
        references.push({ path, line: index + 1, column: (match.index ?? 0) + 1, name, candidates, ambiguous: candidates.length > 1 });
        if (references.length >= 64) break scan;
      }
    }
  }
  const incoming = references.filter((reference) => reference.name === target);
  return {
    resolution: "lexical-unresolved" as const, scope: "target-file-not-function-body" as const, coverage: "bounded-inventory-only" as const,
    definitions, incoming, outgoing: references.filter((reference) => paths.has(reference.path)),
    tests: incoming.filter((reference) => /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]+\.py$|_test\.(?:py|go)$/.test(reference.path)),
    referenceLimitReached: references.length >= 64
  };
}

function appendSymbolFileLimitOmission(
  omitted: ChatWorkspaceMapOmission[],
  count: number
): readonly ChatWorkspaceMapOmission[] {
  if (count === 0) {
    return omitted;
  }
  return [
    ...omitted,
    {
      kind: "symbol-file-limit",
      reason: "symbol extraction file count capped for responsiveness",
      count
    }
  ];
}

function normalizeWorkspaceMapQuery(input: string | undefined): { readonly input: string; readonly normalized: string } | undefined {
  const trimmed = input?.trim();
  if (trimmed === undefined || trimmed.length === 0) {
    return undefined;
  }
  return { input: trimmed, normalized: normalizeMapSearchText(trimmed) };
}

function rankWorkspaceMapEntries(
  entries: readonly string[],
  query: { readonly normalized: string }
): readonly string[] {
  return entries
    .map((entry) => ({ entry, score: scoreMapEntry(entry, query.normalized) }))
    .filter((item): item is { readonly entry: string; readonly score: number } => item.score !== undefined)
    .sort((left, right) => left.score - right.score || left.entry.localeCompare(right.entry))
    .map((item) => item.entry);
}

function rankWorkspaceMapSymbols(
  symbols: readonly ChatWorkspaceSymbol[],
  query: { readonly normalized: string }
): readonly ChatWorkspaceSymbol[] {
  return symbols
    .map((symbol) => ({ symbol, score: scoreMapSymbol(symbol, query.normalized) }))
    .filter((item): item is { readonly symbol: ChatWorkspaceSymbol; readonly score: number } => item.score !== undefined)
    .sort((left, right) => left.score - right.score || left.symbol.path.localeCompare(right.symbol.path) || left.symbol.line - right.symbol.line)
    .map((item) => item.symbol);
}

function scoreMapEntry(entry: string, query: string): number | undefined {
  const normalized = normalizeMapSearchText(entry);
  const basename = normalizeMapSearchText(entry.split("/").at(-1) ?? entry);
  if (normalized === query || basename === query) return 0;
  if (basename.startsWith(query)) return 1;
  if (normalized.startsWith(query)) return 2;
  const basenameIndex = basename.indexOf(query);
  if (basenameIndex >= 0) return 10 + basenameIndex;
  const pathIndex = normalized.indexOf(query);
  return pathIndex >= 0 ? 40 + pathIndex : undefined;
}

function scoreMapSymbol(symbol: ChatWorkspaceSymbol, query: string): number | undefined {
  const name = normalizeMapSearchText(symbol.name);
  const signature = normalizeMapSearchText(symbol.signature);
  const path = normalizeMapSearchText(symbol.path);
  const kind = normalizeMapSearchText(symbol.kind);
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  const nameIndex = name.indexOf(query);
  if (nameIndex >= 0) return 8 + nameIndex;
  const signatureIndex = signature.indexOf(query);
  if (signatureIndex >= 0) return 24 + signatureIndex;
  const pathIndex = path.indexOf(query);
  if (pathIndex >= 0) return 48 + pathIndex;
  return kind.includes(query) ? 90 : undefined;
}

function normalizeMapSearchText(value: string): string {
  return value.toLowerCase().replace(/[_\-\s]+/g, "");
}

function workspaceMapRepairLinks(
  entries: readonly string[],
  symbols: readonly ChatWorkspaceSymbol[],
  omitted: readonly ChatWorkspaceMapOmission[],
  query?: string
): readonly ChatWorkspaceMapRepairLink[] {
  const links: ChatWorkspaceMapRepairLink[] = [
    {
      id: "map:refresh",
      effect: "refresh",
      command: query === undefined ? "/map-refresh --json" : `/map-refresh --query ${query} --json`,
      reason: query === undefined
        ? "rebuild the file/symbol map after edits or branch changes"
        : "rebuild this focused file/symbol query after edits or branch changes"
    },
    {
      id: "map:inspect-dir",
      effect: "inspect",
      command: "/ls <dir>",
      reason: "inspect a subdirectory before adding it to context"
    }
  ];
  if (entries.length > 0) {
    links.push(
      {
        id: "map:pin-editable",
        effect: "pin",
        command: "/add <path>",
        reason: "pin a relevant file or directory into future turns"
      },
      {
        id: "map:pin-readonly",
        effect: "pin",
        command: "/read-only <path>",
        reason: "pin reference-only context without making it an edit target"
      }
    );
  }
  const firstSymbol = symbols[0];
  if (firstSymbol !== undefined) {
    links.push({
      id: "map:narrow-symbol",
      effect: "narrow",
      command: `@${firstSymbol.path}:${firstSymbol.line}-${firstSymbol.line + 40}`,
      reason: "include a focused symbol-range mention instead of a whole file",
      path: firstSymbol.path
    });
  }
  if (omitted.length > 0) {
    links.push({
      id: "map:repair-omissions",
      effect: "narrow",
      command: "/ls <dir>",
      reason: "map was capped; narrow with a directory listing or focused @file line range"
    });
  }
  return links;
}

function languageForPath(path: string): string | undefined {
  if (/\.(tsx?|jsx?|mts|cts)$/.test(path)) return "typescript";
  if (/\.py$/.test(path)) return "python";
  if (/\.go$/.test(path)) return "go";
  if (/\.rs$/.test(path)) return "rust";
  return undefined;
}

function extractWorkspaceSymbols(path: string, language: string, raw: string): ChatWorkspaceSymbol[] {
  const symbols: ChatWorkspaceSymbol[] = [];
  const lines = raw.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("//") || trimmed.startsWith("#")) {
      continue;
    }
    const symbol = symbolFromLine(path, language, trimmed, index + 1);
    if (symbol !== undefined) {
      symbols.push(symbol);
    }
  }
  return symbols;
}

function symbolFromLine(path: string, language: string, line: string, lineNumber: number): ChatWorkspaceSymbol | undefined {
  switch (language) {
    case "typescript":
      return tsSymbolFromLine(path, line, lineNumber);
    case "python":
      return pythonSymbolFromLine(path, line, lineNumber);
    case "go":
      return goSymbolFromLine(path, line, lineNumber);
    case "rust":
      return rustSymbolFromLine(path, line, lineNumber);
    default:
      return undefined;
  }
}

function tsSymbolFromLine(path: string, line: string, lineNumber: number): ChatWorkspaceSymbol | undefined {
  const cleaned = line.replace(/^export\s+default\s+/, "export ");
  const classMatch = /^(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(cleaned);
  if (classMatch?.[1] !== undefined) return workspaceSymbol(path, "typescript", "class", classMatch[1], lineNumber, line);
  const interfaceMatch = /^(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/.exec(cleaned);
  if (interfaceMatch?.[1] !== undefined) return workspaceSymbol(path, "typescript", "interface", interfaceMatch[1], lineNumber, line);
  const typeMatch = /^(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\b/.exec(cleaned);
  if (typeMatch?.[1] !== undefined) return workspaceSymbol(path, "typescript", "type", typeMatch[1], lineNumber, line);
  const functionMatch = /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/.exec(cleaned);
  if (functionMatch?.[1] !== undefined) return workspaceSymbol(path, "typescript", "function", functionMatch[1], lineNumber, line);
  const constFunctionMatch = /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.exec(cleaned);
  if (constFunctionMatch?.[1] !== undefined) return workspaceSymbol(path, "typescript", "function", constFunctionMatch[1], lineNumber, line);
  const constMatch = /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\b/.exec(cleaned);
  if (constMatch?.[1] !== undefined) return workspaceSymbol(path, "typescript", "const", constMatch[1], lineNumber, line);
  return undefined;
}

function pythonSymbolFromLine(path: string, line: string, lineNumber: number): ChatWorkspaceSymbol | undefined {
  const classMatch = /^class\s+([A-Za-z_]\w*)/.exec(line);
  if (classMatch?.[1] !== undefined) return workspaceSymbol(path, "python", "class", classMatch[1], lineNumber, line);
  const functionMatch = /^(?:async\s+)?def\s+([A-Za-z_]\w*)/.exec(line);
  if (functionMatch?.[1] !== undefined) return workspaceSymbol(path, "python", "function", functionMatch[1], lineNumber, line);
  return undefined;
}

function goSymbolFromLine(path: string, line: string, lineNumber: number): ChatWorkspaceSymbol | undefined {
  const functionMatch = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/.exec(line);
  if (functionMatch?.[1] !== undefined) {
    return workspaceSymbol(path, "go", line.includes(")") && line.indexOf(")") < line.indexOf(functionMatch[1]) ? "method" : "function", functionMatch[1], lineNumber, line);
  }
  const typeMatch = /^type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/.exec(line);
  if (typeMatch?.[1] !== undefined) return workspaceSymbol(path, "go", "type", typeMatch[1], lineNumber, line);
  return undefined;
}

function rustSymbolFromLine(path: string, line: string, lineNumber: number): ChatWorkspaceSymbol | undefined {
  const functionMatch = /^(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/.exec(line);
  if (functionMatch?.[1] !== undefined) return workspaceSymbol(path, "rust", "function", functionMatch[1], lineNumber, line);
  const typeMatch = /^(?:pub\s+)?(?:struct|enum|trait|type)\s+([A-Za-z_]\w*)/.exec(line);
  if (typeMatch?.[1] !== undefined) return workspaceSymbol(path, "rust", "type", typeMatch[1], lineNumber, line);
  return undefined;
}

function workspaceSymbol(
  path: string,
  language: string,
  kind: ChatWorkspaceSymbol["kind"],
  name: string,
  line: number,
  signature: string
): ChatWorkspaceSymbol {
  return {
    path,
    language,
    kind,
    name,
    line,
    signature: truncateOneLine(signature, 160)
  };
}

function truncateOneLine(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, Math.max(0, max - 1))}…` : one;
}

function isDirectoryError(error: unknown): boolean {
  return error instanceof Error && error.message.toLowerCase().includes("directory");
}

function countTextLines(value: string): number {
  if (value.length === 0) {
    return 0;
  }
  return value.split("\n").length;
}

function writeOut(io: ChatContextIo, value: string): void {
  (io.stdout ?? process.stdout).write(value);
}
