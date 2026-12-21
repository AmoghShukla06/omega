import { describe, expect, it } from "vitest";
import { chatCompletionsModel, runAgent, tool } from "../framework.js";
import type { ModelRequest } from "../types.js";
import { startFakeOpenAIServer } from "./fake-openai-server.js";

const add = tool({ name: "add", description: "Add two numbers.", inputSchema: { a: "number", b: "number" }, execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b }) });
const request = (text: string): ModelRequest => ({ agent: { id: "a", name: "a", instructions: "", model: "m" }, messages: [{ role: "user", content: text }], tools: [], modalities: ["text"] });

describe("startFakeOpenAIServer", () => {
  for (const streaming of ["auto", "off"] as const) {
    it(`drives chatCompletionsModel (streaming: ${streaming})`, async () => {
      const server = await startFakeOpenAIServer({
        turns: [
          { toolCalls: [{ id: "call_1", name: "add", arguments: { a: 20, b: 22 } }], usage: { inputTokens: 11, outputTokens: 4 } },
          (body) => ({ content: `The sum is ${(JSON.parse(String((body.messages as { content: string }[]).at(-1)!.content)) as { sum: number }).sum}.`, usage: { inputTokens: 30, outputTokens: 6 } })
        ]
      });
      try {
        expect(server.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
        const model = chatCompletionsModel({ id: "local", model: "fake-model", baseUrl: server.baseUrl, apiKey: "test-key" });
        const result = await runAgent({ name: "Math", instructions: "Use add.", model: model.id, tools: [add] }, "20 + 22?", { providers: [model], streaming });
        expect(result.content).toBe("The sum is 42.");
        expect(result.toolResults.map((r) => [r.name, r.ok, r.content])).toEqual([["add", true, { sum: 42 }]]);
        expect(result.usage?.inputTokens).toBe(41);
        expect(server.requests).toHaveLength(2);
        expect(server.requests[0]!.path).toBe("/v1/chat/completions");
        expect(server.requests[0]!.headers.authorization).toBe("Bearer test-key");
        expect(server.requests[0]!.body.model).toBe("fake-model");
        expect(Boolean(server.requests[0]!.body.stream)).toBe(streaming === "auto");
        expect(server.requests[0]!.body.tools.map((item: { function: { name: string } }) => item.function.name)).toEqual(["add"]);
      } finally {
        await server.close();
      }
    });
  }

  it("answers every request past the scripted turns from `fallback`", async () => {
    const server = await startFakeOpenAIServer({ turns: [{ content: "first" }], fallback: (_body, n) => ({ content: `request ${n}` }) });
    try {
      const model = chatCompletionsModel({ id: "local", model: "m", baseUrl: server.baseUrl });
      expect((await model.generate(request("1"))).content).toBe("first");
      for (const n of [2, 3, 9]) expect((await model.generate(request(String(n)))).content).toBe(n === 9 ? "request 4" : `request ${n}`);
    } finally {
      await server.close();
    }
  });

  it("fails a scripted request, reports an exhausted script, and answers 404 off its route", async () => {
    const server = await startFakeOpenAIServer({ turns: [{ status: 429, error: "slow down" }] });
    try {
      // Opt out of default 429 retry so turn 1 rejects directly instead of advancing to turn 2 (exhausted script).
      const model = chatCompletionsModel({ id: "local", model: "m", baseUrl: server.baseUrl, retry: false });
      await expect(model.generate(request("1"))).rejects.toThrow(/429[\s\S]*slow down/);
      await expect(model.generate(request("2"))).rejects.toThrow(/500[\s\S]*fake OpenAI server: script exhausted at request 2 \(1 scripted\)/);
      const other = await fetch(`${server.baseUrl}/models`);
      expect(other.status).toBe(404);
      expect(await other.json()).toEqual({ error: { message: "fake OpenAI server: no route for GET /v1/models" } });
    } finally {
      await server.close();
    }
  });

  it("answers a non-streamed turn with the Chat Completions body, ids numbered per request", async () => {
    const server = await startFakeOpenAIServer({ turns: [{ content: "hi" }, { status: 503 }] });
    try {
      const post = (body: unknown) => fetch(`${server.baseUrl}/chat/completions`, { method: "POST", body: JSON.stringify(body) });
      expect(await (await post({ model: "m" })).json()).toEqual({
        id: "chatcmpl-fake-1",
        object: "chat.completion",
        model: "m",
        choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }]
      });
      const failed = await post({ model: "m" });
      expect(failed.status).toBe(503);
      expect(await failed.json()).toEqual({ error: { message: "scripted HTTP 503" } });
    } finally {
      await server.close();
    }
  });
});
