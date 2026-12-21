/**
 * The hardware cursor option: keep the terminal's own cursor visible at the composer's insertion
 * point, so a screen magnifier or reader that follows the cursor tracks what is typed. Ink hides the
 * cursor while it draws; `useCursor` shows it at a position relative to the top-left corner of Ink's
 * live output. This module turns a laid-out element into that position.
 *
 * The position is read from the Yoga layout of the composer row that holds the caret: its absolute
 * offset (the sum of each ancestor's computed left/top up to the root) plus the display width of
 * the prompt and of the text before the caret.
 */

export interface CursorOrigin {
  readonly x: number;
  readonly y: number;
}

/** The parts of an Ink DOM element this module reads. */
export interface LayoutNodeLike {
  readonly yogaNode?: { getComputedLeft(): number; getComputedTop(): number } | undefined;
  readonly parentNode?: LayoutNodeLike | null | undefined;
}

/**
 * The element's top-left corner in Ink's output, or undefined when it has no layout yet (before the
 * first frame, or after it was unmounted).
 */
export function absoluteLayoutOrigin(
  node: LayoutNodeLike | null | undefined,
): CursorOrigin | undefined {
  if (node === null || node === undefined || node.yogaNode === undefined) return undefined;
  let x = 0;
  let y = 0;
  for (
    let current: LayoutNodeLike | null | undefined = node;
    current !== null && current !== undefined;
    current = current.parentNode
  ) {
    const yoga = current.yogaNode;
    if (yoga === undefined) continue;
    const left = yoga.getComputedLeft();
    const top = yoga.getComputedTop();
    if (!Number.isFinite(left) || !Number.isFinite(top)) return undefined;
    x += left;
    y += top;
  }
  return { x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)) };
}

/** Whether two cursor positions differ (undefined counts as a position). */
export function cursorOriginChanged(
  a: CursorOrigin | undefined,
  b: CursorOrigin | undefined,
): boolean {
  return a?.x !== b?.x || a?.y !== b?.y;
}
