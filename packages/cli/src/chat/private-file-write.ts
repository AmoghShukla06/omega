import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, ftruncateSync, lstatSync,
  mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
  type Stats
} from "node:fs";
import path from "node:path";

/** Fixed diagnostics: paths, contents and underlying filesystem errors are never exposed. */
export class PrivateFileWriteError extends Error {
  readonly code: string = "PRIVATE_FILE_WRITE_FAILED";
  constructor() {
    super("Private file write failed.");
    this.name = "PrivateFileWriteError";
  }
}

/** Call-time check, also used before stores read or serialize a pending update. */
export function assertPrivateFileWriteSupported(): void {
  // Windows uses the current-user DPAPI for the file bytes; there is no unsupported platform.
}

export class PrivateFileUnsafePathError extends PrivateFileWriteError {
  override readonly code = "PRIVATE_FILE_UNSAFE_PATH";
  constructor() {
    super();
    this.name = "PrivateFileUnsafePathError";
    this.message = "Private file path is not safe.";
  }
}

export class PrivateFileScreenError extends PrivateFileWriteError {
  override readonly code = "PRIVATE_FILE_SCREEN_REFUSED";
  constructor() {
    super();
    this.name = "PrivateFileScreenError";
    this.message = "Private file screening refused the write.";
  }
}

export interface PrivateFileWriteOptions {
  /** Synchronous policy hook. Throw to refuse; receives a copy of the exact final bytes. */
  readonly screen?: (bytes: Uint8Array) => void;
}

