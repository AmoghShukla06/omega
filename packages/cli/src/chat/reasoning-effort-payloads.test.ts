import { describe, expect, it } from "vitest";
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  StructuredResponsesProvider,
  createVertexGeminiStreamingProvider,
  type ModelProvider,
  type ModelRequest,
} from "@omega/core";
import { createChatReasoningEffortProvider } from "./reasoning-effort-provider.js";
import { chatEffortProviderBindings, type ChatEffortRoute } from "./model-effort-profile.js";
import { applyChatEffortSelection, applyChatFastSelection } from "./operator-effort-selection.js";
import { createDefaultChatOperatorState } from "./operator-state.js";

// The model-aware /effort and /fast settings, through the operator-effort wrapper, into each vendor's real
// request body (mocked fetch): the level the menu offers is the level on the wire, and the fast tier is the
// vendor's own field.

const request: ModelRequest = {
  agent: { id: "agent", name: "Agent", instructions: "", model: "m" },
  messages: [{ role: "user", content: "solve" }],
  tools: [],
  modalities: ["text"],
} as never;

interface Knobs {
  effort: string;
  chosen: boolean;
  speed: "fast" | "standard" | undefined;
}

function wrap(
  inner: ModelProvider,
  model: string,
  route: Omit<ChatEffortRoute, "model" | "providerId">,
  knobs: Knobs,
) {
  return createChatReasoningEffortProvider(inner, {
    getEffort: () => knobs.effort,
    getModel: () => model,
    getRoute: () => route,
    getEffortChosen: () => knobs.chosen,
    getSpeed: () => knobs.speed,
  });
}

