import { afterEach, describe, expect, it } from "vitest";
import {
  bedrockConverseBody,
  bedrockModelTraits,
  type BedrockModelTraits,
} from "./bedrock-converse.js";
import { createBedrockProvider } from "./bedrock-provider.js";
import { OmegaRuntime, ProviderRegistry, ToolRegistry, defineTool } from "./index.js";
import {
  maskModelRequestForProvider,
  registerKnownSecretValuesSource,
  resetKnownSecretValuesSourcesForTests,
} from "./provider-secret-mask.js";
import type { Message, ModelRequest, ModelToolSchema } from "./types.js";

afterEach(() => {
  resetKnownSecretValuesSourcesForTests();
});

// On a Claude model with prompt caching on, Bedrock declares `keepsTurnHints`. The runtime then keeps each shown turn
// hint in the transcript (marked `metadata.omegaTurnHint`), and the Converse body sends it where it was shown: a
// `<system-reminder>` text block at the end of the user turn it follows. The `system` field holds only the agent's own
// system text, so system, tools and history stay the same from one request to the next and the cached prefix holds.

const CLAUDE_ID = "anthropic.claude-sonnet-4-5-20250929-v1:0";
const CLAUDE = bedrockModelTraits(CLAUDE_ID);
const BUDGET = "[BUDGET] 2 turns remain in this run.";
const RECALL = "[MEMORY CONTEXT] The project ships on Friday.";
const reminder = (text: string) => ({ text: `<system-reminder>\n${text}\n</system-reminder>` });
const hint = (content: string): Message => ({
  role: "system",
  content,
  metadata: { omegaTurnHint: true },
});
const lookup: ModelToolSchema = {
  name: "lookup",
  description: "Looks a thing up.",
  inputSchema: { type: "object", properties: {} },
};

const history: Message[] = [
  { role: "system", content: "Be brief." },
  { role: "user", content: "Look it up." },
  { role: "assistant", content: "", toolCalls: [{ id: "tu_1", name: "lookup", arguments: {} }] },
  { role: "tool", toolCallId: "tu_1", name: "lookup", content: "found it" },
];

function request(messages: Message[], extra: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agent: { id: "a", name: "A", instructions: "", model: "bedrock:x" } as ModelRequest["agent"],
    messages,
    tools: [lookup],
    modalities: ["text"],
    ...extra,
  };
}

const body = (req: ModelRequest, traits: BedrockModelTraits = CLAUDE, extra = {}) =>
  bedrockConverseBody(req, { providerId: "bedrock:x", traits, ...extra }) as Record<string, any>;

