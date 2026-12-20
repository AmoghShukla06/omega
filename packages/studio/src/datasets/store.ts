// Local datasets as JSON Lines: one concern. One file per dataset, one row per line, read whole on every
// request (a hand edit shows at once) and checked line by line: a line that is not a row is a 422 naming the
// line, never skipped. A new row is appended, so the rows already there are never rewritten; removing a row
// rewrites the file through a rename, as editing one does. One store per dev store, shared by every request of its server.
// Each change reads and writes a dataset's file under its `<file>.lock`, so two servers on one project take turns.
// A dataset's identity is (stamp key, name) (scope.ts): each key has its own folder, so one name in two scopes is two
// datasets. Files an older layout kept beside the folders (`<name>.jsonl`) belong to the unstamped key; `migrate` moves them.

import { existsSync } from "node:fs";
import path from "node:path";
import { createId } from "@omega/core";
import {
  invalidDatasetFile, parseStudioDatasetRow, parseStudioDatasetVersion, StudioProtocolError, studioDatasetRowLine, STUDIO_DATASET_NAME_PATTERN, STUDIO_DATASET_ROW_LIMIT,
  STUDIO_DATASETS_PROTOCOL,
  type JsonValue, type StudioDataset, type StudioDatasetList, type StudioDatasetRow, type StudioDatasetRowSource, type StudioDatasetVersion, type StudioDatasetVersionList
} from "@omega/studio-protocol";
import { regExpTest } from "../own-fields.js";
import type { StudioDevStore } from "../store/dev-store.js";
import { datasetKeySegment, datasetScopeKey, datasetStampKey, UNSTAMPED_DATASET_KEY, type StudioDatasetScope } from "./scope.js";
import { studioLocalFiles, studioLocalFolder, withStudioFileLock, type StudioLocalFiles } from "./files.js";
import { StudioDatasetVersions } from "./versions.js";
import type { PostgresStudioDatasets } from "./postgres-store.js";

const EXTENSION = ".jsonl";

/** The row to add: what it holds and where it came from (the store gives it an id and a time). */
export interface StudioDatasetRowInput {
  readonly input: JsonValue;
  readonly output: JsonValue | null;
  readonly source: StudioDatasetRowSource | null;
  readonly split?: string;
}

/** Who writes: the caller's scope, and the stamp a write that creates the dataset records (never taken from a request body). */
export interface StudioDatasetAccess {
  readonly scope?: StudioDatasetScope;
  readonly stamp?: StudioDatasetScope;
}

/** What an edit of a row replaces: its input, its output (null: none), or both; an absent field stays. */
export interface StudioDatasetRowChange {
  readonly input?: JsonValue;
  readonly output?: JsonValue | null;
  /** The row's split; null: none. */
  readonly split?: string | null;
}

export type MaybePromise<T> = T | Promise<T>;
/** The dataset surface shared by local files and a Postgres run store. */
export interface StudioDatasetStore {
  readonly location: string | null;
  list(scope?: StudioDatasetScope): MaybePromise<StudioDatasetList>;
  get(name: string, scope?: StudioDatasetScope): MaybePromise<StudioDataset>;
  getWithVersion(name: string, scope?: StudioDatasetScope): MaybePromise<{ readonly dataset: StudioDataset; readonly version: number }>;
  listVersions(name: string, scope?: StudioDatasetScope): MaybePromise<StudioDatasetVersionList>;
  getVersion(name: string, version: number | string, scope?: StudioDatasetScope): MaybePromise<StudioDatasetVersion>;
  rows(name: string, scope?: StudioDatasetScope): MaybePromise<StudioDatasetRow[]>;
  add(name: string, row: StudioDatasetRowInput, at: string, access?: StudioDatasetAccess): MaybePromise<{ readonly row: StudioDatasetRow; readonly rows: number }>;
  addMany(name: string, rows: readonly StudioDatasetRowInput[], at: string, access?: StudioDatasetAccess, beforeAppend?: () => void): MaybePromise<{ readonly added: readonly StudioDatasetRow[]; readonly rows: number }>;
  delete(name: string, rowId: string, scope?: StudioDatasetScope): MaybePromise<number>;
  update(name: string, rowId: string, change: StudioDatasetRowChange, scope?: StudioDatasetScope): MaybePromise<{ readonly row: StudioDatasetRow; readonly rows: number }>;
  rowIds(name: string, scope?: StudioDatasetScope): MaybePromise<ReadonlySet<string>>;
  removeWithIds(name: string, scope?: StudioDatasetScope, options?: { readonly retainVersions?: ReadonlySet<number> }): MaybePromise<{ readonly rows: number; readonly rowIds: ReadonlySet<string> }>;
}

