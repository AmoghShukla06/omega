// The write guard keeps what it has seen (the conversation, the looked-up ids, the last read) per run: one runtime run, or
// one execution of a workflow tool node. A guard a host composes into a long-lived runtime does not carry one run's
// lookups or confirmation into another run of the same agent id, and a workflow tool node does not count any id as looked up.
// The repeated-read breaker counts the model's calls: the toolRetry attempts of one call are that one call.
// Real OmegaRuntime loop, tool registry and workflow runner; only the model is scripted.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentWorkflowRunner, InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry } from "@omega/core";
import type {
  AgentSpec, AgentWorkflow, JsonObject, JsonValue, Message, ModelProvider, ModelRequest, ModelResponse, RuntimeMiddleware, ToolDefinition
} from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";
import { createWriteGuard } from "./write-guard.js";

const NO_ASKING = Object.freeze({ mode: "never", reason: "test fixture" });
const ID_SCHEMA = { type: "object", properties: { order_id: { type: "string" } }, additionalProperties: false } as const;
const EMPTY_SCHEMA = { type: "object", properties: {}, additionalProperties: false } as const;
const AGENT = "support";

const textOf = (message: Message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content);
const call = (id: string, name: string, args: JsonObject): ModelResponse => ({ content: "", toolCalls: [{ id, name, arguments: args }] });
const agentSpec = (model: string, tools: readonly ToolDefinition[]): AgentSpec =>
  ({ id: AGENT, name: AGENT, instructions: "Help.", model, tools: tools.map((tool) => tool.name), sandbox: { mode: "none" } });

function scripted(id: string, responses: readonly ModelResponse[]): ModelProvider & { readonly seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  return {
    id, supports: ["text"], seen,
    async generate(request: ModelRequest) {
      seen.push(request);
      return responses[Math.min(seen.length - 1, responses.length - 1)]!;
    }
  };
}

/** A lookup that returns order X-9, a mutating cancel with an id and no confirmation rule, and a mutating close that keeps it. */
function tools() {
  const cancelled: JsonObject[] = [];
  const closed: number[] = [];
  const lookup: ToolDefinition = {
    name: "lookup_order", description: "Look up the open order.", inputSchema: EMPTY_SCHEMA,
    annotations: { readOnly: true, approval: NO_ASKING },
    execute: (): JsonValue => ({ order_id: "X-9", status: "open" })
  };
  const cancel = {
    name: "cancel_order", description: "Cancel an order.", inputSchema: ID_SCHEMA,
    annotations: { idempotent: true, approval: NO_ASKING },
    mutating: true, idParams: ["order_id"], requiresConfirmation: false,
    execute: (input: JsonObject): JsonValue => {
      const { callId: _callId, ...args } = input;
      cancelled.push(args);
      return { cancelled: args["order_id"] ?? null };
    }
  } as ToolDefinition;
  const close = {
    name: "close_ticket", description: "Close the ticket.", inputSchema: EMPTY_SCHEMA,
    annotations: { idempotent: true, approval: NO_ASKING },
    mutating: true,
    execute: (): JsonValue => { closed.push(1); return { closed: true }; }
  } as ToolDefinition;
  return { lookup, cancel, close, cancelled, closed, list: [lookup, cancel, close] };
}

