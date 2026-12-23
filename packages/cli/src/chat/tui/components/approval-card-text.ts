import type { K1PaintFragment } from "../../decision-surface-envelope.js";
import { approvalTextLength, drawnApprovalText } from "../../approval-visible-text.js";
import { mostCells } from "./approval-card-cells.js";
import { styledCharsFromTokens, styledCharsToString, tokenize } from "@alcalzone/ansi-tokenize";
import wrapAnsi from "wrap-ansi";
import type { TuiApprovalDecision } from "../types.js";

/**
 * The approval card's text layout, kept pure so the rules are testable without mounting Ink.
 *
 * F4 — the card used to hard-wrap every line at the panel width, character by character, so a
 * reviewer read `functio` / `n add(a, b)` and `rerun` / ` the test`: a command split mid-word is a
 * command that reads differently from the one that will run. Lines now wrap at word boundaries; a hard
 * cut survives only for a single token wider than the whole panel, where there is no boundary to honour.
 */

// Cache renderer results, not Unicode classifications, just as Ink's Output does.
const unitWidths = new Map<string, number>();
const lineWidths = new Map<string, number>();
function paintUnitWidth(value: string): number {
  const cached = unitWidths.get(value);
  if (cached !== undefined) return cached;
  // Never less than Ink's own measure, so Ink does not wrap a row of the card again.
  const width = mostCells(value);
  if (unitWidths.size >= 256) unitWidths.clear();
  if (value.length <= 16_384) unitWidths.set(value, width);
  return width;
}

/** The exact dependencies Ink resolves, guarded by approval-sanitize-renderer-deps.test.tsx. */
export function approvalCellWidth(text: string): number {
  const cached = lineWidths.get(text);
  if (cached !== undefined) return cached;
  const width = styledCharsFromTokens(tokenize(text)).reduce(
    (width, character) => width + paintUnitWidth(character.value), 0);
  if (lineWidths.size >= 128) lineWidths.clear();
  if (text.length <= 16_384) lineWidths.set(text, width);
  return width;
}

/** Ink's exact wrap-text function; the paint path below also applies the
 * renderer's widest-line condition and Output styled-character advances.
 */
export function wrapApprovalText(text: string, width: number): string[] {
  return wrapAnsi(text, Math.max(1, Math.floor(width)), { hard: true, trim: false }).split("\n");
}

// Body word wrapping and Ink paint wrapping must split oversized units identically.
function approvalPaintUnits(line: string, columns: number) {
  return styledCharsFromTokens(tokenize(line)).flatMap((character) => {
    if (paintUnitWidth(character.value) <= columns) return [character];
    // A renderer grapheme may itself span many cells. Ask the renderer's hard
    // wrapper for its smallest breaks, then consume its tokenizer again. Never
    // substitute a code-point/grapheme implementation or a Unicode exception.
    const split = wrapApprovalText(styledCharsToString([character]), 1)
      .flatMap((piece) => styledCharsFromTokens(tokenize(piece)));
    // Some units really are indivisible. Keep those intact and fail closed;
    // refinement may neither lose bytes nor return the same oversized unit.
    return split.length > 1 && split.map((unit) => unit.value).join("") === character.value
      && split.every((unit) => paintUnitWidth(unit.value) < paintUnitWidth(character.value))
      ? split : [character];
  });
}

// Like Ink's Output caches, retain only bounded, reusable paint results. This
// avoids retokenizing the unchanged card for each gesture and each fit probe.
const paintRowsCache = new Map<string, readonly string[]>();

/**
 * Ink first wraps Text, then Output walks styledCharsFromTokens(tokenize(line))
 * and advances each paint unit by at most Math.max(1, cellsAtMost(character.value)).
 * Whole-string width can differ from that sum (for example repeated Hangul Jamo).
 * Split only at those renderer-owned units and PAINT these same rows, so neither
 * the plan nor the review ledger mistakes a physical continuation for one row.
 */
