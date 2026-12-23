// The one node:sqlite connection Studio opens for its own tables. Typed locally and imported dynamically,
// as core does, so loading @omega/studio never hard-fails on a Node without node:sqlite: only opening a
// dev store does, with an actionable message.

import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export type SqliteValue = string | number | bigint | null;

export interface SqliteStatement {
  run(...params: SqliteValue[]): { readonly changes: number | bigint };
  get(...params: SqliteValue[]): Record<string, unknown> | undefined;
  all(...params: SqliteValue[]): Record<string, unknown>[];
}

export interface SqliteConnection {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

interface SqliteModule {
  readonly DatabaseSync: new (location: string, options?: { timeout?: number; readOnly?: boolean }) => SqliteConnection;
}

/** A refusal with a fixed message supplied by Studio. */
class StoreFileRefusal extends Error {
  constructor(message: string, readonly code?: "store_unreadable") { super(message); }
}

/** Retain filesystem codes without Node's path-bearing message and fields. */
function redactStoreFilesystemError(error: unknown, message = "Studio store file is not accessible"): Error {
  const redacted = new Error(error instanceof StoreFileRefusal ? error.message : message);
  if (error instanceof Error) {
    const { code, errno } = error as NodeJS.ErrnoException;
    if (typeof code === "string") Object.assign(redacted, { code });
    if (typeof errno === "number") Object.assign(redacted, { errno });
  }
  return redacted;
}

export async function openReadOnlyStudioSqlite(location: string): Promise<SqliteConnection> {
  const moduleName = "node:sqlite";
  const sqlite = await import(moduleName) as SqliteModule;
  try {
    if (![location, `${location}-wal`, `${location}-shm`].every((file) => lstatSync(file).isFile())) throw new StoreFileRefusal("Candidate needs an existing live WAL store");
    return new sqlite.DatabaseSync(location, { readOnly: true });
  } catch (error) {
    throw redactStoreFilesystemError(error);
  }
}
/**
 * A writer opened, closed or replaced the store while it was being read, so the reads may mix two states of it. The message
 * names what happened and carries no value from the store.
 */
export class StudioStoreChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StudioStoreChangedError";
  }
}

/**
 * A store file's identity, or undefined when it does not exist. "inode" is the file itself (device, inode, birth time);
 * "content" adds what any write to it changes (size, modification and change times, mode, link count). Exact 64-bit
 * fields. Anything but a regular file, and any error but a missing file, throws.
 */
function storeFileIdentity(file: string, detail: "inode" | "content"): string | undefined {
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (info === undefined) return undefined;
  if (!info.isFile()) throw new Error("A store file is not a regular file");
  const inode = [info.dev, info.ino, info.birthtimeNs];
  return (detail === "inode" ? inode : [...inode, info.size, info.mtimeNs, info.ctimeNs, info.mode, info.nlink]).join(":");
}

/** Runs `read` inside one read transaction, so every statement in it sees one snapshot. A read error wins over a COMMIT error. */
function readOneSnapshot<T>(db: SqliteConnection, read: (db: SqliteConnection) => T): T {
  db.exec("BEGIN;");
  let value: T;
  try { value = read(db); } catch (error) {
    try { db.exec("ROLLBACK;"); } catch { /* the read error is the one reported */ }
    throw error;
  }
  db.exec("COMMIT;");
  return value;
}

/** Reads, then checks `stillSame` before closing; a failed check throws StudioStoreChangedError over the read's result or error. */
function readThenVerify<T>(db: SqliteConnection, read: (db: SqliteConnection) => T, stillSame: () => boolean, changed: string): T {
  try {
    let outcome: { readonly value: T } | { readonly error: unknown };
    try { outcome = { value: readOneSnapshot(db, read) }; } catch (error) { outcome = { error }; }
    let same = false;
    try { same = stillSame(); } catch { /* a store file that cannot be checked counts as changed */ }
    if (!same) throw new StudioStoreChangedError(changed);
    if ("error" in outcome) throw outcome.error;
    return outcome.value;
  } finally { db.close(); }
}

