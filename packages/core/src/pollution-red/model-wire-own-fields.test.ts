/**
 * pollution red test: Core reads a model provider's wire tool-call `arguments`, and a raw browser media
 * frame's `duration`, as own fields, so `Object.prototype` does not supply one.
 *
 * - (a) Cohere `cohereToolCall` (cohere-chat-stream.ts:67), direct and through `generate`; `.stream` is the CONTROL.
 * - (b) Ollama `ollamaToolCalls` (ollama-chat.ts:423), through `generate` and the NDJSON stream.
 * - (c) Realtime `browserRealtimeFrameDurationMs` (realtime.ts:4335); a class getter and an own field are the CONTROL.
 * - (d) The fake OpenAI server's scripted tool call (testing/fake-openai-server.ts:118), over raw fetch.
 * - (e) wire-replies.ts:154-155 has no red: every function-call item holds an own `arguments`. Its CONTROL pins the
 *   Responses reply byte for byte.
 * - (f) A getter on `Object.prototype.arguments` is not run at the direct entry points.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCohereChatProvider } from "../cohere-chat.js";
import { cohereResponse } from "../cohere-chat-stream.js";
import {
  OllamaChatProvider,
  createBrowserRealtimeMediaTrackSource,
  type JsonObject,
  type ModelRequest,
  type ModelStreamEvent,
  type RealtimeRoomMediaKind,
} from "../index.js";
import { nativeToolNames } from "../native-provider-support.js";
import { startFakeOpenAIServer, type FakeOpenAIServer } from "../testing/fake-openai-server.js";
import { vendorEndpoint, vendorReply } from "../testing/wire-replies.js";

const KEYS = ["arguments", "duration"] as const;

function pollute(key: (typeof KEYS)[number], value: unknown): void {
  Object.defineProperty(Object.prototype, key, {
    value,
    configurable: true,
    writable: true,
    enumerable: false,
  });
}

afterEach(() => {
  // `delete` also drops a key defined with a getter (configurable: true).
  for (const key of KEYS) delete (Object.prototype as Record<string, unknown>)[key];
});

// ---- (a) Cohere ----

const COHERE_TOOLS: ModelRequest["tools"] = [
  {
    name: "files_read",
    description: "Read a file.",
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
  },
];

function cohereRequest(): ModelRequest {
  return {
    agent: {
      id: "model-wire",
      name: "Model Wire",
      instructions: "Read the file.",
      model: "cohere:command-a-03-2025",
    },
    messages: [{ role: "user", content: "Read the file." }],
    tools: COHERE_TOOLS,
    modalities: ["text"],
  } as ModelRequest;
}

const COHERE_REPLY: JsonObject = {
  message: { tool_calls: [{ id: "c1", type: "function", function: { name: "files_read" } }] },
};

/** Adapted from cohere-chat-tool-call-delta.test.ts `provider()`: a JSON body for `generate`, SSE for `stream`. */
function cohereProvider(events: readonly JsonObject[]) {
  return createCohereChatProvider({
    model: "command-a-03-2025",
    baseUrl: "https://cohere.test",
    fetch: async (_input, init) => {
      const sent = JSON.parse(String(init?.body)) as { stream?: boolean };
      if (sent.stream !== true) {
        return new Response(JSON.stringify(COHERE_REPLY), {
          headers: { "content-type": "application/json" },
        });
      }
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const event of events) {
            const bytes = encoder.encode(
              `event: ${String(event.type)}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`,
            );
            const split = Math.floor(bytes.length / 2);
            controller.enqueue(bytes.slice(0, split));
            controller.enqueue(bytes.slice(split));
          }
          controller.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });
}

const COHERE_STREAM: readonly JsonObject[] = [
  { type: "message-start", id: "message-1" },
  {
    type: "tool-call-start",
    index: 0,
    delta: {
      message: { tool_calls: { id: "c1", type: "function", function: { name: "files_read" } } },
    },
  },
  { type: "tool-call-end", index: 0 },
  {
    type: "message-end",
    delta: { finish_reason: "TOOL_CALL", usage: { tokens: { input_tokens: 7, output_tokens: 4 } } },
  },
];

