# Supervise CLI coding agents
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/multi-agent/hma2/supervise-coding-agent.ts applies-to=sdk,cli -->

Run a coding-agent CLI as a supervised worker in a checkout, keep your keys away from it, stop a task that runs too long, and compare a rerun with a baseline.

## When to use

- **A coding CLI such as Codex or Claude Code does the work,** and you supervise it ([steps](#steps)).
- **Your keys must stay away from it** ([Give it a workspace](#give-it-a-workspace)).
- **A rerun must be compared with a baseline** before you trust it ([Compare a rerun with the baseline](#compare-a-rerun-with-the-baseline)).

<details><summary>Source</summary>

The keyless test runs a stand-in CLI as a real subprocess under the supervisor. The "real coding CLI" command has a key-gated live test that needs Codex signed in, `OPENAI_API_KEY` and a scratch checkout: `examples/docs/how-to/multi-agent/hma2/real-coding-cli.live.test.ts`. It has not been run: no OpenAI key was available.

</details>

## When not to use

- **The CLI is new to you.** Admit it on a trial task first ([Admit delegated workers](admit-delegated-workers.md)).
- **Omega's own agent can do the edit** ([Let an agent edit code safely](../tools/let-an-agent-edit-code-safely.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- Read [Subagents and delegated workers](../../orchestration/subagents.md) and [Sandbox](../../components/sandbox.md).
- A coding-agent CLI that reads a task on stdin. The example uses a stand-in, `coding-agent.ts`, so it needs no key.

## Steps

<!-- steps -->
### Say how to launch the agent

A profile names the command, its arguments, the variables it gets and its time limit. The task goes to the command's stdin.

<!-- include: examples/docs/how-to/multi-agent/hma2/supervise-coding-agent.ts#L4-L24 -->
```ts
import { join } from "node:path";
import {
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  compareSubagentSessionReplays,
  createShellSubagentProfile,
  createSubagentSessionReplay,
  type SubagentSessionRecord
} from "@omega/core";
import { CODING_AGENT, demoCheckout } from "./coding-agent.ts";

// Step 1: say how to launch the agent.
export const coder = createShellSubagentProfile({
  id: "coder",
  name: "Coding agent",
  command: process.execPath, // (1)
  args: ["-e", CODING_AGENT],
  env: { CODER_STYLE: "minimal-diff" }, // (2)
  timeoutMs: 120_000
});
```

<!-- annotations -->
1. Your agent's executable. Here it is Node running the stand-in.
2. The only variables the agent gets, besides `PATH`, `HOME` and the temp-directory variables, with the sandbox below.

### Give it a workspace

The agent runs in the sandbox's root, your checkout or a worktree of it.

<!-- include: examples/docs/how-to/multi-agent/hma2/supervise-coding-agent.ts#L27-L28 -->
```ts
export const workspace = (checkout: string) =>
  new LocalSandbox({ mode: "local", root: checkout, inheritEnv: false }); // (1)
```

<!-- annotations -->
1. `inheritEnv: false`, the default, keeps your environment and API keys away from the agent.

### Run tasks as supervised sessions

A supervisor saves each task as a session in a store, then runs it. A task's own `timeoutMs` overrides the profile's.

<!-- include: examples/docs/how-to/multi-agent/hma2/supervise-coding-agent.ts#L31-L46 -->
```ts
export type CodingTask = { readonly task: string; readonly timeoutMs?: number };

export async function runTasks(checkout: string, tasks: readonly CodingTask[]) {
  const store = new FileSubagentSessionStore(join(checkout, ".omega", "coder-sessions.json"));
  const supervisor = new SubagentSupervisor({ store }); // (1)
  try {
    const sandbox = workspace(checkout);
    const started = [];
    for (const task of tasks) {
      started.push(await supervisor.start({ ...task, profile: coder, sandbox }));
    }
    return await Promise.all(started.map((session) => supervisor.wait(session.id))); // (2)
  } finally {
    supervisor.dispose();
  }
}
```

<!-- annotations -->
1. A `FileSubagentSessionStore` keeps every session in one file that another process, or `omega subagent replay`, can read.
2. `wait` resolves with the finished session: `succeeded`, `failed`, `timed_out` or `cancelled`. A failed task is a status, not a thrown error.

### Compare a rerun with the baseline

Before you trust a new version of the agent, or a new prompt, rerun a task and compare the two sessions.

<!-- include: examples/docs/how-to/multi-agent/hma2/supervise-coding-agent.ts#L49-L55 -->
```ts
export function compareRuns(baseline: SubagentSessionRecord, candidate: SubagentSessionRecord) {
  return compareSubagentSessionReplays(
    createSubagentSessionReplay(baseline),
    createSubagentSessionReplay(candidate),
    { maxDurationRegressionMs: 5_000 } // (1)
  );
}
```

<!-- annotations -->
1. A rerun slower than this sets `regressed`; the default (250 ms or 10% of the baseline) is tight. Only a critical change, such as a status leaving `succeeded`, turns `passed` false.
<!-- /steps -->

<details><summary>Source</summary>

A run's working directory, time limit and environment (`packages/core/src/subagents.ts:1024-1034`), and the sandbox root it runs in (`packages/core/src/sandbox.ts:1006-1007`); a session's time limit and store (`packages/core/src/subagents.ts:782-888`); the status of a finished run (`packages/core/src/subagents.ts:1105-1109`); the comparison and its timing default (`packages/core/src/subagents.ts:1791-1819`, `packages/core/src/subagents.ts:2004-2026`, `packages/core/src/subagents.ts:1906-1909`).

</details>

## Check that it works

The example renames a function in one checkout and gives a runaway task one second, then reruns the rename in a fresh checkout and compares:

<!-- verified-by: examples/docs/how-to/multi-agent/hma2/supervise-coding-agent.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma2/supervise-coding-agent.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma2/supervise-coding-agent.ts -->
```text
rename: succeeded; rewrite: timed_out
edited price.js: 2 replacement(s)
OPENAI_API_KEY visible: no
rerun vs baseline: passed=true regressed=false
```

The test also checks that a default `LocalSandbox` passes `OPENAI_API_KEY` through, and that a failed rerun fails the comparison.

## Variations

<!-- tabs -->
<!-- tab: A real coding CLI -->
Put your CLI's non-interactive mode in the profile, here Codex, and pass it only its key:

<!-- include: examples/docs/how-to/multi-agent/hma2/real-coding-cli.ts#L14-L30 -->
```ts
export const codex = createShellSubagentProfile({
  id: "codex",
  name: "Codex",
  command: "codex",
  args: ["exec", "--sandbox", "workspace-write", "-"], // (1)
  timeoutMs: 20 * 60_000
});

export const confined = (checkout: string) =>
  new LocalSandbox({
    mode: "local",
    root: checkout,
    inheritEnv: false,
    secretEnv: ["OPENAI_API_KEY"], // (2)
    confineShell: "auto", // (3)
    extraWritablePaths: [join(homedir(), ".codex")] // (4)
  });
```

<!-- annotations -->
1. With `-`, `codex exec` reads the task from stdin, where the supervisor writes it.
2. The one variable of yours the CLI gets, besides `PATH`, `HOME` and the temp-directory variables.
3. Where the OS supports it, keeps the CLI's writes inside the checkout, the sandbox's own temp directory and `extraWritablePaths`. See [Sandbox](../../components/sandbox.md#file-tools-and-the-shell-do-not-share-a-boundary).
4. Codex keeps its own state, such as session logs, in `~/.codex`. List your CLI's state directory here, or a confined run cannot write it.

> [!CAUTION]
> This runs Codex on the checkout you name, and bills your OpenAI account.

<!-- verified-by: examples/docs/how-to/multi-agent/hma2/real-coding-cli.live.test.ts -->
```text title="Needs OPENAI_API_KEY and Codex: run by the key-gated live test, not by CI"
OPENAI_API_KEY="<your key>" node --import tsx --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs examples/docs/how-to/multi-agent/hma2/real-coding-cli.ts /path/to/checkout "Add a test for formatPrice."
```
<!-- tab: Stop a task by hand -->
`supervisor.cancel(id, reason)` records `cancel_requested` and stops the program; the session ends `cancelled`.
<!-- tab: From the terminal -->
`omega subagent run --command <cli> --task "…"` records a session and exits 0 only on success. `omega subagent replay-compare --baseline <id> --candidate <id> --check` exits 1 when the comparison fails, so it works as a CI step ([CLI reference](../../reference/cli.md#omega-subagent)).
<!-- tab: A worker that dies holding work -->
`omega workers recovery-plan` and `apply-recovery` deliver again, once, the work of a worker that died holding it ([Recover a worker that died](../../orchestration/subagents.md#recover-a-worker-that-died)).
<!-- /tabs -->

<details><summary>Source</summary>

The task goes to the command's stdin, and the command runs through the sandbox (`packages/core/src/subagents.ts:1033`, `packages/core/src/subagents.ts:1101`); `confineShell` and `extraWritablePaths` apply to those commands (`packages/core/src/sandbox.ts:478-499`); the real-CLI profile is run against a stand-in in `examples/docs/how-to/multi-agent/hma2/real-coding-cli.test.ts`. `cancel` (`packages/core/src/subagents.ts:910-931`); the CLI's exit codes (`packages/cli/src/subagent-command.ts:160`, `packages/cli/src/subagent-command.ts:229`, `packages/cli/src/subagent-command.ts:456`), tested in `examples/cookbook/52-supervise-cli-subagents/index.test.mjs:115-138`; recovery, tested in `examples/cookbook/52-supervise-cli-subagents/index.test.mjs:140-191`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Even with `confineShell`, the agent can read any file your user can, except paths an `antiLeak` policy protects. A local sandbox does not isolate the network; [Docker mode](../../components/sandbox.md#dockersandbox) with `network: "none"` does.
> - The agent sees only `PATH`, `HOME` and a few basic variables. Give it its API key with `--pass-env <NAME>`.
> - On Windows, CI runs only a setup-and-one-shell smoke and two subagent test files; subagents are not otherwise run there. [Known issue](../../help/known-issues.md#subagents-have-partial-windows-coverage).

<details><summary>Source</summary>

What a local sandbox confines, and the Docker network (`packages/core/src/sandbox.ts:9-49`); the secret paths a confined command cannot read come only from `antiLeak.forbiddenPaths` (`packages/core/src/sandbox.ts:682-695`, `packages/core/src/sandbox-kernel-rules.ts:205-226`).

</details>

## If something goes wrong

- **A comparison reports `regressed: true` for a rerun that did the same work.** The rerun was slower than the tolerance. Raise `maxDurationRegressionMs`, or gate on `passed`.
- **The agent cannot find its own key or config.** `inheritEnv: false` passes only `PATH`, `HOME`, temp variables, `env`, `secretEnv` and the profile's `env`. Name each variable the agent needs in `secretEnv`, such as `secretEnv: ["ANTHROPIC_API_KEY"]`.
- **The session is `failed`.** The agent exited non-zero, or could not start; `result.exitCode` and `result.stderr` say why.

More errors are listed under [Societies and subagents](../../help/troubleshooting/societies-and-subagents.md).

<details><summary>Source</summary>

The variables a sandbox with `inheritEnv: false` passes (`packages/core/src/sandbox.ts:6842-6878`); a program that cannot start (`packages/core/src/subagents.ts:1160-1180`); the failed and timed-out sessions, tested in `examples/docs/how-to/multi-agent/hma2/supervise-coding-agent.test.ts:57-86`.

</details>

## Related

<!-- cards -->
- [Cookbook 52](../../../../examples/cookbook/52-supervise-cli-subagents/README.md): the runner, the supervisor, `omega subagent`, the mailbox and crash recovery.
- [Subagents and delegated workers](../../orchestration/subagents.md): runs, sessions, the spawn tool and delegated work.
- [SubagentProfile](../../orchestration/subagents-options.md#subagentprofile): every profile field, with an example of each.
- [Admit delegated workers](admit-delegated-workers.md): trial a coding CLI before it gets real work.
<!-- /cards -->
