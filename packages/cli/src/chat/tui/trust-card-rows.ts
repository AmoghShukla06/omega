import { measureElement, type DOMElement } from "ink";
import { useRef, useState, type RefObject } from "react";
import { inFlowBottom } from "./live-region-cap.js";
import { liveRegionRowLimit } from "./live-viewport.js";

/**
 * Shares the `left` rows between parts given as `[the fewest rows, all it needs]`: each part first gets its fewest, then what
 * is left goes to them in order. `short` says that the fewest are already too many.
 */
export function shareRows(
  left: number | undefined,
  parts: readonly (readonly [fewest: number, all: number])[],
): { readonly rows: readonly number[]; readonly short: boolean } {
  const fewest = parts.map(([few, all]) => Math.min(few, all));
  let free = (left ?? Infinity) - fewest.reduce((sum, few) => sum + few, 0);
  const short = free < 0;
  const rows = parts.map(([, all], i) => {
    const more = Math.max(0, Math.min(all - fewest[i]!, free));
    free -= more;
    return fewest[i]! + more;
  });
  return { rows, short };
}

export interface RowsLeft {
  readonly card: RefObject<DOMElement | null>;
  /** The ref of a part that can be shortened. */
  readonly part: (index: number) => (box: DOMElement | null) => void;
  /** Rows for those parts together; `undefined` when the window's size is not known. */
  readonly left: number | undefined;
  /** Call it in a layout effect: reads the frame just laid out, and says whether it will be drawn again. */
  readonly measure: () => boolean;
}

/**
 * The rows a window leaves to the parts of a card that can be shortened. Everything drawn in the card's group is measured,
 * the rows over and under the card included, so a wrapped line, a notice or typed text is counted without being listed here.
 */
export function useRowsLeft(rows: number | undefined): RowsLeft {
  const card = useRef<DOMElement | null>(null);
  const boxes = useRef<(DOMElement | null)[]>([]);
  const [taken, setTaken] = useState(0);
  const height = (box: DOMElement | null | undefined): number =>
    box === null || box === undefined ? 0 : measureElement(box).height;
  return {
    card,
    part: (index) => (box) => {
      boxes.current[index] = box;
    },
    left: rows === undefined ? undefined : liveRegionRowLimit(rows) - taken,
    measure: () => {
      if (rows === undefined || card.current === null) return false;
      const group = card.current.parentNode;
      const drawn = group === undefined ? height(card.current) : inFlowBottom(group);
      const next = drawn - boxes.current.reduce((sum, box) => sum + height(box), 0);
      if (next === taken) return false;
      setTaken(next);
      return true;
    },
  };
}
