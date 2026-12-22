// `maxTurns`: tool turns, then a no-tools finalization call, one retry, then the error.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OmegaFinalResponseRequiredError } from "@omega/core";
import { installReplayFetch, withReplay } from "@omega/core/testing";
import { answer, callTools } from "../../replies.ts";
import { main, unbounded } from "./max-turns.ts";
import { main as notices } from "./max-turns-notices.ts";

const lookup = (n: number) => callTools([{ id: `call_0${n}`, name: "lookup_order", arguments: { orderId: "A-1042" } }], `0${n}`);

test("after maxTurns tool turns the runtime asks for the answer with tools off, and the model answers", async () => {
  const { result, requests } = await withReplay({ exchanges: [lookup(1), lookup(2), answer("It has shipped.", "03")] }, main);

  assert.equal(result.content, "It has shipped.");
  assert.equal(requests.length, 3, "2 tool turns plus the final-response call");
  assert.equal(requests[2]!.body.tool_choice, "none");
  // Each notice is a developer message added where it was shown; the instructions never change.
  const notices = (index: number) => requests[index]!.view.messages.filter((m) => m.role === "developer").map((m) => m.text);
  assert.ok(requests.every((request) => request.view.system === "Call lookup_order, then answer."));
  assert.match(notices(0).at(-1)!, /^\[BUDGET\] 2 turns remain in this run\./, "the last two tool turns carry a budget warning");
  assert.match(notices(1).at(-1)!, /^\[BUDGET\] 1 turn remain in this run\./);
  assert.match(notices(2).at(-1)!, /^\[FINAL RESPONSE REQUIRED\] Tool execution has ended\./);
  assert.deepEqual(notices(2).slice(0, 2), notices(1), "earlier notices stay in later requests");
});

test("a model that keeps calling tools gets maxTurns + 2 calls, then OmegaFinalResponseRequiredError", async () => {
  const replay = installReplayFetch({ exchanges: [lookup(1), lookup(2), lookup(3), lookup(4)] });
  try {
    await assert.rejects(main(), (error: unknown) => {
      assert.ok(error instanceof OmegaFinalResponseRequiredError);
      assert.equal(error.code, "OMEGA_FINAL_RESPONSE_REQUIRED");
      assert.equal(error.reason, "tool_call_during_finalization");
      assert.equal(error.message, "The model called a tool during the required final-response turn 3.");
      return true;
    });
    assert.equal(replay.requests.length, 4, "2 tool turns, the final-response call and its one retry");
    assert.deepEqual(replay.requests.slice(2).map((r) => r.body.tool_choice), ["none", "none"]);
  } finally {
    replay.restore();
  }
});

test("unboundedTurns removes the limit: no finalization call, the model answers when it is done", async () => {
  const exchanges = [lookup(1), lookup(2), lookup(3), lookup(4), answer("It has shipped.", "05")];
  const { result, requests } = await withReplay({ exchanges }, unbounded);
  assert.equal(result.content, "It has shipped.");
  assert.equal(result.toolResults.length, 4);
  assert.ok(requests.every((request) => request.body.tool_choice === undefined));
  assert.ok(requests.every((request) => !request.view.system.includes("[BUDGET]")));
  assert.ok(requests.every((request) => !request.view.messages.some((m) => m.text.includes("[BUDGET]"))));
});

test("the page's notices block: the budget notice on the last two tool turns, then the final-response notice", async () => {
  const budget = (left: string) =>
    `[BUDGET] ${left} remain in this run. STOP exploring and CONCLUDE NOW. If the task expects a FILE deliverable, ` +
    "WRITE IT to its required path with your best content (a present-but-imperfect file still scores; an absent " +
    "file scores zero), then run your verifier and emit proof. Otherwise (a question/answer or conversational " +
    "task), give your single best FINAL ANSWER to the user now and stop calling tools. A committed best-effort " +
    "answer always beats getting cut off mid-work with nothing.";
  assert.deepEqual(await notices(), [
    "request 1 adds:",
    budget("2 turns"),
    "",
    "request 2 adds:",
    budget("1 turn"),
    "",
    "request 3 (tool_choice: none) adds:",
    "[FINAL RESPONSE REQUIRED] Tool execution has ended. Answer the user now from the evidence already in the conversation, and explicitly report any requested action whose tool did not run as not done. Do not call tools or leave the response empty."
  ]);
});
