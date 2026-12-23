/**
 * Durable, atomic JSONL persistence with WAL-style torn-tail recovery and a typed load report.
 *
 * Each append is written as one JSON line with `O_APPEND` semantics and `fsync`-flushed before
 * returning. On reload, a torn (partially written, un-terminated) trailing line is quarantined into
 * a typed load report rather than crashing the process; opening leaves the file alone and the first append
 * truncates the fragment off (and records the repair).
 */

import path from "node:path";
import { closeSync, fchmodSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";

import { fail } from "./errors.js";
import type { MemoryChainVerification } from "./hash-chain.js";
import { EVENT_KINDS, OMEGA_MEMORY_EVENT_PROTOCOL, type MemoryEvent, type MemoryEventKind } from "./types.js"; import { refuseLinkedStorePath, STORE_READ_APPEND_FLAGS, StoreFileRefusedError } from "../store-file-write.js"; import { StoreDirectoryPin } from "../store-file-write.js"; import { MemoryEventLogError as EventLogTypedError } from "./errors.js"; import { randomBytes as eventLogRandomBytes } from "node:crypto"; import { lstatSync as eventLogLstatSync, renameSync as eventLogRenameSync, unlinkSync as eventLogUnlinkSync } from "node:fs"; import { HeldStoreDirectory, type StoreEntryIdentity, holdReplacedStoreFile, holdStoreTemp, releaseStoreTemp, settleReplacedStoreFile } from "../store-file-write.js";

/** A JSONL line that could not be loaded, retained for operator inspection. */
export interface QuarantinedLine {
  /** 1-based line number in the file. */
  readonly line: number;
  /** Why the line was quarantined. */
  readonly code: "torn_trailing" | "invalid_json" | "invalid_event";
  readonly reason: string;
  /** The raw line content, truncated to a safe length. */
  readonly raw: string;
}

/** Outcome of hydrating a log from its JSONL file. */
export interface MemoryEventLogLoadReport {
  readonly filePath: string;
  readonly totalLines: number;
  readonly loadedEvents: number;
  /** Lines that failed to load. A torn trailing line is also truncated off the file. */
  readonly quarantined: readonly QuarantinedLine[];
  /**
   * True once a torn trailing fragment has been truncated off the file. Opening never does this: it happens on the
   * first append (WAL-style tail recovery), after which this report shows `true` and {@link repairs} names it.
   */
  readonly truncatedTornTail: boolean;
  /** True when the file ended in a torn trailing fragment when it was opened (whether or not it was repaired since). */
  readonly tornTail?: boolean;
  /** Repairs the append path made to the file since it was opened, in order. */
  readonly repairs?: readonly MemoryEventLogRepair[];
  /**
   * True when the chain, and the anchor when there is one, verified at load. False means the log was cut, edited or
   * damaged; reads still work, and appends refuse unless `acknowledgeFailedVerification` is set. Absent when
   * `verifyOnLoad` is false or the log has no JSONL file.
   */
  readonly verified?: boolean;
  /** The chain and anchor result behind {@link verified}. */
  readonly verification?: MemoryChainVerification;
  /** The anchor file's state at load: `ok`, `absent` (a log written before anchors, or `anchor: false`), or `failed`. */
  readonly anchor?: "ok" | "absent" | "failed" | "off";
  /** Set when writing the anchor file or calling `anchorSink` threw after an append had committed. */
  readonly anchorError?: string;
}

/** A repair the append path made to the log file, recorded beside it in `<filePath>.repairs.jsonl`. */
export interface MemoryEventLogRepair {
  readonly kind: "torn_tail_truncated";
  readonly at: string;
  /** Bytes cut off the end of the file. */
  readonly droppedBytes: number;
  /** 1-based line number of the dropped fragment. */
  readonly line: number;
}

/**
 * Cut an un-terminated trailing fragment off `filePath` (the append path's WAL-style tail recovery). Returns what it
 * cut, or `undefined` when the file already ends cleanly.
 */
export function repairTornTail(filePath: string, at: string, own?: StoreDirectoryPin): MemoryEventLogRepair | undefined {
  const raw = readStoreFileNoFollowSync(filePath);
  if (raw.length === 0 || raw.endsWith("\n")) return undefined;
  const lastNewline = raw.lastIndexOf("\n");
  const keepBytes = lastNewline < 0 ? 0 : Buffer.byteLength(raw.slice(0, lastNewline + 1), "utf8");
  const droppedBytes = Buffer.byteLength(raw, "utf8") - keepBytes;
  const line = raw.slice(0, lastNewline + 1).split("\n").length;
  refuseLinkedStorePath(filePath); truncateEventLogSync(filePath, keepBytes, raw, own); // inside the pinned directory, and only the file that was read
  const repair: MemoryEventLogRepair = { kind: "torn_tail_truncated", at, droppedBytes, line };
  try {
    appendEventLogRepairSync(filePath, `${JSON.stringify(repair)}\n`, own); // inside the pinned log directory (r8 P1-a)
  } catch {
    // The repair itself stands; the report still carries it.
  }
  return repair;
}

/** Append one event as a single fsync-flushed JSONL line (fsync gated by `doFsync`); a failure attempts a rollback. */
export function persistEvent(filePath: string, event: MemoryEvent, doFsync: boolean, onUnrestored: () => void, own?: StoreDirectoryPin): void {
  const line = `${JSON.stringify(event)}\n`; try { mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 }); } catch (error) { throw valueFreeEventLogError(error); } // serialised before any descriptor is opened
  refuseLinkedEventLogPath(filePath); const fd = openEventLogSync(filePath, STORE_READ_APPEND_FLAGS, 0o600, own); // a link at the name or at the parent directory is refused; the open follows none and lands in the pinned directory (r8 P1-a)
  try {
    refuseUnsafeEventLog(fstatSync(fd)); // a regular file with one name only, as the service log: checked before the mode or a byte changes
    fchmodSync(fd, 0o600);
    const size = fstatSync(fd).size;
    if (size > 0) {
      // Read by position on the append descriptor: no separate reader close before the write.
      const tail = Buffer.alloc(1);
      if (readSync(fd, tail, 0, 1, size - 1) !== 1 || tail[0] !== 0x0a) {
        fail("MEV_CORRUPT_PERSISTENCE", "Refusing to append to a memory event log with an un-terminated trailing line.");
      }
    }
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  // Closes `fd`. A write, fsync or close that throws attempts to cut the file back to its length before this
  // append; when that cut fails or cannot be confirmed, `onUnrestored` runs. The original error is rethrown.
  appendLineOrRollBack(fd, filePath, line, doFsync, onUnrestored, own);
}

