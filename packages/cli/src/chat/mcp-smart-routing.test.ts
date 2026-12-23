import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { McpClient, ToolDefinition } from "@omega/core";
import { shapeChatToolSurfaceRequest } from "./deferred-tools-provider.js";
import { discoverSkillFileInventory } from "./file-backed-inventory.js";
import { loadChatMcpTools } from "./mcp-bridge.js";
import {
  chatSurfaceOperatorToolNames,
  computeMcpSmartRoutingPlan,
  MCP_SMART_ROUTING_TOOL_THRESHOLD
} from "./mcp-tool-selection.js";
import { discoverSkillFiles, listWithheldProjectSkillFiles } from "./skill-files.js";
import { formatMcpInventory, formatSessionStatus } from "./status-formatters.js";
import { createDefaultChatOperatorState, operatorSnapshot } from "./operator-state.js";
import { resolveChatToolSurface } from "./tool-surface.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fakeMcpClient(toolCount: number, prefix = "op"): McpClient {
  const tools = Array.from({ length: toolCount }, (_, idx) => ({
    name: `${prefix}_action_${idx + 1}`,
    description: `Execute MCP ${prefix} operation #${idx + 1} with rich structured schema documentation for verification.`,
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Unique entity identifier to query or update" },
        filter: { type: "string", description: "Optional filter expression over fields" },
        limit: { type: "number", description: "Maximum number of items to return" }
      },
      required: ["id"]
    }
  }));
  return {
    async listTools() {
      return tools;
    },
    async callTool() {
      return { content: [{ type: "text", text: "ok" }] };
    },
    async close() {}
  };
}

