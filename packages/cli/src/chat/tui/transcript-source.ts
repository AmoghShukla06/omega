/**
 * W2-03 — the transcript pager's source + `/copy`/`/raw` logic (pure; one concern: turning the
 * LIVE Ink transcript plus the DURABLE session record into numbered, searchable, copyable
 * entries). The Ink shell (`components/TranscriptPager.tsx`) and the App seam render/execute what
 * this module computes:
 *
 *  - `buildTranscriptEntries` — merge: the durable record's user/assistant turns are the exact
 *    RAW SOURCE (a collapsed `[pasted N lines…]` echo overlays to its full persisted payload);
 *    live-only cards (tool output, system lines, slash echoes) weave in where they appear; saved
 *    turns no longer on screen (cleared/older) are prepended — the record outlives the screen.
 *  - `pagerLines` — flatten entries into display lines; tool cards keep their FULL output here
 *    (retro-expand: the scrollback card truncates, the pager never does). Raw mode = verbatim,
 *    unclassified source; default mode classifies lines (heading/code/bullet/quote) for tone.
 *  - search (`searchMatches`/`stepMatch`) + scroll (`clampTop`/`centerOn`) helpers.
 *  - `/copy [n]` + `/raw` parsing, copy-target resolution, the OSC-52 escape, the OS clipboard
 *    bridge command table, and TRUE receipt copy for each delivery outcome.
 */
import stringWidth from "string-width";
import wrapAnsi from "wrap-ansi";
import {
  codeBlockChooseHeader,
  codeBlockFirstLine,
  codeBlockLabel,
  codeBlockListRow,
  codeBlockNoneMessage,
  codeBlockOutOfRangeMessage,
  selectCodeBlock,
  type CodeBlock,
} from "../code-blocks.js";
import type { TuiMessage, TuiRole } from "./types.js";
import { summarizeToolProgressGroup } from "./tool-progress.js";
import { formatToolOutput } from "./tool-card-body.js";
import { readToolOutputFile } from "./tool-output-artifacts.js";

// ---------------------------------------------------------------------------
// Entries — what `/copy <n>` addresses and the pager numbers.
// ---------------------------------------------------------------------------

export interface TranscriptEntry {
  /** 1-based entry number — the `n` in `/copy <n>`, shown on the pager's entry headers. */
  readonly n: number;
  readonly role: TuiRole;
  /** Header label — role, or the tool card's name/state/detail/elapsed summary. */
  readonly title: string;
  /** The exact copy source: durable record content where matched, else the live text/output. */
  readonly rawText: string;
  /** Retained provider reasoning attached to an assistant entry, shown in the pager and search. */
  readonly reasoning?: string;
  readonly reasoningDurationMs?: number;
  /** 1-based conversation turn for user entries; absent for replies, tools and system rows. */
  readonly turn?: number;
  /** "record" when the durable session record supplied the raw source; "live" otherwise. */
  readonly source: "record" | "live";
}

export interface TranscriptSource {
  readonly entries: readonly TranscriptEntry[];
  /** True only when the durable record actually contributed content — header copy keys on it. */
  readonly durableBacked: boolean;
}

/** A live user line that is a real TURN echo (not a slash/`!shell` line — those never persist). */
function isTurnEcho(message: TuiMessage): boolean {
  return (
    message.role === "assistant" ||
    (message.role === "user" && !message.text.startsWith("/") && !message.text.startsWith("!"))
  );
}

/** Both standalone cards and group members copy the saved body, falling back to the retained preview. */
function toolBodySource(tool: TuiMessage["tool"], fallback: string): string {
  const saved = tool?.outputPath === undefined ? undefined : readToolOutputFile(tool.outputPath);
  return saved ?? tool?.output ?? fallback;
}

/** The tool card's one-line header: `tool ✓ name — detail 2.1s`. */
function toolTitle(message: TuiMessage): string {
  if (message.toolGroup !== undefined && message.toolGroup.length > 0) {
    const grp = summarizeToolProgressGroup(message.toolGroup);
    return `tool ✓ ${grp.title} · ${message.toolGroup.length} tools`;
  }
  const tool = message.tool;
  if (tool === undefined) {
    return "tool";
  }
  const glyph = tool.state === "ok" ? "✓" : tool.state === "failed" ? "✗" : "…";
  const detail =
    tool.detail !== undefined && tool.detail.length > 0
      ? ` — ${tool.detail.length > 40 ? `${tool.detail.slice(0, 39)}…` : tool.detail}`
      : "";
  const elapsed = tool.elapsedMs !== undefined ? ` ${(tool.elapsedMs / 1000).toFixed(1)}s` : "";
  return `tool ${glyph} ${tool.name}${detail}${elapsed}`;
}

