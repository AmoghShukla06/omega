/**
 * The one way the memory package writes a file into a store directory (ruling A4 of the durability r4 line).
 *
 * A replace writes a random temp name beside the target, opened `O_CREAT | O_EXCL | O_NOFOLLOW` with mode 0600, fsyncs the file, renames it over the
 * target, then fsyncs the directory. It refuses (and writes nothing) when the target name or its parent directory is a symlink: a rename does not follow
 * a symlink at the target, and the exclusive no-follow open does not follow one at the temp name, so no write reaches a file outside the directory
 * through a link someone planted. The temp create, the rename and the directory fsync all go through one held directory ({@link HeldStoreDirectory}). An append (a log that grows in place) opens the target `O_APPEND | O_NOFOLLOW` under the same refusal; it cannot
 * use a temp name, because the bytes it adds belong to the file that is already there.
 *
 * Callers pass the path they resolved (a document's real path, a sidecar named from it): the parent check looks at the directory's own last component.
 */
import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, openSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeSync, type Stats } from "node:fs";
import { lstat, open, readdir, rename, rmdir, unlink } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import path from "node:path";

/** Thrown when a write (or, with `operation: "read"`, a read) is refused because the target or its parent directory is a symlink (or the target is not a regular file). The message holds no file name. */
export class StoreFileRefusedError extends Error {
  readonly code = "MEM_STORE_FILE_REFUSED";
  constructor(readonly reason: "target_is_symlink" | "parent_is_symlink" | "target_is_not_a_file" | "target_is_hardlinked" | "outside_store_root", readonly operation: "write" | "read" | "replace" | "confirm" = "write") {
    super(reason === "outside_store_root" && (operation === "write" || operation === "read") ? DIRECTORY_REPLACED : operation === "replace" ? REPLACE_ELSEWHERE : operation === "confirm" ? REPLACE_NOT_CONFIRMED : operation === "read" ? `A read in the memory store directory was refused: ${reason.replaceAll("_", " ")}. Nothing was read.` : `A write into the memory store directory was refused: ${reason.replaceAll("_", " ")}. Nothing was written.`);
    this.name = "StoreFileRefusedError";
  }
}

export interface StoreFileWriteOptions {
  /** File mode of a new file (default 0o600). */
  readonly mode?: number;
  /** The temp name's suffix generator (default: 16 lowercase hex digits from 8 random bytes). */
  readonly tempSuffix?: () => string;
  /** False skips the file fsync and the directory fsync (a log configured without fsync); default true. */
  readonly sync?: boolean;
  /** Runs after the temp file is written and before the rename; a throw removes the temp file and leaves the target untouched. */
  readonly beforeCommit?: () => void;
  /**
   * Async form only. Runs after the rename and the directory fsync with the temp file's `fstat`, taken on its descriptor before the rename. Node has no
   * `renameat2(RENAME_NOREPLACE)`: the rename replaces whatever inode sits at the target name when it runs, including one swapped in there after
   * `beforeCommit` looked (another store's file is then lost from its own name). This hook lets a caller detect that afterwards, by comparing the
   * published name with the temp's identity; it does not prevent it.
   */
  readonly afterCommit?: (temp: Stats) => void | Promise<void>;
  /** Async form only. The directory to write in, known from an earlier look: any other one at the path is refused before a byte is written. */
  readonly directory?: StoreEntryIdentity | undefined;
  /** Sync form only. The pin a caller took of the directory when it opened its store: any other directory at the path is refused before a byte is written. Default: the pin of a store root. */
  readonly pin?: StoreDirectoryPin | undefined;
}

/** The bytes of a write, or a producer that hands the bytes over in chunks (a large file that is not built in memory). */
export type StoreFileData = string | Uint8Array | ((write: (chunk: string | Uint8Array) => void) => void);

const WRITE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const APPEND_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW;
const RENAME_RETRY_TOTAL_MS = 1_500;
const RENAME_RETRY_DELAY_MS = 50;
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function retryableRename(error: unknown): boolean {
  return error instanceof Error && RETRYABLE_RENAME_CODES.has((error as NodeJS.ErrnoException).code ?? "");
}

function renameSyncWithRetry(oldPath: string, newPath: string): void {
  // The clock is read only after a failed rename, so the common path does no extra work.
  let deadline: number | undefined;
  for (;;) {
    try { renameSync(oldPath, newPath); return; }
    catch (error) {
      if (process.platform !== "win32" || !retryableRename(error)) throw error;
      deadline ??= Date.now() + RENAME_RETRY_TOTAL_MS;
      if (Date.now() >= deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_RETRY_DELAY_MS);
    }
  }
}

async function renameWithRetry(oldPath: string, newPath: string): Promise<void> {
  // The clock is read only after a failed rename, so the common path does no extra work.
  let deadline: number | undefined;
  for (;;) {
    try { await rename(oldPath, newPath); return; }
    catch (error) {
      if (process.platform !== "win32" || !retryableRename(error)) throw error;
      deadline ??= Date.now() + RENAME_RETRY_TOTAL_MS;
      if (Date.now() >= deadline) throw error;
      await sleep(RENAME_RETRY_DELAY_MS);
    }
  }
}

function suffixOf(options: StoreFileWriteOptions | undefined): string {
  return options?.tempSuffix?.() ?? randomBytes(8).toString("hex");
}

