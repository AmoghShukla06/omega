import { Box, Text, useInput } from "ink";
import { useMemo, useRef, useState } from "react";
import type { WithTheme } from "../types.js";
import type { McpToolChecklistItem } from "../../mcp-tool-selection.js";
import { boundedOverlayWidth } from "./overlay-width.js";

export interface McpToolsChecklistOverlayProps extends WithTheme {
  readonly server: string;
  readonly items: readonly McpToolChecklistItem[];
  readonly onToggle: (index: number) => void;
  readonly onSave: () => void;
  readonly onClose: () => void;
  readonly columns?: number;
  readonly maxVisible?: number;
}

/**
 * Interactive per-server MCP tool checklist. Space toggles; Enter saves; Esc cancels. The overlay
 * opens after an async probe, so Enter does nothing until a move or Space shows the person is here:
 * the trailing Enter of the next message they type can never save a selection.
 */
export function McpToolsChecklistOverlay({
  theme,
  server,
  items,
  onToggle,
  onSave,
  onClose,
  columns,
  maxVisible = 12,
}: McpToolsChecklistOverlayProps) {
  const [selectedIdx, setSelectedIdx] = useState(0);
  const armed = useRef(false);
  const clampedIdx = items.length === 0 ? 0 : Math.min(selectedIdx, items.length - 1);
  const windowStart = Math.max(
    0,
    Math.min(clampedIdx - Math.floor(maxVisible / 2), Math.max(0, items.length - maxVisible)),
  );
  const visible = useMemo(
    () => items.slice(windowStart, windowStart + maxVisible),
    [items, windowStart, maxVisible],
  );
  const width = boundedOverlayWidth(columns, 100);

  useInput(
    (ch, key) => {
      if (key.escape || (key.ctrl && ch === "c")) {
        onClose();
        return;
      }
      if (key.return) {
        if (armed.current) onSave();
        return;
      }
      if (key.upArrow) {
        armed.current = true;
        setSelectedIdx((index) => Math.max(0, index - 1));
        return;
      }
      if (key.downArrow) {
        armed.current = true;
        setSelectedIdx((index) => Math.min(Math.max(0, items.length - 1), index + 1));
        return;
      }
      if (ch === " " && items.length > 0) {
        armed.current = true;
        onToggle(clampedIdx);
      }
    },
    { isActive: true },
  );

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.accent}
      backgroundColor={theme.panel}
      paddingX={2}
      paddingY={1}
      {...(width !== undefined ? { width } : {})}
    >
      <Box>
        <Text color={theme.highlight} bold>{`MCP tools · ${server}`}</Text>
        <Text
          color={theme.muted}
        >{`  (${items.filter((item) => item.checked).length}/${items.length} on)`}</Text>
      </Box>
      <Box marginTop={1} flexDirection="column">
        {items.length === 0 ? (
          <Text color={theme.muted}>No tools were reported by this server.</Text>
        ) : (
          visible.map((item, offset) => {
            const index = windowStart + offset;
            const active = index === clampedIdx;
            return (
              <Text key={item.tool} wrap="truncate-end">
                <Text color={active ? theme.accentBright : theme.dim}>{active ? "▸ " : "  "}</Text>
                <Text color={item.checked ? theme.success : theme.dim}>
                  {item.checked ? "[x] " : "[ ] "}
                </Text>
                <Text color={active ? theme.accentBright : theme.text} bold={active}>
                  {item.tool}
                </Text>
                <Text color={theme.muted}>{`  ${item.grade}`}</Text>
              </Text>
            );
          })
        )}
      </Box>
      <Box marginTop={1}>
        <Text color={theme.dim}>{"↑/↓ move · Space toggle · Enter save · Esc cancel"}</Text>
      </Box>
    </Box>
  );
}
