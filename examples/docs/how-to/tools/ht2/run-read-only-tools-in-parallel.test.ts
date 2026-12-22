// "Run read-only tools in parallel": read-only calls of one turn overlap up to toolConcurrency, the
// unannotated write runs alone after them, results keep the model's order, and the variations the
// page names behave as it says.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, createOmega, createProviderFromModel, runAgent, tool } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as output, RECORDED } from "./run-read-only-tools-in-parallel-output.ts";
import { createTools, main } from "./run-read-only-tools-in-parallel.ts";

/** The most calls of one tool running at the same moment, read from the timeline. */
function maxInFlight(timeline: readonly string[], name: string) {
  let running = 0;
  let max = 0;
  for (const entry of timeline) {
    if (entry.startsWith(`start ${name}`)) max = Math.max(max, ++running);
    if (entry.startsWith(`end   ${name}`)) running -= 1;
  }
  return max;
}

test("the check prints the three fetches overlapping, the save after them, and results in order", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "start fetch_page /install",
    "start fetch_page /quickstart",
    "start fetch_page /tools",
    "end   fetch_page /install",
    "end   fetch_page /quickstart",
    "end   fetch_page /tools",
    "start save_summary",
    "end   save_summary",
    "results: fetch_1, fetch_2, fetch_3, save_1"
  ]);
});

test("toolConcurrency 4 runs three fetches at once; toolConcurrency 1 runs one at a time", async (t) => {
  t.mock.method(console, "log", () => {});
  const four = await withReplayOf(4);
  const one = await withReplayOf(1);
  assert.equal(maxInFlight(four, "fetch_page"), 3);
  assert.equal(maxInFlight(one, "fetch_page"), 1);
  assert.deepEqual(one.slice(0, 2), ["start fetch_page /install", "end   fetch_page /install"]);
});

async function withReplayOf(toolConcurrency: number) {
  const { result } = await output(toolConcurrency);
  return result.timeline;
}

test("toolConcurrency 2 caps the fan-out at two", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.equal(maxInFlight(await withReplayOf(2), "fetch_page"), 2);
});

/** One turn of three fetches, then an answer, for the variations below. */
const THREE_FETCHES = () => [
  replyExchange(MODELS.openai, {
    id: "01",
    toolCalls: ["/install", "/quickstart", "/tools"].map((path, index) => ({
      id: `fetch_${index + 1}`,
      name: "fetch_page",
      arguments: { path }
    }))
  }),
  replyExchange(MODELS.openai, { id: "02", text: "Done." })
];

test("an AgentSpec's own toolConcurrency overrides the app's; agent() copies the field", async () => {
  const runSpec = async (specConcurrency?: number) => {
    const timeline: string[] = [];
    await withReplay({ exchanges: THREE_FETCHES() }, () => {
      const tools = createTools(timeline);
      const app = createOmega({
        providers: [createProviderFromModel(MODELS.openai)],
        tools,
        toolConcurrency: 4,
        agents: [
          {
            id: "researcher",
            name: "Docs researcher",
            instructions: "Fetch the pages.",
            model: MODELS.openai,
            tools: tools.map((definition) => definition.name),
            ...(specConcurrency !== undefined ? { toolConcurrency: specConcurrency } : {})
          }
        ]
      });
      return app.run("Fetch three pages.");
    });
    return maxInFlight(timeline, "fetch_page");
  };
  assert.equal(await runSpec(), 3, "without its own value the spec gets the app's 4");
  assert.equal(await runSpec(1), 1, "the spec's 1 wins over the app's 4");

  const viaAgent = agent({
    name: "Docs researcher",
    instructions: "Fetch the pages.",
    model: MODELS.openai,
    toolConcurrency: 1
  });
  assert.equal(viaAgent.spec.toolConcurrency, 1, "agent() copies toolConcurrency onto the spec");
});

test("a read-only tool that needs approval, or is marked serial, still runs alone", async () => {
  for (const annotations of [
    { readOnly: true, risk: "high" as const },
    { readOnly: true, metadata: { executionOrder: "serial" } }
  ]) {
    const timeline: string[] = [];
    const slowRead = tool({
      name: "fetch_page",
      description: "Fetch a page.",
      inputSchema: { path: "string" },
      annotations,
      execute: async ({ path }: { path: string }) => {
        timeline.push(`start fetch_page ${path}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
        timeline.push(`end   fetch_page ${path}`);
        return { path };
      }
    });
    await withReplay({ exchanges: THREE_FETCHES() }, () =>
      runAgent(
        { name: "Docs researcher", instructions: "Fetch the pages.", model: MODELS.openai, tools: [slowRead] },
        "Fetch three pages.",
        { toolConcurrency: 4, approveTool: () => ({ approved: true }) }
      )
    );
    assert.equal(maxInFlight(timeline, "fetch_page"), 1, JSON.stringify(annotations));
  }
});

test("main() defaults to toolConcurrency 4", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, () => main());
  assert.equal(maxInFlight(result.timeline, "fetch_page"), 3);
});
