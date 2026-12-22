import { describe, expect, it } from "vitest";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime, type OmegaRuntimeOptions, type RuntimePendingToolTurn } from "./runtime.js";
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