describe("P2-G: a guard composed into a long-lived runtime keeps its records per run", () => {
  async function twoRuns(second: { readonly sessionId?: string; readonly userId?: string }) {
    const t = tools();
    const guard = createWriteGuard();
    const first = scripted("run-1", [call("l1", "lookup_order", {}), { content: "Order X-9 is open." }]);
    const next = scripted("run-2", [call("c1", "cancel_order", { order_id: "X-9" }), { content: "done" }]);
    const providers = new ProviderRegistry().register(first).register(next);
    const runtime = new OmegaRuntime({
      providers, tools: new ToolRegistry().register(t.lookup).register(t.cancel).register(t.close),
      trace: new InMemoryTraceSink(), middleware: [guard.middleware(AGENT, t.list)]
    });
    await runtime.run(agentSpec("run-1", t.list), { input: "Look up my order.", sessionId: "s-1", userId: "u-1" });
    await runtime.run(agentSpec("run-2", t.list), { input: "Cancel order X-9.", ...second });
    const toolTexts = (next.seen.at(-1)?.messages ?? []).filter((message) => message.role === "tool").map(textOf);
    return { cancelled: t.cancelled, report: guard.report(), toolTexts };
  }

  for (const [label, second] of [
    ["the same session and user", { sessionId: "s-1", userId: "u-1" }],
    ["another session of the same user", { sessionId: "s-2", userId: "u-1" }],
    ["another user", { sessionId: "s-3", userId: "u-2" }]
  ] as const) {
    it(`a second run (${label}) cannot cancel the id the first run looked up`, async () => {
      const run = await twoRuns(second);
      expect(run.report).toMatchObject({ writeGuardEvaluations: 1, provenanceRefusals: 1, confirmRefusals: 0, repeatedReadBreaks: 0 });
      expect(run.cancelled).toEqual([]);
      expect(run.toolTexts.at(-1)).toContain("Refused: order_id was not returned by an earlier lookup");
    });
  }

  it("a run given the earlier turns as history counts the lookups they hold", async () => {
    const t = tools();
    const guard = createWriteGuard();
    const provider = scripted("history", [call("c1", "cancel_order", { order_id: "X-9" }), { content: "done" }]);
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(t.lookup).register(t.cancel).register(t.close),
      trace: new InMemoryTraceSink(), middleware: [guard.middleware(AGENT, t.list)]
    });
    const history: Message[] = [
      { role: "user", content: "Look up my order." },
      { role: "assistant", content: "", toolCalls: [{ id: "l1", name: "lookup_order", arguments: {} }] },
      { role: "tool", content: JSON.stringify({ order_id: "X-9", status: "open" }), toolCallId: "l1", name: "lookup_order" },
      { role: "assistant", content: "Order X-9 is open." }
    ];
    await runtime.run(agentSpec("history", t.list), { input: "Cancel order X-9.", history });
    expect(t.cancelled).toEqual([{ order_id: "X-9" }]);
    expect(guard.report()).toMatchObject({ writeGuardEvaluations: 1, provenanceRefusals: 0 });
  });

  it("a run given the earlier turns as history reads the confirmation from them", async () => {
    const t = tools();
    const guard = createWriteGuard();
    const provider = scripted("confirmed-history", [call("k1", "close_ticket", {}), { content: "closed" }]);
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(t.lookup).register(t.cancel).register(t.close),
      trace: new InMemoryTraceSink(), middleware: [guard.middleware(AGENT, t.list)]
    });
    const history: Message[] = [
      { role: "user", content: "Please close my ticket." },
      { role: "assistant", content: "I will call close_ticket to close it. Shall I?" }
    ];
    await runtime.run(agentSpec("confirmed-history", t.list), { input: "Yes, go ahead.", history });
    expect(guard.report()).toMatchObject({ writeGuardEvaluations: 1, provenanceRefusals: 0, confirmRefusals: 0 });
    expect(t.closed).toEqual([1]);
  });

  it("a run resumed from a pendingToolTurn judges its pending write with no lookups, also after a run that looked the id up", async () => {
    const t = tools();
    const guard = createWriteGuard();
    const first = scripted("before-resume", [call("l1", "lookup_order", {}), { content: "Order X-9 is open." }]);
    const resumed = scripted("resumed", [{ content: "done" }]);
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(first).register(resumed),
      tools: new ToolRegistry().register(t.lookup).register(t.cancel).register(t.close),
      trace: new InMemoryTraceSink(), middleware: [guard.middleware(AGENT, t.list)]
    });
    await runtime.run(agentSpec("before-resume", t.list), { input: "Look up my order.", sessionId: "s-1" });
    const messages: Message[] = [
      { role: "user", content: "Cancel my order." },
      { role: "assistant", content: "", toolCalls: [{ id: "l1", name: "lookup_order", arguments: {} }] },
      { role: "tool", content: JSON.stringify({ order_id: "X-9", status: "open" }), toolCallId: "l1", name: "lookup_order" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "cancel_order", arguments: { order_id: "X-9" } }] }
    ];
    await runtime.run(agentSpec("resumed", t.list), { input: "Cancel my order.", sessionId: "s-1" }, { pendingToolTurn: { index: 1, messages } });
    expect(guard.report()).toMatchObject({ writeGuardEvaluations: 1, provenanceRefusals: 1 });
    expect(t.cancelled).toEqual([]);
  });

  it("a run's write is judged against its own conversation while another run of the same agent id is in flight", async () => {
    const t = tools();
    const guard = createWriteGuard();
    let releaseFirst!: () => void, releaseSecond!: () => void, secondStarted!: () => void;
    const secondAsked = new Promise<void>((resolve) => { secondStarted = resolve; });
    const firstAsked = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const secondDone = new Promise<void>((resolve) => { releaseSecond = resolve; });
    // Run 1 has the user's confirmation of close_ticket in its conversation; run 2 (another user) has none.
    const confirmedRun: ModelProvider = {
      id: "confirmed", supports: ["text"],
      async generate() { releaseFirst(); await secondDone; return { content: "ok" }; }
    };
    let unconfirmedCalls = 0;
    const unconfirmedRun: ModelProvider = {
      id: "unconfirmed", supports: ["text"],
      async generate() {
        unconfirmedCalls += 1;
        if (unconfirmedCalls === 1) { secondStarted(); await firstAsked; return call("k1", "close_ticket", {}); }
        releaseSecond();
        return { content: "done" };
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(confirmedRun).register(unconfirmedRun),
      tools: new ToolRegistry().register(t.lookup).register(t.cancel).register(t.close),
      trace: new InMemoryTraceSink(), middleware: [guard.middleware(AGENT, t.list)]
    });
    // Run 2's model request goes first; run 1's comes while run 2 waits for its reply, so run 1's is the later one.
    const second = runtime.run(agentSpec("unconfirmed", t.list), { input: "Close it.", sessionId: "s-b", userId: "u-b" });
    await secondAsked;
    const first = runtime.run(agentSpec("confirmed", t.list), {
      input: "Yes, go ahead.", sessionId: "s-a", userId: "u-a",
      history: [{ role: "user", content: "Please close my ticket." }, { role: "assistant", content: "I will call close_ticket to close it. Shall I?" }]
    });
    await Promise.all([first, second]);
    expect(guard.report()).toMatchObject({ writeGuardEvaluations: 1, provenanceRefusals: 0, confirmRefusals: 1 });
    expect(t.closed).toEqual([]);
  });
});

