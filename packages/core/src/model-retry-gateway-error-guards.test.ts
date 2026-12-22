// The gateway-status resend grant (`resendGatewayErrorStatus`) leaves the one-key C2 rows and the FIX4f provenance
// controls as they are: a managed (one-key gateway) 503 is sent once with the grant on, whatever its dispatch header
// says, and a direct-vendor 503 whose body resets while it is read is not sent again. End to end, a Chat Completions
// model given `trackModelFetch(fetch)` under the grant finishes a run on 502, 502, 200 and on a reset, then 200.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import { chatCompletionsModel, runAgent } from "./framework.js";
import { createProviderFromModel } from "./models.js";
import { createRetryingModelProvider, isModelTransportFinal, modelErrorHttpStatus, type ModelRetryInfo, type ModelRetryOptions } from "./model-retry.js";
import { isOneKeyReplayForbidden } from "./one-key-gateway-evidence.js";
import { resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";
import { resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "./types.js";

const trackModelFetch = (fetchImpl: typeof fetch): typeof fetch => {
  const track = (core as Record<string, unknown>).trackModelFetch;
  if (typeof track !== "function") throw new TypeError("@omega/core exports no trackModelFetch");
  return (track as (inner: typeof fetch) => typeof fetch)(fetchImpl);
};

afterEach(() => { vi.restoreAllMocks(); resetOneKeyCatalogueCacheForTests(); resetKnownSecretValuesSourcesForTests(); });

const KEY = ["sk", "agentcc", "gateway-grant-public-fixture"].join("-");
const ROOT = "https://gateway-grant.example.invalid/v1";
const EVIDENCE = ["true", "unknown", "false", "missing", "false, true"] as const;
const OPERATIONS = ["generate", "live"] as const;
type Operation = (typeof OPERATIONS)[number];

function request(): ModelRequest {
  return { agent: { name: "gateway-grant", instructions: "", model: "gateway-grant" }, messages: [{ role: "user", content: "synthetic request" }],
    modalities: ["text"], tools: [], maxOutputTokens: 16, signal: new AbortController().signal } as unknown as ModelRequest;
}

async function invoke(provider: ModelProvider, operation: Operation): Promise<{ error: unknown; events: ModelStreamEvent[] }> {
  const events: ModelStreamEvent[] = [];
  try {
    if (operation === "generate") await provider.generate(request());
    else for await (const event of provider.stream!(request())) events.push(event);
    return { error: undefined, events };
  } catch (error) {
    return { error, events };
  }
}

function grant(onRetry: ModelRetryOptions["onRetry"]): ModelRetryOptions {
  return { resendGatewayErrorStatus: true, maxRetries: 3, baseDelayMs: 0, maxDelayMs: 0, sleep: async () => {}, onRetry } as ModelRetryOptions;
}

/** A 503 answer, with the one-key gateway's dispatch header as `evidence` says. */
function gateway503(evidence: (typeof EVIDENCE)[number]) {
  let started = 0;
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
    started += 1;
    return new Response(JSON.stringify({ error: { message: "synthetic upstream refusal" }, dispatched: false }), { status: 503,
      headers: { "content-type": "application/json", "retry-after": "0", "x-agentcc-request-id": `grant-${started}`,
        ...(evidence === "missing" ? {} : { "x-agentcc-dispatched": evidence }) } });
  });
  return { fetch, started: () => started };
}

describe("gateway-status grant: managed one-key 503 rows send once", () => {
  for (const operation of OPERATIONS) {
    it.each(EVIDENCE)(`managed/${operation}/%s/http-503 with the grant on sends as with it off`, async (evidence) => {
      const sends: number[] = [];
      for (const on of [true, false]) {
        const wire = gateway503(evidence);
        const onRetry = vi.fn();
        const physical = createProviderFromModel("futureagi:openai/gpt-4o-mini", {
          env: { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT }, fetch: wire.fetch, retry: false, timeoutMs: 0
        });
        const { error } = await invoke(createRetryingModelProvider(physical, { ...grant(onRetry), resendGatewayErrorStatus: on }), operation);
        expect(error).toBeDefined();
        expect(isModelTransportFinal(error)).toBe(true);
        expect(onRetry.mock.calls.every(([info]) => (info as { resentAfterStatus?: unknown }).resentAfterStatus === undefined)).toBe(true);
        sends.push(wire.started());
      }
      expect(sends[0]).toBe(sends[1]);
      // Only the gateway's own authoritative "false" refusal (`replaySafe` on its error) is sent again, grant or not.
      if (evidence !== "false") expect(sends[0]).toBe(1);
    });

    it.each(EVIDENCE)(`managed/${operation}/%s/http-503 through createProviderFromModel with the grant on`, async (evidence) => {
      const sends: number[] = [];
      for (const on of [true, false]) {
        const wire = gateway503(evidence);
        const onRetry = vi.fn();
        const provider = createProviderFromModel("futureagi:openai/gpt-4o-mini", {
          env: { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT }, fetch: wire.fetch, retry: { ...grant(onRetry), resendGatewayErrorStatus: on }, timeoutMs: 0
        });
        const { error } = await invoke(provider, operation);
        expect(error).toBeDefined();
        expect(onRetry.mock.calls.every(([info]) => (info as { resentAfterStatus?: unknown }).resentAfterStatus === undefined)).toBe(true);
        sends.push(wire.started());
      }
      // An authoritative "false" header is the one-key gateway's own refusal: the default refused-request rule (not the
      // grant) sends it again, as many times with the grant on as off.
      expect(sends[0]).toBe(sends[1]);
      expect(sends[0]).toBe(evidence === "false" ? 4 : 1);
    });
  }
});

