import { Box, Text, useInput } from "ink";
import { osc8Link, sanitizeLinkUrl } from "../markdown-format.js";
import type { WithTheme } from "../types.js";
import { boundedOverlayWidth } from "./overlay-width.js";

export interface InsufficientCreditsInfo {
  readonly balanceUsd: number;
  readonly requiredUsd: number;
  readonly topUpUrl: string;
  readonly message?: string;
}

export interface InsufficientCreditsCardProps extends WithTheme {
  readonly info: InsufficientCreditsInfo;
  readonly columns?: number;
  readonly onDismiss?: () => void;
  readonly onRefreshCredits?: () => void;
  readonly onSwitchByok?: () => void;
}

/**
 * Graceful inline HTTP 402 Insufficient Credits card rendered directly inside the Omega TUI.
 * Replaces raw HTTP/stack-trace errors with remaining balance, clickable top-up URL, and BYOK fallback hints.
 */
export function InsufficientCreditsCard({
  theme,
  info,
  columns,
  onDismiss,
  onRefreshCredits,
  onSwitchByok
}: InsufficientCreditsCardProps) {
  useInput((ch, key) => {
    if (key.escape || (key.ctrl && ch === "c")) {
      onDismiss?.();
      return;
    }
    if (ch === "r" || ch === "R") {
      onRefreshCredits?.();
      return;
    }
    if (ch === "b" || ch === "B") {
      onSwitchByok?.();
    }
  }, { isActive: onDismiss !== undefined || onRefreshCredits !== undefined || onSwitchByok !== undefined });

  const safeUrl = sanitizeLinkUrl(info.topUpUrl);
  const bal = `$${Math.max(0, info.balanceUsd).toFixed(4)}`;
  const req = info.requiredUsd > 0 ? `$${info.requiredUsd.toFixed(4)}` : undefined;
  const maxWidth = boundedOverlayWidth(columns, 110);

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.warn}
      backgroundColor={theme.panel}
      paddingX={2}
      paddingY={1}
      {...(maxWidth !== undefined ? { width: maxWidth } : {})}
    >
      <Box>
        <Text color={theme.warn} bold>{"⚠ Insufficient Future AGI Gateway Credits (HTTP 402)"}</Text>
      </Box>
      <Box marginTop={1} flexDirection="column">
        <Text wrap="wrap">
          <Text color={theme.muted}>{"Remaining balance: "}</Text>
          <Text color={theme.danger} bold>{bal}</Text>
          {req !== undefined ? (
            <>
              <Text color={theme.muted}>{"   ·   Estimated turn cost: "}</Text>
              <Text color={theme.text} bold>{req}</Text>
            </>
          ) : null}
        </Text>
        <Text wrap="wrap">
          <Text color={theme.muted}>{"Top up credits   : "}</Text>
          <Text color={theme.accentBright} underline bold>
            {safeUrl !== null ? osc8Link(info.topUpUrl, safeUrl) : info.topUpUrl}
          </Text>
        </Text>
        <Text wrap="wrap">
          <Text color={theme.muted}>{"BYOK fallback    : "}</Text>
          <Text color={theme.text}>{"run /login (or `omega login openai --api-key`) to use your own provider key"}</Text>
        </Text>
      </Box>
      <Box marginTop={1}>
        <Text color={theme.dim}>{"[r] refresh /credits · [b] open /login BYOK · [Esc] dismiss"}</Text>
      </Box>
    </Box>
  );
}