/**
 * Hydrate a log from its JSONL file, committing each well-formed event through `commit` and
 * counting loaded events via `loadedCount` (the log owns commit/count so hydration stays a pure
 * reader). Quarantines un-loadable lines and reports a torn trailing fragment. It never writes the file by default
 * (`readOnly` defaults to true: the append path repairs the tail, see {@link repairTornTail}); pass `false` to
 * truncate the fragment here. Under `strict` it fails closed BEFORE touching the file.
 */
export function hydrateMemoryLog(
  filePath: string,
  strict: boolean,
  commit: (event: MemoryEvent) => void,
  loadedCount: () => number,
  readOnly = true, own?: StoreDirectoryPin
): MemoryEventLogLoadReport {
  const raw = readEventLogFileValueFree(filePath, own); // a link at the log name is refused, not read through (r9 P2-3b: an errno is value-free)
  const quarantined: QuarantinedLine[] = [];
  let truncatedTornTail = false;

  if (raw.length === 0) {
    return { filePath, totalLines: 0, loadedEvents: 0, quarantined, truncatedTornTail, tornTail: false };
  }

  const endsWithNewline = raw.endsWith("\n");
  const lines = raw.split("\n");
  // A trailing "" appears when the file ends with "\n" (a clean terminator).
  if (endsWithNewline) {
    lines.pop();
  }
  const lastIndex = lines.length - 1;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined) {
      continue;
    }
    // LF is part of the record: even valid JSON or whitespace without it is a torn final write.
    if (index === lastIndex && !endsWithNewline) {
      quarantined.push({
        line: index + 1,
        code: "torn_trailing",
        reason: "un-terminated trailing line (partial write)",
        raw: truncateRaw(line)
      });
      truncatedTornTail = true;
      continue;
    }
    if (line.trim().length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      quarantined.push({
        line: index + 1,
        code: "invalid_json",
        reason: "not valid JSON",
        raw: truncateRaw(line)
      });
      continue;
    }
    const event = tryReviveEvent(parsed);
    if (event === undefined) {
      quarantined.push({
        line: index + 1,
        code: "invalid_event",
        reason: "not a well-formed MemoryEvent",
        raw: truncateRaw(line)
      });
      continue;
    }
    commit(event);
  }

  // Fail closed before any recovery write: a strict load must leave the evidence on disk as it was.
  if (strict && quarantined.length > 0) {
    fail("MEV_CORRUPT_PERSISTENCE", `Refusing to load ${filePath}: ${quarantined.length} line(s) quarantined under strictLoad.`, {
      filePath,
      quarantined: quarantined.length
    });
  }

  if (truncatedTornTail && !readOnly) {
    // WAL-style tail recovery: drop the un-terminated fragment so future appends stay clean.
    const lastNewline = raw.lastIndexOf("\n");
    const keepBytes = lastNewline < 0 ? 0 : Buffer.byteLength(raw.slice(0, lastNewline + 1), "utf8");
    refuseLinkedStorePath(filePath); truncateEventLogSync(filePath, keepBytes, raw, own);
  }

  return {
    filePath,
    totalLines: lines.length,
    loadedEvents: loadedCount(),
    quarantined,
    truncatedTornTail: truncatedTornTail && !readOnly,
    tornTail: truncatedTornTail
  };
}

