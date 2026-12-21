/**
 * MA-N6-b, lead ruling 213 (d) and (e): the units under the chat's turn pricing. How a route is billed
 * (`routeBilling`), the gateway's per-run tally of `x-agentcc-cost`, and `priceChatTurn` over both. The surfaces are
 * proven end to end in `cost-route-billing.test.ts` (line mode) and `tui/live-controller-cost-billing.test.ts`.
 *
 * Lead ruling 261 (1): every gateway request sends `x-agentcc-include-metadata: 1`, and a streamed call costs its final
 * chunk's `agentcc_metadata.cost`. The streams below mirror the Future AGI Gateway wire format: each chunk as
 * `data: <json>` and a blank line (`internal/streaming/sse.go:36-57`), the upstream chunks, its own final chunk
 * (`internal/server/handlers.go:1753-1787`, fields in `internal/models/response.go:67-81`) and `data: [DONE]`
 * (`handlers.go:1691`).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRetryingModelProvider, InMemoryTraceSink, OmegaRuntime, ProviderRegistry, readServerSentEventData, type ModelProvider } from "@omega/core";
import { declareRouteBilling, routeBilling } from "../providers/resolve-selection.js";
import {
  createGatewayChatProvider,
  GATEWAY_COST_HEADER,
  GATEWAY_INCLUDE_METADATA_HEADER,
  GATEWAY_NO_COST_REASON,
  GATEWAY_STREAM_METADATA_FIELD,
  gatewayCostRecordingFetch,
  gatewayTurnCost,
  parseGatewayCost,
  parseGatewayStreamCost,
  withGatewayRunBilling
} from "./gateway-billed-cost.js";
import { createChatReasoningEffortProvider } from "./reasoning-effort-provider.js";
import { addChatTurnCost, CHAT_NO_LIST_PRICE_REASON, CHAT_PLAN_BILLED_REASON, priceChatTurn, type ChatSessionCost } from "./turn-cost.js";

const MILLION_EACH = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
afterEach(() => { vi.unstubAllGlobals(); });

describe("routeBilling — how a route is billed when it is not billed per token", () => {
  it("the Codex endpoint is plan-billed by its endpoint id, whatever model it carries", () => {
    expect(routeBilling({ providerId: "openai", endpointId: "codex", modelId: "gpt-4o" })).toBe("plan");
    expect(routeBilling({ providerId: "openai", endpointId: "codex", modelId: "gpt-5.6-terra" })).toBe("plan");
    expect(routeBilling({ providerId: "openai", endpointId: "api", modelId: "gpt-4o" })).toBeUndefined();
    expect(routeBilling(undefined)).toBeUndefined();
  });

  it("a declaration belongs to the route object, not to its ids", () => {
    const declared = { providerId: "anthropic", endpointId: "api", modelId: "claude-opus-4-8" };
    declareRouteBilling(declared, "plan");
    expect(routeBilling(declared)).toBe("plan");
    expect(routeBilling({ ...declared })).toBeUndefined();
  });
});

describe("priceChatTurn — a plan route is unpriced, the gateway at its billed cost, any other route at list price", () => {
  it("prices by the route's billing before any list price", () => {
    const codex = { providerId: "openai", endpointId: "codex", modelId: "gpt-4o" };
    expect(priceChatTurn({ providerId: "gpt-4o", usage: MILLION_EACH, model: "gpt-4o", route: codex })).toEqual({ unpricedReason: CHAT_PLAN_BILLED_REASON });
    expect(priceChatTurn({ providerId: "gpt-4o", usage: MILLION_EACH, model: "gpt-4o", route: { ...codex, endpointId: "api" } })).toEqual({ usd: 12.5 });
    expect(priceChatTurn({ providerId: "claude-opus-4-8", usage: MILLION_EACH, route: { providerId: "anthropic", endpointId: "api", modelId: "claude-opus-4-8" } })).toEqual({ usd: 30 });
    expect(priceChatTurn({ providerId: "gpt-5.5", usage: MILLION_EACH, route: { ...codex, endpointId: "api", modelId: "gpt-5.5" } })).toEqual({ unpricedReason: CHAT_NO_LIST_PRICE_REASON });
    expect(priceChatTurn({ providerId: "gpt-4o", usage: undefined, route: codex })).toBeUndefined();
  });

  it("the gateway route never takes a list price by name, even when its provider id is a listed vendor id", () => {
    const route = { providerId: "gateway", endpointId: "chat-completions", modelId: "gemini-3.5-flash" };
    declareRouteBilling(route, "gateway");
    expect(priceChatTurn({ providerId: "vertex:gemini-3.5-flash", usage: MILLION_EACH, model: "gemini-3.5-flash", route }))
      .toEqual({ unpricedReason: GATEWAY_NO_COST_REASON });
  });

  it("adds a session's priced dollars and counts its unpriced turns, each reason once", () => {
    const session: ChatSessionCost = { inputTokens: 0, outputTokens: 0, usd: 0, priced: false };
    addChatTurnCost(session, { usd: 0.25 });
    addChatTurnCost(session, { unpricedReason: CHAT_PLAN_BILLED_REASON });
    addChatTurnCost(session, { unpricedReason: CHAT_PLAN_BILLED_REASON });
    addChatTurnCost(session, { unpricedReason: GATEWAY_NO_COST_REASON });
    addChatTurnCost(session, undefined);
    expect(session).toEqual({
      inputTokens: 0, outputTokens: 0, usd: 0.25, priced: true,
      unpricedTurns: 3, unpricedReasons: [CHAT_PLAN_BILLED_REASON, GATEWAY_NO_COST_REASON]
    });
  });
});

describe("the gateway's per-run tally of x-agentcc-cost", () => {
  it("reads the gateway's own format: a plain non-negative decimal, six places as it writes it", () => {
    expect(GATEWAY_COST_HEADER).toBe("x-agentcc-cost");
    expect(parseGatewayCost("0.000075")).toBe(0.000075);
    expect(parseGatewayCost(" 1.250000 ")).toBe(1.25);
    expect(parseGatewayCost(null)).toBeUndefined();
    for (const bad of ["", "-1", "1e-3", "NaN", "$0.10", "0.1.2", "Infinity"]) expect(parseGatewayCost(bad), bad).toBeUndefined();
  });

  it("sums a run's calls when every call carried the header; one call without it leaves the run unpriced", async () => {
    const replies: Record<string, string>[] = [{ [GATEWAY_COST_HEADER]: "0.001000" }, {}, { [GATEWAY_COST_HEADER]: "0.250000" }, { [GATEWAY_COST_HEADER]: "0.000500" }];
    let n = 0;
    const fetchStub = gatewayCostRecordingFetch((async () => new Response("{}", { headers: replies[n++]! })) as unknown as typeof fetch);
    const call = async (): Promise<void> => { await fetchStub("http://127.0.0.1:1/v1/chat/completions"); };
    const mixed = await withGatewayRunBilling(async () => { await call(); await call(); return { usage: { inputTokens: 2 } }; });
    expect(gatewayTurnCost(mixed.usage)).toEqual({ unpricedReason: GATEWAY_NO_COST_REASON });
    const billed = await withGatewayRunBilling(async () => { await call(); await call(); return { usage: { inputTokens: 2 } }; });
    expect(gatewayTurnCost(billed.usage)).toEqual({ usd: 0.2505 });
    // The gateway sets the header only for a call its cost plugin priced, so a header of 0.000000 is a real $0.00.
    const zero = gatewayCostRecordingFetch((async () => new Response("{}", { headers: { [GATEWAY_COST_HEADER]: "0.000000" } })) as unknown as typeof fetch);
    const priced0 = await withGatewayRunBilling(async () => { await zero("http://127.0.0.1:1/"); return { usage: { inputTokens: 1 } }; });
    expect(gatewayTurnCost(priced0.usage)).toEqual({ usd: 0 });
    // A usage object that is no run's own (a society turn's combined usage), or a run with no gateway call, has none.
    expect(gatewayTurnCost({ inputTokens: 1 })).toEqual({ unpricedReason: GATEWAY_NO_COST_REASON });
    const none = await withGatewayRunBilling(async () => ({ usage: { inputTokens: 1 } }));
    expect(gatewayTurnCost(none.usage)).toEqual({ unpricedReason: GATEWAY_NO_COST_REASON });
  });

  it("keeps a run's calls in that run: a nested run counts its own, and a call outside every run counts in none", async () => {
    const fetchStub = gatewayCostRecordingFetch((async () => new Response("{}", { headers: { [GATEWAY_COST_HEADER]: "0.100000" } })) as unknown as typeof fetch);
    await fetchStub("http://127.0.0.1:1/");
    let inner: { usage: object } | undefined;
    const outer = await withGatewayRunBilling(async () => {
      await fetchStub("http://127.0.0.1:1/");
      inner = await withGatewayRunBilling(async () => { await fetchStub("http://127.0.0.1:1/"); await fetchStub("http://127.0.0.1:1/"); return { usage: {} }; });
      return { usage: {} };
    });
    expect(gatewayTurnCost(outer.usage)).toEqual({ usd: 0.1 });
    expect(gatewayTurnCost(inner!.usage)).toEqual({ usd: 0.2 });
  });

  it("counts only answered calls: an error status is no billed call, and does not unprice a run whose answered calls were billed", async () => {
    const fetchStub = gatewayCostRecordingFetch((async () => new Response("{}", { status: 503 })) as unknown as typeof fetch);
    const failed = await withGatewayRunBilling(async () => { await fetchStub("http://127.0.0.1:1/"); return { usage: {} }; });
    expect(gatewayTurnCost(failed.usage)).toEqual({ unpricedReason: GATEWAY_NO_COST_REASON });
    // A 503 with no header, then the retry the gateway answered and billed: the run costs the billed call alone. Were
    // the 503 counted, it would be a call with no cost and leave the run unpriced.
    const replies = [new Response("{}", { status: 503 }), new Response("{}", { headers: { [GATEWAY_COST_HEADER]: "0.004500" } })];
    let n = 0;
    const retried = gatewayCostRecordingFetch((async () => replies[n++]!) as unknown as typeof fetch);
    const recovered = await withGatewayRunBilling(async () => {
      expect((await retried("http://127.0.0.1:1/")).status).toBe(503);
      expect((await retried("http://127.0.0.1:1/")).status).toBe(200);
      return { usage: {} };
    });
    expect(gatewayTurnCost(recovered.usage)).toEqual({ usd: 0.0045 });
  });
});

describe("createGatewayChatProvider — the --backend gateway provider declares its route, billed as the gateway", () => {
  it("keeps gatewayModel's id and transport, and its route survives the chat's effort wrapper and core's retry wrapper", () => {
    const provider = createGatewayChatProvider({ OMEGA_MODEL_BASE_URL: "http://127.0.0.1:1/v1", OMEGA_MODEL: "gemini-3.5-flash" } as NodeJS.ProcessEnv);
    expect(provider.id).toBe("gateway");
    expect(provider.route).toEqual({ providerId: "gateway", endpointId: "chat-completions", modelId: "gemini-3.5-flash" });
    expect(routeBilling(provider.route)).toBe("gateway");
    expect(provider.supports).toEqual(["text", "image"]);
    expect(provider.billing).toBe("paid");
    expect(typeof provider.stream).toBe("function");
    const effort = createChatReasoningEffortProvider(provider, { getEffort: () => "auto", getModel: () => "gemini-3.5-flash" });
    const retrying: ModelProvider = createRetryingModelProvider(effort, { maxRetries: 0 });
    expect(routeBilling(retrying.route)).toBe("gateway");
    const named = createGatewayChatProvider({ OMEGA_MODEL_BASE_URL: "http://127.0.0.1:1/v1", OMEGA_MODEL_PROVIDER_ID: "vertex:gemini-3.5-flash" } as NodeJS.ProcessEnv);
    expect(named.id).toBe("vertex:gemini-3.5-flash");
    expect(named.route?.modelId).toBe("omega-default");
    expect(priceChatTurn({ providerId: named.id, usage: MILLION_EACH, model: "gemini-3.5-flash", route: named.route }))
      .toEqual({ unpricedReason: GATEWAY_NO_COST_REASON });
  });

  it("does not turn an explicit first-byte limit into a generic native-body idle limit", async () => {
    const payload = JSON.stringify({
      id: "m",
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      model: "claude-test",
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 }
    });
    const delayedBody = new ReadableStream<Uint8Array>({
      start(controller) {
        setTimeout(() => {
          controller.enqueue(new TextEncoder().encode(payload));
          controller.close();
        }, 50);
      }
    });
    const fetchImpl = (async () => new Response(delayedBody, {
      headers: { "content-type": "application/json" }
    })) as typeof fetch;
    const provider = createGatewayChatProvider(
      { OMEGA_ANTHROPIC_NATIVE: "1", OMEGA_MODEL: "claude-test" } as NodeJS.ProcessEnv,
      undefined,
      { fetch: fetchImpl, firstByteTimeoutMs: 20 }
    );
    const output = await provider.generate({ messages: [{ role: "user", content: "hi" }] } as never);
    expect(output.content).toBe("ok");
  });

  it("retries transient gateway 503 responses in-place and bills only the answered call, while honoring OMEGA_MODEL_RETRY=off", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { message: "upstream unavailable" } }), {
          status: 503,
          headers: { "content-type": "application/json", "retry-after": "0" }
        });
      }
      return new Response(JSON.stringify({
        id: "g-retry", object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "recovered" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
      }), { headers: { "content-type": "application/json", [GATEWAY_COST_HEADER]: "0.000125" } });
    }) as unknown as typeof fetch);

    const retryingProvider = createGatewayChatProvider({
      OMEGA_MODEL_BASE_URL: "http://127.0.0.1:1/v1",
      OMEGA_MODEL: "gemini-3.5-flash"
    } as NodeJS.ProcessEnv);
    const out = await withGatewayRunBilling(() => retryingProvider.generate({
      agent: { id: "a", name: "A", instructions: "Answer.", model: retryingProvider.id, tools: [] },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"]
    }));
    expect(calls).toBe(2);
    expect(out.content).toBe("recovered");
    expect(gatewayTurnCost(out.usage!)).toEqual({ usd: 0.000125 });

    calls = 0;
    const noRetryProvider = createGatewayChatProvider({
      OMEGA_MODEL_BASE_URL: "http://127.0.0.1:1/v1",
      OMEGA_MODEL: "gemini-3.5-flash",
      OMEGA_MODEL_RETRY: "off"
    } as NodeJS.ProcessEnv);
    await expect(noRetryProvider.generate({
      agent: { id: "a", name: "A", instructions: "Answer.", model: noRetryProvider.id, tools: [] },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"]
    })).rejects.toThrow(/503/);
    expect(calls).toBe(1);
  });
});

describe("the gateway route in the trace", () => {
  it("model.responded names the gateway and the model sent to it, and the streamed reply's final-chunk cost is counted for the run", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", (async (input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { model: string; stream?: boolean };
      const asked = new Headers(init?.headers).get(GATEWAY_INCLUDE_METADATA_HEADER);
      seen.push(`${String(input)} ${body.model} stream=${String(body.stream === true)} ${GATEWAY_INCLUDE_METADATA_HEADER}=${String(asked)}`);
      const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 };
      if (body.stream === true) {
        // As the gateway streams: no cost header (its headers go out before the cost plugin runs); the cost is in the
        // final chunk, because the request asked for it.
        return sseResponse(gatewayStream(asked === "1" ? { cost: 0.000075, latency_ms: 12 } : undefined, usage));
      }
      return new Response(JSON.stringify({
        id: "g1", object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage
      }), { headers: { "content-type": "application/json", [GATEWAY_COST_HEADER]: "0.000075" } });
    }) as unknown as typeof fetch);
    const provider = createGatewayChatProvider({ OMEGA_MODEL_BASE_URL: "http://127.0.0.1:1/v1", OMEGA_MODEL: "gemini-3.5-flash" } as NodeJS.ProcessEnv);
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), trace });
    const output = await withGatewayRunBilling(() => runtime.run({ id: "a", name: "A", instructions: "Answer.", model: provider.id }, { input: "hi" }));
    expect(seen).toEqual([`http://127.0.0.1:1/v1/chat/completions gemini-3.5-flash stream=true ${GATEWAY_INCLUDE_METADATA_HEADER}=1`]);
    expect(trace.events.find((event) => event.kind === "model.responded")?.data).toMatchObject({ providerName: "gateway", responseModel: "gemini-3.5-flash" });
    expect(output.content).toBe("ok");
    expect(output.usage).toMatchObject({ inputTokens: 10, outputTokens: 2 });
    expect(gatewayTurnCost(output.usage!)).toEqual({ usd: 0.000075 });
    expect(priceChatTurn({ providerId: provider.id, usage: output.usage, route: provider.route })).toEqual({ usd: 0.000075 });
  });
});

/** Token counts the upstream reported, as the gateway passes them on and repeats in its final chunk. */
const STREAM_USAGE = { prompt_tokens: 100_000, completion_tokens: 2_000, total_tokens: 102_000, prompt_tokens_details: { cached_tokens: 70_000 } };

