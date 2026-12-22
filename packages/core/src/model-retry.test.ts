import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MODEL_TRANSPORT_RETRY_POLICY,
  OMEGA_MODEL_RETRY_PROTOCOL,
  createRetryingModelProvider,
  isModelTransportFinal,
  isTransientModelError,
  modelRetryDelayMs
} from "./model-retry.js";
import {
  createSpendBudgetedModelProvider,
  createSpendBudgetLedger,
  spendBudgetLedgerForProvider
} from "./spend-budget.js";
import { ModelStreamInterruptedError } from "./model-stream-integrity.js";
import { withOneKeyGatewayEvidence } from "./one-key-gateway-evidence.js";
import { collectModelStream } from "./streaming.js";
import { withCallBudget } from "./testing/call-budget.js";
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";

const noSleep = async (): Promise<void> => {};
const REQ = { agent: {}, messages: [], tools: [], modalities: ["text"] } as unknown as ModelRequest;
const MEDIA_REQ: ModelRequest = {
  agent: { id: "retry-media", name: "Retry media", instructions: "Continue.", model: "dynamic-retry-media" },
  messages: [{
    role: "tool",
    name: "view_image",
    toolCallId: "retry-media-view",
    content: [
      { type: "text", text: "{\"attached\":true}" },
      { type: "image", url: "data:image/png;base64,RETRY_RACE_SECRET", mimeType: "image/png" }
    ]
  }],
  tools: [{
    name: "view_image",
    description: "View an image.",
    inputSchema: { type: "object" },
    metadata: { annotations: { resultMedia: ["image"] } }
  }],
  modalities: ["text", "image"]
};
const OK: ModelResponse = { content: "ok" };

function provider(generate: ModelProvider["generate"], stream?: ModelProvider["stream"]): ModelProvider {
  return { id: "p", supports: ["text"], generate, ...(stream ? { stream } : {}) };
}

describe("model transport retry policy", () => {
  it("is versioned and has finite bounded defaults", () => {
    expect(OMEGA_MODEL_RETRY_PROTOCOL).toBe("omega-model-retry/v1");
    expect(DEFAULT_MODEL_TRANSPORT_RETRY_POLICY).toMatchObject({
      protocol: OMEGA_MODEL_RETRY_PROTOCOL,
      maxRetries: expect.any(Number),
      baseDelayMs: expect.any(Number),
      maxDelayMs: expect.any(Number)
    });
    expect(Number.isFinite(DEFAULT_MODEL_TRANSPORT_RETRY_POLICY.maxRetries)).toBe(true);
    expect(DEFAULT_MODEL_TRANSPORT_RETRY_POLICY.maxDelayMs).toBeGreaterThanOrEqual(DEFAULT_MODEL_TRANSPORT_RETRY_POLICY.baseDelayMs);
  });

  it("caps exponential backoff deterministically", () => {
    expect([0, 1, 2, 3, 99].map((attempt) => modelRetryDelayMs(attempt, 100, 250))).toEqual([100, 200, 250, 250, 250]);
  });
});

