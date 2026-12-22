/**
 * SocietyBoardPanel (FIX.5) — a calm, FLAT live board for a working society. Replaces the cramped recursive
 * `SocietyTreePanel` as the default live view: a one-line header (counts + derived phase), the ACTIVE members as a
 * flat list with their live activity (the parallel frontier), and everything settled collapsed into ONE summary
 * line. Same zero-engine-import boundary as the tree (pure consumer of `SocietyTree`) so it stays UI⇄agent-separated.
 * See DESIGN-society-live-ui.md.
 */
import { Box, Text } from "ink";
import type { WithTheme } from "../types.js";
import type { SocietyTree, SocietyTreeAgent } from "../../../society/contract.js";

export type SocietyPhase = "forming" | "working" | "done" | "needs attention";

export interface BoardMember {
  readonly agent: SocietyTreeAgent;
  readonly team: string;
}

/** Flatten every member across all nodes into a single list (board is flat — depth → counts, not indentation). */
export function flattenMembers(tree: SocietyTree): readonly BoardMember[] {
  const out: BoardMember[] = [];
  for (const node of tree.nodes.values()) {
    for (const agent of node.agents) out.push({ agent, team: node.title });
  }
  return out;
}

/** Derive the society's phase from member statuses (for the calm header). */
export function derivePhase(members: readonly BoardMember[]): SocietyPhase {
  if (members.length === 0) return "forming";
  if (members.some((m) => m.agent.status === "running")) return "working";
  if (members.some((m) => m.agent.status === "failed")) return "needs attention";
  return "done";
}

export interface BoardSummary {
  readonly running: readonly BoardMember[];
  readonly doneCount: number;
  readonly failed: readonly BoardMember[];
}

export function summarizeBoard(members: readonly BoardMember[]): BoardSummary {
  return {
    running: members.filter((m) => m.agent.status === "running"),
    doneCount: members.filter((m) => m.agent.status === "ok").length,
    failed: members.filter((m) => m.agent.status === "failed")
  };
}

function phaseColor(theme: WithTheme["theme"], phase: SocietyPhase): string {
  return phase === "done" ? theme.success : phase === "needs attention" ? theme.danger : theme.accent;
}

export interface SocietyBoardPanelProps extends WithTheme {
  readonly tree: SocietyTree;
}

export function SocietyBoardPanel({ theme, tree }: SocietyBoardPanelProps) {
  const members = flattenMembers(tree);
  const phase = derivePhase(members);
  const { running, doneCount, failed } = summarizeBoard(members);

  return (
    // S3: a top margin so the live board visibly separates from the `◇ plan` decomposition rendered above it
    // (they used to touch with zero gap — the eye couldn't tell where the plan ended and the society began).
    <Box flexDirection="column" marginTop={1}>
      {/* Calm header: counts + derived phase, always one line. */}
      <Box>
        {/* FUT-3: the agents mark glows VIOLET (highlight) — the distinctive multi-agent "special" mode,
            set apart from the sky-blue of ordinary tools/structure in the aurora hierarchy. */}
        <Text color={theme.highlight} bold>{"⧉ agents"}</Text>
        <Text color={theme.muted}>{`  ${tree.totalAgents} agent${tree.totalAgents === 1 ? "" : "s"} · ${tree.totalTools} tool${tree.totalTools === 1 ? "" : "s"} · `}</Text>
        <Text color={phaseColor(theme, phase)}>{phase}</Text>
      </Box>

      {/* The frontier: each ACTIVE member on its own row with its live activity (truncated). */}
      {running.map(({ agent, team }) => (
        <Box key={agent.id}>
          <Text color={theme.accent}>{"   ● "}</Text>
          <Text color={theme.text}>{agent.label}</Text>
          {/* UXC-6: a long team name is TRUNCATED with an ellipsis, not dropped — the old `> 16 ? ""` left a
              dangling `  ·` with no name after it. */}
          {team.length > 0 ? <Text color={theme.dim}>{`  · ${team.length > 16 ? team.slice(0, 15) + "…" : team}`}</Text> : null}
          {agent.activity !== undefined && agent.activity.length > 0
            ? <Text color={theme.muted} wrap="truncate-end">{`  ${agent.activity}`}</Text>
            : null}
          {agent.toolCount > 0 ? <Text color={theme.dim}>{`  ⎿ ${agent.toolCount}`}</Text> : null}
        </Box>
      ))}

      {/* Everything settled collapses into ONE context line — idle/done never crowd out active work. */}
      {(doneCount > 0 || failed.length > 0) ? (
        <Box>
          <Text color={theme.dim}>{"   "}</Text>
          {doneCount > 0 ? <Text color={theme.success}>{`✓ ${doneCount} done`}</Text> : null}
          {failed.length > 0 ? <Text color={theme.danger}>{`${doneCount > 0 ? "  " : ""}✗ ${failed.length} failed`}</Text> : null}
        </Box>
      ) : null}

      {/* Surface failed member names (only when there are failures) so "needs attention" is actionable. */}
      {failed.length > 0 ? (
        <Box>
          <Text color={theme.dim} wrap="truncate-end">{`     ↳ ${failed.map((m) => m.agent.label).join(", ")}`}</Text>
        </Box>
      ) : null}
    </Box>
  );
}
