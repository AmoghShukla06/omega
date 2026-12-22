import { describe, expect, it } from "vitest";
import { createCostSlashCommand } from "./cost-surface.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      }
    },
    text: () => buffer.join("")
  };
}

function jsonLine(output: string): unknown {
  return JSON.parse(output.trim()) as unknown;
}

describe("cost slash surface", () => {
  it("lists child lane receipts below the session total", () => {
    const humanOut = capture();
    const command = createCostSlashCommand<void>({
      io: { stdout: humanOut.stdout },
      json: false,
      getCost: () => ({
        inputTokens: 30,
        outputTokens: 12,
        usd: 0.02,
        priced: true,
        children: [
          { id: "foreground", model: "model-a", inputTokens: 10, outputTokens: 4, usd: 0.01, priced: true },
          { id: "bg-1", model: "model-b", inputTokens: 20, outputTokens: 8, usd: 0.01, priced: true }
        ]
      })
    });

    void command.run("/cost", undefined);

    expect(humanOut.text()).toContain("child foreground: 10 tok in · 4 out");
    expect(humanOut.text()).toContain("child bg-1: 20 tok in · 8 out");
    expect(humanOut.text()).toContain("model-b");

    const jsonOut = capture();
    const jsonCommand = createCostSlashCommand<void>({
      io: { stdout: jsonOut.stdout },
      json: false,
      getCost: () => ({
        inputTokens: 30,
        outputTokens: 12,
        usd: 0.02,
        priced: true,
        children: [{ id: "bg-1", model: "model-b", inputTokens: 20, outputTokens: 8, usd: 0.01, priced: true }]
      })
    });

    void jsonCommand.run("/cost --json", undefined);
    expect(jsonLine(jsonOut.text())).toMatchObject({
      cost: { children: [{ id: "bg-1", model: "model-b" }] }
    });
  });

  it("threads latest workflow cockpit evidence through JSON and human cost receipts", () => {
    const receipt = costWorkflowReceipt();
    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /cost --json before claiming spend/readiness posture.",
      blocker: "needs setup: next action Inspect /cost --json before claiming spend/readiness posture.",
      last: expect.objectContaining({ available: true })
    };
    const jsonOut = capture();
    const jsonCommand = createCostSlashCommand<void>({
      io: { stdout: jsonOut.stdout },
      json: false,
      getCost: () => ({ inputTokens: 1200, outputTokens: 340, usd: 0.04567, priced: true }),
      getLastWorkflowReceipt: () => receipt
    });

    void jsonCommand.run("/cost --json", undefined);

    expect(jsonLine(jsonOut.text())).toEqual({
      cost: expect.objectContaining({
        protocol: "omega-chat-cost/v0",
        inputTokens: 1200,
        outputTokens: 340,
        priced: true,
        usd: 0.0457,
        workflow: expect.objectContaining(expectedWorkflow),
        modelTurn: false
      })
    });

    const humanOut = capture();
    const humanCommand = createCostSlashCommand<void>({
      io: { stdout: humanOut.stdout },
      json: false,
      getCost: () => ({ inputTokens: 12, outputTokens: 8, usd: 0, priced: false }),
      getLastWorkflowReceipt: () => receipt
    });

    void humanCommand.run("/cost", undefined);

    expect(humanOut.text()).toContain("session: 12 tok in");
    expect(humanOut.text()).toContain("workflow: needs setup: next action Inspect /cost --json before claiming spend/readiness posture.");
  });
});

describe("cache accounting", () => {
  it("shows session and last-turn cache accounting", () => {
    const out = capture();
    const command = createCostSlashCommand<void>({
      io: { stdout: out.stdout },
      json: false,
      getCost: () => ({
        inputTokens: 2_000,
        outputTokens: 100,
        usd: 0.02,
        priced: true,
        cacheReadInputTokens: 1_500,
        cacheWriteInputTokens: 500,
        cacheWrite1hInputTokens: 100,
        cacheSavingsUsd: 0.003,
        lastCacheTurn: { inputTokens: 1_000, cacheReadInputTokens: 900, cacheWriteInputTokens: 100, cacheWrite1hInputTokens: 0, hitRate: 0.9, estimatedSavingsUsd: 0.002 }
      })
    });

    void command.run("/cost", undefined);

    expect(out.text()).toContain("cache: 1500 read · 500 write · 75.0% hit · ~$0.0030 saved");
    expect(out.text()).toContain("last turn cache: 900 read · 100 write");

    const jsonOut = capture();
    const jsonCommand = createCostSlashCommand<void>({
      io: { stdout: jsonOut.stdout },
      json: false,
      getCost: () => ({
        inputTokens: 2_000,
        outputTokens: 100,
        usd: 0.02,
        priced: true,
        cacheReadInputTokens: 1_500,
        cacheWriteInputTokens: 500,
        cacheSavingsUsd: 0.003,
        lastCacheTurn: { inputTokens: 1_000, cacheReadInputTokens: 900, cacheWriteInputTokens: 100, cacheWrite1hInputTokens: 0, hitRate: 0.9, estimatedSavingsUsd: 0.002 }
      })
    });
    void jsonCommand.run("/cost --json", undefined);
    expect(jsonLine(jsonOut.text())).toMatchObject({ cost: { cache: {
      cacheReadInputTokens: 1500,
      cacheWriteInputTokens: 500,
      hitRate: 0.75,
      estimatedSavingsUsd: 0.003,
      lastTurn: { cacheReadInputTokens: 900, cacheWriteInputTokens: 100 }
    } } });
  });
});

describe("cache accounting without a price", () => {
  it.each(["/cost", "/cost --json"])("%s names no saving when the model has no known price", (line) => {
    const out = capture();
    createCostSlashCommand<void>({
      io: { stdout: out.stdout },
      json: false,
      getCost: () => ({
        inputTokens: 2_000,
        outputTokens: 100,
        usd: 0,
        priced: false,
        cacheReadInputTokens: 1_500,
        cacheWriteInputTokens: 500,
        cacheSavingsUsd: 0
      })
    }).run(line, undefined);
    expect(out.text()).toContain("1500");
    expect(out.text()).not.toMatch(/saved|estimatedSavingsUsd/u);
  });
});

function costWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "cost posture integration work",
      signalCount: 3,
      signals: ["cost", "task distribution", "workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-cost",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /cost --json before claiming spend/readiness posture."]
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
