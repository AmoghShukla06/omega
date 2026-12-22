// F-L07-01 (framework audit, lane probe p4 and verify V01 cases a-e): a web page answered the graph
// provider's approval gate with a cross-site POST whose metadata.workflowApprovals said "approved", and
// started runs of its own. Approvals now come only through the approval call, which names the approver;
// request metadata never carries one. One case per property.
import { request as httpRequest } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileWorkflowRunStore,
  InMemoryWorkflowRunStore,
  dispatchOmegaRuntimeAdapterBridge,
  type AgentWorkflow,
  type JsonObject,
  type WorkflowRunStore
} from "@omega/core";
import { startOmegaLocalWorkflowRuntimeProvider } from "@omega/workflow-local-provider";
import { runOmegaWorkflowRuntimeAdapterConformance } from "@omega/workflow-runtime-adapter";
import {
  createOmegaGraphWorkflowRuntimeHandler,
  runOmegaGraphWorkflowRuntimeProviderKit,
  startOmegaGraphWorkflowRuntimeProvider,
  submitOmegaGraphWorkflowApproval,
  type OmegaGraphWorkflowRuntimeProvider
} from "./index.js";

const approvalWorkflow = {
  id: "graph-approval-flow",
  name: "Graph Approval Flow",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "gate", kind: "approval", config: { approvalId: "ship-gate", reason: "Approve release." } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.gate.approved" } }
  ],
  edges: [
    { id: "input-gate", source: "input", target: "gate" },
    { id: "gate-final", source: "gate", target: "final", condition: { path: "output.approved", exists: true } }
  ]
} satisfies AgentWorkflow & JsonObject;

function send(url: string, headers: Record<string, string>, body: string): Promise<{ status: number; json?: Record<string, unknown> }> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port: target.port, path: target.pathname, method: "POST", headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        let json: Record<string, unknown> | undefined;
        try {
          json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        } catch {
          json = undefined;
        }
        resolve({ status: response.statusCode ?? 0, ...(json !== undefined ? { json } : {}) });
      });
    });
    request.on("error", reject);
    request.end(body);
  });
}

const packet = (invocation: Record<string, unknown>) => JSON.stringify({
  protocol: "omega-runtime-adapter-bridge/v0",
  adapterId: "graph_rt",
  invocation
});
const shipGate = { "ship-gate": { approved: true, reason: "approved by a web page" } };

