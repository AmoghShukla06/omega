import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

function stubCore() {
  const details = new WeakMap();
  const state = { registrations: 0, releases: 0, active: 0, reads: [] };
  return {
    details, state,
    core: {
      registerTraceEventDetailConsumer() {
        state.registrations++;
        state.active++;
        return () => { state.releases++; state.active--; };
      },
      traceEventDetail(event) {
        state.reads.push(event);
        return details.get(event);
      }
    }
  };
}

async function fixture(t, options = {}) {
  // Import inside each test so the tests-only revision fails by test name.
  const { createAtifRecorder } = await import("./omega-atif.mjs");
  const stub = stubCore();
  const recorder = createAtifRecorder({ agentVersion: "0.0.1", modelName: "fixture-model",
    ...options, core: stub.core });
  t.after(() => recorder.close());
  let sequence = 0;
  return {
    ...stub, recorder,
    emit(kind, data = {}, detail, overrides = {}) {
      const event = { id: `event-${++sequence}`, traceId: "trace-fixture", runId: "run-fixture",
        kind, timestamp: `2026-11-16T00:00:${String(sequence).padStart(2, "0")}.000Z`,
        data, ...overrides };
      if (stub.state.active > 0 && detail !== undefined) stub.details.set(event, detail);
      recorder.sink.record(event);
      // Like another exporter releasing its side-table entry after delivery.
      stub.details.delete(event);
      return event;
    }
  };
}

function recordToolTurn(f) {
  f.emit("run.started", { agentId: "omega", sessionId: "session-fixture" }, { input: "Read the files." });
  f.emit("model.responded", { turn: 0, hasToolCalls: true }, { response: {
    content: "Reading now.", toolCalls: [
      { id: "call-a", name: "file_read", arguments: { path: "a.txt" } },
      { id: "call-b", name: "file_read", arguments: { path: "b.txt" } }
    ]
  } });
  f.emit("tool.started", { callId: "call-a", name: "file_read" },
    { arguments: { path: "edited-a.txt" }, originalArguments: { path: "a.txt" } });
  f.emit("tool.started", { callId: "call-b", name: "file_read" }, { arguments: { path: "b.txt" } });
  // Results must attach to their originating step, not the most recent agent step.
  f.emit("model.responded", { turn: 1, hasToolCalls: false }, { response: { content: "Another response." } });
  f.emit("tool.finished", { callId: "call-b", name: "file_read", ok: true }, { result: "B" });
  f.emit("tool.finished", { callId: "call-a", name: "file_read", ok: true }, { result: { text: "A" } });
  return f.recorder.toTrajectory();
}

test("ATIF preserves event arrival order and sequential step ids", async (t) => {
  const f = await fixture(t, { agentName: "custom-agent" });
  f.emit("run.started", { agentId: "omega", sessionId: "session-fixture" }, { input: "Solve café." });
  f.emit("model.responded", { turn: 0, hasToolCalls: false }, { response: { content: "First." } },
    { timestamp: "2026-11-16T00:00:05.000Z" });
  f.emit("model.responded", { turn: 1, hasToolCalls: false }, { response: { content: "Second." } },
    { timestamp: "2026-11-16T00:00:02.000Z" });
  f.emit("run.finished", { toolResults: 0, learningItems: 0, memoriesWritten: 0 }, { output: "Second." });
  const trajectory = f.recorder.toTrajectory();
  assert.deepEqual(trajectory.agent, { name: "custom-agent", version: "0.0.1", model_name: "fixture-model" });
  assert.equal(trajectory.schema_version, "ATIF-v1.8");
  assert.deepEqual(trajectory.steps.map(({ step_id, source, message }) => [step_id, source, message]),
    [[1, "user", "Solve café."], [2, "agent", "First."], [3, "agent", "Second."]]);
  assert.equal(trajectory.steps[1].timestamp, "2026-11-16T00:00:05.000Z");
  assert.equal(trajectory.steps[2].timestamp, "2026-11-16T00:00:02.000Z");
});

