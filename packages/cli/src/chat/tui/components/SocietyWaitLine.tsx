/**
 * One line while a society's model calls wait to be sent again: `↻ 3 society calls waiting · rate limited, next try in 4s`.
 * It stands apart from `SocietySummaryLine`, which shows nothing while a society is still planning, when the first rate
 * limit usually arrives. The seconds count down through motion.ts; with motion off, which would freeze them, they are
 * left out.
 */
import { useEffect, useState } from "react";
import { Box, Text } from "ink";
import type { WithTheme } from "../types.js";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";
import type { SocietyRetryWait } from "../society-retry-wait.js";

export interface SocietyWaitLineProps extends WithTheme {
  readonly wait: SocietyRetryWait | undefined;
  readonly motion?: MotionLevel;
}

export function SocietyWaitLine({
  theme,
  wait,
  motion = DEFAULT_MOTION_LEVEL,
}: SocietyWaitLineProps) {
  const [now, setNow] = useState(() => Date.now());
  const active = wait !== undefined;
  useEffect(() => {
    setNow(Date.now());
    return subscribeMotion({
      level: motion,
      baseMs: 1000,
      active,
      onTick: () => setNow(Date.now()),
    });
  }, [motion, active, wait?.nextAtMs]);
  if (wait === undefined) return null;
  const seconds = Math.max(1, Math.ceil((wait.nextAtMs - now) / 1000));
  return (
    <Box marginTop={1}>
      <Text
        color={theme.warn}
      >{`↻ ${wait.calls} society call${wait.calls === 1 ? "" : "s"} waiting`}</Text>
      <Text
        color={theme.dim}
      >{` · ${wait.reason}, ${motion === "off" ? "sent again soon" : `next try in ${seconds}s`}`}</Text>
    </Box>
  );
}