/**
 * Revive a parsed JSONL value into a `MemoryEvent`, or `undefined` if it is not well-formed.
 * Structural only - the hash chain (`verifyChain`) is what proves the content was not tampered with.
 */
export function tryReviveEvent(value: unknown): MemoryEvent | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (record.protocol !== OMEGA_MEMORY_EVENT_PROTOCOL) {
    return undefined;
  }
  if (
    typeof record.id !== "string" ||
    typeof record.seq !== "number" ||
    !Number.isInteger(record.seq) ||
    typeof record.kind !== "string" ||
    !EVENT_KINDS.includes(record.kind as MemoryEventKind) ||
    typeof record.recordedAt !== "string" ||
    typeof record.prevEventHash !== "string" ||
    typeof record.eventHash !== "string" ||
    typeof ownField(record, "scope") !== "object" ||
    ownField(record, "scope") === null ||
    typeof record.producer !== "object" ||
    record.producer === null
  ) {
    return undefined;
  }
  return record as unknown as MemoryEvent;
}

function truncateRaw(line: string): string {
  const max = 200;
  return line.length > max ? `${line.slice(0, max)}...` : line;
}

/**
 * Write `line` at the end of `fd`, flush it when `doFsync`, and close `fd`. If the write, the flush or the close
 * throws, it tries to cut the file back to its length before the write, then rethrows the ORIGINAL error unchanged.
 * Without the cut, the caller's retry glued onto a torn fragment (the retried event reloads as an `invalid_json`
 * interior line and is lost), or the next append, built at the same `seq` and `prevEventHash`, forked a complete
 * line the log never committed. The cut counts only once a re-read of the size confirms it. If it fails or is not
 * confirmed, `onUnrestored` runs before the rethrow, and the caller must not append through this file again until
 * it reloads it (hydration loads terminated records and truncates a torn tail). Rollback and close errors are
 * swallowed; the rollback's own flush is best effort. {@link hydrateMemoryLog}'s torn-tail recovery stays the
 * backstop for a crash. One writer per file is assumed, as everywhere in this module.
 */
function appendLineOrRollBack(fd: number, filePath: string, line: string, doFsync: boolean, onUnrestored: () => void, own?: StoreDirectoryPin): void {
  let sizeBefore: number | undefined;
  let closed = false;
  try {
    sizeBefore = fstatSync(fd).size;
    writeAll(fd, line); // a short write that does not throw is continued, never taken for the whole line
    if (doFsync) {
      fsyncSync(fd);
    }
    closed = true; // set first: the descriptor is released even when close reports an error, never close twice
    closeSync(fd);
  } catch (error) {
    let restored = sizeBefore === undefined; // fstat threw before the write, so nothing landed
    try {
      if (sizeBefore !== undefined && !closed) {
        ftruncateSync(fd, sizeBefore);
        restored = fstatSync(fd).size === sizeBefore; // confirmed by a re-read, not assumed
        if (doFsync) {
          fsyncSync(fd); // best effort: only the confirmed length decides `restored`
        }
      } else if (sizeBefore !== undefined) {
        refuseLinkedStorePath(filePath); restored = truncateEventLogSync(filePath, sizeBefore, undefined, own) === sizeBefore; // the close failed and the descriptor is gone: cut back inside the pinned directory
        // confirmed by the cut descriptor's own fstat, not by a path stat
      }
    } catch {
      // Keep the original error: it is the one the caller can act on.
    }
    if (!closed) {
      try {
        closeSync(fd);
      } catch {
        // Same: the original error wins.
      }
    }
    if (!restored) {
      onUnrestored(); // the file may end in bytes the log never committed: fail closed for later appends
    }
    throw error;
  }
}

