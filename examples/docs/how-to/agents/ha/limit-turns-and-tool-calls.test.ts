// how-to/agents/limit-turns-and-tool-calls: the turn cap forces a final, tool-free request; the
// tool-call cap skips calls past it without running them; howItStopped reads both; and a model that
// keeps calling tools gets OmegaFinalResponseRequiredError.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryTraceSink } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { ANSWER, main as check } from "./limit-turns-and-tool-calls-check.ts";
import { createDocsRuntime, searchDocs, turnCapOnly } from "./limit-turns-and-tool-calls.ts";

test("steps 1 and 2: the tool, and a runtime whose turn cap is 3", () => {
  assert.equal(searchDocs.name, "search_docs");
  const runtime = createDocsRuntime(new InMemoryTraceSink());
  assert.equal(runtime.maxTurns, 3);
  assert.equal(runtime.unboundedTurns, false);
});

test("check that it works: each case prints which limit ended the run", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const outcomes = await check();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "The model searches once, then answers:",
    "tool turns: 1, calls run: 1, skipped: 0",
    `answer forced: no; answer: ${ANSWER}`,
    "The model searches once per turn and never stops:",
    "tool turns: 3, calls run: 3, skipped: 0",
    `answer forced: yes; answer: ${ANSWER}`,
    "The model asks for three searches per turn:",
    "tool turns: 2, calls run: 4, skipped: 2",
    `answer forced: yes; answer: ${ANSWER}`,
    "The model calls a tool even when told to answer:",
    "no answer: OMEGA_FINAL_RESPONSE_REQUIRED (tool_call_during_finalization)"
  ]);
  // Requests sent: the answer on its own; 3 tool turns plus the forced answer; 2 tool turns plus the
  // forced answer; 3 tool turns, the forced answer and its one retry.
  assert.deepEqual(outcomes.map((o) => o.requests.length), [2, 4, 3, 5]);
  // Only the forced requests turn tools off.
  assert.deepEqual(outcomes[1]!.requests.map((r) => r.body.tool_choice), [undefined, undefined, undefined, "none"]);
  assert.deepEqual(outcomes[3]!.requests.map((r) => r.body.tool_choice).slice(3), ["none", "none"]);
});

test("the tool-call cap: calls past 4 get a failed result and never run", async (t) => {
  t.mock.method(console, "log", () => {});
  const outcomes = await check();
  const capped = outcomes[2]!;
  const outcome = capped.outcome;
  assert.ok("result" in outcome);
  const { result } = outcome;
  assert.deepEqual(result.toolResults.map((call) => call.ok), [true, true, true, true, false, false]);
  assert.equal(result.toolResults[4]!.error, "Tool call skipped: this run reached its maximum of 4 planned tool calls.");
  assert.deepEqual(result.toolResults[4]!.metadata, { runtimeToolCallBudgetDenied: true, maxToolCalls: 4 });
  // What the model is told about a skipped call, on the forced request.
  const skippedView = capped.requests[2]!.view.toolResults.filter((r) => r.output.includes("budget exhausted"));
  assert.equal(skippedView.length, 2);
  assert.equal(skippedView[0]!.output, '{"ok":false,"error":"runtime tool call budget exhausted","maxToolCalls":4}');
});

test("a tool-call cap that is not a positive integer is refused before any request", async () => {
  const runtime = createDocsRuntime(new InMemoryTraceSink());
  const { result, requests } = await withReplay({ exchanges: [] }, () =>
    runtime
      .run(
        { id: "docs-helper", name: "Docs helper", instructions: "Answer.", model: MODELS.openai, tools: ["search_docs"] },
        { input: "Hello" },
        { maxToolCalls: 0 }
      )
      .then(() => null, (error: unknown) => error)
  );
  assert.ok(result instanceof RangeError);
  assert.equal(requests.length, 0);
});

test("variation: runAgent takes the turn cap and forces the answer after 3 tool turns", async () => {
  const exchanges = [1, 2, 3].map((n) =>
    replyExchange(MODELS.openai, { id: `0${n}`, toolCalls: [{ id: `call_${n}`, name: "search_docs", arguments: { query: "rotate" } }] })
  );
  exchanges.push(replyExchange(MODELS.openai, { id: "04", text: ANSWER }, { body: { tool_choice: "none" } }));
  const { result, requests } = await withReplay({ exchanges }, () => turnCapOnly());
  assert.equal(result.content, ANSWER);
  assert.equal(requests.length, 4);
  // The last two tool turns each add the runtime's budget notice, a developer message on this route
  // that stays in the later requests; the final-response request adds its own notice.
  const notices = (index: number) => requests[index]!.view.messages.filter((m) => m.role === "developer").map((m) => m.text);
  const added = requests.map((_, index) => notices(index).slice(index > 0 ? notices(index - 1).length : 0));
  assert.deepEqual(added.map((texts) => texts.some((text) => text.startsWith("[BUDGET]"))), [false, true, true, false]);
  assert.ok(added[3]!.some((text) => text.startsWith("[FINAL RESPONSE REQUIRED]")));
});
