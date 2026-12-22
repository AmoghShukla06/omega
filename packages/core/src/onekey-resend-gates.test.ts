import { describe, expect, it, vi } from "vitest";
import { AnthropicMessagesProvider, StructuredResponsesProvider, type AgentSpec, type ModelRequest } from "./index.js";
import { nativeFormatFallbackFetch, promptCacheKeyFallbackFetch, strictToolsFallbackFetch } from "./structured-output-native-fallback.js";
import {
  captureOneKeyGatewayEvidence, oneKeyGatewayEvidenceOf, withOneKeyGatewayEvidence, type OneKeyGatewayEvidence
} from "./one-key-gateway-evidence.js";

// One-key strict replay gate for the request-again paths: a failed request whose gateway evidence is dispatched,
// unknown, final or coded (replay-forbidden) is not sent again; the original failure surfaces. A pre-dispatch
// generic failure (dispatched false, not final) keeps its one retry. Deterministic fixtures: injected fetch, no network.

type Kind = "dispatched" | "unknown" | "final" | "coded" | "pre-dispatch";
const FORBIDDEN: readonly Kind[] = ["dispatched", "unknown", "final", "coded"];

/** A failed response carrying the evidence the one-key transport would capture, built the way the transport builds it. */
function failed(kind: Kind, status: number, body: string): Response {
  const header = kind === "dispatched" ? { "x-agentcc-dispatched": "true" }
    : kind === "unknown" ? {} : { "x-agentcc-dispatched": "false" };
  const response = new Response(body, { status, headers: { "content-type": "application/json", ...header } });
  if (kind === "coded") {
    const evidence: OneKeyGatewayEvidence = Object.freeze(Object.defineProperty({ dispatched: false as const }, "replayForbidden", { value: true }));
    return withOneKeyGatewayEvidence(response, evidence);
  }
  captureOneKeyGatewayEvidence(response, kind === "final");
  return response;
}

const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "responses", sandbox: { mode: "none" } };
const completed = { id: "resp_1", object: "response", status: "completed", model: "m", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] };
const request = (extra: Record<string, unknown> = {}): ModelRequest =>
  ({ agent, messages: [{ role: "system", content: "x" }, { role: "user", content: "first" }, { role: "assistant", content: "a" }, { role: "user", content: "second" }], tools: [], modalities: ["text"], ...extra } as never);

function responses(model: string, baseUrl: string, refusal: (body: Record<string, unknown>) => Response | undefined) {
  const bodies: Record<string, unknown>[] = [];
  const provider = new StructuredResponsesProvider({
    id: "p", model, baseUrl, apiKey: "k",
    fetch: async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      return refusal(body) ?? Response.json(completed);
    }
  } as never);
  return { provider, bodies };
}

async function rejection(work: () => Promise<unknown>): Promise<unknown> {
  try { await work(); } catch (error) { return error; }
  return undefined;
}
async function drain(provider: StructuredResponsesProvider, input: ModelRequest): Promise<void> {
  for await (const _event of provider.stream(input)) { /* consume */ }
}

describe("Responses post(): prompt_cache_retention retry", () => {
  const retentionMessage = "Unsupported parameter: 'prompt_cache_retention' is not supported with this organization.";
  for (const kind of FORBIDDEN) {
    for (const mode of ["generate", "stream"] as const) {
      it(`${kind}/${mode}: a one-key 400 naming the field is sent exactly once and its failure surfaces`, async () => {
        const { provider, bodies } = responses("gpt-5.1", "https://api.openai.com/v1", (body) =>
          "prompt_cache_retention" in body ? failed(kind, 400, JSON.stringify({ error: { message: retentionMessage } })) : undefined);
        const error = await rejection(() => mode === "generate" ? provider.generate(request()) : drain(provider, request()));
        expect(bodies).toHaveLength(1);
        expect(bodies[0]).toHaveProperty("prompt_cache_retention");
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain("prompt_cache_retention");
        expect(oneKeyGatewayEvidenceOf(error)).toBeDefined();
      });
    }
  }
  it("pre-dispatch: a generic 400 is still sent once more without the field", async () => {
    const { provider, bodies } = responses("gpt-5.1", "https://api.openai.com/v1", (body) =>
      "prompt_cache_retention" in body ? failed("pre-dispatch", 400, JSON.stringify({ error: { message: retentionMessage } })) : undefined);
    await provider.generate(request());
    expect(bodies.map((body) => "prompt_cache_retention" in body)).toEqual([true, false]);
  });
});