describe("createRetryingModelProvider - jitter", () => {
  it("preserves capped timings with none jitter", async () => {
    let calls = 0;
    const delays: number[] = [];
    const random = vi.fn(() => 0);
    const failure = { status: 503, replaySafe: true };
    const options = {
      jitter: "none" as const,
      random,
      maxRetries: 4,
      baseDelayMs: 100,
      maxDelayMs: 250,
      sleep: async (ms: number) => { delays.push(ms); }
    };
    const p = createRetryingModelProvider(provider(async () => { calls += 1; throw failure; }), options);

    await expect(p.generate(REQ)).rejects.toBe(failure);
    expect(delays).toEqual([100, 200, 250, 250]);
    expect(calls).toBe(5);
    expect(random).not.toHaveBeenCalled();
  });

  it("applies full jitter by default", async () => {
    let calls = 0;
    const delays: number[] = [];
    const random = vi.fn(() => 0.5);
    const failure = { status: 503, replaySafe: true };
    const options = {
      random,
      maxRetries: 4,
      baseDelayMs: 100,
      maxDelayMs: 250,
      sleep: async (ms: number) => { delays.push(ms); }
    };
    const p = createRetryingModelProvider(provider(async () => { calls += 1; throw failure; }), options);

    await expect(p.generate(REQ)).rejects.toBe(failure);
    expect(delays).toEqual([50, 100, 125, 125]);
    expect(calls).toBe(5);
    expect(random).toHaveBeenCalledTimes(4);
  });

  it.each([0, 0.5, 0.999])("scales each capped delay with full jitter sample %s", async (sample) => {
    let calls = 0;
    const delays: number[] = [];
    const announced: number[] = [];
    const random = vi.fn(() => sample);
    const failure = { status: 503, replaySafe: true };
    const options = {
      jitter: "full" as const,
      random,
      maxRetries: 4,
      baseDelayMs: 100,
      maxDelayMs: 250,
      sleep: async (ms: number) => { delays.push(ms); },
      onRetry: ({ delayMs }: { delayMs: number }) => { announced.push(delayMs); }
    };
    const p = createRetryingModelProvider(provider(async () => { calls += 1; throw failure; }), options);

    await expect(p.generate(REQ)).rejects.toBe(failure);
    expect(delays).toEqual([100, 200, 250, 250].map((cap) => sample * cap));
    expect(announced).toEqual(delays);
    expect(calls).toBe(5);
    expect(random).toHaveBeenCalledTimes(4);
  });

  it("uses Math.random for full jitter when no random source is injected", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    try {
      const delays: number[] = [];
      const failure = { status: 503, replaySafe: true };
      const options = {
        jitter: "full" as const,
        maxRetries: 1,
        baseDelayMs: 100,
        maxDelayMs: 100,
        sleep: async (ms: number) => { delays.push(ms); }
      };
      const p = createRetryingModelProvider(provider(async () => { throw failure; }), options);

      await expect(p.generate(REQ)).rejects.toBe(failure);
      expect(delays).toEqual([50]);
    } finally {
      random.mockRestore();
    }
  });

  it.each([0, 0.5, 0.999])("applies the Retry-After floor after full jitter sample %s", async (sample) => {
    const delays: number[] = [];
    const failure = { status: 429, replaySafe: true, retryAfterMs: 60, cause: { retryAfterMs: 150 } };
    const options = {
      jitter: "full" as const,
      random: () => sample,
      maxRetries: 3,
      baseDelayMs: 100,
      maxDelayMs: 250,
      sleep: async (ms: number) => { delays.push(ms); }
    };
    const p = createRetryingModelProvider(provider(async () => { throw failure; }), options);

    await expect(p.generate(REQ)).rejects.toBe(failure);
    expect(delays).toEqual([100, 200, 250].map((cap) => Math.max(sample * cap, 150 + sample * 75)));
  });

  it("rejects invalid jitter values before calling the provider", () => {
    for (const jitter of ["equal", "", null, false, 1]) {
      const generate = vi.fn(async () => OK);
      const options = { jitter: jitter as "none", sleep: noSleep };
      expect(() => createRetryingModelProvider(provider(generate), options)).toThrow(/jitter.*"none".*"full"/);
      expect(generate).not.toHaveBeenCalled();
    }
  });

  it("uses full jitter for replay-safe stream retries without changing the attempt limit", async () => {
    let calls = 0;
    const delays: number[] = [];
    async function* failThenAnswer(): AsyncIterable<ModelStreamEvent> {
      calls += 1;
      if (calls <= 2) throw { status: 503, replaySafe: true };
      yield { kind: "model.stream.completed", response: OK };
    }
    const options = {
      jitter: "full" as const,
      random: () => 0.5,
      maxRetries: 2,
      baseDelayMs: 100,
      maxDelayMs: 250,
      sleep: async (ms: number) => { delays.push(ms); }
    };
    const p = createRetryingModelProvider(provider(async () => OK, failThenAnswer), options);
    const events: ModelStreamEvent[] = [];
    for await (const event of p.stream!(REQ)) events.push(event);

    expect(delays).toEqual([50, 100]);
    expect(calls).toBe(3);
    expect(events).toEqual([{ kind: "model.stream.completed", response: OK }]);
  });
});

