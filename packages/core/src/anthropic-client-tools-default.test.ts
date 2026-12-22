import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import {
  AnthropicMessagesProvider,
  createBaselineBashTools,
  createOmega,
  type AgentSpec,
  type AnthropicMessagesOptions,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelToolSchema
} from "./index.js";

// Anthropic's typed client tools are ON by default on the models the Claude docs list for them ("Bash tool" and "Text
// editor tool": Claude Opus/Sonnet/Haiku 4.5 and later, the Claude 5 family). Omega's `shell` goes out as
// `{ type: "bash_20250124", name: "bash" }` and `edit_file` as `{ type: "text_editor_20250728", name:
// "str_replace_based_edit_tool" }`, whose commands are view (path, view_range), str_replace (path, old_str, new_str),
// create (path, file_text) and insert (path, insert_line, insert_text); 20250728 has no undo_edit. A call still runs as
// an Omega tool through its own approval, permission and sandbox path.

const SUPPORTED = "claude-sonnet-4-5-20250929";

const shell: ModelToolSchema = {
  name: "shell",
  description: "Run a bash command line.",
  inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false }
};
const editFile: ModelToolSchema = {
  name: "edit_file",
  description: "Replace selected text in a file.",
  inputSchema: { type: "object", properties: { path: { type: "string" }, oldString: { type: "string" }, newString: { type: "string" } }, required: ["path"] }
};
const fileRead: ModelToolSchema = { name: "file_read", description: "Read a file.", inputSchema: { type: "object", properties: { path: { type: "string" } } } };
const fileWrite: ModelToolSchema = { name: "file_write", description: "Write a file.", inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } } };
const notes: ModelToolSchema = { name: "notes.save", description: "Save a note.", inputSchema: { type: "object", properties: { id: { type: "string" } } } };
const tool = (name: string): ModelToolSchema => ({ name, description: `The ${name} tool.`, inputSchema: { type: "object", properties: {} } });

const BASH = { type: "bash_20250124", name: "bash" };
const EDITOR = { type: "text_editor_20250728", name: "str_replace_based_edit_tool" };
const plain = (schema: ModelToolSchema) => ({ name: schema.name.replace(".", "_"), description: schema.description, input_schema: schema.inputSchema });
// A function tool whose schema the API can enforce goes out with `strict: true` (a closed object stays as it is).
const strictPlain = (schema: ModelToolSchema) => ({ ...plain(schema), strict: true });

function request(tools: readonly ModelToolSchema[], messages?: Message[]): ModelRequest {
  return {
    agent: { id: "a", name: "A", instructions: "Help.", model: "test" },
    messages: messages ?? [{ role: "user", content: "fix it" }],
    modalities: ["text"],
    tools: [...tools]
  };
}

function sse(events: readonly Record<string, unknown>[]): Response {
  return new Response(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  });
}

function turnEvents(blocks: readonly Record<string, unknown>[], stopReason: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [{ type: "message_start", message: { id: "msg_1", model: "m", usage: { input_tokens: 1, output_tokens: 0 } } }];
  blocks.forEach((block, index) => {
    if (block.type === "text") {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
    } else {
      events.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } });
      events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push({ type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 1 } });
  events.push({ type: "message_stop" });
  return events;
}

function anthropic(options: Record<string, unknown> = {}, turns: Record<string, unknown>[][] = [[{ type: "text", text: "done" }]]) {
  const bodies: Record<string, unknown>[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    const content = turns[Math.min(bodies.length - 1, turns.length - 1)]!;
    const stopReason = content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn";
    if (body.stream) return sse(turnEvents(content, stopReason));
    return Response.json({ id: "msg_1", model: "m", role: "assistant", content, stop_reason: stopReason, usage: { input_tokens: 1, output_tokens: 1 } });
  });
  const provider = new AnthropicMessagesProvider({ id: "anthropic", model: SUPPORTED, authMode: "apiKey", token: () => "unused", fetch, fineGrainedToolStreaming: false, promptCacheTtl: false, contextManagement: false, serverTools: {}, ...options } as AnthropicMessagesOptions);
  return { provider, bodies };
}

async function invoke(provider: ModelProvider, input: ModelRequest, stream: boolean): Promise<ModelResponse> {
  if (!stream) return provider.generate(input);
  let response: ModelResponse | undefined;
  for await (const event of provider.stream!(input)) if (event.kind === "model.stream.completed") response = event.response;
  return response!;
}

const wireTools = (body: Record<string, unknown> | undefined) => body?.tools as Record<string, unknown>[] | undefined;
// A first request that offers tools caches its prefix: the last tool loaded up front carries the breakpoint.
const marked = (list: readonly Record<string, unknown>[]) =>
  list.map((entry, index) => (index === list.length - 1 ? { ...entry, cache_control: { type: "ephemeral" } } : entry));