/**
 * The bytes the Future AGI Gateway streams for one answer, field for field in its `StreamChunk` order: the upstream chunks it
 * passes on (text, finish, usage), then its own final chunk, which carries `agentcc_metadata` only when the request
 * asked for it (`handlers.go:1772-1785`), then `data: [DONE]`.
 */
function gatewayStream(finalMetadata: { readonly cost: number; readonly latency_ms: number } | undefined, usage: object = STREAM_USAGE): string {
  const base = { id: "g1", object: "chat.completion.chunk", created: 1_761_300_000, model: "gemini-3.5-flash" };
  const chunks = [
    { ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { ...base, choices: [], usage },
    { ...base, choices: [], usage, ...(finalMetadata !== undefined ? { [GATEWAY_STREAM_METADATA_FIELD]: finalMetadata } : {}) },
  ];
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
}

/** A `text/event-stream` reply whose body arrives `pieceBytes` bytes at a time, so events straddle reads. */
function sseResponse(text: string, headers: Record<string, string> = {}, pieceBytes = 7): Response {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + pieceBytes));
      offset += pieceBytes;
    }
  });
  return new Response(body, { headers: { "content-type": "text/event-stream", ...headers } });
}

/** Reads a reply as core's Chat Completions stream does: event by event, stopping (and cancelling the body) at [DONE]. */
async function readAsCore(response: Response): Promise<string[]> {
  const events: string[] = [];
  for await (const data of readServerSentEventData(response.body!)) {
    events.push(data);
    if (data === "[DONE]") break;
  }
  return events;
}

