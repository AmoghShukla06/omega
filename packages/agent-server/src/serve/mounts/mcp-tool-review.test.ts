import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  canonicalJson, defineTool, InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, ToolRegistry,
  type AgentSpec, type AgentWorkflow, type Sandbox,
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { startStudioServer, studioRuntimeHooks } from "@omega/studio";
import { STUDIO_DECISION_REASON_LIMIT, type JsonObject } from "@omega/studio-protocol";
import { listInterrupts, StudioClient } from "@omega/studio-protocol/client";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import { mcpMount } from "./mcp.js";

const TOKEN = Buffer.alloc(32, 41).toString("base64url");
const PRIVATE = Buffer.alloc(32, 42).toString("base64url");
const REVISION = "2026-07-28";
const META = { "io.modelcontextprotocol/protocolVersion": REVISION,
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } };
const CALL = { name: "greet", arguments: { input: "Review the proposed write." }, _meta: META };
const REASON = "Review this file write before it runs.";
const ORIGINAL = { content: "original" };
const EDITED = { content: "reviewed" };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

type FixtureOptions = { kind?: "tool" | "approval" | "wait"; content?: string; maxLength?: number };
async function fixture(options: FixtureOptions = {}) {
  const calls: JsonObject[] = [];
  const original = { content: options.content ?? ORIGINAL.content };
  const inputSchema: JsonObject = { type: "object", properties: { content: { type: "string", maxLength: options.maxLength ?? 32 } },
    required: ["content"], additionalProperties: false };
  const model = functionModel({ id: "mcp-tool-review-function", respond: (request) => {
    const result = [...request.messages].reverse().find((message) => message.role === "tool");
    return result === undefined
      ? { content: "", toolCalls: [{ id: "review-write-1", name: "write_file", arguments: original }] }
      : { content: typeof result.content === "string" ? result.content : JSON.stringify(result.content) };
  } });
  const writeFile = defineTool({ name: "write_file", description: "Record a proposed write in memory only.", inputSchema,
    annotations: { destructive: true, readOnly: false, risk: "high",
      approval: { mode: "on-risk", reason: REASON } },
    // The runtime hands execute the call's id with its arguments; record only the arguments the tool ran with.
    async execute(args) {
      const { callId: _callId, ...ran } = args as JsonObject;
      calls.push(JSON.parse(JSON.stringify(ran)) as JsonObject); return { recorded: true };
    },
  });
  const unavailable = () => { throw new Error("No sandbox I/O in this fixture"); };
  const sandbox: Sandbox = { mode: "local", run: unavailable, readFile: unavailable, writeFile: unavailable, listFiles: unavailable };
  // Real producer: runtime.approveTool -> studioApproveTool -> the live attempt's tool approval registry.
  const runtime = new OmegaRuntime({ autoTracing: false, providers: new ProviderRegistry().register(model),
    tools: new ToolRegistry().register(writeFile), sandboxFactory: () => sandbox, ...studioRuntimeHooks() });
  const agent: AgentSpec = { id: "reviewer", name: "Review fixture", model: model.id,
    instructions: "Call write_file once, then report the tool result.", tools: ["write_file"], sandbox: { mode: "none" } };
  const kind = options.kind ?? "tool";
  const workflow: AgentWorkflow = kind === "tool"
    ? { id: "greet", name: "Tool review fixture", entryNodeIds: ["input"], outputNodeId: "final",
      nodes: [{ id: "input", kind: "input" }, { id: "assist", kind: "agent", config: { agentId: agent.id } }, { id: "final", kind: "output" }],
      edges: [{ id: "input-assist", source: "input", target: "assist" }, { id: "assist-final", source: "assist", target: "final" }] }
    : { id: "greet", name: "Existing question fixture", entryNodeIds: ["question"], outputNodeId: "final",
      nodes: [{ id: "question", kind, config: { reason: "Where should we deploy?",
        ...(kind === "wait" ? { answerSchema: { type: "string" } } : {}) } }, { id: "final", kind: "output" }],
      edges: [{ id: "question-final", source: "question", target: "final" }] };
  const store = new InMemoryWorkflowRunStore();
  const studio = await startStudioServer({ fixture: { workflow, runnerOptions: { runtime, agents: [agent] }, 
    // Studio reads tool schemas from the definition (studio calls/step-hooks.ts entryToolLookup), not the runtime.
    definition: Object.assign({}, workflow, { tools: [writeFile] }) }, store, token: PRIVATE, port: 0 });
  cleanups.push(() => studio.close());
  const client = new StudioClient({ baseUrl: `http://${studio.host}:${studio.port}`, token: PRIVATE });
  const front = await startFrontServer({ host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: studio.host, port: studio.port, token: PRIVATE }, studioPage: false, draining: () => false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    origins: { decide: () => ({ kind: "same" }) } as unknown as FrontServerOptions["origins"], mounts: [mcpMount] });
  cleanups.push(() => front.close(100));
  const post = (params: Record<string, unknown> = CALL, path = "/mcp/greet") => fetch(`http://127.0.0.1:${front.port}${path}`, {
    method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json",
      "MCP-Protocol-Version": REVISION, "Mcp-Method": "tools/call", "Mcp-Name": String(params.name) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
    // A live tool wait must produce a question, not hang on the run's completion join.
    signal: AbortSignal.timeout(5_000),
  });
  return { calls, original, inputSchema, client, store, post };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function issued(f: Fixture, path = "/mcp/greet") {
  const response = await f.post(CALL, path);
  expect(response.status).toBe(200);
  const { result } = await response.json();
  expect(result.resultType).toBe("input_required");
  expect(result.requestState).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const keys = Object.keys(result.inputRequests);
  expect(keys).toHaveLength(1);
  const key = keys[0]!;
  const pending = await listInterrupts(f.client, { status: "pending" });
  expect(pending.interrupts).toHaveLength(1);
  const interrupt = pending.interrupts[0]!;
  const answer = (content: unknown) => ({ ...CALL, requestState: result.requestState,
    inputResponses: { [key]: { action: "accept", content } } });
  const action = (action: "decline" | "cancel") => ({ ...CALL, requestState: result.requestState,
    inputResponses: { [key]: { action } } });
  return { result, key, interrupt, answer, action, question: result.inputRequests[key].params };
}
async function completed(response: Response) {
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.result.isError).toBe(false);
  return body.result;
}
async function invalidForm(response: Response) {
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: -32602, message: "Form content does not match requestedSchema" } });
}
async function resolution(f: Fixture, runId: string) {
  const rows = await listInterrupts(f.client, { runId, status: "resolved" });
  expect(rows.interrupts).toHaveLength(1);
  return rows.interrupts[0]!.resolution;
}
async function stillPending(f: Fixture, id: string) {
  expect(f.calls).toEqual([]);
  expect((await listInterrupts(f.client, { status: "pending" })).interrupts.map((row) => row.id)).toEqual([id]);
  expect((await listInterrupts(f.client, { status: "resolved" })).interrupts).toEqual([]);
}

