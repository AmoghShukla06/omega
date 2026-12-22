# omega living-agents
<!-- page: type=reference status=ready applies-to=cli -->

Records outcomes for deployed agents so the self-improvement loop can learn from them. See [Full CLI help](../cli.md#omega-living-agents) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/living-agents-command.test.ts -->
```text
omega living-agents deploy   --agent <id> --tenant <t> --spec <text> [--signal accept-callback|tool-success|test-command|explicit-reward] [--tools a,b]
omega living-agents record   --agent <id> --tenant <t> --input <text> --outcome success|failure|unknown [--score <0..1>]
omega living-agents history  --agent <id> --tenant <t> [--json]
omega living-agents rollback --applied <file.json> [--out <file.json>] [--json]
omega living-agents rollback --agent <id> --tenant <t> [--to <version>] [--json]
omega living-agents list     [--tenant <t>] [--json]
```

## Options and usage

Subcommands documented in `omega living-agents --help`:

- `deploy`
- `record`
- `history`
- `rollback`
- `list`

Accepted flags: `--agent`, `--tenant`, `--spec`, `--signal`, `--tools`, `--input`, `--outcome`, `--score`, `--json`, `--applied`, `--out`, `--to`.

Run `omega living-agents --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
