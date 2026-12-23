# Durability
<!-- page: type=concept status=ready -->

Durability is what survives when the process running your agent dies, and what runs again when it restarts. Omega has six mechanisms, each for a different unit of work; this page says which to use and what each one repeats after a crash.

```mermaid title="Choosing a durability mechanism"
flowchart LR
  q{What must survive a crash?}
  q --> wf[A graph of fixed steps: workflow checkpoints, then resume]
  q --> dr[A whole agent run, done later by a worker: durable runs]
  q --> jr[The tool side effects inside one agent run: the runtime journal]
  q --> ep[Ordered side effects that may need undoing: journaled epochs and sagas]
  q --> wq[Many jobs shared between tenants: the work queue]
  q --> gp[A supervised process with a budget: a governed process on a root directory]
  class jr accent
```

## When to use

Pick the mechanism by the unit of work that must survive:

| What must survive a crash | Use | Tested recipe |
| --- | --- | --- |
| A graph of fixed steps | Workflow checkpoints, then `resume` | [39](../../../examples/cookbook/39-crash-safe-workflow/README.md) |
| A whole agent run, done later by a worker | Durable runs | [40](../../../examples/cookbook/40-background-job-queue/README.md) |
| The tool calls inside one agent run | The runtime journal | [the example below](#how-it-works) |
| Ordered side effects that may need undoing | Journaled epochs and sagas | [42](../../../examples/cookbook/42-payment-saga/README.md) |
| Many jobs shared between tenants | The work queue | [43](../../../examples/cookbook/43-fair-work-queue/README.md) |
| A supervised process with a budget | A governed process | [44](../../../examples/cookbook/44-crash-recovering-governed-process/README.md) |

- **A card must not be charged twice after a restart:** the runtime journal answers a repeated tool call from its record, as [the example](#how-it-works) shows.
- **A run waits for a person for days:** a workflow checkpoint keeps the run, or the request waits in a file, as in the [Durable approval inbox](../../../examples/cookbook/13-durable-approval-inbox/README.md) recipe.

## When not to use

- **The run finishes inside one request and repeats safely:** call [`runAgent`](../components/agents.md) and keep nothing. A store costs a write per step.
- **You need exactly-once side effects:** a worker can die after a payment succeeds but before its tool journal records success. Make side effects [idempotent](../how-to/workflows/make-side-effects-idempotent.md).

## Why it exists

An agent's work outlives a single request: a run waits for a person, a job runs at night, a process is redeployed in the middle of a payment. When the process dies, two things can go wrong. Work that finished can run again, so a card is charged twice. Work that was running can be lost, so a customer gets no answer.

No one mechanism prevents both at every scale. A durable run saves the conversation after tool turns; its tool journal records individual calls. These records answer different questions: which model turn comes next, and whether a tool call already returned a result.

## How it works

Each mechanism keeps a record, on disk once you give it a file or a store, and uses it after a restart:

| Mechanism | What it keeps | After a crash, what runs again | Drive it with | Recipe |
| --- | --- | --- | --- | --- |
| Workflow checkpoints | Each superstep's finished nodes, their outputs and the nodes to run next | The nodes that had not finished; finished nodes do not run again | `onEvent` saving each `workflow.checkpointed` checkpoint, or a workflow run store, then `resume` | [39](../../../examples/cookbook/39-crash-safe-workflow/README.md) |
| Durable runs | The agent spec, input, status and latest resumable tool turn | Work after the saved turn; the whole conversation if no usable checkpoint exists | `DurableRunController` and `DurableRunWorker`, or `omega run --durable --queued` and `omega worker` | [40](../../../examples/cookbook/40-background-job-queue/README.md), [41](../../../examples/cookbook/41-nightly-scheduled-agent/README.md) |
| The runtime journal | Every tool call of a run, by tool name, arguments and the run's ids | Nothing that succeeded: a repeated call is answered from the journal | The `journal` option of `runAgent`, `createOmega`, `app.run` or the runtime | the example below |
| Journaled epochs | Each step of a task, under an idempotency key | Steps that had not succeeded; compute steps re-run and must agree | `runOmegaDurableTaskEpoch`, `compensateOmegaDurableTaskEpoch` | [42](../../../examples/cookbook/42-payment-saga/README.md) |
| The work queue | Each job's state, lease and attempts, as an event log | Jobs whose lease expired and that have attempts left | `createWorkQueue` with a `filePath` or an event store | [43](../../../examples/cookbook/43-fair-work-queue/README.md) |
| Governed processes | The process table, memory, artifacts and promotion ledger, under `rootDir` | Nothing on its own: a killed process is still marked `running` at the next boot | `defineHarness({ name, rootDir }).start()`, then `harness.defineAgentProcess` | [44](../../../examples/cookbook/44-crash-recovering-governed-process/README.md) |

**The runtime journal**, in one example. Two runs of the same checkout share a journal and a run id. The second stands in for a restart after the first process died:

<!-- include: examples/docs/concepts/a/durable-tool-journal.ts#L4-L35 -->
```ts
import { InMemoryOmegaDurableTaskJournalStore, runAgent, tool } from "@omega/core";

export async function main() {
  const charges: string[] = [];
  const chargeCard = tool({
    name: "charge_card",
    description: "Charge the customer's card for an order.",
    inputSchema: { orderId: "string", amount: "number" },
    execute: ({ orderId, amount }: { orderId: string; amount: number }) => {
      charges.push(orderId);
      return { orderId, charged: amount, receipt: `rcpt-${charges.length}` };
    }
  });
  const checkout = {
    name: "Checkout",
    instructions: "Charge the order the customer names, then confirm it.",
    model: "openai:gpt-4o-mini",
    tools: [chargeCard]
  };
  const journal = {
    store: new InMemoryOmegaDurableTaskJournalStore(), // (1)
    runId: "checkout-order-42" // (2)
  };

  const first = await runAgent(checkout, "Charge order 42: 30 dollars.", { journal });
  const again = await runAgent(checkout, "Charge order 42: 30 dollars.", { journal }); // (3)

  console.log(`first run:  ${JSON.stringify(first.toolResults[0]?.content)}`);
  console.log(`second run: ${JSON.stringify(again.toolResults[0]?.content)}`);
  console.log(`times the card was charged: ${charges.length}`);
  return { first, again, charges };
}
```

<!-- annotations -->
1. Where the journal lives. `InMemoryOmegaDurableTaskJournalStore` is for tests; `FileOmegaDurableTaskJournalStore` keeps it on disk.
2. The run id: keep it the same across restarts of the same work. A different id starts an empty journal.
3. The same request under the same run id. The model asks for the same charge again.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/concepts/a/durable-tool-journal-output.ts -->
```text
first run:  {"orderId":"42","charged":30,"receipt":"rcpt-1"}
second run: {"orderId":"42","charged":30,"receipt":"rcpt-1"}
times the card was charged: 1
```

The second run's model read the first run's receipt, and the card was charged once. Without the journal, the same two runs charge the card twice.

**How the journal decides.** Each call is keyed by the tool's name, its arguments and how many times the run has made that same call. A call recorded as succeeded is answered from the record, marked `replayed`. A call recorded as started but not succeeded is not run again: Omega cannot tell whether its effect happened, so the run fails with `Durable tool step … is started; its external effect is indeterminate, so Omega will not execute it again.`

<details><summary>Source</summary>

A succeeded entry is replayed on the JSON-only journal path. Other existing entries stop that path unless they are failed entries recording providerToolResultMediaDenied: true. Read-only calls requiring unpersisted media may bypass the journal; corresponding non-read-only calls are blocked. Route B has no started guarded-sandbox re-entry exception.

</details>

## How each mechanism recovers

**Workflow checkpoints.** The workflow runner takes a checkpoint after every superstep, when it waits, when a node fails, and when it finishes. While a `workflow` or `map` step runs, it also emits a copy of the last one each time a child finishes a superstep, holding the child's progress, so a resume continues the child. It writes none of them to disk. Save them from `onEvent`, which the runner awaits, or keep whole runs in a workflow run store; [Workflow execution](workflow-execution.md) explains resume.

**Durable runs** keep unclaimed runs available for workers. A `running` run is stale once its latest valid `updatedAt` or `startedAt` is at least `recoverStaleAfterMs` ms old. A replacement worker opening the same run store continues after the latest saved nonterminal tool turn. If no turn was saved, or the latest checkpoint exceeded the size limit, it starts from the stored input.

Stale recovery sends the in-flight model turn again, so a remote effect in that turn, such as an approved remote MCP call or a provider-executed tool, can repeat. It is distinct from retrying a failed dispatch, which requires a [run-level retry policy](../orchestration/durable-runs-options.md#run-level-retry) and retries only failures marked retryable, such as a provider 429 when model-level retry is off and no provider in the runtime can settle remote MCP approvals or run provider-executed tools.

**Journaled epochs** are for a task you write as explicit steps, such as reserve, charge, ship. Activity and memory-write steps that succeeded are replayed, not re-run. `compensateOmegaDurableTaskEpoch` undoes the succeeded steps that carry rollback references, in reverse step order, which is how a saga backs out of a failure.

**The work queue** leases each job to one worker for 30 seconds by default. A job that fails, or whose lease runs out, goes back to the queue unless its failures exceed `maxAttempts` (3 by default), in which case it moves to the dead-letter list. A worker can also fail a job as not retryable, which ends it at once. An idempotency key is unique per tenant: a second submission returns the first job while that job is queued, leased or done.

<details><summary>Source</summary>

Workflow checkpoints and the awaited `onEvent`: `packages/core/src/workflow.ts:593-598`, `packages/core/src/workflow.ts:456-458`. Durable run dispatch (`packages/core/src/runs.ts:932-1149`) and stale recovery (`packages/core/src/runs.ts:1325-1379`). Epochs replay succeeded activity and memory-write steps (`packages/core/src/durable-task.ts:853-862`); compensation runs in reverse step order (`packages/core/src/durable-task.ts:2208-2215`). The work queue's laws and defaults: `packages/core/src/harness-os/process-queue/queue.ts:1-26`, `packages/core/src/harness-os/process-queue/queue.ts:55-57`; retry and dead-lettering: `packages/core/src/harness-os/process-queue/queue.ts:279-296`, `packages/core/src/harness-os/process-queue/queue.ts:450-465`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - A durable run checkpoint holds at most 1 MiB of UTF-8 JSON. Without a usable checkpoint, recovery repeats the model calls from the stored input. Use idempotency keys for external effects even with a tool journal. [Details](../help/known-issues.md#stale-run-recovery-restarts-from-scratch)
> - A tool call that failed, or was running when the process died, stays open in the journal. Repeating it under the same run id fails the run; check the effect, then continue under a new run id.
> - The runtime does not resume an agent process. Decide at boot what a process still marked `running` means. [Details](../help/known-issues.md#the-runtime-does-not-resume-an-agent-process)
> - A running workflow node stops only at its `config.timeoutMs` or the run's `signal`; code that ignores the abort signal keeps running in the background.
> - The journal answers by tool name and arguments within one run id and one set of `orgId`, `userId`, `workspaceId` and `sessionId`. Two unrelated pieces of work under one run id and the same ids get each other's results, so give each its own run id. A `journal` given to `createOmega` is one id for every `app.run` that has no `journal` of its own: pass each task's to `app.run(input, { journal })`.
> - SQLite run stores keep inputs and outputs unencrypted on disk. [Details](../help/known-issues.md#plain-text-run-stores)

<details><summary>Source</summary>

On the journal path, an existing non-succeeded entry stops the call unless it is a failed entry recording providerToolResultMediaDenied: true. Required unpersisted media can separately cause read-only bypass or a non-read-only refusal. Started entries do not have a guarded-sandbox re-entry exception on Route B.

</details>

## Where you meet it

- [Durable runs and scheduling](../orchestration/durable-runs.md): run stores, workers, schedules, epochs and sagas.
- [Scheduling and queues](../orchestration/scheduling-and-queues.md): the work queue and tenant fairness.
- [Workflows](../orchestration/workflows.md): checkpoints, run stores and the `omega workflow` commands.
- [Governed processes](../orchestration/governed-processes.md): budgets and recovery after a crash.
- [Resume after a crash](../how-to/workflows/resume-after-a-crash.md), [Make side effects idempotent](../how-to/workflows/make-side-effects-idempotent.md) and [Run background jobs](../how-to/workflows/run-background-jobs.md).

## Terms

- [Durable run](../reference/glossary.md#durable-run) and [work queue](../reference/glossary.md#work-queue)
- [Epoch checkpoint](../reference/glossary.md#epoch-checkpoint) and [superstep](../reference/glossary.md#superstep)
- [Harness](../reference/glossary.md#harness) and [agent process](../reference/glossary.md#agent-process)

## Next steps

<!-- cards cols=3 -->
- [Workflow execution](workflow-execution.md): supersteps, checkpoints and resume.
- [Durable runs and scheduling](../orchestration/durable-runs.md): background runs and sagas in full.
- [Tool calls and approvals](tool-calls-and-approvals.md): where the journal sits among the checks on a call.
<!-- /cards -->
