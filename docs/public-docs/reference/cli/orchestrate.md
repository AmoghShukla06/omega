# omega orchestrate
<!-- page: type=reference status=ready applies-to=cli -->

Runs one gated cycle of the orchestration scheduler against a plan. See [Full CLI help](../cli.md#omega-orchestrate) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/orchestrate-command.test.ts -->
```text
  omega orchestrate run --plan <plan-input.json> [--trace <trace.json>] [--check] [--now <iso>] [--json]
  omega orchestrate run --plan-json '<inline-json>' [--trace-json '<inline-json>'] [--check] [--now <iso>] [--json]
```

## Options and usage

Subcommands documented in `omega orchestrate --help`:

- `run`

Accepted flags: `--plan`, `--trace`, `--check`, `--now`, `--json`, `--plan-json`, `--trace-json`.

Run `omega orchestrate --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
