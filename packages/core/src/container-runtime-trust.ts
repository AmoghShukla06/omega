/** What the container runtime lookup trusts. Internal: no package index exports it. */
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";

/** The lookup saw a runtime on PATH and skipped it, unlike a host that has none. */
export class UntrustedContainerRuntimeError extends Error {
  override readonly name = "UntrustedContainerRuntimeError";
}

/** Linux's own limit on the links in one path. */
const MAX_LINKS = 40;

/**
 * Every path the system passes through to open `file`: each folder, each link in it and the file at the end. Running a
 * file by the name it was found under follows all of them, so each has to be one a sandboxed command cannot change.
 */
export function pathsFollowed(file: string): readonly string[] {
  if (process.platform === "win32") return [file, realpathSync(file)];
  let current: string = path.sep;
  const followed: string[] = [];
  const pending = file.split(path.sep).filter(Boolean);
  for (let links = 0; pending.length > 0; ) {
    const next = path.join(current, pending.shift()!);
    followed.push(next);
    if (!lstatSync(next).isSymbolicLink()) {
      current = next;
      continue;
    }
    links += 1;
    if (links > MAX_LINKS) throw new Error("Too many links.");
    const target = readlinkSync(next);
    if (path.isAbsolute(target)) current = path.sep;
    pending.unshift(...target.split(path.sep).filter(Boolean));
  }
  return followed;
}
