/**
 * F16 — the row budget of the live (repainting) streaming region.
 *
 * Everything under the `<Static>` transcript is Ink's DYNAMIC region: every frame erases the rows the
 * previous frame painted (counted, not addressed) and paints again. Rows that scrolled off the top can
 * not be erased, so the region must stay SHORTER than the terminal. Once one frame reaches `rows`, Ink
 * switches to a clear-screen repaint whose line bookkeeping is one row off, and the next repaint climbs
 * one row too far and erases the last line of the transcript above it. Measured on a real PTY: the
 * final `Done.` of a 30-line code answer vanished at settle in ~100% of 30-row sessions and ~70% of
 * 40-row sessions — the open fence rendered in full, and the settled-lines clamp counted SOURCE lines
 * while the terminal counts WRAPPED rows.
 *
 * The streaming block is the only unbounded part of that region, so it gets a hard row budget and
 * this module is its arithmetic, pure so it is testable at any geometry:
 *  - {@link wrapTextRows} — the physical rows a `<Text wrap="wrap">` paints (a mirror of the
 *    `wrap-ansi(trim:false, hard:true)` call Ink makes, measured with the receipt cell-width rule);
 *  - {@link estimateMarkdownRows} — the rows `components/Markdown.tsx` paints for a body, block by block;
 *  - {@link fitLiveBody} — which tail of the settled prefix + the still-open block fits in N rows
 *    (the open block is the freshest text, so it keeps its tail first; a cut code block is re-opened);
 *  - {@link planLiveBlock} — how the block's own chrome (header, thinking, tool lane, cursor) and the
 *    body share the budget the App derives from what else is on screen.
 * On settle the component unmounts and the transcript renders the FULL message — nothing is lost.
 */
import { receiptCellWidth } from "./receipt-layout.js";
import { fenceBareJson, isThematicBreak, parseListItem, parseTableAt, renderTableLines, splitPictures, unwrapMarkdownFence } from "./markdown-format.js";
import { hasInlineMath, parseBlockMathAt, splitInlineMath } from "./math-format.js";

/** Terminal rows the live block may never go below: header + a body row + its note. */
export const MIN_LIVE_BLOCK_ROWS = 4;

/**
 * Rows the live block may take, given the terminal height and the rows everything else in the dynamic
 * region occupies. Ink appends a newline after the region (the cursor row), and one more row of slack
 * absorbs a single-row estimate error — so the region's own height tops out at `rows - 2`.
 */
export function liveBlockRowBudget(rows: number, chromeRows: number): number {
  return Math.max(MIN_LIVE_BLOCK_ROWS, Math.floor(rows) - 2 - Math.max(0, Math.floor(chromeRows)));
}

/**
 * The most rows the whole repainting region may take (the HARD cap, see live-region-cap.ts): Ink clears
 * the screen only once a frame reaches `rows`, so `rows - 1` is the real limit. The soft budget above
 * keeps one row of slack under it for estimate error; the hard cap only binds in the frames the soft
 * budget has not caught up with yet.
 */
export function liveRegionRowLimit(rows: number): number {
  return Math.max(1, Math.floor(rows) - 1);
}

/** One line wrapped like wrap-ansi's `exec` with `{ trim: false, hard: true }` (plain text, no ANSI). */
function wrapLine(line: string, columns: number): string[] {
  const rows: string[] = [""];
  let used = 0;
  const words = line.split(" ");
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? "";
    const length = receiptCellWidth(word);
    if (index !== 0) {
      if (used >= columns) {
        rows.push("");
        used = 0;
      }
      rows[rows.length - 1] += " ";
      used += 1;
    }
    if (length > columns) {
      // Hard mode: a word wider than the row is broken; it starts on a fresh row when that saves a break.
      const breaksHere = 1 + Math.floor((length - (columns - used) - 1) / columns);
      const breaksNext = Math.floor((length - 1) / columns);
      if (breaksNext < breaksHere) {
        rows.push("");
        used = 0;
      }
      const chars = [...word];
      for (let c = 0; c < chars.length; c += 1) {
        const ch = chars[c] ?? "";
        const w = receiptCellWidth(ch);
        if (used + w <= columns) rows[rows.length - 1] += ch;
        else {
          rows.push(ch);
          used = 0;
        }
        used += w;
        if (used === columns && c < chars.length - 1) {
          rows.push("");
          used = 0;
        }
      }
      continue;
    }
    if (used + length > columns && used > 0 && length > 0) {
      rows.push("");
      used = 0;
    }
    rows[rows.length - 1] += word;
    used += length;
  }
  return rows;
}

