import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { createAgentMemoryRecall } from "./agent-memory-recall.js";
import { MEMORY_SELECTOR_FAST_CAP_ROUTES, memorySelectionMinimumReasoning, memorySelectionRequestThinks } from "./agent-memory-selection-reasoning.js";
import { modelCapabilitySetFrom } from "./model-registry/capabilities.js";
import { modelDescriptorFromCatalog } from "./model-registry/catalog-ingest.js";
import { createBuiltinModelRegistry } from "./model-registry/registry.js";
import { AnthropicMessagesProvider, createProviderFromModel } from "./models.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import type { AgentSpec, ModelProvider, ModelRequest } from "./types.js";

const agent: AgentSpec = { id: "answer", name: "Answer", model: "registry-alias", instructions: "Answer from memory." };
function host(route: ModelProvider["route"], capability: "yes" | "no" | "unknown" = "yes"): ModelProvider {
  return { id: agent.model, supports: ["text"], ...(route === undefined ? {} : { route }),
    capabilities: modelCapabilitySetFrom({ reasoningEffort: capability }, "builtin"),
    async generate() { return { content: "[m1]" }; } };
}
const route = (providerId: string, modelId: string) => ({ providerId, modelId, endpointId: "chat" });

// Exercise the request actually handed to the provider, including store admission and beforeModel.
async function selectorRequest(provider: ModelProvider, edit?: (request: ModelRequest) => ModelRequest) {
  const store = new InMemoryMemoryStore({ embedder: null, lexical: false });
  for (let i = 1; i <= 4; i++) await store.put({ scope: "workspace", workspaceId: "w", content: `orbit ledger ${i}`, tags: [], importance: 0.5 });
  const seen: ModelRequest[] = [];
  const recall = createAgentMemoryRecall({ agent, provider: { ...provider, async generate(request) {
    seen.push(request); return provider.generate(request);
  } }, ...(edit === undefined ? {} : { beforeModel: async (request: ModelRequest) => edit(request) }) });
  await recall!(store, { text: "orbit ledger", scopes: ["workspace"], workspaceId: "w", limit: 2 });
  expect(seen).toHaveLength(1);
  return seen[0]!;
}

describe("answer-time selector request bounds", () => {
  it.each([
    ["GLM: serialize the existing OpenRouter floor but keep 2048 off the fast-cap allowlist", "z-ai/glm-5.3-flash", "zai", "glm-5.3-flash"],
    ["DeepSeek: serialize the existing OpenRouter floor but keep 2048 off the fast-cap allowlist", "deepseek/deepseek-v4.1-flash", "deepseek", "deepseek-chat"]
  ] as const)("%s", async (_name, routedModel, directVendor, directModel) => {
    for (const [providerId, modelId] of [[directVendor, directModel], ["openrouter", routedModel]] as const) {
      const ref = { providerId, endpointId: "api", modelId };
      // Connect stamps these resolved facts; the vendor:model constructor alone has neither.
      const descriptor = modelDescriptorFromCatalog(providerId, modelId, { reasoning: true, reasoning_options: {} }, "fixture");
      const resolved = createBuiltinModelRegistry().withModels([descriptor]).resolveRoute({ ref });
      if (!resolved.ok) throw new Error(resolved.message);
      expect(resolved.route.ref).toEqual(ref);
      expect(resolved.route.capabilities.reasoningEffort.value).toBe("yes");
      const bodies: Record<string, unknown>[] = [];
      const built = createProviderFromModel(`${providerId}:${modelId}`, { env: {}, apiKey: "FAKE", fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ choices: [{ message: { content: "[m1]" }, finish_reason: "stop" }] });
      } });
      expect(memorySelectionMinimumReasoning(built)).toBeUndefined();
      const stamped = { id: built.id, supports: built.supports, generate: built.generate.bind(built),
        route: resolved.route.ref, capabilities: resolved.route.capabilities };
      await selectorRequest(stamped);
      expect(bodies).toHaveLength(1);
      // Catalog effort support does not show that the downstream route honors `none`.
      if (providerId === "openrouter") expect(bodies[0]).toMatchObject({ model: modelId, reasoning: { effort: "none" }, max_tokens: 4096 });
      else {
        // Plain chat compatibility is not evidence for a native disable enum.
        expect(memorySelectionMinimumReasoning(stamped)).toBeUndefined();
        expect(bodies[0]).toMatchObject({ model: modelId, reasoning_effort: "minimal", max_tokens: 4096 });
      }
    }
  });

  it("UNKNOWN_ROUTE_OR_CAPABILITY_UNCHANGED", async () => {
    const mapped = route("openrouter", "z-ai/glm-5.3-flash");
    for (const provider of [host(undefined), host(route("custom", mapped.modelId)), host(mapped, "no"), host(mapped, "unknown")]) {
      expect(memorySelectionMinimumReasoning(provider)).toBeUndefined();
      const request = await selectorRequest(provider);
      // A yes-only producer already asks for low, even when it has no route-specific floor.
      if (provider.capabilities?.reasoningEffort?.value === "yes") expect(request.reasoningEffort).toBe("minimal");
      else expect(request).not.toHaveProperty("reasoningEffort");
      // Not a reasoning route and no thinking effort on the wire: the default fast cap. With effort support the
      // selector asks for "low", which needs the generic ceiling.
      expect(request.maxOutputTokens).toBe(provider.capabilities?.reasoningEffort?.value === "yes" ? 4096 : 256);
    }
  });

  it("CAP_ONLY_WITH_FLOOR", async () => {
    const known = host({ providerId: "anthropic", endpointId: "api", modelId: "claude-sonnet-4-6" }); // allowlisted
    expect((await selectorRequest(known)).maxOutputTokens).toBe(256);
    expect((await selectorRequest(host(undefined))).maxOutputTokens).toBe(4096); // effort support asks for "low": no cap
  });

  it("EXISTING_ROUTES_UNCHANGED", () => {
    for (const [vendor, model, effort] of [["anthropic", "claude-test", ""], ["vertex", "gemini-2.5-flash", ""],
      ["openrouter", "openai/gpt-5", "none"], ["groq", "openai/gpt-oss-20b", "low"], ["openai", "gpt-5", "minimal"]] as const) {
      expect(memorySelectionMinimumReasoning(host(route(vendor, model)))).toBe(effort);
    }
  });

  it("MIDDLEWARE_CANNOT_RAISE", async () => {
    for (const [known, effort, cap] of [
      [host({ providerId: "anthropic", endpointId: "api", modelId: "claude-sonnet-4-6" }), "", 256],
      // The OpenRouter `none` floor may be ignored upstream, so the route keeps the generic ceiling, not the 256 cap.
      [host(route("openrouter", "z-ai/glm-5.3-flash")), "none", 4096]
    ] as const) {
      for (const limit of [32, 99999]) {
        const request = await selectorRequest(known, original => ({ ...original, reasoningEffort: "high", maxOutputTokens: limit }));
        expect(request.reasoningEffort).toBe(effort);
        expect(request.maxOutputTokens).toBe(Math.min(cap, limit));
      }
    }
  });
});