describe("isTransientModelError", () => {
  it("classifies every typed HTTP status exactly according to the transport policy", () => {
    for (let status = 0; status <= 599; status += 1) {
      const expected = status === 408 || status === 409 || status === 429 || (status >= 500 && status <= 599);
      expect(isTransientModelError({ status })).toBe(expected);
    }
  });

  it("classifies typed status aliases and response statuses", () => {
    expect(isTransientModelError({ statusCode: 503 })).toBe(true);
    expect(isTransientModelError({ httpStatus: 408 })).toBe(true);
    expect(isTransientModelError({ response: { status: 429 } })).toBe(true);
    expect(isTransientModelError({ status: 400, message: "503 Service Unavailable" })).toBe(false);
  });

  it("classifies named provider statuses without retrying terminal auth failures", () => {
    expect(isTransientModelError({ status: "RESOURCE_EXHAUSTED" })).toBe(true);
    expect(isTransientModelError({ status: "UNAVAILABLE" })).toBe(true);
    expect(isTransientModelError({ status: "DEADLINE_EXCEEDED" })).toBe(true);
    expect(isTransientModelError({ status: "PERMISSION_DENIED" })).toBe(false);
    expect(isTransientModelError({ status: "UNAUTHENTICATED" })).toBe(false);
    expect(isTransientModelError(new Error('{"status":"RESOURCE_EXHAUSTED"}'))).toBe(true);
  });

  it("keeps transient transport codes retryable while making certificate verification terminal", () => {
    const transientCodes = [
      "EAI_AGAIN", "ECONNABORTED", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "EPIPE", "ENETDOWN", "ENETUNREACH", "ENOTFOUND", "ERR_NETWORK", "ERR_SOCKET_CLOSED", "ETIMEDOUT",
      "UND_ERR_BODY_TIMEOUT", "UND_ERR_CONNECT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_SOCKET",
      "ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR", "ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION", "ERR_SSL_WRONG_VERSION_NUMBER",
      "ERR_HTTP2_GOAWAY_SESSION", "ERR_HTTP2_INVALID_SESSION", "ERR_HTTP2_OUT_OF_STREAMS", "ERR_HTTP2_SESSION_ERROR", "ERR_HTTP2_SOCKET_UNBOUND", "ERR_HTTP2_STREAM_ERROR"
    ];
    for (const code of transientCodes) expect(isTransientModelError({ code: code.toLowerCase() })).toBe(true);
    expect(isTransientModelError({ code: "ERR_HTTP2_STREAM_CANCEL" })).toBe(true);
    expect(isTransientModelError({ code: "ERR_TLS_HANDSHAKE_TIMEOUT" })).toBe(true);
    for (const code of [
      "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "DEPTH_ZERO_SELF_SIGNED_CERT", "ERR_TLS_CERT_ALTNAME_INVALID",
      "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"
    ]) {
      expect(isTransientModelError({ code: code.toLowerCase() })).toBe(false);
    }
    expect(isTransientModelError({ status: 503, cause: { code: "SELF_SIGNED_CERT_IN_CHAIN" } })).toBe(false);
    expect(isTransientModelError({ code: "ABORT_ERR" })).toBe(false);
  });

  it("walks nested and aggregate cause chains using typed fields", () => {
    const statusCause = Object.assign(new Error("opaque outer error"), { cause: { cause: { response: { status: 503 } } } });
    const codeCause = Object.assign(new Error("opaque outer error"), { cause: { code: "ERR_HTTP2_STREAM_ERROR" } });
    const aggregateCause = Object.assign(new Error("opaque outer error"), { errors: [{ code: "ECONNRESET" }] });
    const sentinelStatusCause = { status: 0, cause: { code: "UND_ERR_CONNECT_TIMEOUT" } };
    expect(isTransientModelError(statusCause)).toBe(true);
    expect(isTransientModelError(codeCause)).toBe(true);
    expect(isTransientModelError(aggregateCause)).toBe(true);
    expect(isTransientModelError(sentinelStatusCause)).toBe(true);
  });

  it("retains bare-fetch compatibility without retrying typed or clear client failures", () => {
    expect(isTransientModelError(new Error("fetch failed"))).toBe(true);
    for (const message of ["400 invalid_request_error", "401 unauthorized", "404 not_found", "422 unprocessable"]) {
      expect(isTransientModelError(new Error(message))).toBe(false);
    }
  });
});

