import { describe, expect, it } from "vitest";
import {
  createProviderFromModel,
  createRetryingModelProvider,
  type ModelProvider,
  type ModelRequest,
  modelRequestServiceTier,
  OpenAIResponsesAdaptiveProvider,
} from "./index.js";

const request: ModelRequest = {
  agent: { id: "chat", name: "Chat", model: "gpt-5.4", instructions: "Answer." },
  messages: [{ role: "user", content: "hello" }],
  tools: [],
  modalities: ["text"],
};

/** Answers every request and keeps the `service_tier` each one named. */
function recorder() {
  const asked: unknown[] = [];
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    asked.push((JSON.parse(String(init?.body)) as { service_tier?: unknown }).service_tier);
    const text = { type: "output_text", text: "ok", annotations: [] };
    const message = { id: "m", type: "message", status: "completed", role: "assistant" };
    return Response.json({
      id: "r",
      object: "response",
      status: "completed",
      model: "gpt-5.4",
      output: [{ ...message, content: [text] }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });
  };
  return { asked, fetch };
}

const openai = (fetch: typeof globalThis.fetch, env: Record<string, string> = {}): ModelProvider =>
  createProviderFromModel("openai:gpt-5.4", { apiKey: "test-key", env, fetch });

it("a streamed answer names the tier that served it in `raw`, as an unstreamed one does, asked for or not", async () => {
  const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
  const done = { id: "r", object: "response", status: "completed", model: "gpt-5.4", output: [] };
  const event = {
    type: "response.completed",
    response: { ...done, service_tier: "priority", usage },
  };
  const fetch: typeof globalThis.fetch = async () =>
    new Response(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  const provider = openai(fetch, { OPENAI_BASE_URL: "https://proxy.example/v1" });
  const raws: unknown[] = [];
  for await (const sent of provider.stream!(request))
    if (sent.kind === "model.stream.completed") raws.push(sent.response.raw);
  expect(raws).toMatchObject([{ service_tier: "priority" }]);
});

describe("the service tier a provider says it will ask for", () => {
  it.each([
    ["OpenAI's own API", {}, {}, "priority"],
    ["a request for standard speed", {}, { speed: "standard" }, "default"],
    ["a request for fast speed", {}, { speed: "fast" }, "priority"],
    ["another server", { OPENAI_BASE_URL: "https://proxy.example/v1" }, {}, undefined],
  ] as const)("%s: the tier it says is the tier it sends", async (_name, env, extra, tier) => {
    const { asked, fetch } = recorder();
    const provider = openai(fetch, env);
    const sent = { ...request, ...extra };
    expect(modelRequestServiceTier(provider, sent)).toBe(tier);
    await provider.generate(sent);
    expect(asked).toEqual([tier]);
  });

  it("says none once a hard spend budget has turned the default tier off", () => {
    const provider = openai(recorder().fetch);
    provider.hardBudget?.estimateInputTokens(request);
    expect(modelRequestServiceTier(provider, request)).toBeUndefined();
  });

  it("is kept by a wrapper, given by the adaptive provider, and absent on a provider with no tiers", () => {
    const { fetch } = recorder();
    expect(modelRequestServiceTier(createRetryingModelProvider(openai(fetch)), request)).toBe(
      "priority",
    );
    const options = { id: "own", model: "gpt-5.4", apiKey: "test-key", fetch };
    const adaptive = (apiMode: "responses" | "chat"): ModelProvider =>
      new OpenAIResponsesAdaptiveProvider({
        ...options,
        apiMode,
        baseUrl: "https://api.openai.com/v1",
      });
    expect(modelRequestServiceTier(adaptive("responses"), request)).toBe("priority");
    expect(modelRequestServiceTier(adaptive("chat"), request)).toBeUndefined();
    const claude = createProviderFromModel("anthropic:claude-sonnet-5", {
      apiKey: "test-key",
      env: {},
    });
    expect(modelRequestServiceTier(claude, request)).toBeUndefined();
  });
});
