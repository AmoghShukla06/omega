import { afterEach, expect, it } from "vitest";
import {
  InMemoryWorkflowRunStore,
  workflowRunApprovalRequests,
  type AgentWorkflow,
  type JsonObject,
} from "@omega/core";
import { withStudioToken, type StudioInterrupt, type StudioRunView } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "../server.js";

// A decision sent by bound ID is saved under that ID when copies of one step share its approval ID. Any other ambiguity is
// refused as before: an alias or node ID whose approval ID names more than one pending approval, and a bound ID whose
// approval ID also names another approval through its node ID fallback.

const sharedAlias: AgentWorkflow = {
  id: "shared-alias",
  name: "Shared alias",
  outputNodeId: "result",
  nodes: [
    { id: "left", kind: "approval", config: { approvalId: "release", inputFrom: "input.left" } },
    { id: "right", kind: "approval", config: { approvalId: "release", inputFrom: "input.right" } },
    { id: "result", kind: "output" },
  ],
  edges: ["left", "right"].map((source) => ({
    id: `${source}-result`,
    source,
    target: "result",
    condition: { path: "output.kind", equals: "approval" },
  })),
};

// "release" is the approval ID of node "gate" and also the node ID fallback of node "release" (approval ID "other").
const fallbackAlias: AgentWorkflow = {
  id: "fallback-alias",
  name: "Fallback alias",
  outputNodeId: "result",
  nodes: [
    { id: "gate", kind: "approval", config: { approvalId: "release", inputFrom: "input.left" } },
    { id: "release", kind: "approval", config: { approvalId: "other", inputFrom: "input.right" } },
    { id: "result", kind: "output" },
  ],
  edges: ["gate", "release"].map((source) => ({
    id: `${source}-result`,
    source,
    target: "result",
    condition: { path: "output.kind", equals: "approval" },
  })),
};

// Both copies lead to one more approval, so a decision saved by bound ID is still in the bag when that one is decided.
const thirdGate: AgentWorkflow = {
  ...sharedAlias,
  id: "third-gate",
  nodes: [
    ...sharedAlias.nodes.slice(0, 2),
    { id: "publish", kind: "approval", config: { approvalId: "publish" } },
    { id: "result", kind: "output" },
  ],
  edges: [
    { id: "left-publish", source: "left", target: "publish" },
    { id: "right-publish", source: "right", target: "publish" },
    { id: "publish-result", source: "publish", target: "result" },
  ],
};

let server: StudioServerHandle | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function setup(workflow: AgentWorkflow) {
  const store = new InMemoryWorkflowRunStore();
  server = await startStudioServer({ store, fixture: { workflow } });
  const request = (path: string, init?: RequestInit) =>
    fetch(`${server!.url}/studio/v1${path}`, withStudioToken(server!.token, init ?? {}));
  const post = (path: string, body: unknown) =>
    request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const started = await post("/runs", { input: { left: "document A", right: "document B" } });
  expect(started.status).toBe(200);
  const run = (await started.json()) as StudioRunView;
  expect(run.status).toBe("waiting");
  const pending = async () => workflowRunApprovalRequests((await store.get(run.id))!);
  const saved = async () => (await store.get(run.id))!.input.metadata?.workflowApprovals;
  const interrupts = async () =>
    (
      (await (await request(`/interrupts?runId=${run.id}&status=all`)).json()) as {
        interrupts: StudioInterrupt[];
      }
    ).interrupts;
  const resume = (body: JsonObject) => post(`/runs/${run.id}/resume`, body);
  const resolve = (id: string, body: JsonObject) =>
    post(`/interrupts/${encodeURIComponent(id)}/resolve`, body);
  return { gates: await pending(), pending, saved, interrupts, resume, resolve };
}

async function refused(response: Response) {
  expect(response.status, await response.clone().text()).toBe(422);
  return (await response.json()).error as { code: string; message: string };
}

it("decides one of two approvals sharing an alias by bound ID, saves it under that ID and resolves only its interrupt", async () => {
  const {
    gates: [left, right],
    pending,
    saved,
    interrupts,
    resume,
  } = await setup(sharedAlias);
  expect([left!.approvalId, right!.approvalId]).toEqual(["release", "release"]);
  const approved = await resume({
    checkpointId: left!.checkpointId,
    metadata: { workflowApprovals: { [left!.id]: true } },
  });
  expect(approved.status, await approved.clone().text()).toBe(200);
  expect(await pending()).toMatchObject([
    { nodeId: "right", approvalId: "release", input: "document B" },
  ]);
  const bag = (await saved()) as JsonObject;
  expect(Object.keys(bag)).toEqual([left!.id]);
  const rows = await interrupts();
  expect(rows.filter((row) => row.nodeId === "left")).toMatchObject([
    { status: "resolved", resolution: { decision: "approve" } },
  ]);
  expect(rows.filter((row) => row.status === "pending")).toMatchObject([
    { nodeId: "right", input: "document B" },
  ]);
});

