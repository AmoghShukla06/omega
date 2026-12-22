import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatCompletionsCompatibleProvider, createProviderFromModel } from "./models.js";
import { createRetryingModelProvider, type ModelRetryOptions } from "./model-retry.js";
import { modelRequestDispatchState } from "./model-provider-http-error.js";
import { oneKeyGatewayEvidenceOf } from "./one-key-gateway-evidence.js";
import { isOneKeyFailoverForbidden, resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";
import { createProviderFailover } from "./harness-os/device/failover.js";
import { createSpendBudgetedModelProvider, ZERO_SPEND, type OmegaPhysicalAttemptOutcome } from "./spend-budget.js";
import { resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import { ledger, MODEL, physical, REQUEST } from "./t0-replay.fixture.js";
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";

// Public synthetic fixture only: every response is injected, with no socket or real credential.
const ROOT = "https://t0-postheader.example.invalid/v1";
const SYNTHETIC_KEY = "sk-agentcc-t0-postheader-public-fixture";
type Route = "gateway" | "direct";
type Dispatch = "true" | "unknown" | "false";
type Mode = "generate" | "stream";
const FALLBACK: ModelResponse = { content: "fallback", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
const SOCKET_ERROR = () => Object.freeze(Object.assign(new Error("synthetic socket hang up"), { code: "ECONNRESET" }));
const headers = (dispatch: Dispatch) => ({
  "content-type": "application/json",
  ...(dispatch === "unknown" ? {} : { "x-agentcc-dispatched": dispatch })
});
function brokenBody(dispatch: Dispatch, error: unknown): Response {
  return new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.error(error); } }), {
    status: 200, headers: headers(dispatch)
  });
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
function harness(route: Route, response: () => Response, options: {
  replay?: boolean;
  forceTransient?: boolean;
  timeoutMs?: number;
  gatewayRetry?: ModelRetryOptions;
} = {}) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
    expect(String(input)).toBe(`${ROOT}/chat/completions`);
    return response();
  });
  const deadlines = options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {};
  const adapter = route === "gateway"
    ? createProviderFromModel("futureagi:openai/gpt-4o-mini", {
        env: { AGENTCC_API_KEY: SYNTHETIC_KEY, AGENTCC_BASE_URL: ROOT }, fetch,
        retry: options.gatewayRetry ?? false, ...deadlines
      })
    : new ChatCompletionsCompatibleProvider({ id: MODEL, model: "fixture", baseUrl: ROOT, fetch, ...deadlines });
  const errors: unknown[] = [];
  // Preserve the real adapter, but supply only the existing fixture's deterministic price/input estimate.
  const primary: ModelProvider = {
    ...physical(async (request) => {
      try { return await adapter.generate(request); }
      catch (error) { errors.push(error); throw error; }
    }),
    async *stream(request) {
      try { yield* adapter.stream!(request); }
      catch (error) { errors.push(error); throw error; }
    }
  };
  const fallbackCalls = vi.fn();
  const fallback: ModelProvider = {
    ...physical(async () => { fallbackCalls(); return FALLBACK; }),
    id: "t0:postheader-fallback", billing: "free",
    async *stream() { fallbackCalls(); yield { kind: "model.stream.completed", response: FALLBACK }; }
  };
  const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
  const onRetry = vi.fn();
  const onFailover = vi.fn();
  const retrying = createRetryingModelProvider(primary, {
    maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, sleep, onRetry,
    ...(options.replay === true ? { isAdditionalReplaySafe: () => true } : {}),
    ...(options.forceTransient === true ? { isTransient: () => true } : {})
  });
  const account = ledger();
  const provider = createSpendBudgetedModelProvider(createProviderFailover({
    providers: [retrying, fallback], onFailover,
    ...(options.forceTransient === true ? { isHardFailure: () => true } : {})
  }), account.value);
  return { ...account, provider, fetch, sleep, onRetry, onFailover, fallbackCalls, errors };
}
async function run(provider: ModelProvider, mode: Mode, request: ModelRequest = REQUEST) {
  const events: ModelStreamEvent[] = [];
  try {
    if (mode === "generate") return { ok: true as const, response: await provider.generate(request), events };
    let response: ModelResponse | undefined;
    for await (const event of provider.stream!(request)) {
      events.push(event);
      if (event.kind === "model.stream.completed") response = event.response;
    }
    return { ok: true as const, response, events };
  } catch (error) { return { ok: false as const, error, events }; }
}
function accounting(h: ReturnType<typeof harness>, outcomes: OmegaPhysicalAttemptOutcome[], fallback: boolean) {
  const settlements = h.events.flatMap((event) => event.kind === "settled" ? [event.settlement] : []);
  expect(settlements.map((entry) => entry.outcome)).toEqual([...outcomes, ...(fallback ? ["completed"] : [])]);
  expect(h.events.filter((event) => event.kind === "reserved")).toHaveLength(settlements.length);
  const charged = outcomes.filter((outcome) => outcome !== "not_dispatched").length;
  expect(h.value.snapshot().totalTokens).toBe(charged * 30 + (fallback ? 2 : 0));
  expect(h.value.snapshot().usd).toBeCloseTo(charged * 50 / 1_000_000, 12);
  expect(h.value.reservedSnapshot()).toEqual(ZERO_SPEND);
  for (const [index, entry] of settlements.entries()) {
    expect(h.value.hasReservation(entry.reservation.id)).toBe(false);
    if (index < outcomes.length) {
      const spent = outcomes[index] !== "not_dispatched";
      expect(entry.chargedSpend).toEqual(spent ? entry.reservation.reservedSpend : ZERO_SPEND);
      expect(entry.conservative).toBe(spent);
    }
  }
}
afterEach(() => {
  vi.useRealTimers();
  resetOneKeyCatalogueCacheForTests();
  resetKnownSecretValuesSourcesForTests();
});

