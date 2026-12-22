import { describe, expect, it, vi } from "vitest";
import {
  OLLAMA_DEFAULT_BASE_URL,
  OllamaChatProvider,
  createOllamaChatProvider,
  type ModelRequest,
  type ModelStreamEvent
} from "./index.js";

const AGENT = { id: "tester", name: "tester", instructions: "test", model: "ollama/qwen3:8b" } as unknown as ModelRequest["agent"];

interface Recorded {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

function recordingFetch(responses: readonly (() => Response)[]): { fetch: typeof fetch; requests: Recorded[] } {
  const requests: Recorded[] = [];
  let next = 0;
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    // The capability lookup (/api/show) is not a chat turn: it lists nothing here, so no image is refused.
    if (String(input).endsWith("/api/show")) return Response.json({});
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    requests.push({ url: String(input), headers, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    const respond = responses[next];
    next += 1;
    if (respond === undefined) throw new Error("no scripted response left");
    return respond();
  }) as typeof fetch;
  return { fetch: fake, requests };
}

function json(body: unknown, status = 200): () => Response {
  return () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Newline-delimited JSON, split mid-line across chunks the way a socket delivers it. */
function ndjson(lines: readonly Record<string, unknown>[]): () => Response {
  const text = lines.map((line) => `${JSON.stringify(line)}\n`).join("");
  const encoder = new TextEncoder();
  const pieces = [text.slice(0, 17), text.slice(17, 90), text.slice(90)].filter((piece) => piece !== "");
  return () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const piece of pieces) controller.enqueue(encoder.encode(piece));
          controller.close();
        }
      }),
      { status: 200, headers: { "content-type": "application/x-ndjson" } }
    );
}

function request(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agent: AGENT,
    messages: [
      { role: "system", content: "House rules." },
      { role: "user", content: "Where is order A-1001?" }
    ],
    tools: [],
    modalities: ["text"],
    ...overrides
  };
}

const ORDER_TOOL = {
  name: "orders.status",
  description: "Status of one order.",
  inputSchema: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"] }
};

const DONE = { model: "qwen3:8b", created_at: "2026-10-02T00:00:00Z", done: true, done_reason: "stop", prompt_eval_count: 30, eval_count: 9 };

