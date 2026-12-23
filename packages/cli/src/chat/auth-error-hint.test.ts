import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  decorateTurnError,
  isAuthError,
  isEntitlementError,
  isModelUnavailableError,
  isNetworkError,
  isTlsCertificateVerificationError,
  isQuotaError,
  isReasoningRepetitionError,
  isRateLimitError,
  isRevokedOAuthError,
  isTemporaryProviderRequestError,
  isUsageLimitError,
  providerTurnDiagnostic,
  providerUsageStatusFromError
} from "./auth-error-hint.js";

describe("isAuthError", () => {
  it("detects 401 / auth-error / invalid-credential shapes", () => {
    expect(isAuthError("Model provider claude-opus-4-8 failed: 401")).toBe(true);
    expect(isAuthError('{"type":"authentication_error","message":"Invalid authentication credentials"}')).toBe(true);
    expect(isAuthError("invalid api key")).toBe(true);
    expect(isAuthError("401 Unauthorized")).toBe(true);
  });
  it("does NOT flag non-auth errors", () => {
    expect(isAuthError("503 Service Unavailable")).toBe(false);
    expect(isAuthError("tool execution timed out")).toBe(false);
    expect(isAuthError("rate limited (429)")).toBe(false);
    expect(isAuthError("403 Model gpt-5 is banned")).toBe(false);
  });
});

describe("isEntitlementError", () => {
  it("recognises account and workspace access refusals without treating them as key failures", () => {
    expect(isEntitlementError("403 Forbidden: Workspace policy does not allow this route")).toBe(true);
    expect(isEntitlementError("Your account is not entitled to use this model")).toBe(true);
    expect(isEntitlementError("license does not include this model")).toBe(true);
    expect(isAuthError("403 Forbidden: Workspace policy does not allow this route")).toBe(false);
    expect(isEntitlementError("This model is not allowed for your account")).toBe(true);
  });

  it("shows a refused request parameter as the provider put it, not as an account problem", () => {
    for (const status of [400, 422]) {
      const message = `Model provider fixture failed: ${status} {"error":{"message":"'temperature' is not allowed for this request"}}`;
      expect(isEntitlementError(message)).toBe(false);
      const out = decorateTurnError(message);
      expect(out).not.toContain("your account is not allowed");
      expect(out).toContain("Provider: 'temperature' is not allowed for this request");
    }
    expect(isEntitlementError("400 blocked by organization policy")).toBe(true);
  });
});

describe("isRevokedOAuthError", () => {
  it("detects the Codex invalidated-token response without treating every 401 as revoked", () => {
    expect(isRevokedOAuthError('{"message":"Encountered invalidated oauth token for user","code":"token_revoked"}')).toBe(true);
    expect(isRevokedOAuthError("401 Unauthorized")).toBe(false);
  });
});

