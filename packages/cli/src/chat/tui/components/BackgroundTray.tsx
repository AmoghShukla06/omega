import { useEffect, useState } from "react";
import { Box, Text } from "ink";
import type { WithTheme } from "../types.js";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";
import { trayView, type TrayState } from "../background-tray.js";

export interface BackgroundTrayProps extends WithTheme {
  readonly tray: TrayState;
  readonly columns: number;
  /** Motion level: the elapsed clock is information, so it ticks at every level (calmly when `off`). */
  readonly motion?: MotionLevel;
  /** Called on each clock tick so the owner can expire finished rows. */
  readonly onTick?: (now: number) => void;
}

/**
 * The background-tasks tray: what runs outside the current turn, for how long, and how to stop it.
 * Zero height when nothing shows. At most three rows plus a count and one footer line:
 *
 *   ◦ task  research the auth flow                1m 04s
 *   ◦ shell npm run build                         12s
 *   ✓ mcp   connecting github                     done after 3s
 *   2 running in background · /ps to see or stop (k)
 *
 * No spinner: the activity line above already animates; the tray only keeps its clocks honest, on
 * an essential once-a-second tick that runs only while there is a row to time.
 */
export function BackgroundTray({
  theme,
  tray,
  columns,
  motion = DEFAULT_MOTION_LEVEL,
  onTick,
}: BackgroundTrayProps) {
  const [now, setNow] = useState(() => Date.now());
  const active = tray.entries.length > 0 || (tray.attention?.needsYou ?? 0) > 0 || (tray.attention?.readyToReview ?? 0) > 0;
  useEffect(
    () =>
      subscribeMotion({
        level: motion,
        baseMs: 1000,
        essential: true,
        active,
        onTick: () => {
          const at = Date.now();
          setNow(at);
          onTick?.(at);
        },
      }),
    [motion, active, onTick],
  );
  if (!active) return null;
  const view = trayView(tray, Math.max(now, Date.now()), columns);
  if (view.rows.length === 0 && view.attention === undefined) return null;
  return (
    <Box flexDirection="column">
      {view.attention !== undefined ? (
        <Text color={theme.warn} wrap="truncate-end">{`  ${view.attention}`}</Text>
      ) : null}
      {view.rows.map((row) => (
        <Text key={row.id} wrap="truncate-end">
          <Text
            color={
              row.tone === "done"
                ? theme.success
                : row.tone === "failed"
                  ? theme.danger
                  : row.tone === "stale"
                    ? theme.warn
                    : theme.accent
            }
          >
            {row.glyph}
          </Text>
          <Text color={theme.dim}>{row.tag.length > 0 ? ` ${row.tag}` : ""}</Text>
          <Text color={row.tone === "running" ? theme.muted : theme.dim}>{` ${row.text}`}</Text>
          <Text color={theme.dim} dimColor>{` · ${row.time}`}</Text>
        </Text>
      ))}
      {view.hidden > 0 || view.footer !== undefined ? (
        <Text color={theme.dim} wrap="truncate-end">
          {`  ${view.hidden > 0 ? `+${view.hidden} more · ` : ""}${view.footer ?? ""}`}
        </Text>
      ) : null}
    </Box>
  );
}
