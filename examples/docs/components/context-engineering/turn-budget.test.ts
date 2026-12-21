// What the runtime adds near maxTurns (3 here): [BUDGET] on the last two turns, then, because the
// third turn still called a tool, a fourth request with [FINAL RESPONSE REQUIRED] and tool_choice
// "none". On this route (openai:) each message is a developer message placed where it was shown: the
// instructions stay the same, and the message stays in the run's transcript and in later requests.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./turn-budget.ts";

test("turn-limit messages are added once, where they were shown, and kept after that", async () => {
  const model = "openai:gpt-4o-mini";
  const call = (id: string, topic: string) =>
    replyExchange(model, { id, toolCalls: [{ id: `call_${id}`, name: "look_up", arguments: { topic } }] });
  const exchanges = [
    call("01", "Lisbon"),
    call("02", "Oporto"),
    call("03", "Faro"),
    replyExchange(model, { id: "04", text: "All three are cities in Portugal." })
  ];
  const { result, requests } = await withReplay({ exchanges }, main);
  const base = "Look things up, then answer.";
  const budget = (n: number) => `[BUDGET] ${n} turn${n === 1 ? "" : "s"} remain in this run. STOP exploring and CONCLUDE NOW.`;
  const final =
    "[FINAL RESPONSE REQUIRED] Tool execution has ended. Answer the user now from the evidence already in the conversation, and explicitly report any requested action whose tool did not run as not done. Do not call tools or leave the response empty.";
  const notices = (index: number) => requests[index]!.view.messages.filter((m) => m.role === "developer").map((m) => m.text);

  assert.ok(requests.every((request) => request.view.system === base), "the instructions never change");
  assert.deepEqual(notices(0), []);
  assert.equal(notices(1).length, 1);
  assert.ok(notices(1)[0]!.startsWith(budget(2)), notices(1)[0]);
  assert.deepEqual(notices(2).slice(0, 1), notices(1), "a notice stays in the requests after it");
  assert.ok(notices(2)[1]!.startsWith(budget(1)), notices(2)[1]);
  assert.deepEqual(notices(3), [...notices(2), final]);
  assert.equal(requests[3]!.body.tool_choice, "none");
  assert.equal(result.content, "All three are cities in Portugal.");
  const kept = result.messages.filter((m) => typeof m.content === "string" && /^\[(BUDGET|FINAL)/.test(m.content));
  assert.deepEqual(kept.map((m) => m.role), ["system", "system", "system"], "the run's transcript keeps the three notices");
});
