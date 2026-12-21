// round 7 (blind grade r3, s5a-after-reject): a person's deliberate reject of the Refund hold gate showed on the
// Map as "Failed", and the story's row "Rejected by the access token" kept the waiting hand. The Map card of a step a
// rejected approval stopped reads "Rejected" (its error line still says why), and a decided wait row carries the
// decision's mark: a cross for a reject or a decline, a check for an approval; only a wait nobody decided keeps the hand.
// Deterministic fixtures only: no server and no model.
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import type { StudioGraphDocument, StudioInterrupt, StudioRunView } from "@omega/studio-protocol/client";
import { cardLook } from "../graph/card-look.js";
import { mapOverlay } from "../graph/map-overlay.js";
import { checkpoint, gedge, gnode, graphDoc, runView, step as mapStep } from "../graph/map-test-runs.js";
import { NodeCardBody } from "../graph/NodeCardBody.js";
import { runFromView } from "../run/run-model.js";
import { stepRows } from "./step-rows.js";
import { rowLook } from "./StepsGroup.js";

const HOLD = graphDoc([gnode("input", "input"), gnode("hold", "approval", { label: "Hold" }), gnode("final", "output", { label: "Final" })],
  [gedge("input", "hold"), gedge("hold", "final")]);
const byId = (id: string) => HOLD.nodes.find((node) => node.id === id)!;
const shownCard = (metadata: Record<string, unknown> | undefined, error: string) => {
  const run = runFromView(runView("failed", [
    mapStep("input", "input", 0, { order: "A-2001", amount: 40 }),
    mapStep("hold", "approval", 1, null, { status: "failed", error, ...(metadata === undefined ? {} : { metadata }) })
  ], [checkpoint(0, ["input"], ["input-hold"], ["hold"])]));
  const overlay = mapOverlay({ run, graph: HOLD, selection: { step: undefined, nodeId: undefined } });
  return cardLook({ node: byId("hold"), graph: HOLD, status: overlay.statuses!.hold, facts: overlay.cards!.get("hold")! });
};

describe("s5a: a deliberate reject on the Map", () => {
  it("reads Rejected, with its reason on the error line, not Failed", () => {
    const look = shownCard({ failure: "approval_rejected", approvalId: "refund-hold" }, "Approval refund-hold was rejected: Customer withdrew the claim.");
    expect(look.look).toEqual({ word: "Rejected", icon: "cross", tone: "error" });
    const html = renderToStaticMarkup(createElement(NodeCardBody, { card: look }));
    expect(html).toContain(">Rejected<");
    expect(html).not.toContain(">Failed<");
    expect(html).toContain("Customer withdrew the claim.");
  });

  it("still reads Failed for a step that failed for its own reason", () => {
    const look = shownCard({ failure: "timeout", approvalId: "refund-hold" }, "The step timed out.");
    expect(look.look?.word).toBe("Failed");
    expect(shownCard(undefined, "The step timed out.").look?.word).toBe("Failed");
  });
});

describe("s5a: a decided wait row carries the decision's mark, not the waiting hand", () => {
  const graph = { nodes: [{ id: "hold", kind: "approval", label: "Hold" }] } as unknown as StudioGraphDocument;
  const view = { steps: [{ nodeId: "hold", kind: "approval", status: "failed", superstep: 1, input: null }], checkpoints: [] } as unknown as StudioRunView;
  const decided = (decision: "approve" | "reject" | "respond", actor = "token"): StudioInterrupt => ({
    id: "i1", runId: "r", threadId: "t", entryId: "refund-hold", workflowId: "refund-hold", kind: "approval", nodeId: "hold", label: null, key: "refund-hold",
    checkpointId: "cp", reason: null, input: {}, answerSchema: null, breakpoint: null, tool: null, decisions: ["reject"], status: "resolved",
    createdAt: "2026-11-28T07:09:00.000Z", updatedAt: "2026-11-28T07:09:01.200Z", expiresAt: null,
    resolution: { decision, reason: "Customer withdrew the claim.", answer: null, actor, resolvedAt: "2026-11-28T07:09:01.200Z", receiptId: "rc" }
  }) as unknown as StudioInterrupt;
  const waitRow = (item: StudioInterrupt) => stepRows({ view, graph, totals: undefined, decisions: [item] }).find((row) => row.kind === "wait")!;

  it("Rejected by the access token: a cross in the error tone", () => {
    const row = waitRow(decided("reject"));
    expect(row.title).toBe("Rejected by the access token");
    expect(rowLook(row)).toEqual({ word: "Rejected by the access token", icon: "cross", tone: "error" });
  });

  it("an approval: a check in the success tone; a decline with an instruction: a cross", () => {
    expect(rowLook(waitRow(decided("approve")))).toMatchObject({ icon: "check", tone: "success" });
    expect(rowLook(waitRow(decided("respond")))).toMatchObject({ icon: "cross", tone: "error" });
  });
});
