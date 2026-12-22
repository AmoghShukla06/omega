/**
 * Saving one session from several windows. Each window holds its own copy of the conversation, so a save applies what
 * this window changed since its last save to the rows on disk now: rows another window added stay, and a turn's question
 * and answer stay together.
 */

/** What one window knows of a saved transcript. Rows are compared as their JSON text. */
export interface TranscriptSync {
  /** This window's rows at its last save or load. */
  readonly mine: readonly string[];
  /** For each of `mine`, its index in `disk`; undefined once another window removed it. */
  readonly at: readonly (number | undefined)[];
  /** The rows on disk at that moment, as they read back. */
  readonly disk: readonly string[];
}

export interface TranscriptMerge {
  /** The rows to write: an index into the disk rows given, or into this window's rows. */
  readonly rows: readonly ({ readonly disk: number } | { readonly mine: number })[];
  /** Index in `rows` for each of this window's rows. */
  readonly at: readonly (number | undefined)[];
  /** Rows on disk that this window did not know before. */
  readonly foreign: readonly number[];
  /** Another window removed or rewrote rows this window still shows. */
  readonly rewrittenElsewhere: boolean;
}

export function mergeTranscript(
  sync: TranscriptSync,
  disk: readonly string[],
  mine: readonly string[],
  isUser: (diskIndex: number) => boolean,
): TranscriptMerge {
  const moved = alignRows(sync.disk, disk);
  const at = sync.at.map((index) => (index === undefined ? undefined : moved[index]));
  let kept = 0;
  while (kept < mine.length && kept < sync.mine.length && mine[kept] === sync.mine[kept]) kept += 1;
  const removed = new Set(at.slice(kept).filter((index) => index !== undefined));
  const last = kept > 0 ? at[kept - 1] : undefined;
  // New rows replace the ones this window dropped, or answer its open question; otherwise they go at the end.
  const insertAt =
    removed.size > 0
      ? Math.min(...removed)
      : last !== undefined && isUser(last)
        ? last + 1
        : disk.length;
  const rows: ({ readonly disk: number } | { readonly mine: number })[] = [];
  const newIndex: number[] = [];
  const mergedAt: (number | undefined)[] = [];
  for (let index = 0; index <= disk.length; index += 1) {
    if (index === insertAt) {
      for (let own = kept; own < mine.length; own += 1) {
        mergedAt[own] = rows.length;
        rows.push({ mine: own });
      }
    }
    if (index < disk.length && !removed.has(index)) {
      newIndex[index] = rows.length;
      rows.push({ disk: index });
    }
  }
  for (let own = 0; own < kept; own += 1)
    mergedAt[own] = at[own] === undefined ? undefined : newIndex[at[own]!];
  const known = new Set(moved.filter((index) => index !== undefined));
  return {
    rows,
    at: mergedAt,
    foreign: disk.flatMap((_, index) => (known.has(index) ? [] : [index])),
    rewrittenElsewhere: moved.includes(undefined),
  };
}

/** Largest table the row alignment fills; past it the rows between the common start and end count as rewritten. */
const MAX_ALIGN_CELLS = 4_000_000;

/** For each old row, where it is in `next` (longest common subsequence), or undefined when it is gone. */
function alignRows(old: readonly string[], next: readonly string[]): (number | undefined)[] {
  const out = new Array<number | undefined>(old.length).fill(undefined);
  let start = 0;
  while (start < old.length && start < next.length && old[start] === next[start]) {
    out[start] = start;
    start += 1;
  }
  let oldEnd = old.length;
  let nextEnd = next.length;
  while (oldEnd > start && nextEnd > start && old[oldEnd - 1] === next[nextEnd - 1]) {
    oldEnd -= 1;
    nextEnd -= 1;
    out[oldEnd] = nextEnd;
  }
  const height = oldEnd - start;
  const width = nextEnd - start;
  if (height === 0 || width === 0 || height * width > MAX_ALIGN_CELLS) return out;
  const stride = width + 1;
  const length = new Uint32Array((height + 1) * stride);
  for (let row = height - 1; row >= 0; row -= 1) {
    for (let column = width - 1; column >= 0; column -= 1) {
      length[row * stride + column] =
        old[start + row] === next[start + column]
          ? length[(row + 1) * stride + column + 1]! + 1
          : Math.max(length[(row + 1) * stride + column]!, length[row * stride + column + 1]!);
    }
  }
  for (let row = 0, column = 0; row < height && column < width; ) {
    if (old[start + row] === next[start + column]) {
      out[start + row] = start + column;
      row += 1;
      column += 1;
    } else if (length[(row + 1) * stride + column]! >= length[row * stride + column + 1]!) row += 1;
    else column += 1;
  }
  return out;
}