/**
 * Reads an existing store without changing it, from one consistent state, and throws StudioStoreChangedError when a writer
 * opened, closed or replaced it during the read. The -wal and -shm side files are probed once and decide how it opens:
 * - Neither (a cleanly closed store: SQLite checkpoints and removes both when the last connection closes): the main file's
 *   identity and content stat are taken first, then it opens with SQLite's `immutable=1` read-only URI, which takes no
 *   locks, creates no -shm or -wal and does not write the header. immutable=1 also ignores any writer, so after `read` (and
 *   before the connection closes) the side files must still be absent and the main file's stat identical; otherwise a
 *   writer opened the store somewhere between the probe and the last read and what was read may be stale or torn.
 * - Both (a live store): it opens read-only through SQLite's locking, and `read` runs inside one read transaction, so the
 *   answer comes from one snapshot even while a writer commits. The main file and both side files must keep their identity
 *   from the probe to the first read and after the last one; side files that vanished mean the last writer closed the
 *   store, and the read is refused before SQLite could recreate them.
 * - Exactly one: a half-present WAL, refused with a plain Error.
 * Errors from opening or from `read` are rethrown; when the store also changed, StudioStoreChangedError is thrown instead.
 */
export async function readStudioStoreSnapshot<T>(location: string, read: (db: SqliteConnection) => T): Promise<T> {
  const moduleName = "node:sqlite";
  const sqlite = await import(moduleName) as SqliteModule;
  const wal = `${location}-wal`, shm = `${location}-shm`;
  const main = storeFileIdentity(location, "content");
  if (main === undefined) throw new Error("No store file");
  const sides = [storeFileIdentity(wal, "inode"), storeFileIdentity(shm, "inode")];
  if (sides[0] === undefined && sides[1] === undefined) {
    const closedStill = () => storeFileIdentity(wal, "inode") === undefined && storeFileIdentity(shm, "inode") === undefined &&
      storeFileIdentity(location, "content") === main;
    const db = new sqlite.DatabaseSync(`${pathToFileURL(location).href}?immutable=1`, { readOnly: true });
    return readThenVerify(db, read, closedStill, "a writer opened, changed or closed the store during the readiness check");
  }
  if (sides[0] === undefined || sides[1] === undefined) throw new Error("A half-present store WAL (one of -wal and -shm)");
  const mainInode = storeFileIdentity(location, "inode");
  const liveStill = () => storeFileIdentity(location, "inode") === mainInode && storeFileIdentity(wal, "inode") === sides[0] &&
    storeFileIdentity(shm, "inode") === sides[1];
  const changed = "a writer closed or replaced the store during the readiness check";
  // SQLite opens the files lazily: the constructor reads nothing, so a check here comes before SQLite could recreate a side file.
  const db = new sqlite.DatabaseSync(location, { readOnly: true });
  let live = false;
  try { live = liveStill(); } catch { /* a store file that cannot be checked counts as changed */ }
  if (!live) {
    db.close();
    throw new StudioStoreChangedError(changed);
  }
  return readThenVerify(db, read, liveStill, changed);
}
/**
 * Refuses, by reading the file's first bytes and nothing else (no SQLite open), anything that is not an existing regular
 * SQLite database in WAL mode: a missing file, a directory or link, a zero-byte or non-SQLite file, a rollback-journal
 * (journal_mode=delete) copy. Header bytes 18 and 19 (file format write/read version) are 2 for WAL.
 */
