import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { createAgentMemoryRecall } from "./agent-memory-recall.js";
import { withMemorySelectionReasoning } from "./agent-memory-selection-reasoning.js";
import { ChatCompletionsCompatibleProvider, StructuredResponsesProvider, AnthropicMessagesProvider } from "./models.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import { modelCapabilitySetFrom } from "./model-registry/capabilities.js";
import type { AgentSpec, ModelProvider, ModelRequest } from "./types.js";

const agent: AgentSpec = { id: "answer", name: "Answer", model: "host", instructions: "Answer from memory." };
const query = { text: "orbit ledger", scopes: ["workspace" as const], workspaceId: "w", limit: 2 };
async function store() {
  const result = new InMemoryMemoryStore({ embedder: null, lexical: false });
  for (let i = 0; i < 4; i += 1) await result.put({ scope: "workspace", workspaceId: "w", content: `orbit ledger ${i}`, tags: [], importance: 0.5 });
  return result;
}

function capture(kind: "router" | "groq" | "responses" | "messages" | "gemini") {
  const bodies: Record<string, any>[] = [];
  const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    if (kind === "messages") return Response.json({ content: [{ type: "text", text: "[m4] [m1]" }], stop_reason: "end_turn" });
    if (kind === "responses") return Response.json({ output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "[m4] [m1]" }] }], status: "completed" });
    if (kind === "gemini") return Response.json({ candidates: [{ content: { parts: [{ text: "[m4] [m1]" }] }, finishReason: "STOP" }] });
    return Response.json({ choices: [{ message: { content: "[m4] [m1]" }, finish_reason: "stop" }] });
  }) as unknown as typeof globalThis.fetch;
  const fake = "FAKE"; // synthetic test value (fi-security e126d4a6)
  let provider: ModelProvider;
  let providerId: string;
  let modelId: string;
  if (kind === "messages") {
    provider = new AnthropicMessagesProvider({ id: "host", model: "claude-sonnet-4-6", authMode: "apiKey", token: () => fake, thinkingBudget: 4096, fetch });
    providerId = "anthropic"; modelId = "claude-sonnet-4-6";
  } else if (kind === "responses") {
    provider = new StructuredResponsesProvider({ id: "host", model: "gpt-5", baseUrl: "https://fixture.invalid/v1", apiKey: fake, fetch });
    providerId = "openai"; modelId = "gpt-5";
  } else if (kind === "gemini") {
    provider = createVertexGeminiStreamingProvider({ id: "host", project: "fixture", location: "global", model: "gemini-2.5-flash", tokenSource: async () => fake, fetch });
    providerId = "google"; modelId = "gemini-2.5-flash";
  } else {
    providerId = kind === "router" ? "openrouter" : "groq";
    modelId = kind === "router" ? "deepseek/deepseek-v4.1-flash" : "openai/gpt-oss-20b";
    provider = new ChatCompletionsCompatibleProvider({ id: "host", model: modelId, baseUrl: "https://fixture.invalid/v1", apiKey: fake, fetch,
      ...(kind === "groq" ? { emptyReasoningEffort: "low" } : {}) });
  }
  Object.defineProperties(provider, {
    capabilities: { value: modelCapabilitySetFrom({ reasoningEffort: "yes" }, "builtin"), configurable: true },
    // Native Messages and Vertex use their builtin endpoints, the only fast-cap allowlist routes.
    route: { value: { providerId, endpointId: kind === "messages" ? "api" : kind === "gemini" ? "vertex" : "fixture", modelId }, configurable: true }
  });
  return { provider, bodies };
}

