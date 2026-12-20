import { Box, Text, useInput, useStdout, type Key } from "ink";
import { useRef, useState } from "react";
import type { WithTheme } from "../types.js";
import type { ChatSessionArchiveFilter, ChatSessionSummary } from "../../session-controls.js";
import {
  SESSION_PEEK_LINES,
  transcriptPeekLines,
  type PeekSourceMessage
} from "../../session-search.js";
import { orderResumableSessions } from "../../session-switch.js";
import { replaceControlCharsWithSpaces } from "../../terminal-text-sanitizer.js";
import { receiptCellWidth } from "../receipt-layout.js";
import { modelPickerAction } from "./ModelPicker.js";
import { parseMouseEvent } from "../mouse.js";
import { PASTE_STALE_MS } from "../terminal-input-guard.js";

/** A short, human relative age for an ISO timestamp (pure — `now` injected for tests). */
export function relativeAge(timestamp: string, now: number): string {
  const t = Date.parse(timestamp);
  if (Number.isNaN(t)) {
    return "";
  }
  const sec = Math.max(0, Math.round((now - t) / 1000));
  if (sec < 45) return "just now";
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.round(hr / 24);
  if (day === 1) return "yesterday";
  return `${day}d ago`;
}

/** Short session id for display (first 8 chars). */
export function shortSessionId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

/** The shortest prefix length that still tells every id in a set apart. */
const SESSION_ID_MIN_LABEL = 8;

/**
 * Labels for a WHOLE picker list, widened until no two rows read the same.
 *
 * A fixed 8-character cut is only distinguishing when the entropy is at the FRONT of the id. Real
 * chat ids are `chat-` plus a time-ordered suffix, so the fixed prefix eats five of the eight
 * characters and two sessions created in the same bucket both render as `chat-mt1`. Measured in a
 * live multi-chat drive: the resume picker listed
 *
 *     1. chat-mt1 - 1 turn - just now  * current
 *     2. chat-mt1 - 1 turn - just now
 *
 * — two rows, identical labels, on the one surface whose entire job is choosing between them. The
 * `* current` marker moved correctly on resume, so the switching worked; you simply could not tell
 * which row you were switching to.
 *
 * This widens like a git short hash: start at the same 8 characters, and only grow when a collision
 * forces it, so the common case is unchanged and the pathological case stays readable.
 */
export function sessionIdLabels(ids: readonly string[]): readonly string[] {
  if (ids.length === 0) return [];
  const longest = ids.reduce((max, id) => Math.max(max, id.length), 0);
  for (let len = SESSION_ID_MIN_LABEL; len < longest; len += 1) {
    const cut = ids.map((id) => (id.length > len ? id.slice(0, len) : id));
    if (new Set(cut).size === cut.length) return cut;
  }
  // Nothing shorter separates them — show the ids whole. If two are genuinely equal this still
  // repeats, which is honest: the duplication is in the data, not in the rendering.
  return [...ids];
}

/** How many sessions the picker shows at once — the rest stays reachable by typing to filter (QA #18). */
export const SESSION_PICKER_MAX_VISIBLE = 20;

/** Sessions (order kept) whose id, title or first message matches the typed filter (pure — unit-testable). */
export function filterSessions(
  sessions: readonly ChatSessionSummary[],
  query: string
): readonly ChatSessionSummary[] {
  const q = query.trim().toLowerCase();
  if (q.length === 0) {
    return sessions;
  }
  return sessions.filter((s) =>
    s.id.toLowerCase().includes(q) ||
    (s.title !== undefined && s.title.toLowerCase().includes(q)) ||
    (s.firstMessage !== undefined && s.firstMessage.toLowerCase().includes(q))
  );
}

