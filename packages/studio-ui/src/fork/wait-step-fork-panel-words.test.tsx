// @vitest-environment jsdom
// The fork takeover opened to edit a Wait or Approval step (JOURNEY-STUDIO S6): it says that step's answer
// can't be edited in the map's word for its kind ("Wait", "Approval"; graph/node-words.ts), never "Decisions", since
// the map's Decision node can be edited. Real panel and hooks on jsdom; the entry read and the connection are stubbed.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioEntry, StudioGraphDocument, StudioRunView } from "@omega/studio-protocol/client";
import type { PanelProps } from "../app/registry.js";
import { runFromView } from "../run/run-model.js";
import { ForkPanel } from "./ForkPanel.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../app/hooks.js", async (original) => ({
  ...await original<typeof import("../app/hooks.js")>(),
  useLoad: () => ({ state: "ready", value: { id: "order-router", kind: "workflow" } as unknown as StudioEntry })
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...await original<typeof import("../connection/ConnectionProvider.js")>(),
  useConnection: () => ({ connection: { call: () => new Promise(() => undefined) } })
}));
vi.mock("../run/PanelFrame.js", () => ({ PanelFrame: ({ children }: { children: unknown }) => <section>{children as never}</section> }));

const graph = { nodes: [
  { id: "input", kind: "input", label: null }, { id: "lane", kind: "decision", label: "Which lane?" },
  { id: "review", kind: "wait", label: "Ask a person" }, { id: "refund", kind: "approval", label: "Approve the refund" }
], edges: [] } as unknown as StudioGraphDocument;
const cp = (id: string, phase: string, superstep: number, nodes: Record<string, unknown>) =>
  ({ id, phase, superstep, createdAt: "", completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: { nodes } });
const view = {
  id: "run_1", status: "succeeded", threadId: "t1", entryId: "order-router",
  steps: [
    { nodeId: "input", kind: "input", status: "succeeded", superstep: 0, output: {} },
    { nodeId: "lane", kind: "decision", status: "succeeded", superstep: 1, output: "slow" },
    { nodeId: "review", kind: "wait", status: "succeeded", superstep: 2, output: { approved: true } },
    { nodeId: "refund", kind: "approval", status: "succeeded", superstep: 3, output: { decision: "approve" } }
  ],
  checkpoints: [
    cp("c0", "after_superstep", 0, { input: {} }), cp("c1", "after_superstep", 1, { lane: "slow" }),
    cp("c2", "after_superstep", 2, { review: { approved: true } }), cp("c3", "after_superstep", 3, { refund: { decision: "approve" } }),
    cp("c4", "finished", 3, {})
  ]
} as unknown as StudioRunView;

let root: Root;
let host: HTMLElement;
function mount(nodeId: string, index: number): void {
  const props = {
    selection: { kind: "fork", index, nodeId }, entryId: "order-router", graph, runId: "run_1", run: runFromView(view), stepIndex: undefined, tab: undefined,
    selectTab: () => undefined, readOnly: false, onRun: () => undefined, runNote: undefined, close: () => undefined, openRun: () => undefined
  } as unknown as PanelProps;
  act(() => { root.render(<ForkPanel {...props} />); });
}
const notEditable = () => host.querySelector<HTMLElement>('[data-testid="fork-not-editable"]');

beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("the fork takeover for a Wait or Approval step", () => {
  it("says the step's answer can't be edited, in the map's word for its kind", () => {
    mount("review", 2);
    expect(notEditable()?.textContent).toBe("A Wait step's answer can't be edited. Replay from the step before it to answer it again.");
    act(() => root.unmount()); root = createRoot(host);
    mount("refund", 3);
    expect(notEditable()?.textContent).toBe("An Approval step's answer can't be edited. Replay from the step before it to answer it again.");
  });

  it("still opens the editor for the map's Decision node", () => {
    mount("lane", 1);
    expect(notEditable()).toBeNull();
  });
});