const editorCall = (input: Record<string, unknown>) => [[{ type: "tool_use", id: "toolu_01", name: "str_replace_based_edit_tool", input }]];

for (const stream of [false, true]) {
  const mode = stream ? "stream" : "generate";

  describe(`Anthropic ${mode} typed client tools by default`, () => {
    it("on a supported model, shell goes out as the typed bash tool and edit_file as the typed text editor, in place", async () => {
      const { provider, bodies } = anthropic();
      await invoke(provider, request([notes, shell, editFile]), stream);
      expect(wireTools(bodies[0])).toEqual(marked([plain(notes), BASH, EDITOR]));
    });

    it("covers the Claude 4.5+ and Claude 5 ids, on the API and on Bedrock / Vertex ids", async () => {
      for (const model of ["claude-opus-4-5-20251101", "claude-haiku-4-5-20251001", "claude-opus-4-8", "claude-opus-5-5", "claude-fable-5-2",
        "anthropic.claude-sonnet-4-5-20250929-v1:0", "claude-sonnet-4-6@20260101", "claude-mythos-preview"]) {
        const { provider, bodies } = anthropic({ model });
        await invoke(provider, request([shell, editFile]), stream);
        expect(wireTools(bodies[0]), model).toEqual(marked([BASH, EDITOR]));
      }
    });

    it("(control) a model the docs do not list sends plain JSON-schema tools, as before", async () => {
      for (const model of ["claude-sonnet-4-20250514", "claude-opus-4-1-20250805", "claude-3-7-sonnet-20250219", "test", "gpt-4o"]) {
        const { provider, bodies } = anthropic({ model });
        await invoke(provider, request([shell, editFile]), stream);
        expect(wireTools(bodies[0]), model).toEqual(marked([plain(shell), plain(editFile)]));
      }
    });

    it("defaults only toward Anthropic's own API, or a server declared to honour its controls; an explicit entry goes anywhere", async () => {
      const gateway = anthropic({ baseUrl: "https://gateway.example.test" });
      await invoke(gateway.provider, request([shell, editFile]), stream);
      expect(wireTools(gateway.bodies[0])).toEqual(marked([plain(shell), plain(editFile)]));
      const declared = anthropic({ baseUrl: "https://gateway.example.test", toolChoiceControls: true });
      await invoke(declared.provider, request([shell, editFile]), stream);
      expect(wireTools(declared.bodies[0])).toEqual(marked([BASH, EDITOR]));
      const explicit = anthropic({ baseUrl: "https://gateway.example.test", clientTools: { shell: "bash_20250124" } });
      await invoke(explicit.provider, request([shell, editFile]), stream);
      expect(wireTools(explicit.bodies[0])).toEqual(marked([BASH, plain(editFile)]));
    });

    it("clientTools: false opts out of both; { shell: false } opts out of one", async () => {
      const off = anthropic({ clientTools: false });
      await invoke(off.provider, request([shell, editFile]), stream);
      expect(wireTools(off.bodies[0])).toEqual(marked([strictPlain(shell), plain(editFile)]));
      const one = anthropic({ clientTools: { shell: false } });
      await invoke(one.provider, request([shell, editFile]), stream);
      expect(wireTools(one.bodies[0])).toEqual(marked([strictPlain(shell), EDITOR]));
    });

    it("an explicit clientTools wins, on any model", async () => {
      const { provider, bodies } = anthropic({ model: "test", clientTools: { shell: "bash_20250124" } });
      await invoke(provider, request([shell, editFile]), stream);
      expect(wireTools(bodies[0])).toEqual(marked([BASH, plain(editFile)]));
    });

    it("a default mapping whose wire name another tool takes stays plain (no error); an explicit one is refused", async () => {
      const { provider, bodies } = anthropic();
      await invoke(provider, request([shell, tool("bash"), editFile]), stream);
      expect(wireTools(bodies[0])!.map((entry) => entry.type ?? entry.name)).toEqual(["shell", "bash", "text_editor_20250728"]);
      const explicit = anthropic({ clientTools: { edit_file: "text_editor_20250728" } });
      await expect(invoke(explicit.provider, request([editFile, tool("str_replace_based_edit_tool")]), stream))
        .rejects.toThrow(/"str_replace_based_edit_tool".*"edit_file".*wire name/s);
      expect(explicit.bodies).toHaveLength(0);
    });

    it("a tool that only takes the name (shell without a command field) is not mapped by default", async () => {
      const other: ModelToolSchema = { name: "shell", description: "A sea shell.", inputSchema: { type: "object", properties: { species: { type: "string" } } } };
      const { provider, bodies } = anthropic();
      await invoke(provider, request([other]), stream);
      expect(wireTools(bodies[0])).toEqual(marked([plain(other)]));
    });

    it("str_replace comes back as an edit_file call with oldString / newString", async () => {
      const { provider } = anthropic({}, editorCall({ command: "str_replace", path: "a.py", old_str: "x = 1", new_str: "x = 2" }));
      const response = await invoke(provider, request([editFile]), stream);
      expect(response.toolCalls).toEqual([{ id: "toolu_01", name: "edit_file", arguments: { path: "a.py", oldString: "x = 1", newString: "x = 2" } }]);
    });

    it("native tool input rejects a structural protocol envelope", async () => {
      const { provider } = anthropic({}, [[{ type: "tool_use", id: "toolu_01", name: "bash", input: { name: "<|im_start|>assistant" } }]]);
      const response = await invoke(provider, request([shell]), stream);
      expect(response.toolCalls).toEqual([{
        id: "toolu_01",
        name: "shell",
        arguments: {},
        argumentsError: "arguments contain chat-template or tool-protocol control text; re-send the call without protocol markers"
      }]);
    });

    it("view comes back as a file_read call with line numbers and view_range as offset / limit, create as file_write", async () => {
      const tools = [editFile, fileRead, fileWrite];
      const whole = await invoke(anthropic({}, editorCall({ command: "view", path: "a.py" })).provider, request(tools), stream);
      expect(whole.toolCalls).toEqual([{ id: "toolu_01", name: "file_read", arguments: { path: "a.py", lineNumbers: true } }]);
      const range = await invoke(anthropic({}, editorCall({ command: "view", path: "a.py", view_range: [10, 20] })).provider, request(tools), stream);
      expect(range.toolCalls![0]!.arguments).toEqual({ path: "a.py", lineNumbers: true, offset: 10, limit: 11 });
      const toEnd = await invoke(anthropic({}, editorCall({ command: "view", path: "a.py", view_range: [5, -1] })).provider, request(tools), stream);
      expect(toEnd.toolCalls![0]!.arguments).toEqual({ path: "a.py", lineNumbers: true, offset: 5 });
      const created = await invoke(anthropic({}, editorCall({ command: "create", path: "b.py", file_text: "print(1)\n" })).provider, request(tools), stream);
      expect(created.toolCalls).toEqual([{ id: "toolu_01", name: "file_write", arguments: { path: "b.py", content: "print(1)\n" } }]);
    });

    it("a command with no Omega tool in the request (view without file_read, insert) stays an edit_file call, which its input check refuses", async () => {
      const view = await invoke(anthropic({}, editorCall({ command: "view", path: "a.py" })).provider, request([editFile]), stream);
      expect(view.toolCalls).toEqual([{ id: "toolu_01", name: "edit_file", arguments: { command: "view", path: "a.py" } }]);
      const insert = { command: "insert", path: "a.py", insert_line: 0, insert_text: "# x\n" };
      const inserted = await invoke(anthropic({}, editorCall(insert)).provider, request([editFile, fileRead, fileWrite]), stream);
      expect(inserted.toolCalls).toEqual([{ id: "toolu_01", name: "edit_file", arguments: insert }]);
    });

    it("replays an edit_file call as the text editor's str_replace, and a failed edit's result as its error text", async () => {
      const { provider, bodies } = anthropic();
      const messages: Message[] = [
        { role: "user", content: "fix it" },
        { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "edit_file", arguments: { path: "a.py", oldString: "x", newString: "y" } }, { id: "t2", name: "edit_file", arguments: { path: "a.py", oldString: "y", newString: "z" } }] },
        { role: "tool", name: "edit_file", toolCallId: "t1", content: JSON.stringify({ ok: false, path: "a.py", error: "oldString not found (a.py)" }) },
        { role: "tool", name: "edit_file", toolCallId: "t2", content: JSON.stringify({ ok: true, path: "a.py" }) }
      ];
      await invoke(provider, request([editFile], messages), stream);
      const sent = bodies[0]!.messages as { content: Record<string, unknown>[] }[];
      expect(sent[1]!.content[0]).toEqual({ type: "tool_use", id: "t1", name: "str_replace_based_edit_tool", input: { command: "str_replace", path: "a.py", old_str: "x", new_str: "y" } });
      expect(sent[2]!.content[0]!.content).toBe("Error: oldString not found (a.py)");
      expect(sent[3]!.content[0]!.content).toBe(JSON.stringify({ ok: true, path: "a.py" }));
    });
  });
}

