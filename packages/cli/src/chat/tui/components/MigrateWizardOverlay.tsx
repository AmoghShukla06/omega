import { Box, Text, useInput } from "ink";
import type { MigrationPlan } from "../../../migrate/types.js";
import { asDesignerThemeTokens } from "../themes.js";
import type { WithTheme } from "../types.js";
import { boundedOverlayWidth } from "./overlay-width.js";

export interface MigrateWizardOverlayProps extends WithTheme {
  readonly plan: MigrationPlan;
  readonly statusMessage?: string;
  readonly lastBackupId?: string;
  readonly columns?: number;
  readonly onDryRun?: () => void;
  readonly onApply?: () => void;
  readonly onRollback?: () => void;
  readonly onClose?: () => void;
}

function clip(text: string, width: number): string {
  if (text.length <= width) return text.padEnd(width);
  return `${text.slice(0, Math.max(1, width - 1))}…`;
}

/**
 * Interactive `/migrate` 1-Command Migration Wizard Overlay.
 * Shows detected setups side-by-side (`SOURCE -> OMEGA TARGET`), guarantees read-only source files,
 * and supports Dry-Run preview, Atomic Apply with timestamped backup, and 1-click Rollback.
 */
export function MigrateWizardOverlay({
  theme,
  plan,
  statusMessage,
  lastBackupId,
  columns,
  onDryRun,
  onApply,
  onRollback,
  onClose
}: MigrateWizardOverlayProps) {
  const tokens = asDesignerThemeTokens(theme);

  useInput(
    (ch, key) => {
      if (key.escape || (key.ctrl && ch === "c")) {
        onClose?.();
        return;
      }
      if (key.return || ch === "a" || ch === "A") {
        onApply?.();
        return;
      }
      if (ch === "d" || ch === "D") {
        onDryRun?.();
        return;
      }
      if (ch === "r" || ch === "R") {
        onRollback?.();
      }
    },
    { isActive: onApply !== undefined || onDryRun !== undefined || onRollback !== undefined || onClose !== undefined }
  );

  const width = boundedOverlayWidth(columns, 114);
  // A server runs a command: each one is shown, and its whole command.
  const shown = plan.rows.filter((row, index) => index < 10 || row.category === "mcp");
  const hidden = plan.rows.length - shown.length;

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
        <Text color={tokens.highlight} bold>{"Ω 1-Command Zero-Friction Migration Wizard"}</Text>
        <Text color={tokens.muted}>{`  (${plan.selectedSources.length} source${plan.selectedSources.length === 1 ? "" : "s"} · ${plan.rows.length} item${plan.rows.length === 1 ? "" : "s"})`}</Text>
      </Box>

      <Box marginTop={1} flexDirection="column">
        <Text wrap="truncate-end">
          <Text color={tokens.muted}>{"Detected  : "}</Text>
          {plan.selectedSources.length > 0 ? (
            <Text color={tokens.accentBright} bold>{plan.selectedSources.join(" · ")}</Text>
          ) : (
            <Text color={tokens.warn}>{"None detected in workspace or home"}</Text>
          )}
        </Text>
        <Text wrap="truncate-end">
          <Text color={tokens.muted}>{"Guarantee : "}</Text>
          <Text color={tokens.success} bold>{"READ-ONLY source files"}</Text>
          <Text color={tokens.muted}>{" · Timestamped backup in .omega/backups/ · 1-click rollback"}</Text>
        </Text>
      </Box>

      {plan.rows.length > 0 ? (
        <Box marginTop={1} flexDirection="column">
          <Text color={tokens.accent} bold wrap="truncate-end">
            {`${clip("SOURCE", 13)} │ ${clip("IMPORT ITEM", 24)} → ${clip("OMEGA TARGET", 24)} │ DETAIL`}
          </Text>
          <Text color={tokens.border} wrap="truncate-end">
            {`${"─".repeat(13)}─┼─${"─".repeat(24)}───${"─".repeat(24)}─┼─${"─".repeat(28)}`}
          </Text>
          {shown.map((row, idx) => (
            <Text key={`${row.sourceId}-${row.fromDisplay}-${idx}`} wrap={row.category === "mcp" ? "wrap" : "truncate-end"}>
              <Text color={tokens.accentBright}>{clip(row.sourceLabel, 13)}</Text>
              <Text color={tokens.border}>{" │ "}</Text>
              <Text color={tokens.text}>{clip(row.fromDisplay, 24)}</Text>
              <Text color={tokens.highlight}>{" → "}</Text>
              <Text color={tokens.success} bold>{clip(row.toTarget, 24)}</Text>
              <Text color={tokens.border}>{" │ "}</Text>
              <Text color={tokens.muted}>{row.detail}</Text>
            </Text>
          ))}
          {hidden > 0 ? (
            <Text color={tokens.warn} wrap="truncate-end">
              {`${hidden} more item${hidden === 1 ? " is" : "s are"} not shown here: omega migrate detect lists all of them`}
            </Text>
          ) : null}
        </Box>
      ) : null}

      {lastBackupId ? (
        <Box marginTop={1}>
          <Text color={tokens.success} wrap="truncate-end">
            {`✓ Backup ready: ${lastBackupId}  (press [r] for 1-click rollback)`}
          </Text>
        </Box>
      ) : null}

      {statusMessage ? (
        <Box marginTop={1}>
          <Text color={tokens.accentBright} bold wrap="truncate-end">
            {statusMessage}
          </Text>
        </Box>
      ) : null}

      <Box marginTop={1}>
        <Text color={tokens.dim}>
          {"[d] dry-run preview · [Enter / a] atomic apply · [r] 1-click rollback · [Esc] close"}
        </Text>
      </Box>
    </Box>
  );
}
