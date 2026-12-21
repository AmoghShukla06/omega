import { describe, expect, it } from "vitest";
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  StructuredResponsesProvider,
  createProviderFromModel
} from "./models.js";
import { createVertexGeminiProvider } from "./vertex-auth.js";
import type { JsonObject, ModelProvider, ModelRequest } from "./types.js";

// Keep BASE collectable: assertions, not a missing type/export, expose the gap.
type Breakpoint = "system" | "tools" | "lastMessage";
type Cache = { readonly breakpoints?: readonly Breakpoint[]; readonly key?: string };
type CacheRequest = ModelRequest & { readonly promptCache?: Cache };
type Wire = "anthropic" | "chat" | "responses";
const ephemeral = { type: "ephemeral" };
const tools = ["first", "last"].map((name) => ({
  name, description: `Use ${name}.`, inputSchema: { type: "object" }
}));

function request(promptCache?: Cache): CacheRequest {
  return {
    agent: { id: "cache", name: "Cache", instructions: "Rules.", model: "test" },
    messages: [
      { role: "system", content: "Rules." },
      { role: "user", content: "Earlier." },
      { role: "assistant", content: "Reply." },
      { role: "user", content: "Latest." }
    ],
    tools,
    modalities: ["text"],
    ...(promptCache !== undefined ? { promptCache } : {})
  };
}

