import { describe, expect, it } from "vitest";
import { fixtureScanFs } from "./scan-fs.js";
import { readAntigravityImportables } from "./antigravity-reader.js";

describe("readAntigravityImportables", () => {
  it("reads MCP plus global and workspace customizations without exposing a credential store", () => {
    const home = "/fixture/home";
    const workspace = "/fixture/workspace";
    const fs = fixtureScanFs("/fixture", {
      "home/.gemini/config/mcp_config.json": JSON.stringify({
        mcpServers: {
          docs: { command: "docs-mcp", args: ["--stdio"], env: { DOCS_TOKEN: "secret" } },
          remote: { serverUrl: "https://mcp.example.test" },
        },
      }),
      "home/.gemini/config/rules/security.md":
        "---\ntrigger: always_on\n---\nKeep secrets out of logs.",
      "home/.gemini/config/workflows/review.md": "# Review\nRun the review checklist.",
      "home/.gemini/GEMINI.md": "Use the Antigravity project context.",
      "workspace/.agents/mcp_config.json": JSON.stringify({
        mcpServers: { local: { command: "workspace-mcp" }, docs: { command: "other-docs" } },
      }),
      "workspace/.agents/AGENTS.md": "Prefer small changes.",
      "workspace/.agents/skills/ship/SKILL.md": "Ship only after verification.",
    });

    const bundle = readAntigravityImportables({ home, workspace, fs });

    expect(bundle.id).toBe("antigravity");
    expect(bundle.installed).toBe(true);
    expect(bundle.credentials).toBe("none");
    expect(bundle.mcpServers.map((server) => server.name)).toEqual(["docs", "local", "remote"]);
    expect(bundle.mcpServers.find((server) => server.name === "docs")?.env).toEqual({
      DOCS_TOKEN: "secret",
    });
    expect(bundle.instructions.map((instruction) => instruction.sourcePath)).toEqual([
      pathJoin(".gemini", "GEMINI.md"),
      pathJoin(".gemini", "config", "rules", "security.md"),
      pathJoin(".gemini", "config", "workflows", "review.md"),
      ".agents/AGENTS.md",
      pathJoin(".agents", "skills", "ship", "SKILL.md"),
    ]);
  });

  it("returns an empty, not-installed bundle for an empty home", () => {
    const bundle = readAntigravityImportables({
      home: "/empty/home",
      fs: fixtureScanFs("/empty/home", {}),
    });
    expect(bundle.installed).toBe(false);
    expect(bundle.mcpServers).toEqual([]);
    expect(bundle.instructions).toEqual([]);
  });
});

function pathJoin(...parts: string[]): string {
  return parts.join("/");
}
