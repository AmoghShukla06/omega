# Societies and subagents
<!-- page: type=troubleshooting status=ready applies-to=sdk,cli -->

Errors and surprising results from societies, rosters, the delegation tool and subagent workers, keyed by what you see. A society run resolves with a status; it does not throw when a member fails.

## `SocietySchedulerError: SocietyScheduler: illegal assignment transition assigned -> completed for <workItemId>.`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/societies/what-you-see.ts illegal-transition -->
```text
SocietySchedulerError (ILLEGAL_ASSIGNMENT_TRANSITION): SocietyScheduler: illegal assignment transition assigned -> completed for release-crew-work-1.
```

**Why.** `complete()` moves an assignment from `in_progress` to `completed` only, and the handle `defineSociety` returns has no `start`. Straight after `assign()`, the assignment is `assigned`. Nothing changes when the move is refused.

**Fix.** Start the assignment through the scheduler behind the handle first:

<!-- include: examples/docs/help/troubleshooting/hl2/societies/fix-roster.ts#L3-L16 -->
```ts
import type { HarnessHandle } from "@omega/core";

export function main(harness: HarnessHandle) {
  const crew = harness.defineSociety({
    name: "release-crew",
    members: [{ name: "researcher", duty: "gather evidence for each fix" }]
  });
  const scheduler = harness.os.society("release-crew"); // (1)
  const work = crew.assign({ description: "Fix the login timeout" });
  scheduler.startAssignment(work.workItemId); // (2)
  crew.complete(work.workItemId, { evidenceRefs: ["ci:run/5120"] });
  const ledger = harness.os.societyLedger("release-crew");
  return ledger.map((event) => event.scheduleAction ?? event.kind);
}
```

<!-- annotations -->
1. The scheduler has the lifecycle moves the handle does not expose.
2. `assigned -> in_progress`; `complete()` then records `in_progress -> completed`.

