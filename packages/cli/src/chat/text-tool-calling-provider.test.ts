import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { OMEGA_MODEL_PROVIDER_PHYSICAL_MAP } from "@omega/core";
import { describe, expect, it } from "vitest";
import { withChatTextToolCalling } from "./text-tool-calling-provider.js";

const ACTION = 'Thought: read it.\nAction: file_read\nAction Input: {"path":"needle.txt"}';
const YAML_ANSWER = "Add this step:\n```yaml\non: push\naction: deploy\n```\nThen push.";
const TODO_ANSWER = "Summary of the ticket\nAction: call the customer back on Monday.";

function scripted(replies: readonly (string | ModelResponse)[], toolCalling?: "yes" | "no") {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "local",
    supports: ["text"],
    ...(toolCalling === undefined
      ? {}
      : { capabilities: { toolCalling: { value: toolCalling, source: "builtin" } } as never }),
    async generate(request) {
      requests.push(request);
      const reply = replies[Math.min(requests.length, replies.length) - 1]!;
      return typeof reply === "string"
        ? { content: reply, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
        : reply;
    },
  };
  return { provider, requests };
}

function ask(tools: readonly string[] = ["file_read"]): ModelRequest {
  return {
    agent: {},
    messages: [{ role: "user", content: "Find the needle." }],
    tools: tools.map((name) => ({ name, description: name, inputSchema: { type: "object" } })),
    modalities: ["text"],
  } as unknown as ModelRequest;
}

function adapt(provider: ModelProvider, optIn = false) {
  const notices: string[] = [];
  return {
    adapted: withChatTextToolCalling(provider, optIn, (notice) => notices.push(notice)),
    notices,
  };
}

describe("withChatTextToolCalling", () => {
  it("leaves native routes and unknown routes without the flag untouched", () => {
    for (const [toolCalling, optIn] of [
      ["yes", false],
      ["yes", true],
      [undefined, false],
    ] as const) {
      const { provider } = scripted(["hi"], toolCalling);
      const { adapted, notices } = adapt(provider, optIn);
      expect(adapted).toBe(provider);
      expect(notices).toEqual([]);
    }
  });

  it("adapts a route without tool calling, and an unknown one that opts in, with one notice", async () => {
    for (const [toolCalling, optIn] of [
      ["no", false],
      [undefined, true],
    ] as const) {
      const { provider, requests } = scripted([ACTION], toolCalling);
      const { adapted, notices } = adapt(provider, optIn);
      const reply = await adapted.generate(ask());
      expect(reply.toolCalls).toMatchObject([
        { name: "file_read", arguments: { path: "needle.txt" } },
      ]);
      expect(requests[0]!.tools).toEqual([]);
      expect(adapted.stream).toBeUndefined();
      expect(notices).toEqual(["Text tool-calling active for local; responses will not stream."]);
    }
  });

  it("takes a reply without the format as the answer, in one model call", async () => {
    const { provider, requests } = scripted(["Hello! How can I help?"], "no");
    const reply = await adapt(provider).adapted.generate(ask());
    expect(reply).toMatchObject({ content: "Hello! How can I help?", usage: { totalTokens: 15 } });
    expect(reply.toolCalls).toBeUndefined();
    expect(requests).toHaveLength(1);
  });

  it.each([
    ["a YAML action: key", YAML_ANSWER, YAML_ANSWER],
    ["a to-do line", TODO_ANSWER, TODO_ANSWER],
    [
      "a leading thought",
      "Thought: the user greets me.\nHello! How can I help?",
      "Hello! How can I help?",
    ],
    ["only a thought", "Thought: nothing to add.\n", "Thought: nothing to add."],
    ["a final answer with a YAML action: key", `Final Answer: ${YAML_ANSWER}`, YAML_ANSWER],
    ["an action of none before the final answer", "Action: none\nFinal Answer: Hello!", "Hello!"],
  ])("shows a reply with %s as the answer, in one model call", async (_name, reply, answer) => {
    const { provider, requests } = scripted([reply], "no");
    const response = await adapt(provider).adapted.generate(ask());
    expect(response.content).toBe(answer);
    expect(response.toolCalls).toBeUndefined();
    expect(requests).toHaveLength(1);
  });

  // Core's parser refuses a reply over 64,000 characters.
  it.each([
    ["just under the parser's limit", "", 63_990],
    ["over it", "", 70_000],
    ["over it, after a final answer label", "Thought: done.\nFinal Answer: ", 70_000],
  ])("keeps the whole of a long answer %s, in one model call", async (_name, label, length) => {
    const answer = `Start ${"x".repeat(length - 10)} end`;
    const { provider, requests } = scripted([label + answer], "no");
    const response = await adapt(provider).adapted.generate(ask());
    expect(response.content === answer).toBe(true);
    expect(response.usage).toMatchObject({ totalTokens: 15 });
    expect(requests).toHaveLength(1);
  });

  it("shows the answer to a re-ask, and never an earlier answer in place of a tool call", async () => {
    const reasked = scripted(["Action: nope\nAction Input: {}", "Hello!"], "no");
    const reply = await adapt(reasked.provider).adapted.generate(ask());
    expect(reply).toMatchObject({ content: "Hello!", usage: { totalTokens: 30 } });

    const { adapted } = adapt(scripted(["Hello!", ACTION], "no").provider);
    expect((await adapted.generate(ask())).content).toBe("Hello!");
    expect(await adapted.generate(ask())).toMatchObject({
      content: "",
      toolCalls: [{ name: "file_read" }],
    });
  });

  it("gives the calls of two turns different ids, though history keeps only text", async () => {
    const { adapted } = adapt(scripted([ACTION], "no").provider);
    const mapped = adapted[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]!((inner) => inner);
    const ids: string[] = [];
    for (const provider of [adapted, adapted, mapped])
      ids.push((await provider.generate(ask())).toolCalls![0]!.id);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(id).toMatch(/^react_[0-9a-f]{32}$/);
  });

  it("still refuses a tool that was not offered instead of running or printing it", async () => {
    const { provider, requests } = scripted(["Action: shell_exec\nAction Input: {}"], "no");
    await expect(adapt(provider).adapted.generate(ask())).rejects.toMatchObject({
      code: "unknown_tool",
    });
    expect(requests).toHaveLength(3);
  });

  it("does not touch a request without tools, nor a declined reply", async () => {
    const plain = scripted(["No tools here."], "no");
    const request = ask([]);
    expect((await adapt(plain.provider).adapted.generate(request)).content).toBe("No tools here.");
    expect(plain.requests).toEqual([request]);

    const declined = { content: "", decline: { reason: "refusal" } } as unknown as ModelResponse;
    const refusing = scripted([declined], "no");
    expect(await adapt(refusing.provider).adapted.generate(ask())).toMatchObject(declined);
  });

  it("keeps every re-ask visible to a budget that maps the physical provider", async () => {
    const { provider } = scripted(["Action: nope\nAction Input: {}", ACTION, "Plain."], "no");
    const { adapted } = adapt(provider);
    let calls = 0;
    const metered = adapted[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]!((inner) => ({
      ...inner,
      generate: (request) => {
        calls += 1;
        return inner.generate(request);
      },
    }));
    expect((await metered.generate(ask())).toolCalls?.[0]?.name).toBe("file_read");
    expect(calls).toBe(2);
    expect((await metered.generate(ask([]))).content).toBe("Plain.");
    expect(calls).toBe(3);
  });
});
