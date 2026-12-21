// both sides of the line. A request whose socket closed or reset before any response arrived is sent
// again by the retry wrapper (bounded by its budget); once a response began, or for any later request of the same
// attempt, it is not.
import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gatewayModel } from "./framework.js";
import { withModelFallbacks } from "./model-fallbacks.js";
import { modelCall } from "./model-call-deadline.js";
import { isModelRequestClosedBeforeResponse } from "./model-no-send.js";
import { createRetryingModelProvider, isModelTransportFinal } from "./model-retry.js";
import { collectModelStream } from "./streaming.js";
import type { ModelProvider, ModelRequest } from "./types.js";

const request = { messages: [{ role: "user", content: "hi" }], tools: [] } as unknown as ModelRequest;

const answer = JSON.stringify({
  id: "chatcmpl-1", object: "chat.completion", created: 0, model: "m",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
});

/** What undici's fetch rejects with when a socket closes before the response: `fetch failed`, cause carrying a code. */
function fetchFailed(code: string | undefined, message = "other side closed"): TypeError {
  const cause = Object.assign(new Error(message), code === undefined ? {} : { code });
  if (code === "UND_ERR_SOCKET") cause.name = "SocketError";
  return new TypeError("fetch failed", { cause });
}

type Step = () => Promise<Response>;

/** A fetch that plays `steps` in order (the last one repeats) and counts the requests it was sent. */
function scripted(...steps: Step[]): { fetch: typeof fetch; sent: () => number } {
  let sent = 0;
  const fetchImpl = (async () => {
    const step = steps[Math.min(sent, steps.length - 1)]!;
    sent += 1;
    return step();
  }) as unknown as typeof fetch;
  return { fetch: fetchImpl, sent: () => sent };
}

const ok: Step = async () => new Response(answer, { status: 200, headers: { "content-type": "application/json" } });
const closes = (code: string | undefined, message?: string): Step => async () => { throw fetchFailed(code, message); };