// Real Studio producer, function model and in-memory tool; no forged interrupt or network model.
describe("deployment MCP tool-call review", () => {
  it.each(["/mcp", "/mcp/greet"])("presents one typed question for a live tool approval on %s", async (path) => {
    const f = await fixture(), round = await issued(f, path);
    expect(round.interrupt).toMatchObject({ kind: "tool", status: "pending", nodeId: "assist", decisions: ["approve", "edit", "reject", "respond"],
      input: ORIGINAL, tool: { toolName: "write_file", callId: "review-write-1", risk: "high", inputSchema: f.inputSchema } });
    // The real producer waits inside a running attempt (the agent node), not a workflow wait node; Studio shows the run as waiting.
    expect((await f.client.getRun(round.interrupt.runId)).status).toBe("waiting");
    expect(round.question.mode).toBe("form");
    expect(round.question.message).toContain(round.interrupt.reason);
    expect(round.question.message).toContain("write_file");
    expect(round.question.message).toContain("high");
    expect(round.question.requestedSchema).toMatchObject({ type: "object", required: ["decision"],
      properties: { decision: { type: "string", enum: ["approve", "edit", "reject"] },
        message: { type: "string", maxLength: STUDIO_DECISION_REASON_LIMIT }, args: { type: "string", default: canonicalJson(ORIGINAL) } } });
    expect(round.question.requestedSchema.properties.decision.enum).not.toContain("respond");
    expect(f.calls).toEqual([]);
    await completed(await f.post(round.answer({ decision: "approve" }), path));
  });

  it("approves the original arguments exactly once and replays without another execution", async () => {
    const f = await fixture(), round = await issued(f), params = round.answer({ decision: "approve" });
    const result = await completed(await f.post(params));
    expect(f.calls).toEqual([ORIGINAL]);
    expect(await resolution(f, round.interrupt.runId)).toMatchObject({ decision: "approve", reason: null });
    expect(await completed(await f.post(params))).toEqual(result);
    expect(f.calls).toEqual([ORIGINAL]);
    expect((await f.client.getRun(round.interrupt.runId)).status).toBe("succeeded");
  });

  it("edits only the reviewed tool's arguments and records the edited resolution", async () => {
    const f = await fixture(), round = await issued(f);
    await completed(await f.post(round.answer({ decision: "edit", args: JSON.stringify(EDITED) })));
    expect(f.calls).toEqual([EDITED]);
    expect(await resolution(f, round.interrupt.runId)).toMatchObject({ decision: "approve", edits: EDITED });
  });

  it("rejects with the recorded reason and never executes the tool", async () => {
    const f = await fixture(), round = await issued(f);
    await completed(await f.post(round.answer({ decision: "reject", message: "A reviewer refused this write." })));
    expect(f.calls).toEqual([]);
    expect(await resolution(f, round.interrupt.runId)).toMatchObject({ decision: "reject", reason: "A reviewer refused this write." });
  });

  it("decline resolves as reject with the fixed client reason, rather than cancelling the run", async () => {
    const f = await fixture(), round = await issued(f);
    await completed(await f.post(round.action("decline")));
    expect(f.calls).toEqual([]);
    expect(await resolution(f, round.interrupt.runId)).toMatchObject({ decision: "reject", reason: "Declined by the MCP client." });
    expect((await f.client.getRun(round.interrupt.runId)).status).toBe("succeeded");
  });

  it("cancel preserves the existing cancellation envelope and negative-replay rule", async () => {
    const f = await fixture(), round = await issued(f), params = round.action("cancel");
    expect(await completed(await f.post(params))).toEqual({ resultType: "complete", isError: false,
      content: [{ type: "text", text: JSON.stringify({ status: "cancelled", runId: round.interrupt.runId }) }] });
    expect(f.calls).toEqual([]);
    expect((await f.client.getRun(round.interrupt.runId)).status).toBe("cancelled");
    expect((await listInterrupts(f.client, { runId: round.interrupt.runId, status: "resolved" })).interrupts).toEqual([]);
    const replay = await f.post(params);
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ error: { code: -32602, message: "Invalid or expired requestState" } });
  });

  it.each(["[]", "null", "42", "\"text\"", "{not JSON}"])("keeps non-object or invalid JSON arguments %s retryable", async (args) => {
    const f = await fixture(), round = await issued(f);
    await invalidForm(await f.post(round.answer({ decision: "edit", args })));
    await stillPending(f, round.interrupt.id);
    await completed(await f.post(round.answer({ decision: "edit", args: JSON.stringify(EDITED) })));
    expect(f.calls).toEqual([EDITED]);
  });

  it("refuses a decision not offered in the schema without consuming the question", async () => {
    const f = await fixture(), round = await issued(f);
    await invalidForm(await f.post(round.answer({ decision: "respond", message: "An invented answer" })));
    await stillPending(f, round.interrupt.id);
    await completed(await f.post(round.answer({ decision: "approve" })));
    expect(f.calls).toEqual([ORIGINAL]);
  });

  it.each([undefined, "", "  \n\t"])("requires a nonblank rejection reason (%j), then accepts a corrected reason", async (message) => {
    const f = await fixture(), round = await issued(f);
    await invalidForm(await f.post(round.answer({ decision: "reject", ...(message === undefined ? {} : { message }) })));
    await stillPending(f, round.interrupt.id);
    await completed(await f.post(round.answer({ decision: "reject", message: "Not approved." })));
    expect(await resolution(f, round.interrupt.runId)).toMatchObject({ decision: "reject", reason: "Not approved." });
    expect(f.calls).toEqual([]);
  });

  it("enforces the reason limit before claiming state", async () => {
    const f = await fixture(), round = await issued(f);
    await invalidForm(await f.post(round.answer({ decision: "reject", message: "x".repeat(STUDIO_DECISION_REASON_LIMIT + 1) })));
    await stillPending(f, round.interrupt.id);
    await completed(await f.post(round.answer({ decision: "reject", message: "No." })));
  });

  it.each([{ content: "x".repeat(33) }, { content: 42 }, {}, { content: "ok", extra: true }])(
    "checks the tool inputSchema locally for %j and allows a valid retry", async (edits) => {
      const f = await fixture(), round = await issued(f);
      await invalidForm(await f.post(round.answer({ decision: "edit", args: JSON.stringify(edits) })));
      await stillPending(f, round.interrupt.id);
      await completed(await f.post(round.answer({ decision: "edit", args: JSON.stringify(EDITED) })));
      expect(f.calls).toEqual([EDITED]);
      expect(await resolution(f, round.interrupt.runId)).toMatchObject({ decision: "approve", edits: EDITED });
    });

  it("omits edit and args when canonical UTF-8 arguments exceed 16 KiB", async () => {
    const f = await fixture({ content: "é".repeat(8_192), maxLength: 20_000 }), round = await issued(f);
    expect(Buffer.byteLength(canonicalJson(f.original))).toBeGreaterThan(16_384);
    expect(round.question.requestedSchema.properties.decision.enum).toEqual(["approve", "reject"]);
    expect(round.question.requestedSchema.properties).not.toHaveProperty("args");
    await invalidForm(await f.post(round.answer({ decision: "edit", args: JSON.stringify(EDITED) })));
    await stillPending(f, round.interrupt.id);
    await completed(await f.post(round.answer({ decision: "approve" })));
    expect(f.calls).toEqual([f.original]);
  });

  it("does not expose or answer this call through a different entry path", async () => {
    const f = await fixture(), round = await issued(f);
    for (const params of [{ ...CALL, name: "other" }, { ...round.answer({ decision: "approve" }), name: "other" }]) {
      const response = await f.post(params, "/mcp/other");
      expect(response.status).toBe(404);
      const body = await response.json();
      expect(body.error.code).toBe(-32601);
      expect(body.result).toBeUndefined();
    }
    await stillPending(f, round.interrupt.id);
    await completed(await f.post(round.answer({ decision: "approve" })));
    expect(f.calls).toEqual([ORIGINAL]);
  });

  it("reissues the same question when no answer is supplied", async () => {
    const f = await fixture(), round = await issued(f);
    const response = await f.post({ ...CALL, requestState: round.result.requestState });
    expect(response.status).toBe(200);
    expect((await response.json()).result).toEqual(round.result);
    await stillPending(f, round.interrupt.id);
    await completed(await f.post(round.answer({ decision: "approve" })));
  });

  it("retains capability diagnostics and does not consume an existing question", async () => {
    const f = await fixture(), round = await issued(f);
    const response = await f.post({ ...round.answer({ decision: "approve" }),
      _meta: { ...META, "io.modelcontextprotocol/clientCapabilities": { elicitation: { url: {} } } } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: -32021,
      message: "This tool asks for human input and needs form elicitation.", data: { requiredCapabilities: { elicitation: { form: {} } } } } });
    await stillPending(f, round.interrupt.id);
    await completed(await f.post(round.answer({ decision: "approve" })));
  });

  it.each(["approval", "wait"] as const)("keeps the existing %s question fixture unchanged", async (kind) => {
    const f = await fixture({ kind }), round = await issued(f);
    expect(round.interrupt.kind).toBe(kind);
    expect(round.question).toEqual({ mode: "form", message: kind === "approval" ? "Workflow approval is required." : "Where should we deploy?",
      requestedSchema: kind === "approval"
        ? { type: "object", properties: { approved: { type: "boolean" } }, required: ["approved"], additionalProperties: false }
        : { type: "object", properties: { response: { type: "string" } }, required: ["response"], additionalProperties: false } });
    await completed(await f.post(round.answer(kind === "approval" ? { approved: true } : { response: "west" })));
    expect(f.calls).toEqual([]);
    expect((await f.client.getRun(round.interrupt.runId)).status).toBe("succeeded");
  });
});
