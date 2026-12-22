/**
 * Modal editing for the composer (`/vim` toggles it).
 *
 * INSERT mode is the regular composer. NORMAL mode deliberately implements the small set of Vim
 * primitives that matter most for editing prompts: counted motions, line motions, find/till, word
 * objects, charwise visual selection, a single register, and undo/redo. Unknown keys are swallowed
 * so they never accidentally type into a draft while NORMAL is active.
 */

export type VimMode = "insert" | "normal";
export type VimOperator = "d" | "c" | "y";

type PendingMotion =
  | { readonly kind: "g"; readonly count: number }
  | { readonly kind: "find"; readonly direction: 1 | -1; readonly till: boolean; readonly count: number }
  | { readonly kind: "text-object"; readonly around: boolean };

export interface VimState {
  readonly mode: VimMode;
  readonly pendingOp?: VimOperator;
  readonly count?: number;
  readonly operatorCount?: number;
  readonly pendingMotion?: PendingMotion;
  /** The anchor of a charwise visual selection. Presence means NORMAL is in VISUAL mode. */
  readonly visualAnchor?: number;
  /** The unnamed register used by y/d/c and p/P. */
  readonly register?: string;
}

export const VIM_INSERT: VimState = { mode: "insert" };
export const VIM_NORMAL: VimState = { mode: "normal" };

/** The minimal key slice vim reads — matches the composer's `ComposerKey` shape. */
interface VimKey {
  readonly return: boolean;
  readonly escape: boolean;
  readonly ctrl: boolean;
  readonly meta: boolean;
  readonly shift?: boolean;
}

export interface VimEdit {
  readonly value: string;
  readonly cursor: number;
  /** Return in normal mode submits the draft. */
  readonly submit?: string;
}

export type VimAction =
  | { readonly kind: "state"; readonly vim: VimState }
  | { readonly kind: "edit"; readonly vim: VimState; readonly edit: VimEdit }
  | { readonly kind: "history"; readonly vim: VimState; readonly direction: "undo" | "redo" }
  | { readonly kind: "passthrough" } // insert mode → the normal composer path handles the key
  | { readonly kind: "swallow" };

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const MAX_COUNT = 999;

function graphemeStarts(v: string): number[] {
  return Array.from(GRAPHEMES.segment(v), (segment) => segment.index);
}

function graphemeBefore(v: string, c: number): number {
  let prev = 0;
  for (const seg of GRAPHEMES.segment(v)) {
    if (seg.index >= c) break;
    prev = seg.index;
  }
  return prev;
}

function graphemeAfter(v: string, c: number): number {
  for (const seg of GRAPHEMES.segment(v)) {
    const end = seg.index + seg.segment.length;
    if (end > c) return end;
  }
  return v.length;
}

function lineStart(v: string, c: number): number {
  const nl = v.lastIndexOf("\n", c - 1);
  return nl === -1 ? 0 : nl + 1;
}

function lineEnd(v: string, c: number): number {
  const nl = v.indexOf("\n", c);
  return nl === -1 ? v.length : nl;
}

