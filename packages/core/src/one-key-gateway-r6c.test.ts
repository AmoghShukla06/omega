import { afterEach, describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import * as gateway from "./one-key-gateway.js";
import { ChatCompletionsCompatibleProvider } from "./models.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { isRefusedModelRequest, ModelProviderHttpError } from "./model-provider-http-error.js";
import { createProviderFailover } from "./harness-os/device/failover.js";
import { resolveRoutedProvider } from "./harness-os/managed/agent-loop/executor.js";
import type { ModelProvider, ModelRequest } from "./types.js";

// Public synthetic test literal; injected transports only, never a real credential or endpoint.
const KEY = "sk-agentcc-onekey-r6c-synthetic-fixture";
const ROOT = "https://onekey-r6c.example.invalid/v1";
const SPEC = "futureagi:openai/gpt-4o-mini";
const IMPLICIT = "groq:llama-3.3-70b";
const ID = { "x-agentcc-request-id": "r6c-public-request-fixture" };
const STATUSES = [408, 429, 500, 502, 503, 504] as const;
const METHODS = ["generate", "stream"] as const;
const MODES = ["device", "managed"] as const;
type Method = (typeof METHODS)[number];
type Mode = (typeof MODES)[number];
type Case = { name: string; headers: Record<string, string>; retryable: boolean; body?: unknown };
const CASES: readonly Case[] = [
  { name: "no request identity", headers: {}, retryable: false },
  { name: "no identity even with dispatched true", headers: { "x-agentcc-dispatched": "true" }, retryable: false },
  { name: "identity and false", headers: { ...ID, "x-agentcc-dispatched": "false" }, retryable: true },
  { name: "identity and absent dispatch", headers: ID, retryable: false },
  { name: "identity and true", headers: { ...ID, "x-agentcc-dispatched": "true" }, retryable: false },
  { name: "identity and malformed uppercase FALSE", headers: { ...ID, "x-agentcc-dispatched": "FALSE" }, retryable: false },
  { name: "identity and duplicate false values", headers: { ...ID, "x-agentcc-dispatched": "false, false" }, retryable: false },
  { name: "empty identity is still a present header", headers: { "x-agentcc-request-id": "" }, retryable: false },
  { name: "body metadata false is not authority", headers: ID, retryable: false, body: { error: { metadata: { dispatched: false, request_id: "body-only" } } } },
  { name: "top-level body false is not authority", headers: ID, retryable: false, body: { dispatched: false } },
  { name: "header false wins over body true", headers: { ...ID, "x-agentcc-dispatched": "false" }, retryable: true, body: { error: { metadata: { dispatched: true } } } },
  { name: "body identity cannot manufacture a header", headers: {}, retryable: false, body: { error: { metadata: { request_id: "body-only", dispatched: true } } } }
];
const ROUTE_CASES = [CASES[0]!, CASES[2]!, CASES[3]!, CASES[4]!];
const ADDED = [
  { code: "managed_model_unpriced", status: 403, metadata: { model: "openai/fixture", reason: "unpriced" } },
  { code: "managed_model_ambiguous", status: 400, metadata: { model: "fixture", candidates: ["openai/fixture", "google/fixture"] } },
  { code: "managed_resource_unsupported", status: 400, metadata: undefined }
] as const;
const request = (): ModelRequest => ({ agent: { name: "r6c", instructions: "", model: SPEC }, messages: [{ role: "user", content: "hello" }], tools: [], modalities: ["text"] });
function response(status: number, headers: Record<string, string>, body: unknown = { error: { message: "fixture response" } }): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", "retry-after": "2", ...headers } });
}
function wire(answer: () => Response, catalogue = false) {
  return vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
    if (String(input) !== `${ROOT}/${catalogue ? "models" : "chat/completions"}`) throw new Error("Unexpected fixture dispatch");
    return answer();
  });
}
function build(fetch: typeof globalThis.fetch, retry: core.CreateProviderFromModelOptions["retry"] = false, spec = SPEC): ModelProvider {
  return core.createProviderFromModel(spec, { env: { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT }, fetch, retry });
}
function policy() {
  return { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, jitter: "none" as const, sleep: vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined), onRetry: vi.fn() };
}
function backup() {
  return { id: "r6c-user-listed-backup", supports: ["text"] as const, generate: vi.fn<ModelProvider["generate"]>().mockResolvedValue({ content: "fallback", toolCalls: [] }) };
}
function route(mode: Mode, primary: ModelProvider, fallback: ModelProvider, isHardFailure = vi.fn(() => true), onFailover = vi.fn()) {
  const provider = mode === "device"
    ? createProviderFailover({ providers: [primary, fallback], breaker: { failureThreshold: 1 }, isHardFailure, onFailover })
    : resolveRoutedProvider(primary, [fallback], { isHardFailure, onFailover });
  return { provider, isHardFailure, onFailover };
}
async function invoke(provider: ModelProvider, method: Method): Promise<void> {
  if (method === "generate") { await provider.generate(request()); return; }
  if (provider.stream === undefined) throw new Error("Fixture requires stream");
  for await (const _event of provider.stream(request())) { /* consume */ }
}
async function caught(operation: () => Promise<unknown>): Promise<unknown> {
  try { await operation(); } catch (error) { return error; }
  return undefined;
}
function terminal(error: unknown, status: number): void {
  expect(error).toBeInstanceOf(ModelProviderHttpError);
  expect(error).toMatchObject({ status, replaySafe: false, retry: "no-retry" });
  expect((error as Error).message).toMatch(/check whether it was applied/i);
  expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
  expect(core.isOneKeyFailoverForbidden(error)).toBe(true);
  expect((error as Error).message).not.toContain(KEY);
  expect((error as Error).message).not.toContain(ID["x-agentcc-request-id"]);
}
afterEach(() => { gateway.resetOneKeyCatalogueCacheForTests(); core.resetKnownSecretValuesSourcesForTests(); vi.restoreAllMocks(); });

