import { memo, useEffect, useState, useSyncExternalStore } from "react";
import { Box, Text } from "ink";
import type { WithTheme } from "../types.js";
import { DEFAULT_MOTION_LEVEL, type MotionLevel } from "../motion.js";
import { CURATED_OMEGA_TIPS, selectFooterTip } from "../tips-catalog.js";

/** Rotate idle tips calmly every 35s (> idle measurement window) when animations are active. */
export const TIPS_ROTATION_INTERVAL_MS = 35_000;

/** The composer's draft, read only for whether it holds any text (see {@link TipsBarProps.draftStore}). */
export interface TipsBarDraftStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly hasNonWhitespace: () => boolean;
}

const NO_DRAFT: TipsBarDraftStore = { subscribe: () => () => {}, hasNonWhitespace: () => false };

export interface TipsBarProps extends WithTheme {
  readonly visible: boolean;
  /**
   * The composer's draft: while it holds text the tip steps aside. A tip is an idle hint, and the row it
   * takes is one the slash menu and a tall draft need (they size themselves to the terminal around the
   * composer, its key hints and the status bar; a frame as tall as the terminal is cut from the top).
   * Subscribing here, in the leaf, re-renders only this line when the draft turns empty or non-empty.
   */
  readonly draftStore?: TipsBarDraftStore;
  readonly turnCount: number;
  readonly motion?: MotionLevel;
  readonly columns?: number;
  readonly rotationIntervalMs?: number;
}

export const TipsBar = memo(function TipsBar({
  theme,
  visible,
  draftStore = NO_DRAFT,
  turnCount,
  motion = DEFAULT_MOTION_LEVEL,
  columns,
  rotationIntervalMs = TIPS_ROTATION_INTERVAL_MS,
}: TipsBarProps) {
  const [idleTick, setIdleTick] = useState(0);
  const drafting = useSyncExternalStore(draftStore.subscribe, draftStore.hasNonWhitespace);
  const shown = visible && !drafting;

  useEffect(() => {
    if (!shown || motion === "off" || rotationIntervalMs <= 0) return;
    const timer = setInterval(() => {
      setIdleTick((t) => (t + 1) % CURATED_OMEGA_TIPS.length);
    }, rotationIntervalMs);
    if (typeof timer.unref === "function") timer.unref();
    return () => clearInterval(timer);
  }, [shown, motion, rotationIntervalMs]);

  if (!shown) return null;

  const tip = selectFooterTip(turnCount, idleTick);
  return (
    <Box {...(columns !== undefined ? { width: Math.max(1, Math.floor(columns)) } : {})}>
      <Text color={theme.dim} dimColor wrap="truncate-end">
        {`tip · ${tip.text}`}
      </Text>
    </Box>
  );
});
