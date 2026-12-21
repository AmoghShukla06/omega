# omega audit
<!-- page: type=reference status=ready applies-to=cli -->

[--key-env <VAR>] [--json]. See [Full CLI help](../cli.md#omega-audit) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/audit-command.test.ts -->
```text
omega audit logs list --store <file> [--decision allow|deny] [--principal <id>] [--resource <r>] [--action <a>] [--resource-id <id>] [--limit <n>]
    [--key-env <VAR>] [--json]
omega audit logs get <entryId> --store <file> [--json]
omega audit logs verify --store <file> [--key-env <VAR>] [--json]
```

## Options and usage

Subcommands documented in `omega audit --help`:

- `logs`

Accepted flags: `--store`, `--decision`, `--principal`, `--resource`, `--action`, `--resource-id`, `--limit`, `--key-env`, `--json`.

Run `omega audit --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
