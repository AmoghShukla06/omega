/**
 * Private-key blocks inside a text (internal; not exported by the package).
 *
 * A block runs from a BEGIN line to the first END line after it. No block ends after the last END line of the text, so
 * only the part up to there is searched for blocks and the rest is kept as it is.
 */
import { regExpExec, regExpReplace } from "./own-fields.js";

/** One whole block. */
export const PRIVATE_KEY_BLOCK =
  /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z ]+ )?PRIVATE KEY-----/;

const LABEL = "PRIVATE KEY-----";
/** What stands between the dashes of an END line and its label. */
const END_WORDS = /^END (?:[A-Z ]+ )?$/;

/** Where the last END line of `text` ends, or 0 without one. Two lines may share their dashes; both count. */
function lastEndLine(text: string): number {
  for (
    let at = text.lastIndexOf(LABEL);
    at !== -1;
    at = at === 0 ? -1 : text.lastIndexOf(LABEL, at - 1)
  ) {
    let start = at;
    while (start > 0 && isLabelCharacter(text.charCodeAt(start - 1))) start -= 1;
    if (
      text.startsWith("-----", start - 5) &&
      start >= 5 &&
      regExpExec(END_WORDS, text.slice(start, at)) !== null
    )
      return at + LABEL.length;
  }
  return 0;
}

/** A capital letter or a space. */
function isLabelCharacter(code: number): boolean {
  return code === 32 || (code >= 65 && code <= 90);
}

/** The part of `text` that can hold a block for `pattern`: all of it for any pattern other than the block's. */
export function searchedPart(text: string, pattern: RegExp): string {
  return pattern.source === PRIVATE_KEY_BLOCK.source ? text.slice(0, lastEndLine(text)) : text;
}

/** `text.replace(pattern, replacement)`, with a block looked for only where one can be. */
export function replaceSecretShape(
  text: string,
  pattern: RegExp,
  replacement: string | ((match: string) => string),
): string {
  const part = searchedPart(text, pattern);
  if (part.length === 0) return text;
  return regExpReplace(part, pattern, replacement) + text.slice(part.length);
}
