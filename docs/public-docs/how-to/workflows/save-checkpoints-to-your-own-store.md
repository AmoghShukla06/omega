# Save checkpoints to your own store
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/workflows/hw2/save-checkpoints.ts evidence=ci applies-to=sdk -->

Write every workflow checkpoint to a database you already run, grouped under a thread id, and resume the thread from its latest checkpoint in any process.

## When to use

- **You already run a database** and want checkpoints there ([steps](#steps)).
- **Threads of a conversation or task** resume in any process ([Resume the thread from its latest checkpoint](#resume-the-thread-from-its-latest-checkpoint)).
- **You are moving from a LangGraph checkpointer** to a database that has no Omega run store ([Migrate from LangGraph](../../get-started/migrate/from-langgraph.md)).

<details><summary>Source</summary>

The keyless test writes every checkpoint to a real SQLite database with `node:sqlite` and resumes the thread from it.

</details>

## When not to use

- **Built-in memory, file or SQLite stores suffice.** Use the built-in thread checkpointer ([Keep workflow state on a thread](keep-workflow-state-on-a-thread.md)).
- **Chat history only** ([Continue a conversation](../agents/continue-a-conversation.md)).

## Before you start

- A built checkout (`node:sqlite` needs no extra package).
- Familiarity with [Checkpoints, retry and resume](../../orchestration/workflows-execution.md#checkpoints-retry-and-resume).

## Steps

The `release` workflow has three tool steps (its publish step fails while the CMS is down; see the [example file](../../../../examples/docs/how-to/workflows/hw2/save-checkpoints.ts)).

<!-- steps -->
### Write a saver over your store

Checkpoints serialize to plain JSON, so any key-value or SQL table works. This saver stores one row per checkpoint in SQLite.

<!-- include: examples/docs/how-to/workflows/hw2/save-checkpoints.ts#L4-L50 -->
```ts
import { DatabaseSync } from "node:sqlite";
import {
  AgentWorkflowRunner,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEvent
} from "@omega/core";

// Step 1: a saver over your own store, one row per checkpoint, keyed by a thread id.
export class SqliteCheckpointSaver {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path, { timeout: 5_000 });
    this.db.exec(`CREATE TABLE IF NOT EXISTS workflow_checkpoints (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      checkpoint_id TEXT NOT NULL UNIQUE,
      body TEXT NOT NULL)`);
  }

  async put(threadId: string, checkpoint: AgentWorkflowCheckpoint): Promise<void> {
    this.db
      .prepare("INSERT INTO workflow_checkpoints (thread_id, checkpoint_id, body) VALUES (?, ?, ?)")
      .run(threadId, checkpoint.id, JSON.stringify(checkpoint)); // (1)
  }

  async history(threadId: string): Promise<AgentWorkflowCheckpoint[]> {
    const rows = this.db
      .prepare("SELECT body FROM workflow_checkpoints WHERE thread_id = ? ORDER BY seq")
      .all(threadId) as { body: string }[];
    return rows.map((row) => JSON.parse(row.body) as AgentWorkflowCheckpoint);
  }

  async latest(threadId: string): Promise<AgentWorkflowCheckpoint | undefined> {
    return (await this.history(threadId)).at(-1); // (2)
  }

  close(): void {
    this.db.close();
  }
}
```

<!-- annotations -->
1. The whole checkpoint: the finished steps with their inputs and outputs, and the steps to run next. To resume, `resume` also takes the graph and the run's original input.
2. The newest row of the thread. After a node fails it is the `failed` checkpoint.

### Save each checkpoint from `onEvent`

The runner takes a checkpoint after every round and when the run waits, fails or finishes, and hands each one to `onEvent` as a `workflow.checkpointed` event. Run-level exceptions, such as an `onEvent` checkpoint error or the superstep limit, do not write a failed checkpoint.

<!-- include: examples/docs/how-to/workflows/hw2/save-checkpoints.ts#L77-L90 -->
```ts
// Step 2: save every checkpoint as the runner takes it.
export function saveCheckpoints(saver: SqliteCheckpointSaver, threadId: string) {
  return async (event: AgentWorkflowStreamEvent) => {
    if (event.kind === "workflow.checkpointed") {
      await saver.put(threadId, event.checkpoint!); // (1)
    }
  };
}

export async function startRelease(saver: SqliteCheckpointSaver, threadId: string) {
  const app = createOmega();
  const onEvent = saveCheckpoints(saver, threadId);
  return app.runWorkflow(release, { version: "2.4.0" }, { onEvent }); // (2)
}
```

<!-- annotations -->
1. The runner awaits the handler, so each row is written before the next round starts. A slow store slows the run.
2. The thread id is yours: a ticket, an order or a conversation. Each run and each resume gets a new run id, and the thread ties them together.

### Resume the thread from its latest checkpoint

Any process that opens the same table can continue the thread. Give the resumed runner the same handler, so the new checkpoints land in the same thread.

<!-- include: examples/docs/how-to/workflows/hw2/save-checkpoints.ts#L92-L102 -->
```ts
// Step 3: later, in any process, resume the thread from its latest checkpoint.
export async function resumeRelease(saver: SqliteCheckpointSaver, threadId: string) {
  const checkpoint = await saver.latest(threadId);
  if (checkpoint === undefined) throw new Error(`No checkpoint saved for ${threadId}.`);
  const app = createOmega({ tools: release.tools }); // (1)
  const runner = new AgentWorkflowRunner({
    runtime: app.runtime,
    onEvent: saveCheckpoints(saver, threadId) // (2)
  });
  return runner.resume(release.workflow, { input: { version: "2.4.0" } }, { checkpoint });
}
```

<!-- annotations -->
1. `app.runWorkflow` registers a workflow's tools for you, and a bare runner does not: give its runtime the tool steps' tools.
2. `AgentWorkflowRunnerOptions.onEvent` takes the same handler as `runWorkflow`.
<!-- /steps -->

<details><summary>Source</summary>

The checkpoint and its state: `packages/core/src/workflow.ts:456-476`, `packages/core/src/workflow.ts:4714-4735`, `packages/core/src/workflow.ts:4845-4867`. Checkpoints taken and emitted, each awaited before the loop goes on: `packages/core/src/workflow.ts:1720-1736`, `packages/core/src/workflow.ts:1938-1951`. The runner's options: `packages/core/src/workflow.ts:554-661`. `app.runWorkflow` registers the tools: `packages/core/src/framework.ts:2423-2437`. Omega's SQLite stores open `node:sqlite` too: `packages/core/src/sqlite.ts:2540-2544`.

</details>

## Check that it works

The check runs the release while the CMS is down, prints the thread's rows, then resumes it from a new saver on the same file:

<!-- verified-by: examples/docs/how-to/workflows/hw2/save-checkpoints-check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/workflows/hw2/save-checkpoints-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/workflows/hw2/save-checkpoints-check.ts -->
```text
first run: failed (CMS returned 503)
   1  after_superstep round 0  next collect
   2  after_superstep round 1  next draft
   3  after_superstep round 2  next publish
   4  failed          round 3  next -
resumed from row 4: succeeded
   5  after_superstep round 4  next final
   6  after_superstep round 5  next -
   7  finished        round 5  next -
tools called: collect_changes, draft_notes, publish_notes, publish_notes
```

Rows 1 to 4 are the first run: one per round, then `failed`. The resume started from row 4 and ran only the publish step again: `publish_notes` appears twice, the other tools once.

## Variations

- **A remote database.** Make `put` await your client's insert, as with a PostgreSQL or Redis client. The runner awaits `onEvent`, so the write finishes before the next round.
- **Only the latest checkpoint.** Every checkpoint carries the whole state so far, so rows grow with the run. If you do not read the history, upsert one row per thread instead of inserting.
- **Earlier checkpoints.** `history(threadId)` returns every row. Resuming an earlier one starts a separate run from that point: see [Fork a run from a checkpoint](fork-a-run-from-a-checkpoint.md).
- **A run store instead of your own table.** `createWorkflowCheckpointer({ store })` writes each round to a [run store](../../orchestration/workflows-execution.md#run-stores) as it happens, under the `threadId` you pass to `runWorkflow`, and the next run on the thread continues from it: [Keep workflow state on a thread](keep-workflow-state-on-a-thread.md).

## If something goes wrong

- **The run fails with your store's error.** A handler that throws on a checkpoint ends the run with `status: "failed"` and the handler's error, before the next round starts. Fix the store, then resume from the last row that was saved.
- **`Unknown tool: publish_notes`.** The resumed runner's runtime lacks the tool step's tool. Pass the workflow's `tools` to `createOmega`.
- **`Checkpoint <id> references unknown workflow node: <node>`.** The checkpoint belongs to another version of the graph. Resume it with the graph it was taken from.

See also [Workflows and durable runs](../../help/troubleshooting/workflows-and-durable-runs.md).

> [!WARNING]
> **Limits.**
> - A step that was running when the process died runs again on resume, and so do the other steps of its round: make their side effects idempotent ([how](make-side-effects-idempotent.md)).
> - The runner only calls your handler. Choosing, pruning and encrypting the rows is up to your store, and a checkpoint holds inputs and outputs as plain text.

<details><summary>Source</summary>

A throwing handler fails the run: `packages/core/src/workflow.ts:3329-3338`, `packages/core/src/workflow.ts:2029-2067`. A missing tool: `packages/core/src/tools.ts:584-590`, `packages/core/src/workflow.ts:2756-2759`. A checkpoint from another graph: `packages/core/src/workflow-graph-fingerprint.ts:57-74`. What a failed checkpoint re-runs: `packages/core/src/workflow.ts:1089-1106`, `packages/core/src/workflow.ts:4512-4523`.

</details>

## Related

<!-- cards -->
- [Keep workflow state on a thread](keep-workflow-state-on-a-thread.md): the built-in checkpointer over a run store.
- [Workflows](../../orchestration/workflows-execution.md#checkpoints-retry-and-resume): checkpoint phases, resume and forks.
- [Workflow options](../../orchestration/workflows-options.md#agentworkflowrunneroptions): `onEvent`, `maxSupersteps` and the other runner options.
- [Resume after a crash](resume-after-a-crash.md): write checkpoints to a file and select a recorded checkpoint.
- [Cookbook 39](../../../../examples/cookbook/39-crash-safe-workflow/README.md): a checkpoint written each round, a killed process, and a resume that does not charge twice.
<!-- /cards -->
