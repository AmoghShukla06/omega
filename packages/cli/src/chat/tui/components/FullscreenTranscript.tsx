import { Box, Text, type DOMElement } from "ink";
import { memo, type ReactNode, type RefObject } from "react";
import { fullscreenAboveHint, fullscreenBelowHint, type FullscreenWindow } from "../fullscreen-scroll.js";
import type { WithTheme } from "../types.js";
import { MessageLine } from "./MessageLine.js";

export interface FullscreenTranscriptProps extends WithTheme {
  readonly window: FullscreenWindow;
  /** The whole elastic region (hints + viewport): the live block's budget treats it as not-chrome. */
  readonly regionRef: RefObject<DOMElement | null>;
  /** The viewport box (its measured height is the page size). */
  readonly viewportRef: RefObject<DOMElement | null>;
  /** The content column (each rendered message is measured through it). */
  readonly contentRef: RefObject<DOMElement | null>;
  readonly columns: number;
  /** Max tool-output lines per card (verbose mode passes a large value). */
  readonly outputMax?: number;
  /** Render assistant replies as raw plain text (`--plain`). */
  readonly plain?: boolean;
  readonly progressGrouping?: boolean;
}

/** The transcript's first/last-row hints: one row each, whatever the width. */
function Hint({ color, children }: { readonly color: string; readonly children: ReactNode }) {
  return (
    <Box paddingLeft={2} flexShrink={0}>
      <Text color={color} wrap="truncate-end">{children}</Text>
    </Box>
  );
}

/**
 * F35 — the `--fullscreen` transcript. Its region takes whatever rows the fixed-height root has left
 * (flex-basis 0, so it never pushes the header, the live block or the composer) and holds the hints, so
 * a hint appearing never changes the live block's budget (which would move the region, which would
 * flip the hint...). Inside it the viewport is bottom-aligned and clipped, and the messages sit in an
 * ABSOLUTELY positioned column moved down by the scroll offset: out of flow, Yoga lays it out at its
 * natural height whatever the viewport's size (an in-flow column is measured "at most" the viewport's
 * height, and at one row it was squashed to it). So a message taller than the viewport loses whole rows
 * at the viewport's edges instead of being squashed onto fewer rows — which used to paint rows over each
 * other (every third code line, `Done.` on the code box's border). Nothing inside the column may clip on
 * its own (`overflow`): Ink applies only the innermost clip.
 */
export const FullscreenTranscript = memo(function FullscreenTranscript({ theme, window, regionRef, viewportRef, contentRef, columns, outputMax, plain = false, progressGrouping = true }: FullscreenTranscriptProps) {
  const above = fullscreenAboveHint(window);
  const below = fullscreenBelowHint(window);
  return (
    <Box ref={regionRef} flexDirection="column" flexGrow={1} flexShrink={1} flexBasis={0} overflow="hidden" {...(window.offset > 0 ? { minHeight: 3 } : {})}>
      {above !== undefined ? <Hint color={theme.dim}>{above}</Hint> : null}
      <Box ref={viewportRef} flexDirection="column" flexGrow={1} flexShrink={1} flexBasis={0} overflow="hidden" justifyContent="flex-end">
        <Box ref={contentRef} position="absolute" width={columns} flexDirection="column" marginBottom={-window.offset}>
          {window.visible.map((message) => (
            <Box key={message.id} flexDirection="column" flexShrink={0}>
              <MessageLine theme={theme} message={message} columns={columns} fullscreen {...(outputMax !== undefined ? { outputMax } : {})} {...(plain ? { plain: true } : {})} {...(!progressGrouping ? { progressGrouping: false } : {})} />
            </Box>
          ))}
        </Box>
      </Box>
      {below !== undefined ? <Hint color={theme.accent}>{below}</Hint> : null}
    </Box>
  );
});
