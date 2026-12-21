import { Text } from "ink";
import { useEffect, useState } from "react";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";
import { formatPendingLoginStatus, type PendingLoginView } from "../pending-login.js";
import type { WithTheme } from "../types.js";

/** The elapsed clock's cadence. An informational clock: it keeps ticking (slower) with motion off. */
const CLOCK_TICK_MS = 1000;

export interface PendingLoginLineProps extends WithTheme {
  readonly view: PendingLoginView;
  /** Whether an idle Esc reaches the cancel (vim mode keeps it for the composer, so the line names `/login cancel`). */
  readonly escCancels: boolean;
  readonly motion?: MotionLevel;
  /** Injectable clock for tests. */
  readonly now?: () => number;
}

/** One line above the status bar while a browser or device sign-in waits: `◌ waiting for ChatGPT browser login · 0:42 · esc cancel`. */
export function PendingLoginLine({
  theme,
  view,
  escCancels,
  motion = DEFAULT_MOTION_LEVEL,
  now = Date.now,
}: PendingLoginLineProps) {
  const [nowMs, setNowMs] = useState(now);
  useEffect(
    () =>
      subscribeMotion({
        level: motion,
        baseMs: CLOCK_TICK_MS,
        essential: true,
        onTick: () => setNowMs(now()),
      }),
    [motion, now],
  );
  return (
    <Text
      color={theme.accent}
      wrap="truncate-end"
    >{`◌ ${formatPendingLoginStatus(view, Math.max(nowMs, view.startedAtMs), escCancels)}`}</Text>
  );
}
