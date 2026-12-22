/**
 * SocietyActivityPanel (RAPID-R3) — the unified live multi-agent view. Replaces the old split of a separate
 * `◇ plan` decomposition panel + a flat `⧉ society` board (which collapsed all finished work into a bare
 * "✓ N done", hiding the very process the owner wants to watch). Inspired by the way the best agent CLIs show
 * sub-agent work: ONE hierarchical tree — goal → teams → the agents inside each — where every agent stays
 * visible as its own row with its LIVE activity while running and its RESULT SUMMARY once done. The hierarchy is
 * drawn with tree rails so it reads as "this team is doing these things", not a wall of numbers.
 *
 * PURE CONSUMER + zero-engine-import boundary (same as the panels it replaces): its only inputs are a folded
 * `SocietyTree` + the theme + the shared spinner frames. Every field it renders is backed by an event the live
 * adapter actually emits (`plan` → titles, `agent.start` → label/task, `agent.delta` → activity,
 * `agent.end` → summary, `agent.tool` → the per-member `⎿ <tool>` badge). The tool badge is guarded on
 * `toolCount > 0`: when a member surfaces tool calls it shows the tool NAME + count (older trees with no
 * `lastTool` fall back to the bare `⎿ N`), and a failed call is flagged in the danger color.
 */
import { useEffect, useState } from "react";
import { Box, Text } from "ink";
import type { WithTheme } from "../types.js";
import { TUI_SPINNER_FRAMES } from "../theme.js";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";
import { childStatusLabel, isChildStatusActive } from "../../child-status.js";
import type { SocietyStatus, SocietyTree, SocietyTreeAgent, SocietyTreeNode } from "../../../society/contract.js";

/** Cap on FINISHED agents shown per team — running/failed are always shown; extra done collapse to "+K more". */
const DONE_CAP = 4;
/** Label column is padded so activity text aligns into a readable column (table-like), but never runs wide. */
const MAX_LABEL = 16;
/** Tool name in the per-member `⎿` badge is truncated so a long tool id can never push the row wide. */
const MAX_TOOL = 18;
/** How many of the recent member→member mesh messages the live panel shows (the newest cooperation). */
const MESH_SHOWN = 3;
/** Mesh message content is truncated so a chatty peer DM can never push the row wide. */
const MAX_MESH_CONTENT = 46;

/**
 * The trailing per-member tool badge: `⎿ <tool> ·N` naming WHAT the member is doing, or the bare `⎿ N` fallback
 * for older trees that carry a count but no `lastTool`. Pure string so it stays deterministic under test.
 */
export function toolBadge(agent: SocietyTreeAgent): string {
  if (agent.toolCount <= 0) return "";
  if (agent.lastTool === undefined || agent.lastTool.length === 0) return `  ⎿ ${agent.toolCount}`;
  const name = agent.lastTool.length > MAX_TOOL ? `${agent.lastTool.slice(0, MAX_TOOL - 1)}…` : agent.lastTool;
  return `  ⎿ ${name} ·${agent.toolCount}`;
}

export interface SocietyCounts {
  readonly total: number;
  readonly running: number;
  readonly done: number;
  readonly failed: number;
}

interface SocietyLifecycleCounts extends SocietyCounts {
  readonly waiting: number;
  readonly retrying: number;
  readonly timedOut: number;
  readonly failedEarly: number;
}

/** Tally every agent across the whole tree (depth → counts, for the calm one-line header). */
export function societyCounts(tree: SocietyTree): SocietyCounts {
  const counts = societyLifecycleCounts(tree);
  return { total: counts.total, running: counts.running, done: counts.done, failed: counts.failed };
}

function societyLifecycleCounts(tree: SocietyTree): SocietyLifecycleCounts {
  let total = 0, running = 0, waiting = 0, retrying = 0, timedOut = 0, failedEarly = 0, done = 0, failed = 0;
  for (const node of tree.nodes.values()) {
    for (const a of node.agents) {
      total += 1;
      if (a.status === "running") running += 1;
      else if (a.status === "waiting_for_input") waiting += 1;
      else if (a.status === "retrying") retrying += 1;
      else if (a.status === "timed_out") timedOut += 1;
      else if (a.status === "failed_early") failedEarly += 1;
      else if (a.status === "failed") failed += 1;
      else done += 1;
    }
  }
  return { total, running, waiting, retrying, timedOut, failedEarly, done, failed };
}

