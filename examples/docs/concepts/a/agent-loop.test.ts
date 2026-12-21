// The agent loop: one model call asks for a tool, the runtime runs it and sends the result back,
// and the next call answers. With maxTurns: 1 that next call is the final-response turn: the
// runtime sends it with tool_choice "none" and a note telling the model to answer now.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./agent-loop.ts";
import { ANSWER, RECORDED, main as output } from "./agent-loop-output.ts";

const PRINTED = [
  "system    Look up the order, then answer in one sentence.",
  "user      Where is order 42?",
  'assistant asks for lookup_order {"orderId":"42"}',
  'tool      {"orderId":"42","status":"shipped","eta":"Friday"}',
  "system    [FINAL RESPONSE REQUIRED] Tool execution has ended. Answer the user now from the evidence already in the conversation, and explicitly report any requested action whose tool did not run as not done. Do not call tools or leave the response empty.",
  `assistant ${ANSWER}`
];

test("the transcript is the loop: ask for a tool, get its result, answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await output();

  assert.equal(result.content, ANSWER);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), PRINTED);
  assert.equal(result.toolResults.length, 1);
  assert.equal(result.toolResults[0]!.ok, true);
  assert.equal(requests.length, 2, "two model calls: one per turn");
  // The tool's real output went back to the model on the second call.
  assert.deepEqual(requests[1]!.view.toolResults.map((r) => r.output), ['{"orderId":"42","status":"shipped","eta":"Friday"}']);
});

test("after maxTurns the runtime switches tools off and tells the model to answer", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await output();

  assert.equal("tool_choice" in requests[0]!.body, false, "an ordinary turn leaves the tool choice to the model");
  assert.equal(requests[1]!.body.tool_choice, "none", "the final-response turn forbids tool calls");
  // The note is a developer message after the tool result; the instructions stay the same, and the
  // transcript keeps the note as a system message.
  const notes = requests[1]!.view.messages.filter((m) => m.role === "developer").map((m) => m.text);
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /^\[FINAL RESPONSE REQUIRED\] Tool execution has ended\./);
  assert.equal(requests[0]!.view.system, "Look up the order, then answer in one sentence.");
  assert.equal(requests[1]!.view.system, "Look up the order, then answer in one sentence.");
});

test("a model that keeps calling tools in the final turn gets one retry, then the run fails", async (t) => {
  t.mock.method(console, "log", () => {});
  const call = (id: string) => ({ id, name: "lookup_order", arguments: { orderId: "42" } });
  const exchanges = [
    RECORDED[0]!,
    replyExchange("openai:gpt-4o-mini", { id: "02", toolCalls: [call("call_02")] }),
    replyExchange("openai:gpt-4o-mini", { id: "03", toolCalls: [call("call_03")] })
  ];
  await assert.rejects(withReplay({ exchanges }, example), (error: Error) => {
    assert.equal(error.name, "OmegaFinalResponseRequiredError");
    assert.match(error.message, /called a tool during the required final-response turn/);
    return true;
  });
});

test("an empty reply moves the run to the final call, with tools switched off", async (t) => {
  t.mock.method(console, "log", () => {});
  const exchanges = [
    replyExchange("openai:gpt-4o-mini", { id: "01" }), // no text and no tool call
    replyExchange("openai:gpt-4o-mini", { id: "02", text: ANSWER })
  ];
  const { result, requests } = await withReplay({ exchanges }, example);
  assert.equal(result.content, ANSWER);
  assert.equal("tool_choice" in requests[0]!.body, false);
  assert.equal(requests[1]!.body.tool_choice, "none");
});

test("an empty final call ends the run with OmegaFinalResponseRequiredError", async (t) => {
  t.mock.method(console, "log", () => {});
  const exchanges = [replyExchange("openai:gpt-4o-mini", { id: "01" }), replyExchange("openai:gpt-4o-mini", { id: "02" })];
  await assert.rejects(withReplay({ exchanges }, example), (error: Error & { reason?: string }) => {
    assert.equal(error.name, "OmegaFinalResponseRequiredError");
    assert.equal(error.reason, "empty_response");
    return true;
  });
});
