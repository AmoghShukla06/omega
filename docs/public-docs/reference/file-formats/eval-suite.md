# Eval suite file
<!-- page: type=reference status=ready -->

The fields of the eval suite file format, with a complete example. [`omega eval`](../cli/eval.md) reads this file with `--suite`; `app.evaluate` takes the same shape ([Evals](../../production/evals.md#options)).

## Complete example

This suite has one judge for every case and two cases with a judge each.

<!-- include: examples/docs/production/evals/cli/omega.eval.json -->
```json
{
  "id": "order-desk",
  "name": "Order desk",
  "judges": [{ "id": "no-run-failure", "kind": "trace.excludes", "params": { "kinds": ["run.failed"] } }],
  "cases": [
    {
      "id": "names-order",
      "input": "Where is order A-100?",
      "judges": [{ "kind": "output.contains", "params": { "text": "A-100" } }]
    },
    {
      "id": "gives-status",
      "input": "Where is order B-200?",
      "judges": [{ "kind": "output.contains", "params": { "any": ["shipped", "processing"] } }]
    }
  ]
}
```

## Suite fields

| Field | Required | Default | Meaning |
| --- | --- | --- | --- |
| `id` | No | derived from `name`, else `omega-eval` | The suite id. Lowercased from `name`, with each run of other characters turned into `-`. |
| `name`, `description` | No | none | Labels for the suite. |
| `judges` | No | none | [Judges](../eval-judges.md) applied to every case, before the case's own. |
| `cases` | No | one case with the input `hello` | The cases to run. An empty list is refused. |
| `passThreshold` | No | `1` | The weighted judge score, 0 to 1, a case needs. A failed required judge fails the case at any threshold. |
| `metadata` | No | none | Free-form JSON, recorded on the result and added to each case's run metadata. |

## Case fields

| Field | Required | Default | Meaning |
| --- | --- | --- | --- |
| `input` | Yes | none | A string, content parts, or any JSON value, which is sent as its JSON text. |
| `id` | No | `case-<n>` | The case's name in results and regression suites. |
| `expectedOutputContains` | No | none | A string or a list. Adds one `output.contains` judge with the id `expected-output` that requires every string. |
| `judges` | No | none | Judges for this case only, after the suite's judges. |
| `sessionId` | No | `eval-<suite id>-<case id>` | The run's session. |
| `userId`, `workspaceId` | No | none | The run's identity, for memory scoping. |
| `tags`, `metadata` | No | none | Copied onto the case result. |

A case with no judges scores 1 and passes, so a suite with no judges and no `expectedOutputContains` checks nothing. The same file is the input of [`omega evaluators apply`](../cli/evaluators.md), which adds stored judges to a copy of it.

<details><summary>Source</summary>

Suite and case normalization: `packages/core/src/framework.ts:3559-3605`, `packages/core/src/framework.ts:3564-3601`. Judge scoring: `packages/core/src/evals.ts:1044-1156`.

</details>
