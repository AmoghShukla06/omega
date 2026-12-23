import { measureElement, type DOMElement } from "ink";
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  anchoredFullscreenScroll,
  EMPTY_FULLSCREEN_WINDOW,
  estimateMessageLines,
  fullscreenWindow,
  type FullscreenWindow,
} from "./fullscreen-scroll.js";
import type { TuiMessage } from "./types.js";

/** Rows one mouse-wheel notch scrolls (the common terminal convention). */
export const FULLSCREEN_WHEEL_ROWS = 3;
/** Rows a page keeps from the previous page, so reading across PageUp/PageDown never loses the thread. */
const PAGE_OVERLAP_ROWS = 2;
/**
 * Measurement-driven re-renders allowed in one synchronous commit chain. A settled layout needs one or
 * two; React aborts the whole app at 50 nested updates, so a layout that kept changing what it measures
 * must stop re-rendering long before that and let the next ordinary render pick the numbers up.
 */
const MAX_MEASURE_RENDERS_PER_CHAIN = 8;

type BoxRef = RefObject<DOMElement | null>;

type TranscriptLayoutSnapshot = {
  readonly ids: readonly string[];
  readonly rowsById: ReadonlyMap<string, number>;
  readonly viewportRows: number;
  readonly anchorIndex: number;
  readonly scrollRows: number;
};

export interface FullscreenTranscriptInput {
  readonly enabled: boolean;
  readonly messages: readonly TuiMessage[];
  readonly columns: number;
  /** Anything else that changes a message's rendered height for the same width (e.g. `/verbose`). */
  readonly layoutKey: string;
  /** Viewport rows assumed until the viewport has been laid out once. */
  readonly fallbackViewportRows: number;
}

export interface FullscreenTranscript {
  readonly window: FullscreenWindow;
  /** The viewport box: bottom-aligned and clipped (its height is the page size). */
  readonly viewportRef: BoxRef;
  /** The column inside the viewport; one child box per `window.visible` message, in order. */
  readonly contentRef: BoxRef;
  /** Scroll by `rows` (positive = toward older history), clamped. */
  readonly scrollBy: (rows: number) => void;
  /** Scroll one viewport (less a small overlap) toward older (`up`) or newer (`down`) history. */
  readonly page: (direction: "up" | "down") => void;
  /** Jump back to the newest line (a new turn does this). */
  readonly toLatest: () => void;
}

/**
 * F35 — the full-screen transcript's scroll state and real-layout feedback. `fullscreenWindow` works from
 * estimates until a message has been laid out; after every commit this measures each rendered message and
 * the viewport, and re-renders once when a height it planned with was wrong, so the scroll range, the
 * "earlier lines" hint, and the slack above the viewport converge on what the terminal really shows.
 */
