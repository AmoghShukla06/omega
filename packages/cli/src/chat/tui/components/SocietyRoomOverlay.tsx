import { useEffect, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { WithTheme } from "../types.js";
import { parseMouseEvent } from "../mouse.js";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";
import {
  watchMembers,
  watchRunningCount,
  type SocietyWatchLedger,
  type SocietyWatchMember,
} from "../society-watch-ledger.js";

export interface SocietyRoomOverlayProps extends WithTheme {
  readonly ledger: SocietyWatchLedger;
  readonly startedAt?: number;
  readonly sessionCostUsd?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly pendingApprovals: number;
  readonly addressee?: string;
  readonly motion?: MotionLevel;
  readonly onClose: () => void;
  /** Address the selected member, or clear the address with undefined. */
  readonly onAddress: (target?: string) => void;
}

function statusGlyph(member: SocietyWatchMember): string {
  return member.status === "ok" ? "✓" : member.status === "failed" ? "✗" : "◐";
}

function statusColor(theme: WithTheme["theme"], member: SocietyWatchMember): string {
  return member.status === "ok"
    ? theme.success
    : member.status === "failed"
      ? theme.danger
      : theme.accent;
}

function memberElapsedMs(member: SocietyWatchMember, now: number): number | undefined {
  if (member.startedAt === undefined) return undefined;
  const end = member.status === "running" ? now : (member.endedAt ?? now);
  return Math.max(0, end - member.startedAt);
}

function spendLabel(costUsd: number | undefined): string {
  return costUsd === undefined ? "n/a" : `$${costUsd.toFixed(4)}`;
}

function memberDetail(member: SocietyWatchMember): string {
  const line = member.lines.at(-1);
  if (line === undefined || line.kind === "delegated") return member.subtask;
  return line.text;
}

export function SocietyRoomOverlay({
  theme,
  ledger,
  startedAt,
  sessionCostUsd,
  inputTokens,
  outputTokens,
  pendingApprovals,
  addressee,
  motion = DEFAULT_MOTION_LEVEL,
  onClose,
  onAddress,
}: SocietyRoomOverlayProps) {
  const members = watchMembers(ledger);
  const working = watchRunningCount(ledger);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const active = working > 0;
  useEffect(
    () =>
      subscribeMotion({ level: motion, baseMs: 1000, active, onTick: () => setNow(Date.now()) }),
    [motion, active],
  );

  const selected = members.length > 0 ? Math.min(selectedIndex, members.length - 1) : 0;
  const selectRelative = (delta: number): void => {
    if (members.length === 0) return;
    setSelectedIndex((index) => Math.max(0, Math.min(members.length - 1, index + delta)));
  };
  const addressSelected = (): void => {
    const member = members[selected];
    if (member === undefined) return;
    onAddress(member.label);
    onClose();
  };

  useInput((ch, key) => {
    const mouse = parseMouseEvent(ch);
    if (mouse !== undefined) {
      if (mouse.kind === "wheel-up") selectRelative(-1);
      else if (mouse.kind === "wheel-down") selectRelative(1);
      return;
    }
    if (key.escape || ch === "q" || (key.ctrl && ch === "c")) {
      onClose();
      return;
    }
    if (key.ctrl || key.meta) return;
    if (ch === "j" || key.downArrow) {
      selectRelative(1);
      return;
    }
    if (ch === "k" || key.upArrow) {
      selectRelative(-1);
      return;
    }
    if (key.return || key.rightArrow) {
      addressSelected();
      return;
    }
    if (ch === "r") {
      onAddress(undefined);
      onClose();
    }
  });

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
          {"◈ agent room"}
        </Text>
        <Text
          color={theme.muted}
        >{`   ${members.length} member${members.length === 1 ? "" : "s"} · `}</Text>
        <Text color={working > 0 ? theme.accent : theme.success}>
          {working > 0 ? `${working} working` : "settled"}
        </Text>
      </Box>
      <Box flexDirection="column" marginTop={1}>
        <Text
          color={theme.dim}
        >{`session spend ${spendLabel(sessionCostUsd)} · tokens ${(inputTokens ?? 0) + (outputTokens ?? 0)}`}</Text>
        <Text
          color={pendingApprovals > 0 ? theme.warn : theme.dim}
        >{`approvals ${pendingApprovals}`}</Text>
        <Text color={theme.dim}>
          {addressee === undefined ? "addressing the whole society" : `talking to ${addressee}`}
        </Text>
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {members.length === 0 ? (
          <Text color={theme.muted}>
            {"No live room members yet. Start a society turn with /society-mode on."}
          </Text>
        ) : (
          members.map((member, index) => {
            const elapsed = memberElapsedMs(member, now);
            return (
              <Box key={member.id}>
                <Text color={index === selected ? theme.accentBright : theme.dim}>
                  {index === selected ? "▸ " : "  "}
                </Text>
                <Text color={statusColor(theme, member)}>{`${statusGlyph(member)} `}</Text>
                <Text
                  color={index === selected ? theme.accentBright : theme.text}
                  bold={index === selected}
                >
                  {member.label}
                </Text>
                <Text color={theme.dim}>{` · ${member.status}`}</Text>
                {elapsed !== undefined ? (
                  <Text color={theme.dim}>{` · ${Math.round(elapsed / 1000)}s`}</Text>
                ) : null}
                <Text color={theme.muted} wrap="truncate-end">{`  ${memberDetail(member)}`}</Text>
                {member.toolCount > 0 ? (
                  <Text color={theme.dim}>{`  · ${member.toolCount} tools`}</Text>
                ) : null}
              </Box>
            );
          })
        )}
      </Box>
      <Box marginTop={1}>
        <Text color={theme.dim}>{"↑/↓ select · enter talk to member · r everyone · q close"}</Text>
      </Box>
      {startedAt === undefined ? null : (
        <Text color={theme.dim}>{`room started ${new Date(startedAt).toISOString()}`}</Text>
      )}
    </Box>
  );
}

export { spendLabel };
