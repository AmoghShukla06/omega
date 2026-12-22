# Schedule a nightly agent
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/workflows/hw2/schedule-a-nightly-agent.ts evidence=ci-replay applies-to=sdk,cli -->

Run an agent once a night from cron, so each night runs once however often cron fires.

## When to use

- **A digest or report every night** ([steps](#steps)).
- **Cron may fire twice or late,** and each night must run once ([Write the tick](#write-the-tick)).
- **You need a record of every night's run** ([Check that it works](#check-that-it-works)).

## When not to use

- **The run is triggered by an event,** not a time ([Run background jobs](run-background-jobs.md)).
- **Every few seconds.** A long-lived worker loop fits better ([Scale out workers](scale-out-workers.md)).

## Before you start

- A built checkout. The check below needs no key: it replays recorded replies on a pinned clock.
- Read [Scheduling and queues](../../orchestration/scheduling-and-queues.md) for how a schedule decides it is due, and [Run background jobs](run-background-jobs.md) for durable runs and workers.

## Steps

<!-- steps -->
### Describe the agent and its schedule

The schedule says how often the task runs and when it last ran. Keep it in `nightly.schedule.json`, with these fields; the example's `main` writes this one when the file is missing.

<!-- include: examples/docs/how-to/workflows/hw2/schedule-a-nightly-agent.ts#L4-L38 -->
```ts
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DurableRunController,
  DurableRunDueTaskScheduler,
  DurableRunWorker,
  SqliteDurableRunStore,
  createOmega,
  createProviderFromModel,
  runDueOmegaDurableTaskSchedules,
  tool,
  type DurableRunRecord,
  type OmegaDurableTaskSchedule
} from "@omega/core";

// Step 1: the agent, and the schedule you keep in a file.
export const readAlerts = tool({
  name: "read_alerts",
  description: "Read the alerts raised since a time.",
  inputSchema: { since: "string" },
  execute: ({ since }: { since: string }) => ({ since, alerts: ["db-2 disk at 91%"] })
});
export const digest = {
  id: "nightly-digest",
  name: "Nightly digest",
  instructions: "Read the alerts with read_alerts, then summarize them in three bullet points.",
  model: "openai:gpt-4o-mini",
  tools: ["read_alerts"]
};
export const schedule: OmegaDurableTaskSchedule = {
  scheduleId: "nightly-digest",
  taskId: "digest",
  cadence: "daily", // (1)
  lastRunAt: "2026-09-24T02:00:00.000Z" // (2)
};
```

<!-- annotations -->
1. Due once `lastRunAt` plus 24 hours has passed. `hourly`, `weekly` and a custom `intervalMs` work the same way.
2. The night the schedule last ran. It anchors every later night at 02:00 UTC.

### Write the tick

One tick queues the night's run if due and not already queued, then runs whatever is queued, all in one durable-run store.

<!-- include: examples/docs/how-to/workflows/hw2/schedule-a-nightly-agent.ts#L40-L65 -->
```ts
// Step 2: one tick: queue the night's run if it is due, then run what is queued.
export async function tick(dir: string, now = new Date().toISOString()) {
  const scheduleFile = join(dir, "nightly.schedule.json");
  const current = JSON.parse(readFileSync(scheduleFile, "utf8")) as OmegaDurableTaskSchedule;
  const store = await SqliteDurableRunStore.open(join(dir, "runs.sqlite"));
  try {
    const app = createOmega({
      providers: [createProviderFromModel("openai:gpt-4o-mini")],
      tools: [readAlerts]
    });
    const controller = new DurableRunController({ runtime: app.runtime, store });
    const queue = new DurableRunDueTaskScheduler({ // (1)
      controller,
      resolveRun: (plan) => ({
        agent: digest,
        input: { input: `Write the digest of the alerts since ${plan.dueState.lastRunAt}.` }
      })
    });
    const due = await runDueOmegaDurableTaskSchedules({ schedules: [current], queue, now }); // (2)
    const drained = await new DurableRunWorker({ controller, workerId: "nightly" }).run();
    const lastRunAt = advanceSchedule(scheduleFile, current, drained.runs);
    return { due, drained, lastRunAt };
  } finally {
    store.close();
  }
}
```

<!-- annotations -->
1. Turns a due plan into a durable run. Before submitting, it looks for a run carrying the key `<scheduleId>::<taskId>::<epochId>`, checking for an existing run record.
2. Plans every schedule at `now`. A night's epoch is named after the time it fell due, such as `digest-20260925T020000Z`, so every tick in that night names the same epoch.

### Move `lastRunAt` forward

Nothing updates the schedule for you. After the drain, move `lastRunAt` to the due time of the newest night that ran, which each queued run carries in its metadata.

<!-- include: examples/docs/how-to/workflows/hw2/schedule-a-nightly-agent.ts#L67-L82 -->
```ts
// Step 3: move lastRunAt to the due time of the newest night that finished.
function advanceSchedule(
  file: string,
  current: OmegaDurableTaskSchedule,
  runs: readonly DurableRunRecord[]
) {
  const dueTimes = runs
    .filter((run) => run.metadata?.durableTaskScheduleId === current.scheduleId) // (1)
    .map((run) => run.metadata?.durableTaskScheduleDueState as { nextRunAt?: string })
    .flatMap((state) => (state?.nextRunAt !== undefined ? [state.nextRunAt] : []))
    .sort();
  const newest = dueTimes.at(-1);
  if (newest === undefined || newest <= (current.lastRunAt ?? "")) return current.lastRunAt;
  writeFileSync(file, `${JSON.stringify({ ...current, lastRunAt: newest }, null, 2)}\n`); // (2)
  return newest;
}
```

<!-- annotations -->
1. Only runs this schedule queued. Their `durableTaskScheduleDueState.nextRunAt` is the night's due time, not the time the tick ran, so a late tick does not shift the schedule.
2. The file is the tick's only memory between cron calls.

It moves on after a failed night too, so a failed night is not retried; left behind, `lastRunAt` would requeue it up to `maxAttempts` (3) times.

### Initialize and run the tick

<!-- include: examples/docs/how-to/workflows/hw2/schedule-a-nightly-agent.ts#L84-L99 -->
```ts
// What cron runs: one tick per call, at the real time. The check passes a pinned clock instead.
export async function main(dir = ".", clock: readonly string[] = [new Date().toISOString()]) {
  const file = join(dir, "nightly.schedule.json");
  if (!existsSync(file)) writeFileSync(file, `${JSON.stringify(schedule, null, 2)}\n`);
  const ticks = [];
  for (const now of clock) {
    const { due, drained, lastRunAt } = await tick(dir, now);
    const ran = drained.runs.map((run) => `${run.metadata?.durableTaskEpochId} ${run.status}`);
    console.log(`${now.slice(5, 16).replace("T", " ")}  ${due.records[0]!.dueReason.padEnd(16)}  ` +
      `queued ${due.counts.queued}  ran ${ran.join(", ") || "nothing"}  lastRunAt ${lastRunAt}`);
    ticks.push({ due, drained, lastRunAt });
  }
  return ticks;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
```
<!-- /steps -->

Then call the tick from cron every 15 minutes, so a missed 02:00 run is caught at the next tick; `flock -n` skips a tick while the previous one runs:

| Part | Value |
| --- | --- |
| Schedule | `*/15 * * * *` |
| Command | `cd /srv/digest && flock -n .tick.lock node tick.js /srv/digest >> tick.log 2>&1` |

Compile all four blocks into `tick.js`; it ticks once at the current time. No test runs cron; the check below ticks at cron's times.

<details><summary>Source</summary>

The schedule, its intervals and epoch names: `packages/core/src/durable-task.ts:382-406`, `packages/core/src/durable-task.ts:1141-1148`, `packages/core/src/durable-task.ts:2543-2558`, `packages/core/src/durable-task.ts:2608-2616`. Due or not: `packages/core/src/durable-task.ts:1184-1248`. The drain: `packages/core/src/durable-task.ts:1257-1343`. The key and the duplicate check: `packages/core/src/durable-task.ts:1346-1352`, `packages/core/src/runs.ts:1705-1775`. What a queued run carries: `packages/core/src/runs.ts:2186-2213`.

</details>

## Check that it works

The check ticks four times on a pinned clock: before, at and after 02:00 on 25 September, then at 02:00 the next night:

<!-- verified-by: examples/docs/how-to/workflows/hw2/schedule-a-nightly-agent-check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/workflows/hw2/schedule-a-nightly-agent-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/workflows/hw2/schedule-a-nightly-agent-check.ts -->
```text
09-25 01:45  not_due           queued 0  ran nothing  lastRunAt 2026-09-24T02:00:00.000Z
09-25 02:00  interval_elapsed  queued 1  ran digest-20260925T020000Z succeeded  lastRunAt 2026-09-25T02:00:00.000Z
09-25 02:15  not_due           queued 0  ran nothing  lastRunAt 2026-09-25T02:00:00.000Z
09-26 02:00  interval_elapsed  queued 1  ran digest-20260926T020000Z succeeded  lastRunAt 2026-09-26T02:00:00.000Z
```

Each night ran once, at the first tick after 02:00, and `lastRunAt` moved to 02:00 that night, not to the tick's time. The tests also cover a failed night.

## Variations

<!-- tabs -->
<!-- tab: From the CLI -->
For a spec-file agent the CLI worker serves, cron can call the CLI. `omega durable-task schedule-plan` shows whether a schedule is due, `omega durable-task due-run` queues the night, and `omega worker` runs it. Copy [`digest.agent.json`](../../../../examples/docs/orchestration/scheduling-and-queues/digest.agent.json) and [`nightly.schedule.json`](../../../../examples/docs/orchestration/scheduling-and-queues/nightly.schedule.json) to the repository root:

<!-- verified-by: examples/docs/orchestration/scheduling-and-queues/cli-transcript.test.ts -->
```bash
node packages/cli/dist/index.js durable-task schedule-plan --schedule-id nightly --task-id digest \
  --cadence daily --last-run-at 2026-09-24T02:00:00.000Z
node packages/cli/dist/index.js durable-task due-run --spec digest.agent.json \
  --schedule-file nightly.schedule.json --input-template "Write the digest for {epochId}." \
  --run-store runs.sqlite
node packages/cli/dist/index.js worker --run-store runs.sqlite --max-runs 10
```

`due-run` does not move `lastRunAt` either: update the schedule file nightly. [Cookbook 41](../../../../examples/cookbook/41-nightly-scheduled-agent/README.md) wraps these commands in a tick that does. [Schedules from cron](../../orchestration/scheduling-and-queues.md#schedules-omega-durable-task-from-cron) lists every flag.
<!-- tab: Rerun a failed night -->
Pass `force: true` to `runDueOmegaDurableTaskSchedules` (`--force` on `due-run`). The schedule is due whatever its cadence, and the epoch is named after the current time, so it is a new run rather than a repeat of the failed one.
<!-- /tabs -->

## If something goes wrong

- **Every tick reports `interval_elapsed` but queues nothing.** The night's epoch is already in the store and `lastRunAt` did not move past it. Move `lastRunAt` on, then check that night's run in the store.
- **A night's run stays `running` after a tick was killed.** The next tick's worker takes it back only with `recoverStaleAfterMs` set above the night's longest run: see [Scale out workers](scale-out-workers.md).
- **The night's run is `failed`.** Read its `error` from the store, as in [Run background jobs](run-background-jobs.md#read-the-outcome). [Workflows and durable runs](../../help/troubleshooting/workflows-and-durable-runs.md) lists the common errors.

> [!WARNING]
> **Limits.**
> - Omega does not call the tick on a clock: cron, a systemd timer or your platform's scheduler does.
> - A daily cadence is a fixed 24 hours from `lastRunAt`, in UTC. It has no cron expressions and does not follow daylight-saving changes.
> - After downtime, each tick runs one missed night. To skip the missed nights, move `lastRunAt` forward yourself.

<details><summary>Source</summary>

A night that stays queued: `packages/core/src/runs.ts:1736-1774`. A running run is recovered only by a worker with `recoverStaleAfterMs`: `packages/core/src/runs.ts:1325-1328`. Due once per interval, one night per plan: `packages/core/src/durable-task.ts:1232-1248`. `force`: `packages/core/src/durable-task.ts:1196-1204`. The cadences: `packages/core/src/durable-task.ts:70`.

</details>

## Related

<!-- cards -->
- [Scheduling and queues](../../orchestration/scheduling-and-queues.md): cadences, due reasons, and the CLI commands.
- [Scheduling and queue options](../../orchestration/scheduling-and-queues-options.md#rundueomegadurabletaskschedulesinput): every option of the drain and the queue port.
- [Run background jobs](run-background-jobs.md): durable runs, workers and reading results.
- [Cookbook 41](../../../../examples/cookbook/41-nightly-scheduled-agent/README.md): two simulated nights through the CLI, with a worker host that is down.
<!-- /cards -->
