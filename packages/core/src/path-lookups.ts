/**
 * @module path-lookups
 *
 * Filesystem questions asked about many paths in one walk of a command line (where does this path really lead, is it a
 * link), each asked once. The answers hold for that walk only: make a new lookup for the next command.
 */
import path from "node:path";

export type PathLookup<T> = (absolute: string) => Promise<T | undefined>;

/**
 * Past this many characters no directory or link is looked up. A system call takes a path of 4,096 bytes (Windows 32,767
 * characters); this is twice that, for one relative to a directory whose own path is long.
 */
export const LONGEST_PATH = process.platform === "win32" ? 65_536 : 8_192;

/**
 * `ask`, called once per spelling, with `undefined` for a path it fails on. Nothing is asked about a path below one that
 * does not exist (`ENOENT`): it does not exist either. Any other failure says nothing about the paths below. Nor is anything
 * asked about a path past {@link LONGEST_PATH}.
 */
export function pathLookup<T>(ask: (absolute: string) => Promise<T>): PathLookup<T> {
  const answers = new Map<string, Promise<T | undefined>>();
  const missing = new Set<string>();
  const belowMissing = (absolute: string): boolean => {
    let above = absolute;
    for (let level = 0; level < 4; level += 1) {
      // a walk asks about the directories nearest a path before it goes further up
      above = above.slice(0, Math.max(0, above.lastIndexOf(path.sep)));
      if (missing.has(above)) {
        missing.add(absolute);
        return true;
      }
    }
    return false;
  };
  return (absolute) => {
    let answer = answers.get(absolute);
    if (answer === undefined) {
      answer =
        absolute.length > LONGEST_PATH || belowMissing(absolute)
          ? Promise.resolve(undefined)
          : ask(absolute).catch((error: unknown) => {
              if ((error as NodeJS.ErrnoException).code === "ENOENT") missing.add(absolute);
              return undefined;
            });
      answers.set(absolute, answer);
    }
    return answer;
  };
}

/** The bytes one system call takes for a path, its end included. */
const SYSTEM_PATH = process.platform === "win32" ? 32_767 : process.platform === "darwin" ? 1_024 : 4_096;

/**
 * Whether a path goes on below a directory that exists and is too long to look up, so that where it leads is not known.
 */
export async function cannotBeResolved(absolute: string, realPath: PathLookup<string>): Promise<boolean> {
  if (absolute.length * 3 < SYSTEM_PATH || Buffer.byteLength(absolute) < SYSTEM_PATH) return false;
  let bytes = 0;
  let from = 0;
  for (;;) {
    const next = absolute.indexOf(path.sep, from + 1);
    const to = next === -1 ? absolute.length : next;
    const part = Buffer.byteLength(absolute.slice(from, to));
    if (bytes + part >= SYSTEM_PATH) {
      // The first directory that cannot be looked up: no name is longer than 255 bytes.
      return from > 0 && part <= 256 && (await realPath(absolute.slice(0, from))) !== undefined;
    }
    bytes += part;
    from = to;
  }
}

/** What a refusal names for such a path. */
export const UNRESOLVED = "unknown, because the path is too long to resolve";
