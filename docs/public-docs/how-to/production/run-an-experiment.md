# Run an experiment
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/production/hp2/run-an-experiment/check.test.ts applies-to=cli,sdk -->

Score several versions of an agent the same way, let `omega experiment run` pick the best one, and get a proposal to switch only when it beats today's version by a margin you set.

## When to use

- **Several versions of an agent compete** on the same suite ([steps](#steps)).
- **Switch only when the winner beats today's version by a margin** ([Run the experiment](#run-the-experiment)).
- **You need a rollback reference** with the proposal ([Check that it works](#check-that-it-works)).

## When not to use

- **Two versions, pass or fail** ([A/B test a workflow](ab-test-a-workflow.md)).
- **Only the prompt changes** ([Optimize a prompt or workflow](optimize-a-prompt-or-workflow.md)).

## Before you start

- A built checkout, with `omega` on your `PATH`, not a shell function ([CLI](../../get-started/cli-workflows.md#an-omega-command-for-scripts-and-ci)).
- The versions to compare, as agent spec files, and an eval suite to score them ([Write an eval suite](write-an-eval-suite.md)). The example project is `examples/docs/how-to/production/hp2/run-an-experiment/project/`.
- For your model, an OpenAI-compatible endpoint and key. Keyless, [Check that it works](#check-that-it-works) runs against a loopback stand-in model. Scoring runs every case once for every version; `omega experiment run` itself calls no model.
- Read [Simulation and optimization](../../production/evals.md#simulation-and-optimization) for how experiments relate to `omega optimize`.

## Steps

The steps build `experiment.sh`, which a CI job or a person runs from the project directory.

<!-- steps -->
### Keep each version as a spec file

`specs/current.agent.json` is the returns desk you ship. `photo-rule` adds one rule to its instructions, and `short-policy` rewrites them shorter and drops the refund rule:

<!-- include: examples/docs/how-to/production/hp2/run-an-experiment/project/specs/photo-rule.agent.json -->
```json
{
  "id": "returns-desk",
  "name": "Returns desk",
  "instructions": "You answer questions about returns. Returns are accepted within 30 days of delivery. Refunds go back to the original payment method within 5 business days. If an item arrived damaged, ask for a photo of the damage.",
  "model": "openai:gpt-4o-mini"
}
```

### Score every version on the same suite

Set `OMEGA_MODEL_BASE_URL`, `OMEGA_MODEL` and `OMEGA_MODEL_API_KEY` for your model, then run the suite once per version:

<!-- verified-by: examples/docs/how-to/production/hp2/run-an-experiment/check.test.ts -->
<!-- include: examples/docs/how-to/production/hp2/run-an-experiment/project/experiment.sh#L6-L14 -->
```bash
out=.omega/experiment
mkdir -p "$out"

# Step 2: score every version on the same suite. omega eval exits 1 when a case fails; the score
# is still written, so the loop carries on.
for version in current photo-rule short-policy; do
  omega eval --spec "specs/$version.agent.json" --suite omega.eval.json --json \
    --provider chat-completions --provider-id openai:gpt-4o-mini > "$out/$version.eval.json" || true
done
```

### Write the scores as variants

A variant is an `id` and a `descriptor`. `omega experiment run` reads only `descriptor.score`; `spec` rides along, so the proposal says which file to apply. The version you run today is the baseline:

<!-- verified-by: examples/docs/how-to/production/hp2/run-an-experiment/check.test.ts -->
<!-- include: examples/docs/how-to/production/hp2/run-an-experiment/project/experiment.sh#L16-L24 -->
```bash
# Step 3: turn each result into a variant: an id, and a descriptor that carries the score.
variant() {
  node -e 'const [id, file] = process.argv.slice(1);
    const score = Number(require(file).score.toFixed(3));
    console.log(JSON.stringify({ id, descriptor: { score, spec: `specs/${id}.agent.json` } }));' \
    "$1" "./$out/$1.eval.json"
}
variant current > "$out/baseline.json"
echo "[$(variant photo-rule), $(variant short-policy)]" > "$out/variants.json"
```

### Run the experiment

The winner is the variant with the highest score. It becomes a retain proposal only when its score minus the baseline's is more than `--baseline-margin`:

<!-- verified-by: examples/docs/how-to/production/hp2/run-an-experiment/check.test.ts -->
<!-- include: examples/docs/how-to/production/hp2/run-an-experiment/project/experiment.sh#L26-L28 -->
```bash
# Step 4: pick the highest score, and propose it only if it beats the current version by over 0.1.
omega experiment run --goal "Answer returns questions the way support needs" \
  --variants "$out/variants.json" --baseline "$out/baseline.json" --baseline-margin 0.1
```

The command exits 0 once it has a winner, with or without a proposal, 1 when the variants file is empty, and 2 when an input is missing or cannot be read.

Nothing applies a proposal (`applied` is `false` for every proposal): copy the winner's spec over the one you ship and commit it. `rollbackRef` names the version to restore. `--json` prints the outcome.
<!-- /steps -->

<details><summary>Source</summary>

The command reads `descriptor.score` and nothing else, and a missing or non-numeric score is 0: `packages/cli/src/experiment-command.ts:55-76`. Its exit codes: `packages/cli/src/experiment-command.ts:354`, and 2 for every input error from `packages/cli/src/experiment-command.ts:153-252`. The winner and the proposal: `packages/core/src/experiment.ts:224-253`.

</details>

## Check that it works

CI runs `experiment.sh` against a stand-in OpenAI-compatible endpoint that follows only the rules each version's instructions state, then prints the two files the script wrote:

<!-- verified-by: examples/docs/how-to/production/hp2/run-an-experiment/check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp2/run-an-experiment/check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp2/run-an-experiment/check.ts -->
```text
$ bash experiment.sh
experiment <experiment id> (goal: Answer returns questions the way support needs)
  variants evaluated: 2
  baseline score: 0.889

  variant [photo-rule] score=1 passed=true (score read from descriptor.score = 1)
  variant [short-policy] score=0.833 passed=true (score read from descriptor.score = 0.833)

  winner: photo-rule (score=1, improvement=+0.111)

  RETAIN PROPOSAL <proposal id>
    winner: photo-rule
    winnerScore: 1
    improvement: +0.111
    rollbackRef: current
    applied: false
(exit 0)
.omega/experiment/baseline.json: {"id":"current","descriptor":{"score":0.889,"spec":"specs/current.agent.json"}}
.omega/experiment/variants.json: [{"id":"photo-rule","descriptor":{"score":1,"spec":"specs/photo-rule.agent.json"}}, {"id":"short-policy","descriptor":{"score":0.833,"spec":"specs/short-policy.agent.json"}}]
```

`current` does not ask for a photo, so it scores 0.889; `photo-rule` passes every case; `short-policy` scores 0.833. The winner gains 0.111, more than 0.1, so it is proposed. With `--baseline-margin 0.2` it prints `no retain proposal`.

## Variations

<!-- tabs -->
<!-- tab: In code -->
`runExperiment` calls your evaluator for every version, so the evaluator can run the suite itself:

<!-- include: examples/docs/how-to/production/hp2/run-an-experiment/in-code.ts#L3-L47 -->
```ts
import { readFileSync } from "node:fs";
import {
  createOmega,
  createProviderFromModel,
  parseAgentSpec,
  parseEvalSuite,
  runExperiment,
  type ExperimentVariant
} from "@omega/core";

const read = (path: string) =>
  JSON.parse(readFileSync(new URL(`./project/${path}`, import.meta.url), "utf8"));

/** Score one version: run the eval suite against its spec. */
async function scoreVersion(variant: ExperimentVariant) {
  const spec = parseAgentSpec(read(String(variant.descriptor.spec)));
  const app = createOmega({ providers: [createProviderFromModel(spec.model)], agents: [spec] });
  const result = await app.evaluate(parseEvalSuite(read("omega.eval.json"))); // (1)
  const notes = `${result.passedCases}/${result.caseResults.length} cases passed`;
  return { variant, score: result.score, passed: result.passed, notes };
}

const version = (id: string): ExperimentVariant => ({
  id,
  descriptor: { spec: `specs/${id}.agent.json` }
});

export async function main() {
  const outcome = await runExperiment({
    goal: "Answer returns questions the way support needs",
    variants: [version("photo-rule"), version("short-policy")],
    baseline: version("current"),
    evaluator: scoreVersion, // (2)
    baselineMargin: 0.1
  });
  for (const result of outcome.variantResults ?? []) {
    console.log(`${result.variant.id}: ${result.score.toFixed(3)} (${result.notes})`);
  }
  console.log(`baseline: ${outcome.baselineScore?.toFixed(3)}`);
  const proposal = outcome.retainProposal; // (3)
  console.log(proposal === undefined
    ? "no proposal"
    : `propose ${proposal.winner.descriptor.spec}; roll back to ${proposal.rollbackRef}`);
  return outcome;
}
```

<!-- annotations -->
1. The same suite for every version, through the real provider for the spec's `model`.
2. Called once per variant, in order, then once for the baseline.
3. Absent when the winner does not beat the baseline by more than `baselineMargin`.

Against recorded OpenAI responses that follow each version's rules:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp2/run-an-experiment/in-code-output.ts -->
```text
photo-rule: 1.000 (3/3 cases passed)
short-policy: 0.833 (2/3 cases passed)
baseline: 0.889
propose specs/photo-rule.agent.json; roll back to current
```
<!-- tab: Other scores -->
`descriptor.score` can be any number where higher is better: a benchmark pass rate, an online eval's pass rate, or a reviewer's rating. The experiment compares numbers only, so score every version the same way.
<!-- tab: Constraints -->
To require that the winner passes every case, or reaches a minimum score, use `omega optimize` instead. [Optimize a prompt or workflow](optimize-a-prompt-or-workflow.md) shows its constraints.
<!-- /tabs -->

## Options

`runExperiment(input)` takes a `RunExperimentInput`. `omega experiment run` builds one from its flags: `--goal` is `goal`, `--variants` is `variants`, `--baseline` is `baseline`, `--baseline-margin` is `baselineMargin` and `--repeats` is `repeats`, with an evaluator that reads `descriptor.score`.

<!-- fields: RunExperimentInput -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `goal` | `string` | Yes | — | What success looks like — passed to the evaluator and embedded in the result. |
| `variants` | [`ExperimentVariant[]`](#options) | Yes | — | The set of candidate approaches to compare. Must be non-empty (fail-closed). |
| `evaluator` | `VariantEvaluator` | Yes | — | The evaluator that runs and scores each variant. |
| `baseline` | [`ExperimentVariant`](#options) | No | — | A baseline variant to compare the winner against. If omitted, a synthetic zero-score baseline is used (so a winner clears the margin when its score is greater than `baselineMargin`: with the default 0, any positive score). |
| `baselineMargin` | `number` | No | `0` | The improvement over baseline a retain proposal must EXCEED (strict `>`): a winner that beats the baseline by exactly this margin gets no proposal. Defaults to 0 (any positive improvement triggers a proposal; a tie with the baseline does not). |
| `metadata` | `JsonObject` | No | — | Free-form data copied onto the `ExperimentResult` and onto its retain proposal. A blocked experiment does not carry it. |
| `repeats` | `number` | No | `1` | How many times the evaluator scores each variant and the baseline. Above 1, each result's `score` is the mean of its runs, it passes only when every run passed, and it carries `repeats` (pass rate, mean and standard deviation of the score, as `EvalRunner.runSuite` records them) and `samples` (one result per run). Use it with an evaluator whose scores vary, such as a model call, before you trust a small difference. |

<!-- /fields -->

- **`goal` and `evaluator`.** `evaluator(variant, goal)` returns the variant's `score`, `passed` and optional `notes`. Only `score` decides the winner; `passed` and `notes` are recorded. It is called once per variant, in list order, and then once for the baseline (`repeats` times each, when set), not in parallel, and it receives `goal` every time. Both are required. An evaluator that throws rejects the whole experiment.
- **`variants`.** The versions to compare. The highest score wins, and a tie goes to the lower `id`, so the result does not depend on list order. An empty list returns a blocked outcome with `blockedReason` set, and the evaluator is not called.
- **`baseline` and `baselineMargin`.** The version you run today, and how much better the winner must be. A proposal needs the winner's score minus the baseline's to be strictly more than the margin, which defaults to 0: a tie is not proposed. With no `baseline`, the baseline scores 0 and the proposal's `rollbackRef` is `baseline_synthetic`, so any positive winner is proposed. Pass the version you run today.
- **`metadata`.** Copied onto the result and onto the proposal, for your own records, such as a ticket id.
- **`repeats`.** How many times each variant and the baseline are scored, 1 unless set. Above 1, each variant's result scores the mean of its runs and carries `repeats` (with `runs`, `passedRuns`, `passRate`, `meanScore`, `stddevScore`, `minScore` and `maxScore`) and `samples`; the winner and the margin are judged on the means, and the result carries the baseline's spread as `baselineRepeats`. A value that is not a positive integer throws before the evaluator is called. `omega experiment run --repeats N` prints `runs passed`, and the score's standard deviation, after each variant; it exits 2 on a bad value. Its built-in evaluator reads the same `descriptor.score` every time, so repeats matter only with your own evaluator.

What each setting does, printed by a script that runs one experiment per row:

<!-- include: examples/docs/how-to/production/hp2/options/run-experiment-input/what-happens.ts#L4-L37 -->
```ts
import {
  runExperiment,
  type ExperimentVariant,
  type ExperimentVariantResult,
  type RunExperimentInput
} from "@omega/core";

const v = (id: string, score: number): ExperimentVariant => ({ id, descriptor: { score } });
/** Every call the evaluator got, as `<variant id>: <goal>`. */
export const calls: string[] = [];
const byScore = (variant: ExperimentVariant, goal: string): ExperimentVariantResult => {
  calls.push(`${variant.id}: ${goal}`);
  return { variant, score: Number(variant.descriptor.score), passed: true };
};

type Case = Omit<RunExperimentInput, "goal" | "evaluator">;
export const CASES: readonly (readonly [string, Case])[] = [
  ["baseline current (0.5)", {
    variants: [v("b", 0.75), v("a", 0.25)], baseline: v("current", 0.5)
  }],
  ["no baseline", { variants: [v("a", 0.25)] }],
  ["baselineMargin: 0.25, gain 0.25", {
    variants: [v("b", 0.75)], baseline: v("current", 0.5), baselineMargin: 0.25
  }],
  ["baselineMargin: 0.25, gain 0.5", {
    variants: [v("b", 1)], baseline: v("current", 0.5), baselineMargin: 0.25
  }],
  ["winner below baseline", { variants: [v("b", 0.25)], baseline: v("current", 0.5) }],
  ["a tie", { variants: [v("b", 0.75), v("a", 0.75)], baseline: v("current", 0.5) }],
  ["metadata", {
    variants: [v("b", 0.75)], baseline: v("current", 0.5), metadata: { ticket: "SUP-12" }
  }],
  ["no variants", { variants: [], baseline: v("current", 0.5) }]
];
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp2/options/run-experiment-input/what-happens.ts -->
```text
baseline current (0.5)
  evaluated: b, a, current
  winner b (0.75), gain 0.25
  proposal: rollbackRef current, metadata null
no baseline
  evaluated: a
  winner a (0.25), gain 0.25
  proposal: rollbackRef baseline_synthetic, metadata null
baselineMargin: 0.25, gain 0.25
  evaluated: b, current
  winner b (0.75), gain 0.25
  no proposal
baselineMargin: 0.25, gain 0.5
  evaluated: b, current
  winner b (1), gain 0.5
  proposal: rollbackRef current, metadata null
winner below baseline
  evaluated: b, current
  winner b (0.25), gain -0.25
  no proposal
a tie
  evaluated: b, a, current
  winner a (0.75), gain 0.25
  proposal: rollbackRef current, metadata null
metadata
  evaluated: b, current
  winner b (0.75), gain 0.25
  proposal: rollbackRef current, metadata {"ticket":"SUP-12"}
no variants
  blocked: No variants supplied — cannot run an experiment with an empty variant set.
```

Each entry of the variants file, and the baseline file, is an `ExperimentVariant`:

<!-- fields: ExperimentVariant -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | Yes | — | Stable identifier for this variant (used for tie-break + rollback ref). |
| `name` | `string` | No | — | Human-readable label. |
| `descriptor` | `JsonObject` | Yes | — | The descriptor the evaluator will receive. |
| `metadata` | `JsonObject` | No | — | Free-form data kept with the variant. The evaluator receives the whole variant, so it can read it; the experiment does not. |

<!-- /fields -->

- **`id`** breaks ties, and becomes the proposal's `rollbackRef` when the variant is the baseline.
- **`name`**, when set, labels the variant in the text output instead of its `id`.
- **`descriptor`** is what the evaluator reads. The command reads `score`; your own evaluator can read anything, such as `spec` above.
- **`metadata`** stays on the variant, which the result carries in `variantResults` and in the proposal's `winner`.

<details><summary>Source</summary>

`RunExperimentInput` and `ExperimentVariant`: `packages/core/src/experiment.ts:36-45`, `packages/core/src/experiment.ts:139-160`, `packages/core/src/experiment.ts:351-362`. Evaluation order, the synthetic baseline, the tie-break and the strict margin: `packages/core/src/experiment.ts:203-253`. The blocked outcome: `packages/core/src/experiment.ts:186-201`. The command's text output uses `name`: `packages/cli/src/experiment-command.ts:274-293`. The test beside the example also checks that an evaluator that throws rejects the experiment before the baseline is scored, and that a variant's `name` and `metadata` reach the result. `repeats`, its check and the command's `--repeats`: `packages/core/src/experiment.ts:386-409`, `packages/cli/src/experiment-command.ts:181-191`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - The experiment compares single numbers and knows nothing of variance, so a small gain on a real model can be noise. Score each variant with [`repeats`](../../production/evals.md#omegaappevaluationoptions) to see the spread first.
> - Nothing stores an experiment or its proposal. Save the `--json` output if you need a record.
> - The command's evaluator reads only `descriptor.score`; to score versions any other way, call `runExperiment` in code.

## If something goes wrong

- **`score=0 passed=false (no score field: descriptor.score is missing or not a number, so it scored 0)`**: the variant has no numeric `descriptor.score`. A score written as a string, such as `"1"`, counts as missing.
- **`experiment BLOCKED: No variants supplied`**: the variants file is an empty array. The command exits 1.
- **`variants file '…' must contain a JSON array`**: put the variants in an array, even when there is one. The command exits 2.
- [Evals and releases](../../help/troubleshooting/evals-and-releases.md): a suite that fails to load while you score the versions.

## Related

<!-- cards -->
- [Optimize a prompt or workflow](optimize-a-prompt-or-workflow.md): score and pick candidates under constraints in one command.
- [Evals: simulation and optimization](../../production/evals.md#simulation-and-optimization): experiments next to the optimizer and simulations.
- [Self-improvement](../../production/self-improvement.md#the-promotion-gate): changes an agent proposes for itself, behind a promotion gate.
- [Write an eval suite](write-an-eval-suite.md): the suite that scores each version.
- [Add dataset rows in bulk](../deploy/add-dataset-rows-in-bulk.md): put many test cases in a dataset from code and read back a split.
<!-- /cards -->
