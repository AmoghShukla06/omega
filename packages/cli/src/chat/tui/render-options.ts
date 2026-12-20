/**
 * Shared Ink options for the chat TUI entry points.
 *
 * Incremental rendering lets Ink emit only changed rows in the live region instead of
 * erasing and rewriting the whole dynamic region on every stream commit.
 */
export const TUI_RENDER_OPTIONS = {
  exitOnCtrlC: false,
  incrementalRendering: true,
} as const;