describe("Responses post(): previous_response_id retry", () => {
  const chain = () => request({ responsesChain: { previousResponseId: "resp_x", newMessagesFrom: 3 } });
  const chainMessage = "Previous response with id 'resp_x' not found. param: previous_response_id";
  for (const kind of FORBIDDEN) {
    for (const status of [400, 404]) {
      it(`${kind}/${status}: a one-key failure naming the id is sent exactly once and its failure surfaces`, async () => {
        const { provider, bodies } = responses("m", "https://example.test/v1", (body) =>
          "previous_response_id" in body ? failed(kind, status, JSON.stringify({ error: { message: chainMessage } })) : undefined);
        const error = await rejection(() => provider.generate(chain()));
        expect(bodies).toHaveLength(1);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain("previous_response_id");
        expect(oneKeyGatewayEvidenceOf(error)).toBeDefined();
      });
    }
  }
  for (const status of [400, 404]) {
    it(`pre-dispatch/${status}: the whole history is still sent once more`, async () => {
      const { provider, bodies } = responses("m", "https://example.test/v1", (body) =>
        "previous_response_id" in body ? failed("pre-dispatch", status, JSON.stringify({ error: { message: chainMessage } })) : undefined);
      await provider.generate(chain());
      expect(bodies.map((body) => "previous_response_id" in body)).toEqual([true, false]);
    });
  }
});

describe("nativeFormatFallbackFetch: second fetch after a 400", () => {
  const body = JSON.stringify({ model: "m", text: { format: { type: "json_schema", name: "x", schema: { type: "object" } } } });
  // The broad matcher: a body holding only the bare word `schema` is enough to name the format.
  const bareSchema = JSON.stringify({ error: { code: "invalid_request", message: "The schema is not accepted." } });
  for (const kind of FORBIDDEN) {
    it(`${kind}: a one-key 400 whose body carries the bare word schema is sent exactly once and returned unchanged`, async () => {
      const original = failed(kind, 400, bareSchema);
      const fetchImpl = vi.fn<typeof fetch>(async () => original);
      const wrapped = nativeFormatFallbackFetch(fetchImpl, {}, "text");
      const answer = await wrapped("https://example.test/v1/responses", { method: "POST", body });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(answer).toBe(original);
      expect(answer.status).toBe(400);
      expect(await answer.text()).toBe(bareSchema);
      // Nothing was learned from a failure that was not resent: the next call still sends the format.
      const next = vi.fn<typeof fetch>(async () => Response.json(completed));
      expect(await nativeFormatFallbackFetch(next, {}, "text")("https://example.test/v1/responses", { method: "POST", body })).toBeDefined();
      expect(JSON.parse(String(next.mock.calls[0]?.[1]?.body))).toHaveProperty("text.format");
    });
  }
  for (const kind of FORBIDDEN) {
    it(`${kind}: a later call after the refused one still sends the format`, async () => {
      const fetchImpl = vi.fn<typeof fetch>(async () => failed(kind, 400, bareSchema));
      const wrapped = nativeFormatFallbackFetch(fetchImpl, {}, "text");
      await wrapped("https://example.test/v1/responses", { method: "POST", body });
      await wrapped("https://example.test/v1/responses", { method: "POST", body });
      expect(fetchImpl.mock.calls.map((call) => JSON.parse(String(call[1]?.body)).text !== undefined)).toEqual([true, true]);
    });
  }
  it("pre-dispatch: a generic 400 naming the format is still sent once more without it", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) =>
      "format" in (JSON.parse(String(init?.body)).text ?? {}) ? failed("pre-dispatch", 400, bareSchema) : Response.json(completed));
    const answer = await nativeFormatFallbackFetch(fetchImpl, {}, "text")("https://example.test/v1/responses", { method: "POST", body });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(answer.status).toBe(200);
    expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))).not.toHaveProperty("text.format");
  });
});