/** One run of one call through the recording fetch; returns the run's turn cost and what the reader saw. */
async function streamedRun(reply: () => Response): Promise<{ readonly cost: ReturnType<typeof gatewayTurnCost>; readonly events: string[] }> {
  const fetchStub = gatewayCostRecordingFetch((async () => reply()) as unknown as typeof fetch);
  let events: string[] = [];
  const run = await withGatewayRunBilling(async () => {
    events = await readAsCore(await fetchStub("http://127.0.0.1:1/v1/chat/completions", { method: "POST", body: "{\"stream\":true}" }));
    return { usage: {} };
  });
  return { cost: gatewayTurnCost(run.usage), events };
}

describe("lead ruling 261 (1) — every gateway request asks for the stream's cost", () => {
  it("sends x-agentcc-include-metadata: 1 on streamed and other requests, inside a run or not, keeping the request's own headers", async () => {
    const sent: Headers[] = [];
    const fetchStub = gatewayCostRecordingFetch((async (_input: unknown, init?: RequestInit) => {
      sent.push(new Headers(init?.headers));
      return new Response("{}");
    }) as unknown as typeof fetch);
    // Built from parts, so no secret-shaped literal sits in the file; it only ever reaches the stub.
    const authorization = ["Bearer", ["fixture", "gateway", "key"].join("-")].join(" ");
    const headers = { "content-type": "application/json", authorization };
    await fetchStub("http://127.0.0.1:1/v1/chat/completions", { method: "POST", headers, body: "{\"stream\":true}" });
    await withGatewayRunBilling(async () => {
      await fetchStub("http://127.0.0.1:1/v1/chat/completions", { method: "POST", headers, body: "{}" });
      return { usage: {} };
    });
    await fetchStub(new Request("http://127.0.0.1:1/v1/chat/completions", { method: "POST", headers: { "x-request-header": "kept" } }));
    expect(GATEWAY_INCLUDE_METADATA_HEADER).toBe("x-agentcc-include-metadata");
    expect(sent.map((h) => h.get(GATEWAY_INCLUDE_METADATA_HEADER))).toEqual(["1", "1", "1"]);
    expect(sent.slice(0, 2).map((h) => [h.get("authorization"), h.get("content-type")]))
      .toEqual([[authorization, "application/json"], [authorization, "application/json"]]);
    expect(sent[2]!.get("x-request-header")).toBe("kept");
  });
});

