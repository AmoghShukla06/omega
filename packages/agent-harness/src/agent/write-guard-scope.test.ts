// The scope of the write guard: it checks every execution on the runtime it is composed into. That covers an agent other
// than the one named in `middleware(agentId, tools)` (judged against its own conversation and lookups), a workflow tool
// node on that runtime, and a composite's step whose tool sits in the composite's own registry rather than in the guard's
// tool list (read from the definition core runs). Real OmegaRuntime loop and tool registry; only the model is scripted.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner, InMemoryTraceSink, OMEGA_TOOL_COMPOSITION_PROTOCOL, OmegaRuntime, ProviderRegistry, ToolRegistry,
  createComposedToolFromProposal
} from "@omega/core";
import type { AgentSpec, AgentWorkflow, JsonObject, JsonValue, Message, ModelProvider, ModelRequest, ModelResponse, ToolDefinition } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";
import { createWriteGuard } from "./write-guard.js";

const NO_ASKING = Object.freeze({ mode: "never", reason: "test fixture" });
const SCHEMA = { type: "object", properties: { order_id: { type: "string" } }, additionalProperties: false } as const;

function scripted(responses: readonly ModelResponse[]): ModelProvider & { readonly seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  return {
    id: "wg-scope", supports: ["text"], seen,
    async generate(request: ModelRequest) {
      seen.push(request);
      return responses[Math.min(seen.length - 1, responses.length - 1)]!;
    }
  };
}

const textOf = (message: Message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content);
const call = (id: string, name: string, args: JsonObject): ModelResponse => ({ content: "", toolCalls: [{ id, name, arguments: args }] });

/** A lookup that returns order A-1, and a mutating cancel (no confirmation rule) that records the arguments it runs with. */
function fixture(overrides: Partial<{ requiresConfirmation: boolean }> = {}) {
  const cancelled: JsonObject[] = [];
  const lookup: ToolDefinition = {
    name: "lookup_order", description: "Look up the open order.", inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnly: true, approval: NO_ASKING },
    execute: (): JsonValue => ({ order_id: "A-1", status: "open" })
  };
  const cancel = {
    name: "cancel_order", description: "Cancel an order.", inputSchema: SCHEMA,
    annotations: { idempotent: true, approval: NO_ASKING },
    mutating: true, idParams: ["order_id"], requiresConfirmation: overrides.requiresConfirmation ?? false,
    execute: (input: JsonObject): JsonValue => {
      const { callId: _callId, ...args } = input;
      cancelled.push(args);
      return { cancelled: args["order_id"] ?? null };
    }
  } as ToolDefinition;
  return { lookup, cancel, cancelled };
}

const GUARDED = "guarded";
const agentSpec = (id: string, tools: readonly ToolDefinition[]): AgentSpec =>
  ({ id, name: id, instructions: "Help.", model: "wg-scope", tools: tools.map((tool) => tool.name), sandbox: { mode: "none" } });

/** One runtime whose middleware is the guard composed for agent `guarded`; `runs` are the agent runs made on it, in order. */
async function onSharedRuntime(runs: readonly { readonly agentId: string; readonly responses: readonly ModelResponse[] }[]) {
  const { lookup, cancel, cancelled } = fixture();
  const tools = [lookup, cancel];
  const guard = createWriteGuard();
  const providers = new ProviderRegistry();
  const providerList = runs.map((run, index) => ({ ...scripted(run.responses), id: `wg-scope-${index}` }));
  for (const provider of providerList) providers.register(provider);
  const runtime = new OmegaRuntime({
    providers,
    tools: new ToolRegistry().register(lookup).register(cancel),
    trace: new InMemoryTraceSink(),
    middleware: [guard.middleware(GUARDED, tools)]
  });
  const outputs = [];
  for (const [index, run] of runs.entries()) {
    outputs.push(await runtime.run({ ...agentSpec(run.agentId, tools), model: `wg-scope-${index}` }, { input: "Cancel my order X-9." }));
  }
  const toolMessages = providerList.map((provider) => (provider.seen.at(-1)?.messages ?? []).filter((message) => message.role === "tool").map(textOf));
  return { outputs, cancelled, toolMessages, report: guard.report() };
}

