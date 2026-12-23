import { constants, realpathSync, statSync, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { cutForDisplay } from "./display-cut.js";
import { hasPrivateFilePermissions } from "./private-file-permissions.js";
import { ownField } from "./own-fields.js";

/** Include the default base and named homes from the same profile snapshot.
 * Only the default base may contain an active named home; overlapping named homes
 * and equal canonical aliases with an inactive owner are refused.
 */
export interface ProfileTokenHome { readonly home: string; readonly active: boolean; readonly isDefault?: boolean }
export interface ProfileTokenFileOptions { readonly profileHomes: readonly ProfileTokenHome[] }

/** Only fixed, terminal-safe rule sentences cross this boundary; never filesystem errors. */
export class ProfileTokenFileError extends Error {
  constructor(message: string) { super(cutForDisplay(message, 240)); }
}
function refuse(message: string): never { throw new ProfileTokenFileError(message); }
const DISTINCT_CREDENTIALS = "Profile token rule: tokenFile and controlPlaneTokenFile must identify different credentials.";
export function refuseProfileCredentialOverlap(): never { return refuse(DISTINCT_CREDENTIALS); }

// Metadata only: a connection can be saved before either credential is provisioned.
// Existing files must have distinct canonical paths and distinct filesystem identities.
export function assertDistinctProfileTokenFiles(studio: string, management: string): void {
  if (resolve(studio) === resolve(management)) refuseProfileCredentialOverlap();
  try {
    const a = statSync(studio, { bigint: true, throwIfNoEntry: false });
    const b = statSync(management, { bigint: true, throwIfNoEntry: false });
    if (a && b && (sameProfileTokenFile(a, b) || realpathSync(studio) === realpathSync(management))) refuseProfileCredentialOverlap();
  } catch (error) {
    if (error instanceof ProfileTokenFileError) throw error;
    refuse("Profile token rule: tokenFile and controlPlaneTokenFile could not be checked for separation.");
  }
}

function checkFile(stat: BigIntStats): void {
  if (stat.isSymbolicLink()) refuse("Profile token rule: symlinks are not allowed.");
  if (!stat.isFile()) refuse("Profile token rule: a regular file is required.");
  if (stat.nlink > 1n) refuse("Profile token link rule: multiply linked files are not allowed.");
  if (typeof process.getuid === "function" && stat.uid !== BigInt(process.getuid())) refuse("Profile token owner rule: the file must belong to the current user.");
  if (!hasPrivateFilePermissions(stat.mode)) refuse("Profile token permission rule: group and other permission bits must be clear.");
  if (stat.size > 4096n) refuse("Profile token size rule: the file must not exceed 4 KiB.");
}
function contains(home: string, file: string): boolean {
  const part = relative(home, file);
  return part === "" || (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part));
}
function checkHomes(file: string, homes: readonly ProfileTokenHome[]): void {
  for (const entry of homes) {
    if (entry.active || !contains(entry.home, file)) continue;
    const activeUnderDefault = entry.isDefault === true && homes.some((candidate) =>
      candidate.active && candidate.home !== entry.home && contains(entry.home, candidate.home) && contains(candidate.home, file));
    if (!activeUnderDefault) refuse("Profile token namespace rule: a token inside another profile home is not allowed.");
  }
}
// A registered home need not have been created yet. Resolve its existing ancestors,
// rather than losing alias protection (or refusing all tokens) on ENOENT.
async function canonicalHome(home: string): Promise<string> {
  try { return await realpath(home); }
  catch (error) {
    const code = error !== null && typeof error === "object" && Object.hasOwn(error, "code") ? ownField(error, "code") : undefined;
    const parent = dirname(home);
    if (code !== "ENOENT" || parent === home) throw error;
    return join(await canonicalHome(parent), basename(home));
  }
}
type FileIdentity = Pick<BigIntStats, "dev" | "ino">;
type CheckedToken = FileIdentity & { raw: string };
export function sameProfileTokenFile(left: FileIdentity, right: FileIdentity): boolean { return left.dev === right.dev && left.ino === right.ino; }
function unchanged(left: BigIntStats, right: BigIntStats): boolean {
  return sameProfileTokenFile(left, right) && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

/** Read raw UTF-8 bytes for the caller's bearer grammar. Only profile-selected tokens
 * use this policy; explicit flag/environment token files keep their existing semantics.
 * Reads no more than 4096 bytes; stat checks reject oversized or changing files rather
 * than accepting a truncated token. No-follow open and descriptor identity checks bind
 * the read to the validated file, with path checks repeated before returning the bytes.
 */
export function readProfileTokenFile(path: string, options: ProfileTokenFileOptions, withIdentity: true): Promise<CheckedToken>;
export function readProfileTokenFile(path: string, options: ProfileTokenFileOptions): Promise<string>;
export async function readProfileTokenFile(path: string, options: ProfileTokenFileOptions, withIdentity = false): Promise<string | CheckedToken> {
  try {
    const before = await lstat(path, { bigint: true }); // Must precede opening or following the token path.
    checkFile(before);
    const supplied = Object.hasOwn(options, "profileHomes") ? ownField(options, "profileHomes") : undefined;
    if (!Array.isArray(supplied)) refuse("Profile token namespace rule: profile homes are required.");
    const homes: ProfileTokenHome[] = supplied.map((entry: ProfileTokenHome) => {
      const home = Object.hasOwn(entry, "home") ? ownField(entry, "home") : undefined;
      const active = Object.hasOwn(entry, "active") ? ownField(entry, "active") : undefined;
      if (typeof home !== "string" || typeof active !== "boolean") refuse("Profile token namespace rule: valid profile homes are required.");
      const isDefault = Object.hasOwn(entry, "isDefault") && ownField(entry, "isDefault") === true;
      return { home: resolve(home), active, isDefault };
    });
    const file = resolve(path), canonical = await realpath(file);
    checkHomes(file, homes);
    const canonicalHomes = await Promise.all(homes.map(async (entry) => ({ ...entry, home: await canonicalHome(entry.home) })));
    checkHomes(canonical, canonicalHomes);
    // Open the checked canonical path, not a mutable ancestor symlink in the input.
    // O_NONBLOCK also avoids waiting if a regular file is replaced by a FIFO.
    const handle = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat({ bigint: true }); checkFile(opened);
      if (!unchanged(before, opened)) refuse("Profile token identity rule: the file changed during validation.");
      const buffer = Buffer.alloc(4096);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const after = await handle.stat({ bigint: true }); checkFile(after);
      const current = await lstat(file, { bigint: true }); checkFile(current);
      if (!unchanged(opened, after) || !unchanged(after, current) || BigInt(length) !== after.size || await realpath(file) !== canonical) {
        refuse("Profile token identity rule: the file changed during reading.");
      }
      const raw = buffer.toString("utf8", 0, length);
      return withIdentity ? { raw, dev: opened.dev, ino: opened.ino } : raw;
    } finally { await handle.close(); }
  } catch (error) {
    if (error instanceof ProfileTokenFileError) throw error;
    refuse("Profile token read rule: the file could not be safely read.");
  }
}
