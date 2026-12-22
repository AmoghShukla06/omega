/**
 * Inline markdown tokenizer for the TUI: emphasis (`*`/`_` with CommonMark flanking rules), `~~strike~~`,
 * backslash escapes, N-backtick code spans and `[label](url)` links. Pure and string-only; the `Markdown`
 * component styles the spans, the table layout and the row estimate measure them.
 */

export interface InlineLink {
  readonly url: string;
}

/** A run of text with one style. A link span's `text` is its label. */
export interface InlineSpan {
  readonly text: string;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly strike?: boolean;
  readonly code?: boolean;
  readonly link?: InlineLink;
}

/** Link reference definitions (`[id]: url`), keyed by {@link normalizeLinkLabel}. */
export type LinkReferences = ReadonlyMap<string, string>;

type DelimChar = "*" | "_" | "~";

interface Styled {
  bold: number;
  italic: number;
  strike: number;
}

type Node = Styled &
  (
    | { readonly t: "text"; readonly text: string }
    | { readonly t: "code"; readonly text: string }
    | {
        readonly t: "link";
        readonly label: string;
        readonly url: string;
        readonly start: number;
        readonly end: number;
        readonly ref?: string;
      }
    | {
        readonly t: "delim";
        readonly ch: DelimChar;
        readonly orig: number;
        count: number;
        readonly canOpen: boolean;
        readonly canClose: boolean;
      }
  );

const ASCII_PUNCT_RE = /[!-/:-@[-`{-~]/;
const PUNCT_RE = /[\p{P}\p{S}]/u;
const SPACE_RE = /\s/u;

const isSpace = (c: string | undefined): boolean => c === undefined || SPACE_RE.test(c);
const isPunct = (c: string | undefined): boolean => c !== undefined && PUNCT_RE.test(c);

/** Normalize a link label for reference matching: escapes dropped, whitespace collapsed, case-folded. */
export function normalizeLinkLabel(label: string): string {
  return label
    .replace(/\\([!-/:-@[-`{-~])/g, "$1")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/** Index of the first unescaped `]` closing a label opened at `open`, or -1 (nested `[` fails). */
function labelEnd(text: string, open: number): number {
  for (let j = open + 1; j < text.length; j += 1) {
    const c = text[j];
    if (c === "\\") {
      j += 1;
      continue;
    }
    if (c === "[") return -1;
    if (c === "]") return j;
  }
  return -1;
}

function tryLink(
  text: string,
  i: number,
  refs: LinkReferences | undefined,
): { node: Node; next: number } | null {
  const close = labelEnd(text, i);
  if (close < 0) return null;
  const rawLabel = text.slice(i + 1, close);
  if (rawLabel.trim().length === 0) return null;
  const label = paintedInlineText(rawLabel);
  const base = { bold: 0, italic: 0, strike: 0 };
  if (text[close + 1] === "(") {
    const end = text.indexOf(")", close + 2);
    const url = end < 0 ? "" : text.slice(close + 2, end).trim();
    if (url.length > 0)
      return { node: { ...base, t: "link", label, url, start: i, end: end + 1 }, next: end + 1 };
  }
  if (refs === undefined || refs.size === 0) return null;
  if (text[close + 1] === "[") {
    const refClose = labelEnd(text, close + 1);
    if (refClose >= 0) {
      const id = text.slice(close + 2, refClose);
      const key = normalizeLinkLabel(id.trim().length > 0 ? id : rawLabel);
      const url = refs.get(key);
      if (url !== undefined)
        return {
          node: { ...base, t: "link", label, url, start: i, end: refClose + 1, ref: key },
          next: refClose + 1,
        };
      return null;
    }
  }
  const key = normalizeLinkLabel(rawLabel);
  const url = refs.get(key);
  if (url !== undefined)
    return {
      node: { ...base, t: "link", label, url, start: i, end: close + 1, ref: key },
      next: close + 1,
    };
  return null;
}