/** The physical rows Ink paints for `text` in a `<Text wrap="wrap">` that is `width` cells wide. */
export function wrapTextRows(text: string, width: number): string[] {
  const columns = Math.max(1, Math.floor(width));
  return text.split("\n").flatMap((line) => wrapLine(line, columns));
}

export function textRowCount(text: string, width: number): number {
  return wrapTextRows(text, width).length;
}

/**
 * The tail of `text` that fits in `maxRows` wrapped rows. `suffix` is painted after the text in the
 * same `<Text>` (the blinking cursor) — it is counted, then removed from the returned text. Each shown
 * row fits the width on its own, so joining them with newlines re-wraps to exactly those rows.
 */
export function tailWrappedRows(text: string, width: number, maxRows: number, suffix = ""): { readonly text: string; readonly hiddenRows: number } {
  const rows = wrapTextRows(text + suffix, width);
  const keep = Math.max(1, Math.floor(maxRows));
  if (rows.length <= keep) return { text, hiddenRows: 0 };
  let shown = rows.slice(-keep).join("\n");
  if (suffix.length > 0 && shown.endsWith(suffix)) shown = shown.slice(0, -suffix.length);
  return { text: shown, hiddenRows: rows.length - keep };
}

// ── Markdown row estimate: mirrors components/Markdown.tsx block for block ────────────────────────

const INLINE_RE = /\[([^\]]+)\]\(([^)]+)\)|`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*/g;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*)$/;
const QUOTE_RE = /^\s*>\s?(.*)$/;
const FENCE_RE = /^\s*(`{3,}|~{3,})(.*)$/;
const BOX_DRAWING_RE = /[─-▟]/u;

/** The text `renderInline` paints: emphasis/code markers dropped, a link shown as `label (url)`. */
function inlinePlain(text: string): string {
  return text.replace(INLINE_RE, (whole, label?: string, url?: string, code?: string, bold?: string, italic?: string) => {
    if (label !== undefined && url !== undefined) return url !== label ? `${label} (${url})` : label;
    return code ?? bold ?? italic ?? whole;
  });
}

/** The text `renderInlineMath` paints: inline `$…$` converted, prose spans through {@link inlinePlain}. */
function inlineMathPlain(text: string): string {
  if (!hasInlineMath(text)) return inlinePlain(text);
  return splitInlineMath(text).map((seg) => (seg.kind === "math" ? seg.value : inlinePlain(seg.value))).join("");
}

/** Rows a line paints: its prose wrapped to `width`, each picture on one row of its own. */
function lineRowCount(text: string, width: number, plain: (text: string) => string, prefix = ""): number {
  const segments = splitPictures(text, width);
  if (segments === undefined) return textRowCount(prefix + plain(text), width);
  return segments.reduce((sum, segment) => sum + (segment.kind === "picture" ? 1 : textRowCount(prefix + plain(segment.text), width)), 0);
}

/** A source line as plain text, each picture on a line of its own. */
function plainLine(text: string, width: number): string {
  return splitPictures(text, width)?.map((segment) => segment.kind === "picture" ? segment.text : inlineMathPlain(segment.text)).join("\n")
    ?? inlineMathPlain(text);
}

