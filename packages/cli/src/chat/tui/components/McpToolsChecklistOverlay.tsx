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

/** Keys this soon after the overlay opens, or after a key dropped as type-ahead, are not meant for it. */
export const MCP_TOOLS_CHECKLIST_TYPE_AHEAD_MS = 300;

/**
 * Interactive per-server MCP tool checklist. Space toggles; Enter saves; Esc cancels. The overlay
 * opens after an async probe, so typing may still be under way when it appears: keys are dropped until
 * the typing pauses (each dropped key restarts the wait, so a burst of any length never reaches the
 * list), and Enter does nothing until an arrow key or Tab shows the person is here. Space never arms
 * it, so a message typed ahead ("fix it" + Enter) can never save a selection.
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
  const quietUntil = useRef(Date.now() + MCP_TOOLS_CHECKLIST_TYPE_AHEAD_MS);
  const [enterHint, setEnterHint] = useState(false);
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
      const now = Date.now();
      if (now < quietUntil.current) {
        quietUntil.current = now + MCP_TOOLS_CHECKLIST_TYPE_AHEAD_MS;
        return;
      }
      if (key.return) {
        if (armed.current) onSave();
        else setEnterHint(true);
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
      if (key.tab && !key.shift) {
        armed.current = true;
        return;
      }
      if (ch === " " && items.length > 0) {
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
        <Text color={enterHint ? theme.highlight : theme.dim}>
          {enterHint
            ? "Press ↑/↓ or Tab first, then Enter to save · Esc cancel"
            : "↑/↓ move · Space toggle · Enter save (after ↑/↓ or Tab) · Esc cancel"}
        </Text>
      </Box>
    </Box>
  );
}
