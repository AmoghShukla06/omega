# Change a cron and run it on demand
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/deploy/cron-change-run applies-to=sdk -->

Change a scheduled run's request, pause its schedule, run it on demand with an idempotency key, and resume it from TypeScript.

<a id="change-a-cron-and-run-it-now"></a>

## When to use

- A cron should use a different schedule, time zone, input or metadata.
- You want to start its saved request without waiting for the next scheduled firing.

## When not to use

- You need schedule syntax, deployment-token behavior or the full API: read [Crons](../../deploy/crons.md).
- You only need a one-off run: [Call a deployed agent from code](../../deploy/connect-to-a-deployment.md).

## Before you start

- A deployment URL and token, and the [TypeScript client](../../deploy/connect-to-a-deployment.md).
- An existing cron ID. The runnable example creates a cron for the keyless support-bot's `support` entry so it can be tried independently.
- Permission to read the cron (`runs:read`) and change it (`runs:update`). Editing input or metadata or starting a manual run also requires the cron's run-creation permissions: `runs:create` without a selected thread, or `threads:create_run` on its selected thread. With `newThread: true`, it additionally requires `threads:create` and `threads:create_run` (and `threads:delete` with `onRunCompleted: "delete"`).
- Permission to delete crons (`runs:delete`) when running `main`: its refusal helpers delete their disposable crons in `finally`.

<details><summary>Source</summary>

Support-bot's keyless entry: `examples/docs/deploy/omega-deploy/support-bot/agent.ts:1-10`. Read and update authorization: `packages/agent-server/src/serve/crons.ts:348-351`. Run-creation authorization for changes: `packages/agent-server/src/serve/crons.ts:599-626`; for a manual run: `packages/agent-server/src/serve/crons.ts:666-683`. Cron deletion authorization: `packages/agent-server/src/serve/crons.ts:352`. Disposable-cron cleanup: `examples/docs/how-to/deploy/cron-change-run/cron-change-run.ts:60-62`, `examples/docs/how-to/deploy/cron-change-run/cron-change-run.ts:86-88`.

</details>

The [Python client](../../deploy/connect-from-python.md) has the same calls: `connect`, `client.crons.create`, `client.crons.update`, `client.crons.pause`, `client.crons.run`, `client.crons.get`, `client.crons.resume`, `client.crons.delete` and `client.runs.join`, with the snake_case `idempotency_key` option for `client.crons.run`. See the tested Python example at [examples/docs/how-to/deploy/cron-change-run/cron_change_run.py](../../../../examples/docs/how-to/deploy/cron-change-run/cron_change_run.py).

<details><summary>Source</summary>

Python connection: `sdks/python/omega_client/src/omega_client/__init__.py:3381-3382`. Cron creation: `sdks/python/omega_client/src/omega_client/__init__.py:2949-2978`. Cron get, update, run, pause, resume and delete: `sdks/python/omega_client/src/omega_client/__init__.py:3106-3185`. Run joining: `sdks/python/omega_client/src/omega_client/__init__.py:2609-2623`. Python example test: `examples/docs/how-to/deploy/cron-change-run/cron-change-run.test.ts:159-191`.

</details>

## Steps

The functions take a connected client and a cron ID. Use your existing ID, or run `main` to create a separate example cron and run all the steps.

<!-- steps -->
### Choose a cron

Use an existing cron ID, or create the example reminder. The example changes an annual reminder from January in UTC to July in New York.

<!-- include: examples/docs/how-to/deploy/cron-change-run/cron-change-run.ts#L2-L13 -->
```ts
import { connect, RemoteAgentError, type RemoteAgentClient } from "@omega/sdk";

// Step 1: create an annual reminder, or use the id of a cron you already own.
export async function createCron(client: RemoteAgentClient) {
  return client.crons.create({
    entry: "support",
    schedule: "0 0 1 1 *",
    timezone: "UTC",
    input: "Where is order 7?",
    metadata: { topic: "orders", legacy: true }
  });
}
```