describe("r6c no-code same-provider header matrix", () => {
  for (const method of METHODS) for (const status of STATUSES) {
    it.each(CASES)(`${method} ${status}: $name`, async ({ headers, retryable, body }) => {
      const fetch = wire(() => response(status, headers, body));
      const retry = policy();
      const error = await caught(() => invoke(build(fetch, retry), method));
      expect(error).toBeInstanceOf(ModelProviderHttpError);
      expect(error).toMatchObject({ status });
      expect(fetch).toHaveBeenCalledTimes(retryable ? 2 : 1);
      expect(retry.sleep.mock.calls).toEqual(retryable ? [[2000]] : []);
      expect(retry.onRetry).toHaveBeenCalledTimes(retryable ? 1 : 0);
      if (retryable) expect(gateway.isOneKeyFailoverForbidden(error)).toBe(false);
      else terminal(error, status);
    });
  }
  for (const method of METHODS) {
    it.each([501, 599])(`${method}: explicit pre-dispatch %s covers the entire 5xx range`, async (status) => {
      const fetch = wire(() => response(status, { ...ID, "x-agentcc-dispatched": "false" }));
      const retry = policy();
      expect(await caught(() => invoke(build(fetch, retry), method))).toMatchObject({ status });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(retry.sleep.mock.calls).toEqual([[2000]]);
    });
    it.each([
      { name: "null envelope", body: null },
      { name: "null error", body: { error: null } },
      { name: "non-string code", body: { error: { code: 123, metadata: { dispatched: false } } } },
      { name: "empty code", body: { error: { code: "" } } },
      { name: "opaque body", body: "<html>fixture unavailable</html>" }
    ])(`${method}: $name cannot bypass the no-code rule`, async ({ body }) => {
      const fetch = wire(() => response(503, ID, body));
      const retry = { ...policy(), isTransient: () => true, isAdditionalReplaySafe: () => true };
      terminal(await caught(() => invoke(build(fetch, retry), method)), 503);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(retry.onRetry).not.toHaveBeenCalled();
    });
  }
});

describe("r6c explicit device and managed chains", () => {
  for (const mode of MODES) for (const method of METHODS) for (const status of STATUSES) {
    it.each(ROUTE_CASES)(`${mode} ${method} ${status}: $name controls the user-listed backup`, async ({ headers, retryable }) => {
      const fetch = wire(() => response(status, headers));
      const primary = build(fetch);
      const fallback = backup();
      const routed = route(mode, primary, fallback);
      const error = await caught(() => invoke(routed.provider, method));
      expect(fetch).toHaveBeenCalledTimes(1);
      if (retryable) {
        expect(error).toBeUndefined();
        expect(fallback.generate).toHaveBeenCalledTimes(1);
        expect(routed.isHardFailure).toHaveBeenCalledTimes(1);
        expect(routed.onFailover).toHaveBeenCalledTimes(1);
      } else {
        terminal(error, status);
        expect(fallback.generate).not.toHaveBeenCalled();
        expect(routed.isHardFailure).not.toHaveBeenCalled();
        expect(routed.onFailover).not.toHaveBeenCalled();
        expect((routed.provider as ReturnType<typeof createProviderFailover>).breakerState(primary.id)).toMatchObject({ state: "closed", consecutiveFailures: 0 });
      }
    });
  }
});