describe("T0-F1 post-header evidence paired controls", () => {
  for (const route of ["gateway", "direct"] as const) {
    for (const dispatch of ["true", "unknown", "false"] as const) {
      for (const replay of [false, true]) {
        it(`${route} 200 body-read failure dispatched=${dispatch}, additional replay=${replay}`, async () => {
          const original = SOCKET_ERROR();
          const h = harness(route, () => brokenBody(dispatch, original), { replay });
          const result = await run(h.provider, "generate");
          const blocked = route === "gateway" && dispatch !== "false";
          const attempts = !blocked && replay ? 2 : 1;
          expect(h.fetch).toHaveBeenCalledTimes(attempts);
          expect(h.sleep).toHaveBeenCalledTimes(attempts - 1);
          expect(h.onRetry).toHaveBeenCalledTimes(attempts - 1);
          expect(h.fallbackCalls).toHaveBeenCalledTimes(blocked ? 0 : 1);
          expect(h.onFailover).toHaveBeenCalledTimes(blocked ? 0 : 1);
          expect(result.ok).toBe(!blocked);
          if (result.ok) expect(result.response?.content).toBe("fallback");
          for (const error of h.errors) {
            expect(modelRequestDispatchState(error)).toBe(route === "direct" ? undefined : dispatch === "true" ? true : dispatch === "false" ? false : "unknown");
            expect(isOneKeyFailoverForbidden(error)).toBe(blocked);
            if (route === "direct") expect(error).toBe(original);
            else {
              expect(error).not.toBe(original);
              expect(error).toMatchObject({ cause: original instanceof Error ? { name: original.name, message: original.message, code: (original as NodeJS.ErrnoException).code } : original });
              expect(Object.isFrozen(oneKeyGatewayEvidenceOf(error))).toBe(true);
            }
          }
          expect(oneKeyGatewayEvidenceOf(original)).toBeUndefined();
          expect(original).not.toHaveProperty("gatewayEvidence");
          const outcome = route === "direct" ? "failed" : blocked ? "outcome_unknown" : "not_dispatched";
          accounting(h, Array.from({ length: attempts }, () => outcome), !blocked);
        });
      }
    }
    for (const dispatch of ["true", "unknown"] as const) {
      it(`${route} pre-output stream EOF dispatched=${dispatch} cannot borrow replay authority`, async () => {
        const h = harness(route, () => new Response("", { status: 200, headers: headers(dispatch) }), { replay: true });
        const result = await run(h.provider, "stream");
        const gateway = route === "gateway";
        expect(h.fetch).toHaveBeenCalledTimes(gateway ? 1 : 2);
        expect(h.onRetry).toHaveBeenCalledTimes(gateway ? 0 : 1);
        expect(h.sleep).toHaveBeenCalledTimes(gateway ? 0 : 1);
        expect(h.fallbackCalls).toHaveBeenCalledTimes(gateway ? 0 : 1);
        expect(h.onFailover).toHaveBeenCalledTimes(gateway ? 0 : 1);
        expect(result.ok).toBe(!gateway);
        for (const error of h.errors) {
          expect(error).toMatchObject({ code: "MODEL_STREAM_INTERRUPTED" });
          expect(isOneKeyFailoverForbidden(error)).toBe(gateway);
        }
        if (gateway) expect(result.events.map((event) => event.kind)).toEqual(["model.stream.started"]);
        accounting(h, gateway ? ["outcome_unknown"] : ["failed", "failed"], !gateway);
      });
    }
  }
});

