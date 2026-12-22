/**
 * SocietyTreePanel (Phase E / L4) — the flagship live agent-tree view. PURE CONSUMER: its only inputs are a
 * `SocietyTree` (folded from the `SocietyEvent` stream) + the theme. It imports NOTHING from `@omega/core` /
 * the engine — that zero-import boundary is the UI⇄agent separation, provable by a test that renders it from
 * a recorded event log with no engine present.
 */
import { Box, Text } from "ink";
import type { WithTheme } from "../types.js";
import type { SocietyStatus, SocietyTree, SocietyTreeAgent, SocietyTreeNode } from "../../../society/contract.js";

const NODE_GLYPH = "◆";
const AGENT_GLYPH = "●";

function statusGlyph(status: SocietyStatus): string {
  return status === "ok" ? "✓" : status === "failed" ? "✗" : "⟳";
}

function statusColor(theme: WithTheme["theme"], status: SocietyStatus): string {
  return status === "ok" ? theme.success : status === "failed" ? theme.danger : theme.accent;
}

function AgentRow({ theme, agent, indent }: WithTheme & { readonly agent: SocietyTreeAgent; readonly indent: string }) {
  const activity = agent.activity !== undefined && agent.activity.length > 0 ? agent.activity : undefined;
  return (
    <Box>
      <Text color={theme.dim}>{`${indent}  `}</Text>
      <Text color={statusColor(theme, agent.status)}>{`${statusGlyph(agent.status)} ${AGENT_GLYPH} `}</Text>
      <Text color={theme.text}>{agent.label}</Text>
      {activity !== undefined ? <Text color={theme.muted} wrap="truncate-end">{`  ${activity}`}</Text> : null}
      {agent.toolCount > 0 ? <Text color={theme.dim}>{`  ⎿ ${agent.toolCount}`}</Text> : null}
    </Box>
  );
}

function NodeView({ theme, tree, nodeId, depth }: WithTheme & { readonly tree: SocietyTree; readonly nodeId: string; readonly depth: number }) {
  const node: SocietyTreeNode | undefined = tree.nodes.get(nodeId);
  if (node === undefined) {
    return null;
  }
  const indent = "  ".repeat(depth);
  return (
    <Box flexDirection="column">
      <Box>
        <Text color={statusColor(theme, node.status)}>{`${indent}${statusGlyph(node.status)} ${NODE_GLYPH} `}</Text>
        <Text color={theme.brand} bold>{node.title}</Text>
        {node.agents.length > 0 ? <Text color={theme.dim}>{`  (${node.agents.length} agent${node.agents.length === 1 ? "" : "s"})`}</Text> : null}
      </Box>
      {node.agents.map((agent) => (
        <AgentRow key={agent.id} theme={theme} agent={agent} indent={indent} />
      ))}
      {node.childIds.map((childId) => (
        <NodeView key={childId} theme={theme} tree={tree} nodeId={childId} depth={depth + 1} />
      ))}
    </Box>
  );
}

export interface SocietyTreePanelProps extends WithTheme {
  readonly tree: SocietyTree;
}

/**
 * Render the society as a live tree. Returns null when there's no decomposition (graceful degance — a trivial
 * single-agent turn shows no tree). A header line summarizes the org: agents · tools.
 */
export function SocietyTreePanel({ theme, tree }: SocietyTreePanelProps) {
  if (tree.rootId === undefined || tree.nodes.size === 0) {
    return null;
  }
  return (
    // S3/S29: `⧉ society` (not `▌ society` — the `▌` gutter is reserved for speakers), matching SocietyBoardPanel,
    // and a top margin so it separates from the `◇ plan` above it.
    <Box flexDirection="column" marginTop={1}>
      <Box>
        <Text color={theme.highlight} bold>{"⧉ agents"}</Text>
        <Text color={theme.dim}>{`  ${tree.totalAgents} agent${tree.totalAgents === 1 ? "" : "s"} · ${tree.totalTools} tool${tree.totalTools === 1 ? "" : "s"}`}</Text>
      </Box>
      <NodeView theme={theme} tree={tree} nodeId={tree.rootId} depth={0} />
    </Box>
  );
}