describe("r6c r4 appended codes and never-retry O20 veto", () => {
  it.each(ADDED)("$code has its exact frozen status and retry contract", ({ code, status }) => {
    const table: Readonly<Record<string, { status: number; retry: string }>> = gateway.ONE_KEY_REFUSAL_CODES;
    expect(table[code]).toEqual({ status, retry: "no-retry" });
    expect(Object.isFrozen(table[code])).toBe(true);
    expect(core.ONE_KEY_REFUSAL_CODES).toBe(gateway.ONE_KEY_REFUSAL_CODES);
  });
  it.each(ADDED)("$code vetoes contradictory transient status and retry label", ({ code }) => {
    const error = new gateway.OneKeyGatewayRefusalError({ providerId: SPEC, status: 503, gatewayCode: code, code: "ONE_KEY_GATEWAY_REFUSED", retry: "backoff" });
    expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
  });
  for (const mode of MODES) for (const method of METHODS) for (const actual of [true, false]) {
    it.each(ADDED)(`${mode} ${method} advertised-status=${actual}: $code stays terminal despite false dispatch and custom hooks`, async ({ code, status, metadata }) => {
      const received = actual ? status : 503;
      const fetch = wire(() => response(received, { ...ID, "x-agentcc-dispatched": "false" }, { error: { code, type: "irrelevant", metadata } }));
      const retry = { ...policy(), isTransient: () => true, isAdditionalReplaySafe: () => true };
      const fallback = backup();
      const routed = route(mode, build(fetch, retry), fallback);
      const error = await caught(() => invoke(routed.provider, method));
      if (actual) {
        expect(error).toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
        expect(error).toMatchObject({ gatewayCode: code, status: received, retry: "no-retry", replaySafe: false });
      } else {
        terminal(error, received);
        expect(error).not.toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
        expect(error).not.toHaveProperty("gatewayCode");
      }
      expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(retry.onRetry).not.toHaveBeenCalled();
      expect(retry.sleep).not.toHaveBeenCalled();
      expect(fallback.generate).not.toHaveBeenCalled();
      expect(routed.isHardFailure).not.toHaveBeenCalled();
      expect(routed.onFailover).not.toHaveBeenCalled();
    });
  }
});

