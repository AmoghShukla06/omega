# Subagents and delegated workers
<!-- page: type=core-component status=ready evidence=ci-replay applies-to=sdk,cli -->

A [subagent](../reference/glossary.md#subagent) is an outside program that Omega runs as a worker: a coding-agent CLI, a review bot or any command that reads a task on stdin and prints a result. Read this after [Sandbox](../components/sandbox.md).

> [!TIP]
> Looking for a supervisor with specialist agents, the LangChain and Deep Agents sense of subagents? See [Build a supervisor with specialist agents](../tutorials/supervisor-team.md), or the shorter [Let a model delegate](../how-to/multi-agent/let-a-model-delegate.md). [Supervisor and subagents](../concepts/multi-agent-patterns.md#supervisor-and-subagents) maps those names to Omega.

<!-- glance -->
- **Import:** `import { CommandSubagentRunner, createShellSubagentProfile, SubagentSupervisor } from "@omega/core"`
- **Package:** `@omega/core`; `omega subagent`, `omega agent-mailbox`, `omega workers` and `omega delegated-work` are in the CLI
- **Evidence:** tested in CI; the spawn-tool example runs against fixture responses
- **Run it:** `pnpm docs:snippets --only orchestration/subagents`
- **Errors:** [Societies and subagents](../help/troubleshooting/societies-and-subagents.md)
<!-- /glance -->

Omega starts the program in a sandbox, records the run, and lets you cancel, replay and compare runs. On top of that sit three layers for handing work to such workers and checking what comes back:

| Layer | What it gives you | Surface |
| --- | --- | --- |
| Runs and sessions | Run a command with the task on stdin; supervise sessions in a configured store; replay and compare them | `CommandSubagentRunner`, `SubagentSupervisor`, `omega subagent` |
| Agent mailbox | A message bus with a configurable store between a lead and its workers: deliveries, claim leases, acknowledgements with evidence | `omega agent-mailbox` |
| Worker recovery | A read-only plan for workers that went quiet, and a single re-delivery of their unacknowledged work | `omega workers` |
| Delegated work | Records of a worker's run, its patch, and the review, merge and rest cycle; admission of a coding CLI | `omega delegated-work` |

For agents that run in your process, see [Handoffs and teams](handoffs-and-teams.md) and [Societies](society.md). If you come from LangChain Deep Agents, where a subagent is an in-process agent the main agent calls through a `task` tool, the Omega equivalent is the [`delegate_to_society` tool](society.md#a-society-as-a-tool), or a [handoff](handoffs-and-teams.md) when one agent should take over.

## When to use

- **The worker is a program, not an agent in your process:** a coding CLI, a review bot or a script that reads a task on stdin. See the [smallest example](#smallest-working-example).
- **A lead model should start workers itself:** see [Let a model spawn workers](#let-a-model-spawn-workers).
- **You supervise coding-agent CLIs and want their runs recorded and replayable:** see [Runs, sessions and replay](#runs-sessions-and-replay) and the [Supervise CLI subagents](../../../examples/cookbook/52-supervise-cli-subagents/README.md) recipe.
- **Work is handed over with a lease and must be acknowledged with evidence:** see [Hand work over: omega agent-mailbox](#hand-work-over-omega-agent-mailbox).

## When not to use

- **You want specialist agents in your own process:** use the [`delegate_to_society` tool](society.md#a-society-as-a-tool) or [Build a supervisor with specialist agents](../tutorials/supervisor-team.md). If the parent calls an Omega agent via `createAgentTool`, see [Choose a model for subagents](../components/subagent-model.md#pick-a-policy) to pin, allow-list, or inherit the child model.
- **One agent should take over the conversation:** use a [handoff](handoffs-and-teams.md).
- **Several workers edit one repository in parallel:** add [delegated work](delegated-work.md) on top, for file leases, review and merge.
- **The command needs operating-system isolation:** the local sandbox only confines it to a directory. Run it in a [container sandbox](../components/sandbox.md).

## Smallest working example

A profile says how to launch the worker, and a sandbox decides what it sees. The task goes to the worker's stdin:

<!-- include: examples/docs/orchestration/subagents/smallest-example.ts#L3-L40 -->
```ts
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CommandSubagentRunner,
  createShellSubagentProfile,
  InMemoryTraceSink,
  LocalSandbox
} from "@omega/core";
import { REVIEWER } from "./reviewer.ts";

export async function main() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-subagent-")));
  const profile = createShellSubagentProfile({
    id: "reviewer",
    name: "Code reviewer CLI",
    command: process.execPath, // (1)
    args: ["-e", REVIEWER],
    env: { REVIEW_STYLE: "terse" }, // (2)
    timeoutMs: 10_000
  });
  const sandbox = new LocalSandbox({ mode: "local", root, inheritEnv: false }); // (3)
  const trace = new InMemoryTraceSink();

  const result = await new CommandSubagentRunner().run({
    task: "diff: add retry to upload() // TODO handle 429", // (4)
    profile,
    sandbox,
    trace,
    parent: { agentId: "lead" }
  });
  console.log(`status: ${result.status}, exit ${result.exitCode}`);
  console.log(result.stdout.trimEnd());
  console.log(`trace: ${trace.events.map((event) => event.kind).join(", ")}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
```

<!-- annotations -->
1. Any program. Here, Node running the stand-in reviewer from `reviewer.ts`.
2. The only variables the worker gets besides `PATH`, `HOME` and the temp directories, because the sandbox does not pass the host's environment.
3. `inheritEnv: false` keeps your API keys and other variables away from the worker.
4. Written to the worker's stdin.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/subagents/smallest-example.ts -->
```text
status: succeeded, exit 0
REVIEW diff: add retry to upload() // TODO handle 429
VERDICT changes-requested
style: terse
parent secret visible: no
trace: agent.task.delegated, subagent.started, subagent.finished, agent.task.completed, agent.commitment.updated
```

No model was involved: the worker is an ordinary program. The result carries the status, the exit code, the output and bounded previews as evidence, and the trace records the delegation, the process and the outcome.

## Options

A run takes a `SubagentProfile`, which says how to launch the worker, and a `SubagentRunInput` with the task, the sandbox and the run's own settings. [Subagent options](subagents-options.md) documents every field of these and of the other option types, with a tested example of each:

| Type | Taken by |
| --- | --- |
| [SubagentProfile](subagents-options.md#subagentprofile) | every run, session and spawn tool |
| [SubagentRunInput](subagents-options.md#subagentruninput) | `CommandSubagentRunner.run`, `SubagentSupervisor.start` |
| [CommandSubagentRunnerOptions](subagents-options.md#commandsubagentrunneroptions) | `new CommandSubagentRunner` |
| [SubagentSupervisorOptions](subagents-options.md#subagentsupervisoroptions) | `new SubagentSupervisor` |
| [SubagentSpawnToolOptions](subagents-options.md#subagentspawntooloptions) | `createSubagentSpawnTool`, `createSubagentTools` |
| [SubagentSessionToolOptions](subagents-options.md#subagentsessiontooloptions) | `createSubagentSessionTools` |
| [SubagentSessionReplayOptions](subagents-options.md#subagentsessionreplayoptions) | `createSubagentSessionReplay` |
| [SubagentSessionReplayComparisonOptions](subagents-options.md#subagentsessionreplaycomparisonoptions) | `compareSubagentSessionReplays` |

An external run's time limit is its own `timeoutMs`, else the profile's, else the runner's `defaultTimeoutMs`, which is 120,000 ms unless you set it. A supervised session uses the same precedence, including its configured runner's `defaultTimeoutMs`. The profile's `allowedTools` and `memoryScope` are recorded on the trace; Omega cannot enforce them on a foreign program.

Two caps limit a run's subagents, and both are on by default. `maxDepth` (default 3) limits how deep spawns nest. A subagent started by a subagent is depth 2. `maxConcurrent` (default 20) limits the subagent sessions live at once for one root run. Pass either to `new SubagentSupervisor({ maxDepth, maxConcurrent })`, or to `createSubagentSpawnTool` and `createSubagentTools`; `Infinity` turns a cap off. A spawn past a cap is not run. It is recorded as a refused subagent, and the parent run continues. [Subagent options](subagents-options.md#subagentsupervisoroptions) has the fields and the refusal codes.

<details><summary>Source</summary>

The limit of a run (`packages/core/src/subagents.ts:1047-1065`) and of a session (`packages/core/src/subagents.ts:791-793`); `createShellSubagentProfile` (`packages/core/src/subagents.ts:1266-1292`).

</details>

## Runs, sessions and replay

`CommandSubagentRunner.run` returns when the program ends: `succeeded` on exit 0, `failed` on another exit code, `timed_out` or `cancelled`. A program that cannot start is a `failed` result, not a thrown error.

A `SubagentSupervisor` records runs as sessions in its configured store; without a store option it uses memory:

- `start()` records a `running` session and returns at once, and `wait(id)` resolves when the session ends.
- `cancel(id, reason)` stops the program.
- A `FileSubagentSessionStore` keeps every session in one file that another process, or `omega subagent replay`, can read.

Give `start()` a `trace` and the session's events go there, a spawn refused by `maxDepth` or `maxConcurrent` as one `subagent.refused` event with its code and message. The `subagent_spawn` and `subagent_session_start` tools take the same sink as their `trace` option. When the sink is the app's own, Omega Studio shows a run's sessions under the run's ⋯ > Subagents as a tree: each session's status, task, profile and duration, its own spawns under it, and a refused spawn with its message.

<!-- include: examples/docs/orchestration/subagents/supervisor.ts#L16-L51 -->
```ts
export async function main() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-supervisor-")));
  const store = new FileSubagentSessionStore(join(root, "sessions.json")); // (1)
  const supervisor = new SubagentSupervisor({ store, supervisorId: "review-desk" });
  const sandbox = new LocalSandbox({ mode: "local", root, inheritEnv: false });
  const profile = (id: string, script: string) =>
    createShellSubagentProfile({ id, name: id, command: process.execPath, args: ["-e", script] });
  try {
    const done = await supervisor.start({
      task: "diff: rename helper",
      profile: profile("reviewer", REVIEWER),
      sandbox
    });
    const hung = await supervisor.start({
      task: "diff: big rewrite",
      profile: profile("stuck", "setInterval(() => {}, 1000)"),
      sandbox
    });
    await supervisor.cancel(hung.id, "operator stopped a runaway review"); // (2)
    const finished = await supervisor.wait(done.id);
    const cancelled = await supervisor.wait(hung.id);

    const sessions = await new FileSubagentSessionStore(join(root, "sessions.json")).list(); // (3)
    const comparison = compareSubagentSessionReplays( // (4)
      createSubagentSessionReplay(finished),
      createSubagentSessionReplay(cancelled),
      { maxDurationRegressionMs: 60_000 }
    );
    console.log(`statuses: ${finished.status}, ${cancelled.status}`);
    console.log(`sessions in the store: ${sessions.length}`);
    console.log(`compare: passed=${comparison.passed}, regressed=${comparison.regressed}`);
    return { finished, cancelled, comparison };
  } finally {
    supervisor.dispose();
  }
}
```

<!-- annotations -->
1. One JSON file holds every session this supervisor starts.
2. Records `cancel_requested` and stops the program; the session ends `cancelled`.
3. A new store instance reads what the first one wrote.
4. Diffs two sessions' replays into changes with a severity.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/subagents/supervisor.ts -->
```text
statuses: succeeded, cancelled
sessions in the store: 2
compare: passed=false, regressed=true
```

A status change, such as `succeeded` to `cancelled`, is a `critical` change: it sets `regressed: true` and `passed: false`. Timing counts too: a candidate slower than the baseline by more than `maxDurationRegressionMs` is a `warning` and `regressed: true`, while `passed` stays true, and one faster by more is `duration_improved`. Unset, the tolerance is the larger of 250 ms and 10% of the baseline's duration, so timing noise flags nothing; pass 0 to flag any difference.

`sweepStaleSessions()` marks a supervisor's unfinished sessions `failed` after a restart; it touches only sessions with its own `supervisorId`, so give a restarted supervisor a fixed id. Call `dispose()` when you are done. The store, the runner, the id and the comparison thresholds are in [Subagent options](subagents-options.md#subagentsupervisoroptions).

<details><summary>Source</summary>

The status mapping (`packages/core/src/subagents.ts:1133-1140`); `SubagentSupervisor` (`packages/core/src/subagents.ts:697-854`); the comparison and its timing default (`packages/core/src/subagents.ts:1810-2025`).

</details>

For subagent controls in Omega Studio, see [Subagents in Omega Studio](subagents-studio.md).

## The sandbox and your environment

The sandbox decides what the worker sees. `new LocalSandbox(root)`, like `new LocalSandbox({ mode: "local", root, inheritEnv: false })`, passes only `PATH`, `HOME`, the temp-directory variables and the profile's `env`. `inheritEnv: true` passes your environment through, except the provider credentials Omega knows; any other secret in it goes along. Neither confines what the program reads, writes or connects to; see [Sandbox](../components/sandbox.md).

The CLI paths on this page (`subagent run`, `delegated-work run`, `adapter-run`, `mailbox-run`, `dispatch-run` and `worker-pool`) start the worker from a minimal environment: `PATH`, `HOME`, the temp-directory, locale and terminal variables, and any `--env KEY=value`. `--pass-env NAME` (repeatable) copies one more host variable, such as the worker's API key; `--inherit-env` passes the whole host environment, as releases before this one did. Before a session is saved to `.omega/subagent-sessions.json`, secret values in its free text are replaced with `[redacted]`: the task, the worker's stdout and stderr, the summary, the error and cancel reason, and their previews. The worker's command and arguments lose only secrets of 8 or more characters. Nothing else is rewritten: ids, timestamps, statuses, the working directory and `metadata` (session, supervisor, mailbox, plan and work-item ids, and the workspace path) stay as they are. A value is secret when a part of its variable's name ends in `KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `CREDENTIALS`, `AUTH` or similar (`ANTHROPIC_API_KEY` and `DB_PASSWORD` do, `MAX_TOKENS` does not). A value that reached the worker, through `--inherit-env`, `--pass-env`, `--env` or a manifest's `envVarRefs`, is redacted however short it is; other host values are redacted from 8 characters. Names whose part ends in `SESSION` count only from 8 characters, because short ones are ids and flags.

<details><summary>Source</summary>

The policy is `packages/cli/src/subagent-env-policy.ts:23-39`; the secret names and the values redacted are `packages/cli/src/subagent-env-policy.ts:41-102`, the fields the record redaction touches are `packages/cli/src/subagent-env-policy.ts:104-142`, and the redacting store is `packages/cli/src/subagent-env-policy.ts:166-191`. The commands use them at `packages/cli/src/subagent-command.ts:68-74`, `packages/cli/src/delegated-work-run-command.ts:429-431`, `packages/cli/src/delegated-work-mailbox-run-command.ts:335-337` and `packages/cli/src/delegated-work-adapter-command.ts:171-173`. Verified by `packages/cli/src/subagent-env-policy.test.ts`.

</details>

## Let a model spawn workers

`createSubagentSpawnTool({ profiles })` returns a tool, `subagent_spawn`, that runs a worker in the agent's sandbox. `createSubagentTools` adds `subagent_result`, and `createSubagentSessionTools` adds tools to start, watch, replay and cancel supervised sessions. The spawn tool is marked high risk, so every call needs a decision from `approveTool`:

<!-- include: examples/docs/orchestration/subagents/spawn-tool.ts#L9-L42 -->
```ts
export async function main() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-spawn-")));
  const reviewer = createShellSubagentProfile({
    id: "reviewer",
    name: "Code reviewer CLI",
    command: process.execPath,
    args: ["-e", REVIEWER]
  });
  const spawn = createSubagentSpawnTool({ profiles: [reviewer] }); // (1)

  const result = await runAgent(
    {
      name: "Lead",
      instructions: "Have the reviewer check each diff, then report its verdict.",
      model: "openai:gpt-4o-mini",
      tools: [spawn],
      sandbox: { mode: "local", root, inheritEnv: false } // (2)
    },
    "Review: diff: rename helper to formatPrice",
    {
      approveTool: (request) => { // (3)
        const known = request.arguments.profileId === "reviewer";
        if (known) return { approved: true };
        return { approved: false, reason: "Only the reviewer profile may run." };
      }
    }
  );
  for (const call of result.toolResults) {
    const content = call.content as { status?: string; approval?: string; reason?: string };
    console.log(`${call.name}: ${content.status ?? `${content.approval}, ${content.reason}`}`);
  }
  console.log(`answer: ${result.content}`);
  return result;
}
```

<!-- annotations -->
1. The profiles the model may name by `profileId`.
2. The tool runs in this sandbox; with the default `{ mode: "none" }` every spawn fails.
3. Approves a call only when it names the reviewer profile.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/subagents/spawn-tool-output.ts -->
```text
subagent_spawn: succeeded
subagent_spawn: rejected, Only the reviewer profile may run.
answer: The reviewer approved the rename.
```

The model asked for two spawns: one through the reviewer profile, and one with a command of its own. The handler refused the second; had it approved, the tool would have refused it too, because a tool given `profiles` runs only those profiles unless `allowInlineCommands` says otherwise. Without an `approveTool` handler, every spawn is refused. The tool's `approval` option replaces that policy, and `{ mode: "never" }` runs every call the tool accepts with no check; see [SubagentSpawnToolOptions](subagents-options.md#subagentspawntooloptions).

<details><summary>Source</summary>

The tool, its annotations and its default approval policy (`packages/core/src/subagents.ts:1170-1241`); how a call becomes a profile (`packages/core/src/subagents.ts:2512-2549`).

</details>

## omega subagent

| Command | What it does |
| --- | --- |
| `omega subagent run --command <cli> [--arg <value>]… --task "…"` | Runs the command once with the task on stdin, and exits 0 only when it succeeded. `--arg` passes one argument each, with no shell, and takes the next word as it is (even `--max-depth`); `--arg=<value>` also works. `--task-file`, `--cwd`, `--env`, `--stdin`, `--timeout-ms` and `--profile-id` are also taken. |
| `omega subagent run … [--store <file>] [--no-record-session]` | The run goes through a supervisor and its session is saved to `.omega/subagent-sessions.json`, or to `--store`. `--no-record-session` runs without saving. |
| `omega subagent run … [--max-depth <n\|Infinity>] [--max-concurrent <n\|Infinity>]` | Changes the depth cap (default 3, carried between processes by `OMEGA_SUBAGENT_DEPTH`) and the concurrency cap (default 20 live sessions per process) for this run. A refusal prints the flag to use first, and `--json` adds a `fix` object. |
| `omega subagent list [--store <file>] [--status <status>] [--json]` | Prints one line per saved session, so a run can be found again by its id. |
| `omega subagent replay <sessionId> [--store <file>]` | Prints the session's replay timeline, reading the same default store. |
| `omega subagent replay-compare --baseline <id> --candidate <id> --store <file> [--check]` | Compares two sessions. `--check` exits 1 when the comparison did not pass, which makes it a CI gate; `--max-duration-regression-ms` sets the timing tolerance. |

Every flag is in the [CLI reference](../reference/cli.md#omega-subagent).

## Hand work over: omega agent-mailbox

`omega agent-mailbox` keeps sessions between a lead and its workers in one JSON store, `.omega/agent-mailboxes.json` unless `--store` names another:

| Command | What it does |
| --- | --- |
| `omega agent-mailbox open --objective "…" --participant <role>:<agent-id> …` | Opens a session. Its policy flags are enforced: `--max-pending N` refuses a send past N queued deliveries, `--allowed-intent` (repeatable) refuses any other intent, `--claim-lease-ms` is a claim's lease when it sets no `--lease-ms`, `--max-attempts N` dead-letters a delivery after N claims, and `--require-ack` refuses `close` and `archive` while a delivery owes its acknowledgement. |
| `omega agent-mailbox send <sessionId> --from <id> --to <id> --intent <intent> --content "…" [--caller <id>]` | Queues a delivery. A lead delegates with `--intent delegation`; a worker reports with `--intent status`. |
| `omega agent-mailbox claim <sessionId> --to <id> [--claimer <id>] [--caller <id>] [--lease-ms N]` | Hands the next delivery to a worker under a lease: `--lease-ms`, else the session's `--claim-lease-ms`, else 300,000 ms. |
| `omega agent-mailbox ack <deliveryId> --by <id> [--caller <id>] [--status …] [--evidence-ref …]` | Closes a delivery: `received`, `handled`, `declined`, `blocked` or `failed`. |
| `omega agent-mailbox deliveries`, `omega agent-mailbox delivery`, `omega agent-mailbox list`, `omega agent-mailbox get`, `omega agent-mailbox close` | Read and close. |

From code, `FileAgentMailboxStore` reads and writes the same file, and `InMemoryAgentMailboxStore` keeps a mailbox in one process. [Agent mailbox options](agent-mailbox-options.md) documents every field of their sessions, deliveries, claims and acknowledgements, with a tested example of each.

<details><summary>Source</summary>

The default store (`packages/cli/src/agent-mailbox-command.ts:423`), the lease (`packages/core/src/agent-mailbox.ts:1025`) and the session policy's default lease (`packages/core/src/agent-mailbox-policy.ts:245-251`).

</details>

## Recover a worker that died

A lead delegates a fix through the mailbox; the worker claims it, reports progress and dies. From the [Supervise CLI subagents](../../../examples/cookbook/52-supervise-cli-subagents/README.md) recipe:

<!-- include: examples/cookbook/52-supervise-cli-subagents/index.mjs#L134-L172 -->
```js
// 6. A lead delegates through the mailbox; the worker claims the work, reports progress, and dies.
export function recoverCrashedWorker({ dir = tempDir("omega-cookbook-52-mbx-"), now = Date.now() } = {}) {
  const mailbox = ["--store", "mailboxes.json", "--json"];
  const step = (args) => omega(args, { cwd: dir });
  const opened = step(["agent-mailbox", "open", "--objective", "Fix the flaky upload test", "--participant", "main:agent:main", "--participant", "worker:agent:worker", "--worker", "agent:worker", ...mailbox]);
  const session = opened.json.session.id;
  const delegation = step(["agent-mailbox", "send", session, "--from", "agent:main", "--to", "agent:worker", "--intent", "delegation", "--content", "Fix test_upload_retry", "--thread-id", "work-1", ...mailbox]).json.delivery.id;
  const claimed = step(["agent-mailbox", "claim", session, "--to", "agent:worker", "--claimer", "agent:worker", "--lease-ms", "60000", ...mailbox]);
  const progress = step(["agent-mailbox", "send", session, "--from", "agent:worker", "--to", "agent:main", "--intent", "status", "--content", "Reproduced the flake; starting a fix", "--thread-id", "work-1", ...mailbox]).json.delivery.id;
  step(["agent-mailbox", "ack", progress, "--by", "agent:main", "--status", "handled", "--summary", "noted", ...mailbox]);
  // The worker process dies here, holding the claimed delegation it never acknowledged.

  // Snapshot the mailbox session as an interactive-worker-session record in a delegated-work store.
  const saved = step(["delegated-work", "interactive-session-save", session, "--mailbox-store", "mailboxes.json", "--store", "delegated-work.json", "--json"]);

  // Plan (read-only) at two moments: 1 minute later the worker is merely quiet; 10 minutes later it
  // is past the default 5-minute staleness and presumed orphaned.
  const at = (minutes) => new Date(now + minutes * 60_000).toISOString();
  const planArgs = ["workers", "recovery-plan", "--sessions", "delegated-work.json", "--mailbox-store", "mailboxes.json", "--session-store", "worker-recovery.json"];
  const quiet = step([...planArgs, "--at", at(1), "--json"]);
  const deliveriesBefore = step(["agent-mailbox", "deliveries", "--session-id", session, ...mailbox]).json.deliveries;
  const stale = step([...planArgs, "--at", at(10), "--out", "recovery-plan.json", "--check", "--json"]);
  const deliveriesAfterPlan = step(["agent-mailbox", "deliveries", "--session-id", session, ...mailbox]).json.deliveries;

  // Apply the plan twice: the second apply must not deliver the work again.
  const applyArgs = ["workers", "apply-recovery", "--plan", "recovery-plan.json", "--mailbox-store", "mailboxes.json", "--session-store", "worker-recovery.json", "--json"];
  const applied = step(applyArgs);
  const reapplied = step(applyArgs);

  // The restarted worker claims the re-delivered copy, finishes, and acknowledges with evidence.
  const reclaimed = step(["agent-mailbox", "claim", session, "--to", "agent:worker", "--claimer", "agent:worker", ...mailbox]);
  const redelivery = reclaimed.json.delivery.id;
  const acked = step(["agent-mailbox", "ack", redelivery, "--by", "agent:worker", "--status", "handled", "--summary", "retry test fixed", "--evidence-ref", "ci:run/5120", ...mailbox]);
  // Recovery leaves the original delivery claimed, and claim skips it once its copy exists. Close it
  // too, so the mailbox records it as handled.
  const closedOriginal = step(["agent-mailbox", "ack", delegation, "--by", "agent:worker", "--status", "handled", "--summary", `superseded by ${redelivery}`, ...mailbox]);
  const nothingLeft = step(["agent-mailbox", "claim", session, "--to", "agent:worker", "--claimer", "agent:worker", ...mailbox]);
  const deliveriesFinal = step(["agent-mailbox", "deliveries", "--session-id", session, ...mailbox]).json.deliveries;
  return { dir, session, delegation, claimed, progress, saved, quiet, stale, deliveriesBefore, deliveriesAfterPlan, applied, reapplied, reclaimed, redelivery, acked, closedOriginal, nothingLeft, deliveriesFinal };
```

<!-- verified-by: examples/cookbook/52-supervise-cli-subagents/index.test.mjs -->
```bash
node examples/cookbook/52-supervise-cli-subagents/index.mjs
```

<!-- output-of: node examples/cookbook/52-supervise-cli-subagents/index.mjs -->
```text
runner: succeeded exit=0 events=agent.task.delegated,subagent.started,subagent.finished,agent.task.completed,agent.commitment.updated
  | REVIEW diff: add retry to upload()
  | - unresolved TODO
  | VERDICT changes-requested
  | style: terse
  | parent secret visible: no
supervisor: started running/running/running; runaway cancel_requested -> cancelled; 3 sessions persisted
  compare rerun: regressed=false; compare runaway: regressed=true (Subagent status changed from succeeded to cancelled.)
omega subagent run: exits 0/0/1 (strict review fails); parent secret visible: no
omega subagent replay-compare --check: rerun exit 0, strict exit 1
recovery-plan at +1 min: resume; at +10 min: restart, redeliver 1 (degraded), exit 0
apply-recovery: redelivered=1; again: redelivered=0 alreadyRedelivered=1
  delegation agent:main -> agent:worker: acknowledged (original, closed as superseded)
  delegation agent:main -> agent:worker: acknowledged (re-delivered copy)
  status     agent:worker -> agent:main: acknowledged
```

- The command `omega delegated-work interactive-session-save` snapshots the mailbox session into a record. Recovery reads those records, so save the session while the worker is alive.
- The command `omega workers recovery-plan` builds a plan and changes nothing. A session idle for more than 5 minutes is presumed orphaned and marked `restart`, and its unhandled deliveries go on the re-delivery list.
- The command `omega workers apply-recovery` re-delivers each one as a new copy, once; applying the plan again re-delivers nothing. It does not retire the original delivery, so close that one yourself.

<details><summary>Source</summary>

The default staleness (`packages/core/src/worker-recovery-plan.ts:26`).

</details>

## Delegated work: admit, run, review, merge, rest

`omega delegated-work` keeps records of what a worker did and what was decided about it, in `.omega/delegated-work.json` unless `--store` names another. The [Delegated worker admission](../../../examples/cookbook/53-delegated-worker-admission/README.md) recipe takes a stand-in coding CLI from admission to a release gate:

<!-- include: examples/cookbook/53-delegated-worker-admission/index.mjs#L112-L150 -->
```js
// 3. Admission. One command saves the adapter, opens a mailbox session, delivers the trial task,
//    runs the worker under the subagent supervisor, writes a worker-pool receipt and its eval, and
//    scores the evidence with seven gates. It exits 0 only when every gate passes.
export function admitWorker(project, { manifestFile = "worker.manifest.json", redactionSecrets = [], env } = {}) {
  const { exitCode, json } = omegaJson(project, [
    "delegated-work", "code-worker-admit", manifestFile,
    "--task", TRIAL_TASK,
    "--cwd", project.repo,
    ...redactionSecrets.flatMap((secret) => ["--redaction-secret", secret]),
    // The worker starts from a minimal environment: hand it the variables set here by name.
    ...Object.keys(env ?? {}).flatMap((name) => ["--pass-env", name]),
    "--out", "kit.json",
    "--json"
  ], { env });
  return { exitCode, kit: json.kit, result: json };
}

// 4. The work run. Admission is evidence, not a lock: `delegated-work run` will run any command. So
//    the lead refuses a worker whose kit is not ready, then runs exactly the admitted command in the
//    repository. --capture-patch saves the git diff the worker left as its own record and links it
//    from the session record.
export function runJob(project, kit, { env = [] } = {}) {
  if (kit?.ready !== true) {
    throw new Error(`Worker ${kit?.adapterId ?? "(unknown)"} is not admitted (kit status ${kit?.status}).`);
  }
  const { exitCode, json } = omegaJson(project, [
    "delegated-work", "run",
    "--command", kit.manifest.command,
    ...kit.manifest.args.flatMap((arg) => ["--arg", arg]),
    "--task", TASK,
    "--cwd", project.repo,
    "--capture-patch",
    "--plan-id", "greet-fixes",
    "--work-item-id", "fix-greeting-typo",
    ...env.flatMap((entry) => ["--env", entry]),
    "--json"
  ]);
  return { exitCode, session: json.record, patch: json.patchCapture };
}
```

<!-- verified-by: examples/cookbook/53-delegated-worker-admission/index.test.mjs -->
```bash
node examples/cookbook/53-delegated-worker-admission/index.mjs
```

<!-- output-of: node examples/cookbook/53-delegated-worker-admission/index.mjs -->
```text
admission: passed (exit 0)
  manifest: passed
  lane_policy: passed
  redaction: passed
  delegated_work_execution: passed
  worker_pool_receipt: passed
  worker_pool_eval: passed
  no_forbidden_substrings: passed
run: succeeded, patch greet.sh +1 -1
check: sh greet.sh World -> Hello, World (passed)
review: approved
merge: merged
release gate before rest: merged (exit 1)
rest: ready
release gate: consolidated (exit 0)
```

| Command | What it records |
| --- | --- |
| `omega delegated-work code-worker-admit <manifest> --task "…"` | Runs the worker once on a trial task and scores seven gates; exits 0 only when every gate passes |
| `omega delegated-work run --command <cli> … [--capture-patch]` | A work run, with the git diff it left as a patch record |
| `omega delegated-work review <sessionRecordId> [--finding "blocking: …"]` | A review: `changes_requested` with a blocking finding or a failed session, otherwise `approved` |
| `omega delegated-work merge <sessionRecordId> --review-record-id <id>` | A merge decision, `blocked` after a blocking review; it applies nothing |
| `omega delegated-work rest <mergeRecordId> --session-record-id <id> --learning-artifact-ref …` | What the loop taught, bound to the transcript |
| `omega delegated-work patch-release-gate <patchRecordId> …` | Replays the records and passes only when the patch is reviewed, merged and consolidated |
| `omega delegated-work from-subagent`, `omega delegated-work list`, `omega delegated-work get` | Record a subagent session, and read the store |

Admission is evidence, not a lock: `delegated-work run` runs whatever command it is given, so the lead refuses an unadmitted worker itself, as the cookbook does. Review and merge record the commands you name; they do not run them. A command with no stated status is recorded as `not_run`. Every `--check` form exits 1 when its record is not in the passing state.

## How it behaves under failure

| What happens | What you get |
| --- | --- |
| The worker exits non-zero, times out or is cancelled | The result is `failed`, `timed_out` or `cancelled`; the library returns it, and `omega subagent run` exits 1 |
| The worker cannot start | A `failed` result with the reason on stderr |
| The worker dies mid-task | Its delivery stays claimed for the rest of the lease; recovery re-delivers it once |
| A spawn has no approval | The model gets a refused tool result, and the program does not start |
| Admission fails | `code-worker-admit` exits 1 with each gate's status; `--allow-failed` makes it exit 0 |
| A review, merge or gate check fails | The `--check` form exits 1, and the record is saved either way |

## Limits

> [!WARNING]
> **Limits.**
> - For workers run from the CLI, the worker starts from a minimal environment (`PATH`, `HOME`, temp, locale and terminal variables, plus `--env` values). The `--pass-env NAME` option copies one host variable, and `--inherit-env` passes them all. Session redaction selects values using environment-name rules. Saved free-text fields mask selected values; command-line fields require at least eight characters. Other fields are saved without masking. A short value can also hide matching text that is not secret: with `--inherit-env` and `AUTH_DISABLED=1` on the host, every `1` in the saved output becomes `[redacted]`.
> - A short, single-case or word-like literal secret in an adapter manifest, with neither a secret name nor a recognizable shape, is caught only when you pass it as `--redaction-secret`. [Known issue](../help/known-issues.md#a-short-or-plain-looking-literal-secret-with-no-secret-name-or-shape-can-reach-the-adapter-store).
> - Review and merge commands run by default only when allowlisted and inside the worker's sandbox; `--no-run-commands` records them without running them ([Delegated work](delegated-work.md)).
> - A spawn tool built without profiles runs any command a call names. Pass `allowInlineCommands: false`, or a list of commands, to restrict it. [Options](subagents-options.md#subagentspawntooloptions)
> - `replay-compare` counts a rerun slower than its tolerance, by default the larger of 250 ms and 10% of the baseline, as `regressed`. Gate on `passed` to ignore timing.
> - A kit result's fingerprint is an unkeyed hash: reading it back refuses an edited `kit.json`, not one whose writer also recomputed the hash. Keep kit results where the worker cannot write.
> - CI runs a setup-and-one-shell smoke and two subagent test files on a Windows runner for every pull request, gates merges on that job and keeps the test results as an artifact. The rest of the subagent tests are not run on Windows, and recipes that call `/bin/sh` or `git` need those tools on Windows. [Known issue](../help/known-issues.md#subagents-have-partial-windows-coverage).

## Related

<!-- cards -->
- [Supervise CLI coding agents](../how-to/multi-agent/supervise-cli-coding-agents.md): runs, sessions and recovery, as a task.
- [Admit delegated workers](../how-to/multi-agent/admit-delegated-workers.md): admission and the release gate.
- [Supervise CLI subagents](../../../examples/cookbook/52-supervise-cli-subagents/README.md): runner, supervisor, `omega subagent`, the mailbox and crash recovery.
- [Delegated worker admission](../../../examples/cookbook/53-delegated-worker-admission/README.md): a coding CLI from admission to release.
<!-- /cards -->

## Next steps

<!-- cards -->
- [Sandbox](../components/sandbox.md): what a local sandbox confines, and what it does not.
- [Approvals](../components/approvals-and-hitl.md): the handler every spawn needs.
- [Societies](society.md): agents that plan and split work in your process.
- [Agent mailbox options](agent-mailbox-options.md): every field of mailbox sessions, deliveries, claims and acknowledgements.
<!-- /cards -->
