import { afterEach, expect, it } from "vitest";
import { InMemoryWorkflowRunStore, workflowApprovalRequest, workflowRunApprovalRequests, type AgentWorkflow, type JsonObject } from "@omega/core";
import { withStudioToken, type StudioRunView } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "../server.js";

const child: AgentWorkflow = {
  id: "parallel-reviews", name: "Parallel reviews", outputNodeId: "result",
  nodes: [
    { id: "left", kind: "approval", config: { approvalId: "release", inputFrom: "input.left" } },
    { id: "right", kind: "approval", config: { approvalId: "release", inputFrom: "input.right" } },
    { id: "result", kind: "output" }
  ],
  edges: ["left", "right"].map(source => ({ id: `${source}-result`, source, target: "result", condition: { path: "output.kind", equals: "approval" } }))
};
const workflow: AgentWorkflow = {
  id: "parent-review", name: "Parent review", outputNodeId: "review", edges: [],
  nodes: [{ id: "review", kind: "workflow", config: { workflow: child as unknown as JsonObject } }]
};

let server: StudioServerHandle | undefined;
afterEach(async () => { await server?.close(); server = undefined; });

async function setup(entry: AgentWorkflow = workflow, input: JsonObject = { left: "document A", right: "document B" }) {
  const store = new InMemoryWorkflowRunStore();
  server = await startStudioServer({ store, fixture: { workflow: entry } });
  const post = (path: string, body: unknown) => fetch(`${server!.url}/studio/v1${path}`, withStudioToken(server!.token, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
  }));
  const started = await post("/runs", { input });
  expect(started.status).toBe(200);
  const run = await started.json() as StudioRunView;
  expect(run.status).toBe("waiting");
  const pending = async () => workflowRunApprovalRequests((await store.get(run.id))!);
  const gates = await pending();
  expect(gates).toMatchObject([
    { approvalId: "review/release", id: expect.stringMatching(/^approval:v1:/), input: input.left ?? input.doc },
    { approvalId: "review/release", id: expect.stringMatching(/^approval:v1:/), input: input.right ?? input.doc }
  ]);
  expect(gates[0]!.id).not.toBe(gates[1]!.id);
  const resume = (checkpointId: string, workflowApprovals: JsonObject) => post(`/runs/${run.id}/resume`, { checkpointId, metadata: { workflowApprovals } });
  return { store, runId: run.id, gates, pending, resume };
}

it("resumes each child by its current bound ID without deciding its sibling", async () => {
  const { gates: [left, right], pending, resume } = await setup();
  const approved = await resume(left!.checkpointId, { [left!.id]: true });
  expect(approved.status, await approved.clone().text()).toBe(200);
  expect(await approved.json()).toMatchObject({ status: "waiting" });
  const remaining = await pending();
  expect(remaining).toMatchObject([{ approvalId: right!.approvalId, input: right!.input }]);
  const [current] = remaining;
  const rejected = await resume(current!.checkpointId, { [current!.id]: { approved: false, reason: "Hold document B" } });
  expect(rejected.status, await rejected.clone().text()).toBe(200);
  expect(await rejected.json()).toMatchObject({ status: "succeeded", output: { inputs: [
    { nodeId: "left", approved: true, input: "document A" },
    { nodeId: "right", approved: false, input: "document B", reason: "Hold document B" }
  ] } });
});

it("refuses a shared child alias with both exact IDs in the Studio error", async () => {
  const { gates, pending, resume } = await setup();
  const refused = await resume(gates[0]!.checkpointId, { "review/release": true });
  expect(refused.status).toBe(422);
  const { error } = await refused.json();
  expect(error.code).toBe("invalid_decision");
  for (const { id } of gates) expect(error.message).toContain(id);
  expect(await pending()).toEqual(gates);
});

it("does not let the shared child alias decide the sibling left after one bound decision", async () => {
  const { gates: [left], pending, resume } = await setup();
  const approved = await resume(left!.checkpointId, { [left!.id]: true });
  expect(approved.status, await approved.clone().text()).toBe(200);
  const [right] = await pending();
  const byAlias = await resume(right!.checkpointId, { "review/release": true });
  expect(byAlias.status, await byAlias.clone().text()).toBe(409);
  expect((await pending()).map(item => item.id)).toEqual([right!.id]);
});

it("does not let the shared child alias decide the sibling when both copies review the same input", async () => {
  const sameInput = { ...child, nodes: child.nodes.map(node => node.kind === "approval" ? { ...node, config: { ...node.config, inputFrom: "input.doc" } } : node) };
  const { store, runId, gates: [left], pending, resume } = await setup(
    { ...workflow, nodes: [{ id: "review", kind: "workflow", config: { workflow: sameInput as unknown as JsonObject } }] }, { doc: "document" });
  const approved = await resume(left!.checkpointId, { [left!.id]: true });
  expect(approved.status, await approved.clone().text()).toBe(200);
  const [right] = await pending();
  const byAlias = await resume(right!.checkpointId, { "review/release": true });
  expect(byAlias.status, await byAlias.clone().text()).toBe(409);
  expect((await pending()).map(item => item.id)).toEqual([right!.id]);
  // `omega workflow approve <run> --approval review/release` selects through the same lookup.
  expect(workflowApprovalRequest(await store.list(), runId, "review/release")).toBeUndefined();
  const byId = await resume(right!.checkpointId, { [right!.id]: true });
  expect(byId.status, await byId.clone().text()).toBe(200);
  expect(await byId.json()).toMatchObject({ status: "succeeded" });
});