// The own-property read (P-POLL B2): a tenancy field only a prototype holds is absent.
import { ownField } from "../internal/own-fields.js";

/**
 * Write every byte of `line` at the end of `fd`. The first call is the plain `writeSync(fd, line)`; when it reports
 * fewer bytes than the line holds (a short write that did not throw), the rest is written from the byte offset it
 * stopped at. A write that makes no progress throws, so {@link appendLineOrRollBack} rolls the append back.
 */
function writeAll(fd: number, line: string): void {
  const total = Buffer.byteLength(line, "utf8");
  const written = writeSync(fd, line);
  if (written >= total) return;
  writeAllBytes(fd, Buffer.from(line, "utf8"), written);
}

/** Write `bytes` from the byte offset `written` on; a write that makes no progress throws. */
function writeAllBytes(fd: number, bytes: Uint8Array, written: number): void {
  while (written < bytes.length) {
    const more = writeSync(fd, bytes, written, bytes.length - written);
    if (more <= 0) throw Object.assign(new Error(`EIO: a memory event log write made no progress (${written} of ${bytes.length} bytes)`), { code: "EIO", syscall: "write" });
    written += more;
  }
}

// ---- R6 R5-P3-c: the event log guards align with the service log's (regular file, one name, mode 0600) ----
/** Refuse a log descriptor that is not a regular file or has more than one name (a hard link to a file outside the store directory). Value-free. */
function refuseUnsafeEventLog(stat: { readonly isFile: () => boolean; readonly nlink: number }): void {
  if (!stat.isFile() || stat.nlink !== 1) fail("MEV_CORRUPT_PERSISTENCE", "Refusing to append to a memory event log that is not a regular file with one name; nothing was written.");
}
import { readStoreFileNoFollowSync } from "../store-file-read.js"; // R6 R5-P3: the log reads follow no link

// ---- R6 R5-P3: the torn-tail and rollback cut refuses a log with more than one name ----
import { constants as eventLogConstants } from "node:fs";

/**
 * Cut the log at `filePath` to `length` bytes through a descriptor opened `O_NOFOLLOW` (no create; read-write when it re-reads) inside the log directory pinned when the log
 * was constructed (r8 P1-a: a directory exchanged after the pin is refused before the cut), after `fstat` shows a regular file with one name: a hard
 * link to a file outside the store directory (one inode) is not cut. With `expected` (the text the caller read and measured `length` from), the file
 * the descriptor names must still hold exactly that text, or nothing is cut. Returns the size after the cut. Refusals are value-free.
 */
function truncateEventLogSync(filePath: string, length: number, expected?: string, own?: StoreDirectoryPin): number {
  const fd = openEventLogSync(filePath, (expected === undefined ? eventLogConstants.O_WRONLY : eventLogConstants.O_RDWR) | eventLogConstants.O_NOFOLLOW, undefined, own);
  try {
    refuseUnsafeEventLog(fstatSync(fd));
    if (expected !== undefined && readDescriptorText(fd) !== expected) fail("MEV_CORRUPT_PERSISTENCE", "Refusing to cut a memory event log that changed since it was read; nothing was cut.");
    ftruncateSync(fd, length);
    return fstatSync(fd).size;
  } finally { closeSync(fd); }
}

// ---- r8 P1-a (KI-MEM-DUR-R6-2): the event log opens, cuts and appends only inside its pinned directory ----

/**
 * The pin of each event log directory (by resolved path), for a call that names only a path: the latest open of a log over the directory set it, else the
 * first call that succeeded. An open log keeps the pin it got and passes it to every call (`own`), so an open after the directory was replaced uses the
 * directory that is there then, and the logs opened before keep refusing it (past the cap below, as far as a released pin can tell).
 */
