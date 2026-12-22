import { describe, expect, it } from "vitest";
import { authCommand } from "./auth-command.js";
import { classifyMcpFailure } from "./chat/mcp-failure-hints.js";
import { createPromptWorkflowSlashCommands, type PromptWorkflowSlashContext } from "./chat/prompt-workflow-surface.js";

function capture(): { stdout: { write(value: string): boolean }; text: () => string } {
  const output: string[] = [];
  return { stdout: { write: (value: string): boolean => { output.push(value); return true; } }, text: () => output.join("") };
}

const server = { name: "notion", command: "notion-mcp", placeholderEnvKeys: ["NOTION_TOKEN"] };

describe("CREDSTORE REDACTBASIS approved copy", () => {
  it("RB-OMEGA-0345: auth help states stored-preview suffix limits", async () => {
    const out = capture();
    expect(await authCommand(["--help"], { stdout: out.stdout, env: {} })).toBe(0);
    expect(out.text().split("\n")).toContain("  status                                   show configured backends; stored credential previews show at most the final four characters (values shorter than eight show no tail)");
  });

  it("RB-OMEGA-0351: missing MCP key guidance scopes masking and local storage", () => {
    const hint = classifyMcpFailure(server, "server exited before responding", {});
    expect(hint.kind).toBe("needs-key");
    expect(hint.headline).toContain("fastest: /mcp key NOTION_TOKEN (input masked; saved locally for MCP authentication)");
  });

  it("RB-OMEGA-0352: rejected MCP key guidance scopes masking and local storage", () => {
    const hint = classifyMcpFailure(server, "MCP HTTP 401: Unauthorized", { NOTION_TOKEN: "fixture-not-a-credential" });
    expect(hint.kind).toBe("needs-key");
    expect(hint.headline).toContain("NOTION_TOKEN may be wrong or expired · update it: /mcp key NOTION_TOKEN (input masked; saved locally for MCP authentication)");
  });

  it("RB-OMEGA-0355: queued workflow states distinct tool-result and session-save masking", async () => {
    const out = capture();
    const ctx: PromptWorkflowSlashContext = { pendingTurnInput: undefined };
    const commands = createPromptWorkflowSlashCommands<PromptWorkflowSlashContext>({ io: { stdout: out.stdout }, json: false });
    const branch = commands.find((command) => command.name === "/branch");
    expect(branch).toBeDefined();
    await branch!.run("/branch feature/redactbasis-copy", ctx);
    expect(ctx.pendingTurnInput).toBeDefined();
    expect(out.text().split("\n")).toContain("  safety: nothing has executed; sandbox and approval gates apply. Tool results reach the model with secret-named fields and scanSecretsAndPii secret findings masked; session saves also mask selected credential values of at least eight characters.");
  });
});