describe("P2-2: the guard checks executions of every agent on the runtime it is composed into", () => {
  it("a second agent on the same runtime calling the guarded write with an id no lookup returned is refused and counted", async () => {
    const run = await onSharedRuntime([{ agentId: "second", responses: [call("c1", "cancel_order", { order_id: "X-9" }), { content: "done" }] }]);
    expect(run.cancelled).toEqual([]);
    expect(run.report.writeGuardEvaluations).toBe(1);
    expect(run.report.provenanceRefusals).toBe(1);
    expect(run.toolMessages[0]?.at(-1)).toContain("Refused: order_id was not returned by an earlier lookup");
  });

  it("a second agent's write is judged against its own lookups, not those of the agent the guard was composed for", async () => {
    const run = await onSharedRuntime([
      { agentId: GUARDED, responses: [call("l1", "lookup_order", {}), { content: "looked up" }] },
      { agentId: "second", responses: [call("c1", "cancel_order", { order_id: "A-1" }), { content: "done" }] }
    ]);
    expect(run.cancelled).toEqual([]);
    expect(run.report.provenanceRefusals).toBe(1);
  });

  it("a second agent that looks the id up itself gets its write run", async () => {
    const run = await onSharedRuntime([
      { agentId: "second", responses: [call("l1", "lookup_order", {}), call("c1", "cancel_order", { order_id: "A-1" }), { content: "done" }] }
    ]);
    expect(run.cancelled).toEqual([{ order_id: "A-1" }]);
    expect(run.report.writeGuardEvaluations).toBe(1);
    expect(run.report.provenanceRefusals).toBe(0);
  });

  it("the agent the guard was composed for keeps its checks: a looked-up id runs, one not looked up is refused", async () => {
    const run = await onSharedRuntime([
      { agentId: GUARDED, responses: [call("l1", "lookup_order", {}), call("c1", "cancel_order", { order_id: "A-1" }), call("c2", "cancel_order", { order_id: "X-9" }), { content: "done" }] }
    ]);
    expect(run.cancelled).toEqual([{ order_id: "A-1" }]);
    expect(run.report.writeGuardEvaluations).toBe(2);
    expect(run.report.provenanceRefusals).toBe(1);
  });
});

describe("P2-2: a workflow tool node on a runtime composed with the guard", () => {
  async function runNode(args: JsonObject, requiresConfirmation = false) {
    const { lookup, cancel, cancelled } = fixture({ requiresConfirmation });
    const tools = [lookup, cancel];
    const guard = createWriteGuard();
    const runtime = new OmegaRuntime({
      tools: new ToolRegistry().register(lookup).register(cancel),
      trace: new InMemoryTraceSink(),
      middleware: [guard.middleware(GUARDED, tools)]
    });
    const workflow: AgentWorkflow = {
      id: "wg-node", name: "Guarded tool node", entryNodeIds: ["cancel"],
      nodes: [{ id: "cancel", kind: "tool", config: { tool: "cancel_order", arguments: args } }],
      edges: []
    };
    const run = await new AgentWorkflowRunner({ runtime, agents: [] }).run(workflow, { input: "go" });
    return { run, cancelled, report: guard.report() };
  }

  it("refuses the guarded write: a workflow node has no conversation, so no id counts as looked up", async () => {
    const { run, cancelled, report } = await runNode({ order_id: "X-9" });
    expect(cancelled).toEqual([]);
    expect(run.status).toBe("failed");
    expect(report.writeGuardEvaluations).toBe(1);
    expect(report.provenanceRefusals).toBe(1);
    expect(report.events).toEqual([{ tool: "cancel_order", arg: "order_id", reason: "id_not_from_lookup" }]);
  });

  it("refuses a write that requires confirmation and names no id: a workflow node has no confirmation to show", async () => {
    const { run, cancelled, report } = await runNode({}, true);
    expect(cancelled).toEqual([]);
    expect(run.status).toBe("failed");
    expect(report.confirmRefusals).toBe(1);
  });
});

describe("P2-3: a step whose tool is outside the guard's tool list is checked by the tool's own metadata", () => {
  const profile = leanProfile({ maxTurns: 4, writeGuard: true });

  /** A composite over its own registry that holds the mutating cancel_order; the guard's tool list has only the composite. */
  function privateComposite() {
    const { lookup, cancel, cancelled } = fixture();
    const privateRegistry = new ToolRegistry().register(lookup).register(cancel);
    const composite = createComposedToolFromProposal({
      protocol: OMEGA_TOOL_COMPOSITION_PROTOCOL, status: "proposed",
      taskNeed: { description: "cancel", requiredCapabilityTags: ["cancel"] },
      composedName: "cancel_via_composite", composedDescription: "composite of cancel_order",
      componentToolIds: ["cancel_order"],
      dataflow: [{ stepIndex: 0, sourceToolId: "cancel_order", sourceOutputKey: "cancelled", satisfiedCapability: "cancel" }],
      implementationRef: "ref", verified: false, trusted: false,
      requiredVerificationSteps: ["sandbox_execution", "skill_artifact_verification"]
    }, privateRegistry);
    return { composite, cancelled };
  }

  async function runComposite(responses: readonly ModelResponse[]) {
    const { composite, cancelled } = privateComposite();
    const workdir = mkdtempSync(join(tmpdir(), "write-guard-scope-"));
    const provider = scripted(responses);
    try {
      const result = await createHarnessAgent({ profile, provider, env: {}, extraTools: [composite], sandboxKind: "local" })
        .runTask({ taskId: "wg-scope", goal: "Cancel my order X-9.", workdir, allowedTools: [composite.name] });
      return { result, cancelled };
    } finally { rmSync(workdir, { recursive: true, force: true }); }
  }

  it("a composite injected through extraTools does not run its mutating step with an id no lookup returned", async () => {
    const { result, cancelled } = await runComposite([call("k1", "cancel_via_composite", { order_id: "X-9" }), { content: "done" }]);
    expect(cancelled).toEqual([]);
    expect(result.writeGuard?.writeGuardEvaluations ?? 0).toBeGreaterThanOrEqual(1);
    expect(result.writeGuard?.provenanceRefusals ?? 0).toBeGreaterThanOrEqual(1);
    expect(result.writeGuard?.events).toContainEqual({ tool: "cancel_order", arg: "order_id", reason: "id_not_from_lookup" });
  });
});

