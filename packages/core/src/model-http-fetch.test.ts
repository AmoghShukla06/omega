import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer, type Socket } from "node:net";
import { gzipSync } from "node:zlib";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { TEST_FETCH_WARNING_CODE, createModelHttpFetch, defaultModelFetch, globalModelFetch, withModelDispatcher } from "./model-http-fetch.js";
import { markOfflineTestFetch, markTestFetch } from "./test-fetch-mark.js";
import { createRetryingModelProvider } from "./model-retry.js";
import type { ModelRequest } from "./types.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import { AnthropicMessagesProvider, ChatCompletionsCompatibleProvider, StructuredResponsesProvider, createProviderFromModel } from "./models.js";
import { collectModelStream } from "./streaming.js";
// Registers the native prefixes (`ollama:` among them) that models.ts alone does not.
import "./native-protocol-routes.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** undici's global dispatcher slot, which `setGlobalDispatcher` writes in every undici copy, Node's own included. */
const GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.1");
interface Dispatcher {
  dispatch(options: Record<string, unknown>, handler: unknown): boolean;
}
/** Sets the process's global dispatcher as undici's `setGlobalDispatcher` does, and returns the one it replaced. */
function setGlobalDispatcher(dispatcher: Dispatcher): Dispatcher {
  void new Headers(); // Node creates its default dispatcher when its fetch implementation first loads
  const previous = (globalThis as unknown as Record<symbol, Dispatcher>)[GLOBAL_DISPATCHER]!;
  Object.defineProperty(globalThis, GLOBAL_DISPATCHER, { value: dispatcher, writable: true, enumerable: false, configurable: false });
  return previous;
}
/** A dispatcher an application could set: it records each request it carries and hands it to `inner`. */
function recordingDispatcher(inner: Dispatcher, seen: Array<Record<string, unknown>>): Dispatcher {
  return {
    dispatch(options, handler) {
      seen.push({ origin: options.origin, path: options.path, headersTimeout: options.headersTimeout, bodyTimeout: options.bodyTimeout });
      return inner.dispatch(options, handler);
    }
  };
}