const EVENT_LOG_PINS = new Map<string, StoreDirectoryPin>();
/** The pins that hold a directory descriptor, least recently used first; past the cap the oldest releases it and keeps its identity. */
const HELD_EVENT_LOG_PINS = new Set<StoreDirectoryPin>();
const HELD_EVENT_LOG_PIN_DESCRIPTORS = 64;

/**
 * Pin the directory that holds the log at `filePath` and return the pin (called when a log is opened over it). While the path names the directory that
 * is pinned already, that pin is shared; otherwise the directory there now gets a new one. A directory that does not exist yet is pinned at its first
 * use. Never throws: a directory that cannot be pinned here is refused at the first use.
 */
export function pinEventLogDirectory(filePath: string): StoreDirectoryPin | undefined {
  const directory = path.resolve(path.dirname(filePath));
  const known = EVENT_LOG_PINS.get(directory);
  let pin = known;
  if (known === undefined || !known.isCurrentSync()) {
    try { pin = new StoreDirectoryPin(directory); } catch { return known; }
    EVENT_LOG_PINS.set(directory, pin);
  }
  if (pin !== undefined) usePin(pin).holdSync();
  return pin;
}
/** Mark `pin` as the most recently used one that may hold a directory descriptor, and release the oldest past the cap. Returns `pin`. */
export function usePin(pin: StoreDirectoryPin): StoreDirectoryPin {
  HELD_EVENT_LOG_PINS.delete(pin);
  HELD_EVENT_LOG_PINS.add(pin);
  if (HELD_EVENT_LOG_PINS.size > HELD_EVENT_LOG_PIN_DESCRIPTORS) {
    const oldest = HELD_EVENT_LOG_PINS.values().next().value as StoreDirectoryPin;
    HELD_EVENT_LOG_PINS.delete(oldest);
    oldest.release();
  }
  return pin;
}
/** The directory of `filePath`, held; it must be the one `pin` names, when there is a pin. */
function holdLogDirectory(filePath: string, pin: StoreDirectoryPin | undefined): HeldStoreDirectory {
  return HeldStoreDirectory.openSync(path.resolve(path.dirname(filePath)), pin === undefined ? null : usePin(pin));
}
/**
 * Open the log file at `filePath` inside its pinned directory, verified against the pin before the descriptor is returned (before any byte is read,
 * written or cut). An existing file is opened by path without `O_CREAT` and then verified (a descriptor on a file of a swapped-in directory is closed
 * and refused, untouched); only a missing file is created, and that open goes through the pin's entry path, relative to the held, pin-verified
 * directory descriptor on Linux (`/proc/self/fd/<dir>/<name>`), so no file is created in another directory. A link at the name is refused value-free.
 */
function openEventLogSync(filePath: string, flags: number, mode?: number, own?: StoreDirectoryPin): number {
  const directory = path.resolve(path.dirname(filePath));
  const name = path.basename(filePath);
  const known = own ?? EVENT_LOG_PINS.get(directory);
  const pin = known ?? pinForEventLogOpen(directory); // r9 P2-3: a pin that cannot be taken throws value-free
  let fd: number;
  try {
    let opened: number | undefined;
    try { if ((flags & eventLogConstants.O_EXCL) === 0) opened = openSync(filePath, flags & ~eventLogConstants.O_CREAT, mode); } catch (error) { // REG-2: an exclusive create (a temp) skips the probe
      if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT" || (flags & eventLogConstants.O_CREAT) === 0) throw error;
    }
    if (opened === undefined) opened = openSync(pin.entryPathSync(name), flags, mode); // the create: relative to the pin-verified directory descriptor
    try { pin.verifyDescriptorSync(opened, name); } catch (error) { closeSync(opened); throw error; }
    fd = opened;
  } catch (error) {
    if (!HELD_EVENT_LOG_PINS.has(pin)) pin.release(); // the directory a failed open opened is closed again, unless the bounded set holds it
    const code = (error as NodeJS.ErrnoException | null)?.code;
    throw code === "ELOOP" || code === "EMLINK" ? new StoreFileRefusedError("target_is_symlink") : valueFreeEventLogError(error); // r9 P2-3: no path
  }
  if (known === undefined) EVENT_LOG_PINS.set(directory, pin);
  usePin(pin);
  return fd;
}

