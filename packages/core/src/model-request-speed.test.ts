import { describe, expect, it } from "vitest";
import {
  AnthropicMessagesProvider,
  StructuredResponsesProvider,
  createSpendBudgetedModelProvider,
  createSpendBudgetLedger,
  type AgentSpec,
  type ModelRequest,
} from "./index.js";

// `ModelRequest.speed` is the per-request speed tier: Anthropic fast mode (`speed: "fast"`) and OpenAI
// priority processing (`service_tier: "priority"`). These pin the exact request bodies each value produces.

const agent: AgentSpec = {
  id: "a",
  name: "a",
  instructions: "x",
  model: "m",
  sandbox: { mode: "none" },
};
const request = (extra: Partial<ModelRequest> = {}): ModelRequest =>
  ({
    agent,
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    modalities: ["text"],
    ...extra,
  }) as never;

const ANTHROPIC_MESSAGE = {
  id: "msg_1",
  model: "claude-opus-5-5",
  content: [{ type: "text", text: "hello" }],
  usage: { input_tokens: 5, output_tokens: 2 },
};

function anthropic() {
  const bodies: Record<string, any>[] = [];
  const provider = new AnthropicMessagesProvider({
    id: "claude-opus-5-5",
    model: "claude-opus-5-5",
    authMode: "apiKey",
    promptCacheTtl: false,
    contextManagement: false,
    serverTools: {},
    token: () => "fixture-key",
    fetch: (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return Response.json(ANTHROPIC_MESSAGE);
    }) as unknown as typeof fetch,
  });
  return { provider, bodies };
}

const responsesCompleted = (tier?: string) => ({
  id: "resp_1",
  object: "response",
  status: "completed",
  model: "m",
  ...(tier === undefined ? {} : { service_tier: tier }),
  output: [
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }] },
  ],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
});

function responses(baseUrl: string, extra: Record<string, unknown> = {}) {
  const bodies: Record<string, any>[] = [];
  const provider = new StructuredResponsesProvider({
    id: "openai-responses:m",
    model: "m",
    baseUrl,
    apiKey: "k",
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      return Response.json(
        responsesCompleted(typeof body.service_tier === "string" ? body.service_tier : undefined),
      );
    },
    ...extra,
  } as never);
  return { provider, bodies };
}

describe("ModelRequest.speed on Anthropic Messages", () => {
  it("sends top-level speed fast only for a fast request, beside the effort it was given", async () => {
    const { provider, bodies } = anthropic();
    await provider.generate(request({ speed: "fast", reasoningEffort: "max" }));
    await provider.generate(request({ speed: "standard", reasoningEffort: "max" }));
    await provider.generate(request());
    expect(bodies.map((body) => body.speed)).toEqual(["fast", undefined, undefined]);
    expect(bodies[0]!.output_config).toEqual({ effort: "max" });
    expect(bodies[0]!.thinking).toEqual({ type: "adaptive" });
    expect("speed" in bodies[1]!).toBe(false);
  });

  it("refuses a speed value it does not know before sending anything", async () => {
    const { provider, bodies } = anthropic();
    await expect(provider.generate(request({ speed: "turbo" as never }))).rejects.toThrow(
      /speed must be "fast" or "standard"/,
    );
    expect(bodies).toEqual([]);
  });

  it("a hard budget refuses a fast request it cannot price, before sending it, and sends a standard one", async () => {
    const { provider, bodies } = anthropic();
    const priceTable = { "claude-opus-5-5": { inputPerMillionUsd: 4, outputPerMillionUsd: 20 } };
    const budgeted = createSpendBudgetedModelProvider(
      provider,
      createSpendBudgetLedger({ policy: { maxRunTokens: 100_000, priceTable } }),
    );
    await expect(budgeted.generate(request({ speed: "fast" }))).rejects.toThrow(
      /cannot price Anthropic's fast mode/,
    );
    expect(bodies).toEqual([]);
    await budgeted.generate(request({ speed: "standard" }));
    expect(bodies.map((body) => "speed" in body)).toEqual([false]);
  });
});

describe("ModelRequest.speed on OpenAI Responses", () => {
  it("on api.openai.com: fast sends priority, standard sends default, unset keeps the provider default", async () => {
    const { provider, bodies } = responses("https://api.openai.com/v1");
    const fast = await provider.generate(request({ speed: "fast" }));
    const standard = await provider.generate(request({ speed: "standard" }));
    await provider.generate(request());
    expect(bodies.map((body) => body.service_tier)).toEqual(["priority", "default", "priority"]);
    expect(fast.metadata?.serviceTier).toBe("priority");
    expect(standard.metadata?.serviceTier).toBe("default");
  });

  it("on a route with no default tier: fast sends priority, standard and unset send none", async () => {
    const { provider, bodies } = responses("https://chatgpt.com/backend-api/codex");
    const fast = await provider.generate(request({ speed: "fast", reasoningEffort: "xhigh" }));
    await provider.generate(request({ speed: "standard" }));
    await provider.generate(request());
    expect(bodies.map((body) => body.service_tier)).toEqual(["priority", undefined, undefined]);
    expect(bodies[0]!.reasoning).toMatchObject({ effort: "xhigh" });
    expect(fast.metadata?.serviceTier).toBe("priority");
  });

  it("a request's speed wins over the serviceTier option", async () => {
    const { provider, bodies } = responses("https://api.openai.com/v1", { serviceTier: "flex" });
    await provider.generate(request({ speed: "fast" }));
    await provider.generate(request({ speed: "standard" }));
    await provider.generate(request());
    expect(bodies.map((body) => body.service_tier)).toEqual(["priority", "flex", "flex"]);
  });

  it("a hard budget refuses a fast request it cannot price, before sending it", async () => {
    const { provider, bodies } = responses("https://api.openai.com/v1");
    const priceTable = { "openai-responses:m": { inputPerMillionUsd: 1, outputPerMillionUsd: 2 } };
    const budgeted = createSpendBudgetedModelProvider(
      provider,
      createSpendBudgetLedger({ policy: { maxRunTokens: 100_000, priceTable } }),
    );
    await expect(budgeted.generate(request({ speed: "fast" }))).rejects.toThrow(
      /cannot price OpenAI's priority service tier/,
    );
    expect(bodies).toEqual([]);
    // Under the hard budget the provider sends no default tier, so the standard tier needs no field either.
    await budgeted.generate(request({ speed: "standard" }));
    expect(bodies.map((body) => "service_tier" in body)).toEqual([false]);
  });
});