describe("strictToolsFallbackFetch: second fetch after a 400", () => {
  const body = JSON.stringify({ model: "m", tools: [{ name: "lookup", input_schema: { type: "object" }, strict: true }] });
  const namesStrict = JSON.stringify({ error: { type: "invalid_request_error", message: "tools.0.strict: not supported for this model" } });
  for (const kind of FORBIDDEN) {
    it(`${kind}: a one-key 400 naming strict is sent exactly once and returned unchanged`, async () => {
      const original = failed(kind, 400, namesStrict);
      const fetchImpl = vi.fn<typeof fetch>(async () => original);
      const answer = await strictToolsFallbackFetch(fetchImpl, {})("https://example.test/v1/messages", { method: "POST", body });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(answer).toBe(original);
      expect(await answer.text()).toBe(namesStrict);
    });
    it(`${kind}: a later call still sends strict`, async () => {
      const fetchImpl = vi.fn<typeof fetch>(async () => failed(kind, 400, namesStrict));
      const wrapped = strictToolsFallbackFetch(fetchImpl, {});
      await wrapped("https://example.test/v1/messages", { method: "POST", body });
      await wrapped("https://example.test/v1/messages", { method: "POST", body });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(fetchImpl.mock.calls.every((call) => String(call[1]?.body).includes("\"strict\":true"))).toBe(true);
    });
  }
  it("pre-dispatch: a generic 400 naming strict is still sent once more without it", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) =>
      String(init?.body).includes("strict") ? failed("pre-dispatch", 400, namesStrict) : Response.json(completed));
    const answer = await strictToolsFallbackFetch(fetchImpl, {})("https://example.test/v1/messages", { method: "POST", body });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(answer.status).toBe(200);
    expect(String(fetchImpl.mock.calls[1]?.[1]?.body)).not.toContain("strict");
  });
});

describe("Anthropic send(): 401 retry after onUnauthorized", () => {
  const message = { id: "msg_1", model: "m", role: "assistant", content: [{ type: "text", text: "done" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } };
  function build(kind: Kind) {
    let token = "stale";
    const onUnauthorized = vi.fn(() => { token = "fresh"; });
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) =>
      (init?.headers as Record<string, string>).authorization === "Bearer stale" ? failed(kind, 401, "{\"error\":{\"message\":\"unauthorized\"}}") : Response.json(message));
    const provider = new AnthropicMessagesProvider({ id: "anthropic", model: "claude-test", authMode: "oauth", token: () => token, onUnauthorized, fetch: fetchImpl } as never);
    return { provider, fetchImpl, onUnauthorized };
  }
  for (const kind of FORBIDDEN) {
    it(`${kind}: a one-key 401 is sent exactly once, no token rotation, original failure surfaces`, async () => {
      const { provider, fetchImpl, onUnauthorized } = build(kind);
      const error = await rejection(() => provider.generate(request()));
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(onUnauthorized).not.toHaveBeenCalled();
      expect(error).toBeInstanceOf(Error);
      expect(oneKeyGatewayEvidenceOf(error)).toBeDefined();
    });
  }
  it("pre-dispatch: a generic 401 still rotates the token and is sent once more", async () => {
    const { provider, fetchImpl, onUnauthorized } = build("pre-dispatch");
    await provider.generate(request());
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});


describe("promptCacheKeyFallbackFetch: second fetch after a 400 naming prompt_cache_key", () => {
  const namesPromptCacheKey = JSON.stringify({
    error: { message: "Unknown name \"prompt_cache_key\": Cannot find field." }
  });
  const body = JSON.stringify({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    prompt_cache_key: "omega-sess-test"
  });
  for (const kind of FORBIDDEN) {
    it(`${kind}: a one-key 400 naming prompt_cache_key is sent once and never retried without it`, async () => {
      const fetchImpl = vi.fn<typeof fetch>(async () => failed(kind, 400, namesPromptCacheKey));
      const wrapped = promptCacheKeyFallbackFetch(fetchImpl);
      await wrapped("https://gateway.example.test/v1/chat/completions", { method: "POST", body });
      await wrapped("https://gateway.example.test/v1/chat/completions", { method: "POST", body });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(fetchImpl.mock.calls.every((call) => String(call[1]?.body).includes("prompt_cache_key"))).toBe(true);
    });
  }
  it("pre-dispatch: a generic 400 naming prompt_cache_key retries once without it and latches off", async () => {
    const onUnsupported = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) =>
      String(init?.body).includes("prompt_cache_key")
        ? failed("pre-dispatch", 400, namesPromptCacheKey)
        : Response.json({ choices: [{ message: { content: "ok" } }] }));
    const wrapped = promptCacheKeyFallbackFetch(fetchImpl, onUnsupported);
    const first = await wrapped("https://proxy.example.test/v1/chat/completions", { method: "POST", body });
    const second = await wrapped("https://proxy.example.test/v1/chat/completions", { method: "POST", body });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(onUnsupported).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls.map((call) => String(call[1]?.body).includes("prompt_cache_key"))).toEqual([
      true,
      false,
      false
    ]);
  });
});
