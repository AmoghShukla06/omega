import { createOmega, type LocalSandbox, type ModelProvider } from "@omega/core";
import { describe, expect, it } from "vitest";
import { approvalDeclineMetadata, approvalDeclineReason } from "./approval-decline-copy.js";
import { makeChatApproveTool, requestChatConfirmationOutcome } from "./approval-gate.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";
import { renderToolResultCard } from "./stream-records.js";
import { previewToolResult } from "./tui/tool-output-preview.js";
import type { ChatConfirmRequest } from "./types.js";

const request: ChatConfirmRequest = {
  command: "run_orchestration_script",
  risk: "high",
  factor: "orchestration_script",
  grants: [],
};

describe("G3: missing interactive approval channel", () => {
  it("reports a stable no_interactive_channel cause instead of an operator denial", async () => {
    const outcome = await requestChatConfirmationOutcome({}, false, request);

    expect(outcome).toEqual({ approved: false, cause: "no_interactive_channel" });
    expect(
      approvalDeclineReason(
        "the orchestration script",
        outcome.cause,
        "Declined: the operator did not approve the orchestration script.",
      ),
    ).toContain("no interactive channel was available");
    expect(
      approvalDeclineReason(
        "the orchestration script",
        outcome.cause,
        "Declined: the operator did not approve the orchestration script.",
      ),
    ).toContain(
      "Rerun the same omega chat command (for example, `omega chat --orchestration-scripts`) in an interactive terminal (TTY)",
    );
    expect(approvalDeclineMetadata(outcome.cause)).toEqual({
      metadata: { declineCause: "no_interactive_channel" },
    });
  });

  it("shows the refusal and terminal command on both orchestration-script cards", async () => {
    const tool = createOrchestrationScriptTool({
      permissionMode: () => "default",
      getLauncher: () => {
        throw new Error("a refused call must not reach the launcher");
      },
      getSubagents: () => [],
      openJournal: () => {
        throw new Error("a refused call must not open a journal");
      },
      host: createInlineInterpreterHost(),
      env: {},
    });
    const provider: ModelProvider = {
      id: "no-interactive-channel-fixture",
      supports: ["text"],
      async generate({ messages }) {
        if (messages.some((message) => message.role === "tool"))
          return { content: "Fixture complete." };
        return {
          content: "",
          toolCalls: [{ id: "piped-script", name: tool.name, arguments: { script: "return 1;" } }],
        };
      },
    };
    const sandbox = { root: "/work" } as unknown as LocalSandbox;
    const approveTool = makeChatApproveTool({ env: {} }, false, sandbox, false, () => []);
    const app = createOmega({
      providers: [provider],
      tools: [tool],
      approveTool,
      approvalRiskThreshold: "high",
    });
    const run = await app.runtime.run(
      {
        id: "fixture",
        name: "Fixture",
        model: provider.id,
        instructions: "Check fixture",
        tools: [tool.name],
      },
      { input: "Run the fixture script" },
    );
    const result = run.toolResults[0]!;
    expect(result).toMatchObject({
      ok: false,
      metadata: { approval: { metadata: { declineCause: "no_interactive_channel" } } },
    });
    for (const card of [renderToolResultCard(result), previewToolResult(result).output]) {
      const words = card.replace(/│/gu, " ").replace(/\s+/gu, " ");
      expect.soft(words).toContain("no_interactive_channel");
      expect
        .soft(words)
        .toContain(
          "Rerun the same omega chat command (for example, `omega chat --orchestration-scripts`) in an interactive terminal (TTY)",
        );
      expect.soft(words).not.toContain("asked for your confirmation");
    }
  });

  it("keeps a real operator deny distinct", () => {
    expect(approvalDeclineReason("the orchestration script", "denied", "legacy")).toBe(
      "Declined: the operator chose deny on the approval prompt for the orchestration script. The script did not run. To run it, ask again in the chat and the approval card opens again.",
    );
  });
});