export interface MarkdownBlock {
  /** First source line (inclusive) and the line after the block. */
  readonly start: number;
  readonly end: number;
  /** Screen rows the block paints. */
  readonly rows: number;
  /** A fenced code block: rows = 2 borders + the language row + one row per body line (truncated). */
  readonly fence?: { readonly bodyStart: number; readonly bodyEnd: number; readonly closed: boolean; readonly langRows: number };
}

/** Split markdown source lines into the blocks `Markdown` renders, each with its painted row count. */
export function markdownBlocks(lines: readonly string[], width: number, columns: number): MarkdownBlock[] {
  const cols = Math.max(20, Math.floor(columns));
  const innerCodeWidth = Math.max(1, Math.max(24, cols - 2) - 4);
  const blocks: MarkdownBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const start = i;
    const fence = line.match(FENCE_RE);
    if (fence !== null) {
      const lang = (fence[2] ?? "").trim();
      const bodyStart = i + 1;
      i = bodyStart;
      while (i < lines.length && !FENCE_RE.test(lines[i] ?? "")) i += 1;
      const bodyEnd = i;
      const closed = i < lines.length;
      if (closed) i += 1;
      if (bodyEnd === bodyStart && lang.length === 0) {
        blocks.push({ start, end: i, rows: 0 }); // S21: a stray empty fence paints nothing
        continue;
      }
      const langRows = lang.length > 0 ? textRowCount(lang, innerCodeWidth) : 0;
      blocks.push({ start, end: i, rows: 2 + langRows + Math.max(1, bodyEnd - bodyStart), fence: { bodyStart, bodyEnd, closed, langRows } });
      continue;
    }
    if (BOX_DRAWING_RE.test(line)) {
      blocks.push({ start, end: i + 1, rows: 1 });
      i += 1;
      continue;
    }
    const math = parseBlockMathAt(lines, i);
    if (math !== null) {
      const rows = math.body.reduce((sum, ln) => sum + textRowCount(ln.length > 0 ? ln : " ", width - 2), 0);
      blocks.push({ start, end: math.next, rows });
      i = math.next;
      continue;
    }
    if (line.trim().length === 0) {
      blocks.push({ start, end: i + 1, rows: 1 });
      i += 1;
      continue;
    }
    const table = parseTableAt(lines, i);
    if (table !== null) {
      const laid = renderTableLines(table, cols).lines;
      const rows = laid.reduce((sum, ln) => sum + textRowCount(ln.segments.map((s) => s.text).join(""), width), 0);
      blocks.push({ start, end: table.next, rows });
      i = table.next;
      continue;
    }
    const heading = line.match(HEADING_RE);
    const quote = heading === null ? line.match(QUOTE_RE) : null;
    const item = heading === null && quote === null && !isThematicBreak(line) ? parseListItem(line) : null;
    let rows: number;
    if (heading !== null) rows = lineRowCount(heading[2] ?? "", width, inlineMathPlain);
    else if (quote !== null) rows = lineRowCount(quote[1] ?? "", width, inlineMathPlain, "│ ");
    else if (isThematicBreak(line)) rows = 1;
    else if (item !== null) rows = lineRowCount(item.text, width - item.indent - receiptCellWidth(item.marker), inlinePlain);
    else rows = lineRowCount(line, width, inlineMathPlain);
    blocks.push({ start, end: i + 1, rows });
    i += 1;
  }
  return blocks;
}

/** The source lines `Markdown` actually lays out for `text` (bare JSON fenced, a ```md wrapper unwrapped). */
function renderedSourceLines(text: string): string[] {
  return text.length > 0 ? unwrapMarkdownFence(fenceBareJson(text)).split("\n") : [];
}

/** Screen rows `<Markdown text={text} columns={columns} />` paints inside a `width`-cell box. */
export function estimateMarkdownRows(text: string, width: number, columns: number): number {
  return markdownBlocks(renderedSourceLines(text), width, columns).reduce((sum, b) => sum + b.rows, 0);
}

