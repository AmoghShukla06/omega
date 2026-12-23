import { describe, expect, it } from "vitest";
import { ModelRequestTooLargeError } from "@omega/core";
import { formatTuiRenderCrash, formatTuiStartupException, formatTuiTurnError } from "./turn-error-copy.js";

const SECRET = "sk-ant-turn-copy-secret-424242";

describe("formatTuiTurnError", () => {
  it("a 401 names the credential failure and points at /login", () => {
    const text = formatTuiTurnError(new Error("401 Unauthorized: invalid api key"));
    expect(text).toContain("[TUI-TURN-001]");
    expect(text).toContain("rejected the current credential");
    expect(text).toContain("/login");
    expect(text).not.toContain("Check the connection and configuration");
  });

  it("an entitlement refusal names the policy next step and redacted provider reason", () => {
    const text = formatTuiTurnError(new Error(
      '403 {"error":{"message":"Enterprise license does not include this route; Bearer sk-ant-tui-entitlement-424242","request":{"prompt":"do not show this"}}}',
    ));
    expect(text).toContain("your account is not allowed to use this model or route");
    expect(text).toContain("check your plan or workspace admin policy");
    expect(text).toContain("Provider reason: Enterprise license does not include this route; Bearer [redacted]");
    expect(text).not.toContain("sk-ant-tui-entitlement-424242");
    expect(text).not.toContain("do not show this");
    expect(text).not.toContain("Details withheld.");
    expect(text).toContain("[TUI-TURN-001]");
  });

  it("an unknown model names the miss and points at /model", () => {
    const text = formatTuiTurnError(new Error('Unknown model "gpt-9" for provider "openai"'));
    expect(text).toContain("that model isn't available");
    expect(text).toContain("/model");
    expect(text).toContain("omega models");
    expect(text).toContain("gpt-9");
  });

  it("a sandbox denial names the block and points at /sandbox", () => {
    const text = formatTuiTurnError(new Error("denied by sandbox: rm is not permitted"));
    expect(text).toContain("the sandbox blocked this action");
    expect(text).toContain("/sandbox");
    expect(text).toContain("/mode");
    expect(text).toContain("rm is not permitted");
  });

  it("an EPERM / operation-not-permitted failure is the same sandbox class", () => {
    const text = formatTuiTurnError(new Error("EPERM: operation not permitted, unlink 'secret.key'"));
    expect(text).toContain("the sandbox blocked this action");
    expect(text).toContain("/sandbox");
    expect(text).not.toContain("Check the connection and configuration");
  });

  it("a model-not-found provider miss still points at /model", () => {
    const text = formatTuiTurnError(new Error("model not found: claude-opus-9"));
    expect(text).toContain("that model isn't available");
    expect(text).toContain("/model");
    expect(text).toContain("claude-opus-9");
  });

  it("a context-length refusal offers compaction and recovery commands", () => {
    const text = formatTuiTurnError(new ModelRequestTooLargeError({
      providerId: "fixture",
      reason: "context_length",
      bytes: 1_000_000,
      tokens: 200_000,
      limitTokens: 180_000,
      status: 400
    }));
    expect(text).toContain("the model context is full");
    expect(text).toContain("/compact");
    expect(text).toContain("/rewind");
    expect(text).toContain("/new");
    expect(text).toContain("[TUI-TURN-001]");
  });

  it("classifies a provider context-length refusal even without the typed error", () => {
    const text = formatTuiTurnError(new Error("400 context_length_exceeded: prompt is too long"));
    expect(text).toContain("the model context is full");
    expect(text).toContain("/compact");
    expect(text).not.toContain("Check the connection and configuration");
  });

  it("a network failure keeps the line-mode fix (check the connection)", () => {
    const text = formatTuiTurnError(new Error("fetch failed: connect ECONNREFUSED 1.2.3.4:443"));
    expect(text).toContain("couldn't reach the AI provider");
    expect(text).toContain("check your internet connection");
    expect(text).toContain("[TUI-TURN-001]");
  });

  it("shows typed provider allowance evidence in the TUI error card", () => {
    const error = Object.assign(new Error("429 Too Many Requests"), {
      rateLimit: {
        limitRequests: 100,
        remainingRequests: 7,
        limitTokens: 10000,
        remainingTokens: 250,
        resetAtMs: Date.parse("2026-10-08T10:02:00Z")
      }
    });
    const text = formatTuiTurnError(error);
    expect(text).toContain("7 of 100 requests remaining");
    expect(text).toContain("250 of 10000 tokens remaining");
    expect(text).toContain("reset at 2026-10-08T10:02:00.000Z");
  });

  it("shows a structured status diagnosis for an unknown custom-provider failure", () => {
    const error = Object.assign(new Error(
      'Model provider custom failed: 404 {"error":"route not found","api_key":"fixture-secret"}'
    ), { status: 404 });
    const text = formatTuiTurnError(error);
    expect(text).toContain("Diagnosis: route=custom · status=HTTP 404 · cause=model_or_endpoint_not_found · next=check the model name and base URL");
    expect(text).toContain("Details withheld.");
    expect(text).not.toContain("route not found");
    expect(text).not.toContain("fixture-secret");
    expect(text).toContain("[TUI-TURN-001]");
  });

  it("uses typed HTTP status metadata when a custom provider omits it from the message", () => {
    const error = Object.assign(new Error("custom provider rejected the request"), { statusCode: 429 });
    const text = formatTuiTurnError(error);
    expect(text).toContain("route=unknown · status=HTTP 429 · cause=rate_limit");
    expect(text).toContain("next=wait for the provider to recover, then resend");
  });

  it("keeps a custom endpoint route useful without exposing URL credentials or paths", () => {
    const error = Object.assign(new Error(
      "Model provider https://user:secret@example.test/v1/private failed: 401 unauthorized"
    ), { status: 401 });
    const text = formatTuiTurnError(error);
    expect(text).toContain("route=https://[redacted]@example.test");
    expect(text).not.toContain("secret");
    expect(text).not.toContain("/v1/private");
  });

  it("a deterministic certificate failure names trust-store setup without exposing the endpoint", () => {
    const text = formatTuiTurnError(new Error("fetch failed: SELF_SIGNED_CERT_IN_CHAIN at https://secret.example.test"));
    expect(text).toContain("could not verify the selected provider endpoint's TLS certificate");
    expect(text).toContain("system trust store");
    expect(text).toContain("NODE_EXTRA_CA_CERTS");
    expect(text).toContain("resend");
    expect(text).toContain("[TUI-TURN-001]");
    expect(text).not.toContain("secret.example.test");
  });

  it("classifies Node fetch certificate failures from the nested cause for turn and startup copy", () => {
    const cause = Object.assign(new Error("self-signed certificate"), {
      code: "DEPTH_ZERO_SELF_SIGNED_CERT",
    });
    const error = new TypeError("fetch failed", { cause });
    const turn = formatTuiTurnError(error);
    const startup = formatTuiStartupException(error);
    expect(turn).toContain("could not verify the selected provider endpoint's TLS certificate");
    expect(startup).toContain("could not verify the selected provider endpoint's TLS certificate");
    expect(turn).toContain("NODE_EXTRA_CA_CERTS");
    expect(startup).toContain("NODE_EXTRA_CA_CERTS");
  });

  it("withholds raw turn details, including credentials and local paths", () => {
    const text = formatTuiTurnError(new Error(
      `upstream refused: Bearer ${SECRET} at /Users/alice/.omega/connect.json`
    ));
    expect(text).toContain("Details withheld.");
    expect(text).not.toContain("upstream refused");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("/Users/alice/.omega/connect.json");
    expect(text).toContain("[TUI-TURN-001]");
  });

  // BLOCKER 3 (tui-release-200): the shipped screen showed the raw exception class name as the
  // headline — "adversarialverificationexhaustederror: adversarial verification rejected the final
  // solution after 3 repair retries: ...". The old regex only stripped the two literal labels
  // `Error:` and `UnknownError:`; any other `Error` subclass leaked its class name verbatim. Uses a
  // plain `Error` with `.name` overridden (rather than importing the real exception class) so this
  // stays a pure copy-formatting test with no dependency on @omega/core's exception surface.
  it("never shows an internal exception class name as the headline", () => {
    const error = new Error(
      "Adversarial verification rejected the final solution after 3 repair retries: it counted lines, not tokens"
    );
    error.name = "AdversarialVerificationExhaustedError";
    const text = formatTuiTurnError(error);
    expect(text.toLowerCase()).not.toContain("adversarialverificationexhaustederror");
    expect(text).toContain("it counted lines, not tokens");
    expect(text).toContain("[TUI-TURN-001]");
  });

  // TUI-RR F14 — where a posture still fails closed on exhaustion (an isolated executed-spec
  // verifier), the work the agent did BEFORE the rejection is still on disk. "Message failed" read as
  // "nothing happened"; the copy must say what the check did and where the changes are.
  it("says an independent check stopped the answer and that earlier changes are still in place", () => {
    const error = new Error(
      "Adversarial verification rejected the final solution after 1 repair retry: the new branch has no test"
    );
    error.name = "AdversarialVerificationExhaustedError";
    const text = formatTuiTurnError(error);
    expect(text).toContain("an independent check rejected the final answer after 1 repair attempt");
    expect(text).toContain("still in place");
    expect(text).toContain("/diff");
    expect(text).toContain("the new branch has no test");
    expect(text).not.toContain("Message failed");
    expect(text).toContain("[TUI-TURN-001]");
  });
});

