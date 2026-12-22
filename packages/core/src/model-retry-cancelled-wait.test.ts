import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelProviderHttpError, isRefusedModelRequest } from "./model-provider-http-error.js";
import { createRetryingModelProvider } from "./model-retry.js";
import type { ModelProvider, ModelRequest } from "./types.js";

describe("a cancelled wait before a model retry", () => {
  afterEach(() => vi.useRealTimers());

  it("ends its timer, so a process that has nothing else to do can exit", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const limited: ModelProvider = {
      id: "limited",
      supports: ["text"],
      async generate() {
        calls += 1;
        throw new ModelProviderHttpError(
          "Model provider limited failed: 429 slow down",
          429,
          25_000,
        );
      },
    };
    const controller = new AbortController();
    const request = {
      agent: {},
      messages: [],
      tools: [],
      modalities: ["text"],
      signal: controller.signal,
    } as unknown as ModelRequest;
    const answer = createRetryingModelProvider(limited, {
      isAdditionalReplaySafe: isRefusedModelRequest,
    }).generate(request);
    const failed = expect(answer).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    await failed;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toBe(1);
  });

  it("starts no timer when the request is cancelled just before the wait", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const limited: ModelProvider = {
      id: "limited",
      supports: ["text"],
      async generate() {
        calls += 1;
        throw new ModelProviderHttpError(
          "Model provider limited failed: 429 slow down",
          429,
          25_000,
        );
      },
    };
    const controller = new AbortController();
    const request = {
      agent: {},
      messages: [],
      tools: [],
      modalities: ["text"],
      signal: controller.signal,
    } as unknown as ModelRequest;
    const stopped = new Error("stopped by the caller");
    await expect(
      createRetryingModelProvider(limited, {
        isAdditionalReplaySafe: isRefusedModelRequest,
        onRetry: () => controller.abort(stopped),
      }).generate(request),
    ).rejects.toBe(stopped);
    expect(vi.getTimerCount()).toBe(0);
    expect(calls).toBe(1);
  });
});