export function wrapApprovalPaint(text: string, width: number): string[] {
  const columns = Math.max(1, Math.floor(width));
  const key = `${columns}\n${text}`;
  const cached = paintRowsCache.get(key);
  if (cached !== undefined) return [...cached];
  const rows = text.split("\n").flatMap((line) => {
    if (approvalCellWidth(line) <= columns) return [line];
    // Ink's word wrap goes by string-width: where a row of it can take more cells than there are, wrap by those cells.
    const words = wrapApprovalText(line, columns);
    if (words.every((row) => approvalCellWidth(row) <= columns)) return words;
    const characters = approvalPaintUnits(line, columns);
    const result: string[] = [];
    let start = 0;
    let used = 0;
    let word = false;
    let space = { end: 0, used: 0 }; // the last space after a word of this row
    const wordFitsRow = (from: number): boolean => { // a word wider than a whole row starts where it is
      const end = characters.findIndex((character, index) => index >= from && character.value === " ");
      const cells = characters.slice(from, end < 0 ? undefined : end).reduce((sum, { value }) => sum + paintUnitWidth(value), 0);
      return cells <= columns;
    };
    for (const [index, character] of characters.entries()) {
      const cells = paintUnitWidth(character.value);
      if (index > start && used + cells > columns) {
        const cut = space.end > start && character.value !== " " && wordFitsRow(space.end) ? space : { end: index, used };
        result.push(styledCharsToString(characters.slice(start, cut.end)));
        start = cut.end;
        used -= cut.used;
        word = start < index;
      }
      used += cells;
      if (character.value !== " ") word = true;
      else if (word) space = { end: index + 1, used };
    }
    result.push(styledCharsToString(characters.slice(start)));
    return result;
  });
  // An indivisible paint unit wider than the viewport is retained, never clipped;
  // the common width-fit guard refuses every grant in that case.
  if (text.length <= 16_384) {
    if (paintRowsCache.size >= 128) paintRowsCache.clear();
    paintRowsCache.set(key, rows);
  }
  return [...rows];
}

// The caches above skip text over 16 KiB, so a long changed line was tokenized again on every render of the
// card (the wait clock repaints it each second), several times per frame. Keep the rows of the few long
// lines a card can show at once.
const LONG_LINE_UNITS = 16_384;
const longLineRows = new Map<string, readonly string[]>();

/** Greedy body word wrap: consume break spaces, but measure and split Ink paint units. */
export function wrapWords(line: string, width: number): string[] {
  const columns = Math.max(1, Math.floor(width));
  if (line.length <= LONG_LINE_UNITS) return wrapWordsUncached(line, columns);
  const key = `${columns}\n${line}`;
  let rows = longLineRows.get(key);
  if (rows === undefined) {
    rows = wrapWordsUncached(line, columns);
    if (longLineRows.size >= 8) longLineRows.clear();
    longLineRows.set(key, rows);
  }
  return [...rows];
}

function wrapWordsUncached(line: string, columns: number): string[] {
  if (approvalCellWidth(line) <= columns) return [line];
  const characters = approvalPaintUnits(line, columns);
  const rows: string[] = [];
  let start = 0;
  while (start < characters.length) {
    let end = start;
    let used = 0;
    let space = -1;
    let content = false;
    while (end < characters.length) {
      const character = characters[end]!;
      // A space immediately after a full row is consumed too. Leading indentation
      // is not a word boundary: keep it until the token itself needs a hard cut.
      if (character.value === " " && content) space = end;
      const cells = paintUnitWidth(character.value);
      if (used + cells > columns) break;
      content ||= character.value !== " ";
      used += cells;
      end += 1;
    }
    if (end === characters.length) {
      rows.push(styledCharsToString(characters.slice(start)));
      break;
    }
    if (space > start) {
      let last = space;
      while (last > start && characters[last - 1]!.value === " ") last -= 1;
      rows.push(styledCharsToString(characters.slice(start, last)));
      start = space;
      while (start < characters.length && characters[start]!.value === " ") start += 1;
    } else {
      // An indivisible oversized unit remains intact; the common fit guard denies
      // grants rather than clipping it or claiming it occupied fewer paint cells.
      end = Math.max(start + 1, end);
      rows.push(styledCharsToString(characters.slice(start, end)));
      start = end;
    }
  }
  return rows;
}

/**
 * The UTF-8 bytes of `command` that the first `rows` of its layout ({@link wrapWords} of each of its lines) show: the
 * command up to the end of the last shown row, the spaces and line breaks a wrap consumed between shown rows included
 * (PPOLL-SANDBOX-b, lead ruling 226: what the card leaves out is the rest, counted in bytes).
 * The rows show tabs and hidden characters as {@link drawnApprovalText} does; each still counts as the bytes it is.
 */
export function shownCommandBytes(command: string, rows: readonly string[]): number {
  const text = drawnApprovalText(command);
  let at = 0;
  for (const row of rows) {
    const found = text.indexOf(row, at);
    if (found < 0) break;
    at = found + row.length;
  }
  return Buffer.byteLength(command.slice(0, approvalTextLength(command, at)), "utf8");
}

