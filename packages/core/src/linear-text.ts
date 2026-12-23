/**
 * Reading text in one pass (internal; not exported by the package).
 *
 * Each function gives exactly what the regular expression in its comment gives, and reads the text once: it looks for each
 * closer once. A search that found none is not made again, and one that found a closer beyond the current position is
 * reused.
 */

/** The next index of `needle` at or after a position, for positions that only move forward: `-1` is remembered. */
export function forwardSearch(text: string, needle: string): (from: number) => number {
  let found = -2;
  return (from) => {
    if (found === -2 || (found !== -1 && found < from)) found = text.indexOf(needle, from);
    return found;
  };
}

/** The next match of a global, fixed-width `pattern` at or after a position that only moves forward, or `null`. */
function forwardMatch(
  text: string,
  pattern: RegExp,
): (from: number) => { readonly index: number; readonly end: number } | null {
  let found: { index: number; end: number } | null | undefined;
  return (from) => {
    if (found === undefined || (found !== null && found.index < from)) {
      pattern.lastIndex = from;
      const match = pattern.exec(text);
      found = match === null ? null : { index: match.index, end: match.index + match[0].length };
    }
    return found;
  };
}

/** `text.replace(/<[^>]*>/g, replacement)`, or with `<[^>]+>` when `keepEmpty` leaves `<>` as it is. */
export function replaceTags(text: string, replacement: string, keepEmpty = false): string {
  return replaceSpans(text, "<", ">", replacement, keepEmpty ? 1 : 0);
}

/** `text` with each `open`, any characters (at least `minimum`) and the first `close` after them replaced. */
export function replaceSpans(
  text: string,
  open: string,
  close: string,
  replacement: string,
  minimum = 0,
): string {
  const nextClose = forwardSearch(text, close);
  let out = "";
  let kept = 0;
  for (let start = text.indexOf(open); start !== -1; ) {
    const inside = start + open.length;
    const end = nextClose(inside);
    if (end === -1) break;
    if (end < inside + minimum) {
      start = text.indexOf(open, start + 1);
      continue;
    }
    out += text.slice(kept, start) + replacement;
    kept = end + close.length;
    start = text.indexOf(open, kept);
  }
  return kept === 0 ? text : out + text.slice(kept);
}

/**
 * `text.replace(/<(a|b)\b[^>]*>[\s\S]*?<\/\1>/gi, replacement)` for the element `names` (ASCII letters only): each
 * element with its content, up to the first closing tag of its own name.
 */
export function replaceElements(
  text: string,
  names: readonly string[],
  replacement: string,
): string {
  const openers = new RegExp(`<(${names.join("|")})\\b`, "gi");
  const closers = new Map(
    names.map((name) => [name.toLowerCase(), forwardMatch(text, new RegExp(`</${name}>`, "gi"))]),
  );
  const nextTagEnd = forwardSearch(text, ">");
  let out = "";
  let kept = 0;
  for (let opener = openers.exec(text); opener !== null; opener = openers.exec(text)) {
    const tagEnd = nextTagEnd(openers.lastIndex);
    if (tagEnd === -1) break;
    const close = closers.get(opener[1]!.toLowerCase())!(tagEnd + 1);
    if (close === null) continue;
    out += text.slice(kept, opener.index) + replacement;
    kept = close.end;
    openers.lastIndex = kept;
  }
  return kept === 0 ? text : out + text.slice(kept);
}

/** The content of the first `name` element: group 1 of `/<name[^>]*>([\s\S]*?)<\/name>/i` (ASCII letters and digits only). */
export function firstElementContent(text: string, name: string): string | undefined {
  // The first opener decides: a later one has its tag end and its closing tag after the first one's.
  const opener = new RegExp(`<${name}`, "i").exec(text);
  if (opener === null) return undefined;
  const tagEnd = text.indexOf(">", opener.index + opener[0].length);
  if (tagEnd === -1) return undefined;
  const close = forwardMatch(text, new RegExp(`</${name}>`, "gi"))(tagEnd + 1);
  return close === null ? undefined : text.slice(tagEnd + 1, close.index);
}
