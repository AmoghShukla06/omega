import { useCursor, type DOMElement } from "ink";
import { useLayoutEffect, useState, type RefObject } from "react";
import {
  absoluteLayoutOrigin,
  cursorOriginChanged,
  type CursorOrigin,
} from "../hardware-cursor.js";

export interface HardwareCursorProps {
  /** The rendered row that holds the caret. */
  readonly anchor: RefObject<DOMElement | null>;
  /** Display cells from the row's left edge to the insertion point. */
  readonly column: number;
}

/**
 * Shows the terminal's own cursor at the composer's insertion point. The row's position is read
 * after Ink lays the frame out; when it moved, one more render places the cursor on it. Unmounting
 * hides the cursor again.
 */
export function HardwareCursor({ anchor, column }: HardwareCursorProps): null {
  const { setCursorPosition } = useCursor();
  const [origin, setOrigin] = useState<CursorOrigin | undefined>(undefined);
  setCursorPosition(origin === undefined ? undefined : { x: origin.x + column, y: origin.y });
  useLayoutEffect(() => {
    const next = absoluteLayoutOrigin(anchor.current);
    if (cursorOriginChanged(next, origin)) setOrigin(next);
  });
  return null;
}
