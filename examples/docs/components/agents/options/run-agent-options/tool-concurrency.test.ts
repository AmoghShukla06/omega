// `toolConcurrency`: read-only calls of one turn run side by side by default (4), or one at a time at 1.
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

test("by default (4) the three read-only calls run side by side", async () => {
  const { result } = await withReplay({ exchanges: threeChecks() }, () => main());
  assert.equal(result.peak, 3);
});

test("toolConcurrency: 1 runs them one at a time, and results keep the call order", async () => {
  const { result, requests } = await withReplay({ exchanges: threeChecks() }, () => main(1));
  assert.equal(result.peak, 1);
  assert.deepEqual(requests[1]!.view.toolResults.map((r) => r.callId), ["call_01", "call_02", "call_03"]);
});

test("a toolConcurrency on the agent's spec wins over the runtime option", async () => {
  const { result } = await withReplay({ exchanges: threeChecks() }, () => main(3, 2));
  assert.equal(result.peak, 2);
});
