import type { Stats } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { withPinnedParent } from "./confined-file-io.js";
import { loadDocuments, type LoadedDocument } from "./document-loaders.js";
import { matchGlob } from "./glob-match.js";

/** Limits and defaults that apply to {@link loadDirectory} and {@link iterateDirectory}. */
export const DIRECTORY_LOADER_LIMITS = Object.freeze({
  /** Default value of `maxFiles`. */
  defaultMaxFiles: 10_000,
  /** Largest accepted `maxFiles`. */
  maxFilesCeiling: 100_000,
  /** Default value of `concurrency`. */
  defaultConcurrency: 4,
  /** Largest accepted `concurrency`. */
  maxConcurrency: 32,
  /** Most entries accepted in `extensions`, `exclude` and `loaders`. */
  maxListEntries: 64,
  /** Longest accepted glob pattern or extension, in characters. */
  maxPatternLength: 256,
  /** Most entries (files, folders and skipped names) one walk visits, as a multiple of `maxFiles`. */
  entriesPerFile: 10
});

/** Why a file or folder was not loaded. */
export interface DirectorySkip {
  /** Path relative to the folder, with `/` separators. */
  path: string;
  /** The reason the entry was left out. */
  reason: "unsupported_extension" | "excluded" | "hidden" | "too_large" | "load_failed" | "outside_root" | "symlink";
}

/** Loads one file into documents; an entry in {@link DirectoryLoaderOptions.loaders} overrides the default for its extension. */
export type DirectoryFileLoader = (path: string) => Promise<LoadedDocument[]>;

/** Options for {@link loadDirectory} and {@link iterateDirectory}. */
export interface DirectoryLoaderOptions {
  /** Walk subfolders. Default true. */
  recursive?: boolean;
  /** Only these lowercase extensions, each starting with ".", load. At most 64. */
  extensions?: readonly string[];
  /** Glob patterns matched against the path relative to the folder. At most 64, each at most 256 characters. */
  exclude?: readonly string[];
  /** Load names that start with ".". Default false. */
  includeHidden?: boolean;
  /** Most files that may load, an integer from 1 to 100000. Default 10000. */
  maxFiles?: number;
  /** Files larger than this many bytes are skipped as `too_large`; the default loaders also read at most this many bytes. */
  maxFileBytes?: number;
  /** Per-extension loaders that override the defaults. */
  loaders?: Readonly<Record<string, DirectoryFileLoader>>;
  /** Extra metadata for each document, given the absolute file path. Built-in keys win on a clash. */
  fileMetadata?: (path: string) => Record<string, unknown>;
  /** What a failing file or subfolder does: "skip" records `load_failed` (default), "throw" rejects with `unreadable`. */
  onError?: "skip" | "throw";
  /** Files loaded at once, an integer from 1 to 32. Default 4. */
  concurrency?: number;
  /** Aborts the load; checked before each file. */
  signal?: AbortSignal;
  /** Follow symlinks that stay under the folder's real path; a second link to a folder already entered through a link is skipped as `symlink`. Default false. */
  followSymlinks?: boolean;
}

/** Documents from a folder, with the entries that were left out. */
export interface DirectoryLoadResult { documents: LoadedDocument[]; skipped: DirectorySkip[] }

/** Why a folder load stopped. */
export type DirectoryLoaderErrorCode = "invalid_option" | "too_many_files" | "unreadable" | "aborted";

const MESSAGES: Readonly<Record<DirectoryLoaderErrorCode, string>> = {
  invalid_option: "an option or the folder is not valid",
  too_many_files: "the folder holds more files or entries than maxFiles allows",
  unreadable: "a file or folder could not be loaded",
  aborted: "the load was aborted"
};

/** A folder load stopped. The message is fixed per `code` and holds no file text; `path` is relative to the folder. */
export class DirectoryLoaderError extends Error {
  /** Why the load stopped. */
  readonly code: DirectoryLoaderErrorCode;
  /** The relative path of the file or folder that failed, for `unreadable`. */
  declare readonly path?: string;

  constructor(code: DirectoryLoaderErrorCode, path?: string) {
    super(`Directory loader: ${MESSAGES[code]}${path === undefined ? "" : ` (${path})`}`);
    this.name = "DirectoryLoaderError";
    this.code = code;
    if (path !== undefined) Object.defineProperty(this, "path", { value: path, enumerable: true });
  }
}

const DEFAULT_LOADERS: Readonly<Record<string, DirectoryFileLoader>> = Object.freeze(
  Object.fromEntries([".txt", ".md", ".csv", ".json", ".jsonl", ".pdf", ".html", ".htm", ".docx", ".pptx"].map(
    extension => [extension, (path: string) => loadDocuments(path)] as const
  ))
);