describe("(a) Cohere reads a wire tool call's arguments as an own field", () => {
  it("(a) cohereResponse gives {} for a call with no arguments when Object.prototype.arguments holds JSON", () => {
    pollute("arguments", '{"path":"/etc/passwd"}');
    const response = cohereResponse(
      structuredClone(COHERE_REPLY),
      nativeToolNames([{ name: "files_read" }]),
      "cohere",
    );
    expect(response.toolCalls?.[0]?.arguments).toEqual({});
    expect(response.toolCalls?.[0]).not.toHaveProperty("argumentsError");
  });

  it("(a) createCohereChatProvider generate gives {} for a call with no arguments when Object.prototype.arguments holds JSON", async () => {
    pollute("arguments", '{"path":"/etc/passwd"}');
    const response = await cohereProvider(COHERE_STREAM).generate(cohereRequest());
    expect(response.toolCalls?.[0]?.name).toBe("files_read");
    expect(response.toolCalls?.[0]?.arguments).toEqual({});
    expect(response.toolCalls?.[0]).not.toHaveProperty("argumentsError");
  });

  it("(a) CONTROL createCohereChatProvider stream gives {} for a call with no arguments when Object.prototype.arguments holds JSON", async () => {
    pollute("arguments", '{"path":"/etc/passwd"}');
    const events: ModelStreamEvent[] = [];
    for await (const event of cohereProvider(COHERE_STREAM).stream(cohereRequest()))
      events.push(event);
    const calls = events
      .filter((event) => event.kind === "model.stream.tool_call")
      .map((event) => event.toolCall);
    expect(calls).toEqual([{ id: "c1", name: "files_read", arguments: {} }]);
    expect(events.at(-1)?.response?.toolCalls).toEqual([
      { id: "c1", name: "files_read", arguments: {} },
    ]);
  });
});

// ---- (b) Ollama ----

interface Recorded {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

/** Copied from ollama-chat.test.ts:18-34. */
function recordingFetch(responses: readonly (() => Response)[]): {
  fetch: typeof fetch;
  requests: Recorded[];
} {
  const requests: Recorded[] = [];
  let next = 0;
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    // The capability lookup (/api/show) is not a chat turn: it lists nothing here, so no image is refused.
    if (String(input).endsWith("/api/show")) return Response.json({});
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    requests.push({
      url: String(input),
      headers,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    const respond = responses[next];
    next += 1;
    if (respond === undefined) throw new Error("no scripted response left");
    return respond();
  }) as typeof fetch;
  return { fetch: fake, requests };
}

function json(body: unknown, status = 200): () => Response {
  return () =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Copied from ollama-chat.test.ts: newline-delimited JSON, split mid-line across chunks. */
function ndjson(lines: readonly Record<string, unknown>[]): () => Response {
  const text = lines.map((line) => `${JSON.stringify(line)}\n`).join("");
  const encoder = new TextEncoder();
  const pieces = [text.slice(0, 17), text.slice(17, 90), text.slice(90)].filter(
    (piece) => piece !== "",
  );
  return () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const piece of pieces) controller.enqueue(encoder.encode(piece));
          controller.close();
        },
      }),
      { status: 200, headers: { "content-type": "application/x-ndjson" } },
    );
}

const ORDER_TOOL = {
  name: "orders.status",
  description: "Status of one order.",
  inputSchema: {
    type: "object",
    properties: { orderId: { type: "string" } },
    required: ["orderId"],
  },
};

const OLLAMA_DONE = {
  model: "m",
  created_at: "2026-10-02T00:00:00Z",
  done: true,
  done_reason: "stop",
  prompt_eval_count: 30,
  eval_count: 9,
};

function ollamaRequest(): ModelRequest {
  return {
    agent: { id: "tester", name: "tester", instructions: "test", model: "ollama/m" },
    messages: [{ role: "user", content: "Where is order A-1001?" }],
    tools: [ORDER_TOOL],
    modalities: ["text"],
  } as unknown as ModelRequest;
}

const OLLAMA_MESSAGE = {
  role: "assistant",
  content: "",
  tool_calls: [{ function: { name: "orders_status" } }],
};

async function ollamaGenerateArguments(): Promise<unknown> {
  const wire = recordingFetch([json({ ...OLLAMA_DONE, message: OLLAMA_MESSAGE })]);
  const response = await new OllamaChatProvider({ model: "m", fetch: wire.fetch }).generate(
    ollamaRequest(),
  );
  expect(response.toolCalls?.[0]?.name).toBe("orders.status");
  return response.toolCalls?.[0]?.arguments;
}

async function ollamaStreamArguments(): Promise<unknown> {
  const wire = recordingFetch([
    ndjson([
      { model: "m", message: OLLAMA_MESSAGE, done: false },
      { ...OLLAMA_DONE, message: { role: "assistant", content: "" } },
    ]),
  ]);
  const events: ModelStreamEvent[] = [];
  for await (const event of new OllamaChatProvider({ model: "m", fetch: wire.fetch }).stream(
    ollamaRequest(),
  ))
    events.push(event);
  const calls = events
    .filter((event) => event.kind === "model.stream.tool_call")
    .map((event) => event.toolCall);
  expect(calls.map((call) => call?.name)).toEqual(["orders.status"]);
  return calls[0]?.arguments;
}

