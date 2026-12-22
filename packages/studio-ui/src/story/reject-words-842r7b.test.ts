// round 7b (walk + lens probe7): a deliberate reject read "Failed" outside the Map card. The story's step row for
// the Hold step a rejected approval stopped announced "Failed: Hold", and on a branching reject the screen-reader
// outline read "review, approval, Done" while the card said "✕ Rejected: Not eligible.". The step row reads Rejected
// from the same step metadata the card reads, and the outline names the decision its card shows.
// Deterministic fixtures only: no server and no model.
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import type { StudioGraphDocument, StudioRunView } from "@omega/studio-protocol/client";
import { mapOverlay } from "../graph/map-overlay.js";
import { checkpoint, gedge, gnode, graphDoc, runView, step as mapStep } from "../graph/map-test-runs.js";
import { Outline } from "../graph/Outline.js";
import { runFromView } from "../run/run-model.js";
import { stepRows } from "./step-rows.js";
import { rowLook, StepRowView } from "./StepsGroup.js";

describe("s5a: the story's step row for a step a rejected approval stopped", () => {
  const graph = { nodes: [{ id: "hold", kind: "approval", label: "Hold" }] } as unknown as StudioGraphDocument;
  const viewWith = (metadata: unknown): StudioRunView => ({
    steps: [{ nodeId: "hold", kind: "approval", status: "failed", superstep: 1, input: null, error: "Approval refund-hold was rejected: Not eligible.", metadata }],
    checkpoints: []
  }) as unknown as StudioRunView;
  const holdRow = (metadata: unknown) => stepRows({ view: viewWith(metadata), graph, totals: undefined, decisions: [] }).find((row) => row.kind === "step")!;
  const html = (metadata: unknown) => renderToStaticMarkup(createElement(StepRowView, {
    row: holdRow(metadata), runId: "r", share: 0, calls: undefined, totals: undefined, view: undefined, level: "answers",
    selected: false, onSelectNode: () => {}, repeated: false
  }));

  it("reads Rejected, not Failed", () => {
    const metadata = { failure: "approval_rejected", approvalId: "refund-hold" };
    expect(rowLook(holdRow(metadata))).toEqual({ word: "Rejected", icon: "cross", tone: "error" });
    expect(html(metadata)).toContain("Rejected: </span>");
    expect(html(metadata)).not.toContain("Failed");
  });

  it("still reads Failed for a step that failed for its own reason", () => {
    expect(rowLook(holdRow({ failure: "timeout", approvalId: "refund-hold" })).word).toBe("Failed");
    expect(rowLook(holdRow(undefined)).word).toBe("Failed");
  });
});

describe("probe7: a branching reject in the screen-reader outline", () => {
  const REVIEW = graphDoc([gnode("input", "input"), gnode("review", "approval", { label: "Review" }), gnode("hold", "decision", { label: "Hold" })],
    [gedge("input", "review"), gedge("review", "hold")]);
  const outlineFor = (output: unknown) => {
    const run = runFromView(runView("succeeded", [
      mapStep("input", "input", 0, { order: "A-7007", amount: 80 }),
      mapStep("review", "approval", 1, output)
    ], [checkpoint(0, ["input"], ["input-review"], ["review"]), checkpoint(1, ["review"], [], [])]));
    const overlay = mapOverlay({ run, graph: REVIEW, selection: { step: undefined, nodeId: undefined } });
    return renderToStaticMarkup(createElement(Outline, { graph: REVIEW, statuses: overlay.statuses, cards: overlay.cards, onSelectNode: () => {} }));
  };

  it("names the reject and its reason, as the card does", () => {
    expect(outlineFor({ kind: "approval", nodeId: "review", approved: false, reason: "Not eligible." })).toContain("review, approval, Done, Rejected: Not eligible.");
  });

  it("names an approval too, and says nothing more for a step that decided nothing", () => {
    const approved = outlineFor({ kind: "approval", nodeId: "review", approved: true });
    expect(approved).toContain("review, approval, Done, Approved<");
    expect(approved).toContain("input, input, Done<");
  });
});
