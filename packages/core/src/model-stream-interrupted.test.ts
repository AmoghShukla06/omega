import { describe, expect, it } from "vitest";
import {
  AnthropicMessagesProvider,
  chatCompletionsModel,
  createRetryingModelProvider,
  isModelStreamInterruptedError,
  isStreamTransportCutError,
  ModelStreamInterruptedError,
  OmegaRuntime,
  ProviderRegistry,
  structuredResponsesModel,
  ToolRegistry,
  tool,
} from "./index.js";
import { trackModelFetch } from "./model-no-send.js";
import { markModelTransportFinal } from "./model-retry.js";
import { resolveRuntimeModelRetryOptions, retryTransientModelCall } from "./model-transient-retry.js";
import { withStreamCutResendRun } from "./model-stream-cut-resend.js";
import { collectModelStream } from "./streaming.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "./types.js";

const request = {
  messages: [{ role: "user", content: "hi" }],
  tools: [],
} as unknown as ModelRequest;

function cutStream(first: string, error: () => unknown): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (first !== "") controller.enqueue(new TextEncoder().encode(first));
    },
    pull(controller) {
      controller.error(error());
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const chatFrame = (content: string) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`;
const chatOk = `${chatFrame("recovered")}data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;

const partialToolArgFrame = `data: ${JSON.stringify({
  id: "c-tool",
  object: "chat.completion.chunk",
  created: 0,
  model: "m",
  choices: [
    {
      index: 0,
      delta: {
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "call_weather_1",
            type: "function",
            function: { name: "get_weather", arguments: '{"city":"San ' },
          },
        ],
      },
      finish_reason: null,
    },
  ],
})}\n\n`;

const completeToolStream = [
  `data: ${JSON.stringify({
    id: "c-tool",
    object: "chat.completion.chunk",
    created: 0,
    model: "m",
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "call_weather_1",
              type: "function",
              function: { name: "get_weather", arguments: '{"city":"San Francisco"}' },
            },
          ],
        },
        finish_reason: null,
      },
    ],
  })}\n\n`,
  `data: ${JSON.stringify({
    id: "c-tool",
    object: "chat.completion.chunk",
    created: 0,
    model: "m",
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
  })}\n\n`,
  "data: [DONE]\n\n",
].join("");

describe("typed ModelStreamInterruptedError on mid-stream transport cuts", () => {
  it.each([
    [
      "undici terminated UND_ERR_SOCKET",
      () =>
        new TypeError("terminated", {
          cause: Object.assign(new Error("other side closed"), {
            code: "UND_ERR_SOCKET",
            name: "SocketError",
          }),
        }),
    ],
    ["ECONNRESET", () => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })],
    ["EPIPE", () => Object.assign(new Error("write EPIPE"), { code: "EPIPE" })],
    [
      "ERR_STREAM_PREMATURE_CLOSE",
      () => Object.assign(new Error("premature close"), { code: "ERR_STREAM_PREMATURE_CLOSE" }),
    ],
  ] as const)(
    "wraps %s after partial SSE output on ChatCompletions with metadata",
    async (_label, makeErr) => {
      const first = chatFrame("partial");
      const causeErr = makeErr();
      const provider = chatCompletionsModel({
        id: "chat-test",
        baseUrl: "http://127.0.0.1:9/v1",
        model: "m",
        apiKey: "k",
        fetch: (async () => cutStream(first, () => causeErr)) as unknown as typeof fetch,
      });
      const caught = await collectModelStream(provider.stream!(request)).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(isModelStreamInterruptedError(caught)).toBe(true);
      const typed = caught as ModelStreamInterruptedError;
      expect(typed.providerId).toBe("chat-test");
      expect(typed.eventsReceived).toBe(1);
      expect(typed.bytesReceived).toBe(Buffer.byteLength(first));
      expect(typed.transportCut).toBe(true);
      expect(typed.cause).toBe(causeErr);
    },
  );

  it("wraps mid-stream transport cuts on Responses, Anthropic Messages, and Vertex Gemini streams", async () => {
    const err = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    const responsesFirst = `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "hi" })}\n\n`;
    const responses = structuredResponsesModel({
      id: "resp-test",
      baseUrl: "http://127.0.0.1:9/v1",
      model: "m",
      apiKey: "k",
      fetch: (async () => cutStream(responsesFirst, () => err)) as unknown as typeof fetch,
    });
    const rErr = (await collectModelStream(responses.stream!(request)).then(
      () => undefined,
      (e: unknown) => e,
    )) as ModelStreamInterruptedError;
    expect(rErr).toBeInstanceOf(ModelStreamInterruptedError);
    expect(rErr).toMatchObject({
      providerId: "resp-test",
      api: "responses",
      eventsReceived: 1,
      transportCut: true,
      cause: err,
    });

    const anthropicFirst = `data: ${JSON.stringify({ type: "message_start", message: { id: "m1", role: "assistant", usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`;
    const anthropic = new AnthropicMessagesProvider({
      id: "ant-test",
      authMode: "apiKey",
      token: () => "k",
      model: "claude-sonnet-4-6",
      baseUrl: "http://127.0.0.1:9",
      fetch: (async () => cutStream(anthropicFirst, () => err)) as unknown as typeof fetch,
    });
    const aErr = (await collectModelStream(anthropic.stream!(request)).then(
      () => undefined,
      (e: unknown) => e,
    )) as ModelStreamInterruptedError;
    expect(aErr).toBeInstanceOf(ModelStreamInterruptedError);
    expect(aErr).toMatchObject({
      providerId: "ant-test",
      api: "anthropic.messages",
      eventsReceived: 1,
      transportCut: true,
      cause: err,
    });

    const vertexFirst = `data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: "model", parts: [{ text: "hi" }] } }] })}\n\n`;
    const vertex = createVertexGeminiStreamingProvider({
      projectId: "proj",
      location: "us-central1",
      model: "gemini-2.5-flash",
      tokenSource: async () => "tok",
      fetch: (async () => cutStream(vertexFirst, () => err)) as unknown as typeof fetch,
    });
    const vErr = (await collectModelStream(vertex.stream!(request)).then(
      () => undefined,
      (e: unknown) => e,
    )) as ModelStreamInterruptedError;
    expect(vErr).toBeInstanceOf(ModelStreamInterruptedError);
    expect(vErr).toMatchObject({ eventsReceived: 1, transportCut: true, cause: err });
  });

  it("keeps a transport error that already ruled on its replay as the cause, and never resends it", async () => {
    const ruled = Object.assign(new Error("response stream disconnected", { cause: Object.assign(new Error("destroyed"), { code: "ERR_HTTP2_INVALID_SESSION" }) }), {
      code: "TRANSPORT_STREAM_DISCONNECTED", phase: "stream", replaySafe: false,
    });
    let calls = 0;
    const model = () => structuredResponsesModel({
      id: "ruled", baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKey: "k",
      fetch: (async () => {
        calls += 1;
        return cutStream('data: {"type":"response.created"}\n\n', () => ruled);
      }) as unknown as typeof fetch,
    });
    expect(await collectModelStream(model().stream!(request)).catch((error: unknown) => error)).toMatchObject({
      code: "MODEL_STREAM_INTERRUPTED", transportCut: true, cause: ruled,
    });
    expect(calls).toBe(1);

    calls = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model()),
      streaming: "required",
      modelRetry: { enabled: true, maxRetries: 2, baseDelayMs: 0, sleep: async () => {}, resendStreamCutAfterOutput: true },
    });
    await expect(runtime.run(
      { id: "a", name: "A", model: "ruled", instructions: "Go", tools: [], sandbox: { mode: "none" } },
      { input: "hi" },
    )).rejects.toMatchObject({
      code: "MODEL_STREAM_INTERRUPTED", cause: { code: "TRANSPORT_STREAM_DISCONNECTED", replaySafe: false },
    });
    expect(calls).toBe(1);
  });

  it("does not misclassify AbortError or TimeoutError as stream transport cuts", () => {
    expect(
      isStreamTransportCutError(Object.assign(new Error("aborted"), { name: "AbortError" })),
    ).toBe(false);
    expect(
      isStreamTransportCutError(
        new TypeError("terminated", {
          cause: Object.assign(new Error("timeout"), {
            code: "UND_ERR_BODY_TIMEOUT",
            name: "BodyTimeoutError",
          }),
        }),
      ),
    ).toBe(false);
    expect(
      isStreamTransportCutError(
        new TypeError("terminated", {
          cause: Object.assign(new Error("reset"), { code: "UND_ERR_SOCKET" }),
        }),
      ),
    ).toBe(true);
  });

  it("keeps post-output resend OFF by default and resends when explicitly opted in", async () => {
    const cutErr = () =>
      new TypeError("terminated", {
        cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
      });
    let callsDefault = 0;
    const defaultProvider = createRetryingModelProvider(
      chatCompletionsModel({
        id: "m",
        baseUrl: "http://127.0.0.1:9/v1",
        model: "m",
        apiKey: "k",
        fetch: (async () =>
          ++callsDefault === 1
            ? cutStream(chatFrame("partial"), cutErr)
            : new Response(chatOk, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              })) as unknown as typeof fetch,
      }),
      { maxRetries: 2, baseDelayMs: 0, sleep: async () => {} },
    );

    const defaultCaught = await collectModelStream(defaultProvider.stream!(request)).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(defaultCaught).toBeInstanceOf(ModelStreamInterruptedError);
    expect(callsDefault).toBe(1);

    let callsOptIn = 0;
    const events: ModelStreamEvent[] = [];
    const optInProvider = createRetryingModelProvider(
      chatCompletionsModel({
        id: "m",
        baseUrl: "http://127.0.0.1:9/v1",
        model: "m",
        apiKey: "k",
        fetch: (async () =>
          ++callsOptIn === 1
            ? cutStream(chatFrame("partial"), cutErr)
            : new Response(chatOk, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              })) as unknown as typeof fetch,
      }),
      { maxRetries: 2, baseDelayMs: 0, sleep: async () => {}, resendStreamCutAfterOutput: true },
    );

    for await (const ev of optInProvider.stream!(request)) events.push(ev);
    expect(callsOptIn).toBe(2);
    expect(
      events.some(
        (ev) =>
          ev.kind === "model.stream.retracted" && ev.metadata?.resent_after_output_cut === true,
      ),
    ).toBe(true);
    const final = events.find((ev) => ev.kind === "model.stream.completed") as Extract<
      ModelStreamEvent,
      { kind: "model.stream.completed" }
    >;
    expect(final.response.content).toBe("recovered");
  });

  it("handles mid-tool-call-argument stream cut: fails closed by default, retracts and recovers complete arguments when opted in", async () => {
    const cutErr = () =>
      new TypeError("terminated", {
        cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
      });

    let callsDefault = 0;
    const defaultEvents: ModelStreamEvent[] = [];
    const defaultProvider = createRetryingModelProvider(
      chatCompletionsModel({
        id: "tool-cut",
        baseUrl: "http://127.0.0.1:9/v1",
        model: "m",
        apiKey: "k",
        fetch: (async () =>
          ++callsDefault === 1
            ? cutStream(partialToolArgFrame, cutErr)
            : new Response(completeToolStream, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              })) as unknown as typeof fetch,
      }),
      { maxRetries: 2, baseDelayMs: 0, sleep: async () => {} },
    );

    let defaultCaught: unknown;
    try {
      for await (const ev of defaultProvider.stream!(request)) defaultEvents.push(ev);
    } catch (error) {
      defaultCaught = error;
    }
    expect(defaultCaught).toBeInstanceOf(ModelStreamInterruptedError);
    expect(defaultCaught).toMatchObject({
      providerId: "tool-cut",
      api: "chat.completions",
      eventsReceived: 1,
      bytesReceived: Buffer.byteLength(partialToolArgFrame),
      transportCut: true,
    });
    expect(callsDefault).toBe(1);
    expect(defaultEvents.some((ev) => ev.kind === "model.stream.completed")).toBe(false);

    let callsNonIdempotent = 0;
    const nonIdempotentProvider = createRetryingModelProvider(
      chatCompletionsModel({
        id: "tool-cut-veto",
        baseUrl: "http://127.0.0.1:9/v1",
        model: "m",
        apiKey: "k",
        fetch: (async () =>
          ++callsNonIdempotent === 1
            ? cutStream(partialToolArgFrame, cutErr)
            : new Response(completeToolStream, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              })) as unknown as typeof fetch,
      }),
      { maxRetries: 2, baseDelayMs: 0, sleep: async () => {}, resendStreamCutAfterOutput: true },
    );
    const nonIdempotentReq = {
      ...request,
      metadata: { idempotent: false },
    } as unknown as ModelRequest;
    const vetoCaught = await collectModelStream(
      nonIdempotentProvider.stream!(nonIdempotentReq),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(vetoCaught).toBeInstanceOf(ModelStreamInterruptedError);
    expect(callsNonIdempotent).toBe(1);

    let callsOptIn = 0;
    const optInEvents: ModelStreamEvent[] = [];
    const optInProvider = createRetryingModelProvider(
      chatCompletionsModel({
        id: "tool-cut-opt-in",
        baseUrl: "http://127.0.0.1:9/v1",
        model: "m",
        apiKey: "k",
        fetch: (async () =>
          ++callsOptIn === 1
            ? cutStream(partialToolArgFrame, cutErr)
            : new Response(completeToolStream, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              })) as unknown as typeof fetch,
      }),
      { maxRetries: 2, baseDelayMs: 0, sleep: async () => {}, resendStreamCutAfterOutput: true },
    );

    for await (const ev of optInProvider.stream!(request)) optInEvents.push(ev);
    expect(callsOptIn).toBe(2);
    expect(
      optInEvents.some(
        (ev) =>
          ev.kind === "model.stream.retracted" &&
          ev.metadata?.reason === "stream_cut_after_output" &&
          ev.metadata?.resent_after_output_cut === true,
      ),
    ).toBe(true);
    const completed = optInEvents.find((ev) => ev.kind === "model.stream.completed") as Extract<
      ModelStreamEvent,
      { kind: "model.stream.completed" }
    >;
    expect(completed.response.toolCalls).toHaveLength(1);
    expect(completed.response.toolCalls[0]).toMatchObject({
      id: "call_weather_1",
      name: "get_weather",
      arguments: { city: "San Francisco" },
    });
  });

  it("OmegaRuntime never executes truncated tool-call arguments and executes once after resendStreamCutAfterOutput recovery", async () => {
    const cutErr = () =>
      new TypeError("terminated", {
        cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
      });
    const runWithTool = async (resendStreamCutAfterOutput: boolean) => {
      let modelCalls = 0;
      const seenInputs: unknown[] = [];
      const weatherTool = tool({
        name: "get_weather",
        description: "Look up weather for a city.",
        inputSchema: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
          additionalProperties: false,
        },
        execute: async (input) => {
          seenInputs.push(input);
          return { forecast: "sunny", city: (input as { city: string }).city };
        },
      });
      const provider = chatCompletionsModel({
        id: "rt-tool-cut",
        baseUrl: "http://127.0.0.1:9/v1",
        model: "m",
        apiKey: "k",
        fetch: (async () => {
          modelCalls += 1;
          if (modelCalls === 1) return cutStream(partialToolArgFrame, cutErr);
          if (modelCalls === 2)
            return new Response(completeToolStream, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          return new Response(chatOk, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }) as unknown as typeof fetch,
      });
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools: new ToolRegistry().register(weatherTool),
        streaming: "required",
        modelRetry: {
          enabled: true,
          maxRetries: 2,
          baseDelayMs: 0,
          sleep: async () => {},
          resendStreamCutAfterOutput,
        },
      });
      const runPromise = runtime.run(
        {
          id: "a",
          name: "A",
          model: "rt-tool-cut",
          instructions: "Go",
          tools: ["get_weather"],
          sandbox: { mode: "none" },
        },
        { input: "weather in SF" },
      );
      return { runPromise, getModelCalls: () => modelCalls, seenInputs };
    };

    const offRun = await runWithTool(false);
    await expect(offRun.runPromise).rejects.toBeInstanceOf(ModelStreamInterruptedError);
    expect(offRun.getModelCalls()).toBe(1);
    expect(offRun.seenInputs).toEqual([]);

    const onRun = await runWithTool(true);
    const out = await onRun.runPromise;
    expect(out.content).toBe("recovered");
    expect(onRun.getModelCalls()).toBe(3);
    expect(onRun.seenInputs).toEqual([{ city: "San Francisco", callId: "call_weather_1" }]);
  });

  it("OmegaRuntime modelRetry keeps post-output cut non-retryable by default and retries when resendStreamCutAfterOutput is true", async () => {
    const cutErr = () =>
      new TypeError("terminated", {
        cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
      });
    const makeRuntime = (resendStreamCutAfterOutput: boolean) => {
      let calls = 0;
      const provider = chatCompletionsModel({
        id: "rt-cut",
        baseUrl: "http://127.0.0.1:9/v1",
        model: "m",
        apiKey: "k",
        fetch: (async () =>
          ++calls === 1
            ? cutStream(chatFrame("partial"), cutErr)
            : new Response(chatOk, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              })) as unknown as typeof fetch,
      });
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        streaming: "required",
        modelRetry: {
          enabled: true,
          maxRetries: 2,
          baseDelayMs: 0,
          sleep: async () => {},
          resendStreamCutAfterOutput,
        },
      });
      return { runtime, getCalls: () => calls };
    };

    const offRun = makeRuntime(false);
    await expect(
      offRun.runtime.run(
        {
          id: "a",
          name: "A",
          model: "rt-cut",
          instructions: "Go",
          tools: [],
          sandbox: { mode: "none" },
        },
        { input: "hi" },
      ),
    ).rejects.toBeInstanceOf(ModelStreamInterruptedError);
    expect(offRun.getCalls()).toBe(1);

    const onRun = makeRuntime(true);
    const runtimeEvents: ModelStreamEvent[] = [];
    const out = await onRun.runtime.run(
      {
        id: "a",
        name: "A",
        model: "rt-cut",
        instructions: "Go",
        tools: [],
        sandbox: { mode: "none" },
      },
      { input: "hi" },
      {
        onModelStreamEvent: (ev) => {
          runtimeEvents.push(ev);
        },
      },
    );
    expect(out.content).toBe("recovered");
    expect(onRun.getCalls()).toBe(2);
    expect(
      runtimeEvents.some(
        (ev) =>
          ev.kind === "model.stream.retracted" &&
          ev.metadata?.reason === "stream_cut_after_output" &&
          ev.metadata?.resent_after_output_cut === true,
      ),
    ).toBe(true);
  });

  it("an opted-in runtime retry resends only a transport cut an inner wrapper ruled final without spending a retry", async () => {
    const cut = () =>
      new ModelStreamInterruptedError("inner", "chat.completions", "[DONE]", undefined, { eventsReceived: 1, transportCut: true });
    const reset = () => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    const attempts = async (resendStreamCutAfterOutput: boolean, failure: () => unknown): Promise<number> => {
      let calls = 0;
      const policy = resolveRuntimeModelRetryOptions({ enabled: true, maxRetries: 2, baseDelayMs: 0, sleep: async () => {}, resendStreamCutAfterOutput });
      await retryTransientModelCall(async () => {
        calls += 1;
        if (calls === 1) throw failure();
        return "ok";
      }, { policy }).catch(() => undefined);
      return calls;
    };
    // The opt-in resends a cut the inner wrapper ruled final at its first attempt.
    expect(await attempts(true, () => markModelTransportFinal(cut()))).toBe(2);
    // Without the opt-in, the inner ruling binds.
    expect(await attempts(false, () => markModelTransportFinal(cut()))).toBe(1);
    // A cut whose inner retries were spent is never stacked on.
    expect(await attempts(true, () => markModelTransportFinal(cut(), true))).toBe(1);
    // A final failure that is not a typed transport cut still binds, though the same failure unmarked is retried.
    expect(await attempts(true, () => markModelTransportFinal(reset()))).toBe(1);
    expect(await attempts(true, reset)).toBe(2);
  });

  it("OmegaRuntime resendStreamCutAfterOutput still keeps the resend vetoes over a provider whose retry wrapper ruled the cut final", async () => {
    const cutErr = () =>
      new TypeError("terminated", {
        cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
      });
    const runOnce = async (provider: ModelProvider) => {
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        streaming: "required",
        modelRetry: { enabled: true, maxRetries: 2, baseDelayMs: 0, sleep: async () => {}, resendStreamCutAfterOutput: true },
      });
      return runtime.run(
        { id: "a", name: "A", model: provider.id, instructions: "Go", tools: [], sandbox: { mode: "none" } },
        { input: "hi" },
      ).then(() => undefined, (error: unknown) => error);
    };

    // An :online model (the default retry wrapper of chatCompletionsModel rules the cut final first).
    let onlineCalls = 0;
    const online = chatCompletionsModel({
      id: "rt-online",
      baseUrl: "http://127.0.0.1:9/v1",
      model: "openai/gpt-4o:online",
      apiKey: "k",
      fetch: (async () =>
        ++onlineCalls === 1
          ? cutStream(chatFrame("partial"), cutErr)
          : new Response(chatOk, { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch,
    });
    expect(await runOnce(online)).toBeInstanceOf(ModelStreamInterruptedError);
    expect(onlineCalls).toBe(1);

    // A send that granted a remote MCP approval, behind a retry wrapper that does not opt in itself.
    let approvalCalls = 0;
    const trackedApprovalFetch = trackModelFetch(
      (async () => new Response("", { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch,
    );
    const approval = createRetryingModelProvider({
      id: "rt-approval",
      supports: ["text"],
      async generate() {
        return { content: "ok" };
      },
      async *stream() {
        approvalCalls += 1;
        await trackedApprovalFetch("http://127.0.0.1:9/v1/responses", {
          method: "POST",
          body: JSON.stringify({
            model: "gpt-4.1",
            input: [{ type: "mcp_approval_response", approval_request_id: "apr_1", approve: true }],
          }),
        });
        yield { kind: "model.stream.delta", content: "partial" };
        throw new ModelStreamInterruptedError("rt-approval", "responses", "response.completed", undefined, {
          eventsReceived: 1,
          bytesReceived: 7,
          transportCut: true,
          cause: cutErr(),
        });
      },
    }, { maxRetries: 2, baseDelayMs: 0, sleep: async () => {} });
    expect(await runOnce(approval)).toBeInstanceOf(ModelStreamInterruptedError);
    expect(approvalCalls).toBe(1);
  });

  it("postOutputCutGrant vetoes Responses mcpServers, :online models, and unreadable-body providers even when resendStreamCutAfterOutput is true", async () => {
    const cutErr = () =>
      new TypeError("terminated", {
        cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
      });

    const mcpFrames = [
      `data: ${JSON.stringify({ type: "response.output_item.done", item: { type: "mcp_call", id: "mc_1", server_label: "tickets", name: "create_ticket", arguments: "{}", output: "ok" } })}\n\n`,
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Created ticket" })}\n\n`,
    ].join("");
    const mcpOk = [
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "recovered" })}\n\n`,
      `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_ok", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "recovered" }] }] } })}\n\n`,
    ].join("");

    let mcpCalls = 0;
    const mcpProvider = createRetryingModelProvider(
      structuredResponsesModel({
        id: "resp-mcp",
        baseUrl: "http://127.0.0.1:9/v1",
        model: "gpt-4.1",
        apiKey: "k",
        mcpServers: [
          {
            label: "tickets",
            url: "https://mcp.example.test/sse",
            requireApproval: "never",
          },
        ],
        fetch: (async () =>
          ++mcpCalls === 1
            ? cutStream(mcpFrames, cutErr)
            : new Response(mcpOk, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              })) as unknown as typeof fetch,
      }),
      { maxRetries: 2, baseDelayMs: 0, sleep: async () => {}, resendStreamCutAfterOutput: true },
    );
    const mcpCaught = await collectModelStream(mcpProvider.stream!(request)).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(mcpCaught).toBeInstanceOf(ModelStreamInterruptedError);
    expect(mcpCalls).toBe(1);

    let onlineCalls = 0;
    const onlineProvider = createRetryingModelProvider(
      chatCompletionsModel({
        id: "chat-online",
        baseUrl: "http://127.0.0.1:9/v1",
        model: "openai/gpt-4o:online",
        apiKey: "k",
        fetch: (async () =>
          ++onlineCalls === 1
            ? cutStream(chatFrame("partial"), cutErr)
            : new Response(chatOk, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              })) as unknown as typeof fetch,
      }),
      { maxRetries: 2, baseDelayMs: 0, sleep: async () => {}, resendStreamCutAfterOutput: true },
    );
    const onlineCaught = await collectModelStream(onlineProvider.stream!(request)).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(onlineCaught).toBeInstanceOf(ModelStreamInterruptedError);
    expect(onlineCalls).toBe(1);

    let unreadableCalls = 0;
    const customProvider: ModelProvider = {
      id: "custom-unreadable",
      supports: ["text"],
      async generate() {
        return { content: "ok" };
      },
      async *stream() {
        unreadableCalls += 1;
        yield { kind: "model.stream.delta", content: "partial" };
        throw new ModelStreamInterruptedError(
          "custom-unreadable",
          "custom",
          "completed",
          undefined,
          {
            eventsReceived: 1,
            bytesReceived: 7,
            transportCut: true,
            cause: cutErr(),
          },
        );
      },
    };
    const unreadableRetrying = createRetryingModelProvider(customProvider, {
      maxRetries: 2,
      baseDelayMs: 0,
      sleep: async () => {},
      resendStreamCutAfterOutput: true,
    });
    const unreadableCaught = await collectModelStream(unreadableRetrying.stream!(request)).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(unreadableCaught).toBeInstanceOf(ModelStreamInterruptedError);
    expect(unreadableCalls).toBe(1);

    let approvalCalls = 0;
    const trackedApprovalFetch = trackModelFetch(
      (async () =>
        new Response("", {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })) as unknown as typeof fetch,
    );
    const approvalProvider: ModelProvider = {
      id: "approval-grant",
      supports: ["text"],
      async generate() {
        return { content: "ok" };
      },
      async *stream() {
        approvalCalls += 1;
        await trackedApprovalFetch("http://127.0.0.1:9/v1/responses", {
          method: "POST",
          body: JSON.stringify({
            model: "gpt-4.1",
            input: [{ type: "mcp_approval_response", approval_request_id: "apr_1", approve: true }],
          }),
        });
        yield { kind: "model.stream.delta", content: "partial" };
        throw new ModelStreamInterruptedError(
          "approval-grant",
          "responses",
          "response.completed",
          undefined,
          {
            eventsReceived: 1,
            bytesReceived: 7,
            transportCut: true,
            cause: cutErr(),
          },
        );
      },
    };
    const approvalRetrying = createRetryingModelProvider(approvalProvider, {
      maxRetries: 2,
      baseDelayMs: 0,
      sleep: async () => {},
      resendStreamCutAfterOutput: true,
    });
    const approvalCaught = await collectModelStream(approvalRetrying.stream!(request)).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(approvalCaught).toBeInstanceOf(ModelStreamInterruptedError);
    expect(approvalCalls).toBe(1);
  });

  it("before-output typed cut does not take postOutputCutGrant or bypass before-output caps", async () => {
    const cutErr = () =>
      new TypeError("terminated", {
        cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
      });
    const roleOnlyFrame = `data: ${JSON.stringify({
      id: "c",
      object: "chat.completion.chunk",
      created: 0,
      model: "m",
      choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
    })}\n\n`;

    // With resendStreamCutBeforeOutput off (default) and resendStreamCutAfterOutput on,
    // a cut after only a non-output role frame must NOT retry via postOutputCutGrant.
    let callsNoBeforeOptIn = 0;
    const noBeforeProvider = createRetryingModelProvider(
      chatCompletionsModel({
        id: "before-cut-off",
        baseUrl: "http://127.0.0.1:9/v1",
        model: "m",
        apiKey: "k",
        fetch: (async () => {
          callsNoBeforeOptIn += 1;
          return cutStream(roleOnlyFrame, cutErr);
        }) as unknown as typeof fetch,
      }),
      {
        maxRetries: 3,
        baseDelayMs: 0,
        sleep: async () => {},
        resendStreamCutAfterOutput: true,
      },
    );
    const noBeforeCaught = await collectModelStream(noBeforeProvider.stream!(request)).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(noBeforeCaught).toBeInstanceOf(ModelStreamInterruptedError);
    expect(callsNoBeforeOptIn).toBe(1);

    // With both resendStreamCutBeforeOutput and resendStreamCutAfterOutput enabled,
    // a before-output cut must still honor STREAM_CUT_RESENDS_PER_CALL (3 resends => 4 sends total, not maxRetries+1 = 7).
    let callsWithBefore = 0;
    const withBeforeProvider = createRetryingModelProvider(
      chatCompletionsModel({
        id: "before-cut-capped",
        baseUrl: "http://127.0.0.1:9/v1",
        model: "m",
        apiKey: "k",
        fetch: (async () => {
          callsWithBefore += 1;
          return cutStream(roleOnlyFrame, cutErr);
        }) as unknown as typeof fetch,
      }),
      {
        maxRetries: 6,
        baseDelayMs: 0,
        sleep: async () => {},
        resendStreamCutBeforeOutput: true,
        resendStreamCutAfterOutput: true,
      },
    );
    const withBeforeCaught = await collectModelStream(withBeforeProvider.stream!(request)).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(withBeforeCaught).toBeInstanceOf(ModelStreamInterruptedError);
    expect(callsWithBefore).toBe(4);

    // And inside a run scope with resendStreamCutRunBudget: 1, before-output cuts stop at 1 resend (2 sends total).
    let callsRunBudget = 0;
    const runBudgetProvider = createRetryingModelProvider(
      chatCompletionsModel({
        id: "before-cut-run-budget",
        baseUrl: "http://127.0.0.1:9/v1",
        model: "m",
        apiKey: "k",
        fetch: (async () => {
          callsRunBudget += 1;
          return cutStream(roleOnlyFrame, cutErr);
        }) as unknown as typeof fetch,
      }),
      {
        maxRetries: 6,
        baseDelayMs: 0,
        sleep: async () => {},
        resendStreamCutBeforeOutput: true,
        resendStreamCutAfterOutput: true,
        resendStreamCutRunBudget: 1,
      },
    );
    const runBudgetCaught = await collectModelStream(
      withStreamCutResendRun({ runId: "run-budget-1" }, () => runBudgetProvider.stream!(request)),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(runBudgetCaught).toBeInstanceOf(ModelStreamInterruptedError);
    expect(callsRunBudget).toBe(2);
  });

  it("OmegaRuntime canRetryRuntimeStreamError vetoes mcpServers, :online models, idempotent: false, and unreadable bodies", async () => {
    const cutErr = () =>
      new TypeError("terminated", {
        cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
      });

    const mcpFrames = [
      `data: ${JSON.stringify({ type: "response.output_item.done", item: { type: "mcp_call", id: "mc_1", server_label: "tickets", name: "create_ticket", arguments: "{}", output: "ok" } })}\n\n`,
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Created ticket" })}\n\n`,
    ].join("");
    const mcpOk = [
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "recovered" })}\n\n`,
      `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_ok", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "recovered" }] }] } })}\n\n`,
    ].join("");

    // 1. Responses + mcpServers
    let mcpCalls = 0;
    const mcpProvider = structuredResponsesModel({
      id: "rt-mcp",
      baseUrl: "http://127.0.0.1:9/v1",
      model: "gpt-4.1",
      apiKey: "k",
      mcpServers: [
        {
          label: "tickets",
          url: "https://mcp.example.test/sse",
          requireApproval: "never",
        },
      ],
      fetch: (async () =>
        ++mcpCalls === 1
          ? cutStream(mcpFrames, cutErr)
          : new Response(mcpOk, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            })) as unknown as typeof fetch,
    });
    const mcpRuntime = new OmegaRuntime({
      providers: new ProviderRegistry().register(mcpProvider),
      streaming: "required",
      modelRetry: {
        enabled: true,
        maxRetries: 2,
        baseDelayMs: 0,
        sleep: async () => {},
        resendStreamCutAfterOutput: true,
      },
    });
    await expect(
      mcpRuntime.run(
        {
          id: "a",
          name: "A",
          model: "rt-mcp",
          instructions: "Go",
          tools: [],
          sandbox: { mode: "none" },
        },
        { input: "create ticket" },
      ),
    ).rejects.toBeInstanceOf(ModelStreamInterruptedError);
    expect(mcpCalls).toBe(1);

    // 2. :online model
    let onlineCalls = 0;
    const onlineProvider = chatCompletionsModel({
      id: "rt-online",
      baseUrl: "http://127.0.0.1:9/v1",
      model: "openai/gpt-4o:online",
      apiKey: "k",
      fetch: (async () =>
        ++onlineCalls === 1
          ? cutStream(chatFrame("partial"), cutErr)
          : new Response(chatOk, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            })) as unknown as typeof fetch,
    });
    const onlineRuntime = new OmegaRuntime({
      providers: new ProviderRegistry().register(onlineProvider),
      streaming: "required",
      modelRetry: {
        enabled: true,
        maxRetries: 2,
        baseDelayMs: 0,
        sleep: async () => {},
        resendStreamCutAfterOutput: true,
      },
    });
    await expect(
      onlineRuntime.run(
        {
          id: "a",
          name: "A",
          model: "rt-online",
          instructions: "Go",
          tools: [],
          sandbox: { mode: "none" },
        },
        { input: "search news" },
      ),
    ).rejects.toBeInstanceOf(ModelStreamInterruptedError);
    expect(onlineCalls).toBe(1);

    // 3. metadata.idempotent: false
    let nonIdempotentCalls = 0;
    const nonIdempotentProvider = chatCompletionsModel({
      id: "rt-non-idempotent",
      baseUrl: "http://127.0.0.1:9/v1",
      model: "m",
      apiKey: "k",
      fetch: (async () =>
        ++nonIdempotentCalls === 1
          ? cutStream(chatFrame("partial"), cutErr)
          : new Response(chatOk, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            })) as unknown as typeof fetch,
    });
    const nonIdempotentRuntime = new OmegaRuntime({
      providers: new ProviderRegistry().register(nonIdempotentProvider),
      streaming: "required",
      modelRetry: {
        enabled: true,
        maxRetries: 2,
        baseDelayMs: 0,
        sleep: async () => {},
        resendStreamCutAfterOutput: true,
      },
    });
    await expect(
      nonIdempotentRuntime.run(
        {
          id: "a",
          name: "A",
          model: "rt-non-idempotent",
          instructions: "Go",
          tools: [],
          sandbox: { mode: "none" },
        },
        { input: "charge card", metadata: { idempotent: false } },
      ),
    ).rejects.toBeInstanceOf(ModelStreamInterruptedError);
    expect(nonIdempotentCalls).toBe(1);

    // 4. Unreadable body (custom provider without tracked fetch)
    let customCalls = 0;
    const customProvider: ModelProvider = {
      id: "rt-custom",
      supports: ["text"],
      async generate() {
        return { content: "ok" };
      },
      async *stream() {
        customCalls += 1;
        yield { kind: "model.stream.delta", content: "partial" };
        throw new ModelStreamInterruptedError("rt-custom", "custom", "completed", undefined, {
          eventsReceived: 1,
          bytesReceived: 7,
          transportCut: true,
          cause: cutErr(),
        });
      },
    };
    const customRuntime = new OmegaRuntime({
      providers: new ProviderRegistry().register(customProvider),
      streaming: "required",
      modelRetry: {
        enabled: true,
        maxRetries: 2,
        baseDelayMs: 0,
        sleep: async () => {},
        resendStreamCutAfterOutput: true,
      },
    });
    await expect(
      customRuntime.run(
        {
          id: "a",
          name: "A",
          model: "rt-custom",
          instructions: "Go",
          tools: [],
          sandbox: { mode: "none" },
        },
        { input: "hi" },
      ),
    ).rejects.toBeInstanceOf(ModelStreamInterruptedError);
    expect(customCalls).toBe(1);
  });
});