export interface LiveBodyInput {
  /** Settled markdown prefix (rendered through `Markdown`). */
  readonly stable: string;
  /** Lines of the still-open block, painted raw and truncated — one row each. */
  readonly pending: readonly string[];
  /** Cells the body is wide (the terminal width minus the block's 2-cell indent). */
  readonly width: number;
  /** Terminal columns (what `Markdown` sizes tables and code boxes from). */
  readonly columns: number;
  /** Rows the body may occupy, its "earlier lines" note included. */
  readonly maxRows: number;
}

export interface LiveBodyFit {
  /** Markdown to render — the input unchanged when everything fits, else its tail. */
  readonly stable: string;
  /** Open-block lines to paint (a tail when clamped). */
  readonly pending: readonly string[];
  /** One block alone taller than the budget (a long paragraph, a big table): its last rows, plain. */
  readonly tailRows: readonly string[];
  /** Lines held back above the shown tail; > 0 means the caller paints the one-row note. */
  readonly hiddenLines: number;
  /** Estimated rows of what is shown, the note excluded. */
  readonly rows: number;
}

/**
 * Fit the body into `maxRows` screen rows, newest text last. When it does not fit, one row goes to the
 * "↑ N earlier lines" note, the open block keeps its tail first (it is what is arriving), and the
 * settled prefix fills what is left from its end, a whole block at a time — a code block cut in the
 * middle is re-opened with its own fence line so its tail still renders as code, not as prose.
 */
export function fitLiveBody(input: LiveBodyInput): LiveBodyFit {
  const budget = Math.max(1, Math.floor(input.maxRows));
  const lines = renderedSourceLines(input.stable);
  const blocks = markdownBlocks(lines, input.width, input.columns);
  const stableRows = blocks.reduce((sum, b) => sum + b.rows, 0);
  if (stableRows + input.pending.length <= budget) {
    return { stable: input.stable, pending: input.pending, tailRows: [], hiddenLines: 0, rows: stableRows + input.pending.length };
  }
  let room = budget - 1; // the note
  const pending = room > 0 ? input.pending.slice(Math.max(0, input.pending.length - room)) : [];
  room -= pending.length;
  let hidden = input.pending.length - pending.length;
  let firstKept = lines.length;
  let reopened: string[] = [];
  let tailRows: string[] = [];
  let b = blocks.length - 1;
  for (; b >= 0 && room > 0; b -= 1) {
    const block = blocks[b]!;
    if (block.rows <= room) {
      room -= block.rows;
      firstKept = block.start;
      continue;
    }
    if (block.fence !== undefined && room - 2 - block.fence.langRows >= 1) {
      const { bodyStart, bodyEnd, closed, langRows } = block.fence;
      const body = lines.slice(Math.max(bodyStart, bodyEnd - (room - 2 - langRows)), bodyEnd);
      reopened = [lines[block.start] ?? "```", ...body, ...(closed ? [lines[bodyEnd] ?? "```"] : [])];
      hidden += block.end - block.start - body.length - (closed ? 1 : 0);
      room -= 2 + langRows + body.length;
    } else if (firstKept === lines.length && pending.length === 0) {
      const wrapped = wrapTextRows(lines.slice(block.start, block.end).map((source) => plainLine(source, input.width)).join("\n"), input.width);
      tailRows = wrapped.slice(-room);
      hidden += wrapped.length - tailRows.length;
    } else {
      hidden += block.end - block.start;
    }
    b -= 1;
    break;
  }
  if (b >= 0) hidden += blocks[b]!.end;
  const stable = [...reopened, ...lines.slice(firstKept)].join("\n");
  const rows = (stable.length > 0 ? estimateMarkdownRows(stable, input.width, input.columns) : 0) + tailRows.length + pending.length;
  return { stable, pending, tailRows, hiddenLines: Math.max(1, hidden), rows };
}

