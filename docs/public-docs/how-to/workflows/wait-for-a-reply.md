# Wait for a reply
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/workflows/hw2/wait-for-a-reply.ts evidence=ci-replay applies-to=sdk -->

Pause a workflow for minutes or days awaiting a customer's answer, then resume where it stopped in whichever process receives the reply.

## When to use

- **A workflow needs a customer's answer** to go on ([steps](#steps)).
- **The answer may take days** ([Run to the wait step and save the run](#run-to-the-wait-and-save-the-run)).
- **Whichever process gets the answer resumes the run** ([Resume the run when the answer arrives](#resume-the-run-when-the-answer-arrives)).

## When not to use

- **The person approves or rejects, not answers** ([Pause for human approval](pause-for-human-approval.md)).
- **The user is in a live chat** ([Continue a conversation](../agents/continue-a-conversation.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root. The check below needs no API key: it replays recorded model replies.
- Read [Humans in the loop: approval and wait](../../orchestration/workflows-execution.md#humans-in-the-loop-approval-and-wait) and [Run stores](../../orchestration/workflows-execution.md#run-stores) on the Workflows page.

## Steps

<!-- steps -->
### Put a wait step where the answer is needed

One agent writes the question, the wait step parks the run, and a second agent resolves the ticket once the answer is in.

<!-- include: examples/docs/how-to/workflows/hw2/wait-for-a-reply.ts#L4-L59 -->
```ts
import {
  AgentWorkflowRunner,
  FileWorkflowRunStore,
  agentStep,
  claimWaitingWorkflowRun,
  continueWorkflowRunRecord,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep,
  releaseWorkflowRunClaim,
  saveClaimedWorkflowRun,
  waitStep,
  workflowRunCheckpoint,
  workflowRunCheckpointsThrough
} from "@omega/core";

// Step 1: ask, wait for the reply, then resolve.
const asker = {
  id: "asker",
  name: "Asker",
  instructions: "Write one short question that asks the customer for the detail you need.",
  model: "openai:gpt-4o-mini",
  tools: []
};
const resolver = {
  id: "resolver",
  name: "Resolver",
  instructions: "Tell the customer what happens next, in two sentences.",
  model: "openai:gpt-4o-mini",
  tools: []
};

export const support = defineWorkflow({
  id: "support-reply",
  name: "Ask the customer, then resolve",
  outputNodeId: "final",
  steps: [
    inputStep(),
    agentStep("ask", asker, { inputFrom: "input.text", inline: true }), // (1)
    waitStep("reply", {
      resumeKey: "customer-reply", // (2)
      reason: "Waiting for the customer to answer.",
      inputFrom: "nodes.ask.content"
    }),
    agentStep("resolve", resolver, {
      inline: true,
      input: "Ticket: {{input.text}}\nWe asked: {{nodes.ask.content}}\n" +
        "The customer replied: {{nodes.reply.value}}" // (3)
    }),
    outputStep("final", {
      input: { question: "{{nodes.ask.content}}", resolution: "{{nodes.resolve.content}}" }
    })
  ]
});
```

<!-- annotations -->
1. `inline: true` stores the whole agent spec in the step, so the saved graph can run in a process that did not define the agents.
2. The answer is looked up under this key. Without `resumeKey`, the step id is the key.
3. After the resume, `nodes.reply.value` is whatever the reply handler passed in.

### Run to the wait, and save the run

`runWorkflow` returns as soon as the run reaches the wait step, with `status: "waiting"`. It saves nothing, so save the record yourself.

<!-- include: examples/docs/how-to/workflows/hw2/wait-for-a-reply.ts#L61-L69 -->
```ts
// Step 2: run until the wait step, then save the waiting run.
export async function startTicket(storePath: string, ticket: { id: string; text: string }) {
  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const run = await app.runWorkflow(support, ticket);
  const store = new FileWorkflowRunStore(storePath); // (1)
  const record = await store.save({ workflow: support.workflow, input: { input: ticket }, run });
  const { waiting } = run.output as { waiting: { input: string } }; // (2)
  return { runId: record.id, status: record.status, question: waiting.input };
}
```

<!-- annotations -->
1. One JSON file. Any process that opens the same path sees the record.
2. A waiting run's output says which step waits, under which key and why. `input` is the step's input: here the question to send.

Send the question by email or chat, with the run id where the reply will find it, for example in the reply-to address.

### Resume the run when the answer arrives

The reply handler claims the record, resumes it with the answer in `metadata.workflowResumes`, and saves the result under the claim.

<!-- include: examples/docs/how-to/workflows/hw2/wait-for-a-reply.ts#L71-L100 -->
```ts
// Step 3: when the reply arrives, claim the stored run, then resume it with the reply.
export async function deliverReply(storePath: string, runId: string, reply: string) {
  const store = new FileWorkflowRunStore(storePath);
  const { claimId, record } = await claimWaitingWorkflowRun(store, runId, { source: "customer-email" }); // (1)
  try {
    const checkpoint = workflowRunCheckpoint(record, "latest"); // (2)
    const input = {
      ...record.input,
      metadata: { ...record.input.metadata, workflowResumes: { "customer-reply": reply } }
    };
    const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
    const runner = new AgentWorkflowRunner({ runtime: app.runtime });
    const run = await runner.resume(record.workflow, input, {
      checkpoint,
      previousCheckpoints: workflowRunCheckpointsThrough(record, checkpoint)
    });
    const continued = continueWorkflowRunRecord({ // (3)
      record,
      workflow: record.workflow,
      input,
      run,
      checkpointId: checkpoint.id,
      source: "customer-email"
    });
    return await saveClaimedWorkflowRun(store, continued, claimId);
  } catch (error) {
    await releaseWorkflowRunClaim(store, runId, claimId); // (4)
    throw error;
  }
}
```

<!-- annotations -->
1. The claim is one atomic save, so a second delivery is refused here, before any model call.
2. `"latest"` is the newest checkpoint that still has steps to run: the waiting one.
3. `continueWorkflowRunRecord` keeps the stored run's id and adds a lineage entry, so the save updates the record instead of adding a second one.
4. A failed resume gives the claim back, so the reply can be delivered again.

The resume does not run the asker again, and uses the graph stored with the run.
<!-- /steps -->

<details><summary>Source</summary>

The wait step and its key: `packages/core/src/framework.ts:4296-4305`, `packages/core/src/workflow.ts:3936-3946`, `packages/core/src/workflow.ts:2555-2571`. What a waiting run returns: `packages/core/src/workflow.ts:1826-1840`. `inline`: `packages/core/src/framework.ts:4259-4273`, `packages/core/src/workflow.ts:3166-3174`. The file store: `packages/core/src/workflow-runs.ts:609-636`. `"latest"`: `packages/core/src/workflow-runs.ts:895-913`. Continuing a record: `packages/core/src/workflow-run-lineage.ts:121-177`.

</details>

## Check that it works

The check runs the three steps against recorded replies, delivers the same answer a second time, and reads the store:

<!-- verified-by: examples/docs/how-to/workflows/hw2/wait-for-a-reply-check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/workflows/hw2/wait-for-a-reply-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/workflows/hw2/wait-for-a-reply-check.ts -->
```text
waiting: ask the customer "Could you send me your order number so I can trace the parcel?"
succeeded: Thanks, I have opened a trace with the carrier for order 7731. You will hear from us within one business day.
second delivery: Workflow run <run id> is not waiting.
store: 1 run, continued by customer-email
```

The first run stopped `waiting`. The reply resumed it to `succeeded`, with the ticket, question and answer shown to the resolver. The repeat was refused.

## Variations

- **Many open tickets.** `SqliteWorkflowRunStore.open(path)` has the same `save`, `get` and `list` on `node:sqlite`; swap it in.
- **Find what is still waiting.** `store.list("waiting")` returns every parked run, oldest first; `omega workflow list --status waiting --run-store <path>` lists them from a terminal.
- **Answer from a terminal.** `omega workflow resume <run id> --value "It is order 7731." --run-store <path> --provider chat-completions --provider-id openai:gpt-4o-mini --base-url <url> --model <model>` claims the run and answers its waiting step.
- **Sign-in waits:** `authRequired` ([A2A](../../deploy/a2a-endpoint.md)).
- **A person approves instead of answering.** Use an approval step, which `omega workflow approve` can answer from the CLI: see [Pause for human approval](pause-for-human-approval.md).

<details><summary>Source</summary>

`packages/core/src/sqlite.ts:1858-2006`, `packages/core/src/workflow-runs.ts:247-251`, `packages/cli/src/workflow-run-store-command.ts:44-53`.

</details>

## If something goes wrong

- **The resumed run comes back `waiting` again.** The answer sits under a key that is neither the step's `resumeKey` nor its id, so the step parks again. Use the key from `output.waiting.resumeKey`. See [Workflows and durable runs](../../help/troubleshooting/workflows-and-durable-runs.md).
- **`Workflow node resolve references unknown agent: resolver`.** The graph was saved without `inline: true`, and the resuming runner does not know the agent. Set `inline`, or pass the specs as `new AgentWorkflowRunner({ runtime, agents })`.
- **`Workflow run <id> is already being resumed by another caller.`** Another delivery holds the claim and finishes the run, or a dead one left it (see Limits).
- **`Workflow run <id> has advanced to another checkpoint; reload it before resuming.`** The run moved on to a later wait after you read it. Read it again and answer the step it currently waits on.

> [!WARNING]
> **Limits.**
> - A wait's deadline applies when a sweep or resume runs after it. [Details](../../help/known-issues.md#no-process-wakes-an-expired-wait-or-approval-on-its-own)
> - Recover an abandoned CLI or checkpointer claim with `omega workflow resume <run id> --release-claim`, or follow [Studio claim recovery](../../help/known-issues.md#a-worker-exit-can-strand-a-workflow-approval-claim).
> - A SQLite store keeps the ticket and answer unencrypted. [Details](../../help/known-issues.md#plain-text-run-stores)

<details><summary>Source</summary>

A wrong key parks the step again: `packages/core/src/workflow.ts:3946-3974`. An agent the runner does not know: `packages/core/src/workflow.ts:3175-3181`. A finished run: `packages/core/src/workflow-runs.ts:895-898`. The claim and the claimed save: `packages/core/src/workflow-run-claim.ts:157-261`.

</details>

## Related

<!-- cards -->
- [Workflows](../../orchestration/workflows.md): wait and approval steps, checkpoints, resume and run stores.
- [Workflow options](../../orchestration/workflows-options.md#omegawaitworkflowstepoptions): every option of `waitStep`.
- [Cookbook 38](../../../../examples/cookbook/38-wait-for-customer-reply/README.md): the same flow, with the reply delivered by a second process.
- [Save checkpoints to your own store](save-checkpoints-to-your-own-store.md): keep checkpoints somewhere other than a run store.
<!-- /cards -->