interface Resolved {
  recursive: boolean;
  extensions: ReadonlySet<string> | undefined;
  exclude: readonly string[];
  includeHidden: boolean;
  maxFiles: number;
  maxFileBytes: number | undefined;
  loaders: ReadonlyMap<string, DirectoryFileLoader>;
  /** The default loader, which opens files without following links and so may be handed a pinned path. */
  builtIn: DirectoryFileLoader;
  fileMetadata: ((path: string) => Record<string, unknown>) | undefined;
  onError: "skip" | "throw";
  concurrency: number;
  signal: AbortSignal | undefined;
  followSymlinks: boolean;
}

function own(options: object, key: string): unknown {
  return Object.hasOwn(options, key) ? Reflect.get(options, key) : undefined;
}
function flag(options: object, key: string, fallback: boolean, factory: string): boolean {
  const value = own(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new TypeError(`${factory}: ${key} must be true or false.`);
  return value;
}
function integer(options: object, key: string, fallback: number | undefined, min: number, max: number): number | undefined {
  const value = own(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new DirectoryLoaderError("invalid_option");
  return value;
}
function extensionKey(value: unknown): string {
  const limit = DIRECTORY_LOADER_LIMITS.maxPatternLength;
  if (typeof value !== "string" || value.length < 2 || value.length > limit || value[0] !== "." || value !== value.toLowerCase()) throw new DirectoryLoaderError("invalid_option");
  return value;
}
function stringList(options: object, key: string, check: (value: unknown) => string): string[] | undefined {
  const value = own(options, key);
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new TypeError(`${key} must be an array`);
  if (value.length > DIRECTORY_LOADER_LIMITS.maxListEntries) throw new DirectoryLoaderError("invalid_option");
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i)) throw new TypeError(`${key} must not have holes`);
    out.push(check(value[i]));
  }
  return out;
}

function resolveOptions(options: DirectoryLoaderOptions, factory: string): Resolved {
  if (options === null || typeof options !== "object" || Array.isArray(options)) throw new TypeError("options must be an object");
  const recursive = flag(options, "recursive", true, factory);
  const includeHidden = flag(options, "includeHidden", false, factory);
  const followSymlinks = flag(options, "followSymlinks", false, factory);
  const extensions = stringList(options, "extensions", extensionKey);
  const exclude = stringList(options, "exclude", pattern => {
    if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > DIRECTORY_LOADER_LIMITS.maxPatternLength) throw new DirectoryLoaderError("invalid_option");
    return pattern;
  });
  const maxFiles = integer(options, "maxFiles", DIRECTORY_LOADER_LIMITS.defaultMaxFiles, 1, DIRECTORY_LOADER_LIMITS.maxFilesCeiling)!;
  const maxFileBytes = integer(options, "maxFileBytes", undefined, 0, Number.MAX_SAFE_INTEGER);
  const concurrency = integer(options, "concurrency", DIRECTORY_LOADER_LIMITS.defaultConcurrency, 1, DIRECTORY_LOADER_LIMITS.maxConcurrency)!;
  const onError = own(options, "onError") ?? "skip";
  if (onError !== "skip" && onError !== "throw") throw new TypeError("onError must be skip or throw");
  const fileMetadata = own(options, "fileMetadata");
  if (fileMetadata !== undefined && typeof fileMetadata !== "function") throw new TypeError("fileMetadata must be a function");
  const signal = own(options, "signal");
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError("signal must be an AbortSignal");
  const builtIn = (path: string): Promise<LoadedDocument[]> => loadDocuments(path, maxFileBytes === undefined ? {} : { maxBytes: maxFileBytes });
  const loaders = new Map<string, DirectoryFileLoader>(Object.keys(DEFAULT_LOADERS).map(extension => [extension, builtIn] as const));
  const custom = own(options, "loaders");
  if (custom !== undefined) {
    if (custom === null || typeof custom !== "object" || Array.isArray(custom)) throw new TypeError("loaders must be an object");
    const keys = Object.keys(custom);
    if (keys.length > DIRECTORY_LOADER_LIMITS.maxListEntries) throw new DirectoryLoaderError("invalid_option");
    for (const key of keys) {
      const loader: unknown = Reflect.get(custom, key);
      if (typeof loader !== "function") throw new TypeError("loaders entries must be functions");
      loaders.set(extensionKey(key), loader as DirectoryFileLoader);
    }
  }
  return {
    recursive, includeHidden, followSymlinks, maxFiles, maxFileBytes, concurrency, onError, loaders, builtIn,
    extensions: extensions === undefined ? undefined : new Set(extensions),
    exclude: exclude ?? [],
    fileMetadata: fileMetadata as Resolved["fileMetadata"],
    signal: signal as AbortSignal | undefined
  };
}

