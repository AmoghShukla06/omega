// A turn's ⋯ (STUDIO-10X §6.4 item 7, calm rule 6): only what the loop does not need. Copy answer, Copy local access
// link (with the key, so it opens the same view in another tab; named so, P08; a framed page copies the plain link), Run record, Export turn, and the reading levels
// (Steps, Raw events) which `d` also cycles; then, after a divider, what the workspace keeps off the page at rest
// (turn-actions.ts: Run settings, Change settings, Tests, New conversation, Show conversations); an item that could not
// do what it says says why in place. Esc or a click away closes it. A copy
// that the browser refuses says so in place; nothing is claimed copied that was not.
// Compare with the run it came from comes first, then Subagents (how a run's sessions are found). It is a WAI-ARIA menu button
// (app/menu-keys.ts): opening it focuses an item, the arrows, Home and End move, Esc and choosing an item give focus
// back to ⋯ (so a drawer an item opens returns focus there when it closes).

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from "react";
import { focusMenuItem, moveInMenu } from "../app/menu-keys.js";
import { LEVEL_WORD, type ReadingLevel } from "./reading-level.js";
import { downloadTurn, type TurnAction } from "./turn-actions.js";

export interface TurnMenuProps {
  readonly answer: string;
  readonly link: string;
  readonly level: ReadingLevel;
  readonly setLevel: (level: ReadingLevel) => void;
  /** The turn's run, for the workspace's items. */
  readonly runId: string;
  /** The workspace's items (turn-actions.ts). */
  readonly actions?: readonly TurnAction[] | undefined;
  readonly onlyActions?: boolean;
  /** Export turn: the file name and the turn's record (absent until the record is read). */
  readonly exported?: { readonly name: string; readonly view: unknown } | undefined;
}

/** Whether the menu opens upward: less room below the button than its list needs, and more above it. */
export function opensUpward(button: HTMLElement | null, needs = 360): boolean {
  if (button === null) return false;
  const box = button.getBoundingClientRect();
  const story = button.closest(".story-scroll")?.getBoundingClientRect();
  const bottom = story?.bottom ?? window.innerHeight;
  const top = story?.top ?? 0;
  return bottom - box.bottom < needs && box.top - top > bottom - box.bottom;
}

/** The room on the side the menu opens, so a long list scrolls inside it instead of running under the header or the composer. */
export function menuRoom(button: HTMLElement | null, up: boolean): number | undefined {
  if (button === null) return undefined;
  const box = button.getBoundingClientRect();
  const story = button.closest(".story-scroll")?.getBoundingClientRect();
  const bottom = story?.bottom ?? window.innerHeight;
  const top = story?.top ?? 0;
  return Math.max(0, Math.floor((up ? box.top - top : bottom - box.bottom) - 8));
}

/**
 * The room cut back to the edge of the last item that fits whole, for a list longer than its room: the part shown does not
 * end through the middle of an item, and the list scrolls to the rest. A list that fits keeps all its room.
 */
export function wholeItemsRoom(list: HTMLElement | null, room: number | undefined): number | undefined {
  if (list === null || room === undefined || list.scrollHeight <= room) return room;
  // The items are placed from the list's padding edge; its top and bottom borders are part of the room too.
  const frame = 2 * (list.clientTop || 0);
  let edge = 0;
  for (const item of Array.from(list.querySelectorAll<HTMLElement>('[role="menuitem"]'))) {
    const bottom = item.offsetTop + item.offsetHeight + frame;
    if (bottom <= room && bottom > edge) edge = bottom;
  }
  return edge > 0 ? edge : room;
}

/** What the copy-link item says: a link carrying this project's key is a local access link, never "just a link". */
export function copyLinkWords(link: string): { readonly label: string; readonly title: string; readonly copied: string } {
  return /#t=/.test(link)
    ? { label: "Copy local access link", copied: "Local access link copied",
        title: "Opens this turn in Studio on this computer. The link carries this project's key: anyone who has it can use this Studio while omega dev runs. It is not a view-only or public link." }
    : { label: "Copy link to this turn", copied: "Link copied", title: "Opens this turn in Studio" };
}

