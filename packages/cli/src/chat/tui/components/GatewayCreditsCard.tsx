import { Box, Text, useInput } from "ink";
import type { GatewayCreditsResponse } from "../../../gateway-client.js";
import { osc8Link, sanitizeLinkUrl } from "../markdown-format.js";
import type { WithTheme } from "../types.js";
import { boundedOverlayWidth } from "./overlay-width.js";

export interface GatewayCreditsCardProps extends WithTheme {
  readonly accountLabel: string;
  readonly orgName: string;
  readonly credits: GatewayCreditsResponse;
  readonly sessionSpendUsd?: number;
  readonly columns?: number;
  readonly onRefresh?: () => void;
  readonly onClose?: () => void;
}

function fmtMoney(usd: number): string {
  if (!Number.isFinite(usd)) return "$0.00";
  const abs = Math.abs(usd);
  if (abs > 0 && abs < 0.01) return `$${abs.toFixed(4)}`;
  if (abs > 0 && abs < 0.1) return `$${abs.toFixed(3)}`;
  return `$${abs.toFixed(2)}`;
}

/**
 * Interactive `/credits` & `/billing` card displaying live Future AGI Gateway credit balance,
 * real-time session spend, monthly spend, top-up URL, and recent ledger transactions.
 */
export function GatewayCreditsCard({
  theme,
  accountLabel,
  orgName,
  credits,
  sessionSpendUsd = 0,
  columns,
  onRefresh,
  onClose
}: GatewayCreditsCardProps) {
  useInput((ch, key) => {
    if (key.escape || key.return || (key.ctrl && ch === "c")) {
      onClose?.();
      return;
    }
    if (ch === "r" || ch === "R") {
      onRefresh?.();
    }
  }, { isActive: onClose !== undefined || onRefresh !== undefined });

  const balColor =
    credits.balanceUsd <= 0
      ? theme.danger
      : credits.balanceUsd < 1
        ? theme.warn
        : theme.success;
  const safeTopUp = sanitizeLinkUrl(credits.topUpUrl);
  const maxWidth = boundedOverlayWidth(columns, 110);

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
        <Text color={theme.highlight} bold>{"Ω Future AGI AI Gateway — Credits & Billing"}</Text>
      </Box>
      <Box marginTop={1} flexDirection="column">
        <Text wrap="truncate-end">
          <Text color={theme.muted}>{"Workspace     : "}</Text>
          <Text color={theme.text} bold>{orgName}</Text>
          <Text color={theme.accent}>{` (${credits.plan} plan)`}</Text>
          <Text color={theme.dim}>{`  ·  ${accountLabel}`}</Text>
        </Text>
        <Text wrap="truncate-end">
          <Text color={theme.muted}>{"Balance       : "}</Text>
          <Text color={balColor} bold>{`${fmtMoney(credits.balanceUsd)} ${credits.currency}`}</Text>
          {sessionSpendUsd > 0 ? (
            <>
              <Text color={theme.muted}>{"   ·   This session: "}</Text>
              <Text color={theme.warn}>{`-${fmtMoney(sessionSpendUsd)}`}</Text>
            </>
          ) : null}
        </Text>
        <Text wrap="truncate-end">
          <Text color={theme.muted}>{"Monthly spend : "}</Text>
          <Text color={theme.text}>{fmtMoney(credits.monthlySpendUsd)}</Text>
        </Text>
        {credits.monthlyLimitUsd !== undefined ? (
          <Text wrap="truncate-end">
            <Text color={theme.muted}>{"Monthly limit : "}</Text>
            <Text color={credits.monthlyLimitUsd - credits.monthlySpendUsd <= credits.monthlyLimitUsd * 0.1 ? theme.warn : theme.text}>
              {`${fmtMoney(credits.monthlyLimitUsd)} · ${fmtMoney(Math.max(0, credits.monthlyLimitUsd - credits.monthlySpendUsd))} remaining`}
            </Text>
            {credits.monthlyLimitSource !== undefined ? <Text color={theme.dim}>{` (${credits.monthlyLimitSource})`}</Text> : null}
          </Text>
        ) : null}
        <Text wrap="truncate-end">
          <Text color={theme.muted}>{"Top up URL    : "}</Text>
          <Text color={theme.accentBright} underline>
            {safeTopUp !== null ? osc8Link(credits.topUpUrl, safeTopUp) : credits.topUpUrl}
          </Text>
        </Text>
      </Box>

      {credits.transactions.length > 0 ? (
        <Box marginTop={1} flexDirection="column">
          <Text color={theme.dim} bold>{"Recent Ledger Activity"}</Text>
          {credits.transactions.slice(0, 6).map((tx) => {
            const isCredit = tx.amountUsd >= 0;
            const sign = isCredit ? "+" : "-";
            const detail = tx.model ?? tx.note ?? tx.type;
            const ts = tx.createdAt.slice(0, 19).replace("T", " ");
            return (
              <Text key={tx.id} wrap="truncate-end">
                <Text color={theme.dim}>{`  ${ts}  `}</Text>
                <Text color={isCredit ? theme.success : theme.warn} bold>{`${sign}${fmtMoney(tx.amountUsd)}`}</Text>
                <Text color={theme.text}>{`  ${detail}`}</Text>
                <Text color={theme.muted}>{`  (bal ${fmtMoney(tx.balanceAfterUsd)})`}</Text>
              </Text>
            );
          })}
        </Box>
      ) : null}

      <Box marginTop={1}>
        <Text color={theme.dim}>{"[r] refresh balance · [Enter / Esc] close"}</Text>
      </Box>
    </Box>
  );
}