/** A CSI sequence whose ESC Ink already stripped (`[200~`, `[1;5P`): a key Ink did not name, not text. */
const STRIPPED_CSI_SEQUENCE = /^\[[0-?]*[ -/]*[@-~]$/u;
/** Bracketed-paste markers after Ink has stripped the ESC that introduced them. */
const NAKED_PASTE_MARKER = /\[20[01]~/gu;

/**
 * The text an input chunk adds to the picker's filter, or undefined when it adds none (pure).
 *
 * A terminal delivers a paste, and fast typing, as ONE chunk; the picker used to accept only
 * single characters, so `launch` sent at once was dropped (audit PWR-15). A chunk now adds its
 * text: paste markers and control characters are removed and whitespace runs become one space (the
 * filter is one line). A lone control character, or a key sequence Ink left unnamed, adds nothing.
 */
export function filterChunkText(chunk: string): string | undefined {
  if (chunk.length === 0 || STRIPPED_CSI_SEQUENCE.test(chunk)) {
    return undefined;
  }
  if (Array.from(chunk).length === 1) {
    return replaceControlCharsWithSpaces(chunk) === chunk ? chunk : undefined;
  }
  const text = replaceControlCharsWithSpaces(chunk.replace(NAKED_PASTE_MARKER, "")).replace(/\s+/gu, " ");
  return text.trim().length > 0 ? text : undefined;
}

/** One key an input chunk stands for, replayed in order by the picker ({@link splitPickerChunk}). */
export type SessionPickerChunkStep =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "enter" }
  | { readonly kind: "erase" };

/**
 * Split a chunk that carries Enter or backspaces among other characters into the keys it stands
 * for, in order (pure), or undefined when it is a single key or carries neither. Under load a
 * terminal delivers what was typed between two reads as one chunk (`launch` and the Enter after it,
 * `ab` and two backspaces), and Ink hands it to the picker whole, so each part is replayed as the
 * key it was. Only CR is Enter; a line feed stays text. A bracketed paste is never split (the
 * picker does not call this inside one): Enter inside pasted text is text.
 */
export function splitPickerChunk(chunk: string): readonly SessionPickerChunkStep[] | undefined {
  if (Array.from(chunk).length < 2 || !/[\r\u0008\u007f]/u.test(chunk)) {
    return undefined;
  }
  const steps: SessionPickerChunkStep[] = [];
  for (const part of chunk.split(/([\r\u0008\u007f])/u)) {
    if (part.length === 0) {
      continue;
    }
    steps.push(part === "\r" ? { kind: "enter" } : part === "\u0008" || part === "\u007f" ? { kind: "erase" } : { kind: "text", text: part });
  }
  return steps;
}

/** What a row says a session was about: its `/title`, else its first user message, as one line. */
function sessionSummaryText(session: ChatSessionSummary): string {
  const text = session.title ?? session.firstMessage;
  const line = text === undefined ? "" : replaceControlCharsWithSpaces(text).replace(/\s+/gu, " ").trim();
  return line.length > 0 ? line : SESSION_ROW_NO_MESSAGE;
}

/** Shown for a session with neither a `/title` nor a first message with text. */
const SESSION_ROW_NO_MESSAGE = "(no message text)";

/** The most a row shows of a session's title or first message, in cells (audit PAR-09: about 60). */
export const SESSION_PICKER_SUMMARY_MAX = 60;
/** Below this, a row drops its id suffix to keep room for the summary. */
const SESSION_PICKER_SUMMARY_MIN = 16;
/** The marker the current session's row shows in place of its id. */
const SESSION_PICKER_CURRENT_MARK = "● current";
/** The current session's mark when the terminal is too narrow for the id column. */
const SESSION_PICKER_CURRENT_MARK_NARROW = "●";

/** Cut `text` to `max` terminal cells, the last one an ellipsis when anything was cut. */
function truncateCells(text: string, max: number): string {
  if (receiptCellWidth(text) <= max) {
    return text;
  }
  let out = "";
  let used = 0;
  for (const char of text) {
    const width = receiptCellWidth(char);
    if (used + width > max - 1) {
      break;
    }
    out += char;
    used += width;
  }
  return `${out}…`;
}

/** Pad `text` with spaces to `width` terminal cells. */
function padCells(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - receiptCellWidth(text)));
}

