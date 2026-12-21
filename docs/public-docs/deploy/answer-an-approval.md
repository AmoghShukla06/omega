# Answer an approval over HTTP
<!-- page: type=how-to status=ready backed-by=examples/docs/deploy/connect-to-a-deployment/approval.ts applies-to=cli -->

List a served run's pending approval and approve or reject it with `curl`, when a person decides whether a governed run goes on.

## Before you start

- The `omega` CLI ([Installation](../get-started/installation.md)) and `curl`.
- To answer from code instead: a client from [`connect`](connect-to-a-deployment.md) sends the same two requests with `interrupts.list` and `interrupts.resolve`, and [Resolve many approvals at once](../how-to/deploy/resolve-many-approvals-at-once.md) uses them.

## Steps

<!-- steps -->
### Write and serve a governed project

A run that reaches an approval waits for a decision. `omega init --json` reports a governed project's approval step as `workflowApproval.nodeId`, the `nodeId` of the pending interrupt. Write and serve one:

<!-- verified-by: examples/docs/deploy/connect-to-a-deployment/approval.test.ts -->
```bash
omega init greeter --json > init.json
```

<!-- verified-by: examples/docs/deploy/connect-to-a-deployment/approval.test.ts -->
```bash
omega serve --project greeter --host 127.0.0.1 --port 8080 --token-file serve-token --create-token-file
```

### Start a run

With `URL` set to `http://127.0.0.1:8080` and `TOKEN` to `serve-token`'s contents, start a background run; its `id` is `RUN_ID`, and it reaches `waiting`:

<!-- verified-by: examples/docs/deploy/connect-to-a-deployment/approval.test.ts -->
```bash
curl -s -X POST "$URL/studio/v1/runs" \
  -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -H "Prefer: respond-async" -d '{"input":"Say hello to the reviewers."}'
```

### List the pending interrupts

List the run's pending interrupts:

<!-- verified-by: examples/docs/deploy/connect-to-a-deployment/approval.test.ts -->
```bash
curl -s -H "Authorization: Bearer $TOKEN" "$URL/studio/v1/interrupts?runId=$RUN_ID"
```

### Approve or reject

Set `INTERRUPT_ID` to the pending interrupt's `id`, then approve it:

<!-- verified-by: examples/docs/deploy/connect-to-a-deployment/approval.test.ts -->
```bash
curl -s -X POST "$URL/studio/v1/interrupts/$INTERRUPT_ID/resolve" \
  -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -H "Idempotency-Key: approve-$RUN_ID" -d '{"decision":"approve"}'
```

With the bearer token in this example, a successful resolve returns `{ interrupt, receipt, run }` with `200`, or `202` with `Prefer: respond-async`. A retry with the same `Idempotency-Key` returns the same receipt instead of deciding twice. The receipt records who decided: `token` for the deployment token, or `user:<id>` for a user signed in through custom authentication (`user` alone when the id is longer than 200 characters or not printable ASCII).

To reject, send `{"decision":"reject","reason":"<why>"}`; a reject needs a `reason`, and a reject without one is refused with `422` and the error code `invalid_decision` (`details.field` is `reason`), so the approval stays pending.

A rejected required approval fails the run with `Approval <approvalId> was rejected: <reason>`, and no step after it runs; to keep going after a rejection, route on the decision with a conditional edge out of the approval, or mark the approval `required: false`. Steps in parallel branches that don't depend on the approval may already have run.

### Edit the input or send an instruction

An interrupt's `decisions` list what it accepts. With `inputSchema`, approve with edits via `{"decision":"approve","edits":{"version":"2.0.1"}}` (validated against the schema; mismatches return `422 invalid_tool_arguments`), emitting edited `input` and `argumentsEdited: true`. To decline with instructions, send `{"decision":"respond","response":"Mention the migration."}` (non-blank, `<= 16 KiB` UTF-8), emitting `approved: false`, `responded: true`, and `response` (`{{nodes.<step>.response}}`). Receipts record `deliveredAs` (`"workflow_step_output"` or `"tool_result"`).