describe("P2-F: a workflow tool node has no looked-up ids, also when another workflow used its node id", () => {
  async function twoWorkflows(secondNodeId: string) {
    const t = tools();
    const guard = createWriteGuard();
    const runtime = new OmegaRuntime({
      tools: new ToolRegistry().register(t.lookup).register(t.cancel).register(t.close),
      trace: new InMemoryTraceSink(), middleware: [guard.middleware(AGENT, t.list)]
    });
    const runner = new AgentWorkflowRunner({ runtime, agents: [] });
    const lookupFlow: AgentWorkflow = {
      id: "wf-lookup", name: "Look up", entryNodeIds: ["N"],
      nodes: [{ id: "N", kind: "tool", config: { tool: "lookup_order", arguments: {} } }], edges: []
    };
    const cancelFlow: AgentWorkflow = {
      id: "wf-cancel", name: "Cancel", entryNodeIds: [secondNodeId],
      nodes: [{ id: secondNodeId, kind: "tool", config: { tool: "cancel_order", arguments: { order_id: "X-9" } } }], edges: []
    };
    const looked = await runner.run(lookupFlow, { input: "go" });
    const cancelled = await runner.run(cancelFlow, { input: "go" });
    return { looked, cancelled, cancels: t.cancelled, report: guard.report() };
  }

  it("wf2 reusing node id N cannot cancel the id wf1's node N looked up", async () => {
    const run = await twoWorkflows("N");
    expect(run.looked.status).toBe("succeeded");
    expect(run.report).toMatchObject({ writeGuardEvaluations: 1, provenanceRefusals: 1 });
    expect(run.cancels).toEqual([]);
    expect(run.cancelled.status).toBe("failed");
  });

  it("control: wf2 with another node id is refused too", async () => {
    const run = await twoWorkflows("M");
    expect(run.cancels).toEqual([]);
    expect(run.cancelled.status).toBe("failed");
    expect(run.report).toMatchObject({ writeGuardEvaluations: 1, provenanceRefusals: 1 });
  });
});

