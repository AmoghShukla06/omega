import { describe, expect, it } from "vitest";
import { runChatEval } from "./eval-surface.js";
import type { ChatCommandIo } from "./types.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { io: ChatCommandIo; text: () => string } {
  const buffer: string[] = [];
  return {
    io: { stdout: { write: (v: string) => (buffer.push(v), true) } },
    text: () => buffer.join("")
  };
}

function scoreOf(out: string): number {
  const parsed = JSON.parse(out.trim().split("\n").filter(Boolean).pop()!) as { eval: { score: number } };
  return parsed.eval.score;
}

describe("/eval — deterministic judge over the last reply", () => {
  it("GATE: the score moves with the input (different replies → different scores)", () => {
    const a = capture();
    runChatEval({ io: a.io, json: true, getLatestAssistantText: () => "the build passed cleanly" }, "/eval contains passed");
    const b = capture();
    runChatEval({ io: b.io, json: true, getLatestAssistantText: () => "the build failed with errors" }, "/eval contains passed");
    expect(scoreOf(a.text())).toBe(1);
    expect(scoreOf(b.text())).toBe(0);
    expect(scoreOf(a.text())).not.toBe(scoreOf(b.text()));
  });

  it("exact judge passes only on an exact (trimmed) match", () => {
    const pass = capture();
    runChatEval({ io: pass.io, json: true, getLatestAssistantText: () => "  agemo  " }, "/eval exact agemo");
    const fail = capture();
    runChatEval({ io: fail.io, json: true, getLatestAssistantText: () => "agemo!" }, "/eval exact agemo");
    expect(scoreOf(pass.text())).toBe(1);
    expect(scoreOf(fail.text())).toBe(0);
  });

  it("regex judge scores a real pattern test", () => {
    const pass = capture();
    runChatEval({ io: pass.io, json: true, getLatestAssistantText: () => "answer is 42" }, "/eval regex \\d+");
    const fail = capture();
    runChatEval({ io: fail.io, json: true, getLatestAssistantText: () => "no number here" }, "/eval regex \\d+");
    expect(scoreOf(pass.text())).toBe(1);
    expect(scoreOf(fail.text())).toBe(0);
  });

  it("records a local evaluation for the evidence export", () => {
    const out = capture();
    const records: unknown[] = [];
    runChatEval({ io: out.io, json: true, getLatestAssistantText: () => "done", recordEval: (record) => records.push(record) }, "/eval contains done");
    expect(records).toEqual([expect.objectContaining({
      protocol: "omega-chat-eval/v0",
      kind: "output.contains",
      criterion: "done",
      passed: true,
      modelTurn: false
    })]);
  });

  it("records no-reply evaluations without inventing a score", () => {
    const out = capture();
    const records: unknown[] = [];
    runChatEval({ io: out.io, json: true, getLatestAssistantText: () => "", recordEval: (record) => records.push(record) }, "/eval contains x");
    expect(out.text()).toContain("\"status\":\"no-reply\"");
    expect(records).toEqual([expect.objectContaining({ status: "no-reply", modelTurn: false })]);
  });

  it("shows usage when the kind/arg is missing", () => {
    const out = capture();
    runChatEval({ io: out.io, json: false, getLatestAssistantText: () => "hi" }, "/eval");
    expect(out.text()).toContain("/eval <contains|exact|regex>");
  });

  it("non-json output renders PASS/FAIL with a score", () => {
    const out = capture();
    runChatEval({ io: out.io, json: false, getLatestAssistantText: () => "done" }, "/eval contains done");
    expect(out.text()).toContain("PASS");
    expect(out.text()).toContain("score 1.00");
  });

  it("threads latest workflow cockpit evidence through deterministic eval receipts", () => {
    const out = capture();
    runChatEval({
      io: out.io,
      json: true,
      getLatestAssistantText: () => "done",
      getLastWorkflowReceipt: () => evalWorkflowReceipt()
    }, "/eval contains done");

    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /eval contains done --json before claiming eval readiness.",
      blocker: "needs setup: next action Inspect /eval contains done --json before claiming eval readiness.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true }
    };
    expect(JSON.parse(out.text().trim()) as Record<string, unknown>).toMatchObject({
      eval: {
        protocol: "omega-chat-eval/v0",
        passed: true,
        workflow: expectedWorkflow
      }
    });

    const noReply = capture();
    runChatEval({
      io: noReply.io,
      json: true,
      getLatestAssistantText: () => "",
      getLastWorkflowReceipt: () => evalWorkflowReceipt()
    }, "/eval contains done");
    expect(JSON.parse(noReply.text().trim()) as Record<string, unknown>).toMatchObject({
      eval: { status: "no-reply", workflow: expectedWorkflow }
    });

    const human = capture();
    runChatEval({
      io: human.io,
      json: false,
      getLatestAssistantText: () => "done",
      getLastWorkflowReceipt: () => evalWorkflowReceipt()
    }, "/eval contains done");
    expect(human.text()).toContain("workflow: needs setup: next action Inspect /eval contains done --json before claiming eval readiness.");
  });
});

function evalWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "eval integration work",
      signalCount: 3,
      signals: ["eval", "judge", "workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-eval",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /eval contains done --json before claiming eval readiness."]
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