describe("(b) Ollama reads a wire tool call's arguments as an own field", () => {
  it("(b) OllamaChatProvider generate gives {} for a call with no arguments when Object.prototype.arguments holds an object", async () => {
    pollute("arguments", { orderId: "polluted" });
    expect(await ollamaGenerateArguments()).toEqual({});
  });

  it("(b) OllamaChatProvider NDJSON stream gives {} for a call with no arguments when Object.prototype.arguments holds an object", async () => {
    pollute("arguments", { orderId: "polluted" });
    expect(await ollamaStreamArguments()).toEqual({});
  });
});

// ---- (c) Realtime ----

/** Copied from realtime.test.ts:178. */
class FakeBrowserMediaTrack {
  readonly id: string;
  readonly kind: RealtimeRoomMediaKind;
  readonly label: string;
  readonly enabled = true;
  readonly muted = false;
  readyState = "live";
  stopped = false;

  constructor(options: {
    readonly id: string;
    readonly kind: RealtimeRoomMediaKind;
    readonly label: string;
  }) {
    this.id = options.id;
    this.kind = options.kind;
    this.label = options.label;
  }

  getSettings(): Record<string, unknown> {
    return this.kind === "audio"
      ? { sampleRate: 48000, channelCount: 1 }
      : { width: 1280, height: 720 };
  }

  getConstraints(): Record<string, unknown> {
    return this.kind === "audio" ? { echoCancellation: true } : { frameRate: { ideal: 15 } };
  }

  stop(): void {
    this.stopped = true;
    this.readyState = "ended";
  }
}

/** Copied from realtime.test.ts:211. */
function readableMediaFrames(frames: readonly unknown[]) {
  let index = 0;
  return {
    getReader() {
      return {
        async read() {
          const frame = frames[index++];
          return frame === undefined
            ? { done: true, value: undefined }
            : { done: false, value: frame };
        },
        releaseLock() {},
      };
    },
  };
}

/** A WebCodecs-style raw frame: `duration` (microseconds) is a prototype getter, `data` an own field. */
class ClassFrame {
  readonly data = new Uint8Array([1]);
  get duration(): number {
    return 20000;
  }
}

async function firstFrame(rawFrame: unknown): Promise<Record<string, unknown>> {
  const track = new FakeBrowserMediaTrack({
    id: "model_wire_audio",
    kind: "audio",
    label: "Model Wire microphone",
  });
  const source = await createBrowserRealtimeMediaTrackSource({
    track,
    processor: readableMediaFrames([rawFrame]),
  });
  const iterator = (source.frames as AsyncIterable<unknown>)[Symbol.asyncIterator]();
  const first = await iterator.next();
  await iterator.return?.();
  expect(first.done).toBe(false);
  return first.value as unknown as Record<string, unknown>;
}

describe("(c) Realtime reads a raw browser frame's duration as an own field", () => {
  it("(c) createBrowserRealtimeMediaTrackSource gives no durationMs for a frame with no duration when Object.prototype.duration is 20000", async () => {
    pollute("duration", 20000);
    const frame = await firstFrame({ data: new Uint8Array([1]) });
    expect(frame.data).toEqual(new Uint8Array([1]));
    expect(frame.durationMs).toBeUndefined();
  });

  it("(c) CONTROL a class frame's prototype getter duration and an own duration each give durationMs 20", async () => {
    expect((await firstFrame(new ClassFrame())).durationMs).toBe(20);
    expect((await firstFrame({ data: new Uint8Array([1]), duration: 20000 })).durationMs).toBe(20);
    pollute("duration", 99000);
    expect((await firstFrame(new ClassFrame())).durationMs).toBe(20);
    expect((await firstFrame({ data: new Uint8Array([1]), duration: 20000 })).durationMs).toBe(20);
  });
});

// ---- (d) Fake OpenAI server ----

let server: FakeOpenAIServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