describe("P2-C: the repeated-read breaker counts the model's calls, not toolRetry attempts", () => {
  async function flakyRead(responses: readonly ModelResponse[], failures: number, extra: readonly RuntimeMiddleware[] = [], withRetry = true) {
    let runs = 0;
    const read = {
      name: "read_status", description: "Read the status.", inputSchema: EMPTY_SCHEMA,
      annotations: { readOnly: true, idempotent: true, approval: NO_ASKING }, mutating: false,
      execute: (): JsonValue => {
        runs += 1;
        if (runs <= failures) throw new Error(`flaky ${runs}`);
        return { status: "green" };
      }
    } as ToolDefinition;
    const guard = createWriteGuard();
    const provider = scripted("flaky", responses);
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(read),
      trace: new InMemoryTraceSink(), middleware: [...extra, guard.middleware(AGENT, [read])]
    });
    const output = await runtime.run(agentSpec("flaky", [read]), { input: "Status?" },
      withRetry ? { toolRetry: { maxRetries: 3, sleep: async () => undefined, jitter: false } } : {});
    const toolTexts = (provider.seen.at(-1)?.messages ?? []).filter((message) => message.role === "tool").map(textOf);
    return { output, runs: () => runs, report: guard.report(), toolTexts };
  }

  it("a read the model called once, failing twice and retried by toolRetry, runs to its result with no repeated-read note", async () => {
    const run = await flakyRead([call("r1", "read_status", {}), { content: "green" }], 2);
    expect(run.report).toMatchObject({ writeGuardEvaluations: 0, provenanceRefusals: 0, repeatedReadBreaks: 0, events: [] });
    expect(run.runs()).toBe(3);
    expect(run.toolTexts).toHaveLength(1);
    expect(run.toolTexts[0]).not.toContain("repeated");
    expect(run.toolTexts[0]).toContain("green");
  });

  it("three separate model calls of the same read still break on the third, with toolRetry on", async () => {
    const run = await flakyRead([call("r1", "read_status", {}), call("r2", "read_status", {}), call("r3", "read_status", {}), { content: "green" }], 0);
    expect(run.runs()).toBe(2);
    expect(run.report).toMatchObject({ repeatedReadBreaks: 1 });
    expect(run.toolTexts[2]).toContain("Note: this identical read was repeated 3 times in a row");
  });

  const nextTwice: RuntimeMiddleware = { name: "next-twice", async wrapToolCall(_call, next) { await next(); return next(); } };
  const retryOnce: RuntimeMiddleware = {
    name: "retry-once",
    async afterTool(_result, context) { return context.retry === undefined ? undefined : context.retry(); }
  };

  it("a wrapToolCall that calls next twice for one model call of a read is that one call, not a repeat", async () => {
    const run = await flakyRead([call("r1", "read_status", {}), call("r2", "read_status", {}), { content: "green" }], 0, [nextTwice], false);
    expect(run.report).toMatchObject({ repeatedReadBreaks: 0 });
    expect(run.runs()).toBe(4);
  });

  it("an afterTool retry of one model call of a read is that one call, not a repeat", async () => {
    const run = await flakyRead([call("r1", "read_status", {}), call("r2", "read_status", {}), { content: "green" }], 0, [retryOnce], false);
    expect(run.report).toMatchObject({ repeatedReadBreaks: 0 });
    expect(run.runs()).toBe(4);
  });

  it("the third model call of the same read stays unrun when a wrapToolCall calls next again", async () => {
    const run = await flakyRead([call("r1", "read_status", {}), call("r2", "read_status", {}), call("r3", "read_status", {}), { content: "green" }], 0, [nextTwice], false);
    expect(run.runs()).toBe(4);
    expect(run.report).toMatchObject({ repeatedReadBreaks: 2 });
    expect(run.toolTexts[2]).toContain("Note: this identical read was repeated 3 times in a row");
  });
});

describe("createHarnessAgent: a task's repair run acts on what its first run looked up", () => {
  it("the completion check sends the agent back, and the repair run's cancel of the looked-up id runs", async () => {
    const t = tools();
    const workdir = mkdtempSync(join(tmpdir(), "write-guard-run-scope-"));
    const provider: ModelProvider = {
      id: "repair", supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        const sentBack = request.messages.some((message) => message.role === "user" && textOf(message).includes("[TASK-CHECK]"));
        const results = (name: string) => request.messages.filter((message) => message.role === "tool" && message.name === name).length;
        if (!sentBack) return results("lookup_order") === 0 ? call("l1", "lookup_order", {}) : { content: "Order X-9 is open." };
        return results("cancel_order") === 0 ? call("c1", "cancel_order", { order_id: "X-9" }) : { content: "Cancelled X-9." };
      }
    };
    try {
      const result = await createHarnessAgent({ profile: leanProfile({ maxTurns: 4, writeGuard: true }), provider, env: {}, extraTools: t.list, sandboxKind: "local" })
        .runTask({
          taskId: "wg-repair", goal: "Cancel my open order.", workdir, allowedTools: t.list.map((tool) => tool.name),
          completionCheck: () => (t.cancelled.length > 0 ? { passed: true } : { passed: false, reason: "the order is still open" })
        });
      expect(result.taskCheck).toMatchObject({ status: "passed", repairs: 1 });
      expect(t.cancelled).toEqual([{ order_id: "X-9" }]);
      expect(result.writeGuard).toMatchObject({ writeGuardEvaluations: 1, provenanceRefusals: 0, confirmRefusals: 0, repeatedReadBreaks: 0 });
    } finally { rmSync(workdir, { recursive: true, force: true }); }
  });
});

describe("P3 #12: a name in the guard's tools that core does not hold", () => {
  it("is judged by the listed entry: a listed write whose id no lookup returned is refused by the guard, not run", async () => {
    const t = tools();
    const guard = createWriteGuard();
    const middleware = guard.middleware(AGENT, t.list);
    let ran = 0;
    const result = await middleware.wrapToolExecution!({ id: "c1", name: "cancel_order", arguments: { order_id: "X-9" } },
      async () => { ran += 1; return { id: "c1", name: "cancel_order", ok: false, content: null, error: "Unknown tool: cancel_order" }; },
      { agent: { id: AGENT }, state: new Map() } as never);
    expect(ran).toBe(0);
    expect(result.error).toContain("Refused: order_id was not returned by an earlier lookup");
    expect(guard.report()).toMatchObject({ writeGuardEvaluations: 1, provenanceRefusals: 1 });
  });
});