function refusalOf(target: string, replace: boolean): StoreFileRefusedError | undefined {
  let parent;
  try { parent = lstatSync(path.dirname(target)); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  if (parent.isSymbolicLink()) return new StoreFileRefusedError("parent_is_symlink");
  let entry;
  try { entry = lstatSync(target); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  if (entry.isSymbolicLink()) return new StoreFileRefusedError("target_is_symlink");
  if (replace && !entry.isFile()) return new StoreFileRefusedError("target_is_not_a_file");
  return undefined;
}

/** Sync the directory entry of a rename or an unlink to disk. A platform that cannot open a directory for reading keeps the rename's own durability. */
export function fsyncStoreDirectorySync(directory: string): void {
  let fd: number | undefined;
  try { fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY); fsyncSync(fd); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EINVAL" && code !== "EPERM" && code !== "EISDIR" && code !== "ENOTSUP") throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
}

/** Replace `target` with `data`: random exclusive no-follow temp, fsync, rename, fsync the directory. Refuses a symlinked target or parent. */
export function writeStoreFileSync(target: string, data: StoreFileData, options?: StoreFileWriteOptions): void {
  const refused = refusalOf(target, true);
  if (refused !== undefined) throw refused;
  const held = HeldStoreDirectory.openSync(path.dirname(target), options?.pin); // the temp, the rename and the directory fsync go through it
  try { replaceInHeldDirectorySync(held, target, data, options); } catch (error) { throw held.namedByPath(error); } finally { held.closeSync(); }
}

function replaceInHeldDirectorySync(held: HeldStoreDirectory, target: string, data: StoreFileData, options?: StoreFileWriteOptions): void {
  const name = path.basename(target);
  const temp = held.entry(`${name}.${suffixOf(options)}`);
  holdStoreTemp(temp);
  let fd: number;
  try { fd = openSync(temp, WRITE_FLAGS, options?.mode ?? 0o600); } catch (error) { releaseStoreTemp(temp); throw error; }
  const put = (chunk: string | Uint8Array): void => {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    let written = 0;
    while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
  };
  try {
    held.verifyOpenedSync(fd, path.basename(temp)); // before a byte is written: where the open goes by path, a directory swapped in gets no data
    if (typeof data === "function") data(put); else put(data);
    if (options?.sync !== false) fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    try { unlinkSync(temp); } catch { /* the temp file may be gone */ }
    releaseStoreTemp(temp);
    throw error;
  }
  closeSync(fd);
  const replaced = holdReplacedStoreFile(target); // R6 F-B2: the inode the rename takes away, when an erase in progress follows this file
  let before: StoreEntryIdentity | undefined;
  try { options?.beforeCommit?.(); before = held.identityOfSync(name); renameSyncWithRetry(temp, held.entry(name)); } catch (error) {
    settleReplacedStoreFile(target, replaced, false);
    try { unlinkSync(temp); } catch { /* the temp file may be gone */ }
    releaseStoreTemp(temp);
    throw error;
  }
  settleReplacedStoreFile(target, replaced, true);
  releaseStoreTemp(temp);
  held.refuseUnlandedSync(name, before);
  if (options?.sync !== false) fsyncStoreDirectorySync(held.entry("."));
}

/** The async form of `writeStoreFileSync`. */
export async function writeStoreFile(target: string, data: StoreFileData, options?: StoreFileWriteOptions): Promise<void> {
  const refused = refusalOf(target, true);
  if (refused !== undefined) throw refused;
  const held = HeldStoreDirectory.openSync(path.dirname(target)); // call-owned: open until this write settles
  try { held.refuseOtherThan(options?.directory); await replaceInHeldDirectory(held, target, data, options); } catch (error) { throw held.namedByPath(error); } finally { held.closeSync(); }
}

async function replaceInHeldDirectory(held: HeldStoreDirectory, target: string, data: StoreFileData, options?: StoreFileWriteOptions): Promise<void> {
  const name = path.basename(target);
  const temp = held.entry(`${name}.${suffixOf(options)}`);
  holdStoreTemp(temp);
  const handle = await open(temp, WRITE_FLAGS, options?.mode ?? 0o600).catch((error: unknown) => { releaseStoreTemp(temp); throw error; });
  try {
    if (typeof data === "function") { const chunks: Array<string | Uint8Array> = []; data((chunk) => { chunks.push(chunk); }); for (const chunk of chunks) await handle.writeFile(chunk); } else await handle.writeFile(data);
    if (options?.sync !== false) await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(temp).catch(() => undefined);
    releaseStoreTemp(temp);
    throw error;
  }
  const tempStats = options?.afterCommit === undefined ? undefined : await handle.stat().catch(async (error: unknown) => { await handle.close().catch(() => undefined); await unlink(temp).catch(() => undefined); releaseStoreTemp(temp); throw error; });
  await handle.close();
  const replaced = holdReplacedStoreFile(target); // R6 F-B2: the inode the rename takes away, when an erase in progress follows this file
  let before: StoreEntryIdentity | undefined;
  try { options?.beforeCommit?.(); before = held.identityOfSync(name); await renameWithRetry(temp, held.entry(name)); } catch (error) {
    settleReplacedStoreFile(target, replaced, false);
    await unlink(temp).catch(() => undefined);
    releaseStoreTemp(temp);
    throw error;
  }
  settleReplacedStoreFile(target, replaced, true);
  releaseStoreTemp(temp);
  held.refuseUnlandedSync(name, before);
  if (options?.sync !== false) fsyncStoreDirectorySync(held.entry("."));
  if (tempStats !== undefined) await options?.afterCommit?.(tempStats);
}

/** Append `data` to `target` (created 0600 when absent): no-follow open, refuses a symlinked target or parent; the bytes are synced when `sync` is not false. `pin` is the directory the caller opened its store in. */
export function appendStoreFileSync(target: string, data: string | Uint8Array, options?: { readonly mode?: number; readonly sync?: boolean; readonly pin?: StoreDirectoryPin | undefined }): void {
  const refused = refusalOf(target, false);
  if (refused !== undefined) throw refused;
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  const mode = options?.mode ?? 0o600, fd = options?.pin?.openSync(path.basename(target), APPEND_FLAGS, mode) ?? openPinnedStoreFileSync(target, APPEND_FLAGS, mode); // inside the caller's pinned directory, else the parent pinned at first use (r6 P1-2)
  try {
    fchmodSync(fd, mode);
    let written = 0;
    while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
    if (options?.sync !== false) fsyncSync(fd);
  } finally { closeSync(fd); }
}

/** The async form of `appendStoreFileSync`: the open and the write are in the directory held for the call. */
export async function appendStoreFile(target: string, data: string | Uint8Array, options?: { readonly mode?: number; readonly sync?: boolean }): Promise<void> {
  const refused = refusalOf(target, false);
  if (refused !== undefined) throw refused;
  const held = HeldStoreDirectory.openSync(path.dirname(target)), name = path.basename(target);
  try {
    const handle = await open(held.entry(name), APPEND_FLAGS, options?.mode ?? 0o600);
    try { held.verifyOpenedSync(handle.fd, name); await handle.writeFile(data); if (options?.sync !== false) await handle.sync(); } finally { await handle.close(); }
  } catch (error) { throw held.namedByPath(error); } finally { held.closeSync(); }
}

/** Remove one directory entry without following a link: a file, a symlink, a FIFO or a socket is unlinked; a directory is emptied entry by entry (without entering a link) and removed. */
export function removeEntryNoFollowSync(entry: string): void {
  let stats;
  try { stats = lstatSync(entry); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  if (!stats.isDirectory()) { unlinkSync(entry); return; }
  for (const name of readdirSync(entry)) removeEntryNoFollowSync(path.join(entry, name));
  rmdirSync(entry);
}

/** The async form of `removeEntryNoFollowSync`. */
export async function removeEntryNoFollow(entry: string): Promise<void> {
  let stats;
  try { stats = await lstat(entry); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  if (!stats.isDirectory()) { await unlink(entry); return; }
  for (const name of await readdir(entry)) await removeEntryNoFollow(path.join(entry, name));
  await rmdir(entry);
}

/** Throw when `target` or its parent directory is a symlink (for a writer that opens its own descriptor, such as a log that is read and appended on one descriptor). */
export function refuseLinkedStorePath(target: string): void {
  const refused = refusalOf(target, false);
  if (refused !== undefined) throw refused;
}

/** The flags of a read-and-append open that follows no link (the target is created 0600 when absent). */
export const STORE_READ_APPEND_FLAGS = constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW;

/**
 * Cut `target` to `length` bytes through a descriptor opened `O_WRONLY | O_NOFOLLOW` (no create): a link planted at the name after a check is refused by
 * the open (ELOOP), where `truncateSync(path)` would follow it and cut a file outside the store. The descriptor must be a regular file.
 */
export function truncateStoreFileSync(target: string, length: number): void {
  const fd = openPinnedStoreFileSync(target, constants.O_WRONLY | constants.O_NOFOLLOW); // the parent chain is verified after the open, before the cut (r6 P1-2)
  try {
    if (!fstatSync(fd).isFile()) throw new StoreFileRefusedError("target_is_not_a_file");
    ftruncateSync(fd, length);
  } finally { closeSync(fd); }
}


// ---- R6-F-D: the temps this process's writers hold ----
/**
 * The temp names (base names) a writer of this process created and has not yet renamed or removed, with how many writers hold each. A temp sweep under
 * the store lock removes a stray temp only when no writer of this process holds it (`storeTempHeld`); a temp a writer died holding is no longer held.
 */
const heldStoreTemps = new Map<string, number>();

/** Mark `temp` as held by a live writer of this process: call before the temp is created. */
export function holdStoreTemp(temp: string): void {
  const name = path.basename(temp);
  heldStoreTemps.set(name, (heldStoreTemps.get(name) ?? 0) + 1);
}

/** Release a hold of `holdStoreTemp` once the temp was renamed into place or removed (or its create failed). */
export function releaseStoreTemp(temp: string): void {
  const name = path.basename(temp), held = heldStoreTemps.get(name) ?? 0;
  if (held <= 1) heldStoreTemps.delete(name); else heldStoreTemps.set(name, held - 1);
}

/** Whether a writer of this process holds the temp named `temp` (a path or a base name). */
export function storeTempHeld(temp: string): boolean {
  return heldStoreTemps.has(path.basename(temp));
}

// ---- R6-F-B2: the old inode a replace or an unlink takes away, followed while an erase in progress asks for it ----

/** A follower of replaced store files: `wants` names the files it follows, and `linked` is told of one whose old inode another name still holds. */
export interface ReplacedStoreFileWatch { readonly wants: (target: string) => boolean; readonly linked: (target: string) => void }

const replacedStoreFileWatches = new Set<ReplacedStoreFileWatch>();

/** Register a follower of replaced store files; returns the function that removes it. */
export function watchReplacedStoreFiles(watch: ReplacedStoreFileWatch): () => void {
  replacedStoreFileWatches.add(watch);
  return () => { replacedStoreFileWatches.delete(watch); };
}

function wantedByWatch(target: string): boolean {
  for (const watch of replacedStoreFileWatches) { try { if (watch.wants(target)) return true; } catch { /* a follower that throws follows nothing */ } }
  return false;
}

/** Before a rename over `target` or an unlink of it: a read-only, no-follow, non-blocking descriptor on the inode it names, when a follower wants `target` (none otherwise). */
export function holdReplacedStoreFile(target: string): number | undefined {
  if (replacedStoreFileWatches.size === 0 || !wantedByWatch(target)) return undefined;
  try { return openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0)); } catch { return undefined; } // no file yet: nothing to take away
}

/**
 * After the rename or unlink: close the held descriptor. When the change `landed`, the held descriptor names the old inode only, so a link count above
 * zero means another name still holds the old bytes, and the followers of `target` are told (a descriptor that cannot be read counts as linked).
 */
export function settleReplacedStoreFile(target: string, fd: number | undefined, landed: boolean): void {
  if (fd === undefined) return;
  let linked: boolean;
  try { linked = fstatSync(fd).nlink > 0; } catch { linked = true; }
  try { closeSync(fd); } catch { /* closed already */ }
  if (!landed || !linked) return;
  for (const watch of replacedStoreFileWatches) { try { if (watch.wants(target)) watch.linked(target); } catch { /* the change landed */ } }
}

/** `unlinkSync(target)` with the old inode followed as `settleReplacedStoreFile` does: an unlink of a file another name links keeps its bytes there. */
export function unlinkStoreFileSync(target: string): void {
  const directory = HeldStoreDirectory.openSync(path.dirname(target));
  try {
    const held = holdReplacedStoreFile(target);
    try { unlinkSync(directory.entry(path.basename(target))); } catch (error) { settleReplacedStoreFile(target, held, false); throw directory.namedByPath(error); }
    settleReplacedStoreFile(target, held, true);
  } finally { directory.closeSync(); }
}

// ---- r6 P1-2: a store file opens only inside its pinned directory ----

/**
 * The identity (dev, ino) of a store directory and of each ancestor up to the store root, captured at construction (the service store) or at first use
 * (`FIRST_USE_PINS`). O_NOFOLLOW guards the last component of a path only: a parent directory exchanged with a link, or with another directory, redirects
 * a path open to a directory outside the store. Node has no openat, so the file is opened through the held directory's descriptor on Linux (by path elsewhere) and verified after the open, before the caller
 * writes, reads or cuts a byte: the directory is opened O_RDONLY | O_DIRECTORY | O_NOFOLLOW and its fstat must match the pin, the opened file must sit
 * on the pinned device, the chain up to the root re-read by path must match the pins, and the opened file must be an entry of the pinned directory. On
 * Linux that last check looks the entry up relative to the directory descriptor (`/proc/self/fd/<dir>/<name>`, and on a mismatch every entry of that
 * directory, so a file renamed inside the directory after the open still counts): no swap of a parent defeats it. A mismatch closes the descriptor and
 * refuses (value-free `StoreFileRefusedError`), and nothing is written, read or cut.
 *
 * Residual windows. (1) Where `/proc/self/fd` is missing (macOS, Windows, a container without /proc) the open goes by path: a swap between the check and
 * the open redirects it, and an O_CREAT open can leave an empty file of that name in the other directory before the descriptor is refused. On Linux the
 * open goes through the held directory. (2) On those platforms the entry check goes by path too, and a flipper that swaps back between the path reads
 * defeats it (measured on Linux with the /proc route off: about 3% of 5000 appends under a renameat2 RENAME_EXCHANGE loop). (3) The ancestors above the
 * directory are checked by path only.
 */
export class StoreDirectoryPin {
  private identities: ReadonlyArray<{ readonly dev: number; readonly ino: number }> | undefined;
  private readonly chain: readonly string[];
  private dirFd: number | undefined;
  private birth: bigint | undefined;

  /** `root` is the store root (default: the directory itself); the chain runs from the directory up to it. The root itself may be a symlink. */
  constructor(readonly directory: string, root: string = directory) {
    const chain = [path.resolve(directory)];
    const top = path.resolve(root);
    const inside = top === chain[0] || chain[0]!.startsWith(`${top}${path.sep}`);
    while (inside && chain[chain.length - 1] !== top) chain.push(path.dirname(chain[chain.length - 1]!));
    this.chain = chain;
    this.identities = this.read();
  }

  /** Open `name` in the pinned directory; the descriptor is verified before it is returned. Throws `StoreFileRefusedError` when the directory moved. */
  openSync(name: string, flags: number, mode?: number): number {
    const pinned = this.identities ?? (this.identities = this.read());
    if (pinned === undefined) throw missingDirectory();
    const relative = procDirectory(this.handle(pinned));
    const entry = this.entryPathSync(name); // in the held directory: a swap neither redirects the open nor makes it create a file elsewhere
    let fd: number;
    try { fd = openSync(entry, flags, mode); } catch (error) { throw namedByDirectory(error, relative, this.directory); }
    try { this.verifyOpened(fd, relative, name, pinned); } catch (error) { closeSync(fd); throw error; }
    return fd;
  }

  /** Verify a descriptor the caller opened as `name` in this directory (the same checks as `openSync`); returns its identity. Throws `StoreFileRefusedError`. */
  verifyDescriptorSync(fd: number, name: string): { readonly dev: number; readonly ino: number } {
    const pinned = this.identities ?? (this.identities = this.read());
    if (pinned === undefined) throw missingDirectory();
    this.verifyOpened(fd, procDirectory(this.handle(pinned)), name, pinned);
    const opened = fstatSync(fd);
    return { dev: opened.dev, ino: opened.ino };
  }

  /** Throw `StoreFileRefusedError` unless the directory still matches the pin and `name` in it is the file `identity` names. */
  verifyEntrySync(name: string, identity: { readonly dev: number; readonly ino: number }): void {
    const pinned = this.identities ?? (this.identities = this.read());
    if (pinned === undefined) throw missingDirectory();
    const relative = procDirectory(this.handle(pinned));
    const current = this.read();
    if (current === undefined || current.some((each, index) => !sameIdentity(each, pinned[index]!))) throw new StoreFileRefusedError("outside_store_root");
    if (!entryIs(relative === undefined ? path.join(this.chain[0]!, name) : `${relative}/${name}`, identity)) throw new StoreFileRefusedError("outside_store_root");
  }

  /**
   * The path of `name` in this directory, for a path call (an unlink) the caller makes at once: the directory is checked against the pin first (the held
   * descriptor's fstat, and the chain re-read by path). On Linux the path is `/proc/self/fd/<dir>/<name>`, looked up relative to the pinned directory;
   * elsewhere it is the plain path, and a swap between this check and the caller's call is the residual window. Throws `StoreFileRefusedError`.
   */
  entryPathSync(name: string): string {
    const pinned = this.identities ?? (this.identities = this.read());
    if (pinned === undefined) throw missingDirectory();
    const relative = procDirectory(this.handle(pinned));
    const current = this.read();
    if (current === undefined || current.some((each, index) => !sameIdentity(each, pinned[index]!))) throw new StoreFileRefusedError("outside_store_root");
    return relative === undefined ? path.join(this.chain[0]!, name) : `${relative}/${name}`;
  }

  /**
   * The pinned directory's own identity, with the directory held open: the file system gives the inode number of a removed directory to a new one, but
   * not while a descriptor keeps it, so an equal number then means the same directory. A directory this process may not open for reading is known by
   * its number only.
   */
  identitySync(): StoreEntryIdentity {
    const pinned = this.identities ?? (this.identities = this.read());
    if (pinned === undefined) throw missingDirectory();
    try { this.handle(pinned); } catch (error) { if (!cannotOpenDirectory(error)) throw error; }
    return pinned[0]!;
  }
  /** Hold the directory open from now on, when it is there and can be opened; the next use reports what is wrong otherwise. */
  holdSync(): void {
    try { this.identitySync(); } catch { /* the next use refuses it, or pins it once it exists */ }
  }
  /** Whether the path still names the pinned directory (true while there was none to pin). */
  isCurrentSync(): boolean {
    if (this.identities === undefined) return true;
    try { return sameIdentity(pinStatSync(this.directory), this.identitySync()); } catch { return false; }
  }

  /** Close the held directory descriptor (the next open reopens it and checks it against the pin). A new directory with the same inode number is told apart from then on only by a creation time noted by now (`directoryBirth`). */
  release(): void {
    if (this.dirFd === undefined) return;
    const fd = this.dirFd;
    this.birth ??= directoryBirth(fd);
    this.dirFd = undefined;
    try { closeSync(fd); } catch { /* the descriptor is gone either way */ }
  }

  /** The directory descriptor, opened O_RDONLY | O_DIRECTORY | O_NOFOLLOW once and held: its fstat matched the pin when it was opened. */
  private handle(pinned: ReadonlyArray<{ readonly dev: number; readonly ino: number }>): number {
    if (this.dirFd !== undefined) return this.dirFd;
    let fd: number;
    try { fd = openSync(this.chain[0]!, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ELOOP" || code === "ENOTDIR") throw new StoreFileRefusedError("parent_is_symlink");
      if (code === "ENOENT") throw missingDirectory();
      throw error;
    }
    let same = false;
    try { same = sameIdentity(fstatSync(fd), pinned[0]!) && this.bornAsPinned(fd); } finally { if (!same) closeSync(fd); }
    if (!same) throw new StoreFileRefusedError("outside_store_root");
    this.dirFd = fd;
    return fd;
  }

  /** Whether the directory `fd` holds has the creation time the pin noted, where the file system keeps one: a released pin has only that to tell its own directory from a new one that was given the same inode number. */
  private bornAsPinned(fd: number): boolean {
    if (this.birth !== undefined) return fstatSync(fd, { bigint: true }).birthtimeNs === this.birth;
    this.birth = directoryBirth(fd);
    return true;
  }
  private verifyOpened(fd: number, relative: string | undefined, name: string, pinned: ReadonlyArray<{ readonly dev: number; readonly ino: number }>): void {
    const opened = relative === undefined ? fstatSync(fd) : pinStatSync(`/proc/self/fd/${fd}`); // the descriptor's own identity
    if (opened.dev !== pinned[0]!.dev) throw new StoreFileRefusedError("outside_store_root");
    const current = this.read();
    if (current === undefined || current.some((identity, index) => !sameIdentity(identity, pinned[index]!))) throw new StoreFileRefusedError("outside_store_root");
    if (relative !== undefined) {
      if (entryIs(`${relative}/${name}`, opened)) return;
      for (const other of readdirSync(relative)) if (entryIs(`${relative}/${other}`, opened)) return;
      throw new StoreFileRefusedError("outside_store_root");
    }
    if (!entryIs(path.join(this.chain[0]!, name), opened)) throw new StoreFileRefusedError("outside_store_root");
    const after = this.read(); // by path the entry lookup above walks the chain once more
    if (after === undefined || after.some((identity, index) => !sameIdentity(identity, pinned[index]!))) throw new StoreFileRefusedError("outside_store_root");
  }

  /** The chain's identities by path: each inner directory lstat (a link is refused), the root stat. Undefined when a directory is missing. */
  private read(): ReadonlyArray<{ readonly dev: number; readonly ino: number }> | undefined {
    const out: Array<{ readonly dev: number; readonly ino: number }> = [];
    for (let index = 0; index < this.chain.length; index += 1) {
      let stats;
      try { stats = index === this.chain.length - 1 ? pinStatSync(this.chain[index]!) : lstatSync(this.chain[index]!); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
        throw error;
      }
      if (stats.isSymbolicLink()) throw new StoreFileRefusedError("parent_is_symlink");
      out.push({ dev: stats.dev, ino: stats.ino });
    }
    return out;
  }
}

function missingDirectory(): Error {
  return Object.assign(new Error("The memory store directory is missing."), { code: "ENOENT" });
}

function entryIs(entry: string, opened: { readonly dev: number; readonly ino: number }): boolean {
  try { return sameIdentity(lstatSync(entry), opened); } catch { return false; }
}

function sameIdentity(a: { readonly dev: number; readonly ino: number }, b: { readonly dev: number; readonly ino: number }): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

let procFdUsable: boolean | undefined;
/** `/proc/self/fd/<fd>` on Linux (a lookup relative to the descriptor's directory), else undefined. */
function procDirectory(dirFd: number): string | undefined {
  procFdUsable ??= procFdResolves(dirFd);
  return procFdUsable ? `/proc/self/fd/${dirFd}` : undefined;
}

/** Pins of the parent directories the generic helpers opened a file in, captured at first use and kept for the process. */
const FIRST_USE_PINS = new Map<string, StoreDirectoryPin>();
/** The pins that hold a directory descriptor, least recently used first; past `HELD_PIN_DESCRIPTORS` the oldest releases it and keeps its identity. */
const HELD_PINS = new Map<string, StoreDirectoryPin>();
const HELD_PIN_DESCRIPTORS = 64;

/** Open `target` through the pin of its parent directory (captured at first use). */
export function openPinnedStoreFileSync(target: string, flags: number, mode?: number): number {
  const directory = path.resolve(path.dirname(target));
  const known = FIRST_USE_PINS.get(directory);
  const pin = known ?? new StoreDirectoryPin(directory);
  let fd: number;
  try { fd = pin.openSync(path.basename(target), flags, mode); } catch (error) {
    if (!HELD_PINS.has(directory)) pin.release(); // the directory a failed open opened is closed again, unless the bounded set holds it
    throw error;
  }
  if (known === undefined) FIRST_USE_PINS.set(directory, pin);
  HELD_PINS.delete(directory);
  HELD_PINS.set(directory, pin);
  if (HELD_PINS.size > HELD_PIN_DESCRIPTORS) {
    const [oldest, oldestPin] = HELD_PINS.entries().next().value as [string, StoreDirectoryPin];
    HELD_PINS.delete(oldest);
    oldestPin.release();
  }
  return fd;
}
/** Store roots pinned when a store object resolved its root (`pinStoreFilePath`): the latest construction over a root sets its pin. */
const ROOT_PINS = new Map<string, StoreDirectoryPin>();

/** Pin the (dev, ino) of the directory that holds `resolved` (a store's document path, resolved once at construction); returns `resolved`. */
export function registerStoreRootPin(resolved: string): string {
  const directory = path.dirname(resolved);
  ROOT_PINS.get(directory)?.release();
  ROOT_PINS.set(directory, new StoreDirectoryPin(directory));
  storeRootPin(directory)?.holdSync(); // from the construction on, not from the first use
  return resolved;
}

/** The pin registered for the store root `directory`, if a store pinned it. */
export function storeRootPin(directory: string): StoreDirectoryPin | undefined {
  return heldRootPin(directory, ROOT_PINS.get(directory)); // the held root descriptors are bounded (r8 N1)
}
import { statSync as pinStatSync } from "node:fs"; // at the end of the file so that no line above it moves

// ---- r8 N1: the store root pins hold a bounded number of directory descriptors ----
/** The root pins that may hold a directory descriptor, least recently used first; past `HELD_ROOT_PIN_DESCRIPTORS` the oldest releases it. */
const HELD_ROOT_PINS = new Map<string, StoreDirectoryPin>();
const HELD_ROOT_PIN_DESCRIPTORS = 64;

/**
 * Mark the root pin of `directory` as most recently used and release the descriptor of the oldest past the bound. A released pin keeps its (dev, ino):
 * and, where `directoryBirth` could tell it, the creation time: its next use reopens the directory and checks it against both. The pin's methods use its descriptor only within one synchronous call, and a
 * release runs only here, between calls.
 */
function heldRootPin(directory: string, pin: StoreDirectoryPin | undefined): StoreDirectoryPin | undefined {
  HELD_ROOT_PINS.delete(directory);
  if (pin === undefined) return undefined;
  HELD_ROOT_PINS.set(directory, pin);
  while (HELD_ROOT_PINS.size > HELD_ROOT_PIN_DESCRIPTORS) {
    const [oldest, oldestPin] = HELD_ROOT_PINS.entries().next().value as [string, StoreDirectoryPin];
    HELD_ROOT_PINS.delete(oldest);
    oldestPin.release();
  }
  return pin;
}

// ---- every replace runs inside one held directory ----

/** A read or a write refused because the directory at the store's path is not the one that was opened. */
const DIRECTORY_REPLACED = "The memory store directory was moved or replaced after it was opened, so this read or write was refused: the directory at that path now is another one. Open the store or event log again to use the directory that is there now, or move the original directory back.";
/** A replace that did not land in the store directory (possible only where a rename has to go by path). */
const REPLACE_ELSEWHERE = "The memory store directory moved while a file in it was replaced, and the new file did not land in it, so the write is not reported as saved. Check the directory that took its place: a file with the same name there may have been replaced.";
/** A replace that landed in the store directory, whose path names another directory now. */
const REPLACE_NOT_CONFIRMED = "The memory store directory moved while a file in it was replaced. The new file stayed in the store's own directory, but the store's path names another directory now, so the write is not reported as saved.";

/** The device and inode of a file or a directory. */
export interface StoreEntryIdentity { readonly dev: number; readonly ino: number }

/**
 * Whether lookups through `/proc/self/fd/<fd>` reach the directory `dirFd` holds: decided once per process, by walking into it and comparing the device
 * and inode with the descriptor's own. False where `/proc` is missing, hidden or a stand-in, and under a Node permission set that grants no write there.
 * The decision never changes afterwards, so a write that the held directory refuses is refused, never retried by path.
 */
function procFdResolves(dirFd: number): boolean {
  if (process.platform !== "linux") return false;
  try {
    const permission = (process as { readonly permission?: { has(scope: string, reference?: string): boolean } }).permission;
    if (permission !== undefined && !(permission.has("fs.write", "/proc/self/fd") && permission.has("fs.read", "/proc/self/fd"))) return false;
    return sameIdentity(pinStatSync(`/proc/self/fd/${dirFd}/.`), fstatSync(dirFd));
  } catch { return false; }
}

/** `error` with the descriptor route `route` in its message and paths replaced by the directory's own path. */
function namedByDirectory(error: unknown, route: string | undefined, directory: string): unknown {
  if (route === undefined || !(error instanceof Error)) return error;
  const named = error as NodeJS.ErrnoException & { dest?: string };
  const byPath = (text: string): string => text.replaceAll(`${route}/`, path.join(directory, path.sep));
  try {
    named.message = byPath(named.message);
    if (typeof named.path === "string") named.path = byPath(named.path);
    if (typeof named.dest === "string") named.dest = byPath(named.dest);
  } catch { /* a frozen error keeps its words */ }
  return named;
}

/**
 * One store directory, held open by a descriptor this object owns for the length of one write. Node has no `openat` or `renameat`, and a rename by path
 * looks up the parent of each of its two names separately: a directory exchanged between those lookups sends the file into the directory that took its
 * place, over a file of the same name. On Linux {@link entry} names a file as `/proc/self/fd/<fd>/<name>`, which the kernel looks up in the held
 * directory whatever its path names now, so the temp, both names of the rename, the directory fsync and the cleanup stay in one directory.
 *
 * Where that route does not work (macOS, Windows, a Linux host without a usable `/proc/self/fd`) the names are plain paths and the window inside the
 * rename call remains: {@link refuseUnlandedSync} then finds that the file did not land here and the write is refused, not reported as saved, but the
 * file it replaced in the other directory is gone (the rename took its inode away, and nothing in this process holds it).
 */
export class HeldStoreDirectory {
  private constructor(private readonly directory: string, readonly identity: StoreEntryIdentity, private fd: number | undefined, private readonly route: string | undefined) {}

  /**
   * Hold `directory`. With a pin (`pin`, by default the one registered for a store root; `null` for none) the directory held must be the pinned one,
   * else this throws `StoreFileRefusedError`. A directory this process may write but not list cannot be opened: its names stay plain paths.
   */
  static openSync(directory: string, pin: StoreDirectoryPin | null | undefined = storeRootPin(directory)): HeldStoreDirectory {
    let fd: number | undefined;
    try { fd = openSync(directory, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0)); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ELOOP" || (code === "ENOTDIR" && isLink(directory))) throw new StoreFileRefusedError("parent_is_symlink");
      if (!cannotOpenDirectory(error)) throw error;
    }
    try {
      const stats = fd === undefined ? pinStatSync(directory) : fstatSync(fd);
      const identity = { dev: stats.dev, ino: stats.ino };
      if (pin != null && !sameIdentity(identity, pin.identitySync())) throw new StoreFileRefusedError("outside_store_root");
      return new HeldStoreDirectory(directory, identity, fd, fd === undefined ? undefined : procDirectory(fd));
    } catch (error) {
      if (fd !== undefined) closeSync(fd);
      throw error;
    }
  }

  /** Throw `StoreFileRefusedError` unless this is the directory `known` names, when the caller knows it. */
  refuseOtherThan(known: StoreEntryIdentity | undefined): void {
    if (known !== undefined && !sameIdentity(known, this.identity)) throw new StoreFileRefusedError("outside_store_root");
  }

  /** The path of `name` in this directory for a call made while it is held. */
  entry(name: string): string {
    return this.route === undefined ? path.join(this.directory, name) : `${this.route}/${name}`;
  }

  /** The descriptor, for an fsync of the directory; undefined when the directory could not be opened. */
  get descriptor(): number | undefined { return this.fd; }

  /** What `name` holds now (a link is not followed); undefined when there is no such entry. */
  identityOfSync(name: string): StoreEntryIdentity | undefined {
    try { const stats = lstatSync(this.entry(name)); return { dev: stats.dev, ino: stats.ino }; } catch { return undefined; }
  }

  /** Throw `StoreFileRefusedError` unless the directory's path still names the directory held. */
  refuseMovedSync(operation: "write" | "read" | "replace" | "confirm" = "write"): void {
    let current: StoreEntryIdentity | undefined;
    try { current = pinStatSync(this.directory); } catch { current = undefined; }
    if (current === undefined || !sameIdentity(current, this.identity)) throw new StoreFileRefusedError("outside_store_root", operation);
  }

  /** Throw `StoreFileRefusedError` unless `fd`, just opened as `name`, is a file of this directory: called before a byte is written. Returns its identity. */
  verifyOpenedSync(fd: number, name: string): StoreEntryIdentity {
    const opened = fstatSync(fd);
    if (!this.holdsSync(name, opened)) throw new StoreFileRefusedError("outside_store_root");
    return { dev: opened.dev, ino: opened.ino };
  }

  /** Whether `name` in this directory is the file `written`. By path, the path must name this directory before and after the lookup. */
  holdsSync(name: string, written: StoreEntryIdentity): boolean {
    try {
      if (this.route === undefined) this.refuseMovedSync();
      const found = entryIs(this.entry(name), written);
      if (this.route === undefined) this.refuseMovedSync();
      return found;
    } catch { return false; }
  }

  /**
   * After a rename onto `name`, which held `before`: throw unless the name changed hands here. A writer that replaced the same name again since then is
   * fine; a name that still holds the old file (or, by path, nothing at all or another directory) means the rename landed in a directory swapped in.
   */
  refuseUnlandedSync(name: string, before: StoreEntryIdentity | undefined): void {
    if (this.route === undefined) this.refuseMovedSync("replace");
    const now = this.identityOfSync(name);
    if (now === undefined ? this.route === undefined : before !== undefined && sameIdentity(now, before)) throw new StoreFileRefusedError("outside_store_root", "replace");
  }

  /** After an open for reading, before a byte is read: by path, throw unless the path still names this directory (through the descriptor the open cannot leave it). */
  refuseMovedReadSync(): void { if (this.route === undefined) this.refuseMovedSync("read"); }

  /** `error` with this directory's path in place of the descriptor route. */
  namedByPath(error: unknown): unknown { return namedByDirectory(error, this.route, this.directory); }

  /** Close the descriptor. No call that used {@link entry} may still be running. */
  closeSync(): void {
    const fd = this.fd;
    this.fd = undefined;
    if (fd !== undefined) try { closeSync(fd); } catch { /* the descriptor is gone either way */ }
  }
}

/** Whether an open of a directory failed because this process or platform may not open it (its files may still be reachable by path). */
function cannotOpenDirectory(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EACCES" || code === "EPERM" || code === "EISDIR";
}
/** `statfs` types whose directories keep one creation time for life: ext2/3/4, XFS, Btrfs. An overlay is not one: it reports another time once the directory is copied up. */
const FIXED_BIRTH_FILE_SYSTEMS: ReadonlySet<number> = new Set([0xef53, 0x58465342, 0x9123683e]);
/**
 * The creation time of the directory `fd` holds; undefined where it is not known to be fixed. Where Node cannot read creation times it reports the change
 * time, which moves with every change: a time equal to the change time counts only once this process has read one that differs.
 */
let birthTimesRead = false;
function directoryBirth(fd: number): bigint | undefined {
  const route = procDirectory(fd);
  if (route === undefined) return undefined;
  try {
    if (!FIXED_BIRTH_FILE_SYSTEMS.has(pinStatfsSync(`${route}/.`).type)) return undefined;
    const { birthtimeNs, ctimeNs } = fstatSync(fd, { bigint: true });
    if (birthtimeNs !== 0n && birthtimeNs !== ctimeNs) birthTimesRead = true;
    return birthTimesRead && birthtimeNs !== 0n ? birthtimeNs : undefined;
  } catch { return undefined; }
}
import { statfsSync as pinStatfsSync } from "node:fs";
function isLink(entry: string): boolean {
  try { return lstatSync(entry).isSymbolicLink(); } catch { return false; }
}

/** The directory of `target` with links resolved once, then held (a move or a removal beside a legacy name may sit in a linked directory). */
function holdDirectoryOf(target: string): HeldStoreDirectory {
  return HeldStoreDirectory.openSync(pinRealpathSync.native(path.dirname(target)));
}

/** Rename one store entry (a file moved aside, a rebuilt database): both names' directories are held first, so an exchange of a directory redirects neither. */
export function renameStoreEntrySync(from: string, to: string): void {
  const source = holdDirectoryOf(from);
  try {
    const target = holdDirectoryOf(to);
    try {
      const name = path.basename(to), before = target.identityOfSync(name);
      renameSync(source.entry(path.basename(from)), target.entry(name));
      target.refuseUnlandedSync(name, before);
    } catch (error) { throw source.namedByPath(target.namedByPath(error)); } finally { target.closeSync(); }
  } finally { source.closeSync(); }
}

/** `unlinkSync(target)` in its held directory: a link at the name is removed, not followed. */
export function unlinkStoreEntrySync(target: string): void {
  const held = holdDirectoryOf(target);
  try { unlinkSync(held.entry(path.basename(target))); } catch (error) { throw held.namedByPath(error); } finally { held.closeSync(); }
}
import { realpathSync as pinRealpathSync } from "node:fs";

/**
 * The directory of `target`, held for one read, when the caller (`own`) or a store root pinned it; undefined for any other directory (the read goes by path). Throws a
 * read refusal when the path names another directory now: the file there is another store's, and serving it, or merging it into the next save, would
 * hand one store's records to the other. The caller opens `entry(name)`, calls `refuseMovedReadSync`, and closes the hold once the file is open.
 */
export function holdStoreRootForReadSync(target: string, own?: StoreDirectoryPin): HeldStoreDirectory | undefined {
  const directory = path.dirname(target), pin = own ?? storeRootPin(directory);
  if (pin === undefined) return undefined;
  try { return HeldStoreDirectory.openSync(directory, pin); } catch (error) { throw error instanceof StoreFileRefusedError ? new StoreFileRefusedError(error.reason, "read") : error; }
}

// ---- a write in the directory an object other than a record store pinned (`pinned-store-file.ts`) ----
/** What gives the pin for an options object of `writeFileExclusively`. Kept beside the object, so the public options stay as they are. */
const WRITE_PINS = new WeakMap<object, () => StoreDirectoryPin>();
/**
 * Options that make `writeFileExclusively` write only in the directory the pin names, as `pinnedRoot` does for a record store's root. `take` returns the
 * pin and marks it as used. It runs when the write starts, not here: a write waits for its turn, and a pin released meanwhile opens its directory again.
 */
export function pinnedWriteOptions(take: () => StoreDirectoryPin): { readonly pinnedRoot: true } {
  const options = Object.freeze({ pinnedRoot: true as const });
  WRITE_PINS.set(options, take);
  return options;
}
/** Take the pin {@link pinnedWriteOptions} put with `options`, if any. */
export function writePinOf(options: object): StoreDirectoryPin | undefined { return WRITE_PINS.get(options)?.(); }