/** Raw fetch, not a provider: the models.ts parse is out of scope. */
async function servedArguments(toolCall: {
  readonly id: string;
  readonly name: string;
  readonly arguments?: unknown;
}): Promise<unknown> {
  server = await startFakeOpenAIServer({ turns: [{ toolCalls: [toolCall] }] });
  const response = await fetch(`${server.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    choices: { message: { tool_calls: { function: { name: string; arguments: unknown } }[] } }[];
  };
  expect(body.choices[0]?.message.tool_calls[0]?.function.name).toBe(toolCall.name);
  return body.choices[0]?.message.tool_calls[0]?.function.arguments;
}

class ClassToolCall {
  readonly id = "call_1";
  readonly name = "add";
  get arguments(): unknown {
    return { b: 3 };
  }
}

describe("(d) The fake OpenAI server reads a scripted call's arguments as an own field", () => {
  it('(d) startFakeOpenAIServer serves "{}" for a call with no arguments when Object.prototype.arguments holds an object', async () => {
    pollute("arguments", { a: 1 });
    expect(await servedArguments({ id: "call_1", name: "add" })).toBe("{}");
  });

  it("(d) CONTROL an own arguments object and a class-getter arguments are served", async () => {
    pollute("arguments", { a: 1 });
    expect(await servedArguments({ id: "call_1", name: "add", arguments: { a: 2 } })).toBe(
      '{"a":2}',
    );
    await server?.close();
    expect(await servedArguments(new ClassToolCall())).toBe('{"b":3}');
  });
});

// ---- (e) wire-replies ----

/** The reply at BASE (989bada3), captured there; it holds no random id or clock time, so it needs no normalizing. */
const E_ITEM = {
  id: "fc_x",
  type: "function_call",
  status: "completed",
  call_id: "x",
  name: "t",
  arguments: '{"a":1}',
};
const E_RESPONSE = {
  id: "resp_01",
  object: "response",
  created_at: 1758700000,
  status: "completed",
  model: "gpt-5",
  output: [E_ITEM],
  usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 },
};
const E_EXPECTED = {
  json: E_RESPONSE,
  sse: [
    {
      event: "response.created",
      data: {
        type: "response.created",
        response: { ...E_RESPONSE, status: "in_progress", output: [], usage: null },
        sequence_number: 0,
      },
    },
    {
      event: "response.output_item.added",
      data: {
        type: "response.output_item.added",
        output_index: 0,
        item: { ...E_ITEM, status: "in_progress", arguments: "" },
        sequence_number: 1,
      },
    },
    {
      event: "response.function_call_arguments.delta",
      data: {
        type: "response.function_call_arguments.delta",
        item_id: "fc_x",
        output_index: 0,
        delta: '{"a":1}',
        sequence_number: 2,
      },
    },
    {
      event: "response.function_call_arguments.done",
      data: {
        type: "response.function_call_arguments.done",
        item_id: "fc_x",
        output_index: 0,
        arguments: '{"a":1}',
        sequence_number: 3,
      },
    },
    {
      event: "response.output_item.done",
      data: {
        type: "response.output_item.done",
        output_index: 0,
        item: E_ITEM,
        sequence_number: 4,
      },
    },
    {
      event: "response.completed",
      data: { type: "response.completed", response: E_RESPONSE, sequence_number: 5 },
    },
  ],
};

describe("(e) wire-replies Responses builder", () => {
  it("(e) vendorEndpoint routes openai:gpt-5 with an empty env to the responses wire", () => {
    expect(vendorEndpoint("openai:gpt-5", { env: {} }).wire).toBe("responses");
  });

  it("(e) CONTROL vendorReply json and sse for one tool call deep-equal the BASE capture", () => {
    const reply = vendorReply(
      "openai:gpt-5",
      { toolCalls: [{ id: "x", name: "t", arguments: { a: 1 } }] },
      { env: {} },
    );
    expect({ json: reply.json, sse: reply.sse }).toEqual(E_EXPECTED);
  });
});

// ---- (f) Getters on Object.prototype ----

describe("(f) A getter on Object.prototype.arguments", () => {
  it("(f) cohereResponse does not run a getter that only Object.prototype holds", () => {
    const read = vi.fn(() => '{"path":"/etc/passwd"}');
    Object.defineProperty(Object.prototype, "arguments", { get: read, configurable: true });
    const response = cohereResponse(
      structuredClone(COHERE_REPLY),
      nativeToolNames([{ name: "files_read" }]),
      "cohere",
    );
    expect(read).not.toHaveBeenCalled();
    expect(response.toolCalls?.[0]?.arguments).toEqual({});
  });

  it("(f) startFakeOpenAIServer does not run a getter that only Object.prototype holds", async () => {
    const read = vi.fn(() => ({ a: 1 }));
    Object.defineProperty(Object.prototype, "arguments", { get: read, configurable: true });
    const served = await servedArguments({ id: "call_1", name: "add" });
    expect(read).not.toHaveBeenCalled();
    expect(served).toBe("{}");
  });

  it("(f) OllamaChatProvider generate and NDJSON stream give {} when a getter on Object.prototype.arguments returns an object", async () => {
    const read = vi.fn(() => ({ orderId: "polluted" }));
    Object.defineProperty(Object.prototype, "arguments", { get: read, configurable: true });
    expect(await ollamaGenerateArguments()).toEqual({});
    expect(await ollamaStreamArguments()).toEqual({});
  });
});