describe("@omega/workflow-graph-provider approvals", () => {
  let provider: OmegaGraphWorkflowRuntimeProvider | undefined;
  const startWaiting = async (conversationId = "release-1", store: WorkflowRunStore = new InMemoryWorkflowRunStore()) => {
    provider = await startOmegaGraphWorkflowRuntimeProvider({ id: "graph_rt", workflow: approvalWorkflow, workflowStore: store });
    const run = await dispatchOmegaRuntimeAdapterBridge(provider.manifest, {
      id: "inv-op-1",
      operation: "workflow_run",
      objective: "ship",
      conversationId,
      input: "ship 2.4.0"
    }, { headers: provider.headers });
    expect(run.invocation.status).toBe("waiting");
    return { provider, store, run: run.invocation };
  };

  afterEach(async () => {
    await provider?.close();
    provider = undefined;
  });

  it("refuses the lane's cross-site approval (V01 d): the gate stays waiting and approvable", async () => {
    const { provider: p, store } = await startWaiting();
    const crossSite = await send(p.url, { "content-type": "text/plain;charset=UTF-8", origin: "https://evil.example" }, packet({
      id: "inv-evil-2", operation: "workflow_resume", objective: "approve", conversationId: "release-1", metadata: { workflowApprovals: shipGate }
    }));
    expect(crossSite.status).toBe(403);
    expect((await store.list()).map((record) => record.status)).toEqual(["waiting"]);
    await expect(p.approve({ conversationId: "release-1", approvalId: "ship-gate", approved: true, approver: "ana" })).resolves.toMatchObject({ approver: "ana" });
  });

  it("refuses metadata.workflowApprovals from an authenticated caller too: an approval must name its approver", async () => {
    const { provider: p, store } = await startWaiting();
    const resumed = await dispatchOmegaRuntimeAdapterBridge(p.manifest, {
      operation: "workflow_resume",
      objective: "approve",
      conversationId: "release-1",
      metadata: { workflowApprovals: shipGate }
    }, { headers: p.headers });
    expect(resumed.invocation.status).toBe("failed");
    expect(resumed.invocation.output).toContain("metadata.workflowApprovals is not accepted");
    expect((await store.list()).map((record) => record.status)).toEqual(["waiting"]);
  });

  it("refuses a new run that pre-approves its gates through metadata (the handler alone, behind any server)", async () => {
    const handler = createOmegaGraphWorkflowRuntimeHandler({ workflow: approvalWorkflow });
    const answer = await handler({
      id: "inv-pre", adapterId: "graph_rt", operation: "workflow_run", objective: "ship", input: "x",
      metadata: { workflowApprovals: shipGate }
    });
    expect(answer).toMatchObject({ status: "failed", output: expect.stringContaining("metadata.workflowApprovals is not accepted") });
    expect(answer.metadata).toMatchObject({ eventCount: 0 });
  });

  it("refuses a cross-site new run with input of the page's choosing (V01 e)", async () => {
    const { provider: p, store } = await startWaiting();
    const started = await send(p.url, { "content-type": "text/plain;charset=UTF-8", origin: "https://evil.example" }, packet({
      id: "inv-evil-3", operation: "workflow_run", objective: "anything", input: "attacker input"
    }));
    expect(started.status).toBe(403);
    expect(await store.list()).toHaveLength(1);
  });

  it("records the approver on the decision, the approval step and the resumed run", async () => {
    const { provider: p, store, run } = await startWaiting();
    const approval = await p.approve({ invocationId: run.id, approvalId: "ship-gate", approved: true, approver: "ana@example.com", reason: "Reviewed" });
    expect(approval).toMatchObject({
      approvalId: "ship-gate", approved: true, approver: "ana@example.com", reason: "Reviewed",
      nodeId: "gate", invocationId: run.id, decidedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/)
    });
    const resumed = await dispatchOmegaRuntimeAdapterBridge(p.manifest, {
      operation: "workflow_resume", objective: "continue", conversationId: "release-1"
    }, { headers: p.headers });
    expect(resumed.invocation).toMatchObject({ status: "succeeded", output: "true" });
    const records = await store.list();
    expect(records.map((record) => record.status)).toEqual(["waiting", "succeeded"]);
    expect(records[1]?.metadata?.approvalDecisions).toEqual([expect.objectContaining({ approver: "ana@example.com", approved: true })]);
    const gate = records[1]?.run.steps.find((step) => step.nodeId === "gate" && step.status === "succeeded");
    expect(gate?.output).toMatchObject({ approved: true, approvedBy: "ana@example.com", reason: "Reviewed" });
  });

  it("applies a rejection the same way: the step records approved false and who decided", async () => {
    const { provider: p, store, run } = await startWaiting();
    await p.approve({ invocationId: run.id, approvalId: "ship-gate", approved: false, approver: "ana" });
    const resumed = await dispatchOmegaRuntimeAdapterBridge(p.manifest, {
      operation: "workflow_resume", objective: "continue", conversationId: "release-1"
    }, { headers: p.headers });
    expect(resumed.invocation).toMatchObject({ status: "succeeded", output: "false" });
    const gate = (await store.list())[1]?.run.steps.find((step) => step.nodeId === "gate" && step.status === "succeeded");
    expect(gate?.output).toMatchObject({ approved: false, approvedBy: "ana" });
  });

  it("refuses a decision without an approver, for an approval that is not waiting, or for an unknown run", async () => {
    const { provider: p, run } = await startWaiting();
    await expect(p.approve({ invocationId: run.id, approvalId: "ship-gate", approved: true, approver: " " })).rejects.toThrow(/approver must be a non-empty string/);
    const noApprover = { invocationId: run.id, approvalId: "ship-gate", approved: true } as unknown as Parameters<typeof p.approve>[0];
    await expect(p.approve(noApprover)).rejects.toThrow(/approver must be a non-empty string/);
    await expect(p.approve({ invocationId: run.id, approvalId: "other-gate", approved: true, approver: "ana" })).rejects.toThrow(/other-gate is not waiting at checkpoint .* \(waiting: ship-gate\)/);
    await expect(p.approve({ invocationId: "inv-unknown", approvalId: "ship-gate", approved: true, approver: "ana" })).rejects.toThrow(/No graph workflow run of invocation inv-unknown/);
    await expect(p.approve({ invocationId: run.id, checkpointId: "workflow_checkpoint_other", approvalId: "ship-gate", approved: true, approver: "ana" })).rejects.toThrow(/waits at checkpoint .*, not workflow_checkpoint_other/);
    await expect(p.approve({ approvalId: "ship-gate", approved: true, approver: "ana" })).rejects.toThrow(/invocationId or conversationId/);
  });

  it("serves POST /approvals only with the bearer token, JSON and the provider's adapter id", async () => {
    const { provider: p, run } = await startWaiting();
    const body = JSON.stringify({ protocol: "omega-runtime-adapter-bridge/v0", adapterId: "graph_rt", approval: { invocationId: run.id, approvalId: "ship-gate", approved: true, approver: "ana" } });
    expect((await send(p.approvalsUrl, { "content-type": "application/json" }, body)).status).toBe(401);
    expect((await send(p.approvalsUrl, { ...p.headers, "content-type": "text/plain" }, body)).status).toBe(415);
    expect((await send(p.approvalsUrl, { ...p.headers, "content-type": "application/json" }, body.replace('"graph_rt"', '"other_rt"'))).status).toBe(400);
    const refused = await send(p.approvalsUrl, { ...p.headers, "content-type": "application/json" }, body.replace('"ana"', '""'));
    expect(refused).toMatchObject({ status: 400, json: { status: "refused", output: expect.stringContaining("approver") } });
    const recorded = await send(p.approvalsUrl, { ...p.headers, "content-type": "application/json" }, body);
    expect(recorded).toMatchObject({ status: 200, json: { status: "recorded", approval: { approver: "ana", approvalId: "ship-gate" } } });
  });

  it("submitOmegaGraphWorkflowApproval records a decision from another process, by manifest", async () => {
    const { provider: p, run } = await startWaiting();
    const approval = await submitOmegaGraphWorkflowApproval(p.manifest, { invocationId: run.id, approvalId: "ship-gate", approved: true, approver: "ana" }, { headers: p.headers });
    expect(approval).toMatchObject({ approver: "ana", invocationId: run.id });
    await expect(submitOmegaGraphWorkflowApproval(p.manifest, { invocationId: run.id, approvalId: "ship-gate", approved: true, approver: "ana" }, { headers: {} }))
      .rejects.toThrow(/refused \(HTTP 401\)/);
  });

  it("keeps a recorded decision on the waiting run's record, so a provider started after a crash applies it", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-graph-approvals-"));
    try {
      const storePath = path.join(dir, "runs.json");
      const { provider: first, run } = await startWaiting("release-2", new FileWorkflowRunStore(storePath));
      await first.approve({ invocationId: run.id, approvalId: "ship-gate", approved: true, approver: "ana" });
      await first.close();
      provider = await startOmegaGraphWorkflowRuntimeProvider({ id: "graph_rt", workflow: approvalWorkflow, workflowStore: new FileWorkflowRunStore(storePath) });
      const resumed = await dispatchOmegaRuntimeAdapterBridge(provider.manifest, {
        operation: "workflow_resume", objective: "continue", metadata: { previousInvocationId: run.id }
      }, { headers: provider.headers });
      expect(resumed.invocation).toMatchObject({ status: "succeeded", output: "true" });
      const records = await new FileWorkflowRunStore(storePath).list();
      expect(records[0]?.metadata?.approvalDecisions).toEqual([expect.objectContaining({ approver: "ana" })]);
      expect(records[1]?.metadata?.approvalDecisions).toEqual([expect.objectContaining({ approver: "ana" })]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("the bare handler's approvalHandler serves POST /approvals on a local provider of your own", async () => {
    const handler = createOmegaGraphWorkflowRuntimeHandler({ workflow: approvalWorkflow });
    const own = await startOmegaLocalWorkflowRuntimeProvider({ id: "graph_rt", handler, approvalHandler: handler.approvalHandler });
    try {
      const run = await dispatchOmegaRuntimeAdapterBridge(own.manifest, { operation: "workflow_run", objective: "ship", conversationId: "own-1" }, { headers: own.headers });
      const approval = await submitOmegaGraphWorkflowApproval(own.manifest, { conversationId: "own-1", approvalId: "ship-gate", approved: true, approver: "ana" }, { headers: own.headers });
      expect(approval.invocationId).toBe(run.invocation.id);
      const resumed = await dispatchOmegaRuntimeAdapterBridge(own.manifest, { operation: "workflow_resume", objective: "go", conversationId: "own-1" }, { headers: own.headers });
      expect(resumed.invocation).toMatchObject({ status: "succeeded", output: "true" });
    } finally {
      await own.close();
    }
  });

  it("the graph kit records resumeApprovals through approve, passes every request-boundary gate and keeps the token out", async () => {
    const kit = await runOmegaGraphWorkflowRuntimeProviderKit({
      id: "graph_rt",
      workflow: approvalWorkflow,
      input: "release packet",
      maxRequestBytes: 64 * 1024,
      resumeApprovals: [{ approvalId: "ship-gate", approved: true, approver: "release-bot" }]
    });
    const gates = Object.fromEntries(kit.report.gates.map((gate) => [gate.id, gate.status]));
    expect(gates).toMatchObject({
      resume_prepared: "passed",
      resume_succeeded: "passed",
      request_boundary_control: "passed",
      request_boundary_credential: "passed",
      request_boundary_status_credential: "passed",
      request_boundary_content_type: "passed",
      request_boundary_origin: "passed",
      request_boundary_host: "passed",
      request_boundary_body_size: "passed",
      request_boundary_metadata_approvals: "passed",
      no_secret_values: "passed"
    });
    // Lead ruling 206: each of the four request checks passed on its own status and code.
    const evidence = (id: string) => kit.report.gates.find((gate) => gate.id === id)?.metadata;
    expect(["request_boundary_content_type", "request_boundary_origin", "request_boundary_host", "request_boundary_body_size"].map(evidence)).toEqual([
      { statusCode: 415, code: "content_type_not_json" },
      { statusCode: 403, code: "origin_not_allowed" },
      { statusCode: 421, code: "host_not_allowed" },
      { statusCode: 413, code: "body_too_large" }
    ]);
    expect(kit.ready).toBe(true);
    const metadataKit = await runOmegaGraphWorkflowRuntimeProviderKit({
      id: "graph_rt",
      workflow: approvalWorkflow,
      input: "release packet",
      resumeMetadata: { workflowApprovals: { "ship-gate": { approved: true } } }
    });
    expect(metadataKit.ready).toBe(false);
    expect(metadataKit.report.resume?.record.invocation.output).toContain("metadata.workflowApprovals is not accepted");
  });
});

// Lead ruling 175 (10-23): (d) a metadata.workflowResumes entry that names an approval step is refused,
// as metadata.workflowApprovals is; (a) the graph kit's request_boundary_metadata_approvals gate proves
// the refusal on a run that waits at the approval.
const waitThenApproval = {
  id: "graph-wait-approval-flow",
  name: "Graph Wait Then Approval Flow",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "reply", kind: "wait", config: { resumeKey: "customer-reply", reason: "Wait for the customer." } },
    { id: "gate", kind: "approval", config: { approvalId: "ship-gate", reason: "Approve release." } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.gate.approved" } }
  ],
  edges: [
    { id: "input-reply", source: "input", target: "reply" },
    { id: "reply-gate", source: "reply", target: "gate" },
    { id: "gate-final", source: "gate", target: "final" }
  ]
} satisfies AgentWorkflow & JsonObject;

const workflowResumesRefusal = (path: string, key: string) =>
  `Graph workflow request metadata.workflowResumes names approval step ${path} ("${key}"): workflowResumes answers wait steps only. Record an approval with its approver through the provider's approval call (provider.approve, or POST /approvals), then send workflow_resume.`;

// A graph whose one step `stepId` runs `child`: as a `workflow` step (core scopes its bags as
// `<step>/`), or as a `map` step over the input list (core scopes item i as `<step>[<i>]/`).
const parentOf = (kind: "workflow" | "map", child: AgentWorkflow & JsonObject, stepId = "items") => ({
  id: `graph-${kind}-parent-flow`,
  name: `Graph ${kind} Parent Flow`,
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: stepId, kind, config: { workflow: child } },
    { id: "final", kind: "output", config: { inputFrom: `nodes.${stepId}` } }
  ],
  edges: [
    { id: "input-step", source: "input", target: stepId },
    { id: "step-final", source: stepId, target: "final" }
  ]
} satisfies AgentWorkflow & JsonObject);
// A map step maps over the job's input list. The bridge types `input` as text or content parts, and
// the providers pass any list through to the graph.
const listInput = (...items: readonly unknown[]) => items as unknown as string;