describe("typed text editor calls next to server tools and deferred tools", () => {
  const search = [
    { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "primes" } },
    { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [] }
  ];
  for (const [command, input, tools] of [
    ["str_replace", { command: "str_replace", path: "a.py", old_str: "x", new_str: "y" }, [editFile]],
    ["view", { command: "view", path: "a.py" }, [editFile, fileRead]]
  ] as const) {
    it(`a kept web search turn with a text editor ${command} goes back whole, server blocks included`, async () => {
      const use = { type: "tool_use", id: "toolu_01", name: "str_replace_based_edit_tool", input };
      const { provider, bodies } = anthropic({ serverTools: { webSearch: {} } }, [[...search, use], [{ type: "text", text: "done" }]]);
      const first = await provider.generate(request(tools));
      const messages: Message[] = [
        { role: "user", content: "fix it" },
        { role: "assistant", content: first.content ?? "", toolCalls: first.toolCalls },
        { role: "tool", name: first.toolCalls![0]!.name, toolCallId: "toolu_01", content: "ok" }
      ];
      await provider.generate(request(tools, messages));
      const sent = bodies[1]!.messages as { content: Record<string, unknown>[] }[];
      expect(sent[1]!.content.map((block) => block.type)).toEqual(["server_tool_use", "web_search_tool_result", "tool_use"]);
      expect(sent[1]!.content[2]).toEqual(use);
    });
  }

  it("stored native turns compare guarded arguments before keeping the provider blocks", async () => {
    const input = { command: "str_replace", path: "a.py", old_str: "x", new_str: "y", name: "<|im_start|>assistant" };
    const use = { type: "tool_use", id: "toolu_01", name: "str_replace_based_edit_tool", input };
    const { provider, bodies } = anthropic({ serverTools: { webSearch: {} } }, [[...search, use], [{ type: "text", text: "done" }]]);
    const first = await provider.generate(request([editFile]));
    const messages: Message[] = [
      { role: "user", content: "fix it" },
      { role: "assistant", content: first.content ?? "", toolCalls: first.toolCalls },
      { role: "tool", name: first.toolCalls![0]!.name, toolCallId: "toolu_01", content: "ok" }
    ];
    await provider.generate(request([editFile], messages));
    const sent = bodies[1]!.messages as { content: Record<string, unknown>[] }[];
    expect(sent[1]!.content[2]).toEqual(use);
  });

  it("view and create are not routed to a deferred file_read / file_write: the call stays edit_file", async () => {
    const tools = [editFile, { ...fileRead, deferLoading: true }, { ...fileWrite, deferLoading: true }];
    const view = await anthropic({ toolSearch: "bm25" }, editorCall({ command: "view", path: "a.py" })).provider.generate(request(tools));
    expect(view.toolCalls).toEqual([{ id: "toolu_01", name: "edit_file", arguments: { command: "view", path: "a.py" } }]);
    const create = await anthropic({ toolSearch: "bm25" }, editorCall({ command: "create", path: "b.py", file_text: "1" })).provider.generate(request(tools));
    expect(create.toolCalls![0]!.name).toBe("edit_file");
  });
});

