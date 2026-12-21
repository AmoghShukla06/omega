/**
 * @module sandbox-read-only-restore
 *
 * Puts `antiLeak.readOnlyPaths` back the way they were when no kernel rule kept a command from
 * writing them.
 *
 * ## Why this module exists
 *
 * `readOnlyPaths` promises that a worker "cannot rewrite the validator before grading". Where the
 * kernel enforces it (a confined macOS command, a `:ro` bind mount in a container) the write fails.
 * Everywhere else (`confineShell: "off"`, Linux, a path a container mount could not cover) a command
 * can write the path, and the sandbox used to notice afterwards and leave the change in place. With
 * this module it keeps a copy of each read-only path before the command and restores it after,
 * so the change does not survive the command.
 *
 * ## Limits, stated
 *
 * - The copy is taken before each command, in memory, up to {@link SANDBOX_READ_ONLY_COPY_LIMIT_BYTES}
 *   of file contents per command. A larger set of read-only paths is detected, not restored.
 * - What the command started ends before the restore. On Linux a subreaper ends every process it started (under
 *   Landlock ABI 6+ confinement all at once, so a fork chain cannot outrun it), and when that cannot be confirmed the
 *   run raises a violation. Elsewhere its process group and the command's token (`SANDBOX_COMMAND_TOKEN_ENV`) find
 *   them; one that escapes both can still write, and only a kernel rule (confinement, a container) stops that.
 * - A restore never follows a link the command planted: when a directory between the root and the
 *   path was replaced by a link or a file, the restore stops and says so.
 */
import { chmod, lstat, mkdir, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

/** The most file bytes copied before one command: 64 MiB. */
export const SANDBOX_READ_ONLY_COPY_LIMIT_BYTES = 64 * 1024 * 1024;

/** One entry of a copied tree, relative to the read-only path itself (`""` is the path). */
interface CopiedEntry {
  /** The entry's path relative to the read-only path; `""` is the path itself. */
  readonly relative: string;
  /** What it was; a socket, FIFO or device is not copied. */
  readonly kind: "file" | "directory" | "symlink";
  /** Its permission bits. */
  readonly mode: number;
  /** A file's bytes. */
  readonly content?: Buffer;
  /** A link's target, as written. */
  readonly link?: string;
}

/** A read-only path as it was before a command: its entries, or `missing`, or too large to copy. */
export type SandboxReadOnlyCopy =
  /** The entries, and the file bytes they hold. */
  | { readonly kind: "copied"; readonly entries: readonly CopiedEntry[]; readonly bytes: number }
  | { readonly kind: "missing" }
  | { readonly kind: "too-large"; readonly bytes: number }
  | { readonly kind: "unreadable"; readonly error: string };

/**
 * Copies `target` (a file, a directory tree, or a link, never followed) into memory, sharing
 * `budget.remaining` bytes of file content across the calls of one command.
 */
export async function copyReadOnlyPath(target: string, budget: { remaining: number }): Promise<SandboxReadOnlyCopy> {
  const entries: CopiedEntry[] = [];
  let bytes = 0;
  const walk = async (absolute: string, relative: string): Promise<"ok" | "too-large"> => {
    const info = await lstat(absolute);
    const mode = info.mode & 0o7777;
    if (info.isSymbolicLink()) {
      entries.push({ relative, kind: "symlink", mode, link: await readlink(absolute) });
      return "ok";
    }
    if (info.isDirectory()) {
      entries.push({ relative, kind: "directory", mode });
      const names = (await readdir(absolute)).sort();
      for (const name of names) {
        if ((await walk(path.join(absolute, name), relative === "" ? name : path.join(relative, name))) === "too-large") return "too-large";
      }
      return "ok";
    }
    if (info.isFile()) {
      bytes += info.size;
      if (info.size > budget.remaining) return "too-large";
      const content = await readFile(absolute);
      budget.remaining -= content.length;
      entries.push({ relative, kind: "file", mode, content });
      return "ok";
    }
    // A socket, FIFO or device is recorded by mode only; it is not recreated.
    return "ok";
  };
  try {
    return (await walk(target, "")) === "too-large" ? { kind: "too-large", bytes } : { kind: "copied", entries, bytes };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && entries.length === 0) return { kind: "missing" };
    return { kind: "unreadable", error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Puts `target` back as `copy` recorded it: removes what is there now (a link the command planted is
 * removed, never followed), then recreates every entry with its mode. Throws, naming why, when the
 * copy is not usable or a directory between `root` and `target` is no longer a real directory.
 */
export async function restoreReadOnlyPath(root: string, target: string, copy: SandboxReadOnlyCopy): Promise<void> {
  if (copy.kind === "too-large") {
    throw new Error(`its copy was not kept: ${copy.bytes} bytes is more than the ${SANDBOX_READ_ONLY_COPY_LIMIT_BYTES}-byte restore limit`);
  }
  if (copy.kind === "unreadable") throw new Error(`it could not be copied before the command: ${copy.error}`);
  await assertRealDirectoriesBetween(root, path.dirname(target));
  await removeTree(target);
  if (copy.kind === "missing") return;
  const directories: CopiedEntry[] = [];
  for (const entry of copy.entries) {
    const absolute = entry.relative === "" ? target : path.join(target, entry.relative);
    if (entry.kind === "directory") {
      await mkdir(absolute, { mode: 0o700 });
      directories.push(entry);
    } else if (entry.kind === "symlink") {
      await symlink(entry.link!, absolute);
    } else {
      // `wx`: create only; an entry that appeared meanwhile is an error, never written through.
      await writeFile(absolute, entry.content!, { flag: "wx", mode: 0o600 });
      await chmod(absolute, entry.mode);
    }
  }
  // Directory modes last, deepest first, so a read-only directory does not block its own children.
  for (const entry of directories.reverse()) {
    await chmod(entry.relative === "" ? target : path.join(target, entry.relative), entry.mode);
  }
}

/** Every directory from `root` (exclusive) down to `directory` must exist and be a directory, not a link. */
async function assertRealDirectoriesBetween(root: string, directory: string): Promise<void> {
  const relative = path.relative(root, directory);
  if (relative === "") return;
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error(`${directory} is outside the root`);
  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const info = await lstat(current).catch(() => undefined);
    if (info === undefined) {
      await mkdir(current, { mode: 0o755 });
      continue;
    }
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error(`${path.relative(root, current)} is no longer a directory (the command replaced it)`);
    }
  }
}

/** `rm -rf` that also clears directories the command made read-only. */
async function removeTree(target: string): Promise<void> {
  try {
    await rm(target, { recursive: true, force: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EACCES" && code !== "EPERM") throw error;
    await makeWritable(target);
    await rm(target, { recursive: true, force: true });
  }
}

async function makeWritable(target: string): Promise<void> {
  const info = await lstat(target).catch(() => undefined);
  if (info === undefined || !info.isDirectory()) return;
  await chmod(target, 0o700).catch(() => undefined);
  for (const name of await readdir(target).catch(() => [] as string[])) await makeWritable(path.join(target, name));
}
