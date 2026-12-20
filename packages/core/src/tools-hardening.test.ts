import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { ToolRegistry } from "./tools.js";
import { createOmega } from "./framework.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse, ToolDefinition, ToolExecutionContext } from "./types.js";

const ctx = {} as unknown as ToolExecutionContext;
const schema = { type: "object", properties: {}, additionalProperties: false } as const;

function repeatTool(name: string, annotations: ToolDefinition["annotations"]): ToolDefinition {
  return { name, description: "snapshot", inputSchema: schema, annotations, execute: () => ({ ok: true }) };
}

describe("ToolRegistry.register — repeatPolicy on a tool that is not readOnly or declares idempotent: false", () => {
  afterEach(() => vi.restoreAllMocks());

  it("warns once per tool name that the guard is off", () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    new ToolRegistry().register(repeatTool("snap_loose_a", { repeatPolicy: "reuse-until-mutation" }));
    new ToolRegistry().register(repeatTool("snap_loose_a", { repeatPolicy: "reuse-until-mutation" }));
    new ToolRegistry().register(repeatTool("snap_loose_b", { repeatPolicy: "reuse-until-mutation", readOnly: true, idempotent: false }));
    const messages = warn.mock.calls.map((call) => String(call[0]));
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatch(/snap_loose_a.*repeatPolicy.*not readOnly: true or declares idempotent: false/);
    expect(messages[1]).toMatch(/snap_loose_b/);
    expect(warn.mock.calls[0]?.[1]).toMatchObject({ code: "OMEGA_TOOL_REPEAT_POLICY_INACTIVE" });
  });

  it("stays quiet when the guard is active, and for tools without the policy", () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    new ToolRegistry().register(
      repeatTool("snap_tight", { repeatPolicy: "reuse-until-mutation", readOnly: true, idempotent: true })
    );
    new ToolRegistry().register(repeatTool("plain", { readOnly: true }));
    new ToolRegistry().register(repeatTool("snap_ro", { repeatPolicy: "reuse-until-mutation", readOnly: true }));
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("tool execution timeout", () => {
  const hang = (seen: { signal?: AbortSignal }, annotations?: ToolDefinition["annotations"]): ToolDefinition => ({
    name: "hang",
    description: "never settles",
    inputSchema: schema,
    ...(annotations !== undefined ? { annotations } : {}),
    execute: (_input, context) => {
      if (context.signal !== undefined) seen.signal = context.signal;
      return new Promise(() => undefined);
    }
  });

  it("is off by default", async () => {
    const seen: { signal?: AbortSignal } = {};
    const registry = new ToolRegistry().register({ ...hang(seen), execute: () => ({ done: true }) });
    expect(await registry.execute("hang", {}, ctx)).toMatchObject({ ok: true });
  });

  it("fails a call that outlives the registry's toolTimeoutMs and aborts its signal", async () => {
    const seen: { signal?: AbortSignal } = {};
    const registry = new ToolRegistry({ toolTimeoutMs: 30 }).register(hang(seen));
    const result = await registry.execute("hang", { callId: "c1" }, ctx);
    expect(result).toMatchObject({ id: "c1", name: "hang", ok: false, content: null });
    expect(result.error).toBe("Tool hang timed out after 30 ms.");
    expect(result.metadata?.timedOut).toBe(true);
    expect(seen.signal?.aborted).toBe(true);
  });

  it("a per-tool timeoutMs annotation wins over the registry and execution defaults", async () => {
    const seen: { signal?: AbortSignal } = {};
    const registry = new ToolRegistry({ toolTimeoutMs: 60_000 }).register(hang(seen, { timeoutMs: 20 }));
    const result = await registry.execute("hang", {}, ctx, { timeoutMs: 60_000 });
    expect(result.error).toBe("Tool hang timed out after 20 ms.");
  });

  it("refuses a time limit that is not a positive number when the tool or registry is set up", async () => {
    const seen: { signal?: AbortSignal } = {};
    for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new ToolRegistry().register(hang(seen, { timeoutMs }))).toThrow(/timeoutMs/);
      expect(() => new ToolRegistry({ toolTimeoutMs: timeoutMs })).toThrow(/toolTimeoutMs/);
    }
    // A bad per-execution limit still fails the call as a ToolResult instead of throwing out of execute.
    const registry = new ToolRegistry().register(hang(seen));
    const result = await registry.execute("hang", {}, ctx, { timeoutMs: -5 });
    expect(result).toMatchObject({ ok: false });
    expect(result.error).toMatch(/timeoutMs/);
  });

  it("the run's own signal still reaches the tool through the combined signal", async () => {
    const seen: { signal?: AbortSignal } = {};
    const run = new AbortController();
    const registry = new ToolRegistry({ toolTimeoutMs: 60_000 }).register(hang(seen));
    const pending = registry.execute("hang", {}, { ...ctx, signal: run.signal });
    await new Promise((resolve) => setTimeout(resolve, 5));
    run.abort(new Error("stop"));
    expect(seen.signal?.aborted).toBe(true);
    void pending;
  });

  it("the runtime's toolTimeoutMs option bounds every tool call of a run", async () => {
    const seen: { signal?: AbortSignal } = {};
    const scripted: ModelProvider = {
      id: "scripted",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        const answered = request.messages.some((message) => message.role === "tool");
        return answered ? { content: "gave up" } : { content: "", toolCalls: [{ id: "c1", name: "hang", arguments: {} }] };
      }
    };
    const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "scripted", tools: ["hang"] };
    const app = createOmega({
      providers: [scripted],
      memory: new InMemoryMemoryStore(),
      tools: [hang(seen)],
      agents: [agent],
      defaultAgent: "a",
      toolTimeoutMs: 25
    });
    const out = await app.runtime.run(agent, { input: "go" });
    expect(out.content).toBe("gave up");
    expect(out.toolResults[0]).toMatchObject({ name: "hang", ok: false, error: "Tool hang timed out after 25 ms. Limit: chat.toolTimeoutMs." });
  });
});
