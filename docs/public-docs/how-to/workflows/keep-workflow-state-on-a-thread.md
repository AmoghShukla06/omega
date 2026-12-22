# Keep workflow state on a thread
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/workflows/hw2/workflow-threads.ts evidence=ci applies-to=sdk -->

Give `app.runWorkflow` a thread id and a checkpointer: every round of the run is saved to a run store as it happens, the next run on the same thread starts from where the last one ended, and you can read the thread's state and history at any time.

## When to use

- **A conversation or an order spans several runs,** and each run should see the state the last one left ([steps](#steps)).
- **A run waits for a reply or an approval,** and the next call on the thread is the answer ([Variations](keep-workflow-state-on-a-thread-details.md#variations)).
- **A process can stop mid-run,** and the next call should continue from the last saved round ([Variations](keep-workflow-state-on-a-thread-details.md#variations)).
- **You are moving from a LangGraph checkpointer** ([Migrate from LangGraph](../../get-started/migrate/from-langgraph.md)).

<details><summary>Source</summary>

The keyless test runs the example against a real SQLite file, reads the thread back over a new connection, and resumes a run whose first process stopped inside a step.

</details>

## When not to use

- **Your checkpoints belong in a database Omega has no run store for.** Write your own saver ([Save checkpoints to your own store](save-checkpoints-to-your-own-store.md)).
- **You only need chat history,** not workflow state ([Continue a conversation](../agents/continue-a-conversation.md)).

## Before you start

- A built checkout: [Installation](../../get-started/installation.md). The SQLite run store uses `node:sqlite`, so it needs no extra package.
- Read [Checkpoints, retry and resume](../../orchestration/workflows-execution.md#checkpoints-retry-and-resume) on the Workflows page.

## Steps

<!-- steps -->
### Declare the state the thread keeps

A workflow keeps state across the runs of a thread in its `state` channels. This one appends each item to `lines`.

<!-- include: examples/docs/how-to/workflows/hw2/workflow-threads.ts#L12-L35 -->
```ts
// Step 1: a workflow whose state channel keeps every line of an order.
export const addLine = tool({
  name: "add_line",
  description: "Add an item to the order.",
  inputSchema: { item: "string" }, returnsCommand: true,
  execute: ({ item }: { item: string }) => ({ omegaCommand: { update: { lines: [item] } } }) // (1)
});

export const order: AgentWorkflow = {
  id: "order",
  name: "Order",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  state: { channels: { lines: { reducer: "append" } } }, // (2)
  nodes: [
    { id: "input", kind: "input" },
    { id: "add", kind: "tool", config: { tool: "add_line", arguments: { item: "{{input.item}}" } } },
    { id: "final", kind: "output", config: { inputFrom: "state" } }
  ],
  edges: [
    { id: "input-add", source: "input", target: "add" },
    { id: "add-final", source: "add", target: "final" }
  ]
};
```

<!-- annotations -->
1. A tool step writes to a channel with `omegaCommand.update` only when the tool sets `returnsCommand: true`. The `append` reducer adds the new items to the list.
2. A channel with no `default` starts empty: `append` at `[]`. The first run on a thread starts from the defaults, and each later run from where the last one ended.

### Run on a thread

`createWorkflowCheckpointer` takes a run store. Pass it with a `threadId`, and the run is saved round by round under that thread.

<!-- include: examples/docs/how-to/workflows/hw2/workflow-threads.ts#L37-L47 -->
```ts
// Step 2: a checkpointer over a run store, and a run on a thread.
export async function addToOrder(path: string, threadId: string, item: string) {
  const store = await SqliteWorkflowRunStore.open(path);
  try {
    const checkpointer = createWorkflowCheckpointer({ store }); // (1)
    const app = createOmega({ tools: [addLine] });
    return await app.runWorkflow(order, { item }, { threadId, checkpointer }); // (2)
  } finally {
    store.close();
  }
}
```

<!-- annotations -->
1. Any run store works: `InMemoryWorkflowRunStore`, `FileWorkflowRunStore`, `SqliteWorkflowRunStore` or your own. `durability` sets when it writes: `sync` (the default) waits for each write before the next round, `async` writes alongside the run, `exit` writes once the run ends.
2. The thread id is yours: a ticket, an order or a conversation. Run `tea`, then `scones`, on `order-7`, and the second run returns `{ lines: ["tea", "scones"] }`. A `threadId` with no `checkpointer` uses one the app keeps in memory.

### Read the thread's state and history

<!-- include: examples/docs/how-to/workflows/hw2/workflow-threads.ts#L49-L61 -->
```ts
// Step 3: read the thread's newest state and its history.
export async function readOrder(path: string, threadId: string) {
  const store = await SqliteWorkflowRunStore.open(path);
  try {
    const checkpointer = createWorkflowCheckpointer({ store });
    const app = createOmega();
    const state = await app.getWorkflowState(threadId, { checkpointer }); // (1)
    const history = await app.getWorkflowStateHistory(threadId, { checkpointer, limit: 3 }); // (2)
    return { lines: state?.values?.lines, history };
  } finally {
    store.close();
  }
}
```

<!-- annotations -->
1. The thread's newest checkpoint: `values` holds the state channels, `nextNodeIds` the steps still to run, `runId` the stored run. `undefined` for a thread with no saved run.
2. The thread's checkpoints, newest first across its runs. Each one's `checkpointId` and `runId` are what [Fork a run from a checkpoint](fork-a-run-from-a-checkpoint.md) starts from.

### Delete or prune a thread

`app.deleteWorkflowThread(threadId, { checkpointer })` removes every run of the thread and returns `{ threadId, runsDeleted, checkpointsDeleted }`. `app.pruneWorkflowThread(threadId, { checkpointer, keep: "latest" })` trims each run to its newest checkpoint, or to the newest N when `keep` is a number. A waiting or stopped run also keeps the checkpoint it resumes from. Pruned checkpoints leave the state history and cannot be forked from. These are LangGraph's `delete_thread` and `prune`.

A checkpointer also keeps at most `maxCheckpoints` checkpoints per run (default 10) as the run goes, and drops older ones. Pass `createWorkflowCheckpointer({ store, maxCheckpoints: Infinity })` to keep every checkpoint, for example to fork from any round. The Postgres, SQLite, file and in-memory stores save each round as one appended checkpoint holding only what changed, not the whole run.

<details><summary>Source</summary>

`deleteWorkflowThread` and `pruneWorkflowThread` in `packages/core/src/workflow-thread-checkpointer.ts`; the tests are in `packages/core/src/workflow-thread-delete.test.ts`. Default retention (`DEFAULT_WORKFLOW_CHECKPOINTER_MAX_CHECKPOINTS`) and delta checkpoints: `packages/core/src/workflow-thread-checkpointer.ts`, `packages/core/src/workflow-checkpoint-delta.ts`; the tests are in `packages/core/src/workflow-checkpoint-scale.test.ts` and `packages/core/src/postgres-workflow-run-store-checkpoints.test.ts`.

</details>
<!-- /steps -->

<details><summary>Source</summary>

The run options and the two readers: `packages/core/src/framework.ts:9060-9088`, `packages/core/src/framework.ts:9099-9115`; `app.runWorkflow` hands a run with either option to the checkpointer: `packages/core/src/framework.ts:2350-2359`. The checkpointer: `packages/core/src/workflow-thread-checkpointer.ts:156-188`. What the next run on a thread does: `packages/core/src/workflow-thread-checkpointer.ts:293-322`. Each round written as the runner takes it: `packages/core/src/workflow-thread-checkpointer.ts:348-430`. A new run starts with the channels where the last run left them: `packages/core/src/workflow-thread-checkpointer.ts:548-579`. The thread's runs, newest first: `packages/core/src/workflow-thread-index.ts:38-48`, `packages/core/src/sqlite.ts:2051-2056`.

</details>

## Check that it works

The example adds two items to `order-7` and one to `order-8`, then prints each order's lines from a new connection:

<!-- verified-by: examples/docs/how-to/workflows/hw2/workflow-threads.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/workflows/hw2/workflow-threads.ts
```

It prints `order-7: ["tea","scones"]`, then `order-8: ["coffee"]`: the two threads stay apart. Delete `orders.sqlite` before running it again, or the orders keep growing.

For waiting runs, crash recovery variations and store limits, see [Workflow threads: variations and store limits](keep-workflow-state-on-a-thread-details.md).

## If something goes wrong

- **`WorkflowThreadBusyError` with reason `run_in_progress`.** The thread's newest run is still running in this process. Wait for it to return, then call again.
- **`WorkflowThreadBusyError` with reason `run_taken_over`, or `WorkflowRunClaimError`.** Another caller resumed the thread's newest run first. Read the thread again.
- **`WorkflowThreadLifecycleUnsupportedError`.** The checkpointer's store has no `deleteByThread` or `pruneThread`. Use the in-memory, file or SQLite run store for the thread.
- **`checkpointer must come from createWorkflowCheckpointer.`** Pass the object `createWorkflowCheckpointer` returned, not a store.
- **`Checkpoint <id> references unknown workflow node: <node>`.** The thread's newest run was taken with another graph. Use one graph per thread.

See also [Workflow threads: variations and store limits](keep-workflow-state-on-a-thread-details.md#store-limits) and [Workflows and durable runs](../../help/troubleshooting/workflows-and-durable-runs.md).

## Related

<!-- cards -->
- [Save checkpoints to your own store](save-checkpoints-to-your-own-store.md): a saver over a database you already run.
- [Resume after a crash](resume-after-a-crash.md): resume a stored run from a recorded checkpoint.
- [Fork a run from a checkpoint](fork-a-run-from-a-checkpoint.md): start a new run from an earlier checkpoint of the thread.
- [Migrate from LangGraph](../../get-started/migrate/from-langgraph.md): `checkpointer`, `thread_id`, `getState` and `getStateHistory`.
<!-- /cards -->