export function assertWalStoreFile(location: string): void {
  const refusal = (reason: string) => `Studio store is not ready for admission (${reason}); nothing was written`;
  try {
    if (!lstatSync(location).isFile()) throw new StoreFileRefusal(refusal("not a regular file"));
    const header = Buffer.alloc(20);
    const fd = openSync(location, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    let read: number;
    try { read = readSync(fd, header, 0, 20, 0); } finally { closeSync(fd); }
    if (read < 20 || header.subarray(0, 16).toString("latin1") !== "SQLite format 3\0") throw new StoreFileRefusal(refusal("not a SQLite database"));
    if (header[18] !== 2 || header[19] !== 2) throw new StoreFileRefusal(refusal("not in WAL mode"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    throw redactStoreFilesystemError(error, refusal(code === "ENOENT" ? "no store file" : "unreadable"));
  }
}

/**
 * Opens an existing WAL-mode store read-write without anything that could write before the caller has looked: no directory
 * creation, no file creation (SQLite's `mode=rw` never creates; a file that vanished is an error), no chmod, no journal_mode
 * or auto_vacuum pragma. Verifies the journal mode is WAL. Call assertWalStoreFile first.
 */
export async function openExistingWalStudioSqlite(location: string, timeoutMs = 5_000): Promise<SqliteConnection> {
  const moduleName = "node:sqlite";
  const sqlite = await import(moduleName) as SqliteModule;
  const db = new sqlite.DatabaseSync(`${pathToFileURL(location).href}?mode=rw`, { timeout: timeoutMs });
  try {
    db.exec("PRAGMA foreign_keys = ON;");
    if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") throw new Error("Studio store is not ready for admission (not in WAL mode); nothing was written");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Exact volume identity of a store's main file. */
export interface StudioStoreVolume { readonly dev: number; readonly ino: number }
/**
 * Typed writer-exclusion certificate from the supervisor gate, bound to the exact main file it excludes. dev/ino may be
 * decimal strings, compared exactly against a 64-bit stat (a JS number cannot hold every inode).
 */
export interface StudioStoreExclusion { readonly kind: "writer-excluded"; readonly volume: { readonly dev: number | string; readonly ino: number | string } }
export interface StudioSqliteSnapshot { readonly db: SqliteConnection; readonly volume: StudioStoreVolume; release(): void }

function ownedFile(file: string): { dev: number; ino: number; size: number; mtimeMs: number } {
  const info = lstatSync(file);
  if (!info.isFile() || (process.getuid !== undefined && info.uid !== process.getuid())) throw new StoreFileRefusal("Managed preparation needs owned regular store files");
  return { dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs };
}
/** A no-op header write must be refused; a connection that ignores readOnly (older node:sqlite) cannot observe. */
function assertReadOnly(db: SqliteConnection): void {
  const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
  if (!Number.isSafeInteger(version)) throw new StoreFileRefusal("Store read-only open not verified");
  let refused = false;
  db.exec("BEGIN;");
  try { db.exec(`PRAGMA user_version = ${String(version)}`); }
  catch (error) { refused = /readonly/i.test(error instanceof Error ? error.message : String(error)); }
  finally { db.exec("ROLLBACK;"); }
  if (!refused) throw new StoreFileRefusal("Store read-only open not honoured; the observation is unknown");
}
/** Checksum-validate every frame of the current WAL generation; corrupt, torn or uncommitted tails are refused, never truncated to main. */
function verifyStudioWal(wal: Buffer): void {
  if (wal.length === 0) return;
  const magic = wal.length >= 32 ? wal.readUInt32BE(0) : 0;
  if (magic !== 0x377f0682 && magic !== 0x377f0683) throw new StoreFileRefusal("Corrupt store WAL");
  const word = (offset: number) => magic === 0x377f0683 ? wal.readUInt32BE(offset) : wal.readUInt32LE(offset);
  const sum = (offset: number, length: number, seed: [number, number]): [number, number] => {
    let [first, second] = seed;
    for (let at = offset; at < offset + length; at += 8) {
      first = (first + word(at) + second) >>> 0;
      second = (second + word(at + 4) + first) >>> 0;
    }
    return [first, second];
  };
  const pageSize = wal.readUInt32BE(8), frame = 24 + pageSize;
  let seed = sum(0, 24, [0, 0]);
  if (seed[0] !== wal.readUInt32BE(24) || seed[1] !== wal.readUInt32BE(28) || pageSize < 512 || (wal.length - 32) % frame !== 0) throw new StoreFileRefusal("Corrupt store WAL");
  let committed = true;
  for (let at = 32; at < wal.length; at += frame) {
    if (wal.readUInt32BE(at + 8) !== wal.readUInt32BE(16) || wal.readUInt32BE(at + 12) !== wal.readUInt32BE(20)) break; // An older WAL generation.
    seed = sum(at + 24, pageSize, sum(at, 8, seed));
    if (seed[0] !== wal.readUInt32BE(at + 16) || seed[1] !== wal.readUInt32BE(at + 20)) throw new StoreFileRefusal("Corrupt store WAL");
    committed = wal.readUInt32BE(at + 4) !== 0;
  }
  if (!committed) throw new StoreFileRefusal("Store WAL has an uncommitted tail");
}

/**
 * Non-electing managed preparation snapshot of an existing store; never creates or migrates it, or repairs its main file or WAL.
 * live: the original file through normal SQLite locking, read-only (verified), one pinned read transaction including WAL-only
 * commits. Opening crash residue may still rebuild the source -shm (the WAL index).
 * closed: under a matching exclusion certificate, copy main and every extant WAL to a private scratch directory, verify the
 * source stayed byte-identical, and let SQLite recover the copy (it rebuilds SHM there). Any doubt throws; no main-only fallback.
 */
export async function snapshotStudioSqlite(location: string, mode: "live" | "closed", exclusion?: StudioStoreExclusion): Promise<StudioSqliteSnapshot> {
  const moduleName = "node:sqlite";
  const sqlite = await import(moduleName) as SqliteModule;
  let scratch: string | undefined, db: SqliteConnection | undefined;
  const release = () => {
    try { db?.exec("COMMIT;"); } catch { /* the read transaction never wrote */ }
    try { db?.close(); } finally { if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true }); }
  };
  try {
    const main = ownedFile(location), volume = Object.freeze({ dev: main.dev, ino: main.ino });
    if (mode === "live") {
      for (const suffix of ["-wal", "-shm"]) ownedFile(`${location}${suffix}`);
      db = new sqlite.DatabaseSync(location, { readOnly: true });
      assertReadOnly(db);
    } else {
      const certified = exclusion !== undefined && Object.hasOwn(exclusion, "volume") ? exclusion.volume : undefined;
      if (mode !== "closed" || exclusion?.kind !== "writer-excluded" || certified === undefined) throw new StoreFileRefusal("Unproven store writer exclusion");
      const base = path.basename(location);
      const extras = readdirSync(path.dirname(location)).filter((name) => name.startsWith(`${base}-`));
      if (extras.some((name) => name !== `${base}-wal` && name !== `${base}-shm`)) throw new StoreFileRefusal("Unsupported store journal or auxiliary file");
      const files = [location, ...(extras.includes(`${base}-wal`) ? [`${location}-wal`] : [])];
      // The main file is checked and read through ONE descriptor: the inode the grant certifies (exact 64-bit dev/ino) is the
      // inode whose bytes are copied, and the one the first stat saw, so no swap between stat and read goes unnoticed.
      const fd = openSync(location, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let first: ReturnType<typeof ownedFile>, mainBytes: Buffer;
      try {
        const info = fstatSync(fd), exact = fstatSync(fd, { bigint: true });
        if (!info.isFile() || (process.getuid !== undefined && info.uid !== process.getuid())) throw new StoreFileRefusal("Managed preparation needs owned regular store files");
        if (String(certified.dev) !== exact.dev.toString() || String(certified.ino) !== exact.ino.toString() || info.dev !== main.dev || info.ino !== main.ino) {
          throw new StoreFileRefusal("Unproven store writer exclusion");
        }
        first = { dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs };
        mainBytes = readFileSync(fd);
      } finally { closeSync(fd); }
      const before = [first, ...files.slice(1).map(ownedFile)], bytes = [mainBytes, ...files.slice(1).map((file) => readFileSync(file))];
      if (bytes[0]!.length < 100 || bytes[0]!.subarray(0, 16).toString("latin1") !== "SQLite format 3\0" || bytes[0]![18] !== 2) throw new StoreFileRefusal("Unsupported store image");
      if (bytes[1] !== undefined) verifyStudioWal(bytes[1]);
      // A fresh private (0700) mkdtemp directory: no fixed name to squat. No sweep: release() removes it on every path,
      // and nothing else is ever deleted.
      scratch = mkdtempSync(path.join(tmpdir(), `omega-managed-prep-${process.pid}-`));
      bytes.forEach((content, index) => writeFileSync(path.join(scratch!, path.basename(files[index]!)), content, { mode: 0o600, flag: "wx" }));
      const digest = (content: Buffer) => createHash("sha256").update(content).digest("hex");
      if (files.some((file, index) => JSON.stringify(ownedFile(file)) !== JSON.stringify(before[index]) || digest(readFileSync(file)) !== digest(bytes[index]!)) ||
          readdirSync(path.dirname(location)).filter((name) => name.startsWith(`${base}-`)).sort().join() !== extras.sort().join()) throw new StoreFileRefusal("Store changed during exclusive snapshot");
      db = new sqlite.DatabaseSync(path.join(scratch, base));
    }
    db.exec("BEGIN;");
    db.prepare("SELECT COUNT(*) AS n FROM sqlite_schema").get(); // Pins one snapshot for every later read.
    if (mode === "closed" && db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") throw new StoreFileRefusal("Unsupported store journal mode");
    const after = ownedFile(location);
    if (after.dev !== volume.dev || after.ino !== volume.ino) throw new StoreFileRefusal("Store volume changed during preparation");
    return { db, volume, release };
  } catch (error) {
    release();
    throw redactStoreFilesystemError(error);
  }
}
/** Opens an owner-only file-backed connection in WAL mode, creating its directory when needed. Attempts to enable incremental auto-vacuum; an existing database can retain its vacuum mode. `:memory:` opens a private in-memory database without WAL. */
export async function openStudioSqlite(location: string, timeoutMs = 5_000): Promise<SqliteConnection> {
  let sqlite: SqliteModule;
  try {
    const moduleName = "node:sqlite";
    sqlite = await import(moduleName) as SqliteModule;
  } catch (error) {
    throw new Error(`The Studio dev store needs Node's node:sqlite module (Node 22.13 or later): ${error instanceof Error ? error.message : String(error)}`);
  }
  if (location !== ":memory:") {
    try {
      mkdirSync(path.dirname(location), { recursive: true, mode: 0o700 });
      // Set file permissions before SQLite writes private data. Leave the parent directory's permissions alone.
      // SQLite creates new journal/WAL/SHM files with the database's mode; tighten existing ones too.
      privateStudioFile(location, true);
      for (const suffix of ["-journal", "-wal", "-shm"]) privateStudioFile(`${location}${suffix}`, false);
    } catch (error) {
      throw redactStoreFilesystemError(error);
    }
  }
  const db = new sqlite.DatabaseSync(location, { timeout: timeoutMs }), waitUntil = Date.now() + timeoutMs;
  db.exec("PRAGMA foreign_keys = ON;");
  // A new store is incremental, so retention can give deleted runs' pages back (KI-STUDIO-03). SQLite applies this only
  // to a database with no tables yet, and only before the WAL switch writes the file's first page; an existing store
  // keeps its mode and its freed pages stay reusable free space. A store that could not be made incremental still opens.
  // Skipped when already incremental: setting it again would write the file on every open.
  try {
    if (Number(db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum) !== 2) db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
  } catch { /* e.g. another process is creating the same file */ }
  if (location !== ":memory:") switchStoreToWal(db, location, waitUntil);
  return db;
}

/**
 * Create exclusively, or validate an existing regular file owned by this user before tightening its mode. An existing
 * file is read and tightened by its path, never through a descriptor: this process may already hold it open in SQLite
 * (core's audit store opens the audit file before Studio's own reads of it), and closing any descriptor on a file drops
 * every lock the process holds on that file. Without them, the next program that closes the file (the sqlite3 shell, a
 * database browser, a backup tool) takes itself for the last user and deletes the -wal and -shm files omega dev still
 * writes: omega dev stops seeing outside changes, and what it writes no longer reaches the file other programs read.
 */
function privateStudioFile(file: string, create: boolean): void {
  if (create) {
    let fd: number | undefined;
    try {
      fd = openSync(file, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0) | constants.O_CREAT | constants.O_EXCL, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    // A file this call has just created: no connection can hold it yet.
    if (fd !== undefined) {
      try { fchmodSync(fd, 0o600); } finally { closeSync(fd); }
      return;
    }
  }
  let info;
  try { info = lstatSync(file); } catch (error) {
    if (!create && (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!info.isFile() || (process.getuid !== undefined && info.uid !== process.getuid())) {
    throw new StoreFileRefusal("Studio needs a regular database file owned by the current user", "store_unreadable");
  }
  if ((info.mode & 0o777) !== 0o600) chmodSync(file, 0o600);
}

/** Runs `body` in one IMMEDIATE transaction (the write lock is taken before any read); refuses to nest. */
export function sqliteTransaction<T>(db: SqliteConnection, body: () => T): T {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const result = body();
    db.exec("COMMIT;");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK;"); } catch { /* SQLite already ended it: a full disk, an I/O error. The first error is the one to report. */ }
    throw error;
  }
}

/** One IMMEDIATE transaction, or, inside a transaction the caller already holds, a savepoint of it. */
export function sqliteWrite<T>(db: SqliteConnection, body: () => T): T {
  if (!beganOwnTransaction(db)) {
    db.exec("SAVEPOINT studio_nested_write;");
    try {
      const result = body();
      db.exec("RELEASE studio_nested_write;");
      return result;
    } catch (error) {
      try { db.exec("ROLLBACK TO studio_nested_write;"); db.exec("RELEASE studio_nested_write;"); }
      catch { /* SQLite already ended the whole transaction. The first error is the one to report. */ }
      throw error;
    }
  }
  try {
    const result = body();
    db.exec("COMMIT;");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK;"); } catch { /* SQLite already ended it: a full disk, an I/O error. The first error is the one to report. */ }
    throw error;
  }
}

function beganOwnTransaction(db: SqliteConnection): boolean {
  let holding: boolean | undefined;
  try {
    const value: unknown = Reflect.get(db, "isTransaction");
    holding = typeof value === "boolean" ? value : undefined;
  } catch {
    holding = undefined;
  }
  if (holding === true) return false;
  try {
    db.exec("BEGIN IMMEDIATE;");
    return true;
  } catch (error) {
    if (holding === false || !/within a transaction/i.test(error instanceof Error ? error.message : String(error))) throw error;
    return false;
  }
}

export function changes(result: { readonly changes: number | bigint }): number {
  return Number(result.changes);
}

/**
 * WAL mode, tried again until `waitUntil`: SQLite refuses the switch at once while another process creates the file. The
 * last try can wait one more busy timeout, so an open takes at most about twice its `timeoutMs`.
 */
function switchStoreToWal(db: SqliteConnection, location: string, waitUntil: number): void {
  try {
    runWithColdInitRetry(() => db.exec("PRAGMA journal_mode = WAL;"), waitUntil - Date.now());
  } catch (error) {
    db.close();
    throw explainLockedStore(error, location);
  }
}

/**
 * Says a locked store file in words a person can act on; any other error comes back as it is. The message holds no path,
 * because messages reach crash reports. The path is in `details`, which the `omega` command prints on the terminal.
 */
export function explainLockedStore(error: unknown, location: string): unknown {
  const { code, errcode, errstr } = Object(error) as Record<"code" | "errcode" | "errstr", unknown>;
  if (typeof errcode !== "number" || (errcode & 0xff) !== 5) return error; // 5 is SQLITE_BUSY, in the low byte
  const message = "Another Omega process has this project's Studio database open and is using it right now (database is locked).\n" +
    "Stop the other `omega dev` or `omega serve` of this project, or wait until it has finished. Then start this one again.\n" +
    "If no other Omega process is running, close any other program that has the file open.";
  return Object.assign(new Error(message, { cause: error }), { code, errcode, errstr, details: { lockedFile: location } });
}

// Imported last (imports are hoisted): docs and pins name lines of this file by number.
import { runWithColdInitRetry } from "@omega/core";
