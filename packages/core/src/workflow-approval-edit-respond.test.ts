/**
 * A2: edit and respond decisions on a durable workflow approval step. Run 1 parks at the gate and is saved to an
 * `InMemoryWorkflowRunStore`; a FRESH `OmegaApp` resumes the stored run with `metadata.workflowApprovals.release`, and
 * `continueWorkflowRunRecord` writes the continuation back onto the stored run. Function models only.
 *
 * RED cases fail on BASE 9cd25defa (an edit approves the model's input there, a response is dropped, `inputSchema` and
 * `allowedDecisions` are ignored). The regression cases pin the BASE approve and reject outputs.
 */
import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  InMemoryWorkflowRunStore,
  WorkflowDecisionError,
  agentStep,
  approvalStep,
  assertWorkflowDecisionReason,
  continueWorkflowRunRecord,
  createOmega,
  defineWorkflow,
  inputStep,
  tool,
  toolStep,
  workflowEdge,
  type AgentSpec,
  type AgentWorkflow,
  type AgentWorkflowRunOutput,
  type JsonObject,
  type JsonValue,
  type OmegaApprovalWorkflowStepOptions
} from "./index.js";
import { functionModel } from "./testing/scripted-model.js";

const SCHEMA: JsonObject = {
  type: "object",
  required: ["version"],
  properties: { version: { type: "string" } },
  additionalProperties: false
};

// The intersection keeps this file compiling on BASE, where the options have no inputSchema or allowedDecisions.
type GateOptions = OmegaApprovalWorkflowStepOptions & { readonly inputSchema?: JsonObject; readonly allowedDecisions?: readonly string[] };

const reviser: AgentSpec = { id: "reviser", name: "Reviser", model: "reviser-model", instructions: "Revise the release notes." };

function flowFor(options: { readonly branches?: boolean; readonly gate?: GateOptions } = {}) {
  const gate: GateOptions = {
    approvalId: "release",
    input: { version: "{{nodes.draft.content.version}}" },
    inputSchema: SCHEMA,
    ...options.gate
  };
  const branches = options.branches ?? true;
  return defineWorkflow({
    name: branches ? "Release with a reviewer" : "Release without a branch",
    steps: [
      inputStep("input"),
      toolStep("draft", "draft_release", { arguments: {} }),
      approvalStep("gate", gate as OmegaApprovalWorkflowStepOptions),
      toolStep("publish", "publish_release", { arguments: { version: "{{nodes.gate.input.version}}" } }),
      ...(branches ? [agentStep("revise", reviser, { input: "Revise: {{nodes.gate.response}}" })] : [])
    ],
    edges: [
      workflowEdge("input", "draft"),
      workflowEdge("draft", "gate"),
      ...(branches
        ? [
          workflowEdge("gate", "publish", { condition: { path: "output.approved", equals: true } }),
          workflowEdge("gate", "revise", { condition: { path: "output.approved", equals: false } })
        ]
        : [workflowEdge("gate", "publish")])
    ]
  });
}

