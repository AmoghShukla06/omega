import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, createRetryingModelProvider, isRetryingModelProvider, type ModelProvider, type ModelRequest } from "@omega/core";
import { withChatLineModelRetry } from "./line-model-retry.js";

/**
 * A local proxy that takes a request and then drops the connection before answering, as a restarting proxy does.
 * A custom provider (models.json) is built bare, so line and headless chat failed the turn with "fetch failed".
 */
describe("line and headless chat retry a dropped connection to a custom provider", () => {
  let server: Server;
  let baseUrl = "";
  let dropFirst = 0;
  let received = 0;

  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        received += 1;
        if (received <= dropFirst) {
          setTimeout(() => request.socket.destroy(), 50);
          return;
        }
        const chunk = { id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }] };
        if (/"stream":\s*true/u.test(body)) {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ id: "c", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
  beforeEach(() => {
    received = 0;
    dropFirst = 1;
  });

  const custom = (): ModelProvider => new ChatCompletionsCompatibleProvider({ id: "m", model: "m", baseUrl, apiKey: "placeholder-key" });
  const request = { agent: { name: "line", instructions: "", model: "m" }, messages: [{ role: "user", content: "hi" }], tools: [] } as unknown as ModelRequest;
  const streamed = async (provider: ModelProvider): Promise<string> => {
    let kinds = "";
    for await (const event of provider.stream!(request)) {
      if (event.kind === "model.stream.completed") kinds = "completed";
    }
    return kinds;
  };

  it("without it, the dropped request fails the call with fetch failed", async () => {
    await expect(streamed(custom())).rejects.toThrow(/fetch failed/u);
    expect(received).toBe(1);
  });

  it("with it, the request is sent again and the call answers", async () => {
    const provider = withChatLineModelRetry(custom(), ["chat", "--json"], {});
    expect(isRetryingModelProvider(provider)).toBe(true);
    await expect(streamed(provider)).resolves.toBe("completed");
    expect(received).toBe(2);
  });

  it("rides out a proxy that drops five requests in a row, and gives up after six resends", async () => {
    const sleep = async (): Promise<void> => {};
    dropFirst = 5;
    await expect(streamed(withChatLineModelRetry(custom(), [], {}, { sleep }))).resolves.toBe("completed");
    expect(received).toBe(6);

    received = 0;
    dropFirst = Number.POSITIVE_INFINITY;
    await expect(streamed(withChatLineModelRetry(custom(), [], {}, { sleep }))).rejects.toThrow(/fetch failed/u);
    expect(received).toBe(7);
  });

  it("keeps a provider that already retries, and stays off with --max-retries 0 or OMEGA_MODEL_RETRY=off", () => {
    const retrying = createRetryingModelProvider(custom(), { maxRetries: 6 });
    expect(withChatLineModelRetry(retrying, [], {})).toBe(retrying);
    const bare = custom();
    expect(withChatLineModelRetry(bare, ["chat", "--max-retries", "0"], {})).toBe(bare);
    expect(withChatLineModelRetry(bare, [], { OMEGA_MODEL_RETRY: "off" })).toBe(bare);
  });
});