export interface LiveBlockPlanInput {
  /** The block's whole budget (from {@link liveBlockRowBudget}). */
  readonly maxRows: number;
  /** Settled tool rows waiting to coalesce (one truncated row each). */
  readonly settledCount: number;
  /** Estimated rows of each live tool-lane entry, in order. */
  readonly toolRows: readonly number[];
  /** Thinking shape: absent, the one-line compact status, or the verbose stream. */
  readonly thinking: "none" | "compact" | "verbose";
  /** Verbose thinking: wrapped rows of its text (with the cursor). */
  readonly thinkingTextRows: number;
  /** The answer has started — the body then gets the larger share. */
  readonly hasAnswer: boolean;
  /** Rows painted outside the body besides the header: the shimmer and/or the trailing cursor. */
  readonly extraRows: number;
}

export interface LiveBlockPlan {
  /** How many of the LAST settled / live tool rows to show, and how many are folded into one note row. */
  readonly settledShown: number;
  readonly toolsShown: number;
  readonly laneHidden: number;
  /** Whether the "earlier tool calls" note row is painted (false only when the budget has no row for it). */
  readonly laneNote: boolean;
  /** Whether the thinking section is painted (false only when the budget has no rows for it). */
  readonly thinkingShown: boolean;
  /** Verbose thinking text rows to show (its tail). */
  readonly thinkingTextRows: number;
  /** Rows for the body, its note included. */
  readonly bodyRows: number;
}

/**
 * Share the block's budget: 2 rows of header (margin + `▌ omega`), the tool lane (at most half, newest
 * last, older entries folded into a note row), the thinking section (verbose text at most a third once
 * the answer is streaming), then the body gets the rest. The body always keeps one row (the answer's
 * newest row or its note); the lane and thinking only take rows beyond it, so a tiny budget drops them
 * (note rows included) instead of painting past it. The floor is the header, that body row and the
 * cursor ({@link MIN_LIVE_BLOCK_ROWS}); below it the App's hard region cap clips the block.
 */
export function planLiveBlock(input: LiveBlockPlanInput): LiveBlockPlan {
  let avail = Math.floor(input.maxRows) - 2 - input.extraRows;
  let room = Math.max(0, avail - 1);
  const laneCap = Math.min(Math.max(1, Math.floor(avail / 2)), room);
  const laneTotal = input.settledCount + input.toolRows.reduce((sum, r) => sum + r, 0);
  let settledShown = input.settledCount;
  let toolsShown = input.toolRows.length;
  let laneRows = laneTotal;
  let laneNote = false;
  if (laneTotal > laneCap) {
    settledShown = 0;
    toolsShown = 0;
    laneRows = 0;
    if (laneCap > 0) {
      let left = laneCap - 1;
      for (let t = input.toolRows.length - 1; t >= 0 && (input.toolRows[t] ?? 1) <= left; t -= 1) {
        left -= input.toolRows[t] ?? 1;
        toolsShown += 1;
      }
      settledShown = toolsShown === input.toolRows.length ? Math.min(input.settledCount, left) : 0;
      left -= settledShown;
      laneRows = laneCap - left;
      laneNote = true;
    }
  }
  const laneHidden = input.settledCount - settledShown + input.toolRows.length - toolsShown;
  avail -= laneRows;
  room -= laneRows;
  let thinkingTextRows = 0;
  let thinkingRows = 0;
  if (input.thinking === "compact" && room >= 2) thinkingRows = 2;
  if (input.thinking === "verbose") {
    const cap = input.hasAnswer ? Math.max(1, Math.floor((avail - 2) / 3)) : Math.max(1, avail - 3);
    thinkingTextRows = Math.min(Math.max(1, input.thinkingTextRows), cap, room - 2);
    if (thinkingTextRows >= 1) thinkingRows = 2 + thinkingTextRows;
    else thinkingTextRows = 0;
  }
  return {
    settledShown,
    toolsShown,
    laneHidden,
    laneNote,
    thinkingShown: thinkingRows > 0,
    thinkingTextRows,
    bodyRows: Math.max(1, avail - thinkingRows)
  };
}