function reasoningFields(
  message: TuiMessage,
): Pick<TranscriptEntry, "reasoning" | "reasoningDurationMs"> {
  if (
    message.role !== "assistant" ||
    message.reasoning === undefined ||
    message.reasoning.length === 0
  ) {
    return {};
  }
  return {
    reasoning: message.reasoning,
    ...(message.reasoningDurationMs !== undefined
      ? { reasoningDurationMs: message.reasoningDurationMs }
      : {}),
  };
}

/**
 * Merge the live transcript with the durable record. Alignment runs BACKWARD from the newest
 * turn: the live view shows the conversation's tail (a `/clear` empties the screen, never the
 * record), so the record's most recent turns pair with the most recent live turn echoes. On a
 * role mismatch the overlay stops (stay honest per-entry rather than guess); saved turns with no
 * live echo left are prepended in record order.
 */
export function buildTranscriptEntries(
  live: readonly TuiMessage[],
  durable: readonly TuiMessage[] | undefined,
): TranscriptSource {
  // a restored `/compact` summary row is part of the record but not a turn: it takes no
  // part in the turn alignment and is listed under its own label with the stored summary text.
  const durableRows = (durable ?? []).filter(
    (m) => m.compactionSummary !== undefined || m.role === "user" || m.role === "assistant",
  );
  const recordTurns = durableRows.filter((m) => m.compactionSummary === undefined);
  const liveTurnIdx: number[] = [];
  live.forEach((message, index) => {
    if (isTurnEcho(message)) {
      liveTurnIdx.push(index);
    }
  });
  const rawByLiveIdx = new Map<number, string>();
  let cursor = recordTurns.length - 1;
  for (let i = liveTurnIdx.length - 1; i >= 0 && cursor >= 0; i -= 1) {
    const liveMessage = live[liveTurnIdx[i]!]!;
    if (recordTurns[cursor]!.role !== liveMessage.role) {
      break; // alignment lost — later entries keep their live text, nothing is guessed
    }
    rawByLiveIdx.set(liveTurnIdx[i]!, recordTurns[cursor]!.text);
    cursor -= 1;
  }
  const firstAligned =
    cursor + 1 < recordTurns.length
      ? durableRows.indexOf(recordTurns[cursor + 1]!)
      : durableRows.length;
  const older = durableRows.slice(0, firstAligned);
  const olderHasSummary = older.some((message) => message.compactionSummary !== undefined);
  const entries: TranscriptEntry[] = [];
  let turn = 0;
  const turnFor = (role: TuiRole, text: string): number | undefined => {
    if (role !== "user" || text.startsWith("/") || text.startsWith("!")) {
      return undefined;
    }
    turn += 1;
    return turn;
  };
  for (const message of older) {
    const summary = message.compactionSummary;
    const rawText = summary !== undefined ? summary.text : message.text;
    const role = summary !== undefined ? "system" : message.role;
    const selectedTurn = turnFor(role, rawText);
    entries.push(
      summary !== undefined
        ? { n: entries.length + 1, role: "system", title: summary.label, rawText, source: "record" }
        : {
            n: entries.length + 1,
            role: message.role,
            title: message.role,
            rawText,
            ...reasoningFields(message),
            ...(selectedTurn !== undefined ? { turn: selectedTurn } : {}),
            source: "record",
          },
    );
  }
  for (let i = 0; i < live.length; i += 1) {
    const message = live[i]!;
    // The record lists the summary row above; its repaint on screen is the same row.
    if (message.compactionSummary !== undefined && olderHasSummary) continue;
    if (message.compactionSummary !== undefined) {
      entries.push({
        n: entries.length + 1,
        role: "system",
        title: message.compactionSummary.label,
        rawText: message.compactionSummary.text,
        source: "live",
      });
      continue;
    }
    if (message.role === "tool") {
      entries.push({
        n: entries.length + 1,
        role: "tool",
        title: toolTitle(message),
        rawText:
          message.toolGroup !== undefined && message.toolGroup.length > 0
            ? message.toolGroup
                .map((tool) => {
                  const header = `${tool.name}${tool.detail !== undefined ? ` ${tool.detail}` : ""}${tool.summary !== undefined ? ` · ${tool.summary}` : ""}`;
                  const body = toolBodySource(tool, "");
                  return body.length > 0 ? `${header}\n${body}` : header;
                })
                .join("\n")
            : toolBodySource(message.tool, message.text),
        source: "live",
      });
      continue;
    }
    const raw = rawByLiveIdx.get(i);
    const rawText = raw ?? message.text;
    const selectedTurn = turnFor(message.role, rawText);
    entries.push({
      n: entries.length + 1,
      role: message.role,
      title: message.role,
      rawText,
      ...(selectedTurn !== undefined ? { turn: selectedTurn } : {}),
      source: raw !== undefined ? "record" : "live",
      ...reasoningFields(message),
    });
  }
  return {
    entries,
    durableBacked: durable !== undefined && (rawByLiveIdx.size > 0 || older.length > 0),
  };
}

