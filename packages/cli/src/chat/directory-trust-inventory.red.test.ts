/**
 * RED (s3trust): a trust prompt lists what the folder brings, grouped and counted: instruction files, skills, MCP
 * servers, hooks and approval settings, by name. No file contents and no env values.
 *
 * At 9ec32be4 no such list exists (the card names the risks and the scope only), so every case here fails there. The
 * list comes from the loaders' own discovery: a file or folder the loader refuses is absent from it.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { INVENTORY_SECRET_MARKERS, emptyInventoryFixture, inventoryFixture, toolsInventoryFixture, type InventoryFixture } from "./directory-trust-inventory.test-helper.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";

const fixtures: InventoryFixture[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});
function made(fixture: InventoryFixture): InventoryFixture {
  fixtures.push(fixture);
  return fixture;
}

const inventoryModule = "./directory-trust-inventory.js";
async function load(): Promise<typeof import("./directory-trust-inventory.js")> {
  return (await import(/* @vite-ignore */ inventoryModule)) as typeof import("./directory-trust-inventory.js");
}

describe("trust inventory: what a folder brings", () => {
  // The first import reads the loaders' module graph, which is slow on a loaded host.
  beforeAll(async () => {
    await load().catch(() => undefined); // at the base the module is missing: each case then fails on its own
  }, 120_000);

  it("groups and counts instruction files, skills, MCP servers, hooks and approval settings by name", async () => {
    const { buildDirectoryTrustInventory } = await load();
    const { workspace, env } = made(inventoryFixture());
    const inventory = await buildDirectoryTrustInventory({ workspaceRoot: workspace, env });
    const byKind = Object.fromEntries(inventory.groups.map((group) => [group.kind, group]));
    expect(inventory.groups.map((group) => group.kind)).toEqual(["instructions", "skills", "mcpServers", "hooks", "approvalSettings", "tools"]);
    expect(byKind.instructions?.items).toEqual(["AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md"]);
    expect([...(byKind.skills?.items ?? [])].sort()).toEqual(["deploy-check", "evil [31mred", "lint-fix", "release-notes"]);
    expect(byKind.mcpServers?.items).toEqual(["repo-db", "docs-search"]);
    expect(byKind.mcpServers?.note).toMatch(/user config/);
    expect(byKind.mcpServers?.notLoaded).toBe(true);
    expect(byKind.hooks?.items).toEqual([]);
    expect(byKind.hooks?.note).toBe("no workspace hooks configured in .omega/hooks.json");
    expect(byKind.approvalSettings?.items).toEqual([".omega/approval-rules.json (1 rule)", ".omega/chat.config.json preactionDeny"]);
    expect(byKind.approvalSettings?.note).toMatch(/fail verification on this machine/);
    expect(inventory.total).toBe(3 + 4 + 2 + 0 + 2);
  });

  it("leaves out what the loaders refuse: an instruction file linked outside the folder, a dot-folder and a linked skill folder", async () => {
    const { buildDirectoryTrustInventory } = await load();
    const { workspace, env } = made(inventoryFixture());
    const inventory = await buildDirectoryTrustInventory({ workspaceRoot: workspace, env });
    const all = inventory.groups.flatMap((group) => group.items);
    expect(all).not.toContain("GEMINI.md");
    expect(all).not.toContain(".hidden");
    expect(all).not.toContain("linked");
  });

  it("shows no file contents, env values, MCP commands, rule patterns or escape bytes", async () => {
    const { buildDirectoryTrustInventory, directoryTrustInventoryJson, directoryTrustInventoryLines } = await load();
    const { workspace, env } = made(inventoryFixture());
    const inventory = await buildDirectoryTrustInventory({ workspaceRoot: workspace, env });
    const printed = [
      JSON.stringify(inventory),
      JSON.stringify(directoryTrustInventoryJson(inventory)),
      directoryTrustInventoryLines(inventory, { width: 80 }).join("\n")
    ].join("\n");
    for (const marker of [...INVENTORY_SECRET_MARKERS, "OUTSIDE-FILE-MARKER"]) expect(printed).not.toContain(marker);
    expect(printed).not.toContain("\u001b");
  });

  it("prints a heading with the total and one counted line per group, wrapped at the width", async () => {
    const { buildDirectoryTrustInventory, directoryTrustInventoryLines } = await load();
    const { workspace, env } = made(inventoryFixture());
    const inventory = await buildDirectoryTrustInventory({ workspaceRoot: workspace, env });
    const wide = directoryTrustInventoryLines(inventory);
    expect(wide[0]).toBe("Loads from this folder (9 items):");
    expect(wide).toContain("  instruction files (3): AGENTS.md, CLAUDE.md, .github/copilot-instructions.md");
    expect(wide).toContain("  hooks (0): none · no workspace hooks configured in .omega/hooks.json");
    expect(wide.find((line) => line.startsWith("  MCP servers (2): repo-db, docs-search"))).toBeDefined();
    for (const width of [80, 60, 40]) {
      const lines = directoryTrustInventoryLines(inventory, { width });
      expect(lines.every((line) => line.length <= width), `width ${width}: ${lines.join(" | ")}`).toBe(true);
      expect(lines.join(" ").replace(/\s+/g, " ")).toContain("deploy-check");
    }
  });

  it("says a folder with nothing to load brings nothing, in one heading", async () => {
    const { buildDirectoryTrustInventory, directoryTrustInventoryLines } = await load();
    const { workspace, env } = made(emptyInventoryFixture());
    const inventory = await buildDirectoryTrustInventory({ workspaceRoot: workspace, env });
    expect(inventory.total).toBe(0);
    expect(directoryTrustInventoryLines(inventory)).toEqual([
      "Loads from this folder: nothing (no instruction files, skills, MCP servers, hooks, approval settings or tools)"
    ]);
  });

  it("lists workspace agents, repository slash commands, saved workflows, scheduled tasks and setup.projectInstructions", async () => {
    const { buildDirectoryTrustInventory, directoryTrustInventoryLines } = await load();
    const { workspace, env } = made(toolsInventoryFixture());
    const inventory = await buildDirectoryTrustInventory({ workspaceRoot: workspace, env });
    const byKind = Object.fromEntries(inventory.groups.map((group) => [group.kind, group]));
    expect(byKind.instructions?.items).toEqual([".omega/chat.config.json setup.projectInstructions"]);
    // Behaviour cell (invfix), moved to what the loaders load. Main's L4f finding: "The inventory counts
    // exactly what the loaders load." A folder with no decision runs reduced (`directoryTrustAllowsRelaxations` is
    // `trusted && chainOk`), and `loadWorkspaceSubagents` and `loadSavedWorkflows` read nothing there, so the group
    // lists neither and says why. The agent and the workflow are listed once the folder is trusted, below. Paired
    // with directory-trust-inventory-loader.red.test.ts.
    expect(byKind.tools?.items).toEqual(["command /user:deploy", "scheduled tasks (.omega/scheduled-tasks.json)"]);
    expect(byKind.tools?.note).toMatch(/runs reduced, so its workspace agents and saved workflows are not read/);

    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "s", env });
    const trusted = await buildDirectoryTrustInventory({ workspaceRoot: workspace, env });
    const trustedTools = trusted.groups.find((group) => group.kind === "tools");
    expect(trustedTools?.items).toEqual(["agent helper", "command /user:deploy", "workflow /release", "scheduled tasks (.omega/scheduled-tasks.json)"]);
    expect(trustedTools?.note).toBeUndefined();
    const printed = [inventory, trusted].map((entry) => `${JSON.stringify(entry)}\n${directoryTrustInventoryLines(entry, { width: 80 }).join("\n")}`).join("\n");
    for (const marker of ["AGENT-BODY-MARKER", "SLASH-PROMPT-MARKER", "CONFIG-PROMPT-MARKER"]) expect(printed).not.toContain(marker);

    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "reduced", sessionId: "s", env });
    const reduced = await buildDirectoryTrustInventory({ workspaceRoot: workspace, env });
    const tools = reduced.groups.find((group) => group.kind === "tools");
    expect(tools?.items).toEqual(["command /user:deploy", "scheduled tasks (.omega/scheduled-tasks.json)"]);
    expect(tools?.note).toMatch(/runs reduced, so its workspace agents and saved workflows are not read/);
  });
});
