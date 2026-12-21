import { Box, Text, useInput } from "ink";
import {
  CANONICAL_COMPUTE_PRICING,
  formatUsdBalance,
  FUTURE_AGI_PLANS,
  normalizeFutureAgiPlanId,
  PLAN_PRICE_COLUMN_WIDTH,
  type SubscribeViewData
} from "../../../auth/plans.js";
import { osc8Link, sanitizeLinkUrl } from "../markdown-format.js";
import { asDesignerThemeTokens } from "../themes.js";
import type { WithTheme } from "../types.js";
import { boundedOverlayWidth } from "./overlay-width.js";

export interface SubscribeCardOverlayProps extends WithTheme {
  readonly data: SubscribeViewData;
  readonly columns?: number;
  readonly onRefresh?: () => void;
  readonly onClose?: () => void;
}

/**
 * Interactive `/subscribe` Future AGI Subscription Card (Pricing V2).
 * Displays canonical Pricing V2 plans (`Developer $0`, `Team $29/mo ($312/yr)`, `Business $150/mo ($1,620/yr)`,
 * `Enterprise from $30K/yr`), `0% model markup`, active vCPU-only billing (`$0.048/vCPU-h`,
 * `$0.00 paused/idle`), live Gateway balance, and clickable OSC-8 subscribe / top-up URLs.
 */
export function SubscribeCardOverlay({
  theme,
  data,
  columns,
  onRefresh,
  onClose
}: SubscribeCardOverlayProps) {
  const tokens = asDesignerThemeTokens(theme);

  useInput(
    (ch, key) => {
      if (key.escape || key.return || (key.ctrl && ch === "c")) {
        onClose?.();
        return;
      }
      if (ch === "r" || ch === "R") {
        onRefresh?.();
      }
    },
    { isActive: onClose !== undefined || onRefresh !== undefined }
  );

  const safeSubUrl = sanitizeLinkUrl(data.subscribeUrl);
  const safeTopUpUrl = sanitizeLinkUrl(data.topUpUrl);
  const width = boundedOverlayWidth(columns, 114);
  const activeLc = normalizeFutureAgiPlanId(data.activePlan);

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
        <Text color={tokens.highlight} bold>{"Ω Future AGI Subscription & Transparent Compute (Pricing V2)"}</Text>
        <Text color={tokens.activeBadge} bold>{`  [${activeLc.toUpperCase()}]`}</Text>
      </Box>

      <Box marginTop={1} flexDirection="column">
        <Text wrap="truncate-end">
          <Text color={tokens.muted}>{"Account       : "}</Text>
          {data.authenticated ? (
            <>
              <Text color={tokens.text} bold>{data.orgName ?? "Workspace"}</Text>
              <Text color={tokens.muted}>{` (${data.accountLabel ?? "signed in"})`}</Text>
              <Text color={tokens.dim}>{"  ·  Balance: "}</Text>
              <Text color={tokens.success} bold>{`${formatUsdBalance(data.balanceUsd)} USD`}</Text>
            </>
          ) : (
            <Text color={tokens.warn}>{"Guest — run /login, `omega login --device`, or `omega login --api-key <key>`"}</Text>
          )}
        </Text>
        <Text wrap="truncate-end">
          <Text color={tokens.muted}>{"Billing       : "}</Text>
          <Text color={tokens.success} bold>{CANONICAL_COMPUTE_PRICING.modelMarkupLabel}</Text>
          <Text color={tokens.dim}>{"  ·  "}</Text>
          <Text color={tokens.accentBright} bold>
            {`${CANONICAL_COMPUTE_PRICING.computeBillingLabel} (${CANONICAL_COMPUTE_PRICING.vcpuPerHourLabel} · ${CANONICAL_COMPUTE_PRICING.pausedIdleLabel})`}
          </Text>
        </Text>
      </Box>

      <Box marginTop={1} flexDirection="column">
        <Text color={tokens.accent} bold wrap="truncate-end">
          {`  PLAN         │ ${"PRICE".padEnd(PLAN_PRICE_COLUMN_WIDTH)} │ MARKUP     │ INCLUDED`}
        </Text>
        <Text color={tokens.border} wrap="truncate-end">
          {`  ─────────────┼${"─".repeat(PLAN_PRICE_COLUMN_WIDTH + 2)}┼────────────┼────────────────────────────────────────────────────`}
        </Text>
        {FUTURE_AGI_PLANS.map((plan) => {
          const current = plan.id === activeLc;
          return (
            <Text key={plan.id} wrap="truncate-end">
              <Text color={current ? tokens.activeBadge : tokens.dim} bold={current}>
                {current ? "  ● " : "  ○ "}
              </Text>
              <Text color={current ? tokens.accentBright : tokens.text} bold={current || plan.highlight === true}>
                {plan.name.padEnd(10)}
              </Text>
              <Text color={tokens.border}>{" │ "}</Text>
              <Text color={tokens.success}>{plan.priceLabel.padEnd(PLAN_PRICE_COLUMN_WIDTH)}</Text>
              <Text color={tokens.border}>{" │ "}</Text>
              <Text color={tokens.success}>{"0% markup "}</Text>
              <Text color={tokens.border}>{" │ "}</Text>
              <Text color={current ? tokens.text : tokens.muted}>{plan.includedSummary}</Text>
            </Text>
          );
        })}
      </Box>

      <Box marginTop={1} flexDirection="column">
        <Text wrap="truncate-end">
          <Text color={tokens.muted}>{"Subscribe URL : "}</Text>
          <Text color={tokens.accentBright} underline>
            {safeSubUrl !== null ? osc8Link(data.subscribeUrl, safeSubUrl) : data.subscribeUrl}
          </Text>
        </Text>
        <Text wrap="truncate-end">
          <Text color={tokens.muted}>{"Top-Up URL    : "}</Text>
          <Text color={tokens.accentBright} underline>
            {safeTopUpUrl !== null ? osc8Link(data.topUpUrl, safeTopUpUrl) : data.topUpUrl}
          </Text>
        </Text>
      </Box>

      <Box marginTop={1}>
        <Text color={tokens.dim}>{"[r] refresh live credits · [Enter / Esc] close"}</Text>
      </Box>
    </Box>
  );
}
