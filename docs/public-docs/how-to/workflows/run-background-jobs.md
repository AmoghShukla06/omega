# Run background jobs
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/workflows/hw2/run-background-jobs.ts evidence=ci-replay applies-to=sdk,cli -->

Queue an agent run from a request handler or a script and return at once, then let a worker run it and record the result.

## When to use

- **A request handler must return at once** while an agent works ([steps](#steps)).
- **Jobs need run records outside the web server process** ([Open the shared store](#open-the-shared-store)).
- **Anyone should read the outcome later** ([Read the outcome](#read-the-outcome)).

<details><summary>Source</summary>

The live test queues the page's two tickets in a SQLite store and drains them with a worker on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/workflows/hw2/run-background-jobs.live.test.ts`. CI does not run it. On Gemini 3.5 Flash the worker ran 2 jobs and stopped `idle`; both runs `succeeded`, one triaged as a double charge and one as a missing delivery. The triage agent names `openai:gpt-4o-mini`, so the test registers the real model under that id.

</details>

## When not to use

- **Many tenants share the queue** and need fair shares ([Share a queue fairly](share-a-queue-fairly.md)).
- **One worker cannot keep up** ([Scale out workers](scale-out-workers.md)).
- **The run must stream to a user** who waits ([Stream events to a browser](../deploy/stream-events-to-a-browser.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root. The check needs no API key: it replays model replies.
- Read [Durable runs](../../orchestration/durable-runs.md): the run statuses, and what a worker does.

## Steps

<!-- steps -->
### Define the agent the jobs run

A queued run stores the agent spec, so the agent names its tools. The tool objects live in the worker's runtime.

<!-- include: examples/docs/how-to/workflows/hw2/run-background-jobs.ts#L4-L29 -->
```ts
import {
  DurableRunController,
  DurableRunWorker,
  SqliteDurableRunStore,
  createOmega,
  createProviderFromModel,
  tool
} from "@omega/core";

// Step 1: the agent every job runs, and the tool it needs.
export const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order's charges and delivery status.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) =>
    orderId === "88"
      ? { orderId, charges: 2, delivered: true }
      : { orderId, charges: 1, delivered: false }
});
export const triage = {
  id: "order-triage",
  name: "Order triage",
  instructions: "Use lookup_order, then give the ticket's category, urgency and next step.",
  model: "openai:gpt-4o-mini",
  tools: ["lookup_order"]
};
```

### Open the shared store

Producers and workers open the same run store. `DurableRunController` pairs it with the runtime that runs each claimed agent.

<!-- include: examples/docs/how-to/workflows/hw2/run-background-jobs.ts#L31-L40 -->
```ts
// Step 2: every process opens the same store, with a runtime that can serve the agent.
export async function openJobs(storePath: string) {
  const store = await SqliteDurableRunStore.open(storePath); // (1)
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    tools: [lookupOrder] // (2)
  });
  const controller = new DurableRunController({ runtime: app.runtime, store });
  return { store, controller };
}
```

<!-- annotations -->
1. SQLite: each claim checks and updates the run in one transaction, so several processes can share the file. `FileDurableRunStore` keeps the same records in one file, and is the CLI's default.
2. A worker can only run agents whose model and tools this runtime has.

### Queue a job

`submit` writes a `queued` run and calls no model.

<!-- include: examples/docs/how-to/workflows/hw2/run-background-jobs.ts#L42-L51 -->
```ts
// Step 3: the producer queues a job and returns at once.
export async function enqueueTicket(storePath: string, ticket: string) {
  const { store, controller } = await openJobs(storePath);
  try {
    const run = await controller.submit(triage, { input: ticket }); // (1)
    return run.id;
  } finally {
    store.close();
  }
}
```

<!-- annotations -->
1. Keep the run id: it is how you read the result.

### Drain the queue with a worker

`DurableRunWorker` claims the oldest queued run, runs the agent, records the result, and repeats. A run that throws is recorded as `failed` with its error, and the worker goes on to the next one.

<!-- include: examples/docs/how-to/workflows/hw2/run-background-jobs.ts#L53-L62 -->
```ts
// Step 4: the worker drains the queue.
export async function drainJobs(storePath: string) {
  const { store, controller } = await openJobs(storePath);
  try {
    const worker = new DurableRunWorker({ controller, workerId: "jobs-1" }); // (1)
    return await worker.run();
  } finally {
    store.close();
  }
}
```

<!-- annotations -->
1. With neither `maxRuns` nor `idleTimeoutMs`, the worker stops at its first empty poll: right for cron or a one-off drain. `workerId` is recorded on each run it claims.

To keep a worker waiting for new jobs, pass `idleTimeoutMs: Number.POSITIVE_INFINITY`: it then polls every `pollIntervalMs` (1,000 ms by default) while the process is running. [DurableRunWorkerOptions](../../orchestration/durable-runs-options.md#durablerunworkeroptions) lists the other stop conditions.

### Read the outcome

Any process that opens the store reads a run by its id.

<!-- include: examples/docs/how-to/workflows/hw2/run-background-jobs.ts#L64-L73 -->
```ts
// Step 5: anyone with the run id reads the outcome from the store.
export async function readJob(storePath: string, runId: string) {
  const store = await SqliteDurableRunStore.open(storePath);
  try {
    const run = await store.get(runId);
    return { status: run?.status, answer: run?.output?.content, error: run?.error }; // (1)
  } finally {
    store.close();
  }
}
```

<!-- annotations -->
1. `status` is `queued`, `running`, `succeeded` or `failed` (or `paused`, `waiting_for_input`, `cancelled`). `error` is empty unless a run fails, in which case it holds the error text.
<!-- /steps -->

<details><summary>Source</summary>

Submit, claim and dispatch: `packages/core/src/runs.ts:791-915`, `packages/core/src/runs.ts:925-1226`. A thrown run is recorded as failed: `packages/core/src/runs.ts:1091-1143`, `packages/core/src/runs.ts:1299-1321`. The worker loop and its stop conditions: `packages/core/src/runs.ts:1540-1615`. The SQLite claim: `packages/core/src/sqlite.ts:1637-1648`. A claim clears `error`: `packages/core/src/runs.ts:1191-1200`. The statuses: `packages/core/src/runs.ts:47-54`. The file store: `packages/core/src/runs.ts:581-744`; the CLI defaults to it at `.omega/runs.json`: `packages/cli/src/cli-main.ts:1541`, `packages/cli/src/cli-main.ts:5914`.

</details>

## Check that it works

The check queues two tickets, drains them with one worker and reads each result:

<!-- verified-by: examples/docs/how-to/workflows/hw2/run-background-jobs-check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/workflows/hw2/run-background-jobs-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/workflows/hw2/run-background-jobs-check.ts -->
```text
queued 2 jobs
jobs-1 ran 2, then stopped: idle
succeeded: Billing, high: order 88 was charged twice; refund one charge.
succeeded: Delivery, normal: order 91 is with the courier; share the tracking link.
```

Each run called `lookup_order` once and then answered. Its test checks that queueing made no model call and that the worker ran the oldest run first.

## Variations

<!-- tabs -->
<!-- tab: From the CLI -->
For a spec-file agent needing only the CLI's built-in tools, `omega run --durable --queued` queues it and `omega worker` drains it. Copy [`triage.agent.json`](../../../../examples/docs/orchestration/durable-runs/triage.agent.json), whose model is the keyless `echo`, to the repository root:

<!-- verified-by: examples/docs/orchestration/durable-runs/cli-transcript.test.ts -->
```bash
node packages/cli/dist/index.js run --spec triage.agent.json --input "Ticket 102: I was charged twice." \
  --durable --queued --run-store runs.sqlite
node packages/cli/dist/index.js worker --run-store runs.sqlite --max-runs 10
```

`omega worker --watch` keeps polling once the queue is empty. The CLI worker serves one model provider, stub project tools and your `omega mcp` tools; [Durable runs from the CLI](../../orchestration/durable-runs.md#durable-runs-from-the-cli) lists its flags and exit codes.
<!-- tab: Hold a job -->
`controller.submit(agent, input, { paused: true })` queues a run that no worker claims before `controller.resume(id)` releases it. `resume` runs the agent at once, in the calling process. [Durable runs and workers](../../orchestration/durable-runs.md#durable-runs-and-workers) shows it.
<!-- /tabs -->

<details><summary>Source</summary>

`omega run --durable` is handled in `runSpec`: `packages/cli/src/cli-main.ts:1540-1570`. `omega worker`: `packages/cli/src/cli-main.ts:5883-5956`, `packages/cli/src/cli-main.ts:5968-5974`. Paused runs and resume: `packages/core/src/runs.ts:791-915`, `packages/core/src/runs.ts:1475-1491`.

</details>

## If something goes wrong

- **A run is `failed` with `Agent contract blocked:` and `$.model: No provider is registered for model '<id>'. Pass --provider-id <id> on omega worker, or queue the run with --backend <vendor> --model <model>.`** The worker's runtime cannot serve the agent's model. Register that provider in the worker's `createOmega`; the `--provider-id`, `--backend` and `--model` flags in the message are for `omega worker` and `omega run`.
- **The worker stops at once, having run nothing.** Nothing was `queued` in the store it opened: check that producer and worker use the same path. From the CLI this is [`Exit 0: No run was available to drain.`](../../help/troubleshooting/running-agents.md#omega-worker-exits-straight-away-exit-0-no-run-was-available-to-drain)
- **A run stays `running` after its worker was killed.** No worker takes a running run back unless it recovers stale runs: see [Scale out workers](scale-out-workers.md).

> [!WARNING]
> **Limits.**
> - A claimed run has no deadline unless you set `maxRunDurationMs` on the controller or `maxDurationMs` on `submit`. `cancel` aborts the runtime call, but a tool that ignores the abort signal finishes its work. See [Durable runs](../../orchestration/durable-runs.md#options).
> - A recovered run resumes after its latest saved tool turn, else from its stored input, so later work can run twice. [Details](../../help/known-issues.md#stale-run-recovery-restarts-from-scratch)
> - SQLite run stores keep inputs and outputs unencrypted. [Details](../../help/known-issues.md#plain-text-run-stores)

<details><summary>Source</summary>

The agent contract error: `packages/core/src/agent-contract.ts:1006-1013`, `packages/core/src/agent-contract.ts:477-483`, recorded on the run by `packages/core/src/runs.ts:1091-1143`. The worker's empty poll: `packages/core/src/runs.ts:1591-1600`.

</details>

## Related

<!-- cards -->
- [Durable runs](../../orchestration/durable-runs.md): statuses, controller operations, stores and stale recovery.
- [Durable run options](../../orchestration/durable-runs-options.md): every option of workers, submits and dispatches.
- [Scale out workers](scale-out-workers.md): several workers on one store, and runs whose worker died.
- [Cookbook 40](../../../../examples/cookbook/40-background-job-queue/README.md): three CLI workers on one store, a worker killed mid-run, and an in-process worker with your own tool.
<!-- /cards -->
