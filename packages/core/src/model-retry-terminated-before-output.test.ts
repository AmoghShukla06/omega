// a relay answered 200 and then closed the socket before the stream carried any model output. undici's
// fetch fails the body read with `TypeError: terminated` (cause `SocketError` UND_ERR_SOCKET "other side closed").
// Nothing was delivered, so the retry wrapper sends the stream again within its budget, as the reference Python client
// (and the OpenAI SDK under it) does. Once any output was streamed, or for a timeout, an abort or a veto, it stays final.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chatCompletionsModel } from "./framework.js";
import { globalModelFetch } from "./model-http-fetch.js";
import { createRetryingModelProvider, isModelTransportFinal } from "./model-retry.js";
import { collectModelStream } from "./streaming.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "./types.js";

const request = { messages: [{ role: "user", content: "hi" }], tools: [] } as unknown as ModelRequest;

const frame = (delta: Record<string, unknown>, finish: string | null = null): string =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const okStream = `${frame({ role: "assistant", content: "ok" }, "stop")}data: [DONE]\n\n`;

type Step = () => Promise<Response>;

function scripted(...steps: Step[]): { fetch: typeof fetch; sent: () => number } {
  let sent = 0;
  const fetchImpl = (async () => {
    const step = steps[Math.min(sent, steps.length - 1)]!;
    sent += 1;
    return step();
  }) as unknown as typeof fetch;
  return { fetch: fetchImpl, sent: () => sent };
}

const sse = (body: string): Step => async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });

/** undici's body error when the socket closes mid-body: `terminated`, cause a SocketError. */
function terminated(code = "UND_ERR_SOCKET", message = "other side closed", name = "SocketError"): TypeError {
  return new TypeError("terminated", { cause: Object.assign(new Error(message), { code, name }) });
}

/** A 200 SSE answer that sends `first` (maybe nothing) and then fails its body with `error`. */
function cut(first: string, error: () => unknown = () => terminated()): Step {
  return async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        if (first !== "") controller.enqueue(new TextEncoder().encode(first));
      },
      pull(controller) {
        controller.error(error());
      }
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
}

function chat(fetchImpl: typeof fetch): ModelProvider {
  return chatCompletionsModel({ id: "ab-model", baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKey: "k", fetch: fetchImpl });
}

/**
 * The AutomationBench arm's wrapper (bench/automationbench/omega_agent.ts), with sleeps stubbed. It is an Omega client, so
 * it opts in to the stream-cut resend grant; the core default is off (model-retry-stream-cut-grant.test.ts).
 */
function benchRetrying(provider: ModelProvider, retries: number[], maxRetries = 8): ModelProvider {
  return createRetryingModelProvider(provider, {
    maxRetries, totalRetryBudgetMs: 600_000, jitter: "full", random: () => 0, sleep: async () => {}, resendStreamCutBeforeOutput: true,
    onRetry: ({ attempt }) => retries.push(attempt)
  });
}

async function drain(stream: AsyncIterable<ModelStreamEvent>): Promise<{ deltas: string[]; error: unknown }> {
  const deltas: string[] = [];
  try {
    for await (const event of stream) if (event.kind === "model.stream.delta") deltas.push(String((event as { content?: unknown }).content));
    return { deltas, error: undefined };
  } catch (error) {
    return { deltas, error };
  }
}