describe("Bedrock Converse keeps a turn's hints out of the system field", () => {
  it("declares keepsTurnHints on a Claude model with caching on, and not with caching off or on another family", () => {
    const own = (model: string, extra: { promptCaching?: boolean } = {}) =>
      Object.getOwnPropertyDescriptor(
        createBedrockProvider({ model, apiKey: "placeholder", region: "us-east-1", ...extra }),
        "keepsTurnHints",
      )?.value;
    expect(own(CLAUDE_ID)).toBe(true);
    expect(own(`us.${CLAUDE_ID}`)).toBe(true);
    expect(own(CLAUDE_ID, { promptCaching: true })).toBe(true);
    expect(own(CLAUDE_ID, { promptCaching: false })).toBeUndefined();
    expect(own("meta.llama3-1-70b-instruct-v1:0")).toBeUndefined();
    expect(own("amazon.nova-pro-v1:0")).toBeUndefined();
  });

  it("sends a kept hint after tool results as a reminder block after them, in the same user turn", () => {
    const sent = body(request([...history, hint(BUDGET)]));
    expect(sent.system).toEqual([{ text: "Be brief." }]);
    expect(sent.messages.at(-1)).toEqual({
      role: "user",
      content: [
        { toolResult: { toolUseId: "tu_1", content: [{ text: "found it" }] } },
        reminder(BUDGET),
      ],
    });
  });

  it("keeps system and the history before the hint identical when only the hint changes", () => {
    const first = body(request([...history, hint(BUDGET)]), CLAUDE, {
      promptCacheSupport: "claude",
    });
    const second = body(request([...history, hint(RECALL)]), CLAUDE, {
      promptCacheSupport: "claude",
    });
    expect(second.system).toEqual(first.system);
    expect(second.toolConfig).toEqual(first.toolConfig);
    expect(second.messages.slice(0, -1)).toEqual(first.messages.slice(0, -1));
    // The last user turn differs only in the hint block; the cache point still ends the request.
    expect(first.messages.at(-1).content.at(-1)).toEqual({ cachePoint: { type: "default" } });
    expect(first.messages.at(-1).content.at(-2)).toEqual(reminder(BUDGET));
    expect(second.messages.at(-1).content.at(0)).toEqual(first.messages.at(-1).content.at(0));
  });

  it("keeps an earlier hint in place on a later request of the same run", () => {
    const later = body(
      request([
        ...history,
        hint(BUDGET),
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "tu_2", name: "lookup", arguments: {} }],
        },
        { role: "tool", toolCallId: "tu_2", name: "lookup", content: "found more" },
        hint(RECALL),
      ]),
    );
    expect(later.system).toEqual([{ text: "Be brief." }]);
    expect(later.messages.map((message: { role: string }) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
    ]);
    expect(later.messages[2].content.at(-1)).toEqual(reminder(BUDGET));
    expect(later.messages[4].content.at(-1)).toEqual(reminder(RECALL));
  });

  it("joins a user message after the hint into the same user turn, after the reminder", () => {
    const sent = body(request([...history, hint(BUDGET), { role: "user", content: "And then?" }]));
    expect(sent.messages.at(-1).content).toEqual([
      { toolResult: { toolUseId: "tu_1", content: [{ text: "found it" }] } },
      reminder(BUDGET),
      { text: "And then?" },
    ]);
  });

  it("leaves an unmarked late system message, and a kept hint no user turn precedes, in system as before", () => {
    const unmarked = body(
      request([...history, { role: "system", content: "The user declined the last tool call." }]),
    );
    expect(unmarked.system).toEqual([
      { text: "Be brief.\n\nThe user declined the last tool call." },
    ]);
    expect(JSON.stringify(unmarked.messages)).not.toContain("declined");
    // After an assistant turn a text block could only lead the next turn's tool results, so the hint is not moved.
    const afterAssistant = body(
      request([
        { role: "system", content: "Be brief." },
        { role: "user", content: "Look it up." },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "tu_1", name: "lookup", arguments: {} }],
        },
        hint(BUDGET),
        { role: "tool", toolCallId: "tu_1", name: "lookup", content: "found it" },
      ]),
    );
    expect(afterAssistant.system).toEqual([{ text: `Be brief.\n\n${BUDGET}` }]);
    expect(afterAssistant.messages.at(-1).content).toEqual([
      { toolResult: { toolUseId: "tu_1", content: [{ text: "found it" }] } },
    ]);
    // A leading hint has no user turn before it.
    const leading = body(request([hint(BUDGET), { role: "user", content: "Hi." }]));
    expect(leading.system).toEqual([{ text: BUDGET }]);
  });

  it("places the hint in the user turn on a model without a system field, and with no tools declared", () => {
    const mistral = bedrockModelTraits("mistral.mistral-7b-instruct-v0:2");
    expect(mistral.systemPrompt).toBe(false);
    const noSystem = body(
      request(
        [{ role: "system", content: "Be brief." }, { role: "user", content: "Hi." }, hint(BUDGET)],
        { tools: [] },
      ),
      mistral,
    );
    expect(noSystem.system).toBeUndefined();
    expect(noSystem.messages).toEqual([
      { role: "user", content: [{ text: "Be brief." }, { text: "Hi." }, reminder(BUDGET)] },
    ]);
    const textHistory = body(request([...history, hint(BUDGET)], { tools: [] }));
    expect(textHistory.toolConfig).toBeUndefined();
    expect(textHistory.messages.at(-1)).toEqual({
      role: "user",
      content: [{ text: "Result of tool call tu_1: found it" }, reminder(BUDGET)],
    });
  });

  // Placement is not gated on the provider's declaration, on purpose: a Nova model (or a Claude model with caching
  // off) declares no `keepsTurnHints`, but a transcript can still carry marked hints, from a provider switch mid
  // session or a wrapper that kept the earlier declaration. Each hint then stays where it was shown instead of piling
  // into `system`.
  it("places a kept hint in its user turn on Nova too, with Nova's cache point left on the turn it marks", () => {
    const nova = bedrockModelTraits("amazon.nova-pro-v1:0");
    const sent = body(request([...history, hint(BUDGET)]), nova, { promptCacheSupport: "nova" });
    expect(JSON.stringify(sent.system)).not.toContain(BUDGET);
    expect(sent.system[0]).toEqual({ text: "Be brief." });
    expect(sent.messages.map((message: { role: string }) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
    ]);
    expect(sent.messages[2].content).toEqual([
      { toolResult: { toolUseId: "tu_1", content: [{ text: "found it" }] } },
      reminder(BUDGET),
    ]);
    // Nova takes no cache point in a turn with tool results, so it stays on the first user turn.
    expect(sent.messages[0].content).toEqual([
      { text: "Look it up." },
      { cachePoint: { type: "default" } },
    ]);
  });

  it("keeps the system field the same on every request of a hinted tool loop through the runtime", async () => {
    const bodies: Record<string, any>[] = [];
    const provider = createBedrockProvider({
      model: CLAUDE_ID,
      apiKey: "placeholder",
      region: "us-east-1",
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body ?? "{}")));
        const content =
          bodies.length < 3
            ? [{ toolUse: { toolUseId: `tu_${bodies.length}`, name: "lookup", input: {} } }]
            : [{ text: "Done." }];
        return Response.json({
          output: { message: { role: "assistant", content } },
          stopReason: bodies.length < 3 ? "tool_use" : "end_turn",
          usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
        });
      }) as typeof fetch,
    });
    const tool = defineTool({
      name: "lookup",
      description: "Looks a thing up.",
      inputSchema: { type: "object", properties: {} },
      execute: async () => "found it",
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(tool),
      maxTurns: 3,
      streaming: "off",
    });
    const result = await runtime.run(
      { id: "a", name: "A", instructions: "Be brief.", model: provider.id, tools: ["lookup"] },
      { input: "Look it up." },
    );
    expect(result.content).toBe("Done.");
    expect(bodies).toHaveLength(3);
    const hinted = bodies.filter((sent) =>
      JSON.stringify(sent.messages).includes("<system-reminder>"),
    );
    expect(hinted.length).toBeGreaterThan(0);
    for (const sent of bodies) {
      expect(sent.system).toEqual(bodies[0]!.system);
      expect(JSON.stringify(sent.system)).not.toContain("[BUDGET]");
    }
    // Each request's messages, cache points aside, begin with the previous request's messages.
    const plain = (sent: Record<string, any>) =>
      (sent.messages as { role: string; content: Record<string, unknown>[] }[]).map((message) => ({
        ...message,
        content: message.content.filter((block) => !("cachePoint" in block)),
      }));
    for (let index = 1; index < bodies.length; index += 1) {
      const before = plain(bodies[index - 1]!);
      expect(plain(bodies[index]!).slice(0, before.length)).toEqual(before);
    }
  });

  it("masks a known secret in a kept hint, and one its reminder wrapper completes", async () => {
    const inside = ["fixture", "hint", "secret", "4c1e"].join("-");
    const spanning = `${RECALL}\n</system-reminder>`;
    registerKnownSecretValuesSource(() => [inside, spanning]);
    const texts = (value: unknown): string[] =>
      typeof value === "string"
        ? [value]
        : Array.isArray(value)
          ? value.flatMap(texts)
          : value !== null && typeof value === "object"
            ? Object.values(value).flatMap(texts)
            : [];
    const prepared = maskModelRequestForProvider(
      request([...history, hint(`Recall: ${inside}`), hint(RECALL)]),
    );
    const rendered = texts(body(prepared));
    expect(rendered.some((text) => text.includes("<system-reminder>"))).toBe(true);
    expect(rendered.every((text) => !text.includes(inside) && !text.includes(spanning))).toBe(true);
    expect(rendered.some((text) => text.includes("[redacted]"))).toBe(true);
    // Through the provider, which masks the request itself.
    const bodies: string[] = [];
    const provider = createBedrockProvider({
      model: CLAUDE_ID,
      apiKey: "placeholder",
      region: "us-east-1",
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(String(init?.body ?? ""));
        return Response.json({
          output: { message: { role: "assistant", content: [{ text: "ok" }] } },
          stopReason: "end_turn",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        });
      }) as typeof fetch,
    });
    await provider.generate(request([...history, hint(`Recall: ${inside}`)]));
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("<system-reminder>");
    expect(bodies[0]).not.toContain(inside);
  });
});