/** One local server; each test picks a route. Bodies are echoed so a test can check what was sent. */
let server: Server;
let base: string;
const routes = new Map<string, (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>>();

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => void routes.get(new URL(req.url ?? "/", "http://x").pathname)?.(req, res, body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe("createModelHttpFetch", () => {
  it("sends the method, headers and body, and returns status, headers and the body", async () => {
    routes.set("/echo", (req, res, body) => {
      res.writeHead(200, { "content-type": "application/json", "x-seen-length": String(req.headers["content-length"]) });
      res.end(JSON.stringify({ method: req.method, auth: req.headers.authorization, body }));
    });
    const response = await createModelHttpFetch()(`${base}/echo`, {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify({ q: "ä" })
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-seen-length")).toBe(String(Buffer.byteLength(JSON.stringify({ q: "ä" }))));
    expect(await response.json()).toEqual({ method: "POST", auth: "Bearer t", body: JSON.stringify({ q: "ä" }) });
  });

  it("waits for headers longer than its idle limit allows only when the socket is not idle that long", async () => {
    routes.set("/late", async (_req, res) => {
      await sleep(600);
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("late but here");
    });
    routes.set("/later", async (_req, res) => {
      await sleep(3_000);
      res.end("too late");
    });
    expect(await (await createModelHttpFetch({ idleTimeoutMs: 3_000 })(`${base}/late`)).text()).toBe("late but here");
    // undici checks the limit on a timer that ticks about every 500 ms, so a 200 ms limit fires within about 1 s.
    const failure = await createModelHttpFetch({ idleTimeoutMs: 200 })(`${base}/later`).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TypeError);
    expect((failure as TypeError).message).toBe("fetch failed");
    expect(((failure as TypeError).cause as { code?: string }).code).toBe("UND_ERR_HEADERS_TIMEOUT");
  });

  it("sends each request through the global dispatcher read at call time, with its idle limit as headersTimeout and bodyTimeout", async () => {
    // Connecting is the dispatcher's business now (Node's default Agent allows 10 s), as it is for Node's fetch.
    routes.set("/dispatched", (_req, res) => res.end("dispatched"));
    const transport = createModelHttpFetch({ idleTimeoutMs: 4_000 }); // built before the application sets its dispatcher
    const seen: Array<Record<string, unknown>> = [];
    const previous = setGlobalDispatcher({ dispatch: () => false });
    setGlobalDispatcher(recordingDispatcher(previous, seen));
    try {
      expect(await (await transport(`${base}/dispatched?x=1`, { method: "POST", body: "{}" })).text()).toBe("dispatched");
    } finally {
      setGlobalDispatcher(previous);
    }
    expect(seen).toEqual([{ origin: base, path: "/dispatched?x=1", headersTimeout: 4_000, bodyTimeout: 4_000 }]);
  });

  it("streams the body as it arrives and fails the stream when the body goes idle", async () => {
    routes.set("/sse", async (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: one\n\n");
      await sleep(400);
      res.write("data: two\n\n");
      await sleep(3_000); // the 1 s limit fires within about 1.5 s: undici's timer ticks about every 500 ms
      res.end("data: three\n\n");
    });
    const response = await createModelHttpFetch({ idleTimeoutMs: 1_000 })(`${base}/sse`);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    const failure = await (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return undefined;
        seen += decoder.decode(value);
      }
    })().catch((error: unknown) => error);
    expect(seen).toBe("data: one\n\ndata: two\n\n");
    expect((failure as { code?: string }).code).toBe("UND_ERR_BODY_TIMEOUT");
  });

  it("rejects with the signal's reason when aborted before headers, and errors the body when aborted after", async () => {
    routes.set("/hang", () => undefined);
    const before = new AbortController();
    const pending = createModelHttpFetch()(`${base}/hang`, { signal: before.signal });
    setTimeout(() => before.abort(), 100);
    expect(await pending.catch((error: unknown) => (error as Error).name)).toBe("AbortError");
    await expect(createModelHttpFetch()(`${base}/hang`, { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });

    routes.set("/drip", async (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first\n\n");
      await sleep(5_000);
      res.end();
    });
    const after = new AbortController();
    const response = await createModelHttpFetch()(`${base}/drip`, { signal: after.signal });
    const reader = response.body!.getReader();
    await reader.read();
    setTimeout(() => after.abort(), 100);
    expect(await reader.read().then(() => "no error", (error: unknown) => (error as Error).name)).toBe("AbortError");
  });

  it("decodes a gzip body, keeps an error status readable, and reports a refused connection as fetch failed", async () => {
    routes.set("/gz", (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
      res.end(gzipSync("compressed text"));
    });
    expect(await (await createModelHttpFetch()(`${base}/gz`)).text()).toBe("compressed text");

    routes.set("/429", (_req, res) => {
      res.writeHead(429, { "retry-after": "7", "content-type": "application/json" });
      res.end(JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED" } }));
    });
    const limited = await createModelHttpFetch()(`${base}/429`, { method: "POST", body: "{}" });
    expect(limited.ok).toBe(false);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("7");
    expect(await limited.json()).toEqual({ error: { status: "RESOURCE_EXHAUSTED" } });

    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const refused = await createModelHttpFetch()(`http://127.0.0.1:${port}/`).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(TypeError);
    expect(((refused as TypeError).cause as { code?: string }).code).toBe("ECONNREFUSED");
  });

  const request = { messages: [{ role: "user", content: "hi" }], tools: [] } as unknown as ModelRequest;
  const chat = (baseUrl: string, transport: typeof fetch) => new ChatCompletionsCompatibleProvider({
    id: "fixture", model: "fixture", baseUrl, fetch: transport
  });
  async function closedOrigin(): Promise<string> {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    return `http://127.0.0.1:${port}`;
  }

  it("does not replay an accepted POST after an injected fetch follows a redirect to a refused connection", async () => {
    // The redirect stays on the same origin, and nothing listens there any more when it is followed.
    const received: string[] = [];
    const gone = createServer((req, res) => {
      received.push(req.method!);
      req.resume().on("end", () => {
        gone.close();
        res.writeHead(307, { location: "/moved", connection: "close" }).end();
      });
    });
    await new Promise<void>((resolve) => gone.listen(0, "127.0.0.1", resolve));
    const provider = chat(`http://127.0.0.1:${(gone.address() as AddressInfo).port}/redirect`, globalThis.fetch);
    const generate = vi.spyOn(provider, "generate");
    const wrapped = createRetryingModelProvider(provider, { totalRetryBudgetMs: 500, sleep: async () => {} });
    await expect(wrapped.generate(request)).rejects.toMatchObject({ cause: { code: "ECONNREFUSED" } });
    expect(received).toEqual(["POST"]);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("retries a refused direct dispatch within budget but not the same errno from a foreign fetch", async () => {
    // Start with an empty dispatcher slot; Vitest may have installed its own before importing Omega.
    const child = fileURLToPath(new URL("../test/model-no-send.fixture.mjs", import.meta.url));
    let accepted = 0;
    routes.set("/already-sent", (_req, res) => { accepted++; res.end("ok"); });
    const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", child, await closedOrigin(), `${base}/already-sent`]);
    expect(accepted).toBe(1);
    expect(JSON.parse(stdout)).toEqual([
      { code: "ECONNREFUSED", calls: 2, waits: [500] }, // stock Agent, never connected
      // The native fetch did not connect, so the reviewed re-send applies: half to all of the 500 ms backoff.
      { code: "ECONNREFUSED", calls: 2, waits: [expect.toSatisfy((ms: number) => Number.isInteger(ms) && ms >= 250 && ms <= 500)] },
      { code: "ECONNREFUSED", calls: 1, waits: [] },    // conflicting reset message
      { code: "ECONNREFUSED", calls: 1, waits: [] },    // contradictory headers
      { code: "ECONNREFUSED", calls: 1, waits: [] },    // composite sent another POST first
      { code: "ECONNREFUSED", calls: 1, waits: [] },    // opaque global dispatcher
    ]);
  });

  it("refuses what Omega's providers never send instead of sending it wrong", async () => {
    await expect(createModelHttpFetch()(new Request(`${base}/echo`))).rejects.toThrow(/not a Request/);
    await expect(createModelHttpFetch()(`${base}/echo`, { method: "POST", body: new Uint8Array([1]) })).rejects.toThrow(/string bodies only/);
    await expect(createModelHttpFetch()("ftp://example.com/x")).rejects.toThrow(/cannot send to ftp:/);
  });

  it("carries a Vertex SSE stream through the provider's stream() end to end", async () => {
    routes.set("/v1/projects/p/locations/global/publishers/google/models/gemini-3.5-flash:streamGenerateContent", async (_req, res) => {
      await sleep(300);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "Hel" }] } }] })}\n\n`);
      res.end(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "lo" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 } })}\n\n`);
    });
    const transport = createModelHttpFetch();
    // The provider builds https://aiplatform.googleapis.com/...; this fetch sends that path to the local server.
    const local: typeof fetch = (input, init) => transport(String(input).replace("https://aiplatform.googleapis.com", base), init);
    const provider = createVertexGeminiStreamingProvider({
      project: "p",
      location: "global",
      model: "gemini-3.5-flash",
      tokenSource: async () => "token",
      fetch: local
    });
    let text = "";
    for await (const event of provider.stream!({ messages: [{ role: "user", content: "hi" }] } as never)) {
      if (event.kind === "model.stream.delta") text += event.content;
    }
    expect(text).toBe("Hello");
  });
});

