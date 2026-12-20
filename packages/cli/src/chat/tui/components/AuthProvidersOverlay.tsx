import { Box, Text, useInput } from "ink";
import { useRef, useState } from "react";
import type { AuthProviderId, PublicProviderSummary } from "../../../auth/keyring.js";
import { asDesignerThemeTokens } from "../themes.js";
import type { WithTheme } from "../types.js";
import { boundedOverlayWidth } from "./overlay-width.js";

export interface AuthProvidersOverlayProps extends WithTheme {
  readonly providers: readonly PublicProviderSummary[];
  readonly activeProvider: AuthProviderId;
  readonly statusMessage?: string;
  readonly columns?: number;
  readonly onSwitch?: (provider: AuthProviderId, makeDefault: boolean) => void;
  readonly onRefresh?: (provider: AuthProviderId) => void;
  readonly onRemove?: (provider: AuthProviderId) => void;
  readonly onClose?: () => void;
}

function methodBadge(method: PublicProviderSummary["authMethod"]): string {
  switch (method) {
    case "oauth_pkce":
      return "OAuth 2.0 PKCE";
    case "oauth_device":
      return "OAuth Device";
    case "bearer_token":
      return "Bearer Token";
    case "api_key":
      return "API Key";
    default:
      return "—";
  }
}

/**
 * Interactive `/auth` Multi-Provider Subscription & OAuth Manager.
 * Displays all 7 providers (`future-agi`, `openai`, `anthropic`, `google`, `github-copilot`,
 * `openrouter`, `custom`) with strict secret masking (`0` tokens ever echoed) and live switch/refresh/remove.
 */
export function AuthProvidersOverlay({
  theme,
  providers,
  activeProvider,
  statusMessage,
  columns,
  onSwitch,
  onRefresh,
  onRemove,
  onClose
}: AuthProvidersOverlayProps) {
  const initialIdx = Math.max(
    0,
    providers.findIndex((p) => p.provider === activeProvider)
  );
  const [selectedIdx, setSelectedIdx] = useState(initialIdx);
  // Read through a ref: a move and the Enter behind it can arrive before Ink commits the new row.
  const selectedRef = useRef(initialIdx);
  const tokens = asDesignerThemeTokens(theme);
  const clampedIdx = providers.length === 0 ? 0 : Math.min(selectedIdx, providers.length - 1);

  useInput(
    (ch, key) => {
      if (key.escape || (key.ctrl && ch === "c")) {
        onClose?.();
        return;
      }
      const last = Math.max(0, providers.length - 1);
      if (key.upArrow || ch === "k") {
        selectedRef.current = Math.max(0, Math.min(selectedRef.current, last) - 1);
        setSelectedIdx(selectedRef.current);
        return;
      }
      if (key.downArrow || ch === "j") {
        selectedRef.current = Math.min(last, selectedRef.current + 1);
        setSelectedIdx(selectedRef.current);
        return;
      }
      const selected = providers[Math.min(selectedRef.current, last)];
      if ((key.return || ch === "s" || ch === "S") && selected) {
        onSwitch?.(selected.provider, false);
        return;
      }
      if ((ch === "p" || ch === "P") && selected) {
        onSwitch?.(selected.provider, true);
        return;
      }
      if ((ch === "r" || ch === "R") && selected) {
        onRefresh?.(selected.provider);
        return;
      }
      if ((ch === "d" || ch === "D") && selected) {
        onRemove?.(selected.provider);
      }
    },
    { isActive: onSwitch !== undefined || onRefresh !== undefined || onRemove !== undefined || onClose !== undefined }
  );

  const width = boundedOverlayWidth(columns, 114);
  const connectedCount = providers.filter((p) => p.connected).length;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={tokens.modalBorder}
      backgroundColor={tokens.modalBg}
      paddingX={2}
      paddingY={1}
      {...(width !== undefined ? { width } : {})}
    >
      <Box>
        <Text color={tokens.highlight} bold>{"Ω Multi-Provider Auth & Subscription Keyring"}</Text>
        <Text color={tokens.muted}>{`  (${connectedCount}/${providers.length} connected · ~/.omega/auth.json 0600)`}</Text>
      </Box>

      <Box marginTop={1} flexDirection="column">
        <Text color={tokens.accent} bold wrap="truncate-end">
          {"    PROVIDER           │ STATUS        │ METHOD          │ TOKEN / ACCOUNT"}
        </Text>
        <Text color={tokens.border} wrap="truncate-end">
          {"    ───────────────────┼───────────────┼─────────────────┼────────────────────────────────────"}
        </Text>
        {providers.map((item, idx) => {
          const isSel = idx === clampedIdx;
          const isAct = item.provider === activeProvider && item.connected;
          const statusLabel = isAct ? "● ACTIVE" : item.connected ? "◐ CONNECTED" : "○ NOT LINKED";
          const statusColor = isAct ? tokens.activeBadge : item.connected ? tokens.accentBright : tokens.dim;
          const detail = item.connected
            ? `${item.maskedToken ?? "••••••••"}${item.accountLabel ? ` · ${item.accountLabel}` : ""}${item.hasRefreshToken ? " · auto-refresh" : ""}`
            : `omega login --provider ${item.provider}`;
          return (
            <Text key={item.provider} wrap="truncate-end">
              <Text color={isSel ? tokens.accentBright : tokens.dim}>{isSel ? "▸ " : "  "}</Text>
              <Text
                color={isSel ? tokens.accentBright : tokens.text}
                bold={isSel || isAct}
                inverse={isSel}
              >
                {item.label.padEnd(20)}
              </Text>
              <Text color={tokens.border}>{" │ "}</Text>
              <Text color={statusColor} bold={isAct}>{statusLabel.padEnd(13)}</Text>
              <Text color={tokens.border}>{" │ "}</Text>
              <Text color={item.connected ? tokens.text : tokens.dim}>{methodBadge(item.authMethod).padEnd(15)}</Text>
              <Text color={tokens.border}>{" │ "}</Text>
              <Text color={item.connected ? tokens.muted : tokens.dim}>{detail}</Text>
            </Text>
          );
        })}
      </Box>

      {statusMessage ? (
        <Box marginTop={1}>
          <Text color={tokens.accentBright} bold wrap="truncate-end">
            {statusMessage}
          </Text>
        </Box>
      ) : null}

      <Box marginTop={1}>
        <Text color={tokens.dim}>
          {"↑/↓ select · [Enter/s] this chat only · [p] make default · [r] refresh OAuth · [d] remove · [Esc] close · 0 raw secrets"}
        </Text>
      </Box>
    </Box>
  );
}
