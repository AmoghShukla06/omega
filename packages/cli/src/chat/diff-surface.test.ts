import { describe, expect, it } from "vitest";
import { createDiffSlashCommand, formatRecentEditDiffs } from "./diff-surface.js";
import type { ChatEditDelta } from "./types.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const stripAnsi = (text: string): string => text.replace(/\u001b\[[0-9;]*m/g, "");
// The /diff JSON carries a live `generatedAt` timestamp — normalize it out so the
// color-independence check isn't defeated by a sub-millisecond clock difference.
const normTimestamp = (json: string): string => json.replace(/"generatedAt":"[^"]*"/, '"generatedAt":"X"');

const deltas: readonly ChatEditDelta[] = [
  { path: "src/a.ts", before: "line one\nold middle\nline three", after: "line one\nnew middle\nline three" },
  { path: "src/new.ts", before: null, after: "fresh file\nsecond line" }
];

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

describe("formatRecentEditDiffs — themed /diff layout (Phase 7 scale-out)", () => {
  it("renders the single-visual-language section rule for the edit list", () => {
    const out = formatRecentEditDiffs(deltas, false, true);
    expect(stripAnsi(out)).toContain("── recent agent edits · 2"); // themed rule, not old `recent agent edits (2):`
  });

  it("colored render strips to the colorless render (no ANSI width shear, cards included)", () => {
    const plain = formatRecentEditDiffs(deltas, false, false);
    const colored = formatRecentEditDiffs(deltas, false, true);
    expect(colored).not.toBe(plain); // color applied (wrapper rule + the +/- cards)
    expect(colored).toContain("\u001b["); // carries SGR codes
    expect(stripAnsi(colored)).toBe(plain); // ...but the visible text/columns are identical
  });

  it("the --json branch is independent of color and carries no ANSI", () => {
    const j1 = formatRecentEditDiffs(deltas, true, true);
    const j2 = formatRecentEditDiffs(deltas, true, false);
    expect(normTimestamp(j1)).toBe(normTimestamp(j2)); // color does not leak into json
    expect(j1).not.toContain("\u001b["); // never colorized
    expect(() => JSON.parse(j1.trim())).not.toThrow();
  });

  it("lists every edit instead of silently dropping files after the fifth", () => {
    const many = [
      ...deltas,
      ...["c.ts", "d.ts", "e.ts", "f.ts"].map((file) => ({ path: file, before: "old", after: "new" }))
    ];
    const receipt = JSON.parse(formatRecentEditDiffs(many, true, false).trim()) as {
      count: number;
      diff: Array<{ path: string }>;
    };

    expect(receipt.count).toBe(6);
    expect(receipt.diff.map((row) => row.path)).toEqual(many.map((delta) => delta.path));
  });

  it("focuses `/diff <path>` on one edit and accepts the path through the command", () => {
    const out = capture();
    const command = createDiffSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getDeltas: () => deltas,
      getColor: () => false
    });

    command.run("/diff src/new.ts --json", undefined as never);

    const receipt = JSON.parse(out.text()) as { path: string; count: number; diff: Array<{ path: string }> };
    expect(receipt).toMatchObject({ path: "src/new.ts", count: 1, diff: [{ path: "src/new.ts" }] });
  });

  it("keeps every edit when one file changed more than once", () => {
    const repeated = [
      { path: "src/app.ts", before: "one\ntwo\n", after: "ONE\ntwo\n" },
      { path: "src/app.ts", before: "ONE\ntwo\n", after: "ONE\nTWO\n" }
    ];
    const receipt = JSON.parse(formatRecentEditDiffs(repeated, true, false, undefined, "src/app.ts").trim()) as {
      count: number;
      diff: Array<{ path: string; removed: string[]; added: string[]; isNew: boolean }>;
    };
    expect(receipt.count).toBe(1);
    expect(receipt.diff[0]).toMatchObject({ path: "src/app.ts", removed: ["one", "two"], added: ["ONE", "TWO"], isNew: false });

    const human = formatRecentEditDiffs(repeated, false, false, undefined, "src/app.ts");
    expect(human).toContain("ONE");
    expect(human).toContain("TWO");
    expect(human).toContain("one");
    expect(human).toContain("two");
  });

  it("the no-edits branch is also themed and shear-free", () => {
    const plain = formatRecentEditDiffs([], false, false);
    const colored = formatRecentEditDiffs([], false, true);
    expect(stripAnsi(colored)).toBe(plain);
    expect(stripAnsi(colored)).toContain("── recent agent edits · 0");
    expect(stripAnsi(colored)).toContain("No agent edits in this session yet.");
  });

  it("threads workflow cockpit evidence through /diff JSON output", () => {
    const out = capture();
    const command = createDiffSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getDeltas: () => deltas,
      getColor: () => false,
      getLastWorkflowReceipt: diffWorkflowReceipt
    });

    command.run("/diff --json", undefined as never);

    const receipt = JSON.parse(out.text()) as {
      count: number;
      workflow: { summary: string; blocker?: string; last: { available: boolean } };
    };
    expect(receipt).toMatchObject({
      count: 2,
      workflow: {
        summary: "needs setup: next action Inspect /diff --json before claiming recent edit review readiness.",
        blocker: "needs setup: next action Inspect /diff --json before claiming recent edit review readiness.",
        last: { available: true }
      }
    });
  });

  it("threads workflow cockpit evidence through empty /diff human output", () => {
    const out = capture();
    const command = createDiffSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getDeltas: () => [],
      getColor: () => false,
      getLastWorkflowReceipt: diffWorkflowReceipt
    });

    command.run("/diff", undefined as never);

    expect(stripAnsi(out.text())).toContain("No agent edits in this session yet.");
    expect(stripAnsi(out.text())).toContain("Workflow: needs setup: next action Inspect /diff --json before claiming recent edit review readiness.");
    expect(stripAnsi(out.text())).toContain("inspect=/route last --json");
    expect(stripAnsi(out.text())).toContain("control=/route elastic|auto|direct|organism|society");
  });
});

function diffWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "recent edit review integration work",
      signalCount: 3,
      signals: ["diff", "edit review", "verification"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-diff",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /diff --json before claiming recent edit review readiness."]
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
