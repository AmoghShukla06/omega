import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, type AgentSpec, type Message } from "./index.js";

const agent: AgentSpec = {
  id: "a",
  name: "a",
  instructions: "x",
  model: "chat-completions",
  sandbox: { mode: "none" },
};
const tools = [{ name: "calc", description: "c", inputSchema: { type: "object", properties: {} } }];
const REFUSAL = "The `reasoning_content` in the thinking mode must be passed back to the API.";

type Wire = { messages: Array<Record<string, unknown>>; tools?: unknown[] };

/**
 * A stand-in for DeepSeek's thinking models, by their documented rule: a request with `tools` is refused when an
 * assistant message has no `reasoning_content`.
 */
function deepSeek(
  options: { baseUrl?: string; model?: string; replayReasoningContent?: boolean } = {},
) {
  const bodies: Wire[] = [];
  const provider = new ChatCompletionsCompatibleProvider({
    id: "deepseek:m",
    apiKey: "k",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-flash",
    ...options,
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Wire;
      bodies.push(body);
      const missing =
        body.tools !== undefined &&
        body.messages.some(
          (m) => m.role === "assistant" && typeof m.reasoning_content !== "string",
        );
      if (missing)
        return Response.json(
          { error: { message: REFUSAL, type: "invalid_request_error" } },
          { status: 400 },
        );
      const asked = body.messages.at(-1)!;
      const message =
        asked.role === "user" && asked.content === "use the tool"
          ? {
              role: "assistant",
              content: "",
              reasoning_content: "I need calc",
              tool_calls: [
                { id: "c0", type: "function", function: { name: "calc", arguments: "{}" } },
              ],
            }
          : { role: "assistant", content: "done", reasoning_content: "easy" };
      return Response.json({ choices: [{ index: 0, finish_reason: "stop", message }] });
    },
  });
  const ask = (messages: Message[], withTools = true) =>
    provider.generate({
      agent,
      messages: [...messages],
      tools: withTools ? tools : [],
      modalities: ["text"],
    } as never);
  return { bodies, ask };
}
const assistants = (body: Wire) => body.messages.filter((m) => m.role === "assistant");

describe("DeepSeek thinking models with tools", () => {
  it("answers a second message, and one after a tool call", async () => {
    const { bodies, ask } = deepSeek();
    const messages: Message[] = [{ role: "user", content: "hi" }];
    const first = await ask(messages);
    messages.push(
      { role: "assistant", content: String(first.content) },
      { role: "user", content: "use the tool" },
    );
    const second = await ask(messages);
    messages.push(
      { role: "assistant", content: "", toolCalls: second.toolCalls! },
      { role: "tool", name: "calc", toolCallId: "c0", content: "1" },
    );
    expect((await ask(messages)).content).toBe("done");
    // The tool call's own reasoning goes back as it came; the plain answer gets an empty field.
    expect(assistants(bodies[2]!).map((m) => m.reasoning_content)).toEqual(["", "I need calc"]);
  });

  it.each([
    ["a request without tools", {}, false],
    ["deepseek-chat, which does not think", { model: "deepseek-chat" }, true],
    ["deepseek-reasoner, which refused the field", { model: "deepseek-reasoner" }, true],
    ["another server", { baseUrl: "https://relay.example.test/v1" }, true],
    [
      "a name that only looks like DeepSeek's",
      { baseUrl: "https://api.deepseek.com.example.test/v1" },
      true,
    ],
    ["a provider told not to send reasoning", { replayReasoningContent: false }, true],
  ])("sends no empty field for %s", async (_name, options, withTools) => {
    const { bodies, ask } = deepSeek(options);
    await ask(
      [
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
        { role: "user", content: "and?" },
      ],
      withTools,
    ).catch(() => undefined);
    expect(assistants(bodies[0]!)).toEqual([{ role: "assistant", content: "hello" }]);
  });
});
