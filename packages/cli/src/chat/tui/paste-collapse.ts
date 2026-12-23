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
 * `inUse` are the pastes whose tokens can still come back to the draft (sent lines ↑ recalls, text ⌃⇧Z
 * restores): a token one of them holds for another payload is taken as well.
 */
export function collapsePaste(payload: string, draft: string, inUse: readonly CollapsedPaste[] = []): CollapsedPaste | undefined {
  if (!pasteQualifiesForCollapse(payload)) {
    return undefined;
  }
  const lines = payload.split("\n").length;
  const label = lines >= 2 ? `${lines} lines` : `${payload.length} chars`;
  let seq = 1;
  const taken = (token: string): boolean => draft.includes(token)
    || inUse.some((paste) => paste.placeholder === token && paste.payload !== payload);
  while (taken(tokenFor(label, seq))) {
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

export interface PasteEdit {
  readonly text: string;
  readonly cursor: number;
}

/** Expand the paste token adjacent to the cursor into its recorded, editable payload. */
export function expandPasteAtCursor(
  text: string,
  cursor: number,
  ledger: readonly CollapsedPaste[],
): PasteEdit | undefined {
  const clampedCursor = Math.max(0, Math.min(text.length, cursor));
  const span = placeholderSpanBefore(text, clampedCursor) ?? placeholderSpanAfter(text, clampedCursor);
  if (span === undefined) {
    return undefined;
  }
  const entry = [...ledger].reverse().find((candidate) => candidate.placeholder === span.token);
  if (entry === undefined) {
    return undefined;
  }
  const nextText = text.slice(0, span.start) + entry.payload + text.slice(span.end);
  return {
    text: nextText,
    cursor: clampedCursor <= span.start ? span.start : span.start + entry.payload.length,
  };
}

/** Collapse an unchanged expanded paste payload when the cursor is inside that payload. */
export function collapsePasteAtCursor(
  text: string,
  cursor: number,
  ledger: readonly CollapsedPaste[],
): PasteEdit | undefined {
  const clampedCursor = Math.max(0, Math.min(text.length, cursor));
  for (let index = ledger.length - 1; index >= 0; index -= 1) {
    const entry = ledger[index]!;
    if (entry.payload.length === 0) {
      continue;
    }
    let from = 0;
    while (from <= text.length - entry.payload.length) {
      const start = text.indexOf(entry.payload, from);
      if (start < 0) {
        break;
      }
      const end = start + entry.payload.length;
      if (start <= clampedCursor && clampedCursor <= end) {
        return {
          text: text.slice(0, start) + entry.placeholder + text.slice(end),
          cursor: clampedCursor <= start ? start : start + entry.placeholder.length,
        };
      }
      from = start + 1;
    }
  }
  return undefined;
}

/**
 * Swap each token occurrence back to its recorded payload (submit-time). Occurrences match ledger
 * entries carrying the SAME token string; when the draft holds fewer occurrences than the ledger
 * recorded (the user deleted a token, cleared the line with ⌃U, then pasted again at the same
 * size) the LAST entries win — deletions kill older pastes, never newer ones. A token with no
 * ledger entry stays literal text (the user typed it by hand; inventing a payload would be a lie).
 */
export function expandPastePlaceholders(text: string, ledger: readonly CollapsedPaste[]): PasteExpansion {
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
    out += text.slice(at, span.start) + (payload ?? span.token);
    if (payload !== undefined) {
      expanded += 1;
    }
    at = span.end;
  }
  out += text.slice(at);
  return { text: out, expanded };
}

/** A message with every collapsed paste taken out of the way, and the way back. */
export interface TypedText {
  /** The message with each paste replaced by one opaque word: what the person typed around it. */
  readonly typed: string;
  /** Put the pasted text back into `typed`, or into text cut from it. */
  readonly restore: (text: string) => string;
}

/** Cannot occur in a message: the composer and the paste decoder both drop control characters. */
const PASTE_MARK = "\u0000";

/**
 * Set the collapsed pastes in `text` aside. A collapsed paste shows as one token, so nobody saw an `@path` or an
 * image path in it before sending: it is data, and only `typed` is read for attachments.
 */
export function typedTextOf(text: string, pasted: readonly string[]): TypedText {
  // A message is trimmed on its way here, so a paste at either end may have lost its outer blank space.
  const payloads = [...new Set(pasted.map((payload) => payload.trim()))]
    .filter((payload) => payload.length > 0)
    .sort((a, b) => b.length - a.length);
  let typed = text;
  const found: string[] = [];
  for (const payload of payloads) {
    if (!typed.includes(payload)) continue;
    typed = typed.split(payload).join(`${PASTE_MARK}${found.length}${PASTE_MARK}`);
    found.push(payload);
  }
  return {
    typed,
    restore: (cut) => found.reduceRight(
      (value, payload, index) => value.split(`${PASTE_MARK}${index}${PASTE_MARK}`).join(payload), cut)
  };
}
