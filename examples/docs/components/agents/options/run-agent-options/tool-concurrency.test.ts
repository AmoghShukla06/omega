// `toolConcurrency`: read-only calls of one turn run one at a time by default, or side by side.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer, callTools } from "../../replies.ts";
import { main } from "./tool-concurrency.ts";

const threeChecks = () => [
  callTools([
    { id: "call_01", name: "check_stock", arguments: { warehouse: "north" } },
    { id: "call_02", name: "check_stock", arguments: { warehouse: "south" } },
    { id: "call_03", name: "check_stock", arguments: { warehouse: "east" } }
  ]),
  answer("36 units are left.", "02")
];

test("by default the three read-only calls run one at a time", async () => {
  const { result } = await withReplay({ exchanges: threeChecks() }, () => main());
  assert.equal(result.peak, 1);
});

test("toolConcurrency: 3 runs them side by side, and results keep the call order", async () => {
  const { result, requests } = await withReplay({ exchanges: threeChecks() }, () => main(3));
  assert.equal(result.peak, 3);
  assert.deepEqual(requests[1]!.view.toolResults.map((r) => r.callId), ["call_01", "call_02", "call_03"]);
});

test("a toolConcurrency on the agent's spec wins over the runtime option", async () => {
  const { result } = await withReplay({ exchanges: threeChecks() }, () => main(3, 2));
  assert.equal(result.peak, 2);
});
