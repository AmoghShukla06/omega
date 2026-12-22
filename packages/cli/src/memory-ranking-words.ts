/**
 * how a memory search names the ranking that ordered its results, in the user's terms. The store explains a
 * ranking as a strategy name (`focused`), how it was chosen (`auto` or `pinned`) and the cues that fired
 * (`temporal:how long ago`); those are the `--json` fields, and this module is the human line made from them, such as
 * `Ranked as a single-answer question (picked from the query's wording)`.
 */

/** The fields of a result's retrieval explanation (`MemoryRetrievalStrategyExplanation`) the line reads. */
export interface MemoryRankingExplanation {
  readonly strategy: string;
  readonly selection: string;
  readonly matched: readonly string[];
}

/** The question shape each named ranking serves. */
const QUESTION_SHAPES: Readonly<Record<string, string>> = {
  focused: "a single-answer question",
  entity: "a question about named things",
  relational: "a question about how things connect",
  temporal: "a question about when",
  aggregate: "a question over several items"
};

/** The question shape `strategy` ranks for, such as `a single-answer question`. */
export function memoryRankingShape(strategy: string): string {
  return Object.hasOwn(QUESTION_SHAPES, strategy) ? QUESTION_SHAPES[strategy]! : "a question";
}

/** A cue as the line prints it: the words after the `<strategy>:` prefix (`temporal:how long ago` reads `how long ago`). */
function cueWords(cue: string): string {
  const colon = cue.indexOf(":");
  return (colon === -1 ? cue : cue.slice(colon + 1)).trim();
}

/**
 * What chose the ranking: the query's wording (with the cues that fired, when any did) for an automatic choice, else
 * `pinnedBy` (such as `set by --strategy aggregate`).
 */
export function memoryRankingSource(law: MemoryRankingExplanation, pinnedBy: string): string {
  if (law.selection !== "auto") return pinnedBy;
  const cues = law.matched.map(cueWords).filter((cue) => cue.length > 0);
  return cues.length === 0 ? "picked from the query's wording" : `picked from the query's wording: ${[...new Set(cues)].join(", ")}`;
}

/**
 * The phrase for a ranking, such as `ranked as a single-answer question (picked from the query's wording)`. `pinnedBy`
 * says what set a pinned ranking.
 */
export function memoryRankingPhrase(law: MemoryRankingExplanation, pinnedBy: string): string {
  return `ranked as ${memoryRankingShape(law.strategy)} (${memoryRankingSource(law, pinnedBy)})`;
}

/** {@link memoryRankingPhrase} as a line of its own, such as `Ranked as a single-answer question (set by --strategy focused)`. */
export function memoryRankingLine(law: MemoryRankingExplanation, pinnedBy: string): string {
  const phrase = memoryRankingPhrase(law, pinnedBy);
  return `${phrase.charAt(0).toUpperCase()}${phrase.slice(1)}`;
}
