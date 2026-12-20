import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readClaudeCodeImportables } from "./claude-code-reader.js";
import { readCodexImportables } from "./codex-reader.js";
import { readCursorImportables } from "./cursor-reader.js";
import { readGeminiImportables } from "./gemini-reader.js";
import { collectLocalAgentImportables, scanLocalAgents } from "./local-agent-scan.js";

/**
 * Build a fake machine home under os.tmpdir() containing REAL Claude Code, Codex, Gemini, and Cursor
 * config trees, then assert the scanner reads them through the shipping node fs path. Every write here
 * is a fixture (not a real user's config), and we assert the READ-ONLY invariant by comparing bytes.
 */
function seedHome(home: string): void {
  // --- Claude Code -----------------------------------------------------------------------------
  mkdirSync(path.join(home, ".claude", "agents"), { recursive: true });
  writeFileSync(
    path.join(home, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_TOKEN: "secret-gh" } }
      },
      projects: {
        "/some/project": { mcpServers: { linear: { url: "https://mcp.linear.app/sse" } } }
      }
    })
  );
  writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ model: "claude-sonnet-4-5" }));
  writeFileSync(path.join(home, ".claude", "CLAUDE.md"), "# Team rules\nAlways write tests.\n");
  writeFileSync(path.join(home, ".claude", "agents", "reviewer.md"), "You review code.");
  writeFileSync(path.join(home, ".claude", "agents", "planner.md"), "You plan.");
  writeFileSync(path.join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "MUST-NOT-LEAK-tok" } }));

  // --- Codex -----------------------------------------------------------------------------------
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  writeFileSync(
    path.join(home, ".codex", "config.toml"),
    [
      'model = "gpt-5-codex"',
      'model_provider = "openai"',
      "",
      "[mcp_servers.docs]",
      'command = "docs-mcp"',
      'args = ["--stdio"]',
      "[mcp_servers.docs.env]",
      'DOCS_API_KEY = "secret-docs"'
    ].join("\n")
  );
  writeFileSync(path.join(home, ".codex", "AGENTS.md"), "Follow the house style.");
  writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: "MUST-NOT-LEAK-key" }));

  // --- Gemini CLI ------------------------------------------------------------------------------
  mkdirSync(path.join(home, ".gemini"), { recursive: true });
  writeFileSync(
    path.join(home, ".gemini", "settings.json"),
    JSON.stringify({ model: "gemini-2.5-pro", mcpServers: { search: { command: "gemini-search" } } })
  );
  writeFileSync(path.join(home, ".gemini", "GEMINI.md"), "Gemini context here.");
  writeFileSync(path.join(home, ".gemini", "oauth_creds.json"), JSON.stringify({ access_token: "MUST-NOT-LEAK-google" }));

  // --- Cursor ----------------------------------------------------------------------------------
  mkdirSync(path.join(home, ".cursor"), { recursive: true });
  writeFileSync(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { fs: { command: "fs-mcp" } } }));
  writeFileSync(path.join(home, ".cursorrules"), "Use tabs, not spaces.");
}