/** Append one repair record to `<filePath>.repairs.jsonl` inside the log's pinned directory (created 0600; a file with more than one name is refused). */
export function appendEventLogRepairSync(filePath: string, line: string, own?: StoreDirectoryPin): void {
  const fd = openEventLogSync(`${filePath}.repairs.jsonl`, eventLogConstants.O_WRONLY | eventLogConstants.O_CREAT | eventLogConstants.O_APPEND | eventLogConstants.O_NOFOLLOW, 0o600, own);
  try {
    refuseUnsafeEventLog(fstatSync(fd));
    fchmodSync(fd, 0o600);
    writeAll(fd, line);
  } finally { closeSync(fd); }
}

/** The whole content of `fd`, read by position from offset 0, as UTF-8 text. */
function readDescriptorText(fd: number): string {
  const size = fstatSync(fd).size;
  const bytes = Buffer.alloc(size);
  let read = 0;
  while (read < size) {
    const more = readSync(fd, bytes, read, size - read, read);
    if (more <= 0) break;
    read += more;
  }
  return bytes.subarray(0, read).toString("utf8");
}

// ---- r9 P2-3: an event-log open or directory create that fails with an errno is rethrown value-free ----

/**
 * The error to rethrow for a failed open (or directory create) of an event-log file: a refusal or a typed event-log error passes as it is; any
 * other error (a raw errno error, whose message and `path` name the file) becomes a `MemoryEventLogError` with code `MEV_INVALID_PERSISTENCE` whose
 * message names no path and no content. The errno code and syscall are kept in `details` (only when they look like an errno code and a syscall name).
 */
function valueFreeEventLogError(error: unknown): unknown {
  if (error instanceof StoreFileRefusedError || error instanceof EventLogTypedError) return error;
  const raw = error as { code?: unknown; syscall?: unknown } | null;
  const errno = typeof raw?.code === "string" && /^E[A-Z0-9]{1,15}$/.test(raw.code) ? raw.code : "UNKNOWN";
  const syscall = typeof raw?.syscall === "string" && /^[a-z0-9_]{1,24}$/.test(raw.syscall) ? raw.syscall : undefined;
  return new EventLogTypedError("MEV_INVALID_PERSISTENCE", `The memory event log file could not be opened (${errno}). No event was written.`, syscall === undefined ? { errno } : { errno, syscall });
}

/** A new pin of `directory` for an open; an errno thrown while it reads the directory chain is rethrown value-free. */
function pinForEventLogOpen(directory: string): StoreDirectoryPin {
  try { return new StoreDirectoryPin(directory); } catch (error) { throw valueFreeEventLogError(error); }
}


// ---- r9 P1-3: the erase rewrite and the anchor replace read, create and rename only inside the pinned log directory ----

/**
 * The text of the log file at `filePath`, read through a descriptor opened inside the log's pinned directory and verified against the pin before a
 * byte is read: a file of a swapped-in directory (another store's log) is refused, value-free, not read. A link at the name is refused.
 */
export function readEventLogFilePinnedSync(filePath: string, own?: StoreDirectoryPin): string {
  const fd = openEventLogSync(filePath, eventLogConstants.O_RDONLY | eventLogConstants.O_NOFOLLOW, undefined, own);
  try {
    if (!fstatSync(fd).isFile()) throw new StoreFileRefusedError("target_is_not_a_file", "read");
    return readDescriptorText(fd);
  } finally { closeSync(fd); }
}

/**
 * Replace the file at `target` (the log, or its anchor sidecar) with `data` inside the log's pinned directory. The directory is held by a descriptor
 * for the whole replace ({@link HeldStoreDirectory}, refused unless it is the pinned one): a random exclusive no-follow temp is created in it and
 * verified, written, flushed when `doFsync`, then `beforeCommit` runs (a throw removes the temp and leaves the target as it was), the path is checked
 * against the held directory, and the temp is renamed over the name. On Linux both names of the rename are looked up in the held directory, so a
 * directory exchanged at the path at any point redirects neither. Elsewhere both go by path, and an exchange between the kernel's two parent lookups
 * inside the one rename call can move the temp over a file of the same name in the directory that took its place.
 *
 * On every platform the landing is checked after the rename, the directory is flushed, and the path must still name the pinned directory; otherwise
 * `onCommittedRefusal` runs (when the file did land) and the call fails closed with a value-free error, so success is reported only for a replace the
 * pinned directory and the path confirm.
 */
