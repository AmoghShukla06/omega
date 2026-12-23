# omega run
<!-- page: type=reference status=ready applies-to=cli -->

See [`omega run` in the CLI reference](../cli.md#omega-run) for usage, or run `omega run --help`.


## Synopsis

<!-- verified-by: packages/cli/src/cli-origin-runtime-image.test.ts -->
```text
omega run
  omega run --spec omega.agent.json --input "do the thing" [--backend <vendor> [--model <id>]] [--policy release] [--mcp config|--no-mcp]
      [--model-route-policy-store .omega/model-route-policies.json|--no-route-policy] [--memory-store .omega/memory.json] [--context-store .omega/contexts.json]
      [--context-repair-policy-record-store .omega/context-repair-policy-records.json|--no-context-repair-policy] [--no-learned-skills]
      [--durable --queued --run-store .omega/runs.json|.omega/runs.sqlite [--retries N [--retry-backoff-ms N]]] [--debug]
```

See [Full CLI help](../cli.md#omega-run) for the full help screen.
## What it prints

stdout holds the agent's answer and nothing else, so a script can read it. After the answer, `omega run` prints one line on stderr: `ran <agent id> (<spec file>, model <model>) · to run it in Studio and see each step: omega dev`. For a declared agent that `omega init` wrote from an installed omega, the line ends with the command init printed for it, `omega serve --token-file .omega/serve/token --create-token-file`. Without `--input`, a line before the answer says the run uses the default input `"hello"`.

A plain run is held in memory and records no run id. With `--durable`, stdout also names the run id and the run store, and the stderr line is not printed. `--json` adds no stderr line.

When `--spec` names a file that does not exist and the current folder has `omega.agent.json`, the error ends with `This folder has omega.agent.json: omega run --spec omega.agent.json --input "..."`.

## Signals

`omega run --events` and `omega chat --json --events` print one `omega-events/v1` record per line. This includes `omega chat --json --events "prompt"`. Each run ends with one `run.finished` record (`packages/cli/src/event-stream.ts:299-304`). When a limit stopped the run, the record keeps its `status` and adds `stop_reason`, such as `turn_limit` when the turn used every round it may take (`--max-turns` in the chat). In the chat, `budget_limit` means `--max-budget-usd` stopped the session: `failed` when the cap cut the turn off, `completed` when the turn had its answer. The first shutdown signal stops an active run and sets the record's `status` to `interrupted`. The process exits 130 for SIGINT or 143 for SIGTERM. Shutdown has 2 s to stop MCP servers and write the record. At the deadline the process exits with the same code (`packages/cli/src/cli-main.ts:1629-1639`, `packages/cli/src/chat-command.ts:1115-1176`).

A second signal of either kind during the shutdown exits at once with its own code, so the last signal wins: SIGINT then SIGTERM exits 143. Before that exit, `omega run --events` writes the interrupted record if it is not out (`packages/cli/src/cli-main.ts:1631-1634`, `packages/cli/src/chat-command.ts:1124`). Once that record is out, a repeat signal to `omega run --events` exits with its own code (`packages/cli/src/cli-main.ts:1685-1688`).

For `omega run --events` and line-mode `omega chat`, only the `omega` command takes over SIGINT and SIGTERM. A program that calls `main()` from `@omega/cli` in its own process keeps its own listeners for these commands: `main()` installs none, arms no deadline, does not call `process.exit` and returns with the exit code in `process.exitCode` (`packages/cli/src/bin-process.ts:6-16`, `packages/cli/src/cli-main.ts:1613`, `packages/cli/src/chat-command.ts:542`, `packages/cli/src/chat-command.ts:1207-1207`). The chat TUI and the long-running commands, such as `omega serve`, keep their own signal handling.

Two limits apply to `omega run --events`. A stdio MCP server that ignores SIGTERM and the end of its input can keep the process alive for 4 s after the record is out, or until a second signal when a wrapper such as `sh -c` started it. A second signal that lands while the process is already exiting can end it by that signal instead of an exit code.

`omega chat --json` without `--events` aborts the active turn's model or tool request on the first signal, and that turn's JSON record has `"interrupted": true`. A turn that finishes inside the shutdown window writes its normal record, and the process still exits 130/143. The exit waits for that record's write, within the deadline (`packages/cli/src/chat-command.ts:1161-1163`). The record can be absent if the deadline or a second signal ends the process first.

In the same mode, an error that escapes after a model turn starts and before its record writes the turn's failure record, with `turn`, `input`, `error` and `recovery`, before chat reports the error (`packages/cli/src/chat-command.ts:2658`, `packages/cli/src/chat-command.ts:3685-3693`).

A signal during startup, before `omega run --events` or chat takes over SIGINT and SIGTERM (for example while MCP servers connect), ends the process by that signal with no record. When the signal reaches the `omega` process alone, as from `kill`, a stdio MCP server started by then sees its input end, and one that ignores that keeps running. Ctrl-C in a terminal also signals the server, which runs in the same process group (`packages/cli/src/cli-main.ts:1563`, `packages/cli/src/chat-command.ts:1013-1015`, `packages/core/src/mcp.ts:1684-1690`).

With `omega chat --json --events "prompt"`, the turn's stream exists from the takeover, so a signal from then to the turn's terminal record writes `run.started` and an interrupted `run.finished` (`packages/cli/src/chat-command.ts:1215-1221`).

Line-mode chat starts no queued turn or slash command once shutdown begins. In an interactive line-mode session, the first Ctrl-C during a turn stops the turn, not the session. This exception does not apply to a prompt argument (`packages/cli/src/chat-command.ts:2403`, `packages/cli/src/chat-command.ts:2793-2795`).

On asynchronous stdout (macOS pipes, sockets, some terminals), a second signal or the 2 s deadline can drop or truncate the final record.

## Model retries

With `--backend`, a model request the vendor refuses before doing any work, such as a 429, is sent again, waiting at least what `Retry-After` asks. `--max-retries N` sets how many times (`0` turns that retry off); without it the backend's own default applies. When only `AGENTCC_API_KEY` is set and `--backend` names a vendor, the refusal is sent again only if the gateway says the request never reached the vendor. `omega run` exits 2 and sends nothing when the value is not a number from 0 up, or when `--max-retries` is given without `--backend`. `OMEGA_MODEL_RETRY=off` turns the retry off too: see [environment variables](../env.md). `--retries` is a different setting, the [run-level retry](#durable-runs) of a durable run.

## Durable runs

`--retries N` and `--retry-backoff-ms N` store a run-level retry policy on a `--durable` run: `--retries N` allows N more attempts after the first (at most 10), and `--retry-backoff-ms N` sets the wait before the first retry (default 1000 ms, at most 600000 ms). Each later wait doubles, up to 60 s; a `--retry-backoff-ms` above 60000 raises that cap to its own value. `--retries 0` stores no policy. Only a failure core classes as retryable earns another attempt: see [Run-level retry](../../orchestration/durable-runs-options.md#run-level-retry).

With `--queued` or `--paused`, the policy is stored with the run and the local [`omega worker`](./worker.md) (`--run-store`) that claims it applies it. A run started at once waits in this process for each retry and runs it here. When another worker claims the run during that wait, `omega run` prints the run as the store holds it, with one stderr line saying another worker took it, and exits 1.

`omega run` exits 2, runs nothing and writes no run store when `--retries` or `--retry-backoff-ms` is given without `--durable`, when a value is not a whole number written with digits only, when `--retries` is above 10 or `--retry-backoff-ms` above 600000, or when `--retry-backoff-ms` is given without `--retries` 1 or more.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Runtime, execution, or verification failure. |
| `2` | Invalid arguments or usage error. |
