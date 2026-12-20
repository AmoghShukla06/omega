# omega workflow
<!-- page: type=reference status=ready applies-to=cli -->

`omega workflow` validates, runs, evaluates and optimizes workflow graphs, and reads and decides the runs a store holds. This page covers the run-store commands: `list`, `approvals`, `approve`, `get`, `evidence` and `resume`. The other subcommands (`validate`, `run`, `eval`, `eval-compare`, `optimize`, `adapt-communication`, `communication-policy`, `dispatch-policy-receipt`) and every option are in [Full CLI help](../cli.md#omega-workflow). The approval step itself is in [Pause for human approval](../../how-to/workflows/pause-for-human-approval.md). Approving one tool call is a different command: [`omega permissions`](permissions.md).

## Run-store commands

<!-- verified-by: examples/docs/reference/cli/workflow/store-commands.test.ts -->
```text
omega workflow list [--run-store <file>] [--status succeeded|failed|waiting] [--json]
omega workflow approvals [--run-store <file>] [--json]
omega workflow approve <runId> [--approval <approvalId>] [--reject] [--reason "why"] [--approver <id>] [--release-claim] [--run-store <file>] [--json]
omega workflow get <runId> [--run-store <file>] [--json]
omega workflow evidence <runId> [--run-store <file>] [--json]
omega workflow resume <runId> [--checkpoint latest|<checkpointId>] [--value <text>|--value-json <json>] [--resume-key <key>] [--release-claim] [--run-store <file>] [--json]
omega workflow expire [--dry-run] [--run-store <file>] [--json]
```

`--run-store` is a `.json` file or a `.sqlite` database and defaults to `.omega/workflow-runs.json`. `omega workflow run` writes every run that returns, whether it succeeded, waits or failed, to the same default store, and `--no-run-store` skips that. A run the store does not hold is not found by any of these commands. Both stores are encrypted at rest; a process that reads one needs the key of the process that wrote it ([One key for every reader](../../deploy/encrypted-stores.md#one-key-for-every-reader)).

- **`list`** prints one line per run: id, status, workflow, and the counts of steps, checkpoints and events. `--status` keeps one stored status. Any other value, `expired` included, exits 1 with `Unknown workflow run status: <value>`.
- **`approvals`** prints the queue of approvals that wait, oldest first: run id, approval id, workflow, node, checkpoint, and the reason. A run that another `approve` or `resume` holds is listed with its claim.
- **`get`** prints one run: its status, counts, and its `Output:`. For a run that waits, the output holds the `waiting` state: the kind, node, reason, approval id and what the approver reviews. A run id the store does not hold prints `Workflow run not found: <id>` and `Store: <file>`, and exits 1. `evidence` prints the same header and then one line per step with its input and output.
- **`approve`** decides a waiting approval and resumes the run from its checkpoint, in the CLI's own process (see [`approve`](#approve) below).
- **`resume`** continues a waiting run. Without an answer, a run that waits at an approval waits again. `--value` or `--value-json` answers the wait step the run is parked on, or the one `--resume-key` names, which is needed when it is parked on several. A run that already succeeded exits 1 with `Workflow run <id> already succeeded; there is nothing to resume.` on stderr; `--checkpoint <checkpointId>` names a point to replay from.
- **`expire`** resumes every waiting run whose deadline has passed, in the CLI's own process, so each takes its step's `onExpire` answer, and saves the result. It prints one line per run, `- <runId> expired at <time>: resumed, <status>` or `- <runId> skipped: <reason>`, then `Expired runs: <n> resumed, <n> skipped`. `--dry-run` changes nothing: it prints `- <runId> expired at <time>: due` per run, then `Due runs: <n>`. With `--json` it prints `path`, `dryRun`, `due`, `resumed` and `skipped`. See [Expired waits](#expired-waits).

<details><summary>Source</summary>

Dispatch: `packages/cli/src/workflow-run-store-command.ts:28-42`. `list`: `packages/cli/src/workflow-run-store-command.ts:44-53`, and the accepted statuses `packages/cli/src/workflow-run-store-command.ts:307-316`. `approvals`: `packages/cli/src/workflow-run-store-command.ts:55-71`. `get`: `packages/cli/src/workflow-run-store-command.ts:73-93`. `approve`: `packages/cli/src/cli-main.ts:5190-5344`; `expire`: `packages/cli/src/cli-main.ts:5493-5532`. `resume`: `packages/cli/src/cli-main.ts:5365-5487`, and its refusal of a succeeded run: `packages/core/src/workflow-runs.ts:896-898`. The default store path: `packages/cli/src/workflow-run-store-path.ts:14`.

</details>

### approve

`approve` takes the run id and the decision. `--reject` records a rejection; without it the decision is an approval. `--reason` is kept on the decision. An approval needs none: without it, the recorded reason is `Approved from omega workflow approve.`. A rejection needs one: `--reject` with no `--reason`, or a blank one, exits 2, records nothing and prints `omega workflow approve: Add a reason to reject: it is kept on the receipt and passed to the workflow. Give it with --reason "<why>". Nothing was decided.` Run `approve` again on an approval that was already decided and it exits 1, printing after the `Workflow approval not found` and `Store:` lines: `No pending approval <approvalId> on this run (status <status>): it was already decided, or the run moved on. Nothing changed. See: omega workflow get <runId> --run-store <path>`; with `--json`, the result adds `"pending": false` and `"status"` beside `"found": false`.

A `run` or `resume` that stops at an approval prints the command that decides it: `Waiting for approval <approvalId> at node <node>. Approve: omega workflow approve <runId> --approval <approvalId> --run-store <file>   Reject: add --reject --reason "<why>"` (the `--run-store` part is left out for the default store).

`--approval <approvalId>` names which approval of the run to decide. It is optional when the run has exactly one approval pending: the command reads the id from the queue. With none or several pending, it exits 1 with `Approval id required for <runId>. Use omega workflow approvals --run-store <file>`; pass the id from `omega workflow approvals`. An id the run is not waiting at prints `Workflow approval not found: <runId> approval=<id>` and `Store: <file>`, and exits 1.

`approve` claims the run before it resumes it, so of two decisions at the same moment the second is refused. It records the CLI user as the approver (the OS user, or `OMEGA_APPROVER`) and refuses a name that the step's `approvers` does not list; `--approver` takes only one of those names. This is a local check, not authentication. An interrupted CLI `approve` leaves its claim: `--release-claim` clears that CLI claim once no other `approve` or `resume` of the run is running. It also clears a claim that the workflow thread checkpointer left. That claim has a lease (`claimLeaseMs` on `createWorkflowCheckpointer`, default 5 minutes), so a later `runWorkflow` on the thread also takes it over once the lease runs out; a CLI or Studio claim has no lease. For a Studio claim, follow [Studio approval claim recovery](../../help/known-issues.md#a-worker-exit-can-strand-a-workflow-approval-claim).

The run resumes with the keyless `echo` provider unless `--provider` names another, and with none of your tool code. Steps after the gate that call your tools or a vendor model need an approval decided from code.

With `--json`, the command prints one object with `provider`, `workflow`, `traceEvents`, `runStore`, `lineage` (the run's continuation chain) and `run`; `get --json` and `list --json` print the stored records under `record` and `runs`, and `approvals --json` prints `approvals`, each entry with `id`, `runId`, `workflowId`, `traceId`, `checkpointId`, `checkpointCreatedAt`, `nodeId`, `approvalId`, `reason`, `input`, `runCreatedAt` and `runUpdatedAt`.

<details><summary>Source</summary>

Inferring the approval id: `packages/cli/src/cli-main.ts:9599-9602`, and the refusals: `packages/cli/src/cli-main.ts:5210-5246`. The default reasons: `packages/cli/src/cli-main.ts:5256-5257`. The waiting line: `packages/cli/src/cli-main.ts:11535`. The claim, `--release-claim` and the resume: `packages/cli/src/cli-main.ts:5275-5327`. The result and exit code: `packages/cli/src/cli-main.ts:5328-5343`.

</details>

The CLI approves or rejects without editing the input or sending an instruction. For either, use the [SDK approval step decision](../../orchestration/workflows-options.md#inputschema-and-alloweddecisions) or [resolve the interrupt over HTTP](../../deploy/answer-an-approval.md#edit-the-input-or-send-an-instruction).

### Try it on a store you keep

The how-to's check deletes its temporary directory when it ends. `start.ts` starts the same two releases on recorded model replies and keeps the store: it takes the store file as its argument (default `.omega/workflow-runs.json`) and prints one run id per release. The run store is encrypted, so export one key first and use that shell for the CLI:

<!-- verified-by: examples/docs/how-to/workflows/hw1/approval/start.test.ts -->
```bash
export OMEGA_STORE_KEY="$(openssl rand -base64 32)"
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/workflows/hw1/approval/start.ts
node packages/cli/dist/index.js workflow approvals
```

Pass an id to `get` and `approve`, as in [Pause for human approval](../../how-to/workflows/pause-for-human-approval.md#approve-or-reject-from-a-terminal). Without the export, the runner makes a random key of its own, and the CLI exits 1 with a message that names `OMEGA_STORE_KEY` and how to fix it, and leaves the file as it was. With `OMEGA_STORE_KEY` unset in both, the key comes from `store.key` under `OMEGA_HOME` or `~/.omega`, so both processes need the same home.

### Expired waits

A wait or approval step with `expiresAfterMs` records its deadline as `expiresAt`. Nothing runs at that time on its own. Every `omega workflow` command that opens a run store first marks each waiting run whose deadline has passed: the run keeps its stored status `waiting`, a mark goes into its metadata, and `list` and `get` show the status `expired`. With `--json` the run carries an `expiry` object with `status`, `reason`, `expiredAt` and `expiresAt`. No step runs.

So `list --status waiting` includes the expired runs, and `--status expired` is not accepted. The step takes its `onExpire` answer when `omega workflow expire` runs after the deadline, or when the run is resumed with no decision: either one ends the run `succeeded` with `approved` false and `expired` true (for `onExpire: { value: { approved: false } }`). Once the deadline has passed, `approve` refuses the decision with `Approval decision has expired.` and exits 1. To act close to each deadline, run `omega workflow expire` on a schedule.

The run in this example uses an in-code workflow with `expiresAfterMs: 300` saved in a file store, as [`expiresAfterMs` and `onExpire`](../../orchestration/workflows-options.md#expiresafterms-and-onexpire) describes; the CLI runs as a separate process after the deadline. `<first>` and `<second>` stand for the two run ids:

<!-- verified-by: examples/docs/reference/cli/workflow/store-commands.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/reference/cli/workflow/store-commands.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/reference/cli/workflow/store-commands.ts -->
```text
$ omega workflow list --status waiting
Workflow run store: .omega/workflow-runs.json
Runs: 2

- <first> expired workflow=release-sign-off steps=2 checkpoints=2 events=0
- <second> expired workflow=release-sign-off steps=2 checkpoints=2 events=0
exit 0

$ omega workflow list --status expired
Unknown workflow run status: expired
exit 1

$ omega workflow get <first>
Status: expired
Output: {"waiting":{"kind":"approval","nodeId":"sign-off","reason":"Workflow approval is required.","approvalId":"sign-off","expiresAt":"<time>","input":{"version":"2.4.0"}}}
exit 0

$ omega workflow resume <first>
Status: succeeded
Output: {"kind":"approval","nodeId":"sign-off","approvalId":"sign-off","approved":false,"input":{"version":"2.4.0"},"expired":true,"expiresAt":"<time>","reason":"No one signed off in time."}
exit 0

$ omega workflow approve <second> --reason "Late, but fine."
Approval decision has expired.
exit 1
```

<details><summary>Source</summary>

The sweep each store open runs: `packages/cli/src/run-stores.ts:22-35`. The mark, and the display status that reads it: `packages/core/src/workflow-expiry-sweep.ts:46-107`. The deadline of a waiting run: `packages/core/src/workflow-runs.ts:989-1011`.

</details>

## Other subcommands

`omega workflow validate <file> [--json]` checks a workflow JSON file without running it. It prints the file, `Validation: ready` or `Validation: blocked`, the counts of errors, warnings and info, and one line per issue with its path. It exits 0 when the file is ready and 1 when it is blocked. `run` runs a graph and saves the run to the store above; `eval`, `eval-compare`, `optimize`, `adapt-communication`, `communication-policy` and `dispatch-policy-receipt` score, tune and record graphs. Their usage lines are in [Full CLI help](../cli.md#omega-workflow).

<details><summary>Source</summary>

`validate`: `packages/cli/src/cli-main.ts:2190-2204`.

</details>

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | The command ran. `list` and `approvals` exit 0 for an empty store. `approve` and `resume` exit 0 unless the run they resumed ended `failed`. `expire` exits 0 unless it skipped a run or a run it resumed ended `failed`. |
| 1 | The command refused or failed: a run, approval or status it does not know, an approval id it needs, a run that already succeeded (`resume`), a claim another caller holds, an unreadable store, a run `expire` skipped, or a resumed run that ended `failed`. The message is on stderr or, for a run or approval not found, on stdout. |
| 2 | Refused before anything was recorded: `approve --reject` with no or a blank `--reason`. Standard error: `omega workflow approve: Add a reason to reject: it is kept on the receipt and passed to the workflow. Give it with --reason "<why>". Nothing was decided.` |

## Related

<!-- cards -->
- [Pause for human approval](../../how-to/workflows/pause-for-human-approval.md): the approval step, with the decisions made from a terminal.
- [Workflows](../../orchestration/workflows-execution.md#humans-in-the-loop-approval-and-wait): approval and wait steps.
- [`omega permissions`](permissions.md): decide a queued tool call.
- [No process wakes an expired wait or approval on its own](../../help/known-issues.md#no-process-wakes-an-expired-wait-or-approval-on-its-own): the known issue behind the expired status.
<!-- /cards -->
