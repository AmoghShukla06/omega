import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const PAGE = readFileSync(
  path.join(REPO_ROOT, "docs/public-docs/reference/support-matrix.md"),
  "utf8",
);

function repoFile(relative: string): string {
  return readFileSync(path.join(REPO_ROOT, relative), "utf8");
}

describe("the support matrix", () => {
  it("is a ready reference page with the complete lifecycle columns", () => {
    expect(PAGE.split("\n")[1]).toBe(
      "<!-- page: type=reference status=ready applies-to=sdk,cli -->",
    );
    for (const heading of ["Launch", "Status and readiness", "Questions", "Resume", "Usage"]) {
      expect(PAGE).toContain(`| ${heading} |`);
    }
  });

  it("does not claim vendor adapters where the code only has generic execution", () => {
    expect(PAGE).toContain("| Gemini CLI | generic command adapter only |");
    expect(PAGE).toContain("| OpenCode | generic command adapter only |");
    expect(PAGE).toContain("| Aider | generic command adapter only |");
    expect(PAGE).toContain("| ACP client | Omega does not currently provide a client or registry");
    expect(PAGE).toContain("| Codex CLI | no external CLI adapter |");
    expect(PAGE).not.toMatch(/\| (Gemini CLI|OpenCode|Aider|Codex CLI) \| yes \|/u);
  });

  it("binds the native and generic claims to their implementation surfaces", () => {
    const providerNames = repoFile("packages/cli/src/code-worker-provider-names.ts");
    const claudeRoute = repoFile("packages/cli/src/code-worker-claude-code-route.ts");
    const adapterDocs = repoFile("docs/public-docs/integrations/tools/code-workers.md");
    const acpServer = repoFile("packages/agent-server/src/acp-server.ts");

    expect(providerNames).toContain('"claude-code"');
    expect(providerNames).toContain('"codex"');
    expect(PAGE).toContain("| Codex provider | yes, with `--provider codex` |");
    expect(providerNames).not.toContain('"gemini"');
    expect(providerNames).not.toContain('"opencode"');
    expect(providerNames).not.toContain('"aider"');
    expect(claudeRoute).toContain("CLAUDE_CODE_PROVIDER");
    expect(claudeRoute).toContain("runClaudeCodeCodeWorker");
    expect(adapterDocs).toContain("Adapters preconfigured for specific vendor CLIs | no");
    expect(acpServer).toContain("Omega Agent Client Protocol (ACP) Server");
    expect(PAGE).toContain("`@omega/code-worker-adapter`");
    expect(PAGE).toContain("`omega acp`");
  });

  it("distinguishes repository and issue-tracker tools from worker adapters", () => {
    for (const file of [
      "packages/core/src/connectors/github.ts",
      "packages/core/src/connectors/gitlab.ts",
      "packages/core/src/connectors/jira-linear.ts",
    ]) {
      expect(repoFile(file).length).toBeGreaterThan(500);
    }
    expect(PAGE).toContain("These are model tools, not code-agent process adapters.");
    expect(PAGE).toContain("| Linear | yes | yes, behind approval |");
    expect(PAGE).toContain("| Jira Cloud | yes | yes, behind approval |");
  });
});
