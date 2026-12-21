# Benchmark your agent
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/production/hp1/benchmark-your-agent/check.test.ts applies-to=sdk,cli -->

> **Experimental package surface:** `@omega/agent-harness`. These entry points may change in a minor release without a deprecation period; pin the version and review the changelog.

Run your agent on a fixed set of benchmark tasks next to an agent that does no work, and read its pass rate, interval and failures before you trust the number.

## When to use

- **You need a pass rate before you trust a change** ([steps](#steps)).
- **A score means little without a floor,** an agent that does no work ([Add a floor: an agent that does no work](#add-a-floor-an-agent-that-does-no-work)).
- **You compare models or prompts on fixed tasks** ([Read the result against the floor](#read-the-result-against-the-floor)).

<details><summary>Source</summary>

The live test runs the page's `bench()` with the agent on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs --test examples/docs/how-to/production/hp1/benchmark-your-agent/bench.live.test.ts`. CI does not run it. Recorded on the smoke tasks: `parrot: 3/7 passed` and, on Gemini 3.5 Flash, `my-agent: 5/7 passed` (adding `read-file` and `math-direct`). The OpenAI command below runs in the same file when `OPENAI_API_KEY` is set; that run has not been recorded.

</details>

## When not to use

- **Your own product questions,** not benchmark tasks ([Write an eval suite](write-an-eval-suite.md)).
- **Production traffic decides** ([Run online evals](run-online-evals.md)).

## Before you start

- A built checkout ([Installation](../../get-started/installation.md#check-your-setup)). The bench runner comes from `@omega/agent-harness`, a package of this repository.
- No API key: the check replays recorded OpenAI responses. [Variations](#variations) runs the same file on your model.
- Read [Benchmarking](../../production/benchmarking.md) first. It covers every option of a bench run.

## Steps

<!-- steps -->
### Wrap your agent as a bench agent

This agent has one tool, `read_file`, which refuses paths outside the task workspace.

<!-- include: examples/docs/how-to/production/hp1/benchmark-your-agent/bench.ts#L3-L57 -->
```ts
import { readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  buildFailureReport,
  createSmokeAdapter,
  runBench,
  scoreRun,
  writeReport
} from "@omega/agent-harness";
import type { AgentRunner } from "@omega/agent-harness";
import { runAgent, tool } from "@omega/sdk";

// Step 1: wrap your agent as the function a bench calls: a task in, a result out.
export const myAgent: AgentRunner = async (task) => {
  const startedAtMs = Date.now();
  const workdir = task.workdir!;
  for (const file of task.seedFiles ?? []) {
    writeFileSync(join(workdir, file.path), file.contents); // (1)
  }
  const readFile = tool({
    name: "read_file",
    description: "Read a text file from the task workspace.",
    inputSchema: { path: "string" },
    annotations: { readOnly: true },
    execute: ({ path }: { path: string }) => {
      const full = resolve(workdir, path);
      if (relative(workdir, full).startsWith("..")) {
        throw new Error(`${path} is outside the task workspace`);
      }
      return { path, contents: readFileSync(full, "utf8") };
    }
  });
  const run = await runAgent(
    {
      name: "Bench agent",
      instructions: "Do the task. Read files with read_file. Reply with only the answer.",
      model: "openai:gpt-4o-mini",
      tools: [readFile]
    },
    task.goal,
    task.signal !== undefined ? { run: { signal: task.signal } } : {} // (2)
  );
  return {
    taskId: task.taskId,
    status: "completed",
    output: String(run.content),
    turns: run.messages.filter((message) => message.role === "assistant").length, // (3)
    toolCalls: run.toolResults.length,
    toolsUsed: [...new Set(run.toolResults.map((call) => call.name))],
    toolFailures: run.toolResults.filter((call) => !call.ok).length,
    artifacts: [],
    startedAtMs,
    endedAtMs: Date.now()
  };
};
```

<!-- annotations -->
1. The bench hands the agent the task's files. The agent writes them before it starts.
2. The bench's per-task timeout aborts `task.signal`. Pass it on, so a timed-out attempt stops.
3. The result counts turns, tool calls and failed tool calls. The failure report reads them.

### Add a floor: an agent that does no work

Some graders look only for a string the goal already contains. An agent that repeats the goal passes those tasks, so its score is the floor to beat.

<!-- include: examples/docs/how-to/production/hp1/benchmark-your-agent/bench.ts#L59-L71 -->
```ts
// Step 2: an agent that does no work. Whatever it passes, the graders give away.
export const parrot: AgentRunner = async (task) => ({
  taskId: task.taskId,
  status: "completed",
  output: `You asked: ${task.goal}`,
  turns: 1,
  toolCalls: 0,
  toolsUsed: [],
  toolFailures: 0,
  artifacts: [],
  startedAtMs: Date.now(),
  endedAtMs: Date.now()
});
```

### Run, score and report

`runBench` runs and grades every smoke task once; `scoreRun` adds the pass rate and interval; `buildFailureReport` classes each failure; `writeReport` saves the report.

<!-- include: examples/docs/how-to/production/hp1/benchmark-your-agent/bench.ts#L73-L86 -->
```ts
// Step 3: run one agent on the smoke bench, score the run, classify its failures, write a report.
export async function bench(name: string, agent: AgentRunner, root: string) {
  const outDir = join(root, name);
  const run = await runBench(createSmokeAdapter(), agent, {
    benchId: "smoke",
    profileId: name,
    model: "openai:gpt-4o-mini",
    outDir // (1)
  });
  const scored = await scoreRun(run);
  const failures = buildFailureReport(run.attempts);
  const report = writeReport(outDir, run, scored, failures);
  return { run, scored, failures, report };
}
```

<!-- annotations -->
1. `runBench` writes `attempts.jsonl` and `run.json` to `outDir`. `writeReport` adds `scorecard.json`, `failure-patterns.json` and `report.md`.

### Read the result against the floor

Bench both agents, print the result, and fail when your agent is not above the floor.

<!-- include: examples/docs/how-to/production/hp1/benchmark-your-agent/bench.ts#L88-L115 -->
```ts
// Step 4: read your agent's result against the floor the parrot sets.
const pct = (value: number | undefined) => `${((value ?? 0) * 100).toFixed(1)}%`;

export async function main(root = ".omega/bench") {
  const floor = await bench("parrot", parrot, root);
  const mine = await bench("my-agent", myAgent, root);
  for (const [name, { run }] of [["parrot", floor], ["my-agent", mine]] as const) {
    const passed = run.attempts.filter((attempt) => attempt.score.pass);
    const ids = passed.map((attempt) => attempt.taskId).join(" ");
    console.log(`${name}: ${passed.length}/${run.attempts.length} passed  ${ids}`);
  }
  const rate = mine.scored.rollup.passRate ?? 0;
  const floorRate = floor.scored.rollup.passRate ?? 0;
  const ci = mine.scored.scorecard.reliability?.anyPassCi95; // (1)
  console.log(`pass rate ${pct(rate)}, floor ${pct(floorRate)}`);
  console.log(`95% interval ${pct(ci?.low)} to ${pct(ci?.high)}`);
  console.log(`cost known: ${mine.scored.rollup.costUsdKnown}`);
  for (const failure of mine.failures.perAttempt) {
    console.log(`failed ${failure.taskId}: ${failure.category} (${failure.evidence})`); // (2)
  }
  console.log(`report: ${mine.report.reportPath}`);
  return { floor, mine, beatsFloor: rate > floorRate };
}

if (process.argv[1] === import.meta.filename) {
  const { beatsFloor } = await main();
  process.exitCode = beatsFloor ? 0 : 1; // (3)
}
```

<!-- annotations -->
1. A 95% interval on the share of tasks passed at least once.
2. Each failed attempt, with its class and the evidence for it.
3. Run directly, the file exits 1 unless your agent's pass rate is above the floor.
<!-- /steps -->

<details><summary>Source</summary>

`runBench` runs each task `trials` times, 1 by default, and writes `attempts.jsonl` and `run.json`: `packages/agent-harness/src/bench/runner.ts:83-102`. Each attempt gets its own workspace and timeout: `packages/agent-harness/src/bench/runner.ts:121-139`. The smoke graders: `packages/agent-harness/src/bench/adapters/smoke/adapter.ts:77-87`. The pass rate: `packages/agent-harness/src/bench/score.ts:65-75`. The interval: `packages/bench/src/work-agent-evals/metrics.ts:189`. The report files: `packages/agent-harness/src/bench/report.ts:19-27`.

</details>

## Check that it works

Run the file against the recorded responses:

<!-- verified-by: examples/docs/how-to/production/hp1/benchmark-your-agent/check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp1/benchmark-your-agent/check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp1/benchmark-your-agent/check.ts -->
```text
parrot: 3/7 passed  executed-cat answer-pong answer-json
my-agent: 5/7 passed  executed-cat answer-pong answer-json read-file math-direct
pass rate 71.4%, floor 42.9%
95% interval 35.9% to 91.8%
cost known: false
failed write-file: gave_up_early (answered in 1 turn(s) with zero tool use)
failed multi-step-sum: wrong_answer (sum.txt was never created)
report: .omega/bench/my-agent/report.md
```

Read it line by line:

- The parrot passes three tasks with no work, so 42.9% is the floor. Your agent's 71.4% is above it.
- Seven tasks are few: the interval, which counts tasks, runs from 35.9% to 91.8%. Before you compare two agents, use a larger bench, and repeat tasks with `trials` ([BenchRunConfig](../../components/benchmarking-options.md#benchrunconfig)).
- The cost is unknown, not 0, because no attempt reported a priced `usage.costUsd`.
- Both failures need a file written, and the agent has only `read_file`: `write-file` ended with no tool call (`gave_up_early`); `multi-step-sum` used tools and still failed (`wrong_answer`).
- `report.md` holds the same result as tables, per task and per failure class.

<details><summary>Source</summary>

The failure classes, first match wins: `packages/agent-harness/src/bench/failure-patterns.ts:84-194`. Cost is set only when every attempt carried `costUsd`: `packages/agent-harness/src/bench/score.ts:66-79`.

</details>

## Variations

<!-- tabs -->
<!-- tab: The CLI -->
The benchmark agent has its own CLI. From the repository root, run it on the smoke bench with the offline `echo` model; it exits 0 unless `--min-pass <n>` is unmet:

<!-- verified-by: examples/docs/how-to/production/hp1/benchmark-your-agent/check.test.ts -->
```bash
node packages/agent-harness/dist/cli.js bench run smoke --model echo --out .omega/bench/cli
node -e 'const { rollup } = require("./.omega/bench/cli/scorecard.json");
  process.exit(rollup.passRate > 3 / 7 ? 0 : 1)'
```

The first command prints `smoke: 3/7 passed · report at …` and exits 0. The second exits 1: on echo, the agent scores the parrot's floor. Without `--model`, the CLI runs on Vertex AI.
<!-- tab: Your own model -->
Set `OPENAI_API_KEY` and run the file with only the package resolver loaded. The reports land in `.omega/bench/`.

> [!CAUTION]
> This calls OpenAI at least once per task and bills your account.

<!-- verified-by: examples/docs/how-to/production/hp1/benchmark-your-agent/bench.live.test.ts -->
```text title="Needs OPENAI_API_KEY: run by the key-gated live test, not by CI"
node --import tsx --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs \
  examples/docs/how-to/production/hp1/benchmark-your-agent/bench.ts
```

For another vendor, change the `model` string in step 1 and set its key.
<!-- /tabs -->

<details><summary>Source</summary>

`bench run` exits 0, or 1 under `--min-pass`: `packages/agent-harness/src/cli.ts:286-304`, `packages/agent-harness/src/bench/gate.ts:7-17`. The default model: `packages/agent-harness/src/agent/provider.ts:37`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - The smoke bench has seven tasks, and three of its graders only look for a string in the goal. It shows that your agent runs under a bench, not how good it is.
> - Without trace events passed to `buildFailureReport`, the classes rest on each result's counts. The report's suspects and component ranking are fixed labels for the benchmark agent's modules, not parts of your agent.
> - `runBench` treats every requirement of a bench, such as Docker or a dataset, as met unless you pass a `checkRequirement` probe; the CLI passes one.

<details><summary>Source</summary>

Suspects are fixed per class: `packages/agent-harness/src/bench/failure-patterns.ts:94-194`. Requirements without a probe: `packages/agent-harness/src/bench/runner.ts:58-63`.

</details>

## If something goes wrong

- **`failed <task>: agent_crash (agent threw: …)`:** your agent threw, for example because the model endpoint could not be reached. The bench counts the attempt as failed and carries on. Fix the error it quotes.
- [Exit codes: the agent-harness bin](../../reference/exit-codes.md#the-agent-harness-bin): what each `agent-harness` command returns.

## Related

<!-- cards -->
- [Benchmarking](../../production/benchmarking.md): every bench option, your own benches, and the benchmark agent.
- [Read a pass rate next to its floor](../../production/benchmarking.md#read-a-pass-rate-next-to-its-floor): more agents that do no work.
- [Cookbook 60 · Bench your agent](../../../../examples/cookbook/60-bench-your-agent/README.md): the same comparison, with a live Vertex AI run.
- [Catch regressions](catch-regressions.md): eval suites for the cases you write yourself.
<!-- /cards -->
