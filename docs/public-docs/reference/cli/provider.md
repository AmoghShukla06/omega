# omega provider
<!-- page: type=reference status=ready applies-to=cli -->

list show configured provider accounts. See [Full CLI help](../cli.md#omega-provider) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/chat/provider-catalog.test.ts -->
```text
omega provider <list|catalog|add|edit|rotate|remove|default|capabilities|check>
```

## Options and usage

Accepted flags: `--live`.

Run `omega provider --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
