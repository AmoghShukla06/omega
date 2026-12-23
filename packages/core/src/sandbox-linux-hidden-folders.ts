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

/** How often a path is looked at before the command is refused, when its permissions change meanwhile. */
const MAX_LOOKS = 50;
/** Whether the caller owns `target`, and so may open it again; `undefined` when that cannot be seen. Root may open every folder. */
function ownedByCaller(target: string): boolean | undefined {
  const uid = process.getuid?.();
  if (uid === undefined || uid === 0) return true;
  try {
    return lstatSync(target).uid === uid;
  } catch {
    return undefined;
  }
}

function codeOf(error: unknown): unknown {
  return error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
}

function isPermissionError(error: unknown): boolean {
  return ["EACCES", "EPERM"].includes(String(codeOf(error)));
}

/** Whether an error says that the path leads nowhere. Any other error says nothing about what is there. */
export function isNotThere(error: unknown): boolean {
  return ["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG"].includes(String(codeOf(error)));
}

/** The real folder that keeps `absolute` from being looked up; `undefined` when none does at this moment. */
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

/**
 * A path for the end of a refusal, quoted for a shell and on one line. What a refusal says after " Cause: " stays on this host:
 * both crash report scrubbers (core's oss-telemetry/scrub.ts, the CLI's telemetry/crash-scrub.ts) cut it.
 */
function quoted(target: string): string {
  return `'${target.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "?").replace(/'/gu, "'\\''")}'`;
}

/** The refusal when it cannot be found out what is at a path that may have to be hidden. */
export class LinuxPathUnsettledError extends Error {
  constructor(target: string, code: unknown) {
    super(
      `Sandbox command is refused: Omega could not find out what is at a path that it may have to hide. If another command is changing the permissions on the way there, try again when it has ended. Cause: ${String(code)} for ${quoted(target)}.`,
    );
    this.name = "LinuxPathUnsettledError";
  }
}

/**
 * What `read` says about `absolute`: its value; the closed folder that keeps it from being read; or neither, only when the path is
 * not there. When the answer is none of these it looks again, and in the end throws {@link LinuxPathUnsettledError}.
 */
export function lookUntilSettled<T>(
  absolute: string,
  read: () => T,
): { readonly value?: T; readonly closed?: LinuxPathLookup["closed"] } {
  let code: unknown;
  for (let look = 0; look < MAX_LOOKS; look += 1) {
    try {
      return { value: read() };
    } catch (error) {
      if (isNotThere(error)) return {};
      code = codeOf(error);
      const folder = isPermissionError(error) ? closedFolderOn(absolute) : undefined;
      const own = folder === undefined ? undefined : ownedByCaller(folder);
      if (folder !== undefined && own !== undefined) return { closed: { folder, own } };
    }
  }
  throw new LinuxPathUnsettledError(absolute, code);
}

/** {@link LinuxPathLookup} of an absolute path. "Not there" and "may not be looked at" are different answers. */
export function lookUpLinuxPath(absolute: string): LinuxPathLookup {
  const { value, closed } = lookUntilSettled(absolute, () => realpathSync(absolute));
  return value !== undefined ? { real: value } : closed !== undefined ? { closed } : {};
}

/** Whether the path itself is a Unix socket, or may be one: a closed folder of the caller's own keeps it from being seen. */
export function mayBeLinuxSocket(absolute: string): boolean {
  const { value, closed } = lookUntilSettled(absolute, () => lstatSync(absolute).isSocket());
  return value ?? closed?.own === true;
}

/** Whether the caller could rename or remove `folder`, or one above it: it owns the folder that holds it, or may write in it. */
function movableByCaller(folder: string): boolean {
  const parent = path.dirname(folder);
  if (parent === folder) return false;
  if (ownedByCaller(parent) !== false) return true;
  try {
    accessSync(parent, fsConstants.W_OK);
    return true;
  } catch {
    return movableByCaller(parent);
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
  const found = lookUntilSettled(target, () => lstatSync(target, { bigint: true })).value;
  return found === undefined ? undefined : `${found.dev}:${found.ino}`;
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
    seenStores.set(
      store,
      places.set(now.real, identityOf(path.dirname(now.real)) ?? places.get(now.real)),
    );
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
    refusal: linuxLostStoreRefusal(store),
  };
}

/** The refusal when the folder an earlier command found a credential store in is gone or is another one. */
export function linuxLostStoreRefusal(store: string): string {
  return `Sandbox command is refused: the folder that held a credential store was moved or removed since this session started, so what was in it cannot be hidden from the command. If you did that yourself, start Omega again. Cause: ${quoted(store)} is gone.`;
}

/** The refusal when a folder of the caller's own is closed and cannot be hidden itself, or holds the workspace. */
export function linuxClosedFolderRefusal(folder: string): string {
  return `Sandbox command is refused: a folder of your own is closed to you, so what is below it can be neither used nor hidden. Cause: ${quoted(folder)}. Open it again with: chmod u+rwx ${quoted(folder)}`;
}

/** For a lookup in the workspace that failed: throws {@link linuxClosedFolderRefusal} when a closed folder of the caller's own is the reason, else the error itself. */
export function throwClosedFolder(error: unknown, target: string): never {
  const closed = isPermissionError(error) ? lookUpLinuxPath(target).closed : undefined;
  throw closed?.own === true ? new Error(linuxClosedFolderRefusal(closed.folder)) : error;
}