async function copy(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

/**
 * Items the menu lists first, before Copy answer, whichever group they come in, in this order: a fork's or replay's
 * Compare with the run it came from (seen without a scroll in a long menu), then Subagents.
 */
export const TURN_MENU_FIRST: readonly string[] = ["compare-parent", "subagents"];

/** The actions with the ones the menu lists first moved to the front, in TURN_MENU_FIRST's order (each other keeps its order). */
export function firstActions<T extends { readonly id: string }>(actions: readonly T[]): { readonly first: T[]; readonly rest: T[] } {
  const first = actions.filter((item) => TURN_MENU_FIRST.includes(item.id)).sort((a, b) => TURN_MENU_FIRST.indexOf(a.id) - TURN_MENU_FIRST.indexOf(b.id));
  return { first, rest: actions.filter((item) => !TURN_MENU_FIRST.includes(item.id)) };
}

function ordered<T extends { readonly id: string }>(actions: readonly T[]): T[] {
  const { first, rest } = firstActions(actions);
  return [...first, ...rest];
}

export function TurnMenu({ answer, link, level, setLevel, runId, actions = [], exported, onlyActions = false }: TurnMenuProps): ReactElement {
  const [open, setOpen] = useState(false);
  const [up, setUp] = useState(false);
  const [room, setRoom] = useState<number>();
  const button = useRef<HTMLButtonElement>(null);
  const [said, setSaid] = useState<string | undefined>();
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  // Which item takes focus as the menu opens: the first, or the last (ArrowUp on ⋯).
  const [landing, setLanding] = useState<"first" | "last">("first");
  // Once open, the list's room ends on an item's edge (the items are measured as laid out), and the list says it scrolls.
  const [fit, setFit] = useState<{ readonly height: number | undefined; readonly more: boolean }>();
  useLayoutEffect(() => {
    const height = open ? wholeItemsRoom(list.current, room) : undefined;
    setFit(open ? { height, more: height !== undefined && list.current !== null && list.current.scrollHeight > height } : undefined);
  }, [open, room]);
  useEffect(() => { if (open) focusMenuItem(list.current, landing); }, [open, landing]);
  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => { if (box.current !== null && !box.current.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation(); event.preventDefault(); setOpen(false); button.current?.focus();
    };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", escape, true);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", escape, true); };
  }, [open]);
  useEffect(() => { if (said === undefined) return; const timer = setTimeout(() => setSaid(undefined), 2_000); return () => clearTimeout(timer); }, [said]);
  const linkWords = copyLinkWords(link);
  const act = (what: () => Promise<string> | string | void | undefined) => { setOpen(false); button.current?.focus(); void Promise.resolve(what()).then((words) => { if (typeof words === "string") setSaid(words); }); };
  const levels: ReadingLevel[] = (["answers", "steps", "raw"] as const).filter((item) => item !== level);
  const availableActions = actions.filter((item) => item.available?.(runId) !== false);
  const placed = firstActions(availableActions);
  const openAt = (where: "first" | "last") => {
    const upward = opensUpward(button.current);
    setUp(upward); setRoom(menuRoom(button.current, upward)); setLanding(where); setOpen(true);
  };
  const onButtonKey = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    if (open) focusMenuItem(list.current, event.key === "ArrowDown" ? "first" : "last");
    else openAt(event.key === "ArrowDown" ? "first" : "last");
  };
  const onListKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") { setOpen(false); return; }
    if (moveInMenu(list.current, event.key)) event.preventDefault();
  };
  return (
    <div className="turn-menu" ref={box}>
      <button type="button" className="text-button turn-more" aria-haspopup="menu" aria-expanded={open} aria-label="More for this turn" title="More"
        data-testid="turn-menu" ref={button} onKeyDown={onButtonKey} onClick={() => { if (open) setOpen(false); else openAt("first"); }}>⋯</button>
      {open && (
        <div className="turn-menu-list" role="menu" aria-label="More for this turn" data-up={up} ref={list} onKeyDown={onListKey}
          data-more={fit?.more === true ? "true" : undefined}
          style={room === undefined ? undefined : { maxHeight: fit?.height ?? room, overflowY: "auto" }}>
          {onlyActions ? ordered(actions).map((item) => <ActionItem key={item.id} item={item} runId={runId} act={act} />) : <>
          {placed.first.map((item) => <ActionItem key={item.id} item={item} runId={runId} act={act} />)}
          {answer !== "" && (
            <button type="button" role="menuitem" className="turn-menu-item" data-testid="turn-copy-answer"
              onClick={() => act(async () => (await copy(answer) ? "Answer copied" : "This browser did not allow copying"))}>Copy answer</button>
          )}
          <button type="button" role="menuitem" className="turn-menu-item" data-testid="turn-copy-link" title={linkWords.title}
            onClick={() => act(async () => (await copy(link) ? linkWords.copied : "This browser did not allow copying"))}>{linkWords.label}</button>
          {placed.rest.filter((item) => item.group === "turn").map((item) => <ActionItem key={item.id} item={item} runId={runId} act={act} />)}
          {exported !== undefined && exported.view !== undefined && (
            <button type="button" role="menuitem" className="turn-menu-item" data-testid="turn-export"
              onClick={() => act(() => (downloadTurn(exported.name, exported.view) ? `Saved ${exported.name}` : undefined))}>Export turn</button>
          )}
          {levels.map((item) => (
            <button key={item} type="button" role="menuitem" className="turn-menu-item" data-testid={`turn-level-${item}`} onClick={() => act(() => setLevel(item))}>
              {item === "answers" ? "Show answers only" : item === "steps" ? "Show every step" : "Show raw events"} <kbd>d</kbd>
              <span className="sr-only">({LEVEL_WORD[item]})</span>
            </button>
          ))}
          {placed.rest.some((item) => item.group === "agent") && <hr className="turn-menu-divider" />}
          {placed.rest.filter((item) => item.group === "agent").map((item) => <ActionItem key={item.id} item={item} runId={runId} act={act} />)}
          </>}
        </div>
      )}
      {said !== undefined && <span className="turn-said" role="status">{said}</span>}
    </div>
  );
}

function ActionItem({ item, runId, act }: {
  readonly item: TurnAction; readonly runId: string; readonly act: (what: () => void) => void;
}): ReactElement {
  const reason = Object.hasOwn(item, "reason") ? item.reason : undefined;
  return (
    <button type="button" role="menuitem" className="turn-menu-item" data-testid={`turn-action-${item.id}`} disabled={reason !== undefined}
      title={reason} aria-describedby={reason === undefined ? undefined : `turn-action-${item.id}-why`}
      {...(item.key === undefined ? {} : { "aria-keyshortcuts": item.key })} onClick={() => act(() => item.select(runId))}>
      {item.label}{item.key !== undefined && <> <kbd>{item.key}</kbd></>}
      {reason !== undefined && <span className="turn-menu-why quiet" id={`turn-action-${item.id}-why`}> {reason}</span>}
    </button>
  );
}
