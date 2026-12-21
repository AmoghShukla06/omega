// (walk-lead grade gdstrb, the Studio lead's ruling): a step that offers Replay from here shows it in its panel,
// in the one row of the step's actions beside Edit output and fork, not only inside the ⋯ menu.
import { Children, cloneElement, isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpoint, StudioRunView } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { runFromView } from "../run/run-model.js";
import { StepView, type StepViewProps } from "./StepView.js";

vi.mock("react", async (original) =>
  (await import("../presets/actions.test-helpers.js")).hookReact(
    await original<typeof import("react")>(),
  ),
);
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection: { info: { capabilities: [] } } }),
}));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: () => undefined }));
vi.mock("../drift/useRunDrift.js", () => ({ useRunDrift: () => undefined }));
vi.mock("../datasets/AddToDataset.js", () => ({ AddToDataset: () => null }));
vi.mock("../presets/NodeGear.js", () => ({ NodeGear: () => null, useHasNodeGear: () => false }));
vi.mock("./open-call.js", () => ({ usePendingCall: () => 0, takeOpenCall: () => undefined }));

const at = "2026-11-16T00:00:00Z";
const checkpoint = (superstep: number): StudioCheckpoint => ({
  id: `checkpoint-${superstep}`,
  phase: "after_superstep",
  superstep,
  createdAt: at,
  completedNodeIds: [],
  scheduledNodeIds: [],
  matchedEdgeIds: [],
  nextNodeIds: superstep === 0 ? ["draft"] : [],
  state: {},
});
const view: StudioRunView = {
  id: "run",
  workflowId: "workflow",
  traceId: "trace",
  status: "succeeded",
  createdAt: at,
  updatedAt: at,
  startedAt: at,
  endedAt: at,
  output: "Done",
  supersteps: 2,
  threadId: null,
  entryId: "support",
  checkpoints: [checkpoint(0), checkpoint(1)],
  steps: [
    {
      nodeId: "draft",
      kind: "agent",
      status: "succeeded",
      superstep: 1,
      input: null,
      output: "Done",
      startedAt: at,
      endedAt: at,
    },
  ],
};
const fork = vi.fn<(index: number, nodeId: string | undefined) => void>();
let host: ActionHost | undefined;
let props: StepViewProps;
function visibleTree(tree: ReactNode): ReactNode {
  return Children.map(tree, (child) => {
    if (!isValidElement<{ children?: ReactNode; hidden?: boolean }>(child)) return child;
    return child.props.hidden
      ? null
      : cloneElement(child, undefined, visibleTree(child.props.children));
  });
}
beforeEach(() => {
  fork.mockReset();
  vi.stubGlobal("document", new EventTarget());
  props = {
    run: runFromView(view),
    graph: undefined,
    nodeId: "draft",
    stepIndex: 1,
    entryId: "support",
    readOnly: false,
    where: "Step 2",
    close: () => undefined,
    openFork: fork,
  };
});
afterEach(() => {
  host?.unmount();
  host = undefined;
  vi.unstubAllGlobals();
});

describe("a step that offers Replay from here", () => {
  it("shows it in the step's panel with the menu closed, in the one row beside Edit output and fork", () => {
    host = new ActionHost(() => <StepView {...props} />);
    const shown = visibleTree(host.tree);
    expect(controls(shown, "node-replay-visible")).toHaveLength(1);
    expect(controls(shown, "node-fork-edit")).toHaveLength(1);
    expect(controls(shown, "node-fork-actions")).toHaveLength(1);
    click(host, "node-fork-replay");
    expect(fork).toHaveBeenCalledExactlyOnceWith(0, undefined);
  });

  it("the ⋯ menu adds no second Replay from here beside the panel's", () => {
    host = new ActionHost(() => <StepView {...props} />);
    click(host, "step-menu");
    expect(controls(visibleTree(host.tree), "node-fork-replay")).toHaveLength(1);
  });

  it("shows none for a read-only step", () => {
    props = { ...props, readOnly: true };
    host = new ActionHost(() => <StepView {...props} />);
    expect(controls(visibleTree(host.tree), "node-fork-replay")).toHaveLength(0);
  });
});
