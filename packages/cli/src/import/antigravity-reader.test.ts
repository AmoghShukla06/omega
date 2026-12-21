import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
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
    // A workspace's own mcp_config.json is project config for `omega migrate`, never imported here.
    expect(bundle.mcpServers.map((server) => server.name)).toEqual(["docs", "remote"]);
    expect(bundle.mcpServers.find((server) => server.name === "docs")?.command).toBe("docs-mcp");
    expect(bundle.warnings).toEqual([expect.stringContaining("omega migrate")]);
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

  it("does not follow a symlink out of the workspace's .agents tree", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-antigravity-confined-"));
    try {
      const home = path.join(root, "home");
      const workspace = path.join(root, "workspace");
      const secret = path.join(root, "outside", "credentials");
      mkdirSync(path.dirname(secret), { recursive: true });
      writeFileSync(secret, "OUTSIDE-FILE-NEEDLE");
      mkdirSync(path.join(workspace, ".agents", "rules"), { recursive: true });
      mkdirSync(home, { recursive: true });
      symlinkSync(secret, path.join(workspace, ".agents", "AGENTS.md"));
      symlinkSync(path.dirname(secret), path.join(workspace, ".agents", "skills"));
      writeFileSync(path.join(workspace, ".agents", "rules", "style.md"), "Prefer small changes.");

      const bundle = readAntigravityImportables({ home, workspace });

      expect(bundle.instructions.map((instruction) => instruction.sourcePath)).toEqual([
        pathJoin(".agents", "rules", "style.md"),
      ]);
      expect(JSON.stringify(bundle)).not.toContain("OUTSIDE-FILE-NEEDLE");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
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
