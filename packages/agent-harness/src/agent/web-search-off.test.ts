// A profile with web search off leaves the provider's own web_search server tool out and never searches silently: on a route
// that searches on every request it is refused before any request. Fixture providers only, never live inference.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, ChatCompletionsCompatibleProvider, type ModelProvider } from "@omega/core";
import { fullProfile, type HarnessProfile } from "./profiles.js";
import { createHarnessAgent } from "./create-harness-agent.js";

type Body = { readonly [key: string]: unknown };
const roots: string[] = [];
const workdir = (): string => { const dir = mkdtempSync(join(tmpdir(), "harness-search-off-")); roots.push(dir); return dir; };
afterEach(() => { agents.length = 0; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const OPENROUTER = "https://openrouter.ai/api/v1";
// The fixtures answer one JSON body, so the provider's streaming path is hidden and it generates.
const agents: Array<{ readonly deniedTools?: unknown }> = [];
const withoutStream = (inner: object): ModelProvider => new Proxy(inner, {
  get(target, property) {
    if (property === "stream") return undefined;
    const value = Reflect.get(target, property, target);
    if (property === "generate" && typeof value === "function") {
      return (request: { agent?: { deniedTools?: unknown } }) => { if (request.agent !== undefined) agents.push(request.agent); return value.call(target, request); };
    }
    return typeof value === "function" ? value.bind(target) : value;
  },
  has: (target, property) => property !== "stream" && Reflect.has(target, property)
}) as ModelProvider;

function anthropic() {
  const sent: Body[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)) as Body);
    return Response.json({ id: "m", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "Done." }], stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 20 } });
  }) as unknown as typeof fetch;
  const provider = new AnthropicMessagesProvider({ id: "anthropic:claude-sonnet-4-5", model: "claude-sonnet-4-5", authMode: "apiKey", token: () => "sk-ant-api03-x", fetch: fetchImpl });
  return { sent, provider: withoutStream(provider) };
}
function openRouter(model: string) {
  const sent: Body[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)) as Body);
    return Response.json({ id: "c", object: "chat.completion", model, choices: [{ index: 0, message: { role: "assistant", content: "Done." }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  }) as unknown as typeof fetch;
  const provider = new ChatCompletionsCompatibleProvider({ id: "openrouter", model, baseUrl: OPENROUTER, apiKey: "k", fetch: fetchImpl } as never);
  return { sent, provider: withoutStream(provider) };
}
const run = (profile: HarnessProfile, provider: ModelProvider) =>
  createHarnessAgent({ profile, provider, env: {}, sandboxKind: "local" }).runTask({ taskId: "search-off", goal: "Reply Done.", workdir: workdir() });
const serverSearch = (body: Body | undefined) => ((body?.["tools"] ?? []) as Array<{ type?: string; name?: string }>).filter((tool) => String(tool.type ?? "").startsWith("web_search"));

describe("a profile with web search off", () => {
  it("does not send the Anthropic web_search server tool", async () => {
    const { sent, provider } = anthropic();
    expect((await run(fullProfile({ webSearch: false, maxTurns: 4 }), provider)).status).toBe("completed");
    expect(serverSearch(sent[0])).toEqual([]);
  });
  it("sends a web_search tool when web search is on (the profile's own tool, which shadows the server tool of the same name)", async () => {
    const { sent, provider } = anthropic();
    expect((await run(fullProfile({ webSearch: true, maxTurns: 4 }), provider)).status).toBe("completed");
    expect(((sent[0]?.["tools"] ?? []) as Array<{ name?: string }>).some((tool) => tool.name === "web_search")).toBe(true);
  });
  it("keeps the default web_fetch server tool", async () => {
    const { sent, provider } = anthropic();
    await run(fullProfile({ webSearch: false, maxTurns: 4 }), provider);
    expect(((sent[0]?.["tools"] ?? []) as Array<{ type?: string }>).some((tool) => String(tool.type ?? "").startsWith("web_fetch"))).toBe(true);
  });
  it("does not add deniedTools to the agent it runs", async () => {
    const { provider } = anthropic();
    await run(fullProfile({ webSearch: false, maxTurns: 4 }), provider);
    expect(agents.length).toBeGreaterThan(0);
    for (const agent of agents) expect(agent.deniedTools ?? []).not.toContain("web_search");
  });
  it("is refused before any request on an OpenRouter :online route", async () => {
    const { sent, provider } = openRouter("x/y:online");
    const result = await run(fullProfile({ webSearch: false, maxTurns: 4 }), provider);
    expect(sent).toHaveLength(0);
    expect(result.status).not.toBe("completed");
    expect(result.failureCode).toBe("runtime_error:DeniedToolUnavailableError");
    expect(result.error).toContain("online_model");
  });
  it("runs on a normal OpenRouter route", async () => {
    const { sent, provider } = openRouter("x/y");
    expect((await run(fullProfile({ webSearch: false, maxTurns: 4 }), provider)).status).toBe("completed");
    expect(sent.length).toBeGreaterThan(0);
  });
});