/** A planned file: `load` is its real path, and `dev`/`ino` the node it named, so a later swap is caught before and after loading. */
interface Candidate { relative: string; absolute: string; load: string; extension: string; dev: number; ino: number }
type Plan = { root: string; files: Candidate[]; skipped: DirectorySkip[]; overflow: boolean };

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new DirectoryLoaderError("aborted");
}
function within(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

async function plan(dir: string, options: Resolved, stopAtOverflow: boolean): Promise<Plan> {
  if (typeof dir !== "string" || dir.length === 0 || dir.includes("\0")) throw new DirectoryLoaderError("invalid_option");
  let rootReal: string;
  try {
    if (!(await stat(dir)).isDirectory()) throw new DirectoryLoaderError("invalid_option");
    rootReal = await realpath(dir);
  } catch (error) {
    throw error instanceof DirectoryLoaderError ? error : new DirectoryLoaderError("invalid_option");
  }
  const files: Candidate[] = [];
  const skipped: DirectorySkip[] = [];
  const skip = (path: string, reason: DirectorySkip["reason"]): void => { skipped.push({ path, reason }); };
  const excluded = (relative: string): boolean => options.exclude.some(pattern => matchGlob(pattern, [relative]).length > 0);
  const entryCeiling = options.maxFiles * DIRECTORY_LOADER_LIMITS.entriesPerFile;
  let entries = 0;
  let overflow = false;
  // Real paths of folders already entered through a symlink, so sibling links to one folder are walked once.
  const linked = new Set<string>();

  // `absoluteDir` is the caller's spelling; `realDir` the real path it had when planned, which every read goes through.
  async function walk(absoluteDir: string, realDir: string, relativeDir: string, ancestors: readonly string[]): Promise<void> {
    throwIfAborted(options.signal);
    let names: string[];
    try {
      if (await realpath(realDir) !== realDir) throw new Error("moved");
      names = await readdir(realDir);
    } catch {
      if (relativeDir === "" || options.onError === "throw") throw new DirectoryLoaderError("unreadable", relativeDir === "" ? "." : relativeDir);
      skip(relativeDir, "load_failed");
      return;
    }
    names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      if (overflow) return;
      entries += 1;
      if (entries > entryCeiling) throw new DirectoryLoaderError("too_many_files");
      const relative = relativeDir === "" ? name : `${relativeDir}/${name}`;
      const absolute = join(absoluteDir, name);
      if (name.startsWith(".") && !options.includeHidden) { skip(relative, "hidden"); continue; }
      if (excluded(relative)) { skip(relative, "excluded"); continue; }
      let info;
      try { info = await lstat(join(realDir, name)); } catch { skip(relative, "load_failed"); continue; }
      let real = join(realDir, name);
      let target = info;
      if (info.isSymbolicLink()) {
        if (!options.followSymlinks) { skip(relative, "symlink"); continue; }
        try {
          real = await realpath(real);
          target = await stat(real);
        } catch { skip(relative, "symlink"); continue; }
        if (!within(rootReal, real)) { skip(relative, "outside_root"); continue; }
      }
      if (target.isDirectory()) {
        if (!options.recursive) continue;
        if (ancestors.includes(real) || (info.isSymbolicLink() && linked.has(real))) { skip(relative, "symlink"); continue; }
        if (info.isSymbolicLink()) linked.add(real);
        await walk(absolute, real, relative, [...ancestors, real]);
        continue;
      }
      if (!target.isFile()) continue;
      const extension = extname(name).toLowerCase();
      if (!options.loaders.has(extension) || (options.extensions !== undefined && !options.extensions.has(extension))) { skip(relative, "unsupported_extension"); continue; }
      if (options.maxFileBytes !== undefined && target.size > options.maxFileBytes) { skip(relative, "too_large"); continue; }
      files.push({ relative, absolute: resolve(absolute), load: real, extension, dev: target.dev, ino: target.ino });
      if (stopAtOverflow && files.length > options.maxFiles) { overflow = true; return; }
    }
  }
  await walk(dir, rootReal, "", [rootReal]);
  const byPath = (a: { relative: string }, b: { relative: string }): number => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0);
  files.sort(byPath);
  return { root: rootReal, files, skipped, overflow: overflow || files.length > options.maxFiles };
}

type Event = { kind: "file"; path: string; documents: LoadedDocument[] } | { kind: "skip"; skip: DirectorySkip };

/** The planned file is still the same node at the same real path under the root; throws when anything moved. */
async function assertUnmoved(candidate: Candidate): Promise<Stats> {
  const info = await lstat(candidate.load);
  if (!info.isFile() || info.dev !== candidate.dev || info.ino !== candidate.ino || (await realpath(candidate.load)) !== candidate.load) {
    throw new Error("moved");
  }
  return info;
}

