import type { DOMElement } from "ink";

/**
 * F16 — the HARD row cap on Ink's repainting region, applied inside Ink's own layout pass.
 *
 * Ink repaints its dynamic region by counting rows, so the region must stay shorter than the terminal:
 * once a frame reaches `rows`, Ink falls back to a clear-screen repaint whose row bookkeeping is one off,
 * and the next repaint erases a transcript row (the last answer line, or the `▌ you` prompt line).
 * The streaming block's soft budget is measured after a commit, but Ink paints a commit from
 * `resetAfterCommit` — layout, then the leading edge of its render throttle — before any effect runs.
 * So the commit that mounts a growing popup (the slash menu, a pasted draft, an approval card) is painted
 * with the old budget, and a popup that grows inside its own component re-renders no App effect at all.
 *
 * This hooks the Ink root's `onComputeLayout` (typed on Ink's `DOMElement`; the reconciler calls it for
 * every commit, whichever component rendered) and, when the region came out taller than the limit, gives
 * the region's box a Yoga `maxHeight` and lays out again, still before the paint. Only the live block may
 * shrink under it (the App keeps every other child at `flexShrink: 0`), and it is bottom-aligned and
 * clipped, so that frame loses the live block's OLDEST rows; the next commit re-plans it under its soft
 * budget.
 *
 * X01 (ROB-04, FR-09, LOOP-01) — the cap holds whatever is on screen, with or without a live block. It
 * used to stop at the chrome (a composer or card taller than the terminal was never cut), and that frame is
 * exactly the one Ink answers with `ESC[2J ESC[3J ESC[H`: at 100x18 opening the slash menu wiped the user's
 * earlier shell output, an approval card as tall as the terminal wiped it again every second, and after a
 * tall picker the next erase removed a line the transcript had already committed. The menus and cards size
 * themselves to the terminal; this is the net under anything that does not.
 *
 * A region still too tall after the live block gave way keeps its BOTTOM: the region is moved up by what is
 * left over (a Yoga `top` offset), so the composer with the line being typed, its key hints, the status bar
 * and an overlay's answers stay on screen, and only the region's top rows are not painted (Ink writes no row
 * above its output). That is the part of the frame a terminal showed before, when Ink cleared the screen and
 * the top scrolled away; only the wipe is gone. `<Static>` is laid out from its own position, so the offset
 * never moves the transcript.
 */
export interface LiveRegionCapTarget {
  /**
   * The region's root box (the App's root: everything Ink repaints; `<Static>` is positioned outside it).
   * Under the cap Yoga shrinks its one `flexShrink` child, the live block, before anything is clipped.
   */
  readonly root: () => DOMElement | null;
  /** Rows the region may take (`rows - 1`: Ink clears only once a frame reaches `rows`), or undefined for no cap. */
  readonly limit: () => number | undefined;
}

function inkRootOf(node: DOMElement): DOMElement | undefined {
  let current: DOMElement | undefined = node;
  while (current !== undefined && current.nodeName !== "ink-root") current = current.parentNode;
  return current;
}

/**
 * Yoga's `Edge.Top` (yoga-layout `Edge.Top`, Ink's `Yoga.EDGE_TOP`). Ink's public types carry the Yoga node
 * but not its enums; the value is Yoga's `YGEdgeTop`, and live-region-cap.test.tsx checks it against the
 * yoga-layout that Ink loads.
 */
export const YOGA_EDGE_TOP = 1;

/** The lowest row the region's in-flow children reach (`<Static>` is absolute and not counted). */
export function inFlowBottom(region: DOMElement): number {
  let bottom = 0;
  for (const child of region.childNodes) {
    const node = child.yogaNode;
    if (node === undefined || child.nodeName === "#text" || child.style.position === "absolute") continue;
    bottom = Math.max(bottom, node.getComputedTop() + node.getComputedHeight());
  }
  return bottom;
}

/** Install the cap on the Ink root that owns `target.root()`; returns the uninstaller (a no-op when nothing was installed). */
export function installLiveRegionCap(target: LiveRegionCapTarget): () => void {
  const region = target.root();
  const inkRoot = region !== null ? inkRootOf(region) : undefined;
  const layout = inkRoot?.onComputeLayout;
  if (region === null || inkRoot === undefined || layout === undefined) return () => {};
  let capped = false;
  const uncap = (): void => {
    if (capped) {
      region.yogaNode?.setMaxHeight(undefined);
      region.yogaNode?.setPosition(YOGA_EDGE_TOP, undefined);
    }
    capped = false;
  };
  const cappedLayout = (): void => {
    uncap();
    layout();
    const node = region.yogaNode;
    const limit = target.limit();
    if (node === undefined || limit === undefined) return;
    if (node.getComputedHeight() <= limit) return;
    // The live block (when there is one) gives its rows first.
    node.setMaxHeight(limit);
    capped = true;
    layout();
    // Past that, the chrome itself is taller than the limit: keep its bottom, move its top above the frame.
    const over = inFlowBottom(region) - node.getComputedHeight();
    if (over <= 0) return;
    node.setPosition(YOGA_EDGE_TOP, -over);
    layout();
  };
  inkRoot.onComputeLayout = cappedLayout;
  return () => {
    if (inkRoot.onComputeLayout === cappedLayout) inkRoot.onComputeLayout = layout;
    uncap();
  };
}