**Related:** [Scheduler and ledger](../../orchestration/society.md#scheduler-and-ledger) · [A declared roster](../../orchestration/society.md#a-declared-roster)

<details><summary>Source</summary>

`packages/core/src/harness-os/society/scheduler.ts:231-241`.

</details>

## `runSociety` reports `completed`, and every artifact reads `artifact:<subtask>:<member>`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/societies/what-you-see.ts placeholder -->
```text
status: completed
artifact:research:ana
---
artifact:review:cy
```

**Why.** The society runs with `placeholderWorkers: true` and has neither `workerProvider` nor `workerExecutor`, so no model ran. Each member returned a placeholder, and a placeholder counts as a successful artifact. Without `placeholderWorkers`, the same society refuses to start:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/societies/what-you-see.ts no-worker -->
```text
TypeError: runSociety needs a workerProvider or a workerExecutor: without one no model runs and every member returns a placeholder artifact. Pass placeholderWorkers: true to run with placeholders (tests, dry runs).
```

**Fix.** Give the society a worker:

<!-- include: examples/docs/help/troubleshooting/hl2/societies/fix-worker.ts#L3-L16 -->
```ts
import { createMockDecompositionProvider, createProviderFromModel, runSociety } from "@omega/core";
import { CANDIDATES, PLAN, ROLES } from "./crew.ts";

export async function main() {
  const result = await runSociety("Research SQLite writers and review the findings", CANDIDATES, {
    societyId: "sqlite-research"
  }, {
    roles: ROLES,
    decompositionProvider: createMockDecompositionProvider(PLAN),
    workerProvider: createProviderFromModel("openai:gpt-4o-mini"), // (1)
    maxPeerRounds: 0
  });
  return { status: result.status, artifact: result.mergedArtifact };
}
```

<!-- annotations -->
1. Each member runs its subtask on this model. A `workerExecutor` instead decides which tools a member holds.

**Related:** [Members](../../orchestration/society-options.md#members-workerprovider-workerexecutor-workercriterionverifier-and-workerexecutorspendledgerid)

<details><summary>Source</summary>

`packages/core/src/society-runtime.ts:1723-1738` and `packages/core/src/society-runtime.ts:3127-3132`.

</details>

## A society run ends `failed`, and the cause is not in the status

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/societies/what-you-see.ts worker-error -->
```text
status: failed
worker-error:research:ana:No API key for openai. Set OPENAI_API_KEY and run again. See https://docs.futureagi.com/docs/omega/help/troubleshooting/models-and-keys#no-api-key.
```

**Why.** A member's model call threw (here the key is not set), so its subtask failed, and the subtasks that depend on it failed with it. The error is kept in the trace, as the message the member sent the coordinator: `worker-error:<subtask>:<member>:<error>`.

**Fix.** Read those messages from `result.trace`, then fix what they name, here the member model's key ([Models and keys](models-and-keys.md)):

<!-- include: examples/docs/help/troubleshooting/hl2/societies/find-worker-errors.ts#L3-L10 -->
```ts
import type { SocietyRunResult } from "@omega/core";

export function workerErrors(result: SocietyRunResult): string[] {
  const errors = result.trace.events
    .map((event) => (event as { message?: { content?: unknown } }).message?.content)
    .filter((text): text is string => typeof text === "string" && text.startsWith("worker-error:"));
  return [...new Set(errors)];
}
```

**Related:** [Model provider errors](model-provider-errors.md) · [Society failures](../../orchestration/society.md#how-it-behaves-under-failure)

<details><summary>Source</summary>

`packages/core/src/society-runtime.ts:4536-4544`.

</details>

## `terminatedBy` is `maxWallClockMs:<n>`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/societies/what-you-see.ts wall-clock -->
```text
status: failed, terminatedBy: maxWallClockMs:300
```

**Why.** The society ran out of wall-clock time and aborted the members still running. Each member gets `perSubtaskMs` (180 seconds by default) capped by what is left of `maxWallClockMs`. Unless you set it, `maxWallClockMs` is at least 30 minutes with a worker, and at least as long as the plan needs at `perSubtaskMs`. For placeholder members it is 60 seconds (under a debate, 60 seconds per member call of one subtask's debate). A limit you set, like the 300 ms here, is used as given.

When a default clock ends the run, `terminationDiagnostics` has a `termination-default` entry.

**Fix.** Raise the termination limits:

<!-- include: examples/docs/help/troubleshooting/hl2/societies/fix-termination.ts#L3-L17 -->
```ts
import { createMockDecompositionProvider, createProviderFromModel, runSociety } from "@omega/core";
import { CANDIDATES, PLAN, ROLES } from "./crew.ts";

export async function main() {
  const result = await runSociety("Research SQLite writers and review the findings", CANDIDATES, {
    societyId: "sqlite-research"
  }, {
    roles: ROLES,
    decompositionProvider: createMockDecompositionProvider(PLAN),
    workerProvider: createProviderFromModel("openai:gpt-4o-mini"),
    maxPeerRounds: 0,
    termination: { maxWallClockMs: 10 * 60_000, perSubtaskMs: 3 * 60_000 } // (1)
  });
  return { status: result.status, terminatedBy: result.terminatedBy };
}
```

<!-- annotations -->
1. Ten minutes for the society, three for each member.

**Related:** [`termination`](../../orchestration/society-options.md#limits-termination-getworkblockreason-and-signal)

<details><summary>Source</summary>

The defaults (`packages/core/src/society-runtime.ts:531-538`), the default with a worker (`packages/core/src/society-termination-defaults.ts:51-54`, `packages/core/src/society-termination-defaults.ts:94-104`), the wall-clock check (`packages/core/src/society-runtime.ts:6318-6320`) and each member's time (`packages/core/src/society-runtime.ts:6462-6464`).

</details>

## `TypeError: defaultDepth must be an integer from 0 to 3`

**What you see** from `createDelegateSocietyTool`:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/societies/what-you-see.ts delegate-depth -->
```text
TypeError: defaultDepth must be an integer from 0 to 3
```

**Why.** The delegation tool checks its bounds when it is built. Its siblings: `maxConcurrentSubtasks must be a whole number of at least 1`, and `defaultRoles must contain 1-… bounded role names`.

**Fix.** Use values in range:

<!-- include: examples/docs/help/troubleshooting/hl2/societies/fix-delegate.ts#L3-L12 -->
```ts
import { createDelegateSocietyTool, createProviderFromModel } from "@omega/core";

export function main() {
  const delegate = createDelegateSocietyTool({
    workerProvider: createProviderFromModel("openai:gpt-4o-mini"),
    defaultDepth: 1, // (1)
    maxConcurrentSubtasks: 4
  });
  return delegate.name;
}
```

<!-- annotations -->
1. The recursion depth a delegation gets when the model names none. The default is 2.

**Related:** [Bounds](../../orchestration/society-options.md#bounds-defaultdepth-maxconcurrentsubtasks-and-termination) · [Let a model delegate](../../how-to/multi-agent/let-a-model-delegate.md)

<details><summary>Source</summary>

`packages/core/src/delegate-society-tool.ts:526-541`, and the default depth (`packages/core/src/delegate-society-tool.ts:189`).

</details>

## A subagent session is `failed` with the worker's own exit code

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/societies/what-you-see.ts subagent-exit -->
```text
status: failed, exit 3, stderr: "lint failed: 3 errors"
```

**Why.** The worker program exited with a code other than 0. The result keeps its exit code and what it printed; the runner returns it and does not throw. `omega subagent run` exits 1.

**Fix.** Check the status before you use the output, and report what the worker said:

<!-- include: examples/docs/help/troubleshooting/hl2/societies/fix-subagent.ts#L3-L26 -->
```ts
import { CommandSubagentRunner, createShellSubagentProfile, LocalSandbox } from "@omega/core";

export async function main(root: string) {
  const profile = createShellSubagentProfile({
    id: "reviewer",
    name: "Code reviewer CLI",
    command: process.execPath, // (1)
    args: ["-e", "process.stdin.pipe(process.stdout)"],
    env: { REVIEW_STYLE: "terse" }, // (2)
    timeoutMs: 5 * 60_000 // (3)
  });
  const sandbox = new LocalSandbox({ mode: "local", root, inheritEnv: false });
  const result = await new CommandSubagentRunner().run({
    task: "Review: add retry to upload()",
    profile,
    sandbox,
    parent: { agentId: "lead" }
  });
  if (result.status !== "succeeded") {
    const why = result.stderr.trim();
    throw new Error(`reviewer ${result.status} (exit ${result.exitCode}): ${why}`); // (4)
  }
  return result.stdout;
}
```

<!-- annotations -->
1. A full path does not depend on `PATH`.
2. With `inheritEnv: false`, the worker sees only `PATH`, `HOME`, the temp-directory variables and these.
3. How long the worker may run.
4. `failed`, `timed_out` or `cancelled`: the output is not an answer.

**Related:** [Runs, sessions and replay](../../orchestration/subagents.md#runs-sessions-and-replay)

<details><summary>Source</summary>

`packages/core/src/subagents.ts:1161-1165`.

</details>

## A subagent session is `failed` with `spawn <command> ENOENT`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/societies/what-you-see.ts subagent-missing -->
```text
status: failed, exit 1, stderr: "spawn code-reviewer ENOENT"
```

**Why.** The program could not start: it is not on the `PATH` the sandbox gives the worker. The session is `failed` with exit 1, and the reason is in `stderr`.

**Fix.** Give the profile the program's full path, as in the previous entry's fix, or check it from the directory the worker runs in:

```text title="Not run by CI: it checks your PATH"
command -v code-reviewer
```

**Related:** [The sandbox and your environment](../../orchestration/subagents.md#the-sandbox-and-your-environment)

<details><summary>Source</summary>

`packages/core/src/subagents.ts:1216-1236`.

</details>

## A subagent session is `timed_out`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/societies/what-you-see.ts subagent-timeout -->
```text
status: timed_out, exit 1, stderr: ""
```

**Why.** The worker ran past its profile's `timeoutMs` and was stopped.

**Fix.** Raise the profile's `timeoutMs`, as the fix two entries up does, or give the worker a smaller task.

**Related:** [Subagent failures](../../orchestration/subagents.md#how-it-behaves-under-failure)

<details><summary>Source</summary>

`packages/core/src/subagents.ts:1161-1165`.

</details>

## `Not a git work tree: <dir>. Patch capture needs a git repository`

**What you see** from `omega delegated-work run --capture-patch`:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/societies/what-you-see.ts not-git -->
```text
Not a git work tree: <dir>. Patch capture needs a git repository; run inside a repo or omit --capture-patch.
(exit status 1)
```

**Why.** `--capture-patch` records the worker's change as a git diff, so `--cwd` must be inside a git work tree, unless you also give `--patch-base`. The check runs after the worker has finished, so whatever the worker changed is already in `--cwd`.

**Fix.** Point `--cwd` at a git work tree, or run without `--capture-patch`. Outside a git work tree, add `--patch-base <label>` to capture by snapshot diff instead: the command copies `--cwd` to a private temp directory outside the worker's directory when the worker starts, diffs it when the worker ends and removes the copy. The base is recorded as `snapshot:<label>`. Binary files are listed, not inlined, and a directory over 20,000 files or 256 MiB is refused. Check the directory the way the command does:

```text title="Not run by CI: it checks your directory"
git -C repo rev-parse --is-inside-work-tree
```

**Related:** [Delegated work](../../orchestration/subagents.md#delegated-work-admit-run-review-merge-rest) · [Admit delegated workers](../../how-to/multi-agent/admit-delegated-workers.md)

<details><summary>Source</summary>

The check (`packages/cli/src/code-worker-patch-capture-persistence.ts:373-380`), which runs after the worker has finished (`packages/cli/src/delegated-work-run-command.ts:443-465`, `packages/cli/src/delegated-work-run-command.ts:477-480`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Without a `workerCriterionVerifier`, only a success criterion that quotes exact text is checked, against the member's own artifact (`checkQuotedCriteria`); a criterion in plain words is not checked. [Details](../../orchestration/society-options.md#members-workerprovider-workerexecutor-workercriterionverifier-and-workerexecutorspendledgerid)
> - Subagent workers run from the CLI start from a minimal environment. If a worker cannot find its API key, pass it with `--pass-env <NAME>`, or the whole host environment with `--inherit-env`.
> - Outside a git work tree, `omega delegated-work run --capture-patch` needs `--patch-base <label>` (capture by snapshot diff); without it the command fails. [Details](#not-a-git-work-tree-dir-patch-capture-needs-a-git-repository)

## Related

<!-- cards -->
- [Societies](../../orchestration/society.md): the engine, rosters, trees and elastic crews.
- [Subagents](../../orchestration/subagents.md): outside programs as workers, and delegated work.
- [Scale workers elastically](../../how-to/multi-agent/scale-workers-elastically.md): the circuit breaker and deadline errors.
- [Verify a task tree](../../how-to/multi-agent/verify-a-task-tree.md): hook and lineage errors.
<!-- /cards -->