/** Split `text` into text/code/link/delimiter nodes. */
function scan(text: string, refs: LinkReferences | undefined): Node[] {
  const nodes: Node[] = [];
  let buf = "";
  const flush = (): void => {
    if (buf.length > 0) nodes.push({ t: "text", text: buf, bold: 0, italic: 0, strike: 0 });
    buf = "";
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "\\" && i + 1 < text.length && ASCII_PUNCT_RE.test(text[i + 1]!)) {
      buf += text[i + 1];
      i += 2;
      continue;
    }
    if (c === "`") {
      let n = 1;
      while (text[i + n] === "`") n += 1;
      let j = i + n;
      let close = -1;
      while (j < text.length) {
        if (text[j] !== "`") {
          j += 1;
          continue;
        }
        let m = 1;
        while (text[j + m] === "`") m += 1;
        if (m === n) {
          close = j;
          break;
        }
        j += m;
      }
      if (close < 0) {
        buf += text.slice(i, i + n);
        i += n;
        continue;
      }
      let code = text.slice(i + n, close);
      if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim().length > 0)
        code = code.slice(1, -1);
      flush();
      nodes.push({ t: "code", text: code, bold: 0, italic: 0, strike: 0 });
      i = close + n;
      continue;
    }
    if (c === "[") {
      const link = tryLink(text, i, refs);
      if (link !== null) {
        flush();
        nodes.push(link.node);
        i = link.next;
        continue;
      }
      buf += c;
      i += 1;
      continue;
    }
    if (c === "*" || c === "_" || c === "~") {
      let n = 1;
      while (text[i + n] === c) n += 1;
      if (c === "~" && n !== 2) {
        buf += text.slice(i, i + n);
        i += n;
        continue;
      }
      const prev = text[i - 1];
      const next = text[i + n];
      const left = !isSpace(next) && (!isPunct(next) || isSpace(prev) || isPunct(prev));
      const right = !isSpace(prev) && (!isPunct(prev) || isSpace(next) || isPunct(next));
      const canOpen = c === "_" ? left && (!right || isPunct(prev)) : left;
      const canClose = c === "_" ? right && (!left || isPunct(next)) : right;
      flush();
      nodes.push({
        t: "delim",
        ch: c,
        orig: n,
        count: n,
        canOpen,
        canClose,
        bold: 0,
        italic: 0,
        strike: 0,
      });
      i += n;
      continue;
    }
    buf += c;
    i += 1;
  }
  flush();
  return nodes;
}

/** CommonMark "process emphasis": match closers to openers and style the nodes between them. */
function processEmphasis(nodes: Node[]): void {
  const stack: number[] = [];
  for (let k = 0; k < nodes.length; k += 1) if (nodes[k]!.t === "delim") stack.push(k);
  const bottom = new Map<string, number>();
  let s = 0;
  while (s < stack.length) {
    const closer = nodes[stack[s]!]!;
    if (closer.t !== "delim" || !closer.canClose) {
      s += 1;
      continue;
    }
    const key = `${closer.ch}${closer.canOpen ? 1 : 0}${closer.orig % 3}`;
    // Openers at or below this node index already failed for a closer of this kind.
    const floor = bottom.get(key) ?? -1;
    let o = s - 1;
    for (; o >= 0 && stack[o]! > floor; o -= 1) {
      const opener = nodes[stack[o]!]!;
      if (opener.t !== "delim" || opener.ch !== closer.ch || !opener.canOpen) continue;
      if (
        closer.ch === "~"
          ? opener.orig !== closer.orig
          : (opener.canClose || closer.canOpen) &&
            (opener.orig + closer.orig) % 3 === 0 &&
            !(opener.orig % 3 === 0 && closer.orig % 3 === 0)
      )
        continue;
      break;
    }
    if (o < 0 || stack[o]! <= floor) {
      bottom.set(key, stack[s]! - 1);
      if (!closer.canOpen) stack.splice(s, 1);
      else s += 1;
      continue;
    }
    const opener = nodes[stack[o]!]! as Extract<Node, { t: "delim" }>;
    const use = closer.ch === "~" ? 2 : opener.count >= 2 && closer.count >= 2 ? 2 : 1;
    for (let k = stack[o]! + 1; k < stack[s]!; k += 1) {
      const n = nodes[k]!;
      if (closer.ch === "~") n.strike += 1;
      else if (use === 2) n.bold += 1;
      else n.italic += 1;
    }
    opener.count -= use;
    closer.count -= use;
    // Delimiters between the pair can no longer match.
    stack.splice(o + 1, s - o - 1);
    s = o + 1;
    if (opener.count === 0) {
      stack.splice(o, 1);
      s -= 1;
    }
    if (closer.count === 0) stack.splice(s, 1);
  }
}

function sameStyle(a: InlineSpan, b: InlineSpan): boolean {
  return (
    !a.link &&
    !b.link &&
    !a.code &&
    !b.code &&
    !!a.bold === !!b.bold &&
    !!a.italic === !!b.italic &&
    !!a.strike === !!b.strike
  );
}

