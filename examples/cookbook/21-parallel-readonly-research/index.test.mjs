// Keyless test for cookbook 21. Run: node --test examples/cookbook/21-parallel-readonly-research/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createOmega, tool } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { SCRIPTED_TURNS, createModel, createResearchApp, createResearchTools, maxInFlight, runResearch } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const call = (id, name, args = {}) => ({ id, name, arguments: args });
const toolMessages = (request) => request.messages.filter((message) => message.role === "tool");

test("the research run: fan-out, a suppressed repeat, a note, and an answer from the tool results", async () => {
  const model = createModel();
  const { output, timeline, notes, trace } = await runResearch({ model });

  assert.equal(model.calls, 4);
  assert.deepEqual(
    output.toolResults.map((result) => [result.id, result.name, result.ok]),
    [
      ["search_1", "search_papers", true],
      ["fetch_1", "fetch_abstract", true],
      ["fetch_2", "fetch_abstract", true],
      ["fetch_3", "fetch_abstract", true],
      ["search_2", "search_papers", true],
      ["note_1", "save_note", true]
    ]
  );

  // The three fetches overlapped: every start came before the first end.
  assert.equal(maxInFlight(timeline, "fetch_abstract"), 3);
  const fetches = timeline.filter((entry) => entry.includes("fetch_abstract"));
  assert.deepEqual(fetches.slice(0, 3), ["start fetch_abstract p1", "start fetch_abstract p2", "start fetch_abstract p5"]);

  // The repeated search never ran: the body executed once, and the second result points at the first.
  assert.equal(timeline.filter((entry) => entry.startsWith("start search_papers")).length, 1);
  assert.deepEqual(output.toolResults[4].metadata, { repeatSuppressed: true, repeatPolicy: "reuse-until-mutation", priorCallId: "search_1" });
  const shownRepeat = JSON.parse(toolMessages(model.requests[2]).at(-1).content);
  assert.equal(shownRepeat.repeated, true);
  assert.equal(shownRepeat.priorCallId, "search_1");
  assert.equal(trace.events.filter((event) => event.kind === "tool.repeat_suppressed").length, 1);

  // The note was written from the abstracts, and the answer from the tool results.
  assert.deepEqual(notes, [
    "retrieval: Retrieval-augmented generation for knowledge-intensive tasks (2020); " +
      "Dense passage retrieval for open-domain question answering (2020); Corrective retrieval-augmented generation (2024)"
  ]);
  assert.equal(output.content, "I read 3 abstracts on retrieval (2020-2024) and saved a one-line note.");
});

test("projectResultForModel: the model sees total + top three, toolResults keep every hit", async () => {
  const model = createModel();
  const { output } = await runResearch({ model });
  const full = output.toolResults[0].content;
  assert.deepEqual(full.hits.map((hit) => hit.id), ["p1", "p2", "p5", "p6"]);
  assert.ok(full.hits.every((hit) => hit.abstract.length > 400));

  const shown = JSON.parse(toolMessages(model.requests[1])[0].content);
  assert.deepEqual(shown, {
    total: 4,
    top: [
      { id: "p1", title: "Retrieval-augmented generation for knowledge-intensive tasks" },
      { id: "p2", title: "Dense passage retrieval for open-domain question answering" },
      { id: "p5", title: "Corrective retrieval-augmented generation" }
    ]
  });
  assert.ok(toolMessages(model.requests[1])[0].content.length < JSON.stringify(full).length / 5);
});

test("toolConcurrency: 1 runs the same fetches one after another", async () => {
  const model = scriptedModel({ id: "scripted-sequential", turns: SCRIPTED_TURNS });
  const { output, timeline } = await runResearch({ model, toolConcurrency: 1 });
  assert.equal(maxInFlight(timeline, "fetch_abstract"), 1);
  assert.deepEqual(timeline.filter((entry) => entry.includes("fetch_abstract")), [
    "start fetch_abstract p1",
    "end fetch_abstract p1",
    "start fetch_abstract p2",
    "end fetch_abstract p2",
    "start fetch_abstract p5",
    "end fetch_abstract p5"
  ]);
  assert.equal(output.content, "I read 3 abstracts on retrieval (2020-2024) and saved a one-line note.");
});

test("a write in the middle of a turn is a barrier: reads before it finish, reads after it wait", async () => {
  const model = scriptedModel({
    id: "scripted-barrier",
    turns: [
      {
        content: "",
        toolCalls: [
          call("f1", "fetch_abstract", { id: "p1" }),
          call("f2", "fetch_abstract", { id: "p2" }),
          call("n1", "save_note", { text: "halfway" }),
          call("f3", "fetch_abstract", { id: "p3" })
        ]
      },
      "done"
    ]
  });
  const { timeline } = await runResearch({ model });
  const at = (entry) => timeline.indexOf(entry);
  assert.ok(at("start fetch_abstract p2") < at("end fetch_abstract p1"), "p1 and p2 overlap");
  assert.ok(at("end fetch_abstract p1") < at("start save_note") && at("end fetch_abstract p2") < at("start save_note"));
  assert.equal(at("end save_note") + 1, at("start fetch_abstract p3"));
});

