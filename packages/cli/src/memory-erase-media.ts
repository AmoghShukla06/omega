/**
 * The original files an ingest saved, for `omega memory erase`.
 *
 * `/ingest` and `omega memory ingest` keep the PDF, image or recording they read in `.omega/media-vault`, one file per content and
 * tenant, with a `<sha256>.meta.json` beside it that lists the memories made from it. An erase deletes such a file with the last
 * memory that uses it. The file stays, and its receipts read `verified: false`, when another memory uses it or when that cannot be
 * ruled out.
 *
 * The id list alone does not answer that: a re-ingest leaves the ids it replaced in it. So an id counts as gone only when no store
 * holds it and a store's operation log shows its delete; an id no store knows may belong to a store that is not read here.
 */
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import type { FileMemoryStore, MemoryRecord } from "@omega/core";

/** Where `/ingest` and `omega memory ingest` keep the original files, unless `--vault` names another folder. */
const MEDIA_VAULT_DIR = ".omega/media-vault";

/** What an erase did with one original file. */
export interface ErasedMediaFile {
  /**
   * The path of a file that stays; only the folder of an erased one, because its name is the SHA-256 of its content: a receipt
   * that held it could confirm later what the file was.
   */
  readonly file: string;
  /** The erased memories that were made from it. */
  readonly recordIds: readonly string[];
  readonly erased: boolean;
  /** Why the file is kept; absent when it was erased, or would be by a dry run. */
  readonly reason?: string;
}

interface MediaFile {
  readonly vault: string;
  readonly file: string;
  readonly ref: string;
  /** The memories its `.meta.json` lists, or undefined when that cannot be read. */
  readonly listed: readonly string[] | undefined;
  readonly recordIds: readonly string[];
}

export interface EraseMediaOptions {
  /** The selected records, as they read before the erase. */
  readonly records: readonly MemoryRecord[];
  /** The store files they are in: the vault beside each is read, and the one in this directory. */
  readonly storePaths: readonly string[];
  /** Every store whose memories can use the vault. Called only when a file belongs to a selected record. */
  readonly stores: () => Promise<readonly FileMemoryStore[]>;
  /** Whether a record that still uses a file may be named to the person who runs the erase. */
  readonly mayName: (record: MemoryRecord) => boolean;
  /** Report only: the selected records count as gone, and no file is touched. */
  readonly dryRun: boolean;
}

/** Erases the original files of `records` that no other memory uses. A failure keeps the file and says so; it never throws. */
export async function eraseMediaFiles(
  options: EraseMediaOptions,
): Promise<readonly ErasedMediaFile[]> {
  const files =
    options.records.length === 0
      ? []
      : vaultsOf(options.storePaths).flatMap((vault) => mediaFilesOf(vault, options.records));
  if (files.length === 0) return [];
  let usedBy: (file: MediaFile) => string | undefined;
  try {
    usedBy = await readUses(options);
  } catch {
    usedBy = () => "a memory store could not be read, so another memory may use it";
  }
  return files.map((media) => {
    const reason =
      usedBy(media) ?? unsafeReason(media) ?? (options.dryRun ? undefined : remove(media.file));
    const erased = !options.dryRun && reason === undefined;
    return {
      file: erased ? `${path.dirname(media.file)}/` : media.file,
      recordIds: media.recordIds,
      erased,
      ...(reason !== undefined ? { reason } : {}),
    };
  });
}

/** The vaults that exist, each once. */
function vaultsOf(storePaths: readonly string[]): string[] {
  const vaults = [
    MEDIA_VAULT_DIR,
    ...storePaths.map((file) => path.join(path.dirname(file), "media-vault")),
  ].filter((vault) => existsSync(vault));
  return [...new Map(vaults.reverse().map((vault) => [realpathSync(vault), vault])).values()];
}

/** The files of `vault` made from `records`: the ones that list a record's id, or that a record names. */
function mediaFilesOf(vault: string, records: readonly MemoryRecord[]): MediaFile[] {
  const texts = records.map((record) => ({ id: record.id, text: JSON.stringify(record) }));
  // <org>/<workspace>/<tenant hash>/<sha256>.blob
  let folders = [vault];
  for (let depth = 0; depth < 3; depth += 1)
    folders = folders.flatMap((folder) => namesIn(folder).map((name) => path.join(folder, name)));
  return folders.flatMap((folder) =>
    namesIn(folder)
      .filter((name) => /^[a-f0-9]{64}\.blob$/u.test(name))
      .flatMap((name) => {
        const file = path.join(folder, name);
        const ref = `${path.basename(folder)}:${name.slice(0, 64)}`;
        const listed = listedIds(metaPath(file));
        const recordIds = texts
          .filter(({ id, text }) => listed?.includes(id) === true || text.includes(ref))
          .map(({ id }) => id);
        return recordIds.length > 0
          ? [{ vault, file, ref, listed, recordIds: [...new Set(recordIds)] }]
          : [];
      }),
  );
}