const FAULTS: Array<{ name: string; mode: Mode; response: (dispatch: Dispatch) => Response }> = [
  { name: "generate JSON syntax", mode: "generate", response: (dispatch) => new Response("{", { headers: headers(dispatch) }) },
  { name: "generate JSON shape", mode: "generate", response: (dispatch) => new Response("null", { headers: headers(dispatch) }) },
  { name: "stream JSON syntax", mode: "stream", response: (dispatch) => new Response("data: {\n\n", { headers: headers(dispatch) }) },
  { name: "stream JSON shape", mode: "stream", response: (dispatch) => new Response("data: []\n\n", { headers: headers(dispatch) }) },
  { name: "stream reader rejection", mode: "stream", response: (dispatch) => brokenBody(dispatch, SOCKET_ERROR()) },
  { name: "stream missing body", mode: "stream", response: (dispatch) => new Response(null, { headers: headers(dispatch) }) },
  ...(["generate", "stream"] as const).map((mode) => ({
    name: `${mode} locked body before deadline wrapping`, mode,
    response: (dispatch: Dispatch) => {
      const response = new Response("fixture", { headers: headers(dispatch) });
      response.body!.getReader();
      return response;
    }
  }))
];
describe("T0-F1 complete post-header failure boundary", () => {
  for (const fault of FAULTS) for (const route of ["gateway", "direct"] as const) for (const dispatch of ["true", "unknown"] as const) {
    it(`${route} ${fault.name} dispatched=${dispatch}`, async () => {
      const h = harness(route, () => fault.response(dispatch), { replay: true, forceTransient: true });
      const result = await run(h.provider, fault.mode);
      const gateway = route === "gateway";
      expect(h.fetch).toHaveBeenCalledTimes(gateway ? 1 : 2);
      expect(h.onRetry).toHaveBeenCalledTimes(gateway ? 0 : 1);
      expect(h.sleep).toHaveBeenCalledTimes(gateway ? 0 : 1);
      expect(h.fallbackCalls).toHaveBeenCalledTimes(gateway ? 0 : 1);
      expect(h.onFailover).toHaveBeenCalledTimes(gateway ? 0 : 1);
      expect(result.ok).toBe(!gateway);
      for (const error of h.errors) expect(modelRequestDispatchState(error)).toBe(gateway ? dispatch === "true" ? true : "unknown" : undefined);
      accounting(h, gateway ? ["outcome_unknown"] : ["failed", "failed"], !gateway);
    });
  }
  for (const mode of ["generate", "stream"] as const) for (const route of ["gateway", "direct"] as const) for (const dispatch of ["true", "unknown"] as const) {
    it(`${route} ${mode} body idle deadline dispatched=${dispatch}`, async () => {
      vi.useFakeTimers();
      const h = harness(route, () => new Response(new ReadableStream<Uint8Array>({
        pull: () => new Promise<void>(() => undefined)
      }), { headers: headers(dispatch) }), { timeoutMs: 5, replay: true });
      const pending = run(h.provider, mode);
      await vi.advanceTimersByTimeAsync(20);
      const result = await pending;
      const gateway = route === "gateway";
      expect(h.fetch).toHaveBeenCalledTimes(gateway ? 1 : 2);
      expect(h.onRetry).toHaveBeenCalledTimes(gateway ? 0 : 1);
      expect(h.sleep).toHaveBeenCalledTimes(gateway ? 0 : 1);
      expect(h.fallbackCalls).toHaveBeenCalledTimes(gateway ? 0 : 1);
      expect(h.onFailover).toHaveBeenCalledTimes(gateway ? 0 : 1);
      expect(result.ok).toBe(!gateway);
      for (const error of h.errors) {
        expect(modelRequestDispatchState(error)).toBe(gateway ? dispatch === "true" ? true : "unknown" : undefined);
        if (gateway) expect(error).toMatchObject({ cause: { name: "TimeoutError" } });
        else expect(error).toMatchObject({ name: "TimeoutError" });
      }
      accounting(h, gateway ? ["outcome_unknown"] : ["failed", "failed"], !gateway);
    });
  }
});

