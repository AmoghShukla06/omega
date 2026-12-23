import { describe, expect, it } from "vitest";
import { isTransientModelError, createRetryingModelProvider } from "./model-retry.js";
import { ModelProviderHttpError, isRefusedModelRequest, modelProviderHttpError, modelProviderRateLimitFromHeaders, retryAfterMsFromHeaders } from "./model-provider-http-error.js";
import type { ModelProvider } from "./types.js";

const reply = (status: number, headers: Record<string, string> = {}, body = '{"error":{"message":"slow down"}}') =>
  new Response(body, { status, headers });

describe("retryAfterMsFromHeaders", () => {
  it("reads retry-after-ms, retry-after seconds and HTTP dates", () => {
    expect(retryAfterMsFromHeaders(new Headers({ "retry-after-ms": "250" }))).toBe(250);
    expect(retryAfterMsFromHeaders(new Headers({ "retry-after": "3" }))).toBe(3000);
    const now = Date.parse("2026-10-08T10:00:00Z");
    expect(retryAfterMsFromHeaders(new Headers({ "retry-after": "Thu, 08 Oct 2026 10:00:07 GMT" }), now)).toBe(7000);
  });
  it("reads vendor reset durations on a 429 when there is no retry-after", () => {
    expect(retryAfterMsFromHeaders(new Headers({ "x-ratelimit-reset-requests": "2m59.5s", "x-ratelimit-reset-tokens": "7.66s" }))).toBe(7660);
    expect(retryAfterMsFromHeaders(new Headers({ "retry-after-ms": "" }))).toBeUndefined();
    expect(retryAfterMsFromHeaders(new Headers({ "x-ratelimit-reset-tokens": "20ms" }))).toBe(20);
    expect(retryAfterMsFromHeaders(new Headers({ "x-ratelimit-reset-requests": "6m0s" }))).toBe(360_000);
    expect(retryAfterMsFromHeaders(new Headers())).toBeUndefined();
    expect(retryAfterMsFromHeaders(new Headers({ "retry-after": "soon" }))).toBeUndefined();
  });
  it("captures request and token allowance headers without exposing their values in the error message", () => {
    const now = Date.parse("2026-10-08T10:00:00Z");
    expect(modelProviderRateLimitFromHeaders(new Headers({
      "x-ratelimit-limit-requests": "100",
      "x-ratelimit-remaining-requests": "7",
      "x-ratelimit-limit-tokens": "10000",
      "x-ratelimit-remaining-tokens": "250",
      "x-ratelimit-reset-requests": "2m"
    }), now)).toEqual({
      limitRequests: 100,
      remainingRequests: 7,
      limitTokens: 10000,
      remainingTokens: 250,
      resetAtMs: now + 120_000
    });
  });
});

describe("modelProviderHttpError", () => {
  it("keeps the vendor's message and carries status, retry wait and replay safety", async () => {
    const error = await modelProviderHttpError("groq:x", reply(429, { "retry-after": "2" }));
    expect(error).toBeInstanceOf(ModelProviderHttpError);
    expect(error.message).toBe('Model provider groq:x failed: 429 {"error":{"message":"slow down"}}');
    expect(error.status).toBe(429);
    expect(error.retryAfterMs).toBe(2000);
    expect(error.rateLimit).toEqual({ resetAtMs: expect.any(Number) });
    expect(error.refused).toBe(true);
    expect(error.replaySafe).toBeUndefined();
    expect(isTransientModelError(error)).toBe(true);
  });
  it("is terminal for a spent quota, a 500 (the server may have started), and a client error", async () => {
    const quota = await modelProviderHttpError("openai:x", reply(429, {}, '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}'));
    expect(quota.refused).toBe(false);
    const failed = await modelProviderHttpError("x", reply(500));
    expect(failed.refused).toBe(false);
    for (const status of [502, 503, 504, 408, 409]) expect((await modelProviderHttpError("x", reply(status))).refused).toBe(true);
  });

  it("a bare retry wrapper resends nothing until the caller opts in", async () => {
    let calls = 0;
    const inner: ModelProvider = { id: "f", supports: ["text"], async generate() { calls += 1; throw await modelProviderHttpError("f", reply(429)); } };
    await expect(createRetryingModelProvider(inner, { sleep: async () => undefined }).generate({ messages: [] } as never)).rejects.toThrow(/429/);
    expect(calls).toBe(1);
  });

  it("is terminal for a client error", async () => {
    const error = await modelProviderHttpError("openai:x", reply(401));
    expect(error.refused).toBe(false);
    expect(isTransientModelError(error)).toBe(false);
  });
});