async function loadOne(candidate: Candidate, root: string, options: Resolved): Promise<Event> {
  throwIfAborted(options.signal);
  let documents: LoadedDocument[];
  let info;
  try {
    // Checked before and after the loader runs: a folder swapped for a link in between is not loaded from.
    info = await assertUnmoved(candidate);
    const loader = options.loaders.get(candidate.extension)!;
    // A built-in loader reads through the planned folder, held open (by descriptor on Linux), so a folder flipped to a
    // link and back while it reads is never walked. A custom loader is handed the real path, as documented.
    const result: unknown = loader === options.builtIn
      ? await withPinnedParent(root, candidate.load, async ({ at, real }, name) => {
        if (real !== dirname(candidate.load)) throw new Error("moved");
        return loader(at(name));
      })
      : await loader(candidate.load);
    if (!Array.isArray(result)) throw new Error("loader result");
    await assertUnmoved(candidate);
    documents = result as LoadedDocument[];
  } catch (error) {
    if (options.signal?.aborted) throw new DirectoryLoaderError("aborted");
    if (options.onError === "throw") throw new DirectoryLoaderError("unreadable", candidate.relative);
    void error;
    return { kind: "skip", skip: { path: candidate.relative, reason: "load_failed" } };
  }
  const extra = options.fileMetadata === undefined ? {} : options.fileMetadata(candidate.absolute);
  if (extra === null || typeof extra !== "object" || Array.isArray(extra) || ![Object.prototype, null].includes(Reflect.getPrototypeOf(extra))) {
    throw new TypeError("fileMetadata must return a plain object");
  }
  const builtIn = {
    source: candidate.absolute,
    fileName: basename(candidate.absolute),
    extension: candidate.extension,
    sizeBytes: info.size,
    modifiedAt: info.mtime.toISOString()
  };
  return {
    kind: "file",
    path: candidate.absolute,
    documents: documents.map(document => ({ ...document, metadata: { ...document.metadata, ...extra, ...builtIn } }))
  };
}

async function* run(dir: string, input: DirectoryLoaderOptions, yieldSkips: boolean, factory: string): AsyncGenerator<Event> {
  const options = resolveOptions(input, factory);
  throwIfAborted(options.signal);
  // loadDirectory rejects on overflow before loading, so its walk stops at the first file past maxFiles.
  const { root, files, skipped, overflow } = await plan(dir, options, yieldSkips);
  const batch = options.concurrency;
  const allowed = files.slice(0, options.maxFiles);
  if (yieldSkips && overflow) throw new DirectoryLoaderError("too_many_files");
  const late: DirectorySkip[] = [];
  for (let start = 0; start < allowed.length; start += batch) {
    const events = await Promise.all(allowed.slice(start, start + batch).map(candidate => loadOne(candidate, root, options)));
    for (const event of events) {
      if (event.kind === "skip") late.push(event.skip);
      else yield event;
    }
  }
  if (!yieldSkips && overflow) throw new DirectoryLoaderError("too_many_files");
  if (yieldSkips) {
    const all = [...skipped, ...late].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    for (const skip of all) yield { kind: "skip", skip };
  }
}

/**
 * Load every supported file in a local folder through per-extension loaders and return the documents with the entries
 * that were left out. Files load in sorted relative-path order whatever the concurrency. Each document's metadata gains
 * `source`, `fileName`, `extension`, `sizeBytes` and `modifiedAt`. Rejects with {@link DirectoryLoaderError} when the
 * folder is invalid, holds more than `maxFiles` files or the walk visits more than `maxFiles` x `entriesPerFile`
 * entries, a file or subfolder fails under `onError: "throw"`, or the signal aborts. `maxFileBytes` is checked before
 * a file is read and is passed to the default loaders as their byte cap.
 */
export async function loadDirectory(dir: string, options: DirectoryLoaderOptions = {}): Promise<DirectoryLoadResult> {
  const documents: LoadedDocument[] = [];
  const skipped: DirectorySkip[] = [];
  for await (const event of run(dir, options, true, "loadDirectory")) {
    if (event.kind === "file") documents.push(...event.documents);
    else skipped.push(event.skip);
  }
  return { documents, skipped };
}

/**
 * Yield one `{ path, documents }` per loaded file, in the same order as {@link loadDirectory}. After the files within
 * `maxFiles` it throws `too_many_files` when more remain. Files that fail under `onError: "skip"` are left out.
 */
export async function* iterateDirectory(dir: string, options: DirectoryLoaderOptions = {}): AsyncGenerator<{ path: string; documents: LoadedDocument[] }> {
  for await (const event of run(dir, options, false, "iterateDirectory")) {
    if (event.kind === "file") yield { path: event.path, documents: event.documents };
  }
}