export type { StudioDatasetScope } from "./scope.js";

/** What a migration did: datasets moved into the new layout, and datasets already there. */
export interface StudioDatasetMigration {
  readonly moved: number;
  readonly alreadyMoved: number;
}

/** Options for {@link StudioDatasets}. */
export interface StudioDatasetsOptions {
  /** How long a change waits for another server's change to the same dataset, in milliseconds. @default 10000 */
  readonly lockTimeoutMs?: number;
}

const NAME_REFUSED = "A dataset name is 1 to 64 of A-Z a-z 0-9 _ - and starts with a letter or digit.";

/** Refuses a name before any path is built from it. */
function assertName(name: string): void {
  if (typeof name !== "string" || !regExpTest(STUDIO_DATASET_NAME_PATTERN, name)) throw new StudioProtocolError("invalid_request", NAME_REFUSED, 400);
}

const scopeKey = datasetScopeKey;

/** An own field of the access record: an inherited one answers undefined. */
const ownEntry = (access: StudioDatasetAccess, field: "scope" | "stamp"): StudioDatasetScope => (Object.hasOwn(access, field) ? access[field] : undefined);

/** Whether every entry of the scope is an own entry of the stamp. */
const stampCovers = (stamp: StudioDatasetScope, scope: StudioDatasetScope): boolean =>
  scope === undefined || Object.entries(scope).every(([key, value]) => stamp !== undefined && Object.hasOwn(stamp, key) && stamp[key] === value);

export class StudioDatasets {
  private readonly lockTimeoutMs: number;

  private readonly folders = new Map<string, StudioLocalFiles>();
  private readonly versionStores = new Map<string, StudioDatasetVersions>();

  constructor(private readonly files: StudioLocalFiles, options: StudioDatasetsOptions = {}) {
    this.lockTimeoutMs = Object.hasOwn(options, "lockTimeoutMs") && options.lockTimeoutMs !== undefined ? options.lockTimeoutMs : 10_000;
  }

  get location(): string | null { return this.files.location; }

  /** The file a dataset is (or would be) kept in for the caller's scope; null in memory. */
  fileOf(name: string, scope?: StudioDatasetScope): string | null { return this.folderOf(name, scope).fileOf(name); }

  /** The files of one key's datasets. */
  private folder(key: string): StudioLocalFiles {
    let folder = this.folders.get(key);
    if (folder === undefined) { folder = this.files.scoped(datasetKeySegment(key)); this.folders.set(key, folder); }
    return folder;
  }

  /** The immutable version snapshot store for one key's datasets. */
  private versionsFor(key: string): StudioDatasetVersions {
    let store = this.versionStores.get(key);
    if (store === undefined) {
      store = new StudioDatasetVersions(this.folder(key));
      this.versionStores.set(key, store);
    }
    return store;
  }

  /** The datasets files an older layout kept beside the key folders: `<name>.jsonl`, all of the unstamped key. */
  private legacyNames(): string[] { return this.files.names().filter((name) => regExpTest(STUDIO_DATASET_NAME_PATTERN, name)); }

  /** "needs-migration" while a file of the older layout is still beside the key folders; the count never names a dataset. */
  layout(): { readonly state: "ready" } | { readonly state: "needs-migration"; readonly legacy: number } {
    const legacy = this.legacyNames().length;
    return legacy === 0 ? { state: "ready" } : { state: "needs-migration", legacy };
  }

