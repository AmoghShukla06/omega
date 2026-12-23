import { describe, expect, it } from "vitest";
import { createTourSlashCommands, runTour } from "./tour-surface.js";
import type { ChatCommandIo } from "./types.js";
import { buildWorkflowCockpitSummary } from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { io: ChatCommandIo; text: () => string } {
  const buffer: string[] = [];
  return {
    io: { stdout: { write: (v: string) => (buffer.push(v), true) } },
    text: () => buffer.join("")
  };
}

describe("/tour guided tour", () => {
  it("starts at step 1 and points to the next step", () => {
    const out = capture();
    runTour(out.io, "/tour", false);
    expect(out.text()).toContain("tour 1/");
    expect(out.text()).toContain("Welcome to omega");
    expect(out.text()).toContain("next: /tour 2");
  });

  it("renders a requested step with its try-it example", () => {
    const out = capture();
    runTour(out.io, "/tour 3", false);
    expect(out.text()).toContain("tour 3/");
    expect(out.text()).toContain("Forge");
    expect(out.text()).toContain("/forge");
  });

  it("walks through team work and an explicit handoff", () => {
    const team = capture();
    runTour(team.io, "/tour 6", false);
    expect(team.text()).toContain("Work with a team");
    expect(team.text()).toContain("/workflow");
    expect(team.text()).toContain("/delegate");

    const finish = capture();
    runTour(finish.io, "/tour 7", false);
    expect(finish.text()).toContain("Finish a unit of work");
    expect(finish.text()).toContain("/review");
    expect(finish.text()).toContain("/handoff");
  });

  it("clamps an out-of-range step to the last and shows the done nav", () => {
    const out = capture();
    runTour(out.io, "/tour 99", false);
    expect(out.text()).toContain("done — /help");
  });

  it("/tour skip exits with a short message", () => {
    const out = capture();
    runTour(out.io, "/tour skip", false);
    expect(out.text()).toContain("tour skipped");
  });

  it("emits a json receipt with step/total/next", () => {
    const out = capture();
    runTour(out.io, "/tour 2 --json", false);
    const parsed = JSON.parse(out.text().trim()) as { tour: { step: number; total: number; next: string | null } };
    expect(parsed.tour.step).toBe(2);
    expect(parsed.tour.total).toBeGreaterThanOrEqual(6);
    expect(parsed.tour.next).toBe("/tour 3");
  });

  it("colors the card when color is on", () => {
    const out = capture();
    runTour({ ...out.io, env: { FORCE_COLOR: "1" } }, "/tour 1", false);
    expect(out.text()).toContain("\x1b[38;2;212;160;106m"); // copper accent on the title/rule
  });

  it("threads latest workflow cockpit evidence through JSON and human tour cards", () => {
    const receipt = tourWorkflowReceipt();
    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /tour 2 --json before claiming onboarding guidance readiness.",
      blocker: "needs setup: next action Inspect /tour 2 --json before claiming onboarding guidance readiness.",
      last: expect.objectContaining({ available: true })
    };
    const json = capture();

    runTour(json.io, "/tour 2 --json", false, buildWorkflowCockpitSummary(receipt));

    expect(JSON.parse(json.text().trim()) as unknown).toEqual({
      tour: expect.objectContaining({
        protocol: "omega-chat-tour/v0",
        step: 2,
        workflowCockpit: expect.objectContaining(expectedWorkflow),
        modelTurn: false
      })
    });

    const human = capture();
    const [command] = createTourSlashCommands<void>({
      io: human.io,
      json: false,
      getLastWorkflowReceipt: () => receipt
    });

    void command!.run("/tour 2", undefined);

    expect(human.text()).toContain("cockpit");
    expect(human.text()).toContain("needs setup: next action Inspect /tour 2 --json before claiming onboarding guidance readiness.");
  });
});

function tourWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "tour guidance integration work",
      signalCount: 3,
      signals: ["tour", "onboarding", "workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-tour",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /tour 2 --json before claiming onboarding guidance readiness."]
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
