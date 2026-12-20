import { useState } from "react";
import { Box, Text, useInput } from "ink";
import type { WithTheme } from "../types.js";
import {
  bulkAcceptVerifiedSocietyReviews,
  decideSocietyReviewEntry,
  type SocietyReviewEntry,
  type SocietyReviewQueue,
} from "../../../society/contract.js";

export interface SocietyReviewPanelProps extends WithTheme {
  readonly queue: SocietyReviewQueue;
  readonly onQueueChange?: (queue: SocietyReviewQueue) => void;
  readonly onClose?: () => void;
}

function verdictColor(theme: WithTheme["theme"], verdict: SocietyReviewEntry["verdict"]): string {
  return verdict === "failed"
    ? theme.danger
    : verdict === "unverified"
      ? theme.warn
      : theme.success;
}

function diffWords(entry: SocietyReviewEntry): string {
  const count = entry.diff.added.length + entry.diff.changed.length + entry.diff.removed.length;
  const conflicts = entry.diff.conflicted?.length ?? 0;
  if (count === 0 && conflicts === 0) return "no file changes";
  const parts = [`${count} change${count === 1 ? "" : "s"}`];
  if (conflicts > 0) parts.push(`${conflicts} conflict${conflicts === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

function decisionGlyph(entry: SocietyReviewEntry): string {
  return entry.decision === "accepted" ? "✓" : entry.decision === "rejected" ? "×" : "·";
}

/** Post-run review queue. Rows arrive failed → unverified → verified from the shared contract. */
export function SocietyReviewPanel({
  theme,
  queue,
  onQueueChange,
  onClose,
}: SocietyReviewPanelProps) {
  const [selected, setSelected] = useState(0);
  const rows = queue.entries;
  const current = rows.length === 0 ? undefined : rows[Math.min(selected, rows.length - 1)];
  const update = (next: SocietyReviewQueue): void => onQueueChange?.(next);

  useInput((input, key) => {
    if (key.escape || input === "q") {
      onClose?.();
      return;
    }
    if (key.upArrow || input === "k") {
      setSelected((value) => Math.max(0, value - 1));
      return;
    }
    if (key.downArrow || input === "j") {
      setSelected((value) => Math.min(Math.max(0, rows.length - 1), value + 1));
      return;
    }
    if (current !== undefined && (input === "a" || input === "r")) {
      update(decideSocietyReviewEntry(queue, current.id, input === "a" ? "accepted" : "rejected"));
      return;
    }
    if (input === "A") update(bulkAcceptVerifiedSocietyReviews(queue));
  });

  const pending = rows.filter((entry) => entry.decision === "pending").length;
  return (
    <Box
      borderStyle="round"
      borderColor={theme.glow}
      backgroundColor={theme.panel}
      flexDirection="column"
      paddingX={1}
    >
      <Box>
        <Text color={theme.highlight} bold>
          Review queue
        </Text>
        <Text
          color={theme.muted}
        >{` · ${rows.length} result${rows.length === 1 ? "" : "s"} · ${pending} pending`}</Text>
      </Box>
      {rows.length === 0 ? (
        <Text color={theme.muted}>No member results need review.</Text>
      ) : (
        rows.map((entry, index) => (
          <Box key={entry.id} flexDirection="column" marginTop={index === 0 ? 1 : 0}>
            <Text
              color={index === selected ? theme.accentBright : theme.text}
              bold={index === selected}
            >
              {`${index === selected ? "▸" : " "} ${decisionGlyph(entry)} ${entry.memberId} · `}
              <Text color={verdictColor(theme, entry.verdict)}>{entry.verdict}</Text>
              {` · ${entry.subtaskId} · ${diffWords(entry)}`}
            </Text>
            <Text color={theme.muted}>{`    ${entry.rollup}`}</Text>
          </Box>
        ))
      )}
      <Text color={theme.dim}>
        {"↑/↓ select · a accept · r reject · A accept verified · q close"}
      </Text>
    </Box>
  );
}
