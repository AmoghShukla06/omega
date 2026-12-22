import { memo } from "react";
/**
 * CrewStrip (W4-01) — the ambient one-line "crew" HUD: a THIN shell over the pure `buildCrewStrip`
 * model. One glyph per live society agent, coloured by its real mood (working→accent, blocked→warn,
 * done→success), pinned under the status area so you glance down and see the society working. No timer,
 * no animation — the strip simply re-renders when agent states change, so glyphs flip live as the crew
 * finishes. It renders nothing for a solo turn (the pure builder returns `undefined`), so it is zero
 * height when there is no crew to show.
 */
import { Box, Text } from "ink";
import type { WithTheme } from "../types.js";
import type { CrewMood, CrewStripModel } from "../crew-strip.js";

/** Mood → theme colour. Working pops (accent); blocked flags attention (warn); done is settled (success). */
function moodColor(theme: WithTheme["theme"], mood: CrewMood): string {
  return mood === "working" ? theme.accent : mood === "blocked" ? theme.warn : theme.success;
}

export interface CrewStripProps extends WithTheme {
  readonly model: CrewStripModel;
}

/** One truncating line: `⧉ crew  ● scout  ▲ writer  ✓ planner  +2 done`. */
export const CrewStrip = memo(function CrewStrip({ theme, model }: CrewStripProps) {
  if (model.members.length === 0) return null;
  return (
    <Box paddingLeft={2}>
      <Text wrap="truncate-end">
        <Text color={theme.highlight} bold>{"⧉ crew"}</Text>
        {model.members.map((m) => (
          <Text key={m.id}>
            <Text color={theme.dim}>{"  "}</Text>
            <Text color={moodColor(theme, m.mood)} bold={m.mood === "working"}>{m.glyph}</Text>
            <Text color={m.mood === "done" ? theme.dim : theme.muted}>{` ${m.label}`}</Text>
          </Text>
        ))}
        {model.overflow > 0 ? <Text color={theme.dim}>{`  +${model.overflow} done`}</Text> : null}
      </Text>
    </Box>
  );
});