  /**
   * Moves every file of the older layout into the unstamped key's folder, content unchanged: each by one rename after the file
   * is flushed, under the file's own lock, so nothing is deleted before the new file exists. A file whose name the target
   * already holds stays where it is. Idempotent: a second call moves nothing. `alreadyMoved` counts the unstamped datasets
   * in the new layout that were not moved by this call.
   */
  migrate(): StudioDatasetMigration {
    const target = this.folder(UNSTAMPED_DATASET_KEY);
    let moved = 0;
    for (const name of this.legacyNames()) {
      const file = this.files.fileOf(name);
      const move = () => this.files.moveTo(name, target);
      if ((file === null ? move() : withStudioFileLock(file, move, this.lockTimeoutMs)) === "moved") moved += 1;
    }
    const inLayout = target.names().filter((name) => regExpTest(STUDIO_DATASET_NAME_PATTERN, name)).length;
    return { moved, alreadyMoved: Math.max(0, inLayout - moved) };
  }

  /**
   * Relativize an on-disk dataset folder/file path so API responses never disclose internal host
   * filesystem prefixes (such as `/opt/omega-dev/...` or `/tmp/...`).
   */
  private publicLocation(raw: string | null): string | null {
    if (raw === null) return null;
    const normalized = raw.replace(/\\/g, "/");
    const omegaIdx = normalized.lastIndexOf("/.omega/");
    if (omegaIdx >= 0) return normalized.slice(omegaIdx + 1);
    const datasetsIdx = normalized.lastIndexOf("/datasets/");
    if (datasetsIdx >= 0) return normalized.slice(datasetsIdx + 1);
    if (normalized.endsWith("/datasets")) return "datasets";
    return path.basename(normalized);
  }

  /**
   * Every dataset with its row count (its non-blank lines) and the agents its rows were kept from: a list never fails
   * on one file a hand edit broke (a line it cannot read names no agent).
   */
  list(scope?: StudioDatasetScope): StudioDatasetList {
    const files = this.folder(scopeKey(scope));
    const datasets = files.names().filter((name) => regExpTest(STUDIO_DATASET_NAME_PATTERN, name)).map((name) => {
      const stored = files.read(name);
      return { name, rows: stored === undefined ? 0 : lineCount(stored.text), updatedAt: stored?.updatedAt ?? null, entries: entriesOf(stored?.text ?? "") };
    });
    return { protocol: STUDIO_DATASETS_PROTOCOL, location: this.publicLocation(files.location), datasets };
  }

  /** The dataset with every row: 404 when there is none of that name. */
  get(name: string, scope?: StudioDatasetScope): StudioDataset {
    const files = this.folderOf(name, scope);
    return { protocol: STUDIO_DATASETS_PROTOCOL, name, location: this.publicLocation(files.fileOf(name)), rows: this.rowsIn(files, name) };
  }

  /**
   * Atomically reads the dataset rows and its current immutable version number under the dataset file lock,
   * preventing TOCTOU drift between reading rows and stamping `datasetVersion` on an experiment.
   */
  getWithVersion(name: string, scope?: StudioDatasetScope): { readonly dataset: StudioDataset; readonly version: number } {
    assertName(name);
    const key = scopeKey(scope);
    const files = this.folder(key);
    return this.locked(files, name, () => {
      const stored = files.read(name);
      if (stored === undefined) throw notFound(name);
      const rows = this.parse(name, stored.text);
      const versions = this.versionsFor(key);
      let version = versions.latestNumber(name);
      if (version === 0) {
        version = versions.record(name, rows, "snapshot", stored.updatedAt ?? new Date().toISOString()).version;
      }
      return {
        dataset: { protocol: STUDIO_DATASETS_PROTOCOL, name, location: this.publicLocation(files.fileOf(name)), rows },
        version
      };
    });
  }

