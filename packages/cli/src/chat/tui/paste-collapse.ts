/**
 * W1-13 — paste collapse: the pure logic behind the composer's atomic paste tokens.
 *
 * A big paste (≥{@link PASTE_COLLAPSE_MIN_LINES} lines or ≥{@link PASTE_COLLAPSE_MIN_CHARS} chars)
 * does not dump into the draft; it renders as ONE token — `[pasted 300 lines — sent in full]` —
 * that the cursor steps over and backspace removes whole. The real payload rides in a
 * {@link CollapsedPaste} ledger owned by App; at submit {@link expandPastePlaceholders} swaps each
 * token back to its payload, so the copy stays TRUE: the model receives the paste in full — only
 * the DRAFT shows the short token.
 *
 * Tokens live as plain text inside the draft string (the composer stays a controlled string), so
 * every helper here is pattern-based and pure: qualification, span discovery, atomic cursor and
 * backspace steps, render segmentation, and submit-time expansion.
 */

/** A collapsed paste: the token shown in the draft and the payload it stands for. */
export interface CollapsedPaste {
  readonly placeholder: string;
  readonly payload: string;
}

/** A paste with at least this many lines collapses. */
export const PASTE_COLLAPSE_MIN_LINES = 8;
/** A paste with at least this many characters collapses (catches huge single-line pastes). */
export const PASTE_COLLAPSE_MIN_CHARS = 600;

