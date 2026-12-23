import { describe, expect, it, vi } from "vitest";
import type { ModelProvider } from "@omega/core";
import type { ProviderAccount } from "./account.js";
import { decorateTurnError } from "../chat/auth-error-hint.js";
import { createModelCallMeter, type ModelCallPricing } from "../chat/model-call-meter.js";
import {
  availableQuotaAccounts,
  isCredentialQuotaExhaustion,
  MAX_QUOTA_COOLDOWN_MS,
  quotaAccountsToTry,
  quotaExhaustedUntil,
  withQuotaAccountFallback,
} from "./quota-failover.js";

function account(id: string, quotaExhaustedUntil?: number): ProviderAccount {
  return {
    id,
    providerId: "openrouter",
    label: id,
    authMethod: "api-key",
    scope: "local",
    createdAt: "2026-01-01T00:00:00.000Z",
    status: "active",
    ...(quotaExhaustedUntil !== undefined ? { quotaExhaustedUntil } : {}),
    provenance: "providers-v2",
  };
}

function provider(id: string, generate: ModelProvider["generate"]): ModelProvider {
  return { id, supports: ["text"], generate };
}

const request = { agent: {}, messages: [], tools: [], modalities: ["text"] } as never;

describe("quota-aware provider accounts", () => {
  it("recognizes account quota exhaustion but not a plain burst rate limit", () => {
    expect(isCredentialQuotaExhaustion({ status: 429, message: "insufficient_quota" })).toBe(true);
    expect(isCredentialQuotaExhaustion({ status: 429, message: "too many requests" })).toBe(false);
    expect(isCredentialQuotaExhaustion({ status: 402, message: "payment required" })).toBe(true);
  });

  it("skips an account until its persisted cooldown expires", () => {
    expect(
      availableQuotaAccounts([account("a", 2_000), account("b")], 1_000).map((item) => item.id),
    ).toEqual(["b"]);
    expect(availableQuotaAccounts([account("a", 2_000)], 2_000).map((item) => item.id)).toEqual([
      "a",
    ]);
  });

  it("marks the failed key and switches to the next key in order", async () => {
    const error = Object.assign(new Error("insufficient_quota"), {
      status: 429,
      retryAfterMs: 5_000,
    });
    const markExhausted = vi.fn();
    const first = account("first");
    const second = account("second");
    const fallback = withQuotaAccountFallback({
      candidates: [
        {
          account: first,
          provider: provider("openrouter-model", async () => {
            throw error;
          }),
        },
        {
          account: second,
          provider: provider("openrouter-model", async () => ({ content: "ok" })),
        },
      ],
      markExhausted,
    });

    await expect(fallback.generate(request)).resolves.toEqual({ content: "ok" });
    expect(markExhausted).toHaveBeenCalledWith("first", expect.any(Number));
    expect(markExhausted.mock.calls[0]![1]).toBeGreaterThanOrEqual(Date.now() + 4_900);
    expect(fallback.id).toBe("openrouter-model");
  });

  it("does not expose the account id in the exhausted error", async () => {
    const accountId = "acct_secret-account-id";
    const fallback = withQuotaAccountFallback({
      candidates: [
        {
          account: account(accountId),
          provider: provider("model", async () => {
            throw new Error("insufficient_quota");
          }),
        },
      ],
      markExhausted: () => undefined,
    });
    const error = await fallback.generate(request).catch((caught: unknown) => caught);
    expect(String(error)).not.toContain(accountId);
  });

  it("does not treat a per-minute rate limit that mentions quota as an exhausted account", () => {
    expect(
      isCredentialQuotaExhaustion({
        status: 429,
        message: "Quota exceeded for metric: generate_content_requests per minute per project",
      }),
    ).toBe(false);
    expect(
      isCredentialQuotaExhaustion({
        status: 429,
        message: "Resource has been exhausted (e.g. check quota).",
      }),
    ).toBe(false);
  });

  it("leaves a single account unwrapped: no cooldown, and its own error reaches the turn", async () => {
    const markExhausted = vi.fn();
    const only = provider("model", async () => {
      throw Object.assign(new Error("402 insufficient credits on this account"), { status: 402 });
    });
    const fallback = withQuotaAccountFallback({
      candidates: [{ account: account("only"), provider: only }],
      markExhausted,
    });
    expect(fallback).toBe(only);
    const error = await fallback.generate(request).catch((caught: unknown) => caught);
    expect(markExhausted).not.toHaveBeenCalled();
    expect(decorateTurnError((error as Error).message)).toContain("out of credit");
  });

  it("reports the last account's own error when every account is out of credit", async () => {
    const fallback = withQuotaAccountFallback({
      candidates: [
        {
          account: account("a"),
          provider: provider("model", async () => {
            throw Object.assign(new Error("insufficient_quota (a)"), { status: 429 });
          }),
        },
        {
          account: account("b"),
          provider: provider("model", async () => {
            throw Object.assign(new Error("insufficient_quota (b)"), { status: 429 });
          }),
        },
      ],
      markExhausted: () => undefined,
    });
    const error = await fallback.generate(request).catch((caught: unknown) => caught);
    expect((error as Error).message).toBe("insufficient_quota (b)");
    expect(decorateTurnError((error as Error).message)).toContain("out of credit");
  });

  it("moves past an account still cooling down to the next one", async () => {
    const second = vi.fn(async () => ({ content: "ok" }));
    let firstCalls = 0;
    const fallback = withQuotaAccountFallback({
      candidates: [
        {
          account: account("first"),
          provider: provider("model", async () => {
            firstCalls += 1;
            throw Object.assign(new Error("insufficient_quota"), { status: 429 });
          }),
        },
        { account: account("second"), provider: provider("model", second) },
      ],
      markExhausted: () => undefined,
    });
    await expect(fallback.generate(request)).resolves.toEqual({ content: "ok" });
    await expect(fallback.generate(request)).resolves.toEqual({ content: "ok" });
    expect(firstCalls).toBe(1);
    expect(second).toHaveBeenCalledTimes(2);
  });

  it("tries accounts still cooling down last, the soonest reset first", () => {
    const order = (accounts: readonly ProviderAccount[]) =>
      quotaAccountsToTry(accounts, 1_000).map((item) => item.id);
    expect(order([account("late", 9_000), account("soon", 3_000)])).toEqual(["soon", "late"]);
    expect(order([account("late", 9_000), account("ready"), account("soon", 3_000)])).toEqual([
      "ready",
      "soon",
      "late",
    ]);
    expect(
      order([{ ...account("revoked"), status: "revoked" as never }, account("ready")]),
    ).toEqual(["ready"]);
  });

  it("uses a topped-up account before its stored cooldown ends when the others are out of credit", async () => {
    const markExhausted = vi.fn();
    const spent = Object.assign(new Error("insufficient_quota"), { status: 429 });
    const calls: string[] = [];
    const fallback = withQuotaAccountFallback({
      candidates: [
        {
          account: account("topped-up", Date.now() + 3_600_000),
          provider: provider("model", async () => {
            calls.push("topped-up");
            return { content: "ok from topped-up" };
          }),
        },
        {
          account: account("ready"),
          provider: provider("model", async () => {
            calls.push("ready");
            throw spent;
          }),
        },
      ],
      markExhausted,
    });
    await expect(fallback.generate(request)).resolves.toEqual({ content: "ok from topped-up" });
    expect(calls).toEqual(["ready", "topped-up"]);
    // It answered, so it is ready again and keeps its place as the first account.
    await expect(fallback.generate(request)).resolves.toEqual({ content: "ok from topped-up" });
    expect(calls).toEqual(["ready", "topped-up", "topped-up"]);
    expect(markExhausted.mock.calls.map(([id]) => id)).toEqual(["ready"]);
  });

  it("asks every account again while all are out of credit, records each cooldown once, and recovers after a top-up", async () => {
    const markExhausted = vi.fn();
    let toppedUp = false;
    const calls = { a: 0, b: 0 };
    const make = (id: "a" | "b") =>
      provider("model", async () => {
        calls[id] += 1;
        if (!toppedUp)
          throw Object.assign(new Error(`insufficient_quota (${id})`), { status: 429 });
        return { content: `ok from ${id}` };
      });
    const fallback = withQuotaAccountFallback({
      candidates: [
        { account: account("a"), provider: make("a") },
        { account: account("b"), provider: make("b") },
      ],
      markExhausted,
    });
    for (const asked of [1, 2]) {
      const error = await fallback.generate(request).catch((caught: unknown) => caught);
      expect((error as Error).message).toMatch(/^insufficient_quota \((a|b)\)$/u);
      expect(decorateTurnError((error as Error).message)).toContain("out of credit");
      expect(calls).toEqual({ a: asked, b: asked });
      expect(markExhausted).toHaveBeenCalledTimes(2);
    }
    toppedUp = true;
    await expect(fallback.generate(request)).resolves.toEqual({
      content: expect.stringMatching(/^ok from (a|b)$/u),
    });
    expect(markExhausted).toHaveBeenCalledTimes(2);
  });

  it("streams again after a top-up once every account is out of credit", async () => {
    let toppedUp = false;
    const streaming = (id: string): ModelProvider => ({
      id: "model",
      supports: ["text"],
      generate: async () => ({ content: id }),
      async *stream() {
        if (!toppedUp)
          throw Object.assign(new Error(`insufficient_quota (${id})`), { status: 429 });
        yield { kind: "model.stream.completed", response: { content: `ok from ${id}` } };
      },
    });
    const markExhausted = vi.fn();
    const fallback = withQuotaAccountFallback({
      candidates: [
        { account: account("a"), provider: streaming("a") },
        { account: account("b"), provider: streaming("b") },
      ],
      markExhausted,
    });
    const drain = async () => {
      const events: unknown[] = [];
      for await (const event of fallback.stream!(request)) events.push(event);
      return events;
    };
    const refused = await drain().catch((caught: unknown) => caught);
    expect(decorateTurnError((refused as Error).message)).toContain("out of credit");
    toppedUp = true;
    const events = await drain();
    expect(events).toHaveLength(1);
    expect(markExhausted).toHaveBeenCalledTimes(2);
  });

  it("uses the default cooldown when a provider gives no reset hint", () => {
    expect(quotaExhaustedUntil({ status: 429, message: "insufficient_quota" }, 10)).toBe(
      10 + 60 * 60 * 1000,
    );
  });

  it("caps the recorded cooldown, whatever reset the provider names", () => {
    const year = 365 * 24 * 60 * 60 * 1000;
    const spent = { status: 429, message: "insufficient_quota", retryAfterMs: year };
    expect(quotaExhaustedUntil(spent, 10)).toBe(10 + MAX_QUOTA_COOLDOWN_MS);
    expect(MAX_QUOTA_COOLDOWN_MS).toBe(24 * 60 * 60 * 1000);
  });

  it("gives a per-minute limit a short cooldown, and a daily limit the usual one", () => {
    const gemini = (metric: string, rest = "") => ({
      status: 429,
      message: `429 You exceeded your current quota, please check your plan. Quota exceeded for metric: ${metric}${rest}`,
    });
    expect(quotaExhaustedUntil(gemini("GenerateRequestsPerMinutePerProject"), 0)).toBe(60_000);
    expect(
      quotaExhaustedUntil(gemini("GenerateRequestsPerMinute", " Please retry in 22.5s."), 0),
    ).toBe(22_500);
    expect(
      quotaExhaustedUntil(gemini("GenerateRequestsPerDay", " Please retry in 22.5s."), 0),
    ).toBe(60 * 60 * 1000);
  });

  it("reads Anthropic's low credit balance as an account out of credit", () => {
    expect(
      isCredentialQuotaExhaustion({
        status: 400,
        message: "400 Your credit balance is too low to access the Anthropic API.",
      }),
    ).toBe(true);
  });
});