/** Parse one line of inline markdown into styled spans (adjacent spans of the same style merged). */
export function parseInline(text: string): InlineSpan[] {
  const nodes = scan(text, undefined);
  processEmphasis(nodes);
  const spans: InlineSpan[] = [];
  for (const n of nodes) {
    const style = {
      ...(n.bold > 0 ? { bold: true } : {}),
      ...(n.italic > 0 ? { italic: true } : {}),
      ...(n.strike > 0 ? { strike: true } : {}),
    };
    let span: InlineSpan;
    if (n.t === "text") span = { text: n.text, ...style };
    else if (n.t === "code") span = { text: n.text, ...style, code: true };
    else if (n.t === "link") span = { text: n.label, ...style, link: { url: n.url } };
    else if (n.count > 0) span = { text: n.ch.repeat(n.count), ...style };
    else continue;
    const last = spans[spans.length - 1];
    if (last !== undefined && sameStyle(last, span))
      spans[spans.length - 1] = { ...last, text: last.text + span.text };
    else spans.push(span);
  }
  return spans;
}

/** What one span paints: a link shows `label (url)` unless the URL is the label. */
export function paintedSpanText(span: InlineSpan): string {
  if (span.link === undefined || span.link.url === span.text) return span.text;
  return `${span.text} (${span.link.url})`;
}

/** The text a line paints once its markers are dropped (used for widths and row counts). */
export function paintedInlineText(text: string): string {
  return parseInline(text).map(paintedSpanText).join("");
}

const TEXT_ESCAPE_RE = /[\\*_~`[\]$]/g;

function encodeCode(code: string): string {
  let longest = 0;
  for (const m of code.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  const fence = "`".repeat(longest + 1);
  const pad =
    code.startsWith("`") ||
    code.endsWith("`") ||
    (code.startsWith(" ") && code.endsWith(" ") && code.trim().length > 0)
      ? " "
      : "";
  return `${fence}${pad}${code}${pad}${fence}`;
}

type Marker = "~~" | "**" | "*";

function markersOf(span: InlineSpan): Marker[] {
  return [
    ...(span.strike ? ["~~" as const] : []),
    ...(span.bold ? ["**" as const] : []),
    ...(span.italic ? ["*" as const] : []),
  ];
}

/**
 * Serialize spans back to inline markdown that {@link parseInline} reads as the same spans. Literal
 * markers are escaped; whitespace at a style edge is kept outside the markers so they still flank.
 */
export function encodeInline(spans: readonly InlineSpan[]): string {
  let out = "";
  let ws = "";
  const open: Marker[] = [];
  for (const span of spans) {
    const target = markersOf(span);
    let keep = 0;
    while (keep < open.length && target.includes(open[keep]!)) keep += 1;
    const atomic = span.code === true || span.link !== undefined;
    const lead = atomic ? "" : (/^\s*/.exec(span.text)?.[0] ?? "");
    const core = atomic ? span.text : span.text.trim();
    if (!atomic && core.length === 0) {
      ws += span.text;
      continue;
    }
    while (open.length > keep) out += open.pop();
    out += ws + lead;
    ws = "";
    for (const m of target)
      if (!open.includes(m)) {
        out += m;
        open.push(m);
      }
    if (span.code) out += encodeCode(span.text);
    else if (span.link !== undefined)
      out += `[${span.text.replace(TEXT_ESCAPE_RE, "\\$&")}](${span.link.url})`;
    else {
      out += core.replace(TEXT_ESCAPE_RE, "\\$&");
      ws = span.text.slice(lead.length + core.length);
    }
  }
  while (open.length > 0) out += open.pop();
  return out + ws;
}

/**
 * Rewrite reference links (`[text][id]`, `[text][]`, `[id]`) whose id is defined in `refs` into inline
 * `[text](url)` links. Code spans and unresolved brackets are left untouched. Ids used are added to `used`.
 */
export function inlineReferenceLinks(
  text: string,
  refs: LinkReferences,
  used?: Set<string>,
): string {
  if (refs.size === 0 || !text.includes("[")) return text;
  let out = "";
  let last = 0;
  for (const n of scan(text, refs)) {
    if (n.t !== "link" || n.ref === undefined) continue;
    used?.add(n.ref);
    const label = text.slice(n.start + 1, labelEnd(text, n.start));
    const url = regExpReplace(n.url, /[\s)]/g, (c) => (c === ")" ? "%29" : "%20"));
    out += `${text.slice(last, n.start)}[${label}](${url})`;
    last = n.end;
  }
  return last === 0 ? text : out + text.slice(last);
}

// Imported last (imports are hoisted) so the lines above keep the numbers the docs cite.
import { regExpReplace } from "../../own-fields.js";