describe("OllamaChatProvider.generate", () => {
  it("posts to <baseUrl>/api/chat with stream false, model options and no key", async () => {
    const wire = recordingFetch([json({ ...DONE, message: { role: "assistant", content: "It has shipped." } })]);
    const provider = createOllamaChatProvider({ model: "qwen3:8b", numCtx: 32768, keepAlive: "10m", fetch: wire.fetch });

    const response = await provider.generate(request({ temperature: 0.1, maxOutputTokens: 256 }));

    expect(provider.id).toBe("ollama/qwen3:8b");
    expect(wire.requests[0]!.url).toBe(`${OLLAMA_DEFAULT_BASE_URL}/api/chat`);
    expect(wire.requests[0]!.headers.authorization).toBeUndefined();
    expect(wire.requests[0]!.body).toEqual({
      model: "qwen3:8b",
      messages: [
        { role: "system", content: "House rules." },
        { role: "user", content: "Where is order A-1001?" }
      ],
      stream: false,
      options: { num_ctx: 32768, temperature: 0.1, num_predict: 256 },
      keep_alive: "10m"
    });
    expect(response.content).toBe("It has shipped.");
    expect(response.usage).toEqual({ inputTokens: 30, outputTokens: 9, totalTokens: 39 });
    expect(provider.billing).toBe("free");
  });

  it("sends tools, maps a tool call (arguments as an object) back, and replays the turn with tool_name", async () => {
    const wire = recordingFetch([
      json({
        ...DONE,
        done_reason: "stop",
        message: { role: "assistant", content: "", tool_calls: [{ function: { name: "orders_status", arguments: { orderId: "A-1001" } } }] }
      }),
      json({ ...DONE, message: { role: "assistant", content: "Shipped." } })
    ]);
    const provider = new OllamaChatProvider({ model: "qwen3:8b", fetch: wire.fetch });

    const first = await provider.generate(request({ tools: [ORDER_TOOL] }));
    expect(wire.requests[0]!.body.tools).toEqual([
      { type: "function", function: { name: "orders_status", description: ORDER_TOOL.description, parameters: ORDER_TOOL.inputSchema } }
    ]);
    expect(first.toolCalls).toEqual([{ id: "ollama_call_0", name: "orders.status", arguments: { orderId: "A-1001" } }]);

    await provider.generate(request({
      tools: [ORDER_TOOL],
      messages: [
        { role: "user", content: "Where is order A-1001?" },
        { role: "assistant", content: "", toolCalls: first.toolCalls! },
        { role: "tool", toolCallId: "ollama_call_0", content: "{\"status\":\"shipped\"}" }
      ]
    }));
    expect(wire.requests[1]!.body.messages).toEqual([
      { role: "user", content: "Where is order A-1001?" },
      { role: "assistant", content: "", tool_calls: [{ function: { name: "orders_status", arguments: { orderId: "A-1001" } } }] },
      { role: "tool", content: "{\"status\":\"shipped\"}", tool_name: "orders_status" }
    ]);
  });

  it("keeps a server-given tool-call id", async () => {
    const wire = recordingFetch([
      json({ ...DONE, message: { role: "assistant", content: "", tool_calls: [{ id: "call_x", function: { index: 0, name: "orders_status", arguments: { orderId: "A" } } }] } })
    ]);
    const provider = new OllamaChatProvider({ model: "m", fetch: wire.fetch });
    const response = await provider.generate(request({ tools: [ORDER_TOOL] }));
    expect(response.toolCalls).toEqual([{ id: "call_x", name: "orders.status", arguments: { orderId: "A" } }]);
  });

  it("parses arguments sent as a JSON string, and names string arguments that do not parse instead of returning {}", async () => {
    const wire = recordingFetch([
      json({
        ...DONE,
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            { function: { name: "orders_status", arguments: "{\"orderId\":\"A-1001\"}" } },
            { function: { name: "orders_status", arguments: "{\"orderId\":\"A-10" } }
          ]
        }
      })
    ]);
    const provider = new OllamaChatProvider({ model: "m", fetch: wire.fetch });
    const response = await provider.generate(request({ tools: [ORDER_TOOL] }));
    expect(response.toolCalls![0]).toEqual({ id: "ollama_call_0", name: "orders.status", arguments: { orderId: "A-1001" } });
    expect(response.toolCalls![1]).toMatchObject({ id: "ollama_call_1", name: "orders.status", arguments: {} });
    expect(response.toolCalls![1]!.argumentsError).toMatch(/^arguments are not valid JSON \(.*; 16 characters\)$/);
  });

  it("sends images as base64 in `images`, from data or a data URL, and refuses an http image URL", async () => {
    const wire = recordingFetch([json({ ...DONE, message: { role: "assistant", content: "A cat." } })]);
    const provider = new OllamaChatProvider({ model: "llava", fetch: wire.fetch });

    await provider.generate(request({
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "What is this?" },
          { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
          { type: "image", url: "data:image/jpeg;base64,d29ybGQ=" }
        ]
      }]
    }));
    expect(wire.requests[0]!.body.messages).toEqual([{ role: "user", content: "What is this?", images: ["aGVsbG8=", "d29ybGQ="] }]);

    await expect(provider.generate(request({
      messages: [{ role: "user", content: [{ type: "image", url: "https://example.com/cat.png" }] }]
    }))).rejects.toThrow("Model provider ollama/llava cannot send an image by URL: Ollama's /api/chat takes base64 image data only.");
    expect(wire.requests).toHaveLength(1);
  });

  it("maps toolChoice none to no tools and refuses toolChoice required", async () => {
    const wire = recordingFetch([json({ ...DONE, message: { role: "assistant", content: "Done." } })]);
    const provider = new OllamaChatProvider({ model: "m", fetch: wire.fetch });
    await provider.generate(request({ tools: [ORDER_TOOL], toolChoice: "none" }));
    expect(wire.requests[0]!.body.tools).toBeUndefined();
    await expect(provider.generate(request({ tools: [ORDER_TOOL], toolChoice: "required" }))).rejects.toThrow(
      "Model provider ollama/m cannot honor toolChoice \"required\": Ollama's /api/chat has no tool_choice field."
    );
    expect(wire.requests).toHaveLength(1);
  });

  it("sends think from the option, a request's effort level, and false for reasoningEffort \"\"", async () => {
    const reply = json({ ...DONE, message: { role: "assistant", content: "ok", thinking: "hmm" } });
    const wire = recordingFetch([reply, reply, reply]);
    const provider = new OllamaChatProvider({ model: "gpt-oss:20b", think: true, format: "json", fetch: wire.fetch });
    const first = await provider.generate(request());
    await provider.generate(request({ reasoningEffort: "high" }));
    await provider.generate(request({ reasoningEffort: "" }));
    expect(wire.requests.map((recorded) => recorded.body.think)).toEqual([true, "high", false]);
    expect(wire.requests[0]!.body.format).toBe("json");
    // Thinking stays out of the answer.
    expect(first.content).toBe("ok");
  });

  it("sends a bearer key for ollama.com, and then bills as paid", async () => {
    const wire = recordingFetch([json({ ...DONE, message: { role: "assistant", content: "ok" } })]);
    const provider = new OllamaChatProvider({ model: "gpt-oss:120b", baseUrl: "https://ollama.com/", apiKey: "ol-key", fetch: wire.fetch });
    await provider.generate(request());
    expect(wire.requests[0]!.url).toBe("https://ollama.com/api/chat");
    expect(wire.requests[0]!.headers.authorization).toBe("Bearer ol-key");
    expect(provider.billing).toBe("paid");
  });

  it("throws Ollama's status and body", async () => {
    const wire = recordingFetch([json({ error: "model \"nope\" not found, try pulling it first" }, 404)]);
    const provider = new OllamaChatProvider({ model: "nope", fetch: wire.fetch });
    const error = await provider.generate(request()).catch((caught: unknown) => caught as Error & { status?: number });
    expect(error.message).toBe("Model provider ollama/nope failed: 404 {\"error\":\"model \\\"nope\\\" not found, try pulling it first\"}");
    expect(error.status).toBe(404);
  });
});