function anthropic(model: string) {
  const bodies: Record<string, any>[] = [];
  const provider = new AnthropicMessagesProvider({
    id: model,
    model,
    authMode: "apiKey",
    promptCacheTtl: false,
    contextManagement: false,
    serverTools: {},
    token: () => "fixture-key",
    fetch: (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return Response.json({
        id: "msg_1",
        model,
        content: [{ type: "text", text: "ok" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    }) as unknown as typeof fetch,
  });
  return { provider, bodies };
}

function responses(model: string, baseUrl: string) {
  const bodies: Record<string, any>[] = [];
  const provider = new StructuredResponsesProvider({
    id: model,
    model,
    baseUrl,
    apiKey: "k",
    fetch: async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      return Response.json({
        id: "resp_1",
        object: "response",
        status: "completed",
        model,
        ...(typeof body.service_tier === "string" ? { service_tier: body.service_tier } : {}),
        output: [
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
        ],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      });
    },
  } as never);
  return { provider, bodies };
}

function chatCompletions(model: string, baseUrl: string) {
  const bodies: Record<string, any>[] = [];
  const provider = new ChatCompletionsCompatibleProvider({
    id: model,
    model,
    baseUrl,
    apiKey: "k",
    fetch: (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    }) as typeof fetch,
  } as never);
  return { provider, bodies };
}

describe("model-aware effort and speed on the wire", () => {
  it("off disables reasoning instead of silently becoming low", async () => {
    const anthropicRoute = anthropic("claude-opus-5-5");
    await wrap(
      anthropicRoute.provider,
      "claude-opus-5-5",
      { vendor: "anthropic" },
      { effort: "off", chosen: true, speed: undefined },
    ).generate(request);
    expect(anthropicRoute.bodies[0]).not.toHaveProperty("thinking");
    expect(anthropicRoute.bodies[0]).not.toHaveProperty("output_config");

    const openAiRoute = responses("gpt-6-luna", "https://chatgpt.com/backend-api/codex");
    await wrap(
      openAiRoute.provider,
      "gpt-6-luna",
      { vendor: "openai", authMode: "oauth" },
      { effort: "off", chosen: true, speed: undefined },
    ).generate(request);
    expect(openAiRoute.bodies[0]).not.toHaveProperty("reasoning");
  });

  it("Anthropic Opus 5.5 on its own API: max reaches output_config, fast mode is top-level speed", async () => {
    const { provider, bodies } = anthropic("claude-opus-5-5");
    const knobs: Knobs = { effort: "max", chosen: true, speed: "fast" };
    const wrapped = wrap(provider, "claude-opus-5-5", { vendor: "anthropic" }, knobs);
    await wrapped.generate(request);
    knobs.speed = "standard";
    await wrapped.generate(request);
    expect(bodies.map((body) => body.output_config)).toEqual([
      { effort: "max" },
      { effort: "max" },
    ]);
    expect(bodies.map((body) => body.speed)).toEqual(["fast", undefined]);
  });

  it("Anthropic 4.6 falls back from xhigh to high, and is never sent a speed it has no tier for", async () => {
    const { provider, bodies } = anthropic("claude-opus-4-6");
    await wrap(
      provider,
      "claude-opus-4-6",
      { vendor: "anthropic" },
      { effort: "xhigh", chosen: true, speed: "fast" },
    ).generate(request);
    expect(bodies[0]!.output_config).toEqual({ effort: "high" });
    expect("speed" in bodies[0]!).toBe(false);
  });

  it("Anthropic behind a proxy base URL gets no fast mode", async () => {
    const { provider, bodies } = anthropic("claude-opus-5-5");
    await wrap(
      provider,
      "claude-opus-5-5",
      { vendor: "anthropic", customBaseUrl: true },
      { effort: "high", chosen: true, speed: "fast" },
    ).generate(request);
    expect("speed" in bodies[0]!).toBe(false);
    expect(bodies[0]!.output_config).toEqual({ effort: "high" });
  });

  it("OpenAI API: effort fitted to the model, priority by default, the standard tier once fast is turned off", async () => {
    const { provider, bodies } = responses("gpt-5.5", "https://api.openai.com/v1");
    const knobs: Knobs = { effort: "max", chosen: true, speed: undefined };
    const wrapped = wrap(provider, "gpt-5.5", { vendor: "openai", authMode: "apiKey" }, knobs);
    await wrapped.generate(request);
    knobs.speed = "standard";
    await wrapped.generate(request);
    knobs.speed = "fast";
    await wrapped.generate(request);
    expect(bodies.map((body) => body.reasoning?.effort)).toEqual(["xhigh", "xhigh", "xhigh"]);
    expect(bodies.map((body) => body.service_tier)).toEqual(["priority", "default", "priority"]);
  });

  it("ChatGPT-account backend: gpt-6 sends no effort until one is picked; the Fast tier sends priority", async () => {
    const { provider, bodies } = responses("gpt-6-luna", "https://chatgpt.com/backend-api/codex");
    const knobs: Knobs = { effort: "medium", chosen: false, speed: undefined };
    const wrapped = wrap(provider, "gpt-6-luna", { vendor: "openai", authMode: "oauth" }, knobs);
    await wrapped.generate(request);
    knobs.chosen = true;
    knobs.effort = "max";
    knobs.speed = "fast";
    await wrapped.generate(request);
    knobs.speed = "standard";
    await wrapped.generate(request);
    expect(bodies.map((body) => body.reasoning?.effort)).toEqual([undefined, "max", "max"]);
    expect(bodies.map((body) => body.service_tier)).toEqual([undefined, "priority", undefined]);
  });

  it("Gemini 3 takes a thinking level: xhigh and max fit to HIGH", async () => {
    const bodies: Array<{ generationConfig?: { thinkingConfig?: unknown } }> = [];
    const native = createVertexGeminiStreamingProvider({
      serviceAccount: { client_email: "fixture@example.invalid", private_key: "unused" },
      project: "fixture",
      location: "global",
      model: "gemini-3.5-flash",
      tokenSource: async () => "fixture-token",
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({
          candidates: [
            { content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" },
          ],
        });
      },
    });
    const knobs: Knobs = { effort: "low", chosen: true, speed: "fast" };
    const wrapped = wrap(native, "gemini-3.5-flash", { vendor: "google" }, knobs);
    await wrapped.generate(request);
    knobs.effort = "max";
    await wrapped.generate(request);
    expect(bodies.map((body) => body.generationConfig?.thinkingConfig)).toEqual([
      { thinkingLevel: "LOW" },
      { thinkingLevel: "HIGH" },
    ]);
  });

  it("Google's OpenAI-compatible route (the chat backend for Gemini): reasoning_effort fitted to low/medium/high, no speed", async () => {
    const { provider, bodies } = chatCompletions(
      "gemini-3.5-flash",
      "https://generativelanguage.googleapis.com/v1beta/openai",
    );
    const knobs: Knobs = { effort: "medium", chosen: true, speed: "fast" };
    const wrapped = wrap(provider, "gemini-3.5-flash", { vendor: "google" }, knobs);
    await wrapped.generate(request);
    knobs.effort = "max";
    await wrapped.generate(request);
    expect(bodies.map((body) => body.reasoning_effort)).toEqual(["medium", "high"]);
    expect(bodies.some((body) => "speed" in body || "service_tier" in body)).toBe(false);
  });

  it("an aggregator route never carries max: a Claude model through it fits max to xhigh", async () => {
    const { provider, bodies } = chatCompletions(
      "anthropic/claude-opus-5-5",
      "https://gateway.example.invalid/v1",
    );
    await wrap(
      provider,
      "anthropic/claude-opus-5-5",
      { vendor: "openrouter" },
      { effort: "max", chosen: true, speed: "fast" },
    ).generate(request);
    expect(bodies[0]!.reasoning_effort).toBe("xhigh");
    expect("speed" in bodies[0]!).toBe(false);
  });

  it("OpenAI's API reached with a key the store never held: the provider's route identity still offers the tier", async () => {
    const { provider, bodies } = responses("gpt-5.5", "https://api.openai.com/v1");
    // The Connect backend stamps the route it built; the caller's route cannot say how OpenAI is reached.
    Object.defineProperty(provider, "route", {
      value: { providerId: "openai", endpointId: "api", modelId: "gpt-5.5" },
    });
    const knobs: Knobs = { effort: "high", chosen: true, speed: "standard" };
    await wrap(provider, "gpt-5.5", { vendor: "openai", authMode: "unknown" }, knobs).generate(
      request,
    );
    expect(bodies[0]!.service_tier).toBe("default");
    expect(bodies[0]!.reasoning?.effort).toBe("high");
  });

  it("a model with no effort setting is sent no effort, and its route's priority default can still be turned off", async () => {
    const { provider, bodies } = responses("gpt-4o", "https://api.openai.com/v1");
    const knobs: Knobs = { effort: "max", chosen: true, speed: undefined };
    const wrapped = wrap(provider, "gpt-4o", { vendor: "openai", authMode: "apiKey" }, knobs);
    await wrapped.generate(request);
    knobs.speed = "standard";
    await wrapped.generate(request);
    expect(bodies.map((body) => body.reasoning?.effort)).toEqual([undefined, undefined]);
    // Unset keeps the provider's own default tier; /fast off sends the standard tier.
    expect(bodies.map((body) => body.service_tier)).toEqual(["priority", "default"]);
  });

  it("the live session bindings: each model's remembered level and the fast toggle reach the wire after switches", async () => {
    const state = createDefaultChatOperatorState();
    let route: ChatEffortRoute = { model: "claude-opus-5-5", vendor: "anthropic" };
    const opus = anthropic("claude-opus-5-5");
    const opus46 = anthropic("claude-opus-4-6");
    const bind = (inner: ModelProvider) =>
      createChatReasoningEffortProvider(inner, {
        ...chatEffortProviderBindings(state, () => route),
        getModel: () => route.model,
      });
    // Model A at max with fast mode on; model B at low; back to A: max and fast again.
    applyChatEffortSelection(state, "max", route);
    applyChatFastSelection(state, true, route);
    await bind(opus.provider).generate(request);
    route = { model: "claude-opus-4-6", vendor: "anthropic" };
    applyChatEffortSelection(state, "low", route);
    await bind(opus46.provider).generate(request);
    route = { model: "claude-opus-5-5", vendor: "anthropic" };
    await bind(opus.provider).generate(request);
    expect(opus.bodies.map((body) => [body.output_config?.effort, body.speed])).toEqual([
      ["max", "fast"],
      ["max", "fast"],
    ]);
    // Claude 4.6 has no fast tier: the toggle is never sent there.
    expect(opus46.bodies.map((body) => [body.output_config?.effort, "speed" in body])).toEqual([
      ["low", false],
    ]);
  });

  it("a strict release route never takes a speed", async () => {
    const { provider, bodies } = responses(
      "gpt-5.6-terra",
      "https://chatgpt.com/backend-api/codex",
    );
    const wrapped = createChatReasoningEffortProvider(provider, {
      getEffort: () => "xhigh",
      getModel: () => "gpt-5.6-terra",
      getRoute: () => ({ vendor: "openai", authMode: "oauth" }),
      getSpeed: () => "fast",
      overrideExplicitRequestEffort: true,
    });
    await wrapped.generate({ ...request, reasoningEffort: "low" });
    expect(bodies[0]!.reasoning?.effort).toBe("xhigh");
    expect("service_tier" in bodies[0]!).toBe(false);
  });
});