// The defect this transport removes, measured against the global fetch: a response whose headers take 310 s.
// It takes over five minutes, so it runs only on request: OMEGA_SLOW_TRANSPORT_TEST=1.
describe("defaultModelFetch", () => {
  beforeAll(() => {
    routes.set("/default-fetch", (_req, res) => res.end("answered"));
  });
  const isTransport = async (candidate: typeof fetch): Promise<boolean> =>
    // Omega's transport refuses a Request object, which a fetch-shaped wrapper would send on.
    candidate(new Request(`${base}/default-fetch`)).then(() => false, (error: Error) => /not a Request/.test(error.message));

  it("is Omega's transport while globalThis.fetch is Node's own", async () => {
    const transport = defaultModelFetch();
    expect(transport).not.toBe(globalThis.fetch);
    expect(await isTransport(transport)).toBe(true);
  });

  it("stays Omega's transport when an application wraps globalThis.fetch after Omega loaded", async () => {
    const original = globalThis.fetch;
    let wrapperCalls = 0;
    // A plain, unmarked wrapper installed after import: honouring it would bring back the 300 s limit.
    const wrapper = (async (input: string | URL | Request, init?: RequestInit) => {
      wrapperCalls += 1;
      return original(input, init);
    }) as typeof fetch;
    globalThis.fetch = wrapper;
    let chosen: typeof fetch;
    try {
      chosen = defaultModelFetch();
    } finally {
      globalThis.fetch = original;
    }
    expect(chosen).not.toBe(wrapper);
    expect(await isTransport(chosen)).toBe(true);
    expect(await (await chosen(`${base}/default-fetch`)).text()).toBe("answered");
    expect(wrapperCalls).toBe(0);
  });

  it("is an offline replay once markOfflineTestFetch marks it, and prints no line, even before the first stand-in warning of the process", async () => {
    const lines: string[] = [];
    const write = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    const original = globalThis.fetch;
    const replay = markOfflineTestFetch((async () => new Response("replay")) as typeof fetch);
    globalThis.fetch = replay;
    try {
      expect(defaultModelFetch()).toBe(replay);
      expect(globalModelFetch()).toBe(replay);
    } finally {
      globalThis.fetch = original;
      write.mockRestore();
    }
    expect(lines.filter((line) => line.includes(TEST_FETCH_WARNING_CODE))).toEqual([]);
  });

  it("is a test's stand-in once markTestFetch marks it, and prints one line once per process that it is", async () => {
    const lines: string[] = [];
    const write = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    const original = globalThis.fetch;
    const standIn = markTestFetch((async () => new Response("stand-in")) as typeof fetch);
    globalThis.fetch = standIn;
    try {
      expect(defaultModelFetch()).toBe(standIn);
      expect(defaultModelFetch()).toBe(standIn);
    } finally {
      globalThis.fetch = original;
      write.mockRestore();
    }
    const ours = lines.filter((line) => line.includes(TEST_FETCH_WARNING_CODE));
    expect(ours).toHaveLength(1);
    expect(ours[0]).toBe(`Omega is using a test stand-in for model calls (${TEST_FETCH_WARNING_CODE}); real providers are not called.\n`);
    expect(await isTransport(defaultModelFetch())).toBe(true);
  });
});

// The default of every other built-in HTTP provider: the global fetch as it was, through the global dispatcher.
describe("globalModelFetch", () => {
  beforeAll(() => {
    routes.set("/global-fetch", (_req, res) => res.end("answered"));
  });

  it("calls the global fetch it was built on, an application's wrapper included, with Omega's dispatcher, which reaches the global dispatcher of the moment", async () => {
    const original = globalThis.fetch;
    const wrapperInits: Array<RequestInit | undefined> = [];
    // A tracing wrapper that passes `init` on.
    const wrapper = (async (input: string | URL | Request, init?: RequestInit) => {
      wrapperInits.push(init);
      return original(input, init);
    }) as typeof fetch;
    globalThis.fetch = wrapper;
    let chosen: typeof fetch;
    try {
      chosen = globalModelFetch();
    } finally {
      globalThis.fetch = original;
    }
    const seen: Array<Record<string, unknown>> = [];
    const previous = setGlobalDispatcher({ dispatch: () => false });
    setGlobalDispatcher(recordingDispatcher(previous, seen));
    try {
      expect(await (await chosen(`${base}/global-fetch`, { method: "POST", body: "{}" })).text()).toBe("answered");
    } finally {
      setGlobalDispatcher(previous);
    }
    expect(wrapperInits).toHaveLength(1);
    expect(wrapperInits[0]).toMatchObject({ method: "POST", body: "{}" });
    expect(seen).toEqual([{ origin: base, path: "/global-fetch", headersTimeout: 900_000, bodyTimeout: 900_000 }]);
  });

  it("is a marked test stand-in as it is, and wraps Node's own fetch otherwise", async () => {
    const original = globalThis.fetch;
    const standIn = markTestFetch((async () => new Response("stand-in")) as typeof fetch);
    globalThis.fetch = standIn;
    try {
      expect(globalModelFetch()).toBe(standIn);
    } finally {
      globalThis.fetch = original;
    }
    const chosen = globalModelFetch();
    expect(chosen).not.toBe(original);
    expect(await (await chosen(`${base}/global-fetch`)).text()).toBe("answered");
  });

  it("withModelDispatcher takes the idle limit, and refuses a negative one", async () => {
    const inits: Array<Record<string, unknown>> = [];
    const capture = (async (_input: string | URL | Request, init?: RequestInit) => {
      inits.push(init as Record<string, unknown>);
      return new Response("ok");
    }) as typeof fetch;
    await withModelDispatcher(capture, { idleTimeoutMs: 0 })(`${base}/global-fetch`, { method: "GET" });
    const dispatcher = inits[0]!.dispatcher as Dispatcher;
    const seen: Array<Record<string, unknown>> = [];
    const previous = setGlobalDispatcher({ dispatch: () => false });
    setGlobalDispatcher({ dispatch: (options) => (seen.push(options), true) });
    try {
      dispatcher.dispatch({ origin: base, path: "/x", method: "GET" }, {});
    } finally {
      setGlobalDispatcher(previous);
    }
    expect(seen).toMatchObject([{ origin: base, path: "/x", headersTimeout: 0, bodyTimeout: 0 }]);
    expect(() => withModelDispatcher(capture, { idleTimeoutMs: -1 })).toThrow(RangeError);
  });

  // The upgrade note (help/upgrading.md, "Model calls wait for the whole answer"): a wrapper that rebuilds `init`
  // must keep `init.dispatcher`; withModelDispatcher cannot fix one that drops it (R1-core-models-b verify HIGH-1).
  it("a wrapper that rebuilds init keeps Omega's limits only when it passes init.dispatcher on, and withModelDispatcher cannot restore a dropped one", async () => {
    const original = globalThis.fetch;
    // Rebuilds `init` from the fields it knows, and so drops undici's `dispatcher` option.
    const dropping = (async (input: string | URL | Request, init?: RequestInit) =>
      original(input, { method: init?.method, headers: init?.headers, body: init?.body })) as typeof fetch;
    // The same wrapper with the upgrade note's fix: it keeps `init.dispatcher`.
    const keeping = (async (input: string | URL | Request, init?: RequestInit) =>
      original(input, { method: init?.method, headers: init?.headers, body: init?.body, dispatcher: (init as { dispatcher?: unknown } | undefined)?.dispatcher } as RequestInit)) as typeof fetch;
    const builtOn = (wrapper: typeof fetch): typeof fetch => {
      globalThis.fetch = wrapper;
      try {
        return globalModelFetch();
      } finally {
        globalThis.fetch = original;
      }
    };
    const seen: Array<Record<string, unknown>> = [];
    const previous = setGlobalDispatcher({ dispatch: () => false });
    setGlobalDispatcher(recordingDispatcher(previous, seen));
    try {
      for (const [name, chosen] of [["dropped", builtOn(dropping)], ["wrapped-dropped", withModelDispatcher(dropping)], ["kept", builtOn(keeping)]] as const) {
        expect(await (await chosen(`${base}/global-fetch?wrapper=${name}`, { method: "POST", body: "{}" })).text()).toBe("answered");
      }
    } finally {
      setGlobalDispatcher(previous);
    }
    const limits = (name: string) => seen.filter((entry) => entry.path === `/global-fetch?wrapper=${name}`).map((entry) => [entry.headersTimeout, entry.bodyTimeout]);
    // A dropped dispatcher leaves the request to the dispatcher's own limits (Node's fetch sends it with none set).
    expect(limits("dropped").every(([headers, body]) => headers === undefined && body === undefined)).toBe(true);
    expect(limits("wrapped-dropped").every(([headers, body]) => headers === undefined && body === undefined)).toBe(true);
    expect(limits("kept")).toEqual([[900_000, 900_000]]);
  });
});