describe("createRetryingModelProvider - generate", () => {
  it("retries a transient failure then succeeds", async () => {
    let calls = 0;
    const p = createRetryingModelProvider(
      provider(async () => { calls += 1; if (calls < 3) throw Object.assign(new Error("fetch failed"), { replaySafe: true }); return OK; }),
      { sleep: noSleep, baseDelayMs: 0 }
    );
    expect(await p.generate(REQ)).toEqual(OK);
    expect(calls).toBe(3);
  });

  it("never replays a transient nested HTTP/2 failure marked replay-unsafe in its cause chain", async () => {
    let calls = 0;
    const retries: number[] = [];
    const invalidSession = Object.assign(new Error("The session has been destroyed"), {
      code: "ERR_HTTP2_INVALID_SESSION"
    });
    const replayUnsafe = Object.assign(new Error("response body may have been accepted"), {
      replaySafe: false,
      cause: invalidSession
    });
    const error = new TypeError("fetch failed", { cause: replayUnsafe });
    const p = createRetryingModelProvider(
      provider(async () => { calls += 1; throw error; }),
      {
        sleep: noSleep,
        baseDelayMs: 0,
        maxRetries: 3,
        isTransient: () => true,
        isAdditionalReplaySafe: () => true,
        onRetry: ({ attempt }) => retries.push(attempt)
      }
    );

    await expect(p.generate(REQ)).rejects.toBe(error);
    expect(calls).toBe(1);
    expect(retries).toEqual([]);
  });

  it("never replays bare fetch or TLS POST failures unless a provider explicitly proves pre-dispatch safety", async () => {
    for (const error of [
      new TypeError("fetch failed"),
      Object.assign(new Error("tls connection failed"), { code: "ERR_TLS_HANDSHAKE_TIMEOUT" })
    ]) {
      let calls = 0;
      const p = createRetryingModelProvider(
        provider(async () => { calls += 1; throw error; }),
        { sleep: noSleep, baseDelayMs: 0, maxRetries: 3 }
      );
      await expect(p.generate(REQ)).rejects.toBe(error);
      expect(calls).toBe(1);
    }

    let safeCalls = 0;
    const safe = createRetryingModelProvider(
      provider(async () => {
        safeCalls += 1;
        if (safeCalls === 1) throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED", replaySafe: true });
        return OK;
      }),
      { sleep: noSleep, baseDelayMs: 0, maxRetries: 1 }
    );
    await expect(safe.generate(REQ)).resolves.toEqual(OK);
    expect(safeCalls).toBe(2);
  });

  it("stops after a finite capped retry schedule and propagates the final failure", async () => {
    let calls = 0;
    const delays: number[] = [];
    const failure = { status: 503, replaySafe: true };
    const p = createRetryingModelProvider(
      provider(async () => { calls += 1; throw failure; }),
      { jitter: "none", sleep: async (delayMs) => { delays.push(delayMs); }, maxRetries: 4, baseDelayMs: 100, maxDelayMs: 250 }
    );
    await expect(p.generate(REQ)).rejects.toEqual(failure);
    expect(calls).toBe(5);
    expect(delays).toEqual([100, 200, 250, 250]);
  });

  it("rejects non-finite retry counts in favor of the finite shared default", async () => {
    let calls = 0;
    const failure = { code: "ECONNRESET", replaySafe: true };
    const p = createRetryingModelProvider(
      provider(async () => { calls += 1; throw failure; }),
      { sleep: noSleep, maxRetries: Number.POSITIVE_INFINITY }
    );
    await expect(p.generate(REQ)).rejects.toEqual(failure);
    expect(calls).toBe(DEFAULT_MODEL_TRANSPORT_RETRY_POLICY.maxRetries + 1);
  });

  it("aborts a pending retry sleep without starting another provider request", async () => {
    const controller = new AbortController();
    const aborted = new Error("caller cancelled");
    let calls = 0;
    let releaseSleep: (() => void) | undefined;
    let signalSleepStarted: (() => void) | undefined;
    const sleepStarted = new Promise<void>((resolve) => { signalSleepStarted = resolve; });
    const p = createRetryingModelProvider(
      provider(async () => { calls += 1; throw { code: "ECONNRESET", replaySafe: true }; }),
      { sleep: () => new Promise<void>((resolve) => { releaseSleep = resolve; signalSleepStarted?.(); }) }
    );

    const result = p.generate({ ...REQ, signal: controller.signal });
    await sleepStarted;
    controller.abort(aborted);

    await expect(result).rejects.toBe(aborted);
    expect(calls).toBe(1);
    releaseSleep?.();
  });

  it("forwards a happy-path call unchanged", async () => {
    let calls = 0;
    const p = createRetryingModelProvider(provider(async () => { calls += 1; return OK; }), { sleep: noSleep });
    expect(await p.generate(REQ)).toEqual(OK);
    expect(calls).toBe(1);
  });

  it("re-projects after retry sleep when the physical provider downgrades", async () => {
    let capable = true;
    const requests: ModelRequest[] = [];
    const inner: ModelProvider = {
      id: "dynamic-retry-media",
      supports: ["text", "image"],
      get toolResultMedia() { return capable ? ["image"] as const : undefined; },
      async generate(request) {
        requests.push(request);
        if (requests.length === 1) throw { status: 503, replaySafe: true };
        return OK;
      }
    };
    const retrying = createRetryingModelProvider(inner, {
      maxRetries: 1,
      baseDelayMs: 0,
      sleep: async () => { capable = false; }
    });

    await expect(retrying.generate(MEDIA_REQ)).resolves.toEqual(OK);

    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[0])).toContain("RETRY_RACE_SECRET");
    expect(requests[1]?.messages[0]).toMatchObject({
      role: "tool",
      toolCallId: "retry-media-view",
      content: "{\"attached\":true}\n[image:image/png omitted: unsupported transport]"
    });
    expect(requests[1]?.tools).toEqual([]);
    expect(JSON.stringify(requests[1])).not.toContain("RETRY_RACE_SECRET");
  });

  it("preserves hard-cap/estimator capabilities and budgets every physical retry", async () => {
    let calls = 0;
    const inner: ModelProvider = {
      id: "retry-budgeted",
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      billing: "free",
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 5 },
      generate: async () => {
        calls += 1;
        if (calls === 1) throw { status: 503, replaySafe: true };
        return { content: "ok", usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } };
      }
    };
    const retrying = createRetryingModelProvider(inner, { maxRetries: 1, baseDelayMs: 0, sleep: noSleep });
    expect(retrying.toolResultMedia).toBe(inner.toolResultMedia);
    expect(retrying.honorsMaxOutputTokens).toBe(true);
    expect(retrying.hardBudget).toBe(inner.hardBudget);
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 40, reserveOutputTokens: 10 } });
    const budgeted = createSpendBudgetedModelProvider(retrying, ledger);
    expect(budgeted.toolResultMedia).toBe(inner.toolResultMedia);
    expect(spendBudgetLedgerForProvider(budgeted)).toBe(ledger);
    await expect(budgeted.generate(REQ)).resolves.toMatchObject({ content: "ok" });
    expect(ledger.snapshot().totalTokens).toBe(22);
    expect(calls).toBe(2);
  });

  it("keeps retry and spend wrapper media capabilities live across a dynamic downgrade", () => {
    let capable = true;
    const inner: ModelProvider = {
      id: "dynamic-retry-budgeted",
      get supports() { return capable ? ["text", "image"] as const : ["text"] as const; },
      get toolResultMedia() { return capable ? ["image"] as const : undefined; },
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 1 },
      async generate() { return { content: "ok" }; }
    };
    const retrying = createRetryingModelProvider(inner);
    const budgeted = createSpendBudgetedModelProvider(
      retrying,
      createSpendBudgetLedger({ policy: { maxRunTokens: 10, reserveOutputTokens: 1 } })
    );

    expect(budgeted.supports).toEqual(["text", "image"]);
    expect(budgeted.toolResultMedia).toEqual(["image"]);
    capable = false;
    expect(retrying.supports).toEqual(["text"]);
    expect(retrying.toolResultMedia).toBeUndefined();
    expect(budgeted.supports).toEqual(["text"]);
    expect(budgeted.toolResultMedia).toBeUndefined();
  });
});

