# omega durable-task
<!-- page: type=reference status=ready applies-to=cli -->

[--last-run-at iso] [--now iso] [--force] [--out plan.json] [--json]. See [Full CLI help](../cli.md#omega-durable-task) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/durable-task-command-schedules.test.ts -->
```text
omega durable-task
  omega durable-task schedule-plan --schedule-id <id> --task-id <id> [--cadence manual|interval|hourly|daily|weekly|release] [--interval-ms N]
      [--last-run-at iso] [--now iso] [--force] [--out plan.json] [--json]
  omega durable-task due-run (--spec omega.agent.json|--agent omega.agent.json)
      [--paused] [--reason "..."] [--limit N] [--run-store .omega/runs.json|.omega/runs.sqlite] [--out receipt.json] [--json]
```

## Options and usage

Subcommands documented in `omega durable-task --help`:

- `schedule-plan`
- `due-run`

Accepted flags:

- `--schedule-id`, `--task-id`, `--cadence`, `--interval-ms`, `--last-run-at`, `--now`, `--force`, `--out`
- `--json`, `--spec`, `--agent`, `--schedule-file`, `--input`, `--input-json`, `--input-template`, `--paused`
- `--reason`, `--limit`, `--run-store`

Run `omega durable-task --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
