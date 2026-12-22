# Make side effects idempotent
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/workflows/hw1/saga/checkout.test.ts evidence=ci applies-to=sdk -->

Journal each side effect of a task under its own idempotency key, so a re-run after a crash replays a card charge instead of repeating it.

## When to use

- **A step charges a card or sends an email** and must not run twice ([steps](#steps)).
- **A re-run after a crash must replay, not repeat** ([After a crash, read the journal and decide](#after-a-crash-read-the-journal-and-decide)).
- **A failed task must undo what it did** ([Undo when a step fails for good](#undo-when-a-step-fails-for-good)).

<details><summary>Source</summary>

The keyless test runs the journal on disk and re-runs the task after a failure, checking the charge happens once. Nothing in it is mocked except the card service, which is a local stand-in.

</details>

## When not to use

- **The steps have no outside effects.** Resuming from a checkpoint is enough ([Resume after a crash](resume-after-a-crash.md)).
- **The outside service takes an idempotency key itself.** Pass it through and resume from a checkpoint; no journal needed ([Resume after a crash](resume-after-a-crash.md)).

## Before you start

- A built checkout: [Installation](../../get-started/installation.md).
- Read [Journaled epochs and sagas](../../orchestration/durable-runs.md#journaled-epochs-and-sagas) first. An epoch is one attempt at a task's steps.
- No model and no API key: the steps are plain functions.

## Steps

<!-- steps -->
### Write the task as steps

`services.ts` stands in for your warehouse, bank and carrier.

<!-- include: examples/docs/how-to/workflows/hw1/saga/checkout.ts#L5-L56 -->
```ts
import {
  FileOmegaDurableTaskJournalStore,
  compensateOmegaDurableTaskEpoch,
  planOmegaDurableTaskRecovery,
  replayOmegaDurableTaskEpoch,
  runOmegaDurableTaskEpoch,
  type OmegaDurableTaskJournalStore,
  type OmegaDurableTaskStepDefinition
} from "@omega/core";
import { bank, carrier, warehouse } from "./services.ts";

export type Order = { id: string; sku: string; amountUsd: number; address: string };

// Step 1: the checkout as steps. Each side effect is an activity that passes its key on.
export function checkoutSteps(order: Order): OmegaDurableTaskStepDefinition[] {
  const { id: orderId, sku, amountUsd, address } = order;
  return [
    {
      stepId: "reserve",
      stepKind: "activity", // (1)
      handler: ({ idempotencyKey }) => {
        const { reservationId } = warehouse.reserve({ orderId, sku, idempotencyKey });
        const rollbackRefs = { rollbackBundleId: `release:${reservationId}` }; // (2)
        return { result: { reservationId }, rollbackRefs };
      }
    },
    {
      stepId: "charge",
      stepKind: "activity",
      handler: ({ idempotencyKey }) => {
        const { chargeId } = bank.charge({ orderId, amountUsd, idempotencyKey });
        return { result: { chargeId }, rollbackRefs: { rollbackBundleId: `refund:${chargeId}` } };
      }
    },
    {
      stepId: "ship",
      stepKind: "activity",
      handler: async ({ idempotencyKey }) => ({
        result: await carrier.ship({ orderId, address, idempotencyKey }) // (3)
      })
    },
    {
      stepId: "receipt",
      stepKind: "compute", // (4)
      handler: ({ priorResults }) => {
        const { chargeId } = priorResults.charge as { chargeId: string };
        const { trackingId } = priorResults.ship as { trackingId: string };
        return { result: `Order ${orderId}: charged ${chargeId}, tracking ${trackingId}.` };
      }
    }
  ];
}
```

<!-- annotations -->
1. An `activity` is a side effect: once it succeeded, a re-run returns its journaled result without calling the handler.
2. A reference your compensator reads later: Omega cannot release a reservation itself.
3. Each handler gets its step's idempotency key, so the carrier can drop a repeat.
4. A `compute` step runs again, so it must return the same result from the same `priorResults`.

### Run the steps as one epoch

<!-- include: examples/docs/how-to/workflows/hw1/saga/checkout.ts#L58-L68 -->
```ts
// Step 2: run the steps as one epoch, journaled in a file.
export const STEP_IDS = ["reserve", "charge", "ship", "receipt"];
export const taskOf = (order: Order) =>
  ({ taskId: `checkout-${order.id}`, epochId: "attempt-1" }); // (1)
export const openJournal = (file = ".omega/checkout.journal.json") =>
  new FileOmegaDurableTaskJournalStore(file); // (2)

export function checkout(order: Order, journal: OmegaDurableTaskJournalStore, takeOverStepIds: readonly string[] = []) {
  const steps = checkoutSteps(order);
  return runOmegaDurableTaskEpoch({ ...taskOf(order), steps, journal, takeOverStepIds }); // (3)
}
```

<!-- annotations -->
1. By default a step's key is a hash of the task, epoch and step ids (and of a `tenancy` the epoch names), so the same order maps to the same journal records.
2. One JSON file behind a cross-process lock; `await SqliteOmegaDurableTaskJournalStore.open(path)` keeps it in SQLite instead.
3. Before a handler runs, its step is journaled `started` with a claim that keeps a second driver out; when it returns, `succeeded` with its result. When it throws, the step is `failed` and the epoch stops. `takeOverStepIds` lists the claims it may take over.

| File journal retention option | Default | Behavior |
| --- | --- | --- |
| `maxTerminalRecords` | `4096` | Default cap on completed-epoch records kept before a save prunes older ones (pass `Infinity` to disable automatic pruning). Under a finite cap, an epoch paused at a step boundary or waiting on tool approval without a pending (`started` or `failed`) record looks completed and can be evicted once older than `minTerminalRecordAgeMs` and newer finished epochs exceed the cap. |
| `minTerminalRecordAgeMs` | `86400000` (24 h) | Minimum age before a completed epoch (every step `succeeded` or `compensated`) may be pruned automatically; epochs with any `started` or `failed` step are never pruned automatically. |

<details><summary>Source</summary>

The epoch runner, the replay of succeeded activities and the journal writes: `packages/core/src/durable-task.ts:862-1068`. The key: `packages/core/src/durable-task.ts:2293-2304`. The file journal: `packages/core/src/durable-task-journal-store.ts:150-170`. The SQLite journal: `packages/core/src/sqlite.ts:1745-1753`.

</details>

### After a crash, read the journal and decide

<!-- include: examples/docs/how-to/workflows/hw1/saga/checkout.ts#L70-L80 -->
```ts
// Step 3: after a crash, read what the journal knows, then decide.
export async function recover(order: Order, journal: OmegaDurableTaskJournalStore) {
  const task = { ...taskOf(order), journal, expectedStepIds: STEP_IDS };
  const before = await replayOmegaDurableTaskEpoch(task); // (1)
  const plan = await planOmegaDurableTaskRecovery({ ...task, staleAfterMs: 0 }); // (2)
  if (plan.decision === "needs_compensation") {
    return { before, plan, undone: await undo(order, journal) };
  }
  if (plan.decision === "terminal") return { before, plan };
  return { before, plan, receipt: await checkout(order, journal, plan.unsafeStartedStepIds) }; // (3)
}
```

<!-- annotations -->
1. `replayOmegaDurableTaskEpoch` rebuilds the receipt from the journal alone; a step left `started` reads as interrupted.
2. The process is known to be gone, so an interrupted activity gives `needs_review`. With the default window, 300,000 ms, a recent `started` step reads as still running.
3. The re-run replays `reserve` and `charge` and resends `ship` with its key. The dead process's claim on `ship` lasts `claimLeaseMs` (default 10 minutes), so the re-run takes it over with `plan.unsafeStartedStepIds`. Re-drive `needs_review` only when each interrupted step's system drops repeated keys.

<details><summary>Source</summary>

Replay: `packages/core/src/durable-task.ts:1077-1131`. The plan's decisions, in order, and the default window: `packages/core/src/durable-task.ts:1378-1407`, `packages/core/src/durable-task.ts:54`.

</details>

### Undo when a step fails for good

<!-- include: examples/docs/how-to/workflows/hw1/saga/checkout.ts#L82-L94 -->
```ts
// Step 4: when a step fails for good, undo the steps that succeeded, newest first.
export function undo(order: Order, journal: OmegaDurableTaskJournalStore) {
  return compensateOmegaDurableTaskEpoch({
    ...taskOf(order),
    journal,
    compensate: ({ rollbackRefs }) => { // (1)
      const [action, ref] = rollbackRefs.rollbackBundleId!.split(":") as [string, string];
      if (action === "refund") bank.refund(ref);
      else warehouse.release(ref);
      return { undone: rollbackRefs.rollbackBundleId! };
    }
  });
}
```

<!-- annotations -->
1. Called once for each succeeded step that has `rollbackRefs`, newest first. Each is then journaled `compensated`, so a second pass undoes nothing.
<!-- /steps -->

<details><summary>Source</summary>

Compensation: `packages/core/src/durable-task.ts:2208-2290`. The journal's legal transitions: `packages/core/src/durable-task-journal-store.ts:775-782`.

</details>

## Check that it works

This script runs checkout 1042 in a child process whose carrier call does not return, kills it with `SIGKILL` during that call, and recovers it. Then checkout 1043 fails at the carrier and is undone:

<!-- verified-by: examples/docs/how-to/workflows/hw1/saga/check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/workflows/hw1/saga/check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/workflows/hw1/saga/check.ts -->
```text
crash: killed by SIGKILL while the carrier call was in flight
journal: reserve succeeded, charge succeeded, ship started
plan: needs_review (blocked), unsafe: ship
re-drive: reserve replayed, charge replayed, ship ran, receipt ran -> succeeded
calls: bank.charge 1, carrier.ship 2 with 1 key
receipt: Order 1042: charged ch_1042, tracking trk_1042.
order 1043: failed at ship (carrier rejected the delivery address); plan needs_compensation
undo: bank.refund ch_1043, warehouse.release res_1043; second pass 0; plan now terminal
```

The bank saw one charge for 1042 although the checkout ran twice. The carrier saw two requests with one key, so it can drop the second. Order 1043 was refunded, then released.

## Variations

- **Ask a person instead of re-driving.** `applyOmegaDurableTaskRecoveryPlan` with a `DurableRunRecoveryActionScheduler` queues one paused review run per plan: [ApplyOmegaDurableTaskRecoveryPlanInput](../../orchestration/durable-runs-options.md#applyomegadurabletaskrecoveryplaninput).
- **Side effects inside a workflow.** A resumed workflow re-runs the step in flight at the crash, so pass a key from its tool as well: [Resume after a crash](resume-after-a-crash.md).
- **Every step option.** [OmegaDurableTaskStepDefinition](../../orchestration/durable-runs-options.md#omegadurabletaskstepdefinition) lists them, including `memory_write` steps.

<details><summary>Source</summary>

The scheduler submits one durable run per recovery action, skips an action it already submitted, and pauses a review run by default: `packages/core/src/runs.ts:1645-1689`, `packages/core/src/runs.ts:2215-2217`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - The step in flight at a crash runs again once its claim ends or is taken over: it is at-least-once. Only steps that succeeded are replayed.
> - A step's `input` is not part of its key. A succeeded activity re-run with a different `input` returns its first result, so put anything that can change, such as the amount, in the epoch id or in the step's own [`idempotencyKey`](../../orchestration/durable-runs-options.md#omegadurabletaskstepdefinition).
> - A re-run of a failed or compensated epoch throws. To try again, use a new epoch id.
> - No command plans an epoch's recovery or re-drives it for you: call these functions from your own worker or scheduled job.

<details><summary>Source</summary>

A step's own `idempotencyKey` replaces the derived key: `packages/core/src/durable-task.ts:883`. A succeeded activity returns before its input is compared: `packages/core/src/durable-task.ts:890-896`. The `omega durable-task` commands are `schedule-plan` and `due-run` only: `packages/cli/src/durable-task-command.ts:30-41`.

</details>

## If something goes wrong

- `Omega durable-task journal transition conflict for dtsk-…: cannot replace succeeded with succeeded.`: a `compute` step returned something different on a re-run. Make it a pure function of `priorResults`. More in [Workflows and durable runs](../../help/troubleshooting/workflows-and-durable-runs.md).
- `… cannot replace failed with started.` or `… compensated with started.`: the epoch already failed or was undone. Start a new epoch id.

## Related

<!-- cards -->
- [Durable runs](../../orchestration/durable-runs.md#recover-an-interrupted-epoch): the plan's full decision table, and review queues.
- [Cookbook 42](../../../../examples/cookbook/42-payment-saga/README.md): the same saga, with a reviewer agent briefing the operator.
- [Durability](../../concepts/durability.md): epochs next to workflow checkpoints and durable runs.
- [Resume after a crash](resume-after-a-crash.md): checkpoints for a workflow graph.
<!-- /cards -->
