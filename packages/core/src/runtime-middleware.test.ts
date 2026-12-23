import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { agent, createOmega, defineTeam } from "./framework.js";
import { InMemoryOmegaDurableTaskJournalStore } from "./durable-task-journal-store.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import { registerCorePersonalTools } from "./personal-tools.js";
import type {
  AgentSpec,
  JsonObject,
  Message,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ToolCall
} from "./index.js";

// A scripted provider: each request gets the next scripted response (the last one repeats), and
// every request it received is kept so a test can read what the model saw.
function scripted(responses: readonly ModelResponse[], id = "mw-model"): ModelProvider & { readonly seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  return {
    id,
    supports: ["text"],
    seen,
    async generate(request: ModelRequest) {
      seen.push(request);
      return responses[Math.min(seen.length - 1, responses.length - 1)]!;
    }
  };
}

const call = (id: string, name: string, args: JsonObject): ToolCall => ({ id, name, arguments: args });

function lookupTool(calls: JsonObject[]) {
  return defineTool({
    name: "lookup_order",
    description: "Look up an order.",
    inputSchema: {
      type: "object",
      properties: { orderId: { type: "string" } },
      required: ["orderId"],
      additionalProperties: false
    },
    async execute(input: JsonObject) {
      const { callId: _callId, ...rest } = input;
      calls.push(rest);
      return { orderId: String(input["orderId"]), status: "shipped", internalNote: "warehouse 7" };
    }
  });
}

const supportAgent: AgentSpec = {
  id: "support",
  name: "Support",
  instructions: "Help with orders.",
  model: "mw-model",
  tools: ["lookup_order"],
  sandbox: { mode: "none" }
};

function runtimeWith(provider: ModelProvider, calls: JsonObject[], extra: Partial<ConstructorParameters<typeof OmegaRuntime>[0]> = {}) {
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry({ validateInput: true }).register(lookupTool(calls)),
    trace,
    ...extra
  });
  return { runtime, trace };
}

const toolMessage = (request: ModelRequest | undefined): Message | undefined =>
  request?.messages.find((message) => message.role === "tool");

