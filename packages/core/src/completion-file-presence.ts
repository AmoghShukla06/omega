/**
 * Whether the files a completion contract asks about exist in a run's sandbox
 * (runtime-completion-contract.ts). One instance serves one check: it caches each directory listing,
 * so a contract with several paths in one folder lists it once, and it spends one time budget across
 * every listing it makes.
 *
 * Presence is decided from listings of directories that exist, walking down from the root one
 * segment at a time, never by reading an error's wording. "present" is a regular file the listing
 * reports with a size above zero. "missing" means a complete listing showed the name absent, or
 * showed it as an empty file, a special file, or a folder with no such file in it. Whatever the check
 * cannot establish is "unchecked", which never sends the model back: a directory the sandbox cannot
 * list (a disabled or remote sandbox, an anti-leak refusal), a listing stopped by the deadline or cut
 * at its entry cap, a name listed without its kind or size (a `listFiles`-only sandbox, or a file past
 * the listing's size budget), and a symlink, whose target the check does not follow.
 *
 * Every listing is bounded: `listEntriesBounded` with an entry cap and the check's deadline when the
 * sandbox has it, so a huge folder costs neither unbounded memory nor time; otherwise `listEntries` or
 * `listFiles`, raced against the same deadline and the run's signal.
 */

import { matchGlob } from "./glob-match.js";
import type { Sandbox, SandboxDirectoryEntry, SandboxDirectoryEntryKind } from "./types.js";

export type FilePresence = "present" | "missing" | "unchecked";

/** A required output, normalised: its folder (`""` is the root) and last segment, which may be a glob. */
export interface CompletionOutputPattern {
  /** The normalised path, as messages and receipts show it (`output/*`). */
  readonly display: string;
  readonly folder: string;
  readonly name: string;
  readonly glob: boolean;
}

export interface SandboxFilePresenceOptions {
  /** Time, in milliseconds, every listing of this check shares. @default COMPLETION_CHECK_BUDGET_MS */
  readonly budgetMs?: number;
  /** Stop waiting for the sandbox once this aborts; what was not listed is then unchecked. */
  readonly signal?: AbortSignal;
}

interface ListedEntry {
  readonly kind?: SandboxDirectoryEntryKind;
  readonly size?: number;
}

interface Listing {
  readonly entries: ReadonlyMap<string, ListedEntry>;
  /** False when the sandbox kept only part of the directory: a name absent from `entries` may exist. */
  readonly complete: boolean;
}

/** One check's time budget across every listing it makes. */
export const COMPLETION_CHECK_BUDGET_MS = 3_000;
/** Entries one listing keeps (the lexical first N), each regular file with its size. */
const LISTING_MAX_ENTRIES = 2_000;
/** The bare-name search stops (and answers "unchecked") past either bound, or at the deadline. */
const SEARCH_MAX_DIRECTORIES = 200;
const SEARCH_MAX_ENTRIES = 5_000;
/** Never searched for a bare file name: version-control and dependency trees. */
const SEARCH_SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set([".git", "node_modules"]);

export class SandboxFilePresence {
  /** Listings with file sizes; a names-only listing is kept apart so it never stands in for sizes. */
  private readonly sized = new Map<string, Promise<Listing | undefined>>();
  private readonly namesOnly = new Map<string, Promise<Listing | undefined>>();
  private search: Promise<{ readonly paths: readonly string[]; readonly complete: boolean }> | undefined;
  private readonly deadlineAtMs: number;
  private readonly signal: AbortSignal | undefined;
  /** Set when the deadline timer fires. Node times a timer from the event loop's cached clock, so it can fire
   * while `Date.now()` is still short of the deadline; from then on nothing more is listed either. */
  private budgetSpent = false;

  constructor(private readonly sandbox: Sandbox, options: SandboxFilePresenceOptions = {}) {
    this.deadlineAtMs = Date.now() + (options.budgetMs ?? COMPLETION_CHECK_BUDGET_MS);
    this.signal = options.signal;
  }

