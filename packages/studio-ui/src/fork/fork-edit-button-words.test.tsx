// The node panel's edit action forks: it starts a new version of the turn and never changes the run it came from. Its
// button says so, "Edit output and fork", as the README's Time travel names it (JOURNEY-STUDIO step 3).
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioCheckpoint, StudioGraphDocument, StudioRunView } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { runFromView } from "../run/run-model.js";
import { NodeForkActions } from "./ForkActions.js";

const at = (second: number) => new Date(Date.parse("2026-10-31T10:00:00.000Z") + second * 1000).toISOString();
const cp = (id: string, phase: StudioCheckpoint["phase"], superstep: number, next: readonly string[]): StudioCheckpoint => ({
  id, phase, superstep, createdAt: at(superstep + 0.6), completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [...next], state: { at: id }
});
const graph = { nodes: [{ id: "input", kind: "input", label: null }, { id: "check", kind: "tool", label: "Check the order" }], edges: [] } as unknown as StudioGraphDocument;
const view = {
  id: "run_1", status: "succeeded", threadId: null,
  checkpoints: [cp("c0", "after_superstep", 0, ["check"]), cp("c1", "after_superstep", 1, []), cp("c2", "finished", 1, [])],
  steps: [
    { nodeId: "input", kind: "input", status: "succeeded", superstep: 0, startedAt: at(0), endedAt: at(0.5), input: { order_id: "A-1001" } },
    { nodeId: "check", kind: "tool", status: "succeeded", superstep: 1, startedAt: at(1), endedAt: at(1.5), input: null, output: { lane: "fast" } }
  ]
} as unknown as StudioRunView;
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);

describe("the node panel's edit action", () => {
  it('reads "Edit output and fork", the README\'s name for what it does', () => {
    const html = renderToStaticMarkup(
      <ConnectionProvider connection={connection}>
        <NodeForkActions run={runFromView(view)} graph={graph} readOnly={false} openFork={() => undefined} nodeId="check" />
      </ConnectionProvider>
    );
    expect(html).toContain('data-testid="node-fork-edit"');
    expect(html).toContain(">Edit output and fork</button>");
    expect(html).not.toContain("Edit output and continue");
  });
});
