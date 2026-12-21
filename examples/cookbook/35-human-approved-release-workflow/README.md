# 35 · Human-approved release workflow
<!-- page: type=recipe status=ready evidence=ci backed-by=examples/cookbook/35-human-approved-release-workflow/index.test.mjs applies-to=sdk,cli -->

Demonstrates: [Workflows](../../../docs/public-docs/orchestration/workflows.md) · [Approvals and human in the loop](../../../docs/public-docs/components/approvals-and-hitl.md) · [Pause for human approval](../../../docs/public-docs/how-to/workflows/pause-for-human-approval.md) · [`omega workflow`](../../../docs/public-docs/reference/cli/workflow.md)

A release pipeline stops at an approval gate until a release manager approves or rejects it from a terminal, and only an approved release reaches the changelog. The graph and the agent are JSON files, so your service and the `omega` CLI run the same workflow.

The flow has four parts:

1. An agent drafts the release notes. The workflow stops at the approval gate, and your service saves the waiting run to disk.
2. A release manager, in another terminal, lists what is waiting with `omega workflow approvals` and decides with `omega workflow approve`.
3. The CLI resumes the run in its own process. A branch edge sends an approved release to `publish` and anything else to `hold`.
4. Your service reads the finished run and writes the changelog, but only for a release that reached `publish`.

## When to use

