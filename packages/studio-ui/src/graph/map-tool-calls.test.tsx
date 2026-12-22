// @vitest-environment jsdom
// An agent's tool calls on the map (graph/map-tool-calls.ts, MapToolCalls.tsx): the graph declares an agent as one node, so the map
// draws the tools its step called in the run shown under its card, one small tool card per tool (×N for repeats), each with its
// state in words and a way to the step's Calls. Drawn only for a top-level agent that ran by the moment shown; never for a step
// dimmed to an earlier moment, one Not run, or one reused from the run a fork came from; never part of the graph document.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioNodeCall, StudioNodeToolCall } from "@omega/studio-protocol/client";
import { flowNodes, type CanvasOverlay } from "./flow.js";
import { layoutGraph } from "./layout.js";
import { MapToolCalls } from "./MapToolCalls.js";
import {
  agentNodeIds,
  toolCallsOf,
  toolCallWords,
  withToolCalls,
  TOOL_CALL_LOOK,
} from "./map-tool-calls.js";
import { Outline } from "./Outline.js";
import { gedge, gnode, graphDoc } from "./map-test-runs.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const GRAPH = graphDoc(
  [
    gnode("input", "input"),
    gnode("assist", "agent", {
      label: "Assist",
      config: { agentId: "assist", model: "fn:support", tools: ["write_file", "lookup_order"] },
    }),
    gnode("export", "tool", { config: { tool: "export_report" } }),
    gnode("final", "output"),
  ],
  [gedge("input", "assist"), gedge("assist", "export"), gedge("export", "final")],
);

let seq = 0;
function toolCall(
  toolName: string,
  status: StudioNodeToolCall["status"],
  durationMs: number | null = 120,
): StudioNodeCall {
  seq += 1;
  return {
    kind: "tool",
    seq,
    at: "2026-12-19T12:00:00.000Z",
    call: {
      callId: `call_${seq}`,
      toolName,
      source: "agent",
      tag: null,
      status,
      startedAt: null,
      durationMs,
      progress: [],
      error: status === "failed" ? "boom" : null,
      arguments: null,
    } as unknown as StudioNodeToolCall,
  };
}
const modelCall = (): StudioNodeCall => ({
  kind: "model",
  seq: ++seq,
  at: "2026-12-19T12:00:00.000Z",
  call: {} as never,
});

const overlay = (extra: Partial<CanvasOverlay> = {}): CanvasOverlay => ({
  statuses: { input: "done", assist: "done", export: "done", final: "done" },
  taken: new Set(),
  selectedNodeId: undefined,
  cards: new Map(),
  ...extra,
});

describe("an agent step's tool calls, one per tool", () => {
  it("groups by tool in the order first called, counts repeats, sums the time and leaves model calls out", () => {
    const tools = toolCallsOf([
      modelCall(),
      toolCall("lookup_order", "succeeded", 100),
      modelCall(),
      toolCall("write_file", "succeeded", 300),
      toolCall("lookup_order", "succeeded", 300),
    ]);
    expect(tools.map((tool) => [tool.name, tool.calls, tool.status, tool.time])).toEqual([
      ["lookup_order", 2, "succeeded", "0.4 s"],
      ["write_file", 1, "succeeded", "0.3 s"],
    ]);
    expect(tools[0]!.callIds).toHaveLength(2);
  });

  it("reads a tool's calls together: running, else waiting for a person, else failed, else done, else refused", () => {
    const status = (...states: StudioNodeToolCall["status"][]) =>
      toolCallsOf(states.map((state) => toolCall("t", state)))[0]!.status;
    expect(status("succeeded", "running")).toBe("running");
    expect(status("waiting", "succeeded")).toBe("waiting");
    expect(status("succeeded", "failed")).toBe("failed");
    expect(status("not-run", "succeeded")).toBe("succeeded");
    expect(status("not-run")).toBe("not-run");
    expect(TOOL_CALL_LOOK["not-run"].word).toBe("Refused");
    expect(TOOL_CALL_LOOK.waiting.word).toBe("Waiting for you");
  });

  it("gives no time when no call recorded one (a call still waiting, a content lane that kept none)", () => {
    expect(toolCallsOf([toolCall("write_file", "waiting", null)])[0]!.time).toBeUndefined();
  });

  it("says them in words for the outline and a card's name", () => {
    expect(
      toolCallWords(
        toolCallsOf([
          toolCall("write_file", "succeeded"),
          toolCall("lookup_order", "failed"),
          toolCall("lookup_order", "failed"),
        ]),
      ),
    ).toBe("called write_file (Done), lookup_order 2 times (Failed)");
  });
});

