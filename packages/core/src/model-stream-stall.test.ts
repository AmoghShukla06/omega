/**
 * The stream-idle guard against a fake stalling provider: a local HTTP server that speaks Chat Completions SSE and
 * then goes silent in four ways (headers then nothing, a few chunks then nothing, no first byte at all, a slow drip).
 * The limits are scaled down (150 ms idle, 200 ms first byte) so the suite runs fast; `timeoutMs` (3 s) bounds each
 * call so a build without the guard fails the assertions instead of hanging.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BedrockConverseProvider } from "./bedrock-provider.js";
import { CohereChatProvider } from "./cohere-chat.js";
import { AnthropicMessagesProvider, ChatCompletionsCompatibleProvider, ProviderRegistry, StructuredResponsesProvider } from "./models.js";
import { MODEL_FIRST_BYTE_TIMEOUT_ENV, MODEL_STREAM_IDLE_TIMEOUT_ENV } from "./model-stream-stall.js";
import { createRetryingModelProvider, isModelTransportFinal } from "./model-retry.js";
import { OmegaRuntime } from "./runtime.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider, ModelStreamEvent } from "./types.js";

const STATUS_LINE = "Model stream stalled; retrying (1/1)…";
const API_KEY = "sk-stall-fixture-secret-0123456789";
const LIMITS = { firstByteTimeoutMs: 200, streamIdleTimeoutMs: 150, timeoutMs: 3_000 } as const;

type Behaviour = "headers-then-silence" | "chunks-then-silence" | "no-first-byte" | "drip" | "complete";

const chunk = (delta: Record<string, unknown>, finish: string | null = null): string =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: "stall-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

function sseHead(res: ServerResponse): void {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  res.flushHeaders();
}

function complete(res: ServerResponse, text = "steady answer"): void {
  if (!res.headersSent) sseHead(res);
  res.write(chunk({ role: "assistant", content: text }));
  res.write(chunk({}, "stop"));
  res.end("data: [DONE]\n\n");
}

interface FakeServer {
  readonly baseUrl: string;
  readonly requests: () => number;
  readonly close: () => Promise<void>;
}

const servers: FakeServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** Serves `plan[i]` to the i-th request (the last entry repeats). */
async function fakeProvider(plan: readonly Behaviour[]): Promise<FakeServer> {
  let count = 0;
  const open = new Set<ServerResponse>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const behaviour = plan[Math.min(count, plan.length - 1)]!;
    count += 1;
    open.add(res);
    res.on("close", () => open.delete(res));
    req.resume();
    req.on("end", () => {
      if (behaviour === "complete") return complete(res);
      if (behaviour === "headers-then-silence") return sseHead(res);
      if (behaviour === "chunks-then-silence") {
        sseHead(res);
        res.write(chunk({ role: "assistant", content: "partial " }));
        res.write(chunk({ content: "draft" }));
        return;
      }
      if (behaviour === "no-first-byte") return;
      // drip: one byte of an SSE comment every 40 ms for 640 ms (past both limits), then the answer.
      sseHead(res);
      let sent = 0;
      const tick = (): void => {
        if (res.destroyed) return;
        if (sent >= 16) return complete(res, "dripped answer");
        res.write(sent % 2 === 0 ? ":" : "\n");
        sent += 1;
        const timer = setTimeout(tick, 40);
        timers.add(timer);
      };
      tick();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const fake: FakeServer = {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests: () => count,
    close: async () => {
      for (const timer of timers) clearTimeout(timer);
      for (const res of open) res.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
  servers.push(fake);
  return fake;
}

function stallProvider(fake: FakeServer): ModelProvider {
  const inner = new ChatCompletionsCompatibleProvider({
    id: "stall-fixture", model: "stall-model", baseUrl: fake.baseUrl, apiKey: API_KEY, fetch: globalThis.fetch, ...LIMITS
  } as never);
  return createRetryingModelProvider(inner, { sleep: async () => undefined });
}

async function drain(provider: ModelProvider): Promise<{ events: ModelStreamEvent[]; error: unknown; ms: number }> {
  const events: ModelStreamEvent[] = [];
  const started = performance.now();
  try {
    for await (const event of provider.stream!({ messages: [{ role: "user", content: "hello" }] } as never)) events.push(event);
    return { events, error: undefined, ms: performance.now() - started };
  } catch (error) {
    return { events, error, ms: performance.now() - started };
  }
}

const statusEvents = (events: readonly ModelStreamEvent[]): ModelStreamEvent[] =>
  events.filter((event) => event.kind === "model.stream.retracted" && (event.metadata as Record<string, unknown> | undefined)?.status === STATUS_LINE);

function expectStalledEnvelope(error: unknown, phase: "first-byte" | "idle"): void {
  expect(error).toBeInstanceOf(Error);
  const fields = error as Record<string, unknown>;
  expect(fields.code).toBe("MODEL_STREAM_STALLED");
  expect(fields.kind).toBe("limit");
  expect(fields.retryable).toBe(true);
  expect(fields.phase).toBe(phase);
  expect(typeof fields.cause).toBe("string");
  expect(typeof fields.next).toBe("string");
  const cause = fields.cause as string;
  const next = fields.next as string;
  expect(cause).toContain("stall-fixture");
  expect(cause).toContain(phase === "first-byte" ? "0.2 s" : "0.15 s");
  expect(cause).toContain("2 attempts");
  const key = phase === "first-byte" ? "firstByteTimeoutMs" : "streamIdleTimeoutMs";
  const env = phase === "first-byte" ? "OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS" : "OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS";
  expect(next).toContain(key);
  expect(next).toContain(env);
  expect(next).toMatch(/another model/);
  const text = `${(error as Error).message} ${cause} ${next} ${JSON.stringify(error)}`;
  expect(text).not.toContain(API_KEY);
  expect(text).not.toContain("127.0.0.1");
  expect(isModelTransportFinal(error)).toBe(true);
  expect(JSON.parse(JSON.stringify(error))).toMatchObject({ code: "MODEL_STREAM_STALLED", kind: "limit", cause, next, retryable: true });
}

describe("model stream-idle guard", () => {
  it("uses route-aware first-byte defaults for silent Chat Completions, Responses, Anthropic Messages, Cohere and Bedrock streams", async () => {
    const savedFirst = process.env[MODEL_FIRST_BYTE_TIMEOUT_ENV];
    const savedIdle = process.env[MODEL_STREAM_IDLE_TIMEOUT_ENV];
    delete process.env[MODEL_FIRST_BYTE_TIMEOUT_ENV];
    delete process.env[MODEL_STREAM_IDLE_TIMEOUT_ENV];
    vi.useFakeTimers();
    try {
      const silentFetch = (async () => new Response(new ReadableStream<Uint8Array>({ start() {} }), {
        status: 200,
        headers: { "content-type": "text/event-stream" }
      })) as typeof fetch;
      const factories = [
        (baseUrl: string) => new ChatCompletionsCompatibleProvider({
          id: "default-limit-chat", model: "stall-model", baseUrl, apiKey: API_KEY, fetch: silentFetch
        } as never),
        (baseUrl: string) => new StructuredResponsesProvider({
          id: "default-limit-responses", model: "stall-model", baseUrl, apiKey: API_KEY, fetch: silentFetch
        } as never),
        (baseUrl: string) => new AnthropicMessagesProvider({
          id: "default-limit-anthropic", model: "stall-model", baseUrl, token: () => API_KEY, fetch: silentFetch
        } as never),
        (baseUrl: string) => new CohereChatProvider({
          id: "default-limit-cohere", model: "stall-model", baseUrl, apiKey: API_KEY, fetch: silentFetch
        }),
        (endpoint: string) => new BedrockConverseProvider({
          id: "default-limit-bedrock", model: "stall-model", endpoint, region: "us-east-1", apiKey: API_KEY, fetch: silentFetch
        })
      ] as const;
      for (const makeProvider of factories) {
        for (const [baseUrl, expected] of [["http://127.0.0.1:1234/v1", 300_000], ["https://api.openai.com/v1", 60_000]] as const) {
          const pending = drain(makeProvider(baseUrl));
          await vi.advanceTimersByTimeAsync(0);
          await vi.advanceTimersByTimeAsync(expected);
          const result = await pending;
          expect(result.error).toBeInstanceOf(Error);
          expect((result.error as { phase?: unknown }).phase).toBe("first-byte");
          expect((result.error as { afterMs?: unknown }).afterMs).toBe(expected);
          expect((result.error as Error).message).toContain(`${expected / 1000} s`);
        }
      }
    } finally {
      vi.useRealTimers();
      if (savedFirst === undefined) delete process.env[MODEL_FIRST_BYTE_TIMEOUT_ENV];
      else process.env[MODEL_FIRST_BYTE_TIMEOUT_ENV] = savedFirst;
      if (savedIdle === undefined) delete process.env[MODEL_STREAM_IDLE_TIMEOUT_ENV];
      else process.env[MODEL_STREAM_IDLE_TIMEOUT_ENV] = savedIdle;
    }
  });

  it("aborts a stream that sends headers then nothing at the first-byte limit, retries once with the status line, then fails MODEL_STREAM_STALLED", async () => {
    const fake = await fakeProvider(["headers-then-silence"]);
    const { events, error, ms } = await drain(stallProvider(fake));
    expect(fake.requests()).toBe(2);
    expect(statusEvents(events)).toHaveLength(1);
    expectStalledEnvelope(error, "first-byte");
    expect(ms).toBeLessThan(2_500);
  });

  it("resolves a local endpoint's longer first-byte limit and retains it in the retry stall notice", async () => {
    const savedFirst = process.env[MODEL_FIRST_BYTE_TIMEOUT_ENV];
    const savedIdle = process.env[MODEL_STREAM_IDLE_TIMEOUT_ENV];
    process.env[MODEL_FIRST_BYTE_TIMEOUT_ENV] = "40";
    process.env[MODEL_STREAM_IDLE_TIMEOUT_ENV] = "0";
    try {
      const fake = await fakeProvider(["no-first-byte"]);
      const inner = new ChatCompletionsCompatibleProvider({
        id: "local-stall-fixture", model: "stall-model", baseUrl: fake.baseUrl, apiKey: API_KEY, fetch: globalThis.fetch
      } as never);
      const { events, error } = await drain(createRetryingModelProvider(inner, { sleep: async () => undefined }));
      expect(fake.requests()).toBe(2);
      expect(error).toBeInstanceOf(Error);
      expect((error as { phase?: unknown }).phase).toBe("first-byte");
      expect((error as { afterMs?: unknown }).afterMs).toBe(40);
      expect((error as Error).message).toContain("0.04 s");
      expect(statusEvents(events)[0]?.metadata).toMatchObject({ phase: "first-byte", afterMs: 40 });
    } finally {
      if (savedFirst === undefined) delete process.env[MODEL_FIRST_BYTE_TIMEOUT_ENV];
      else process.env[MODEL_FIRST_BYTE_TIMEOUT_ENV] = savedFirst;
      if (savedIdle === undefined) delete process.env[MODEL_STREAM_IDLE_TIMEOUT_ENV];
      else process.env[MODEL_STREAM_IDLE_TIMEOUT_ENV] = savedIdle;
    }
  });

  it("aborts a stream that sends a few chunks then stops at the idle limit, withdraws the draft, retries once, then fails", async () => {
    const fake = await fakeProvider(["chunks-then-silence"]);
    const { events, error } = await drain(stallProvider(fake));
    expect(fake.requests()).toBe(2);
    const kinds = events.map((event) => event.kind);
    const firstStatus = events.indexOf(statusEvents(events)[0]!);
    expect(firstStatus).toBeGreaterThan(kinds.indexOf("model.stream.delta"));
    expect(statusEvents(events)).toHaveLength(1);
    expectStalledEnvelope(error, "idle");
  });

  it("aborts a call that receives no first byte at all (no headers) at the first-byte limit", async () => {
    const fake = await fakeProvider(["no-first-byte"]);
    const { events, error, ms } = await drain(stallProvider(fake));
    expect(fake.requests()).toBe(2);
    expect(statusEvents(events)).toHaveLength(1);
    expectStalledEnvelope(error, "first-byte");
    expect(ms).toBeLessThan(2_500);
  });

  it("does not abort a stream that drips bytes slowly past both limits", async () => {
    const fake = await fakeProvider(["drip"]);
    const { events, error } = await drain(stallProvider(fake));
    expect(error).toBeUndefined();
    expect(fake.requests()).toBe(1);
    expect(statusEvents(events)).toHaveLength(0);
    expect(events.at(-1)?.kind).toBe("model.stream.completed");
  });

  it("answers from the retry when only the first attempt stalls", async () => {
    const fake = await fakeProvider(["headers-then-silence", "complete"]);
    const { events, error } = await drain(stallProvider(fake));
    expect(error).toBeUndefined();
    expect(fake.requests()).toBe(2);
    expect(statusEvents(events)).toHaveLength(1);
    expect(events.at(-1)?.kind).toBe("model.stream.completed");
  });

  it("applies firstByteTimeoutMs to non-streaming Chat Completions calls (and lets firstByteTimeoutMs: 0 opt out)", async () => {
    let count = 0;
    const server = createServer((req, res) => {
      count += 1;
      const attempt = count;
      req.resume();
      req.on("end", () => setTimeout(() => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "c", object: "chat.completion", model: "stall-model", choices: [{ index: 0, message: { role: "assistant", content: attempt === 1 ? "slow whole answer" : "fast retry answer" }, finish_reason: "stop" }] }));
      }, attempt === 1 ? 450 : 20));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push({ baseUrl: "", requests: () => count, close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); } });
    const { port } = server.address() as AddressInfo;
    const retrying = createRetryingModelProvider(new ChatCompletionsCompatibleProvider({
      id: "stall-fixture", model: "stall-model", baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: API_KEY, fetch: globalThis.fetch, ...LIMITS
    } as never));
    const retried = await retrying.generate({ messages: [{ role: "user", content: "hello" }] } as never);
    expect(retried.content).toBe("fast retry answer");
    expect(count).toBe(2);

    count = 0;
    const optedOut = createRetryingModelProvider(new ChatCompletionsCompatibleProvider({
      id: "stall-fixture", model: "stall-model", baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: API_KEY, fetch: globalThis.fetch, ...LIMITS, firstByteTimeoutMs: 0
    } as never));
    const response = await optedOut.generate({ messages: [{ role: "user", content: "hello" }] } as never);
    expect(response.content).toBe("slow whole answer");
    expect(count).toBe(1);
  });

  it("retries a stalled stream once inside the run when the provider has no retry wrapper", async () => {
    const fake = await fakeProvider(["chunks-then-silence"]);
    const provider = new ChatCompletionsCompatibleProvider({
      id: "stall-fixture", model: "stall-model", baseUrl: fake.baseUrl, apiKey: API_KEY, fetch: globalThis.fetch, ...LIMITS
    } as never);
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), streaming: "required", trace: new InMemoryTraceSink() });
    const agent: AgentSpec = { id: "stall-agent", name: "Stall agent", model: "stall-fixture", instructions: "Answer.", tools: [], sandbox: { mode: "none" } };
    const seen: ModelStreamEvent[] = [];
    let thrown: unknown;
    try {
      await runtime.run(agent, { input: "hello" }, { onModelStreamEvent: (event) => { seen.push(event); } });
    } catch (error) {
      thrown = error;
    }
    expect(fake.requests()).toBe(2);
    expect(statusEvents(seen)).toHaveLength(1);
    expectStalledEnvelope(thrown, "idle");
  });

  it("ends a run whose model call stalls twice as failed, with the envelope as the run's cause", async () => {
    const fake = await fakeProvider(["headers-then-silence"]);
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(stallProvider(fake)), streaming: "required", trace });
    const agent: AgentSpec = { id: "stall-agent", name: "Stall agent", model: "stall-fixture", instructions: "Answer.", tools: [], sandbox: { mode: "none" } };
    const seen: ModelStreamEvent[] = [];
    let thrown: unknown;
    try {
      await runtime.run(agent, { input: "hello" }, { onModelStreamEvent: (event) => { seen.push(event); } });
    } catch (error) {
      thrown = error;
    }
    expect(fake.requests()).toBe(2);
    expect(statusEvents(seen)).toHaveLength(1);
    expectStalledEnvelope(thrown, "first-byte");
    const events = trace.events ?? (trace as unknown as { list(): unknown[] }).list();
    const failed = (events as Array<{ kind: string; data: Record<string, unknown> }>).filter((event) => event.kind === "run.failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.data).toMatchObject({
      errorCode: "MODEL_STREAM_STALLED",
      cause: { code: "MODEL_STREAM_STALLED", kind: "limit", retryable: true, cause: expect.stringContaining("stall-fixture"), next: expect.stringContaining("firstByteTimeoutMs") }
    });
    expect((events as Array<{ kind: string }>).some((event) => event.kind === "run.finished")).toBe(false);
  });
});
