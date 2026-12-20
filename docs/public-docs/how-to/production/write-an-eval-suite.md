# Write an eval suite
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/production/hp2/write-an-eval-suite/check.test.ts applies-to=cli -->

Write questions and required answer content, then run `omega eval` on your model.

## When to use

- **A change must not break answers that matter** ([steps](#steps)).
- **CI should fail when a case fails** ([Fix the agent, then run the suite in CI](#fix-the-agent-then-run-the-suite-in-ci)).
- **You judge what an answer says,** not its exact words ([Write a case for each answer that matters](#write-a-case-for-each-answer-that-matters)).

<details><summary>Source</summary>

The live test runs `ci-eval.sh` as written, with the `OMEGA_MODEL_*` variables pointed at a real model and its own two-line `omega` script first on `PATH`, of the same shape as [An `omega` command for scripts and CI](../../get-started/cli-workflows.md#an-omega-command-for-scripts-and-ci): `OMEGA_DOCS_LIVE=1 node --import tsx --test examples/docs/how-to/production/hp2/write-an-eval-suite/ci-eval.live.test.ts` (Ollama; add `OMEGA_DOCS_LIVE_GATEWAY=vertex OMEGA_VERTEX_CREDS=<key file>` for Vertex AI). CI does not run it. `qwen2.5:3b` on Ollama passed 3/3 cases on one run and 2/3 (score 0.889) on another; Gemini 3.5 Flash also passed 3/3 on one run and 2/3 on another. A real model's suite result can change between runs, so keep the cases about what must be said.

</details>

## When not to use

- **Many right wordings, no fixed words to look for.** Use a judge model ([Write a model-graded judge](write-a-model-graded-judge.md)).
- **The behaviour spans several turns** ([Simulate conversations](simulate-conversations.md)).
- **Unit tests of tool calls with no model** ([Test without an API key](test-without-an-api-key.md)).

## Before you start

- A built checkout, with `omega` on your `PATH`, not a shell function ([CLI](../../get-started/cli-workflows.md#an-omega-command-for-scripts-and-ci)).
- An agent spec, such as `omega init returns-desk` scaffolds. The example project is `examples/docs/how-to/production/hp2/write-an-eval-suite/project/`.
- For your model, an OpenAI-compatible endpoint and key. Keyless, [Check that it works](#check-that-it-works) runs the suite against a loopback stand-in model.
- Read [Evals](../../production/evals.md) for what a suite and a judge are.

## Steps

<!-- steps -->
### Start from the agent you ship

Its instructions state the return window and where refunds go, and its `model` is the provider id the steps register:

<!-- include: examples/docs/how-to/production/hp2/write-an-eval-suite/project/omega.agent.json -->
```json
{
  "id": "returns-desk",
  "name": "Returns desk",
  "instructions": "You answer questions about returns. Returns are accepted within 30 days of delivery. Refunds go back to the original payment method within 5 business days.",
  "model": "openai:gpt-4o-mini"
}
```

### Write a case for each answer that matters

A case is one input. Judges under the suite's `judges` run on every case, before the case's own. No run may fail, and each answer must take one model call:

<!-- include: examples/docs/how-to/production/hp2/write-an-eval-suite/project/omega.eval.json -->
```json
{
  "id": "returns-desk",
  "name": "Returns desk: answers a customer can act on",
  "judges": [
    { "id": "no-run-failure", "kind": "trace.excludes", "params": { "kinds": ["run.failed"] } },
    { "id": "one-model-call", "kind": "trace.max_turns", "params": { "max": 1 } }
  ],
  "cases": [
    {
      "id": "return-window",
      "input": "Can I still return shoes I bought three weeks ago?",
      "tags": ["policy"],
      "judges": [
        { "id": "states-window", "kind": "output.contains", "params": { "text": "30 days" } }
      ]
    },
    {
      "id": "damaged-item",
      "input": "My blender arrived cracked. What should I do?",
      "judges": [
        { "id": "asks-for-photo", "kind": "output.contains", "params": { "any": ["photo", "picture"] } }
      ]
    },
    {
      "id": "refund-method",
      "input": "Where does my refund go, and when?",
      "judges": [
        {
          "id": "original-payment",
          "kind": "output.regex",
          "params": { "pattern": "original (payment|card)", "flags": "i" }
        },
        { "id": "gives-timing", "kind": "output.contains", "params": { "text": "business days" } }
      ]
    }
  ]
}
```

`output.contains` with `any` passes when one of the words appears; with `text` or `all`, every one must. Judge what the answer must say, not its exact wording. [Judges](../../production/evals.md#judges) lists every kind, including the tool judges.

### Run the suite on your model

Set `OMEGA_MODEL_BASE_URL` (for example `https://api.openai.com/v1`), `OMEGA_MODEL` (the model name the endpoint expects) and `OMEGA_MODEL_API_KEY`. Then run the suite from the project directory:

<!-- verified-by: examples/docs/how-to/production/hp2/write-an-eval-suite/check.test.ts -->
<!-- include: examples/docs/how-to/production/hp2/write-an-eval-suite/project/ci-eval.sh#L6-L7 -->
```bash
omega eval --spec omega.agent.json --suite omega.eval.json \
  --provider chat-completions --provider-id openai:gpt-4o-mini
```

Each case is a fresh run of the spec: its instructions become the system prompt and the case's `input` the user message. `--provider-id` registers the endpoint under the spec's `model`, so the two must be equal.

### Read why a case failed

`--json` adds the answer each case got, and each judge's `score` and `reason`:

<!-- verified-by: examples/docs/how-to/production/hp2/write-an-eval-suite/check.test.ts -->
```bash
omega eval --spec omega.agent.json --suite omega.eval.json \
  --provider chat-completions --provider-id openai:gpt-4o-mini --json > result.json
```

In `result.json`, `cases[].output` is the answer and `cases[].judges[]` holds each judge's `passed`, `score` and `reason`.

### Fix the agent, then run the suite in CI

If any case fails, keep changing the instructions, not the suite. Give the command to CI as a script. `omega eval` exits 1 when any case fails, so a job that runs `bash ci-eval.sh` from the project directory fails with it:

<!-- verified-by: examples/docs/how-to/production/hp2/write-an-eval-suite/check.test.ts -->
<!-- include: examples/docs/how-to/production/hp2/write-an-eval-suite/project/ci-eval.sh -->
```bash
#!/usr/bin/env bash
# Run the returns desk's eval suite on your model, from the project directory. Your shell or CI job
# sets OMEGA_MODEL_BASE_URL, OMEGA_MODEL and OMEGA_MODEL_API_KEY. The script exits 1 when a case
# fails, so the CI job fails too.
set -euo pipefail
omega eval --spec omega.agent.json --suite omega.eval.json \
  --provider chat-completions --provider-id openai:gpt-4o-mini
```
<!-- /steps -->

<details><summary>Source</summary>

The command, its default spec path and its exit code: `packages/cli/src/cli-main.ts:6139-6201`. The provider flags and the endpoint variables: `packages/cli/src/cli-main.ts:7739-7762`. Suite judges run before the case's: `packages/core/src/evals.ts:362`. A case's score is the weighted mean of its judges, and a failed required judge fails the case: `packages/core/src/evals.ts:451-453`, with `required` defaulting to true at `packages/core/src/evals.ts:103-108`. The suite score is the mean of the cases: `packages/core/src/evals.ts:379`. The JSON fields: `packages/core/src/evals.ts:534-574`.

</details>

## Check that it works

CI runs `ci-eval.sh` against a stand-in endpoint that follows only the rules the instructions state, adds a rule, and runs it again:

<!-- verified-by: examples/docs/how-to/production/hp2/write-an-eval-suite/check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp2/write-an-eval-suite/check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp2/write-an-eval-suite/check.ts -->
```text
$ bash ci-eval.sh
Eval suite: returns-desk
Provider: chat-completions (model gpt-4o-mini, provider id openai:gpt-4o-mini)
Spec: omega.agent.json
Suite: omega.eval.json
Result: failed (2/3 cases, score 0.889)

- return-window: passed score=1.000 trace=<trace id>
- damaged-item: failed score=0.667 trace=<trace id>; failed: asks-for-photo
  output: Sorry it arrived cracked. You can return it within 30 days of delivery.
- refund-method: passed score=1.000 trace=<trace id>
(exit 1)
$ omega eval ... --json > result.json
answer: damaged-item: Sorry it arrived cracked. You can return it within 30 days of delivery.
why: damaged-item / asks-for-photo: Output contained 0/2 expected text fragment(s). Expected any of: "photo", "picture".
$ bash ci-eval.sh   # after adding the photo rule to the instructions
Eval suite: returns-desk
Provider: chat-completions (model gpt-4o-mini, provider id openai:gpt-4o-mini)
Spec: omega.agent.json
Suite: omega.eval.json
Result: passed (3/3 cases, score 1.000)

- return-window: passed score=1.000 trace=<trace id>
- damaged-item: passed score=1.000 trace=<trace id>
- refund-method: passed score=1.000 trace=<trace id>
(exit 0)
```

The instructions did not say to ask for a photo, so `damaged-item` passed two of three judges and failed: a judge is required unless it sets `"required": false`. The fix was one sentence: "If an item arrived damaged, ask for a photo of the damage."

## Variations

<!-- tabs -->
<!-- tab: No API key -->
Use `model: "echo"` without provider flags to check loading, not answer quality. [Recipe 55](../../../../examples/cookbook/55-regression-and-trajectory-evals/README.md#run-it) demonstrates scripted tool-path failures and regression artifacts. Its demo and optional live branch exit zero on normal completion despite failed verdicts: neither is a CI quality gate.
<!-- tab: Anthropic -->
Pass `--provider anthropic --provider-id <the spec's model> --model <model name>`, with your key in `ANTHROPIC_API_KEY`. As with `chat-completions`, `--provider-id` must equal the spec's `model`, whatever that string says.
<!-- tab: In code -->
`app.evaluate(suite)` takes the suite, as JSON or in shorthand, and returns every case's run output. [Evals](../../production/evals.md#smallest-working-example).
<!-- tab: Keep the failures -->
Add `--regression-out regressions.eval.json` to write the failed cases as a suite of their own, and run it on every change. [Catch regressions](catch-regressions.md).
<!-- /tabs -->

<details><summary>Source</summary>

The `echo` provider is the default: `packages/cli/src/cli-main.ts:7732-7737`, and it answers `Echo: <last user message>`: `packages/core/src/models.ts:610-619`. The Anthropic flags and key: `packages/cli/src/cli-main.ts:7764-7790`. `app.evaluate` takes an `EvalSuite` or the shorthand form: `packages/core/src/framework.ts:1153`, `packages/core/src/framework.ts:2471-2483`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Each case runs once unless you pass `--repeats N`. Repeat real-model cases before trusting a pass; a repeated case passes only when every run passes.
> - Without `--record-run`, `omega eval` records nothing. The flag saves suite, agent and result to `.omega/evals.json` (override with `--eval-store`, label with `--label`) and prints the run ID. Keep `--json` as [release evidence](gate-a-release-in-ci.md).
> - No judge kind asks a model, so a correct answer in other words fails `output.contains`. [Write a model-graded judge](write-a-model-graded-judge.md) grades meaning.

<details><summary>Source</summary>

Each case runs once, in order, unless `repeats` is set: `packages/core/src/evals.ts:370-377`, `packages/core/src/eval-repeats.ts:70-108`. A run that throws fails only its case: `packages/core/src/evals.ts:407-416`.

</details>

## If something goes wrong

- **`No provider is registered for model 'openai:gpt-4o-mini'. Register a provider matching the agent's model id: providers: [model] for createOmega/runAgent, or registry.register(model) on a ProviderRegistry for createAgentContract/OmegaRuntime. runAgent's providerFromModel is consulted only for vendor:model ids when no providers are given.`** `--provider-id` is missing or differs from the spec's `model`. Pass the spec's `model` as `--provider-id`.
- **`Missing --base-url or OMEGA_MODEL_BASE_URL for chat-completions provider.`** Set `OMEGA_MODEL_BASE_URL`, or pass `--base-url`.
- [Evals and releases](../../help/troubleshooting/evals-and-releases.md): a suite that does not load, or a judge that fails.

## Related

<!-- cards -->
- [Evals: run a suite from the CLI](../../production/evals.md#run-a-suite-from-the-cli): every `omega eval` flag.
- [Eval suite file format](../../reference/file-formats/eval-suite.md): every field of the suite file.
- [Catch regressions](catch-regressions.md): judge the tool path, and keep failed cases as a suite.
- [Gate a release in CI](gate-a-release-in-ci.md): attach the result to a release record.
<!-- /cards -->
