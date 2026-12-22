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
import { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { WithTheme } from "../types.js";
import type { SocietyStatus } from "../../../society/contract.js";
import type {
  SocietyBoardApprovalGroup,
  SocietyBoardModel,
  SocietyBoardGroupBy,
  SocietyBoardMember,
  SocietyBoardRollup,
} from "@omega/studio-protocol";
import type { TuiSocietyControl } from "../society-control.js";
import { parseMouseEvent } from "../mouse.js";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";
import { fmtDuration } from "./SocietyActivityPanel.js";
import {
  EMPTY_WATCH_LEDGER,
  watchMembers,
  watchRunningCount,
  type SocietyWatchLedger,
  type SocietyWatchLine,
  type SocietyWatchMember,
} from "../society-watch-ledger.js";

/** Lines shown per member when it is NOT the expanded selection (recent tail); Enter expands to all. */
const COLLAPSED_LINES = 3;

export interface SocietyWatchOverlayProps extends WithTheme {
  /** Legacy tree ledger. The board model is preferred for Society Watch v2. */
  readonly ledger?: SocietyWatchLedger;
  /** Incremental board model fed by the canonical society stream. */
  readonly board?: SocietyBoardModel;
  /** Maximum member/team rows painted in one frame. */
  readonly viewportRows?: number;
  /** Live in-process control seam; control events return through the canonical board stream. */
  readonly control?: TuiSocietyControl;
  /** W2-12 — motion level; `off` freezes the live per-member elapsed clock. Default: full. */
  readonly motion?: MotionLevel;
  /** Pending approvals are collapsed here as one row per fingerprint, not one row per member. */
  readonly approvalGroups?: readonly SocietyBoardApprovalGroup[];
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
function SocietyWatchLedgerOverlay({ theme, ledger = EMPTY_WATCH_LEDGER, motion = DEFAULT_MOTION_LEVEL, approvalGroups = [], onClose }: SocietyWatchOverlayProps) {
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
      {approvalGroups.length > 0 ? (
        <Box flexDirection="column" marginTop={1}>
          <Text color={theme.highlight} bold>{`⚑ needs you · ${approvalGroups.length} approval group${approvalGroups.length === 1 ? "" : "s"}`}</Text>
          {approvalGroups.map((group) => (
            <Text key={group.fingerprint} color={theme.text} wrap="truncate-end">
              {`  ${group.tool} · ${group.risk} risk · ${group.count} waiting`}
            </Text>
          ))}
        </Box>
      ) : null}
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

type BoardDisplayRow =
  | { readonly kind: "member"; readonly key: string; readonly member: SocietyBoardMember }
  | { readonly kind: "team"; readonly key: string; readonly group: string; readonly rollup: SocietyBoardRollup; readonly expanded: boolean };

const BOARD_GROUPS: readonly SocietyBoardGroupBy[] = ["node", "status", "role"];

function boardGroupKey(member: SocietyBoardMember, groupBy: SocietyBoardGroupBy): string {
  if (groupBy === "node") return member.nodeId;
  if (groupBy === "role") return member.role ?? "unassigned";
  return member.status;
}

function boardGroupLabel(group: string, groupBy: SocietyBoardGroupBy): string {
  return groupBy === "node" ? `team ${group}` : `${groupBy} ${group}`;
}

function statusLabel(status: SocietyBoardMember["status"]): string {
  switch (status) {
    case "paused": return "pauses at next task";
    case "stopping": return "stopping…";
    case "stopped": return "stopped";
    case "abandoned": return "abandoned";
    case "awaiting_approval": return "awaiting approval";
    case "over_budget": return "over budget";
    case "stalled": return "stalled";
    case "ok": return "done";
    case "failed": return "failed";
    default: return "running";
  }
}

function boardStatusGlyph(status: SocietyBoardMember["status"]): string {
  if (status === "ok") return "✓";
  if (status === "failed" || status === "abandoned") return "✗";
  if (status === "paused") return "Ⅱ";
  if (status === "stopping") return "…";
  return "◐";
}

function boardDisplayRows(
  view: ReturnType<SocietyBoardModel["view"]>,
  expandedGroups: ReadonlySet<string>,
): readonly BoardDisplayRow[] {
  const rollupSource = view.groupBy === "node" ? view.rollups.byNode : view.groupBy === "role" ? view.rollups.byRole : view.rollups.byStatus;
  const rollups = new Map(rollupSource.map((rollup) => [rollup.key, rollup]));
  const rows: BoardDisplayRow[] = [];
  const seenGroups = new Set<string>();
  for (const member of view.rows) {
    const group = boardGroupKey(member, view.groupBy);
    const needsYou = member.needsYouReasons.length > 0;
    if (needsYou || expandedGroups.has(group) || view.groupBy !== "node") {
      rows.push({ kind: "member", key: `member:${member.id}`, member });
      continue;
    }
    if (seenGroups.has(group)) continue;
    seenGroups.add(group);
    const rollup = rollups.get(group) ?? { key: group, total: 1, statuses: { [member.status]: 1 } };
    rows.push({ kind: "team", key: `team:${view.groupBy}:${group}`, group, rollup, expanded: false });
  }
  return rows;
}

function boardSpend(value: number): string {
  return `$${value.toFixed(2)}`;
}

function BoardMemberRow({ theme, member, selected, expanded }: WithTheme & {
  readonly member: SocietyBoardMember;
  readonly selected: boolean;
  readonly expanded: boolean;
}) {
  const lines = expanded ? member.lines : member.lines.filter((line) => line.kind === "control").slice(-1);
  return (
    <Box flexDirection="column">
      <Box>
        <Text color={selected ? theme.accentBright : theme.dim}>{selected ? "▸ " : "  "}</Text>
        <Text color={member.status === "failed" || member.status === "abandoned" ? theme.danger : member.status === "ok" ? theme.success : theme.accent}>
          {`${boardStatusGlyph(member.status)} `}
        </Text>
        <Text color={selected ? theme.accentBright : theme.text} bold={selected} wrap="truncate-end">
          {`${member.role ?? member.nodeId} · ${member.task ?? member.id}`}
        </Text>
        <Text color={theme.dim}>{` · ${statusLabel(member.status)} · ${boardSpend(member.spend.usd)}`}</Text>
      </Box>
      {member.needsYouReasons.length > 0 ? <Text color={theme.warn}>{`    ⚑ ${member.needsYouReasons.join(", ")}`}</Text> : null}
      {lines.map((line, index) => <Text key={`${member.id}-${index}`} color={line.kind === "control" ? theme.accent : theme.dim} wrap="truncate-end">{`    · ${line.text}`}</Text>)}
    </Box>
  );
}

function BoardTeamRow({ theme, group, rollup, selected, expanded }: WithTheme & {
  readonly group: string;
  readonly rollup: SocietyBoardRollup;
  readonly selected: boolean;
  readonly expanded: boolean;
}) {
  const running = rollup.statuses.running ?? 0;
  return (
    <Text color={selected ? theme.accentBright : theme.text} bold={selected}>
      {`${selected ? "▸ " : "  "}${expanded ? "▾" : "▸"} ${group} · ${rollup.total} member${rollup.total === 1 ? "" : "s"}${running > 0 ? ` · ${running} running` : ""}`}
    </Text>
  );
}

/** Approval groups painted at once; the rest are counted. */
const APPROVAL_GROUP_ROWS = 5;
const NO_CONTROLS = "controls are not available for this run";

interface BoardTarget { readonly taskId: string; readonly label: string }

function boardTargetOf(member: SocietyBoardMember): BoardTarget {
  return { taskId: member.taskId ?? member.id, label: member.task ?? member.id };
}

function BoardSocietyWatchOverlay({ theme, board, viewportRows = 24, control, approvalGroups, onClose }: SocietyWatchOverlayProps & { readonly board: SocietyBoardModel }) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [groupBy, setGroupBy] = useState<SocietyBoardGroupBy>("node");
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(new Set());
  const [expandedMember, setExpandedMember] = useState<string | undefined>();
  const [filter, setFilter] = useState("");
  const [inputMode, setInputMode] = useState<"filter" | "steer" | undefined>();
  const inputModeRef = useRef<"filter" | "steer" | undefined>(undefined);
  const [inputText, setInputText] = useState("");
  const inputTextRef = useRef("");
  const [confirmStop, setConfirmStop] = useState<BoardTarget | undefined>();
  const confirmStopRef = useRef<BoardTarget | undefined>(undefined);
  // The member a steer goes to is fixed when `s` is pressed, so a reorder before Enter cannot redirect it.
  const [steerTarget, setSteerTarget] = useState<BoardTarget | undefined>();
  const steerTargetRef = useRef<BoardTarget | undefined>(undefined);
  const [, setHeld] = useState(false);
  const heldRef = useRef(false);
  const [notice, setNotice] = useState<string | undefined>();
  const view = board.view({
    ...(filter.length > 0 ? { filter } : {}),
    groupBy,
    needsYouFirst: true,
    rows: Math.max(1, Math.floor(viewportRows)),
  });
  const displayRows = useMemo(() => boardDisplayRows(view, expandedGroups), [view, expandedGroups]);
  // The input handler reads the selection of the latest render through a ref: keys can arrive before ink re-binds it.
  const selectionRef = useRef<{ readonly selected: BoardDisplayRow | undefined }>({ selected: undefined });
  selectionRef.current = { selected: displayRows.length === 0 ? undefined : displayRows[Math.min(selectedIndex, displayRows.length - 1)] };
  const memberCount = view.totals.members;
  const running = view.rollups.byStatus.find((rollup) => rollup.key === "running")?.total ?? 0;
  const cap = view.totals.spendCapUsd;
  const groups = approvalGroups ?? view.approvalGroups;

  useInput((ch, key) => {
    const { selected } = selectionRef.current;
    // Control keys act only on a selected member row, never on a member of another team.
    const selectedMember = selected?.kind === "member" ? selected.member : undefined;
    const selectedTaskId = selectedMember === undefined ? undefined : boardTargetOf(selectedMember).taskId;
    const activeInputMode = inputModeRef.current;
    if (activeInputMode !== undefined) {
      if (key.escape) {
        steerTargetRef.current = undefined;
        setSteerTarget(undefined);
        inputModeRef.current = undefined;
        inputTextRef.current = "";
        setInputMode(undefined);
        setInputText("");
        return;
      }
      if (key.return || ch === "\r" || ch === "\n") {
        const text = inputTextRef.current.trim();
        const target = steerTargetRef.current;
        if (activeInputMode === "filter") setFilter(text);
        else if (target !== undefined && text.length > 0) {
          if (control === undefined) setNotice(NO_CONTROLS);
          else {
            setNotice(`steer queued for ${target.label}`);
            void Promise.resolve(control.steer(target.taskId, text)).then((outcome) => {
              const status = typeof outcome === "object" && outcome !== null && Object.hasOwn(outcome, "status")
                ? (outcome as { readonly status?: unknown }).status : undefined;
              if (status === "delivered") setNotice(`steer delivered to ${target.label}`);
              else if (status === "queued") setNotice(`steer queued for ${target.label}; it reaches the member's next input`);
              else if (status === "not_delivered") setNotice(`${target.label} finished before reading the steer; it was not delivered`);
              else if (status === "not_running") setNotice(`${target.label} is not running; the steer was not delivered`);
              else if (status === "unavailable") setNotice(NO_CONTROLS);
              else setNotice(`the steer for ${target.label} was not delivered`);
            }, () => setNotice(`the steer for ${target.label} failed`));
          }
        }
        steerTargetRef.current = undefined;
        setSteerTarget(undefined);
        inputModeRef.current = undefined;
        inputTextRef.current = "";
        setInputMode(undefined);
        setInputText("");
        return;
      }
      if (key.backspace || key.delete) {
        inputTextRef.current = inputTextRef.current.slice(0, -1);
        setInputText(inputTextRef.current);
        return;
      }
      if (!key.ctrl && !key.meta && ch.length > 0 && ch.charCodeAt(0) >= 32) {
        inputTextRef.current += ch;
        setInputText(inputTextRef.current);
      }
      return;
    }
    const pendingStop = confirmStopRef.current;
    if (pendingStop !== undefined) {
      if (ch.toLowerCase() === "y") {
        setNotice(control?.stop(pendingStop.taskId) === false || control === undefined ? NO_CONTROLS : `stopping ${pendingStop.label}…`);
        confirmStopRef.current = undefined;
        setConfirmStop(undefined);
      } else if (ch.toLowerCase() === "n" || key.escape) {
        confirmStopRef.current = undefined;
        setConfirmStop(undefined);
      }
      return;
    }
    const mouse = parseMouseEvent(ch);
    if (mouse !== undefined) {
      if (mouse.kind === "wheel-up") setSelectedIndex((index) => Math.max(0, index - 1));
      if (mouse.kind === "wheel-down") setSelectedIndex((index) => Math.min(Math.max(0, displayRows.length - 1), index + 1));
      return;
    }
    if (key.escape || ch === "q" || (key.ctrl && ch === "a")) { onClose(); return; }
    if (key.ctrl || key.meta) return;
    if (ch === "j" || key.downArrow) { setSelectedIndex((index) => Math.min(Math.max(0, displayRows.length - 1), index + 1)); return; }
    if (ch === "k" || key.upArrow) { setSelectedIndex((index) => Math.max(0, index - 1)); return; }
    if (ch === "/") {
      inputModeRef.current = "filter";
      inputTextRef.current = filter;
      setInputMode("filter");
      setInputText(filter);
      return;
    }
    if (ch === "g") { setGroupBy((current) => BOARD_GROUPS[(BOARD_GROUPS.indexOf(current) + 1) % BOARD_GROUPS.length]!); return; }
    if (ch === "H" || ch === "h") {
      const took = control === undefined ? false : heldRef.current ? control.release() : control.hold();
      if (took === false) { setNotice(NO_CONTROLS); return; }
      heldRef.current = !heldRef.current;
      setHeld(heldRef.current);
      setNotice(heldRef.current ? "swarm held: no new work" : "swarm released");
      return;
    }
    if (selected?.kind === "team" && (key.return || key.rightArrow)) {
      setExpandedGroups((groups) => {
        const next = new Set(groups);
        if (next.has(selected.group)) next.delete(selected.group); else next.add(selected.group);
        return next;
      });
      return;
    }
    if (selectedMember === undefined || selectedTaskId === undefined) {
      if (selected?.kind === "team" && ch.length === 1 && "pxsar".includes(ch)) setNotice("select a member: press enter to expand the team");
      return;
    }
    if (key.return || key.rightArrow) { setExpandedMember((id) => id === selectedTaskId ? undefined : selectedTaskId); return; }
    if (key.leftArrow) { setExpandedMember(undefined); return; }
    const target = boardTargetOf(selectedMember);
    if ((ch === "p" || ch === "x" || ch === "s") && control === undefined) { setNotice(NO_CONTROLS); return; }
    // The controls take the member's task id, which its own task events carry once the task starts.
    if ((ch === "p" || ch === "x" || ch === "s") && selectedMember.taskId === null) {
      setNotice(`${target.label} has not started a task yet`);
      return;
    }
    if (ch === "p") {
      const resuming = selectedMember.status === "paused";
      const took = resuming ? control?.resume(target.taskId) : control?.pause(target.taskId);
      setNotice(took === false ? NO_CONTROLS : resuming ? `resume queued for ${target.label}` : `${target.label} pauses at its next task`);
      return;
    }
    if (ch === "x") {
      confirmStopRef.current = target;
      setConfirmStop(target);
      return;
    }
    if (ch === "s") {
      steerTargetRef.current = target;
      setSteerTarget(target);
      inputModeRef.current = "steer";
      inputTextRef.current = "";
      setInputMode("steer");
      setInputText("");
      return;
    }
    if (ch === "a") {
      if (control?.approve === undefined) setNotice("approval controls are not available for this run");
      else { control.approve(selectedTaskId); setNotice("approval sent"); }
      return;
    }
    if (ch === "r") {
      if (control?.reject === undefined) setNotice("approval controls are not available for this run");
      else { control.reject(selectedTaskId); setNotice("rejection sent"); }
      return;
    }
    if (ch === "R") {
      if (control?.retry === undefined) { setNotice(NO_CONTROLS); return; }
      setNotice(`retry requested for ${target.label}`);
      void control.retry(target.taskId).then(
        (status) => setNotice(status === "delivered" ? `${target.label} is queued to run again` : `retry needs a remote swarm run; ${target.label} was not retried`),
        () => setNotice(`retry for ${target.label} failed`),
      );
    }
  });

  const header = `${running} running · ${view.totals.done} done · ${view.totals.failed} failed · ⚑ ${view.needsYou.length} need you · ${boardSpend(view.totals.usd)}/${cap === null ? "—" : boardSpend(cap)} · ${fmtDuration(view.totals.elapsedMs)}`;
  return (
    <Box borderStyle="round" borderColor={theme.glow} backgroundColor={theme.panel} flexDirection="column" paddingX={1}>
      <Text color={theme.highlight} bold>{"⧉ society board"}</Text>
      <Text color={theme.muted}>{header}</Text>
      {filter.length > 0 ? <Text color={theme.accent}>{`filter: ${filter}`}</Text> : null}
      {inputMode !== undefined ? <Text color={theme.accentBright} wrap="truncate-end">{`${inputMode === "filter" ? "filter" : `steer ${steerTarget?.label ?? ""}`}: ${inputText}▌`}</Text> : null}
      {confirmStop !== undefined ? <Text color={theme.warn} wrap="truncate-end">{`stop ${confirmStop.label}? y/n`}</Text> : null}
      {notice !== undefined ? <Text color={theme.muted}>{notice}</Text> : null}
      {view.needsYou.length > 0 ? <Text color={theme.warn}>{`⚑ Needs-you · ${view.needsYou.length}`}</Text> : null}
      {groups.slice(0, APPROVAL_GROUP_ROWS).map((group) => (
        <Text key={group.fingerprint} color={theme.text} wrap="truncate-end">{`  ${group.tool} · ${group.risk} risk · ${group.count} waiting`}</Text>
      ))}
      {groups.length > APPROVAL_GROUP_ROWS ? <Text color={theme.dim}>{`  +${groups.length - APPROVAL_GROUP_ROWS} more approval groups`}</Text> : null}
      <Box flexDirection="column" marginTop={1}>
        {memberCount === 0 ? <Text color={theme.muted}>{"no member activity yet — the society is still forming."}</Text> : displayRows.map((row, index) =>
          row.kind === "team"
            ? <BoardTeamRow key={row.key} theme={theme} group={boardGroupLabel(row.group, groupBy)} rollup={row.rollup} selected={index === selectedIndex} expanded={expandedGroups.has(row.group)} />
            : <BoardMemberRow key={row.key} theme={theme} member={row.member} selected={index === selectedIndex} expanded={expandedMember === (row.member.taskId ?? row.member.id)} />
        )}
      </Box>
      <Text color={theme.dim}>{"↑/↓ select · / filter · g group · enter expand · p pause · x stop · s steer · R retry · H hold · a/r approval · q close"}</Text>
    </Box>
  );
}

/** Society Watch v2. The board model path is incremental and viewport-bounded; the ledger path remains for old callers. */
export function SocietyWatchOverlay(props: SocietyWatchOverlayProps) {
  return props.board !== undefined
    ? <BoardSocietyWatchOverlay {...props} board={props.board} />
    : <SocietyWatchLedgerOverlay {...props} ledger={props.ledger ?? EMPTY_WATCH_LEDGER} />;
}
