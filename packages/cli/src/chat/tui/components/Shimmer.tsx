import { useEffect, useState } from "react";
import { Text } from "ink";
import type { WithTheme } from "../types.js";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";

export interface ShimmerProps extends WithTheme {
  /** Frame interval in ms (matches the WorkingIndicator spinner cadence by default). */
  readonly frameMs?: number;
  /** W2-12 — motion level; `off` freezes the sweep, `reduced` slows it. Default: full. */
  readonly motion?: MotionLevel;
  /** Optional calm status text beside the shimmer (e.g. "thinking…") so waiting reads clearly. */
  readonly label?: string;
}

/** Width of the shimmer bar in cells. */
const SHIMMER_WIDTH = 12;
/** Frames the bright head rests off the right edge before sweeping again (a gentle pause between sweeps). */
const SHIMMER_GAP = 3;

/**
 * A subtle animated placeholder shown where the assistant's answer WILL land, before the first token
 * arrives (ST1c). A soft highlight sweeps left-to-right across a dim shade bar — a "content is
 * materializing here" shimmer — that the caller REPLACES with the real markdown on the first delta.
 * Motion-driven through the shared controller (motion.ts owns the timer); the head sits at cell 0 on
 * the first synchronous render so the frame is deterministic for tests and static when motion is off.
 */
function formatShimmerElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return `${mins}m ${rem}s`;
}

export function Shimmer({ theme, frameMs = 90, motion = DEFAULT_MOTION_LEVEL, label }: ShimmerProps) {
  const [head, setHead] = useState(0);
  const [elapsedSec, setElapsedSec] = useState(0);
  useEffect(
    () => subscribeMotion({ level: motion, baseMs: frameMs, onTick: () => setHead((h) => (h + 1) % (SHIMMER_WIDTH + SHIMMER_GAP)) }),
    [motion, frameMs],
  );
  // M10K-012 — show live elapsed time beside `synthesizing…` / `thinking…` during long waits
  // (starts showing after 1s so first-frame snapshots stay deterministic, pauses when motion is off for M10K-002).
  // Routed through motion.ts like the sweep (the motion lint forbids a raw timer here); the count is read
  // from the mount time, so a stretched `reduced` cadence still shows true seconds.
  const [mountAt] = useState(() => Date.now());
  const counting = label !== undefined && label.length > 0;
  useEffect(
    () => subscribeMotion({ level: motion, baseMs: 1000, active: counting, onTick: () => setElapsedSec(Math.floor((Date.now() - mountAt) / 1000)) }),
    [motion, counting, mountAt],
  );
  // A 3-cell gradient trails the sweep head (brightest at the head, fading behind it); the rest is a dim base.
  // Shade glyphs (░▒▓) + accent color BOTH encode the brightness, so the glow reads even on 16-color terminals.
  const cells = Array.from({ length: SHIMMER_WIDTH }, (_, i) => {
    switch (head - i) {
      case 0:
        return { ch: "▓", color: theme.accentBright };
      case 1:
        return { ch: "▒", color: theme.accent };
      case 2:
        return { ch: "░", color: theme.muted };
      default:
        return { ch: "░", color: theme.dim };
    }
  });
  return (
    <Text>
      {cells.map((c, i) => (
        <Text key={i} color={c.color}>
          {c.ch}
        </Text>
      ))}
      {label !== undefined && label.length > 0 ? (
        <Text color={theme.muted}>
          {`  ${label}${elapsedSec >= 1 ? ` ${formatShimmerElapsed(elapsedSec)}` : ""}`}
        </Text>
      ) : null}
    </Text>
  );
}
