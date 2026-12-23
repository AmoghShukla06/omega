/**
 * W4-06 — composer undo/redo: the pure two-stack edit history behind `⌃⇧Z` (undo) and `⌃_` (redo).
 *
 * Every value-changing keystroke {@link record}s the state that existed BEFORE it onto the `past`
 * stack (a fresh edit clears the `future` redo stack — the classic linear-history rule). {@link undo}
 * moves the live state onto `future` and restores the top of `past`; {@link redo} reverses it. Both
 * stacks are bounded to {@link DEFAULT_COMPOSER_HISTORY_MAX} snapshots (oldest dropped), giving the
 * promised 200-step depth without unbounded growth.
 *
 * A snapshot carries `{value, cursor}` so a restore parks the caret where it was. Because a paste
 * collapses into ONE keystroke (W1-13), it is recorded — and therefore undone/redone — as a single
 * atomic step: `⌃⇧Z` removes the whole `[pasted N lines — sent in full]` token, never char-by-char.
 */

/** A point-in-time composer state. */
export interface ComposerSnapshot {
  readonly value: string;
  /** Caret index into `value` (0..length). */
  readonly cursor: number;
}

/** Immutable undo/redo history. Both stacks are oldest→newest; the top (last element) is the target. */
export interface ComposerHistory {
  /** States before the live one; `past[last]` is the next undo target. */
  readonly past: readonly ComposerSnapshot[];
  /** States undone away from; `future[last]` is the next redo target. */
  readonly future: readonly ComposerSnapshot[];
  /** Per-stack depth cap. */
  readonly max: number;
}

/** The outcome of an {@link undo}/{@link redo}: the state to restore + the advanced history. */
export interface ComposerHistoryStep {
  readonly history: ComposerHistory;
  readonly snapshot: ComposerSnapshot;
}

/** Default per-stack depth — the packet's promised 200 undo steps. */
export const DEFAULT_COMPOSER_HISTORY_MAX = 200;

/** An empty history with the given cap (floored to ≥1). */
export function createComposerHistory(max: number = DEFAULT_COMPOSER_HISTORY_MAX): ComposerHistory {
  return { past: [], future: [], max: Math.max(1, Math.floor(max)) };
}

/** Keep only the newest `max` items (drop from the front). */
function capTail<T>(items: readonly T[], max: number): readonly T[] {
  return items.length > max ? items.slice(items.length - max) : items;
}

/**
 * Record the pre-edit state onto `past` and clear `future` (a new edit invalidates any redo branch).
 * Call this with the state that existed just BEFORE the value changed.
 */
export function record(history: ComposerHistory, prior: ComposerSnapshot): ComposerHistory {
  return {
    past: capTail([...history.past, prior], history.max),
    future: [],
    max: history.max
  };
}

/**
 * Undo: restore the newest `past` snapshot, pushing the live `current` onto `future` for redo.
 * `undefined` when there is nothing to undo.
 */
export function undo(history: ComposerHistory, current: ComposerSnapshot): ComposerHistoryStep | undefined {
  if (history.past.length === 0) {
    return undefined;
  }
  const snapshot = history.past[history.past.length - 1]!;
  return {
    history: {
      past: history.past.slice(0, -1),
      future: capTail([...history.future, current], history.max),
      max: history.max
    },
    snapshot
  };
}

/**
 * Redo: restore the newest `future` snapshot, pushing the live `current` back onto `past`.
 * `undefined` when there is nothing to redo.
 */
export function redo(history: ComposerHistory, current: ComposerSnapshot): ComposerHistoryStep | undefined {
  if (history.future.length === 0) {
    return undefined;
  }
  const snapshot = history.future[history.future.length - 1]!;
  return {
    history: {
      past: capTail([...history.past, current], history.max),
      future: history.future.slice(0, -1),
      max: history.max
    },
    snapshot
  };
}