describe("quota-aware provider accounts behind the call meter", () => {
  // What the meter does to a chat's provider: rebuild it around each physical provider and price that by its id.
  const usage = { inputTokens: 10, outputTokens: 5 };
  const spent = () => Object.assign(new Error("insufficient_quota (first)"), { status: 429 });
  function metered(first: ModelProvider, second: ModelProvider) {
    const asked: ModelCallPricing[] = [];
    const counted: (ModelCallPricing | undefined)[] = [];
    const markExhausted = vi.fn();
    const meter = createModelCallMeter({
      getContext: () => ({ providerId: "gpt-4o", model: "gpt-4o" }),
      beforeCall: (pricing) => asked.push(pricing),
      onCall: (call) => counted.push(call),
    });
    const wrapped = meter.wrapProvider(
      withQuotaAccountFallback({
        candidates: [
          { account: account("acct_first"), provider: first },
          { account: account("acct_second"), provider: second },
        ],
        markExhausted,
      }),
    );
    return { wrapped, asked, counted, markExhausted };
  }

  it("keeps the public model id and prices each account's call by it", async () => {
    const { wrapped, asked, counted, markExhausted } = metered(
      provider("gpt-4o", async () => {
        throw spent();
      }),
      provider("gpt-4o", async () => ({ content: "ok", usage })),
    );
    expect(wrapped.id).toBe("gpt-4o");
    await expect(wrapped.generate(request)).resolves.toMatchObject({ content: "ok" });
    const lead = { providerId: "gpt-4o", model: "gpt-4o" };
    expect(asked).toEqual([
      { ...lead, call: {} },
      { ...lead, call: {} },
    ]);
    expect(counted).toEqual([expect.objectContaining(lead)]);
    expect(counted[0]).not.toHaveProperty("otherProvider");
    expect(markExhausted).toHaveBeenCalledWith("acct_first", expect.any(Number));
  });

  it("keeps the last account's own error and the streamed reply after the rebuild", async () => {
    let toppedUp = false;
    const streaming = (id: string): ModelProvider => ({
      id: "gpt-4o",
      supports: ["text"],
      requestModel: "gpt-4o-wire",
      generate: async () => {
        throw Object.assign(new Error(`insufficient_quota (${id})`), { status: 429 });
      },
      async *stream() {
        if (!toppedUp)
          throw Object.assign(new Error(`insufficient_quota (${id})`), { status: 429 });
        yield { kind: "model.stream.completed", response: { content: `ok from ${id}`, usage } };
      },
    });
    const { wrapped, counted } = metered(streaming("first"), streaming("second"));
    expect(wrapped.requestModel).toBe("gpt-4o-wire");
    const failed = await wrapped.generate(request).catch((caught: unknown) => caught);
    expect((failed as Error).message).toBe("insufficient_quota (second)");
    toppedUp = true;
    const events: unknown[] = [];
    for await (const event of wrapped.stream!(request)) events.push(event);
    expect(events).toHaveLength(1);
    expect(counted).toHaveLength(1);
  });
});