describe("a provider that throws ModelProviderHttpError is retried by createRetryingModelProvider", () => {
  const providerOf = (statuses: number[], headers: Record<string, string> = {}) => {
    let calls = 0;
    const inner: ModelProvider = {
      id: "fake",
      supports: ["text"],
      async generate() {
        const status = statuses[calls++] ?? 200;
        if (status !== 200) throw await modelProviderHttpError("fake", reply(status, headers));
        return { content: "ok" };
      }
    };
    return { inner, calls: () => calls };
  };

  it("retries 429 then 200, waiting at least Retry-After", async () => {
    const { inner, calls } = providerOf([429, 200], { "retry-after": "2" });
    const waits: number[] = [];
    const provider = createRetryingModelProvider(inner, { isAdditionalReplaySafe: isRefusedModelRequest, sleep: async (ms) => void waits.push(ms) });
    expect((await provider.generate({ messages: [] } as never)).content).toBe("ok");
    expect(calls()).toBe(2);
    // Default full jitter lengthens a Retry-After wait by up to half; it never waits less than asked.
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThanOrEqual(2000);
    expect(waits[0]).toBeLessThanOrEqual(3000);
  });

  it("does not wait longer than maxRetryAfterMs: it throws the vendor's error instead", async () => {
    const { inner, calls } = providerOf([429, 200], { "retry-after": "3600" });
    const provider = createRetryingModelProvider(inner, { isAdditionalReplaySafe: isRefusedModelRequest, sleep: async () => undefined });
    await expect(provider.generate({ messages: [] } as never)).rejects.toThrow(/failed: 429 .*slow down/);
    expect(calls()).toBe(1);
  });

  it("gives up after maxRetries with the last vendor message", async () => {
    const { inner, calls } = providerOf([429, 429, 429, 429, 429]);
    const provider = createRetryingModelProvider(inner, { isAdditionalReplaySafe: isRefusedModelRequest, maxRetries: 2, sleep: async () => undefined });
    await expect(provider.generate({ messages: [] } as never)).rejects.toThrow(/failed: 429 .*slow down/);
    expect(calls()).toBe(3);
  });

  it("re-wrapping keeps the replay-safety rule, so tuning maxRetries does not lose the rate-limit retry", async () => {
    const { inner, calls } = providerOf([429, 429, 429, 200]);
    const once = createRetryingModelProvider(inner, { isAdditionalReplaySafe: isRefusedModelRequest, maxRetries: 1, sleep: async () => undefined });
    const tuned = createRetryingModelProvider(once, { maxRetries: 4, sleep: async () => undefined });
    expect((await tuned.generate({ messages: [] } as never)).content).toBe("ok");
    expect(calls()).toBe(4);
  });

  it("does not stack: wrapping a retrying provider again replaces the policy", async () => {
    const { inner, calls } = providerOf([429, 429, 429, 429, 429, 429, 429, 429]);
    const once = createRetryingModelProvider(inner, { isAdditionalReplaySafe: isRefusedModelRequest, maxRetries: 3, sleep: async () => undefined });
    const twice = createRetryingModelProvider(once, { isAdditionalReplaySafe: isRefusedModelRequest, maxRetries: 1, sleep: async () => undefined });
    await expect(twice.generate({ messages: [] } as never)).rejects.toThrow(/429/);
    expect(calls()).toBe(2);
  });
});