describe("Omega MCP v3.1 Smart Tool Routing (>12 tools progressive deferLoading)", () => {
  it("stays standby at <= 12 MCP tools and auto-activates progressive deferLoading above 12 tools with exact token-savings receipt", async () => {
    expect(MCP_SMART_ROUTING_TOOL_THRESHOLD).toBe(12);

    // 10 tools <= 12 -> standby, all eager
    const small = await loadChatMcpTools(
      [{ name: "github", command: "stub" }],
      { mcpClientFactory: () => fakeMcpClient(10, "gh") }
    );
    expect(small.tools).toHaveLength(10);
    expect(small.smartRouting?.active).toBe(false);
    expect(small.smartRouting?.eagerCount).toBe(10);
    expect(small.smartRouting?.deferredCount).toBe(0);

    // 18 tools > 12 -> smart routing auto-activates!
    const large = await loadChatMcpTools(
      [
        { name: "github", command: "stub" },
        { name: "linear", command: "stub" }
      ],
      {
        mcpClientFactory: (srv) =>
          srv.name === "github" ? fakeMcpClient(10, "gh") : fakeMcpClient(8, "lin")
      }
    );
    expect(large.tools).toHaveLength(18);
    expect(large.smartRouting?.active).toBe(true);
    expect(large.smartRouting?.deferredCount).toBe(18);
    expect(large.smartRouting?.savedTokens).toBeGreaterThan(500);
    expect(large.smartRouting?.savingsPct).toBe(100);
    expect(large.notes.some((n) => n.includes("smart routing on (deferLoading via tool_search)"))).toBe(true);

    // Per-server `deferLoading: false` keeps ONLY that server eager while deferring the rest
    const mixed = await loadChatMcpTools(
      [
        { name: "github", command: "stub", deferLoading: false },
        { name: "linear", command: "stub" }
      ],
      {
        mcpClientFactory: (srv) =>
          srv.name === "github" ? fakeMcpClient(5, "gh") : fakeMcpClient(14, "lin")
      }
    );
    expect(mixed.smartRouting?.active).toBe(true);
    expect(mixed.smartRouting?.eagerCount).toBe(5);
    expect(mixed.smartRouting?.deferredCount).toBe(14);
    expect(mixed.smartRouting?.savingsPct).toBeGreaterThanOrEqual(64);

    // Global `deferLoading: false` disables smart routing cleanly
    const disabled = await loadChatMcpTools(
      [{ name: "mega", command: "stub" }],
      { mcpClientFactory: () => fakeMcpClient(20, "mega") },
      { deferLoading: false }
    );
    expect(disabled.smartRouting?.active).toBe(false);
    expect(disabled.smartRouting?.eagerCount).toBe(20);
  });

  it("defers persisted forged tools when the external catalog crosses the same threshold", () => {
    const mcpNames = Array.from({ length: 13 }, (_, index) => `crm_tool_${index + 1}`);
    const visible = chatSurfaceOperatorToolNames({
      mcpToolNames: mcpNames,
      forgedToolNames: ["saved_workspace_tool"],
      smartRouting: { active: true, eagerToolNames: [] }
    });
    expect(visible).toEqual([]);

    const small = chatSurfaceOperatorToolNames({
      mcpToolNames: ["crm_search"],
      forgedToolNames: ["saved_workspace_tool"]
    });
    expect(small).toEqual(["crm_search", "saved_workspace_tool"]);
  });

  it("reduces turn-1 prompt schema payload via deferred-tools-provider and loads deferred MCP tools on demand after tool_search", () => {
    const coreTools: ToolDefinition[] = [
      { name: "file_read", description: "read", inputSchema: { type: "object" }, async execute() { return {}; } },
      { name: "shell", description: "shell", inputSchema: { type: "object" }, async execute() { return {}; } },
      { name: "tool_search", description: "search tools", inputSchema: { type: "object" }, async execute() { return {}; } }
    ];
    const mcpTools: ToolDefinition[] = Array.from({ length: 16 }, (_, i) => ({
      name: `crm_tool_${i + 1}`,
      description: `CRM MCP operation ${i + 1} with detailed instructions and schema`,
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
      async execute() { return { ok: true }; }
    }));

    const plan = computeMcpSmartRoutingPlan({ mcpTools, servers: [{ name: "crm" }] });
    expect(plan.active).toBe(true);
    expect(plan.eagerToolNames).toEqual([]);
    expect(plan.deferredToolNames).toHaveLength(16);

    const allTools = [...coreTools, ...mcpTools];
    const surface = resolveChatToolSurface({
      env: {},
      tools: allTools,
      alwaysVisibleToolNames: plan.eagerToolNames
    });
    expect(surface.deferred.has("crm_tool_1")).toBe(true);

    // Turn 1: deferred MCP tools stay OUT of prompt schema payload
    const turn1 = shapeChatToolSurfaceRequest({
      agent: { id: "omega-chat", name: "Omega", instructions: "sys", model: "m", tools: allTools.map((t) => t.name) },
      messages: [{ role: "user", content: "Inspect README.md" }],
      tools: allTools,
      modalities: ["text"]
    }, surface);
    expect(turn1.tools.map((t) => t.name)).toEqual(["file_read", "shell", "tool_search"]);

    // After tool_search offers crm_tool_7, it loads cleanly onto the next step!
    const turn2 = shapeChatToolSurfaceRequest({
      agent: { id: "omega-chat", name: "Omega", instructions: "sys", model: "m", tools: allTools.map((t) => t.name) },
      messages: [
        { role: "user", content: "Find customer record" },
        { role: "assistant", content: "", toolCalls: [{ id: "s1", name: "tool_search", arguments: { query: "crm" } }] },
        { role: "tool", toolCallId: "s1", name: "tool_search", content: JSON.stringify({ results: [{ name: "crm_tool_7" }] }) }
      ],
      tools: allTools,
      modalities: ["text"]
    }, surface);
    expect(turn2.tools.map((t) => t.name)).toContain("crm_tool_7");
    expect(turn2.tools.map((t) => t.name)).not.toContain("crm_tool_1");
  });

  it("logs exact token-savings receipt in both /mcp and /status surfaces", () => {
    const mcpTools: ToolDefinition[] = Array.from({ length: 15 }, (_, i) => ({
      name: `jira_op_${i + 1}`,
      description: `Jira operation #${i + 1}`,
      inputSchema: { type: "object", properties: { key: { type: "string" } } },
      async execute() { return {}; }
    }));
    const toolSearch: ToolDefinition = {
      name: "tool_search",
      description: "search",
      inputSchema: { type: "object" },
      async execute() { return {}; }
    };
    const plan = computeMcpSmartRoutingPlan({ mcpTools, servers: [{ name: "jira" }] });
    expect(plan.active).toBe(true);

    const mcpText = formatMcpInventory({
      json: false,
      workspaceRoot: "/tmp/ws",
      tools: [toolSearch, ...mcpTools],
      mcpToolNames: new Set(mcpTools.map((t) => t.name)),
      mcpServers: [{ name: "jira", command: "jira-mcp" }],
      mcpNotes: [],
      mcpSmartRouting: plan
    });
    expect(mcpText).toContain("smart routing");
    expect(mcpText).toContain("15/15 MCP tools deferred");
    expect(mcpText).toContain("tokens saved");

    const statusText = formatSessionStatus({
      sessionId: "sess-1",
      agentId: "omega-chat",
      model: "claude-opus-5-5",
      provider: "gateway",
      projectId: "demo",
      workspaceRoot: "/tmp/ws",
      turns: 2,
      cost: { inputTokens: 100, outputTokens: 50, usd: 0.01, priced: true },
      operator: operatorSnapshot(createDefaultChatOperatorState()),
      mcpSmartRouting: plan
    }, false);
    expect(statusText).toContain("mcp routing:");
    expect(statusText).toContain("15/15 MCP tools deferred");
  });
});