### Change the saved request

Supply the schedule, IANA time zone, input and metadata together. Input and metadata **replace** their saved values; they do not merge. Changing the schedule or time zone recomputes the next scheduled time from the time of the update. The returned cron view omits input and metadata.

<!-- include: examples/docs/how-to/deploy/cron-change-run/cron-change-run.ts#L15-L23 -->
```ts
// Step 2: replace the schedule, time zone, input and metadata in one update.
export async function changeCron(client: RemoteAgentClient, cronId: string) {
  return client.crons.update(cronId, {
    schedule: "0 9 1 7 *",
    timezone: "America/New_York",
    input: "Where is order 42?",
    metadata: { topic: "shipping" } // Replaces metadata; "legacy" is not retained.
  });
}
```

### Pause scheduled firings

Pause before trying the request manually. A paused cron shows `nextRunAt: null`; this does not prevent an explicit run-now request.

<!-- include: examples/docs/how-to/deploy/cron-change-run/cron-change-run.ts#L25-L28 -->
```ts
// Step 3: pause scheduled firings. The view shows nextRunAt: null while paused.
export async function pauseCron(client: RemoteAgentClient, cronId: string) {
  return client.crons.pause(cronId);
}
```

<a id="run-now-with-an-idempotency-key"></a>
### Run on demand with an idempotency key

`crons.run` starts one background run using the saved request. The SDK sends `Idempotency-Key` from `idempotencyKey`. Keep the same key when retrying the same operation: while the key is valid, a retry returns the same run, not a second one. If the first request is still starting, a retry can return 409 `idempotency_in_flight`; retry shortly with the same key. A new intentional run needs a new key.

Run-now does **not** resume the cron or change its schedule state or firing history: `paused`, `nextRunAt`, `lastRunAt`, `lastRunId` and `lastSkippedAt` keep their values. Its returned run ID identifies the manual run; `lastRunId` does not.

<!-- include: examples/docs/how-to/deploy/cron-change-run/cron-change-run.ts#L30-L40 -->
```ts
// Step 4: start once now, even paused; retry the same request with the same key.
export async function runNow(
  client: RemoteAgentClient, cronId: string, key = "support-reminder-now-1"
) {
  const run = await client.crons.run(cronId, { idempotencyKey: key });
  const replay = await client.crons.run(cronId, { idempotencyKey: key });
  // Run-now starts a background run. Join it to read the completed result.
  const finished = await client.runs.join(run.id);
  const after = await client.crons.get(cronId);
  return { run, replay, finished, after };
}
```

### Resume the schedule

Resume a paused cron when scheduled firings should continue. This computes the next scheduled time from the time of resumption, rather than replaying missed firings. Resuming an already active cron has no effect.

<!-- include: examples/docs/how-to/deploy/cron-change-run/cron-change-run.ts#L42-L45 -->
```ts
// Step 5: resume scheduled firings; run-now itself did not resume or reschedule them.
export async function resumeCron(client: RemoteAgentClient, cronId: string) {
  return client.crons.resume(cronId);
}
```

### Run the steps

The example reads `OMEGA_URL` and `OMEGA_TOKEN`. Its two refusal helpers, `refuseDeletedThread` and `refuseChangedInput`, exercise the first two errors below using separate disposable crons. They are steps 6 and 7 in `cron-change-run.ts`. Each invocation creates a main reminder cron and leaves it resumed; keep its returned ID if you want to pause or delete it afterward.

<!-- include: examples/docs/how-to/deploy/cron-change-run/cron-change-run.ts#L91-L106 -->
```ts
// Step 8: connect and run the steps. The main reminder is left resumed.
export async function main(
  url = process.env.OMEGA_URL ?? "", token = process.env.OMEGA_TOKEN ?? ""
) {
  const client = connect(url, { token });
  const created = await createCron(client);
  const changed = await changeCron(client, created.id);
  const paused = await pauseCron(client, created.id);
  const now = await runNow(client, created.id);
  const resumed = await resumeCron(client, created.id);
  const unavailable = await refuseDeletedThread(client);
  const conflict = await refuseChangedInput(client);
  return { created, changed, paused, now, resumed, unavailable, conflict };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main()));
```