  /** A required output: the file, any matching file for a glob, or any file in a named folder. */
  async output(pattern: CompletionOutputPattern): Promise<FilePresence> {
    const folder = await this.directory(pattern.folder);
    if (folder !== "present") return folder;
    const listing = (await this.list(pattern.folder, true))!;
    if (pattern.glob) {
      const names = matchGlob(pattern.name, [...listing.entries.keys()]);
      return anyFile(names.map((name) => listing.entries.get(name)!), listing.complete);
    }
    const entry = listing.entries.get(pattern.name);
    if (entry === undefined) return listing.complete ? "missing" : "unchecked";
    const state = entryState(entry);
    if (state === "file") return "present";
    if (state === "not_file") return "missing";
    // A regular file whose size the listing did not report.
    if (entry.kind === "file") return "unchecked";
    // A folder named as an output asks for any file in it. A symlink or a kind-less name may be a folder: a
    // listing of it decides, under the sandbox's own confinement, and a file of either kind does not list.
    const inner = await this.list(joinPath(pattern.folder, pattern.name), true);
    return inner === undefined ? "unchecked" : anyFile([...inner.entries.values()], inner.complete);
  }

  /** A relative file path (`output/memo.docx`). */
  async file(path: string): Promise<FilePresence> {
    const slash = path.lastIndexOf("/");
    return this.output({
      display: path,
      folder: slash < 0 ? "" : path.slice(0, slash),
      name: path.slice(slash + 1),
      glob: false
    });
  }

  /**
   * A file named loosely: at its exact path (for a bare name, at the root or in one of `folders`), or
   * anywhere a bounded search of the sandbox reaches as a path ending in it, so `validate.py` and
   * `scripts/validate.py` both find `skills/docx/scripts/validate.py`. Missing only when that search saw
   * the whole tree and nothing it found could be unchecked.
   */
  async anywhere(path: string, folders: readonly string[]): Promise<FilePresence> {
    let unchecked = false;
    const exact = path.includes("/") ? [path] : ["", ...folders].map((folder) => joinPath(folder, path));
    for (const candidate of exact) {
      const state = await this.file(candidate);
      if (state === "present") return "present";
      if (state === "unchecked") unchecked = true;
    }
    const search = await (this.search ??= this.searchFiles());
    const suffix = `/${path}`;
    for (const found of search.paths) {
      if (found !== path && !found.endsWith(suffix)) continue;
      const state = await this.file(found);
      if (state === "present") return "present";
      if (state === "unchecked") unchecked = true;
    }
    return unchecked || !search.complete ? "unchecked" : "missing";
  }

  /** Whether `folder` is a directory the sandbox can list, walking down from the root. */
  private async directory(folder: string): Promise<FilePresence> {
    let parent = "";
    for (const segment of folder === "" ? [] : folder.split("/")) {
      const listing = await this.list(parent, true);
      if (listing === undefined) return "unchecked";
      const entry = listing.entries.get(segment);
      if (entry === undefined) return listing.complete ? "missing" : "unchecked";
      if (entry.kind === "file" || entry.kind === "other") return "missing";
      // A folder, or a symlink or kind-less name that may be one: the sandbox's own listing of it decides,
      // under its own confinement.
      parent = joinPath(parent, segment);
    }
    return (await this.list(parent, true)) === undefined ? "unchecked" : "present";
  }

  /** Breadth-first relative paths of every regular file, within the search bounds. */
  private async searchFiles(): Promise<{ readonly paths: readonly string[]; readonly complete: boolean }> {
    const paths: string[] = [];
    const queue = [""];
    let directories = 0;
    let entries = 0;
    while (queue.length > 0) {
      if (directories >= SEARCH_MAX_DIRECTORIES || entries >= SEARCH_MAX_ENTRIES) return { paths, complete: false };
      const dir = queue.shift()!;
      directories += 1;
      const listing = await this.list(dir, false, Math.min(LISTING_MAX_ENTRIES, SEARCH_MAX_ENTRIES - entries));
      if (listing === undefined || !listing.complete) return { paths, complete: false };
      for (const [name, entry] of listing.entries) {
        entries += 1;
        if (entries > SEARCH_MAX_ENTRIES) return { paths, complete: false };
        if (entry.kind === "directory") {
          if (!SEARCH_SKIPPED_DIRECTORIES.has(name)) queue.push(joinPath(dir, name));
        } else if (entry.kind === "file") {
          paths.push(joinPath(dir, name));
        } else if (entry.kind !== "other") {
          // A symlink is not followed, and a name listed without its kind may be a folder: either way the
          // tree below it is unseen.
          return { paths, complete: false };
        }
      }
    }
    return { paths, complete: true };
  }

