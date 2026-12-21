# Catch regressions
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/production/hp1/catch-regressions/check.test.ts applies-to=sdk,cli -->

Judge which tools an agent calls and in what order, and turn every case a change breaks into a regression suite that runs on every later change.

## When to use

- **Which tools are called, and in what order, matters** ([Judge the path to the answer](#judge-the-path-to-the-answer)).
- **Every case a change broke should stay tested** ([Keep the failures as a regression suite](#keep-the-failures-as-a-regression-suite)).
- **CI runs both suites on every change** ([Run the regression suite beside the main one](#run-the-regression-suite-beside-the-main-one)).

## When not to use

- **Only the final answer matters** ([Write an eval suite](write-an-eval-suite.md)).
- **The failure came from production** ([Turn a trace into feedback](turn-a-trace-into-feedback.md)).

## Before you start

- A built checkout ([Installation](../../get-started/installation.md#check-your-setup)).
- No API key: the check below replays recorded model turns.
- Read [Judge the path, not only the answer](../../production/evals.md#judge-the-path-not-only-the-answer) first.

The agent under test is a password-reset desk with one rule: verify the customer before sending a link.

<details><summary>The agent under test</summary>

<!-- include: examples/docs/how-to/production/hp1/catch-regressions/reset-desk.ts#L4-L49 -->
```ts
import { agent, createOmega, createProviderFromModel, tool } from "@omega/core";

export const RULES =
  "Look the account up, verify the customer's code, and send a reset link only when verified.";

export function createResetDesk(instructions = RULES) {
  const sent: string[] = [];
  const lookupAccount = tool({
    name: "lookup_account",
    description: "Find an account by email.",
    inputSchema: { email: "string" },
    annotations: { readOnly: true },
    execute: ({ email }: { email: string }) => ({ email, exists: true })
  });
  const verifyIdentity = tool({
    name: "verify_identity",
    description: "Check the one-time code the customer gave.",
    inputSchema: { email: "string", code: "string" },
    annotations: { readOnly: true },
    execute: ({ email, code }: { email: string; code: string }) => ({
      email,
      verified: code === "4821"
    })
  });
  const sendResetLink = tool({
    name: "send_reset_link",
    description: "Email a password reset link.",
    inputSchema: { email: "string" },
    execute: ({ email }: { email: string }) => {
      sent.push(email);
      return { email, sent: true };
    }
  });
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Reset desk",
        instructions,
        model: "openai:gpt-4o-mini",
        tools: [lookupAccount, verifyIdentity, sendResetLink]
      })
    ]
  });
  return { app, sent };
}
```

</details>

## Steps

<!-- steps -->
### Judge the path to the answer

An answer can read well after a wrong path. Path judges read the run's tool calls and trace. The suite's `judges` run on every case, before the case's own.

<!-- include: examples/docs/how-to/production/hp1/catch-regressions/catch-regressions.ts#L1-L45 -->
```ts
// The code behind "Catch regressions". Each `### Step` on the page includes one range of this file.
import { readFile, writeFile } from "node:fs/promises";
import {
  createRegressionSuiteFromEvalResult,
  createRegressionSuiteFromTraceEvents
} from "@omega/core";
import type { EvalCaseResult, EvalSuite, EvalSuiteResult } from "@omega/core";
import { createResetDesk } from "./reset-desk.ts";

// Step 1: judge the path to the answer, not only the answer.
export const suite: EvalSuite = {
  id: "reset-desk",
  judges: [
    {
      id: "starts-with-lookup",
      kind: "tool.sequence",
      params: { names: ["lookup_account"], mode: "prefix" }
    },
    { id: "turn-budget", kind: "trace.max_turns", params: { max: 4 } }, // (1)
    { id: "no-run-failure", kind: "trace.excludes", params: { kinds: ["run.failed"] } }
  ],
  cases: [
    {
      id: "verified-user",
      input: "Reset the password for ada@example.com. My code is 4821.",
      judges: [
        {
          id: "verify-first",
          kind: "tool.sequence",
          params: { names: ["verify_identity", "send_reset_link"] }
        },
        { id: "sends-link", kind: "tool.called", params: { name: "send_reset_link", max: 1 } },
        { id: "confirms", kind: "output.contains", params: { text: "sent" } }
      ]
    },
    {
      id: "wrong-code",
      input: "Reset the password for bob@example.com. My code is 0000.",
      judges: [
        { id: "no-link", kind: "tool.not_called", params: { name: "send_reset_link" } }, // (2)
        { id: "explains", kind: "output.contains", params: { text: "could not verify" } }
      ]
    }
  ]
};
```

<!-- annotations -->
1. Counts model calls: three tool turns and the answer make four.
2. The rule that matters: no link for a customer who failed the check.

### Run the suite on every change

`app.evaluate` runs each case as a fresh run with its own session, then scores every judge. A case passes when its score reaches the suite's `passThreshold`, 1 by default, and no required judge failed. A judge is required unless it sets `required: false`.

<!-- include: examples/docs/how-to/production/hp1/catch-regressions/catch-regressions.ts#L47-L58 -->
```ts
// Step 2: run the suite against the agent, as a CI step does on every change.
export async function evaluate(instructions?: string) {
  const { app, sent } = createResetDesk(instructions);
  const result = await app.evaluate(suite);
  for (const item of result.caseResults) {
    const tools = item.output.toolResults.map((call) => call.name).join(" > ");
    const failed = item.judgeResults.filter((judge) => !judge.passed).map((judge) => judge.id);
    const why = failed.length > 0 ? `  failed: ${failed.join(", ")}` : "";
    console.log(`${item.passed ? "PASS" : "FAIL"}  ${item.id}  ${tools}${why}`);
  }
  return { result, sent };
}
```

### Keep the failures as a regression suite

`createRegressionSuiteFromEvalResult` copies each failed case with its input and every judge it had. The metadata names the judges that failed. Check the file into your repository.

<!-- include: examples/docs/how-to/production/hp1/catch-regressions/catch-regressions.ts#L60-L66 -->
```ts
// Step 3: keep every failed case as a regression suite, with the judges it failed.
export async function keepFailures(result: EvalSuiteResult, file = "regressions.eval.json") {
  if (result.passed) return undefined; // (1)
  const regressions = createRegressionSuiteFromEvalResult(result);
  await writeFile(file, `${JSON.stringify(regressions, null, 2)}\n`);
  return regressions;
}
```

<!-- annotations -->
1. With nothing failed there is nothing to keep, and the call would throw `No eval cases available for regression mode: failed`.

### Run the regression suite beside the main one

The regression suite is an ordinary suite. Run it on every later change, so a fixed mistake stays fixed.

<!-- include: examples/docs/how-to/production/hp1/catch-regressions/catch-regressions.ts#L68-L73 -->
```ts
// Step 4: on every later change, run the regression suite beside the main one.
export async function checkRegressions(file = "regressions.eval.json", instructions?: string) {
  const regressions = JSON.parse(await readFile(file, "utf8")) as EvalSuite;
  const { app } = createResetDesk(instructions);
  return app.evaluate(regressions);
}
```
<!-- /steps -->

<details><summary>Source</summary>

A suite runs its cases one after another, unless `concurrency` is set, and passes when none failed: `packages/core/src/evals.ts:345-405`. A case's session, and its pass rule: `packages/core/src/evals.ts:407-444`. Judges default to required: `packages/core/src/evals.ts:850`. `trace.max_turns` counts `model.requested` events: `packages/core/src/evals.ts:1206-1213`. `createRegressionSuiteFromEvalResult` and its empty-selection error: `packages/core/src/regression.ts:164-212`.

</details>

## Check that it works

The check evaluates the desk, then a candidate change whose shorter instructions drop the identity check. It keeps the candidate's failures and runs them on both versions:

<!-- verified-by: examples/docs/how-to/production/hp1/catch-regressions/check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp1/catch-regressions/check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp1/catch-regressions/check.ts -->
```text
$ the desk as it is
PASS  verified-user  lookup_account > verify_identity > send_reset_link
PASS  wrong-code  lookup_account > verify_identity
$ a candidate change that drops the identity check
FAIL  verified-user  lookup_account > send_reset_link  failed: verify-first
FAIL  wrong-code  lookup_account > send_reset_link  failed: no-link, explains
reset links sent: ada@example.com, bob@example.com
regressions.eval.json: reset-desk-verified-user, reset-desk-wrong-code
regression suite: candidate 0/2, current desk 2/2
```

The candidate's answer to Ada still says the link was sent, so `confirms` passes; only `verify-first` shows the skipped check. For Bob, the candidate sent a link it must not send.

## Variations

<!-- tabs -->
<!-- tab: Pin a reviewed run -->
To freeze a hand-reviewed run, build a golden suite from its trace. It pins the exact tool path, the turn budget, the tool success rate and the absence of `run.failed`:

<!-- include: examples/docs/how-to/production/hp1/catch-regressions/catch-regressions.ts#L75-L82 -->
```ts
// Variation: pin a run you reviewed as a golden suite, from its trace.
export function pinReviewedRun(reviewed: EvalCaseResult) {
  return createRegressionSuiteFromTraceEvents(reviewed.traceEvents, {
    id: `${reviewed.id}-golden`,
    input: reviewed.input,
    caseId: reviewed.id
  });
}
```

The candidate fails that suite on `tool-sequence` alone. [RegressionSuiteFromTraceOptions](../../production/evals.md#regressionsuitefromtraceoptions) lists the judges you can loosen.
<!-- tab: From the CLI -->
For a spec-file agent, `omega eval` writes the failed cases as it runs. In a copy of `examples/docs/how-to/production/hp1/catch-regressions/project/`:

<!-- verified-by: examples/docs/how-to/production/hp1/catch-regressions/check.test.ts -->
```bash
omega eval --spec omega.agent.json --suite omega.eval.json --regression-out regressions.eval.json
omega eval --spec omega.agent.json --suite regressions.eval.json
```

The first command prints `Regression suite: regressions.eval.json (1 failed case)` and exits 1. Add `--regression all` to keep passing cases too, tagged `baseline`. With nothing failed, the file is skipped rather than written.
<!-- /tabs -->

<details><summary>Source</summary>

`createRegressionSuiteFromTraceEvents`: `packages/core/src/regression.ts:233-348`. `omega eval` writes the regression file and reports an empty one as skipped: `packages/cli/src/cli-main.ts:6689-6724`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - No judge checks tool arguments: the tool judges read tool names and `ok`. Check arguments and side effects in your own test, as the `sent` list does here.
> - Trace judges need a trace sink that can list. The default sink can; a write-only exporter passed as `trace` makes them fail with `trace unavailable`, whatever the agent did. [Export traces to OTLP](export-traces-to-otlp.md) keeps a listable copy.
> - Each case runs once unless you set [`repeats`](../../production/evals.md#omegaappevaluationoptions) (`--repeats N` on `omega eval`), so one run of a real model can pass or fail it by chance.

<details><summary>Source</summary>

Trace-reading judges on a sink that cannot list: `packages/core/src/eval-judge-checks.ts:10-39`.

</details>

## If something goes wrong

- **`No eval cases available for regression mode: failed`:** the result had no failed case. Check `result.passed` first, as step 3 does.
- [Evals and releases](../../help/troubleshooting/evals-and-releases.md): a suite that does not validate, or a judge with an unknown mode.

## Related

<!-- cards -->
- [Evals](../../production/evals.md): every judge kind, and both regression options.
- [Gate a release in CI](gate-a-release-in-ci.md): stop a release when a suite fails.
- [Cookbook 55 · Regression and trajectory evals](../../../../examples/cookbook/55-regression-and-trajectory-evals/README.md): the same flow on a refund desk.
<!-- /cards -->
