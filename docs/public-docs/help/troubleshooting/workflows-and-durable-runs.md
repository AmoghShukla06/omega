# Workflows and durable runs
<!-- page: type=troubleshooting status=ready applies-to=sdk,cli -->

Errors from workflow graphs, `omega workflow`, durable runs, journaled epochs and governed processes, keyed by the message you see. A step that fails does not throw: the run resolves `failed`, with the error in `output.error`.

## `omega workflow validate` prints `Validation: blocked`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/workflows/cli.ts invalid -->
```console
$ omega workflow validate bad.workflow.json
Workflow: bad.workflow.json
Validation: blocked
Issues: 2 error(s), 0 warning(s), 0 info

- error $.edges[4].target: Edge target "review" does not exist.
- error $.edges: Workflow graph must be acyclic; cycle includes "draft".
(exit status 1)
```

**Why.** The graph has an error: an edge to a step that does not exist, a cycle, or a missing field. `defineWorkflow`, `run` and `resume` refuse the same graph before anything runs, with `Invalid AgentWorkflow:` and one line per error.

**Fix.** Fix each listed path and validate again; `Validation: ready` means none is left. A workflow is acyclic: to repeat work, run it again rather than add an edge back.

**Related:** [The graph](../../orchestration/workflows.md#the-graph) · [Workflow file format](../../reference/file-formats/workflow.md)

<details><summary>Source</summary>

`packages/cli/src/cli-main.ts:2044-2058` and the runner's check (`packages/core/src/workflow.ts:967-971`).

</details>

## `Workflow node <id> references unknown agent: <agentId>`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/workflows/cli.ts unknown-agent -->
```console
$ omega workflow run release.workflow.json --input "Faster cold start" --run-store runs.json
Workflow: release.workflow.json
Provider: echo
Run: <workflow_run>
Trace: <trace>
Status: failed
Supersteps: 2
Steps: 2
Checkpoints: 2
Trace events: 11
Run store: runs.json
Failed node: draft Workflow node draft references unknown agent: drafter

Output: {"error":"Workflow node draft references unknown agent: drafter"}
(exit status 1)
```

**Why.** The runner does not know the step's `agentId`, so the step and the run fail. A step without `config.agent` or `config.agentId` fails with `Workflow node <id> requires config.agent or config.agentId.` unless exactly one agent is registered.

**Fix.** Pass the agent's spec with `--spec`; in code, give the agent to `createOmega({ agents })` or the step:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/workflows/cli.ts fix-agent -->
```console
$ omega workflow run release.workflow.json --input "Faster cold start" --run-store runs.json --spec drafter.agent.json
Workflow: release.workflow.json
Provider: echo
Run: <workflow_run>
Trace: <trace>
Status: waiting
Waiting for approval release-manager at node sign-off. Approve: omega workflow approve <workflow_run> --approval release-manager --run-store runs.json   Reject: add --reject --reason "<why>"
Supersteps: 3
Steps: 3
Checkpoints: 3
Trace events: 22
Run store: runs.json

Output: {"waiting":{"kind":"approval","nodeId":"sign-off","reason":"A release manager reads the notes.","approvalId":...
```

**Related:** [`omega workflow`](../../orchestration/workflows-execution.md#omega-workflow)

<details><summary>Source</summary>

`resolveAgent` (`packages/core/src/workflow.ts:3165-3187`).

</details>

## `Workflow run not found: <runId>`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/workflows/cli.ts run-not-found -->
```console
$ omega workflow resume workflow_run_missing --run-store runs.json
Workflow run not found: workflow_run_missing
Store: runs.json
(exit status 1)
```

**Why.** The run id is not in the store the `Store:` line names: without `--run-store`, `.omega/workflow-runs.json` in the current directory.

**Fix.** Pass the `--run-store` the run was saved to, from the same directory, and list what it holds:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/workflows/cli.ts fix-list -->
```console
$ omega workflow list --run-store runs.json
Workflow run store: runs.json
Runs: 1

- <workflow_run> waiting workflow=release-notes steps=3 checkpoints=3 events=14
```

**Related:** [Run stores](../../orchestration/workflows-execution.md#run-stores) · [Inspect a workflow run](../../how-to/workflows/inspect-a-workflow-run.md)

<details><summary>Source</summary>

`workflowResume` (`packages/cli/src/cli-main.ts:5243-5252`).

</details>

## `Workflow approval not found: <runId> approval=<approvalId>`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/workflows/cli.ts approval-not-found -->
```console
$ omega workflow approve <runId> --approval sign-off --run-store runs.json
Workflow approval not found: <workflow_run> approval=sign-off
Store: runs.json
No pending approval sign-off on this run (status waiting): it was already decided, or the run moved on. Nothing changed. See: omega workflow get <workflow_run> --run-store runs.json
(exit status 1)

$ omega workflow approve <runId> --approval release-manager
Workflow approval not found: <workflow_run> approval=release-manager
Store: .omega/workflow-runs.json
(exit status 1)
```

**Why.** That store holds no pending approval with that id: the id is the step's rather than the approval's, the run was decided, or the command read another store.

**Fix.** List the right store's pending approvals, then approve by the printed id:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/workflows/cli.ts fix-approval -->
```console
$ omega workflow approvals --run-store runs.json
Workflow approval queue: runs.json
Approvals: 1

- <workflow_run> approval=release-manager workflow=release-notes node=sign-off checkpoint=<workflow_checkpoint>
  A release manager reads the notes.

$ omega workflow approve <runId> --approval release-manager --run-store runs.json
Workflow: runs.json:<workflow_run>:release-manager
Provider: echo
Run: <workflow_run>
Trace: <trace>
Status: succeeded
Supersteps: 5
Steps: 5
Checkpoints: 6
Trace events: 9
Run store: runs.json
Continuations: 1

Output: {"notes":"Echo: Faster cold start","approved":true}
```

**Related:** [Pause for human approval](../../how-to/workflows/pause-for-human-approval.md) · [Humans in the loop](../../orchestration/workflows-execution.md#humans-in-the-loop-approval-and-wait)

<details><summary>Source</summary>

`packages/cli/src/cli-main.ts:5080-5105`.

</details>

## A resumed run comes back `waiting` again

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/workflows/what-you-see.ts still-waiting -->
```text
waiting: {"waiting":{"kind":"wait","nodeId":"reply","reason":"Workflow is waiting for external input.","resumeKey":"customer-reply","input":{"ticket":"T-77"}}}
```

**Why.** The resume carried its value under a key that is neither the wait step's `resumeKey` nor its id, so the step parked again. Here the key was `customer_reply`.

**Fix.** Read the key from the parked run's own output:

<!-- include: examples/docs/help/troubleshooting/hl2/workflows/fix-resume.ts#L3-L23 -->
```ts
import {
  AgentWorkflowRunner,
  type AgentWorkflowRunOutput,
  type OmegaApp,
  type OmegaWorkflow
} from "@omega/core";

export async function main(
  app: OmegaApp,
  support: OmegaWorkflow,
  parked: AgentWorkflowRunOutput,
  answer: string
) {
  const { resumeKey } = (parked.output as { waiting: { resumeKey: string } }).waiting; // (1)
  const runner = new AgentWorkflowRunner({ runtime: app.runtime });
  return runner.resume(
    support.workflow, // (2)
    { input: { ticket: "T-77" }, metadata: { workflowResumes: { [resumeKey]: answer } } },
    { checkpoint: parked.checkpoints.at(-1)! }
  );
}
```

<!-- annotations -->
1. `output.waiting.resumeKey` is the key the step waits on.
2. The same definition that saved the checkpoint.

**Related:** [Wait for a reply](../../how-to/workflows/wait-for-a-reply.md)

<details><summary>Source</summary>

`executeWaitNode` (`packages/core/src/workflow.ts:3936-3985`) and the lookup, `resumeKey` first and then the step's id (`packages/core/src/workflow.ts:4167-4176`).

</details>

## `Checkpoint <id> references unknown workflow node: <nodeId>`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/workflows/what-you-see.ts unknown-node -->
```text
Error: Checkpoint workflow_checkpoint_<id> references unknown workflow node: reply
```

**Why.** The workflow you resume into lacks a step the checkpoint names, here `reply`, renamed `answer`. `resume` throws before it runs anything. `… references unknown workflow edge: <edgeId>` is the same for an edge.

**Fix.** Resume with the definition that saved the checkpoint, as in the previous entry's fix, and start new runs on the changed graph.

**Related:** [Checkpoints, retry and resume](../../orchestration/workflows-execution.md#checkpoints-retry-and-resume) · [Resume after a crash](../../how-to/workflows/resume-after-a-crash.md)

<details><summary>Source</summary>

`validateResumeCheckpoint` (`packages/core/src/workflow.ts:4462-4475`).

</details>

## `Workflow exceeded max supersteps: <n>`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/workflows/what-you-see.ts max-supersteps -->
```text
failed: {"error":"Workflow exceeded max supersteps: 2"}
```

**Why.** The run needed more rounds than `maxSupersteps` allows, 64 by default. Each round runs the steps that are ready, so a long chain needs one round per step. Round numbers keep counting across resumes.

**Fix.** Raise the limit for the run:

<!-- include: examples/docs/help/troubleshooting/hl2/workflows/fix-max-supersteps.ts#L3-L8 -->
```ts
import { createOmega, type JsonObject, type OmegaWorkflow } from "@omega/core";

export async function main(workflow: OmegaWorkflow, input: JsonObject) {
  const app = createOmega();
  return app.runWorkflow(workflow, input, { maxSupersteps: 256 }); // (1)
}
```

<!-- annotations -->
1. Also a field of `AgentWorkflowRunner`'s options.

**Related:** [Supersteps, fan-out and joins](../../orchestration/workflows-execution.md#supersteps-fan-out-and-joins)

<details><summary>Source</summary>

`packages/core/src/workflow.ts:904` and `packages/core/src/workflow.ts:1493-1496`.

</details>

## `Durable run not found: <id>`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/workflows/what-you-see.ts run-not-found -->
```text
Error: Durable run not found: durable_run_missing
```

**Why.** Any operation given a durable run id the store does not hold throws this, usually because two processes open different store files.

**Fix.** List the store every process opens, and use the same path in each:

<!-- include: examples/docs/help/troubleshooting/hl2/workflows/fix-find-run.ts#L3-L9 -->
```ts
import { FileDurableRunStore } from "@omega/core";

export async function main(storePath = ".omega/runs.json") {
  const store = new FileDurableRunStore(storePath); // (1)
  const runs = await store.list();
  return runs.map((run) => `${run.id} ${run.status} ${run.agent.id}`);
}
```

<!-- annotations -->
1. The same path as `omega run --run-store` and `omega worker --run-store`.

**Related:** [Run stores](../../orchestration/durable-runs.md#run-stores)

<details><summary>Source</summary>

`requireKnownRun` (`packages/core/src/runs.ts:2248-2253`).

</details>

## `DurableRunClaimError: Durable run <id> is running and cannot be claimed.`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/workflows/what-you-see.ts claim-running -->
```text
DurableRunClaimError: Durable run durable_run_<id> is running and cannot be claimed.
```

**Why.** Another worker holds the run, or it is final (`succeeded`, `failed`, `cancelled`). A claim is atomic, so only one worker wins.

**Fix.** Let workers take the next queued run instead of a named one: `DurableRunWorker` and `dispatchNext` skip runs that are taken.

**Related:** [Durable runs and workers](../../orchestration/durable-runs.md#durable-runs-and-workers) · [Scale out workers](../../how-to/workflows/scale-out-workers.md)

<details><summary>Source</summary>

`packages/core/src/runs.ts:168-180`.

</details>

## A durable run ran twice

**What you see.** Two sets of side effects, or two model calls, for one run id.

**Why.** A worker with `recoverStaleAfterMs` re-queued a live run whose `updatedAt` nothing refreshed within that threshold. The heartbeat refreshes it every `heartbeatIntervalMs` (5,000 ms by default), or at least every third of the dispatching worker's threshold of 30 ms or more. That fails when the interval exceeds another worker's threshold, the shared threshold is under 30 ms, a custom store has no `heartbeat`, or the worker stalls. Runs taken with `claimNext` and finished with `complete` (`omega worker --server`) have no heartbeat. A live `leaseStore` lease blocks recovery.

**Fix.** Give every worker that recovers the same threshold, well above `heartbeatIntervalMs` and any stall, or above the longest run when nothing heartbeats it:

<!-- include: examples/docs/help/troubleshooting/hl2/workflows/fix-stale.ts#L3-L11 -->
```ts
import { DurableRunWorker, type DurableRunController } from "@omega/core";

export function worker(controller: DurableRunController, workerId: string) {
  return new DurableRunWorker({
    controller,
    workerId,
    recoverStaleAfterMs: 30 * 60_000 // (1)
  });
}
```

<!-- annotations -->
1. A worker without it does not recover anything.

**Related:** [When a worker dies](../../orchestration/durable-runs.md#when-a-worker-dies-stale-recovery) · [Known issue](../known-issues.md#stale-run-recovery-restarts-from-scratch)

<details><summary>Source</summary>

`packages/core/src/runs.ts:1323-1377` and `isStaleRunning` (`packages/core/src/runs.ts:2118-2125`); the live-lease check (`packages/core/src/runs.ts:1379-1389`) and the heartbeat's lease renewal (`packages/core/src/runs-supervision.ts:134-151`).

</details>

## A durable run with `retry` failed on its first attempt

**What you see.** The run is `failed` with the attempt's error, and `metadata.durableRunRetry.attempt` is `1`, although `retry.maxAttempts` is larger.

**Why.** Run-level retry is default-deny: only a `Retryable` error, a provider 429 when model-level retry is off, a 5xx marked `replaySafe: true` or a request proven not sent earns another attempt. A failure also ends the run after an unsaved side effect (a tool without `readOnly: true`, or one the provider ran), under a blocking `spendBudget` or per-run call limit, or when a provider in the runtime can run remote MCP calls or server-side tools; `metadata.durableRunRetry.spendRetryRefused`, `limitRetryRefused` or `retryRefused` says which.

**Fix.** Throw `Retryable` from your own code for a failure that is safe to run again, annotate tools that change nothing with `readOnly: true`, keep such providers out of that runtime, and see [run-level retry](../../orchestration/durable-runs-options.md#run-level-retry) for the full list.

## `Omega durable-task journal transition conflict for <key>: cannot replace succeeded with succeeded.`

**What you see** when an epoch runs a second time:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/workflows/what-you-see.ts journal-conflict -->
```text
Error: Omega durable-task journal transition conflict for dtsk-9abd3f957e7aeca116d5cfeb: cannot replace succeeded with succeeded.
```

**Why.** A `compute` step runs again on every drive of an epoch, and this one returned something other than the journaled result, such as a counter or the time.

**Fix.** Compute from `priorResults` only; put anything that varies in an `activity` step, whose result is replayed:

<!-- include: examples/docs/help/troubleshooting/hl2/workflows/fix-compute-step.ts#L3-L31 -->
```ts
import {
  InMemoryOmegaDurableTaskJournalStore,
  runOmegaDurableTaskEpoch,
  type OmegaDurableTaskStepDefinition
} from "@omega/core";

export async function main() {
  const steps: OmegaDurableTaskStepDefinition[] = [
    {
      stepId: "fetch",
      stepKind: "activity",
      input: { report: 7 },
      handler: () => ({ result: { rows: 42, fetchedAt: new Date().toISOString() } }) // (1)
    },
    {
      stepId: "summary",
      stepKind: "compute",
      handler: ({ priorResults }) => {
        const { rows, fetchedAt } = priorResults.fetch as { rows: number; fetchedAt: string };
        return { result: `${rows} rows as of ${fetchedAt}` }; // (2)
      }
    }
  ];
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const task = { taskId: "report-7", epochId: "attempt-1", steps, journal };
  const first = await runOmegaDurableTaskEpoch(task);
  const again = await runOmegaDurableTaskEpoch(task);
  return { first, again };
}
```

<!-- annotations -->
1. Journaled once; a second drive replays this result.
2. The same prior results give the same result on every drive.

**Related:** [Journaled epochs and sagas](../../orchestration/durable-runs.md#journaled-epochs-and-sagas) · [Make side effects idempotent](../../how-to/workflows/make-side-effects-idempotent.md)

<details><summary>Source</summary>

`packages/core/src/durable-task-journal-store.ts:685-724`.

</details>

## `Omega durable-task journal transition conflict for <key>: cannot replace failed with started.`

**What you see** when a failed epoch runs again under the same `epochId`:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/workflows/what-you-see.ts failed-epoch -->
```text
Error: Omega durable-task journal transition conflict for dtsk-511f2139110b728927056390: cannot replace failed with started.
```

**Why.** A failed step is final in its epoch, so the journal refuses to start it again.

**Fix.** Run a new epoch. Its steps get new idempotency keys, so activities that succeeded in the failed epoch run again: undo them first if they must not repeat.

<!-- include: examples/docs/help/troubleshooting/hl2/workflows/fix-new-epoch.ts#L3-L24 -->
```ts
import {
  InMemoryOmegaDurableTaskJournalStore,
  runOmegaDurableTaskEpoch,
  type OmegaDurableTaskStepDefinition
} from "@omega/core";

export async function main(bankUp: () => boolean) {
  const steps: OmegaDurableTaskStepDefinition[] = [{
    stepId: "charge",
    stepKind: "activity",
    input: { amountUsd: 42 },
    handler: ({ idempotencyKey }) => {
      if (!bankUp()) throw new Error("bank unavailable");
      return { result: { chargeId: `ch_${idempotencyKey.slice(5, 11)}` } };
    }
  }];
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const first = await runOmegaDurableTaskEpoch({ taskId: "pay-7", epochId: "attempt-1", steps, journal });
  if (first.status !== "failed") return first;
  const retry = { taskId: "pay-7", epochId: "attempt-2", steps, journal }; // (1)
  return runOmegaDurableTaskEpoch(retry);
}
```

<!-- annotations -->
1. A new `epochId`, after the failed one.

**Related:** [Undo with compensation](../../orchestration/durable-runs.md#undo-with-compensation)

<details><summary>Source</summary>

The key covers the epoch (`packages/core/src/durable-task.ts:2293-2304`), and the refusal (`packages/core/src/durable-task-journal-store.ts:685-724`).

</details>

## `HarnessSdkError: Agent process <id> killed on budget breach.`

**What you see** from `start()` of an agent process:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/workflows/what-you-see.ts budget-exceeded -->
```text
status: killed
HarnessSdkError (budget_exceeded): Agent process agent_process_<id> killed on budget breach.
```

**Why.** A `recordSpend` call took the process past its budget, so the process was killed. `start()` resolves with the error and no value; it does not throw.

**Fix.** Set the budget from what a run costs, and check the error code before you use the value:

<!-- include: examples/docs/help/troubleshooting/hl2/workflows/fix-budget.ts#L3-L20 -->
```ts
import { isHarnessSdkError, type HarnessHandle } from "@omega/core";

export async function main(harness: HarnessHandle, maxCostUsd = 0.25) {
  const writer = harness.defineAgentProcess({
    name: "writer",
    budget: { maxCostUsd }, // (1)
    main: async (ctx) => {
      ctx.recordSpend({ costUsd: 0.04 });
      ctx.recordSpend({ costUsd: 0.04 });
      return "done";
    }
  });
  const result = await writer.start();
  if (isHarnessSdkError(result.error, "budget_exceeded")) { // (2)
    return `killed: ${result.error.message}`;
  }
  return `${result.record.status}: ${result.value}`;
}
```

<!-- annotations -->
1. 0.25 USD by default, above this run's 0.08 USD of spend.
2. `result.record.status` is `killed` in this case.

**Related:** [Budgets](../../orchestration/governed-processes.md#budgets)

<details><summary>Source</summary>

`packages/core/src/harness-os/sdk/define-agent-process.ts:342-357`.

</details>

## Studio approval retries and dispatch errors

- **Continue** or the approval retry returns `409 invalid_run` after a worker exit: [recover a stranded workflow approval claim](../known-issues.md#a-worker-exit-can-strand-a-workflow-approval-claim).
- The run reports `run_failed` with an approval dispatch execution ID mismatch: [read the error and escalate with the run ID](../known-issues.md#approval-dispatch-execution-id-does-not-match).

## Limits

> [!WARNING]
> **Limits.**
> - A running workflow step stops only at its `config.timeoutMs` or the run's `signal`.
> - A wait or approval with `expiresAfterMs` expires when `omega workflow expire`, `app.expireDueWorkflowRuns(store)` or a resume runs after its deadline; no process does it on its own. [Details](../known-issues.md#no-process-wakes-an-expired-wait-or-approval-on-its-own)
> - A running durable run has no deadline unless you set one (`maxRunDurationMs`, or `maxDurationMs` on `submit`). [Details](../../orchestration/durable-runs.md#options)
> - An agent process's cost and token limits are checked only when it calls `recordSpend`; `maxWallMs` is also enforced by a timer.

## Related

<!-- cards -->
- [Workflows](../../orchestration/workflows.md): graphs, checkpoints and resume.
- [Durable runs](../../orchestration/durable-runs.md): stores, workers and journaled epochs.
- [Governed processes](../../orchestration/governed-processes.md): agent processes, budgets and receipts.
- [Running agents](running-agents.md): `omega run` and `omega worker` from the CLI.
<!-- /cards -->