describe("error classification", () => {
  it("classifies subscription usage-window exhaustion separately from burst rate limits", () => {
    const error = '429 {"error":{"type":"usage_limit_reached","message":"The usage limit has been reached","resets_in_seconds":6029}}';
    expect(isUsageLimitError(error)).toBe(true);
    expect(isQuotaError(error)).toBe(true);
    expect(isUsageLimitError("429 Too Many Requests")).toBe(false);
  });
  it("classifies quota/billing failures (waiting won't help)", () => {
    expect(isQuotaError("429 insufficient_quota: You exceeded your current quota")).toBe(true);
    expect(isQuotaError("Your credit balance is too low")).toBe(true);
    expect(isQuotaError("429 Too Many Requests")).toBe(false);
  });
  it("classifies rate-limit/overload failures (waiting helps)", () => {
    expect(isRateLimitError("429 Too Many Requests")).toBe(true);
    expect(isRateLimitError("overloaded_error: Overloaded")).toBe(true);
    expect(isRateLimitError("503 Service Unavailable")).toBe(true);
    expect(isRateLimitError("401 Unauthorized")).toBe(false);
  });
  it("does not call a model the account cannot use a rate limit, even behind a 503", () => {
    const unavailable = 'Model provider proxy failed: 503 {"error":{"message":"auth_unavailable: model_not_found: The example-model model is not supported when using Codex with a ChatGPT account.","type":"server_error"}}';
    expect(isModelUnavailableError(unavailable)).toBe(true);
    expect(isRateLimitError(unavailable)).toBe(false);
    expect(isModelUnavailableError("503 Service Unavailable")).toBe(false);
    expect(isModelUnavailableError("400 'temperature' is not supported with this model")).toBe(false);
    expect(isModelUnavailableError("403 the account is not entitled to use this model")).toBe(true);
  });
  it("does not call a model unavailable when only a feature is not supported for it", () => {
    expect(isModelUnavailableError("400 Image input for this model is not supported")).toBe(false);
    expect(isModelUnavailableError("400 Tool use with this model is not supported")).toBe(false);
    expect(isModelUnavailableError("400 The example-model model is not supported when using Codex with a ChatGPT account.")).toBe(true);
    expect(isModelUnavailableError("400 The requested model is not supported.")).toBe(true);
    expect(isModelUnavailableError("400 Model not supported")).toBe(true);
  });
  it("reads a long error body with a long blank run without a stall", () => {
    const started = performance.now();
    expect(isModelUnavailableError(`500 ${" ".repeat(50_000)}upstream failure`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
  it("calls a proxy's cooling credential pool a rate limit, not a model the account cannot use", () => {
    const cooling = 'Model provider proxy failed: 503 {"error":{"message":"auth_unavailable: no auth available","type":"server_error"}}';
    expect(isModelUnavailableError(cooling)).toBe(false);
    expect(isRateLimitError(cooling)).toBe(true);
    expect(isModelUnavailableError("503 Service Unavailable: refreshing entitlements")).toBe(false);
  });
  it("classifies network failures", () => {
    expect(isNetworkError("fetch failed")).toBe(true);
    expect(isNetworkError("connect ECONNREFUSED 127.0.0.1:443")).toBe(true);
    expect(isNetworkError("request timed out")).toBe(true);
    expect(isNetworkError("400 Bad Request")).toBe(false);
  });
  it("reads a status code only as a whole number, so a port or an id that contains one is not misread", () => {
    // Ports and ids like these used to match `includes("529")` and friends.
    expect(isRateLimitError("connect ECONNREFUSED 127.0.0.1:52999")).toBe(false);
    expect(isRateLimitError("request to http://127.0.0.1:8503/v1/chat failed")).toBe(false);
    expect(isRateLimitError("upstream error id 14290")).toBe(false);
    expect(isQuotaError("connect ECONNREFUSED 127.0.0.1:40239")).toBe(false);
    expect(isAuthError("connect ECONNREFUSED 127.0.0.1:34012")).toBe(false);
    // The same codes still count when they stand alone.
    expect(isRateLimitError("HTTP 529: overloaded")).toBe(true);
    expect(isRateLimitError("status=503")).toBe(true);
    expect(isRateLimitError("Error (429)")).toBe(true);
    expect(isQuotaError("402 Payment Required")).toBe(true);
    expect(isAuthError("Request failed with status code 401")).toBe(true);
  });
  it("classifies temporary provider request failures", () => {
    expect(isTemporaryProviderRequestError("An error occurred while processing your request. You can retry your request, or contact us with request ID req_123.")).toBe(true);
    expect(isTemporaryProviderRequestError("400 Bad Request")).toBe(false);
  });
  it("recognises provider reasoning repetition aborts without classifying ordinary repeated text", () => {
    expect(isReasoningRepetitionError("DeepSeek reasoning stream stopped: sustained short-phrase repetition detected.")).toBe(true);
    expect(isReasoningRepetitionError("The assistant repeated text in its answer")).toBe(false);
  });
  it("classifies deterministic certificate verification failures without matching ordinary network errors", () => {
    expect(isTlsCertificateVerificationError("fetch failed: SELF_SIGNED_CERT_IN_CHAIN")).toBe(true);
    expect(isTlsCertificateVerificationError("unable to get local issuer certificate")).toBe(true);
    expect(isTlsCertificateVerificationError("fetch failed: ECONNREFUSED 127.0.0.1:443")).toBe(false);
  });
  it("walks Node fetch's cause chain to classify a real certificate failure", () => {
    const cause = Object.assign(new Error("self-signed certificate"), {
      code: "DEPTH_ZERO_SELF_SIGNED_CERT",
    });
    const error = new TypeError("fetch failed", { cause });
    expect(isTlsCertificateVerificationError(error)).toBe(true);
  });
});

describe("decorateTurnError", () => {
  it("explains an entitlement refusal and shows only its redacted provider reason", () => {
    const out = decorateTurnError(
      'Model provider openrouter failed: 403 {"error":{"type":"forbidden","message":"Workspace policy blocks this route; key=sk-ant-entitlement-test-424242","request":{"prompt":"never render this request"}}}',
    );
    expect(out.split("\n")[0]).toBe("Message failed: your account is not allowed to use this model or route.");
    expect(out).toContain("check your plan or workspace admin policy");
    expect(out).toContain("Provider reason: Workspace policy blocks this route; key=[redacted-key]");
    expect(out).not.toContain("Details withheld.");
    expect(out).not.toContain("never render this request");
    expect(out).not.toContain("sk-ant-entitlement-test-424242");
  });

  it("does not turn a model-level ban into an API-key diagnosis", () => {
    const out = decorateTurnError("403 Model google/gemini-4-neon is banned");
    expect(out).toContain("your account is not allowed to use this model or route");
    expect(out).not.toMatch(/API key/i);
    expect(out).toContain("Provider reason: Model google/gemini-4-neon is banned");
  });

  it("leads an auth failure with the fix and withholds raw details", () => {
    const real = 'Model provider claude-opus-4-8 failed: 401\n{"type":"error","error":{"type":"authentication_error","message":"Invalid authentication credentials"},"request_id":"req_011CcQZZ"}';
    const out = decorateTurnError(real);
    const lines = out.split("\n");
    expect(lines[0]).toBe("Message failed: the AI provider rejected the current credential.");
    expect(out).toMatch(/\/login/);
    expect(out).toMatch(/API key/i);
    expect(out.split("\n").at(-1)).toBe("Details withheld.");
    // no markdown emphasis or arrow glyphs — they render literally in plain terminals
    expect(lines[0]).not.toMatch(/\*[^*]+\*/);
    expect(out).not.toContain("↳");
    expect(out).not.toContain("→");
  });

  it("gives a revoked Codex OAuth session a re-login fix without claiming OAuth lacks access", () => {
    const out = decorateTurnError('Model provider gpt-5.5 failed: 401 {"error":{"message":"Encountered invalidated oauth token for user","code":"token_revoked"}}');
    expect(out).toContain("Message failed: this OAuth session was revoked or replaced.");
    expect(out).toContain("Fix: type /login to sign in again, then resend.");
    expect(out).not.toMatch(/no API access/i);
    expect(out).not.toMatch(/choose.*API key/i);
    expect(out.split("\n").at(-1)).toBe("Details withheld.");
  });

  it("gives quota failures an add-credit fix (checked before rate-limit: insufficient_quota carries a 429)", () => {
    const out = decorateTurnError("429 insufficient_quota: You exceeded your current quota, please check your plan and billing details");
    expect(out).toContain("Message failed: your provider account is out of credit.");
    expect(out).toContain("Fix: add credit with your provider, or switch providers with /login.");
    expect(out.split("\n").at(-1)).toBe("Details withheld.");
  });

  it("shows reset time and the provider's short message while withholding the full body", () => {
    const now = Date.parse("2026-10-08T10:00:00Z");
    const error = '429 {"error":{"type":"usage_limit_reached","message":"The usage limit has been reached","resets_in_seconds":6029}}';
    const out = decorateTurnError(error, providerUsageStatusFromError(error, now));
    expect(out).toContain("Provider: The usage limit has been reached");
    expect(out).toContain("reset at 2026-10-08T11:40:29.000Z");
    expect(out).toContain("Details withheld.");
    expect(out).not.toContain("resets_in_seconds");
  });

  it("shows request and token allowance from typed provider headers", () => {
    const out = decorateTurnError("429 Too Many Requests", {
      limitRequests: 100,
      remainingRequests: 7,
      limitTokens: 10000,
      remainingTokens: 250,
      resetAtMs: Date.parse("2026-10-08T10:02:00Z")
    });
    expect(out).toContain("7 of 100 requests remaining");
    expect(out).toContain("250 of 10000 tokens remaining");
    expect(out).toContain("reset at 2026-10-08T10:02:00.000Z");
  });

  it("gives usage-window exhaustion a reset-or-switch fix without calling it a burst rate limit", () => {
    const out = decorateTurnError('429 {"error":{"type":"usage_limit_reached","message":"The usage limit has been reached","resets_in_seconds":6029}}');
    expect(out).toContain("Message failed: your provider plan's usage limit has been reached.");
    expect(out).toContain("wait for the provider's usage window to reset");
    expect(out).toContain("switch providers with /login");
    expect(out).not.toContain("wait a minute");
  });

  it("gives a model the account cannot use a pick-another-model fix, not a wait-a-minute one", () => {
    const out = decorateTurnError('Model provider proxy failed: 503 {"error":{"message":"auth_unavailable: model_not_found: The example-model model is not supported when using Codex with a ChatGPT account.","type":"server_error"}}');
    expect(out.split("\n")[0]).toBe("Message failed: this model is not available on your account.");
    expect(out).toContain("Fix: pick another model with /model, or check that your account's plan includes this one.");
    expect(out).not.toMatch(/wait a minute|rate-limiting/u);
    expect(out.split("\n").at(-1)).toBe("Details withheld.");
  });

  it("gives rate-limit/overload failures a wait-or-switch fix", () => {
    const out = decorateTurnError("429 Too Many Requests");
    expect(out).toContain("Message failed: the AI provider is rate-limiting or overloaded right now.");
    expect(out).toContain("Fix: wait a minute and resend, or switch models with /model.");
  });

  it("gives network failures a check-connection fix", () => {
    const out = decorateTurnError("fetch failed: connect ECONNREFUSED 203.0.113.1:443");
    expect(out).toContain("Message failed: couldn't reach the AI provider.");
    expect(out).toContain("Fix: check your internet connection and resend.");
  });

  it("gives certificate failures one redacted trust-store remediation", () => {
    const out = decorateTurnError("fetch failed: SELF_SIGNED_CERT_IN_CHAIN at https://secret.example.test");
    expect(out).toContain("could not verify the selected provider endpoint's TLS certificate");
    expect(out).toContain("system trust store");
    expect(out).toContain("NODE_EXTRA_CA_CERTS");
    expect(out).toContain("Details withheld.");
    expect(out).not.toContain("secret.example.test");
  });

  it("gives temporary provider request failures a resend-or-switch fix", () => {
    const out = decorateTurnError("An error occurred while processing your request. You can retry your request, or contact us with request ID req_123.");
    expect(out).toContain("Message failed: the AI provider hit a temporary request error.");
    expect(out).toContain("Fix: resend the request, or switch models with /model if it keeps happening.");
    expect(out.split("\n").at(-1)).toBe("Details withheld.");
  });

  it("explains a provider reasoning repetition abort and offers a fresh chat or model switch", () => {
    const out = decorateTurnError("DeepSeek reasoning stream stopped: sustained short-phrase repetition detected.");
    expect(out).toContain("Message failed: the provider stopped reasoning after detecting repeated text.");
    expect(out).toContain("/new");
    expect(out).toContain("/model");
    expect(out.split("\n").at(-1)).toBe("Details withheld.");
  });

  it("withholds an unclassified error after the outcome and one model-selection action", () => {
    expect(decorateTurnError("model returned an empty response")).toBe("Message failed.\nUse /model to choose another model.\nDetails withheld.");
  });
});

describe("providerTurnDiagnostic", () => {
  it("extracts status, route, URL redaction, and query/fragment stripping from messages", () => {
    expect(providerTurnDiagnostic("Model provider custom/route?token=secret#frag failed: 404")).toBe(
      "Diagnosis: route=custom/route · status=HTTP 404 · cause=model_or_endpoint_not_found · next=check the model name and base URL"
    );
    expect(providerTurnDiagnostic("Model provider https://user:secret@example.test/v1/chat failed: 401 unauthorized")).toBe(
      "Diagnosis: route=https://[redacted]@example.test · status=HTTP 401 · cause=authentication · next=reauthenticate with /login or check the API key"
    );
    expect(providerTurnDiagnostic("Request failed with status code 503")).toBe(
      "Diagnosis: route=unknown · status=HTTP 503 · cause=rate_limit · next=wait for the provider to recover, then resend"
    );
    expect(providerTurnDiagnostic("Upstream error status=429")).toBe(
      "Diagnosis: route=unknown · status=HTTP 429 · cause=rate_limit · next=wait for the provider to recover, then resend"
    );
  });

  it("handles pathological repeated whitespace and fragments in linear time", () => {
    const start = Date.now();
    expect(providerTurnDiagnostic(`status${"\t".repeat(50_000)}!`)).toBeUndefined();
    expect(providerTurnDiagnostic(`Model provider\t${"\t".repeat(50_000)}a`)).toBeUndefined();
    expect(providerTurnDiagnostic(`Model provider\ta${"\t".repeat(50_000)}`)).toBeUndefined();
    expect(
      providerTurnDiagnostic(Object.assign(new Error("failed: 500"), { route: `${"#".repeat(50_000)}\ntrailer` }))
    ).toBe(
      "Diagnosis: route=custom · status=HTTP 500 · cause=temporary_provider_error · next=retry after checking provider status"
    );
    expect(Date.now() - start).toBeLessThan(1000);
  });
});

describe("provider text in a turn error", () => {
  // Fake values made of plain words: no known key prefix and no generated-looking run, so only the exact value identifies them.
  const ENVIRONMENT_VALUE = "maple-otter-lantern-quill-harbor";
  const STORED_VALUE = "cedar-falcon-pebble-violet-meadow";
  let home = "";

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-auth-hint-"));
    writeFileSync(
      path.join(home, "connect.json"),
      JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { mistral: { vendor: "mistral", authMode: "apiKey", secret: STORED_VALUE } } }),
      { mode: 0o600 }
    );
    vi.stubEnv("OMEGA_HOME", home);
    vi.stubEnv("OMEGA_PROFILE", undefined);
    vi.stubEnv("FIXTURE_PROVIDER_API_KEY", ENVIRONMENT_VALUE);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  const jsonError = (status: number, message: string): string => `Model provider fixture failed: ${status} ${JSON.stringify({ error: { message } })}`;
  const held = [
    { source: "environment", value: ENVIRONMENT_VALUE },
    { source: "store", value: STORED_VALUE }
  ];

  it.each(held)("masks a held $source value in a 403 reason, JSON or plain text", ({ value }) => {
    for (const message of [jsonError(403, `Project ${value} has no access`), `Model provider fixture failed: 403 Project ${value} has no access`]) {
      const out = decorateTurnError(message);
      expect(out).toContain("Provider reason: Project [redacted] has no access");
      expect(out).not.toContain(value);
    }
  });

  it.each(held)("masks a held $source value in a 429 message", ({ value }) => {
    const out = decorateTurnError(jsonError(429, `Too many requests for ${value} today`));
    expect(out).toContain("Provider: Too many requests for [redacted] today");
    expect(out).not.toContain(value);
  });

  it.each(held)("masks a held $source value before the text is shortened", ({ value }) => {
    for (const [status, limit] of [[403, 160], [429, 180]] as const) {
      // One unbroken word, so the text is cut three characters into the value rather than at a space.
      const out = decorateTurnError(jsonError(status, `${"/".repeat(limit - 4)}${value}${"/".repeat(40)}`));
      expect(out).toMatch(/^Provider(?: reason)?: \//mu);
      expect(out).not.toContain(`/${value.slice(0, 3)}`);
    }
  });

  it("shows no provider text when the credential was rejected or revoked, and keeps the allowance", () => {
    for (const code of ["invalid_api_key", "token_revoked"]) {
      const body = JSON.stringify({ error: { message: "Fixture provider wording", code, resets_at: "2030-01-02T03:04:05.000Z" } });
      const out = decorateTurnError(`Model provider fixture failed: 401 ${body}`);
      expect(out).not.toContain("Provider:");
      expect(out).not.toContain("Fixture provider wording");
      expect(out).toContain("Allowance: reset at 2030-01-02T03:04:05.000Z");
      expect(out.split("\n").at(-1)).toBe("Details withheld.");
    }
  });
});