  private list(dir: string, sizes: boolean, maxEntries = LISTING_MAX_ENTRIES): Promise<Listing | undefined> {
    const cached = this.sized.get(dir) ?? (sizes ? undefined : this.namesOnly.get(dir));
    if (cached !== undefined) return cached;
    const listing = this.read(dir, sizes, maxEntries);
    (sizes ? this.sized : this.namesOnly).set(dir, listing);
    return listing;
  }

  private async read(dir: string, sizes: boolean, maxEntries: number): Promise<Listing | undefined> {
    // Past the deadline, or once the run aborts, the sandbox is not asked at all.
    if (this.budgetSpent || Date.now() >= this.deadlineAtMs || this.signal?.aborted === true) return undefined;
    const target = dir === "" ? "." : dir;
    const maxFileMetadataEntries = sizes ? maxEntries : 0;
    try {
      if (this.sandbox.listEntriesBounded !== undefined) {
        const listing = await this.bounded(this.sandbox.listEntriesBounded(target, {
          maxEntries,
          maxFileMetadataEntries,
          deadlineAtMs: this.deadlineAtMs
        }));
        // A listing the deadline stopped carries no entries: nothing in it can be relied on.
        if (listing === undefined || !listing.complete) return undefined;
        return { entries: entryMap(listing.entries), complete: !listing.truncated };
      }
      if (this.sandbox.listEntries !== undefined) {
        const entries = await this.bounded(this.sandbox.listEntries(target, {
          maxFileMetadataEntries,
          metadataDeadlineAtMs: this.deadlineAtMs
        }));
        return entries === undefined ? undefined : { entries: entryMap(entries), complete: true };
      }
      const names = await this.bounded(this.sandbox.listFiles(target));
      return names === undefined ? undefined : { entries: new Map(names.map((name) => [name, {}])), complete: true };
    } catch {
      return undefined;
    }
  }

  /** `operation`'s result, or `undefined` once the check's deadline passes or its signal aborts first. */
  private async bounded<T>(operation: Promise<T>): Promise<T | undefined> {
    // A listing that loses the race may still reject later; that is not an unhandled error.
    operation.catch(() => undefined);
    const remainingMs = this.deadlineAtMs - Date.now();
    if (this.budgetSpent || remainingMs <= 0 || this.signal?.aborted === true) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const stop = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        this.budgetSpent = true;
        resolve(undefined);
      }, remainingMs);
      (timer as { unref?: () => void }).unref?.();
      onAbort = () => resolve(undefined);
      this.signal?.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([operation, stop]);
    } finally {
      clearTimeout(timer);
      if (onAbort !== undefined) this.signal?.removeEventListener("abort", onAbort);
    }
  }
}

type EntryState = "file" | "not_file" | "directory" | "unknown";

/** A regular file of known non-zero size is a file; a symlink or an entry without kind or size is unknown. */
function entryState(entry: ListedEntry): EntryState {
  if (entry.kind === "directory") return "directory";
  if (entry.kind === "other") return "not_file";
  if (entry.kind !== "file") return "unknown";
  const size = entry.size;
  if (typeof size !== "number" || !Number.isFinite(size) || size < 0) return "unknown";
  return size > 0 ? "file" : "not_file";
}

/** Whether `entries` hold a file: present; else unchecked when one is unknown or the listing is partial. */
function anyFile(entries: readonly ListedEntry[], complete: boolean): FilePresence {
  let unknown = !complete;
  for (const entry of entries) {
    const state = entryState(entry);
    if (state === "file") return "present";
    if (state === "unknown") unknown = true;
  }
  return unknown ? "unchecked" : "missing";
}

function entryMap(entries: readonly SandboxDirectoryEntry[]): Map<string, ListedEntry> {
  return new Map(entries.map((entry) => [
    entry.name,
    { kind: entry.kind, ...(entry.size !== undefined ? { size: entry.size } : {}) }
  ]));
}

function joinPath(folder: string, name: string): string {
  return folder === "" ? name : `${folder}/${name}`;
}
