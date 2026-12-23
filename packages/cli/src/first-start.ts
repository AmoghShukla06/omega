/**
 * When this release first ran on an Omega home that an earlier release had already used. An upgrade asks it to tell a project file that was there
 * before from one that arrived later. "Not known" is always the answer that grants nothing: no record, a home this release made, a clock that jumped,
 * a home that cannot be written.
 *
 * No `@omega/core` import: the chat fast start loads this before anything else.
 */
import { randomUUID } from "node:crypto";
import {
  type Stats,
  existsSync,
  linkSync,
  lstatSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectBaseHomeDir } from "./connect/store.js";
import { ownField } from "./own-fields.js";

const FIRST_START_FILE = "first-start.json";

/** The one record of a home, shared by its profiles. */
export function firstStartPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectBaseHomeDir(env), FIRST_START_FILE);
}

/** When this program's own file was put on the disk. */
function installedAtMs(): number {
  return statSync(fileURLToPath(import.meta.url)).ctimeMs;
}

/**
 * Writes the record on the first start of a release that has it, and never again. A home that does not exist is not created. The file appears whole or
 * not at all, and of two processes that start together the first one wins. Never throws: without a record the answer stays "not known".
 */
export function noteFirstStart(
  env: NodeJS.ProcessEnv = process.env,
  times: { readonly now?: number; readonly installedAt?: number } = {},
): void {
  let temporary: string | undefined;
  try {
    const file = firstStartPath(env);
    const home = path.dirname(file);
    if (existsSync(file) || !existsSync(home)) return;
    const createdAt = statSync(home).birthtimeMs; // 0 where the file system does not keep it
    const earlierHome = createdAt > 0 && createdAt < (times.installedAt ?? installedAtMs());
    const at = new Date(times.now ?? Date.now()).toISOString();
    temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ version: 1, at, earlierHome })}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    linkSync(temporary, file); // fails when another process was first
  } catch {
    // Not known, then.
  } finally {
    if (temporary !== undefined) {
      try {
        unlinkSync(temporary);
      } catch {
        // It was not written.
      }
    }
  }
}

/** The time (ms) of this release's first start on a home an earlier release had used, or undefined when that is not known. Writes nothing. */
export function earlierReleaseEnd(
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
): number | undefined {
  try {
    const record: unknown = JSON.parse(readFileSync(firstStartPath(env), "utf8"));
    if (record === null || typeof record !== "object") return undefined;
    if (ownField(record, "version") !== 1 || ownField(record, "earlierHome") !== true)
      return undefined;
    const at = ownField(record, "at");
    const time = typeof at === "string" ? Date.parse(at) : Number.NaN;
    return Number.isFinite(time) && time <= now ? time : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether `file` is a regular file nobody replaced or changed since an earlier release ran here. It reads the change time (ctime), which the system
 * sets itself, on Windows too (NTFS keeps it apart from the dates that git and archive tools write); the modification time comes out of an archive
 * as its maker wrote it. A file system without a change time, such as FAT, gives 0 or less: not known.
 */
export function unchangedSinceEarlierRelease(
  file: string,
  env: NodeJS.ProcessEnv = process.env,
  stat: (file: string) => Pick<Stats, "isFile" | "ctimeMs"> = lstatSync,
): boolean {
  const end = earlierReleaseEnd(env);
  if (end === undefined) return false;
  try {
    const info = stat(file);
    return info.isFile() && info.ctimeMs > 0 && info.ctimeMs < end;
  } catch {
    return false;
  }
}