// X-6 (c) — "startup failures say what happened and what to do". Everything thrown while the session
// is being built used to render safeTuiError's one-size tail ("Check the connection and
// configuration, then retry"), which names neither the cause nor an action.
describe("formatTuiStartupException", () => {
  const cases: readonly (readonly [string, string, string, string])[] = [
    ["a missing credential", "setup required: no api key for openrouter", "no usable credential", "omega auth login"],
    ["a permission denial", "EACCES: permission denied, open '/x/.omega/sessions.db'", "OS refused access", "permissions on this folder"],
    ["a full disk", "ENOSPC: no space left on device, write", "no free disk space", "free some disk space"],
    ["a missing path", "ENOENT: no such file or directory, open '/gone/config.json'", "is missing", "omega setup"],
    ["a busy port", "listen EADDRINUSE: address already in use :::8796", "already taken by another process", "close the other omega process"],
    ["a broken config", "Unexpected end of JSON input", "configuration could not be read", "config.json"],
    ["a network failure", "fetch failed: connect ECONNREFUSED 1.2.3.4:443", "couldn't reach the network", "check your internet connection"],
    ["a certificate verification failure", "unable to get local issuer certificate", "could not verify the selected provider endpoint's TLS certificate", "NODE_EXTRA_CA_CERTS"],
    ["a missing selected endpoint", "The gateway backend needs an OpenAI-compatible endpoint", "no endpoint is selected", "OMEGA_MODEL_BASE_URL"],
    ["an unknown model", "unknown model provider: gpt-9", "that model isn't available", "/model"],
  ];

  for (const [label, raw, headline, fix] of cases) {
    it(`${label} names the cause and one next step`, () => {
      const text = formatTuiStartupException(new Error(raw));
      expect(text).toContain(headline);
      expect(text).toContain(fix);
      expect(text).toContain("[TUI-STARTUP-002]");
      expect(text).not.toContain("Check the connection and configuration, then retry.");
    });
  }

  it("an unrecognised cause admits it instead of inventing a diagnosis", () => {
    const text = formatTuiStartupException(new Error("kernel panic in the flux capacitor"));
    expect(text).toContain("not one omega recognises");
    expect(text).toContain("/debug");
    expect(text).toContain("kernel panic in the flux capacitor");
  });

  it("still redacts credentials and local credential paths out of the details line", () => {
    const text = formatTuiStartupException(new Error(
      `boot failed: Bearer ${SECRET} reading /Users/alice/.omega/connect.json`
    ));
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("/Users/alice/.omega/connect.json");
    expect(text).toContain("[TUI-STARTUP-002]");
  });
});

// Audit: a render crash used to fall into `finally { exitProcess(0) }` — a vanished UI reporting
// success. This is the copy stderr + the crash-boundary card show instead.
describe("formatTuiRenderCrash", () => {
  it("says what happened and what to do, with the stable code", () => {
    const text = formatTuiRenderCrash(new Error("Cannot read properties of undefined (reading 'map')"));
    expect(text).toContain("internal error");
    expect(text).toContain("/bug");
    expect(text).toContain("Cannot read properties of undefined");
    expect(text).toContain("[TUI-CRASH-001]");
  });

  it("redacts secrets and never headlines an internal exception class name", () => {
    const error = new Error(`upstream said Bearer ${SECRET}`);
    error.name = "InkRenderError";
    const text = formatTuiRenderCrash(error);
    expect(text).not.toContain(SECRET);
    expect(text.toLowerCase()).not.toContain("inkrendererror");
    expect(text).toContain("[TUI-CRASH-001]");
  });

  it("accepts an already-redacted detail string (the boundary's state) without mangling it", () => {
    const text = formatTuiRenderCrash("kaboom while painting");
    expect(text).toContain("kaboom while painting");
    expect(text).toContain("[TUI-CRASH-001]");
  });
});
