// Keyless test for cookbook 60. Run: node --test examples/cookbook/60-bench-your-agent/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createSmokeAdapter, runBench, scoreRun } from "@future-agi/omega-agent-harness";
import { tempDir } from "../_shared/fixtures.mjs";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { ADVERSARIES, benchAgent, benchAll, createModel, createMyAgent, harnessCli } from "./index.mjs";

delete process.env.OMEGA_LIVE_VERTEX;

const models = {};
const all = await benchAll({ root: tempDir("omega-cookbook-60-test-") });
const passed = (name) => all.results[name].passedTasks;

test("the adversaries score what the graders give away: the parrot passes 3 of 7 tasks, silent and wrong pass none", () => {
  assert.deepEqual(passed("parrot"), ["executed-cat", "answer-pong", "answer-json"]);
  assert.deepEqual(passed("silent"), []);
  assert.deepEqual(passed("wrong"), []);
  for (const name of ["parrot", "silent", "wrong"]) assert.equal(all.results[name].run.attempts.length, 7);
  // The parrot's passes come from the task text: each passing goal contains its expected token.
  const parrotPasses = all.results.parrot.run.attempts.filter((attempt) => attempt.score.pass);
  for (const attempt of parrotPasses) assert.ok(attempt.goal.includes(attempt.score.details.expected), attempt.taskId);
});

test("your agent passes all seven by doing the work: files are read, computed from and written in the task workspace", () => {
  assert.deepEqual(passed("mine"), ["executed-cat", "answer-pong", "answer-json", "read-file", "math-direct", "write-file", "multi-step-sum"]);
  const work = (taskId) => join(all.root, "mine", "work", `${taskId}-t0`);
  assert.equal(readFileSync(join(work("multi-step-sum"), "sum.txt"), "utf8"), "42");
  assert.equal(readFileSync(join(work("write-file"), "result.txt"), "utf8"), "DONE");

  const sum = all.results.mine.run.attempts.find((attempt) => attempt.taskId === "multi-step-sum").result;
  assert.equal(sum.status, "completed");
  assert.equal(sum.toolCalls, 3);
  assert.deepEqual(sum.toolsUsed, ["read_file", "write_file"]);
  assert.equal(sum.toolFailures, 0);
  assert.deepEqual(sum.artifacts, [{ path: "sum.txt" }]);
  assert.equal(sum.turns, 3);
});

test("the read-file answer comes from the file the tool read, not from the script", async () => {
  const agent = createMyAgent({
    modelFor: (task) => (models[task.taskId] = createModel(task.taskId))
  });
  const out = tempDir("omega-cookbook-60-readfile-");
  const bench = await benchAgent("mine", agent, { outDir: out, taskIds: ["read-file"] });
  const model = models["read-file"];
  assert.equal(model.calls, 2);
  const shown = model.requests[1].messages.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
  assert.deepEqual(shown, [{ path: "data.txt", contents: "The code is MAGIC-73." }]);
  assert.equal(bench.run.attempts[0].result.output, "The code is MAGIC-73.");
  assert.equal(bench.run.attempts[0].score.pass, true);
});

test("the file tools refuse paths outside the task workspace", async () => {
  const escape = scriptedModel({
    id: "scripted-escape",
    turns: [{ content: "", toolCalls: [{ id: "e", name: "read_file", arguments: { path: "../../../etc/hosts" } }] }, "I could not read it."]
  });
  const agent = createMyAgent({ modelFor: () => escape });
  const bench = await benchAgent("escape", agent, { outDir: tempDir("omega-cookbook-60-escape-"), taskIds: ["read-file"] });
  const { result, score } = bench.run.attempts[0];
  assert.equal(result.toolFailures, 1);
  assert.equal(score.pass, false);
  const shown = JSON.parse(escape.requests[1].messages.find((message) => message.role === "tool").content);
  assert.equal(shown.ok, false);
  assert.match(shown.error, /outside the task workspace/);
});

test("each run is scored, classified and reported to disk", () => {
  const mine = all.results.mine;
  assert.deepEqual(
    [mine.scored.rollup.tasks, mine.scored.rollup.trials, mine.scored.rollup.passed, mine.scored.rollup.passRate],
    [7, 7, 7, 1]
  );
  assert.equal(mine.scored.rollup.costUsdKnown, false, "no price table, so cost is reported as unknown, not 0");
  assert.equal(mine.failures.failures, 0);

  const parrot = all.results.parrot;
  assert.equal(parrot.scored.rollup.passRate, 3 / 7);
  assert.deepEqual(parrot.failures.categories.map((category) => [category.category, category.count]), [["gave_up_early", 4]]);
  assert.deepEqual(all.results.wrong.failures.categories.map((category) => [category.category, category.count]), [["gave_up_early", 7]]);

  const dir = join(all.root, "mine");
  for (const file of ["run.json", "attempts.jsonl", "scorecard.json", "failure-patterns.json", "report.md"]) assert.ok(existsSync(join(dir, file)), file);
  assert.equal(readFileSync(join(dir, "attempts.jsonl"), "utf8").trim().split("\n").length, 7);
  assert.equal(JSON.parse(readFileSync(join(dir, "scorecard.json"), "utf8")).rollup.passed, 7);
  assert.match(readFileSync(join(dir, "report.md"), "utf8"), /^\| multi-step-sum \| 1 \| 1 \| 100% \|$/m);
});

