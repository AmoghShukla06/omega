import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { createAgentMemoryRecall } from "./agent-memory-recall.js";
import { modelCapabilitySetFrom } from "./model-registry/capabilities.js";
import type { AgentSpec, ModelProvider, ModelRequest } from "./types.js";

// The default 256-token selector cap holds where thinking-off is honoured or never requested. A route that is sent
// an effort floor the code cannot show the upstream honours keeps the generic ceiling, and a gateway route that
// cannot be resent stops asking for the cap after one cut.
const agent: AgentSpec = { id: "answer", name: "Answer", model: "registry-alias", instructions: "Answer from memory." };
const route = (providerId: string, modelId: string) => ({ providerId, modelId, endpointId: "api" });

async function run(provider: ModelProvider, searches = 1) {
  const store = new InMemoryMemoryStore({ embedder: null, lexical: false });
  for (let i = 1; i <= 4; i++) await store.put({ scope: "workspace", workspaceId: "w", content: `orbit ledger ${i}`, tags: [], importance: 0.5 });
  const caps: (number | undefined)[] = []; const events: unknown[] = []; const skips: unknown[] = [];
  const seen: ModelRequest[] = [];
  const recall = createAgentMemoryRecall({ agent, onEvent: (e) => events.push(e), onSkipped: (s) => skips.push(s),
    provider: { ...provider, async generate(request) { caps.push(request.maxOutputTokens); seen.push(request); return provider.generate(request); } } });
  for (let n = 0; n < searches; n += 1) await recall!(store, { text: "orbit ledger", scopes: ["workspace"], workspaceId: "w", limit: 2 });
  return { caps, events, skips, seen };
}

describe("selector cap scope", () => {
  it("an OpenRouter route sent the none floor is not capped at 256, and a thinking-off miss costs no second call", async () => {
    let calls = 0;
    const provider: ModelProvider = { id: agent.model, supports: ["text"], route: route("openrouter", "z-ai/glm-5.3-flash"),
      capabilities: modelCapabilitySetFrom({ reasoningEffort: "yes" }, "builtin"),
      async generate() { calls += 1; return { content: "[m1]" }; } };
    const { caps, seen } = await run(provider);
    expect(seen[0]!.reasoningEffort).toBe("none");
    expect(caps).toEqual([4096]);
    expect(calls).toBe(1);
  });

  it("a route with no effort floor on the wire keeps the default cap", async () => {
    const provider: ModelProvider = { id: agent.model, supports: ["text"], route: route("custom", "plain-chat-1"),
      capabilities: modelCapabilitySetFrom({ reasoningEffort: "no", reasoning: "no" }, "builtin"),
      async generate() { return { content: "[m1]" }; } };
    expect((await run(provider)).caps).toEqual([256]);
  });
});

describe("a capped call cut at the limit on a gateway-evidenced route", () => {
  const cut = { content: "[m", raw: { finishReason: "max_tokens" }, gatewayEvidence: { dispatched: true, final: true } };
  const gateway = (): ModelProvider => {
    return { id: agent.model, supports: ["text"], route: route("custom", "plain-chat-1"),
      capabilities: modelCapabilitySetFrom({ reasoningEffort: "no", reasoning: "no" }, "builtin"),
      async generate(request) {
        if (request.maxOutputTokens! <= 256) return cut as never;
        return { content: "[m1]", gatewayEvidence: { dispatched: true, final: true } } as never;
      } };
  };

  it("is not resent, and falls back at once with the provider error reason", async () => {
    const { caps, events } = await run(gateway());
    expect(caps).toEqual([256]);
    expect(events).toMatchObject([{ type: "memory.selection.fallback", reason: "provider_error" }]);
  });

  it("the next selection from the same provider is sent without the cap and gives a selection", async () => {
    const { caps, events } = await run(gateway(), 2);
    expect(caps).toEqual([256, 4096]);
    expect(events).toHaveLength(1);
  });
});
