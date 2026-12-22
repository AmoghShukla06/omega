import { chmodSync, lstatSync, mkdirSync } from "node:fs";

/** Create a private Omega directory with mode 0700 even under a permissive umask (e.g. 0002). */
export function ensurePrivateOmegaDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") return;
  try {
    const stat = lstatSync(dir);
    if (
      !stat.isSymbolicLink() &&
      stat.isDirectory() &&
      (typeof process.getuid !== "function" || stat.uid === process.getuid())
    ) {
      if ((stat.mode & 0o077) !== 0) {
        chmodSync(dir, 0o700);
      }
    }
  } catch {
    // Best-effort tightening; downstream private-file checks enforce permissions.
  }
}