describe("hard budgets count the typed tools' own prompt tokens", () => {
  it("reserves the documented 325 (bash) and 974 (text editor) input tokens a typed tool adds, and nothing for plain tools", () => {
    const estimate = (options: Record<string, unknown>) => anthropic({ strictTools: false, ...options }).provider.hardBudget!.estimateInputTokens!(request([shell, editFile]));
    expect(estimate({}) - estimate({ clientTools: false })).toBe(325 + 974 - JSON.stringify([plain(shell), plain(editFile)]).length + JSON.stringify([BASH, EDITOR]).length);
  });
});

describe("default typed client tools run through the Omega tool path", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "omega-client-tools-default-")); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  async function runWith(approved: boolean) {
    writeFileSync(join(root, "a.txt"), "x = 1\n");
    const call = [{ type: "tool_use", id: "toolu_01", name: "str_replace_based_edit_tool", input: { command: "str_replace", path: "a.txt", old_str: "x = 1", new_str: "x = 2" } }];
    const { provider, bodies } = anthropic({}, [call, [{ type: "text", text: "done" }]]);
    const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "anthropic", tools: ["edit_file"], sandbox: { mode: "local", root } };
    const approvals: string[] = [];
    const app = createOmega({
      providers: [provider], memory: new InMemoryMemoryStore(), tools: createBaselineBashTools(), agents: [agent], defaultAgent: "a",
      approveTool: (toolCall) => { approvals.push(toolCall.toolName); return { approved, reason: approved ? "ok" : "denied in test" }; }
    });
    await app.run("go");
    return { bodies, approvals };
  }

  it("a text editor str_replace is approved by edit_file's own policy, then edits the file", async () => {
    const { bodies, approvals } = await runWith(true);
    expect(wireTools(bodies[0])!.find((entry) => entry.name === "str_replace_based_edit_tool")).toEqual({ ...EDITOR, cache_control: { type: "ephemeral" } });
    expect(approvals).toEqual(["edit_file"]);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("x = 2\n");
  });

  it("a denied approval stays denied: the file is unchanged", async () => {
    const { approvals } = await runWith(false);
    expect(approvals).toEqual(["edit_file"]);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("x = 1\n");
  });
});
