# Pause for human approval
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/workflows/hw1/approval/release.test.ts evidence=ci-replay applies-to=sdk,cli -->

Pause a workflow at an approval step, then decide it from a terminal.

## When to use

- **A draft must be signed off** before it ships ([steps](#steps)).
- **The approver answers hours later,** from a terminal ([Approve or reject from a terminal](#approve-or-reject-from-a-terminal)).
- **You need to record who approved** each run ([Act on the decision](#act-on-the-decision)).

## When not to use

- **A person approves single tool calls** while the agent runs ([Require approval](../tools/require-approval.md)).
- **You wait for a customer's answer, not an approval** ([Wait for a reply](wait-for-a-reply.md)).

## Before you start

- A built checkout: [Installation](../../get-started/installation.md).
- Read [Humans in the loop](../../orchestration/workflows-execution.md#humans-in-the-loop-approval-and-wait).
- For a real model, `OPENAI_API_KEY`; the steps and the check run without one.
- One store key for every process: keep one home (`~/.omega/store.key`), or export `OMEGA_STORE_KEY` once for the shell.

## Steps

<!-- steps -->
### Define the agent that drafts

<!-- include: examples/docs/how-to/workflows/hw1/approval/release.ts#L4-L25 -->
```ts
import { appendFile } from "node:fs/promises";
import {
  FileWorkflowRunStore,
  agent,
  agentStep,
  approvalStep,
  createOmega,
  createProviderFromModel,
  decisionStep,
  defineWorkflow,
  inputStep,
  outputStep,
  workflowEdge
} from "@omega/core";

// Step 1: the agent that drafts the notes.
export const writer = agent({
  name: "Release writer",
  instructions: "Write release notes: the version as a heading, then one bullet per change.",
  model: "openai:gpt-4o-mini",
  tools: [] // (1)
});
```

<!-- annotations -->
1. `tools: []` offers the writer no tools. With no `tools` key, an agent gets every tool the runtime holds.

### Define the workflow

The approval step sits between the draft and two outcomes, both leading to `final`.

<!-- include: examples/docs/how-to/workflows/hw1/approval/release.ts#L27-L58 -->
```ts
// Step 2: the workflow: a draft, an approval step, and a branch on the decision.
export const release = defineWorkflow({
  name: "Release",
  outputNodeId: "final",
  steps: [
    inputStep(),
    agentStep("draft", writer, { input: "Version {{input.version}}. Changes: {{input.changes}}" }),
    approvalStep("approval", {
      approvalId: "release-approval", // (1)
      reason: "Read the notes, then approve or reject the release.",
      inputFrom: "nodes.draft.content" // (2)
    }),
    decisionStep("publish", {
      input: { action: "publish", version: "{{input.version}}", notes: "{{nodes.draft.content}}" }
    }),
    decisionStep("hold", {
      input: { action: "hold", version: "{{input.version}}", because: "{{nodes.approval.reason}}" }
    }),
    outputStep("final")
  ],
  edges: [
    workflowEdge("input", "draft"),
    workflowEdge("draft", "approval"),
    workflowEdge("approval", "publish", {
      kind: "branch",
      condition: { path: "output.approved", equals: true } // (3)
    }),
    workflowEdge("approval", "hold", { kind: "fallback" }),
    workflowEdge("publish", "final"),
    workflowEdge("hold", "final")
  ]
});
```

<!-- annotations -->
1. The decision's key. Without `approvalId`, the step id is the key.
2. What the approver reviews: the draft, recorded on the waiting run.
3. A rejected required approval with no conditional edge out fails the run (`Approval <approvalId> was rejected: <reason>`); here, rejection routes to `hold`.

<details><summary>Source</summary>

An explicit `tools: []` is kept on the spec (`packages/core/src/framework.ts:3274-3275`), and the workflow runs such an agent with a strict tool allowlist (`packages/core/src/workflow.ts:2650-2658`). The approval step waits when no decision is supplied and otherwise records `{ approved, reason }` (`packages/core/src/workflow.ts:3987-4050`). Fallback edges: `packages/core/src/workflow-scheduling.ts:106-112`.

</details>

### Start the run and save it

<!-- include: examples/docs/how-to/workflows/hw1/approval/release.ts#L62-L68 -->
```ts
// Step 3: start a release. The draft runs, the approval step stops the run, and the store keeps it.
export async function startRelease(input: Release, storePath = ".omega/workflow-runs.json") {
  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const run = await app.runWorkflow(release, input); // (1)
  const store = new FileWorkflowRunStore(storePath); // (2)
  return store.save({ workflow: release.workflow, input: { input }, run });
}
```

<!-- annotations -->
1. `runWorkflow` returns as soon as the approval step waits: `status` is `"waiting"`, and the last checkpoint is the one to resume from.
2. `.omega/workflow-runs.json` is where every `omega workflow` command looks by default. Each save takes a cross-process lock, so your service and the CLI can share the file.

<details><summary>Source</summary>

A waiting run returns with `status: "waiting"` and a `waiting` checkpoint (`packages/core/src/workflow.ts:1732-1796`). The file store locks each save and re-reads the file on every read (`packages/core/src/workflow-runs.ts:608-860`).

</details>

### Approve or reject from a terminal

The approver runs the built CLI in the same directory. `approvals` lists what is waiting, `get` shows the draft in its `Output:` line, and `approve` records the decision:

<!-- verified-by: examples/docs/how-to/workflows/hw1/approval/release.test.ts -->
```bash
node packages/cli/dist/index.js workflow approvals
node packages/cli/dist/index.js workflow get <runId>
node packages/cli/dist/index.js workflow approve <runId> --reason "Notes match the changes."
node packages/cli/dist/index.js workflow approve <runId> --reject --reason "Needs a migration note."
```

`approve` resumes the run from its waiting checkpoint in the CLI's own process, then saves the result over the same record. The draft comes from the checkpoint, so no model is called. With one pending approval, `--approval <id>` is optional. A rejection needs a reason.

<details><summary>Source</summary>

The queue: `packages/core/src/workflow-runs.ts:968-987`. `approve` loads the record, resumes from the approval's checkpoint with the decision in `metadata.workflowApprovals`, and saves it in place (`packages/cli/src/cli-main.ts:5039-5197`). Inferring the approval id: `packages/cli/src/cli-main.ts:9452-9455`. The default store path: `packages/cli/src/workflow-run-store-path.ts:14`.

</details>

### Act on the decision

<!-- include: examples/docs/how-to/workflows/hw1/approval/release.ts#L70-L78 -->
```ts
// Step 5: act on the finished run. Only a release that took the publish branch is published.
export async function publishIfApproved(runId: string, storePath = ".omega/workflow-runs.json",
  changelog = "CHANGELOG.md") {
  const record = await new FileWorkflowRunStore(storePath).get(runId);
  const output = record?.run.output as { action?: string; notes?: string } | undefined;
  if (record?.status !== "succeeded" || output?.action !== "publish") return false; // (1)
  await appendFile(changelog, `${output.notes}\n\n`);
  return true;
}
```

<!-- annotations -->
1. Here a rejected release ends `succeeded` because the graph routes it to `hold`. Studio shows a run failed by a rejected required approval as **Rejected**, with who rejected it and why.
<!-- /steps -->

## Check that it works

This script starts two releases on recorded replies, then decides them with the CLI in a separate process. Run ids are replaced by the release:

<!-- verified-by: examples/docs/how-to/workflows/hw1/approval/check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/workflows/hw1/approval/check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/workflows/hw1/approval/check.ts -->
```text
$ omega workflow approvals
Workflow approval queue: .omega/workflow-runs.json
Approvals: 2

- <2.4.0> approval=release-approval workflow=release node=approval checkpoint=<workflow_checkpoint>
  Read the notes, then approve or reject the release.
- <2.5.0> approval=release-approval workflow=release node=approval checkpoint=<workflow_checkpoint>
  Read the notes, then approve or reject the release.

$ omega workflow get <2.4.0>
Status: waiting
Output: {"waiting":{"kind":"approval","nodeId":"approval","reason":"Read the notes, then approve or reject the release.","approvalId":"release-approval","input":"# 2.4.0\n- Faster cold start\n- Fixes the login redirect loop"}}

$ omega workflow approve <2.4.0> --reason "Notes match the changes."
Status: succeeded
Output: {"action":"publish","version":"2.4.0","notes":"# 2.4.0\n- Faster cold start\n- Fixes the login redirect loop"}

$ omega workflow approve <2.5.0> --reject --reason "Dropping Node 20 needs a migration note."
Status: succeeded
Output: {"action":"hold","version":"2.5.0","because":"Dropping Node 20 needs a migration note."}

2.4.0: published=true
2.5.0: published=false
CHANGELOG.md:
# 2.4.0
- Faster cold start
- Fixes the login redirect loop
```

The approved release took the `publish` branch and the rejected one took `hold`. Only 2.4.0 reached the changelog.

To keep the store, [try it on a store you keep](../../reference/cli/workflow.md#try-it-on-a-store-you-keep).

## Edit the input or send an instruction

| Decision from your code | What happens |
| --- | --- |
| `{ approved: true, arguments: { ... } }` | Approves with the edited input, checked against the step's `inputSchema`. A later step reads it as `{{nodes.approval.input}}`. |
| `{ approved: false, response: "Add a migration note." }` | Declines and hands the instruction to the workflow. The declined branch reads it as `{{nodes.approval.response}}`. |
| Anything else | [The rules](../../orchestration/workflows-options.md#inputschema-and-alloweddecisions) cover `allowedDecisions` and refusals. |

## Variations

- **Approve from your own code.** A web page or chat command can decide: read the queue with `workflowApprovalQueue`, resume, and save with `continueWorkflowRunRecord`. [Run stores](../../orchestration/workflows-execution.md#run-stores) shows the code.
- **Ask before one tool call.** To pause a single agent run rather than a whole workflow, use an approval handler: [Require approval](../tools/require-approval.md).
- **Wait for data, not a decision.** A wait step pauses for a value from your code: [Wait for a reply](wait-for-a-reply.md).

## Limits

> [!WARNING]
> **Limits.**
> - A waiting run waits for a decision. An approval step past its `expiresAfterMs` takes its `onExpire` decision when `omega workflow expire`, `app.expireDueWorkflowRuns(store)` or a resume runs ([`expired` in `list`](../../reference/cli/workflow.md#expired-waits)). No reminder or cancel command exists. [Known issue](../../help/known-issues.md#no-process-wakes-an-expired-wait-or-approval-on-its-own).
> - `approve` records approve or reject, a reason and who decided: your OS user or `OMEGA_APPROVER`, checked locally against a step's `approvers` ([details](../../orchestration/workflows-options.md#who-may-approve)). Serve checks it too ([Approvals](../../deploy/approvals.md#who-may-decide)). `approve` does not [edit the draft](#edit-the-input-or-send-an-instruction).
> - `omega workflow approve` claims the run before resuming, refusing concurrent decisions. If interrupted after claiming, `omega workflow approvals` shows the claim and `--release-claim` clears it.
> - The CLI resumes the run in its own runtime: the keyless `echo` provider unless `--provider` names another, and none of your tool code. When a step after the gate calls your tools or a vendor model, approve from code instead.

<details><summary>Source</summary>

`omega workflow approve` builds a runtime with one provider (`packages/cli/src/cli-main.ts:5105-5115`), defaulting to `echo` (`packages/cli/src/cli-main.ts:7718-7727`), and records the decision in the continuation (`packages/cli/src/cli-main.ts:5154-5169`). The step reports the decision, including its reason and metadata when supplied, and keeps the reviewed input for plain decisions (`packages/core/src/workflow.ts:4018-4047`) or returns the edited input for an accepted edit (`packages/core/src/workflow.ts:5384-5411`).

</details>

## If something goes wrong

- `Workflow approval not found: <runId> approval=<id>`: the run was already decided, or the id is wrong. Run `omega workflow approvals` to see what is pending. More in [Workflows and durable runs](../../help/troubleshooting/workflows-and-durable-runs.md).
- `Approval id required for <runId>`: the run has no pending approval to infer, or has several. Pass `--approval <id>` from the queue.
- `Workflow run <runId> is already being resumed by another caller. Claimed <claim id> by omega-cli-approval at <time>.`: another `approve` or `resume` holds the run. If none is running, re-run your `approve` with `--release-claim`.

## Related

<!-- cards -->
- [Workflows](../../orchestration/workflows-execution.md#humans-in-the-loop-approval-and-wait): approval and wait steps, and every `omega workflow` command.
- [Cookbook 35](../../../../examples/cookbook/35-human-approved-release-workflow/README.md): the same release gate, with a JSON graph run entirely from the CLI.
- [Inspect a workflow run](inspect-a-workflow-run.md): read the decided run's steps and lineage.
- [Workflow step options](../../orchestration/workflows-options.md#omegaapprovalworkflowstepoptions): every option of `approvalStep`.
<!-- /cards -->
