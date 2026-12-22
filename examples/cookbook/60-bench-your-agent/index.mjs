/**
 * Cookbook 60: bench your agent. Score it against agents that know nothing before you trust the number.
 *
 * To the bench harness an agent is one function: task in, evidence-backed result out. This recipe
 * runs four of them on the seven-task smoke bench from @future-agi/omega-agent-harness. Three are adversaries
 * that do no work: a parrot that repeats the task, a silent one and a wrong one. The fourth is a
 * real Omega agent with two file tools confined to the task's workspace. The parrot passes three
 * tasks, because those tasks' graders look for a string the task text already contains. So the
 * gate this recipe applies is relative: your agent has to beat the best adversary. The recipe also
 * scores every run, classifies the failures, writes a report, and runs the harness's own CLI on the
 * built-in echo model for comparison.
 *
 * Keyless by default: a scripted model plays the LLM, with one short script per task. With
 * OMEGA_LIVE_MODEL=<vendor>:<model> (or OMEGA_LIVE_VERTEX=1 for Gemini on Vertex AI)
 * your agent runs on that model on the read-file task only, capped at three model calls.
 *
 *     node examples/cookbook/60-bench-your-agent/index.mjs
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runAgent, tool } from "@future-agi/omega-core";
import { buildFailureReport, createSmokeAdapter, runBench, scoreRun, writeReport } from "@future-agi/omega-agent-harness";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { isLive, lastToolOutputs, liveOrScripted } from "@future-agi/omega-core/testing";

const HERE = dirname(fileURLToPath(import.meta.url));
const HARNESS_CLI = join(HERE, "../../../packages/agent-harness/dist/cli.js");

// 1. The contract. The bench calls an agent with { taskId, goal, workdir, seedFiles, signal } and
//    grades what it returns. Return every field: scoreRun needs startedAtMs, endedAtMs and artifacts.
function taskResult(task, output, fields = {}) {
  const now = Date.now();
  return {
    taskId: task.taskId,
    status: "completed",
    output,
    turns: 1,
    toolCalls: 0,
    toolsUsed: [],
    toolFailures: 0,
    artifacts: [],
    startedAtMs: now,
    endedAtMs: now,
    ...fields
  };
}

// 2. Adversaries: agents that do no work. Whatever they score is what the graders give away free.
export const ADVERSARIES = {
  parrot: async (task) => taskResult(task, `You asked: ${task.goal}`),
  silent: async (task) => taskResult(task, ""),
  wrong: async (task) => taskResult(task, "banana")
};

// (3) Your agent: file tools that refuse any path outside the workspace, so no sandbox or approval.
export function workspaceTools(workdir) {
  const inside = (path) => {
    const full = resolve(workdir, path);
    const rel = relative(workdir, full);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`path ${path} is outside the task workspace`);
    return full;
  };
  return [
    tool({
      name: "read_file",
      description: "Read a text file from the task workspace.",
      inputSchema: { path: { type: "string", minLength: 1 } },
      execute: ({ path }) => ({ path, contents: readFileSync(inside(path), "utf8") })
    }),
    tool({
      name: "write_file",
      description: "Create or overwrite a text file in the task workspace.",
      inputSchema: { path: { type: "string", minLength: 1 }, contents: { type: "string" } },
      execute: ({ path, contents }) => {
        writeFileSync(inside(path), contents);
        return { path, bytes: Buffer.byteLength(contents) };
      }
    })
  ];
}

// 4. The scripted model: one short script per smoke task. Where a task needs data, the script calls
//    a tool and builds its next move from what the tool returned, not from the answer key.
const call = (id, name, args) => ({ id, name, arguments: args });
export const PLANS = {
  "executed-cat": ["unchanged"],
  "answer-pong": ["PONG"],
  "answer-json": ['{"status":"ok"}'],
  "math-direct": ["378"],
  "read-file": [
    { content: "", toolCalls: [call("r1", "read_file", { path: "data.txt" })] },
    (request) => `The code is ${lastToolOutputs(request)[0].output.contents.match(/code is (\S+?)\.?$/)[1]}.`
  ],
  "write-file": [{ content: "", toolCalls: [call("w1", "write_file", { path: "result.txt", contents: "DONE" })] }, "Created result.txt."],
  "multi-step-sum": [
    { content: "", toolCalls: [call("a", "read_file", { path: "a.txt" }), call("b", "read_file", { path: "b.txt" })] },
    (request) => {
      const sum = lastToolOutputs(request).reduce((total, item) => total + Number(item.output.contents.trim()), 0);
      return { content: "", toolCalls: [call("s", "write_file", { path: "sum.txt", contents: String(sum) })] };
    },
    "Wrote the sum to sum.txt."
  ]
};

export function createModel(taskId) {
  return liveOrScripted({ scripted: { id: "scripted-bench-agent", turns: PLANS[taskId] }, maxCalls: 3 });
}

export function createMyAgent({ modelFor = (task) => createModel(task.taskId), maxTurns } = {}) {
  return async function myAgent(task) {
    const startedAtMs = Date.now();
    mkdirSync(task.workdir, { recursive: true });
    for (const file of task.seedFiles ?? []) writeFileSync(join(task.workdir, file.path), file.contents);
    const model = modelFor(task);
    try {
      const run = await runAgent(
        {
          name: "Bench agent",
          instructions: "Do the task. Use read_file and write_file for files in your workspace. Reply with only the answer.",
          model: model.id,
          tools: workspaceTools(task.workdir)
        },
        task.goal,
        { providers: [model], ...(maxTurns !== undefined ? { maxTurns } : {}), run: { signal: task.signal } }
      );
      const written = run.toolResults.filter((item) => item.ok && item.name === "write_file").map((item) => ({ path: item.content.path }));
      return taskResult(task, typeof run.content === "string" ? run.content : JSON.stringify(run.content), {
        turns: model.calls,
        toolCalls: run.toolResults.length,
        toolsUsed: [...new Set(run.toolResults.map((item) => item.name))],
        toolFailures: run.toolResults.filter((item) => !item.ok).length,
        artifacts: written,
        ...(run.usage !== undefined ? { usage: run.usage } : {}),
        startedAtMs,
        endedAtMs: Date.now()
      });
    } catch (error) {
      return taskResult(task, "", { status: "failed", turns: model.calls, error: error.message, startedAtMs, endedAtMs: Date.now() });
    }
  };
}

// 5. Bench one agent: run the smoke tasks, score the run, classify the failures, write the report.
export async function benchAgent(name, agent, { outDir, taskIds } = {}) {
  const run = await runBench(createSmokeAdapter(), agent, {
    benchId: "smoke",
    profileId: name,
    model: name,
    outDir,
    ...(taskIds !== undefined ? { taskIds } : {})
  });
  const scored = await scoreRun(run);
  const failures = buildFailureReport(run.attempts);
  const report = writeReport(outDir, run, scored, failures);
  return { name, run, scored, failures, report, passedTasks: run.attempts.filter((a) => a.score.pass).map((a) => a.taskId) };
}

// 6. The gate is relative: your agent must beat the best score an agent that does nothing can get.
export async function benchAll({ root = tempDir("omega-cookbook-60-"), taskIds } = {}) {
  const results = {};
  for (const [name, agent] of Object.entries(ADVERSARIES)) {
    results[name] = await benchAgent(name, agent, { outDir: join(root, name), taskIds });
  }
  results.mine = await benchAgent("mine", createMyAgent(isLive() ? { maxTurns: 1 } : {}), { outDir: join(root, "mine"), taskIds });
  const floor = Math.max(...Object.keys(ADVERSARIES).map((name) => results[name].scored.rollup.passRate ?? 0));
  const mine = results.mine.scored.rollup.passRate ?? 0;
  return { root, results, gate: { floor, mine, passed: mine > floor } };
}

// 7. The harness's own CLI on the built-in echo model, the same bench, for comparison.
export function harnessCli(args, { home = tempDir("omega-cookbook-60-home-") } = {}) {
  const env = { ...process.env, HOME: home, OMEGA_NO_UPDATE_CHECK: "1" };
  for (const name of ["GOOGLE_APPLICATION_CREDENTIALS", "OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS", "OMEGA_TRACE_FILE", "OTEL_EXPORTER_OTLP_ENDPOINT"]) delete env[name];
  const run = spawnSync(process.execPath, [HARNESS_CLI, ...args], { env, encoding: "utf8", timeout: 90_000 });
  return { exit: run.status, stdout: run.stdout, stderr: run.stderr };
}

const pct = (value) => `${(value * 100).toFixed(1)}%`;

if (isMain(import.meta.url)) {
  const live = isLive();
  const { root, results, gate } = await benchAll(live ? { taskIds: ["read-file"] } : {});
  for (const bench of Object.values(results)) {
    const total = bench.run.attempts.length;
    console.log(`${bench.name.padEnd(7)} ${bench.passedTasks.length}/${total} passed  ${bench.passedTasks.join(" ")}`.trimEnd());
  }
  const parrotFailures = results.parrot.failures.categories.map((category) => `${category.category} x${category.count}`).join(", ");
  console.log(`failure patterns, parrot: ${parrotFailures || "none"}`);
  if (!live) {
    const workOf = (taskId) => join(root, "mine", "work", `${taskId}-t0`);
    console.log(`mine wrote sum.txt = ${readFileSync(join(workOf("multi-step-sum"), "sum.txt"), "utf8")}, result.txt = ${readFileSync(join(workOf("write-file"), "result.txt"), "utf8")}`);
  }
  console.log(`gate: mine ${pct(gate.mine)} vs best adversary ${pct(gate.floor)} -> ${gate.passed ? "pass" : "FAIL"}`);
  const out = join(root, "reference-echo");
  const cli = harnessCli(["bench", "run", "smoke", "--model", "echo", "--out", out]);
  console.log(`agent-harness bench run smoke --model echo -> exit ${cli.exit}, ${cli.stdout.split(" · ")[0].trim()}`);
  // A live model's answer can miss; report it, but only the keyless run is a gate.
  process.exitCode = live || gate.passed ? 0 : 1;
}
