import { Box, Static } from "ink";
import { memo, type ReactNode } from "react";
import type { TuiMessage, WithTheme } from "../types.js";
import { MessageLine } from "./MessageLine.js";

export interface TranscriptProps extends WithTheme {
  readonly messages: readonly TuiMessage[];
  readonly columns?: number;
  /** Rendered once at the very top of the scrollback (e.g. the branding banner). */
  readonly header?: ReactNode;
  /** Max tool-output lines per card (verbose mode passes a large value). */
  readonly outputMax?: number;
  /** Bumping this remounts the `<Static>` stream (used by /clear + resume reload to redraw fresh). */
  readonly resetKey?: number;
  /** Render assistant replies as raw plain text (`--plain`). */
  readonly plain?: boolean;
  readonly progressGrouping?: boolean;
}

/** Sentinel so an optional header rides through the same `<Static>` stream as the messages. */
const HEADER_SENTINEL: TuiMessage = { id: "__transcript_header__", role: "system", text: "" };

/**
 * The settled conversation history. Rendered through Ink's `<Static>`, so each finalized turn is
 * written to the terminal's normal scrollback exactly once and never re-rendered. That is what makes
 * the chat feel "full screen": history scrolls up through native terminal scrollback while the live
 * region below (streaming · composer · status) stays pinned to the bottom of the viewport — the same
 * approach the leading terminal agents use, without an alternate-screen viewport to manage.
 */
export const Transcript = memo(function Transcript({ theme, messages, columns, header, outputMax, resetKey, plain = false, progressGrouping = true }: TranscriptProps) {
  const items = header !== undefined ? [HEADER_SENTINEL, ...messages] : [...messages];
  return (
    // Static uses an independently measured layout tree. Bind its width before measuring indents,
    // list markers and card padding, or terminal soft wraps invalidate Ink's emitted line count.
    <Static key={resetKey} items={items} {...(columns !== undefined ? { style: { width: columns } } : {})}>
      {(message) =>
        message.id === HEADER_SENTINEL.id ? (
          <Box key={message.id} flexDirection="column">{header}</Box>
        ) : (
          <MessageLine
            key={message.id}
            theme={theme}
            message={message}
            {...(columns !== undefined ? { columns } : {})}
            {...(outputMax !== undefined ? { outputMax } : {})}
            {...(plain ? { plain: true } : {})}
            {...(!progressGrouping ? { progressGrouping: false } : {})}
          />
        )
      }
    </Static>
  );
});
