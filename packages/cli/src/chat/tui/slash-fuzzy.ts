/**
 * Fuzzy matching and recent-use ranking for the slash-command picker and its value pickers. Pure and
 * deterministic, so the ranking can be pinned by tests.
 *
 * MATCHING. A query matches a target when its characters appear in order, case-insensitively, and the
 * first character lands on a WORD START (the beginning, or right after `/ - _ . : space`, or where a
 * digit run begins). Anchoring is what keeps the matcher honest: `mdl` finds `/model`, `cr` finds
 * `/code-review`, `opus` finds `claude-opus-5`, but `el` does not drag in every name that happens to
 * contain an e followed by an l. A typo that drops letters out of order (`/hlep`) is not a match here; the
 * did-you-mean card owns typos.
 *
 * The best alignment is found by dynamic programming over (query index, target index) and scored the way
 * people read a highlight: characters on word starts and runs of consecutive characters score high, gaps
 * cost a little. The positions of the chosen alignment come back with the score so the renderer can
 * highlight exactly the characters that matched.
 *
 * RECENT USE. Ranking ties are broken by how recently and how often a command was run, read from the
 * composer's own input history (the lines the user sent, newest last). Nothing new is stored: the history
 * the composer already keeps is the record. An empty history ranks exactly as before.
 */

export interface FuzzyMatch {
  /** Higher is better. Only comparable between matches of the same query. */
  readonly score: number;
  /** Indices into the target of the characters that matched, ascending. */
  readonly positions: readonly number[];
}

const WORD_SEPARATORS = new Set(["/", "-", "_", ".", ":", " ", "@"]);

/** True when `index` starts a word of `target`: the start, after a separator, or where a digit run begins. */
export function isWordStart(target: string, index: number): boolean {
  if (index <= 0) {
    return true;
  }
  const previous = target[index - 1]!;
  if (WORD_SEPARATORS.has(previous)) {
    return true;
  }
  const current = target[index]!;
  return /\d/.test(current) && !/\d/.test(previous);
}

const SCORE_MATCH = 16;
const BONUS_WORD_START = 24;
const BONUS_FIRST_CHAR = 8;
const BONUS_CONSECUTIVE = 20;
const PENALTY_GAP_START = 6;
const PENALTY_GAP_EXTEND = 1;
const NO_SCORE = Number.NEGATIVE_INFINITY;

/**
 * The best anchored, in-order alignment of `query` inside `target` (case-insensitive), or `undefined` when
 * there is none. An empty query matches everything with no positions.
 */
export function fuzzyMatch(query: string, target: string): FuzzyMatch | undefined {
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  if (q.length === 0) {
    return { score: 0, positions: [] };
  }
  if (q.length > t.length) {
    return undefined;
  }
  const n = q.length;
  const m = t.length;
  // score[i][j]: best score with q[i] matched at t[j]; from[i][j]: the j of q[i-1] in that alignment.
  const score: number[][] = Array.from({ length: n }, () => new Array<number>(m).fill(NO_SCORE));
  const from: number[][] = Array.from({ length: n }, () => new Array<number>(m).fill(-1));
  const charScore = (j: number): number =>
    SCORE_MATCH +
    (isWordStart(target, j) ? BONUS_WORD_START : 0) +
    (j === 0 ? BONUS_FIRST_CHAR : 0);
  for (let j = 0; j < m; j += 1) {
    if (t[j] === q[0] && isWordStart(target, j)) {
      score[0]![j] = charScore(j);
    }
  }
  for (let i = 1; i < n; i += 1) {
    // Running best of score[i-1][k] - gap(k, j) over k < j - 1, updated as j advances.
    let bestGapped = NO_SCORE;
    let bestGappedFrom = -1;
    for (let j = i; j < m; j += 1) {
      const k = j - 2;
      if (k >= 0 && score[i - 1]![k]! !== NO_SCORE) {
        // Opening a gap at k costs PENALTY_GAP_START; each further skipped character costs PENALTY_GAP_EXTEND.
        const candidate = score[i - 1]![k]! - PENALTY_GAP_START;
        if (candidate > bestGapped) {
          bestGapped = candidate;
          bestGappedFrom = k;
        }
      }
      if (bestGapped !== NO_SCORE) {
        bestGapped -= PENALTY_GAP_EXTEND;
      }
      if (t[j] !== q[i]) {
        continue;
      }
      const adjacent = score[i - 1]![j - 1]!;
      const viaAdjacent = adjacent !== NO_SCORE ? adjacent + BONUS_CONSECUTIVE : NO_SCORE;
      const best = Math.max(viaAdjacent, bestGapped);
      if (best === NO_SCORE) {
        continue;
      }
      score[i]![j] = best + charScore(j);
      from[i]![j] = viaAdjacent >= bestGapped ? j - 1 : bestGappedFrom;
    }
  }
  let end = -1;
  let endScore = NO_SCORE;
  for (let j = n - 1; j < m; j += 1) {
    const value = score[n - 1]![j]!;
    if (value > endScore) {
      endScore = value;
      end = j;
    }
  }
  if (end < 0) {
    return undefined;
  }
  const positions = new Array<number>(n);
  let j = end;
  for (let i = n - 1; i >= 0; i -= 1) {
    positions[i] = j;
    j = from[i]![j]!;
  }
  // A shorter target wins a tie: `/mode` over `/models` for `mod`.
  return { score: endScore - (m - n) * 0.01, positions };
}

/** Positions `[offset, offset + length)` — the highlight of a plain prefix match. */
export function prefixPositions(length: number, offset = 0): readonly number[] {
  return Array.from({ length }, (_, index) => index + offset);
}

/**
 * Recent use of each slash command in `history` (oldest first, as the composer keeps it), keyed by the
 * lowercased first token. Each run adds weight that halves every {@link RECENCY_HALF_LIFE} slash
 * commands back, so the command used a moment ago outranks the one used ten times last week, and a
 * command used often stays near the top. Only the newest {@link RECENCY_WINDOW} lines are read.
 */
export const RECENCY_WINDOW = 400;
export const RECENCY_HALF_LIFE = 12;

export function slashRecency(history: readonly string[]): ReadonlyMap<string, number> {
  const weights = new Map<string, number>();
  let age = 0;
  const start = Math.max(0, history.length - RECENCY_WINDOW);
  for (let index = history.length - 1; index >= start; index -= 1) {
    const line = history[index]!.trimStart();
    if (!line.startsWith("/")) {
      continue;
    }
    const token = /^\/[^\s]+/.exec(line)?.[0]?.toLowerCase();
    if (token === undefined || token.length < 2) {
      continue;
    }
    weights.set(token, (weights.get(token) ?? 0) + 0.5 ** (age / RECENCY_HALF_LIFE));
    age += 1;
  }
  return weights;
}

/** The recent-use weight of a command: its own name or any alias, whichever was used more. */
export function recencyOf(
  recency: ReadonlyMap<string, number> | undefined,
  entry: { readonly name: string; readonly aliases?: readonly string[] },
): number {
  if (recency === undefined || recency.size === 0) {
    return 0;
  }
  let total = recency.get(entry.name.toLowerCase()) ?? 0;
  for (const alias of entry.aliases ?? []) {
    total += recency.get(alias.toLowerCase()) ?? 0;
  }
  return total;
}