function chat(fetchImpl: typeof fetch, retry?: boolean): ModelProvider {
  return gatewayModel({
    id: "gateway",
    model: "m",
    env: { OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1", OMEGA_MODEL_API_KEY: "k" },
    fetch: fetchImpl,
    ...(retry === undefined ? {} : { retry })
  });
}

function retrying(provider: ModelProvider, retries: number[], maxRetries = 3): ModelProvider {
  return createRetryingModelProvider(provider, { maxRetries, sleep: async () => {}, onRetry: ({ attempt }) => retries.push(attempt) });
}

describe("a socket closed before any response byte is sent again", () => {
  for (const [label, code, message] of [
    ["UND_ERR_SOCKET \"other side closed\"", "UND_ERR_SOCKET", "other side closed"],
    ["ECONNRESET", "ECONNRESET", "read ECONNRESET"],
    ["EPIPE", "EPIPE", "write EPIPE"],
    ["ERR_SOCKET_CLOSED", "ERR_SOCKET_CLOSED", "Socket is closed"],
    ["a code-less \"other side closed\"", undefined, "other side closed"]
  ] as const) {
    it(`generate: ${label} on the attempt's only request is retried and succeeds`, async () => {
      const transport = scripted(closes(code, message), ok);
      const retries: number[] = [];
      const response = await retrying(chat(transport.fetch), retries).generate(request);
      expect(response.content).toBe("ok");
      expect(transport.sent()).toBe(2);
      expect(retries).toEqual([1]);
    });
  }

  it("stream: a socket closed before the response is retried and the replacement streams", async () => {
    const sse = `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
    const transport = scripted(closes("UND_ERR_SOCKET"), async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }));
    const retries: number[] = [];
    const response = await collectModelStream(retrying(chat(transport.fetch), retries).stream!(request));
    expect(response.content).toBe("ok");
    expect(transport.sent()).toBe(2);
    expect(retries).toEqual([1]);
  });

  it("is bounded by the retry budget: maxRetries + 1 sends, then the error is final", async () => {
    const transport = scripted(closes("UND_ERR_SOCKET"));
    const retries: number[] = [];
    const error = await retrying(chat(transport.fetch), retries, 2).generate(request).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TypeError);
    expect(((error as Error).cause as { code?: string }).code).toBe("UND_ERR_SOCKET");
    expect(isModelTransportFinal(error)).toBe(true);
    expect(transport.sent()).toBe(3);
    expect(retries).toEqual([1, 2]);
  });

  it("is bounded by totalRetryBudgetMs: a wait beyond the remainder is not taken", async () => {
    const transport = scripted(closes("ECONNRESET"));
    const provider = createRetryingModelProvider(chat(transport.fetch), { totalRetryBudgetMs: 700, baseDelayMs: 500, jitter: "none", sleep: async () => {} });
    await expect(provider.generate(request)).rejects.toBeInstanceOf(TypeError);
    // 500 ms is spent on the first wait; the second (1000 ms) exceeds the 200 ms left.
    expect(transport.sent()).toBe(2);
  });
});

/** A 200 whose body sends `first` and then fails as a socket closed mid-body does in undici (`terminated`). */
function cutBody(first: string, contentType: string): Step {
  return async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(first));
      },
      pull(controller) {
        controller.error(new TypeError("terminated", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET", name: "SocketError" }) }));
      }
    });
    return new Response(body, { status: 200, headers: { "content-type": contentType } });
  };
}

describe("a socket closed after a response began, or not before the only request, stays final", () => {
  it("generate: a body cut after the headers is not sent again", async () => {
    const transport = scripted(cutBody(answer.slice(0, 30), "application/json"), ok);
    const retries: number[] = [];
    await expect(retrying(chat(transport.fetch), retries).generate(request)).rejects.toBeDefined();
    expect(transport.sent()).toBe(1);
    expect(retries).toEqual([]);
  });

  it("stream: a stream cut after streamed output is not sent again", async () => {
    const chunk = `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "partial" }, finish_reason: null }] })}\n\n`;
    const transport = scripted(cutBody(chunk, "text/event-stream"), ok);
    const retries: number[] = [];
    const seen: string[] = [];
    const failure = await (async () => {
      for await (const event of retrying(chat(transport.fetch), retries).stream!(request)) {
        if (event.kind === "model.stream.delta") seen.push(String((event as { content?: unknown }).content));
      }
    })().then(() => undefined, (error: unknown) => error);
    expect(failure).toBeDefined();
    expect(seen).toEqual(["partial"]);
    expect(transport.sent()).toBe(1);
    expect(retries).toEqual([]);
  });

  it("an HTTP error answer is final", async () => {
    const transport = scripted(async () => new Response(JSON.stringify({ error: { message: "bad request" } }), { status: 400, headers: { "content-type": "application/json" } }), ok);
    const retries: number[] = [];
    await expect(retrying(chat(transport.fetch), retries).generate(request)).rejects.toBeDefined();
    expect(transport.sent()).toBe(1);
    expect(retries).toEqual([]);
  });

  it("a rejection that carries an HTTP status or response is not taken for a closed socket", async () => {
    for (const field of [{ status: 502 }, { statusCode: 400 }, { response: { status: 400 } }]) {
      const transport = scripted(async () => { throw Object.assign(fetchFailed("UND_ERR_SOCKET"), field); }, ok);
      const retries: number[] = [];
      const provider = createRetryingModelProvider(chat(transport.fetch), {
        maxRetries: 3, sleep: async () => {}, onRetry: ({ attempt }) => retries.push(attempt),
        // Only the closed-socket evidence could make this resend: the status alone is not replay-safe.
        isTransient: () => true
      });
      const error = await provider.generate(request).catch((caught: unknown) => caught);
      expect(isModelRequestClosedBeforeResponse(error)).toBe(false);
      expect(transport.sent()).toBe(1);
      expect(retries).toEqual([]);
    }
  });

  it("an abort or a timeout whose cause names a closed socket is not sent again", async () => {
    for (const name of ["AbortError", "TimeoutError"]) {
      const transport = scripted(async () => {
        const cause = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
        throw Object.assign(new Error("stopped", { cause }), { name });
      }, ok);
      const retries: number[] = [];
      await expect(retrying(chat(transport.fetch), retries).generate(request)).rejects.toBeDefined();
      expect(transport.sent()).toBe(1);
      expect(retries).toEqual([]);
    }
  });

  it("an explicit replaySafe: false on the error still vetoes the resend", async () => {
    const transport = scripted(async () => { throw Object.assign(fetchFailed("UND_ERR_SOCKET"), { replaySafe: false }); }, ok);
    const retries: number[] = [];
    await expect(retrying(chat(transport.fetch), retries).generate(request)).rejects.toBeDefined();
    expect(transport.sent()).toBe(1);
    expect(retries).toEqual([]);
  });

  /** A provider whose one generate sends two requests through one model call, as a multi-request route does. */
  function twoRequests(fetchImpl: typeof fetch): ModelProvider {
    return {
      id: "two", supports: ["text"],
      async generate(given) {
        const call = modelCall(fetchImpl, given.signal, {}, 60_000);
        await (await call.fetch("http://127.0.0.1:9/first", { method: "POST", body: "{}" })).text();
        await (await call.fetch("http://127.0.0.1:9/second", { method: "POST", body: "{}" })).text();
        return { content: "ok" };
      }
    };
  }

  it("a later request of the same attempt, after an earlier one was answered, is not sent again", async () => {
    const transport = scripted(ok, closes("UND_ERR_SOCKET"), ok, ok);
    const retries: number[] = [];
    const error = await retrying(twoRequests(transport.fetch), retries).generate(request).catch((caught: unknown) => caught);
    expect(((error as Error).cause as { code?: string }).code).toBe("UND_ERR_SOCKET");
    expect(isModelRequestClosedBeforeResponse(error)).toBe(false);
    expect(transport.sent()).toBe(2);
    expect(retries).toEqual([]);
  });

  it("the first request of a multi-request attempt still qualifies: nothing was answered yet", async () => {
    const transport = scripted(closes("UND_ERR_SOCKET"), ok, ok);
    const retries: number[] = [];
    expect((await retrying(twoRequests(transport.fetch), retries).generate(request)).content).toBe("ok");
    expect(transport.sent()).toBe(3);
    expect(retries).toEqual([1]);
  });

  it("a fallback that answered after the first route lost its socket makes the whole attempt final", async () => {
    // A's only request closes before any response; B answers and its body is then cut. The attempt sent two
    // requests and one was answered, so the outer wrapper must not resend A and B again.
    const a = scripted(closes("UND_ERR_SOCKET"));
    const b = scripted(cutBody(answer.slice(0, 30), "application/json"));
    const retries: number[] = [];
    const error = await retrying(withModelFallbacks(chat(a.fetch, false), [chat(b.fetch, false)]), retries).generate(request).catch((caught: unknown) => caught);
    expect(error).toBeDefined();
    expect(a.sent()).toBe(1);
    expect(b.sent()).toBe(1);
    expect(retries).toEqual([]);
  });

  it("a layer that keeps the first closed-socket error as the cause after a second, answered request stays final", async () => {
    const transport = scripted(closes("UND_ERR_SOCKET"), cutBody(answer.slice(0, 30), "application/json"));
    let calls = 0;
    const provider: ModelProvider = {
      id: "keeps-cause", supports: ["text"],
      async generate(given) {
        calls += 1;
        const call = modelCall(transport.fetch, given.signal, {}, 60_000);
        const first = await call.fetch("http://127.0.0.1:9/a", { method: "POST", body: "{}" }).catch((error: unknown) => error);
        await (await call.fetch("http://127.0.0.1:9/b", { method: "POST", body: "{}" })).text().catch(() => undefined);
        throw new Error("both routes failed", { cause: first });
      }
    };
    const retries: number[] = [];
    await expect(retrying(provider, retries).generate(request)).rejects.toThrow("both routes failed");
    expect(calls).toBe(1);
    expect(transport.sent()).toBe(2);
    expect(retries).toEqual([]);
  });

  it("with no deadline (timeoutMs: 0) the closed-before-response request is still sent again", async () => {
    const transport = scripted(closes("UND_ERR_SOCKET"), ok);
    const retries: number[] = [];
    const provider = gatewayModel({ id: "gateway", model: "m", timeoutMs: 0, env: { OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1", OMEGA_MODEL_API_KEY: "k" }, fetch: transport.fetch });
    expect((await retrying(provider, retries).generate(request)).content).toBe("ok");
    expect(transport.sent()).toBe(2);
    expect(retries).toEqual([1]);
  });

  it("a redirect the fetch followed (303 answered, the next hop's socket closed) is not sent again", async () => {
    let posts = 0;
    let gets = 0;
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        if (req.method === "POST") {
          posts += 1; // the vendor did the work and answered with a redirect
          res.writeHead(303, { location: "/v1/result" });
          res.end();
          return;
        }
        gets += 1;
        req.socket.destroy();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const retries: number[] = [];
      const provider = gatewayModel({ id: "gateway", model: "m", env: { OMEGA_MODEL_BASE_URL: `${base}/v1`, OMEGA_MODEL_API_KEY: "k" } });
      const error = await retrying(provider, retries).generate(request).catch((caught: unknown) => caught);
      expect(((error as Error).cause as { code?: string }).code).toBe("UND_ERR_SOCKET");
      expect(posts).toBe(1);
      expect(gets).toBe(1);
      expect(retries).toEqual([]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("outside a retry attempt nothing is recorded", async () => {
    const transport = scripted(closes("UND_ERR_SOCKET"));
    const error = await chat(transport.fetch, false).generate(request).catch((caught: unknown) => caught);
    expect(((error as Error).cause as { code?: string }).code).toBe("UND_ERR_SOCKET");
    expect(isModelRequestClosedBeforeResponse(error)).toBe(false);
  });

  it("a caller cannot forge the evidence: the same error shape thrown by a provider without modelCall stays final", async () => {
    let sent = 0;
    const provider: ModelProvider = { id: "raw", supports: ["text"], async generate() { sent += 1; throw fetchFailed("UND_ERR_SOCKET"); } };
    const retries: number[] = [];
    await expect(retrying(provider, retries).generate(request)).rejects.toBeInstanceOf(TypeError);
    expect(sent).toBe(1);
    expect(retries).toEqual([]);
  });
});
