import { Box, Text, useInput } from "ink";
import { useRef } from "react";
import type { WithTheme } from "../types.js";
import { sanitizeStrayPromptText } from "../terminal-input.js";
import { keyBindingGlyph } from "../keybindings.js";
import type { TuiKeymap, TuiKeymapAction } from "../keymap.js";
import { truncateText } from "../../utils.js";

/**
 * W2-13 — the `?`-on-an-empty-composer quick-help sheet. A bare `?` typed into an empty composer
 * (never mid-text) pops this over the input: the keys that DO something in the composer's CURRENT
 * state, plus the three highest-value slash commands this user has exercised least (a gentle "you
 * haven't tried these yet"). Everything here is a pure, tested projection — the Ink component is a
 * thin shell — and every row states what the build does RIGHT NOW, never a promise.
 */

/** Which composer state the sheet describes. Only `idle`/`busy` are reachable: `?` fires from the
 *  composer, and while another overlay owns the keyboard the composer isn't mounted to receive it. */
export type QuickHelpMode = "idle" | "busy";

/** One shortcut row: a key chord and the present-tense effect it has in this state right now. */
export interface QuickHelpKeyRow {
  readonly keys: string;
  readonly label: string;
  /** Set when `/keymap` can rebind this row's chord: the sheet then shows the ACTIVE chord. */
  readonly rebind?: TuiKeymapAction;
  /** The default glyph inside `keys` that a rebind replaces (`⌃R` in `↑ · ⌃R`); the whole `keys` when absent. */
  readonly rebindGlyph?: string;
}

/** A slash command surfaced because the user under-uses it — carries its REAL registry summary. */
export interface QuickHelpCommand {
  readonly name: string;
  readonly summary: string;
}

/** The fully-resolved sheet: a state banner, the state's key rows, an optional note, and ≤3 commands. */
export interface QuickHelpSheet {
  readonly mode: QuickHelpMode;
  readonly stateLabel: string;
  readonly keys: readonly QuickHelpKeyRow[];
  readonly commands: readonly QuickHelpCommand[];
  readonly note?: string;
}

/**
 * IDLE keys, written with their DEFAULT chords. A row `/keymap` can rebind names its action, and
 * {@link resolveQuickHelpKeys} swaps in the ACTIVE chord, so after `/keymap set palette ctrl+o` the
 * sheet says ⌃O, as `/keys` does.
 */
export const QUICK_HELP_IDLE_KEYS: readonly QuickHelpKeyRow[] = [
  { keys: "⏎", label: "send  ·  ⌥⏎ · ⇧⏎ for a newline" },
  { keys: "/", label: "commands  ·  @ to attach a file" },
  { keys: "↑ · ⌃R", label: "recall or search your earlier messages", rebind: "history-search", rebindGlyph: "⌃R" },
  { keys: "⌃P", label: "command palette — fuzzy-search every command", rebind: "palette" },
  { keys: "⌃T", label: "transcript pager — full tool output · /copy · /raw" },
  { keys: "Esc Esc", label: "bring your last message back to edit" },
  { keys: "⌃C", label: "quit" },
];

/**
 * BUSY keys — the Wave-2 verbs while a turn runs: steer (interrupt → your next message steers),
 * queue (a follow-up lands after the turn), and the pager (read what the tools produced so far).
 * The plan/todo panel needs no key, so it rides in {@link QUICK_HELP_BUSY_NOTE}.
 */
export const QUICK_HELP_BUSY_KEYS: readonly QuickHelpKeyRow[] = [
  { keys: "⏎", label: "queue a follow-up — it runs after this turn" },
  { keys: "⌃S", label: "steer now — inject the draft (or newest queued message) at the next safe boundary" },
  { keys: "Esc", label: "interrupt — your next message steers from here" },
  { keys: "⌃T", label: "transcript pager — the tool output so far" },
  { keys: "⌃A", label: "watch the society — per-member activity (when one's running)" },
  { keys: "⌃C", label: "stop the turn" },
];

/** The todo/plan verb: it's a panel, not a key, so it's stated as the busy sheet's footnote. */
export const QUICK_HELP_BUSY_NOTE = "the plan checklist under the prompt ticks each step as it lands";

/**
 * The curated high-value catalog, ordered most-worth-teaching first (the order breaks usage ties).
 * These are only CANDIDATES — {@link resolveQuickHelpCommands} keeps a name only if it is a real,
 * currently-registered command, and takes its summary from the live registry, so the sheet can
 * never advertise a command that does not exist.
 */
export const QUICK_HELP_HIGH_VALUE: readonly string[] = [
  "/compact",
  "/schedule",
  "/talk",
  "/overview",
  "/import",
  "/skills",
  "/diff",
  "/keymap",
  "/memory",
  "/processes",
  "/workflow",
  "/resume",
];

/** The leading whitespace-delimited token of a submitted line, lower-cased (its command, if any). */
function firstToken(line: string): string {
  return (line.trim().split(/\s+/)[0] ?? "").toLowerCase();
}

