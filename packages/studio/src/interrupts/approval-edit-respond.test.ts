// a workflow approval step decided over POST /studio/v1/interrupts/{id}/resolve with edited input or an
// instruction, durable across a Studio restart (the run parks at the gate, the server closes, a new server on the same
// SQLite dev store takes the decision). Function model and in-memory tools; no network.
//
//   input -> draft (tool) -> gate (approval, inputSchema {version: string}) -> publish (approved) | revise (agent, declined)

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  agentStep, approvalStep, createOmega, defineWorkflow, inputStep, tool, toolStep, workflowEdge,
  type AgentSpec, type JsonObject, type OmegaApprovalWorkflowStepOptions
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { withStudioToken, type StudioErrorBody, type StudioInterrupt, type StudioInterruptResolved } from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const TOKEN = "studio_unit_test_token_00000000000000000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));
const SCHEMA: JsonObject = { type: "object", required: ["version"], properties: { version: { type: "string" } }, additionalProperties: false };
const reviser: AgentSpec = { id: "reviser", name: "Reviser", model: "reviser-model", instructions: "Revise the release notes." };
// Compiles against a Core whose approval options do not declare these fields.
type GateExtras = { readonly inputSchema?: JsonObject; readonly allowedDecisions?: readonly ("approve" | "edit" | "reject")[] };
type GateOptions = OmegaApprovalWorkflowStepOptions & GateExtras;

