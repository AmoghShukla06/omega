// Unit tests for endsWithNothingAfter: true only when the graph is loaded, the step is the last strip step of
// a finished run with phase after_superstep and no nextNodeIds, no edge in the graph declares a loop, and no edge in
// the graph leaves nodeId. Any condition failing returns false so Preview handles it on the server.
import { describe, expect, it } from "vitest";
import type { StudioCheckpoint, StudioGraphDocument, StudioGraphEdge, StudioGraphNode } from "@omega/studio-protocol/client";
import { endsWithNothingAfter } from "./fork-words.js";

const cp = (id: string, phase: StudioCheckpoint["phase"], superstep: number, nextNodeIds: readonly string[] = []): StudioCheckpoint => ({
  id, phase, superstep, createdAt: "", completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [...nextNodeIds], state: { nodes: {} }
});

const edge = (id: string, source: string, target: string, extra: Partial<StudioGraphEdge> = {}): StudioGraphEdge => ({
  id, localId: id, parentId: null, source, target, kind: "next", label: null, condition: null, config: null, ...extra
});

const doc = (edges: readonly StudioGraphEdge[], ids: readonly string[] = ["input", "support", "final"]): Pick<StudioGraphDocument, "nodes" | "edges"> =>
  ({ nodes: ids.map((id) => ({ id })) as unknown as StudioGraphNode[], edges });

const baseSteps: readonly StudioCheckpoint[] = [
  cp("c0", "after_superstep", 0, ["support"]),
  cp("c1", "after_superstep", 1, ["final"]),
  cp("c2", "after_superstep", 2, [])
];
const baseCheckpoints: readonly StudioCheckpoint[] = [...baseSteps, cp("c3", "finished", 2, [])];
const baseEdges: readonly StudioGraphEdge[] = [edge("e0", "input", "support"), edge("e1", "support", "final")];

describe("endsWithNothingAfter", () => {
  it("returns true when all conditions hold (incoming edges only, no loop, last step of a finished run)", () => {
    expect(endsWithNothingAfter(baseCheckpoints, baseSteps, 2, "final", doc(baseEdges))).toBe(true);
    expect(endsWithNothingAfter(baseCheckpoints, baseSteps, 2, "final", doc([]))).toBe(true);
  });

  it("returns false when graph is undefined or null", () => {
    expect(endsWithNothingAfter(baseCheckpoints, baseSteps, 2, "final", undefined)).toBe(false);
    expect(endsWithNothingAfter(baseCheckpoints, baseSteps, 2, "final", null)).toBe(false);
  });

  it("returns false when index is not the last strip step or steps is empty", () => {
    expect(endsWithNothingAfter(baseCheckpoints, baseSteps, 1, "support", doc([]))).toBe(false);
    expect(endsWithNothingAfter(baseCheckpoints, baseSteps, 0, "final", doc([]))).toBe(false);
    expect(endsWithNothingAfter(baseCheckpoints, baseSteps, 3, "final", doc([]))).toBe(false);
    expect(endsWithNothingAfter(baseCheckpoints, [], 0, "final", doc([]))).toBe(false);
    expect(endsWithNothingAfter(baseCheckpoints, [], -1, "final", doc([]))).toBe(false);
  });

  it("returns false when checkpoints is empty or its last checkpoint is not finished", () => {
    expect(endsWithNothingAfter([], baseSteps, 2, "final", doc(baseEdges))).toBe(false);
    expect(endsWithNothingAfter(baseSteps, baseSteps, 2, "final", doc(baseEdges))).toBe(false);
    expect(endsWithNothingAfter([...baseSteps, cp("c3", "waiting", 2, [])], baseSteps, 2, "final", doc(baseEdges))).toBe(false);
  });

  it("returns false when steps[index] is not after_superstep or has nextNodeIds", () => {
    const waitingLast = [baseSteps[0]!, baseSteps[1]!, cp("c2", "waiting", 2, [])];
    expect(endsWithNothingAfter([...waitingLast, cp("c3", "finished", 2, [])], waitingLast, 2, "final", doc(baseEdges))).toBe(false);

    const pendingNext = [baseSteps[0]!, baseSteps[1]!, cp("c2", "after_superstep", 2, ["after"])];
    expect(endsWithNothingAfter([...pendingNext, cp("c3", "finished", 2, [])], pendingNext, 2, "final", doc(baseEdges))).toBe(false);
  });

  it("returns false when any edge in the graph declares a loop", () => {
    const looped = doc([
      ...baseEdges,
      edge("retry", "support", "support", { loop: { until: { path: "output.ok", equals: true }, maxPasses: 3 } })
    ]);
    expect(endsWithNothingAfter(baseCheckpoints, baseSteps, 2, "final", looped)).toBe(false);
  });

  it("returns false when any edge leaves nodeId, including matching namespaced ids", () => {
    const outgoing = doc([...baseEdges, edge("e2", "final", "followup")]);
    expect(endsWithNothingAfter(baseCheckpoints, baseSteps, 2, "final", outgoing)).toBe(false);

    const namespaced = doc([edge("n0", "sub:final", "sub:after", { parentId: "sub" })], ["sub:final", "sub:after", "other:final"]);
    expect(endsWithNothingAfter(baseCheckpoints, baseSteps, 2, "sub:final", namespaced)).toBe(false);
    expect(endsWithNothingAfter(baseCheckpoints, baseSteps, 2, "other:final", namespaced)).toBe(true);
  });

  it("returns false for a node the graph does not declare, such as a Send instance (the server copies its declaration's edges onto it)", () => {
    expect(endsWithNothingAfter(baseCheckpoints, baseSteps, 2, "send:3f2a", doc(baseEdges))).toBe(false);
    expect(endsWithNothingAfter(baseCheckpoints, baseSteps, 2, "final", doc(baseEdges, ["input", "support"]))).toBe(false);
  });
});