describe("r6c scope controls preserve typed rows and catalogue policy", () => {
  for (const method of METHODS) {
    it.each([
      { code: "rate_limit_exceeded", status: 429, calls: 1 },
      { code: "budget_exceeded", status: 429, calls: 1 }
    ])(`${method}: typed $code keeps its r3 rule with dispatched true`, async ({ code, status, calls }) => {
      const fetch = wire(() => response(status, { ...ID, "x-agentcc-dispatched": "true" }, { error: { code } }));
      const error = await caught(() => invoke(build(fetch, policy()), method));
      expect(error).toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
      expect(error).toMatchObject({ gatewayCode: code, status });
      expect(fetch).toHaveBeenCalledTimes(calls);
      if (code === "rate_limit_exceeded") {
        expect(error).toMatchObject({ replaySafe: false, gatewayEvidence: { dispatched: true } });
        expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
      }
    });
    it(`${method}: typed gateway_timeout follows P1-001 with dispatched true`, async () => {
      const fetch = wire(() => response(504, { ...ID, "x-agentcc-dispatched": "true" }, { error: { code: "gateway_timeout" } }));
      const retry = policy();
      const error = await caught(() => invoke(build(fetch, retry), method));
      expect(error).toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
      expect(error).toMatchObject({ gatewayCode: "gateway_timeout", status: 504, retry: "no-retry", replaySafe: false });
      expect((error as Error).message).toMatch(/check whether it was applied/i);
      expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
      expect(core.isOneKeyFailoverForbidden(error)).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(retry.sleep).not.toHaveBeenCalled();
      expect(retry.onRetry).not.toHaveBeenCalled();
    });
    it(`${method}: unknown nonempty code follows P1-002 without replay`, async () => {
      const fetch = wire(() => response(503, ID, { error: { code: "r6c_unknown_nonempty" } }));
      const retry = policy();
      const error = await caught(() => invoke(build(fetch, retry), method));
      terminal(error, 503);
      expect(error).not.toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
      expect(error).not.toHaveProperty("gatewayCode");
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(retry.sleep).not.toHaveBeenCalled();
      expect(retry.onRetry).not.toHaveBeenCalled();
    });
    for (const status of STATUSES) it.each(ROUTE_CASES)(`${method} catalogue ${status}: $name remains terminal before chat`, async ({ headers }) => {
      const fetch = wire(() => response(status, headers), true);
      const retry = policy();
      const fallback = backup();
      const routed = route("device", build(fetch, retry, IMPLICIT), fallback);
      const error = await caught(() => invoke(routed.provider, method));
      expect(error).toBeInstanceOf(gateway.OneKeyGatewayError);
      expect(error).toMatchObject({ code: "ONE_KEY_CATALOGUE_UNAVAILABLE", status, replaySafe: false });
      expect(fetch).toHaveBeenCalledTimes(status === 408 || status === 429 ? 3 : 1); // a throttled catalogue read is retried twice; 5xx is read once
      expect(retry.onRetry).not.toHaveBeenCalled();
      expect(fallback.generate).not.toHaveBeenCalled();
      expect(routed.isHardFailure).not.toHaveBeenCalled();
    });
    for (const status of STATUSES) it.each(["false", "true"])(`${method} in-flight final ${status} dispatched=%s cannot add another dispatch`, async (dispatched) => {
      let attempts = 0;
      let permitResend = false;
      const fetch = wire(() => ++attempts === 1
        ? response(402, permitResend ? { "x-agentcc-dispatched": "false" } : {}, { error: { code: "managed_credits_insufficient", metadata: { limit_source: "agentcc_in_flight", remedy_hint: "retry" } } })
        : response(status, { ...ID, "x-agentcc-dispatched": dispatched }));
      const retry = policy();
      const fallback = backup();
      const routed = route("managed", build(fetch, retry), fallback);
      const withheld = await caught(() => invoke(routed.provider, method));
      expect(withheld).toMatchObject({ status: 402, gatewayCode: "managed_credits_insufficient", replaySafe: false, gatewayEvidence: { dispatched: "unknown" } });
      expect(gateway.isOneKeyFailoverForbidden(withheld)).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(retry.sleep).not.toHaveBeenCalled();
      expect(retry.onRetry).not.toHaveBeenCalled();
      expect(fallback.generate).not.toHaveBeenCalled();
      expect(routed.isHardFailure).not.toHaveBeenCalled();
      // Keep every final status/header row reachable via an explicitly permitted initial resend.
      permitResend = true; attempts = 0; fetch.mockClear();
      terminal(await caught(() => invoke(routed.provider, method)), status);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(retry.sleep.mock.calls).toEqual([[2000]]);
      expect(retry.onRetry).not.toHaveBeenCalled();
      expect(fallback.generate).not.toHaveBeenCalled();
      expect(routed.isHardFailure).not.toHaveBeenCalled();
    });
    it.each([CASES[2]!, CASES[3]!])(`${method}: retry:false stays off for $name`, async ({ headers, retryable }) => {
      const fetch = wire(() => response(503, headers));
      const error = await caught(() => invoke(build(fetch, false), method));
      expect(fetch).toHaveBeenCalledTimes(1);
      if (retryable) expect(gateway.isOneKeyFailoverForbidden(error)).toBe(false);
      else terminal(error, 503);
    });
    it(`${method}: a non-one-key provider retains generic status retry`, async () => {
      const fetch = wire(() => response(503, { ...ID, "x-agentcc-dispatched": "true" }));
      const direct = new ChatCompletionsCompatibleProvider({ id: "r6c-direct-control", model: "fixture", baseUrl: ROOT, fetch });
      const provider = createRetryingModelProvider(direct, { ...policy(), isAdditionalReplaySafe: isRefusedModelRequest });
      const error = await caught(() => invoke(provider, method));
      expect(error).toBeInstanceOf(ModelProviderHttpError);
      expect(gateway.isOneKeyFailoverForbidden(error)).toBe(false);
      expect(fetch).toHaveBeenCalledTimes(2);
    });
  }
});
