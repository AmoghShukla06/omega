export interface FooterTip {
  readonly id: string;
  readonly text: string;
  readonly commands: readonly string[];
}

export const CURATED_OMEGA_TIPS: readonly FooterTip[] = [
  {
    id: "models-editor",
    text: "Use /models add <id> to configure custom models or local endpoints live without restarting",
    commands: ["/models"],
  },
  {
    id: "features-toggle",
    text: "Run /features to view or toggle telemetry, tips, progress grouping, vim, and defaults",
    commands: ["/features"],
  },
  {
    id: "ctrl-o-details",
    text: "Press Ctrl+O (or run /verbose) to expand grouped tool progress and full tool output",
    commands: ["/verbose"],
  },
  {
    id: "diff-undo",
    text: "Run /diff to inspect working-tree changes or /undo to revert the last turn's edits",
    commands: ["/diff", "/undo"],
  },
  {
    id: "compact-context",
    text: "Use /compact before filling the context window to fold older turns cleanly",
    commands: ["/compact"],
  },
  {
    id: "plan-workflow",
    text: "Use /plan <goal> to generate a step-by-step execution plan before applying edits",
    commands: ["/plan"],
  },
  {
    id: "mode-cycle",
    text: "Press Shift+Tab or run /mode plan to switch between ask, auto-edit, and plan mode",
    commands: ["/mode"],
  },
  {
    id: "rewind-history",
    text: "Run /rewind to roll back conversation turns or restore edited workspace files",
    commands: ["/rewind"],
  },
  {
    id: "ctrl-t-pager",
    text: "Press Ctrl+T to open the full-screen transcript and tool output pager",
    commands: [],
  },
  {
    id: "at-mentions",
    text: "Type @path in the composer to attach project files or directories straight into your prompt",
    commands: [],
  },
  {
    id: "status-cost",
    text: "Run /status or /cost to inspect active model context budget, backend, and session spend",
    commands: ["/status", "/cost"],
  },
];

export function selectFooterTip(
  turnCount: number,
  idleTick = 0,
  tips: readonly FooterTip[] = CURATED_OMEGA_TIPS,
): FooterTip {
  if (tips.length === 0) {
    return {
      id: "default",
      text: "Type /help to browse Omega commands and shortcuts",
      commands: ["/help"],
    };
  }
  const idx = Math.abs(Math.trunc(turnCount) + Math.trunc(idleTick)) % tips.length;
  return tips[idx]!;
}