<!-- /steps -->

<details><summary>Source</summary>

Waiting for the run: `packages/sdk/src/remote/client.ts:1103-1105`. Connecting: `packages/sdk/src/remote/client.ts:204-206`. TypeScript cron calls: `packages/sdk/src/remote/client.ts:1778-1902`; idempotency header: `packages/sdk/src/remote/client.ts:1898`, `packages/sdk/src/remote/client.ts:2199-2201`; create and update fields: `packages/sdk/src/remote/types.ts:1549-1656`; the run, pause and resume contracts: `packages/sdk/src/remote/types.ts:3325-3329`. Updates replace saved values and recompute scheduling when changing schedule/time zone or resuming a paused cron: `packages/studio/src/runs/crons.ts:195-210`, `packages/studio/src/runs/crons-shared.ts:87-140`. The cron view omits input and metadata and shows no next run while paused: `packages/studio/src/runs/crons.ts:431-444`. Manual and scheduled starts use the same saved request: `packages/agent-server/src/serve/crons.ts:167-195`, `packages/agent-server/src/serve/crons.ts:693-695`. Manual keys are scoped to the cron: `packages/agent-server/src/serve/crons.ts:286-294`. Background response, pause independence and a schedule/history that stay the same: `packages/agent-server/src/serve/crons.ts:693-707`. Key replay, in-flight retries and conflicts: `packages/studio/src/threads/idempotency.ts:89-125`.

</details>

## Check that it works

The test starts a real `omega serve` of support-bot on 127.0.0.1, behind a test token's digest, with no model API key. It runs both examples against that server and checks the updated request, pause, replay, preservation of scheduling fields, resume and the refusals below. This is a deterministic echo-model integration test, not a live-provider result.

<!-- verified-by: examples/docs/how-to/deploy/cron-change-run/cron-change-run.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts \
  --test examples/docs/how-to/deploy/cron-change-run/cron-change-run.test.ts
```

## If something goes wrong

- **409 `cron_run_unavailable`.** The cron has `newThread: true` and `onRunCompleted: "delete"`. Manual runs write no scheduled-firing cleanup record, so run-now refuses this combination and starts nothing. Permissions are checked first, so a caller without `threads:delete` gets `forbidden` instead. Let it fire on schedule, or call `update` with `onRunCompleted: "keep"`; `update` cannot change `newThread`.
- **422 `idempotency_conflict`.** The same key was already used with different input or metadata. After changing the request, use a new key for the new operation.
- **403 `forbidden`.** Permission to update a schedule alone is not enough to change input or metadata, or start a run. Check the run-creation permissions above. The status comes from the deployment's policy, so it is usually 403. A policy that hides the cron returns the same 404 as an unknown cron.

<details><summary>Source</summary>

The cleanup refusal, checked after permissions: `packages/agent-server/src/serve/crons.ts:684-692`. Allowed update fields: `packages/sdk/src/remote/types.ts:1627-1656`, `packages/sdk/src/remote/client.ts:1827-1828`. Different-request key conflict: `packages/studio/src/threads/idempotency.ts:89-94`, `packages/studio/src/threads/idempotency.ts:112-115`. Permission refusals, with the policy's status, and hidden crons: `packages/agent-server/src/serve/crons.ts:614-624`, `packages/agent-server/src/serve/crons.ts:804-811`.

</details>

## Related

<!-- cards -->
- [Crons](../../deploy/crons.md): schedules, lifecycle, permissions and API reference.
- [Call a deployed agent from code](../../deploy/connect-to-a-deployment.md): connect and inspect runs.
- [Connect from Python](../../deploy/connect-from-python.md): the Python client.
<!-- /cards -->
