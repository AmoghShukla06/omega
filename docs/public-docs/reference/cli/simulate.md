# omega simulate
<!-- page: type=reference status=ready applies-to=cli -->

Run and configure `omega simulate` from the CLI. See [Full CLI help](../cli.md#omega-simulate) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/cli-subcommand-help.test.ts -->
```text
omega simulate
  omega simulate --spec omega.agent.json --scenario omega.simulation.json [--json]
```

## Options and usage

Accepted flags: `--spec`, `--scenario`, `--json`, `--all`.

Run `omega simulate --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
