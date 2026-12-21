import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

describe("any_mutation verifyBeforeFinish explicit classifier & budgetWarning", () => {
  it("unannotated tool is neutral (not forced into mutation), while readOnly:false or destructive:true arms verification", async () => {
    const neutralTool = defineTool({
      name: "lookup_item",
      description: "Lookup",
      inputSchema: { type: "object", properties: {} },
      execute: async () => "found"
    });
    const mutatingTool = defineTool({
      name: "delete_item",
      description: "Delete",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: false },
      execute: async () => "deleted"
    });
    const tools = new ToolRegistry().register(neutralTool).register(mutatingTool);
    const runWithTool = async (toolName: string) => {
      let calls = 0;
      const provider: ModelProvider = {
        id: "script",
        supports: ["text"],
        async generate(_req: ModelRequest): Promise<ModelResponse> {
          calls += 1;
          if (calls === 1) return { content: "", toolCalls: [{ id: "c1", name: toolName, arguments: {} }] };
          return { content: "all done" };
        }
      };
      const agent: AgentSpec = { id: "a", name: "a", instructions: "go", model: "script", tools: [toolName], sandbox: { mode: "none" } };
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools });
      await runtime.run(agent, { input: "go" }, { verifyBeforeFinish: { mode: "any_mutation", maxContinuations: 1 } });
      return calls;
    };

    // Unannotated tool -> neutral -> finishes in 2 model calls (no extra verification nudge turn)
    expect(await runWithTool("lookup_item")).toBe(2);
    // Explicitly mutating/destructive tool -> arms verification -> 3 model calls (1 continuation check turn)
    expect(await runWithTool("delete_item")).toBe(3);
  });

  it("emits [BUDGET] warning for maxModelCalls when tighter than maxTurns and honors budgetWarning: false opt-out", async () => {
    const ping = defineTool({
      name: "ping",
      description: "Ping",
      inputSchema: { type: "object", properties: {} },
      execute: async () => "pong"
    });
    const tools = new ToolRegistry().register(ping);

    const runBudget = async (budgetWarning?: boolean) => {
      const seenMessages: string[] = [];
      let turn = 0;
      const provider: ModelProvider = {
        id: "script",
        supports: ["text"],
        async generate(req: ModelRequest): Promise<ModelResponse> {
          turn += 1;
          for (const m of req.messages) {
            if (typeof m.content === "string" && m.content.includes("[BUDGET]")) seenMessages.push(m.content);
          }
          if (turn <= 4) return { content: "", toolCalls: [{ id: `c${turn}`, name: "ping", arguments: {} }] };
          return { content: "done" };
        }
      };
      const trace = new InMemoryTraceSink();
      const agent: AgentSpec = { id: "a", name: "a", instructions: "go", model: "script", tools: ["ping"], sandbox: { mode: "none" } };
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools,
        trace,
        maxTurns: 10,
        maxModelCalls: 5
      });
      await runtime.run(agent, { input: "go" }, budgetWarning === undefined ? {} : { budgetWarning });
      return { seenMessages, budgetEvents: trace.events.filter((e) => e.kind === "runtime.budget_warning") };
    };

    const withWarning = await runBudget();
    expect(withWarning.seenMessages.some((m) => m.includes("model call"))).toBe(true);
    expect(withWarning.budgetEvents.some((e) => (e.data as { limitSource?: string }).limitSource === "maxModelCalls")).toBe(true);

    const optedOut = await runBudget(false);
    expect(optedOut.seenMessages).toEqual([]);
    expect(optedOut.budgetEvents).toEqual([]);
  });
});