// The fast cap is an explicit allowlist of (adapter, canonical provider, model) entries whose
// thinking-off control is pinned here on the final wire body. Everything else keeps 2048.
describe("SFAST-EFFECTIVE-FLOOR: explicit fast-cap allowlist", () => {
  const yes = modelCapabilitySetFrom({ reasoningEffort: "yes" }, "builtin");
  function vertex(model: string, routeRef: NonNullable<ModelProvider["route"]>) {
    const bodies: Record<string, unknown>[] = [];
    const provider = createVertexGeminiStreamingProvider({ id: "host", model, location: "global", project: "fixture",
      tokenSource: async () => "FAKE",
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ candidates: [{ content: { parts: [{ text: "[m1]" }] }, finishReason: "STOP" }] });
      } });
    return { bodies, provider: { id: provider.id, supports: provider.supports, generate: provider.generate.bind(provider),
      route: routeRef, capabilities: yes } as ModelProvider };
  }
  function anthropic(model: string, routeRef: NonNullable<ModelProvider["route"]>) {
    const bodies: Record<string, unknown>[] = [];
    // Thinking is on by default here, so a missing `thinking` block shows the selector's off control.
    const built = new AnthropicMessagesProvider({ id: "host", model, authMode: "apiKey", token: () => "FAKE", thinkingBudget: 4096,
      fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ id: "msg", type: "message", role: "assistant", model, content: [{ type: "text", text: "[m1]" }],
        stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
    } });
    return { bodies, provider: { id: built.id, supports: built.supports, generate: built.generate.bind(built),
      route: routeRef, capabilities: yes } as ModelProvider };
  }

  it("SFAST-ALLOWLIST-ANTHROPIC: claude-sonnet-4-6 on the Messages adapter sends thinking off + 256", async () => {
    const { provider, bodies } = anthropic("claude-sonnet-4-6", { providerId: "anthropic", endpointId: "api", modelId: "claude-sonnet-4-6" });
    await selectorRequest(provider);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ model: "claude-sonnet-4-6", max_tokens: 256 });
    expect(bodies[0]).not.toHaveProperty("thinking");
    expect(bodies[0]).not.toHaveProperty("output_config.effort");
  });

  it("SFAST-ALLOWLIST-VERTEX: gemini-2.5-flash on the Vertex stream adapter sends thinkingBudget 0 + 256", async () => {
    const { provider, bodies } = vertex("gemini-2.5-flash", { providerId: "google", endpointId: "vertex", modelId: "gemini-2.5-flash" });
    await selectorRequest(provider);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ generationConfig: { thinkingConfig: { thinkingBudget: 0 }, maxOutputTokens: 256 } });
  });

  it.each([
    ["google", "vertex"], ["vertex", "fixture"], ["vertex", "vertex"]
  ] as const)("SFAST-VERTEX-PRO-KEEPS-2048: gemini-2.5-pro with effort support on %s/%s", async (providerId, endpointId) => {
    const { provider, bodies } = vertex("gemini-2.5-pro", { providerId, endpointId, modelId: "gemini-2.5-pro" });
    await selectorRequest(provider);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ generationConfig: { maxOutputTokens: 4096 } });
    // 2.5 Pro has mandatory thinking: a zero budget is rejected, so the selector must not send one.
    const thinking = (bodies[0]!.generationConfig as { thinkingConfig?: { thinkingBudget?: number } }).thinkingConfig;
    expect(thinking?.thinkingBudget).not.toBe(0);
  });

  it.each([
    ["gemini-3.5-flash"], ["gemini-3-pro-preview"]
  ] as const)("SFAST-PRO-ZERO-BUDGET: %s on google/vertex sends no zero thinking budget and keeps 2048", async (model) => {
    const { provider, bodies } = vertex(model, { providerId: "google", endpointId: "vertex", modelId: model });
    await selectorRequest(provider);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ generationConfig: { maxOutputTokens: 4096 } });
    const thinking = (bodies[0]!.generationConfig as { thinkingConfig?: { thinkingBudget?: number } }).thinkingConfig;
    expect(thinking?.thinkingBudget).not.toBe(0);
  });

  it("SFAST-PRO-ZERO-BUDGET: only the thinking-off Gemini allowlist gets the empty floor", () => {
    for (const vendor of ["google", "vertex", "gemini"]) {
      for (const model of ["gemini-2.5-flash", "gemini-2.5-flash-lite"]) {
        expect(memorySelectionMinimumReasoning(host(route(vendor, model)))).toBe("");
      }
      for (const model of ["gemini-2.5-pro", "gemini-3.5-flash", "gemini-3-pro-preview", "gemini-test"]) {
        expect(memorySelectionMinimumReasoning(host(route(vendor, model)))).toBeUndefined();
      }
    }
  });

  // Not on the allowlist, but not reasoning routes either: the default cap applies.
  it.each([
    ["vendor-wide Anthropic model", { providerId: "anthropic", endpointId: "api", modelId: "claude-fixture" }],
    ["Anthropic model on an unlisted endpoint", { providerId: "anthropic", endpointId: "chat", modelId: "claude-sonnet-4-6" }],
    ["Vertex Claude", { providerId: "vertex", endpointId: "chat", modelId: "claude-sonnet-4-6" }],
    ["Vertex Gemini under a non-canonical provider id", { providerId: "vertex", endpointId: "chat", modelId: "gemini-2.5-flash" }]
  ] as const)("SFAST-NOT-ALLOWLISTED-DEFAULT-CAP: %s", async (_name, routeRef) => {
    const request = await selectorRequest(host(routeRef));
    expect(request.maxOutputTokens).toBe(256);
  });

  // Reasoning routes are guarded: the generic ceiling stays.
  it.each([
    ["Gemini 3.x on Vertex", { providerId: "google", endpointId: "vertex", modelId: "gemini-3.5-flash" }],
    ["OpenRouter Chat catalog-positive", { providerId: "openrouter", endpointId: "api", modelId: "openai/gpt-5.1" }],
    ["Groq Qwen3", { providerId: "groq", endpointId: "api", modelId: "qwen/qwen3-32b" }],
    ["OpenAI gpt-5.1", { providerId: "openai", endpointId: "api", modelId: "gpt-5.1" }]
  ] as const)("SFAST-REASONING-KEEPS-2048: %s", async (_name, routeRef) => {
    const request = await selectorRequest(host(routeRef));
    expect(request.maxOutputTokens).toBe(4096);
  });
});

