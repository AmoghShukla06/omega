import type { Message } from "@omega/core";
import { describe, expect, it } from "vitest";
import { createRetrySlashCommand, type RetrySlashContext } from "./retry-surface.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

describe("retry slash command", () => {
  it("queues the latest user message as a new model turn", () => {
    const h = harness([
      { role: "user", content: "first request" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "second request" },
      { role: "assistant", content: "second answer" }
    ]);

    h.command.run("/retry", h.ctx);

    expect(h.ctx.pendingTurnInput).toBe("second request");
    expect(h.output()).toContain("retry recovery: queued fresh attempt from turn 2");
    expect(h.output()).toContain("target  second request");
    expect(h.output()).toContain("run     /retry - start a fresh model turn from this target");
    expect(h.output()).toContain("preview /retry --json - show the replay target without starting a model turn");
    expect(h.output()).toContain("policy  no automatic replay; /retry appends a new attempt and leaves prior transcript intact");
  });

  it("replaces only the latest assistant turn when requested", async () => {
    const history: Message[] = [
      { role: "user", content: "first request" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "second request" },
      { role: "assistant", content: "bad answer" }
    ];
    const h = harness(history);
    let replacementIndex: number | undefined;
    const output: string[] = [];
    const command = createRetrySlashCommand<RetrySlashContext>({
      io: { stdout: { write: (value: string) => { output.push(value); return true; } } },
      json: false,
      getHistory: () => history,
      replaceLatestTurn: ({ historyIndex }) => {
        replacementIndex = historyIndex;
        history.splice(historyIndex);
        return true;
      }
    });

    await command.run("/retry --replace --json", h.ctx);

    expect(replacementIndex).toBe(3);
    expect(history.map((message) => message.content)).toEqual(["first request", "first answer", "second request"]);
    expect(h.ctx.pendingTurnInput).toBe("second request");
    expect(JSON.parse(output.join(""))).toMatchObject({
      retry: { mode: "latest-user-turn-replaced", execution: { historyMutation: "replace-latest-attempt" } }
    });
  });

  it("previews retry as JSON without queuing a turn", () => {
    const h = harness([
      { role: "user", content: "retry this important request" },
      { role: "assistant", content: "old answer" }
    ]);

    h.command.run("/again --json", h.ctx);

    expect(h.ctx.pendingTurnInput).toBeUndefined();
    expect(jsonLine(h.output(), "retry").retry).toMatchObject({
      protocol: "omega-chat-retry/v0",
      command: "/retry",
      invokedAs: "/again",
      ok: true,
      status: "preview",
      mode: "latest-user-turn",
      replay: {
        historyIndex: 1,
        turn: 1,
        chars: "retry this important request".length,
        excerpt: "retry this important request",
        promptIncluded: false
      },
      execution: {
        modelTurn: false,
        pendingTurnQueued: false,
        historyMutation: "append-new-attempt"
      },
      safety: {
        runsShell: false,
        liveNetwork: false,
        writesWorkspace: false,
        readsWorkspace: false,
        readsSecrets: false
      },
      recovery: {
        afterFailure: true,
        commands: ["/retry", "/retry --json", "/history --json", "/last", "/rewind 1 --json", "/status --json", "/activity --json", "/now --json"],
        commandOnlyPreview: "/retry --json",
        card: expect.objectContaining({
          protocol: "omega-chat-retry-recovery-card/v0",
          title: "Retry recovery",
          state: "preview",
          target: {
            historyIndex: 1,
            turn: 1,
            chars: "retry this important request".length,
            excerpt: "retry this important request"
          },
          primary: expect.objectContaining({ command: "/retry", startsModelTurn: true }),
          preview: expect.objectContaining({ command: "/retry --json", startsModelTurn: false }),
          inspect: ["/history --json", "/last", "/status --json", "/activity --json", "/now --json"],
          editHistory: "/rewind 1 --json",
          automaticReplay: false
        })
      }
    });
  });

  it("threads workflow cockpit evidence through preview, queued, and unavailable retry receipts", () => {
    const preview = harness([
      { role: "user", content: "retry this organism task" },
      { role: "assistant", content: "old answer" }
    ], workflowReceipt);

    preview.command.run("/retry --json", preview.ctx);

    expect(preview.ctx.pendingTurnInput).toBeUndefined();
    const previewJson = jsonLine(preview.output(), "retry") as {
      retry: {
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
        execution: { modelTurn: boolean; pendingTurnQueued: boolean };
      };
    };
    expect(previewJson.retry).toMatchObject({
      workflow: {
        summary: "needs setup: next action Inspect /retry --json before replaying organism work.",
        blocker: "needs setup: next action Inspect /retry --json before replaying organism work.",
        last: { available: true }
      },
      execution: { modelTurn: false, pendingTurnQueued: false }
    });

    const queued = harness([
      { role: "user", content: "retry this organism task" },
      { role: "assistant", content: "old answer" }
    ], workflowReceipt);
    queued.command.run("/retry", queued.ctx);
    expect(queued.ctx.pendingTurnInput).toBe("retry this organism task");
    expect(queued.output()).toContain("workflow needs setup: next action Inspect /retry --json before replaying organism work.");
    expect(queued.output()).toContain("inspect=/route last --json");
    expect(queued.output()).toContain("control=/route elastic|auto|direct|organism|society");

    const unavailable = harness([], workflowReceipt);
    unavailable.command.run("/retry --json", unavailable.ctx);
    const unavailableJson = jsonLine(unavailable.output(), "retry") as {
      retry: { workflow: { summary: string; blocker?: string; last: { available: boolean } } };
    };
    expect(unavailableJson.retry.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /retry --json before replaying organism work.",
      blocker: "needs setup: next action Inspect /retry --json before replaying organism work.",
      last: { available: true }
    });
  });

  it("reports unavailable when no user turn exists", () => {
    const h = harness([]);

    h.command.run("/retry --json", h.ctx);

    expect(h.ctx.pendingTurnInput).toBeUndefined();
    expect(jsonLine(h.output(), "retry").retry).toMatchObject({
      protocol: "omega-chat-retry/v0",
      ok: false,
      status: "unavailable",
      reason: "no_user_turn",
      execution: {
        modelTurn: false,
        pendingTurnQueued: false,
        historyMutation: "none"
      },
      next: ["Ask a question first", "/history --json", "/activity --json", "/now --json", "/help retry"]
    });
  });

  it("rejects unexpected arguments before queuing", () => {
    const h = harness([{ role: "user", content: "hello" }]);

    h.command.run("/regenerate now --json", h.ctx);

    expect(h.ctx.pendingTurnInput).toBeUndefined();
    expect(jsonLine(h.output(), "commandError").commandError).toMatchObject({
      protocol: "omega-chat-command-error/v0",
      input: "/regenerate now --json",
      token: "/regenerate",
      reason: "invalid-arguments",
      args: "now --json",
      detail: "/retry accepts --replace and --json"
    });
  });

  // the completion gate is stored as a user-role row; it is not the user's request.
  const GATE_TEXT = "[implementation completion gate]\nThe first successful workspace mutation followed 4 completed tool results.";

  it("skips a tagged completion-gate row and numbers the target as /history does", () => {
    const h = harness([
      { role: "user", content: "first request" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "add a --strict flag to the parser" },
      { role: "assistant", content: "editing parser.ts" },
      { role: "user", content: GATE_TEXT, metadata: { omegaSyntheticTurn: "steering" } },
      { role: "assistant", content: "audited; done" }
    ]);

    h.command.run("/retry --json", h.ctx);
    expect(jsonLine(h.output(), "retry").retry).toMatchObject({
      status: "preview",
      replay: { historyIndex: 3, turn: 2, chars: "add a --strict flag to the parser".length, excerpt: "add a --strict flag to the parser" }
    });

    h.command.run("/retry", h.ctx);
    expect(h.ctx.pendingTurnInput).toBe("add a --strict flag to the parser");
    expect(h.output()).toContain("queued fresh attempt from turn 2");
    expect(h.output()).not.toContain("implementation completion gate");
  });

  it("skips an untagged gate row restored from an older transcript", () => {
    const h = harness([
      { role: "user", content: "add a --strict flag to the parser" },
      { role: "assistant", content: "editing parser.ts" },
      { role: "user", content: GATE_TEXT },
      { role: "assistant", content: "audited; done" }
    ]);

    h.command.run("/retry", h.ctx);

    expect(h.ctx.pendingTurnInput).toBe("add a --strict flag to the parser");
    expect(h.output()).toContain("queued fresh attempt from turn 1");
  });

  it("skips a row tagged as synthetic even when its header is not a known steering header", () => {
    const h = harness([
      { role: "user", content: "summarise the log" },
      { role: "assistant", content: "summary" },
      { role: "user", content: "[some future controller note]\nkeep going", metadata: { omegaSyntheticTurn: "steering" } }
    ]);

    h.command.run("/retry --json", h.ctx);

    expect(jsonLine(h.output(), "retry").retry).toMatchObject({ replay: { historyIndex: 1, turn: 1 } });
  });

  it("does not replay a lone gate row", () => {
    const h = harness([
      { role: "user", content: GATE_TEXT, metadata: { omegaSyntheticTurn: "steering" } },
      { role: "assistant", content: "ok" }
    ]);

    h.command.run("/retry --json", h.ctx);

    expect(h.ctx.pendingTurnInput).toBeUndefined();
    expect(jsonLine(h.output(), "retry").retry).toMatchObject({ ok: false, reason: "no_user_turn" });
  });
});

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "retry recovery integration work",
      signalCount: 3,
      signals: ["retry", "recovery", "task-tree"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-retry",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /retry --json before replaying organism work."]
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

function harness(history: Message[], getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined) {
  const chunks: string[] = [];
  const ctx: RetrySlashContext = { pendingTurnInput: undefined };
  const command = createRetrySlashCommand({
    io: { stdout: { write: (value: string) => { chunks.push(value); return true; } } },
    json: false,
    getHistory: () => history,
    ...(getLastWorkflowReceipt !== undefined ? { getLastWorkflowReceipt } : {})
  });
  return {
    command,
    ctx,
    output: () => chunks.join("")
  };
}

function jsonLine(output: string, key: string): Record<string, unknown> {
  const line = output.split("\n").find((candidate) => candidate.startsWith(`{"${key}":`));
  expect(line).toBeDefined();
  return JSON.parse(line!) as Record<string, unknown>;
}