  /**
   * Lists every immutable version snapshot recorded for `name` (oldest to newest). A hand-created or migrated dataset
   * with no snapshots yet records its current rows as `v1` on first version read. Preserved snapshots of a deleted
   * dataset referenced by experiments remain readable.
   */
  listVersions(name: string, scope?: StudioDatasetScope): StudioDatasetVersionList {
    assertName(name);
    const key = scopeKey(scope);
    const files = this.folder(key);
    return this.locked(files, name, () => {
      const stored = files.read(name);
      const versions = this.versionsFor(key);
      if (stored === undefined) {
        if (!versions.hasVersions(name)) throw notFound(name);
        return versions.list(name);
      }
      const rows = this.parse(name, stored.text);
      if (versions.latestNumber(name) === 0) versions.record(name, rows, "snapshot", stored.updatedAt ?? new Date().toISOString());
      return versions.list(name);
    });
  }

  /** As-of read of `name` at immutable version `version` (`1` or `"v1"`): 400 on bad token, 404 when missing. */
  getVersion(name: string, version: number | string, scope?: StudioDatasetScope): StudioDatasetVersion {
    assertName(name);
    const parsedVersion = parseStudioDatasetVersion(version, "version");
    const key = scopeKey(scope);
    const files = this.folder(key);
    return this.locked(files, name, () => {
      const stored = files.read(name);
      const versions = this.versionsFor(key);
      if (stored === undefined) {
        if (!versions.hasVersions(name)) throw notFound(name);
        const found = versions.read(name, parsedVersion);
        if (found === undefined) throw versionNotFound(name, parsedVersion);
        return versions.asPublic(name, found);
      }
      const rows = this.parse(name, stored.text);
      if (versions.latestNumber(name) === 0) versions.record(name, rows, "snapshot", stored.updatedAt ?? new Date().toISOString());
      const found = versions.read(name, parsedVersion);
      if (found === undefined) throw versionNotFound(name, parsedVersion);
      return versions.asPublic(name, found);
    });
  }

  /** Returns the current immutable version number for `name` (initializing `v1` if the dataset has none yet). */
  currentVersion(name: string, scope?: StudioDatasetScope): number {
    return this.listVersions(name, scope).currentVersion;
  }

  /** Ensures a pre-existing unversioned dataset file captures its pre-mutation state as `v1` before advancing. */
  private ensureBaselineSnapshot(versions: StudioDatasetVersions, name: string, existing: readonly StudioDatasetRow[], storedUpdatedAt: string | null): void {
    if (versions.latestNumber(name) === 0) {
      versions.record(name, existing, "snapshot", storedUpdatedAt ?? new Date().toISOString());
    }
  }

  /** The files of the caller's key: a dataset of another key is not among them, so it answers as a missing name does. */
  private folderOf(name: string, scope: StudioDatasetScope): StudioLocalFiles {
    assertName(name);
    return this.folder(scopeKey(scope));
  }

  /**
   * The key a write puts its dataset under. A scoped caller's new dataset is stamped for its scope (a stamp that does not
   * satisfy the scope is 403 before anything is written, whether or not the name exists in any scope), and lives under the
   * scope's key, so the caller reaches it again. Without a scope the stamp's key, or the unstamped key without a stamp.
   */
  private writeKey(stamp: StudioDatasetScope, scope: StudioDatasetScope): string {
    const scoped = scope !== undefined && Object.keys(scope).length > 0;
    if (scoped && !stampCovers(stamp, scope)) {
      throw new StudioProtocolError("invalid_request", "A scoped caller's new dataset must be stamped for its scope; nothing was written.", 403);
    }
    return scoped ? scopeKey(scope) : scopeKey(stamp);
  }

  rows(name: string, scope?: StudioDatasetScope): StudioDatasetRow[] {
    return this.rowsIn(this.folderOf(name, scope), name);
  }

  private rowsIn(files: StudioLocalFiles, name: string): StudioDatasetRow[] {
    const stored = files.read(name);
    if (stored === undefined) throw notFound(name);
    return this.parse(name, stored.text);
  }

