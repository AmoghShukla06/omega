import { Box, Text, measureElement, renderToString, useInput, useStdout, type DOMElement } from "ink";
import stringWidth from "string-width";
import { HardwareCursor } from "./HardwareCursor.js";
import { busyComposerHint } from "../busy-input-policy.js";
import { slashQuestionHint } from "../../slash-question-channel.js";
import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { WithTheme } from "../types.js";
import {
  COMPOSER_ALT_ENTER_MS,
  createPasteDecoder,
  isComposerNewlineSequence,
  isKittyKeyReleaseSequence,
  PASTE_FLUSH_MS,
  sanitizePastedText,
  type TerminalInputEvent
} from "../terminal-input.js";
import { useLiveState } from "../live-state.js";
import { completeSlash } from "../complete.js";
import {
  describeSlashArgEnter,
  describeSlashMenuEnter,
  resolveSlashArgEnter,
  resolveSlashMenuEnter,
  resolveSlashNoMatchEnter
} from "../slash-menu-enter.js";
import {
  SlashMenu,
  SlashCommandHint,
  SlashNoMatchesHint,
  SLASH_PANEL_ROWS,
  activeSlashCommandHint,
  slashMenuAction,
  slashMenuEntryTabId,
  slashMenuNextCategory,
  slashMenuRowBudget,
  type SlashMenuEntry
} from "./SlashMenu.js";
import { mentionEnterSends, mentionMenuAction } from "./mention-menu.js";
import {
  slashArgChoices,
  slashArgDigitsPick,
  slashArgSourcesWithOverrides,
  type SlashArgChoiceOverrides,
  type SlashArgSources
} from "../slash-args.js";
import { computeSlashMenus, slashTabPieces, type SlashMenus } from "../slash-menu-state.js";
import { slashRecency } from "../slash-fuzzy.js";
import { slashCommandRequiresArgument } from "../slash-command-preview.js";
import { historySearchAction, historySearchHint, type HistorySearchState, type HistorySearchText } from "../history-search.js";
import { applyVimKey, vimModeHint, VIM_INSERT, type VimState } from "../vim-mode.js";
import type { TuiClipboardContent, TuiClipboardReader } from "../clipboard.js";
import { bindingMatches, type KeyBindingSpec } from "../keymap.js";
import { keyBindingGlyph } from "../keybindings.js";
import {
  activeMentionToken,
  completeMentionPathEntries,
  countMentionPathMatches,
  splitMentionPath,
  type ChatCompletionListPathEntries,
  type ChatCompletionPathEntry
} from "../../input-completion.js";
import {
  collapsePaste,
  placeholderSpanAfter,
  placeholderSpanBefore,
  splitPastePlaceholders,
  type CollapsedPaste
} from "../paste-collapse.js";
import { createKillRing, kill, yankLatest, type KillRing } from "../kill-ring.js";
import { isWordDeleteChord, isWordLeftChord, isWordRightChord, wordLeft, wordRight } from "../composer-word-motion.js";
import { createComposerHistory, record, undo, redo, type ComposerHistory } from "../composer-history.js";
import { TAB_WIDTH } from "../tab-expand.js";

// The `/model` id source the App hands back as `argumentChoices` (re-exported so the App reaches it through
// the composer it configures).
export { modelArgSource } from "../slash-arg-sources.js";

/** The prompt glyph drawn before the first input line. `theme.userPrefix` is its COLOR. */
const PROMPT_GLYPH = "›";
/** Blinking cursor block appended after the text. */
const CURSOR_GLYPH = "▍";
/**
 * Probe once at module load whether Ink's `<Text inverse>` emits SGR 7 in this process.
 * When Chalk disables styling (`chalk.level === 0` — e.g. `FORCE_COLOR=0`, `--no-color`,
 * `TERM=dumb`, or non-TTY stdout), `<Text inverse>` strips SGR 7 completely; mid-line cursors
 * then fall back to prefixing `CURSOR_GLYPH` on blink-on so the caret stays visible without
 * inserting a phantom space on blink-off.
 */
function probeInkInverseSupport(): boolean {
  try {
    return renderToString(<Text inverse>x</Text>).includes("\u001b[7m");
  } catch {
    return false;
  }
}
const INK_INVERSE_SUPPORTED = probeInkInverseSupport();
/**
 * How long after the last edit the caret keeps blinking before resting VISIBLE (WOW-7 follow-up):
 * long enough that a mid-thought pause never freezes the caret, short enough that a draft typed and
 * abandoned stops repainting the tree. Any keystroke re-arms the full window.
 */
const COMPOSER_BLINK_REST_AFTER_MS = 30_000;
/** Continuation lines align under the first character after the prompt glyph + space. */
const CONTINUATION_INDENT = "  ";

/** One VISUAL (post-wrap) composer line: its text + the cursor column WITHIN it (when the cursor sits on this line). */
export interface ComposerVisualLine {
  readonly text: string;
  readonly cursorCol?: number;
}

// I11 — grapheme-aware cursor steps AND wrap: ←/→/Backspace move and delete by user-perceived
// character (emoji, flags, ZWJ families, combining marks), not UTF-16 code units, so a 👍🏽 never
// splits into halves. One cached segmenter; segmenting the composer line per keypress is O(line).
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const COMBINING_MARK = /^\p{M}$/u;

/**
 * Terminal cell width of one code point. Wide/fullwidth CJK and emoji occupy two columns; combining
 * marks and zero-width joiners occupy none. Used so wrap and ↑/↓ land on the column the operator
 * sees, not the UTF-16 index (HEAD wrapped "你好世界" as 4 cells — it is 8).
 */
function codePointCellWidth(cp: number): number {
  if (cp === 0) return 0;
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (
    (cp >= 0x300 && cp <= 0x36f)
    || (cp >= 0x1ab0 && cp <= 0x1aff)
    || (cp >= 0x20d0 && cp <= 0x20ff)
    || (cp >= 0xfe00 && cp <= 0xfe0f)
    || (cp >= 0xfe20 && cp <= 0xfe2f)
    || (cp >= 0xe0100 && cp <= 0xe01ef)
    || cp === 0x200b || cp === 0x200c || cp === 0x200d || cp === 0xfeff
    // Every other combining mark (Hebrew points, Arabic harakat, Indic vowel signs …), as string-width counts them.
    || (cp >= 0x300 && COMBINING_MARK.test(String.fromCodePoint(cp)))
  ) {
    return 0;
  }
  if (
    (cp >= 0x1100 && cp <= 0x115f)
    || cp === 0x2329 || cp === 0x232a
    || (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f)
    || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xfe10 && cp <= 0xfe19)
    || (cp >= 0xfe30 && cp <= 0xfe6f)
    || (cp >= 0xff00 && cp <= 0xff60)
    || (cp >= 0xffe0 && cp <= 0xffe6)
    || (cp >= 0x1aff0 && cp <= 0x1affe)
    || (cp >= 0x1b000 && cp <= 0x1b16f)
    || (cp >= 0x1f200 && cp <= 0x1faff)
    || (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** A tab is drawn as TAB_WIDTH spaces (fixed, so wrap and caret maths stay per-grapheme). */
const TAB_CELLS = " ".repeat(TAB_WIDTH);

function graphemeCellWidth(g: string): number {
  if (g === "\t") return TAB_WIDTH;
  let max = 0;
  let sum = 0;
  for (const ch of g) {
    const w = codePointCellWidth(ch.codePointAt(0) ?? 0);
    max = Math.max(max, w);
    sum += w;
  }
  return max >= 2 ? 2 : sum;
}

function displayWidth(text: string): number {
  let w = 0;
  for (const seg of GRAPHEMES.segment(text)) {
    w += graphemeCellWidth(seg.segment);
  }
  return w;
}

function displayColAtIndex(line: string, index: number): number {
  let x = 0;
  for (const seg of GRAPHEMES.segment(line)) {
    if (seg.index >= index) break;
    x += graphemeCellWidth(seg.segment);
  }
  return x;
}

function indexAtDisplayCol(line: string, col: number): number {
  if (col <= 0) return 0;
  let x = 0;
  for (const seg of GRAPHEMES.segment(line)) {
    const gw = graphemeCellWidth(seg.segment);
    if (x + gw > col) return seg.index;
    x += gw;
    if (x === col) return seg.index + seg.segment.length;
  }
  return line.length;
}

function wrapByDisplayWidth(line: string, width: number): string[] {
  if (!Number.isFinite(width)) return [line];
  if (line.length === 0) return [""];
  const chunks: string[] = [];
  let current = "";
  let currentWidth = 0;
  for (const seg of GRAPHEMES.segment(line)) {
    const gw = graphemeCellWidth(seg.segment);
    if (current.length > 0 && currentWidth + gw > width) {
      chunks.push(current);
      current = seg.segment;
      currentWidth = gw;
    } else {
      current += seg.segment;
      currentWidth += gw;
    }
  }
  chunks.push(current);
  return chunks;
}

/**
 * S10 — width-aware soft-wrap with a HANGING INDENT. Splits `value` on explicit newlines, then hard-wraps each
 * logical line into chunks of `width` DISPLAY CELLS (CJK/emoji are 2, so a 4-cell box holds two
 * ideographs, not four). Maps the `cursor` (a global index into `value`) to its visual line + column
 * so the block renders in the right place. `width <= 0` disables wrapping (one visual line per
 * logical line — the no-`columns` fallback). Pure + testable; pre-wrapping into short lines means
 * Ink never re-wraps them, so the layout is fully controlled.
 */
export function composerVisualLines(value: string, cursor: number, width: number): readonly ComposerVisualLine[] {
  const w = width > 0 ? width : Infinity;
  const logical = value.split("\n");
  const out: ComposerVisualLine[] = [];
  let offset = 0; // global char index where the current logical line starts
  for (const line of logical) {
    const cursorInLine = cursor >= offset && cursor <= offset + line.length;
    const chunks = wrapByDisplayWidth(line, w);
    let cursorChunk = -1;
    let cursorColInChunk = 0;
    if (cursorInLine) {
      const col = cursor - offset; // string index into this logical line
      if (w === Infinity) {
        cursorChunk = 0;
        cursorColInChunk = col;
      } else {
        let acc = 0;
        cursorChunk = 0;
        for (let ci = 0; ci < chunks.length; ci += 1) {
          const next = acc + (chunks[ci]?.length ?? 0);
          if (col < next || ci === chunks.length - 1) {
            cursorChunk = ci;
            cursorColInChunk = col - acc;
            break;
          }
          acc = next;
        }
        // Caret past a chunk that exactly fills the box → a fresh visual line, ASCII and CJK alike.
        if (col === line.length && chunks.length > 0 && displayWidth(chunks[chunks.length - 1] ?? "") === w) {
          chunks.push("");
          cursorChunk = chunks.length - 1;
          cursorColInChunk = 0;
        }
      }
    }
    chunks.forEach((text, ci) => out.push(ci === cursorChunk ? { text, cursorCol: cursorColInChunk } : { text }));
    offset += line.length + 1; // +1 for the consumed "\n"
  }
  return out;
}

/**
 * The window `[start, end)` of `total` visual lines to draw in `maxRows` rows so that `cursorLine` is
 * visible. A clipped window leaves two of the rows for its `↑/↓ N more lines` markers, and it only
 * scrolls (from `prevStart`) when the cursor leaves it, so moving inside it does not jump the view.
 */
export function composerViewport(
  total: number,
  cursorLine: number,
  prevStart: number,
  maxRows: number
): { readonly start: number; readonly end: number } {
  if (!Number.isFinite(maxRows) || total <= maxRows) return { start: 0, end: total };
  const rows = maxRows >= 3 ? Math.floor(maxRows) - 2 : 1;
  const cursorAt = Math.min(Math.max(0, cursorLine), total - 1);
  let start = Math.min(Math.max(0, prevStart), total - rows);
  if (cursorAt < start) start = cursorAt;
  if (cursorAt >= start + rows) start = cursorAt - rows + 1;
  return { start, end: start + rows };
}

/** Rows of the composer's own chrome before it is first measured: the box's two borders and the key-hint line. */
const COMPOSER_BOX_CHROME_ROWS = 3;
/** Fewest rows a clipped draft gets: one draft line and its two `↑/↓ N more lines` markers. */
const MIN_COMPOSER_DRAFT_ROWS = 3;

/** One styled run within a visual composer line (plain text, atomic paste token, or active mid-line cursor cell). */
export interface ComposerLineRun {
  readonly text: string;
  readonly isToken: boolean;
  readonly isCursor: boolean;
}

export interface ComposerLineRenderPlan {
  readonly runs: readonly ComposerLineRun[];
  /** True when the cursor sits past the end of `text` (or on an empty visual line) and draws the trailing block glyph. */
  readonly trailingCursor: boolean;
}

/** The `[start, end)` UTF-16 span of the grapheme cluster covering `index` in `text`. */
function graphemeSpanAt(text: string, index: number): { readonly start: number; readonly end: number } {
  for (const seg of GRAPHEMES.segment(text)) {
    const end = seg.index + seg.segment.length;
    if (end > index) {
      return { start: seg.index, end };
    }
  }
  return { start: text.length, end: text.length };
}

/**
 * Split a visual composer line into paste-aware render runs. When the cursor sits inside `text`,
 * the grapheme UNDER the cursor is marked `isCursor` so the renderer highlights it in place instead
 * of inserting an extra glyph cell (which splits words and turns into a phantom space on blink-off).
 * End-of-line cursors set `trailingCursor` so the trailing `▍` stays unchanged.
 */
export function composerLineRuns(text: string, cursorCol: number | undefined): ComposerLineRenderPlan {
  const segments = splitPastePlaceholders(text);
  if (cursorCol === undefined) {
    return {
      runs: segments.map((seg) => ({ text: seg.text, isToken: seg.isToken, isCursor: false })),
      trailingCursor: false
    };
  }
  const col = Math.max(0, cursorCol);
  if (col >= text.length) {
    return {
      runs: segments.map((seg) => ({ text: seg.text, isToken: seg.isToken, isCursor: false })),
      trailingCursor: true
    };
  }
  const span = graphemeSpanAt(text, col);
  const runs: ComposerLineRun[] = [];
  let offset = 0;
  for (const seg of segments) {
    const segStart = offset;
    const segEnd = segStart + seg.text.length;
    offset = segEnd;
    if (segEnd <= span.start || segStart >= span.end) {
      runs.push({ text: seg.text, isToken: seg.isToken, isCursor: false });
      continue;
    }
    const ovStart = Math.max(segStart, span.start);
    const ovEnd = Math.min(segEnd, span.end);
    if (ovStart > segStart) {
      runs.push({ text: seg.text.slice(0, ovStart - segStart), isToken: seg.isToken, isCursor: false });
    }
    runs.push({ text: seg.text.slice(ovStart - segStart, ovEnd - segStart), isToken: seg.isToken, isCursor: true });
    if (ovEnd < segEnd) {
      runs.push({ text: seg.text.slice(ovEnd - segStart), isToken: seg.isToken, isCursor: false });
    }
  }
  return { runs, trailingCursor: false };
}

/** How a submit should be routed. */
export interface ComposerSubmitOptions {
  /**
   * F2 — send this line to the model as a MESSAGE even though it starts with `/`. Set only when the
   * user accepted the "send it as a message" offer on a line the command registry did not know.
   */
  readonly asMessage?: boolean;
}

/** External draft store allowing Composer to repaint keystrokes without re-rendering ChatApp. */
export interface ComposerDraftStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getPaintedText: () => string;
}

const NOOP_SUBSCRIBE = (): (() => void) => () => {};
const EMPTY_STRING_SNAPSHOT = (): string => "";
const EMPTY_SLASH_ENTRIES: readonly SlashMenuEntry[] = [];

const ComposerCaret = memo(function ComposerCaret({
  color,
  blinking,
  lastEditAtRef,
  wakeRef,
}: {
  readonly color: string;
  readonly blinking: boolean;
  readonly lastEditAtRef: { current: number };
  readonly wakeRef: { current: (() => void) | undefined };
}) {
  const [cursorOn, setCursorOn] = useState(true);
  const [armCount, setArmCount] = useState(0);
  const restedRef = useRef(false);

  wakeRef.current = () => {
    if (restedRef.current) {
      restedRef.current = false;
      setArmCount((c) => c + 1);
    }
  };

  useEffect(() => {
    if (!blinking) {
      restedRef.current = false;
      setCursorOn(true);
      return;
    }
    restedRef.current = false;
    setCursorOn(true);
    const timer = setInterval(() => {
      if (Date.now() - lastEditAtRef.current >= COMPOSER_BLINK_REST_AFTER_MS) {
        clearInterval(timer);
        restedRef.current = true;
        setCursorOn(true);
        return;
      }
      setCursorOn((on) => !on);
    }, 500);
    if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
      timer.unref();
    }
    return () => {
      clearInterval(timer);
    };
  }, [blinking, armCount, lastEditAtRef]);

  return <Text color={color}>{cursorOn ? CURSOR_GLYPH : " "}</Text>;
});