// Omega's per-request limits replace the dispatcher's own, whatever it set (R1-core-models-b verify HIGH-2). Node's own
// `Agent` class, set as the global dispatcher with a 500 ms header limit, stands in for an application's dispatcher.
const nodeAgentClass = ((): (new (options: Record<string, number>) => Dispatcher & { close(): Promise<void> }) | undefined => {
  void new Headers();
  const current = (globalThis as unknown as Record<symbol, { constructor: { name: string } } | undefined>)[GLOBAL_DISPATCHER];
  // On undici 8 (Node 26) this slot holds a wrapper, and Node's own fetch reads another one: the case needs a plain Agent.
  return current?.constructor.name === "Agent" ? (current.constructor as unknown as new (options: Record<string, number>) => Dispatcher & { close(): Promise<void> }) : undefined;
})();

describe.skipIf(nodeAgentClass === undefined)("an application dispatcher's own header and body limits", () => {
  const request = { agent: { id: "a", name: "a", instructions: "sys", model: "c:m", tools: [] }, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] } as never;
  beforeAll(() => {
    routes.set("/late/v1/chat/completions", async (_req, res) => {
      await sleep(2_500);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "c", choices: [{ index: 0, message: { role: "assistant", content: "late answer" }, finish_reason: "stop" }] }));
    });
  });
  /** "answered", or the first undici code along the error's cause chain. */
  const outcome = (work: Promise<unknown>): Promise<string> =>
    work.then(
      () => "answered",
      (error: unknown) => {
        for (let entry = error as { code?: unknown; cause?: unknown } | undefined; entry !== undefined && entry !== null; entry = entry.cause as typeof entry) {
          if (typeof entry.code === "string" && entry.code.startsWith("UND_ERR")) return entry.code;
        }
        return `unexpected: ${String(error)}`;
      }
    );
  const chat = (fetchOption: { fetch?: typeof fetch }) =>
    new ChatCompletionsCompatibleProvider({ id: "c:m", model: "m", baseUrl: `${base}/late/v1`, apiKey: "k", timeoutMs: 0, ...fetchOption });

  it("are replaced for each model request: a stricter limit is lifted and none becomes the idle limit; fetch: fetch keeps them, and idleTimeoutMs 0 sets none", async () => {
    const Agent = nodeAgentClass!;
    const strict = new Agent({ headersTimeout: 500, bodyTimeout: 500 });
    let previous = setGlobalDispatcher(strict);
    let results: string[];
    try {
      results = await Promise.all([
        outcome(chat({}).generate(request)), // no fetch: globalModelFetch()
        outcome(chat({ fetch: globalThis.fetch }).generate(request)), // the documented way to keep the dispatcher's limits
        outcome(chat({ fetch: withModelDispatcher(globalThis.fetch, { idleTimeoutMs: 0 }) }).generate(request))
      ]);
    } finally {
      setGlobalDispatcher(previous);
      await strict.close();
    }
    expect(results).toEqual(["answered", "UND_ERR_HEADERS_TIMEOUT", "answered"]);

    // A dispatcher with no limit gets Omega's: here an idle limit of 500 ms instead of the 15-minute default.
    const unlimited = new Agent({ headersTimeout: 0, bodyTimeout: 0 });
    previous = setGlobalDispatcher(unlimited);
    try {
      results = await Promise.all([
        outcome(chat({ fetch: globalThis.fetch }).generate(request)),
        outcome(chat({ fetch: withModelDispatcher(globalThis.fetch, { idleTimeoutMs: 500 }) }).generate(request))
      ]);
    } finally {
      setGlobalDispatcher(previous);
      await unlimited.close();
    }
    expect(results).toEqual(["answered", "UND_ERR_HEADERS_TIMEOUT"]);
  }, 20_000);
});

