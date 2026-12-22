// @vitest-environment jsdom
// (JOURNEY-STUDIO step 5): both comparisons name a step as the map does ("Check the order", not `check`), from
// the graph the page read for the entry (the story's and the map's own names), and "Compare with the run it came from"
// shows a wait that was answered as one step, as the map and the story do, not its waiting record beside its answer.
import type {
  StudioCheckpointState,
  StudioGraphDocument,
  StudioRunView,
} from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { keptEntryGraph } from "../story/agent-name.js";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";
import { RunCompare } from "./RunCompare.js";

const session = vi.hoisted(() => ({
  connection: { call: vi.fn() },
  epoch: 1,
  gate: { kind: "ready" },
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => session }));
vi.mock("../changes/ProjectProvider.js", () => ({
  useProject: () => ({ removedRuns: new Set<string>() }),
}));

const node = (id: string, kind: string, label: string | null) => ({
  id,
  localId: id,
  parentId: null,
  depth: 0,
  kind,
  label,
  description: null,
  config: null,
  fingerprint: id,
  subgraph: null,
});
// The support-desk sample's Order router, as the map names its steps.
const graph = {
  nodes: [
    node("input", "input", null),
    node("check", "tool", "Check the order"),
    node("lane", "decision", "Which lane?"),
    node("review", "wait", "Ask a person"),
    node("fast", "tool", "Fast lane"),
    node("sync", "tool", "Sync to CRM"),
    node("final", "output", "Result"),
  ],
  edges: [],
} as unknown as StudioGraphDocument;

const step = (nodeId: string, superstep: number, output: unknown, status = "succeeded") => ({
  nodeId,
  superstep,
  kind: "tool",
  status,
  input: null,
  startedAt: "2026-11-29T04:59:14Z",
  endedAt: "2026-11-29T04:59:15Z",
  ...(output === undefined ? {} : { output }),
});
const parent = {
  id: "run-p",
  entryId: "order-router",
  threadId: null,
  status: "succeeded",
  checkpoints: [],
  createdAt: "2026-11-29T04:58:00Z",
  steps: [
    step("input", 0, { order_id: "A-1001" }),
    step("check", 1, { lane: "fast" }),
    step("lane", 2, "fast"),
    step("fast", 3, { reserved: true }),
    step("sync", 4, undefined, "failed"),
  ],
} as unknown as StudioRunView;
const child = {
  ...parent,
  id: "run-f",
  createdAt: "2026-11-29T04:59:00Z",
  lineage: {
    relation: "fork",
    parentRunId: "run-p",
    parentCheckpointId: "p2",
    parentStep: 2,
    rootRunId: "run-p",
    editedNodeIds: ["check"],
    inheritedNodeIds: ["input"],
    reason: null,
    createdAt: "2026-11-29T04:59:00Z",
  },
  steps: [
    step("input", 0, { order_id: "A-1001" }),
    step("check", 1, { lane: "slow" }),
    step("lane", 2, "slow"),
    // The wait asked (its waiting record), then the answer resumed it: one Ask a person step.
    step("review", 3, undefined, "waiting"),
    step("review", 3, { approve: true }),
    step("sync", 4, { synced: "A-1001" }),
    step("final", 5, { synced: "A-1001" }),
  ],
} as unknown as StudioRunView;
const saved = (runId: string, id: string, superstep: number): StudioCheckpointState => ({
  runId,
  threadId: null,
  checkpoint: {
    id,
    superstep,
    createdAt: `2026-11-29T04:59:1${superstep}Z`,
    state: { step: id },
    phase: "after_superstep",
    completedNodeIds: [],
    scheduledNodeIds: [],
    nextNodeIds: [],
    matchedEdgeIds: [],
  },
});
const checkpoints: Record<string, StudioCheckpointState[]> = {
  "run-p": [saved("run-p", "p1", 1), saved("run-p", "p2", 2)],
  "run-f": [saved("run-f", "f1", 1), saved("run-f", "f2", 2)],
};
const views: Record<string, StudioRunView> = { "run-p": parent, "run-f": child };

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (
    this: HTMLElement,
  ) {
    return [this.getBoundingClientRect()] as unknown as DOMRectList;
  });
  const api = {
    getRun: async (runId: string) => views[runId],
    checkpoint: async (runId: string, id: string) =>
      checkpoints[runId]!.find((item) => item.checkpoint.id === id)!,
    checkpoints: async (runId: string) => ({ items: [...(checkpoints[runId] ?? [])].reverse() }),
    listRuns: async () => ({ runs: [child, parent], nextOffset: null }),
    listThreads: async () => ({ threads: [] }),
    send: async () => undefined,
  };
  session.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) =>
    read(api),
  );
  // The entry page read the Order router's graph, as it does before any turn is shown.
  keptEntryGraph(session.connection, session.epoch, "order-router", graph);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

it("Compare with the run it came from names each step as the map does and shows an answered wait once", async () => {
  await act(async () =>
    root.render(
      <RunCompare child={child} parent={{ kind: "unnumbered", runId: "run-p", stateless: true }} />,
    ),
  );
  await settle();
  const rows = [...host.querySelectorAll('[data-testid="run-compare"] li')].map(
    (row) => row.textContent ?? "",
  );
  for (const name of [
    "Check the order",
    "Which lane?",
    "Ask a person",
    "Sync to CRM",
    "Fast lane",
    "Result",
  ]) {
    expect(
      rows.filter((row) => row.startsWith(name)),
      `one row for ${name}: ${rows.join(" | ")}`,
    ).toHaveLength(1);
  }
  expect(host.querySelector('[data-testid="run-compare"] code')).toBeNull();
});

it("Compare checkpoints across runs names the node that wrote each checkpoint as the map does", async () => {
  window.history.replaceState(null, "", "#/e/order-router?run=run-f&cmp=run-f%2Cf2%2Crun-p%2Cp2");
  await act(async () =>
    root.render(
      <checkpointCompareDrawer.Drawer
        close={() => undefined}
        entryId="order-router"
        runId="run-f"
        threadId={undefined}
        run={undefined}
        focus={undefined}
      />,
    ),
  );
  await settle();
  await settle();
  expect(host.querySelector('[data-testid="compare-left-writer"]')?.textContent).toContain(
    "written by Which lane?",
  );
  expect(host.querySelector('[data-testid="compare-right-writer"]')?.textContent).toContain(
    "written by Which lane?",
  );
  const options = [
    ...host.querySelectorAll<HTMLOptionElement>('[data-testid="compare-left-checkpoint"] option'),
  ].map((option) => option.textContent);
  expect(options.some((label) => label?.startsWith("Step 2 · Check the order · "))).toBe(true);
  expect(options.some((label) => label?.startsWith("Step 3 · Which lane? · "))).toBe(true);
  expect(options.some((label) => label?.includes(" · lane · "))).toBe(false);
});
