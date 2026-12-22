// A Wait or Approval step's answer is never edited (JOURNEY-STUDIO S6): where Edit would be, the node panel
// and the step panel say why in a short line that is not a button, and every refusal names the step's kind as the map
// does ("Wait", "Approval"; graph/node-words.ts), never "Decisions" (the map's Decision node "Which lane?" CAN be edited).
// The support-desk Order router: check (tool) -> lane (decision "Which lane?") -> review (wait "Ask a person") -> sync.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioCheckpoint, StudioGraphDocument, StudioRunView } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { runFromView, stepCheckpoints } from "../run/run-model.js";
import { NodeForkActions, StepForkActions } from "./ForkActions.js";
import { refusalWords } from "./fork-words.js";

const at = (second: number) => new Date(Date.parse("2026-10-31T10:00:00.000Z") + second * 1000).toISOString();
const cp = (id: string, phase: StudioCheckpoint["phase"], superstep: number, next: readonly string[]): StudioCheckpoint => ({
  id, phase, superstep, createdAt: at(superstep + 0.6), completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [...next], state: { at: id }
});
const step = (nodeId: string, kind: string, superstep: number, output: unknown) =>
  ({ nodeId, kind, status: "succeeded", superstep, startedAt: at(superstep), endedAt: at(superstep + 0.5), input: null, output });
const graph = { nodes: [
  { id: "input", kind: "input", label: null }, { id: "check", kind: "tool", label: "Check the order" },
  { id: "lane", kind: "decision", label: "Which lane?" }, { id: "review", kind: "wait", label: "Ask a person" },
  { id: "refund", kind: "approval", label: "Approve the refund" }
], edges: [] } as unknown as StudioGraphDocument;
const view = {
  id: "run_1", status: "succeeded", threadId: null,
  checkpoints: [
    cp("c0", "after_superstep", 0, ["check"]), cp("c1", "after_superstep", 1, ["lane"]), cp("c2", "after_superstep", 2, ["review"]),
    cp("c3", "after_superstep", 3, ["refund"]), cp("c4", "after_superstep", 4, []), cp("c5", "finished", 4, [])
  ],
  steps: [
    step("input", "input", 0, { order_id: "A-1001" }), step("check", "tool", 1, { lane: "slow" }), step("lane", "decision", 2, "slow"),
    step("review", "wait", 3, { approved: true }), step("refund", "approval", 4, { decision: "approve" })
  ]
} as unknown as StudioRunView;
const run = runFromView(view);
const strip = stepCheckpoints(run);
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
const nodeActions = (nodeId: string, extra: { readonly edit?: boolean; readonly menu?: boolean } = {}) => renderToStaticMarkup(
  <ConnectionProvider connection={connection}>
    <NodeForkActions run={run} graph={graph} readOnly={false} openFork={() => undefined} nodeId={nodeId} {...extra} />
  </ConnectionProvider>
);
const stepActions = (index: number) => renderToStaticMarkup(
  <ConnectionProvider connection={connection}>
    <StepForkActions run={run} graph={graph} readOnly={false} openFork={() => undefined} index={index} />
  </ConnectionProvider>
);
const reasonOf = (html: string, testId: string) => {
  const found = new RegExp(`<span[^>]*data-testid="${testId}"[^>]*>(.*?)</span>`).exec(html);
  return found === null ? undefined : found[1]!.replace(/<[^>]+>/g, "").replaceAll("&#x27;", "'");
};

describe("a Wait or Approval step where Edit would be", () => {
  it("the node panel says why there is no Edit, in the map's word for the kind, as text and not a button", () => {
    const wait = nodeActions("review");
    expect(wait).not.toContain('data-testid="node-fork-edit"');
    expect(reasonOf(wait, "node-fork-edit-reason")).toBe("A Wait step's answer can't be edited. Replay from here to answer it again.");
    expect(wait).toContain('data-testid="node-fork-replay"');
    expect(reasonOf(nodeActions("refund"), "node-fork-edit-reason"))
      .toBe("An Approval step's answer can't be edited. Replay from here to answer it again.");
  });

  it("the step view's verbs say it too (Replay from here is in its ⋯), and the ⋯ menu itself adds no line", () => {
    const verbs = renderToStaticMarkup(
      <ConnectionProvider connection={connection}>
        <NodeForkActions run={run} graph={graph} readOnly={false} openFork={() => undefined} nodeId="review" replay={false} />
      </ConnectionProvider>
    );
    expect(reasonOf(verbs, "node-fork-edit-reason")).toBe("A Wait step's answer can't be edited. Replay from here to answer it again.");
    expect(nodeActions("review", { edit: false, menu: true })).not.toContain("node-fork-edit-reason");
  });

  it("the map's Decision node and a tool still offer Edit, with no reason line", () => {
    for (const nodeId of ["lane", "check"]) {
      const html = nodeActions(nodeId);
      expect(html).toContain('data-testid="node-fork-edit"');
      expect(html).not.toContain("node-fork-edit-reason");
    }
  });

  it("the step panel names the Wait step that finished there and says why it has no Edit", () => {
    const html = stepActions(strip.findIndex((item) => item.id === "c3"));
    expect(html).not.toMatch(/data-testid="step-fork-edit"[^>]*data-fork-node="review"/);
    expect(reasonOf(html, "step-fork-edit-reason"))
      .toBe("review: A Wait step's answer can't be edited. Replay from the step before it to answer it again.");
    expect(stepActions(strip.findIndex((item) => item.id === "c2"))).toMatch(/data-testid="step-fork-edit"[^>]*data-fork-node="lane"/);
  });
});

describe("the server's patch_forbidden_node_kind refusal, in the page's words", () => {
  it("names the step's kind as the map does, never \"Decisions\"", () => {
    expect(refusalWords("patch_forbidden_node_kind", "m", { nodeId: "review", kind: "wait" }).text)
      .toBe("A Wait step's answer can't be edited. Replay from the step before it to answer it again.");
    expect(refusalWords("patch_forbidden_node_kind", "m", { nodeId: "refund", kind: "approval" }).text)
      .toBe("An Approval step's answer can't be edited. Replay from the step before it to answer it again.");
    expect(refusalWords("patch_forbidden_node_kind", "m", {}).text).not.toMatch(/Decision/);
  });
});