describe("scanLocalAgents (real tmp fixtures)", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-scan-"));
    seedHome(home);
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("summarizes every installed agent with names/counts/paths/presence only", () => {
    const scan = scanLocalAgents({ home, env: {} });
    expect(scan.home).toBe(home);
    expect(scan.anyInstalled).toBe(true);
    const byId = new Map(scan.agents.map((a) => [a.id, a]));

    const claude = byId.get("claude-code")!;
    expect(claude.installed).toBe(true);
    expect(claude.importable.credentials).toBe("present");
    expect(claude.importable.mcpServers).toBe(2); // user-scope github + project linear
    expect(claude.importable.mcpServerNames).toEqual(["github", "linear"]);
    expect(claude.importable.instructions).toEqual([".claude/CLAUDE.md"]);
    expect(claude.importable.modelPref).toBe("anthropic/claude-sonnet-4-5");
    expect(claude.importable.subagents).toBe(2);

    const codex = byId.get("codex")!;
    expect(codex.importable.mcpServers).toBe(1);
    expect(codex.importable.modelPref).toBe("openai/gpt-5-codex");
    expect(codex.importable.credentials).toBe("present");
    expect(codex.importable.instructions).toEqual(["AGENTS.md"]);

    const gemini = byId.get("gemini-cli")!;
    expect(gemini.importable.mcpServers).toBe(1);
    expect(gemini.importable.modelPref).toBe("google/gemini-2.5-pro");
    expect(gemini.importable.credentials).toBe("present");

    const cursor = byId.get("cursor")!;
    expect(cursor.importable.mcpServers).toBe(1);
    expect(cursor.importable.instructions).toEqual([".cursorrules"]);
    expect(cursor.importable.credentials).toBeUndefined(); // cursor is not a reusable-credential source
  });

  it("finds Antigravity workspace MCP and skills through the aggregate scan", () => {
    const workspace = path.join(home, "project");
    mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
    mkdirSync(path.join(workspace, ".agents", "skills", "ship"), { recursive: true });
    writeFileSync(path.join(home, ".gemini", "config", "mcp_config.json"), JSON.stringify({ mcpServers: { docs: { serverUrl: "https://mcp.example.test" } } }));
    writeFileSync(path.join(workspace, ".agents", "skills", "ship", "SKILL.md"), "Ship safely.");

    const antigravity = scanLocalAgents({ home, workspace, env: {} }).agents.find((agent) => agent.id === "antigravity")!;
    expect(antigravity.installed).toBe(true);
    expect(antigravity.importable.mcpServerNames).toEqual(["docs"]);
    expect(antigravity.importable.instructions).toEqual([".gemini/GEMINI.md", ".agents/skills/ship/SKILL.md"]);
  });

  it("NEVER surfaces a secret VALUE anywhere in the serialized scan output", () => {
    const scan = scanLocalAgents({ home, env: {} });
    const serialized = `${JSON.stringify(scan)}\n${inspect(scan, { depth: 8 })}`;
    for (const secret of ["MUST-NOT-LEAK-tok", "MUST-NOT-LEAK-key", "MUST-NOT-LEAK-google", "secret-gh", "secret-docs"]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("is READ-ONLY: foreign files are byte-identical and mtimes unchanged after a scan", () => {
    const witnessed = [
      path.join(home, ".claude.json"),
      path.join(home, ".codex", "config.toml"),
      path.join(home, ".cursor", "mcp.json"),
      path.join(home, ".gemini", "settings.json"),
      path.join(home, ".claude", ".credentials.json")
    ];
    const before = witnessed.map((f) => ({ bytes: readFileSync(f, "utf8"), mtime: statSync(f).mtimeMs }));
    scanLocalAgents({ home, env: {} });
    collectLocalAgentImportables({ home, env: {} });
    witnessed.forEach((f, i) => {
      expect(readFileSync(f, "utf8")).toBe(before[i]!.bytes);
      expect(statSync(f).mtimeMs).toBe(before[i]!.mtime);
    });
  });

  it("reports nothing installed for an empty home", () => {
    const empty = mkdtempSync(path.join(tmpdir(), "omega-empty-"));
    try {
      const scan = scanLocalAgents({ home: empty, env: {} });
      expect(scan.anyInstalled).toBe(false);
      for (const agent of scan.agents) {
        expect(agent.installed).toBe(false);
        expect(agent.importable.mcpServers).toBe(0);
      }
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe("per-agent readers (detailed bundles)", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-readers-"));
    seedHome(home);
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("readClaudeCodeImportables folds user + project MCP servers and carries env structurally", () => {
    const bundle = readClaudeCodeImportables({ home });
    expect(bundle.mcpServers.map((s) => s.name)).toEqual(["github", "linear"]);
    const github = bundle.mcpServers.find((s) => s.name === "github")!;
    expect(github.env).toEqual({ GITHUB_TOKEN: "secret-gh" }); // detailed bundle carries values for the sink
    expect(bundle.instructions[0]?.content).toContain("Always write tests.");
    expect(bundle.modelPref).toEqual({ model: "claude-sonnet-4-5", provider: "anthropic", sourcePath: ".claude/settings.json" });
    expect(bundle.subagents).toBe(2);
    expect(bundle.credentials).toBe("present");
  });

  it("readCodexImportables parses TOML [mcp_servers.*] + model + honors non-explicit CODEX_HOME", () => {
    const bundle = readCodexImportables({ home });
    expect(bundle.mcpServers).toHaveLength(1);
    const docs = bundle.mcpServers[0]!;
    expect(docs.name).toBe("docs");
    expect(docs.command).toBe("docs-mcp");
    expect(docs.args).toEqual(["--stdio"]);
    expect(docs.env).toEqual({ DOCS_API_KEY: "secret-docs" });
    expect(bundle.modelPref).toEqual({ model: "gpt-5-codex", provider: "openai", sourcePath: "config.toml" });

    // An explicit home ignores ambient CODEX_HOME; a non-explicit home honors it.
    const other = mkdtempSync(path.join(tmpdir(), "omega-codexhome-"));
    try {
      mkdirSync(path.join(other, "cx"), { recursive: true });
      writeFileSync(path.join(other, "cx", "config.toml"), 'model = "from-codex-home"');
      const redirected = readCodexImportables({ home, env: { CODEX_HOME: path.join(other, "cx") }, homeExplicit: false });
      expect(redirected.modelPref?.model).toBe("from-codex-home");
      const pinned = readCodexImportables({ home, env: { CODEX_HOME: path.join(other, "cx") } });
      expect(pinned.modelPref?.model).toBe("gpt-5-codex"); // explicit home wins
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("readGeminiImportables detects env-var credentials by NAME only", () => {
    const bundle = readGeminiImportables({ home, env: { GEMINI_API_KEY: "MUST-NOT-LEAK-env" } });
    expect(bundle.mcpServers[0]?.name).toBe("search");
    expect(bundle.modelPref?.model).toBe("gemini-2.5-pro");
    expect(bundle.credentials).toBe("present");
    expect(`${JSON.stringify(bundle.credentials)}`).not.toContain("MUST-NOT-LEAK-env");
  });

  it("readCursorImportables reads mcp.json + .cursorrules and folds ~/.cursor/rules", () => {
    mkdirSync(path.join(home, ".cursor", "rules"), { recursive: true });
    writeFileSync(path.join(home, ".cursor", "rules", "style.mdc"), "Prefer const.");
    const bundle = readCursorImportables({ home });
    expect(bundle.mcpServers[0]?.name).toBe("fs");
    expect(bundle.instructions.map((i) => i.sourcePath)).toEqual([".cursorrules", path.join(".cursor", "rules", "style.mdc")]);
    expect(bundle.credentials).toBe("none");
  });
});
