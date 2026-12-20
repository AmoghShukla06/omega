// Every hint organ on one run: each hint reaches the request after its signal fired, in the order
// the runtime appends them, stays in the run's transcript, and none reaches a request when the
// organs are off.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, tool } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { withReplay } from "@omega/core/testing";
import { RECORDED, addedTags, main as output, tags } from "./turn-order-output.ts";
import { main, organs } from "./turn-order.ts";

delete process.env.OMEGA_LIVE_MODEL;

export const LINES = [
  "request 1: -",
  "request 2: [CURIOSITY]",
  "request 3: [TOOL-FORGE] [CURIOSITY] [RESEARCH] [PRESSURE]",
  "request 4: [CURIOSITY] [TOOL-SKILL]",
  "request 5: [CURIOSITY] [TOOL-SKILL]",
  "request 6: [CURIOSITY]",
  "request 7: [CREATIVITY] [CURIOSITY]",
  "request 8: [CURIOSITY]",
  "trace: context.assembled, embodiment.recalled, tool_skill.recalled, embodiment.remembered, " +
    "context.reviewed, curiosity.observed, foraging.researched, pressure.observed, " +
    "tool_forge.proposed, embodiment.exploration_proposed",
  "answer: Rollout checkout-42 is live."
];

test("each organ's hint reaches the request after its signal, in the runtime's order", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await output();
  assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), LINES);
  // One search: maxForagesPerRun is 1, and the second low-confidence turn is refused.
  const forages = result.trace.events.filter((e) => e.kind === "foraging.researched");
  assert.equal(forages.filter((e) => (e.data as { researched: boolean }).researched).length, 1);
  // The forge hint is proposed once per gap, after the second failure.
  assert.equal(result.trace.events.filter((e) => e.kind === "tool_forge.proposed").length, 1);
  // The context manager assembled every request and never restarted this run.
  assert.equal(result.trace.events.filter((e) => e.kind === "context.assembled").length, 8);
  assert.ok(!result.trace.events.some((e) => e.kind === "context.fresh_start"));
});

test("hints are kept: the run's transcript holds each one once, where it was shown", async () => {
  const { result, requests } = await withReplay({ exchanges: RECORDED }, () => main());
  const transcript = result.result.messages.map((m) => ({
    text: typeof m.content === "string" ? m.content : JSON.stringify(m.content)
  }));
  const shown = requests.flatMap((r, i) => addedTags(r.view, requests[i - 1]?.view));
  assert.ok(shown.length > 0);
  assert.deepEqual(tags({ system: "", messages: transcript }), shown);
  // The last request carries every hint shown in the run, in the same order.
  assert.deepEqual(tags({ system: "", messages: requests.at(-1)!.view.messages }), shown);
});

test("with the organs off, no request carries a hint", async () => {
  let calls = 0;
  const rolloutStatus = tool({
    name: "rollout_status",
    description: "Read the state of a rollout.",
    inputSchema: { rollout: "string" },
    execute: () => {
      calls += 1;
      if (calls <= 2) throw new Error("timeout after 10s");
      return { rollout: "checkout-42", state: calls <= 6 ? "pending" : "live" };
    }
  });
  const { requests } = await withReplay({ exchanges: RECORDED }, () =>
    runAgent(
      { name: "Ops", instructions: "Report when the rollout is live.", model: MODELS.openai, tools: [rolloutStatus] },
      "Is rollout checkout-42 live yet?"
    )
  );
  for (const request of requests) assert.deepEqual(tags(request.view), []);
});

test("organs() builds a fresh set each call, so per-run caps start at zero", () => {
  const first = organs();
  const second = organs();
  assert.notEqual(first.foraging, second.foraging);
  assert.notEqual(first.contextManager, second.contextManager);
});