- **A pipeline must stop until a person approves or rejects it.** See [1. The graph: draft, gate, then a branch on the decision](#1-the-graph-draft-gate-then-a-branch-on-the-decision).
- **The person answers from a terminal, in another process.** See [3. The release manager's side: the CLI, in its own process](#3-the-release-managers-side-the-cli-in-its-own-process).
- **Your service and the CLI must run the same workflow.** See [2. Your service starts the release](#2-your-service-starts-the-release).

## When not to use

- **The wait is for an outside event, such as a customer's reply.** Use [38 · Wait for a customer's reply](../38-wait-for-customer-reply/README.md).
- **One tool call needs approval, not a whole pipeline.** Use [13 · Durable approval inbox](../13-durable-approval-inbox/README.md).

## Run it

Run it from your checkout, after `pnpm install && pnpm build` at the repository root ([Installation](../../../docs/public-docs/get-started/installation.md)).

The run store is encrypted at rest, so your service and the release manager's CLI must open it with the same key: give both the same `OMEGA_STORE_KEY` (for example from `openssl rand -base64 32`), or the same Omega home. The recipe's CLI runs with its own `HOME`, so when `OMEGA_STORE_KEY` is not set, the recipe makes one key for its run.

<!-- tabs sync=run -->
<!-- tab: No API key -->
It starts two releases, then approves 2.4.0 and rejects 2.5.0 through the CLI.

<!-- verified-by: examples/cookbook/35-human-approved-release-workflow/index.test.mjs -->
```bash
node examples/cookbook/35-human-approved-release-workflow/index.mjs
```

<!-- output-of: node examples/cookbook/35-human-approved-release-workflow/index.mjs -->
```text
pending: release-approval for 2.4.0
pending: release-approval for 2.5.0
2.4.0 approved -> succeeded, output.action=publish
2.5.0 rejected -> succeeded, output.action=hold
2.4.0: published=true
2.5.0: published=false
pending after: 0
CHANGELOG.md:
Release 2.4.0
- Faster cold start
- Fixes the login redirect loop
```
<!-- tab: Your provider -->
> [!CAUTION]
> This calls the model you name and bills that vendor's account.

Name the model as `<vendor>:<model>` in `OMEGA_LIVE_MODEL` and set that vendor's key variable. The second line runs on Vertex AI (Gemini) with a service-account key file instead. [Run the cookbook on your provider](../../../docs/public-docs/how-to/models/run-the-cookbook-on-your-provider.md) lists every vendor, its key variable and local servers.

Not run by CI:

```text
OPENAI_API_KEY=... OMEGA_LIVE_MODEL=openai:gpt-4o-mini node examples/cookbook/35-human-approved-release-workflow/index.mjs
OMEGA_LIVE_MODEL=vertex:gemini-3.5-flash OMEGA_VERTEX_CREDS=/path/to/key.json node examples/cookbook/35-human-approved-release-workflow/index.mjs
```

The release writer makes one model call per release, two in total. The approval steps never call a model.
<!-- /tabs -->

### From the terminal only

The whole flow also runs from the CLI with its `echo` model, which needs no key. Every command reads and writes the store you pass with `--run-store`; without the flag, they use `.omega/workflow-runs.json` in the current directory.

<!-- verified-by: examples/cookbook/35-human-approved-release-workflow/index.test.mjs -->
```bash
STORE=$(mktemp -d)/workflow-runs.json
node packages/cli/dist/index.js workflow run examples/cookbook/35-human-approved-release-workflow/release.workflow.json \
  --spec examples/cookbook/35-human-approved-release-workflow/release-writer.agent.json \
  --input-json '{"version":"2.4.0","changes":["Faster cold start","Fixes the login redirect loop"]}' \
  --run-store "$STORE"
node packages/cli/dist/index.js workflow approvals --run-store "$STORE"
node packages/cli/dist/index.js workflow approve <runId> --approval release-approval --reason "Ship it." --run-store "$STORE"
node packages/cli/dist/index.js workflow evidence <runId> --run-store "$STORE"
```

`workflow run` prints `Status: waiting` and the run id. Pass `--reject` to `approve` to take the `hold` branch. When the run has exactly one pending approval, you can leave out `--approval`. With `echo`, the "draft" is the prompt echoed back. With `--server <url>`, `omega workflow run` posts the run to an Omega server instead, which is part of the hosted Future AGI product and not in this repository.

<details><summary>Source</summary>

The live model is capped at two calls at `examples/cookbook/35-human-approved-release-workflow/index.mjs:46`. The CLI infers the approval id when a run has exactly one at `packages/cli/src/cli-main.ts:9453-9456`. The server remedy the CLI prints is at `packages/cli/src/omega-server-unreachable.ts:24-26`.

</details>

## How it works

### 1. The graph: draft, gate, then a branch on the decision

<!-- include: examples/cookbook/35-human-approved-release-workflow/release.workflow.json -->
```json
{
  "id": "human-approved-release",
  "name": "Human-approved release",
  "entryNodeIds": ["input"],
  "nodes": [
    { "id": "input", "kind": "input" },
    {
      "id": "draft",
      "kind": "agent",
      "label": "Draft the release notes",
      "config": { "agentId": "release-writer", "input": "Version {{input.version}}. Changes: {{input.changes}}" }
    },
    {
      "id": "approval",
      "kind": "approval",
      "label": "Release manager sign-off",
      "config": {
        "approvalId": "release-approval",
        "reason": "Read the release notes, then approve or reject the release.",
        "inputFrom": "nodes.draft.content"
      }
    },
    {
      "id": "publish",
      "kind": "output",
      "config": {
        "input": { "action": "publish", "version": "{{input.version}}", "notes": "{{nodes.draft.content}}", "approvedBecause": "{{nodes.approval.reason}}" }
      }
    },
    {
      "id": "hold",
      "kind": "output",
      "config": {
        "input": { "action": "hold", "version": "{{input.version}}", "rejectedBecause": "{{nodes.approval.reason}}" }
      }
    }
  ],
  "edges": [
    { "id": "input-draft", "source": "input", "target": "draft" },
    { "id": "draft-approval", "source": "draft", "target": "approval" },
    {
      "id": "approved",
      "source": "approval",
      "target": "publish",
      "kind": "branch",
      "condition": { "path": "output.approved", "equals": true }
    },
    { "id": "otherwise", "source": "approval", "target": "hold", "kind": "fallback" }
  ]
}
```

The approval node does one of two things, depending on whether a decision has been supplied under `metadata.workflowApprovals["release-approval"]`:

- **With no decision**, it reports `waiting`. The run stops with status `waiting` and a `waiting` checkpoint. The node's input, the draft here because of `inputFrom`, is what `omega workflow approvals` shows the reviewer.
- **With a decision**, it succeeds with `{ approved, reason, ... }` and stops nothing. What happens next is up to the edges.

The `approved` edge is a branch, taken only when `output.approved` equals `true`. The `otherwise` edge is a fallback, taken when no other edge matched, so a rejection lands on `hold`.

The graph is JSON rather than `defineWorkflow` because it has two output nodes and no `outputNodeId`. The run's output is then the output of the last step that produced one: `publish`'s or `hold`'s. `defineWorkflow` sets `outputNodeId` to the first output node when you pass none, so a rejected run would report `null`. With the builder, join both branches into one final output node instead, as recipe 36 does.

<details><summary>Source</summary>

`executeApprovalNode` is at `packages/core/src/workflow.ts:3987-4050`, and the run's output is chosen by `finalWorkflowOutput` at `packages/core/src/workflow.ts:3771-3780`. `defineWorkflow` picks the first output node at `packages/core/src/framework.ts:3904` and `packages/core/src/framework.ts:5792-5794`.

</details>

### 2. Your service starts the release

<details><summary>Imports</summary>

<!-- include: examples/cookbook/35-human-approved-release-workflow/index.mjs#L17-L28 -->
```js
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FileWorkflowRunStore, createOmega } from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@omega/core/testing";

// 1. The graph and the agent are JSON files, so the CLI can read them too. The graph has two
//    output nodes and no outputNodeId: the run's output is whichever of them ran last.
export const RELEASE_WORKFLOW = JSON.parse(readFileSync(new URL("./release.workflow.json", import.meta.url), "utf8"));
export const WRITER_SPEC = JSON.parse(readFileSync(new URL("./release-writer.agent.json", import.meta.url), "utf8"));
```

</details>

<!-- include: examples/cookbook/35-human-approved-release-workflow/index.mjs#L51-L57 -->
```js
// 3. Your service starts a release: the draft runs, the approval node stops the run, and the
//    waiting run is saved where `omega workflow` looks by default (.omega/workflow-runs.json).
export async function startRelease({ dir, release, model = createModel(), workflow = RELEASE_WORKFLOW }) {
  const app = createOmega({ providers: [model], agents: [{ ...WRITER_SPEC, model: model.id }] });
  const run = await app.runWorkflow(workflow, release);
  return new FileWorkflowRunStore(storePath(dir)).save({ workflow, input: { input: release }, run });
}
```

The agent spec comes from `release-writer.agent.json`, with its `model` replaced by the model this process runs on. Its `"tools": []` offers the writer no tools. A spec with no `tools` key is offered every registered tool when it is the run's only agent, as the writer is, and on the CLI that includes the built-in `remember` tool.

`runWorkflow` returns as soon as the run is waiting. `FileWorkflowRunStore` saves the whole record: the graph, the input, the steps and the checkpoints, in the file format the CLI reads.

<details><summary>Source</summary>

The CLI's built-in `remember` tool is registered at `packages/cli/src/contract-registries.ts:30-42`. `FileWorkflowRunStore` is at `packages/core/src/workflow-runs.ts:613`.

</details>

### 3. The release manager's side: the CLI, in its own process

<!-- include: examples/cookbook/35-human-approved-release-workflow/index.mjs#L59-L74 -->
```js
// 4. The release manager's side is the omega CLI, run as a separate process in the same directory.
//    The CLI's npm package name is @future-agi/omega; this example runs the checkout build.
const CLI = fileURLToPath(new URL("../../../packages/cli/dist/index.js", import.meta.url));

export function omega(dir, args) {
  const env = { ...process.env, HOME: dir, OMEGA_NO_UPDATE_CHECK: "1" };
  delete env.OMEGA_LIVE_VERTEX;
  const result = spawnSync(process.execPath, [CLI, ...args, "--json"], { cwd: dir, env, encoding: "utf8" });
  return { status: result.status, json: result.stdout.trim() ? JSON.parse(result.stdout) : null, stderr: result.stderr };
}

export const pendingApprovals = (dir) => omega(dir, ["workflow", "approvals"]).json.approvals;

export function decide(dir, runId, { approve, reason }) {
  return omega(dir, ["workflow", "approve", runId, "--approval", "release-approval", ...(approve ? [] : ["--reject"]), "--reason", reason]);
}
```

`omega workflow approvals` derives the queue from the store: one entry for each approval node that a waiting run is stopped at. `omega workflow approve` then:

1. loads the record and finds the approval's `waiting` checkpoint;
2. resumes the run from that checkpoint, with `workflowApprovals: { "release-approval": { approved, reason } }` added to the input metadata;
3. saves the result over the same record, with a lineage entry and the decision in its metadata.

The draft is restored from the checkpoint rather than run again, so approving makes no model call. `omega workflow evidence <runId>` prints the full trail: the approval node appears as `waiting` in superstep 2 and as decided in superstep 3.

The recipe points `HOME` at the working directory, so the CLI never touches your real home directory. `OMEGA_NO_UPDATE_CHECK=1` turns off the CLI's background update check.

<details><summary>Source</summary>

`workflowApprovalQueue` is at `packages/core/src/workflow-runs.ts:972`. `omega workflow approve` is at `packages/cli/src/cli-main.ts:5040`, builds the decision at `packages/cli/src/cli-main.ts:5109-5140`, and resumes and saves at `packages/cli/src/cli-main.ts:5103-5143`. The update-check switch is read at `packages/cli/src/update/update-command.ts:711`.

</details>

### 4. Act on the outcome

<!-- include: examples/cookbook/35-human-approved-release-workflow/index.mjs#L76-L86 -->
```js
// 5. Back in your service: act on the finished run. The graph's branch edge already decided;
//    only a run that ended on the publish node writes the changelog.
export async function publishIfApproved({ dir, runId }) {
  const record = await new FileWorkflowRunStore(storePath(dir)).get(runId);
  const output = record?.run.output;
  if (record?.status !== "succeeded" || output?.action !== "publish") {
    return { published: false, status: record?.status ?? "missing", action: output?.action ?? null };
  }
  appendFileSync(join(dir, "CHANGELOG.md"), `${output.notes}\n\n`);
  return { published: true, status: record.status, action: output.action };
}
```

The side effect lives in your service, not in the graph. The CLI runs the rest of the graph inside its own process, which has the CLI's tools and none of yours, so a `publish` tool node after the gate would fail there. So the graph decides, and the code that owns the side effect acts on the decision.

## What the test proves

[`index.test.mjs`](index.test.mjs) asserts that:

- starting a release calls the model once with the writer's instructions, and the CLI's approval queue, read from another process, holds exactly that approval with the draft as its input;
- approving through the CLI ends the run `succeeded` with `action: "publish"` and the approver's reason, adds one continuation, and makes no model call;
- after that the queue is empty, a second `approve` exits 1, and only then does `publishIfApproved` write the changelog;
- rejecting ends the run `succeeded` with `action: "hold"`, `publish` never runs, and no changelog is written;
- the same graph with the branch edge replaced by a plain edge fails a rejected release at the approval with `Approval release-approval was rejected: Not ready.`, and neither `publish` nor `hold` runs;
- that failed approval step's metadata is `{ failure: "approval_rejected", approvalId: "release-approval", refusal: { kind: "policy" } }`, the core policy refusal;
- the terminal-only path works: `workflow run` waits, `approvals` lists it, and `approve` without `--approval` publishes.

## Limits

> [!WARNING]
> **Limits.**
> - Without a conditional edge out of the approval node, a rejected required approval fails the run with `Approval <approvalId> was rejected: <reason>`, and no later step runs. The branch edge on `output.approved` is what sends a rejection to `hold`.
> - With that branch edge, a rejected run is `succeeded`, because the run did what the graph says. Check the output or the steps, not the status, to tell a hold from a publish.
> - An approval node with `"required": false` and no decision does not wait: it records `approved: true`.
> - A decision is approve or reject with a free-text reason. It cannot edit the draft. `omega workflow approve` records the CLI user (the OS user, or `OMEGA_APPROVER`) as the approver and checks it only against a step's `approvers`, a local check, not authentication ([details](../../../docs/public-docs/help/known-issues.md#anyone-who-can-write-the-run-store-can-approve-a-workflow)).
> - A pending approval waits until someone decides, unless its step sets `expiresAfterMs`; even then it expires when `omega workflow expire`, `app.expireDueWorkflowRuns(store)` or a resume runs after its deadline ([details](../../../docs/public-docs/help/known-issues.md#no-process-wakes-an-expired-wait-or-approval-on-its-own)).
> - The CLI resumes with its own runtime. A node after the gate that calls a model needs its agent loaded with `--spec` and a provider the CLI can build: `echo`, `--provider chat-completions` or `--provider anthropic`, not Vertex AI.
> - `omega workflow run` saves a run only when it returns, so a process killed mid-run leaves no record.

<details><summary>Source</summary>

An approval with `required: false` and no decision takes `approved: true` at `packages/core/src/workflow.ts:4000-4021`. The CLI's provider kinds are at `packages/cli/src/cli-main.ts:7719-7797`.

</details>

## Try this

- Replace the `approved` branch edge in `release.workflow.json` with a plain edge. A rejected release now fails at the approval, and neither `publish` nor `hold` runs; the test's "plain edge" case pins this.
- Add `"required": false` to the approval node's `config`. The run no longer waits, and every release is approved by default.
- Pass `--reason` text of your own to `omega workflow approve`, then read it back from `output.approvedBecause` in the finished run.

## Next

<!-- cards -->
- [Pause for human approval](../../../docs/public-docs/how-to/workflows/pause-for-human-approval.md): the same flow as numbered steps.
- [Workflows](../../../docs/public-docs/orchestration/workflows-execution.md#humans-in-the-loop-approval-and-wait): approval and wait nodes compared, and every `omega workflow` command.
- [38 · Wait for a customer's reply](../38-wait-for-customer-reply/README.md): pause on a wait node for an outside event, answered from the SDK or with `omega workflow resume --value`.
- [36 · Support-ticket router](../36-support-ticket-router/README.md): branch and fallback edges, `--spec` and `--input-json` in more depth.
<!-- /cards -->
