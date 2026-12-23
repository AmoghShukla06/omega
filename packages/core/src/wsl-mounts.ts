import { readFileSync } from "node:fs";
import path from "node:path";
import { regExpTest } from "./own-fields.js";
import type { Sandbox, SandboxSearchProtection } from "./types.js";

const WINDOWS_MOUNT_PATH = /^\/mnt\/[A-Za-z](?:\/|$)/u;
const WINDOWS_MOUNT_FILESYSTEMS = new Set(["9p", "9p2000.L", "drvfs", "fuse.drvfs"]);

export const WSL_WORKSPACE_NOTICE =
  "This WSL workspace is on a Windows-mounted path. File operations can be slow; move the repository under your Linux home (for example ~/src) for faster, cancellable searches.";

export interface WslMountStatus {
  readonly active: boolean;
  readonly mounts: readonly string[];
  readonly workspaceMount?: string;
  readonly searchMount?: string;
  readonly skippedMounts: readonly string[];
}

function decodeMountInfoPath(value: string): string {
  return value.replace(/\\([0-7]{3})/gu, (_match, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

/** Parse Linux mountinfo and retain WSL drive mounts such as /mnt/c. */
export function parseWslMountInfo(mountInfo: string): string[] {
  const mounts = new Set<string>();
  for (const line of mountInfo.split("\n")) {
    const separator = line.indexOf(" - ");
    if (separator < 0) continue;
    const before = line.slice(0, separator).split(" ");
    const after = line.slice(separator + 3).split(" ");
    const mountPoint = decodeMountInfoPath(before[4] ?? "");
    const filesystem = after[0] ?? "";
    const source = after[1] ?? "";
    if (
      regExpTest(WINDOWS_MOUNT_PATH, mountPoint) &&
      (WINDOWS_MOUNT_FILESYSTEMS.has(filesystem) || /^[A-Za-z]:/u.test(source))
    ) {
      mounts.add(path.normalize(mountPoint));
    }
  }
  return [...mounts].sort((left, right) => right.length - left.length || left.localeCompare(right));
}

function isInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function readMountInfo(): string {
  try {
    return readFileSync("/proc/self/mountinfo", "utf8");
  } catch {
    return "";
  }
}

function absoluteSandboxPath(root: string | undefined, requestedPath: string): string | undefined {
  if (path.isAbsolute(requestedPath)) return path.normalize(requestedPath);
  if (root === undefined || !path.isAbsolute(root)) return undefined;
  return path.resolve(root, requestedPath || ".");
}

export function inspectWslSearch(options: {
  readonly workspaceRoot?: string;
  readonly searchPath: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly mountInfo?: string;
}): WslMountStatus {
  const env = options.env ?? process.env;
  if (env.WSL_INTEROP === undefined && env.WSL_DISTRO_NAME === undefined) {
    return { active: false, mounts: [], skippedMounts: [] };
  }
  const mounts = parseWslMountInfo(options.mountInfo ?? readMountInfo());
  const workspaceRoot =
    options.workspaceRoot === undefined ? undefined : path.resolve(options.workspaceRoot);
  const searchPath = absoluteSandboxPath(options.workspaceRoot, options.searchPath);
  const workspaceMount =
    workspaceRoot === undefined
      ? undefined
      : mounts.find((mount) => isInside(mount, workspaceRoot));
  const searchMount =
    searchPath === undefined ? undefined : mounts.find((mount) => isInside(mount, searchPath));
  const skippedMounts =
    workspaceMount === undefined && searchPath !== undefined
      ? mounts.filter((mount) => isInside(searchPath, mount))
      : [];
  return {
    active: true,
    mounts,
    ...(workspaceMount === undefined ? {} : { workspaceMount }),
    ...(searchMount === undefined ? {} : { searchMount }),
    skippedMounts,
  };
}

const warnedSandboxes = new WeakSet<object>();

/** Return a once-per-sandbox notice when the workspace itself is on a WSL drive mount. */
export function takeWslWorkspaceNotice(
  sandbox: Sandbox,
  status: WslMountStatus,
): string | undefined {
  if (status.workspaceMount === undefined || warnedSandboxes.has(sandbox as object))
    return undefined;
  warnedSandboxes.add(sandbox as object);
  return WSL_WORKSPACE_NOTICE;
}

/**
 * What a search leaves out: the protected paths, and the Windows mounts below `searchPath`. Without such a mount this is
 * `protection` itself. Only the walk uses it; which results may be shown stays the sandbox's own answer.
 */
export function searchWithoutWslMounts(
  protection: SandboxSearchProtection | undefined,
  status: WslMountStatus,
  searchPath: string,
  workspaceRoot: string | undefined,
): SandboxSearchProtection | undefined {
  const from = absoluteSandboxPath(workspaceRoot, searchPath);
  if (status.skippedMounts.length === 0 || from === undefined) return protection;
  const mounts = status.skippedMounts.map((mount) => ({
    name: mount,
    fromRoot: path.relative(workspaceRoot ?? path.sep, mount),
    fromSearch: path.relative(from, mount),
  }));
  return {
    ...(protection ?? { protectedPathOf: async () => undefined }),
    excluded: [...(protection?.excluded ?? []), ...mounts],
  };
}

export function wslMountSkipHint(): string {
  return "Skipped recursive traversal of a Windows-mounted WSL path under /mnt. Search the repository from its Linux-home copy, or make that mount the workspace explicitly.";
}

/** Resolve a bounded byte read without leaving the tool blocked when a filesystem never returns. */
export async function readFileBytesWithCancellation(
  sandbox: Sandbox,
  filePath: string,
  maxBytes: number,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> {
  // Preserve the underlying filesystem error for an already-aborted read; callers use that
  // distinction for bounded missing-path recovery. Once a read has started, a later abort wins.
  if (signal === undefined || signal.aborted) return sandbox.readFileBytes!(filePath, maxBytes);

  let operation: Promise<Uint8Array>;
  try {
    operation = Promise.resolve(sandbox.readFileBytes!(filePath, maxBytes));
  } catch (error) {
    throw error;
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      callback();
    };
    const onAbort = () =>
      finish(() => {
        try {
          signal.throwIfAborted();
          reject(new Error("File read aborted."));
        } catch (error) {
          reject(error);
        }
      });
    signal.addEventListener("abort", onAbort, { once: true });
    void operation.then(
      (bytes) => finish(() => resolve(bytes)),
      (error) => finish(() => reject(error)),
    );
    if (signal.aborted) onAbort();
  });
}