  /** Appends a row (making the dataset when it is new) and returns it with the dataset's row count. */
  add(name: string, row: StudioDatasetRowInput, at: string, access: StudioDatasetAccess = {}): { readonly row: StudioDatasetRow; readonly rows: number } {
    assertName(name);
    const key = this.writeKey(ownEntry(access, "stamp"), ownEntry(access, "scope"));
    const files = this.folder(key);
    const versions = this.versionsFor(key);
    return this.locked(files, name, () => this.addLocked(files, versions, name, row, at), true);
  }

  private addLocked(
    files: StudioLocalFiles, versions: StudioDatasetVersions, name: string, row: StudioDatasetRowInput, at: string
  ): { readonly row: StudioDatasetRow; readonly rows: number } {
    const stored = files.read(name);
    const existing = stored === undefined ? [] : this.parse(name, stored.text);
    if (existing.length >= STUDIO_DATASET_ROW_LIMIT) {
      const message = `${name} already holds ${STUDIO_DATASET_ROW_LIMIT} rows, the most a dataset may`;
      throw new StudioProtocolError("invalid_dataset", message, 409, { dataset: name });
    }
    if (stored !== undefined) this.ensureBaselineSnapshot(versions, name, existing, stored.updatedAt);
    const added = newRow(row, at);
    files.appendLine(name, studioDatasetRowLine(added));
    versions.record(name, [...existing, added], "add", at, stored === undefined ? undefined : { added: [added] });
    return { row: added, rows: existing.length + 1 };
  }

  /**
   * Appends rows in one write (making the dataset when it is new): all of them or, when the dataset cannot take that many
   * (409), none.
   */
  addMany(name: string, rows: readonly StudioDatasetRowInput[], at: string, access: StudioDatasetAccess = {},
    beforeAppend?: () => void): { readonly added: readonly StudioDatasetRow[]; readonly rows: number } {
    assertName(name);
    const key = this.writeKey(ownEntry(access, "stamp"), ownEntry(access, "scope"));
    const files = this.folder(key);
    const versions = this.versionsFor(key);
    return this.locked(files, name, () => {
      const stored = files.read(name);
      const existingRows = stored === undefined ? [] : this.parse(name, stored.text);
      const existing = existingRows.length;
      if (existing + rows.length > STUDIO_DATASET_ROW_LIMIT) {
        const message = `${name} holds ${existing} rows and ${rows.length} more would pass ${STUDIO_DATASET_ROW_LIMIT}, the most a dataset may hold; nothing was added`;
        throw new StudioProtocolError("invalid_dataset", message, 409, { dataset: name });
      }
      if (stored !== undefined) this.ensureBaselineSnapshot(versions, name, existingRows, stored.updatedAt);
      const added = rows.map((row) => newRow(row, at));
      const lines = added.map(studioDatasetRowLine);
      beforeAppend?.();
      files.appendLines(name, lines);
      versions.record(name, [...existingRows, ...added], "import", at, stored === undefined ? undefined : { added });
      return { added, rows: existing + added.length };
    }, true);
  }

  /** Removes one row; the others stay as they were, in order. 404 when the dataset or the row is not there. */
  delete(name: string, rowId: string, scope?: StudioDatasetScope): number {
    assertName(name);
    const key = scopeKey(scope);
    const files = this.folder(key);
    const versions = this.versionsFor(key);
    return this.locked(files, name, () => this.deleteLocked(files, versions, name, rowId));
  }

  private deleteLocked(files: StudioLocalFiles, versions: StudioDatasetVersions, name: string, rowId: string): number {
    const stored = files.read(name);
    if (stored === undefined) throw notFound(name);
    const rows = this.parse(name, stored.text);
    const kept = rows.filter((row) => row.id !== rowId);
    if (kept.length === rows.length) throw rowNotFound(name, rowId);
    this.ensureBaselineSnapshot(versions, name, rows, stored.updatedAt);
    files.write(name, kept.map((row) => `${studioDatasetRowLine(row)}\n`).join(""));
    versions.record(name, kept, "delete", new Date().toISOString(), { removed: [rowId] });
    return kept.length;
  }