/** How many times `name` was the command of a submitted history line (case-insensitive, whole token). */
export function countCommandUsage(history: readonly string[], name: string): number {
  const needle = name.toLowerCase();
  let count = 0;
  for (const line of history) {
    if (firstToken(line) === needle) {
      count += 1;
    }
  }
  return count;
}

/**
 * Intersect the curated high-value NAMES with the commands actually available, preserving the
 * curated order and pulling each summary from the live registry entry. A name with no live match
 * (or an alias-only stub) is dropped — existence is guaranteed for everything returned.
 */
export function resolveQuickHelpCommands(
  available: readonly QuickHelpCommand[],
  highValueNames: readonly string[] = QUICK_HELP_HIGH_VALUE,
): readonly QuickHelpCommand[] {
  const byName = new Map<string, QuickHelpCommand>();
  for (const entry of available) {
    byName.set(entry.name.toLowerCase(), entry);
  }
  const out: QuickHelpCommand[] = [];
  const seen = new Set<string>();
  for (const name of highValueNames) {
    const key = name.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    const entry = byName.get(key);
    if (entry !== undefined && entry.summary.trim().length > 0) {
      out.push({ name: entry.name, summary: entry.summary });
      seen.add(key);
    }
  }
  return out;
}

/**
 * The `limit` LEAST-used candidates (lowest history count first). A stable sort keeps the curated
 * order among ties, so a never-used command that ranks high in the catalog surfaces first — the
 * point is to teach commands this user hasn't discovered, not to rank by raw frequency.
 */
export function pickUnderusedCommands(
  history: readonly string[],
  candidates: readonly QuickHelpCommand[],
  limit = 3,
): readonly QuickHelpCommand[] {
  return candidates
    .map((command, index) => ({ command, index, uses: countCommandUsage(history, command.name) }))
    .sort((a, b) => (a.uses !== b.uses ? a.uses - b.uses : a.index - b.index))
    .slice(0, Math.max(0, limit))
    .map((entry) => entry.command);
}

/**
 * Show each rebindable row with the chord the ACTIVE keymap gives its action (pure). With no keymap,
 * or an action the keymap does not hold, the row keeps its default chord.
 */
export function resolveQuickHelpKeys(rows: readonly QuickHelpKeyRow[], keymap?: TuiKeymap): readonly QuickHelpKeyRow[] {
  if (keymap === undefined) {
    return rows;
  }
  return rows.map((row) => {
    const binding = row.rebind !== undefined ? keymap.get(row.rebind) : undefined;
    if (binding === undefined) {
      return row;
    }
    const glyph = keyBindingGlyph(binding);
    return { ...row, keys: row.rebindGlyph !== undefined ? row.keys.replace(row.rebindGlyph, glyph) : glyph };
  });
}

/** Fold state + history + the live command registry + the active keymap into the renderable sheet (pure). */
export function buildQuickHelp(input: {
  readonly mode: QuickHelpMode;
  readonly history: readonly string[];
  readonly commands: readonly QuickHelpCommand[];
  readonly highValueNames?: readonly string[];
  readonly commandLimit?: number;
  /** The ACTIVE keymap (defaults plus `/keymap` overrides); absent shows the default chords. */
  readonly keymap?: TuiKeymap;
}): QuickHelpSheet {
  const { mode, history, commands, highValueNames, commandLimit = 3, keymap } = input;
  const resolved = resolveQuickHelpCommands(commands, highValueNames ?? QUICK_HELP_HIGH_VALUE);
  const sheet: QuickHelpSheet = {
    mode,
    stateLabel: mode === "busy" ? "Omega is working" : "ready for your message",
    keys: resolveQuickHelpKeys(mode === "busy" ? QUICK_HELP_BUSY_KEYS : QUICK_HELP_IDLE_KEYS, keymap),
    commands: pickUnderusedCommands(history, resolved, commandLimit),
    ...(mode === "busy" ? { note: QUICK_HELP_BUSY_NOTE } : {}),
  };
  return sheet;
}

export interface QuickHelpProps extends WithTheme {
  readonly mode: QuickHelpMode;
  /** Submitted-input history — drives the "commands you haven't tried" ranking. */
  readonly history: readonly string[];
  /** The live command registry (name + summary) — the only source of the surfaced commands. */
  readonly commands: readonly QuickHelpCommand[];
  /** Terminal width — caps the card so it doesn't stretch into a full-width empty band. */
  readonly columns?: number;
  /** Test seam: override the curated high-value catalog. */
  readonly highValueNames?: readonly string[];
  /** The ACTIVE keymap, so a rebound chord shows as rebound (App passes its resolved keymap). */
  readonly keymap?: TuiKeymap;
  /** Close the sheet (Esc, `?` again, Enter, Ctrl-C — or any key it does not own). */
  readonly onClose: () => void;
  /** Text typed while the sheet was up, handed to the (empty) composer as the sheet closes. */
  readonly onType?: (text: string) => void;
}