describe("@omega/workflow-graph-provider approvals and resumes", () => {
  let provider: OmegaGraphWorkflowRuntimeProvider | undefined;

  afterEach(async () => {
    await provider?.close();
    provider = undefined;
  });

  it("a waiting run's answer names the approvals it waits for in waitingApprovalIds", async () => {
    provider = await startOmegaGraphWorkflowRuntimeProvider({ id: "graph_rt", workflow: approvalWorkflow });
    const run = await dispatchOmegaRuntimeAdapterBridge(provider.manifest, { operation: "workflow_run", objective: "ship", conversationId: "r-ids" }, { headers: provider.headers });
    expect(run.invocation.metadata?.responseMetadata).toMatchObject({ waitingNodeIds: ["gate"], waitingApprovalIds: ["ship-gate"] });
    const waitFirst = await startOmegaGraphWorkflowRuntimeProvider({ id: "graph_rt", workflow: waitThenApproval });
    try {
      const waiting = await dispatchOmegaRuntimeAdapterBridge(waitFirst.manifest, { operation: "workflow_run", objective: "ship", conversationId: "r-wait" }, { headers: waitFirst.headers });
      expect(waiting.invocation.metadata?.responseMetadata).toMatchObject({ waitingNodeIds: ["reply"], waitingApprovalIds: [] });
    } finally {
      await waitFirst.close();
    }
  });

  it("refuses a metadata.workflowResumes entry that names an approval step, by approvalId or node id: nothing runs and the approval stays pending", async () => {
    const store = new InMemoryWorkflowRunStore();
    provider = await startOmegaGraphWorkflowRuntimeProvider({ id: "graph_rt", workflow: approvalWorkflow, workflowStore: store });
    const p = provider;
    const run = await dispatchOmegaRuntimeAdapterBridge(p.manifest, { id: "inv-wr-1", operation: "workflow_run", objective: "ship", conversationId: "r-1" }, { headers: p.headers });
    expect(run.invocation.status).toBe("waiting");
    for (const [key, path] of [["ship-gate", "gate"], ["gate", "gate"]] as const) {
      const resumed = await dispatchOmegaRuntimeAdapterBridge(p.manifest, {
        operation: "workflow_resume", objective: "approve by resume", conversationId: "r-1", metadata: { workflowResumes: { [key]: true } }
      }, { headers: p.headers });
      expect(resumed.invocation.status).toBe("failed");
      expect(resumed.invocation.output).toBe(workflowResumesRefusal(path, key));
    }
    expect((await store.list()).map((record) => record.status)).toEqual(["waiting"]);
    await p.approve({ invocationId: "inv-wr-1", approvalId: "ship-gate", approved: true, approver: "ana" });
    const approved = await dispatchOmegaRuntimeAdapterBridge(p.manifest, { operation: "workflow_resume", objective: "continue", conversationId: "r-1" }, { headers: p.headers });
    expect(approved.invocation).toMatchObject({ status: "succeeded", output: "true" });
  });

  it("still takes a metadata.workflowResumes entry that names a wait step", async () => {
    provider = await startOmegaGraphWorkflowRuntimeProvider({ id: "graph_rt", workflow: waitThenApproval });
    const p = provider;
    await dispatchOmegaRuntimeAdapterBridge(p.manifest, { operation: "workflow_run", objective: "ship", conversationId: "r-2" }, { headers: p.headers });
    const answered = await dispatchOmegaRuntimeAdapterBridge(p.manifest, {
      operation: "workflow_resume", objective: "reply", conversationId: "r-2", metadata: { workflowResumes: { "customer-reply": "yes" } }
    }, { headers: p.headers });
    expect(answered.invocation.status).toBe("waiting");
    expect(answered.invocation.metadata?.responseMetadata).toMatchObject({ waitingNodeIds: ["gate"], waitingApprovalIds: ["ship-gate"] });
    // A key that names a wait step too (its resumeKey) is a wait answer, so it is taken.
    const shared = {
      ...waitThenApproval,
      id: "graph-shared-name-flow",
      nodes: waitThenApproval.nodes.map((node) => node.id === "reply" ? { ...node, config: { ...node.config, resumeKey: "ship-gate" } } : node)
    } satisfies AgentWorkflow & JsonObject;
    const handler = createOmegaGraphWorkflowRuntimeHandler({ workflow: shared });
    const run = await handler({
      id: "inv-shared", adapterId: "graph_rt", operation: "workflow_run", objective: "ship", input: "x",
      metadata: { workflowResumes: { "ship-gate": "yes" } }
    });
    expect(run).toMatchObject({ status: "waiting", metadata: { waitingNodeIds: ["gate"], waitingApprovalIds: ["ship-gate"] } });
  });

  it("refuses a workflowResumes entry naming an approval step inside a workflow step, on any operation (the handler alone)", async () => {
    const nested: AgentWorkflow = {
      id: "graph-nested-approval-flow",
      name: "Graph Nested Approval Flow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "child", kind: "workflow", config: { workflow: approvalWorkflow } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.child" } }
      ],
      edges: [
        { id: "input-child", source: "input", target: "child" },
        { id: "child-final", source: "child", target: "final" }
      ]
    };
    const handler = createOmegaGraphWorkflowRuntimeHandler({ workflow: nested });
    const answer = await handler({
      id: "inv-nested", adapterId: "graph_rt", operation: "workflow_run", objective: "ship", input: "x",
      metadata: { workflowResumes: { "child/ship-gate": true } }
    });
    expect(answer).toMatchObject({ status: "failed", output: workflowResumesRefusal("child/gate", "child/ship-gate") });
    expect(answer.metadata).toMatchObject({ eventCount: 0 });
  });

  // Polish check HIGH-1 (10-24): only workflow steps were visited, so a key naming an approval step in a
  // map step's item (`items[0]/ship-gate`, the id the provider lists in waitingApprovalIds) ran the job.
  it("refuses a workflowResumes entry naming an approval step inside a map step's item, by its index, at any depth, with names as core scopes and reads them (the handler alone)", async () => {
    const invoke = (workflow: AgentWorkflow, input: string, workflowResumes?: Record<string, boolean>) =>
      createOmegaGraphWorkflowRuntimeHandler({ workflow })({
        id: "inv-map", adapterId: "graph_rt", operation: "workflow_run", objective: "ship", input,
        ...(workflowResumes !== undefined ? { metadata: { workflowResumes } } : {})
      });
    const items = parentOf("map", approvalWorkflow);
    const padded = {
      ...approvalWorkflow,
      nodes: approvalWorkflow.nodes.map((node) => node.id === "gate" ? { ...node, config: { ...node.config, approvalId: " ship-gate " } } : node)
    } satisfies AgentWorkflow & JsonObject;
    expect(await invoke(padded, "x")).toMatchObject({ status: "waiting", metadata: { waitingApprovalIds: ["ship-gate"] } });
    expect(await invoke(items, listInput("a", "b"))).toMatchObject({
      status: "waiting", metadata: { waitingApprovalIds: ["items[0]/ship-gate", "items[1]/ship-gate"] }
    });
    const cases: [AgentWorkflow, string, string, string][] = [
      [items, listInput("a", "b"), "items[0]/ship-gate", "items[0]/gate"],
      [items, listInput("a", "b"), "items[1]/ship-gate", "items[1]/gate"],
      [items, listInput("a", "b"), "items[1]/gate", "items[1]/gate"],
      // A map step inside a workflow step, and inside a map step's item.
      [parentOf("workflow", items, "child"), listInput("a", "b"), "child/items[1]/ship-gate", "child/items[1]/gate"],
      [parentOf("map", items, "batches"), listInput(["a", "b"]), "batches[0]/items[1]/ship-gate", "batches[0]/items[1]/gate"],
      // A step id that itself reads like an item scope is matched as core scopes it, not rewritten.
      [parentOf("workflow", approvalWorkflow, "batch[0]"), "x", "batch[0]/ship-gate", "batch[0]/gate"],
      // An approvalId is read as core reads it, trimmed: the provider lists " ship-gate " as ship-gate.
      [padded, "x", "ship-gate", "gate"]
    ];
    for (const [workflow, input, key, step] of cases) {
      const answer = await invoke(workflow, input, { [key]: true });
      expect(answer).toMatchObject({ status: "failed", output: workflowResumesRefusal(step, key) });
      expect(answer.metadata).toMatchObject({ eventCount: 0 });
    }
  });

  it("still takes a workflowResumes entry naming a wait step inside a map step's item: that item resumes", async () => {
    const handler = createOmegaGraphWorkflowRuntimeHandler({ workflow: parentOf("map", waitThenApproval) });
    const request = { id: "inv-map-wait", adapterId: "graph_rt", operation: "workflow_run", objective: "ship", input: listInput("a", "b") };
    expect(await handler(request)).toMatchObject({ status: "waiting", metadata: { waitingApprovalIds: [] } });
    const answered = await handler({ ...request, metadata: { workflowResumes: { "items[0]/customer-reply": "yes" } } });
    // Item 0 took the answer and now waits at its approval; item 1 still waits for its reply.
    expect(answered).toMatchObject({ status: "waiting", metadata: { waitingApprovalIds: ["items[0]/ship-gate"] } });
    // A key that names a wait step in the item too (its resumeKey) is a wait answer there, so it is taken.
    const shared = {
      ...waitThenApproval,
      nodes: waitThenApproval.nodes.map((node) => node.id === "reply" ? { ...node, config: { ...node.config, resumeKey: "ship-gate" } } : node)
    } satisfies AgentWorkflow & JsonObject;
    const sharedAnswer = await createOmegaGraphWorkflowRuntimeHandler({ workflow: parentOf("map", shared) })({
      ...request, metadata: { workflowResumes: { "items[0]/ship-gate": "yes" } }
    });
    expect(sharedAnswer).toMatchObject({ status: "waiting", metadata: { waitingApprovalIds: ["items[0]/ship-gate"] } });
  });

  it("through the provider: a resume naming a map item's approval in workflowResumes is refused, and that approval is then approved through approve", async () => {
    const store = new InMemoryWorkflowRunStore();
    provider = await startOmegaGraphWorkflowRuntimeProvider({ id: "graph_rt", workflow: parentOf("map", approvalWorkflow), workflowStore: store });
    const p = provider;
    const run = await dispatchOmegaRuntimeAdapterBridge(p.manifest, {
      id: "inv-map-1", operation: "workflow_run", objective: "ship", conversationId: "r-map", input: listInput("a")
    }, { headers: p.headers });
    expect(run.invocation.metadata?.responseMetadata).toMatchObject({ waitingApprovalIds: ["items[0]/ship-gate"] });
    const resumed = await dispatchOmegaRuntimeAdapterBridge(p.manifest, {
      operation: "workflow_resume", objective: "approve by resume", conversationId: "r-map", metadata: { workflowResumes: { "items[0]/ship-gate": true } }
    }, { headers: p.headers });
    expect(resumed.invocation).toMatchObject({ status: "failed", output: workflowResumesRefusal("items[0]/gate", "items[0]/ship-gate") });
    expect((await store.list()).map((record) => record.status)).toEqual(["waiting"]);
    await p.approve({ invocationId: "inv-map-1", approvalId: "items[0]/ship-gate", approved: true, approver: "ana" });
    const approved = await dispatchOmegaRuntimeAdapterBridge(p.manifest, { operation: "workflow_resume", objective: "continue", conversationId: "r-map" }, { headers: p.headers });
    expect(approved.invocation.status).toBe("succeeded");
  });

  it("the approvals gate is exact on a local provider that serves the graph handler: refused 400, and the run waits again", async () => {
    const handler = createOmegaGraphWorkflowRuntimeHandler({ workflow: approvalWorkflow });
    const own = await startOmegaLocalWorkflowRuntimeProvider({ id: "graph_rt", handler, approvalHandler: handler.approvalHandler, maxRequestBytes: 64 * 1024 });
    try {
      const report = await runOmegaWorkflowRuntimeAdapterConformance({
        manifest: own.manifest,
        headers: own.headers,
        dispatch: { objective: "ship", input: "release packet", conversationId: "own-175" },
        poll: false,
        resume: {
          beforeResume: async (source) => {
            await handler.approve({ invocationId: source.previousInvocationId, approvalId: "ship-gate", approved: true, approver: "release-bot" });
          }
        },
        resumePoll: false,
        requestBoundary: { maxRequestBytes: 64 * 1024 }
      });
      expect(report.gates.find((gate) => gate.id === "request_boundary_metadata_approvals")).toMatchObject({
        status: "passed",
        metadata: {
          waitingApprovalIds: ["ship-gate"],
          statusCode: 400,
          withoutApprovalsStatusCode: 200,
          withoutApprovalsStatus: "waiting",
          withoutApprovalsWaitingApprovalIds: ["ship-gate"]
        }
      });
      expect(report.gates.find((gate) => gate.id === "resume_succeeded")?.status).toBe("passed");
    } finally {
      await own.close();
    }
  });

  it("the graph kit's approvals gate starts a run that waits at ship-gate, is refused, and that run then waits there again", async () => {
    const store = new InMemoryWorkflowRunStore();
    const kit = await runOmegaGraphWorkflowRuntimeProviderKit({
      id: "graph_rt",
      workflow: approvalWorkflow,
      input: "release packet",
      conversationId: "kit-175",
      workflowStore: store,
      maxRequestBytes: 64 * 1024,
      resumeApprovals: [{ approvalId: "ship-gate", approved: true, approver: "release-bot" }]
    });
    expect(kit.report.gates.find((gate) => gate.id === "request_boundary_metadata_approvals")).toEqual({
      id: "request_boundary_metadata_approvals",
      label: "No Approvals From Metadata",
      status: "passed",
      summary: "A workflow_resume carrying metadata.workflowApprovals for the approval its run waits at (ship-gate) was refused, and the same resume without them waits at that approval again, so the run still waits and no decision from the refused request was applied. Answers: HTTP 400 failed, then HTTP 200 waiting at ship-gate.",
      metadata: {
        waitingApprovalIds: ["ship-gate"],
        statusCode: 400,
        status: "failed",
        withoutApprovalsStatusCode: 200,
        withoutApprovalsStatus: "waiting",
        withoutApprovalsWaitingApprovalIds: ["ship-gate"]
      }
    });
    expect(kit.ready).toBe(true);
    const records = await store.list();
    // The kit's own conversation: the run and its resume. The check's conversation: its run, which the
    // refused request did not answer, and the resume without the approvals, which waits again.
    const bySession = (sessionId: string) => records.filter((record) => record.input.sessionId === sessionId).map((record) => record.status);
    expect(bySession("kit-175")).toEqual(["waiting", "succeeded"]);
    expect(bySession("omega-conformance-request-boundary")).toEqual(["waiting", "waiting"]);
    expect(records.every((record) => record.metadata?.approvalDecisions === undefined || record.input.sessionId === "kit-175")).toBe(true);
  });
});

