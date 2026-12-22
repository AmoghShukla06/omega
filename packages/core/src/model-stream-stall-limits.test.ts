/** The stream-idle guard at the transport layer (`modelCall`), with scripted responses and small limits. */
import { describe, expect, it } from "vitest";
import { modelCall } from "./model-call-deadline.js";
import {
  DEFAULT_LOCAL_MODEL_FIRST_BYTE_TIMEOUT_MS,
  DEFAULT_LOCAL_MODEL_STREAM_IDLE_TIMEOUT_MS,
  DEFAULT_MODEL_FIRST_BYTE_TIMEOUT_MS,
  DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS,
  MODEL_FIRST_BYTE_TIMEOUT_ENV,
  MODEL_STREAM_IDLE_TIMEOUT_ENV,
  isHostedOllamaBaseUrl,
  isLocalModelBaseUrl,
  isModelStreamStalledError,
  onModelStreamStallRetry,
  resolveModelStreamStallLimits
} from "./model-stream-stall.js";
import { streamModelResponse } from "./streaming.js";
import type { ModelProvider, ModelStreamEvent } from "./types.js";

/** A body that sends one byte every `everyMs`, `count` times, starting after `firstMs`. */
function drip(firstMs: number, everyMs: number, count: number): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      await new Promise((resolve) => setTimeout(resolve, sent === 0 ? firstMs : everyMs));
      if (sent >= count) return controller.close();
      sent += 1;
      controller.enqueue(new Uint8Array([58]));
    }
  });
}

async function readAll(response: Response): Promise<number> {
  const reader = response.body!.getReader();
  let bytes = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) return bytes;
    bytes += next.value.byteLength;
  }
}