export interface ComposerProps extends WithTheme {
  /**
   * Argument menus that replace a command's fixed set for this session — the model-aware `/effort` and
   * `/fast` menus, which list only what the current model takes. Absent: every command keeps its fixed set.
   */
  readonly slashArgChoiceOverrides?: SlashArgChoiceOverrides;
  readonly value?: string;
  readonly draftStore?: ComposerDraftStore;
  readonly uncontrolledDraft?: boolean;
  readonly onChange: (v: string) => void;
  readonly onSubmit: (v: string, options?: ComposerSubmitOptions) => void;
  readonly placeholder?: string;
  readonly busy?: boolean;
  /**
   * OMEGA-QA-003 — whether a MODEL turn is in flight, i.e. whether ⌃S would register a steer. Defaults
   * to true so a surface that does not know keeps the historical wording.
   */
  readonly modelTurnSteerable?: boolean;
  /**
   * OMEGA-QA-011 — a slash command's question is open and the composer is answering it, so Enter
   * submits the answer and Esc cancels the command rather than driving a turn.
   */
  readonly answeringQuestion?: boolean;
  readonly history?: readonly string[];
  /** Known slash command names for Tab completion + the candidate hint row. */
  readonly commands?: readonly string[];
  /** Slash commands with summaries — drives the vertical dropdown menu. Falls back to `commands`. */
  readonly commandEntries?: readonly SlashMenuEntry[];
  /**
   * Value lists known only at run time, keyed by command (`/model` → the ids this session can switch to).
   * They open the same value picker as the built-in lists (`/effort`, `/theme`, …).
   */
  readonly argumentChoices?: SlashArgSources;
  /**
   * The names the chat answers that no list offers: the maintainer commands and their aliases (the menus, palette and Tab
   * completion offer them only with OMEGA_MAINTAINER=1; OT-FIX-TUI-1-d) and the hidden retired names (`/profile`, `/yolo`).
   * Enter runs each exactly as typed — never the listed command it prefixes — and none shows "No command".
   */
  readonly unlistedCommandTokens?: readonly string[];
  /**
   * Lists a directory's entries (governed by the mention sandbox) for `@`-path completion (I4). When
   * absent, the `@`-mention dropdown is simply never shown — typed `@paths` still attach on submit.
   */
  readonly listPathEntries?: ChatCompletionListPathEntries;
  /** Whether this controller can accept local file attachments. Defaults to true for local TUI mounts. */
  readonly attachmentsEnabled?: boolean;
  /**
   * Keep the terminal's own cursor visible at the insertion point (the hardware cursor option that
   * `/access on` turns on), for screen magnifiers and readers that follow the cursor.
   */
  readonly hardwareCursor?: boolean;
  /** Terminal width — sizes the bordered input box to fill the row. */
  readonly columns?: number;
  /**
   * Rows the whole composer (its menus and hints, box and key hints) may take; App derives it from the
   * measured layout (see `useLiveBlockBudget`). The draft gets what its own chrome leaves, and a taller
   * draft scrolls to keep the cursor in view. Omitted ⇒ no cap.
   */
  readonly maxRows?: number;
  /**
   * I7 — reports reverse-history-search open/closed so App's global handler can stand down (Esc and
   * Ctrl-G belong to the search while it's active; Ink runs every active useInput for each key).
   */
  readonly onHistorySearchActive?: (active: boolean) => void;
  /**
   * I6 — Ctrl-V: read the system clipboard. Text inserts at the cursor; an image inserts an `@path`
   * mention (the submit path attaches it as a real file). Absent ⇒ Ctrl-V is inert (tests, no TTY).
   */
  readonly readClipboard?: TuiClipboardReader;
  /** K2 — vim mode (`/vim`). Esc → NORMAL (motions/operators), i/a/… → back to INSERT. */
  readonly vimEnabled?: boolean;
  /** K1 — rebindable chord for reverse history search (default ctrl+r). */
  readonly historySearchBinding?: KeyBindingSpec;
  /** The text a history entry is searched by (App expands paste tokens so their content matches). */
  readonly historySearchText?: HistorySearchText;
  /** K1 — rebindable chord for the clipboard paste (default ctrl+v). */
  readonly clipboardBinding?: KeyBindingSpec;
  /**
   * W1-13 — a big paste just collapsed into an atomic `[pasted N lines — sent in full]` token; the
   * payload is reported here so App's ledger can expand it back at submit. Absent ⇒ big pastes
   * insert verbatim (no ledger to keep the token's promise true).
   */
  readonly onPasteCollapsed?: (paste: CollapsedPaste) => void;
  /**
   * A history move put a line in the composer: ↑/↓ or a ⌃R accept landed on a history `entry`, or ↓
   * walked back to the parked `draft`. Fired after `onChange`. Only these are recalls; an edit that
   * happens to produce a remembered line is not.
   */
  readonly onHistoryRecall?: (recall: ComposerHistoryRecall) => void;
  /**
   * W2-13 — a bare `?` typed into an EMPTY composer pops the state-aware quick-help sheet. Only an
   * empty buffer triggers it (a `?` mid-text is left untouched); absent ⇒ `?` types verbatim.
   */
  readonly onQuickHelp?: () => void;
  /**
   * The composer just USED an Esc for itself — closed a dropdown or panel, cleared a lone `/`/`@`
   * trigger, or left vim INSERT. App runs its own Esc (interrupt a turn, clear a draft) on the same
   * keypress, in an order Ink does not fix, so it asks after the fact and stands down.
   */
  readonly onEscapeConsumed?: () => void;
  /**
   * Ctrl-D on an EMPTY draft (EOF). The composer decides on the draft as it was before the key, so a
   * Ctrl-D that deletes the last character never also ends the session. Absent ⇒ Ctrl-D is inert there.
   */
  readonly onEndOfInput?: () => void;
  /**
   * F2 — a line App put back into the composer because the command registry did not know its first
   * token (`/fix the bug`). While the draft is still exactly this text, the footer offers ⏎ to send
   * it as a message and Enter does that.
   */
  readonly messageDraft?: string;
}

export type ComposerHistoryRecall =
  | { readonly kind: "entry"; readonly line: string; readonly fromDraft: boolean }
  | { readonly kind: "draft"; readonly line: string };

const DEFAULT_SEARCH_BINDING: KeyBindingSpec = { ctrl: true, meta: false, input: "r" };
const DEFAULT_CLIPBOARD_BINDING: KeyBindingSpec = { ctrl: true, meta: false, input: "v" };
/** One shared empty list, so an absent `unlistedCommandTokens` keeps the known-token memo stable. */
const NO_UNLISTED_COMMAND_TOKENS: readonly string[] = [];
/** The same for an absent `history`, which the recent-use memo reads. */
const NO_HISTORY: readonly string[] = [];

/** How long after an early paste flush later chunks still count as that paste (ms); see `pasteRecoveryUntil`. */
const PASTE_RECOVERY_MS = 1_000;

/** How many un-echoed emissions the composer remembers; see `emittedRef`. Bounded, never grows. */
const EMITTED_MEMORY = 64;

/** The result of folding one keypress over the composer's editable state. */
export interface ComposerKeyResult {
  readonly value: string;
  readonly historyIndex: number;
  /** Cursor index into `value` (0..length) after the key. */
  readonly cursor: number;
  /** When set, the user pressed Return to submit this exact text. */
  readonly submit?: string;
  /**
   * W1-13 — when set, this keypress was a big paste that collapsed into an atomic token: `value`
   * holds the token, this holds the payload. The shell reports it up so App's ledger can swap the
   * payload back in at submit ("sent in full" stays true).
   */
  readonly collapsedPaste?: CollapsedPaste;
  /**
   * W4-06 — text this keypress cut from the line (`⌃K`/`⌃U`/`⌃W`). The shell pushes it onto the
   * Emacs-style kill ring so `⌃Y` can yank it back (even after a submit). Absent when the key removed
   * nothing (e.g. `⌃K` at end-of-line) so a blank entry never shadows a real cut.
   */
  readonly killed?: string;
  /**
   * W5-01 — the live draft this keypress PARKED so history recall could borrow the line. Threaded
   * back through {@link ComposerState.draft} on the next keypress and given back when ↓ walks past the
   * newest entry; see the rationale there.
   */
  readonly draft?: string;
}

/** Start index of the line containing `c` (after the previous newline, or 0). */
function lineStart(v: string, c: number): number {
  const nl = v.lastIndexOf("\n", c - 1);
  return nl === -1 ? 0 : nl + 1;
}
/** End index of the line containing `c` (the next newline, or end of value). */
function lineEnd(v: string, c: number): number {
  const nl = v.indexOf("\n", c);
  return nl === -1 ? v.length : nl;
}
/** Same visual column on the previous logical line, clamped to that line's display width.
 *  End-of-line stays end-of-line so ↑ then ↓ on uneven lines does not lose the tail. */
function cursorOnPreviousLine(v: string, c: number): number {
  const start = lineStart(v, c);
  if (start === 0) return c;
  const prevStart = lineStart(v, start - 1);
  const prevEnd = start - 1;
  if (c === lineEnd(v, c)) return prevEnd;
  const thisLine = v.slice(start, lineEnd(v, c));
  const prevLine = v.slice(prevStart, prevEnd);
  return prevStart + indexAtDisplayCol(prevLine, displayColAtIndex(thisLine, c - start));
}

/** Same visual column on the next logical line, clamped to that line's display width. */
function cursorOnNextLine(v: string, c: number): number {
  const start = lineStart(v, c);
  const end = lineEnd(v, c);
  if (end >= v.length) return c;
  const nextStart = end + 1;
  const nextEnd = lineEnd(v, nextStart);
  if (c === end) return nextEnd;
  const thisLine = v.slice(start, end);
  const nextLine = v.slice(nextStart, nextEnd);
  return nextStart + indexAtDisplayCol(nextLine, displayColAtIndex(thisLine, c - start));
}

interface WrappedLine {
  readonly rows: readonly string[];
  readonly starts: readonly number[];
  /** The last row fills the width, so a caret at the line's end sits on a fresh row of its own. */
  readonly lastFull: boolean;
}

function wrapLine(line: string, width: number): WrappedLine {
  const rows = wrapByDisplayWidth(line, width);
  const starts: number[] = [];
  let acc = 0;
  for (const row of rows) {
    starts.push(acc);
    acc += row.length;
  }
  return { rows, starts, lastFull: line.length > 0 && displayWidth(rows[rows.length - 1] ?? "") >= width };
}

/** The row (as {@link composerVisualLines} draws it) and display column of index `col` in a wrapped line. */
function wrappedCaret(w: WrappedLine, col: number, lineLength: number): { readonly row: number; readonly cells: number } {
  if (col === lineLength && w.lastFull) return { row: w.rows.length, cells: 0 };
  let row = w.rows.length - 1;
  for (let i = 0; i < w.rows.length; i += 1) {
    if (col < (w.starts[i] ?? 0) + (w.rows[i]?.length ?? 0)) { row = i; break; }
  }
  return { row, cells: displayColAtIndex(w.rows[row] ?? "", col - (w.starts[row] ?? 0)) };
}

/** Index in the wrapped line for display column `cells` on `row`, kept on that row. */
function wrappedIndex(w: WrappedLine, row: number, cells: number): number {
  const text = w.rows[row] ?? "";
  let idx = indexAtDisplayCol(text, cells);
  // The end of a row that is followed by another row is drawn at the start of the next one.
  if (idx >= text.length && text.length > 0 && (row < w.rows.length - 1 || w.lastFull)) {
    idx = graphemeBefore(text, text.length);
  }
  return (w.starts[row] ?? 0) + idx;
}

/**
 * ↑/↓ one soft-wrapped row at the same display column, crossing into the previous/next logical line,
 * or `undefined` on the draft's first (↑) / last (↓) row. Rows match {@link composerVisualLines}.
 * A caret at a line's end that lands on the last row of the other line stays at its end, as
 * {@link cursorOnPreviousLine} does.
 */
