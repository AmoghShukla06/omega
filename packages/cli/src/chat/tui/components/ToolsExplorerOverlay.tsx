import { Box, Text, useInput } from "ink";
import { useMemo, useState } from "react";
import type { GatewayCatalogTool } from "../../../gateway-client.js";
import type { WithTheme } from "../types.js";
import { boundedOverlayWidth } from "./overlay-width.js";

export interface ToolsExplorerOverlayProps extends WithTheme {
  readonly tools: readonly GatewayCatalogTool[];
  readonly totalCatalogCount?: number;
  readonly initialQuery?: string;
  readonly loading?: boolean;
  readonly columns?: number;
  readonly maxVisible?: number;
  readonly onQueryChange?: (query: string) => void;
  readonly onSelect?: (tool: GatewayCatalogTool) => void;
  readonly onClose?: () => void;
}

/**
 * Interactive `/tools` quick-search overlay across Gateway's 2,000+ tools and local/MCP tools.
 */
export function ToolsExplorerOverlay({
  theme,
  tools,
  totalCatalogCount,
  initialQuery = "",
  loading = false,
  columns,
  maxVisible = 10,
  onQueryChange,
  onSelect,
  onClose
}: ToolsExplorerOverlayProps) {
  const [query, setQuery] = useState(initialQuery);
  const [selectedIdx, setSelectedIdx] = useState(0);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return tools;
    const terms = q.split(/\s+/).filter(Boolean);
    return tools.filter((t) => {
      const hay = `${t.name} ${t.connector} ${t.category} ${t.description}`.toLowerCase();
      return terms.every((term) => hay.includes(term));
    });
  }, [tools, query]);

  const clampedIdx = filtered.length === 0 ? 0 : Math.min(selectedIdx, filtered.length - 1);
  const windowStart = Math.max(0, Math.min(clampedIdx - Math.floor(maxVisible / 2), Math.max(0, filtered.length - maxVisible)));
  const visible = filtered.slice(windowStart, windowStart + maxVisible);

  useInput((ch, key) => {
    if (key.escape || (key.ctrl && ch === "c")) {
      onClose?.();
      return;
    }
    if (key.return) {
      const chosen = filtered[clampedIdx];
      if (chosen && onSelect) onSelect(chosen);
      else onClose?.();
      return;
    }
    if (key.upArrow) {
      setSelectedIdx((i) => Math.max(0, i - 1));
      return;
    }
    if (key.downArrow) {
      setSelectedIdx((i) => Math.min(Math.max(0, filtered.length - 1), i + 1));
      return;
    }
    if (key.backspace || key.delete) {
      const next = query.slice(0, -1);
      setQuery(next);
      setSelectedIdx(0);
      onQueryChange?.(next);
      return;
    }
    if (!key.ctrl && !key.meta && ch.length > 0 && !/[\u0000-\u001f\u007f]/u.test(ch)) {
      const next = query + ch;
      setQuery(next);
      setSelectedIdx(0);
      onQueryChange?.(next);
    }
  }, { isActive: true });

  const totalLabel = (totalCatalogCount ?? tools.length).toLocaleString("en-US");
  const maxWidth = boundedOverlayWidth(columns, 118);

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.accent}
      backgroundColor={theme.panel}
      paddingX={2}
      paddingY={1}
      {...(maxWidth !== undefined ? { width: maxWidth } : {})}
    >
      <Box>
        <Text color={theme.highlight} bold>{"⚡ Omega Tool Explorer"}</Text>
        <Text color={theme.muted}>{`  (${filtered.length} shown · ${totalLabel} catalog tools)`}</Text>
      </Box>
      <Box marginTop={1}>
        <Text color={theme.accent} bold>{"Search ▸ "}</Text>
        <Text color={query ? theme.text : theme.dim}>
          {query || "search github, stripe, slack, jira, postgres, linear…"}
        </Text>
      </Box>

      <Box marginTop={1} flexDirection="column">
        {loading ? (
          <Text color={theme.muted}>{"Querying Future AGI Gateway tool catalog…"}</Text>
        ) : visible.length === 0 ? (
          <Text color={theme.warn}>{`No tools match "${query}".`}</Text>
        ) : (
          visible.map((tool, offset) => {
            const idx = windowStart + offset;
            const active = idx === clampedIdx;
            return (
              <Text key={tool.id} wrap="truncate-end">
                <Text color={active ? theme.accentBright : theme.dim}>{active ? "▸ " : "  "}</Text>
                <Text color={active ? theme.accentBright : theme.text} bold={active} inverse={active}>
                  {tool.name}
                </Text>
                <Text color={theme.accent}>{`  [${tool.connector}]`}</Text>
                <Text color={theme.muted}>{`  ${tool.description}`}</Text>
              </Text>
            );
          })
        )}
      </Box>

      <Box marginTop={1}>
        <Text color={theme.dim}>{"Type to search 2,000+ tools · ↑/↓ navigate · Enter inspect · Esc close"}</Text>
      </Box>
    </Box>
  );
}
