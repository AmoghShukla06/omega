import { describe, expect, it } from "vitest";
import {
  ModelStreamInterruptedError,
  chatCompletionsModel,
  gatewayModel,
  runAgent,
  tool,
} from "./index.js";
import { createRetryingModelProvider } from "./model-retry.js";

function sseJson(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

function okStreamResponse(text: string): Response {
  const body =
    sseJson({
      id: "cmpl-1",
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    }) +
    sseJson({
      id: "cmpl-1",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }) +
    "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("SDK default HTTP 429 retry, opt-out, jitter, error.usage, and stream-cut resend", () => {
  it("gatewayModel and chatCompletionsModel retry HTTP 429 by default when retry is omitted", async () => {
    let gwCalls = 0;
    const gwFetch = (async () => {
      gwCalls += 1;
      if (gwCalls === 1) {
        return new Response(JSON.stringify({ error: { message: "Rate limit" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "0" },
        });
      }
      return okStreamResponse("gateway ok with default options");
    }) as typeof globalThis.fetch;

    const gw = gatewayModel({
      id: "gw-default-429",
      model: "standin",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "k",
      fetch: gwFetch,
    });
    const out1 = await runAgent({ name: "a", instructions: "x", model: "gw-default-429" }, "hi", {
      providers: [gw],
      modelRetry: false,
    });
    expect(out1.content).toBe("gateway ok with default options");
    expect(gwCalls).toBe(2);

    let ccCalls = 0;
    const ccFetch = (async () => {
      ccCalls += 1;
      if (ccCalls === 1) {
        return new Response(JSON.stringify({ error: { message: "Rate limit" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "0" },
        });
      }
      return okStreamResponse("chat-completions ok with default options");
    }) as typeof globalThis.fetch;

    const cc = chatCompletionsModel({
      id: "cc-default-429",
      model: "standin",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "k",
      fetch: ccFetch,
    });
    const out2 = await runAgent({ name: "a", instructions: "x", model: "cc-default-429" }, "hi", {
      providers: [cc],
      modelRetry: false,
    });
    expect(out2.content).toBe("chat-completions ok with default options");
    expect(ccCalls).toBe(2);
  });

  it("honors OMEGA_MODEL_RETRY=off|0|false and retry: false opt-outs", async () => {
    for (const flag of ["off", "0", "false", "OFF"]) {
      let calls = 0;
      const gw = gatewayModel({
        id: `gw-optout-${flag}`,
        model: "standin",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKey: "k",
        env: { OMEGA_MODEL_RETRY: flag },
        fetch: (async () => {
          calls += 1;
          return new Response(JSON.stringify({ error: { message: "Rate limit" } }), {
            status: 429,
          });
        }) as typeof globalThis.fetch,
      });
      await expect(
        runAgent({ name: "a", instructions: "x", model: `gw-optout-${flag}` }, "hi", {
          providers: [gw],
          modelRetry: false,
        }),
      ).rejects.toThrow(/429/);
      expect(calls).toBe(1);
    }

    let explicitOffCalls = 0;
    const ccOff = chatCompletionsModel({
      id: "cc-optout",
      model: "standin",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "k",
      retry: false,
      fetch: (async () => {
        explicitOffCalls += 1;
        return new Response(JSON.stringify({ error: { message: "Rate limit" } }), { status: 429 });
      }) as typeof globalThis.fetch,
    });
    await expect(
      runAgent({ name: "a", instructions: "x", model: "cc-optout" }, "hi", {
        providers: [ccOff],
        modelRetry: false,
      }),
    ).rejects.toThrow(/429/);
    expect(explicitOffCalls).toBe(1);
  });

  it("gatewayModel exhaustion attaches prior turn usage to the thrown error", async () => {
    let turnCalls = 0;
    const exhaustFetch = (async () => {
      turnCalls += 1;
      if (turnCalls === 1) {
        const body =
          sseJson({
            id: "cmpl-t1",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "tc1",
                      type: "function",
                      function: { name: "ping", arguments: "{}" },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          }) +
          sseJson({
            id: "cmpl-t1",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
          }) +
          "data: [DONE]\n\n";
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response(JSON.stringify({ error: { message: "Still limited" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "0" },
      });
    }) as typeof globalThis.fetch;

    const ping = tool({
      name: "ping",
      description: "ping",
      inputSchema: {},
      execute: () => ({ pong: true }),
    });
    const gwExhaust = gatewayModel({
      id: "gw-exhaust",
      model: "standin",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "k",
      fetch: exhaustFetch,
      retry: { maxRetries: 1, baseDelayMs: 1 },
    });
    let thrown: unknown;
    try {
      await runAgent({ name: "a", instructions: "x", model: "gw-exhaust", tools: [ping] }, "go", {
        providers: [gwExhaust],
      });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Error);
    const usage = (
      thrown as { usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number } }
    ).usage;
    expect(usage).toBeDefined();
    expect(usage?.totalTokens).toBe(10);
    expect(turnCalls).toBe(3);
  });

  it("resends mid-stream TypeError terminated before visible text and throws ModelStreamInterruptedError after visible text", async () => {
    let attempts = 0;
    let toolRuns = 0;
    const calc = tool({
      name: "calc",
      description: "calc",
      inputSchema: { n: "number" },
      execute: ({ n }: { n: number }) => {
        toolRuns += 1;
        return { value: n * 2 };
      },
    });
    const cutToolFetch = (async () => {
      attempts += 1;
      if (attempts === 1) {
        const body =
          sseJson({
            id: "c1",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "t1",
                      type: "function",
                      function: { name: "calc", arguments: '{"n":21}' },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          }) +
          sseJson({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) +
          "data: [DONE]\n\n";
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (attempts === 2) {
        const encoder = new TextEncoder();
        let sent = false;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(
                encoder.encode(
                  sseJson({
                    id: "c2",
                    choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
                  }),
                ),
              );
            } else {
              controller.error(new TypeError("terminated"));
            }
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      const body =
        sseJson({
          id: "c3",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "answer is 42" },
              finish_reason: null,
            },
          ],
        }) +
        sseJson({ id: "c3", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
        "data: [DONE]\n\n";
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof globalThis.fetch;

    const provider = gatewayModel({
      id: "cut-gw",
      model: "standin",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "k",
      fetch: cutToolFetch,
      retry: false,
    });
    const out = await runAgent(
      { name: "a", instructions: "x", model: "cut-gw", tools: [calc] },
      "compute",
      { providers: [provider], modelRetry: { baseDelayMs: 1, maxDelayMs: 5 } },
    );
    expect(out.content).toBe("answer is 42");
    expect(toolRuns).toBe(1);
    expect(attempts).toBe(3);

    let textCutCalls = 0;
    const cutTextFetch = (async () => {
      textCutCalls += 1;
      const encoder = new TextEncoder();
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(
              encoder.encode(
                sseJson({
                  id: "c-txt",
                  choices: [
                    {
                      index: 0,
                      delta: { role: "assistant", content: "partial text " },
                      finish_reason: null,
                    },
                  ],
                }),
              ),
            );
          } else {
            controller.close();
          }
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof globalThis.fetch;

    const p2 = gatewayModel({
      id: "cut-txt",
      model: "standin",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "k",
      fetch: cutTextFetch,
      retry: false,
    });
    let textCutErr: unknown;
    try {
      await runAgent({ name: "a", instructions: "x", model: "cut-txt" }, "say hi", {
        providers: [p2],
        onModelStreamEvent: () => {},
        modelRetry: { baseDelayMs: 1, maxDelayMs: 5 },
      });
    } catch (e) {
      textCutErr = e;
    }
    expect(textCutErr).toBeInstanceOf(ModelStreamInterruptedError);
    expect((textCutErr as ModelStreamInterruptedError).code).toBe("MODEL_STREAM_INTERRUPTED");
    expect((textCutErr as ModelStreamInterruptedError).providerId).toBe("cut-txt");
    expect(textCutCalls).toBe(1);
  });

  it("applies default full jitter to both exponential backoff and Retry-After delays on default path", async () => {
    const delays: number[] = [];
    let attempt = 0;
    const provider = createRetryingModelProvider(
      {
        id: "stub:jitter",
        supports: ["text"],
        async generate() {
          attempt += 1;
          if (attempt === 1) {
            throw Object.assign(new Error("rate limited"), {
              status: 429,
              replaySafe: true,
              retryAfterMs: 1000,
            });
          }
          if (attempt === 2) {
            throw Object.assign(new Error("rate limited no header"), {
              status: 429,
              replaySafe: true,
            });
          }
          return {
            content: "ok",
            finishReason: "stop",
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
        },
      },
      {
        maxRetries: 3,
        baseDelayMs: 40,
        maxDelayMs: 500,
        random: () => 0.5,
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
    );
    const res = await provider.generate({ messages: [{ role: "user", content: "hi" }] });
    expect(res.content).toBe("ok");
    expect(delays.length).toBe(2);
    expect(delays[0]).toBeGreaterThan(1000);
    expect(delays[0]).toBeLessThanOrEqual(1500);
    expect(delays[1]).toBeGreaterThan(0);
    expect(delays[1]).toBeLessThan(80);
  });
});