describe("a stream whose socket closed after the headers and before any output is sent again", () => {
  it("terminated before the first frame: retried, and the replacement streams", async () => {
    const transport = scripted(cut(""), sse(okStream));
    const retries: number[] = [];
    const response = await collectModelStream(benchRetrying(chat(transport.fetch), retries).stream!(request));
    expect(response.content).toBe("ok");
    expect(transport.sent()).toBe(2);
    expect(retries).toEqual([1]);
  });

  it("terminated after only the role frame (no content, no tool call): retried", async () => {
    const transport = scripted(cut(frame({ role: "assistant" })), sse(okStream));
    const retries: number[] = [];
    const response = await collectModelStream(benchRetrying(chat(transport.fetch), retries).stream!(request));
    expect(response.content).toBe("ok");
    expect(transport.sent()).toBe(2);
    expect(retries).toEqual([1]);
  });

  it("ECONNRESET on the body before any output: retried", async () => {
    const transport = scripted(cut("", () => terminated("ECONNRESET", "read ECONNRESET", "Error")), sse(okStream));
    const retries: number[] = [];
    const response = await collectModelStream(benchRetrying(chat(transport.fetch), retries).stream!(request));
    expect(response.content).toBe("ok");
    expect(retries).toEqual([1]);
  });

  it.each([[2, 3, [1, 2]], [8, 4, [1, 2, 3]]] as const)("is bounded: maxRetries %i gives min(3, maxRetries) resends (%i sends), then the error is final", async (maxRetries, sends, attempts) => {
    const transport = scripted(cut(""));
    const retries: number[] = [];
    const { error } = await drain(benchRetrying(chat(transport.fetch), retries, maxRetries).stream!(request));
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe("terminated");
    expect(isModelTransportFinal(error)).toBe(true);
    expect(transport.sent()).toBe(sends);
    expect(retries).toEqual(attempts);
  });

  describe("on a real socket through Omega's default fetch (globalModelFetch, Node's undici)", () => {
    let server: Server;
    let base = "";
    let requests = 0;
    beforeAll(async () => {
      server = createServer((req, res) => {
        requests += 1;
        req.resume();
        req.on("end", () => {
          res.writeHead(200, { "content-type": "text/event-stream" });
          if (requests === 1) {
            res.flushHeaders();
            setTimeout(() => req.socket.destroy(), 20);
            return;
          }
          res.end(okStream);
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    });
    afterAll(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it("headers then a closed socket: retried, and the replacement streams", async () => {
      const retries: number[] = [];
      const provider = benchRetrying(chatCompletionsModel({ id: "ab-model", baseUrl: base, model: "m", apiKey: "k", fetch: globalModelFetch() }), retries);
      const response = await collectModelStream(provider.stream!(request));
      expect(response.content).toBe("ok");
      expect(requests).toBe(2);
      expect(retries).toEqual([1]);
    });
  });
});

describe("guards: what stays final", () => {
  it("a stream cut after a content delta is not sent again", async () => {
    const transport = scripted(cut(frame({ role: "assistant", content: "partial" })), sse(okStream));
    const retries: number[] = [];
    const { deltas, error } = await drain(benchRetrying(chat(transport.fetch), retries).stream!(request));
    expect(error).toBeDefined();
    expect(deltas).toEqual(["partial"]);
    expect(transport.sent()).toBe(1);
    expect(retries).toEqual([]);
  });

  it("a stream cut after a tool-call frame is not sent again", async () => {
    const tool = frame({ tool_calls: [{ index: 0, id: "t1", type: "function", function: { name: "step", arguments: "" } }] });
    const transport = scripted(cut(tool), sse(okStream));
    const retries: number[] = [];
    const { error } = await drain(benchRetrying(chat(transport.fetch), retries).stream!(request));
    expect(error).toBeDefined();
    expect(transport.sent()).toBe(1);
    expect(retries).toEqual([]);
  });

  it("a body timeout (UND_ERR_BODY_TIMEOUT) before any output is not sent again", async () => {
    const transport = scripted(cut("", () => new TypeError("terminated", { cause: Object.assign(new Error("Body Timeout Error"), { code: "UND_ERR_BODY_TIMEOUT", name: "BodyTimeoutError" }) })), sse(okStream));
    const retries: number[] = [];
    const { error } = await drain(benchRetrying(chat(transport.fetch), retries).stream!(request));
    expect(error).toBeDefined();
    expect(transport.sent()).toBe(1);
    expect(retries).toEqual([]);
  });

  it("an abort whose cause names a closed socket is not sent again", async () => {
    const abort = (): unknown => Object.assign(new Error("stopped", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) }), { name: "AbortError" });
    const transport = scripted(cut("", abort), sse(okStream));
    const retries: number[] = [];
    const { error } = await drain(benchRetrying(chat(transport.fetch), retries).stream!(request));
    expect(error).toBeDefined();
    expect(transport.sent()).toBe(1);
    expect(retries).toEqual([]);
  });

  it("an explicit replaySafe: false on the body error still vetoes the resend", async () => {
    const transport = scripted(cut("", () => Object.assign(terminated(), { replaySafe: false })), sse(okStream));
    const retries: number[] = [];
    const { error } = await drain(benchRetrying(chat(transport.fetch), retries).stream!(request));
    expect(error).toBeDefined();
    expect(transport.sent()).toBe(1);
    expect(retries).toEqual([]);
  });

  it("generate: a body cut after the headers is not sent again (the rule as it stands)", async () => {
    const answer = JSON.stringify({ id: "x", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
    const body = (): Step => async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(answer.slice(0, 20))); },
      pull(controller) { controller.error(terminated()); }
    }), { status: 200, headers: { "content-type": "application/json" } });
    const transport = scripted(body(), async () => new Response(answer, { status: 200, headers: { "content-type": "application/json" } }));
    const retries: number[] = [];
    await expect(benchRetrying(chat(transport.fetch), retries).generate(request)).rejects.toBeDefined();
    expect(transport.sent()).toBe(1);
    expect(retries).toEqual([]);
  });
});
