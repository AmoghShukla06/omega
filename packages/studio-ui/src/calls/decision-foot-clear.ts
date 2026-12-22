// round 7: a tool card's decision foot (Reason, Approve and Reject, the instruction box and Respond) sticks at
// the bottom of the scroller it sits in (Chat's `.chat-decision`, chat.css), so the arguments scroll under it. A field the
// person edits, and the "Edited: amount" line under the editor, must not sit under it: at 1280x800 and 390x844 the foot
// cut through the Amount box and hid the line. This keeps them clear: the scroller's bottom scroll padding is the foot's
// measured height (`--decision-foot-height`, which chat.css reads), and an edit or a field taking focus scrolls the
// content up by what the foot covers, and not so far that the field goes under the card's sticky head. A resize does the
// same: when the window narrows (1440x900 to 390x844) the foot wraps taller and its scroller changes height, and the
// focused field and the "Edited:" line are scrolled back above the foot, as an edit landing scrolls them. This module is
// a separate chunk, outside the page's initial load size: ToolDecisionForm.tsx imports it with `import()`.

/** The space kept between the edited field (or the line under it) and the foot, and under the head. */
const GAP = 8;

/** The nearest ancestor that scrolls vertically, or undefined. */
function scrollerOf(element: HTMLElement): HTMLElement | undefined {
  for (let at = element.parentElement; at !== null; at = at.parentElement) {
    const style = getComputedStyle(at);
    if (/(auto|scroll)/.test(style.overflowY) || /(auto|scroll)/.test(style.overflow)) return at;
  }
  return undefined;
}

const isSticky = (element: Element | null | undefined): element is HTMLElement =>
  element instanceof HTMLElement && getComputedStyle(element).position === "sticky";

/** Sets the scroller's `--decision-foot-height` to the foot's height, for its bottom scroll padding. */
function reserveFoot(foot: HTMLElement): HTMLElement | undefined {
  const scroller = scrollerOf(foot);
  scroller?.style.setProperty("--decision-foot-height", `${foot.offsetHeight}px`);
  return scroller;
}

/**
 * Scrolls the foot's scroller so that `focused` (else the focused field of the form, when it is not in the foot) and the
 * form's "Edited:" line end above the sticky foot. Moves only by what the foot covers, and not past the sticky head.
 */
export function keepClearOfFoot(foot: HTMLElement | null, focused?: EventTarget | null): void {
  if (foot === null) return;
  const scroller = reserveFoot(foot);
  if (scroller === undefined || !isSticky(foot)) return;
  // A box of the foot itself taking focus is in view with the foot.
  if (focused instanceof Node && foot.contains(focused)) return;
  const form = foot.closest("form");
  const active = focused ?? document.activeElement;
  const field = active instanceof HTMLElement && form?.contains(active) === true && !foot.contains(active) ? active : undefined;
  const edited = form?.querySelector<HTMLElement>(".tool-edited") ?? undefined;
  const rects = [field, edited].flatMap((element) => (element === undefined ? [] : [element.getBoundingClientRect()]));
  if (rects.length === 0) return;
  const over = Math.max(...rects.map((rect) => rect.bottom)) + GAP - foot.getBoundingClientRect().top;
  if (over <= 0) return;
  const head = foot.closest(".decision-card")?.querySelector(".decision-head");
  const ceiling = isSticky(head) ? head.getBoundingClientRect().bottom : scroller.getBoundingClientRect().top;
  const room = Math.max(0, Math.min(...rects.map((rect) => rect.top)) - GAP - ceiling);
  const by = Math.min(over, room);
  if (by > 0) scroller.scrollTop += by;
}

/**
 * Keeps the foot's height reserved on its scroller and the edited field clear of the foot each time the foot or its
 * scroller changes size (its boxes grow as typed in, a blocked line appears, the window is resized); returns the stop.
 * ToolDecisionForm.tsx also calls `keepClearOfFoot` each time an edit lands or the editor opens or switches.
 */
export function watchFoot(element: HTMLElement): () => void {
  if (typeof ResizeObserver === "undefined") return () => undefined;
  const observer = new ResizeObserver(() => { keepClearOfFoot(element); });
  observer.observe(element);
  const scroller = scrollerOf(element);
  if (scroller !== undefined) observer.observe(scroller);
  return () => observer.disconnect();
}
