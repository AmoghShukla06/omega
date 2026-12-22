import { describe, expect, it } from "vitest";
import {
  ChatCompletionsCompatibleProvider,
  createProviderFromModel,
  ProviderRegistry,
} from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { Message, ModelProvider, ModelRequest } from "./types.js";

// The `openrouter:` route marks Anthropic models with the native provider's default breakpoints. Each test captures
// the serialized POST body and never contacts the service.

const tools = ["read", "write"].map((name) => ({
  name,
  description: name,
  inputSchema: { type: "object" },
}));
const conversation = [
  { role: "system", content: "You are a careful assistant." },
  { role: "user", content: "First question." },
  { role: "assistant", content: "First answer." },
  { role: "user", content: "Second question." },
] satisfies ModelRequest["messages"];

function request(model: string, extra: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agent: { id: "fixture", name: "Fixture", instructions: "", model },
    messages: conversation,
    modalities: ["text"],
    tools,
    ...extra,
  };
}

async function body(
  model: string,
  req: ModelRequest,
  stream = false,
): Promise<Record<string, unknown>> {
  let sent = "";
  const provider = createProviderFromModel(`openrouter:${model}`, {
    apiKey: "placeholder",
    env: {},
    retry: false,
    fetch: async (_url, init) => {
      sent = String(init?.body);
      if (stream)
        return new Response("data: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
      return Response.json({ choices: [{ message: { content: "done" } }] });
    },
  });
  if (stream) {
    for await (const _event of provider.stream!(req)) {
      /* drain */
    }
  } else await provider.generate(req);
  return JSON.parse(sent) as Record<string, unknown>;
}

const markers = (sent: Record<string, unknown>) =>
  (JSON.stringify(sent).match(/"cache_control"/g) ?? []).length;
const marker = { type: "ephemeral" };
const anthropic = "anthropic/claude-sonnet-4.5";
// A preset that is configured but never sent: `sendPluginFields: false` leaves `preset` off the body.
const unsentPreset = { preset: "team-default", sendPluginFields: false };

describe("openrouter: Anthropic prompt-cache default", () => {
  it.each([false, true])(
    "marks the system text, last tool and last message by default (stream: %s)",
    async (stream) => {
      const sent = await body(anthropic, request(anthropic), stream);
      expect(markers(sent)).toBe(3);
      const messages = sent.messages as { role: string; content: unknown }[];
      expect(messages[0]).toEqual({
        role: "system",
        content: [{ type: "text", text: "You are a careful assistant.", cache_control: marker }],
      });
      expect(messages.at(-1)).toEqual({
        role: "user",
        content: [{ type: "text", text: "Second question.", cache_control: marker }],
      });
      expect((sent.tools as Record<string, unknown>[]).map((tool) => tool.cache_control)).toEqual([
        undefined,
        marker,
      ]);
      // The same bytes as a caller asking for every breakpoint.
      expect(sent).toEqual(
        await body(
          anthropic,
          request(anthropic, { promptCache: { breakpoints: ["system", "tools", "lastMessage"] } }),
          stream,
        ),
      );
    },
  );

  it("keeps the default when promptCache sets only a key", async () => {
    expect(
      markers(await body(anthropic, request(anthropic, { promptCache: { key: "session" } }))),
    ).toBe(3);
  });

  it("leaves models that are neither Anthropic nor Gemini unmarked, and marks only Gemini's last message", async () => {
    for (const model of ["openai/gpt-4o", "meta-llama/llama-3.3-70b-instruct"]) {
      expect(markers(await body(model, request(model)))).toBe(0);
    }
    const gemini = "google/gemini-2.5-pro";
    const sent = await body(gemini, request(gemini));
    expect(markers(sent)).toBe(1);
    expect((sent.messages as { content: unknown }[]).at(-1)!.content).toEqual([
      { type: "text", text: "Second question.", cache_control: marker },
    ]);
  });

  it("gives a Gemini route no default under an OpenRouter preset, which can choose other models", async () => {
    const gemini = "google/gemini-2.5-pro";
    const preset = `${gemini}@preset/team-default`;
    expect(markers(await body(preset, request(preset)))).toBe(0);
    let sent = "";
    const provider = createProviderFromModel(`openrouter:${gemini}`, {
      apiKey: "placeholder",
      env: {},
      retry: false,
      openRouter: { preset: "team-default" },
      fetch: async (_url, init) => {
        sent = String(init?.body);
        return Response.json({ choices: [{ message: { content: "done" } }] });
      },
    });
    await provider.generate(request(gemini));
    expect((JSON.parse(sent) as { preset: unknown }).preset).toBe("@preset/team-default");
    expect(sent).not.toContain("cache_control");
  });

  it("leaves a mixed fallback list unmarked", async () => {
    const provider = createProviderFromModel(`openrouter:${anthropic}`, {
      apiKey: "placeholder",
      env: {},
      retry: false,
      openRouter: { models: [anthropic, "openai/gpt-4o"] },
      fetch: async (_url, init) => {
        expect(String(init?.body)).not.toContain("cache_control");
        return Response.json({ choices: [{ message: { content: "done" } }] });
      },
    });
    await provider.generate(request(anthropic));
  });

  it("is turned off by promptCache.breakpoints: [] and by agent.promptCaching: false", async () => {
    expect(
      markers(await body(anthropic, request(anthropic, { promptCache: { breakpoints: [] } }))),
    ).toBe(0);
    const off = request(anthropic);
    expect(
      markers(await body(anthropic, { ...off, agent: { ...off.agent!, promptCaching: false } })),
    ).toBe(0);
  });

  it("lets a caller's own breakpoints replace the default", async () => {
    const sent = await body(
      anthropic,
      request(anthropic, { promptCache: { breakpoints: ["system"] } }),
    );
    expect(markers(sent)).toBe(1);
    expect((sent.messages as { content: unknown }[])[0]!.content).toEqual([
      { type: "text", text: "You are a careful assistant.", cache_control: marker },
    ]);
  });

  it("sends no marker on a single tool-less call, so it never pays for a cache write", async () => {
    const single = request(anthropic, {
      messages: [{ role: "user", content: "One question." }],
      tools: [],
    });
    expect(markers(await body(anthropic, single))).toBe(0);
  });

  it("never sends more than Anthropic's four cache_control blocks", async () => {
    const long: ModelRequest["messages"] = [
      { role: "system", content: "First system." },
      { role: "system", content: "Second system." },
      ...Array.from({ length: 30 }, (_, i) => ({
        role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
        content: `Turn ${i}.`,
      })),
      {
        role: "user",
        content: [
          { type: "text", text: "Look." },
          { type: "image", url: "https://example.invalid/x.png" },
        ],
      },
    ];
    const many = Array.from({ length: 12 }, (_, i) => ({
      name: `tool_${i}`,
      description: "t",
      inputSchema: { type: "object" },
    }));
    for (const stream of [false, true]) {
      const sent = await body(
        anthropic,
        request(anthropic, { messages: long, tools: many }),
        stream,
      );
      expect(markers(sent)).toBe(3);
      const messages = sent.messages as { role: string; content: unknown }[];
      // The system marker sits on the last leading system text, the tools marker on the last tool and the
      // last-message marker on the final text part (the image is not rewritten).
      expect(messages[0]).toEqual({ role: "system", content: "First system." });
      expect(messages[1]).toEqual({
        role: "system",
        content: [{ type: "text", text: "Second system.", cache_control: marker }],
      });
      expect(JSON.stringify(messages.slice(2, -1))).not.toContain("cache_control");
      const last = messages.at(-1)!.content as Record<string, unknown>[];
      expect(last[0]).toEqual({ type: "text", text: "Look.", cache_control: marker });
      expect(last[1]).not.toHaveProperty("cache_control");
      const tools = sent.tools as Record<string, unknown>[];
      expect(tools.map((tool) => tool.cache_control !== undefined)).toEqual(
        Array.from({ length: 12 }, (_, i) => i === 11),
      );
    }
  });

  it("marks a first call that offers tools and holds no assistant turn", async () => {
    const first = request(anthropic, {
      messages: [
        { role: "system", content: "You are a careful assistant." },
        { role: "user", content: "First question." },
      ],
    });
    const sent = await body(anthropic, first);
    expect(markers(sent)).toBe(3);
    expect(sent.messages).toEqual([
      {
        role: "system",
        content: [{ type: "text", text: "You are a careful assistant.", cache_control: marker }],
      },
      { role: "user", content: [{ type: "text", text: "First question.", cache_control: marker }] },
    ]);
  });

  it("still sends prompt_cache_key when promptCache sets only a key", async () => {
    for (const stream of [false, true]) {
      const sent = await body(
        anthropic,
        request(anthropic, { promptCache: { key: "session" } }),
        stream,
      );
      expect(sent.prompt_cache_key).toBe("session");
      expect(markers(sent)).toBe(3);
    }
  });

  it("marks only the last message on a mixed anthropic and gemini route, by default or on request", async () => {
    const sent: string[] = [];
    const provider = createProviderFromModel(`openrouter:${anthropic}`, {
      apiKey: "placeholder",
      env: {},
      retry: false,
      openRouter: { models: [anthropic, "google/gemini-2.5-pro"] },
      fetch: async (_url, init) => {
        sent.push(String(init?.body));
        return Response.json({ choices: [{ message: { content: "done" } }] });
      },
    });
    await provider.generate(request(anthropic));
    await provider.generate(
      request(anthropic, { promptCache: { breakpoints: ["system", "tools", "lastMessage"] } }),
    );
    expect((JSON.parse(sent[0]!) as { models: unknown }).models).toEqual([
      anthropic,
      "google/gemini-2.5-pro",
    ]);
    // Gemini takes only the last-message marker, so a route that can reach it gets no other.
    expect(sent[0]).toBe(sent[1]);
    const body = JSON.parse(sent[0]!) as Record<string, unknown>;
    expect(markers(body)).toBe(1);
    expect(JSON.stringify((body.messages as unknown[]).at(-1))).toContain("cache_control");
    expect(provider.cacheWriteTtl).toBeUndefined();
  });

  it("skips the default under an OpenRouter preset, which can choose other models", async () => {
    const sent: string[] = [];
    const provider = createProviderFromModel(`openrouter:${anthropic}`, {
      apiKey: "placeholder",
      env: {},
      retry: false,
      openRouter: { preset: "team-default" },
      fetch: async (_url, init) => {
        sent.push(String(init?.body));
        return Response.json({ choices: [{ message: { content: "done" } }] });
      },
    });
    await provider.generate(request(anthropic));
    await provider.generate(request(anthropic, { promptCache: { breakpoints: ["system"] } }));
    expect((JSON.parse(sent[0]!) as { preset: unknown }).preset).toBe("@preset/team-default");
    expect(sent[0]).not.toContain("cache_control");
    // A caller's own breakpoints are still sent.
    expect(markers(JSON.parse(sent[1]!) as Record<string, unknown>)).toBe(1);
    expect(provider.cacheWriteTtl).toBeUndefined();
  });

  it("skips the default under a preset that is configured but not sent (sendPluginFields: false)", async () => {
    const sent: string[] = [];
    const provider = createProviderFromModel(`openrouter:${anthropic}`, {
      apiKey: "placeholder",
      env: {},
      retry: false,
      openRouter: unsentPreset,
      fetch: async (_url, init) => {
        sent.push(String(init?.body));
        return Response.json({ choices: [{ message: { content: "done" } }] });
      },
    });
    await provider.generate(request(anthropic));
    expect(JSON.parse(sent[0]!)).not.toHaveProperty("preset");
    expect(sent[0]).not.toContain("cache_control");
    expect(provider.cacheWriteTtl).toBeUndefined();
  });

  it("sends no default markers once a preset is added to the options after the provider is built", async () => {
    const sent: string[] = [];
    const openRouter: { preset?: string } = {};
    const provider = createProviderFromModel(`openrouter:${anthropic}`, {
      apiKey: "placeholder",
      env: {},
      retry: false,
      openRouter,
      fetch: async (_url, init) => {
        sent.push(String(init?.body));
        return Response.json({ choices: [{ message: { content: "done" } }] });
      },
    });
    await provider.generate(request(anthropic));
    openRouter.preset = "team-default";
    await provider.generate(request(anthropic));
    expect(markers(JSON.parse(sent[0]!) as Record<string, unknown>)).toBe(3);
    expect((JSON.parse(sent[1]!) as { preset: unknown }).preset).toBe("@preset/team-default");
    expect(sent[1]).not.toContain("cache_control");
  });

  it.each(["https://OpenRouter.ai/api/v1", "https://openrouter.ai:443/api/v1"])(
    "gives no default to another spelling of the OpenRouter URL (%s), and declares no write lifetime",
    async (baseUrl) => {
      const sent: string[] = [];
      const provider: ModelProvider = new ChatCompletionsCompatibleProvider({
        id: "spelled",
        baseUrl,
        model: anthropic,
        apiKey: "placeholder",
        fetch: async (_url, init) => {
          sent.push(String(init?.body));
          return Response.json({ choices: [{ message: { content: "done" } }] });
        },
      });
      await provider.generate(request(anthropic));
      await provider.generate(
        request(anthropic, { promptCache: { breakpoints: ["system", "tools", "lastMessage"] } }),
      );
      expect(sent[0]).not.toContain("cache_control");
      expect(provider.cacheWriteTtl).toBeUndefined();
      // A caller's own breakpoints are sent there as before.
      expect(markers(JSON.parse(sent[1]!) as Record<string, unknown>)).toBe(3);
    },
  );

  it("sends default markers exactly where it declares the 5-minute write lifetime", async () => {
    type Options = ConstructorParameters<typeof ChatCompletionsCompatibleProvider>[0];
    const routes: [string, Partial<Options>][] = [
      ["https://openrouter.ai/api/v1", {}],
      ["https://openrouter.ai/api/v1/", {}],
      ["https://OpenRouter.ai/api/v1", {}],
      ["https://openrouter.ai:443/api/v1", {}],
      ["https://openrouter.ai/api/v1", { openRouter: { preset: "team-default" } }],
      ["https://openrouter.ai/api/v1", { openRouter: unsentPreset }],
      ["https://openrouter.ai/api/v1", { model: `${anthropic}@preset/team-default` }],
      ["https://openrouter.ai/api/v1", { openRouter: { models: [anthropic, "openai/gpt-4o"] } }],
      ["https://openrouter.ai/api/v1", { openRouter: { autoRouter: {} } }],
    ];
    const defaulted: boolean[] = [];
    for (const [baseUrl, extra] of routes) {
      let sent = "";
      const provider: ModelProvider = new ChatCompletionsCompatibleProvider({
        id: "route",
        baseUrl,
        model: anthropic,
        apiKey: "placeholder",
        fetch: async (_url, init) => {
          sent = String(init?.body);
          return Response.json({ choices: [{ message: { content: "done" } }] });
        },
        ...extra,
      });
      await provider.generate(request(anthropic));
      expect(sent.includes("cache_control")).toBe(provider.cacheWriteTtl === "5m");
      defaulted.push(provider.cacheWriteTtl === "5m");
    }
    expect(defaulted).toEqual([true, true, false, false, false, false, false, false, false]);
  });

  it("skips the default for an @preset/ model, which can choose other models", async () => {
    const preset = `${anthropic}@preset/team-default`;
    expect(markers(await body(preset, request(preset)))).toBe(0);
    expect(
      markers(await body(preset, request(preset, { promptCache: { breakpoints: ["system"] } }))),
    ).toBe(1);
    const provider = createProviderFromModel(`openrouter:${preset}`, {
      apiKey: "placeholder",
      env: {},
      retry: false,
    });
    expect(provider.keepsTurnHints).not.toBe(true);
    expect(provider.cacheWriteTtl).toBeUndefined();
  });
});

describe("openrouter: Anthropic default keeps the system marker on the stable instructions", () => {
  const instructions: Message = { role: "system", content: "You are a careful assistant." };
  const hint: Message = { role: "system", content: "[BUDGET] 2 turns remain in this run." };
  const call = (id: string): Message => ({
    role: "assistant",
    content: "",
    toolCalls: [{ id, name: "read", arguments: {} }],
  });
  const result = (id: string): Message => ({
    role: "tool",
    toolCallId: id,
    content: `notes ${id}`,
  });
  const systemMarker = (sent: Record<string, unknown>) =>
    (sent.messages as { role: string; content: unknown }[]).flatMap((message, index) =>
      message.role === "system" && JSON.stringify(message.content).includes("cache_control")
        ? [index]
        : [],
    );

  it("leaves keepsTurnHints to the caller's option, as on any other Chat Completions route", () => {
    const route = (model: string, openRouter?: Record<string, unknown>) =>
      createProviderFromModel(`openrouter:${model}`, {
        apiKey: "placeholder",
        env: {},
        retry: false,
        ...(openRouter !== undefined ? { openRouter } : {}),
      }).keepsTurnHints;
    expect(route(anthropic)).not.toBe(true);
    expect(route(anthropic, { models: [anthropic, "anthropic/claude-haiku-4.5"] })).not.toBe(true);
    expect(route("openai/gpt-4o")).not.toBe(true);
    const optedIn: ModelProvider = new ChatCompletionsCompatibleProvider({
      id: "opted-in",
      baseUrl: "https://openrouter.ai/api/v1",
      model: anthropic,
      apiKey: "placeholder",
      keepsTurnHints: true,
    });
    expect(optedIn.keepsTurnHints).toBe(true);
  });

  it("keeps the marker on the instructions when a per-turn system message is appended, across two turns", async () => {
    const user = { role: "user", content: "Read the notes." } as const;
    // Turn 1: the runtime appends a budget warning after the tool result.
    const first = await body(
      anthropic,
      request(anthropic, { messages: [instructions, user, call("c1"), result("c1"), hint] }),
    );
    // Turn 2, with the hint still in the history (a provider that keeps turn hints) and without it (the default).
    const kept = await body(
      anthropic,
      request(anthropic, {
        messages: [instructions, user, call("c1"), result("c1"), hint, call("c2"), result("c2")],
      }),
    );
    const dropped = await body(
      anthropic,
      request(anthropic, {
        messages: [instructions, user, call("c1"), result("c1"), call("c2"), result("c2")],
      }),
    );
    for (const sent of [first, kept, dropped]) {
      expect(markers(sent)).toBe(3);
      expect(systemMarker(sent)).toEqual([0]);
    }
    // The marked prefix is byte-identical from one turn to the next.
    const prefix = (sent: Record<string, unknown>) =>
      JSON.stringify((sent.messages as unknown[])[0]);
    expect(prefix(kept)).toBe(prefix(first));
    expect(prefix(dropped)).toBe(prefix(first));
    // A caller who asks for "system" still gets the last system text, the hint.
    const explicit = await body(
      anthropic,
      request(anthropic, {
        messages: [instructions, user, call("c1"), result("c1"), hint],
        promptCache: { breakpoints: ["system"] },
      }),
    );
    expect(systemMarker(explicit)).toEqual([4]);
  });

  it("holds through a runtime run whose last turns carry the budget warning", async () => {
    const sent: Record<string, unknown>[] = [];
    const provider = createProviderFromModel(`openrouter:${anthropic}`, {
      apiKey: "placeholder",
      env: {},
      retry: false,
      fetch: async (_url, init) => {
        const n = sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        const message =
          n <= 3
            ? {
                role: "assistant",
                content: "",
                tool_calls: [
                  {
                    id: `call_${n}`,
                    type: "function",
                    function: { name: "read", arguments: "{}" },
                  },
                ],
              }
            : { role: "assistant", content: "done" };
        return Response.json({
          choices: [{ index: 0, message, finish_reason: n <= 3 ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
      },
    });
    const read = defineTool({
      name: "read",
      description: "Read the notes.",
      inputSchema: { type: "object", properties: {} },
      execute: async () => "notes",
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(read),
      trace: new InMemoryTraceSink(),
      autoTracing: false,
      streaming: "off",
      maxTurns: 4,
    });
    await runtime.run(
      {
        id: "a",
        name: "a",
        instructions: "You are a careful assistant.",
        model: provider.id,
        tools: ["read"],
        sandbox: { mode: "none" },
      },
      { input: "Read the notes." },
    );
    expect(sent.length).toBeGreaterThanOrEqual(3);
    const warned = sent.filter((one) => JSON.stringify(one.messages).includes("[BUDGET]"));
    expect(warned.length).toBeGreaterThanOrEqual(2);
    for (const one of sent) {
      const messages = one.messages as { role: string; content: unknown }[];
      const leading = messages.findIndex((message) => message.role !== "system");
      expect(markers(one)).toBe(3);
      const marked = systemMarker(one);
      expect(marked).toHaveLength(1);
      expect(marked[0]).toBeLessThan(leading);
      for (const message of messages) {
        if (JSON.stringify(message.content).includes("[BUDGET]"))
          expect(JSON.stringify(message)).not.toContain("cache_control");
      }
    }
    // The prefix up to the system marker is the same bytes on every request.
    const prefixes = sent.map((one) =>
      JSON.stringify((one.messages as unknown[]).slice(0, systemMarker(one)[0]! + 1)),
    );
    expect(new Set(prefixes).size).toBe(1);
    // Turn hints are handled as on any other Chat Completions route: the provider does not keep them.
    expect(provider.keepsTurnHints).not.toBe(true);
  });
});
