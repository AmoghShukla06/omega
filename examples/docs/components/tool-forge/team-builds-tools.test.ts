// The team example: the analyst's failed call teaches a caution the reviewer's first request carries;
// the policy approves forging an analysis tool and refuses a paging tool before any code is written;
// the forged tool is saved to the shared store, offered to the reviewer from its first turn, and every
// call to it is scored in the shared health ledger.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { ANALYST, RECORDED } from "./team-builds-tools-output.ts";
import { forgePolicy, main } from "./team-builds-tools.ts";

async function run() {
  return withReplay({ exchanges: RECORDED }, () => main("openai:gpt-4o-mini"));
}

test("the analyst forges an approved tool, is refused a paging tool, and answers", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await run();
  const calls = result.analyst.toolResults.map((call) => [call.name, call.ok]);
  assert.deepEqual(calls, [
    ["fetch_latency", false],
    ["fetch_latency", true],
    ["forge_tool", true],
    ["forge_tool", false],
    ["p95_latency", true]
  ]);
  assert.deepEqual(result.analyst.toolResults[3]!.content, {
    approval: "rejected",
    reason: "Only read-only analysis tools may be forged."
  });
  // Only one code-writer request: the refused forge never reached the writer.
  assert.equal(requests.filter((request) => request.view.tools.length === 0).length, 1);
  assert.deepEqual(result.analyst.toolResults[4]!.content, { p95: 400 });
});

test("the reviewer is offered the forged tool on turn 1 and starts with the team's caution", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await run();
  const first = requests[ANALYST.length]!.view;
  assert.deepEqual(first.tools, ["fetch_latency", "p95_latency"]);
  // The caution is a developer message after the reviewer's request on this route (openai:).
  const caution = first.messages.filter((m) => m.role === "developer").map((m) => m.text).join("\n");
  assert.match(caution, /\[TOOL-SKILL\] "fetch_latency" tends to FAIL on args `\{"service":"checkout-api"\}`/);
  assert.ok(!requests.slice(ANALYST.length).some((request) => request.view.tools.includes("forge_tool")));
  assert.deepEqual(result.reviewer.toolResults.at(-1)!.content, { p95: 300 });
});

test("the report shows calls, answers, the shared store, health and skills", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await run();
  assert.deepEqual(result.lines.slice(0, 6), [
    "analyst called: fetch_latency (failed), fetch_latency, forge_tool, forge_tool (refused), p95_latency",
    "analyst: Checkout p95 is 400 ms, over the 300 ms target. I could not page the on-call: a paging tool was refused.",
    "team store: p95_latency",
    "reviewer called: fetch_latency, p95_latency",
    "reviewer: Search p95 is 300 ms.",
    "p95_latency health: 2 calls, 0 errors, 0 empty"
  ]);
  assert.match(result.lines[6]!, /^skill: fetch_latency\s+mastery 0\.60 .*\(2✓\/1✗\)/);
});

test("the policy approves analysis capabilities only", () => {
  const ask = (capability: string) =>
    forgePolicy({ id: "a", toolName: "forge_tool", callId: "c", arguments: { capability }, reason: "r" }, {} as never);
  assert.deepEqual(ask("p95_latency"), { approved: true, reviewerId: "platform-team" });
  assert.equal((ask("send_email") as { approved: boolean }).approved, false);
});