/**
 * What to actually show for one team: failed agents (always — a failure must never be hidden), the running
 * frontier, and up to DONE_CAP finished, then "+K more".
 *
 * The optional budgets are mutable cursors threaded across the tree in render order, so a viewport-sized panel
 * keeps actionable failures and the top-of-tree frontier visible while later rows collapse first.
 */
export function partitionAgents(
  agents: readonly SocietyTreeAgent[],
  runningBudget?: { remaining: number },
  rowBudget?: { remaining: number },
): { readonly visible: readonly SocietyTreeAgent[]; readonly hiddenDone: number; readonly hiddenRunning: number; readonly hiddenFailed: number } {
  const running = agents.filter((a) => isChildStatusActive(a.status));
  const failed = agents.filter((a) => a.status === "failed" || a.status === "timed_out" || a.status === "failed_early");
  const done = agents.filter((a) => a.status === "ok");
  let shownRunning = running;
  let hiddenRunning = 0;
  let shownFailed = failed;
  let hiddenFailed = 0;
  let shownDone = done.slice(0, DONE_CAP);

  if (rowBudget !== undefined) {
    // Failures are the actionable frontier, so reserve the viewport for them before working or settled rows.
    shownFailed = failed.slice(0, Math.max(0, rowBudget.remaining));
    hiddenFailed = failed.length - shownFailed.length;
    rowBudget.remaining -= shownFailed.length;
    shownRunning = running.slice(0, Math.max(0, rowBudget.remaining));
    hiddenRunning = running.length - shownRunning.length;
    rowBudget.remaining -= shownRunning.length;
    shownDone = done.slice(0, Math.min(DONE_CAP, Math.max(0, rowBudget.remaining)));
    rowBudget.remaining -= shownDone.length;
  } else if (runningBudget !== undefined) {
    const canShow = Math.max(0, runningBudget.remaining);
    shownRunning = running.slice(0, canShow);
    hiddenRunning = running.length - shownRunning.length;
    runningBudget.remaining -= shownRunning.length;
  }
  // Keep source order stable (running/failed/done interleaved as they appear).
  const keep = new Set<SocietyTreeAgent>([...shownRunning, ...shownFailed, ...shownDone]);
  return {
    visible: agents.filter((a) => keep.has(a)),
    hiddenDone: done.length - shownDone.length,
    hiddenRunning,
    hiddenFailed,
  };
}

function statusGlyph(status: SocietyStatus, spinner: string): string {
  switch (status) {
    case "ok": return "✓";
    case "failed":
    case "failed_early": return "✗";
    case "timed_out": return "⌛";
    case "waiting_for_input": return "?";
    case "retrying": return "~";
    default: return spinner;
  }
}
function statusColor(theme: WithTheme["theme"], status: SocietyStatus): string {
  return status === "ok"
    ? theme.success
    : status === "failed" || status === "failed_early" || status === "timed_out"
      ? theme.danger
      : status === "waiting_for_input"
        ? theme.highlight
        : theme.accent;
}

/**
 * Every agent in document order (root agents, then each team's, recursively) → a stable ordinal. The ordinal is the
 * agent's PHASE OFFSET in the "swarm wave": adjacent running agents are one spinner-frame apart, so the live
 * frontier ripples down the tree instead of all blinking in lockstep — motion that *shows* the parallel agents.
 */
export function agentRenderOrder(tree: SocietyTree): ReadonlyMap<string, number> {
  const order = new Map<string, number>();
  let n = 0;
  const visit = (nodeId: string, seen: Set<string>): void => {
    if (seen.has(nodeId)) return;
    seen.add(nodeId);
    const node = tree.nodes.get(nodeId);
    if (node === undefined) return;
    for (const a of node.agents) if (!order.has(a.id)) order.set(a.id, n++);
    for (const c of node.childIds) visit(c, seen);
  };
  if (tree.rootId !== undefined) visit(tree.rootId, new Set<string>());
  return order;
}

