import { describe, expect, it } from "vitest";
import { modelRouter } from "./framework.js";
import { createProviderFailover } from "./harness-os/device/failover.js";
import { withModelFallbacks } from "./model-fallbacks.js";
import { InMemoryModelResponseCache, withModelResponseCache } from "./model-response-cache.js";
import { createRetryingModelProvider } from "./model-retry.js";
import {
  ChatCompletionsCompatibleProvider,
  ProviderRegistry,
  StructuredResponsesProvider,
} from "./models.js";
import { createOllamaChatProvider } from "./ollama-chat.js";
import { withModelFallback } from "./prebuilt-retry.js";
import { OmegaRuntime, type OmegaRuntimeOptions, type RuntimePendingToolTurn } from "./runtime.js";
import {
  InMemorySemanticResponseCache,
  withSemanticResponseCache,
} from "./semantic-response-cache.js";
import { pairToolMessages } from "./tool-message-pairs.js";
import { ToolRegistry } from "./tools.js";
import type { AgentSpec, Message, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

const user = (content: string): Message => ({ role: "user", content });
const calls = (...ids: string[]): Message => ({
  role: "assistant",
  content: "",
  toolCalls: ids.map((id) => ({ id, name: "lookup", arguments: {} })),
});
const result = (toolCallId: string, content = `result ${toolCallId}`): Message => ({
  role: "tool",
  name: "lookup",
  toolCallId,
  content,
});
const unrecorded = (toolCallId: string): Message =>
  result(toolCallId, expect.stringContaining("No result was recorded") as unknown as string);

describe("pairToolMessages", () => {
  it("returns a paired list as is, also with parallel calls, repeated ids and a message between a call and its result", () => {
    const messages = [
      { role: "system", content: "s" } as Message,
      user("a"),
      calls("c1", "c2"),
      result("c2"),
      result("c1"),
      calls("c1"),
      { role: "system", content: "note" } as Message,
      result("c1"),
      calls("twin", "twin"),
      result("twin"),
      result("twin"),
      user("b"),
    ];
    expect(pairToolMessages(messages)).toBe(messages);
    expect(pairToolMessages([])).toEqual([]);
  });

  it("leaves out a result with no earlier call and keeps every other message object", () => {
    const messages = [
      user("a"),
      result("gone"),
      calls("c1"),
      result("c1"),
      result("other"),
      user("b"),
    ];
    const paired = pairToolMessages(messages);
    expect(paired).toEqual([messages[0], messages[2], messages[3], messages[5]]);
    expect(paired[1]).toBe(messages[2]);
  });

  it("answers a call with no later result and keeps the call, its siblings' results and its metadata", () => {
    const messages = [calls("c1", "c2"), result("c2"), user("next")];
    expect(pairToolMessages(messages)).toEqual([
      messages[0],
      unrecorded("c1"),
      messages[1],
      messages[2],
    ]);
    expect(pairToolMessages(messages)[0]).toBe(messages[0]);
    expect(messages).toHaveLength(3);
  });

  it("does not take a result that comes before its call, or one a later turn's call owns", () => {
    expect(pairToolMessages([result("c1"), calls("c1")])).toEqual([calls("c1"), unrecorded("c1")]);
    expect(pairToolMessages([calls("c1"), user("a"), calls("c1"), result("c1")])).toEqual([
      calls("c1"),
      unrecorded("c1"),
      user("a"),
      calls("c1"),
      result("c1"),
    ]);
  });

  it("matches a result without toolCallId by name, as the call's id or its tool", () => {
    for (const name of ["c1", "lookup"]) {
      const messages: Message[] = [calls("c1"), { role: "tool", name, content: "kept" }];
      expect(pairToolMessages(messages)).toBe(messages);
    }
  });

  it("leaves a malformed imported call as it is and still pairs its siblings", () => {
    for (const toolCalls of [[null], [{ name: "lookup" }], "none"]) {
      const messages = [
        { role: "assistant", content: "x", toolCalls } as unknown as Message,
        user("a"),
      ];
      expect(pairToolMessages(messages)).toBe(messages);
    }
    const mixed = {
      ...calls("c1"),
      toolCalls: [null, ...calls("c1").toolCalls!],
    } as unknown as Message;
    expect(pairToolMessages([mixed])).toEqual([mixed, unrecorded("c1")]);
  });

  it("sends the results of a turn it completes in call order, straight after the call", () => {
    const messages = [
      calls("c1", "c2", "c3"),
      result("c3"),
      user("note"),
      result("c1"),
      result("c1", "again"),
    ];
    expect(pairToolMessages(messages)).toEqual([
      messages[0],
      messages[3],
      messages[4],
      unrecorded("c2"),
      messages[1],
      messages[2],
    ]);
  });

  it("gives each result to one call, so a call to the same tool without a result is answered", () => {
    const named: Message = { role: "tool", name: "lookup", content: "kept" };
    expect(pairToolMessages([calls("c1", "c2"), named])).toEqual([
      calls("c1", "c2"),
      named,
      unrecorded("c2"),
    ]);
    const both = [calls("c1", "c2"), named, result("c1")];
    expect(pairToolMessages(both)).toBe(both);
  });

  it("keeps a result when imported JSON lacks the call id on the result, on the call or on both", () => {
    const refund = { name: "refund", arguments: {} };
    for (const toolCall of [refund, { ...refund, id: null }, { ...refund, id: "c1" }]) {
      for (const answer of [{}, { toolCallId: null }, { toolCallId: 7 }, { toolCallId: "c1" }]) {
        for (const name of [{ name: "refund" }, {}]) {
          const messages = [
            { role: "assistant", content: "", toolCalls: [toolCall] },
            { role: "tool", content: "RESULT", ...name, ...answer },
          ] as unknown as Message[];
          expect(pairToolMessages(messages)).toBe(messages);
        }
      }
    }
  });

  it("keeps a result with no call when the provider may hold the call, and still answers open calls", () => {
    const messages = [result("stored"), calls("c1"), user("next")];
    expect(pairToolMessages(messages, true)).toEqual([
      messages[0],
      messages[1],
      unrecorded("c1"),
      messages[2],
    ]);
    expect(pairToolMessages([messages[0]!, messages[2]!], true)).toEqual([
      messages[0],
      messages[2],
    ]);
  });

  it("is stable: pairing a paired list changes nothing", () => {
    const once = pairToolMessages([result("gone"), calls("c1", "c2"), result("c2"), user("next")]);
    expect(pairToolMessages(once)).toBe(once);
  });
});

describe("a run with imported history", () => {
  const agent: AgentSpec = {
    id: "assistant",
    name: "Assistant",
    instructions: "Help.",
    model: "scripted",
  } as AgentSpec;
  const broken: Message[] = [
    user("Earlier question."),
    result("cut-off"),
    { role: "assistant", content: "Earlier answer." },
    calls("stopped"),
    user("Are you there?"),
    calls("done"),
    result("done"),
  ];
  const paired = [
    broken[0],
    broken[2],
    broken[3],
    unrecorded("stopped"),
    broken[4],
    broken[5],
    broken[6],
  ];

  function scripted(...replies: ModelResponse[]): {
    provider: ModelProvider;
    requests: ModelRequest[];
  } {
    const requests: ModelRequest[] = [];
    return {
      requests,
      provider: {
        id: "scripted",
        supports: ["text"],
        async generate(request) {
          requests.push(structuredClone({ ...request, signal: undefined }));
          return replies[requests.length - 1] ?? { content: "continued" };
        },
      },
    };
  }

  it("sends paired tool messages on every turn and leaves the transcript alone", async () => {
    const { provider, requests } = scripted({
      content: "",
      toolCalls: [{ id: "live", name: "lookup", arguments: {} }],
    });
    const tools = new ToolRegistry().register({
      name: "lookup",
      description: "Look up.",
      inputSchema: { type: "object" },
      execute: async () => "found",
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools,
    });
    const output = await runtime.run(
      { ...agent, tools: ["lookup"] },
      { input: "Continue.", history: broken },
    );

    expect(output.content).toBe("continued");
    expect(requests).toHaveLength(2);
    for (const request of requests)
      expect(request.messages.slice(1, 1 + paired.length)).toEqual(paired);
    expect(
      requests[1]!.messages
        .slice(1 + paired.length)
        .map((message) => message.toolCallId ?? message.role),
    ).toEqual(["user", "assistant", "live"]);
    expect(output.messages.slice(1, 1 + broken.length)).toEqual(broken);
  });

  it("sends paired tool messages when it resumes a pending tool turn", async () => {
    const first = scripted({
      content: "",
      toolCalls: [{ id: "live", name: "lookup", arguments: {} }],
    });
    const second = scripted();
    const tools = new ToolRegistry().register({
      name: "lookup",
      description: "Look up.",
      inputSchema: { type: "object" },
      annotations: { approval: { mode: "always" } },
      execute: async () => "found",
    });
    const runtime = (
      provider: ModelProvider,
      approveTool: OmegaRuntimeOptions["approveTool"],
    ): OmegaRuntime =>
      new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools,
        approveTool,
      });
    let pending: RuntimePendingToolTurn | undefined;
    await expect(
      runtime(first.provider, async () => {
        throw new Error("WAIT_FOR_APPROVAL");
      }).run(
        { ...agent, tools: ["lookup"] },
        { input: "Continue.", history: broken },
        {
          onToolApprovalPending: (turn) => {
            pending = structuredClone(turn);
          },
        },
      ),
    ).rejects.toThrow("WAIT_FOR_APPROVAL");

    const output = await runtime(second.provider, async () => ({ approved: true })).run(
      { ...agent, tools: ["lookup"] },
      { input: "Continue." },
      { pendingToolTurn: pending! },
    );
    expect(output.content).toBe("continued");
    expect(second.requests).toHaveLength(1);
    expect(second.requests[0]!.messages.slice(1, 1 + paired.length)).toEqual(paired);
  });
});