function releaseEntry(gateOptions: GateExtras = { inputSchema: SCHEMA }, branching = true) {
  const published: JsonObject[] = [];
  const prompts: string[] = [];
  const gate: GateOptions = { approvalId: "release", reason: "Check the version.", input: { version: "{{nodes.draft.content.version}}" }, ...gateOptions };
  const flow = defineWorkflow({
    id: "release", name: "Release with a reviewer",
    steps: [
      inputStep("input"),
      toolStep("draft", "draft_release", { arguments: {} }),
      approvalStep("gate", gate as OmegaApprovalWorkflowStepOptions),
      toolStep("publish", "publish_release", { arguments: { version: "{{nodes.gate.input.version}}" } }),
      agentStep("revise", reviser, { input: "Revise: {{nodes.gate.response}}" })
    ],
    edges: [
      workflowEdge("input", "draft"), workflowEdge("draft", "gate"),
      ...(branching
        ? [workflowEdge("gate", "publish", { condition: { path: "output.approved", equals: true } }),
          workflowEdge("gate", "revise", { condition: { path: "output.approved", equals: false } })]
        : [workflowEdge("gate", "publish")])
    ]
  });
  const draft = tool({ name: "draft_release", description: "Draft a release.", inputSchema: {}, execute: () => ({ version: "2.0.0" }) });
  const publish = tool({
    name: "publish_release", description: "Publish a release.", inputSchema: { version: "string" },
    execute: ({ version }: { version: string }) => { published.push({ version }); return { published: version }; }
  });
  const model = functionModel({
    id: "reviser-model",
    respond: (request) => {
      prompts.push(request.messages.map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n"));
      return "Revised.";
    }
  });
  const app = createOmega({ providers: [model], tools: [draft, publish], agents: [reviser] });
  return { flow, app, published, prompts };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** A server on a fresh SQLite dev store, and `again()`: a new server on the same project and store, as a restart. */
async function start(entry = releaseEntry()) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-gate-edit-"));
  const project: StudioProject = {
    name: "gate-edit-unit", root: dir, source: "manifest", secretValues: [],
    entries: [{
      id: "release", kind: "workflow", label: "Release", source: { module: "./entries/release.ts", export: "workflow" },
      body: { workflow: entry.flow.workflow, agents: [], tools: [], fixture: { workflow: entry.flow.workflow, app: entry.app, definition: entry.flow } }
    }]
  };
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const servers: StudioServerHandle[] = [];
  const open = async () => { const server = await startStudioServer({ token: TOKEN, project, devStore }); servers.push(server); return server; };
  cleanups.push(async () => {
    for (const server of servers) await server.close().catch(() => undefined);
    devStore.close(); rmSync(dir, { recursive: true, force: true });
  });
  return { server: await open(), again: open, entry };
}

async function call<T = any>(server: StudioServerHandle, method: string, route: string, body?: unknown) {
  const response = await fetch(server.url + route, {
    method, headers: body === undefined ? {} : { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, body: await response.json() as T };
}

const resolve = <T = StudioInterruptResolved>(server: StudioServerHandle, id: string, body: unknown) =>
  call<T>(server, "POST", `/studio/v1/interrupts/${encodeURIComponent(id)}/resolve`, body);

/** Runs the entry to its wait at the gate, closes that server, and returns a new one on the same store with the interrupt. */
async function parkedAfterRestart(entry = releaseEntry()) {
  const studio = await start(entry);
  const started = await call(studio.server, "POST", "/studio/v1/runs", { entry: "release", input: "Ship 2.0.0" });
  expect(started.status).toBe(200);
  expect(started.body.status).toBe("waiting");
  const runId = started.body.id as string;
  await studio.server.close();
  const server = await studio.again();
  const list = await call<{ interrupts: StudioInterrupt[] }>(server, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`);
  expect(list.body.interrupts).toHaveLength(1);
  const interrupt = list.body.interrupts[0]!;
  expect(interrupt).toMatchObject({ kind: "approval", nodeId: "gate", key: "release", status: "pending", input: { version: "2.0.0" } });
  return { server, runId, interrupt, entry };
}

const stepOutput = (decided: { body: StudioInterruptResolved }, nodeId: string) =>
  decided.body.run.steps.find((step: { nodeId: string; status: string }) => step.nodeId === nodeId && step.status === "succeeded")?.output as JsonObject | undefined;
const ran = (decided: { body: StudioInterruptResolved }, nodeId: string) => stepOutput(decided, nodeId) !== undefined;

describe("workflow approval step: edit and respond over the interrupts route, across a restart", () => {
  it("(a) approve with edits: publish runs with the edited input; the receipt and resolution record the edits", async () => {
    const { server, interrupt, entry } = await parkedAfterRestart();
    expect(interrupt.decisions).toEqual(["approve", "reject", "respond"]);
    const decided = await resolve(server, interrupt.id, { decision: "approve", edits: { version: "2.0.1" } });
    expect(decided.status).toBe(200);
    expect(decided.body.run.status).toBe("succeeded");
    expect(entry.published).toEqual([{ version: "2.0.1" }]);
    expect(stepOutput(decided, "gate")).toMatchObject({ approved: true, input: { version: "2.0.1" }, argumentsEdited: true });
    expect(ran(decided, "revise")).toBe(false);
    expect(decided.body.receipt).toMatchObject({ actor: "local", summary: "Approved gate with edited input" });
    expect(decided.body.receipt.detail).toMatchObject({ kind: "approval", decision: "approve", edits: { version: "2.0.1" } });
    expect(decided.body.interrupt).toMatchObject({ status: "resolved", resolution: { decision: "approve", edits: { version: "2.0.1" }, actor: "local" } });
  }, 60_000);

  it("(b) edits that break the step's inputSchema get 422 invalid_tool_arguments and the row stays pending", async () => {
    const { server, interrupt, entry } = await parkedAfterRestart();
    const broken = await resolve<StudioErrorBody>(server, interrupt.id, { decision: "approve", edits: { version: 3 } });
    expect(broken.status).toBe(422);
    expect(broken.body.error).toMatchObject({ code: "invalid_tool_arguments", details: { field: "edits" } });
    const extra = await resolve<StudioErrorBody>(server, interrupt.id, { decision: "approve", edits: { version: "2.0.1", channel: "beta" } });
    expect(extra.status).toBe(422);
    expect(entry.published).toEqual([]);
    const pending = await call<{ interrupts: StudioInterrupt[] }>(server, "GET", "/studio/v1/interrupts?status=pending");
    expect(pending.body.interrupts.map((row) => row.id)).toEqual([interrupt.id]);
  }, 60_000);

  it("(c) respond: revise reads the instruction, publish does not run, the receipt says workflow_step_output", async () => {
    const { server, interrupt, entry } = await parkedAfterRestart();
    const decided = await resolve(server, interrupt.id, { decision: "respond", response: "Mention the migration." });
    expect(decided.status).toBe(200);
    expect(decided.body.run.status).toBe("succeeded");
    expect(entry.published).toEqual([]);
    expect(entry.prompts.join("\n")).toContain("Revise: Mention the migration.");
    expect(stepOutput(decided, "gate")).toMatchObject({ approved: false, responded: true, response: "Mention the migration." });
    expect(decided.body.receipt).toMatchObject({ summary: "Declined gate with an instruction" });
    expect(decided.body.receipt.detail).toMatchObject({ kind: "approval", decision: "respond", response: "Mention the migration.", deliveredAs: "workflow_step_output" });
    expect(decided.body.interrupt.resolution).toMatchObject({ decision: "respond", response: "Mention the migration." });
  }, 60_000);

  it("(d) a blank response, respond with edits, and edits on reject get 422; nothing is decided", async () => {
    const { server, interrupt, entry } = await parkedAfterRestart();
    for (const body of [
      { decision: "respond", response: "   " },
      { decision: "respond" },
      { decision: "respond", response: "Mention the migration.", edits: { version: "2.0.1" } },
      { decision: "reject", reason: "No", edits: { version: "2.0.1" } },
      { decision: "approve", response: "Mention the migration." }
    ]) {
      const refused = await resolve<StudioErrorBody>(server, interrupt.id, body);
      expect(refused.status).toBe(422);
      expect(refused.body.error.code).toBe("invalid_decision");
    }
    expect(entry.published).toEqual([]);
    expect(entry.prompts).toEqual([]);
  }, 60_000);

  it("(d) allowedDecisions: an edit on an approve-or-reject step and a respond on an approve-only step get 422", async () => {
    const noEdit = await parkedAfterRestart(releaseEntry({ inputSchema: SCHEMA, allowedDecisions: ["approve", "reject"] }));
    const edit = await resolve<StudioErrorBody>(noEdit.server, noEdit.interrupt.id, { decision: "approve", edits: { version: "2.0.1" } });
    expect(edit.status).toBe(422);
    expect(edit.body.error).toMatchObject({ code: "invalid_decision", details: { field: "decision", allowed: ["approve", "reject"] } });
    const approveOnly = await parkedAfterRestart(releaseEntry({ inputSchema: SCHEMA, allowedDecisions: ["approve"] }));
    const respond = await resolve<StudioErrorBody>(approveOnly.server, approveOnly.interrupt.id, { decision: "respond", response: "Mention it." });
    expect(respond.status).toBe(422);
    expect(respond.body.error).toMatchObject({ code: "invalid_decision", details: { field: "decision" } });
  }, 60_000);

  it("publishes only the explicit approval decisions, including edit as a distinct action", async () => {
    const listed = ["reject", "edit", "approve"] as const;
    const { interrupt } = await parkedAfterRestart(releaseEntry({ inputSchema: SCHEMA, allowedDecisions: listed }));
    expect(interrupt.allowedDecisions).toEqual(listed);
    expect(interrupt.decisions).toEqual(listed);
  }, 60_000);

  it("refuses a disallowed edit before validating the edited input schema", async () => {
    const { server, interrupt, entry } = await parkedAfterRestart(releaseEntry({ inputSchema: SCHEMA, allowedDecisions: ["approve", "reject"] }));
    const refused = await resolve<StudioErrorBody>(server, interrupt.id, { decision: "approve", edits: { version: 3 } });
    expect(refused.status).toBe(422);
    expect(refused.body.error).toMatchObject({
      code: "invalid_decision", message: expect.stringMatching(/edit decision is not allowed.*allowed decisions: approve, reject/),
      details: { field: "decision", allowed: ["approve", "reject"] }
    });
    expect(entry.published).toEqual([]);
  }, 60_000);

  it("refuses a disallowed respond before validating its blank instruction", async () => {
    const { server, interrupt, entry } = await parkedAfterRestart(releaseEntry({ inputSchema: SCHEMA, allowedDecisions: ["approve", "reject"] }));
    for (const response of ["   ", "Use a different version."]) {
      const refused = await resolve<StudioErrorBody>(server, interrupt.id, { decision: "respond", response });
      expect(refused.status).toBe(422);
      expect(refused.body.error).toMatchObject({
        code: "invalid_decision", message: expect.stringMatching(/respond decision is not allowed.*allowed decisions: approve, reject/),
        details: { field: "decision", allowed: ["approve", "reject"] }
      });
    }
    expect(entry.prompts).toEqual([]);
  }, 60_000);

  it("(e) regression: plain approve and reject resume as before; a step with no inputSchema refuses edits", async () => {
    const approved = await parkedAfterRestart();
    const yes = await resolve(approved.server, approved.interrupt.id, { decision: "approve" });
    expect(yes.status).toBe(200);
    expect(approved.entry.published).toEqual([{ version: "2.0.0" }]);
    expect(stepOutput(yes, "gate")).toEqual({ kind: "approval", nodeId: "gate", approvalId: "release", approved: true, input: { version: "2.0.0" } });
    expect(yes.body.receipt.detail).toEqual({
      kind: "approval", nodeId: "gate", key: "release", decision: "approve", reason: null, answer: null, checkpointId: approved.interrupt.checkpointId
    });

    const rejected = await parkedAfterRestart();
    const no = await resolve(rejected.server, rejected.interrupt.id, { decision: "reject", reason: "Wrong version" });
    expect(no.status).toBe(200);
    expect(rejected.entry.published).toEqual([]);
    expect(stepOutput(no, "gate")).toEqual({
      kind: "approval", nodeId: "gate", approvalId: "release", approved: false, input: { version: "2.0.0" }, reason: "Wrong version"
    });

    const plain = await parkedAfterRestart(releaseEntry({}));
    const edits = await resolve<StudioErrorBody>(plain.server, plain.interrupt.id, { decision: "approve", edits: { version: "2.0.1" } });
    expect(edits.status).toBe(422);
    expect(edits.body.error).toMatchObject({ code: "invalid_decision", details: { field: "edits" } });
    expect(plain.entry.published).toEqual([]);
  }, 90_000);

  it("(f) respond on a required step that nothing routes on gets 422: the run would stop before any step reads it", async () => {
    const parked = await parkedAfterRestart(releaseEntry({ inputSchema: SCHEMA }, false));
    const refused = await resolve<StudioErrorBody>(parked.server, parked.interrupt.id, { decision: "respond", response: "Use 2.0.1 instead." });
    expect(refused.status).toBe(422);
    expect(refused.body.error).toMatchObject({ code: "invalid_decision", details: { field: "decision" } });
    const list = await call<{ interrupts: StudioInterrupt[] }>(parked.server, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(parked.runId)}`);
    expect(list.body.interrupts[0]).toMatchObject({ status: "pending" });
    const no = await resolve(parked.server, parked.interrupt.id, { decision: "reject", reason: "Wrong version" });
    expect(no.status).toBe(200);
    expect(parked.entry.published).toEqual([]);
  }, 90_000);

  it("(g) the run's resume route refuses approvedBy from the body; who decided is the receipt actor", async () => {
    const parked = await parkedAfterRestart();
    const resumed = await call<StudioErrorBody>(parked.server, "POST", `/studio/v1/runs/${encodeURIComponent(parked.runId)}/resume`, {
      checkpointId: parked.interrupt.checkpointId,
      metadata: { workflowApprovals: { release: { approved: true, arguments: { version: "2.0.1" }, approvedBy: "user:ceo" } } }
    });
    expect(resumed.status).toBeGreaterThanOrEqual(400);
    expect(resumed.status).toBeLessThan(500);
    expect(parked.entry.published).toEqual([]);
  }, 90_000);

  it("(h) the run's resume route refuses edited input and an instruction with 409 invalid_run and records nothing", async () => {
    const parked = await parkedAfterRestart();
    const resumeRoute = `/studio/v1/runs/${encodeURIComponent(parked.runId)}/resume`;
    for (const value of [
      { approved: true, arguments: { version: "2.0.1" } },
      { approved: false, response: "Bump the minor" },
      { approved: true, arguments: { version: 3 } }
    ]) {
      const refused = await call<StudioErrorBody>(parked.server, "POST", resumeRoute, {
        checkpointId: parked.interrupt.checkpointId, metadata: { workflowApprovals: { release: value } }
      });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatchObject({ code: "invalid_run", details: { field: "metadata.workflowApprovals.release" } });
      expect(parked.entry.published).toEqual([]);
      const list = await call<{ interrupts: StudioInterrupt[] }>(parked.server, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(parked.runId)}`);
      expect(list.body.interrupts[0]).toMatchObject({ id: parked.interrupt.id, status: "pending" });
    }
    const approved = await fetch(parked.server.url + resumeRoute, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ checkpointId: parked.interrupt.checkpointId, metadata: { workflowApprovals: { release: true } } })
    });
    expect(approved.status).toBe(200);
    const receiptId = approved.headers.get("studio-receipt-id");
    expect(parked.entry.published).toEqual([{ version: "2.0.0" }]);
    const list = await call<{ interrupts: StudioInterrupt[] }>(parked.server, "GET", `/studio/v1/interrupts?status=all&runId=${encodeURIComponent(parked.runId)}`);
    expect(list.body.interrupts[0]).toMatchObject({ status: "resolved", resolution: { decision: "approve", reason: null } });
    const receipts = await call<{ receipts: Array<{ id: string; detail: JsonObject }> }>(parked.server, "GET",
      `/studio/v1/receipts?runId=${encodeURIComponent(parked.runId)}`);
    expect(receipts.body.receipts.find((item) => item.id === receiptId)?.detail).toMatchObject({ key: "release", decision: "approve", reason: null });
  }, 90_000);

  it("(i) decisions list what the resolve route accepts", async () => {
    const unrouted = await parkedAfterRestart(releaseEntry({ inputSchema: SCHEMA }, false));
    expect(unrouted.interrupt.decisions).toEqual(["approve", "reject"]);
    const approveOnly = await parkedAfterRestart(releaseEntry({ inputSchema: SCHEMA, allowedDecisions: ["approve"] }));
    expect(approveOnly.interrupt.decisions).toEqual(["approve"]);
    const routed = await parkedAfterRestart();
    expect(routed.interrupt.decisions).toEqual(["approve", "reject", "respond"]);
  }, 90_000);
});

it("exposes the editable approval input schema and policy without changing the wait answer field", async () => {
  const editable = await parkedAfterRestart(releaseEntry({ inputSchema: SCHEMA, allowedDecisions: ["edit"] }));
  expect.soft(editable.interrupt).toMatchObject({ inputSchema: SCHEMA, allowedDecisions: ["edit"], decisions: ["edit"], answerSchema: null });
  const locked = await parkedAfterRestart(releaseEntry({ inputSchema: SCHEMA, allowedDecisions: ["approve"] }));
  expect.soft(locked.interrupt).toMatchObject({ allowedDecisions: ["approve"], answerSchema: null });
  expect.soft(locked.interrupt).not.toHaveProperty("inputSchema");
  const unlisted = await parkedAfterRestart();
  expect.soft(unlisted.interrupt).toMatchObject({ inputSchema: SCHEMA, answerSchema: null });
  expect.soft(unlisted.interrupt).not.toHaveProperty("allowedDecisions");
}, 90_000);