function sameInode(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function privateDirectory(info: Stats, uid: number): boolean {
  return info.isDirectory() && (info.mode & 0o7777) === 0o700 && info.uid === uid;
}

function currentUid(): number {
  try {
    if (typeof process.getuid !== "function") throw new PrivateFileUnsafePathError();
    const uid = process.getuid();
    if (!Number.isSafeInteger(uid) || uid < 0) throw new PrivateFileUnsafePathError();
    return uid;
  } catch {
    throw new PrivateFileUnsafePathError();
  }
}

function checkParent(directory: string, fd: number, before: Stats, uid: number): void {
  const opened = fstatSync(fd);
  const current = lstatSync(directory);
  if (!privateDirectory(opened, uid) || !privateDirectory(current, uid) ||
      !sameInode(before, opened) || !sameInode(opened, current)) {
    throw new PrivateFileUnsafePathError();
  }
}

// Windows PowerShell 5.1 does not load System.Security on its own, so ProtectedData is not found
// without Add-Type (a no-op when the assembly is already loaded).
const WINDOWS_DPAPI_PROTECT = `Add-Type -AssemblyName System.Security
$inputStream = [Console]::OpenStandardInput()
$buffer = New-Object System.IO.MemoryStream
$inputStream.CopyTo($buffer)
$output = [System.Security.Cryptography.ProtectedData]::Protect($buffer.ToArray(), $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::OpenStandardOutput().Write($output, 0, $output.Length)`;
const WINDOWS_DPAPI_UNPROTECT = `Add-Type -AssemblyName System.Security
$inputStream = [Console]::OpenStandardInput()
$buffer = New-Object System.IO.MemoryStream
$inputStream.CopyTo($buffer)
$output = [System.Security.Cryptography.ProtectedData]::Unprotect($buffer.ToArray(), $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::OpenStandardOutput().Write($output, 0, $output.Length)`;

function windowsPowerShellPath(): string {
  return path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function windowsDpapi(bytes: Uint8Array, unprotect: boolean): Buffer {
  const result = spawnSync(windowsPowerShellPath(), [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
    unprotect ? WINDOWS_DPAPI_UNPROTECT : WINDOWS_DPAPI_PROTECT
  ], { input: Buffer.from(bytes), windowsHide: true });
  if (result.error !== undefined || result.status !== 0 || !Buffer.isBuffer(result.stdout)) {
    throw new PrivateFileUnsafePathError();
  }
  return result.stdout;
}

function windowsDirectory(directory: string): Stats {
  const info = lstatSync(path.resolve(directory));
  if (!info.isDirectory() || info.isSymbolicLink()) throw new PrivateFileUnsafePathError();
  return info;
}

function checkWindowsDirectory(directory: string, before: Stats): void {
  const current = windowsDirectory(directory);
  if (!sameInode(before, current)) throw new PrivateFileUnsafePathError();
}

/** Validate an existing private directory without opening or consuming any child file. */
export function assertPrivateDirectory(directory: string): void {
  if (process.platform === "win32") {
    windowsDirectory(directory);
    return;
  }
  let fd: number | undefined;
  try {
    const uid = currentUid();
    const resolved = path.resolve(directory);
    if (typeof constants.O_NOFOLLOW !== "number" || typeof constants.O_DIRECTORY !== "number") {
      throw new PrivateFileUnsafePathError();
    }
    const before = lstatSync(resolved);
    if (!privateDirectory(before, uid)) throw new PrivateFileUnsafePathError();
    fd = openSync(resolved, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    checkParent(resolved, fd, before, uid);
  } catch {
    throw new PrivateFileUnsafePathError();
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { throw new PrivateFileUnsafePathError(); }
    }
  }
}

function privateInput(info: Stats, uid: number): boolean {
  return info.isFile() && info.uid === uid && (info.mode & 0o077) === 0;
}

/** Missing is empty; present-but-unsafe is never consumed or repaired. */
export function readPrivateFile(file: string): string | undefined {
  if (process.platform === "win32") {
    const final = path.resolve(file);
    const directory = path.dirname(final);
    let before: Stats;
    try { before = windowsDirectory(directory); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new PrivateFileUnsafePathError();
    }
    try {
      const info = lstatSync(final);
      if (!info.isFile() || info.isSymbolicLink()) throw new PrivateFileUnsafePathError();
      checkWindowsDirectory(directory, before);
      return windowsDpapi(readFileSync(final), true).toString("utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new PrivateFileUnsafePathError();
    }
  }
  let directoryFd: number | undefined;
  let fileFd: number | undefined;
  try {
    const uid = currentUid();
    const final = path.resolve(file);
    const directory = path.dirname(final);
    if (typeof constants.O_NOFOLLOW !== "number" || typeof constants.O_DIRECTORY !== "number" ||
        typeof constants.O_NONBLOCK !== "number") throw new PrivateFileUnsafePathError();
    let before: Stats;
    try { before = lstatSync(directory); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    if (!privateDirectory(before, uid)) throw new PrivateFileUnsafePathError();
    directoryFd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const checkDirectory = (): void => checkParent(directory, directoryFd!, before, uid);
    checkDirectory();
    // lstat distinguishes a dangling link from a missing store. The descriptor,
    // not this pathname check, is the authority for the bytes subsequently read.
    let prior: Stats;
    try { prior = lstatSync(final); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        checkDirectory();
        return undefined;
      }
      throw error;
    }
    if (!privateInput(prior, uid)) throw new PrivateFileUnsafePathError();
    fileFd = openSync(final, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fileFd);
    if (!privateInput(opened, uid) || !sameInode(prior, opened)) throw new PrivateFileUnsafePathError();
    checkDirectory();
    const content = readFileSync(fileFd, "utf8");
    const after = fstatSync(fileFd);
    const current = lstatSync(final);
    if (!privateInput(after, uid) || !privateInput(current, uid) ||
        !sameInode(opened, after) || !sameInode(after, current)) throw new PrivateFileUnsafePathError();
    checkDirectory();
    return content;
  } catch {
    throw new PrivateFileUnsafePathError();
  } finally {
    let closeFailed = false;
    if (fileFd !== undefined) { try { closeSync(fileFd); } catch { closeFailed = true; } }
    if (directoryFd !== undefined) { try { closeSync(directoryFd); } catch { closeFailed = true; } }
    if (closeFailed) throw new PrivateFileUnsafePathError();
  }
}

function assertFinalPath(file: string): void {
  try {
    // Refuse an existing link rather than following it (even though rename itself does not follow it).
    if (!lstatSync(file).isFile()) throw new PrivateFileUnsafePathError();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/**
 * Replace a private file without ever opening its final path for writing.
 * An existing parent must already be a real 0700 directory; a missing one is created 0700.
 * All permission checks precede the first byte. A post-rename durability failure is reported
 * as failure, but the replacement may already be installed; rollback would not be safe.
 * Like other path-based Node filesystem APIs, ancestor directories must be trusted.
 */
export function writePrivateFileAtomic(
  file: string,
  bytes: string | Uint8Array,
  options: PrivateFileWriteOptions = {}
): void {
  if (process.platform === "win32") {
    const content = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : Buffer.from(bytes);
    if (options.screen !== undefined) {
      try {
        const result = options.screen(Buffer.from(content));
        if (result !== undefined) throw new PrivateFileScreenError();
      } catch {
        throw new PrivateFileScreenError();
      }
    }
    const final = path.resolve(file);
    const directory = path.dirname(final);
    mkdirSync(directory, { recursive: true });
    const before = windowsDirectory(directory);
    const protectedBytes = windowsDpapi(content, false);
    checkWindowsDirectory(directory, before);
    try {
      const prior = lstatSync(final);
      if (!prior.isFile() || prior.isSymbolicLink()) throw new PrivateFileUnsafePathError();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new PrivateFileUnsafePathError();
    }
    const temporary = path.join(directory, `.private-${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, protectedBytes, { flag: "wx", mode: 0o600 });
      checkWindowsDirectory(directory, before);
      renameSync(temporary, final);
    } catch {
      try { unlinkSync(temporary); } catch { /* best effort: the bytes are DPAPI-protected */ }
      throw new PrivateFileWriteError();
    }
    checkWindowsDirectory(directory, before);
    return;
  }
  const uid = currentUid();
  let directoryFd: number | undefined;
  let cleanupFd: number | undefined;
  let checkDirectory: (() => void) | undefined;
  let temporaryFd: number | undefined;
  let temporary: string | undefined;
  let failure: PrivateFileWriteError | undefined;
  try {
    // Snapshot before screening so callers (or a screening hook) cannot mutate the bytes we write.
    const content = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : Buffer.from(bytes);
    if (options.screen !== undefined) {
      try {
        const result = options.screen(Buffer.from(content));
        if (result !== undefined) throw new PrivateFileScreenError();
      } catch {
        throw new PrivateFileScreenError();
      }
    }
    const final = path.resolve(file);
    const directory = path.dirname(final);
    if (typeof constants.O_NOFOLLOW !== "number" || typeof constants.O_DIRECTORY !== "number") {
      throw new PrivateFileUnsafePathError();
    }
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const before = lstatSync(directory);
    if (!privateDirectory(before, uid)) throw new PrivateFileUnsafePathError();
    directoryFd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    checkDirectory = (): void => checkParent(directory, directoryFd!, before, uid);
    checkDirectory();
    assertFinalPath(final);
    const candidate = path.join(directory, `.private-${randomUUID()}.tmp`);
    // Set the cleanup path only AFTER exclusive creation: a collision is not ours to unlink.
    temporaryFd = openSync(candidate, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    temporary = candidate;
    fchmodSync(temporaryFd, 0o600);
    const opened = fstatSync(temporaryFd);
    if (!opened.isFile() || (opened.mode & 0o7777) !== 0o600 || opened.nlink !== 1 || opened.uid !== uid) {
      throw new PrivateFileUnsafePathError();
    }
    checkDirectory();
    // Retain an independently verified handle through the original close/check/
    // rename sequence. Abort can erase the staging inode even after a parent move
    // or a close error; it never reopens a pathname to erase secret bytes.
    const retained = openSync(temporary, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const backup = fstatSync(retained);
      if (!sameInode(opened, backup) || !backup.isFile() || backup.uid !== uid ||
          (backup.mode & 0o7777) !== 0o600 || backup.nlink !== 1) throw new PrivateFileUnsafePathError();
      cleanupFd = retained;
    } finally {
      if (cleanupFd === undefined) closeSync(retained);
    }
    checkDirectory();
    writeFileSync(temporaryFd, content);
    fsyncSync(temporaryFd);
    const fd = temporaryFd;
    temporaryFd = undefined;
    closeSync(fd);
    checkDirectory();
    const staged = lstatSync(temporary);
    if (!staged.isFile() || !sameInode(opened, staged) || (staged.mode & 0o7777) !== 0o600 || staged.nlink !== 1 || staged.uid !== uid) {
      throw new PrivateFileUnsafePathError();
    }
    assertFinalPath(final);
    renameSync(temporary, final);
    temporary = undefined;
    fsyncSync(directoryFd);
  } catch (error) {
    failure = error instanceof PrivateFileWriteError ? error : new PrivateFileWriteError();
  } finally {
    let erased: Stats | undefined;
    if (temporary !== undefined) {
      const eraseFd = cleanupFd ?? temporaryFd;
      if (eraseFd !== undefined) {
        try { ftruncateSync(eraseFd, 0); } catch { failure = new PrivateFileWriteError(); }
        try { fsyncSync(eraseFd); } catch { failure = new PrivateFileWriteError(); }
        try { erased = fstatSync(eraseFd); } catch { failure = new PrivateFileWriteError(); }
      }
    }
    if (temporaryFd !== undefined) {
      try { closeSync(temporaryFd); } catch { failure = new PrivateFileWriteError(); }
    }
    if (cleanupFd !== undefined) {
      try { closeSync(cleanupFd); } catch { failure = new PrivateFileWriteError(); }
    }
    if (temporary !== undefined) {
      // A moved parent leaves an empty inode behind, never an unlink in an
      // unverified replacement directory. All erase/flush/close attempts precede this.
      try {
        if (checkDirectory === undefined) throw new PrivateFileUnsafePathError();
        checkDirectory();
        const remaining = lstatSync(temporary);
        if (erased === undefined || !remaining.isFile() || !sameInode(erased, remaining)) {
          throw new PrivateFileUnsafePathError();
        }
        unlinkSync(temporary);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          failure ??= error instanceof PrivateFileWriteError ? error : new PrivateFileWriteError();
        }
      }
    }
    if (directoryFd !== undefined) {
      try { closeSync(directoryFd); } catch { failure = new PrivateFileWriteError(); }
    }
  }
  if (failure !== undefined) throw failure;
}
