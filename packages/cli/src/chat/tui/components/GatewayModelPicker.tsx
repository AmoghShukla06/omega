import { Box, Text, useInput } from "ink";
import { useMemo, useState } from "react";
import type { AuthProviderId, PublicProviderSummary } from "../../../auth/keyring.js";
import { resolveModelSubscriptionBacking } from "../../../auth/provider-backing.js";
import type { GatewayCatalogModel } from "../../../gateway-client.js";
import { asDesignerThemeTokens } from "../themes.js";
import type { WithTheme } from "../types.js";
import { boundedOverlayWidth } from "./overlay-width.js";

export interface GatewayModelPickerProps extends WithTheme {
  readonly models: readonly GatewayCatalogModel[];
  readonly currentModel?: string;
  readonly initialQuery?: string;
  readonly loading?: boolean;
  readonly columns?: number;
  readonly maxVisible?: number;
  /** Optional connected provider summaries to display which subscription backs each model. */
  readonly connectedProviders?: readonly PublicProviderSummary[];
  readonly activeProvider?: AuthProviderId;
  readonly onSelect: (model: GatewayCatalogModel) => void;
  readonly onCancel?: () => void;
}

function fmtContext(ctx: number | undefined): string {
  if (!ctx || !Number.isFinite(ctx)) return "";
  if (ctx >= 1_000_000) return `${(ctx / 1_000_000).toFixed(ctx % 1_000_000 === 0 ? 0 : 1)}M`;
  return `${Math.round(ctx / 1000)}k`;
}

function fmtPricing(pricing: GatewayCatalogModel["pricing"]): string {
  if (!pricing) return "";
  return `$${pricing.inputPerM.toFixed(2)}/$${pricing.outputPerM.toFixed(2)}/M`;
}

/**
 * Live searchable Gateway `/model` picker backed by `GET /v1/models` with provider badges,
 * context windows, and verified per-1M pricing tags.
 */
export function GatewayModelPicker({
  theme,
  models,
  currentModel,
  initialQuery = "",
  loading = false,
  columns,
  maxVisible = 10,
  connectedProviders,
  activeProvider,
  onSelect,
  onCancel
}: GatewayModelPickerProps) {
  const [query, setQuery] = useState(initialQuery);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const tokens = asDesignerThemeTokens(theme);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return models;
    const terms = q.split(/\s+/).filter(Boolean);
    return models.filter((m) => {
      const hay = `${m.id} ${m.provider} ${m.displayName ?? ""} ${m.description ?? ""} ${(m.capabilities ?? []).join(" ")}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
  }, [models, query]);

  const clampedIdx = filtered.length === 0 ? 0 : Math.min(selectedIdx, filtered.length - 1);
  const windowStart = Math.max(0, Math.min(clampedIdx - Math.floor(maxVisible / 2), Math.max(0, filtered.length - maxVisible)));
  const visible = filtered.slice(windowStart, windowStart + maxVisible);

  useInput((ch, key) => {
    if (key.escape || (key.ctrl && ch === "c")) {
      onCancel?.();
      return;
    }
    if (key.return) {
      const chosen = filtered[clampedIdx];
      if (chosen) onSelect(chosen);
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
      setQuery((prev) => prev.slice(0, -1));
      setSelectedIdx(0);
      return;
    }
    if (!key.ctrl && !key.meta && ch.length > 0 && !/[\u0000-\u001f\u007f]/u.test(ch)) {
      setQuery((prev) => prev + ch);
      setSelectedIdx(0);
    }
  }, { isActive: true });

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
        <Text color={theme.highlight} bold>{"Ω Future AGI Gateway — Model Picker"}</Text>
        <Text color={theme.muted}>{`  (${filtered.length}/${models.length} models)`}</Text>
      </Box>
      <Box marginTop={1}>
        <Text color={theme.accent} bold>{"Search ▸ "}</Text>
        <Text color={query ? theme.text : theme.dim}>
          {query || "type provider or model (openai, claude, gemini, deepseek, grok, qwen…)"}
        </Text>
      </Box>

      <Box marginTop={1} flexDirection="column">
        {loading ? (
          <Text color={theme.muted}>{"Loading live models from Future AGI Gateway…"}</Text>
        ) : visible.length === 0 ? (
          <Text color={theme.warn}>{`No Gateway models match "${query}".`}</Text>
        ) : (
          visible.map((m, offset) => {
            const idx = windowStart + offset;
            const active = idx === clampedIdx;
            const isCurrent = currentModel !== undefined && (m.id === currentModel || m.id.endsWith(`/${currentModel}`));
            const ctx = fmtContext(m.contextWindow);
            const price = fmtPricing(m.pricing);
            const caps = (m.capabilities ?? []).slice(0, 3).join("·");
            const backing =
              connectedProviders !== undefined
                ? resolveModelSubscriptionBacking(m.id, m.provider, connectedProviders, activeProvider)
                : undefined;
            return (
              <Text key={m.id} wrap="truncate-end">
                <Text color={active ? tokens.accentBright : tokens.dim}>{active ? "▸ " : "  "}</Text>
                <Text color={isCurrent ? tokens.success : tokens.dim}>{isCurrent ? "● " : "○ "}</Text>
                <Text color={active ? tokens.accentBright : tokens.text} bold={active} inverse={active}>
                  {m.id}
                </Text>
                <Text color={tokens.accent}>{`  [${m.provider}]`}</Text>
                {backing !== undefined ? (
                  <Text
                    color={
                      backing.mode === "future-agi-credits"
                        ? tokens.activeBadge
                        : backing.mode === "byok-oauth"
                          ? tokens.accentBright
                          : backing.mode === "byok-key"
                            ? tokens.warn
                            : tokens.dim
                    }
                  >
                    {`  (${backing.badge})`}
                  </Text>
                ) : null}
                {price ? <Text color={tokens.success}>{`  ${price}`}</Text> : null}
                {ctx ? <Text color={tokens.muted}>{`  ${ctx}`}</Text> : null}
                {caps ? <Text color={tokens.dim}>{`  ${caps}`}</Text> : null}
              </Text>
            );
          })
        )}
      </Box>

      <Box marginTop={1}>
        <Text color={theme.dim}>{"Type to filter · ↑/↓ navigate · Enter switch model · Esc close"}</Text>
      </Box>
    </Box>
  );
}