/**
 * A key typed within this long of the sheet opening is the user typing THROUGH the `?` (a question
 * like `?how do I undo`), so the `?` that opened the sheet is kept; later typing starts a new message.
 */
export const QUICK_HELP_TYPE_THROUGH_MS = 1_000;

interface QuickHelpKey {
  readonly escape?: boolean;
  readonly return?: boolean;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
  /** Navigation keys carry no text; like every other key they just close the sheet. */
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
  readonly leftArrow?: boolean;
  readonly rightArrow?: boolean;
}

export type QuickHelpKeyAction =
  | { readonly kind: "close" }
  /** Close, and put this text in the composer. */
  | { readonly kind: "type"; readonly text: string };

/**
 * Pure key dispatch for the sheet. It is a cheat sheet, not a modal: it used to swallow every key but
 * Esc/Enter/`?`, so `?how do I undo⏎` left an empty composer and sent nothing, and the footer's
 * "/ to browse every command" did nothing. Now every key closes it; printable text (and `/`) goes to
 * the composer.
 */
export function quickHelpKeyAction(input: string, key: QuickHelpKey, openForMs: number): QuickHelpKeyAction {
  if (key.escape || key.return || key.ctrl || key.meta || input === "?") {
    return { kind: "close" };
  }
  const text = sanitizeStrayPromptText(input);
  if (text === undefined) {
    return { kind: "close" };
  }
  if (text.startsWith("/")) {
    return { kind: "type", text };
  }
  return { kind: "type", text: openForMs < QUICK_HELP_TYPE_THROUGH_MS ? `?${text}` : text };
}

/**
 * The quick-help overlay. Thin shell over {@link buildQuickHelp}: it owns only its own dismiss keys
 * (Esc / `?` toggle / Enter) while mounted — App stands its global handler down for the duration,
 * exactly like every other overlay.
 */
export function QuickHelp({ theme, mode, history, commands, columns, highValueNames, keymap, onClose, onType }: QuickHelpProps) {
  const sheet = buildQuickHelp({
    mode,
    history,
    commands,
    ...(highValueNames !== undefined ? { highValueNames } : {}),
    ...(keymap !== undefined ? { keymap } : {}),
  });
  const openedAtRef = useRef(Date.now());
  useInput((input, key) => {
    const action = quickHelpKeyAction(input, key, Date.now() - openedAtRef.current);
    onClose();
    if (action.kind === "type") { onType?.(action.text); }
  });

  const width = columns !== undefined ? Math.max(20, Math.min(columns, 88)) : undefined;
  const keyWidth = Math.min(Math.max(...sheet.keys.map((row) => row.keys.length), 6), 12);
  const nameWidth = sheet.commands.length > 0
    ? Math.min(Math.max(...sheet.commands.map((command) => command.name.length), 6), 16)
    : 0;
  const contentWidth = width === undefined ? undefined : Math.max(8, width - 4);
  const rowLabelWidth = contentWidth === undefined ? undefined : Math.max(1, contentWidth - keyWidth - 2);
  const commandSummaryWidth = contentWidth === undefined ? undefined : Math.max(1, contentWidth - nameWidth - 2);
  const footer = "keys act at the prompt — any key closes this  ·  keep typing, it goes to your message  ·  / browse commands";

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.glow}
      paddingX={1}
      {...(theme.panel !== undefined ? { backgroundColor: theme.panel } : {})}
      {...(width !== undefined ? { width } : {})}
    >
      <Box>
        <Text color={theme.accent} bold>{"? "}</Text>
        <Text color={theme.text} bold>quick help</Text>
        <Text color={theme.muted}>{`   ${sheet.stateLabel}`}</Text>
      </Box>

      <Box marginTop={1} flexDirection="column">
        {sheet.keys.map((row) => (
          <Box key={row.keys}>
            <Text color={theme.accent}>{row.keys.padEnd(keyWidth)}</Text>
            <Text color={theme.text}>{`  ${rowLabelWidth === undefined ? row.label : truncateText(row.label, rowLabelWidth)}`}</Text>
          </Box>
        ))}
      </Box>

      {sheet.note !== undefined ? (
        <Box marginTop={1}>
          <Text color={theme.muted}>{`▸ ${sheet.note}`}</Text>
        </Box>
      ) : null}

      {sheet.commands.length > 0 ? (
        <Box marginTop={1} flexDirection="column">
          <Text color={theme.highlight} bold>you haven't tried these yet</Text>
          {sheet.commands.map((command) => (
            <Box key={command.name}>
              <Text color={theme.accentBright}>{command.name.padEnd(nameWidth)}</Text>
              <Text color={theme.muted}>{`  ${commandSummaryWidth === undefined ? command.summary : truncateText(command.summary, commandSummaryWidth)}`}</Text>
            </Box>
          ))}
        </Box>
      ) : null}

      <Box marginTop={1}>
        <Text color={theme.muted}>{contentWidth === undefined ? footer : truncateText(footer, contentWidth)}</Text>
      </Box>
    </Box>
  );
}
