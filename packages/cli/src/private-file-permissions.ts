/** Whether filesystem mode bits can enforce owner-only access on this host. */
export function hasPrivateFilePermissions(mode: number | bigint): boolean {
  if (process.platform === "win32") return true;
  return typeof mode === "bigint" ? (mode & 0o077n) === 0n : (mode & 0o077) === 0;
}