it("refuses the shared alias and a node ID whose alias is shared, deciding nothing", async () => {
  const { gates, pending, saved, resume } = await setup(sharedAlias);
  const byAlias = await refused(
    await resume({
      checkpointId: gates[0]!.checkpointId,
      metadata: { workflowApprovals: { release: true } },
    }),
  );
  expect(byAlias.code).toBe("invalid_decision");
  for (const { id } of gates) expect(byAlias.message).toContain(id);
  const byNode = await refused(
    await resume({
      checkpointId: gates[0]!.checkpointId,
      approval: { nodeId: "left", approved: true },
    }),
  );
  expect(byNode.code).toBe("invalid_decision");
  for (const { id } of gates) expect(byNode.message).toContain(id);
  expect((await pending()).map((item) => item.id)).toEqual(gates.map((item) => item.id));
  expect(await saved()).toBeUndefined();
});

it("refuses a bound ID and a node ID when the approval ID also names another approval through its node ID fallback", async () => {
  const { gates, pending, saved, resume } = await setup(fallbackAlias);
  const gate = gates.find((item) => item.nodeId === "gate")!;
  const other = gates.find((item) => item.nodeId === "release")!;
  expect([gate.approvalId, other.approvalId]).toEqual(["release", "other"]);
  for (const body of [
    { approval: { nodeId: "gate", approved: true } },
    { metadata: { workflowApprovals: { [gate.id]: true } } },
  ]) {
    const error = await refused(await resume({ checkpointId: gate.checkpointId, ...body }));
    expect(error.code).toBe("invalid_decision");
    expect(error.message).toContain(other.id);
  }
  expect((await pending()).map((item) => item.id)).toEqual(gates.map((item) => item.id));
  expect(await saved()).toBeUndefined();
});

it("after one of two shared-alias approvals is decided, the bare alias does not decide the other", async () => {
  const {
    gates: [left],
    pending,
    resume,
  } = await setup(sharedAlias);
  const approved = await resume({
    checkpointId: left!.checkpointId,
    metadata: { workflowApprovals: { [left!.id]: true } },
  });
  expect(approved.status, await approved.clone().text()).toBe(200);
  const [right] = await pending();
  const byAlias = await resume({
    checkpointId: right!.checkpointId,
    metadata: { workflowApprovals: { release: true } },
  });
  expect(byAlias.status, await byAlias.clone().text()).toBe(409);
  expect((await byAlias.json()).error.message).toBe(
    "Approval id does not identify one current review; select the listed approval",
  );
  expect((await pending()).map((item) => item.id)).toEqual([right!.id]);
});

it("resolves one interrupt of two approvals sharing an alias, saves it by bound ID and leaves the other pending", async () => {
  const { gates, pending, saved, interrupts, resolve } = await setup(sharedAlias);
  const left = gates.find((item) => item.nodeId === "left")!;
  const row = (await interrupts()).find((item) => item.nodeId === "left")!;
  const rejected = await resolve(row.id, { decision: "reject", reason: "Hold document A" });
  expect(rejected.status, await rejected.clone().text()).toBe(200);
  expect(await saved()).toEqual({ [left.id]: { approved: false, reason: "Hold document A" } });
  expect(await pending()).toMatchObject([{ nodeId: "right", input: "document B" }]);
  const rows = await interrupts();
  expect(rows.find((item) => item.nodeId === "left")).toMatchObject({
    status: "resolved",
    resolution: { decision: "reject", reason: "Hold document A" },
  });
  expect(rows.filter((item) => item.status === "pending")).toMatchObject([{ nodeId: "right" }]);
});

it("refuses to resolve an interrupt whose approval ID also names another approval through its node ID fallback", async () => {
  const { gates, pending, saved, interrupts, resolve } = await setup(fallbackAlias);
  const row = (await interrupts()).find((item) => item.nodeId === "gate")!;
  const error = await refused(await resolve(row.id, { decision: "approve" }));
  expect(error.code).toBe("invalid_decision");
  for (const { id } of gates) expect(error.message).toContain(id);
  expect((await pending()).map((item) => item.id)).toEqual(gates.map((item) => item.id));
  expect(await saved()).toBeUndefined();
});

it("refuses a bound ID that is no longer pending, and decides a later approval after a bound decision", async () => {
  const { gates, pending, resume } = await setup(thirdGate);
  const [left] = gates;
  const decide = async (key: string) =>
    resume({
      checkpointId: (await pending())[0]!.checkpointId,
      metadata: { workflowApprovals: { [key]: true } },
    });
  expect((await decide(left!.id)).status).toBe(200);
  const [right] = await pending();
  expect((await decide(left!.id)).status).toBe(409);
  expect((await pending()).map((item) => item.id)).toEqual([right!.id]);
  const second = await decide(right!.id);
  expect(second.status, await second.clone().text()).toBe(200);
  expect(await pending()).toMatchObject([{ nodeId: "publish", approvalId: "publish" }]);
  const third = await decide("publish");
  expect(third.status, await third.clone().text()).toBe(200);
  expect(await third.json()).toMatchObject({ status: "succeeded" });
});