  /**
   * Replaces one row's input and/or output in place (its id, source and time stay; the other rows are written as they
   * were, in order) and returns it with the dataset's row count. 404 when the dataset or the row is not there. Rows carry
   * no revision, so the last write wins.
   */
  update(name: string, rowId: string, change: StudioDatasetRowChange, scope?: StudioDatasetScope): { readonly row: StudioDatasetRow; readonly rows: number } {
    assertName(name);
    const key = scopeKey(scope);
    const files = this.folder(key);
    const versions = this.versionsFor(key);
    return this.locked(files, name, () => this.updateLocked(files, versions, name, rowId, change));
  }

  private updateLocked(
    files: StudioLocalFiles, versions: StudioDatasetVersions, name: string, rowId: string, change: StudioDatasetRowChange
  ): { readonly row: StudioDatasetRow; readonly rows: number } {
    const stored = files.read(name);
    if (stored === undefined) throw notFound(name);
    const rows = this.parse(name, stored.text);
    const index = rows.findIndex((row) => row.id === rowId);
    if (index < 0) throw rowNotFound(name, rowId);
    this.ensureBaselineSnapshot(versions, name, rows, stored.updatedAt);
    const row: StudioDatasetRow = {
      ...rows[index]!,
      ...(Object.hasOwn(change, "input") ? { input: change.input! } : {}),
      ...(Object.hasOwn(change, "output") ? { output: change.output ?? null } : {})
    };
    if (Object.hasOwn(change, "split")) {
      if (change.split === null || change.split === undefined) delete (row as { split?: string }).split;
      else (row as { split?: string }).split = change.split;
    }
    rows[index] = row;
    files.write(name, rows.map((item) => `${studioDatasetRowLine(item)}\n`).join(""));
    versions.record(name, rows, "update", new Date().toISOString(), { updated: [row] });
    return { row, rows: rows.length };
  }

  /** Deletes the dataset's file and its unreferenced version snapshots; returns how many rows it held. 404 when there is none of that name. */
  remove(name: string, scope?: StudioDatasetScope): number {
    return this.removeWithIds(name, scope).rows;
  }

  /** The ids of the rows the dataset's file holds (a line that is not a row with an id names none). 404 when there is none of that name. */
  rowIds(name: string, scope?: StudioDatasetScope): ReadonlySet<string> {
    const stored = this.folderOf(name, scope).read(name);
    if (stored === undefined) throw notFound(name);
    return rowIdsOf(stored.text);
  }

  /**
   * remove, also naming the ids of the rows the file held when it was deleted (read under the same lock), so what names those
   * rows elsewhere can go with them. A line that is not a row with an id names none. When `options.retainVersions` is supplied,
   * those immutable version snapshots are preserved so historical experiments remain reproducible.
   */
  removeWithIds(
    name: string,
    scope?: StudioDatasetScope,
    options?: { readonly retainVersions?: ReadonlySet<number> }
  ): { readonly rows: number; readonly rowIds: ReadonlySet<string> } {
    assertName(name);
    const key = scopeKey(scope);
    const files = this.folder(key);
    const versions = this.versionsFor(key);
    return this.locked(files, name, () => {
      const stored = files.read(name);
      if (stored === undefined) throw notFound(name);
      const rows = lineCount(stored.text);
      const rowIds = rowIdsOf(stored.text);
      files.remove(name);
      if (options?.retainVersions !== undefined && options.retainVersions.size > 0) {
        versions.removeExcept(name, options.retainVersions);
      } else {
        versions.removeAll(name);
      }
      return { rows, rowIds };
    });
  }

  /**
   * Runs one change's read and write under the dataset file's lock, so another `omega dev` server on the same project
   * cannot add, change or remove a row in between (a dataset held in memory has no other server, and no lock).
   */
  private locked<T>(files: StudioLocalFiles, name: string, change: () => T, creates = false): T {
    const file = files.fileOf(name);
    // Without the folder there is no dataset to change (a 404), and a miss must not make the folder.
    if (file === null || (!creates && !existsSync(path.dirname(file)))) return change();
    return withStudioFileLock(file, change, this.lockTimeoutMs);
  }