describe("stream-idle guard limits", () => {
  it("does not let an unread error answer's first-byte wait end a later healthy stream of the same call", async () => {
    let requests = 0;
    const fetchImpl = (async () => {
      requests += 1;
      return requests === 1 ? new Response("unauthorized", { status: 401 }) : new Response(drip(10, 20, 12), { status: 200 });
    }) as typeof fetch;
    const call = modelCall(fetchImpl, undefined, { firstByteTimeoutMs: 100, streamIdleTimeoutMs: 100 }, undefined, { providerId: "limits" });
    await call.fetch("http://fixture.invalid/v1", { method: "POST" });
    const healthy = await call.fetch("http://fixture.invalid/v1", { method: "POST" });
    await expect(readAll(healthy)).resolves.toBe(12);
  });

  it("keeps the idle limit off the first byte when the first-byte limit is off", async () => {
    const fetchImpl = (async () => new Response(drip(250, 10, 3), { status: 200 })) as typeof fetch;
    const call = modelCall(fetchImpl, undefined, { firstByteTimeoutMs: 0, streamIdleTimeoutMs: 100 }, undefined, { providerId: "limits" });
    const response = await call.fetch("http://fixture.invalid/v1", { method: "POST" });
    await expect(readAll(response)).resolves.toBe(3);
  });

  it("fails a stream that goes silent after its first byte with an idle stall", async () => {
    const fetchImpl = (async () => new Response(drip(10, 400, 3), { status: 200 })) as typeof fetch;
    const call = modelCall(fetchImpl, undefined, { firstByteTimeoutMs: 1_000, streamIdleTimeoutMs: 100 }, undefined, { providerId: "limits" });
    const response = await call.fetch("http://fixture.invalid/v1", { method: "POST" });
    const error = await readAll(response).then(() => undefined, (caught: unknown) => caught);
    expect(isModelStreamStalledError(error)).toBe(true);
    expect((error as { phase?: unknown }).phase).toBe("idle");
  });

  it("tells a stall-retry listener once and does not resend a stall another layer ruled final", async () => {
    const notices: unknown[] = [];
    const stop = onModelStreamStallRetry((notice) => notices.push(notice));
    let calls = 0;
    const stalls = (final: boolean): ModelProvider => ({
      id: "limits", supports: ["text"],
      async generate() { throw new Error("stream only"); },
      async *stream(): AsyncIterable<ModelStreamEvent> {
        calls += 1;
        const { ModelStreamStalledError } = await import("./model-stream-stall.js");
        throw new ModelStreamStalledError({ phase: "idle", afterMs: 100, providerId: "limits", attempts: final ? 2 : 1 });
      }
    });
    try {
      const events: ModelStreamEvent[] = [];
      const error = await (async () => { for await (const event of streamModelResponse(stalls(false), { messages: [] } as never)) events.push(event); })().then(() => undefined, (caught: unknown) => caught);
      expect(calls).toBe(2);
      expect(notices).toHaveLength(1);
      expect((error as { attempts?: unknown }).attempts).toBe(2);
      calls = 0;
      await (async () => { for await (const event of streamModelResponse(stalls(true), { messages: [] } as never)) void event; })().catch(() => undefined);
      expect(calls).toBe(1);
      expect(notices).toHaveLength(1);
    } finally {
      stop();
    }
  });

  it("keeps hosted defaults short and gives local routes a longer first-byte and idle window", () => {
    expect(resolveModelStreamStallLimits()).toEqual({ firstByteMs: 60_000, idleMs: 180_000 });
    expect(isLocalModelBaseUrl("http://127.0.0.1:1234/v1")).toBe(true);
    expect(isLocalModelBaseUrl("https://api.openai.com/v1")).toBe(false);
    expect(resolveModelStreamStallLimits({}, { local: true })).toEqual({
      firstByteMs: DEFAULT_LOCAL_MODEL_FIRST_BYTE_TIMEOUT_MS,
      idleMs: DEFAULT_LOCAL_MODEL_STREAM_IDLE_TIMEOUT_MS
    });
    expect(isLocalModelBaseUrl("http://[fc00::1]:1234/v1")).toBe(true);
    expect(isLocalModelBaseUrl("http://[::ffff:192.168.1.10]:1234/v1")).toBe(true);
    expect(isLocalModelBaseUrl("https://[2001:db8::1]/v1")).toBe(false);
    expect(isLocalModelBaseUrl("https://model.local/v1")).toBe(true);
    expect(isHostedOllamaBaseUrl("https://ollama.com/v1")).toBe(true);
    expect(isHostedOllamaBaseUrl("https://api.ollama.com/v1")).toBe(true);
    expect(isHostedOllamaBaseUrl("https://ollama.com.evil.example/v1")).toBe(false);
    expect(isHostedOllamaBaseUrl("http://127.0.0.1:11434")).toBe(false);
    expect(resolveModelStreamStallLimits({ firstByteTimeoutMs: 42, streamIdleTimeoutMs: 84 }, { local: true })).toEqual({
      firstByteMs: 42,
      idleMs: 84
    });
  });

  it("defaults stream idle and first-byte stall limits to 180 s and honors env overrides including 0", () => {
    expect(DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS).toBe(180_000);
    expect(DEFAULT_MODEL_FIRST_BYTE_TIMEOUT_MS).toBe(60_000);
    const savedIdle = process.env[MODEL_STREAM_IDLE_TIMEOUT_ENV];
    const savedFirst = process.env[MODEL_FIRST_BYTE_TIMEOUT_ENV];
    try {
      delete process.env[MODEL_STREAM_IDLE_TIMEOUT_ENV];
      delete process.env[MODEL_FIRST_BYTE_TIMEOUT_ENV];
      expect(resolveModelStreamStallLimits()).toEqual({ firstByteMs: 60_000, idleMs: 180_000 });

      process.env[MODEL_STREAM_IDLE_TIMEOUT_ENV] = "0";
      process.env[MODEL_FIRST_BYTE_TIMEOUT_ENV] = "600000";
      expect(resolveModelStreamStallLimits()).toEqual({ firstByteMs: 600_000, idleMs: undefined });
      expect(resolveModelStreamStallLimits({ firstByteTimeoutMs: 0, streamIdleTimeoutMs: 90_000 })).toEqual({
        firstByteMs: undefined,
        idleMs: 90_000
      });
    } finally {
      if (savedIdle === undefined) delete process.env[MODEL_STREAM_IDLE_TIMEOUT_ENV];
      else process.env[MODEL_STREAM_IDLE_TIMEOUT_ENV] = savedIdle;
      if (savedFirst === undefined) delete process.env[MODEL_FIRST_BYTE_TIMEOUT_ENV];
      else process.env[MODEL_FIRST_BYTE_TIMEOUT_ENV] = savedFirst;
    }
  });
});
