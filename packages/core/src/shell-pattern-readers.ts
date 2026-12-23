/**
 * Two questions the command approval asks of a line's raw text, each answered in time linear in the line and exactly
 * as the regular expression in its comment answers it (internal; not exported by the package). A command comes from a
 * model, so its length is not a person's to keep short.
 */

const SINGLE_QUOTE = 39,
  DOUBLE_QUOTE = 34,
  BACKSLASH = 92,
  OPEN = 40,
  CLOSE = 41;
/** The characters `.` does not match in a regular expression. */
const isLineEnd = (code: number): boolean =>
  code === 10 || code === 13 || code === 0x2028 || code === 0x2029;

/**
 * `line.replace(/[?*+@!]\((?:'[^']*'|"(?:[^"\\]|\\.)*"|\\.|[^()'"\\])*\)/g, "*")`: each extglob group that holds no
 * group of its own, as `*`.
 *
 * What follows a position inside a group depends only on the position and on whether it stands in double quotes, so a
 * position whose reading did not end in a group is remembered, and no later group reads past it again.
 */
export function replaceInnermostExtglobs(line: string): string {
  const BARE = 1,
    QUOTED = 2;
  let failed: Uint8Array | undefined;
  const visited: number[] = [];
  /** The index just past the group whose content starts at `start`, or `-1`. */
  const groupEnd = (start: number): number => {
    visited.length = 0;
    let state = BARE;
    for (let at = start; at < line.length; ) {
      if (failed !== undefined && (failed[at]! & state) !== 0) return -1;
      const code = line.charCodeAt(at);
      if (state === BARE) {
        if (code === CLOSE) return at + 1;
        if (code === OPEN) return -1;
      }
      visited.push(at * 4 + state);
      if (code === BACKSLASH) {
        if (at + 1 >= line.length || isLineEnd(line.charCodeAt(at + 1))) return -1;
        at += 2;
      } else if (code === DOUBLE_QUOTE) {
        state = state === BARE ? QUOTED : BARE;
        at += 1;
      } else if (code === SINGLE_QUOTE && state === BARE) {
        const close = line.indexOf("'", at + 1);
        if (close === -1) return -1;
        at = close + 1;
      } else at += 1;
    }
    return -1;
  };
  let out = "";
  let kept = 0;
  for (let open = line.indexOf("("); open !== -1; ) {
    const start = open - 1;
    const end = start >= kept && "?*+@!".includes(line[start]!) ? groupEnd(open + 1) : 0;
    if (end > 0) {
      out += `${line.slice(kept, start)}*`;
      kept = end;
    } else if (end === -1) {
      failed ??= new Uint8Array(line.length);
      for (const seen of visited) failed[seen >> 2]! |= seen & 3;
    }
    open = line.indexOf("(", Math.max(open + 1, kept));
  }
  return kept === 0 ? line : out + line.slice(kept);
}

/** What may follow `deploy` in a change: not a read-only subcommand. */
const DEPLOY_CHANGE =
  /deploy\b(?!\s+(?:status|list|logs|revisions|metrics|events|run-history|sbom|vulnerabilities|open|build|bundle|dockerfile|frameworks)\b)(?!\s+env\s+list\b)(?!\s+target\s+(?:list|show|current)\b)(?!\s+alerts\s+(?:list|targets)\b)/iy;

/** Whether a word ends in a launcher: `omega`, `omega.mjs`, `omega@latest`, `index.js`. */
function endsInLauncher(word: string): boolean {
  if (/\b(?:omega(?:\.[cm]?js)?|index\.[cm]?[jt]s)$/i.test(word)) return true;
  // A version runs from its `@` to the end of the word, and holds no `/`.
  return /\bomega@/i.test(word.slice(word.lastIndexOf("/") + 1));
}

/**
 * Whether the text spells a deployment change: a launcher, then flags, then `deploy` with no read-only subcommand. The
 * same as testing it against
 * `(?:\bomega(?:@[^\s/]*)?(?:\.[cm]?js)?|\bindex\.[cm]?[jt]s)(?:\s+(?:--env-file(?:-if-exists)?\s+(?!-|deploy\b)\S+|-\S*))*\s+`
 * and then {@link DEPLOY_CHANGE}. The words after a launcher are read the same way whichever launcher they follow, so
 * each is read once.
 */
export function spellsDeploymentChange(text: string): boolean {
  const words = /\S+/g;
  const next = (): { word: string; index: number } | undefined => {
    const match = words.exec(text);
    return match === null ? undefined : { word: match[0], index: match.index };
  };
  let afterLauncher = false;
  for (let current = next(); current !== undefined; current = next()) {
    const { word, index } = current;
    if (afterLauncher) {
      DEPLOY_CHANGE.lastIndex = index;
      if (DEPLOY_CHANGE.test(text)) return true;
      if (!word.startsWith("-")) afterLauncher = false;
      else if (/^--env-file(?:-if-exists)?$/i.test(word)) {
        const value = next();
        if (value === undefined) return false;
        // The flag's value is a word of its own, unless it is another flag or `deploy`.
        if (value.word.startsWith("-") || /^deploy\b/i.test(value.word))
          words.lastIndex = value.index;
        continue;
      }
    }
    if (endsInLauncher(word)) afterLauncher = true;
  }
  return false;
}