describe("the request a provider sends for imported history", () => {
  const agent = { id: "a", name: "A", instructions: "Help.", model: "wire" } as AgentSpec;
  type Body = Record<string, any>;
  const wire = (reply: unknown): { bodies: Body[]; fetch: typeof fetch } => {
    const bodies: Body[] = [];
    return {
      bodies,
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json(reply);
      },
    };
  };
  const send = async (provider: ModelProvider, history: unknown[]): Promise<void> => {
    await new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      streaming: "off",
    }).run(agent, { input: "Continue.", history: history as Message[] });
  };
  const refund = (city: string, id?: string | null) => ({
    ...(id !== undefined ? { id } : {}),
    name: "refund",
    arguments: { city },
  });
  const ollamaMessages = async (history: unknown[]): Promise<Body[]> => {
    const { bodies, fetch } = wire({ message: { role: "assistant", content: "ok" }, done: true });
    await send(createOllamaChatProvider({ id: "wire", model: "m", fetch }), history);
    return bodies[0]!.messages;
  };
  const toolContents = (messages: Body[]): string[] =>
    messages.filter((message) => message.role === "tool").map((message) => message.content);

  it("keeps a recorded result on its own call when a later parallel call has none", async () => {
    const messages = await ollamaMessages([
      { role: "assistant", content: "", toolCalls: [refund("Paris", "c1"), refund("Rome", "c2")] },
      { role: "tool", name: "refund", toolCallId: "c1", content: "REFUNDED PARIS" },
    ]);
    expect(toolContents(messages)).toEqual([
      "REFUNDED PARIS",
      expect.stringContaining("No result was recorded"),
    ]);
  });

  it("keeps the result of a call that has no id", async () => {
    for (const answer of [{ name: "refund" }, { name: "refund", toolCallId: "c1" }]) {
      const messages = await ollamaMessages([
        { role: "assistant", content: "", toolCalls: [refund("Paris")] },
        { role: "tool", content: "REFUNDED PARIS", ...answer },
      ]);
      expect(toolContents(messages)).toEqual(["REFUNDED PARIS"]);
    }
  });

  it("keeps a result whose toolCallId is null", async () => {
    const { bodies, fetch } = wire({ choices: [{ message: { content: "ok" } }] });
    const provider = new ChatCompletionsCompatibleProvider({
      id: "wire",
      model: "m",
      baseUrl: "https://example.test/v1",
      fetch,
    });
    await send(provider, [
      { role: "assistant", content: "", toolCalls: [refund("Paris", "c1")] },
      { role: "tool", name: "c1", toolCallId: null, content: "RESULT" },
    ]);
    expect(bodies[0]!.messages.filter((message: Body) => message.role === "tool")).toEqual([
      { role: "tool", tool_call_id: "c1", content: "RESULT" },
    ]);
  });

  const responses = (options: { conversation?: string } = {}) => {
    const { bodies, fetch } = wire({
      id: "resp_1",
      status: "completed",
      output: [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
      ],
    });
    const provider: ModelProvider = new StructuredResponsesProvider({
      id: "wire",
      model: "m",
      baseUrl: "https://example.test/v1",
      fetch,
      ...options,
    });
    return { bodies, provider };
  };
  const plain: ModelProvider = {
    id: "plain",
    supports: ["text"],
    generate: async () => ({ content: "ok" }),
  };
  const cached = (provider: ModelProvider, options = {}): ModelProvider =>
    withModelResponseCache(provider, new InMemoryModelResponseCache(), options);
  const facades: [string, (provider: ModelProvider) => ModelProvider][] = [
    ["the provider itself", (provider) => provider],
    ["a retry wrapper", (provider) => createRetryingModelProvider(provider, {})],
    ["a router", (provider) => modelRouter({ id: "wire", providers: [provider, plain] })],
    ["a failover", (provider) => createProviderFailover({ providers: [provider, plain] })],
    ["a fallback chain", (provider) => withModelFallback([provider, plain])],
    ["model fallbacks", (provider) => withModelFallbacks(provider, [plain])],
    ["a response cache", (provider) => cached(provider)],
    [
      "a response cache that stores nothing",
      (provider) => cached(provider, { shouldCache: () => false }),
    ],
    [
      "a retry wrapper around a response cache",
      (provider) => createRetryingModelProvider(cached(provider), {}),
    ],
    [
      "a semantic response cache",
      (provider) =>
        withSemanticResponseCache(provider, new InMemorySemanticResponseCache(), {
          embedder: { embed: async () => [1, 0] },
          namespace: "pairs",
          scope: "shared",
        }),
    ],
  ];

  it.each(facades)(
    "sends a result whose call the stored conversation holds, through %s",
    async (_name, wrap) => {
      const { bodies, provider } = responses({ conversation: "conv_1" });
      await send(wrap(provider), [{ role: "tool", toolCallId: "call_1", content: "FOUND" }]);
      expect(bodies[0]!.input).toContainEqual({
        type: "function_call_output",
        call_id: "call_1",
        output: "FOUND",
      });
    },
  );

  it("leaves that result out when no conversation is stored", async () => {
    const { bodies, provider } = responses();
    await send(provider, [{ role: "tool", toolCallId: "call_1", content: "FOUND" }]);
    expect(JSON.stringify(bodies[0]!.input)).not.toContain("function_call_output");
    expect(modelRouter({ providers: [provider, plain] })).not.toHaveProperty("holdsConversation");
  });

  it("declares a stored conversation when any routed provider holds one", () => {
    const { provider } = responses({ conversation: "conv_1" });
    for (const [, wrap] of facades) {
      expect(wrap(provider).holdsConversation).toBe(true);
    }
    expect(modelRouter({ providers: [plain, provider] }).holdsConversation).toBe(true);
    expect(createProviderFailover({ providers: [plain, provider] }).holdsConversation).toBe(true);
    expect(withModelFallback([plain, provider]).holdsConversation).toBe(true);
    expect(withModelFallbacks(plain, [provider]).holdsConversation).toBe(true);
  });
});