/** How one line of a diff body is painted. */
export type ApprovalDetailTone = "add" | "del" | "hunk" | "note" | "plain";

export interface ApprovalDetailRow {
  readonly sourceFragments?: readonly K1PaintFragment[];
  readonly text: string;
  readonly tone: ApprovalDetailTone;
}

/** The tone of a diff line, read from its first character(s). */
export function diffLineTone(line: string): ApprovalDetailTone {
  if (line.startsWith("@@") || line.startsWith("…")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  if (line.startsWith("!")) return "note";
  return "plain";
}

/**
 * Lay a detail body out as rows. For a diff, every wrapped piece keeps its source line's tone — a long
 * `+` line that wraps must not read as context on its second row.
 */
export function layoutDetailRows(detail: string, width: number, diff: boolean, lossless = false): ApprovalDetailRow[] {
  return wrappedDetailLines(detail, width, lossless).flatMap(({ line, pieces }) => {
    const tone: ApprovalDetailTone = diff ? diffLineTone(line) : "plain";
    return pieces.map((text) => ({ text, tone }));
  });
}

interface WrappedDetailLine {
  readonly line: string;
  readonly pieces: readonly string[];
}

/** Below this a detail is wrapped again in well under a millisecond per frame. */
const LARGE_DETAIL_UNITS = 2_048;
// A large detail is laid out several times per frame (the plan, its fit probes, the full view); keep the
// wrapped lines of the few large ones on screen.
const wrappedDetails = new Map<string, readonly WrappedDetailLine[]>();

/** Each line of `detail` with its wrapped rows: the one wrap both the card and the full view (`v`) paint. */
function wrappedDetailLines(detail: string, width: number, lossless: boolean): readonly WrappedDetailLine[] {
  const wrap = (): WrappedDetailLine[] => detail.split("\n").map((line) => ({
    line, pieces: lossless ? wrapNumberedLossless(line, width) : wrapWords(line, width)
  }));
  if (detail.length <= LARGE_DETAIL_UNITS) return wrap();
  const key = `${Math.max(1, Math.floor(width))}\n${lossless ? 1 : 0}\n${detail}`;
  let lines = wrappedDetails.get(key);
  if (lines === undefined) {
    lines = wrap();
    if (wrappedDetails.size >= 8) wrappedDetails.clear();
    wrappedDetails.set(key, lines);
  }
  return lines;
}

/** A numbered row of an orchestration-script card: `   1 │ ` and the escaped text (orchestration-script-card.ts). */
const NUMBERED_ROW = /^ *\d+ │ /u;

/**
 * the orchestration-script card wraps its numbered rows losslessly: a hard wrap at the column limit that keeps
 * every character, leading, trailing and repeated spaces included, so the rows read back to the exact escaped text.
 * Each continuation row starts with the gutter of its line with the number blanked (`     │ `), so a wrap reads
 * differently from a new line. Rows without a gutter (the card's header) keep {@link wrapWords}.
 */
export function wrapNumberedLossless(line: string, width: number): string[] {
  const columns = Math.max(1, Math.floor(width));
  const gutter = NUMBERED_ROW.exec(line)?.[0];
  if (gutter === undefined) return wrapWords(line, width);
  if (approvalCellWidth(line) <= columns) return [line];
  const continuation = gutter.replace(/\d/gu, " ");
  // A gutter wider than the panel leaves one cell per row; the common fit guard then refuses every grant.
  const room = Math.max(1, columns - approvalCellWidth(gutter));
  const characters = approvalPaintUnits(line.slice(gutter.length), room);
  const rows: string[] = [];
  let start = 0;
  let used = 0;
  for (const [index, character] of characters.entries()) {
    const cells = paintUnitWidth(character.value);
    if (index > start && used + cells > room) {
      rows.push(`${rows.length === 0 ? gutter : continuation}${styledCharsToString(characters.slice(start, index))}`);
      start = index;
      used = 0;
    }
    used += cells;
  }
  rows.push(`${rows.length === 0 ? gutter : continuation}${styledCharsToString(characters.slice(start))}`);
  return rows;
}

/** What the card shows of a diff that is taller than its room, and what it hid. */
export interface ApprovalDiffWindow {
  /**
   * The rows on the card, in file order; a `⋯` row marks context lines left out between two kept ones. When
   * the approval's own preview was cut, its `… +N more diff lines` row is always the last one.
   */
  readonly rows: readonly ApprovalDetailRow[];
  /** Wrapped rows of the preview that are not on the card (`v` shows them). */
  readonly hiddenRows: number;
  /** Changed (`+`/`-`) and note (`!`) lines of the preview that are not on the card. */
  readonly hiddenChanged: number;
  /**
   * Diff lines past the approval's own preview (its closing `… +N more diff lines`): on no card and not
   * under `v` either. 0 means the preview carries the whole change.
   */
  readonly notPreviewed: number;
}

/** The closing line of a preview the gate cut at its line cap (approval-edit-preview.ts `capLines`). */
const PREVIEW_CAP_LINE = /^… \+(\d+) more diff lines$/u;

/**
 * X06 — a preview carries at most 80 diff lines and closes with `… +N more diff lines`. Split that line off:
 * it is not part of the diff the card fits, and it must stay on the card (it is the only thing that says the
 * change is longer than what anyone can review here).
 */
export function splitApprovalPreviewCap(detail: string): { readonly body: string; readonly capLine: string | undefined; readonly notPreviewed: number } {
  const cut = detail.lastIndexOf("\n");
  const last = detail.slice(cut + 1);
  const match = PREVIEW_CAP_LINE.exec(last);
  if (match === null || cut < 0) {
    return { body: detail, capLine: undefined, notPreviewed: 0 };
  }
  return { body: detail.slice(0, cut), capLine: last, notPreviewed: Number(match[1]) };
}

/** A diff line the reviewer must see before context: a change, or a note about the change. */
function isChangeTone(tone: ApprovalDetailTone): boolean {
  return tone === "add" || tone === "del" || tone === "note";
}

/** The row that stands for context lines left out between two rows the card keeps. */
export const APPROVAL_DIFF_GAP_ROW: ApprovalDetailRow = { text: "⋯", tone: "hunk" };

/**
 * X06 (PAR-04, LOOP-11) — fit a diff into `budget` rows, CHANGED LINES FIRST. The card used to show the
 * first rows of the diff, so a hunk's leading context used up the room: at 60x20 the `-status` / `+status`
 * lines of a one-line edit were not on the card at all, and Enter approved it. Now:
 *
 * - a diff that fits is shown whole;
 * - otherwise hunk headers and every `+`/`-`/`!` line are kept, with as much context around each change
 *   as still fits (3 lines, then 2, 1, 0), a `⋯` row where context between two kept rows was left out, and
 *   the actual wrapped disclosure (counted in `budget`) saying what was hidden;
 * - when even the changes alone do not fit, the first ones are kept (a `⋯` between two that context
 *   separated) and `hiddenChanged` says how many were not (the card then opens on deny and says so);
 * - a preview the gate cut at 80 lines keeps its closing `… +N more diff lines` row on the card in every
 *   case, counted in `budget`, and `notPreviewed` carries N (the card then opens on deny as well).
 */
export function fitApprovalDiff(detail: string, width: number, budget: number, viewKey = true): ApprovalDiffWindow {
  const preview = splitApprovalPreviewCap(detail);
  const notPreviewed = preview.notPreviewed;
  const capRows: ApprovalDetailRow[] = preview.capLine !== undefined
    ? wrapWords(preview.capLine, width).map((text) => ({ text, tone: "note" as const }))
    : [];
  const lines = wrappedDetailLines(preview.body, width, false).map(({ line, pieces }) => {
    const tone = diffLineTone(line);
    return { tone, rows: pieces.map((piece) => ({ text: piece, tone })) };
  });
  const all = lines.flatMap((line) => line.rows);
  const room = Math.max(1, Math.floor(budget));
  if (all.length + capRows.length <= room) {
    return { rows: [...all, ...capRows], hiddenRows: 0, hiddenChanged: 0, notPreviewed };
  }
  const changedLines = lines.filter((line) => isChangeTone(line.tone)).length;
  const windowFor = (rows: readonly ApprovalDetailRow[], hiddenChanged: number): ApprovalDiffWindow => ({
    rows: [...rows, ...capRows],
    hiddenRows: all.length - rows.filter((row) => row !== APPROVAL_DIFF_GAP_ROW).length,
    hiddenChanged, notPreviewed
  });
  const fits = (window: ApprovalDiffWindow): boolean => {
    const disclosure = approvalDiffHiddenLine(window, viewKey);
    // Every row paints at least one row: a window with more rows than room is refused before wrapping it.
    if (window.rows.length + (disclosure === undefined ? 0 : 1) > room) return false;
    return window.rows.reduce((count, row) => count + wrapApprovalPaint(row.text || " ", width).length, 0)
      + (disclosure === undefined ? 0 : wrapApprovalPaint(disclosure, width).length) <= room;
  };
  // Distance (in lines, inside one hunk) from each line to the nearest change: one pass each way. A scan out
  // from every change is quadratic on a new file, where every line is one.
  const distance = lines.map(() => Number.POSITIVE_INFINITY);
  for (const step of [1, -1]) {
    let change: number | undefined;
    for (let i = step === 1 ? 0 : lines.length - 1; i >= 0 && i < lines.length; i += step) {
      const tone = lines[i]!.tone;
      if (tone === "hunk") change = undefined;
      else if (isChangeTone(tone)) { change = i; distance[i] = 0; }
      else if (change !== undefined) distance[i] = Math.min(distance[i]!, Math.abs(i - change));
    }
  }
  const assemble = (keep: (index: number) => boolean): ApprovalDetailRow[] => {
    const rows: ApprovalDetailRow[] = [];
    let last = -1;
    lines.forEach((line, index) => {
      if (!keep(index)) return;
      if (last >= 0 && index > last + 1 && line.tone !== "hunk" && !lines.slice(last + 1, index).some((skipped) => skipped.tone === "hunk")) {
        rows.push(APPROVAL_DIFF_GAP_ROW);
      }
      rows.push(...line.rows);
      last = index;
    });
    return rows;
  };
  for (const reach of [3, 2, 1, 0]) {
    const rows = assemble((index) => lines[index]!.tone === "hunk" || distance[index]! <= reach);
    const window = windowFor(rows, 0);
    if (fits(window)) return window;
  }
  // The changes alone are taller than the room: keep the first ones, in order, headers with them, and a ⋯
  // between two changes that context separated (the hunk's own leading context goes unmarked here).
  const rows: ApprovalDetailRow[] = [];
  let shownChanged = 0;
  let last = -1;
  for (const [index, line] of lines.entries()) {
    if (line.tone !== "hunk" && !isChangeTone(line.tone)) continue;
    const gap = last >= 0 && lines[last]!.tone !== "hunk" && index > last + 1 && line.tone !== "hunk";
    const candidate = [...rows, ...(gap ? [APPROVAL_DIFF_GAP_ROW] : []), ...line.rows];
    const nextChanged = shownChanged + (isChangeTone(line.tone) ? 1 : 0);
    if (!fits(windowFor(candidate, changedLines - nextChanged))) break;
    rows.push(...(gap ? [APPROVAL_DIFF_GAP_ROW] : []), ...line.rows);
    shownChanged = nextChanged;
    last = index;
  }
  return windowFor(rows, changedLines - shownChanged);
}

/** The row under a trimmed diff: changed lines hidden come first, then context; `v` opens the previewed diff. */
export function approvalDiffHiddenLine(window: ApprovalDiffWindow, viewKey: boolean): string | undefined {
  const view = viewKey ? " — v to view" : "";
  if (window.hiddenChanged > 0) {
    return `+${window.hiddenChanged} changed line${window.hiddenChanged === 1 ? "" : "s"} hidden${view}`;
  }
  if (window.hiddenRows > 0) {
    return `… +${window.hiddenRows} context line${window.hiddenRows === 1 ? "" : "s"} hidden${view}`;
  }
  return undefined;
}

/** Card kinds the overlay renders differently; anything else is a command line. */
export type ApprovalCardKind = "orchestration" | "file_edit" | "orchestration-script" | "orchestration-script-refusal" | "paid-route" | "command";

export function approvalCardKind(kind: string | undefined, allowedDecisions?: readonly string[]): ApprovalCardKind {
  // A script card that offers deny only is a refusal: the gate found the script cannot run, so no approve key exists.
  if (kind === "orchestration-script" && allowedDecisions?.length === 1 && allowedDecisions[0] === "deny") return "orchestration-script-refusal";
  return kind === "orchestration" || kind === "file_edit" || kind === "orchestration-script" || kind === "paid-route" ? kind : "command";
}

/** The headline — what Omega wants, in words, before the factor gloss. */
export function approvalHeadline(kind: ApprovalCardKind): string {
  switch (kind) {
    case "orchestration":
      return "⚠ Omega wants to split this into a task tree";
    case "file_edit":
      return "⚠ Omega wants to change a file";
    case "orchestration-script":
      return "⚠ Omega wants to run an orchestration script";
    case "orchestration-script-refusal":
      return "⚠ Omega will not run this orchestration script";
    case "paid-route":
      return "⚠ Omega wants to move this chat to a paid route";
    default:
      return "⚠ Omega wants to run this command";
  }
}

/** The small label above the card's main line. */
export function approvalBodyLabel(kind: ApprovalCardKind): string {
  switch (kind) {
    case "orchestration":
      return "plan";
    case "file_edit":
      return "file";
    case "orchestration-script":
    case "orchestration-script-refusal":
      return "tool";
    case "paid-route":
      return "switch";
    default:
      return "command";
  }
}

/** The small label above the card's detail body: the diff of an edit, the script of an orchestration script. */
export function approvalDetailLabel(kind: ApprovalCardKind): string {
  return kind === "file_edit" ? "diff" : kind === "orchestration-script" ? "script" : kind === "orchestration-script-refusal" ? "why" : "detail";
}

/**
 * "session" means different grants on different cards, and the gloss must say which: on a command it
 * registers that exact command; on an orchestration card it stops the orchestration prompt for the
 * session (the lanes' own edits and commands stay behind the approval gate). Returns `undefined` to keep
 * the default copy.
 */
export function approvalKindGloss(kind: ApprovalCardKind, option: TuiApprovalDecision): string | undefined {
  if (kind === "orchestration-script-refusal") return option === "deny" ? "closes this card · nothing runs (⏎ or Esc)" : undefined;
  // Approving once moves every later message too, so the default "run it just this time" would be untrue here.
  if (kind === "paid-route") return option === "deny" ? "stay on the subscription; this message stops here (Esc)" : "send this message and every later one to the paid route";
  if (kind === "orchestration" && option === "session") {
    return "run it, and stop asking about task-tree orchestration until you close Omega — lane edits and shell commands stay behind the approval gate";
  }
  if (kind === "file_edit" && option === "session") {
    return "make this change, then stop asking about file edits until you close Omega — the same switch as ⇧⇥ and /mode auto-edit; deletes and shell commands still ask, /mode default asks again";
  }
  return approvalScriptGloss(kind, option);
}

/**
 * X07 (LOOP-12, PAR-16) — the name an option goes by on this card. On a file-edit card `session` is not
 * "this exact command": it turns on `auto-edit` for the session, so its pill says what it covers.
 */
export function approvalOptionLabel(kind: ApprovalCardKind, option: TuiApprovalDecision): string | undefined {
  if (kind === "paid-route" && option === "once") return "switch";
  return kind === "file_edit" && option === "session" ? "allow edits this session" : undefined;
}

/** The tip line under the footer, or `undefined` for none. */
export function approvalTip(kind: ApprovalCardKind, offersAlways: boolean, offersSession = false, typedAtCard = false): string | undefined {
  switch (kind) {
    case "orchestration-script-refusal":
    case "paid-route":
      return undefined;
    case "orchestration":
      return "tip: ask for a task tree in your message (or /workflow organism) and this step won't ask";
    case "orchestration-script":
      // Once is held until every line of the script was on screen. After text reached the card, v is text for the
      // rest of its life (rule 9), so the tip names the keys that still work: tab or the arrows, and ctrl-o.
      return typedAtCard
        ? "tip: tab or ↑/↓ hands the keys back · ctrl-o shows every line of the script · after typing, v goes to your message"
        : "tip: once needs every line seen (v) · covers this exact script; a changed script asks again";
    case "file_edit":
      return offersSession
        ? "tip: 2 or ⇧⇥ allows file edits for the rest of this session (/mode auto-edit)"
        : "tip: /mode auto-edit stops file-edit prompts after this";
    default:
      // M10K-010 — command/delete cards must never suggest `/mode auto-edit` (which only affects
      // file-edit prompts, and is nonsensical on a shell `rm` card inside full-access mode).
      return offersAlways
        ? "tip: /mode sets approval posture · /permissions rules reviews saved always-rules"
        : undefined;
  }
}

/**
 * the line under the pills on an orchestration-script card. The card opens on deny, so the deny line says
 * what Enter does there and the key path to once; the once line says what once covers. Approval is bound to the
 * script's exact bytes (the gate offers no session grant for scripts), so a changed or new script raises a new card.
 */
export function approvalScriptGloss(kind: ApprovalCardKind, option: TuiApprovalDecision): string | undefined {
  if (kind !== "orchestration-script") return undefined;
  if (option === "deny") return "runs nothing (⏎ or Esc) · tab then ⏎ runs it once";
  if (option === "once") return "run this exact script one time · a changed or new script asks again";
  return undefined;
}
