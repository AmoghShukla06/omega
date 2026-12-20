import { describe, expect, it } from "vitest";
import { toolCallArguments } from "./tool-call-arguments.js";

describe("toolCallArguments", () => {
  it("parses JSON object text, and keeps an object as it is", () => {
    expect(toolCallArguments("{\"path\":\"src\"}")).toEqual({ arguments: { path: "src" } });
    const sent = { path: "src" };
    expect(toolCallArguments(sent)).toEqual({ arguments: sent });
    expect(toolCallArguments(sent).arguments).toBe(sent);
  });

  it("reads no value, empty text and whitespace as no arguments, not an error", () => {
    for (const value of [undefined, "", " \n"]) expect(toolCallArguments(value)).toEqual({ arguments: {} });
  });

  it("names text that is not one JSON object instead of returning a silent {}", () => {
    expect(toolCallArguments("{\"path\":\"src\"")).toEqual({
      arguments: {},
      argumentsError: expect.stringMatching(/^arguments are not valid JSON \(.+; 13 characters\)$/)
    });
    expect(toolCallArguments("[\"src\"]")).toEqual({ arguments: {}, argumentsError: "arguments must be a JSON object, got an array" });
    expect(toolCallArguments("\"src\"")).toEqual({ arguments: {}, argumentsError: "arguments must be a JSON object, got string" });
  });

  it.each([
    "<|im_start|>",
    "[INST]",
    "<tool_call>",
    "<|START_OF_FUNCTION_CALL|>",
    "<start_of_turn>",
    "<｜tool▁call▁begin｜>"
  ])("refuses a structural protocol marker %s before execution", (marker) => {
    expect(toolCallArguments(JSON.stringify({ name: `${marker}assistant` }))).toEqual({
      arguments: {},
      argumentsError: "arguments contain chat-template or tool-protocol control text; re-send the call without protocol markers"
    });
  });

  it("keeps protocol-looking text that is legitimate tool data", () => {
    const write = { path: "templates/chat.jinja", content: "{{ '<|im_start|>' + message.role }}" };
    const edit = { path: "src/file.ts", edits: [{ oldString: "<|user|>", newString: "<function=write>" }] };
    expect(toolCallArguments(write)).toEqual({ arguments: write });
    expect(toolCallArguments(edit)).toEqual({ arguments: edit });
    expect(toolCallArguments({ command: "grep -rn '<tool_call>' src" })).toEqual({
      arguments: { command: "grep -rn '<tool_call>' src" }
    });
    expect(toolCallArguments({ path: "src/file.ts<|im_start|>" })).toEqual({
      arguments: { path: "src/file.ts<|im_start|>" }
    });
  });

  it("checks native object arguments and nested strings without rejecting ordinary text", () => {
    expect(toolCallArguments({ path: "src/file.ts", edits: [{ oldString: "[not a marker]", newString: "clean" }] })).toEqual({
      arguments: { path: "src/file.ts", edits: [{ oldString: "[not a marker]", newString: "clean" }] }
    });
    expect(toolCallArguments({ name: "<function=write>" })).toEqual({
      arguments: {},
      argumentsError: "arguments contain chat-template or tool-protocol control text; re-send the call without protocol markers"
    });
  });

  it.each([
    "<|im_start|><|assistant|>",
    "<tool_call>{\"name\":\"write\"}"
  ])("refuses a structural envelope at the start of a value: %s", (value) => {
    expect(toolCallArguments({ name: value })).toEqual({
      arguments: {},
      argumentsError: "arguments contain chat-template or tool-protocol control text; re-send the call without protocol markers"
    });
  });

  it("keeps protocol markers in search, shell, and editor payloads", () => {
    const grep = { pattern: "<tool_call>", literal: true, path: "src" };
    expect(toolCallArguments(grep)).toEqual({ arguments: grep });
    expect(toolCallArguments(JSON.stringify(grep))).toEqual({ arguments: grep });
    expect(toolCallArguments({ query: "<|im_start|>assistant" })).toEqual({
      arguments: { query: "<|im_start|>assistant" }
    });
    const shell = { command: "rg -n \"<|im_start|>\" packages" };
    expect(toolCallArguments(shell)).toEqual({ arguments: shell });
    expect(toolCallArguments({ command: "grep -rn '<|im_start|>assistant' templates" })).toEqual({
      arguments: { command: "grep -rn '<|im_start|>assistant' templates" }
    });
    expect(toolCallArguments({ stdin: "<|im_start|>user\nhi<|im_end|>" })).toEqual({
      arguments: { stdin: "<|im_start|>user\nhi<|im_end|>" }
    });
    expect(toolCallArguments({ args: ["-c", "print('<|im_start|>assistant')"] })).toEqual({
      arguments: { args: ["-c", "print('<|im_start|>assistant')"] }
    });
    expect(toolCallArguments({ code: "print('<|im_start|>user')" })).toEqual({
      arguments: { code: "print('<|im_start|>user')" }
    });
    const editor = {
      file_text: "<|im_start|>assistant",
      old_str: "<|im_start|>user",
      new_str: "<|im_end|>",
      insert_text: "<tool_call>"
    };
    expect(toolCallArguments(editor)).toEqual({ arguments: editor });
  });

  it("keeps markers embedded in first-party prose and connector payloads", () => {
    const cases = [
      { task: "Update templates/chat.jinja so <|im_start|>assistant is followed by a newline" },
      { task: "Check that the prompt builder wraps user text in [INST] (Llama 2) tags" },
      { message: "fix: emit <|im_start|>assistant before generation" },
      { text: "our template uses <|start_header_id|>user<|end_header_id|>" },
      { description: "Handle </function> {json} suffix in parser" }
    ];
    for (const args of cases) expect(toolCallArguments(args)).toEqual({ arguments: args });
  });

  it("keeps chat-template lines in first-party edit and replace payloads", () => {
    const cases = [
      { path: "templates/chat.txt", oldText: "<|im_start|>assistant\n", newText: "<|im_start|>assistant\n\n" },
      { documentId: "doc", find: "<|im_start|>user", replace: "<|start_header_id|>user<|end_header_id|>" },
      { path: "templates/chat.txt", old_text: "<|im_start|>system", "new-text": "<|im_start|>system\n" },
      { sql: "<|im_start|>assistant", jql: "[INST] text ~ \"x\"", searchText: "<|im_start|>user", fileText: "<|im_end|>" },
      { documentId: "doc", text: "<|im_start|>assistant\nHello<|im_end|>" },
      { channel: "C1", text: "<|im_start|>assistant\nHello<|im_end|>" },
      { sysId: "INC1", note: "<|im_start|>assistant\nHello<|im_end|>" },
      { orderId: "1", notes: ["<|im_start|>assistant\nHello<|im_end|>"] },
      { table: "incident", sysId: "0123", comment: "<|im_start|>assistant\nHello<|im_end|>" },
      { ticketId: "1", comments: ["<|im_start|>assistant\nHello<|im_end|>"] },
      { fileKey: "f", message: "<|im_start|>assistant\nHello<|im_end|>" },
      { path: "a.md", content: "a", message: "<|im_start|>assistant\nHello<|im_end|>" },
      { projectKey: "OPS", summary: "s", description: "<|im_start|>assistant\nHello<|im_end|>" },
      { when: "in 5m", prompt: "<|im_start|>assistant\nHello<|im_end|>" },
      { taskId: "t", message: "<|im_start|>assistant\nHello<|im_end|>" },
      { instructions: "<|im_start|>assistant\nHello<|im_end|>" },
      { mcpTool: "x", someFreeTextField: "<|im_start|>assistant\nHello<|im_end|>" }
    ];
    for (const args of cases) {
      expect(toolCallArguments(args)).toEqual({ arguments: args });
      expect(toolCallArguments(JSON.stringify(args))).toEqual({ arguments: args });
    }
    const refused = [
      { path: "<|im_start|>assistant", oldText: "a", newText: "b" },
      { file_path: "<|im_start|>assistant" },
      { filePath: "<tool_call>{\"name\":\"write\"}" },
      { toolName: "<|im_start|>assistant" },
      { documentIds: ["doc", "<|im_start|>assistant"] },
      { edits: [{ path: "<|im_start|>assistant", oldText: "a", newText: "b" }] }
    ];
    for (const args of refused) {
      for (const form of [args, JSON.stringify(args)]) {
        expect(toolCallArguments(form)).toEqual({
          arguments: {},
          argumentsError: "arguments contain chat-template or tool-protocol control text; re-send the call without protocol markers"
        });
      }
    }
  });

  it("does not read a word that only begins with a role name, or a parenthesis, as an envelope", () => {
    const cases = [
      { title: "<|im_end|> called twice in stream" },
      { task: "<tool_call> functions must be snake_case" },
      { text: "[INST] (Llama 2) tags wrap user text" }
    ];
    for (const args of cases) expect(toolCallArguments(args)).toEqual({ arguments: args });
    expect(toolCallArguments({ title: "<|im_start|>function_call" }).argumentsError).toBeDefined();
  });

  it("handles wide native arrays without a call-stack overflow", () => {
    const args = Array.from({ length: 140000 }, () => "clean");
    expect(toolCallArguments({ args }).arguments).toBeDefined();
  });

  it("does not recurse through the JavaScript call stack for deeply nested native arguments", () => {
    let value: Record<string, unknown> = { marker: "clean" };
    for (let index = 0; index < 20000; index++) value = { nested: value };
    expect(toolCallArguments(value)).toEqual({ arguments: value });
  });
});
