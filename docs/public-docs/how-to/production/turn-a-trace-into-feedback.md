# Turn a trace into feedback
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/production/hp2/turn-a-trace-into-feedback/check.test.ts evidence=ci-replay applies-to=sdk,cli -->

When a production run goes wrong, capture what it teaches for review, and turn its trace into a regression case that fails without the fix.

## When to use

- **A production run went wrong** and the lesson must not be lost ([steps](#steps)).
- **The fix needs a test that fails without it** ([Turn the trace into a regression case](#turn-the-trace-into-a-regression-case)).
- **Learning items should be reviewed** before they change anything ([Capture what it teaches](#capture-what-it-teaches)).

## When not to use

- **Failures you can write by hand** ([Catch regressions](catch-regressions.md)).
- **You want trends over many runs** ([Run online evals](run-online-evals.md)).

## Before you start

- A built checkout, with `omega` on your `PATH` ([CLI](../../get-started/cli-workflows.md#an-omega-command-for-scripts-and-ci)).
- An app that runs an agent spec, such as `omega.agent.json`, with its tools in code. The example is in `examples/docs/how-to/production/hp2/turn-a-trace-into-feedback/`.
- A key for your model's vendor, here `OPENAI_API_KEY`.
- Read [Self-improvement](../../production/self-improvement-learning.md#learning-items-from-evidence-to-reviewed-work) for what happens to learning items after review.

## Steps

<!-- steps -->
### Give the app a trace file

A `FileTraceSink` keeps every event of every run in one JSON file. The app loads the spec and registers the tool's code under the name the spec lists:

<!-- include: examples/docs/how-to/production/hp2/turn-a-trace-into-feedback/trace-to-feedback.ts#L4-L40 -->
```ts
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  FileTraceSink,
  createOmega,
  createProviderFromModel,
  createRegressionSuiteFromTraceEvents,
  parseAgentSpec,
  tool,
  type EvalSuite,
  type TraceSink
} from "@omega/core";

const TRACE_FILE = ".omega/traces/production.json";

/** The order service. `down` makes it fail as it did in production. */
const lookupOrder = (down: boolean) =>
  tool({
    name: "lookup_order",
    description: "Look up an order's status by its id.",
    inputSchema: { orderId: "string" },
    annotations: { readOnly: true },
    execute: ({ orderId }: { orderId: string }) => {
      if (down) throw new Error("Order service timed out");
      return { orderId, status: "shipped" };
    }
  });

/** The app: the spec file, the tool's code, and where the trace goes. */
export function orderDesk(trace: TraceSink, { down = false } = {}) {
  const spec = parseAgentSpec(JSON.parse(readFileSync("omega.agent.json", "utf8")));
  return createOmega({
    providers: [createProviderFromModel(spec.model)],
    agents: [spec],
    tools: [lookupOrder(down)],
    trace // (1)
  });
}
```

<!-- annotations -->
1. Every event of every run goes here: the model calls, each tool call and its result, and how the run ended.

### Find the failed run

Each run's result carries its `traceId`, the key to its events in the file. Log it with every answer:

<!-- include: examples/docs/how-to/production/hp2/turn-a-trace-into-feedback/trace-to-feedback.ts#L42-L46 -->
```ts
// Step 2: every production run appends its events to the trace file.
export async function answer(question: string, options: { down?: boolean } = {}) {
  const result = await orderDesk(new FileTraceSink(TRACE_FILE), options).run(question);
  return result; // (1)
}
```

<!-- annotations -->
1. `result.traceId`, and `result.toolResults`, where a failed call has `ok: false` and its `error`.

### Capture what it teaches

`omega learning feedback-from-trace` reads the run's events and records a learning item for each failure it finds:

<!-- verified-by: examples/docs/how-to/production/hp2/turn-a-trace-into-feedback/check.test.ts -->
<!-- include: examples/docs/how-to/production/hp2/turn-a-trace-into-feedback/project/feedback.sh#L5-L6 -->
```bash
omega learning feedback-from-trace "$1" --spec omega.agent.json \
  --trace-file .omega/traces/production.json
```

A failed tool call, a failed run and an agent contract that is not `ready` each become an item. Each is stored as a `candidate` in `.omega/learning.json`, for a person to review.

### Turn the trace into a regression case

`createRegressionSuiteFromTraceEvents` builds a one-case suite from the run's events. Add what a correct answer must contain:

<!-- include: examples/docs/how-to/production/hp2/turn-a-trace-into-feedback/trace-to-feedback.ts#L48-L60 -->
```ts
// Step 4: turn one run's trace into a regression suite, and say what the answer must contain.
export async function regressionFromTrace(traceId: string, question: string) {
  const events = await new FileTraceSink(TRACE_FILE).list(traceId); // (1)
  const suite = createRegressionSuiteFromTraceEvents(events, {
    id: "order-lookup-timeout",
    input: question, // (2)
    expectedOutputContains: ["shipped"] // (3)
  });
  mkdirSync("regressions", { recursive: true });
  const file = "regressions/order-lookup-timeout.eval.json";
  writeFileSync(file, `${JSON.stringify(suite, null, 2)}\n`);
  return suite;
}
```

<!-- annotations -->
1. Only this run's events.
2. Required: a trace does not keep the run's input.
3. The fix: without it, the case only checks that the replay takes the same path.

### Replay it, and stop when the fix passes

Run the case against the app, in CI or before you ship the fix:

<!-- include: examples/docs/how-to/production/hp2/turn-a-trace-into-feedback/trace-to-feedback.ts#L62-L66 -->
```ts
// Step 5: replay the case against the agent, with the order service fixed or still down.
export async function replay(suite: EvalSuite, options: { down?: boolean } = {}) {
  const trace = new FileTraceSink(".omega/traces/replay.json");
  return orderDesk(trace, options).evaluate(suite);
}
```
<!-- /steps -->

<details><summary>Source</summary>

What becomes an item: a failed `tool.finished`, a `run.failed`, a failed workflow step and a contract that is not `ready`: `packages/core/src/learning.ts:6031-6077`, `packages/core/src/learning.ts:6152-6166`. The command: `packages/cli/src/learning-command.ts:290-359`. The suite builder and its judges: `packages/core/src/regression.ts:221-348`.

</details>

## Check that it works

CI runs the steps in a scratch copy of the project, with the real OpenAI provider code against recorded responses. The order service is down for the production run and the first replay:

<!-- verified-by: examples/docs/how-to/production/hp2/turn-a-trace-into-feedback/check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp2/turn-a-trace-into-feedback/check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp2/turn-a-trace-into-feedback/check.ts -->
```text
production run <trace id>: I couldn't look up order A-100: the order service did not answer.
  lookup_order: ok=false, error=Order service timed out
$ bash feedback.sh <trace id>
trace learning feedback <trace id>
source: trace
trace events: 33
experiences: 2
items: 2
- <learning id>: candidate Resolve contract issues before executing agent order-desk again.
- <learning id>: candidate Fix or route around runtime tool lookup_order after trace <trace id>
(exit 0)
regressions/order-lookup-timeout.eval.json: trace-shape, no-run-failure, turn-budget, tool-sequence, tool-success-rate, expected-output-contains
replay, order service still down: failed (expected-output-contains)
replay, order service fixed: passed
```

The second item is the timeout. The first comes from the run's contract check: the spec declares no sandbox, so the contract is `degraded`, not `ready`. The case replays the traced path: the same question, `lookup_order` and nothing else, at most two model calls. Built from a run whose tool failed, its `tool-success-rate` asks for nothing, so `expected-output-contains` is what fails while the order service gives no answer.

## Variations

<!-- tabs -->
<!-- tab: From an eval run -->
`omega learning feedback-from-eval <evalRunId> --spec omega.agent.json --eval-store .omega/evals.json` learns from the failed cases of a recorded eval run, one item per failed case. `omega eval --spec omega.agent.json --suite omega.eval.json --record-run` records one in `.omega/evals.json` (`--eval-store` names another) and prints its id as `Eval run: <id>`. To record a replay from code instead:

<!-- include: examples/docs/how-to/production/hp2/turn-a-trace-into-feedback/record-replay.ts#L3-L16 -->
```ts
import { readFileSync } from "node:fs";
import {
  FileEvalRegistry,
  parseAgentSpec,
  type EvalSuite,
  type EvalSuiteResult
} from "@omega/core";

export async function recordReplay(suite: EvalSuite, result: EvalSuiteResult) {
  const agent = parseAgentSpec(JSON.parse(readFileSync("omega.agent.json", "utf8")));
  const registry = new FileEvalRegistry(".omega/evals.json");
  const record = await registry.recordRun({ suite, agent, result, label: "service-down" });
  return record.id; // (1)
}
```

<!-- annotations -->
1. The run id `feedback-from-eval` takes.
<!-- tab: In code -->
`app.learnFromTrace(traceId)` captures items from a trace in code, into the app's learning store, and reads the events from the app's trace sink ([Trace learning](../../production/self-improvement.md#trace-learning-omegatracelearningoptions)).
<!-- tab: Queue for review -->
Add `--queue-reviews` to `feedback-from-trace` to plan follow-up work for each item. Every draft, eval suites and regression packs included, waits in a review queue; nothing reaches the eval or regression store before a person approves and applies it (`--save-without-review` saves those two at once instead). [Learning items](../../production/self-improvement-learning.md#learning-items-from-evidence-to-reviewed-work) covers review and apply.
<!-- /tabs -->

<details><summary>Source</summary>

`omega eval --record-run` records the run: `packages/cli/src/eval-registry-store.ts:46-70`. `feedback-from-eval` looks the run up in the eval store: `packages/cli/src/learning-command.ts:223-288`. `--queue-reviews` plans, materializes and queues: `packages/cli/src/learning-command.ts:761-862`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - The trace keeps a failed tool's error text with secret-shaped values redacted and cut to 2,000 characters, so the item quotes it as recorded (`failed: Order service timed out`). The full text is in the run's `toolResults`.
> - A `FileTraceSink` keeps every event of its file in memory, and the file keeps growing unless you rotate it. Rotate the file, or [export traces to a collector](export-traces-to-otlp.md).
> - The text output cuts each item to 96 characters; `--json` prints it whole.

## If something goes wrong

- **`No trace events found for <trace id> in <file>`**: the id is not in that file. Check the `--trace-file` path and the id.
- **`Eval run not found: <id>`**: `feedback-from-eval` found no agent or workflow eval run with that id in `--eval-store`.
- **`Cannot create a regression suite from an empty trace.`**: `list(traceId)` returned nothing; the id and the file do not match.
- [Evals and releases](../../help/troubleshooting/evals-and-releases.md): a regression suite that does not load or run.

## Related

<!-- cards -->
- [Self-improvement](../../production/self-improvement.md): learning items, review, and the promotion gate.
- [Evals: regression suites](../../production/evals.md#regressionsuitefromtraceoptions): every option of the suite builder.
- [Catch regressions](catch-regressions.md): regression suites from failed eval cases.
- [Observability](../../production/observability.md): where traces go, and how to export them.
<!-- /cards -->
