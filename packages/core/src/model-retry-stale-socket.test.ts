// a model call that reuses a kept-alive socket the server closed during an idle gap fails with
// `fetch failed`, cause UND_ERR_SOCKET "other side closed", before any response byte. Recorded twice on the
// RSI demo a live run (DeepSeek through an OpenAI-compatible relay, ~18 s idle). The shipped retry wrapper
// must send such a call again; a socket that closes after the response began must stay final.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { gatewayModel } from "./framework.js";
import { createRetryingModelProvider, isModelTransportFinal, type ModelRetryInfo, type ModelRetryOptions } from "./model-retry.js";
import { AnthropicMessagesProvider, withRefusedRetry } from "./models.js";
import { collectModelStream } from "./streaming.js";
import type { ModelProvider, ModelRequest } from "./types.js";

/** The idle gap after an answer: long enough for the client to pool the kept-alive socket (the demo's was ~18 s). */
const idle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));

const request = { messages: [{ role: "user", content: "hi" }], tools: [] } as unknown as ModelRequest;

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

interface StaleServer {
  readonly base: string;
  /** Requests that reached the server, dropped ones included. */
  readonly received: () => number;
  /** Requests the server dropped by closing their reused socket. */
  readonly dropped: () => number;
}

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/**
 * A keep-alive HTTP server that answers the first request on each connection, then treats the connection as
 * idle-expired: the next request that arrives on it is dropped by closing the socket without a response byte.
 * That is the race a real server's keep-alive timeout loses against a client reusing the pooled socket.
 */
async function staleKeepAliveServer(answer: Handler): Promise<StaleServer> {
  const perSocket = new WeakMap<Socket, number>();
  let received = 0;
  let dropped = 0;
  const server = createServer({ keepAlive: true, keepAliveTimeout: 60_000 }, (req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      received += 1;
      const socket = req.socket;
      const seen = perSocket.get(socket) ?? 0;
      perSocket.set(socket, seen + 1);
      if (seen >= 1) {
        dropped += 1;
        socket.destroy(); // the idle socket is gone: no status line, no header, no body byte
        return;
      }
      answer(req, res, body);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    received: () => received,
    dropped: () => dropped
  };
}

const chatCompletion = JSON.stringify({
  id: "chatcmpl-1", object: "chat.completion", created: 0, model: "m",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
});

const chatChunks = [
  { id: "chatcmpl-1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] },
  { id: "chatcmpl-1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
];

const anthropicMessage = JSON.stringify({
  id: "msg_1", type: "message", role: "assistant", model: "m",
  content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 }
});

const anthropicEvents: Array<[string, unknown]> = [
  ["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }],
  ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
  ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }],
  ["content_block_stop", { type: "content_block_stop", index: 0 }],
  ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }],
  ["message_stop", { type: "message_stop" }]
];

function answerChat(_req: IncomingMessage, res: ServerResponse, body: string): void {
  if ((JSON.parse(body) as { stream?: boolean }).stream === true) {
    res.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
    res.end(`${chatChunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`);
    return;
  }
  res.writeHead(200, { "content-type": "application/json", connection: "keep-alive" });
  res.end(chatCompletion);
}

function answerAnthropic(_req: IncomingMessage, res: ServerResponse, body: string): void {
  if ((JSON.parse(body) as { stream?: boolean }).stream === true) {
    res.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
    res.end(anthropicEvents.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""));
    return;
  }
  res.writeHead(200, { "content-type": "application/json", connection: "keep-alive" });
  res.end(anthropicMessage);
}

/** The shipped OpenAI-compatible provider (`gatewayModel`, as the demo uses it), default fetch. */
function chatProvider(base: string): ModelProvider {
  return gatewayModel({ id: "gateway", model: "m", env: { OMEGA_MODEL_BASE_URL: `${base}/v1`, OMEGA_MODEL_API_KEY: "test-key" } });
}

