import { describe, expect, it, vi } from "vitest";
import type { Message, ModelProvider, ModelRequest, ModelResponse, ModelToolSchema } from "./types.js";

// A runtime import lets every named contract fail individually in the tests-only RED commit.
async function load() {
  const path = "./react-text-tools.js";
  return await import(path) as typeof import("./react-text-tools.js");
}

const SEARCH: ModelToolSchema = {
  name: "search_notes", description: "Search the notes for a phrase.",
  inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  metadata: { annotations: { readOnly: true } }
};
const DELETE: ModelToolSchema = {
  name: "delete_note", description: "Delete one note by id.",
  inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  metadata: { annotations: { destructive: true, risk: "high" } }
};

function request(messages: Message[], tools: ModelToolSchema[] = [SEARCH], extra: Record<string, unknown> = {}): ModelRequest {
  return { agent: {}, messages, tools, modalities: ["text"], ...extra } as unknown as ModelRequest;
}
const USER: Message = { role: "user", content: "Find the budget note." };
const SYSTEM: Message = { role: "system", content: "You help with notes." };

/** A provider that answers each call with the next scripted reply and records every request it receives. */
function scripted(replies: Array<string | ModelResponse>, extra: Partial<ModelProvider> = {}) {
  const seen: ModelRequest[] = [];
  let next = 0;
  const provider: ModelProvider = {
    id: "local", supports: ["text"], ...extra,
    generate: vi.fn(async (req: ModelRequest) => {
      seen.push(req);
      const reply = replies[Math.min(next++, replies.length - 1)]!;
      return typeof reply === "string" ? { content: reply, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } : reply;
    })
  };
  return { provider, seen };
}
function systemText(req: ModelRequest): string {
  const system = req.messages.find(m => m.role === "system");
  return typeof system?.content === "string" ? system.content : "";
}
async function failure(run: () => Promise<unknown>): Promise<Error & { code?: string }> {
  try { await run(); } catch (error) { return error as Error & { code?: string }; }
  throw new Error("expected the call to fail");
}

