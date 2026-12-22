// @vitest-environment jsdom
// Studio's in-browser code editor works only for Omega JS/TS entries, never bridged Python/LangGraph entries.
// Bridged entries show a visible reason on both the selected node card and the step menu, and never open CodeEditor.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioGraphDocument, StudioGraphNode } from "@omega/studio-protocol/client";
import type { PanelProps } from "../app/registry.js";
import { StepMenu } from "../inspector/StepMenu.js";
import { NodeActionsScope, NodeCardActions } from "../presets/NodeActions.js";
import type { PresetControls } from "../presets/usePresets.js";
import { BRIDGE_CODE_EDIT_REASON, useNodeEditors, type NodeEditors } from "./node-editors.js";

vi.mock("../connection/ConnectionProvider.js", () => {
  const value = () => ({ connection: { info: { caller: { name: "Operator", kind: "operator", may: ["source:read"] } } }, epoch: 1, gate: { kind: "ready" } });
  return { useConnection: value, useOptionalConnection: value };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

function makeGraph(kind: string): StudioGraphDocument {
  return {
    protocol: "studio-graph/1",
    entryId: "entry-1",
    kind,
    static: true,
    workflowId: kind === "bridge" ? null : "wf-1",
    name: "Demo",
    fingerprint: "sha256:demo",
    entryNodeIds: ["step"],
    outputNodeId: "step",
    xray: { requested: 0, available: 0 },
    nodes: [
      { id: "step", localId: "step", parentId: null, depth: 0, kind: "tool", label: "Step", description: null, config: null, fingerprint: "f", subgraph: null }
    ],
    edges: [],
    issues: []
  };
}

/** Matches the exact document shape produced by projectStudioGraph(entry, { workflow: bridgeWorkflow(...) }, 0). */
function makeProjectedBridgeGraph(): StudioGraphDocument {
  return {
    protocol: "studio-graph/1",
    entryId: "chosen",
    kind: "bridge",
    static: true,
    workflowId: "bridge:langgraph:chosen",
    name: "LangGraph",
    fingerprint: "sha256:projected-bridge",
    entryNodeIds: ["__start__"],
    outputNodeId: "__end__",
    xray: { requested: 0, available: 0 },
    nodes: [
      { id: "__start__", localId: "__start__", parentId: null, depth: 0, kind: "input", label: "__start__", description: null, config: null, fingerprint: "f0", subgraph: null },
      { id: "agent", localId: "agent", parentId: null, depth: 0, kind: "node", label: "Agent", description: null, config: null, fingerprint: "f1", subgraph: null },
      { id: "__end__", localId: "__end__", parentId: null, depth: 0, kind: "output", label: "__end__", description: null, config: null, fingerprint: "f2", subgraph: null }
    ],
    edges: [
      { id: "edge.0", localId: "edge.0", parentId: null, source: "__start__", target: "agent", kind: "next", label: null, condition: null, config: null },
      { id: "edge.1", localId: "edge.1", parentId: null, source: "agent", target: "__end__", kind: "next", label: null, condition: null, config: null }
    ],
    issues: []
  };
}

const presets = { catalog: undefined } as unknown as PresetControls;

async function renderEditors(options: {
  graph: StudioGraphDocument | undefined;
  codeReadOnly?: boolean;
  openNode?: (nodeId: string, tab: string) => void;
  renderNodeCard?: StudioGraphNode;
  renderMenuNodeId?: string;
}): Promise<{ editors: NodeEditors; host: HTMLElement }> {
  let captured: NodeEditors | undefined;
  function Probe() {
    captured = useNodeEditors({
      entryId: options.graph?.entryId ?? "entry-1",
      graph: options.graph,
      run: undefined,
      load: undefined,
      capabilities: ["source-edit", "presets"],
      presets,
      readOnly: false,
      ...(options.codeReadOnly !== undefined ? { codeReadOnly: options.codeReadOnly } : {}),
      openNode: (nodeId, tab) => { options.openNode?.(nodeId, tab); },
      openRun: () => undefined,
      close: () => undefined
    });
    return (
      <NodeActionsScope value={captured.actions}>
        {options.renderNodeCard !== undefined && <NodeCardActions node={options.renderNodeCard} selected />}
        {options.renderMenuNodeId !== undefined && <StepMenu items={captured.menu(options.renderMenuNodeId)} />}
      </NodeActionsScope>
    );
  }
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<Probe />));
  return { editors: captured!, host };
}

describe("useNodeEditors", () => {
  it("offers Edit code… and card Code action for Omega JS/TS workflow nodes", async () => {
    const { editors } = await renderEditors({ graph: makeGraph("omega-workflow") });
    expect(editors.actions.code).toBeTypeOf("function");
    expect(editors.actions.codeReason).toBeUndefined();
    const item = editors.menu("step").find((entry) => entry.id === "node-code");
    expect(item).toBeDefined();
    expect(item?.reason).toBeUndefined();
  });

  it("shows a visible reason and disables Edit code… on projected bridge entries without opening CodeEditor", async () => {
    const projected = makeProjectedBridgeGraph();
    const agentNode = projected.nodes.find((n) => n.id === "agent")!;
    const openNode = vi.fn();
    const { editors, host: container } = await renderEditors({
      graph: projected,
      openNode,
      renderNodeCard: agentNode,
      renderMenuNodeId: "agent"
    });

    // No clickable Code button on the node card; visible reason shown directly on the selected card.
    expect(editors.actions.code).toBeUndefined();
    expect(editors.actions.codeReason).toBe(BRIDGE_CODE_EDIT_REASON);
    expect(container.querySelector('[data-testid="node-code"]')).toBeNull();
    const cardReason = container.querySelector(".node-code-refused");
    expect(cardReason?.textContent).toBe(BRIDGE_CODE_EDIT_REASON);

    // Editor refuses to open CodeEditor even if tab="code" is navigated directly.
    expect(editors.editor({ kind: "node", nodeId: "agent" }, "code", undefined, {} as PanelProps)).toBeUndefined();

    // Step menu exposes disabled Edit code… with the visible reason; clicking it never opens the code editor.
    const menuItems = editors.menu("agent");
    expect(menuItems).toContainEqual(expect.objectContaining({
      id: "node-code",
      label: "Edit code…",
      reason: BRIDGE_CODE_EDIT_REASON
    }));
    const menuButton = container.querySelector<HTMLButtonElement>('[data-testid="step-menu"]')!;
    await act(async () => { menuButton.click(); });
    const editCodeMenuItem = container.querySelector<HTMLButtonElement>('[data-testid="step-view-node-code"]')!;
    expect(editCodeMenuItem.getAttribute("aria-disabled")).toBe("true");
    expect(editCodeMenuItem.textContent).toContain(BRIDGE_CODE_EDIT_REASON);
    await act(async () => { editCodeMenuItem.click(); });
    expect(openNode).not.toHaveBeenCalled();

    // Start/end nodes do not show Edit code…
    expect(editors.menu("__start__")).toEqual([]);
    expect(editors.menu("__end__")).toEqual([]);
  });

  it("also applies the visible bridge reason when codeReadOnly is passed explicitly", async () => {
    const { editors } = await renderEditors({ graph: makeGraph("omega-workflow"), codeReadOnly: true });
    expect(editors.actions.code).toBeUndefined();
    expect(editors.actions.codeReason).toBe(BRIDGE_CODE_EDIT_REASON);
    expect(editors.menu("step")).toContainEqual(expect.objectContaining({
      id: "node-code",
      reason: BRIDGE_CODE_EDIT_REASON
    }));
  });
});