/** The shipped Anthropic provider, default fetch. */
function anthropicProvider(base: string): ModelProvider {
  return new AnthropicMessagesProvider({
    id: "anthropic", model: "m", baseUrl: base, authMode: "apiKey", token: () => "test-key", maxTokens: 64,
    promptCaching: false, serverTools: false, contextManagement: false, strictTools: false, citations: false
  });
}

const routes = [
  { name: "OpenAI-compatible (gatewayModel)", answer: answerChat, build: chatProvider },
  { name: "Anthropic Messages", answer: answerAnthropic, build: anthropicProvider }
] as const;

function retrying(provider: ModelProvider, retries: number[]): ModelProvider {
  return createRetryingModelProvider(provider, { maxRetries: 3, sleep: async () => {}, onRetry: ({ attempt }) => retries.push(attempt) });
}

function textOf(response: { content?: unknown }): string {
  const content = response.content;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((part) => (part as { text?: string }).text ?? "").join("") : "";
}

describe("model retry: a stale kept-alive socket closed before any response byte", () => {
  for (const route of routes) {
    it(`${route.name} generate: the second call on the server-closed idle socket is sent again and succeeds`, async () => {
      const server = await staleKeepAliveServer(route.answer);
      const retries: number[] = [];
      const provider = retrying(route.build(server.base), retries);
      expect(textOf(await provider.generate(request))).toBe("ok");
      await idle();
      const second = await provider.generate(request).then(
        (response) => ({ ok: true as const, text: textOf(response) }),
        (error: unknown) => ({ ok: false as const, code: (error as { cause?: { code?: string } }).cause?.code, message: String(error) })
      );
      expect(second).toEqual({ ok: true, text: "ok" });
      expect(server.dropped()).toBe(1);
      expect(server.received()).toBe(3);
      expect(retries).toEqual([1]);
    });

    it(`${route.name} stream: the second call on the server-closed idle socket is sent again and succeeds`, async () => {
      const server = await staleKeepAliveServer(route.answer);
      const retries: number[] = [];
      const provider = retrying(route.build(server.base), retries);
      expect(textOf(await collectModelStream(provider.stream!(request)))).toBe("ok");
      await idle();
      const second = await collectModelStream(provider.stream!(request)).then(
        (response) => ({ ok: true as const, text: textOf(response) }),
        (error: unknown) => ({ ok: false as const, code: (error as { cause?: { code?: string } }).cause?.code, message: String(error) })
      );
      expect(second).toEqual({ ok: true, text: "ok" });
      expect(server.dropped()).toBe(1);
      expect(server.received()).toBe(3);
      expect(retries).toEqual([1]);
    });
  }
});

/** A server whose every answer starts (status line and headers, part of the body) and then loses its socket. */
async function cutAfterResponseServer(partial: (body: string, res: ServerResponse) => void): Promise<{ base: string; received: () => number }> {
  let received = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      received += 1;
      partial(body, res);
      res.flushHeaders();
      setTimeout(() => req.socket.destroy(), 20);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received: () => received };
}

function partialChat(body: string, res: ServerResponse): void {
  const stream = (JSON.parse(body) as { stream?: boolean }).stream === true;
  res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json", "content-length": "100000" });
  res.write(stream ? `data: ${JSON.stringify(chatChunks[0])}\n\n` : chatCompletion.slice(0, 40));
}

function partialAnthropic(body: string, res: ServerResponse): void {
  const stream = (JSON.parse(body) as { stream?: boolean }).stream === true;
  res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json", "content-length": "100000" });
  res.write(stream
    ? anthropicEvents.slice(0, 3).map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("")
    : anthropicMessage.slice(0, 40));
}