// ---------------------------------------------------------------------------
// Display lines — the pager's scroll/search unit.
// ---------------------------------------------------------------------------

export type PagerLineKind = "header" | "body" | "heading" | "code" | "bullet" | "quote" | "blank";

export interface PagerLine {
  readonly text: string;
  readonly kind: PagerLineKind;
  /** The entry this line belongs to (headers + bodies) — separators have none. */
  readonly entryN?: number;
  /** On a wrapped display row: the index of the logical line it was cut from. */
  readonly sourceIndex?: number;
}

/** One row in the pager's optional two-column unified-diff view. */
export interface SideBySideRow {
  /** A non-diff line that should span the viewport instead of becoming two cells. */
  readonly full?: string;
  readonly left?: string;
  readonly right?: string;
  readonly leftChange?: "removed" | "context";
  readonly rightChange?: "added" | "context";
  readonly text: string;
  readonly kind: PagerLineKind;
  readonly entryN?: number;
  readonly hunk?: boolean;
  /** On a display row: the index of the split row it was cut from. */
  readonly sourceIndex?: number;
}

/** One terminal row of the pager, from either view. */
export type PagerRow = PagerLine &
  Pick<SideBySideRow, "left" | "right" | "leftChange" | "rightChange">;

export function isDiffHunk(text: string): boolean {
  return /^@@\s-\d/.test(text);
}

function isDiffRemoval(text: string): boolean {
  return text.startsWith("-");
}

function isDiffAddition(text: string): boolean {
  return text.startsWith("+");
}

function isDiffBoundary(text: string): boolean {
  return text.length === 0 || text.startsWith("── ") || text.startsWith("@@");
}

/**
 * Pair the old and new rows in unified-diff hunks. Context stays aligned in both columns; a run of
 * removals and additions is zipped so an inserted line never shifts every row below it. Lines outside
 * a hunk span both columns unchanged, which keeps normal transcript prose and tool output intact.
 */
export function sideBySideRows(lines: readonly PagerLine[]): readonly SideBySideRow[] {
  const rows: SideBySideRow[] = [];
  let i = 0;
  let foundHunk = false;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!isDiffHunk(line.text)) {
      rows.push({
        full: line.text,
        text: line.text,
        kind: line.kind,
        ...(line.entryN === undefined ? {} : { entryN: line.entryN }),
      });
      i += 1;
      continue;
    }
    foundHunk = true;
    rows.push({
      full: line.text,
      text: line.text,
      kind: "heading",
      hunk: true,
      ...(line.entryN === undefined ? {} : { entryN: line.entryN }),
    });
    i += 1;
    while (i < lines.length && !isDiffBoundary(lines[i]!.text)) {
      const current = lines[i]!;
      if (isDiffRemoval(current.text) || isDiffAddition(current.text)) {
        const removals: PagerLine[] = [];
        const additions: PagerLine[] = [];
        while (i < lines.length && isDiffRemoval(lines[i]!.text)) removals.push(lines[i++]!);
        while (i < lines.length && isDiffAddition(lines[i]!.text)) additions.push(lines[i++]!);
        const count = Math.max(removals.length, additions.length);
        for (let offset = 0; offset < count; offset += 1) {
          const left = removals[offset];
          const right = additions[offset];
          const leftText = left === undefined ? "" : left.text.slice(1);
          const rightText = right === undefined ? "" : right.text.slice(1);
          rows.push({
            left: leftText,
            right: rightText,
            ...(left === undefined ? {} : { leftChange: "removed" as const }),
            ...(right === undefined ? {} : { rightChange: "added" as const }),
            text: `${leftText} │ ${rightText}`,
            kind: left !== undefined ? "code" : "bullet",
            ...(left?.entryN !== undefined || right?.entryN !== undefined
              ? ({ entryN: left?.entryN ?? right?.entryN } as { readonly entryN: number })
              : {}),
          });
        }
        continue;
      }
      const text = current.text.startsWith(" ") ? current.text.slice(1) : current.text;
      rows.push({
        left: text,
        right: text,
        leftChange: "context",
        rightChange: "context",
        text: `${text} │ ${text}`,
        kind: current.kind,
        ...(current.entryN === undefined ? {} : { entryN: current.entryN }),
      });
      i += 1;
    }
  }
  return foundHunk ? rows : [];
}

/** Classify one markdown line for tone (default mode only — raw mode skips classification). */
function classifyLine(text: string, inCode: boolean): PagerLineKind {
  if (text.trim().length === 0) {
    return "blank";
  }
  if (inCode) {
    return "code";
  }
  if (/^#{1,6}\s/.test(text)) {
    return "heading";
  }
  if (/^\s*(?:[-*+]\s|\d+[.)]\s)/.test(text)) {
    return "bullet";
  }
  if (text.startsWith(">")) {
    return "quote";
  }
  return "body";
}