/** `N turn(s)`, or "" when the list gave no turn count (a hosted conversation): never a made-up 0. */
function turnsLabel(session: Pick<ChatSessionSummary, "turns" | "turnsUnknown">): string {
  if (session.turnsUnknown === true) {
    return "";
  }
  return `${session.turns} turn${session.turns === 1 ? "" : "s"}`;
}

/** One picker row's columns, already cut and padded to the widths every visible row shares. */
export interface SessionPickerRowText {
  readonly age: string;
  readonly summary: string;
  /** `N turns` padded, or only spaces when the turn count is unknown. */
  readonly turns: string;
  /**
   * The id label, `● current` for the current session; when the terminal is too narrow for the id
   * column, "" for other sessions and `●` for the current one.
   */
  readonly suffix: string;
}

/**
 * Lay out the visible rows (pure): `age · title-or-first-message · N turns  id`. The summary gets what
 * the width leaves, at most {@link SESSION_PICKER_SUMMARY_MAX} cells; the id column goes before the
 * summary falls under {@link SESSION_PICKER_SUMMARY_MIN}, and the current session then keeps a `●`.
 * No row wraps at 80 columns; columns align.
 */
export function sessionPickerRowTexts(
  visible: readonly ChatSessionSummary[],
  labels: readonly string[],
  columns: number,
  now: number
): readonly SessionPickerRowText[] {
  const ages = visible.map((s) => relativeAge(s.updatedAt ?? s.createdAt, now));
  const turns = visible.map(turnsLabel);
  const suffixes = visible.map((s, i) => (s.current ? SESSION_PICKER_CURRENT_MARK : labels[i] ?? shortSessionId(s.id)));
  const summaries = visible.map(sessionSummaryText);
  const widest = (values: readonly string[]): number => values.reduce((max, value) => Math.max(max, receiptCellWidth(value)), 0);
  const ageWidth = widest(ages);
  const turnsWidth = widest(turns);
  const suffixWidth = widest(suffixes);
  // Border (2) + padding (2), the row marker (2), selection marker (2), the "NN. " index (4), and two " · " separators.
  const fixed = 4 + 2 + 2 + 4 + ageWidth + 3 + 3 + turnsWidth;
  let showSuffix = true;
  let budget = columns - fixed - 2 - suffixWidth;
  // The fewest cells a summary is ever cut to; the current session's narrow mark comes out of it.
  let floor = SESSION_PICKER_SUMMARY_MIN / 2;
  if (budget < SESSION_PICKER_SUMMARY_MIN) {
    showSuffix = false;
    // The current session keeps its mark ("  ●") when the id column goes.
    const narrowMark = visible.some((s) => s.current) ? 2 + receiptCellWidth(SESSION_PICKER_CURRENT_MARK_NARROW) : 0;
    budget = columns - fixed - narrowMark;
    floor -= narrowMark;
  }
  budget = Math.max(floor, Math.min(SESSION_PICKER_SUMMARY_MAX, budget));
  const cut = summaries.map((summary) => truncateCells(summary, budget));
  const summaryWidth = widest(cut);
  return visible.map((s, i) => ({
    age: padCells(ages[i] ?? "", ageWidth),
    summary: padCells(cut[i] ?? "", summaryWidth),
    turns: padCells(turns[i] ?? "", turnsWidth),
    suffix: showSuffix ? suffixes[i] ?? "" : s.current ? SESSION_PICKER_CURRENT_MARK_NARROW : ""
  }));
}