// Ruling 119 (R3): a `vertex:` provider built with no `fetch` sends its model calls with Omega's transport
// (defaultModelFetch) and sets no idle limit of its own, so a long think before the first chunk, or a long pause inside
// the stream, is bounded by Omega's 15-minute idle limit (headersTimeout and bodyTimeout per request), not by the
// dispatcher's own (300 s on Node's default Agent). Connecting is the dispatcher's own (10 s on Node's default).
const VERTEX_ORIGIN = "https://aiplatform.googleapis.com";
const vertexPath = (model: string, method: "streamGenerateContent" | "generateContent") =>
  `/v1/projects/p/locations/global/publishers/google/models/${model}:${method}`;
const vertexNoFetch = (model: string) =>
  createVertexGeminiStreamingProvider({ project: "p", location: "global", model, tokenSource: async () => "token" });
const geminiPart = (text: string, finishReason?: string) =>
  `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text }] }, ...(finishReason !== undefined ? { finishReason } : {}) }] })}\n\n`;
async function vertexStreamText(provider: ReturnType<typeof vertexNoFetch>): Promise<string> {
  let text = "";
  for await (const event of provider.stream!({ messages: [{ role: "user", content: "hi" }] } as never)) {
    if (event.kind === "model.stream.delta") text += event.content;
  }
  return text;
}
/** An application's dispatcher that records each request and sends it to the local server instead, through `inner`. */
function toLocalServer(inner: Dispatcher, seen: Array<Record<string, unknown>>): Dispatcher {
  return {
    dispatch(options, handler) {
      seen.push({ origin: options.origin, path: String(options.path).split("?")[0], headersTimeout: options.headersTimeout, bodyTimeout: options.bodyTimeout });
      return inner.dispatch({ ...options, origin: base }, handler);
    }
  };
}
/** "answered", or the first undici code along the error's cause chain. */
const undiciOutcome = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "answered",
    (error: unknown) => {
      for (let entry = error as { code?: unknown; cause?: unknown } | undefined; entry !== undefined && entry !== null; entry = entry.cause as typeof entry) {
        if (typeof entry.code === "string" && entry.code.startsWith("UND_ERR")) return entry.code;
      }
      return `unexpected: ${String(error)}`;
    }
  );

describe("vertex: with no fetch and no timeoutMs", () => {
  it("sends stream() and generate() through the global dispatcher with headersTimeout and bodyTimeout of 15 minutes", async () => {
    routes.set(vertexPath("gemini-limits", "streamGenerateContent"), (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(geminiPart("streamed", "STOP"));
    });
    routes.set(vertexPath("gemini-limits", "generateContent"), (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "generated" }] }, finishReason: "STOP" }] }));
    });
    const seen: Array<Record<string, unknown>> = [];
    const nodeDefault = setGlobalDispatcher({ dispatch: () => false });
    setGlobalDispatcher(toLocalServer(nodeDefault, seen));
    let answers: string[];
    try {
      const provider = vertexNoFetch("gemini-limits");
      answers = [await vertexStreamText(provider), (await provider.generate({ messages: [{ role: "user", content: "hi" }] } as never)).content];
    } finally {
      setGlobalDispatcher(nodeDefault);
    }
    expect(answers).toEqual(["streamed", "generated"]);
    expect(seen).toEqual([
      { origin: VERTEX_ORIGIN, path: vertexPath("gemini-limits", "streamGenerateContent"), headersTimeout: 900_000, bodyTimeout: 900_000 },
      { origin: VERTEX_ORIGIN, path: vertexPath("gemini-limits", "generateContent"), headersTimeout: 900_000, bodyTimeout: 900_000 }
    ]);
  });

  it.skipIf(nodeAgentClass === undefined)("a reply that thinks 2.5 s before its first chunk, or pauses 2.5 s inside the stream, completes through a dispatcher whose own 500 ms limits end Node's fetch", async () => {
    const think = vertexPath("gemini-think", "streamGenerateContent");
    const pause = vertexPath("gemini-pause", "streamGenerateContent");
    routes.set(think, async (_req, res) => {
      await sleep(2_500);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(geminiPart("thought, "));
      res.end(geminiPart("then answered", "STOP"));
    });
    routes.set(pause, async (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(geminiPart("paused, "));
      await sleep(2_500);
      res.end(geminiPart("then answered", "STOP"));
    });
    // 500 ms stands in for the 300 s of Node's default Agent: the dispatcher's own limits, which Node's fetch keeps.
    const strict = new nodeAgentClass!({ headersTimeout: 500, bodyTimeout: 500 });
    const nodeDefault = setGlobalDispatcher(toLocalServer(strict, []));
    let outcomes: string[];
    try {
      outcomes = await Promise.all([
        undiciOutcome(fetch(`${VERTEX_ORIGIN}${think}?alt=sse`).then((response) => response.text())),
        undiciOutcome(fetch(`${VERTEX_ORIGIN}${pause}?alt=sse`).then((response) => response.text())),
        vertexStreamText(vertexNoFetch("gemini-think")),
        vertexStreamText(vertexNoFetch("gemini-pause"))
      ]);
    } finally {
      setGlobalDispatcher(nodeDefault);
      await strict.close();
    }
    expect(outcomes).toEqual(["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "thought, then answered", "paused, then answered"]);
  }, 20_000);
});

