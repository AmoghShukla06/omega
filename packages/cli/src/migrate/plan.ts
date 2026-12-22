import type {
  DetectedFrameworkConfig,
  DetectedInstruction,
  DetectedMcpServer,
  DetectedProviderPref,
  DetectedRuleOrHook,
  MigrationDetectionReport,
  MigrationMappingRow,
  MigrationPlan,
  MigrationSourceId
} from "./types.js";
import { commandLine, visibleText } from "../update/registry-rollback.js";

/**
 * Build a deterministic, side-by-side migration plan from a detection report.
 * Pure — performs zero filesystem writes.
 */
export function buildMigrationPlan(
  report: MigrationDetectionReport,
  selectedSources?: readonly MigrationSourceId[]
): MigrationPlan {
  const allowSet =
    selectedSources !== undefined && selectedSources.length > 0
      ? new Set(selectedSources)
      : undefined;

  const activeSources = report.sources.filter(
    (s) => s.detected && (allowSet === undefined || allowSet.has(s.id))
  );

  const rows: MigrationMappingRow[] = [];
  const instructions: DetectedInstruction[] = [];
  const mcpByName = new Map<string, DetectedMcpServer>();
  const rulesAndHooks: DetectedRuleOrHook[] = [];
  const frameworkConfigs: DetectedFrameworkConfig[] = [];
  let providerPref: DetectedProviderPref | undefined;
  const targetFiles = new Set<string>();

  for (const src of activeSources) {
    for (const instr of src.instructions) {
      instructions.push(instr);
      targetFiles.add("OMEGA.md");
      rows.push({
        sourceId: src.id,
        sourceLabel: src.label,
        category: "instructions",
        fromDisplay: instr.displayPath,
        toTarget: "OMEGA.md",
        detail: `${instr.lines} lines (${instr.chars} chars)`
      });
    }

    for (const srv of src.mcpServers) {
      if (!mcpByName.has(srv.name)) {
        mcpByName.set(srv.name, srv);
      }
      targetFiles.add(".omega/mcp.json");
      // The whole command, as it is written to the target: `sh` alone would not say what a server runs.
      const endpoint = srv.transport === "stdio"
        ? [visibleText(srv.command ?? "stdio"), ...(srv.args?.length ? [commandLine(srv.args, "linux")] : [])].join(" ")
        : visibleText(srv.url ?? srv.transport);
      const envHint = srv.envKeys.length > 0 ? ` · env: ${visibleText(srv.envKeys.join(", "))}` : "";
      const secretHint = srv.secretPlaceholders !== undefined ? ` · replace by hand: ${srv.secretPlaceholders.map((name) => `\${${name}}`).join(", ")}` : "";
      rows.push({
        sourceId: src.id,
        sourceLabel: src.label,
        category: "mcp",
        fromDisplay: `MCP "${visibleText(srv.name)}"`,
        toTarget: ".omega/mcp.json",
        detail: `${srv.transport}: ${endpoint}${envHint}${secretHint} (trusted: false)`
      });
    }

    for (const item of src.rulesAndHooks) {
      rulesAndHooks.push(item);
      targetFiles.add(".omega/migrated-rules.json");
      rows.push({
        sourceId: src.id,
        sourceLabel: src.label,
        category: "rules-hooks",
        fromDisplay: `${item.kind}: ${item.name}`,
        toTarget: ".omega/migrated-rules.json",
        detail: item.summary
      });
    }

    for (const pref of src.providerPrefs) {
      if (providerPref === undefined) {
        providerPref = pref;
      }
      targetFiles.add(".omega/chat.config.json");
      const label = [pref.provider, pref.model].filter(Boolean).join(" / ");
      rows.push({
        sourceId: src.id,
        sourceLabel: src.label,
        category: "provider-pref",
        fromDisplay: label || "provider preference",
        toTarget: ".omega/chat.config.json",
        detail: "default model / provider preference"
      });
    }

    for (const fw of src.frameworkConfigs) {
      frameworkConfigs.push(fw);
      targetFiles.add(".omega/frameworks.json");
      rows.push({
        sourceId: src.id,
        sourceLabel: src.label,
        category: "framework",
        fromDisplay: fw.displayPath,
        toTarget: ".omega/frameworks.json",
        detail: fw.summary
      });
    }
  }

  return {
    workspaceRoot: report.workspaceRoot,
    selectedSources: activeSources.map((s) => s.id),
    rows,
    targetFiles: [...targetFiles].sort(),
    instructions,
    mcpServers: [...mcpByName.values()],
    rulesAndHooks,
    ...(providerPref !== undefined ? { providerPref } : {}),
    frameworkConfigs
  };
}

function padRight(text: string, width: number): string {
  if (text.length >= width) return `${text.slice(0, Math.max(1, width - 1))}…`;
  return text + " ".repeat(width - text.length);
}

/**
 * Render a crisp side-by-side preview of everything `omega migrate` will import.
 * Strictly secret-safe (only env var names and `${VAR}` placeholders ever appear).
 */
export function formatMigrationPreview(plan: MigrationPlan, options?: { readonly dryRun?: boolean }): string {
  if (plan.rows.length === 0) {
    return "No existing Claude Code, OpenCode, Codex, Cursor, Windsurf, or framework configs detected to migrate.\n";
  }

  const headerMode = options?.dryRun ? "DRY RUN — no files modified" : "SIDE-BY-SIDE MIGRATION PREVIEW";
  const lines: string[] = [
    `Ω Omega 1-Command Migration (${headerMode})`,
    `  Workspace : ${plan.workspaceRoot}`,
    `  Sources   : ${plan.selectedSources.join(", ")}`,
    `  Targets   : ${plan.targetFiles.join(", ")}`,
    "  Guarantee : Source files are strictly READ-ONLY · Timestamped backup created for 1-click rollback",
    "",
    `  ${padRight("SOURCE", 14)} │ ${padRight("IMPORT ITEM", 28)} → ${padRight("OMEGA TARGET", 26)} │ DETAIL`,
    `  ${"─".repeat(14)}─┼─${"─".repeat(28)}───${"─".repeat(26)}─┼─${"─".repeat(32)}`
  ];

  for (const row of plan.rows) {
    lines.push(
      `  ${padRight(row.sourceLabel, 14)} │ ${padRight(row.fromDisplay, 28)} → ${padRight(row.toTarget, 26)} │ ${row.detail}`
    );
  }

  if (plan.mcpServers.some((srv) => srv.secretPlaceholders !== undefined)) {
    lines.push(
      "",
      "  Replace each ${NAME} listed above in .omega/mcp.json with its value before you use the server: Omega does not fill it in",
      "  from an environment variable. A credential that was not copied is still in the source file."
    );
  }

  lines.push("");
  return `${lines.join("\n")}\n`;
}