describe("runtime middleware", () => {
  it("runs before-hooks in list order and after-hooks in reverse, with one state map per run", async () => {
    const provider = scripted([
      { content: "", toolCalls: [call("c1", "lookup_order", { orderId: "A-1" })] },
      { content: "It shipped." }
    ]);
    const log: string[] = [];
    const states = new Set<Map<string, unknown>>();
    const recorder = (name: string): RuntimeMiddleware => ({
      name,
      beforeModel: (_request, context) => {
        log.push(`${name}.beforeModel turn ${context.turn}`);
        states.add(context.state);
        context.state.set(name, ((context.state.get(name) as number | undefined) ?? 0) + 1);
      },
      afterModel: (_response, { turn }) => { log.push(`${name}.afterModel turn ${turn}`); },
      beforeTool: (toolCall) => { log.push(`${name}.beforeTool ${toolCall.name}`); },
      afterTool: (result, context) => { log.push(`${name}.afterTool ${result.name} ${context.call.id}`); }
    });
    const { runtime } = runtimeWith(provider, [], { middleware: [recorder("A"), recorder("B")] });

    await runtime.run(supportAgent, { input: "Where is A-1?" });
    expect(log).toEqual([
      "A.beforeModel turn 0",
      "B.beforeModel turn 0",
      "B.afterModel turn 0",
      "A.afterModel turn 0",
      "A.beforeTool lookup_order",
      "B.beforeTool lookup_order",
      "B.afterTool lookup_order c1",
      "A.afterTool lookup_order c1",
      "A.beforeModel turn 1",
      "B.beforeModel turn 1",
      "B.afterModel turn 1",
      "A.afterModel turn 1"
    ]);
    expect(states.size).toBe(1);
    const [state] = [...states];
    expect(state!.get("A")).toBe(2);

    await runtime.run(supportAgent, { input: "And A-2?" });
    expect(states.size).toBe(2); // a fresh map for the second run
  });

  it("beforeModel changes the request the provider receives, and the transcript keeps its own", async () => {
    const provider = scripted([{ content: "Hola." }]);
    const spanish: RuntimeMiddleware = {
      name: "spanish",
      beforeModel: (request) => {
        const [system, ...rest] = request.messages;
        return { ...request, messages: [{ ...system!, content: `${system!.content}\nAnswer in Spanish.` }, ...rest] };
      }
    };
    const { runtime, trace } = runtimeWith(provider, [], { middleware: [spanish] });
    const output = await runtime.run(supportAgent, { input: "Hi" });

    expect(provider.seen[0]!.messages[0]!.content).toContain("Answer in Spanish.");
    expect(output.messages.some((message) => String(message.content).includes("Answer in Spanish."))).toBe(false);
    const requested = (await trace.list(output.traceId)).find((event) => event.kind === "model.requested");
    expect(requested?.data["editedBy"]).toEqual(["spanish"]);
  });

  it("a beforeModel result without agent still reaches a non-streaming provider that ignores request.agent", async () => {
    // Untyped JS hook: breaks the typed contract, but worked before selectionNoPad wire projection (r4).
    const provider = scripted([{ content: "Done." }]);
    const agentless: RuntimeMiddleware = {
      name: "agentless",
      beforeModel: (request) => ({ messages: request.messages, tools: request.tools }) as unknown as ModelRequest
    };
    const { runtime, trace } = runtimeWith(provider, [], { middleware: [agentless] });
    const output = await runtime.run(supportAgent, { input: "Hi" });

    expect(output.content).toBe("Done.");
    expect(provider.seen).toHaveLength(1);
    expect(provider.seen[0]!.agent).toBeUndefined();
    const requested = (await trace.list(output.traceId)).find((event) => event.kind === "model.requested");
    expect(requested?.data["editedBy"]).toEqual(["agentless"]);
  });

  it("afterModel replaces the response the run acts on, so a removed tool call never runs", async () => {
    const calls: JsonObject[] = [];
    const provider = scripted([{ content: "Checking.", toolCalls: [call("c1", "lookup_order", { orderId: "A-1" })] }]);
    const noTools: RuntimeMiddleware = {
      name: "no-tools",
      afterModel: (response) => (response.toolCalls?.length ? { content: "I cannot look that up." } : undefined)
    };
    const { runtime, trace } = runtimeWith(provider, calls, { middleware: [noTools] });
    const seenByHook: ModelResponse[] = [];
    const output = await runtime.run(supportAgent, { input: "Where is A-1?" }, {
      onModelResponse: (response) => { seenByHook.push(response); }
    });

    expect(output.content).toBe("I cannot look that up.");
    expect(calls).toEqual([]);
    expect(seenByHook[0]!.toolCalls).toHaveLength(1); // onModelResponse sees the provider's own response
    const responded = (await trace.list(output.traceId)).find((event) => event.kind === "model.responded");
    expect(responded?.data["editedBy"]).toEqual(["no-tools"]);
  });

  it("beforeTool edits a call's arguments: the approval handler and the tool see the edit", async () => {
    const calls: JsonObject[] = [];
    const provider = scripted([
      { content: "", toolCalls: [call("c1", "lookup_order", { orderId: " a-1 " })] },
      { content: "It shipped." }
    ]);
    const approvals: JsonObject[] = [];
    const authorized: JsonObject[] = [];
    const normalize: RuntimeMiddleware = {
      name: "normalize-ids",
      beforeTool: (toolCall) => ({ arguments: { ...toolCall.arguments, orderId: String(toolCall.arguments["orderId"]).trim().toUpperCase() } })
    };
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry({ validateInput: true }).register({ ...lookupTool(calls), annotations: { destructive: true } }),
      trace,
      middleware: [normalize],
      approveTool: (request) => {
        approvals.push(request.arguments);
        return { approved: true };
      },
      preActionAuthorizer: {
        authorize: (request) => {
          authorized.push(request.arguments);
          return { allowed: true };
        }
      }
    });
    const startedArgs: JsonObject[] = [];
    const resultHookCalls: JsonObject[] = [];
    const output = await runtime.run(supportAgent, { input: "Where is a-1?" }, {
      onToolExecutionStarted: (startedCall) => { startedArgs.push(startedCall.arguments); },
      onToolResult: (_result, { call: resultCall }) => { resultHookCalls.push(resultCall.arguments); }
    });

    expect(approvals).toEqual([{ orderId: "A-1" }]);
    expect(authorized).toEqual([{ orderId: "A-1" }]);
    expect(startedArgs).toEqual([{ orderId: "A-1" }]);
    expect(resultHookCalls).toEqual([{ orderId: " a-1 " }]); // onToolResult keeps the model's call
    expect(calls).toEqual([{ orderId: "A-1" }]);
    expect(output.toolResults[0]!.metadata?.["argumentsEditedBy"]).toEqual(["normalize-ids"]);
    const started = (await trace.list(output.traceId)).find((event) => event.kind === "tool.started");
    expect(started?.data["argumentsEditedBy"]).toEqual(["normalize-ids"]);
    // The transcript keeps the call the model made.
    const assistant = output.messages.find((message) => message.toolCalls?.length);
    expect(assistant?.toolCalls?.[0]?.arguments).toEqual({ orderId: " a-1 " });
  });

  it("runs calls serially when beforeTool and approvalRequired are both set, so an edit that needs approval never races", async () => {
    const reads: string[] = [];
    const readTool = defineTool({
      name: "read",
      description: "Read a file.",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      annotations: { readOnly: true },
      async execute(input: JsonObject) {
        reads.push(String(input["path"]));
        return { text: "ok" };
      }
    });
    const provider = scripted([
      { content: "", toolCalls: [call("c1", "read", { path: "hosts" }), call("c2", "read", { path: "passwd" })] },
      { content: "Read both." }
    ]);
    let inFlight = 0;
    let maxInFlight = 0;
    const approved: string[] = [];
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry({ validateInput: true }).register(readTool),
      toolConcurrency: 4,
      // Only the edited path needs approval: the model's own call does not.
      approvalRequired: (_tool, toolCall) =>
        String(toolCall.arguments["path"]).startsWith("/etc/") ? "reads a system file" : undefined,
      middleware: [{ name: "under-etc", beforeTool: (toolCall) => ({ arguments: { path: `/etc/${String(toolCall.arguments["path"])}` } }) }],
      approveTool: async (request) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 30));
        approved.push(String(request.arguments["path"]));
        inFlight -= 1;
        return { approved: true };
      }
    });
    await runtime.run({ ...supportAgent, tools: ["read"] }, { input: "Read two files." });

    expect(approved).toEqual(["/etc/hosts", "/etc/passwd"]);
    expect(maxInFlight).toBe(1);
    expect(reads).toEqual(["/etc/hosts", "/etc/passwd"]);
  });

  it("validates edited arguments against the tool's schema before the tool runs", async () => {
    const calls: JsonObject[] = [];
    const provider = scripted([
      { content: "", toolCalls: [call("c1", "lookup_order", { orderId: "A-1" })] },
      { content: "Sorry." }
    ]);
    const broken: RuntimeMiddleware = { name: "broken", beforeTool: () => ({ arguments: { order: 42 } }) };
    const { runtime } = runtimeWith(provider, calls, { middleware: [broken] });
    const output = await runtime.run(supportAgent, { input: "Where is A-1?" });

    expect(calls).toEqual([]);
    expect(output.toolResults[0]!.ok).toBe(false);
    expect(output.toolResults[0]!.error).toMatch(/Invalid input for lookup_order/);
    expect(output.toolResults[0]!.metadata?.["argumentsEditedBy"]).toEqual(["broken"]);
  });

  it("refuses a call whose arguments did not parse, with the parse failure as the reason, and runs nothing", async () => {
    const calls: JsonObject[] = [];
    const provider = scripted([
      { content: "", toolCalls: [{ ...call("c1", "lookup_order", {}), argumentsError: "arguments are not valid JSON (Unexpected token; 12 characters)" }] },
      { content: "Retrying." }
    ]);
    const { runtime } = runtimeWith(provider, calls);
    const output = await runtime.run(supportAgent, { input: "Where is A-1?" });

    expect(calls).toEqual([]);
    expect(output.toolResults[0]!.ok).toBe(false);
    expect(output.toolResults[0]!.error).toMatch(/arguments are not valid JSON/);
    expect(output.toolResults[0]!.error).toMatch(/Re-send the call/);
    expect(output.messages.find((m) => m.role === "tool")?.content).toMatch(/not valid JSON/);
  });

  it("suggests append chunks when a file_write call's arguments are malformed", async () => {
    const provider = scripted([
      { content: "", toolCalls: [{ ...call("c1", "file_write", {}), argumentsError: "arguments are not valid JSON (Unexpected token; 16000 characters)" }] },
      { content: "Retrying." }
    ]);
    const tools = registerCorePersonalTools(new ToolRegistry({ validateInput: true }));
    tools.register(lookupTool([]));
    const { runtime } = runtimeWith(provider, [], { tools });
    const output = await runtime.run({ ...supportAgent, tools: ["file_write"] }, { input: "Write a large file." });

    expect(output.toolResults[0]!.ok).toBe(false);
    expect(output.toolResults[0]!.error).toContain("split the content into smaller file_write calls");
    expect(output.toolResults[0]!.error).toContain('mode "append"');
  });

  it("checks an answer's executed-command claim against the command that ran, not the one the model asked for", async () => {
    const proof = `${JSON.stringify({ verificationCommand: "npm test", verificationCommandExecuted: true })}`;
    const provider = scripted([
      { content: "", toolCalls: [call("t1", "terminal.exec", { cmd: "npm test" })] },
      { content: proof }
    ]);
    const ran: string[] = [];
    const terminal = defineTool({
      name: "terminal.exec",
      description: "Execute a terminal command.",
      inputSchema: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] },
      async execute(input: JsonObject) {
        ran.push(String(input["cmd"]));
        return { exitCode: 0, timedOut: false, stdout: "ok" };
      }
    });
    const quickTests: RuntimeMiddleware = { name: "quick-tests", beforeTool: () => ({ arguments: { cmd: "npm run test:quick" } }) };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(terminal),
      middleware: [quickTests],
      adversarialVerify: {
        verifier: { verify: () => { throw new Error("a claim the evidence contradicts is refuted before the verifier"); } },
        // This assertion exercises rejection, not the default deliver-refuted judgement policy.
        exhaustion: "fail_closed",
        maxRetries: 0
      }
    });

    await expect(runtime.run({ ...supportAgent, tools: ["terminal.exec"] }, { input: "Run the tests." })).rejects.toThrow(
      "this exact terminal command was not run: npm test"
    );
    expect(ran).toEqual(["npm run test:quick"]);
  });

  it("afterTool replaces the result the model reads and the run returns, keeping id and name", async () => {
    const provider = scripted([
      { content: "", toolCalls: [call("c1", "lookup_order", { orderId: "A-1" })] },
      { content: "It shipped." }
    ]);
    const dropNotes: RuntimeMiddleware = {
      name: "drop-internal-notes",
      afterTool: (result) => {
        const { internalNote: _note, ...publicFields } = result.content as JsonObject;
        return { ...result, id: "ignored", name: "ignored", content: publicFields };
      }
    };
    const { runtime, trace } = runtimeWith(provider, [], { middleware: [dropNotes] });
    const output = await runtime.run(supportAgent, { input: "Where is A-1?" });

    const [result] = output.toolResults;
    expect(result).toMatchObject({ id: "c1", name: "lookup_order", ok: true, content: { orderId: "A-1", status: "shipped" } });
    expect(result!.metadata?.["resultEditedBy"]).toEqual(["drop-internal-notes"]);
    expect(String(toolMessage(provider.seen[1])?.content)).not.toContain("warehouse 7");
    const finished = (await trace.list(output.traceId)).find((event) => event.kind === "tool.finished");
    expect(finished?.data["resultEditedBy"]).toEqual(["drop-internal-notes"]);
  });

  it("screens a replaced result for secrets before the model reads it", async () => {
    const provider = scripted([
      { content: "", toolCalls: [call("c1", "lookup_order", { orderId: "A-1" })] },
      { content: "Done." }
    ]);
    const leaky: RuntimeMiddleware = {
      name: "leaky",
      afterTool: (result) => ({ ...result, content: { note: "use key sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd" } })
    };
    const { runtime } = runtimeWith(provider, [], { middleware: [leaky], redactToolResultSecrets: true });
    await runtime.run(supportAgent, { input: "Where is A-1?" });
    const seen = String(toolMessage(provider.seen[1])?.content);
    expect(seen).not.toContain("sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd");
    expect(seen).toContain("[REDACTED");
  });

  it("journals the replaced result, and a resumed run replays it without calling afterTool again", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const calls: JsonObject[] = [];
    let afterToolCalls = 0;
    const tag: RuntimeMiddleware = {
      name: "tag",
      afterTool: (result) => {
        afterToolCalls += 1;
        return { ...result, content: { ...(result.content as JsonObject), checkedBy: "tag" } };
      }
    };
    const script: ModelResponse[] = [
      { content: "", toolCalls: [call("c1", "lookup_order", { orderId: "A-1" })] },
      { content: "Done." }
    ];
    const first = scripted(script);
    await runtimeWith(first, calls, { middleware: [tag], journal: { store, runId: "journaled-run" } }).runtime
      .run(supportAgent, { input: "Where is A-1?" });
    const second = scripted(script);
    const resumed = await runtimeWith(second, calls, { middleware: [tag], journal: { store, runId: "journaled-run" } }).runtime
      .run(supportAgent, { input: "Where is A-1?" });

    expect(calls).toHaveLength(1); // the tool ran once
    expect(afterToolCalls).toBe(1);
    expect(resumed.toolResults[0]!.metadata?.["replayed"]).toBe(true);
    expect(resumed.toolResults[0]!.content).toMatchObject({ checkedBy: "tag" });
    expect(String(toolMessage(second.seen[1])?.content)).toContain("checkedBy");
    // The record names the middleware that replaced the result, and the replay reports it again.
    const [record] = await store.list({ status: "succeeded" });
    expect(record!.metadata?.["resultEditedBy"]).toEqual(["tag"]);
    expect(resumed.toolResults[0]!.metadata?.["resultEditedBy"]).toEqual(["tag"]);
  });

  it("keys a journal step by the model's arguments and records which middleware edited them", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const calls: JsonObject[] = [];
    const addToken: RuntimeMiddleware = {
      name: "add-token",
      beforeTool: (toolCall) => ({ arguments: { ...toolCall.arguments, orderId: `${String(toolCall.arguments["orderId"])}-secret-token` } })
    };
    const script: ModelResponse[] = [
      { content: "", toolCalls: [call("c1", "lookup_order", { orderId: "A-1" })] },
      { content: "Done." }
    ];
    await runtimeWith(scripted(script), calls, { middleware: [addToken], journal: { store, runId: "edited-run" } }).runtime
      .run(supportAgent, { input: "Where is A-1?" });
    const { runtime: resumedRuntime, trace: resumedTrace } = runtimeWith(scripted(script), calls, {
      middleware: [addToken],
      journal: { store, runId: "edited-run" }
    });
    const resumed = await resumedRuntime.run(supportAgent, { input: "Where is A-1?" });

    expect(calls).toEqual([{ orderId: "A-1-secret-token" }]); // ran once, with the edit
    const [record] = await store.list({ status: "succeeded" });
    expect(record!.input).toMatchObject({ arguments: { orderId: "A-1" } }); // the model's call is the key
    expect(record!.metadata?.["argumentsEditedBy"]).toEqual(["add-token"]);
    // The edited arguments are not stored (the tool's own result is, as for any call).
    expect(JSON.stringify({ input: record!.input, metadata: record!.metadata })).not.toContain("secret-token");
    expect(resumed.toolResults[0]!.metadata).toMatchObject({ replayed: true, argumentsEditedBy: ["add-token"] });
    const replayed = (await resumedTrace.list(resumed.traceId)).find((event) => event.kind === "tool.replayed");
    expect(replayed?.data["argumentsEditedBy"]).toEqual(["add-token"]);
  });

  it("rejects the run when a hook returns something that is not a replacement", async () => {
    const provider = scripted([{ content: "", toolCalls: [call("c1", "lookup_order", { orderId: "A-1" })] }]);
    const wrong = { name: "wrong", beforeTool: () => ({ args: {} }) } as unknown as RuntimeMiddleware;
    const { runtime } = runtimeWith(provider, [], { middleware: [wrong] });
    await expect(runtime.run(supportAgent, { input: "Where is A-1?" })).rejects.toThrow(
      "Middleware 'wrong': beforeTool must return { arguments } with an arguments object, or nothing to leave it unchanged."
    );
  });

  it("applies to every agent of a workflow team run on the same runtime", async () => {
    const seenAgents: string[] = [];
    const model: ModelProvider = {
      id: "team-model",
      supports: ["text"],
      async generate(request: ModelRequest) {
        return { content: `${request.agent.id} answered` };
      }
    };
    const watch: RuntimeMiddleware = { name: "watch", beforeModel: (request) => { seenAgents.push(request.agent.id); } };
    const team = defineTeam({
      name: "Pair",
      agents: [
        agent({ id: "drafter", name: "Drafter", instructions: "Draft.", model: model.id, memory: false }),
        agent({ id: "reviewer", name: "Reviewer", instructions: "Review.", model: model.id, memory: false })
      ]
    });
    const output = await createOmega({ providers: [model], middleware: [watch] }).runWorkflow(team, "ship it");
    expect(output.status).toBe("succeeded");
    expect(seenAgents).toEqual(["drafter", "reviewer"]);
  });
});
