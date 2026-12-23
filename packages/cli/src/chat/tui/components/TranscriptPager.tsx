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
  pagerLines,
  pagerPositionLine,
  searchMatches,
  sideBySideRows,
  stepMatch,
  type PagerLine,
  type SideBySideRow,
  type TranscriptEntry,
  type TranscriptSource
} from "../transcript-source.js";

export interface TranscriptPagerProps extends WithTheme {
  /** Entries built from the durable session record + live-only cards (transcript-source.ts). */
  readonly source: TranscriptSource;
  /** Raw mode (`/raw` or `r` here): exact unstyled source instead of tone-classified lines. */
  readonly raw: boolean;
  /** Viewport height in body lines. */
  readonly rows: number;
  /** Terminal width used for the automatic split-view threshold and cell sizing. */
  readonly columns?: number;
  readonly onClose: () => void;
  readonly onToggleRaw: () => void;
  /** Edit the user entry containing the current line, forking before rewinding it. */
  readonly onEdit?: (entry: TranscriptEntry) => void;
}

/**
 * W2-03 — the Ctrl-T transcript pager (fullscreen-grammar overlay, same mount as the session
 * picker). A thin shell: entries/lines/search/scroll math live in `transcript-source.ts`; this
 * component holds only the view state (top, search draft, current match) and the key handling —
 * `j/k/↑/↓` line-scroll, `g/G` ends, PgUp/PgDn/space/b pages, `/` search, `n/N` next/prev match,
 * `r` raw toggle, `q`/Esc/Ctrl-T close. Tool cards render their FULL output here (retro-expand).
 */
export function TranscriptPager({ theme, source, raw, rows, columns = 80, onClose, onToggleRaw, onEdit }: TranscriptPagerProps) {
  const [topState, setTopState] = useState(0);
  /** undefined = not typing a search; a string = the `/…` draft being typed. */
  const [searchDraft, setSearchDraft] = useState<string | undefined>(undefined);
  const [query, setQuery] = useState("");
  const [matchIdx, setMatchIdx] = useState<number | undefined>(undefined);
  const [sideBySide, setSideBySide] = useState(columns >= 100);

  const lines = useMemo(() => pagerLines(source.entries, raw), [source, raw]);
  const splitRows = useMemo(() => sideBySideRows(lines), [lines]);
  const splitAvailable = splitRows.length > 0;
  const visibleRows = sideBySide && splitAvailable ? splitRows : undefined;
  const rowCount = visibleRows?.length ?? lines.length;
  const matches = useMemo(
    () => searchMatches(visibleRows ?? lines, query),
    [lines, query, visibleRows]
  );

  useEffect(() => {
    if (!splitAvailable && sideBySide) setSideBySide(false);
  }, [sideBySide, splitAvailable]);
  const viewport = Math.max(3, rows);
  const top = clampTop(topState, rowCount, viewport);
  const currentMatchLine =
    matchIdx !== undefined && matchIdx < matches.length ? matches[matchIdx] : undefined;

  const jumpToMatch = (idx: number | undefined): void => {
    setMatchIdx(idx);
    if (idx !== undefined && matches[idx] !== undefined) {
      setTopState(centerOn(matches[idx]!, rowCount, viewport));
    }
  };

  const jumpToHunk = (direction: 1 | -1): void => {
    if (!splitAvailable) return;
    const hunkRows = visibleRows ?? lines;
    const hunks = hunkRows.flatMap((line, index) =>
      ("hunk" in line ? line.hunk === true : isDiffHunk(line.text)) ? [index] : []
    );
    if (hunks.length === 0) return;
    const next = direction > 0
      ? hunks.find((index) => index >= top + viewport) ?? hunks[0]!
      : [...hunks].reverse().find((index) => index < top) ?? hunks[hunks.length - 1]!;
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
        const found = searchMatches(lines, q);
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
      const entryN = lines[top]?.entryN;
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

  const visible: readonly SideBySideRow[] = (visibleRows ?? lines.map((line) => ({
    full: line.text,
    text: line.text,
    kind: line.kind,
    ...(line.entryN === undefined ? {} : { entryN: line.entryN })
  }))).slice(top, top + viewport);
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
    <Box borderStyle="round" borderColor={theme.glow} backgroundColor={theme.panel} flexDirection="column" paddingX={1}>
      <Text bold color={theme.accent}>{`${pagerHeaderLine(source, raw)}${sideBySide && splitAvailable ? " · SPLIT" : ""}`}</Text>
      {searchDraft !== undefined ? (
        <Text color={theme.accentBright}>{`/${searchDraft}▌  (enter jumps · esc cancels)`}</Text>
      ) : query.length > 0 ? (
        <Text color={theme.muted}>
          {`/${query} · ${matches.length} match${matches.length === 1 ? "" : "es"}${
            matchIdx !== undefined && matches.length > 0 ? ` · ${matchIdx + 1}/${matches.length}` : ""
          }`}
        </Text>
      ) : null}
      <Box flexDirection="column" marginTop={1}>
        {source.entries.length === 0 ? (
          <Text color={theme.muted}>{"nothing here yet — say something first."}</Text>
        ) : (
          visible.map((line, i) => {
            const tone = raw && line.kind === "header" ? { color: theme.accent, bold: true } : lineColor(line);
            const isCurrentMatch = currentMatchLine !== undefined && top + i === currentMatchLine;
            if (line.left !== undefined || line.right !== undefined) {
              const cellWidth = Math.max(8, Math.floor((Math.max(16, columns - 3)) / 2));
              const colorFor = (change: SideBySideRow["leftChange"] | SideBySideRow["rightChange"]): string =>
                change === "removed" ? theme.danger : change === "added" ? theme.success : theme.muted;
              return (
                <Box key={`${top + i}`} flexDirection="row">
                  <Box width={cellWidth} overflow="hidden"><Text color={colorFor(line.leftChange)} inverse={isCurrentMatch} wrap="truncate-end">
                    {line.left?.length ? line.left : " "}
                  </Text></Box>
                  <Text color={theme.dim}> {"│"} </Text>
                  <Box width={cellWidth} overflow="hidden"><Text color={colorFor(line.rightChange)} inverse={isCurrentMatch} wrap="truncate-end">
                    {line.right?.length ? line.right : " "}
                  </Text></Box>
                </Box>
              );
            }
            return (
              <Text
                key={`${top + i}`}
                color={tone.color}
                bold={tone.bold === true}
                inverse={isCurrentMatch}
                wrap="truncate-end"
              >
                {line.text.length === 0 ? " " : line.text}
              </Text>
            );
          })
        )}
      </Box>
      <Box marginTop={1}>
        <Text color={theme.dim}>{`${pagerPositionLine(top, viewport, rowCount)} · ${pagerFooterHint()} · ${splitAvailable ? "s split · [/] hunk" : "inline"}`}</Text>
      </Box>
    </Box>
  );
}