test("a write between two identical searches resets the repeat guard, so the second search runs", async () => {
  const model = scriptedModel({
    id: "scripted-mutation",
    turns: [
      { content: "", toolCalls: [call("s1", "search_papers", { query: "retrieval" })] },
      { content: "", toolCalls: [call("n1", "save_note", { text: "found four" })] },
      { content: "", toolCalls: [call("s2", "search_papers", { query: "retrieval" })] },
      "done"
    ]
  });
  const { output, timeline } = await runResearch({ model });
  assert.equal(timeline.filter((entry) => entry.startsWith("start search_papers")).length, 2);
  assert.equal(output.toolResults[2].metadata?.repeatSuppressed, undefined);
  assert.equal(output.toolResults[2].content.hits.length, 4);
});

async function runSnapshot(annotations, id) {
  let runs = 0;
  const snapshot = tool({
    name: "snapshot",
    description: "Read-only snapshot.",
    inputSchema: { q: "string" },
    annotations,
    execute: () => ({ run: ++runs })
  });
  const model = scriptedModel({
    id,
    turns: [{ content: "", toolCalls: [call("a", "snapshot", { q: "x" })] }, { content: "", toolCalls: [call("b", "snapshot", { q: "x" })] }, "done"]
  });
  const app = createOmega({ providers: [model], tools: [snapshot], agents: [{ id: "a", name: "a", instructions: "x", model: model.id, tools: ["snapshot"] }] });
  const output = await app.run("go");
  return { runs, output };
}

test("repeatPolicy on a read-only tool works without idempotent; idempotent: false turns it off", async () => {
  const guarded = await runSnapshot({ readOnly: true, repeatPolicy: "reuse-until-mutation" }, "scripted-no-idempotent");
  assert.equal(guarded.runs, 1);
  assert.equal(guarded.output.toolResults[1].metadata?.repeatSuppressed, true);
  const off = await runSnapshot({ readOnly: true, idempotent: false, repeatPolicy: "reuse-until-mutation" }, "scripted-idempotent-false");
  assert.equal(off.runs, 2);
  assert.deepEqual(off.output.toolResults.map((result) => result.content), [{ run: 1 }, { run: 2 }]);
});

test("maxToolCalls caps planned calls for the whole run; the rest are refused unrun and the model must answer", async () => {
  const fetchIds = ["p1", "p2", "p3", "p4", "p5"];
  const model = scriptedModel({
    id: "scripted-runaway",
    turns: [
      { content: "", toolCalls: fetchIds.map((id) => call(`a_${id}`, "fetch_abstract", { id })) },
      { content: "", toolCalls: fetchIds.map((id) => call(`b_${id}`, "fetch_abstract", { id })) },
      "Here is what I found in six abstracts."
    ]
  });
  const { output, timeline } = await runResearch({ model, maxToolCalls: 6, latencyMs: 1 });

  assert.equal(timeline.filter((entry) => entry.startsWith("start fetch_abstract")).length, 6);
  assert.deepEqual(output.toolResults.map((result) => result.ok), [true, true, true, true, true, true, false, false, false, false]);
  const skipped = output.toolResults[6];
  assert.equal(skipped.error, "Tool call skipped: this run reached its maximum of 6 planned tool calls.");
  assert.deepEqual(skipped.metadata, { runtimeToolCallBudgetDenied: true, maxToolCalls: 6, batchId: "turn-1.call-0", lane: 1 });

  // The model was shown the refusals, and its next call had tools switched off.
  assert.deepEqual(JSON.parse(toolMessages(model.requests[2]).at(-1).content), {
    ok: false,
    error: "runtime tool call budget exhausted",
    maxToolCalls: 6
  });
  assert.equal(model.requests[2].toolChoice, "none");
  assert.equal(output.content, "Here is what I found in six abstracts.");
});

test("app.run() takes maxToolCalls as a run option, not as an agent id", async () => {
  const model = scriptedModel({ id: "scripted-plain", turns: ["plain answer"] });
  const { tools } = createResearchTools();
  const app = createResearchApp({ model, tools });
  const output = await app.run("hello", { maxToolCalls: 2 });
  assert.equal(output.content, "plain answer");
  assert.equal(model.calls, 1);
});

test("node examples/cookbook/21-parallel-readonly-research/index.mjs prints the fan-out, the repeat and the projection", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^answer: I read 3 abstracts on retrieval \(2020-2024\) and saved a one-line note\.$/m);
  assert.match(run.stdout, /^tool search_papers search_2 ok=true \(repeat of search_1, not run\)$/m);
  assert.match(run.stdout, /^fetch_abstract calls in flight at once: 3$/m);
  assert.match(run.stdout, /^search_papers returned 4 hits; the model was shown \{"total":4,"top":\[/m);
});
