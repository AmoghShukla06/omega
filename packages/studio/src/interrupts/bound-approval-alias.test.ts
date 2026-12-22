import { afterEach, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  createOmega,
  InMemoryWorkflowRunStore,
  workflowApprovalRequest,
  workflowRunApprovalRequests,
  type AgentWorkflow,
  type JsonObject,
} from "@omega/core";
import { withStudioToken, type StudioInterrupt, type StudioRunView } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "../server.js";

// A decision sent by bound ID decides one of the copies of a step that share its approval ID. Core refuses a stored bound ID
// that is no longer pending, so the decision is kept in Studio's own metadata, never in `workflowApprovals`. Any other
// ambiguity is refused as before: an alias or node ID whose approval ID names more than one pending approval, and a bound
// ID whose approval ID also names another approval through its node ID fallback.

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

// Both copies lead to one more approval, which is decided after the decisions kept by bound ID.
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

const DEADLINE = { expiresAfterMs: 600_000 };
const AFTER_DEADLINE = new Date(Date.now() + 3_600_000);
const expiring: AgentWorkflow = {
  ...sharedAlias,
  id: "expiring",
  nodes: sharedAlias.nodes.map((node) =>
    node.kind === "approval"
      ? { ...node, config: { ...node.config, ...DEADLINE, onExpire: { value: true } } }
      : node,
  ),
};
const expiringChild: AgentWorkflow = {
  id: "expiring-parent",
  name: "Expiring parent",
  outputNodeId: "review",
  edges: [],
  nodes: [
    { id: "review", kind: "workflow", config: { workflow: expiring as unknown as JsonObject } },
  ],
};
const thenWait: AgentWorkflow = {
  ...thirdGate,
  id: "then-wait",
  nodes: thirdGate.nodes.map((node) =>
    node.id === "publish"
      ? { id: "publish", kind: "wait", config: { ...DEADLINE, onExpire: { value: "no answer" } } }
      : node,
  ),
};

const inSequence: AgentWorkflow = {
  id: "in-sequence",
  name: "In sequence",
  outputNodeId: "result",
  nodes: [
    { id: "first", kind: "approval", config: { approvalId: "first" } },
    { id: "publish", kind: "approval", config: { approvalId: "publish" } },
    { id: "result", kind: "output" },
  ],
  edges: [
    { id: "first-publish", source: "first", target: "publish" },
    { id: "publish-result", source: "publish", target: "result" },
  ],
};

let server: StudioServerHandle | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function setup(workflow: AgentWorkflow, contentLane: "local" | "off" = "local") {
  const store = new InMemoryWorkflowRunStore();
  server = await startStudioServer({ store, fixture: { workflow }, contentLane });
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
  const record = async () => (await store.get(run.id))!;
  const saved = async () => (await record()).input.metadata?.workflowApprovals;
  const kept = async () => (await record()).input.metadata?.studioBoundApprovals;
  const interrupts = async () =>
    (
      (await (await request(`/interrupts?runId=${run.id}&status=all`)).json()) as {
        interrupts: StudioInterrupt[];
      }
    ).interrupts;
  const resume = (body: JsonObject) => post(`/runs/${run.id}/resume`, body);
  const resolve = (id: string, body: JsonObject) =>
    post(`/interrupts/${encodeURIComponent(id)}/resolve`, body);
  const approve = async (id: string) => {
    const response = await resume({
      checkpointId: (await pending())[0]!.checkpointId,
      metadata: { workflowApprovals: { [id]: true } },
    });
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()) as StudioRunView;
  };
  const gates = await pending();
  const reads = async () => {
    const paths = ["", "/state", "/checkpoints", "/trace-tree", "/stream?mode=events"].map(
      (path) => `/runs/${run.id}${path}`,
    );
    paths.push(`/interrupts?runId=${run.id}&status=all`, `/receipts?runId=${run.id}`);
    const answers = await Promise.all(
      paths.map(async (path) => {
        const response = await request(path);
        expect(response.status, path).toBe(200);
        return [path, await response.text()] as const;
      }),
    );
    return Object.fromEntries(answers);
  };
  return {
    store,
    gates,
    pending,
    record,
    saved,
    kept,
    interrupts,
    post,
    reads,
    resume,
    resolve,
    approve,
  };
}