  private parse(name: string, text: string): StudioDatasetRow[] {
    const rows: StudioDatasetRow[] = [];
    const ids = new Set<string>();
    text.split("\n").forEach((line, index) => {
      if (line.trim() === "") return;
      let value: unknown;
      try { value = JSON.parse(line); } catch { throw invalidDatasetFile(name, index + 1, "is not JSON"); }
      const row = parseStudioDatasetRow(value, index + 1, name);
      if (ids.has(row.id)) throw invalidDatasetFile(name, index + 1, `the id ${row.id} is used twice`);
      ids.add(row.id);
      rows.push(row);
    });
    return rows;
  }
}

const newRow = (row: StudioDatasetRowInput, at: string): StudioDatasetRow =>
  ({ id: createId("row"), input: row.input, output: row.output, source: row.source, createdAt: at, ...(row.split === undefined ? {} : { split: row.split }) });

const lineCount = (text: string) => text.split("\n").filter((line) => line.trim() !== "").length;

/** The row ids a dataset file's lines name; a line that is not JSON, or names no string id, is skipped. */
function rowIdsOf(text: string): Set<string> {
  const ids = new Set<string>();
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let value: unknown;
    try { value = JSON.parse(line); } catch { continue; }
    if (typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, "id")) {
      const id = (value as Record<string, unknown>).id;
      if (typeof id === "string") ids.add(id);
    }
  }
  return ids;
}

/** The agents (entry ids) a dataset's rows were kept from, each once, in the order they first appear. */
function entriesOf(text: string): string[] {
  const entries = new Set<string>();
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const entryId = (JSON.parse(line) as { source?: { entryId?: unknown } | null }).source?.entryId;
      if (typeof entryId === "string" && entryId !== "") entries.add(entryId);
    } catch { /* a line a hand edit broke: `get` names it; the list only skips it */ }
  }
  return [...entries];
}
const rowNotFound = (name: string, rowId: string) =>
  new StudioProtocolError("dataset_not_found", `Dataset ${name} has no row ${JSON.stringify(rowId)}`, 404, { dataset: name, rowId });
const versionNotFound = (name: string, version: number) =>
  new StudioProtocolError("version_not_found", `Dataset ${name} has no version v${version}`, 404, { dataset: name, version });
/** The answer for a dataset that is not there: also the answer for one outside the caller's scope. */
export const datasetNotFound = (name: string) => notFound(name);
const notFound = (name: string) => new StudioProtocolError("dataset_not_found", `No dataset is named ${JSON.stringify(name)}`, 404, { dataset: name });

/** The file an unscoped caller's dataset is kept in (where a hand-written one goes); null in memory. */
export function studioDatasetFile(devStore: StudioDevStore, name: string, scope?: StudioDatasetScope): string | null {
  return studioDatasets(devStore).fileOf(name, scope);
}

const stores = new WeakMap<StudioDevStore, StudioDatasets>();

/**
 * The datasets of a dev store: `datasets/` beside its file, or in memory with it. The first use of a store brings an older
 * layout up to date and logs one line of counts (never a name or a scope) when it moved anything.
 */
export function studioDatasets(devStore: StudioDevStore): StudioDatasets {
  let store = stores.get(devStore);
  if (store === undefined) {
    store = new StudioDatasets(studioLocalFiles(studioLocalFolder(devStore, "datasets"), EXTENSION), {});
    stores.set(devStore, store);
    if (store.location !== null) {
      const { moved, alreadyMoved } = store.migrate();
      if (moved > 0) process.stderr.write(`studio: datasets layout migrated: ${String(moved)} moved, ${String(alreadyMoved)} already moved\n`);
    }
  }
  return store;
}

/** The server-facing dataset store: Postgres when `--run-store-url` is active, local files otherwise. */
export function studioDatasetStore(devStore: StudioDevStore): StudioDatasetStore {
  return devStore.remoteDatasets ?? studioDatasets(devStore);
}
