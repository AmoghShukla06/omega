import { Box, Text, useStdout } from "ink";
import type { TuiStatus, WithTheme } from "../types.js";

export interface GatewayStatusHeaderProps extends WithTheme {
  readonly status: TuiStatus;
  readonly columns: number;
}

export function formatCreditBalanceChip(balanceUsd: number | undefined, sessionSpendUsd?: number): string | undefined {
  if (balanceUsd === undefined || !Number.isFinite(balanceUsd)) return undefined;
  const balText = balanceUsd < 0.01 && balanceUsd > 0 ? `$${balanceUsd.toFixed(4)}` : `$${balanceUsd.toFixed(2)}`;
  if (sessionSpendUsd !== undefined && Number.isFinite(sessionSpendUsd) && sessionSpendUsd > 0) {
    const spendText = sessionSpendUsd < 1 ? `$${sessionSpendUsd.toFixed(3)}` : `$${sessionSpendUsd.toFixed(2)}`;
    return `${balText} cr · -${spendText}`;
  }
  return `${balText} cr`;
}

export function formatToolCountChip(count: number | undefined): string | undefined {
  if (count === undefined || !Number.isFinite(count) || count <= 0) return undefined;
  return `${count.toLocaleString("en-US")} tools`;
}

export function formatMonthlyQuotaChip(
  limitUsd: number | undefined,
  remainingUsd: number | undefined,
  warning = false
): string | undefined {
  if (limitUsd === undefined || remainingUsd === undefined || !Number.isFinite(limitUsd) || !Number.isFinite(remainingUsd)) return undefined;
  const remaining = remainingUsd < 0.01 && remainingUsd > 0 ? `$${remainingUsd.toFixed(4)}` : `$${remainingUsd.toFixed(2)}`;
  return `${warning ? "⚠ " : ""}${remaining} / $${limitUsd.toFixed(2)} mo`;
}

function creditColor(balanceUsd: number | undefined, theme: WithTheme["theme"]): string {
  if (balanceUsd === undefined || !Number.isFinite(balanceUsd)) return theme.muted;
  if (balanceUsd <= 0) return theme.danger;
  if (balanceUsd < 1.0) return theme.warn;
  return theme.success;
}

/**
 * Frontier-grade 1-row TUI status header showing:
 *   user/org badge (or `Guest · /login`) · active model · live Gateway credits & session spend ·
 *   Memory/Dreaming status · tool count.
 * Uses a single fixed-width `truncate-end` row so `80×24` -> `180×50` resizes cleanly with zero flicker.
 */
export function GatewayStatusHeader({ theme, status, columns }: GatewayStatusHeaderProps) {
  const { stdout } = useStdout();
  const effectiveColumns = stdout?.isTTY && (stdout.columns ?? 0) > 0 ? Math.min(columns, stdout.columns) : columns;
  const width = Math.max(20, Math.floor(effectiveColumns || 80));
  const compact = width < 96;

  const gw = status.gateway;
  const authed = gw?.authenticated === true;
  const identityLabel = authed
    ? compact
      ? (gw.orgName || gw.userName || gw.userEmail || "Gateway")
      : `${gw.userName || gw.userEmail || "User"} · ${gw.orgName || "Future AGI"}`
    : "Guest · /login";

  const rawModel = status.keylessFallback === true ? "no model" : status.model;
  const modelText =
    width < 112 && rawModel.includes("/")
      ? rawModel.slice(rawModel.indexOf("/") + 1).replace(/^claude[-_]/, "")
      : rawModel.replace(/^claude[-_]/, "");

  const creditChip = authed ? formatCreditBalanceChip(gw?.balanceUsd, gw?.sessionSpendUsd) : undefined;
  const monthlyQuotaChip = authed ? formatMonthlyQuotaChip(gw?.monthlyLimitUsd, gw?.monthlyRemainingUsd, gw?.monthlyQuotaWarning) : undefined;
  const dreamStatus = status.dreaming;
  const dreamChip =
    dreamStatus === undefined
      ? undefined
      : dreamStatus.status === "running"
        ? "☾ dreaming"
        : dreamStatus.enabled
          ? "☾ dream ready"
          : "☾ dream off";
  const toolsChip = formatToolCountChip(status.toolCount);

  return (
    <Box
      width={width}
      borderStyle="round"
      borderColor={authed ? theme.accent : theme.border}
      paddingX={1}
      backgroundColor={theme.panel}
    >
      <Text wrap="truncate-end">
        <Text color={theme.highlight} bold>{"Ω "}</Text>
        <Text color={authed ? theme.success : theme.warn} bold>{authed ? "● " : "○ "}</Text>
        <Text color={authed ? theme.text : theme.warn} bold={authed}>{identityLabel}</Text>
        <Text color={theme.dim}>{" │ "}</Text>
        <Text color={theme.accentBright} bold>{modelText}</Text>
        {creditChip !== undefined ? (
          <>
            <Text color={theme.dim}>{" │ "}</Text>
            <Text color={creditColor(gw?.balanceUsd, theme)} bold>{creditChip}</Text>
          </>
        ) : null}
        {monthlyQuotaChip !== undefined && !compact ? (
          <>
            <Text color={theme.dim}>{" │ "}</Text>
            <Text color={gw?.monthlyQuotaWarning ? theme.warn : theme.muted}>{monthlyQuotaChip}</Text>
          </>
        ) : null}
        {dreamChip !== undefined && !compact ? (
          <>
            <Text color={theme.dim}>{" │ "}</Text>
            <Text color={dreamStatus?.status === "running" ? theme.accentBright : theme.muted}>{dreamChip}</Text>
          </>
        ) : null}
        {toolsChip !== undefined ? (
          <>
            <Text color={theme.dim}>{" │ "}</Text>
            <Text color={theme.muted}>{`⚡ ${toolsChip}`}</Text>
          </>
        ) : null}
      </Text>
    </Box>
  );
}