function fixture(wire: Wire, promptCaching = false) {
  const bytes: string[] = [];
  const bodies: JsonObject[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const serialized = String(init?.body);
    const body = JSON.parse(serialized) as JsonObject;
    bytes.push(serialized);
    bodies.push(body);
    if (body.stream === true) {
      const events = wire === "anthropic" ? [
        { type: "message_start", message: { id: "fixture", content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
        { type: "message_stop" }
      ] : wire === "responses" ? [
        { type: "response.completed", response: { status: "completed", output: [] } }
      ] : [
        { choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] }
      ];
      const text = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")
        + (wire === "chat" ? "data: [DONE]\n\n" : "");
      return new Response(text, { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json(wire === "anthropic"
      ? { id: "fixture", content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }
      : wire === "chat" ? { choices: [{ message: { content: "done" } }] } : { output: [] });
  };
  const options = { id: "test", model: "test", baseUrl: "https://model.invalid", fetch: fetchImpl };
  const provider: ModelProvider = wire === "anthropic"
    ? new AnthropicMessagesProvider({ ...options, authMode: "apiKey", token: () => "fixture", promptCaching })
    : wire === "chat" ? new ChatCompletionsCompatibleProvider(options) : new StructuredResponsesProvider(options);
  return { provider, bytes, bodies };
}

async function invoke(provider: ModelProvider, input: ModelRequest, stream: boolean): Promise<void> {
  if (stream) {
    if (provider.stream === undefined) throw new Error("Expected streaming support");
    for await (const _event of provider.stream(input)) { /* drain */ }
  } else {
    await provider.generate(input);
  }
}

// The provider default (no request breakpoint list) sends every plain-text message as one text block while caching,
// so a message keeps one shape across turns; an explicit request list marks only the last message.
const DEFAULT: readonly Breakpoint[] & { readonly providerDefault: true } = Object.assign(["system", "tools", "lastMessage"] as Breakpoint[], { providerDefault: true as const });
function anthropicBody(stream: boolean, breakpoints: readonly Breakpoint[] = [], userId?: string): JsonObject {
  const blocks = Object.hasOwn(breakpoints, "providerDefault");
  const text = (value: string) => (blocks ? [{ type: "text", text: value }] : value);
  return {
    model: "test",
    max_tokens: 4096,
    messages: [
      { role: "user", content: text("Earlier.") },
      { role: "assistant", content: text("Reply.") },
      { role: "user", content: breakpoints.includes("lastMessage")
        ? [{ type: "text", text: "Latest.", cache_control: ephemeral }] : "Latest." }
    ],
    system: [{ type: "text", text: "Rules.", ...(breakpoints.includes("system") ? { cache_control: ephemeral } : {}) }],
    tools: tools.map((tool, index) => ({
      name: tool.name, description: tool.description, input_schema: tool.inputSchema,
      ...(breakpoints.includes("tools") && index === tools.length - 1 ? { cache_control: ephemeral } : {})
    })),
    ...(userId !== undefined ? { metadata: { user_id: userId } } : {}),
    ...(stream ? { stream: true } : {})
  };
}

function openAiBody(wire: "chat" | "responses", stream: boolean): JsonObject {
  return wire === "chat" ? {
    model: "test",
    messages: request().messages.map((message) => ({ role: message.role, content: message.content as string })),
    tools: tools.map((tool) => ({ type: "function", function: {
      name: tool.name, description: tool.description, parameters: tool.inputSchema
    } })),
    ...(stream ? { stream: true, stream_options: { include_usage: true } } : {})
  } : {
    model: "test",
    instructions: "Rules.",
    input: request().messages.slice(1).map((message) => ({ role: message.role, content: message.content as string })),
    tools: tools.map((tool) => ({
      type: "function", name: tool.name, description: tool.description, parameters: tool.inputSchema, strict: false
    })),
    ...(stream ? { stream: true } : {})
  };
}

for (const stream of [false, true]) {
  for (const wire of ["anthropic", "chat", "responses"] as const) {
    it(`PCRT-02 ${wire} ${stream ? "stream" : "generate"} ignores Object.prototype promptCache`, async () => {
      const previous = Object.getOwnPropertyDescriptor(Object.prototype, "promptCache");
      try {
        Object.defineProperty(Object.prototype, "promptCache", {
          value: { key: "inherited-route", breakpoints: [] }, configurable: true
        });
        const { provider, bytes } = fixture(wire, true);
        await invoke(provider, request(), stream);
        expect(bytes).toEqual([JSON.stringify(wire === "anthropic"
          ? anthropicBody(stream, DEFAULT) : openAiBody(wire, stream))]);
      } finally {
        if (previous === undefined) Reflect.deleteProperty(Object.prototype, "promptCache");
        else Object.defineProperty(Object.prototype, "promptCache", previous);
      }
    });
  }

  describe(`Anthropic ${stream ? "stream" : "generate"} promptCache`, () => {
    for (const breakpoint of ["system", "tools", "lastMessage"] as const) {
      for (const providerDefault of [false, true]) {
        it(`places only ${breakpoint} with provider default ${providerDefault}`, async () => {
          const { provider, bodies } = fixture("anthropic", providerDefault);
          await invoke(provider, request({ breakpoints: [breakpoint] }), stream);
          expect(bodies).toEqual([anthropicBody(stream, [breakpoint])]);
        });
      }
    }

    it("empty breakpoints disable the provider default", async () => {
      const { provider, bytes } = fixture("anthropic", true);
      await invoke(provider, request({ breakpoints: [] }), stream);
      expect(bytes).toEqual([JSON.stringify(anthropicBody(stream))]);
    });

    it("PCRT-02 non-enumerable own empty breakpoints disable provider caching", async () => {
      const { provider, bytes } = fixture("anthropic", true);
      const input = request();
      Object.defineProperty(input, "promptCache", { value: { breakpoints: [] } });
      await invoke(provider, input, stream);
      expect(bytes).toEqual([JSON.stringify(anthropicBody(stream))]);
      expect(bytes[0]).not.toContain("cache_control");
      expect(Object.getOwnPropertyDescriptor(input, "promptCache")?.enumerable).toBe(false);
    });

    it("combines all three breakpoints without duplicate markers", async () => {
      const { provider, bodies } = fixture("anthropic");
      const breakpoints = ["system", "tools", "lastMessage", "system"] as const;
      const input = request({ breakpoints });
      const before = JSON.stringify(input);
      await invoke(provider, input, stream);
      expect(bodies).toEqual([anthropicBody(stream, breakpoints)]);
      expect(JSON.stringify(input)).toBe(before);
    });

    for (const providerDefault of [false, true]) {
      it(`omission preserves exact baseline bytes with default ${providerDefault}`, async () => {
        const { provider, bytes } = fixture("anthropic", providerDefault);
        await invoke(provider, request(), stream);
        expect(bytes).toEqual([JSON.stringify(anthropicBody(stream, providerDefault ? DEFAULT : []))]);
      });
    }

    it("a key without breakpoints retains the provider default", async () => {
      const { provider, bytes } = fixture("anthropic", true);
      await invoke(provider, request({ key: "route-only" }), stream);
      expect(bytes).toEqual([JSON.stringify(anthropicBody(stream, DEFAULT, "route-only"))]);
    });

    it("ignores inherited request cache options", async () => {
      const { provider, bytes } = fixture("anthropic", true);
      const input = Object.assign(Object.create({ promptCache: { breakpoints: [] } }) as CacheRequest, request());
      await invoke(provider, input, stream);
      expect(bytes).toEqual([JSON.stringify(anthropicBody(stream, DEFAULT))]);
    });

    it("ignores inherited breakpoint fields", async () => {
      const { provider, bytes } = fixture("anthropic", true);
      const cache = Object.assign(Object.create({ breakpoints: [] }) as Cache, { key: "route-only" });
      await invoke(provider, request(cache), stream);
      expect(bytes).toEqual([JSON.stringify(anthropicBody(stream, DEFAULT, "route-only"))]);
    });

    it("marks only the final multimodal block without mutating the request", async () => {
      const { provider, bodies } = fixture("anthropic", true);
      const input = request({ breakpoints: ["lastMessage"] });
      input.messages[3] = { role: "user", content: [
        { type: "text", text: "Look." },
        { type: "image", url: "https://image.invalid/fixture.png" }
      ] };
      const before = JSON.stringify(input);
      const expected = anthropicBody(stream);
      (expected.messages as JsonObject[])[2] = { role: "user", content: [
        { type: "text", text: "Look." },
        { type: "image", source: { type: "url", url: "https://image.invalid/fixture.png" }, cache_control: ephemeral }
      ] };
      await invoke(provider, input, stream);
      expect(bodies).toEqual([expected]);
      expect(JSON.stringify(input)).toBe(before);
    });

    it("marks a final tool result on its outer content block", async () => {
      const { provider, bodies } = fixture("anthropic", true);
      const input = request({ breakpoints: ["lastMessage"] });
      input.messages[2] = { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "last", arguments: {} }] };
      input.messages[3] = { role: "tool", toolCallId: "call-1", name: "last", content: "Found." };
      const before = JSON.stringify(input);
      const expected = anthropicBody(stream);
      (expected.messages as JsonObject[])[1] = { role: "assistant", content: [
        { type: "tool_use", id: "call-1", name: "last", input: {} }
      ] };
      (expected.messages as JsonObject[])[2] = { role: "user", content: [
        { type: "tool_result", tool_use_id: "call-1", content: "Found.", cache_control: ephemeral }
      ] };
      await invoke(provider, input, stream);
      expect(bodies).toEqual([expected]);
      expect(JSON.stringify(input)).toBe(before);
    });

    it("missing targets do not manufacture system tools or messages", async () => {
      const { provider, bodies } = fixture("anthropic", true);
      const input = { ...request({ breakpoints: ["system", "tools", "lastMessage"] }), messages: [], tools: [] };
      await invoke(provider, input, stream);
      expect(bodies).toEqual([{ model: "test", max_tokens: 4096, messages: [], ...(stream ? { stream: true } : {}) }]);
    });

    it("request overrides do not leak into the next request", async () => {
      const { provider, bytes } = fixture("anthropic", true);
      await invoke(provider, request({ breakpoints: [] }), stream);
      await invoke(provider, request(), stream);
      expect(bytes).toEqual([
        JSON.stringify(anthropicBody(stream)), JSON.stringify(anthropicBody(stream, DEFAULT))
      ]);
    });
  });

  for (const wire of ["chat", "responses"] as const) {
    describe(`${wire} ${stream ? "stream" : "generate"} promptCache`, () => {
      it("passes the request key as prompt_cache_key", async () => {
        const { provider, bodies } = fixture(wire);
        await invoke(provider, request({ key: "cache:tenant-42/turn-7" }), stream);
        expect(bodies).toEqual([{ ...openAiBody(wire, stream), prompt_cache_key: "cache:tenant-42/turn-7" }]);
      });

      it("PCRT-02 non-enumerable own key reaches the provider body", async () => {
        const { provider, bodies } = fixture(wire);
        const input = request();
        Object.defineProperty(input, "promptCache", { value: { key: "own-route" } });
        await invoke(provider, input, stream);
        expect(bodies).toEqual([{ ...openAiBody(wire, stream), prompt_cache_key: "own-route" }]);
        expect(Object.getOwnPropertyDescriptor(input, "promptCache")?.enumerable).toBe(false);
      });

      it("omission preserves exact baseline bytes", async () => {
        const { provider, bytes } = fixture(wire);
        await invoke(provider, request(), stream);
        expect(bytes).toEqual([JSON.stringify(openAiBody(wire, stream))]);
      });

      it("ignores inherited request cache options", async () => {
        const { provider, bytes } = fixture(wire);
        const input = Object.assign(Object.create({ promptCache: { key: "inherited" } }) as CacheRequest, request());
        await invoke(provider, input, stream);
        expect(bytes).toEqual([JSON.stringify(openAiBody(wire, stream))]);
      });

      it("ignores an inherited key", async () => {
        const { provider, bytes } = fixture(wire);
        await invoke(provider, request(Object.create({ key: "inherited" }) as Cache), stream);
        expect(bytes).toEqual([JSON.stringify(openAiBody(wire, stream))]);
      });

      it("omits non-string keys from untyped callers", async () => {
        const { provider, bytes } = fixture(wire);
        for (const key of [null, 7, false, {}]) {
          await invoke(provider, request({ key } as unknown as Cache), stream);
        }
        expect(bytes).toEqual(Array.from({ length: 4 }, () => JSON.stringify(openAiBody(wire, stream))));
      });

      it("passes an empty string key without treating it as absent", async () => {
        const { provider, bodies } = fixture(wire);
        await invoke(provider, request({ key: "" }), stream);
        expect(bodies).toEqual([{ ...openAiBody(wire, stream), prompt_cache_key: "" }]);
      });

      it("breakpoints without a key leave the body unchanged", async () => {
        const { provider, bytes } = fixture(wire);
        await invoke(provider, request({ breakpoints: ["lastMessage"] }), stream);
        expect(bytes).toEqual([JSON.stringify(openAiBody(wire, stream))]);
      });

      it("a request key does not leak into the next request", async () => {
        const { provider, bodies } = fixture(wire);
        await invoke(provider, request({ key: "first-only" }), stream);
        await invoke(provider, request(), stream);
        expect(bodies).toEqual([
          { ...openAiBody(wire, stream), prompt_cache_key: "first-only" }, openAiBody(wire, stream)
        ]);
      });
    });
  }
}


describe("Chat Completions prompt_cache_key compatibility (Google Gemini & strict endpoints)", () => {
  for (const stream of [false, true]) {
    for (const [label, baseUrl] of [
      ["Google Gemini OpenAI endpoint", "https://generativelanguage.googleapis.com/v1beta/openai"],
      ["Google Gemini OpenAI endpoint (trailing slash)", "https://generativelanguage.googleapis.com/v1beta/openai/"],
      ["Vertex global OpenAPI endpoint", "https://aiplatform.googleapis.com/v1/projects/p/locations/global/endpoints/openapi"],
      ["Vertex regional OpenAPI endpoint", "https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/endpoints/openapi"]
    ] as const) {
      it(`omits prompt_cache_key on ${label} (${stream ? "stream" : "generate"})`, async () => {
        const bodies: JsonObject[] = [];
        const fetchImpl: typeof fetch = async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as JsonObject;
          bodies.push(body);
          if (body.stream === true) {
            return new Response(
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
              { headers: { "content-type": "text/event-stream" } }
            );
          }
          return Response.json({ choices: [{ message: { content: "done" } }] });
        };
        const provider = new ChatCompletionsCompatibleProvider({
          id: "test-gemini",
          model: "gemini-3.5-flash-lite",
          baseUrl,
          apiKey: "test-key",
          fetch: fetchImpl
        });
        await invoke(provider, request({ key: "omega-sess-gemini-1" }), stream);
        expect(bodies).toHaveLength(1);
        expect("prompt_cache_key" in bodies[0]!).toBe(false);
      });
    }

    it(`omits prompt_cache_key for google: and gemini: via createProviderFromModel (${stream ? "stream" : "generate"})`, async () => {
      for (const spec of ["google:gemini-3.5-flash-lite", "gemini:gemini-2.5-flash"]) {
        const bodies: JsonObject[] = [];
        const fetchImpl: typeof fetch = async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as JsonObject;
          bodies.push(body);
          if (body.stream === true) {
            return new Response(
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
              { headers: { "content-type": "text/event-stream" } }
            );
          }
          return Response.json({ choices: [{ message: { content: "ok" } }] });
        };
        const provider = createProviderFromModel(spec, {
          env: { GEMINI_API_KEY: "AIza_test" },
          fetch: fetchImpl,
          retry: false
        });
        await invoke(provider, request({ key: "omega-sess-spec" }), stream);
        expect(bodies).toHaveLength(1);
        expect("prompt_cache_key" in bodies[0]!).toBe(false);
      }
    });

    for (const [label, baseUrl] of [
      ["subdomain spoof on generativelanguage", "https://evil.generativelanguage.googleapis.com/v1"],
      ["suffix without hyphen on aiplatform", "https://notaiplatform.googleapis.com/v1"],
      ["registrable suffix bypass", "https://aiplatform.googleapis.com.attacker.invalid/v1"]
    ] as const) {
      it(`keeps prompt_cache_key on non-Google host (${label}, ${stream ? "stream" : "generate"})`, async () => {
        const bodies: JsonObject[] = [];
        const provider = new ChatCompletionsCompatibleProvider({
          id: "test-host-check",
          model: "custom-model",
          baseUrl,
          apiKey: "test-key",
          fetch: async (_url, init) => {
            const body = JSON.parse(String(init?.body)) as JsonObject;
            bodies.push(body);
            if (body.stream === true) {
              return new Response(
                `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
                { headers: { "content-type": "text/event-stream" } }
              );
            }
            return Response.json({ choices: [{ message: { content: "ok" } }] });
          }
        });
        await invoke(provider, request({ key: "omega-sess-keep" }), stream);
        expect(bodies).toHaveLength(1);
        expect(bodies[0]?.prompt_cache_key).toBe("omega-sess-keep");
      });
    }

    it(`preserves prompt_cache_key on OpenRouter and OpenAI (${stream ? "stream" : "generate"})`, async () => {
      const openRouterBodies: JsonObject[] = [];
      const openRouter = createProviderFromModel("openrouter:google/gemini-2.5-flash", {
        env: { OPENROUTER_API_KEY: "sk-or-test" },
        retry: false,
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as JsonObject;
          openRouterBodies.push(body);
          if (body.stream === true) {
            return new Response(
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
              { headers: { "content-type": "text/event-stream" } }
            );
          }
          return Response.json({ choices: [{ message: { content: "ok" } }] });
        }
      });
      await invoke(openRouter, request({ key: "omega-sess-or" }), stream);
      expect(openRouterBodies).toHaveLength(1);
      expect(openRouterBodies[0]?.prompt_cache_key).toBe("omega-sess-or");

      const openAiBodies: JsonObject[] = [];
      const openAi = createProviderFromModel("openai:gpt-5.1", {
        env: { OPENAI_API_KEY: "sk-test" },
        retry: false,
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as JsonObject;
          openAiBodies.push(body);
          if (body.stream === true) {
            return new Response(
              `data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output: [] } })}\n\n`,
              { headers: { "content-type": "text/event-stream" } }
            );
          }
          return Response.json({ output: [] });
        }
      });
      await invoke(openAi, request({ key: "omega-sess-oai" }), stream);
      expect(openAiBodies).toHaveLength(1);
      expect(openAiBodies[0]?.prompt_cache_key).toBe("omega-sess-oai");
    });

    it(`recovers once and latches off prompt_cache_key when a strict third-party endpoint rejects it with 400 (${stream ? "stream" : "generate"})`, async () => {
      const bodies: JsonObject[] = [];
      const provider = new ChatCompletionsCompatibleProvider({
        id: "strict-proxy",
        model: "custom-gemini-proxy",
        baseUrl: "https://proxy.example.invalid/v1",
        apiKey: "test-key",
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as JsonObject;
          bodies.push(body);
          if ("prompt_cache_key" in body) {
            return Response.json(
              { error: { message: `Unknown name "prompt_cache_key": Cannot find field.`, status: "INVALID_ARGUMENT" } },
              { status: 400 }
            );
          }
          if (body.stream === true) {
            return new Response(
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
              { headers: { "content-type": "text/event-stream" } }
            );
          }
          return Response.json({ choices: [{ message: { content: "ok" } }] });
        }
      });

      await invoke(provider, request({ key: "omega-sess-proxy" }), stream);
      await invoke(provider, request({ key: "omega-sess-proxy" }), stream);
      expect(bodies.map((b) => "prompt_cache_key" in b)).toEqual([true, false, false]);
    });
  }

  it("omits prompt_cache_key on createVertexGeminiProvider", async () => {
    const bodies: JsonObject[] = [];
    const provider = createVertexGeminiProvider({
      model: "gemini-3.5-flash",
      project: "proj-1",
      location: "global",
      tokenSource: async () => "vertex-token",
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as JsonObject);
        return Response.json({ choices: [{ message: { content: "ok" } }] });
      }
    });
    await provider.generate(request({ key: "omega-sess-vertex" }));
    expect(bodies).toHaveLength(1);
    expect("prompt_cache_key" in bodies[0]!).toBe(false);
  });

  it("does not retry a 400 error unrelated to prompt_cache_key", async () => {
    const bodies: JsonObject[] = [];
    const provider = new ChatCompletionsCompatibleProvider({
      id: "other-400",
      model: "test",
      baseUrl: "https://proxy.example.invalid/v1",
      apiKey: "test-key",
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as JsonObject);
        return Response.json({ error: { message: "Invalid temperature parameter" } }, { status: 400 });
      }
    });
    await expect(provider.generate(request({ key: "omega-sess-other" }))).rejects.toThrow("Invalid temperature parameter");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.prompt_cache_key).toBe("omega-sess-other");
  });
});