function lineStarts(v: string): number[] {
  const starts = [0];
  for (let i = 0; i < v.length; i += 1) {
    if (v[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

/** Clamp a NORMAL-mode cursor onto the line (vim parks on the last grapheme, not past it). */
function clampNormal(v: string, c: number): number {
  const safe = Math.max(0, Math.min(c, v.length));
  const start = lineStart(v, safe);
  const end = lineEnd(v, safe);
  if (end <= start) return start;
  return Math.max(start, Math.min(safe, graphemeBefore(v.slice(0, end), end) || start));
}

/** Start of the NEXT word (vim `w`): skip the current run, then whitespace. */
function nextWordStart(v: string, c: number): number {
  let i = c;
  while (i < v.length && !/\s/.test(v[i]!)) i += 1;
  while (i < v.length && /\s/.test(v[i]!)) i += 1;
  return i;
}

/** Start of the PREVIOUS word (vim `b`). */
function prevWordStart(v: string, c: number): number {
  let i = c;
  while (i > 0 && /\s/.test(v[i - 1]!)) i -= 1;
  while (i > 0 && !/\s/.test(v[i - 1]!)) i -= 1;
  return i;
}

/** End of the current word (the last grapheme, not the exclusive end). */
function wordEnd(v: string, c: number): number {
  let i = c;
  while (i < v.length && /\s/.test(v[i]!)) i += 1;
  if (i >= v.length) return Math.max(0, v.length - 1);
  while (i < v.length && !/\s/.test(v[i]!)) i += 1;
  return graphemeBefore(v, i);
}

function wordSpan(v: string, c: number, around: boolean): { start: number; end: number } | undefined {
  let start = Math.max(0, Math.min(c, v.length));
  while (start > 0 && !/\s/.test(v[start - 1]!)) start -= 1;
  let end = Math.max(start, Math.min(c, v.length));
  while (end < v.length && !/\s/.test(v[end]!)) end += 1;
  if (start === end) {
    while (start < v.length && /\s/.test(v[start]!)) start += 1;
    end = start;
    while (end < v.length && !/\s/.test(v[end]!)) end += 1;
  }
  if (start >= end) return undefined;
  if (!around) return { start, end };
  let withWhitespaceEnd = end;
  while (withWhitespaceEnd < v.length && /\s/.test(v[withWhitespaceEnd]!)) withWhitespaceEnd += 1;
  if (withWhitespaceEnd > end) return { start, end: withWhitespaceEnd };
  let withWhitespaceStart = start;
  while (withWhitespaceStart > 0 && /\s/.test(v[withWhitespaceStart - 1]!)) withWhitespaceStart -= 1;
  return { start: withWhitespaceStart, end };
}

function moveLine(v: string, c: number, delta: number): number {
  const starts = lineStarts(v);
  const currentStart = lineStart(v, c);
  const currentLine = Math.max(0, starts.indexOf(currentStart));
  const targetLine = Math.max(0, Math.min(starts.length - 1, currentLine + delta));
  const targetStart = starts[targetLine]!;
  const column = c - currentStart;
  return clampNormal(v, targetStart + column);
}

function moveToLine(v: string, line: number): number {
  const starts = lineStarts(v);
  const target = starts[Math.max(0, Math.min(starts.length - 1, line))]!;
  return clampNormal(v, target);
}

function repeatMotion(v: string, c: number, input: string, count: number): number {
  let next = c;
  for (let i = 0; i < count; i += 1) {
    next = input === "h"
      ? graphemeBefore(v, next)
      : input === "l"
        ? clampNormal(v, graphemeAfter(v, next))
        : input === "w"
          ? clampNormal(v, nextWordStart(v, next))
          : input === "b"
            ? clampNormal(v, prevWordStart(v, next))
            : input === "e"
              ? clampNormal(v, wordEnd(v, next))
              : input === "j"
                ? moveLine(v, next, 1)
                : input === "k"
                  ? moveLine(v, next, -1)
                  : next;
  }
  return next;
}

function findChar(v: string, c: number, input: string, direction: 1 | -1, till: boolean, count: number): number {
  const starts = graphemeStarts(v);
  const lineStartIndex = lineStart(v, c);
  const lineEndIndex = lineEnd(v, c);
  const candidates = starts.filter((start) => start >= lineStartIndex && start < lineEndIndex);
  let found = c;
  for (let hit = 0; hit < count; hit += 1) {
    const index = direction === 1
      ? candidates.find((start) => start > found && v.slice(start, graphemeAfter(v, start)) === input)
      : [...candidates].reverse().find((start) => start < found && v.slice(start, graphemeAfter(v, start)) === input);
    if (index === undefined) return c;
    if (!till) {
      found = index;
      continue;
    }
    const indexAt = candidates.indexOf(index);
    const tillIndex = indexAt - direction;
    found = candidates[tillIndex] ?? c;
  }
  return found;
}

function normalState(vim: VimState, extra: Partial<VimState> = {}): VimState {
  const state: VimState = { mode: "normal", ...(vim.register === undefined ? {} : { register: vim.register }), ...extra };
  return state;
}

function insertState(vim: VimState): VimState {
  return vim.register === undefined ? VIM_INSERT : { mode: "insert", register: vim.register };
}

function edit(vim: VimState, value: string, cursor: number, next: string, nextCursor: number, register?: string): VimAction {
  const nextVim = register === undefined ? normalState(vim) : normalState(vim, { register });
  return { kind: "edit", vim: nextVim, edit: { value: next, cursor: nextCursor } };
}

function selectedRange(value: string, anchor: number, cursor: number): { start: number; end: number } {
  const start = Math.min(anchor, cursor);
  const endCursor = Math.max(anchor, cursor);
  return { start, end: Math.min(value.length, graphemeAfter(value, endCursor)) };
}

function deleteLines(value: string, cursor: number, count: number): { value: string; start: number; register: string } {
  const starts = lineStarts(value);
  const firstLine = Math.max(0, starts.indexOf(lineStart(value, cursor)));
  const lastLine = Math.min(starts.length - 1, firstLine + count - 1);
  const start = starts[firstLine]!;
  const nextLineStart = starts[lastLine + 1];
  const end = nextLineStart ?? value.length;
  const register = value.slice(start, end);
  if (nextLineStart !== undefined) {
    return { value: value.slice(0, start) + value.slice(end), start, register };
  }
  if (start === 0) return { value: "", start: 0, register };
  return { value: value.slice(0, start - 1), start: start - 1, register };
}

function applyOperator(value: string, cursor: number, operator: VimOperator, motion: string, count: number): { value: string; cursor: number; register: string } | undefined {
  if (motion === "d" && operator === "d") {
    const result = deleteLines(value, cursor, count);
    return { value: result.value, cursor: clampNormal(result.value, result.start), register: result.register };
  }
  if (motion === "w" || motion === "b" || motion === "e") {
    let end = cursor;
    for (let i = 0; i < count; i += 1) {
      end = motion === "w" ? nextWordStart(value, end) : motion === "b" ? prevWordStart(value, end) : wordEnd(value, end);
    }
    const start = Math.min(cursor, end);
    // `dw` includes the whitespace up to the next word but not that word's first character;
    // `de` is inclusive of the word end, while `db` removes back to the previous word start.
    const exclusive = motion === "w" && end >= cursor
      ? end
      : motion === "b" && end < cursor
        ? cursor
        : Math.max(cursor, graphemeAfter(value, end));
    if (exclusive <= start) return undefined;
    const register = value.slice(start, exclusive);
    return { value: value.slice(0, start) + value.slice(exclusive), cursor: clampNormal(value.slice(0, start) + value.slice(exclusive), start), register };
  }
  return undefined;
}

export function applyVimKey(
  vim: VimState,
  value: string,
  cursor: number,
  input: string,
  key: VimKey
): VimAction {
  if (vim.mode === "insert") {
    if (key.escape) {
      // Leaving insert steps the cursor back one grapheme (vim parity), clamped to the line.
      return { kind: "edit", vim: normalState(vim), edit: { value, cursor: clampNormal(value, graphemeBefore(value, cursor)) } };
    }
    return { kind: "passthrough" };
  }

  // NORMAL mode ------------------------------------------------------------------------------
  if (key.escape) {
    return { kind: "state", vim: normalState(vim) };
  }
  if (key.ctrl && !key.meta && input === "r") {
    return { kind: "history", vim: normalState(vim), direction: "redo" };
  }
  if (key.return) {
    if (key.shift || key.meta) return { kind: "swallow" };
    return { kind: "edit", vim: insertState(vim), edit: { value: "", cursor: 0, submit: value } };
  }
  if (key.ctrl || key.meta || input.length === 0) {
    return { kind: "swallow" };
  }

  // A visual selection is charwise. Movement extends it; d/c/y operate on it as a range.
  if (vim.visualAnchor !== undefined) {
    if (input === "d" || input === "c" || input === "y") {
      const range = selectedRange(value, vim.visualAnchor, cursor);
      const register = value.slice(range.start, range.end);
      if (input === "y") return { kind: "state", vim: normalState(vim, { register }) };
      const next = value.slice(0, range.start) + value.slice(range.end);
      const nextVim = input === "c" ? insertState({ ...vim, register }) : normalState(vim, { register });
      return { kind: "edit", vim: nextVim, edit: { value: next, cursor: range.start } };
    }
    if (input === "p" || input === "P") {
      const register = vim.register ?? "";
      const range = selectedRange(value, vim.visualAnchor, cursor);
      const next = value.slice(0, range.start) + register + value.slice(range.end);
      return edit({ ...vim, register: value.slice(range.start, range.end) }, value, range.start, next, range.start + Math.max(0, register.length - 1), value.slice(range.start, range.end));
    }
  }

  // Pending find/till, g-prefix, or text-object selector.
  if (vim.pendingMotion !== undefined) {
    const pending = vim.pendingMotion;
    if (pending.kind === "find") {
      const found = findChar(value, cursor, input, pending.direction, pending.till, pending.count);
      return found === cursor
        ? { kind: "state", vim: normalState(vim, vim.visualAnchor === undefined ? {} : { visualAnchor: vim.visualAnchor }) }
        : { kind: "edit", vim: normalState(vim, vim.visualAnchor === undefined ? {} : { visualAnchor: vim.visualAnchor }), edit: { value, cursor: found } };
    }
    if (pending.kind === "g") {
      if (input !== "g") return { kind: "state", vim: normalState(vim) };
      return { kind: "edit", vim: normalState(vim), edit: { value, cursor: moveToLine(value, pending.count - 1) } };
    }
    if (pending.kind === "text-object") {
      if (input !== "w" || vim.pendingOp === undefined) return { kind: "state", vim: normalState(vim) };
      const span = wordSpan(value, cursor, pending.around);
      if (span === undefined) return { kind: "state", vim: normalState(vim) };
      const register = value.slice(span.start, span.end);
      if (vim.pendingOp === "y") return { kind: "state", vim: normalState(vim, { register }) };
      const next = value.slice(0, span.start) + value.slice(span.end);
      const nextVim = vim.pendingOp === "c" ? insertState({ ...vim, register }) : normalState(vim, { register });
      return { kind: "edit", vim: nextVim, edit: { value: next, cursor: span.start } };
    }
  }

  // Counts are accepted before motions and operators (`3w`, `2dd`, `3j`). Zero remains the line-start
  // motion unless a count has already started, matching the useful part of Vim's count grammar.
  if ((input >= "1" && input <= "9") || (input === "0" && vim.count !== undefined)) {
    const count = Math.min(MAX_COUNT, (vim.count ?? 0) * 10 + Number(input));
    return { kind: "state", vim: normalState(vim, { count }) };
  }

  if (vim.pendingOp !== undefined) {
    const operatorCount = vim.operatorCount ?? 1;
    if (input === "i" || input === "a") {
      return { kind: "state", vim: normalState(vim, { pendingOp: vim.pendingOp, operatorCount, pendingMotion: { kind: "text-object", around: input === "a" } }) };
    }
    if (input === "d" && vim.pendingOp === "d") {
      const result = applyOperator(value, cursor, "d", "d", operatorCount);
      if (result !== undefined) return edit(vim, value, cursor, result.value, result.cursor, result.register);
    }
    if (input === "w" || input === "b" || input === "e") {
      const result = applyOperator(value, cursor, vim.pendingOp, input, operatorCount * (vim.count ?? 1));
      if (result !== undefined) {
        const nextVim = vim.pendingOp === "c" ? insertState({ ...vim, register: result.register }) : normalState(vim, { register: result.register });
        return { kind: "edit", vim: nextVim, edit: { value: result.value, cursor: result.cursor } };
      }
    }
    return { kind: "state", vim: normalState(vim) };
  }

  if (input === "v") {
    return { kind: "state", vim: normalState(vim, { visualAnchor: cursor }) };
  }
  if (input === "u") {
    return { kind: "history", vim: normalState(vim), direction: "undo" };
  }
  if (input === "g") {
    return { kind: "state", vim: normalState(vim, { pendingMotion: { kind: "g", count: vim.count ?? 1 } }) };
  }
  if (input === "G") {
    const starts = lineStarts(value);
    return { kind: "edit", vim: normalState(vim), edit: { value, cursor: moveToLine(value, vim.count === undefined ? starts.length - 1 : vim.count - 1) } };
  }
  if (input === "f" || input === "t" || input === "F" || input === "T") {
    return {
      kind: "state",
      vim: normalState(vim, {
        pendingMotion: {
          kind: "find",
          direction: input === "f" || input === "t" ? 1 : -1,
          till: input === "t" || input === "T",
          count: vim.count ?? 1
        }
      })
    };
  }

  const count = vim.count ?? 1;
  if (input === "h" || input === "l" || input === "w" || input === "b" || input === "e" || input === "j" || input === "k") {
    return { kind: "edit", vim: normalState(vim, vim.visualAnchor === undefined ? {} : { visualAnchor: vim.visualAnchor }), edit: { value, cursor: repeatMotion(value, cursor, input, count) } };
  }
  if (input === "0" && vim.count === undefined) return { kind: "edit", vim: normalState(vim), edit: { value, cursor: lineStart(value, cursor) } };
  if (input === "$") return { kind: "edit", vim: normalState(vim), edit: { value, cursor: clampNormal(value, lineEnd(value, cursor)) } };

  if (input === "d" || input === "c" || input === "y") {
    if (vim.visualAnchor !== undefined) {
      const range = selectedRange(value, vim.visualAnchor, cursor);
      const register = value.slice(range.start, range.end);
      if (input === "y") return { kind: "state", vim: normalState(vim, { register }) };
      const next = value.slice(0, range.start) + value.slice(range.end);
      const nextVim = input === "c" ? insertState({ ...vim, register }) : normalState(vim, { register });
      return { kind: "edit", vim: nextVim, edit: { value: next, cursor: range.start } };
    }
    return { kind: "state", vim: normalState(vim, { pendingOp: input, operatorCount: count }) };
  }

  if (input === "p" || input === "P") {
    const register = vim.register ?? "";
    if (register.length === 0) return { kind: "swallow" };
    const insertion = input === "P" || value.length === 0 ? cursor : graphemeAfter(value, cursor);
    const next = value.slice(0, insertion) + register + value.slice(insertion);
    return edit(vim, value, cursor, next, clampNormal(next, insertion + register.length - 1));
  }

  if (input === "x") {
    if (cursor >= value.length) return { kind: "swallow" };
    const end = graphemeAfter(value, cursor);
    const register = value.slice(cursor, end);
    const next = value.slice(0, cursor) + value.slice(end);
    return edit(vim, value, cursor, next, clampNormal(next, cursor), register);
  }
  if (input === "D") {
    const end = lineEnd(value, cursor);
    const register = value.slice(cursor, end);
    const next = value.slice(0, cursor) + value.slice(end);
    return edit(vim, value, cursor, next, clampNormal(next, cursor), register);
  }
  if (input === "d") return { kind: "state", vim: normalState(vim, { pendingOp: "d", operatorCount: count }) };

  if (input === "i") return { kind: "edit", vim: insertState(vim), edit: { value, cursor } };
  if (input === "a") return { kind: "edit", vim: insertState(vim), edit: { value, cursor: Math.min(value.length, graphemeAfter(value, cursor)) } };
  if (input === "I") return { kind: "edit", vim: insertState(vim), edit: { value, cursor: lineStart(value, cursor) } };
  if (input === "A") return { kind: "edit", vim: insertState(vim), edit: { value, cursor: lineEnd(value, cursor) } };
  if (input === "o") {
    const le = lineEnd(value, cursor);
    const next = value.slice(0, le) + "\n" + value.slice(le);
    return { kind: "edit", vim: insertState(vim), edit: { value: next, cursor: le + 1 } };
  }
  if (input === "O") {
    const ls = lineStart(value, cursor);
    const next = value.slice(0, ls) + "\n" + value.slice(ls);
    return { kind: "edit", vim: insertState(vim), edit: { value: next, cursor: ls } };
  }
  return { kind: "swallow" };
}

/** The composer hint-row tag while vim mode is enabled. */
export function vimModeHint(vim: VimState): string {
  if (vim.mode === "insert") return "-- INSERT --";
  if (vim.visualAnchor !== undefined) return "-- VISUAL --";
  if (vim.pendingOp !== undefined) return `-- NORMAL (${vim.pendingOp}…) --`;
  return "-- NORMAL --";
}
