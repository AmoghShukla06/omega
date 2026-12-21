import { randomBytes } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import {
  lstat,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";

/**
 * File operations that stay under a root even while another process swaps the path between a check
 * and the act. A path check alone cannot promise that: any component can turn into a symlink a moment
 * after it was resolved. So every operation opens first and proves what it opened:
 *
 * - a file is opened on its canonical path with `O_NOFOLLOW | O_NONBLOCK` (a link swapped into the
 *   last component fails, a FIFO swapped in cannot block), and the descriptor itself must be a regular
 *   file under the root;
 * - a mutation pins the parent directory by descriptor. On Linux every name is then reached through
 *   `/proc/self/fd/<dir>/<name>`, so a parent swapped after the check is never walked. Where `/proc` is
 *   not available, the parent's canonical path is re-checked by identity right before the act.
 *
 * Windows has no `O_NOFOLLOW` and no directory descriptors; there the canonical-path and descriptor
 * identity checks still run, right before each act.
 */

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const NON_BLOCK = constants.O_NONBLOCK ?? 0;
const DIRECTORY = constants.O_DIRECTORY ?? 0;

/** A path that would leave the root, or a node that is not what the operation needs. */
export function confinedPathError(message: string, code: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function sameNode(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

/**
 * Where `handle` really lives: the kernel's answer on Linux (`pinned`), else `spelled` re-resolved, which
 * must still name the same node. Throws when the descriptor is not under `realRoot`.
 */
async function locate(
  handle: FileHandle,
  spelled: string,
  realRoot: string,
): Promise<{ readonly pinned: boolean }> {
  const info = await handle.stat({ bigint: true });
  let where: string | undefined;
  if (process.platform === "linux")
    where = await readlink(`/proc/self/fd/${handle.fd}`).catch(() => undefined);
  const pinned = where !== undefined;
  if (where === undefined) {
    where = await realpath(spelled);
    if (!sameNode(await lstat(where, { bigint: true }), info))
      throw confinedPathError(`Path changed while it was opened: ${spelled}`, "ESTALE");
  }
  if (!isInside(realRoot, where))
    throw confinedPathError(`Path leaves its root: ${spelled}`, "EXDEV");
  return { pinned };
}

/**
 * Open `target` for reading and prove the descriptor is a regular file under `root`. The caller reads
 * from the returned handle and closes it.
 */
export async function openFileInside(root: string, target: string): Promise<FileHandle> {
  const realRoot = await realpath(root);
  const handle = await open(await realpath(target), constants.O_RDONLY | NO_FOLLOW | NON_BLOCK);
  try {
    const info = await handle.stat();
    if (info.isDirectory()) throw confinedPathError(`Is a directory: ${target}`, "EISDIR");
    if (!info.isFile()) throw confinedPathError(`Not a regular file: ${target}`, "EINVAL");
    await locate(handle, target, realRoot);
    return handle;
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/** Read the whole regular file at `target`, or its first `maxBytes`, proving first that it is under `root`. */
export async function readFileInside(
  root: string,
  target: string,
  maxBytes?: number,
): Promise<Buffer> {
  const handle = await openFileInside(root, target);
  try {
    if (maxBytes === undefined) return await handle.readFile();
    const bytes = Buffer.allocUnsafe(maxBytes);
    let offset = 0;
    while (offset < maxBytes) {
      const { bytesRead } = await handle.read(bytes, offset, maxBytes - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

/** A directory held open: `at(name)` names an entry of it, through the descriptor itself when `pinned`. */
export interface PinnedParent {
  readonly at: (name: string) => string;
  readonly pinned: boolean;
  readonly realRoot: string;
}

/**
 * Run `act` with the parent directory of `target` held open and proven to be under `root`; `act` gets
 * that parent and `target`'s last component.
 */
export async function withPinnedParent<T>(
  root: string,
  target: string,
  act: (parent: PinnedParent, name: string) => Promise<T>,
): Promise<T> {
  const realRoot = await realpath(root);
  const real = await realpath(path.dirname(target));
  if (process.platform === "win32") {
    // No directory descriptors to pin: the canonical parent is checked, then used.
    if (!isInside(realRoot, real))
      throw confinedPathError(`Path leaves its root: ${target}`, "EXDEV");
    return act(
      { at: (name) => path.join(real, name), pinned: false, realRoot },
      path.basename(target),
    );
  }
  const handle = await open(real, constants.O_RDONLY | DIRECTORY | NO_FOLLOW);
  try {
    if (!(await handle.stat()).isDirectory())
      throw confinedPathError(`Not a directory: ${path.dirname(target)}`, "ENOTDIR");
    const { pinned } = await locate(handle, real, realRoot);
    const at = (name: string): string =>
      pinned ? `/proc/self/fd/${handle.fd}/${name}` : path.join(real, name);
    return await act({ at, pinned, realRoot }, path.basename(target));
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Replace the file at `target` under `root` through a private temp sibling and a rename, so a crash
 * never leaves a torn file and the write never goes through a link: a symlink to a file under the root
 * is resolved first (the link stays, its target is replaced), and a link that still sits in the last
 * component at write time is refused. `fill` writes the new bytes into the temp handle. The result
 * takes `mode` when given, else the replaced file's permission bits, else the default (less the umask).
 */
export async function replaceFileInside(
  root: string,
  target: string,
  fill: (handle: FileHandle) => Promise<void>,
  mode?: number,
): Promise<void> {
  const destination = await realpath(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return target;
    throw error;
  });
  await withPinnedParent(root, destination, async ({ at, pinned, realRoot }, name) => {
    const existing = await lstat(at(name), { bigint: true }).catch(() => undefined);
    if (existing?.isSymbolicLink() === true)
      throw confinedPathError(`Refusing to write through a link: ${target}`, "ELOOP");
    if (existing?.isDirectory() === true)
      throw confinedPathError(`Is a directory: ${target}`, "EISDIR");
    const temporary = at(
      `.${name}.omega-${process.pid.toString(36)}-${randomBytes(4).toString("hex")}.tmp`,
    );
    const created = mode === undefined && existing === undefined ? 0o666 : 0o600;
    const handle = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW,
      created,
    );
    try {
      try {
        // Unpinned, the parent could have moved since it was checked: prove the temp file is under the root.
        if (!pinned) await locate(handle, temporary, realRoot);
        await fill(handle);
        const kept = mode ?? (existing === undefined ? undefined : Number(existing.mode & 0o7777n));
        if (kept !== undefined) await handle.chmod(kept);
      } finally {
        await handle.close();
      }
      await rename(temporary, at(name));
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  });
}

/** Copy the regular file `from` over `to`, both under `root`, with {@link replaceFileInside}; `to` takes `from`'s permission bits. */
export async function copyFileInside(root: string, from: string, to: string): Promise<void> {
  const source = await openFileInside(root, from);
  try {
    const mode = Number((await source.stat()).mode & 0o7777);
    const buffer = Buffer.allocUnsafe(1 << 20);
    await replaceFileInside(
      root,
      to,
      async (target) => {
        for (
          let read = await source.read(buffer, 0, buffer.length, null);
          read.bytesRead > 0;
          read = await source.read(buffer, 0, buffer.length, null)
        ) {
          await target.writeFile(buffer.subarray(0, read.bytesRead));
        }
      },
      mode,
    );
  } finally {
    await source.close();
  }
}

/** Rename `from` to `to`, both under `root`, through their pinned parents. A link is moved, never followed. */
export async function renameInside(root: string, from: string, to: string): Promise<void> {
  await withPinnedParent(root, from, (source, fromName) =>
    withPinnedParent(root, to, (destination, toName) =>
      rename(source.at(fromName), destination.at(toName)),
    ),
  );
}

/** Unlink the file (or link) at `target` under `root` through its pinned parent. */
export async function unlinkInside(root: string, target: string): Promise<void> {
  await withPinnedParent(root, target, ({ at }, name) => unlink(at(name)));
}

/**
 * Remove the directory at `target` under `root`. A recursive removal walks every level by descriptor
 * where `/proc` allows it, so a subdirectory swapped for a link fails the removal instead of reaching
 * through the link.
 */
export async function removeDirectoryInside(
  root: string,
  target: string,
  recursive: boolean,
): Promise<void> {
  await withPinnedParent(root, target, async ({ at, pinned }, name) => {
    if (!recursive) return rmdir(at(name));
    if (!pinned) return rm(at(name), { recursive: true, force: false });
    return removeTree(at, name);
  });
}

async function removeTree(at: (name: string) => string, name: string): Promise<void> {
  if (!(await lstat(at(name))).isDirectory()) return unlink(at(name));
  const handle = await open(at(name), constants.O_RDONLY | DIRECTORY | NO_FOLLOW);
  try {
    const inner = (child: string): string => `/proc/self/fd/${handle.fd}/${child}`;
    for (const child of await readdir(`/proc/self/fd/${handle.fd}`)) await removeTree(inner, child);
  } finally {
    await handle.close();
  }
  await rmdir(at(name));
}