describe("OllamaChatProvider.stream", () => {
  it("uses the longer first-byte default for self-hosted Ollama and the hosted default for Ollama Cloud", async () => {
    vi.useFakeTimers();
    try {
      const silentFetch = (async () => new Response(new ReadableStream<Uint8Array>({ start() {} }), {
        status: 200,
        headers: { "content-type": "application/x-ndjson" }
      })) as typeof fetch;
      for (const [baseUrl, expected] of [["http://127.0.0.1:11434", 300_000], ["https://ollama.com", 60_000]] as const) {
        const provider = new OllamaChatProvider({ model: "m", baseUrl, fetch: silentFetch });
        const pending = (async () => {
          for await (const _event of provider.stream(request())) {
            // The endpoint intentionally never yields a body byte.
          }
        })();
        const settled = pending.then(() => undefined, (error: unknown) => error);
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(expected);
        const error = await settled;
        expect(error).toMatchObject({ phase: "first-byte", afterMs: expected });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads NDJSON: content deltas, thinking as reasoning, tool calls, usage from the done line", async () => {
    const wire = recordingFetch([
      ndjson([
        { model: "qwen3:8b", message: { role: "assistant", content: "", thinking: "Look it up." }, done: false },
        { model: "qwen3:8b", message: { role: "assistant", content: "Checking" }, done: false },
        { model: "qwen3:8b", message: { role: "assistant", content: " now." }, done: false },
        {
          model: "qwen3:8b",
          message: { role: "assistant", content: "", tool_calls: [{ function: { name: "orders_status", arguments: { orderId: "A-1001" } } }] },
          done: false
        },
        { ...DONE, message: { role: "assistant", content: "" } }
      ])
    ]);
    const provider = new OllamaChatProvider({ model: "qwen3:8b", fetch: wire.fetch });

    const events: ModelStreamEvent[] = [];
    for await (const event of provider.stream(request({ tools: [ORDER_TOOL] }))) events.push(event);

    expect(wire.requests[0]!.body.stream).toBe(true);
    expect(events.filter((event) => event.kind === "model.stream.reasoning").map((event) => event.content)).toEqual(["Look it up."]);
    expect(events.filter((event) => event.kind === "model.stream.delta").map((event) => event.content)).toEqual(["Checking", " now."]);
    expect(events.filter((event) => event.kind === "model.stream.tool_call").map((event) => event.toolCall)).toEqual([
      { id: "ollama_call_0", name: "orders.status", arguments: { orderId: "A-1001" } }
    ]);
    expect(events.filter((event) => event.kind === "model.stream.raw")).toHaveLength(5);
    const completed = events.at(-1)!;
    expect(completed.kind).toBe("model.stream.completed");
    expect(completed.response).toMatchObject({
      content: "Checking now.",
      toolCalls: [{ id: "ollama_call_0", name: "orders.status", arguments: { orderId: "A-1001" } }],
      usage: { inputTokens: 30, outputTokens: 9, totalTokens: 39 },
      raw: { provider: "ollama", api: "api/chat", doneReason: "stop" }
    });
  });

  it("throws on an error line in the stream", async () => {
    const wire = recordingFetch([
      ndjson([
        { model: "m", message: { role: "assistant", content: "par" }, done: false },
        { error: "an error was encountered while running the model" }
      ])
    ]);
    const provider = new OllamaChatProvider({ model: "m", fetch: wire.fetch });
    const run = async () => {
      for await (const _event of provider.stream(request())) {
        // drain
      }
    };
    await expect(run()).rejects.toThrow("Model provider ollama/m failed: an error was encountered while running the model");
  });

  it("stops reading when the caller aborts", async () => {
    const controller = new AbortController();
    const encoder = new TextEncoder();
    const wire = recordingFetch([
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              stream.enqueue(encoder.encode(`${JSON.stringify({ message: { content: "first" }, done: false })}\n`));
              // never closes: only the abort ends the read
            }
          }),
          { status: 200 }
        )
    ]);
    const provider = new OllamaChatProvider({ model: "m", fetch: wire.fetch });
    const seen: string[] = [];
    const run = async () => {
      for await (const event of provider.stream(request({ signal: controller.signal }))) {
        if (event.kind === "model.stream.delta") {
          seen.push(String(event.content));
          controller.abort(new Error("stopped by the caller"));
        }
      }
    };
    await expect(run()).rejects.toThrow("stopped by the caller");
    expect(seen).toEqual(["first"]);
  });
});

