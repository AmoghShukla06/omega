# omega blueprint
<!-- page: type=reference status=ready applies-to=cli -->

Converts between an agent spec and the graph that a visual builder edits; `validate` and `compile` exit 1 on an error, such as a `block` guardrail node that names a `builtin` but has no check that can match. See [Full CLI help](../cli.md#omega-blueprint) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/blueprint-command.test.ts -->
```text
omega blueprint
```

## Options and usage

Accepted flags: `--spec`, `--out`, `--json`, `--no-gates`, `--no-deploy`.

Run `omega blueprint --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
