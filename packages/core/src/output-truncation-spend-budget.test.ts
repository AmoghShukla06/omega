import { describe, expect, it } from "vitest";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { createSpendBudgetedModelProvider, createSpendBudgetLedger } from "./spend-budget.js";
import { defineTool, ToolRegistry } from "./tools.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

const agent: AgentSpec = {
  id: "capped-agent",
  name: "Capped Agent",
  instructions: "Answer concisely.",
  model: "capped-provider",
  tools: ["lookup"],
  sandbox: { mode: "none" },
};

function makeTools(): ToolRegistry {
  return new ToolRegistry().register(
    defineTool({
      name: "lookup",
      description: "Look up a fixture value.",
      inputSchema: { type: "object", properties: {} },
      execute: () => "ok",
    }),
  );
}

function makeProvider(respond: (request: ModelRequest, call: number) => ModelResponse): {
  readonly provider: ModelProvider;
  readonly requests: ModelRequest[];
} {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: agent.model,
    supports: ["text"],
    billing: "paid",
    honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 10 },
    async generate(request) {
      requests.push(request);
      return respond(request, requests.length);
    },
  };
  return { provider, requests };
}

describe("output truncation recovery respects hard spend budgets and byte caps", () => {
  it("skips recovery when a provider-bound spend ledger is exhausted on the truncated turn", async () => {
    const { provider, requests } = makeProvider((request) => ({
      content: "partial answer",
      raw: { finish_reason: "length" },
      usage: {
        inputTokens: 10,
        outputTokens: request.maxOutputTokens ?? 20,
        totalTokens: 10 + (request.maxOutputTokens ?? 20),
      },
    }));
    const ledger = createSpendBudgetLedger({
      policy: {
        maxRunTokens: 30,
        priceTable: { [agent.model]: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } },
      },
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        createSpendBudgetedModelProvider(provider, ledger),
      ),
      tools: makeTools(),
      maxTurns: 4,
      streaming: "off",
    });

    const output = await runtime.run(agent, { input: "Explain" });
    expect(requests).toHaveLength(1);
    expect(output.content).toBe("partial answer");
    expect(output.outputTruncation).toEqual({
      reason: "output_limit",
      providerStopReason: "length",
    });
  });

  it("skips recovery when remaining tokens cannot fit the continuation input plus one output token", async () => {
    const { provider, requests } = makeProvider(() => ({
      content: "partial answer",
      raw: { finish_reason: "length" },
      usage: { inputTokens: 10, outputTokens: 15, totalTokens: 25 },
    }));
    const ledger = createSpendBudgetLedger({
      policy: {
        maxRunTokens: 35,
        priceTable: { [agent.model]: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } },
      },
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        createSpendBudgetedModelProvider(provider, ledger),
      ),
      tools: makeTools(),
      maxTurns: 4,
      streaming: "off",
    });

    const output = await runtime.run(agent, { input: "Explain" });
    expect(requests).toHaveLength(1);
    expect(output.content).toBe("partial answer");
    expect(output.outputTruncation).toEqual({
      reason: "output_limit",
      providerStopReason: "length",
    });
  });

  it("still recovers when the provider-bound spend ledger can admit the continuation call", async () => {
    const { provider, requests } = makeProvider((_request, call) =>
      call === 1
        ? {
            content: "partial answer",
            raw: { finish_reason: "length" },
            usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          }
        : {
            content: "complete answer",
            raw: { finish_reason: "stop" },
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          },
    );
    const ledger = createSpendBudgetLedger({
      policy: {
        maxRunTokens: 200,
        priceTable: { [agent.model]: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } },
      },
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(
        createSpendBudgetedModelProvider(provider, ledger),
      ),
      tools: makeTools(),
      maxTurns: 4,
      streaming: "off",
    });

    const output = await runtime.run(agent, { input: "Explain" });
    expect(requests).toHaveLength(2);
    expect(output.content).toBe("complete answer");
    expect(output.outputTruncation).toBeUndefined();
  });

  it("does not trigger output truncation recovery after a byte-limit cut on a tool-enabled turn", async () => {
    const { provider, requests } = makeProvider(() => ({
      content: "x".repeat(200),
      raw: { finish_reason: "length" },
    }));
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: makeTools(),
      maxTurns: 4,
      streaming: "off",
    });

    const output = await runtime.run(agent, { input: "Explain" }, { outputTruncation: 50 });
    expect(requests).toHaveLength(1);
    expect(output.content).toBe("x".repeat(50));
    expect(output.outputTruncation).toEqual({
      reason: "byte_limit",
      limitBytes: 50,
      keptBytes: 50,
      originalBytes: 200,
      providerStopReason: "length",
    });
  });
});