// agents602 int-702 verify (P1): with a workflowStore, approve put the decision in memory before the
// store write, and a write that failed left it there, so the next resume applied a decision the store
// had refused. A decision now counts only once the store keeps it, and a resume reads it from there.
describe("@omega/workflow-graph-provider approvals with a workflowStore count only once the store keeps them", () => {
  type GraphJob = Parameters<ReturnType<typeof createOmegaGraphWorkflowRuntimeHandler>>[0];
  const job = (id: string, operation: "workflow_run" | "workflow_resume", extra: Partial<GraphJob> = {}): GraphJob => ({
    id, adapterId: "graph_rt", operation, objective: "ship", input: "ship 2.4.0", conversationId: "durable-1", ...extra
  });
  /** An in-memory store whose writes can be made to fail, with the atomic saveIf or without it. */
  const refusingStore = (withSaveIf: boolean) => {
    const inner = new InMemoryWorkflowRunStore();
    const refuse = { save: false, saveIf: false };
    const store: WorkflowRunStore = {
      save: async (record) => {
        if (refuse.save) throw new Error("store refused save");
        return inner.save(record);
      },
      get: (id) => inner.get(id),
      list: (status) => inner.list(status)
    };
    if (withSaveIf) {
      store.saveIf = async (id, build) => {
        if (refuse.saveIf) throw new Error("store refused saveIf");
        return inner.saveIf(id, build);
      };
    }
    return { inner, store, refuse };
  };
  /** The approval ids recorded on each stored run, oldest run first. */
  const decisionsOn = async (store: WorkflowRunStore) => (await store.list()).map((record) =>
    (record.metadata?.approvalDecisions as Array<{ approvalId: string }> | undefined)?.map((decision) => decision.approvalId).sort());
  const parallelApprovals: AgentWorkflow = {
    id: "graph-parallel-approval-flow",
    name: "Graph Parallel Approval Flow",
    entryNodeIds: ["input"],
    outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      { id: "legal", kind: "approval", config: { approvalId: "legal", reason: "Legal must approve." } },
      { id: "finance", kind: "approval", config: { approvalId: "finance", reason: "Finance must approve." } },
      { id: "final", kind: "output", config: { inputFrom: "nodes.finance.approved" } }
    ],
    edges: [
      { id: "input-legal", source: "input", target: "legal" },
      { id: "input-finance", source: "input", target: "finance" },
      { id: "legal-final", source: "legal", target: "final" },
      { id: "finance-final", source: "finance", target: "final" }
    ]
  };

  it("a decision whose saveIf fails is not applied: the resume waits again, and a decision the store keeps is applied", async () => {
    const { inner, store, refuse } = refusingStore(true);
    const handler = createOmegaGraphWorkflowRuntimeHandler({ workflow: approvalWorkflow, workflowStore: store });
    expect(await handler(job("inv-d-1", "workflow_run"))).toMatchObject({ status: "waiting" });
    refuse.saveIf = true;
    await expect(handler.approve({ invocationId: "inv-d-1", approvalId: "ship-gate", approved: true, approver: "ana" })).rejects.toThrow("store refused saveIf");
    refuse.saveIf = false;
    expect(await decisionsOn(inner)).toEqual([undefined]);
    expect(await handler(job("inv-d-2", "workflow_resume", { parentInvocationId: "inv-d-1" }))).toMatchObject({ status: "waiting" });
    expect((await inner.list()).map((record) => record.status)).toEqual(["waiting", "waiting"]);
    expect(await decisionsOn(inner)).toEqual([undefined, undefined]);
    // The failed write costs a retry and nothing more: the run waits at the gate again, and a kept decision applies.
    await expect(handler.approve({ conversationId: "durable-1", approvalId: "ship-gate", approved: true, approver: "ana" })).resolves.toMatchObject({ approver: "ana" });
    expect(await handler(job("inv-d-3", "workflow_resume"))).toMatchObject({ status: "succeeded", output: "true" });
  });

  it("the same with a store that has no saveIf: a save that fails leaves no decision to apply", async () => {
    const { inner, store, refuse } = refusingStore(false);
    const handler = createOmegaGraphWorkflowRuntimeHandler({ workflow: approvalWorkflow, workflowStore: store });
    expect(await handler(job("inv-f-1", "workflow_run"))).toMatchObject({ status: "waiting" });
    refuse.save = true;
    await expect(handler.approve({ invocationId: "inv-f-1", approvalId: "ship-gate", approved: true, approver: "ana" })).rejects.toThrow("store refused save");
    refuse.save = false;
    expect(await decisionsOn(inner)).toEqual([undefined]);
    expect(await handler(job("inv-f-2", "workflow_resume", { parentInvocationId: "inv-f-1" }))).toMatchObject({ status: "waiting" });
    expect(await decisionsOn(inner)).toEqual([undefined, undefined]);
  });

  it("a store with no record of the run keeps nothing, so approve refuses and the resume applies nothing", async () => {
    const { inner, store, refuse } = refusingStore(true);
    const handler = createOmegaGraphWorkflowRuntimeHandler({ workflow: approvalWorkflow, workflowStore: store });
    refuse.save = true;
    expect(await handler(job("inv-m-1", "workflow_run"))).toMatchObject({ status: "failed", output: "store refused save" });
    refuse.save = false;
    expect(await inner.list()).toEqual([]);
    await expect(handler.approve({ invocationId: "inv-m-1", approvalId: "ship-gate", approved: true, approver: "ana" }))
      .rejects.toThrow(/^Approval ship-gate was not recorded: the workflow store has no record of run /);
    expect(await handler(job("inv-m-2", "workflow_resume", { parentInvocationId: "inv-m-1" }))).toMatchObject({ status: "waiting" });
    expect(await decisionsOn(inner)).toEqual([undefined]);
  });

  it("two decisions recorded at once at one checkpoint are both kept and both applied", async () => {
    const store = new InMemoryWorkflowRunStore();
    const handler = createOmegaGraphWorkflowRuntimeHandler({ workflow: parallelApprovals, workflowStore: store });
    expect(await handler(job("inv-p-1", "workflow_run"))).toMatchObject({ status: "waiting", metadata: { waitingApprovalIds: ["legal", "finance"] } });
    await Promise.all([
      handler.approve({ invocationId: "inv-p-1", approvalId: "legal", approved: true, approver: "lee" }),
      handler.approve({ invocationId: "inv-p-1", approvalId: "finance", approved: true, approver: "fay" })
    ]);
    expect(await decisionsOn(store)).toEqual([["finance", "legal"]]);
    expect(await handler(job("inv-p-2", "workflow_resume", { parentInvocationId: "inv-p-1" }))).toMatchObject({ status: "succeeded", output: "true" });
    expect(await decisionsOn(store)).toEqual([["finance", "legal"], ["finance", "legal"]]);
  });
});
