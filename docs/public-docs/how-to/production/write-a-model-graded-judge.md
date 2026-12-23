# Write a model-graded judge
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/production/hp2/write-a-model-graded-judge/judge.test.ts evidence=ci-replay applies-to=sdk -->

Grade answers with a judge model when a correct answer can be worded many ways: score each against a reference answer with a rubric, and pass those that reach a threshold.

## When to use

- **A right answer can be worded many ways** ([steps](#steps)).
- **You grade against reference answers** with a rubric ([Write the rubric and the judge](#write-the-rubric-and-the-judge)).
- **Word overlap gives wrong verdicts** ([Check that it works](#check-that-it-works)).

<details><summary>Source</summary>

The live test runs the page's desk agent and its judge agent, rebuilt with the real model passed in, with the page's references, rubric and threshold, on Gemini 3.5 Flash standing in for `openai:gpt-4o-mini`: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/production/hp2/write-a-model-graded-judge/judge.live.test.ts`. CI does not run it. Its recorded run is under [Run it on your model](#run-it-on-your-model). The OpenAI command runs in the same file when `OPENAI_API_KEY` is set; that run has not been recorded.

</details>

## When not to use

- **The answer must contain fixed words or a pattern.** Plain judges are cheaper and steadier ([Write an eval suite](write-an-eval-suite.md)).
- **A program can check the answer** ([Verify a task tree](../multi-agent/verify-a-task-tree.md)).

## Before you start

- A built checkout (`pnpm install && pnpm build`).
- An `OPENAI_API_KEY` for [Run it on your model](#run-it-on-your-model) (one agent call plus one judge call per question); [Check that it works](#check-that-it-works) runs keyless.
- Reference answers for each question, and familiarity with [Grade answers with a model](../../production/evals.md#grade-answers-with-a-model).

## Steps

<!-- steps -->
### Write the reference answers

Each row is a question and the answer a correct reply must match in meaning:

<!-- include: examples/docs/how-to/production/hp2/write-a-model-graded-judge/judge.ts#L3-L34 -->
```ts
import {
  OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
  agent,
  runAgent,
  runModelGradedEval,
  type ModelGradedEvaluatorScorer,
  type OmegaWeakTaskDatasetRow
} from "@omega/core";

/** A question and its reference answer, in the row type runModelGradedEval takes. */
const reference = (rowId: string, question: string, answer: string): OmegaWeakTaskDatasetRow => ({
  protocol: OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
  rowId,
  taskInput: question,
  correction: answer, // (1)
  fingerprint: rowId,
  createdAt: "2026-09-25T00:00:00.000Z",
  capability: "returns",
  judgeKind: "model-graded",
  failedJudge: { kind: "model-graded", reason: "graded against a reference answer" },
  evidenceRefs: [],
  sourceExperienceId: rowId
});

export const REFERENCES = [
  reference("refund-window", "How long do I have to ask for a refund?",
    "Refunds are allowed within 30 days of purchase."),
  reference("refund-timing", "When will I see the money?",
    "The refund reaches your original payment method within 5 business days."),
  reference("damaged", "My blender arrived cracked.",
    "Send a photo of the damage and we will ship a replacement.")
];
```

<!-- annotations -->
1. The reference answer. `runModelGradedEval` reads each row's `rowId` and `correction`; the helper fills the other required fields.

### Write the rubric and the judge

A scorer takes the reference and the answer and returns a score from 0 to 1. This one asks a judge agent:

<!-- include: examples/docs/how-to/production/hp2/write-a-model-graded-judge/judge.ts#L36-L48 -->
```ts
export const RUBRIC =
  "You grade a support answer against a reference answer. Judge meaning, not wording. " +
  "Score 1 when the answer states every fact in the reference and contradicts none, " +
  "0.5 when it states some of them, and 0 otherwise. Reply with one line: SCORE: <number>.";

export const judge: ModelGradedEvaluatorScorer = async (expected, actual) => {
  const verdict = await runAgent(
    { name: "Judge", instructions: RUBRIC, model: "openai:gpt-4o-mini" },
    `Reference answer:\n${expected}\n\nCandidate answer:\n${actual}`
  );
  const match = /SCORE:\s*([01](?:\.\d+)?)/.exec(String(verdict.content));
  return match ? Number(match[1]) : Number.NaN; // (1)
};
```

<!-- annotations -->
1. A reply with no `SCORE:` line scores 0, so an unreadable verdict fails its row.

### Grade the agent's answers

`outputProvider` asks the agent each question and the judge scores each answer; the default scorer then grades the same answers for comparison:

<!-- include: examples/docs/how-to/production/hp2/write-a-model-graded-judge/judge.ts#L50-L75 -->
```ts
export const desk = agent({
  name: "Returns desk",
  instructions: "Answer questions about returns and refunds in one or two sentences.",
  model: "openai:gpt-4o-mini"
});

export async function main() {
  const judged = await runModelGradedEval(REFERENCES, "returns-desk", {
    outputProvider: async (row) => String((await runAgent(desk, row.taskInput)).content), // (1)
    scorer: judge, // (2)
    passThreshold: 0.8 // (3)
  });
  const answers = Object.fromEntries(judged.rowResults.map((row) => [row.rowId, row.actualOutput]));
  const overlap = await runModelGradedEval(REFERENCES, "returns-desk", {
    outputs: { "returns-desk": answers } // (4)
  });
  judged.rowResults.forEach((row, index) => {
    const words = overlap.rowResults[index]!;
    const verdict = (passed: boolean) => (passed ? "pass" : "fail");
    console.log(`${row.rowId}: judge ${row.score} ${verdict(row.passed)}, ` +
      `word overlap ${words.score.toFixed(2)} ${verdict(words.passed)}`);
  });
  const rate = (result: typeof judged) => result.passRate.toFixed(2);
  console.log(`pass rate: judge ${rate(judged)}, word overlap ${rate(overlap)}`);
  return { judged, overlap };
}
```

<!-- annotations -->
1. Called once per row, in order, with the row and the model id, here `returns-desk`.
2. Called once per row with the reference and the answer.
3. A row passes at 0.8 or more, the default.
4. The recorded answers, keyed by model id and row id. With no `scorer`, the default is an exact match or word overlap.

### Run it on your model

> [!CAUTION]
> This calls the vendor twice per question and bills your account.

From the repository root:

<!-- verified-by: examples/docs/how-to/production/hp2/write-a-model-graded-judge/judge.live.test.ts -->
```text title="Needs OPENAI_API_KEY: run by the key-gated live test, not by CI"
export OPENAI_API_KEY="<your OpenAI API key>"
node --import tsx examples/docs/how-to/production/hp2/write-a-model-graded-judge/judge.ts
```

On Gemini 3.5 Flash, in the live test:

```text title="Recorded run (the wording changes each run)"
refund-window: judge 1 pass, word overlap 0.11 fail
refund-timing: judge 0.5 fail, word overlap 0.31 fail
damaged: judge 1 pass, word overlap 0.17 fail
pass rate: judge 0.67, word overlap 0.00
```

With no refund policy, the desk guessed "5 to 10 business days"; the judge gave half marks.
<!-- /steps -->

<details><summary>Source</summary>

`runModelGradedEval` goes through the rows one at a time, takes each answer from `outputs` or `outputProvider`, clamps the score to 0–1 with anything not a finite number becoming 0, and passes a row at `passThreshold`: `packages/core/src/model-graded-evaluator.ts:259-298`, `packages/core/src/model-graded-evaluator.ts:322-350`. The default scorer: `packages/core/src/model-graded-evaluator.ts:171-201`.

</details>

## Check that it works

CI runs `judge.ts` through the real OpenAI provider code on recorded answers and verdicts, and checks each judge call carried the rubric, reference and answer:

<!-- verified-by: examples/docs/how-to/production/hp2/write-a-model-graded-judge/judge.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp2/write-a-model-graded-judge/judge-output.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp2/write-a-model-graded-judge/judge-output.ts -->
```text
refund-window: judge 1 pass, word overlap 0.00 fail
refund-timing: judge 0 fail, word overlap 0.00 fail
damaged: judge 1 pass, word overlap 0.50 fail
pass rate: judge 0.67, word overlap 0.00
```

The desk's "You can get your money back for up to a month after you buy" is correct but shares no word with the reference: word overlap fails it, the judge passes it. The command runs keyless on recorded replies. CI checks the plumbing; a live judge's verdicts vary with its model.

<details><summary>Source</summary>

`withReplay` serves the recorded answers and verdicts to the OpenAI provider code, so no key or network is used: `examples/docs/how-to/production/hp2/write-a-model-graded-judge/judge-output.ts:20-35`.

</details>

## Variations

<!-- tabs -->
<!-- tab: Answers you already have -->
To grade without calling the agent, pass `outputs`, keyed by model id, then row id. Each case's `output` in `omega eval --suite omega.eval.json --json` is one source.
<!-- tab: Another judge model -->
The judge is an agent, so its `model` is any `vendor:model` string, such as `anthropic:claude-sonnet-4-6` with `ANTHROPIC_API_KEY` set.
<!-- tab: Keep the reasoning -->
With a JSON contract, the judge replies with a score and its reasoning, and `app.runJson` checks the reply:

<!-- include: examples/docs/how-to/production/hp2/write-a-model-graded-judge/structured-judge.ts#L18-L52 -->
```ts
export const verdictOutput = jsonObjectOutput<Verdict>(
  { score: { type: "number", minimum: 0, maximum: 1 }, reasoning: "string" },
  { parse: (json) => json as unknown as Verdict }
);

export const JSON_RUBRIC =
  "You grade a support answer against a reference answer. Judge meaning, not wording. " +
  "Score 1 when the answer states every fact in the reference and contradicts none, " +
  "0.5 when it states some of them, and 0 otherwise. Give your reasoning in one sentence.";

const REJECTED = /^Structured output (failed validation|expected JSON)/;

export function createStructuredJudge() {
  const judge = agent({
    name: "Judge",
    instructions: JSON_RUBRIC,
    model: "openai:gpt-4o-mini",
    output: verdictOutput // (1)
  });
  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")], agents: [judge] });
  const reasons: string[] = []; // (2)
  const scorer: ModelGradedEvaluatorScorer = async (expected, actual) => {
    try {
      const { value } = await app.runJson<Verdict>(`Reference answer:\n${expected}\n\nCandidate answer:\n${actual}`);
      reasons.push(value.reasoning);
      return value.score;
    } catch (error) {
      const message = (error as Error).message;
      if (!REJECTED.test(message)) throw error; // (3)
      reasons.push(`unreadable verdict: ${message}`);
      return Number.NaN;
    }
  };
  return { scorer, reasons };
}
```

<!-- annotations -->
1. The schema is appended to the judge's instructions. A score above 1, a missing field or an extra one fails the check.
2. Rows are graded one at a time, in order, so `reasons[i]` belongs to `rowResults[i]`.
3. Only a verdict that still breaks the contract after `runJson`'s repair turn scores 0, with the error as its reasoning. A vendor error stops the grading.
<!-- tab: Baseline against candidate -->
`createModelGradedEvaluator` takes the same options. Key each model's answers by its id, and grade both with one judge:

<!-- include: examples/docs/how-to/production/hp2/write-a-model-graded-judge/compare.ts#L6-L13 -->
```ts
export async function compare(answers: { baseline: Record<string, string>; candidate: Record<string, string> }) {
  const evaluate = createModelGradedEvaluator({ outputs: answers, scorer: judge }); // (1)
  const passRate = async (modelId: "baseline" | "candidate") => {
    const rows = Object.values(await evaluate(REFERENCES, modelId)); // (2)
    return rows.filter((row) => row.passed).length / rows.length;
  };
  return { baseline: await passRate("baseline"), candidate: await passRate("candidate") };
}
```

<!-- annotations -->
1. Both models' answers, by model id and then row id.
2. The result is `{ passed, score }` by row id.
<!-- /tabs -->

<details><summary>Source</summary>

`createModelGradedEvaluator`: `packages/core/src/model-graded-evaluator.ts:230-247`. `runJson` shows the model the schema, then parses and checks the reply: `packages/core/src/framework.ts:2216-2293`, `packages/core/src/framework.ts:2311-2340`, `packages/core/src/framework.ts:5272-5306`. A scorer that throws is not caught: `packages/core/src/model-graded-evaluator.ts:270-272`. The tests beside the examples check that the judge is shown the schema, and that a score of 1.4, a missing `reasoning`, an extra field or a prose reply each score 0.

</details>

## Options

`runModelGradedEval(rows, modelId, options)` and `createModelGradedEvaluator(options)` take `CreateModelGradedEvaluatorOptions`:

<!-- fields: CreateModelGradedEvaluatorOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `outputs` | `Record<string, Record<string, string>>` | No | — | Pre-built map of modelId -> (rowId -> actual output). Use this for deterministic tests without any model call. |
| `outputProvider` | `ModelGradedOutputProvider` | No | — | Dynamic output provider: called per-row when `outputs` does not have an entry for the current modelId (or when `outputs` is omitted entirely). Use this to wire live model inference without changing the loop contract. |
| `scorer` | `ModelGradedEvaluatorScorer` | No | — | Injectable scorer. Default = `deterministicStringSimilarityScorer`. Inject an LLM judge here (one-line swap) to opt into model spend. |
| `passThreshold` | `number` | No | `0.8` | A nonblank answer "passes" when score >= passThreshold. Default 0.8. Lower this to be more lenient (e.g. 0.5 for fuzzy matching tasks); set to 1.0 to require a full scorer score, not necessarily text equality. |

<!-- /fields -->

- **`outputs` and `outputProvider`: where each answer comes from.** For each row, the evaluator looks in `outputs[modelId][rowId]` first, then calls `outputProvider(row, modelId)`. With neither, the answer is an empty string, which scores 0. Answers stored under another model id are not used, so the id you pass must match the key. Use `outputs` for answers you already have and `outputProvider` to produce them during the run.
- **`scorer`: how an answer is scored.** It gets the reference (the row's `correction`) and the answer, and may be async. It is not given the question, so a judge can compare the answer with the reference but cannot check that it answers what was asked. The default, `deterministicStringSimilarityScorer`, scores 1 for the same text after lower-casing and collapsing spaces, and otherwise the share of distinct words the two have in common. A score above 1 counts as 1, and a negative score or `NaN` counts as 0.
- **`passThreshold`: when a row passes.** A row passes when its score is at least this, 0.8 by default. Lower it for partial credit; set it to 1 to accept only full marks. The default also gives 1 to unequal strings with the same distinct tokens: `Alice follows Bob` / `Bob follows Alice`, or `go now` / `go go now`.

For normalized text equality instead, supply this scorer. It ignores case and whitespace differences but preserves word order and repetition:

<!-- include: examples/docs/how-to/production/hp2/write-a-model-graded-judge/exact-match.ts#L1-L9 -->
```ts
import type { ModelGradedEvaluatorScorer } from "@omega/core";

const normalize = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();

export const normalizedEqualityScorer: ModelGradedEvaluatorScorer = (expected, actual) =>
  normalize(expected) === normalize(actual) ? 1 : 0;

// Pass these options to runModelGradedEval or createModelGradedEvaluator.
export const exactMatchOptions = { scorer: normalizedEqualityScorer, passThreshold: 1 };
```

Each setting, run on two rows with no model:

<!-- include: examples/docs/how-to/production/hp2/options/create-model-graded-evaluator-options/what-happens.ts#L4-L38 -->
```ts
import {
  OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
  runModelGradedEval,
  type CreateModelGradedEvaluatorOptions,
  type OmegaWeakTaskDatasetRow
} from "@omega/core";

const row = (rowId: string, correction: string): OmegaWeakTaskDatasetRow => ({
  protocol: OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL, rowId, correction, taskInput: rowId,
  fingerprint: rowId, createdAt: "2026-09-25T00:00:00.000Z", capability: "returns",
  judgeKind: "reference", failedJudge: { kind: "reference", reason: "reference" },
  evidenceRefs: [], sourceExperienceId: rowId
});
const ROWS = [row("window", "Refunds within 30 days."), row("timing", "Five business days.")];

/** Rows the outputProvider was asked for, per case. */
export const provided: string[] = [];
const outputs = { desk: { window: "refunds within 30  days.", timing: "five business days" } };

export const CASES: readonly (readonly [string, CreateModelGradedEvaluatorOptions])[] = [
  ["no options", {}],
  ["outputs", { outputs }],
  ["passThreshold: 0.5", { outputs, passThreshold: 0.5 }],
  ["outputs for window only, outputProvider", {
    outputs: { desk: { window: "Refunds within 30 days." } },
    outputProvider: (item) => {
      provided.push(item.rowId);
      return "Five business days.";
    }
  }],
  ["scorer: 1.4 or NaN", {
    outputs,
    scorer: (_expected, actual) => (actual.includes("30") ? 1.4 : Number.NaN)
  }]
];
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp2/options/create-model-graded-evaluator-options/what-happens.ts -->
```text
no options: pass rate 0
  window: "" 0.00 fail
  timing: "" 0.00 fail
outputs: pass rate 0.5
  window: "refunds within 30  days." 1.00 pass
  timing: "five business days" 0.50 fail
passThreshold: 0.5: pass rate 1
  window: "refunds within 30  days." 1.00 pass
  timing: "five business days" 0.50 pass
outputs for window only, outputProvider: pass rate 1
  window: "Refunds within 30 days." 1.00 pass
  timing: "Five business days." 1.00 pass
  outputProvider asked for: timing
scorer: 1.4 or NaN: pass rate 0.5
  window: "refunds within 30  days." 1.00 pass
  timing: "five business days" 0.00 fail
```

`"five business days"` scores 0.5 against `"Five business days."`: the period makes `days` and `days.` different words, so two of four distinct words match.

<details><summary>Source</summary>

`CreateModelGradedEvaluatorOptions`: `packages/core/src/model-graded-evaluator.ts:114-155`. A scorer takes the reference and the answer only: `packages/core/src/model-graded-evaluator.ts:42-45`, called with `row.correction` and the answer: `packages/core/src/model-graded-evaluator.ts:270-272`. The answer lookup: `packages/core/src/model-graded-evaluator.ts:322-341`. The clamp: `packages/core/src/model-graded-evaluator.ts:347-350`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Model grading runs from your code. No judge kind in an eval suite calls a model, so `omega eval` and `app.evaluate` cannot use a judge model.
> - The rows use the learning dataset's row type, so TypeScript requires all its fields, though few are read.
> - The result keeps each row's score, not the judge's reasoning; the scorer can collect it ([Keep the reasoning](#variations)).

## If something goes wrong

- **Every row scores 0 and every `actualOutput` is empty:** no answer was found. `outputs` is keyed by another model id than the one you passed, and there is no `outputProvider`.
- **A row scores 0 though its answer looks right:** the judge's reply had no `SCORE:` line. Log `verdict.content` in the scorer, and tighten the rubric's last sentence.
- [Model provider errors](../../help/troubleshooting/model-provider-errors.md): the vendor refuses the key or the model.

## Related

<!-- cards -->
- [Evals: grade answers with a model](../../production/evals.md#grade-answers-with-a-model): model grading next to eval suites.
- [Write an eval suite](write-an-eval-suite.md): exact checks that run on every change.
- [Cookbook 61 · Simulation and optimization](../../../../examples/cookbook/61-simulation-and-optimization/README.md): a judge that grades an optimized agent's answers against reference answers.
<!-- /cards -->