describe("createRetryingModelProvider - stream", () => {
  async function* failThenStream(failTimes: number, state: { n: number }): AsyncIterable<ModelStreamEvent> {
    state.n += 1;
    if (state.n <= failTimes) throw { code: "ECONNRESET", replaySafe: true };
    yield { kind: "model.stream.delta", content: "hello" };
  }

  it("retries a connection-time stream failure", async () => {
    const state = { n: 0 };
    const p = createRetryingModelProvider(provider(async () => OK, () => failThenStream(2, state)), { sleep: noSleep, baseDelayMs: 0 });
    const events: ModelStreamEvent[] = [];
    for await (const event of p.stream!(REQ)) events.push(event);
    expect(events).toHaveLength(1);
    expect(state.n).toBe(3);
  });

  it("re-projects after retry sleep when a streaming physical provider downgrades", async () => {
    let capable = true;
    const requests: ModelRequest[] = [];
    const inner: ModelProvider = {
      id: "dynamic-retry-stream-media",
      supports: ["text", "image"],
      get toolResultMedia() { return capable ? ["image"] as const : undefined; },
      async generate() { return OK; },
      async *stream(request) {
        requests.push(request);
        if (requests.length === 1) throw { status: 503, replaySafe: true };
        yield { kind: "model.stream.completed", response: OK };
      }
    };
    const retrying = createRetryingModelProvider(inner, {
      maxRetries: 1,
      baseDelayMs: 0,
      sleep: async () => { capable = false; }
    });

    const events: ModelStreamEvent[] = [];
    for await (const event of retrying.stream!(MEDIA_REQ)) events.push(event);

    expect(events).toEqual([{ kind: "model.stream.completed", response: OK }]);
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[0])).toContain("RETRY_RACE_SECRET");
    expect(requests[1]?.messages[0]).toMatchObject({
      role: "tool",
      content: "{\"attached\":true}\n[image:image/png omitted: unsupported transport]"
    });
    expect(requests[1]?.tools).toEqual([]);
    expect(JSON.stringify(requests[1])).not.toContain("RETRY_RACE_SECRET");
  });

  it("retries a transport body failure after only raw envelopes escaped", async () => {
    let starts = 0;
    async function* rawThenFail(): AsyncIterable<ModelStreamEvent> {
      starts += 1;
      yield { kind: "model.stream.raw", raw: { attempt: starts } };
      if (starts === 1) throw { code: "UND_ERR_SOCKET", replaySafe: true };
      yield { kind: "model.stream.delta", content: "complete" };
      yield { kind: "model.stream.completed", response: { content: "complete" } };
    }
    const p = createRetryingModelProvider(provider(async () => OK, () => rawThenFail()), { sleep: noSleep, baseDelayMs: 0, maxRetries: 1 });
    const events: ModelStreamEvent[] = [];

    for await (const event of p.stream!(REQ)) events.push(event);

    expect(starts).toBe(2);
    expect(events.map((event) => event.kind)).toEqual(["model.stream.raw", "model.stream.raw", "model.stream.delta", "model.stream.completed"]);
  });

  it("never replays after model-visible stream output escaped", async () => {
    let starts = 0;
    async function* midFail(): AsyncIterable<ModelStreamEvent> {
      starts += 1;
      yield { kind: "model.stream.delta", content: "partial" };
      throw { code: "ERR_HTTP2_STREAM_ERROR" };
    }
    const p = createRetryingModelProvider(provider(async () => OK, () => midFail()), {
      sleep: noSleep,
      isAdditionalReplaySafe: () => true
    });
    const events: ModelStreamEvent[] = [];
    await expect((async () => { for await (const event of p.stream!(REQ)) events.push(event); })()).rejects.toEqual({ code: "ERR_HTTP2_STREAM_ERROR" });
    expect(starts).toBe(1);
    expect(events).toHaveLength(1);
  });

  it("keeps non-streaming providers non-streaming", () => {
    expect(createRetryingModelProvider(provider(async () => OK)).stream).toBeUndefined();
  });
});