function cursorOnWrappedRow(v: string, c: number, width: number, dir: -1 | 1): number | undefined {
  const start = lineStart(v, c);
  const end = lineEnd(v, c);
  const here = wrapLine(v.slice(start, end), width);
  const caret = wrappedCaret(here, c - start, end - start);
  const inLine = caret.row + dir;
  if (inLine >= 0 && inLine < here.rows.length) return start + wrappedIndex(here, inLine, caret.cells);
  if (dir < 0 && start === 0) return undefined;
  if (dir > 0 && end >= v.length) return undefined;
  const otherStart = dir < 0 ? lineStart(v, start - 1) : end + 1;
  const otherEnd = dir < 0 ? start - 1 : lineEnd(v, end + 1);
  const other = wrapLine(v.slice(otherStart, otherEnd), width);
  const row = dir < 0 ? other.rows.length - 1 : 0;
  if (c === end && row === other.rows.length - 1) return otherEnd;
  return otherStart + wrappedIndex(other, row, caret.cells);
}

/**
 * W1-13 — a vertical move never leaves the caret inside a paste token (typing there would break the token,
 * and its payload would not be swapped back at submit): ↑ snaps to the token's start, ↓ to its end, so the
 * caret still moves the way it was going.
 */
function snapOutOfToken(v: string, c: number, dir: -1 | 1): number {
  const span = placeholderSpanAfter(v, c);
  if (span === undefined || span.start === c) return c;
  return dir < 0 ? span.start : span.end;
}

function hasNonAscii(input: string): boolean {
  return [...input].some((ch) => (ch.codePointAt(0) ?? 0) > 127);
}

/** Start index of the grapheme immediately BEFORE `c` (0 at the start; snaps into a cluster). */
export function graphemeBefore(v: string, c: number): number {
  let prev = 0;
  for (const seg of GRAPHEMES.segment(v)) {
    if (seg.index >= c) break;
    prev = seg.index;
  }
  return prev;
}
/** End index of the grapheme containing (or starting at) `c` — the ← of the next cluster boundary. */
function graphemeAfter(v: string, c: number): number {
  for (const seg of GRAPHEMES.segment(v)) {
    const end = seg.index + seg.segment.length;
    if (end > c) return end;
  }
  return v.length;
}

/**
 * I5 — the insertable text when `input` is a PASTE chunk. Ink coalesces a paste into ONE `useInput`
 * call carrying the whole text, so without this a multi-line paste hits the control-char filter in
 * {@link isPrintable} and silently vanishes (and a chunk-leading `\r` could submit early). A chunk
 * qualifies when it's multi-char and, after stripping bracketed-paste markers (terminals/tmux with
 * mode 2004 enabled globally), contains newlines/tabs but no other control bytes. Plain printable
 * runs return `undefined` — they use the standard insert path. CRLF/CR normalize to `\n`.
 */
