import { memo, useEffect, useRef, useState } from "react";
import { Box, Text } from "ink";
import type { WithTheme } from "../types.js";
import { TUI_SPINNER_FRAMES } from "../theme.js";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";
import {
  ACTIVITY_SPINNER_MS,
  STILL_ACTIVITY_GLYPH,
  describeLiveActivity,
  fitLiveActivity,
  type ActivitySegment,
  type ActivityTone,
  type LiveActivityInput,
} from "../live-activity.js";

/** The live turn state the line reads on every tick (everything but the clock). */
export type LiveActivitySource = Omit<LiveActivityInput, "now">;

export interface WorkingIndicatorProps extends WithTheme {
  /** The status label when no live source is given (e.g. "thinking", "running /plan"). */
  readonly label?: string;
  /** Spinner frame set (ST7); defaults to braille. */
  readonly frames?: readonly string[];
  /** W2-12 — motion level; `off` shows a still `●` and a calm clock, `reduced` slows both. Default: full. */
  readonly motion?: MotionLevel;
  /**
   * The live turn: read at every render and every tick, so elapsed time, retry countdowns and "no data
   * for N s" come from real timestamps. Without it the line shows {@link label} and its own elapsed time.
   */
  readonly activity?: () => LiveActivitySource;
  /** Terminal width; the line drops its least important pieces to fit. Default 80. */
  readonly columns?: number;
}

interface Clock {
  readonly frame: number;
  readonly now: number;
}

/**
 * The live activity line: ONE row under the streaming answer that is on screen for the whole busy
 * period, so it is never unclear whether something is happening.
 *
 *   ⠹ reading 3 files  12s · ~1.2k tokens · esc to interrupt
 *   ⠼ thinking · Planning the migration  8s · esc to interrupt
 *   ⠦ waiting for provider — no data for 18s  18s · esc to interrupt
 *   ↻ retrying in 4s · rate limited · attempt 1 of 2  21s · esc to cancel
 *   ! writing — no data for 34s  1m 02s · esc to stop · ↑ to resend
 *
 * The glyph animates at {@link ACTIVITY_SPINNER_MS} (10 fps) through motion.ts; a retry wait shows a
 * still `↻` (it is waiting on a clock, not working), a stall a still `!` (a spinner over a dead stream
 * would be a lie), and motion `off` a still `●`. The elapsed clock is information, so it keeps
 * counting with motion off (calmly, an `essential` clock). Frame 0 and the mount time on the first
 * synchronous render keep it deterministic for tests.
 */
export const WorkingIndicator = memo(function WorkingIndicator({ theme, label = "working", frames = TUI_SPINNER_FRAMES, motion = DEFAULT_MOTION_LEVEL, activity, columns = 80 }: WorkingIndicatorProps) {
  const mountAtRef = useRef<number>(Date.now());
  const [clock, setClock] = useState<Clock>({ frame: 0, now: mountAtRef.current });
  const cels = frames.length > 0 ? frames : TUI_SPINNER_FRAMES;
  useEffect(
    () => subscribeMotion({ level: motion, baseMs: ACTIVITY_SPINNER_MS, onTick: () => setClock((c) => ({ frame: (c.frame + 1) % cels.length, now: Date.now() })) }),
    [motion, cels.length],
  );
  useEffect(
    () => subscribeMotion({ level: motion, baseMs: 1000, essential: true, onTick: () => setClock((c) => ({ ...c, now: Date.now() })) }),
    [motion],
  );
  const source: LiveActivitySource = activity !== undefined
    ? activity()
    : {
        busySince: mountAtRef.current,
        lastDataAt: clock.now,
        statusLabel: label,
        labelSince: mountAtRef.current,
        tools: [],
        answerStreaming: false,
        outputChars: 0,
      };
  const view = describeLiveActivity({ ...source, now: Math.max(clock.now, source.busySince) });
  const segments = fitLiveActivity(view, columns);
  const glyph = view.tone === "stalled"
    ? "!"
    : view.tone === "retry" && /^(?:retrying|reconnecting)/u.test(view.phase)
      ? "↻"
      : motion === "off"
        ? STILL_ACTIVITY_GLYPH
        : cels[clock.frame % cels.length] ?? "";
  return (
    <Box marginTop={1}>
      <Text wrap="truncate-end">
        <Text color={glyphColor(view.tone, theme)} bold={view.tone === "stalled"}>{glyph}</Text>
        <Text>{" "}</Text>
        {segments.map((segment, index) => (
          <Text key={index} color={segmentColor(segment, view.tone, theme)} {...(segment.role === "meta" || segment.role === "hint" ? { dimColor: true } : {})}>
            {segment.text}
          </Text>
        ))}
      </Text>
    </Box>
  );
});

function glyphColor(tone: ActivityTone, theme: WithTheme["theme"]): string {
  if (tone === "stalled" || tone === "slow" || tone === "retry") return theme.warn;
  return theme.accent;
}

function segmentColor(segment: ActivitySegment, tone: ActivityTone, theme: WithTheme["theme"]): string {
  switch (segment.role) {
    case "phase":
      return tone === "retry" || tone === "stalled" ? theme.warn : theme.text;
    case "summary":
      return theme.muted;
    case "notice":
      return tone === "quiet" ? theme.muted : theme.warn;
    default:
      return theme.dim;
  }
}
