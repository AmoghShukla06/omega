# Admit delegated workers
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/multi-agent/hma1/admit-delegated-workers.sh applies-to=cli -->

Run an outside coding CLI once on a trial task and score what it did, before you give it real work in your repository.

## When to use

- **You want to try an outside coding CLI** before it touches your repository ([steps](#steps)).
- **A score should decide** whether it gets real work ([Read the gates](#read-the-gates)).
- **Only admitted workers may get tasks** ([Give real work only to an admitted worker](#give-real-work-only-to-an-admitted-worker)).

## When not to use

- **The worker is already trusted.** Supervise it directly ([Supervise CLI coding agents](supervise-cli-coding-agents.md)).
- **It is a tool, not a worker** ([Trial a tool before trusting it](../tools/trial-a-tool-before-trusting-it.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root, and `omega` defined as in [Check your setup](../../get-started/installation.md#check-your-setup).
- `git` and a POSIX `/bin/sh`. No model and no API key are involved.
- Read [Subagents and delegated workers](../../orchestration/subagents.md) for how Omega runs an outside program as a [subagent](../../reference/glossary.md#subagent).

## Steps

Run the commands in a project directory holding `worker.manifest.json` and `worker.sh` from `examples/docs/how-to/multi-agent/hma1/`, plus a git repository in `repo/` with a committed `greet.sh` that prints `Helo`.

<!-- steps -->
### Describe the worker

A manifest says what the worker is and how to start it:

<!-- include: examples/docs/how-to/multi-agent/hma1/worker.manifest.json -->
```json
{
  "name": "greet.sh fixer",
  "command": "/bin/sh",
  "args": ["../worker.sh"],
  "capabilityRefs": ["code_edit", "shell"]
}
```

The worker here is a stand-in script, `worker.sh`, that reads its task on stdin and fixes a typo in `repo/greet.sh`; point `command` and `args` at your coding CLI instead. Relative paths in `args` start from `repo/`.

### Admit it on a trial task

<!-- verified-by: examples/docs/how-to/multi-agent/hma1/admit-delegated-workers.test.ts -->
<!-- include: examples/docs/how-to/multi-agent/hma1/admit-delegated-workers.sh#L7-L9 -->
```bash
omega delegated-work code-worker-admit worker.manifest.json \
  --task "Admission trial: say hello and change nothing." \
  --cwd repo --out kit.json
```

The command saves the manifest as an adapter, delivers the trial task through a mailbox, runs the worker once under the subagent supervisor, and scores that run. It writes the result, the kit, to `kit.json`, and exits 0 only when every gate passes.

### Read the gates

<!-- verified-by: examples/docs/how-to/multi-agent/hma1/admit-delegated-workers.test.ts -->
<!-- include: examples/docs/how-to/multi-agent/hma1/admit-delegated-workers.sh#L12-L12 -->
```bash
node -e 'for (const gate of require("./kit.json").gates) console.log(gate.id, gate.status)'
```

There are seven: `manifest`, `lane_policy`, `redaction`, `delegated_work_execution`, `worker_pool_receipt`, `worker_pool_eval` and `no_forbidden_substrings`. The kit's `ready` is `true` only when all seven pass. A worker that exits non-zero fails `worker_pool_receipt` and `worker_pool_eval`.

### Give real work only to an admitted worker

<!-- verified-by: examples/docs/how-to/multi-agent/hma1/admit-delegated-workers.test.ts -->
<!-- include: examples/docs/how-to/multi-agent/hma1/admit-delegated-workers.sh#L15-L18 -->
```bash
node -e 'process.exit(require("./kit.json").ready ? 0 : 1)' &&
  omega delegated-work run --command /bin/sh --arg ../worker.sh \
    --task "Fix the typo in greet.sh: it prints Helo instead of Hello." \
    --cwd repo --capture-patch
```

`omega delegated-work run` does not look at the kit, so the first line refuses to go on unless the kit is ready. `--capture-patch` saves the diff the worker leaves in `repo/` as a patch record.
<!-- /steps -->

<details><summary>Source</summary>

A manifest without a `protocol` is completed with the code-worker defaults (`packages/cli/src/cli-main.ts:4885-4900`, `packages/code-worker-adapter/src/index.ts:261-285`). The admission command: the adapter, the mailbox delivery and the run (`packages/cli/src/delegated-work-code-worker-admit-command.ts:126-224`), the score and the kit (`packages/cli/src/delegated-work-code-worker-admit-command.ts:297-344`), and its exit code (`packages/cli/src/delegated-work-code-worker-admit-command.ts:370`). The seven gates and `ready` (`packages/code-worker-adapter/src/index.ts:533-559`). `delegated-work run` takes any `--command` (`packages/cli/src/delegated-work-run-command.ts:405-413`) and captures the patch against `HEAD` (`packages/cli/src/delegated-work-run-command.ts:433-443`).

</details>

## Check that it works

The check runs the three commands above against the built CLI in a fresh project, once with the worker as it is and once with a worker that exits 3:

<!-- verified-by: examples/docs/how-to/multi-agent/hma1/admit-delegated-workers.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma1/admit-delegated-workers-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma1/admit-delegated-workers-check.ts timeout=120 -->
```text
a worker that works
  admission: passed, ready: true
  gates not passed: none
  work run: patch greet.sh +1 -1
  repo/greet.sh: echo "Hello, $1"
a worker that exits 3
  admission: failed, ready: false
  gates not passed: worker_pool_receipt (failed), worker_pool_eval (failed)
  work run: not started
  repo/greet.sh: echo "Helo, $1"
```

The working worker was admitted and left a one-line patch. The crashing worker failed two gates, so `greet.sh` kept its typo.

## Variations

- **Keep secrets out of the manifest.** Name them in `envVarRefs` or `secretRefs`, and pass each value with `--redaction-secret`. A manifest matching a supplied redaction value, a detected secret pattern or a random-looking token of 20 characters or more in its arguments or metadata is refused with exit 1 before anything is saved. `--allow-literal <place>` lets a value that only looks like a secret through.
- **Review, merge and release the patch.** `omega delegated-work review`, `merge` and `rest` record a review, a merge decision and what the work taught, and `omega delegated-work patch-release-gate` passes the patch only once all three are in; see [Delegated work](../../orchestration/subagents.md#delegated-work-admit-run-review-merge-rest).
- **Watch a worker's runs.** Every run is a supervised session you can list, replay and compare; see [Runs, sessions and replay](../../orchestration/subagents.md#runs-sessions-and-replay).

<details><summary>Source</summary>

The manifest is checked for each `--redaction-secret` value, then for literal secrets, before anything is written (`packages/cli/src/delegated-work-code-worker-admit-command.ts:112-125`, `packages/cli/src/adapter-manifest-secret-scan.ts:35-72`, tested in `packages/cli/src/adapter-manifest-secret-scan.test.ts`). `patch-release-gate` requires a review, a merge and a rest record by default (`packages/cli/src/delegated-work-receipt-command.ts:716-718`), and with `--check` exits 1 if the patch has not been consolidated (`packages/cli/src/delegated-work-receipt-command.ts:832`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Admission is evidence, not a lock: nothing stops a later run of a command that was not admitted.
> - By default the worker starts from a minimal environment (`PATH`, `HOME`, temp, locale and terminal variables, plus `--env` values). The `--pass-env NAME` option copies one host variable, and `--inherit-env` passes them all. Session redaction selects host values of at least eight characters from recognized secret-variable names. For `omega delegated-work run`, explicit worker values with strong secret names are also selected, including shorter values. Saved free-text fields mask selected values; command-line fields require at least eight characters. Other fields are not modified.
> - Reading a `kit.json` back checks its fingerprint and verdict, but the fingerprint is an unkeyed hash: a worker that can write the file can recompute it. Keep kit results where the worker cannot write.
> - On Windows, CI runs only a setup-and-one-shell smoke and two subagent test files; workers are not otherwise run there. [Known issue](../../help/known-issues.md#subagents-have-partial-windows-coverage).

## If something goes wrong

- [Societies and subagents](../../help/troubleshooting/societies-and-subagents.md): a worker fails to start or times out.
- `Not a git work tree: <dir>`: `--capture-patch` needs `--cwd` to be inside a git repository, or `--patch-base <label>` to capture by snapshot diff.

## Related

<!-- cards -->
- [Subagents and delegated workers](../../orchestration/subagents.md): runs, sessions, the mailbox and the delegated-work records.
- [Cookbook 53](../../../../examples/cookbook/53-delegated-worker-admission/README.md): the same worker from admission through review, merge and the release gate.
- [Subagent options](../../orchestration/subagents-options.md): every field of a worker profile and a run.
- [Let a model delegate](let-a-model-delegate.md): agents in your process that split a task instead.
<!-- /cards -->
