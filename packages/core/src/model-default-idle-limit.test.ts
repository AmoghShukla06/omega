// Lead ruling 127 (R1-core-models-b polish 3): the true default idle limit of each built-in model provider, with
// default options: no timeoutMs, no totalTimeoutMs and no fetch. A marked test stand-in installed as globalThis.fetch
// while the provider is built is what globalModelFetch() and defaultModelFetch() then use. It never answers and ends
// only on the call's signal, and fake timers stand in for the 300 s, so this file opens no socket (undici's own timers
// are never touched). The 310 s proof on a real local server is the gated test in model-http-fetch.test.ts.
import { describe, expect, it, vi } from "vitest";
import { createAzureOpenAIProvider } from "./azure-openai.js";
import { createBedrockProvider } from "./bedrock-provider.js";
import { createCohereChatProvider } from "./cohere-chat.js";
import { AnthropicMessagesProvider, ChatCompletionsCompatibleProvider, StructuredResponsesProvider, createProviderFromModel } from "./models.js";
import { createOllamaChatProvider } from "./ollama-chat.js";
import { SapAiCoreChatProvider } from "./sap-ai-core-chat.js";
import { defaultModelFetch } from "./model-http-fetch.js";
import { markTestFetch } from "./test-fetch-mark.js";
// Registers the native prefixes (`ollama:` among them) that models.ts alone does not.
import "./native-protocol-routes.js";
import type { ModelProvider, ModelRequest } from "./types.js";
import { createVertexAnthropicProvider } from "./vertex-anthropic-chat.js";
import { createVertexGeminiProvider } from "./vertex-auth.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import { createWatsonxChatProvider } from "./watsonx-chat.js";

/** Never contacted: the stand-in answers every request. */
const base = "http://127.0.0.1:9";
const request = (model: string): ModelRequest =>
  ({ agent: { id: "a", name: "a", instructions: "sys", model, tools: [] }, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] }) as ModelRequest;

const DEFAULT_IDLE_MESSAGE =
  "The operation was aborted due to timeout: the model call received nothing for 300000 ms (timeoutMs, the idle limit). To wait longer, pass a larger timeoutMs, or 0 to turn this limit off.";

/** A marked stand-in that never answers: it rejects with the signal's reason when the call's signal aborts. */
function silentStandIn(): { fetch: typeof fetch; calls: string[]; called: Promise<void> } {
  const calls: string[] = [];
  let markCalled!: () => void;
  const called = new Promise<void>((resolve) => (markCalled = resolve));
  const standIn = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    calls.push(String(input));
    markCalled();
    const signal = init?.signal ?? undefined;
    return new Promise<Response>((_resolve, reject) => {
      if (signal === undefined) return;
      if (signal.aborted) reject(signal.reason);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }) as typeof fetch);
  return { fetch: standIn, calls, called };
}

/** Builds the provider while `standIn` is globalThis.fetch, as a test that installs one does. */
function builtOn<T>(standIn: typeof fetch, build: () => T): T {
  const original = globalThis.fetch;
  globalThis.fetch = standIn;
  try {
    return build();
  } finally {
    globalThis.fetch = original;
  }
}

/** Starts `provider.generate` and reports whether it has settled, and how. */
function start(provider: ModelProvider, signal?: AbortSignal): { settled: () => boolean; outcome: Promise<Error | undefined> } {
  let done = false;
  const outcome = provider
    .generate({ ...request(provider.id), ...(signal !== undefined ? { signal } : {}) } as ModelRequest)
    .then(() => undefined, (error: unknown) => error as Error)
    .finally(() => (done = true));
  return { settled: () => done, outcome };
}