test("ATIF pairs tool calls and results on the originating step", async (t) => {
  const f = await fixture(t);
  const trajectory = recordToolTurn(f);
  assert.equal(trajectory.agent.name, "omega");
  assert.equal(trajectory.steps.length, 3);
  assert.deepEqual(trajectory.steps[1].tool_calls, [
    { tool_call_id: "call-a", function_name: "file_read", arguments: { path: "edited-a.txt" } },
    { tool_call_id: "call-b", function_name: "file_read", arguments: { path: "b.txt" } }
  ]);
  assert.deepEqual(trajectory.steps[1].observation, { results: [
    { source_call_id: "call-b", content: "B" },
    { source_call_id: "call-a", content: '{"text":"A"}' }
  ] });
  assert.equal(trajectory.steps[2].observation, undefined);
});

test("ATIF records standalone tool starts and failed results", async (t) => {
  const f = await fixture(t);
  f.emit("tool.started", { callId: "resumed-call", name: "file_read" }, { arguments: { path: "missing.txt" } });
  f.emit("tool.finished", { callId: "resumed-call", name: "file_read", ok: false }, { error: "File not found." });
  const [step] = f.recorder.toTrajectory().steps;
  assert.equal(step.step_id, 1);
  assert.equal(step.source, "agent");
  assert.equal(step.message, "");
  assert.deepEqual(step.tool_calls, [
    { tool_call_id: "resumed-call", function_name: "file_read", arguments: { path: "missing.txt" } }
  ]);
  assert.deepEqual(step.observation.results, [{ source_call_id: "resumed-call", content: "File not found." }]);
});

test("ATIF scopes tool call ids to their run", async (t) => {
  const f = await fixture(t);
  for (const runId of ["run-a", "run-b"]) {
    f.emit("model.responded", { turn: 0, hasToolCalls: true }, { response: {
      content: runId, toolCalls: [{ id: "same-call", name: "echo", arguments: { runId } }]
    } }, { runId });
  }
  for (const runId of ["run-b", "run-a"]) {
    f.emit("tool.finished", { callId: "same-call", name: "echo", ok: true }, { result: runId }, { runId });
  }
  assert.deepEqual(f.recorder.toTrajectory().steps.map((step) => step.observation.results), [
    [{ source_call_id: "same-call", content: "run-a" }],
    [{ source_call_id: "same-call", content: "run-b" }]
  ]);
});

test("ATIF captures detail at record time", async (t) => {
  const f = await fixture(t);
  const detail = { response: { content: [{ type: "text", text: "Captured." }],
    toolCalls: [{ id: "call", name: "echo", arguments: { nested: { value: "original" } } }] } };
  const event = f.emit("model.responded", { turn: 0, hasToolCalls: true }, detail);
  assert.deepEqual(f.state.reads, [event]);
  detail.response.content[0].text = "Changed.";
  detail.response.toolCalls[0].arguments.nested.value = "changed";
  const trajectory = f.recorder.toTrajectory();
  assert.equal(trajectory.steps[0].message, "Captured.");
  assert.deepEqual(trajectory.steps[0].tool_calls[0].arguments, { nested: { value: "original" } });
  trajectory.steps[0].tool_calls[0].arguments.nested.value = "caller mutation";
  assert.equal(f.recorder.toTrajectory().steps[0].tool_calls[0].arguments.nested.value, "original");
  assert.equal(f.state.reads.length, 1);
});

test("ATIF skips unknown events and unpaired tool results", async (t) => {
  const f = await fixture(t);
  f.emit("future.unknown", {}, { input: "Not a user step.", response: { content: "Not an agent step." } });
  f.emit("model.requested", { model: "fixture-model", turn: 0 },
    { messages: [{ role: "user", content: "Repeated request context." }] });
  f.emit("tool.finished", { callId: "orphan", name: "echo", ok: true }, { result: "No matching call." });
  assert.equal(f.recorder.toTrajectory(), null);
  f.emit("run.started", { agentId: "omega" }, { input: "Actual input." });
  assert.equal(f.recorder.toTrajectory().steps.length, 1);
  assert.equal(f.recorder.toTrajectory().steps[0].step_id, 1);
});

