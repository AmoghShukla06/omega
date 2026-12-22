/**
 * CALM-B — the DEFAULT society view: ONE quiet line. The multi-line activity tree used to sit under the
 * conversation the whole time a society ran; the calm-defaults pass collapses it to a single line —
 * `◷ N members working · M:SS` plus a dim `(⌃A to watch)` hint — and moves every per-member detail behind
 * the ⌃A Society Watch drill-in. When nothing is running (idle / no society) it renders NOTHING.
 *
 * Derives its counts + elapsed from the SAME folded `SocietyTree` the old panel used (reusing
 * `societyCounts` / `fmtDuration`), so the number is never invented. The live M:SS clock ticks through
 * motion.ts (never a raw timer), so `/access off` freezes it like every other animation.
 */
import { useEffect, useState } from "react";
import { Box, Text } from "ink";
import type { SocietyBoardAlarm } from "@omega/studio-protocol";
import type { WithTheme } from "../types.js";
import type { SocietyTree } from "../../../society/contract.js";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";
import { fmtDuration, societyCounts } from "./SocietyActivityPanel.js";

export interface SocietySummaryLineProps extends WithTheme {
  readonly tree: SocietyTree;
  /** Number of members that need an operator decision; omitted when no board projection is attached. */
  readonly needsYouCount?: number;
  /** Spend reported by the board projection, in USD. */
  readonly spendUsd?: number;
  /** Required launch cap, in USD. A cap without spend renders as `$0.00/$cap`. */
  readonly spendCapUsd?: number | null;
  /** The shared board watchdog alarm, when the live board has detected a swarm-wide stall. */
  readonly swarmAlarm?: SocietyBoardAlarm | null;
  /** W2-12 — motion level; `off` freezes the live elapsed clock. Default: full. */
  readonly motion?: MotionLevel;
}

/** Society-total elapsed (root plan → now while working); undefined when the run wasn't stamped. */
export function summaryElapsedMs(tree: SocietyTree, now: number): number | undefined {
  if (tree.startedAt === undefined) return undefined;
  return Math.max(0, now - tree.startedAt);
}

function usd(value: number | undefined): string | undefined {
  return value !== undefined && Number.isFinite(value) ? Math.max(0, value).toFixed(2) : undefined;
}

/**
 * The calm one-liner. Renders only WHILE members are working — once the society settles (or before it
 * forms) it returns null so the surface goes quiet and the durable recap takes over.
 */
export function SocietySummaryLine({ theme, tree, needsYouCount, spendUsd, spendCapUsd, swarmAlarm, motion = DEFAULT_MOTION_LEVEL }: SocietySummaryLineProps) {
  const [now, setNow] = useState(() => Date.now());
  const counts = societyCounts(tree);
  const working = counts.running;
  const active = tree.rootId !== undefined && working > 0;
  const hasSpend = spendUsd !== undefined || (spendCapUsd !== undefined && spendCapUsd !== null);
  const shownSpend = usd(spendUsd ?? (hasSpend ? 0 : undefined));
  const shownCap = usd(spendCapUsd ?? undefined);
  // The live clock arms only while members work AND motion isn't `off` (accessibility leaves it still).
  useEffect(
    () => subscribeMotion({ level: motion, baseMs: 1000, active, onTick: () => setNow(Date.now()) }),
    [motion, active],
  );

  if (!active) return null;
  const elapsed = summaryElapsedMs(tree, now);
  return (
    <Box marginTop={1}>
      <Text color={theme.highlight}>{"◷ "}</Text>
      <Text color={theme.accent}>{`${working} member${working === 1 ? "" : "s"} working`}</Text>
      {needsYouCount !== undefined ? <Text color={theme.warn}>{`  ⚑ ${Math.max(0, Math.floor(needsYouCount))} need you`}</Text> : null}
      {shownSpend !== undefined ? <Text color={theme.dim}>{`  $${shownSpend}${shownCap !== undefined ? `/$${shownCap}` : ""}`}</Text> : null}
      {elapsed !== undefined ? <Text color={theme.dim}>{`  ·  ${fmtDuration(elapsed)}`}</Text> : null}
      {swarmAlarm !== undefined && swarmAlarm !== null ? (
        <Text color={theme.warn}>{`  ⚑ ${swarmAlarm.reason}`}</Text>
      ) : null}
      <Text color={theme.dim}>{"   (⌃A to watch)"}</Text>
    </Box>
  );
}