describe("which cards get them", () => {
  const calls = new Map([
    ["assist", [toolCall("write_file", "succeeded")]],
    ["export", [toolCall("export_report", "succeeded")]],
  ]);

  it("only the top-level agents, and only ones that ran by the moment shown", () => {
    expect(agentNodeIds(GRAPH)).toEqual(["assist"]);
    expect(
      withToolCalls(overlay(), GRAPH, calls)
        .cards?.get("assist")
        ?.tools?.map((tool) => tool.name),
    ).toEqual(["write_file"]);
    // A tool step is its own node already: never a second card for it.
    expect(withToolCalls(overlay(), GRAPH, calls).cards?.get("export")?.tools).toBeUndefined();
    for (const skipped of [
      overlay({ statuses: { input: "done", assist: "not-run" } }),
      overlay({ dimmed: new Set(["assist"]) }),
      overlay({ inherited: new Set(["assist"]) }),
    ])
      expect(withToolCalls(skipped, GRAPH, calls).cards?.get("assist")?.tools).toBeUndefined();
  });

  it("keeps the card's other facts, and returns the overlay as it was when nothing is drawn (the declared graph, no calls)", () => {
    const base = overlay({ cards: new Map([["assist", { time: "1.2 s" }]]) });
    expect(withToolCalls(base, GRAPH, calls).cards?.get("assist")).toMatchObject({
      time: "1.2 s",
      tools: [{ name: "write_file" }],
    });
    expect(withToolCalls(base, GRAPH, new Map())).toBe(base);
    const declared = overlay({ statuses: undefined });
    expect(withToolCalls(declared, GRAPH, calls)).toBe(declared);
    // The graph document is untouched: no node or edge is added for a call.
    expect(GRAPH.nodes).toHaveLength(4);
    expect(GRAPH.edges).toHaveLength(3);
  });

  it("the agent's flow node says them in its name and carries the way to its Calls; one flow node per document node still", () => {
    const shown = withToolCalls(overlay(), GRAPH, calls);
    const open = vi.fn();
    const nodes = flowNodes(
      GRAPH,
      layoutGraph(GRAPH),
      shown,
      () => undefined,
      "aggregated",
      undefined,
      undefined,
      open,
    );
    expect(nodes).toHaveLength(GRAPH.nodes.length);
    const assist = nodes.find((node) => node.id === "assist")!;
    expect(assist.ariaLabel).toBe("Assist, agent node, done, called write_file (Done)");
    assist.data.onOpenCalls?.("assist");
    expect(open).toHaveBeenCalledWith("assist");
    expect(nodes.find((node) => node.id === "export")!.data.onOpenCalls).toBeUndefined();
  });
});

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});
function draw(element: ReactElement): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(element));
  return host;
}

describe("drawn under the card", () => {
  const tools = toolCallsOf([
    toolCall("write_file", "waiting", null),
    toolCall("lookup_order", "succeeded", 200),
    toolCall("lookup_order", "succeeded", 200),
  ]);

  it("is a group named for the agent with one labelled button per tool, each opening the step's Calls without selecting the card", () => {
    const open = vi.fn();
    const cardClick = vi.fn();
    const page = draw(
      <div onClick={cardClick}>
        <MapToolCalls agent="Assist" tools={tools} open={open} />
      </div>,
    );
    const group = page.querySelector('[data-testid="map-tool-calls"]')!;
    expect(group.getAttribute("role")).toBe("group");
    expect(group.getAttribute("aria-label")).toBe("Tool calls by Assist");
    const buttons = [...page.querySelectorAll<HTMLButtonElement>('[data-testid="map-tool-call"]')];
    expect(buttons.map((button) => button.tagName)).toEqual(["BUTTON", "BUTTON"]);
    expect(buttons.map((button) => button.dataset.tool)).toEqual(["write_file", "lookup_order"]);
    expect(buttons.map((button) => button.dataset.status)).toEqual(["waiting", "succeeded"]);
    expect(buttons[0]!.getAttribute("aria-label")).toBe(
      "write_file, tool, waiting for you. Open Assist's calls",
    );
    expect(buttons[1]!.getAttribute("aria-label")).toBe(
      "lookup_order, tool, called 2 times, done, 0.4 s. Open Assist's calls",
    );
    // A name cut to fit keeps its whole text one hover away.
    expect(buttons[0]!.title).toBe("write_file: Waiting for you. Open Assist's calls");
    // State is icon and word, never colour alone; the repeat count is shown.
    expect(buttons[0]!.textContent).toContain("Waiting for you");
    expect(buttons[1]!.textContent).toContain("×2");
    act(() => buttons[1]!.click());
    expect(open).toHaveBeenCalledTimes(1);
    expect(cardClick).not.toHaveBeenCalled();
  });

  it("Enter on a tool card stays with it (the card under it does not take the key)", () => {
    const cardKey = vi.fn();
    const page = draw(
      <div onKeyDown={cardKey}>
        <MapToolCalls agent="Assist" tools={tools} open={() => undefined} />
      </div>,
    );
    const button = page.querySelector<HTMLButtonElement>('[data-testid="map-tool-call"]')!;
    act(() => {
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(cardKey).not.toHaveBeenCalled();
  });

  it("where the map cannot open the Calls, the tools are words, not buttons", () => {
    const page = draw(<MapToolCalls agent="Assist" tools={tools} open={undefined} />);
    expect(page.querySelectorAll("button")).toHaveLength(0);
    expect(page.querySelectorAll('[data-testid="map-tool-call"]')).toHaveLength(2);
  });

  it("the outline says the agent's tool calls after its status", () => {
    const shown = withToolCalls(
      overlay(),
      GRAPH,
      new Map([["assist", [toolCall("write_file", "succeeded")]]]),
    );
    const page = draw(
      <Outline
        graph={GRAPH}
        statuses={shown.statuses}
        cards={shown.cards}
        onSelectNode={() => undefined}
      />,
    );
    const items = [...page.querySelectorAll('[data-testid="outline"] button')].map(
      (item) => item.textContent,
    );
    expect(items).toContain("assist, agent, Done, called write_file (Done)");
    expect(items).toHaveLength(GRAPH.nodes.length);
  });
});
