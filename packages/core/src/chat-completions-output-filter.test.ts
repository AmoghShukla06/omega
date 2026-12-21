import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import {
  ChatCompletionsOutputFilter,
  filterChatCompletionsOutput,
} from "./chat-completions-output-filter.js";
import type { AgentSpec, JsonObject, ModelStreamEvent } from "./types.js";

const agent: AgentSpec = {
  id: "protocol-filter-agent",
  name: "Protocol filter",
  instructions: "Answer.",
  model: "cc-model",
  tools: [],
  sandbox: { mode: "none" },
};

const HERMES_PROSE =
  "Hermes-style models wrap a call in <tool_call> tags. The rest of this answer explains the format.";
const QWEN_PROSE =
  "Qwen emits <function=get_weather> blocks. After that the model waits for a result.";

function request() {
  return {
    agent,
    messages: [{ role: "user" as const, content: "hello" }],
    tools: [],
    modalities: ["text" as const],
  };
}

function sseResponse(contents: readonly string[]): Response {
  const chunks = contents.map(
    (content) =>
      `data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: { content } }] })}\n\n`,
  );
  chunks.push(
    `data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
  );
  chunks.push("data: [DONE]\n\n");
  return new Response(chunks.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function provider(fetchImpl: typeof fetch): ChatCompletionsCompatibleProvider {
  return new ChatCompletionsCompatibleProvider({
    id: "cc-model",
    model: "cc-model",
    baseUrl: "https://proxy.invalid/v1",
    apiKey: "test-key",
    fetch: fetchImpl,
  });
}

describe("Chat Completions protocol output filter", () => {
  it("keeps split think tags out of content and strips chat-template headers", () => {
    const filter = new ChatCompletionsOutputFilter();
    for (const chunk of [
      "<|im_",
      "start|>assistant<|im_end|>",
      "<thi",
      "nk>plan",
      "</thi",
      "nk>Answer done",
    ])
      filter.accept(chunk);
    filter.finish();

    expect(filter.result()).toEqual({
      content: "Answer done",
      reasoning: "plan",
      protocolResidue: true,
      hiddenToolCall: false,
    });
  });

  it("leaves ordinary answer text that only looks like markup", () => {
    for (const text of [
      "Use <s>old</s> for strikethrough.",
      "```html\n<s>old</s>\n```",
      "DeepSeek wraps reasoning in <think> tags. Done.",
      "send(to=tools.mail) and then more text",
      "Llama 2 prompts look like `[INST] hi [/INST]` and `<|im_start|>`.",
      HERMES_PROSE,
      QWEN_PROSE,
      "Close the block with </tool_call> or </function>.",
      "A call starts on its own line:\n<tool_call> opens it, and the answer goes on.",
    ]) {
      expect(filterChatCompletionsOutput(text)).toEqual({
        content: text,
        reasoning: "",
        protocolResidue: false,
        hiddenToolCall: false,
      });
    }
  });

  it("keeps the message body after a chat-template role line", () => {
    expect(filterChatCompletionsOutput("<|im_start|>assistant\nHello<|im_end|>")).toEqual({
      content: "Hello",
      reasoning: "",
      protocolResidue: true,
      hiddenToolCall: false,
    });
  });

  it("still hides a leading thinking block and a leading tool marker", () => {
    expect(filterChatCompletionsOutput("<think>plan</think>Answer")).toMatchObject({
      content: "Answer",
      reasoning: "plan",
    });
    expect(filterChatCompletionsOutput('to=functions.lookup {"q":"x"}')).toMatchObject({
      content: "",
      hiddenToolCall: true,
    });
  });

  it("hides text tool-call markup and reports protocol residue", () => {
    expect(
      filterChatCompletionsOutput('Before\n<tool_call>{"name":"lookup"}</tool_call>\nafter'),
    ).toEqual({
      content: "Before\n\nafter",
      reasoning: "",
      protocolResidue: true,
      hiddenToolCall: true,
    });
  });

  it("drops a special token after answer text without hiding the text after it", () => {
    for (const [text, content] of [
      ["Turns start with <|im_start|> and then a role.", "Turns start with  and then a role."],
      [
        "Some models mark a call like this:\n<|tool_call|> then JSON. The rest explains.",
        "Some models mark a call like this:\n then JSON. The rest explains.",
      ],
      [
        "Each turn opens like this:\n<|im_start|> then the role name. More text.",
        "Each turn opens like this:\n then the role name. More text.",
      ],
    ]) {
      expect(filterChatCompletionsOutput(text!)).toEqual({
        content,
        reasoning: "",
        protocolResidue: true,
        hiddenToolCall: false,
      });
    }
  });

  it("keeps an answer that mentions tool markup whole on the provider path", async () => {
    for (const text of [HERMES_PROSE, QWEN_PROSE]) {
      const fetchImpl = (async () =>
        Response.json({
          choices: [
            { index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" },
          ],
        })) as typeof fetch;
      const response = await provider(fetchImpl).generate(request());
      expect(response.content).toBe(text);
      expect(JSON.stringify(response)).not.toContain("protocolNotice");
    }

    const split = HERMES_PROSE.indexOf("<tool_call>") + 4;
    const fetchImpl = (async () =>
      sseResponse([HERMES_PROSE.slice(0, split), HERMES_PROSE.slice(split)])) as typeof fetch;
    const events: ModelStreamEvent[] = [];
    for await (const event of provider(fetchImpl).stream!(request())) events.push(event);
    const completed = events.find((event) => event.kind === "model.stream.completed");
    expect(completed?.response?.content).toBe(HERMES_PROSE);
  });

  it("filters non-streaming completions and marks a protocol-only answer for one re-ask", async () => {
    const bodies: JsonObject[] = [];
    const replies = ['<tool_call>{"name":"lookup"}</tool_call>', "Recovered answer."];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as JsonObject);
      const content = replies[Math.min(bodies.length - 1, replies.length - 1)]!;
      return Response.json({
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      });
    }) as typeof fetch;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider(fetchImpl)),
      tools: new ToolRegistry(),
      trace: new InMemoryTraceSink(),
      streaming: "off",
    });

    await expect(runtime.run(agent, { input: "hello" })).resolves.toMatchObject({
      content: "Recovered answer.",
    });
    expect(bodies).toHaveLength(2);
    expect((bodies[1]!.messages as JsonObject[]).at(-1)).toEqual({
      role: "user",
      content: "Reply now: give your answer or call a tool.",
    });
  });

  it("filters tags split across streamed chunks and emits reasoning separately", async () => {
    const fetchImpl = (async () =>
      sseResponse(["<thi", "nk>plan", "</thi", "nk>Answer"])) as typeof fetch;
    const events: ModelStreamEvent[] = [];
    for await (const event of provider(fetchImpl).stream!(request())) events.push(event);

    expect(
      events.filter((event) => event.kind === "model.stream.delta").map((event) => event.content),
    ).toEqual(["Answer"]);
    expect(
      events
        .filter((event) => event.kind === "model.stream.reasoning")
        .map((event) => event.content),
    ).toEqual(["plan"]);
    const completed = events.find((event) => event.kind === "model.stream.completed");
    expect(completed?.response?.content).toBe("Answer");
    expect(completed?.response?.reasoning).toEqual([{ text: "plan" }]);
  });
});
