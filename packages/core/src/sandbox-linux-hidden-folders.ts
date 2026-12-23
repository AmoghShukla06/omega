/**
 * What hiding a path in a Linux mount namespace depends on, looked up anew before every command: whether the path can be seen,
 * the folders above it, and where it was before. `sandbox-linux-mount-confinement.ts` turns the answers into mounts or a refusal.
 */
import {
  accessSync,
  constants as fsConstants,
  lstatSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import path from "node:path";

/** The most symbolic links followed for one path, as in the kernel. */
const MAX_LINKS = 40;

/** Where a path leads: its real path; or the first folder on the way that this process may not enter; or neither, when nothing is there. */
export interface LinuxPathLookup {
  readonly real?: string;
  readonly closed?: { readonly folder: string; readonly own: boolean };
}

/** Whether the caller owns `target`, and so may open it again. Root may open every folder. */
function ownedByCaller(target: string): boolean {
  const uid = process.getuid?.();
  if (uid === undefined || uid === 0) return true;
  try {
    return lstatSync(target).uid === uid;
  } catch {
    return false;
  }
}

function isPermissionError(error: unknown): boolean {
  const code =
    error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
  return code === "EACCES" || code === "EPERM";
}

/** The real folder that keeps `absolute` from being looked up; `undefined` when the path only is not there. */
function closedFolderOn(absolute: string): string | undefined {
  let current = path.parse(absolute).root;
  const pending = absolute.split(path.sep).filter(Boolean);
  for (let links = 0; pending.length > 0; ) {
    const name = pending.shift()!;
    if (name === ".") continue;
    if (name === "..") {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, name);
    try {
      if (!lstatSync(next).isSymbolicLink()) {
        current = next;
        continue;
      }
      links += 1;
      if (links > MAX_LINKS) return undefined;
      const target = readlinkSync(next);
      if (path.isAbsolute(target)) current = path.parse(target).root;
      pending.unshift(...target.split(path.sep).filter(Boolean));
    } catch (error) {
      return isPermissionError(error) ? current : undefined;
    }
  }
  return undefined;
}

/** {@link LinuxPathLookup} of an absolute path. "Not there" and "may not be looked at" are different answers. */
export function lookUpLinuxPath(absolute: string): LinuxPathLookup {
  try {
    return { real: realpathSync(absolute) };
  } catch (error) {
    const folder = isPermissionError(error) ? closedFolderOn(absolute) : undefined;
    return folder === undefined ? {} : { closed: { folder, own: ownedByCaller(folder) } };
  }
}

/** Whether the caller could rename or remove `folder`: it owns the folder above, or may write in it. */
function movableByCaller(folder: string): boolean {
  const parent = path.dirname(folder);
  if (ownedByCaller(parent)) return true;
  try {
    accessSync(parent, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** The real folders above the given real paths that the caller could rename or remove, outermost first. */
export function movableFoldersAbove(targets: Iterable<string>): string[] {
  const seen = new Map<string, boolean>();
  for (const target of targets) {
    for (
      let folder = path.dirname(target);
      folder !== path.dirname(folder) && !seen.has(folder);
      folder = path.dirname(folder)
    )
      seen.set(folder, movableByCaller(folder));
  }
  return [...seen]
    .filter(([, movable]) => movable)
    .map(([folder]) => folder)
    .sort();
}

function identityOf(target: string): string | undefined {
  try {
    const found = lstatSync(target, { bigint: true });
    return `${found.dev}:${found.ino}`;
  } catch {
    return undefined;
  }
}

/** Where this process found each store it was asked to hide: every real path, with the inode of the folder that held it. */
const seenStores = new Map<string, Map<string, string | undefined>>();

/**
 * The paths to hide for a credential store: the store itself, and every place an earlier command found it at while something is
 * still there. None when it is not there, or a folder of another user keeps it from this one. `refusal` when it is nowhere and the folder an earlier command found it in is gone or is another one now;
 * a store that only went from its folder (a logout) is no reason.
 */
export function linuxStorePaths(store: string): {
  readonly paths: readonly string[];
  readonly refusal?: string;
} {
  const now = lookUpLinuxPath(store),
    places = seenStores.get(store) ?? new Map<string, string | undefined>();
  const paths = new Set(now.real !== undefined || now.closed?.own === true ? [store] : []);
  if (now.real !== undefined)
    seenStores.set(store, places.set(now.real, identityOf(path.dirname(now.real))));
  let lost = false;
  for (const [real, folder] of places) {
    if (real === now.real) continue;
    const place = lookUpLinuxPath(real);
    if (place.real !== undefined || place.closed?.own === true) paths.add(real);
    else if (place.closed === undefined && identityOf(path.dirname(real)) !== folder) lost = true;
  }
  if (!lost || paths.size > 0 || now.closed !== undefined) return { paths: [...paths] };
  return {
    paths: [],
    refusal: `Sandbox command is refused: the folder that held ${store} was moved or removed since this session started, so what was in it cannot be hidden from the command. If you did that yourself, start Omega again.`,
  };
}

/** The refusal when a folder of the caller's own is closed and cannot be hidden itself, or holds the workspace. */
export function linuxClosedFolderRefusal(folder: string): string {
  return `Sandbox command is refused: the folder ${folder} is closed to its own user, so what is below it can be neither used nor hidden. Open it again with: chmod u+rwx '${folder.replace(/'/gu, "'\\''")}'`;
}

/** For a lookup in the workspace that failed: throws {@link linuxClosedFolderRefusal} when a closed folder of the caller's own is the reason, else the error itself. */
export function throwClosedFolder(error: unknown, target: string): never {
  const closed = isPermissionError(error) ? lookUpLinuxPath(target).closed : undefined;
  throw closed?.own === true ? new Error(linuxClosedFolderRefusal(closed.folder)) : error;
}