describe("P2-3: the metadata the guard reads for one execution", () => {
  const ok = (name: string) => async () => ({ id: "x", name, ok: true, content: { done: true } as JsonValue });
  const contextFor = (agentId: string, tool?: ToolDefinition) => ({ agent: { id: agentId }, ...(tool !== undefined ? { tool } : {}) }) as never;
  const read = { name: "read_order", description: "Read.", inputSchema: SCHEMA, mutating: false, execute: () => ({}) } as ToolDefinition;

  it("a read outside the tool list, known from the definition core runs, gets the repeated-read breaker", async () => {
    const guard = createWriteGuard();
    const middleware = guard.middleware(GUARDED, []);
    const results = [];
    for (let i = 0; i < 3; i += 1) {
      results.push(await middleware.wrapToolExecution!({ id: `r${i}`, name: "read_order", arguments: { order_id: "A-1" } }, ok("read_order"), contextFor(GUARDED, read)));
    }
    expect(results.map((result) => result.ok)).toEqual([true, true, false]);
    expect(guard.report().repeatedReadBreaks).toBe(1);
  });

  it("when the listed tool and the one core runs differ, either one marking it mutating makes it a checked write with both idParams", async () => {
    const guard = createWriteGuard();
    const listed = { name: "cancel_order", description: "Cancel.", inputSchema: SCHEMA, mutating: false, idParams: ["order_id"], execute: () => ({}) } as ToolDefinition;
    const running = { name: "cancel_order", description: "Cancel.", inputSchema: SCHEMA, mutating: true, idParams: ["reason_id"], requiresConfirmation: false, execute: () => ({}) } as ToolDefinition;
    const middleware = guard.middleware(GUARDED, [listed]);
    let ran = 0;
    const result = await middleware.wrapToolExecution!({ id: "c1", name: "cancel_order", arguments: { order_id: "A-1", reason_id: "R-1" } },
      async () => { ran += 1; return { id: "c1", name: "cancel_order", ok: true, content: null }; }, contextFor(GUARDED, running));
    expect(ran).toBe(0);
    expect(result.ok).toBe(false);
    expect(guard.report().events).toEqual([
      { tool: "cancel_order", arg: "reason_id", reason: "id_not_from_lookup" },
      { tool: "cancel_order", arg: "order_id", reason: "id_not_from_lookup" }
    ]);
  });

  it("a confirmation opt-out applies only when no definition of the execution asks for confirmation", async () => {
    const guard = createWriteGuard();
    const listed = { name: "close_ticket", description: "Close.", inputSchema: SCHEMA, mutating: true, requiresConfirmation: false, execute: () => ({}) } as ToolDefinition;
    const running = { ...listed, requiresConfirmation: true } as ToolDefinition;
    const middleware = guard.middleware(GUARDED, [listed]);
    const result = await middleware.wrapToolExecution!({ id: "t1", name: "close_ticket", arguments: {} }, ok("close_ticket"), contextFor(GUARDED, running));
    expect(result.ok).toBe(false);
    expect(guard.report().confirmRefusals).toBe(1);
  });

  it("a listed opt-out does not lift the confirmation rule of a running definition that keeps the default", async () => {
    const guard = createWriteGuard();
    const listed = { name: "close_ticket", description: "Close.", inputSchema: SCHEMA, mutating: true, requiresConfirmation: false, execute: () => ({}) } as ToolDefinition;
    const running = { name: "close_ticket", description: "Close.", inputSchema: SCHEMA, mutating: true, execute: () => ({}) } as ToolDefinition;
    const middleware = guard.middleware(GUARDED, [listed]);
    const result = await middleware.wrapToolExecution!({ id: "t2", name: "close_ticket", arguments: {} }, ok("close_ticket"), contextFor(GUARDED, running));
    expect(result.ok).toBe(false);
    expect(guard.report().confirmRefusals).toBe(1);
  });

  it("a name neither in the tool list nor held by core passes through to core, which refuses it as an unknown tool", async () => {
    const guard = createWriteGuard();
    const middleware = guard.middleware(GUARDED, []);
    let ran = 0;
    await middleware.wrapToolExecution!({ id: "u1", name: "unknown_tool", arguments: {} },
      async () => { ran += 1; return { id: "u1", name: "unknown_tool", ok: false, content: null, error: "Unknown tool" }; }, contextFor(GUARDED));
    expect(ran).toBe(1);
    expect(guard.report().writeGuardEvaluations).toBe(0);
  });
});
