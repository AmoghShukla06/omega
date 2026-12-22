import { realpathSync } from "node:fs";
import path from "node:path";

/**
 * Normalize a path for containment comparisons without changing the filesystem path used for I/O.
 * Windows accepts several spellings for the same filesystem path; native realpath calls below are
 * also used when available to resolve aliases such as 8.3 names and junctions.
 */
export function normalizePathForContainment(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "win32") return path.normalize(value);

  const withoutPrefix = stripWindowsDevicePrefix(value.replaceAll("/", "\\"));
  const canonical =
    platform === process.platform ? realpathWithNearestExistingAncestor(withoutPrefix) : undefined;
  return path.win32.normalize(canonical ?? withoutPrefix).toLowerCase();
}

/**
 * Returns true when candidate is root itself or a descendant of root. On Windows comparison is
 * case-insensitive and accepts drive-letter, UNC, extended-length and device path spellings.
 */
export function isPathInsideRoot(
  root: string,
  candidate: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normalizedRoot = normalizePathForContainment(root, platform);
  const normalizedCandidate = normalizePathForContainment(candidate, platform);
  const pathApi = platform === "win32" ? path.win32 : path;
  const separator = platform === "win32" ? "\\" : path.sep;
  const rootName = pathApi.parse(normalizedRoot).root;
  return normalizedRoot === rootName
    ? normalizedCandidate.startsWith(normalizedRoot)
    : normalizedCandidate === normalizedRoot ||
        normalizedCandidate.startsWith(`${normalizedRoot}${separator}`);
}

/** Returns true only for a non-root descendant of root. */
export function isPathStrictlyInsideRoot(
  root: string,
  candidate: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!isPathInsideRoot(root, candidate, platform)) return false;
  return (
    normalizePathForContainment(root, platform) !== normalizePathForContainment(candidate, platform)
  );
}

function stripWindowsDevicePrefix(value: string): string {
  if (value.startsWith("\\\\?\\UNC\\")) return `\\\\${value.slice("\\\\?\\UNC\\".length)}`;
  if (value.startsWith("\\\\?\\")) return value.slice("\\\\?\\".length);
  if (value.startsWith("\\\\.\\UNC\\")) return `\\\\${value.slice("\\\\.\\UNC\\".length)}`;
  if (value.startsWith("\\\\.\\") && /^[A-Za-z]:\\/.test(value.slice("\\\\.\\".length))) {
    return value.slice("\\\\.\\".length);
  }
  return value;
}

function realpathWithNearestExistingAncestor(value: string): string | undefined {
  const suffix: string[] = [];
  let current = value;
  for (;;) {
    try {
      return path.win32.join(realpathSync.native(current), ...suffix.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
    }
    const parent = path.win32.dirname(current);
    if (parent === current) return undefined;
    suffix.push(path.win32.basename(current));
    current = parent;
  }
}