describe("OllamaChatProvider: an image for a model with no vision", () => {
  const imageRequest = { agent: AGENT, messages: [{ role: "user", content: [{ type: "text", text: "see" }, { type: "image", data: "AAAA", mimeType: "image/png" }] }] } as unknown as ModelRequest;
  const chat = () => Response.json({ message: { role: "assistant", content: "ok" }, done: true });
  function server(capabilities: unknown) {
    const urls: string[] = [];
    const f = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return String(input).endsWith("/api/show") ? Response.json(capabilities === undefined ? {} : { capabilities }) : chat();
    }) as typeof fetch;
    return { f, urls };
  }
  it("is refused before /api/chat when the model lists no vision capability (generate and stream)", async () => {
    const s = server(["completion", "tools"]);
    const p = createOllamaChatProvider({ model: "qwen2.5:3b", fetch: s.f });
    await expect(p.generate(imageRequest)).rejects.toThrow(/does not support required modalities: image/);
    await expect((async () => { for await (const _ of p.stream(imageRequest)) { /* drain */ } })()).rejects.toThrow(/modalities: image/);
    expect(s.urls.filter((u) => u.endsWith("/api/chat"))).toHaveLength(0);
    expect(s.urls.filter((u) => u.endsWith("/api/show"))).toHaveLength(1);
  });
  it("is sent when the model lists vision, and a text-only request never asks /api/show", async () => {
    const s = server(["completion", "vision"]);
    const p = createOllamaChatProvider({ model: "gemma3:4b", fetch: s.f });
    await p.generate(imageRequest);
    expect(s.urls.at(-1)).toMatch(/\/api\/chat$/);
    const t = server(["completion"]);
    await createOllamaChatProvider({ model: "m", fetch: t.f }).generate({ agent: AGENT, messages: [{ role: "user", content: "hi" }] } as unknown as ModelRequest);
    expect(t.urls).toHaveLength(1);
  });
  it("sends the image when the server lists no capabilities at all (an older Ollama)", async () => {
    const s = server(undefined);
    await createOllamaChatProvider({ model: "m", fetch: s.f }).generate(imageRequest);
    expect(s.urls.at(-1)).toMatch(/\/api\/chat$/);
  });
});