test("ATIF returns null without steps", async (t) => {
  const f = await fixture(t, { modelName: undefined });
  assert.equal(f.recorder.toTrajectory(), null);
  f.emit("run.started", { agentId: "omega" });
  f.emit("model.responded", { turn: 0, hasToolCalls: false });
  assert.equal(f.recorder.toTrajectory(), null);
  f.emit("run.started", { agentId: "omega" }, { input: "" });
  assert.deepEqual(f.recorder.toTrajectory().agent, { name: "omega", version: "0.0.1" });
  assert.equal(f.recorder.toTrajectory().steps[0].message, "");
});

test("ATIF close unregisters once and preserves the recorded trajectory", async (t) => {
  const f = await fixture(t);
  assert.equal(f.state.registrations, 1);
  assert.equal(f.state.active, 1);
  f.emit("run.started", { agentId: "omega" }, { input: "Before close." });
  const before = f.recorder.toTrajectory();
  f.recorder.close();
  f.recorder.close();
  assert.equal(f.state.releases, 1);
  assert.equal(f.state.active, 0);
  f.emit("model.responded", { turn: 0, hasToolCalls: false }, { response: { content: "After close." } });
  assert.deepEqual(f.recorder.toTrajectory(), before);
  assert.equal(f.state.reads.length, 1);
});

test("ATIF requires agent name and version before registering", async () => {
  const { createAtifRecorder } = await import("./omega-atif.mjs");
  const stub = stubCore();
  for (const options of [{}, { agentVersion: null }, { agentVersion: "v1", agentName: null }]) {
    assert.throws(() => createAtifRecorder({ ...options, core: stub.core }), TypeError);
  }
  assert.equal(stub.state.registrations, 0);
});

test("ATIF serializes structured content and falsey tool results", async (t) => {
  const f = await fixture(t);
  f.emit("run.started", { agentId: "omega" }, { input: [
    { type: "text", text: "Read this." }, { type: "event", name: "sample", payload: { value: 7 } }
  ] });
  f.emit("model.responded", { turn: 0, hasToolCalls: true }, { response: { content: "", toolCalls:
    [0, false, null].map((value, index) => ({ id: `call-${index}`, name: "echo", arguments: { value } }))
  } });
  [0, false, null].forEach((result, index) => {
    f.emit("tool.finished", { callId: `call-${index}`, name: "echo", ok: true }, { result });
  });
  const trajectory = f.recorder.toTrajectory();
  assert.equal(trajectory.steps[0].message, 'Read this.\n{"type":"event","name":"sample","payload":{"value":7}}');
  assert.deepEqual(trajectory.steps[1].observation.results.map((result) => result.content), ["0", "false", "null"]);
});

test("ATIF output validates with Harbor 0.24.0 when available", async (t) => {
  const pythonOptions = { encoding: "utf8", timeout: 10000 };
  const probe = spawnSync("python3", ["-I", "-c",
    "import importlib.util, sys; sys.exit(0 if importlib.util.find_spec('harbor') else 77)"], pythonOptions);
  if (probe.error?.code === "ENOENT" || (!probe.error && probe.status === 77)) {
    t.skip("python3 with harbor is not installed");
    return;
  }
  assert.equal(probe.error, undefined);
  assert.equal(probe.status, 0, probe.stderr);
  const f = await fixture(t);
  const trajectory = recordToolTurn(f);
  const validated = spawnSync("python3", ["-I", "-c", `
import sys
from harbor.models.trajectories.trajectory import Trajectory
trajectory = Trajectory.model_validate_json(sys.stdin.read())
assert len(trajectory.steps) == 3
assert trajectory.steps[1].observation.results[0].source_call_id == "call-b"
print("valid")
`], { ...pythonOptions, input: JSON.stringify(trajectory) });
  assert.equal(validated.error, undefined);
  assert.equal(validated.status, 0, validated.stderr);
  assert.equal(validated.stdout.trim(), "valid");
});
