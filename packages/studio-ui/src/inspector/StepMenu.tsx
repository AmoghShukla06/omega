// The step view's ⋯ (calm rules 6 and 14; verdict S1-r9 #1): what a reader of a step needs only now and then, kept off
// the page at rest so the step view stays within the density budget in every state (as it opens, with every call
// shown, with its raw record shown). It holds Show raw events (ids and raw fields live only there, rule 9) and, for a
// step whose agent declares settings, Settings for this step. Esc or a click away closes it; an item closes it too.

import { useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { menuRoom, opensUpward } from "../story/TurnMenu.js";

export interface StepMenuItem {
  readonly id: string;
  readonly label: string;
  readonly testId: string;
  readonly select: () => void;
  /** Why the item is off for this caller (caller-may.ts); it then shows, disabled, with the reason. */
  readonly reason?: string | undefined;
}

export function StepMenu({ items, children, onOpenChange }: {
  readonly items: readonly StepMenuItem[]; readonly children?: ReactNode;
  /** Told each time the menu opens or closes (the step view's panel hides its Replay from here while the menu holds it). */
  readonly onOpenChange?: (open: boolean) => void;
}): ReactElement | null {
  const [open, setOpenState] = useState(false);
  const setOpen = (next: boolean) => { setOpenState(next); onOpenChange?.(next); };
  const [up, setUp] = useState(false);
  const [room, setRoom] = useState<number>();
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  // A menu that goes away while open (another step, the run gone) is closed for whoever was told it opened.
  const told = useRef(onOpenChange);
  told.current = onOpenChange;
  useEffect(() => () => told.current?.(false), []);
  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => { if (box.current !== null && !box.current.contains(event.target as Node)) setOpen(false); };
    // Esc closes the menu only (not the step view): the reader stays where they were, on the ⋯.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      event.preventDefault();
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", escape, true);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", escape, true); };
  }, [open]);
  if (items.length === 0) return null;
  return (
    <div className="turn-menu step-menu" ref={box}>
      <button type="button" className="text-button turn-more" aria-haspopup="menu" aria-expanded={open} aria-label="More for this step" title="More"
        data-testid="step-menu" ref={button} onClick={() => { const upward = opensUpward(button.current, 120); setUp(upward); setRoom(menuRoom(button.current, upward)); setOpen(!open); }}>⋯</button>
      <div hidden={!open}>{/* Keep fork eligibility subscribed without closed-menu layout or focus. */}
        <div className="turn-menu-list" role={open ? "menu" : undefined} data-up={up} style={room === undefined ? undefined : { maxHeight: room, overflowY: "auto" }}>
          {open && items.map((item) => (
            // The one refusal look the Runs row menu uses (theme/studio.css menu-refused): aria-disabled so it keeps focus, its reason a
            // line of its own inside its row; a click on it selects nothing and leaves the menu open with the reason in view.
            <button key={item.id} type="button" role="menuitem" className={item.reason === undefined ? "turn-menu-item" : "turn-menu-item menu-refused"} data-testid={item.testId}
              aria-disabled={item.reason === undefined ? undefined : true} title={item.reason}
              aria-describedby={item.reason === undefined ? undefined : `${item.testId}-why`}
              onClick={() => { if (item.reason !== undefined) return; setOpen(false); item.select(); }}>
              {item.label}{item.reason !== undefined && <span className="quiet refused-note" id={`${item.testId}-why`}>{item.reason}</span>}
            </button>
          ))}
          <div onClick={() => setOpen(false)}>{children}</div>
        </div>
      </div>
    </div>
  );
}