export function useFullscreenTranscript(input: FullscreenTranscriptInput): FullscreenTranscript {
  const { enabled, messages, columns, layoutKey, fallbackViewportRows } = input;
  const viewportRef = useRef<DOMElement | null>(null);
  const contentRef = useRef<DOMElement | null>(null);
  const heights = useRef(new WeakMap<TuiMessage, { readonly key: string; readonly rows: number }>());
  const [scrollRows, setScrollRows] = useState(0);
  const [viewportRows, setViewportRows] = useState<number | undefined>(undefined);
  const [, setMeasureGeneration] = useState(0);
  const chainRef = useRef({ renders: 0 });
  const layoutSnapshotRef = useRef<TranscriptLayoutSnapshot | undefined>(undefined);

  const heightKey = `${columns}:${layoutKey}`;
  const view = viewportRows ?? Math.max(3, fallbackViewportRows);
  const rowsById = enabled
    ? new Map(messages.map((message) => {
        const measured = heights.current.get(message);
        return [message.id, measured?.key === heightKey ? measured.rows : estimateMessageLines(message, columns)] as const;
      }))
    : new Map<string, number>();
  const messageIds = messages.map((message) => message.id);
  const window = enabled
    ? fullscreenWindow(messages, view, scrollRows, columns, (message) => {
        const measured = heights.current.get(message);
        return measured?.key === heightKey ? measured.rows : undefined;
      })
    : EMPTY_FULLSCREEN_WINDOW;
  // Read by the key and wheel handlers between renders.
  const limitsRef = useRef({ maxOffset: 0, view });
  limitsRef.current = { maxOffset: window.maxOffset, view };

  useLayoutEffect(() => {
    if (!enabled) {
      layoutSnapshotRef.current = undefined;
      return;
    }
    const content = contentRef.current;
    let changed = false;
    if (content !== null) {
      window.visible.forEach((message, index) => {
        const node = content.childNodes[index];
        if (node === undefined || node.nodeName !== "ink-box") return;
        const rows = measureElement(node as DOMElement).height;
        const known = heights.current.get(message);
        if (known?.key !== heightKey || known.rows !== rows) {
          heights.current.set(message, { key: heightKey, rows });
          changed = true;
        }
      });
    }
    const viewport = viewportRef.current;
    const measuredViewport = viewport !== null ? measureElement(viewport).height : viewportRows;
    const nextViewportRows = measuredViewport ?? view;
    const previous = layoutSnapshotRef.current;
    const sameHistory = previous !== undefined
      && messageIds.length >= previous.ids.length
      && previous.ids.every((id, index) => messageIds[index] === id);
    if (previous !== undefined && sameHistory && scrollRows > 0) {
      // Only rows at or below the first visible message can move that anchor. A newly measured old
      // message entering the slack above it must not add to the offset, while a settling/live message
      // below it must. The viewport term handles the separate live block shrinking the page.
      let contentDeltaBelowAnchor = 0;
      for (let index = previous.anchorIndex; index < messageIds.length; index += 1) {
        const id = messageIds[index]!;
        contentDeltaBelowAnchor += (rowsById.get(id) ?? 0) - (previous.rowsById.get(id) ?? 0);
      }
      // Leaving the newest row shows the "newer" hint, which takes a viewport row. That is the scroll
      // itself, not the page shrinking under a reader, so it must not push the anchor further up.
      const previousViewportRows = previous.scrollRows > 0 ? previous.viewportRows : nextViewportRows;
      const anchored = anchoredFullscreenScroll(
        scrollRows,
        0,
        contentDeltaBelowAnchor,
        previousViewportRows,
        nextViewportRows,
      );
      if (anchored !== scrollRows) {
        setScrollRows((current) => current > 0
          ? anchoredFullscreenScroll(current, 0, contentDeltaBelowAnchor, previousViewportRows, nextViewportRows)
          : current);
      }
    }
    layoutSnapshotRef.current = {
      ids: messageIds,
      rowsById,
      viewportRows: nextViewportRows,
      anchorIndex: window.messagesAbove,
      scrollRows,
    };
    if (!changed && measuredViewport === viewportRows) return;
    // The nested commits a layout effect's update triggers all run in this task; a microtask marks its end.
    const chain = chainRef.current;
    if (chain.renders === 0) queueMicrotask(() => { chain.renders = 0; });
    if (chain.renders >= MAX_MEASURE_RENDERS_PER_CHAIN) return;
    chain.renders += 1;
    if (measuredViewport !== viewportRows) setViewportRows(measuredViewport);
    if (changed) setMeasureGeneration((generation) => generation + 1);
  });

  const scrollBy = (rows: number): void => {
    const { maxOffset } = limitsRef.current;
    setScrollRows((current) => Math.max(0, Math.min(Math.min(current, maxOffset) + rows, maxOffset)));
  };
  return {
    window,
    viewportRef,
    contentRef,
    scrollBy,
    page: (direction) => {
      const step = Math.max(1, limitsRef.current.view - PAGE_OVERLAP_ROWS);
      scrollBy(direction === "up" ? step : -step);
    },
    toLatest: () => setScrollRows(0),
  };
}