/** The phase-offset spinner frame for one agent (the wave); falls back to frame 0 for an unordered id. */
function agentSpinner(cels: readonly string[], frameBase: number, order: ReadonlyMap<string, number>, id: string): string {
  const off = order.get(id) ?? 0;
  return cels[(frameBase + off) % cels.length] ?? "";
}

/** Compact wall-clock duration: `0:42`, `1:12`, `12:30` (mm:ss under an hour; h:mm:ss above). */
export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hh > 0 ? `${hh}:${pad(mm)}:${pad(ss)}` : `${mm}:${pad(ss)}`;
}

/** Live elapsed for one agent: running → now−start; settled → end−start. Undefined when unstamped (graceful). */
export function agentElapsedMs(agent: SocietyTreeAgent, now: number): number | undefined {
  if (agent.startedAt === undefined) return undefined;
  const end = isChildStatusActive(agent.status) ? now : (agent.endedAt ?? now);
  return Math.max(0, end - agent.startedAt);
}

/** The newest activity (running) or final summary (done) for an agent's trailing detail. */
function agentDetail(agent: SocietyTreeAgent): string | undefined {
  return agent.activity !== undefined && agent.activity.length > 0 ? agent.activity : undefined;
}

function pad(label: string, width: number): string {
  if (label.length >= width) return label.slice(0, width);
  return label + " ".repeat(width - label.length);
}

/** Compact token counts keep a live roster readable without hiding the raw magnitude. */
export function formatTokenCount(tokens: number | undefined): string {
  if (tokens === undefined || !Number.isFinite(tokens)) return "—";
  if (Math.abs(tokens) < 1_000) return String(Math.round(tokens));
  if (Math.abs(tokens) < 1_000_000) return `${(tokens / 1_000).toFixed(tokens >= 10_000 ? 0 : 1)}k`;
  return `${(tokens / 1_000_000).toFixed(tokens >= 10_000_000 ? 0 : 1)}m`;
}

export function agentUsageLine(agent: SocietyTreeAgent): string {
  if (agent.inputTokens === undefined && agent.outputTokens === undefined && agent.costUsd === undefined) return "";
  const tokens = `${formatTokenCount(agent.inputTokens)} in/${formatTokenCount(agent.outputTokens)} out`;
  return agent.costUsd === undefined ? `  ${tokens}` : `  ${tokens} · $${agent.costUsd.toFixed(agent.costUsd < 0.01 ? 4 : 2)}`;
}

function AgentRow({ theme, agent, prefix, labelWidth, spinner, now }: WithTheme & {
  readonly agent: SocietyTreeAgent; readonly prefix: string; readonly labelWidth: number; readonly spinner: string; readonly now: number;
}) {
  const detail = agentDetail(agent);
  const dim = agent.status === "ok"; // settled rows recede a touch so the running frontier stays brightest
  const elapsed = agentElapsedMs(agent, now);
  const state = childStatusLabel(agent.status);
  const stateWithReason = agent.reasonCode === undefined ? state : `${state} [${agent.reasonCode}]`;
  // Elapsed sits right after the label (always visible) — a truncating activity after it would otherwise eat it.
  return (
    <Box>
      <Text color={theme.dim}>{prefix}</Text>
      <Text color={statusColor(theme, agent.status)} bold={isChildStatusActive(agent.status)}>{`${statusGlyph(agent.status, spinner)} `}</Text>
      <Text color={dim ? theme.muted : theme.text}>{pad(agent.label, labelWidth)}</Text>
      {agent.model !== undefined ? <Text color={theme.dim}>{`  ${agent.model}`}</Text> : null}
      <Text color={statusColor(theme, agent.status)}>{`  ${stateWithReason}`}</Text>
      {elapsed !== undefined ? <Text color={theme.dim}>{`  ${fmtDuration(elapsed)}`}</Text> : null}
      {agentUsageLine(agent).length > 0 ? <Text color={theme.dim}>{agentUsageLine(agent)}</Text> : null}
      {detail !== undefined ? <Text color={theme.dim} wrap="truncate-end">{`  ${detail}`}</Text> : null}
      {agent.toolCount > 0 ? <Text color={agent.lastToolOk === false ? theme.danger : theme.dim} wrap="truncate-end">{toolBadge(agent)}</Text> : null}
    </Box>
  );
}