function inFlightRefusal(): Response {
  return new Response(JSON.stringify({ error: { code: "managed_credits_insufficient", metadata: {
    limit_source: "agentcc_in_flight", remedy_hint: "retry"
  } } }), { status: 402, headers: { ...headers("false"), "retry-after": "1" } });
}
describe("T0-F2 cancellation before permitted resend", () => {
  for (const mode of ["generate", "stream"] as const) for (const reasonKind of ["frozen-error", "primitive"] as const) {
    it(`${mode} ${reasonKind}: aborted in-flight wait releases only the original reservation`, async () => {
      const entered = deferred();
      const sleeping = deferred();
      const wait = vi.fn<(ms: number) => Promise<void>>().mockImplementation(() => { entered.resolve(); return sleeping.promise; });
      const controller = new AbortController();
      const reason = reasonKind === "frozen-error" ? SOCKET_ERROR() : "synthetic caller cancellation";
      const h = harness("gateway", inFlightRefusal, { timeoutMs: 0,
        gatewayRetry: { maxRetries: 1, sleep: wait, maxRetryAfterMs: 2_000 }, replay: true });
      const pending = run(h.provider, mode, { ...REQUEST, signal: controller.signal });
      await entered.promise;
      expect(h.fetch).toHaveBeenCalledTimes(1);
      expect(h.value.reservedSnapshot().totalTokens).toBe(30);
      controller.abort(reason);
      const result = await pending;
      sleeping.resolve();
      await sleeping.promise;
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).not.toBe(reason);
        expect(result.error).toMatchObject({ cause: reason instanceof Error ? { name: reason.name, message: reason.message, code: (reason as NodeJS.ErrnoException).code } : reason, gatewayEvidence: { dispatched: false } });
        expect(modelRequestDispatchState(result.error)).toBe(false);
      }
      expect(wait).toHaveBeenCalledExactlyOnceWith(1_000);
      expect(h.fetch).toHaveBeenCalledTimes(1);
      expect(h.onRetry).not.toHaveBeenCalled();
      expect(h.sleep).not.toHaveBeenCalled();
      expect(h.fallbackCalls).not.toHaveBeenCalled();
      expect(h.onFailover).not.toHaveBeenCalled();
      expect(oneKeyGatewayEvidenceOf(reason)).toBeUndefined();
      accounting(h, ["not_dispatched"], false);
      if (reasonKind === "frozen-error") {
        const direct = harness("direct", () => brokenBody("true", reason));
        await run(direct.provider, "generate");
        expect(direct.fetch).toHaveBeenCalledTimes(1);
        expect(direct.errors[0]).toBe(reason);
        expect(direct.fallbackCalls).toHaveBeenCalledTimes(1);
        accounting(direct, ["failed"], true);
      }
    });
  }
  for (const mode of ["generate", "stream"] as const) for (const dispatch of ["true", "unknown"] as const) {
    it(`${mode} resend body failure uses the second response, not first refusal dispatched=false (${dispatch})`, async () => {
      let sent = 0;
      const wait = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
      const h = harness("gateway", () => ++sent === 1 ? inFlightRefusal() : brokenBody(dispatch, SOCKET_ERROR()), {
        gatewayRetry: { maxRetries: 1, sleep: wait, maxRetryAfterMs: 2_000 }, replay: true
      });
      const result = await run(h.provider, mode);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(modelRequestDispatchState(result.error)).toBe(dispatch === "true" ? true : "unknown");
      expect(h.fetch).toHaveBeenCalledTimes(2);
      expect(wait).toHaveBeenCalledExactlyOnceWith(1_000);
      expect(h.onRetry).not.toHaveBeenCalled();
      expect(h.sleep).not.toHaveBeenCalled();
      expect(h.fallbackCalls).not.toHaveBeenCalled();
      expect(h.onFailover).not.toHaveBeenCalled();
      accounting(h, ["outcome_unknown"], false);
    });
  }
});