describe("createRetryingModelProvider - reasoning-only stream replay", () => {
  const thinking: ModelStreamEvent = { kind: "model.stream.reasoning", content: "checking" };
  const text: ModelStreamEvent = { kind: "model.stream.delta", content: "ok" };
  const done: ModelStreamEvent = { kind: "model.stream.completed", response: OK };
  const interrupted = () => new ModelStreamInterruptedError("p", "anthropic.messages", "message_stop");
  const reset = () => Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });

  function scripted(...attempts: { events?: ModelStreamEvent[]; failure?: unknown }[]) {
    let n = 0;
    return vi.fn(async function* (): AsyncIterable<ModelStreamEvent> {
      const attempt = attempts[n++];
      if (!attempt) throw new Error("unexpected extra stream attempt");
      yield* attempt.events ?? [];
      if (attempt.failure) throw attempt.failure;
    });
  }

  it.each([
    ["a typed interruption", interrupted], ["an unmarked socket reset", reset], ["a code-less socket close", () => new Error("socket hang up")],
    ["a premature stream close", () => Object.assign(new Error("Premature close"), { code: "ERR_STREAM_PREMATURE_CLOSE" })]
  ] as const)("recovers from %s without emitting reasoning twice", async (_name, failure) => {
    const started: ModelStreamEvent = { kind: "model.stream.started" };
    const stream = scripted({ events: [started, thinking], failure: failure() }, { events: [started, thinking, text, { ...thinking, content: "new thought" }, done] });
    const p = createRetryingModelProvider(provider(async () => OK, stream), { sleep: noSleep });
    const seen: ModelStreamEvent[] = [];
    await expect(collectModelStream(p.stream!(REQ), { onEvent: (event) => { seen.push(event); } })).resolves.toEqual(OK);
    expect(seen.filter((event) => event.kind !== "model.stream.started")).toEqual([thinking, text, { ...thinking, content: "new thought" }, done]);
    expect(stream).toHaveBeenCalledTimes(2);
  });

  it.each([
    { replay: "reasoning then drop", events: [thinking] }, { replay: "zero events then drop", events: [] }
  ])("reports the second failure as final ($replay), even with retries left", async ({ events }) => {
    // Even a normally replay-safe connection failure cannot restart the retry loop after this replay.
    const second = Object.freeze(Object.assign(reset(), { replaySafe: true }));
    const stream = scripted({ events: [thinking], failure: interrupted() }, { events, failure: second });
    const p = createRetryingModelProvider(provider(async () => OK, stream), { maxRetries: 4, sleep: noSleep });
    await expect(collectModelStream(p.stream!(REQ))).rejects.toBe(second);
    expect(isModelTransportFinal(second)).toBe(true);
    expect(stream).toHaveBeenCalledTimes(2);
  });

  it("keeps a primitive replacement failure final across nested stream retries", async () => {
    const stream = scripted({ events: [thinking], failure: interrupted() }, { failure: "fetch failed" }, { events: [done] });
    const inner = createRetryingModelProvider(provider(async () => OK, stream), { sleep: noSleep });
    // An overriding decorator is deliberately not flattened by the outer retry wrapper.
    const decorated = provider(inner.generate, (request) => inner.stream!(request));
    const outer = createRetryingModelProvider(decorated, { sleep: noSleep });
    const failure = await collectModelStream(outer.stream!(REQ)).catch((error: unknown) => error);
    expect(stream).toHaveBeenCalledTimes(2);
    expect(isModelTransportFinal(failure)).toBe(true);
    expect(failure).toMatchObject({ cause: "fetch failed" });
  });

  it("keeps empty text deltas transparent to reasoning replay and prefix suppression", async () => {
    const empty: ModelStreamEvent = { kind: "model.stream.delta", content: "" };
    const stream = scripted({ events: [thinking, empty], failure: interrupted() },
      { events: [empty, { ...thinking, content: "replacement thought" }, text, done] });
    const retrying = createRetryingModelProvider(provider(async () => OK, stream), { sleep: noSleep });
    const seen: ModelStreamEvent[] = [];
    await expect(collectModelStream(retrying.stream!(REQ), { onEvent: (event) => { seen.push(event); } })).resolves.toEqual(OK);
    expect(stream).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([thinking, empty, empty, text, done]);
  });

  it("refuses a streamed call budget outside a retry before a physical call", () => {
    const stream = scripted({ events: [thinking], failure: interrupted() }, { events: [done] });
    const retrying = createRetryingModelProvider(provider(async () => OK, stream), { sleep: noSleep });
    expect(() => withCallBudget(retrying, { stream: true, maxCalls: 1 })).toThrow(/physical provider/i);
    expect(stream).not.toHaveBeenCalled();
  });

  it("replays reasoning alone but not after text, a tool-use start, an argument fragment or a whole call", async () => {
    const barriers: ModelStreamEvent[] = [
      text,
      { kind: "model.stream.raw", metadata: { providerId: "p", api: "anthropic.messages" },
        raw: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "c", name: "lookup", input: {} } } },
      ...[
        { type: "content_block_start", content_block: { type: "mcp_tool_use", name: "lookup" } },
        { type: "response.output_item.added", item: { type: "function_call", name: "lookup" } },
        { choices: [{ delta: { tool_calls: [{ id: "c", function: { name: "lookup", arguments: "" } }] } }] },
        { type: "tool-call-start" }, { contentBlockStart: { start: { toolUse: { name: "lookup" } } } },
        { message: { tool_calls: [{ function: { name: "lookup" } }] } },
        { candidates: [{ content: { parts: [{ functionCall: { name: "lookup", args: {} } }] } }] }
      ].map((raw): ModelStreamEvent => ({ kind: "model.stream.raw", raw })),
      { kind: "model.stream.tool_call_delta", toolCallDelta: { index: 0, id: "c", name: "lookup", argumentsDelta: "{" } },
      { kind: "model.stream.tool_call", toolCall: { id: "c", name: "lookup", arguments: {} } }
    ];
    for (const barrier of [...barriers, undefined]) {
      const failure = interrupted();
      const stream = scripted({ events: barrier ? [thinking, barrier] : [thinking], failure }, { events: [done] });
      const p = createRetryingModelProvider(provider(async () => OK, stream), { sleep: noSleep, isAdditionalReplaySafe: () => true });
      const result = collectModelStream(p.stream!(REQ));
      if (barrier) {
        await expect(result, barrier.kind).rejects.toBe(failure);
        expect(stream).toHaveBeenCalledTimes(1);
      } else {
        await expect(result).resolves.toEqual(OK);
        expect(stream).toHaveBeenCalledTimes(2);
      }
    }
  });

  it("spends only the wait budget left after a connection retry, including an exact fit", async () => {
    for (const budget of [29, 30]) {
      const failure = interrupted();
      const stream = scripted({ failure: Object.assign(reset(), { replaySafe: true }) }, { events: [thinking], failure }, { events: [done] });
      const delays: number[] = [];
      const p = createRetryingModelProvider(provider(async () => OK, stream), {
        jitter: "none", baseDelayMs: 10, totalRetryBudgetMs: budget, sleep: async (ms) => { delays.push(ms); }
      });
      const result = collectModelStream(p.stream!(REQ));
      if (budget === 29) {
        await expect(result).rejects.toBe(failure);
        expect(isModelTransportFinal(failure)).toBe(true);
        expect(delays).toEqual([10]);
        expect(stream).toHaveBeenCalledTimes(2);
      } else {
        await expect(result).resolves.toEqual(OK);
        expect(delays).toEqual([10, 20]);
        expect(stream).toHaveBeenCalledTimes(3);
      }
    }
  });

  it("honors an explicit replay veto but recovers the same reasoning-only drop without it", async () => {
    const refused = [
      Object.assign(interrupted(), { cause: { replaySafe: false } }),
      withOneKeyGatewayEvidence(reset(), { dispatched: true }),
      withOneKeyGatewayEvidence(reset(), { dispatched: "unknown" }),
      Object.assign(reset(), { name: "AbortError" }),
      Object.assign(reset(), { transportRetryFinal: true }),
      Object.assign(new Error("provider refused"), { status: 503 }),
      Object.assign(new Error("invalid response header"), { code: "ERR_HTTP2_INVALID_HEADER_VALUE" }),
      new Error("invalid output: expected 500 tokens"),
      new Error("custom classifier accepts everything")
    ];
    for (const failure of [...refused, interrupted()]) {
      const stream = scripted({ events: [thinking], failure }, { events: [done] });
      const p = createRetryingModelProvider(provider(async () => OK, stream), { sleep: noSleep, isTransient: () => true, isAdditionalReplaySafe: () => true });
      const result = collectModelStream(p.stream!(REQ));
      if (refused.includes(failure)) {
        await expect(result).rejects.toBe(failure);
        expect(stream).toHaveBeenCalledTimes(1);
      } else {
        await expect(result).resolves.toEqual(OK);
        expect(stream).toHaveBeenCalledTimes(2);
      }
    }
  });

  it("does not resend on a consumer's throw, and never duplicates reasoning beside a raw tool frame", async () => {
    const mixed: ModelStreamEvent = { kind: "model.stream.raw", raw: { candidates: [{ content: { parts: [
      { text: "checking", thought: true }, { functionCall: { name: "lookup" } }
    ] } }] } };
    const consumerFailure = reset();
    const cancelled = scripted({ events: [thinking, done] }, { events: [done] });
    const p = createRetryingModelProvider(provider(async () => OK, cancelled), { sleep: noSleep });
    const iterator = p.stream!(REQ)[Symbol.asyncIterator]();
    await iterator.next();
    await expect(iterator.throw!(consumerFailure)).rejects.toBe(consumerFailure);
    expect(cancelled).toHaveBeenCalledTimes(1);

    const stream = scripted({ events: [thinking], failure: interrupted() }, { events: [mixed, thinking, done] });
    const retrying = createRetryingModelProvider(provider(async () => OK, stream), { sleep: noSleep });
    const seen: ModelStreamEvent[] = [];
    await collectModelStream(retrying.stream!(REQ), { onEvent: (event) => { seen.push(event); } });
    expect(seen).toEqual([thinking, mixed, done]);
  });

  it("cancels the reasoning-only replay during backoff without a second physical attempt", async () => {
    const controller = new AbortController();
    const cancelled = new Error("caller cancelled");
    const stream = scripted({ events: [thinking], failure: interrupted() }, { events: [done] });
    const p = createRetryingModelProvider(provider(async () => OK, stream), {
      sleep: async () => { controller.abort(cancelled); }
    });
    await expect(collectModelStream(p.stream!({ ...REQ, signal: controller.signal }))).rejects.toBe(cancelled);
    expect(stream).toHaveBeenCalledTimes(1);
  });
});