describe("with default options, each built-in provider's own idle limit", () => {
  const withDefaults: ReadonlyArray<readonly [string, () => ModelProvider]> = [
    ["chat completions", () => new ChatCompletionsCompatibleProvider({ id: "c:m", model: "m", baseUrl: `${base}/v1`, apiKey: "k" })],
    ["responses", () => new StructuredResponsesProvider({ id: "r:m", model: "m", baseUrl: `${base}/v1`, apiKey: "k" })],
    ["anthropic", () => new AnthropicMessagesProvider({ id: "a:m", model: "m", baseUrl: base, authMode: "apiKey", token: () => "k" })],
    ["ollama", () => createOllamaChatProvider({ model: "m", baseUrl: base })],
    ["cohere", () => createCohereChatProvider({ model: "m", apiKey: "k", baseUrl: base })],
    ["bedrock", () => createBedrockProvider({ model: "amazon.nova-lite-v1:0", apiKey: "k", region: "us-east-1", endpoint: base })],
    ["watsonx", () => createWatsonxChatProvider({ model: "m", token: () => "t", projectId: "p", baseUrl: base })],
    ["sap ai core", () => new SapAiCoreChatProvider({ model: "m", token: () => "t", apiUrl: base, deploymentId: "d1" })],
    ["vertex-anthropic", () => createVertexAnthropicProvider({ project: "p", location: "global", model: "m", tokenSource: async () => "t", baseUrl: `${base}/v1` })],
    ["azure openai", () => createAzureOpenAIProvider({ endpoint: base, deployment: "d", apiKey: "k" })],
    ["createVertexGeminiProvider", () => createVertexGeminiProvider({ project: "p", location: "global", model: "m", tokenSource: async () => "t" })],
    ["the openai: prefix", () => createProviderFromModel("openai:m", { apiKey: "k", env: {} })],
    ["the anthropic: prefix", () => createProviderFromModel("anthropic:m", { apiKey: "k", env: {} })],
    ["the groq: prefix", () => createProviderFromModel("groq:m", { apiKey: "k", env: {} })],
    ["the ollama: prefix", () => createProviderFromModel("ollama:m", { env: { OLLAMA_HOST: base } })]
  ];

  it.each(withDefaults)("%s: a call silent for 300,000 ms fails then, not 1 ms sooner, with the TimeoutError that names timeoutMs and how to raise it", async (_name, build) => {
    const silent = silentStandIn();
    const provider = builtOn(silent.fetch, build);
    // Turn off the 60 s first-byte guard so this test isolates the 300 s default idle limit.
    vi.stubEnv("OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS", "0");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const call = start(provider);
      await silent.called;
      await vi.advanceTimersByTimeAsync(299_999);
      expect(call.settled()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const error = await call.outcome;
      expect(error?.name).toBe("TimeoutError");
      expect(error?.message).toBe(DEFAULT_IDLE_MESSAGE);
      // One request: the default retry does not resend a timeout.
      expect(silent.calls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  // vertex: has no default; the harness's vertex-maas: builds a Chat Completions provider on defaultModelFetch() with
  // `timeoutMs: options.timeoutMs ?? 0` (agent-harness provider.ts), which is the second case here.
  it.each([
    ["vertex:", () => createVertexGeminiStreamingProvider({ project: "p", location: "global", model: "m", tokenSource: async () => "t" })],
    ["vertex-maas: (the provider the harness builds)", () => new ChatCompletionsCompatibleProvider({ id: "vertex-maas:p/m", model: "p/m", baseUrl: `${base}/v1`, token: () => "t", fetch: defaultModelFetch(), timeoutMs: 0 })]
  ] as ReadonlyArray<readonly [string, () => ModelProvider]>)("%s sets no idle limit of its own: a call silent for 900,001 ms is still waiting (its 15 minutes are the transport's headersTimeout and bodyTimeout; model-http-fetch.test.ts)", async (_name, build) => {
    const silent = silentStandIn();
    const provider = builtOn(silent.fetch, build);
    const caller = new AbortController();
    // Turn off the 60 s first-byte guard so this test isolates the unbounded idle limit.
    vi.stubEnv("OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS", "0");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const call = start(provider, caller.signal);
      await silent.called;
      await vi.advanceTimersByTimeAsync(900_001);
      expect(call.settled()).toBe(false);
      caller.abort(new Error("test over"));
      expect((await call.outcome)?.message).toBe("test over");
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });
});
