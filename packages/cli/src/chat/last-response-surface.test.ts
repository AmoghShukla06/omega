import type { Message } from "@omega/core";
import { describe, expect, it } from "vitest";
import { stripDebugReceiptLinesUnless } from "./debug-receipt-lines.js";
import { createLastResponseSlashCommand } from "./last-response-surface.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

describe("last response slash command", () => {
  it("renders the latest assistant response for humans", () => {
    const h = harness([
      { role: "user", content: "first" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "second" },
      { role: "assistant", content: "second answer" }
    ]);

    h.command.run("/last", undefined as never);

    expect(h.output()).toContain("last assistant response (turn 2, 13 chars):");
    expect(h.output()).toContain("second answer");
    expect(h.output()).toContain("Next: /copy --json | /save <path> --json | /retry");
  });

  it("emits a typed JSON receipt with content included", () => {
    const h = harness([
      { role: "user", content: "question" },
      { role: "assistant", content: "answer body" }
    ]);

    h.command.run("/response --json", undefined as never);

    expect(jsonLine(h.output(), "lastResponse").lastResponse).toMatchObject({
      protocol: "omega-chat-last-response/v0",
      command: "/last",
      invokedAs: "/response",
      ok: true,
      status: "available",
      source: "latest-assistant-message",
      assistant: {
        historyIndex: 2,
        turn: 1,
        chars: "answer body".length,
        contentIncluded: true,
        content: "answer body"
      },
      execution: {
        modelTurn: false,
        pendingTurnQueued: false
      },
      safety: {
        runsShell: false,
        liveNetwork: false,
        writesWorkspace: false,
        readsWorkspace: false,
        readsSecrets: false
      }
    });
  });

  it("falls back to the tracked latest assistant message when history is empty", () => {
    const h = harness([], "tracked answer");

    h.command.run("/answer --json", undefined as never);

    expect(jsonLine(h.output(), "lastResponse").lastResponse).toMatchObject({
      ok: true,
      status: "available",
      invokedAs: "/answer",
      assistant: {
        chars: "tracked answer".length,
        content: "tracked answer"
      }
    });
  });

  it("threads workflow cockpit evidence through JSON, human, and empty receipts", () => {
    const json = harness([
      { role: "user", content: "question" },
      { role: "assistant", content: "answer body" }
    ], "", workflowReceipt);

    json.command.run("/answer --json", undefined as never);

    const parsed = jsonLine(json.output(), "lastResponse") as {
      lastResponse: {
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
        execution: { modelTurn: boolean; pendingTurnQueued: boolean };
      };
    };
    expect(parsed.lastResponse).toMatchObject({
      workflow: {
        summary: "needs setup: next action Inspect /last --json before claiming response handoff readiness.",
        blocker: "needs setup: next action Inspect /last --json before claiming response handoff readiness.",
        last: { available: true }
      },
      execution: { modelTurn: false, pendingTurnQueued: false }
    });

    const human = harness([
      { role: "user", content: "question" },
      { role: "assistant", content: "answer body" }
    ], "", workflowReceipt);
    human.command.run("/last", undefined as never);
    expect(human.output()).toContain("workflow needs setup: next action Inspect /last --json before claiming response handoff readiness.");
    expect(human.output()).toContain("inspect=/route last --json | control=/route");

    const emptyHuman = harness([], "", workflowReceipt);
    emptyHuman.command.run("/last", undefined as never);
    expect(emptyHuman.output()).toContain("Workflow: needs setup: next action Inspect /last --json");

    const empty = harness([], "", workflowReceipt);
    empty.command.run("/last-reply --json", undefined as never);
    const emptyJson = jsonLine(empty.output(), "lastResponse") as {
      lastResponse: { workflow: { summary: string; blocker?: string; last: { available: boolean } } };
    };
    expect(emptyJson.lastResponse.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /last --json before claiming response handoff readiness.",
      blocker: "needs setup: next action Inspect /last --json before claiming response handoff readiness.",
      last: { available: true }
    });
  });

  it("shows the route line, not task-tree diagnostics, after a plain turn (sl-B13)", () => {
    const plain = (): ChatWorkflowTurnReceipt => ({
      ...workflowReceipt(),
      routeMode: "direct",
      classifier: { ...workflowReceipt().classifier!, route: "direct" },
      execution: { modelTurn: true, taskTree: { expected: false, toolCalled: false } }
    } as ChatWorkflowTurnReceipt);
    const h = harness([
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" }
    ], "", plain);
    h.command.run("/last", undefined as never);
    expect(h.output()).not.toContain("task-tree: expected no; called no");
    expect(h.output()).toMatch(/workflow route: .*\| inspect=\/route last --json/u);
  });

  it("keeps the workflow line out of default output and shows it under /verbose", () => {
    const plain = (): ChatWorkflowTurnReceipt => ({
      ...workflowReceipt(),
      routeMode: "direct",
      classifier: { ...workflowReceipt().classifier!, route: "direct" },
      execution: { modelTurn: true, taskTree: { expected: false, toolCalled: false } }
    } as ChatWorkflowTurnReceipt);
    for (const messages of [[{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }] as Message[], [] as Message[]]) {
      for (const receipt of [plain, workflowReceipt]) {
        const h = harness(messages, "", receipt);
        h.command.run("/last", undefined as never);
        const shown = stripDebugReceiptLinesUnless(h.output(), { verbose: false, env: {} });
        expect(shown).not.toMatch(/workflow/iu);
        expect(shown).not.toContain("inspect=");
        const verbose = stripDebugReceiptLinesUnless(h.output(), { verbose: true, env: {} });
        expect(verbose).toContain("inspect=/route last --json");
        expect(verbose).not.toContain("task-tree: expected no");
      }
    }
  });

  it("reports an empty response without starting a model turn", () => {
    const h = harness([]);

    h.command.run("/last-reply --json", undefined as never);

    expect(jsonLine(h.output(), "lastResponse").lastResponse).toMatchObject({
      ok: false,
      status: "empty",
      reason: "no_assistant_reply",
      invokedAs: "/last-reply",
      execution: {
        modelTurn: false,
        pendingTurnQueued: false
      }
    });
  });

  it("rejects unexpected args", () => {
    const h = harness([{ role: "assistant", content: "answer" }]);

    h.command.run("/last now --json", undefined as never);

    expect(jsonLine(h.output(), "commandError").commandError).toMatchObject({
      protocol: "omega-chat-command-error/v0",
      input: "/last now --json",
      token: "/last",
      reason: "invalid-arguments",
      args: "now --json",
      detail: "/last accepts only --json"
    });
  });
});

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "last response integration work",
      signalCount: 3,
      signals: ["last", "response", "handoff"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-last",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /last --json before claiming response handoff readiness."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        organCoverage: {
          externalResearchNodeCount: 1,
          runtimeOrganNodeCount: 1,
          capabilityMapNodeCount: 1,
          coveredNodeCount: 3,
          coveredOrgans: ["external research", "runtime organs", "capability map"],
          fullStackOrganCoverage: true
        }
      }
    }
  };
}

function harness(history: Message[], latest = "", getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined) {
  const chunks: string[] = [];
  const command = createLastResponseSlashCommand({
    io: { stdout: { write: (value: string) => { chunks.push(value); return true; } } },
    json: false,
    getText: () => latest,
    getHistory: () => history,
    ...(getLastWorkflowReceipt !== undefined ? { getLastWorkflowReceipt } : {})
  });
  return {
    command,
    output: () => chunks.join("")
  };
}

function jsonLine(output: string, key: string): Record<string, unknown> {
  const line = output.split("\n").find((candidate) => candidate.startsWith(`{"${key}":`));
  expect(line).toBeDefined();
  return JSON.parse(line!) as Record<string, unknown>;
}