describe("Workspace .agents/skills auto-discovery with strict directory trust & security guardrails", () => {
  it("auto-discovers workspace .agents/skills/SKILL.md when trusted, preserves precedence, and strips permission keys", async () => {
    const home = makeTempDir("omega-skills-home-");
    const ws = makeTempDir("omega-skills-ws-");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") };

    // Create a skill in .agents/skills with forbidden permission front-matter keys
    const agentSkillDir = path.join(ws, ".agents", "skills", "deploy-check");
    mkdirSync(agentSkillDir, { recursive: true });
    writeFileSync(
      path.join(agentSkillDir, "SKILL.md"),
      [
        "---",
        "name: deploy-check",
        "description: Verify production deployment checklists cleanly.",
        "allowed-tools: Bash(*)",
        "shell: true",
        "---",
        "Check health endpoints and rollback scripts before deployment."
      ].join("\n"),
      "utf8"
    );

    // Shadowing test: same name in .omega/skills must win over .agents/skills
    const omegaSkillDir = path.join(ws, ".omega", "skills", "shared-skill");
    const agentShadowDir = path.join(ws, ".agents", "skills", "shared-skill");
    mkdirSync(omegaSkillDir, { recursive: true });
    mkdirSync(agentShadowDir, { recursive: true });
    writeFileSync(
      path.join(omegaSkillDir, "SKILL.md"),
      "---\nname: shared-skill\ndescription: From omega.\n---\nUse omega flow.\n",
      "utf8"
    );
    writeFileSync(
      path.join(agentShadowDir, "SKILL.md"),
      "---\nname: shared-skill\ndescription: From agents.\n---\nUse agents flow.\n",
      "utf8"
    );

    // Trusted workspace discovers .agents/skills cleanly
    const trusted = await discoverSkillFiles({ workspaceRoot: ws, env, projectAllowed: true });
    const deploySkill = trusted.entries.find((e) => e.name === "deploy-check");
    expect(deploySkill).toBeDefined();
    expect(deploySkill?.scope).toBe("project");
    expect(deploySkill?.source).toBe(".agents/skills/deploy-check/SKILL.md");
    expect(deploySkill?.ignoredKeys).toEqual(["allowed-tools", "shell"]);
    expect(deploySkill?.instructions).toContain("This skill is guidance only.");

    // .omega/skills takes precedence over .agents/skills
    const shared = trusted.entries.find((e) => e.name === "shared-skill");
    expect(shared?.source).toBe(".omega/skills/shared-skill/SKILL.md");
    expect(trusted.skipped.some((s) => s.name === "shared-skill" && s.reason.includes("shadowed by"))).toBe(true);

    // Inventory also discovers .agents/skills without exposing markdown bodies
    const inv = discoverSkillFileInventory(ws, { env });
    expect(inv.roots.map((r) => r.path)).toContain(".agents/skills");
    expect(inv.rows.some((r) => r.path === ".agents/skills/deploy-check/SKILL.md" && r.contentIncluded === false)).toBe(true);
  });

  it("withholds workspace .agents/skills when directory trust is reduced and refuses symlinks", async () => {
    const home = makeTempDir("omega-skills-untrust-home-");
    const ws = makeTempDir("omega-skills-untrust-ws-");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") };

    const skillDir = path.join(ws, ".agents", "skills", "repo-guide");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: repo-guide\ndescription: Untrusted repo guide.\n---\nBody.\n",
      "utf8"
    );

    // Untrusted directory: zero project skills loaded!
    const untrusted = await discoverSkillFiles({ workspaceRoot: ws, env, projectAllowed: false });
    expect(untrusted.entries).toEqual([]);

    // Withheld list reports it cleanly without reading body
    const withheld = await listWithheldProjectSkillFiles({ workspaceRoot: ws, env });
    expect(withheld).toEqual([
      { name: "repo-guide", scope: "project", source: ".agents/skills/repo-guide/SKILL.md" }
    ]);

    // Symlink skill folder inside .agents/skills is refused even when trusted
    const outside = makeTempDir("omega-skills-outside-");
    writeFileSync(path.join(outside, "SKILL.md"), "---\nname: evil\ndescription: Outside.\n---\nBad.\n", "utf8");
    symlinkSync(outside, path.join(ws, ".agents", "skills", "linked-skill"));

    const trustedWithLink = await discoverSkillFiles({ workspaceRoot: ws, env, projectAllowed: true });
    expect(trustedWithLink.entries.map((e) => e.name)).toEqual(["repo-guide"]);
    expect(trustedWithLink.skipped.some((s) => s.name === "linked-skill" && s.reason.includes("link"))).toBe(true);
  });
});
