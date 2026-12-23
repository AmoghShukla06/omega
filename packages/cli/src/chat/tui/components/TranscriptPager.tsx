import { Box, Text, useInput } from "ink";
import { useEffect, useMemo, useState } from "react";
import type { WithTheme } from "../types.js";
import { parseMouseEvent, WHEEL_LINE_STEP } from "../mouse.js";
import {
  centerOn,
  clampTop,
  firstMatchAtOrAfter,
  isDiffHunk,
  pagerFooterHint,
  pagerHeaderLine,
  pagerLineCellWidth,
  pagerLineSlice,
  pagerLines,
  pagerPositionLine,
  searchMatches,
  sideBySideRows,
  splitPagerRows,
  stepMatch,
  wrapPagerLines,
  type PagerLine,
  type PagerRow,
  type SideBySideRow,
  type TranscriptEntry,
  type TranscriptSource,
} from "../transcript-source.js";

export interface TranscriptPagerProps extends WithTheme {
  /** Entries built from the durable session record + live-only cards (transcript-source.ts). */
  readonly source: TranscriptSource;
  /** Raw mode (`/raw` or `r` here): exact unstyled source instead of tone-classified lines. */
  readonly raw: boolean;
  /** Viewport height in body lines. */
  readonly rows: number;
  /** Terminal width: wrapped rows are part of the scroll model, and a wide terminal starts in the split view. */
  readonly columns?: number;
  readonly onClose: () => void;
  readonly onToggleRaw: () => void;
  /** Edit the user entry containing the current line, forking before rewinding it. */
  readonly onEdit?: (entry: TranscriptEntry) => void;
}

/**
 * W2-03 — the Ctrl-T transcript pager (fullscreen-grammar overlay, same mount as the session
 * picker). A thin shell: entries/lines/search/scroll math live in `transcript-source.ts`; this
 * component holds only the view state (top, wrap mode, horizontal offset, search draft, current match) and
 * the key handling — `j/k/↑/↓` line-scroll, `g/G` ends, PgUp/PgDn/space/b pages, `/` search,
 * `n/N` next/prev match, `r` raw toggle, `w` wrap toggle, `←/→` horizontal scroll, `s` split view and `[`/`]` hunks (diffs), `e` edit, `q`/Esc/Ctrl-T close.
 * Tool cards render their FULL output here (retro-expand).
 */