describe("selector-only minimum reasoning requests", () => {
  it.each(["router", "groq", "responses", "messages", "gemini"] as const)("captures the native %s request and preserves other request bytes", async (kind) => {
    const { provider, bodies } = capture(kind);
    const ordinary: ModelRequest = { agent, messages: [{ role: "user", content: "ordinary" }], tools: [], modalities: ["text"], reasoningEffort: "high", maxOutputTokens: 2048 };
    await provider.generate(ordinary);
    const before = JSON.stringify(bodies[0]);
    const recalled = await createAgentMemoryRecall({ agent, provider,
      beforeModel: async (request) => ({ ...request, reasoningEffort: "high", maxOutputTokens: 99999 }) })!(await store(), query);
    expect(recalled).toHaveLength(2);
    const selector = bodies[1]!;
    if (kind === "router") expect(selector.reasoning_effort).toBe("none");
    if (kind === "groq") expect(selector.reasoning_effort).toBe("low");
    if (kind === "responses") expect(selector.reasoning).toEqual({ effort: "minimal" });
    if (kind === "messages") { expect(selector).not.toHaveProperty("thinking"); expect(selector).not.toHaveProperty("output_config"); }
    if (kind === "gemini") expect(selector.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 });
    // low/minimal are not off, so Groq and Responses keep the generic ceiling. The OpenRouter `none` floor is a request
    // the upstream may ignore, so that route keeps the ceiling too; only the native thinking-off spellings are capped.
    const headroom = kind === "messages" || kind === "gemini" ? 256 : 4096;
    expect(selector.max_tokens ?? selector.max_output_tokens ?? selector.generationConfig?.maxOutputTokens).toBe(headroom);
    await provider.generate(ordinary);
    expect(JSON.stringify(bodies[2])).toBe(before);
    expect(ordinary.reasoningEffort).toBe("high");
  });

  it.each(["no", "unknown", undefined] as const)("omits reasoning when the routed capability is %s", async (value) => {
    const seen: ModelRequest[] = [];
    const provider: ModelProvider = { id: "host", supports: ["text"], route: { providerId: "openrouter", endpointId: "chat", modelId: "fixture" },
      ...(value === undefined ? {} : { capabilities: modelCapabilitySetFrom({ reasoningEffort: value }, "builtin") }),
      async generate(request) { seen.push(request); return { content: "[m4] [m1]" }; } };
    await createAgentMemoryRecall({ agent, provider,
      beforeModel: async (request) => ({ ...request, reasoningEffort: "high" }) })!(await store(), query);
    expect(seen).toHaveLength(1);
    expect(Object.hasOwn(seen[0]!, "reasoningEffort")).toBe(false);
    expect(seen[0]!.maxOutputTokens).toBe(256); // not a reasoning route: the default cap
  });

  it("does not guess a floor for an unknown route and keeps one retry with identical controls", async () => {
    const seen: ModelRequest[] = [];
    const provider: ModelProvider = { id: "host", supports: ["text"], capabilities: modelCapabilitySetFrom({ reasoningEffort: "yes" }, "builtin"),
      async generate(request) { seen.push(request); return { content: seen.length === 1 ? "invalid" : "[m4] [m1]" }; } };
    await createAgentMemoryRecall({ agent, provider,
      beforeModel: async (request) => ({ ...request, reasoningEffort: "high" }) })!(await store(), query);
    expect(seen).toHaveLength(2);
    for (const request of seen) { expect(request.reasoningEffort).toBe("minimal"); expect(request.maxOutputTokens).toBe(4096); }
    expect(seen[1]!.messages).toEqual(seen[0]!.messages);
  });

  it.each([undefined, "", "low"] as const)("keeps unmapped original reasoning byte-identical (%s)", (effort) => {
    const original: ModelRequest = { agent, messages: [], tools: [], modalities: ["text"], maxOutputTokens: 2048,
      ...(effort === undefined ? {} : { reasoningEffort: effort }) };
    const bytes = JSON.stringify(original);
    expect(JSON.stringify(withMemorySelectionReasoning(original, undefined))).toBe(bytes);
    expect(JSON.stringify(original)).toBe(bytes);
  });

  it.each(["chat-missing", "chat-unmapped", "responses-missing", "responses-unmapped"] as const)("MONEY-02: retains low rather than configured high on %s, including retry", async (kind) => {
    const bodies: Record<string, any>[] = [];
    let selectorCalls = 0;
    const responses = kind.startsWith("responses");
    const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)); bodies.push(body);
      // The call positions, not the expected effort, decide the reply. Otherwise an effort bug
      // could accidentally skip the invalid-reply retry that this test is meant to exercise.
      const text = bodies.length === 1 ? "ordinary" : ++selectorCalls === 1 ? "invalid" : "[m4] [m1]";
      // Memory selection streams; the ordinary call is a generate call.
      if (body.stream === true) return new Response(responses
        ? `data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n`
        : `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } });
      return responses
        ? Response.json({ output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }], status: "completed" })
        : Response.json({ choices: [{ message: { content: text }, finish_reason: "stop" }] });
    }) as unknown as typeof globalThis.fetch;
    const fake = "FAKE"; // synthetic test value (fi-security e126d4a6)
    const options = { id: "host", model: "custom-reasoner", baseUrl: "https://fixture.invalid/v1", apiKey: fake, reasoningEffort: "high", fetch };
    const provider: ModelProvider = responses ? new StructuredResponsesProvider(options) : new ChatCompletionsCompatibleProvider(options);
    Object.defineProperties(provider, {
      capabilities: { value: modelCapabilitySetFrom({ reasoningEffort: "yes" }, "builtin"), configurable: true },
      route: { value: kind.endsWith("missing") ? undefined : { providerId: "custom", endpointId: "fixture", modelId: "custom-reasoner" }, configurable: true }
    });
    const ordinary: ModelRequest = { agent, messages: [{ role: "user", content: "ordinary" }], tools: [], modalities: ["text"], maxOutputTokens: 2048 };
    await provider.generate(ordinary);
    const before = JSON.stringify(bodies[0]);
    expect(responses ? bodies[0]!.reasoning : { effort: bodies[0]!.reasoning_effort }).toEqual({ effort: "high" });
    const recall = createAgentMemoryRecall({ agent, provider,
      beforeModel: async (given) => ({ ...given, reasoningEffort: "high", maxOutputTokens: 99999 }) })!;
    await recall(await store(), query);
    expect(bodies).toHaveLength(3);
    for (const body of bodies.slice(1)) {
      expect(JSON.stringify(responses ? body.reasoning : { effort: body.reasoning_effort })).toBe('{"effort":"minimal"}');
      expect(body.max_tokens ?? body.max_output_tokens).toBe(4096);
    }
    expect(JSON.stringify(bodies[2])).toBe(JSON.stringify(bodies[1]));
    await provider.generate(ordinary);
    expect(bodies).toHaveLength(4); expect(JSON.stringify(bodies[3])).toBe(before);
    expect(Object.hasOwn(ordinary, "reasoningEffort")).toBe(false);
  });
});
