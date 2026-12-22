/**
 * @module path-lookups
 *
 * Filesystem questions asked about many paths in one walk of a command line (where does this path really lead, is it a
 * link), each asked once. The answers hold for that walk only: make new lookups for the next command.
 */
import { realpath } from "node:fs/promises";
import path from "node:path";

export type PathLookup<T> = (absolute: string) => Promise<T | undefined>;

/**
 * Past this many characters no directory or link is looked up. A system call takes a path of 4,096 bytes (Windows 32,767
 * characters); this is twice that, for one relative to a directory whose own path is long.
 */
export const LONGEST_PATH = process.platform === "win32" ? 65_536 : 8_192;

/** A {@link PathLookup} that remembers its answers. */
export interface RememberingLookup<T> extends PathLookup<T> {
  /** Reads the topmost paths that did not exist once more: whether one is there now. */
  readonly appeared: () => Promise<boolean>;
}

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

/**
 * `ask`, called once per spelling, with `undefined` for a path it fails on (`whenMissing` for one that does not exist).
 * Nothing is asked about a path below one that does not exist (`ENOENT`): it does not exist either. Any other failure says
 * nothing about the paths below. Nor is anything asked about a path past {@link LONGEST_PATH}.
 */
export function pathLookup<T>(
  ask: (absolute: string) => Promise<T>,
  whenMissing?: T,
): RememberingLookup<T> {
  const answers = new Map<string, Promise<T | undefined>>();
  const missing = new Set<string>();
  const readAsMissing: string[] = [];
  const parentOf = (absolute: string): string =>
    absolute.slice(0, Math.max(0, absolute.lastIndexOf(path.sep)));
  const belowMissing = (absolute: string): boolean => {
    let above = absolute;
    for (let level = 0; level < 4; level += 1) {
      // a walk asks about the directories nearest a path before it goes further up
      above = parentOf(above);
      if (missing.has(above)) {
        missing.add(absolute);
        return true;
      }
    }
    return false;
  };
  const read = (absolute: string): Promise<T | undefined> =>
    ask(absolute).catch((error: unknown) => {
      if (!isMissing(error)) return undefined;
      missing.add(absolute);
      readAsMissing.push(absolute);
      return whenMissing;
    });
  const lookup = (absolute: string): Promise<T | undefined> => {
    let answer = answers.get(absolute);
    if (answer === undefined) {
      if (absolute.length > LONGEST_PATH) answer = Promise.resolve(undefined);
      else answer = belowMissing(absolute) ? Promise.resolve(whenMissing) : read(absolute);
      answers.set(absolute, answer);
    }
    return answer;
  };
  const appeared = async (): Promise<boolean> => {
    const topmost = readAsMissing.filter((absolute) => !missing.has(parentOf(absolute)));
    const there = await Promise.all(
      topmost.map((absolute) =>
        ask(absolute).then(
          () => true,
          (error: unknown) => !isMissing(error),
        ),
      ),
    );
    return there.includes(true);
  };
  return Object.assign(lookup, { appeared });
}

/** The lookups of one check of a command line. With `remember` false, every question reads the disk. */
export class PathReads {
  private readonly made: RememberingLookup<unknown>[] = [];
  /** Where a path really leads, shared by the whole check. */
  readonly realPath: PathLookup<string>;

  constructor(private readonly remember: boolean) {
    this.realPath = this.lookup((absolute) => realpath(absolute));
  }

  /** {@link pathLookup}; without memory, a path that does not exist is `undefined` like any other failure. */
  lookup<T>(ask: (absolute: string) => Promise<T>, whenMissing?: T): PathLookup<T> {
    if (!this.remember)
      return async (absolute) =>
        absolute.length > LONGEST_PATH ? undefined : ask(absolute).catch(() => undefined);
    const lookup = pathLookup(ask, whenMissing);
    this.made.push(lookup);
    return lookup;
  }

  /** `ask`, called once per path: the line's words often name the same few, and an answer can take many reads. */
  once(ask: PathLookup<string>): PathLookup<string> {
    if (!this.remember) return ask;
    const answers = new Map<string, Promise<string | undefined>>();
    return (absolute) => {
      const answer = answers.get(absolute) ?? ask(absolute);
      answers.set(absolute, answer);
      return answer;
    };
  }

  /** Whether a path that did not exist when the check read it is there now. */
  async appeared(): Promise<boolean> {
    return (await Promise.all(this.made.map((lookup) => lookup.appeared()))).includes(true);
  }
}

/**
 * `check`, reading each path once. Before a result that refuses nothing is used, the paths that did not exist are read once
 * more; if one is there now, the check is made again and reads the disk for every question.
 */
export async function checkReadingOnce<T>(
  check: (reads: PathReads) => Promise<T>,
  refuses: (result: T) => boolean = () => false,
): Promise<T> {
  const reads = new PathReads(true);
  const result = await check(reads);
  return refuses(result) || !(await reads.appeared()) ? result : check(new PathReads(false));
}

/** The bytes one system call takes for a path, its end included. */
const SYSTEM_PATH =
  process.platform === "win32" ? 32_767 : process.platform === "darwin" ? 1_024 : 4_096;

/**
 * Whether a path goes on below a directory that exists and is too long to look up, so that where it leads is not known.
 */
export async function cannotBeResolved(
  absolute: string,
  realPath: PathLookup<string>,
): Promise<boolean> {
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
