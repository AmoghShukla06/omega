// The order of checks on a tool call: schema validation first (a malformed call is refused without
// asking anyone), then approval (a destructive tool goes to approveTool). Neither refused call runs
// the tool, and the model reads each refusal as a failed tool result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./tool-approval.ts";
import { ANSWER, RECORDED, main as output } from "./tool-approval-output.ts";

test("a malformed call is refused before approval; a destructive call waits for approveTool", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await output();

  assert.equal(result.result.content, ANSWER);
  assert.deepEqual(result.issued, [], "neither call ran the tool");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'approval asked: refund_order {"orderId":"42","amount":900}',
    "refund_order ok=false: Invalid input for refund_order: input.amount must be a number. Fix the arguments and call the tool again.",
    "refund_order ok=false: Refunds over 100 dollars need a manager.",
    "refunds issued: 0"
  ]);
  // Only the valid call reached the handler: validation comes first.
  assert.equal(log.mock.calls.filter((call) => String(call.arguments[0]).startsWith("approval asked")).length, 1);
  // What the model read after each refusal.
  assert.match(requests[1]!.view.toolResults[0]!.output, /Invalid input for refund_order/);
  assert.deepEqual(JSON.parse(requests[2]!.view.toolResults.at(-1)!.output), {
    approval: "rejected",
    reason: "Refunds over 100 dollars need a manager."
  });
  // After a denial the runtime adds a note (a developer message on this route): do not retry the
  // refused action another way.
  const notes = (index: number) => requests[index]!.view.messages.filter((m) => m.role === "developer").map((m) => m.text);
  assert.ok(notes(2).some((note) => /approval boundary\] An action was refused by the approval gate/.test(note)));
  assert.ok(!notes(1).some((note) => /approval boundary/.test(note)));
  assert.ok(requests.every((request) => !request.view.system.includes("approval boundary")));
});

test("an approved call runs the tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const exchanges = [
    replyExchange("openai:gpt-4o-mini", {
      id: "01",
      toolCalls: [{ id: "call_01", name: "refund_order", arguments: { orderId: "42", amount: 40 } }]
    }),
    replyExchange("openai:gpt-4o-mini", { id: "02", text: "Order 42 is refunded." }, { toolResultIncludes: ['"refunded":40'] })
  ];
  const { result } = await withReplay({ exchanges }, example);
  assert.deepEqual(result.issued, ["42"]);
  assert.equal(result.result.toolResults[0]!.ok, true);
});

test("with no approveTool handler, a destructive call is denied", async () => {
  // Runs the same tool through the runtime with no handler, to show the default decision.
  const { runAgent, tool } = await import("@omega/core");
  let ran = 0;
  const wipe = tool({
    name: "wipe",
    description: "Delete everything.",
    inputSchema: {},
    annotations: { destructive: true },
    execute: () => {
      ran += 1;
      return { wiped: true };
    }
  });
  const exchanges = [
    replyExchange("openai:gpt-4o-mini", { id: "01", toolCalls: [{ id: "call_01", name: "wipe", arguments: {} }] }),
    replyExchange("openai:gpt-4o-mini", { id: "02", text: "I cannot do that." })
  ];
  const { result } = await withReplay({ exchanges }, () =>
    runAgent({ name: "Wiper", instructions: "Wipe.", model: "openai:gpt-4o-mini", tools: [wipe] }, "Wipe it.")
  );
  assert.equal(ran, 0);
  assert.equal(result.toolResults[0]!.error, "Tool approval is required, but no approval handler is configured.");
});
