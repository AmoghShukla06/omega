import { describe, expect, it } from "vitest";
import type { TuiStatus } from "./types.js";
import { renderTuiOverviewCard } from "./overview-card.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";

const BANNED_DISPLAY_WORDS = /\b(society|organism|organs?|lanes?|task-tree|elastic|preflight|classifier|receipt|forged|settled)\b/i;

const STATUS: TuiStatus = {
  model: "claude-opus-4-8",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};

const PARTIAL_ORGANISM_RECEIPT: ChatWorkflowTurnReceipt = {
  protocol: "omega-chat-workflow-turn-receipt/v0",
  routeMode: "organism",
  source: "classifier",
  classifier: {
    route: "organism",
    reason: "complex work",
    signalCount: 2,
    signals: ["multi-file", "society"],
    suggestedTool: "run_task_tree",
  },
  routeControl: true,
  taskTreeRoute: "auto",
  execution: {
    modelTurn: true,
    suggestedTool: "run_task_tree",
    taskTree: {
      expected: true,
      toolCalled: true,
      dispatchStartedCount: 1,
    },
  },
};

describe("TUI overview card", () => {
  it("uses a Menlo-safe heading glyph", () => {
    const text = renderTuiOverviewCard({
      status: STATUS,
      memoryFactCount: undefined,
      forgedSkillCount: 0,
      society: { mode: "OFF" },
      taskCount: 0,
    });
    expect(text).toContain("◇ Omega — session at a glance");
    expect(text).not.toContain("⟢");
  });

  it("explains routing in plain words when no turn has routed yet", () => {
    const text = renderTuiOverviewCard({
      status: STATUS,
      memoryFactCount: undefined,
      forgedSkillCount: 0,
      society: { mode: "OFF" },
      taskCount: 0,
    });

    expect(text).toContain("routing    auto — Omega picks a quick answer or a team per request · no routed turns yet");
    expect(text).toContain("(/workflow)");
    expect(text).not.toContain("--json");
    expect(text).not.toContain("distribute");
    expect(text).not.toContain("no settled workflow receipt");
  });

  it("shows the live turn state and session facts in plain words", () => {
    const text = renderTuiOverviewCard({
      status: {
        ...STATUS,
        providerId: "vertex",
        effort: "high",
        costUsd: 0.21,
        costPriced: true,
        workflow: {
          mode: "organism",
          label: "elastic task-tree route",
          suggestedTool: "run_task_tree",
          signalCount: 4,
        },
      },
      memoryFactCount: 2,
      forgedSkillCount: 1,
      society: { mode: "AUTO", depth: 2, maxAgents: 6, addressee: "researcher" },
      taskCount: 3,
      workflowMode: "elastic",
    });

    expect(text).toContain("model      claude-opus-4-8 (vertex) · effort high · $0.21 this session");
    expect(text).toContain("routing    auto team · planning tasks");
    expect(text).toContain("memory     2 facts remembered");
    expect(text).toContain("skills     1 custom tool created");
    expect(text).toContain("agents     auto · depth 2 · up to 6 agents · talking to researcher");
    expect(text).toContain("tasks      3 running/scheduled");
  });

  it("labels a MANAGED session's cost as the internal-rate meter and names where the bill settles", () => {
    const text = renderTuiOverviewCard({
      status: {
        ...STATUS,
        costUsd: 0.21,
        costPriced: true,
        managed: { transport: "managed", artifacts: [] },
      },
      memoryFactCount: 0,
      forgedSkillCount: 0,
      society: { mode: "OFF" },
      taskCount: 0,
    });

    expect(text).toContain("$0.21 this session at internal rate");
    // The pointer is the whole point: `omega account usage` can settle this same run at $0.00 on an
    // included/BYO plan, and an unlabelled figure next to that reads as a charge that vanished.
    expect(text).toContain("internal rate is Omega's own meter, not the bill — that settles in `omega account usage`");
  });

  it("makes NO billing claim for a local session — it bills through no Omega ledger", () => {
    const text = renderTuiOverviewCard({
      status: { ...STATUS, costUsd: 0.21, costPriced: true },
      memoryFactCount: 0,
      forgedSkillCount: 0,
      society: { mode: "OFF" },
      taskCount: 0,
    });

    expect(text).toContain("$0.21 this session");
    expect(text).not.toContain("internal rate");
    expect(text).not.toContain("omega account usage");
  });

  it("says nothing about rates when the run was never priced", () => {
    const text = renderTuiOverviewCard({
      status: { ...STATUS, managed: { transport: "managed", artifacts: [] } },
      memoryFactCount: 0,
      forgedSkillCount: 0,
      society: { mode: "OFF" },
      taskCount: 0,
    });

    expect(text).not.toContain("this session");
    expect(text).not.toContain("internal rate");
  });

  it("summarizes the last routed turn from the settled receipt in plain words", () => {
    const text = renderTuiOverviewCard({
      status: {
        ...STATUS,
        workflowReceipt: PARTIAL_ORGANISM_RECEIPT,
      },
      memoryFactCount: 0,
      forgedSkillCount: 0,
      society: { mode: "ON", depth: 1 },
      taskCount: 0,
    });

    expect(text).toContain("routing    planned tasks · last turn:");
    expect(text).toContain("(/workflow)");
    expect(text).toContain("agents     always on · depth 1");
    expect(text).toContain("(/processes)");
  });

  it("never leaks internal vocabulary outside command names", () => {
    const text = renderTuiOverviewCard({
      status: { ...STATUS, workflowReceipt: PARTIAL_ORGANISM_RECEIPT },
      memoryFactCount: 1,
      forgedSkillCount: 2,
      society: { mode: "ELASTIC", depth: 2, maxAgents: 8 },
      taskCount: 1,
    });
    // Strip slash commands AND their arguments — command tokens/args are stable API and exempt
    // from the display-vocabulary ban (e.g. "/workflow elastic").
    const withoutCommands = text.replace(/\/[a-z-]+( last --json| [a-z-]+)?/g, "");
    expect(withoutCommands).not.toMatch(BANNED_DISPLAY_WORDS);
  });
});