function namesIn(folder: string): string[] {
  try {
    return readdirSync(folder).sort();
  } catch {
    return []; // a file at this level, or a folder this user cannot read
  }
}

function metaPath(file: string): string {
  return `${file.slice(0, -".blob".length)}.meta.json`;
}

function listedIds(file: string): readonly string[] | undefined {
  try {
    const ids = (JSON.parse(readFileSync(file, "utf8")) as { readonly recordIds?: unknown })
      .recordIds;
    return Array.isArray(ids) && ids.every((id) => typeof id === "string") ? ids : undefined;
  } catch {
    return undefined;
  }
}

/** Reads every store once, and answers why a file is still in use, or undefined when no memory uses it. */
async function readUses(
  options: EraseMediaOptions,
): Promise<(file: MediaFile) => string | undefined> {
  const live: MemoryRecord[] = [];
  const parked = new Set<string>();
  const deleted = new Set<string>();
  for (const store of await options.stores()) {
    live.push(...(await store.list(undefined, { allTenants: true })));
    for (const { id } of await store.listTombstones({ allTenants: true })) parked.add(id);
    for (const { memoryId } of await store.listOperations({ kind: "record.delete" }))
      if (memoryId !== undefined) deleted.add(memoryId);
  }
  if (options.dryRun) for (const { id } of options.records) deleted.add(id);
  const others = (
    options.dryRun
      ? live.filter((record) => !options.records.some(({ id }) => id === record.id))
      : live
  ).map((record) => ({ record, text: JSON.stringify(record) }));
  return ({ ref, listed, recordIds }) => {
    if (listed === undefined) return "the list of memories that use it cannot be read";
    const users = others
      .filter(({ record, text }) => listed.includes(record.id) || text.includes(ref))
      .map(({ record }) => record);
    if (users.length > 0) {
      const named = users.filter(options.mayName).map((record) => record.id);
      return named.length > 0
        ? `memory ${named.slice(0, 3).join(", ")}${named.length > 3 ? ` and ${named.length - 3} more` : ""} still uses it`
        : "another memory still uses it";
    }
    if (listed.some((id) => parked.has(id))) return "a parked memory still uses it";
    if ([...listed, ...recordIds].some((id) => !deleted.has(id)))
      return "it lists a memory that no store read here holds, which another store may hold";
    return undefined;
  };
}

/** Why the file at `file` must not be opened for writing: a link would lead out of the vault, a second name shares its bytes. */
function unsafeReason({ vault, file }: MediaFile): string | undefined {
  try {
    if (lstatSync(vault).isSymbolicLink()) return "it is reached through a link";
    const root = realpathSync(vault);
    for (const target of [file, metaPath(file)]) {
      const stat = lstatSync(target);
      if (!stat.isFile() || realpathSync(target) !== path.join(root, path.relative(vault, target)))
        return "it is reached through a link";
      if (stat.nlink !== 1) return "another file name shares its content (a hard link)";
    }
    return undefined;
  } catch (error) {
    return `it could not be checked${codeOf(error)}`;
  }
}

/** Overwrites and removes the file, then its `.meta.json`; answers why when it could not. */
function remove(file: string): string | undefined {
  try {
    for (const target of [file, metaPath(file)]) {
      const fd = openSync(target, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
      try {
        const { size, nlink } = fstatSync(fd);
        if (nlink !== 1) return "another file name shares its content (a hard link)";
        const zeros = new Uint8Array(64 * 1024);
        for (let at = 0; at < size; )
          at += writeSync(fd, zeros, 0, Math.min(zeros.length, size - at), at);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      rmSync(target);
    }
    return undefined;
  } catch (error) {
    return `it could not be removed${codeOf(error)}`;
  }
}

function codeOf(error: unknown): string {
  const code = (error as { readonly code?: unknown } | null)?.code;
  return typeof code === "string" ? ` (${code})` : "";
}
