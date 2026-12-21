// A Wait step's reason line names Replay from here only when there is one (review): a wait that ran in the
// run's first step has no step before it to replay from, so its line says only that its answer can't be edited.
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
const graph = { nodes: [{ id: "input", kind: "input", label: null }, { id: "review", kind: "wait", label: "Ask a person" }], edges: [] } as unknown as StudioGraphDocument;
const view = {
  id: "run_1", status: "succeeded", threadId: null,
  checkpoints: [cp("c0", "after_superstep", 0, []), cp("c1", "finished", 0, [])],
  steps: [
    { nodeId: "input", kind: "input", status: "succeeded", superstep: 0, startedAt: at(0), endedAt: at(0.5), input: {} },
    { nodeId: "review", kind: "wait", status: "succeeded", superstep: 0, startedAt: at(0), endedAt: at(0.5), input: null, output: { approved: true } }
  ]
} as unknown as StudioRunView;
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);

describe("a Wait step with no step before it to replay from", () => {
  it("says its answer can't be edited and points at no Replay from here", () => {
    const html = renderToStaticMarkup(
      <ConnectionProvider connection={connection}>
        <NodeForkActions run={runFromView(view)} graph={graph} readOnly={false} openFork={() => undefined} nodeId="review" />
      </ConnectionProvider>
    ).replaceAll("&#x27;", "'");
    expect(html).not.toContain('data-testid="node-fork-replay"');
    expect(html).toContain(`data-testid="node-fork-edit-reason">A Wait step's answer can't be edited.</span>`);
    expect(html).not.toContain("Replay from here");
  });
});