describe("lead ruling 261 (1) — a streamed call costs its final chunk's agentcc_metadata.cost", () => {
  it("reads the gateway's own format: a JSON number of US dollars above 0; a 0 or anything else is no cost", () => {
    expect(GATEWAY_STREAM_METADATA_FIELD).toBe("agentcc_metadata");
    const final = (metadata: unknown): string => JSON.stringify({ id: "g1", object: "chat.completion.chunk", created: 1, model: "m", choices: [], [GATEWAY_STREAM_METADATA_FIELD]: metadata });
    expect(parseGatewayStreamCost(final({ cost: 0.0045, latency_ms: 12 }))).toBe(0.0045);
    expect(parseGatewayStreamCost(final({ cost: 0.000001, latency_ms: 12 }))).toBe(0.000001);
    expect(parseGatewayStreamCost(final({ cost: 2.5, latency_ms: 12 }))).toBe(2.5);
    for (const bad of [{ cost: 0, latency_ms: 12 }, { cost: -0.0045 }, { cost: "0.004500" }, { cost: null }, { latency_ms: 12 }, null, 0.0045]) {
      expect(parseGatewayStreamCost(final(bad)), JSON.stringify(bad)).toBeUndefined();
    }
    expect(parseGatewayStreamCost(JSON.stringify({ id: "g1", choices: [], usage: STREAM_USAGE }))).toBeUndefined();
    expect(parseGatewayStreamCost(`{"${GATEWAY_STREAM_METADATA_FIELD}":{"cost":0.0045`)).toBeUndefined();
  });

  it("prices the run at the final chunk's cost, and the reader gets every byte (read in 7-byte pieces, stopped at [DONE])", async () => {
    const text = gatewayStream({ cost: 0.0045, latency_ms: 12 });
    const { cost, events } = await streamedRun(() => sseResponse(text));
    expect(cost).toEqual({ usd: 0.0045 });
    expect(events.length).toBe(5);
    expect(events[4]).toBe("[DONE]");
    expect(JSON.parse(events[3]!)).toMatchObject({ choices: [], usage: STREAM_USAGE, [GATEWAY_STREAM_METADATA_FIELD]: { cost: 0.0045, latency_ms: 12 } });
    // The body passes through unchanged, in any piece size, CRLF line ends included.
    const whole = gatewayCostRecordingFetch((async () => sseResponse(text, {}, 1)) as unknown as typeof fetch);
    const passed = await withGatewayRunBilling(async () => ({ usage: {}, text: await (await whole("http://127.0.0.1:1/")).text() }));
    expect(passed.text).toBe(text);
    expect(gatewayTurnCost(passed.usage)).toEqual({ usd: 0.0045 });
    const crlf = await streamedRun(() => sseResponse(text.replace(/\n/g, "\r\n"), {}, 3));
    expect(crlf.cost).toEqual({ usd: 0.0045 });
  });

  it("takes the cost as the final chunk passes, not when the body ends: a body held open after [DONE] prices the run", async () => {
    // The body never ends on its own: after the last byte it waits until the reader cancels. A cost read only at the
    // end of the body would not be there when the reader stops at [DONE].
    const heldOpen = (): { readonly response: Response; readonly cancelled: () => boolean } => {
      const bytes = new TextEncoder().encode(gatewayStream({ cost: 0.0045, latency_ms: 12 }));
      let cancelled = false;
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) return new Promise<void>(() => undefined);
          sent = true;
          controller.enqueue(bytes);
          return undefined;
        },
        cancel() { cancelled = true; }
      });
      return { response: new Response(body, { headers: { "content-type": "text/event-stream" } }), cancelled: () => cancelled };
    };
    // A reader that stops at [DONE] and has not yet let go of the body.
    const first = heldOpen();
    const fetchStub = gatewayCostRecordingFetch((async () => first.response) as unknown as typeof fetch);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const run = await withGatewayRunBilling(async () => {
      reader = (await fetchStub("http://127.0.0.1:1/")).body!.getReader();
      const decoder = new TextDecoder();
      let text = "";
      while (!text.includes("data: [DONE]")) {
        const next = await reader.read();
        if (next.done) break;
        text += decoder.decode(next.value, { stream: true });
      }
      return { usage: {} };
    });
    expect(gatewayTurnCost(run.usage)).toEqual({ usd: 0.0045 });
    expect(first.cancelled()).toBe(false);
    await reader!.cancel();
    expect(first.cancelled()).toBe(true);
    // Core's reader, which cancels the body at [DONE].
    const second = heldOpen();
    const { cost, events } = await streamedRun(() => second.response);
    expect(events.at(-1)).toBe("[DONE]");
    expect(second.cancelled()).toBe(true);
    expect(cost).toEqual({ usd: 0.0045 });
  });

  it("a final chunk reporting cost 0 is unpriced, though the same chunk counts 102,000 tokens: the gateway sends 0 for a call it did not price", async () => {
    const { cost, events } = await streamedRun(() => sseResponse(gatewayStream({ cost: 0, latency_ms: 12 })));
    expect(JSON.parse(events[3]!)).toMatchObject({ usage: { prompt_tokens: 100_000, completion_tokens: 2_000 }, [GATEWAY_STREAM_METADATA_FIELD]: { cost: 0 } });
    expect(cost).toEqual({ unpricedReason: GATEWAY_NO_COST_REASON });
  });

  it("a stream whose final chunk has no agentcc_metadata (an older gateway, or the request header ignored) is unpriced", async () => {
    expect((await streamedRun(() => sseResponse(gatewayStream(undefined)))).cost).toEqual({ unpricedReason: GATEWAY_NO_COST_REASON });
  });

  it("only the final chunk counts: a cost on an earlier chunk, or after [DONE], is not the call's", async () => {
    const base = { id: "g1", object: "chat.completion.chunk", created: 1, model: "m" };
    const early = [
      { ...base, choices: [], [GATEWAY_STREAM_METADATA_FIELD]: { cost: 0.0045, latency_ms: 1 } },
      { ...base, choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
    ].map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
    expect((await streamedRun(() => sseResponse(early))).cost).toEqual({ unpricedReason: GATEWAY_NO_COST_REASON });
    const late = `${gatewayStream(undefined)}data: ${JSON.stringify({ ...base, choices: [], [GATEWAY_STREAM_METADATA_FIELD]: { cost: 0.0045, latency_ms: 1 } })}\n\n`;
    const fetchStub = gatewayCostRecordingFetch((async () => sseResponse(late)) as unknown as typeof fetch);
    const run = await withGatewayRunBilling(async () => ({ usage: {}, text: await (await fetchStub("http://127.0.0.1:1/")).text() }));
    expect(gatewayTurnCost(run.usage)).toEqual({ unpricedReason: GATEWAY_NO_COST_REASON });
  });

  it("a streamed reply that also carries x-agentcc-cost is counted once, at its final chunk's cost; the header alone does not price a stream", async () => {
    const both = await streamedRun(() => sseResponse(gatewayStream({ cost: 0.0045, latency_ms: 12 }), { [GATEWAY_COST_HEADER]: "0.009000" }));
    expect(both.cost).toEqual({ usd: 0.0045 });
    const headerOnly = await streamedRun(() => sseResponse(gatewayStream(undefined), { [GATEWAY_COST_HEADER]: "0.009000" }));
    expect(headerOnly.cost).toEqual({ unpricedReason: GATEWAY_NO_COST_REASON });
  });

  it("a stream cut before its final chunk is unpriced, and one call without a cost unprices the run", async () => {
    const fetchStub = gatewayCostRecordingFetch((async () => sseResponse(gatewayStream({ cost: 0.0045, latency_ms: 12 }))) as unknown as typeof fetch);
    const cut = await withGatewayRunBilling(async () => {
      const reader = (await fetchStub("http://127.0.0.1:1/")).body!.getReader();
      await reader.read();
      await reader.cancel();
      return { usage: {} };
    });
    expect(gatewayTurnCost(cut.usage)).toEqual({ unpricedReason: GATEWAY_NO_COST_REASON });
    const replies = [sseResponse(gatewayStream({ cost: 0.0045, latency_ms: 12 })), sseResponse(gatewayStream({ cost: 0, latency_ms: 12 }))];
    let n = 0;
    const mixedFetch = gatewayCostRecordingFetch((async () => replies[n++]!) as unknown as typeof fetch);
    const mixed = await withGatewayRunBilling(async () => {
      await readAsCore(await mixedFetch("http://127.0.0.1:1/"));
      await readAsCore(await mixedFetch("http://127.0.0.1:1/"));
      return { usage: {} };
    });
    expect(gatewayTurnCost(mixed.usage)).toEqual({ unpricedReason: GATEWAY_NO_COST_REASON });
  });

  it("sums a run's streamed and other calls, each counted once", async () => {
    const replies = [
      sseResponse(gatewayStream({ cost: 0.0045, latency_ms: 12 })),
      new Response("{}", { headers: { "content-type": "application/json", [GATEWAY_COST_HEADER]: "0.001500" } }),
    ];
    let n = 0;
    const fetchStub = gatewayCostRecordingFetch((async () => replies[n++]!) as unknown as typeof fetch);
    const run = await withGatewayRunBilling(async () => {
      await readAsCore(await fetchStub("http://127.0.0.1:1/"));
      await (await fetchStub("http://127.0.0.1:1/")).json();
      return { usage: {} };
    });
    expect(gatewayTurnCost(run.usage)).toEqual({ usd: 0.0045 + 0.0015 });
  });

  it("outside every run, a streamed reply comes back untouched", async () => {
    const reply = sseResponse(gatewayStream({ cost: 0.0045, latency_ms: 12 }));
    const fetchStub = gatewayCostRecordingFetch((async () => reply) as unknown as typeof fetch);
    expect(await fetchStub("http://127.0.0.1:1/")).toBe(reply);
  });
});

