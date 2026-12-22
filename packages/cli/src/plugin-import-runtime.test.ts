import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { pluginCommand } from "./plugin-command.js";
import { discoverSkillFiles } from "./chat/skill-files.js";
import { discoverExtensionCommands } from "./chat-slash-registry.js";

const roots: string[] = [];
const originalOmegaHome = process.env.OMEGA_HOME;

afterEach(() => {
  if (originalOmegaHome === undefined) delete process.env.OMEGA_HOME;
  else process.env.OMEGA_HOME = originalOmegaHome;
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

describe("foreign plugin runtime adapters", () => {
  it("loads imported skills and markdown commands through governed Omega readers", async () => {
    const home = temp("omega-plugin-home-");
    const workspace = temp("omega-plugin-workspace-");
    const plugin = temp("omega-foreign-plugin-");
    mkdirSync(path.join(plugin, ".claude-plugin"), { recursive: true });
    mkdirSync(path.join(plugin, "skills", "review"), { recursive: true });
    mkdirSync(path.join(plugin, "commands"), { recursive: true });
    writeFileSync(
      path.join(plugin, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "Review Tools", version: "1.0.0" }),
    );
    writeFileSync(
      path.join(plugin, "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: Review changes\n---\nReview changes carefully.\n",
    );
    writeFileSync(path.join(plugin, "commands", "review.md"), "Review the current diff.");
    const env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
    expect(
      await pluginCommand(["add", plugin, "--yes"], { env, cwd: workspace, stdout: () => {} }),
    ).toBe(0);
    process.env.OMEGA_HOME = home;

    const skills = await discoverSkillFiles({
      workspaceRoot: workspace,
      env,
      projectAllowed: false,
    });
    expect(skills.entries.map((entry) => entry.name)).toContain("review");
    const commands = discoverExtensionCommands(workspace, new Set());
    expect(commands.accepted.map((command) => command.name)).toContain(
      "/plugin:claude.review-tools:review",
    );
  });
});
