import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOmega, InMemoryMemoryStore, type AgentSpec, type ModelProvider, type ModelRequest } from "@omega/core";
import { resolveConnectBackend } from "../connect/backend.js";
import { OmegaConnectStore } from "../connect/store.js";
import { createChatReasoningEffortProvider } from "./reasoning-effort-provider.js";

const models = ["z-ai/glm-5.3-flash", "deepseek/deepseek-v4.1-flash"] as const;
let home: string;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "omega-chat-selector-")); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

// Disk-only synthetic models.dev cache + mock HTTP. This pins serialization, not live vendor support.
async function connect(model: string, withCatalog: boolean) {
  if (withCatalog) {
    await writeFile(join(home, "models-dev.json"), JSON.stringify({ fetchedAt: 0, api: { openrouter: {
      models: { [model]: { reasoning: true, reasoning_options: {} } }
    } } }));
  }
  const bodies: string[] = [];
  const result = await resolveConnectBackend({
    vendor: "openrouter", model, env: { OPENROUTER_API_KEY: "fixture" }, store: new OmegaConnectStore({ dir: home, env: {} }),
    fetch: async (_url, init) => {
      bodies.push(String(init?.body));
      return Response.json({ choices: [{ message: { content: "[m1]" }, finish_reason: "stop" }] });
    }
  });
  if (!result.ok) throw new Error(result.reason);
  expect(result.provider.route).toMatchObject({ providerId: "openrouter", endpointId: "api", modelId: model });
  expect(result.provider.capabilities?.reasoningEffort.value).toBe(withCatalog ? "yes" : "unknown");
  return { provider: result.provider, bodies };
}

const chat = (provider: ModelProvider) => createChatReasoningEffortProvider(provider, {
  getModel: () => provider.id, getProviderId: () => "openrouter", getEffort: () => "high"
});

async function runSelector(provider: ModelProvider, bodies: string[]) {
  const memory = new InMemoryMemoryStore({ embedder: null, lexical: false });
  for (let i = 0; i < 4; i++) await memory.put({ scope: "workspace", workspaceId: "w", orgId: "o",
    content: `orbit ledger note ${i}`, tags: [], importance: 0.5 });
  const agent: AgentSpec = { id: "answer", name: "Answer", instructions: "Answer from memory.", model: provider.id,
    memory: { enabled: true, scopes: ["workspace"], topK: 2 } };
  const app = createOmega({ agents: [agent], defaultAgent: agent.id, providers: [provider], memory, streaming: "off" });
  const start = bodies.length;
  await app.run("orbit ledger", { workspaceId: "w", orgId: "o", userId: "u", sessionId: "s" });
  const turn = bodies.slice(start);
  expect(turn).toHaveLength(2); // one selector and one answer, no hidden invalid-reply retry
  expect(turn[0]).toContain("[m1]"); // bracketed candidate labels in the selector's user message
  return JSON.parse(turn[0]!) as Record<string, unknown>;
}

function expectUnshaped(body: Record<string, unknown>) {
  expect(body.max_tokens).toBe(256); // the default selector cap now applies to every non-reasoning route
  expect(body).not.toHaveProperty("reasoning");
  expect(body).not.toHaveProperty("reasoning_effort");
}

describe("answer-time selection through Connect and line-mode Chat", () => {
  it.each(models)("serializes the catalog-backed floor only on the %s selector and keeps the generic 4096 ceiling", async (model) => {
    const { provider, bodies } = await connect(model, true);
    const wrapped = chat(provider);
    const ordinary: ModelRequest = { agent: { id: "chat", name: "Chat", model, instructions: "Answer." },
      messages: [{ role: "user", content: "Hello" }], tools: [], modalities: ["text"] };
    await provider.generate(ordinary);
    await wrapped.generate(ordinary);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]); // exact ordinary request bytes, not a subset of parsed fields
    const body = await runSelector(wrapped, bodies);
    // Catalog effort support on an OpenRouter Chat route does not show the upstream honors `none`, so the route is
    // not capped at 256: a model that ignores the floor would spend the cap thinking.
    expect(body).toMatchObject({ model, reasoning: { effort: "none" }, max_tokens: 4096 });
    expect(body).not.toHaveProperty("reasoning_effort");
  });

  it("keeps the canonical route unshaped when the catalog cache is absent", async () => {
    const { provider, bodies } = await connect(models[0], false);
    expectUnshaped(await runSelector(chat(provider), bodies));
  });

  it("does not promote a negative resolved effort claim", async () => {
    const { provider, bodies } = await connect(models[0], true);
    // The catalog schema can declare effort support but cannot express a negative effort claim.
    const narrowed = { ...provider, capabilities: { ...provider.capabilities!, reasoningEffort: { value: "no", source: "user" } } } as const;
    expectUnshaped(await runSelector(chat(narrowed), bodies));
  });

  it.each(["capabilities", "reasoningEffort", "value"] as const)("does not invoke a %s accessor to discover effort support", async (key) => {
    const { provider, bodies } = await connect(models[0], true);
    const claim = { ...provider.capabilities!.reasoningEffort };
    const capabilities = { ...provider.capabilities!, reasoningEffort: claim };
    const inner = { ...provider, capabilities };
    const getter = vi.fn(() => { throw new Error("capability accessor invoked"); });
    Object.defineProperty(key === "capabilities" ? inner : key === "reasoningEffort" ? capabilities : claim, key, { get: getter });
    expectUnshaped(await runSelector(chat(inner), bodies));
    expect(getter).not.toHaveBeenCalled();
  });

  it.each(["data", "getter"] as const)(
    "SFAST-ORDINARY-ROUTE-ACCESSOR: forwards a %s-backed route identity; only a data route is selector evidence",
    async (kind) => {
      const route = Object.freeze({ providerId: "anthropic", endpointId: "api", modelId: "claude-sonnet-4-6" });
      const seen: ModelRequest[] = [];
      const inner: ModelProvider = { id: "anthropic:claude-sonnet-4-6", supports: ["text"],
        capabilities: { reasoningEffort: { value: "yes", source: "builtin" } } as NonNullable<ModelProvider["capabilities"]>,
        async generate(request) { seen.push(request); return { content: "[m1]" }; } };
      Object.defineProperty(inner, "route", kind === "data" ? { value: route, enumerable: true } : { get: () => route, enumerable: true });
      const wrapped = createChatReasoningEffortProvider(inner, {
        getModel: () => "claude-sonnet-4-6", getProviderId: () => "anthropic", getEffort: () => "high" });
      // Pricing and trace attribution read the wrapper's route identity.
      expect(wrapped.route).toBe(route);
      const memory = new InMemoryMemoryStore({ embedder: null, lexical: false });
      for (let i = 0; i < 4; i++) await memory.put({ scope: "workspace", workspaceId: "w", orgId: "o",
        content: `orbit ledger note ${i}`, tags: [], importance: 0.5 });
      const agent: AgentSpec = { id: "answer", name: "Answer", instructions: "Answer from memory.", model: wrapped.id,
        memory: { enabled: true, scopes: ["workspace"], topK: 2 } };
      const app = createOmega({ agents: [agent], defaultAgent: agent.id, providers: [wrapped], memory, streaming: "off" });
      await app.run("orbit ledger", { workspaceId: "w", orgId: "o", userId: "u", sessionId: "s" });
      const selector = seen.find(request => request.agent.id === "omega-memory-selector");
      expect(selector?.maxOutputTokens).toBe(256);
    }
  );
});
