import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyMigrationPlan,
  buildMigrationPlan,
  detectMigrationSources,
  formatMigrationPreview,
  listMigrationBackups,
  migrateCommand,
  parseSimpleCodexToml,
  rollbackMigration
} from "./index.js";
import { MigrateWizardOverlay, migrateWizardAction } from "../chat/tui/components/MigrateWizardOverlay.js";
import { CONSENT_SHORTCUT_ARM_MS } from "../chat/tui/consent-gesture.js";
import { DESIGNER_TUI_THEMES } from "../chat/tui/themes.js";

function sha256(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
}

function expectRowsWithin(frame: string, columns: number): void {
  for (const line of frame.split("\n")) expect(line.length, line).toBeLessThanOrEqual(columns);
}

describe("Wave-11 1-Command Zero-Friction Migrations (`omega migrate` / `/migrate`)", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  function setupFixtureEnv(): {
    readonly root: string;
    readonly workspace: string;
    readonly home: string;
    readonly sourceHashes: Record<string, string>;
  } {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-migrate-test-"));
    dirs.push(root);
    const workspace = path.join(root, "workspace");
    const home = path.join(root, "home");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(home, { recursive: true });

    const write = (relAbs: string, content: string): string => {
      mkdirSync(path.dirname(relAbs), { recursive: true });
      writeFileSync(relAbs, content, "utf8");
      return relAbs;
    };

    const sourceFiles: string[] = [];

    // 1. Claude Code setup
    sourceFiles.push(
      write(
        path.join(home, ".claude", "settings.json"),
        JSON.stringify({
          model: "claude-sonnet-4-5",
          hooks: { PreToolUse: [{ matcher: "Bash", command: "echo check" }] },
          permissions: { allow: ["Read", "Grep"], deny: ["Bash(rm -rf)"] }
        })
      ),
      write(path.join(workspace, "CLAUDE.md"), "# Project Rules\nAlways run tests before merging.\n"),
      write(
        path.join(workspace, ".mcp.json"),
        JSON.stringify({
          mcpServers: {
            github: {
              command: "npx",
              args: ["-y", "@modelcontextprotocol/server-github"],
              env: {
                GITHUB_TOKEN: "ghp_SUPERSECRET_SHOULD_NEVER_ECHO_1234567890",
                NODE_ENV: "production"
              }
            }
          }
        })
      ),
      write(path.join(workspace, ".claude", "commands", "review.md"), "Review the git diff for security issues.\n")
    );

    // 2. OpenCode setup
    sourceFiles.push(
      write(
        path.join(workspace, "opencode.json"),
        JSON.stringify({
          model: "openai/gpt-5",
          mcp: {
            postgres: {
              command: ["npx", "-y", "@modelcontextprotocol/server-postgres"],
              environment: { DATABASE_URL: "${DATABASE_URL}" }
            }
          }
        })
      ),
      write(path.join(workspace, ".opencode", "commands", "ship.md"), "Run lint, build, and release checks.\n")
    );

    // 3. Codex CLI setup
    sourceFiles.push(
      write(
        path.join(home, ".codex", "config.toml"),
        [
          'model = "gpt-5-codex"',
          'model_provider = "openai"',
          "",
          "[mcp_servers.docs]",
          'url = "https://mcp.example.com/docs"'
        ].join("\n")
      ),
      write(path.join(workspace, "AGENTS.md"), "# Agent Guidelines\nPrefer minimal surgical diffs.\n")
    );

    // 4. Cursor & Windsurf setup
    sourceFiles.push(
      write(path.join(workspace, ".cursorrules"), "Use strict TypeScript with zero any types.\n"),
      write(
        path.join(workspace, ".cursor", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            linear: { url: "https://mcp.linear.app/sse", type: "sse" }
          }
        })
      ),
      write(path.join(workspace, ".cursor", "rules", "testing.mdc"), "Every module must include Vitest unit tests.\n"),
      write(path.join(workspace, ".windsurfrules"), "Keep bundle size lean.\n")
    );

    // 5. Framework configs: LangGraph, CrewAI, Mem0, Composio
    sourceFiles.push(
      write(
        path.join(workspace, "langgraph.json"),
        JSON.stringify({ graphs: { research: "./graph.py:app", triage: "./triage.py:app" }, dependencies: ["."] })
      ),
      write(
        path.join(workspace, "crewai.yaml"),
        "researcher:\n  role: Analyst\nreviewer:\n  role: Verifier\n"
      ),
      write(
        path.join(workspace, "mem0.json"),
        JSON.stringify({ vector_store: { provider: "qdrant" } })
      ),
      write(
        path.join(workspace, "composio.json"),
        JSON.stringify({ apps: ["github", "slack", "linear"] })
      )
    );

    const sourceHashes: Record<string, string> = {};
    for (const f of sourceFiles) {
      sourceHashes[f] = sha256(f);
    }

    return { root, workspace, home, sourceHashes };
  }

  it("parses Codex config.toml model, provider, and mcp_servers cleanly", () => {
    const parsed = parseSimpleCodexToml(
      'model = "o3"\nmodel_provider = "openai"\n[mcp_servers.fs]\ncommand = "npx"\nargs = ["-y", "fs-server"]\n'
    );
    expect(parsed.model).toBe("o3");
    expect(parsed.provider).toBe("openai");
    expect(parsed.mcpServers.fs?.command).toBe("npx");
    expect(parsed.mcpServers.fs?.args).toEqual(["-y", "fs-server"]);
  });

  it("auto-detects all 9 setups, masks secrets in preview, keeps source files strictly read-only, and rolls back atomically", () => {
    const { workspace, home, sourceHashes } = setupFixtureEnv();

    // Seed a pre-existing user OMEGA.md to verify non-destructive merge AND exact rollback restoration.
    const omegaMdPath = path.join(workspace, "OMEGA.md");
    const originalOmegaMd = "# Custom Workspace Notes\nDo not delete this line.\n";
    writeFileSync(omegaMdPath, originalOmegaMd, "utf8");

    const report = detectMigrationSources({ workspaceRoot: workspace, homeDir: home });
    expect(report.totalDetectedSources).toBe(9);
    expect(report.totalInstructions).toBeGreaterThanOrEqual(5);
    expect(report.totalMcpServers).toBe(4);
    expect(report.totalRulesAndHooks).toBeGreaterThanOrEqual(4);
    expect(report.totalProviderPrefs).toBeGreaterThanOrEqual(3);
    expect(report.totalFrameworkConfigs).toBe(4);

    const plan = buildMigrationPlan(report);
    const preview = formatMigrationPreview(plan, { dryRun: true });
    expect(preview).toContain("Claude Code");
    expect(preview).toContain("OpenCode");
    expect(preview).toContain("Codex CLI");
    expect(preview).toContain("Cursor");
    expect(preview).toContain("LangGraph");
    expect(preview).toContain("OMEGA.md");
    expect(preview).toContain(".omega/mcp.json");
    // Hard security check: raw secret MUST NEVER appear in preview!
    expect(preview).not.toContain("ghp_SUPERSECRET_SHOULD_NEVER_ECHO_1234567890");

    // 1. Dry-run must NOT modify anything.
    const dry = applyMigrationPlan(plan, { dryRun: true });
    expect(dry.ok).toBe(true);
    expect(dry.dryRun).toBe(true);
    expect(readFileSync(omegaMdPath, "utf8")).toBe(originalOmegaMd);
    expect(existsSync(path.join(workspace, ".omega", "mcp.json"))).toBe(false);

    // 2. Real atomic apply with timestamped backup.
    const applied = applyMigrationPlan(plan, { dryRun: false });
    expect(applied.ok).toBe(true);
    expect(applied.backupId).toBeTruthy();
    expect(applied.writtenFiles).toContain("OMEGA.md");
    expect(applied.writtenFiles).toContain(".omega/mcp.json");
    expect(applied.writtenFiles).toContain(".omega/migrated-rules.json");
    expect(applied.writtenFiles).toContain(".omega/chat.config.json");
    expect(applied.writtenFiles).toContain(".omega/frameworks.json");

    // Verify OMEGA.md preserved original content AND appended migrated instructions.
    const migratedMd = readFileSync(omegaMdPath, "utf8");
    expect(migratedMd).toContain("Do not delete this line.");
    expect(migratedMd).toContain("Always run tests before merging.");
    expect(migratedMd).toContain("Prefer minimal surgical diffs.");
    expect(migratedMd).toContain("Use strict TypeScript with zero any types.");

    // Verify .omega/mcp.json masked secret as ${GITHUB_TOKEN} and enforced trusted: false.
    const mcpRaw = readFileSync(path.join(workspace, ".omega", "mcp.json"), "utf8");
    expect(mcpRaw).not.toContain("ghp_SUPERSECRET_SHOULD_NEVER_ECHO_1234567890");
    const mcpJson = JSON.parse(mcpRaw) as {
      mcpServers: Record<string, { trusted: boolean; env?: Record<string, string> }>;
    };
    expect(mcpJson.mcpServers.github?.trusted).toBe(false);
    expect(mcpJson.mcpServers.github?.env?.GITHUB_TOKEN).toBe("${GITHUB_TOKEN}");
    expect(mcpJson.mcpServers.github?.env?.NODE_ENV).toBe("production");
    expect(mcpJson.mcpServers.postgres?.trusted).toBe(false);
    expect(mcpJson.mcpServers.docs?.trusted).toBe(false);
    expect(mcpJson.mcpServers.linear?.trusted).toBe(false);

    // Verify ZERO competitor source files were modified!
    for (const [srcFile, beforeHash] of Object.entries(sourceHashes)) {
      expect(sha256(srcFile), `source file modified: ${srcFile}`).toBe(beforeHash);
    }

    // Verify backup manifest is listed.
    const backups = listMigrationBackups(workspace);
    expect(backups.length).toBe(1);
    expect(backups[0]?.backupId).toBe(applied.backupId);

    // 3. 1-Click Rollback restores OMEGA.md byte-for-byte and removes newly created target files.
    const rolled = rollbackMigration(workspace);
    expect(rolled.ok).toBe(true);
    expect(rolled.restoredFiles).toContain("OMEGA.md");
    expect(rolled.removedFiles).toContain(".omega/mcp.json");
    expect(rolled.removedFiles).toContain(".omega/frameworks.json");
    expect(readFileSync(omegaMdPath, "utf8")).toBe(originalOmegaMd);
    expect(existsSync(path.join(workspace, ".omega", "mcp.json"))).toBe(false);
    expect(existsSync(path.join(workspace, ".omega", "frameworks.json"))).toBe(false);
  });

  it("guards the apply shortcut until the wizard is armed and rejects Alt-held keys", () => {
    expect(migrateWizardAction("a", {}, false)).toBe("noop");
    expect(migrateWizardAction("a", { meta: true }, true)).toBe("noop");
    expect(migrateWizardAction("a", {}, true)).toBe("apply");
    expect(migrateWizardAction("", { escape: true }, false)).toBe("close");
    expect(migrateWizardAction("", { return: true }, false)).toBe("noop");
    expect(migrateWizardAction("", { return: true }, true)).toBe("apply");
    expect(migrateWizardAction("r", {}, false)).toBe("noop");
    expect(migrateWizardAction("r", {}, true)).toBe("rollback");
    expect(migrateWizardAction("d", {}, false)).toBe("dry-run");
  });

  it("does not apply for Esc+a, an a or an Enter typed as the wizard appears", async () => {
    const { workspace, home } = setupFixtureEnv();
    const plan = buildMigrationPlan(detectMigrationSources({ workspaceRoot: workspace, homeDir: home }));
    const onApply = vi.fn();
    const mounted = render(
      createElement(MigrateWizardOverlay, {
        theme: DESIGNER_TUI_THEMES["future-agi"],
        plan,
        onApply
      })
    );
    mounted.stdin.write("\u001ba");
    mounted.stdin.write("a");
    mounted.stdin.write("\r"); // the Enter that ran `/migrate`, repeated as the card appears
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(onApply).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, CONSENT_SHORTCUT_ARM_MS + 25));
    mounted.stdin.write("a");
    await vi.waitFor(() => expect(onApply).toHaveBeenCalledTimes(1));
    mounted.unmount();
  });

  it("supports CLI `omega migrate detect|apply|rollback --json` and renders MigrateWizardOverlay cleanly", async () => {
    const { workspace, home } = setupFixtureEnv();
    const env = { ...process.env, HOME: home };

    let out = "";
    const io = {
      stdout: { write(v: string) { out += v; return true; } },
      stderr: { write(v: string) { out += v; return true; } },
      env,
      workspaceRoot: workspace
    };

    expect(await migrateCommand(["detect", "--json"], io)).toBe(0);
    const detected = JSON.parse(out) as { ok: boolean; report: { totalDetectedSources: number } };
    expect(detected.ok).toBe(true);
    expect(detected.report.totalDetectedSources).toBe(9);

    out = "";
    expect(await migrateCommand(["apply", "--from", "claude-code,cursor", "--json"], io)).toBe(0);
    const applied = JSON.parse(out) as { ok: boolean; backupId: string; writtenFiles: string[] };
    expect(applied.ok).toBe(true);
    expect(applied.backupId).toBeTruthy();
    expect(applied.writtenFiles).toContain("OMEGA.md");

    out = "";
    expect(await migrateCommand(["rollback", "--json"], io)).toBe(0);
    const rolled = JSON.parse(out) as { ok: boolean; removedFiles: string[] };
    expect(rolled.ok).toBe(true);
    expect(rolled.removedFiles).toContain("OMEGA.md");

    // Verify TUI MigrateWizardOverlay renders cleanly with side-by-side table.
    const report = detectMigrationSources({ workspaceRoot: workspace, homeDir: home });
    const plan = buildMigrationPlan(report);
    const frame = stripAnsi(
      render(
        createElement(MigrateWizardOverlay, {
          theme: DESIGNER_TUI_THEMES["future-agi"],
          plan,
          columns: 114
        })
      ).lastFrame() ?? ""
    );
    expect(frame).toContain("1-Command Zero-Friction Migration Wizard");
    expect(frame).toContain("READ-ONLY source files");
    expect(frame).toContain("OMEGA.md");
    expect(frame).toContain(".omega/mcp.json");
    for (const columns of [20, 16]) {
      const narrow = stripAnsi(
        render(
          createElement(MigrateWizardOverlay, {
            theme: DESIGNER_TUI_THEMES["future-agi"],
            plan,
            columns
          })
        ).lastFrame() ?? ""
      );
      expectRowsWithin(narrow, columns);
    }
  });
});