function thoughtDurationLabel(durationMs: number | undefined): string {
  if (durationMs === undefined) return "0s";
  const seconds = Math.max(0, durationMs) / 1000;
  return seconds < 10 ? `${seconds.toFixed(1)}s` : `${Math.round(seconds)}s`;
}

/**
 * Flatten entries into display lines: a numbered header per entry, then its FULL body (tool cards
 * included — the retro-expand promise), a blank separator between entries. `raw` renders every
 * body line verbatim + unclassified (exact source, no tone styling).
 */
export function pagerLines(
  entries: readonly TranscriptEntry[],
  raw: boolean,
): readonly PagerLine[] {
  const lines: PagerLine[] = [];
  for (const entry of entries) {
    if (lines.length > 0) {
      lines.push({ text: "", kind: "blank" });
    }
    lines.push({
      text: `── ${entry.n} · ${entry.title}${entry.source === "record" ? " · saved" : ""} ──`,
      kind: "header",
      entryN: entry.n,
    });
    if (entry.reasoning !== undefined && entry.reasoning.length > 0) {
      lines.push({
        text: `Thought for ${thoughtDurationLabel(entry.reasoningDurationMs)}`,
        kind: "heading",
        entryN: entry.n,
      });
      let thoughtInCode = false;
      for (const thoughtLine of entry.reasoning.split("\n")) {
        if (raw) {
          lines.push({ text: thoughtLine, kind: "body", entryN: entry.n });
          continue;
        }
        const fence = /^\s*(```|~~~)/.test(thoughtLine);
        const kind = fence ? "code" : classifyLine(thoughtLine, thoughtInCode);
        if (fence) {
          thoughtInCode = !thoughtInCode;
        }
        lines.push({ text: thoughtLine, kind, entryN: entry.n });
      }
    }
    let inCode = false;
    // Keep the pager's default view consistent with tool cards, while `/raw` remains an exact source view.
    const displayText =
      !raw && entry.role === "tool" ? formatToolOutput(entry.rawText) : entry.rawText;
    for (const bodyLine of displayText.split("\n")) {
      if (raw) {
        lines.push({ text: bodyLine, kind: "body", entryN: entry.n });
        continue;
      }
      const fence = /^\s*(```|~~~)/.test(bodyLine);
      const kind = fence ? "code" : classifyLine(bodyLine, inCode);
      if (fence) {
        inCode = !inCode;
      }
      lines.push({ text: bodyLine, kind, entryN: entry.n });
    }
  }
  return lines;
}

/** Expand logical pager lines into the physical rows shown by the wrapping pager mode. */
export function wrapPagerLines(lines: readonly PagerLine[], columns: number): readonly PagerLine[] {
  const width = Math.max(1, Math.floor(columns));
  const wrapped: PagerLine[] = [];
  lines.forEach((line, sourceIndex) => {
    if (line.text.length === 0) {
      wrapped.push({ ...line, sourceIndex });
      return;
    }
    const chunks = wrapAnsi(line.text, width, { hard: true, trim: false, wordWrap: false }).split(
      "\n",
    );
    for (const chunk of chunks) {
      wrapped.push({ ...line, text: chunk, sourceIndex });
    }
  });
  return wrapped;
}

/** The side-by-side rows as terminal rows: a row of two cells stays one, a full-width row wraps. Empty without a diff. */
export function splitPagerRows(lines: readonly PagerLine[], columns: number): readonly PagerRow[] {
  return sideBySideRows(lines).flatMap((row, sourceIndex): readonly PagerRow[] =>
    row.full === undefined
      ? [{ ...row, sourceIndex }]
      : wrapPagerLines([row], columns).map((line) => ({ ...line, sourceIndex })),
  );
}

/** Return the terminal-cell width of a pager line. */
export function pagerLineCellWidth(text: string): number {
  return stringWidth(text);
}

/** Slice a plain pager line by terminal cells for no-wrap horizontal scrolling. */
export function pagerLineSlice(text: string, start: number, width: number): string {
  const from = Math.max(0, Math.floor(start));
  const to = from + Math.max(0, Math.floor(width));
  let cells = 0;
  let result = "";
  for (const character of text) {
    const characterWidth = stringWidth(character);
    if (cells + characterWidth <= from) {
      cells += characterWidth;
      continue;
    }
    if (cells >= to) {
      break;
    }
    result += character;
    cells += characterWidth;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Search + scroll.
// ---------------------------------------------------------------------------

/** Case-insensitive substring search over display lines → matching line indexes, in order. */
export function searchMatches(lines: readonly PagerLine[], query: string): readonly number[] {
  const q = query.trim().toLowerCase();
  if (q.length === 0) {
    return [];
  }
  const matches: number[] = [];
  lines.forEach((line, index) => {
    if (line.text.toLowerCase().includes(q)) {
      matches.push(index);
    }
  });
  return matches;
}

/** Step the current match (index INTO `matches`) forward/backward, wrapping at the ends. */
export function stepMatch(
  matches: readonly number[],
  current: number | undefined,
  direction: 1 | -1,
): number | undefined {
  if (matches.length === 0) {
    return undefined;
  }
  if (current === undefined || current < 0 || current >= matches.length) {
    return direction === 1 ? 0 : matches.length - 1;
  }
  const next = current + direction;
  if (next < 0) {
    return matches.length - 1;
  }
  return next >= matches.length ? 0 : next;
}

/** The first match at/after a display line (wraps to the first match) — where `/` lands. */
export function firstMatchAtOrAfter(matches: readonly number[], line: number): number | undefined {
  for (let i = 0; i < matches.length; i += 1) {
    if (matches[i]! >= line) {
      return i;
    }
  }
  return matches.length > 0 ? 0 : undefined;
}

/** Clamp a scroll top so the viewport never runs past either end. */
export function clampTop(top: number, totalLines: number, viewport: number): number {
  return Math.max(0, Math.min(top, Math.max(0, totalLines - viewport)));
}

/** A scroll top that centers `line` in the viewport (clamped). */
export function centerOn(line: number, totalLines: number, viewport: number): number {
  return clampTop(line - Math.floor(viewport / 2), totalLines, viewport);
}

// ---------------------------------------------------------------------------
// `/copy [n]` + `/raw` — parsing, target resolution, delivery, TRUE receipts.
// ---------------------------------------------------------------------------

export type TuiPagerCommand =
  | { readonly kind: "copy"; readonly ordinal?: number; readonly json?: true }
  | { readonly kind: "copy-invalid"; readonly args: string }
  | { readonly kind: "copy-code"; readonly ordinal?: number; readonly json?: true }
  | {
      readonly kind: "raw";
      readonly mode: "on" | "off" | "toggle" | "status";
      readonly json?: true;
    }
  | { readonly kind: "raw-invalid"; readonly args: string };

/**
 * Recognize the TUI-native `/copy [n] [--json]` and `/raw [on|off|status] [--json]` lines (anything
 * else → undefined). Arguments are parsed, never guessed: `--json` is a receipt flag (it asks to be
 * TOLD, so a bare `/raw --json` reports and does not flip), and an argument outside the grammar is
 * `*-invalid`, which the App refuses without touching anything. Every non-on/off argument used to
 * toggle raw mode, and `/copy --json` — the backend's documented example — got a usage error.
 */
export function parsePagerCommand(line: string): TuiPagerCommand | undefined {
  const trimmed = line.trim();
  const parts = trimmed.split(/\s+/);
  const token = parts[0]?.toLowerCase();
  const configRaw = parseConfigRawAssignment(token, parts.slice(1));
  if (configRaw !== undefined) {
    return configRaw;
  }
  if (token !== "/raw" && token !== "/copy") {
    return undefined;
  }
  const args = parts.slice(1);
  const json = args.some((arg) => arg.toLowerCase() === "--json");
  const values = args.filter((arg) => arg.toLowerCase() !== "--json");
  const jsonField = json ? { json: true as const } : {};
  if (token === "/raw") {
    if (values.length === 0) {
      return { kind: "raw", mode: json ? "status" : "toggle", ...jsonField };
    }
    const arg = values.length === 1 ? values[0]!.toLowerCase() : "";
    if (arg === "on" || arg === "off" || arg === "status" || arg === "toggle") {
      return { kind: "raw", mode: arg, ...jsonField };
    }
    return { kind: "raw-invalid", args: args.join(" ") };
  }
  if (values.length === 0) {
    return { kind: "copy", ...jsonField };
  }
  if (values.length === 1 && /^[1-9]\d*$/.test(values[0]!)) {
    return { kind: "copy", ordinal: Number(values[0]), ...jsonField };
  }
  // `/copy code [n]` — one fenced code block of the latest reply.
  if (values[0]!.toLowerCase() === "code" && values.length <= 2) {
    if (values.length === 1) {
      return { kind: "copy-code", ...jsonField };
    }
    if (/^[1-9]\d*$/.test(values[1]!) && Number.isSafeInteger(Number(values[1]))) {
      return { kind: "copy-code", ordinal: Number(values[1]), ...jsonField };
    }
  }
  return { kind: "copy-invalid", args: args.join(" ") };
}

/**
 * OT-FIX-TUI-2 — `/config raw=on|off` (and `/settings raw=…`), a single assignment with an on/off word, is
 * the same switch as `/raw on|off`, so the App runs it through the same handler (it used to refuse with a
 * usage line while `/config theme=` and `vim=` worked). Any other `/config` line is not a pager command:
 * undefined, and the slash router answers it (a mixed or malformed display assignment gets its usage hint).
 */
function parseConfigRawAssignment(
  token: string | undefined,
  args: readonly string[],
): TuiPagerCommand | undefined {
  if (token !== "/config" && token !== "/settings") {
    return undefined;
  }
  const json = args.some((arg) => arg.toLowerCase() === "--json");
  const values = args.filter((arg) => arg.toLowerCase() !== "--json");
  const match = values.length === 1 ? /^raw=(.+)$/i.exec(values[0]!) : null;
  if (match === null) {
    return undefined;
  }
  const word = match[1]!.toLowerCase();
  const mode = CONFIG_RAW_ON_WORDS.has(word)
    ? "on"
    : CONFIG_RAW_OFF_WORDS.has(word)
      ? "off"
      : undefined;
  return mode === undefined
    ? undefined
    : { kind: "raw", mode, ...(json ? { json: true as const } : {}) };
}
/** The on/off words `/config` takes for a display switch (the slash router's SWITCH_ON_WORDS / SWITCH_OFF_WORDS). */
const CONFIG_RAW_ON_WORDS: ReadonlySet<string> = new Set([
  "on",
  "enable",
  "enabled",
  "true",
  "yes",
]);
const CONFIG_RAW_OFF_WORDS: ReadonlySet<string> = new Set([
  "off",
  "disable",
  "disabled",
  "false",
  "no",
  "none",
]);

export type CopyTargetResult =
  | { readonly ok: true; readonly entry: TranscriptEntry }
  | { readonly ok: false; readonly reason: string };

/** `n` → that pager entry; bare `/copy` → the newest non-empty assistant reply. */
export function resolveCopyTarget(
  entries: readonly TranscriptEntry[],
  ordinal?: number,
): CopyTargetResult {
  if (ordinal !== undefined) {
    const entry = entries[ordinal - 1];
    if (entry === undefined) {
      const range =
        entries.length === 0 ? "the transcript is empty" : `entries run 1–${entries.length}`;
      return {
        ok: false,
        reason: `nothing at entry ${ordinal} — ${range} (Ctrl-T shows the numbers)`,
      };
    }
    if (entry.rawText.length === 0) {
      return { ok: false, reason: `entry ${ordinal} (${entry.title}) is empty — nothing to copy` };
    }
    return { ok: true, entry };
  }
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (entry.role === "assistant" && entry.rawText.length > 0) {
      return { ok: true, entry };
    }
  }
  return { ok: false, reason: "nothing to copy yet — no assistant reply in this transcript" };
}

/** What `/copy code [n]` resolved to on this screen: a block to copy, a list to show, or a reason. */
export type CodeBlockCopyTarget =
  | {
      readonly kind: "copy";
      readonly entry: TranscriptEntry;
      readonly block: CodeBlock;
      readonly total: number;
    }
  | {
      readonly kind: "choose";
      readonly entry: TranscriptEntry;
      readonly blocks: readonly CodeBlock[];
    }
  | {
      readonly kind: "empty";
      readonly reason: string;
      readonly code: "no_assistant_reply" | "no_code_blocks" | "no_such_code_block";
    };

/** `/copy code [n]` reads the newest non-empty assistant reply, the same entry a bare `/copy` takes. */
export function resolveCodeBlockCopyTarget(
  entries: readonly TranscriptEntry[],
  ordinal?: number,
): CodeBlockCopyTarget {
  const reply = resolveCopyTarget(entries);
  if (!reply.ok) {
    return { kind: "empty", reason: reply.reason, code: "no_assistant_reply" };
  }
  const selection = selectCodeBlock(reply.entry.rawText, ordinal);
  switch (selection.kind) {
    case "none":
      return { kind: "empty", reason: codeBlockNoneMessage(), code: "no_code_blocks" };
    case "out-of-range":
      return {
        kind: "empty",
        reason: codeBlockOutOfRangeMessage(selection.ordinal, selection.total),
        code: "no_such_code_block",
      };
    case "choose":
      return { kind: "choose", entry: reply.entry, blocks: selection.blocks };
    case "copy":
      return { kind: "copy", entry: reply.entry, block: selection.block, total: selection.total };
  }
}

/** The numbered list shown when the reply has several blocks and no `n` was given (nothing is copied). */
export function codeBlockChoiceText(
  blocks: readonly CodeBlock[],
  clean: (text: string) => string,
): string {
  return [
    codeBlockChooseHeader(blocks.length),
    ...blocks.map((block) => `  ${codeBlockListRow(block, clean)}`),
  ].join("\n");
}

/** How a code block copy landed — the receipt states exactly this, never more. */
export function codeBlockReceiptLine(
  block: CodeBlock,
  total: number,
  delivery: CopyDelivery,
): string {
  const what = codeBlockLabel(block, total);
  if (delivery === "clipboard") {
    return `\u2713 copied ${what} to the clipboard`;
  }
  if (delivery === "osc52") {
    return `\u2197 sent ${what} via the terminal's OSC-52 escape \u2014 no local clipboard bridge found; terminals that support OSC-52 place it on your clipboard`;
  }
  return `\u2717 couldn't copy ${what} \u2014 no clipboard bridge (pbcopy/xclip/\u2026) and it exceeds the OSC-52 escape cap (${OSC52_MAX_TEXT_BYTES} bytes)`;
}

/** `/copy code [n] --json` — the `omega-chat-copy/v0` receipt with target `code_block`. */
export function codeBlockReceiptJson(
  target: CodeBlockCopyTarget,
  delivery: CopyDelivery | undefined,
  ordinal: number | undefined,
): string {
  const command = ordinal === undefined ? "/copy code --json" : `/copy code ${ordinal} --json`;
  const common = { protocol: "omega-chat-copy/v0", command, target: "code_block" };
  if (target.kind === "empty") {
    return JSON.stringify({
      copy: {
        ...common,
        ok: false,
        status: "empty",
        reason: target.code,
        detail: target.reason,
        copiedToClipboard: false,
        fallbackReady: false,
        modelTurn: false,
      },
    });
  }
  if (target.kind === "choose") {
    return JSON.stringify({
      copy: {
        ...common,
        ok: false,
        status: "choose",
        reason: "several_code_blocks",
        entry: target.entry.n,
        blocks: target.blocks.map((block) => ({
          n: block.n,
          ...(block.lang !== undefined ? { lang: block.lang } : {}),
          lines: block.lines,
          firstLine: codeBlockFirstLine(block),
        })),
        next: target.blocks.map((block) => `/copy code ${block.n}`),
        copiedToClipboard: false,
        fallbackReady: false,
        modelTurn: false,
      },
    });
  }
  const landed = delivery === "clipboard" || delivery === "osc52";
  return JSON.stringify({
    copy: {
      ...common,
      ok: landed,
      status: landed ? "copied" : "failed",
      entry: target.entry.n,
      codeBlock: target.block.n,
      codeBlocks: target.total,
      chars: target.block.code.length,
      ...(delivery !== undefined ? { delivery } : {}),
      ...(landed ? {} : { reason: "clipboard_unavailable" }),
      copiedToClipboard: delivery === "clipboard",
      fallbackReady: false,
      modelTurn: false,
    },
  });
}

/**
 * The default OSC-52 payload limit. Terminals and tmux installations vary, so launches can
 * override it with OMEGA_OSC52_MAX_TEXT_BYTES when a larger or smaller payload is appropriate.
 */
export const OSC52_MAX_TEXT_BYTES = 56000;

export interface Osc52Options {
  readonly env?: NodeJS.ProcessEnv;
  readonly maxBytes?: number;
  readonly tmux?: boolean;
}

function osc52MaxTextBytes(options: Osc52Options): number {
  if (options.maxBytes !== undefined && Number.isFinite(options.maxBytes) && options.maxBytes > 0) {
    return Math.floor(options.maxBytes);
  }
  const configured = Number.parseInt(options.env?.OMEGA_OSC52_MAX_TEXT_BYTES ?? "", 10);
  return Number.isFinite(configured) && configured > 0 ? configured : OSC52_MAX_TEXT_BYTES;
}

/** The OSC-52 set-clipboard escape, or undefined when the text is over the configured cap. */
export function osc52Sequence(text: string, options: Osc52Options = {}): string | undefined {
  if (Buffer.byteLength(text, "utf8") > osc52MaxTextBytes(options)) {
    return undefined;
  }
  const sequence = `\u001b]52;c;${Buffer.from(text, "utf8").toString("base64")}\u0007`;
  if (
    options.tmux === true ||
    (options.tmux === undefined && options.env?.TMUX !== undefined && options.env.TMUX !== "")
  ) {
    // tmux consumes DCS passthrough only when the inner escape's ESC is doubled.
    return `\u001bPtmux;\u001b${sequence}\u001b\\`;
  }
  return sequence;
}

export interface ClipboardWriteCommand {
  readonly cmd: string;
  readonly args: readonly string[];
}

/** The OS clipboard bridges to try (in order) on each platform — stdin carries the text. */
export function clipboardWriteCommands(
  platform: NodeJS.Platform,
): readonly ClipboardWriteCommand[] {
  if (platform === "darwin") {
    return [{ cmd: "pbcopy", args: [] }];
  }
  if (platform === "win32") {
    return [{ cmd: "clip", args: [] }];
  }
  return [
    { cmd: "wl-copy", args: [] },
    { cmd: "xclip", args: ["-selection", "clipboard"] },
    { cmd: "xsel", args: ["--clipboard", "--input"] },
  ];
}

/** How the copy actually landed — the receipt states exactly this, never more. */
export type CopyDelivery = "clipboard" | "osc52" | "none";

export function copyReceiptLine(entry: TranscriptEntry, delivery: CopyDelivery): string {
  const what = `entry ${entry.n} (${entry.title} · ${entry.rawText.length} chars${
    entry.source === "record" ? " · exact saved source" : ""
  })`;
  if (delivery === "clipboard") {
    return `✓ copied ${what} to the clipboard`;
  }
  if (delivery === "osc52") {
    return `↗ sent ${what} via the terminal's OSC-52 escape — no local clipboard bridge found; terminals that support OSC-52 place it on your clipboard`;
  }
  return `✗ couldn't copy ${what} — no clipboard bridge (pbcopy/xclip/…) and it exceeds the OSC-52 escape cap (${OSC52_MAX_TEXT_BYTES} bytes)`;
}

/** `/raw` receipt — scoped to the surface it really changes (the Ctrl-T pager). */
export function rawModeReceipt(on: boolean): string {
  return on
    ? "raw mode ON — the transcript pager (Ctrl-T) now shows exact, unstyled source · /raw again restores formatting"
    : "raw mode off — the transcript pager (Ctrl-T) styles headings/code again";
}

/** `/raw status` — what raw mode is right now, with no change made. */
export function rawModeStatusLine(on: boolean): string {
  return on
    ? "raw mode is on: the transcript pager (Ctrl-T) shows exact, unstyled source · /raw off restores formatting"
    : "raw mode is off: the transcript pager (Ctrl-T) styles headings/code · /raw on shows exact source";
}

/** `/raw … --json` — the pager's raw state (this screen's own setting), and whether this line changed it. */
export function rawModeJson(on: boolean, changed: boolean): string {
  return JSON.stringify({
    raw: { on, changed, surface: "transcript-pager", command: "/raw --json" },
  });
}

/**
 * `/copy [n] --json` — the backend's `omega-chat-copy/v0` receipt shape, stating what THIS screen's
 * copy actually did: which pager entry, and which route carried it (`clipboard` = an OS bridge took
 * it; `osc52` = the escape was sent, which the terminal may or may not honour; `none` = nothing).
 */
export function copyReceiptJson(
  target: CopyTargetResult,
  delivery: CopyDelivery | undefined,
  ordinal: number | undefined,
): string {
  const command = ordinal === undefined ? "/copy --json" : `/copy ${ordinal} --json`;
  const targetKind = ordinal === undefined ? "assistant_reply" : "transcript_entry";
  if (!target.ok) {
    return JSON.stringify({
      copy: {
        protocol: "omega-chat-copy/v0",
        command,
        ok: false,
        status: "empty",
        target: targetKind,
        ...(ordinal !== undefined ? { entry: ordinal } : {}),
        reason: target.reason,
        copiedToClipboard: false,
        fallbackReady: false,
        modelTurn: false,
      },
    });
  }
  const landed = delivery === "clipboard" || delivery === "osc52";
  return JSON.stringify({
    copy: {
      protocol: "omega-chat-copy/v0",
      command,
      ok: landed,
      status: landed ? "copied" : "failed",
      target: targetKind,
      entry: target.entry.n,
      role: target.entry.role,
      chars: target.entry.rawText.length,
      ...(delivery !== undefined ? { delivery } : {}),
      ...(landed ? {} : { reason: "clipboard_unavailable" }),
      copiedToClipboard: delivery === "clipboard",
      fallbackReady: false,
      modelTurn: false,
    },
  });
}

// ---------------------------------------------------------------------------
// Pager chrome copy (pure so the header/footer claims stay testable + true).
// ---------------------------------------------------------------------------

export function pagerHeaderLine(source: TranscriptSource, raw: boolean): string {
  const count = `${source.entries.length} ${source.entries.length === 1 ? "entry" : "entries"}`;
  const provenance = source.durableBacked
    ? "from the saved session record"
    : "live view — nothing in the saved record yet";
  return `transcript · ${count} · ${provenance}${raw ? " · RAW" : ""}`;
}

export function pagerPositionLine(top: number, viewport: number, totalLines: number): string {
  if (totalLines === 0) {
    return "empty";
  }
  return `lines ${top + 1}–${Math.min(totalLines, top + viewport)} of ${totalLines}`;
}

/** Footer keys. Short, so the row under a wrapped or unwrapped view stays readable next to the position text. */
export function pagerFooterHint(wrapMode = true, diffView?: "split" | "inline"): string {
  const wrap = diffView === "split" ? "" : wrapMode ? "w no-wrap · " : "w wrap ←/→ · ";
  const diff =
    diffView === undefined ? "" : `s ${diffView === "split" ? "inline" : "split"} [/] hunk · `;
  return `j/k g/G · / search n/N · e edit · r raw · ${wrap}${diff}/copy <n> · q close`;
}
