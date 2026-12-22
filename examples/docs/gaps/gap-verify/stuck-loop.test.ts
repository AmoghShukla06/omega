// The stuck-loop how-to, keyless: a scripted model plays the build fixer through routed wire replay;
// the tools, the three guards and the hook's message or stop are real.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { withRoutedReplay } from "@omega/core/testing";
import { main as output } from "./stuck-loop-output.ts";
import { FIXED, GAVE_UP, MODEL, responder } from "./stuck-loop-replies.ts";
import { main } from "./stuck-loop.ts";

export const EXPECTED = [
  "run_tests       2 failing | anti-thrash continue | exploration refine",
  "run_tests       2 failing | anti-thrash continue | exploration refine",
  "run_tests       2 failing | anti-thrash escalate | exploration explore | repetition same_call_stagnation",
  "read_log",
  "pin_dependency",
  "run_tests       0 failing | anti-thrash reset | exploration refine",
  `answer          ${FIXED}`
];

test("the third identical failure trips all three guards, and the warned model changes approach", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(requests.length, 7);
  const warning = requests[3]!.view.messages.filter((message) => message.role === "user").at(-1)!.text;
  assert.match(warning, /^\[loop guard\] This call keeps failing the same way/);
  assert.match(warning, /returned the same observable result three times/, "the tracker's notice");
  assert.equal(result.result.content, FIXED);
});

test("a model that keeps looping after the warning is stopped: the next turn must answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(
    MODEL,
    responder({ heedsGuard: false }),
    () => main(MODEL)
  );
  const lines = log.mock.calls.map((call) => call.arguments[0]);
  assert.equal(lines.at(-2), "guard           stopped the run: the model kept looping after a warning");
  assert.equal(result.result.content, GAVE_UP);
  assert.equal(requests.at(-1)!.body.tool_choice, "none", "the last request allowed no tool call");
  assert.equal(result.result.toolResults.length, 4);
});

test("the same loop on another provider: only the model string changes", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withRoutedReplay(MODELS.anthropic, responder(), () => main(MODELS.anthropic));
  assert.deepEqual(result.log, EXPECTED);
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