With capture off on `omega dev`, execution uses the real values while resolve responses and CLI output replace edited values with `Edited value withheld (content capture off)` and notes/instructions with `reviewer note withheld` ([content capture off](../reference/cli/dev.md#studio-content-capture-off)).

From the CLI, approve the interrupt with [`omega interrupts resolve`](../reference/cli/interrupts.md) instead of the `curl` request above:

<!-- verified-by: packages/cli/src/interrupts-command.test.ts -->
```sh
omega interrupts resolve "$INTERRUPT_ID" --approve --server "$URL" --token-file serve-token
```

The `omega init greeter` approval has no `inputSchema`, so its arguments cannot be edited: `--edit` on it is refused, with `exposes no argument schema`, before the decision is sent. For an interrupt whose tool declares an `inputSchema`, pass `--edit <field>=<json>` (repeatable) or `--edits-file <path>` with that schema's field names; for a tool whose schema has an `amount` field:

<!-- verified-by: packages/cli/src/interrupts-resolve-edits-842.test.ts -->
```sh
omega interrupts resolve "$INTERRUPT_ID" --approve --edit amount=25 --server "$URL" --token-file serve-token
```

Invalid decisions (edits without `inputSchema`, `respond` with `edits`, or disallowed `allowedDecisions`) return `422 invalid_decision` and leave the approval pending. Run resume accepts approve/reject only (`409 invalid_run` otherwise); use `POST /studio/v1/interrupts/{interruptId}/resolve` for edits or instructions.

<details><summary>Source</summary>

Approve answers 200 (202 with `Prefer: respond-async`): `packages/studio/src/interrupts/routes.ts:164-166`; a reject without a reason is refused 422: `packages/studio/src/interrupts/decision.ts:30-35`. Setup field: `packages/cli/src/init-command.ts:1131-1134`. The receipt actor: `packages/agent-server/src/serve/mounts/studio.ts:17-27`; Studio takes it only from the authenticated front: `packages/studio/src/receipts/receipt-actor.ts:4-25`.

</details>
<!-- /steps -->

## Check that it works

From the repository root, this runs the commands above against a served `omega init` project, then rejects a second run without and with a reason, and approves a third:

<!-- verified-by: examples/docs/deploy/connect-to-a-deployment/approval.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/connect-to-a-deployment/approval.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/connect-to-a-deployment/approval.ts timeout=120 -->
```text
succeeded
approve 200, reject without a reason 422 invalid_decision
```

The first line is the approved run's status; the second is the status of an approve, and of a reject without a reason with its error code.

## If something goes wrong

| Code | When | What to do |
| --- | --- | --- |
| `invalid_decision` (`422`) | A reject has no `reason`; the approval stays pending. | Send the reject again with a `reason`. |
| `invalid_decision` (`422`) | The approval does not take this edit or `respond` (see [Edit the input or send an instruction](#edit-the-input-or-send-an-instruction)), or a tool's `annotations.approval.allowedDecisions` lacks `reject` for a `respond` or `edit` for changed `edits`; `details.field` names the field. | Send a decision from the interrupt's `decisions`. |
| `invalid_tool_arguments` (`422`) | The `edits` do not fit the step's `inputSchema` or the tool's input schema; `details.problems` lists each mismatch. | Fix the edited input and approve again. |
| `invalid_token` (`401`) | The bearer token is wrong, or it is the token's `sha256:` digest. | Send `serve-token`'s contents as `TOKEN`. |
| `unauthorized` (`401`) | The request carries no bearer token. | Send `Authorization: Bearer $TOKEN`. |

If **Continue** or an approval retry returns `409 invalid_run` after a worker exit, see [recover a stranded workflow approval claim](../help/known-issues.md#a-worker-exit-can-strand-a-workflow-approval-claim). If the run reports `run_failed` with an execution ID mismatch, see [approval dispatch execution ID does not match](../help/known-issues.md#approval-dispatch-execution-id-does-not-match) before retrying a decision.

The other refusals a deployment's client can get are in [Call a deployed agent from code](connect-to-a-deployment.md#if-something-goes-wrong).

## Related

- [Approvals](approvals.md): the same pause as one record, with `GET /studio/v1/approvals`, `omega approvals` and the refusal codes.
- [CLI reference: `omega interrupts`](../reference/cli/interrupts.md): approve with edited arguments (`--edit` and `--edits-file`) and inspect decided interrupts.
- [Call a deployed agent from code](connect-to-a-deployment.md).
- [Resolve many approvals at once](../how-to/deploy/resolve-many-approvals-at-once.md).
- [Studio approval cards: edits, Respond and Reject](../reference/studio-run-tools.md#studio-approval-cards).
- [Studio content capture off: instructions and edited values](../reference/cli/dev.md#studio-content-capture-off).
- [Approvals and human-in-the-loop](../components/approvals-and-hitl.md).
