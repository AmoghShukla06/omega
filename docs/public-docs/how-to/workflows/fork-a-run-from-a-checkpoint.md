# Fork a run from a checkpoint
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/workflows/hw1/fork/reply.test.ts evidence=ci-replay applies-to=sdk -->

Start a second run from an earlier checkpoint of a finished workflow run, with a changed input, without repeating the steps before that point.

## When to use

- **Try a different input from step 3** without redoing steps 1 and 2 ([steps](#steps)).
- **Compare two paths** from the same point, keeping the original run ([Resume it as a new run](#resume-it-as-a-new-run)).
- **Debug a run** by replaying from immediately before it went wrong ([Find the checkpoint to fork from](#find-the-checkpoint-to-fork-from)).

## When not to use

- **The run crashed and should continue** ([Resume after a crash](resume-after-a-crash.md)).
- **You compare prompts over a dataset** ([Run an experiment](../production/run-an-experiment.md)).

## Before you start

- A built checkout: [Installation](../../get-started/installation.md).
- Read [Checkpoints, retry and resume](../../orchestration/workflows-execution.md#checkpoints-retry-and-resume) first.
- For a real model, `OPENAI_API_KEY`. The steps and the check below run without one.

## Steps

<!-- steps -->
### Define the workflow

`services.ts` stands in for your order system.

<!-- include: examples/docs/how-to/workflows/hw1/fork/reply.ts#L4-L49 -->
```ts
import {
  AgentWorkflowRunner,
  agent,
  agentStep,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowRunCheckpoint,
  workflowRunEvidence,
  type WorkflowRunRecord,
  type WorkflowRunStore
} from "@omega/core";
import { orders } from "./services.ts";

// Step 1: the workflow: look the order up, then draft a reply in the tone the input asks for.
export const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order's status.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => orders.status(orderId)
});

export const writer = agent({
  name: "Reply writer",
  instructions: "Write a one-sentence reply to the customer, in the tone you are given.",
  model: "openai:gpt-4o-mini",
  tools: []
});

export const reply = defineWorkflow({
  name: "Ticket reply",
  steps: [
    inputStep(),
    toolStep("lookup", lookupOrder, { arguments: { orderId: "{{input.orderId}}" } }),
    agentStep("draft", writer, {
      input: "Tone: {{input.tone}}. Order {{input.orderId}} is {{nodes.lookup.content.status}}."
    }),
    outputStep("final", { inputFrom: "nodes.draft.content" })
  ]
});

export type Ticket = { orderId: string; tone: string };
```

### Run it and keep the run

<!-- include: examples/docs/how-to/workflows/hw1/fork/reply.ts#L51-L63 -->
```ts
// Step 2: run it, and keep the run in a store.
export function replyRunner() {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    tools: [lookupOrder]
  });
  return new AgentWorkflowRunner({ runtime: app.runtime, agents: [writer.spec] });
}

export async function answer(ticket: Ticket, store: WorkflowRunStore) {
  const run = await replyRunner().run(reply.workflow, { input: ticket });
  return store.save({ workflow: reply.workflow, input: { input: ticket }, run });
}
```

A run store keeps the whole run: its input, every step and every checkpoint with its state.

### Find the checkpoint to fork from

A checkpoint is taken after every [superstep](../../reference/glossary.md#superstep). This picks the one whose next step is the one you want to run again:

<!-- include: examples/docs/how-to/workflows/hw1/fork/reply.ts#L65-L71 -->
```ts
// Step 3: find the checkpoint taken just before a step.
export function checkpointBefore(record: WorkflowRunRecord, stepId: string) {
  const { checkpoints } = workflowRunEvidence(record); // (1)
  const before = checkpoints.find((checkpoint) => checkpoint.nextNodeIds.includes(stepId));
  if (before === undefined) throw new Error(`No checkpoint of ${record.id} runs ${stepId} next`);
  return workflowRunCheckpoint(record, before.id); // (2)
}
```

<!-- annotations -->
1. `workflowRunEvidence` lists each checkpoint's phase, superstep, finished steps and next steps, without its state.
2. `workflowRunCheckpoint` returns the whole checkpoint. An explicit id resolves on a run that succeeded; `"latest"` refuses one.

### Resume it as a new run

<!-- include: examples/docs/how-to/workflows/hw1/fork/reply.ts#L73-L81 -->
```ts
// Step 4: resume that checkpoint with a changed input, and keep the fork as its own run.
export async function fork(record: WorkflowRunRecord, stepId: string, change: Partial<Ticket>,
  store: WorkflowRunStore) {
  const checkpoint = checkpointBefore(record, stepId);
  const input = { input: { ...(record.input.input as Ticket), ...change } }; // (1)
  const run = await replyRunner().resume(record.workflow, input, { checkpoint }); // (2)
  const metadata = { forkOf: record.id, forkedAt: checkpoint.id }; // (3)
  return store.save({ workflow: record.workflow, input, run, metadata });
}
```

<!-- annotations -->
1. Steps after the checkpoint read the new input. Outputs from before it are restored as recorded, computed from the old input.
2. `AgentWorkflowRunner.resume` returns a new run with its own id. `lookup` finished before the checkpoint, so it does not run again.
3. The fork is saved as its own record, and the original keeps its output. The metadata keys are yours to choose.
<!-- /steps -->

<details><summary>Source</summary>

The evidence view of checkpoints and resolving one by id: `packages/core/src/workflow-runs.ts:1048-1090`, `packages/core/src/workflow-runs.ts:883-918`, `packages/core/src/workflow-runs.ts:1199-1211`. A resume takes its input from the call and its step outputs from the checkpoint: `packages/core/src/workflow.ts:1048-1050`, `packages/core/src/workflow.ts:4525-4535`. Templates read the current input: `packages/core/src/workflow.ts:4845-4850`, `packages/core/src/workflow.ts:4869-4877`.

</details>

## Check that it works

This script answers a ticket in a formal tone, then forks that run from the checkpoint before `draft` with a friendly tone. Both drafts come from recorded model replies:

<!-- verified-by: examples/docs/how-to/workflows/hw1/fork/check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/workflows/hw1/fork/check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/workflows/hw1/fork/check.ts -->
```text
checkpoints of the original run:
  after_superstep 0, next [lookup]
  after_superstep 1, next [draft]  <- forked here
  after_superstep 2, next [final]
  after_superstep 3, next []
  finished 3, next []
original: Dear customer, order A-1042 is delayed until 4 October; we apologise for the wait.
fork:     Hi! Your order A-1042 is running late and should reach you on 4 October.
order lookups: 1

$ omega workflow list
Workflow run store: .omega/workflow-runs.json
Runs: 2

- <original> succeeded workflow=ticket-reply steps=4 checkpoints=5 events=0
- <fork> succeeded workflow=ticket-reply steps=4 checkpoints=4 events=0
```

The order was looked up once. The fork has fewer checkpoints because it starts from the one it resumed, and the original run still holds its formal reply.

## Variations

- **Change a later step instead of the input.** Register a new version of the agent under the old agent's id, or resume into a new version of the workflow that keeps the step and edge ids the checkpoint names. `resume` checks those ids, not what the steps do.
- **Fork a waiting run.** Resume its `waiting` checkpoint twice with different decisions: [Checkpoints, retry and resume](../../orchestration/workflows-execution.md#checkpoints-retry-and-resume) shows it.
- **Replay in place from the CLI.** `omega workflow resume <runId> --checkpoint <id>` rewinds the stored run instead of forking it: the record keeps its id, its result is replaced, and the rewind is added to its [lineage](inspect-a-workflow-run.md). The CLI refuses a run whose steps name a tool it lacks, such as `lookup_order` from your code, even when that step finished before the checkpoint: `Tool lookup_order is not available to the CLI`. Declare the tool in an `omega.capabilities.json` next to the `--spec` file to give the CLI a stub of it. `lookup` finished before the checkpoint, so the stub does not run.

<details><summary>Source</summary>

`resume` checks the ids a checkpoint names: `packages/core/src/workflow.ts:4462-4475`. The CLI's resume saves over the same record with `continueWorkflowRunRecord`: `packages/cli/src/cli-main.ts:5215-5341`, `packages/core/src/workflow-run-lineage.ts:123-177`. It refuses a tool its registry lacks before it runs anything: `packages/cli/src/cli-main.ts:5256`, `packages/cli/src/workflow-resume-claim.ts:216-245`. A declared tool is a stub: `packages/core/src/project-capabilities.ts:7-23`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Every step after the checkpoint runs again in the fork, side effects included. Fork from a point after any charge or message you must not repeat.
> - No call edits a finished step's recorded output. `resume` reads those outputs from the checkpoint's `state.nodes`, so an edited copy changes what later steps see, but the fork's step records keep the original output.
> - A fork is linked to its original only by the metadata you save with it. Continuation lineage covers runs continued in place, not forks.

<details><summary>Source</summary>

A resume restores step outputs from `state.nodes` and step records from `state.steps`: `packages/core/src/workflow.ts:4525-4535`, `packages/core/src/workflow.ts:4584-4647`.

</details>

## If something goes wrong

- `Workflow run <id> already succeeded; there is nothing to resume.`: `"latest"` was given for a finished run. Pass the checkpoint's id.
- `Checkpoint <id> references unknown workflow node: <nodeId>`: the workflow you resume into has lost a step the checkpoint names.
- A waiting run's approval left the queue after a fork: your fork's metadata uses the keys `resumedFromRunId` and `resumedFromCheckpointId`, which the approval queue reads as an answer. Use other keys. More in [Workflows and durable runs](../../help/troubleshooting/workflows-and-durable-runs.md).

<details><summary>Source</summary>

`"latest"` on a succeeded run: `packages/core/src/workflow-runs.ts:895-898`. The queue drops a request whose checkpoint another record names: `packages/core/src/workflow-runs.ts:968-987`.

</details>

## Related

<!-- cards -->
- [Inspect a workflow run](inspect-a-workflow-run.md): list stored runs and read their checkpoints.
- [Resume after a crash](resume-after-a-crash.md): resume from the last checkpoint instead of an earlier one.
- [Workflow run options](../../orchestration/workflows-options.md#agentworkflowresumeoptions): every field of `AgentWorkflowResumeOptions`.
- [Workflow execution](../../concepts/workflow-execution.md): supersteps and when checkpoints are taken.
<!-- /cards -->
