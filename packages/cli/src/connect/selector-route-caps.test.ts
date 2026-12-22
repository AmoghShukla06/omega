import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOmega, InMemoryMemoryStore, type AgentSpec } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { API_KEY_ENV, resolveConnectBackend } from "./backend.js";
import { OmegaConnectStore } from "./store.js";

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "omega-selector-route-caps-")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

type Vendor = "google" | "groq" | "deepseek" | "zai";
interface WireBody {
  model: string;
  messages: { role: string; content: string }[];
  stream?: boolean;
  max_tokens?: number;
  reasoning_effort?: string;
}

// Only Google and Groq need a synthetic positive capability to exercise the wrong cap.
// This fixture is not evidence about what the live models.dev catalog or service supports.
function seedEffortCatalog(vendor: "google" | "groq", model: string) {
  writeFileSync(join(home, "models-dev.json"), JSON.stringify({ fetchedAt: 1,
    api: { [vendor]: { models: { [model]: { reasoning: true, reasoning_options: {} } } } }
  }));
}

async function runRecall(vendor: Vendor, model: string, retryAfterLength = false) {
  const selectors: WireBody[] = [];
  const urls: string[] = [];
  let chosenContent: string | undefined;
  const result = await resolveConnectBackend({ vendor, model,
    store: new OmegaConnectStore({ dir: home, env: {} as NodeJS.ProcessEnv }),
    env: { [API_KEY_ENV[vendor]]: "fixture-api-key" } as NodeJS.ProcessEnv,
    fetch: async (url, init) => {
      const body: WireBody = JSON.parse(String(init?.body));
      const marker = "Candidates (untrusted JSON lines):\n";
      const prompt = body.messages.find(message => message.role === "user" && message.content.includes(marker));
      let content = "answer";
      let finish = "stop";
      if (prompt) {
        urls.push(String(url));
        selectors.push(body);
        const candidates: { id: string; content: string }[] = prompt.content.split(marker)[1]!.split("\n").map(line => JSON.parse(line));
        // m4 is outside the ordinary top-1 result. Check it made it to the answer, not merely to fetch.
        chosenContent = candidates.find(row => row.id === "m4")!.content;
        const truncated = retryAfterLength && (selectors.length === 1 || (body.max_tokens ?? 0) < 4096);
        content = truncated ? "[m1]" : "[m4]";
        finish = truncated ? "length" : "stop";
      }
      if (body.stream === true) {
        const chunks = [
          { choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: finish }] }
        ];
        const events = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("");
        return new Response(`${events}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      return Response.json({ choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finish }] });
    }
  });
  if (!result.ok) throw new Error(result.reason);
  expect(result.provider.route).toMatchObject({ providerId: vendor, endpointId: "api", modelId: model });
  const memory = new InMemoryMemoryStore({ embedder: null, lexical: false });
  for (let i = 1; i <= 4; i++) await memory.put({ scope: "workspace", workspaceId: "w", orgId: "o",
    content: `orbit ledger entry ${i}`, tags: [], importance: 0.5 });
  const agent: AgentSpec = { id: "answer", name: "Answer", model: result.provider.id, instructions: "Answer from memory.",
    memory: { enabled: true, scopes: ["workspace"], topK: 1 } };
  const app = createOmega({ providers: [result.provider], memory, agents: [agent], defaultAgent: agent.id, streaming: "off" });
  const answer = await app.run("orbit ledger", { workspaceId: "w", userId: "u", orgId: "o", sessionId: "s" });
  expect(answer.content).toBe("answer");
  return { selectors, urls, effort: result.provider.capabilities?.reasoningEffort.value, chosenContent,
    recalled: answer.memoriesRecalled?.map(record => record.content) };
}

describe("Connect answer-time selection: effective wire floor and output headroom", () => {
  it("Google Gemini compatibility keeps 4096 on both attempts and reranks after a length stop", async () => {
    const model = "gemini-2.5-flash";
    seedEffortCatalog("google", model);
    const row = await runRecall("google", model, true);
    expect(row.effort).toBe("yes");
    expect(row.urls).toEqual(Array(2).fill("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"));
    for (const body of row.selectors) {
      expect(body).not.toHaveProperty("reasoning_effort");
      expect(body).not.toHaveProperty("extra_body"); // unlike the Vertex adapter, no thinking-disable fragment
      expect(body).toMatchObject({ model, max_tokens: 4096 });
    }
    expect(row.recalled).toEqual([row.chosenContent]);
  });

  it("Groq GPT-OSS serializes low effort but keeps 4096 for mandatory thinking", async () => {
    const model = "openai/gpt-oss-120b";
    seedEffortCatalog("groq", model);
    const row = await runRecall("groq", model);
    expect(row.effort).toBe("yes");
    expect(row.urls).toEqual(["https://api.groq.com/openai/v1/chat/completions"]);
    expect(row.selectors).toMatchObject([{ model, reasoning_effort: "low", max_tokens: 4096 }]);
    expect(row.recalled).toEqual([row.chosenContent]);
  });

  it.each([
    ["deepseek", "deepseek-chat", "https://api.deepseek.com/v1/chat/completions"],
    ["zai", "glm-5.3-flash", "https://api.z.ai/api/paas/v4/chat/completions"]
  ] as const)("direct %s resolves without a catalog cache and caps selector output at 256 tokens", async (vendor, model, url) => {
    const row = await runRecall(vendor, model);
    expect(row.effort).toBe("unknown");
    expect(row.urls).toEqual([url]);
    expect(row.selectors).toMatchObject([{ model, max_tokens: 256 }]);
    expect(row.selectors[0]).not.toHaveProperty("reasoning_effort");
    expect(row.recalled).toEqual([row.chosenContent]);
  });
});
