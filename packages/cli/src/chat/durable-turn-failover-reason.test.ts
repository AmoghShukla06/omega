import { describe, expect, it } from "vitest";
import {
  FAILOVER_FAILURE_REASONS,
  describeFailoverFailure,
  describeFailoverSwitchFailure,
  formatFailoverRollbackReceipt,
  formatFailoverSkippedReceipt,
} from "./durable-turn.js";

/**
 * A failed automatic failover names its reason in one line (owner report: "automatic failover to OpenRouter did
 * not complete", with no reason). The reason is one label from a closed set: the provider's own text is read to
 * classify, never printed, because it can carry the key that was rejected.
 */

/** An Error carrying an HTTP status, the way provider SDK errors do. */
function httpError(message: string, status?: number): Error {
  return Object.assign(new Error(message), status !== undefined ? { status } : {});
}

// A plain marker standing in for the key a provider error can echo; it must never reach the receipt.
const KEY = "stale-fixture-key";

describe("describeFailoverFailure: one label per failure class", () => {
  it.each([
    ["key rejected", httpError(`401 Unauthorized: invalid api key ${KEY}`, 401)],
    ["key rejected", httpError("authentication_error: invalid x-api-key")],
    ["sign-in revoked", httpError("token_revoked: the OAuth session was revoked")],
    ["access denied", httpError("403 Forbidden", 403)],
    ["usage limit reached", httpError("usage_limit_reached: plan usage limit")],
    ["out of credit", httpError("402 Payment Required: insufficient credits", 402)],
    [
      "out of credit",
      httpError("You exceeded your current quota, please check your plan and billing details"),
    ],
    ["no route to that model", httpError("404 No endpoints found for qwen/qwen3-coder", 404)],
    ["no route to that model", httpError("model_not_found: The model `gpt-9` does not exist")],
    [
      "no route to that model",
      httpError("No allowed providers are available for the selected model."),
    ],
    ["timed out", httpError("Request timed out after 60000ms")],
    ["timed out", httpError("connect ETIMEDOUT 203.0.113.10:443")],
    ["timed out", httpError("504 Gateway Timeout", 504)],
    ["overloaded", httpError("529 overloaded_error: Overloaded", 529)],
    ["rate limited", httpError("429 Too Many Requests", 429)],
    ["unavailable", httpError("503 Service Unavailable", 503)],
    ["server error", httpError("500 Internal Server Error", 500)],
    ["provider unreachable", httpError("fetch failed: getaddrinfo ENOTFOUND openrouter.ai")],
    ["stream stalled", httpError("model stream stalled after 90s")],
    ["interrupted", Object.assign(new Error("This operation was aborted"), { name: "AbortError" })],
    ["unrecognized error", httpError("something odd happened")],
  ])("%s ← %s", (label, error) => {
    expect(describeFailoverFailure(error)).toBe(label);
  });

  it("reads a status that is only on the error object, not in its message", () => {
    expect(describeFailoverFailure(httpError("Unauthorized", 401))).toBe(
      FAILOVER_FAILURE_REASONS.keyRejected,
    );
    expect(describeFailoverFailure(httpError("request failed", 402))).toBe(
      FAILOVER_FAILURE_REASONS.outOfCredit,
    );
  });

  it("every label is one of the closed set, and none ever carries the error's own text", () => {
    const labels = new Set<string>(Object.values(FAILOVER_FAILURE_REASONS));
    for (const error of [
      httpError(`401 ${KEY}`, 401),
      httpError(`weird ${KEY}`),
      `plain string ${KEY}`,
      { message: KEY },
    ]) {
      const label = describeFailoverFailure(error);
      expect(labels.has(label)).toBe(true);
      expect(label).not.toContain(KEY);
    }
  });
});

describe("the rollback receipt names the reason in one line", () => {
  it("adds the reason in parentheses and keeps one line", () => {
    const line = formatFailoverRollbackReceipt({
      target: "OpenRouter",
      restored: "gpt-5.6-sol",
      reason: describeFailoverFailure(httpError(`401 invalid api key ${KEY}`, 401)),
    });
    expect(line).toBe(
      "⇄ automatic failover to OpenRouter did not complete (key rejected); restored gpt-5.6-sol",
    );
    expect(line).not.toContain("\n");
    expect(line).not.toContain(KEY);
  });

  it("reads exactly as before when no reason is known", () => {
    expect(formatFailoverRollbackReceipt({ target: "OpenRouter", restored: "gpt-5.6-terra" })).toBe(
      "⇄ automatic failover to OpenRouter did not complete; restored gpt-5.6-terra",
    );
    expect(
      formatFailoverRollbackReceipt({
        target: "OpenRouter",
        restored: "gpt-5.6-terra",
        reason: "",
      }),
    ).toBe("⇄ automatic failover to OpenRouter did not complete; restored gpt-5.6-terra");
  });
});

describe("a failover whose target could not even be bound", () => {
  it("names a missing credential and an unknown provider, and stays quiet when a newer action superseded it", () => {
    expect(
      describeFailoverSwitchFailure("OpenRouter is not configured; log in before switching to it."),
    ).toBe("no credential for it");
    expect(describeFailoverSwitchFailure("unknown model provider: nope")).toBe(
      "no route to that model",
    );
    expect(
      describeFailoverSwitchFailure("the automatic failover was superseded before it could bind."),
    ).toBeUndefined();
    expect(describeFailoverSwitchFailure(undefined)).toBe("unrecognized error");
    expect(
      describeFailoverSwitchFailure('Model "meta-llama/x" is blocked by managed policy (models.denylist).'),
    ).toBe("blocked by managed model policy");
    expect(
      describeFailoverSwitchFailure('Model "meta-llama/x" is not permitted by managed policy (allowed models: corp/*).'),
    ).toBe("blocked by managed model policy");
    expect(
      describeFailoverSwitchFailure("Model switching is blocked because managed settings failed closed."),
    ).toBe("blocked by managed model policy");
  });

  it("says the failover did not start and which model the turn stays on", () => {
    expect(
      formatFailoverSkippedReceipt({
        target: "OpenRouter",
        kept: "gpt-5.6-sol",
        reason: "no credential for it",
      }),
    ).toBe(
      "⇄ automatic failover to OpenRouter did not start (no credential for it); staying on gpt-5.6-sol",
    );
    expect(
      formatFailoverSkippedReceipt({
        target: "Together AI",
        kept: "corp-default",
        reason: FAILOVER_FAILURE_REASONS.managedPolicy,
      }),
    ).toBe(
      "⇄ automatic failover to Together AI did not start (blocked by managed model policy); staying on corp-default",
    );
  });
});
