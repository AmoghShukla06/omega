// The project's Studio key (STUDIO-10X OD-1, default (b)): one concern. `omega dev` keeps one key per project in
// `<project>/.omega/studio.key`, a file only you can read (0600), so a bookmarked Studio tab keeps working when
// omega dev starts again. `--new-key` mints a new one (every older link then stops working). A key file that is
// not a regular file, is readable by others, or does not hold a key is never used: a new key replaces it. The key
// only ever opens the loopback server; it is never sent anywhere. So that git never picks the key up in a project
// that does not ignore `.omega/` yet, writing it also writes `.omega/.gitignore` (`*`) when there is none.

import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { ensureOmegaDirGitignore } from "../chat/omega-dir-gitignore.js";
import { hasPrivateFilePermissions } from "../private-file-permissions.js";
import { regExpTest } from "../own-fields.js";

/** Where the key lives, relative to the project directory. Studio's watcher never reloads for `.omega/`. */
export const STUDIO_KEY_FILE = path.join(".omega", "studio.key");
/** What keeps `.omega/` (the key, the dev store) out of git, written only when the project has no such file. */
export const OMEGA_GITIGNORE = path.join(".omega", ".gitignore");

export type OmegaIgnoreResult = "written" | "kept-covers-all" | "kept-partial";

/** Studio's entries directly under `.omega/` (the key, the open page, the store directory), compared case-folded. */
const STUDIO_IGNORE_NAMES: readonly string[] = ["studio.key", "studio-open.html", "studio"];
/** A path segment with no glob, escape, whitespace or control character: Git reads it exactly as written. */
const PLAIN_SEGMENT: RegExp = /^[A-Za-z0-9._-]+$/;

/**
 * Whether `.omega/.gitignore` keeps Studio's entries out of git, read strictly: anything Git could read differently
 * from a plain line counts as not keeping them out (a warning, never a write). The file needs an exact whole-directory
 * line (`*`, `/*`, `**`, `/**`), and every negation must start with a plain first segment that names no Studio entry,
 * so shareable re-includes such as Omega's own `!/agents/*.json` pass. A NUL or CR anywhere fails the whole file.
 */
export function omegaGitignoreHidesStudioFiles(text: string): boolean {
  if (text.includes("\0") || text.includes("\r")) return false;
  const lines: string[] = text.split("\n").filter((line: string): boolean => line !== "" && !line.startsWith("#"));
  return lines.some((line: string): boolean => line === "*" || line === "/*" || line === "**" || line === "/**")
    && lines.every((line: string): boolean => {
      const body: string = line.trimStart();
      if (!body.startsWith("!")) return true;
      // Only the first segment can reach an entry directly under .omega/; deeper segments may hold any escapes.
      const firstSegment: string = body.slice(1).replace(/^\//, "").split("/", 1)[0] ?? "";
      return PLAIN_SEGMENT.test(firstSegment) && !STUDIO_IGNORE_NAMES.includes(firstSegment.toLowerCase());
    });
}

/** Ensure canonical ignore coverage before the store opens, preserving user-authored ignore bytes. */
export function ensureOmegaIgnored(root: string): OmegaIgnoreResult {
  const file: string = path.join(root, OMEGA_GITIGNORE);
  mkdirSync(path.dirname(file), { recursive: true });
  let missing: boolean = false;
  try { lstatSync(file); }
  catch (error: unknown) {
    missing = error instanceof Error && "code" in error && error.code === "ENOENT";
  }
  // The canonical writer also returns true for legacy repair, which is not creation of a new file.
  const changed: boolean = ensureOmegaDirGitignore(path.dirname(file));
  const kept: OmegaIgnoreResult = keptOmegaIgnore(file);
  return missing && changed && kept === "kept-covers-all" ? "written" : kept;
}

/** A link, non-regular file or unreadable file cannot establish coverage; keep it and report partial. */
function keptOmegaIgnore(file: string): OmegaIgnoreResult {
  let fd: number | undefined;
  try {
    if (!lstatSync(file).isFile()) return "kept-partial";
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    if (!fstatSync(fd).isFile()) return "kept-partial";
    return omegaGitignoreHidesStudioFiles(readFileSync(fd, "utf8")) ? "kept-covers-all" : "kept-partial";
  } catch { return "kept-partial"; }
  finally { if (fd !== undefined) closeSync(fd); }
}

const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export type StudioKeyOrigin =
  /** Read from the project's key file: links from an earlier start keep working. */
  | "kept"
  /** There was no usable key file; this start wrote one. */
  | "new"
  /** `--new-key`: a new key replaced the old one, so older links stop working. */
  | "rotated" | "environment";

export interface StudioProjectKey {
  readonly key: string;
  readonly file: string;
  readonly origin: StudioKeyOrigin;
}

/** 32 random bytes, base64url (43 characters): the shape every Studio key has. */
export function mintStudioKey(): string {
  return randomBytes(32).toString("base64url");
}

/** The project's key: the kept one, or a new one written to the key file (0600). */
export function projectStudioKey(root: string, options: { readonly rotate?: boolean; readonly env?: NodeJS.ProcessEnv } = {}): StudioProjectKey {
  const file = path.join(root, STUDIO_KEY_FILE); const supplied = environmentStudioKey(options.env ?? process.env, options.rotate); if (supplied !== undefined) return { key: supplied, file, origin: "environment" };
  if (options.rotate !== true) {
    const kept = readKept(file);
    if (kept !== undefined) return { key: kept, file, origin: "kept" };
  }
  const key = mintStudioKey();
  writeKey(file, key);
  return { key, file, origin: options.rotate === true ? "rotated" : "new" };
}

/** The key in `file`, only when it is a regular file, readable by its owner alone, and holds one key. */
function readKept(file: string): string | undefined {
  let stats;
  try { stats = lstatSync(file); } catch { return undefined; }
  if (!stats.isFile() || !hasPrivateFilePermissions(stats.mode)) return undefined;
  if (typeof process.getuid === "function" && stats.uid !== process.getuid()) return undefined;
  let text: string;
  try { text = readFileSync(file, "utf8").trim(); } catch { return undefined; }
  return regExpTest(KEY_PATTERN, text) ? text : undefined;
}

/** Writes the key so nobody else can read it, even for a moment: the file is replaced, never followed if it is a link. */
function writeKey(file: string, key: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const ignore = path.join(path.dirname(file), ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "# omega dev's own files (this project's Studio key, its conversations): never commit them.\n*\n");
  rmSync(file, { force: true });
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeSync(fd, `${key}\n`);
  } finally { closeSync(fd); }
}

// Explicit environment input wins without reading, creating, rotating or deleting a disk key.
function environmentStudioKey(env: NodeJS.ProcessEnv, rotate: boolean | undefined): string | undefined {
  const token = environmentCredential(env, "OMEGA_STUDIO_TOKEN");
  if (token === undefined) return undefined;
  if (!regExpTest(KEY_PATTERN, token)) throw new Error("OMEGA_STUDIO_TOKEN must be a 43-character base64url Studio key.");
  if (rotate === true) throw new Error("--new-key cannot rotate OMEGA_STUDIO_TOKEN; rotate the supplied environment key instead.");
  return token;
}
// Imported last (imports are hoisted)
import { environmentCredential } from "../store-environment.js";
