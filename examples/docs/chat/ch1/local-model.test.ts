// chat/setup-and-login "Use your own endpoint": --backend gateway sends real Chat Completions requests
// to OMEGA_MODEL_BASE_URL, offers the chat's tools, runs the tool the model asks for and returns
// its result to the model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./local-model.ts";
import { lastUser, textOf } from "./scripted-model.ts";

test("the gateway backend reaches the endpoint, runs file_read and answers", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines, requests, status } = await main();
  assert.equal(status, 0);
  assert.deepEqual(lines, [
    "tool   file_read -> ok (read 2 lines)",
    "reply  The billing service issues invoices every Monday.",
    "",
    "What the endpoint received:",
    "  requests with tools: 2  model=qwen3  stream=true",
    "  tools offered: file_list, file_read, file_write, file_delete, file_move, shell, grep, find_files, edit_file, shell_output, shell_kill, create_visualization, web_search, web_fetch, tool_search, remember, recall",
    "  request 2 carries the tool result: true"
  ]);
  const first = requests.find((request) => request.toolNames.length > 0)!;
  assert.equal(lastUser(first), "Summarize the README");
  assert.match(textOf(first.messages[0]!.content), /You are Omega/);
});