export function replaceEventLogFileSync(target: string, data: string | Uint8Array, doFsync: boolean, beforeCommit?: () => void, onCommittedRefusal?: () => void, own?: StoreDirectoryPin): void {
  const held = holdEventLogDirectorySync(target, own);
  try { replaceInHeldLogDirectory(held, target, data, doFsync, beforeCommit, onCommittedRefusal); } finally { held.closeSync(); }
}

/** The directory of the log file `target`, held and verified against its pin (`own`, else the directory's, taken here when it has none). Errors are value-free. */
export function holdEventLogDirectorySync(target: string, own?: StoreDirectoryPin): HeldStoreDirectory {
  const pin = own ?? EVENT_LOG_PINS.get(path.resolve(path.dirname(target))) ?? pinEventLogDirectory(target);
  try { return holdLogDirectory(target, pin); } catch (error) { throw valueFreeEventLogError(error); }
}

function replaceInHeldLogDirectory(held: HeldStoreDirectory, target: string, data: string | Uint8Array, doFsync: boolean, beforeCommit?: () => void, onCommittedRefusal?: () => void): void {
  const directory = path.resolve(path.dirname(target));
  const name = path.basename(target);
  const tempName = `${name}.${eventLogRandomBytes(8).toString("hex")}`;
  const removeTemp = (): void => {
    try { eventLogUnlinkSync(held.entry(tempName)); } catch { /* the temp may be gone */ }
    releaseStoreTemp(tempName);
  };
  holdStoreTemp(tempName);
  let fd: number;
  try { fd = openSync(held.entry(tempName), eventLogConstants.O_WRONLY | eventLogConstants.O_CREAT | eventLogConstants.O_EXCL | eventLogConstants.O_NOFOLLOW, 0o600); } catch (error) { releaseStoreTemp(tempName); throw valueFreeEventLogError(error); }
  let identity: StoreEntryIdentity;
  try {
    identity = held.verifyOpenedSync(fd, tempName); // before a byte is written
    if (typeof data === "string") writeAll(fd, data); else writeAllBytes(fd, data, 0);
    if (doFsync) fsyncSync(fd);
  } catch (error) {
    try { closeSync(fd); } catch { /* closed */ }
    removeTemp();
    throw valueFreeReplaceError(error); // r10 item 7: a write or flush errno names no path
  }
  closeSync(fd);
  const replaced = holdReplacedStoreFile(target);
  let before: StoreEntryIdentity | undefined;
  try {
    beforeCommit?.();
    held.refuseMovedSync();
    try { refuseNonFileEntry(held.entry(name)); before = held.identityOfSync(name); } catch (error) { throw valueFreeReplaceError(error); } // r10 item 7: value-free; the name holds a regular file or nothing
    try { eventLogRenameSync(held.entry(tempName), held.entry(name)); } catch (error) { throw valueFreeReplaceError(error); } // r10 item 7: no path
  } catch (error) {
    settleReplacedStoreFile(target, replaced, false);
    removeTemp();
    throw error;
  }
  settleReplacedStoreFile(target, replaced, true);
  releaseStoreTemp(tempName);
  // Where the rename landed: `name` in the held directory must be the file just written.
  let landed = held.holdsSync(name, identity);
  if (landed) try { held.refuseUnlandedSync(name, before); } catch { landed = false; }
  if (!landed) fail("MEV_CORRUPT_PERSISTENCE", "The memory event log directory moved during a replace; the replace did not land in the log's own directory and was not confirmed. A file with the same name in the directory that took its place may have been replaced. Reopen the log and check it.");
  try {
    if (doFsync) { if (held.descriptor !== undefined) fsyncSync(held.descriptor); fsyncPinnedDirectory(directory); } // the held directory, and a flush only by path (it writes no byte)
    held.refuseMovedSync(); // the path still names the pinned directory
  } catch (error) {
    onCommittedRefusal?.();
    failUnconfirmedReplace(error); // r10 item 7: a flush or check errno is named (value-free); a moved directory keeps its message
  }
}

