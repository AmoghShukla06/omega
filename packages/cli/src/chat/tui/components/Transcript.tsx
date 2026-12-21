import { Box, Static } from "ink";
import { memo, useRef, type ReactNode } from "react";
import type { TuiMessage, WithTheme } from "../types.js";
import { MessageLine } from "./MessageLine.js";

export interface TranscriptProps extends WithTheme {
  readonly messages: readonly TuiMessage[];
  readonly columns?: number;
  /** Rendered once at the very top of the scrollback (e.g. the branding banner). */
  readonly header?: ReactNode;
  /** Max tool-output lines per card (verbose mode passes a large value). */
  readonly outputMax?: number;
  /** Bumping this remounts the message `<Static>` stream (used by /clear + resume reload to redraw fresh). */
  readonly resetKey?: number;
  /** Bumping this writes the header once more below the history, without replaying settled messages. */
  readonly headerResetKey?: number;
  /** Render assistant replies as raw plain text (`--plain`). */
  readonly plain?: boolean;
  readonly progressGrouping?: boolean;
}

/** Sentinel used to give the optional header a stable `<Static>` item key. */
const HEADER_SENTINEL: TuiMessage = { id: "__transcript_header__", role: "system", text: "" };
const HEADER_REFRESH_PREFIX = "__transcript_header_refresh__";

/**
 * Where each header refresh went: after how many messages it was requested. A refresh is one more
 * `<Static>` item at the end of what was written so far, so Ink prints the banner once at the new
 * width and it scrolls away with the history instead of staying live above the composer.
 */
interface HeaderRefreshes {
  resetKey: number | undefined;
  seen: number;
  readonly afterMessages: number[];
}

/**
 * The settled conversation history. Rendered through Ink's `<Static>`, so each finalized turn is
 * written to the terminal's normal scrollback exactly once and never re-rendered. That is what makes
 * the chat feel "full screen": history scrolls up through native terminal scrollback while the live
 * region below (streaming · composer · status) stays pinned to the bottom of the viewport — the same
 * approach the leading terminal agents use, without an alternate-screen viewport to manage.
 */
export const Transcript = memo(function Transcript({ theme, messages, columns, header, outputMax, resetKey, headerResetKey, plain = false, progressGrouping = true }: TranscriptProps) {
  const refreshes = useRef<HeaderRefreshes>({ resetKey, seen: headerResetKey ?? 0, afterMessages: [] });
  if (refreshes.current.resetKey !== resetKey) {
    // A remount writes the whole history again with the current header; earlier refreshes are moot.
    refreshes.current = { resetKey, seen: headerResetKey ?? 0, afterMessages: [] };
  }
  if (header !== undefined && headerResetKey !== undefined && headerResetKey > refreshes.current.seen) {
    refreshes.current.seen = headerResetKey;
    refreshes.current.afterMessages.push(messages.length);
  }
  const items: TuiMessage[] = header !== undefined ? [HEADER_SENTINEL] : [];
  let refresh = 0;
  const afterMessages = refreshes.current.afterMessages;
  const pushRefreshesAt = (count: number): void => {
    while (refresh < afterMessages.length && afterMessages[refresh]! <= count) {
      items.push({ id: `${HEADER_REFRESH_PREFIX}${refresh}`, role: "system", text: "" });
      refresh += 1;
    }
  };
  messages.forEach((message, index) => {
    pushRefreshesAt(index);
    items.push(message);
  });
  pushRefreshesAt(Number.POSITIVE_INFINITY);
  return (
    <>
      {/* Static uses an independently measured layout tree. Bind its width before measuring indents,
          list markers and card padding, or terminal soft wraps invalidate Ink's emitted line count. */}
      <Static key={resetKey} items={items} {...(columns !== undefined ? { style: { width: columns } } : {})}>
        {(message) =>
          message.id === HEADER_SENTINEL.id || message.id.startsWith(HEADER_REFRESH_PREFIX) ? (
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
    </>
  );
});