// Polish 3 (HIGH-1), ruling 119 (R3): vertex:'s connect limit. Its model calls use defaultModelFetch() (Omega's
// transport) on the undici global dispatcher, so connecting has that dispatcher's own limit: on Node's default Agent,
// undici's connectTimeout of 10 s, which for an https: origin runs until the TLS handshake completes. A local TCP server
// that accepts the socket and never answers holds the handshake open, so nothing leaves 127.0.0.1.
describe("vertex: connecting on Node's default Agent", () => {
  let tcp: TcpServer;
  let silentTls: string;
  const sockets = new Set<Socket>();
  beforeAll(async () => {
    tcp = createTcpServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", resolve));
    silentTls = `https://127.0.0.1:${(tcp.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => tcp.close(() => resolve()));
  });

  it("fails with UND_ERR_CONNECT_TIMEOUT after about 10 s when the TLS handshake never completes: a vertex: stream with no fetch, and defaultModelFetch() itself", async () => {
    const timed = async (work: Promise<unknown>): Promise<{ code: string; ms: number }> => {
      const started = Date.now();
      const code = await undiciOutcome(work);
      return { code, ms: Date.now() - started };
    };
    // Node's default Agent stays the dispatcher that connects; this one only sends vertex:'s host to the silent server.
    const nodeDefault = setGlobalDispatcher({ dispatch: () => false });
    setGlobalDispatcher({
      dispatch: (options, handler) => nodeDefault.dispatch(options.origin === VERTEX_ORIGIN ? { ...options, origin: silentTls } : options, handler)
    });
    let results: Array<{ code: string; ms: number }>;
    try {
      results = await Promise.all([
        timed(vertexStreamText(vertexNoFetch("gemini-connect"))),
        timed(defaultModelFetch()(`${silentTls}/v1/connect`, { method: "POST", body: "{}" }))
      ]);
    } finally {
      setGlobalDispatcher(nodeDefault);
    }
    expect(results.map((result) => result.code)).toEqual(["UND_ERR_CONNECT_TIMEOUT", "UND_ERR_CONNECT_TIMEOUT"]);
    for (const { ms } of results) {
      expect(ms).toBeGreaterThanOrEqual(9_500);
      expect(ms).toBeLessThan(13_000);
    }
  }, 30_000);
});

describe.skipIf(process.env.OMEGA_SLOW_TRANSPORT_TEST !== "1")("a 310 s silent response", () => {
  it("fails through the global fetch at 300 s and completes through createModelHttpFetch and globalModelFetch", async () => {
    routes.set("/310", async (_req, res) => {
      await sleep(310_000);
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("done");
    });
    const [viaGlobal, viaModel, viaGlobalModel] = await Promise.all([
      fetch(`${base}/310`).then((r) => r.text(), (error: unknown) => error),
      createModelHttpFetch()(`${base}/310`).then((r) => r.text()),
      globalModelFetch()(`${base}/310`).then((r) => r.text())
    ]);
    expect(viaGlobal).toBeInstanceOf(TypeError);
    expect(((viaGlobal as TypeError).cause as { code?: string }).code).toBe("UND_ERR_HEADERS_TIMEOUT");
    expect(viaModel).toBe("done");
    expect(viaGlobalModel).toBe("done");
  }, 400_000);

  // F-L04-02: the providers built with no `fetch` are on Omega's transport too, so `timeoutMs: 0` ("no deadline")
  // holds past Node's 300 s: one Chat Completions, one Responses and one Anthropic stand-in, and a prefix route.
  it("completes a 310 s silent stream on Chat Completions, Responses, Anthropic and the ollama: prefix route under timeoutMs: 0", async () => {
    const silentThen = (contentType: string, body: string) => async (_req: IncomingMessage, res: ServerResponse) => {
      await sleep(310_000);
      res.writeHead(200, { "content-type": contentType });
      res.end(body);
    };
    const sse = (data: unknown, event?: string) => `${event !== undefined ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`;
    routes.set("/silent/chat/v1/chat/completions", silentThen("text/event-stream",
      sse({ id: "c", choices: [{ index: 0, delta: { role: "assistant", content: "chat done" }, finish_reason: "stop" }] }) + "data: [DONE]\n\n"));
    routes.set("/silent/responses/v1/responses", silentThen("text/event-stream",
      sse({ type: "response.output_text.delta", delta: "responses done", item_id: "i", output_index: 0, content_index: 0 }) +
        sse({ type: "response.completed", response: { id: "r", status: "completed", output: [] } })));
    routes.set("/silent/anthropic/v1/messages", silentThen("text/event-stream",
      sse({ type: "message_start", message: { id: "m", model: "x", usage: { input_tokens: 1, output_tokens: 1 } } }, "message_start") +
        sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "content_block_start") +
        sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "anthropic done" } }, "content_block_delta") +
        sse({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }, "message_delta") +
        sse({ type: "message_stop" }, "message_stop")));
    routes.set("/silent/ollama/api/chat", silentThen("application/x-ndjson",
      `${JSON.stringify({ model: "m", message: { role: "assistant", content: "ollama done" }, done: false })}\n${JSON.stringify({ model: "m", message: { role: "assistant", content: "" }, done: true, done_reason: "stop" })}\n`));
    const providers = [
      new ChatCompletionsCompatibleProvider({ id: "chat:m", model: "m", baseUrl: `${base}/silent/chat/v1`, apiKey: "k", timeoutMs: 0 }),
      new StructuredResponsesProvider({ id: "responses:m", model: "m", baseUrl: `${base}/silent/responses/v1`, apiKey: "k", timeoutMs: 0 }),
      new AnthropicMessagesProvider({ id: "anthropic:m", model: "m", baseUrl: `${base}/silent/anthropic`, authMode: "apiKey", token: () => "k", timeoutMs: 0 }),
      createProviderFromModel("ollama:m", { env: { OLLAMA_HOST: `${base}/silent/ollama` }, retry: false, timeoutMs: 0 } as Parameters<typeof createProviderFromModel>[1])
    ];
    const request = (model: string) => ({
      agent: { id: "a", name: "a", instructions: "sys", model, tools: [] },
      messages: [{ role: "user" as const, content: "hi" }],
      tools: [],
      modalities: ["text" as const]
    });
    const answers = await Promise.all(providers.map((provider) =>
      collectModelStream(provider.stream!(request(provider.id))).then((response) => response.content, (error: unknown) => error)
    ));
    expect(answers).toEqual(["chat done", "responses done", "anthropic done", "ollama done"]);
  }, 400_000);

  // Ruling 119 (R3), at full scale: through Node's default Agent, whose own limits are 300 s.
  it("completes a vertex: stream that thinks 310 s before its first chunk, and one that pauses 310 s inside its stream, with no fetch and no timeoutMs", async () => {
    const think = vertexPath("gemini-think-310", "streamGenerateContent");
    const pause = vertexPath("gemini-pause-310", "streamGenerateContent");
    routes.set(think, async (_req, res) => {
      await sleep(310_000);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(geminiPart("thought for 310 s", "STOP"));
    });
    routes.set(pause, async (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(geminiPart("paused "));
      await sleep(310_000);
      res.end(geminiPart("for 310 s", "STOP"));
    });
    const nodeDefault = setGlobalDispatcher({ dispatch: () => false });
    setGlobalDispatcher(toLocalServer(nodeDefault, []));
    let answers: unknown[];
    try {
      answers = await Promise.all([think, pause].map((_path, index) =>
        vertexStreamText(vertexNoFetch(index === 0 ? "gemini-think-310" : "gemini-pause-310")).catch((error: unknown) => error)
      ));
    } finally {
      setGlobalDispatcher(nodeDefault);
    }
    expect(answers).toEqual(["thought for 310 s", "paused for 310 s"]);
  }, 400_000);

  // Lead ruling 127, at full scale: with default options (no fetch, no timeoutMs) a built-in provider keeps its
  // 300,000 ms idle limit, so a call silent for 310 s fails at about 300 s, with the TimeoutError that names timeoutMs
  // and how to raise it; the same call with timeoutMs: 600_000 completes.
  it("fails a 310 s silent call at about 300 s with default options, naming timeoutMs, and completes it with timeoutMs: 600_000 (Chat Completions, Responses, Anthropic, ollama:)", async () => {
    const sse = (data: unknown, event?: string) => `${event !== undefined ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`;
    const answers: Record<string, readonly [string, string]> = {
      "chat/v1/chat/completions": ["text/event-stream",
        sse({ id: "c", choices: [{ index: 0, delta: { role: "assistant", content: "chat done" }, finish_reason: "stop" }] }) + "data: [DONE]\n\n"],
      "responses/v1/responses": ["text/event-stream",
        sse({ type: "response.output_text.delta", delta: "responses done", item_id: "i", output_index: 0, content_index: 0 }) +
          sse({ type: "response.completed", response: { id: "r", status: "completed", output: [] } })],
      "anthropic/v1/messages": ["text/event-stream",
        sse({ type: "message_start", message: { id: "m", model: "x", usage: { input_tokens: 1, output_tokens: 1 } } }, "message_start") +
          sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "content_block_start") +
          sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "anthropic done" } }, "content_block_delta") +
          sse({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }, "message_delta") +
          sse({ type: "message_stop" }, "message_stop")],
      "ollama/api/chat": ["application/x-ndjson",
        `${JSON.stringify({ model: "m", message: { role: "assistant", content: "ollama done" }, done: false })}\n${JSON.stringify({ model: "m", message: { role: "assistant", content: "" }, done: true, done_reason: "stop" })}\n`]
    };
    for (const prefix of ["/silent-default", "/silent-600"]) {
      for (const [path, [contentType, body]] of Object.entries(answers)) {
        routes.set(`${prefix}/${path}`, async (_req, res) => {
          await sleep(310_000);
          res.writeHead(200, { "content-type": contentType });
          res.end(body);
        });
      }
    }
    const providers = (prefix: string, deadline: { readonly timeoutMs?: number }) => [
      new ChatCompletionsCompatibleProvider({ id: "chat:m", model: "m", baseUrl: `${base}${prefix}/chat/v1`, apiKey: "k", ...deadline }),
      new StructuredResponsesProvider({ id: "responses:m", model: "m", baseUrl: `${base}${prefix}/responses/v1`, apiKey: "k", ...deadline }),
      new AnthropicMessagesProvider({ id: "anthropic:m", model: "m", baseUrl: `${base}${prefix}/anthropic`, authMode: "apiKey", token: () => "k", ...deadline }),
      createProviderFromModel("ollama:m", { env: { OLLAMA_HOST: `${base}${prefix}/ollama` }, ...deadline } as Parameters<typeof createProviderFromModel>[1])
    ];
    const request = (model: string) => ({
      agent: { id: "a", name: "a", instructions: "sys", model, tools: [] },
      messages: [{ role: "user" as const, content: "hi" }],
      tools: [],
      modalities: ["text" as const]
    });
    const started = Date.now();
    const outcomes = await Promise.all([...providers("/silent-default", {}), ...providers("/silent-600", { timeoutMs: 600_000 })].map((provider) =>
      collectModelStream(provider.stream!(request(provider.id))).then(
        (response) => ({ ms: Date.now() - started, content: response.content as unknown, name: undefined as string | undefined, message: undefined as string | undefined }),
        (error: Error) => ({ ms: Date.now() - started, content: undefined as unknown, name: error.name, message: error.message })
      )
    ));
    const withDefaults = outcomes.slice(0, 4);
    const withTimeoutMs = outcomes.slice(4);
    expect(withDefaults.map(({ name, message }) => [name, message])).toEqual(withDefaults.map(() => [
      "TimeoutError",
      "The operation was aborted due to timeout: the model call received nothing for 300000 ms (timeoutMs, the idle limit). To wait longer, pass a larger timeoutMs, or 0 to turn this limit off."
    ]));
    for (const { ms } of withDefaults) {
      expect(ms).toBeGreaterThanOrEqual(299_500);
      expect(ms).toBeLessThan(303_000);
    }
    expect(withTimeoutMs.map(({ content }) => content)).toEqual(["chat done", "responses done", "anthropic done", "ollama done"]);
    for (const { ms } of withTimeoutMs) expect(ms).toBeGreaterThanOrEqual(310_000);
  }, 400_000);
});

describe("close-delimited HTTP/1.1 streaming resilience (CLTH v3.5.1)", () => {
  it("never pauses undici parser on close-delimited SSE responses while preserving backpressure on framed responses", async () => {
    const closeDelimitedResults: unknown[] = [];
    const framedResults: unknown[] = [];
    const closeDelimitedPaused: boolean[] = [];
    const framedPaused: boolean[] = [];

    const previous = setGlobalDispatcher({
      dispatch(_options, rawHandler) {
        const h = rawHandler as {
          onHeaders?: (status: number, headers: ReadonlyArray<Buffer | string>, resume: () => void, statusText?: string) => unknown;
          onData?: (chunk: Buffer) => unknown;
          onComplete?: () => void;
          onResponseStart?: (controller: { pause(): void; resume(): void }, status: number, headers: Record<string, string>, statusMessage?: string) => void;
        };
        const isFramed = String((_options as { path?: unknown }).path ?? "").includes("framed");
        const headers = isFramed
          ? [Buffer.from("content-type"), Buffer.from("text/event-stream"), Buffer.from("transfer-encoding"), Buffer.from("chunked")]
          : [Buffer.from("content-type"), Buffer.from("text/event-stream"), Buffer.from("connection"), Buffer.from("close")];
        if (typeof h.onHeaders === "function" && typeof h.onData === "function") {
          const rHeaders = h.onHeaders(200, headers, () => undefined, "OK");
          const rData = h.onData(Buffer.alloc(128 * 1024, 0x61));
          (isFramed ? framedResults : closeDelimitedResults).push(rHeaders, rData);
          h.onComplete?.();
        } else if (typeof h.onResponseStart === "function") {
          let paused = false;
          const ctrl = { pause() { paused = true; }, resume() { paused = false; } };
          h.onResponseStart(ctrl, 200, isFramed ? { "content-type": "text/event-stream", "transfer-encoding": "chunked" } : { "content-type": "text/event-stream", connection: "close" }, "OK");
          (isFramed ? framedPaused : closeDelimitedPaused).push(paused);
        }
        return true;
      }
    });

    try {
      const captured: Array<{ dispatcher?: { dispatch: (opts: Record<string, unknown>, handler: Record<string, unknown>) => boolean } }> = [];
      const captureFetch = (async (_url: unknown, init?: RequestInit) => {
        captured.push(init as { dispatcher?: { dispatch: (opts: Record<string, unknown>, handler: Record<string, unknown>) => boolean } });
        return new Response("ok");
      }) as unknown as typeof fetch;
      const wrappedFetch = withModelDispatcher(captureFetch, { idleTimeoutMs: 1_000 });
      await wrappedFetch("http://127.0.0.1:1/v1/responses");
      const dispatcher = captured[0]!.dispatcher!;

      // Undici v6 style handler returning false to pause the parser on backpressure.
      const v6Handler = {
        onHeaders: () => false,
        onData: () => false,
        onComplete: () => undefined
      };
      dispatcher.dispatch({ origin: "http://127.0.0.1:1", path: "/close-delimited", method: "POST" }, v6Handler);
      dispatcher.dispatch({ origin: "http://127.0.0.1:1", path: "/framed", method: "POST" }, v6Handler);
      expect(closeDelimitedResults).toEqual([true, true]);
      expect(framedResults).toEqual([false, false]);

      // Undici v7/v8 style handler calling controller.pause() on backpressure.
      const v8Handler = {
        onResponseStart(controller: { pause(): void }) {
          controller.pause();
        }
      };
      dispatcher.dispatch({ origin: "http://127.0.0.1:1", path: "/close-delimited", method: "POST" }, v8Handler);
      dispatcher.dispatch({ origin: "http://127.0.0.1:1", path: "/framed", method: "POST" }, v8Handler);
      expect(closeDelimitedPaused).toEqual([false]);
      expect(framedPaused).toEqual([true]);
    } finally {
      setGlobalDispatcher(previous);
    }
  });

  it("streams large close-delimited /v1/responses SSE bursts cleanly under slow consumer reads", async () => {
    const pad = "x".repeat(160_000);
    const payload = [
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok", item_id: "m1", output_index: 0, content_index: 0 })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: {
          id: "resp_close_delimited",
          status: "completed",
          output: [{ type: "reasoning", id: "rs_1", encrypted_content: pad }, { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
          usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 }
        }
      })}\n\n`
    ].join("");

    const tcpServer: TcpServer = createTcpServer((sock: Socket) => {
      sock.once("data", () => {
        sock.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n");
        sock.end(payload);
      });
    });
    await new Promise<void>((resolve) => tcpServer.listen(0, "127.0.0.1", resolve));
    const port = (tcpServer.address() as AddressInfo).port;
    try {
      for (const transport of [globalModelFetch(), createModelHttpFetch()]) {
        const provider = new StructuredResponsesProvider({
          id: "close-delimited-responses",
          model: "gpt-6.2-astra",
          baseUrl: `http://127.0.0.1:${port}/v1`,
          apiKey: "dummy",
          fetch: transport
        });
        const response = await collectModelStream(provider.stream({
          agent: { id: "a", name: "a", instructions: "sys", model: "close-delimited-responses", tools: [] },
          messages: [{ role: "user", content: "hi" }],
          tools: [],
          modalities: ["text"]
        }), {
          onEvent: async () => {
            await sleep(5);
          }
        });
        expect(response.content).toBe("ok");
        expect(response.usage?.inputTokens).toBe(100);
      }
    } finally {
      await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
    }
  });
});