async function refused(response: Response) {
  expect(response.status, await response.clone().text()).toBe(422);
  return (await response.json()).error as { code: string; message: string };
}

it("decides one of two approvals sharing an alias by bound ID and resolves only its interrupt", async () => {
  const {
    gates: [left, right],
    pending,
    saved,
    kept,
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
  expect(await saved()).toBeUndefined();
  expect(await kept()).toEqual({ [left!.id]: { approvalId: "release", decision: true } });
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

it("resolves one interrupt of two approvals sharing an alias and leaves the other pending", async () => {
  const { gates, pending, saved, kept, interrupts, resolve } = await setup(sharedAlias);
  const left = gates.find((item) => item.nodeId === "left")!;
  const row = (await interrupts()).find((item) => item.nodeId === "left")!;
  const rejected = await resolve(row.id, { decision: "reject", reason: "Hold document A" });
  expect(rejected.status, await rejected.clone().text()).toBe(200);
  expect(await saved()).toBeUndefined();
  expect(await kept()).toEqual({
    [left.id]: { approvalId: "release", decision: { approved: false, reason: "Hold document A" } },
  });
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

it.each([
  ["at the top level", expiring],
  ["in a child workflow", expiringChild],
])(
  "sweeps the copy left after one bound decision once its deadline passes, %s",
  async (_where, workflow) => {
    const { store, gates, pending, record, approve } = await setup(workflow);
    await approve(gates[0]!.id);
    expect(await pending()).toHaveLength(1);
    const swept = await createOmega({ autoTracing: false }).expireDueWorkflowRuns(store, {
      at: AFTER_DEADLINE,
    });
    const { id, status } = await record();
    expect(swept).toEqual({ resumed: [{ id, status: "succeeded" }], skipped: [] });
    expect(status).toBe("succeeded");
  },
);

it("sweeps a later wait after both copies are decided by bound ID", async () => {
  const { store, gates, pending, record, approve } = await setup(thenWait);
  await approve(gates[0]!.id);
  await approve((await pending())[0]!.id);
  expect(await pending()).toEqual([]);
  const swept = await createOmega({ autoTracing: false }).expireDueWorkflowRuns(store, {
    at: AFTER_DEADLINE,
  });
  expect(swept).toEqual({
    resumed: [{ id: (await record()).id, status: "succeeded" }],
    skipped: [],
  });
});

it("leaves a stored input that Core resumes with the next decision added", async () => {
  const { gates, pending, record, approve } = await setup(sharedAlias);
  await approve(gates[0]!.id);
  const [right] = await pending();
  const { id, workflow, input, run } = await record();
  const stored = input.metadata?.workflowApprovals as JsonObject | undefined;
  const resumed = await new AgentWorkflowRunner({
    runtime: createOmega({ autoTracing: false }).runtime,
  }).resume(
    workflow,
    {
      ...input,
      metadata: { ...input.metadata, workflowApprovals: { ...stored, [right!.id]: true } },
    },
    {
      checkpoint: run.checkpoints.at(-1)!,
      previousSteps: run.steps,
      previousCheckpoints: run.checkpoints,
      runId: id,
    },
  );
  expect(resumed.status).toBe("succeeded");
});

it("decides both copies in one batch, keeping each decision and reason", async () => {
  const { gates, record, saved, kept, interrupts, post } = await setup(thenWait);
  const rows = await interrupts();
  const reasons = { left: "Hold document A", right: "Hold document B" } as Record<string, string>;
  const decided = await post("/interrupts/resolve", {
    resolutions: rows.map(({ id, nodeId }) => ({
      interruptId: id,
      decision: "reject",
      reason: reasons[nodeId!],
    })),
  });
  expect(decided.status, await decided.clone().text()).toBe(200);
  await expect.poll(async () => (await record()).status).not.toBe("running");
  expect(await saved()).toBeUndefined();
  expect(await kept()).toEqual(
    Object.fromEntries(
      gates.map(({ id, nodeId }) => [
        id,
        { approvalId: "release", decision: { approved: false, reason: reasons[nodeId] } },
      ]),
    ),
  );
  for (const { nodeId } of gates) {
    expect((await interrupts()).find((row) => row.nodeId === nodeId)).toMatchObject({
      status: "resolved",
      resolution: { decision: "reject", reason: reasons[nodeId] },
    });
  }
});

it("refuses a resume that sets the decisions Studio keeps", async () => {
  const { gates, kept, resume } = await setup(sharedAlias);
  const response = await resume({
    checkpointId: gates[0]!.checkpointId,
    metadata: { workflowApprovals: { [gates[0]!.id]: true }, studioBoundApprovals: {} },
  });
  expect(response.status).toBe(409);
  expect((await response.json()).error.message).toBe("Resume cannot set studioBoundApprovals");
  expect(await kept()).toBeUndefined();
});

it("refuses a run start that sets the decisions Studio keeps, so an approval ID still decides", async () => {
  const { store, post, approve } = await setup(inSequence);
  const forged = { bogus: { approvalId: "publish", decision: true } };
  const body = { input: {}, metadata: { studioBoundApprovals: forged } };
  for (const [path, sent] of [
    ["/runs", body],
    ["/runs/stream", body],
    ["/runs/batch", { runs: [body] }],
    ["/threads/new/runs", { ...body, ifNotExists: "create" }],
  ] as const) {
    const response = await post(path, sent);
    expect(response.status, `${path} ${await response.clone().text()}`).toBe(400);
    expect((await response.json()).error.message, path).toContain("metadata.studioBoundApprovals");
  }
  expect(await store.list()).toHaveLength(1);
  await approve("first");
  expect((await approve("publish")).status).toBe("succeeded");
});

it("records which copy the shared alias named, so Core's lookup refuses it for the copy left", async () => {
  const { gates, pending, record, approve } = await setup(sharedAlias);
  await approve(gates[0]!.id);
  const stored = await record();
  expect(stored.metadata?.workflowApprovalAliasReceipts).toEqual({ release: gates[0]!.id });
  expect(workflowApprovalRequest([stored], stored.id, "release")).toBeUndefined();
  const [right] = await pending();
  expect(workflowApprovalRequest([stored], stored.id, right!.id)?.id).toBe(right!.id);
});

it.each(["one at a time", "in one batch"])(
  "withholds the notes of copies decided %s, and the key that keeps them, from every read",
  async (how) => {
    const { gates, pending, record, interrupts, post, resume, approve, reads } = await setup(
      sharedAlias,
      "off",
    );
    const notes = ["Auditor flagged document A", "Auditor flagged document B"];
    if (how === "in one batch") {
      const decided = await post("/interrupts/resolve", {
        resolutions: (await interrupts()).map(({ id }, at) => ({
          interruptId: id,
          decision: "reject",
          reason: notes[at],
        })),
      });
      expect(decided.status, await decided.clone().text()).toBe(200);
    } else {
      const rejected = await resume({
        checkpointId: gates[0]!.checkpointId,
        metadata: { workflowApprovals: { [gates[0]!.id]: { approved: false, reason: notes[0]! } } },
      });
      expect(rejected.status, await rejected.clone().text()).toBe(200);
      await approve((await pending())[0]!.id);
    }
    await expect.poll(async () => (await record()).status).toBe("succeeded");
    expect(JSON.stringify((await record()).input.metadata)).toContain(notes[0]);
    for (const [path, body] of Object.entries(await reads())) {
      for (const text of [...notes, "studioBoundApprovals"])
        expect.soft(body, path).not.toContain(text);
    }
  },
);
