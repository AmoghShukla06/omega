import { describe, expect, it } from "vitest";
import { createRetryingModelProvider } from "./model-retry.js";
import { ChatCompletionsCompatibleProvider } from "./models.js";

function okChatCompletion(text: string): Response {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion",
      model: "gateway-model",
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function gatewayProvider(
  statuses: readonly number[],
  id = "gateway-stub",
): { provider: ChatCompletionsCompatibleProvider; calls: () => number } {
  let idx = 0;
  const fetchImpl: typeof fetch = async () => {
    const status = statuses[idx] ?? 200;
    idx += 1;
    if (status >= 400) {
      return new Response(JSON.stringify({ error: { message: `status ${status}` } }), {
        status,
        headers: { "content-type": "application/json" },
      });
    }
    return okChatCompletion(`ok-after-${idx}`);
  };
  const provider = new ChatCompletionsCompatibleProvider({
    id,
    model: "gateway-model",
    baseUrl: "http://127.0.0.1:41998/v1",
    apiKey: "test-key",
    fetch: fetchImpl,
  });
  return { provider, calls: () => idx };
}

describe("model retry HTTP 500 gateway resilience", () => {
  it("keeps bare resendGatewayErrorStatus: true unchanged and does not resend HTTP 500 by default", async () => {
    const { provider, calls } = gatewayProvider([500, 200]);
    const wrapped = createRetryingModelProvider(provider, {
      maxRetries: 4,
      resendGatewayErrorStatus: true,
      sleep: async () => {},
    });
    await expect(wrapped.generate({ messages: [{ role: "user", content: "hi" }] })).rejects.toThrow(
      /500/,
    );
    expect(calls()).toBe(1);
  });

  it("retries [500, 500, 200] and [503, 500, 200] when resendInternalServerErrorStatus is enabled", async () => {
    for (const sequence of [
      [500, 500, 200],
      [503, 500, 200],
    ] as const) {
      const { provider, calls } = gatewayProvider(sequence);
      const wrapped = createRetryingModelProvider(provider, {
        maxRetries: 4,
        resendGatewayErrorStatus: true,
        resendInternalServerErrorStatus: true,
        sleep: async () => {},
      });
      const res = await wrapped.generate({ messages: [{ role: "user", content: "hi" }] });
      expect(res.content).toBe("ok-after-3");
      expect(calls()).toBe(3);
    }
  });

  it("inherits resendInternalServerErrorStatus across re-wrapping", async () => {
    const { provider, calls } = gatewayProvider([500, 500, 200]);
    const inner = createRetryingModelProvider(provider, {
      maxRetries: 4,
      resendGatewayErrorStatus: true,
      resendInternalServerErrorStatus: true,
      sleep: async () => {},
    });
    const outer = createRetryingModelProvider(inner, {
      maxRetries: 4,
      sleep: async () => {},
    });
    const res = await outer.generate({ messages: [{ role: "user", content: "hi" }] });
    expect(res.content).toBe("ok-after-3");
    expect(calls()).toBe(3);
  });

  it("recovers >= 199/200 concurrent agents under 20% HTTP 500 + 10% HTTP 503 fault injection", async () => {
    let seed = 0x51a7c0de;
    const nextRand = (): number => {
      seed |= 0;
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    const fetchImpl: typeof fetch = async () => {
      const roll = nextRand();
      if (roll < 0.2) return new Response("internal error", { status: 500 });
      if (roll < 0.3) return new Response("unavailable", { status: 503 });
      return okChatCompletion("ok");
    };

    const rawProvider = new ChatCompletionsCompatibleProvider({
      id: "storm-gateway",
      model: "gateway-model",
      baseUrl: "http://127.0.0.1:41997/v1",
      apiKey: "test-key",
      fetch: fetchImpl,
    });

    const wrapped = createRetryingModelProvider(rawProvider, {
      maxRetries: 4,
      resendGatewayErrorStatus: true,
      resendInternalServerErrorStatus: true,
      sleep: async () => {},
    });

    const settled = await Promise.allSettled(
      Array.from({ length: 200 }, (_, idx) =>
        wrapped.generate({ messages: [{ role: "user", content: `turn-${idx}` }] }),
      ),
    );
    const okCount = settled.filter((r) => r.status === "fulfilled").length;
    expect(okCount).toBeGreaterThanOrEqual(199);
  });
});