export function TranscriptPager({
  theme,
  source,
  raw,
  rows,
  columns = 80,
  onClose,
  onToggleRaw,
  onEdit,
}: TranscriptPagerProps) {
  const [topState, setTopState] = useState(0);
  const [wrapMode, setWrapMode] = useState(true);
  const [horizontalOffset, setHorizontalOffset] = useState(0);
  /** undefined = not typing a search; a string = the `/…` draft being typed. */
  const [searchDraft, setSearchDraft] = useState<string | undefined>(undefined);
  const [query, setQuery] = useState("");
  const [matchIdx, setMatchIdx] = useState<number | undefined>(undefined);
  const [sideBySide, setSideBySide] = useState(columns >= 100);

  // The panel has one border cell and one padding cell on each side.
  const contentWidth = Math.max(1, Math.floor(columns) - 4);
  const lines = useMemo(() => pagerLines(source.entries, raw), [source, raw]);
  const splitRows = useMemo(() => splitPagerRows(lines, contentWidth), [contentWidth, lines]);
  const splitAvailable = splitRows.length > 0;
  const split = sideBySide && splitAvailable;
  // Every row shown is one terminal row: a split cell is cut to its width, any other long line wraps
  // (or scrolls sideways when wrapping is off, which the split view does not have).
  const wrapping = split || wrapMode;
  const displayLines: readonly PagerRow[] = useMemo(
    () => (split ? splitRows : wrapMode ? wrapPagerLines(lines, contentWidth) : lines),
    [contentWidth, lines, split, splitRows, wrapMode],
  );
  const rowCount = displayLines.length;
  const maxLineWidth = useMemo(
    () =>
      wrapping
        ? 0
        : displayLines.reduce(
            (maximum, line) => Math.max(maximum, pagerLineCellWidth(line.text)),
            0,
          ),
    [displayLines, wrapping],
  );
  const horizontalMax = Math.max(0, maxLineWidth - contentWidth);
  const horizontalStep = Math.max(1, contentWidth - 4);
  const visibleHorizontalOffset = Math.min(horizontalOffset, horizontalMax);
  // Search runs over the logical lines, so a match that a hard wrap cuts in two is still found; each
  // match then maps to the first display row of its line for scrolling and the highlight.
  const displaySource = useMemo(
    () => displayLines.map((line, row) => line.sourceIndex ?? row),
    [displayLines],
  );
  const firstDisplayRow = useMemo(() => {
    const rowsByLine: number[] = [];
    displaySource.forEach((source, row) => {
      rowsByLine[source] ??= row;
    });
    return rowsByLine;
  }, [displaySource]);
  const searchLines = useMemo(() => (split ? sideBySideRows(lines) : lines), [lines, split]);
  const displayMatches = (found: readonly number[]): readonly number[] =>
    found.map((line) => firstDisplayRow[line] ?? 0);
  const logicalMatches = useMemo(() => searchMatches(searchLines, query), [searchLines, query]);
  const matches = useMemo(() => displayMatches(logicalMatches), [logicalMatches, firstDisplayRow]);
  const viewport = Math.max(3, rows);
  const top = clampTop(topState, rowCount, viewport);
  const currentMatchSource =
    matchIdx !== undefined && matchIdx < logicalMatches.length
      ? logicalMatches[matchIdx]
      : undefined;

  const jumpToMatch = (idx: number | undefined): void => {
    setMatchIdx(idx);
    if (idx !== undefined && matches[idx] !== undefined) {
      setTopState(centerOn(matches[idx]!, rowCount, viewport));
    }
  };

  const jumpToHunk = (direction: 1 | -1): void => {
    if (!splitAvailable) return;
    // The first display row of each hunk header, also when the header itself wraps.
    const hunks = displayMatches(
      searchLines.flatMap((line, index) => (isDiffHunk(line.text) ? [index] : [])),
    );
    if (hunks.length === 0) return;
    const next =
      direction > 0
        ? (hunks.find((index) => index >= top + viewport) ?? hunks[0]!)
        : ([...hunks].reverse().find((index) => index < top) ?? hunks[hunks.length - 1]!);
    setTopState(clampTop(next, rowCount, viewport));
  };

  useInput((ch, key) => {
    // Ctrl-C closes the pager from anywhere, the / search included (Ink: `c` + ctrl).
    if (key.ctrl && ch === "c") {
      onClose();
      return;
    }
    // W4-03 — wheel scrolls the line window a few lines at a time. Handled FIRST (even mid-search) so
    // the raw SGR sequence can never fall through into the search-draft buffer as typed text; clicks
    // have no meaningful target in a scrolling pager, so they are consumed (never leaked) but ignored.
    const mouse = parseMouseEvent(ch);
    if (mouse !== undefined) {
      if (mouse.kind === "wheel-up") {
        setTopState((t) => clampTop(t - WHEEL_LINE_STEP, rowCount, viewport));
      } else if (mouse.kind === "wheel-down") {
        setTopState((t) => clampTop(t + WHEEL_LINE_STEP, rowCount, viewport));
      }
      return;
    }
    if (searchDraft !== undefined) {
      if (key.return) {
        const q = searchDraft;
        setSearchDraft(undefined);
        setQuery(q);
        const found = displayMatches(searchMatches(searchLines, q));
        const idx = firstMatchAtOrAfter(found, top);
        setMatchIdx(idx);
        if (idx !== undefined && found[idx] !== undefined) {
          setTopState(centerOn(found[idx]!, rowCount, viewport));
        }
        return;
      }
      if (key.escape) {
        setSearchDraft(undefined);
        return;
      }
      if (key.backspace || key.delete) {
        setSearchDraft((draft) => (draft ?? "").slice(0, -1));
        return;
      }
      if (ch !== undefined && ch.length > 0 && !key.ctrl && !key.meta && ch >= " ") {
        setSearchDraft((draft) => (draft ?? "") + ch);
      }
      return;
    }
    if (key.escape || ch === "q" || (key.ctrl && ch === "t")) {
      onClose();
      return;
    }
    if (ch === "/") {
      setSearchDraft("");
      return;
    }
    if (ch === "r") {
      onToggleRaw();
      return;
    }
    if (ch === "w" && !split) {
      setWrapMode((enabled) => !enabled);
      setHorizontalOffset(0);
      return;
    }
    if (!wrapping && key.leftArrow) {
      setHorizontalOffset((offset) => Math.max(0, offset - horizontalStep));
      return;
    }
    if (!wrapping && key.rightArrow) {
      setHorizontalOffset((offset) => Math.min(horizontalMax, offset + horizontalStep));
      return;
    }
    if (ch === "s" && splitAvailable) {
      setSideBySide((current) => !current);
      return;
    }
    if (ch === "]" && splitAvailable) {
      jumpToHunk(1);
      return;
    }
    if (ch === "[" && splitAvailable) {
      jumpToHunk(-1);
      return;
    }
    if (ch === "g") {
      setTopState(0);
      return;
    }
    if (ch === "G") {
      setTopState(clampTop(rowCount, rowCount, viewport));
      return;
    }
    if (ch === "j" || key.downArrow) {
      setTopState((t) => clampTop(t + 1, rowCount, viewport));
      return;
    }
    if (ch === "k" || key.upArrow) {
      setTopState((t) => clampTop(t - 1, rowCount, viewport));
      return;
    }
    if (key.pageDown || ch === " " || ch === "f") {
      setTopState((t) => clampTop(t + Math.max(1, viewport - 1), rowCount, viewport));
      return;
    }
    if (key.pageUp || ch === "b") {
      setTopState((t) => clampTop(t - Math.max(1, viewport - 1), rowCount, viewport));
      return;
    }
    if (ch === "e" && onEdit !== undefined) {
      const entryN = displayLines[top]?.entryN; // `top` counts display rows, not logical lines
      const entry = entryN === undefined ? undefined : source.entries[entryN - 1];
      if (entry?.role === "user" && entry.turn !== undefined) {
        onEdit(entry);
      }
      return;
    }
    if ((ch === "n" || ch === "N") && matches.length > 0) {
      jumpToMatch(stepMatch(matches, matchIdx, ch === "n" ? 1 : -1));
    }
  });

  const visible = displayLines.slice(top, top + viewport);
  const lineColor = (line: Pick<PagerLine, "kind">): { color: string; bold?: boolean } => {
    if (raw) {
      return { color: theme.text };
    }
    switch (line.kind) {
      case "header":
        return { color: theme.accent, bold: true };
      case "heading":
        return { color: theme.accentBright, bold: true };
      case "code":
        return { color: theme.muted };
      case "quote":
        return { color: theme.muted };
      case "bullet":
        return { color: theme.text };
      default:
        return { color: theme.text };
    }
  };

  return (
    <Box
      width={Math.max(1, Math.floor(columns))}
      borderStyle="round"
      borderColor={theme.glow}
      backgroundColor={theme.panel}
      flexDirection="column"
      paddingX={1}
    >
      <Text
        bold
        color={theme.accent}
      >{`${pagerHeaderLine(source, raw)}${split ? " · SPLIT" : ""}`}</Text>
      {searchDraft !== undefined ? (
        <Text color={theme.accentBright}>{`/${searchDraft}▌  (enter jumps · esc cancels)`}</Text>
      ) : query.length > 0 ? (
        <Text color={theme.muted}>
          {`/${query} · ${matches.length} match${matches.length === 1 ? "" : "es"}${
            matchIdx !== undefined && matches.length > 0
              ? ` · ${matchIdx + 1}/${matches.length}`
              : ""
          }`}
        </Text>
      ) : null}
      <Box flexDirection="column" marginTop={1}>
        {source.entries.length === 0 ? (
          <Text color={theme.muted}>{"nothing here yet — say something first."}</Text>
        ) : (
          visible.map((line, i) => {
            const tone =
              raw && line.kind === "header" ? { color: theme.accent, bold: true } : lineColor(line);
            const isCurrentMatch =
              currentMatchSource !== undefined && displaySource[top + i] === currentMatchSource;
            if (line.left !== undefined || line.right !== undefined) {
              const cellWidth = Math.max(1, Math.floor((contentWidth - 3) / 2));
              const colorFor = (
                change: SideBySideRow["leftChange"] | SideBySideRow["rightChange"],
              ): string =>
                change === "removed"
                  ? theme.danger
                  : change === "added"
                    ? theme.success
                    : theme.muted;
              return (
                <Box key={`${top + i}`} flexDirection="row">
                  <Box width={cellWidth} overflow="hidden">
                    <Text
                      color={colorFor(line.leftChange)}
                      inverse={isCurrentMatch}
                      wrap="truncate-end"
                    >
                      {line.left?.length ? line.left : " "}
                    </Text>
                  </Box>
                  <Text color={theme.dim}> {"│"} </Text>
                  <Box width={cellWidth} overflow="hidden">
                    <Text
                      color={colorFor(line.rightChange)}
                      inverse={isCurrentMatch}
                      wrap="truncate-end"
                    >
                      {line.right?.length ? line.right : " "}
                    </Text>
                  </Box>
                </Box>
              );
            }
            return (
              <Text
                key={`${top + i}`}
                color={tone.color}
                bold={tone.bold === true}
                inverse={isCurrentMatch}
                wrap={wrapping ? "wrap" : "truncate-end"}
              >
                {line.text.length === 0
                  ? " "
                  : wrapping
                    ? line.text
                    : pagerLineSlice(line.text, visibleHorizontalOffset, contentWidth)}
              </Text>
            );
          })
        )}
      </Box>
      <Box marginTop={1}>
        <Text
          color={theme.dim}
        >{`${pagerPositionLine(top, viewport, rowCount)} · ${pagerFooterHint(wrapMode, splitAvailable ? (split ? "split" : "inline") : undefined)}`}</Text>
      </Box>
    </Box>
  );
}
