import { Box, Text, useStdout } from "ink";
import type { WithTheme } from "../types.js";
import { isJsonReceipt, isJsonReceiptLine } from "../json-receipt.js";
import { wrapReceiptLine } from "../receipt-layout.js";

/**
 * The transcript's system column: a slash-command receipt, a notice, an error aside.
 *
 * Receipts arrive as ALIGNED plain text (a label column, `key=value` atoms, `·`-separated clauses).
 * Handing that to one `<Text wrap="wrap">` let Ink's `wrap-ansi` re-wrap it with `hard: true`,
 * which produced the whole OMEGA-QA-001 / OMEGA-QA-009 family: continuations detached at column 2,
 * `key=value` tokens cut in half, and — for a `--json` receipt — real newlines inside JSON keys and
 * values, so copying the screen yielded a document that would not parse (OMEGA-QA-010).
 *
 * Two rules replace it, both driven by the text alone so every receipt surface inherits them:
 *  - a JSON receipt is emitted as LOGICAL lines (`wrap="end"`, which Ink neither wraps nor
 *    truncates). The terminal soft-wraps it, and a soft wrap is the one a copy rejoins;
 *  - every other row is pre-wrapped by the receipt primitive to the transcript's usable width, so
 *    the continuation hangs under the value column and no atom is split.
 */

/** Body lines sit under the speaker column; `MessageLine` shares this indent for every role. */
export const TRANSCRIPT_BODY_INDENT = 2;

/** Floor for a degenerate terminal width — below this the primitive returns rows untouched anyway. */
const MIN_COLUMNS = 20;

export interface ReceiptBlockProps extends WithTheme {
  /** The receipt text, exactly as the surface emitted it (newlines included). */
  readonly text: string;
  /** Terminal width; defaults to the live stdout columns. */
  readonly columns?: number;
  /** In --fullscreen (inside overflow="hidden"), wrap JSON receipts cleanly and hint the Ctrl-T pager. */
  readonly fullscreen?: boolean;
}

function splitLineHard(line: string, width: number): string[] {
  if (line.length <= width) return [line];
  const chunks: string[] = [];
  for (let i = 0; i < line.length; i += width) {
    chunks.push(line.slice(i, i + width));
  }
  return chunks;
}

export function ReceiptBlock({ theme, text, columns, fullscreen = false }: ReceiptBlockProps) {
  const { stdout } = useStdout();
  const cols = Math.max(MIN_COLUMNS, columns ?? stdout?.columns ?? 80);
  const width = cols - TRANSCRIPT_BODY_INDENT;
  const wholeDocument = isJsonReceipt(text);
  const rows: { readonly text: string; readonly logical: boolean }[] = [];
  let wrappedJsonInFullscreen = false;

  for (const line of text.split("\n")) {
    if (wholeDocument || isJsonReceiptLine(line)) {
      if (fullscreen) {
        if (line.length > width) wrappedJsonInFullscreen = true;
        for (const physical of splitLineHard(line, width)) {
          rows.push({ text: physical, logical: false });
        }
      } else {
        rows.push({ text: line, logical: true });
      }
      continue;
    }
    for (const physical of wrapReceiptLine(line, width)) {
      rows.push({ text: physical, logical: false });
    }
  }

  return (
    <Box marginTop={1} paddingLeft={TRANSCRIPT_BODY_INDENT} flexDirection="column">
      {rows.map((row, index) =>
        row.text.length === 0 ? (
          // A blank row still needs a child or Ink collapses it, but it must carry no color: a
          // styled space survives Ink's end-of-line trim and lands in the operator's copy.
          <Text key={index}> </Text>
        ) : (
          <Text
            key={index}
            color={theme.muted}
            // Pre-wrapped rows fit by construction, so "wrap" is a no-op that degrades safely if a
            // width estimate is ever off. JSON rows stay single-line in scrollback (`wrap="end"`),
            // and wrap safely inside --fullscreen so Box overflow="hidden" does not clip them.
            wrap={row.logical ? "end" : "wrap"}
          >
            {row.text}
          </Text>
        )
      )}
      {wrappedJsonInFullscreen ? (
        <Text color={theme.dim}>{"… wrapped in fullscreen · Ctrl-T opens full pager"}</Text>
      ) : null}
    </Box>
  );
}
