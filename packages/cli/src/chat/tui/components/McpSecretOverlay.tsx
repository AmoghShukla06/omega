import { Box, Text, useInput } from "ink";
import { useState } from "react";
import type { WithTheme } from "../types.js";
import { apiKeyOverlayAction } from "./ApiKeyOverlay.js";
import { truncateText } from "../../utils.js";
import { boundedOverlayWidth } from "./overlay-width.js";

export interface McpSecretOverlayProps extends WithTheme {
  /** The env var the value is stored under (e.g. NOTION_TOKEN). Shown; the VALUE is never echoed. */
  readonly envVarName: string;
  readonly purpose?: "mcp" | "chat";
  readonly onSubmit: (value: string) => void;
  readonly onCancel?: () => void;
  readonly columns?: number;
}

/**
 * Phase MCP slice 3b — secure in-TUI entry of an MCP server secret for a named env var. The value is MASKED
 * (never echoed to the screen/scrollback) and stored to the governed 0600 secret file. Reuses the pure
 * `apiKeyOverlayAction` keystroke reducer (move-vendor is a no-op here — there's one fixed target).
 */
export function McpSecretOverlay({ theme, envVarName, purpose = "mcp", onSubmit, onCancel, columns }: McpSecretOverlayProps) {
  const [value, setValue] = useState("");

  useInput((ch, k) => {
    const action = apiKeyOverlayAction(ch, k);
    if (action.kind === "submit") {
      if (value.trim().length > 0) { onSubmit(value.trim()); }
    } else if (action.kind === "backspace") {
      setValue((s) => s.slice(0, -1));
    } else if (action.kind === "append") {
      setValue((s) => s + action.ch);
    } else if (action.kind === "cancel") {
      onCancel?.();
    }
    // moveVendor → ignored (single fixed target)
  });

  const masked = value.length > 0 ? "•".repeat(Math.min(value.length, 40)) : "";
  const width = boundedOverlayWidth(columns, 114);
  const contentWidth = width === undefined ? undefined : Math.max(8, width - 4);
  const clip = (text: string): string => contentWidth === undefined ? text : truncateText(text, contentWidth);
  return (
    <Box borderStyle="round" borderColor={theme.glow} backgroundColor={theme.panel} flexDirection="column" paddingX={1} {...(width !== undefined ? { width } : {})}>
      <Text bold color={theme.accent} wrap="truncate-end">{clip(`enter the ${purpose === "chat" ? "chat shell secret" : "MCP secret"} for ${envVarName}`)}</Text>
      <Box marginTop={1}>
        <Text color={theme.muted}>{"value: "}</Text>
        <Text color={theme.text}>{masked.length > 0 ? masked : "(paste it — the value stays hidden)"}</Text>
        <Text color={theme.accent}>{"▍"}</Text>
      </Box>
      <Box marginTop={1}>
        <Text color={theme.dim} wrap="truncate-end">{clip(purpose === "chat"
          ? "saved privately; only this named value reaches the shell · Enter save · Esc cancel"
          : "saved privately to ~/.omega/mcp-secrets.json (only you can read it) · Enter save · Esc cancel")}</Text>
      </Box>
    </Box>
  );
}