export function pasteChunkText(input: string): string | undefined {
  if (input.length < 2) return undefined;
  const stripped = input.replace(/\x1b?\[20[01]~/g, "");
  if (stripped.length === 0) return undefined;
  const hasBadControl = [...stripped].some((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return (code < 0x20 && ch !== "\n" && ch !== "\r" && ch !== "\t") || code === 0x7f;
  });
  if (hasBadControl) return undefined;
  if (!/[\r\n\t]/.test(stripped)) return undefined;
  return stripped.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}
function clampCursor(v: string, c: number | undefined): number {
  return Math.max(0, Math.min(v.length, c ?? v.length));
}

/** The minimal slice of Ink's `Key` that the reducer reads. Keeps the reducer testable in isolation. */
export interface ComposerKey {
  readonly return: boolean;
  readonly shift: boolean;
  readonly backspace: boolean;
  readonly delete: boolean;
  readonly upArrow: boolean;
  readonly downArrow: boolean;
  readonly leftArrow: boolean;
  readonly rightArrow: boolean;
  readonly ctrl: boolean;
  readonly meta: boolean;
  readonly tab: boolean;
  readonly escape: boolean;
  /** Home (Ink names every common encoding: `ESC[H`, `ESC OH`, `ESC[1~`, `ESC[7~`). Optional: older callers omit it. */
  readonly home?: boolean;
  /** End (`ESC[F`, `ESC OF`, `ESC[4~`, `ESC[8~`). */
  readonly end?: boolean;
  /** Kitty protocol Super/Cmd modifier (must never fall through to printable text insertion). */
  readonly super?: boolean;
  /** Kitty protocol Hyper modifier (must never fall through to printable text insertion). */
  readonly hyper?: boolean;
  /** Kitty protocol key event type (`release` events must never fire edits or submits). */
  readonly eventType?: "press" | "repeat" | "release";
}

export interface ComposerState {
  readonly value: string;
  /**
   * Cursor into `history`, counted from the END (0 = no history selected / live edit,
   * 1 = most-recent entry, 2 = the one before, …). Bounded by `history.length`.
   */
  readonly historyIndex: number;
  /** Cursor index into `value` (0..length). Omitted ⇒ treated as end-of-value (back-compat). */
  readonly cursor?: number;
  /**
   * W5-01 — the draft the user was WRITING when they reached for history, parked while an older entry
   * borrows the line.
   *
   * History recall overwrites the composer, so without somewhere to park it the half-written thought
   * is destroyed the moment ↑ is pressed — and ↓ back past the newest entry used to hard-code the
   * empty string, so the way back was a blank line rather than the sentence. Measured on the real TUI
   * through the PTY harness: typing `half-written thought I still want`, ↑, ↓ left an EMPTY composer.
   * Every shell the operator already knows (readline, zsh, fish) gives that line back, and so does
   * every reference agent CLI, so its loss reads as the terminal eating input.
   *
   * Omitted ⇒ nothing parked (a fresh prompt, or a draft the user has since edited), and ↓ past the
   * newest entry clears the line exactly as before.
   */
  readonly draft?: string;
}

/**
 * The key shape the composer's handler reads. Ink's `Key` is structurally wider (kitty-protocol
 * modifiers etc.); this is the slice the body actually touches, which lets the decoder synthesize
 * keys for the events it resolves (a paste carries no modifiers; a coalesced submit is a Return).
 */
export type InputKey = ComposerKey & Record<string, unknown>;

/** No modifier at all — what a paste or a decoded text run arrives with. */
const PLAIN_KEY: InputKey = {
  return: false, shift: false, backspace: false, delete: false,
  upArrow: false, downArrow: false, leftArrow: false, rightArrow: false,
  ctrl: false, meta: false, tab: false, escape: false
};
/** A synthesized Return, used when the terminal coalesced Enter into the text chunk. */
const RETURN_KEY: InputKey = { ...PLAIN_KEY, return: true };
/** A synthesized Tab, for a Tab a fast typist's terminal delivered inside a text chunk (`/mo⇥`). */
const TAB_KEY: InputKey = { ...PLAIN_KEY, tab: true };
/** Shift+Return — CSI / ESC-CR newline sequences decode to this so they never submit or type CSI. */
const NEWLINE_KEY: InputKey = { ...PLAIN_KEY, return: true, shift: true };

/**
 * The command needs something after its name before it can do its job — a required argument, or a value
 * list the composer offers next (`/effort`, `/theme`). Enter on such a row fills `/name ` and opens that
 * step rather than running the command bare. Run-time lists (`/model` ids) do not count: `/model` bare
 * opens the full picker, which is what Enter should do.
 */
function slashCommandWantsArgument(entry: SlashMenuEntry): boolean {
  return slashCommandRequiresArgument(entry) || slashArgChoices(entry.name).length > 0;
}

/** A printable run is any non-empty input that isn't an escape/control sequence. */
function isPrintable(input: string): boolean {
  if (input.length === 0) {
    return false;
  }
  // Reject C0 controls and the lone DEL byte (backspace arrives as \x7f on many terminals).
  return ![...input].some((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });
}

/**
 * Pure key-handling for the composer. Given the current editable state and a keypress, returns the
 * next state (and a `submit` payload when Return commits the line). This is the unit-tested core; the
 * component is a thin shell that wires `useInput` + callbacks to this function.
 *
 * Semantics:
 *  - printable chars → appended to value
 *  - paste chunks (multi-char with newlines/tabs) → inserted verbatim at the cursor (I5)
 *  - Backspace/Delete → remove the grapheme before the cursor (I11)
 *  - Return → newline when `key.shift` OR value ends with a backslash; otherwise submit + clear
 *  - Up/Down → move between lines (and, with `wrapWidth`, wrapped rows) of a draft; on the first/last, cycle `history`
 *  - Ctrl+U → clear the line
 * Any edit resets the history cursor so the next Up starts from the newest entry again.
 */
export function applyComposerKey(
  state: ComposerState,
  input: string,
  key: ComposerKey,
  history: readonly string[],
  commands: readonly string[] = [],
  options: {
    readonly collapsePastes?: boolean;
    readonly forcePaste?: boolean;
    readonly wrapWidth?: number;
  } = {}
): ComposerKeyResult {
  const result = applyComposerKeyStep(state, input, key, history, commands, options);
  // W5-01 — carry the parked draft across every key that is not itself a history move. Doing it here,
  // once, rather than at each of the reducer's ~25 return sites is what makes the parking survive the
  // keys a user actually presses while a recalled entry is on the line (←/→, ⌃A, ⌃E, Esc): those
  // return early, and a stash threaded by hand would have been dropped by the first of them, putting
  // the draft-eating behaviour right back for anyone who did more than press ↑ and ↓ in a row.
  //
  // The stash is deliberately NOT carried once `historyIndex` is back to 0 — that means either the
  // draft was just restored, or the user edited the recalled line and now owns it.
  if (result.draft !== undefined || result.historyIndex === 0 || state.draft === undefined) {
    return result;
  }
  return { ...result, draft: state.draft };
}

function applyComposerKeyStep(
  state: ComposerState,
  input: string,
  key: ComposerKey,
  history: readonly string[],
  commands: readonly string[] = [],
  options: {
    /**
     * W1-13 — collapse big pastes into atomic tokens. OPT-IN (the shell enables it only when an
     * `onPasteCollapsed` listener exists): without a ledger listener the payload would be dropped
     * and the token's "sent in full" would be a lie, so the fail-safe default inserts verbatim.
     */
    readonly collapsePastes?: boolean;
    /**
     * T2 — the terminal PROVED this input is pasted content (it arrived between bracketed-paste
     * markers), so insert it verbatim without consulting {@link pasteChunkText}. That heuristic can
     * only see one chunk at a time and cannot recognise a single-line paste at all, which is how a
     * pasted prompt used to reach the model as the bare marker `[201~`.
     */
    readonly forcePaste?: boolean;
    /** Text cells per composer row; when set, ↑/↓ first move between the soft-wrapped rows of a line. */
    readonly wrapWidth?: number;
  } = {}
): ComposerKeyResult {
  const { value, historyIndex } = state;
  const collapsePastes = options.collapsePastes === true;
  const cursor = clampCursor(value, state.cursor);
  const keep: ComposerKeyResult = { value, historyIndex, cursor };

  if (key.eventType === "release" || isKittyKeyReleaseSequence(input)) {
    return keep;
  }

  // Tab: complete a slash command (longest common prefix, or the unique match + space). Shift+Tab is NOT
  // completion — it's the global permission-mode cycle (Phase W), so let it fall through to App's handler.
  if (key.tab && !key.shift) {
    if (value.startsWith("/") && !/\s/.test(value)) {
      const completed = completeSlash(value, commands).value;
      return { value: completed, historyIndex: 0, cursor: completed.length };
    }
    return keep;
  }

  // I5 — paste chunks insert verbatim at the cursor (see pasteChunkText). Checked before the key
  // handlers below: a paste carries no key flags, and this keeps a `\r`-bearing chunk away from the
  // Return path entirely. W1-13 — a BIG paste collapses to one atomic token instead; the payload
  // rides in `collapsedPaste` for App's submit-time expansion.
  if (!key.ctrl && !key.meta) {
    const pasted = options.forcePaste === true ? input : pasteChunkText(input);
    if (pasted !== undefined) {
      const collapsed = collapsePastes ? collapsePaste(pasted, value) : undefined;
      const insert = collapsed?.placeholder ?? pasted;
      const next = value.slice(0, cursor) + insert + value.slice(cursor);
      const result: ComposerKeyResult = { value: next, historyIndex: 0, cursor: cursor + insert.length };
      return collapsed !== undefined ? { ...result, collapsedPaste: collapsed } : result;
    }
  }

  // Home / End: the line's start / end, like ⌃A / ⌃E; with Ctrl, the whole draft's. Checked before the
  // ⌃U branch below — Ctrl+Home arrives with an empty `input` and `ctrl` set, which that branch reads
  // as ⌃U and used to DELETE the line. (flow-kill-yank-undo: Home and End were ignored, so text meant
  // for the end of the line was typed wherever the cursor happened to be.)
  if (key.home === true) { return { value, historyIndex, cursor: key.ctrl ? 0 : lineStart(value, cursor) }; }
  if (key.end === true) { return { value, historyIndex, cursor: key.ctrl ? value.length : lineEnd(value, cursor) }; }
  // Readline cursor/edit keys (cursor-aware).
  if (key.ctrl && input === "a") { return { value, historyIndex, cursor: lineStart(value, cursor) }; }
  if (key.ctrl && input === "e") { return { value, historyIndex, cursor: lineEnd(value, cursor) }; }
  // Word motion: ⌃←/⌃→, ⌥←/⌥→, and the ⌥B/⌥F macOS terminals send for Option+arrows. These used to
  // move ONE character (or nothing, for ⌥B/⌥F), unlike every shell and editor the operator knows.
  if (isWordLeftChord(input, key)) { return { value, historyIndex, cursor: wordLeft(value, cursor) }; }
  if (isWordRightChord(input, key)) { return { value, historyIndex, cursor: wordRight(value, cursor) }; }
  // ⌃W and ⌥⌫ delete the word before the cursor. A paste token counts as ONE word: cutting it in
  // half left a fragment the submit-time expansion could not match, so the payload was dropped.
  if ((key.ctrl && input === "w") || isWordDeleteChord(key)) {
    const ws = wordLeft(value, cursor);
    const killed = value.slice(ws, cursor); // W4-06 — the cut word feeds the kill ring
    const next: ComposerKeyResult = { value: value.slice(0, ws) + value.slice(cursor), historyIndex: 0, cursor: ws };
    return killed.length > 0 ? { ...next, killed } : next;
  }
  if (key.ctrl && input === "k") {
    const le = lineEnd(value, cursor);
    const killed = value.slice(cursor, le); // W4-06 — the cut tail feeds the kill ring
    const next: ComposerKeyResult = { value: value.slice(0, cursor) + value.slice(le), historyIndex: 0, cursor };
    return killed.length > 0 ? { ...next, killed } : next;
  }
  // Ctrl+D deletes the grapheme (or paste token) under the cursor. On an empty draft the component reports EOF.
  if (key.ctrl && !key.meta && input === "d") {
    if (cursor >= value.length) { return keep; }
    const end = placeholderSpanAfter(value, cursor)?.end ?? graphemeAfter(value, cursor);
    return { value: value.slice(0, cursor) + value.slice(end), historyIndex: 0, cursor };
  }

  // Ctrl+U: delete from line-start to the cursor (clears the line when the cursor is at the end).
  if (key.ctrl && (input === "u" || input === "")) {
    const ls = lineStart(value, cursor);
    const killed = value.slice(ls, cursor); // W4-06 — the cut head feeds the kill ring
    const next: ComposerKeyResult = { value: value.slice(0, ls) + value.slice(cursor), historyIndex: 0, cursor: ls };
    return killed.length > 0 ? { ...next, killed } : next;
  }

  // Ctrl+J inserts a newline: legacy terminals deliver raw LF (`\n`, caught in `useInput` below),
  // while Kitty keyboard mode sends CSI-u `106;5u` (`input: "j", key.ctrl: true`).
  if (key.ctrl && !key.meta && !key.shift && input.toLowerCase() === "j") {
    const next = value.slice(0, cursor) + "\n" + value.slice(cursor);
    return { value: next, historyIndex: 0, cursor: cursor + 1 };
  }

  // xterm modifyOtherKeys / kitty CSI for Shift+Enter or Alt+Enter. Ink strips ESC, so the chunk is
  // often `[27;2;13~` / `[13;2u` with NO return/shift flags — without this it types as literal text.
  if (isComposerNewlineSequence(input)) {
    const next = value.slice(0, cursor) + "\n" + value.slice(cursor);
    return { value: next, historyIndex: 0, cursor: cursor + 1 };
  }

  // Return: newline vs. submit. Newline on Shift+Return OR Option/Alt+Return OR a trailing backslash.
  // CRITICAL (2026-07-14): most terminals do NOT send a distinguishable Shift+Enter — it arrives byte-
  // identical to plain Enter — so `key.shift` alone silently failed and the draft submitted instead of
  // newlining (owner report: "newline didn't work"). Option/Alt+Enter (`key.meta`, an ESC+CR sequence)
  // IS distinguishable across iTerm2/Terminal.app/most emulators, so it's the reliable newline key.
  if (key.return) {
    if (key.shift || key.meta || value.endsWith("\\")) {
      const next = value.slice(0, cursor) + "\n" + value.slice(cursor);
      return { value: next, historyIndex: 0, cursor: cursor + 1 };
    }
    return { value: "", historyIndex: 0, cursor: 0, submit: value };
  }

  // Erase the char BEFORE the cursor. Both `backspace` AND `delete` map here on purpose: Ink 6 reports the
  // physical Backspace key (which sends DEL / `\x7f` on macOS + most terminals) as `key.delete`, and only
  // ctrl-h (`\x08`) as `key.backspace` — and it gives a TRUE forward-delete key (`\x1b[3~`) the identical
  // `key.delete` with no distinguishing `input`, so the two cannot be told apart. The erase key working is
  // non-negotiable; forward-delete-at-cursor is the rare loss. (Still cursor-aware: deletes wherever the
  // cursor sits, not just the last char.)
  if (key.backspace || key.delete) {
    if (cursor === 0) { return keep; }
    // W1-13 — a paste token deletes as ONE unit (its payload text was never in the draft).
    const tokenSpan = placeholderSpanBefore(value, cursor);
    if (tokenSpan !== undefined) {
      return { value: value.slice(0, tokenSpan.start) + value.slice(tokenSpan.end), historyIndex: 0, cursor: tokenSpan.start };
    }
    const start = graphemeBefore(value, cursor);
    return { value: value.slice(0, start) + value.slice(cursor), historyIndex: 0, cursor: start };
  }

  // Left/Right move the cursor within the value (I11: by grapheme, so emoji/flags are one step;
  // W1-13: a paste token is one step too — the cursor never lands inside it).
  if (key.leftArrow) {
    const tokenSpan = placeholderSpanBefore(value, cursor);
    return { value, historyIndex, cursor: tokenSpan !== undefined ? tokenSpan.start : cursor === 0 ? 0 : graphemeBefore(value, cursor) };
  }
  if (key.rightArrow) {
    const tokenSpan = placeholderSpanAfter(value, cursor);
    return { value, historyIndex, cursor: tokenSpan !== undefined ? tokenSpan.end : cursor >= value.length ? value.length : graphemeAfter(value, cursor) };
  }

  // Multiline first, history second — including a RECALLED multiline history entry. ↑ used to
  // always load older history, which wiped the draft the operator was still editing (Option/Alt+Enter
  // then ↑ to fix the previous line) AND jumped off a recalled multi-line prompt before they could
  // move between its lines. While the cursor is not on the first/last logical line, ↑/↓ keep the
  // text and move; only the first line's ↑ and the last line's ↓ walk the history list.
  const wrapWidth = options.wrapWidth !== undefined && options.wrapWidth > 0 ? options.wrapWidth : undefined;
  if (key.upArrow) {
    if (wrapWidth !== undefined) {
      const rowAbove = cursorOnWrappedRow(value, cursor, wrapWidth, -1);
      if (rowAbove !== undefined) { return { value, historyIndex, cursor: snapOutOfToken(value, rowAbove, -1) }; }
    } else if (lineStart(value, cursor) > 0) {
      return { value, historyIndex, cursor: snapOutOfToken(value, cursorOnPreviousLine(value, cursor), -1) };
    }
    if (history.length === 0) { return keep; }
    // Already on the oldest entry: nothing older to load, so the cursor stays where it is.
    if (historyIndex >= history.length) { return keep; }
    const nextIndex = Math.min(historyIndex + 1, history.length);
    const entry = history[history.length - nextIndex] ?? value;
    // W5-01 — the FIRST ↑ parks the live draft; later ↑s carry the one already parked.
    const parked = historyIndex === 0 ? value : state.draft;
    return {
      value: entry,
      historyIndex: nextIndex,
      cursor: entry.length,
      ...(parked !== undefined ? { draft: parked } : {})
    };
  }
  if (key.downArrow) {
    if (wrapWidth !== undefined) {
      const rowBelow = cursorOnWrappedRow(value, cursor, wrapWidth, 1);
      if (rowBelow !== undefined) { return { value, historyIndex, cursor: snapOutOfToken(value, rowBelow, 1) }; }
    } else if (lineEnd(value, cursor) < value.length) {
      return { value, historyIndex, cursor: snapOutOfToken(value, cursorOnNextLine(value, cursor), 1) };
    }
    if (historyIndex <= 0) { return { value, historyIndex: 0, cursor }; }
    const nextIndex = historyIndex - 1;
    if (nextIndex === 0) {
      // W5-01 — walking back past the newest entry returns to the LIVE line, which is the draft the
      // first ↑ parked. It used to hard-code `""`, so the trip through history destroyed it.
      const restored = state.draft ?? "";
      return { value: restored, historyIndex: 0, cursor: restored.length };
    }
    const entry = history[history.length - nextIndex] ?? value;
    return { value: entry, historyIndex: nextIndex, cursor: entry.length };
  }

  // IME: some terminals deliver a composed CJK/emoji run with `key.meta` set (the compose
  // key rides along). Option+ASCII stays ignored — App owns alt+, / alt+. / alt+↑ — but a
  // non-ASCII printable run with meta is composition, not a chord.
  if (key.meta && !key.ctrl && !key.escape && isPrintable(input) && hasNonAscii(input)) {
    const next = value.slice(0, cursor) + input + value.slice(cursor);
    return { value: next, historyIndex: 0, cursor: cursor + input.length };
  }

  // Ignore unhandled control/meta combos (Ctrl-C interrupt, Ctrl-X session-picker, Ctrl-P palette, … are
  // owned by App's global handler). Without the `key.ctrl` guard these fell through to `isPrintable` and
  // inserted a stray letter (e.g. Ctrl-C left a "c" in the buffer). The Composer's OWN readline combos
  // (Ctrl-A/E/W/K/U) are handled above, so they're unaffected.
  if (key.escape || key.meta || key.ctrl || key.super || key.hyper) { return keep; }

  // Printable input → insert at the cursor. W1-13 — a huge single-line paste has no newlines/tabs
  // (so it missed pasteChunkText above) and lands here as one multi-char chunk: collapse it too.
  if (isPrintable(input)) {
    const collapsed = collapsePastes ? collapsePaste(input, value) : undefined;
    if (collapsed !== undefined) {
      const next = value.slice(0, cursor) + collapsed.placeholder + value.slice(cursor);
      return { value: next, historyIndex: 0, cursor: cursor + collapsed.placeholder.length, collapsedPaste: collapsed };
    }
    const next = value.slice(0, cursor) + input + value.slice(cursor);
    return { value: next, historyIndex: 0, cursor: cursor + input.length };
  }

  return keep;
}

/**
 * Controlled multiline terminal input. Renders a prompt prefix, the current value (prefix on the
 * first line, indented continuations), a muted placeholder when empty, a blinking cursor block, and a
 * muted keybinding hint row underneath.
 */
export const Composer = memo(function Composer({
  theme,
  value: propValue = "",
  draftStore,
  uncontrolledDraft = false,
  onChange,
  onSubmit,
  placeholder = "",
  busy = false,
  modelTurnSteerable = true,
  answeringQuestion = false,
  history = NO_HISTORY,
  commands = [],
  commandEntries = [],
  argumentChoices,
  unlistedCommandTokens = NO_UNLISTED_COMMAND_TOKENS,
  listPathEntries,
  columns,
  maxRows,
  onHistorySearchActive,
  readClipboard,
  vimEnabled = false,
  historySearchBinding = DEFAULT_SEARCH_BINDING,
  historySearchText,
  clipboardBinding = DEFAULT_CLIPBOARD_BINDING,
  onPasteCollapsed,
  onHistoryRecall,
  onQuickHelp,
  onEscapeConsumed,
  onEndOfInput,
  messageDraft,
  attachmentsEnabled = true,
  hardwareCursor = false,
  slashArgChoiceOverrides
}: ComposerProps) {
  const useExternalDraft = draftStore !== undefined && uncontrolledDraft;
  const externalValue = useSyncExternalStore(
    useExternalDraft ? draftStore.subscribe : NOOP_SUBSCRIBE,
    useExternalDraft ? draftStore.getPaintedText : EMPTY_STRING_SNAPSHOT,
  );
  const value = useExternalDraft ? externalValue : propValue;
  const lastEditAtRef = useRef(Date.now());
  const prevValueForBlinkRef = useRef(value);
  const wakeCaretRef = useRef<(() => void) | undefined>(undefined);
  if (prevValueForBlinkRef.current !== value) {
    prevValueForBlinkRef.current = value;
    lastEditAtRef.current = Date.now();
    wakeCaretRef.current?.();
  }
  const [historyIndex, setHistoryIndexState] = useState(0);
  const cursorRowRef = useRef<DOMElement | null>(null);
  const [cursorOn, setCursorOn] = useState(true);
  const [cursor, setCursorState] = useState(value.length);
  // Every `useLiveState` below is state a KEYPRESS FOLDS — held ↓ in a dropdown, a burst of query
  // characters, a vim operator — so each keypress must read what the previous one wrote, not what
  // React last painted. `pathEntries` and `cursorOn` are paint-only and stay plain state.
  const [menuSel, setMenuSel, liveMenuSel] = useLiveState(0);
  // OMEGA-QA-041 — whether the user has moved the slash-menu highlight for the CURRENT query.
  // Enter may only run a highlighted row the user actually chose; otherwise it runs what they typed.
  const [, setMenuNavigated, liveMenuNavigated] = useLiveState(false);
  const [menuDismissed, setMenuDismissed, liveMenuDismissed] = useLiveState(false);
  const [slashCategory, setSlashCategory, liveSlashCategory] = useLiveState<string | undefined>(undefined);
  const [slashNoMatchSel, setSlashNoMatchSel, liveSlashNoMatchSel] = useLiveState(0);
  // GATE-TUI-001..004 — did the operator MOVE the highlight on the no-match panel? Enter applies a
  // suggestion only when they did; otherwise it runs what they typed.
  const [, setSlashNoMatchNavigated, liveSlashNoMatchNavigated] = useLiveState(false);
  const [slashArgSel, setSlashArgSel, liveSlashArgSel] = useLiveState(0);
  const [slashArgDismissed, setSlashArgDismissed, liveSlashArgDismissed] = useLiveState(false);
  // Did the user MOVE the value-picker highlight for the current value query? Enter runs the chosen
  // value only then; otherwise it runs what was typed (see `resolveSlashArgEnter`).
  const [, setSlashArgNavigated, liveSlashArgNavigated] = useLiveState(false);
  const [mentionSel, setMentionSel, liveMentionSel] = useLiveState(0);
  const [mentionDismissed, setMentionDismissed, liveMentionDismissed] = useLiveState(false);
  const [pathEntries, setPathEntries] = useState<readonly ChatCompletionPathEntry[]>([]);
  // A one-line footer message about the LAST key (e.g. an empty ⌃V); cleared by the next key.
  const [footerNotice, setFooterNotice] = useState<string | undefined>(undefined);
  // I7 — reverse history search; `undefined` = inactive. While set, the search owns the keyboard.
  const [historySearch, setHistorySearch, liveHistorySearch] = useLiveState<HistorySearchState | undefined>(undefined);
  const searchActive = historySearch !== undefined;
  useEffect(() => { onHistorySearchActive?.(searchActive); }, [searchActive, onHistorySearchActive]);
  // K2 — vim modal state (INSERT behaves exactly like the non-vim composer).
  const [vim, setVim, liveVim] = useLiveState<VimState>(VIM_INSERT);
  // Clamp the cursor to the current value (it may have changed via the controlled `value` prop).
  const curCursor = Math.min(cursor, value.length);
  /** First visual line drawn when the draft is taller than its rows (see {@link composerViewport}). */
  const viewportStart = useRef(0);
  // Rows the composer takes besides its draft lines (menus, hints, borders, key hints). Measured after each
  // of its own commits: a menu opens inside the composer, with no App commit to re-measure it.
  const outerRef = useRef<DOMElement | null>(null);
  const draftRowsRef = useRef<DOMElement | null>(null);
  const [ownChromeRows, setOwnChromeRows] = useState(COMPOSER_BOX_CHROME_ROWS);
  useLayoutEffect(() => {
    if (outerRef.current === null || draftRowsRef.current === null) return;
    const measured = Math.max(0, measureElement(outerRef.current).height - measureElement(draftRowsRef.current).height);
    setOwnChromeRows((previous) => (previous === measured ? previous : measured));
  });
  // S10 — visual lines (post-wrap, with the cursor mapped onto its line). Text width = box width − border(2) −
  // Clamp to live TTY width so Ink's synchronous resize repaint never paints a stale wide box into a narrower terminal.
  const { stdout } = useStdout();
  const effectiveColumns = columns !== undefined && stdout?.isTTY && (stdout.columns ?? 0) > 0
    ? Math.min(columns, stdout.columns)
    : columns;
  // paddingX(2) − prefix(2); `0` when no `columns` → no soft-wrap (one visual line per logical line, as before).
  const textWidth = effectiveColumns !== undefined ? Math.max(8, effectiveColumns - 6) : 0;

  // ── T1 · THE AUTHORITATIVE DRAFT ────────────────────────────────────────────────────────────────
  //
  // The composer is a CONTROLLED component: `value` is App state, and React commits state
  // asynchronously. Every keystroke handler used to derive the next draft from the `value` PROP, so
  // keystrokes arriving inside one commit window all computed from the same stale base and
  // overwrote each other — only the last survived. Ink repaints the whole tree on any state change
  // (see the caret note below), so the threshold was render time: it fell as the transcript, the
  // draft and machine load grew. Measured on a real PTY at 15 keys/s (~180 wpm) with an EMPTY
  // transcript, 30% of a 67-character prompt was lost; the owner's `HARBOR-9 …` arrived as
  // `HAROR-9oy e tain cter anportte fummry w`, and shell arguments were corrupted the same way.
  //
  // The draft therefore lives in a REF that is updated SYNCHRONOUSLY on every keypress, so input
  // integrity no longer depends on render latency. `value`/`cursor`/`historyIndex` state still drive
  // the PAINT (one frame behind at worst, which is invisible); the ref drives the DATA.
  const draftRef = useRef<{
    value: string;
    cursor: number;
    historyIndex: number;
    /** W5-01 — the live draft parked while history recall borrows the line (see {@link ComposerState}). */
    draft: string | undefined;
  }>({ value, cursor: value.length, historyIndex: 0, draft: undefined });
  // Cursor/history writes go through these so every existing call site keeps the ref in step with
  // the state it sets — the ref is authoritative, the state is for painting.
  const setCursor = (next: number): void => {
    lastEditAtRef.current = Date.now();
    wakeCaretRef.current?.();
    draftRef.current = { ...draftRef.current, cursor: next };
    setCursorState(next);
  };
  const setHistoryIndex = (next: number): void => {
    draftRef.current = { ...draftRef.current, historyIndex: next };
    setHistoryIndexState(next);
  };

  // EXTERNAL value changes (App: Ctrl-G $EDITOR round-trip, double-Esc rewind, alt+↑ queue pop, the
  // stray input an overlay collected) must be ADOPTED as the draft and park the cursor at the END of
  // the new text; edits this component emitted keep their own cursor (menu/mention applies set
  // precise positions). Telling the two apart is what this list is for: it holds the values we have
  // emitted and App has not echoed back yet, so an incoming `value` that is one of them is our own
  // edit coming home and anything else is App writing the draft.
  //
  // The single "the last change was mine" flag this replaces could not be cleared when a self-edit
  // left App's state where it found it — type a character, change your mind — because React then
  // commits nothing and the effect never runs. The flag stayed set, so App's NEXT write was mistaken
  // for our own echo and dropped: the restored text was on screen while the draft behind it was
  // empty, and the next keystroke replaced what the user could plainly see.
  const emittedRef = useRef<readonly string[]>([]);
  // W4-06 — the Emacs kill ring (`⌃K`/`⌃U`/`⌃W` cut → `⌃Y` yank) and the 200-step undo/redo history
  // live in refs OUTSIDE the controlled value, so a cut yanks after a submit and undo spans the draft.
  const killRing = useRef<KillRing>(createKillRing());
  const editHistory = useRef<ComposerHistory>(createComposerHistory());
  // Set true right before an undo/redo restore so `emitChange` doesn't re-record that restore as a
  // brand-new edit (which would clobber the redo branch and make undo/redo un-cyclable).
  const suppressRecord = useRef(false);
  const emitChange = (next: string): void => {
    // W4-06 — snapshot the state BEFORE every value change so `⌃Z` can walk back through it. This is
    // the single choke point every edit path (reducer, clipboard, menus, vim, yank) flows through.
    // T1 — the snapshot reads the AUTHORITATIVE draft, not the render-lagged prop, so undo walks the
    // edits that actually happened rather than the ones React had painted by then.
    if (suppressRecord.current) {
      suppressRecord.current = false;
    } else {
      editHistory.current = record(editHistory.current, {
        value: draftRef.current.value,
        cursor: draftRef.current.cursor
      });
    }
    // T1 — commit to the ref BEFORE handing the value up. The next keystroke may arrive before React
    // has re-rendered, and it must build on this text rather than on whatever the last paint showed.
    // W5-01 — any value change other than a history move ends the parking: the line is the user's
    // again (an applied menu entry, a yank, a vim edit, an undo), so ↓ must not resurrect an older
    // draft over it. The history path re-parks immediately after this call.
    draftRef.current = { ...draftRef.current, value: next, draft: undefined };
    emittedRef.current = [...emittedRef.current, next].slice(-EMITTED_MEMORY);
    onChange(next);
  };
  // The parent wrote the draft: adopt it. W5-01 — an externally written draft also ends any
  // parking: the line no longer belongs to the sentence the user was writing before they reached
  // for history.
  //
  // The text being REPLACED goes onto the undo history first. App writes the draft for Esc-clear,
  // the Esc steer-flush, the $EDITOR round-trip and the rewind, and none of those used to be
  // undoable: an idle Esc on a long draft, or a double-tapped Esc after the flush had put queued
  // follow-ups back in the composer, destroyed the text with no way back. ⌃Z now restores it.
  const adoptExternalDraft = (next: string): void => {
    const replaced = draftRef.current;
    if (replaced.value.length > 0 && replaced.value !== next) {
      editHistory.current = record(editHistory.current, { value: replaced.value, cursor: replaced.cursor });
    }
    draftRef.current = { ...draftRef.current, value: next, draft: undefined };
    emittedRef.current = [];
    setCursor(next.length);
  };
  // A LAYOUT effect: it runs inside the commit, so no keypress can land between App's write being
  // painted and the composer adopting it. As a passive effect there was a window — ⌃Z pressed right
  // after an Esc-clear painted could run against the pre-clear draft and undo the wrong step.
  useLayoutEffect(() => {
    const echoed = emittedRef.current.lastIndexOf(value);
    if (echoed >= 0) {
      // Our own edit, now painted. Drop it and everything older; anything still listed is an
      // emission React coalesced away, which App may yet echo.
      emittedRef.current = emittedRef.current.slice(echoed + 1);
      return;
    }
    // Our own edits are already in the ref and must NOT be clobbered by a lagging render of an
    // older value — hence the list rather than a bare compare.
    adoptExternalDraft(value);
  }, [value]);
  // F2 — App hands a line back together with `messageDraft`. When that lands in the same batch as
  // the composer's own submit-clear, React sees the draft prop UNCHANGED (it is the text that was
  // just submitted), the effect above never runs, and the text is on screen but not in the draft.
  useEffect(() => {
    if (messageDraft !== undefined && value === messageDraft && draftRef.current.value !== messageDraft) {
      adoptExternalDraft(messageDraft);
    }
  }, [messageDraft]);

  // I4 `@`-mention completion. Detect the active `@…` token at the CURSOR (not end-of-value, so a mid-line
  // mention works after the I8 cursor moves). The directory is the fetch key; the base is filtered in-memory.
  const mention = listPathEntries !== undefined && value.includes("@")
    ? activeMentionToken(value.slice(0, curCursor))
    : undefined;
  const mentionDir = mention !== undefined && mention.completable
    ? splitMentionPath(mention.path).dir
    : undefined;

  // Fetch the directory listing ONCE per directory (keyed on `mentionDir`); typing within the same dir keeps
  // the key stable, so we filter the cached entries in-memory rather than re-listing on every keystroke.
  useEffect(() => {
    if (listPathEntries === undefined || mentionDir === undefined) {
      setPathEntries([]);
      return;
    }
    let cancelled = false;
    void listPathEntries(mentionDir)
      .then((entries) => { if (!cancelled) { setPathEntries(entries); } })
      .catch(() => { if (!cancelled) { setPathEntries([]); } });
    return () => { cancelled = true; };
  }, [listPathEntries, mentionDir]);

  // Blink the cursor block ~every 500ms — but ONLY while there is something to point AT, and only
  // for a bounded window after the last edit.
  //
  // WOW-7. Ink repaints the WHOLE tree on any state change, so this 2 Hz toggle was a ~12 KB frame
  // twice a second for the entire life of the session. Measured on an idle prompt (120x40, real PTY,
  // 20 s window after a 45 s settle): Omega 2,540 B/s and 4.3 writes/s, versus 0 B/s for Codex CLI,
  // kimi-code and Hermes. An agent left open in a tmux pane or over SSH was pushing ~9 MB/hour and
  // keeping the process off idle to animate a block on an EMPTY input.
  //
  // A blinking caret exists to say "your text goes here". With an empty composer the placeholder
  // already says that, so the caret rests: no timer, no repaint, a steady block. The moment there is
  // a draft to locate, the blink is back exactly as before. `value.length === 0` is the whole
  // condition, so the interval is re-armed by React the instant the first character lands.
  //
  // The same leak by another name is a HELD draft: typed, never sent, the operator walks away, and
  // the 2 Hz blink repaints the tree for hours. So the blink also RESTS — the interval self-clears
  // after {@link COMPOSER_BLINK_REST_AFTER_MS} without an edit and the caret holds VISIBLE (never
  // hidden — a resting caret must not read as lost focus). Keying this effect on `value` re-arms
  // the window on every keystroke, so the blink never freezes mid-composition, only mid-abandonment.
  const blinking = value.length > 0;
  useEffect(() => {
    if (!blinking) {
      setCursorOn(true); // rest VISIBLE — an empty prompt must never look like it lost focus
      return;
    }
    setCursorOn(true); // edits and cursor moves reveal the caret immediately rather than waiting out a blink-off beat
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
      if (ticks * 500 >= COMPOSER_BLINK_REST_AFTER_MS) {
        clearInterval(timer);
        setCursorOn(true); // rest VISIBLE — same steady block the empty composer holds
        return;
      }
      setCursorOn((on) => !on);
    }, 500);
    return () => {
      clearInterval(timer);
    };
  }, [blinking, value, curCursor]);

  // F15 — every name and alias the composer knows, alias stubs included (the menu never lists those), and the
  // registered names no list offers (`unlistedCommandTokens`, OT-FIX-TUI-1-d).
  const knownCommandTokens = useMemo(() => {
    const tokens = new Set<string>();
    for (const entry of commandEntries) {
      tokens.add(entry.name.toLowerCase());
      for (const alias of entry.aliases ?? []) { tokens.add(alias.toLowerCase()); }
    }
    for (const name of commands) { tokens.add(name.toLowerCase()); }
    for (const name of unlistedCommandTokens) { tokens.add(name.toLowerCase()); }
    return tokens;
  }, [commandEntries, commands, unlistedCommandTokens]);

  // Recent use of each command, read from the composer's own history: ties in the menu go to what the
  // user actually runs, and bare "/" lists those first. Empty history ⇒ the catalog's order.
  const recency = useMemo(() => slashRecency(history), [history]);

  // Slash cards: which one is open and what it lists, as a pure function of the draft and of what the
  // user did to the menu (see slash-menu-state.ts). The key handler recomputes it from the LIVE draft.
  // The model-aware `/effort` and `/fast` menus (slashArgChoiceOverrides) win for their commands; every other
  // command asks the run-time source (`/model` ids). Only `argumentChoices` makes a list open (see openSet).
  const argSources = slashArgSourcesWithOverrides(slashArgChoiceOverrides, argumentChoices);
  const slashInputs = (draft: string, dismissed: boolean, category: string | undefined, argDismissed: boolean) => ({
    value: draft,
    commandEntries,
    knownCommandTokens,
    recency,
    ...(argSources !== undefined ? { argumentChoices: argSources } : {}),
    menuDismissed: dismissed,
    slashCategory: category,
    slashArgDismissed: argDismissed
  });
  const painted = useMemo(
    () => computeSlashMenus(slashInputs(value, menuDismissed, slashCategory, slashArgDismissed)),
    [value, commandEntries, knownCommandTokens, recency, argSources, menuDismissed, slashCategory, slashArgDismissed]
  );
  // The handler's copy: one recompute per keystroke at most, reused while the draft and flags are unchanged.
  const liveMenusCache = useRef<{ readonly key: readonly unknown[]; readonly menus: SlashMenus } | undefined>(undefined);
  const liveSlashMenus = (): SlashMenus => {
    const key = [draftRef.current.value, liveMenuDismissed(), liveSlashCategory(), liveSlashArgDismissed(), commandEntries, knownCommandTokens, recency, argSources];
    const cached = liveMenusCache.current;
    if (cached !== undefined && cached.key.length === key.length && cached.key.every((part, index) => part === key[index])) {
      return cached.menus;
    }
    const menus = computeSlashMenus(slashInputs(key[0] as string, key[1] as boolean, key[2] as string | undefined, key[3] as boolean));
    liveMenusCache.current = { key, menus };
    return menus;
  };
  const {
    rawMenuMatches,
    slashCategories,
    activeSlashCategory,
    menuMatches,
    slashNoMatchToken,
    slashNoMatchSuggestions,
    slashArg,
    slashArgMatches,
    slashArgAll,
    slashOpen,
    slashArgOpen
  } = painted;
  const menuIndex = Math.min(menuSel, Math.max(0, menuMatches.length - 1));
  const slashNoMatchIndex = Math.min(slashNoMatchSel, Math.max(0, slashNoMatchSuggestions.length - 1));
  const slashArgIndex = Math.min(slashArgSel, Math.max(0, slashArgMatches.length - 1));
  const slashArgContextEntry = slashArg !== undefined
    ? activeSlashCommandHint(`${slashArg.command} `, commandEntries)
    : undefined;

  // Mention dropdown: candidates for the active `@…` token from the cached directory listing (pure filter).
  const mentionMatches = mention !== undefined && !mentionDismissed
    ? completeMentionPathEntries(mention, pathEntries)[0]
    : [];
  const mentionIndex = Math.min(mentionSel, Math.max(0, mentionMatches.length - 1));
  // The list is capped; the rows past the cap are counted so the menu can say how many were left out.
  const mentionHidden = mentionMatches.length > 0 && mention !== undefined
    ? Math.max(0, countMentionPathMatches(mention, pathEntries) - mentionMatches.length)
    : 0;

  // A single discriminated menu mode keeps the one `useInput` owner from double-handling keys. Precedence:
  // slash COMMAND menu (typing `/cmd`, no space) → slash ARGUMENT menu (`/cmd <value>`, after the space) →
  // `@` mention menu → none. These are naturally near-exclusive (command menu needs no space; arg needs one;
  // mention needs no leading `/`), but the explicit ordering guarantees exactly one owner.
  const mentionOpen = !slashOpen && !slashArgOpen && mentionMatches.length > 0;
  const startsSlash = value.startsWith("/");
  const slashHintEntry = startsSlash && !menuDismissed && !slashArgDismissed && !slashOpen && !slashArgOpen && !mentionOpen
    ? activeSlashCommandHint(value, commandEntries)
    : undefined;

  // T1 — every read below comes from the AUTHORITATIVE draft (`draftRef`) and the live copies of the
  // state this handler FOLDS, never from the render-lagged `value`/`cursor`/`historyIndex`/selection
  // state. The shadows are the whole mechanism: the handler body is unchanged, but it now computes
  // from the composer as it truly is at this keystroke rather than as React last painted it.
  //
  // The slash cards are LIVE too: which one is open and what it lists come from the draft at this
  // keystroke (`liveSlashMenus`). They used to be paint-derived ("a dropdown can only offer what the
  // user has seen"), but keys outrun frames: `/mo` + Tab inside one render window completed `/help`
  // from the stale bare-"/" list, and `/mo` + Enter submitted `/mo` because no menu was painted yet.
  // The outcome of a key sequence must not depend on how fast the screen kept up; the frame that
  // follows shows the same list. Only the `@`-file list stays paint-derived: it arrives from a
  // directory read, so there is nothing to recompute.
  //
  // `forcePaste` marks input the terminal PROVED is pasted content (it arrived inside bracketed-paste
  // markers), so it inserts verbatim instead of being interpreted as keys or vim commands.
  const insertClipboardContent = (content: TuiClipboardContent): void => {
    const value = draftRef.current.value;
    const curCursor = Math.min(draftRef.current.cursor, value.length);
    // W5-01 — the SAME rule a terminal paste gets (see `sanitizePastedText`): a clipboard holding
    // copied terminal output carries ANSI escape sequences, and this path never passes through the
    // paste decoder, so without it ⌃V is the one paste route that can still put escape bytes into
    // the draft — and into the message that reaches the model.
    const clipText = content.kind === "text"
      ? sanitizePastedText(content.text.replace(/\r\n/g, "\n").replace(/\r/g, "\n"))
      : undefined;
    // W1-13 — a big clipboard paste collapses to an atomic token, exactly like a terminal paste
    // (only when a ledger listener exists — otherwise the payload would have nowhere to live).
    const collapsed = clipText !== undefined && onPasteCollapsed !== undefined
      ? collapsePaste(clipText, value)
      : undefined;
    const insert = collapsed !== undefined
      ? collapsed.placeholder
      : clipText !== undefined
        ? clipText
        : content.kind === "image" && attachmentsEnabled
          ? `@${JSON.stringify(content.path)} `
          : "";
    if (insert.length === 0) {
      // Say so: a ⌃V that silently does nothing reads as a broken key.
      setFooterNotice(content.kind === "image"
        ? "⌃V — an image is on the clipboard, but this session cannot attach files"
        : "⌃V — nothing to paste (the clipboard is empty or unreadable here)");
      return;
    }
    // W1-13 — the payload reaches App's ledger BEFORE the token lands in the draft (as for a terminal paste).
    if (collapsed !== undefined) { onPasteCollapsed?.(collapsed); }
    const next = value.slice(0, curCursor) + insert + value.slice(curCursor);
    emitChange(next);
    setCursor(curCursor + insert.length);
  };

  const handleChunk = (input: string, key: InputKey, forcePaste = false): void => {
    if (footerNotice !== undefined) { setFooterNotice(undefined); }
    const value = draftRef.current.value;
    const curCursor = Math.min(draftRef.current.cursor, value.length);
    const historyIndex = draftRef.current.historyIndex;
    const vim = liveVim();
    const {
      rawMenuMatches,
      slashCategories,
      defaultSlashCategory,
      menuMatches,
      slashNoMatchToken,
      slashNoMatchSuggestions,
      slashArg,
      slashArgMatches,
      slashOpen,
      slashArgOpen
    } = liveSlashMenus();
    const mentionOpen = !slashOpen && !slashArgOpen && mentionMatches.length > 0;
    const slashHintEntry = !liveMenuDismissed() && !liveSlashArgDismissed() && !slashOpen && !slashArgOpen && !mentionOpen
      ? activeSlashCommandHint(value, commandEntries)
      : undefined;
    // Selections clamp against the live list — a held ↓ must step once per press.
    const menuIndex = Math.min(liveMenuSel(), Math.max(0, menuMatches.length - 1));
    const slashArgIndex = Math.min(liveSlashArgSel(), Math.max(0, slashArgMatches.length - 1));
    const mentionIndex = Math.min(liveMentionSel(), Math.max(0, mentionMatches.length - 1));
    const slashNoMatchIndex = Math.min(liveSlashNoMatchSel(), Math.max(0, slashNoMatchSuggestions.length - 1));
    const historySearch = liveHistorySearch();
    // I7 — reverse history search owns ALL keys while active (opened with Ctrl-R below). Accepting
    // loads the match into the composer for further editing; it never auto-submits.
    if (historySearch !== undefined) {
      const action = historySearchAction(historySearch, input, key, history, {
        stepBinding: historySearchBinding,
        ...(historySearchText !== undefined ? { searchText: historySearchText } : {})
      });
      if (action.kind === "update") { setHistorySearch(action.state); }
      else if (action.kind === "cancel") { setHistorySearch(undefined); }
      else if (action.kind === "accept") {
        setHistorySearch(undefined);
        emitChange(action.value);
        setCursor(action.value.length);
        onHistoryRecall?.({ kind: "entry", line: action.value, fromDraft: historyIndex === 0 });
      }
      return;
    }
    if (key.ctrl && !key.meta && input === "d" && value.length === 0 && !forcePaste) {
      onEndOfInput?.();
      return;
    }
    if (bindingMatches(historySearchBinding, input, key) && history.length > 0) {
      setHistorySearch({ query: "", skip: 0 });
      return;
    }
    // I6 — Ctrl-V: system clipboard. A side effect, so it lives here rather than in the pure reducer.
    // Text inserts at the cursor (CR normalized); an image becomes an `@path ` mention that the submit
    // path attaches as a real file. The real reader is asynchronous (a hung pasteboard owner must never
    // freeze the TUI), so the content lands at wherever the cursor is when it ARRIVES.
    if (bindingMatches(clipboardBinding, input, key) && readClipboard !== undefined) {
      let content: ReturnType<TuiClipboardReader>;
      try {
        content = readClipboard();
      } catch {
        content = { kind: "empty" };
      }
      if (content instanceof Promise) {
        void content.then(insertClipboardContent, () => insertClipboardContent({ kind: "empty" }));
      } else {
        insertClipboardContent(content);
      }
      return;
    }

    // W4-06 — ⌃Y yank: re-insert the newest kill at the cursor. A side effect (reads the ring ref),
    // so it lives here beside the clipboard rather than in the pure reducer. The ring survives submit,
    // and a yanked paste-collapse token stays atomic — its exact token substring re-matches the W1-13
    // span/render helpers, so the cursor still steps over it as one unit.
    if (key.ctrl && input === "y") {
      const yanked = yankLatest(killRing.current);
      if (yanked !== undefined && yanked.length > 0) {
        const next = value.slice(0, curCursor) + yanked + value.slice(curCursor);
        emitChange(next); // records the pre-yank state → ⌃Z removes the yank in one atomic step
        setCursor(curCursor + yanked.length);
      }
      return;
    }
    // W4-06 — ⌃Z undo / ⌃_ redo (raw 0x1f in legacy mode, or CSI-u ctrl+_ / ctrl+shift+- / ctrl+/ under Kitty).
    // Restores an earlier (or re-applied) draft from the 200-step history; a paste token is one
    // recorded step, so it undoes/redoes whole. `suppressRecord` keeps the restore from re-recording.
    const isUndo = key.ctrl && !key.meta && input === "z";
    const isRedo = input === "\x1f" || (key.ctrl && !key.meta && (input === "_" || input === "/" || (key.shift && input === "-")));
    if (isUndo || isRedo) {
      const step = isUndo
        ? undo(editHistory.current, { value, cursor: curCursor })
        : redo(editHistory.current, { value, cursor: curCursor });
      if (step !== undefined) {
        editHistory.current = step.history;
        suppressRecord.current = true;
        emitChange(step.snapshot.value);
        setCursor(step.snapshot.cursor);
      }
      return;
    }

    // W2-13 — a bare `?` on an EMPTY buffer pops the state-aware quick-help sheet. Only an empty
    // buffer qualifies, so a `?` typed mid-text is untouched — and an empty buffer means no
    // slash/mention dropdown is open, so this never steals a menu key. In vim NORMAL mode `?` is a
    // motion, so fire only from insert/non-vim to avoid fighting the vim layer.
    if (
      onQuickHelp !== undefined
      && value.length === 0
      && input === "?"
      && !key.ctrl && !key.meta && !key.return && !key.escape && !key.tab
      && !(vimEnabled && vim.mode === "normal")
    ) {
      onQuickHelp();
      return;
    }

    // When a dropdown is open it owns navigation/apply/dismiss keys; everything else falls through to
    // normal editing. One useInput owner — no competing key handlers.
    if (slashOpen) {
      // ←/→ browse the group tabs only on a bare "/": once a query is typed they move the cursor in it,
      // as they do everywhere else in the composer.
      if ((key.leftArrow || key.rightArrow) && slashCategories.length > 1 && value.trim() === "/") {
        // Live category too: two ←/→ inside one commit window must step two tabs, not one.
        const chosen = liveSlashCategory();
        const liveCategory = chosen !== undefined && slashCategories.includes(chosen) ? chosen : defaultSlashCategory;
        const currentCategory = liveCategory ?? (menuMatches[menuIndex] !== undefined ? slashMenuEntryTabId(menuMatches[menuIndex], rawMenuMatches) : undefined);
        const nextCategory = slashMenuNextCategory(rawMenuMatches, currentCategory, key.rightArrow ? 1 : -1);
        if (nextCategory !== undefined) {
          setSlashCategory(nextCategory);
          setMenuSel(0);
          // A tab switch lands on the group's first row without choosing it: Enter fills a browse row
          // there (never the typed text, OMEGA-QA-041) and runs one only after ↑/↓ chose it.
          setMenuNavigated(false);
          return;
        }
      }
      // A digit that continues a real command name (`/m1…`) is typing, not a 1-9 quick-pick.
      const digitIsTyping = /^\d$/.test(input) && [...knownCommandTokens].some((token) => token.startsWith(`${value.toLowerCase()}${input}`));
      const action = slashMenuAction(input, key, menuIndex, menuMatches.length, { digits: !digitIsTyping });
      if (action.kind === "move") { setMenuSel(action.index); setMenuNavigated(true); return; }
      if (action.kind === "dismiss") {
        // F2 — a menu the bare `/` opened is closed by taking the `/` back. Leaving it behind made
        // the next message (`fix the bug`) arrive as `/fix the bug` and die as "Unknown command".
        if (value.trim() === "/") {
          emitChange("");
          setCursor(0);
        } else {
          setMenuDismissed(true);
        }
        onEscapeConsumed?.();
        return;
      }
      if (action.kind === "apply") {
        const picked = menuMatches[action.index];
        if (picked) {
          // BLOCKER 2 (RELEASE-READINESS-200.md §3) — Enter means ONE thing: run what is typed.
          // This used to also gate on `!slashCommandOpensArgumentComposer(picked)`, so an
          // argument-taking command (e.g. `/memory`) swallowed the FIRST Enter as "accept the
          // dropdown pick" — completing the composer to `/memory ` without submitting — while a
          // no-argument command (e.g. `/help`) submitted on that same first Enter. Nothing on
          // screen distinguished the two classes before the keystroke, so users hit an
          // unresponsive Enter on the common case (typing a full command name, args or not) and
          // the footer's `⏎ run command` promise was actively false on the very frame it painted.
          // Tab is the one true "complete without submitting" gesture (below, `key.return` is
          // false so it always falls to the else branch); Enter on an EXACT typed match always
          // runs it now, bare, exactly like a no-argument command already did. A command that
          // truly requires an argument reports that itself (e.g. `/theme` bare shows the current
          // theme, `/model` bare opens the picker) rather than the composer silently blocking one
          // keystroke.
          // OMEGA-QA-041 — and Enter must never run a command the user neither typed nor selected.
          // The menu ranks fuzzily, so a fully typed token can leave a different command highlighted
          // (`/connectors` highlights `/connect`); overwriting the composer with that neighbour made
          // the footer's "Enter run" false about the very text on screen. `slash-menu-enter.ts` owns
          // the three-way decision; Tab and 1-9 stay explicit picks that complete without running.
          const outcome = resolveSlashMenuEnter({
            typed: value,
            picked,
            fromEnter: key.return === true,
            navigated: liveMenuNavigated(),
            knownTokens: knownCommandTokens,
            wantsArgument: slashCommandWantsArgument(picked)
          });
          setMenuSel(0);
          setMenuNavigated(false);
          setSlashCategory(undefined);
          if (outcome.kind === "run") {
            emitChange("");
            setCursor(0);
            onSubmit(outcome.text);
          } else {
            emitChange(`${outcome.name} `);
            setCursor(outcome.name.length + 1);
          }
        }
        return;
      }
      // kind === "none": fall through to text editing.
    } else if (slashArgOpen && slashArg !== undefined) {
      // Reuses slashMenuAction (incl. 1-9 quick-pick — handy for short value lists). A CHOSEN value
      // (↑/↓ then Enter, or a digit) submits the full command — the one-keystroke forms flow. An
      // un-navigated Enter runs what was typed and Tab fills without sending; see `resolveSlashArgEnter`.
      const digits = slashArgDigitsPick(slashArgChoices(slashArg.command, argSources));
      const action = slashMenuAction(input, key, slashArgIndex, slashArgMatches.length, { digits });
      if (action.kind === "move") { setSlashArgSel(action.index); setSlashArgNavigated(true); return; }
      if (action.kind === "dismiss") { setSlashArgDismissed(true); onEscapeConsumed?.(); return; }
      if (action.kind === "apply") {
        const picked = slashArgMatches[action.index];
        if (picked !== undefined) {
          const outcome = resolveSlashArgEnter({
            command: slashArg.command,
            partial: slashArg.partial,
            picked: picked.value,
            via: key.return === true ? "enter" : key.tab === true ? "tab" : "digit",
            navigated: liveSlashArgNavigated(),
            ...(picked.takesMore === true ? { pickedTakesMore: true } : {}),
            ...(picked.fillFirst === true ? { pickedFillFirst: true } : {}),
            ...(argumentChoices?.(slashArg.command) !== undefined ? { openSet: true } : {})
          });
          setSlashArgSel(0);
          setSlashArgNavigated(false);
          if (outcome.kind === "run") {
            emitChange("");
            setCursor(0);
            onSubmit(outcome.text);
          } else {
            emitChange(outcome.text);
            setCursor(outcome.text.length);
          }
        }
        return;
      }
      // kind === "none": fall through to text editing (keep typing the value re-filters the list).
    } else if (mentionOpen && mention !== undefined) {
      const action = mentionMenuAction(input, key, mentionIndex, mentionMatches.length);
      const picked = action.kind === "apply" ? mentionMatches[action.index] : undefined;
      if (action.kind === "move") { setMentionSel(action.index); return; }
      if (action.kind === "dismiss") {
        // F2 — a lone `@` opened this list; Esc takes the `@` back rather than leaving it to be sent.
        if (mention.token === "@") {
          const mentionStart = curCursor - 1;
          emitChange(value.slice(0, mentionStart) + value.slice(curCursor));
          setCursor(mentionStart);
        } else {
          setMentionDismissed(true);
        }
        onEscapeConsumed?.();
        return;
      }
      // The list arrives ASYNCHRONOUSLY (a directory read). When the user finished typing the file and
      // pressed Enter as the list landed, the token already IS the highlighted file: Enter sends,
      // instead of re-inserting the same path and swallowing the send.
      if (action.kind === "apply" && !(key.return === true && picked !== undefined && mentionEnterSends(mention.token, picked))) {
        if (picked !== undefined) {
          // Replace the active `@token` (mid-string safe). A directory keeps the menu open so the next
          // listing drills in; a file gets a trailing space that terminates the mention and closes the menu.
          const mentionStart = curCursor - mention.token.length;
          const insert = picked.endsWith("/") ? picked : `${picked} `;
          emitChange(value.slice(0, mentionStart) + insert + value.slice(curCursor));
          setCursor(mentionStart + insert.length);
          setMentionSel(0);
        }
        return;
      }
      // kind === "none": fall through to text editing (digits/letters keep building the path).
    }
    if (slashHintEntry !== undefined && key.escape) {
      setMenuDismissed(true);
      onEscapeConsumed?.();
      return;
    }
    if (slashNoMatchToken !== undefined) {
      // The panel shows (and its footer says "esc dismiss") even with no suggestions, where
      // `slashMenuAction` sees an empty list and answers "none" to every key. Esc still belongs to the
      // panel: close it, keep the text, and claim the key — App clears the line only for an Esc no
      // panel used, so an unclaimed Esc here wiped the typo the panel had just offered to keep.
      if (key.escape && slashNoMatchSuggestions.length === 0) {
        setMenuDismissed(true);
        onEscapeConsumed?.();
        return;
      }
      const action = slashMenuAction(input, key, slashNoMatchIndex, slashNoMatchSuggestions.length);
      if (action.kind === "move") {
        setSlashNoMatchSel(action.index);
        setSlashNoMatchNavigated(true);
        return;
      }
      if (action.kind === "dismiss") {
        setMenuDismissed(true);
        onEscapeConsumed?.();
        return;
      }
      if (action.kind === "apply") {
        // GATE-TUI-001..004 — Enter here used to REPLACE the typed token with the highlighted
        // suggestion, in argument mode. `slash-menu-enter.ts` owns the decision for both panels:
        // Enter runs what was typed, Tab / 1-9 / Enter-after-navigating applies the suggestion.
        const picked = slashNoMatchSuggestions[action.index];
        const outcome = resolveSlashNoMatchEnter({
          typed: value,
          ...(picked !== undefined ? { suggestion: picked } : { suggestion: undefined }),
          fromEnter: key.return === true,
          navigated: liveSlashNoMatchNavigated()
        });
        setMenuSel(0);
        setSlashNoMatchSel(0);
        setSlashNoMatchNavigated(false);
        setSlashCategory(undefined);
        if (outcome.kind === "run") {
          if (outcome.text.length === 0) {
            return;
          }
          emitChange("");
          setCursor(0);
          onSubmit(outcome.text);
          return;
        }
        emitChange(`${outcome.name} `);
        setCursor(outcome.name.length + 1);
        return;
      }
    }

    // F2 — App put this line back because the registry did not know its first token. While it is
    // untouched, Enter takes the offer the footer makes: send it to the model as a message.
    // SC-002 — starting a new `/command` instead of pressing Enter replaces the restored draft cleanly
    // so subsequent slash commands (`/status`, `/exit`, etc.) are never concatenated onto the failed line.
    if (
      messageDraft !== undefined
      && value === messageDraft
      && !forcePaste
    ) {
      if (key.return && !key.shift && !key.meta) {
        emitChange("");
        setCursor(0);
        onSubmit(value, { asMessage: true });
        return;
      }
      if (input.startsWith("/") && !key.ctrl && !key.meta && !key.escape) {
        emitChange(input);
        setCursor(input.length);
        setMenuDismissed(false);
        setMenuSel(0);
        setMenuNavigated(false);
        return;
      }
    }

    // K2 — vim layer (after menus: an OPEN menu keeps owning Esc/nav; insert mode passes through).
    // T2 — a PASTE never folds through the vim layer: pasting `dd` into NORMAL mode must insert two
    // characters, not delete two lines.
    if (vimEnabled && !forcePaste) {
      // Terminals/PTYs coalesce fast keystrokes into ONE chunk ("dd" arrives as a single input), so
      // NORMAL mode folds each char through the vim layer — operators still compose, and chars after
      // an insert-entering key (`ihello`) type as text.
      if (vim.mode === "normal" && input.length > 1 && !key.ctrl && !key.meta && !key.return && !key.escape) {
        const noFlags = { return: false, escape: false, ctrl: false, meta: false };
        let v = vim;
        let val = value;
        let cur = curCursor;
        let submitted: string | undefined;
        const chars = [...input];
        for (let idx = 0; idx < chars.length; idx += 1) {
          if (v.mode === "insert") {
            const rest = chars.slice(idx).join("");
            val = val.slice(0, cur) + rest + val.slice(cur);
            cur += rest.length;
            break;
          }
          const a = applyVimKey(v, val, cur, chars[idx]!, noFlags);
          if (a.kind === "state") { v = a.vim; }
          else if (a.kind === "edit") {
            v = a.vim;
            val = a.edit.value;
            cur = a.edit.cursor;
            if (a.edit.submit !== undefined) { submitted = a.edit.submit; }
          }
        }
        setVim(v);
        if (val !== value) { emitChange(val); }
        setCursor(cur);
        if (submitted !== undefined && submitted.length > 0) { onSubmit(submitted); }
        return;
      }
      const action = applyVimKey(vim, value, curCursor, input, key);
      // Esc that leaves INSERT (or cancels a pending `d`) is the vim layer's; App must not also treat
      // it as "stop the turn". A second Esc, already in NORMAL, is App's again.
      if (key.escape && (vim.mode === "insert" || vim.pendingOp !== undefined)) { onEscapeConsumed?.(); }
      if (action.kind === "state") { setVim(action.vim); return; }
      if (action.kind === "swallow") { return; }
      if (action.kind === "edit") {
        setVim(action.vim);
        if (action.edit.value !== value) { emitChange(action.edit.value); }
        setCursor(action.edit.cursor);
        if (action.edit.submit !== undefined && action.edit.submit.length > 0) {
          onSubmit(action.edit.submit);
          if (action.edit.value === value) { emitChange(""); }
        }
        return;
      }
      // "passthrough" (insert mode) → the standard composer path below.
    }

    // W5-01 — the parked draft rides in the ref for the same reason the draft itself does: two keys
    // inside one commit window (↑ then ↓ from a fast hand) must see what the first one parked, not
    // what React last painted.
    const parkedDraft = draftRef.current.draft;
    const result = applyComposerKey(
      {
        value,
        historyIndex,
        cursor: curCursor,
        ...(parkedDraft !== undefined ? { draft: parkedDraft } : {})
      },
      input,
      key,
      history,
      commands,
      { collapsePastes: onPasteCollapsed !== undefined, forcePaste, wrapWidth: textWidth }
    );
    // W1-13 — a collapsed paste's payload goes to App's ledger BEFORE any state lands, so the
    // token in the draft is never without its payload.
    if (result.collapsedPaste !== undefined) {
      onPasteCollapsed?.(result.collapsedPaste);
    }
    // W4-06 — a ⌃K/⌃U/⌃W cut lands on the kill ring so ⌃Y can yank it back (the ring survives submit).
    if (result.killed !== undefined) {
      killRing.current = kill(killRing.current, result.killed);
    }
    if (result.historyIndex !== historyIndex) {
      setHistoryIndex(result.historyIndex);
    }
    if (result.cursor !== curCursor) {
      setCursor(result.cursor);
    }
    if (result.value !== value) {
      emitChange(result.value);
      if (key.upArrow || key.downArrow) {
        // FIX.2 — history recall changed the value. If the recalled line is a `/command`, the slash menu would
        // otherwise re-open and STEAL the next ↑/↓ (menu nav), trapping the user. Keep dropdowns CLOSED during
        // history cycling so ↑/↓ keep walking history; a real edit (below) re-opens them.
        if (!liveMenuDismissed()) { setMenuDismissed(true); }
        if (!liveSlashArgDismissed()) { setSlashArgDismissed(true); }
        if (!liveMentionDismissed()) { setMentionDismissed(true); }
      } else {
        // Editing the line re-opens a menu the user had dismissed with Esc (or closed during history recall).
        if (liveMenuDismissed()) { setMenuDismissed(false); }
        if (liveSlashArgDismissed()) { setSlashArgDismissed(false); }
        if (liveMentionDismissed()) { setMentionDismissed(false); }
      }
      setMenuSel(0);
      setMenuNavigated(false);
      setSlashNoMatchSel(0);
      setSlashCategory(undefined);
      setSlashArgSel(0); setSlashArgNavigated(false); // a new value query starts un-navigated, like the menu
      setMentionSel(0);
    }
    if (result.submit !== undefined) {
      onSubmit(result.submit);
      // Submit also clears the line (the reducer returns value:"" but onChange only fires on a diff,
      // so clear explicitly when the submitted text was already empty).
      if (result.value === value) {
        emitChange("");
      }
    }
    // W5-01 — record the parking LAST: `emitChange` above clears it (any non-history edit ends the
    // parking), so writing it earlier would be undone by the very history move that set it.
    draftRef.current = { ...draftRef.current, draft: result.draft };
    if ((key.upArrow || key.downArrow) && result.historyIndex !== historyIndex) {
      onHistoryRecall?.(result.historyIndex > 0
        ? { kind: "entry", line: result.value, fromDraft: historyIndex === 0 }
        : { kind: "draft", line: result.value });
    }
  };

  // ── T2/T3 · TERMINAL INPUT DECODING ─────────────────────────────────────────────────────────────
  //
  // Ink hands us one call per stdin data event, so a bracketed paste arrives as THREE unrelated
  // calls (`[200~`, the payload, `[201~`) and a coalesced `"text\r"` arrives with `key.return`
  // unset. The decoder spans those events and resolves both before any key logic runs; see
  // `terminal-input.ts` for the full rationale and the reference model (crossterm's `Event::Paste`).
  const decoder = useRef(createPasteDecoder());
  const flushTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // A chunk that carried a Tab inside typed text (`/mo⇥` from a fast typist) is replayed piece by piece,
  // each Tab as the completion key it was — see `slashTabPieces`.
  const handleTyped = (text: string, key: InputKey): void => {
    const pieces = key.tab ? undefined : slashTabPieces(text, draftRef.current.value);
    if (pieces === undefined) {
      handleChunk(text, key);
      return;
    }
    for (const piece of pieces) {
      handleChunk(piece === "\t" ? "" : piece, piece === "\t" ? TAB_KEY : PLAIN_KEY);
    }
  };
  const applyEvents = (events: readonly TerminalInputEvent[], input: string, key: InputKey): void => {
    for (const event of events) {
      if (event.kind === "raw") {
        handleTyped(input, key);
      } else if (event.kind === "paste") {
        handleChunk(event.text, PLAIN_KEY, true);
      } else if (event.kind === "text") {
        handleTyped(event.text, PLAIN_KEY);
      } else if (event.kind === "newline") {
        handleChunk("", NEWLINE_KEY);
      } else if (key.shift || key.meta) {
        // Kitty CSI-u Shift+Enter is printable `\r` with shift set; the decoder emits `submit`.
        handleChunk("", NEWLINE_KEY);
      } else {
        handleChunk("", RETURN_KEY);
      }
    }
  };
  useEffect(() => () => {
    if (flushTimer.current !== undefined) { clearTimeout(flushTimer.current); }
  }, []);
  // After the flush timer closed a paste with no end marker, later chunks of that paste arrive as
  // plain runs, and a trailing `line\r` chunk decodes to text + SUBMIT — half a paste was sent to the
  // model. While recovering, a line break that rides in the SAME chunk as text is content, not Enter;
  // a lone ⏎ keypress still sends, and the late end marker (or a quiet window) ends the recovery.
  const pasteRecoveryUntil = useRef(0);
  const pasteRecoveryActive = (): boolean => pasteRecoveryUntil.current > Date.now();
  const keepPasteTailInDraft = (events: readonly TerminalInputEvent[], input: string): readonly TerminalInputEvent[] => {
    if (/\x1b?\[201~/.test(input)) {
      pasteRecoveryUntil.current = 0; // the paste's own end marker: it is over
    } else {
      pasteRecoveryUntil.current = Date.now() + PASTE_RECOVERY_MS;
    }
    const carriesText = events.some((event) => event.kind === "text" || event.kind === "paste");
    return carriesText ? events.map((event) => (event.kind === "submit" ? { kind: "newline" } : event)) : events;
  };
  // Live PTY: advertised ⌥⏎ arrives as ESC then CR on two events. App's idle Esc-clear must also
  // defer (see App.tsx) or the first event wipes the draft and the second submits it. The vim state
  // and cursor are remembered with it: in vim INSERT the ESC half has already switched to NORMAL, where
  // Return SUBMITS — so without undoing that, ⌥⏎ sent the draft instead of breaking the line.
  const pendingAltEnter = useRef<{ readonly at: number; readonly vim: VimState; readonly cursor: number } | undefined>(undefined);

  useInput((input, key) => {
    if (key.eventType === "release") {
      return;
    }
    if (flushTimer.current !== undefined) {
      clearTimeout(flushTimer.current);
      flushTimer.current = undefined;
    }
    const pending = pendingAltEnter.current;
    if (key.escape && !key.return) {
      pendingAltEnter.current = { at: Date.now(), vim: liveVim(), cursor: draftRef.current.cursor };
    } else if (
      key.return
      && !key.shift
      && pending !== undefined
      && Date.now() - pending.at < COMPOSER_ALT_ENTER_MS
    ) {
      pendingAltEnter.current = undefined;
      if (vimEnabled && pending.vim.mode === "insert" && liveVim().mode !== "insert") {
        setVim(VIM_INSERT);
        setCursor(Math.min(pending.cursor, draftRef.current.value.length));
      }
      applyEvents([{ kind: "newline" }], "", NEWLINE_KEY);
      return;
    } else {
      pendingAltEnter.current = undefined;
    }
    // ⌃J is a line feed (`\n`) where Enter is a carriage return: the one newline chord every terminal
    // delivers distinctly, with no keyboard-protocol setup (Claude Code and Codex bind it the same way).
    if (input === "\n" && !key.return && !decoder.current.isPasting()) {
      applyEvents([{ kind: "newline" }], "", NEWLINE_KEY);
      return;
    }
    const events = decoder.current.push(input);
    applyEvents(pasteRecoveryActive() ? keepPasteTailInDraft(events, input) : events, input, key);
    // A terminal that opens a paste and never closes it must not swallow the user's typing forever:
    // arm a short timer that flushes whatever was buffered as a paste.
    if (decoder.current.isPasting()) {
      flushTimer.current = setTimeout(() => {
        flushTimer.current = undefined;
        applyEvents(decoder.current.flush(), "", PLAIN_KEY);
        // The flush may have cut a SLOW paste short (a laggy SSH/mosh link can pause longer than the
        // flush window mid-paste). Until its real end marker shows up, the rest of it is still paste.
        pasteRecoveryUntil.current = Date.now() + PASTE_RECOVERY_MS;
      }, PASTE_FLUSH_MS);
    }
  });

  const cursorGlyph = cursorOn ? CURSOR_GLYPH : " ";
  const blockColor = busy ? theme.muted : theme.accent;
  const empty = value.length === 0;
  // W1-13 — paste tokens tint accent so `[pasted 300 lines — sent in full]` reads as ONE atomic
  // object, not typed text. (A token split across soft-wrapped visual lines loses the tint on the
  // partial halves — the pattern no longer matches — which is cosmetic only.)
  // Mid-line cursors invert the existing grapheme cell in place (zero added columns, so words
  // never split and blink-off never leaves a phantom space). When Ink's styling is disabled
  // (chalk level 0) or the cell has zero display width (e.g. U+200B), fall back to prefixing
  // `CURSOR_GLYPH` on blink-on only so the cursor stays visible without a phantom space on blink-off.
  const renderLineRun = (run: ComposerLineRun, i: number) => {
    const textColor = run.isToken ? theme.accent : theme.text;
    const shown = run.text.replaceAll("\t", TAB_CELLS);
    if (!run.isCursor || !cursorOn) {
      return <Text key={i} color={textColor}>{shown}</Text>;
    }
    if (INK_INVERSE_SUPPORTED && stringWidth(shown) > 0) {
      return <Text key={i} color={blockColor} inverse>{shown}</Text>;
    }
    return (
      <Fragment key={i}>
        <Text color={blockColor}>{CURSOR_GLYPH}</Text>
        <Text color={textColor}>{shown}</Text>
      </Fragment>
    );
  };
  const fullLiveWidth = effectiveColumns !== undefined && stdout?.isTTY === true && stdout.columns === effectiveColumns;
  const boxWidthProp = fullLiveWidth ? { width: "100%" as const } : effectiveColumns !== undefined ? { width: effectiveColumns } : {};
  const visualLines = useMemo(() => composerVisualLines(value, curCursor, textWidth), [value, curCursor, textWidth]);
  const viewport = composerViewport(
    visualLines.length,
    visualLines.findIndex((l) => l.cursorCol !== undefined),
    viewportStart.current,
    maxRows !== undefined ? Math.max(MIN_COMPOSER_DRAFT_ROWS, maxRows - ownChromeRows) : Infinity
  );
  viewportStart.current = viewport.start;
  const hiddenAbove = viewport.start;
  const hiddenBelow = visualLines.length - viewport.end;
  // The hardware cursor sits on the row that holds the caret: the prompt, then the text before it.
  const cursorRow = visualLines.findIndex((vline) => vline.cursorCol !== undefined);
  const cursorRowLine = cursorRow >= 0 ? visualLines[cursorRow] : undefined;
  const cursorColumn = cursorRowLine === undefined
    ? 0
    : displayWidth(cursorRow === 0 ? `${PROMPT_GLYPH} ` : CONTINUATION_INDENT)
      + displayWidth(cursorRowLine.text.slice(0, cursorRowLine.cursorCol ?? 0));
  // One height for the slash cards of a `/` line still being picked — the command menu, the value list and
  // the did-you-mean card — so the composer never jumps as the matches narrow, a value list opens, or a typo
  // turns the menu into the did-you-mean card. The arguments card of a chosen command keeps its own height:
  // free-form arguments can run to several lines, and a held box would be mostly blank.
  const slashPanelRows = Math.min(SLASH_PANEL_ROWS, slashMenuRowBudget(stdout?.rows));
  const bareSlash = value.trim() === "/";
  const pickedCommand = slashOpen ? menuMatches[menuIndex] : undefined;
  const pickedValue = slashArgOpen ? slashArgMatches[slashArgIndex] : undefined;
  const argDigits = slashArg !== undefined && slashArgDigitsPick(slashArgChoices(slashArg.command, argSources));
  const enterHint = pickedCommand !== undefined
    ? describeSlashMenuEnter({
        typed: value,
        picked: pickedCommand,
        navigated: liveMenuNavigated(),
        knownTokens: knownCommandTokens,
        wantsArgument: slashCommandWantsArgument(pickedCommand)
      })
    : pickedValue !== undefined && slashArg !== undefined
      ? describeSlashArgEnter({
          command: slashArg.command,
          partial: slashArg.partial,
          picked: pickedValue.value,
          navigated: liveSlashArgNavigated(),
          ...(pickedValue.takesMore === true ? { pickedTakesMore: true } : {}),
          ...(pickedValue.fillFirst === true ? { pickedFillFirst: true } : {}),
          ...(argumentChoices?.(slashArg.command) !== undefined ? { openSet: true } : {})
        })
      : "⏎ run";
  // The card's footer names Enter with the same verb as the hint line, so the two never disagree.
  const enterVerb = enterHint.startsWith("⏎ run") ? "run" : enterHint.startsWith("⏎ add arguments") ? "add args" : "fill";

  return (
    <Box ref={outerRef} flexDirection="column">
      {hardwareCursor && cursorRowLine !== undefined ? <HardwareCursor anchor={cursorRowRef} column={cursorColumn} /> : null}
      {slashOpen ? (
        <SlashMenu
          theme={theme}
          entries={menuMatches}
          selected={menuIndex}
          tabEntries={rawMenuMatches}
          lockedRows={slashPanelRows}
          groupKeys={bareSlash}
          enterVerb={enterVerb}
          {...(activeSlashCategory !== undefined ? { activeCategory: activeSlashCategory } : {})}
          {...(effectiveColumns !== undefined ? { columns: effectiveColumns } : {})}
        />
      ) : slashArgOpen ? (
        <SlashMenu
          theme={theme}
          entries={slashArgMatches.map((c) => ({
            name: c.value,
            summary: c.summary,
            matchPositions: c.matchPositions,
            ...(argDigits ? {} : { digitsOff: true })
          }))}
          selected={slashArgIndex}
          surface="value"
          lockedRows={slashPanelRows}
          {...(slashArgContextEntry !== undefined ? { contextEntry: slashArgContextEntry, contextLabel: "choose" } : {})}
          {...(effectiveColumns !== undefined ? { columns: effectiveColumns } : {})}
        />
      ) : mentionOpen ? (
        <SlashMenu
          theme={theme}
          entries={Object.assign(mentionMatches.map((c) => ({ name: c, summary: c.endsWith("/") ? "dir" : "" })), { hiddenCount: mentionHidden })}
          selected={mentionIndex}
          surface="file"
          {...(effectiveColumns !== undefined ? { columns: effectiveColumns } : {})}
        />
      ) : slashHintEntry !== undefined ? (
        <SlashCommandHint
          theme={theme}
          entry={slashHintEntry}
          {...(effectiveColumns !== undefined ? { columns: effectiveColumns } : {})}
        />
      ) : slashNoMatchToken !== undefined ? (
        <SlashNoMatchesHint
          theme={theme}
          token={slashNoMatchToken}
          suggestions={slashNoMatchSuggestions}
          selected={slashNoMatchIndex}
          lockedRows={slashPanelRows}
          {...(effectiveColumns !== undefined ? { columns: effectiveColumns } : {})}
        />
      ) : null}
      <Box
        borderStyle="round"
        borderColor={busy ? theme.dim : theme.accent}
        paddingX={1}
        flexDirection="column"
        {...boxWidthProp}
      >
        <Box ref={draftRowsRef} flexDirection="column">
        {hiddenAbove > 0 ? <Text color={theme.muted}>{`  ↑ ${hiddenAbove} more ${hiddenAbove === 1 ? "line" : "lines"}`}</Text> : null}
        {visualLines.slice(viewport.start, viewport.end).map((vline, shownIndex) => {
          const index = viewport.start + shownIndex;
          const isFirst = index === 0;
          const prefix = isFirst ? `${PROMPT_GLYPH} ` : CONTINUATION_INDENT;
          if (empty && isFirst) {
            return (
              <Box key={index} {...(index === cursorRow ? { ref: cursorRowRef } : {})}>
                <Text color={theme.userPrefix}>{prefix}</Text>
                <Text>
                  <ComposerCaret color={blockColor} blinking={blinking} lastEditAtRef={lastEditAtRef} wakeRef={wakeCaretRef} />
                  <Text color={theme.muted}>{placeholder}</Text>
                </Text>
              </Box>
            );
          }
          const { runs, trailingCursor } = composerLineRuns(vline.text, vline.cursorCol);
          return (
            <Box key={index} {...(index === cursorRow ? { ref: cursorRowRef } : {})}>
              <Text color={theme.userPrefix}>{prefix}</Text>
              <Text>
                {runs.map(renderLineRun)}
                {trailingCursor ? <Text color={blockColor}>{cursorGlyph}</Text> : null}
              </Text>
            </Box>
          );
        })}
        {hiddenBelow > 0 ? <Text color={theme.muted}>{`  ↓ ${hiddenBelow} more ${hiddenBelow === 1 ? "line" : "lines"}`}</Text> : null}
        </Box>
      </Box>
      <Box {...(fullLiveWidth ? { width: "100%" as const } : effectiveColumns !== undefined ? { width: Math.max(1, Math.floor(effectiveColumns)) } : {})}>
        {/* UI-G9: the hint is context-aware — dropdown nav while a menu is open, a "working · type to queue"
            affordance while the agent is busy (so the busy state reads, not just the dimmed border), else the
            full key legend.
            WIDTH: the legend is the only line in this component that used to paint past `columns` — 72 cells
            against a 70-column budget — so a caller that asked for a narrow frame did not get one. */}
        <Text color={theme.muted} wrap="truncate-end">
          {historySearch !== undefined
            ? historySearchHint(history, historySearch, historySearchText)
            : footerNotice !== undefined
              ? footerNotice
            : slashOpen || slashArgOpen || mentionOpen
              // The ⏎ part names what Enter will do on the highlighted row (`⏎ run /model`,
              // `⏎ add arguments to /background`, `⏎ run typed`) — the same rule the key applies.
              ? slashOpen
                ? `↑/↓ select${bareSlash && slashCategories.length > 1 ? " · ←/→ tabs" : ""} · ⇥ complete · ${enterHint} · esc dismiss`
                : slashArgOpen
                  ? `↑/↓ choose · ⇥ fill in · ${enterHint}${slashArgAll > slashArgMatches.length ? ` · ${slashArgMatches.length} of ${slashArgAll}` : ""} · esc dismiss`
                  : "↑/↓ select · ⇥/⏎ insert path · esc dismiss"
              : messageDraft !== undefined && value === messageDraft
                ? `${value.trim().split(/\s+/)[0] ?? value} is not a command · ⏎ send this as a message · edit to change it`
              : slashHintEntry !== undefined
                ? `⏎ run command · keep typing args${attachmentsEnabled ? " · @ files" : ""} · esc dismiss`
                : slashNoMatchToken !== undefined
                  ? slashNoMatchSuggestions.length > 0
                    ? "↑/↓ pick suggestion · ⇥/⏎ use · ⌫ edit · /commands search · esc dismiss"
                    : "⌫ edit · /commands search · esc dismiss"
                : vimEnabled
                ? `${vimModeHint(vim)} · h l w b 0 $ · x D dd dw · i a A I o O · ⏎ send`
                : answeringQuestion
                  ? slashQuestionHint()
                : busy
                  // T6 — Enter while busy STEERS the running turn; ⇥ is what queues a follow-up.
                  // OMEGA-QA-003 — the ⌃S half of this line is no longer a constant promise: while a
                  // shell or slash command holds the HUD there is no model turn to steer, and the
                  // shared policy says so here in the same words the key handler acts on.
                  ? busyComposerHint({ busy, modelTurnSteerable: modelTurnSteerable !== false })
                  // ⇧⏎ is NOT advertised: without a keyboard protocol most terminals send it as a plain
                  // CR, which SENDS the half-written draft. ⌃J is a distinct byte everywhere.
                  // Idle: ⌃C has nothing to stop; the history chord is the bound one.
                  : `⏎ send · / commands${attachmentsEnabled ? " · @ files" : ""} · ⌃J/⌥⏎ newline · ↑/${keyBindingGlyph(historySearchBinding)} history`}
        </Text>
      </Box>
    </Box>
  );
});
