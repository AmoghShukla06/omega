import { describe, expect, it } from "vitest";
import type { Message } from "@omega/core";
import { createNewChatSlashCommand } from "./new-chat-surface.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const chunks: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        chunks.push(value);
        return true;
      }
    },
    text: () => chunks.join("")
  };
}

describe("new chat surface", () => {
  it("previews a bounded carry brief before changing sessions", async () => {
    const out = capture();
    let resets = 0;
    const history: Message[] = [
      { role: "user", content: "decide the migration plan" },
      { role: "assistant", content: "keep the migration backward compatible" },
      { role: "user", content: "what remains open?" },
      { role: "assistant", content: "verify the rollback path" }
    ];
    const command = createNewChatSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      resetChat: async () => { resets += 1; },
      getHistory: () => history,
      getSessionId: () => "session-source"
    });

    await command.run("/new --carry --json", undefined as never);

    const parsed = JSON.parse(out.text()) as { newCarry: { protocol: string; status: string; brief: string; next: string } };
    expect(parsed.newCarry).toMatchObject({
      protocol: "omega-chat-new-carry/v0",
      status: "preview",
      next: "/new --carry --brief <edited brief> --json"
    });
    expect(parsed.newCarry.brief).toContain("Source session: session-source");
    expect(parsed.newCarry.brief).toContain("> verify the rollback path");
    expect(resets).toBe(0);
  });

  it("seeds the reviewed carry brief into a new session", async () => {
    const out = capture();
    let carried: string | undefined;
    const command = createNewChatSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      resetChat: async (brief) => {
        carried = brief;
        return {
          kind: "carried" as const,
          sessionId: "session-new",
          recordId: "record-new",
          preserved: { sessionId: "session-source", turns: 4 },
          brief: brief!
        };
      }
    });

    await command.run("/new --carry --brief Goal: ship the rollback fix --json", undefined as never);

    expect(carried).toBe("Goal: ship the rollback fix");
    expect(JSON.parse(out.text())).toMatchObject({
      new: {
        modelTurn: false,
        reset: {
          mode: "carried",
          sessionId: "session-new",
          preservedSessionId: "session-source",
          preservedTurns: 4,
          brief: "Goal: ship the rollback fix",
          resume: "/resume session-source"
        }
      }
    });
  });

  it("rejects a carry flag without a brief value only after preview is bypassed", async () => {
    const out = capture();
    const command = createNewChatSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      resetChat: async () => undefined
    });

    await command.run("/new --carry --brief --json", undefined as never);

    expect(JSON.parse(out.text())).toEqual({
      commandError: expect.objectContaining({
        reason: "unexpected-arguments",
        args: "--carry --brief --json"
      })
    });
  });

  it("threads workflow cockpit evidence through new-chat reset receipts", async () => {
    const out = capture();
    let resets = 0;
    const command = createNewChatSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      resetChat: async () => { resets += 1; },
      getLastWorkflowReceipt: newWorkflowReceipt
    });

    await command.run("/new --json", undefined as never);

    const parsed = JSON.parse(out.text()) as {
      new: {
        protocol: string;
        modelTurn: boolean;
        workflowCleared: boolean;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(parsed.new).toMatchObject({
      protocol: "omega-chat-new/v0",
      modelTurn: false,
      workflowCleared: true,
      workflow: {
        summary: "needs setup: next action Inspect /new --json before claiming new context readiness.",
        blocker: "needs setup: next action Inspect /new --json before claiming new context readiness.",
        last: { available: true }
      }
    });
    expect(resets).toBe(1);

    const human = capture();
    const humanCommand = createNewChatSlashCommand({
      io: { stdout: human.stdout },
      json: false,
      resetChat: async () => { resets += 1; },
      getLastWorkflowReceipt: newWorkflowReceipt
    });

    await humanCommand.run("/reset", undefined as never);

    expect(human.text()).toContain("Prior workflow: needs setup: next action Inspect /new --json before claiming new context readiness.");
    expect(human.text()).toContain("inspect=/route last --json");
    expect(human.text()).toContain("control=/route elastic|auto|direct|organism|society");
    expect(human.text()).toContain("Workflow receipt cleared for new chat context.");
  });
});

function newWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "new chat reset integration work",
      signalCount: 3,
      signals: ["new", "reset", "workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-new",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /new --json before claiming new context readiness."]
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