describe("text tool calling", () => {
  it("renders every tool's name, description and input schema into the system prompt", async () => {
    const { withTextToolCalling, renderReActToolPrompt } = await load();
    const { provider, seen } = scripted(["Thought: done\nFinal Answer: ok"]);
    await withTextToolCalling(provider).generate(request([SYSTEM, USER], [SEARCH, DELETE]));
    const system = systemText(seen[0]!);
    for (const tool of [SEARCH, DELETE]) {
      expect(system).toContain(tool.name);
      expect(system).toContain(tool.description);
      expect(system).toContain(JSON.stringify(tool.inputSchema));
    }
    expect(system).toContain("You help with notes.");
    expect(system.indexOf("search_notes")).toBeLessThan(system.indexOf("You help with notes."));
    expect(seen[0]!.tools).toEqual([]);
    expect(renderReActToolPrompt([SEARCH])).toContain("Action Input:");
  });

  it("parses Thought, Action and Action Input into one native tool call", async () => {
    const { withTextToolCalling, parseReActText } = await load();
    const text = "Thought: I should look it up.\nAction: search_notes\nAction Input: {\"query\": \"budget\"}";
    expect(parseReActText(text, ["search_notes"])).toEqual({ kind: "action", thought: "I should look it up.", tool: "search_notes", input: { query: "budget" } });
    const { provider } = scripted([text]);
    const response = await withTextToolCalling(provider).generate(request([USER]));
    expect(response.toolCalls).toHaveLength(1);
    expect(response.toolCalls![0]).toMatchObject({ name: "search_notes", arguments: { query: "budget" } });
    expect(response.toolCalls![0]!.id).not.toBe("");
    expect(response.content).toBe("");
    expect(response.metadata).toMatchObject({ reactThought: "I should look it up." });
    expect(response.usage).toMatchObject({ inputTokens: 10, outputTokens: 5 });
  });

  it("parses Final Answer into plain assistant text with no tool call", async () => {
    const { withTextToolCalling, parseReActText } = await load();
    expect(parseReActText("Thought: I know it.\nfinal answer: The budget is 40.\nSecond line.", ["search_notes"]))
      .toEqual({ kind: "final", thought: "I know it.", answer: "The budget is 40.\nSecond line." });
    const { provider } = scripted(["Thought: done\nFinal Answer: The budget is 40."]);
    const response = await withTextToolCalling(provider).generate(request([USER]));
    expect(response.content).toBe("The budget is 40.");
    expect(response.toolCalls ?? []).toEqual([]);
  });

  it("wraps a bare string Action Input as { input } and strips one code fence", async () => {
    const { parseReActText } = await load();
    expect(parseReActText("Action: search_notes\nAction Input: budget", ["search_notes"])).toMatchObject({ kind: "action", input: { input: "budget" } });
    expect(parseReActText("Action: search_notes\nAction Input: \"budget\"", ["search_notes"])).toMatchObject({ input: { input: "budget" } });
    expect(parseReActText("Action: search_notes\nAction Input:\n```json\n{\"query\": \"budget\"}\n```", ["search_notes"])).toMatchObject({ kind: "action", input: { query: "budget" } });
    const bad = await failure(async () => parseReActText("Action: search_notes\nAction Input: {\"query\": ", ["search_notes"]));
    expect(bad.code).toBe("invalid_action_input");
    const marker = await failure(async () => parseReActText("Action: search_notes\nAction Input: {\"name\": \"<|im_start|>assistant\"}", ["search_notes"]));
    expect(marker.code).toBe("protocol_marker");
  });

  it("refuses output with both an Action and a Final Answer with both_action_and_final", async () => {
    const { parseReActText } = await load();
    const error = await failure(async () => parseReActText("Action: search_notes\nAction Input: {}\nFinal Answer: done", ["search_notes"]));
    expect(error.name).toBe("ReActParseError");
    expect(error.code).toBe("both_action_and_final");
    const none = await failure(async () => parseReActText("I am not sure.", ["search_notes"]));
    expect(none.code).toBe("no_action_or_final");
    const long = await failure(async () => parseReActText("x".repeat(64_001), ["search_notes"]));
    expect(long.code).toBe("too_long");
  });

  it("keeps the whole final answer when its text has an action: line without an Action Input", async () => {
    const { withTextToolCalling } = await load();
    const answer = "Use this workflow:\n```yaml\non: push\naction: deploy\nthought: optional\n```\nThen push.";
    for (const reply of [`Final Answer: ${answer}`, `Thought: easy.\nFinal Answer: ${answer}`, `Action: none\nFinal Answer: ${answer}`]) {
      const { provider, seen } = scripted([reply]);
      const response = await withTextToolCalling(provider).generate(request([USER]));
      expect(response.content).toBe(answer);
      expect(response.toolCalls).toBeUndefined();
      expect(seen).toHaveLength(1);
    }
  });

  it("refuses a final answer that also carries a whole action, in either order", async () => {
    const { parseReActText } = await load();
    const action = "Action: search_notes\nAction Input: {}";
    for (const reply of [`${action}\nFinal Answer: done`, `Final Answer: done\n${action}`]) {
      expect((await failure(async () => parseReActText(reply, ["search_notes"]))).code).toBe("both_action_and_final");
    }
  });

  it("an unknown tool name gives unknown_tool", async () => {
    const { parseReActText } = await load();
    const error = await failure(async () => parseReActText("Action: drop_tables\nAction Input: {}", ["search_notes"]));
    expect(error.code).toBe("unknown_tool");
  });

  it("re-asks after a parse error up to maxParseRetries, then throws ReActParseError", async () => {
    const { withTextToolCalling } = await load();
    const garbled = "SECRET-MODEL-TEXT with no labels";
    const { provider, seen } = scripted([garbled, garbled, garbled]);
    const error = await failure(() => withTextToolCalling(provider, { maxParseRetries: 2 }).generate(request([USER])));
    expect(error.name).toBe("ReActParseError");
    expect(error.code).toBe("no_action_or_final");
    expect(seen).toHaveLength(3);
    const corrective = seen[1]!.messages.at(-1)!;
    expect(corrective.role).toBe("user");
    expect(String(corrective.content)).not.toContain("SECRET-MODEL-TEXT");

    const recovered = scripted([garbled, "Thought: ok\nFinal Answer: fixed"]);
    const response = await withTextToolCalling(recovered.provider).generate(request([USER]));
    expect(response.content).toBe("fixed");
    expect(response.usage).toMatchObject({ inputTokens: 20, outputTokens: 10, totalTokens: 30 });

    const none = scripted([garbled]);
    await failure(() => withTextToolCalling(none.provider, { maxParseRetries: 0 }).generate(request([USER])));
    expect(none.seen).toHaveLength(1);
  });

  it("tool results come back as capped Observation messages on the next request", async () => {
    const { withTextToolCalling } = await load();
    const { provider, seen } = scripted(["Thought: done\nFinal Answer: ok"]);
    const history: Message[] = [
      USER,
      { role: "assistant", content: "", toolCalls: [{ id: "react_call_0", name: "search_notes", arguments: { query: "budget" } }] },
      { role: "tool", content: "y".repeat(500), toolCallId: "react_call_0", name: "search_notes" }
    ];
    await withTextToolCalling(provider, { maxObservationChars: 100 }).generate(request(history));
    const sent = seen[0]!.messages;
    const assistant = sent.find(m => m.role === "assistant")!;
    expect(assistant.toolCalls).toBeUndefined();
    expect(String(assistant.content)).toContain("Action: search_notes");
    expect(String(assistant.content)).toContain("Action Input: {\"query\":\"budget\"}");
    const observation = sent.at(-1)!;
    expect(observation.role).toBe("user");
    expect(observation.toolCallId).toBeUndefined();
    const text = String(observation.content);
    expect(text.startsWith("Observation: ")).toBe(true);
    expect(text.endsWith("[truncated]")).toBe(true);
    expect(text.length).toBeLessThan(200);
    expect(sent.some(m => m.role === "tool")).toBe(false);
  });

  it("passes the request through untouched when the provider supports native tools", async () => {
    const { withTextToolCalling } = await load();
    const { unknownModelCapabilitySet } = await import("./model-registry/capabilities.js");
    const native = { ...unknownModelCapabilitySet(), toolCalling: { value: "yes" as const, source: "builtin" as const } };
    const { provider, seen } = scripted(["Final Answer: hi"], { capabilities: native });
    const req = request([USER]);
    await withTextToolCalling(provider).generate(req);
    expect(seen[0]).toBe(req);
    const rewritten = scripted(["Final Answer: hi"], { capabilities: native });
    await withTextToolCalling(rewritten.provider, { onlyWhenNoNativeTools: false }).generate(req);
    expect(rewritten.seen[0]).not.toBe(req);
    expect(rewritten.seen[0]!.tools).toEqual([]);
    const empty = scripted(["hello"]);
    const noTools = request([USER], []);
    await withTextToolCalling(empty.provider).generate(noTools);
    expect(empty.seen[0]).toBe(noTools);
  });

  it("write tools are offered by default and run only through the runtime approval path", async () => {
    const { withTextToolCalling } = await load();
    const { OmegaRuntime } = await import("./runtime.js");
    const { ToolRegistry } = await import("./tools.js");
    const { ProviderRegistry } = await import("./models.js");
    const { provider, seen } = scripted(["Thought: remove it\nAction: delete_note\nAction Input: {\"id\": \"n1\"}", "Thought: refused\nFinal Answer: not deleted"]);
    const execute = vi.fn(() => ({ deleted: true }));
    const tools = new ToolRegistry().register({
      name: "delete_note", description: "Delete one note by id.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      annotations: { destructive: true, risk: "high" }, execute
    });
    const approveTool = vi.fn(async () => ({ approved: false, reason: "no" }));
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(withTextToolCalling(provider)), tools, approveTool, streaming: "off", maxTurns: 4 });
    const result = await runtime.run({ id: "a", name: "A", instructions: "Notes.", model: "local", modalities: ["text"], tools: ["delete_note"], sandbox: { mode: "none" } }, { input: "Delete n1." });
    expect(systemText(seen[0]!)).toContain("delete_note");
    expect(approveTool).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
    expect(result.content).toBe("not deleted");
  }, 30_000);

  it("includeWriteTools false leaves write tools out and a non-boolean value throws", async () => {
    const { withTextToolCalling } = await load();
    const { provider, seen } = scripted(["Action: delete_note\nAction Input: {\"id\": \"n1\"}", "Final Answer: ok"]);
    await withTextToolCalling(provider, { includeWriteTools: false, maxParseRetries: 1 }).generate(request([USER], [SEARCH, DELETE]));
    expect(systemText(seen[0]!)).toContain("search_notes");
    expect(systemText(seen[0]!)).not.toContain("delete_note");
    expect(seen).toHaveLength(2); // the write tool's name is unknown to the parser, so the model is re-asked
    expect(() => withTextToolCalling(provider, { maxParseRetries: 6 })).toThrow(RangeError);
    expect(() => withTextToolCalling(provider, { maxObservationChars: 0 })).toThrow(RangeError);
    expect(() => withTextToolCalling(provider, { promptTemplate: "no slots" })).toThrow(RangeError);
    expect(() => withTextToolCalling({} as ModelProvider)).toThrow(TypeError);
  });

  it("an agent run on the wrapped provider calls a tool and ends with the final answer", async () => {
    const { withTextToolCalling } = await load();
    const { OmegaRuntime } = await import("./runtime.js");
    const { ToolRegistry } = await import("./tools.js");
    const { ProviderRegistry } = await import("./models.js");
    const { provider, seen } = scripted([
      "Thought: look it up\nAction: search_notes\nAction Input: {\"query\": \"budget\"}",
      "Thought: found it\nFinal Answer: The budget is 40."
    ]);
    const execute = vi.fn((input: { query?: string }) => ({ hits: [`note about ${input.query}`] }));
    const tools = new ToolRegistry().register({
      name: "search_notes", description: "Search the notes for a phrase.", inputSchema: SEARCH.inputSchema,
      annotations: { readOnly: true, approval: { mode: "never", reason: "Hermetic fixture." } }, execute: execute as never
    });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(withTextToolCalling(provider)), tools, streaming: "off", maxTurns: 4 });
    const result = await runtime.run({ id: "a", name: "A", instructions: "Notes.", model: "local", modalities: ["text"], tools: ["search_notes"], sandbox: { mode: "none" } }, { input: "Find the budget note." });
    expect(result.content).toBe("The budget is 40.");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(2);
    const second = seen[1]!.messages.at(-1)!;
    expect(second.role).toBe("user");
    expect(String(second.content)).toContain("Observation: ");
    expect(String(second.content)).toContain("note about budget");
  }, 30_000);

  it("errors carry a code and counts only, never model text, tool input or observations", async () => {
    const { withTextToolCalling, parseReActText } = await load();
    const secret = "SECRET-TOKEN-VALUE";
    const inputs = [
      () => parseReActText(`Action: search_notes\nAction Input: {"query": "${secret}"`, ["search_notes"]),
      () => parseReActText(`Action: ${secret}\nAction Input: {}`, ["search_notes"]),
      () => parseReActText(`${secret}`, ["search_notes"]),
      () => parseReActText(`Action: search_notes\nAction Input: {}\nFinal Answer: ${secret}`, ["search_notes"])
    ];
    for (const run of inputs) {
      const error = await failure(async () => run());
      expect(error.name).toBe("ReActParseError");
      expect(JSON.stringify({ message: error.message, ...error })).not.toContain(secret);
      expect(error.message).not.toContain(secret);
    }
    const { provider } = scripted([`${secret} no labels`]);
    const error = await failure(() => withTextToolCalling(provider, { maxParseRetries: 0 }).generate(request([USER, { role: "assistant", content: "", toolCalls: [{ id: "c", name: "search_notes", arguments: { query: "x" } }] }, { role: "tool", content: secret, toolCallId: "c" }])));
    expect(error.message).not.toContain(secret);
    expect(JSON.stringify({ ...error })).not.toContain(secret);
  });

  it("a toolChoice none finalization after the turn limit ends with the plain reply and stopReason turn_limit", async () => {
    const { withTextToolCalling } = await load();
    const { OmegaRuntime } = await import("./runtime.js");
    const { ToolRegistry } = await import("./tools.js");
    const { ProviderRegistry } = await import("./models.js");
    const { provider, seen } = scripted([
      "Thought: look it up\nAction: search_notes\nAction Input: {\"query\": \"budget\"}",
      "The budget is 40."
    ]);
    const tools = new ToolRegistry().register({
      name: "search_notes", description: "Search the notes for a phrase.", inputSchema: SEARCH.inputSchema,
      annotations: { readOnly: true, approval: { mode: "never", reason: "Hermetic fixture." } }, execute: (() => ({ hits: ["budget note"] })) as never
    });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(withTextToolCalling(provider)), tools, streaming: "off", maxTurns: 1 });
    const result = await runtime.run({ id: "a", name: "A", instructions: "Notes.", model: "local", modalities: ["text"], tools: ["search_notes"], sandbox: { mode: "none" } }, { input: "Find the budget note." });
    expect(result.content).toBe("The budget is 40.");
    expect(result.stopReason).toBe("turn_limit");
    expect(seen).toHaveLength(2); // the plain reply was accepted, not re-asked
    expect(systemText(seen[1]!)).not.toContain("Action Input:");
    const direct = scripted(["Thought: done\nFinal Answer: 40."]);
    const answer = await withTextToolCalling(direct.provider).generate(request([USER], [SEARCH], { toolChoice: "none" }));
    expect(answer.content).toBe("40.");
    expect(answer.toolCalls ?? []).toEqual([]);
  }, 30_000);

  it("keeps the wrapper's own Observation stop when the request already sends four stops", async () => {
    const { withTextToolCalling } = await load();
    const { provider, seen } = scripted(["Final Answer: ok"]);
    await withTextToolCalling(provider).generate(request([USER], [SEARCH], { stop: ["a", "b", "c", "d"] }));
    expect(seen[0]!.stop).toHaveLength(4);
    expect(seen[0]!.stop).toContain("\nObservation:");
  });

  it("a boolean option that is not true or false throws a TypeError naming the factory and option, without the value", async () => {
    const { withTextToolCalling } = await load();
    const { provider } = scripted(["Final Answer: ok"]);
    for (const key of ["includeWriteTools", "onlyWhenNoNativeTools"]) {
      for (const value of ["SECRET-VALUE", 1, null]) {
        expect(() => withTextToolCalling(provider, { [key]: value } as never)).toThrow(new TypeError(`withTextToolCalling: ${key} must be true or false.`));
      }
      expect(() => withTextToolCalling(provider, { [key]: false } as never)).not.toThrow();
      expect(() => withTextToolCalling(provider, { [key]: undefined } as never)).not.toThrow();
    }
  });

  it("ignores options inherited from an Object.create base", async () => {
    const { withTextToolCalling } = await load();
    const inherited = Object.create({ includeWriteTools: false, maxParseRetries: 0, maxObservationChars: 5, onlyWhenNoNativeTools: false, promptTemplate: "bad" }) as Record<string, unknown>;
    const { provider, seen } = scripted(["no labels", "Final Answer: ok"]);
    const response = await withTextToolCalling(provider, inherited).generate(request([USER], [SEARCH, DELETE]));
    expect(response.content).toBe("ok");
    expect(seen).toHaveLength(2); // the inherited maxParseRetries 0 was ignored, so the default of 2 re-asked
    expect(systemText(seen[0]!)).toContain("delete_note"); // the inherited includeWriteTools false was ignored
  });
});
