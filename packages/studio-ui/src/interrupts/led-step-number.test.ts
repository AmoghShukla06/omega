// the decision card's "What led here: Draft reply said … step N ▸" numbers the step as the step panel it
// opens does ("Draft reply · step 2 of 4") and as the fork panel does ("Edit … at step 2"): the input is step 1.
import { describe, expect, it } from "vitest";
import type { StudioCheckpoint, StudioRunView } from "@omega/studio-protocol/client";
import { nodeStepPlace } from "../graph/map-moment.js";
import { runFromView } from "../run/run-model.js";
import { ledHere, ledStepNumber } from "./led-here.js";

const at = "2026-11-29T10:00:00.000Z";
const cp = (
  id: string,
  phase: StudioCheckpoint["phase"],
  superstep: number,
  next: readonly string[],
): StudioCheckpoint => ({
  id,
  phase,
  superstep,
  createdAt: at,
  completedNodeIds: [],
  scheduledNodeIds: [],
  matchedEdgeIds: [],
  nextNodeIds: [...next],
  state: {},
});
const view = {
  id: "run_1",
  status: "waiting",
  threadId: null,
  checkpoints: [
    cp("c0", "after_superstep", 0, ["draft"]),
    cp("c1", "after_superstep", 1, ["warehouse"]),
    cp("c2", "waiting", 2, ["warehouse"]),
  ],
  steps: [
    {
      nodeId: "input",
      kind: "input",
      status: "succeeded",
      superstep: 0,
      output: { input: "Where is my order A-1042?" },
    },
    {
      nodeId: "draft",
      kind: "agent",
      status: "succeeded",
      superstep: 1,
      output: { content: "Hi there! I'm checking with the warehouse now." },
    },
    { nodeId: "warehouse", kind: "wait", status: "waiting", superstep: 2 },
  ],
} as unknown as StudioRunView;

describe("the decision card's step link", () => {
  it("says the number the step panel says for the step it opens", () => {
    const led = ledHere(view, "warehouse")!;
    expect(led.nodeId).toBe("draft");
    const panel = nodeStepPlace(runFromView(view), "draft")!;
    expect(panel).toEqual({ step: 2, count: 3 });
    expect(ledStepNumber(view, led)).toBe(2);
  });

  it("keeps the story's count where the run's checkpoints are not known", () => {
    expect(ledStepNumber(undefined, { nodeId: "draft", step: 1 })).toBe(1);
  });
});
