# omega validate
<!-- page: type=reference status=ready applies-to=cli -->

Run and configure `omega validate` from the CLI. See [Full CLI help](../cli.md#omega-validate) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/validate-unknown-fields.test.ts -->
```text
omega validate
  omega validate --spec omega.agent.json [--json]
```

## Options and usage

Accepted flags: `--spec`, `--json`, `--all`.

Run `omega validate --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