function makeApp() {
  const published: JsonObject[] = [];
  const prompts: string[] = [];
  const draft = tool({ name: "draft_release", description: "Draft a release.", inputSchema: {}, execute: () => ({ version: "2.0.0" }) });
  const publish = tool({
    name: "publish_release",
    description: "Publish a release.",
    inputSchema: { version: "string" },
    execute: ({ version }: { version: string }) => {
      published.push({ version });
      return { published: version };
    }
  });
  const model = functionModel({
    id: "reviser-model",
    respond: (request) => {
      prompts.push(request.messages.map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n"));
      return "Revised.";
    }
  });
  const app = createOmega({ providers: [model], tools: [draft, publish], agents: [reviser] });
  return { app, published, prompts };
}

/** Park a run at the gate, store it, and resume it on a fresh app with `decision` under `workflowApprovals.release`. */
async function decide(decision: JsonValue, options: Parameters<typeof flowFor>[0] = {}) {
  const flow = flowFor(options);
  const store = new InMemoryWorkflowRunStore();
  const first = makeApp();
  const parked = await first.app.runWorkflow(flow, "Ship 2.0.0");
  expect(parked.status).toBe("waiting");
  const record = await store.save({ workflow: flow.workflow, input: { input: "Ship 2.0.0" }, run: parked });
  const second = makeApp();
  const input = { ...record.input, metadata: { workflowApprovals: { release: decision } } };
  const checkpoint = record.run.checkpoints.at(-1)!;
  const run = await second.app.resumeWorkflow(record.workflow, input.input, {
    metadata: input.metadata,
    checkpoint,
    previousSteps: record.run.steps,
    previousCheckpoints: record.run.checkpoints
  });
  return { run, record, input, checkpoint, published: second.published, prompts: second.prompts, parked };
}

function gateOutput(run: AgentWorkflowRunOutput): JsonObject | undefined {
  return run.steps.find((step) => step.nodeId === "gate" && step.status === "succeeded")?.output as JsonObject | undefined;
}

function ran(run: AgentWorkflowRunOutput, nodeId: string): boolean {
  return run.steps.some((step) => step.nodeId === nodeId && step.status === "succeeded");
}

describe("A2 workflow approval step: edit (RED)", () => {
  it("(a) continues with the reviewer's edited input and records the edit by key", async () => {
    const r = await decide({ approved: true, arguments: { version: "2.0.1" }, approvedBy: "ana" });
    expect(r.run.status).toBe("succeeded");
    expect(r.published).toEqual([{ version: "2.0.1" }]);
    expect(gateOutput(r.run)).toMatchObject({
      approved: true, input: { version: "2.0.1" }, argumentsEdited: true, changedArgumentKeys: ["version"], approvedBy: "ana"
    });
    const create = continueWorkflowRunRecord({
      record: r.record, workflow: r.record.workflow, input: r.input, run: r.run, checkpointId: r.checkpoint.id, source: "test",
      approval: { approvalId: "release", approved: true, reason: "", arguments: { version: "2.0.1" }, approvedBy: "ana" } as Parameters<typeof continueWorkflowRunRecord>[0]["approval"]
    });
    // The lineage records the decision as asked, not its outcome, so it carries no edit flag: the gate output does.
    expect(create.metadata).toMatchObject({ approvalId: "release", approved: true });
    expect(create.metadata).not.toHaveProperty("argumentsEdited");
    expect(JSON.stringify(create.metadata)).not.toContain("2.0.1");
  });

  it("(b) refuses an edit that fails the step's inputSchema", async () => {
    const strict = await decide({ approved: true, arguments: { version: 3 } }, { branches: false });
    expect(strict.run.status).toBe("failed");
    expect(strict.run.steps.findLast((step) => step.nodeId === "gate")).toMatchObject({ status: "failed", metadata: { failure: "approval_rejected" } });
    expect(strict.published).toEqual([]);
    const branching = await decide({ approved: true, arguments: { version: 3 } });
    expect(gateOutput(branching.run)).toMatchObject({ approved: false, editRejected: true, input: { version: "2.0.0" } });
    expect(branching.published).toEqual([]);
    expect(ran(branching.run, "revise")).toBe(true);
  });

  it("(c) refuses an edit on a step without inputSchema", async () => {
    const r = await decide({ approved: true, arguments: { version: "2.0.1" } }, { gate: { inputSchema: undefined } });
    expect(r.published).toEqual([]);
    expect(gateOutput(r.run)).toMatchObject({ approved: false, reason: "Approval step gate declares no inputSchema, so its input cannot be edited." });
  });

  it("(d) refuses a decision outside allowedDecisions", async () => {
    const edit = await decide({ approved: true, arguments: { version: "2.0.1" } }, { gate: { allowedDecisions: ["approve", "reject"] } });
    expect(edit.published).toEqual([]);
    expect(gateOutput(edit.run)).toMatchObject({
      approved: false, metadata: { code: "approval_decision_not_allowed", decision: "edit", allowedDecisions: ["approve", "reject"] }
    });
    const respond = await decide({ approved: false, response: "Mention the migration." }, { gate: { allowedDecisions: ["approve"] } });
    expect(gateOutput(respond.run)).toMatchObject({ approved: false, metadata: { code: "approval_decision_not_allowed", decision: "reject" } });
    expect(gateOutput(respond.run)).not.toHaveProperty("response");
    expect(respond.prompts.join("\n")).not.toContain("Mention the migration.");
    const approve = await decide(true, { gate: { allowedDecisions: ["approve"] } });
    expect(approve.published).toEqual([{ version: "2.0.0" }]);
  });
});

describe("A2 workflow approval step: respond (RED)", () => {
  it("(e) declines and hands the reviewer's instruction to the branch as the step's response", async () => {
    const r = await decide({ approved: false, response: "Mention the migration.", approvedBy: "ana" });
    expect(r.run.status).toBe("succeeded");
    expect(r.published).toEqual([]);
    expect(r.prompts.join("\n")).toContain("Revise: Mention the migration.");
    expect(gateOutput(r.run)).toMatchObject({ approved: false, responded: true, response: "Mention the migration.", approvedBy: "ana" });
    const create = continueWorkflowRunRecord({
      record: r.record, workflow: r.record.workflow, input: r.input, run: r.run, checkpointId: r.checkpoint.id, source: "test",
      approval: { approvalId: "release", approved: false, reason: "", response: "Mention the migration." } as Parameters<typeof continueWorkflowRunRecord>[0]["approval"]
    });
    expect(create.metadata).toMatchObject({ approved: false });
    expect(create.metadata).not.toHaveProperty("responded");
    expect(JSON.stringify(create.metadata)).not.toContain("Mention the migration.");
  });

  it("(f) refuses a blank response, a response with approved: true and a response with arguments", async () => {
    for (const value of [
      { approved: false, response: "   " },
      { approved: true, response: "Mention the migration." },
      { approved: false, response: "Mention the migration.", arguments: { version: "2.0.1" } }
    ]) {
      const r = await decide(value);
      expect(r.published).toEqual([]);
      const output = gateOutput(r.run);
      expect(output).toMatchObject({ approved: false });
      expect(output).not.toHaveProperty("responded");
      expect(String(output?.reason)).toMatch(/^A reviewer response/);
    }
  });
});

describe("A2 workflow approval step: approve and reject (regression)", () => {
  it("an optional approval with no reviewer decision has the same default output with or without a list", async () => {
    const { app } = makeApp();
    const plain = await app.runWorkflow(flowFor({ gate: { required: false } }), "Ship 2.0.0");
    const flow = flowFor({ gate: { required: false, allowedDecisions: ["reject"] } });
    const reviewed = await app.runWorkflow(flow, "Ship 2.0.0", { metadata: { workflowApprovals: { release: true } } });
    expect(gateOutput(reviewed)).toMatchObject({
      approved: false, metadata: { code: "approval_decision_not_allowed", decision: "approve" }
    });
    const restricted = await app.runWorkflow(flow, "Ship 2.0.0");
    const expected = gateOutput(plain);
    expect(expected).toMatchObject({ approved: true });
    expect(expected).not.toHaveProperty("metadata.code");
    expect(JSON.stringify(gateOutput(restricted))).toBe(JSON.stringify(expected));
  });

  // Gate outputs captured on BASE 9cd25defa for the same workflow.
  const BASE_OUTPUTS: ReadonlyArray<readonly [JsonValue, string]> = [
    [true, '{"kind":"approval","nodeId":"gate","approvalId":"release","approved":true,"input":{"version":"2.0.0"}}'],
    [{ approved: false, reason: "r" }, '{"kind":"approval","nodeId":"gate","approvalId":"release","approved":false,"input":{"version":"2.0.0"},"reason":"r"}'],
    ["approved", '{"kind":"approval","nodeId":"gate","approvalId":"release","approved":true,"input":{"version":"2.0.0"},"reason":"approved"}'],
    [
      { approved: true, reason: "ok", approvedBy: "ana", metadata: { ticket: "T-1" } },
      '{"kind":"approval","nodeId":"gate","approvalId":"release","approved":true,"input":{"version":"2.0.0"},"reason":"ok","approvedBy":"ana","metadata":{"ticket":"T-1"}}'
    ]
  ];

  it.each(BASE_OUTPUTS)("(g) %j keeps its BASE gate output", async (value, expected) => {
    const r = await decide(value);
    expect(JSON.stringify(gateOutput(r.run))).toBe(expected);
  });

  it("(g) keeps the BASE waiting state", async () => {
    const r = await decide(true);
    expect(r.parked.steps.find((step) => step.nodeId === "gate")?.waiting).toStrictEqual({
      kind: "approval", nodeId: "gate", reason: "Workflow approval is required.", approvalId: "release", input: { version: "2.0.0" }
    });
  });
});

describe("A2 handoff approvals and decision reasons", () => {
  it("(h) refuses a handoff approval with arguments or a response (RED); approve passes (regression)", async () => {
    const writer: AgentSpec = { id: "writer", name: "Writer", model: "handoff-model", instructions: "Answer ok.", tools: [],
      handoffPolicies: [{ toAgentId: "editor", requireApproval: true }] };
    const editor: AgentSpec = { id: "editor", name: "Editor", model: "handoff-model", instructions: "Answer ok.", tools: [] };
    const workflow: AgentWorkflow = {
      id: "handoff-edit", name: "Handoff",
      nodes: [{ id: "writer", kind: "agent", config: { agentId: "writer" } }, { id: "editor", kind: "agent", config: { agentId: "editor" } }],
      edges: [{ id: "writer-editor", source: "writer", target: "editor" }]
    };
    const app = createOmega({ agents: [writer, editor], providers: [functionModel({ id: "handoff-model", respond: () => "ok" })] });
    const runner = new AgentWorkflowRunner({ runtime: app.runtime, agents: [writer, editor] });
    for (const value of [{ approved: true, arguments: { to: "elsewhere" } }, { approved: false, response: "Write more." }]) {
      const run = await runner.run(workflow, { input: "go", metadata: { workflowApprovals: { "handoff:writer-editor": value } } });
      expect(run.status).toBe("failed");
      expect(JSON.stringify(run.output)).toContain("Handoff handoff:writer-editor was rejected: a handoff approval takes approve or reject.");
    }
    const approved = await runner.run(workflow, { input: "go", metadata: { workflowApprovals: { "handoff:writer-editor": true } } });
    expect(approved.status).toBe("succeeded");
  });

  it("(i) a response stands in for the reason of a reject (RED), and a reject with neither throws (regression)", () => {
    expect(() => assertWorkflowDecisionReason({ approvalId: "release", approved: false, reason: "", response: "x" } as Parameters<typeof assertWorkflowDecisionReason>[0])).not.toThrow();
    expect(() => assertWorkflowDecisionReason({ approvalId: "release", approved: false, reason: "" })).toThrow(WorkflowDecisionError);
    expect(() => assertWorkflowDecisionReason({ approvalId: "release", approved: false, reason: "", response: "  " } as Parameters<typeof assertWorkflowDecisionReason>[0])).toThrow(WorkflowDecisionError);
  });

  it("(i) continueWorkflowRunRecord accepts a stored respond without a reason (RED)", async () => {
    const r = await decide({ approved: false, response: "Mention the migration." });
    expect(() => continueWorkflowRunRecord({
      record: r.record, workflow: r.record.workflow, input: r.input, run: r.run, checkpointId: r.checkpoint.id, source: "test",
      approval: { approvalId: "release", approved: false, reason: "", response: "Mention the migration." } as Parameters<typeof continueWorkflowRunRecord>[0]["approval"]
    })).not.toThrow();
  });
});