describe("model retry: a socket that closes after response bytes stays final", () => {
  const cut = [
    { name: "OpenAI-compatible (gatewayModel)", partial: partialChat, build: chatProvider },
    { name: "Anthropic Messages", partial: partialAnthropic, build: anthropicProvider }
  ] as const;
  for (const route of cut) {
    it(`${route.name} generate: not sent again once the response began`, async () => {
      const server = await cutAfterResponseServer(route.partial);
      const retries: number[] = [];
      const provider = retrying(route.build(server.base), retries);
      await expect(provider.generate(request)).rejects.toBeDefined();
      expect(server.received()).toBe(1);
      expect(retries).toEqual([]);
    });

    it(`${route.name} stream: not sent again once streamed output arrived`, async () => {
      const server = await cutAfterResponseServer(route.partial);
      const retries: number[] = [];
      const provider = retrying(route.build(server.base), retries);
      await expect(collectModelStream(provider.stream!(request))).rejects.toBeDefined();
      expect(server.received()).toBe(1);
      expect(retries).toEqual([]);
    });
  }
});

/** The wrapping Omega's own clients use (connection-class backoff on). No sleep is injected unless `extra` sets one. */
function shippedRetry(provider: ModelProvider, infos: ModelRetryInfo[], extra: Partial<ModelRetryOptions> = {}): ModelProvider {
  return createRetryingModelProvider(provider, withRefusedRetry({
    totalRetryBudgetMs: 600_000, jitter: "full", resendStreamCutBeforeOutput: true, resendGatewayErrorStatus: true, connectionBackoff: {},
    onRetry: (info: ModelRetryInfo) => { infos.push(info); }, ...extra
  } as ModelRetryOptions));
}

/** A server that closes the socket of every request before any response byte, on fresh connections too. */
async function resetEveryRequestServer(): Promise<{ base: string; received: () => number }> {
  let received = 0;
  const server = createServer({ keepAlive: true, keepAliveTimeout: 60_000 }, (req) => {
    req.on("data", () => undefined);
    req.on("end", () => {
      received += 1;
      req.socket.destroy();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received: () => received };
}

describe("model retry: under the shipped connection-class backoff, a stale socket is sent again at once", () => {
  for (const route of routes) {
    for (const mode of ["generate", "stream"] as const) {
      it(`${route.name} ${mode}: with a real sleep, the call on the server-closed idle socket returns well under the 1 s floor`, async () => {
        const server = await staleKeepAliveServer(route.answer);
        const infos: ModelRetryInfo[] = [];
        const provider = shippedRetry(route.build(server.base), infos);
        const send = () => (mode === "generate" ? provider.generate(request) : collectModelStream(provider.stream!(request)));
        expect(textOf(await send())).toBe("ok");
        await idle();
        const started = performance.now();
        expect(textOf(await send())).toBe("ok");
        const elapsedMs = performance.now() - started;
        expect(server.dropped()).toBe(1);
        expect(server.received()).toBe(3);
        expect(infos.map((info) => info.connectionClass)).toEqual(["reset"]);
        expect(infos[0]!.delayMs).toBeLessThanOrEqual(50);
        expect(elapsedMs).toBeLessThan(400);
      });

      it(`${route.name} ${mode}: a server that closes every request still gets 4 sends, and only the first wait is shortened`, async () => {
        const server = await resetEveryRequestServer();
        const infos: ModelRetryInfo[] = [];
        const waits: number[] = [];
        const provider = shippedRetry(route.build(server.base), infos, { random: () => 0.5, sleep: async (ms: number) => { waits.push(ms); } });
        const outcome = await (mode === "generate" ? provider.generate(request) : collectModelStream(provider.stream!(request))).then(
          () => undefined,
          (error: unknown) => error
        );
        expect(isModelTransportFinal(outcome)).toBe(true);
        expect(server.received()).toBe(4);
        expect(infos.map((info) => info.connectionClass)).toEqual(["reset", "reset", "reset"]);
        // 0-50 ms for the first resend, then the floor schedule unchanged: 2 s and 4 s plus half of the same random share.
        expect(infos.map((info) => info.delayMs)).toEqual([25, 2_500, 5_000]);
        expect(waits).toEqual([25, 2_500, 5_000]);
      });
    }
  }
});