export interface SessionPickerProps extends WithTheme {
  /** This project's sessions in any order; the picker shows {@link orderResumableSessions} of them. */
  readonly sessions: readonly ChatSessionSummary[];
  /** Refresh the picker with another archive view. */
  readonly loadSessions?: (archiveFilter: ChatSessionArchiveFilter) => Promise<readonly ChatSessionSummary[]>;
  readonly archiveFilter?: ChatSessionArchiveFilter;
  /** Archive or restore explicitly selected sessions. */
  readonly onArchive?: (ids: readonly string[], archived: boolean) => Promise<void> | void;
  readonly now?: number;
  /** Terminal width; defaults to the live stdout columns. */
  readonly columns?: number;
  readonly onResume: (id: string) => void;
  readonly onCancel: () => void;
  /**
   * W2-09: load a session's transcript for the Ctrl+E peek (the App wires the controller's
   * `loadSessionTranscript`). When absent, the peek key is neither advertised nor handled.
   */
  readonly loadPeek?: (id: string) => Promise<readonly PeekSourceMessage[]>;
}

/** The Ctrl+E peek state: which session, and its last lines once loaded. */
interface PeekState {
  readonly id: string;
  readonly lines: readonly string[];
  readonly loading: boolean;
}

/** The parts of Ink's key the picker reads (a replayed chunk step sets only the one it stands for). */
type SessionPickerKey = Partial<Pick<Key, "upArrow" | "downArrow" | "return" | "escape" | "ctrl" | "meta" | "tab" | "backspace" | "delete">>;

/** Bracketed-paste markers as `useInput` delivers them: each its own event, ESC stripped. */
const PASTE_START_INPUT = "[200~";
const PASTE_END_INPUT = "[201~";

/**
 * The session resume picker overlay (SE1): a bordered list of this project's saved sessions, one row
 * each — relative age of the last activity · `/title` or first user message · turn count, the id as a
 * dim suffix. The list is {@link orderResumableSessions}: sessions with a turn or a `/title`, most
 * recently active first, the current session last (marked `● current`); an empty launch is never
 * listed (TUI-B04 X31, audit PAR-09 and PWR-15). The highlight starts on row 1, the newest session you
 * are not in. Only `SESSION_PICKER_MAX_VISIBLE` rows render (a 1000+ session project used to dump every
 * row, QA #18); typing or pasting filters by id, title or first message. `↑/↓` navigate, `1`-`9`
 * quick-pick (while not filtering), Enter resumes (the App dispatches the real `/resume <id>`), Ctrl+E
 * peeks, Esc closes the peek first and then cancels. Every key acts on the state the keys before it
 * produced, however fast they come, and a chunk that mixes text with Enter or backspaces replays as
 * those keys (an Enter inside a bracketed paste is text). Single `useInput` owner, reusing the model
 * picker's pure key machine for select/move/cancel.
 */