/** The exact token shape (incl. the optional `#n` same-size disambiguator). */
const TOKEN_RE = /\[pasted \d+ (?:lines|chars)(?: #\d+)? — sent in full\]/g;

// Pasted text is expanded only after the composer has rendered its short token. Protect its @ signs
// while the controller resolves explicit mentions so a hidden paste cannot silently attach a file.
const PASTED_PROTECTION_START = "\u0000\u0002";
const PASTED_PROTECTION_END = "\u0000\u0003";

function protectPastedPayload(payload: string): string {
  // URI encoding keeps the control delimiters and @ signs out of the mention resolver, while
  // preserving arbitrary pasted Unicode and newlines through the short-lived controller hop.
  return `${PASTED_PROTECTION_START}${encodeURIComponent(payload)}${PASTED_PROTECTION_END}`;
}

/** Restore the original text after @-mention resolution has skipped protected paste payloads. */
export function restorePastedMentionProtection(text: string): string {
  let out = "";
  let at = 0;
  while (at < text.length) {
    const start = text.indexOf(PASTED_PROTECTION_START, at);
    if (start < 0) {
      return out + text.slice(at);
    }
    const contentStart = start + PASTED_PROTECTION_START.length;
    const end = text.indexOf(PASTED_PROTECTION_END, contentStart);
    if (end < 0) {
      return out + text.slice(at);
    }
    out += text.slice(at, start);
    let payload: string;
    try {
      payload = decodeURIComponent(text.slice(contentStart, end));
    } catch {
      return out + text.slice(at);
    }
    out += payload;
    at = end + PASTED_PROTECTION_END.length;
  }
  return out;
}

/** True when a paste is big enough to collapse instead of inserting verbatim. */
export function pasteQualifiesForCollapse(text: string): boolean {
  return text.length >= PASTE_COLLAPSE_MIN_CHARS || text.split("\n").length >= PASTE_COLLAPSE_MIN_LINES;
}

function tokenFor(label: string, seq: number): string {
  return seq <= 1 ? `[pasted ${label} — sent in full]` : `[pasted ${label} #${seq} — sent in full]`;
}

/**
 * Collapse a qualifying paste into its token, or `undefined` when it should insert verbatim.
 * The token is disambiguated against tokens already in `draft`: two same-size pastes must not
 * share a token string (expansion matches by it), so the second gets ` #2`, the third ` #3`, ….
 */
export function collapsePaste(payload: string, draft: string): CollapsedPaste | undefined {
  if (!pasteQualifiesForCollapse(payload)) {
    return undefined;
  }
  const lines = payload.split("\n").length;
  const label = lines >= 2 ? `${lines} lines` : `${payload.length} chars`;
  let seq = 1;
  while (draft.includes(tokenFor(label, seq))) {
    seq += 1;
  }
  return { placeholder: tokenFor(label, seq), payload };
}

/** One token occurrence in a draft: `[start, end)` character span + the exact token text. */
export interface PastePlaceholderSpan {
  readonly start: number;
  readonly end: number;
  readonly token: string;
}

/** All token spans in `value`, left to right. */
export function pastePlaceholderSpans(value: string): readonly PastePlaceholderSpan[] {
  const out: PastePlaceholderSpan[] = [];
  for (const m of value.matchAll(TOKEN_RE)) {
    const start = m.index ?? 0;
    out.push({ start, end: start + m[0].length, token: m[0] });
  }
  return out;
}

/** The token span the cursor sits just after or inside — backspace/← treat it as ONE unit. */
export function placeholderSpanBefore(value: string, cursor: number): PastePlaceholderSpan | undefined {
  return pastePlaceholderSpans(value).find((s) => s.start < cursor && cursor <= s.end);
}

/** The token span the cursor sits just before or inside — → steps over it as ONE unit. */
export function placeholderSpanAfter(value: string, cursor: number): PastePlaceholderSpan | undefined {
  return pastePlaceholderSpans(value).find((s) => s.start <= cursor && cursor < s.end);
}

/** One render run of composer text: either plain text or a whole paste token (tinted as one object). */
export interface PasteRenderSegment {
  readonly text: string;
  readonly isToken: boolean;
}

/** Split text into plain/token runs for rendering. Empty text → no segments. */
export function splitPastePlaceholders(text: string): readonly PasteRenderSegment[] {
  const out: PasteRenderSegment[] = [];
  let at = 0;
  for (const span of pastePlaceholderSpans(text)) {
    if (span.start > at) {
      out.push({ text: text.slice(at, span.start), isToken: false });
    }
    out.push({ text: span.token, isToken: true });
    at = span.end;
  }
  if (at < text.length) {
    out.push({ text: text.slice(at), isToken: false });
  }
  return out;
}

export interface PasteExpansion {
  readonly text: string;
  /** How many tokens were swapped for their recorded payloads. */
  readonly expanded: number;
}

export interface PasteExpansionOptions {
  /** Keep @ signs in pasted payloads out of the file-mention resolver until after it runs. */
  readonly protectPastedMentions?: boolean;
}

/**
 * Swap each token occurrence back to its recorded payload (submit-time). Occurrences match ledger
 * entries carrying the SAME token string; when the draft holds fewer occurrences than the ledger
 * recorded (the user deleted a token, cleared the line with ⌃U, then pasted again at the same
 * size) the LAST entries win — deletions kill older pastes, never newer ones. A token with no
 * ledger entry stays literal text (the user typed it by hand; inventing a payload would be a lie).
 */
export function expandPastePlaceholders(
  text: string,
  ledger: readonly CollapsedPaste[],
  options: PasteExpansionOptions = {},
): PasteExpansion {
  const spans = pastePlaceholderSpans(text);
  if (spans.length === 0) {
    return { text, expanded: 0 };
  }
  // Per token string: the draft's occurrences in order + the recorded payloads in paste order.
  const byToken = new Map<string, { spans: PastePlaceholderSpan[]; payloads: string[] }>();
  for (const span of spans) {
    const slot = byToken.get(span.token) ?? { spans: [], payloads: [] };
    slot.spans.push(span);
    byToken.set(span.token, slot);
  }
  for (const entry of ledger) {
    byToken.get(entry.placeholder)?.payloads.push(entry.payload);
  }
  const replacementByStart = new Map<number, string>();
  for (const slot of byToken.values()) {
    const n = Math.min(slot.spans.length, slot.payloads.length);
    const live = slot.payloads.slice(-n); // the newest n recorded pastes are the live ones
    for (let i = 0; i < n; i += 1) {
      replacementByStart.set(slot.spans[i]!.start, live[i]!);
    }
  }
  let out = "";
  let at = 0;
  let expanded = 0;
  for (const span of spans) {
    const payload = replacementByStart.get(span.start);
    const replacement = payload === undefined
      ? span.token
      : options.protectPastedMentions === true
        ? protectPastedPayload(payload)
        : payload;
    out += text.slice(at, span.start) + replacement;
    if (payload !== undefined) {
      expanded += 1;
    }
    at = span.end;
  }
  out += text.slice(at);
  return { text: out, expanded };
}
