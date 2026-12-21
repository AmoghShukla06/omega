// the walk's Wait step (step 7): its step view says the answer by the map's name for the step ("You answered
// Warehouse check", not "Warehouse"), and the way out its reason names, Replay from here, is a visible action beside
// the reason, while the ⋯ menu keeps its entry.
import { Children, cloneElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  StudioCheckpoint,
  StudioGraphDocument,
  StudioRunView,
} from "@omega/studio-protocol/client";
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

const at = "2026-11-29T10:00:00Z";
const cp = (superstep: number, next: readonly string[]): StudioCheckpoint => ({
  id: `checkpoint-${superstep}`,
  phase: "after_superstep",
  superstep,
  createdAt: at,
  completedNodeIds: [],
  scheduledNodeIds: [],
  matchedEdgeIds: [],
  nextNodeIds: [...next],
  state: {},
});
const graph = {
  nodes: [
    {
      id: "input",
      localId: "input",
      kind: "input",
      label: "Question",
      parentId: null,
      depth: 0,
      subgraph: null,
      config: {},
      description: null,
    },
    {
      id: "draft",
      localId: "draft",
      kind: "agent",
      label: "Draft reply",
      parentId: null,
      depth: 0,
      subgraph: null,
      config: {},
      description: null,
    },
    {
      id: "warehouse",
      localId: "warehouse",
      kind: "wait",
      label: "Warehouse check",
      parentId: null,
      depth: 0,
      subgraph: null,
      config: {},
      description: null,
    },
    {
      id: "final",
      localId: "final",
      kind: "output",
      label: "Reply",
      parentId: null,
      depth: 0,
      subgraph: null,
      config: {},
      description: null,
    },
  ],
  edges: [],
} as unknown as StudioGraphDocument;
const view = {
  id: "run",
  workflowId: "order-reply",
  traceId: "trace",
  status: "succeeded",
  createdAt: at,
  updatedAt: at,
  startedAt: at,
  endedAt: at,
  output: { reply: "Good news" },
  supersteps: 4,
  threadId: null,
  entryId: "order-reply",
  checkpoints: [cp(0, ["draft"]), cp(1, ["warehouse"]), cp(2, ["final"]), cp(3, [])],
  steps: [
    {
      nodeId: "input",
      kind: "input",
      status: "succeeded",
      superstep: 0,
      input: null,
      output: { input: "Where is my order A-1042?" },
      startedAt: at,
      endedAt: at,
    },
    {
      nodeId: "draft",
      kind: "agent",
      status: "succeeded",
      superstep: 1,
      input: null,
      output: { content: "Good news" },
      startedAt: at,
      endedAt: at,
    },
    {
      nodeId: "warehouse",
      kind: "wait",
      status: "succeeded",
      superstep: 2,
      input: null,
      output: { nodeId: "warehouse", kind: "wait", value: "Confirmed: ships Thursday" },
      startedAt: at,
      endedAt: at,
    },
    {
      nodeId: "final",
      kind: "output",
      status: "succeeded",
      superstep: 3,
      input: null,
      output: { reply: "Good news" },
      startedAt: at,
      endedAt: at,
    },
  ],
} as unknown as StudioRunView;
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
    graph,
    nodeId: "warehouse",
    stepIndex: 2,
    entryId: "order-reply",
    readOnly: false,
    where: "Step 3",
    close: () => undefined,
    openFork: fork,
  };
});
afterEach(() => {
  host?.unmount();
  host = undefined;
  vi.unstubAllGlobals();
});

describe("the Wait step's view", () => {
  it("says the answer by the map's name for the step", () => {
    host = new ActionHost(() => <StepView {...props} />);
    const html = renderToStaticMarkup(host.tree).replaceAll("&#x27;", "'");
    expect(html).toContain("You answered Warehouse check");
    expect(html).not.toMatch(/You answered Warehouse(?! check)/);
  });

  it("shows Replay from here beside the reason, and the ⋯ menu keeps it", () => {
    host = new ActionHost(() => <StepView {...props} />);
    const visible = controls(visibleTree(host.tree), "node-fork-replay-answer");
    expect(visible).toHaveLength(1);
    click(host, "node-fork-replay-answer");
    expect(fork).toHaveBeenCalledExactlyOnceWith(1, undefined);
    click(host, "step-menu");
    expect(controls(visibleTree(host.tree), "node-fork-replay")).toHaveLength(1);
  });
});