describe("createGatewayChatProvider OMEGA_ANTHROPIC_NATIVE", () => {
  it("OMEGA_ANTHROPIC_NATIVE=1 routes gateway chat over Anthropic /v1/messages with prompt caching and providerId", async () => {
    const { createGatewayChatProvider, resolveGatewayAnthropicBaseUrl, resolveGatewayAnthropicNative } = await import("./gateway-billed-cost.js");
    expect(resolveGatewayAnthropicNative({ OMEGA_ANTHROPIC_NATIVE: "1" })).toBe(true);
    expect(resolveGatewayAnthropicNative({ OMEGA_ANTHROPIC_NATIVE: "0" })).toBe(false);
    expect(resolveGatewayAnthropicBaseUrl({ OMEGA_MODEL_BASE_URL: "http://host.docker.internal:18990/v1" })).toBe("http://host.docker.internal:18990");
    expect(resolveGatewayAnthropicBaseUrl({ OMEGA_MODEL_BASE_URL: "http://127.0.0.1:18993/api/v1" })).toBe("http://127.0.0.1:18993/api");

    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};
    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = {};
      new Headers(init?.headers).forEach((value, key) => { capturedHeaders[key] = value; });
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(JSON.stringify({
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: "deepseek/deepseek-v4.1-flash-1214",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 8 }
      }), { status: 200, headers: { "content-type": "application/json" } });
    };

    const provider = createGatewayChatProvider({
      OMEGA_MODEL_BASE_URL: "http://127.0.0.1:18993/api/v1",
      OMEGA_MODEL_API_KEY: "tok-test",
      OMEGA_MODEL: "deepseek/deepseek-v4.1-flash-1214",
      OMEGA_MODEL_PROVIDER_ID: "tb41-gateway",
      OMEGA_ANTHROPIC_NATIVE: "1"
    }, undefined, { maxRetries: 0, fetch: mockFetch });

    expect(provider.id).toBe("tb41-gateway");
    const res = await provider.generate({
      agent: { id: "omega-chat", name: "Omega Chat", instructions: "Be helpful.", model: "tb41-gateway" },
      messages: [
        { role: "system", content: "Be helpful." },
        { role: "user", content: "Say ok" }
      ],
      tools: [{ name: "shell", description: "run", inputSchema: { type: "object", properties: {} } }],
      modalities: ["text"],
      reasoningEffort: "high",
      promptCache: { key: "sess-sticky-42" }
    });
    expect(res.content).toBe("ok");
    expect(capturedHeaders.session_id).toBe("sess-sticky-42");
    expect(capturedBody.metadata).toEqual({ user_id: "sess-sticky-42" });
    expect(capturedUrl).toBe("http://127.0.0.1:18993/api/v1/messages");
    expect(capturedBody.thinking).toEqual({ type: "adaptive" });
    expect(capturedBody.output_config).toEqual({ effort: "high" });
    expect(Array.isArray(capturedBody.system)).toBe(true);
    expect((capturedBody.system as Array<Record<string, unknown>>)[0]?.cache_control).toEqual({ type: "ephemeral" });
  });

  it("passes zero timeout settings through instead of restoring the provider's 300 s idle default", async () => {
    vi.useFakeTimers();
    try {
      const caller = new AbortController();
      let calls = 0;
      const mockFetch: typeof fetch = async (_input, init) => {
        calls += 1;
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
        });
      };
      const provider = createGatewayChatProvider({
        OMEGA_MODEL_BASE_URL: "http://127.0.0.1:18993/api/v1",
        OMEGA_MODEL_API_KEY: "tok-test",
        OMEGA_MODEL: "deepseek/deepseek-v4.1-flash-1214",
        OMEGA_ANTHROPIC_NATIVE: "1",
        OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS: "0",
        OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS: "0",
        OMEGA_MODEL_TOTAL_TIMEOUT_MS: "0",
      }, undefined, { maxRetries: 0, fetch: mockFetch });
      const pending = provider.generate({
        agent: { id: "omega-chat", name: "Omega Chat", instructions: "Be helpful.", model: provider.id },
        messages: [{ role: "user", content: "wait" }],
        tools: [],
        modalities: ["text"],
        signal: caller.signal,
      }).catch((error: unknown) => error);

      await vi.advanceTimersByTimeAsync(300_001);
      expect(calls).toBe(1);
      caller.abort(new Error("operator cancelled"));
      await expect(pending).resolves.toMatchObject({ message: "operator cancelled" });
    } finally {
      vi.useRealTimers();
    }
  });
});