/** Render one node (team / subtask): its header line with a tree connector, its agents, then its child nodes. */
function NodeBranch({ theme, tree, nodeId, prefix, isLast, cels, frameBase, order, now, runningBudget, rowBudget }: WithTheme & {
  readonly tree: SocietyTree; readonly nodeId: string; readonly prefix: string; readonly isLast: boolean;
  readonly cels: readonly string[]; readonly frameBase: number; readonly order: ReadonlyMap<string, number>; readonly now: number;
  readonly runningBudget?: { remaining: number } | undefined;
  readonly rowBudget?: { remaining: number } | undefined;
}) {
  const node: SocietyTreeNode | undefined = tree.nodes.get(nodeId);
  if (node === undefined) return null;
  const connector = isLast ? "╰ " : "├ ";
  const childPrefix = prefix + (isLast ? "  " : "│ ");
  const { visible, hiddenDone, hiddenRunning, hiddenFailed } = partitionAgents(node.agents, runningBudget, rowBudget);
  const labelWidth = Math.min(MAX_LABEL, visible.reduce((w, a) => Math.max(w, a.label.length), 0));
  const running = node.agents.some((a) => isChildStatusActive(a.status));
  // The team header pulses on the BASE frame (calm anchor); the agents below it carry the phase-offset wave.
  const teamSpinner = cels[frameBase % cels.length] ?? "";
  return (
    <Box flexDirection="column">
      <Box>
        <Text color={theme.dim}>{`${prefix}${connector}`}</Text>
        <Text color={statusColor(theme, node.status)}>{`${statusGlyph(node.status, teamSpinner)} `}</Text>
        <Text color={running ? theme.text : theme.muted} bold={running}>{node.title}</Text>
        {node.agents.length > 0 ? <Text color={theme.dim}>{`  ${node.agents.length} agent${node.agents.length === 1 ? "" : "s"}`}</Text> : null}
      </Box>
      {visible.map((agent) => (
        <AgentRow key={agent.id} theme={theme} agent={agent} prefix={`${childPrefix}  `} labelWidth={labelWidth} spinner={agentSpinner(cels, frameBase, order, agent.id)} now={now} />
      ))}
      {hiddenFailed > 0 ? (
        <Box><Text color={theme.danger}>{`${childPrefix}  + ${hiddenFailed} failed`}</Text></Box>
      ) : null}
      {hiddenRunning > 0 ? (
        <Box><Text color={theme.accent}>{`${childPrefix}  + ${hiddenRunning} working`}</Text></Box>
      ) : null}
      {hiddenDone > 0 ? (
        <Box><Text color={theme.dim}>{`${childPrefix}  + ${hiddenDone} more done`}</Text></Box>
      ) : null}
      {node.childIds.map((childId, i) => (
        <NodeBranch key={childId} theme={theme} tree={tree} nodeId={childId} prefix={childPrefix} isLast={i === node.childIds.length - 1} cels={cels} frameBase={frameBase} order={order} now={now} runningBudget={runningBudget} rowBudget={rowBudget} />
      ))}
    </Box>
  );
}

/** Reserved lines the panel needs beyond the agent rows: header + goal + mesh section + footer + margins. */
const PANEL_CHROME_ROWS = 10;
export interface SocietyActivityPanelProps extends WithTheme {
  readonly tree: SocietyTree;
  readonly frames?: readonly string[];
  /** W2-12 — motion level; `off` freezes the swarm wave + live clock, `reduced` slows them. Default: full. */
  readonly motion?: MotionLevel;
  /**
   * Terminal row budget. When set and the crew would render taller than the viewport, the running frontier
   * is capped (excess → "+K working") so the panel never pushes the composer off-screen. Absent ⇒ unbounded
   * (every running member shows) — the default the panel tests exercise.
   */
  readonly maxRows?: number;
}