describe("SFAST-ALLOWLIST-ADAPTER", () => {
  it("each fast-cap entry names the transport the builtin registry resolves for its route", () => {
    const registry = createBuiltinModelRegistry();
    expect(MEMORY_SELECTOR_FAST_CAP_ROUTES.map(entry => `${entry.providerId}/${entry.endpointId}/${entry.modelId}`))
      .toEqual(["anthropic/api/claude-sonnet-4-6", "google/vertex/gemini-2.5-flash"]);
    for (const entry of MEMORY_SELECTOR_FAST_CAP_ROUTES) {
      expect(registry.endpoint(entry.providerId, entry.endpointId)?.transport).toBe(entry.transport);
    }
  });
});

// The 256-token cap is the default for every route except the reasoning-route guard.
describe("SFAST-DEFAULT-ON: the cap applies to every route except reasoning routes", () => {
  const withReasoning = (value: "yes" | "no") => modelCapabilitySetFrom({ reasoningEffort: "no", reasoning: value }, "builtin");
  const plain = (routeRef: ModelProvider["route"], reasoning: "yes" | "no" = "no"): ModelProvider => ({
    id: agent.model, supports: ["text"], route: routeRef, capabilities: withReasoning(reasoning),
    async generate() { return { content: "[m1]" }; } });

  it("an unlisted non-reasoning route is capped", async () => {
    for (const routeRef of [route("custom", "plain-chat-1"), route("deepseek", "deepseek-chat"), route("openrouter", "z-ai/glm-5.3-flash"), undefined]) {
      expect((await selectorRequest(plain(routeRef))).maxOutputTokens).toBe(256);
    }
  });

  it("a route the registry flags as reasoning is not capped", async () => {
    expect((await selectorRequest(plain(route("custom", "plain-chat-1"), "yes"))).maxOutputTokens).toBe(4096);
  });

  it.each(["gemini-2.5-pro", "gemini-3.5-flash", "o3-mini", "o4-mini", "gpt-5.1", "gpt-oss-20b", "claude-x-thinking", "deepseek-reasoner", "qwen3-32b"])(
    "a reasoning model id is not capped: %s", async (model) => {
      expect((await selectorRequest(plain(route("custom", model)))).maxOutputTokens).toBe(4096);
    });

  it("a route whose request carries thinking effort or a budget is not capped", async () => {
    const asked = await selectorRequest(host(route("custom", "plain-chat-1"), "yes")); // the selector asks for effort "low"
    expect(asked.reasoningEffort).toBe("minimal");
    expect(asked.maxOutputTokens).toBe(4096);
    expect(memorySelectionRequestThinks({ thinkingBudget: 1024 } as ModelRequest)).toBe(true);
    expect(memorySelectionRequestThinks({ reasoningEffort: "high" } as ModelRequest)).toBe(true);
    for (const off of [{}, { thinkingBudget: 0 }, { reasoningEffort: "" }, { reasoningEffort: "none" }]) {
      expect(memorySelectionRequestThinks(off as ModelRequest)).toBe(false);
    }
  });

  it("the allowlisted routes keep their cap", async () => {
    expect((await selectorRequest(host({ providerId: "anthropic", endpointId: "api", modelId: "claude-sonnet-4-6" }))).maxOutputTokens).toBe(256);
    expect((await selectorRequest(host({ providerId: "google", endpointId: "vertex", modelId: "gemini-2.5-flash" }))).maxOutputTokens).toBe(256);
  });

  async function twoCalls(replies: readonly unknown[]) {
    const store = new InMemoryMemoryStore({ embedder: null, lexical: false });
    for (let i = 1; i <= 4; i++) await store.put({ scope: "workspace", workspaceId: "w", content: `orbit ledger ${i}`, tags: [], importance: 0.5 });
    const caps: (number | undefined)[] = []; const attempts: unknown[] = []; const skips: unknown[] = [];
    let call = 0;
    const provider: ModelProvider = { ...plain(route("custom", "plain-chat-1")), async generate(request) {
      caps.push(request.maxOutputTokens);
      return replies[Math.min(call++, replies.length - 1)] as never;
    } };
    const recall = createAgentMemoryRecall({ agent, provider, onSkipped: (skip) => skips.push(skip), onEvent: (event) => attempts.push(event) });
    const result = await recall!(store, { text: "orbit ledger", scopes: ["workspace"], workspaceId: "w", limit: 2 });
    return { caps, attempts, skips, result };
  }
  const cut = { content: "[m", raw: { finishReason: "max_tokens" } };

  it("a capped call that stops at the output limit is retried once, uncapped", async () => {
    const { caps, attempts } = await twoCalls([cut, { content: "[m1]" }]);
    expect(caps).toEqual([256, 4096]);
    expect(attempts).toEqual([]); // the uncapped retry gave a selection: no fallback
  });

  it("a stop at the limit that stays cut falls back exactly as before, after one uncapped retry", async () => {
    const { caps, attempts, skips } = await twoCalls([cut]);
    expect(caps).toEqual([256, 4096]);
    expect(attempts).toEqual([{ type: "memory.selection.fallback", reason: "selection_output_limit", attempts: 2 }]);
    expect(skips).toMatchObject([{ code: "selection_output_limit" }]);
  });

  it("an unparseable reply that was not cut at the limit stays capped", async () => {
    const { caps } = await twoCalls([{ content: "no ids here" }]);
    expect(caps).toEqual([256, 256]);
  });
});
