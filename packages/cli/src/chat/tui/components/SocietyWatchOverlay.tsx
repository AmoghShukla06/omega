/**
 * CALM-B — the ⌃A "Society Watch" drill-in. The always-on society view is now one calm line
 * (SocietySummaryLine); this overlay is the ONE place the per-member detail lives, opened on demand.
 *
 * Overlay grammar mirrors the transcript pager / session picker verbatim: a bordered card, a single
 * `useInput` owner, `↑↓/jk` to select a member, Enter/→ to expand the selected member to its FULL
 * ledger, `q`/Esc/⌃A to close, mouse-wheel parity for selection. Each member is a section — glyph +
 * status · "member i/N" · subtask · elapsed — with its recent activity underneath: `← delegated`
 * (SW-3 start), `⎿ <tool>` per member tool call (SW-1), the narration deltas, and `→ joined` (SW-3
 * end) carrying the member's final line verbatim. Everything comes from the pure
 * {@link SocietyWatchLedger}; this is a thin Ink shell.
 */
import { useEffect, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { WithTheme } from "../types.js";
import type { SocietyStatus } from "../../../society/contract.js";
import { parseMouseEvent } from "../mouse.js";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";
import { fmtDuration } from "./SocietyActivityPanel.js";
import {
  watchMembers,
  watchRunningCount,
  type SocietyWatchLedger,
  type SocietyWatchLine,
  type SocietyWatchMember,
} from "../society-watch-ledger.js";

/** Lines shown per member when it is NOT the expanded selection (recent tail); Enter expands to all. */
const COLLAPSED_LINES = 3;

export interface SocietyWatchOverlayProps extends WithTheme {
  readonly ledger: SocietyWatchLedger;
  /** W2-12 — motion level; `off` freezes the live per-member elapsed clock. Default: full. */
  readonly motion?: MotionLevel;
  readonly onClose: () => void;
}

function statusGlyph(status: SocietyStatus): string {
  return status === "ok" ? "✓" : status === "failed" ? "✗" : "◐";
}
function statusColor(theme: WithTheme["theme"], status: SocietyStatus): string {
  return status === "ok" ? theme.success : status === "failed" ? theme.danger : theme.accent;
}

/** Live per-member elapsed: running → now−start; settled → end−start. Undefined when unstamped. */
export function memberElapsedMs(member: SocietyWatchMember, now: number): number | undefined {
  if (member.startedAt === undefined) return undefined;
  const end = member.status === "running" ? now : (member.endedAt ?? now);
  return Math.max(0, end - member.startedAt);
}

/** The tail of a member's lines to show when collapsed (keeps the delegated head if it fits). */
export function collapsedLines(lines: readonly SocietyWatchLine[]): readonly SocietyWatchLine[] {
  if (lines.length <= COLLAPSED_LINES) return lines;
  const head = lines[0];
  const tail = lines.slice(lines.length - (COLLAPSED_LINES - 1));
  return head !== undefined && head.kind === "delegated" ? [head, ...tail] : lines.slice(lines.length - COLLAPSED_LINES);
}

function LineRow({ theme, line }: WithTheme & { readonly line: SocietyWatchLine }) {
  switch (line.kind) {
    case "delegated":
      return <Text color={theme.dim} wrap="truncate-end">{`      ← delegated: ${line.text}`}</Text>;
    case "tool":
      return <Text color={line.ok === false ? theme.danger : theme.dim} wrap="truncate-end">{`      ⎿ ${line.text}`}</Text>;
    case "joined":
      return (
        <Text color={line.ok === false ? theme.danger : theme.muted} wrap="truncate-end">
          {`      ${line.ok === false ? "→ failed" : "→ joined"}${line.text.length > 0 ? ` — ${line.text}` : ""}`}
        </Text>
      );
    default:
      return <Text color={theme.dim} wrap="truncate-end">{`        ${line.text}`}</Text>;
  }
}

function MemberSection({ theme, member, index, total, selected, expanded, now }: WithTheme & {
  readonly member: SocietyWatchMember;
  readonly index: number;
  readonly total: number;
  readonly selected: boolean;
  readonly expanded: boolean;
  readonly now: number;
}) {
  const elapsed = memberElapsedMs(member, now);
  const lines = selected && expanded ? member.lines : collapsedLines(member.lines);
  const hiddenAbove = member.lines.length - lines.length;
  return (
    <Box flexDirection="column" marginTop={index === 0 ? 0 : 1}>
      {/* Only the subtask may shrink (and truncate). The label and the clock are fixed: squeezed, they
          wrapped to "member" / "1/1" and "·" / "0:03" on a long delegated task. */}
      <Box>
        <Box flexShrink={0}>
          <Text color={selected ? theme.accentBright : theme.dim}>{selected ? "▸ " : "  "}</Text>
          <Text color={statusColor(theme, member.status)} bold={member.status === "running"}>{`${statusGlyph(member.status)} `}</Text>
          <Text color={selected ? theme.accentBright : theme.text} bold={selected}>{`member ${index + 1}/${total}`}</Text>
        </Box>
        <Box flexShrink={1}>
          <Text color={theme.muted} wrap="truncate-end">{`  ${member.subtask}`}</Text>
        </Box>
        {elapsed !== undefined ? (
          <Box flexShrink={0}>
            <Text color={theme.dim}>{`  ·  ${fmtDuration(elapsed)}`}</Text>
          </Box>
        ) : null}
      </Box>
      {hiddenAbove > 0 ? (
        <Text color={theme.dim}>{`      ⋯ ${hiddenAbove} earlier — enter expands`}</Text>
      ) : null}
      {lines.map((line, i) => <LineRow key={`${member.id}-${hiddenAbove + i}`} theme={theme} line={line} />)}
    </Box>
  );
}

/**
 * The Society Watch overlay. Thin shell over the pure ledger: it owns only the selection + expand view
 * state and the dismiss/nav keys while mounted (App stands its global handler down, same as every
 * overlay). Live elapsed clocks tick through motion.ts.
 */
export function SocietyWatchOverlay({ theme, ledger, motion = DEFAULT_MOTION_LEVEL, onClose }: SocietyWatchOverlayProps) {
  const members = watchMembers(ledger);
  const total = members.length;
  const working = watchRunningCount(ledger);
  const [sel, setSel] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const active = working > 0;
  useEffect(
    () => subscribeMotion({ level: motion, baseMs: 1000, active, onTick: () => setNow(Date.now()) }),
    [motion, active],
  );

  const selected = total > 0 ? Math.min(sel, total - 1) : 0;

  useInput((ch, key) => {
    // Mouse wheel moves the selection (arrow-key parity); handled first so the raw SGR never leaks.
    const mouse = parseMouseEvent(ch);
    if (mouse !== undefined) {
      if (mouse.kind === "wheel-up") { setSel((s) => Math.max(0, s - 1)); setExpanded(false); }
      else if (mouse.kind === "wheel-down") { setSel((s) => Math.min(Math.max(0, total - 1), s + 1)); setExpanded(false); }
      return;
    }
    if (key.escape || ch === "q" || (key.ctrl && (ch === "a" || ch === "c"))) { onClose(); return; }
    if (key.ctrl || key.meta) { return; } // no other chord is a watch key (Ctrl-K is not `k`)
    if (ch === "j" || key.downArrow) { setSel((s) => Math.min(Math.max(0, total - 1), s + 1)); setExpanded(false); return; }
    if (ch === "k" || key.upArrow) { setSel((s) => Math.max(0, s - 1)); setExpanded(false); return; }
    if (key.return || key.rightArrow) { setExpanded((e) => !e); return; }
    if (key.leftArrow) { setExpanded(false); return; }
  });

  return (
    <Box borderStyle="round" borderColor={theme.glow} backgroundColor={theme.panel} flexDirection="column" paddingX={1}>
      <Box>
        <Text color={theme.highlight} bold>{"⧉ society"}</Text>
        <Text color={theme.muted}>{`   ${total} member${total === 1 ? "" : "s"} · `}</Text>
        {/* "all joined" is a claim about members; with none in the ledger yet it contradicted "0 members". */}
        <Text color={working > 0 || total === 0 ? theme.accent : theme.success}>{working > 0 ? `${working} working` : total === 0 ? "forming" : "all joined"}</Text>
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {total === 0 ? (
          <Text color={theme.muted}>{"no member activity yet — the society is still forming."}</Text>
        ) : (
          members.map((member, i) => (
            <MemberSection
              key={member.id}
              theme={theme}
              member={member}
              index={i}
              total={total}
              selected={i === selected}
              expanded={expanded}
              now={now}
            />
          ))
        )}
      </Box>
      <Box marginTop={1}>
        <Text color={theme.dim}>{"↑/↓ select · enter/→ expand · q/esc/⌃A close"}</Text>
      </Box>
    </Box>
  );
}
