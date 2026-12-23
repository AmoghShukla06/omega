import { Box, Text, useStdout } from "ink";
import { Fragment, memo, type ReactNode } from "react";
import type { WithTheme } from "../types.js";
import { parseTableAt, renderTableLines, fenceBareJson, unwrapMarkdownFence, tintCodeLine, parseFenceOpen, isMatchingFenceClose, type TintKind, type TableSegmentKind, diffLineKind, type DiffLineKind, annotateDiffLines, parseListItem, isThematicBreak, sanitizeLinkUrl, osc8Link, splitPictures } from "../markdown-format.js";
import { guessLanguage, highlightLines, type SyntaxKind, type SyntaxToken } from "../syntax-highlight.js";
import { splitInlineMath, parseBlockMathAt, hasInlineMath } from "../math-format.js";
import { bidiLtrText, bidiVisualText } from "../bidi.js";

export interface MarkdownProps extends WithTheme {
  /** Markdown source. Rendered pragmatically: headings, bold/italic/code, fenced blocks, lists, quotes. */
  readonly text: string;
  /** Terminal width for responsive tables (W2-14); defaults to the live stdout columns. */
  readonly columns?: number;
}

// Inline tokens, in priority order. Alternation is leftmost-first, so longer
// markers (`**`) must precede their shorter prefixes (`*`). Each alternative
// owns one capture group; the renderer dispatches on which group matched.
//   1/2 link  [text](url)
//   3  code   `code`
//   4  bold   **bold**
//   5  italic *italic*
const INLINE_RE = /\[([^\]]+)\]\(([^)]+)\)|`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*/g;

/** Parse one line of inline markdown into styled <Text> fragments (link/bold/italic/code). */
function renderInline(theme: WithTheme["theme"], text: string): ReactNode {
  const parts: ReactNode[] = [];
  let last = 0;

  for (const m of text.matchAll(INLINE_RE)) {
    const i = m.index ?? 0;
    if (i > last) {
      parts.push(<Text key={parts.length}>{bidiVisualText(text.slice(last, i))}</Text>);
    }

    if (m[1] !== undefined && m[2] !== undefined) {
      // Link: underlined accent label; http/https labels also carry an OSC-8 hyperlink (clickable
      // in supporting terminals — the sequence is zero-width elsewhere). The bare URL stays as a
      // muted suffix when it isn't already the label, so non-supporting terminals lose nothing.
      const label = m[1];
      const url = m[2];
      const safeUrl = sanitizeLinkUrl(url);
      parts.push(
        <Text key={parts.length} color={theme.accent} underline>
          {safeUrl !== null ? osc8Link(bidiVisualText(label), safeUrl) : bidiVisualText(label)}
        </Text>
      );
      if (url !== label) {
        parts.push(
          <Text key={parts.length} color={theme.muted}>
            {` (${url})`}
          </Text>
        );
      }
    } else if (m[3] !== undefined) {
      // Inline code is verbatim — a distinct color, never re-parsed.
      parts.push(
        <Text key={parts.length} color={theme.accentBright}>
          {bidiLtrText(m[3])}
        </Text>
      );
    } else if (m[4] !== undefined) {
      parts.push(
        <Text key={parts.length} bold>
          {bidiVisualText(m[4])}
        </Text>
      );
    } else if (m[5] !== undefined) {
      parts.push(
        <Text key={parts.length} italic>
          {bidiVisualText(m[5])}
        </Text>
      );
    }

    last = i + m[0].length;
  }

  if (last < text.length) {
    parts.push(<Text key={parts.length}>{bidiVisualText(text.slice(last))}</Text>);
  }

  // Empty input still needs a child so the row isn't collapsed.
  return parts.length > 0 ? parts : text;
}

/**
 * Inline renderer with math (W4-07): split a prose line into text + inline `$…$` math spans, render
 * each math span as its LaTeX→unicode form in a distinct tint, and pass the prose spans through the
 * normal inline renderer so links/emphasis/code stay intact. The splitter is currency-safe (`$5 and
 * $10` stays literal), so a line with no real inline math renders exactly as before.
 */
function renderInlineMath(theme: WithTheme["theme"], text: string): ReactNode {
  if (!hasInlineMath(text)) return renderInline(theme, text);
  const segments = splitInlineMath(text);
  if (segments.length === 1 && segments[0]!.kind === "text") {
    return renderInline(theme, segments[0]!.value);
  }
  const parts: ReactNode[] = segments.map((seg, k) =>
    seg.kind === "math" ? (
      <Text key={k} color={theme.accentBright}>{bidiLtrText(seg.value)}</Text>
    ) : (
      <Text key={k}>{renderInline(theme, seg.value)}</Text>
    )
  );
  return parts;
}

/**
 * A line's content: `prose` renders text, and each picture is a row of its own that never wraps. A picture is only
 * its description and path: nothing is opened for it, in any terminal.
 */
function renderWithPictures(theme: WithTheme["theme"], line: string, width: number, prose: (text: string) => ReactNode, prefix = ""): ReactNode {
  const segments = splitPictures(line, width - prefix.length);
  if (segments === undefined) return prose(line);
  return (
    <Box flexDirection="column">
      {segments.map((segment, k) => segment.kind === "text" ? <Fragment key={k}>{prose(segment.text)}</Fragment> : (
        <Text key={k} color={theme.accentBright} wrap="truncate-end">
          {prefix.length > 0 ? <Text color={theme.muted}>{prefix}</Text> : null}
          {bidiLtrText(segment.text)}
        </Text>
      ))}
    </Box>
  );
}

/** Theme styling for a token-level syntax kind (W4-05). Every color is a theme role, so `plain`/NO_COLOR
 *  themes collapse cleanly while color themes keep clear typographic contrast between keywords, types,
 *  strings, comments, functions, and numbers. */
function syntaxStyle(theme: WithTheme["theme"], kind: SyntaxKind): { color: string; bold?: boolean; italic?: boolean } {
  switch (kind) {
    case "keyword": return { color: theme.accent, bold: true };
    case "string": return { color: theme.accentBright };
    case "number": return { color: theme.warn };
    case "comment": return { color: theme.dim, italic: true };
    case "function": return { color: theme.highlight };
    case "type": return { color: theme.muted, bold: true };
    case "builtin": return { color: theme.brand, bold: true };
    case "diffAdd": return { color: theme.success, bold: true };
    case "diffDel": return { color: theme.danger };
    case "diffMeta": return { color: theme.accent };
    default: return { color: theme.text };
  }
}

/** Render one already-tokenized code line; wrap normal code so long lines are never silently chopped off,
 *  while keeping box-drawing diagrams to one row per source line. */
function CodeLine({ theme, tokens, wrap = true }: WithTheme & { readonly tokens: readonly SyntaxToken[]; readonly wrap?: boolean }) {
  if (tokens.length === 0) {
    return <Text color={theme.dim}> </Text>;
  }
  return (
    <Text wrap={wrap ? "wrap" : "truncate-end"}>
      {tokens.map((t, j) => {
        const s = syntaxStyle(theme, t.kind);
        return (
          <Text key={j} color={s.color} {...(s.bold ? { bold: true } : {})} {...(s.italic ? { italic: true } : {})}>
            {t.text}
          </Text>
        );
      })}
    </Text>
  );
}

/** Theme color (+ bold for headers/hunks) for a diff line kind. */
function diffColor(theme: WithTheme["theme"], kind: DiffLineKind): { color: string; bold: boolean } {
  switch (kind) {
    case "add": return { color: theme.success, bold: false };
    case "del": return { color: theme.danger, bold: false };
    case "hunk": return { color: theme.accent, bold: true };
    case "header": return { color: theme.accentBright, bold: true };
    case "meta": return { color: theme.muted, bold: true };
    default: return { color: theme.dim, bold: false };
  }
}

/** Render one unified-diff line with +/- coloring (ST9) + an old/new line-number gutter (ST9b). */
function DiffLine({ theme, line, gutterWidth }: WithTheme & { readonly line: { text: string; kind: DiffLineKind; oldNo?: number; newNo?: number }; readonly gutterWidth: number }) {
  const { color, bold } = diffColor(theme, line.kind);
  const num = (n: number | undefined): string => (n === undefined ? "" : String(n)).padStart(gutterWidth);
  // Header/hunk/meta rows span the gutter (no numbers); content rows show old/new with a crisp separator.
  const isContent = line.kind === "add" || line.kind === "del" || line.kind === "context";
  const gutter = isContent
    ? `${num(line.oldNo)} ${num(line.newNo)} │ `
    : `${" ".repeat(gutterWidth)} ${" ".repeat(gutterWidth)} │ `;
  const hasSign = (line.kind === "add" || line.kind === "del") && line.text.length > 0;
  return (
    <Text wrap="truncate-end">
      <Text color={theme.dim}>{gutter}</Text>
      {hasSign ? (
        <>
          <Text color={color} bold>{line.text[0]}</Text>
          <Text color={color} bold={bold}>{line.text.slice(1)}</Text>
        </>
      ) : (
        <Text color={color} bold={bold}>{line.text.length > 0 ? line.text : " "}</Text>
      )}
    </Text>
  );
}

const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*)$/;
const QUOTE_RE = /^\s*>\s?(.*)$/;
const BOX_DRAWING_RE = /[─-▟]/u;

/**
 * Pragmatic markdown → Ink. Each block renders on its own row inside a column Box.
 * Inline emphasis is Text-within-Text; block structure is Box. No <Box> ever nests
 * inside a <Text> (an Ink hard rule). Renders headings, emphasis/code, fenced blocks,
 * lists (bullet/numbered/task, nested with hanging indent), quotes, GitHub pipe tables,
 * hairline rules, and [label](url) links (styled label + an OSC-8 hyperlink for http/https
 * + the bare URL shown — nothing is fetched), and pictures as one line of text. Inline `$…$` and display `$$…$$` math render as
 * LaTeX→unicode (W4-07); currency and other non-math `$` stay literal.
 */
export const Markdown = memo(function Markdown({ theme, text, columns }: MarkdownProps) {
  const { stdout } = useStdout();
  // Width for responsive tables (W2-14). Floor of 20 keeps degenerate widths renderable.
  const cols = Math.max(20, columns ?? stdout?.columns ?? 80);
  const blockWidth = Math.max(24, cols - 2);
  // The live block passes the terminal width and indents by 2, so a picture leaves 2 cells too.
  const pictureWidth = Math.max(1, (columns ?? stdout?.columns ?? 80) - 2);
  // W2-14: a whole-message ```md wrapper renders as markdown, not one giant code block.
  const lines = unwrapMarkdownFence(fenceBareJson(text)).split("\n");
  const rows: ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";

    // ── Fenced code block (CommonMark matching marker, closing length >= opener, no trailing info) ──
    const fenceOpen = parseFenceOpen(line);
    if (fenceOpen !== null) {
      const lang = fenceOpen.info;
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !isMatchingFenceClose(lines[i] ?? "", fenceOpen)) {
        body.push(lines[i] ?? "");
        i += 1;
      }
      // Consume the closing fence if present.
      if (i < lines.length) {
        i += 1;
      }
      // S21: a stray empty fence (no body, no language) would render a full-width empty bordered box. Skip it.
      if (body.length === 0 && lang.length === 0) {
        continue;
      }
      rows.push(
        <Box
          key={`row-${rows.length}`}
          flexDirection="column"
          borderStyle="round"
          borderColor={theme.border}
          paddingX={1}
          width={blockWidth}
        >
          {lang ? (
            <Text color={theme.dim} dimColor>
              {lang}
            </Text>
          ) : null}
          {body.length > 0 ? (
            lang === "diff" || lang === "patch" ? (
              (() => {
                const annotated = annotateDiffLines(body);
                const maxNo = annotated.reduce((m, a) => Math.max(m, a.oldNo ?? 0, a.newNo ?? 0), 0);
                const gutterWidth = Math.max(2, String(maxNo).length);
                return annotated.map((a, j) => <DiffLine key={j} theme={theme} line={a} gutterWidth={gutterWidth} />);
              })()
            ) : (
              // W4-05: tokenize the whole block once (language guessed from the fence tag), so
              // multi-line strings/comments keep their kind across rows; one token array per line.
              // Keep ASCII/Unicode box-drawing diagrams unwrapped so diagrams never tear across rows;
              // wrap real code lines so long signatures are never silently chopped off with `…`.
              (() => {
                const isDiagram = body.some((l) => BOX_DRAWING_RE.test(l));
                const hl = highlightLines(body, guessLanguage(lang));
                return body.map((_l, j) => <CodeLine key={j} theme={theme} tokens={hl[j] ?? []} wrap={!isDiagram} />);
              })()
            )
          ) : (
            <Text color={theme.dim}> </Text>
          )}
        </Box>
      );
      continue;
    }

    if (BOX_DRAWING_RE.test(line)) {
      rows.push(
        <Text key={`row-${rows.length}`} color={theme.text} wrap="truncate-end">
          {line.length > 0 ? line : " "}
        </Text>
      );
      i += 1;
      continue;
    }

    // ── Display math block (`$$ … $$`, W4-07) — a standalone display equation
    //    renders as indented unicode. Code fences are handled above, so `$$`
    //    inside a fence never reaches here; an unterminated `$$` returns null
    //    and falls through to prose (raw source preserved). ──────────────────
    const mathBlock = parseBlockMathAt(lines, i);
    if (mathBlock !== null) {
      rows.push(
        <Box key={`row-${rows.length}`} flexDirection="column" paddingLeft={2}>
          {mathBlock.body.map((ln, mi) => (
            <Text key={mi} color={theme.accentBright}>
              {ln.length > 0 ? ln : " "}
            </Text>
          ))}
        </Box>
      );
      i = mathBlock.next;
      continue;
    }

    // ── Blank line → spacer row ────────────────────────────────────────
    if (line.trim().length === 0) {
      rows.push(<Text key={`row-${rows.length}`}> </Text>);
      i += 1;
      continue;
    }

    // ── Table (GitHub pipe table) — responsive layout (W2-14): the pure
    //    renderTableLines picks natural → shrink → wrap → transpose for the
    //    terminal width; this shell just colors its typed segments. ────────
    const table = parseTableAt(lines, i);
    if (table !== null) {
      const laid = renderTableLines(table, cols);
      const segColor = (kind: TableSegmentKind): string =>
        kind === "header" ? theme.accent : kind === "border" ? theme.border : theme.text;
      rows.push(
        <Box key={`row-${rows.length}`} flexDirection="column">
          {laid.lines.map((ln, li) => (
            <Text key={li}>
              {ln.segments.map((s, si) => (
                <Text key={si} bold={s.kind === "header"} color={segColor(s.kind)}>
                  {s.kind === "border" ? s.text : renderInlineMath(theme, s.text)}
                </Text>
              ))}
            </Text>
          ))}
        </Box>
      );
      i = table.next;
      continue;
    }

    // ── Heading ────────────────────────────────────────────────────────
    const heading = line.match(HEADING_RE);
    if (heading) {
      rows.push(
        <Fragment key={`row-${rows.length}`}>
          {renderWithPictures(theme, heading[2] ?? "", pictureWidth, (prose) => (
            <Text bold color={theme.accent} wrap="wrap">
              {renderInlineMath(theme, prose)}
            </Text>
          ))}
        </Fragment>
      );
      i += 1;
      continue;
    }

    // ── Blockquote ─────────────────────────────────────────────────────
    const quote = line.match(QUOTE_RE);
    if (quote) {
      rows.push(
        <Fragment key={`row-${rows.length}`}>
          {renderWithPictures(theme, quote[1] ?? "", pictureWidth, (prose) => (
            <Text color={theme.muted} wrap="wrap">
              <Text color={theme.muted}>{"│ "}</Text>
              {renderInlineMath(theme, prose)}
            </Text>
          ), "│ ")}
        </Fragment>
      );
      i += 1;
      continue;
    }

    // ── Hairline rule (`---` / `***` / `___`) — checked before list items
    //    so `* * *` never renders as a bullet. ────────────────────────────
    if (isThematicBreak(line)) {
      rows.push(
        <Box
          key={`row-${rows.length}`}
          borderStyle="single"
          borderColor={theme.border}
          borderTop={false}
          borderLeft={false}
          borderRight={false}
        />
      );
      i += 1;
      continue;
    }

    // ── List item (task / bullet / numbered) — marker and body are sibling
    //    flex items so wrapped continuation lines hang under the text, not
    //    under the marker; `paddingLeft` nests children under their parent.
    //    Completed tasks (`- [x]` → ☑) render dim. ─────────────────────────
    const item = parseListItem(line);
    if (item !== null) {
      const done = item.kind === "task" && item.checked === true;
      rows.push(
        <Box key={`row-${rows.length}`} paddingLeft={item.indent}>
          {/* flexShrink=0 keeps the marker's full width when the body forces the row to wrap. */}
          <Box flexShrink={0}>
            <Text color={done ? theme.dim : theme.accent}>{item.marker}</Text>
          </Box>
          {renderWithPictures(theme, item.text, pictureWidth - item.indent - item.marker.length, (prose) => (
            <Text wrap="wrap" {...(done ? { color: theme.dim } : {})}>
              {renderInline(theme, prose)}
            </Text>
          ))}
        </Box>
      );
      i += 1;
      continue;
    }

    // ── Paragraph ──────────────────────────────────────────────────────
    rows.push(
      <Fragment key={`row-${rows.length}`}>
        {renderWithPictures(theme, line, pictureWidth, (prose) => (
          <Text color={theme.text} wrap="wrap">
            {renderInlineMath(theme, prose)}
          </Text>
        ))}
      </Fragment>
    );
    i += 1;
  }

  return <Box flexDirection="column">{rows}</Box>;
});
