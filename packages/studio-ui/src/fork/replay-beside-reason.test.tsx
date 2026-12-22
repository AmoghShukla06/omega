// a Wait step's panel says "A Wait step's answer can't be edited. Replay from here to answer it again." The
// way out it names is a visible "Replay from here" right beside that line (the step's ⋯ menu keeps its entry too).
// The walk's workflow: input (Question) -> draft (Draft reply) -> warehouse (Wait "Warehouse check") -> final (Reply).
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  StudioCheckpoint,
  StudioGraphDocument,
  StudioRunView,
} from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { runFromView } from "../run/run-model.js";
import { NodeForkActions } from "./ForkActions.js";

const at = (second: number) =>
  new Date(Date.parse("2026-11-29T10:00:00.000Z") + second * 1000).toISOString();
const cp = (id: string, superstep: number, next: readonly string[]): StudioCheckpoint => ({
  id,
  phase: "after_superstep",
  superstep,
  createdAt: at(superstep + 0.6),
  completedNodeIds: [],
  scheduledNodeIds: [],
  matchedEdgeIds: [],
  nextNodeIds: [...next],
  state: { at: id },
});
const step = (nodeId: string, kind: string, superstep: number, output: unknown) => ({
  nodeId,
  kind,
  status: "succeeded",
  superstep,
  startedAt: at(superstep),
  endedAt: at(superstep + 0.5),
  input: null,
  output,
});
const graph = {
  nodes: [
    { id: "input", localId: "input", kind: "input", label: "Question" },
    { id: "draft", localId: "draft", kind: "agent", label: "Draft reply" },
    { id: "warehouse", localId: "warehouse", kind: "wait", label: "Warehouse check" },
    { id: "final", localId: "final", kind: "output", label: "Reply" },
  ],
  edges: [],
} as unknown as StudioGraphDocument;
const view = {
  id: "run_3",
  status: "succeeded",
  threadId: null,
  checkpoints: [
    cp("c0", 0, ["draft"]),
    cp("c1", 1, ["warehouse"]),
    cp("c2", 2, ["final"]),
    cp("c3", 3, []),
  ],
  steps: [
    step("input", "input", 0, { input: "Where is my order A-1042?" }),
    step("draft", "agent", 1, { content: "Hi there!" }),
    step("warehouse", "wait", 2, { value: "Confirmed: ships Thursday" }),
    step("final", "output", 3, { reply: "Hi there!" }),
  ],
} as unknown as StudioRunView;
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
const verbs = (nodeId: string, readOnly = false) =>
  renderToStaticMarkup(
    <ConnectionProvider connection={connection}>
      <NodeForkActions
        run={runFromView(view)}
        graph={graph}
        readOnly={readOnly}
        openFork={() => undefined}
        nodeId={nodeId}
        replay={false}
      />
    </ConnectionProvider>,
  ).replaceAll("&#x27;", "'");

describe("the Wait step's panel offers the Replay from here its reason names", () => {
  it("shows a visible Replay from here beside the reason in the step view's verbs", () => {
    const html = verbs("warehouse");
    expect(html).toContain(
      "A Wait step's answer can't be edited. Replay from here to answer it again.",
    );
    expect(html).toMatch(
      /<button[^>]*data-testid="node-fork-replay-answer"[^>]*>Replay from here<\/button>/,
    );
    expect(html.indexOf("node-fork-edit-reason")).toBeLessThan(
      html.indexOf("node-fork-replay-answer"),
    );
  });

  it("adds no second Replay where the panel's own Replay from here is shown, and none for a step with Edit", () => {
    const panel = renderToStaticMarkup(
      <ConnectionProvider connection={connection}>
        <NodeForkActions
          run={runFromView(view)}
          graph={graph}
          readOnly={false}
          openFork={() => undefined}
          nodeId="warehouse"
        />
      </ConnectionProvider>,
    );
    expect(panel).toContain('data-testid="node-fork-replay"');
    expect(panel).not.toContain("node-fork-replay-answer");
    expect(verbs("draft")).not.toContain("node-fork-replay-answer");
  });

  it("offers nothing on a read-only page", () => {
    expect(verbs("warehouse", true)).not.toContain("Replay from here");
  });
});
