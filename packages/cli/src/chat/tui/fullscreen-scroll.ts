/**
 * Full-screen transcript scrolling (R3 follow-up, F35). The alt-screen has NO native terminal scrollback, so
 * the transcript scrolls itself, a ROW at a time: one answer taller than the screen (a 30-line code block at
 * 24 rows) must be readable from its first line to its last, so a message-granular window cannot do it.
 *
 * The App renders every message from the newest back past the viewport's top edge into a column that never
 * shrinks, inside a bottom-aligned, clipped viewport, and moves that column down by `offset` rows (a negative
 * bottom margin). Rows are therefore clipped whole, never squashed, and the offset is exact against the real
 * layout because everything below the viewport is rendered. This module is the pure arithmetic: which
 * messages to render, how far the transcript may scroll, and what the "more above / below" hints say.
 */
import type { TuiMessage } from "./types.js";

function wrappedLineCount(text: string, columns: number): number {
  const contentColumns = Math.max(8, columns - 4);
  return text.split("\n").reduce(
    (total, line) => total + Math.max(1, Math.ceil([...line].length / contentColumns)),
    0,
  );
}

/**
 * A rough width-aware rendered-height estimate, used only until a message has been laid out once (the App
 * measures every rendered message and passes the real height back through `heightOf`).
 */
export function estimateMessageLines(m: TuiMessage, columns = 80): number {
  if (m.role === "tool") {
    if (m.toolGroup !== undefined && m.toolGroup.length > 0) {
      return Math.min(m.toolGroup.length, 10) + 2; // Explored header + verbose member rows + margin
    }
    const out = m.tool?.output ?? "";
    const bodyLines = out.length > 0 ? Math.min(wrappedLineCount(out, columns), 10) : 0;
    return bodyLines + 5; // card border (2) + header + summary + a margin
  }
  const text = m.text ?? "";
  return wrappedLineCount(text, columns) + 2; // speaker header + wrapped body + top margin
}

export interface FullscreenWindow {
  /** The messages to render, oldest first: every message from the newest back past the viewport's top edge. */
  readonly visible: readonly TuiMessage[];
  /** Messages older than `visible` (not rendered at all). */
  readonly olderHidden: number;
  /** The scroll position used: rows of the transcript below the viewport's bottom edge, clamped to [0, maxOffset]. */
  readonly offset: number;
  /** The furthest the rendered transcript scrolls (its rows beyond one viewport). Scrolling further renders more. */
  readonly maxOffset: number;
  /** Rows of the topmost visible message cut off above the viewport. */
  readonly rowsAbove: number;
  /** Messages wholly above the viewport. */
  readonly messagesAbove: number;
}

export const EMPTY_FULLSCREEN_WINDOW: FullscreenWindow = { visible: [], olderHidden: 0, offset: 0, maxOffset: 0, rowsAbove: 0, messagesAbove: 0 };

/**
 * The window for a viewport of `viewportRows` scrolled `scrollRows` up from the newest line. `heightOf`
 * returns a message's measured height (undefined until it has been laid out; the estimate stands in).
 * One extra viewport above the top edge is rendered as slack, so an estimate that ran short never leaves
 * the top of the viewport blank; and because the render reaches past the top, a scroll of at most one
 * viewport never outruns what is rendered.
 */
export function fullscreenWindow(
  messages: readonly TuiMessage[],
  viewportRows: number,
  scrollRows: number,
  columns = 80,
  heightOf: (message: TuiMessage) => number | undefined = () => undefined,
): FullscreenWindow {
  const n = messages.length;
  if (n === 0) return EMPTY_FULLSCREEN_WINDOW;
  const view = Math.max(1, Math.floor(viewportRows));
  const heights: number[] = [];
  let start = n;
  let rendered = 0;
  const reach = Math.max(0, Math.floor(scrollRows)) + 2 * view;
  for (let i = n - 1; i >= 0 && (start === n || rendered < reach); i -= 1) {
    const height = heightOf(messages[i]!) ?? estimateMessageLines(messages[i]!, columns);
    heights[i] = height;
    rendered += height;
    start = i;
  }
  const maxOffset = Math.max(0, rendered - view);
  const offset = Math.max(0, Math.min(Math.floor(scrollRows), maxOffset));
  // Walk up from the newest line to the viewport's top edge (offset + view rows up): the message that
  // straddles it is cut by `rowsAbove`, and it plus everything older than the first message wholly above
  // the edge is what the hint counts (the unrendered ones are all above it).
  const top = offset + view;
  let below = 0;
  let rowsAbove = 0;
  let messagesAbove = start;
  for (let i = n - 1; i >= start; i -= 1) {
    if (below >= top) {
      messagesAbove = i + 1;
      break;
    }
    const height = heights[i]!;
    if (below + height > top) rowsAbove = below + height - top;
    below += height;
  }
  return { visible: messages.slice(start), olderHidden: start, offset, maxOffset, rowsAbove, messagesAbove };
}

/** The "more above" hint, or undefined when the viewport shows the transcript's first row. */
export function fullscreenAboveHint(window: FullscreenWindow): string | undefined {
  const parts: string[] = [];
  if (window.rowsAbove > 0) parts.push(`${window.rowsAbove} earlier line${window.rowsAbove === 1 ? "" : "s"}`);
  if (window.messagesAbove > 0) parts.push(`${window.messagesAbove} older message${window.messagesAbove === 1 ? "" : "s"}`);
  return parts.length > 0 ? `↑ ${parts.join(" · ")} · PgUp` : undefined;
}

/**
 * Keep the first visible transcript row anchored while rows are added below it or the viewport shrinks.
 * The scroll offset is measured up from the newest row, so content growth increases it while viewport
 * growth decreases it.
 */
export function anchoredFullscreenScroll(
  scrollRows: number,
  previousContentRows: number,
  nextContentRows: number,
  previousViewportRows: number,
  nextViewportRows: number,
): number {
  return Math.max(0, Math.floor(scrollRows)
    + Math.floor(nextContentRows - previousContentRows)
    - Math.floor(nextViewportRows - previousViewportRows));
}

/** The "more below" hint, or undefined when the viewport is pinned to the newest line. */
export function fullscreenBelowHint(window: FullscreenWindow): string | undefined {
  return window.offset > 0 ? `↓ ${window.offset} line${window.offset === 1 ? "" : "s"} newer · PgDn / End` : undefined;
}