describe("gateway-status grant: FIX4f body-reset provenance stays without a retry", () => {
  /** A direct-vendor answer whose body resets while it is read: a 503 error body, or a 200 success body. */
  function bodyReset(failure: "body-reset-error" | "body-reset-success", operation: Operation) {
    let started = 0;
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
      started += 1;
      let pulls = 0;
      const success = failure === "body-reset-success";
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulls++ === 0) {
            controller.enqueue(new TextEncoder().encode(success ? (operation === "live" ? ": incomplete heartbeat\n\n" : '{"choices":[') : '{"error":{"message":"partial'));
          } else {
            controller.error(Object.assign(new Error("synthetic connection reset mid-body"), { code: "ECONNRESET" }));
          }
        }
      }, { highWaterMark: 0 });
      return new Response(body, { status: success ? 200 : 503, headers: { "x-agentcc-dispatched": "false",
        "content-type": success && operation === "live" ? "text/event-stream" : "application/json" } });
    });
    return { fetch, started: () => started };
  }

  for (const operation of OPERATIONS) {
    it.each(["body-reset-error", "body-reset-success"] as const)(`direct/${operation}/%s grants no retry with the grant on`, async (failure) => {
      const wire = bodyReset(failure, operation);
      const onRetry = vi.fn();
      const physical = createProviderFromModel("openai:gpt-4o-mini", {
        env: { OPENAI_API_KEY: ["gateway", "grant", "direct", "fixture"].join("-") }, fetch: wire.fetch, retry: false, timeoutMs: 0
      });
      const { error } = await invoke(createRetryingModelProvider(physical, { ...grant(onRetry), isTransient: () => true } as ModelRetryOptions), operation);
      expect(error).toBeDefined();
      expect(isOneKeyReplayForbidden(error)).toBe(false);
      expect(wire.started()).toBe(1);
      expect(onRetry).not.toHaveBeenCalled();
    });
  }
});

describe("gateway-status grant end to end through runAgent", () => {
  const frame = `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m",
    choices: [{ index: 0, delta: { role: "assistant", content: "finished" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;

  function scripted(...steps: Array<"ok" | "reset" | number>) {
    let sent = 0;
    const fetchImpl = (async () => {
      const step = steps[Math.min(sent, steps.length - 1)]!;
      sent += 1;
      if (step === "reset") throw new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { name: "SocketError", code: "UND_ERR_SOCKET" }) });
      if (step === "ok") return new Response(frame, { status: 200, headers: { "content-type": "text/event-stream" } });
      return new Response(JSON.stringify({ error: { message: "upstream" } }), { status: step, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    return { fetch: fetchImpl, sent: () => sent };
  }

  it.each([
    ["502, 502, 200", [502, 502, "ok"], [1, 2], [502, 502]],
    ["a reset before any response, then 200", ["reset", "ok"], [1], [undefined]]
  ] as const)("%s: the run finishes", async (_name, steps, attempts, statuses) => {
    const wire = scripted(...steps);
    const log: ModelRetryInfo[] = [];
    const model = createRetryingModelProvider(
      chatCompletionsModel({ id: "relay-model", baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKey: "k", strictTools: true, fetch: trackModelFetch(wire.fetch) }),
      { resendGatewayErrorStatus: true, baseDelayMs: 0, sleep: async () => {}, onRetry: (info) => { log.push(info); } } as ModelRetryOptions);
    const output = await runAgent({ name: "Relay", instructions: "Answer.", model: "relay-model", memory: false }, "hello", { providers: [model] });
    expect(output.content).toBe("finished");
    expect(log.map((info) => info.attempt)).toEqual(attempts);
    expect(log.map((info) => (info as { resentAfterStatus?: unknown }).resentAfterStatus)).toEqual(statuses);
    expect(wire.sent()).toBe(steps.length);
  });

  it("502 twice in each of two runs, with a run budget of 2: each run has its own budget", async () => {
    const wire = scripted(502, 502, "ok", 502, 502, "ok");
    const log: ModelRetryInfo[] = [];
    const model = createRetryingModelProvider(
      chatCompletionsModel({ id: "relay-model", baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKey: "k", fetch: trackModelFetch(wire.fetch) }),
      { resendGatewayErrorStatus: true, resendGatewayErrorRunBudget: 2, baseDelayMs: 0, sleep: async () => {}, onRetry: (info) => { log.push(info); } } as ModelRetryOptions);
    for (const input of ["first", "second"]) {
      const output = await runAgent({ name: "Relay", instructions: "Answer.", model: "relay-model", memory: false }, input, { providers: [model] });
      expect(output.content).toBe("finished");
    }
    expect(log.map((info) => info.attempt)).toEqual([1, 2, 1, 2]);
  });

  it("a 502 past the run budget ends the run with the 502", async () => {
    const wire = scripted(502, 502, "ok");
    const model = createRetryingModelProvider(
      chatCompletionsModel({ id: "relay-model", baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKey: "k", fetch: trackModelFetch(wire.fetch) }),
      { resendGatewayErrorStatus: true, resendGatewayErrorRunBudget: 1, baseDelayMs: 0, sleep: async () => {} } as ModelRetryOptions);
    const failure = await runAgent({ name: "Relay", instructions: "Answer.", model: "relay-model", memory: false }, "hello", { providers: [model], modelRetry: false })
      .then(() => undefined, (error: unknown) => error);
    expect(modelErrorHttpStatus(failure)).toBe(502);
    expect(wire.sent()).toBe(2);
  });
});