export function SessionPicker({ theme, sessions, loadSessions, archiveFilter = "active", onArchive, now, columns, onResume, onCancel, loadPeek }: SessionPickerProps) {
  const [sel, setSelState] = useState(0);
  const [query, setQueryState] = useState("");
  const [peek, setPeekState] = useState<PeekState | undefined>(undefined);
  const [selectedIds, setSelectedIdsState] = useState<ReadonlySet<string>>(new Set());
  const [listedSessions, setListedSessions] = useState<readonly ChatSessionSummary[]>(sessions);
  const [activeArchiveFilter, setActiveArchiveFilter] = useState<ChatSessionArchiveFilter>(archiveFilter);
  const [mutationBusy, setMutationBusy] = useState(false);
  // Key handling reads the picker's state from `live`, written the moment a key changes it, never
  // from this render's closure. Ink subscribes the input handler in a passive effect after each
  // render, so a key that lands between a state change and that effect (Enter right after a typed
  // filter, a digit right after a letter, Esc right after Ctrl+E) reaches the previous render's
  // handler. Read from `live`, every key acts on the state the keys before it produced.
  const live = useRef<{ query: string; sel: number; peek: PeekState | undefined; pasteEventAt: number | undefined; selectedIds: ReadonlySet<string>; archiveFilter: ChatSessionArchiveFilter }>({
    query: "",
    sel: 0,
    peek: undefined,
    pasteEventAt: undefined,
    selectedIds: new Set(),
    archiveFilter
  });
  const setQuery = (next: (current: string) => string): void => {
    live.current.query = next(live.current.query);
    setQueryState(live.current.query);
  };
  const setSel = (next: (current: number) => number): void => {
    live.current.sel = next(live.current.sel);
    setSelState(live.current.sel);
  };
  const setPeek = (next: (current: PeekState | undefined) => PeekState | undefined): void => {
    live.current.peek = next(live.current.peek);
    setPeekState(live.current.peek);
  };
  const setSelectedIds = (next: (current: ReadonlySet<string>) => ReadonlySet<string>): void => {
    live.current.selectedIds = next(live.current.selectedIds);
    setSelectedIdsState(live.current.selectedIds);
  };
  const { stdout } = useStdout();
  const clock = now ?? Date.now();
  const cols = columns ?? stdout?.columns ?? 80;

  const listed = orderResumableSessions(listedSessions);
  // The list as of the latest render, for keys handled before the next one.
  const listedRef = useRef(listed);
  listedRef.current = listed;
  live.current.archiveFilter = activeArchiveFilter;
  const filtered = filterSessions(listed, query);
  const visible = filtered.slice(0, SESSION_PICKER_MAX_VISIBLE);
  // Labels are computed across the VISIBLE set, so two rows on screen can never read alike.
  const visibleLabels = sessionIdLabels(visible.map((s) => s.id));
  const rowTexts = sessionPickerRowTexts(visible, visibleLabels, cols, clock);
  const hiddenCount = filtered.length - visible.length;

  /** The rows on screen once every key so far has applied (the filter as of the last key). */
  const liveVisible = (): readonly ChatSessionSummary[] =>
    filterSessions(listedRef.current, live.current.query).slice(0, SESSION_PICKER_MAX_VISIBLE);
  const resume = (index: number): boolean => {
    const picked = liveVisible()[index];
    if (picked === undefined) {
      return false;
    }
    onResume(picked.id);
    return true;
  };

  const reloadArchiveView = (nextFilter: ChatSessionArchiveFilter): void => {
    if (loadSessions === undefined || mutationBusy) {
      return;
    }
    setMutationBusy(true);
    void loadSessions(nextFilter)
      .then((next) => {
        setListedSessions(next);
        setActiveArchiveFilter(nextFilter);
        live.current.archiveFilter = nextFilter;
        setSel(() => 0);
        setSelectedIds(() => new Set());
      })
      .finally(() => setMutationBusy(false));
  };

  const mutateArchive = (archived: boolean): void => {
    if (onArchive === undefined || mutationBusy) {
      return;
    }
    const visibleNow = liveVisible();
    const highlighted = visibleNow[live.current.sel];
    const ids = live.current.selectedIds.size > 0
      ? [...live.current.selectedIds]
      : highlighted === undefined ? [] : [highlighted.id];
    if (ids.length === 0) {
      return;
    }
    setMutationBusy(true);
    void Promise.resolve(onArchive(ids, archived))
      .then(() => loadSessions?.(live.current.archiveFilter))
      .then((next) => {
        if (next !== undefined) {
          setListedSessions(next);
        }
        setSelectedIds(() => new Set());
        setSel(() => 0);
      })
      .finally(() => setMutationBusy(false));
  };

  /** Handle one key; true when it closed the picker (resumed or cancelled), so nothing after it runs. */
  const handleKey = (ch: string, key: SessionPickerKey): boolean => {
    // W4-03 — mouse: the wheel moves the highlight (arrow-key parity), a left-click opens the
    // highlighted session (there is no terminal-position oracle for a bordered overlay, so a click
    // activates the current row rather than guessing which row the pointer landed on). Handled FIRST
    // so the raw SGR sequence never falls through into the type-to-filter buffer.
    const mouse = parseMouseEvent(ch);
    if (mouse !== undefined) {
      if (mouse.kind === "wheel-up") {
        setSel((s) => Math.max(0, s - 1));
      } else if (mouse.kind === "wheel-down") {
        const count = liveVisible().length;
        setSel((s) => Math.min(Math.max(0, count - 1), s + 1));
      } else if (mouse.kind === "click" && mouse.button === "left") {
        return resume(live.current.sel);
      }
      return false;
    }
    // Esc closes an open peek first; only an Esc with no peek open cancels the picker (audit PWR-15).
    if (key.escape === true && live.current.peek !== undefined) {
      setPeek(() => undefined);
      return false;
    }
    // W2-09: Ctrl+E toggles a last-lines peek of the highlighted session (loaded from its
    // persisted transcript — never a model claim). Pressing it on the peeked session closes it.
    if (key.ctrl === true && ch === "e") {
      const target = liveVisible()[live.current.sel];
      if (loadPeek === undefined || target === undefined) {
        return false;
      }
      if (live.current.peek?.id === target.id) {
        setPeek(() => undefined);
        return false;
      }
      setPeek(() => ({ id: target.id, lines: [], loading: true }));
      void loadPeek(target.id)
        .then((messages) => {
          setPeek((prev) => prev?.id === target.id
            ? { id: target.id, lines: transcriptPeekLines(messages), loading: false }
            : prev);
        })
        .catch(() => {
          setPeek((prev) => prev?.id === target.id
            ? { id: target.id, lines: [], loading: false }
            : prev);
        });
      return false;
    }
    if (key.backspace === true || key.delete === true) {
      if (live.current.query.length > 0) {
        setQuery((q) => Array.from(q).slice(0, -1).join(""));
        setSel(() => 0);
      }
      return false;
    }
    // Space toggles an explicit bulk-action selection. Without a selection, archive/unarchive acts
    // on the highlighted row, which keeps the common one-session action quick without hiding scope.
    if (live.current.query.length === 0 && ch === " ") {
      const target = liveVisible()[live.current.sel];
      if (target !== undefined) {
        setSelectedIds((current) => {
          const next = new Set(current);
          if (next.has(target.id)) next.delete(target.id); else next.add(target.id);
          return next;
        });
      }
      return false;
    }
    if (live.current.query.length === 0 && ch === "A") {
      mutateArchive(true);
      return false;
    }
    if (live.current.query.length === 0 && ch === "U") {
      mutateArchive(false);
      return false;
    }
    if (live.current.query.length === 0 && ch === "V") {
      const next: ChatSessionArchiveFilter = live.current.archiveFilter === "active"
        ? "archived"
        : live.current.archiveFilter === "archived" ? "all" : "active";
      reloadArchiveView(next);
      return false;
    }
    // Typed or pasted text builds the filter, a whole chunk at a time. While the filter is EMPTY, a
    // lone digit keeps its 1-9 quick-pick meaning (handled by the shared key machine below); once
    // filtering, digits type into the query.
    const text = key.ctrl !== true && key.meta !== true && key.return !== true && key.escape !== true && key.tab !== true
      ? filterChunkText(ch)
      : undefined;
    const digitQuickPick = live.current.query.length === 0 && /^[0-9]$/.test(ch);
    if (text !== undefined && !digitQuickPick) {
      setQuery((q) => q + text);
      setSel(() => 0);
      return false;
    }
    const count = liveVisible().length;
    const action = modelPickerAction(ch, key, live.current.sel, count);
    if (action.kind === "select") {
      return resume(action.index);
    }
    if (action.kind === "move") {
      setSel((s) => Math.min(Math.max(0, s + action.delta), count - 1));
    } else if (action.kind === "cancel") {
      onCancel();
      return true;
    }
    return false;
  };

  useInput((input, key) => {
    const ch = input ?? "";
    // Bracketed-paste markers reach the picker as their own events (ESC stripped). Text between
    // them is pasted, never keys: an Enter inside a paste does not resume anything. A paste whose
    // end marker never arrives is over after the input guard's gap (PASTE_STALE_MS), as there.
    const at = Date.now();
    if (ch === PASTE_START_INPUT) {
      live.current.pasteEventAt = at;
      return;
    }
    if (ch === PASTE_END_INPUT) {
      live.current.pasteEventAt = undefined;
      return;
    }
    const pasting = live.current.pasteEventAt !== undefined && at - live.current.pasteEventAt <= PASTE_STALE_MS;
    live.current.pasteEventAt = pasting ? at : undefined;
    if (pasting && key.return) {
      return;
    }
    const steps = pasting || key.ctrl || key.meta ? undefined : splitPickerChunk(ch);
    if (steps === undefined) {
      handleKey(ch, key);
      return;
    }
    // A chunk that mixes text with Enter or backspaces (typed between two reads) replays as keys.
    for (const step of steps) {
      const closed = step.kind === "enter"
        ? handleKey("", { return: true })
        : step.kind === "erase"
          ? handleKey("", { backspace: true })
          : handleKey(step.text, {});
      if (closed) {
        return;
      }
    }
  });

  return (
    <Box borderStyle="round" borderColor={theme.glow} backgroundColor={theme.panel} flexDirection="column" paddingX={1}>
      <Text bold color={theme.accent}>{`resume a session · ${activeArchiveFilter}`}</Text>
      {query.length > 0 ? (
        <Text color={theme.muted}>{`filter: ${query} · ${filtered.length} match${filtered.length === 1 ? "" : "es"}`}</Text>
      ) : null}
      <Box flexDirection="column" marginTop={1}>
        {listed.length === 0 ? (
          <Text color={theme.muted}>{"no past sessions yet — they're saved as you chat."}</Text>
        ) : visible.length === 0 ? (
          <Text color={theme.muted}>{"no sessions match — backspace to clear the filter."}</Text>
        ) : (
          visible.map((s, i) => {
            const active = sel === i;
            const selected = live.current.selectedIds.has(s.id);
            const row = rowTexts[i];
            return (
              <Text key={s.id}>
                <Text color={active ? theme.accentBright : theme.dim}>{active ? "▸ " : "  "}</Text>
                <Text color={active ? theme.accentBright : theme.text} bold={active} inverse={active}>
                  {/* S15: pad the index so 1-9 and 10+ share a column (every column stays aligned). */}
                  {`${selected ? "✓ " : "  "}${String(i + 1).padStart(2)}. ${row?.age ?? ""} · ${row?.summary ?? ""}`}
                </Text>
                {/* No turn count (a hosted conversation): blank, the separator too, so columns still align. */}
                <Text color={theme.muted}>{`${row !== undefined && row.turns.trim().length > 0 ? " · " : "   "}${row?.turns ?? ""}`}</Text>
                {row !== undefined && row.suffix.length > 0 ? (
                  <Text color={s.current ? theme.success : theme.dim}>{`  ${row.suffix}`}</Text>
                ) : null}
              </Text>
            );
          })
        )}
      </Box>
      {hiddenCount > 0 ? (
        <Text color={theme.muted}>{`showing ${visible.length} of ${filtered.length} — type to filter`}</Text>
      ) : null}
      {peek !== undefined ? (
        <Box flexDirection="column" marginTop={1}>
          <Text color={theme.muted}>{`peek · ${shortSessionId(peek.id)} — last ${SESSION_PEEK_LINES} lines`}</Text>
          {peek.loading ? (
            <Text color={theme.dim}>{"loading…"}</Text>
          ) : peek.lines.length === 0 ? (
            <Text color={theme.dim}>{"empty transcript — nothing saved yet."}</Text>
          ) : (
            peek.lines.map((line, i) => <Text key={`peek-${i}`} color={theme.dim}>{`  ${line}`}</Text>)
          )}
        </Box>
      ) : null}
      <Box marginTop={1}>
        <Text color={theme.dim}>
          {`↑/↓ select · space mark · A archive · U unarchive · V ${activeArchiveFilter === "all" ? "active" : activeArchiveFilter === "active" ? "archived" : "all"}${loadPeek !== undefined ? " · ctrl+e peek" : ""} · esc ${peek !== undefined ? "close peek" : "cancel"}${mutationBusy ? " · updating…" : ""}`}
        </Text>
      </Box>
    </Box>
  );
}
