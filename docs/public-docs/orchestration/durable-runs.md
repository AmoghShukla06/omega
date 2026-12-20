# Durable runs
<!-- page: type=core-component status=ready evidence=ci-replay applies-to=sdk,cli -->

A [durable run](../reference/glossary.md#durable-run) is an agent run recorded in a run store: submitted, then claimed and run later by a worker, and recorded with its status and result. The SDK controller keeps runs in memory unless you give it a store; the CLI's default run store is `.omega/runs.json`. Read this after [Agents](../components/agents.md); [Durability](../concepts/durability.md) compares it with the other ways to record progress.

<!-- glance -->
- **Import:** `import { DurableRunController, DurableRunWorker, runOmegaDurableTaskEpoch } from "@future-agi/omega-core"`
- **Package:** `@future-agi/omega-core`; `omega run --durable`, `omega worker` and `omega runs` are in `@omega/cli`
- **Evidence:** tested in CI; agent runs use fixture responses; opt-in live test on Gemini 3.5 Flash (Vertex AI), 6 Oct 2026
- **Run it:** `pnpm docs:snippets --only orchestration/durable-runs`
- **Errors:** a run's failure is recorded on it, not thrown; see [How it behaves under failure](#how-it-behaves-under-failure)
<!-- /glance -->

## When to use

- **A run should outlive the process that asked for it:** submit it, and a worker runs it later, in any process. See the [smallest example](#smallest-working-example) and the [Background job queue](../../../examples/cookbook/40-background-job-queue/README.md) recipe.
- **A worker can die mid-run:** stale recovery hands its run to another worker. See [When a worker dies: stale recovery](#when-a-worker-dies-stale-recovery).
- **Steps with side effects must not repeat after a crash:** charge once, ship once. See [Journaled epochs and sagas](#journaled-epochs-and-sagas) and the [Payment saga](../../../examples/cookbook/42-payment-saga/README.md) recipe.
- **Operators list, pause, resume or cancel runs from a terminal:** see [Steer queued runs from the CLI](#steer-queued-runs-from-the-cli).

## When not to use

- **The run finishes inside one request:** call [`runAgent`](../components/agents.md) and return the answer.
- **The work is a graph of steps that should resume mid-graph:** use a [workflow](workflows-execution.md#checkpoints-retry-and-resume). A durable run resumes a stale run after its latest saved tool turn, not at a graph step.
- **The jobs are your own, not agent runs, with priorities and fair shares:** use the [work queue](scheduling-and-queues.md#work-queue).
- **The run repeats on a clock:** use a [schedule](scheduling-and-queues.md), which queues one durable run per due period.

## Smallest working example

<!-- include: examples/docs/orchestration/durable-runs/smallest-example.ts#L3-L55 -->
```ts
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  DurableRunController,
  DurableRunWorker,
  FileDurableRunStore,
  createOmega,
  createProviderFromModel,
} from "@future-agi/omega-core";

export async function main(storePath = ".omega/runs.json") {
  const model = process.env.OMEGA_MODEL ?? "openai:gpt-6.3-astra";
  const app = createOmega({ providers: [createProviderFromModel(model)] });
  const controller = new DurableRunController({
    runtime: app.runtime, // (1)
    store: new FileDurableRunStore(storePath), // (2)
  });

  const triage = {
    id: "ticket-triage",
    name: "Ticket triage",
    instructions: "Reply with the ticket's category and urgency in one sentence.",
    model,
    tools: [],
  };
  const queued = await controller.submit(triage, {
    input: "Ticket 102: I was charged twice for one order.",
  });
  console.log(`submitted ${queued.agent.id}: ${queued.status}`);

  const worker = new DurableRunWorker({ controller, workerId: "worker-1" }); // (3)
  const result = await worker.run();
  for (const run of result.runs)
    console.log(
      `${run.status}: ${run.status === "failed" ? (run.error ?? "unknown error") : run.output?.content}`,
    );
  console.log(`${result.workerId} ran ${result.dispatched}, then stopped: ${result.stoppedReason}`);
  return { queued, result };
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  try {
    const { result } = await main();
    if (result.runs.some((run) => run.status === "failed")) process.exitCode = 1;
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    console.error(cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause));
    process.exitCode = 1;
  }
}
```

<!-- annotations -->
1. The runtime that runs each claimed agent: its models, tools and memory. A worker runs only agents whose model and tools it has.
2. One file; `.omega/runs.json` is also the CLI's default store.
3. With neither `maxRuns` nor `idleTimeoutMs`, a worker drains what is queued and stops at its first empty poll.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/durable-runs/smallest-example-output.ts -->
```text
submitted ticket-triage: queued
succeeded: Billing, high urgency: refund the duplicate charge today.
worker-1 ran 1, then stopped: idle
```

`submit` wrote a `queued` record (the agent spec and the input) and called no model. The worker claimed the oldest queued run, ran the agent once on the controller's runtime and recorded the result. Any process that opens the same store can submit, and any process whose runtime can serve the run's model and tools can drain it.

<details><summary>Source</summary>

The examples on this page run on recorded replies or plain functions. `examples/docs/orchestration/durable-runs/durable-runs.live.test.ts` submits a run from one Node process, runs it with a worker in another on a real model, and reads the finished run from a third, all through one file store. Run it with `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json node --import tsx --test examples/docs/orchestration/durable-runs/durable-runs.live.test.ts`, or set `OMEGA_DOCS_LIVE_OLLAMA=<model>` to use a local Ollama model. On 6 October 2026 it passed on Gemini 3.5 Flash: the child process printed `queued`, the worker printed `succeeded: This ticket falls under the Billing/Finance category and is of High urgency.`, and the third process read `succeeded`.

</details>

## Options

`new DurableRunController(options)` ties a store to the runtime that runs its agents. The worker, submit, resume, dispatch and completion options, and every input of journaled epochs, are documented field by field on [Durable run options](durable-runs-options.md).

<!-- fields: DurableRunControllerOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `retry` | `DurableRunRetryOptions` | No | — | Retry policy; a policy already stored on the run takes precedence over worker defaults. |
| `runtime` | `OmegaRuntime` | Yes | — | The runtime that executes each dispatched run (`runtime.run(agent, input)`). |
| `store` | `DurableRunStore` | No | — | Where run records live. Default: a new `InMemoryDurableRunStore`, which a restart loses; use a file or SQLite store to survive one. |
| `trace` | `TraceSink` | No | — | Receives the `run.*` lifecycle events (queued, dispatching, checkpointed, finished, failed). Default: the process's default trace sink. |
| `leaseStore` | `DurableRunLeaseStore` | No | — | Optional host-fenced lease store. When provided, every claim writes a lease and every stale-recovery check honours it: a live unexpired lease held by ANY host blocks reclamation (fail-closed), including another worker on this host. |
| `leaseTtlMs` | `number` | No | — | How long (in ms) a claimed lease is valid before it can be reclaimed by another host. Defaults to 5 minutes. Only relevant when `leaseStore` is provided. |
| `heartbeatIntervalMs` | `number` | No | — | How often a worker that is running a dispatched run renews its lease (with a `leaseStore`) and refreshes the active claim's durable liveness (on stores with atomic heartbeat support). It also checks the run record, so cancellation or a changed claim stops the old worker. Default: a third of `leaseTtlMs` with a `leaseStore`, otherwise 5000 ms; values under 10 are raised to 10. A run taken by `dispatchNext` with `recoverStaleAfterMs` of 30 ms or more (a `DurableRunWorker` with it) heartbeats at least every third of that threshold, so a worker with the same threshold does not recover it. |
| `maxRunDurationMs` | `number` | No | — | Deadline for one dispatch of a run, in ms: past it the runtime call is aborted and the run fails. A run's own `maxDurationMs` (see `DurableRunSubmitOptions`) wins. Default: no deadline. |

<!-- /fields -->

<!-- include: examples/docs/orchestration/durable-runs/options/durable-run-controller-options/leases.ts#L14-L35 -->
```ts
  const store = new InMemoryDurableRunStore(); // (1)
  const leaseStore = new InMemoryDurableRunLeaseStore();
  const trace = new InMemoryTraceSink();
  const controller = new DurableRunController({
    runtime: createOmega().runtime,
    store,
    trace, // (2)
    leaseStore, // (3)
    leaseTtlMs: 60_000
  });
  const agent = { id: "digest", name: "Digest", instructions: "Summarize.", model: "echo" };

  const remote = await controller.submit(agent, { input: "claimed on another host" });
  await controller.claim(remote.id, {
    workerId: "worker-a",
    metadata: { leaseHost: "host-a" } // (4)
  });
  const lease = await leaseStore.readLease(remote.id);

  const recovery = await new DurableRunWorker({ controller, recoverStaleAfterMs: 0 }).run();
  const events = (await trace.list(remote.traceId)).map((event) => event.kind);
  return { lease, recovery, record: (await store.get(remote.id))!, events };
```

<!-- annotations -->
1. Without `store`, records live in memory and die with the process.
2. Without `trace`, events go to the default sink, which keeps them in memory unless `OMEGA_TRACE_FILE` or `OTEL_EXPORTER_OTLP_ENDPOINT` is set.
3. With a lease store, each claim writes a lease that names the claiming host and expires `leaseTtlMs` (default 300,000 ms) later.
4. `leaseHost` in the claim's metadata names the host; otherwise it is this machine's host name.

`runtime` is required: `app.runtime` from `createOmega`, or an `OmegaRuntime` you build. `store` decides where records live; see [Run stores](#run-stores). `trace` receives `run.queued`, `run.dispatching`, `run.finished`, `run.failed` and the other `run.*` events.

`leaseStore` and `leaseTtlMs` only matter for [stale recovery](#when-a-worker-dies-stale-recovery). With a lease store, a worker does not recover a run whose lease has not expired, whichever host or process holds it; here the run stays `running`. Without one, any worker that is asked to recover a stale run takes it. Core ships `InMemoryDurableRunLeaseStore`, which lives in one process; to fence workers on several hosts, implement `DurableRunLeaseStore` over storage they share.

While a controller runs a dispatched run, a heartbeat fires every `heartbeatIntervalMs` (a third of `leaseTtlMs` with a lease store, otherwise 5,000 ms), or a third of `recoverStaleAfterMs` (30 ms or more) when that is shorter. It renews the run's lease, as long as the lease still carries the fence token the claim wrote, and re-reads the run's record: when another process has cancelled the run, the heartbeat stops it. `maxRunDurationMs`, or a run's own `maxDurationMs` given to `submit`, is a deadline for one dispatch: past it the runtime call is aborted and the run fails with `Durable run <id> exceeded its deadline of <n> ms.`

Aborting the `RunInput.signal` supplied to `submit` or `start` persists `cancelled`, records an end time and releases the worker's lease. A signal that is already aborted at `submit` writes nothing then: it cancels the run before the runtime starts when the controller that received it dispatches the run, as `start` does, but another worker that claims the run first runs it. This holds for the in-memory, file and SQLite stores. The signal is not written to the store: the controller that received it keeps it and releases it when it dispatches the run or the run ends through its `cancel(id)`. When that controller is not running the run itself, aborting the signal calls `cancel(id)`: a queued run does not start, and a worker in another process stops the run at its next heartbeat. A process that does not hold the signal cancels with `cancel(id)`.

Lease stores must implement `withLease`: it checks the expected fence and holds ownership through the action and its optional renewal or release. Every lease mutation must serialize with this guard, including across processes. A controller rejects a custom lease store without it. When a renewal detects a missing or different fence, the controller aborts its runtime call and preserves the current owner's record and lease. A dispatch's outcome writes (completion, failure including a deadline, an honoured pause, a caller-signal abort and the retry write) use the lease captured at its claim; a dispatch whose lease a newer claim replaced, on this controller or another, writes nothing and releases nothing. `complete(id)` and `fail(id)` called directly use the lease this controller holds for the run, or the stored lease when it holds none. Without a lease store, dispatch and retry writes check the worker's claim token, so a re-claimed worker writes nothing. `cancel(id)` is an operator's call: it writes under the lease currently stored, whichever worker holds it, and releases that lease; when the lease changes hands between the read and the write, it reads it again, up to five times, then throws. A runtime that ignores its abort signal may still produce external side effects; its late result is discarded.

<details><summary>Source</summary>

The controller's options and defaults: `packages/core/src/runs.ts:312-349`, `packages/core/src/runs.ts:766-789`. Leases written on claim and honoured by recovery: `packages/core/src/runs.ts:1201-1216`, `packages/core/src/runs.ts:1327-1340`, `packages/core/src/runs.ts:1379-1389`. The heartbeat that renews a lease and notices a cancel: `packages/core/src/runs-supervision.ts:108-132`. The default sink: `packages/core/src/default-trace-sink.ts:12-18`.

</details>

## Durable runs and workers

A run moves through these statuses:

| Status | How a run gets there | Does a worker claim it? |
| --- | --- | --- |
| `queued` | `submit`, or stale recovery | yes, oldest first |
| `paused` | `submit(…, { paused: true })`, or `pause(id)` | no; `resume(id)` releases it |
| `waiting_for_input` | `waitForInput(id)` | no; `resume(id)` releases it |
| `running` | a claim | no |
| `succeeded`, `failed` | the agent run finished, or threw | no; final |
| `cancelled` | `cancel(id)` or a caller signal abort | no; final |

Pausing, waiting for input, resuming, cancelling and stale recovery each add a checkpoint with a reason to the record; a claim and its outcome update the record in place. The controller's operations:

| Operation | What it does |
| --- | --- |
| `submit(agent, input, options)` | writes a `queued` (or `paused`) record; calls no model |
| `start(agent, input, options)` | submits, then runs it at once in this process |
| `claimNext`, `dispatchNext` | claim the oldest queued run; `dispatchNext` also runs it and records the result |
| `claim(id)`, `dispatch(id)` | the same for one run |
| `complete(id, output)`, `fail(id, error)` | record the outcome of a run you ran yourself |
| `pause(id, reason)` | parks a queued, paused or waiting run. On a running run it records a pause request and returns the run still `running`; see [Pause a running run](#pause-a-running-run). A finished run is refused |
| `waitForInput(id, reason)` | parks a queued, paused or waiting run; a running or finished run is refused |
| `resume(id, options)` | releases a paused or waiting run and runs it at once, in this process |
| `cancel(id)` | marks a run cancelled and aborts its runtime call: at once in the controller that runs it, at the next heartbeat in another process |

<!-- include: examples/docs/orchestration/durable-runs/options/durable-run-submit-options/lifecycle.ts#L17-L39 -->
```ts
  const held = await controller.submit(refunds, { input: "Refund order 88." }, {
    paused: true, // (1)
    reason: "Waiting for the fraud check.",
    metadata: { ticket: "T-88" }
  });
  const released = await controller.resume(held.id, { // (2)
    input: { input: "Refund order 88: fraud check passed." },
    metadata: { checkedBy: "fraud-bot" }
  });

  const other = await controller.submit(refunds, { input: "Refund order 91." });
  const parked = await controller.waitForInput(other.id, "Need the bank details."); // (3)
  const cancelled = await controller.cancel(other.id, "Customer withdrew the request.");

  const busy = await controller.submit(refunds, { input: "Refund order 95." });
  await controller.claim(busy.id); // (4)
  let refused = "";
  try {
    await controller.waitForInput(busy.id);
  } catch (error) {
    refused = (error as Error).message;
  }
  return { held, released, parked, cancelled, refused };
```

<!-- annotations -->
1. A held run: a worker can pick it up only after something resumes it.
2. `resume` can replace the input; it adds a `queued` checkpoint with this metadata, then runs the agent.
3. `waitForInput` and `cancel` change only the record.
4. A claim marks the run `running`, so `waitForInput` throws the error shown below; `pause` records a request.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/durable-runs/options/durable-run-submit-options/lifecycle-output.ts -->
```text
held: paused, "Waiting for the fraud check.", ticket T-88
released: succeeded, input "Refund order 88: fraud check passed."
  checkpoints: paused (Waiting for the fraud check.), queued (Resumed by operator.)
  output: Order 88 is refunded.
parked: waiting_for_input; cancelled: cancelled
wait-for-input on a running run: Durable run <id> is running; wait-for-input applies to queued runs. Pause it, cancel it or wait for it to finish.
```

Only the released run called the model: `resume` ran it, with the new input, in this process.

`DurableRunWorker` is the loop: claim the next run, run it, repeat. [DurableRunWorkerOptions](durable-runs-options.md#durablerunworkeroptions) sets when it stops, how often it polls, and the id it stamps on each run. Several workers can drain one store; a claim is atomic, so no two claim the same queued run. `omega durable-task due-run` and `DurableRunDueTaskScheduler` queue runs on a schedule into the same store; see [Scheduling and queues](scheduling-and-queues.md).

<details><summary>Source</summary>

Statuses and the controller: `packages/core/src/runs.ts:47-54`, `packages/core/src/runs.ts:746-1538`. What a claim accepts: `packages/core/src/runs.ts:1889-1897`. The worker loop: `packages/core/src/runs.ts:1540-1615`.

</details>

### Pause a running run

On a claimed run, `pause(id, reason)` aborts nothing: it records a request; the run stays `running`. `omega runs pause <runId>` does the same from any process and prints `pause requested:`.

An epoch the controller drives (`start`, `dispatch`, `dispatchNext`, `resume`, `DurableRunWorker`) checks for a request before each step: the step in flight finishes and the run ends `paused`, not `failed`. `resume(id)` continues it.

A controller-driven agent run ends `paused` at its next committed tool turn. If that turn could not be checkpointed, `resume` restarts from the stored input (a turn over the size limit) or from the last saved turn (a turn after an unchecked draft), and tool calls after that point can run again. A run that answers, or an epoch that finishes, before its next such point finishes normally, and so does one driven with `claim` and your own `runtime.run` ([known issue](../help/known-issues.md#a-running-run-pauses-only-in-an-epoch-the-controller-runs)). The next claim ignores an older claim's request.

## Run stores

| Store | Use it for |
| --- | --- |
| `InMemoryDurableRunStore` | tests; the controller's default |
| `FileDurableRunStore(path)` | one host. Every change takes a lock file and re-reads the file, and a claim checks and updates under the same lock. The file is readable by its owner only and [encrypted at rest](#encryption-at-rest) |
| `SqliteDurableRunStore.open(path, options)` | concurrent workers; a claim checks and updates in one transaction. Options: [`SqliteStoreOptions`](../memory/stores.md#sqlitestoreoptions) |

A store implements `DurableRunStore` (`create`, `get`, `list`, `update`, `checkpoint`). It may add `claim` for an atomic claim; without it, the controller reads and then updates. `createDurableRunRecord`, `patchDurableRunRecord`, `checkpointDurableRunRecord`, `isDurableRunRecord` and `summarizeDurableRun` build and read records for a store of your own.

<details><summary>Source</summary>

`packages/core/src/runs.ts:102-119`, `packages/core/src/runs.ts:503-744` (owner-only file modes at `packages/core/src/runs.ts:725-743`), `packages/core/src/runs.ts:1810-1867`, `packages/core/src/runs.ts:1919-1932`, `packages/core/src/sqlite.ts:1572-1750`.

</details>

### Encryption at rest

`FileDurableRunStore`, `FileWorkflowRunStore`, `FileSubagentSessionStore` and `FilePermissionStore` encrypt every write with AES-256-GCM under `OMEGA_STORE_KEY` (32 random bytes as base64: `openssl rand -base64 32`), else `store.key` in the Omega home, made by the first save with mode `0600`. The key does not separate processes of one user: Hub entries and child processes run as that user, receive `OMEGA_STORE_KEY` and could read `store.key` anyway.

| On disk | What the store does |
| --- | --- |
| A plain store from an earlier release | Reads it, then encrypts it on its next change. A file in the first encrypted format opens and is rewritten in the current one |
| A file written with another key | Fails with an error named `StoreKeyError` (code `OMEGA_STORE_KEY_MISMATCH`) and does not modify the store |
| An encrypted file moved to another kind of store | Fails with code `OMEGA_STORE_CONTEXT_MISMATCH` and does not modify the store |
| A store file renamed or moved, or copied to another machine | Keeps working: the path is not part of the encryption |
| An encrypted file swapped for another of the same kind | Not detected: encryption keeps the contents private, it does not make the store tamper-evident |
| Plain JSON in place of an encrypted store | Refused with code `OMEGA_STORE_PLAIN_REFUSED`, as it may be a replaced file: each encrypted save leaves `<file>.encrypted` beside the store file, and a plain file is not read while it is there. The marker belongs to the path: a renamed or moved store file leaves it behind, and is guarded again after its next encrypted save. To restore a plain backup with encryption on, delete `<file>.encrypted` first |
| Another host, container, user or `HOME` | Needs the same `OMEGA_STORE_KEY`. Back up the key with the store |

`OMEGA_STORE_ENCRYPTION=off` goes back to plain: it reads a plain file in an encrypted store, writes plain JSON and removes `<file>.encrypted`.

<details><summary>Source</summary>

`packages/core/src/store-encryption.ts:100-109` (the switch and the key file's place), `packages/core/src/store-encryption.ts:122-203` (encrypt, decrypt and the fail-closed errors), `packages/core/src/store-encryption.ts:257-354` (the operator key, and the key file made with mode `0600`).

</details>

## Durable runs from the CLI

The CLI queues and drains durable runs of an agent spec file. Run the built CLI from your checkout:

<!-- verified-by: examples/docs/orchestration/durable-runs/cli-transcript.test.ts -->
```bash
node packages/cli/dist/index.js run --spec examples/docs/orchestration/durable-runs/triage.agent.json --input "Ticket 102: I was charged twice." \
  --durable --queued --run-store runs.sqlite
node packages/cli/dist/index.js worker --run-store runs.sqlite --max-runs 10
node packages/cli/dist/index.js worker --run-store runs.sqlite --fail-on-idle
```

With [`triage.agent.json`](../../../examples/docs/orchestration/durable-runs/triage.agent.json), whose model is the keyless `echo`, and a second ticket queued the same way, this prints (ids replaced):

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/durable-runs/cli-transcript.ts -->
```text
$ omega run --spec triage.agent.json --input "Ticket 102: I was charged twice." --durable --queued --run-store runs.sqlite

Durable run: <run-1>
Run store: runs.sqlite
(exit 0)

$ omega run --spec triage.agent.json --input "Ticket 103: the export is empty." --durable --queued --run-store runs.sqlite

Durable run: <run-2>
Run store: runs.sqlite
(exit 0)

$ omega worker --run-store runs.sqlite --max-runs 10
Worker: omega-worker-<pid>
Provider: echo
Run store: runs.sqlite
Dispatched: 2
Stopped: idle
Trace events: 16

- <run-1>: succeeded
- <run-2>: succeeded

Exit 0: Drained 2 runs; none failed.
(exit 0)

$ omega worker --run-store runs.sqlite --fail-on-idle
Worker: omega-worker-<pid>
Provider: echo
Run store: runs.sqlite
Dispatched: 0
Stopped: idle
Trace events: 0


Exit 1: No run was available to drain (--fail-on-idle).
(exit 1)
```

`omega run --durable` runs the agent at once and records it; with `--queued` it only writes the record, and with `--paused [--reason …]` it writes a paused one. A store path ending in `.sqlite`, `.sqlite3` or `.db` opens SQLite. `omega worker` claims and runs queued runs:

| Flag | Default | Meaning |
| --- | --- | --- |
| `--run-store <path>` | `.omega/runs.json` | the store to drain |
| `--max-runs N` | 1, or no limit with `--watch` | stop after N runs |
| `--watch` | off | keep polling an empty queue |
| `--idle-timeout-ms N` | none | stop at the first empty poll N ms after the worker started |
| `--poll-ms N` | 1000 | wait between empty polls |
| `--recover-stale-after-ms N` | off | recover a `running` run whose latest valid `updatedAt` or `startedAt` is at least N ms old; see below |
| `--worker-id <id>` | `omega-worker-<pid>` | recorded on each claimed run |
| `--provider`, `--provider-id`, `--base-url`, `--model`, `--api-key-env` | `echo` | the one model provider: `echo`, `chat-completions`, `anthropic`, `vertex`, or an API-key vendor (`openai`, `gemini`, `groq`, `openrouter`, `xai`, `deepseek`, `mistral`) |
| `--max-turns N` | 200 | each run's turn limit |
| `--fail-on-idle` | off | exit 1 when nothing was drained |
| `--json` | off | print the result as JSON |

Without `--watch`, a worker stops after `--max-runs` runs or at its first empty poll. The exit code is 0 when every drained run succeeded or nothing was queued, 1 when nothing was queued with `--fail-on-idle`, and 2 when a drained run failed.

The CLI worker builds one model provider, and a queued run whose `model` it cannot serve fails. Its tools are the CLI's built-ins, plus stubs for tools a project declares in `omega.capabilities.json`. `--provider vertex` reads its key, project and location as [`omega worker`](../reference/cli/worker.md#providers) lists. To drain runs with your own tools, run `DurableRunWorker` in your own process. `--server <url>` claims runs from an Omega server over HTTP instead, which is part of the managed Future AGI product, not included in the open-source packages.

<details><summary>Source</summary>

`omega run --durable` is in `runSpec`: `packages/cli/src/cli-main.ts:1452`, `packages/cli/src/cli-main.ts:1544-1570`. `omega worker`: `packages/cli/src/cli-main.ts:5883-5956`. Exit codes: `packages/cli/src/worker-exit-code.ts:13-18`. The provider and tools: `packages/cli/src/cli-main.ts:7662-7740`, `packages/cli/src/cli-model-providers.ts:108-160`, `packages/core/src/project-capabilities.ts:7-23`.

</details>

## Steer queued runs from the CLI

`omega runs` lists the runs in a store and pauses, resumes or cancels one, as the controller does in code. `resume` puts a paused or waiting run back to `queued` for the next `omega worker`; unlike `controller.resume`, it runs nothing itself:

<!-- verified-by: examples/docs/orchestration/durable-runs/runs-transcript.test.ts -->
```bash
node packages/cli/dist/index.js runs pause <run-id> --reason "Waiting on refund approval." --run-store runs.json
node packages/cli/dist/index.js runs list --run-store runs.json
node packages/cli/dist/index.js runs resume <run-id> --run-store runs.json
node packages/cli/dist/index.js runs cancel <run-id> --run-store runs.json
```

With two runs queued as above, this prints (ids and times replaced):

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/durable-runs/runs-transcript.ts -->
```text
$ omega run --spec triage.agent.json --input "Ticket 102: I was charged twice." --durable --queued --run-store runs.json

Durable run: <run-1>
Run store: runs.json
(exit 0)

$ omega run --spec triage.agent.json --input "Ticket 103: the export is empty." --durable --queued --run-store runs.json

Durable run: <run-2>
Run store: runs.json
(exit 0)

$ omega runs pause <run-1> --reason "Waiting on refund approval." --run-store runs.json
paused: <run-1>  paused             ticket-triage  updated <time>
Paused by you: Waiting on refund approval.
(exit 0)

$ omega runs list --run-store runs.json
ID        STATUS  AGENT          STARTED  STEPS    COST
<run-2>  queued  ticket-triage  <age>    unknown  unknown
<run-1>  paused  ticket-triage  <age>    unknown  unknown
  reason PAUSED
(exit 0)

$ omega runs resume <run-1> --run-store runs.json
re-queued: <run-1>  queued             ticket-triage  updated <time>
Resumed by you.
(exit 0)

$ omega runs cancel <run-2> --run-store runs.json
cancelled: <run-2>  cancelled          ticket-triage  updated <time>
Stopped by you.
(exit 0)

$ omega runs resume <run-2> --run-store runs.json
error: Durable run <run-2> is cancelled and cannot be resumed.
(exit 1)

$ omega runs list --status queued --run-store runs.json
ID        STATUS  AGENT          STARTED  STEPS    COST
<run-1>  queued  ticket-triage  <age>    unknown  unknown
(exit 0)
```

Each command takes `--run-store` (as `omega run --durable` does) and `--json`. `list` takes `--status`, and `pause` and `cancel` take `--reason`. The exit code is 0 on success, 1 when the run does not exist or its status does not allow the change (a pause too late to apply prints `pause not applied:`), and 2 on a usage error.

| Run | You see | If it fails |
| --- | --- | --- |
| `omega runs list --run-store runs.json` | each run that did not succeed ends its row with `reason <CODE>`, as `reason PAUSED` above; each `--json` row carries `reason`, `null` for none | `error: Could not read the run store.` and exit 1: check the `--run-store` path |
| `omega runs get <run-id> --run-store runs.json` | under the row, `reason:`, `error:`, `retry policy:` (max attempts and backoff as stored, or `none`) and `attempts used:`. Any `retry refused:`, `spend retry refused:` or `limit retry refused:` line gives its stored reason. `--json` carries `reason` and `retry` (`null` without a retry policy). | `No durable run <run-id> in runs.json.` and exit 1: find the id with `omega runs list` |

| Reason | Meaning and what to do |
| --- | --- |
| `RUN_ERROR` | failed with no retry policy: read `error:` in `omega runs get` |
| `NOT_RETRYABLE` | the retry policy does not retry this error: fix its cause, then submit again |
| `RETRIES_EXHAUSTED` | every attempt the policy allows ran: fix the cause or raise `--retries` |
| `RETRY_REFUSED` | the attempt could have settled remote effects: check them, then submit again by hand |
| `SPEND_RETRY_REFUSED`, `LIMIT_RETRY_REFUSED` | a hard run spend limit or a per-run call limit: submit again by hand |
| `NO_MCP_TOOL_MISSING` | saved with `--no-mcp`, and its spec names an MCP server's tool: queue it again without the flag |
| `CANCELLED`, `PAUSED`, `WAITING_FOR_INPUT` | the status itself: `omega runs resume <run-id>` re-queues a paused or waiting run |
| `RETRY_SCHEDULED` | queued for a retry: `omega runs get` names the time after which a worker takes it |

<details><summary>Source</summary>

`packages/cli/src/runs-command.ts:277-368`, dispatched at `packages/cli/src/cli-main.ts:1400-1403`. The test beside the example checks each output and exit code.

The reason in the list row: `packages/cli/src/runs-command.ts:100-109`. The `get` lines: `packages/cli/src/runs-command.ts:369-377`, `packages/cli/src/runs-reason.ts:26-60`. The codes and the retry fields: `packages/core/src/runs-reason.ts:70-104`.

</details>

## When a worker dies: stale recovery

A killed worker cannot mark its run failed, so the run stays `running` and by default nothing takes it back. A worker with `recoverStaleAfterMs` (`--recover-stale-after-ms` on the CLI) first puts back to `queued` one `running` run whose latest valid `updatedAt` or `startedAt` is at least that many ms old, then claims. The memory, file and SQLite stores put it back only if the claim has not changed, so workers that find one orphan together recover it once:

<!-- include: examples/docs/orchestration/durable-runs/stale-recovery.ts#L12-L25 -->
```ts
  const store = new InMemoryDurableRunStore();
  const controller = new DurableRunController({ runtime: createOmega().runtime, store });
  const agent = { id: "digest", name: "Digest", instructions: "Summarize.", model: "echo" };
  const run = await controller.submit(agent, { input: "Summarize last night's alerts." });

  await controller.claim(run.id, { workerId: "worker-a" }); // (1)

  const idle = await new DurableRunWorker({ controller, workerId: "worker-b" }).run(); // (2)
  const rescue = await new DurableRunWorker({
    controller,
    workerId: "worker-b",
    recoverStaleAfterMs: 0 // (3)
  }).run();
  return { idle, rescue, record: (await store.get(run.id))! };
```

<!-- annotations -->
1. Stands in for a worker that claimed the run and died: the record says `running`, but nothing runs it.
2. A worker without recovery finds nothing to claim.
3. At 0 ms every `running` run is stale: it is requeued with the reason `Recovered stale running job for redispatch.`, claimed and run.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/durable-runs/stale-recovery-output.ts -->
```text
worker-b without recovery: dispatched 0
worker-b with recoverStaleAfterMs: 0: dispatched 1
  checkpoint: queued, "Recovered stale running job for redispatch." by worker-b
run: succeeded, assigned to worker-b
output: Echo: Summarize last night's alerts.
```

### A plain worker names the run a killed worker left

After `SIGKILL`, a plain `omega worker` counts runs left `running` and prints the takeover command, in `exit.stale` with `--json`. An idle line means another `--run-store`.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/durable-runs/killed-worker-transcript.ts timeout=120 -->
```text
$ omega run --spec refund.agent.json --input "Refund order 88." --durable --queued --run-store runs.sqlite
Durable run: <run-1>
Run store: runs.sqlite
(exit 0)

$ omega worker --run-store runs.sqlite --provider chat-completions --provider-id support-model --base-url http://127.0.0.1:<port>/v1 --model fake-model --worker-id worker-a
(killed with SIGKILL)

$ omega worker --run-store runs.sqlite --provider chat-completions --provider-id support-model --base-url http://127.0.0.1:<port>/v1 --model fake-model
Worker: omega-worker-<pid>
Provider: support-model
Run store: runs.sqlite
Dispatched: 0
Stopped: idle
Trace events: 0


Exit 0: No queued run to drain; 1 run is running; its last heartbeat was <n> s ago.
Run <run-1> is still running (worker worker-a); its last heartbeat was <n> s ago. If that worker is dead, run this in <n> s to take it over: omega worker --run-store runs.sqlite --provider chat-completions --provider-id support-model --base-url http://127.0.0.1:<port>/v1 --model fake-model --recover-stale-after-ms 15000
(exit 0)

$ omega worker --run-store runs.sqlite --provider chat-completions --provider-id support-model --base-url http://127.0.0.1:<port>/v1 --model fake-model --recover-stale-after-ms 15000
Worker: omega-worker-<pid>
Provider: support-model
Run store: runs.sqlite
Dispatched: 1
Stopped: max-runs
Trace events: 14

- <run-1>: succeeded

Exit 0: Drained 1 run; none failed.
(exit 0)
```

Run it after the wait. 15,000 ms is three missed 5,000 ms heartbeats, so live runs are safe. If it drains nothing, that worker lives.

<details><summary>Source</summary>

The lines: `packages/cli/src/worker-exit-code.ts:153-192`, `packages/cli/src/worker-exit-code.ts:86-232`, printed by `packages/cli/src/cli-main.ts:5888`, `packages/cli/src/cli-main.ts:8769` and `packages/cli/src/cli-main.ts:8785`. The test beside the example, `packages/cli/src/worker-stale-hint.test.ts` and `packages/cli/src/worker-idle-running-reason.test.ts` check them.

</details>

Recovery resumes after the latest saved tool turn, else from the stored input, so later work runs again: delivery is at least once. A run with neither `updatedAt` nor `startedAt` valid is not recovered. With a lease store, a run whose lease a live worker keeps renewing, on any host, is skipped for the next stale run.

Recovery resends the in-flight model turn, so its remote effects can repeat.

A threshold shorter than the gap between record updates can take over live runs, which can then run twice. Set it well above the longest run you expect, on one worker only: finding and requeuing a stale run are two writes.

<details><summary>Source</summary>

`packages/core/src/runs.ts:1323-1377`, `packages/core/src/runs.ts:2118-2125`. The redispatch resumes the agent after its latest saved tool turn: `packages/core/src/runs.ts:930-1147`.

</details>

## Journaled epochs and sagas

When a side effect must not repeat, such as a card charge, write the task as steps and run them with `runOmegaDurableTaskEpoch`. An epoch is one attempt at the task's steps; each step is journaled under an idempotency key before and after it runs:

<!-- include: examples/docs/orchestration/durable-runs/epoch.ts#L10-L58 -->
```ts
export async function main() {
  const effects: string[] = [];
  const steps: OmegaDurableTaskStepDefinition[] = [
    {
      stepId: "reserve",
      stepKind: "activity", // (1)
      input: { sku: "MUG-01", quantity: 2 },
      handler: () => {
        effects.push("reserved 2 x MUG-01");
        return {
          result: { reservationId: "R-7" },
          rollbackRefs: { rollbackBundleId: "release:R-7" }
        };
      }
    },
    {
      stepId: "charge",
      stepKind: "activity",
      input: { amountUsd: 42 },
      handler: ({ idempotencyKey }) => {
        effects.push(`charged 42 USD, key ${idempotencyKey.slice(0, 9)}…`); // (2)
        return {
          result: { chargeId: "CH-9" },
          rollbackRefs: { rollbackBundleId: "refund:CH-9" }
        };
      }
    },
    {
      stepId: "receipt",
      stepKind: "compute", // (3)
      handler: ({ priorResults }) => {
        const { reservationId } = priorResults.reserve as { reservationId: string };
        const { chargeId } = priorResults.charge as { chargeId: string };
        return { result: `Order A-1042: ${reservationId}, ${chargeId}` };
      }
    }
  ];

  const journal = new InMemoryOmegaDurableTaskJournalStore(); // (4)
  const task = { taskId: "checkout-A-1042", epochId: "attempt-1", steps, journal };
  const first = await runOmegaDurableTaskEpoch(task);
  const again = await runOmegaDurableTaskEpoch(task);

  for (const receipt of [first, again]) {
    const steps = receipt.steps.map((s) => `${s.stepId} ${s.replayed ? "replayed" : "ran"}`);
    console.log(`${steps.join(", ")} -> ${receipt.status}`);
  }
  console.log(effects.join("\n"));
  return { first, again, effects };
```

<!-- annotations -->
1. An `activity` is a side effect: once it succeeded, a re-run replays its journaled result and does not call the handler.
2. The key is derived from the task, epoch and step ids. Pass it to the outside system, so it can drop a repeated request.
3. A `compute` step runs again every time and must return the same result from the same `priorResults`.
4. The journal: in memory here. `FileOmegaDurableTaskJournalStore` and `SqliteOmegaDurableTaskJournalStore` keep it on disk.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/durable-runs/epoch.ts -->
```text
reserve ran, charge ran, receipt ran -> succeeded
reserve replayed, charge replayed, receipt ran -> succeeded
reserved 2 x MUG-01
charged 42 USD, key dtsk-6c8f…
```

The steps run in order and stop at the first failure. Before a handler runs, its step is saved as `started`; an activity or `memory_write` step is also claimed for `claimLeaseMs`, so a second driver inside the lease gets a failed receipt; when it returns, as `succeeded` with the result and any `rollbackRefs`; when it throws, as `failed`, and the epoch stops. The receipt lists each step with `replayed`, and `omegaDurableTaskEpochReceiptToJson` turns it into plain JSON. `omegaDurableTaskStepIdempotencyKey`, `OMEGA_DURABLE_TASK_EPOCH_PROTOCOL` and `OMEGA_DURABLE_TASK_STEP_PROTOCOL` are exported for journals and receipts of your own.

### Recover an interrupted epoch

When the process dies inside a step, the journal holds that step as `started`, with no result. Nothing tells a dead process from a slow one, so the plan decides by how long the step has been idle:

<!-- include: examples/docs/orchestration/durable-runs/interrupted.ts#L37-L56 -->
```ts
export async function main() {
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  await crash(journal);
  const task = { taskId: "order-A-1042", epochId: "e1", journal };

  const receipt = await replayOmegaDurableTaskEpoch({ ...task, expectedStepIds: STEP_IDS }); // (1)
  const plan = await planOmegaDurableTaskRecovery({ ...task, expectedStepIds: STEP_IDS }); // (2)
  const knownDead = await planOmegaDurableTaskRecovery({
    ...task,
    expectedStepIds: STEP_IDS,
    staleAfterMs: 0 // (3)
  });
  const redriven = await runOmegaDurableTaskEpoch({ ...task, steps: checkout("up"), takeOverStepIds: knownDead.unsafeStartedStepIds }); // (4)

  console.log(`journal: ${receipt.steps.map((s) => `${s.stepId} ${s.status}`).join(", ")}`);
  console.log(`plan: ${plan.decision} (${plan.recoveryStatus}), next ${plan.nextStepId}`);
  console.log(`plan, process known dead: ${knownDead.decision} (${knownDead.recoveryStatus})`);
  const replayed = redriven.steps.map((s) => `${s.stepId} ${s.replayed ? "replayed" : "ran"}`);
  console.log(`re-drive: ${replayed.join(", ")}`);
  return { receipt, plan, knownDead, redriven };
```

<!-- annotations -->
1. `replayOmegaDurableTaskEpoch` rebuilds the receipt from the journal alone; a `started` or missing expected step reads as failed.
2. By default a step is stale after 300,000 ms idle, so right after a crash the plan says `resume`.
3. Once you know the process is gone, `staleAfterMs: 0`: an interrupted activity then needs a person, as its side effect may have happened.
4. Re-driving with the same journal replays the charge and runs the shipment again, with the same idempotency key. `takeOverStepIds` (here the plan's `unsafeStartedStepIds`) takes over those claims; without it the shipment waits out `claimLeaseMs`. Take a claim over only once its driver has stopped, or both run the step (see [Known issues](../help/known-issues.md#a-durable-task-claim-ends-after-its-lease-even-while-the-step-still-runs)).

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/durable-runs/interrupted.ts -->
```text
journal: charge succeeded, ship failed
plan: resume (ready), next ship
plan, process known dead: needs_review (blocked)
re-drive: charge replayed, ship ran
```

`planOmegaDurableTaskRecovery` decides, in this order:

| Journal state | Decision | Status | Action |
| --- | --- | --- | --- |
| no records | `start` | ready | `queue_epoch` |
| a step failed, and a succeeded step has `rollbackRefs` | `needs_compensation` | degraded | `request_compensation` |
| a step failed, with nothing to undo | `terminal` | blocked | `mark_terminal` |
| an `activity` or `memory_write` step started and stale | `needs_review` | blocked | `request_review` |
| a `compute` step started and stale | `restart` | degraded | `queue_epoch` |
| a step started recently, or expected steps not journaled | `resume` | ready | `queue_epoch` |
| every expected step succeeded or compensated | `terminal` | ready | `mark_terminal` |

`applyOmegaDurableTaskRecoveryPlan` hands the plan's action to a port. `DurableRunRecoveryActionScheduler` turns it into a durable run, paused for a person on `request_review` ([ApplyOmegaDurableTaskRecoveryPlanInput](durable-runs-options.md#applyomegadurabletaskrecoveryplaninput) shows it); `InMemoryOmegaDurableTaskRecoveryActionStore` only records it. The action's key, `omegaDurableTaskRecoveryActionKey`, is the plan id, task, epoch and action; an identical journal re-plans to the same plan id, so callers can check recorded actions under that key.

### Undo with compensation

A failed step after others succeeded makes the plan say `needs_compensation`. `compensateOmegaDurableTaskEpoch` calls your `compensate` for every succeeded step that has `rollbackRefs`, in reverse step order, and journals each as `compensated`, so a second pass finds nothing to undo. Omega cannot refund a card itself: `rollbackRefs` is your reference, and `compensate` your code. [CompensateOmegaDurableTaskEpochInput](durable-runs-options.md#compensateomegadurabletaskepochinput) runs a booking saga.

A `memory_write` step comes with its own compensator, `createOmegaDurableTaskMemoryWriteCompensator`, and `applyOmegaDurableTaskMemoryWriteStep` makes the same governed write outside an epoch: [Governed memory writes](durable-runs-options.md#governed-memory-writes) shows the step, the direct write and their undo.

<details><summary>Source</summary>

The epoch runner: `packages/core/src/durable-task.ts:852-1068`. Replay: `packages/core/src/durable-task.ts:1077-1131`. The key: `packages/core/src/durable-task.ts:2293-2304`. Planning: `packages/core/src/durable-task.ts:1360-1552`. Applying: `packages/core/src/durable-task.ts:1561-1604`, `packages/core/src/runs.ts:1623-1685`, `packages/core/src/runs.ts:2203-2205`, `packages/core/src/durable-task.ts:2334-2342`. Compensation: `packages/core/src/durable-task.ts:2215-2291`. The journal's transitions: `packages/core/src/durable-task-journal-store.ts:670-782`.

</details>

## The runtime journal

An epoch journals steps you write. To journal the tool calls of one agent run instead, give `runAgent`, `createOmega` or the runtime a `journal`: a repeated call with the same arguments under the same run id is answered from the journal, not run again. [Crash recovery: `journal`](../components/runtime-and-context-options.md#crash-recovery-journal) documents it, and [Durability](../concepts/durability.md) shows it after a restart. A journal's `runId` names one logical run: share it only across that run's resumes. A default journal (`setDefaultToolJournal`, `OMEGA_TOOL_JOURNAL_DIR`) keys each run separately: only a resume of that run replays its tool results.

A graph workflow `tool` node journals its calls the same way: see [Tool nodes in a graph workflow](durable-runs-options.md#tool-nodes-in-a-graph-workflow).

## How it behaves under failure

| What fails | Durable run | Journaled epoch |
| --- | --- | --- |
| The agent or a step throws | the run is `failed`, with the error; the CLI worker exits 2 | the step is `failed` and the epoch stops; the plan says `needs_compensation` or `terminal` |
| The worker process is killed | the run stays `running`; stale recovery runs it again after its latest saved tool turn | the step stays `started` and claimed; the plan says `resume`, then `needs_review` or `restart` once stale; a re-drive runs it after `claimLeaseMs`, or at once with `takeOverStepIds` |
| Two workers race | a claim is atomic; the loser takes another run | a claim on the step's `started` record is atomic; the loser gets a failed receipt and does not run it; after `claimLeaseMs`, or with `takeOverStepIds`, another driver can take it over, and of two that take it over one wins |
| A run is cancelled while running | the record says `cancelled`; the runtime call is aborted, and a tool that ignores the abort signal finishes its work unobserved | |
| A run outlives its deadline | the runtime call is aborted and the run is `failed`, with the deadline in `error` | |
| A re-run's compute step returns a different result | | the epoch rejects with `Omega durable-task journal transition conflict for <key>: cannot replace succeeded with succeeded.` |
| A step's input changes under the same key | | an activity that succeeded replays its old result; a compute step, or a step left started, rejects with `journal identity conflict` |
| A failed epoch is run again | | the failed step's save throws `cannot replace failed with started`; use a new `epochId` |

`dispatch` and `dispatchNext` resolve with the record whatever the agent did: an error inside the run becomes `status: "failed"` and `error`. When another worker or a `cancel` already ended the run, the late result is dropped and the stored record is returned. The operations that take a run id throw `Durable run not found: <id>` for an unknown one. `claim` throws `DurableRunClaimError` for a run that is running or final.

<details><summary>Source</summary>

`packages/core/src/runs.ts:168-180`, `packages/core/src/runs.ts:930-1147`, `packages/core/src/runs.ts:1261-1321`, `packages/core/src/runs.ts:2243-2253`. The epoch's rejections: `packages/core/src/durable-task.ts:1033-1054`, `packages/core/src/durable-task-journal-store.ts:670-725`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - A run the controller drives pauses at its next committed tool turn or epoch step. A run that finishes first, a run you drive after claim, and a request whose attempt is requeued first do not pause. A pause at a turn too large to save resumes from the stored input ([details](../help/known-issues.md#a-running-run-pauses-only-in-an-epoch-the-controller-runs)).
> - A caller signal is process-local: only the controller that submitted the run sees it. Use `cancel(id)` from another process.
> - Stale recovery resumes after the latest saved tool turn, or from the stored input without one: delivery is at least once. [Details](../help/known-issues.md#stale-run-recovery-restarts-from-scratch)
> - A step running when the process died runs again on re-drive (after its claim, or with `takeOverStepIds`): only succeeded steps are replayed.
> - Nothing plans, applies or re-drives epochs for you: call these functions from your own worker or cron job.
> - SQLite run stores and journals keep inputs and outputs unencrypted. [Details](../help/known-issues.md#plain-text-run-stores)

## Related

<!-- cards -->
- [Run background jobs](../how-to/workflows/run-background-jobs.md): queue runs and drain them with workers.
- [Make side effects idempotent](../how-to/workflows/make-side-effects-idempotent.md): a saga with compensation.
- [Scale out workers](../how-to/workflows/scale-out-workers.md): several workers on one store.
- [Cookbook 40](../../../examples/cookbook/40-background-job-queue/README.md): three workers on one store, and a worker killed mid-run.
- [Cookbook 42](../../../examples/cookbook/42-payment-saga/README.md): a checkout killed mid-call, a recovery plan and compensation.
<!-- /cards -->

## Next steps

<!-- cards -->
- [Durable run options](durable-runs-options.md): every option of workers, runs, epochs, recovery and journals.
- [Scheduling and queues](scheduling-and-queues.md): queue runs on a schedule, and share a work queue between tenants.
- [Workflows](workflows.md): graphs of steps that checkpoint as they go.
- [Governed processes](governed-processes.md): budgets and crash bookkeeping for one agent process.
<!-- /cards -->