/** Refuse a name in the pinned directory that holds anything but a regular file (a link, a directory); a missing name is fine. Value-free. */
function refuseNonFileEntry(entry: string): void {
  let stats;
  try { stats = eventLogLstatSync(entry); } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return;
    throw error;
  }
  if (stats.isSymbolicLink()) throw new StoreFileRefusedError("target_is_symlink");
  if (!stats.isFile()) throw new StoreFileRefusedError("target_is_not_a_file");
}

/** Flush the pinned directory (opened through its pin entry path). A platform that cannot open a directory for reading keeps the rename's own durability. */
function fsyncPinnedDirectory(entry: string): void {
  let fd: number | undefined;
  try { fd = openSync(entry, eventLogConstants.O_RDONLY | eventLogConstants.O_DIRECTORY); fsyncSync(fd); } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== "EINVAL" && code !== "EPERM" && code !== "EISDIR" && code !== "ENOTSUP") throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
}

// ---- r9 P2-3b: the link check before an append and the read of an existing log at build rethrow an errno value-free ----
/** `refuseLinkedStorePath(filePath)` for the event log: a refusal passes through; an errno from its lstat (EACCES, ENAMETOOLONG) names no path. */
function refuseLinkedEventLogPath(filePath: string): void {
  try { refuseLinkedStorePath(filePath); } catch (error) { throw valueFreeEventLogError(error); }
}

/** `readStoreFileNoFollowSync(filePath)` for the hydrate: ENOENT passes through as before; any other errno names no path. */
function readEventLogFileValueFree(filePath: string, own?: StoreDirectoryPin): ReturnType<typeof readStoreFileNoFollowSync> {
  const pin = own ?? EVENT_LOG_PINS.get(path.resolve(path.dirname(filePath)));
  let held: HeldStoreDirectory | undefined;
  try {
    if (pin === undefined) return readStoreFileNoFollowSync(filePath);
    held = holdLogDirectory(filePath, pin); // the log of the pinned directory: a log that took its place is refused, not served
    const text = readStoreFileNoFollowSync(held.entry(path.basename(filePath)));
    held.refuseMovedReadSync();
    return text;
  } catch (error) {
    if (error instanceof StoreFileRefusedError) throw new StoreFileRefusedError(error.reason, "read");
    // r10 item 7: ENOENT (the log removed after the build saw it) is value-free too
    throw valueFreeEventLogError(error);
  } finally { held?.closeSync(); }
}

// ---- r10 item 7: the replace's pinned steps and the directory flush after it rethrow an errno value-free ----

/** The errno code and syscall of a raw errno error, only when they look like an errno code and a syscall name. */
function errnoDetails(error: unknown): { errno: string; syscall?: string } {
  const raw = error as { code?: unknown; syscall?: unknown } | null;
  const errno = typeof raw?.code === "string" && /^E[A-Z0-9]{1,15}$/.test(raw.code) ? raw.code : "UNKNOWN";
  const syscall = typeof raw?.syscall === "string" && /^[a-z0-9_]{1,24}$/.test(raw.syscall) ? raw.syscall : undefined;
  return syscall === undefined ? { errno } : { errno, syscall };
}

/** A failed step of a replace before its rename landed: a refusal or a typed error passes; an errno error becomes a value-free `MEV_INVALID_PERSISTENCE`. */
function valueFreeReplaceError(error: unknown): unknown {
  if (error instanceof StoreFileRefusedError || error instanceof EventLogTypedError) return error;
  const details = errnoDetails(error);
  return new EventLogTypedError("MEV_INVALID_PERSISTENCE", `The memory event log file could not be replaced (${details.errno}). The file was left as it was.`, details);
}

/** Fail a replace that landed but could not be flushed or confirmed: an errno error names its errno (no path); anything else is a moved directory. */
function failUnconfirmedReplace(error: unknown): never {
  if (error instanceof StoreFileRefusedError || error instanceof EventLogTypedError || typeof (error as { code?: unknown } | null)?.code !== "string") {
    fail("MEV_CORRUPT_PERSISTENCE", "The memory event log directory moved while a file in it was replaced; the replace stayed inside the log's own directory, but it could not be confirmed at the log's path. Reopen the log and check it.");
  }
  const details = errnoDetails(error);
  fail("MEV_CORRUPT_PERSISTENCE", `The memory event log directory could not be flushed or checked after a replace (${details.errno}); the replace stayed inside the log's own directory, but it is not confirmed. Reopen the log and check it.`, details);
}