test("the gate is relative: your agent must beat the best adversary", () => {
  assert.equal(all.gate.floor, 3 / 7);
  assert.equal(all.gate.mine, 1);
  assert.equal(all.gate.passed, true);
});

test("gotcha: a result without startedAtMs, endedAtMs and artifacts runs through runBench but breaks scoreRun", async () => {
  const shortShape = async (task) => ({ taskId: task.taskId, status: "completed", output: "PONG", turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0 });
  const run = await runBench(createSmokeAdapter(), shortShape, { benchId: "smoke", profileId: "p", model: "m", outDir: tempDir("omega-cookbook-60-short-"), taskIds: ["answer-pong"] });
  assert.equal(run.attempts[0].score.pass, true);
  await assert.rejects(() => scoreRun(run), RangeError);
});

test("gotcha: adapter requirements are checked only when you pass a checkRequirement probe", async () => {
  const needsDocker = { ...createSmokeAdapter(), requires: ["docker"] };
  let calls = 0;
  const counting = async (task) => {
    calls += 1;
    return ADVERSARIES.silent(task);
  };
  const config = (dir) => ({ benchId: "smoke", profileId: "p", model: "m", outDir: tempDir(dir), taskIds: ["answer-pong"] });
  const unchecked = await runBench(needsDocker, counting, config("omega-cookbook-60-noprobe-"));
  assert.equal(unchecked.skipped.length, 0);
  assert.equal(calls, 1);
  const probed = await runBench(needsDocker, counting, config("omega-cookbook-60-probe-"), { checkRequirement: async () => false });
  assert.deepEqual(probed.skipped, [{ taskId: "answer-pong", reason: "missing host requirement: docker" }]);
  assert.equal(calls, 1, "a skipped task never reaches the agent");
});

test("agent-harness bench run smoke --model echo passes 3/7, writes its report, and exits 0 anyway", () => {
  const out = join(tempDir("omega-cookbook-60-cli-"), "echo");
  const run = harnessCli(["bench", "run", "smoke", "--model", "echo", "--out", out]);
  assert.equal(run.exit, 0, run.stderr);
  assert.match(run.stdout, /^smoke: 3\/7 passed · report at /);
  assert.match(run.stderr, /^\[bench\] write-file t0: fail \(result\.txt was never created\)$/m);
  const card = JSON.parse(readFileSync(join(out, "scorecard.json"), "utf8"));
  assert.equal(card.rollup.passed, 3);
  assert.equal(card.rollup.model, "echo");

  const report = harnessCli(["bench", "report", out]);
  assert.equal(report.exit, 0, report.stderr);
  assert.equal(report.stdout.trim(), join(out, "report.md"));

  assert.equal(harnessCli(["bench", "run"]).exit, 2);
});

test("node examples/cookbook/60-bench-your-agent/index.mjs prints the four scores, the gate and the CLI line", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 90_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^parrot  3\/7 passed  executed-cat answer-pong answer-json$/m);
  assert.match(run.stdout, /^silent  0\/7 passed$/m);
  assert.match(run.stdout, /^mine    7\/7 passed  executed-cat answer-pong answer-json read-file math-direct write-file multi-step-sum$/m);
  assert.match(run.stdout, /^mine wrote sum\.txt = 42, result\.txt = DONE$/m);
  assert.match(run.stdout, /^gate: mine 100\.0% vs best adversary 42\.9% -> pass$/m);
  assert.match(run.stdout, /^agent-harness bench run smoke --model echo -> exit 0, smoke: 3\/7 passed$/m);
});

// Node 22 prints an ExperimentalWarning when node:sqlite loads (Node 26 does not). run-all.mjs hides it
// with NODE_NO_WARNINGS; a reader running the README's command does not, so the page names it.
const NODE_SQLITE_WARNING = /^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature.*\n(\(Use `node --trace-warnings \.\.\.`.*\n)?/gm;

test("run as the README shows, the recipe prints on stderr only the SQLite warning the page explains", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  delete env.NODE_NO_WARNINGS;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 90_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr.replace(NODE_SQLITE_WARNING, ""), "");
  const readme = readFileSync(fileURLToPath(new URL("./README.md", import.meta.url)), "utf8");
  if (/ExperimentalWarning: SQLite/.test(run.stderr)) {
    assert.ok(readme.includes("`ExperimentalWarning: SQLite is an experimental feature and might change at any time`, and the hint to run with `--trace-warnings`"), "the README names the warning");
  }
});
