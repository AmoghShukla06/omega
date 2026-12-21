// The working-set group's effect on what one request carries. The run's own transcript is not
// changed: eviction only shapes the request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { contextEvents } from "./reader.ts";
import { answer } from "./replies.ts";
import { HISTORY, main } from "./working-set.ts";

test("admitTokenFraction and keepRecent evict older messages; below engageMinTokens nothing is", async () => {
  const exchanges = [answer("01", "Turn 9."), answer("02", "Turn 9."), answer("03", "Turn 9.")];
  const { result, requests } = await withReplay({ exchanges }, main);
  const said = requests.map((r) => r.view.messages.map((m) => m.text.slice(0, 15)));

  // Defaults (0.6 of the window, keep 4): all ten earlier turns fit, and the goal anchor is added: the current
  // question, then the conversation's first request as context.
  assert.equal(said[0]!.length, 11);
  assert.ok(requests[0]!.view.system.endsWith(
    `[ANCHOR:GOAL] Which turn came last?\n[CONVERSATION CONTEXT] This conversation began with the request: ${HISTORY[0]!.content}`
  ));
  // 0.3 of the window: the oldest are dropped until the rest fits in half of it, which leaves the last three. A digest
  // leads them: it counts the eight dropped turns and gives the first line of each of the user's four.
  assert.deepEqual(said[1], ["[EARLIER IN THI", "Earlier turn 8:", "Earlier turn 9:", "Which turn came"]);
  const digest = requests[1]!.view.messages[0]!.text;
  assert.ok(digest.includes("It held 8 messages, 4 of them from the user."));
  assert.deepEqual(digest.split("\n").filter((line) => line.startsWith("- ")).map((line) => line.slice(0, 16)), [
    "- Earlier turn 0",
    "- Earlier turn 2",
    "- Earlier turn 4",
    "- Earlier turn 6"
  ]);
  // Below engageMinTokens the manager passes the transcript through untouched: no anchor either.
  assert.equal(said[2]!.length, 11);
  assert.equal(requests[2]!.view.system, "Read the report page by page, then summarise it.");
  // In every case the run's transcript still holds the whole history.
  for (const run of [result.defaults, result.tight, result.notEngaged]) assert.equal(run.messages.length, 13);
  assert.equal(HISTORY.length, 10);
  assert.equal(typeof contextEvents, "function");
});
