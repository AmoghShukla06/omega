import stringWidth from "string-width";

/**
 * The cells a character of a card is laid out with. Cards are written with the terminal's line wrap off, so text a
 * terminal draws wider than it was laid out is cut at the right edge, and a person would approve what they cannot see.
 * Terminals keep different width tables, so no table is right for all of them. A code point takes at most two cells
 * in every terminal: only printable ASCII and letters no terminal draws wide count as one, and everything else (marks,
 * symbols, emoji, flags, box drawing) as two. A cluster counts all its parts, because some terminals draw them apart.
 */
const LETTER = /^(?!\p{Script=Hangul})\p{L}$/u;

function codePointCells(character: string): 1 | 2 {
  const code = character.codePointAt(0)!;
  if (code >= 0x20 && code < 0x7f) return 1;
  return code <= 0xffff &&
    LETTER.test(character) &&
    stringWidth(character, { ambiguousIsNarrow: false }) === 1
    ? 1
    : 2;
}

/** The most cells any terminal gives `cluster`, one character as Ink splits text. */
export function mostCells(cluster: string): number {
  let cells = 0;
  for (const character of cluster) cells += codePointCells(character);
  return Math.max(1, cells);
}