/**
 * The unified live society view. Returns null when there's no decomposition yet (a trivial single-agent turn has
 * nothing to show). The running rows carry a phase-offset "swarm wave" (each agent one spinner-frame behind the
 * one above it) so the live frontier ripples — motion that reads as several agents working in parallel.
 */
export function SocietyActivityPanel({ theme, tree, frames = TUI_SPINNER_FRAMES, motion = DEFAULT_MOTION_LEVEL, maxRows }: SocietyActivityPanelProps) {
  const cels = frames.length > 0 ? frames : TUI_SPINNER_FRAMES;
  const [frame, setFrame] = useState(0); // frame 0 on first synchronous render → deterministic for tests
  // `now` ticks once a second while anything runs, so live elapsed counts up; the first synchronous render reads
  // the wall clock once (a settled tree never animates and never reads it again).
  const [now, setNow] = useState(() => Date.now());
  const counts = societyLifecycleCounts(tree);
  const activeCount = counts.running + counts.waiting + counts.retrying;
  const anyRunning = activeCount > 0;
  // W2-12 — both the swarm-wave spinner and the live clock route through motion.ts: they arm only while
  // agents are running AND motion isn't `off`, so an accessibility profile leaves the tree completely still.
  useEffect(
    () => subscribeMotion({ level: motion, baseMs: 80, active: anyRunning, onTick: () => setFrame((f) => (f + 1) % cels.length) }),
    [motion, anyRunning, cels.length],
  );
  useEffect(
    // The per-agent elapsed timers are information: they keep counting (calmly) at /motion off.
    () => subscribeMotion({ level: motion, baseMs: 1000, active: anyRunning, essential: true, onTick: () => setNow(Date.now()) }),
    [motion, anyRunning],
  );

  if (tree.rootId === undefined || tree.nodes.size === 0) return null;
  const root: SocietyTreeNode | undefined = tree.nodes.get(tree.rootId);
  if (root === undefined) return null;
  const frameBase = frame % cels.length;
  // Document-order ordinal per agent → its phase offset in the swarm wave (adjacent agents 1 frame apart).
  const order = agentRenderOrder(tree);

  // Viewport bound: a large crew must not render taller than the terminal (which would shove the composer
  // off-screen). Failed rows use the same shared cursor as working rows, so a swarm with hundreds of failures
  // gets a "+K failed" line instead of flooding the terminal. Absent ⇒ every member shows (the default in tests).
  const rowBudget = maxRows !== undefined
    ? { remaining: Math.max(0, maxRows - PANEL_CHROME_ROWS) }
    : undefined;

  // Society-total elapsed (from the root `plan` → now while working, else the last agent to finish). Covers
  // the forming/planning time, not just from the first agent start.
  const lastEnd = (() => {
    let max: number | undefined;
    for (const n of tree.nodes.values()) for (const a of n.agents) if (a.endedAt !== undefined) max = Math.max(max ?? 0, a.endedAt);
    return max;
  })();
  const totalElapsed = tree.startedAt !== undefined
    ? Math.max(0, (anyRunning ? now : (lastEnd ?? now)) - tree.startedAt)
    : undefined;

  // Header: the society mark (violet — the distinctive multi-agent mode) + live counts. `working` count only when
  // something is actually running; tool count only when the runtime surfaces tools (0 → omitted, never "· 0 tools").
  // SYNTHESIS moment: once every member has finished but the single answer has NOT yet folded (tree.final unset),
  // the coordinator is merging the members' work — name that beat explicitly so the merge isn't an invisible pause.
  const synthesizing = activeCount === 0 && counts.failed === 0 && counts.timedOut === 0 && counts.failedEarly === 0 && counts.total > 0
    && counts.done === counts.total && tree.final === undefined;
  const phaseWord = counts.waiting > 0 && counts.running === 0 && counts.retrying === 0 ? `${counts.waiting} waiting for input`
    : counts.retrying > 0 ? `${counts.retrying} retrying`
    : activeCount > 0 ? `${activeCount} working`
    : synthesizing ? "merging results"
    : counts.failed > 0 || counts.timedOut > 0 || counts.failedEarly > 0 ? "needs attention" : "done";
  const phaseColor = (counts.failed > 0 || counts.timedOut > 0 || counts.failedEarly > 0) && activeCount === 0 ? theme.danger
    : activeCount > 0 ? theme.accent
    : synthesizing ? theme.highlight : theme.success;
  // The goal (root) and the agents that hang directly off it (a flat / depth-0 society with no sub-teams).
  // Root agents draw first, so the shared row budget fills from the top of the tree before child branches.
  const { visible: rootAgents, hiddenDone: rootHidden, hiddenRunning: rootHiddenRunning, hiddenFailed: rootHiddenFailed } = partitionAgents(root.agents, undefined, rowBudget);
  const rootLabelWidth = Math.min(MAX_LABEL, rootAgents.reduce((w, a) => Math.max(w, a.label.length), 0));

  return (
    <Box flexDirection="column">
      <Box>
        <Text color={theme.highlight} bold>{"⧉ agents"}</Text>
        <Text color={theme.muted}>{`   ${counts.total} · `}</Text>
        <Text color={phaseColor}>{phaseWord}</Text>
        {activeCount > 0 ? <Text color={theme.dim}>{`  · waiting on ${activeCount} member${activeCount === 1 ? "" : "s"}`}</Text> : null}
        {counts.total > 0 && counts.done > 0 && activeCount > 0
          ? <Text color={theme.dim}>{`  ·  ${counts.done} done`}</Text> : null}
        {totalElapsed !== undefined ? <Text color={theme.dim}>{`  ·  ${fmtDuration(totalElapsed)}`}</Text> : null}
      </Box>
      {/* The goal. */}
      <Box>
        <Text color={theme.highlight}>{"◷ "}</Text>
        <Text color={theme.brand} bold wrap="truncate-end">{root.title}</Text>
      </Box>
      {/* Agents directly under the goal (flat society), then each team branch with rails. */}
      {rootAgents.map((agent) => (
        <AgentRow key={agent.id} theme={theme} agent={agent} prefix={"  "} labelWidth={rootLabelWidth} spinner={agentSpinner(cels, frameBase, order, agent.id)} now={now} />
      ))}
      {rootHiddenFailed > 0 ? <Box><Text color={theme.danger}>{`  + ${rootHiddenFailed} failed`}</Text></Box> : null}
      {rootHiddenRunning > 0 ? <Box><Text color={theme.accent}>{`  + ${rootHiddenRunning} working`}</Text></Box> : null}
      {rootHidden > 0 ? <Box><Text color={theme.dim}>{`  + ${rootHidden} more done`}</Text></Box> : null}
      {root.childIds.map((childId, i) => (
        <NodeBranch key={childId} theme={theme} tree={tree} nodeId={childId} prefix={""} isLast={i === root.childIds.length - 1} cels={cels} frameBase={frameBase} order={order} now={now} rowBudget={rowBudget} />
      ))}
      {/* LIVE MESH — members DM each other over the open bus; showing the newest few makes the cooperation
          visible AS IT HAPPENS (the black-box frontier hides this entirely). `↔` marks a cross-team message. */}
      {tree.messages !== undefined && tree.messages.length > 0 ? (
        <Box flexDirection="column" marginTop={1}>
          <Text color={theme.dim}>{"  ⇄ members talking"}</Text>
          {tree.messages.slice(-MESH_SHOWN).map((m, i) => (
            <Box key={`mesh-${i}`}>
              <Text color={theme.dim} wrap="truncate-end">
                {`    ${m.from} ${m.crossNode === true ? "↔" : "→"} ${m.to}: ${m.content.replace(/\s+/g, " ").trim().slice(0, MAX_MESH_CONTENT)}`}
              </Text>
            </Box>
          ))}
        </Box>
      ) : null}
    </Box>
  );
}
