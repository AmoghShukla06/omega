/**
 * The result links and snippets of a DuckDuckGo HTML results page, read in time linear in the page (internal; not
 * exported by the package). Each reader finds exactly what the regular expression in its comment finds, in order.
 */
import { forwardSearch } from "./linear-text.js";

/** A result link: its `href` value and the markup between its opening tag and `</a>`. */
export interface ResultLink {
  readonly href: string;
  readonly markup: string;
}

/** An attribute's value: `start` just past its opening quote, `end` at its closing quote. */
interface Value {
  readonly start: number;
  readonly end: number;
}

/** Each `name="value"` in the page, in order; a value ends at the next quote, and may hold `>`. */
function* attributeValues(html: string, name: string): Generator<Value, void> {
  const openings = new RegExp(`${name}="`, "gi");
  for (let match = openings.exec(html); match !== null; match = openings.exec(html)) {
    const start = openings.lastIndex;
    const end = html.indexOf('"', start);
    if (end === -1) return;
    yield { start, end };
  }
}

/** The index of the last item whose `start` is at most `limit`, or `-1`; the items are in order. */
function lastStartingBy(items: readonly { readonly start: number }[], limit: number): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (items[middle]!.start <= limit) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

/**
 * The matches of
 * `/<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi`, as its two groups.
 * That expression takes the last `class` of the tag that leads to a match, then the last `href` after it that does.
 */
export function* resultLinks(html: string): Generator<ResultLink, void> {
  const classes: (Value & { readonly tagEnd: number })[] = [];
  const classTagEnd = forwardSearch(html, ">");
  for (const value of attributeValues(html, "class")) {
    if (!/\bresult__a\b/i.test(html.slice(value.start, value.end))) continue;
    const tagEnd = classTagEnd(value.end + 1);
    if (tagEnd === -1) break;
    classes.push({ ...value, tagEnd });
  }
  if (classes.length === 0) return;

  const links: (Value & { readonly contentStart: number; readonly close: number })[] = [];
  const linkTagEnd = forwardSearch(html, ">");
  const closers = /<\/a>/gi;
  let close = closers.exec(html);
  for (const value of attributeValues(html, "href")) {
    if (value.end === value.start) continue;
    const tagEnd = linkTagEnd(value.end + 1);
    if (tagEnd === -1) break;
    while (close !== null && close.index <= tagEnd) close = closers.exec(html);
    if (close === null) break;
    links.push({ ...value, contentStart: tagEnd + 1, close: close.index });
  }

  const nextTagEnd = forwardSearch(html, ">");
  const openers = /<a\b/gi;
  for (let opener = openers.exec(html); opener !== null; opener = openers.exec(html)) {
    const tagEnd = nextTagEnd(openers.lastIndex);
    if (tagEnd === -1) return;
    const firstClass = openers.lastIndex + 'class="'.length;
    let link: (typeof links)[number] | undefined;
    for (let at = lastStartingBy(classes, tagEnd); link === undefined && at >= 0; at -= 1) {
      const value = classes[at]!;
      if (value.start < firstClass) break;
      const candidate = links[lastStartingBy(links, value.tagEnd)];
      if (candidate !== undefined && candidate.start > value.end + 'href="'.length)
        link = candidate;
    }
    if (link !== undefined)
      yield {
        href: html.slice(link.start, link.end),
        markup: html.slice(link.contentStart, link.close),
      };
    // An opener inside a tag that held no match sees only the rest of that tag, so it holds none either.
    openers.lastIndex = link === undefined ? tagEnd : link.close + "</a>".length;
  }
}

/** Group 1 of each match of `/class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/a>/gi`. */
export function* resultSnippets(html: string): Generator<string, void> {
  const nextTagEnd = forwardSearch(html, ">");
  const closers = /<\/a>/gi;
  let close = closers.exec(html);
  let from = 0;
  for (const value of attributeValues(html, "class")) {
    if (
      value.start - 'class="'.length < from ||
      !/\bresult__snippet\b/i.test(html.slice(value.start, value.end))
    )
      continue;
    const tagEnd = nextTagEnd(value.end + 1);
    if (tagEnd === -1) return;
    while (close !== null && close.index <= tagEnd) close = closers.exec(html);
    if (close === null) return;
    yield html.slice(tagEnd + 1, close.index);
    from = close.index + "</a>".length;
  }
}
