import { describe, expect, it } from "vitest";
import { markModelTransportFinal, ModelProviderHttpError } from "@omega/core";
import {
  CHAT_RETRY_DELAY_CAP_MS,
  DEFAULT_CHAT_MAX_RETRIES,
  isTransientChatError,
  isTransientChatErrorForRetryWindow,
  resolveExplicitMaxRetries,
  resolveExplicitRetryWindowMs,
  resolveMaxRetries,
  resolveRetryWindowMs,
  retryDelayMs
} from "./chat/retry-policy.js";

describe("chat retry policy", () => {
  it("resolves the max retry budget from args", () => {
    expect(resolveMaxRetries([])).toBe(DEFAULT_CHAT_MAX_RETRIES);
    expect(resolveMaxRetries(["--max-retries", "0"])).toBe(0);
    expect(resolveMaxRetries(["--max-retries", "3.8"])).toBe(3);
    expect(resolveMaxRetries(["--max-retries", "-1"])).toBe(DEFAULT_CHAT_MAX_RETRIES);
    expect(resolveMaxRetries(["--max-retries", "nope"])).toBe(DEFAULT_CHAT_MAX_RETRIES);
    expect(resolveExplicitMaxRetries([])).toBeUndefined();
    expect(resolveExplicitMaxRetries(["--max-retries", "3.8"])).toBe(3);
  });

  it("resolves an opt-in bounded retry window in seconds", () => {
    expect(resolveRetryWindowMs([])).toBe(0);
    expect(resolveRetryWindowMs(["--retry-window", "2.5"])).toBe(2500);
    expect(resolveExplicitRetryWindowMs(["--retry-window", "0"])).toBe(0);
    expect(() => resolveExplicitRetryWindowMs(["--retry-window", "nope"])).toThrow("--retry-window must be a non-negative finite number of seconds.");
    expect(resolveRetryWindowMs(["--retry-window", "999999"])).toBe(24 * 60 * 60 * 1000);
  });

  it("classifies transient provider failures", () => {
    expect(isTransientChatError(new Error("503 Service Unavailable"))).toBe(true);
    expect(isTransientChatError(new Error("429 too many requests"))).toBe(true);
    expect(isTransientChatError(new Error("fetch failed: ECONNRESET"))).toBe(true);
    expect(isTransientChatError(new Error("gateway timeout, try again"))).toBe(true);
    expect(isTransientChatError(Object.assign(new Error("provider failure"), { status: 500 }))).toBe(true);
    expect(isTransientChatError({ status: 408 })).toBe(true);
    expect(isTransientChatError({ status: 409 })).toBe(true);
    expect(isTransientChatError({ status: 599 })).toBe(true);
  });

  it("keeps transport-final decisions out of the ordinary retry loop", () => {
    const exhausted = markModelTransportFinal(Object.assign(new Error("503 Service Unavailable"), { status: 503 }), true);
    expect(isTransientChatError(exhausted)).toBe(false);
    expect(isTransientChatError(markModelTransportFinal(Object.assign(new Error("503 Service Unavailable"), { status: 503 })))).toBe(false);
    expect(isTransientChatError(markModelTransportFinal(Object.assign(new Error("503 Service Unavailable"), { status: 503, replaySafe: true }), true))).toBe(false);
  });

  it("admits only spent transient transport finals to the bounded retry window", () => {
    const exhausted = markModelTransportFinal(Object.assign(new Error("503 Service Unavailable"), { status: 503 }), true);
    expect(isTransientChatErrorForRetryWindow(exhausted)).toBe(true);
    expect(isTransientChatErrorForRetryWindow(markModelTransportFinal(Object.assign(new Error("503 Service Unavailable"), { status: 503 })))).toBe(false);
    expect(isTransientChatErrorForRetryWindow(markModelTransportFinal(Object.assign(new Error("503 Service Unavailable"), { status: 503, replaySafe: false }), true))).toBe(false);
    expect(isTransientChatErrorForRetryWindow(markModelTransportFinal(Object.assign(new Error("401 Unauthorized"), { status: 401 }), true))).toBe(false);
  });

  it("refuses bounded-window replays after dispatched or unknown gateway requests", () => {
    const dispatched = markModelTransportFinal(new ModelProviderHttpError(
      "Model provider fixture failed: 503",
      503,
      undefined,
      undefined,
      undefined,
      undefined,
      { dispatched: true },
    ), true);
    const unknown = markModelTransportFinal(new ModelProviderHttpError(
      "Model provider fixture failed: 503",
      503,
      undefined,
      undefined,
      undefined,
      undefined,
      { dispatched: "unknown" },
    ), true);
    expect(isTransientChatErrorForRetryWindow(dispatched)).toBe(false);
    expect(isTransientChatErrorForRetryWindow(unknown)).toBe(false);
  });

  it("uses typed transport metadata through runtime wrappers", () => {
    const requestFailure = Object.assign(new Error("private TLS transport detail"), {
      name: "CodexTransportError",
      code: "CODEX_TRANSPORT_REQUEST_FAILED",
      phase: "request",
      replaySafe: true,
      retryable: true
    });
    const streamFailure = Object.assign(new Error("fetch failed: socket terminated"), {
      name: "CodexTransportError",
      code: "CODEX_TRANSPORT_STREAM_DISCONNECTED",
      phase: "stream",
      replaySafe: false,
      retryable: false
    });

    expect(isTransientChatError(new Error("model provider failed", { cause: requestFailure }))).toBe(true);
    expect(isTransientChatError(new Error("model provider failed", { cause: streamFailure }))).toBe(false);
  });

  it("keeps abort and replay-forbidden metadata authoritative", () => {
    const abortedRequest = Object.assign(new Error("request transport failed", {
      cause: new DOMException("cancelled", "AbortError")
    }), {
      phase: "request",
      replaySafe: true,
      retryable: true
    });
    const contradictoryStream = Object.assign(new Error("response stream disconnected"), {
      phase: "stream",
      replaySafe: false,
      retryable: true
    });

    expect(isTransientChatError(abortedRequest)).toBe(false);
    expect(isTransientChatError(contradictoryStream)).toBe(false);
  });

  it("lets non-transient policy/auth/abort failures take precedence", () => {
    expect(isTransientChatError(new Error("401 Unauthorized: invalid api key"))).toBe(false);
    expect(isTransientChatError(new Error("content_policy safety rejection"))).toBe(false);
    expect(isTransientChatError(new Error("AbortError: operation aborted"))).toBe(false);
    expect(isTransientChatError(Object.assign(new Error("provider failure"), { status: 425 }))).toBe(false);
    expect(isTransientChatError(Object.assign(new Error("401 but unavailable"), { status: 401 }))).toBe(false);
  });

  it("caps exponential retry delays", () => {
    expect(retryDelayMs(1)).toBe(500);
    expect(retryDelayMs(2)).toBe(1000);
    expect(retryDelayMs(4)).toBe(4000);
    expect(retryDelayMs(12)).toBe(CHAT_RETRY_DELAY_CAP_MS);
  });
});
