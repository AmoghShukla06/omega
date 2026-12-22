import { describe, expect, it } from "vitest";
import { createRetryingModelProvider } from "@omega/core";
import { isTransientChatError } from "./retry-policy.js";

describe("errors the model retry wrapper already ruled on", () => {
  it("are never re-run by the turn loop, even when they look transient", async () => {
    const refused = Object.assign(new Error("429 slow down"), { status: 429, replaySafe: true, retryable: true });
    expect(isTransientChatError(refused)).toBe(true);
    const wrapped = createRetryingModelProvider(
      { id: "x", supports: ["text"], async generate() { throw refused; } },
      { maxRetries: 1, sleep: async () => {} }
    );
    const thrown = await wrapped.generate({ agent: {}, messages: [], tools: [], modalities: ["text"] } as never).catch((e: unknown) => e);
    expect(isTransientChatError(thrown)).toBe(false);
  });
});

describe("a model the account cannot use", () => {
  it("is not re-run, even when the provider answers 503", () => {
    const unavailable = Object.assign(new Error('Model provider proxy failed: 503 {"error":{"message":"auth_unavailable: model_not_found: The example-model model is not supported when using Codex with a ChatGPT account.","type":"server_error"}}'), { status: 503 });
    expect(isTransientChatError(unavailable)).toBe(false);
    expect(isTransientChatError(new Error("wrapped", { cause: unavailable }))).toBe(false);
    // A plain 503 is still a transient outage.
    expect(isTransientChatError(Object.assign(new Error("Model provider proxy failed: 503 Service Unavailable"), { status: 503 }))).toBe(true);
  });

  it("is not a proxy whose whole credential pool is cooling down: that 503 is still re-run", () => {
    const cooling = Object.assign(new Error('Model provider proxy failed: 503 {"error":{"message":"auth_unavailable: no auth available","type":"server_error"}}'), { status: 503 });
    expect(isTransientChatError(cooling)).toBe(true);
  });
});