describe("createRetryingModelProvider - retry lifecycle callbacks", () => {
  const replaySafe429 = (): Error => Object.assign(new Error("429 Too Many Requests"), { status: 429, replaySafe: true });

  it("announces a backoff before sleeping and resumes after it, just before the next attempt", async () => {
    const order: string[] = [];
    let calls = 0;
    const p = createRetryingModelProvider(
      provider(async () => {
        calls += 1;
        order.push(`attempt ${calls}`);
        if (calls === 1) throw replaySafe429();
        return OK;
      }),
      {
        maxRetries: 2,
        baseDelayMs: 5,
        jitter: "none",
        sleep: async (ms) => { order.push(`sleep ${ms}`); },
        onRetry: ({ attempt, delayMs, request }) => {
          order.push(`retry ${attempt} ${delayMs}`);
          expect(request).toBe(REQ);
        },
        onRetryResume: ({ attempt, request }) => {
          order.push(`resume ${attempt}`);
          expect(request).toBe(REQ);
        }
      }
    );

    await expect(p.generate(REQ)).resolves.toEqual(OK);
    expect(order).toEqual(["attempt 1", "retry 1 5", "sleep 5", "resume 1", "attempt 2"]);
  });

  it("resumes a stream retry with the caller's own request, not the physical projection", async () => {
    const resumed: ModelRequest[] = [];
    let starts = 0;
    async function* failThenAnswer(): AsyncIterable<ModelStreamEvent> {
      starts += 1;
      if (starts === 1) throw replaySafe429();
      yield { kind: "model.stream.completed", response: OK };
    }
    const p = createRetryingModelProvider(provider(async () => OK, () => failThenAnswer()), {
      sleep: noSleep,
      baseDelayMs: 0,
      maxRetries: 1,
      onRetryResume: ({ request }) => resumed.push(request)
    });
    for await (const _event of p.stream!(REQ)) { /* drain */ }
    expect(starts).toBe(2);
    expect(resumed).toEqual([REQ]);
  });

  it("never resumes a request that was aborted during its backoff", async () => {
    const controller = new AbortController();
    const events: string[] = [];
    let calls = 0;
    const p = createRetryingModelProvider(
      provider(async () => { calls += 1; throw replaySafe429(); }),
      {
        maxRetries: 3,
        baseDelayMs: 1,
        sleep: () => new Promise<void>(() => {}),
        onRetry: ({ attempt }) => {
          events.push(`retry ${attempt}`);
          controller.abort();
        },
        onRetryResume: ({ attempt }) => { events.push(`resume ${attempt}`); }
      }
    );

    await expect(p.generate({ ...REQ, signal: controller.signal })).rejects.toBeDefined();
    expect(calls).toBe(1);
    expect(events).toEqual(["retry 1"]);
  });
});

describe("transport-final marker", () => {
  const failing = (calls: { n: number }, make: () => Error): ModelProvider => ({
    id: "final-marker",
    supports: ["text"],
    async generate() { calls.n += 1; throw make(); }
  });

  it("marks an error whose attempts are spent so an outer layer does not re-send", async () => {
    const calls = { n: 0 };
    const refused = () => Object.assign(new Error("429 slow"), { status: 429, replaySafe: true });
    const provider = createRetryingModelProvider(failing(calls, refused), { maxRetries: 2, sleep: noSleep });
    const error = await provider.generate(REQ).catch((e: unknown) => e);
    expect(calls.n).toBe(3);
    expect(isModelTransportFinal(error)).toBe(true);
  });

  it("marks an unsafe-to-resend error after one call, and leaves a raw error unmarked", async () => {
    const calls = { n: 0 };
    const provider = createRetryingModelProvider(failing(calls, () => Object.assign(new Error("500"), { status: 500 })), { sleep: noSleep });
    const error = await provider.generate(REQ).catch((e: unknown) => e);
    expect(calls.n).toBe(1);
    expect(isModelTransportFinal(error)).toBe(true);
    expect(isModelTransportFinal(new Error("500"))).toBe(false);
  });
});
